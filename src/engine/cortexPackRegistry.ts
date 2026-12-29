// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogBank, CortexCatalogDevice } from './cortexEngine';

// Installed pack ids are SHA-256 digests. This local source key is never
// sent to the native pack resolver or interpreted as a file name.
export const BUILTIN_CORTEX = 'builtin';

export type CortexSecurityState = 'disabled' | 'secure' | 'non-secure';

// The built-in Pico 2 Boot ROM algorithm requires the Secure MEM-AP view.
export function defaultCortexSecurity(device?: CortexCatalogDevice): CortexSecurityState | '' {
  if (device?.vendor !== 'RaspberryPi' || device.name !== 'Pico2-RP2350' ||
      device.coreProfile.trustZone !== 'optional' || device.banks.length !== 1) return '';
  const states = device.banks[0]?.securityStates;
  return states?.length === 1 && states[0] === 'secure' ? 'secure' : '';
}

export interface ImportedCortexTarget {
  id: string;
  packId: string;
  device: CortexCatalogDevice;
  autoFlash?: boolean;
  debugOnly?: boolean;
  flashBank?: CortexCatalogBank;
  cores?: readonly [number, string][];
  securityState?: CortexSecurityState;
  supportPath?: string;
  imagePath?: string;
  swdTargetSel?: number;
}

// Passive attach is allowed only if every required script can be skipped.
export function requiresCortexHalt(target: ImportedCortexTarget | undefined) {
  if (!target) return false;
  const { device, packId, supportPath, imagePath, securityState } = target;
  if (securityState === 'secure' || securityState === 'non-secure') return true;
  if (!device.hasScript && !device.debugCores?.some(core => core.hasScript)) return false;
  return packId !== BUILTIN_CORTEX || !!supportPath || !!imagePath ||
    (!!device.hasScript && !device.canSkipScriptOnPassiveAttach) ||
    !!device.debugCores?.some(core => core.hasScript && !core.canSkipScriptOnPassiveAttach);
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
  paths: { debugOnly?: boolean; autoFlash?: boolean; flashBank?: CortexCatalogBank; supportPath?: string; imagePath?: string; swdTargetSel?: number } = {},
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
  if (paths.debugOnly) {
    if (paths.flashBank || paths.autoFlash || !securityState ||
        (securityState !== 'disabled' && device.coreProfile.trustZone !== 'optional'))
      throw Error('Invalid debug-only security or Flash selection');
    base += ':debug';
  } else if (paths.autoFlash) {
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
    id, packId, device: { ...device, packId }, cores, securityState, flashBank, autoFlash: paths.autoFlash, debugOnly: paths.debugOnly,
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

/** A board may not use chip-wide automatic routing when it excludes an automatic bank. */
export function boardScopedBanks(device: CortexCatalogDevice, banks: CortexCatalogBank[]) {
  return device.banks.some(b => b.autoSelect && !banks.includes(b))
    ? banks.map(b => ({ ...b, autoSelect: false })) : banks;
}

const refreshed = new WeakMap<ImportedCortexTarget, CortexCatalogDevice>();

/** Rebind a saved selection to the current directory; never substitute a different algorithm. */
export function refreshCortexTransport(id: string, rows: CortexCatalogDevice[]) {
  const target = importedCortexTarget(id);
  if (target?.packId !== BUILTIN_CORTEX) return false;
  const saved = target.device;
  const row = rows.find(r => !r.packId && r.vendor === saved.vendor && r.name === saved.name &&
    r.core === saved.core && r.processor === saved.processor && r.ap === saved.ap);
  if (row && refreshed.get(target) === row) return false;

  const invalidate = () => {
    targets.delete(id);
    persist();
    return true;
  };
  if (!row) return invalidate();
  let banks = row.banks;
  const board = saved.board;
  if (board) {
    banks = boardScopedBanks(row, banks.filter(b => b.size && b.securityStates?.length &&
      b.boards?.some(v => v.name === board.name && v.part === board.part)));
  }
  const device = { ...row, ...(board ? { board } : {}), banks, packId: BUILTIN_CORTEX };
  const sameBank = (a: CortexCatalogBank, b: CortexCatalogBank) => a.name === b.name && a.start === b.start;
  const state = target.securityState;
  const bank = target.flashBank && banks.find(b => sameBank(b, target.flashBank!));
  if (target.debugOnly) {
    if (target.flashBank || target.autoFlash || !state || (board && !banks.length) ||
        (state !== 'disabled' && device.coreProfile.trustZone !== 'optional')) return invalidate();
  } else if (target.autoFlash) {
    const before = automaticBanks(saved, state);
    const after = automaticBanks(device, state);
    if (!after.length || before.length !== after.length ||
        !before.every((b, i) => sameBank(b, after[i]!))) return invalidate();
  } else if (!bank?.size || !bankMatchesSecurity(device, bank, state)) {
    return invalidate();
  }

  refreshed.set(target, row);
  if (JSON.stringify(saved) === JSON.stringify(device) && JSON.stringify(target.flashBank) === JSON.stringify(bank)) return false;
  target.device = device;
  target.flashBank = bank;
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
