// SPDX-License-Identifier: BSD-3-Clause
import { importedCortexTarget, refreshCortexTransport } from './cortexPackRegistry';
import type { TauriInternalsLike } from './probeTypes';
import { webCortex, cancelWebCortex, type WebCortexExchange } from './webCortex';
import type { FlashProgress } from './flashProgrammer';

export interface CortexBoard {
  name: string;
  part: string;
  aliases: string;
}

export interface GenericFlashloader {
  secure?: boolean;
  scratch?: number | null;
  ram?: [number, number][];
  ap: number;
  erased: number;
  part: number;
  device: string;
  core: string;
  base: number;
  size: number;
  regions: [number, number][];
}

export interface CortexCatalogBank {
  flashloader?: { Ok: GenericFlashloader } | { Err: string };
  debugPatch?: { part: number; codeStart?: number; regions: [number, number][] };
  boards?: CortexBoard[];
  name: string;
  start: number;
  size: number | null;
  default: boolean;
  autoSelect?: boolean;
  physicalStart?: number;
  boardProfile?: string;
  securityStates?: string[];
  jtagBypassIrBits?: number;
}

export interface CortexCatalogDevice {
  debugCores?: Array<Pick<CortexCatalogDevice, 'core' | 'processor' | 'ap' | 'hasScript' | 'canSkipScriptOnPassiveAttach'> & {coreProfile?: CortexCatalogDevice['coreProfile']}>;
  /** Set only on a board selection, with banks restricted to that board. */
  board?: CortexBoard;
  vendor: string;
  family: string;
  name: string;
  core: string;
  processor: string | null;
  jtagDebug: boolean | null;
  jtagBypassIrBits?: number;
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
  flashRegions?: Array<{ start: number; size: number }>;
  ramRegions?: Array<{ start: number; size: number }>;
  hasScript: boolean;
  hasSwoSequence?: boolean;
  swoClockInput?: string;
  /** Built-in setup can be skipped when only polling a running core. */
  canSkipScriptOnPassiveAttach?: boolean;
  hasDfpFlash: boolean;
  supportLevel?: 'verified' | 'model' | 'catalog';
  packId?: string;
}

export interface CortexPackRecord {
  id: string;
  fileName: string;
  size: number;
  deviceCount: number;
  vendors: string[];
  version?: string;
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
  queryTimeoutMs?: number;
  clockHz: number;
  cpuHz?: number;
  ap?: number;
  link?: 'swd' | 'jtag';
  bypassIrBits?: number;
  packId?: string;
  autoFlash?: boolean;
  packBank?: Pick<CortexCatalogBank, 'name' | 'start'>;
  flashBank?: Pick<CortexCatalogBank, 'name' | 'start'>;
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

export const hasNativeCortex = () =>
  typeof (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__?.invoke === 'function';

let builtins: Promise<CortexCatalogDevice[]> | undefined;
const models = new Map<string, Promise<CortexCatalogDevice[]>>();
export function bundledCortexTargets(model?: string) {
  if (model && hasNativeCortex() && !builtins) {
    const cached = models.get(model);
    if (cached) return cached;
    const rows = invoke<CortexCatalogDevice[]>('cortex_bundled_targets', { model })
      .catch(error => { models.delete(model); throw error; });
    models.set(model, rows);
    return rows;
  }
  return builtins ??= (hasNativeCortex() ? invoke<CortexCatalogDevice[]>('cortex_bundled_targets', {}) : webCortex())
    .catch(error => { builtins = undefined; throw error; });
}

// The toolbar, hardware panel and reconnect path can race on the same persisted
// target. Every caller must see the refreshed capability, even if another won.
export async function syncBuiltinTransport(id: string) {
  const rows = await bundledCortexTargets(importedCortexTarget(id)?.device.name);
  refreshCortexTransport(id, rows);
}

export function filterCortexTargets(devices: CortexCatalogDevice[], query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  if (!words[0]) return devices;
  return devices.filter(d => {
    const key = [d.name, d.family, d.vendor, d.core, d.processor, 'AP' + d.ap].join(' ').toLowerCase();
    return words.every(word => key.includes(word));
  });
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

export function deleteCortexPack(id: string) {
  return invoke<void>('cortex_pack_delete', { id });
}

export function searchAllCortexCatalog(query: string, limit = 100) {
  return invoke<CortexCatalogDevice[]>('cortex_catalog_search_all', { query, limit });
}

export interface CortexProgramProgress {
  kind: 'stage' | 'bytes' | 'message' | 'done' | 'error';
  stage?: string;
  current: number;
  total: number;
  bytesDone: number;
  message?: string;
}

export function cortexProgramProgress() {
  return invoke<CortexProgramProgress | null>('cortex_program_progress', {});
}

export function cancelCortexProgram() {
  if (cancelWebCortex()) return Promise.resolve();
  return invoke<void>('cortex_cancel_program', {});
}

export interface CortexSecurityViewRegisters {
  msp: number;
  psp: number;
  vtor: number;
  shcsr: number;
  cfsr: number;
  hfsr: number;
  dfsr: number;
  mmfar: number;
  bfar: number;
  afsr: number;
  sfsr?: number;
  sfar?: number;
}

export interface CortexSecurityViewSnapshot {
  cswBefore: number;
  secure: CortexSecurityViewRegisters;
  nonSecure: CortexSecurityViewRegisters;
  currentSecurity?: 'secure' | 'non-secure';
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
    sessionId, clockHz, ap, apBase: apBase ?? null, transport,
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

export interface CortexProgramOptions {
  webExchange?: WebCortexExchange;
  onProgress?: (progress: FlashProgress) => void;
  resolveQuery?: (query: CortexPendingQuery) => Promise<number | null>;
}

function toFlashProgress(progress: CortexProgramProgress, bytesTotal: number): FlashProgress {
  const stageName = progress.stage?.toLowerCase() ?? '';
  let stage: FlashProgress['stage'] = 'halt';
  if (progress.kind === 'error') stage = 'error';
  else if (progress.kind === 'done') stage = 'done';
  else if (stageName === 'erase') stage = 'erase';
  else if (stageName === 'program') stage = 'program';
  else if (stageName === 'verify') stage = 'verify';
  const stagePercent = progress.total > 0
    ? Math.min(100, Math.round((progress.current / progress.total) * 100))
    : 0;
  const bytePercent = bytesTotal > 0
    ? Math.min(100, Math.round((progress.bytesDone / bytesTotal) * 100))
    : 0;
  const percent = stage === 'done'
    ? 100
    : stage === 'error'
      ? 0
      : stage === 'program'
        ? Math.max(stagePercent, bytePercent)
        : stagePercent;
  const stageMessage =
    progress.message ??
    (progress.kind === 'bytes'
      ? `${stage || 'program'} · ${progress.bytesDone} B`
      : progress.stage ?? 'Preparing');
  return {
    stage,
    percent,
    bytesDone: progress.bytesDone,
    bytesTotal: Math.max(bytesTotal, progress.bytesDone),
    speedKBps: 0,
    crc32: 0,
    message: stageMessage,
  };
}

export function pollCortexQueries(resolveQuery = askUserForQuery) {
  let stopped = false;
  let answering = false;
  let handledQueryId: number | undefined;
  const queryTimer = globalThis.setInterval(() => {
    if (stopped || answering) return;
    void pendingCortexQuery()
      .then(async (query) => {
        if (!query || stopped || query.id === handledQueryId) return;
        handledQueryId = query.id;
        answering = true;
        try {
          let value: number | null = null;
          try {
            value = await resolveQuery(query);
          } catch {
            value = null;
          }
          if (!stopped) await answerCortexQuery(query.id, value).catch(() => undefined);
        } finally {
          answering = false;
        }
      })
      .catch(() => {
        answering = false;
      });
  }, 150);

  return () => {
    stopped = true;
    globalThis.clearInterval(queryTimer);
  };
}

/**
 * The caller must hold the programming lease and release its old transport.
 * DFP scripts may pause inside the engine waiting for a user choice; poll those
 * queries and programming progress while the engine command is pending.
 */
export async function programWithCortexEngine(
  request: CortexProgramRequest,
  options: CortexProgramOptions = {},
) {
  let stopped = false;

  const totalBytes = request.segments.reduce((sum, segment) => sum + segment.data.length, 0);

  if (options.webExchange) {
    if (request.packId !== undefined) throw Error('Imported DFP programming requires Desktop USB');
    await webCortex({
      request, exchange: options.webExchange,
      query: options.resolveQuery ?? askUserForQuery,
      progress: value => options.onProgress?.(toFlashProgress(value, totalBytes)),
    });
    return;
  }
  const stopQueries = pollCortexQueries(options.resolveQuery);
  let lastProgress = '';
  const progressTimer = globalThis.setInterval(() => {
    if (stopped) return;
    void cortexProgramProgress()
      .then((progress) => {
        if (!progress || stopped) return;
        const key = JSON.stringify(progress);
        if (key === lastProgress) return;
        lastProgress = key;
        options.onProgress?.(toFlashProgress(progress, totalBytes));
      })
      .catch(() => undefined);
  }, 150);

  try {
    return await invoke<void>('cortex_program', { request });
  } finally {
    stopped = true;
    stopQueries();
    globalThis.clearInterval(progressTimer);
  }
}
