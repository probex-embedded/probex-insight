// SPDX-License-Identifier: BSD-3-Clause
import { planFlash } from './flashMap';
import { findChipById } from './chipDatabase';
import { targetProfile, xpiReferenceTarget, type XpiBankConfig } from './targetProfile';
import { ramPolicy } from './targetMemory';
import type { FlashSegment } from './flashProgrammer';
import type { ProbeXSessionClient } from './probexClient';
import { deviceCapabilities } from './deviceCapabilities';

export const XPI_BASE = 0x80000000;
export const XPI_SIZE = 0x100000;
export const SECTOR_SIZE = 4096;

export interface HpmXpiFlashOptions {
  readonly header: 0xfcf90001 | 0xfcf90002;
  readonly opt0: number;
  readonly opt1: number;
}

export type XpiController = 'xpi0' | 'xpi1';
export type HpmXpiOverrides = Partial<Record<XpiController, HpmXpiFlashOptions>> & {
  // A damaged saved selection must never silently enable a different window.
  enabled?: XpiController | 'xpi0_hybrid' | 'both' | 'none';
};

export function defaultXpiWindows(banks?: readonly XpiBankConfig[]) {
  return banks?.some(b => b.name === 'xpi0_hybrid') ? 'both' : 'xpi0';
}

export function validateXpiSelection(banks: readonly XpiBankConfig[], overrides: HpmXpiOverrides) {
  const enabled = overrides.enabled === undefined ? defaultXpiWindows(banks) : overrides.enabled;
  if ((enabled === 'both' ? banks.length !== 2 : !banks.some(b => b.name === enabled)) ||
      (overrides.xpi1 !== undefined && !banks.some(b => b.name === 'xpi1'))) {
    throw Error('Invalid XPI selection or secondary options for this target');
  }
  return enabled;
}

export function xpiWindowLabel(name: string) {
  return name === 'xpi0_hybrid' ? 'XPI0 Hybrid' : name.toUpperCase();
}

export function normalizeXpiFlashOptions(raw: {
  header: number;
  opt0: number;
  opt1: number;
}): HpmXpiFlashOptions {
  if (raw.header !== 0xfcf90001 && raw.header !== 0xfcf90002) {
    throw new Error('XPI header must be 0xFCF90001 (1 word) or 0xFCF90002 (2 words)');
  }
  const opt0 = raw.opt0 >>> 0;
  const opt1 = raw.header === 0xfcf90002 ? raw.opt1 >>> 0 : 0;
  if (!Number.isInteger(raw.opt0) || raw.opt0 < 0 || raw.opt0 > 0xffffffff) {
    throw new Error('XPI option0 must be a 32-bit unsigned integer');
  }
  if (raw.header === 0xfcf90002 && (!Number.isInteger(raw.opt1) || raw.opt1 < 0 || raw.opt1 > 0xffffffff)) {
    throw new Error('XPI option1 must be a 32-bit unsigned integer');
  }
  return { header: raw.header, opt0, opt1 };
}

const LOADABLE_RAM_REGIONS = new Set(['ILM', 'DLM', 'AHB', 'RAM', 'AXI', 'Shared']);
const UNCONFIGURED_XPI_WINDOW = 0x2000000;

export function isHpmLoadableRam(address: number, length: number, chip = xpiReferenceTarget) {
  const region = ramPolicy(chip, address, length);
  return !!region && LOADABLE_RAM_REGIONS.has(region.name);
}

export function checkHpmTarget(client: ProbeXSessionClient): void {
  if (!deviceCapabilities(client.targetId, client.getSession(), client.getActiveCoreIndex()).canDownload) {
    throw new Error('固件下载需要匹配的目标、复位和 FENCE.I 能力、RISC-V JTAG/cJTAG 和 hart 0，且采样已停止。');
  }
}

function bankStaticLimit(chip: string, bank: XpiBankConfig): number {
  const device = findChipById(chip);
  if (device?.category === 'board' && device.flashSizeKB > 0 && bank.flashBase === device.flashBase) {
    return Math.min(bank.length, device.flashSizeKB * 1024);
  }
  return bank.length;
}

export function findXpiBankForRange(chip: string, address: number, end: number): XpiBankConfig | undefined {
  const banks = targetProfile(chip).xpiBanks;
  if (!banks?.length) return undefined;
  return banks.find((bank) => address >= bank.flashBase && end <= bank.flashBase + bankStaticLimit(chip, bank));
}

function validateSegments(segments: FlashSegment[]): FlashSegment[] {
  const sorted = [...segments].sort((a, b) => a.address - b.address);
  let previousEnd = 0;
  for (const { address, data } of sorted) {
    const end = address + data.length;
    if (!Number.isSafeInteger(address) || address < 0 || !data.length || end > 0x100000000 || address < previousEnd) {
      throw new Error('Invalid or overlapping segments');
    }
    previousEnd = end;
  }
  if (!sorted.length) throw new Error('Empty image');
  return sorted;
}

// Resolve the explicit XPI bank whose declared address window contains the entire image.
// Never guess controller base or option words from an address or shared JTAG IDCODE.
export function resolveXpiBank(chip: string, segments: FlashSegment[]): XpiBankConfig {
  const sorted = validateSegments(segments);
  const banks = targetProfile(chip).xpiBanks;
  if (!banks?.length) throw new Error('当前目标未配置 XPI Flash 控制器参数，仅支持 RAM 下载');
  let selected: XpiBankConfig | undefined;
  for (const { address, data } of sorted) {
    const bank = findXpiBankForRange(chip, address, address + data.length);
    if (!bank || (selected && selected !== bank)) {
      throw new Error('Invalid mixed or out-of-range image');
    }
    selected = bank;
  }
  if (!selected) throw new Error('Empty image');
  return selected;
}

// Validate the entire physical load map before halting the target or writing a byte.
export function hpmImageKind(segments: FlashSegment[], chip = xpiReferenceTarget, overrides?: HpmXpiOverrides): 'ram' | 'flash_xip' {
  const sorted = validateSegments(segments);
  const profile = targetProfile(chip);
  const device = findChipById(chip);
  const fallbackBase = device?.flashBase ?? XPI_BASE;
  const fallbackSize = (device?.flashSizeKB ?? 0) * 1024 || UNCONFIGURED_XPI_WINDOW;
  let kind: 'ram' | 'flash_xip' | undefined;
  const controllers = new Map<number, XpiBankConfig>();
  for (const { address, data } of sorted) {
    const end = address + data.length;
    let next: 'ram' | 'flash_xip' | undefined;
    if (profile.xpiBanks?.length) {
      const matched = findXpiBankForRange(chip, address, end);
      if (matched) {
        const prior = controllers.get(matched.controllerBase);
        if (prior && prior !== matched) throw new Error('Invalid mixed or out-of-range image');
        controllers.set(matched.controllerBase, matched);
        next = 'flash_xip';
      } else if (isHpmLoadableRam(address, end - address, chip)) {
        next = 'ram';
      }
    } else if (isHpmLoadableRam(address, end - address, chip)) {
      next = 'ram';
    } else if (fallbackSize > 0 && address >= fallbackBase && end <= fallbackBase + fallbackSize) {
      next = 'flash_xip';
    }
    if (!next || (kind && kind !== next)) throw new Error('Invalid mixed or out-of-range image');
    kind = next;
  }
  if (!kind) throw new Error('Empty image');
  // Callers inspecting raw addresses can omit overrides. Download preview and
  // execution always supply a selection, including the default empty profile.
  if (kind === 'flash_xip' && overrides && profile.xpiBanks?.length) {
    const banks = profile.xpiBanks;
    const enabled = validateXpiSelection(banks, overrides);
    for (const bank of controllers.values()) {
      if (enabled !== 'both' && enabled !== bank.name) {
        throw Error(`${xpiWindowLabel(bank.name)} 未启用，请在目标设备的 XPI Flash 参数中勾选后再烧录。`);
      }
    }
  }
  return kind;
}

function effectiveXpiBank(bank: XpiBankConfig, overrides: HpmXpiOverrides) {
  const option = bank.name === 'xpi0_hybrid' ? overrides.xpi0
    : bank.name === 'xpi0' || bank.name === 'xpi1' ? overrides[bank.name] : undefined;
  return option ? { ...bank, ...normalizeXpiFlashOptions(option) } : bank;
}

export function xpiPreview(chip: string, segments: FlashSegment[], overrides: HpmXpiOverrides = {}) {
  const used = new Set(segments.map(s => findXpiBankForRange(chip, s.address, s.address + s.data.length)));
  return Array.from(used, bank => {
    if (!bank) throw Error('Missing XPI bank configuration');
    const { name, header, opt0, opt1 } = effectiveXpiBank(bank, overrides);
    const words = header === 0xfcf90001 ? [header, opt0] : [header, opt0, opt1];
    return xpiWindowLabel(name) + ' ' + words.map(w => '0x' + w.toString(16).padStart(8, '0')).join(' / ');
  }).join(' · ');
}

export function checkBytes(expected: Uint8Array, actual: Uint8Array, address: number): void {
  if (actual.length !== expected.length) throw new Error('XPI readback length mismatch');
  const i = expected.findIndex((b, idx) => b !== actual[idx]);
  if (i >= 0) throw new Error(`XPI mismatch @ 0x${(address + i).toString(16)}: expected ${expected[i]}, got ${actual[i]}`);
}

function usesProgbufMemory(client: ProbeXSessionClient): boolean {
  return Boolean(
    client.getSession()?.activeTransport?.rv?.progbufMethod &&
      typeof client.readProgbuf === 'function' &&
      typeof client.writeProgbuf === 'function',
  );
}

async function readCpuLocalRam(client: ProbeXSessionClient, address: number, length: number): Promise<Uint8Array> {
  const bytes = await (usesProgbufMemory(client) ? client.readProgbuf(address, length) : client.readMemory(address, length));
  if (bytes.length !== length) throw Error(`Short XPI RAM read at 0x${address.toString(16)}: ${bytes.length}/${length}`);
  return bytes;
}

function writeCpuLocalRam(client: ProbeXSessionClient, address: number, data: Uint8Array): Promise<void> {
  return usesProgbufMemory(client) ? client.writeProgbuf(address, data) : client.writeMemory(address, data);
}

export function checkHpmRamEntry(chip: string, segments: FlashSegment[], entry: number) {
  if (
    hpmImageKind(segments, chip) !== 'ram' ||
    !Number.isInteger(entry) ||
    entry & 1 ||
    !segments.some(
      (s) => s.address <= entry && entry + 2 <= s.address + s.data.length && ramPolicy(chip, entry, 2)?.name === 'ILM',
    )
  ) {
    throw new Error('XPI invalid ILM entry');
  }
}

export async function loadHpmRam(client: ProbeXSessionClient, segments: FlashSegment[], entry: number) {
  checkHpmTarget(client);
  checkHpmRamEntry(client.targetId, segments, entry);
  await client.resetHalt();
  for (const { address, data } of segments) {
    await writeCpuLocalRam(client, address, data);
    checkBytes(data, await readCpuLocalRam(client, address, data.length), address);
  }
  await client.fenceI();
  await client.writeCoreRegister('pc', entry);
  if ((await client.pollTargetHalted()).pc !== entry) throw new Error('Failed to set RAM entry PC');
}

// ProbeX unified position-independent RV32 XPI NOR flashloader (hpm_xpi_flash.bin).
// Common Core-0 ILM RAM layout across all HPMicro SoCs:
//   0x0000..0x1050 (4,176 B): loader image + function table
//   0x1050..0x40E0 (12,432 B): workspace buffer
//   0x40E0..0x50A0 (4,032 B): loader stack (sp = 0x5090)
const LOADER_SHA = '2293508c0693867bcba9170ac9d3fd10bee033082cf8e635ef52334fb6d71fdf';
const WORK = 0x1050;
const WORK_END = 0x40e0;
const WORK_SIZE = WORK_END - WORK;
const STACK = 0x5090;
const ILM_BYTES = 0x50a0;
const DCSR = 0x7b0, DPC = 0x7b1, MSTATUS = 0x300;
const A0 = 0x100a, RA = 0x1001, SP = 0x1002;
const entry = { init: 0, erase: 6, program: 12, read: 18, info: 24, deinit: 36 };

export async function verifiedHpmLoader(image?: Uint8Array): Promise<Uint8Array> {
  if (!image) {
    const response = await fetch('/loaders/hpm_xpi_flash.bin');
    if (!response.ok) throw new Error('Cannot load HPM XPI flashloader');
    image = new Uint8Array(await response.arrayBuffer());
  }
  const bytes = new Uint8Array(image);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  if (hash !== LOADER_SHA || bytes.length !== WORK) throw new Error('HPM XPI flashloader integrity check failed');
  return bytes;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function hpmSectors(
  segments: FlashSegment[],
  chip = xpiReferenceTarget,
  sectorSize = SECTOR_SIZE,
): number[] {
  if (!isPowerOfTwo(sectorSize)) throw new Error(`Invalid XPI sector size: ${sectorSize}`);
  if (hpmImageKind(segments, chip) !== 'flash_xip') throw Error('Not an XPI image');
  const sectors = new Set<number>();
  for (const { address, data } of segments) {
    const bank = findXpiBankForRange(chip, address, address + data.length);
    if (!bank) throw Error('Invalid mixed or out-of-range image');
    const startOffset = address - bank.flashBase;
    const endOffset = startOffset + data.length;
    if (Math.ceil(endOffset / sectorSize) * sectorSize > bankStaticLimit(chip, bank))
      throw Error('XPI erase sector exceeds the selected bank');
    for (let offset = startOffset - (startOffset % sectorSize); offset < endOffset; offset += sectorSize) {
      sectors.add(bank.flashBase + offset);
    }
  }
  return [...sectors].sort((a, b) => a - b);
}

// ELF holes and bytes outside the payload belong to the original sector.
export function overlaySector(base: number, before: Uint8Array, segments: FlashSegment[]): Uint8Array {
  const after = new Uint8Array(before);
  for (const { address, data } of segments) {
    const lo = Math.max(address, base);
    const hi = Math.min(address + data.length, base + after.length);
    if (hi > lo) after.set(data.subarray(lo - address, hi - address), lo - base);
  }
  return after;
}

type XpiProgress = (stage: 'erase' | 'program' | 'verify', sector: number, count: number, address: number) => void;

// A failed request after RESUME may leave the CPU inside a NOR operation.
// Its ILM code, stack and the NOR must remain untouched until recovery.
export class XpiExecutionUnknown extends Error {}

export async function programHpmXpi(
  client: ProbeXSessionClient,
  segments: FlashSegment[],
  progress: XpiProgress,
  image?: Uint8Array,
  xpiOverrides: HpmXpiOverrides = {},
  beforeSector?: (base: number, before: Uint8Array, after: Uint8Array) => void,
): Promise<number> {
  checkHpmTarget(client);
  const chip = client.targetId;
  segments = validateSegments(segments);
  if (hpmImageKind(segments, chip, xpiOverrides) !== 'flash_xip') throw Error('Not an XPI image');
  const banks = targetProfile(chip).xpiBanks;
  if (!banks?.length) throw Error('Missing XPI bank configuration');
  const groups = new Map<XpiBankConfig, FlashSegment[]>();
  const first = findXpiBankForRange(chip, segments[0]!.address, segments[0]!.address + segments[0]!.data.length);
  if (first && segments.every(s => findXpiBankForRange(chip, s.address, s.address + s.data.length) === first)) {
    groups.set(first, segments);
  } else {
    const pieces = await planFlash(
      banks.map(b => [b.flashBase, bankStaticLimit(chip, b), b.flashBase]),
      segments.map(s => [s.address, s.data.length]),
    );
    for (const { bank, input, offset, length } of pieces) {
      const target = banks[bank]!;
      const src = segments[input]!;
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target)!.push({ ...src, address: src.address + offset, data: src.data.subarray(offset, offset + length) });
    }
  }
  const jobs = [...groups].map(([bank, parts]) => ({ bank: effectiveXpiBank(bank, xpiOverrides), parts }));
  if (!jobs.length) throw Error('Empty XPI plan');
  let bank = jobs[0]!.bank;
  if (client.hasRvTriggers()) throw new Error('XPI 算法使用 ILM 和工作栈，请先停用硬件断点和观察点。');
  const loader = await verifiedHpmLoader(image);
  await client.halt();
  const regs = [DCSR, MSTATUS, DPC, ...Array.from({ length: 31 }, (_, i) => RA + i)];
  const saved = await client.readRv32Registers(regs);
  if (saved.length !== regs.length) throw Error('Incomplete XPI register backup');
  const ilm = await readCpuLocalRam(client, 0, ILM_BYTES);
  let executing = false;

  async function call(name: keyof typeof entry, ...args: number[]) {
    const pc = entry[name];
    const callArgs = name === 'deinit' ? args : [bank.flashBase, ...args];
    const parameters: [number, number][] = callArgs.map((arg, i) => [A0 + i, arg >>> 0]);
    await client.writeRv32Registers([...parameters, [RA, pc + 4], [SP, STACK], [DPC, pc]]);
    executing = true;
    await client.resume();
    const deadline = performance.now() + 60000;
    for (;;) {
      const state = await client.pollTargetHalted();
      if (state.halted) {
        const [dcsr, result] = await client.readRv32Registers([DCSR, A0]);
        if (dcsr === undefined || result === undefined || state.pc !== pc + 4 || ((dcsr >>> 6) & 7) !== 1) {
          throw new Error(`XPI ${name}: expected ebreak at 0x${(pc + 4).toString(16)}, pc=0x${state.pc?.toString(16)}`);
        }
        executing = false;
        if (result) throw new Error(`XPI ${name} returned 0x${result.toString(16)}`);
        return;
      }
      if (performance.now() >= deadline) throw new Error(`XPI ${name} timed out, completion unknown`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  async function readFlashRange(offset: number, size: number, chunkSize: number): Promise<Uint8Array> {
    if (size <= chunkSize) {
      await call('read', WORK, offset, size);
      return readCpuLocalRam(client, WORK, size);
    }
    const out = new Uint8Array(size);
    for (let pos = 0; pos < size; pos += chunkSize) {
      const len = Math.min(chunkSize, size - pos);
      await call('read', WORK, offset + pos, len);
      out.set(await readCpuLocalRam(client, WORK, len), pos);
    }
    return out;
  }

  async function programFlashRange(offset: number, data: Uint8Array, chunkSize: number): Promise<void> {
    for (let pos = 0; pos < data.length; pos += chunkSize) {
      const chunk = data.subarray(pos, Math.min(pos + chunkSize, data.length));
      await writeCpuLocalRam(client, WORK, chunk);
      await call('program', offset + pos, WORK, chunk.length);
    }
  }

  // A missing EBREAK leaves the loader potentially running. Never deinit
  // or restore its code in that state. Keep both errors if cleanup fails.
  async function withCleanup(run: () => Promise<void>, cleanup: () => Promise<void>) {
    try {
      await run();
    } catch (failure) {
      if (!executing) {
        try {
          await cleanup();
        } catch (secondary) {
          throw Error(`${failure}; XPI cleanup failed: ${secondary}`, { cause: secondary });
        }
      }
      throw failure;
    }
    await cleanup();
  }

  let changed = 0;
  await withCleanup(async () => {
    await writeCpuLocalRam(client, 0, loader);
    checkBytes(loader, await readCpuLocalRam(client, 0, loader.length), 0);
    await client.fenceI();
    // Machine mode, EBREAK enters debug, no step, interrupts or MPRV.
    await client.writeRv32Registers([[DCSR, (saved[0]! & ~7) | 0xb003], [MSTATUS, saved[1]! & ~0x2000f]]);
    const [dcsr, status] = await client.readRv32Registers([DCSR, MSTATUS]);
    if (dcsr === undefined || status === undefined || (dcsr & 0x8007) !== 0x8003 || (status & 0x2000f)) {
      throw new Error('XPI debug setup failed');
    }
    type Geometry = { totalSize: number; pageSize: number; sectorSize: number };
    const probed = new Map<number, Geometry>();
    let done = 0;
    let count = 0;
    // The unified loader holds one NOR context. Probe all used controllers
    // before the first erase, then reinitialize and verify each in turn.
    const visit = async (job: typeof jobs[number], probeOnly: boolean) => {
      bank = job.bank;
      const parts = job.parts;
      await withCleanup(async () => {
        await call('init', bank.header, bank.opt0, bank.opt1, bank.controllerBase);
        await call('info', WORK);
        const info = await readCpuLocalRam(client, WORK, 16);
        const dv = new DataView(info.buffer, info.byteOffset);
        const totalSize = dv.getUint32(0, true);
        const pageSize = dv.getUint32(4, true);
        const sectorSize = dv.getUint32(8, true);
        if (
          totalSize === 0 || bank.flashBase + totalSize > 0x1_0000_0000 ||
          !isPowerOfTwo(pageSize) ||
          !isPowerOfTwo(sectorSize) ||
          sectorSize < pageSize || sectorSize > bankStaticLimit(chip, bank) ||
          totalSize % sectorSize !== 0 ||
          pageSize > WORK_SIZE
        ) {
          throw new Error(`Unexpected XPI geometry: size=${totalSize}, page=${pageSize}, sector=${sectorSize}`);
        }
        for (const { address, data } of parts) {
          if (address < bank.flashBase || address + data.length > bank.flashBase + totalSize) {
            throw new Error(
              `Image exceeds probed XPI flash size (${totalSize} B @ 0x${bank.flashBase.toString(16)})`,
            );
          }
        }
        const chunkSize = Math.min(sectorSize, Math.floor(WORK_SIZE / pageSize) * pageSize);
        const sectors = hpmSectors(parts, chip, sectorSize);
        const prior = probed.get(bank.flashBase);
        if (prior && (prior.totalSize !== totalSize || prior.pageSize !== pageSize || prior.sectorSize !== sectorSize))
          throw Error('XPI geometry changed after preflight');
        if (!prior) {
          probed.set(bank.flashBase, { totalSize, pageSize, sectorSize });
          count += sectors.length;
        }
        if (probeOnly) return;
        const blank = new Uint8Array(sectorSize).fill(0xff);
        for (const base of sectors) {
          const offset = base - bank.flashBase;
          const before = await readFlashRange(offset, sectorSize, chunkSize);
          const after = overlaySector(base, before, parts);
          beforeSector?.(base, before, after);
          if (after.some((b, j) => b !== before[j])) {
            progress('erase', done, count, base);
            await call('erase', offset, sectorSize);
            checkBytes(blank, await readFlashRange(offset, sectorSize, chunkSize), base);
            if (after.some((b) => b !== 0xff)) {
              progress('program', done, count, base);
              await programFlashRange(offset, after, chunkSize);
            }
            checkBytes(after, await readFlashRange(offset, sectorSize, chunkSize), base);
            changed++;
          }
          progress('verify', ++done, count, base);
        }
      }, () => call('deinit'));
    };
    if (jobs.length > 1) for (const job of jobs) await visit(job, true);
    for (const job of jobs) await visit(job, false);
  }, async () => {
    await writeCpuLocalRam(client, 0, ilm);
    await client.fenceI();
    await client.writeRv32Registers(regs.map((r, i) => [r, saved[i]!]));
    checkBytes(ilm, await readCpuLocalRam(client, 0, ilm.length), 0);
    const restored = await client.readRv32Registers(regs);
    // DCSR.cause is read-only, and describes the most recent ebreak.
    if (
      restored.length !== saved.length ||
      restored.some((v, i) => ((v ^ saved[i]!) & (i === 0 ? ~0x1c0 : -1)) !== 0)
    ) {
      throw new Error('XPI register restore mismatch');
    }
  }).catch(error => {
    const detail = `${xpiWindowLabel(bank.name)} @ 0x${bank.flashBase.toString(16)}, ${changed} sectors updated: ${error}`;
    if (executing) throw new XpiExecutionUnknown('XPI 操作完成状态未知，已停止后续写入和复位。' + detail);
    throw Error(detail, { cause: error });
  });
  const useSba = Boolean(client.getSession()?.activeTransport?.rv?.sba && typeof client.readSba === 'function');
  for (const { address, data } of segments) {
    const actual = useSba ? await client.readSba(address, data.length) : await readCpuLocalRam(client, address, data.length);
    checkBytes(data, actual, address);
  }
  return changed;
}

export function hpmRamBusAddress(addr: number, length: number, chip = xpiReferenceTarget) {
  const region = ramPolicy(chip, addr, length);
  if (region) return region.bus;
  throw new Error('地址超出 目标 RAM 范围');
}
