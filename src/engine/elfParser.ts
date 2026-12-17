// SPDX-License-Identifier: BSD-3-Clause
import { parseRiscvIsaString } from './riscvIsa';
import {
  CpuArchitecture,
  DwarfTypeDef,
  DwarfVariableDef,
  ElfHeader,
  ElfProgramHeader,
  ElfSectionHeader,
  ElfSymbol,
  MemoryFootprint,
  ParsedElfImage,
  RiscvIsaExtensions,
  SourceFile,
} from '../types/debugger';
import { disassembleCodeSection } from './disassembler';
import { extractUnitCompDirs, parseDwarfLineSection } from './dwarfLineParser';
import { parseDwarfInfoSection } from './dwarfInfoParser';

const ELF_TYPE_NAMES: Record<number, string> = {
  0: 'ET_NONE',
  1: 'ET_REL (Relocatable)',
  2: 'ET_EXEC (Executable)',
  3: 'ET_DYN (Shared/PIE)',
  4: 'ET_CORE',
};

const ELF_MACHINE_NAMES: Record<number, string> = {
  3: 'Intel x86',
  8: 'MIPS',
  40: 'ARM (Cortex-M / ARMv7)',
  62: 'AMD x86-64',
  183: 'ARM AArch64',
  243: 'RISC-V (RV32/RV64)',
};

const PT_NAMES: Record<number, string> = {
  0: 'PT_NULL',
  1: 'PT_LOAD',
  2: 'PT_DYNAMIC',
  3: 'PT_INTERP',
  4: 'PT_NOTE',
  6: 'PT_PHDR',
  7: 'PT_TLS',
  0x70000001: 'PT_ARM_EXIDX',
  0x70000003: 'PT_RISCV_ATTRIBUTES',
};

const SHT_NAMES: Record<number, string> = {
  0: 'SHT_NULL',
  1: 'SHT_PROGBITS',
  2: 'SHT_SYMTAB',
  3: 'SHT_STRTAB',
  4: 'SHT_RELA',
  7: 'SHT_NOTE',
  8: 'SHT_NOBITS',
  9: 'SHT_REL',
  11: 'SHT_DYNSYM',
  14: 'SHT_INIT_ARRAY',
  15: 'SHT_FINI_ARRAY',
  0x70000003: 'SHT_RISCV_ATTRIBUTES',
};

const SHF_WRITE = 0x1;
const SHF_ALLOC = 0x2;
const SHF_EXECINSTR = 0x4;
const SHF_COMPRESSED = 0x800;

function readCString(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset >= bytes.length) return '';
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) end++;
  let out = '';
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function extractRiscvAttributesIsa(sections: ElfSectionHeader[]): string | undefined {
  const attrSec = sections.find(
    (s) => s.name === '.riscv.attributes' || s.type === 0x70000003
  );
  if (!attrSec || attrSec.data.length < 16) return undefined;

  // Scan for "rv32..." null-terminated ISA string inside .riscv.attributes (Tag_RISCV_arch = 5)
  const text = Array.from(attrSec.data)
    .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '\0'))
    .join('');
  const match = text.match(/rv32[a-z0-9_]+/i);
  return match ? match[0] : undefined;
}

function formatIsaSummary(ext: RiscvIsaExtensions): string {
  const isG = ext.I && ext.M && ext.A && ext.F && ext.D && ext.Zicsr && ext.Zifencei;
  let str = 'RV32';
  if (isG) {
    str += 'G';
  } else {
    if (ext.I) str += 'I';
    if (ext.M) str += 'M';
    if (ext.A) str += 'A';
    if (ext.F) str += 'F';
    if (ext.D) str += 'D';
  }
  if (ext.C) str += 'C';
  const hasFullB = ext.Zba && ext.Zbb && ext.Zbs;
  if (hasFullB) {
    str += 'B';
    if (ext.Zbc) str += '_Zbc';
  } else {
    const subs: string[] = [];
    if (!isG && ext.Zicsr) subs.push('Zicsr');
    if (!isG && ext.Zifencei) subs.push('Zifencei');
    if (ext.Zba) subs.push('Zba');
    if (ext.Zbb) subs.push('Zbb');
    if (ext.Zbc) subs.push('Zbc');
    if (ext.Zbs) subs.push('Zbs');
    if (subs.length > 0) str += '_' + subs.join('_');
  }
  if (ext.XAndes) str += '_XAndes';
  return str;
}

function formatSectionFlags(flags: number): string {
  const parts: string[] = [];
  if (flags & SHF_WRITE) parts.push('W');
  if (flags & SHF_ALLOC) parts.push('A');
  if (flags & SHF_EXECINSTR) parts.push('X');
  return parts.length > 0 ? parts.join('') : '—';
}

function formatPhFlags(flags: number): string {
  return `${flags & 4 ? 'R' : '-'}${flags & 2 ? 'W' : '-'}${flags & 1 ? 'X' : '-'}`;
}

export function parseElfBinary(
  rawBytes: Uint8Array,
  fileName: string,
  options?: {
    debug?: import('./nativeDebug').NativeMetadata;
    decompressedSections?: Record<string, Uint8Array>;
    id?: string;
    isBuiltIn?: boolean;
    builtInProfile?: 'cortex-m4-pid' | 'rv32gcb-foc';
    sourceFiles?: SourceFile[];
  }
): ParsedElfImage {
  if (rawBytes.byteLength < 52) {
    throw new Error('文件过小，不是有效的 ELF 二进制镜像（头部不足 52 字节）。');
  }
  if (
    rawBytes[0] !== 0x7f ||
    rawBytes[1] !== 0x45 ||
    rawBytes[2] !== 0x4c ||
    rawBytes[3] !== 0x46
  ) {
    throw new Error('ELF 魔数校验失败：文件头不是 \\x7fELF，请确认上传的是编译产物 .elf 文件。');
  }

  const elfClass = rawBytes[4] === 2 ? 64 : 32;
  const littleEndian = rawBytes[5] !== 2;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  const readU16 = (off: number) => view.getUint16(off, littleEndian);
  const readU32 = (off: number) => view.getUint32(off, littleEndian);
  const readU64AsNum = (off: number) => {
    const lo = view.getUint32(off, littleEndian);
    const hi = view.getUint32(off + 4, littleEndian);
    return littleEndian ? hi * 0x100000000 + lo : lo * 0x100000000 + hi;
  };

  const eType = readU16(16);
  const eMachine = readU16(18);
  const eVersion = readU32(20);

  let entryPoint: number;
  let phOff: number;
  let shOff: number;
  let flags: number;
  let ehSize: number;
  let phEntSize: number;
  let phNum: number;
  let shEntSize: number;
  let shNum: number;
  let shStrNdx: number;

  if (elfClass === 32) {
    entryPoint = readU32(24);
    phOff = readU32(28);
    shOff = readU32(32);
    flags = readU32(36);
    ehSize = readU16(40);
    phEntSize = readU16(42);
    phNum = readU16(44);
    shEntSize = readU16(46);
    shNum = readU16(48);
    shStrNdx = readU16(50);
  } else {
    entryPoint = readU64AsNum(24);
    phOff = readU64AsNum(32);
    shOff = readU64AsNum(40);
    flags = readU32(48);
    ehSize = readU16(52);
    phEntSize = readU16(54);
    phNum = readU16(56);
    shEntSize = readU16(58);
    shNum = readU16(60);
    shStrNdx = readU16(62);
  }

  let architecture: CpuArchitecture = 'OTHER';
  if (eMachine === 40) architecture = 'ARM_CORTEX_M';
  else if (eMachine === 243) architecture = 'RISCV_RV32';

  // Parse Program Headers
  const programHeaders: ElfProgramHeader[] = [];
  for (let i = 0; i < phNum; i++) {
    const base = phOff + i * phEntSize;
    if (base + phEntSize > rawBytes.byteLength) break;
    if (elfClass === 32) {
      const pType = readU32(base);
      const pOffset = readU32(base + 4);
      const pVaddr = readU32(base + 8);
      const pPaddr = readU32(base + 12);
      const pFilesz = readU32(base + 16);
      const pMemsz = readU32(base + 20);
      const pFlags = readU32(base + 24);
      const pAlign = readU32(base + 28);
      programHeaders.push({
        index: i,
        type: pType,
        typeName: PT_NAMES[pType] ?? `0x${pType.toString(16)}`,
        flags: pFlags,
        flagsText: formatPhFlags(pFlags),
        offset: pOffset,
        vaddr: pVaddr,
        paddr: pPaddr,
        filesz: pFilesz,
        memsz: pMemsz,
        align: pAlign,
      });
    } else {
      const pType = readU32(base);
      const pFlags = readU32(base + 4);
      const pOffset = readU64AsNum(base + 8);
      const pVaddr = readU64AsNum(base + 16);
      const pPaddr = readU64AsNum(base + 24);
      const pFilesz = readU64AsNum(base + 32);
      const pMemsz = readU64AsNum(base + 40);
      const pAlign = readU64AsNum(base + 48);
      programHeaders.push({
        index: i,
        type: pType,
        typeName: PT_NAMES[pType] ?? `0x${pType.toString(16)}`,
        flags: pFlags,
        flagsText: formatPhFlags(pFlags),
        offset: pOffset,
        vaddr: pVaddr,
        paddr: pPaddr,
        filesz: pFilesz,
        memsz: pMemsz,
        align: pAlign,
      });
    }
  }

  // Parse raw Section Headers
  const rawSections: Array<Omit<ElfSectionHeader, 'name' | 'region'> & { nameOffset: number }> = [];
  for (let i = 0; i < shNum; i++) {
    const base = shOff + i * shEntSize;
    if (base + shEntSize > rawBytes.byteLength) break;
    if (elfClass === 32) {
      const shName = readU32(base);
      const shType = readU32(base + 4);
      const shFlags = readU32(base + 8);
      const shAddr = readU32(base + 12);
      const shOffset = readU32(base + 16);
      const shSize = readU32(base + 20);
      const shLink = readU32(base + 24);
      const shInfo = readU32(base + 28);
      const shAddralign = readU32(base + 32);
      const shEntsize = readU32(base + 36);
      const data =
        shType === 8 || shOffset + shSize > rawBytes.byteLength
          ? new Uint8Array(0)
          : rawBytes.slice(shOffset, shOffset + shSize);
      rawSections.push({
        index: i,
        nameOffset: shName,
        type: shType,
        typeName: SHT_NAMES[shType] ?? `0x${shType.toString(16)}`,
        flags: shFlags,
        flagsText: formatSectionFlags(shFlags),
        addr: shAddr,
        offset: shOffset,
        size: shSize,
        link: shLink,
        info: shInfo,
        addralign: shAddralign,
        entsize: shEntsize,
        data,
      });
    } else {
      const shName = readU32(base);
      const shType = readU32(base + 4);
      const shFlags = readU64AsNum(base + 8);
      const shAddr = readU64AsNum(base + 16);
      const shOffset = readU64AsNum(base + 24);
      const shSize = readU64AsNum(base + 32);
      const shLink = readU32(base + 40);
      const shInfo = readU32(base + 44);
      const shAddralign = readU64AsNum(base + 48);
      const shEntsize = readU64AsNum(base + 56);
      const data =
        shType === 8 || shOffset + shSize > rawBytes.byteLength
          ? new Uint8Array(0)
          : rawBytes.slice(shOffset, shOffset + shSize);
      rawSections.push({
        index: i,
        nameOffset: shName,
        type: shType,
        typeName: SHT_NAMES[shType] ?? `0x${shType.toString(16)}`,
        flags: shFlags,
        flagsText: formatSectionFlags(shFlags),
        addr: shAddr,
        offset: shOffset,
        size: shSize,
        link: shLink,
        info: shInfo,
        addralign: shAddralign,
        entsize: shEntsize,
        data,
      });
    }
  }

  const shStrData = rawSections[shStrNdx]?.data ?? new Uint8Array(0);
  const sections: ElfSectionHeader[] = rawSections.map((sec) => {
    const name = readCString(shStrData, sec.nameOffset) || (sec.index === 0 ? '' : `sec_${sec.index}`);
    let region: 'FLASH' | 'RAM' | 'META' = 'META';
    if (sec.flags & SHF_ALLOC) {
      if (sec.type === 8 || (sec.flags & SHF_WRITE && !(sec.flags & SHF_EXECINSTR))) {
        region = 'RAM';
      } else {
        region = 'FLASH';
      }
    }
    return {
      index: sec.index,
      name,
      type: sec.type,
      typeName: sec.typeName,
      flags: sec.flags,
      flagsText: sec.flagsText,
      addr: sec.addr,
      offset: sec.offset,
      size: sec.size,
      link: sec.link,
      info: sec.info,
      addralign: sec.addralign,
      entsize: sec.entsize,
      data: sec.data,
      region,
    };
  });

  // Extract RISC-V ISA extensions & float ABI from .riscv.attributes + e_flags
  let andes = false;
  let isaString: string | undefined;
  let riscvExtensions: RiscvIsaExtensions | undefined;
  let floatAbi: 'soft' | 'single' | 'double' | undefined;

  if (architecture === 'RISCV_RV32') {
    const efFloat = (flags >>> 1) & 0x3;
    floatAbi = efFloat === 2 ? 'double' : efFloat === 1 ? 'single' : 'soft';
    const attrIsa = extractRiscvAttributesIsa(sections);
    if (attrIsa) {
      andes = /_xandes/i.test(attrIsa);
      riscvExtensions = parseRiscvIsaString(attrIsa);
      isaString = `${formatIsaSummary(riscvExtensions)} (${attrIsa})`;
    } else {
      const hasRvc = (flags & 0x1) !== 0;
      riscvExtensions = {
        I: true,
        M: true,
        A: true,
        F: floatAbi === 'single' || floatAbi === 'double',
        D: floatAbi === 'double',
        C: hasRvc,
        Zicsr: true,
        Zifencei: true,
        Zba: false,
        Zbb: false,
        Zbc: false,
        Zbs: false,
        XAndes: false,
      };
      isaString = formatIsaSummary(riscvExtensions);
    }
  } else if (architecture === 'ARM_CORTEX_M') {
    isaString = 'ARMv7E-M (Thumb-2 + FPv4-SP)';
    floatAbi = 'single';
  }

  const header: ElfHeader = {
    elfClass,
    endianness: littleEndian ? 'little' : 'big',
    type: eType,
    typeName: ELF_TYPE_NAMES[eType] ?? `0x${eType.toString(16)}`,
    machine: eMachine,
    machineName: ELF_MACHINE_NAMES[eMachine] ?? `Machine #${eMachine}`,
    architecture,
    isaString,
    riscvExtensions,
    floatAbi,
    version: eVersion,
    entryPoint,
    phOff,
    shOff,
    flags,
    ehSize,
    phEntSize,
    phNum,
    shEntSize,
    shNum,
    shStrNdx,
  };

  // Parse Symbol Tables (.symtab / .dynsym)
  const symbols: ElfSymbol[] = [];
  const symSections = sections.filter((s) => s.type === 2 || s.type === 11);
  for (const symSec of symSections) {
    const strSec = sections[symSec.link];
    const strData = strSec?.data ?? new Uint8Array(0);
    const entSize = symSec.entsize || (elfClass === 32 ? 16 : 24);
    const count = Math.floor(symSec.data.byteLength / entSize);
    const sView = new DataView(symSec.data.buffer, symSec.data.byteOffset, symSec.data.byteLength);

    for (let i = 0; i < count; i++) {
      const off = i * entSize;
      let stName: number;
      let stValue: number;
      let stSize: number;
      let stInfo: number;
      let stShndx: number;

      if (elfClass === 32) {
        stName = sView.getUint32(off, littleEndian);
        stValue = sView.getUint32(off + 4, littleEndian);
        stSize = sView.getUint32(off + 8, littleEndian);
        stInfo = sView.getUint8(off + 12);
        stShndx = sView.getUint16(off + 14, littleEndian);
      } else {
        stName = sView.getUint32(off, littleEndian);
        stInfo = sView.getUint8(off + 4);
        stShndx = sView.getUint16(off + 6, littleEndian);
        stValue = sView.getUint32(off + 8, littleEndian);
        stSize = sView.getUint32(off + 16, littleEndian);
      }

      const name = readCString(strData, stName);
      if (!name) continue;

      const bindNum = stInfo >>> 4;
      const typeNum = stInfo & 0xf;
      const bind: ElfSymbol['bind'] =
        bindNum === 0 ? 'LOCAL' : bindNum === 1 ? 'GLOBAL' : bindNum === 2 ? 'WEAK' : 'OTHER';
      const type: ElfSymbol['type'] =
        typeNum === 0
          ? 'NOTYPE'
          : typeNum === 1
          ? 'OBJECT'
          : typeNum === 2
          ? 'FUNC'
          : typeNum === 3
          ? 'SECTION'
          : typeNum === 4
          ? 'FILE'
          : 'OTHER';

      symbols.push({
        index: symbols.length,
        name,
        value: stValue,
        size: stSize,
        bind,
        type,
        sectionIndex: stShndx,
        sectionName: sections[stShndx]?.name ?? (stShndx === 0xfff1 ? 'ABS' : 'UND'),
      });
    }
  }

  // Compute Flash & RAM footprint
  const flashColors = ['#06B6D4', '#38BDF8', '#0284C7', '#0891B2'];
  const ramColors = ['#F59E0B', '#D97706', '#10B981', '#6366F1'];
  const flashSegments: MemoryFootprint['flashSegments'] = [];
  const ramSegments: MemoryFootprint['ramSegments'] = [];

  for (const sec of sections) {
    if (!(sec.flags & SHF_ALLOC) || sec.size === 0) continue;
    if (sec.region === 'FLASH') {
      flashSegments.push({
        name: sec.name,
        addr: sec.addr,
        size: sec.size,
        color: flashColors[flashSegments.length % flashColors.length]!,
      });
    } else if (sec.region === 'RAM') {
      ramSegments.push({
        name: sec.name,
        addr: sec.addr,
        size: sec.size,
        color: ramColors[ramSegments.length % ramColors.length]!,
      });
      // Initialized .data also occupies Flash LMA
      if (sec.type !== 8) {
        flashSegments.push({
          name: `${sec.name} (LMA)`,
          addr: sec.addr,
          size: sec.size,
          color: '#64748B',
        });
      }
    }
  }

  const flashUsed = flashSegments.reduce((acc, s) => acc + s.size, 0);
  const ramUsed = ramSegments.reduce((acc, s) => acc + s.size, 0);
  const flashCapacity = Math.max(256 * 1024, Math.pow(2, Math.ceil(Math.log2(Math.max(flashUsed * 2, 65536)))));
  const ramCapacity = Math.max(64 * 1024, Math.pow(2, Math.ceil(Math.log2(Math.max(ramUsed * 2, 16384)))));

  const footprint: MemoryFootprint = {
    flashUsed,
    flashCapacity,
    ramUsed,
    ramCapacity,
    flashSegments,
    ramSegments,
  };

  // Disassemble executable code sections (.text, .isr_vector code, etc.)
  const execSections = sections.filter(
    (s) => (s.flags & SHF_EXECINSTR) !== 0 && s.data.byteLength > 0
  );
  const instructions = execSections.flatMap((sec) => {
    let data = sec.data;
    if (andes && sec.name === '.text' && symbols.some(s => s.name === '__fw_size__') &&
        symbols.some(s => s.name === '__fast_load_addr__')) {
      // HPM linker scripts append anonymous .rodata before named constants.
      // Require a sized final function, a code mapping and a following object.
      const local = symbols.filter(s => s.sectionIndex === sec.index);
      let end = sec.addr;
      for (const s of local) {
        if (s.type === 'FUNC' && s.size) end = Math.max(end, s.value + s.size);
      }
      if (end > sec.addr && local.some(s => s.type === 'NOTYPE' && s.name.startsWith('$x')) &&
          local.some(s => s.type === 'OBJECT' && s.value >= end && s.size) &&
          !local.some(s => s.value >= end && (s.type === 'FUNC' || s.name.startsWith('$x')))) {
        data = data.subarray(0, end - sec.addr);
      }
    }
    return disassembleCodeSection(data, sec.addr, architecture, littleEndian, symbols, undefined, andes);
  });

  // Parse DWARF .debug_line section if present (GCC / Clang -g ELFs)
  const debugSectionData = (name: string): Uint8Array | undefined => {
    const decompressed = options?.decompressedSections?.[name];
    if (decompressed && decompressed.byteLength > 0) return decompressed;
    const sec = sections.find(
      (s) => s.name === name && s.data.byteLength > 0 && (s.flags & SHF_COMPRESSED) === 0,
    );
    return sec?.data;
  };

  let dwarfStats: ParsedElfImage['dwarfStats'];
  let dwarfAddressLines: ParsedElfImage['dwarfAddressLines'];
  const debugLineData = debugSectionData('.debug_line');
  const debugInfoData = debugSectionData('.debug_info');
  const debugAbbrevData = debugSectionData('.debug_abbrev');
  const debugStrData = debugSectionData('.debug_str');
  const debugLineStrData = debugSectionData('.debug_line_str');
  const debugStrOffsetsData = debugSectionData('.debug_str_offsets');
  const debug = options?.debug;
  if (debug) {
    const { rows, files, unitCount } = debug;
    const names = files.map(path => path.split('/').pop()!);
    dwarfAddressLines = [];
    let index = -1;
    for (const inst of instructions) {
      const address = inst.address >>> 0;
      if (index >= 0 && rows[index]![0] > address) index = -1;
      while (index + 1 < rows.length && rows[index + 1]![0] <= address) index++;
      if (index < 0 || address >= rows[index]![1]) continue;
      const [, , file, line] = rows[index]!;
      inst.sourceFile = names[file];
      inst.sourceLine = line;
      dwarfAddressLines.push([address, files[file]!, line]);
    }
    if (unitCount) dwarfStats = { unitCount, files, mappedAddresses: dwarfAddressLines.length };
  } else if (debugLineData) {
    const compDirs = extractUnitCompDirs(
      debugInfoData,
      debugAbbrevData,
      littleEndian,
      debugStrData,
      debugLineStrData,
      debugStrOffsetsData,
    );
    const dwarfParsed = parseDwarfLineSection(
      debugLineData,
      littleEndian,
      elfClass,
      debugLineStrData,
      debugStrData,
      compDirs,
      debugStrOffsetsData,
    );
    if (dwarfParsed.addressToLine.size > 0) {
      dwarfAddressLines = [];
      // Keep the same address mapping for the source gutter and disassembly.
      const rows = [...dwarfParsed.addressToLine.entries()].sort(([a], [b]) => a - b);
      let index = -1;
      let lastAddress = -1;
      for (const inst of instructions) {
        const address = inst.address >>> 0;
        if (address < lastAddress) index = -1; // Sections can be out of address order.
        lastAddress = address;
        while (index + 1 < rows.length && rows[index + 1]![0] <= address) index++;
        if (index < 0) continue;
        const loc = rows[index]![1];
        if (address >= loc.endAddress) continue;
        inst.sourceFile = loc.fileName;
        inst.sourceLine = loc.line;
        dwarfAddressLines.push([address, loc.path, loc.line]);
      }
      dwarfStats = {
        unitCount: dwarfParsed.unitCount,
        mappedAddresses: dwarfAddressLines.length,
        files: dwarfParsed.files,
      };
    }
  }

  // Attach source line mapping if provided (for built-in demos)
  const sourceFiles = options?.sourceFiles ?? [];
  if (sourceFiles.length > 0) {
    const addrToSrc = new Map<number, { file: string; line: number }>();
    for (const sf of sourceFiles) {
      for (const ln of sf.lines) {
        for (const a of ln.addresses) {
          addrToSrc.set(a >>> 0, { file: sf.name, line: ln.line });
        }
      }
    }
    for (const inst of instructions) {
      const mapped = addrToSrc.get(inst.address >>> 0);
      if (mapped) {
        inst.sourceFile = mapped.file;
        inst.sourceLine = mapped.line;
      }
    }
  }

  // Parse DWARF .debug_info + .debug_abbrev + .debug_str for C structs & variables
  let dwarfTypes: Record<string, DwarfTypeDef> | undefined;
  let dwarfVariables: DwarfVariableDef[] | undefined;
  if (debug) {
    dwarfTypes = debug.types;
    dwarfVariables = debug.variables;
  } else if (debugInfoData && debugAbbrevData) {
    const infoParsed = parseDwarfInfoSection(
      debugInfoData,
      debugAbbrevData,
      littleEndian,
      debugStrData
    );
    if (Object.keys(infoParsed.types).length > 0) {
      dwarfTypes = infoParsed.types;
    }
    if (infoParsed.variables.length > 0) {
      dwarfVariables = infoParsed.variables;
    }
  }

  // Built-in demo firmwares: provide rich struct type metadata matching live SRAM layout
  if (!dwarfTypes && options?.builtInProfile === 'cortex-m4-pid') {
    dwarfTypes = {
      PidController_t: {
        name: 'PidController_t',
        byteSize: 32,
        kind: 'struct',
        fields: [
          { name: 'setpoint_rpm', offset: 0, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'motor_rpm', offset: 4, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'pwm_duty_pct', offset: 8, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'phase_current_a', offset: 12, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'kp', offset: 16, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'ki', offset: 20, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'kd', offset: 24, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'mosfet_temp_c', offset: 28, typeName: 'float', byteSize: 4, kind: 'float' },
        ],
      },
    };
    dwarfVariables = [
      {
        name: 'g_pid_ctx',
        address: 0x20000000,
        typeName: 'PidController_t',
        byteSize: 32,
        scope: 'global',
      },
    ];
  } else if (!dwarfTypes && options?.builtInProfile === 'rv32gcb-foc') {
    dwarfTypes = {
      FocEstimator_t: {
        name: 'FocEstimator_t',
        byteSize: 36,
        kind: 'struct',
        fields: [
          { name: 'pitch_deg', offset: 0, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'gyro_dps', offset: 4, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'iq_amp', offset: 8, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'svpwm_duty', offset: 12, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'kalman_q', offset: 24, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'atomic_ticks', offset: 32, typeName: 'uint32_t', byteSize: 4, kind: 'uint' },
        ],
      },
    };
    dwarfVariables = [
      {
        name: 'g_foc_ctx',
        address: 0x80000000,
        typeName: 'FocEstimator_t',
        byteSize: 36,
        scope: 'global',
      },
    ];
  }

  return {
    id: options?.id ?? `elf-${Date.now()}`,
    fileName,
    fileSize: rawBytes.byteLength,
    isBuiltIn: options?.isBuiltIn ?? false,
    builtInProfile: options?.builtInProfile,
    header,
    programHeaders,
    sections,
    symbols,
    footprint,
    instructions,
    sourceFiles,
    nativeImageId: debug?.id,
    sourceVersions: debug?.sourceVersions,
    noncacheable: debug?.noncacheable ?? noncacheableRanges(sections, symbols),
    dwarfStats,
    dwarfAddressLines,
    dwarfStatements: debug?.statements,
    dwarfTypes,
    dwarfVariables,
    rawBytes,
  };
}

// Compatibility parser for non-Desktop transports. Use VMAs, never LMAs.
export function noncacheableRanges(sections: Pick<ElfSectionHeader, 'flags' | 'name' | 'size' | 'addr'>[],
  symbols: Pick<ElfSymbol, 'bind' | 'sectionIndex' | 'name' | 'value'>[]) {
  const ranges = sections.filter(s => (s.flags & 7) === 3 && s.size && s.addr + s.size < 2 ** 32 &&
    /^\.noncacheable(?:\.|$)/i.test(s.name)).map(s => [s.addr, s.addr + s.size] as [number, number]);
  const boundary = (name: string) => symbols.find(s =>
    s.name === name && s.bind === 'GLOBAL' && s.sectionIndex !== 0)?.value;
  const start = boundary('__noncacheable_start__'), end = boundary('__noncacheable_end__');
  if (start !== undefined && end !== undefined && start < end) ranges.push([start,end]);
  return ranges;
}
