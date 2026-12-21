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
  | 'fnc-return'
  | 'unsupported';

export interface ArmUnwindContext {
  /** ARMv8-M uses EXC_RETURN bits 6 and 5 for security and stacking rules. */
  armv8m: boolean;
  /** True when the device implements the ARMv8-M security extension. */
  trustZone: boolean;
}

const CLASSIC_ARM_CONTEXT: ArmUnwindContext = { armv8m: false, trustZone: false };

export interface ArmExceptionFrameLayout {
  kind: 'basic' | 'extended-fpu';
  stateOffset: number;
  frameSize: number;
  pcOffset: number;
  lrOffset: number;
  xpsrOffset: number;
  integritySignature?: number;
}

export const ARM_EXTENDED_INTEGRITY_SIGNATURE = 0xfefa125a;
export const ARM_BASIC_INTEGRITY_SIGNATURE = 0xfefa125b;

export function isArmIntegritySignature(value: number): boolean {
  const word = value >>> 0;
  return word === ARM_EXTENDED_INTEGRITY_SIGNATURE || word === ARM_BASIC_INTEGRITY_SIGNATURE;
}

export function classifyArmExceptionReturn(
  lr: number,
  context: ArmUnwindContext = CLASSIC_ARM_CONTEXT,
): ArmExceptionFrameKind {
  const value = lr >>> 0;
  if (context.armv8m) {
    // FNC_RETURN is the secure-to-non-secure call return marker. Its stack
    // contract is not the exception frame layout, so report it explicitly and
    // stop rather than scan it as a normal LR.
    if (value === 0xfefffffe || value === 0xfeffffff || value === 0xfefefefd || value === 0xfefefffd) return 'fnc-return';
    if ((value >>> 24) !== 0xff) return 'not-exception';
    if (((value & 0xffff_ff82) >>> 0) !== 0xffff_ff80 || (value & 0xc) === 4 || !(value & 0x21)) return 'unsupported';
    if (!(value & 0x20) && (!context.trustZone || !(value & 0x40))) return 'unsupported';
    return ((value >>> 4) & 1) === 1 ? 'basic' : 'extended-fpu';
  }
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

/**
 * Resolve the layered ARM exception frame. Additional state is below the
 * standard R0-R3/R12/LR/PC/xPSR context; FP context is above it. The frame
 * may include four bytes of stack-realignment padding recorded in xPSR bit 9.
 */
export interface ArmRtosTaskFrameLayout {
  lr: number;
  pc: number;
  nextSpOffset: number;
  securityState?: 'secure' | 'non-secure';
  /** Registers recovered from the FreeRTOS saved R4-R11 and hardware frame. */
  registers: Record<string, number>;
}

/**
 * Parse a FreeRTOS Cortex-M suspended task frame that starts at the task TCB
 * stack pointer: saved R4-R11 (0x20 bytes) followed by the exception frame.
 * Additional secure context starts with a signature identifying the frame type.
 */
export function parseArmRtosTaskFrame(
  frame: Uint8Array,
  trustZone: boolean,
  isExecutable?: (address: number) => boolean,
): ArmRtosTaskFrameLayout | null {
  if (frame.byteLength < 0x40) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const word = (offset: number) => view.getUint32(offset, true) >>> 0;

  const build = (exceptionBase: number, fpSaved: boolean): ArmRtosTaskFrameLayout | null => {
    let basicBase = exceptionBase;
    let securityState: ArmRtosTaskFrameLayout['securityState'];
    if (trustZone && frame.byteLength >= exceptionBase + 4 && isArmIntegritySignature(word(exceptionBase))) {
      if (word(exceptionBase) !== (fpSaved ? ARM_EXTENDED_INTEGRITY_SIGNATURE : ARM_BASIC_INTEGRITY_SIGNATURE)) return null;
      basicBase += 0x28;
      securityState = 'secure';
    }
    if (frame.byteLength < basicBase + 0x20) return null;
    const registers: Record<string, number> = {};
    for (let index = 4; index <= 11; index++) registers[`r${index}`] = word((index - 4) * 4);
    for (let index = 0; index <= 3; index++) registers[`r${index}`] = word(basicBase + index * 4);
    registers.r12 = word(basicBase + 0x10);
    registers.xpsr = word(basicBase + 0x1c);
    const alignmentPadding = (registers.xpsr & (1 << 9)) !== 0 ? 4 : 0;
    const nextSpOffset = basicBase + 0x20 + (fpSaved ? 0x48 : 0) + alignmentPadding;
    if (nextSpOffset > frame.byteLength) return null;
    return {
      lr: word(basicBase + 0x14),
      pc: word(basicBase + 0x18),
      nextSpOffset,
      securityState,
      registers,
    };
  };

  // ARM_CM3 ports save R4-R11 (0x20 bytes). ARM_CM4F/ARMv8-M ports also
  // save R14 (EXC_RETURN) and, for an extended frame, S16-S31 below the
  // hardware exception frame. Detect that saved EXC_RETURN at offset 0x20.
  const savedReturn = word(0x20);
  const returnKind = classifyArmExceptionReturn(savedReturn, {
    armv8m: trustZone,
    trustZone,
  });
  const hasSavedLr = returnKind === 'basic' || returnKind === 'extended-fpu';
  const fpSaved = returnKind === 'extended-fpu';
  const primaryBase = (hasSavedLr ? 0x24 : 0x20) + (fpSaved ? 0x40 : 0);
  const candidates: ArmRtosTaskFrameLayout[] = [];
  const seen = new Set<string>();
  const add = (exceptionBase: number, fp: boolean) => {
    const key = `${exceptionBase}:${fp}`;
    if (seen.has(key)) return;
    seen.add(key);
    const layout = build(exceptionBase, fp);
    if (layout) candidates.push(layout);
  };
  add(primaryBase, fpSaved);
  // Saved FP words can look like a valid PC. Never reinterpret a truncated
  // extended frame as a shorter basic frame.
  if (fpSaved && !candidates.length) return null;
  if (!isExecutable && hasSavedLr) return candidates[0] ?? null;
  // Fall back to common custom/older port layouts when the PC heuristic is
  // not executable (for example when R0 happens to resemble EXC_RETURN).
  add(0x20, false);
  add(0x24, false);
  add(0x20 + 0x40, true);
  add(0x24 + 0x40, true);
  if (!candidates.length) return null;
  if (isExecutable) {
    return candidates.find((layout) => isExecutable((layout.pc & ~1) >>> 0)) ?? null;
  }
  return candidates[0] ?? null;
}

export function armExceptionFrameLayout(
  lr: number,
  context: ArmUnwindContext,
  stackBytes: Uint8Array,
): ArmExceptionFrameLayout | null {
  const kind = classifyArmExceptionReturn(lr, context);
  if (kind !== 'basic' && kind !== 'extended-fpu') return null;
  const additionalState = context.armv8m && context.trustZone && (lr & 0x40) && (lr & 0x21) !== 0x21 ? 0x28 : 0;
  if (stackBytes.byteLength < additionalState + 0x20) return null;
  const view = new DataView(stackBytes.buffer, stackBytes.byteOffset, stackBytes.byteLength);
  let integritySignature: number | undefined;
  if (additionalState > 0) {
    integritySignature = view.getUint32(0, true);
    if (integritySignature !== (kind === 'basic' ? ARM_BASIC_INTEGRITY_SIGNATURE : ARM_EXTENDED_INTEGRITY_SIGNATURE)) return null;
  }
  const xpsrOffset = additionalState + 0x1c;
  const xpsr = view.getUint32(xpsrOffset, true);
  const fpContext = kind === 'extended-fpu' ? 0x48 : 0;
  const alignmentPadding = (xpsr & (1 << 9)) !== 0 ? 4 : 0;
  if (stackBytes.byteLength < additionalState + 0x20 + fpContext + alignmentPadding) return null;
  return {
    kind,
    stateOffset: additionalState,
    frameSize: additionalState + 0x20 + fpContext + alignmentPadding,
    pcOffset: additionalState + 0x18,
    lrOffset: additionalState + 0x14,
    xpsrOffset,
    integritySignature,
  };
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
  maxFrames = 10,
  unwindContext: ArmUnwindContext = CLASSIC_ARM_CONTEXT,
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

  const exceptionKind = isArm
    ? classifyArmExceptionReturn(lr, unwindContext)
    : 'not-exception';
  if (exceptionKind === 'unsupported' || exceptionKind === 'fnc-return') return frames;
  const exceptionFrame = isArm && stackDv
    ? armExceptionFrameLayout(lr, unwindContext, stackBytes)
    : null;
  if (exceptionKind !== 'not-exception' && !exceptionFrame) return frames;
  if (exceptionFrame) {
    const excPc = stackDv!.getUint32(exceptionFrame.pcOffset, true) >>> 0;
    const excLr = stackDv!.getUint32(exceptionFrame.lrOffset, true) >>> 0;
    const callerSp = (sp + exceptionFrame.frameSize) >>> 0;
    if (excPc >= execMin && excPc < execMax) {
      const detail = exceptionFrame.kind === 'extended-fpu' ? 'extended' : 'basic';
      pushFrame(excPc, callerSp, `EXC_RETURN=0x${lr.toString(16)} (${detail})`);
    }
    if (isValidCodeAddr(excLr)) {
      pushFrame((excLr - 2) >>> 0, callerSp, 'Pre-IRQ Caller');
    }
  } else if (exceptionKind === 'not-exception' && isValidCodeAddr(lr)) {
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
