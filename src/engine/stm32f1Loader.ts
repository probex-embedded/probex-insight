// SPDX-License-Identifier: BSD-3-Clause
import type { CortexMProfile } from './targetProfile';

export interface Stm32F1Segment {
  address: number;
  data: Uint8Array;
}

export interface Stm32F1ProgramPlan {
  /** Full erase pages with erased bytes already filled in. */
  pages: Stm32F1Segment[];
  ram: Stm32F1Segment[];
}

// ProbeX-STM32F1-2K.FLM from probex-host-tools desktop/assets/stm32f1-flash.
// The same image is selected by the host tools for ST device IDs 0x414/0x418/0x428.
const ALGORITHM_URL = '/loaders/stm32f1/ProbeX-STM32F1-2K.FLM';
const ALGORITHM_SIZE = 6216;
const ALGORITHM_SHA256 = 'b1f6bd032e4be3edccc3bca9cc0c8b1a1dba4a962058afce6dfbb68fd4225b87';

const DBGMCU_IDCODE = 0xe004_2000;
const FLASH_SIZE_REGISTER = 0x1fff_f7e0;

function isInside(base: number, size: number, address: number, length: number) {
  return Number.isSafeInteger(address) && Number.isSafeInteger(length) && length > 0 &&
    address >= base && address + length <= base + size;
}

function overlaps(a: Stm32F1Segment, b: Stm32F1Segment) {
  return a.address < b.address + b.data.byteLength &&
    b.address < a.address + a.data.byteLength;
}

/**
 * Turns loadable ELF segments into whole Flash erase pages and SRAM writes.
 * This runs before the target is halted or any Flash page is erased, so an
 * image that crosses the Flash boundary cannot cause a partial update.
 */
export function planStm32F1Program(
  profile: CortexMProfile,
  segments: readonly Stm32F1Segment[],
): Stm32F1ProgramPlan {
  if (!segments.length) throw new Error('The image has no loadable data');
  const { flash, ram } = profile;
  const flashSegments: Stm32F1Segment[] = [];
  const ramSegments: Stm32F1Segment[] = [];

  for (const segment of segments) {
    const length = segment.data.byteLength;
    if (length === 0) continue;
    if (isInside(flash.base, flash.size, segment.address, length)) flashSegments.push(segment);
    else if (isInside(ram.base, ram.size, segment.address, length)) ramSegments.push(segment);
    else {
      throw new Error(
        `Segment 0x${segment.address.toString(16)}+0x${length.toString(16)} is outside the STM32F103ZET6 Flash and SRAM ranges`,
      );
    }
  }
  if (!flashSegments.length && !ramSegments.length) throw new Error('The image has no loadable data');

  const sortedFlash = [...flashSegments].sort((a, b) => a.address - b.address);
  for (let i = 1; i < sortedFlash.length; i++) {
    if (overlaps(sortedFlash[i - 1]!, sortedFlash[i]!)) {
      throw new Error('Overlapping Flash segments are not valid programming input');
    }
  }
  const sortedRam = [...ramSegments].sort((a, b) => a.address - b.address);
  for (let i = 1; i < sortedRam.length; i++) {
    if (overlaps(sortedRam[i - 1]!, sortedRam[i]!)) {
      throw new Error('Overlapping SRAM segments are not valid programming input');
    }
  }

  const pages = new Map<number, Uint8Array>();
  for (const segment of sortedFlash) {
    const first = Math.floor((segment.address - flash.base) / flash.pageSize) * flash.pageSize + flash.base;
    const last = segment.address + segment.data.byteLength - 1;
    for (let page = first; page <= last; page += flash.pageSize) {
      let data = pages.get(page);
      if (!data) {
        data = new Uint8Array(flash.pageSize);
        data.fill(0xff);
        pages.set(page, data);
      }
      const copyStart = Math.max(segment.address, page);
      const copyEnd = Math.min(segment.address + segment.data.byteLength, page + flash.pageSize);
      if (copyEnd > copyStart) {
        data.set(
          segment.data.subarray(copyStart - segment.address, copyEnd - segment.address),
          copyStart - page,
        );
      }
    }
  }

  return {
    pages: [...pages.entries()].sort(([a], [b]) => a - b).map(([address, data]) => ({ address, data })),
    ram: sortedRam,
  };
}

/**
 * Verify the attached MCU before touching its option bytes or Flash. The STM32
 * SW-DP ID is shared by several families and cannot qualify a part by itself.
 */
export async function verifyStm32F103ZET6Identity(
  readMemory: (address: number, length: number) => Promise<Uint8Array>,
  profile: CortexMProfile,
): Promise<void> {
  const idcode = await readMemory(DBGMCU_IDCODE, 4);
  if (idcode.byteLength !== 4) throw new Error('Short DBGMCU_IDCODE read');
  const device = new DataView(idcode.buffer, idcode.byteOffset, 4).getUint32(0, true) & 0xfff;
  if (device !== profile.identity.deviceId) {
    throw new Error(
      `Attached device ID 0x${device.toString(16)} is not STM32F103 high-density (0x${profile.identity.deviceId.toString(16)})`,
    );
  }
  const size = await readMemory(FLASH_SIZE_REGISTER, 2);
  if (size.byteLength !== 2) throw new Error('Short Flash size register read');
  const sizeKb = new DataView(size.buffer, size.byteOffset, 2).getUint16(0, true);
  if (sizeKb * 1024 !== profile.flash.size) {
    throw new Error(
      `Attached part reports ${sizeKb} KiB Flash; the STM32F103ZET6 profile requires ${profile.flash.size / 1024} KiB`,
    );
  }
}

export async function fetchStm32F1Algorithm(fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const response = await fetcher(ALGORITHM_URL);
  if (!response.ok) throw new Error(`Unable to load the STM32F1 Flash algorithm (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== ALGORITHM_SIZE) {
    throw new Error(`STM32F1 Flash algorithm size mismatch: ${bytes.byteLength}/${ALGORITHM_SIZE}`);
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  if (actual !== ALGORITHM_SHA256) throw new Error('STM32F1 Flash algorithm failed its integrity check');
  return bytes;
}
