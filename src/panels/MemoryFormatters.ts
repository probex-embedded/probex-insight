// SPDX-License-Identifier: BSD-3-Clause
export type MemoryWordFormat = 'u8' | 'u16' | 'u32' | 'f32';

export function formatU16(b0: number, b1: number, littleEndian: boolean): string {
  const v = littleEndian ? b0 | (b1 << 8) : (b0 << 8) | b1;
  return (v & 0xffff).toString(16).padStart(4, '0');
}

export function formatWord32(
  bytes: readonly number[],
  format: 'u32' | 'f32',
  littleEndian: boolean
): string {
  const buf = new ArrayBuffer(4);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < 4; i++) u8[i] = (bytes[i] ?? 0) & 0xff;
  const dv = new DataView(buf);
  if (format === 'f32') {
    const f = dv.getFloat32(0, littleEndian);
    if (!Number.isFinite(f)) return String(f);
    const abs = Math.abs(f);
    if (abs >= 1e5 || (abs > 0 && abs < 1e-3)) return f.toExponential(2);
    return f.toFixed(3);
  }
  return dv.getUint32(0, littleEndian).toString(16).padStart(8, '0');
}
