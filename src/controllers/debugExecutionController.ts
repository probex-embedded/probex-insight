// SPDX-License-Identifier: BSD-3-Clause
import { managedPoint, flashPointRange } from '../engine/flashPointShared';
import { checkWatchRate, reportScopeWarning } from './scopeSampling';
import { findXpiBankForRange } from '../engine/hpmXpiLoader';
import { flashUncertain, parkedFlash, stepParkedFlash, stepFromFlashStop, hasFlashStop, forgetFlashStop, finishFlashRun, flashBusy, hasFlashRun, resumeFlashRun, submitSession } from './flashPointController';
import { webDebug } from '../engine/webDebug';
import { matchesPoint, makeSourceAnchor, statementLocations } from '../engine/sourceBreakpoints';
import { sourceIndex } from '../engine/sourceIndex';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { SwoItmStreamDecoder, semihostingPacketsForHalt } from '../engine/swoCapture';
import { useI18nStore, workspaceNotice } from '../i18n';
import { ramPolicy } from '../engine/targetMemory';
import { dockController } from '../workbench/dockController';
import { scopeChannelRejection, scopeChannelTypes, stoppedWatches, widthOf, watchSpan, watchPath, sizedType, encodeScalar } from '../engine/watchTypes';
import { localHover, watchedHover, unavailableMessage, type HoverValue } from '../engine/sourceInspection';
import { defaultRamAddress, ramPageSize, ramRange, encodeField, localBytes } from '../engine/inspection';
import { flashAtStop, memoryPageRead } from '../engine/memoryView';
import { publishingStep } from '../engine/stepTiming';
import { compileNativeRule } from '../engine/nativeBreakpoint';
import { StepQueue, type StepMode } from '../engine/stepQueue';
import {
  ElfSymbol,
  SourceFile,
  StackFrame,
  LiveLocalVariable,
  RtosTaskInfo,
  RttLogEntry,
  WatchValueType,
  Watchpoint,
} from '../types/debugger';
import { ProbeXSessionClient, type EngineState, type ObStepCapture } from '../engine/probexClient';
import { executionRows } from '../engine/trustZoneSnapshot';
import { readStopRegisters } from '../engine/registers';
import { canReadSvdRegister, canWriteSvdRegister, extractFieldValue } from '../engine/svdParser';
import { decodeArmFault, decodeRiscvFault } from '../engine/faultEngine';
import { stopLabel } from '../engine/codeNavigation';
import { hardwareFrames } from '../engine/nativeDebug';
import { armFrameStack, armUnwindContext, readArmFaultFrame, snapshotStackLength } from '../engine/armFaultFrame';
import { findArmStoreWriter } from '../engine/armStoreEvidence';
import { cortexPointProfile, inCortexCode, targetProfile } from '../engine/targetProfile';
import { readHardwareRtosSnapshot, readPausedContexts, type HaltedTaskReader, type RtosWalkEvidence } from '../engine/hardwareRtosParser';
import { evaluateCExpression, EvalResult } from '../engine/expressionEvaluator';
import { resolveBreakpointSymbolAnchor } from '../engine/projectWorkspace';
import { ProbeXQuickAction } from '../components/ProbeBridgeView';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc, isPopoutWindow } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';

const MAX_LOGS = 250;

export function u32ToLeBytes(val: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, val >>> 0, true);
  return buf;
}

export const encodeWatchValueBytes = encodeScalar;

export function isHardwareProbeAttached(): boolean {
  const client = telemetryBus.probexClient;
  const sess = client?.getSession();
  return Boolean(
    client && client.isConnected() && sess?.activeTransport && sess.link !== 'virtual-v2'
  );
}

export function isHardwareAttachedNow(): boolean {
  const sess = useSessionStore.getState().probexSession;
  if (isPopoutWindow()) {
    return Boolean(sess?.activeTransport);
  }
  return Boolean(sess?.activeTransport && telemetryBus.probexClient?.isConnected());
}

export function requireHardware(): void {
  useUiStore.getState().setErrorBanner('请先连接并附着实体 ProbeX。');
}

export function appendRttInfo(
  message: string,
  level: RttLogEntry['level'] = 'INFO',
  channel: RttLogEntry['channel'] = 'RTT0',
  terminalText?: string
): void {
  useDebugStore.getState().setRttLogs((prev) => [
    ...prev.slice(-(MAX_LOGS - 1)),
    {
      id: Date.now() + telemetryBus.rttSeq++,
      timestampMs: performance.now(),
      channel,
      level,
      message,
      terminalText,
    },
  ]);
}

export function clearTarget(): void {
  steps.cancel();
  cancelTaskRefresh();
  telemetryBus.controlEpoch++;
  useDebugStore.setState({waitingForStep:false});
  telemetryBus.traceCapture?.finish();
  telemetryBus.traceCapture = null;
  telemetryBus.streamWatches = [];
  const cache = telemetryBus.resetSnapshotCache(useFirmwareStore.getState().elf);
  telemetryBus.traceArchive = null;
  telemetryBus.waveformRing.clear();

  const dbg = useDebugStore.getState();
  for (const watch of dbg.snapshot.watchVariables) cache.restoreWatch(watch);
  dbg.setSnapshot(cache.getSnapshot());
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

// Only compatibility transports allocate comparator identifiers in JS.
function legacyPointClient() {
  const client = telemetryBus.probexClient;
  return client?.nativeSession ? null : client;
}

function removeBreakpointSlots(client: ProbeXSessionClient | null | undefined, id: string, hwReady: boolean) {
  const slot = telemetryBus.bpHwSlotMap.get(id);
  if (slot !== undefined) {
    telemetryBus.bpHwSlotMap.delete(id);
    if (hwReady && client) {
      void client.removeTemporaryBreakpoint(slot).catch(err => useUiStore.getState().setErrorBanner(String(err)));
    }
  }
  const extras = telemetryBus.bpExtraSlots.get(id);
  if (extras) {
    telemetryBus.bpExtraSlots.delete(id);
    if (hwReady && client) {
      for (const token of extras) {
        void client.removeBreakpoint(token).catch(err => useUiStore.getState().setErrorBanner(String(err)));
      }
    }
  }
}

function breakpointTokens(id: string, extraCount: number): number[] {
  const existingExtra = telemetryBus.bpExtraSlots.get(id);
  if (existingExtra?.length === extraCount) return existingExtra;
  const tokens = Array.from({ length: extraCount }, () => telemetryBus.bpHwSlotCounter++);
  if (tokens.length) telemetryBus.bpExtraSlots.set(id, tokens);
  else telemetryBus.bpExtraSlots.delete(id);
  return tokens;
}

export function clearTemporaryBreakpoints(): void {
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setBreakpoints((prev) => {
    if (!prev.some((b) => b.temporary)) return prev;
    for (const b of prev) {
      if (b.temporary) removeBreakpointSlots(client, b.id, hwReady);
    }
    return prev.filter((b) => !b.temporary);
  });
}

export { submitSession };

export async function restoreHardwareDebugResources(client: ProbeXSessionClient): Promise<void> {
  if (await submitSession(client)) return;
  const { breakpoints, watchpoints } = useDebugStore.getState();
  const { setErrorBanner } = useUiStore.getState();
  for (const bp of breakpoints) {
    if (!bp.enabled || managedPoint(bp)) continue;
    const extras = bp.extraAddresses ?? [];
    const slot = telemetryBus.bpHwSlotMap.get(bp.id) ?? telemetryBus.bpHwSlotCounter++;
    telemetryBus.bpHwSlotMap.set(bp.id, slot);
    await client.installBreakpoint(bp.address >>> 0, slot).catch((err) => setErrorBanner(String(err)));
    const extraTokens = breakpointTokens(bp.id, extras.length);
    for (let index = 0; index < extras.length; index++) {
      await client.installBreakpoint(extras[index]! >>> 0, extraTokens[index]!).catch((err) => setErrorBanner(String(err)));
    }
  }
  for (const wp of watchpoints) {
    if (!wp.enabled) continue;
    await client
      .installWatchpoint(wp.address >>> 0, wp.size, wp.access, wp.slot)
      .catch((err) => setErrorBanner(String(err)));
  }
}

// Cancel old task walks as soon as execution changes. Never mix two stops.
let taskEpoch = 0;
let pageTimer: ReturnType<typeof setTimeout> | undefined;
let taskTimer: ReturnType<typeof setTimeout> | undefined;
// One lazy capture per stop. MCP can join or start the deferred UI walk.
let taskInspection: (() => Promise<RtosWalkEvidence>) | undefined;
export function inspectStoppedTasks() {
  return taskInspection?.();
}
export function cancelTaskRefresh() {
  taskInspection = undefined;
  ++taskEpoch;
  clearTimeout(pageTimer);
  clearTimeout(taskTimer);
}

export function watchedSpans(live = false) {
  const elf = useFirmwareStore.getState().elf;
  const chip = useSessionStore.getState().selectedChipId;
  const watches = telemetryBus.snapshotCache.getSnapshot().watchVariables;
  const stopped = live ? stoppedWatches(watches, chip, elf, telemetryBus.probexClient?.getActiveCoreIndex()) : undefined;
  const ranges = watches.flatMap(w => {
    if (stopped?.has(w.id)) return [];
    const layout = w.typeName && elf.dwarfTypes?.[w.typeName];
    const size = layout && layout.fields ? Math.min(64,layout.byteSize) : widthOf(w.type);
    const span = watchSpan(w.address,size);
    return span.length <= 64 && ramRange(chip,span.address,span.length) ? [span] : [];
  }).sort((a,b) => a.address-b.address);
  const spans: typeof ranges = [];
  for (const range of ranges) {
    const last = spans.at(-1);
    const length = last && range.address + range.length - last.address;
    if (last && length && range.address <= last.address + last.length && length <= 64)
      last.length = Math.max(last.length,length);
    else spans.push(range);
  }
  return spans.slice(0,10);
}

export async function syncHardwareSnapshotOnHalt(
  client: ProbeXSessionClient,
  hintedPc?: number,
  capture?: ObStepCapture,
  origin: 'step' | 'external' | 'halt' | 'reset' = 'halt'
): Promise<void> {
  const deferTasks = origin === 'step' || origin === 'external';
  cancelTaskRefresh();
  const epoch = taskEpoch;
  const elf = useFirmwareStore.getState().elf;
  const dbg = useDebugStore.getState();
  const { setErrorBanner } = useUiStore.getState();

  try {
    const cache = telemetryBus.snapshotCache;
    const stackCore = client.getActiveCoreIndex();
    const chip = useSessionStore.getState().selectedChipId;
    const { core: regs, view } = await readStopRegisters(client, cache.getSnapshot().registers, capture?.registers);
    const effectivePc = regs.pc ?? regs.PC ?? hintedPc;
    if (effectivePc === undefined) throw Error('未读到 PC');

    if (epoch !== taskEpoch || telemetryBus.probexClient !== client || telemetryBus.snapshotCache !== cache) return;
    const currentStillHalted = () =>
      epoch === taskEpoch && telemetryBus.probexClient === client &&
      telemetryBus.snapshotCache === cache && client.getSession()?.activeTransport !== null &&
      client.getActiveCoreIndex() === stackCore && useSessionStore.getState().selectedChipId === chip;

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
  } catch (err) {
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
  if (useSessionStore.getState().isFlashing || useFirmwareStore.getState().offlineCrashDump) return;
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
        await syncHardwareSnapshotOnHalt(client);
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

export function hardwareGoalAvailable() {
  const client = telemetryBus.probexClient;
  if (!client) return false;
  const idle = !telemetryBus.backgroundPaused && !steps.busy &&
    useDebugStore.getState().status === 'halted' && !client.hasRvTriggers() &&
    !useSessionStore.getState().gdbServerStatus.running;
  if (!idle) return false;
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
    !telemetryBus.controlPending;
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

export async function writeRegister(name: string, value: number, valid?: () => boolean): Promise<void> {
  if (dispatchPopoutRpc({ op: 'writeRegister', name, value })) return;
  const c = telemetryBus.probexClient;
  const { status, snapshot } = useDebugStore.getState();
  const { offlineCrashDump } = useFirmwareStore.getState();
  if (!c || offlineCrashDump || status === 'uncertain' || status === 'running') return requireHardware();
  try {
    const reg = snapshot.registers.find((r) => r.name === name || r.alias === name);
    if (!reg || reg.readOnly || !(await c.pollTargetHalted()).halted) {
      throw Error('请选择已暂停目标的可写寄存器');
    }
    if (valid && !valid()) throw Error('停机状态已改变，请重新编辑');
    if (reg.name === 'pc' && value & 1) throw Error('PC 必须按 2 字节对齐');
    await c.writeCoreRegister(reg.name, value);
    await syncHardwareSnapshotOnHalt(c);
    if (
      telemetryBus.snapshotCache.getSnapshot().registers.find((r) => r.name === reg.name)?.value !==
      value >>> 0
    ) {
      throw Error('寄存器回读不一致');
    }
  } catch (err) {
    useUiStore.getState().setErrorBanner(String(err));
  }
}

export async function writeBytes(addr: number, bytes: Uint8Array, valid?: () => boolean): Promise<void> {
  if (dispatchPopoutRpc({ op: 'writeBytes', addr, bytes: Array.from(bytes) })) return;
  const c = telemetryBus.probexClient;
  const { status } = useDebugStore.getState();
  const { offlineCrashDump } = useFirmwareStore.getState();
  const { selectedChipId } = useSessionStore.getState();
  if (!c || status === 'uncertain' || status === 'running' || offlineCrashDump) return requireHardware();
  try {
    const region = ramPolicy(selectedChipId, addr, bytes.length, c.getActiveCoreIndex());
    if (c.getSession()?.activeTransport?.arch === 'RISCV_RV32' && !region) throw Error('地址超出目标 RAM 范围');
    if (!(await c.pollTargetHalted()).halted) throw Error('请先暂停目标');
    if (valid && !valid()) throw Error('停机状态已改变，请重新编辑');
    const active = c.getSession()?.activeTransport;
    const rvProgbuf = active?.arch === 'RISCV_RV32' && c.features.progbuf && Boolean(active.rv?.progbufMethod);
    await (rvProgbuf ? c.writeProgbuf(addr, bytes) : c.writeMemory(addr, bytes));
    if (region?.name === 'ILM') await c.fenceI();
    const got = await (rvProgbuf ? c.readProgbuf(addr, bytes.length) : c.readMemory(addr, bytes.length));
    if (bytes.some((v, i) => got[i] !== v)) throw Error('内存回读不一致');
    await syncHardwareSnapshotOnHalt(c);
  } catch (err) {
    useUiStore.getState().setErrorBanner(String(err));
  }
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

function pointsLocked(retry: () => void): boolean {
  const c = telemetryBus.probexClient;
  if (c && parkedFlash(c) && !flashBusy(c) && useDebugStore.getState().status === 'halted') {
    const epoch = telemetryBus.controlEpoch;
    void finishFlashRun(c).then(() => {
      if (c === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch) retry();
    }).catch(error => useUiStore.getState().setErrorBanner(String(error)));
    return true;
  }
  if (hasFlashRun(telemetryBus.probexClient) || (telemetryBus.probexClient && flashBusy(telemetryBus.probexClient))) {
    useUiStore.getState().setErrorBanner('Halt before editing active Flash breakpoints');
    return true;
  }
  if (!useSessionStore.getState().gdbServerStatus.clientConnected) return false;
  useUiStore.getState().setErrorBanner(workspaceNotice(useI18nStore.getState().locale,
    'GDB 已接管调试，请断开客户端后再编辑断点和观察点'));
  return true;
}

export function toggleBreakpoint(
  address: number,
  symbolName?: string,
  sourceLocation?: string,
  sourceFile?: SourceFile
): void {
  if (pointsLocked(() => toggleBreakpoint(address, symbolName, sourceLocation, sourceFile))) return;
  const client = legacyPointClient();
  const hwAttached = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  const { elf, pathRules } = useFirmwareStore.getState();
  const index = sourceFile && sourceIndex(elf, pathRules);
  const pc = address >>> 0;
  const raw = index?.originalAt.get(pc);
  const line = index?.lineAt.get(pc);
  const sourceAnchor = sourceFile && raw && line ? makeSourceAnchor(sourceFile, raw, line) : undefined;
  const [clean = pc, ...extraAddresses] = sourceAnchor ? statementLocations(elf, sourceAnchor.path, sourceAnchor.line) : [pc];
  const debug = useDebugStore.getState();
  const session = useSessionStore.getState();
  const chip = session.selectedChipId;
  const arm = cortexPointProfile(chip);
  const inFlash = (arm && inCortexCode(arm, clean)) || findXpiBankForRange(chip, clean, clean + 2);
  const type = debug.breakpointPolicy === 'Auto' && (!inFlash || arm?.generic) ? 'HW' : debug.breakpointPolicy;
  if (type !== 'HW' && !debug.breakpoints.some(b=>matchesPoint(b,pc)||matchesPoint(b,clean))) {
    try {
      if (session.gdbServerStatus.running || debug.status === 'running') throw Error('Stop GDB Server and halt before adding Flash breakpoints');
      for (const a of [clean,...extraAddresses]) flashPointRange(chip,a,2,session.xpiFlashOverrides[chip] ?? {});
    } catch (error) { useUiStore.getState().setErrorBanner(String(error)); return; }
  }
  useDebugStore.getState().setBreakpoints((prev) => {
    const exists = prev.find(b => matchesPoint(b, pc) || matchesPoint(b, clean));
    if (exists) {
      if (hwAttached && client) removeBreakpointSlots(client, exists.id, true);
      return prev.filter((b) => b.id !== exists.id);
    }
    const id = `bp-${clean.toString(16)}-${Date.now()}`;
    if (type === 'HW' && hwAttached && client) {
      const slot = telemetryBus.bpHwSlotCounter++;
      telemetryBus.bpHwSlotMap.set(id, slot);
      const extraTokens = breakpointTokens(id, extraAddresses.length);
      const targets = [[clean, slot] as const, ...extraAddresses.map((addr, index) => [addr, extraTokens[index]!] as const)];
      for (const [addr, token] of targets) {
        void client.installBreakpoint(addr, token).catch(err => {
          if (telemetryBus.bpHwSlotMap.get(id) !== slot || client !== telemetryBus.probexClient) return;
          removeBreakpointSlots(client, id, true);
          useDebugStore.getState().setBreakpoints(points => points.filter(b => b.id !== id));
          useUiStore.getState().setErrorBanner(String(err));
        });
      }
    }
    const anchor = resolveBreakpointSymbolAnchor(clean, elf);
    return [
      ...prev,
      {
        id,
        address: clean,
        enabled: true,
        hitCount: 0,
        symbolName: symbolName ?? anchor.symbolName,
        symbolOffset: anchor.symbolOffset,
        sourceLocation: sourceLocation ?? anchor.sourceLocation,
        ...(sourceAnchor && { sourceAnchor, extraAddresses }),
        type,
      },
    ];
  });
}

export function addBreakpointByAddress(address: number): void {
  const sym = useFirmwareStore
    .getState()
    .elf.symbols.find((s) => (s.value & ~1) === (address & ~1));
  toggleBreakpoint(address, sym?.name);
}

export function toggleBreakpointEnabled(id: string): void {
  if (pointsLocked(() => toggleBreakpointEnabled(id))) return;
  const client = legacyPointClient();
  const hwAttached = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setBreakpoints((prev) =>
    prev.map((b) => {
      if (b.id !== id || b.unresolved) return b;
      const nextEnabled = !b.enabled;
      if (!managedPoint(b) && hwAttached && client) {
        if (nextEnabled) {
          const slot = telemetryBus.bpHwSlotMap.get(id) ?? telemetryBus.bpHwSlotCounter++;
          telemetryBus.bpHwSlotMap.set(id, slot);
          void client.installBreakpoint(b.address, slot).catch(() => undefined);
          const extras = b.extraAddresses ?? [];
          const extraTokens = breakpointTokens(id, extras.length);
          extras.forEach((addr, index) => {
            void client.installBreakpoint(addr, extraTokens[index]!).catch(() => undefined);
          });
        } else {
          removeBreakpointSlots(client, id, true);
        }
      }
      return { ...b, enabled: nextEnabled };
    })
  );
}

export function setBreakpointCondition(id: string, condition: string): void {
  if (pointsLocked(() => setBreakpointCondition(id, condition))) return;
  const trimmed = condition.trim();
  useDebugStore.getState().setBreakpoints((prev) =>
    prev.map((b) => (b.id === id ? { ...b, condition: trimmed || undefined } : b))
  );
}

export function setBreakpointRules(
  id: string,
  rules: { condition?: string; hitCondition?: string; logMessage?: string }
): void {
  if (pointsLocked(() => setBreakpointRules(id, rules))) return;
  useDebugStore.getState().setBreakpoints((prev) =>
    prev.map((bp) =>
      bp.id === id
        ? {
            ...bp,
            condition: rules.condition,
            hitCondition: rules.hitCondition,
            logMessage: rules.logMessage,
          }
        : bp
    )
  );
}

export function resetBreakpointHits(): void {
  const c = telemetryBus.probexClient;
  if (c?.nativeSession) void submitSession(c, true).catch(err => useUiStore.getState().setErrorBanner(String(err)));
  useDebugStore.getState().setBreakpoints((prev) => prev.map((bp) => ({ ...bp, hitCount: 0 })));
}

export function deleteBreakpoint(id: string): void {
  if (pointsLocked(() => deleteBreakpoint(id))) return;
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  removeBreakpointSlots(client, id, hwReady);
  useDebugStore.getState().setBreakpoints((prev) => prev.filter((b) => b.id !== id));
}

export function addWatchpoint(addr: number, size: number, access: 'write' | 'read' | 'rw'): void {
  if (dispatchPopoutRpc({ op: 'addWatchpoint', addr, size, access }) || pointsLocked(() => addWatchpoint(addr, size, access))) return;
  const elf = useFirmwareStore.getState().elf;
  const { setErrorBanner } = useUiStore.getState();
  const client0 = telemetryBus.probexClient;
  const caps = deviceCapabilities(
    useSessionStore.getState().selectedChipId,
    client0?.getSession() ?? null,
  );
  if (caps.watchpointSlots === 0) {
    setErrorBanner('当前目标内核不支持 DWT 硬件数据观察点。');
    return;
  }

  useDebugStore.getState().setWatchpoints((prev) => {
    if (prev.length >= caps.watchpointSlots) {
      setErrorBanner(`硬件数据观察点最多支持 ${caps.watchpointSlots} 个比较器槽位。`);
      return prev;
    }
    const usedSlots = new Set(prev.map((w) => w.slot));
    let slot = 0;
    while (usedSlots.has(slot) && slot < caps.watchpointSlots) slot++;
    const sym = elf.symbols.find((s) => (s.value >>> 0) === (addr >>> 0));
    const nextWp: Watchpoint = {
      id: `wp-${addr.toString(16)}-${Date.now()}`,
      address: addr >>> 0,
      size,
      access,
      enabled: true,
      label: sym?.name,
      slot,
    };
    const client = legacyPointClient();
    if (client && client.isConnected() && client.getSession()?.activeTransport) {
      void client
        .installWatchpoint(nextWp.address, nextWp.size, nextWp.access, nextWp.slot)
        .catch((err) => {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        });
    }
    appendRttInfo(
      `Watchpoint Slot ${slot} armed @ 0x${nextWp.address.toString(16).padStart(8, '0')} (${size}B ${access.toUpperCase()})`
    );
    return [...prev, nextWp];
  });
}

export function toggleWatchpoint(id: string): void {
  if (pointsLocked(() => toggleWatchpoint(id))) return;
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setWatchpoints((prev) =>
    prev.map((wp) => {
      if (wp.id !== id) return wp;
      const nextEnabled = !wp.enabled;
      if (hwReady && client) {
        if (nextEnabled) {
          void client
            .installWatchpoint(wp.address, wp.size, wp.access, wp.slot)
            .catch(() => undefined);
        } else {
          void client.removeWatchpoint(wp.slot).catch(() => undefined);
        }
      }
      return { ...wp, enabled: nextEnabled };
    })
  );
}

export function deleteWatchpoint(id: string): void {
  if (pointsLocked(() => deleteWatchpoint(id))) return;
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setWatchpoints((prev) => {
    const target = prev.find((w) => w.id === id);
    if (target && hwReady && client) {
      void client.removeWatchpoint(target.slot).catch(() => undefined);
    }
    return prev.filter((w) => w.id !== id);
  });
}

// Pointer inspection never grants access outside known RAM.
export function inspectRam(address: number, length: number, local = false) {
  return readHaltedMemory(address, length, local ? 'local' : 'ram');
}

// Only a one-shot Read button action in the main viewer may opt into MMIO.
export function readMemoryWindow(address: number, length: number, explicit = false) {
  return readHaltedMemory(address, length, explicit ? 'explicit' : 'viewer');
}

async function readHaltedMemory(address: number, length: number, mode: 'ram' | 'local' | 'viewer' | 'explicit') {
  const client = telemetryBus.probexClient;
  const transport = client?.getSession()?.activeTransport;
  if (!client || !transport || isPopoutWindow() || !Number.isInteger(address) || address < 0 ||
      !Number.isInteger(length) || length <= 0 || length > 256 || address + length > 0x100000000) return;
  const chip = useSessionStore.getState().selectedChipId;
  const hart = client.getActiveCoreIndex();
  const region = ramPolicy(chip, address, length, hart);
  if (!region && mode !== 'explicit' && mode !== 'viewer') return;

  const { hardwareCallStack, selectedFrame, snapshot } = useDebugStore.getState();
  const elf = useFirmwareStore.getState().elf;
  const cache = telemetryBus.snapshotCache;
  const epoch = taskEpoch, command = telemetryBus.controlEpoch;
  const valid = () => {
    const session = client.getSession();
    const debug = useDebugStore.getState();
    const target = useSessionStore.getState();
    if (!region && mode === 'viewer') {
      const flash = flashAtStop(target, debug.snapshot);
      if (!flash || target.activeCoreIndex !== hart || target.probexSession?.activeTransport !== transport ||
          address < flash.start || address + length > flash.end) return false;
    }
    return client === telemetryBus.probexClient && client.isConnected() && session?.activeTransport === transport &&
      !flashBusy(client) && !flashUncertain(client) &&
      !session.streaming && !session.targetLost && !session.reconnectRequired &&
      hart === client.getActiveCoreIndex() && chip === target.selectedChipId && chip === client.targetId &&
      cache === telemetryBus.snapshotCache && epoch === taskEpoch && command === telemetryBus.controlEpoch &&
      !telemetryBus.executingStep && !telemetryBus.controlPending && !telemetryBus.switchingCore &&
      !target.isFlashing && !target.gdbServerStatus.clientConnected && debug.status === 'halted' &&
      snapshot.cycle === debug.snapshot.cycle && !useFirmwareStore.getState().offlineCrashDump &&
      elf === useFirmwareStore.getState().elf && (mode !== 'local' ||
        (debug.hardwareCallStack === hardwareCallStack && debug.selectedFrame === selectedFrame));
  };
  if (!valid()) return;
  try {
    const localRv = mode === 'local' && transport.arch === 'RISCV_RV32';
    if (localRv && !client.features.progbuf && !region?.uncached) return;
    const data = localRv
      ? await (client.features.progbuf ? client.readProgbuf(address, length) : client.readSba(address, length))
      : await client.readMemoryPage(address, length, elf.noncacheable);
    if (!valid()) return;
    if (data.length !== length) throw Error('Incomplete memory read');
    return data;
  } catch (error) {
    if (valid()) throw error;
  }
}

// A jump carries the exact byte address. Only the USB read is aligned.
export function requestHardwareMemoryPage(address: number, explicit = false): void {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff_ffff) return;
  if (dispatchPopoutRpc({ op: 'requestHardwareMemoryPage', baseAddr: address })) return;
  const dbg = useDebugStore.getState();
  dbg.setMemoryFocusAddr(address);
  const client = telemetryBus.probexClient;
  if (!client) return;
  const aligned = (address & ~0xf) >>> 0;
  const target = useSessionStore.getState();
  const page = memoryPageRead(target.selectedChipId, client.getActiveCoreIndex(), aligned, (aligned & ~255) >>> 0,
    flashAtStop(target, dbg.snapshot));
  if (!page && !explicit) return;
  const size = page?.length ?? Math.min(256, 0x100000000 - aligned);
  const request = { address: aligned };
  const current = () => useDebugStore.getState().memoryRequest === request &&
    useDebugStore.getState().hardwareMemorySlice === null && client === telemetryBus.probexClient;
  useDebugStore.setState({ hardwareMemorySlice: null, memoryRequest: request });
  void readMemoryWindow(aligned, size, !page && explicit).then(bytes => {
    if (!current()) return;
    if (!bytes) {
      useDebugStore.setState({ memoryRequest: null });
      return;
    }
    if (page?.writable && !client.nativeSession && useFirmwareStore.getState().elf.header.architecture !== 'RISCV_RV32') {
      telemetryBus.snapshotCache.cache(aligned, bytes);
    }
    dbg.setHardwareMemorySlice({
      name: page && !page.writable ? 'HW_FLASH' : 'HW_MEM', baseAddr: aligned, data: bytes, writable: !!page?.writable,
    });
  }).catch(err => {
    if (current()) useDebugStore.setState({ memoryRequest: { ...request, error: String(err) } });
  });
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

function svdClient() {
  const c = telemetryBus.probexClient;
  if (!c || !isHardwareProbeAttached() || useSessionStore.getState().isFlashing ||
      useFirmwareStore.getState().offlineCrashDump || c.getSession()?.streaming) return null;
  return c;
}

function applySvdValues(peripheral: string, values: Map<string, number>) {
  useFirmwareStore.getState().setCustomSvd(prev => !prev ? prev : ({
    ...prev,
    peripherals: prev.peripherals.map(p => p.name !== peripheral ? p : ({
      ...p,
      registers: p.registers.map(r => {
        const value = values.get(r.name);
        if (value === undefined) return r;
        return {
          ...r, value, prevValue: r.value,
          fields: r.fields?.map(f => ({ ...f, value: extractFieldValue(value, f.bits) })),
        };
      }),
    })),
  }));
}

export function refreshPeripheralFromHardware(periphName: string, regName?: string): void {
  if (dispatchPopoutRpc({ op: 'refreshPeripheralFromHardware', periphName, regName })) return;
  const client = svdClient();
  const svd = useFirmwareStore.getState().customSvd;
  const periph = svd?.peripherals.find(p => p.name === periphName);
  if (!client || !periph) return;
  const registers = periph.registers.filter(r => (!regName || regName === r.name) && canReadSvdRegister(r));
  if (!registers.length) return;
  void client.readPeripheralRegisters(registers).then(vals => {
    if (svdClient() !== client || useFirmwareStore.getState().customSvd !== svd) return;
    applySvdValues(periphName, new Map(vals.map(v => [v.name, v.value >>> 0])));
    appendRttInfo(`ProbeX refreshed ${periphName} (${vals.length} regs)`);
  }).catch(err => useUiStore.getState().setErrorBanner(String(err)));
}

export function editPeripheralRegister(periphName: string, regName: string, newVal: number): void {
  if (dispatchPopoutRpc({ op: 'editPeripheralRegister', periphName, regName, newVal })) return;
  const client = svdClient();
  const svd = useFirmwareStore.getState().customSvd;
  const reg = svd?.peripherals.find(p => p.name === periphName)?.registers.find(r => r.name === regName);
  if (!client || !reg || !canWriteSvdRegister(reg) || ['uncertain', 'running'].includes(useDebugStore.getState().status)) return;
  void (async () => {
    if (!(await client.pollTargetHalted()).halted) throw Error('请先暂停目标');
    if (svdClient() !== client || useFirmwareStore.getState().customSvd !== svd) return;
    await client.writePeripheralRegister(reg.address, u32ToLeBytes(newVal >>> 0));
    const value = canReadSvdRegister(reg)
      ? (await client.readPeripheralRegisters([reg]))[0]?.value : newVal >>> 0;
    if (value === undefined) throw Error("Missing peripheral register readback");
    if (svdClient() !== client || useFirmwareStore.getState().customSvd !== svd) return;
    applySvdValues(periphName, new Map([[regName, value]]));
  })().catch(err => useUiStore.getState().setErrorBanner(String(err)));
}

function unavailableLocal(frame: StackFrame | undefined, name: string): HoverValue | undefined {
  const local = frame?.unavailableLocals?.find(v => v.name === name);
  if (!local) return;
  const message = workspaceNotice(useI18nStore.getState().locale,
    unavailableMessage[local.reason]);
  return { ok: false, unavailable: true, typeName: local.typeName, value: NaN, isFloat: false,
    formatted: message, error: message, hex: '', watchType: 'u32' };
}

export async function evaluateExpression(expr: string): Promise<EvalResult> {
  const { elf, offlineCrashDump } = useFirmwareStore.getState();
  const { status, snapshot, hardwareMemorySlice, selectedFrame, hardwareCallStack } = useDebugStore.getState();
  if (!offlineCrashDump && status === 'halted') {
    const frame = selectedFrame ?? hardwareCallStack?.[0];
    const local = unavailableLocal(frame, expr.trim()) ?? (frame && localHover(frame, expr.trim()));
    if (local) return local;
  }
  const displayedRegisters = offlineCrashDump
    ? offlineCrashDump.bundle.registers
    : status === 'uncertain' || status === 'running'
    ? []
    : snapshot.registers;
  const displayedMemoryRegions = offlineCrashDump
    ? offlineCrashDump.memoryRegions
    : hardwareMemorySlice
    ? [hardwareMemorySlice, ...snapshot.memoryRegions]
    : snapshot.memoryRegions;

  const c = telemetryBus.probexClient;
  if (c?.nativeSession && elf.nativeImageId && !offlineCrashDump) {
    try {
      const value = await c.evaluate(elf.nativeImageId, snapshot.pc, expr);
      const now = useDebugStore.getState();
      if (now.snapshot.cycle !== snapshot.cycle || now.status !== status || c !== telemetryBus.probexClient ||
          elf !== useFirmwareStore.getState().elf) throw Error('调试现场已改变');
      return value;
    } catch (e) {
      return { ok: false, error: String(e), value: NaN, isFloat: false, formatted: '—', hex: '', watchType: 'u32' };
    }
  }
  if (elf.wasmImageId && !offlineCrashDump && status === 'halted' && elf.header.architecture !== 'ARM_CORTEX_M') {
    const registers = new Map(displayedRegisters.map(r => [r.name, r.value >>> 0]));
    const regs = Array.from({length: 32}, (_, i) => registers.get('x' + i));
    if (regs.every(v => v !== undefined)) {
      const result = await webDebug<EvalResult | null>(elf.wasmImageId, 'evaluate', {
        expr, regs: [...regs, snapshot.pc],
        memory: displayedMemoryRegions.map(r => [r.baseAddr, Array.from(r.data)]),
      }).catch(() => null);
      if (result && useDebugStore.getState().snapshot === snapshot && useDebugStore.getState().status === status &&
          elf === useFirmwareStore.getState().elf) return result;
    }
  }
  return evaluateCExpression(expr, {
    elf,
    registers: displayedRegisters,
    memoryRegions: displayedMemoryRegions,
    readByte: offlineCrashDump ? undefined : (a) => telemetryBus.snapshotCache.readByte(a),
  });
}

export async function evaluateHoverToken(token: string): Promise<HoverValue | null> {
  const { elf, offlineCrashDump } = useFirmwareStore.getState();
  if (offlineCrashDump) {
    const result = await evaluateExpression(token);
    return result.ok ? result : null;
  }
  const { snapshot, hardwareCallStack, selectedFrame, status } = useDebugStore.getState();
  if (status !== 'halted' || telemetryBus.executingStep || telemetryBus.controlPending) return null;
  const frame = selectedFrame ?? hardwareCallStack?.[0];
  const root = token.split(/\.|->|\[/, 1)[0]!;
  const missing = unavailableLocal(frame, root);
  if (missing) return missing;
  const vars = elf.dwarfVariables ?? [];
  if (frame && (frame.locals?.some(v => v.name === root) ||
      vars.some(v => v.scope === 'local' && v.subprogramName === frame.functionName && v.name === root))) {
    return localHover(frame, token);
  }
  const globals = vars.filter(v => v.scope === 'global' && v.name === root && v.address !== undefined);
  const decl = globals[0]!;
  if (globals.some(v => v.address !== decl.address)) return null;
  const chip = useSessionStore.getState().selectedChipId;
  const resolved = watchPath(elf, token);
  const canPin = (address: number, type: WatchValueType) => ramRange(chip,address,widthOf(type)) &&
    !snapshot.watchVariables.some(w => w.address === address && w.name === token);
  const aggregate = decl && (decl.array || elf.dwarfTypes?.[decl.typeName]?.fields?.length);
  if (decl && aggregate && root === token) {
    return { ok:true, value:decl.address!, isFloat:false, typeName:decl.typeName, address:decl.address,
      formatted:decl.byteSize + ' 字节', hex:'', watchType:'u32', origin:'全局变量',
      pin:canPin(decl.address!,'u32') ? {name:root,address:decl.address!,type:'u32'} : undefined };
  }
  const direct = resolved && snapshot.watchVariables.find(w => w.name === token && w.address === resolved.address);
  const parent = decl && snapshot.watchVariables.find(w => w.name === root && w.address === decl.address);
  const cached = (direct && watchedHover(direct,'')) ||
    (parent && token.startsWith(root + '.') && watchedHover(parent,token.slice(root.length+1)));
  if (cached) return {...cached, pin:resolved && canPin(resolved.address,resolved.type) ? resolved : undefined};
  if (selectedFrame || (!decl && token !== root) || (token.includes('[') && !resolved)) return null;
  if (!decl && elf.nativeImageId && !snapshot.registers.some(r => r.name === token || r.alias === token)) return null;
  const result = await evaluateExpression(token);
  if (!result.ok || result.typeName === 'code') return null;
  const {address, watchType} = result;
  const size = result.byteSize ?? (token === root ? decl?.byteSize : undefined);
  const type = resolved?.type ?? sizedType(watchType,size);
  if (!type || (resolved && resolved.address !== address)) return null;
  const pin = address !== undefined && size && canPin(address,type) ? {name:token,address,type} : undefined;
  return { ...result, origin:decl ? '全局变量' : undefined, pin };
}

/** Resolves the channel in the window that owns the active ELF and sampler. */
export function addScopeChannel(input: string, type: WatchValueType): string | null {
  if (typeof input !== 'string' || !scopeChannelTypes.some(candidate => candidate === type))
    return '请填写有效变量名或与采样类型对齐的地址';
  const { selectedChipId, activeCoreIndex, probexSession } = useSessionStore.getState();
  if (probexSession?.streaming || telemetryBus.probexClient?.getActiveStreamTag() != null)
    return '请先停止采集再添加通道';
  const { elf } = useFirmwareStore.getState();
  const name = input.trim();
  const sym = elf.symbols.find(s => s.name === name);
  const address = sym?.value ?? elf.dwarfVariables?.find(v => v.name === name && !v.array)?.address ??
    (/^(0x)?[0-9a-f]{1,8}$/i.test(name) ? parseInt(name, 16) : NaN);
  const typeName = elf.dwarfVariables?.find(v => v.name === name && v.address === address)?.typeName;
  const rejection = scopeChannelRejection(selectedChipId, elf, activeCoreIndex, name, address, type, typeName);
  if (rejection) return rejection;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.addWatchVariable(name, address, type));
  // The scope panel displays the new limit beside the rate selector.
  reportScopeWarning(null);
  return null;
}

export function addWatchSymbol(sym: ElfSymbol): void {
  if (dispatchPopoutRpc({op: 'addWatchSymbol', index: sym.index, name: sym.name, address: sym.value})) return;
  const decl = useFirmwareStore.getState().elf.dwarfVariables?.find(v => v.name === sym.name && v.address === sym.value);
  const type: WatchValueType = watchPath(useFirmwareStore.getState().elf,sym.name)?.type ?? (decl?.typeName.includes('*') ? 'hex32' :
    decl?.typeName === 'float' ? 'f32' : /^(int32_t|int|long int)$/.test(decl?.typeName ?? '') ? 'i32' : 'u32');
  const next = telemetryBus.snapshotCache.addWatchVariable(sym.name, sym.value >>> 0, type);
  useDebugStore.getState().setSnapshot(next);
  checkWatchRate();
  useUiStore.getState().setBottomTab('watch');
}

export function addEvaluatedWatch(name: string, addr: number, type: WatchValueType, initial?: number): void {
  const resolved = watchPath(useFirmwareStore.getState().elf,name);
  if (resolved?.address === addr) type = resolved.type;
  const next = telemetryBus.snapshotCache.addWatchVariable(name, addr >>> 0, type, initial);
  useUiStore.setState({ showLocals: false });
  useDebugStore.getState().setSnapshot(next);
  checkWatchRate();
  useUiStore.getState().setBottomTab('watch');
}

export function selectStackFrame(frame: import('../types/debugger').StackFrame) {
  const state = useDebugStore.getState();
  if (!state.hardwareCallStack?.includes(frame)) {
    if (!state.hardwareCallStack) jumpToAddress(frame.address);
    return;
  }
  const {level, sp, address} = frame;
  if (dispatchPopoutRpc({op: 'selectFrame', cycle: state.snapshot.cycle, frame: {level, sp, address}})) return;
  useDebugStore.setState({ selectedFrame: frame.level ? frame : null, focusAddress: frame.address, followPc: true });
  dockController.openOrFocusPanel('code-disasm');
}

export function toggleLiveRunningWatch() {
  if (dispatchPopoutRpc({op: 'toggleLiveRunningWatch'})) return;
  useDebugStore.getState().toggleLiveRunningWatch();
  checkWatchRate();
}

export function toggleHaltOnly(id: string) {
  if (dispatchPopoutRpc({op: 'toggleHaltOnly', id})) return;
  const client = telemetryBus.probexClient;
  if (!client || useFirmwareStore.getState().offlineCrashDump) return;
  if (client.getSession()?.streaming || telemetryBus.backgroundPaused) {
    useUiStore.getState().setErrorBanner('请在采集或调试操作结束后切换读取方式');
    return;
  }
  const dbg = useDebugStore.getState();
  dbg.setSnapshot(telemetryBus.snapshotCache.toggleHaltOnly(id, dbg.status !== 'halted'));
  checkWatchRate();
}

export function toggleWatchPlot(id: string): void {
  if (dispatchPopoutRpc({ op: 'toggleWatchPlot', id })) return;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.toggleWatchPlot(id));
  checkWatchRate();
}

export function changeWatchType(id: string, type: WatchValueType, layout?: string): void {
  if (dispatchPopoutRpc({op: 'changeWatchType', id, type, layout})) return;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.changeWatchType(id, type, layout));
  checkWatchRate();
}

export function editWatchField(id: string, field: import('../types/debugger').WatchChildField, text: string) {
  const bytes = encodeField(text, field.kind, field.byteSize);
  const client = telemetryBus.probexClient, epoch = telemetryBus.controlEpoch;
  const chip = useSessionStore.getState().selectedChipId;
  const valid = () => {
    const { snapshot, status, selectedFrame } = useDebugStore.getState();
    const watch = snapshot.watchVariables.find(w => w.id === id);
    return !!client && client === telemetryBus.probexClient && client.isConnected() && !client.getSession()?.streaming &&
      status === 'halted' && !selectedFrame && !useFirmwareStore.getState().offlineCrashDump &&
      !useSessionStore.getState().isFlashing && chip === useSessionStore.getState().selectedChipId &&
      !telemetryBus.executingStep && !telemetryBus.controlPending && epoch === telemetryBus.controlEpoch &&
      !!watch?.children?.includes(field) && watch.address + field.offset === field.address;
  };
  if (bytes && valid() && ramRange(chip, field.address, bytes.length))
    void writeBytes(field.address, bytes, valid);
}

export function editWatchValue(id: string, val: number): void {
  const target = useDebugStore.getState().snapshot.watchVariables.find((w) => w.id === id);
  if (!target || !ramRange(useSessionStore.getState().selectedChipId,target.address,widthOf(target.type))) return;
  const epoch = telemetryBus.controlEpoch;
  const valid = () => {
    const state = useDebugStore.getState();
    return state.status === 'halted' && !state.selectedFrame && state.snapshot.watchVariables.includes(target)
      && epoch === telemetryBus.controlEpoch && !telemetryBus.controlPending && !telemetryBus.executingStep
      && !useSessionStore.getState().isFlashing && !telemetryBus.probexClient?.getSession()?.streaming;
  };
  if (valid()) void writeBytes(target.address, encodeWatchValueBytes(target.type, val),valid);
}

export function removeWatch(id: string): void {
  if (dispatchPopoutRpc({op: 'removeWatch', id})) return;
  useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.removeWatchVariable(id));
  checkWatchRate();
}

export function editLocalVariable(lv: LiveLocalVariable, text: string): void {
  const bytes = localBytes(lv, text);
  const frame = useDebugStore.getState().hardwareCallStack?.[0];
  const epoch = telemetryBus.controlEpoch;
  const valid = () => {
    const state = useDebugStore.getState();
    return state.status === 'halted' && !state.selectedFrame && state.hardwareCallStack?.[0] === frame &&
      !telemetryBus.executingStep && !telemetryBus.controlPending && epoch === telemetryBus.controlEpoch &&
      !useSessionStore.getState().isFlashing && !useFirmwareStore.getState().offlineCrashDump;
  };
  if (!bytes || !valid()) return;
  if (lv.address !== undefined) {
    if (ramRange(useSessionStore.getState().selectedChipId, lv.address, bytes.length))
      void writeBytes(lv.address, bytes, valid);
  } else {
    const view = new DataView(bytes.buffer);
    const signed = lv.watchType === 'i32';
    const value = bytes.length === 1 && signed ? view.getInt8(0) :
      bytes.length === 2 && signed ? view.getInt16(0, true) : view.getUint32(0, true);
    void writeRegister(lv.locationLabel.trim(), value >>> 0, valid);
  }
}

export function clearSamples(): void {
  if (dispatchPopoutRpc({ op: 'clearSamples' })) return;
  telemetryBus.waveformRing.clear();
  useDebugStore.getState().setSamples([]);
}

export function clearFault(): void {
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

export function jumpToAddress(addr: number, isData = false): void {
  if (dispatchPopoutRpc({ op: 'jumpToAddress', addr, isData })) return;
  const dbg = useDebugStore.getState();
  const ui = useUiStore.getState();
  if (isData) {
    requestHardwareMemoryPage(addr >>> 0, false);
    ui.setBottomTab('memory');
    ui.setActiveView('workbench');
  } else {
    dbg.setFocusAddress(addr >>> 0);
    ui.setActiveView('workbench');
  }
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
