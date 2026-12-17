// SPDX-License-Identifier: BSD-3-Clause
import { create } from 'zustand';

export type RecordEntry = {
  id: string;
  started: number;
  purpose: string;
  action: string;
  result: string;
  category: string;
  target: string;
  elf: string;
  image?: string;
  stopId?: string;
  pc?: string;
  elapsed: number;
  failed: boolean;
  evidence?: string;
  details?: string;
  comparison?: { images: string; tasks: ReturnType<typeof import('./mcpStudy').compareEvidence>['tasks'] };
};
const key = 'probex.investigations.v1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validComparison(value: unknown): boolean {
  if (!isRecord(value) || typeof value.images !== 'string' || !Array.isArray(value.tasks)) return false;
  return value.tasks.every(
    (task) =>
      isRecord(task) &&
      typeof task.name === 'string' &&
      [task.before, task.after, task.marginBefore, task.marginAfter].every(
        (v) => v === undefined || v === null || typeof v === 'number',
      ),
  );
}

// Persisted evidence is plain localStorage JSON. Drop malformed or tampered
// entries at load time so the investigation view never renders broken rows.
export function parseEvidenceRows(raw: unknown): RecordEntry[] {
  if (!Array.isArray(raw)) return [];
  const rows: RecordEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (
      typeof item.id !== 'string' ||
      typeof item.started !== 'number' ||
      !Number.isFinite(item.started) ||
      typeof item.purpose !== 'string' ||
      typeof item.action !== 'string' ||
      typeof item.result !== 'string' ||
      typeof item.category !== 'string' ||
      typeof item.target !== 'string' ||
      typeof item.elf !== 'string' ||
      typeof item.elapsed !== 'number' ||
      !Number.isFinite(item.elapsed) ||
      typeof item.failed !== 'boolean' ||
      !['image', 'stopId', 'pc', 'evidence', 'details'].every(
        (field) => item[field] === undefined || typeof item[field] === 'string',
      )
    )
      continue;
    if (item.comparison !== undefined && !validComparison(item.comparison)) continue;
    const entry: RecordEntry = {
      id: item.id,
      started: item.started,
      purpose: item.purpose,
      action: item.action,
      result: item.result,
      category: item.category,
      target: item.target,
      elf: item.elf,
      elapsed: item.elapsed,
      failed: item.failed,
    };
    if (typeof item.image === 'string') entry.image = item.image;
    if (typeof item.stopId === 'string') entry.stopId = item.stopId;
    if (typeof item.pc === 'string') entry.pc = item.pc;
    if (typeof item.evidence === 'string') entry.evidence = item.evidence;
    if (typeof item.details === 'string') entry.details = item.details;
    if (item.comparison !== undefined)
      entry.comparison = item.comparison as unknown as RecordEntry['comparison'];
    rows.push(entry);
    if (rows.length >= 512) break;
  }
  return rows;
}

function load(): RecordEntry[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return parseEvidenceRows(rows);
  } catch {
    return [];
  }
}
export const useEvidence = create<{ rows: RecordEntry[]; error: boolean }>(() => ({
  rows: load(),
  error: false,
}));
export function archive(entry?: RecordEntry) {
  const rows = entry ? [entry, ...useEvidence.getState().rows].slice(0, 512) : [];
  useEvidence.setState({ rows });
  try {
    if (entry) localStorage.setItem(key, JSON.stringify(rows));
    else localStorage.removeItem(key);
    useEvidence.setState({ error: false });
  } catch {
    useEvidence.setState({ error: true });
  }
}
export function snapshotDetails(reply: object) {
  // Keep evidence, never authorization headers or transient watchpoint tokens.
  const { token, ...facts } = reply as Record<string, unknown>;
  if ('stacks' in facts || 'sameField' in facts) {
    const {
      evidenceId,
      stopId,
      image,
      reason,
      runningMs,
      health,
      context,
      writer,
      events,
      tasks,
      sameField,
      ...rest
    } = facts;
    return JSON.stringify(
      {
        evidenceId,
        stopId,
        image,
        reason,
        runningMs,
        health,
        context,
        writer,
        events,
        tasks,
        sameField,
        ...rest,
      },
      null,
      2,
    ).slice(0, 16384);
  }
  return JSON.stringify(facts, null, 2).slice(0, 4096);
}
export function exportEvidence() {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(useEvidence.getState().rows, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = 'probex-investigation.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
