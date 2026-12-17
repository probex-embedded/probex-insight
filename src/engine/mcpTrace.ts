// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, StackFrame, WatchVariable, RegisterInfo } from '../types/debugger';
import { localSample } from './mcpGoal';
import { watchPath, widthOf } from './watchTypes';
import { ramPolicy } from './targetMemory';
import type { inspectStop } from './stopDiagnostics';

export const hex32 = (n: number) => '0x' + (n >>> 0).toString(16).padStart(8, '0');

export function writeTarget(
  elf: ParsedElfImage,
  frame: StackFrame | undefined,
  target: string,
  chip: string,
  hart: number,
) {
  const raw = /^0x([\da-f]{1,8}):([124])$/i.exec(target);
  const local = localSample(frame, target);
  const root = target.split(/[.[]/)[0];
  const shadowed = [
    ...(frame?.locals ?? []),
    ...(frame?.unavailableLocals ?? []),
    ...(frame?.objects ?? []),
  ].some((v) => v.name === root);
  const global = !shadowed && watchPath(elf, target);
  const address = raw ? parseInt(raw[1]!, 16) : global ? global.address : local?.address;
  const size = raw ? Number(raw[2]) : global ? widthOf(global.type) : local?.size;
  if (
    address === undefined ||
    !size ||
    ![1, 2, 4].includes(size) ||
    !Number.isInteger(address) ||
    address % size ||
    !ramPolicy(chip, address - (address % 4), 4, hart)
  )
    return;
  return { target, address, size };
}

type Facts = ReturnType<typeof inspectStop>;
type Values = Map<string, unknown>;
export function traceSample(
  stop: { registers: RegisterInfo[]; watchVariables: WatchVariable[] },
  frame: StackFrame | undefined,
  { kernel, diagnosis }: Facts,
) {
  const variables: Values = new Map();
  for (const w of stop.watchVariables) {
    variables.set('watch ' + w.name + ' @ ' + hex32(w.address) + ' ' + w.type, [
      w.bits ?? w.value,
      w.bitsHigh,
    ]);
  }
  for (const v of frame?.locals ?? []) {
    const sample = localSample(frame, v.name);
    if (sample) variables.set(v.name + ' ' + sample.identity, sample.value);
  }
  return {
    registers: new Map(stop.registers.map((r) => [r.name, hex32(r.value)])),
    variables,
    context: {
      state: kernel.state,
      tick: kernel.tick,
      thread: kernel.currentThread?.name,
      tcb: kernel.currentTcb,
      stackMarginBytes: diagnosis.stackMarginBytes,
    },
    tasks: new Map(kernel.tasks.map((t) => [String(t.tcb ?? t.id), { ...t }])),
    objects: new Map(
      kernel.objects.map((o) => [String(o.address), { ...o, waitingTasks: [...o.waitingTasks] }]),
    ),
  };
}
export type TraceSample = ReturnType<typeof traceSample>;
export function changes(before: Values, after: Values) {
  const result = [];
  for (const [name, value] of before) {
    if (!after.has(name)) continue;
    const current = after.get(name);
    if (JSON.stringify(value) !== JSON.stringify(current))
      result.push({ name, before: value, after: current });
  }
  return result;
}
export function compareStops(a: TraceSample, b: TraceSample) {
  const complete = a.context.state === 'available' && b.context.state === 'available';
  function collection(left: Values, right: Values) {
    return {
      changed: changes(left, right),
      added: complete ? [...right].filter(([k]) => !left.has(k)).map(([, v]) => v) : null,
      removed: complete ? [...left].filter(([k]) => !right.has(k)).map(([, v]) => v) : null,
    };
  }
  return {
    before: a.context,
    after: b.context,
    registers: changes(a.registers, b.registers),
    variables: changes(a.variables, b.variables),
    tasks: collection(a.tasks, b.tasks),
    objects: collection(a.objects, b.objects),
  };
}
