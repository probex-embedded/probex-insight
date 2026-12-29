// SPDX-License-Identifier: BSD-3-Clause
import { type PeriodicSampleRecord, PROBEX_MAX_PAYLOAD_BYTES } from './frame';

// ============================================================================
// Arm CoreSight Tunnel (0x03 v1.1) Payloads & Decoders (§7)
// ============================================================================

export function buildArmProbeSwdPayload(clockHz: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, clockHz >>> 0, true);
  return buf;
}

export function parseArmProbeSwdResponse(payload: Uint8Array): { ack: number; dpidr: number } {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return { ack: dv.getUint8(0), dpidr: dv.getUint32(4, true) };
}

// DFP batch with one SwdTargetSelect operation. Firmware verifies TARGETID
// and DLPIDR and returns the selected identity above DPIDR in the u64 result.
export function buildSwdTargetSelect(clockHz: number, target: number) {
  if (!Number.isInteger(target) || target <= 0 || target >= 0xffff_ffff || !(target & 1))
    throw Error('Invalid SWD TARGETSEL');
  const body = new Uint8Array(18);
  const view = new DataView(body.buffer);
  view.setUint32(0, clockHz, true);
  body.set([3, 0, 1, 0, 7, 8], 4); // SWD, one operation, kind 7, eight bytes
  view.setUint32(10, target, true);
  body[14] = 1; // wake from dormant
  return body;
}

export function parseSwdTargetSelect(payload: Uint8Array, target: number) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload.length !== 20 || view.getUint16(0, true) !== 1 || view.getUint16(2, true) !== 0xffff ||
      payload[8] !== 1 || payload[9] !== 0 || view.getUint32(16, true) !== target)
    throw Error('SWD TARGETSEL not confirmed');
  return view.getUint32(12, true);
}

// Both reads belong to the same descriptor-resolved MEM-AP. Never
// truncate a component base to APSEL or infer a base from the core index.
export function buildArmApSnapshot(clock: number, transport: number, ap: number, diagnostics = false, base?: number, recovery = false) {
  if ((transport !== 3 && transport !== 4) || !Number.isInteger(ap) || ap < 0 || ap > 255)
    throw Error('Invalid MEM-AP selection');
  const body = new Uint8Array(base === undefined ? 28 : 44);
  const view = new DataView(body.buffer);
  view.setUint32(0, clock, true);
  body.set([transport, transport === 3 && diagnostics ? (recovery ? 0xc0 : 0x80) : 0, 2, 0], 4);
  if (base !== undefined) {
    if (!Number.isSafeInteger(base) || base < 0 || base >= 2 ** 52 || base % 4096)
      throw Error('Invalid APv2 component base');
    for (const [at, offset] of [[8, 0xdfc], [26, 0xd00]] as const) {
      body.set([8, 16, 1], at);
      view.setBigUint64(at + 6, BigInt(base + offset), true);
    }
    return body;
  }
  body.set([6, 8, 3, ap, 0xfc], 8);
  body.set([6, 8, 3, ap, 0], 18);
  return body;
}

export function parseArmApSnapshot(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length !== 32 || view.getUint16(0, true) !== 2 || view.getUint16(2, true) !== 0xffff ||
      view.getUint32(4, true) !== 0)
    throw Error('Incomplete MEM-AP snapshot');
  const word = (at: number) => {
    if (bytes[at] !== 1 || bytes[at+1] !== 0 || view.getUint32(at+8, true) !== 0)
      throw Error('Invalid MEM-AP receipt');
    return view.getUint32(at+4, true);
  };
  return [word(8), word(20)];
}

export function buildArmAttachJtagPayload(clockHz: number, bypassIrBits = 0, flags = 0): Uint8Array {
  if (!Number.isInteger(bypassIrBits) || bypassIrBits < 0 || bypassIrBits > 28)
    throw Error('Invalid JTAG bypass IR length');
  const buf = new Uint8Array(8);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, clockHz >>> 0, true);
  dv.setUint8(4, bypassIrBits);
  dv.setUint8(5, flags);
  return buf;
}

export function parseArmAttachJtagResponse(payload: Uint8Array): { idcode: number } {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload.length !== 4) throw Error('Invalid JTAG IDCODE response');
  const idcode = dv.getUint32(0, true);
  if (!(idcode & 1) || idcode === 0xffffffff) throw Error('Invalid JTAG IDCODE');
  return { idcode };
}

// Raw DAP DP SELECT write, shared by the SWD and active JTAG paths.
export function buildArmDpTransfer(clockHz: number, offset: 0 | 4 | 8, value?: number) {
  const payload = new Uint8Array(value === undefined ? 8 : 12);
  const view = new DataView(payload.buffer);
  view.setUint32(0, clockHz, true);
  payload[4] = offset | (value === undefined ? 2 : 0);
  if (value !== undefined) view.setUint32(8, value, true);
  return payload;
}

export function buildArmDpSelectPayload(clockHz: number, ap: number) {
  return buildArmDpTransfer(clockHz, 8, ap << 24);
}

export function checkArmDpWriteReceipt(payload: Uint8Array): void {
  if (payload.length !== 4 || payload[0] !== 1) {
    throw Error('Cortex-M DP SELECT not acknowledged');
  }
}

// Single-frame MEM-AP operations use a 12-byte header. The session layer
// splits long requests and preserves adjacent bytes on unaligned writes.
function armMemoryFrame(clockHz: number, addr: number, words: number, ap: number, data?: Uint8Array) {
  const header = 12;
  const maxWords = (PROBEX_MAX_PAYLOAD_BYTES - header) / 4;
  if (!Number.isInteger(words) || words < 1 || words > maxWords ||
      !Number.isInteger(addr) || addr < 0 || (addr & 3) || addr + words * 4 > 0x100000000)
    throw Error('Invalid ARM MEM-AP word range');
  if (!Number.isInteger(ap) || ap < 0 || ap > 255) throw Error('Invalid ARM AP selector');
  const buf = new Uint8Array(header + (data?.byteLength ?? 0));
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, clockHz, true);
  dv.setUint32(4, addr, true);
  dv.setUint16(8, words, true);
  dv.setUint8(10, ap);
  if (data) buf.set(data, header);
  return buf;
}

export function buildArmMemReadPayload(clockHz: number, addr: number, words: number, ap = 0): Uint8Array {
  return armMemoryFrame(clockHz, addr, words, ap);
}

export function buildArmMemWritePayload(clockHz: number, addr: number, data: Uint8Array, ap = 0): Uint8Array {
  return armMemoryFrame(clockHz, addr, data.byteLength / 4, ap, data);
}

export interface ArmCoreRegBatchItem {
  kind: 0 | 1; // 0 = READ, 1 = WRITE
  selector: number; // 0x00..0x12, 0x14, 0x18..0x1F, 0x21..0x24, 0x40..0x5F
  value?: number;
}

export function buildArmCoreRegBatchPayload(
  clockHz: number,
  items: ArmCoreRegBatchItem[],
  ap = 0
): Uint8Array {
  const count = items.length;
  if (!count || count > 32 || (count > 16 && items.some(item => item.kind !== 0))) throw Error('Cortex-M batches allow up to 32 reads or 16 mixed operations');
  const buf = new Uint8Array(6 + count * 6);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, clockHz >>> 0, true);
  dv.setUint8(4, ap);
  dv.setUint8(5, count);
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 6;
    dv.setUint8(off, items[i]!.kind);
    dv.setUint8(off + 1, items[i]!.selector & 0xff);
    dv.setUint32(off + 2, (items[i]!.value ?? 0) >>> 0, true);
  }
  return buf;
}

export function parseArmCoreRegBatchResponse(
  payload: Uint8Array
): Array<{ status: number; value: number }> {
  if (!payload.byteLength) throw Error('Empty Cortex-M register receipt');
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = dv.getUint8(0);
  if (!count || count > 32 || payload.length !== 1 + count * 5) throw Error('Invalid Cortex-M register receipt');
  const results: Array<{ status: number; value: number }> = [];
  for (let i = 0; i < count; i++) {
    const off = 1 + i * 5;
    results.push({
      status: dv.getUint8(off),
      value: dv.getUint32(off + 1, true),
    });
  }
  return results;
}

export interface ArmNativeDebugReceipt {
  action: number;
  primary: number;
  cleanup: number;
  flags: number;
  token: number;
  cpuid: number;
  stopId: number;
  dhcsr: number;
  dfsr: number;
  pc: number;
  detail: number;
}

export function buildArmNativeDebugPayload(params: {
  action: number; // 1=SNAPSHOT, 2=HALT, 3=RESUME, 4=STEP, 5=WAIT, 6=INVENTORY, 7=INSTALL, 8=REMOVE, 9=RESULT
  clockHz: number;
  ap?: number;
  option?: number;
  token?: number;
  argument?: number;
  extraArg?: number;
}): Uint8Array {
  const hasExtra = params.extraArg !== undefined;
  const buf = new Uint8Array(hasExtra ? 20 : 16);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, params.action);
  dv.setUint8(1, params.ap ?? 0);
  dv.setUint16(2, params.option ?? 0, true);
  dv.setUint32(4, params.clockHz >>> 0, true);
  dv.setUint32(8, (params.token ?? 0) >>> 0, true);
  dv.setUint32(12, (params.argument ?? 0) >>> 0, true);
  if (hasExtra) {
    dv.setUint32(16, (params.extraArg ?? 0) >>> 0, true);
  }
  return buf;
}

export class ArmDebugFailure extends Error {
  constructor(readonly receipt: ArmNativeDebugReceipt) {
    super(`Cortex-M debug failed (${receipt.primary}, cleanup ${receipt.cleanup})`);
  }
}

export function parseArmNativeDebugResponse(payload: Uint8Array, expectedAction?: number): ArmNativeDebugReceipt {
  if (payload.length !== 32 || (expectedAction !== undefined && payload[0] !== expectedAction))
    throw Error('Invalid Cortex-M debug receipt');
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const receipt = {
    action: dv.getUint8(0),
    primary: dv.getUint8(1),
    cleanup: dv.getUint8(2),
    flags: dv.getUint8(3),
    token: dv.getUint32(4, true),
    cpuid: dv.getUint32(8, true),
    stopId: dv.getUint32(12, true),
    dhcsr: dv.getUint32(16, true),
    dfsr: dv.getUint32(20, true),
    pc: dv.getUint32(24, true),
    detail: dv.getUint32(28, true),
  };
  if (receipt.primary || receipt.cleanup) throw new ArmDebugFailure(receipt);
  return receipt;
}

export interface ArmStrictDumpRegion {
  addr: number;
  bytes: number;
}

export function buildArmStrictDumpPayload(params: {
  clockHz: number;
  ap?: number;
  apv2Base?: number;
  samples: number; // 0 = continuous
  periodUs: number;
  samplesPerFrame: number;
  regions: ArmStrictDumpRegion[];
}): Uint8Array {
  const { regions, periodUs, samples, samplesPerFrame } = params;
  if (!Number.isInteger(periodUs) || periodUs < 1 || periodUs > 250000 ||
      ![samples, samplesPerFrame].every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff)) {
    throw Error('Invalid ARM sampling configuration');
  }
  validateArmRegions(regions);
  const base = params.apv2Base;
  if (base !== undefined && (regions.length !== 1 || !Number.isSafeInteger(base) ||
      base < 0 || base >= 2 ** 52 || base % 4096)) throw Error('Invalid ARM sampling APv2 window');
  const buf = new Uint8Array(13 + regions.length * 6 + (base === undefined ? 0 : 8));
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, params.clockHz >>> 0, true);
  if (base === undefined) dv.setUint8(4, params.ap ?? 0);
  else dv.setBigUint64(19, BigInt(base), true);
  dv.setUint16(5, params.samples & 0xffff, true);
  dv.setUint32(7, params.periodUs >>> 0, true);
  dv.setUint16(11, params.samplesPerFrame & 0xffff, true);
  for (let i = 0; i < regions.length; i++) {
    const off = 13 + i * 6;
    dv.setUint32(off, regions[i]!.addr >>> 0, true);
    dv.setUint16(off + 4, regions[i]!.bytes & 0xffff, true);
  }
  return buf;
}

export function validateArmRegions(regions: ArmStrictDumpRegion[]) {
  if (!regions.length || regions.length > 16) throw Error('Invalid ARM sampling configuration');
  // A firmware slot holds one or more records with an eight-byte timestamp.
  let stride = 8;
  for (const { addr, bytes } of regions) {
    stride += bytes;
    if (!Number.isInteger(addr) || !Number.isInteger(bytes) || addr < 0 || bytes <= 0 ||
        ((addr | bytes) & 3) || addr + bytes > 0x100000000 || stride > 4096) {
      throw Error('Invalid ARM sampling region');
    }
  }
  return stride - 8;
}

export interface DecodedArmStrictDumpFrame {
  timerHz: number;
  sampleBytes: number;
  firstIndex: number;
  count: number;
  deadlineOrigin: bigint;
  records: PeriodicSampleRecord[];
}

export function parseArmStrictDumpStream(payload: Uint8Array): DecodedArmStrictDumpFrame | null {
  if (payload.byteLength < 20) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const timerHz = dv.getUint32(0, true);
  const sampleBytes = dv.getUint16(4, true);
  const firstIndex = dv.getUint16(6, true);
  const count = dv.getUint16(8, true);
  const deadlineOrigin = dv.getBigUint64(12, true);
  const records: PeriodicSampleRecord[] = [];
  const stride = 8 + sampleBytes;
  if (!timerHz || !count || !sampleBytes || sampleBytes % 4 || count * stride > 4096 ||
      payload.byteLength !== 20 + count * stride) return null;
  for (let i = 0; i < count; i++) {
    const off = 20 + i * stride;
    const timestampTicks = dv.getBigUint64(off, true);
    // decodeProbeXFrame owns a fresh payload for each frame. Views keep
    // that payload alive without allocating a separate buffer per sample.
    const data = payload.subarray(off + 8, off + stride);
    records.push({ timestampTicks, data });
  }
  return { timerHz, sampleBytes, firstIndex, count, deadlineOrigin, records };
}

export function buildArmRttPayload(params: {
  ctrlAddr: number;
  clockHz: number;
  limit: number;
  ap?: number;
  apv2Base?: number;
  jtag?: boolean;
  channel?: number;
  isDown?: boolean;
  downData?: Uint8Array;
}): Uint8Array {
  const { ctrlAddr, channel = 0, limit } = params;
  const downLen = params.downData?.byteLength ?? 0;
  // Header plus at most 16 up and 16 down descriptors, each 24 bytes.
  if (!Number.isInteger(ctrlAddr) || ctrlAddr <= 0 || (ctrlAddr & 3) || ctrlAddr + 24 * 33 > 0x100000000 ||
      !Number.isInteger(channel) || channel < 0 || channel > 15) throw Error('Invalid ARM RTT channel or control block');
  if (!Number.isInteger(limit) || limit < 1 || limit > PROBEX_MAX_PAYLOAD_BYTES - 12 ||
      downLen !== (params.isDown ? limit : 0)) throw Error('Invalid ARM RTT transfer length');
  // APv2 uses bit 6 (SWD) or bit 5 (JTAG) and an LE64 base after the original header.
  // Old probes reject this bit instead of interpreting AP 0 as an APSEL.
  const base = params.apv2Base;
  const header = base === undefined ? 12 : 20;
  if (base !== undefined && (!Number.isSafeInteger(base) || base < 0 || base >= 2 ** 52 || base % 4096))
    throw Error('Invalid ARM RTT APv2 base');
  if (header + downLen > PROBEX_MAX_PAYLOAD_BYTES) throw Error('ARM RTT payload too large');
  const buf = new Uint8Array(header + downLen);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, params.ctrlAddr >>> 0, true);
  dv.setUint32(4, params.clockHz >>> 0, true);
  dv.setUint16(8, params.limit & 0xffff, true);
  if (base === undefined) dv.setUint8(10, params.ap ?? 0);
  else dv.setBigUint64(12, BigInt(base), true);
  const flags = ((params.isDown ? 0x80 : 0x00) | ((params.channel ?? 0) & 0x0f)) & 0xff;
  dv.setUint8(11, base === undefined ? flags : flags | (params.jtag ? 0x20 : 0x40));
  if (downLen > 0 && params.downData) {
    buf.set(params.downData, header);
  }
  return buf;
}

export function parseArmRttResponse(payload: Uint8Array): {
  confirmed: number;
  peerOff: number;
  nextOff: number;
  data: Uint8Array;
} {
  if (payload.length < 12) throw Error('Invalid ARM RTT receipt');
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    confirmed: dv.getUint16(0, true),
    peerOff: dv.getUint32(4, true),
    nextOff: dv.getUint32(8, true),
    data: payload.slice(12),
  };
}
