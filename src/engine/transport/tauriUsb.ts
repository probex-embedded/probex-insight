// SPDX-License-Identifier: BSD-3-Clause
import { StepDelivery, type StepReply } from '../stepDelivery';
import { clearStepTimings, receivedStep } from '../stepTiming';
import { PROBEX_USB_PID, PROBEX_USB_VID, ProbeXArmOp, ProbeXRiscvOp, ProbeXTunnel } from '../probexProtocol';
import { type RtosTaskInfo } from '../../types/debugger';
import type {
  ProbeXConnectionLink,
  IProbeXFrameTransport,
  TauriInternalsLike,
  CaptureAction,
  StepPlan,
  TemporaryPoint,
  ObStepCapture,
  EngineState,
} from '../probeTypes';

export class ProbeXTauriUsbTransport implements IProbeXFrameTransport {
  public readonly linkKind: ProbeXConnectionLink = 'tauri-usb';
  public label = 'ProbeX Desktop · Tauri v2 nusb';
  private openFlag = false;
  private internals: TauriInternalsLike | null = null;
  private callbackId?: number;
  private preferredSerialNumber?: string;

  constructor(preferredSerialNumber?: string) {
    this.preferredSerialNumber = preferredSerialNumber;
  }

  public async open(
    onRxFrame: (bytes: Uint8Array) => void,
    onClosed: (reason?: string) => void
  ): Promise<void> {
    const tauri = (window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
      .__TAURI_INTERNALS__;
    if (!tauri || typeof tauri.invoke !== 'function') {
      throw new Error(
        '当前运行在浏览器 WebUI 中，未检测到 Tauri v2 原生宿主。请打包 Desktop 版或改用 WebUSB 直连 / 本地 USB-WS Daemon。'
      );
    }
    this.internals = tauri;
    if (!tauri.transformCallback) throw new Error('Tauri IPC Channel 不可用');
    // Tauri v2 wraps Channel messages in { index, message }. Large messages
    // arrive via a separate IPC fetch and may overtake one another.
    let next = 0;
    const queued = new Map<number, Uint8Array>();
    const id = tauri.transformCallback((event) => {
      if (this.callbackId !== id || !event || typeof event !== 'object') return;
      if ('end' in event) {
        this.unregister();
        if (this.openFlag) {
          this.openFlag = false;
          onClosed('ProbeX 接收通道已关闭');
        }
        return;
      }
      const { index, message } = event as { index: number; message: number[] | ArrayBuffer };
      if (!Number.isInteger(index) || index < next) return;
      queued.set(index, new Uint8Array(message));
      while (queued.has(next)) {
        onRxFrame(queued.get(next)!);
        queued.delete(next++);
      }
    });
    this.callbackId = id;
    // A step and its invoke receipt can arrive in either order. Resolve by
    // command serial, never by arrival order or the last displayed PC.
    this.stepId = tauri.transformCallback(event => {
      if (this.callbackId !== id || !event || typeof event !== 'object' || !('message' in event)) return;
      this.delivery?.push(event.message);
    });
    if (this.onExternal) {
      // Coalesced GDB notifications are invalidations. Read the latest native
      // revision so a delayed channel event cannot restore an older stop.
      let request = 0;
      this.externalId = tauri.transformCallback(event => {
        if (this.callbackId !== id || !event || typeof event !== 'object' || !('message' in event)) return;
        const seq = ++request;
        void this.engineState().then(state => {
          if (state && this.callbackId === id && seq === request) this.onExternal?.(state);
        }).catch(() => { /* stale connection */ });
      });
    }
    try {
      const opened = await tauri.invoke<[string, number] | string>('probex_v2_open', {
        vid: PROBEX_USB_VID,
        pid: PROBEX_USB_PID,
        serialNumber: this.preferredSerialNumber ?? null,
        onFrame: `__CHANNEL__:${id}`,
        onStep: `__CHANNEL__:${this.stepId}`,
        packedSteps: true,
        binaryStreams: true,
        batchStreams: true,
        onExternal: this.externalId === undefined ? null : `__CHANNEL__:${this.externalId}`,
      });
      if (this.callbackId !== id) throw new Error('ProbeX USB 通道已关闭');
      // The development WebUSB bridge only supplies a display name.
      const [product, sessionId] = typeof opened === 'string' ? [opened, undefined] : opened;
      this.messageSession = (tauri.captureStop || tauri.probeTransfer) ? new AbortController() : undefined;
      this.controlReply = onRxFrame;
      this.sessionId = sessionId;
      if (sessionId !== undefined) this.delivery = new StepDelivery(sessionId, () =>
        tauri.invoke<ObStepCapture | null>('probex_native_snapshot', { sessionId }));
      this.revision = 0;
      this.label = this.preferredSerialNumber?.startsWith('tcp://')
        ? product : `${product || 'ProbeX USB V2.0'} (Tauri nusb)`;
      this.openFlag = true;
    } catch (error) {
      this.unregister();
      throw error;
    }
  }

  onExternal?: (state: EngineState) => void;
  private externalId?: number;
  private stepId?: number;
  private delivery?: StepDelivery;
  private messageSession?: AbortController;
  private revision = 0;

  async engineState() {
    const sessionId = this.sessionId;
    if (!sessionId || !this.openFlag) return;
    const state = await this.internals!.invoke<EngineState>('probex_debug_state', { sessionId });
    if (!this.openFlag || sessionId !== this.sessionId || state.revision < this.revision) return;
    this.revision = state.revision;
    return state;
  }

  async publishTasks(stop: EngineState, tasks: RtosTaskInfo[]) {
    if (stop.sessionId !== this.sessionId || stop.target !== 'halted') return;
    const threads = tasks.map(t => ({
      id: t.tcbAddr >>> 0, name: t.name, state: t.state,
      // A raw TCB stack pointer may still point at a context switch frame.
      pc: t.savedContext ? t.pc : undefined, sp: t.savedContext ? t.sp : undefined,
      fp: t.savedContext?.fp, ra: t.savedContext?.ra,
      registers: t.savedContext?.registers,
    }));
    return this.internals!.invoke<number>('probex_gdb_update_threads', {
      sessionId: stop.sessionId, revision: stop.revision, hart: stop.hart, threads,
    });
  }

  async programming(active: boolean) {
    if (this.sessionId) await this.internals!.invoke('probex_programming', { sessionId: this.sessionId, active });
  }

  private unregister(): void {
    this.messageSession?.abort();
    this.messageSession = undefined;
    this.delivery?.close();
    this.delivery = undefined;
    clearStepTimings();
    if (this.stepId !== undefined) this.internals?.unregisterCallback?.(this.stepId);
    this.stepId = undefined;
    if (this.externalId !== undefined) this.internals?.unregisterCallback?.(this.externalId);
    this.externalId = undefined;
    if (this.callbackId !== undefined) this.internals?.unregisterCallback?.(this.callbackId);
    this.callbackId = undefined;
  }

  private sessionId?: number;
  get usbSessionId() { return this.sessionId; }

  async sessionCommand<T>(cmd: string, args: Record<string, unknown>) {
    const sessionId = this.sessionId;
    if (!this.internals || !sessionId || !this.openFlag) throw Error('USB closed');
    const result = await this.internals.invoke<T>(cmd, { ...args, sessionId });
    if (sessionId !== this.sessionId || !this.openFlag) throw Error('Debug session changed');
    return result;
  }
  private controlReply?: (frame: Uint8Array) => void;
  private captureSerial = 0;
  private activeMonitor?: number;
  private temporaryReceipts = new Set<Promise<void>>();

  // Cancellation is only a request. Wait for Rust to retire the temporary
  // comparator before releasing the transport or aborting the stop channel.
  public async drainTemporaryRuns() {
    if (!this.temporaryReceipts.size) return;
    this.cancelMonitor();
    await Promise.all(this.temporaryReceipts);
  }

  public cancelMonitor() {
    const id = this.activeMonitor;
    if (id === undefined) return;
    this.activeMonitor = undefined;
    void this.internals?.invoke('probex_cancel_monitor', { id, sessionId: this.sessionId }).catch(() => {});
  }

  public async capture(action: CaptureAction, point?: TemporaryPoint, plan?: StepPlan): Promise<ObStepCapture | null> {
    if (!this.internals || !this.openFlag) throw Error('Tauri USB transport is not open');
    const sessionId = this.sessionId;
    const serial = ++this.captureSerial;
    const monitorId = action === 'monitor' || action === 'resume' || action === 'runTo' || plan?.source
      ? serial : undefined;
    if (monitorId !== undefined) this.activeMonitor = monitorId;
    const { onRunning: notify, cursor, chain, input, ...wirePlan } = plan ?? {};
    const after = chain?.tail;
    const previous = chain?.received;
    let release: (() => void) | undefined;
    if (chain) {
      chain.tail = serial;
      chain.received = new Promise<void>(done => { release = done; });
    }
    const id = notify && this.internals.transformCallback?.(event => {
      if (sessionId === this.sessionId && this.activeMonitor === serial && event && typeof event === 'object' && 'message' in event && event.message === serial) notify();
    });
    if (notify && id === undefined) throw Error('Missing Tauri execution channel');
    let complete: (() => void) | undefined;
    const temporary = action === 'runTo' || plan?.source
      ? new Promise<void>(resolve => { complete = resolve; }) : undefined;
    if (temporary) this.temporaryReceipts.add(temporary);
    try {
      const submitted = performance.now(), wall = Date.now();
      const args = {
        action, point, plan: plan ? { ...wirePlan, after } : undefined, serial, sessionId,
        onRunning: id === undefined ? null : `__CHANNEL__:${id}`,
      };
      const ipc = this.internals;
      const signal = this.messageSession?.signal;
      const direct = signal && ipc.captureStop;
      let result: ObStepCapture | null;
      if (action === 'step' && this.delivery) {
        result = await this.delivery.submit(serial, base => {
          const payload = { ...args, base };
          if (direct && (wirePlan.repeat || wirePlan.source)) return direct(payload, signal);
          return ipc.invoke<StepReply>('probex_ob_capture', payload);
        });
      } else if (direct && ((action === 'runTo' && point) || (action === 'resume' && cursor && notify))) {
        // A monitored cursor can return null on cancellation. It must never
        // enter StepDelivery's missing-push recovery or replay the resume.
        const stop = await direct(args, signal);
        if (stop instanceof ArrayBuffer || Array.isArray(stop) ||
            (stop && (stop.session_id !== sessionId || stop.serial !== serial)))
          throw Error('Mismatched native stop receipt');
        result = stop;
      } else {
        result = await ipc.invoke<ObStepCapture | null>('probex_ob_capture', args);
      }
      if (result?.work_us !== undefined && (action === 'step' || action === 'runTo'))
        receivedStep(result, input ?? submitted, submitted, wall, plan?.repeat === 1);
      // Order validation only, not submission. Earlier snapshots must be
      // checked before a later result raises the revision watermark.
      if (previous) await previous;
      if (!this.openFlag || this.sessionId !== sessionId) throw Error('Debug session changed');
      if (chain && (result?.serial !== serial || result.session_id !== sessionId))
        throw Error('Mismatched native step receipt');
      if (result?.registers.length) {
        if (!Number.isSafeInteger(result.revision) || result.revision < this.revision)
          throw Error('Stale debug snapshot');
        this.revision = result.revision;
      }
      return result;
    } finally {
      if (temporary) {
        this.temporaryReceipts.delete(temporary);
        complete?.();
      }
      release?.();
      if (id !== undefined) this.internals.unregisterCallback?.(id);
      if (monitorId === this.activeMonitor) this.activeMonitor = undefined;
    }
  }

  // A byte array can expand to four JSON characters per byte. Stay below
  // Tauri's 8192-byte direct JSON reply limit, with room for the envelope.
  // Large transfers keep the normal fetch path. Select before submitting:
  // a lost receipt must never cause a second write or consume RTT twice.
  private static readonly messageBytes = 1024;

  tryMemoryMessage<T>(args: Record<string, unknown>): Promise<T> | undefined {
    // The halted monitor has a fixed two-field receipt. Keep the full
    // foreground status and all state-changing commands on their own paths.
    const size = args.action === 'halted_status' ? 0
      : args.action === 'read_memory' ? args.length
      : args.action === 'write_memory' && Array.isArray(args.data) ? args.data.length : undefined;
    const signal = this.messageSession?.signal;
    if (!signal || typeof size !== 'number' || size > ProbeXTauriUsbTransport.messageBytes) return;
    return this.internals?.probeTransfer?.<T>('cortex_debug_arm', args, signal);
  }

  public async sendFrame(bytes: Uint8Array, prepareSecondary?: boolean): Promise<void> {
    if (!this.internals || !this.openFlag) {
      throw new Error('Tauri USB transport is not open');
    }
    const sessionId = this.sessionId;
    const args = {
      frame: Array.from(bytes), sessionId, startup: prepareSecondary ? 'rom-park-v1' : undefined, serial: ++this.captureSerial,
    };
    const rtt = (bytes[0] === ProbeXTunnel.ArmCoreSight && bytes[6] === ProbeXArmOp.RTT) ||
      (bytes[0] === ProbeXTunnel.RiscvDebug &&
        (bytes[6] === ProbeXRiscvOp.RTT_READ_UP_SBA || bytes[6] === ProbeXRiscvOp.RTT_WRITE_DOWN_SBA));
    const signal = this.messageSession?.signal;
    const direct = this.internals.probeTransfer;
    const reply = rtt && signal && direct && bytes.length <= ProbeXTauriUsbTransport.messageBytes
      ? await direct<number[] | null>('probex_v2_send', args, signal)
      : await this.internals.invoke<number[] | null>('probex_v2_send', args);
    if (reply && this.openFlag && sessionId === this.sessionId) this.controlReply?.(new Uint8Array(reply));
  }

  public async close(): Promise<void> {
    await this.drainTemporaryRuns();
    this.openFlag = false;
    // Native close sends the final channel event while dropping the reader.
    try {
      if (this.internals) await this.internals.invoke('probex_v2_close', { sessionId: this.sessionId });
    } finally {
      this.unregister();
    }
  }

  public isOpen(): boolean {
    return this.openFlag;
  }
}
