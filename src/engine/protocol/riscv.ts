// SPDX-License-Identifier: BSD-3-Clause
import { ProbeXStatus, statusName, PeriodicSampleRecord } from './frame';

// ============================================================================
// RISC-V Debug Tunnel (0x01 v1.31) Payloads & Decoders (§6)
// ============================================================================

export interface RiscvInterfaceInfo {
  major: number;
  minor: number;
  transport: number;
  generation: number;
  caps0: number;
  caps1: number;
  caps2?: number;
  idcode: number;
  dtmcs: number;
  dmi?: { addressBits: number; idle: number; extraIdle: number };
  busyCount: number;
}

export function parseRiscvInterfaceInfoResponse(payload: Uint8Array): RiscvInterfaceInfo {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    major: dv.getUint8(0),
    minor: dv.getUint8(1),
    transport: dv.getUint8(2),
    generation: dv.getUint32(3, true),
    caps0: dv.getUint32(7, true),
    caps1: payload.length >= 37 ? dv.getUint32(25, true) : 0,
    caps2: payload.length >= 37 ? dv.getUint32(29, true) : 0,
    idcode: dv.getUint32(11, true),
    dtmcs: dv.getUint32(15, true),
    dmi: payload.length >= 24
      ? { addressBits: payload[20]!, idle: payload[21]!, extraIdle: payload[23]! } : undefined,
    busyCount: payload.byteLength >= 41 ? dv.getUint32(37, true) : 0,
  };
}

export interface RvStop {
  halted: boolean;
  pc?: number;
  cause?: number;
  ra?: number;
}

// ProbeX §6.3, RV32 register width, no trigger-slot scan.
export function parseRvWait(payload: Uint8Array, hart: number): RvStop {
  const v = new DataView(payload.buffer, payload.byteOffset, payload.length);
  if (payload.length !== 30 || v.getUint32(4, true) !== hart || payload[0]! > 2 ||
      !v.getUint16(2, true) || v.getUint16(2, true) > 64) throw Error('Invalid WAIT_HART_STOP');
  if (payload[0] === 2 || (payload[12]! & 12)) throw Error('Hart unavailable');
  if (payload[0] !== 1) return { halted: false };
  if (!(payload[1]! & 1) || !(payload[12]! & 1) || payload[13]! > 7) throw Error('Invalid halt evidence');
  return { halted: true, pc: v.getUint32(22, true), cause: payload[13] };
}

// Depth zero: read registers only. No frame guessing or indirect RAM access.
export function parseRvStopSnapshot(payload: Uint8Array, hart: number, wait: boolean): RvStop {
  if (wait) {
    const v = new DataView(payload.buffer, payload.byteOffset, payload.length);
    if (payload.length < 11 || v.getUint32(0, true) !== hart || payload[9] !== 1 || payload[10])
      throw Error('Invalid WAIT_STOP_SNAPSHOT or failed capture');
    if (payload.length === 11) return { halted: false };
    if (!(payload[8]! & 1)) throw Error('Snapshot without halt');
    payload = payload.subarray(11);
  }
  const v = new DataView(payload.buffer, payload.byteOffset, payload.length);
  if (payload.length !== 34 || payload[1] || payload[0] !== ((v.getUint32(26, true) >>> 6) & 7))
    throw Error('Invalid RV32 stop snapshot');
  return { halted: true, pc: v.getUint32(2, true), ra: v.getUint32(10, true), cause: payload[0] };
}

export function buildRvReadv(spans: { address: number; length: number }[]): Uint8Array {
  if (!spans.length || spans.length > 32) throw Error('Invalid DM_READV count');
  const body = new Uint8Array(5 + 5 * spans.length);
  const v = new DataView(body.buffer);
  body[0] = spans.length;
  let total = 0;
  spans.forEach(({address, length}, i) => {
    total += length;
    if (!Number.isInteger(address) || !Number.isInteger(length) || address < 0 ||
        address + length > 0x100000000 || ((address | length) & 3) ||
        length < 4 || length > 256 || total > 1024) throw Error('Invalid DM_READV span');
    v.setUint32(5 + 5 * i, address, true);
    body[9 + 5 * i] = length / 4;
  });
  return body;
}

// DM_WALK permits at most four bounded 64 KiB windows. CPU addresses,
// including the first root's TCB pointer, are never translated to SBA.
type TaskRange = { start: number; end: number };
function taskRangeCount({start, end}: TaskRange) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 0x100000000 ||
      (start | end) & 3 || end <= start || end - start > 4 * 65536) throw Error('Invalid task region');
  return Math.ceil((end - start) / 65536);
}

// One 32-bit load per path. Firmware supports up to 64 paths.
function validTaskSize(size: number) {
  return Number.isInteger(size) && size >= 4 && size <= 256 && !(size & 3);
}

export function buildTaskWalk(roots: number[], size: number, region: TaskRange) {
  if (!roots.length || roots.length > 3 || !validTaskSize(size) ||
      roots.some(a => a < region.start || a > region.end - 4)) throw Error('Invalid task walk');
  const header = buildRvReadv(roots.map(address => ({ address, length: 4 })));
  const ranges = taskRangeCount(region);
  const paths = 4 + 8 * ranges;
  const body = new Uint8Array(header.length + paths + 20 * (size / 4));
  body.set(header);
  const v = new DataView(body.buffer, header.length);
  v.setUint16(0, size, true);
  v.setUint8(2, ranges);
  v.setUint8(3, size / 4);
  for (let i = 0; i < ranges; i++) {
    v.setUint32(4 + i * 8, region.start + i * 65536, true);
    v.setUint32(8 + i * 8, Math.min(65536, region.end - region.start - i * 65536), true);
  }
  for (let offset = 0; offset < size; offset += 4) {
    const at = paths + offset * 5;
    v.setUint8(at + 2, 1);
    v.setUint8(at + 3, 4);
    v.setUint32(at + 8, offset, true);
  }
  return body;
}

export function parseTaskWalk(payload: Uint8Array, count: number, size: number, region: TaskRange) {
  const v = new DataView(payload.buffer, payload.byteOffset, payload.length);
  if (!Number.isInteger(count) || count < 1 || count > 3 || !validTaskSize(size)) throw Error('Invalid task walk');
  taskRangeCount(region);
  const offset = 4 * count;
  if (payload.length <= offset) throw Error('Short DM_WALK');
  const roots = Array.from({ length: count }, (_, i) => v.getUint32(4 * i, true));
  const addr = roots[0]!;
  // A TCB may live in a different bank. Firmware skips unauthorized paths.
  // The RTOS reader must validate the entire TCB in the selected map before fallback.
  if ((!addr || addr < region.start || addr >= region.end) && !(addr & 3) &&
      payload.length === offset + 1 && !payload[offset]) return { roots, task: undefined };
  if ((addr & 3) || addr < region.start || addr + size > region.end)
    throw Error('Invalid task pointer');
  // A path must stay in the same 64 KiB range as the root pointer. If a
  // task straddles the boundary, fetch only its missing suffix separately.
  const range = Math.floor((addr - region.start) / 65536);
  const length = Math.min(size, region.start + 65536 + range * 65536 - addr);
  if (payload.length !== offset + 7 + length || payload[offset] !== 1 ||
      payload[offset + 1] !== range || v.getUint32(offset + 2, true) !== addr ||
      payload[offset + 6]! * 4 !== length) throw Error('Invalid DM_WALK record');
  return { roots, task: payload.subarray(offset + 7) };
}

export interface RiscvHartStatus {
  hartIndex: number;
  dmstatus: number;
  flags: number;
  halted: boolean;
  running: boolean;
}

export function parseRiscvHartStatusResponse(payload: Uint8Array): RiscvHartStatus {
  if (payload.byteLength !== 9) throw new Error('Invalid ProbeX hart status');
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const hartIndex = dv.getUint32(0, true);
  const dmstatus = dv.getUint32(4, true);
  const flags = dv.getUint8(8);
  return {
    hartIndex,
    dmstatus,
    flags,
    halted: (flags & 0x01) !== 0,
    running: (flags & 0x02) !== 0,
  };
}

export function buildRiscvReadMemoryPayload(addr: number, count: number, width: 1 | 2 | 4 | 8 = 4): Uint8Array {
  const buf = new Uint8Array(11);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, width);
  dv.setUint16(1, count & 0xffff, true);
  dv.setBigUint64(3, BigInt(addr >>> 0), true);
  return buf;
}

export function buildRiscvWriteMemoryPayload(
  addr: number,
  data: Uint8Array,
  width: 1 | 2 | 4 | 8 = 4
): Uint8Array {
  if (data.length % width !== 0) throw new Error('Unaligned ProbeX memory payload');
  const count = data.length / width;
  // Note §6.3: 12B head (width:u8, count:u16, addr:u64, pad:u8) -> data starts at frame offset +20
  const buf = new Uint8Array(12 + data.length);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, width);
  dv.setUint16(1, count & 0xffff, true);
  dv.setBigUint64(3, BigInt(addr >>> 0), true);
  dv.setUint8(11, 0);
  buf.set(data, 12);
  return buf;
}

// Exact SBA reports progress even if a later item or cleanup failed.
// A partial register access must never be replayed via another memory path.
export function parseRvExact(payload: Uint8Array, count: number, write: boolean): Uint8Array {
  if (payload.length < 6) throw Error('Missing Exact SBA receipt');
  const done = payload[2]! | (payload[3]! << 8);
  if (payload[0] || payload[5] || done !== count || payload.length !== 6 + (write ? 0 : 4 * count))
    throw Error(`Exact SBA ${done}/${count} · stage ${payload[4]} · status ${payload[0]}/${payload[5]}`);
  return payload.subarray(6);
}

export function buildRiscvReadRegBatchPayload(regnos: number[], width: 4 | 8 = 4): Uint8Array {
  const buf = new Uint8Array(2 + regnos.length * 3);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, regnos.length, true);
  for (let i = 0; i < regnos.length; i++) {
    const off = 2 + i * 3;
    dv.setUint8(off, width);
    dv.setUint16(off + 1, regnos[i]! & 0xffff, true);
  }
  return buf;
}

export function parseRiscvReadRegBatchResponse(
  payload: Uint8Array,
  count: number,
  width: 4 | 8 = 4
): number[] {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload.length !== 2 + count * (2 + width) || dv.getUint16(0, true) !== count) {
    throw new Error('Invalid ProbeX register batch length/count');
  }
  const vals: number[] = [];
  for (let i = 0; i < count; i++) {
    const off = 4 + i * (2 + width);
    if (payload[off - 2] !== ProbeXStatus.OK || payload[off - 1] !== width) {
      throw new Error(`ProbeX register #${i}: ${statusName(payload[off - 2]!)}, width=${payload[off - 1]}`);
    }
    vals.push(width === 4 ? dv.getUint32(off, true) : Number(dv.getBigUint64(off, true) & 0xffffffffn));
  }
  return vals;
}

export function buildRv32WriteRegBatch(items: [number, number][]): Uint8Array {
  const buf = new Uint8Array(2 + items.length * 7);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, items.length, true);
  items.forEach(([regno, value], i) => {
    const off = 2 + i * 7;
    dv.setUint8(off, 4);
    dv.setUint16(off + 1, regno, true);
    dv.setUint32(off + 3, value, true);
  });
  return buf;
}

export interface RiscvCsrBatchItem {
  kind: 0 | 1; // 0 = READ, 1 = WRITE
  csr: number;
  value?: bigint;
}

export function buildRiscvCsrBatchPayload(items: RiscvCsrBatchItem[]): Uint8Array {
  const count = Math.min(16, items.length);
  const buf = new Uint8Array(1 + count * 11);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, count);
  for (let i = 0; i < count; i++) {
    const off = 1 + i * 11;
    dv.setUint8(off, items[i]!.kind);
    dv.setUint16(off + 1, items[i]!.csr & 0xfff, true);
    dv.setBigUint64(off + 3, items[i]!.value ?? 0n, true);
  }
  return buf;
}

export function parseRiscvCsrBatchResponse(payload: Uint8Array, expectedCount?: number): {
  xlenBytes: number;
  items: Array<{ status: number; value: number }>;
} {
  if (payload.length < 2 || ![4, 8].includes(payload[0]!) || !payload[1] ||
      payload.length !== 2 + payload[1] * 9 || (expectedCount !== undefined && payload[1] !== expectedCount)) {
    throw new Error('Invalid ProbeX CSR batch');
  }
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const xlenBytes = dv.getUint8(0);
  const count = dv.getUint8(1);
  const items: Array<{ status: number; value: number }> = [];
  for (let i = 0; i < count; i++) {
    const off = 2 + i * 9;
    const status = dv.getUint8(off);
    if (status !== ProbeXStatus.OK) throw new Error(`ProbeX CSR #${i}: ${statusName(status)}`);
    const val = Number(dv.getBigUint64(off + 1, true) & 0xffffffffn);
    items.push({ status, value: val >>> 0 });
  }
  return { xlenBytes, items };
}

export interface RiscvPeriodicRegion {
  addr: number;
  len: number;
  accessSize?: 1 | 2 | 4 | 8;
}

export function buildRiscvPeriodicDumpPayload(params: {
  periodUs: number;
  sampleCount: number; // 0 = continuous
  samplesPerFrame: number;
  regions: RiscvPeriodicRegion[];
  flags?: number;
}): Uint8Array {
  const { regions } = params;
  if (!regions.length || regions.length > 16 || params.flags) throw Error('Invalid periodic region request');
  const buf = new Uint8Array(15 + regions.length * 16);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, regions.length);
  dv.setUint32(3, params.periodUs, true);
  dv.setUint32(7, params.sampleCount, true);
  dv.setUint16(11, params.samplesPerFrame, true);
  for (let i = 0; i < regions.length; i++) {
    const off = 15 + i * 16;
    dv.setBigUint64(off, BigInt(regions[i]!.addr >>> 0), true);
    dv.setUint32(off + 8, regions[i]!.len >>> 0, true);
    dv.setUint8(off + 12, regions[i]!.accessSize ?? 4);
  }
  return buf;
}

export interface DecodedRiscvPeriodicDumpFrame {
  seq: number;
  nextSample: number;
  timerHz: number;
  regionCount: number;
  count: number;
  frameFlags: number;
  sampleBytes: number;
  records: PeriodicSampleRecord[];
}

export function parseRiscvPeriodicDumpStream(payload: Uint8Array): DecodedRiscvPeriodicDumpFrame | null {
  if (payload.byteLength < 20) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const seq = dv.getUint16(0, true);
  const nextSample = dv.getUint32(2, true);
  const timerHz = dv.getUint32(6, true);
  const regionCount = dv.getUint16(10, true);
  const count = dv.getUint16(12, true);
  const frameFlags = dv.getUint16(14, true);
  const sampleBytes = dv.getUint32(16, true);
  const records: PeriodicSampleRecord[] = [];
  const stride = 8 + sampleBytes;
  if (!timerHz || !sampleBytes || 20 + count * stride !== payload.byteLength) return null;
  for (let i = 0; i < count; i++) {
    const off = 20 + i * stride;
    if (off + stride > payload.byteLength) break;
    const timestampTicks = dv.getBigUint64(off, true);
    // decodeProbeXFrame already owns this payload. Share it between all
    // records in the frame instead of copying hundreds of tiny buffers.
    const data = payload.subarray(off + 8, off + stride);
    records.push({ timestampTicks, data });
  }
  return { seq, nextSample, timerHz, regionCount, count, frameFlags, sampleBytes, records };
}

export function buildRiscvRttSbaPayload(params: {
  channel: number;
  limit: number;
  cpuBuf: number;
  ctrlSba: number;
  bufSba: number;
  cap: number;
  downData?: Uint8Array;
}): Uint8Array {
  const extra = params.downData?.byteLength ?? 0;
  const buf = new Uint8Array(27 + extra);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, params.channel & 0xff);
  dv.setUint16(1, params.limit & 0xffff, true);
  dv.setUint32(3, params.cpuBuf >>> 0, true);
  dv.setBigUint64(7, BigInt(params.ctrlSba >>> 0), true);
  dv.setBigUint64(15, BigInt(params.bufSba >>> 0), true);
  dv.setUint32(23, params.cap >>> 0, true);
  if (extra > 0 && params.downData) {
    buf.set(params.downData, 27);
  }
  return buf;
}

export function parseRiscvRttSbaResponse(payload: Uint8Array): {
  confirmed: number;
  peerOffset: number;
  nextHostOffset: number;
  data: Uint8Array;
} {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    confirmed: dv.getUint16(0, true),
    peerOffset: dv.getUint32(2, true),
    nextHostOffset: dv.getUint32(6, true),
    data: payload.slice(10),
  };
}

export function buildRiscvNativePayload(action: number, id: number, hart: number, args: Uint8Array = new Uint8Array()): Uint8Array {
  const buf = new Uint8Array(9 + args.length);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, action);
  dv.setUint32(1, id >>> 0, true);
  dv.setUint32(5, hart >>> 0, true);
  buf.set(args, 9);
  return buf;
}

// RV32_NATIVE action 1, one machine-mode trigger. The watchpoint size is
// the watched address range, not a filter on the CPU instruction's access size.
export function rv32TriggerArgs(address: number, kind: 1 | 2 | 3 | 4 = 4, size: 0 | 1 | 2 | 4 = 0): Uint8Array {
  if (!Number.isInteger(address) || address < 0 || address > 0xffffffff) throw new Error('Invalid RV32 address');
  if (kind === 4 && (address & 1)) throw new Error('RV32 breakpoint address must be halfword aligned');
  const args = new Uint8Array(14);
  args.set([kind, 1, 0, 1]);
  if (size > 1) {
    if (address % size !== 0) throw new Error('RV32 watchpoint range must be naturally aligned');
    args[8] = 1; // NAPOT
    address |= size / 2 - 1;
  }
  new DataView(args.buffer).setUint32(10, address, true);
  return args;
}

export function rv32RemovalArgs(receipt: Uint8Array): Uint8Array {
  if (receipt.length !== 36 || receipt[3] !== 1 || receipt[5] !== 0) {
    throw new Error('Invalid RV32 trigger receipt');
  }
  // Action 2 conditionally restores the slot using the before/after tdata fingerprints.
  const args = new Uint8Array(26);
  args.set([receipt[4]!, 1]);
  args.set(receipt.subarray(12), 2);
  return args;
}

// STEP_PAST checks the current PC and the installed tdata1..3 fingerprint.
export function rv32StepPastArgs(pc: number, remove: Uint8Array): Uint8Array {
  const args = new Uint8Array(17);
  args[0] = remove[0]!;
  new DataView(args.buffer).setUint32(1, pc, true);
  args.set(remove.subarray(14), 5);
  return args;
}

export function parseRv32StepPast(payload: Uint8Array, slot: number): number {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload.length !== 20 || payload[0] || payload[1] || (payload[2]! & 0x2f) !== 1 ||
      payload[3] !== 2 || payload[4] !== slot || payload[5] !== 1 || payload[6] || payload[7] ||
      ((view.getUint32(16, true) >>> 6) & 7) !== 4) {
    throw new Error('RV32 STEP_PAST did not confirm a clean single step');
  }
  return view.getUint32(12, true);
}
