// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogDevice } from './cortexEngine';
import index from './cortexPickerIndex.json';
import { pickerCatalog, pickerEntry, pickerGroups, searchRow, type PickerTarget } from './targetPickerCatalog';

type Category = PickerTarget['category'];
const local = pickerCatalog([]);
const counts = { chip: 0, board: 0 };
const vendors = { chip: new Map<string, number>(), board: new Map<string, number>() };
const cache = new Map<string, ReturnType<typeof pickerCatalog>>();
let searchable: ReturnType<typeof pickerCatalog> | undefined;

function add(category: Category, vendor: string, n: number) {
  if (!n) return;
  const map = vendors[category];
  map.set(vendor, (map.get(vendor) ?? 0) + n);
  counts[category] += n;
}

for (const { target } of local) add(target.category, target.vendor, 1);
for (const group of index) {
  add('chip', group.vendor, group.names.length);
  add('board', group.vendor, group.boards.length);
}

// Opening the dialog only materializes the current vendor. Searches reuse
// those same rows, including native ST targets alongside the Cortex entries.
function vendorRows(vendor: string) {
  const cached = cache.get(vendor);
  if (cached) return cached;
  const rows = local.filter(row => row.target.vendor === vendor);
  for (const group of index) {
    if (group.vendor !== vendor) continue;
    const { names, boards, ...profile } = group;
    for (const name of names) rows.push(searchRow(pickerEntry({ ...profile, name }, 0)));
    for (const { device, board, flashSizeKB } of boards) {
      rows.push(searchRow(pickerEntry({ ...profile, name: device, board }, flashSizeKB)));
    }
  }
  cache.set(vendor, rows);
  return rows;
}

export function pickerDirectory(query: string, preferred: Category) {
  if (!query.trim()) {
    return {
      category: preferred, counts, vendors: vendors[preferred],
      targets: (vendor: string) => vendorRows(vendor).filter(r => r.target.category === preferred).map(r => r.target),
    };
  }
  searchable ??= [...new Set([...vendors.chip.keys(), ...vendors.board.keys()])].flatMap(vendorRows);
  const matches = pickerGroups(searchable, query, preferred);
  return {
    category: matches.category, counts: matches.counts,
    vendors: new Map(Array.from(matches.vendors, ([name, targets]) => [name, targets.length])),
    targets: (vendor: string) => matches.vendors.get(vendor) ?? [],
  };
}

const resolved = new WeakMap<CortexCatalogDevice[], Map<string, Map<string, CortexCatalogDevice>>>();
export function resolvePickerDevice(devices: CortexCatalogDevice[], vendor: string, id: string) {
  let cache = resolved.get(devices);
  if (!cache) resolved.set(devices, cache = new Map());
  let entries = cache.get(vendor);
  if (!entries) {
    entries = new Map();
    for (const { target } of pickerCatalog(devices.filter(d => d.vendor === vendor))) {
      if (target.builtin) entries.set(target.id, target.builtin);
    }
    cache.set(vendor, entries);
  }
  return entries.get(id);
}
