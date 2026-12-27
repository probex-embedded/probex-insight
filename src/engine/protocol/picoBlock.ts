// SPDX-License-Identifier: BSD-3-Clause
import { crc32Bytes } from '../crc32';

const mask = 0xffffff;
const widths = [0, 1, 2, 4];

// Decode a complete lane without converting words to floating point. The
// predictor arithmetic is modulo 2^32, including its full-word escapes.
function unpack(input: DataView, output: Uint32Array) {
  const n = input.byteLength;
  const mode = n === 4 ? 3 : n >= 69 ? input.getUint8(4) : -1;
  if (mode < 0 || mode > 3 || (mode === 3 && n !== 4) || n > 1024) throw Error('Invalid Pico predictor');
  let value = input.getUint32(0, true);
  const step = mode === 2 ? input.getUint32(5, true) : 0;
  let pos = mode === 2 ? 137 : mode === 3 ? 4 : 69;
  output[0] = value;
  for (let i = 1; i < 256; i++) {
    if (mode === 2) {
      const code = (input.getUint8(9 + (i >> 1)) >> (4 * (i & 1))) & 15;
      if (code === 15) {
        value = input.getUint32(pos, true);
        pos += 4;
      } else value = (value + step + code - 7) >>> 0;
    } else if (mode !== 3) {
      const tag = (input.getUint8(5 + (i >> 2)) >> (2 * (i & 3))) & 3;
      const v = tag === 0 ? 0 : tag === 1 ? input.getUint8(pos)
        : tag === 2 ? input.getUint16(pos, true) : input.getUint32(pos, true);
      pos += widths[tag]!;
      value = mode === 1 ? value ^ v : (value + ((v >>> 1) ^ -(v & 1))) >>> 0;
    }
    output[i] = value;
  }
  if (pos !== n) throw Error('Invalid Pico predictor length');
}

// A bank has one time axis. The hardware sends selected lanes in physical
// order, while the consumer expects the original merged region order.
export class PicoBlock {
  readonly ticks = new Uint32Array(256);
  private readonly values = new Uint32Array(256);
  private readonly raw = new Uint8Array(4 + 256 * 8);
  private readonly crcInput = new DataView(this.raw.buffer);

  decode(bytes: Uint8Array, interval: number, order: readonly number[], selection: number, period: number) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u32 = (off: number) => v.getUint32(off, true);
    const bank = order.length > 1;
    let pos = 11;
    let tick = u32(4);
    const kind = v.getUint8(10);
    if (bank) {
      if (v.getUint8(8) !== selection || v.getUint8(9) !== period) throw Error('Wrong Pico bank or rate');
      pos = kind === 0 ? 143 : kind === 1 ? 266 : kind === 4 ? 1031 : 0;
      if (!pos || pos > bytes.length) throw Error('Invalid Pico bank timestamps');
    } else if (v.getUint16(8, true) !== interval) throw Error('Invalid Pico grid interval');
    const end = 11 + kind * 4;
    this.crcInput.setUint32(0, u32(0), true);
    for (let i = 0; i < 256; i++) {
      if (i && !bank) {
        tick = (tick + interval) & mask;
        if (pos < end && bytes[pos] === i) {
          tick = u32(pos) >>> 8;
          pos += 4;
        }
      } else if (i && kind === 0) {
        const code = (v.getUint8(15 + (i >> 1)) >> (4 * (i & 1))) & 15;
        if (code === 15) {
          tick = u32(pos);
          pos += 4;
        } else tick = (tick + u32(11) + code - 7) & mask;
      } else if (i && kind === 1) tick = (tick + interval + v.getInt8(10 + i)) & mask;
      else if (i) tick = u32(7 + 4 * i);
      if (tick > mask) throw Error('Invalid Pico tick');
      this.ticks[i] = tick;
      this.crcInput.setUint32(4 + 8 * i, tick, true);
    }
    if (!bank && pos !== end) throw Error('Invalid Pico grid corrections');
    const rows = new Uint8Array(1024 * order.length);
    const output = new DataView(rows.buffer);
    for (const index of order) {
      const len = v.getUint16(pos, true);
      pos += 2;
      if (pos + len + 4 > bytes.length) throw Error('Truncated Pico lane');
      const lane = new DataView(bytes.buffer, bytes.byteOffset + pos, len);
      if (len !== 1024) unpack(lane, this.values);
      for (let i = 0; i < 256; i++) {
        const value = len === 1024 ? lane.getUint32(i * 4, true) : this.values[i]!;
        this.crcInput.setUint32(8 + 8 * i, value, true);
        output.setUint32(4 * (i * order.length + index), value, true);
      }
      pos += len;
      if (crc32Bytes(this.raw) !== u32(pos)) throw Error('Pico lane CRC mismatch');
      pos += 4;
    }
    if (pos !== bytes.length) throw Error('Trailing Pico lane bytes');
    return rows;
  }
}
