// SPDX-License-Identifier: BSD-3-Clause
import type { CatalogTarget } from './chipDatabase';
import type { CortexCatalogDevice } from './cortexEngine';
import { supportedTargets } from './platform';

export type PickerTarget = Pick<CatalogTarget, 'name' | 'family' | 'category' | 'vendor' | 'id' |
  'coreArch' | 'package' | 'cjtag' | 'flashSizeKB'> & { builtin?: CortexCatalogDevice };

// Only the picker sees these keys. A usable pack target must still be
// registered with a processor, AP, security state and Flash algorithm.
export function pickerKey(d: CortexCatalogDevice) {
  return JSON.stringify([d.vendor, d.name, d.core, d.processor, d.ap]);
}

export function pickerCatalog(devices: CortexCatalogDevice[]) {
  const rows: PickerTarget[] = [...supportedTargets];
  for (const d of devices) {
    if (d.packId || !d.banks.length) continue;
    rows.push({
      id: pickerKey(d), vendor: d.vendor, family: d.family, name: d.name, category: 'chip',
      coreArch: d.core, package: [d.processor || d.core, 'AP' + d.ap].join(' · '),
      flashSizeKB: 0, builtin: d,
    });
  }
  return rows.map(target => ({
    target, text: [target.vendor, target.family, target.name, target.coreArch, target.package,
    target.builtin ? '' : target.id].join(' ').toLowerCase(),
  }));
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
