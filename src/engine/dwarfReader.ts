// SPDX-License-Identifier: BSD-3-Clause
const utf8 = new TextDecoder();

export class DwarfReader {
  private view: DataView;
  private bytes: Uint8Array;
  public offset = 0;
  public readonly littleEndian: boolean;

  constructor(bytes: Uint8Array, littleEndian = true) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.littleEndian = littleEndian;
  }

  public get length(): number {
    return this.bytes.byteLength;
  }

  public u8(): number {
    if (this.offset >= this.bytes.byteLength) return 0;
    return this.bytes[this.offset++]!;
  }

  public s8(): number {
    const v = this.u8();
    return v >= 128 ? v - 256 : v;
  }

  public u16(): number {
    if (this.offset + 2 > this.bytes.byteLength) {
      this.offset = this.bytes.byteLength;
      return 0;
    }
    const v = this.view.getUint16(this.offset, this.littleEndian);
    this.offset += 2;
    return v;
  }

  public u32(): number {
    if (this.offset + 4 > this.bytes.byteLength) {
      this.offset = this.bytes.byteLength;
      return 0;
    }
    const v = this.view.getUint32(this.offset, this.littleEndian);
    this.offset += 4;
    return v;
  }

  public u64(): number {
    const lo = this.u32();
    const hi = this.u32();
    return this.littleEndian ? hi * 0x100000000 + lo : lo * 0x100000000 + hi;
  }

  public uleb(): number {
    let result = 0;
    let shift = 0;
    while (this.offset < this.bytes.byteLength && shift < 35) {
      const byte = this.bytes[this.offset++]!;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    return result >>> 0;
  }

  public sleb(): number {
    let result = 0;
    let shift = 0;
    let byte = 0;
    while (this.offset < this.bytes.byteLength && shift < 35) {
      byte = this.bytes[this.offset++]!;
      result |= (byte & 0x7f) << shift;
      shift += 7;
      if ((byte & 0x80) === 0) break;
    }
    if (shift < 32 && (byte & 0x40) !== 0) {
      result |= ~0 << shift;
    }
    return result;
  }

  public cstr(): string {
    const start = this.offset;
    while (this.offset < this.bytes.byteLength && this.bytes[this.offset] !== 0) {
      this.offset++;
    }
    const end = this.offset;
    if (this.offset < this.bytes.byteLength) this.offset++;
    return utf8.decode(this.bytes.subarray(start, end));
  }

  public skip(n: number): void {
    this.offset = Math.min(this.bytes.byteLength, this.offset + Math.max(0, n));
  }

  remaining(): number {
    return Math.max(0, this.length - this.offset);
  }

  i32(): number {
    return this.u32() | 0;
  }

  slice(len: number): Uint8Array {
    const start = this.offset;
    this.skip(len);
    return this.bytes.subarray(start, this.offset);
  }
}
