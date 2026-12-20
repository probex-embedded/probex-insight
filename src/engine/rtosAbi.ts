// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, RtosSnapshot } from '../types/debugger';
import { targetProfile } from './targetProfile';

// Byte offsets for 32-bit ports. A stack frame is meaningful only with its
// matching restore routine. Do not infer it from the kernel name alone.
type Frame = { size: number; pc: number; ra: number; fp: number };
type Port = Frame & { restore: string; heapHeader?: number; synchronous?: Frame };
const andes = {
  freertos: {
    restore: 'freertos_restore_context_from_stack',
    size: 132,
    pc: 0,
    ra: 16,
    fp: 32,
    heapHeader: 16,
  },
  'rt-thread': { restore: 'rt_hw_context_switch_exit', size: 144, pc: 0, ra: 4, fp: 32 },
  'ucos-iii': { restore: 'OSStartHighRdy', size: 144, pc: 140, ra: 16, fp: 44 },
  threadx: {
    restore: '_tx_thread_schedule',
    size: 160,
    pc: 120,
    ra: 112,
    fp: 48,
    synchronous: { size: 84, pc: 52, ra: 52, fp: 48 },
  },
  zephyr: undefined,
  nuttx: undefined,
};
const ports = { 'andes-rv32': andes };
export function savedFrameAbi(
  chip: string,
  kernel: RtosSnapshot['kernel'],
  elf: ParsedElfImage,
): Port | undefined {
  const port = targetProfile(chip).rtosAbi;
  if (!port || elf.header.architecture !== 'RISCV_RV32' || elf.header.elfClass !== 32) return;
  const layout = ports[port][kernel];
  if (layout && elf.symbols.some((s) => s.name === layout.restore && s.sectionIndex !== 0)) return layout;
}

export const sdkThreads = {
  'rt-thread': {
    size: 144,
    next: 20,
    stack: 48,
    length: 52,
    unit: 1,
    sp: 36,
    priority: 61,
    base: 62,
    status: 60,
    mask: 15,
    ready: 1,
  },
  threadx: {
    size: 180,
    next: 136,
    stack: 12,
    length: 20,
    unit: 1,
    sp: 8,
    priority: 44,
    base: 148,
    status: 48,
    mask: 255,
    ready: 0,
  },
  'ucos-iii': {
    size: 168,
    opt: 60,
    used: 160,
    next: 0,
    stack: 28,
    length: 56,
    unit: 4,
    sp: 0,
    priority: 47,
    base: 48,
    status: 46,
    mask: 255,
    ready: 0,
  },
};

export function ucosTcb(s: ParsedElfImage['symbols'][number]) {
  return s.type === 'OBJECT' && s.sectionIndex !== 0 && !!s.value && /TCB$/i.test(s.name);
}

// SystemView changes several independent offsets. Require matching DWARF for
// the extended layout. Only the original SDK layout has a symbol-only fallback.
export function ucosAbi(elf: ParsedElfImage) {
  const standard = sdkThreads['ucos-iii'];
  const types = elf.dwarfTypes;
  const tcb = types?.os_tcb ?? types?.OS_TCB;
  const abi = tcb?.byteSize === 208
    ? { ...standard, size: 208, stack: 32, status: 58, priority: 59, base: 60, length: 68, opt: 72, used: 184 }
    : standard;
  const objects = elf.symbols.filter(ucosTcb);
  if (!objects.length || objects.some(s => s.size !== abi.size)) return;
  if (!tcb) return abi;
  if (tcb.byteSize !== abi.size) return;
  const fields = { StkPtr: abi.sp, StkBasePtr: abi.stack, StkSize: abi.length, StkUsed: abi.used,
    TaskState: abi.status, Prio: abi.priority, BasePrio: abi.base, Opt: abi.opt };
  for (const [name, offset] of Object.entries(fields)) {
    const field = tcb.fields?.find(f => f.name === name);
    if (!field || field.offset !== offset) return;
    // Browser DWARF can report an unresolved SDK scalar typedef as four bytes.
    const width = name.startsWith('Stk') ? 4 : name === 'Opt' ? 2 : 1;
    if (field.byteSize !== width && !(field.byteSize === 4 &&
      field.typeName === (name === 'Opt' ? 'OS_OPT' : name === 'TaskState' ? 'OS_STATE' : 'OS_PRIO'))) return;
  }
  return abi;
}

// Default List_t / ListItem_t without integrity bytes and with a mini end marker.
const standard = {
  size: 80,
  sp: 0,
  priority: 44,
  stack: 48,
  name: 52,
  nameBytes: 16,
  list: 20,
  first: 12,
  item: 20,
  owner: 12,
  next: 4,
};

export function freeRtosAbi(elf: Pick<ParsedElfImage, 'dwarfTypes'>) {
  const types = elf.dwarfTypes;
  const layout = { ...standard };
  const tcb = types?.tskTaskControlBlock ?? types?.TCB_t;
  if (tcb?.fields?.length) {
    const field = (name: string) => tcb.fields!.find((f) => f.name === name);
    const sp = field('pxTopOfStack'),
      priority = field('uxPriority'),
      stack = field('pxStack'),
      name = field('pcTaskName');
    if (
      !sp ||
      !priority ||
      !stack ||
      !name ||
      !Number.isInteger(name.byteSize) ||
      name.byteSize < 1 ||
      [sp, priority, stack].some((f) => f.byteSize !== 4 || f.offset % 4)
    )
      return;
    const nameBytes = Math.min(64, name.byteSize);
    const size =
      Math.ceil(Math.max(sp.offset + 4, priority.offset + 4, stack.offset + 4, name.offset + nameBytes) / 4) *
      4;
    if (
      ![sp, priority, stack, name].every(
        (f) => Number.isSafeInteger(f.offset) && f.offset >= 0 && f.offset + f.byteSize <= tcb.byteSize,
      ) ||
      size > 256
    )
      return;
    Object.assign(layout, {
      size,
      sp: sp.offset,
      priority: priority.offset,
      stack: stack.offset,
      name: name.offset,
      nameBytes,
    });
  }
  // An incompatible list can lead to following an unrelated pointer.
  const list = types?.xLIST ?? types?.List_t;
  const item = types?.xLIST_ITEM ?? types?.ListItem_t;
  if ((list?.byteSize && list.byteSize !== layout.list) || (item?.byteSize && item.byteSize !== layout.item))
    return;
  return layout;
}
