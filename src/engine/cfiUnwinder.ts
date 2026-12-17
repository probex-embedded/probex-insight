// SPDX-License-Identifier: BSD-3-Clause
import { DwarfReader } from './dwarfReader';
import type { CpuArchitecture, ParsedElfImage } from '../types/debugger';

/**
 * DWARF `.debug_frame` / `.eh_frame` Call Frame Information (CFI) & `.ARM.exidx`
 * High-Precision Stack Unwinder.
 *
 * Enables exact call-stack unwinding on `-O2`/`-Os`/`-fomit-frame-pointer` ARM Cortex-M
 * and RISC-V RV32 ELF binaries without relying on frame-pointer chains or stack heuristics.
 */

export type CfiRegRule =
  | { kind: 'undefined' }
  | { kind: 'same' }
  | { kind: 'offset'; offset: number }
  | { kind: 'val_offset'; offset: number }
  | { kind: 'register'; reg: number };

export interface CfiCie {
  offset: number;
  version: number;
  augmentation: string;
  codeAlignmentFactor: number;
  dataAlignmentFactor: number;
  returnAddressRegister: number;
  fdePointerEncoding: number;
  initialInstructions: Uint8Array;
}

export interface CfiFde {
  cieOffset: number;
  initialLocation: number;
  addressRange: number;
  instructions: Uint8Array;
}

export interface CfiUnwindRow {
  location: number;
  cfaReg: number;
  cfaOffset: number;
  returnAddressRegister: number;
  regRules: Map<number, CfiRegRule>;
}

export interface ArmExidxEntry {
  funcStart: number;
  funcEnd: number;
  cantUnwind: boolean;
  compactOpcodes: number[];
}

export interface ParsedCfiTable {
  source: 'debug_frame' | 'eh_frame' | 'arm_exidx' | 'none';
  cies: Map<number, CfiCie>;
  fdes: CfiFde[];
  exidxEntries: ArmExidxEntry[];
}

export interface CfiUnwoundFrameResult {
  cfa: number;
  callerPc: number;
  callerSp: number;
  callerRegs: Record<number, number>;
  method: 'dwarf-cfi' | 'arm-exidx';
  detail: string;
}

function readEncodedPointer(
  cur: DwarfReader,
  encoding: number,
  sectionAddr: number,
  ptrFieldOffsetInSection: number
): number {
  if (encoding === 0xff || encoding === 0x00) {
    return cur.u32();
  }
  const format = encoding & 0x0f;
  const app = encoding & 0x70;
  let val: number;
  switch (format) {
    case 0x01:
      val = cur.uleb();
      break;
    case 0x02:
      val = cur.u16();
      break;
    case 0x03:
      val = cur.u32();
      break;
    case 0x09:
      val = cur.sleb();
      break;
    case 0x0a: {
      const u = cur.u16();
      val = u & 0x8000 ? u - 0x10000 : u;
      break;
    }
    case 0x0b:
      val = cur.i32();
      break;
    default:
      val = cur.u32();
      break;
  }
  if (app === 0x10) {
    // DW_EH_PE_pcrel
    return ((sectionAddr + ptrFieldOffsetInSection + val) >>> 0);
  }
  return val >>> 0;
}

function parseCfiSection(
  data: Uint8Array,
  sectionAddr: number,
  isEhFrame: boolean
): { cies: Map<number, CfiCie>; fdes: CfiFde[] } {
  const cies = new Map<number, CfiCie>();
  const fdes: CfiFde[] = [];
  const cur = new DwarfReader(data);

  while (cur.remaining() >= 4) {
    const entryStart = cur.offset;
    const length = cur.u32();
    if (length === 0) break;
    if (length === 0xffffffff) {
      // 64-bit DWARF not expected on 32-bit MCU targets; stop safely
      break;
    }
    const entryEnd = Math.min(cur.offset + length, data.byteLength);
    if (entryEnd <= cur.offset + 4) {
      cur.offset = entryEnd;
      continue;
    }

    const idFieldPos = cur.offset;
    const cieId = cur.u32();
    const isCie = isEhFrame ? cieId === 0 : cieId === 0xffffffff;

    if (isCie) {
      const version = cur.u8();
      const augmentation = cur.cstr();
      if (!isEhFrame && version >= 4) {
        // address_size + segment_selector_size
        cur.u8();
        cur.u8();
      }
      const codeAlignmentFactor = cur.uleb() || 1;
      const dataAlignmentFactor = cur.sleb() || -4;
      const returnAddressRegister = version === 1 ? cur.u8() : cur.uleb();

      let fdePointerEncoding = isEhFrame ? 0x1b : 0x03; // sdata4|pcrel for .eh_frame, udata4 for .debug_frame
      if (isEhFrame && augmentation.startsWith('z')) {
        const augLen = cur.uleb();
        const augEnd = Math.min(cur.offset + augLen, entryEnd);
        for (let i = 1; i < augmentation.length && cur.offset < augEnd; i++) {
          const ch = augmentation[i];
          if (ch === 'R') {
            fdePointerEncoding = cur.u8();
          } else if (ch === 'P') {
            const persEnc = cur.u8();
            readEncodedPointer(cur, persEnc, sectionAddr, cur.offset);
          } else if (ch === 'L') {
            cur.u8();
          }
        }
        cur.offset = augEnd;
      }

      const initialInstructions = data.subarray(cur.offset, entryEnd);
      cies.set(entryStart, {
        offset: entryStart,
        version,
        augmentation,
        codeAlignmentFactor,
        dataAlignmentFactor,
        returnAddressRegister,
        fdePointerEncoding,
        initialInstructions,
      });
    } else {
      const cieOffset = isEhFrame ? idFieldPos - cieId : cieId;
      const cie = cies.get(cieOffset);
      if (cie) {
        const locPos = cur.offset;
        const initialLocation = isEhFrame
          ? readEncodedPointer(cur, cie.fdePointerEncoding, sectionAddr, locPos)
          : cur.u32();
        const rangeEncoding = cie.fdePointerEncoding & 0x0f;
        const addressRange = isEhFrame
          ? readEncodedPointer(cur, rangeEncoding, sectionAddr, cur.offset)
          : cur.u32();

        if (isEhFrame && cie.augmentation.startsWith('z')) {
          const augLen = cur.uleb();
          cur.offset = Math.min(cur.offset + augLen, entryEnd);
        }

        const instructions = data.subarray(cur.offset, entryEnd);
        if (addressRange > 0) {
          fdes.push({
            cieOffset,
            initialLocation: initialLocation >>> 0,
            addressRange: addressRange >>> 0,
            instructions,
          });
        }
      }
    }

    cur.offset = entryEnd;
  }

  fdes.sort((a, b) => a.initialLocation - b.initialLocation);
  return { cies, fdes };
}

function decodePrel31(sectionAddr: number, offsetInSection: number, rawWord: number): number {
  // Sign-extend 31-bit offset
  let signed = rawWord & 0x7fffffff;
  if (signed & 0x40000000) {
    signed -= 0x80000000;
  }
  return ((sectionAddr + offsetInSection + signed) >>> 0);
}

/**
 * Parse `.ARM.exidx` compact unwinding index entries.
 * Each entry is 8 bytes: word0 = prel31 offset to function start,
 * word1 = 0x1 (EXIDX_CANTUNWIND), bit31=1 (inline compact model 0x80..), or prel31 to `.ARM.extab`.
 */
export function parseArmExidxEntries(elf: ParsedElfImage): ArmExidxEntry[] {
  const sec = elf.sections.find((s) => s.name === '.ARM.exidx' && s.data.byteLength >= 8);
  if (!sec) return [];
  const dv = new DataView(sec.data.buffer, sec.data.byteOffset, sec.data.byteLength);
  const count = Math.floor(sec.data.byteLength / 8);
  const rawEntries: Array<{ funcStart: number; cantUnwind: boolean; compactOpcodes: number[] }> = [];

  for (let i = 0; i < count; i++) {
    const off = i * 8;
    const w0 = dv.getUint32(off, true);
    const w1 = dv.getUint32(off + 4, true);
    const funcStart = decodePrel31(sec.addr, off, w0) & ~1;

    if (w1 === 0x00000001) {
      rawEntries.push({ funcStart, cantUnwind: true, compactOpcodes: [] });
      continue;
    }

    if ((w1 & 0x80000000) !== 0) {
      // Compact model 0 (0x80xxxxxx): 3 inline unwind opcodes in bits [23:16], [15:8], [7:0]
      const b1 = (w1 >>> 16) & 0xff;
      const b2 = (w1 >>> 8) & 0xff;
      const b3 = w1 & 0xff;
      rawEntries.push({
        funcStart,
        cantUnwind: false,
        compactOpcodes: [b1, b2, b3],
      });
    } else {
      // Points into .ARM.extab via prel31
      const extabSec = elf.sections.find((s) => s.name === '.ARM.extab' && s.data.byteLength >= 4);
      const extabAddr = decodePrel31(sec.addr, off + 4, w1);
      const opcodes: number[] = [];
      if (extabSec && extabAddr >= extabSec.addr && extabAddr + 4 <= extabSec.addr + extabSec.data.byteLength) {
        const rel = extabAddr - extabSec.addr;
        const extDv = new DataView(extabSec.data.buffer, extabSec.data.byteOffset, extabSec.data.byteLength);
        const header = extDv.getUint32(rel, true);
        if ((header & 0xff000000) === 0x81000000) {
          const extraWords = (header >>> 16) & 0xff;
          opcodes.push((header >>> 8) & 0xff, header & 0xff);
          for (let w = 0; w < extraWords && rel + 4 + (w + 1) * 4 <= extabSec.data.byteLength; w++) {
            const word = extDv.getUint32(rel + 4 + w * 4, true);
            opcodes.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff);
          }
        }
      }
      rawEntries.push({ funcStart, cantUnwind: opcodes.length === 0, compactOpcodes: opcodes });
    }
  }

  rawEntries.sort((a, b) => a.funcStart - b.funcStart);
  const entries: ArmExidxEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const nextStart = i + 1 < rawEntries.length ? rawEntries[i + 1]!.funcStart : rawEntries[i]!.funcStart + 0x1000;
    entries.push({
      funcStart: rawEntries[i]!.funcStart,
      funcEnd: Math.max(rawEntries[i]!.funcStart + 2, nextStart),
      cantUnwind: rawEntries[i]!.cantUnwind,
      compactOpcodes: rawEntries[i]!.compactOpcodes,
    });
  }
  return entries;
}

const cfiCache = new WeakMap<ParsedElfImage, ParsedCfiTable>();

/**
 * Parse `.debug_frame`, `.eh_frame`, and `.ARM.exidx` sections from a ParsedElfImage (cached).
 */
export function parseDwarfCfiSections(elf: ParsedElfImage): ParsedCfiTable {
  const cached = cfiCache.get(elf);
  if (cached) return cached;

  const debugFrame = elf.sections.find((s) => s.name === '.debug_frame' && s.data.byteLength >= 12);
  const ehFrame = elf.sections.find((s) => s.name === '.eh_frame' && s.data.byteLength >= 12);
  const exidxEntries = parseArmExidxEntries(elf);

  let table: ParsedCfiTable;
  if (debugFrame) {
    const parsed = parseCfiSection(debugFrame.data, debugFrame.addr, false);
    table = {
      source: parsed.fdes.length > 0 ? 'debug_frame' : exidxEntries.length > 0 ? 'arm_exidx' : 'none',
      cies: parsed.cies,
      fdes: parsed.fdes,
      exidxEntries,
    };
  } else if (ehFrame) {
    const parsed = parseCfiSection(ehFrame.data, ehFrame.addr, true);
    table = {
      source: parsed.fdes.length > 0 ? 'eh_frame' : exidxEntries.length > 0 ? 'arm_exidx' : 'none',
      cies: parsed.cies,
      fdes: parsed.fdes,
      exidxEntries,
    };
  } else {
    table = {
      source: exidxEntries.length > 0 ? 'arm_exidx' : 'none',
      cies: new Map(),
      fdes: [],
      exidxEntries,
    };
  }

  cfiCache.set(elf, table);
  return table;
}

interface CfiExecState {
  loc: number;
  cfaReg: number;
  cfaOffset: number;
  regRules: Map<number, CfiRegRule>;
  stack: Array<{ cfaReg: number; cfaOffset: number; regRules: Map<number, CfiRegRule> }>;
}

function executeCfiBytecode(
  bytes: Uint8Array,
  cie: CfiCie,
  state: CfiExecState,
  initialRules: Map<number, CfiRegRule>,
  targetPc: number | null
): void {
  const cur = new DwarfReader(bytes);
  while (cur.remaining() > 0) {
    if (targetPc !== null && state.loc > targetPc) break;

    const op = cur.u8();
    const high = op & 0xc0;
    const low = op & 0x3f;

    if (high === 0x40) {
      // DW_CFA_advance_loc
      const nextLoc = (state.loc + low * cie.codeAlignmentFactor) >>> 0;
      if (targetPc !== null && nextLoc > targetPc) break;
      state.loc = nextLoc;
      continue;
    }
    if (high === 0x80) {
      // DW_CFA_offset
      const factored = cur.uleb();
      state.regRules.set(low, { kind: 'offset', offset: factored * cie.dataAlignmentFactor });
      continue;
    }
    if (high === 0xc0) {
      // DW_CFA_restore
      const init = initialRules.get(low);
      if (init) state.regRules.set(low, { ...init });
      else state.regRules.delete(low);
      continue;
    }

    switch (op) {
      case 0x00: // DW_CFA_nop
        break;
      case 0x01: {
        // DW_CFA_set_loc
        const nextLoc = cur.u32();
        if (targetPc !== null && nextLoc > targetPc) return;
        state.loc = nextLoc;
        break;
      }
      case 0x02: {
        // DW_CFA_advance_loc1
        const nextLoc = (state.loc + cur.u8() * cie.codeAlignmentFactor) >>> 0;
        if (targetPc !== null && nextLoc > targetPc) return;
        state.loc = nextLoc;
        break;
      }
      case 0x03: {
        // DW_CFA_advance_loc2
        const nextLoc = (state.loc + cur.u16() * cie.codeAlignmentFactor) >>> 0;
        if (targetPc !== null && nextLoc > targetPc) return;
        state.loc = nextLoc;
        break;
      }
      case 0x04: {
        // DW_CFA_advance_loc4
        const nextLoc = (state.loc + cur.u32() * cie.codeAlignmentFactor) >>> 0;
        if (targetPc !== null && nextLoc > targetPc) return;
        state.loc = nextLoc;
        break;
      }
      case 0x05: {
        // DW_CFA_offset_extended
        const reg = cur.uleb();
        const factored = cur.uleb();
        state.regRules.set(reg, { kind: 'offset', offset: factored * cie.dataAlignmentFactor });
        break;
      }
      case 0x06: {
        // DW_CFA_restore_extended
        const reg = cur.uleb();
        const init = initialRules.get(reg);
        if (init) state.regRules.set(reg, { ...init });
        else state.regRules.delete(reg);
        break;
      }
      case 0x07: {
        // DW_CFA_undefined
        const reg = cur.uleb();
        state.regRules.set(reg, { kind: 'undefined' });
        break;
      }
      case 0x08: {
        // DW_CFA_same_value
        const reg = cur.uleb();
        state.regRules.set(reg, { kind: 'same' });
        break;
      }
      case 0x09: {
        // DW_CFA_register
        const reg1 = cur.uleb();
        const reg2 = cur.uleb();
        state.regRules.set(reg1, { kind: 'register', reg: reg2 });
        break;
      }
      case 0x0a: {
        // DW_CFA_remember_state
        state.stack.push({
          cfaReg: state.cfaReg,
          cfaOffset: state.cfaOffset,
          regRules: new Map(state.regRules),
        });
        break;
      }
      case 0x0b: {
        // DW_CFA_restore_state
        const saved = state.stack.pop();
        if (saved) {
          state.cfaReg = saved.cfaReg;
          state.cfaOffset = saved.cfaOffset;
          state.regRules = saved.regRules;
        }
        break;
      }
      case 0x0c: {
        // DW_CFA_def_cfa
        state.cfaReg = cur.uleb();
        state.cfaOffset = cur.uleb();
        break;
      }
      case 0x0d: {
        // DW_CFA_def_cfa_register
        state.cfaReg = cur.uleb();
        break;
      }
      case 0x0e: {
        // DW_CFA_def_cfa_offset
        state.cfaOffset = cur.uleb();
        break;
      }
      case 0x11: {
        // DW_CFA_offset_extended_sf
        const reg = cur.uleb();
        const factored = cur.sleb();
        state.regRules.set(reg, { kind: 'offset', offset: factored * cie.dataAlignmentFactor });
        break;
      }
      case 0x12: {
        // DW_CFA_def_cfa_sf
        state.cfaReg = cur.uleb();
        state.cfaOffset = cur.sleb() * cie.dataAlignmentFactor;
        break;
      }
      case 0x13: {
        // DW_CFA_def_cfa_offset_sf
        state.cfaOffset = cur.sleb() * cie.dataAlignmentFactor;
        break;
      }
      case 0x14: {
        // DW_CFA_val_offset
        const reg = cur.uleb();
        const factored = cur.uleb();
        state.regRules.set(reg, { kind: 'val_offset', offset: factored * cie.dataAlignmentFactor });
        break;
      }
      case 0x15: {
        // DW_CFA_val_offset_sf
        const reg = cur.uleb();
        const factored = cur.sleb();
        state.regRules.set(reg, { kind: 'val_offset', offset: factored * cie.dataAlignmentFactor });
        break;
      }
      case 0x2e: {
        // DW_CFA_GNU_args_size
        cur.uleb();
        break;
      }
      case 0x0f: // DW_CFA_def_cfa_expression
      case 0x10: // DW_CFA_expression
      case 0x16: {
        // DW_CFA_val_expression
        if (op !== 0x0f) cur.uleb();
        const exprLen = cur.uleb();
        cur.slice(exprLen);
        break;
      }
      default:
        // Unknown opcode: stop interpreting this FDE cleanly
        return;
    }
  }
}

/**
 * Evaluate the DWARF CFI table row active at `pc`.
 */
export function evaluateCfiAtPc(
  table: ParsedCfiTable,
  pc: number,
  architecture: CpuArchitecture
): CfiUnwindRow | null {
  const cleanPc = (pc & ~1) >>> 0;
  // Binary search FDE covering cleanPc
  let lo = 0;
  let hi = table.fdes.length - 1;
  let matched: CfiFde | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const f = table.fdes[mid]!;
    const start = (f.initialLocation & ~1) >>> 0;
    const end = (start + f.addressRange) >>> 0;
    if (cleanPc < start) {
      hi = mid - 1;
    } else if (cleanPc >= end) {
      lo = mid + 1;
    } else {
      matched = f;
      break;
    }
  }
  if (!matched) return null;

  const cie = table.cies.get(matched.cieOffset);
  if (!cie) return null;

  const defaultSpReg = architecture === 'ARM_CORTEX_M' ? 13 : 2;
  const state: CfiExecState = {
    loc: (matched.initialLocation & ~1) >>> 0,
    cfaReg: defaultSpReg,
    cfaOffset: 0,
    regRules: new Map(),
    stack: [],
  };

  executeCfiBytecode(cie.initialInstructions, cie, state, new Map(), null);
  const initialRules = new Map(state.regRules);
  executeCfiBytecode(matched.instructions, cie, state, initialRules, cleanPc);

  return {
    location: state.loc,
    cfaReg: state.cfaReg,
    cfaOffset: state.cfaOffset,
    returnAddressRegister: cie.returnAddressRegister,
    regRules: state.regRules,
  };
}

/**
 * Unwind a single stack frame using DWARF CFI (`.debug_frame` / `.eh_frame`)
 * with `.ARM.exidx` fallback for ARM Cortex-M binaries.
 */
export function unwindFrameWithCfi(
  table: ParsedCfiTable,
  architecture: CpuArchitecture,
  pc: number,
  regs: Record<number, number>,
  readU32: (addr: number) => number
): CfiUnwoundFrameResult | null {
  const spRegNum = architecture === 'ARM_CORTEX_M' ? 13 : 2;
  const lrRegNum = architecture === 'ARM_CORTEX_M' ? 14 : 1;

  // 1. DWARF .debug_frame / .eh_frame CFI
  const row = evaluateCfiAtPc(table, pc, architecture);
  if (row) {
    const baseRegVal = regs[row.cfaReg];
    if (baseRegVal !== undefined) {
      const cfa = (baseRegVal + row.cfaOffset) >>> 0;
      const callerRegs: Record<number, number> = { ...regs };
      callerRegs[spRegNum] = cfa;

      for (const [regNum, rule] of row.regRules.entries()) {
        if (rule.kind === 'offset') {
          callerRegs[regNum] = readU32((cfa + rule.offset) >>> 0) >>> 0;
        } else if (rule.kind === 'val_offset') {
          callerRegs[regNum] = (cfa + rule.offset) >>> 0;
        } else if (rule.kind === 'register') {
          callerRegs[regNum] = (regs[rule.reg] ?? 0) >>> 0;
        } else if (rule.kind === 'undefined') {
          delete callerRegs[regNum];
        }
      }

      const raReg = row.returnAddressRegister;
      const rawCallerPc = callerRegs[raReg] ?? regs[lrRegNum] ?? 0;
      const callerPc = (rawCallerPc & ~1) >>> 0;

      if (callerPc !== 0 && callerPc !== 0xfffffffe && (cfa !== (regs[spRegNum]! >>> 0) || callerPc !== ((pc & ~1) >>> 0))) {
        return {
          cfa,
          callerPc,
          callerSp: cfa,
          callerRegs,
          method: 'dwarf-cfi',
          detail: `DWARF CFI (${table.source}) CFA=r${row.cfaReg}${row.cfaOffset >= 0 ? '+' : ''}${row.cfaOffset} (0x${cfa.toString(16)})`,
        };
      }
    }
  }

  // 2. ARM .ARM.exidx compact unwind fallback
  if (architecture === 'ARM_CORTEX_M' && table.exidxEntries.length > 0) {
    const cleanPc = (pc & ~1) >>> 0;
    const entry = table.exidxEntries.find(
      (e) => !e.cantUnwind && cleanPc >= e.funcStart && cleanPc < e.funcEnd
    );
    if (entry) {
      const callerRegs: Record<number, number> = { ...regs };
      let vsp = (regs[13] ?? 0) >>> 0;
      let poppedLr = false;

      for (const op of entry.compactOpcodes) {
        if (op === 0xb0) break; // Finish
        if ((op & 0xc0) === 0x00) {
          vsp = (vsp + ((op & 0x3f) << 2) + 4) >>> 0;
        } else if ((op & 0xc0) === 0x40) {
          vsp = (vsp - (((op & 0x3f) << 2) + 4)) >>> 0;
        } else if ((op & 0xf0) === 0x90) {
          const r = op & 0x0f;
          if (r !== 13 && r !== 15 && callerRegs[r] !== undefined) {
            vsp = callerRegs[r] >>> 0;
          }
        } else if ((op & 0xf8) === 0xa0) {
          const count = (op & 0x07) + 1;
          for (let r = 4; r < 4 + count; r++) {
            callerRegs[r] = readU32(vsp) >>> 0;
            vsp = (vsp + 4) >>> 0;
          }
        } else if ((op & 0xf8) === 0xa8) {
          const count = (op & 0x07) + 1;
          for (let r = 4; r < 4 + count; r++) {
            callerRegs[r] = readU32(vsp) >>> 0;
            vsp = (vsp + 4) >>> 0;
          }
          callerRegs[14] = readU32(vsp) >>> 0;
          vsp = (vsp + 4) >>> 0;
          poppedLr = true;
        }
      }

      callerRegs[13] = vsp;
      const rawCallerPc = (poppedLr ? callerRegs[14] : regs[14]) ?? 0;
      const callerPc = (rawCallerPc & ~1) >>> 0;
      if (callerPc !== 0 && (vsp !== (regs[13]! >>> 0) || callerPc !== cleanPc)) {
        return {
          cfa: vsp,
          callerPc,
          callerSp: vsp,
          callerRegs,
          method: 'arm-exidx',
          detail: `.ARM.exidx compact unwind VSP=0x${vsp.toString(16)}`,
        };
      }
    }
  }

  return null;
}
