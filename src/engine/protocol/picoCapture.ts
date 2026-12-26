// SPDX-License-Identifier: BSD-3-Clause
import { crc32Bytes } from '../crc32';
import type { ProbeXPeriodicSampleBatch } from '../probeTypes';
import { validateArmRegions, type ArmStrictDumpRegion } from './arm';
import { ProbeXArmOp, PROBEX_MAX_PAYLOAD_BYTES } from './frame';
import { PicoBlock } from './picoBlock';

const mask = 0xffffff;
const batch = 256;
type Pico = 'pico1' | 'pico2';
type Span = { addr?: number; bytes: number };

// A fractional period is only legal on the single-word kHz grid.
export const picoGridPeriods = [4, 1000 / 300] as const;

function bankLayout(regions: readonly Span[]) {
  const base = regions[0]?.addr;
  if (base === undefined) return;
  const lanes: number[] = [];
  let selection = 0;
  for (const {addr, bytes} of regions) {
    if (addr === undefined) return;
    for (let i = 0; i < bytes; i += 4) {
      const lane = ((addr + i) >>> 2) & 3;
      if (((addr + i) >>> 4) !== (base >>> 4) || (selection & (1 << lane))) return;
      lanes.push(lane);
      selection |= 1 << lane;
    }
  }
  const order = lanes.map((_, i) => i).sort((a, b) => lanes[a]! - lanes[b]!);
  return { selection, order };
}

// Rate selection and command construction must agree on the layout, clock,
// negotiated packet size and the firmware's whole-block constraint.
function plan(model: Pico, hz: number, regions: readonly Span[], us: number, limit: number, legacy = false) {
  const words = regions.reduce((n, r) => n + r.bytes / 4, 0);
  if (!Number.isInteger(words) || words < 1 || words > 16 || !(us > 0 && us <= 250000)) return;
  const mhz = model === 'pico1' ? 125 : 150;
  const interval = Math.round(mhz * us);
  const block = Math.floor(batch / words);
  const whole = Number.isInteger(us);
  if (!legacy && hz === mhz * 200_000) {
    const khz = Math.round(1000 / us);
    const adaptive = words === 1 && khz >= 200 && khz <= 300 && us === 1000 / khz;
    const grid = whole && us >= (words === 4 ? 7 : 5) && us <= 10;
    if (words <= 4 && (grid || adaptive) && limit >= 1031 + 1030 * words) {
      const bank = bankLayout(regions);
      if (bank) {
        const encoding = words > 1 ? 3 : adaptive ? 4 : 5;
        const code = adaptive ? (khz === 300 ? 1 : khz - 100) : us;
        return { encoding, code, bank, interval, block: batch };
      }
    }
    if (whole && words > 1 && interval >= words * 400 && interval <= 0xffff &&
        limit >= 8 + block * (4 + 4 * words) &&
        (4 + words * 4 + 16 / block) * 1000 <= us * 19 * 64)
      return { encoding: 7, block, interval };
  }
  // 0x07 has a 64-bit timestamp per sample. Never round a grid request
  // down to an integer period or exceed USB FS on a legacy retry.
  if (whole && limit >= 16 + words * 4 && (8 + words * 4) * 1000 <= us * 19 * 64)
    return { encoding: 0, block, interval };
}

export function picoPeriodFits(model: Pico, hz: number, regions: readonly Span[], us: number, limit: number) {
  return !!plan(model, hz, regions, us, limit);
}

export class PicoCapture {
  readonly opcode: ProbeXArmOp;
  readonly payload: Uint8Array;
  private readonly bytes: number;
  private readonly count: number;
  private readonly interval: number;
  private readonly timerHz: number;
  private readonly block: number;
  private readonly grid?: PicoBlock;
  private readonly order: number[] = [];
  private next = 0;
  private dropped = 0;
  private tick = 0;
  private elapsed = 0;
  private burst = 0;
  private readonly start = performance.now();
  private lastMs = -Infinity;

  constructor(private readonly model: Pico, private readonly hz: number, private readonly ap: number,
    private readonly regions: ArmStrictDumpRegion[], private readonly us: number,
    private readonly limit = PROBEX_MAX_PAYLOAD_BYTES, legacy = false) {
    this.limit = Math.min(limit, PROBEX_MAX_PAYLOAD_BYTES);
    this.bytes = validateArmRegions(regions);
    const mode = plan(model, hz, regions, us, this.limit, legacy);
    if (!mode) throw Error('Invalid Pico sampling configuration or payload limit');
    this.timerHz = model === 'pico1' ? 125e6 : 150e6;
    this.interval = mode.interval;
    this.block = mode.block;
    const periodic = !mode.encoding;
    this.opcode = periodic ? ProbeXArmOp.PERIODIC_DUMP : ProbeXArmOp.SAMPLE_STREAM;
    this.payload = new Uint8Array(periodic ? 11 + regions.length * 6 : mode.bank ? 16 : 12 + regions.length * 6);
    const view = new DataView(this.payload.buffer);
    view.setUint32(0, hz, true);
    view.setUint8(4, ap);
    view.setUint32(5, regions[0]!.addr, true);
    if (periodic) {
      this.count = Math.min(Math.floor((this.limit - 8) / (8 + this.bytes)), Math.max(1, Math.floor(100000 / us)));
      view.setUint16(9, regions[0]!.bytes, true);
      view.setUint16(11, this.count, true);
      view.setUint32(13, us, true);
    } else {
      this.count = this.block * Math.max(1, Math.floor(500000 / (us * this.block)));
      view.setUint32(9, this.count, true);
      if (mode.bank) {
        this.grid = new PicoBlock();
        this.order = mode.bank.order;
        view.setUint32(5, regions[0]!.addr & ~15, true);
        this.payload.set([mode.encoding, mode.bank.selection, mode.code], 13);
        return;
      }
      view.setUint8(13, 7);
      view.setUint16(14, this.interval, true);
      view.setUint16(16, regions[0]!.bytes, true);
    }
    let offset = periodic ? 17 : 18;
    for (const { addr, bytes } of regions.slice(1)) {
      view.setUint32(offset, addr, true);
      view.setUint16(offset + 4, bytes, true);
      offset += 6;
    }
  }

  fallback() {
    if (!this.next && !this.burst && this.opcode === ProbeXArmOp.SAMPLE_STREAM &&
        plan(this.model, this.hz, this.regions, this.us, this.limit, true))
      return new PicoCapture(this.model, this.hz, this.ap, this.regions, this.us, this.limit, true);
  }

  decode(payload: Uint8Array, final: boolean): ProbeXPeriodicSampleBatch | undefined {
    const v = new DataView(payload.buffer, payload.byteOffset, payload.length);
    const u32 = (off: number) => v.getUint32(off, true);
    const records: ProbeXPeriodicSampleBatch['records'] = [];
    const sampleBytes = this.bytes;
    if (this.opcode === ProbeXArmOp.PERIODIC_DUMP) {
      const timerHz = u32(0);
      if (!final || !timerHz || v.getUint16(4, true) !== sampleBytes || v.getUint16(6, true) !== this.count ||
          payload.length !== 8 + this.count * (8 + sampleBytes)) throw Error('Invalid Pico periodic reply');
      const shift = Math.max(0, this.lastMs + this.us / 1000 - Number(v.getBigUint64(8, true)) * 1000 / timerHz);
      for (let off = 8; off < payload.length; off += 8 + sampleBytes) {
        const ticks = v.getBigUint64(off, true);
        this.lastMs = shift + Number(ticks) * 1000 / timerHz;
        records.push({ timestampMs: this.lastMs, ticks, data: payload.subarray(off + 8, off + 8 + sampleBytes) });
      }
      return { arch: 'ARM_CORTEX_M', timerHz, sampleBytes, records, burst: this.burst++, first: 0 };
    }
    if (final) {
      if (payload.length !== 28 || u32(0) !== this.count || u32(24) !== this.interval ||
          (!this.grid && u32(16) !== sampleBytes / 4) || u32(4) !== this.dropped + this.count - this.next)
        throw Error('Incomplete Pico capture');
      if (u32(4) || u32(8)) throw Error(`Pico capture: ${u32(4)} dropped, ${u32(8)} missed`);
      this.next = 0;
      this.burst++;
      return;
    }
    const first = u32(0);
    if (first < this.next || first >= this.count || first % this.block) throw Error('Missing Pico sampling block');
    let rows: Uint8Array;
    let ticks: Uint32Array;
    if (this.grid) {
      rows = this.grid.decode(payload, this.interval, this.order, this.payload[14]!, this.payload[15]!);
      ticks = this.grid.ticks;
    } else {
      const data = 4 + this.block * 4;
      if (payload.length !== data + sampleBytes * this.block + 4 ||
          crc32Bytes(payload.subarray(0, -4)) !== u32(payload.length - 4)) throw Error('Pico region CRC mismatch');
      ticks = new Uint32Array(this.block);
      for (let i = 0; i < this.block; i++) {
        ticks[i] = u32(4 + 4 * i);
        if (ticks[i]! > mask) throw Error('Invalid Pico tick');
      }
      rows = payload.subarray(data, -4);
    }
    const skipped = first - this.next;
    this.dropped += skipped;
    if (!this.next) {
      this.elapsed = Math.max(this.elapsed + this.interval,
        (performance.now() - this.start) * this.timerHz / 1000 - (this.block - 1) * this.interval);
      this.tick = ticks[0]!;
    }
    for (let i = 0; i < this.block; i++) {
      const tick = ticks[i]!;
      this.elapsed += (tick - this.tick) & mask;
      this.tick = tick;
      records.push({ timestampMs: this.elapsed * 1000 / this.timerHz, ticks: tick,
        data: rows.subarray(i * sampleBytes, (i + 1) * sampleBytes) });
    }
    this.next = first + this.block;
    return { arch: 'ARM_CORTEX_M', timerHz: this.timerHz, sampleBytes, records,
      first, burst: this.burst, gap: !!skipped };
  }
}
