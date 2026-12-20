// SPDX-License-Identifier: BSD-3-Clause
import { ramPolicy } from './targetMemory';
import type { ParsedElfImage, WatchValueType } from '../types/debugger';

export const scopeChannelTypes = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'f32', 'f64'] as const;

export function widthOf(type: WatchValueType) {
  switch (type) {
    case 'i8': case 'u8': return 1;
    case 'i16': case 'u16': return 2;
    case 'f64': return 8;
    default: return 4;
  }
}

export function scalarType(kind?: string, size = 4): WatchValueType | undefined {
  if (kind === 'pointer') return size === 4 ? 'hex32' : undefined;
  if (kind === 'float') return size === 8 ? 'f64' : size === 4 ? 'f32' : undefined;
  if (kind !== 'int' && kind !== 'uint') return;
  if (size === 1) return kind === 'int' ? 'i8' : 'u8';
  if (size === 2) return kind === 'int' ? 'i16' : 'u16';
  if (size === 4) return kind === 'int' ? 'i32' : 'u32';
}

export function sizedType(type: WatchValueType, size?: number) {
  if (!size) return type;
  return scalarType(type.startsWith('f') ? 'float' : type.startsWith('i') ? 'int' :
    type === 'hex32' ? 'pointer' : 'uint', size);
}

export function watchSpan(address: number, size: number) {
  const base = address - address % 4;
  return {address:base, length:Math.ceil((address - base + size) / 4) * 4};
}

export function readScalar(view: DataView, off: number, type: WatchValueType) {
  switch (type) {
    case 'i8': return view.getInt8(off);
    case 'u8': return view.getUint8(off);
    case 'i16': return view.getInt16(off, true);
    case 'u16': return view.getUint16(off, true);
    case 'i32': return view.getInt32(off, true);
    case 'f32': return view.getFloat32(off, true);
    case 'f64': return view.getFloat64(off, true);
    default: return view.getUint32(off, true);
  }
}

export function doubleValue(low: number, high: number) {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, low, true);
  view.setUint32(4, high, true);
  return view.getFloat64(0, true);
}

export function watchPath(elf: ParsedElfImage, path: string, local?: import('../types/debugger').DwarfVariableDef) {
  const m = /^([a-zA-Z_]\w*)(?:\[(\d+)\]|((?:\.\w+)+))?$/.exec(path);
  if (!m) return;
  const vars = local ? [local] : elf.dwarfVariables?.filter(v => v.scope === 'global' && v.name === m[1] && v.address !== undefined);
  const root = vars?.[0];
  if (!root || root.address === undefined || root.name !== m[1] || vars?.some(v => v.address !== root.address)) return;
  let address = root.address!, typeName = root.typeName;
  let type = scalarType(root.scalarKind, root.byteSize);
  if (m[2]) {
    const index = Number(m[2]), array = root.array;
    if (!array || !Number.isSafeInteger(index) || index >= array.count) return;
    address += index * array.stride;
    type = scalarType(array.kind, array.stride);
  } else if (m[3]) {
    let fields = local?.localFields ?? elf.dwarfTypes?.[typeName]?.fields;
    for (const name of m[3].slice(1).split('.')) {
      const field = fields?.find(f => f.name === name);
      if (!field) return;
      address += field.offset;
      typeName = field.structTypeName ?? field.typeName;
      fields = elf.dwarfTypes?.[typeName]?.fields;
      type = scalarType(field.kind, field.byteSize);
    }
  }
  if (type && address >= root.address! && address + widthOf(type) <= Math.min(root.address! + root.byteSize, 0x100000000))
    return {name:path,address,type};
}

export function encodeScalar(type: WatchValueType, value: number): Uint8Array {
  const bytes = new Uint8Array(widthOf(type));
  const dv = new DataView(bytes.buffer);
  if (type === 'f64') dv.setFloat64(0,value,true);
  else if (type === 'f32') dv.setFloat32(0,value,true);
  else if (bytes.length === 1) dv.setUint8(0,value);
  else if (bytes.length === 2) dv.setUint16(0,value,true);
  else dv.setUint32(0,value,true);
  return bytes;
}

// Scope frames concatenate physical regions. Keep channel order independent
// of address order so aliases and sub-word fields consume the same bytes.
export function scopeLayout(channels: { address: number; type: WatchValueType }[]) {
  const spans: { address: number; length: number; offset: number }[] = [];
  let bytes = 0;
  const ranges = channels.map(w => watchSpan(w.address, widthOf(w.type)));
  for (const {address, length} of ranges.sort((a,b) => a.address - b.address)) {
    const last = spans.at(-1);
    if (last && address <= last.address + last.length) {
      last.length = Math.max(last.length, address + length - last.address);
      bytes = last.offset + last.length;
    } else {
      spans.push({address, length, offset: bytes});
      bytes += length;
    }
  }
  const offsets = channels.map(w => {
    const span = spans.find(s => w.address >= s.address && w.address < s.address + s.length)!;
    return span.offset + w.address - span.address;
  });
  return { spans, bytes, offsets };
}

// SBA is not a coherent view of a RISC-V hart's data cache. A more restrictive
// user choice covers the aligned transfer, including same-word aliases.
type LiveElfView = {
  header: Pick<ParsedElfImage['header'], 'architecture'>;
  dwarfTypes?: ParsedElfImage['dwarfTypes'];
  dwarfVariables?: ParsedElfImage['dwarfVariables'];
  noncacheable?: ParsedElfImage['noncacheable'];
};

export function stoppedWatches(watches: import('../types/debugger').WatchVariable[], chip: string,
  elf: LiveElfView, hart = 0) {
  const blocked = new Set<string>();
  const arm = elf.header.architecture === 'ARM_CORTEX_M';
  if (!arm && elf.header.architecture !== 'RISCV_RV32') return blocked;
  const ranges = watches.map(w => {
    const layout = w.typeName && elf.dwarfTypes?.[w.typeName];
    const size = layout && layout.fields ? Math.min(64, layout.byteSize) : widthOf(w.type);
    const {address, length} = watchSpan(w.address, size);
    const end = address + length;
    // Match physical aliases only for exclusion. Program Buffer uses the
    // original CPU address, including the SLV alias that tags a cache line.
    const range = ramPolicy(chip, address, length, hart);
    const knownRam = !!range;
    const bus = range?.bus ?? address;
    const uncached = range?.uncached;
    const declared = elf.noncacheable?.some(([start,limit]) => start <= address && end <= limit);
    return {w, address: bus, end: bus + length, stopped: w.haltOnly || !knownRam || (!arm && !(uncached || declared))};
  });
  const restricted = ranges.filter(r => r.stopped);
  for (const {w, address, end} of ranges) {
    if (restricted.some(r => address < r.end && r.address < end)) blocked.add(w.id);
  }
  return blocked;
}

export function isLiveScalarSymbol(
  elf: Pick<ParsedElfImage, 'dwarfTypes' | 'dwarfVariables'>,
  name: string,
  address: number,
  typeName?: string,
): boolean {
  if (typeName && elf.dwarfTypes?.[typeName]?.fields?.length) return false;
  if (elf.dwarfVariables?.some((v) => v.name === name && v.address === address && v.array)) return false;
  return true;
}

export function scopeChannelRejection(
  chip: string,
  elf: LiveElfView,
  hart: number,
  name: string,
  address: number,
  type: WatchValueType,
  typeName?: string,
): string | null {
  if (!Number.isFinite(address) || address < 0 || address % Math.min(4, widthOf(type)) !== 0) {
    return '请填写有效变量名或与采样类型对齐的地址';
  }
  if (!chip) return '请先选择目标设备';
  if (!isLiveScalarSymbol(elf, name, address, typeName)) {
    return '请选择标量变量或对齐地址参与波形采样';
  }
  const { address: spanAddr, length } = watchSpan(address, widthOf(type));
  if (!ramPolicy(chip, spanAddr, length, hart)) {
    return '波形通道必须位于目标 RAM';
  }
  const probe = {
    id: '__scope_probe',
    name,
    address,
    value: 0,
    prevValue: 0,
    type,
    typeName,
    color: '',
    plotEnabled: true,
    haltOnly: false,
  };
  if (stoppedWatches([probe], chip, elf, hart).has(probe.id)) {
    return '波形通道必须位于非缓存 RAM（如 DLM 或 .noncacheable 段）';
  }
  return null;
}
