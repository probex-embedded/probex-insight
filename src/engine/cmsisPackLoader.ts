// SPDX-License-Identifier: BSD-3-Clause
/**
 * Pure-TypeScript CMSIS-Pack (`.pack` / `.zip`) One-Click Unpacker & Importer
 *
 * Uses zero external dependencies: parses the ZIP End-of-Central-Directory (EOCD),
 * inflates DEFLATE entries via the browser's built-in `DecompressionStream('deflate-raw')`,
 * and automatically extracts:
 *  1. `.pdsc` XML metadata (Vendor, Pack name, Version, Devices, Flash/RAM memory regions)
 *  2. First matching `.svd` CMSIS-SVD peripheral XML (fed directly to `parseCmsisSvdXml`)
 *  3. First matching `.flm` CMSIS Flash Programming Algorithm (fed directly to `parseCmsisFlm`)
 */

import { CmsisPackSummary, PeripheralDef } from '../types/debugger';
import { parseCmsisSvdXml } from './svdParser';
import { parseCmsisFlm, ParsedFlmAlgorithm } from './flashProgrammer';

export interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface LoadedCmsisPack {
  summary: CmsisPackSummary;
  svd?: {
    fileName: string;
    deviceName: string;
    peripherals: PeripheralDef[];
  };
  flm?: ParsedFlmAlgorithm;
}

const textDecoder = new TextDecoder('utf-8');

/**
 * Parses ZIP Central Directory entries from raw archive bytes.
 */
export function listZipEntries(zipBytes: Uint8Array): ZipEntryMeta[] {
  const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  // Locate End of Central Directory signature 0x06054b50 from tail (max comment 65KB)
  const minOffset = Math.max(0, zipBytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= minOffset; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 CMSIS .pack / ZIP 压缩包：未找到 ZIP 目录尾 (EOCD)。');
  }

  const totalEntries = dv.getUint16(eocdOffset + 10, true);
  const cdOffset = dv.getUint32(eocdOffset + 16, true);
  if (cdOffset >= zipBytes.byteLength) {
    throw new Error('ZIP 中央目录偏移超出文件范围。');
  }

  const entries: ZipEntryMeta[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= zipBytes.byteLength; i++) {
    const sig = dv.getUint32(cursor, true);
    if (sig !== 0x02014b50) break;
    const compressionMethod = dv.getUint16(cursor + 10, true);
    const compressedSize = dv.getUint32(cursor + 20, true);
    const uncompressedSize = dv.getUint32(cursor + 24, true);
    const nameLen = dv.getUint16(cursor + 28, true);
    const extraLen = dv.getUint16(cursor + 30, true);
    const commentLen = dv.getUint16(cursor + 32, true);
    const localHeaderOffset = dv.getUint32(cursor + 42, true);
    const nameBytes = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = textDecoder.decode(nameBytes);

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

/**
 * Extracts and decompresses a single ZIP entry (supports Store=0 and Deflate=8).
 */
export async function extractZipEntry(
  zipBytes: Uint8Array,
  entry: ZipEntryMeta
): Promise<Uint8Array> {
  const dv = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const lh = entry.localHeaderOffset;
  if (lh + 30 > zipBytes.byteLength || dv.getUint32(lh, true) !== 0x04034b50) {
    throw new Error(`无效的 ZIP 本地文件头: ${entry.name}`);
  }
  const nameLen = dv.getUint16(lh + 26, true);
  const extraLen = dv.getUint16(lh + 28, true);
  const dataStart = lh + 30 + nameLen + extraLen;
  if (dataStart + entry.compressedSize > zipBytes.byteLength) {
    throw new Error(`ZIP 条目越界: ${entry.name}`);
  }
  const invalidSize = () => new Error(`ZIP 条目长度不匹配: ${entry.name}`);
  const compSlice = zipBytes.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === 0) {
    if (compSlice.length !== entry.uncompressedSize) throw invalidSize();
    return new Uint8Array(compSlice);
  }
  if (entry.compressionMethod === 8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前运行环境不支持 DecompressionStream(deflate-raw)，无法解压 .pack。');
    }
    const ds = new DecompressionStream('deflate-raw');
    const copy = new Uint8Array(compSlice.byteLength);
    copy.set(compSlice);
    const stream = new Blob([copy]).stream().pipeThrough(ds);
    let size = 0;
    const checked = stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.length;
        if (size > entry.uncompressedSize) throw invalidSize();
        controller.enqueue(chunk);
      },
      flush() {
        if (size !== entry.uncompressedSize) throw invalidSize();
      },
    }));
    const ab = await new Response(checked).arrayBuffer();
    return new Uint8Array(ab);
  }
  throw new Error(`不支持的 ZIP 压缩算法 (${entry.compressionMethod}): ${entry.name}`);
}

function parseHexOrDec(str: string | null | undefined): number | undefined {
  if (!str) return undefined;
  const trimmed = str.trim();
  const v = trimmed.toLowerCase().startsWith('0x')
    ? Number.parseInt(trimmed.slice(2), 16)
    : Number.parseInt(trimmed, 10);
  return Number.isNaN(v) ? undefined : v >>> 0;
}

function parsePdscMetadata(xmlText: string): {
  vendor: string;
  packName: string;
  version: string;
  deviceNames: string[];
  flashBase?: number;
  flashSizeKB?: number;
  ramBase?: number;
  ramSizeKB?: number;
} {
  const getTag = (tag: string): string => {
    const m = xmlText.match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'i'));
    return m ? m[1]!.trim() : '';
  };

  const vendor = getTag('vendor') || 'Unknown Vendor';
  const packName = getTag('name') || 'CMSIS Pack';
  const verMatch = xmlText.match(/<release\s+[^>]*version="([^"]+)"/i);
  const version = verMatch?.[1] ?? '1.0.0';

  const deviceNames: string[] = [];
  const devRegex = /<device\s+[^>]*Dname="([^"]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = devRegex.exec(xmlText)) !== null && deviceNames.length < 32) {
    if (!deviceNames.includes(m[1]!)) deviceNames.push(m[1]!);
  }

  let flashBase: number | undefined;
  let flashSizeKB: number | undefined;
  let ramBase: number | undefined;
  let ramSizeKB: number | undefined;

  const memRegex = /<memory\s+([^>]+)\/?>/gi;
  while ((m = memRegex.exec(xmlText)) !== null) {
    const attrs = m[1]!;
    const idMatch = attrs.match(/(?:id|name)="([^"]+)"/i);
    const startMatch = attrs.match(/start="([^"]+)"/i);
    const sizeMatch = attrs.match(/size="([^"]+)"/i);
    const id = (idMatch?.[1] ?? '').toUpperCase();
    const startVal = parseHexOrDec(startMatch?.[1]);
    const sizeVal = parseHexOrDec(sizeMatch?.[1]);
    if (startVal !== undefined && sizeVal !== undefined) {
      if ((id.includes('ROM') || id.includes('FLASH')) && flashBase === undefined) {
        flashBase = startVal;
        flashSizeKB = Math.max(1, Math.round(sizeVal / 1024));
      } else if ((id.includes('RAM') || id.includes('SRAM')) && ramBase === undefined) {
        ramBase = startVal;
        ramSizeKB = Math.max(1, Math.round(sizeVal / 1024));
      }
    }
  }

  return { vendor, packName, version, deviceNames, flashBase, flashSizeKB, ramBase, ramSizeKB };
}

/**
 * Unpacks a CMSIS `.pack` archive and returns extracted PDSC metadata, SVD peripherals, and FLM algorithm.
 */
export async function loadCmsisPackArchive(
  bytes: Uint8Array,
  fileName: string
): Promise<LoadedCmsisPack> {
  const entries = listZipEntries(bytes);
  const pdscEntry = entries.find((e) => /\.pdsc$/i.test(e.name));
  const svdEntry = entries.find((e) => /\.svd$/i.test(e.name));
  const flmEntry = entries.find((e) => /\.flm$/i.test(e.name));

  let meta: ReturnType<typeof parsePdscMetadata> = {
    vendor: 'CMSIS Vendor',
    packName: fileName.replace(/\.(pack|zip)$/i, ''),
    version: '1.0.0',
    deviceNames: [],
  };

  if (pdscEntry) {
    const pdscBytes = await extractZipEntry(bytes, pdscEntry);
    meta = parsePdscMetadata(textDecoder.decode(pdscBytes));
  }

  let svd: LoadedCmsisPack['svd'];
  if (svdEntry) {
    try {
      const svdBytes = await extractZipEntry(bytes, svdEntry);
      const parsed = parseCmsisSvdXml(textDecoder.decode(svdBytes));
      svd = {
        fileName: svdEntry.name.split('/').pop() || svdEntry.name,
        deviceName: parsed.deviceName,
        peripherals: parsed.peripherals,
      };
    } catch {
      // Non-fatal: continue loading FLM / PDSC even if an SVD has vendor quirks
    }
  }

  let flm: ParsedFlmAlgorithm | undefined;
  if (flmEntry) {
    try {
      const flmBytes = await extractZipEntry(bytes, flmEntry);
      flm = parseCmsisFlm(flmBytes, flmEntry.name.split('/').pop() || flmEntry.name);
    } catch {
      // Non-fatal
    }
  }

  return {
    summary: {
      fileName,
      vendor: meta.vendor,
      packName: meta.packName,
      version: meta.version,
      deviceNames: meta.deviceNames,
      flashBase: meta.flashBase,
      flashSizeKB: meta.flashSizeKB,
      ramBase: meta.ramBase,
      ramSizeKB: meta.ramSizeKB,
      svdFileName: svd?.fileName,
      flmFileName: flm?.fileName,
      svdPeripheralsCount: svd?.peripherals.length ?? 0,
    },
    svd,
    flm,
  };
}
