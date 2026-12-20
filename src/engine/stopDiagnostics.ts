// SPDX-License-Identifier: BSD-3-Clause
import type { RegisterInfo, ParsedElfImage, RtosSnapshot, RtosTaskInfo, StackFrame } from '../types/debugger';
import type { RtosWalkEvidence } from './hardwareRtosParser';
import { decodeRiscvFault } from './faultEngine';
import { instructionAt } from './instructionIndex';

export type Inspection = 'insight_rtos' | 'insight_fault' | 'insight_diagnose';
const hex = (n: number) => '0x' + (n >>> 0).toString(16).padStart(8, '0');

type Stop = { pc: number; registers: RegisterInfo[] };

function stopContext(elf: ParsedElfImage, stop: Stop) {
  const regs: Record<string, number> = Object.fromEntries(stop.registers.map((r) => [r.name, r.value]));
  const { mcause = NaN, mepc = NaN, mtval = NaN, mstatus = NaN, mtvec = NaN, mie = NaN, mip = NaN } = regs;
  const arm = elf.header.architecture === 'ARM_CORTEX_M';
  const sp = arm ? regs.SP : regs.x2;
  const csr = { mcause, mepc, mtval, mstatus, mtvec, mie, mip };
  const available = elf.header.architecture === 'RISCV_RV32' && Object.values(csr).every(Number.isInteger);
  const interrupt = !!(mcause >>> 31);
  // CSRs persist after mret. Never classify an ordinary halt from mcause alone.
  const handler = elf.symbols.find(
    (s) =>
      s.type === 'FUNC' &&
      s.sectionIndex &&
      stop.pc >= s.value &&
      stop.pc < s.value + s.size &&
      /(^|_)(exception|trap|fault|irq|isr)(_(handler|entry|vector|trap))?$/i.test(s.name),
  );
  const inHandler = arm ? !!((regs.xPSR ?? 0) & 0x1ff) : !!handler || (Number.isInteger(mtvec) && !!mtvec && stop.pc === (mtvec & ~3) >>> 0);
  return { regs, csr, sp, handler, inHandler, available, interrupt };
}

type StackAlert = {
  code: 'sp_outside_task_stack' | 'saved_sp_outside_task_stack' | 'low_stack_margin';
  source: 'live' | 'saved' | 'fill';
  name: string;
  tcb: number;
  base: number;
  endExclusive: number;
  sp?: number;
  margin: number;
};

export function inspectTaskStacks(
  elf: ParsedElfImage, stop: Stop, rtos: RtosSnapshot | null, walk: RtosWalkEvidence,
  context = stopContext(elf, stop),
) {
  // An interrupted task has a saved frame, but the hart is on another stack.
  const current = rtos ? rtos.tasks.find(t => t.id === rtos.activeTaskId && t.state === 'Running') : walk.active;
  const alerts: StackAlert[] = [];
  let margin: number | null = null;
  const live = context.sp;
  const systemStack = live !== undefined && (
    elf.sections.some(s => s.name === '.stack' && live >= s.addr && live <= s.addr + s.size) ||
    elf.symbols.some(s => s.name === 'xISRStack' && s.size && live >= s.value && live <= s.value + s.size)
  );
  const tasks: (NonNullable<RtosWalkEvidence['active']> & Partial<RtosTaskInfo>)[] =
    rtos?.tasks ?? (current ? [current] : []);
  for (const task of tasks) {
    const { name, tcbAddr: tcb, stackBase: base, stackSize: size } = task;
    if (!size) continue;
    const endExclusive = base + size;
    const active = task === current;
    const sample = active
      ? (context.inHandler || systemStack ? undefined : live)
      : task.state !== 'Running' ? task.savedContext?.frameSp ?? (task.sp || undefined) : undefined;
    const delta = sample !== undefined && Number.isInteger(sample) ? sample - base : null;
    if (active) margin = delta;
    const range = { name, tcb, base, endExclusive };
    if (delta !== null && (delta < 0 || delta > size)) {
      alerts.push({ ...range, code: active ? 'sp_outside_task_stack' : 'saved_sp_outside_task_stack',
        source: active ? 'live' : 'saved', sp: sample, margin: delta });
      continue;
    }
    // Low reserve (at most 10%) is a warning, never proof of an overwrite.
    const fill = task.fillEstimate?.untouchedPrefix;
    if (delta !== null && delta * 10 <= size) {
      alerts.push({ ...range, code: 'low_stack_margin', source: active ? 'live' : 'saved', sp: sample, margin: delta });
    } else if (fill !== undefined && fill > 0 && fill * 10 <= size) {
      alerts.push({ ...range, code: 'low_stack_margin', source: 'fill', margin: fill });
    }
  }
  return { current, margin, alerts, liveSp: context.inHandler || systemStack ? null : live ?? null };
}

export function inspectStop(
  elf: ParsedElfImage,
  stop: Stop,
  frames: StackFrame[] | null,
  rtos: RtosSnapshot | null,
  walk: RtosWalkEvidence,
) {
  const context = stopContext(elf, stop);
  const { regs, csr, sp, handler, inHandler, available, interrupt } = context;
  const { mcause, mepc, mtval } = csr;
  const active = available && inHandler && !interrupt && mcause !== 0 && ![3, 8, 9, 11].includes(mcause);
  const { current, margin, alerts, liveSp } = inspectTaskStacks(elf, stop, rtos, walk, context);
  const report = active && sp !== undefined && regs.x1 !== undefined
    ? decodeRiscvFault(
        {
          ...csr,
          savedContext: { ra: regs.x1, sp, a0: regs.x10, a1: regs.x11, t0: regs.x5, s0: regs.x8 },
        },
        { elf, capturedAtMs: Date.now() },
      )
    : undefined;
  const source = report && elf.dwarfAddressLines?.find(([pc]) => pc === mepc);
  const inst = report ? instructionAt(elf.instructions, mepc) : undefined;
  const owner =
    report &&
    elf.symbols.find(
      (s) => s.type === 'FUNC' && s.sectionIndex && mepc >= s.value && mepc < s.value + s.size,
    );
  if (report) {
    if (!owner) report.faultSymbol = undefined;
    if (!report.faultSource && source) report.faultSource = source[1] + ':' + source[2];
    report.activeTaskName = current?.name;
  }
  const fault = {
    state: !available
      ? 'unavailable'
      : interrupt
        ? 'interrupt_record'
        : active
          ? 'exception'
          : mcause
            ? 'unconfirmed_record'
            : 'no_evidence',
    csr: available ? csr : null,
    handler: handler?.name,
    exception: report?.exceptionName,
    site: report && {
      pc: mepc,
      symbol: owner?.name,
      source: report.faultSource,
      instruction: report.faultInstruction,
      bytes: inst?.bytesHex,
    },
    currentTask: current?.id ?? null,
    currentTaskName: current?.name ?? null,
    currentTcb: current?.tcbAddr ?? walk.current ?? null,
    stoppedStack:
      frames?.map(({ functionName, address, sourceFile, sourceLine }) => ({
        functionName,
        address,
        sourceFile,
        sourceLine,
      })) ?? [],
  };
  const tasks = (rtos?.tasks ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    state: t.state,
    priority: t.priority,
    tcb: t.tcbAddr,
    stack: t.stackSize ? { base: t.stackBase, endExclusive: t.stackBase + t.stackSize } : null,
    pc: t === current ? stop.pc : t.pc || null,
    sp: t === current ? liveSp : t.sp || null,
    frameSp: t === current ? undefined : t.savedContext?.frameSp,
    fillEstimate: t.fillEstimate,
    stackAlert: alerts.find(a => a.tcb === t.tcbAddr),
    blockedOn: t.blockReason,
  }));
  const list = walk.list;
  const invalid =
    !!list &&
    (!list.closed ||
      list.visited !== list.accepted ||
      (list.expected !== undefined && list.expected !== list.accepted));
  const state: 'inconsistent' | 'unavailable' | 'partial' | 'available' = invalid || walk.issue ? 'inconsistent' : !rtos ? 'unavailable' : walk.partial ? 'partial' : 'available';
  const kernel = {
    name: rtos?.kernel ?? walk.kernel ?? null,
    tick: rtos?.tickCount ?? walk.tick ?? null,
    state,
    current: current?.id ?? null,
    currentThread: current && {
      name: current.name,
      stackBase: current.stackBase,
      stackSize: current.stackSize,
      evidence: rtos ? 'task_list' : 'individual_tcb',
    },
    currentTcb: current?.tcbAddr ?? walk.current ?? null,
    list,
    issue: walk.issue,
    stackAlerts: alerts,
    tasks,
    objects: rtos?.syncObjects ?? [],
    timers: rtos?.timers ?? [],
  };
  const findings: { code: string; evidence: string }[] = [];
  if (report)
    findings.push({
      code: 'exception',
      evidence:
        'mcause=' +
        mcause +
        ' mepc=' +
        hex(mepc) +
        ' mtval=' +
        hex(mtval) +
        ' ' +
        (report.faultInstruction ?? '') +
        ' ' +
        (report.faultSource ?? ''),
    });
  const issue = walk.issue;
  if (issue) {
    const evidence = issue.code === 'unsupported_tcb_layout'
      ? 'OS_TCB layout unavailable or inconsistent with ELF symbols'
      : 'TCB=' + hex(issue.address) + (issue.code === 'invalid_tcb_signature'
        ? ' signature=' + hex(issue.signature)
        : ' stackBase=' + hex(issue.stackBase) + ' stackSize=' + issue.stackSize);
    findings.push({ code: issue.code, evidence });
  }
  if (invalid)
    findings.push({
      code: 'task_list_inconsistent',
      evidence:
        'accepted=' +
        list.accepted +
        '/' +
        (list.expected ?? list.visited) +
        ' closed=' +
        list.closed +
        ' link=' +
        hex(list.stoppedAt),
    });
  for (const a of alerts) {
    findings.push({
      code: a.code,
      evidence: a.name + ' TCB=' + hex(a.tcb) + ' ' + a.source +
        (a.sp === undefined ? ' estimate' : ' SP=' + hex(a.sp)) +
        ' margin=' + a.margin + ' B range=[' + hex(a.base) + ', ' + hex(a.endExclusive) + ')',
    });
  }
  const diagnosis = {
    findings,
    stackMarginBytes: margin,
    status: findings.length
      ? 'anomaly'
      : !available || margin === null || !rtos || walk.partial || fault.state === 'unconfirmed_record'
        ? 'incomplete'
        : 'no_anomaly_observed',
  };
  return { kernel, fault, diagnosis, report };
}
