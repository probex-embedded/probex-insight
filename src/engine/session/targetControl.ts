// SPDX-License-Identifier: BSD-3-Clause
import { sourcePlan } from '../nativeDebug';
import { instructionAt, instructionIndexAt } from '../instructionIndex';
import { ParsedElfImage } from '../../types/debugger';
import type { StepResult } from '../probeTypes';
import type { ProbeXSessionClient } from '../probexClient';

type StepTarget = Pick<ProbeXSessionClient, 'step' | 'runToTemporaryBreakpoint'>;

/**
 * Hardware Source-Level Step Over (F10):
 *  - If current PC is a call instruction (BL/BLX/JAL/JALR), sets a temporary HW breakpoint at PC + size,
 *    resumes, waits for halt, and clears the temp BP.
 *  - Otherwise single-steps until exiting the current DWARF sourceFile:sourceLine (capped at 12 steps).
 */
export async function stepSourceOver(
  client: StepTarget, cancelled: () => boolean,
  elf: ParsedElfImage,
  currentPc: number,
  native = false,
  into = false
): Promise<StepResult> {
  const check = () => { if (cancelled()) throw Error('Source step cancelled'); };
  const cleanPc = (currentPc & ~1) >>> 0;
  const imageId = elf.nativeImageId ?? elf.wasmImageId;
  if (imageId) {
    // Compatibility transports execute the same Rust plan one command at a time.
    const plan = await sourcePlan(imageId, cleanPc);
    check();
    let pc = cleanPc;
    for (const expected of plan.line) {
      if (pc !== expected) return { pc };
      const result = await client.step();
      check();
      if (result.pc === undefined) return result;
      pc = result.pc;
    }
    if (plan.call?.[0] !== pc) return { pc };
    return into ? client.step() : client.runToTemporaryBreakpoint(plan.call[1], 99, native);
  }
  const instIdx = instructionIndexAt(elf.instructions, cleanPc);
  const curInst = instIdx >= 0 ? elf.instructions[instIdx] : undefined;

  const isCall = (inst: typeof curInst) => {
    if (!inst) return false;
    const m = inst.mnemonic.toUpperCase();
    if (['BL','BLX','C.JAL','C.JALR','CALL'].includes(m)) return true;
    if (m !== 'JAL' && m !== 'JALR') return false;
    // RISC-V JAL/JALR with rd=x0 are jumps or returns, not calls.
    const rd = inst.operands.split(',')[0]!.trim().toLowerCase();
    return !inst.operands.includes(',') || ['ra','x1','t0','x5'].includes(rd);
  };

  if (curInst && isCall(curInst)) {
    if (into) return client.step();
    const returnPc = (curInst.address + curInst.size) >>> 0;
    return client.runToTemporaryBreakpoint(returnPc, 99, native);
  }

  const startFile = curInst?.sourceFile;
  const startLine = curInst?.sourceLine;
  let lastPc = currentPc;

  for (let stepNum = 0; stepNum < 12; stepNum++) {
    const res = await client.step();
    check();
    if (res.pc === undefined) return res;
    lastPc = res.pc;
    if (!startFile || !startLine) break;
    const nextInst = instructionAt(elf.instructions, lastPc & ~1);
    if (!nextInst || nextInst.sourceFile !== startFile || nextInst.sourceLine !== startLine || elf.dwarfStatements?.includes(lastPc)) {
      break;
    }
    if (isCall(nextInst)) {
      if (into) return client.step();
      const afterCall = (nextInst.address + nextInst.size) >>> 0;
      return client.runToTemporaryBreakpoint(afterCall, 99, native);
    }
  }
  return { pc: lastPc };
}

/**
 * Hardware Step Out (Shift+F11):
 * Sets a temporary HW breakpoint at the caller return address (LR / ra), resumes, and waits for halt.
 */
export async function stepSourceOut(client: StepTarget, cancelled: () => boolean, returnAddr: number, native = false, elf?: ParsedElfImage, pc?: number): Promise<StepResult> {
  if (elf?.header.architecture === 'ARM_CORTEX_M') {
    const lr = returnAddr >>> 0;
    if (lr >= 0xff000000 || lr === 0xfefefefd || lr === 0xfefefffd)
      throw Error('No reliable caller address for Cortex-M exception or function return');
  }
  const imageId = elf?.nativeImageId ?? elf?.wasmImageId;
  if (imageId && pc !== undefined) {
    const target = (await sourcePlan(imageId, pc, returnAddr)).out;
    if (cancelled()) throw Error('Source step cancelled');
    if (target === null || target === pc) throw Error('No reliable caller address');
    return client.runToTemporaryBreakpoint(target, 98, native);
  }
  const targetAddr = (returnAddr & ~1) >>> 0;
  if (targetAddr === 0 || targetAddr === 0xfffffffe || targetAddr === pc) {
    throw Error('No reliable caller address');
  }
  return client.runToTemporaryBreakpoint(targetAddr, 98, native);
}
