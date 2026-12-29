// SPDX-License-Identifier: BSD-3-Clause
import { finishFlashRun, flashBusy, hasFlashRun } from './flashPointController';
import { readArmFaultFrame } from '../engine/armFaultFrame';
import { asyncCallback } from '../engine/asyncCallback';
import { matchesPoint } from '../engine/sourceBreakpoints';
import { stopLabel } from '../engine/codeNavigation';
import { compileNativeRule } from '../engine/nativeBreakpoint';
import { evaluateBreakpointHit } from '../engine/breakpointEngine';
import { decodeArmFault, decodeRiscvFault } from '../engine/faultEngine';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { submitSession, appendRttInfo, clearTemporaryBreakpoints, haltTarget, resumeHardware, syncHardwareSnapshotOnHalt } from './debugExecutionController';

// The main session owns this subscription. React mounting, layout and frame
// scheduling do not start, stop or restart hardware commands.
export function startStopMonitor() {
  let release: (() => void) | undefined;
  const refresh = () => {
    release?.();
    release = observeSession();
  };
  const off = [
    useDebugStore.subscribe((s, prev) => {
      const client = telemetryBus.probexClient;
      if (useFirmwareStore.getState().offlineCrashDump || !client?.nativeSession || !client.isConnected() || flashBusy(client)) return;
      const next = s.snapshot.watchVariables, old = prev.snapshot.watchVariables;
      const pointsChanged = s.breakpoints !== prev.breakpoints || s.watchpoints !== prev.watchpoints;
      if (!pointsChanged && s.liveRunningWatch === prev.liveRunningWatch && (next === old || (next.length === old.length && next.every((w, i) =>
        w.id === old[i]!.id && w.address === old[i]!.address && w.type === old[i]!.type && w.typeName === old[i]!.typeName && w.haltOnly === old[i]!.haltOnly)))) return;
      void submitSession(client).catch(error => {
        if (client !== telemetryBus.probexClient) return;
        useUiStore.getState().setErrorBanner(String(error));
        // A failed hardware edit cannot leave an optimistic enabled comparator on screen.
        const current = useDebugStore.getState();
        if (pointsChanged && current.breakpoints === s.breakpoints && current.watchpoints === s.watchpoints)
          useDebugStore.setState({ breakpoints: prev.breakpoints, watchpoints: prev.watchpoints });
      });
    }),
    useDebugStore.subscribe((s,p) => { if (s.status !== p.status) refresh(); }),
    useFirmwareStore.subscribe((s,p) => { if (s.elf !== p.elf || s.offlineCrashDump !== p.offlineCrashDump) refresh(); }),
    useSessionStore.subscribe((s,p) => {
      if (s.isFlashing !== p.isFlashing || s.selectedChipId !== p.selectedChipId ||
          s.probexSession?.activeTransport !== p.probexSession?.activeTransport ||
          s.gdbServerStatus.clientConnected !== p.gdbServerStatus.clientConnected ||
          s.gdbServerStatus.running !== p.gdbServerStatus.running) refresh();
    }),
  ];
  refresh();
  return () => { off.forEach(fn => fn()); release?.(); };
}

function observeSession() {
  const { status } = useDebugStore.getState();
  const { elf, offlineCrashDump } = useFirmwareStore.getState();
  if (offlineCrashDump) return;
  const { isFlashing, gdbServerStatus: { running: gdbServerRunning } } = useSessionStore.getState();
  if ((status !== 'running' && status !== 'halted') || isFlashing || useSessionStore.getState().gdbServerStatus.clientConnected) return;
  const client = telemetryBus.probexClient;
  const sess = client?.getSession();
  const hwAttached = Boolean(
    client && client.isConnected() && sess?.activeTransport && sess.link !== 'virtual-v2'
  );
  if (!hwAttached || !client) return;

  let cancelled = false;
  let pollTimer: number | undefined;
  const lost = (error: unknown) => {
    if (cancelled || client !== telemetryBus.probexClient || !client.isConnected() ||
        client.getSession()?.activeTransport !== sess?.activeTransport || useSessionStore.getState().isFlashing ||
        telemetryBus.backgroundPaused || telemetryBus.switchingCore || hasFlashRun(client)) return;
    cancelled = true;
    useUiStore.getState().setConfirmDownload(null);
    useDebugStore.setState({status: 'uncertain', disconnectedSnapshot: useDebugStore.getState().snapshot});
    client.markTargetLost();
    useUiStore.getState().setErrorBanner(String(error));
  };
  if (status === 'halted') {
    if (gdbServerRunning) return;
    const check = async () => {
      const epoch = telemetryBus.controlEpoch;
      // A step keeps the UI halted while beforeGo/afterHalt own the wire.
      // Check again after USB completion: an earlier poll must not start an
      // afterHalt script for a stop that the foreground has already consumed.
      const current = () => !cancelled && epoch === telemetryBus.controlEpoch &&
        !telemetryBus.backgroundPaused && !telemetryBus.switchingCore &&
        !client.getSession()?.streaming && !hasFlashRun(client) && !flashBusy(client);
      if (current()) {
        try {
          const stop = await client.pollTargetHalted(1, current, 'haltedMonitor');
          if (current() && !stop.halted)
            useDebugStore.getState().setStatus('running');
        } catch (error) {
          if (epoch === telemetryBus.controlEpoch) lost(error);
        }
      }
      if (!cancelled) pollTimer = window.setTimeout(asyncCallback(check), 2000);
    };
    pollTimer = window.setTimeout(asyncCallback(check), 2000);
    return () => { cancelled = true; globalThis.clearTimeout(pollTimer); };
  }
  const poll = async () => {
    let evaluating = false;
    let polling = true;
    try {
      if (cancelled || flashBusy(client) || telemetryBus.switchingCore || client.getSession()?.streaming || !client.isConnected()) return;
      const epoch = telemetryBus.controlEpoch;
      const current = () => !cancelled && client === telemetryBus.probexClient &&
        telemetryBus.controlEpoch === epoch && useDebugStore.getState().status === 'running' &&
        !useSessionStore.getState().isFlashing && useFirmwareStore.getState().elf === elf;
      const original = useDebugStore.getState().breakpoints;
      const native = !hasFlashRun(client) && !gdbServerRunning && client.supportsCapture('monitor');
      const pending = client.takeStop();
      const plan = !pending && native && !client.nativeSession && original.length
        ? client.monitorPlan(original.flatMap(bp => compileNativeRule(bp) ?? [])) : undefined;
      evaluating = hasFlashRun(client) || !!plan || !!pending || !!client.nativeSession;
      const capture = pending ? await pending : native
        ? await client.tryObCapture('monitor', undefined, plan) : undefined;
      evaluating = hasFlashRun(client);
      if (client !== telemetryBus.probexClient) return;
      if (capture?.session) {
        for (const message of capture.messages ?? []) appendRttInfo(message, 'INFO');
        if (capture.session.generation === client.nativeSession?.generation) {
          const counts = new Map(capture.session.hits);
          const bps = useDebugStore.getState().breakpoints;
          if (bps.some(b => counts.has(b.id) && counts.get(b.id) !== b.hitCount))
            useDebugStore.getState().setBreakpoints(bps.map(b => ({ ...b, hitCount: counts.get(b.id) ?? b.hitCount })));
        }
        if (!capture.registers.length) return;
      } else if (capture?.skipped.length) {
        useDebugStore.getState().setBreakpoints(prev => prev.map(bp => {
          if (!original.some(old => old.id === bp.id && old.hitCount === bp.hitCount)) return bp;
          const delta = capture.skipped.filter(pc => matchesPoint(bp, pc)).length;
          return delta ? { ...bp, hitCount: bp.hitCount + delta } : bp;
        }));
        if (!capture.registers.length) return;
      }
      if (capture === null) return; // cancelled by a foreground command
      const st = capture
        ? { halted: true, pc: capture.registers[32], cause: (capture.registers[41]! >>> 6) & 7, dfsr: undefined }
        : await client.pollTargetHalted();
      polling = false;
      if (!current()) return;
      if (st.halted) {
        let stop;
        if (hasFlashRun(client)) {
          try { stop = await finishFlashRun(client, false, true); }
          catch (error) {
            if (current()) {
              useDebugStore.getState().setStatus('uncertain');
              useUiStore.getState().setErrorBanner(String(error));
            }
            return;
          }
        }
        if (!current()) return;
        if (stop) { st.pc = stop.pc; st.cause = stop.cause; }
        const before = useDebugStore.getState().snapshot;
        if (!await syncHardwareSnapshotOnHalt(client, st.pc, capture)) return;
        if (!current()) return;
        const lastSnap = useDebugStore.getState().snapshot;
        if (lastSnap === before || (st.pc !== undefined && lastSnap.pc !== st.pc)) {
          useDebugStore.getState().setStatus('halted');
          useUiStore.getState().setErrorBanner('停机快照未更新或 PC 不一致，已停止自动继续');
          return;
        }
        const haltedPc = (st.pc ?? lastSnap.pc) >>> 0;

        const regs: Record<string, number> = {};
        for (const r of lastSnap.registers) {
          regs[r.name] = r.value >>> 0;
        }

        const matchedBp = useDebugStore
          .getState()
          .breakpoints.find(
            (b) => b.enabled && matchesPoint(b, (haltedPc & ~1) >>> 0)
          );
        if (!capture?.session && matchedBp && (stop?.software || st.cause === undefined || st.cause === 2)) {
          const decision = capture?.accepted && original.includes(matchedBp)
            ? { shouldHalt: true, nextHitCount: matchedBp.hitCount + 1 }
            : evaluateBreakpointHit(matchedBp, {
                elf,
                registers: lastSnap.registers,
                memoryRegions: lastSnap.memoryRegions,
                readByte: (a) => telemetryBus.snapshotCache.readByte(a),
              });
          useDebugStore
            .getState()
            .setBreakpoints((prev) =>
              prev.map((bp) =>
                bp.id === matchedBp.id ? { ...bp, hitCount: decision.nextHitCount } : bp
              )
            );
          if (decision.logLine) appendRttInfo(decision.logLine, 'INFO');
          if (decision.conditionError) {
            appendRttInfo(`断点条件求值错误: ${decision.conditionError}`, 'WARN');
          }
          if (!decision.shouldHalt) {
            const rules = useDebugStore.getState().breakpoints;
            const valid = () => current() && rules === useDebugStore.getState().breakpoints;
            evaluating = true;
            await resumeHardware(client, valid);
            return;
          }
        }

        useDebugStore.setState({
          focusAddress: haltedPc, followPc: true, selectedFrame: null,
          stopLabel: stop?.software ? (st.dfsr === undefined ? 'Flash SW · EBREAK' : 'Flash SW · BKPT') : capture ? useDebugStore.getState().stopLabel : stopLabel(st.cause, !!matchedBp),
        });
        clearTemporaryBreakpoints();

        // A confirmed execute trigger is not an exception. mcause can still
        // contain an unrelated, already handled exception from much earlier.
        if (stop?.software || capture?.stop_notice || ((matchedBp || capture?.session) && st.cause === 2)) {
          useDebugStore.getState().setStatus('halted');
          return;
        }
        try {
          const faultRegs = await client.readFaultRegisters();
          if (faultRegs.arch === 'ARM_CORTEX_M') {
            if ((faultRegs.cfsr | faultRegs.hfsr | (faultRegs.sfsr ?? 0)) !== 0) {
              if (!current()) return;
              const frame = await readArmFaultFrame(client, regs, faultRegs);
              if (!current()) return;
              const report = decodeArmFault({ ...faultRegs, ...frame }, {
                elf, rtos: lastSnap.rtos, capturedAtMs: Date.now(),
              });
              useDebugStore.getState().setHardwareFaultReport(report);
              useDebugStore.getState().setStatus('fault');
              return;
            }
          } else if (faultRegs.arch === 'RISCV_RV32') {
            const isSyncException =
              faultRegs.mcause !== 0 && ((faultRegs.mcause >>> 31) & 1) === 0;
            if (isSyncException) {
              const report = decodeRiscvFault(
                {
                  mcause: faultRegs.mcause,
                  mepc: faultRegs.mepc || st.pc || lastSnap.pc,
                  mtval: faultRegs.mtval,
                  mstatus: faultRegs.mstatus,
                  mtvec: faultRegs.mtvec,
                  mie: faultRegs.mie,
                  mip: faultRegs.mip,
                  savedContext: {
                    ra: regs.x1 ?? 0,
                    sp: regs.x2 ?? 0,
                    a0: regs.x10 ?? 0,
                    a1: regs.x11 ?? 0,
                    t0: regs.x5 ?? 0,
                    s0: regs.x8 ?? 0,
                  },
                },
                { elf, rtos: lastSnap.rtos, capturedAtMs: Date.now() }
              );
              useDebugStore.getState().setHardwareFaultReport(report);
              useDebugStore.getState().setStatus('fault');
              return;
            }
          }
        } catch {
          // Ignore optional fault register read failure on simple breakpoint halt
        }
        useDebugStore.getState().setStatus('halted');
      }
    } catch (err) {
      if (!evaluating && polling) lost(err);
      // A conditional monitor can already have stepped past a trigger. Never
      // resubmit that transaction on an ambiguous transport failure.
      if (evaluating && !cancelled && client === telemetryBus.probexClient) {
        cancelled = true;
        useUiStore.getState().setErrorBanner(String(err));
        haltTarget();
      }
    } finally {
      if (!cancelled && useDebugStore.getState().status === 'running')
        pollTimer = window.setTimeout(asyncCallback(poll), 24);
    }
  };
  void poll();
  const unsubscribe = useDebugStore.subscribe((next, prev) => {
    if (next.breakpoints !== prev.breakpoints) client.cancelMonitor();
  });
  return () => {
    unsubscribe();
    cancelled = true;
    globalThis.clearTimeout(pollTimer);
    client.cancelMonitor();
  };
}
