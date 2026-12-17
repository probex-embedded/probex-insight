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
  ProbeXTunnel,
  statusName,
} from '../probexProtocol';
import type {
  ProbeXDiscoveredSession,
  IProbeXFrameTransport,
  ProbeXClientCallbacks,
} from '../probeTypes';
import type { ProbeXSessionClient } from '../probexClient';

type CaptureClient = Pick<ProbeXSessionClient, 'getSession' | 'isWireLoggingEnabled' | 'cancelMonitor' | 'request'>;

export class PeriodicCapture {
  activeStreamTag: number | null = null;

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

  samplingFailed(message: string) {
    this.activeStreamTag = null;
    this.transport.setStreaming?.(false);
    if (this.session) this.session = { ...this.session, streaming: false };
    this.callbacks.onSamplingError?.(message);
    this.callbacks.onSessionUpdate(this.session);
  }

  handleStreamFrame(frame: ProbeXFrame, raw: Uint8Array): void {
    if (frame.opcode === ProbeXRiscvOp.PERIODIC_REGION_DUMP) {
      if (frame.tag !== this.activeStreamTag) return;
      if (frame.flags & ProbeXFlags.ERROR) return this.samplingFailed(statusName(frame.aux));
    }
    const isFinal = (frame.flags & ProbeXFlags.MORE) === 0;
    const isError = (frame.flags & ProbeXFlags.ERROR) !== 0;

    if (isError) {
      this.transport.setStreaming?.(false);
      this.callbacks.onWireLog({
        direction: 'RX',
        raw: formatHexPreview(raw, 24),
        summary: `STREAM ERROR ${statusName(frame.aux)}`,
      });
      if (this.session) {
        this.session = { ...this.session, streaming: false };
        this.callbacks.onSessionUpdate(this.session);
      }
      return;
    }

    if (
      frame.tunnelId === ProbeXTunnel.ArmCoreSight &&
      frame.opcode === ProbeXArmOp.STRICT_DUMP
    ) {
      if (isFinal) this.transport.setStreaming?.(false);
      const decoded = parseArmStrictDumpStream(frame.payload);
      if (decoded && decoded.records.length > 0) {
        const hz = Math.max(1, decoded.timerHz);
        this.callbacks.onPeriodicBatch({
          arch: 'ARM_CORTEX_M',
          timerHz: hz,
          sampleBytes: decoded.sampleBytes,
          records: decoded.records.map((r) => ({
            timestampMs: Number((r.timestampTicks * 1000n) / BigInt(hz)),
            data: r.data,
          })),
        });
        if (this.session) {
          this.session = {
            ...this.session,
            streaming: !isFinal,
            streamSamplesRx: this.session.streamSamplesRx + decoded.records.length,
          };
          this.callbacks.onSessionUpdate(this.session);
        }
      }
    } else if (
      frame.tunnelId === ProbeXTunnel.RiscvDebug &&
      frame.opcode === ProbeXRiscvOp.PERIODIC_REGION_DUMP
    ) {
      const decoded = parseRiscvPeriodicDumpStream(frame.payload);
      if (isFinal) {
        this.activeStreamTag = null;
        this.transport.setStreaming?.(false);
      }
      if (decoded) {
        const hz = Math.max(1, decoded.timerHz);
        this.callbacks.onPeriodicBatch({
          arch: 'RISCV_RV32',
          seq: decoded.seq, late: !!(decoded.frameFlags & 1),
          timerHz: hz,
          sampleBytes: decoded.sampleBytes,
          records: decoded.records.map((r) => ({
            timestampMs: Number(r.timestampTicks) * 1000 / hz,
            data: r.data,
          })),
        });
        if (this.session) {
          this.session = {
            ...this.session,
            streaming: !isFinal,
            streamSamplesRx: this.session.streamSamplesRx + decoded.records.length,
          };
          this.callbacks.onSessionUpdate(this.session);
        }
      }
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
    if (active.arch === 'RISCV_RV32' && !active.rv?.periodic)
      throw Error('调试器不支持连续周期采样');
    const tag = this.allocTag();
    const payload =
      active.arch === 'ARM_CORTEX_M'
        ? buildArmStrictDumpPayload({
            clockHz: active.clockHz,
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
    if (this.session) {
      this.session = { ...this.session, streaming: true };
      this.callbacks.onSessionUpdate(this.session);
    }
    this.client.cancelMonitor();
    this.activeStreamTag = tag;
    this.transport.setStreaming?.(true);
    try {
      await this.transport.sendFrame(encoded);
    } catch (error) {
      this.samplingFailed(String(error));
      throw error;
    }
  }

  public async stopPeriodicSampling(): Promise<void> {
    const active = this.session?.activeTransport;
    if (!active) {
      this.transport.setStreaming?.(false);
      return;
    }
    try {
      if (active.arch === 'ARM_CORTEX_M') {
        // §7.3 Arm 0x0F empty body stops continuous STRICT_DUMP
        await this.client.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.STRICT_DUMP, new Uint8Array(0));
      } else {
        // §6.4 RISC-V 0x16 CANCEL_MEMORY_STREAM
        await this.client.request(
          ProbeXTunnel.RiscvDebug,
          ProbeXRiscvOp.CANCEL_MEMORY_STREAM,
          new Uint8Array(0)
        );
      }
      this.activeStreamTag = null;
      if (this.session) {
        this.session = { ...this.session, streaming: false };
        this.callbacks.onSessionUpdate(this.session);
      }
    } finally {
      this.transport.setStreaming?.(false);
    }
  }

}
