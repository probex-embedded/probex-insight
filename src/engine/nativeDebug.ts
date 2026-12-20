// SPDX-License-Identifier: BSD-3-Clause
import { webDebug, webIndex, finishWebImage } from './webDebug';
import type { ParsedElfImage, StackFrame } from '../types/debugger';
import { unwindHardwareCallStack, type ArmUnwindContext } from './stackUnwinder';

export interface NativeMetadata {
  noncacheable?: [number, number][];
  id: number;
  files: string[];
  statements?: number[];
  rows: [number, number, number, number][];
  unitCount: number;
  sourceVersions?: ParsedElfImage['sourceVersions'];
  types: ParsedElfImage['dwarfTypes'];
  variables: ParsedElfImage['dwarfVariables'];
}
export interface SourcePlan {
  line: number[];
  call: [number, number] | null;
  out: number | null;
  tail?: number;
}
export interface NativeStop {
  id: number;
  pc: number;
  frames: StackFrame[];
  plan: SourcePlan;
}
interface Host { invoke<T>(cmd: string, args: unknown): Promise<T> }
const host = () => (globalThis as { __TAURI_INTERNALS__?: Host }).__TAURI_INTERNALS__;

export function indexElf(bytes: Uint8Array) {
  return host()?.invoke<NativeMetadata>('probex_index_elf', bytes) ?? webIndex(bytes);
}
export async function finishElf(id: number | undefined, activate: boolean) {
  if (!host()) return finishWebImage(id, activate);
  if (id) await host()!.invoke('probex_finish_elf', { id, activate });
}
export function sourcePlan(id: number, pc: number, ra?: number) {
  if (id < 0) return webDebug<SourcePlan>(id, 'plan', {pc, ra});
  return host()!.invoke<SourcePlan>('probex_source_plan', { id, pc, ra });
}

export interface FrameContext {
  registers: Record<string, number>;
  sp: number;
  bytes: Uint8Array;
}

export async function hardwareFrameBatch(
  elf: ParsedElfImage,
  batch: FrameContext[],
  unwindContext?: ArmUnwindContext,
): Promise<StackFrame[][]> {
  if (!batch.length) return [];
  const id = elf.nativeImageId ?? elf.wasmImageId;
  if (!id) return batch.map(({ registers, sp, bytes }) =>
    unwindHardwareCallStack(elf, registers, sp, bytes, 12, unwindContext));
  const arm = elf.header.architecture === 'ARM_CORTEX_M';
  const contexts = batch.map(({ registers, sp, bytes }) => {
    const pc = arm ? registers.PC : registers.pc;
    if (pc === undefined) throw Error('Missing PC for stack unwind');
    const regs = Array.from({ length: 32 }, (_, i) => registers[arm ? 'R' + i : 'x' + i] ?? null);
    regs[arm ? 13 : 2] = sp;
    if (arm) regs[14] = registers.LR ?? null;
    return { pc: pc >>> 0, regs, stack: Array.from(bytes) };
  });
  const stops = id < 0
    ? await webDebug<NativeStop[]>(id, 'unwind', {contexts, context: unwindContext})
    : await host()!.invoke<NativeStop[]>('probex_debug_stops', {
    id,
    contexts,
    context: unwindContext,
  });
  if (stops.length !== contexts.length || stops.some((s, i) => s.id !== Math.max(0, id) || s.pc !== contexts[i]!.pc))
    throw Error('Unwind context mismatch');
  return stops.map(stop => stop.frames);
}

export async function hardwareFrames(elf: ParsedElfImage, registers: Record<string, number>,
  sp: number, bytes: Uint8Array, stop?: NativeStop | null,
  unwindContext?: ArmUnwindContext) {
  const pc = elf.header.architecture === 'ARM_CORTEX_M' ? registers.PC : registers.pc;
  if (stop && stop.id === elf.nativeImageId && pc !== undefined && stop.pc === (pc >>> 0)) return stop.frames;
  return (await hardwareFrameBatch(elf, [{ registers, sp, bytes }], unwindContext))[0];
}
