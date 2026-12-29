// SPDX-License-Identifier: BSD-3-Clause
import { pollCortexQueries } from '../cortexEngine';
import { WebScript, type ScriptRequest } from '../webCortex';
import { BUILTIN_CORTEX, importedCortexTarget, requiresCortexHalt } from '../cortexPackRegistry';
import { memoryProfile } from '../targetRegions';
import { targetProfile } from '../targetProfile';
import { rvCapabilities } from '../rvCapabilities';
import {
  buildHelloPayload,
  parseDebugTransportsResponse,
  parseElectricalCapsResponse,
  parseElectricalStatusResponse,
  parseEnumTunnelsResponse,
  parseFirmwareInfoResponse,
  parseHelloResponse,
  parseLimitsResponse,
  parseNativeDebugCapsResponse,
  PROBEX_PROTOCOL_MAJOR,
  ProbeXControlOp,
  ProbeXDebugTransportKind,
  ProbeXDebugTransportRecord,
  ProbeXElectricalCaps,
  ProbeXElectricalStatus,
  ProbeXNativeDebugCaps,
  ProbeXTunnel,
} from '../probexProtocol';
import type { EvalResult } from '../expressionEvaluator';
import {
  type RtosTaskInfo,
  type Breakpoint,
  type Watchpoint,
  type WatchVariable,
} from '../../types/debugger';
import type {
  ProbeXDiscoveredSession,
  CaptureAction,
  SessionView,
  WatchSample,
  EngineState,
} from '../probeTypes';
import { ProbeXTauriUsbTransport } from '../transport/tauriUsb';
import { RequestQueue } from './requestQueue';

export abstract class SessionState extends RequestQueue {
  abstract releaseTransport(): Promise<void>;
  abstract supportsCapture(action: CaptureAction): boolean;
  protected abstract forgetCortexPoints(): void;
  protected abstract supportsPast(): boolean;

  protected activeCoreIndex = 0;
  protected readonly webScript = new WebScript();
  protected scriptTarget?: string;
  private scriptHalted = false;

  private scriptCommand(request: ScriptRequest) {
    // A rejected concurrent command must not dismiss the active query or
    // terminate the worker owned by another attach.
    this.assertScriptIdle();
    return this.withScriptWire(async exchange => {
      if (this.transport instanceof ProbeXTauriUsbTransport) {
        const sessionId = this.transport.usbSessionId;
        const native = (globalThis as { __TAURI_INTERNALS__?: import('../probeTypes').TauriInternalsLike }).__TAURI_INTERNALS__;
        if (!sessionId || !native?.invoke) throw Error('Desktop Cortex-M session unavailable');
        const stopQueries = pollCortexQueries(this.callbacks.onCortexQuery);
        try {
          return await native.invoke<number>('cortex_lifecycle', { sessionId, request });
        } finally { stopQueries(); }
      }
      if (this.transport.linkKind !== 'webusb') throw Error('Cortex-M scripts require USB');
      return this.webScript.run(request, exchange, this.callbacks.onCortexQuery);
    }).finally(() => this.callbacks.onCortexQueryEnd?.());
  }

  protected scriptAttach(kind: ProbeXDebugTransportKind, clockHz: number, ap: number,
    mode: 'debug' | 'passive' = 'debug') {
    const selected = importedCortexTarget(this.targetId);
    if (!selected) return;
    const { device, packId, flashBank, swdTargetSel, supportPath, imagePath } = selected;
    const explicitView = selected.securityState === 'secure' || selected.securityState === 'non-secure';
    const scripted = device.hasScript || device.debugCores?.some(d => d.hasScript);
    // Even with TrustZone disabled, the MEM-AP can power up in the wrong view.
    // Let the Cortex lifecycle select it on attach/reset and restore it on release.
    const defaultView = selected.securityState === 'disabled' && ['optional', 'yes'].includes(device.coreProfile.trustZone);
    if (!explicitView && !scripted && !defaultView) return;
    if (mode === 'passive' && (explicitView || scripted)) {
      if (!requiresCortexHalt(selected)) return;
      throw Error('Passive attach cannot guarantee the target will keep running. Use Connect and Halt for scripted setup.');
    }
    const core = ap === device.ap ? device : device.debugCores?.find(d => d.ap === ap);
    if (!core) throw Error('No matching Cortex-M script profile for AP' + ap);
    return this.scriptCommand({ action: 'attach', target: {
      vendor: device.vendor, deviceName: device.name, core: core.core, processor: core.processor, ap,
      clockHz, link: kind === ProbeXDebugTransportKind.ArmJtag ? 'jtag' : 'swd',
      // A Flash view belongs to the selected processor only.
      securityState: ap === device.ap ? selected.securityState : undefined,
      bypassIrBits: flashBank?.jtagBypassIrBits ?? device.jtagBypassIrBits, swdTargetSel, supportPath, imagePath,
      packId: packId === BUILTIN_CORTEX ? undefined : packId,
    }}).then(id => {
      this.scriptTarget = selected.id;
      this.scriptHalted = false;
      return id;
    }, error => { this.webScript.close(); throw error; });
  }

  // The transport can be logically lost while its script still owns the AP
  // view. Finish on the original USB session, never after HELLO or a reopen.
  protected lostCleanup?: Promise<Error | undefined>;

  protected retireLostScript() {
    if (!this.scriptTarget || this.lostCleanup || this.session?.reconnectRequired) return;
    if (this.scriptTarget !== this.targetId || this.swoTargetActive || this.session?.streaming) {
      this.markReconnectRequired('Cortex-M ownership changed. AP view restoration unconfirmed.');
      return;
    }
    const original = this.session;
    this.lostCleanup = this.scriptDisconnect().then(() => undefined, error => {
      if (original === this.session) this.markReconnectRequired(String(error));
      return error instanceof Error ? error : Error(String(error));
    });
  }

  protected async drainLostScript() {
    const cleanup = this.lostCleanup;
    const error = await cleanup;
    if (cleanup !== this.lostCleanup) throw Error('Probe connection changed');
    if (error) throw error;
    this.lostCleanup = undefined;
  }

  protected async scriptDisconnect() {
    this.assertScriptIdle();
    const original = this.session;
    try {
      await this.scriptCommand({ action: 'disconnect' }).finally(() => {
        if (original === this.session) {
          this.scriptTarget = undefined;
          this.webScript.close();
        }
      });
    } catch (error) {
      if (original !== this.session) throw error;
      throw this.requireReconnect(new AggregateError([error], 'Cortex-M disconnect failed'));
    }
  }

  protected async scriptControl(action: 'beforeGo' | 'afterHalt' | 'resetHalt') {
    if (this.scriptTarget !== this.targetId) throw Error('Cortex-M target changed. Reattach first.');
    if (action === 'afterHalt' && this.scriptHalted) return;
    this.scriptHalted = false;
    const value = await this.scriptCommand({ action });
    this.scriptHalted = action !== 'beforeGo';
    return value;
  }

  protected async observeArmStop<T extends { halted: boolean }>(stop: T): Promise<T> {
    if (this.scriptTarget) {
      if (stop.halted) await this.scriptControl('afterHalt');
      else this.scriptHalted = false;
    }
    return stop;
  }
  // Compatibility operations, native workbench and GDB use disjoint ranges.
  // The latter two reserve their tokens inside the USB critical section.
  protected operationId = 0;
  protected haltGeneration = 0;

  protected markReconnectRequired(reconnectReason?: string) {
    if (this.session && !this.session.reconnectRequired) {
      this.session = { ...this.session, reconnectRequired: true, reconnectReason };
      this.callbacks.onSessionUpdate(this.session);
    }
  }

  protected requireReconnect(error: unknown): Error {
    const reason = error instanceof AggregateError
      ? [error.message, ...error.errors.map(String)].join(' · ')
      : 'Temporary breakpoint cleanup unconfirmed. ' + String(error);
    this.markReconnectRequired(reason);
    return Error(reason + '. Disconnect and reconnect.');
  }

  protected configPending?: Promise<void>;
  protected configKey = '';
  nativeSession?: SessionView;

  async configureSession(points: (Breakpoint | Watchpoint)[], watches: WatchVariable[], resetHits = false, live = false, attachRevision?: number) {
    const transport = this.transport;
    const session = this.session;
    if (!session || !(transport instanceof ProbeXTauriUsbTransport)) return false;
    // The managed comparator bank is session-wide. Switchable targets use
    // per-hart point ownership until the bank can migrate between harts.
    if (!this.nativeSession && ((targetProfile(this.targetId).cores?.length ?? 1) > 1 ||
        !this.supportsCapture('resume') || !this.supportsPast() || !this.features.triggers)) return false;
    const config = { memory: memoryProfile(this.targetId), points, live: live && this.features.sba, watches: watches.map(({ id, address, type, typeName, haltOnly }) => ({ id, address, type, typeName, haltOnly })),
      payload: Math.min(session.hello.probePayloadMax, session.limits.respMax), resetHits };
    const key = JSON.stringify(config, (k,v) => k === 'hitCount' || k === 'resetHits' ? undefined : v);
    if (attachRevision !== undefined && (this.configPending || this.nativeSession))
      throw Error('Session configuration changed during passive attach');
    if (key === this.configKey && !resetHits && attachRevision === undefined) return true;
    this.configKey = key;
    const apply = async () => {
      const view = await transport.sessionCommand<SessionView>('probex_session_update', { config: { ...config, attachRevision } });
      this.nativeSession = view;
    };
    const pending = this.configPending ? this.configPending.then(apply, apply) : apply();
    this.configPending = pending;
    try { await pending; }
    catch (error) {
      if (this.configPending === pending) this.configKey = '';
      throw error;
    } finally {
      if (this.configPending === pending) this.configPending = undefined;
    }
    return true;
  }

  async takeLiveWatch() {
    if (!(this.transport instanceof ProbeXTauriUsbTransport) || !this.nativeSession || this.configPending) return;
    const generation = this.nativeSession.generation;
    const batch = await this.transport.sessionCommand<{
      sequence: number; failures: number; frames: WatchSample[][];
    } | null>('probex_live_watch', { generation });
    if (!this.configPending && this.nativeSession?.generation === generation) return batch;
  }

  async readySession() {
    while (this.configPending) await this.configPending;
    return this.nativeSession;
  }

  async evaluateBatch(imageId: number, pc: number, revision: number, expressions: string[]) {
    if (!(this.transport instanceof ProbeXTauriUsbTransport)) throw Error('No desktop session');
    await this.readySession();
    return this.transport.sessionCommand<(EvalResult & { expression: string })[]>('probex_evaluate', {
      imageId, pc, expr: '', batch: [revision, expressions], memory: memoryProfile(this.targetId),
    });
  }

  async evaluate(imageId: number, pc: number, expr: string) {
    if (!(this.transport instanceof ProbeXTauriUsbTransport)) throw Error('No desktop session');
    await this.readySession();
    return this.transport.sessionCommand<EvalResult>('probex_evaluate', {
      imageId, pc, expr, memory: memoryProfile(this.targetId),
    });
  }
  get features() { return rvCapabilities(this.rvCaps, this.session?.nativeCaps?.rv32Actions); }

  protected rvCaps = { caps0: 0, caps1: 0 };
  protected rvTriggers = new Map<string, { address: number; kind: 1 | 2 | 3 | 4; size: 0 | 1 | 2 | 4; remove: Uint8Array }>();

  async engineState() {
    if (this.transport instanceof ProbeXTauriUsbTransport) return this.transport.engineState();
  }

  async publishTasks(stop: EngineState, tasks: RtosTaskInfo[]) {
    if (this.transport instanceof ProbeXTauriUsbTransport) return this.transport.publishTasks(stop, tasks);
  }

  protected programmingLoader = false;
  protected swoTargetActive = false;

  get configuringSwoTarget() {
    return this.swoTargetActive;
  }

  protected assertSwoTargetIdle() {
    if (this.swoTargetActive) throw Error('Stop SWO target capture before modifying the target');
  }

  async programming(active: boolean, haltedAccess = false) {
    if (active) this.assertSwoTargetIdle();
    if (active) await this.readySession();
    if (this.transport instanceof ProbeXTauriUsbTransport) {
      await this.transport.programming(active);
      // The built-in STM32 loader drives the halted core via individual
      // engine commands. Imported DFP programming owns a separate Rust pump.
      this.programmingLoader = active && (haltedAccess || !!targetProfile(this.targetId).cortexM);
    } else if (this.getLinkKind() === 'webusb' && (!active || targetProfile(this.targetId).cortexEngine?.builtin)) {
      this.setWebProgramming(active);
    }
  }

  public async discoverTransportsOnly(): Promise<ProbeXDebugTransportRecord[]> {
    await this.transport.open(
      (raw) => this.handleIncomingBytes(raw),
      (reason) => {
        this.rejectAllPending(new Error(reason || 'Transport disconnected'));
      }
    );
    try {
      const helloFrame = await this.request(
        ProbeXTunnel.Control,
        ProbeXControlOp.HELLO,
        buildHelloPayload()
      );
      const hello = parseHelloResponse(helloFrame.payload);
      if (hello.major !== PROBEX_PROTOCOL_MAJOR) throw new Error(`Unsupported ProbeX v${hello.major}`);
      const transportsFrame = await this.request(
        ProbeXTunnel.Control,
        ProbeXControlOp.ENUM_DEBUG_TRANSPORTS
      );
      return parseDebugTransportsResponse(transportsFrame.payload);
    } finally {
      await this.close().catch(() => undefined);
    }
  }

  private async negotiateHello() {
    const helloFrame = await this.request(
      ProbeXTunnel.Control,
      ProbeXControlOp.HELLO,
      buildHelloPayload()
    );
    const hello = parseHelloResponse(helloFrame.payload);
    if (hello.major !== PROBEX_PROTOCOL_MAJOR) throw new Error(`Unsupported ProbeX v${hello.major}`);
    return hello;
  }

  // WebUSB APv2 mutation tokens restart with the Wasm worker. RELEASE alone
  // leaves the probe's previous tokens live, so renew before the next attach.
  protected renewAfterRelease = false;

  // Losing VTref can reset the firmware protocol while USB remains open.
  // HELLO releases the previous debug transport. Never issue it on a live target.
  protected async renewTargetSession() {
    const previous = this.session;
    if (this.lostCleanup) await this.drainLostScript();
    if (previous !== this.session) throw Error('Probe connection changed');
    if (!previous || (!previous.targetLost && !this.renewAfterRelease) || previous.activeTransport || previous.streaming || previous.reconnectRequired)
      throw Error('Cannot renew this probe session');
    const hello = await this.negotiateHello();
    this.renewAfterRelease = false;
    if (this.session !== previous || !this.isConnected()) throw Error('Probe connection changed');
    this.session = { ...previous, hello };
  }

  public async connectAndDiscover(): Promise<ProbeXDiscoveredSession> {
    await this.transport.open(
      (raw) => this.handleIncomingBytes(raw),
      (reason) => {
        this.rejectAllPending(new Error(reason || 'Transport disconnected'));
        this.resetPeriodicStream();
        this.forgetCortexPoints();
        this.lostCleanup = undefined;
        this.scriptTarget = undefined;
        this.webScript.close();
        this.session = null;
        this.callbacks.onSessionUpdate(null);
        this.callbacks.onDisconnected(reason);
      }
    );

    this.callbacks.onWireLog({
      direction: 'SYS',
      raw: `OPEN ${this.transport.label}`,
      summary: `ProbeX USB V2.0 link ready (${this.transport.linkKind})`,
    });

    // §4 Mandatory V2.0 startup sequence: HELLO -> ENUM_TUNNELS -> GET_LIMITS -> GET_FIRMWARE_INFO -> ENUM_DEBUG_TRANSPORTS -> ELECTRICAL -> NATIVE_CAPS
    const hello = await this.negotiateHello();
    this.renewAfterRelease = false;

    const tunnelsFrame = await this.request(ProbeXTunnel.Control, ProbeXControlOp.ENUM_TUNNELS);
    const tunnels = parseEnumTunnelsResponse(tunnelsFrame.payload);

    const limitsFrame = await this.request(ProbeXTunnel.Control, ProbeXControlOp.GET_LIMITS);
    const limits = parseLimitsResponse(limitsFrame.payload);

    const fwFrame = await this.request(ProbeXTunnel.Control, ProbeXControlOp.GET_FIRMWARE_INFO);

    const transportsFrame = await this.request(
      ProbeXTunnel.Control,
      ProbeXControlOp.ENUM_DEBUG_TRANSPORTS
    );
    const transports = parseDebugTransportsResponse(transportsFrame.payload);
    const firmware = parseFirmwareInfoResponse(fwFrame.payload, this.transport.label, transports);

    let electricalCaps: ProbeXElectricalCaps | null = null;
    let electricalStatus: ProbeXElectricalStatus | null = null;
    try {
      const capsRes = await this.request(
        ProbeXTunnel.Control,
        ProbeXControlOp.ELECTRICAL,
        new Uint8Array([0x00])
      );
      electricalCaps = parseElectricalCapsResponse(capsRes.payload);
      if (electricalCaps.flags & 4) {
        const stRes = await this.request(ProbeXTunnel.Control, ProbeXControlOp.ELECTRICAL, new Uint8Array([1]));
        electricalStatus = parseElectricalStatusResponse(stRes.payload);
      }
    } catch {
      // Optional on probes without electrical control
    }

    let nativeCaps: ProbeXNativeDebugCaps | null = null;
    try {
      const ncRes = await this.request(
        ProbeXTunnel.Control,
        ProbeXControlOp.GET_NATIVE_DEBUG_CAPS
      );
      nativeCaps = parseNativeDebugCapsResponse(ncRes.payload);
    } catch {
      // Optional
    }

    this.session = {
      link: this.transport.linkKind,
      deviceLabel: this.transport.label,
      hello,
      firmware,
      tunnels,
      limits,
      transports,
      electricalCaps,
      electricalStatus,
      nativeCaps,
      activeTransport: null,
      streaming: false,
      streamSamplesRx: 0,
    };
    this.callbacks.onSessionUpdate({ ...this.session });
    return this.session;
  }

  public async close(): Promise<void> {
    this.haltGeneration++;
    try {
      if (this.lostCleanup) await this.drainLostScript();
      if (this.session?.activeTransport && !this.session.reconnectRequired) await this.releaseTransport();
    } finally {
      this.scriptTarget = undefined;
      this.webScript.close();
      this.lostCleanup = undefined;
      this.rejectAllPending(new Error('Client closed'));
      this.resetPeriodicStream();
      this.session = null;
      this.forgetCortexPoints();
      this.rvTriggers.clear();
      try {
        await this.transport.close();
      } finally {
        this.callbacks.onSessionUpdate(null);
      }
    }
  }

}
