// SPDX-License-Identifier: BSD-3-Clause
import { create } from 'zustand';
import {
  codeAround,
  layout,
  memoryData,
  ramReadPlan,
  resolveAddress,
  sourceQuery,
  symbolAddress,
  type QueryArgs,
} from '../engine/mcpQueries';
import { localHover } from '../engine/sourceInspection';
import { evaluateCExpression } from '../engine/expressionEvaluator';
import { hex32 } from '../engine/mcpTrace';
import type { ParsedElfImage, RegisterInfo } from '../types/debugger';
import { watchPath, widthOf } from '../engine/watchTypes';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore } from '../stores';
import { computeActiveSourceFiles } from '../stores/useFirmwareStore';
import { dockController } from '../workbench/dockController';
import { inspectStoppedTasks } from './debugExecutionController';
import { selectSourceFile } from './workspaceIoController';

type Stop = { stopId: string | null; hart?: number; target: string; pc: string | null };
export type QueryName = 'insight_source' | 'insight_inspect' | 'insight_evaluate';
type Result = {
  expression: string;
  byteSize?: number;
  formatted?: string;
  error?: string;
  ok: boolean;
  method?: string;
  typeName?: string;
};
type Preview = { snapshot?: ReturnType<typeof useDebugStore.getState>['snapshot']; items: Result[] };
export const useQueryPreview = create<Preview>(() => ({ items: [] }));
export function clearQueryPreview() {
  useQueryPreview.setState({ snapshot: undefined, items: [] });
}

async function evaluateArmExpression(
  elf: ParsedElfImage,
  registers: RegisterInfo[],
  expression: string,
  readBlock: (address: number, length: number) => Promise<Uint8Array>,
  stillValid: () => boolean,
) {
  const elfByte = (address: number): number | undefined => {
    const clean = address >>> 0;
    for (const section of elf.sections) {
      if (!section.data.byteLength) continue;
      const start = section.addr >>> 0;
      if (clean >= start && clean < start + section.data.byteLength) {
        return section.data[clean - start]!;
      }
    }
    return undefined;
  };
  const bytes = new Map<number, number>();
  const blocks = new Map<number, Uint8Array>();
  let missing = new Set<number>();
  let failure: string | undefined;
  const readByte = (address: number): number => {
    if (failure) throw Error(failure);
    const clean = address >>> 0;
    const fromImage = elfByte(clean);
    if (fromImage !== undefined) return fromImage;
    const block = blocks.get(clean & ~7);
    if (block) return block[clean & 7]!;
    const cached = bytes.get(clean);
    if (cached !== undefined) return cached;
    missing.add(clean);
    return 0;
  };
  let result = evaluateCExpression(expression, { elf, registers, memoryRegions: [], readByte });
  let fetched = 0;
  for (let pass = 0; pass < 6 && missing.size > 0; pass++) {
    const unique = new Set([...missing].map((address) => address & ~7));
    if (unique.size > 32 || fetched + unique.size * 8 > 512) {
      failure = 'Expression requires too many target memory reads';
      break;
    }
    missing = new Set();
    for (const base of unique) {
      if (!stillValid()) throw Error('Stop changed during evaluation');
      const data = await readBlock(base >>> 0, 8);
      if (data.byteLength < 8) {
        failure = 'Expression memory read failed';
        break;
      }
      blocks.set(base, data);
      for (let index = 0; index < 8; index++) bytes.set((base + index) >>> 0, data[index]!);
      fetched += 8;
    }
    if (failure) {
      return { ...result, ok: false, error: failure, expression };
    }
    result = evaluateCExpression(expression, { elf, registers, memoryRegions: [], readByte });
  }
  if (failure) return { ...result, ok: false, error: failure, expression };
  return { ...result, expression };
}

export async function queryStop(
  name: QueryName,
  args: QueryArgs & { stopId?: string },
  before: Stop,
  session: (allowFault: boolean) => Promise<Stop>,
  enabled: () => boolean,
) {
  const fw = useFirmwareStore.getState();
  const { elf } = fw;
  const client = telemetryBus.probexClient;
  const { stopId, hart } = before;
  const { snapshot, hardwareCallStack } = useDebugStore.getState();
  const staticOnly = name === 'insight_source' || (name === 'insight_inspect' && args.format !== 'memory');
  const staleStop = args.stopId !== undefined && args.stopId !== stopId;
  if (
    staleStop ||
    !elf.nativeImageId ||
    fw.diskElfPending ||
    fw.importFailed ||
    fw.isParsingElf ||
    (!staticOnly && (!stopId || !client || hart === undefined || Number(before.pc) !== snapshot.pc))
  )
    throw Error('Current stop and ELF required');
  const valid = () =>
    enabled() &&
    useFirmwareStore.getState().elf === elf &&
    (staticOnly || (client === telemetryBus.probexClient && useDebugStore.getState().snapshot === snapshot));
  async function verify() {
    if (staticOnly) {
      if (!valid()) throw Error('Image changed during inspection');
      return;
    }
    const after = await session(true);
    if (!valid() || after.stopId !== stopId || after.target !== before.target)
      throw Error('Stop or image changed during inspection');
  }
  const pc = stopId && before.pc !== null ? Number(before.pc) : null;
  async function memory(address: number, length: number) {
    if (elf.header.architecture === 'ARM_CORTEX_M') {
      if (!valid()) throw Error('Inspection interrupted');
      const bytes = await client!.readMemory(address, length);
      if (bytes.length !== length) throw Error('Short ARM memory response');
      return { data: bytes, method: 'MEM-AP', bus: hex32(address) };
    }
    const plan = ramReadPlan(elf, before.target, hart!, address, length, client!.features);
    if (!valid()) throw Error('Inspection interrupted');
    const bytes = await (plan.method === 'SBA'
      ? client!.readSba(plan.address, plan.length)
      : client!.readProgbuf(plan.address, plan.length));
    if (bytes.length !== plan.length) throw Error('Short RAM response');
    return {
      data: bytes.slice(address - plan.address, address - plan.address + length),
      method: plan.method,
      bus: hex32(plan.bus + address - plan.address),
    };
  }
  if (name === 'insight_source') {
    const files = fw.localSourceFiles.length
      ? computeActiveSourceFiles(elf, fw.localSourceFiles, fw.pathRules)
      : [];
    const result = sourceQuery(elf, files, pc, args, pc !== null ? hardwareCallStack?.[0] : undefined);
    await verify();
    if ('focus' in result) {
      if (result.focus !== undefined) useDebugStore.getState().setFocusAddress(result.focus);
      if ('file' in result) selectSourceFile(result.file, args.format === 'mixed' ? 'mixed' : 'source');
      else fw.setCodeViewMode('disassembly');
      dockController.openOrFocusPanel('code-disasm');
    }
    return { ...before, ...result };
  }
  if (name === 'insight_inspect') {
    const address = symbolAddress(elf, args.target!, pc);
    const length = args.length ?? 64;
    const info = resolveAddress(elf, address, args.format === 'memory' ? length : 1);
    if (args.format === 'memory') {
      const { data, method, bus } = await memory(address, length);
      const content = memoryData(data, args.scalar ?? 'u32');
      await verify();
      useDebugStore.setState((s) => ({
        hardwareMemorySlice: { baseAddr: address, data, name: 'MCP', writable: false },
        memoryFocusAddr: address,
        memoryRevision: s.memoryRevision + 1,
      }));
      dockController.openOrFocusPanel('memory-hex');
      return {
        ...before,
        ...info,
        ...content,
        method,
        bus,
        summary: method + ' · ' + hex32(address) + ' · ' + length + ' B',
        evidence: content.ascii,
      };
    }
    const code = args.format === 'code' ? codeAround(elf, address) : undefined;
    await verify();
    if (code) {
      useDebugStore.getState().setFocusAddress(address);
      fw.setCodeViewMode('disassembly');
      dockController.openOrFocusPanel('code-disasm');
    }
    return {
      ...before,
      ...info,
      code,
      summary: [hex32(address), ...info.symbols.map((s) => s.name)].join(' · '),
      evidence: code?.find((row) => row.address === hex32(address))?.instruction,
    };
  }
  if (!client || !stopId || pc === null) throw Error('Current stop and ELF required');
  if (args.thread) await inspectStoppedTasks();
  const rtos = useDebugStore.getState().hardwareRtosSnapshot;
  const task = rtos?.tasks.find((t) => t.id === args.thread);
  if (args.thread && !task) throw Error('No validated task with this ID');
  const saved = !!task && task.id !== rtos?.activeTaskId;
  const frames = saved ? task.stackFrames : hardwareCallStack;
  const index = args.frame ?? 0;
  const frame = frames?.[index];
  if ((saved || index) && !frame) throw Error('No saved frame at this index');
  const pending: string[] = [];
  const items: Result[] = [];
  for (const input of args.expressions!) {
    const expression = input.trim();
    const failed = (error: string) => ({ expression, ok: false, error });
    const root = expression.split(/[.[]/)[0];
    const local = frame && localHover(frame, expression);
    const unavailable = frame?.unavailableLocals?.find((v) => v.name === root);
    if (unavailable) {
      items.push(failed(unavailable.reason));
      continue;
    }
    if (local) {
      items.push({
        ...local,
        expression,
        method: 'DWARF snapshot',
        byteSize: frame!.locals!.find((v) => v.name === expression)!.byteSize,
      });
      continue;
    }
    if (frame?.locals?.some((v) => v.name === root)) {
      items.push(failed('Ambiguous or non-addressable local'));
      continue;
    }
    const objects = frame?.objects?.filter((v) => v.name === root) ?? [];
    const globals =
      elf.dwarfVariables?.filter((v) => v.scope === 'global' && v.name === root && v.address !== undefined) ??
      [];
    if (objects.length > 1 || (!objects.length && globals.some((v) => v.address !== globals[0]!.address))) {
      items.push(failed('Ambiguous variable'));
      continue;
    }
    const object = objects[0];
    const variable = object ? elf.dwarfVariables?.[object.index] : globals[0];
    if (
      variable &&
      expression === root &&
      (variable.array || variable.localFields?.length || elf.dwarfTypes?.[variable.typeName]?.fields?.length)
    ) {
      const address = object?.address ?? variable.address!;
      items.push({
        expression,
        ok: true,
        method: 'DWARF layout',
        formatted: variable.typeName + ' @ ' + hex32(address),
        ...layout(elf, variable, address),
      });
      continue;
    }
    if (object || saved || index) {
      // Saved frames must never fall through to the live hart's register context.
      const path = variable && watchPath(elf, expression, object && { ...variable, address: object.address });
      if (!path) {
        items.push(failed('Unavailable path in selected frame'));
        continue;
      }
      const byteSize = widthOf(path.type);
      const { data, method } = await memory(path.address, byteSize);
      const raw = memoryData(data, path.type);
      const value = raw.values[0];
      const bits = '0x' + raw.hex.split(' ').reverse().join('');
      const row = {
        expression,
        ok: true,
        formatted: path.type === 'hex32' ? bits : String(value),
        value,
        hex: bits,
        address: path.address,
        byteSize,
        method,
        typeName: path.type,
      };
      items.push(row);
      continue;
    }
    pending.push(expression);
    items.push({ expression, ok: false });
  }
  if (pending.length) {
    if (!valid()) throw Error('Stop changed');
    const replies = elf.header.architecture === 'ARM_CORTEX_M'
      ? await Promise.all(pending.map((expression) => evaluateArmExpression(
          elf,
          snapshot.registers,
          expression,
          async (address, length) => {
            if (!valid()) throw Error('Stop changed');
            return client.readMemory(address, length);
          },
          valid,
        )))
      : await client.evaluateBatch(elf.nativeImageId, pc, Number(stopId.split('/')[2]), pending);
    if (replies.length !== pending.length) throw Error('Incomplete evaluation');
    for (const item of items) if (!item.ok && !item.error) Object.assign(item, replies.shift());
  }
  await verify();
  useQueryPreview.setState({ snapshot, items });
  dockController.openOrFocusPanel('watch-locals');
  const evidence = items.map((r) => r.expression + ' = ' + (r.formatted ?? r.error)).join(' · ');
  return {
    ...before,
    items,
    thread: task?.id ?? rtos?.activeTaskId,
    frame: index,
    function: frame?.functionName,
    frames: frames?.map((f) => ({ function: f.functionName, pc: hex32(f.address) })),
    summary: evidence.slice(0, 110),
    evidence,
  };
}
