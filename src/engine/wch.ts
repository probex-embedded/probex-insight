// SPDX-License-Identifier: BSD-3-Clause
import catalog from './wchCatalog.json';
import { decodeFreqBitmapHz, ProbeXDebugTransportKind as Link, type ProbeXDebugTransportRecord } from './probexProtocol';

export const wchCatalog: WchEntry[] = catalog;
export type WchEntry = typeof catalog[number] & {debugOnly?:{idAddress:number;ids:number[]}};
const names = new Set(catalog.map(r => r.name.toLowerCase()));

// Include the old, unqualified CH32V307 project key. Never infer a vendor by part prefix.
export function isWchCatalogId(id?: string) {
  return !!id && (id.toLowerCase().startsWith('wch:') || names.has(id.toLowerCase()));
}

export function wchCapabilities(row: WchEntry, transports?: ProbeXDebugTransportRecord[]) {
  const candidates = row.wire === 'both' ? [Link.WchSdi, Link.WchRvswd]
    : row.wire === 'SDI' ? [Link.WchSdi] : row.wire === 'RVSWD' ? [Link.WchRvswd] : [];
  const links = candidates.flatMap(kind => {
    const records = transports?.filter(t => t.kind === kind && t.available);
    if (records?.length !== 1) return [];
    const record = records[0]!;
    // The generic decoder falls back to maxHz for an empty bitmap. A WCH
    // timing reference must be explicitly advertised, including sub-MHz slots.
    const clocks = decodeFreqBitmapHz(record.freqBitmap).filter(hz =>
      hz <= record.maxHz && record.supportedFrequenciesHz.includes(hz));
    return clocks.length ? [{ kind, clocks }] : [];
  });
  // A pinout and advertised clock do not establish a DM, hart or writable memory map.
  const enabled = !!wchProfile(row.id);
  const reason = !candidates.length ? 'unknown-wire' : !transports ? 'probe-unknown'
    : !links.length ? 'missing-link' : enabled ? 'identity-required' : 'missing-profile';
  return { links, reason, attach: false, debug: enabled && !!links.length, ram: false, flash: false, gdb: false };
}

type Fast = NonNullable<WchEntry['fast']>;
export type WchIsp = NonNullable<WchEntry['isp']>;
type Compact = NonNullable<WchEntry['halfword']>;
export type WchProfile = { hart:number; flashStart:number; wire:string; gprs:number; sector:number; idAddress:number } &
  (WchIsp & {mode:'isp'; core:string; ramStart:number; loaderKB:number; dataTriggers:false} |
   Fast & {mode:'fast'} | Compact & {mode:'halfword'|'buffered'|'shared'; core:string; ramStart:number; loaderKB:number; dataTriggers:false});

export type WchDebugProfile = WchProfile | (NonNullable<WchEntry['debugOnly']> & {
  mode:'debug'; core:string; wire:string; hart:number; gprs:number; dataTriggers:false;
});

export function matchesWchId(p:WchDebugProfile, value:number) {
  if (p.mode === 'isp' || p.mode === 'debug') return p.ids.includes(value);
  // EVT marks the revision nibble x. The low nibble is part of the identity.
  const id = value.toString(16).padStart(8,'0');
  return p.patterns.includes(id) || p.patterns.includes(id.replace(/.(.)$/, 'x$1'));
}
const profiles = new Map<string, WchDebugProfile>();
for (const row of wchCatalog) {
  const p = row.fast;
  const compact = row.buffered ?? row.halfword;
  if (row.debugOnly && row.core && row.wire) {
    profiles.set(row.id, {...row.debugOnly, mode:'debug', wire:row.wire, core:row.core, hart:0, gprs:32, dataTriggers:false});
  } else if (row.shared && row.core && row.wire) {
    profiles.set(row.id, {...row.shared, mode:'shared', wire:row.wire, core:row.core,
      loaderKB:row.shared.codeKB, dataTriggers:false});
  } else if (row.isp && row.core && row.wire) {
    profiles.set(row.id, {...row.isp, mode:'isp', hart:0, flashStart:0, wire:row.wire, core:row.core, gprs:32,
      loaderKB:row.isp.codeKB, dataTriggers:false});
  } else if (compact && row.core && row.wire) {
    profiles.set(row.id, {...compact, hart:0, flashStart:0, mode:row.buffered ? 'buffered' : 'halfword', core:row.core, wire:row.wire,
      ramStart:0x20000000, loaderKB:compact.codeKB, dataTriggers:false});
  } else if (p && row.core === p.core && row.wire === 'both') {
    profiles.set(row.id, {...p, mode:'fast', hart:0, flashStart:0, wire:row.wire, gprs:32, sector:4096, idAddress:0x1ffff704});
  }
}

export function wchProfile(id = '') {
  return profiles.get(id.toLowerCase());
}

export function wchLinks(id: string, records: ProbeXDebugTransportRecord[]) {
  const row = catalog.find(r => r.id === id);
  if (!row || !wchProfile(id)) return [];
  const {links} = wchCapabilities(row, records);
  return links.flatMap(({kind,clocks}) => {
    const record = records.find(t => t.available && t.kind === kind)!;
    return [{...record, supportedFrequenciesHz: clocks}];
  });
}
