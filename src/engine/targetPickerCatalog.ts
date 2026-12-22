// SPDX-License-Identifier: BSD-3-Clause
import { wchCatalog, type WchEntry } from './wch';
import type { CatalogTarget } from './chipDatabase';
import type { CortexCatalogDevice } from './cortexEngine';
import { supportedTargets } from './platform';

type Preview = Pick<CortexCatalogDevice, 'vendor' | 'family' | 'name' | 'core' | 'processor' | 'ap' | 'jtagDebug' | 'board'>;
type IndexGroup = Omit<Preview, 'name' | 'board'> & {
  names: string[];
  boards: { device: string; board: NonNullable<Preview['board']>; flashSizeKB: number }[];
};

export type PickerTarget = Pick<CatalogTarget, 'name' | 'family' | 'category' | 'vendor' | 'id' |
  'coreArch' | 'package' | 'cjtag' | 'flashSizeKB'> & {
    preview?: Preview;
    builtin?: CortexCatalogDevice;
    wch?: WchEntry;
  };

// Only the picker sees these keys. A usable pack target must still be
// registered with a processor, AP, security state and Flash algorithm.
export function pickerKey(d: Preview) {
  return JSON.stringify([d.vendor, d.name, d.core, d.processor, d.ap, d.board?.name, d.board?.part]);
}

export function pickerCatalog(devices: CortexCatalogDevice[]) {
  const rows: PickerTarget[] = supportedTargets.filter(t => t.vendor !== 'WCH');
  for (const wch of wchCatalog) {
    rows.push({ id: wch.id, name: wch.name, vendor: 'WCH', category: 'chip', family: wch.family,
      coreArch: wch.core ?? 'RISC-V', package: wch.package, flashSizeKB: 0, wch });
  }
  const boards = new Map<string, CortexCatalogDevice>();
  for (const device of devices) {
    if (device.packId || device.board) continue;
    const banks = device.banks.filter(b => b.size && b.size > 0 && b.securityStates?.length);
    if (!banks.length) continue;
    const d = banks.length === device.banks.length ? device : { ...device, banks };
    const bindings = new Map<string, CortexCatalogDevice>();
    for (const bank of banks) {
      for (const board of bank.boards ?? []) {
        const key = JSON.stringify([board.name, board.part]);
        let variant = bindings.get(key);
        if (!variant) {
          variant = { ...d, board, banks: [] };
          bindings.set(key, variant);
        }
        variant.banks.push(bank);
      }
    }
    // Automatic programming resolves the full device in Rust. Do not offer it
    // if it could route to a region excluded by this board.
    for (const variant of bindings.values()) {
      if (device.banks.some(b => b.autoSelect && !variant.banks.includes(b))) {
        variant.banks = variant.banks.map(b => ({ ...b, autoSelect: false }));
      }
      // A board part can list several synonymous catalog profiles. Collapse
      // only the same part, core, AP and Flash configuration.
      const key = JSON.stringify([d.vendor, variant.board!.name, variant.board!.part,
        d.core, d.processor, d.ap, variant.banks.map(b => [b.name, b.start, b.size, b.boardProfile, b.securityStates])]);
      if (!boards.has(key) || d.name === variant.board!.part) boards.set(key, variant);
    }
    rows.push(pickerEntry(d, 0));
  }
  for (const d of boards.values()) {
    rows.push(pickerEntry(d, d.banks.length === 1 ? d.banks[0]!.size! / 1024 : 0));
  }
  return rows.map(searchRow);
}

export function pickerEntry(device: Preview | CortexCatalogDevice, flashSizeKB: number): PickerTarget {
  const { vendor, family, core, processor, board, ap } = device;
  return {
    id: pickerKey(device), vendor, family, flashSizeKB,
    ...('banks' in device ? { builtin: device } : { preview: device }),
    category: board ? 'board' : 'chip',
    name: board?.name ?? device.name,
    coreArch: board ? processor || core : core,
    package: board ? board.part : (processor || core) + ' · AP' + ap,
  };
}

export function searchRow(target: PickerTarget) {
  const device = target.builtin ?? target.preview;
  return { target, text: [target.vendor, target.family, target.name, target.coreArch, target.package,
    target.wch?.aliases, device?.board?.aliases, device?.name, device?.core,
    device ? 'AP' + device.ap : target.id].join(' ').toLowerCase() };
}

// Share repeated processor metadata across models. Only the engine supplies
// actual banks, memory maps and debug capabilities when a target is selected.
export function buildPickerIndex(rows: ReturnType<typeof pickerCatalog>) {
  const groups = new Map<string, IndexGroup>();
  for (const { target } of rows) {
    const d = target.builtin;
    if (!d) continue;
    const { vendor, family, core, processor, ap, jtagDebug } = d;
    const key = JSON.stringify([vendor, family, core, processor, ap, jtagDebug]);
    let group = groups.get(key);
    if (!group) {
      group = { vendor, family, core, processor, ap, jtagDebug, names: [], boards: [] };
      groups.set(key, group);
    }
    if (d.board) group.boards.push({ device: d.name, board: d.board, flashSizeKB: target.flashSizeKB });
    else group.names.push(d.name);
  }
  return [...groups.values()];
}

export function pickerGroups(rows: ReturnType<typeof pickerCatalog>, query: string, preferred: 'chip' | 'board') {
  const words = query.toLowerCase().trim().split(/\s+/);
  const groups = { chip: new Map<string, PickerTarget[]>(), board: new Map<string, PickerTarget[]>() };
  const counts = { chip: 0, board: 0 };
  for (const { target, text } of rows) {
    if (!words.every(word => text.includes(word))) continue;
    const map = groups[target.category];
    const list = map.get(target.vendor);
    if (list) list.push(target);
    else map.set(target.vendor, [target]);
    counts[target.category]++;
  }
  const other = preferred === 'chip' ? 'board' : 'chip';
  const category = words[0] && !counts[preferred] && counts[other] ? other : preferred;
  return { category, counts, vendors: groups[category] };
}
