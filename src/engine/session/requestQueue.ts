// SPDX-License-Identifier: BSD-3-Clause
import { supportsFrame } from '../platform';
import { targetProfile } from '../targetProfile';
import {
  decodeProbeXFrame,
  describeProbeXFrame,
  encodeProbeXFrame,
  formatHexPreview,
  isSessionFaultFrame,
  ProbeXArmOp,
  ProbeXControlOp,
  ProbeXDebugTransportKind,
  ProbeXFlags,
  ProbeXFrame,
  ProbeXRiscvOp,
  ProbeXStatus,
  ProbeXTunnel,
  statusName,
} from '../probexProtocol';
import type {
  ProbeXConnectionLink,
  ProbeXDiscoveredSession,
  IProbeXFrameTransport,
  ProbeXClientCallbacks,
} from '../probeTypes';

export class ProbeXResponseError extends Error {
  constructor(readonly frame: ProbeXFrame) {
    super(`ProbeX error ${statusName(frame.aux)} (tunnel=0x${frame.tunnelId.toString(16)} op=0x${frame.opcode.toString(16)})`);
  }
}

export class ProbeXTimeout extends Error {}

interface PendingReq {
  tunnelId: number;
  opcode: number;
  resolve: (frame: ProbeXFrame) => void;
  reject: (err: Error) => void;
  startedAt: number;
  timer: number;
}

export abstract class RequestQueue {
  protected abstract handleStreamFrame(frame: ProbeXFrame, raw: Uint8Array): void;
  protected abstract samplingFailed(message: string): void;
  protected abstract resetPeriodicStream(): void;

  protected transport: IProbeXFrameTransport;
  protected callbacks: ProbeXClientCallbacks;
  private nextTag = 1;
  private webProgramming = false;
  private scriptBusy = false;

  protected assertScriptIdle() {
    if (this.scriptBusy) throw Error('Cortex-M script in progress');
  }

  protected async withScriptWire<T>(run: (exchange: import('../webCortex').WebCortexExchange) => Promise<T>) {
    if (this.webProgramming || this.scriptBusy || this.pending.size || this.session?.streaming ||
        !this.session || this.session.reconnectRequired) throw Error('Cortex-M session busy or disconnected');
    const session = this.session;
    this.scriptBusy = true;
    try {
      const result = await run(({ tunnel, opcode, body, timeout }) => {
        if (!this.scriptBusy || this.session !== session) throw Error('Cortex-M session changed');
        return this.exchangeArm(tunnel, opcode, body, timeout);
      });
      if (session !== this.session) throw Error('Cortex-M session changed');
      return result;
    } finally { this.scriptBusy = false; }
  }

  protected setWebProgramming(active: boolean) {
    if (active && (this.scriptBusy || this.webProgramming || this.pending.size || this.session?.activeTransport || this.session?.streaming))
      throw Error('WebUSB is busy');
    this.webProgramming = active;
  }

  async cortexExchange(tunnel: number, opcode: number, body: Uint8Array, timeout: number) {
    if (!this.webProgramming) throw Error('Cortex-M programming lease required');
    return this.exchangeArm(tunnel, opcode, body, timeout);
  }

  private async exchangeArm(tunnel: number, opcode: number, body: Uint8Array, timeout: number) {
    if (this.transport.linkKind !== 'webusb' || this.pending.size ||
        (tunnel !== ProbeXTunnel.ArmCoreSight && !(tunnel === ProbeXTunnel.Control && opcode === ProbeXControlOp.RELEASE)))
      throw Error('Cortex-M programming lease required');
    try {
      const frame = await this.sendRequest(tunnel, opcode, body, 0, timeout);
      return { status: frame.aux, body: frame.payload };
    } catch (error) {
      // DAP batch failures can include partial receipts. Forward them intact.
      if (error instanceof ProbeXResponseError && error.frame.aux !== 0)
        return { status: error.frame.aux, body: error.frame.payload };
      throw error;
    }
  }
  private pending = new Map<number, PendingReq>();
  protected session: ProbeXDiscoveredSession | null = null;
  abstract getActiveStreamTag(): number | null;
  protected wireLoggingEnabled = true;
  get targetId() { return this.callbacks.targetChipId?.() ?? ''; }
  constructor(transport: IProbeXFrameTransport, callbacks: ProbeXClientCallbacks) {
    this.transport = transport;
    this.callbacks = callbacks;
  }

  public setWireLoggingEnabled(enabled: boolean): void {
    this.wireLoggingEnabled = enabled;
  }

  public isWireLoggingEnabled(): boolean {
    return this.wireLoggingEnabled;
  }

  public getSession(): ProbeXDiscoveredSession | null {
    return this.session;
  }

  public isConnected(): boolean {
    return this.transport.isOpen();
  }

  public getLinkKind(): ProbeXConnectionLink {
    return this.transport.linkKind;
  }

  protected allocTag(): number {
    const tag = this.nextTag;
    this.nextTag = this.nextTag >= 0x7fff ? 1 : this.nextTag + 1;
    return tag;
  }

  protected allowsFrame(tunnel: number, opcode: number, payload: Uint8Array) {
    const bound = this.session?.activeTransport?.wchTargetId;
    if (bound && bound !== this.targetId && tunnel === ProbeXTunnel.RiscvDebug) return false;
    return supportsFrame(this.targetId, tunnel, opcode, payload);
  }

  public async request(
    tunnelId: number,
    opcode: number,
    payload: Uint8Array = new Uint8Array(0),
    aux = 0,
    timeoutMs = 3500
  ): Promise<ProbeXFrame> {
    this.assertScriptIdle();
    if (this.webProgramming) throw Error('Cortex-M programming in progress');
    // Match Arm::regs. A pipelined banked read can lose the JTAG link
    // when TCK outruns the target core. Keep writes and SWD batches intact.
    const link = this.session?.activeTransport;
    if (tunnelId === ProbeXTunnel.ArmCoreSight && opcode === ProbeXArmOp.CORE_REGISTER_BATCH &&
        link?.kind === ProbeXDebugTransportKind.ArmJtag && link.clockHz > 1_000_000 &&
        payload[5]! > 1 && payload[5]! <= 32 && payload.length === 6 + 6 * payload[5]! &&
        payload.every((v, i) => i < 6 || i % 6 !== 0 || v === 0)) {
      const result = new Uint8Array(1 + 5 * payload[5]!);
      result[0] = payload[5]!;
      const single = payload.slice(0, 12);
      single[5] = 1;
      let reply: ProbeXFrame | undefined;
      for (let i = 0; i < result[0]!; i++) {
        if (this.session?.activeTransport !== link) throw Error('JTAG link changed during register read');
        single.set(payload.subarray(6 + i * 6, 12 + i * 6), 6);
        reply = await this.sendRequest(tunnelId, opcode, single, aux, timeoutMs);
        if (reply.payload.length !== 6 || reply.payload[0] !== 1 || reply.payload[1] !== 0)
          throw Error('Cortex-M register read failed at selector ' + single[7]);
        result.set(reply.payload.subarray(1), 1 + i * 5);
      }
      return { ...reply!, payload: result };
    }
    return this.sendRequest(tunnelId, opcode, payload, aux, timeoutMs);
  }

  private async sendRequest(tunnelId: number, opcode: number, payload: Uint8Array, aux: number, timeoutMs: number) {
    if (!this.transport.isOpen()) {
      throw new Error('ProbeX V2.0 session is not connected');
    }
    if (this.session?.reconnectRequired && !(tunnelId === ProbeXTunnel.RiscvDebug &&
        (opcode === ProbeXRiscvOp.HALT || opcode === ProbeXRiscvOp.GET_HART_STATUS))) {
      throw Error('Disconnect and reconnect before continuing');
    }
    if (!this.allowsFrame(tunnelId, opcode, payload))
      throw Error('当前版本不支持此调试接口');
    const tag = this.allocTag();
    const frame: ProbeXFrame = {
      tunnelId,
      flags: ProbeXFlags.REQ,
      tag,
      opcode,
      aux,
      payload,
    };
    const encoded = encodeProbeXFrame(frame);

    this.callbacks.onMetricsDelta({ rpcTx: 1 });
    if (this.wireLoggingEnabled) {
      this.callbacks.onWireLog({
        direction: 'TX',
        raw: formatHexPreview(encoded, 28),
        summary: describeProbeXFrame(frame),
      });
    }

    const promise = new Promise<ProbeXFrame>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        this.pending.delete(tag);
        reject(
          new ProbeXTimeout(
            `ProbeX timeout waiting for tunnel=0x${tunnelId.toString(16)} op=0x${opcode.toString(16)} tag=${tag}`
          )
        );
      }, timeoutMs) as unknown as number;
      this.pending.set(tag, { tunnelId, opcode, resolve, reject, startedAt: performance.now(), timer });
    });

    const prepareCpu1 = tunnelId === ProbeXTunnel.RiscvDebug && opcode === ProbeXRiscvOp.SELECT_HART &&
      targetProfile(this.targetId).release === 'rom-park-v1' &&
      this.session?.activeTransport?.idcodeOrDpidr === targetProfile(this.targetId).idcode;
    void this.transport.sendFrame(encoded, prepareCpu1 || undefined).catch((err) => {
      const pending = this.pending.get(tag);
      if (pending) {
        this.pending.delete(tag);
        globalThis.clearTimeout(pending.timer);
        pending.reject(err);
      }
    });
    return promise;
  }

  public async sendRawRequest(
    tunnelId: number,
    opcode: number,
    payload: Uint8Array,
    aux = 0
  ): Promise<ProbeXFrame> {
    return this.request(tunnelId, opcode, payload, aux);
  }

  protected handleIncomingBytes(raw: Uint8Array): void {
    const frame = decodeProbeXFrame(raw);
    if (!frame) return;

    this.callbacks.onMetricsDelta({ framesRx: 1, bytesRx: raw.byteLength });

    if (isSessionFaultFrame(frame)) {
      this.callbacks.onWireLog({
        direction: 'SYS',
        raw: formatHexPreview(raw, 16),
        summary: 'SESSION_FAULT (tag=0, LENGTH_MISMATCH) — session reset required',
      });
      const error = new Error('ProbeX SESSION_FAULT (LENGTH_MISMATCH). Disconnect and reconnect.');
      this.rejectAllPending(error);
      if (this.session) {
        this.resetPeriodicStream();
        this.session = { ...this.session, activeTransport: null, streaming: false };
        this.callbacks.onSessionUpdate(this.session);
        this.callbacks.onSamplingError?.(error.message);
      }
      return;
    }

    const typeBits = frame.flags & ProbeXFlags.TYPE_MASK;

    if (typeBits === ProbeXFlags.STREAM) {
      this.handleStreamFrame(frame, raw);
      return;
    }

    if (frame.tag === this.getActiveStreamTag() && typeBits === ProbeXFlags.RESP &&
        (frame.flags & ProbeXFlags.ERROR || frame.aux !== ProbeXStatus.OK) &&
        ((frame.tunnelId === ProbeXTunnel.RiscvDebug && frame.opcode === ProbeXRiscvOp.PERIODIC_REGION_DUMP) ||
         (frame.tunnelId === ProbeXTunnel.ArmCoreSight && frame.opcode === ProbeXArmOp.STRICT_DUMP))) {
      this.samplingFailed(statusName(frame.aux));
      return;
    }
    const pending = this.pending.get(frame.tag);
    if (this.wireLoggingEnabled) {
      this.callbacks.onWireLog({
        direction: 'RX',
        raw: formatHexPreview(raw, 28),
        summary: describeProbeXFrame(frame),
      });
    }

    if (!pending || typeBits !== ProbeXFlags.RESP || frame.tunnelId !== pending.tunnelId ||
        frame.opcode !== pending.opcode) return;
    this.pending.delete(frame.tag);
    globalThis.clearTimeout(pending.timer as unknown as ReturnType<typeof setTimeout>);
    const latencyMs = performance.now() - pending.startedAt;
    this.callbacks.onMetricsDelta({ rpcRx: 1, latencyMs });

    if ((frame.flags & ProbeXFlags.ERROR) !== 0 || frame.aux !== ProbeXStatus.OK) {
      pending.reject(new ProbeXResponseError(frame));
      return;
    }
    pending.resolve(frame);
  }

  protected rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      globalThis.clearTimeout(p.timer as unknown as ReturnType<typeof setTimeout>);
      p.reject(err);
    }
    this.pending.clear();
  }

}
