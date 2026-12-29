// SPDX-License-Identifier: BSD-3-Clause
import { collectArmContext } from '../armExecutionContext';
import { WebScript } from '../webCortex';
import { runWebPlan } from '../webPlan';
import type { TauriInternalsLike } from '../probeTypes';
import { webStepPlan } from '../webStepPlan';
import { NativePoll, type PollPlan, type PollResult } from './nativePoll';
import { applicationCode } from '../hpmStep';
import type { NativeRule } from '../nativeBreakpoint';
import { memoryProfile } from '../targetRegions';
import { ramPolicy, sbaAddress } from '../targetMemory';
import { watchSpan } from '../watchTypes';
import { BUILTIN_CORTEX } from '../cortexPackRegistry';
import { cortexDebugProfile, cortexTargetAp, cortexTransportTarget, targetProfile } from '../targetProfile';
import {
  buildArmCoreRegBatchPayload,
  buildArmApSnapshot,
  parseArmApSnapshot,
  buildTaskWalk,
  parseTaskWalk,
  buildRvReadv,
  parseRvExact,
  parseRvWait,
  parseRvStopSnapshot,
  type RvStop,
  buildArmMemReadPayload,
  buildArmMemWritePayload,
  buildArmNativeDebugPayload,
  buildRiscvCsrBatchPayload,
  buildRiscvNativePayload,
  buildRiscvReadMemoryPayload,
  buildRiscvReadRegBatchPayload,
  buildRiscvWriteMemoryPayload,
  buildRv32WriteRegBatch,
  rv32TriggerArgs,
  rv32RemovalArgs,
  rv32StepPastArgs,
  parseRv32StepPast,
  formatHexPreview,
  parseArmCoreRegBatchResponse,
  ArmDebugFailure,
  parseArmNativeDebugResponse,
  parseRiscvCsrBatchResponse,
  parseRiscvHartStatusResponse,
  parseRiscvReadRegBatchResponse,
  ProbeXArmOp,
  ProbeXDebugTransportKind,
  ProbeXRiscvOp,
  ProbeXStatus,
  ProbeXTunnel,
  statusName,
} from '../probexProtocol';
import type { CaptureAction, StepPlan, TemporaryPoint, ObStepCapture } from '../probeTypes';
import { ProbeXTauriUsbTransport } from '../transport/tauriUsb';
import { SessionState } from './sessionState';
import { ProbeXResponseError, ProbeXTimeout } from './requestQueue';

type NativePointReply = { installed?: number | null; fpbFull?: boolean; primary: number; cleanup: number; token: number; detail: number; slot: number | null; matches: number };
type NativePointOp = 'Inventory' | { InstallGroup: { addresses: number[]; count: number } } | { Install: { kind: 'Execute' | 'Read' | 'Write' | 'Access'; address: number; size: number } } | { Remove: { point_id: number } };
type RegisterOp = { Read: number } | { Write: [number, number] };

export class TriggerBankFull extends Error {}

export abstract class RiscvDebug extends SessionState {
  protected armAp(): number {
    return cortexTargetAp(cortexTransportTarget(this.targetId), this.activeCoreIndex);
  }

  // This lease is local to one observed running core, never a blanket
  // resume-on-detach policy. Explicit run control supersedes it.
  private inspectionHalt?: () => boolean;

  public async haltForInspection() {
    const active = this.session?.activeTransport;
    if (!active || active.arch !== 'ARM_CORTEX_M') throw Error('Expected Cortex-M target');
    const chip = this.targetId;
    const ap = this.armAp();
    const current = () => this.session?.activeTransport === active && !this.session.reconnectRequired &&
      !this.session.targetLost && this.targetId === chip && this.armAp() === ap && this.isConnected();
    const before = await this.pollTargetHalted();
    if (!current()) throw Error('Cortex-M session changed');
    if (before.halted) return before;
    await this.halt(false);
    if (!current()) throw Error('Cortex-M session changed');
    const stopped = await this.pollTargetHalted();
    if (!current() || !stopped.halted) throw Error('Cortex-M halt unconfirmed');
    // BKPT, DWT, vector catch and external halt belong to the target/user.
    if (stopped.dfsr !== undefined && !(stopped.dfsr & ~1)) this.inspectionHalt = current;
    return stopped;
  }

  protected async restoreInspectionHalt() {
    const current = this.inspectionHalt;
    if (!current) return;
    if (!current()) throw Error('Cortex-M session changed before release');
    const stop = await this.pollTargetHalted();
    if (!current()) throw Error('Cortex-M session changed before resume');
    if (this.inspectionHalt !== current) return;
    this.inspectionHalt = undefined;
    if (!stop.halted || stop.dfsr === undefined || (stop.dfsr & ~1)) return;
    await this.resume(current);
    if (!current() || (await this.pollTargetHalted()).halted || !current())
      throw Error('Cortex-M resume unconfirmed');
  }

  private thumbUncertain = false;
  private readonly webBreakpoints = new Map<number, Map<number, { token:number; address:number; slot?:number }>>();
  private readonly pendingArmRemovals = new Map<number, number>();
  private readonly fpbOwned = new Set<number>();
  private readonly watchTraceEnabled = new Set<number>();

  protected watchTraceInUse() {
    return this.armWatches.size !== 0 || this.nativeWatches.size !== 0 || this.watchTraceEnabled.has(this.armAp());
  }

  protected forgetCortexPoints() {
    this.inspectionHalt = undefined;
    this.thumbUncertain = false;
    this.webBreakpoints.clear();
    this.fpbOwned.clear();
    this.pendingArmRemovals.clear();
    this.armWatches.clear();
    this.nativeWatches.clear();
    this.watchTraceEnabled.clear();
  }

  // SWO now needs TRCENA independently of any active watchpoints.
  protected retainSwoTrace() {
    this.watchTraceEnabled.delete(this.armAp());
  }

  private async releaseWatchTrace() {
    const ap = this.armAp();
    if (!this.watchTraceEnabled.has(ap) || [...this.armWatches.keys()].some(key => key >> 8 === ap)) return;
    const demcr = await this.armWord(0xe000edfc);
    await this.armWriteWord(0xe000edfc, demcr & ~(1 << 24));
    if ((await this.armWord(0xe000edfc)) & (1 << 24)) throw Error('DEMCR restore failed');
    this.watchTraceEnabled.delete(ap);
  }

  private readonly nativeWatches = new Map<number, { token: number; desktop: boolean }>();
  private readonly armWatches = new Map<number, {
    address: number; mask: number; fn: number; before: number[]; v8: boolean;
  }>();

  // Firmware uses a monotonically increasing transaction token. For INSTALL
  // that token also becomes the point ID, independent of the UI slot.
  private async webArmCommand(action: 1 | 2 | 3 | 4 | 7 | 8, argument = 0, descriptor = 0x00020001, statusAp?: number) {
    const active = this.session?.activeTransport;
    if (!active) throw Error('No active Cortex-M transport');
    if (this.webScript.requiresExtendedAddress) throw Error('APSEL command is unavailable for an APv2 target');
    const selected = this.armAp();
    const ap = action === 1 ? statusAp ?? selected : selected;
    const clockHz = active.clockHz;
    const token = action === 1 ? 0 : ++this.operationId;
    if (token > 0xffffffff) throw Error('ARM operation token exhausted');
    const send = (payload: Uint8Array) => this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.NATIVE_DEBUG, payload);
    let response;
    try {
      response = await send(buildArmNativeDebugPayload({
        action, ap, clockHz, token, argument,
        option: action >= 2 && action <= 4 ? 20 : 0,
        extraArg: action === 7 ? descriptor : undefined,
      }));
    } catch (error) {
      if (!token || !(error instanceof ProbeXTimeout)) throw error;
      // RESULT returns the cached original receipt. Never replay a mutation.
      response = await send(buildArmNativeDebugPayload({ action: 9, ap, clockHz, token }));
    }
    let receipt;
    try {
      receipt = parseArmNativeDebugResponse(response.payload, action);
    } catch (error) {
      // Firmware retains the point ID if installation succeeded but resume
      // failed, or rollback left a dirty comparator. Only trust a matching receipt.
      if (action === 7 && error instanceof ArmDebugFailure && error.receipt.token === token &&
          (error.receipt.detail & 0xff) === (descriptor & 0xff) && this.armAp() === ap && this.session?.activeTransport === active) {
        try {
          await this.webArmCommand(8, token);
        } catch (cleanup) {
          this.pendingArmRemovals.set(token, ap);
          throw new AggregateError([error, cleanup], 'ARM breakpoint cleanup pending', { cause: cleanup });
        }
      }
      throw error;
    }
    if (receipt.token !== token || selected !== this.armAp() || active !== this.session?.activeTransport) throw Error('Mismatched ARM command receipt');
    if (action < 7 && (!(receipt.flags & 4) || ((receipt.dhcsr & (1 << 17)) && !(receipt.flags & 8))))
      throw Error('Missing ARM core or PC evidence');
    // Match programmer::completed_step_control. Keep DFSR and the receipt
    // intact for stop classification. Never retry a completed step.
    if (action === 4 && (receipt.dhcsr & 0x026f0005) === 0x30005) {
      const control = 3 | (receipt.dhcsr & 8);
      await this.armWriteWord(0xe000edf0, (0xa05f0000 | control) >>> 0);
      if (((await this.armWord(0xe000edf0)) & 0x0203000f) !== (0x30000 | control))
        throw Error('Cortex-M step halt readback failed');
    }
    return receipt;
  }

  protected async armWord(address: number) {
    const data = await this.readMemory(address, 4);
    return new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true);
  }

  protected async armWriteWord(address: number, value: number) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    await this.writeMemory(address, bytes);
  }

  private async releaseWebFpb(ap: number) {
    if (this.armAp() !== ap || !this.fpbOwned.has(ap) || this.webBreakpoints.get(ap)?.size ||
        [...this.pendingArmRemovals.values()].includes(ap)) return;
    if (await this.armWord(0xe0002000) & 1) {
      await this.armWriteWord(0xe0002000, 2);
      if (await this.armWord(0xe0002000) & 1) throw Error('FP_CTRL restore failed');
    }
    this.fpbOwned.delete(ap);
  }

  protected async clearArmWatches() {
    const failures: unknown[] = [];
    for (const key of [...this.armWatches.keys(), ...this.nativeWatches.keys()]) {
      if (key >> 8 === this.armAp()) {
        try { await this.removeWatchpoint(key & 255); } catch (error) { failures.push(error); }
      }
    }
    if (failures.length) throw Error(failures.join(', '));
  }

  public async clearCortexDebugPoints(): Promise<void> {
    this.assertSwoTargetIdle();
    if (this.session?.activeTransport?.arch !== 'ARM_CORTEX_M') return;
    await this.clearArmWatches();
    const engine = this.desktopCortexDebug<Record<string, unknown>>('clear_breakpoints');
    if (engine) await engine;
    else {
      for (const [token, ap] of this.pendingArmRemovals) {
        if (ap !== this.armAp()) continue;
        await this.webArmCommand(8, token);
        this.pendingArmRemovals.delete(token);
      }
      const tokens = this.webBreakpoints.get(this.armAp());
      if (tokens) for (const id of tokens.keys()) await this.removeBreakpoint(id);
      await this.releaseWebFpb(this.armAp());
    }
    await this.releaseWatchTrace();
  }

  async armNativeProfile(apv2Base?: number) {
    const profile = this.desktopCortexDebug<{
      actions: number; maxWaitMs: number; trackedPoints: number; maxGroup: number;
      apv2: boolean; apv2Extensions: boolean; fpbFull: boolean; waitEvent: boolean;
    } | null>('native_profile', { apv2Base });
    return profile ?? null;
  }

  /** ADIv6 component base is independent of the APSEL used by legacy commands. */
  async armApv2(base: number, operation: 'status' | 'halt' | 'resume' | 'step' | 'registers' | 'step_registers'
    | { wait: { after: number; wait_ms: number } }) {
    this.assertSwoTargetIdle();
    if (!Number.isSafeInteger(base) || base < 0 || base >= 2 ** 52 || base % 4096 !== 0) {
      throw Error('Invalid ADIv6 MEM-AP component base');
    }
    const request = this.desktopCortexDebug<{
      receipt: { token: number; stop_id: number | null; pc: number | null };
      observation?: { stop_id: number | null; pc: number | null };
      core: { halted: boolean; dhcsr: number; dfsr: number; lockup: boolean; reset_sticky: boolean };
      registers: number[] | null;
    }>('apv2', { apv2Base: base, apv2Action: operation });
    if (!request) throw Error('APv2 requires a desktop or WebUSB Cortex-M debug engine');
    return request;
  }

  /** The native bridge preserves the complete APv2 address and shares mutation tokens with run control. */
  async armRegisterBatch(registerOps: RegisterOp[], apv2Base?: number) {
    if (registerOps.some(op => 'Write' in op)) this.assertSwoTargetIdle();
    const request = this.desktopCortexDebug<{
      cleanup_status: string | null;
      items: Array<{ selector: number; write: boolean; status: string | null; value: number }>;
    }>('register_batch', { registerOps, apv2Base });
    if (!request) throw Error('Register batches require a desktop or WebUSB Cortex-M debug engine');
    return request;
  }

  // Raw native handles belong to this debug route. The caller owns even a
  // retained prefix on a failed install, independently of UI breakpoint IDs.
  async armNativeGroup(addresses: number[], apv2Base?: number) {
    const count = addresses.length;
    if (!count || count > 16 || new Set(addresses).size !== count ||
        addresses.some(pc => !Number.isInteger(pc) || pc < 0 || pc > 0xffffffff || pc % 2))
      throw Error('Expected 1..16 distinct halfword-aligned addresses');
    const reply = await this.armNativePoint({ InstallGroup: {
      count, addresses: addresses.concat(Array<number>(16 - count).fill(0)),
    } }, apv2Base);
    const n = reply.installed;
    if (n == null || !Number.isInteger(n) || n < 0 || n > count ||
        !Number.isInteger(reply.token) || reply.token < 1 || reply.token + count - 1 > 0xffffffff)
      throw Error('Unconfirmed native breakpoint group');
    return { ...reply, handles: Array.from({ length: n }, (_, i) => reply.token + i) };
  }

  async armNativePoint(pointOp: NativePointOp, apv2Base?: number) {
    if (pointOp !== 'Inventory') this.assertSwoTargetIdle();
    const request = this.desktopCortexDebug<NativePointReply>('native_point', { pointOp, apv2Base });
    if (!request) throw Error('Native points require a desktop or WebUSB Cortex-M debug engine');
    return request;
  }

  private async watchCapabilities() {
    const desktop = this.desktopCortexDebug<number>('native_caps');
    if (desktop) return { desktop: true, actions: await desktop };
    const active = this.session?.activeTransport;
    const flags = active?.kind === ProbeXDebugTransportKind.ArmJtag ? active.jtagFlags : active?.swdFlags;
    if (!((flags ?? 0) & 0x2000)) return { desktop: false, actions: 0 };
    const { payload } = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.NATIVE_DEBUG, new Uint8Array([0]));
    if (payload.length !== 8 || payload[0] !== 1) throw Error('Invalid native Cortex-M capabilities');
    return { desktop: false, actions: new DataView(payload.buffer, payload.byteOffset).getUint32(4, true) };
  }

  protected desktopCortexDebug<T>(action: string, args: Record<string, unknown> = {}): Promise<T> | undefined {
    if (this.session?.reconnectRequired) throw Error('Disconnect and reconnect before continuing');
    if (this.webScript.handles(action)) {
      if (!this.scriptTarget || this.scriptTarget !== this.targetId || this.programmingLoader)
        throw Error('Cortex-M target changed. Reattach first.');
      this.assertScriptIdle();
      return this.withScriptWire(exchange => this.webScript.debug<T>(action,
        action === 'status' && typeof args.ap === 'number' ? args.ap : this.armAp(), args, exchange));
    }
    if (!(this.transport instanceof ProbeXTauriUsbTransport)) return undefined;
    const sessionId = this.transport.usbSessionId;
    const active = this.session?.activeTransport;
    const internals = (globalThis as {
      __TAURI_INTERNALS__?: { invoke?: <R>(cmd: string, args?: Record<string, unknown>) => Promise<R> };
    }).__TAURI_INTERNALS__;
    if (!sessionId || !internals?.invoke || active?.arch !== 'ARM_CORTEX_M') return undefined;
    // A line reset loses multidrop selection. Do not reattach a default
    // DP in place of TARGETSEL or bypass device-specific setup scripts.
    const target = cortexTransportTarget(this.targetId);
    const imported = 'device' in target;
    const requiresScript = imported
      ? target.device.hasScript && target.packId !== BUILTIN_CORTEX
      : target.cortexEngine?.hasScript && !target.cortexEngine.builtin;
    const canReselect = active.kind === ProbeXDebugTransportKind.ArmSwd && !requiresScript;
    const targetSel = imported ? target.swdTargetSel : target.cortexEngine?.swdTargetSel;
    const request = {
      swdDpidr: canReselect ? active.idcodeOrDpidr : undefined,
      swdTargetsel: canReselect ? targetSel : undefined,
      sessionId,
      clockHz: active.clockHz,
      ap: cortexTargetAp(target, this.activeCoreIndex),
      link: active.kind === ProbeXDebugTransportKind.ArmJtag ? 'jtag' : 'swd',
      action,
      programming: this.programmingLoader,
      ...args,
    };
    return this.transport.tryMemoryMessage<T>(request) ?? internals.invoke<T>('cortex_debug_arm', request);
  }

  async thumbStore(part: number, address: number, bytes: Uint8Array) {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (active?.arch !== 'ARM_CORTEX_M') throw Error('Expected Cortex-M target');
    const data = Array.from(bytes);
    const native = this.desktopCortexDebug<void>('thumb_store', { part, address, data });
    if (native) return native;
    const worker = new WebScript();
    try {
      await this.withScriptWire(exchange => worker.run({
        action: 'thumbStore', ap: this.armAp(), patch: { part, address, data },
        clockHz: active.clockHz, jtag: active.kind === ProbeXDebugTransportKind.ArmJtag,
      }, exchange));
    } finally { worker.close(); }
  }

  async debugPatch(patch: import('../webCortex').PatchRequest) {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (active?.arch !== 'ARM_CORTEX_M') throw Error('Expected Cortex-M target');
    const native = this.desktopCortexDebug<void>('debug_patch', { patch });
    if (native) return native;
    const worker = new WebScript();
    try {
      await this.withScriptWire(exchange => worker.run({ action: 'debugPatch', ap: this.armAp(), patch,
        clockHz: active.clockHz, jtag: active.kind === ProbeXDebugTransportKind.ArmJtag }, exchange));
    } finally { worker.close(); }
  }

  public async removeTemporaryBreakpoint(id: number) {
    const session = this.session;
    try {
      await this.removeBreakpoint(id);
    } catch (error) {
      if (session !== this.session) throw error;
      throw this.requireReconnect(error);
    }
  }
  public async halt(readPc = true): Promise<{ pc?: number }> {
    this.assertSwoTargetIdle();
    this.inspectionHalt = undefined;
    this.haltGeneration++;
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道（SWD / JTAG / cJTAG / WCH）。');
    if (active.arch === 'ARM_CORTEX_M') {
      const engine = this.desktopCortexDebug<{ pc: number }>('halt');
      if (engine) {
        const { pc } = await engine;
        if (this.scriptTarget) await this.scriptControl('afterHalt');
        return { pc };
      }
      const receipt = await this.webArmCommand(2);
      if (!(receipt.dhcsr & (1 << 17))) throw Error('Cortex-M halt failed');
      if (this.scriptTarget) await this.scriptControl('afterHalt');
      return { pc: receipt.pc };
    }
    return this.rvHaltCommand(ProbeXRiscvOp.HALT, undefined, readPc);
  }

  private async rvHaltCommand(op: ProbeXRiscvOp, flags?: number, readPc = true): Promise<{ pc?: number }> {
    const response = await this.request(ProbeXTunnel.RiscvDebug, op,
      flags === undefined ? undefined : new Uint8Array([flags]));
    const receipt = parseRiscvHartStatusResponse(response.payload);
    if (!receipt.halted || (targetProfile(this.targetId).wch && (receipt.hartIndex !== this.activeCoreIndex || (receipt.flags & 14)))) {
      throw new Error('RISC-V hart did not halt');
    }
    return readPc ? { pc: await this.readDpc() } : {};
  }

  private async readDpc(): Promise<number> {
    const result = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.CSR_BATCH,
      buildRiscvCsrBatchPayload([{ kind: 0, csr: 0x7b1 }]));
    return parseRiscvCsrBatchResponse(result.payload, 1).items[0]!.value;
  }

  // A single IPC starts execution and waits for the next stop. Its ACK only
  // releases the toolbar. The stop may arrive before that notification.
  private pendingStop?: Promise<ObStepCapture | null | undefined>;

  takeStop() {
    const pending = this.pendingStop;
    this.pendingStop = undefined;
    return pending;
  }

  async resumeMonitored(current: () => boolean, conditions: () => NativeRule[], cursor = false) {
    if (!current()) return;
    if (!this.supportsCapture('resume')) return this.resume(current);
    if (this.rvTriggers.size && !this.supportsPast()) return this.resume(current);
    const past = this.nativeSession ? undefined : this.pastPlan();
    const plan = this.nativeSession ? undefined : this.monitorPlan(conditions());
    await new Promise<void>((resolve, reject) => {
      const pending = this.tryObCapture('resume', undefined, { ...plan, past, cursor, onRunning: resolve });
      this.pendingStop = pending;
      pending.then(result => {
        if (result == null && this.pendingStop === pending) {
          this.pendingStop = undefined;
          reject(Error('Native resume cancelled or unavailable'));
        } else resolve();
      }, error => {
        if (this.pendingStop === pending) this.pendingStop = undefined;
        reject(error);
      });
    });
  }

  // Firmware owns the comparator. Only displace a verified hit on our
  // AP and slot, never infer a breakpoint from a matching PC alone.
  private hasWebThumbPoint() {
    return this.thumbUncertain || !!this.webBreakpoints.get(this.armAp())?.size;
  }

  private async stepWebThumb(current: () => boolean, explicitStep = false) {
    if (this.thumbUncertain) throw Error('Unconfirmed Thumb step. Disconnect and inspect registers');
    const points = this.webBreakpoints.get(this.armAp());
    if (!points?.size) return;
    const check = this.pinArmTarget();
    const stop = await this.webArmCommand(1);
    if (!(stop.dhcsr & (1 << 17)) || (!explicitStep && (stop.dfsr & 31) !== 2)) return;
    const entry = [...points].find(([,p]) => p.address === stop.pc);
    if (!entry) return;
    const [id, point] = entry;
    if (point.slot === undefined) return;
    const pc = stop.pc;
    const slot = 0xe0002008 + 4 * point.slot;
    const ctrl = await this.armWord(0xe0002000);
    const expected = ctrl >>> 28 === 1 ? (pc | 1) >>> 0 :
      (ctrl >>> 28 === 0 && pc < 0x20000000) ? ((pc & ~3) | (pc & 2 ? 0x80000000 : 0x40000000) | 1) >>> 0 : undefined;
    if (!(ctrl & 1) || expected === undefined || await this.armWord(slot) !== expected)
      throw Error('FPB comparator ownership changed');
    const ccr = await this.armWord(0xe000ed14);
    const hardware = async () => {
      check();
      const latest = await this.webArmCommand(1);
      if (latest.pc !== pc || latest.stopId !== stop.stopId || latest.dfsr !== stop.dfsr ||
          (latest.dhcsr & 0x030e0001) !== 0x20001 || await this.armWord(slot) !== expected ||
          await this.armWord(0xe0002000) !== ctrl) throw Error('Thumb stop changed before hardware step');
      check();
      if (!current() || points.get(id) !== point) throw Error('Thumb step cancelled');
      this.thumbUncertain = true;
      await this.removeBreakpoint(id);
      check();
      if (!current()) {
        await this.installBreakpoint(pc,id);
        this.thumbUncertain = false;
        throw Error('Thumb step cancelled');
      }
      const step = await this.webArmCommand(4);
      check();
      if (!(step.dhcsr & (1<<17))) throw Error('Thumb hardware step did not halt');
      await this.installBreakpoint(pc,id);
      check();
      this.thumbUncertain = false;
      return { pc:step.pc, interrupted:(step.dfsr & 31) !== 1 };
    };
    if (pc >= 0x40000000 || stop.dfsr !== 2) return hardware();
    // Classify before reading PC. MEM-AP and processor security views may differ.
    const core: { cpuid: number; pfr1?: number } = { cpuid: await this.armWord(0xe000ed00) };
    const access = () => webStepPlan<string>('thumb_access', {core, ccr, dhcsr:stop.dhcsr});
    let mode = await access();
    check();
    if (mode === 'ReadPfr1') {
      core.pfr1 = await this.armWord(0xe000ed44);
      mode = await access();
      check();
    }
    if (mode !== 'Wide' && mode !== 'Narrow') return hardware();
    const readInstruction = async (addr=pc) => (await this.armWord(addr & ~3) >>> ((addr & 2) * 8)) & 0xffff;
    const readRegs = async () => {
      const r = await this.readCoreRegisters();
      return [...Array.from({length:13},(_,i)=>r['R'+i]!),r.SP!,r.LR!,r.PC!,r.xPSR!];
    };
    const instruction = await readInstruction();
    const wide = mode === 'Wide' && pc < 0x3ffffffe && ((instruction & 0xfe00) === 0xea00 ||
      [0xf200,0xf2a0,0xf240,0xf2c0].includes(instruction & 0xfbf0))
      ? await readInstruction(pc+2) : undefined;
    const regs = await readRegs();
    const icsr = await this.armWord(0xe000ed04);
    const plan = await webStepPlan<{after:number[]; writes:[number,number][]}>('thumb_step',
      { pc, core, instruction, wide, regs, dhcsr:stop.dhcsr, dfsr:stop.dfsr, icsr, ccr });
    check();
    // WASM may have been loaded asynchronously. Recheck the complete stop.
    const latest = await this.webArmCommand(1);
    if (latest.stopId !== stop.stopId || latest.pc !== pc || latest.dfsr !== stop.dfsr || await this.armWord(0xe000ed30) !== 2 ||
        (latest.dhcsr & 0x037f0005) !== 0x30001 || await this.armWord(slot) !== expected ||
        await this.armWord(0xe0002000) !== ctrl || await this.armWord(0xe000ed00) !== core.cpuid ||
        (core.pfr1 !== undefined && await this.armWord(0xe000ed44) !== core.pfr1) ||
        await this.armWord(0xe000ed14) !== ccr || await readInstruction() !== instruction ||
        (wide !== undefined && await readInstruction(pc+2) !== wide) ||
        (await readRegs()).some((v,i) => v !== regs[i]) || (await this.armWord(0xe000edf0) & 0x037f0005) !== 0x30001 ||
        await this.armWord(0xe000ed04) !== icsr) throw Error('Thumb breakpoint state changed');
    const ap = check();
    if (!current() || points.get(id) !== point) throw Error('Thumb step cancelled');
    if (!plan) return hardware();
    const writes = plan.writes.map(([selector,value]) => ({ kind:1 as const,selector,value }));
    const payload = buildArmCoreRegBatchPayload(this.session!.activeTransport!.clockHz,writes,ap);
    this.thumbUncertain = true;
    const reply = await this.request(ProbeXTunnel.ArmCoreSight,ProbeXArmOp.CORE_REGISTER_BATCH,payload);
    check();
    const items = parseArmCoreRegBatchResponse(reply.payload);
    if (items.length !== writes.length || items.some(item=>item.status !== ProbeXStatus.OK) ||
        (await readRegs()).some((v,i)=>v !== plan.after[i]) ||
        (await this.armWord(0xe000edf0) & 0x037f0005) !== 0x30001)
      throw Error('Unconfirmed Thumb register step. Disconnect and inspect registers');
    check();
    await this.armWriteWord(0xe000ed30,2);
    if (await this.armWord(0xe000ed30) & 31) throw Error('Unexpected Thumb stop event');
    check();
    this.thumbUncertain = false;
    return { pc:plan.after[15]!, interrupted:false };
  }

  public async resume(current: () => boolean = () => true): Promise<void> {
    this.assertSwoTargetIdle();
    this.inspectionHalt = undefined;
    if (!current()) return;
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      if (this.scriptTarget) {
        await this.scriptControl('beforeGo');
        if (!current()) return;
      }
      const engine = this.desktopCortexDebug<{ halted: boolean }>('resume');
      if (engine) { await this.observeArmStop(await engine); return; }
      const displaced = this.hasWebThumbPoint() ? await this.stepWebThumb(current) : undefined;
      if (displaced?.interrupted) {
        await this.observeArmStop({ halted:true });
        return;
      }
      if (!current()) return;
      const status = await this.webArmCommand(3);
      if ((status.dhcsr & (1 << 17)) && !(status.dfsr & 0x1f)) throw Error('Cortex-M resume failed');
      await this.observeArmStop({ halted: !!(status.dhcsr & (1 << 17)) });
      return;
    }
    await this.stepPastRvBreakpoint(undefined, current);
    if (!current()) return;
    await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.RESUME);
  }

  public async step(stop?: RvStop, readPc = true): Promise<{ pc?: number }> {
    this.assertSwoTargetIdle();
    this.inspectionHalt = undefined;
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      if (this.scriptTarget) await this.scriptControl('beforeGo');
      const engine = this.desktopCortexDebug<{ pc: number }>('step');
      if (engine) {
        const { pc } = await engine;
        if (this.scriptTarget) await this.scriptControl('afterHalt');
        return { pc };
      }
      const generation = this.haltGeneration;
      const next = this.hasWebThumbPoint() ? await this.stepWebThumb(() => generation === this.haltGeneration, true) : undefined;
      if (generation !== this.haltGeneration) throw Error('Step cancelled by HALT');
      if (next !== undefined) {
        if (this.scriptTarget) await this.scriptControl('afterHalt');
        return { pc: next.pc };
      }
      const receipt = await this.webArmCommand(4);
      if (!(receipt.dhcsr & (1 << 17))) throw Error('Cortex-M target did not stop');
      if (this.scriptTarget) await this.scriptControl('afterHalt');
      return { pc: receipt.pc };
    }
    const generation = this.haltGeneration;
    const current = () => generation === this.haltGeneration;
    const pc = await this.stepPastRvBreakpoint(stop, current);
    if (!current()) throw Error('Step cancelled by HALT');
    return pc === undefined ? this.rvHaltCommand(ProbeXRiscvOp.STEP, 1, readPc) : { pc };
  }

  private async stepPastRvBreakpoint(stop?: RvStop, current: () => boolean = () => true): Promise<number | undefined> {
    if (!this.rvTriggers.size || !this.features.past) return;
    const { pc, cause } = stop ?? await this.pollTargetHalted();
    if (pc === undefined) return;
    const point = [...this.rvTriggers.values()].find(p => p.kind === 4 && p.address === pc);
    if (!point) return;
    const reason = cause ?? (((await this.readRv32Registers([0x7b0]))[0]! >>> 6) & 7);
    if (reason !== 2 || !current()) return;
    const receipt = await this.rvTriggerTransaction(6, rv32StepPastArgs(pc, point.remove));
    return parseRv32StepPast(receipt, point.remove[0]!);
  }

  protected abstract reconnectPsoc6(): Promise<void>;

  public async resetHalt(): Promise<{ pc?: number }> {
    this.assertSwoTargetIdle();
    this.inspectionHalt = undefined;
    if (targetProfile(this.targetId).wch) throw Error('WCH reset unsupported');
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      if (this.scriptTarget) return { pc: await this.scriptControl('resetHalt') };
      const profile = targetProfile(this.targetId).cortexEngine;
      const psoc6 = profile?.builtin && profile.deviceName === 'CY8C624ABZI-S2D44' &&
        profile.swdTargetSel === undefined;
      const ap = this.armAp();
      const current = () => this.session?.activeTransport === active && this.armAp() === ap;
      const check = () => { if (!current()) throw Error('Cortex-M session changed'); };
      const reset = 1 << 25;
      const halted = 1 << 17;
      const settleJtag = async () => {
        // The boot core can restart CM4 again after the first reset latch clears.
        // In background tabs Chrome can coalesce timers to one tick per second.
        // Keep the USB status checks independent of the number of timer ticks.
        const deadline = performance.now() + 5000;
        let stable = 0;
        let nextSample = performance.now() + 20;
        let reconnect = true;
        let detail = 'reset active';
        while (performance.now() < deadline) {
          const delay = nextSample - performance.now();
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          nextSample += 20;
          check();
          try {
            if (reconnect) {
              await this.reconnectPsoc6();
              check();
              reconnect = false;
            }
            const status = await this.armWord(0xe000edf0);
            check();
            detail = 'DHCSR=0x' + status.toString(16);
            if (!(status & reset) && (status & halted)) {
              if (++stable === 3) return;
            } else {
              stable = 0;
              nextSample = performance.now() + 20;
            }
          } catch (error) {
            check();
            if (!/IoFault|IO_FAULT|WAIT|timeout/i.test(String(error))) throw error;
            detail = String(error);
            stable = 0;
            nextSample = performance.now() + 20;
            reconnect = true;
          }
        }
        throw Error('PSoC 6 JTAG did not stabilize: ' + detail);
      };
      const dualTap = psoc6 && active.kind === ProbeXDebugTransportKind.ArmJtag;
      const engine = this.desktopCortexDebug<{ pc: number }>('reset_halt', psoc6 ? { psoc6 } : {});
      if (engine) {
        const { pc } = await engine;
        if (dualTap) {
          await settleJtag();
          const stop = await this.pollTargetHalted();
          check();
          if (!stop.halted) throw Error('PSoC 6 lost halt after reset');
          return { pc: stop.pc ?? pc };
        }
        return { pc };
      }
      // NATIVE_DEBUG action 4 is STEP. Use SYSRESETREQ with vector catch.
      const read = async (address: number) => {
        check();
        const value = await this.armWord(address);
        check();
        return value;
      };
      const write = async (address: number, data: number) => {
        check();
        await this.armWriteWord(address, data);
        check();
      };
      const demcr = await read(0xe000edfc);
      const restore = async () => {
        if (!current()) return;
        await write(0xe000edfc, demcr);
        if (((await read(0xe000edfc)) ^ demcr) & 1) throw Error('DEMCR vector catch restore failed');
      };
      let stop: { pc?: number };
      try {
        await write(0xe000edfc, demcr | 1);
        if (!((await read(0xe000edfc)) & 1)) throw Error('Cortex-M vector catch unavailable');
        await write(0xe000ed30, 0x1f);
        let before = await read(0xe000edf0);
        if (before & reset) before = await read(0xe000edf0);
        if (before & reset) throw Error('Cortex-M reset already active');
        if (psoc6 && !(before & 1)) await write(0xe000edf0, 0xa05f0001);
        // A reset may interrupt the write response. Only retry reads.
        let lastError: unknown;
        try { await write(0xe000ed0c, 0x05fa0004); }
        catch (error) { lastError = error; }
        const until = performance.now() + 3000;
        let observed = false;
        let reconnect = !!psoc6;
        let status = 0;
        while (current()) {
          try {
            if (reconnect) {
              await this.reconnectPsoc6();
              reconnect = false;
            }
            status = await read(0xe000edf0);
            if (status & reset) observed = true;
            else if (observed) break;
          } catch (error) {
            lastError = error;
            reconnect = !!psoc6;
          }
          if (performance.now() >= until) {
            const detail = observed ? 'reset did not clear' : 'reset did not assert';
            throw Error('Cortex reset did not complete: ' + String(lastError ?? detail));
          }
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        check();
        if (psoc6 && !(status & halted)) throw Error('PSoC 6 missed reset vector catch');
        if (dualTap) await settleJtag();
        stop = await this.halt();
      } catch (error) {
        try { await restore(); }
        catch (cleanup) {
          throw new AggregateError([error, cleanup], String(error) + '; DEMCR restore failed: ' + String(cleanup), { cause: cleanup });
        }
        throw error;
      }
      await restore();
      if (!current() || ((await read(0xe000edf0)) & (reset | halted)) !== halted)
        throw Error('Cortex-M halt unconfirmed after reset');
      return stop;
    }
    if (targetProfile(this.targetId).reset === 'ndm') {
      if (!this.features.resetTransaction) throw Error('固件不支持目标所需的系统复位事务');
      await this.resetRv32System(true);
      return { pc: await this.readDpc() };
    }
    try {
      return await this.rvHaltCommand(ProbeXRiscvOp.RESET_HART, 1);
    } catch (error) {
      if (
        this.features.resetTransaction &&
        error instanceof ProbeXResponseError &&
        error.frame.aux === ProbeXStatus.UNAVAILABLE
      ) {
        await this.resetRv32System(true);
        return { pc: await this.readDpc() };
      }
      throw error;
    }
  }

  // Some targets require a real NDM pulse. Completion and cleanup are
  // reported in the transaction body independently of the USB frame status.
  public async resetRv32System(halt: boolean): Promise<void> {
    if (targetProfile(this.targetId).wch) throw Error('WCH reset unsupported');
    if (this.session?.activeTransport?.arch !== 'RISCV_RV32') throw new Error('未连接 RISC-V 目标');
    const previous = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.RESET_TRANSACTION,
      new Uint8Array([1, 0, 0, 0, 0]));
    const data = previous.payload;
    if (data.length !== 18 || ![0, 6].includes(data[4]!)) throw new Error('ProbeX reset still active or requires recovery');
    const id = new DataView(data.buffer, data.byteOffset).getUint32(0, true) + 1;
    if (id > 0xffffffff) throw new Error('ProbeX reset token exhausted');
    const start = new Uint8Array(17);
    const view = new DataView(start.buffer);
    view.setUint32(1, id, true);
    start[6] = Number(halt);
    view.setUint16(7, 1, true);     // assert_ms
    view.setUint16(11, 50, true);   // settle_ms
    view.setUint16(13, 5000, true); // maximum_ms
    view.setUint16(15, 2000, true); // timeout_ms
    const poll = start.slice(0, 5);
    poll[0] = 1;
    const deadline = performance.now() + 4000;
    let request = start;
    do {
      const { payload } = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.RESET_TRANSACTION, request);
      if (payload.length !== 18 || new DataView(payload.buffer, payload.byteOffset).getUint32(0, true) !== id ||
          payload[7] !== 0 || payload[4]! > 6 || payload[5] || payload[6]) {
        throw new Error(`NDM reset failed: ${formatHexPreview(payload)}`);
      }
      if (payload[4] === 6) {
        if (halt && !(payload[8]! & 1)) throw new Error('NDM reset did not halt hart');
        return;
      }
      request = poll;
      await new Promise(resolve => setTimeout(resolve, 5));
    } while (performance.now() < deadline);
    throw new Error('NDM reset timed out');
  }

  public async readRv32Registers(regnos: number[]): Promise<number[]> {
    const res = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.READ_REGISTERS_BATCH,
      buildRiscvReadRegBatchPayload(regnos));
    return parseRiscvReadRegBatchResponse(res.payload, regnos.length);
  }

  public async writeRv32Registers(items: [number, number][]): Promise<void> {
    const { payload } = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.WRITE_REGISTERS_BATCH,
      buildRv32WriteRegBatch(items));
    if (payload.length !== items.length + 2 || (payload[0]! | (payload[1]! << 8)) !== items.length) {
      throw new Error('Invalid RV32 register write reply');
    }
    payload.subarray(2).forEach((status, i) => {
      if (status !== ProbeXStatus.OK) throw new Error(`RV32 register 0x${items[i]![0].toString(16)}: ${statusName(status)}`);
    });
  }

  public async fenceI(): Promise<void> {
    const { payload } = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.FENCE_I, new Uint8Array([4]));
    if (payload.length !== 4 || payload[0] || payload[1]) throw new Error('RISC-V FENCE.I failed');
  }

  public async readCoreRegisters(): Promise<Record<string, number>> {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    const out: Record<string, number> = {};
    if (active.arch === 'ARM_CORTEX_M') {
      const checkTarget = this.pinArmTarget();
      const names = [
        'R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12',
        'SP', 'LR', 'PC', 'xPSR', 'MSP', 'PSP', 'PRIMASK',
      ];
      const engine = this.desktopCortexDebug<number[]>('registers');
      const values: number[] = engine ? await engine : [];
      if (!engine) {
        // Legacy probes cannot recover WAIT on a pipelined JTAG register read.
        const jtag = active.kind === ProbeXDebugTransportKind.ArmJtag;
        const flags = (jtag ? active.jtagFlags : active.swdFlags) ?? 0;
        const limit = jtag && active.clockHz > 1_000_000 && !(flags & 0x8000) ? 1 : (flags & 0x4000) ? 32 : 16;
        const ops = names.map((_, i) => ({ kind: 0 as const, selector: i === 19 ? 0x14 : i }));
        for (let i = 0; i < ops.length; i += limit) {
          const batch = ops.slice(i, i + limit);
          const reply = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.CORE_REGISTER_BATCH,
            buildArmCoreRegBatchPayload(active.clockHz, batch, checkTarget()));
          const items = parseArmCoreRegBatchResponse(reply.payload);
          if (items.length !== batch.length) throw new Error('Incomplete Cortex-M register reply');
          items.forEach((item, index) => {
            if (item.status !== ProbeXStatus.OK)
              throw new Error(`Cortex-M register read failed at selector ${batch[index]!.selector}`);
            values.push(item.value);
          });
        }
      }
      checkTarget();
      if (values.length !== names.length) throw new Error('Incomplete Cortex-M register reply');
      names.forEach((name, index) => { out[name] = values[index]! >>> 0; });
      out.PRIMASK = values[19]! & 1;
      return out;
    }

    const count = targetProfile(this.targetId).wch?.gprs ?? 32;
    const regnos = [...Array.from({ length: count }, (_, i) => 0x1000 + i), 0x07b1];
    const vals = await this.readRv32Registers(regnos);
    for (let i = 0; i < count; i++) {
      if (vals[i] !== undefined) out[`x${i}`] = vals[i]! >>> 0;
    }
    if (vals[count] !== undefined) out.pc = vals[count] >>> 0;
    return out;
  }

  public armExecutionContext() {
    const check = this.pinArmTarget();
    const engine = targetProfile(this.targetId).cortexEngine;
    const flash = engine?.ap === check() ? engine.flashWindows ?? [] : [];
    return collectArmContext(flash, reg => reg < 64 ? this.armContextRegister(reg) : this.armWord(reg), check,
      () => this.armApSnapshot(check));
  }

  // Cache the resolved component only for this attachment and AP. A core
  // switch or reconnect must not reuse the previous core's RTT address.
  private readonly monitorBases = new WeakMap<object, Map<number, number>>();

  public async armMonitorBase(ap: number) {
    const active = this.session?.activeTransport;
    if (!active || active.arch !== 'ARM_CORTEX_M') throw Error('No ARM session');
    // The version nibble in a SWD DPIDR has no equivalent in a JTAG IDCODE.
    const jtag = active.kind === ProbeXDebugTransportKind.ArmJtag;
    if (!jtag && (active.kind !== ProbeXDebugTransportKind.ArmSwd || ((active.idcodeOrDpidr >>> 12) & 15) !== 3))
      return undefined;
    const check = this.pinArmTarget();
    if (check() !== ap) throw Error('ARM monitor AP changed');
    const bases = this.monitorBases.get(active) ?? new Map<number, number>();
    if (bases.has(ap)) return bases.get(ap);
    const base = this.webScript.requiresExtendedAddress ? this.webScript.snapshotBase(ap)
      : await this.desktopCortexDebug<number | null>('snapshot_base');
    check();
    if (base == null && jtag) return undefined;
    if (base == null) throw Error('No APv2 route for the ARM monitor');
    bases.set(ap, base);
    this.monitorBases.set(active, bases);
    return base;
  }

  protected async armApSnapshot(check = this.pinArmTarget()) {
    const active = this.session?.activeTransport;
    if (!active || active.arch !== 'ARM_CORTEX_M') throw Error('No active ARM session');
    const ap = check();
    const swd = active.kind === ProbeXDebugTransportKind.ArmSwd;
    const base = this.webScript.requiresExtendedAddress ? this.webScript.snapshotBase(ap)
      : (await this.desktopCortexDebug<number | null>('snapshot_base')) ?? undefined;
    check();
    if (swd && ((active.idcodeOrDpidr >>> 12) & 15) === 3 && base === undefined)
      throw Error('No APv2 route for the selected component');
    // Low clocks do not need fast-path negotiation at attach. Resolve
    // snapshot capabilities on first use and keep them on this session.
    if (swd && active.swdFlags === undefined) {
      try {
        const { payload } = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.GET_DFP_CAPS);
        check();
        if (payload.length !== 12 || payload[0] !== 1 || payload[2] || payload[3] || payload[1]! < 2 ||
            !new DataView(payload.buffer, payload.byteOffset).getUint32(8, true)) throw Error('Invalid DFP capabilities');
        active.swdFlags = payload[4]! | (payload[5]! << 8);
        if (active.swdFlags & 0x20) active.swdDfpCaps = Array.from(payload);
      } catch (error) {
        if (!(error instanceof ProbeXResponseError && error.frame.aux === ProbeXStatus.UNSUPPORTED_OPCODE)) throw error;
        check();
        active.swdFlags = 0;
      }
    }
    const flags = (swd ? active.swdFlags : active.jtagFlags) ?? 0;
    if (base !== undefined && !(flags & 0x200)) throw Error('APv2 register access unavailable');
    const caps = active.swdDfpCaps;
    const request = buildArmApSnapshot(active.clockHz, active.kind, ap, !!caps, base, !!(flags & 0x400));
    try {
      const reply = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.EXECUTE_DAP_BATCH, request);
      check();
      return parseArmApSnapshot(reply.payload);
    } catch (error) {
      // The planner treats a missing snapshot as unknown. Keep the wire evidence
      // without replaying the access or making this optional read mandatory.
      if (caps && request[5] && error instanceof ProbeXResponseError && error.frame.payload[5] === 1) {
        const input = { caps, ap, base, receipt: [ProbeXArmOp.EXECUTE_DAP_BATCH, error.frame.aux, ...error.frame.payload] };
        const native = (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
        const detail = native?.invoke
          ? native.invoke<string>('describe_ap_fault', { input })
          : runWebPlan<string>('describe_ap_fault', input);
        const summary = await detail.catch(e => String(e));
        check();
        this.callbacks.onWireLog({ direction: 'SYS', raw: 'DFP', summary });
      }
      throw error;
    }
  }

  /** Read CONTROL and, for a stack update, the currently selected bank limit. */
  public async thumbDataContext(secure: boolean, v8: boolean, stack: boolean) {
    const special = await this.armContextRegister(20);
    const privileged = !(special & (1 << 24));
    const limit = privileged && stack && v8
      ? await this.armContextRegister((secure ? 28 : 30) + ((special >>> 25) & 1))
      : undefined;
    return { special, simulate_memory: privileged, stack_limit: v8 ? limit : 0 };
  }

  public thumbVectorPredicate() {
    return this.armContextRegister(0x24);
  }

  /** FPSCR followed by the S0..S31 aliases of D0..D15. */
  public async thumbFpRegisters(): Promise<number[]> {
    return this.thumbRegisterBatch([33, ...Array.from({ length: 32 }, (_, i) => 64 + i)]);
  }

  // Keep writes and their verification in separate ordered batches.
  public async thumbRegisterBatch(reads: number[], writes: [number, number][] = []): Promise<number[]> {
    if (writes.length) this.assertSwoTargetIdle();
    if (!!reads.length === !!writes.length) throw Error('Expected one register batch direction');
    const active = this.session?.activeTransport;
    if (active?.arch !== 'ARM_CORTEX_M') throw Error('No active Cortex-M session');
    const check = this.pinArmTarget();
    const registerOps: RegisterOp[] = reads.length
      ? reads.map(Read => ({ Read }))
      : writes.map(Write => ({ Write }));
    const engine = this.desktopCortexDebug<number[]>('thumb_register_batch', { registerOps });
    const values = engine ? await engine : [];
    if (!engine) {
      const batch = reads.length ? reads.map(selector => ({ kind: 0 as const, selector }))
        : writes.map(([selector, value]) => ({ kind: 1 as const, selector, value }));
      const jtag = active.kind === ProbeXDebugTransportKind.ArmJtag;
      const limit = jtag && active.clockHz > 1_000_000 && !((active.jtagFlags ?? 0) & 0x8000) ? 1 : 16;
      for (let i = 0; i < batch.length; i += limit) {
        const ops = batch.slice(i, i + limit);
        const reply = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.CORE_REGISTER_BATCH,
          buildArmCoreRegBatchPayload(active.clockHz, ops, check()));
        const items = parseArmCoreRegBatchResponse(reply.payload);
        if (items.length !== ops.length || items.some(item => item.status !== ProbeXStatus.OK))
          throw Error('Incomplete step register batch');
        values.push(...items.map(item => item.value));
      }
    }
    check();
    if (reads.length && values.length !== reads.length) throw Error('Incomplete step register context');
    return values;
  }

  private async armContextRegister(selector: number): Promise<number> {
    const active = this.session?.activeTransport;
    if (active?.arch !== 'ARM_CORTEX_M') throw Error('No active Cortex-M session');
    const checkTarget = this.pinArmTarget();
    const engine = this.desktopCortexDebug<number>('read_context_register', { selector });
    if (engine) {
      const value = await engine;
      checkTarget();
      return value;
    }
    const res = await this.request(ProbeXTunnel.ArmCoreSight, ProbeXArmOp.CORE_REGISTER_BATCH,
      buildArmCoreRegBatchPayload(active.clockHz, [{ kind: 0, selector }], checkTarget()));
    checkTarget();
    const values = parseArmCoreRegBatchResponse(res.payload);
    if (values.length !== 1 || values[0]!.status !== ProbeXStatus.OK) throw Error('Cannot read ARM context register');
    return values[0]!.value;
  }

  public async writeCoreRegister(regName: string, value: number): Promise<void> {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (!active) return;
    const cleanVal = value >>> 0;

    if (active.arch === 'ARM_CORTEX_M') {
      const checkTarget = this.pinArmTarget();
      const armSelMap: Record<string, number> = {
        R0: 0, R1: 1, R2: 2, R3: 3, R4: 4, R5: 5, R6: 6, R7: 7,
        R8: 8, R9: 9, R10: 10, R11: 11, R12: 12, SP: 13, LR: 14,
        PC: 15, xPSR: 16, MSP: 17, PSP: 18, PRIMASK: 0x14,
        MSP_NS: 0x18, PSP_NS: 0x19, MSP_S: 0x1a, PSP_S: 0x1b,
        MSPLIM_S: 0x1c, PSPLIM_S: 0x1d, MSPLIM_NS: 0x1e, PSPLIM_NS: 0x1f,
        FPSCR: 0x21, SPECIAL_S: 0x22, SPECIAL_NS: 0x23, VPR: 0x24,
      };
      const lane = /^Q([0-7])\.([0-3])$/i.exec(regName);
      const single = /^S([0-9]|[12][0-9]|3[01])$/i.exec(regName);
      const sel = lane ? 0x40 + 4 * Number(lane[1]) + Number(lane[2]) :
        single ? 0x40 + Number(single[1]) : armSelMap[regName];
      if (sel === undefined) return;
      let writeValue = cleanVal;
      if (sel === 0x14) {
        // Preserve CONTROL/BASEPRI/FAULTMASK while updating PRIMASK bit 0.
        let packed: number;
        const engineRead = this.desktopCortexDebug<number[]>('registers');
        if (engineRead) {
          const values = await engineRead;
          if (values.length !== 20) throw Error('Missing Cortex-M CFBP');
          packed = values[19]!;
        } else {
          const res = await this.request(
            ProbeXTunnel.ArmCoreSight,
            ProbeXArmOp.CORE_REGISTER_BATCH,
            buildArmCoreRegBatchPayload(active.clockHz, [{ kind: 0, selector: 0x14 }], checkTarget())
          );
          const items = parseArmCoreRegBatchResponse(res.payload);
          if (items.length !== 1 || items[0]!.status !== ProbeXStatus.OK) throw Error('Cannot read Cortex-M CFBP');
          packed = items[0]!.value;
        }
        checkTarget();
        writeValue = ((packed & ~1) | (cleanVal & 1)) >>> 0;
      }
      const engine = this.desktopCortexDebug<Record<string, never>>('write_register', {
        selector: sel,
        value: writeValue,
      });
      if (engine) { await engine; checkTarget(); return; }
      const reply = await this.request(
        ProbeXTunnel.ArmCoreSight,
        ProbeXArmOp.CORE_REGISTER_BATCH,
        buildArmCoreRegBatchPayload(active.clockHz, [
          { kind: 1, selector: sel, value: writeValue },
        ], checkTarget())
      );
      checkTarget();
      const items = parseArmCoreRegBatchResponse(reply.payload);
      if (items.length !== 1 || items[0]!.status !== ProbeXStatus.OK) throw Error('Cortex-M register write failed');
      return;
    }

    // RISC-V GPR x0..x31 or CSR / pc
    const csrMap: Record<string, number> = {
      pc: 0x7b1,
      dpc: 0x7b1,
      mstatus: 0x300,
      misa: 0x301,
      mie: 0x304,
      mtvec: 0x305,
      mepc: 0x341,
      mcause: 0x342,
      mtval: 0x343,
      mip: 0x344,
    };
    const csrNum = csrMap[regName];
    if (csrNum !== undefined) {
      const res = await this.request(
        ProbeXTunnel.RiscvDebug,
        ProbeXRiscvOp.CSR_BATCH,
        buildRiscvCsrBatchPayload([{ kind: 1, csr: csrNum, value: BigInt(cleanVal) }])
      );
      parseRiscvCsrBatchResponse(res.payload, 1);
      return;
    }

    const gprMatch = /^x(\d+)$/.exec(regName);
    if (gprMatch) {
      const idx = Number.parseInt(gprMatch[1]!, 10);
      if (idx >= 1 && idx <= 31) {
        const payload = new Uint8Array(7);
        const dv = new DataView(payload.buffer);
        dv.setUint8(0, 4);
        dv.setUint16(1, 0x1000 + idx, true);
        dv.setUint32(3, cleanVal, true);
        await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.WRITE_REGISTER, payload);
      }
    }
  }

  // SELECT or a successful script only proves port access. Check the candidate
  // without publishing its AP, running afterHalt or changing stop ownership.
  protected async checkArmPort(ap: number) {
    const status = this.desktopCortexDebug<{ halted: boolean }>('status', { ap });
    if (!status) {
      await this.webArmCommand(1, 0, undefined, ap);
    } else if (typeof (await status)?.halted !== 'boolean') {
      throw Error('Missing Cortex-M status for AP' + ap);
    }
  }

  // Release can race the last background status read after the monitor stops.
  protected webStatusRead?: Promise<unknown>;

  public async pollTargetHalted(
    limit = 1,
    current: () => boolean = () => true,
    detail: 'stop' | 'haltedMonitor' = 'stop',
  ): Promise<RvStop & { dfsr?: number }> {
    const active = this.session?.activeTransport;
    if (!active) return { halted: false };

    if (active.arch === 'ARM_CORTEX_M') {
      // Running-to-halted transitions and explicit stop requests need PC.
      // Keep WebUSB script dispatch and programming leases on their normal path.
      const monitor = detail === 'haltedMonitor' && !this.programmingLoader &&
        this.transport instanceof ProbeXTauriUsbTransport;
      const engine = this.desktopCortexDebug<{ halted: boolean; pc?: number; dfsr: number }>(
        monitor ? 'halted_status' : 'status',
      );
      if (engine) {
        if (this.webScript.requiresExtendedAddress && !this.webStatusRead) this.webStatusRead = engine;
        const status = await engine.finally(() => {
          if (this.webStatusRead === engine) this.webStatusRead = undefined;
        });
        if (!current()) return status;
        if (!status.halted || (status.dfsr & ~1)) this.inspectionHalt = undefined;
        return this.observeArmStop({ halted: status.halted, pc: status.pc, dfsr: status.dfsr });
      }
      const receipt = await this.webArmCommand(1);
      const halted = (receipt.dhcsr & (1 << 17)) !== 0; // DHCSR.S_HALT
      if (!current()) return { halted, pc: receipt.pc, dfsr: receipt.dfsr };
      if (!halted || (receipt.dfsr & ~1)) this.inspectionHalt = undefined;
      return this.observeArmStop({ halted, pc: receipt.pc, dfsr: receipt.dfsr });
    }

    if (this.features.wait) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw Error('Invalid poll limit');
      const hart = this.activeCoreIndex;
      const res = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.WAIT_HART_STOP,
        Uint8Array.of(4, limit, 0, 0, 0), 0, 1500);
      return parseRvWait(res.payload, hart);
    }
    const res = await this.request(
      ProbeXTunnel.RiscvDebug,
      ProbeXRiscvOp.GET_HART_STATUS,
      new Uint8Array(0),
      0,
      1500
    );
    const st = parseRiscvHartStatusResponse(res.payload);
    if (st.hartIndex !== this.activeCoreIndex || (st.flags & 12) || st.halted === st.running)
      throw Error('Hart unavailable');
    if (!st.halted) return { halted: false };
    return { halted: true, pc: await this.readDpc() };
  }

  public cancelMonitor() {
    if (this.transport instanceof ProbeXTauriUsbTransport) this.transport.cancelMonitor();
  }

  monitorPlan(conditions: NativeRule[]): StepPlan | undefined {
    if (!this.features.past) return;
    // A watchpoint can also report cause 2. Never auto-continue an
    // ambiguous stop in a session with data triggers.
    if ([...this.rvTriggers.values()].some(t => t.kind !== 4)) return;
    const rules = conditions.flatMap(rule => {
      const point = [...this.rvTriggers.values()].find(t => t.kind === 4 && t.address === rule.address);
      return point ? [{ ...rule, slot: point.remove[0]!, fingerprint: Array.from(point.remove.slice(14)) }] : [];
    });
    if (!rules.length || this.operationId >= 0x3fffffff - 65) return;
    const first_id = this.operationId + 1;
    this.operationId += 64;
    return { rules, first_id };
  }

  protected supportsPast() {
    return this.features.past &&
      [...this.rvTriggers.values()].every(t => t.kind === 4);
  }

  private pastPlan(): StepPlan['past'] {
    if (!this.rvTriggers.size) return;
    if (this.operationId >= 0x3fffffff) throw Error('Trigger token exhausted');
    return {
      id: ++this.operationId,
      points: [...this.rvTriggers.values()].map(t => [t.address, t.remove[0]!, Array.from(t.remove.slice(14))]),
    };
  }

  canBatchStopRegisters() {
    if (targetProfile(this.targetId).wch?.gprs === 16) return false;
    const s = this.session;
    return !!s && s.activeTransport?.arch === 'RISCV_RV32' && this.features.registers &&
      Math.min(s.hello.probePayloadMax, s.limits.reqMax) >= 128 &&
      Math.min(s.hello.probePayloadMax, s.limits.respMax) >= 254;
  }

  // No board identity is needed for STEP, WAIT or a full RV32 register batch.
  // Comparator ownership and source plans still require their own execution path.
  canPipelineSteps() {
    const s = this.session;
    if (!s || !(this.transport instanceof ProbeXTauriUsbTransport) || !this.transport.usbSessionId ||
        s.streaming || !this.canBatchStopRegisters() || !this.features.step ||
        !this.features.wait) return false;
    // A managed workbench owns the comparator bank and its RAM sampling plan.
    if (this.nativeSession) return this.activeCoreIndex === 0 && this.features.readv &&
      Math.min(s.hello.probePayloadMax, s.limits.respMax) >= 256;
    return !this.wireLoggingEnabled && (!this.rvTriggers.size || this.supportsPast());
  }

  supportsCapture(action: CaptureAction): boolean {
    if (targetProfile(this.targetId).wch?.gprs === 16) return false;
    const s = this.session;
    if (action === 'reset' && (targetProfile(this.targetId).reset !== 'ndm' || !this.features.resetTransaction)) return false;
    if (!this.features.step) return false;
    if ((action === 'step' || action === 'runTo') && this.rvTriggers.size && !this.supportsPast()) return false;
    return this.transport instanceof ProbeXTauriUsbTransport && !!this.transport.usbSessionId &&
      (action === 'runTo' || !this.wireLoggingEnabled || !!this.nativeSession) && !!s?.activeTransport && !s.streaming &&
      (this.activeCoreIndex === 0 || (action === 'runTo' && !this.nativeSession)) &&
      !!memoryProfile(this.targetId) &&
      s.activeTransport.arch === 'RISCV_RV32' && this.features.wait &&
      this.features.registers && this.features.readv &&
      Math.min(s.limits.respMax, s.hello.probePayloadMax) >= 256 && s.limits.reqMax >= 128;
  }

  // Never fall back after dispatch: the target may have already stepped.
  public async tryObCapture(action: CaptureAction, address?: number, plan?: StepPlan): Promise<ObStepCapture | null | undefined> {
    const s = this.session;
    if (!s || !(this.transport instanceof ProbeXTauriUsbTransport)) return;
    if (action === 'halt') this.haltGeneration++;
    else if (s.reconnectRequired) throw Error('Disconnect and reconnect before continuing');
    const generation = this.haltGeneration;
    if (action !== 'halt' && this.configPending) await this.readySession();
    if (generation !== this.haltGeneration) throw Error('Cancelled by HALT');
    const instruction = action === 'step' && plan?.repeat !== undefined;
    if (instruction ? !this.canPipelineSteps() : !this.supportsCapture(action)) return;
    const managed = !!this.nativeSession;
    if (plan?.step_out && (!this.features.waitSnapshot || this.activeCoreIndex !== 0)) return;
    if (action === 'runTo' && this.activeCoreIndex !== 0) plan = { ...plan, run_hart: this.activeCoreIndex };
    if (!managed && (action === 'step' || action === 'runTo') && this.rvTriggers.size)
      plan = { ...plan, past: this.pastPlan() };
    let point: TemporaryPoint | undefined;
    if (action === 'runTo' || plan?.source) {
      if ((!plan?.source && address === undefined) || !this.features.triggers) return;
      if (!managed && this.operationId > 0x3fffffff - 2) throw Error('Trigger token exhausted');
      // Reserve consecutive mutation IDs before handing the entire pair to Rust.
      const token = managed ? 1 : this.operationId + 1;
      if (plan?.source) plan.source[2] = token;
      else point = { address: address!, id: token };
      if (!managed) this.operationId += 2;
    }
    if (this.session !== s) throw Error('Debug session changed');
    if (instruction && !managed) {
      const hart = this.activeCoreIndex;
      const chip = this.targetId;
      const memory = this.features.readv ? memoryProfile(chip) : undefined;
      const stack = !!memory && Math.min(s.hello.probePayloadMax, s.limits.respMax) >= 256;
      const watches = memory ? plan?.watches?.filter(([addr, size]) => ramPolicy(chip, addr, size, hart)) : [];
      plan = { ...plan, instruction: { hart, memory, stack }, watches };
    }
    if ((!instruction || managed) && ['step', 'monitor', 'resume', 'runTo'].includes(action))
      plan = { ...plan, memory: memoryProfile(this.targetId) };
    if (plan?.watches) {
      const max = Math.min(s.hello.probePayloadMax, s.limits.respMax);
      let used = plan.instruction?.stack === false ? 0 : 256;
      const watches = plan.watches.filter(([, size]) => {
        if (used + size > max) return false;
        used += size;
        return true;
      });
      plan = { ...plan, watches };
    }
    let capture: ObStepCapture | null;
    try {
      capture = await this.transport.capture(action, point, plan);
    } catch (error) {
      if (this.session === s && String(error).includes('TEMPORARY_CLEANUP_REQUIRED'))
        throw this.requireReconnect(error);
      throw error;
    }
    if ((action === 'runTo' || plan?.source) && (generation !== this.haltGeneration || !capture))
      throw Error('Temporary run cancelled');
    const monitoring = action === 'monitor' || action === 'resume';
    if (capture === null && monitoring) return null;
    if (!capture) throw Error('Missing native stop capture');
    if (capture.session?.hits.length && this.nativeSession?.generation === capture.session.generation) {
      const hits = new Map(capture.session.hits);
      this.nativeSession = { ...this.nativeSession, points: this.nativeSession.points.map(p =>
        'hitCount' in p && hits.has(p.id) ? { ...p, hitCount: hits.get(p.id)! } : p) };
    }
    if (monitoring && !capture.registers.length && capture.skipped.length) return capture;
    if (capture.registers.length !== 42 || (capture.stack && capture.stack.length !== 256))
      throw Error('Invalid native step capture');
    const spans = (capture.session ? capture.watches : plan?.watches) ?? [];
    if (capture.watches && (capture.watches.length !== spans.length ||
      capture.watches.some(([addr, size], i) => addr !== spans[i]![0] || size !== spans[i]![1])))
      throw Error('Mismatched native watch ranges');
    capture.watches ??= spans;
    if (capture.watch_data.length !== (capture.watches ?? []).reduce((n, [, size]) => n + size, 0))
      throw Error('Invalid watch data');
    // Rust folds repeated wait exchanges into one timing, but preserves
    // individual pre-step checks. Count USB exchanges, not firmware reads.
    const extraPolls = capture.polls > 1
      ? Math.max(0, capture.polls - capture.timings.filter(([op]) => op === 0x0c).length) : 0;
    const count = capture.timings.length + extraPolls;
    const payloadSizes = new Map([[0x3e, 45], [0x2c, 18], [0x0c, 30], [0x0a, 9], [0x08, 9], [0x09, 9], [0x1c, 254], [0x3b, (capture.stack?.length ?? 0) + capture.watch_data.length], [0x3a, 24]]);
    this.callbacks.onMetricsDelta({
      rpcRx: count, rpcTx: count, framesRx: count, bytesRx: capture.timings.reduce((n, [op]) => n + 8 + (payloadSizes.get(op) ?? 0), extraPolls * 38 - capture.skipped.length * 4),
      latencyMs: capture.timings.reduce((sum, [, us]) => sum + us, 0) / (1000 * count),
    });
    return capture;
  }

  public async stepContext(needReturn: boolean): Promise<RvStop> {
    const rv = this.session?.activeTransport?.arch === 'RISCV_RV32';
    const hart = this.activeCoreIndex;
    if (rv && needReturn && this.features.waitSnapshot) {
      const res = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.WAIT_STOP_SNAPSHOT,
        Uint8Array.of(1, 0, 0));
      return parseRvStopSnapshot(res.payload, hart, true);
    }
    const stop = await this.pollTargetHalted();
    if (!stop.halted || !needReturn) return stop;
    if (rv && this.features.stopSnapshot) {
      const res = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.STOP_SNAPSHOT,
        Uint8Array.of(0, 0));
      return parseRvStopSnapshot(res.payload, hart, false);
    }
    const regs = await this.readCoreRegisters();
    return { ...stop, ra: regs.x1 ?? regs.LR };
  }

  // Caller must restrict spans to repeatable RAM in the selected CPU map.
  public async readHaltedRam(spans: { address: number; length: number }[]) {
    if (this.session?.activeTransport?.arch !== 'RISCV_RV32' || !this.features.readv) return;
    const body = buildRvReadv(spans);
    const total = spans.reduce((n, s) => n + s.length, 0);
    if (total > this.rvMemoryLimit(0, total, false) || body.length > this.session.limits.reqMax) return;
    const { payload } = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.DM_READV, body);
    if (payload.length !== total) throw Error('Invalid DM_READV response length');
    let offset = 0;
    return spans.map(({ length }) => {
      const start = offset;
      offset += length;
      return payload.subarray(start, offset);
    });
  }

  public async readCurrentTask(roots: number[], size: number) {
    const s = this.session;
    if (s?.activeTransport?.arch !== 'RISCV_RV32' || !this.features.walk || !roots.length)
      return;
    const region = ramPolicy(this.targetId, roots[0]!, 4, this.activeCoreIndex);
    if (!region || region.end - region.start > 4 * 65536 ||
        roots.some(a => (a & 3) || a < region.start || a > region.end - 4)) return;
    if (!this.features.progbuf) return;
    const body = buildTaskWalk(roots, size, region);
    if (Math.min(s.hello.probePayloadMax, s.limits.reqMax) < body.length ||
        s.limits.respMax < roots.length * 4 + 1 + size * 2.5) return;
    const reply = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.DM_WALK, body);
    const result = parseTaskWalk(reply.payload, roots.length, size, region);
    if (result.task && result.task.length < size) {
      const first = result.task;
      const suffix = await this.readProgbuf(result.roots[0]! + first.length, size - first.length);
      const task = new Uint8Array(size);
      task.set(first);
      task.set(suffix, first.length);
      return { roots: result.roots, task };
    }
    return result;
  }

  private async exactPeripheral(address: number, words: number, write?: Uint8Array) {
    if ((address & 3) || address + words * 4 > 0x100000000) throw Error('Invalid peripheral span');
    const body = write ? buildRiscvWriteMemoryPayload(address, write) : buildRiscvReadMemoryPayload(address, words);
    body[0]! |= 0x80;
    const op = write ? ProbeXRiscvOp.WRITE_MEMORY : ProbeXRiscvOp.READ_MEMORY;
    try {
      const reply = await this.request(ProbeXTunnel.RiscvDebug, op, body);
      return parseRvExact(reply.payload, words, !!write);
    } catch (error) {
      if (error instanceof ProbeXResponseError && error.frame.payload.length >= 6)
        parseRvExact(error.frame.payload, words, !!write);
      throw error;
    }
  }

  private useExactPeripheral(address: number) {
    // SVD-backed test RAM and local CPU memory must retain CPU addressing.
    return this.session?.activeTransport?.arch === 'RISCV_RV32' &&
      address >= 0x40000000 && this.features.exact;
  }

  public async writePeripheralRegister(address: number, value: Uint8Array): Promise<void> {
    this.assertSwoTargetIdle();
    if (value.length !== 4) throw Error('Expected 32-bit peripheral register');
    if (this.useExactPeripheral(address)) await this.exactPeripheral(address, 1, value);
    else await this.writeMemory(address, value);
  }

  public async readPeripheralRegisters(
    registers: Array<{ name: string; address: number }>
  ): Promise<Array<{ name: string; address: number; value: number }>> {
    const active = this.session?.activeTransport;
    if (!active || registers.length === 0) return [];

    // Sort & coalesce contiguous 32-bit registers (up to 64B per burst) to minimize USB round-trips
    const sorted = [...registers].sort((a, b) => (a.address >>> 0) - (b.address >>> 0));
    const results = new Map<string, number>();

    let i = 0;
    while (i < sorted.length) {
      const startAddr = sorted[i]!.address >>> 0;
      let j = i;
      while (
        j + 1 < sorted.length &&
        (sorted[j + 1]!.address >>> 0) === sorted[j]!.address + 4 &&
        (sorted[j + 1]!.address >>> 0) - startAddr <= 60 &&
        ((sorted[j + 1]!.address >>> 0) - startAddr) % 4 === 0
      ) {
        j++;
      }
      const endAddr = sorted[j]!.address >>> 0;
      const spanBytes = endAddr - startAddr + 4;
      const bytes = this.useExactPeripheral(startAddr)
        ? await this.exactPeripheral(startAddr, spanBytes / 4)
        : await this.readMemory(startAddr, spanBytes);
      if (bytes.length !== spanBytes) throw Error('外设寄存器回读长度不符');
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let k = i; k <= j; k++) {
        const off = (sorted[k]!.address >>> 0) - startAddr;
        if (off + 4 <= bytes.byteLength) {
          results.set(sorted[k]!.name, dv.getUint32(off, true) >>> 0);
        }
      }
      i = j + 1;
    }

    return registers.map((r) => ({
      name: r.name,
      address: r.address,
      value: results.get(r.name) ?? 0,
    }));
  }

  private armTransfer(addr: number, length: number, operation: 'read' | 'write') {
    if (!Number.isInteger(addr) || addr < 0 || addr > 0xffffffff ||
        !Number.isSafeInteger(length) || length < 0 || addr + length > 0x100000000) {
      throw Error(`Invalid Cortex-M ${operation} range`);
    }
    return this.pinArmTarget();
  }

  private pinArmTarget() {
    const chip = this.targetId;
    const active = this.session?.activeTransport;
    const ap = this.armAp();
    return () => {
      if (this.targetId !== chip || this.session?.activeTransport !== active || this.armAp() !== ap)
        throw Error('Cortex-M transfer target changed');
      return ap;
    };
  }

  public startDesktopPoll(io: PollPlan) {
    const transport = this.transport;
    if (!(transport instanceof ProbeXTauriUsbTransport) ||
        this.session?.activeTransport?.arch !== 'ARM_CORTEX_M') return;
    const sessionId = transport.usbSessionId;
    const check = this.pinArmTarget();
    const ap = check();
    const clockHz = this.session.activeTransport.clockHz;
    return new NativePoll(token => {
      const start = this.desktopCortexDebug('poll_start', { token, io });
      if (!start) throw Error('Desktop host capture unavailable');
      return start;
    }, async (token, stop) => {
      if (!sessionId || transport.usbSessionId !== sessionId) throw Error('Host capture session changed');
      const result = await transport.sessionCommand<PollResult>('cortex_debug_arm', {
        action: stop ? 'poll_stop' : 'poll_read', token, clockHz, ap,
      });
      check();
      return result;
    });
  }

  /** A caller declares the complete ordered list up front. Never infer a
   * future read/write from previous traffic (MMIO may have side effects).
   * Only read bytes are returned, in request order. */
  public async memorySequence(operations: readonly (
    { address: number; length: number } | { address: number; data: Uint8Array }
  )[]): Promise<Uint8Array[]> {
    this.assertSwoTargetIdle();
    if (this.session?.activeTransport?.arch !== 'ARM_CORTEX_M' || this.session.streaming ||
        this.programmingLoader || !(this.transport instanceof ProbeXTauriUsbTransport))
      throw Error('Expected idle Cortex-M desktop session');
    const check = this.pinArmTarget();
    if (!operations.length || operations.length > 64) throw Error('Invalid memory sequence length');
    let remaining = 8192;
    const plan = operations.map(op => {
      const size = 'data' in op ? op.data.length : op.length;
      if (!Number.isInteger(size) || size < 1 || size > remaining || !Number.isInteger(op.address) ||
          op.address < 0 || op.address + size > 0x100000000) throw Error('Invalid memory sequence range');
      remaining -= size;
      return 'data' in op ? { address: op.address, data: Array.from(op.data) }
        : { address: op.address, length: op.length };
    });
    const request = this.desktopCortexDebug<number[]>('memory_sequence', { io: { operations: plan } });
    if (!request) throw Error('Missing desktop memory executor');
    const bytes = Uint8Array.from(await request);
    check();
    const results: Uint8Array[] = [];
    let offset = 0;
    for (const op of plan) {
      if (op.length === undefined) continue;
      const slice = bytes.subarray(offset, offset + op.length);
      offset += op.length;
      results.push(applicationCode(this, op.address, slice));
    }
    if (offset !== bytes.length) throw Error('Invalid memory sequence receipt');
    return results;
  }

  public async readMemory(addr: number, byteLen: number): Promise<Uint8Array> {
    return applicationCode(this, addr, await this.readPhysicalMemory(addr, byteLen));
  }

  public async readPhysicalMemory(addr: number, byteLen: number): Promise<Uint8Array> {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      const checkTarget = this.armTransfer(addr, byteLen, 'read');
      if (!byteLen) return new Uint8Array();
      const engine = this.desktopCortexDebug<number[]>('read_memory', {
        address: addr >>> 0,
        length: byteLen,
      });
      if (engine) {
        const data = await engine;
        checkTarget();
        if (data.length !== byteLen) throw Error('Incomplete Cortex-M memory read');
        return Uint8Array.from(data);
      }
      const aligned = (addr & ~3) >>> 0;
      const offset = addr & 3;
      const words = Math.ceil((offset + byteLen) / 4);
      if (words > 2042) {
        const bytes = new Uint8Array(byteLen);
        for (let at = 0; at < byteLen; at += 8160) {
          checkTarget();
          bytes.set(await this.readPhysicalMemory(addr + at, Math.min(8160, byteLen - at)), at);
        }
        return bytes;
      }
      const res = await this.request(
        ProbeXTunnel.ArmCoreSight,
        ProbeXArmOp.MEM_READ,
        buildArmMemReadPayload(active.clockHz, aligned, words, checkTarget())
      );
      checkTarget();
      if (res.payload.length !== words * 4) throw Error('Incomplete Cortex-M memory read');
      return res.payload.subarray(offset, offset + byteLen);
    }
    return this.readRvMemory(addr, byteLen, ProbeXRiscvOp.READ_MEMORY);
  }

  // Translate the complete transfer before splitting it into USB requests.
  protected sbaAddress(addr: number, length: number) {
    return sbaAddress(this.targetId, this.activeCoreIndex, addr, length);
  }

  public async readSba(addr: number, byteLen: number): Promise<Uint8Array> {
    return this.readRvMemory(this.sbaAddress(addr, byteLen), byteLen, ProbeXRiscvOp.READ_MEMORY_SBA);
  }

  // One aligned access only. Never fall back to Program Buffer or rewrite
  // adjacent bytes while firmware may be updating them.
  public async writeLiveScalar(addr: number, data: Uint8Array): Promise<void> {
    const active = this.session?.activeTransport;
    const width = data.length;
    if (!active || this.session?.streaming || this.session?.targetLost || this.session?.reconnectRequired ||
        (width !== 1 && width !== 2 && width !== 4) || addr % width ||
        !ramPolicy(this.targetId, addr, width, this.activeCoreIndex)) throw Error('Invalid live RAM write');
    if (active.arch === 'ARM_CORTEX_M') {
      if (width !== 4) throw Error('Live Cortex-M writes require an aligned word');
      return this.writeMemory(addr, data);
    }
    if (!active.rv?.sba || (width !== 4 && !active.rv.exact)) throw Error('Unsupported SBA write width');
    const payload = buildRiscvWriteMemoryPayload(this.sbaAddress(addr, width), data, width);
    if (active.rv.exact) payload[0] = width | 0x80;
    const reply = await this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.WRITE_MEMORY_SBA, payload);
    if (active.rv.exact) parseRvExact(reply.payload, 1, true);
  }

  // Caller has confirmed a halted RV hart. Never fall back to SBA on failure.
  public readProgbuf(address: number, length: number) {
    return this.readRvMemory(address, length, ProbeXRiscvOp.READ_MEMORY_PROGBUF);
  }

  public writeProgbuf(address: number, data: Uint8Array) {
    return this.writeRvMemory(address, data, ProbeXRiscvOp.WRITE_MEMORY_PROGBUF);
  }

  private rvMemoryLimit(addr: number, len: number, write: boolean): number {
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(len) || addr < 0 || len < 0 ||
        addr + len > 0x100000000) throw new Error('Invalid RV32 memory range');
    if (this.session?.activeTransport?.arch !== 'RISCV_RV32') throw new Error('未连接 RISC-V 目标');
    const { limits, hello } = this.session;
    const max = Math.min(hello.probePayloadMax, write ? limits.reqMax : limits.respMax) - (write ? 12 : 0);
    if (max < 4) throw new Error('ProbeX memory window too small');
    return Math.min(8168, max) & ~3;
  }

  private rvTransferGuard() {
    const bound = this.session?.activeTransport;
    return () => {
      if (bound?.wchTargetId && (this.session?.activeTransport !== bound ||
          this.targetId !== bound.wchTargetId || this.session.targetLost || this.session.reconnectRequired))
        throw Error('WCH memory session changed');
    };
  }

  private async readRvMemory(addr: number, byteLen: number, op: ProbeXRiscvOp): Promise<Uint8Array> {
    const guard = this.rvTransferGuard();
    const limit = this.rvMemoryLimit(addr, byteLen, false);
    const out = new Uint8Array(byteLen);
    for (let off = 0; off < byteLen; off += limit) {
      const size = Math.min(limit, byteLen - off);
      const width = ((addr + off) | size) & 3 ? 1 : 4;
      const { payload } = await this.request(ProbeXTunnel.RiscvDebug, op,
        buildRiscvReadMemoryPayload(addr + off, size / width, width));
      guard();
      if (payload.length !== size) throw new Error(`Short RV32 read: ${payload.length}/${size}`);
      out.set(payload, off);
    }
    return out;
  }

  private async writeRvMemory(addr: number, data: Uint8Array, op: ProbeXRiscvOp): Promise<void> {
    const guard = this.rvTransferGuard();
    const limit = this.rvMemoryLimit(addr, data.length, true);
    for (let off = 0; off < data.length; off += limit) {
      const chunk = data.subarray(off, off + limit);
      const width = ((addr + off) | chunk.length) & 3 ? 1 : 4;
      await this.request(ProbeXTunnel.RiscvDebug, op,
        buildRiscvWriteMemoryPayload(addr + off, chunk, width));
      guard();
    }
  }

  public writeMemory(addr: number, data: Uint8Array): Promise<void> {
    // Forward the original transfer promise, including the post-transfer AP check.
    try {
      this.assertSwoTargetIdle();
      return this.writeTargetMemory(addr, data);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  protected async writeSwoWord(address: number, value: number) {
    const data = new Uint8Array(4);
    new DataView(data.buffer).setUint32(0, value, true);
    return this.writeTargetMemory(address, data);
  }

  private async writeTargetMemory(addr: number, data: Uint8Array): Promise<void> {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      const checkTarget = this.armTransfer(addr, data.byteLength, 'write');
      if (!data.byteLength) return;
      const engine = this.desktopCortexDebug<Record<string, never>>('write_memory', {
        address: addr >>> 0,
        data: Array.from(data),
      });
      if (engine) { await engine; checkTarget(); return; }
      const aligned = (addr & ~3) >>> 0;
      const offset = addr & 3;
      const words = Math.ceil((offset + data.byteLength) / 4);
      if (words > 2040) {
        for (let at = 0; at < data.byteLength; at += 8156) {
          checkTarget();
          await this.writeMemory(addr + at, data.subarray(at, at + 8156));
        }
        return;
      }
      let bytes = new Uint8Array(words * 4);
      if (offset !== 0 || data.byteLength % 4 !== 0) {
        const current = await this.request(
          ProbeXTunnel.ArmCoreSight,
          ProbeXArmOp.MEM_READ,
          buildArmMemReadPayload(active.clockHz, aligned, words, checkTarget())
        );
        if (current.payload.byteLength !== words * 4) throw new Error('Short ARM read-modify-write reply');
        bytes.set(current.payload.subarray(0, words * 4));
      }
      bytes.set(data, offset);
      const reply = await this.request(
        ProbeXTunnel.ArmCoreSight,
        ProbeXArmOp.MEM_WRITE,
        buildArmMemWritePayload(active.clockHz, aligned, bytes, checkTarget())
      );
      if (reply.payload.length) throw Error('Invalid ARM MEM-AP write receipt');
      checkTarget();
      return;
    }
    await this.writeRvMemory(addr, data, ProbeXRiscvOp.WRITE_MEMORY);
  }

  public async readFaultRegisters(): Promise<
    | {
        arch: 'ARM_CORTEX_M';
        shcsr: number;
        cfsr: number;
        hfsr: number;
        dfsr: number;
        mmfar: number;
        bfar: number;
        afsr: number;
        sfsr?: number;
        sfar?: number;
        currentSecurity?: 'secure' | 'non-secure' | 'unknown';
      }
    | { arch: 'RISCV_RV32'; mcause: number; mepc: number; mtval: number; mstatus: number; mtvec: number; mie: number; mip: number }
  > {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      const bytes = await this.readMemory(0xe000ed24, 28);
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const optionalWord = async (address: number): Promise<number | undefined> => {
        try {
          const raw = await this.readMemory(address, 4);
          return new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, true);
        } catch {
          return undefined;
        }
      };
      const trustZone = ['optional', 'yes'].includes(
        cortexDebugProfile(this.targetId, this.armAp())?.trustZone ?? '',
      );
      const [sfsr, sfar, dscsr] = trustZone
        ? await Promise.all([
            optionalWord(0xe000ede4),
            optionalWord(0xe000ede8),
            optionalWord(0xe000ee08),
          ])
        : [undefined, undefined, undefined];
      return {
        arch: 'ARM_CORTEX_M',
        shcsr: dv.getUint32(0, true),
        cfsr: dv.getUint32(4, true),
        hfsr: dv.getUint32(8, true),
        dfsr: dv.getUint32(12, true),
        mmfar: dv.getUint32(16, true),
        bfar: dv.getUint32(20, true),
        afsr: dv.getUint32(24, true),
        sfsr,
        sfar,
        currentSecurity:
          dscsr === undefined ? undefined : ((dscsr >>> 16) & 1) !== 0 ? 'secure' : 'non-secure',
      };
    }
    const res = await this.request(
      ProbeXTunnel.RiscvDebug,
      ProbeXRiscvOp.CSR_BATCH,
      buildRiscvCsrBatchPayload([
        { kind: 0, csr: 0x342 }, // mcause
        { kind: 0, csr: 0x341 }, // mepc
        { kind: 0, csr: 0x343 }, // mtval
        { kind: 0, csr: 0x300 }, // mstatus
        { kind: 0, csr: 0x305 }, // mtvec
        { kind: 0, csr: 0x304 }, // mie
        { kind: 0, csr: 0x344 }, // mip
      ])
    );
    const parsed = parseRiscvCsrBatchResponse(res.payload, 7);
    return {
      arch: 'RISCV_RV32',
      mcause: parsed.items[0]?.value ?? 0,
      mepc: parsed.items[1]?.value ?? 0,
      mtval: parsed.items[2]?.value ?? 0,
      mstatus: parsed.items[3]?.value ?? 0,
      mtvec: parsed.items[4]?.value ?? 0,
      mie: parsed.items[5]?.value ?? 0,
      mip: parsed.items[6]?.value ?? 0,
    };
  }

  public async installBreakpoint(addr: number, id = 1): Promise<void> {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (!active) return;
    if (active.arch === 'ARM_CORTEX_M') {
      const profile = targetProfile(this.targetId).cortexEngine;
      const engine = this.desktopCortexDebug<Record<string, unknown>>('install_breakpoint', {
        // The native fallback replaces a full aligned word.
        allowSram: (!profile || profile.ap === this.armAp()) &&
          !!ramPolicy(this.targetId, (addr & ~3) >>> 0, 4, this.activeCoreIndex),
        address: (addr & ~1) >>> 0,
        token: id,
      });
      if (engine) { await engine; return; }
      const ap = this.armAp();
      const tokens = this.webBreakpoints.get(ap) ?? new Map();
      if (tokens.has(id)) await this.removeBreakpoint(id);
      if (!tokens.size && !((await this.armWord(0xe0002000)) & 1)) this.fpbOwned.add(ap);
      if (ap !== this.armAp() || this.session?.activeTransport !== active) throw Error('Breakpoint target changed');
      const receipt = await this.webArmCommand(7, (addr & ~1) >>> 0);
      tokens.set(id, { token: receipt.token, address: (addr & ~1) >>> 0,
        slot: (receipt.detail & 255) === 1 ? (receipt.detail >>> 8) & 255 : undefined });
      this.webBreakpoints.set(ap, tokens);
      return;
    }
    await this.installRvTrigger('bp:' + id, addr, 4, 0);
  }

  // The XPI loader borrows ILM, stack and CPU registers. Watchpoints and
  // execution triggers must be quiescent for the entire programming lease.
  async withoutRvTriggers<T>(run: () => Promise<T>, safe: () => boolean, executeAt?: number): Promise<T> {
    const saved = [...this.rvTriggers].filter(([, trigger]) =>
      executeAt === undefined || (trigger.kind === 4 && trigger.address === executeAt));
    try {
      for (const [key] of saved) await this.removeRvTrigger(key);
      return await run();
    } finally {
      if (safe()) {
        for (const [key, t] of saved) await this.installRvTrigger(key, t.address, t.kind, t.size);
      }
    }
  }

  public hasRvTriggers(): boolean {
    return this.rvTriggers.size !== 0 || !!this.nativeSession?.armed.length || !!this.configPending;
  }

  private async installRvTrigger(key: string, address: number, kind: 1 | 2 | 3 | 4, size: 0 | 1 | 2 | 4) {
    const current = this.rvTriggers.get(key);
    if (current?.address === address && current.kind === kind && current.size === size) return;
    const args = rv32TriggerArgs(address, kind, size);
    if (current) await this.removeRvTrigger(key);
    const receipt = await this.rvTriggerTransaction(1, args);
    this.rvTriggers.set(key, { address, kind, size, remove: rv32RemovalArgs(receipt) });
  }

  private async rvTriggerTransaction(action: 1 | 2 | 6, args: Uint8Array): Promise<Uint8Array> {
    if (this.operationId >= 0x3fffffff) throw Error('Trigger token exhausted');
    const id = ++this.operationId;
    const send = (op: number, body?: Uint8Array) =>
      this.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.RV32_NATIVE,
        buildRiscvNativePayload(op, id, this.activeCoreIndex, body));
    let response;
    try {
      response = await send(action, args);
    } catch (err) {
      // Never replay a mutation. Query its cached receipt if the response was lost.
      if (!(err instanceof ProbeXTimeout)) throw err;
      response = await send(3);
    }
    const p = response.payload;
    if (p.length < 12 || p[0] || p[1]) {
      const message = `RV32 trigger: ${statusName(p[0]!)}, cleanup: ${statusName(p[1]!)}`;
      if (action === 1 && p.length >= 12 && p[0] === ProbeXStatus.RESOURCE_CONFLICT && p[1] === ProbeXStatus.OK)
        throw new TriggerBankFull(message);
      throw new Error(message);
    }
    return p;
  }

  public async removeBreakpoint(id = 1): Promise<void> {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (!active) return;
    if (active.arch === 'ARM_CORTEX_M') {
      const engine = this.desktopCortexDebug<Record<string, unknown>>('remove_breakpoint', { token: id });
      if (engine) { await engine; return; }
      const ap = this.armAp();
      const tokens = this.webBreakpoints.get(ap);
      const installed = tokens?.get(id);
      if (installed === undefined) return;
      await this.webArmCommand(8, installed.token);
      tokens!.delete(id);
      await this.releaseWebFpb(ap);
      return;
    }
    await this.removeRvTrigger('bp:' + id);
  }

  protected async removeRvTrigger(key: string): Promise<void> {
    const trigger = this.rvTriggers.get(key);
    if (!trigger) return;
    await this.rvTriggerTransaction(2, trigger.remove);
    this.rvTriggers.delete(key);
  }

  /**
   * Installs a hardware data watchpoint:
   *  - ARM Cortex-M: CoreSight DWT Comparator (DEMCR.TRCENA + DWT_COMPn / DWT_MASKn / DWT_FUNCTIONn)
   *  - RISC-V: Trigger Module CSRs (tselect=0x7a0, tdata2=0x7a2, tdata1=0x7a1 mcontrol)
   */
  public async installWatchpoint(
    addr: number,
    size: number,
    access: 'write' | 'read' | 'rw',
    slot = 0
  ): Promise<void> {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (!active) return;
    if (active.arch === 'ARM_CORTEX_M') {
      if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
        throw new Error('Cortex-M 硬件观察点槽位必须在 0–3 之间');
      }
      if (!Number.isInteger(addr) || addr < 0 || addr > 0xffffffff ||
          !Number.isInteger(size) || size < 1 || size > 32768 || (size & (size - 1))) {
        throw Error('Invalid Cortex-M DWT address or range');
      }
      if ((addr & (size - 1)) !== 0) {
        throw new Error('Cortex-M DWT 观察点地址必须按访问宽度对齐');
      }
      const engine = cortexDebugProfile(this.targetId, this.armAp());
      const watchpointSlots = engine?.dataWatchpoints === 'none' ? 0 : engine?.dataWatchpoints === 'limited' ? 2 : 4;
      if (slot >= watchpointSlots) {
        throw new Error(
          watchpointSlots === 0
            ? '当前 Cortex-M0/M0+ 目标不支持 DWT 数据观察点'
            : `当前 Cortex-M 内核仅提供 ${watchpointSlots} 个 DWT 数据观察点`,
        );
      }
      const key = (this.armAp() << 8) | slot;
      const check = this.pinArmTarget();
      const { desktop, actions } = await this.watchCapabilities();
      check();
      // Only extension firmware understands linked Armv8-M ranges and reports MATCHED separately.
      const native = (actions & 0x1180) === 0x1180;
      if (!native && size > 4) throw Error('DWT ranges require updated probe firmware');
      if (this.armWatches.has(key) || this.nativeWatches.has(key)) await this.removeWatchpoint(slot);
      check();
      if (native) {
        const kind = access === 'read' ? 2 : access === 'write' ? 3 : 4;
        const receipt = desktop
          ? await this.armNativePoint({ Install: { kind: access === 'read' ? 'Read' : access === 'write' ? 'Write' : 'Access', address: addr, size } })
          : await this.webArmCommand(7, addr, (size << 16) | kind);
        const owned = receipt.token !== 0 && (receipt.detail & 255) === kind;
        if (owned) this.nativeWatches.set(key, { token: receipt.token, desktop });
        check();
        if (!owned || receipt.primary || receipt.cleanup) {
          if (owned) await this.removeWatchpoint(slot);
          throw Error(`DWT install failed (${receipt.primary}/${receipt.cleanup})`);
        }
        return;
      }
      try {
        const demcr = await this.armWord(0xe000edfc);
        if (!(demcr & (1 << 24))) {
          this.watchTraceEnabled.add(this.armAp());
          await this.armWriteWord(0xe000edfc, demcr | (1 << 24));
        }
        const count = (await this.armWord(0xe0001000)) >>> 28;
        if (slot >= count) throw Error('DWT comparator unavailable');
        const base = 0xe0001020 + slot * 16;
        const original = await this.armWord(base + 8);
        if (original & 15) throw Error('DWT comparator is already in use');
        const v8 = engine?.architecture.replaceAll('-', '').startsWith('armv8') ?? false;
        const before = [await this.armWord(base), v8 ? 0 : await this.armWord(base + 4), original];
        const mask = Math.log2(size);
        const fn = v8
          ? (mask << 10) | 0x10 | (access === 'read' ? 6 : access === 'write' ? 5 : 4)
          : access === 'read' ? 5 : access === 'write' ? 6 : 7;
        this.armWatches.set(key, { address: addr >>> 0, mask, fn, before, v8 });
        if (!v8) {
          await this.armWriteWord(base + 4, mask);
          if (await this.armWord(base + 4) !== mask) throw Error('Unsupported DWT mask');
        }
        await this.armWriteWord(base, addr);
        if (await this.armWord(base) !== (addr >>> 0)) throw Error('DWT address rejected');
        await this.armWriteWord(base + 8, fn);
        if (((await this.armWord(base + 8)) & (v8 ? 0xc3f : 15)) !== fn) throw Error('DWT configuration rejected');
      } catch (error) {
        try {
          if (this.armWatches.has(key)) await this.removeWatchpoint(slot);
          else await this.releaseWatchTrace();
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'DWT setup and rollback failed', { cause: cleanup });
        }
        throw error;
      }
      return;
    }

    // Breakpoints and watchpoints use the same physical trigger bank.
    const kind = access === 'read' ? 1 : access === 'write' ? 2 : 3;
    if (size !== 1 && size !== 2 && size !== 4) throw Error('Invalid RV32 trigger size');
    await this.installRvTrigger('wp:' + slot, addr, kind, size);
  }

  public async removeWatchpoint(slot = 0): Promise<void> {
    this.assertSwoTargetIdle();
    const active = this.session?.activeTransport;
    if (!active) return;
    if (active.arch === 'ARM_CORTEX_M') {
      if (!Number.isInteger(slot) || slot < 0 || slot > 3) return;
      const key = (this.armAp() << 8) | slot;
      const native = this.nativeWatches.get(key);
      if (native) {
        const r = native.desktop ? await this.armNativePoint({ Remove: { point_id: native.token } })
          : await this.webArmCommand(8, native.token);
        if (r.cleanup || (r.primary && !(r.primary === ProbeXStatus.UNAVAILABLE && !(r.detail & 255))))
          throw Error(`DWT removal failed (${r.primary}/${r.cleanup})`);
        this.nativeWatches.delete(key);
        return;
      }
      const point = this.armWatches.get(key);
      if (!point) return;
      const base = 0xe0001020 + slot * 16;
      const fn = await this.armWord(base + 8);
      const fnMask = point.v8 ? 0xc3f : 15;
      const address = await this.armWord(base);
      const mask = point.v8 ? 0 : await this.armWord(base + 4);
      // A retry may find a partially restored, disabled comparator.
      const disabled = !(fn & 15);
      if ((!disabled && (fn & fnMask) !== point.fn) ||
          (address !== point.address && !(disabled && address === point.before[0])) ||
          (!point.v8 && mask !== point.mask && !(disabled && mask === point.before[1]))) {
        throw Error('DWT ownership changed');
      }
      if (!disabled) {
        await this.armWriteWord(base + 8, 0);
        if ((await this.armWord(base + 8)) & 15) throw Error('DWT disable failed');
      }
      await this.armWriteWord(base, point.before[0]!);
      if (!point.v8) await this.armWriteWord(base + 4, point.before[1]!);
      await this.armWriteWord(base + 8, point.before[2]!);
      if (await this.armWord(base) !== point.before[0] ||
          (!point.v8 && await this.armWord(base + 4) !== point.before[1]) ||
          ((await this.armWord(base + 8)) & fnMask) !== (point.before[2]! & fnMask)) {
        throw Error('DWT restore failed');
      }
      this.armWatches.delete(key);
      await this.releaseWatchTrace();
      return;
    }

    await this.removeRvTrigger('wp:' + slot);
  }

  public async readMemoryPage(
    addr: number,
    size = 256,
    noncacheable?: readonly [number, number][],
  ): Promise<Uint8Array> {
    const active = this.session?.activeTransport;
    if (active?.arch === 'RISCV_RV32') {
      if (this.features.progbuf && active.rv?.progbufMethod) {
        return applicationCode(this, addr, await this.readProgbuf(addr, size));
      }
      const ram = ramPolicy(this.targetId, addr, size, this.activeCoreIndex);
      if (ram) {
        // Without a CPU-side read, the whole aligned span must be known uncached.
        const span = watchSpan(addr, size);
        if (!ram.uncached && !noncacheable?.some(([start, end]) =>
          start <= span.address && span.address + span.length <= end)) {
          throw Error('Halted Program Buffer required for cacheable RAM');
        }
        if (active.rv?.sba) return applicationCode(this, addr, await this.readSba(addr, size));
        if (ram.bus !== addr) throw Error('SBA required for hart-local RAM');
      }
    }
    return this.readMemory(addr, size);
  }

}
