// SPDX-License-Identifier: BSD-3-Clause
/**
 * Hardware Call Stack Unwinder for ARM Cortex-M & RISC-V RV32
 *
 * Reconstructs real call stacks from halted target registers (PC, LR/ra, SP, FP/s0)
 * plus a single 256-byte target stack memory read and ELF function symbol bounds.
 */

import { instructionAt } from './instructionIndex';
import { ParsedElfImage, StackFrame } from '../types/debugger';
import { parseDwarfCfiSections, unwindFrameWithCfi } from './cfiUnwinder';

export type ArmExceptionFrameKind =
  | 'not-exception'
  | 'basic'
  | 'extended-fpu'
  | 'unsupported';

/**
 * ARMv8-M reuses EXC_RETURN bits for security state and DOMAIN, and secure
 * exceptions may carry additional context. Only parse the classic basic frame
 * values. Extended FP frames and any other security-extended value stop the
 * generic frame walk instead of reading the basic registers from the wrong
 * stack offset.
 */
export function classifyArmExceptionReturn(lr: number): ArmExceptionFrameKind {
  const value = lr >>> 0;
  if (((value & 0xffffff80) >>> 0) !== 0xffffff80) return 'not-exception';
  switch (value) {
    case 0xfffffff1:
    case 0xfffffff9:
    case 0xfffffffd:
      return 'basic';
    case 0xffffffe1:
    case 0xffffffe9:
    case 0xffffffed:
      return 'extended-fpu';
    default:
      return 'unsupported';
  }
}

interface FuncBound {
  name: string;
  start: number;
  end: number;
}

const functionTables = new WeakMap<ParsedElfImage, ReturnType<typeof buildFunctionTable>>();

function buildFunctionTable(elf: ParsedElfImage): {
  funcs: FuncBound[];
  execMin: number;
  execMax: number;
} {
  const isArm = elf.header.architecture === 'ARM_CORTEX_M';
  const funcs: FuncBound[] = elf.symbols
    .filter((s) => s.type === 'FUNC' && s.value > 0)
    .map((s) => {
      const start = isArm ? (s.value & ~1) >>> 0 : s.value >>> 0;
      return { name: s.name, start, end: (start + Math.max(4, s.size)) >>> 0 };
    })
    .sort((a, b) => a.start - b.start);

  // Fill in missing symbol sizes using next symbol start
  for (let i = 0; i < funcs.length; i++) {
    if (funcs[i]!.end <= funcs[i]!.start + 4 && i + 1 < funcs.length) {
      funcs[i]!.end = funcs[i + 1]!.start;
    }
  }

  let execMin = 0xffffffff;
  let execMax = 0;
  for (const sec of elf.sections) {
    if ((sec.flags & 0x4) !== 0 && sec.size > 0) {
      const s = sec.addr >>> 0;
      const e = (s + sec.size) >>> 0;
      if (s < execMin) execMin = s;
      if (e > execMax) execMax = e;
    }
  }
  if (execMin > execMax && funcs.length > 0) {
    execMin = funcs[0]!.start;
    execMax = funcs[funcs.length - 1]!.end;
  }

  return { funcs, execMin, execMax };
}

function resolveFunctionAt(
  addr: number,
  funcs: FuncBound[],
  elf: ParsedElfImage
): { functionName: string; sourceFile?: string; sourceLine?: number } {
  const clean = elf.header.architecture === 'ARM_CORTEX_M' ? (addr & ~1) >>> 0 : addr >>> 0;
  let fnName = `sub_${clean.toString(16)}`;
  let lo = 0;
  let hi = funcs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (funcs[mid]!.start <= clean) {
      if (clean < funcs[mid]!.end || mid === funcs.length - 1) {
        fnName = funcs[mid]!.name;
        break;
      }
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const inst = instructionAt(elf.instructions, clean);
  return {
    functionName: fnName,
    sourceFile: inst?.sourceFile,
    sourceLine: inst?.sourceLine,
  };
}

function mapNamedRegsToDwarfNumbers(
  isArm: boolean,
  regs: Record<string, number>,
  sp: number,
  lr: number
): Record<number, number> {
  const out: Record<number, number> = {};
  if (isArm) {
    for (let i = 0; i <= 12; i++) {
      const v = regs[`R${i}`] ?? regs[`r${i}`];
      if (v !== undefined) out[i] = v >>> 0;
    }
    out[13] = sp >>> 0;
    out[14] = lr >>> 0;
    if (regs.PC !== undefined) out[15] = regs.PC >>> 0;
  } else {
    for (let i = 0; i <= 31; i++) {
      const v = regs[`x${i}`];
      if (v !== undefined) out[i] = v >>> 0;
    }
    out[1] = (regs.x1 ?? regs.ra ?? lr) >>> 0;
    out[2] = (regs.x2 ?? regs.sp ?? sp) >>> 0;
    if (regs.s0 !== undefined && out[8] === undefined) out[8] = regs.s0 >>> 0;
    if (regs.fp !== undefined && out[8] === undefined) out[8] = regs.fp >>> 0;
  }
  return out;
}

export function unwindHardwareCallStack(
  elf: ParsedElfImage,
  regs: Record<string, number>,
  stackBaseSp: number,
  stackBytes: Uint8Array,
  maxFrames = 10
): StackFrame[] {
  let table = functionTables.get(elf);
  if (!table) {
    table = buildFunctionTable(elf);
    functionTables.set(elf, table);
  }
  const { funcs, execMin, execMax } = table;
  const isArm = elf.header.architecture === 'ARM_CORTEX_M';
  const frames: StackFrame[] = [];
  const seen = new Set<string>();

  const pc = ((isArm ? regs.PC : regs.pc) ?? elf.header.entryPoint) >>> 0;
  const sp = (stackBaseSp || (isArm ? regs.SP : regs.x2) || 0) >>> 0;
  const lr = ((isArm ? regs.LR : regs.x1) ?? 0) >>> 0;

  const pushFrame = (addr: number, frameSp: number, tag?: string) => {
    const clean = isArm ? (addr & ~1) >>> 0 : addr >>> 0;
    const key = `${clean}:${frameSp}`;
    if (seen.has(key) || frames.length >= maxFrames) return;
    seen.add(key);
    const meta = resolveFunctionAt(clean, funcs, elf);
    frames.push({
      level: frames.length,
      functionName: meta.functionName,
      address: clean,
      sp: frameSp >>> 0,
      sourceFile: meta.sourceFile,
      sourceLine: meta.sourceLine,
      argsSummary: tag,
    });
  };

  // Frame #0: current PC
  pushFrame(
    pc,
    sp,
    isArm
      ? `R0=0x${((regs.R0 ?? 0) >>> 0).toString(16)}`
      : `a0=0x${((regs.x10 ?? 0) >>> 0).toString(16)}`
  );

  // Helper to read u32 from captured stack snapshot
  const stackDv =
    stackBytes.byteLength >= 4
      ? new DataView(stackBytes.buffer, stackBytes.byteOffset, stackBytes.byteLength)
      : null;
  const readStackU32 = (addr: number): number => {
    if (!stackDv) return 0;
    const off = (addr >>> 0) - sp;
    if (off < 0 || off + 4 > stackBytes.byteLength) return 0;
    return stackDv.getUint32(off, true) >>> 0;
  };

  // Tier 1: High-precision DWARF .debug_frame / .eh_frame CFI & .ARM.exidx unwinding
  const cfiTable = parseDwarfCfiSections(elf);
  if (cfiTable.source !== 'none') {
    let curPc = pc;
    let curRegs = mapNamedRegsToDwarfNumbers(isArm, regs, sp, lr);
    let unwoundByCfi = 0;

    while (frames.length < maxFrames) {
      const next = unwindFrameWithCfi(
        cfiTable,
        elf.header.architecture,
        curPc,
        curRegs,
        readStackU32
      );
      if (!next) break;
      const callerClean = (next.callerPc & ~1) >>> 0;
      if (callerClean < execMin || callerClean >= execMax) break;
      const callSite = isArm
        ? Math.max(execMin, (callerClean - 2) >>> 0)
        : Math.max(execMin, (callerClean - 4) >>> 0);
      pushFrame(callSite, next.callerSp, `CFI CFA=0x${next.cfa.toString(16)}`);
      curPc = callSite;
      curRegs = next.callerRegs;
      unwoundByCfi++;
      if (unwoundByCfi >= maxFrames) break;
    }

    if (unwoundByCfi > 0) {
      return frames;
    }
  }

  // Tier 2: ARM EXC_RETURN exception frame + LR/ra + heuristic stack scan fallback
  const isValidCodeAddr = (raw: number): boolean => {
    if (isArm && (raw & 1) === 0) return false; // Cortex-M Thumb return addresses have bit0=1
    const clean = isArm ? (raw & ~1) >>> 0 : raw >>> 0;
    return clean >= execMin && clean < execMax && clean !== (pc & ~1);
  };

  const exceptionFrame = isArm ? classifyArmExceptionReturn(lr) : 'not-exception';
  if (exceptionFrame === 'extended-fpu' || exceptionFrame === 'unsupported') {
    // The safe answer is the top frame already captured above. Guessing the
    // offset could mix Secure and Non-secure stacks or FP and basic frames.
    return frames;
  }
  if (exceptionFrame === 'basic' && stackDv && stackBytes.byteLength >= 32) {
    // ARM Cortex-M basic frame: [R0,R1,R2,R3,R12,LR,PC,xPSR].
    const excPc = stackDv.getUint32(24, true) >>> 0;
    const excLr = stackDv.getUint32(20, true) >>> 0;
    if (excPc >= execMin && excPc < execMax) {
      pushFrame(excPc, (sp + 32) >>> 0, `EXC_RETURN=0x${lr.toString(16)}`);
    }
    if (isValidCodeAddr(excLr)) {
      pushFrame((excLr - 2) >>> 0, (sp + 36) >>> 0, 'Pre-IRQ Caller');
    }
  } else if (exceptionFrame === 'not-exception' && isValidCodeAddr(lr)) {
    const callerAddr = isArm ? ((lr & ~1) - 2) >>> 0 : (lr - 4) >>> 0;
    pushFrame(callerAddr, (sp + 16) >>> 0, isArm ? 'LR' : 'ra');
  }

  // Heuristic stack scan for return addresses in executable .text range
  if (stackDv) {
    for (let off = 0; off + 4 <= stackBytes.byteLength && frames.length < maxFrames; off += 4) {
      const word = stackDv.getUint32(off, true) >>> 0;
      if (!isValidCodeAddr(word)) continue;
      const candidate = isArm ? ((word & ~1) - 2) >>> 0 : (word - 4) >>> 0;
      const meta = resolveFunctionAt(candidate, funcs, elf);
      // Avoid duplicate consecutive frames inside the exact same function
      if (frames.length > 0 && frames[frames.length - 1]!.functionName === meta.functionName) {
        continue;
      }
      pushFrame(candidate, (sp + off + 4) >>> 0, `SP+0x${off.toString(16)}`);
    }
  }

  return frames;
}
