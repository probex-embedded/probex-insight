// SPDX-License-Identifier: BSD-3-Clause
import { doubleValue, readScalar, widthOf } from './watchTypes';
import { channelDisplay } from './scopeDisplay';
import type {
  ParsedElfImage,
  RegisterInfo,
  WatchValueType,
  WatchVariable,
  WorkspaceProfile,
  ScopeChannelDisplay,
  RtosSnapshot,
  MemoryRegionSlice,
  PeripheralDef,
  StackFrame,
} from '../types/debugger';
import type { FaultDiagnosticReport } from '../types/debugger';
import { bitsOf, interpret } from './inspection';
import { materializeStructFields } from './dwarfInfoParser';

export const emptyElf: ParsedElfImage = {
  id: '',
  fileName: '打开 ELF',
  fileSize: 0,
  header: {
    elfClass: 32,
    endianness: 'little',
    type: 0,
    typeName: '',
    machine: 243,
    machineName: 'RISC-V',
    architecture: 'RISCV_RV32',
    version: 0,
    entryPoint: 0,
    phOff: 0,
    shOff: 0,
    flags: 0,
    ehSize: 0,
    phEntSize: 0,
    phNum: 0,
    shEntSize: 0,
    shNum: 0,
    shStrNdx: 0,
  },
  footprint: {
    flashUsed: 0,
    flashCapacity: 0,
    ramUsed: 0,
    ramCapacity: 0,
    flashSegments: [],
    ramSegments: [],
  },
  programHeaders: [],
  sections: [],
  symbols: [],
  instructions: [],
  sourceFiles: [],
  rawBytes: new Uint8Array(),
};

export function blankSnapshot(elf: ParsedElfImage) {
  const rtos: RtosSnapshot = {
    kernel: 'freertos',
    kernelVersion: '等待停机读取 RTOS 符号',
    kernelSymbol: '—',
    tickCount: 0,
    tickRateHz: 0,
    activeTaskId: '',
    heapUsed: 0,
    heapTotal: 0,
    tasks: [],
    syncObjects: [],
    timers: [],
    lanes: [],
    cpuLoad: { isrPercent: 0, taskPercent: 0, idlePercent: 0 },
  };
  return {
    pc: elf.header.entryPoint,
    cycle: 0,
    elapsedMs: 0,
    clockMHz: 0,
    registers: [] as RegisterInfo[],
    stackFrames: [] as StackFrame[],
    peripherals: [] as PeripheralDef[],
    watchVariables: [] as WatchVariable[],
    memoryRegions: [] as MemoryRegionSlice[],
    rtos,
    fault: {
      hasFault: false,
      severity: 'none',
      architecture: elf.header.architecture,
      exceptionName: '未捕获异常',
      exceptionCode: '—',
      capturedAtMs: 0,
      faultPc: 0,
      returnAddr: 0,
      faultAddress: null,
      faultAddressValid: false,
      faultAddressLabel: '—',
      stackPointer: 0,
      stackOverflowSuspected: false,
      flags: [],
      rootCauses: [],
    } as FaultDiagnosticReport,
  };
}

// Only bytes fetched from the attached target are available for expression evaluation.
export class WorkbenchSnapshot {
  private bytes = new Map<number, number>();
  private snapshot: ReturnType<typeof blankSnapshot>;
  private start = performance.now();
  constructor(private elf: ParsedElfImage) {
    this.snapshot = blankSnapshot(elf);
  }
  getSnapshot() {
    return this.snapshot;
  }
  // An ELF change replaces symbols, not the hardware stop or its sample counter.
  adoptStop(previous: ReturnType<typeof blankSnapshot>) {
    const { pc, registers, cycle, elapsedMs } = previous;
    this.start = performance.now() - elapsedMs;
    this.snapshot = { ...this.snapshot, pc, registers, cycle, elapsedMs };
  }
  invalidateStop(pc?: number) {
    this.bytes.clear();
    this.snapshot = {
      ...this.snapshot, pc: pc ?? 0, registers: [], stackFrames: [], memoryRegions: [],
      watchVariables: this.snapshot.watchVariables.map(w => ({ ...w, value: NaN, bits: undefined, bitsHigh: undefined, children: undefined })),
    };
    return this.snapshot;
  }
  capture(pc: number, registers: RegisterInfo[], steps = 1) {
    this.bytes.clear();
    this.snapshot = {
      ...this.snapshot,
      pc,
      registers,
      memoryRegions: [],
      cycle: this.snapshot.cycle + steps,
      elapsedMs: performance.now() - this.start,
    };
    return this.snapshot;
  }
  // Web DWARF locals use the same captured bytes as the unwinder, including
  // in popouts that do not have a live memory cache of their own.
  setStackRegion(baseAddr: number, data: Uint8Array) {
    this.snapshot = { ...this.snapshot, memoryRegions: [
      { name: 'Stack', baseAddr, data: data.slice(), writable: false },
    ] };
  }
  readByte(a: number) {
    return this.bytes.get(a) ?? 0;
  }
  cache(a: number, data: Uint8Array, retain?: ReadonlySet<string>) {
    data.forEach((v, i) => this.bytes.set(a + i, v));
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return this.map((w) => {
      const offset = w.address - a;
      const width = widthOf(w.type);
      if (offset < 0 || offset + width > data.length || retain?.has(w.id)) return w;
      const typeDef = w.typeName ? this.elf.dwarfTypes?.[w.typeName] : undefined;
      return {
        ...w,
        prevValue: w.value, prevBits: w.bits, prevBitsHigh: w.bitsHigh,
        bits: width === 1 ? view.getUint8(offset) : width === 2 ? view.getUint16(offset,true) : view.getUint32(offset,true),
        bitsHigh: width === 8 ? view.getUint32(offset+4,true) : undefined,
        value: readScalar(view, offset, w.type),
        children: typeDef
          ? materializeStructFields(
              typeDef, w.address,
              (start, size) => data.subarray(start - a, start - a + Math.min(64, size)),
              this.elf.dwarfTypes,
            ).map(field => {
              const prev = w.children?.find(f => f.name === field.name && f.offset === field.offset);
              return prev && (prev.bitsHigh !== field.bitsHigh || (prev.bits ?? prev.rawValue) !== (field.bits ?? field.rawValue))
                ? { ...field, changed: true, previousText: prev.valueText } : field;
            })
          : undefined,
      };
    });
  }
  applyNative(values: import('./probexClient').WatchSample[], retain?: ReadonlySet<string>) {
    if (!this.snapshot.watchVariables.length) return this.snapshot;
    return this.map(w => {
      const next = values.find(v => (!v.id || v.id === w.id) && v.address === w.address && v.type === w.type);
      if (retain?.has(w.id)) return w;
      const children = next?.children?.map(field => {
        const prev = w.children?.find(f => f.offset === field.offset && f.name === field.name);
        if (!prev || (prev.bitsHigh === field.bitsHigh && (prev.bits ?? prev.rawValue) === (field.bits ?? field.rawValue))) return field;
        return { ...field, changed: true, previousText: prev.valueText };
      });
      const value = next?.bitsHigh !== undefined && next.bits !== undefined
        ? doubleValue(next.bits, next.bitsHigh) : next?.value ?? NaN;
      return { ...w, value, bits: next?.bits, bitsHigh:next?.bitsHigh, prevBits: w.bits,
        prevBitsHigh:w.bitsHigh, prevValue: w.value, children };
    });
  }

  private map(fn: (w: WatchVariable) => WatchVariable) {
    const watchVariables = this.snapshot.watchVariables.map(w => {
      const next = fn(w);
      if (w === next) return w;
      if (next.type !== w.type || next.typeName !== w.typeName) return { ...next, history: undefined };
      if (w.bits === undefined || next.bits === undefined ||
          (w.bits === next.bits && w.bitsHigh === next.bitsHigh)) return next;
      const previous = { value: w.value, bits: w.bits, bitsHigh: w.bitsHigh };
      return { ...next, history: [previous, ...(w.history ?? []).slice(0, 5)] };
    });
    this.snapshot = { ...this.snapshot, watchVariables };
    return this.snapshot;
  }
  addWatchVariable(name: string, address: number, type: WatchValueType, initial?: number) {
    const vars = this.snapshot.watchVariables;
    if (!vars.some((w) => w.address === address && w.name === name)) {
      const varsByName = this.elf.dwarfVariables?.filter(v => v.name === name);
      const typeName = (varsByName?.find(v => v.address === address) ??
        (varsByName?.length === 1 && varsByName[0]!.address === undefined ? varsByName[0] : undefined))?.typeName;
      this.snapshot = {
        ...this.snapshot,
        watchVariables: [
          ...vars,
          {
            name,
            address,
            type,
            typeName,
            id: 'watch-' + address + ':' + name,
            value: initial ?? NaN,
            bits: initial === undefined ? undefined : bitsOf(initial,type),
            prevValue: NaN,
            plotEnabled: true,
            color: '#69b2ce',
          },
        ],
      };
    }
    return this.snapshot;
  }
  restoreWatch(w: WorkspaceProfile['watchVariables'][number]) {
    const id = 'watch-' + w.address + ':' + w.name;
    this.addWatchVariable(w.name, w.address, w.type);
    if (w.typeName && this.elf.dwarfTypes?.[w.typeName]?.fields?.length)
      this.changeWatchType(id, w.type, w.typeName);
    return this.map(item => item.id === id ? { ...item, ...channelDisplay(w), haltOnly: w.haltOnly === true, plotEnabled: w.plotEnabled !== false } : item);
  }
  setChannelDisplay(id: string, display: ScopeChannelDisplay) {
    return this.map(w => w.id === id ? { ...w, ...channelDisplay(display) } : w);
  }
  toggleHaltOnly(id: string, running: boolean) {
    return this.map(w => {
      if (w.id !== id) return w;
      const invalidate = running && !w.haltOnly;
      return { ...w, haltOnly: !w.haltOnly, history: undefined,
        ...(invalidate ? { value: NaN, prevValue: NaN, bits: undefined, bitsHigh: undefined,
          prevBits: undefined, prevBitsHigh: undefined, children: undefined } : {}) };
    });
  }
  toggleWatchPlot(id: string) {
    return this.map((w) => (w.id === id ? { ...w, plotEnabled: !w.plotEnabled } : w));
  }
  changeWatchType(id: string, type: WatchValueType, layout?: string) {
    if (layout && !this.elf.dwarfTypes?.[layout]?.fields?.length) return this.snapshot;
    return this.map(w => {
      if (w.id !== id) return w;
      const oldLayout = w.typeName && this.elf.dwarfTypes?.[w.typeName]?.fields?.length;
      const typeName = layout ?? (oldLayout ? undefined : w.typeName);
      if (type === w.type && typeName === w.typeName) return w;
      if (widthOf(type) !== widthOf(w.type) || type === 'f64')
        return {...w, type, typeName, bits:undefined, bitsHigh:undefined, prevBits:undefined, prevBitsHigh:undefined,
          value:NaN, prevValue:NaN, children:undefined};
      const bits = w.bits ?? bitsOf(w.value, w.type);
      const prevBits = w.prevBits ?? bitsOf(w.prevValue, w.type);
      return { ...w, bits, prevBits, type, typeName, children: undefined, value: interpret(bits, type), prevValue: interpret(prevBits, type) };
    });
  }
  removeWatchVariable(id: string) {
    this.snapshot = {
      ...this.snapshot,
      watchVariables: this.snapshot.watchVariables.filter((w) => w.id !== id),
    };
    return this.snapshot;
  }
}
