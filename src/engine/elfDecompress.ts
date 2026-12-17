// SPDX-License-Identifier: BSD-3-Clause

const SHF_COMPRESSED = 0x800;
const ELFCOMPRESS_ZLIB = 1;
// A single debug section may not expand beyond this many uncompressed bytes.
// The header's declared size is enforced as the per-section streaming cap, so
// a zlib payload that lies about its size cannot grow memory without bound.
export const MAX_DEBUG_SECTION_BYTES = 64 * 1024 * 1024;

function readCString(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset >= bytes.length) return '';
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) end++;
  let out = '';
  for (let i = offset; i < end; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

async function inflateZlib(compressed: Uint8Array, limit: number): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const stream = new DecompressionStream('deflate');
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const writePromise = writer.write(copy).then(() => writer.close());
    // Cancel/limit paths may reject the write side; never leave it unhandled.
    writePromise.catch(() => undefined);
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Decompresses `SHF_COMPRESSED` (ELFCOMPRESS_ZLIB) and GNU `.zdebug_*` sections
 * in browser / Web Worker / Node environments using the standard Web Streams
 * `DecompressionStream('deflate')` API with zero external dependencies.
 */
export async function decompressElfDebugSections(
  rawBytes: Uint8Array,
): Promise<Record<string, Uint8Array>> {
  const result: Record<string, Uint8Array> = {};
  if (
    rawBytes.byteLength < 64 ||
    rawBytes[0] !== 0x7f ||
    rawBytes[1] !== 0x45 ||
    rawBytes[2] !== 0x4c ||
    rawBytes[3] !== 0x46
  ) {
    return result;
  }

  const elfClass = rawBytes[4] === 2 ? 64 : 32;
  const littleEndian = rawBytes[5] !== 2;
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const readU16 = (off: number) => view.getUint16(off, littleEndian);
  const readU32 = (off: number) => view.getUint32(off, littleEndian);
  const readU64 = (off: number) => {
    const lo = view.getUint32(off, littleEndian);
    const hi = view.getUint32(off + 4, littleEndian);
    return littleEndian ? hi * 0x100000000 + lo : lo * 0x100000000 + hi;
  };

  const shOff = elfClass === 32 ? readU32(32) : readU64(40);
  const shEntSize = elfClass === 32 ? readU16(46) : readU16(58);
  const shNum = elfClass === 32 ? readU16(48) : readU16(60);
  const shStrNdx = elfClass === 32 ? readU16(50) : readU16(62);
  if (!shOff || !shEntSize || !shNum || shStrNdx >= shNum) return result;

  const strBase = shOff + shStrNdx * shEntSize;
  if (strBase + shEntSize > rawBytes.byteLength) return result;
  const strOff = elfClass === 32 ? readU32(strBase + 16) : readU64(strBase + 24);
  const strSize = elfClass === 32 ? readU32(strBase + 20) : readU64(strBase + 32);
  if (strOff + strSize > rawBytes.byteLength) return result;
  const shStrData = rawBytes.subarray(strOff, strOff + strSize);

  const jobs: Array<Promise<void>> = [];

  for (let i = 0; i < shNum; i++) {
    const base = shOff + i * shEntSize;
    if (base + shEntSize > rawBytes.byteLength) break;
    const nameOffset = readU32(base);
    const shType = readU32(base + 4);
    if (shType === 8) continue; // SHT_NOBITS
    const shFlags = elfClass === 32 ? readU32(base + 8) : readU64(base + 8);
    const secOff = elfClass === 32 ? readU32(base + 16) : readU64(base + 24);
    const secSize = elfClass === 32 ? readU32(base + 20) : readU64(base + 32);
    if (secSize === 0 || secOff + secSize > rawBytes.byteLength) continue;

    const name = readCString(shStrData, nameOffset);
    const isShfCompressed = (shFlags & SHF_COMPRESSED) !== 0 && name.startsWith('.debug_');
    const isGnuZdebug = name.startsWith('.zdebug_');
    if (!isShfCompressed && !isGnuZdebug) continue;

    const data = rawBytes.subarray(secOff, secOff + secSize);

    if (isShfCompressed) {
      const chdrSize = elfClass === 32 ? 12 : 24;
      if (data.byteLength <= chdrSize) continue;
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const chType = dv.getUint32(0, littleEndian);
      if (chType !== ELFCOMPRESS_ZLIB) continue;
      const declared =
        elfClass === 32
          ? dv.getUint32(4, littleEndian)
          : dv.getBigUint64(8, littleEndian) > BigInt(MAX_DEBUG_SECTION_BYTES)
            ? -1
            : Number(dv.getBigUint64(8, littleEndian));
      if (declared <= 0 || declared > MAX_DEBUG_SECTION_BYTES) continue;
      const payload = data.subarray(chdrSize);
      jobs.push(
        inflateZlib(payload, declared).then((inflated) => {
          if (inflated) result[name] = inflated;
        }),
      );
    } else if (isGnuZdebug) {
      // GNU .zdebug_*: 4-byte ASCII "ZLIB" + 8-byte big-endian uncompressed length
      if (
        data.byteLength <= 12 ||
        data[0] !== 0x5a ||
        data[1] !== 0x4c ||
        data[2] !== 0x49 ||
        data[3] !== 0x42
      ) {
        continue;
      }
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const declaredRaw = dv.getBigUint64(4, false);
      if (declaredRaw === 0n || declaredRaw > BigInt(MAX_DEBUG_SECTION_BYTES)) continue;
      const declared = Number(declaredRaw);
      const targetName = '.debug_' + name.slice('.zdebug_'.length);
      const payload = data.subarray(12);
      jobs.push(
        inflateZlib(payload, declared).then((inflated) => {
          if (inflated) result[targetName] = inflated;
        }),
      );
    }
  }

  await Promise.all(jobs);
  return result;
}
