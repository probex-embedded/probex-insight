// SPDX-License-Identifier: BSD-3-Clause
import {
  buildArmStrictDumpPayload,
  buildRiscvPeriodicDumpPayload,
  describeProbeXFrame,
  encodeProbeXFrame,
  formatHexPreview,
  parseArmStrictDumpStream,
  parseRiscvPeriodicDumpStream,
  ProbeXArmOp,
  ProbeXFlags,
  ProbeXFrame,
  ProbeXRiscvOp,
  ProbeXStatus,
  ProbeXTunnel,
  statusName,
} from '../probexProtocol';
import type {
  ProbeXDiscoveredSession,
  ProbeXPeriodicSampleBatch,
  IProbeXFrameTransport,
  ProbeXClientCallbacks,
} from '../probeTypes';
import type { ProbeXSessionClient } from '../probexClient';
import { cortexTargetAp, targetProfile } from '../targetProfile';

type CaptureClient = Pick<ProbeXSessionClient, 'targetId' | 'getActiveCoreIndex' | 'getSession' | 'isWireLoggingEnabled' | 'cancelMonitor' | 'request'>;

export class PeriodicCapture {
  activeStreamTag: number | null = null;
  private armSampleBytes = 0;
  private stopPending?: Promise<void>;

  constructor(
    private readonly client: CaptureClient,
    private readonly transport: IProbeXFrameTransport,
    private readonly callbacks: ProbeXClientCallbacks,
    private readonly setSession: (session: ProbeXDiscoveredSession) => void,
    private readonly allocTag: () => number,
    private readonly sbaAddress: (addr: number, length: number) => number,
  ) {}

  private get session(): ProbeXDiscoveredSession | null { return this.client.getSession(); }
  private set session(value: ProbeXDiscoveredSession) { this.setSession(value); }

  resetStream() {
    this.armSampleBytes = 0;
    this.activeStreamTag = null;
    this.transport.setStreaming?.(false);
  }

  private finishStream(received = 0) {
    this.resetStream();
    if (!this.session) return;
    this.session = { ...this.session, streaming: false, streamSamplesRx: this.session.streamSamplesRx + received };
    this.callbacks.onSessionUpdate(this.session);
  }

  samplingFailed(message: string) {
    this.finishStream();
    this.callbacks.onSamplingError?.(message);
  }

  handleStreamFrame(frame: ProbeXFrame, raw: Uint8Array): void {
    const arm = frame.tunnelId === ProbeXTunnel.ArmCoreSight && frame.opcode === ProbeXArmOp.STRICT_DUMP;
    const rv = frame.tunnelId === ProbeXTunnel.RiscvDebug && frame.opcode === ProbeXRiscvOp.PERIODIC_REGION_DUMP;
    if ((!arm && !rv) || frame.tag !== this.activeStreamTag) return;
    if (arm !== (this.armSampleBytes > 0)) return;
    const final = !(frame.flags & ProbeXFlags.MORE);
    if (frame.flags & ProbeXFlags.ERROR) {
      // The firmware replies to STOP separately and ends the original ARM
      // stream with CANCELLED. That is not a sample failure.
      if (arm && this.stopPending && final && frame.aux === ProbeXStatus.CANCELLED) this.finishStream();
      else this.samplingFailed(statusName(frame.aux));
      return;
    }

    const armData = arm ? parseArmStrictDumpStream(frame.payload) : null;
    if (arm && !(final && !frame.payload.length) && armData?.sampleBytes !== this.armSampleBytes) {
      // Keep the tag while STOP is in flight so a restart cannot race the probe.
      if (final) this.finishStream();
      else if (!this.stopPending) void this.stopPeriodicSampling().catch(error =>
        this.callbacks.onSamplingError?.(String(error)));
      this.callbacks.onSamplingError?.('Invalid ARM sampling frame');
      return;
    }
    const rvData = rv ? parseRiscvPeriodicDumpStream(frame.payload) : null;
    const data = armData ?? rvData;
    let received = 0;
    if (data?.records.length) {
      const hz = Math.max(1, data.timerHz);
      const batch: ProbeXPeriodicSampleBatch = {
        arch: arm ? 'ARM_CORTEX_M' : 'RISCV_RV32',
        seq: rvData?.seq,
        late: rvData ? !!(rvData.frameFlags & 1) : undefined,
        timerHz: hz,
        sampleBytes: data.sampleBytes,
        records: data.records.map((r) => ({
          timestampMs: Number(r.timestampTicks) * 1000 / hz,
          data: r.data,
        })),
      };
      // The UI still needs the last valid samples before the stream closes.
      this.callbacks.onPeriodicBatch(batch);
      received = batch.records.length;
    }
    if (final) {
      this.finishStream(received);
    } else if (received && this.session) {
      this.session = { ...this.session, streamSamplesRx: this.session.streamSamplesRx + received };
      this.callbacks.onSessionUpdate(this.session);
    }

    if (this.client.isWireLoggingEnabled() && this.session && this.session.streamSamplesRx % 16 <= 4) {
      this.callbacks.onWireLog({
        direction: 'RX',
        raw: formatHexPreview(raw, 20),
        summary: describeProbeXFrame(frame),
      });
    }
  }

  public async startPeriodicSampling(
    regions: Array<{ addr: number; bytes: number }>,
    periodUs = 1000,
    samplesPerFrame = 4
  ): Promise<void> {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道再启动周期采样。');
    if (this.activeStreamTag !== null || this.stopPending || this.session?.streaming)
      throw Error('请等待上一条周期采样结束');
    if (active.arch === 'RISCV_RV32' && !active.rv?.periodic)
      throw Error('调试器不支持连续周期采样');
    const tag = this.allocTag();
    const payload =
      active.arch === 'ARM_CORTEX_M'
        ? buildArmStrictDumpPayload({
            clockHz: active.clockHz,
            ap: cortexTargetAp(targetProfile(this.client.targetId), this.client.getActiveCoreIndex()),
            samples: 0, // continuous
            periodUs,
            samplesPerFrame,
            regions,
          })
        : buildRiscvPeriodicDumpPayload({
            periodUs,
            sampleCount: 0, // continuous
            samplesPerFrame,
            regions: regions.map((r) => ({ addr: this.sbaAddress(r.addr, r.bytes), len: r.bytes, accessSize: 4 })),
          });

    const tunnelId =
      active.arch === 'ARM_CORTEX_M' ? ProbeXTunnel.ArmCoreSight : ProbeXTunnel.RiscvDebug;
    const opcode =
      active.arch === 'ARM_CORTEX_M'
        ? ProbeXArmOp.STRICT_DUMP
        : ProbeXRiscvOp.PERIODIC_REGION_DUMP;

    const frame: ProbeXFrame = {
      tunnelId,
      flags: ProbeXFlags.REQ,
      tag,
      opcode,
      aux: 0,
      payload,
    };
    const encoded = encodeProbeXFrame(frame);
    this.callbacks.onMetricsDelta({ rpcTx: 1 });
    this.callbacks.onWireLog({
      direction: 'TX',
      raw: formatHexPreview(encoded, 28),
      summary: `${describeProbeXFrame(frame)} (Continuous SignalWave)`,
    });
    this.armSampleBytes = active.arch === 'ARM_CORTEX_M' ? regions.reduce((sum, r) => sum + r.bytes, 0) : 0;
    this.activeStreamTag = tag;
    if (this.session) {
      this.session = { ...this.session, streaming: true };
      this.callbacks.onSessionUpdate(this.session);
    }
    this.client.cancelMonitor();
    this.transport.setStreaming?.(true);
    try {
      await this.transport.sendFrame(encoded);
    } catch (error) {
      if (this.activeStreamTag === tag) this.samplingFailed(String(error));
      throw error;
    }
  }

  public async stopPeriodicSampling(): Promise<void> {
    if (this.stopPending) return this.stopPending;
    const active = this.session?.activeTransport;
    const tag = this.activeStreamTag;
    if (!active || tag === null) return;
    this.stopPending = Promise.resolve().then(async () => {
      if (active.arch === 'ARM_CORTEX_M') {
        // §7.3 Arm 0x0F with an empty body stops continuous STRICT_DUMP.
        await this.client.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.STRICT_DUMP);
      } else {
        await this.client.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.CANCEL_MEMORY_STREAM);
      }
      if (this.activeStreamTag === tag) this.finishStream();
    }).finally(() => { this.stopPending = undefined; });
    return this.stopPending;
  }
}
