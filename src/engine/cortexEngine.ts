// SPDX-License-Identifier: BSD-3-Clause
import type { TauriInternalsLike } from './probeTypes';

export interface CortexCatalogBank {
  name: string;
  start: number;
  size: number | null;
  default: boolean;
}

export interface CortexCatalogDevice {
  vendor: string;
  family: string;
  name: string;
  core: string;
  processor: string | null;
  jtagDebug: boolean | null;
  ap: number;
  coreProfile: {
    name: string;
    architecture: string;
    trustZone: 'no' | 'optional' | 'yes' | 'unknown';
    fpu: 'no' | 'optional' | 'yes' | 'unknown';
    dsp: 'no' | 'optional' | 'yes' | 'unknown';
    helium: 'no' | 'optional' | 'yes' | 'unknown';
    cache: 'no' | 'optional' | 'yes' | 'unknown';
    dataWatchpoints: 'none' | 'limited' | 'full' | 'unknown';
    cpuidPart: number | null;
  };
  banks: CortexCatalogBank[];
  hasScript: boolean;
  hasDfpFlash: boolean;
  packId?: string;
}

export interface CortexPackRecord {
  id: string;
  fileName: string;
  size: number;
  deviceCount: number;
  vendors: string[];
}

export interface CortexPendingQuery {
  id: number;
  kind: 'choices' | 'value';
  message: string;
  choices: number[];
  defaultValue: number | null;
  deadlineMs: number;
}

export interface CortexProgramRequest {
  sessionId: number;
  deviceName: string;
  vendor?: string;
  core?: string;
  processor?: string | null;
  securityState?: 'disabled' | 'secure' | 'non-secure';
  swdTargetSel?: number;
  clockHz: number;
  cpuHz?: number;
  ap?: number;
  link?: 'swd' | 'jtag';
  bypassIrBits?: number;
  packId?: string;
  imagePath?: string;
  supportPath?: string;
  ramStart?: number;
  ramSize?: number;
  stackBytes?: number;
  segments: Array<{ address: number; data: number[] }>;
}

function invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const internals = (globalThis as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike })
    .__TAURI_INTERNALS__;
  if (!internals) return Promise.reject(new Error('The Cortex engine is available in Desktop only'));
  return internals.invoke<T>(command, args);
}

export function searchCortexCatalog(query: string, limit = 100, packId?: string) {
  return invoke<CortexCatalogDevice[]>('cortex_catalog_search', { query, limit, packId });
}

/** Opens a native picker, validates the pack with the engine and caches it by hash. */
export function importCortexPack() {
  return invoke<CortexPackRecord | null>('cortex_pack_import', {});
}

export function listCortexPacks() {
  return invoke<CortexPackRecord[]>('cortex_pack_list', {});
}

export interface CortexSecurityViewSnapshot {
  cswBefore: number;
  secure: { msp: number; psp: number; vtor: number };
  nonSecure: { msp: number; psp: number; vtor: number };
}

/** The caller holds the programming lease, has halted the core and chose the AP. */
export function readCortexSecurityViews(
  sessionId: number,
  clockHz: number,
  ap: number,
  transport: 'swd' | 'jtag' = 'swd',
  apBase?: number,
) {
  return invoke<CortexSecurityViewSnapshot>('cortex_security_snapshot', {
    sessionId, clockHz, ap, apBase, transport,
  });
}

export function pickCortexSupportDirectory() {
  return invoke<string | null>('cortex_pick_support_directory', {});
}

export function pickCortexImageFile() {
  return invoke<string | null>('cortex_pick_image_file', {});
}

export function pendingCortexQuery() {
  return invoke<CortexPendingQuery | null>('cortex_query_pending', {});
}

export function answerCortexQuery(id: number, value: number | null) {
  return invoke<void>('cortex_query_answer', { id, value });
}

function parseQueryNumber(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const value = /^0x[0-9a-f]+$/i.test(text) ? Number.parseInt(text.slice(2), 16) : Number(text);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function askUserForQuery(query: CortexPendingQuery): Promise<number | null> {
  const options = query.kind === 'choices'
    ? `\n\n${query.choices.join(' / ')}`
    : '';
  const initial = query.defaultValue ?? query.choices[0] ?? 0;
  for (;;) {
    const raw = globalThis.prompt(`${query.message}${options}`, String(initial));
    if (raw === null) return null;
    const value = parseQueryNumber(raw);
    if (value !== null) return value;
  }
}

/**
 * The caller must hold the programming lease and release its old transport.
 * DFP scripts may pause inside the engine waiting for a user choice; poll those
 * queries while the engine command is pending.
 */
export async function programWithCortexEngine(request: CortexProgramRequest) {
  let stopped = false;
  let asking = false;
  const timer = globalThis.setInterval(() => {
    if (stopped || asking) return;
    asking = true;
    void pendingCortexQuery()
      .then(async (query) => {
        if (!query || stopped) return;
        const value = await askUserForQuery(query);
        await answerCortexQuery(query.id, value).catch(() => undefined);
      })
      .catch(() => undefined)
      .finally(() => {
        asking = false;
      });
  }, 200);
  try {
    return await invoke<void>('cortex_program', { request });
  } finally {
    stopped = true;
    globalThis.clearInterval(timer);
  }
}
