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
  ProbeXDebugTransportKind,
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

type CaptureClient = Pick<ProbeXSessionClient, 'targetId' | 'getActiveCoreIndex' | 'getSession' | 'isWireLoggingEnabled' | 'cancelMonitor' | 'request' | 'readMemory'>;

type Region = { addr: number; bytes: number };

// Lite paced capture: SWD can run indefinitely on a single word at 30 MHz,
// or use bounded hardware captures. JTAG needs a banked APACC window.
export function armScopeSource(kind: ProbeXDebugTransportKind, hz: number, regions: Region[], period: number) {
  const words = regions.reduce((n, r) => n + r.bytes / 4, 0);
  if (kind === ProbeXDebugTransportKind.ArmJtag) {
    const banked = regions.length === 1 && (regions[0]!.addr & 15) + words * 4 <= 16;
    return banked && (hz === 20000000 || hz === 30000000) && period % words === 0 &&
      period / words >= (hz === 30000000 ? 5 : 6) ? 'probe' : 'host';
  }
  if (hz === 30000000 && words === 1 && period >= 33 && period <= 100) return 'probe';
  const cost = words === 1 ? 1 : words + regions.length * 2 + 1;
  return period * hz > cost * 46000000 ? 'burst' : 'host';
}

export class PeriodicCapture {
  activeStreamTag: number | null = null;
  private armSampleBytes = 0;
  private stopPending?: Promise<void>;
  private burst?: ProbeXFrame;
  private drained?: () => void;
  private host?: AbortController;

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
    this.burst = undefined;
    this.host?.abort();
    this.host = undefined;
    this.drained?.();
    this.drained = undefined;
    this.armSampleBytes = 0;
    this.activeStreamTag = null;
    this.transport.setStreaming?.(false);
  }

  private finishStream(received = 0) {
    this.resetStream();
    if (!this.session) return;
    this.session = { ...this.session, streaming: false, sampleSource: undefined, streamSamplesRx: this.session.streamSamplesRx + received };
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
    if (final && (!this.burst || this.drained)) {
      this.finishStream(received);
    } else if (received && this.session) {
      this.session = { ...this.session, streamSamplesRx: this.session.streamSamplesRx + received };
      this.callbacks.onSessionUpdate(this.session);
    }

    if (final && this.burst && !this.drained) {
      // Each burst has its own tag. Keep the probe timestamps, including
      // inter-burst gaps, and wait for the terminal frame before rearming.
      const next = { ...this.burst, tag: this.allocTag() };
      this.activeStreamTag = next.tag;
      void this.sendCapture(next).catch(() => { /* reported by sendCapture */ });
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
    samplesPerFrame = 4,
    adaptive = false
  ): Promise<void> {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道再启动周期采样。');
    if (this.activeStreamTag !== null || this.stopPending || this.session?.streaming)
      throw Error('请等待上一条周期采样结束');
    if (active.arch === 'RISCV_RV32' && !active.rv?.periodic)
      throw Error('调试器不支持连续周期采样');
    const source = adaptive && active.arch === 'ARM_CORTEX_M'
      ? armScopeSource(active.kind, active.clockHz, regions, periodUs) : 'probe';
    const tag = this.allocTag();
    const payload =
      active.arch === 'ARM_CORTEX_M'
        ? buildArmStrictDumpPayload({
            clockHz: active.clockHz,
            ap: cortexTargetAp(targetProfile(this.client.targetId), this.client.getActiveCoreIndex()),
            samples: source === 'burst' ? Math.max(1, Math.floor(100000 / periodUs)) : 0,
            periodUs,
            samplesPerFrame: adaptive && source === 'probe' ? 0 : samplesPerFrame,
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
    this.armSampleBytes = active.arch === 'ARM_CORTEX_M' ? regions.reduce((sum, r) => sum + r.bytes, 0) : 0;
    this.activeStreamTag = tag;
    if (source === 'burst') this.burst = frame;
    if (source === 'host') this.host = new AbortController();
    if (this.session) {
      this.session = { ...this.session, streaming: true, sampleSource: source };
      this.callbacks.onSessionUpdate(this.session);
    }
    this.client.cancelMonitor();
    if (this.host) {
      void this.pollHost(this.host.signal, regions, periodUs);
      return;
    }
    this.transport.setStreaming?.(true);
    await this.sendCapture(frame);
  }

  private async pollHost(signal: AbortSignal, regions: Region[], periodUs: number) {
    try {
      while (!signal.aborted && !this.drained) {
        const timestampMs = performance.now();
        const data = new Uint8Array(this.armSampleBytes);
        let offset = 0;
        for (const {addr, bytes} of regions) {
          const chunk = await this.client.readMemory(addr, bytes);
          if (signal.aborted || this.drained) return;
          if (chunk.length !== bytes) throw Error('Short scope read');
          data.set(chunk, offset);
          offset += bytes;
        }
        this.callbacks.onPeriodicBatch({ arch: 'ARM_CORTEX_M', sampleBytes: offset, timerHz: 1000,
          records: [{timestampMs, data}] });
        if (this.session) this.session = {...this.session, streamSamplesRx: this.session.streamSamplesRx + 1};
        // A USB round trip already yields to the event loop. Avoid another
        // timer tick if the read consumed the requested sampling period.
        const remaining = periodUs / 1000 - (performance.now() - timestampMs);
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(remaining)));
      }
    } catch (error) {
      if (!signal.aborted) this.samplingFailed(String(error));
    } finally {
      if (!signal.aborted) this.finishStream();
    }
  }

  private async sendCapture(frame: ProbeXFrame) {
    const encoded = encodeProbeXFrame(frame);
    this.callbacks.onMetricsDelta({ rpcTx: 1 });
    this.callbacks.onWireLog({
      direction: 'TX',
      raw: formatHexPreview(encoded, 28),
      summary: `${describeProbeXFrame(frame)} (Continuous SignalWave)`,
    });
    try {
      await this.transport.sendFrame(encoded);
    } catch (error) {
      if (this.activeStreamTag === frame.tag) this.samplingFailed(String(error));
      throw error;
    }
  }

  public async stopPeriodicSampling(): Promise<void> {
    if (this.stopPending) return this.stopPending;
    const active = this.session?.activeTransport;
    const tag = this.activeStreamTag;
    if (!active || tag === null) return;
    if (this.burst || this.host) {
      // STOP is only legal for a continuous firmware stream. Drain the
      // in-flight batch instead of racing another command on the same AP.
      this.stopPending = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Scope capture did not drain')), 3500);
        this.drained = () => { clearTimeout(timeout); resolve(); };
      }).finally(() => { this.stopPending = undefined; });
      return this.stopPending;
    }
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
