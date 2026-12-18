// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogDevice } from './cortexEngine';

export type CortexSecurityState = 'disabled' | 'secure' | 'non-secure';

export interface ImportedCortexTarget {
  id: string;
  packId: string;
  device: CortexCatalogDevice;
  securityState?: CortexSecurityState;
  supportPath?: string;
  imagePath?: string;
  swdTargetSel?: number;
}

const STORAGE_KEY = 'probex-cortex-pack-targets';
const targets = new Map<string, ImportedCortexTarget>();

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function targetId(packId: string, device: CortexCatalogDevice, securityState?: CortexSecurityState) {
  return [
    'pack',
    packId,
    encodeURIComponent(device.vendor),
    encodeURIComponent(device.name),
    encodeURIComponent(device.core),
    encodeURIComponent(device.processor ?? ''),
    String(device.ap),
    securityState ?? '',
  ].join(':');
}

function load() {
  if (targets.size) return;
  try {
    const stored = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '[]') as ImportedCortexTarget[];
    for (const target of stored) {
      if (target?.id && target.packId && target.device?.name) targets.set(target.id, target);
    }
  } catch {
    // A corrupt preference only removes the remembered pack target.
  }
}

function persist() {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify([...targets.values()].slice(-32)));
  } catch {
    // Storage is a convenience; the installed pack remains authoritative.
  }
}

export function registerImportedCortexTarget(
  packId: string,
  device: CortexCatalogDevice,
  securityState?: CortexSecurityState,
  paths: { supportPath?: string; imagePath?: string; swdTargetSel?: number } = {},
) {
  load();
  const id = targetId(packId, device, securityState);
  const target: ImportedCortexTarget = {
    id, packId, device: { ...device, packId }, securityState,
    supportPath: paths.supportPath, imagePath: paths.imagePath, swdTargetSel: paths.swdTargetSel,
  };
  targets.set(id, target);
  persist();
  return target;
}

export function importedCortexTarget(id: string | undefined) {
  if (!id || !id.startsWith('pack:')) return undefined;
  load();
  return targets.get(id);
}

export function importedCortexTargets() {
  load();
  return [...targets.values()];
}

/** Drop remembered targets whose DFP pack was deleted or replaced. */
export function pruneImportedCortexTargets(validPackIds: Iterable<string>) {
  load();
  const valid = new Set(validPackIds);
  let removed = false;
  for (const [id, target] of targets) {
    if (!valid.has(target.packId)) {
      targets.delete(id);
      removed = true;
    }
  }
  if (removed) persist();
  return removed;
}
