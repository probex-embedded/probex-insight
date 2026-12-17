// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogDevice } from './cortexEngine';

export interface ImportedCortexTarget {
  id: string;
  packId: string;
  device: CortexCatalogDevice;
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

function targetId(packId: string, device: CortexCatalogDevice) {
  return [
    'pack',
    packId,
    encodeURIComponent(device.vendor),
    encodeURIComponent(device.name),
    encodeURIComponent(device.core),
    encodeURIComponent(device.processor ?? ''),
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

export function registerImportedCortexTarget(packId: string, device: CortexCatalogDevice) {
  load();
  const id = targetId(packId, device);
  const target: ImportedCortexTarget = { id, packId, device: { ...device, packId } };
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
