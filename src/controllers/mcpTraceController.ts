// SPDX-License-Identifier: BSD-3-Clause
import { stackUsage } from './mcpStudy';
import { compareStops, hex32, traceSample, writeTarget, type TraceSample } from '../engine/mcpTrace';
import { inspectStop } from '../engine/stopDiagnostics';
import { goalAddresses } from '../engine/mcpGoal';
import { instructionAt } from '../engine/instructionIndex';
import { telemetryBus } from '../services/telemetryBus';
import { useFirmwareStore, useDebugStore } from '../stores';
import { inspectStoppedTasks, hardwareGoalAvailable, runHardwareGoal } from './debugExecutionController';

type Stop = { stopId: string | null; hart?: number; target: string; pc: string | null };
type Watch = NonNullable<ReturnType<typeof writeTarget>>;
type Plan = Watch & { token: string; stopId: string };
type History = { plan?: Plan; stops: Map<string, TraceSample> };
const histories = new Map<string, History>();
let owner: unknown, image: unknown;
export function clearTraces() {
  histories.clear();
  owner = image = undefined;
}

export async function performTrace(
  name: string,
  args: {
    target?: string;
    stopId?: string;
    kind?: string;
    timeoutMs?: number;
    fromStopId?: string;
    also?: { kind: string; target: string }[];
    mask?: number;
    value?: number;
    task?: number;
    spBelow?: number;
    counter?: string;
    condition?: string;
    maxEvents?: number;
  },
  peer: string,
  allowed: boolean,
  before: Stop,
  session: (allowFault: boolean) => Promise<Stop>,
  active: () => boolean,
  setCancel: (cancel?: () => void) => void,
  text: (zh: string, en: string) => string,
) {
  const client = telemetryBus.probexClient;
  const { elf, diskElfPending, importFailed } = useFirmwareStore.getState();
  const { stopId, hart, target: chip } = before;
  if (
    !client ||
    !stopId ||
    (args.stopId !== undefined && stopId !== args.stopId) ||
    hart === undefined ||
    !elf.nativeImageId ||
    diskElfPending ||
    importFailed
  )
    throw Error('Current stop and ELF required');
  if (owner !== client || image !== elf) {
    clearTraces();
    owner = client;
    image = elf;
  }
  const key = [peer, stopId.split('/')[0], hart, chip].join('/');
  if (!histories.has(key)) {
    if (histories.size >= 8) histories.delete(histories.keys().next().value!);
    histories.set(key, { stops: new Map() });
  }
  const history = histories.get(key)!;
  const { stops } = history;
  async function record(id: string, watch?: Watch) {
    const { snapshot, hardwareCallStack } = useDebugStore.getState();
    const walk = await inspectStoppedTasks();
    if (!active() || useDebugStore.getState().snapshot !== snapshot || client !== telemetryBus.probexClient)
      throw Error('Inspection interrupted');
    const word = watch
      ? await (elf.header.architecture === 'ARM_CORTEX_M'
          ? client!.readMemory(watch.address - (watch.address % 4), 4)
          : client!.readProgbuf(watch.address - (watch.address % 4), 4))
      : undefined;
    const current = await session(true);
    const dbg = useDebugStore.getState(),
      fw = useFirmwareStore.getState();
    if (
      !active() ||
      current.stopId !== id ||
      current.target !== chip ||
      client !== telemetryBus.probexClient ||
      fw.elf !== elf ||
      fw.diskElfPending ||
      fw.importFailed ||
      snapshot !== dbg.snapshot
    )
      throw Error('Stop changed while recording evidence');
    const facts = inspectStop(elf, snapshot, hardwareCallStack, dbg.hardwareRtosSnapshot, walk ?? {});
    const sample = stops.get(id) ?? traceSample(snapshot, hardwareCallStack?.[0], facts);
    let value: string | undefined;
    if (watch && word) {
      const offset = watch.address % 4;
      if (word.length !== 4) throw Error('Incomplete RAM sample');
      value =
        '0x' +
        Array.from(word.slice(offset, offset + watch.size))
          .reverse()
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      const field = watch.target + ' @ ' + hex32(watch.address);
      if (sample.variables.has(field) && sample.variables.get(field) !== value)
        throw Error('Watched RAM changed since this stop was recorded');
      sample.variables.set(field, value);
    }
    stops.set(id, sample);
    if (stops.size > 16) stops.delete(stops.keys().next().value!);
    return { facts, sample, value };
  }
  if (name === 'insight_compare') {
    const from = args.fromStopId === 'current' ? stopId : args.fromStopId;
    if (!from || (from !== stopId && !stops.has(from))) throw Error('Unknown or expired baseline');
    const baseline = stops.get(from);
    const sample = stops.get(stopId) ?? (await record(stopId)).sample;
    if (from === stopId)
      return {
        ...before,
        summary: text('已保留基线 ', 'Baseline saved ') + before.pc,
        context: sample.context,
      };
    const delta = compareStops(baseline!, sample);
    const counts = [
      delta.registers.length,
      delta.variables.length,
      delta.tasks.changed.length,
      delta.objects.changed.length,
    ];
    return {
      ...before,
      fromStopId: from,
      delta,
      summary:
        text('寄存器 / 变量 / 任务 / 对象变化 ', 'Register / variable / task / object changes ') +
        counts.join(' / '),
      evidence: [
        delta.before.thread,
        delta.before.state,
        '→',
        delta.after.thread,
        delta.after.state,
        ...delta.variables.slice(0, 2).map((v) => v.name + ' ' + v.before + ' → ' + v.after),
      ].join(' '),
    };
  }
  const armMemory = elf.header.architecture === 'ARM_CORTEX_M' &&
    client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M';
  if (!allowed || !hardwareGoalAvailable() || (!armMemory && !client.features.triggers))
    throw Error('Hardware run unavailable, unauthorized or points already armed');
  const target = args.target!;
  if (name === 'insight_watchpoint') {
    history.plan = undefined;
    if (!client.features.progbuf && !armMemory) throw Error('Program Buffer reads required for write evidence');
    const watch = writeTarget(elf, useDebugStore.getState().hardwareCallStack?.[0], target, chip, hart);
    if (!watch) throw Error('Expected a unique aligned RAM scalar or 0xADDRESS:SIZE');
    const token = crypto.randomUUID();
    history.plan = { ...watch, token, stopId };
    return {
      ...before,
      ...watch,
      token,
      armed: false,
      summary:
        text('已准备写观察点 ', 'Write watch prepared ') + hex32(watch.address) + ' · ' + watch.size + ' B',
    };
  }
  const { kind } = args;
  const health = name === 'insight_health_monitor';
  const monitoring = health || name === 'insight_monitor';
  const timeoutMs = args.timeoutMs ?? (health ? 10000 : 5000);
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > (health ? 90000 : 30000)
  )
    throw Error('Invalid timeout');
  let watch: Watch | undefined, address: number;
  if (kind === 'write') {
    if (!client.features.progbuf && !armMemory) throw Error('Program Buffer required');
    watch =
      writeTarget(elf, useDebugStore.getState().hardwareCallStack?.[0], target, chip, hart) ?? undefined;
    if (!watch) throw Error('Expected a stable aligned RAM scalar or 0xADDRESS:SIZE');
    address = watch.address;
  } else if (kind === 'watchpoint') {
    const plan = history.plan;
    if (!plan || plan.token !== target || plan.stopId !== stopId)
      throw Error('Invalid or expired watchpoint');
    watch = { target: plan.target, address: plan.address, size: plan.size };
    address = watch.address;
  } else {
    if (kind !== 'exception' && kind !== 'line' && kind !== 'function') throw Error('Invalid goal');
    const pcs = goalAddresses(
      elf,
      kind === 'exception' ? (target.includes(':') ? 'line' : 'function') : kind,
      target,
    );
    if (!pcs?.size || pcs.has(Number(before.pc)))
      throw Error('Ambiguous, unmapped or already at destination');
    address = Math.min(...pcs);
  }
  const points = [{ kind, target, address, size: watch?.size }];
  for (const spec of args.also ?? []) {
    if (spec.kind === 'write') {
      const w = writeTarget(elf, undefined, spec.target, chip, hart);
      if (!watch || !w) throw Error('Additional write requires primary write and stable RAM scalar');
      points.push({ ...spec, ...w });
    } else {
      const type =
        spec.kind === 'line' || (spec.kind === 'exception' && spec.target.includes(':'))
          ? 'line'
          : 'function';
      const pcs = goalAddresses(elf, type, spec.target);
      if (!pcs?.size || pcs.has(Number(before.pc))) throw Error('Invalid additional execution point');
      points.push({ ...spec, address: Math.min(...pcs), size: undefined });
    }
  }
  if (new Set(points.map((p) => p.address)).size !== points.length) throw Error('Duplicate trigger address');
  const counter = health ? writeTarget(elf, undefined, args.counter!, chip, hart) : undefined;
  if (health && !client.features.progbuf && !armMemory) throw Error('Program Buffer required');
  if (health && !counter) throw Error('Expected a global RAM counter');
  history.plan = undefined;
  const initial = await record(stopId, watch ?? counter);
  if (!active() || !hardwareGoalAvailable()) throw Error('Hardware run interrupted');
  const rtos = useDebugStore.getState().hardwareRtosSnapshot;
  const plan = monitoring
    ? {
        extra: points.slice(1).map((p): [number, number | null] => [p.address, p.size ?? null]),
        value: args.value,
        mask: args.mask,
        task: args.task,
        sp_below: args.spBelow,
        limit: args.maxEvents ?? 1,
        condition: args.condition ?? (args.maxEvents ? 'count' : 'any'),
        current_tcb: watch ? rtos?.currentTaskPointerAddress : undefined,
      }
    : undefined;
  const running = runHardwareGoal(address, Number(stopId.split('/')[2]), watch?.size, timeoutMs, plan);
  const cancel = () => client.cancelMonitor();
  setCancel(cancel);
  const capture = await running.finally(() => setCancel());
  const after = await session(true);
  const dbg = useDebugStore.getState();
  if (
    !active() ||
    !after.stopId ||
    after.stopId === stopId ||
    after.hart !== hart ||
    after.target !== chip ||
    client !== telemetryBus.probexClient ||
    elf !== useFirmwareStore.getState().elf ||
    after.stopId !==
      [capture.session_id, hart, capture.revision, elf.nativeImageId, dbg.snapshot.cycle].join('/') ||
    capture.registers[32] !== dbg.snapshot.pc
  )
    throw Error('Unconfirmed stop. Inspect before continuing.');
  dbg.setFocusAddress(dbg.snapshot.pc);
  const final = await record(after.stopId, watch ?? counter);
  const trigger = ((capture.registers[41]! >>> 6) & 7) === 2;
  const { kernel, diagnosis, fault } = final.facts;
  const last = capture.events?.at(-1);
  const hit = trigger && points.find((p) => !p.size && (p.address & ~1) === (capture.registers[32]! & ~1));
  const watchHit = points.find(
    (p) => !!p.size && capture.events?.some((event) => event.address === p.address),
  );
  const effectiveWatch = watch ?? (
    watchHit ? { target: watchHit.target, address: watchHit.address, size: watchHit.size! } : undefined
  );
  const reason = capture.timed_out
    ? 'timeout'
    : hit
      ? hit.kind === 'exception'
        ? fault.state === 'exception'
          ? 'exception'
          : 'unconfirmed_handler'
        : 'breakpoint'
      : effectiveWatch
        ? capture.write_completed
          ? last && !last.matched
            ? 'event_limit'
            : 'write_confirmed'
          : trigger || capture.writer
            ? 'write_unconfirmed'
            : 'interrupted'
        : 'interrupted';
  const pc = capture.writer?.[0];
  const inst = pc === undefined ? undefined : instructionAt(elf.instructions, pc);
  const writer = capture.writer && {
    pc: hex32(capture.writer[0]),
    opcode: hex32(capture.writer[1]),
    width: capture.writer[2],
    instruction: inst && inst.mnemonic + ' ' + inst.operands,
    symbol: elf.symbols.find(
      (s) => s.type === 'FUNC' && s.sectionIndex && pc! >= s.value && pc! < s.value + s.size,
    )?.name,
    retired: !!capture.write_completed,
  };
  const labels: Record<typeof reason, string> = {
    event_limit: '达到事件上限',
    timeout: '超时停机',
    write_confirmed: '已确认写入',
    write_unconfirmed: '写入未确认',
    exception: '同步异常',
    unconfirmed_handler: '入口命中，异常未确认',
    breakpoint: '命中断点',
    interrupted: '意外停机',
  };
  return {
    ...after,
    fromStopId: stopId,
    reason,
    writer,
    points,
    hit: hit || undefined,
    terminal: { reason, pc: after.pc, stopId: after.stopId, afterWrites: capture.events?.length ?? 0 },
    cleanupConfirmed: true,
    runningMs: (capture.running_us ?? 0) / 1000,
    events: capture.events?.map((e) => ({
      ...e,
      target: points.find((p) => p.address === e.address)?.target,
      unwind:
        e.frames?.length > 1
          ? 'caller_recovered'
          : 'no verified caller from captured stack and unwind metadata',
    })),
    health: counter && {
      counter: counter.target,
      before: initial.value,
      after: final.value,
      changed: initial.value !== final.value,
      start: initial.sample.context,
      end: final.sample.context,
      tasks: kernel.tasks.length,
      objects: kernel.objects.length,
      startTasks: initial.facts.kernel.tasks.length,
      startObjects: initial.facts.kernel.objects.length,
      coverage: 'halted endpoints plus continuous exception breakpoint during reported runningMs',
    },
    stoppedStack: fault.stoppedStack,
    stacks: stackUsage(final.facts),
    context: final.sample.context,
    findings: diagnosis.findings,
    observation: watch && { ...watch, before: initial.value, after: final.value },
    fault: kind === 'exception' || (hit && hit.kind === 'exception') ? fault : undefined,
    summary: text(labels[reason], reason) + ' · ' + (writer?.pc ?? after.pc),
    evidence: [
      kernel.currentThread?.name,
      writer?.symbol,
      writer?.instruction,
      watch && watch.target + ' ' + initial.value + ' → ' + final.value,
      diagnosis.stackMarginBytes !== null && 'SP − base = ' + diagnosis.stackMarginBytes + ' B',
      fault.exception,
    ]
      .filter(Boolean)
      .join(' · '),
  };
}
