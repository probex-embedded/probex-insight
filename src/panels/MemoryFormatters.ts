// SPDX-License-Identifier: BSD-3-Clause
import type { MemoryRegionSlice } from '../types/debugger';

export type MemoryWordFormat = 'u8' | 'u16' | 'u32' | 'f32';

export function formatU16(b0: number, b1: number, littleEndian: boolean): string {
  const v = littleEndian ? b0 | (b1 << 8) : (b0 << 8) | b1;
  return (v & 0xffff).toString(16).padStart(4, '0');
}

export function formatWord32(
  bytes: readonly number[],
  format: 'u32' | 'f32',
  littleEndian: boolean
): string {
  const buf = new ArrayBuffer(4);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < 4; i++) u8[i] = (bytes[i] ?? 0) & 0xff;
  const dv = new DataView(buf);
  if (format === 'f32') {
    const f = dv.getFloat32(0, littleEndian);
    if (!Number.isFinite(f)) return String(f);
    const abs = Math.abs(f);
    if (abs >= 1e5 || (abs > 0 && abs < 1e-3)) return f.toExponential(2);
    return f.toFixed(3);
  }
  return dv.getUint32(0, littleEndian).toString(16).padStart(8, '0');
}

export function parseMemoryAddressInput(
  raw: string,
  symbols?: ReadonlyArray<{ name: string; value: number }>,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Prefer an exact symbol such as "adc". Prefix with 0x to force a numeric address.
  if (!/^0x/i.test(trimmed)) {
    const exact = symbols?.find(s => s.name === trimmed);
    if (exact) return Number.isInteger(exact.value) && exact.value >= 0 && exact.value <= 0xffffffff
      ? exact.value : null;
  }
  const hex = trimmed.replace(/^0x/i, '');
  if (/^[0-9a-f](?:_?[0-9a-f]){0,7}$/i.test(hex)) return parseInt(hex.replace(/_/g, ''), 16);
  return null;
}

const PAGE_SIZE = 256;

export function readMemoryByte(
  address: number,
  cache: ReadonlyMap<number, MemoryRegionSlice | null>,
  primary: MemoryRegionSlice | null,
  regions: readonly MemoryRegionSlice[],
) {
  const from = (slice: MemoryRegionSlice | null | undefined) => {
    if (!slice) return;
    const val = slice.data[address - slice.baseAddr];
    if (val !== undefined) return { val, writable: slice.writable, valid: true };
  };
  // The controller can publish newer, unaligned data while a page is cached.
  const hit = from(primary) ?? from(cache.get((address & ~(PAGE_SIZE - 1)) >>> 0));
  if (hit) return hit;
  for (const region of regions) {
    const result = from(region);
    if (result) return result;
  }
  return { val: 0, writable: false, valid: false };
}

export function computeVisibleMemoryPages(
  baseAddr: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  pageSize = PAGE_SIZE,
  prefetchPages = 1,
): number[] {
  if (rowHeight <= 0 || pageSize <= 0 || (pageSize & (pageSize - 1)) !== 0) return [];
  const base = baseAddr >>> 0;
  const firstRow = Math.max(0, Math.floor(Math.max(0, scrollTop) / rowHeight));
  const visibleRows = Math.max(16, Math.ceil(Math.max(rowHeight, viewportHeight) / rowHeight));
  const startAddr = base + firstRow * 16;
  if (startAddr >= 0x100000000) return [];
  const endAddr = Math.min(0x100000000, base + (firstRow + visibleRows) * 16 + prefetchPages * pageSize);
  const mask = ~(pageSize - 1);
  const minPage = (base & mask) >>> 0;
  const rawFirstPage = (startAddr & mask) >>> 0;
  const firstPage = Math.max(minPage, rawFirstPage - prefetchPages * pageSize) >>> 0;
  const lastPage = (Math.max(startAddr, endAddr - 1) & mask) >>> 0;
  const pages: number[] = [];
  for (let addr = firstPage; addr <= lastPage && addr < 0x100000000; addr += pageSize) {
    pages.push(addr >>> 0);
    if (addr + pageSize > 0x100000000) break;
  }
  return pages;
}
