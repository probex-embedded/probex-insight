// SPDX-License-Identifier: BSD-3-Clause
import { clearStudy, remember } from './mcpStudy';
import { archive, snapshotDetails } from './mcpEvidence';
import { clearRamImages, fingerprint } from './mcpRam';
import { clearQueryPreview } from './mcpQueryController';
import { clearTraces } from './mcpTraceController';
import { useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { Command, Endpoint, McpStats, host, useMcp, text } from './mcpState';
import { performMcp } from './mcpActions';
let callback: number | undefined;

async function receive(command: Command, active: () => boolean) {
  const { id, name, args } = command;
  if (!active() || !(await host().invoke<boolean>('mcp_claim', { id })) || !active()) return;
  const operation = args.mode ?? args.view ?? args.panel ?? args.symbol ?? name.replace('insight_', '');
  const labels: Record<string, string> = {
    capabilities: '能力检查',
    download: 'RAM 下载',
    restart: '重启',
    monitor: '持续监测',
    health_monitor: '健康监测',
    stack_usage: '任务栈',
    batch: '联合检查',
    session: '会话检查',
    evaluate: '变量求值',
    source: '源码查询',
    inspect: '地址检查',
    compare: '快照对比',
    run_until: '运行至目标',
    rtos: '线程与内核对象',
    fault: '异常现场',
    diagnose: '停机诊断',
    report: '客户端结论',
    inst: '指令单步',
    over: '步过',
    sourceInto: '源码步入',
    out: '步出',
    registers: '寄存器',
    stack: '调用栈',
    locals: '局部变量',
    'code-disasm': '源码与反汇编',
    inspector: '寄存器与外设',
    'watch-locals': '观察与局部变量',
    'rtos-tasks': 'RTOS 任务',
    'probe-bridge': '硬件与烧录',
    'elf-inspector': 'ELF 分析',
  };
  const action =
    (args.kind === 'watchpoint' ? undefined : args.target) ??
    args.symbol ??
    text(labels[operation] ?? operation, operation);
  const start = performance.now();
  const row = {
    id,
    action,
    started: Date.now(),
    report: name === 'insight_report',
    peer: command.peer,
    purpose: command.index
      ? `${command.index}/${args.maxSteps} · ${args.purpose}`
      : command.plan
        ? `${command.plan.index}/${command.plan.total} · ${command.plan.purpose} · ${args.purpose}`
        : args.purpose,
  };
  useMcp.setState((s) => ({ history: [row, ...s.history].slice(0, 24) }));
  const reply = await performMcp(command, active).catch((e) => ({
    error: String(e instanceof Error ? e.message : e),
  }));
  if (!active()) return;
  const paused =
    command.plan &&
    'stepCompleted' in reply &&
    (!reply.stepCompleted || reply.pc !== command.plan.expectedPc);
  const failed = 'error' in reply || !!paused;
  const result =
    'error' in reply
      ? reply.error
      : reply.summary +
        (paused ? text(' · 计划暂停，预期 ', ' · Plan paused, expected ') + command.plan!.expectedPc : '');
  const elapsed = Math.round(performance.now() - start);
  const evidence = 'evidence' in reply ? reply.evidence : undefined;
  useMcp.setState((s) => ({
    history: s.history.map((r) => (r.id === id ? { ...r, result, failed, elapsed, evidence } : r)),
  }));
  const image = fingerprint(useFirmwareStore.getState().elf);
  if (
    !command.lan &&
    image &&
    'stacks' in reply &&
    reply.stopId &&
    reply.hart !== undefined &&
    reply.elf &&
    reply.pc
  ) {
    const row = {
      ...reply,
      image,
      evidenceId: id,
      hart: reply.hart,
      elf: reply.elf,
      stopId: reply.stopId,
      pc: reply.pc,
    };
    remember(row);
    Object.assign(reply, { image, evidenceId: id });
  }
  await host().invoke('mcp_finish', { id, reply });
  if (active() && useMcp.getState().record) {
    const { elf } = useFirmwareStore.getState();
    const stop = reply as { stopId?: string; pc?: string };
    archive({
      id,
      started: row.started,
      purpose: row.purpose,
      action,
      result,
      category: row.report ? (args.category ?? 'conclusion') : 'observation',
      target: useSessionStore.getState().selectedChipId,
      elf: elf.fileName,
      image: fingerprint(elf),
      stopId: stop.stopId,
      pc: stop.pc,
      failed,
      elapsed,
      evidence,
      comparison:
        'sameField' in reply
          ? { images: reply.left.elf + ' → ' + reply.right.elf, tasks: reply.tasks }
          : undefined,
      details: snapshotDetails(reply),
    });
  }
}

export const mcpStats = () => host().invoke<McpStats[]>('mcp_stats');

export async function configureMcp(
  control: boolean | null,
  hardware = false,
  ram = false,
  record = false,
) {
  if (useMcp.getState().configuring) return;
  useMcp.setState({ configuring: true });
  const ipc = host();
  try {
    if (control === null) {
      useMcp.getState().cancelRun?.();
      await ipc.invoke('mcp_stop');
      clearTraces();
      clearStudy();
      clearRamImages();
      clearQueryPreview();
      if (callback !== undefined) ipc.unregisterCallback(callback);
      callback = undefined;
      useMcp.setState({
        cancelRun: undefined,
        endpoint: undefined,
        control: false,
        lanControl: false,
        hardware: false,
        ram: false,
        record: false,
        history: [],
      });
      return;
    }
    const id = ipc.transformCallback((event) => {
      if (event.message)
        void receive(event.message, () => callback === id).catch((e) =>
          useUiStore.getState().setErrorBanner(String(e)),
        );
    });
    try {
      const endpoint = await ipc.invoke<Endpoint>('mcp_start', {
        control,
        lan: false,
        lanControl: false,
        hardware,
        ram,
        events: '__CHANNEL__:' + id,
      });
      callback = id;
      useMcp.setState({
        endpoint,
        control,
        lanControl: false,
        hardware,
        ram,
        record,
        history: [],
      });
    } catch (error) {
      ipc.unregisterCallback(id);
      throw error;
    }
  } finally {
    useMcp.setState({ configuring: false });
  }
}

export { useMcp, type McpStats } from './mcpState';
export { performMcp } from './mcpActions';
