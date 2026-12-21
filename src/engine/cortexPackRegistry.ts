// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogBank, CortexCatalogDevice } from './cortexEngine';

// Installed pack ids are SHA-256 digests. This local source key is never
// sent to the native pack resolver or interpreted as a file name.
export const BUILTIN_CORTEX = 'builtin';

export type CortexSecurityState = 'disabled' | 'secure' | 'non-secure';

export interface ImportedCortexTarget {
  id: string;
  packId: string;
  device: CortexCatalogDevice;
  autoFlash?: boolean;
  flashBank?: CortexCatalogBank;
  cores?: readonly [number, string][];
  securityState?: CortexSecurityState;
  supportPath?: string;
  imagePath?: string;
  swdTargetSel?: number;
}

/** Manual AP list: selected processor first, then the requested extra APs. */
export function manualImportedCores(
  selected: CortexCatalogDevice,
  aps: number[],
): [number, string][] {
  const ordered = [selected.ap, ...aps.filter((ap) => ap !== selected.ap)];
  if (!ordered.every((ap) => Number.isInteger(ap) && ap >= 0 && ap <= 255)) return [];
  return ordered.map((ap): [number, string] => [
    ap,
    ap === selected.ap
      ? `${selected.processor ?? selected.core} · ${selected.name} (AP${ap})`
      : `AP${ap} · ${selected.name}`,
  ]);
}

/** Put the selected processor first, then expose sibling processors by AP. */
export function buildImportedCores(
  selected: CortexCatalogDevice,
  siblings: CortexCatalogDevice[],
): [number, string][] {
  const group = siblings.filter(device => device.vendor === selected.vendor && device.name === selected.name &&
    device.packId === selected.packId);
  const labels = new Map<number, string>();
  for (const device of [selected, ...(selected.debugCores ?? []), ...group]) {
    if (labels.has(device.ap)) continue;
    const name = device.processor ? `${device.processor} (${device.core})` : device.core;
    const mode = device.ap === selected.ap ? '' : ' · Debug only';
    labels.set(device.ap, `${name} · ${selected.name} (AP${device.ap})${mode}`);
  }
  return [...labels];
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

/** A TrustZone-capable core does not imply that both security views are accessible. */
export function bankMatchesSecurity(device: CortexCatalogDevice, bank: CortexCatalogBank, state?: CortexSecurityState) {
  if (!state) return false;
  return bank.securityStates?.includes(state) ?? (state === 'disabled' || device.coreProfile.trustZone !== 'optional');
}

/** Route only within the selected AP and security state. */
export function automaticBanks(device: CortexCatalogDevice, state?: CortexSecurityState) {
  if (!state) return [];
  const banks = device.banks.filter(bank => bank.autoSelect && bank.size && !bank.jtagBypassIrBits &&
    bankMatchesSecurity(device, bank, state)).sort((a, b) => a.start - b.start);
  if (banks.length < 2) return [];
  const physical = (bank: CortexCatalogBank) => bank.physicalStart ?? bank.start;
  if (banks.some((bank, i) => i > 0 && banks[i - 1]!.start + banks[i - 1]!.size! > bank.start)) return [];
  // Explicitly declared alternate windows may be selected individually by address.
  // The image planner still rejects use of both aliases in the same operation.
  if (device.coreProfile.trustZone === 'optional' && banks.every(bank =>
    bank.securityStates?.includes(state) && physical(bank) === physical(banks[0]!) && bank.size === banks[0]!.size)) {
    return banks;
  }
  // A program bank can be combined with either view of a data bank.
  return banks.some(a => banks.some(b => physical(a) + a.size! <= physical(b))) ? banks : [];
}

export function registerImportedCortexTarget(
  packId: string,
  device: CortexCatalogDevice,
  securityState?: CortexSecurityState,
  paths: { autoFlash?: boolean; flashBank?: CortexCatalogBank; supportPath?: string; imagePath?: string; swdTargetSel?: number } = {},
  cores?: readonly [number, string][],
) {
  load();
  let base = targetId(packId, device, securityState);
  if (device.board) {
    const { name, part } = device.board;
    if (packId !== BUILTIN_CORTEX || !device.banks.length ||
        device.banks.some(bank => !bank.boards?.some(b => b.name === name && b.part === part))) {
      throw Error('Flash algorithm does not match this board');
    }
    base += ':board-' + encodeURIComponent(name) + ':' + encodeURIComponent(part);
  }
  let flashBank: CortexCatalogBank | undefined;
  if (paths.autoFlash) {
    if (paths.flashBank || !automaticBanks(device, securityState).length)
      throw Error('Automatic Flash routing requires distinct compatible banks');
    base += ':flash-auto';
  } else if (packId === BUILTIN_CORTEX || paths.flashBank) {
    const selected = paths.flashBank ?? (device.banks.length === 1 ? device.banks[0] : undefined);
    flashBank = device.banks.find(b => b.name === selected?.name && b.start === selected.start);
    if (!flashBank?.size || !securityState || !bankMatchesSecurity(device, flashBank, securityState))
      throw Error('Choose a compatible Flash algorithm and security state');
    base += ':flash-' + flashBank.start.toString(16) + ':' + encodeURIComponent(flashBank.name);
  }
  const id = paths.swdTargetSel === undefined ? base : base + ':swd-' + paths.swdTargetSel.toString(16);
  const target: ImportedCortexTarget = {
    id, packId, device: { ...device, packId }, cores, securityState, flashBank, autoFlash: paths.autoFlash,
    supportPath: paths.supportPath, imagePath: paths.imagePath, swdTargetSel: paths.swdTargetSel,
  };
  // Re-selecting an older target must keep it in the persisted recent list.
  targets.delete(id);
  targets.set(id, target);
  persist();
  return target;
}

export function importedCortexTarget(id: string | undefined) {
  if (!id || !id.startsWith('pack:')) return undefined;
  load();
  return targets.get(id);
}

// Older persisted selections collapsed missing JTAG metadata to false.
// Refresh the corresponding memory map too, without replacing the selected
// board, Flash bank, manual cores or imported pack settings.
export function refreshCortexTransport(id: string, rows: CortexCatalogDevice[]) {
  const target = importedCortexTarget(id);
  if (target?.packId !== BUILTIN_CORTEX) return false;
  const d = target.device;
  const row = rows.find(r => r.vendor === d.vendor && r.name === d.name && r.core === d.core &&
    r.processor === d.processor && r.ap === d.ap);
  if (!row) return false;
  const bank = target.flashBank;
  const current = bank && row.banks.find(b => b.start === bank.start && b.name === bank.name);
  const sameMap = (a = d.ramRegions ?? [], b = row.ramRegions ?? []) =>
    a.length === b.length && a.every((r, i) => r.start === b[i]!.start && r.size === b[i]!.size);
  if (sameMap() && sameMap(d.flashRegions ?? [], row.flashRegions ?? []) &&
      d.jtagDebug === row.jtagDebug && d.jtagBypassIrBits === row.jtagBypassIrBits &&
      (!current || bank?.jtagBypassIrBits === current.jtagBypassIrBits)) return false;
  target.device = { ...d, jtagDebug: row.jtagDebug, jtagBypassIrBits: row.jtagBypassIrBits,
    ramRegions: row.ramRegions, flashRegions: row.flashRegions };
  if (bank && current) target.flashBank = { ...bank, jtagBypassIrBits: current.jtagBypassIrBits };
  persist();
  return true;
}

export function importedCortexTargets() {
  load();
  return [...targets.values()];
}

/** Drop remembered targets whose DFP pack was deleted or replaced. */
export function pruneImportedCortexTargets(validPackIds: Iterable<string>) {
  load();
  const valid = new Set([BUILTIN_CORTEX, ...validPackIds]);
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
