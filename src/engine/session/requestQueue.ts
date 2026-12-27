// SPDX-License-Identifier: BSD-3-Clause
import { DapFault, DapRestoreError, discoverAdiV6 } from './adiV6Discovery';
import { supportsFrame } from '../platform';
import { targetProfile } from '../targetProfile';
import {
  buildArmAttachJtagPayload,
  buildArmDpTransfer,
  buildArmMemReadPayload,
  buildArmNativeDebugPayload,
  buildArmProbeSwdPayload,
  buildConfigurePayload,
  ProbeXDebugTransportKind as Link,
  decodeProbeXFrame,
  describeProbeXFrame,
  encodeProbeXFrame,
  formatHexPreview,
  isSessionFaultFrame,
  PROBEX_HEADER_BYTES,
  ProbeXArmOp,
  ProbeXControlOp,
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

export class ProbeDiscoveryError extends Error {}

type IdentityCommand =
  | ['swd' | 'jtagDpidr' | 'armSnapshot' | 'cpuid', number]
  | ['armJtag', number, 0 | 5]
  | ['dp', number, 0 | 4 | 8, number | undefined]
  | ['configure', number, Link.RiscvJtag | Link.RiscvCjtag]
  | ['interfaceInfo' | 'jtagWake'];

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
    return this.sendRequest(tunnelId, opcode, payload, aux, timeoutMs);
  }

  // Identification runs before a chip is selected. Only these fixed operations
  // may use the unbound link. Public requests still use the target profile.
  protected assertCanIdentify() {
    this.assertScriptIdle();
    if (!this.session || this.session.activeTransport || this.session.streaming ||
        this.session.reconnectRequired || this.webProgramming || !this.transport.isOpen())
      throw new ProbeDiscoveryError('当前连接状态不允许探测，请重新连接调试器');
  }

  // Only discovery can issue these unbound transfers. Never accept an AP
  // address or target memory address from a caller.
  protected async readAdiV6Cpuid(clockHz: number, jtag = false) {
    try {
      return await discoverAdiV6(async (flags, value) => {
        this.assertCanIdentify();
        const body = buildArmDpTransfer(clockHz, 0, value);
        body[4] = flags;
        const { payload } = await this.sendRequest(
          ProbeXTunnel.ArmCoreSight, ProbeXArmOp.TRANSFER_SWD, body, 0, 3500, true
        ).catch(error => {
          if (error instanceof ProbeXResponseError && error.frame.aux === ProbeXStatus.IO_FAULT)
            throw new DapFault();
          throw error;
        });
        const read = value === undefined;
        if (payload[0] === 4) throw new DapFault();
        if (payload[0] !== 1 || payload.length !== (read ? 8 : 4)) throw Error('Invalid DAP response');
        return read ? new DataView(payload.buffer, payload.byteOffset).getUint32(4, true) : 0;
      }, jtag);
    } catch (error) {
      if (error instanceof DapRestoreError)
        throw new ProbeDiscoveryError('无法恢复调试端口状态，请重新连接调试器');
      throw error;
    }
  }

  protected async identityRequest(...cmd: IdentityCommand): Promise<ProbeXFrame> {
    this.assertCanIdentify();
    const send = (tunnel: number, op: number, payload: Uint8Array) =>
      this.sendRequest(tunnel, op, payload, 0, 3500, true);
    const arm = (op: ProbeXArmOp, payload: Uint8Array) => send(ProbeXTunnel.ArmCoreSight, op, payload);
    switch (cmd[0]) {
      case 'jtagDpidr': return arm(ProbeXArmOp.TRANSFER_SWD, buildArmDpTransfer(cmd[1], 0));
      case 'swd': return arm(ProbeXArmOp.PROBE_SWD, buildArmProbeSwdPayload(cmd[1]));
      case 'armJtag': return arm(ProbeXArmOp.ATTACH_JTAG, buildArmAttachJtagPayload(cmd[1], cmd[2]));
      case 'dp': return arm(ProbeXArmOp.TRANSFER_SWD, buildArmDpTransfer(cmd[1], cmd[2], cmd[3]));
      case 'armSnapshot': return arm(ProbeXArmOp.NATIVE_DEBUG, buildArmNativeDebugPayload({ action: 1, clockHz: cmd[1], ap: 0 }));
      case 'cpuid': return arm(ProbeXArmOp.MEM_READ, buildArmMemReadPayload(cmd[1], 0xe000_ed00, 1, 0));
      case 'configure': return send(ProbeXTunnel.Control, ProbeXControlOp.CONFIGURE, buildConfigurePayload(cmd[2], cmd[1]));
      case 'interfaceInfo': return send(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.GET_INTERFACE_INFO, new Uint8Array());
      case 'jtagWake': return send(ProbeXTunnel.RawJtag, 2, new Uint8Array([0, 24, 0, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0x2a]));
    }
  }

  private async sendRequest(tunnelId: number, opcode: number, payload: Uint8Array, aux: number, timeoutMs: number, identifying = false) {
    if (!this.transport.isOpen()) {
      throw new Error('ProbeX V2.0 session is not connected');
    }
    if (this.session?.reconnectRequired && !(tunnelId === ProbeXTunnel.RiscvDebug &&
        (opcode === ProbeXRiscvOp.HALT || opcode === ProbeXRiscvOp.GET_HART_STATUS))) {
      throw Error('Disconnect and reconnect before continuing');
    }
    if (!identifying && !this.allowsFrame(tunnelId, opcode, payload))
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
    // A Pico worker may send up to five complete 0x10 data frames per USB IN.
    // Validate the entire transfer before delivering any constituent block.
    if (raw[0] === ProbeXTunnel.ArmCoreSight && raw[1] === ProbeXFlags.STREAM_MORE &&
        raw[6] === ProbeXArmOp.SAMPLE_STREAM && raw.length >= PROBEX_HEADER_BYTES) {
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const tag = view.getUint16(2, true);
      if (tag !== this.getActiveStreamTag()) return;
      const frames: Uint8Array[] = [];
      for (let off = 0; off < raw.length;) {
        if (off + PROBEX_HEADER_BYTES > raw.length || raw[off] !== raw[0] || raw[off+1] !== raw[1] ||
            view.getUint16(off+2, true) !== tag || raw[off+6] !== raw[6] || raw[off+7] !== 0) return;
        const end = off + PROBEX_HEADER_BYTES + view.getUint16(off+4, true);
        if (end > raw.length) return;
        frames.push(raw.subarray(off, end));
        off = end;
      }
      if (frames.length > 1) {
        for (const bytes of frames) this.receiveFrame(bytes);
        return;
      }
    }
    this.receiveFrame(raw);
  }

  private receiveFrame(raw: Uint8Array): void {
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

    if (typeBits === ProbeXFlags.STREAM ||
        (typeBits === ProbeXFlags.RESP && frame.tag === this.getActiveStreamTag() &&
         frame.tunnelId === ProbeXTunnel.ArmCoreSight &&
         (frame.opcode === ProbeXArmOp.PERIODIC_DUMP || frame.opcode === ProbeXArmOp.SAMPLE_STREAM))) {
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
