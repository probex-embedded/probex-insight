// SPDX-License-Identifier: BSD-3-Clause
import { DwarfReader } from './dwarfReader';
import { sourcePath } from './sourcePaths';
/**
 * Pure TypeScript DWARF v2 / v3 / v4 / v5 `.debug_line` binary decoder.
 *
 * Extracts instruction address -> { path, fileName, line } mappings from real
 * GCC / Clang compiled ARM Cortex-M and RISC-V ELF binaries with zero external dependencies.
 */

export interface DwarfLineLocation {
  path: string;
  fileName: string;
  line: number;
  column: number;
  endAddress: number;
}

export interface DwarfLineParseResult {
  addressToLine: Map<number, DwarfLineLocation>;
  files: string[];
  unitCount: number;
}

const utf8 = new TextDecoder();

function isAbsoluteSourcePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

function normalizeSourcePath(dir: string | undefined, name: string): string {
  const cleanName = name.replace(/\\/g, '/');
  if (!dir || isAbsoluteSourcePath(cleanName)) {
    return sourcePath(cleanName);
  }
  const cleanDir = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleanDir || cleanDir === '.') return sourcePath(cleanName);
  return sourcePath(`${cleanDir}/${cleanName}`);
}

function readUtf8CStringAt(bytes: Uint8Array | undefined, off: number): string {
  if (!bytes || off < 0 || off >= bytes.byteLength) return '';
  let end = off;
  while (end < bytes.byteLength && bytes[end] !== 0) end++;
  return utf8.decode(bytes.subarray(off, end));
}

function readStrOffsetsEntry(
  strOffsets: Uint8Array | undefined,
  strBytes: Uint8Array | undefined,
  index: number,
  is64BitDwarf: boolean,
  littleEndian: boolean,
): string {
  if (!strOffsets || !strBytes || index < 0) return '';
  // Skip DWARF 5 .debug_str_offsets header (unit_length + version(2) + padding(2))
  const headerSize = strOffsets.byteLength >= 8 &&
    new DataView(strOffsets.buffer, strOffsets.byteOffset, 4).getUint32(0, littleEndian) === 0xffffffff
    ? 16
    : 8;
  const stride = is64BitDwarf ? 8 : 4;
  const entryOff = headerSize + index * stride;
  if (entryOff + stride > strOffsets.byteLength) return '';
  const dv = new DataView(strOffsets.buffer, strOffsets.byteOffset, strOffsets.byteLength);
  const strOff = is64BitDwarf
    ? Number(dv.getBigUint64(entryOff, littleEndian))
    : dv.getUint32(entryOff, littleEndian);
  return readUtf8CStringAt(strBytes, strOff);
}

/**
 * Extracts `DW_AT_stmt_list -> DW_AT_comp_dir` mappings from compilation unit
 * root DIEs in `.debug_info`, so DWARF v2–v4 (and relative DWARF v5) line
 * tables resolve full compilation paths just like native `gimli`.
 */
export function extractUnitCompDirs(
  debugInfo: Uint8Array | undefined,
  debugAbbrev: Uint8Array | undefined,
  littleEndian: boolean,
  debugStr?: Uint8Array,
  debugLineStr?: Uint8Array,
  debugStrOffsets?: Uint8Array,
): Map<number, string> {
  const result = new Map<number, string>();
  if (!debugInfo || !debugAbbrev || debugInfo.byteLength < 11 || debugAbbrev.byteLength < 4) {
    return result;
  }

  const r = new DwarfReader(debugInfo, littleEndian);
  const abbrevCache = new Map<number, Map<number, Array<{ name: number; form: number; implicitConst?: number }>>>();

  const getAbbrevAttrs = (abbrevOffset: number, targetCode: number) => {
    let table = abbrevCache.get(abbrevOffset);
    if (!table) {
      table = new Map();
      const ar = new DwarfReader(debugAbbrev, littleEndian);
      ar.offset = abbrevOffset;
      while (ar.offset < ar.length) {
        const code = ar.uleb();
        if (code === 0) break;
        ar.uleb(); // tag
        ar.u8(); // has_children
        const attrs: Array<{ name: number; form: number; implicitConst?: number }> = [];
        while (ar.offset < ar.length) {
          const name = ar.uleb();
          const form = ar.uleb();
          if (name === 0 && form === 0) break;
          const implicitConst = form === 0x21 ? ar.sleb() : undefined;
          attrs.push({ name, form, implicitConst });
        }
        table.set(code, attrs);
      }
      abbrevCache.set(abbrevOffset, table);
    }
    return table.get(targetCode);
  };

  const skipOrReadAttr = (
    form: number,
    addrSize: number,
    is64: boolean,
    implicitConst?: number,
  ): string | number | undefined => {
    switch (form) {
      case 0x01: // DW_FORM_addr
        return addrSize === 8 ? r.u64() : r.u32();
      case 0x03: // DW_FORM_block2
        r.skip(r.u16());
        return undefined;
      case 0x04: // DW_FORM_block4
        r.skip(r.u32());
        return undefined;
      case 0x05: // DW_FORM_data2
        return r.u16();
      case 0x06: // DW_FORM_data4
        return r.u32();
      case 0x07: // DW_FORM_data8
        return r.u64();
      case 0x08: // DW_FORM_string
        return r.cstr();
      case 0x09: // DW_FORM_block
      case 0x18: // DW_FORM_exprloc
        r.skip(r.uleb());
        return undefined;
      case 0x0a: // DW_FORM_block1
        r.skip(r.u8());
        return undefined;
      case 0x0b: // DW_FORM_data1
      case 0x0c: // DW_FORM_flag
      case 0x11: // DW_FORM_ref1
        return r.u8();
      case 0x0d: // DW_FORM_sdata
        return r.sleb();
      case 0x0e: { // DW_FORM_strp
        const off = is64 ? r.u64() : r.u32();
        return readUtf8CStringAt(debugStr, off);
      }
      case 0x1f: { // DW_FORM_line_strp
        const off = is64 ? r.u64() : r.u32();
        return readUtf8CStringAt(debugLineStr, off);
      }
      case 0x0f: // DW_FORM_udata
      case 0x15: // DW_FORM_ref_udata
      case 0x1b: // DW_FORM_addrx
      case 0x22: // DW_FORM_loclistx
      case 0x23: // DW_FORM_rnglistx
        return r.uleb();
      case 0x1a: // DW_FORM_strx
        return readStrOffsetsEntry(debugStrOffsets, debugStr, r.uleb(), is64, littleEndian);
      case 0x25: // DW_FORM_strx1
        return readStrOffsetsEntry(debugStrOffsets, debugStr, r.u8(), is64, littleEndian);
      case 0x26: // DW_FORM_strx2
        return readStrOffsetsEntry(debugStrOffsets, debugStr, r.u16(), is64, littleEndian);
      case 0x27: { // DW_FORM_strx3
        const b0 = r.u8();
        const b1 = r.u8();
        const b2 = r.u8();
        const idx = littleEndian ? b0 | (b1 << 8) | (b2 << 16) : (b0 << 16) | (b1 << 8) | b2;
        return readStrOffsetsEntry(debugStrOffsets, debugStr, idx, is64, littleEndian);
      }
      case 0x28: // DW_FORM_strx4
        return readStrOffsetsEntry(debugStrOffsets, debugStr, r.u32(), is64, littleEndian);
      case 0x10: // DW_FORM_ref_addr
      case 0x17: // DW_FORM_sec_offset
        return is64 ? r.u64() : r.u32();
      case 0x12: // DW_FORM_ref2
      case 0x2a: // DW_FORM_addrx2
        return r.u16();
      case 0x13: // DW_FORM_ref4
      case 0x2c: // DW_FORM_addrx4
        return r.u32();
      case 0x14: // DW_FORM_ref8
      case 0x20: // DW_FORM_ref_sig8
        return r.u64();
      case 0x16: // DW_FORM_indirect
        return skipOrReadAttr(r.uleb(), addrSize, is64);
      case 0x19: // DW_FORM_flag_present
        return 1;
      case 0x1e: // DW_FORM_data16
        r.skip(16);
        return undefined;
      case 0x21: // DW_FORM_implicit_const
        return implicitConst ?? 0;
      case 0x29: // DW_FORM_addrx1
        return r.u8();
      case 0x2b: // DW_FORM_addrx3
        r.skip(3);
        return undefined;
      default:
        return undefined;
    }
  };

  while (r.offset + 11 <= r.length) {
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
      if (unitType === 0x02 || unitType === 0x06) r.skip(is64 ? 16 : 12);
      else if (unitType === 0x04 || unitType === 0x05) r.skip(8); // dwo_id
    } else {
      abbrevOffset = is64 ? r.u64() : r.u32();
      addrSize = r.u8();
    }

    if (abbrevOffset < debugAbbrev.byteLength && r.offset < cuEnd) {
      const rootCode = r.uleb();
      const attrs = rootCode ? getAbbrevAttrs(abbrevOffset, rootCode) : undefined;
      if (attrs) {
        let compDir: string | undefined;
        let stmtList: number | undefined;
        for (const a of attrs) {
          const val = skipOrReadAttr(a.form, addrSize, is64, a.implicitConst);
          if (a.name === 0x1b && typeof val === 'string' && val) compDir = val; // DW_AT_comp_dir
          if (a.name === 0x10 && typeof val === 'number') stmtList = val; // DW_AT_stmt_list
        }
        if (compDir && stmtList !== undefined) {
          result.set(stmtList, compDir);
        }
      }
    }
    r.offset = cuEnd;
  }

  return result;
}

function extractBaseName(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function readDwarf5FormValue(
  r: DwarfReader,
  form: number,
  is64BitDwarf: boolean,
  littleEndian: boolean,
  lineStrBytes?: Uint8Array,
  strBytes?: Uint8Array,
  strOffsetsBytes?: Uint8Array,
): string | number {
  switch (form) {
    case 0x08: // DW_FORM_string
      return r.cstr();
    case 0x1f: // DW_FORM_line_strp
    case 0x0e: { // DW_FORM_strp
      const off = is64BitDwarf ? r.u64() : r.u32();
      return readUtf8CStringAt(form === 0x0e ? strBytes : lineStrBytes, off);
    }
    case 0x1a: // DW_FORM_strx
      return readStrOffsetsEntry(strOffsetsBytes, strBytes, r.uleb(), is64BitDwarf, littleEndian);
    case 0x25: // DW_FORM_strx1
      return readStrOffsetsEntry(strOffsetsBytes, strBytes, r.u8(), is64BitDwarf, littleEndian);
    case 0x26: // DW_FORM_strx2
      return readStrOffsetsEntry(strOffsetsBytes, strBytes, r.u16(), is64BitDwarf, littleEndian);
    case 0x27: { // DW_FORM_strx3
      const b0 = r.u8();
      const b1 = r.u8();
      const b2 = r.u8();
      const idx = littleEndian ? b0 | (b1 << 8) | (b2 << 16) : (b0 << 16) | (b1 << 8) | b2;
      return readStrOffsetsEntry(strOffsetsBytes, strBytes, idx, is64BitDwarf, littleEndian);
    }
    case 0x28: // DW_FORM_strx4
      return readStrOffsetsEntry(strOffsetsBytes, strBytes, r.u32(), is64BitDwarf, littleEndian);
    case 0x0b: // DW_FORM_data1
      return r.u8();
    case 0x05: // DW_FORM_data2
      return r.u16();
    case 0x06: // DW_FORM_data4
      return r.u32();
    case 0x07: // DW_FORM_data8
      return r.u64();
    case 0x0f: // DW_FORM_udata
      return r.uleb();
    case 0x0d: // DW_FORM_sdata
      return r.sleb();
    case 0x1e: // DW_FORM_data16 (MD5)
      r.skip(16);
      return 0;
    case 0x0a: { // DW_FORM_block1
      const len = r.u8();
      r.skip(len);
      return 0;
    }
    default:
      return 0;
  }
}

/**
 * Decodes `.debug_line` (DWARF v2–v5) into an address -> source location map.
 * Safe against truncated or exotic vendor DWARF units.
 */
export function parseDwarfLineSection(
  debugLineBytes: Uint8Array,
  littleEndian: boolean,
  elfClass: 32 | 64,
  debugLineStrBytes?: Uint8Array,
  debugStrBytes?: Uint8Array,
  compDirsByOffset?: Map<number, string>,
  debugStrOffsetsBytes?: Uint8Array,
): DwarfLineParseResult {
  const addressToLine = new Map<number, DwarfLineLocation>();
  const uniqueFiles = new Set<string>();
  let unitCount = 0;

  if (!debugLineBytes || debugLineBytes.byteLength < 12) {
    return { addressToLine, files: [], unitCount: 0 };
  }

  const r = new DwarfReader(debugLineBytes, littleEndian);
  const maxRecords = 250_000;

  while (r.offset + 10 <= r.length && addressToLine.size < maxRecords) {
    const unitStart = r.offset;
    let unitLength = r.u32();
    let is64BitDwarf = false;
    if (unitLength === 0xffffffff) {
      is64BitDwarf = true;
      unitLength = r.u64();
    }
    if (unitLength < 6 || r.offset + unitLength > r.length) break;

    const unitEnd = r.offset + unitLength;
    const version = r.u16();
    if (version < 2 || version > 5) {
      r.offset = unitEnd;
      continue;
    }

    let addressSize = elfClass === 64 ? 8 : 4;
    if (version >= 5) {
      addressSize = r.u8() || addressSize;
      r.u8(); // segment_selector_size
    }

    const headerLength = is64BitDwarf ? r.u64() : r.u32();
    const programStart = r.offset + headerLength;
    if (programStart > unitEnd) {
      r.offset = unitEnd;
      continue;
    }

    const minInstLen = Math.max(1, r.u8());
    const maxOpsPerInst = version >= 4 ? Math.max(1, r.u8()) : 1;
    const defaultIsStmt = r.u8() !== 0;
    const lineBase = r.s8();
    const lineRange = Math.max(1, r.u8());
    const opcodeBase = r.u8();

    const stdOpcodeLengths: number[] = [0];
    for (let i = 1; i < opcodeBase; i++) {
      stdOpcodeLengths.push(r.u8());
    }

    const compDir = compDirsByOffset?.get(unitStart) ?? '';
    const directories: string[] = [];
    const fileEntries: Array<{ path: string; fileName: string }> = [];

    if (version < 5) {
      // DWARF v2-v4: 1-based directory & file index (index 0 = compilation dir)
      directories.push(compDir);
      while (r.offset < programStart) {
        const d = r.cstr();
        if (!d) break;
        directories.push(compDir && !isAbsoluteSourcePath(d) ? normalizeSourcePath(compDir, d) : d);
      }
      fileEntries.push({ path: '', fileName: '' });
      while (r.offset < programStart) {
        const name = r.cstr();
        if (!name) break;
        const dirIdx = r.uleb();
        r.uleb(); // mtime
        r.uleb(); // size
        const full = normalizeSourcePath(directories[dirIdx] || compDir, name);
        fileEntries.push({ path: full, fileName: extractBaseName(full) });
        uniqueFiles.add(full);
      }
    } else {
      // DWARF v5: 0-based directory & file table with format descriptors
      const dirFmtCount = r.u8();
      const dirFmts: Array<{ contentType: number; form: number }> = [];
      for (let i = 0; i < dirFmtCount; i++) {
        dirFmts.push({ contentType: r.uleb(), form: r.uleb() });
      }
      const dirCount = r.uleb();
      for (let i = 0; i < dirCount; i++) {
        let dirPath = '';
        for (const fmt of dirFmts) {
          const val = readDwarf5FormValue(
            r,
            fmt.form,
            is64BitDwarf,
            littleEndian,
            debugLineStrBytes,
            debugStrBytes,
            debugStrOffsetsBytes,
          );
          if (fmt.contentType === 1 && typeof val === 'string') dirPath = val;
        }
        const effectiveCompDir = i === 0 ? (dirPath || compDir) : (directories[0] || compDir);
        const resolvedDir =
          i > 0 && effectiveCompDir && dirPath && !isAbsoluteSourcePath(dirPath)
            ? normalizeSourcePath(effectiveCompDir, dirPath)
            : dirPath || (i === 0 ? compDir : '');
        directories.push(resolvedDir);
      }

      const fileFmtCount = r.u8();
      const fileFmts: Array<{ contentType: number; form: number }> = [];
      for (let i = 0; i < fileFmtCount; i++) {
        fileFmts.push({ contentType: r.uleb(), form: r.uleb() });
      }
      const fileCount = r.uleb();
      for (let i = 0; i < fileCount; i++) {
        let fName = '';
        let dirIdx = 0;
        for (const fmt of fileFmts) {
          const val = readDwarf5FormValue(
            r,
            fmt.form,
            is64BitDwarf,
            littleEndian,
            debugLineStrBytes,
            debugStrBytes,
            debugStrOffsetsBytes,
          );
          if (fmt.contentType === 1 && typeof val === 'string') fName = val;
          if (fmt.contentType === 2 && typeof val === 'number') dirIdx = val;
        }
        const full = normalizeSourcePath(directories[dirIdx] || directories[0] || compDir, fName);
        fileEntries.push({ path: full, fileName: extractBaseName(full) });
        if (full) uniqueFiles.add(full);
      }
    }

    // Run line number state machine
    r.offset = programStart;
    unitCount++;

    let address = 0;
    let opIndex = 0;
    let fileIdx = 1;
    let line = 1;
    let column = 0;
    let isStmt = defaultIsStmt;

    const resetRegs = () => {
      address = 0;
      opIndex = 0;
      fileIdx = 1;
      line = 1;
      column = 0;
      isStmt = defaultIsStmt;
    };
    resetRegs();

    // A row covers [address, next address). Duplicate PCs are zero-width
    // views until the last row, and end_sequence never starts a source line.
    let pending: { start: number; path: string; fileName: string; line: number; column: number } | undefined;
    const emitRow = (endSequence = false) => {
      if (pending && address > pending.start) {
        const { start, ...location } = pending;
        addressToLine.set(start, { ...location, endAddress: address });
      }
      const entry = fileEntries[fileIdx];
      pending = !endSequence && line > 0 && entry?.fileName
        ? { start: address, ...entry, line, column }
        : undefined;
    };

    const advancePc = (opAdvance: number) => {
      const total = opIndex + opAdvance;
      address = (address + minInstLen * Math.floor(total / maxOpsPerInst)) >>> 0;
      opIndex = total % maxOpsPerInst;
    };

    while (r.offset < unitEnd && addressToLine.size < maxRecords) {
      const opcode = r.u8();

      if (opcode === 0) {
        // Extended opcode
        const extLen = r.uleb();
        const extEnd = Math.min(unitEnd, r.offset + extLen);
        if (extLen === 0) continue;
        const subOp = r.u8();
        if (subOp === 1) {
          // DW_LNE_end_sequence
          emitRow(true);
          resetRegs();
        } else if (subOp === 2) {
          // DW_LNE_set_address
          address = addressSize === 8 ? r.u64() >>> 0 : r.u32() >>> 0;
          opIndex = 0;
        } else if (subOp === 3) {
          // DW_LNE_define_file
          const name = r.cstr();
          const dIdx = r.uleb();
          r.uleb();
          r.uleb();
          const full = normalizeSourcePath(directories[dIdx], name);
          fileEntries.push({ path: full, fileName: extractBaseName(full) });
          uniqueFiles.add(full);
        }
        r.offset = extEnd;
      } else if (opcode < opcodeBase) {
        // Standard opcodes 1..12
        switch (opcode) {
          case 1: // DW_LNS_copy
            emitRow();
            break;
          case 2: // DW_LNS_advance_pc
            advancePc(r.uleb());
            break;
          case 3: // DW_LNS_advance_line
            line += r.sleb();
            break;
          case 4: // DW_LNS_set_file
            fileIdx = r.uleb();
            break;
          case 5: // DW_LNS_set_column
            column = r.uleb();
            break;
          case 6: // DW_LNS_negate_stmt
            isStmt = !isStmt;
            void isStmt;
            break;
          case 7: // DW_LNS_set_basic_block
            break;
          case 8: { // DW_LNS_const_add_pc
            const opAdv = Math.floor((255 - opcodeBase) / lineRange);
            advancePc(opAdv);
            break;
          }
          case 9: // DW_LNS_fixed_advance_pc
            address = (address + r.u16()) >>> 0;
            opIndex = 0;
            break;
          case 10: // DW_LNS_set_prologue_end
          case 11: // DW_LNS_set_epilogue_begin
            break;
          case 12: // DW_LNS_set_isa
            r.uleb();
            break;
          default: {
            const argCount = stdOpcodeLengths[opcode] ?? 0;
            for (let a = 0; a < argCount; a++) r.uleb();
            break;
          }
        }
      } else {
        // Special opcode
        const adjusted = opcode - opcodeBase;
        const opAdvance = Math.floor(adjusted / lineRange);
        advancePc(opAdvance);
        line += lineBase + (adjusted % lineRange);
        emitRow();
      }
    }

    r.offset = unitEnd;
  }

  return {
    addressToLine,
    files: Array.from(uniqueFiles),
    unitCount,
  };
}
