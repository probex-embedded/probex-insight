// SPDX-License-Identifier: BSD-3-Clause
import { managedPoint } from '../engine/flashPointShared';
import {
  flashUncertain,
  parkedFlash,
  stepParkedFlash,
  stepFromFlashStop,
  hasFlashStop,
  forgetFlashStop,
  finishFlashRun,
  flashBusy,
  hasFlashRun,
  resumeFlashRun,
} from './flashPointController';
import { matchesPoint } from '../engine/sourceBreakpoints';
import { sourceIndex } from '../engine/sourceIndex';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { SwoItmStreamDecoder, semihostingPacketsForHalt } from '../engine/swoCapture';
import { ramPolicy } from '../engine/targetMemory';
import { defaultRamAddress, ramPageSize } from '../engine/inspection';
import { publishingStep } from '../engine/stepTiming';
import { compileNativeRule } from '../engine/nativeBreakpoint';
import { StepQueue, type StepMode } from '../engine/stepQueue';
import type { RtosTaskInfo } from '../types/debugger';
import { ProbeXSessionClient, type EngineState, type ObStepCapture } from '../engine/probexClient';
import { executionRows } from '../engine/trustZoneSnapshot';
import { readStopRegisters } from '../engine/registers';
import { decodeArmFault, decodeRiscvFault } from '../engine/faultEngine';
import { stopLabel } from '../engine/codeNavigation';
import { hardwareFrames } from '../engine/nativeDebug';
import { armFrameStack, armUnwindContext, readArmFaultFrame, snapshotStackLength } from '../engine/armFaultFrame';
import { findArmStoreWriter } from '../engine/armStoreEvidence';
import { targetProfile } from '../engine/targetProfile';
import { readHardwareRtosSnapshot, readPausedContexts, type HaltedTaskReader, type RtosWalkEvidence } from '../engine/hardwareRtosParser';
import { ProbeXQuickAction } from '../components/ProbeBridgeView';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import {
  advanceTaskEpoch,
  appendRttInfo,
  encodeWatchValueBytes,
  getTaskEpoch,
  isHardwareAttachedNow,
  isHardwareProbeAttached,
  requireHardware,
  u32ToLeBytes,
} from './debugShared';
import {
  clearTemporaryBreakpoints,
  pointsLocked,
  restoreHardwareDebugResources,
} from './breakpointController';
import { readMemoryWindow, writeRegister } from './memoryRegisterController';
import { watchedSpans } from './watchEvalController';

export {
  appendRttInfo,
  encodeWatchValueBytes,
  isHardwareAttachedNow,
  isHardwareProbeAttached,
  requireHardware,
  u32ToLeBytes,
};
export * from './breakpointController';
export * from './memoryRegisterController';
export * from './watchEvalController';

export function clearTarget(): void {
  steps.cancel();
  cancelTaskRefresh();
  telemetryBus.controlEpoch++;
  useDebugStore.setState({waitingForStep:false});
  telemetryBus.traceCapture?.finish();
  telemetryBus.traceCapture = null;
  const cache = telemetryBus.resetSnapshotCache(useFirmwareStore.getState().elf);
  telemetryBus.traceArchive = null;
  telemetryBus.resetScope();

  const dbg = useDebugStore.getState();
  for (const watch of dbg.snapshot.watchVariables) cache.restoreWatch(watch);
  dbg.setSnapshot(cache.getSnapshot());
  dbg.setBreakpoints(list => list.map(b => b.sync ? { ...b, enabled: false, sync: undefined } : b));
  dbg.setWatchpoints(list => list.map(w => w.sync ? { ...w, enabled: false, sync: undefined } : w));
  useDebugStore.setState({ gdbPoints: [], hardwareRtosSnapshot: null, rtosIssue: null });
  dbg.setHardwareMemorySlice(null);
  // The selected address belongs to the workspace. Only discard live bytes.
  dbg.setHardwareCallStack(null);
  dbg.setHardwareFaultReport(null);
  dbg.setInspectedTaskId(null);
  dbg.bumpTraceVersion();
  dbg.setTraceHistory([]);
  dbg.setSamples([]);
  dbg.setRttLogs([]);
  dbg.setStatus('halted');
}

// Cancel old task walks as soon as execution changes. Never mix two stops.
let pageTimer: ReturnType<typeof setTimeout> | undefined;
let taskTimer: ReturnType<typeof setTimeout> | undefined;
// One lazy capture per stop. MCP can join or start the deferred UI walk.
let taskInspection: (() => Promise<RtosWalkEvidence>) | undefined;
export function inspectStoppedTasks() {
  return taskInspection?.();
}
export function cancelTaskRefresh() {
  taskInspection = undefined;
  advanceTaskEpoch();
  clearTimeout(pageTimer);
  clearTimeout(taskTimer);
}

export async function syncHardwareSnapshotOnHalt(
  client: ProbeXSessionClient,
  hintedPc?: number,
  capture?: ObStepCapture,
  origin: 'step' | 'external' | 'halt' | 'reset' = 'halt'
): Promise<true | undefined> {
  const deferTasks = origin === 'step' || origin === 'external';
  cancelTaskRefresh();
  const epoch = getTaskEpoch();
  const elf = useFirmwareStore.getState().elf;
  const dbg = useDebugStore.getState();
  const { setErrorBanner } = useUiStore.getState();

  const cache = telemetryBus.snapshotCache;
  const stackCore = client.getActiveCoreIndex();
  const chip = useSessionStore.getState().selectedChipId;
  const transport = client.getSession()?.activeTransport;
  const controlEpoch = telemetryBus.controlEpoch;
  const currentStillHalted = () =>
    epoch === getTaskEpoch() && controlEpoch === telemetryBus.controlEpoch && telemetryBus.probexClient === client &&
    telemetryBus.snapshotCache === cache && !!transport && client.getSession()?.activeTransport === transport &&
    !useFirmwareStore.getState().offlineCrashDump && client.getActiveCoreIndex() === stackCore &&
    useSessionStore.getState().selectedChipId === chip;
  let published = false;
  try {
    const { core: regs, view } = await readStopRegisters(client, cache.getSnapshot().registers, capture?.registers);
    const effectivePc = regs.pc ?? regs.PC;
    if (effectivePc === undefined || !Number.isInteger(effectivePc)) throw Error('未读到 PC');

    if (!currentStillHalted()) return;
    if (elf.header.architecture === 'ARM_CORTEX_M') {
      const semihost = await semihostingPacketsForHalt(
        elf,
        regs,
        effectivePc,
        (address, length) => client.readMemory(address, length),
      );
      if (semihost.length && currentStillHalted()) {
        useDebugStore.getState().setSwoPackets((prev) => [...prev, ...semihost].slice(-500));
      }
    }
    const intermediate = capture?.intermediate ?? [];
    let stack: typeof dbg.hardwareCallStack = null;

    if (!currentStillHalted()) return;
    const unwindContext = armUnwindContext(chip, stackCore);
    const execution = unwindContext?.armv8m && elf.header.architecture === 'ARM_CORTEX_M'
      ? await client.armExecutionContext().catch(() => null) : null;
    const frameSp = elf.header.architecture === 'RISCV_RV32'
      ? regs.x2 ?? 0 : await armFrameStack(client, regs, unwindContext, execution);
    if (!currentStillHalted()) return;
    if (execution && execution.liveSp === regs.SP && execution.lr === regs.LR &&
        execution.pc === regs.PC && execution.xpsr === regs.xPSR) {
      view.rows.push(...executionRows(execution));
    }
    let lastSnap = cache.capture(effectivePc, view.rows, 1 + intermediate.length);
    const stackLength = snapshotStackLength(elf.header.architecture, chip, stackCore, frameSp);
    const sp = stackLength ? frameSp : 0;
    if (capture?.session && capture.session.generation === client.nativeSession?.generation) {
      cache.applyNative(capture.values ?? []);
    }
    // The native sample is authoritative. A missing Watch must never cause a
    // second WebView-initiated read (in particular a speculative MMIO read).
    const watches = capture?.session ? [] : watchedSpans();
    const spans = sp ? [{ address: sp >>> 0, length: stackLength }, ...watches] : watches;
    const current = currentStillHalted;
    // Never include MMIO, unaligned reads or unknown memory maps in a CPU RAM batch.
    const data = new Map<typeof spans[number], Uint8Array>();
    const nativeStack = sp && !unwindContext?.armv8m && (elf.header.architecture !== 'ARM_CORTEX_M' || regs.SP === sp) ? capture?.stack : null;
    if (nativeStack) data.set(spans[0]!, Uint8Array.from(nativeStack));
    let offset = 0;
    for (const [address, length] of capture?.watches ?? []) {
      const span = watches.find(w => w.address === address && w.length === length);
      if (span) data.set(span, Uint8Array.from(capture!.watch_data.slice(offset, offset + length)));
      offset += length;
    }
    const hart = client.getActiveCoreIndex();
    const batch = spans.filter(span => {
      const { address, length } = span;
      return !data.has(span) && !((address | length) & 3) &&
        !!ramPolicy(chip, address, length, client.getActiveCoreIndex());
    });
    if (batch.length) {
      try {
        const bytes = await client.readHaltedRam(batch);
        bytes?.forEach((b, i) => data.set(batch[i]!, b));
      } catch (error) {
        // Do not replay a failed capture. Publish the registers even if RAM was unavailable.
        if (!current()) return;
        setErrorBanner(String(error));
        for (const span of batch) data.set(span, new Uint8Array());
      }
    }
    for (const span of spans) {
      if (!current()) return;
      try {
        const bytes = data.get(span) ?? await (elf.header.architecture === 'RISCV_RV32' && watches.includes(span)
          ? client.readProgbuf(span.address, span.length) : client.readMemory(span.address, span.length));
        if (!current()) return;
        if (!bytes.length) continue;
        if (sp && span === spans[0]) {
          if (!elf.nativeImageId && elf.dwarfVariables?.length) cache.setStackRegion(sp, bytes);
          const frames = await hardwareFrames(elf, regs, sp >>> 0, bytes, nativeStack ? capture?.debug : null, unwindContext);
          if (frames?.length) stack = frames;
        } else {
          cache.cache(span.address, bytes);
        }
      } catch {
        // A stack or watch can be unmapped before initialization.
      }
    }
    if (!current()) return;
    lastSnap = cache.getSnapshot();
    const entries = [...intermediate, effectivePc].map((pc, i) =>
      telemetryBus.recordPcSample(pc, elf, lastSnap.cycle - intermediate.length + i));
    const point = useDebugStore.getState().breakpoints.find(b => b.enabled && matchesPoint(b, effectivePc));
    const cause = capture?.registers[41] === undefined ? undefined : (capture.registers[41] >>> 6) & 7;
    // A verified reset transaction can finish with DCSR.haltreq. In that
    // case the command receipt is more specific than the final halt cause.
    const label = origin === 'reset' ? stopLabel(5, false) : stopLabel(cause, !!point, {
      notice: capture?.stop_notice, cursor: point?.temporary,
      irq: stack?.find(f => f.interrupt != null)?.interrupt, completed: capture?.source_completed,
    });
    if (capture?.stop_notice) appendRttInfo(capture.stop_notice, 'WARN');
    const hits = capture?.accepted && capture.session && capture.session.generation === client.nativeSession?.generation
      ? new Map(capture.session.hits) : null;
    published = true;
    publishingStep(capture);
    useDebugStore.setState(prev => ({
      snapshot: lastSnap, hardwareCallStack: stack, selectedFrame: null, inspectedTaskId: null, disconnectedSnapshot: null,
      focusAddress: prev.followPc || origin !== 'step' ? effectivePc >>> 0 : prev.focusAddress,
      followPc: prev.followPc || origin !== 'step',
      stopLabel: label,
      breakpoints: hits ? prev.breakpoints.map(b => hits.has(b.id) ? {...b, hitCount:hits.get(b.id)!} : b) : prev.breakpoints,
      hardwareRtosSnapshot: null, rtosIssue: null, hardwareMemorySlice: null, memoryRequest: null, hardwareFaultReport: null,
      profilingVersion: prev.profilingVersion + 1, coverageVersion: prev.coverageVersion + 1,
      traceHistory: [...prev.traceHistory, ...entries].slice(-256),
    }));

    const valid = () => current() && hart === client.getActiveCoreIndex() &&
      chip === useSessionStore.getState().selectedChipId &&
      (!deferTasks || !useSessionStore.getState().isFlashing) && !client.getSession()?.streaming &&
      (!deferTasks || ['halted', 'fault'].includes(useDebugStore.getState().status));

    // Page reads are display work. A new step supersedes the pending page,
    // and a late response must not overwrite a different memory window.
    const { memoryFocusAddr: focus, memoryRevision, hardwareMemorySlice } = useDebugStore.getState();
    if (focus !== null) {
      const refreshPage = async () => {
        const wanted = () => valid() && !useSessionStore.getState().isFlashing &&
          !flashBusy(client) && !flashUncertain(client) && useDebugStore.getState().memoryRevision === memoryRevision &&
          useDebugStore.getState().hardwareMemorySlice === hardwareMemorySlice;
        if (!wanted()) return;
        const base = (focus & ~0xf) >>> 0;
        try {
          const size = ramPageSize(chip, base, hart);
          if (!size) return;
          const page = await client.readMemoryPage(base, size, elf.noncacheable);
          if (!wanted()) return;
          if (!client.nativeSession && elf.header.architecture !== 'RISCV_RV32') cache.cache(base, page);
          useDebugStore.getState().setHardwareMemorySlice({
            name: 'HW_SRAM', baseAddr: base, data: page, writable: true,
          });
        } catch (error) {
          if (wanted()) useDebugStore.setState({ memoryRequest: { address: base, error: String(error) } });
        }
      };
      if (deferTasks) pageTimer = setTimeout(() => void refreshPage(), 50);
      else await refreshPage();
    }

    // Watermark scans are also optional while stepping.
    const evidence: RtosWalkEvidence = {};
    const refreshTasks = async () => {
      if (!valid()) return;
      const reader: HaltedTaskReader = {
        chip, hart,
        isConnected: () => valid() && client.isConnected(),
        getSession: () => client.getSession(),
        readCurrentTask: (roots, size) => {
          if (!valid()) throw Error('Stale task capture');
          return client.readCurrentTask(roots, size);
        },
        readMemory: (addr, length) => {
          if (!valid()) throw Error('Stale task capture');
          if (!ramPolicy(chip, addr, length, hart)) throw Error('RTOS read outside target RAM');
          if (client.getSession()?.activeTransport?.arch === 'RISCV_RV32') {
            return client.readProgbuf(addr, length);
          }
          return client.readMemory(addr, length);
        },
      };
      // Stamp the hardware walk before its first read, never after a possible step.
      const stop = elf.symbols.some(s => ['pxCurrentTCB','rt_current_thread','OSTCBCurPtr',
        '_tx_thread_current_ptr','_kernel','g_tcbinfo'].includes(s.name)) ? await client.engineState() : undefined;
      if (!valid()) return;
      if (capture && stop && (capture.session_id !== stop.sessionId || capture.revision !== stop.revision ||
          stop.target !== 'halted' || stop.hart !== hart)) return;
      const hwRtos = await readHardwareRtosSnapshot(reader, elf, evidence);
      if (!valid()) return;
      if (!hwRtos) {
        if (evidence.list || evidence.issue) useDebugStore.setState({rtosIssue: evidence});
        return;
      }
      hwRtos.hart = stop?.hart ?? client.getActiveCoreIndex();
      await readPausedContexts(reader, elf, hwRtos, regs, effectivePc).catch(e => {
        evidence.partial = true;
        if (valid()) setErrorBanner(String(e));
      });
      if (!valid()) return;
      const active = hwRtos.tasks.find(t => t.state === 'Running');
      if (active) {
        active.pc = effectivePc;
        active.sp = sp;
      }
      if (stop) {
        try {
          const threadCount = await client.publishTasks(stop, hwRtos.tasks);
          if (typeof threadCount === 'number' && valid()) {
            useSessionStore.getState().setGdbServerStatus(prev => ({ ...prev, threadCount }));
          }
        }
        catch (e) { if (valid() && !String(e).includes('Stale RTOS stop')) setErrorBanner(String(e)); return; }
      }
      if (valid()) useDebugStore.getState().setHardwareRtosSnapshot(hwRtos);
    };
    if (!current()) return;
    let pending: Promise<RtosWalkEvidence> | undefined;
    const inspect = taskInspection = () => pending ??= refreshTasks().then(() => evidence);
    if (deferTasks) taskTimer = setTimeout(() => void inspect().catch(e => {
      if (valid()) setErrorBanner(String(e));
    }), 100);
    else await inspect();
    if (current()) return true;
  } catch (err) {
    if (!currentStillHalted()) return;
    if (!published) {
      useDebugStore.setState({
        status: 'uncertain', snapshot: cache.invalidateStop(hintedPc), selectedFrame: null, stopLabel: null,
        hardwareMemorySlice: null, hardwareCallStack: null, hardwareRtosSnapshot: null, hardwareFaultReport: null,
      });
    }
    setErrorBanner(String(err));
  }
}

// On an ambiguous failure use the engine's last evidence, never retry the
// mutation or keep displaying a PC that may no longer describe the target.
async function reconcileFailure(client: ProbeXSessionClient, epoch: number) {
  const state = await client.engineState().catch(() => undefined);
  if (!state || flashUncertain(client) || epoch !== telemetryBus.controlEpoch || client !== telemetryBus.probexClient ||
      state.programming || state.gdb) return;
  useDebugStore.getState().setStatus(state.target);
  if (state.target === 'halted') await syncHardwareSnapshotOnHalt(client, undefined, undefined, 'external');
}

const externalStops = new WeakMap<ProbeXSessionClient, EngineState>();
export function reflectExternalExecution(client: ProbeXSessionClient, state: EngineState) {
  if (telemetryBus.probexClient !== client || !client.getSession()?.activeTransport) return;
  const session = useSessionStore.getState();
  // External programs can change the image without changing the USB session.
  if (session.verifiedDownload && (state.programming || state.gdb))
    useSessionStore.setState({ verifiedDownload: undefined });
  const previous = externalStops.get(client);
  externalStops.set(client, state);
  useDebugStore.setState({gdbPoints: state.gdbPoints});
  // Comparator notifications must not cancel a pending RTOS walk or resample the CPU.
  if (previous?.sessionId === state.sessionId && previous.revision === state.revision &&
      previous.gdb === state.gdb && previous.target === state.target &&
      previous.gdbRecovery === state.gdbRecovery) return;
  session.setGdbServerStatus(prev => ({
    ...prev, clientConnected: state.gdb, recoveryRequired: !!state.gdbRecovery,
  }));
  if (state.programming || session.isFlashing || useFirmwareStore.getState().offlineCrashDump) return;
  steps.cancel();
  cancelTaskRefresh();
  telemetryBus.controlEpoch++;
  if (flashUncertain(client) || state.target === 'uncertain') {
    useDebugStore.getState().setStatus('uncertain');
    useUiStore.getState().setErrorBanner(state.gdbRecovery || 'GDB 目标状态未知，请重新暂停确认');
    return;
  }
  useDebugStore.getState().setStatus(state.target);
  // A stopped IDE still owns the probe. Resample on the ownership
  // transition back to the workbench, even if the PC did not change.
  if (!state.gdb && state.target === 'halted') void syncHardwareSnapshotOnHalt(client, undefined, undefined, 'external');
}

export function resumeHardware(client: ProbeXSessionClient, current: () => boolean, cursor = false) {
  const session = useSessionStore.getState();
  if (flashUncertain(client)) return Promise.reject(Error('Reconnect before continuing'));
  if (hasFlashStop(client) || useDebugStore.getState().breakpoints.some(bp => bp.enabled && managedPoint(bp)))
    return resumeFlashRun(client, current);
  if (session.gdbServerStatus.running) return client.resume(current);
  return client.resumeMonitored(current, () =>
    useDebugStore.getState().breakpoints.flatMap(bp => compileNativeRule(bp) ?? []), cursor);
}

function canReadHaltedTarget(): boolean {
  const session = useSessionStore.getState();
  const status = useDebugStore.getState().status;
  return isHardwareAttachedNow() && (status === 'halted' || status === 'fault') &&
    !session.isFlashing && !session.gdbServerStatus.clientConnected &&
    !useFirmwareStore.getState().offlineCrashDump && !telemetryBus.switchingCore &&
    !telemetryBus.executingStep && !telemetryBus.controlPending;
}

export function runProbeQuickAction(action: ProbeXQuickAction): void {
  // The popup uses its synchronized view to check eligibility. The main
  // workbench repeats the check when handling the RPC, with its actual probe.
  if ((action === 'read-fault' || action === 'read-mem') &&
      (!canReadHaltedTarget() || (action === 'read-mem' && useDebugStore.getState().status !== 'halted'))) {
    useUiStore.getState().setErrorBanner('请先连接并暂停目标');
    return;
  }
  if (dispatchPopoutRpc({ op: 'runProbeQuickAction', action })) return;
  if (telemetryBus.switchingCore) return;
  if (action === 'step') return void controlStep('inst');
  const control = ['resume', 'reset', 'halt'].includes(action);
  if (telemetryBus.probexClient && flashBusy(telemetryBus.probexClient)) return;
  if (control) {
    if (action === 'halt' || (action === 'reset' && steps.busy && !telemetryBus.controlPending)) steps.cancel();
    else if (telemetryBus.executingStep || telemetryBus.controlPending) return;
    if (action === 'resume' && ['uncertain', 'running'].includes(useDebugStore.getState().status)) return;
    cancelTaskRefresh();
  }
  if (useSessionStore.getState().isFlashing || useSessionStore.getState().gdbServerStatus.clientConnected || useFirmwareStore.getState().offlineCrashDump) return;
  const client = telemetryBus.probexClient;
  const transport = client?.getSession()?.activeTransport;
  if (!client || !transport) return;

  if (control) {
    const caps = deviceCapabilities(client.targetId, client.getSession());
    if (!(action === 'reset' ? caps.reset : caps.runControl)) return;
    useUiStore.getState().setErrorBanner(null);
    telemetryBus.controlPending++;
    telemetryBus.controlEpoch++;
  }
  const epoch = telemetryBus.controlEpoch;
  const current = () => client === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch;
  void (async () => {
    const elf = useFirmwareStore.getState().elf;
    const { rttCtrlAddr, setProbe } = useSessionStore.getState();
    const dbg = useDebugStore.getState();
    const currentInspection = () => current() && canReadHaltedTarget() &&
      client.getSession()?.activeTransport === transport && useFirmwareStore.getState().elf === elf;

    try {
      if (client.getSession()?.streaming) await client.stopPeriodicSampling();

      if (control && !current()) return;
      if ((action === 'halt' || action === 'reset') && hasFlashRun(client)) await finishFlashRun(client,true);
      if (action === 'reset' && steps.busy) {
        // F6 supersedes any in-flight native source run. Wait until the old
        // owner has verified comparator removal before issuing RESET.
        const halted = await client.tryObCapture('halt');
        if (!halted) await client.halt(false);
        await steps.settled();
        if (!current()) return;
      }
      if (action === 'halt') {
        const session = useSessionStore.getState();
        const capture = !session.gdbServerStatus.running
          ? await client.tryObCapture('halt') : undefined;
        const res = capture ? { pc: capture.registers[32] } : await client.halt(false);
        await steps.settled();
        if (!current()) return;
        dbg.setStatus('halted');
        clearTemporaryBreakpoints();
        await syncHardwareSnapshotOnHalt(client, res.pc, capture ?? undefined);
      } else if (action === 'resume') {
        await resumeHardware(client, current);
        if (current()) dbg.setStatus('running');
      } else if (action === 'reset') {
        forgetFlashStop(client);
        const session = useSessionStore.getState();
        const capture = !session.gdbServerStatus.running
          ? await client.tryObCapture('reset') : undefined;
        const arm = client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M';
        if (arm) await client.clearCortexDebugPoints();
        const res = capture ? { pc: capture.registers[32] } : await client.resetHalt();
        if (!current()) return;
        dbg.setStatus('halted');
        clearTemporaryBreakpoints();
        if (arm) await restoreHardwareDebugResources(client);
        await syncHardwareSnapshotOnHalt(client, res.pc, capture ?? undefined, 'reset');
      } else if (action === 'read-regs') {
        const recheck = dbg.status === 'uncertain' || dbg.status === 'running';
        if (recheck) {
          const state = await client.pollTargetHalted();
          if (!current() || useFirmwareStore.getState().offlineCrashDump) return;
          if (!state.halted) throw Error('请先暂停目标');
        }
        if (!await syncHardwareSnapshotOnHalt(client)) return;
        if (recheck) dbg.setStatus('halted');
        appendRttInfo(
          `ProbeX synced regs, stack & watch @ PC=0x${(telemetryBus.snapshotCache.getSnapshot().pc >>> 0).toString(16).padStart(8, '0')}`
        );
      } else if (action === 'read-mem') {
        // The bridge advertises a bounded RAM sample, independent of the viewer's focus.
        const chip = useSessionStore.getState().selectedChipId;
        const hart = client.getActiveCoreIndex();
        const base = defaultRamAddress(chip, hart);
        if (base === undefined) throw Error('No known RAM range for this core');
        const valid = () => currentInspection() && chip === useSessionStore.getState().selectedChipId &&
          hart === client.getActiveCoreIndex() && dbg.memoryRevision === useDebugStore.getState().memoryRevision &&
          dbg.hardwareMemorySlice === useDebugStore.getState().hardwareMemorySlice;
        const stop = await client.pollTargetHalted();
        if (!valid()) return;
        if (!stop.halted) throw Error('请先连接并暂停目标');
        const size = 64;
        const bytes = await readMemoryWindow(base, size);
        if (!valid() || !bytes) return;
        dbg.setHardwareMemorySlice({ name: 'HW_SRAM', baseAddr: base, data: bytes, writable: true });
        if (!client.nativeSession && elf.header.architecture !== 'RISCV_RV32') {
          dbg.setSnapshot(telemetryBus.snapshotCache.cache(base, bytes));
        }
        appendRttInfo(`ProbeX ReadMemory ${size}B @ 0x${base.toString(16).padStart(8, '0')} ok`);
      } else if (action === 'read-fault') {
        if (!currentInspection()) return;
        const stop = await client.pollTargetHalted();
        if (!currentInspection()) return;
        if (!stop.halted) throw Error('请先连接并暂停目标');
        const f = await client.readFaultRegisters();
        if (!currentInspection()) return;
        const curSnap = telemetryBus.snapshotCache.getSnapshot();
        if (f.arch === 'ARM_CORTEX_M') {
          const regs = await client.readCoreRegisters();
          if (!current()) return;
          const frame = await readArmFaultFrame(client, regs, f);
          if (!current()) return;
          const report = decodeArmFault({ ...f, ...frame }, {
            elf, rtos: curSnap.rtos, capturedAtMs: Date.now(),
          });
          dbg.setHardwareFaultReport(report);
          if (report.hasFault) dbg.setStatus('fault');
          appendRttInfo(
            `ProbeX Arm SCB Fault: CFSR=0x${f.cfsr.toString(16).padStart(8, '0')} HFSR=0x${f.hfsr.toString(16).padStart(8, '0')} BFAR=0x${f.bfar.toString(16).padStart(8, '0')}`,
            f.cfsr || f.hfsr ? 'ERR' : 'INFO'
          );
        } else {
          const report = decodeRiscvFault(
            {
              mcause: f.mcause,
              mepc: f.mepc || curSnap.pc,
              mtval: f.mtval,
              mstatus: f.mstatus,
              mtvec: f.mtvec,
              mie: f.mie,
              mip: f.mip,
              savedContext: {
                ra: curSnap.registers.find((r) => r.name === 'x1')?.value ?? 0,
                sp: curSnap.registers.find((r) => r.name === 'x2')?.value ?? 0,
                a0: curSnap.registers.find((r) => r.name === 'x10')?.value ?? 0,
                a1: curSnap.registers.find((r) => r.name === 'x11')?.value ?? 0,
                t0: curSnap.registers.find((r) => r.name === 'x5')?.value ?? 0,
                s0: curSnap.registers.find((r) => r.name === 'x8')?.value ?? 0,
              },
            },
            { elf, rtos: curSnap.rtos, capturedAtMs: Date.now() }
          );
          dbg.setHardwareFaultReport(report);
          if (report.hasFault) dbg.setStatus('fault');
          appendRttInfo(
            `ProbeX RV32 CSR Fault: mcause=0x${f.mcause.toString(16)} mepc=0x${f.mepc.toString(16).padStart(8, '0')} mtval=0x${f.mtval.toString(16).padStart(8, '0')}`,
            f.mcause ? 'ERR' : 'INFO'
          );
        }
      } else if (action === 'poll-rtt') {
        const text = await client.pollRttUp(rttCtrlAddr, 0);
        if (text.trim()) {
          appendRttInfo(text.trim());
        } else {
          appendRttInfo('ProbeX RTT Up channel 0: no new bytes');
        }
      }
      setProbe((prev) => ({ ...prev, errorMessage: undefined }));
    } catch (err) {
      if (control && hasFlashRun(client)) useDebugStore.getState().setStatus('uncertain');
      else if (control) await reconcileFailure(client, epoch);
      if (action === 'resume' || action === 'halt') useUiStore.getState().setErrorBanner(String(err));
      if (!current() || (action === 'read-fault' && !currentInspection())) return;
      setProbe((prev) => ({
        ...prev,
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      if (control) telemetryBus.controlPending--;
    }
  })();
}

export function runTarget(): void {
  if (isHardwareAttachedNow()) runProbeQuickAction('resume');
  else requireHardware();
}

export function haltTarget(): void {
  if (isHardwareAttachedNow()) runProbeQuickAction('halt');
  else requireHardware();
}

export function resetTarget(): void {
  if (isHardwareProbeAttached()) runProbeQuickAction('reset');
  else requireHardware();
}

const steps = new StepQueue<ObStepCapture>();

function idleGoalClient() {
  const client = telemetryBus.probexClient;
  if (!client) return;
  const idle = !telemetryBus.backgroundPaused && !steps.busy &&
    useDebugStore.getState().status === 'halted' && !client.hasRvTriggers() &&
    !useSessionStore.getState().gdbServerStatus.running;
  return idle ? client : undefined;
}

// Adopt an empty bank only for the current, authorized hardware request.
export async function prepareHardwareGoal(revision: number) {
  const client = idleGoalClient();
  if (!client || client.nativeSession || !Number.isSafeInteger(revision) || revision < 0 ||
      client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M' ||
      !client.supportsCapture('runTo')) return;
  const { breakpoints, watchpoints, snapshot, liveRunningWatch } = useDebugStore.getState();
  if (breakpoints.length || watchpoints.length) return;
  await client.configureSession([], snapshot.watchVariables, false, liveRunningWatch, revision);
}

export function hardwareGoalAvailable() {
  const client = idleGoalClient();
  if (!client) return false;
  if (client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M') return true;
  return !!client.nativeSession && client.supportsCapture('runTo');
}

let armHardwareGoalToken = 0x7000;

function armGoalCapture(
  pc: number,
  revision: number,
  sessionId: number,
  extra: {
    timedOut?: boolean;
    completed?: boolean;
    elapsedMs?: number;
    events?: NonNullable<ObStepCapture['events']>;
    writer?: [number, number, number] | null;
  } = {},
): ObStepCapture {
  const registers = Array(42).fill(0);
  registers[32] = pc >>> 0;
  const completed = extra.completed ?? !extra.timedOut;
  // The generic completion check reads the RISC-V trigger cause from [41].
  registers[41] = completed ? 2 << 6 : 0;
  const elapsed = extra.elapsedMs ?? 0;
  return {
    registers, session_id: sessionId, revision, serial: 0,
    continuable: true, intermediate: [], skipped: [], accepted: true,
    watch_data: [], polls: 0, entered_ms: 0, completed_ms: Math.round(elapsed),
    stack: null, timings: [],
    source_completed: true,
    write_completed: completed,
    timed_out: extra.timedOut,
    running_us: Math.round(elapsed * 1000),
    events: extra.events,
    writer: extra.writer ?? undefined,
  };
}

async function armReadPointValue(
  client: ProbeXSessionClient,
  address: number,
  width: number,
): Promise<number | undefined> {
  const aligned = (address & ~3) >>> 0;
  const offset = address & 3;
  if (offset + width > 4) return undefined;
  const bytes = await client.readMemory(aligned, 4).catch(() => undefined);
  if (!bytes || bytes.length < 4) return undefined;
  let value = 0;
  for (let i = 0; i < width; i++) value |= bytes[offset + i]! << (8 * i);
  return value >>> 0;
}

// A temporary run owns one native capture and publishes only its final stop.
export async function runHardwareGoal(address: number, revision: number, writeSize?: number, timeoutMs?: number, monitor?: import('../engine/probexClient').EventPlan) {
  const client = telemetryBus.probexClient;
  if (!client || !hardwareGoalAvailable())
    throw Error('Hardware goal requires a halted native session with no active points');
  const epoch = ++telemetryBus.controlEpoch;
  telemetryBus.controlPending++;
  cancelTaskRefresh();
  try {
    if (client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M') {
      type ArmGoalPoint = {
        address: number;
        writeSize?: number;
        token?: number;
        slot?: number;
      };
      type ArmRawEvent = {
        point: ArmGoalPoint;
        pc: number;
        sp: number;
        ra: number;
        before: number;
        after: number;
        matched: boolean;
        atUs: number;
        tcb?: number;
        frames: NonNullable<ObStepCapture['events']>[number]['frames'];
        writer?: [number, number, number];
      };
      const timeout = timeoutMs ?? 1200;
      const points: ArmGoalPoint[] = [{ address, writeSize }];
      for (const [extraAddress, extraSize] of monitor?.extra ?? []) {
        points.push({ address: extraAddress, writeSize: extraSize ?? undefined });
      }
      if (new Set(points.map((point) => point.address)).size !== points.length)
        throw Error('Duplicate trigger address');
      if (monitor) {
        if (!Number.isInteger(monitor.limit) || monitor.limit < 1 || monitor.limit > 1000)
          throw Error('Invalid event monitor plan');
        if (writeSize === undefined && monitor.limit !== 1)
          throw Error('Invalid event monitor plan');
        if ((monitor.extra ?? []).some(([, size]) => size !== null && writeSize === undefined))
          throw Error('Invalid event monitor plan');
        if (monitor.task !== undefined && monitor.current_tcb === undefined)
          throw Error('Invalid event monitor plan');
      }
      const engine = targetProfile(useSessionStore.getState().selectedChipId).cortexEngine;
      const slots = engine?.dataWatchpoints === 'none' ? 0 : engine?.dataWatchpoints === 'limited' ? 2 : 4;
      const installed: ArmGoalPoint[] = [];
      const failures: unknown[] = [];
      const beforeValues = new Map<ArmGoalPoint, number | undefined>();
      const afterValues = new Map<ArmGoalPoint, number | undefined>();
      const rawEvents: ArmRawEvent[] = [];
      let stopped = false;
      let timedOut = false;
      const startedAt = performance.now();
      try {
        for (const point of points) {
          if (point.writeSize !== undefined) {
            const width = point.writeSize;
            if (![1, 2, 4].includes(width) || point.address % width !== 0)
              throw Error('Hardware watch requires an aligned 1, 2 or 4 byte RAM local');
            let slot: number | undefined;
            for (let candidate = 0; candidate < slots; candidate++) {
              const bytes = await client.readMemory(0xe0001028 + candidate * 16, 4);
              const functionCode = bytes.length === 4
                ? new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) & 0xf : undefined;
              if (functionCode === 0) { slot = candidate; break; }
            }
            if (slot === undefined) throw Error('No free DWT comparator');
            await client.installWatchpoint(point.address, width as 1 | 2 | 4, 'write', slot);
            point.slot = slot;
          } else {
            const token = ++armHardwareGoalToken;
            await client.installBreakpoint(point.address, token);
            point.token = token;
          }
          installed.push(point);
        }
        const deadline = startedAt + timeout;
        let lastDfsr = 0;
        while (performance.now() < deadline) {
          if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch)
            throw Error('Hardware goal interrupted');
          for (const point of points) {
            if (point.writeSize !== undefined) {
              beforeValues.set(point, await armReadPointValue(client, point.address, point.writeSize));
            }
          }
          await client.resume(() => client === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch);
          let haltInfo: { halted: boolean; pc?: number; dfsr?: number } = { halted: false };
          let frameStopped = false;
          while (performance.now() < deadline && client === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch) {
            const st = await client.pollTargetHalted();
            if (st.halted) { haltInfo = st; frameStopped = true; break; }
            await new Promise(resolve => setTimeout(resolve, 4));
          }
          if (!frameStopped) {
            timedOut = true;
            await client.halt(false).catch(() => undefined);
            await client.pollTargetHalted().catch(() => undefined);
            break;
          }
          stopped = true;
          lastDfsr = haltInfo.dfsr ?? 0;
          const haltPc = (haltInfo.pc ?? 0) >>> 0;
          for (const point of points) {
            if (point.writeSize !== undefined) {
              afterValues.set(point, await armReadPointValue(client, point.address, point.writeSize));
            }
          }
          const atUs = Math.round((performance.now() - startedAt) * 1000);
          const stopCore = await client.readCoreRegisters().catch(() => undefined);
          const chip = useSessionStore.getState().selectedChipId;
          const core = client.getActiveCoreIndex();
          const unwindContext = armUnwindContext(chip, core);
          const stopSp = (stopCore?.SP ?? stopCore?.sp ?? 0) >>> 0;
          const frameSp = stopCore ? await armFrameStack(client, stopCore, unwindContext) : 0;
          const stopRa = ((stopCore?.LR ?? stopCore?.lr ?? 0) >>> 0);
          let stopFrames: ArmRawEvent['frames'] = [];
          const length = snapshotStackLength('ARM_CORTEX_M', chip, core, frameSp);
          const currentCore = () => client.getActiveCoreIndex() === core && useSessionStore.getState().selectedChipId === chip;
          if (stopCore && frameSp && length && currentCore()) {
            const stack = await client.readMemory(frameSp, length).catch(() => new Uint8Array());
            if (stack.length && currentCore()) {
              const elf = useFirmwareStore.getState().elf;
              const unwindRegs = { ...stopCore, pc: (stopCore.PC ?? stopCore.pc ?? haltPc) & ~1 };
              const frames = await hardwareFrames(elf, unwindRegs, frameSp, stack, null, unwindContext)
                .catch(() => null);
              stopFrames = (frames ?? []).slice(0, 8).map((frame) => ({
                function: frame.functionName,
                pc: frame.address,
                file: frame.sourceFile,
                line: frame.sourceLine,
              }));
            }
          }
          const bpHit = points.find(
            (point) => point.writeSize === undefined && (point.address & ~1) === (haltPc & ~1),
          );
          if (bpHit) {
            rawEvents.push({
              point: bpHit, pc: haltPc, sp: stopSp, ra: stopRa,
              before: 0, after: 0, matched: true, atUs, frames: stopFrames,
            });
            break;
          }
          const watchPoints = points.filter((point) => point.writeSize !== undefined);
          if (!watchPoints.length) break;
          // Value changes alone do not identify a DWT hit. MATCHED is read-to-clear.
          if (!(lastDfsr & 4)) break;
          const triggered: ArmGoalPoint[] = [];
          for (const point of watchPoints) {
            if (point.slot === undefined) continue;
            const bytes = await client.readMemory(0xe0001028 + point.slot * 16, 4);
            if (bytes.length === 4 && (new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) & (1 << 24)))
              triggered.push(point);
          }
          if (!triggered.length) break;
          let stopNow = false;
          for (const point of triggered) {
            const before = beforeValues.get(point);
            const after = afterValues.get(point);
            if (before === undefined || after === undefined) continue;
            const mask = monitor?.mask ?? 0xffff_ffff;
            const condition = monitor?.condition ?? 'any';
            const conditionOk =
              condition === 'any' ? true
                : condition === 'count' ? false
                  : condition === 'after < before' ? (after & mask) >>> 0 < (before & mask) >>> 0
                    : condition === 'after > before' ? (after & mask) >>> 0 > (before & mask) >>> 0
                      : condition === 'after != before' ? (after & mask) >>> 0 !== (before & mask) >>> 0
                        : condition === 'after == before' ? (after & mask) >>> 0 === (before & mask) >>> 0
                          : false;
            const valueOk =
              monitor?.value === undefined || ((monitor.value & mask) >>> 0) === ((after & mask) >>> 0);
            const tcb = monitor?.current_tcb === undefined
              ? undefined
              : await armReadPointValue(client, monitor.current_tcb, 4);
            const taskOk = monitor?.task === undefined || tcb === monitor.task;
            const spOk = monitor?.sp_below === undefined || (stopSp !== 0 && stopSp < monitor.sp_below);
            const matched = conditionOk && valueOk && taskOk && spOk;
            const store = stopCore && point.writeSize !== undefined
              ? findArmStoreWriter(
                  useFirmwareStore.getState().elf,
                  stopCore as unknown as Record<string, number>,
                  haltPc,
                  point.address,
                  point.writeSize,
                )
              : undefined;
            rawEvents.push({
              point, pc: haltPc, sp: stopSp, ra: stopRa,
              before, after, matched, atUs, tcb, frames: stopFrames,
              writer: store ? [store.pc, store.opcode, store.width] : undefined,
            });
            if (matched || rawEvents.length >= (monitor?.limit ?? 1)) {
              stopNow = true;
              break;
            }
          }
          if (stopNow || !monitor || rawEvents.length >= monitor.limit) break;
        }
        if (!stopped && !timedOut) timedOut = true;
        if (timedOut) {
          await client.halt(false).catch(() => undefined);
          await client.pollTargetHalted().catch(() => undefined);
        }
      } catch (error) {
        failures.push(error);
      } finally {
        for (const point of installed.reverse()) {
          try {
            if (point.slot !== undefined) await client.removeWatchpoint(point.slot);
            else if (point.token !== undefined) await client.removeBreakpoint(point.token);
          } catch (error) { failures.push(error); }
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, 'Cortex-M hardware goal and cleanup failed');
      if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch)
        throw Error('Hardware goal interrupted or unsupported');
      const elapsedMs = performance.now() - startedAt;
      const firstState = await client.engineState?.();
      let capture = armGoalCapture(
        useDebugStore.getState().snapshot.pc,
        firstState?.revision ?? revision,
        firstState?.sessionId ?? 0,
        { timedOut, completed: stopped && !timedOut && rawEvents.length > 0, elapsedMs },
      );
      await syncHardwareSnapshotOnHalt(client, undefined, capture, 'step');
      const finalState = await client.engineState?.();
      const debug = useDebugStore.getState();
      const snapshot = debug.snapshot;
      const frames = (debug.hardwareCallStack ?? []).slice(0, 4).map((frame) => ({
        function: frame.functionName,
        pc: frame.address,
        file: frame.sourceFile,
        line: frame.sourceLine,
      }));
      const lr = snapshot.registers.find((row) => row.name === 'LR')?.value ?? 0;
      const events: NonNullable<ObStepCapture['events']> = rawEvents.map((event, index) => ({
        address: event.point.address,
        at_us: event.atUs,
        ra: event.ra || lr,
        frames: event.frames.length
          ? event.frames
          : (index === rawEvents.length - 1 && event.pc === snapshot.pc ? frames : []),
        pc: event.pc,
        sp: event.sp,
        tcb: event.tcb,
        before: event.before,
        after: event.after,
        matched: event.matched,
        writer: event.writer,
      }));
      capture = armGoalCapture(
        snapshot.pc,
        finalState?.revision ?? firstState?.revision ?? revision,
        finalState?.sessionId ?? firstState?.sessionId ?? 0,
        {
          timedOut,
          completed: stopped && !timedOut && rawEvents.length > 0,
          elapsedMs,
          events: events.length ? events : undefined,
          writer: rawEvents.at(-1)?.writer,
        },
      );
      return capture;
    }
    const capture = await client.tryObCapture('runTo', address, { goal_revision: revision, write_size: writeSize, goal_timeout_ms: timeoutMs, monitor });
    if (!capture || epoch !== telemetryBus.controlEpoch || client !== telemetryBus.probexClient)
      throw Error('Hardware goal interrupted or unsupported');
    await syncHardwareSnapshotOnHalt(client, undefined, capture, 'step');
    return capture;
  } catch (error) {
    await reconcileFailure(client, epoch);
    throw error;
  } finally {
    telemetryBus.controlPending--;
  }
}

export async function controlStep(
  mode: StepMode,
  origin: 'ui' | 'mcp' = 'ui',
  onPublished?: (capture: ObStepCapture) => void,
  fresh?: () => boolean,
): Promise<boolean> {
  const c = telemetryBus.probexClient;
  if (!c || !isHardwareProbeAttached()) {
    requireHardware();
    return false;
  }
  const activeTransport = c.getSession()?.activeTransport;
  if (!activeTransport?.rv?.step && activeTransport?.arch !== 'ARM_CORTEX_M') return false;
  const { elf } = useFirmwareStore.getState();
  const cache = telemetryBus.snapshotCache;
  const current = () => c === telemetryBus.probexClient && !flashUncertain(c) && cache === telemetryBus.snapshotCache &&
    c.isConnected() && elf === useFirmwareStore.getState().elf && !useFirmwareStore.getState().offlineCrashDump &&
    !['running', 'uncertain'].includes(useDebugStore.getState().status) && !useSessionStore.getState().isFlashing &&
    !useSessionStore.getState().gdbServerStatus.clientConnected && !telemetryBus.controlPending;
  if (!current()) return false;
  // A freshness-guarded command (MCP) must never merge into or queue behind an
  // in-flight step: its expected stop would already be obsolete.
  if (fresh && steps.busy) return false;
  if (!telemetryBus.executingStep) telemetryBus.controlEpoch++;
  const epoch = telemetryBus.controlEpoch;
  telemetryBus.executingStep = true;
  const valid = () => current() && epoch === telemetryBus.controlEpoch;
  const nativeAllowed = () => {
    const session = useSessionStore.getState();
    return !session.gdbServerStatus.running;
  };
  const nativeWatches = () => c.nativeSession ? undefined : watchedSpans()
    .filter(({ address, length }) => !((address | length) & 3))
    .map(({ address, length }): [number, number] => [address, length]);
  const publish = async (snapshot: ObStepCapture) => {
    if (!valid()) return;
    if (useDebugStore.getState().status !== 'halted') useDebugStore.getState().setStatus('halted');
    await syncHardwareSnapshotOnHalt(c, undefined, snapshot, 'step');
    if (valid()) for (const message of snapshot.messages ?? []) appendRttInfo(message, 'INFO');
    if (valid()) onPublished?.(snapshot);
  };
  let ran = false;
  const execute = async (mode: StepMode, count: number, input: number) => {
    if (!valid()) return 0;
    // A caller such as MCP can require the stop it observed at submission time.
    // If a queued UI step moved the target first, drop this job without executing.
    if (fresh && !fresh()) return 0;
    cancelTaskRefresh();
    const status = useDebugStore.getState().status;
    if (c.getSession()?.streaming) await c.stopPeriodicSampling();
    if (!valid()) return 0;
    if (fresh && !fresh()) return 0;
    ran = true;
    const native = nativeAllowed() && c.supportsCapture('step');
    const watches = nativeWatches();
    // Stopping periodic sampling may have just enabled native execution.
    if (nativeAllowed() && (mode === 'inst' || mode === 'into') && c.canPipelineSteps()) {
      const captured = await c.tryObCapture('step', undefined, { watches, repeat: count, input });
      if (!captured) throw Error('Native step unavailable');
      await publish(captured);
      return captured.continuable ? count : 0;
    }
    if (native && elf.nativeImageId && (mode === 'out' || mode === 'over' || mode === 'sourceInto')) {
      let previous = useDebugStore.getState().snapshot.pc;
      const top = useDebugStore.getState().hardwareCallStack?.[0];
      const inline = top?.inlineCalls;
      if (mode === 'out' && top?.address === previous && inline?.length) {
        // Follow the actual branch through disjoint inline ranges. A physical
        // return breakpoint would skip the rest of the enclosing function.
        for (let n = 0; n < 64 && valid(); n++) {
          const capture = await c.tryObCapture('step', undefined, {
            source: [elf.nativeImageId, false, 0], watches, input,
          });
          if (!capture) throw Error('Inline step unavailable');
          const pc = capture.registers[32]!;
          const frame = capture.debug?.frames[0];
          const inside = frame?.functionName === top.functionName && inline.every((call, i) => {
            const next = frame.inlineCalls?.[i];
            return next?.name === call.name && next.callFile === call.callFile && next.callLine === call.callLine;
          });
          const stopped = !capture.source_completed || capture.timed_out ||
            useDebugStore.getState().breakpoints.some(b => b.enabled && matchesPoint(b, pc));
          if (!inside || stopped || n === 63) {
            await publish(capture);
            if (inside && !stopped) useUiStore.getState().setErrorBanner('内联步出达到执行上限，已暂停');
            return !inside && !stopped ? 1 : 0;
          }
        }
        return 0;
      }
      let capture = mode === 'out'
        ? await c.tryObCapture('runTo', 0, { step_out: elf.nativeImageId, input })
        : await c.tryObCapture('step', undefined, {
            source: [elf.nativeImageId, mode === 'sourceInto', 0], watches, input,
          });
      if (capture) {
        // A native plan ends at a call return or the instruction budget.
        // Continue only on forward progress within the same DWARF row.
        for (let n = 1; mode === 'over' && n < 16 && valid() &&
            capture.source_completed && !capture.timed_out; n++) {
          const pc = capture.registers[32]!;
          if (pc <= previous || useDebugStore.getState().breakpoints.some(b => b.enabled && matchesPoint(b, pc))) break;
          const index = sourceIndex(elf, useFirmwareStore.getState().pathRules);
          if (index.statements.has(pc) || !index.lineAt.has(previous) || index.lineAt.get(previous) !== index.lineAt.get(pc) ||
              index.originalAt.get(previous) !== index.originalAt.get(pc)) break;
          const next = await c.tryObCapture('step', undefined, {
            source: [elf.nativeImageId, false, 0], watches, input,
          });
          if (!next) break;
          previous = pc;
          capture = next;
        }
        await publish(capture);
        return capture.source_completed ? 1 : 0;
      }
    }
    const stop = await c.stepContext(mode === 'out');
    if (!stop.halted || stop.pc === undefined) throw Error('目标尚未暂停');
    if (!valid()) return 0;
    const result: { pc?: number; capture?: ObStepCapture } =
      mode === 'over' || mode === 'sourceInto'
        ? await c.stepSourceOver(elf, stop.pc, native, mode === 'sourceInto')
        : mode === 'out'
        ? await c.stepSourceOut(stop.ra ?? 0, native, elf, stop.pc)
        : await c.step(stop, false);
    if (!valid()) return 0;
    if (status !== 'halted') useDebugStore.getState().setStatus('halted');
    await syncHardwareSnapshotOnHalt(c, result.pc, result.capture, 'step');
    return 1;
  };
  if (mode === 'into' && (elf.nativeImageId || elf.instructions.length) && useFirmwareStore.getState().codeViewMode !== 'disassembly')
    mode = 'sourceInto';
  const owner = !steps.busy;
  const delayed = owner && mode !== 'inst' ? window.setTimeout(() => {
    if (valid() && steps.busy) useDebugStore.setState({waitingForStep:true});
  }, 150) : undefined;
  try {
    await steps.submit(
      mode,
      async (kind, count, input) => {
        if (!hasFlashStop(c)) return execute(kind, count, input);
        if (!valid() || (fresh && !fresh())) return 0;
        if (kind === 'inst' && count === 1 && !fresh && !onPublished && parkedFlash(c)) {
          cancelTaskRefresh();
          const next = await stepParkedFlash(c, valid);
          if (next !== undefined) {
            ran = true;
            if (valid()) await syncHardwareSnapshotOnHalt(c, next, undefined, 'step');
            return 1;
          }
        }
        return stepFromFlashStop(c, () => execute(kind, count, input));
      },
      !hasFlashStop(c) && !fresh && nativeAllowed() && c.canPipelineSteps() ? {
        async send(count, chain, input) {
          if (!valid() || !nativeAllowed()) throw Error('Step session changed');
          cancelTaskRefresh();
          const captured = await c.tryObCapture('step', undefined, { watches: nativeWatches(), repeat: count, chain, input });
          if (!captured) throw Error('Native step unavailable');
          return captured;
        },
        publish,
      } : undefined,
      !!fresh,
    );
  } catch (err) {
    if (epoch === telemetryBus.controlEpoch) {
      useUiStore.getState().setErrorBanner(String(err));
      if (owner) await reconcileFailure(c, epoch);
    }
    if (origin === 'mcp') throw err;
  } finally {
    if (delayed !== undefined) window.clearTimeout(delayed);
    if (!steps.busy) {
      telemetryBus.executingStep = false;
      if (useDebugStore.getState().waitingForStep) useDebugStore.setState({waitingForStep:false});
    }
  }
  return ran;
}

export function sendTerminal(cmd: string, channel: 0 | 1, raw = false): void {
  if (channel !== 0 && channel !== 1) return;
  if (dispatchPopoutRpc({ op: 'sendTerminal', cmd, channel, raw })) return;
  const c = telemetryBus.probexClient;
  const { offlineCrashDump } = useFirmwareStore.getState();
  const { rttCtrlAddr } = useSessionStore.getState();
  const { setErrorBanner } = useUiStore.getState();
  if (!c || !isHardwareAttachedNow() || offlineCrashDump) return requireHardware();
  if (c.getSession()?.streaming) return setErrorBanner('请先停止采集再使用 RTT');
  void c
    .writeRttDown(rttCtrlAddr, cmd, channel, raw)
    .then(() => { if (!raw) appendRttInfo('> ' + cmd, 'CMD', channel ? 'RTT1' : 'RTT0'); })
    .catch((err) => setErrorBanner(String(err)));
}

export function runToAddress(address: number): void {
  if (pointsLocked(() => runToAddress(address))) return;
  const clean = address >>> 0;
  const client = telemetryBus.probexClient;
  if (!isHardwareProbeAttached() || !client) return requireHardware();

  const dbg = useDebugStore.getState();
  if (dbg.status !== 'halted' || telemetryBus.executingStep || telemetryBus.controlPending ||
      useSessionStore.getState().isFlashing || useFirmwareStore.getState().offlineCrashDump ||
      dbg.snapshot.pc === clean || dbg.breakpoints.some(b => b.temporary)) return;
  const existing = dbg.breakpoints.find(b => b.enabled && matchesPoint(b, clean));
  if (existing && (existing.condition || existing.hitCondition || existing.logMessage)) {
    return useUiStore.getState().setErrorBanner('光标位置已有条件断点或日志断点，请先停用该断点再运行到光标');
  }
  if (existing) {
    return runProbeQuickAction('resume');
  }
  telemetryBus.controlPending++;
  telemetryBus.controlEpoch++;
  const id = `bp-tmp-${clean.toString(16)}-${Date.now()}`;
  const slot = client.nativeSession ? undefined : telemetryBus.bpHwSlotCounter++;
  if (slot !== undefined) telemetryBus.bpHwSlotMap.set(id, slot);
  useDebugStore.getState().setBreakpoints((prev) => [
    ...prev.filter((b) => !b.temporary),
    {
      id,
      address: clean,
      enabled: true,
      hitCount: 0,
      symbolName: 'Run-to-Cursor',
      temporary: true,
      type: 'HW',
    },
  ]);

  const epoch = telemetryBus.controlEpoch;
  const current = () => epoch === telemetryBus.controlEpoch && client === telemetryBus.probexClient &&
    !useSessionStore.getState().isFlashing && useDebugStore.getState().breakpoints.some(b => b.id === id);
  void (async () => {
    try {
      if (client.getSession()?.streaming) await client.stopPeriodicSampling();
      if (!current()) return;
      if (slot === undefined) await client.readySession();
      else await client.installBreakpoint(clean, slot);
      if (!current()) return;
      await resumeHardware(client, current, true);
      if (current()) useDebugStore.getState().setStatus('running');
    } catch (err) {
      if (current()) {
        clearTemporaryBreakpoints();
        useUiStore.getState().setErrorBanner(String(err));
      }
    } finally {
      telemetryBus.controlPending--;
      if (!current() && client === telemetryBus.probexClient &&
          useDebugStore.getState().breakpoints.some(b => b.id === id)) clearTemporaryBreakpoints();
    }
  })();
}

export function setPcHere(address: number): void {
  const clean = address >>> 0;
  const arch = useFirmwareStore.getState().elf.header.architecture;
  const pcName = arch === 'RISCV_RV32' ? 'pc' : 'PC';
  void writeRegister(pcName, clean);
}

export function clearFault(): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  if (dispatchPopoutRpc({ op: 'clearFault' })) return;
  const dbg = useDebugStore.getState();
  if (dbg.status === 'fault') dbg.setStatus('halted');
  dbg.setHardwareFaultReport(null);
}

export function clearCoverage(): void {
  telemetryBus.coverageMap.clear();
  const dbg = useDebugStore.getState();
  dbg.bumpCoverageVersion();
  dbg.setTraceHistory([]);
}

export function resetProfiling(): void {
  if (dispatchPopoutRpc({op:'resetProfiling'})) return;
  telemetryBus.pcSampleCounts.clear();
  useDebugStore.getState().bumpProfilingVersion();
}

export function inspectTask(task: RtosTaskInfo): void {
  const dbg = useDebugStore.getState();
  dbg.setInspectedTaskId(task.id);
  if (task.pc) dbg.setFocusAddress(task.pc >>> 0);
}

export function jumpToTaskCode(task: RtosTaskInfo): void {
  const dbg = useDebugStore.getState();
  dbg.setInspectedTaskId(task.id);
  if (task.pc) dbg.setFocusAddress(task.pc >>> 0);
  useUiStore.getState().setActiveView('workbench');
}

const swoStreamDecoder = new SwoItmStreamDecoder();

/** Feed SWO/ITM bytes from a transport into the RTT terminal SWO view. */
export function feedSwoTrace(bytes: Uint8Array) {
  if (!bytes.byteLength) return;
  const packets = swoStreamDecoder.push(bytes);
  if (packets.length) {
    useDebugStore.getState().setSwoPackets((prev) => [...prev, ...packets].slice(-500));
  }
}
