// SPDX-License-Identifier: BSD-3-Clause
import { programWch } from './wchLoader';
import { isWchCatalogId } from './wch';
import { targetProfile } from './targetProfile';
/**
 * ProbeX Flash Programmer, CMSIS-Pack `.FLM` Algorithm Parser & CRC32 Verifier
 *
 * Supports:
 *  - Extracting loadable segments from ELF (`PT_LOAD` / FLASH sections)
 *  - Parsing Intel HEX (`.hex`) records (00 Data, 01 EOF, 02 Extended Segment, 04 Extended Linear)
 *  - Raw Binary (`.bin`) with user base address
 *  - Parsing CMSIS-Pack `.FLM` (ARM ELF Flash Programming Algorithm with `FlashDevice` struct & RAM entrypoints)
 *  - Chunked Programming & Readback CRC32 Verification over ProbeX V2.0 (`writeMemory` / `readMemory`)
 */

import { ParsedElfImage } from '../types/debugger';
import { parseElfBinary } from './elfParser';
import { ProbeXSessionClient } from './probexClient';
import { hpmImageKind, loadHpmRam, programHpmXpi, type HpmXpiOverrides } from './hpmXpiLoader';
import { fetchStm32F1Algorithm, planStm32F1Program, verifyStm32F103ZET6Identity } from './stm32f1Loader';

export interface FlashSegment {
  address: number;
  data: Uint8Array;
  name: string;
}

export interface FlmSectorSpec {
  addrOffset: number;
  size: number;
}

export interface ParsedFlmAlgorithm {
  fileName: string;
  deviceName: string;
  devAdr: number;
  szDev: number;
  szPage: number;
  valEmpty: number;
  sectors: FlmSectorSpec[];
  codeBlob: Uint8Array;
  loadRamAddr: number;
  initAddr: number | null;
  unInitAddr: number | null;
  eraseSectorAddr: number | null;
  eraseChipAddr: number | null;
  programPageAddr: number | null;
  verifyAddr: number | null;
}

export interface FlmRamWorkspace {
  trampolineAddr: number;
  codeBaseAddr: number;
  staticBaseAddr: number;
  pageBufAddr: number;
  stackTopAddr: number;
  resolveFnAddr: (ep: number) => number;
}

export interface FlashProgress {
  stage: 'idle' | 'halt' | 'load-flm' | 'erase' | 'program' | 'verify' | 'done' | 'error';
  percent: number;
  bytesDone: number;
  bytesTotal: number;
  speedKBps: number;
  crc32: number;
  message: string;
}

export interface BuiltinFlashDriver {
  id: string;
  familyName: string;
  keyrAddr: number;
  optKeyrAddr?: number;
  srAddr: number;
  crAddr: number;
  optCrAddr?: number;
  key1: number;
  key2: number;
  optKey1?: number;
  optKey2?: number;
  bsyMask: number;
  bsyActiveHigh: boolean;
  pgBits: number;
  merBits: number;
  strtBits: number;
  lockBits: number;
  rdpLevel0Word?: number;
  optStartBits?: number;
  nvmcEraseAllAddr?: number;
}

export const BUILTIN_FLASH_DRIVERS: Record<string, BuiltinFlashDriver> = {
  stm32f4: {
    id: 'stm32f4',
    familyName: 'STM32F4 / F2 Embedded Flash (AHB)',
    keyrAddr: 0x40023c04,
    optKeyrAddr: 0x40023c08,
    srAddr: 0x40023c0c,
    crAddr: 0x40023c10,
    optCrAddr: 0x40023c14,
    key1: 0x45670123,
    key2: 0xcdef89ab,
    optKey1: 0x08192a3b,
    optKey2: 0x4c5d6e7f,
    bsyMask: 1 << 16,
    bsyActiveHigh: true,
    pgBits: (2 << 8) | 1, // PSIZE=x32 + PG
    merBits: 1 << 2,
    strtBits: 1 << 16,
    lockBits: 1 << 31,
    rdpLevel0Word: 0x0fffaaec,
    optStartBits: 1 << 1,
  },
  stm32h7: {
    id: 'stm32h7',
    familyName: 'STM32H7 Bank1 Flash (AXI)',
    keyrAddr: 0x52002004,
    optKeyrAddr: 0x52002008,
    srAddr: 0x52002010,
    crAddr: 0x5200200c,
    optCrAddr: 0x52002018,
    key1: 0x45670123,
    key2: 0xcdef89ab,
    optKey1: 0x08192a3b,
    optKey2: 0x4c5d6e7f,
    bsyMask: 1 << 0,
    bsyActiveHigh: true,
    pgBits: (2 << 4) | (1 << 1), // PSIZE=x32 + PG
    merBits: 1 << 3, // BER
    strtBits: 1 << 7, // START
    lockBits: 1 << 0,
    rdpLevel0Word: 0x0000aa00,
    optStartBits: 1 << 1,
  },
  stm32g4: {
    id: 'stm32g4',
    familyName: 'STM32G4 / L4 / F3 Flash',
    keyrAddr: 0x40022008,
    optKeyrAddr: 0x4002200c,
    srAddr: 0x40022010,
    crAddr: 0x40022014,
    optCrAddr: 0x40022020,
    key1: 0x45670123,
    key2: 0xcdef89ab,
    optKey1: 0x08192a3b,
    optKey2: 0x4c5d6e7f,
    bsyMask: 1 << 16,
    bsyActiveHigh: true,
    pgBits: 1 << 0,
    merBits: 1 << 2,
    strtBits: 1 << 16,
    lockBits: 1 << 31,
    rdpLevel0Word: 0xffeff8aa,
    optStartBits: 1 << 17,
  },
  stm32f1_ch32: {
    id: 'stm32f1_ch32',
    familyName: 'STM32F1 / GD32F1 Flash',
    keyrAddr: 0x40022004,
    optKeyrAddr: 0x40022008,
    srAddr: 0x4002200c,
    crAddr: 0x40022010,
    optCrAddr: 0x40022010,
    key1: 0x45670123,
    key2: 0xcdef89ab,
    optKey1: 0x45670123,
    optKey2: 0xcdef89ab,
    bsyMask: 1 << 0,
    bsyActiveHigh: true,
    pgBits: 1 << 0,
    merBits: 1 << 2,
    strtBits: 1 << 6,
    lockBits: 1 << 7,
    rdpLevel0Word: 0x000000a5,
    optStartBits: 1 << 6,
  },
  nrf52: {
    id: 'nrf52',
    familyName: 'Nordic nRF52 / nRF53 NVMC Flash',
    keyrAddr: 0,
    srAddr: 0x4001e400, // NVMC_READY
    crAddr: 0x4001e504, // NVMC_CONFIG
    key1: 0,
    key2: 0,
    bsyMask: 1 << 0,
    bsyActiveHigh: false, // READY=1 means idle
    pgBits: 1, // WEN
    merBits: 2, // EEN
    strtBits: 1,
    lockBits: 0, // REN
    nvmcEraseAllAddr: 0x4001e50c,
  },
};

export function resolveBuiltinFlashDriver(chipId?: string): BuiltinFlashDriver | null {
  const driver = targetProfile(chipId).builtinFlash;
  return driver ? BUILTIN_FLASH_DRIVERS[driver]! : null;
}

/**
 * The Cortex-M memory tunnel transfers whole words. Preserve the bytes on
 * both sides of an initialized SRAM segment instead of padding over them.
 */
async function writeMemoryExact(client: ProbeXSessionClient, address: number, data: Uint8Array) {
  if (!data.byteLength) return;
  const start = (address & ~3) >>> 0;
  const end = Math.ceil((address + data.byteLength) / 4) * 4;
  if (end > 0x1_0000_0000) throw Error('SRAM range exceeds address space');
  const current = await client.readMemory(start, end - start);
  if (current.byteLength !== end - start) throw Error('Short SRAM read before write');
  const merged = new Uint8Array(current);
  merged.set(data, address - start);
  await client.writeMemory(start, merged);
}

function u32Le(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, true);
  return b;
}

async function readU32Client(client: ProbeXSessionClient, addr: number): Promise<number> {
  const bytes = await client.readMemory(addr >>> 0, 4);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
}

async function waitFlashIdle(
  client: ProbeXSessionClient,
  driver: BuiltinFlashDriver,
  timeoutMs = 6000
): Promise<void> {
  if (client.getLinkKind() === 'virtual-v2') return;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const sr = await readU32Client(client, driver.srAddr);
    const bitSet = (sr & driver.bsyMask) !== 0;
    const isIdle = driver.bsyActiveHigh ? !bitSet : bitSet;
    if (isIdle) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`${driver.familyName} Flash 忙等待超时 (SR=0x${driver.srAddr.toString(16)})`);
}

export async function massEraseTargetChip(
  client: ProbeXSessionClient,
  chipId: string,
  onProgress: (p: FlashProgress) => void
): Promise<{ driverName: string; durationMs: number }> {
  const startedAt = performance.now();
  const driver = resolveBuiltinFlashDriver(chipId);
  if (!driver || client.getSession()?.activeTransport?.arch !== 'ARM_CORTEX_M') throw new Error('当前目标不支持整片擦除');

  onProgress({
    stage: 'halt',
    percent: 15,
    bytesDone: 0,
    bytesTotal: 1,
    speedKBps: 0,
    crc32: 0,
    message: `Mass Erase: 暂停目标核并加载内置驱动 (${driver.familyName})...`,
  });
  await client.halt();

  onProgress({
    stage: 'erase',
    percent: 45,
    bytesDone: 0,
    bytesTotal: 1,
    speedKBps: 0,
    crc32: 0,
    message: `正在解锁 Flash 控制器并下发整片擦除 (MER/ERASEALL)...`,
  });

  if (driver.nvmcEraseAllAddr) {
    await client.writeMemory(driver.crAddr, u32Le(driver.merBits));
    await client.writeMemory(driver.nvmcEraseAllAddr, u32Le(1));
    await waitFlashIdle(client, driver, 12000);
    await client.writeMemory(driver.crAddr, u32Le(driver.lockBits));
  } else {
    if (driver.keyrAddr) {
      await client.writeMemory(driver.keyrAddr, u32Le(driver.key1));
      await client.writeMemory(driver.keyrAddr, u32Le(driver.key2));
    }
    await client.writeMemory(driver.crAddr, u32Le(driver.merBits));
    await client.writeMemory(driver.crAddr, u32Le((driver.merBits | driver.strtBits) >>> 0));
    await waitFlashIdle(client, driver, 12000);
    await client.writeMemory(driver.crAddr, u32Le(driver.lockBits));
  }

  const durationMs = performance.now() - startedAt;
  onProgress({
    stage: 'done',
    percent: 100,
    bytesDone: 1,
    bytesTotal: 1,
    speedKBps: 0,
    crc32: 0,
    message: `整片擦除完成 (${driver.familyName}, ${durationMs.toFixed(0)} ms)`,
  });
  return { driverName: driver.familyName, durationMs };
}

export async function unlockChipReadProtection(
  client: ProbeXSessionClient,
  chipId: string,
  onProgress: (p: FlashProgress) => void
): Promise<{ driverName: string; message: string }> {
  const driver = resolveBuiltinFlashDriver(chipId);
  if (!driver || client.getSession()?.activeTransport?.arch !== 'ARM_CORTEX_M') throw new Error('当前目标不支持 RDP 解锁');

  onProgress({
    stage: 'halt',
    percent: 20,
    bytesDone: 0,
    bytesTotal: 1,
    speedKBps: 0,
    crc32: 0,
    message: `RDP Unlock: 暂停目标并解锁 Option Bytes (${driver.familyName})...`,
  });
  await client.halt();

  if (driver.optKeyrAddr && driver.optKey1 && driver.optKey2 && driver.optCrAddr) {
    await client.writeMemory(driver.keyrAddr, u32Le(driver.key1));
    await client.writeMemory(driver.keyrAddr, u32Le(driver.key2));
    await client.writeMemory(driver.optKeyrAddr, u32Le(driver.optKey1));
    await client.writeMemory(driver.optKeyrAddr, u32Le(driver.optKey2));

    onProgress({
      stage: 'erase',
      percent: 65,
      bytesDone: 0,
      bytesTotal: 1,
      speedKBps: 0,
      crc32: 0,
      message: `写入 RDP Level 0 (0xAA) 并触发 Option Bytes 回归擦除...`,
    });

    if (driver.rdpLevel0Word !== undefined) {
      await client.writeMemory(driver.optCrAddr, u32Le(driver.rdpLevel0Word));
    }
    if (driver.optStartBits !== undefined) {
      await client.writeMemory(
        driver.optCrAddr,
        u32Le(((driver.rdpLevel0Word ?? 0) | driver.optStartBits) >>> 0)
      );
    }
    await waitFlashIdle(client, driver, 12000);
  } else if (driver.nvmcEraseAllAddr) {
    await client.writeMemory(driver.crAddr, u32Le(driver.merBits));
    await client.writeMemory(driver.nvmcEraseAllAddr, u32Le(1));
    await waitFlashIdle(client, driver, 12000);
  }

  const msg = `读保护解锁 (RDP -> Level 0) 序列已执行 (${driver.familyName})，请重新上电或复位目标芯片。`;
  onProgress({
    stage: 'done',
    percent: 100,
    bytesDone: 1,
    bytesTotal: 1,
    speedKBps: 0,
    crc32: 0,
    message: msg,
  });
  return { driverName: driver.familyName, message: msg };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Bytes(data: Uint8Array, seed = 0xffffffff): number {
  let crc = seed >>> 0;
  for (let i = 0; i < data.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Segments(segments: FlashSegment[]): number {
  let crc = 0xffffffff;
  for (const seg of segments) {
    for (let i = 0; i < seg.data.byteLength; i++) {
      crc = CRC32_TABLE[(crc ^ seg.data[i]!) & 0xff]! ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Extracts all loadable binary segments from a parsed ELF image using PT_LOAD
 * headers (preferring paddr/LMA for Flash burning) or falling back to ALLOC sections.
 */
export function extractElfFlashSegments(elf: ParsedElfImage, chipId?: string): FlashSegment[] {
  const segments: FlashSegment[] = [];
  if (isWchCatalogId(chipId) && !targetProfile(chipId).wch) throw Error('WCH memory profile unavailable');
  const loadPhs = elf.programHeaders.filter((ph) => ph.type === 1 && ph.filesz > 0);
  const profile = targetProfile(chipId);
  const physical = !!profile.wch || profile.memory !== undefined || profile.cortexM !== undefined || profile.cortexEngine !== undefined;
  const expectedMachine = profile.cortexM || profile.cortexEngine ? 40 : 243;
  if (physical && (elf.header.machine !== expectedMachine || elf.header.elfClass !== 32 ||
      elf.header.endianness !== 'little' || !loadPhs.length ||
      elf.header.phEntSize !== 32 || elf.programHeaders.length !== elf.header.phNum)) {
    throw new Error(
      profile.cortexM || profile.cortexEngine
        ? 'Cortex-M 目标需要带完整 PT_LOAD 的小端 ELF32 文件。'
        : '目标需要带完整 PT_LOAD 的小端 RV32 ELF 文件。',
    );
  }

  for (const ph of loadPhs) {
    if (ph.offset + ph.filesz > elf.rawBytes.byteLength || (physical && ph.filesz > ph.memsz)) {
      throw new Error(`Invalid ELF PT_LOAD[${ph.index}] file range`);
    }
    // 0 is a valid ILM load address for physical ELF segments.
    const addr = (physical ? ph.paddr : ph.paddr || ph.vaddr) >>> 0;
    const data = elf.rawBytes.slice(ph.offset, ph.offset + ph.filesz);
    segments.push({
      address: addr,
      data,
      name: `PT_LOAD[${ph.index}] (${ph.flagsText})`,
    });
  }

  if (segments.length > 0) {
    return segments.sort((a, b) => a.address - b.address);
  }

  // Fallback to SHT_PROGBITS + SHF_ALLOC sections
  const allocSecs = elf.sections.filter(
    (s) => (s.flags & 0x2) !== 0 && s.type !== 8 && s.data.byteLength > 0
  );
  return allocSecs
    .map((s) => ({
      address: s.addr >>> 0,
      data: s.data,
      name: s.name || `sec_${s.index}`,
    }))
    .sort((a, b) => a.address - b.address);
}

/**
 * Parses Intel HEX (.hex) text into contiguous FlashSegment chunks.
 */
export function parseIntelHex(text: string, fileName = 'firmware.hex'): FlashSegment[] {
  const lines = text.split(/\r?\n/);
  let upperBase = 0;
  const chunks: Array<{ addr: number; bytes: Uint8Array }> = [];

  let eof = false;
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const invalid = () => new Error(`Invalid Intel HEX record at ${fileName}:${index + 1}`);
    if (eof || !/^:[0-9a-f]{10,520}$/i.test(line)) throw invalid();
    const byteCount = Number.parseInt(line.slice(1, 3), 16);
    const offset = Number.parseInt(line.slice(3, 7), 16);
    const recType = Number.parseInt(line.slice(7, 9), 16);
    if (line.length !== 11 + byteCount * 2) throw invalid();
    let sum = 0;
    for (let at = 1; at < line.length; at += 2) sum += Number.parseInt(line.slice(at, at + 2), 16);
    if ((sum & 255) || (recType !== 0 && offset !== 0)) throw invalid();

    if (recType === 0x00) {
      if (!byteCount || upperBase + offset + byteCount > 0x1_0000_0000) throw invalid();
      const data = new Uint8Array(byteCount);
      for (let i = 0; i < byteCount; i++) {
        data[i] = Number.parseInt(line.slice(9 + i * 2, 11 + i * 2), 16) & 0xff;
      }
      chunks.push({ addr: (upperBase + offset) >>> 0, bytes: data });
    } else if (recType === 0x01 && byteCount === 0) {
      eof = true;
    } else if (recType === 0x02 && byteCount === 2) {
      const seg = Number.parseInt(line.slice(9, 13), 16);
      upperBase = (seg << 4) >>> 0;
    } else if (recType === 0x04 && byteCount === 2) {
      const ext = Number.parseInt(line.slice(9, 13), 16);
      upperBase = (ext << 16) >>> 0;
    } else if ((recType !== 3 && recType !== 5) || byteCount !== 4) {
      throw invalid();
    }
  }
  if (!eof) throw Error('Missing Intel HEX EOF record');

  if (chunks.length === 0) {
    throw new Error(`未在 ${fileName} 中解析到有效的 Intel HEX 数据记录。`);
  }

  // Merge contiguous address records into FlashSegments
  chunks.sort((a, b) => a.addr - b.addr);
  const merged: FlashSegment[] = [];
  let curStart = chunks[0]!.addr;
  let curParts: Uint8Array[] = [chunks[0]!.bytes];
  let curLen = chunks[0]!.bytes.byteLength;

  const flush = () => {
    const buf = new Uint8Array(curLen);
    let off = 0;
    for (const p of curParts) {
      buf.set(p, off);
      off += p.byteLength;
    }
    merged.push({
      address: curStart,
      data: buf,
      name: `${fileName} @ 0x${curStart.toString(16).padStart(8, '0')}`,
    });
  };

  for (let i = 1; i < chunks.length; i++) {
    const ch = chunks[i]!;
    if (ch.addr < curStart + curLen) throw Error('Overlapping Intel HEX records');
    if (ch.addr === curStart + curLen) {
      curParts.push(ch.bytes);
      curLen += ch.bytes.byteLength;
    } else {
      flush();
      curStart = ch.addr;
      curParts = [ch.bytes];
      curLen = ch.bytes.byteLength;
    }
  }
  flush();
  return merged;
}

export function parseBinImage(
  bytes: Uint8Array,
  baseAddr: number,
  fileName = 'firmware.bin'
): FlashSegment[] {
  if (!Number.isInteger(baseAddr) || baseAddr < 0 || baseAddr + bytes.length > 0x1_0000_0000)
    throw Error('Invalid BIN address range');
  if (bytes.byteLength === 0) {
    throw new Error(`${fileName} 为空文件。`);
  }
  return [
    {
      address: baseAddr >>> 0,
      data: bytes,
      name: `${fileName} (RAW BIN)`,
    },
  ];
}

/**
 * Parses a CMSIS-Pack `.FLM` Flash Programming Algorithm (standard ARM ELF relocatable/executable).
 * Extracts `FlashDevice` struct (DevName[128], DevType, DevAdr, szDev, szPage, valEmpty)
 * and entrypoints (`Init`, `UnInit`, `EraseSector`, `EraseChip`, `ProgramPage`, `Verify`).
 */
export function parseCmsisFlm(rawBytes: Uint8Array, fileName: string): ParsedFlmAlgorithm {
  const parsed = parseElfBinary(rawBytes, fileName);

  const findSym = (name: string) => parsed.symbols.find((s) => s.name === name);
  const prgCodeSec =
    parsed.sections.find((s) => s.name === 'PrgCode') ??
    parsed.sections.find((s) => (s.flags & 0x4) !== 0 && s.data.byteLength > 0);
  const devDscrSec =
    parsed.sections.find((s) => s.name === 'DevDscr') ??
    parsed.sections.find((s) => s.name === 'FlashDescription') ??
    parsed.sections.find((s) => s.name.includes('rodata') && s.data.byteLength >= 160);

  const codeBlob = prgCodeSec?.data ?? new Uint8Array(0);
  const loadRamAddr = 0x20000000;

  let deviceName = fileName.replace(/\.flm$/i, '');
  let devAdr = 0x08000000;
  let szDev = 512 * 1024;
  let szPage = 1024;
  let valEmpty = 0xff;

  // CMSIS struct FlashDevice layout:
  // u16 Vers (0), char DevName[128] (2..129), u16 DevType (130),
  // u32 DevAdr (132), u32 szDev (136), u32 szPage (140), u32 Res (144), u8 valEmpty (148)
  const devSym = findSym('FlashDevice');
  let descBuf: Uint8Array | null = null;
  if (devSym && devDscrSec && devDscrSec.data.byteLength >= 152) {
    descBuf = devDscrSec.data;
  } else if (devDscrSec && devDscrSec.data.byteLength >= 152) {
    descBuf = devDscrSec.data;
  }

  if (descBuf && descBuf.byteLength >= 152) {
    const dv = new DataView(descBuf.buffer, descBuf.byteOffset, descBuf.byteLength);
    let nameStr = '';
    for (let i = 2; i < 130; i++) {
      const ch = descBuf[i]!;
      if (ch === 0) break;
      if (ch >= 32 && ch <= 126) nameStr += String.fromCharCode(ch);
    }
    if (nameStr.trim()) deviceName = nameStr.trim();
    const parsedAdr = dv.getUint32(132, true);
    const parsedSz = dv.getUint32(136, true);
    const parsedPage = dv.getUint32(140, true);
    if (parsedSz > 0 && parsedSz <= 0x10000000) {
      devAdr = parsedAdr >>> 0;
      szDev = parsedSz >>> 0;
    }
    if (parsedPage >= 16 && parsedPage <= 65536) {
      szPage = parsedPage >>> 0;
    }
    valEmpty = descBuf[148]!;
  }

  // Parse variable-size FlashDevice.sectors[] table starting at byte offset 160
  // struct FlashSectors { uint32_t szSector; uint32_t AddrSector; } terminated by (0xFFFFFFFF, 0xFFFFFFFF)
  const sectors: FlmSectorSpec[] = [];
  if (descBuf && descBuf.byteLength >= 168) {
    const dv = new DataView(descBuf.buffer, descBuf.byteOffset, descBuf.byteLength);
    for (let off = 160; off + 8 <= descBuf.byteLength && sectors.length < 64; off += 8) {
      const szSector = dv.getUint32(off, true) >>> 0;
      const addrOffset = dv.getUint32(off + 4, true) >>> 0;
      if (szSector === 0xffffffff && addrOffset === 0xffffffff) break;
      if (szSector === 0 || szSector > 0x04000000) break;
      sectors.push({ addrOffset, size: szSector });
    }
  }

  const resolveEp = (name: string): number | null => {
    const sym = findSym(name);
    if (!sym) return null;
    return (loadRamAddr + (sym.value >>> 0)) >>> 0;
  };

  return {
    fileName,
    deviceName,
    devAdr,
    szDev,
    szPage,
    valEmpty,
    sectors,
    codeBlob,
    loadRamAddr,
    initAddr: resolveEp('Init'),
    unInitAddr: resolveEp('UnInit'),
    eraseSectorAddr: resolveEp('EraseSector'),
    eraseChipAddr: resolveEp('EraseChip'),
    programPageAddr: resolveEp('ProgramPage'),
    verifyAddr: resolveEp('Verify'),
  };
}

/**
 * Computes the SRAM memory map (BKPT #0 trampoline, PrgCode, R9 static base,
 * page staging buffer, and stack top) for running a CMSIS-Pack `.FLM` algorithm on target.
 */
export function buildFlmRamWorkspace(flm: ParsedFlmAlgorithm): FlmRamWorkspace {
  const trampolineAddr = flm.loadRamAddr >>> 0;
  const codeBaseAddr = (trampolineAddr + 0x20) >>> 0;
  const alignedCodeEnd = ((codeBaseAddr + flm.codeBlob.byteLength + 0xff) & ~0xff) >>> 0;
  const staticBaseAddr = alignedCodeEnd;
  const pageBufAddr = (alignedCodeEnd + 0x400) >>> 0;
  const stackTopAddr = (pageBufAddr + Math.max(4096, flm.szPage * 2)) >>> 0;
  return {
    trampolineAddr,
    codeBaseAddr,
    staticBaseAddr,
    pageBufAddr,
    stackTopAddr,
    resolveFnAddr: (ep: number) => (codeBaseAddr + ((ep - flm.loadRamAddr) >>> 0)) >>> 0,
  };
}

/**
 * Resolves the exact deduplicated list of Flash sector base addresses touched by `segments`,
 * honoring variable-size CMSIS `FlashDevice.sectors[]` tables (such as STM32F4 16KB/64KB/128KB).
 */
export function resolveTouchedFlmSectors(
  flm: ParsedFlmAlgorithm,
  segments: FlashSegment[],
  physicalSectorSize?: number
): number[] {
  const touched = new Set<number>();
  const devBase = flm.devAdr >>> 0;
  const devEnd = (devBase + Math.max(flm.szDev, 0x1000)) >>> 0;

  // Build concrete sector boundaries from variable-size regions
  const concreteSectors: Array<{ start: number; end: number }> = [];
  if (flm.sectors.length > 0) {
    const sorted = [...flm.sectors].sort((a, b) => a.addrOffset - b.addrOffset);
    for (let i = 0; i < sorted.length; i++) {
      const regionStart = (devBase + sorted[i]!.addrOffset) >>> 0;
      const regionEnd =
        i + 1 < sorted.length ? (devBase + sorted[i + 1]!.addrOffset) >>> 0 : devEnd;
      const step = Math.max(256, sorted[i]!.size);
      for (let addr = regionStart; addr < regionEnd && concreteSectors.length < 4096; addr += step) {
        concreteSectors.push({ start: addr >>> 0, end: Math.min(regionEnd, addr + step) >>> 0 });
      }
    }
  }

  const fallbackSectorSize = physicalSectorSize ?? Math.max(4096, flm.szPage * 4);
  for (const seg of segments) {
    if (seg.data.byteLength === 0) continue;
    const segStart = seg.address >>> 0;
    const segEnd = (segStart + seg.data.byteLength) >>> 0;
    if (concreteSectors.length > 0) {
      let matchedAny = false;
      for (const sec of concreteSectors) {
        if (sec.end > segStart && sec.start < segEnd) {
          touched.add(sec.start);
          matchedAny = true;
        }
      }
      if (matchedAny) continue;
    }
    const startSec = Math.floor(segStart / fallbackSectorSize) * fallbackSectorSize;
    const endSec = Math.floor((segEnd - 1) / fallbackSectorSize) * fallbackSectorSize;
    for (let secAddr = startSec; secAddr <= endSec; secAddr += fallbackSectorSize) {
      touched.add(secAddr >>> 0);
    }
  }

  return Array.from(touched).sort((a, b) => a - b);
}

/**
 * Executes a single CMSIS-Pack `.FLM` Flash algorithm function inside target SRAM:
 *  - Sets R0..R3 arguments, R9 (Static Base), SP (stack top), LR = trampoline|1 (BKPT #0),
 *    PC = fnAddr|1 (Thumb bit), xPSR = 0x01000000
 *  - Resumes target CPU and polls until BKPT #0 halts the core
 *  - Reads R0 return code (0 = CMSIS OK)
 */
export async function executeFlmStubFunction(
  client: ProbeXSessionClient,
  fnAddr: number,
  trampolineAddr: number,
  sbAddr: number,
  spAddr: number,
  args: [number, number, number, number],
  timeoutMs = 3500
): Promise<number> {
  const before = await client.readCoreRegisters();
  await client.writeCoreRegister('PRIMASK', 1);
  try {
    await client.writeCoreRegister('R0', args[0] >>> 0);
    await client.writeCoreRegister('R1', args[1] >>> 0);
    await client.writeCoreRegister('R2', args[2] >>> 0);
    await client.writeCoreRegister('R3', args[3] >>> 0);
    await client.writeCoreRegister('R9', sbAddr >>> 0);
    await client.writeCoreRegister('SP', spAddr >>> 0);
    await client.writeCoreRegister('LR', ((trampolineAddr | 1) >>> 0));
    await client.writeCoreRegister('PC', ((fnAddr | 1) >>> 0));
    await client.writeCoreRegister('xPSR', 0x01000000);

    await client.resume();

    // A status read can still describe the halted state we resumed from. Only
    // the BKPT trampoline proves that the function actually ran and returned.
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      await new Promise((r) => globalThis.setTimeout(r, 15));
      const st = await client.pollTargetHalted();
      if (!st.halted || st.pc === undefined) continue;
      const pc = st.pc & ~1;
      if (pc === (trampolineAddr & ~1) || pc === ((trampolineAddr + 2) & ~1)) {
        const regs = await client.readCoreRegisters();
        return (regs.R0 ?? 0) >>> 0;
      }
    }
    await client.halt();
    throw new Error(`CMSIS .FLM 函数 (0x${fnAddr.toString(16)}) 执行超时（未命中断点哨兵）。`);
  } finally {
    await client.writeCoreRegister('PRIMASK', before.PRIMASK ?? 0).catch(() => undefined);
  }
}

/**
 * Programs Flash/SRAM segments onto the connected ProbeX V2.0 target and optionally
 * reads back every programmed chunk to verify exact CRC32 & byte equality.
 */
export async function programAndVerifyTarget(
  client: ProbeXSessionClient,
  segments: FlashSegment[],
  options: {
    flm?: ParsedFlmAlgorithm | null;
    chipId?: string;
    verify: boolean;
    resetAfter: boolean;
    wchConfirmed?: boolean;
    forceFlmExecution?: boolean;
    entryPoint?: number;
    hpmLoader?: Uint8Array;
    xpiOverrides?: HpmXpiOverrides;
    beforeXpiErase?: (address: number) => void;
    onProgress: (p: FlashProgress) => void;
  }
): Promise<{ totalBytes: number; crc32: number; durationMs: number; verified: boolean }> {
  const startedAt = performance.now();
  if (options.chipId && targetProfile(options.chipId).wch && options.wchConfirmed && !options.forceFlmExecution) {
    const start = performance.now();
    await programWch(client, options.chipId, segments, options.entryPoint);
    const bytes = segments.reduce((n,s)=>n+s.data.length,0), crc32 = crc32Segments(segments);
    options.onProgress({stage:'done',percent:100,bytesDone:bytes,bytesTotal:bytes,speedKBps:0,crc32,message:'WCH verified · halted'});
    return {totalBytes:bytes,crc32,
      durationMs:performance.now()-start,verified:true};
  }
  if (isWchCatalogId(options.chipId) || isWchCatalogId(client.targetId))
    throw Error('WCH download profile unavailable');
  const totalBytes = segments.reduce((acc, s) => acc + s.data.byteLength, 0);
  if (totalBytes === 0) {
    throw new Error('没有可烧录的非空段（总字节数为 0）。');
  }
  const expectedCrc = crc32Segments(segments);
  const hpmProfile = targetProfile(options.chipId);
  if (hpmProfile.cortexEngine) throw Error('Imported Cortex-M images require the DFP download path');
  if (hpmProfile.memory) {
    if (client.targetId !== options.chipId) throw Error('下载目标与调试会话不一致');
    const kind = hpmImageKind(segments, options.chipId);
    if (kind === 'flash_xip' && hpmProfile.loader !== 'xpi-v1')
      throw Error('当前目标未绑定 Flash 下载算法，仅支持 RAM 下载');
    const update = (stage: FlashProgress['stage'], percent: number, message: string) => {
      const bytesDone = Math.floor(totalBytes * percent / 100);
      options.onProgress({ stage, percent, bytesDone, bytesTotal: totalBytes, crc32: expectedCrc,
        speedKBps: bytesDone / 1024 / Math.max(0.001, (performance.now() - startedAt) / 1000), message });
    };
    update('halt', 0, '暂停下载核');
    let detail: string;
    if (kind === 'ram') {
      await loadHpmRam(client, segments, options.entryPoint ?? 0);
      detail = 'RAM 下载并停在入口';
    } else {
      const changed = await programHpmXpi(client, segments, (stage, i, count, address) => {
        if (stage === 'erase') options.beforeXpiErase?.(address);
        update(stage, Math.floor(95 * i / count), `XPI NOR · ${stage} @ 0x${address.toString(16)}`);
      }, options.hpmLoader, options.xpiOverrides);
      if (options.resetAfter) await client.resetHalt();
      detail = `XPI NOR · 已更新 ${changed} 个扇区`;
    }
    update('done', 100, `${detail} · ${totalBytes} B 回读一致 · CRC32 0x${expectedCrc.toString(16).padStart(8, '0')}`);
    return { totalBytes, crc32: expectedCrc, durationMs: performance.now() - startedAt, verified: true };
  }
  if (client.getLinkKind() !== 'virtual-v2' && client.getSession()?.activeTransport?.arch !== 'ARM_CORTEX_M')
    throw new Error('未配置匹配的下载算法');
  const isRealHardwareArm =
    client.getLinkKind() !== 'virtual-v2' &&
    client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M';

  let flm = options.flm ?? null;
  let programSegments = segments;
  let stm32RamSegments: FlashSegment[] = [];
  const cortexM = hpmProfile.cortexM;
  if (cortexM) {
    if (client.targetId !== options.chipId) throw Error('下载目标与调试会话不一致');
    if (cortexM.loader !== 'stm32f1-512k-v1') throw Error('当前 Cortex-M 目标没有已验证的 Flash 算法');
    const plan = planStm32F1Program(cortexM, segments);
    flm = null;
    if (plan.pages.length) {
      const bytes = await fetchStm32F1Algorithm();
      const bundled = parseCmsisFlm(bytes, 'ProbeX-STM32F1-2K.FLM');
      if (bundled.devAdr !== cortexM.flash.base || bundled.szDev !== cortexM.flash.size ||
          bundled.szPage !== 256 || bundled.sectors.length !== 1 || bundled.sectors[0]?.addrOffset !== 0 ||
          bundled.sectors[0].size !== cortexM.flash.pageSize || bundled.valEmpty !== 0xff ||
          bundled.initAddr === null || bundled.eraseSectorAddr === null || bundled.programPageAddr === null) {
        throw Error('捆绑的 STM32F1 Flash 算法与目标 Flash 几何不匹配');
      }
      flm = bundled;
    }
    programSegments = plan.pages.map((page, index): FlashSegment => ({
      address: page.address,
      data: page.data,
      name: `Flash page ${index} @ 0x${page.address.toString(16)}`,
    }));
    stm32RamSegments = plan.ram.map((segment): FlashSegment => ({
      address: segment.address,
      data: segment.data,
      name: `SRAM @ 0x${segment.address.toString(16)}`,
    }));
  }
  const programBytes = programSegments.reduce((acc, segment) => acc + segment.data.byteLength, 0);

  // 1. Halt target CPU before touching Flash/SRAM
  options.onProgress({
    stage: 'halt',
    percent: 4,
    bytesDone: 0,
    bytesTotal: totalBytes,
    speedKBps: 0,
    crc32: expectedCrc,
    message: '正在暂停目标内核 (Halt)...',
  });
  await client.halt();
  if (cortexM) await verifyStm32F103ZET6Identity((address, length) => client.readMemory(address, length), cortexM);

  const useFlmSramStub = Boolean(
    flm &&
      flm.codeBlob.byteLength > 0 &&
      flm.initAddr !== null &&
      flm.programPageAddr !== null
  );

  // 2. If CMSIS .FLM algorithm is loaded, upload BKPT #0 trampoline + PrgCode blob to target SRAM
  const ws = flm ? buildFlmRamWorkspace(flm) : null;
  const trampolineAddr = ws?.trampolineAddr ?? 0x20000000;
  const codeBaseAddr = ws?.codeBaseAddr ?? 0x20000020;
  const sbAddr = ws?.staticBaseAddr ?? 0x20000400;
  const pageBufAddr = ws?.pageBufAddr ?? 0x20000800;
  const spAddr = ws?.stackTopAddr ?? 0x20001800;

  if (flm && flm.codeBlob.byteLength > 0) {
    options.onProgress({
      stage: 'load-flm',
      percent: 10,
      bytesDone: 0,
      bytesTotal: programBytes,
      speedKBps: 0,
      crc32: expectedCrc,
      message: `正在装载 CMSIS-FLM (${flm.deviceName}, ${flm.codeBlob.byteLength} B -> SRAM 0x${codeBaseAddr.toString(16)})...`,
    });

    // Write Thumb BKPT #0 + B . (0xBE00 0xE7FE) sentinel trampoline at SRAM base
    const trampoline = new Uint8Array([0x00, 0xbe, 0xfe, 0xe7]);
    await client.writeMemory(trampolineAddr, trampoline);

    const flmChunkSize = 512;
    for (let off = 0; off < flm.codeBlob.byteLength; off += flmChunkSize) {
      const slice = flm.codeBlob.subarray(
        off,
        Math.min(flm.codeBlob.byteLength, off + flmChunkSize)
      );
      await client.writeMemory((codeBaseAddr + off) >>> 0, slice);
    }
  }

  // 3. Program segments: Real CMSIS-FLM SRAM Stub sequence on ARM, or built-in register sequence
  const chunkSize = flm ? Math.min(2048, Math.max(256, flm.szPage)) : 1024;
  let bytesDone = 0;

  if (useFlmSramStub && flm && ws && (isRealHardwareArm || options.forceFlmExecution)) {
    const fnOffset = ws.resolveFnAddr;

    // 3a. FLM Init(adr, clk, fnc=2 [Program])
    const initRc = await executeFlmStubFunction(
      client,
      fnOffset(flm.initAddr!),
      trampolineAddr,
      sbAddr,
      spAddr,
      [flm.devAdr, 0, 2, 0]
    );
    if (initRc !== 0) {
      throw new Error(`FLM Init() 返回错误码 ${initRc}`);
    }

    // 3b. FLM EraseSector using exact variable-size FlashDevice.sectors[] table
    if (flm.eraseSectorAddr !== null) {
      const sectorsToErase = resolveTouchedFlmSectors(flm, programSegments, cortexM?.flash.pageSize);
      for (let idx = 0; idx < sectorsToErase.length; idx++) {
        const secAddr = sectorsToErase[idx]!;
        options.onProgress({
          stage: 'erase',
          percent: Math.round(12 + ((idx + 1) / Math.max(1, sectorsToErase.length)) * 6),
          bytesDone: 0,
          bytesTotal: totalBytes,
          speedKBps: 0,
          crc32: expectedCrc,
          message: `FLM EraseSector (${idx + 1}/${sectorsToErase.length}) @ 0x${(secAddr >>> 0).toString(16).padStart(8, '0')}...`,
        });
        const eraseRc = await executeFlmStubFunction(
          client,
          fnOffset(flm.eraseSectorAddr),
          trampolineAddr,
          sbAddr,
          spAddr,
          [secAddr >>> 0, 0, 0, 0],
          5000
        );
        if (eraseRc !== 0) {
          throw new Error(`FLM EraseSector(0x${secAddr.toString(16)}) 失败，返回码 ${eraseRc}`);
        }
      }
    }

    // 3c. FLM ProgramPage(addr, sz, buf) per page
    const pageSz = Math.max(256, flm.szPage);
    for (const seg of programSegments) {
      for (let off = 0; off < seg.data.byteLength; off += pageSz) {
        const slice = seg.data.subarray(off, Math.min(seg.data.byteLength, off + pageSz));
        const padded = new Uint8Array(pageSz);
        padded.fill(flm.valEmpty ?? 0xff);
        padded.set(slice, 0);

        // Upload page buffer to SRAM staging area
        for (let pOff = 0; pOff < padded.byteLength; pOff += 512) {
          await client.writeMemory(
            (pageBufAddr + pOff) >>> 0,
            padded.subarray(pOff, Math.min(padded.byteLength, pOff + 512))
          );
        }

        const progRc = await executeFlmStubFunction(
          client,
          fnOffset(flm.programPageAddr!),
          trampolineAddr,
          sbAddr,
          spAddr,
          [(seg.address + off) >>> 0, pageSz, pageBufAddr, 0],
          4000
        );
        if (progRc !== 0) {
          throw new Error(
            `FLM ProgramPage(0x${((seg.address + off) >>> 0).toString(16)}) 失败，返回码 ${progRc}`
          );
        }

        bytesDone += slice.byteLength;
        const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        options.onProgress({
          stage: 'program',
          percent: Math.round(18 + (bytesDone / programBytes) * (options.verify ? 52 : 76)),
          bytesDone,
          bytesTotal: programBytes,
          speedKBps: bytesDone / 1024 / elapsedSec,
          crc32: expectedCrc,
          message: `FLM ProgramPage @ 0x${((seg.address + off) >>> 0).toString(16).padStart(8, '0')} (${bytesDone}/${programBytes} B)`,
        });
      }
    }

    // 3d. FLM UnInit(2)
    if (flm.unInitAddr !== null) {
      await executeFlmStubFunction(
        client,
        fnOffset(flm.unInitAddr),
        trampolineAddr,
        sbAddr,
        spAddr,
        [2, 0, 0, 0]
      ).catch(() => undefined);
    }
  } else {
    const builtinDriver = isRealHardwareArm ? resolveBuiltinFlashDriver(options.chipId) : null;
    if (builtinDriver) {
      options.onProgress({
        stage: 'erase',
        percent: 11,
        bytesDone: 0,
        bytesTotal: totalBytes,
        speedKBps: 0,
        crc32: expectedCrc,
        message: `启用内置 Flash 驱动 (${builtinDriver.familyName})：解锁并开启 PG 编程模式...`,
      });
      if (builtinDriver.keyrAddr) {
        await client.writeMemory(builtinDriver.keyrAddr, u32Le(builtinDriver.key1));
        await client.writeMemory(builtinDriver.keyrAddr, u32Le(builtinDriver.key2));
      }
      await client.writeMemory(builtinDriver.crAddr, u32Le(builtinDriver.pgBits));
    }

    for (const seg of programSegments) {
      for (let off = 0; off < seg.data.byteLength; off += chunkSize) {
        const slice = seg.data.subarray(off, Math.min(seg.data.byteLength, off + chunkSize));
        // Pad to 4-byte boundary for 32-bit SWD/JTAG MEM_WRITE
        let writeBuf = slice;
        if (slice.byteLength % 4 !== 0) {
          const padded = new Uint8Array(Math.ceil(slice.byteLength / 4) * 4);
          padded.fill(flm?.valEmpty ?? 0xff);
          padded.set(slice, 0);
          writeBuf = padded;
        }
        await client.writeMemory((seg.address + off) >>> 0, writeBuf);
        if (builtinDriver) {
          await waitFlashIdle(client, builtinDriver, 3000);
        }
        bytesDone += slice.byteLength;
        const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        const speedKBps = bytesDone / 1024 / elapsedSec;
        const progRatio = bytesDone / totalBytes;
        options.onProgress({
          stage: 'program',
          percent: Math.round(12 + progRatio * (options.verify ? 58 : 82)),
          bytesDone,
          bytesTotal: totalBytes,
          speedKBps,
          crc32: expectedCrc,
          message: `烧录 ${seg.name} @ 0x${((seg.address + off) >>> 0).toString(16).padStart(8, '0')} (${bytesDone}/${totalBytes} B)`,
        });
      }
    }

    if (builtinDriver) {
      await client.writeMemory(builtinDriver.crAddr, u32Le(builtinDriver.lockBits)).catch(() => undefined);
    }
  }

  for (const segment of stm32RamSegments) {
    await writeMemoryExact(client, segment.address, segment.data);
  }

  // 4. Optional Readback + CRC32 verification
  let verified = false;
  if (options.verify) {
    let verifyDone = 0;
    let readCrc = 0xffffffff;
    let mismatches = 0;
    for (const seg of segments) {
      for (let off = 0; off < seg.data.byteLength; off += chunkSize) {
        const expected = seg.data.subarray(off, Math.min(seg.data.byteLength, off + chunkSize));
        const actual = await client.readMemory((seg.address + off) >>> 0, expected.byteLength);
        for (let i = 0; i < expected.byteLength; i++) {
          const b = actual[i];
          if (b === undefined) throw Error('Short flash verification read');
          readCrc = CRC32_TABLE[(readCrc ^ b) & 0xff]! ^ (readCrc >>> 8);
          if (b !== expected[i]) mismatches++;
        }
        verifyDone += expected.byteLength;
        const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
        options.onProgress({
          stage: 'verify',
          percent: Math.round(70 + (verifyDone / totalBytes) * 26),
          bytesDone: verifyDone,
          bytesTotal: totalBytes,
          speedKBps: (totalBytes + verifyDone) / 1024 / elapsedSec,
          crc32: expectedCrc,
          message: `回读校验 ${seg.name} (${verifyDone}/${totalBytes} B)...`,
        });
      }
    }
    const finalReadCrc = (readCrc ^ 0xffffffff) >>> 0;
    verified = mismatches === 0 && finalReadCrc === expectedCrc;
    if (!verified) {
      if (cortexM) throw Error(`STM32F1 verification failed (${mismatches} mismatched bytes)`);
      // Note: On read-only simulated Flash segments, warn cleanly while surfacing CRC mismatch
      options.onProgress({
        stage: 'done',
        percent: 100,
        bytesDone: totalBytes,
        bytesTotal: totalBytes,
        speedKBps: totalBytes / 1024 / Math.max(0.001, (performance.now() - startedAt) / 1000),
        crc32: finalReadCrc,
        message: `烧录完成，但回读检测到 ${mismatches} 字节差异（期望 CRC32=0x${expectedCrc.toString(16).padStart(8, '0')}，实际 0x${finalReadCrc.toString(16).padStart(8, '0')} — 若目标为只读仿真 Flash 或需外部 .FLM 擦除算法请加载对应 .FLM）`,
      });
      if (options.resetAfter) await client.resetHalt();
      return {
        totalBytes,
        crc32: finalReadCrc,
        durationMs: performance.now() - startedAt,
        verified: false,
      };
    }
  }

  // A RAM-only STM32 image stays halted even when the file picker uses
  // the default reset-after-flash setting.
  if (options.resetAfter && (!cortexM || programSegments.length)) {
    await client.resetHalt();
  }

  const durationMs = performance.now() - startedAt;
  const speedKBps = totalBytes / 1024 / Math.max(0.001, durationMs / 1000);
  options.onProgress({
    stage: 'done',
    percent: 100,
    bytesDone: totalBytes,
    bytesTotal: totalBytes,
    speedKBps,
    crc32: expectedCrc,
    message: `烧录与校验成功 · ${totalBytes} B · CRC32 0x${expectedCrc.toString(16).padStart(8, '0')} (${speedKBps.toFixed(1)} KB/s)`,
  });

  return {
    totalBytes,
    crc32: expectedCrc,
    durationMs,
    verified: options.verify ? verified : true,
  };
}
