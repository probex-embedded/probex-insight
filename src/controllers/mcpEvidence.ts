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
function load(): RecordEntry[] {
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(rows) ? rows : [];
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
