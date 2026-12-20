// SPDX-License-Identifier: BSD-3-Clause
import type { DisasmInstruction, ParsedElfImage } from '../types/debugger';

export interface ArmStoreWriter {
  pc: number;
  opcode: number;
  width: number;
  address: number;
}

function registerValue(registers: Record<string, number>, name: string): number | undefined {
  const clean = name.trim().toLowerCase().replace(/^\$/, '');
  const aliases: Record<string, string[]> = {
    sp: ['sp', 'r13'],
    lr: ['lr', 'r14'],
    pc: ['pc', 'r15'],
    fp: ['fp', 'r11'],
  };
  const names = aliases[clean] ?? [clean];
  for (const [key, value] of Object.entries(registers)) {
    const lower = key.toLowerCase();
    if (names.includes(lower)) return value >>> 0;
  }
  return undefined;
}

function parseImmediate(text: string): number | undefined {
  const clean = text.trim().replace(/^#/, '');
  if (/^-?0x[0-9a-f]+$/i.test(clean)) {
    const value = Number.parseInt(clean, 16);
    return Number.isFinite(value) ? value : undefined;
  }
  if (/^-?\d+$/.test(clean)) {
    const value = Number.parseInt(clean, 10);
    return Number.isFinite(value) ? value : undefined;
  }
  return undefined;
}

function splitOperands(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

function parseMemoryOperand(
  text: string,
  registers: Record<string, number>,
): { address: number; writeback: boolean } | undefined {
  const match = /^\[([^\]]+)\](!?)$/i.exec(text.trim());
  if (!match) return undefined;
  const parts = splitOperands(match[1]!);
  if (!parts.length) return undefined;
  const base = registerValue(registers, parts[0]!);
  if (base === undefined) return undefined;
  if (parts.length > 3) return undefined;
  // The snapshot contains the updated base for pre-indexed stores.
  if (match[2]) {
    if (parts.length !== 2 || parseImmediate(parts[1]!) === undefined) return undefined;
    return { address: base, writeback: true };
  }
  let address = base;
  if (parts.length > 1) {
    const offset = parseImmediate(parts[1]!);
    if (offset !== undefined) {
      if (parts.length !== 2) return undefined;
      address = (base + offset) >>> 0;
    } else {
      const index = registerValue(registers, parts[1]!);
      const shift = parts[2] === undefined ? 0 : Number(/^lsl\s+#?([0-3])$/i.exec(parts[2])?.[1]);
      if (index === undefined || !Number.isInteger(shift)) return undefined;
      address = (base + (index << shift)) >>> 0;
    }
  }
  return { address, writeback: match[2] === '!' };
}

function instructionOpcode(instruction: DisasmInstruction): number {
  const bytes = instruction.bytes?.byteLength
    ? instruction.bytes
    : new Uint8Array((instruction.bytesHex.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16)));
  let opcode = 0;
  for (let i = 0; i < Math.min(4, bytes.byteLength); i++) {
    opcode = (opcode | (bytes[i]! << (8 * i))) >>> 0;
  }
  return opcode;
}

function storeWidth(instruction: DisasmInstruction): number | undefined {
  const mnemonic = instruction.mnemonic.toLowerCase();
  const base = mnemonic.replace(/\.(w|n)$/, '');
  if (base === 'strb') return 1;
  if (base === 'strh') return 2;
  if (base === 'strd') return 8;
  if (base.startsWith('vstr')) {
    if (mnemonic.includes('.64') || mnemonic.includes('.f64')) return 8;
    if (mnemonic.includes('.16') || mnemonic.includes('.f16')) return 2;
    return 4;
  }
  if (base === 'str' || base.startsWith('strt') || base.startsWith('stm') || base === 'push' || base.startsWith('vstm')) return 4;
  return undefined;
}

function registerRange(operands: string[], registers: Record<string, number>): { start: number; words: number } | undefined {
  const listText = operands.find((operand) => operand.startsWith('{'));
  if (!listText) return undefined;
  const inner = listText.slice(1, listText.endsWith('}') ? -1 : undefined);
  let words = 0;
  for (const item of inner.split(',')) {
    const part = item.trim().toLowerCase();
    const range = /^(r\d+|lr)-r(\d+)$/.exec(part);
    if (range) {
      const start = range[1] === 'lr' ? 14 : Number(range[1]!.slice(1));
      const end = Number(range[2]);
      if (end < start || end > 14) return undefined;
      words += end - start + 1;
    } else if (/^(r\d+|lr)$/.test(part)) {
      words += 1;
    } else {
      return undefined;
    }
  }
  return words > 0 ? { start: 0, words } : undefined;
}

function candidateInstructions(elf: ParsedElfImage, pc: number): DisasmInstruction[] {
  const clean = pc >>> 0;
  const before = elf.instructions.filter((inst) => ((inst.address + inst.size) >>> 0) === clean);
  return before.length === 1 ? before : [];
}

/**
 * Recover instruction-level writer evidence for a Cortex-M data watchpoint.
 * Cortex-M debug halts after the storing instruction completes, so the
 * instruction ending at the stopped PC is checked against the observed store
 * address using the captured core registers. Returns undefined when the
 * disassembly, register values or address cannot uniquely confirm the writer.
 */
export function findArmStoreWriter(
  elf: ParsedElfImage,
  registers: Record<string, number>,
  stopPc: number,
  watchAddress: number,
  watchWidth: number,
): ArmStoreWriter | undefined {
  for (const instruction of candidateInstructions(elf, stopPc)) {
    const mnemonic = instruction.mnemonic.toLowerCase().replace(/\.(w|n)$/, '');
    const width = storeWidth(instruction);
    if (!width) continue;
    const operands = splitOperands(instruction.operands);
    let effectiveAddress: number | undefined;
    let stores = width;
    if (mnemonic === 'push') {
      const range = registerRange(operands, registers);
      const sp = registerValue(registers, 'sp');
      if (!range || sp === undefined) continue;
      stores = range.words * 4;
      effectiveAddress = sp;
    } else if (mnemonic.startsWith('stm') || mnemonic.startsWith('vstm')) {
      const range = registerRange(operands, registers);
      const baseOperand = operands.find((operand) => !operand.startsWith('{'));
      if (!range || !baseOperand) continue;
      const baseText = baseOperand.replace(/!$/, '');
      const base = registerValue(registers, baseText);
      if (base === undefined) continue;
      stores = range.words * 4;
      const writeback = baseOperand.endsWith('!');
      if (['stmdb', 'stmfd'].includes(mnemonic)) effectiveAddress = writeback ? base : (base - stores) >>> 0;
      else if (['stm', 'stmia'].includes(mnemonic)) effectiveAddress = writeback ? (base - stores) >>> 0 : base;
      else continue;
    } else {
      const index = operands.findIndex((operand) => operand.startsWith('['));
      if (index < 1) continue;
      const memory = parseMemoryOperand(operands[index]!, registers);
      if (!memory) continue;
      effectiveAddress = memory.address;
      if (index + 1 < operands.length) {
        const post = parseImmediate(operands[index + 1]!);
        if (memory.writeback || post === undefined || index + 2 !== operands.length || operands[index]!.includes(',')) continue;
        effectiveAddress = (effectiveAddress - post) >>> 0;
      }
      if (mnemonic === 'vstr' && stores === 4 && instruction.mnemonic.toLowerCase().includes('64')) stores = 8;
    }
    if (effectiveAddress === undefined) continue;
    const watchedEnd = watchAddress + watchWidth;
    const storeEnd = effectiveAddress + stores;
    if (storeEnd > 0x1_0000_0000 || watchedEnd > 0x1_0000_0000 || watchWidth <= 0) continue;
    if (effectiveAddress < watchedEnd && storeEnd > watchAddress) {
      return {
        pc: instruction.address >>> 0,
        opcode: instructionOpcode(instruction),
        width,
        address: effectiveAddress,
      };
    }
  }
  return undefined;
}
