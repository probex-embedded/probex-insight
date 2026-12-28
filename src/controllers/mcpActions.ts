// SPDX-License-Identifier: BSD-3-Clause
import { stackUsage, compareEvidence } from './mcpStudy';
import { approvedImages, fingerprint, restoreRam } from './mcpRam';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { clearQueryPreview, queryStop } from './mcpQueryController';
import { clearTraces, performTrace } from './mcpTraceController';
import { inspectStop } from '../engine/stopDiagnostics';
import { sourcePlan } from '../engine/nativeDebug';
import { goalAddresses, localSample, selectGoalMethod } from '../engine/mcpGoal';
import { regionsFor } from '../engine/targetRegions';
import { targetProfile } from '../engine/targetProfile';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';
import { dockController } from '../workbench/dockController';
import type { PanelId } from '../workbench/panelRegistry';
import type { ObStepCapture } from '../engine/probexClient';
import {
  clearTemporaryBreakpoints,
  controlStep,
  hardwareGoalAvailable,
  prepareHardwareGoal,
  inspectStoppedTasks,
  isHardwareProbeAttached,
  restoreHardwareDebugResources,
  resumeHardware,
  runHardwareGoal,
  syncHardwareSnapshotOnHalt,
} from './debugExecutionController';
import { Command, useMcp, text, hex } from './mcpState';

async function session(allowFault = false) {
  const client = telemetryBus.probexClient;
  const native = client?.getLinkKind() === 'tauri-usb' ? await client.engineState() : undefined;
  const s = useSessionStore.getState();
  const fw = useFirmwareStore.getState();
  const dbg = useDebugStore.getState();
  const attached = client === telemetryBus.probexClient && isHardwareProbeAttached();
  const stopped =
    attached &&
    native?.target === 'halted' &&
    (dbg.status === 'halted' || (allowFault && dbg.status === 'fault')) &&
    !native.programming &&
    !native.temporary &&
    !native.gdb &&
    !s.isFlashing &&
    !s.gdbServerStatus.running &&
    !telemetryBus.backgroundPaused &&
    !telemetryBus.switchingCore &&
    !fw.isParsingElf &&
    !fw.offlineCrashDump &&
    !dbg.disconnectedSnapshot &&
    dbg.snapshot.registers.length > 0;
  return {
    target: s.selectedChipId,
    hart: native?.hart,
    elf: fw.elf.fileSize ? fw.elf.fileName : null,
    attached,
    status: attached ? (native?.target ?? 'uncertain') : 'disconnected',
    stopId: stopped
      ? [native.sessionId, native.hart, native.revision, fw.elf.nativeImageId ?? 0, dbg.snapshot.cycle].join(
          '/',
        )
      : null,
    pc: stopped ? hex(dbg.snapshot.pc) : null,
  };
}

function reveal(panel: PanelId) {
  if (panel === 'inspector') useUiStore.setState({ inspectorTab: 'registers' });
  if (panel === 'explorer') useUiStore.setState({ explorerTab: 'callstack' });
  dockController.openOrFocusPanel(panel);
}

export async function performMcp(command: Command, enabled: () => boolean) {
  const { name, args } = command;
  if (!enabled()) throw Error(text('服务已关闭', 'Service stopped'));
  if (name === 'insight_report' && args.finding) return { summary: args.finding };
  if (name === 'insight_show' && args.panel) {
    reveal(args.panel);
    return { summary: text('已定位面板', 'Panel focused'), panel: args.panel };
  }
  const fw = useFirmwareStore.getState();
  if (name === 'insight_symbol') {
    const matches = fw.elf.symbols.filter(
      (s) => s.name === args.symbol && s.type === 'FUNC' && s.sectionIndex,
    );
    if (fw.isParsingElf || fw.importFailed || matches.length !== 1)
      throw Error(text('当前 ELF 中找不到唯一函数', 'No unique function in the current ELF'));
    const rawAddress = matches[0]!.value;
    const address = fw.elf.header.architecture === 'ARM_CORTEX_M' ? rawAddress & ~1 : rawAddress;
    useDebugStore.getState().setFocusAddress(address);
    reveal('code-disasm');
    return { summary: args.symbol + ' @ ' + hex(address), address };
  }
  // Resolve argument setup and the first call using the same Rust plan as sourceInto.
  // Read the authoritative stop after this asynchronous lookup, before dispatch.
  const planPc = useDebugStore.getState().snapshot.pc;
  const effectiveStrategy =
    name === 'insight_until'
      ? (args.strategy ?? (useMcp.getState().hardware ? 'auto' : 'step'))
      : undefined;
  const hardwareRequest =
    name === 'insight_monitor' || name === 'insight_health_monitor' ||
    name === 'insight_watchpoint' || name === 'insight_run_until' ||
    effectiveStrategy === 'auto' || effectiveStrategy === 'hardware';
  let preparedStop: string | undefined;
  if (hardwareRequest && !telemetryBus.probexClient?.nativeSession) {
    const stop = await session(false);
    const permissions = useMcp.getState();
    if (enabled() && stop.hart === 0 && fw.elf === useFirmwareStore.getState().elf && stop.stopId && (args.stopId === undefined || args.stopId === stop.stopId) &&
        permissions.hardware && (command.lan ? permissions.lanControl : permissions.control)) {
      const client = telemetryBus.probexClient;
      preparedStop = stop.stopId;
      await prepareHardwareGoal(Number(stop.stopId.split('/')[2]));
      if (!enabled() || client !== telemetryBus.probexClient ||
          fw.elf !== useFirmwareStore.getState().elf)
        throw Error('Debug session changed during hardware setup');
    }
  }
  const plan =
    name === 'insight_until' &&
    effectiveStrategy === 'auto' &&
    args.kind === 'function' &&
    command.index === 1 &&
    fw.elf.nativeImageId &&
    hardwareGoalAvailable()
      ? await sourcePlan(fw.elf.nativeImageId, planPc)
      : undefined;
  const inspection =
    name === 'insight_stack_usage' ||
    name === 'insight_batch' ||
    name === 'insight_rtos' ||
    name === 'insight_fault' ||
    name === 'insight_diagnose';
  const query = name === 'insight_source' || name === 'insight_evaluate' || name === 'insight_inspect';
  const staticQuery =
    name === 'insight_source' || (name === 'insight_inspect' && args.format !== 'memory');
  const restore = name === 'insight_restart' || name === 'insight_download';
  const info = name === 'insight_session' || name === 'insight_capabilities';
  const before = await session(info || restore || query || inspection || name === 'insight_compare' || name === 'insight_control');
  if (!enabled()) throw Error(text('服务已关闭', 'Service stopped'));
  if (preparedStop && before.stopId !== preparedStop) throw Error('Stop changed during hardware setup');
  const auth = useMcp.getState();
  const canControl = command.lan ? auth.lanControl : auth.control;
  const ramAllowed = !!(auth.control && auth.ram && !command.lan);
  const cortexRamLoadOnly = !!targetProfile(before.target).cortexEngine;
  if (info) {
    const client = telemetryBus.probexClient;
    const link = client?.getSession?.();
    const transport = link?.activeTransport;
    return {
      ...before,
      image: fingerprint(fw.elf),
      sourceFiles: fw.localSourceFiles.length,
      device: link?.deviceLabel,
      firmware: link?.firmware,
      transport: transport?.name,
      clockHz: transport?.clockHz,
      capabilities: deviceCapabilities(before.target, link ?? null, before.hart),
      features: client?.features,
      approvedImages: ramAllowed ? approvedImages(before.target) : [],
      permissions: {
        ram: ramAllowed,
        ramRestart: ramAllowed && !cortexRamLoadOnly,
        step: canControl,
        control: canControl,
        hardware: auth.hardware && canControl,
      },
      summary: [before.target, before.status, before.pc].filter(Boolean).join(' · '),
    };
  }
  if (name === 'insight_control') {
    if (!canControl) throw Error(text('当前为只读模式，请在 MCP 设置中切换为完整调试', 'Control disabled in read-only mode'));
    const client = telemetryBus.probexClient;
    const transport = client?.getSession()?.activeTransport;
    if (!client || !transport || !isHardwareProbeAttached())
      throw Error(text('请先连接并附着实体 ProbeX', 'An attached ProbeX probe is required'));
    const action = args.action;
    if (!action || !['halt', 'resume', 'reset'].includes(action)) throw Error('Invalid control action');
    const sessStore = useSessionStore.getState();
    if (sessStore.isFlashing || fw.offlineCrashDump)
      throw Error(text('当前会话正忙，无法执行运行控制', 'Target busy'));
    const dbg = useDebugStore.getState();
    const epoch = ++telemetryBus.controlEpoch;
    telemetryBus.controlPending++;
    const current = () => client === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch;
    try {
      if (client.getSession()?.streaming) await client.stopPeriodicSampling();
      if (action === 'halt') {
        const capture = !sessStore.gdbServerStatus.running ? await client.tryObCapture('halt') : undefined;
        const res = capture ? { pc: capture.registers[32] } : await client.halt(false);
        if (current()) {
          dbg.setStatus('halted');
          clearTemporaryBreakpoints();
          if (!await syncHardwareSnapshotOnHalt(client, res.pc, capture ?? undefined))
            throw Error(text('停机现场同步失败', 'Halted snapshot unavailable'));
          reveal('code-disasm');
        }
      } else if (action === 'resume') {
        await resumeHardware(client, current);
        if (current()) dbg.setStatus('running');
      } else {
        const capture = !sessStore.gdbServerStatus.running ? await client.tryObCapture('reset') : undefined;
        const arm = transport.arch === 'ARM_CORTEX_M';
        if (arm) await client.clearCortexDebugPoints();
        const res = capture ? { pc: capture.registers[32] } : await client.resetHalt();
        if (current()) {
          dbg.setStatus('halted');
          clearTemporaryBreakpoints();
          if (arm) await restoreHardwareDebugResources(client);
          if (!await syncHardwareSnapshotOnHalt(client, res.pc, capture ?? undefined, 'reset'))
            throw Error(text('复位后现场同步失败', 'Post-reset snapshot unavailable'));
          reveal('code-disasm');
        }
      }
    } finally {
      telemetryBus.controlPending--;
    }
    const after = await session(true);
    const label =
      action === 'halt'
        ? text('已暂停', 'Halted')
        : action === 'resume'
          ? text('已继续运行', 'Resumed')
          : text('已复位并暂停', 'Reset & halted');
    return {
      ...after,
      action,
      summary: [label, after.pc].filter(Boolean).join(' · '),
    };
  }
  if (staticQuery) return queryStop(name, args, before, session, enabled);
  if (!before.stopId)
    throw Error(text('需要已连接且暂停的空闲调试会话', 'An attached, idle, halted target is required'));
  const staleStop = args.stopId !== undefined && args.stopId !== before.stopId;
  if (restore) {
    if (!ramAllowed || staleStop)
      throw Error('Local RAM permission and current stop required');
    if (name === 'insight_restart' && cortexRamLoadOnly)
      throw Error('Cortex-M RAM restart is unavailable without a verified startup context; insight_download loads without running');
    const result = await restoreRam(
      before.target,
      before.stopId,
      name === 'insight_download' ? args.image : fingerprint(fw.elf),
      enabled,
      name === 'insight_restart',
    );
    clearTraces();
    clearQueryPreview();
    const after = await session(true);
    if (
      !after.stopId ||
      after.stopId === before.stopId ||
      after.hart !== before.hart ||
      after.target !== before.target
    )
      throw Error('Unconfirmed RAM stop');
    reveal('code-disasm');
    return {
      ...after,
      ...result,
      image: fingerprint(useFirmwareStore.getState().elf),
      summary: result.started === false
        ? text('RAM 已校验，仍暂停，未启动镜像', 'RAM verified; target still halted, image not started')
        : 'RAM ✓ · ' + after.elf + ' · ' + after.pc,
    };
  }
  if (name === 'insight_compare' && args.fromEvidence && args.toEvidence) {
    if (command.lan || staleStop || before.hart === undefined)
      throw Error('Local current stop required for historical evidence');
    return { ...before, ...compareEvidence(args.fromEvidence, args.toEvidence, before.target, before.hart) };
  }
  if (query) return queryStop(name, args, before, session, enabled);
  if (
    name === 'insight_monitor' ||
    name === 'insight_health_monitor' ||
    name === 'insight_watchpoint' ||
    name === 'insight_run_until' ||
    name === 'insight_compare'
  ) {
    const state = useMcp.getState();
    if (name === 'insight_run_until' || name === 'insight_monitor') reveal('code-disasm');
    return performTrace(
      name,
      name === 'insight_health_monitor' ? { ...args, kind: 'exception' } : args,
      (command.lan ? 'lan/' : 'local/') + command.peer,
      state.hardware && canControl,
      before,
      session,
      enabled,
      (cancelRun) => {
        if (enabled()) useMcp.setState({ cancelRun });
      },
      text,
    );
  }
  if (inspection) {
    const { snapshot, hardwareCallStack } = useDebugStore.getState();
    const client = telemetryBus.probexClient;
    if (staleStop || fw.diskElfPending || fw.importFailed || !fw.elf.nativeImageId)
      throw Error(text('需要当前 ELF 和停机标识', 'Current ELF and stopId required'));
    const walk = await inspectStoppedTasks();
    const after = await session(true);
    const dbg = useDebugStore.getState();
    if (
      !enabled() ||
      before.stopId !== after.stopId ||
      before.target !== after.target ||
      client !== telemetryBus.probexClient ||
      fw.elf !== useFirmwareStore.getState().elf
    )
      throw Error(text('现场已变化，诊断结果已丢弃', 'Stop changed during inspection'));
    const facts = inspectStop(fw.elf, snapshot, hardwareCallStack, dbg.hardwareRtosSnapshot, walk ?? {});
    const { kernel, fault, diagnosis, report } = facts;
    const active = kernel.currentThread;
    const stateLabels: Record<typeof kernel.state, string> = {
      inconsistent: '任务表校验失败',
      unavailable: '不可用',
      partial: '部分可用',
      available: '已读取',
    };
    const tasks = [
      kernel.name ?? 'RTOS',
      text(stateLabels[kernel.state], kernel.state),
      kernel.tasks.length ? kernel.tasks.length + text(' 个任务', ' tasks') : '',
      active?.name,
      kernel.tick !== null ? 'Tick ' + kernel.tick : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const evidence =
      diagnosis.findings.map((f) => f.evidence).join(' · ') ||
      [tasks, diagnosis.stackMarginBytes !== null ? 'SP − base = ' + diagnosis.stackMarginBytes + ' B' : '']
        .filter(Boolean)
        .join(' · ');
    if (name === 'insight_stack_usage' || name === 'insight_batch') {
      return {
        ...before,
        summary: tasks,
        evidence,
        stacks: stackUsage(facts),
        stackAlerts: kernel.stackAlerts,
        context: {
          thread: active?.name,
          tick: kernel.tick,
          state: kernel.state,
          stackMarginBytes: diagnosis.stackMarginBytes,
        },
        limitation:
          'SP is a single sample. Fill is an estimate assuming the RTOS initialized the stack. Unknown high water is null.',
        ...(name === 'insight_batch' ? { kernel, fault, diagnosis } : {}),
      };
    }
    if (name === 'insight_rtos') {
      reveal('rtos-tasks');
      return { ...before, kernel, summary: tasks, evidence };
    }
    if (report) dbg.setHardwareFaultReport(report);
    if (name === 'insight_fault') {
      reveal(report ? 'fault-inspector' : 'inspector');
      return {
        ...before,
        fault,
        summary: report ? report.exceptionName + (report.faultPc === null ? '' : ' @ ' + hex(report.faultPc)) : fault.state,
        evidence: report
          ? evidence
          : [fault.state, fault.csr && 'mcause=' + hex(fault.csr.mcause)].filter(Boolean).join(' · '),
      };
    }
    if (report?.faultInstruction && report.faultPc !== null) {
      dbg.setFocusAddress(report.faultPc);
      reveal('code-disasm');
    } else reveal('rtos-tasks');
    const labels: Record<string, string> = {
      sp_outside_task_stack: 'SP 超出线程栈',
      saved_sp_outside_task_stack: '保存的 SP 超出线程栈',
      low_stack_margin: '任务栈余量不足',
      invalid_task_stack: '任务栈范围无效',
      invalid_tcb_signature: '任务控制块标识无效',
      unsupported_tcb_layout: '无法确认任务控制块布局',
      task_list_inconsistent: '任务链表不一致',
      exception: '同步异常',
    };
    const summary =
      diagnosis.status === 'anomaly'
        ? diagnosis.findings.map((f) => text(labels[f.code] ?? f.code, f.code)).join(' · ')
        : diagnosis.status === 'incomplete'
          ? text('证据不足', 'Incomplete evidence')
          : text('本次停机未见异常', 'No anomaly observed at this stop');
    return { ...before, kernel, fault, diagnosis, summary, evidence };
  }
  const mode = name === 'insight_until' ? (args.kind === 'function' ? 'sourceInto' : 'over') : args.mode;
  if ((name === 'insight_step' || name === 'insight_until') && mode) {
    if (!canControl || staleStop)
      throw Error(text('单步未授权或停机状态已变化', 'Step not authorized or stale stop'));
    if (fw.elf !== useFirmwareStore.getState().elf) throw Error(text('固件已切换', 'ELF changed'));
    if (mode !== 'inst' && (!fw.elf.nativeImageId || fw.diskElfPending || fw.importFailed))
      throw Error(text('源码单步需要匹配的 ELF', 'Source stepping requires a current ELF'));
    const client = telemetryBus.probexClient;
    const prev = useDebugStore.getState().snapshot;
    reveal('code-disasm');
    const goal =
      name === 'insight_until' &&
      args.kind !== 'exception' &&
      args.kind !== 'write' &&
      args.kind !== 'watchpoint'
        ? args.kind
        : undefined;
    const destination = goal && goal !== 'changed' ? goalAddresses(fw.elf, goal, args.target!) : undefined;
    const initial =
      goal === 'changed'
        ? localSample(useDebugStore.getState().hardwareCallStack?.[0], args.target!)
        : undefined;
    if (goal && !destination && !initial)
      throw Error(text('目标不唯一、未映射或变量不可用', 'Ambiguous, unmapped or unavailable goal'));
    if (destination?.has(prev.pc))
      return { ...before, already: true, summary: text('已在目标位置 ', 'Already at target ') + before.pc };
    const auto = effectiveStrategy === 'auto';
    if ((auto || effectiveStrategy === 'hardware') && (!useMcp.getState().hardware || !goal))
      throw Error('Hardware run not authorized');
    const method =
      auto && goal && command.index === 1
        ? selectGoalMethod(
            fw.elf,
            prev.pc,
            goal,
            destination,
            initial,
            hardwareGoalAvailable() && (goal !== 'function' || (!!plan && planPc === prev.pc)),
            regionsFor(before.target),
            plan?.call?.[0],
          )
        : effectiveStrategy === 'hardware'
          ? initial
            ? 'watchpoint'
            : 'breakpoint'
          : 'step';
    const hardware = method !== 'step';
    const methodLabel =
      method === 'watchpoint'
        ? text('写观察点', 'Write watchpoint')
        : hardware
          ? text('硬件断点', 'Hardware breakpoint')
          : text('源码单步', 'Source step');
    let completedSnapshot: typeof prev | undefined;
    let capturedStop = '';
    let fallbackCompleted = false;
    const published = (capture: ObStepCapture) => {
      const current = useDebugStore.getState();
      const completed = hardware
        ? capture.write_completed || ((capture.registers[41]! >>> 6) & 7) === 2
        : mode === 'inst'
          ? capture.continuable
          : capture.source_completed;
      if (
        completed &&
        capture.registers[32] === current.snapshot.pc &&
        !current.breakpoints.some((b) => b.enabled && b.address === current.snapshot.pc)
      ) {
        completedSnapshot = current.snapshot;
        capturedStop = [
          capture.session_id,
          before.hart,
          capture.revision,
          fw.elf.nativeImageId ?? 0,
          current.snapshot.cycle,
        ].join('/');
      }
    };
    if (hardware) {
      const address = destination ? Math.min(...destination) : initial?.address;
      if (address === undefined || (initial && (![1, 2, 4].includes(initial.size) || address % initial.size)))
        throw Error('Hardware watch requires an aligned 1, 2 or 4 byte RAM local');
      published(await runHardwareGoal(address, Number(before.stopId.split('/')[2]), initial?.size));
    } else {
      // Re-check the exact stop this MCP command was validated against when the
      // queued job actually starts, not only when it was enqueued.
      const fresh = () =>
        client === telemetryBus.probexClient &&
        useDebugStore.getState().snapshot === prev &&
        useFirmwareStore.getState().elf === fw.elf &&
        useSessionStore.getState().selectedChipId === before.target &&
        (before.hart === undefined || client?.getActiveCoreIndex() === before.hart);
      const executed = await controlStep(mode, 'mcp', published, fresh);
      if (!executed)
        throw Error(
          text(
            '排队的单步因停机现场已变化而取消',
            'Queued step discarded: the stop changed before execution',
          ),
        );
      fallbackCompleted = true;
    }
    const after = await session();
    if (
      !after.stopId ||
      client !== telemetryBus.probexClient ||
      fw.elf !== useFirmwareStore.getState().elf ||
      after.target !== before.target ||
      after.hart !== before.hart ||
      after.stopId === before.stopId ||
      prev === useDebugStore.getState().snapshot
    )
      throw Error(
        text(
          '未确认新的停机快照，请调用 insight_session 检查目标状态',
          'Unconfirmed stop; call insight_session to check current target state.',
        ),
      );
    if (enabled()) {
      useDebugStore.getState().setFocusAddress(useDebugStore.getState().snapshot.pc);
    }
    const { hardwareCallStack, snapshot } = useDebugStore.getState();
    const frame = hardwareCallStack?.[0];
    const caller = hardwareCallStack?.[1];
    // Reuse the published stop. No extra reads from the target or panel switches.
    const armRegisters = /^(R[0-9]|R1[0-2]|SP|LR|PC|xPSR)$/;
    const rvRegisters = /^(x1|x2|x1[0-7])$/;
    const registerPattern = fw.elf.header.architecture === 'ARM_CORTEX_M' ? armRegisters : rvRegisters;
    const registers = Object.fromEntries(
      snapshot.registers.filter((r) => registerPattern.test(r.name)).map((r) => [r.name, hex(r.value)]),
    );
    const locals = frame?.locals?.slice(0, 8) ?? [];
    const changed = Object.entries(registers).filter(([key, value]) => {
      const old = prev.registers.find((r) => r.name === key);
      return old && hex(old.value) !== value;
    });
    const final = initial ? localSample(frame, args.target!) : undefined;
    const observation =
      initial && final?.identity === initial.identity
        ? { before: initial.value, after: final.value }
        : undefined;
    const goalState = !goal
      ? undefined
      : initial && !observation
        ? 'scope_lost'
        : destination?.has(snapshot.pc) || observation?.before !== observation?.after
          ? 'reached'
          : hardware && initial
            ? 'write_stop'
            : 'pending';
    const stepCompleted =
      (snapshot === completedSnapshot && capturedStop === after.stopId) ||
      (!hardware && fallbackCompleted && snapshot !== prev);
    const goalLabel = !goal
      ? ''
      : !stepCompleted
        ? text('执行中断', 'Interrupted')
        : goalState === 'reached'
          ? text('命中目标', 'Target reached')
          : goalState === 'write_stop'
            ? text('写触发，值未变化', 'Write stop, value unchanged')
            : goalState === 'scope_lost'
              ? text('变量已不可用', 'Scope lost')
              : command.index === args.maxSteps
                ? text('达到步数上限', 'Step limit')
                : '';
    const evidence = [
      observation && args.target + ' ' + observation.before + ' → ' + observation.after,
      frame?.sourceFile && frame.sourceLine ? frame.sourceFile + ':' + frame.sourceLine : '',
      caller?.functionName && text('调用者 ', 'Caller ') + caller.functionName,
      ...changed.map(([key, value]) => key + '=' + value),
      ...locals.filter((v) => v.isParameter && v.byteSize <= 4).map((v) => v.name + '=' + hex(v.raw)),
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      ...after,
      stepCompleted,
      goalState,
      strategy: goal ? (hardware ? 'hardware' : 'step') : undefined,
      method: goal ? method : undefined,
      observation,
      summary: [auto && methodLabel, before.pc, '→', after.pc, frame?.functionName, goalLabel]
        .filter(Boolean)
        .join(' '),
      function: frame?.functionName,
      file: frame?.sourceFile,
      line: frame?.sourceLine,
      caller: caller && { function: caller.functionName, file: caller.sourceFile, line: caller.sourceLine },
      registers,
      locals,
      evidence,
    };
  }
  if (args.stopId !== undefined && args.stopId !== before.stopId) throw Error('Stale snapshot stopId');
  if (name !== 'insight_snapshot' || !args.view) throw Error('Invalid command');
  useDebugStore.setState({ selectedFrame: null, inspectedTaskId: null });
  const { snapshot, hardwareCallStack } = useDebugStore.getState();
  if (args.view === 'locals') useUiStore.getState().setShowLocals(true);
  reveal(args.view === 'registers' ? 'inspector' : args.view === 'locals' ? 'watch-locals' : 'explorer');
  const items =
    args.view === 'registers'
      ? snapshot.registers.map(({ name, value }) => ({ name, value: hex(value) }))
      : args.view === 'locals'
        ? hardwareCallStack?.[0]?.locals
        : hardwareCallStack?.map(({ functionName, address, sourceFile, sourceLine }) => ({
            functionName,
            address,
            sourceFile,
            sourceLine,
          }));
  return {
    ...before,
    summary: before.pc + ' · ' + (items?.length ?? 0) + ' ' + args.view,
    items: items ?? [],
  };
}
