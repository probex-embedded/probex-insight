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

/** The caller must hold the programming lease and release its old transport first. */
export function programWithCortexEngine(request: CortexProgramRequest) {
  return invoke<void>('cortex_program', { request });
}
