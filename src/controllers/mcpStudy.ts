// SPDX-License-Identifier: BSD-3-Clause
import type { inspectStop } from '../engine/stopDiagnostics';
import { useDebugStore } from '../stores';

export function stackUsage({ kernel, diagnosis }: ReturnType<typeof inspectStop>) {
  const tasks = useDebugStore.getState().hardwareRtosSnapshot?.tasks ?? [];
  return kernel.tasks.map((t) => {
    const active = t.tcb === kernel.currentTcb;
    const size = t.stack && t.stack.endExclusive - t.stack.base;
    const margin = active ? diagnosis.stackMarginBytes : t.sp && t.stack ? t.sp - t.stack.base : null;
    const fill = tasks.find((v) => v.tcbAddr === t.tcb)?.fillEstimate;
    return {
      name: t.name,
      tcb: t.tcb,
      state: t.state,
      size,
      base: t.stack?.base,
      sp: t.sp,
      method: active ? 'live' : 'saved',
      margin,
      sampledBytes: size && margin !== null && margin <= size ? size - margin : null,
      fillEstimate: fill && size ? { ...fill, estimatedUsed: size - fill.untouchedPrefix } : null,
    };
  });
}

type Observation = {
  evidenceId: string;
  image: string;
  target: string;
  hart: number;
  stopId: string;
  elf: string;
  pc: string;
  reason?: string;
  summary: string;
  stacks?: ReturnType<typeof stackUsage>;
  observation?: { target: string; size: number; before: string; after: string };
  writer?: unknown;
  health?: unknown;
  context?: unknown;
  events?: unknown[];
};
const observations = new Map<string, Observation>();
export function clearStudy() {
  observations.clear();
}
export function remember(row: Observation) {
  observations.set(row.evidenceId, row);
  if (observations.size > 128) observations.delete(observations.keys().next().value!);
}

export function compareEvidence(a: string, b: string, target: string, hart: number) {
  const left = observations.get(a),
    right = observations.get(b);
  if (!left || !right || [left, right].some((v) => v.target !== target || v.hart !== hart))
    throw Error('Missing evidence or different target/hart');
  const unique = (rows: Observation['stacks'], name: string) =>
    rows?.filter((t) => t.name === name).length === 1;
  const tasks = (left.stacks ?? []).flatMap((t) => {
    if (!t.name || !unique(left.stacks, t.name) || !unique(right.stacks, t.name)) return [];
    const other = right.stacks!.find((x) => x.name === t.name)!;
    return [
      { name: t.name, before: t.size, after: other.size, marginBefore: t.margin, marginAfter: other.margin },
    ];
  });
  const x = left.observation,
    y = right.observation;
  const sameField = !!(x && y && !x.target.startsWith('0x') && x.target === y.target && x.size === y.size);
  return {
    left,
    right,
    tasks,
    sameField,
    summary: left.elf + ' → ' + right.elf + ' · ' + tasks.length + ' matched tasks',
    basis:
      'unique task name; symbolic field path and byte width. Raw addresses are not cross-image identities.',
  };
}
