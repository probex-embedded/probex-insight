// SPDX-License-Identifier: BSD-3-Clause
import { DwarfReader } from './dwarfReader';
import {doubleValue} from './watchTypes';
/**
 * Pure TypeScript DWARF v2–v5 `.debug_info` + `.debug_abbrev` + `.debug_str` Decoder
 *
 * Extracts C/C++ struct/union layouts, typedefs, global variables, and function-scoped
 * local variables so Live Watch can expand real structs/arrays/pointers directly from
 * target RAM (ProbeX MEM_READ or Simulator RAM).
 */

import {
  DwarfStructField,
  DwarfTypeDef,
  DwarfVariableDef,
  LiveLocalVariable,
  ParsedElfImage,
  RegisterInfo,
  WatchChildField,
  WatchValueType,
} from '../types/debugger';

const DW_TAG_array_type = 0x01;
const DW_TAG_member = 0x0d;
const DW_TAG_pointer_type = 0x0f;
const DW_TAG_structure_type = 0x13;
const DW_TAG_typedef = 0x16;
const DW_TAG_union_type = 0x17;
const DW_TAG_subrange_type = 0x21;
const DW_TAG_base_type = 0x24;
const DW_TAG_const_type = 0x26;
const DW_TAG_formal_parameter = 0x05;
const DW_TAG_subprogram = 0x2e;
const DW_TAG_variable = 0x34;
const DW_TAG_volatile_type = 0x35;

const DW_AT_location = 0x02;
const DW_AT_name = 0x03;
const DW_AT_byte_size = 0x0b;
const DW_AT_upper_bound = 0x2f;
const DW_AT_count = 0x37;
const DW_AT_data_member_location = 0x38;
const DW_AT_encoding = 0x3e;
const DW_AT_type = 0x49;

const DW_FORM_addr = 0x01;
const DW_FORM_block2 = 0x03;
const DW_FORM_block4 = 0x04;
const DW_FORM_data2 = 0x05;
const DW_FORM_data4 = 0x06;
const DW_FORM_data8 = 0x07;
const DW_FORM_string = 0x08;
const DW_FORM_block = 0x09;
const DW_FORM_block1 = 0x0a;
const DW_FORM_data1 = 0x0b;
const DW_FORM_flag = 0x0c;
const DW_FORM_sdata = 0x0d;
const DW_FORM_strp = 0x0e;
const DW_FORM_udata = 0x0f;
const DW_FORM_ref_addr = 0x10;
const DW_FORM_ref1 = 0x11;
const DW_FORM_ref2 = 0x12;
const DW_FORM_ref4 = 0x13;
const DW_FORM_ref8 = 0x14;
const DW_FORM_ref_udata = 0x15;
const DW_FORM_indirect = 0x16;
const DW_FORM_sec_offset = 0x17;
const DW_FORM_exprloc = 0x18;
const DW_FORM_flag_present = 0x19;
const DW_FORM_strx = 0x1a;
const DW_FORM_addrx = 0x1b;
const DW_FORM_ref_sig8 = 0x20;
const DW_FORM_implicit_const = 0x21;
const DW_FORM_rnglistx = 0x23;
const DW_FORM_loclistx = 0x22;
const DW_FORM_strx1 = 0x25;
const DW_FORM_strx2 = 0x26;
const DW_FORM_strx3 = 0x27;
const DW_FORM_strx4 = 0x28;
const DW_FORM_addrx1 = 0x29;
const DW_FORM_addrx2 = 0x2a;
const DW_FORM_addrx3 = 0x2b;
const DW_FORM_addrx4 = 0x2c;

interface AbbrevAttr {
  name: number;
  form: number;
  implicitConst?: number;
}

interface AbbrevDecl {
  code: number;
  tag: number;
  hasChildren: boolean;
  attrs: AbbrevAttr[];
}

interface RawDie {
  offset: number;
  tag: number;
  parentOffset: number | null;
  attrs: Map<number, number | string | Uint8Array>;
}

function readCStringAt(buf: Uint8Array | undefined, off: number): string {
  if (!buf || off < 0 || off >= buf.byteLength) return '';
  let end = off;
  while (end < buf.byteLength && buf[end] !== 0 && end - off < 256) end++;
  let out = '';
  for (let i = off; i < end; i++) out += String.fromCharCode(buf[i]!);
  return out;
}

function parseAbbrevTable(abbrevBytes: Uint8Array, offset: number): Map<number, AbbrevDecl> {
  const table = new Map<number, AbbrevDecl>();
  const r = new DwarfReader(abbrevBytes, true);
  r.offset = offset;

  while (r.offset < r.length) {
    const code = r.uleb();
    if (code === 0) break;
    const tag = r.uleb();
    const hasChildren = r.u8() !== 0;
    const attrs: AbbrevAttr[] = [];
    while (r.offset < r.length) {
      const name = r.uleb();
      const form = r.uleb();
      if (name === 0 && form === 0) break;
      let implicitConst: number | undefined;
      if (form === DW_FORM_implicit_const) {
        implicitConst = r.sleb();
      }
      attrs.push({ name, form, implicitConst });
    }
    table.set(code, { code, tag, hasChildren, attrs });
  }
  return table;
}

function readFormValue(
  r: DwarfReader,
  form: number,
  addrSize: number,
  is64Dwarf: boolean,
  cuOffset: number,
  debugStr?: Uint8Array,
  implicitConst?: number
): number | string | Uint8Array {
  switch (form) {
    case DW_FORM_addr:
      return addrSize === 8 ? r.u64() : r.u32();
    case DW_FORM_data1:
      return r.u8();
    case DW_FORM_data2:
      return r.u16();
    case DW_FORM_data4:
      return r.u32();
    case DW_FORM_data8:
      return r.u64();
    case DW_FORM_sdata:
      return r.sleb();
    case DW_FORM_udata:
      return r.uleb();
    case DW_FORM_flag:
      return r.u8();
    case DW_FORM_flag_present:
      return 1;
    case DW_FORM_implicit_const:
      return implicitConst ?? 0;
    case DW_FORM_string:
      return r.cstr();
    case DW_FORM_strp: {
      const off = is64Dwarf ? r.u64() : r.u32();
      return readCStringAt(debugStr, off);
    }
    case DW_FORM_ref1:
      return cuOffset + r.u8();
    case DW_FORM_ref2:
      return cuOffset + r.u16();
    case DW_FORM_ref4:
      return cuOffset + r.u32();
    case DW_FORM_ref8:
      return cuOffset + r.u64();
    case DW_FORM_ref_udata:
      return cuOffset + r.uleb();
    case DW_FORM_ref_addr:
    case DW_FORM_sec_offset:
      return is64Dwarf ? r.u64() : r.u32();
    case DW_FORM_ref_sig8:
      return r.u64();
    case DW_FORM_block1:
      return r.slice(r.u8());
    case DW_FORM_block2:
      return r.slice(r.u16());
    case DW_FORM_block4:
      return r.slice(r.u32());
    case DW_FORM_block:
    case DW_FORM_exprloc:
      return r.slice(r.uleb());
    case DW_FORM_strx:
    case DW_FORM_addrx:
    case DW_FORM_rnglistx:
    case DW_FORM_loclistx:
      return r.uleb();
    case DW_FORM_strx1:
    case DW_FORM_addrx1:
      return r.u8();
    case DW_FORM_strx2:
    case DW_FORM_addrx2:
      return r.u16();
    case DW_FORM_strx3:
    case DW_FORM_addrx3:
      r.skip(3);
      return 0;
    case DW_FORM_strx4:
    case DW_FORM_addrx4:
      return r.u32();
    case DW_FORM_indirect: {
      const actual = r.uleb();
      return readFormValue(r, actual, addrSize, is64Dwarf, cuOffset, debugStr);
    }
    default:
      return 0;
  }
}

export function decodeLocationExpr(
  expr: Uint8Array,
  littleEndian: boolean,
  addrSize: number
): {
  address?: number;
  frameOffset?: number;
  registerIndex?: number;
  baseRegIndex?: number;
  baseRegOffset?: number;
} {
  if (expr.byteLength === 0) return {};
  const op = expr[0]!;
  // A compound expression is not a direct location, even if its prefix is.
  if (op === 0x03 && addrSize === 4 && expr.length === 5) {
    return { address: new DataView(expr.buffer, expr.byteOffset).getUint32(1, littleEndian) };
  }
  if (op >= 0x50 && op <= 0x6f && expr.length === 1) {
    return { registerIndex: op - 0x50 };
  }
  if (expr.length < 2 || expr.length > 6 || (expr[expr.length - 1]! & 0x80)) return {};
  const s = new DwarfReader(expr.subarray(1), littleEndian);
  const operand = op === 0x90 ? s.uleb() : s.sleb();
  if (s.remaining()) return {};
  if (op === 0x91) return { frameOffset: operand };
  if (op === 0x90) return { registerIndex: operand };
  if (op >= 0x70 && op <= 0x8f) return { baseRegIndex: op - 0x70, baseRegOffset: operand };
  return {};
}

function decodeMemberOffset(val: number | string | Uint8Array | undefined, le: boolean): number {
  if (typeof val === 'number') return val;
  if (val instanceof Uint8Array && val.byteLength >= 2 && val[0] === 0x23) {
    // DW_OP_plus_uconst
    const s = new DwarfReader(val.subarray(1), le);
    return s.uleb();
  }
  return 0;
}

export function parseDwarfInfoSection(
  debugInfo: Uint8Array,
  debugAbbrev: Uint8Array,
  littleEndian: boolean,
  debugStr?: Uint8Array
): {
  types: Record<string, DwarfTypeDef>;
  variables: DwarfVariableDef[];
} {
  const types: Record<string, DwarfTypeDef> = {};
  const variables: DwarfVariableDef[] = [];

  if (debugInfo.byteLength < 11 || debugAbbrev.byteLength < 4) {
    return { types, variables };
  }

  const r = new DwarfReader(debugInfo, littleEndian);
  const dies = new Map<number, RawDie>();
  const childrenByParent = new Map<number, RawDie[]>();
  const maxDies = 80_000;
  let dieCount = 0;

  while (r.offset + 11 <= r.length && dieCount < maxDies) {
    const cuStart = r.offset;
    let unitLen = r.u32();
    let is64 = false;
    if (unitLen === 0xffffffff) {
      is64 = true;
      unitLen = r.u64();
    }
    if (unitLen === 0 || r.offset + unitLen > r.length) break;
    const cuEnd = r.offset + unitLen;

    const version = r.u16();
    let abbrevOffset: number;
    let addrSize: number;
    if (version >= 5) {
      const unitType = r.u8();
      addrSize = r.u8();
      abbrevOffset = is64 ? r.u64() : r.u32();
      if (unitType === 0x02 || unitType === 0x06) {
        r.skip(is64 ? 16 : 12); // type_signature + type_offset
      }
    } else {
      abbrevOffset = is64 ? r.u64() : r.u32();
      addrSize = r.u8();
    }

    if (abbrevOffset >= debugAbbrev.byteLength) {
      r.offset = cuEnd;
      continue;
    }

    const abbrevTable = parseAbbrevTable(debugAbbrev, abbrevOffset);
    const parentStack: number[] = [];

    while (r.offset < cuEnd && dieCount < maxDies) {
      const dieOffset = r.offset;
      const abbrevCode = r.uleb();
      if (abbrevCode === 0) {
        parentStack.pop();
        continue;
      }
      const decl = abbrevTable.get(abbrevCode);
      if (!decl) {
        // Unknown abbrev code -> safely skip remainder of CU
        break;
      }

      const attrs = new Map<number, number | string | Uint8Array>();
      for (const a of decl.attrs) {
        const val = readFormValue(r, a.form, addrSize, is64, cuStart, debugStr, a.implicitConst);
        attrs.set(a.name, val);
      }

      const parentOffset = parentStack.at(-1) ?? null;
      const die: RawDie = { offset: dieOffset, tag: decl.tag, parentOffset, attrs };
      dies.set(dieOffset, die);
      if (parentOffset !== null) {
        let list = childrenByParent.get(parentOffset);
        if (!list) {
          list = [];
          childrenByParent.set(parentOffset, list);
        }
        list.push(die);
      }
      dieCount++;

      if (decl.hasChildren) {
        parentStack.push(dieOffset);
      }
    }

    r.offset = cuEnd;
  }

  // Resolve type descriptions recursively (with cycle guard)
  const resolveType = (
    typeOff: number | undefined,
    depth = 0
  ): {
    typeName: string;
    byteSize: number;
    kind: DwarfStructField['kind'];
    array?: DwarfVariableDef['array'];
    structTypeName?: string;
  } => {
    if (typeOff === undefined || depth > 8) {
      return { typeName: 'u32', byteSize: 4, kind: 'uint' };
    }
    const die = dies.get(typeOff);
    if (!die) return { typeName: 'u32', byteSize: 4, kind: 'uint' };

    const name = typeof die.attrs.get(DW_AT_name) === 'string' ? (die.attrs.get(DW_AT_name) as string) : '';
    const size = typeof die.attrs.get(DW_AT_byte_size) === 'number' ? (die.attrs.get(DW_AT_byte_size) as number) : 4;
    const innerTypeOff =
      typeof die.attrs.get(DW_AT_type) === 'number' ? (die.attrs.get(DW_AT_type) as number) : undefined;

    if (die.tag === DW_TAG_const_type || die.tag === DW_TAG_volatile_type) {
      return resolveType(innerTypeOff, depth + 1);
    }
    if (die.tag === DW_TAG_typedef) {
      const inner = resolveType(innerTypeOff, depth + 1);
      return {
        ...inner,
        typeName: name || inner.typeName,
      };
    }
    if (die.tag === DW_TAG_pointer_type) {
      const inner = resolveType(innerTypeOff, depth + 1);
      return {
        typeName: `${inner.typeName}*`,
        byteSize: size || 4,
        kind: 'pointer',
        structTypeName: inner.structTypeName,
      };
    }
    if (die.tag === DW_TAG_base_type) {
      const enc = typeof die.attrs.get(DW_AT_encoding) === 'number' ? (die.attrs.get(DW_AT_encoding) as number) : 0;
      const kind: DwarfStructField['kind'] =
        enc === 4 ? 'float' : enc === 5 || enc === 6 ? 'int' : 'uint';
      return { typeName: name || 'int', byteSize: size || 4, kind };
    }
    if (die.tag === DW_TAG_structure_type || die.tag === DW_TAG_union_type) {
      const sName = name || `anon_struct_${die.offset.toString(16)}`;
      return { typeName: sName, byteSize: size || 4, kind: 'struct', structTypeName: sName };
    }
    if (die.tag === DW_TAG_array_type) {
      const elem = resolveType(innerTypeOff, depth + 1);
      const subranges = (childrenByParent.get(die.offset) ?? []).filter(
        (c) => c.tag === DW_TAG_subrange_type
      );
      let count = 1;
      for (const sr of subranges) {
        const cnt = sr.attrs.get(DW_AT_count);
        const ub = sr.attrs.get(DW_AT_upper_bound);
        if (typeof cnt === 'number' && cnt > 0) count *= cnt;
        else if (typeof ub === 'number' && ub >= 0) count *= ub + 1;
      }
      return {
        typeName: `${elem.typeName}[${count}]`,
        byteSize: elem.byteSize * count,
        kind: 'array',
        array: (elem.kind === 'uint' || elem.kind === 'int' || elem.kind === 'pointer' || elem.kind === 'float')
          && (elem.byteSize === 1 || elem.byteSize === 2 || elem.byteSize === 4 || elem.byteSize === 8 && elem.kind === 'float')
          ? {kind:elem.kind,stride:elem.byteSize,count} : undefined,
      };
    }
    return { typeName: name || 'u32', byteSize: size || 4, kind: 'unknown' };
  };

  // Extract struct & union definitions + typedef aliases
  for (const die of dies.values()) {
    if (die.tag === DW_TAG_structure_type || die.tag === DW_TAG_union_type) {
      const members = (childrenByParent.get(die.offset) ?? []).filter(
        (c) => c.tag === DW_TAG_member
      );
      if (members.length === 0) continue;
      const rawName = die.attrs.get(DW_AT_name);
      const name =
        typeof rawName === 'string' && rawName.length > 0
          ? rawName
          : `anon_struct_${die.offset.toString(16)}`;
      const byteSize =
        typeof die.attrs.get(DW_AT_byte_size) === 'number'
          ? (die.attrs.get(DW_AT_byte_size) as number)
          : 0;
      const fields: DwarfStructField[] = members.map((m) => {
        const fName =
          typeof m.attrs.get(DW_AT_name) === 'string'
            ? (m.attrs.get(DW_AT_name) as string)
            : 'field';
        const fTypeOff =
          typeof m.attrs.get(DW_AT_type) === 'number'
            ? (m.attrs.get(DW_AT_type) as number)
            : undefined;
        const resolved = resolveType(fTypeOff);
        return {
          name: fName,
          offset:
            die.tag === DW_TAG_union_type
              ? 0
              : decodeMemberOffset(m.attrs.get(DW_AT_data_member_location), littleEndian),
          typeName: resolved.typeName,
          byteSize: resolved.byteSize,
          kind: resolved.kind,
          structTypeName: resolved.structTypeName,
        };
      });
      types[name] = {
        name,
        byteSize,
        kind: die.tag === DW_TAG_union_type ? 'union' : 'struct',
        fields,
      };
    }
  }

  // Register typedef names pointing to structs so lookup by typedef name works immediately
  for (const die of dies.values()) {
    if (die.tag !== DW_TAG_typedef) continue;
    const tdName = die.attrs.get(DW_AT_name);
    const tOff = die.attrs.get(DW_AT_type);
    if (typeof tdName === 'string' && tdName && typeof tOff === 'number') {
      const target = resolveType(tOff);
      if (target.structTypeName && types[target.structTypeName]) {
        types[tdName] = { ...types[target.structTypeName]!, name: tdName };
      }
    }
  }

  // Extract global & local variables
  for (const die of dies.values()) {
    if (die.tag !== DW_TAG_variable && die.tag !== DW_TAG_formal_parameter) continue;
    const vName = die.attrs.get(DW_AT_name);
    if (typeof vName !== 'string' || !vName) continue;
    const locAttr = die.attrs.get(DW_AT_location);
    if (!(locAttr instanceof Uint8Array)) continue;

    const loc = decodeLocationExpr(locAttr, littleEndian, 4);
    if (
      loc.address === undefined &&
      loc.frameOffset === undefined &&
      loc.registerIndex === undefined &&
      loc.baseRegIndex === undefined
    ) {
      continue;
    }

    const tOff =
      typeof die.attrs.get(DW_AT_type) === 'number'
        ? (die.attrs.get(DW_AT_type) as number)
        : undefined;
    const resolved = resolveType(tOff);

    let subprogramName: string | undefined;
    let curParent = die.parentOffset;
    while (curParent !== null) {
      const pDie = dies.get(curParent);
      if (!pDie) break;
      if (pDie.tag === DW_TAG_subprogram) {
        const fnName = pDie.attrs.get(DW_AT_name);
        if (typeof fnName === 'string') subprogramName = fnName;
        break;
      }
      curParent = pDie.parentOffset;
    }

    variables.push({
      name: vName,
      address: loc.address,
      scalarKind: resolved.kind, array: resolved.array,
      typeName: resolved.typeName,
      byteSize: resolved.byteSize,
      scope: loc.address !== undefined ? 'global' : 'local',
      isParameter: die.tag === DW_TAG_formal_parameter,
      subprogramName,
      frameOffset: loc.frameOffset,
      registerIndex: loc.registerIndex,
      baseRegIndex: loc.baseRegIndex,
      baseRegOffset: loc.baseRegOffset,
    });
  }

  return { types, variables };
}

/**
 * Evaluates struct / union fields from a memory reader callback (Simulator or ProbeX MEM_READ).
 */
export function materializeStructFields(
  typeDef: DwarfTypeDef,
  baseAddr: number,
  readBytes: (addr: number, len: number) => Uint8Array,
  types?: Record<string, DwarfTypeDef>
): WatchChildField[] {
  if (!typeDef.fields || typeDef.fields.length === 0) return [];
  const totalBytes = Math.min(256, Math.max(typeDef.byteSize || 4, 64));
  const raw = readBytes(baseAddr >>> 0, totalBytes);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

  // Mirror the native leaf paths on initial download and manual refresh.
  // Walk metadata only. A child can never cause another RAM transaction.
  const leaves: DwarfStructField[] = [];
  let remaining = 128;
  function visit(type: DwarfTypeDef, base: number, prefix: string, depth: number) {
    for (const member of type.fields ?? []) {
      if (remaining-- <= 0 || leaves.length >= 64) break;
      const offset = base + member.offset;
      if (offset < 0 || offset >= raw.length) continue;
      const name = prefix + member.name;
      if (member.kind === 'struct') {
        const nested = types?.[member.structTypeName ?? member.typeName];
        if (nested && depth < 3) visit(nested, offset, name + '.', depth + 1);
      } else if (member.kind !== 'array' && ([1, 2, 4].includes(member.byteSize) || member.kind === 'float' && member.byteSize === 8) &&
        offset + member.byteSize <= raw.length && (member.kind !== 'float' || member.byteSize >= 4)) {
        leaves.push({ ...member, name, offset });
      }
    }
  }
  visit(typeDef, 0, '', 0);
  return leaves.map((f) => {
    const addr = (baseAddr + f.offset) >>> 0;
    let rawValue = 0;
    let valueText = '—';
    if (f.offset + Math.min(4, f.byteSize) <= raw.byteLength) {
      if (f.kind === 'float' && f.byteSize === 8) {
        rawValue = dv.getFloat64(f.offset, true);
        valueText = String(rawValue);
      } else if (f.kind === 'float' && f.byteSize === 4 && f.offset + 4 <= raw.byteLength) {
        rawValue = dv.getFloat32(f.offset, true);
        valueText = String(rawValue);
      } else if (f.byteSize === 1) {
        rawValue = f.kind === 'int' ? dv.getInt8(f.offset) : dv.getUint8(f.offset);
        valueText = String(rawValue);
      } else if (f.byteSize === 2 && f.offset + 2 <= raw.byteLength) {
        rawValue = f.kind === 'int' ? dv.getInt16(f.offset, true) : dv.getUint16(f.offset, true);
        valueText = String(rawValue);
      } else if (f.offset + 4 <= raw.byteLength) {
        rawValue = f.kind === 'int' ? dv.getInt32(f.offset, true) : dv.getUint32(f.offset, true);
        valueText =
          f.kind === 'pointer'
            ? `0x${(rawValue >>> 0).toString(16).padStart(8, '0')}`
            : String(rawValue);
      }
    }
    return {
      name: f.name,
      kind: f.kind,
      byteSize: f.byteSize,
      bitsHigh: f.byteSize === 8 ? dv.getUint32(f.offset + 4,true) : undefined,
      bits: f.byteSize === 1 ? dv.getUint8(f.offset) : f.byteSize === 2 ? dv.getUint16(f.offset, true) : dv.getUint32(f.offset, true),
      address: addr,
      offset: f.offset,
      typeName: f.typeName,
      valueText,
      rawValue,
    };
  });
}

function getDwarfRegisterValue(
  regIdx: number,
  registers: RegisterInfo[],
  isRiscv: boolean
): { name: string; value: number } {
  if (isRiscv) {
    const targetName = `x${regIdx}`;
    const reg = registers.find((r) => r.name.toLowerCase() === targetName);
    return {
      name: reg?.alias ? `${reg.alias} (x${regIdx})` : targetName,
      value: (reg?.value ?? 0) >>> 0,
    };
  }
  const armNames = [
    'R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7',
    'R8', 'R9', 'R10', 'R11', 'R12', 'SP', 'LR', 'PC',
  ];
  const name = armNames[regIdx] ?? `R${regIdx}`;
  const reg = registers.find((r) => r.name.toUpperCase() === name);
  return { name, value: (reg?.value ?? 0) >>> 0 };
}

function readU32FromCallback(readByte: (addr: number) => number, addr: number): number {
  const b0 = readByte(addr >>> 0) & 0xff;
  const b1 = readByte((addr + 1) >>> 0) & 0xff;
  const b2 = readByte((addr + 2) >>> 0) & 0xff;
  const b3 = readByte((addr + 3) >>> 0) & 0xff;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

export function formatTypedScalar(
  rawU32: number,
  typeName: string,
  byteSize: number,
  scalarKind?: string,
  bitsHigh?: number
): { valueText: string; hexText: string; rawValue: number; watchType: WatchValueType } {
  if (bitsHigh !== undefined && byteSize === 8) {
    const value = doubleValue(rawU32,bitsHigh);
    return {valueText:String(value), rawValue:value, watchType:'f64',
      hexText:'0x' + bitsHigh.toString(16).padStart(8,'0') + rawU32.toString(16).padStart(8,'0')};
  }
  const lower = scalarKind ?? typeName.toLowerCase();
  const hexText = `0x${(rawU32 >>> 0).toString(16).padStart(8, '0')}`;
  if (lower.includes('float')) {
    const buf = new ArrayBuffer(4);
    const dv = new DataView(buf);
    dv.setUint32(0, rawU32 >>> 0, true);
    const f = dv.getFloat32(0, true);
    return {
      valueText: String(f),
      hexText,
      rawValue: f,
      watchType: 'f32',
    };
  }
  if (lower === 'pointer' || lower.includes('*')) {
    return { valueText: hexText, hexText, rawValue: rawU32 >>> 0, watchType: 'hex32' };
  }
  if (lower.startsWith('int') && !lower.startsWith('uint')) {
    const signed = byteSize === 1 ? (rawU32 << 24) >> 24 : byteSize === 2 ? (rawU32 << 16) >> 16 : rawU32 | 0;
    return { valueText: String(signed), hexText, rawValue: signed, watchType: 'i32' };
  }
  const masked = byteSize === 1 ? rawU32 & 0xff : byteSize === 2 ? rawU32 & 0xffff : rawU32 >>> 0;
  return { valueText: String(masked), hexText, rawValue: masked, watchType: 'u32' };
}

/**
 * Evaluates live stack-frame locals & formal parameters for the function containing `pc`.
 * Reads real DWARF `.debug_info` local definitions when present, and provides accurate
 * ABI register/frame locals for built-in demo firmware functions as well.
 */
export function evaluateCurrentFrameLocals(
  elf: ParsedElfImage,
  pc: number,
  registers: RegisterInfo[],
  readByte: (addr: number) => number
): { functionName: string; locals: LiveLocalVariable[] } {
  const isRiscv = elf.header.architecture === 'RISCV_RV32';
  const cleanPc = (pc & ~1) >>> 0;

  let activeSym = elf.symbols.find((s) => {
    if (s.type !== 'FUNC' && s.type !== 'NOTYPE') return false;
    const start = (s.value & ~1) >>> 0;
    const end = start + Math.max(4, s.size || 64);
    return cleanPc >= start && cleanPc < end;
  });

  if (!activeSym) {
    // Fallback to nearest preceding function symbol
    let bestDelta = Infinity;
    for (const s of elf.symbols) {
      if (s.type !== 'FUNC') continue;
      const start = (s.value & ~1) >>> 0;
      if (start <= cleanPc && cleanPc - start < bestDelta && cleanPc - start < 4096) {
        bestDelta = cleanPc - start;
        activeSym = s;
      }
    }
  }

  const functionName = activeSym?.name ?? 'unknown_frame';
  const spReg = registers.find((r) => (isRiscv ? r.name === 'x2' : r.name === 'SP'));
  const fpReg = registers.find((r) => (isRiscv ? r.name === 'x8' : r.name === 'R7' || r.name === 'R11'));
  const frameBase = ((fpReg?.value || spReg?.value || (isRiscv ? 0x8000fff0 : 0x2000fff0)) >>> 0);

  const dwarfLocals = (elf.dwarfVariables ?? []).filter(
    (v) => v.scope === 'local' && (!v.subprogramName || v.subprogramName === functionName)
  );

  if (dwarfLocals.length > 0) {
    const locals: LiveLocalVariable[] = dwarfLocals.map((v) => {
      if (v.registerIndex !== undefined) {
        const reg = getDwarfRegisterValue(v.registerIndex, registers, isRiscv);
        const fmt = formatTypedScalar(reg.value, v.typeName, v.byteSize);
        return {
          name: v.name,
          typeName: v.typeName,
          isParameter: Boolean(v.isParameter),
          locationLabel: reg.name,
          byteSize: v.byteSize,
          ...fmt,
        };
      }
      let addr = frameBase;
      let locLabel = 'fp';
      if (v.baseRegIndex !== undefined) {
        const baseReg = getDwarfRegisterValue(v.baseRegIndex, registers, isRiscv);
        const off = v.baseRegOffset ?? 0;
        addr = (baseReg.value + off) >>> 0;
        locLabel = `${baseReg.name}${off >= 0 ? `+${off}` : off}`;
      } else if (v.frameOffset !== undefined) {
        addr = (frameBase + v.frameOffset) >>> 0;
        locLabel = `fp${v.frameOffset >= 0 ? `+${v.frameOffset}` : v.frameOffset}`;
      }
      const rawU32 = readU32FromCallback(readByte, addr);
      const high = v.byteSize === 8 && (v.scalarKind === 'float' || v.typeName === 'double')
        ? readU32FromCallback(readByte, addr + 4) : undefined;
      const fmt = formatTypedScalar(rawU32, v.typeName, v.byteSize,v.scalarKind,high);
      return {
        name: v.name,
        typeName: v.typeName,
        isParameter: Boolean(v.isParameter),
        locationLabel: `${locLabel} @ 0x${addr.toString(16).padStart(8, '0')}`,
        address: addr,
        byteSize: v.byteSize,
        ...fmt,
      };
    });
    return { functionName, locals };
  }

  // Synthesize ABI-accurate frame locals for built-in demo images or stripped ELFs
  const argRegs: [number, number, number, number] = isRiscv ? [10, 11, 12, 13] : [0, 1, 2, 3];
  const spVal = (spReg?.value ?? (isRiscv ? 0x8000fc00 : 0x2000fc00)) >>> 0;

  if (elf.isBuiltIn) {
    const a0 = getDwarfRegisterValue(argRegs[0], registers, isRiscv);
    const a1 = getDwarfRegisterValue(argRegs[1], registers, isRiscv);
    const a2 = getDwarfRegisterValue(argRegs[2], registers, isRiscv);
    const s0 = getDwarfRegisterValue(isRiscv ? 8 : 4, registers, isRiscv);
    const s1 = getDwarfRegisterValue(isRiscv ? 9 : 5, registers, isRiscv);
    const stackSlot0Addr = (spVal + 4) >>> 0;
    const stackSlot0Raw = readU32FromCallback(readByte, stackSlot0Addr);

    if (isRiscv) {
      return {
        functionName,
        locals: [
          {
            name: 'ctx',
            typeName: 'foc_state_t*',
            isParameter: true,
            locationLabel: a0.name,
            address: a0.value,
            ...formatTypedScalar(a0.value, 'foc_state_t*', 4),
          },
          {
            name: 'id_meas_q15',
            typeName: 'int32_t',
            isParameter: true,
            locationLabel: a1.name,
            ...formatTypedScalar(a1.value, 'int32_t', 4),
          },
          {
            name: 'iq_meas_q15',
            typeName: 'int32_t',
            isParameter: true,
            locationLabel: a2.name,
            ...formatTypedScalar(a2.value, 'int32_t', 4),
          },
          {
            name: 'crc_acc',
            typeName: 'uint32_t',
            isParameter: false,
            locationLabel: s0.name,
            ...formatTypedScalar(s0.value, 'uint32_t', 4),
          },
          {
            name: 'sector_idx',
            typeName: 'uint32_t',
            isParameter: false,
            locationLabel: s1.name,
            ...formatTypedScalar(s1.value, 'uint32_t', 4),
          },
          {
            name: 'saved_ra_slot',
            typeName: 'uint32_t',
            isParameter: false,
            locationLabel: `sp+4 @ 0x${stackSlot0Addr.toString(16).padStart(8, '0')}`,
            address: stackSlot0Addr,
            ...formatTypedScalar(stackSlot0Raw, 'uint32_t', 4),
          },
        ],
      };
    }

    return {
      functionName,
      locals: [
        {
          name: 'pid',
          typeName: 'pid_ctrl_t*',
          isParameter: true,
          locationLabel: a0.name,
          address: a0.value,
          ...formatTypedScalar(a0.value, 'pid_ctrl_t*', 4),
        },
        {
          name: 'setpoint_q16',
          typeName: 'int32_t',
          isParameter: true,
          locationLabel: a1.name,
          ...formatTypedScalar(a1.value, 'int32_t', 4),
        },
        {
          name: 'measured_q16',
          typeName: 'int32_t',
          isParameter: true,
          locationLabel: a2.name,
          ...formatTypedScalar(a2.value, 'int32_t', 4),
        },
        {
          name: 'err_clamped',
          typeName: 'int32_t',
          isParameter: false,
          locationLabel: s0.name,
          ...formatTypedScalar(s0.value, 'int32_t', 4),
        },
        {
          name: 'pwm_ccr',
          typeName: 'uint32_t',
          isParameter: false,
          locationLabel: s1.name,
          ...formatTypedScalar(s1.value, 'uint32_t', 4),
        },
        {
          name: 'stack_guard',
          typeName: 'uint32_t',
          isParameter: false,
          locationLabel: `sp+4 @ 0x${stackSlot0Addr.toString(16).padStart(8, '0')}`,
          address: stackSlot0Addr,
          ...formatTypedScalar(stackSlot0Raw, 'uint32_t', 4),
        },
      ],
    };
  }

  // Fallback for stripped custom ELF: expose ABI arg0..arg3 registers
  const abiLocals: LiveLocalVariable[] = argRegs.map((idx, i) => {
    const r = getDwarfRegisterValue(idx, registers, isRiscv);
    return {
      name: `arg${i}`,
      typeName: 'uint32_t',
      isParameter: true,
      locationLabel: r.name,
      ...formatTypedScalar(r.value, 'uint32_t', 4),
    };
  });
  return { functionName, locals: abiLocals };
}
