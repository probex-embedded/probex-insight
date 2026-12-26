// SPDX-License-Identifier: BSD-3-Clause
import { readScalar, widthOf, scalarType } from './watchTypes';
import { ramPolicy } from './targetMemory';
import { regionsFor } from './targetRegions';
import { findChipById } from './chipDatabase';
import type { WatchValueType } from '../types/debugger';

export function ramRange(chipId: string, address: number, length: number) {
  return !!ramPolicy(chipId, address, length);
}

// Stop at the RAM boundary, even for a pointer to the last word of the bank.
export function ramPageSize(chipId: string, base: number, hart?: number) {
  for (let size = 256; size >= 16; size -= 16) {
    if (ramPolicy(chipId, base, size, hart)) return size;
  }
  return 0;
}

export function defaultRamAddress(chipId: string, hart: number) {
  const regions = regionsFor(chipId);
  if (regions) return regions.find(r => ramPolicy(chipId, r.start, 64, hart))?.start;
  const base = findChipById(chipId)?.ramBase;
  return base !== undefined && ramPolicy(chipId, base, 64, hart) ? base : undefined;
}

export type DisplayFormat = 'auto' | 'hex' | 'dec' | 'bin' | 'f32';
export function bitsOf(value: number, type: WatchValueType) {
  if (!Number.isFinite(value) || type === 'f64') return undefined;
  if (widthOf(type) < 4) return value & (widthOf(type) === 1 ? 255 : 65535);
  return type === 'f32' ? new Uint32Array(new Float32Array([value]).buffer)[0]! : value >>> 0;
}

export function interpret(bits: number | undefined, type: WatchValueType) {
  if (bits === undefined) return NaN;
  if (type === 'f64') return NaN;
  if (widthOf(type) < 4) return readScalar(new DataView(new Uint32Array([bits]).buffer), 0, type);
  if (type === 'f32') return new Float32Array(new Uint32Array([bits]).buffer)[0]!;
  return type === 'i32' ? bits | 0 : bits >>> 0;
}

export function displayValue(value: number, type: WatchValueType, format: DisplayFormat, original?: string, raw?: number, high?: number) {
  if (type === 'f64') {
    if (high === undefined && !Number.isFinite(value)) return '—';
    if (format !== 'bin' && format !== 'hex') return original ?? String(value);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0,value,true);
    const words = [high ?? view.getUint32(4,true), raw ?? view.getUint32(0,true)];
    return format === 'hex' ? '0x' + words.map(n => n.toString(16).padStart(8,'0')).join('')
      : words.map(n => n.toString(2).padStart(32,'0').match(/.{4}/g)!.join(' ')).join(' ');
  }
  const bits = raw ?? bitsOf(value, type);
  if (bits === undefined) return '—';
  if (format === 'hex' || (format === 'auto' && type === 'hex32')) return '0x' + bits.toString(16).padStart(widthOf(type)*2, '0');
  if (format === 'bin') return bits.toString(2).padStart(widthOf(type)*8, '0').match(/.{4}/g)!.join(' ');
  if (format === 'f32') return String(interpret(bits, 'f32'));
  if (format === 'dec') return String(type.startsWith('i') ? interpret(bits, type) : bits);
  return original ?? String(type === 'f32' ? interpret(bits, 'f32') : value);
}

export function valueChanged(current: number, previous: number) {
  return Number.isFinite(current) && Number.isFinite(previous) && !Object.is(current, previous);
}

export function parseWatchInput(input: string, type: WatchValueType) {
  const text = input.trim();
  if (type === 'hex32') return /^(?:0x)?[0-9a-f]{1,8}$/i.test(text) ? parseInt(text, 16) : undefined;
  if (type === 'f32' || type === 'f64') {
    const value = Number(text);
    return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) && Number.isFinite(type === 'f32' ? Math.fround(value) : value) ? value : undefined;
  }
  if (!/^[+-]?\d+$/.test(text)) return;
  const value = Number(text);
  const range = 2 ** (widthOf(type)*8);
  const min = type.startsWith('i') ? -range/2 : 0;
  return value >= min && value < min + range ? value : undefined;
}

export function encodeField(input: string, kind?: string, width?: number) {
  if (!width) return;
  const type = scalarType(kind,width);
  if (!type) return;
  const raw = /^0x/i.test(input.trim()) && kind !== 'float';
  const value = parseWatchInput(input, raw ? 'hex32' : type);
  if (value === undefined) return;
  const max = 2 ** (width * 8);
  const min = kind === 'int' && !raw ? -max / 2 : 0;
  if (kind !== 'float' && (value < min || value >= min + max)) return;
  const view = new DataView(new ArrayBuffer(Math.max(4,width)));
  if (type === 'f64') view.setFloat64(0,value,true);
  else if (kind === 'float') view.setFloat32(0, value, true);
  else view.setUint32(0, value, true);
  return new Uint8Array(view.buffer, 0, width);
}

export function arrayPage(base: number, array: import('../types/debugger').ScalarArray, start: number) {
  const {count, stride} = array;
  if (!Number.isSafeInteger(count) || !Number.isInteger(start) || start < 0 || start >= count ||
      !Number.isSafeInteger(base) || base < 0 || !scalarType(array.kind, stride) || base + count * stride > 0x100000000) return;
  return {address: base + start * stride, length: Math.min(16, count - start) * stride};
}

export function arrayValues(data: Uint8Array, {stride, kind}: import('../types/debugger').ScalarArray) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return Array.from({length: data.length / stride}, (_, i) => {
    const off = i * stride;
    if (kind === 'float') return stride === 8 ? view.getFloat64(off,true) : view.getFloat32(off, true);
    if (kind === 'int') return stride === 1 ? view.getInt8(off) : stride === 2 ? view.getInt16(off, true) : view.getInt32(off, true);
    return stride === 1 ? view.getUint8(off) : stride === 2 ? view.getUint16(off, true) : view.getUint32(off, true);
  });
}

// Native snapshots contain leaf paths. Group existing leaves without copying values or reading memory.
type Leaf = import('../types/debugger').WatchChildField;
export type MemberRow = { path: string; label: string; depth: number; changed: boolean; field?: Leaf };
export function visibleMembers(fields: Leaf[], expanded: (path: string) => boolean) {
  const groups = new Map<string, MemberRow>();
  const rows: MemberRow[] = [];
  for (const field of fields) {
    const parts = field.name.split('.');
    let path = '';
    for (const [depth, label] of parts.entries()) {
      path = path ? path + '.' + label : label;
      if (depth === parts.length - 1) {
        rows.push({ path, label, depth, changed: !!field.changed, field });
        break;
      }
      let group = groups.get(path);
      if (!group) {
        group = { path, label, depth, changed: false };
        groups.set(path, group);
        rows.push(group);
      }
      if (field.changed) group.changed = true;
      if (!expanded(path)) break;
    }
  }
  return rows;
}

export function localBytes(local: import('../types/debugger').LiveLocalVariable, text: string) {
  if (local.readOnly) return undefined;
  const kind = local.watchType.startsWith('f') ? 'float' : local.watchType.startsWith('i') ? 'int' : local.watchType === 'hex32' ? 'pointer' : 'uint';
  return encodeField(text, kind, local.byteSize ?? 4);
}
