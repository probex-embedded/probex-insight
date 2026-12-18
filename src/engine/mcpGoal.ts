// SPDX-License-Identifier: BSD-3-Clause
import { instructionIndexAt } from './instructionIndex';
import type { ParsedElfImage, StackFrame } from '../types/debugger';

export type GoalKind = 'line' | 'function' | 'changed';

export function goalAddresses(elf: ParsedElfImage, kind: Exclude<GoalKind, 'changed'>, target: string) {
  if (kind === 'function') {
    const matches = elf.symbols.filter((s) => s.type === 'FUNC' && s.sectionIndex && s.name === target);
    if (matches.length !== 1) return;
    const value = matches[0]!.value;
    return new Set([elf.header?.architecture === 'ARM_CORTEX_M' ? value & ~1 : value]);
  }
  const match = /^(.+):([1-9][0-9]*)$/.exec(target.replaceAll('\\', '/'));
  if (!match) return;
  const [, file, line] = match;
  const paths = new Set<string>();
  const addresses = new Set<number>();
  for (const [pc, path, n] of elf.dwarfAddressLines ?? []) {
    const key = path.replaceAll('\\', '/');
    if (key !== file && !key.endsWith('/' + file)) continue;
    paths.add(key);
    if (n === Number(line)) addresses.add(pc);
  }
  if (paths.size === 1 && addresses.size) return addresses;
}

// Compare raw scalar bits only within one identifiable frame and location.
// A moved, shadowed or unavailable local is not evidence of a write.
export function localSample(frame: StackFrame | undefined, name: string) {
  if (!frame || frame.unavailableLocals?.some((v) => v.name === name)) return;
  const matches = frame.locals?.filter((v) => v.name === name);
  if (matches?.length !== 1) return;
  const v = matches[0]!;
  if (
    ![1, 2, 4, 8].includes(v.byteSize) ||
    !Number.isInteger(v.raw) ||
    (v.byteSize === 8 && !Number.isInteger(v.bitsHigh))
  )
    return;
  const bits = (v.raw >>> 0)
    .toString(16)
    .padStart(8, '0')
    .slice(-2 * v.byteSize);
  const upper = v.byteSize === 8 ? (v.bitsHigh! >>> 0).toString(16).padStart(8, '0') : '';
  return {
    address: v.address,
    size: v.byteSize,
    identity: JSON.stringify([
      frame.functionName,
      frame.sp,
      v.locationLabel,
      v.address,
      v.typeName,
      v.byteSize,
    ]),
    value: '0x' + upper + bits,
  };
}

export type GoalStrategy = 'step' | 'hardware' | 'auto';

// Choose once, before dispatch. A later source stop must never escalate to free run.
export function selectGoalMethod(
  elf: ParsedElfImage,
  pc: number,
  kind: GoalKind,
  destination: Set<number> | undefined,
  local: ReturnType<typeof localSample>,
  hardwareAvailable: boolean,
  ram: readonly { start: number; end: number }[] | undefined,
  callPc?: number,
) {
  if (!hardwareAvailable) return 'step';
  if (kind === 'changed') {
    const address = local?.address;
    if (!local || address === undefined || ![1, 2, 4].includes(local.size) || address % local.size)
      return 'step';
    const base = (address & ~3) >>> 0;
    return ram?.some((r) => base >= r.start && base + 4 <= r.end) ? 'watchpoint' : 'step';
  }
  if (!destination?.size || destination.has(pc)) return 'step';
  const target = Math.min(...destination);
  if (kind === 'function') {
    // A direct call can span megabytes and still take just one source step.
    // If this line has no resolvable call site, stay conservative and source-step.
    if (callPc === undefined) return 'step';
    const call = elf.instructions[instructionIndexAt(elf.instructions, callPc)];
    return call?.branchTarget === undefined || call.branchTarget === target ? 'step' : 'breakpoint';
  }
  // Source-over skips a callee even when the linker placed it before the caller.
  // Only infer a boundary from sized definitions, never from symbol order.
  let outsideCurrent = false;
  let targetFunction = false;
  for (const symbol of elf.symbols) {
    if (symbol.type !== 'FUNC' || !symbol.sectionIndex || !symbol.size) continue;
    const end = symbol.value + symbol.size;
    if (symbol.value <= pc && pc < end) {
      outsideCurrent = true;
      // A line may also have an inlined copy in the current function.
      if (Array.from(destination).some((a) => symbol.value <= a && a < end)) {
        outsideCurrent = false;
        break;
      }
    }
    if (symbol.value <= target && target < end) targetFunction = true;
  }
  if (outsideCurrent && targetFunction) return 'breakpoint';

  // Byte distance is misleading for compressed instructions and inlined code.
  // Require two distinct intervening source locations before choosing a free run.
  const locations = new Set<string>();
  for (const [address, file, line] of elf.dwarfAddressLines ?? []) {
    if (pc < address && address < target && line > 0) {
      locations.add(file + ':' + line);
      if (locations.size >= 2) return 'breakpoint';
    }
  }
  return 'step';
}
