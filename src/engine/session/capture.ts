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
import { applicationCode } from '../hpmStep';
import type { NativePoll, PollResult } from './nativePoll';
import type { ProbeXSessionClient } from '../probexClient';
import { ARM_SHORT_PERIOD_US } from '../scopeRates';
import { PicoCapture } from '../protocol/picoCapture';
import { cortexTargetAp, targetProfile } from '../targetProfile';

type CaptureClient = Pick<ProbeXSessionClient, 'targetId' | 'getActiveCoreIndex' | 'getSession' | 'isWireLoggingEnabled' | 'cancelMonitor' | 'request' | 'readMemory' | 'armMonitorBase' | 'startDesktopPoll'>;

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

// A pre-start BUSY has no detail. An accepted stream can terminate on
// SWD WAIT after returning the last confirmed sample. Never rearm that burst.
function armStreamError(status: number, payload: Uint8Array) {
  if ((status !== ProbeXStatus.BUSY && status !== ProbeXStatus.IO_FAULT) ||
      payload.length !== 8 || payload[0] !== 0x53 || payload[1] !== 2) return statusName(status);
  const result = payload[3]!;
  const reason = result === 2 ? 'WAIT' : result === 4 ? 'FAULT' : result === 8 ? 'parity error'
    : result === 9 ? 'link unavailable' : `invalid ACK 0x${result.toString(16)}`;
  const issued = payload[4]! | (payload[5]! << 8);
  const cleanup = payload[6] ? `, cleanup ${statusName(payload[6])}` : '';
  return `SWD ${reason} (group ${issued + 1}, word ${payload[7]! + 1}${cleanup})`;
}

export class PeriodicCapture {
  activeStreamTag: number | null = null;
  private armSampleBytes = 0;
  private stopPending?: Promise<void>;
  private burst?: ProbeXFrame;
  private drained?: () => void;
  private pico?: PicoCapture;
  private picoError?: string;
  private rv?: { bytes: number; regions: number; received: number; next: number; timer?: number };
  private host?: AbortController;
  private producer?: NativePoll;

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
    this.rv = undefined;
    this.pico = undefined;
    this.picoError = undefined;
    this.burst = undefined;
    void this.producer?.stop().catch(() => undefined);
    this.producer = undefined;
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
    const arm = frame.tunnelId === ProbeXTunnel.ArmCoreSight && frame.opcode === (this.pico?.opcode ?? ProbeXArmOp.STRICT_DUMP);
    const rv = frame.tunnelId === ProbeXTunnel.RiscvDebug && frame.opcode === ProbeXRiscvOp.PERIODIC_REGION_DUMP;
    if ((!arm && !rv) || frame.tag !== this.activeStreamTag) return;
    if (arm !== (this.armSampleBytes > 0)) return;
    const final = !(frame.flags & ProbeXFlags.MORE);
    if ((frame.flags & ProbeXFlags.ERROR) || frame.aux !== ProbeXStatus.OK) {
      if (final && this.pico && !this.drained && !this.picoError &&
          frame.aux === ProbeXStatus.UNSUPPORTED_OPCODE) {
        // Only retry an explicit refusal before the first valid block, and
        // only when 0x07 can sustain the same requested period and layout.
        const legacy = this.pico.fallback();
        if (legacy && this.burst) {
          this.pico = legacy;
          this.burst = { ...this.burst, opcode: legacy.opcode, payload: legacy.payload };
          this.advanceBurst(true, 0);
          return;
        }
      }
      // The firmware replies to STOP separately and ends the original ARM
      // stream with CANCELLED. That is not a sample failure.
      if (arm && this.stopPending && final && frame.aux === ProbeXStatus.CANCELLED) this.finishStream();
      else this.samplingFailed(arm && !this.pico ? armStreamError(frame.aux, frame.payload) : statusName(frame.aux));
      return;
    }

    if (this.pico) {
      // Do not release the AP or rearm a damaged burst until the worker has stopped.
      let batch: ProbeXPeriodicSampleBatch | undefined;
      // Blocks have independent CRCs. Preserve later good blocks with a
      // gap marker while draining, and report the first failure at the end.
      try { batch = this.pico.decode(frame.payload, final); }
      catch (e) { this.picoError ??= String(e); }
      if (final && this.picoError) return this.samplingFailed(this.picoError);
      if (batch) this.callbacks.onPeriodicBatch(batch);
      this.advanceBurst(final, batch?.records.length ?? 0);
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
    const state = this.rv;
    if (rv && state && (!rvData || rvData.sampleBytes !== state.bytes || rvData.regionCount !== state.regions ||
        (state.timer !== undefined && state.timer !== rvData.timerHz))) {
      if (final) this.finishStream();
      else if (!this.stopPending) void this.stopPeriodicSampling().catch(e => this.callbacks.onSamplingError?.(String(e)));
      this.callbacks.onSamplingError?.('Invalid RISC-V sampling frame');
      return;
    }
    const data = armData ?? rvData;
    let received = 0;
    if (data?.records.length) {
      const hz = Math.max(1, data.timerHz);
      const batch: ProbeXPeriodicSampleBatch = {
        arch: arm ? 'ARM_CORTEX_M' : 'RISCV_RV32',
        seq: rvData?.seq,
        first: rvData?.nextSample ?? armData?.firstIndex,
        gap: rvData && state ? rvData.nextSample !== state.next : false,
        late: rvData ? !!(rvData.frameFlags & 1) : undefined,
        timerHz: hz,
        sampleBytes: data.sampleBytes,
        records: data.records.map((r) => ({
          ticks: r.timestampTicks,
          timestampMs: Number(r.timestampTicks) * 1000 / hz,
          data: r.data,
        })),
      };
      if (rvData && state) {
        state.timer = hz;
        state.received += rvData.count;
        state.next = (rvData.nextSample + rvData.count) >>> 0;
      }
      // The UI still needs the last valid samples before the stream closes.
      this.callbacks.onPeriodicBatch(batch);
      received = batch.records.length;
    }
    this.advanceBurst(final, received);
    if (this.client.isWireLoggingEnabled() && this.session && this.session.streamSamplesRx % 16 <= 4) {
      this.callbacks.onWireLog({
        direction: 'RX',
        raw: formatHexPreview(raw, 20),
        summary: describeProbeXFrame(frame),
      });
    }
  }

  private advanceBurst(final: boolean, received: number) {
    if (final && (!this.burst || this.drained)) {
      this.finishStream(received);
    } else if (received && this.session) {
      this.session = { ...this.session, streamSamplesRx: this.session.streamSamplesRx + received };
      this.callbacks.onSessionUpdate(this.session);
    }

    if (final && this.burst && !this.drained) {
      // Give each burst a fresh tag only after draining the previous command.
      const next = { ...this.burst, tag: this.allocTag() };
      this.activeStreamTag = next.tag;
      void this.sendCapture(next).catch(() => { /* reported by sendCapture */ });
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
    const arm = active.arch === 'ARM_CORTEX_M';
    const board = this.session?.firmware?.board;
    const model = arm && (board === 'pico1' || board === 'pico2') ? board : undefined;
    const ap = arm ? cortexTargetAp(targetProfile(this.client.targetId), this.client.getActiveCoreIndex()) : 0;
    const jtag = arm && active.kind === ProbeXDebugTransportKind.ArmJtag;
    const resolve = jtag || (arm && active.kind === ProbeXDebugTransportKind.ArmSwd &&
      ((active.idcodeOrDpidr >>> 12) & 15) === 3);
    const apv2Base = resolve ? await this.client.armMonitorBase(ap) : undefined;
    const extended = apv2Base !== undefined;
    if (resolve && (active !== this.session?.activeTransport || this.activeStreamTag !== null || this.stopPending ||
        ap !== cortexTargetAp(targetProfile(this.client.targetId), this.client.getActiveCoreIndex())))
      throw Error('ARM sampling target changed');
    const pico = model && !extended ? new PicoCapture(model, active.clockHz, ap, regions, periodUs,
      Math.min(this.session?.hello?.probePayloadMax ?? Infinity, this.session?.limits?.respMax ?? Infinity)) : undefined;
    if (!pico && (!Number.isInteger(periodUs) || periodUs < 1)) throw Error('Unsupported sampling period');
    // ADIv6 and JTAG use the same timer-qualified banked window. Never
    // send a legacy APSEL dump to a DPv3 target at an unsupported rate.
    const source = extended && jtag ? 'host' : extended
      ? armScopeSource(ProbeXDebugTransportKind.ArmJtag, active.clockHz, regions, periodUs)
      : pico ? 'burst' : adaptive && arm
      ? armScopeSource(active.kind, active.clockHz, regions, periodUs) : 'probe';
    const tag = this.allocTag();
    // Finite bursts can use the probe timer too. A 16-record cap can
    // rule out its sustained path. For short periods let the probe size
    // frames against its negotiated payload. Keep the burst length and
    // tag rotation independent of framing, and honor non-adaptive callers.
    const autoFrame = (source === 'probe' && (adaptive || extended)) ||
      (source === 'burst' && adaptive && periodUs <= ARM_SHORT_PERIOD_US);
    const payload = pico?.payload ?? (arm
        ? buildArmStrictDumpPayload({
            clockHz: active.clockHz,
            ap, apv2Base: source === 'probe' ? apv2Base : undefined,
            samples: source === 'burst' ? Math.max(1, Math.floor(100000 / periodUs)) : 0,
            periodUs,
            samplesPerFrame: autoFrame ? 0 : samplesPerFrame,
            regions,
          })
        : buildRiscvPeriodicDumpPayload({
            periodUs,
            sampleCount: 0, // continuous
            samplesPerFrame,
            regions: regions.map((r) => ({ addr: this.sbaAddress(r.addr, r.bytes), len: r.bytes, accessSize: 4 })),
          }));

    const tunnelId = arm ? ProbeXTunnel.ArmCoreSight : ProbeXTunnel.RiscvDebug;
    const opcode = arm ? pico?.opcode ?? ProbeXArmOp.STRICT_DUMP : ProbeXRiscvOp.PERIODIC_REGION_DUMP;

    const frame: ProbeXFrame = {
      tunnelId,
      flags: ProbeXFlags.REQ,
      tag,
      opcode,
      aux: 0,
      payload,
    };
    this.armSampleBytes = arm ? regions.reduce((sum, r) => sum + r.bytes, 0) : 0;
    this.rv = arm ? undefined : { bytes: regions.reduce((n, r) => n + r.bytes, 0), regions: regions.length,
      received: 0, next: 0 };
    this.pico = pico;
    this.activeStreamTag = tag;
    if (source === 'burst') this.burst = frame;
    if (source === 'host') this.host = new AbortController();
    if (this.session) {
      this.session = { ...this.session, streaming: true, sampleSource: source };
      this.callbacks.onSessionUpdate(this.session);
    }
    this.client.cancelMonitor();
    if (this.host) {
      const signal = this.host.signal;
      try {
        const producer = this.client.startDesktopPoll({
          periodUs, operations: regions.map(({ addr, bytes }) => ({ address: addr, length: bytes })),
        });
        if (producer) {
          this.producer = producer;
          await producer.ready();
          if (!signal.aborted) void this.drainHost(signal, producer, regions);
        } else {
          void this.pollHost(signal, regions, periodUs);
        }
      } catch (error) {
        if (!signal.aborted) this.samplingFailed(String(error));
        throw error;
      }
      return;
    }
    this.transport.setStreaming?.(true);
    await this.sendCapture(frame);
  }

  private async drainHost(signal: AbortSignal, producer: NativePoll, regions: Region[]) {
    const origin = performance.now();
    const publish = ({ records, skipped, error }: PollResult) => {
      if (signal.aborted) return;
      const samples = records.map(([us, bytes]) => {
        if (bytes.length !== this.armSampleBytes) throw Error('Short host sample');
        const data = Uint8Array.from(bytes);
        let offset = 0;
        for (const region of regions) {
          applicationCode(this.client, region.addr, data.subarray(offset, offset + region.bytes));
          offset += region.bytes;
        }
        return { timestampMs: origin + us / 1000, data };
      });
      if (samples.length) {
        this.callbacks.onPeriodicBatch({ arch: 'ARM_CORTEX_M', sampleBytes: this.armSampleBytes,
          timerHz: 1000, gap: skipped > 0, records: samples });
        if (this.session) this.session = { ...this.session,
          streamSamplesRx: this.session.streamSamplesRx + samples.length };
      }
      if (error) throw Error(error);
    };
    try {
      while (!signal.aborted && !this.drained) {
        await new Promise(resolve => setTimeout(resolve, 16));
        if (!signal.aborted && !this.drained) publish(await producer.read());
      }
      if (!signal.aborted) publish(await producer.stop());
    } catch (error) {
      await producer.stop().catch(() => undefined);
      if (!signal.aborted) this.samplingFailed(String(error));
    } finally {
      if (!signal.aborted) this.finishStream();
    }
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
        const { payload } = await this.client.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.CANCEL_MEMORY_STREAM);
        // Older firmware returns an empty ACK. New probes count in-flight
        // rows as well, so compare only after the tagged stop receipt.
        if (payload.length && this.rv && (payload.length !== 8 ||
            new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, true) !== BigInt(this.rv.received))) {
          const reason = 'RISC-V stop count disagrees with received samples';
          this.samplingFailed(reason);
          throw Error(reason);
        }
      }
      if (this.activeStreamTag === tag) this.finishStream();
    }).finally(() => { this.stopPending = undefined; });
    return this.stopPending;
  }
}
