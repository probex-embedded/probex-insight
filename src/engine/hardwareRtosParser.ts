// SPDX-License-Identifier: BSD-3-Clause
import { freeRtosAbi, savedFrameAbi, sdkThreads, ucosAbi, ucosTcb } from './rtosAbi';
import { ramPolicy } from './targetMemory';
import { hardwareFrameBatch, type FrameContext } from './nativeDebug';
import { targetProfile } from './targetProfile';
import { parseArmRtosTaskFrame } from './stackUnwinder';
/**
 * Real Hardware RTOS Kernel Memory Awareness Reader
 *
 * Reads live task control blocks (TCBs), tick counters, and stack watermarks directly
 * from target SRAM over ProbeX V2.0 `readMemory`:
 *  - FreeRTOS (`pxCurrentTCB`, `pxReadyTasksLists`, `xTickCount`, `xFreeBytesRemaining`)
 *  - RT-Thread (`rt_current_thread`, `_object_container`, `rt_tick`)
 *  - µC/OS-III (static TCB symbols) and ThreadX (created list)
 *  - Zephyr thread offsets and NuttX TCB descriptors
 */

import { ParsedElfImage, ElfSymbol, RtosSnapshot, RtosTaskInfo, SystemViewLane } from '../types/debugger';
import { ProbeXSessionClient } from './probexClient';

export type HaltedTaskReader = Pick<ProbeXSessionClient, 'readMemory' | 'readCurrentTask' | 'isConnected' | 'getSession'> & {
  chip: string;
  hart: number;
};

function taskRam(client: HaltedTaskReader, addr: number, size: number) {
  return addr && !(addr & 3) ? ramPolicy(client.chip, addr, size, client.hart) : undefined;
}

function readU32LE(buf: Uint8Array, off: number): number {
  if (off + 4 > buf.byteLength) return 0;
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(off, true) >>> 0;
}

function readAsciiString(buf: Uint8Array, off: number, maxLen = 16): string {
  let out = '';
  for (let i = 0; i < maxLen && off + i < buf.byteLength; i++) {
    const b = buf[off + i]!;
    if (b === 0) break;
    if (b >= 32 && b <= 126) out += String.fromCharCode(b);
  }
  return out.trim();
}

// Keep failed validation evidence separate from the trusted Desktop/GDB task list.
export interface RtosWalkEvidence {
  kernel?: RtosSnapshot['kernel'];
  tick?: number;
  current?: number;
  active?: Pick<RtosTaskInfo, 'id' | 'name' | 'tcbAddr' | 'stackBase' | 'stackSize'>;
  list?: { expected?: number; visited: number; accepted: number; closed: boolean; stoppedAt: number };
  issue?:
    | { code: 'unsupported_tcb_layout'; address?: never }
    | { code: 'invalid_tcb_signature'; address: number; signature: number }
    | { code: 'invalid_task_stack'; address: number; stackBase: number; stackSize: number };
  partial?: boolean;
}

// Resolve immutable ABI descriptors from the same ELF as the native executor.
// Never probe target memory for a guessed kernel layout.
function descriptor(elf: ParsedElfImage, name: string, length: number) {
  const sym = elf.symbols.find(s => s.name === name && s.sectionIndex && s.size >= length);
  const section = sym && elf.sections.find(s => s.index === sym.sectionIndex);
  if (!section || !sym) return;
  const start = sym.value - section.addr;
  if (start < 0 || start + length > section.data.length) return;
  return new DataView(section.data.buffer, section.data.byteOffset + start, length);
}

async function readDynamicThreads(client: HaltedTaskReader, elf: ParsedElfImage,
  kernel: 'zephyr' | 'nuttx', evidence: RtosWalkEvidence) {
  if (client.hart !== 0 || elf.header.elfClass !== 32 || elf.header.architecture !== 'RISCV_RV32') return;
  const sym = (name: string) => elf.symbols.find(s => s.name === name && s.value && s.sectionIndex);
  const read = async (addr: number, size: number) => {
    if (!taskRam(client, addr, size)) throw Error('Invalid kernel RAM range');
    const bytes = await client.readMemory(addr, size);
    if (bytes.length !== size) throw Error('Incomplete task snapshot');
    return bytes;
  };
  const word = async (addr: number) => readU32LE(await read(addr, 4), 0);
  const tasks: RtosTaskInfo[] = [];
  const seen = new Set<number>();
  const z = kernel === 'zephyr';
  const modern = !z && (sym('g_tcbinfo')?.size ?? 0) >= 24;
  const table = descriptor(elf, z ? '_kernel_thread_info_offsets' : 'g_tcbinfo', z ? 40 : modern ? 24 : 18);
  if (!table) return;
  const field = (index: number) => z ? table.getUint32(index * 4, true) : table.getUint16(index * 2, true);
  const base = sym('_kernel');
  const running = sym('g_running_tasks');
  const ready = sym('g_readytorun');
  let root: number;
  if (z) {
    if (!base || field(1) % 4 || field(1) + 4 > base.size) return;
    root = base.value + field(1);
  } else if (running) {
    if (running.size !== 4) return;
    root = running.value;
  } else {
    if (sym('g_assignedtasks') || ready?.size !== 8) return;
    root = ready.value;
  }
  const current = await word(root);
  if (!current) return;
  evidence.current = current;
  const nameOff = field(z ? 9 : 3);
  const priority = field(z ? 7 : 2);
  const state = field(z ? 5 : 1);
  const next = z ? field(4) : 0;
  const spOff = z ? field(8) : 0;
  const hasName = nameOff !== (z ? 0xffffffff : 0xffff) && (z || nameOff !== 0);
  const regsOff = z ? 0 : field(modern ? 6 : 4);
  // NuttX exports uint16_t register offsets in GDB register order.
  const offsets = modern && field(7) >= 33 && table.getUint32(16, true) === sym('g_reg_offs')?.value
    ? descriptor(elf, 'g_reg_offs', 66) : undefined;
  const regSlots = offsets && [1, 2, 8, 32].map(i => offsets.getUint16(i * 2, true));
  const savedRegs = regSlots && regSlots.every(o => o < 1024 && o % 4 === 0) && regsOff < 4096 && regsOff % 4 === 0;
  const size = Math.ceil(Math.max(priority + 1, state + 1, hasName ? nameOff + 16 : 0,
    z ? next + 4 : modern ? field(4) + 4 : 0, z ? spOff + 12 : modern ? field(5) + 4 : 0,
    savedRegs ? regsOff + 4 : 0) / 4) * 4;
  if (size > 4096 || (z && (next % 4 || spOff % 4))) return;
  const visit = async (addr: number) => {
    if (seen.size >= 64) throw Error('Thread limit');
    const bytes = await read(addr, size);
    seen.add(addr);
    const stackBase = !modern ? 0 : readU32LE(bytes, field(4));
    const stackSize = !modern ? 0 : readU32LE(bytes, field(5));
    if (stackSize && !taskRam(client, stackBase, stackSize)) throw Error('Invalid task stack');
    let sp = 0, pc = 0, ra = 0, fp = 0;
    if (addr !== current && z) {
      // RV32 Zephyr _callee_saved begins with sp, ra and s0. The saved
      // link is the switch continuation, not a live program counter.
      sp = readU32LE(bytes, spOff);
      pc = readU32LE(bytes, spOff + 4);
      fp = readU32LE(bytes, spOff + 8);
    } else if (addr !== current && savedRegs && regSlots) {
      const ptr = readU32LE(bytes, regsOff);
      const length = Math.max(...regSlots) + 4;
      if (taskRam(client, ptr, length)) {
        const data = await read(ptr, length);
        [ra, sp, fp, pc] = regSlots.map(off => readU32LE(data, off)) as [number, number, number, number];
      }
    }
    if (!taskRam(client, sp, 4) || (stackSize && (sp < stackBase || sp > stackBase + stackSize))) sp = 0;
    if (!sp || !pc || pc % 2 || !elf.sections.some(s => (s.flags & 4) && pc >= s.addr && pc < s.addr + s.size)) pc = 0;
    const prio = z ? (bytes[priority]! << 24) >> 24 : bytes[priority]!;
    const label = hasName ? readAsciiString(bytes, nameOff) : '';
    const status = bytes[state]!;
    // Zephyr bit 7 means queued, not blocked. Bits 4/6 indicate suspension.
    tasks.push({
      id: kernel + '-' + addr.toString(16), name: label || 'TCB 0x' + addr.toString(16),
      tcbAddr: addr, state: addr === current ? 'Running' : z
        ? (status & 0x50 ? 'Suspended' : status & 0x2f ? 'Blocked' : 'Ready')
        : (status === 2 ? 'Ready' : 'Blocked'),
      priority: prio, basePriority: prio, stackBase, stackSize, stackUsed: 0,
      stackHighWater: 0, cpuPercent: 0, runtimeUs: 0, pc, sp, stackFrames: [],
      savedContext: pc ? { frameSp: sp, fp, ra: z ? undefined : ra } : undefined,
    });
    return readU32LE(bytes, next);
  };
  const successor = await visit(current);
  try {
    if (z && base && !(field(2) % 4) && field(2) + 4 <= base.size) {
      let ptr = await word(base.value + field(2));
      const walked = new Set<number>();
      while (ptr) {
        if (walked.has(ptr)) throw Error('Cyclic thread list');
        walked.add(ptr);
        ptr = ptr === current ? successor : await visit(ptr);
      }
      if (!walked.has(current)) evidence.partial = true;
    } else if (!z && sym('g_npidhash') && sym('g_pidhash')) {
      const count = await word(sym('g_npidhash')!.value);
      if (!count || count > 1024) throw Error('Invalid PID table');
      const slots = await read(await word(sym('g_pidhash')!.value), count * 4);
      for (let i = 0; i < count; ++i) {
        const ptr = readU32LE(slots, i * 4);
        if (ptr && !seen.has(ptr)) await visit(ptr);
      }
    } else evidence.partial = true;
  } catch {
    evidence.partial = true;
  }
  if (await word(root) !== current) return;
  return { root, tasks };
}

export async function readHardwareRtosSnapshot(
  client: HaltedTaskReader,
  elf: ParsedElfImage,
  evidence: RtosWalkEvidence = {},
): Promise<RtosSnapshot | null> {
  if (!client.isConnected() || !client.getSession()?.activeTransport) {
    return null;
  }

  const findSym = (name: string) => elf.symbols.find((s) => s.name === name && s.value > 0);

  const symFreeRtosCur = findSym('pxCurrentTCB');
  const symRtThreadCur = findSym('rt_current_thread');
  const symZephyrKernel = findSym('_kernel');

  let kernel: RtosSnapshot['kernel'];
  let kernelSymbol: string;
  let kernelVersion: string;

  if (symFreeRtosCur) {
    kernel = 'freertos';
    kernelSymbol = 'pxCurrentTCB';
    kernelVersion = 'FreeRTOS (Hardware Live SRAM)';
  } else if (symRtThreadCur) {
    kernel = 'rt-thread';
    kernelSymbol = 'rt_current_thread';
    kernelVersion = 'RT-Thread (Hardware Live SRAM)';
  } else if (findSym('OSTCBCurPtr') && findSym('OSTickCtr')) {
    kernel = 'ucos-iii';
    kernelSymbol = 'OSTCBCurPtr';
    kernelVersion = 'µC/OS-III (HPM SDK)';
  } else if (findSym('_tx_thread_current_ptr') && findSym('_tx_thread_created_ptr')) {
    kernel = 'threadx';
    kernelSymbol = '_tx_thread_current_ptr';
    kernelVersion = 'Eclipse ThreadX (HPM SDK)';
  } else if (findSym('g_tcbinfo') && (findSym('g_running_tasks') || findSym('g_readytorun'))) {
    kernel = 'nuttx';
    kernelSymbol = findSym('g_running_tasks') ? 'g_running_tasks' : 'g_readytorun';
    kernelVersion = 'Apache NuttX';
  } else if (symZephyrKernel) {
    kernel = 'zephyr';
    kernelSymbol = '_kernel';
    kernelVersion = 'Zephyr RTOS (Hardware Live SRAM)';
  } else {
    return null;
  }

  evidence.kernel = kernel;
  const tasks: RtosTaskInfo[] = [];
  let currentTaskPointerAddress: number | undefined;
  let tickCount = 0;
  let heapUsed = 0;
  const heapTotal = findSym('ucHeap')?.size ?? 0;

  try {
    if (kernel === 'freertos') {
      currentTaskPointerAddress = symFreeRtosCur!.value;
      const abi = freeRtosAbi(elf);
      if (!abi) return null;
      const symTick = findSym('xTickCount');
      const symFreeHeap = findSym('xFreeBytesRemaining');
      const roots = [symFreeRtosCur!, symTick, symFreeHeap].filter((s): s is ElfSymbol => !!s);
      if (!roots.every(s => taskRam(client, s.value, 4))) return null;
      const walked = await client.readCurrentTask?.(roots.map(s => s.value), abi.size);
      if (walked && walked.roots.length !== roots.length) return null;
      const rootWord = async (s: ElfSymbol) => walked
        ? walked.roots[roots.indexOf(s)]! : readU32LE(await client.readMemory(s.value, 4), 0);
      const curTcbAddr = await rootWord(symFreeRtosCur!);
      if (symTick) tickCount = await rootWord(symTick);
      if (symFreeHeap) {
        const freeBytes = await rootWord(symFreeHeap);
        if (freeBytes <= heapTotal) heapUsed = heapTotal - freeBytes;
      }

      const tcbAddrs = new Set<number>();
      if (curTcbAddr && !taskRam(client, curTcbAddr, abi.size)) return null;
      if (curTcbAddr) tcbAddrs.add(curTcbAddr);

      const blocked = new Set<number>();
      const ready = findSym('pxReadyTasksLists');
      const lists = ready ? [ready] : [];
      for (const name of ['xDelayedTaskList1', 'xDelayedTaskList2', 'xSuspendedTaskList']) {
        const sym = findSym(name);
        if (sym) lists.push(sym);
      }
      for (const list of lists) {
        // 32-bit List_t: count, index, end marker (value, next, previous).
        const length = Math.min(list.size || abi.list, 64 * abi.list);
        if (!taskRam(client, list.value, length)) return null;
        const buf = await client.readMemory(list.value, length);
        for (let base = 0; base + abi.list <= length; base += abi.list) {
          const count = readU32LE(buf, base);
          let item = readU32LE(buf, base + abi.first);
          if (count > 64) continue;
          for (let n = 0; n < count && taskRam(client, item, abi.item); n++) {
            const entry = await client.readMemory(item, abi.item);
            const owner = readU32LE(entry, abi.owner);
            if (taskRam(client, owner, abi.size)) {
              tcbAddrs.add(owner);
              if (list !== ready) blocked.add(owner);
            }
            item = readU32LE(entry, abi.next);
          }
        }
      }

      let idx = 0;
      for (const tcbAddr of tcbAddrs) {
        const tcb = tcbAddr === curTcbAddr && walked?.task
          ? walked.task : await client.readMemory(tcbAddr, abi.size);
        const topOfStack = readU32LE(tcb, abi.sp);
        const priority = readU32LE(tcb, abi.priority);
        const stackBase = readU32LE(tcb, abi.stack);
        const name = readAsciiString(tcb, abi.name, abi.nameBytes) || `Task_${idx}`;
        // The usual FreeRTOS TCB has no stack end. Don't infer a fixed allocation.
        const stackSize = 0,
          stackUsed = 0,
          stackHighWater = 0;
        const isRunning = tcbAddr === curTcbAddr;

        tasks.push({
          id: `hw-tcb-${tcbAddr.toString(16)}`,
          name,
          tcbAddr,
          state: isRunning ? 'Running' : blocked.has(tcbAddr) ? 'Blocked' : 'Ready',
          priority,
          basePriority: priority,
          stackBase,
          stackSize,
          stackUsed,
          stackHighWater: Math.max(stackUsed, stackHighWater),
          cpuPercent: 0,
          runtimeUs: 0,
          pc: 0,
          sp: topOfStack,
          stackFrames: [],
        });
        idx++;
      }
    } else if (kernel !== 'zephyr' && kernel !== 'nuttx') {
      const tick = findSym(
        kernel === 'rt-thread' ? 'rt_tick' : kernel === 'threadx' ? '_tx_timer_system_clock' : 'OSTickCtr',
      );
      const root = findSym(kernelSymbol)!.value;
      currentTaskPointerAddress = root;
      const abi = kernel === 'ucos-iii' ? ucosAbi(elf) : sdkThreads[kernel];
      if (!abi) {
        evidence.issue = { code: 'unsupported_tcb_layout' };
        return null;
      }
      const size = abi.size;
      const walked = await client.readCurrentTask?.(tick ? [root, tick.value] : [root], size);
      if (tick) tickCount = walked?.roots[1] ?? readU32LE(await client.readMemory(tick.value, 4), 0);
      const current = walked?.roots[0] ?? readU32LE(await client.readMemory(root, 4), 0);
      evidence.current = current;
      if (tick) evidence.tick = tickCount;
      tasks.push(...(await readSdkThreads(client, elf.symbols, kernel, abi, current, evidence, walked?.task)));
      if (current && !tasks.some((t) => t.tcbAddr === current)) return null;
    } else {
      const result = await readDynamicThreads(client, elf, kernel, evidence);
      if (!result) return null;
      currentTaskPointerAddress = result.root;
      tasks.push(...result.tasks);
    }
  } catch {
    return null;
  }

  if (tasks.length === 0) return null;

  const lanes: SystemViewLane[] = tasks.map((t, idx) => ({
    id: t.id,
    name: t.name,
    shortName: t.name.slice(0, 8),
    kind: t.name.toLowerCase().includes('idle') ? 'idle' : 'task',
    priority: t.priority,
    colorIdx: idx % 5,
  }));

  const snapshot: RtosSnapshot = {
    kernel,
    kernelVersion,
    kernelSymbol,
    currentTaskPointerAddress,
    tickCount,
    tickRateHz: kernel === 'threadx' || kernel === 'rt-thread' ? 100 : 1000,
    activeTaskId: tasks.find((t) => t.state === 'Running')?.id ?? '',
    heapUsed,
    heapTotal,
    tasks,
    syncObjects: [],
    timers: [],
    lanes,
    cpuLoad: {
      isrPercent: 0,
      taskPercent: 0,
      idlePercent: 0,
    },
  };
  await annotateArmSecurityState(client, elf, snapshot);
  return snapshot;
}

async function readArmSecurityState(client: HaltedTaskReader): Promise<'secure' | 'non-secure' | 'unknown'> {
  const trustZone = targetProfile(client.chip).cortexEngine?.trustZone;
  if (trustZone !== 'optional' && trustZone !== 'yes') return 'unknown';
  try {
    const bytes = await client.readMemory(0xe000ee08, 4);
    if (bytes.byteLength < 4) return 'unknown';
    const dscsr = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
    return (dscsr & (1 << 16)) !== 0 ? 'secure' : 'non-secure';
  } catch {
    return 'unknown';
  }
}

async function annotateArmSecurityState(
  client: HaltedTaskReader,
  elf: ParsedElfImage,
  snapshot: RtosSnapshot,
) {
  if (elf.header.architecture !== 'ARM_CORTEX_M') return;
  const state = await readArmSecurityState(client);
  for (const task of snapshot.tasks) task.securityState = 'unknown';
  const active = snapshot.tasks.find((t) => t.state === 'Running');
  if (active) active.securityState = state;
}

async function readArmCortexMContexts(
  client: HaltedTaskReader,
  elf: ParsedElfImage,
  snapshot: RtosSnapshot,
  regs: Record<string, number>,
  pc: number,
) {
  const state = await readArmSecurityState(client);
  for (const task of snapshot.tasks) task.securityState = 'unknown';
  const active = snapshot.tasks.find((t) => t.state === 'Running');
  if (active && ((regs.xPSR ?? 0) & 0x1ff)) {
    // The handler runs on MSP. The TCB may still hold a stale context.
    active.state = 'Interrupted';
    snapshot.activeTaskId = '';
    active.sp = 0;
    active.pc = 0;
    active.savedContext = undefined;
    active.stackFrames = [];
  } else if (active) {
    active.securityState = state;
    active.pc = (pc & ~1) >>> 0;
    active.sp = (regs.SP ?? 0) >>> 0;
    active.savedContext = { frameSp: active.sp, ra: (regs.LR ?? 0) >>> 0 };
  }
  const hasPort = ['vPortPendSVHandler', 'xPortPendSVHandler', 'PendSV_Handler']
    .some((name) => elf.symbols.some((s) => s.name === name && s.sectionIndex !== 0));
  if (hasPort) {
    const inCode = (address: number) => elf.sections.some(
      (section) => (section.flags & 4) !== 0 && address >= section.addr && address < section.addr + section.size,
    );
    const trustZone = ['optional', 'yes'].includes(
      targetProfile(client.chip).cortexEngine?.trustZone ?? '',
    );
    for (const task of snapshot.tasks) {
      if (task === active || !task.sp || !taskRam(client, task.sp, 0x40)) continue;
      try {
        // CM4F may save R14, S16-S31, an extended frame and alignment padding.
        const base = task.sp;
        const region = taskRam(client, base, 0x40)!;
        if (base < task.stackBase) continue;
        const end = Math.min(region.end, task.stackSize ? task.stackBase + task.stackSize : region.end);
        const length = Math.min(0xf8, end - base);
        if (length < 0x40) continue;
        const frame = await client.readMemory(base, length);
        const parsed = parseArmRtosTaskFrame(frame, trustZone, inCode);
        if (!parsed || !inCode((parsed.pc & ~1) >>> 0)) continue;
        task.pc = (parsed.pc & ~1) >>> 0;
        task.savedContext = { frameSp: task.sp, ra: parsed.lr, registers: parsed.registers };
        if (parsed.securityState) task.securityState = parsed.securityState;
        task.sp = task.sp + parsed.nextSpOffset;
        if (task.stackSize && task.sp >= task.stackBase && task.sp <= task.stackBase + task.stackSize) {
          task.stackUsed = task.stackBase + task.stackSize - task.sp;
        }
      } catch {
        // Leave an unreadable saved frame as register-only evidence.
      }
    }
  }
  const contexts: (FrameContext & { task: RtosTaskInfo })[] = [];
  for (const task of snapshot.tasks) {
    if (!task.pc || !task.sp || task.sp < task.stackBase ||
        (task.stackSize && task.sp >= task.stackBase + task.stackSize)) continue;
    const length = task.stackSize && task.stackSize > 0
      ? Math.min(256, task.stackBase + task.stackSize - task.sp)
      : 256;
    const bytes = length > 0 && taskRam(client, task.sp, Math.max(4, length))
      ? await client.readMemory(task.sp, length).catch(() => new Uint8Array())
      : new Uint8Array();
    const registers: Record<string, number> = task === active
      ? { ...regs, PC: task.pc, SP: task.sp }
      : {
          PC: task.pc,
          SP: task.sp,
          LR: task.savedContext?.ra ?? 0,
          xPSR: 0x01000000,
        };
    contexts.push({ task, registers, sp: task.sp, bytes });
  }
  if (!contexts.length) return;
  const stacks = await hardwareFrameBatch(elf, contexts);
  for (const [index, { task }] of contexts.entries()) {
    task.stackFrames = (stacks[index] ?? []).filter(
      (frame) =>
        !frame.argsSummary?.startsWith('SP+') ||
        elf.symbols.some(
          (symbol) =>
            symbol.type === 'FUNC' && symbol.size > 0 &&
            frame.address >= symbol.value && frame.address < symbol.value + symbol.size,
        ),
    );
    task.stackFrames.forEach((frame, level) => { frame.level = level; });
  }
}

// RV32 SDK layouts. Check object sizes and the selected target RAM before following links.
async function readSdkThreads(
  client: HaltedTaskReader,
  symbols: ElfSymbol[],
  kernel: 'rt-thread' | 'threadx' | 'ucos-iii',
  abi: (typeof sdkThreads)[keyof typeof sdkThreads],
  current: number,
  evidence: RtosWalkEvidence,
  currentTask?: Uint8Array,
) {
  const tasks: RtosTaskInfo[] = [];
  const inRam = (addr: number, size: number) => taskRam(client, addr, size);
  const sym = (name: string) => symbols.find((s) => s.name === name && s.value);
  const rt = kernel === 'rt-thread';
  const tx = kernel === 'threadx';
  const size = abi.size;
  const seen = new Set<number>();
  const read = async (addr: number, label = '') => {
    if (!inRam(addr, size) || addr % 4 || seen.has(addr) || seen.size >= 64) return 0;
    seen.add(addr);
    const bytes = addr === current && currentTask ? currentTask : await client.readMemory(addr, size);
    if (bytes.length !== size) throw new Error('Short task control block');
    const word = (offset: number) => readU32LE(bytes, offset);
    if (tx && word(0) !== 0x54485244) {
      evidence.issue = { code: 'invalid_tcb_signature', address: addr, signature: word(0) };
      return 0;
    }
    const next = abi.next ? word(abi.next) : 0;
    const stackBase = word(abi.stack);
    const stackSize = word(abi.length) * abi.unit;
    if (!stackSize || !inRam(stackBase, stackSize)) {
      if (kernel === 'ucos-iii' && addr !== current && !bytes.some(Boolean)) return 0;
      evidence.issue = { code: 'invalid_task_stack', address: addr, stackBase, stackSize };
      return 0;
    }
    const highWater = 'used' in abi ? word(abi.used) * abi.unit : 0;
    const sp = word(abi.sp);
    const priority = tx ? word(abi.priority) : bytes[abi.priority]!;
    const status = (tx ? word(abi.status) : bytes[abi.status]!) & abi.mask;
    const ready = status === abi.ready;
    const suspended = tx ? status === 3 : !rt && !!(status & 4);
    if (rt) label = readAsciiString(bytes, 0, 16);
    if (tx && inRam(word(40), 32))
      label = readAsciiString(await client.readMemory(word(40), 32), 0, 32);
    const stackUsed = sp >= stackBase && sp <= stackBase + stackSize ? stackBase + stackSize - sp : 0;
    tasks.push({
      id: kernel + '-' + addr.toString(16),
      name: label || 'TCB 0x' + addr.toString(16),
      tcbAddr: addr,
      state: addr === current ? 'Running' : ready ? 'Ready' : suspended ? 'Suspended' : 'Blocked',
      priority,
      basePriority: tx ? word(abi.base) : bytes[abi.base]!,
      stackBase,
      stackSize,
      stackUsed,
      stackHighWater: highWater <= stackSize ? highWater : 0,
      cpuPercent: 0,
      runtimeUs: 0,
      pc: 0,
      sp,
      stackFrames: [],
    });
    if (addr === current) {
      const { id, name, tcbAddr, stackBase, stackSize } = tasks[tasks.length - 1]!;
      evidence.active = { id, name, tcbAddr, stackBase, stackSize };
    }
    return next;
  };
  if (rt) {
    const container = sym('_object_container');
    if (!container || !inRam(container.value, 16)) return [];
    const info = await client.readMemory(container.value, 16);
    if (readU32LE(info, 12) !== size) return [];
    let link = readU32LE(info, 4);
    while (link && link !== container.value + 4) link = await read(link - abi.next);
    evidence.list = {visited: seen.size, accepted: tasks.length, closed: link === container.value + 4, stoppedAt: evidence.issue?.address ?? link};
    if (!link || seen.size !== tasks.length) return [];
  } else if (tx) {
    const head = sym('_tx_thread_created_ptr');
    if (!head || sym('_tx_timer_thread')?.size !== size) return [];
    let link = readU32LE(await client.readMemory(head.value, 4), 0);
    const first = link;
    const count = sym('_tx_thread_created_count');
    if (!count) return [];
    const expected = readU32LE(await client.readMemory(count.value, 4), 0);
    if (!expected || expected > 64) return [];
    do {
      link = await read(link);
    } while (link && link !== first);
    evidence.list = {expected, visited: seen.size, accepted: tasks.length, closed: !!first && link === first, stoppedAt: evidence.issue?.address ?? link};
    if (!evidence.list.closed || tasks.length !== expected || seen.size !== expected) return [];
  } else {
    for (const s of symbols.filter(ucosTcb)) {
      if (seen.has(s.value)) continue;
      if (seen.size >= 64 || !inRam(s.value, size)) {
        evidence.issue = { code: 'unsupported_tcb_layout' };
        return [];
      }
      await read(s.value, s.name);
      if (evidence.issue) return [];
    }
  }
  return tasks;
}

// HPM SDK RV32 restore routines use different frame formats. Only unwind
// recognized ports and PCs within executable ELF sections (assembler symbols can have zero size).
export async function readPausedContexts(
  client: HaltedTaskReader,
  elf: ParsedElfImage,
  snapshot: RtosSnapshot,
  regs: Record<string, number>,
  pc: number,
) {
  if (elf.header.architecture === 'ARM_CORTEX_M') {
    await readArmCortexMContexts(client, elf, snapshot, regs, pc);
    return;
  }
  const port = savedFrameAbi(client.chip, snapshot.kernel, elf);
  if (!port) {
    if (snapshot.kernel !== 'zephyr' && snapshot.kernel !== 'nuttx') return;
    const task = snapshot.tasks.find(t => t.state === 'Running');
    const sp = regs.x2;
    if (!task || sp === undefined || !taskRam(client, sp, 4)) return;
    if (task.stackSize && (sp < task.stackBase || sp > task.stackBase + task.stackSize)) {
      task.state = 'Interrupted';
      snapshot.activeTaskId = '';
      return;
    }
    task.pc = pc;
    task.sp = sp;
    task.savedContext = {frameSp: sp, fp: regs.x8, ra: regs.x1};
    const contexts: (FrameContext & { task: RtosTaskInfo })[] = [];
    for (const t of snapshot.tasks) {
      if (!t.savedContext || !t.pc) continue;
      const length = t.stackSize ? Math.min(512, t.stackBase + t.stackSize - t.sp) : 256;
      const bytes = length && taskRam(client, t.sp, length) ? await client.readMemory(t.sp, length) : new Uint8Array();
      const registers: Record<string, number> = t === task ? {...regs, pc} : {pc:t.pc, x2:t.sp};
      if (t.savedContext.ra !== undefined) registers.x1 = t.savedContext.ra;
      if (t.savedContext.fp !== undefined) registers.x8 = t.savedContext.fp;
      if (t.stackSize) t.stackUsed = t.stackBase + t.stackSize - t.sp;
      contexts.push({task:t, registers, sp:t.sp, bytes});
    }
    const stacks = await hardwareFrameBatch(elf, contexts);
    contexts.forEach(({ task }, index) => { task.stackFrames = stacks[index] ?? []; });
    return;
  }
  // The HPM FreeRTOS port saves the task frame to its TCB before
  // switching to the interrupt stack. Keep hart and task registers separate.
  if (snapshot.kernel === 'freertos' && elf.symbols.some(s => s.name === 'xISRStackTop')) {
    const active = snapshot.tasks.find(t => t.state === 'Running');
    const isr = elf.symbols.find(s => s.name === 'xISRStack' && s.size > 0);
    const stack = elf.sections.find(s => s.name === '.stack');
    const low = isr?.value ?? stack?.addr;
    const size = isr?.size ?? stack?.size;
    if (active && regs.x2 !== undefined && low !== undefined && size && regs.x2 > low && regs.x2 <= low + size &&
        (active.stackBase < low || active.stackBase >= low + size)) {
      active.state = 'Interrupted';
      snapshot.activeTaskId = '';
    }
  }
  const headerSize = port.heapHeader ?? 0;
  const heap = elf.symbols.find((s) => s.name === 'ucHeap');
  const contexts: (FrameContext & { task: RtosTaskInfo })[] = [];
  const opt = snapshot.kernel === 'ucos-iii' ? ucosAbi(elf)?.opt : undefined;
  for (const task of snapshot.tasks) {
    const running = task.state === 'Running';
    const sp = running ? regs.x2 : task.sp;
    // Recover allocation bounds even if the sampled SP is corrupt.
    // heap_4 on the HPM RV32 port aligns BlockLink_t to 16 bytes.
    if (
      headerSize &&
      heap &&
      taskRam(client, task.stackBase - headerSize, headerSize) &&
      task.stackBase >= heap.value + headerSize &&
      task.stackBase < heap.value + heap.size &&
      elf.symbols.some((s) => s.name === 'pxEnd')
    ) {
      const header = await client.readMemory(task.stackBase - headerSize, 8);
      const size = readU32LE(header, 4);
      const allocated = (size & 0x7fffffff) - headerSize;
      if (
        size >>> 31 &&
        !(size & (headerSize - 1)) &&
        allocated > 0 &&
        task.stackBase + allocated <= heap.value + heap.size
      )
        task.stackSize = allocated;
    }
    if (sp === undefined) continue;
    const region = taskRam(client, sp, 4);
    if (!region) continue;
    if (sp < task.stackBase) continue;
    let stackBytes: Uint8Array | undefined;
    if (
      task.stackSize &&
      taskRam(client, task.stackBase, task.stackSize) &&
      task.stackSize <= 16384 &&
      (snapshot.kernel !== 'ucos-iii' || (opt !== undefined && ((await client.readMemory(task.tcbAddr + opt, 4))[0]! & 3) === 3))
    ) {
      const pattern =
        snapshot.kernel === 'ucos-iii'
          ? 0
          : snapshot.kernel === 'rt-thread'
            ? 35
            : snapshot.kernel === 'threadx'
              ? 239
              : 165;
      const stack = await client.readMemory(task.stackBase, task.stackSize);
      stackBytes = stack;
      let used = stack.findIndex((b) => b !== pattern);
      if (snapshot.kernel === 'ucos-iii' && used > 0) used -= used % 4;
      if (used > 0) {
        task.stackHighWater = task.stackSize - used;
        task.fillEstimate = { byte: pattern, untouchedPrefix: used };
      }
    }
    // Never use the rest of the RAM bank as a fallback for an out-of-stack SP.
    const end = task.stackSize ? Math.min(region.end, task.stackBase + task.stackSize) : region.end;
    if (sp >= end) continue;
    const length = Math.min(512, end - sp);
    const offset = sp - task.stackBase;
    const data = stackBytes && offset >= 0 && offset + length <= stackBytes.length
      ? stackBytes.subarray(offset, offset + length)
      : await client.readMemory(sp, length);
    const word = (offset: number) => readU32LE(data, offset);
    const txSync = port.synchronous && !word(0);
    const {size, pc:pcOff, ra:raOff, fp:fpOff} = txSync && port.synchronous ? port.synchronous : port;
    const skip = running ? 0 : size;
    const savedPc = running ? pc : word(pcOff);
    if (
      !running &&
      (data.length < skip ||
        savedPc === 0 ||
        savedPc & 1 ||
        !elf.sections.some((s) => s.flags & 4 && savedPc >= s.addr && savedPc < s.addr + s.size))
    )
      continue;
    task.pc = savedPc;
    task.sp = sp + skip;
    const context: Record<string, number> = running
      ? { ...regs, pc }
      : { pc: savedPc, x1: txSync ? 0 : word(raOff), x2: task.sp, x8: word(fpOff) };
    task.savedContext = { frameSp: sp, fp: context.x8, ra: running ? regs.x1 : word(raOff) };
    if (task.stackSize && task.sp >= task.stackBase && task.sp <= task.stackBase + task.stackSize)
      task.stackUsed = task.stackBase + task.stackSize - task.sp;
    contexts.push({ task, registers: context, sp: task.sp, bytes: data.subarray(skip) });
  }
  const stacks = await hardwareFrameBatch(elf, contexts);
  for (const [index, { task }] of contexts.entries()) {
    const running = task.state === 'Running';
    task.stackFrames = stacks[index] ?? [];
    task.stackFrames = task.stackFrames.filter(
      (f) =>
        !f.argsSummary?.startsWith('SP+') ||
        elf.symbols.some(
          (s) => s.type === 'FUNC' && s.size > 0 && f.address >= s.value && f.address < s.value + s.size,
        ),
    );
    task.stackFrames.forEach((f, i) => {
      f.level = i;
    });
    if (!running && task.stackFrames[0]) task.stackFrames[0].argsSummary = '保存的任务现场';
  }
  await readKernelObjects(client, elf, snapshot);
}

// Layouts for the same RV32 SDK configurations as the TCB readers.
async function readKernelObjects(client: HaltedTaskReader, elf: ParsedElfImage, rtos: RtosSnapshot) {
  const sym = (name: string) => elf.symbols.find((s) => s.name === name && s.value)?.value;
  const ptr = async (name: string) => {
    const a = sym(name);
    return a ? readU32LE(await client.readMemory(a, 4), 0) : 0;
  };
  const valid = (a: number, n: number) => !!taskRam(client, a, n);
  const task = (addr: number) => rtos.tasks.find((t) => t.tcbAddr === addr);
  const label = (addr: number) =>
    elf.symbols.find((s) => s.value === addr && s.name && s.type === 'FUNC')?.name ??
    '0x' + addr.toString(16);
  const waiters = async (first: number, nextOffset: number, link: number) => {
    const names: string[] = [];
    let t = task(first - link);
    while (t && names.length < 64 && !names.includes(t.name)) {
      names.push(t.name);
      t = task(readU32LE(await client.readMemory(t.tcbAddr + nextOffset, 4), 0) - link);
    }
    return names;
  };
  type Kind = RtosSnapshot['syncObjects'][number]['kind'];
  const add = (
    address: number,
    name: string,
    kind: Kind,
    count: number,
    maxCount: number,
    waitingTasks: string[],
    ownerTask?: string,
  ) => {
    rtos.syncObjects.push({
      id: String(address),
      address,
      name,
      kind,
      count,
      maxCount,
      ownerTask,
      waitingTasks,
    });
    for (const t of rtos.tasks) if (waitingTasks.includes(t.name)) t.blockReason = name;
  };
  if (rtos.kernel === 'threadx') {
    const defs: [string, Kind | 'Timer', number, number][] = [
      ['queue', 'Queue', 48, 40],
      ['mutex', 'Mutex', 32, 24],
      ['semaphore', 'Semaphore', 20, 12],
      ['event_flags', 'EventGroup', 24, 16],
      ['timer', 'Timer', 36, 0],
    ];
    for (const [key, kind, next, wait] of defs) {
      let a = await ptr('_tx_' + key + '_created_ptr');
      const seen = new Set<number>();
      while (valid(a, next + 4) && seen.size < 64 && !seen.has(a)) {
        seen.add(a);
        const buf = await client.readMemory(a, next + 4);
        const w = (i: number) => readU32LE(buf, i);
        const p = w(4);
        const name =
          valid(p, 32) ? readAsciiString(await client.readMemory(p, 32), 0, 32) : kind;
        if (kind === 'Timer') {
          rtos.timers.push({
            id: String(a),
            name,
            periodMs: w(12) * 10,
            remainingMs: w(8) * 10,
            autoReload: !!w(12),
            active: !!w(32),
            callbackName: label(w(16)),
          });
        } else {
          add(
            a,
            name,
            kind,
            w(kind === 'Queue' ? 16 : 8),
            kind === 'Queue' ? w(12) : 0,
            await waiters(w(wait), 112, 0),
            kind === 'Mutex' ? task(w(12))?.name : undefined,
          );
        }
        a = w(next);
      }
    }
  } else if (rtos.kernel === 'rt-thread') {
    const container = sym('_object_container');
    if (!container || !valid(container, 128)) return;
    const table = await client.readMemory(container, 128);
    const defs: [number, Kind | 'Timer', number][] = [
      [1, 'Semaphore', 40],
      [2, 'Mutex', 44],
      [3, 'EventGroup', 40],
      [4, 'Queue', 56],
      [5, 'Queue', 68],
      [7, 'Timer', 52],
    ];
    for (const [i, kind, size] of defs) {
      if (readU32LE(table, i * 16 + 12) !== size) continue;
      const end = container + i * 16 + 4;
      let link = readU32LE(table, i * 16 + 4);
      const seen = new Set<number>();
      while (link !== end && valid(link - 20, size) && seen.size < 64 && !seen.has(link)) {
        seen.add(link);
        const a = link - 20;
        const buf = await client.readMemory(a, size);
        const w = (offset: number) => readU32LE(buf, offset);
        const u = (offset: number) => buf[offset]! | (buf[offset + 1]! << 8);
        const name = readAsciiString(buf, 0, 16);
        if (kind === 'Timer') {
          const active = !!(buf[17]! & 1);
          rtos.timers.push({
            id: String(a),
            name,
            periodMs: w(44) * 10,
            remainingMs: active ? Math.max(0, (w(48) - rtos.tickCount) | 0) * 10 : 0,
            autoReload: !!(buf[17]! & 2),
            active,
            callbackName: label(w(36)),
          });
        } else {
          const count = i === 3 ? w(36) : i === 2 ? buf[39]! : i >= 4 ? u(i === 4 ? 42 : 44) : u(36);
          add(
            a,
            name,
            kind,
            count,
            i >= 4 ? u(i === 4 ? 40 : 42) : 0,
            await waiters(w(28), 28, 28),
            i === 2 ? task(w(40))?.name : undefined,
          );
        }
        link = w(20);
      }
    }
  } else if (rtos.kernel === 'ucos-iii') {
    let a = await ptr('OSTmrListPtr');
    const seen = new Set<number>();
    while (valid(a, 36) && seen.size < 64 && !seen.has(a)) {
      seen.add(a);
      const buf = await client.readMemory(a, 36);
      const w = (i: number) => readU32LE(buf, i);
      rtos.timers.push({
        id: String(a),
        name: elf.symbols.find((s) => s.value === a)?.name ?? '0x' + a.toString(16),
        periodMs: (w(28) || w(24)) * 100,
        remainingMs: w(20) * 100,
        autoReload: !!w(28),
        active: true,
        callbackName: label(w(4)),
      });
      a = w(12);
    }
  } else if (rtos.kernel === 'freertos') {
    const heap = elf.symbols.find((s) => s.name === 'ucHeap');
    if (!heap) return;
    for (const s of elf.symbols
      .filter((s) => s.type === 'OBJECT' && s.size === 4 && /^x(Semaphore|Queue|Mutex)/.test(s.name))
      .slice(0, 64)) {
      const a = await ptr(s.name);
      if (!valid(a, 80) || a < heap.value || a + 80 > heap.value + heap.size) continue;
      const buf = await client.readMemory(a, 80);
      const w = (i: number) => readU32LE(buf, i);
      if (!w(60) || w(56) > w(60)) continue;
      const kind = buf[76] === 0 ? 'Queue' : [1, 4].includes(buf[76]!) ? 'Mutex' : 'Semaphore';
      add(
        a,
        s.name,
        kind,
        w(56),
        w(60),
        await waiters(w(48), 24, 24),
        kind === 'Mutex' ? task(w(8))?.name : undefined,
      );
    }
  }
}
