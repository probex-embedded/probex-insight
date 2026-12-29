// SPDX-License-Identifier: BSD-3-Clause
import { wchProfile, type WchDebugProfile } from './wch';
import capabilities from '../../src-tauri/vendor/probex-backend/crates/probex-cortex/debug-capabilities.json';
import catalog from '../../src-tauri/src/hpm-catalog.json';
import { findChipById, LEGACY_CHIP_ALIASES } from './chipDatabase';
import { automaticBanks, BUILTIN_CORTEX, importedCortexTarget, type ImportedCortexTarget } from './cortexPackRegistry';

export const xpiReferenceTarget = 'hpm5100evk';
export type XpiBankConfig = {
  readonly name: string;
  readonly flashBase: number;
  readonly length: number;
  readonly controllerBase: number;
  readonly header: number;
  readonly opt0: number;
  readonly opt1: number;
};
export type CortexMProfile = {
  catalogDevice?: { vendor: string; device: string };
  core: 'armv7-m';
  jtagBypassIrBits?: number;
  flash: { base: number; size: number; pageSize: number };
  ram: { base: number; size: number };
  loader: 'stm32f1-512k-v1';
  identity: {
    dbgmcuIdcode: number;
    deviceId: number;
    flashSizeRegister: number;
  };
};
export type CortexEngineProfile = {
  packId: string;
  builtin: boolean;
  hasScript?: boolean;
  hasSwoSequence?: boolean;
  swoClockInput?: string;
  flashAvailable: boolean;
  autoBanks?: ReturnType<typeof automaticBanks>;
  flashBank?: { name: string; start: number; size: number | null; jtagBypassIrBits?: number };
  deviceName: string;
  vendor: string;
  core: string;
  processor?: string | null;
  jtag: boolean | null;
  jtagBypassIrBits?: number;
  ap: number;
  securityState?: 'disabled' | 'secure' | 'non-secure';
  trustZone: 'no' | 'optional' | 'yes' | 'unknown';
  architecture: string;
  dataWatchpoints: 'none' | 'limited' | 'full' | 'unknown';
  flashWindows?: Array<[number, number, number]>;
  flashRegions?: Array<{ start: number; size: number }>;
  ramRegions?: Array<{ start: number; size: number }>;
  supportPath?: string;
  imagePath?: string;
  swdTargetSel?: number;
  supportLevel?: 'verified' | 'model' | 'catalog';
};
export type TargetProfile = {
  wch?: WchDebugProfile;
  cortexM?: CortexMProfile;
  cortexEngine?: CortexEngineProfile;
  swo?: boolean;
  builtinFlash?: 'stm32h7' | 'stm32f4' | 'stm32g4' | 'stm32f1_ch32' | 'nrf52';
  memory?: string;
  cores?: readonly [number, string][];
  reset?: 'ndm';
  loader?: 'xpi-v1';
  xpiBanks?: readonly XpiBankConfig[];
  release?: 'rom-park-v1';
  idcode?: number;
  rtosAbi?: 'andes-rv32';
};

// Only explicitly qualified parts opt into a loader or core-release sequence.
// A shared TAP ID or a family memory alias alone never authorizes either.
const profiles: Record<string, TargetProfile> = {
  hpm6400: {
    memory: 'hpm6750xvmx',
    cores: [[0, 'Hart 0 · HPM6400']],
    loader: 'xpi-v1',
    xpiBanks: catalog.hpm6750xvmx.xpiBanks,
    rtosAbi: 'andes-rv32',
  },
  // Qualified from probex-host-tools' STM32F103ZE board record: device ID
  // 0x414, 512 KiB Flash, 2 KiB erase pages and 64 KiB SRAM.
  stm32f103zet6: {
    cortexM: {
      catalogDevice: { vendor: 'STMicroelectronics', device: 'STM32F103ZE' },
      core: 'armv7-m',
      jtagBypassIrBits: 5,
      flash: { base: 0x0800_0000, size: 512 * 1024, pageSize: 2048 },
      ram: { base: 0x2000_0000, size: 64 * 1024 },
      loader: 'stm32f1-512k-v1',
      identity: {
        dbgmcuIdcode: 0xe004_2000,
        deviceId: 0x414,
        flashSizeRegister: 0x1fff_f7e0,
      },
    },
  },
  stm32f407vg: { swo: true, builtinFlash: 'stm32f4' },
  stm32h743vi: { swo: true, builtinFlash: 'stm32h7' },
  stm32g474re: { swo: true, builtinFlash: 'stm32g4' },
  stm32u575ri: { swo: true, builtinFlash: 'stm32g4' },
  gd32f303rc: { builtinFlash: 'stm32f1_ch32' },
  gd32vf103vbt6: { builtinFlash: 'stm32f1_ch32' },
  nrf52840: { swo: true, builtinFlash: 'nrf52' },
  stm32h747xi: {
    swo: true,
    builtinFlash: 'stm32h7',
    cores: [
      [0, 'AP0 · Cortex-M7 (480MHz)'],
      [3, 'AP3 · Cortex-M4 (240MHz)'],
    ],
  },
  rp2040: {
    cores: [
      [0, 'AP0 · Core 0'],
      [1, 'AP1 · Core 1'],
    ],
  },
};

for (const [key, device] of Object.entries(catalog)) {
  const id = key as keyof typeof catalog;
  const xpi = device.xpiBanks.length ? { loader: 'xpi-v1' as const, xpiBanks: device.xpiBanks } : {};
  const qualified: Partial<TargetProfile> =
    device.basePart === 'HPM5151'
      ? { cores: [[0, `Hart 0 · ${device.part}`]], reset: 'ndm' }
      : device.basePart === 'HPM6750'
        ? { release: 'rom-park-v1' }
        : /^HPM(?:53|5E|62|63|68|6E|6P)/.test(device.basePart)
          ? { reset: 'ndm' }
          : {};
  profiles[id] = {
    memory: id,
    idcode: Number(device.idcode),
    cores: Array.from({ length: device.cores }, (_, i): [number, string] => [i, 'Hart ' + i]),
    rtosAbi: 'andes-rv32',
    ...xpi,
    ...qualified,
  };
}

// Register legacy short base-part aliases (e.g. hpm6750 -> hpm6750xvmx, hpm5151 -> hpm5151xpex).
for (const [baseId, canonicalId] of LEGACY_CHIP_ALIASES) {
  if (!Object.hasOwn(profiles, baseId) && Object.hasOwn(profiles, canonicalId)) {
    profiles[baseId] = profiles[canonicalId]!;
  }
}

// All catalogued HPMicro boards share the unified XPI loader and pass their
// explicit per-board flash_init bank parameters (controller base & option words).
for (const [id, part] of Object.entries(catalog)) {
  for (const board of part.boards) {
    const xpi = board.xpiBanks.length ? { loader: 'xpi-v1' as const, xpiBanks: board.xpiBanks } : {};
    profiles[board.id] = { ...profiles[id]!, ...xpi };
  }
}
const familyMemory: TargetProfile = { memory: 'hpm6750xvmx' };
const generic: TargetProfile = {};
export function targetProfile(chip = ''): TargetProfile {
  const imported = importedCortexTarget(chip);
  if (imported) {
    const { device, packId } = imported;
    return {
      cortexEngine: {
        packId,
        builtin: packId === BUILTIN_CORTEX,
        hasScript: device.hasScript,
        hasSwoSequence: device.hasSwoSequence,
        swoClockInput: device.swoClockInput,
        flashAvailable: !imported.debugOnly && (device.hasDfpFlash || device.banks.some(bank => bank.size && bank.size > 0)),
        flashBank: imported.flashBank,
        autoBanks: imported.autoFlash ? automaticBanks(device, imported.securityState) : undefined,
        deviceName: device.name,
        vendor: device.vendor,
        core: device.core,
        processor: device.processor,
        jtag: device.jtagDebug,
        jtagBypassIrBits: imported.flashBank?.jtagBypassIrBits ?? device.jtagBypassIrBits,
        ap: device.ap,
        securityState: imported.securityState,
        trustZone: device.coreProfile.trustZone,
        architecture: device.coreProfile.architecture,
        dataWatchpoints: device.coreProfile.dataWatchpoints,
        flashWindows: device.banks.flatMap(({ start, size, physicalStart }) =>
          size ? [[start, size, physicalStart ?? start] as [number, number, number]] : []),
        flashRegions: [...(device.flashRegions ?? []),
          ...device.banks.flatMap(({ start, size, physicalStart }) => size
            ? [{ start, size }, ...(physicalStart != null && physicalStart !== start ? [{ start: physicalStart, size }] : [])]
            : [])],
        ramRegions: device.ramRegions,
        supportPath: imported.supportPath,
        imagePath: imported.imagePath,
        swdTargetSel: imported.swdTargetSel,
        supportLevel: device.supportLevel,
      },
      cores: imported.cores?.length
        ? imported.cores
        : [[device.ap, `${device.processor ?? device.core} · ${device.name}`]],
    };
  }
  const id = chip.toLowerCase();
  const wch = wchProfile(id);
  if (wch) return { wch };
  if (Object.hasOwn(profiles, id)) return profiles[id]!;
  return /^hpm(?:67|64)[a-z0-9]{2}$/.test(id) ? familyMemory : generic;
}

/** Processor-specific debug features must follow the active MEM-AP.
 * Flash ownership and RAM write ranges remain bound to the original selection. */
export function cortexDebugProfile(chip: string, ap: number) {
  const target = importedCortexTarget(chip)?.device;
  if (!target) return;
  if (target.ap === ap) return target.coreProfile;
  return target.debugCores?.find(core => core.ap === ap)?.coreProfile;
}

/** A transfer checks the AP before and after await. Read the current selection
 * on both sides without rebuilding the target's Flash windows and bank lists.
 * A catalog refresh can replace device on the same registry entry. */
export function cortexTransportTarget(chip: string) {
  return importedCortexTarget(chip) ?? targetProfile(chip);
}

export function cortexTargetAp(profile: TargetProfile | ImportedCortexTarget, activeCoreIndex?: number): number {
  const cores = profile.cores;
  if (cores?.length) {
    for (let index = 0; index < cores.length; index++) {
      if (cores[index]![0] === activeCoreIndex) return activeCoreIndex;
    }
    return cores[0]![0];
  }
  // A single imported core may have a non-zero AP and no explicit core list.
  if ('device' in profile) return profile.device.ap;
  return profile.cortexEngine?.ap ?? activeCoreIndex ?? 0;
}

/** Only grant external writes to RAM declared for this AP. */
export function cortexGdbRamRanges(profile: TargetProfile, ap: number): Array<[number, number]> {
  const engine = profile.cortexEngine;
  if (!engine) {
    const ram = profile.cortexM?.ram;
    return ram && ap === 0 ? [[ram.base, ram.base + ram.size]] : [];
  }
  if (engine.ap !== ap) return [];
  return (engine.ramRegions ?? []).flatMap(({ start, size }) => {
    const end = start + size;
    if (!Number.isInteger(start) || !Number.isInteger(size) || start < 0 || size <= 0 || end > 0x1_0000_0000)
      return [];
    let ranges: Array<[number, number]> = [[start, end]];
    for (const flash of engine.flashRegions ?? []) {
      const flashEnd = flash.start + flash.size;
      ranges = ranges.flatMap(([lo, hi]) =>
        flash.start >= hi || flashEnd <= lo ? [[lo, hi]]
          : ([[lo, flash.start], [flashEnd, hi]] as Array<[number, number]>).filter(([a, b]) => a < b));
    }
    return ranges;
  });
}

// Target trace hardware and the active debug transport must both permit ITM.
export function supportsSwo(chip: string, connectedArch?: string) {
  return (
    targetProfile(chip).swo === true &&
    findChipById(chip)?.arch === 'ARM_CORTEX_M' &&
    (connectedArch === undefined || connectedArch === 'ARM_CORTEX_M')
  );
}

// Selected internal code bank only. The native runner resolves the FLM again.
const nrfCodeFlash = new Map(
  capabilities.nvmc.map(({ name, part, pages }) => [name, { part, pages }] as const),
);
type CortexPointProfile = {
  generic?: import('./cortexEngine').GenericFlashloader;
  part: number;
  pages: number;
  device?: string;
  regions?: [number, number][];
  base?: number;
  codeStart?: number;
};

// Cached catalog data can predate region descriptors. Validate the entire
// layout before using any entry to size a physical memory read.
function validRegions(regions: [number, number][], size: number, generic = false) {
  if (!Array.isArray(regions) || regions[0]?.[0] !== 0) return false;
  let previous = -1;
  let unit = 1;
  for (const entry of regions) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [offset, next] = entry;
    if (!Number.isInteger(offset) || offset <= previous || offset >= size || (offset - Math.max(0, previous)) % unit ||
        !Number.isInteger(next) || next > size || (generic ? next < 2 || next > 0x100000 || next % 2 : next < 1024 || (next & (next - 1)) || offset % next))
      return false;
    previous = offset;
    unit = next;
  }
  return regions[0]![1] < size && (size - previous) % unit === 0;
}

export function cortexSectorSize(profile: CortexPointProfile, address = profile.base ?? 0x08000000) {
  if (!profile.regions) return 4096;
  let size = profile.regions[0]![1];
  for (const [offset, unit] of profile.regions) {
    if (address < (profile.base ?? 0x08000000) + offset) break;
    size = unit;
  }
  return size;
}
export function inCortexCode(profile: CortexPointProfile, address: number) {
  const start = profile.base ?? (profile.device ? 0x08000000 : 0);
  return (
    Number.isInteger(address) &&
    !(address & 1) &&
    address >= (profile.codeStart ?? start) &&
    address + 2 <= start + profile.pages * cortexSectorSize(profile)
  );
}
export function cortexPointProfile(chip: string): CortexPointProfile | undefined {
  const target = importedCortexTarget(chip);
  if (!target || target.packId !== BUILTIN_CORTEX || !target.flashBank) return;
  const { device, flashBank: bank } = target;
  // S_SDE can also be set for a bank used with TrustZone disabled.
  const disabledOnly = bank.securityStates?.length === 1 && bank.securityStates[0] === 'disabled';
  const secure = bank.flashloader && 'Ok' in bank.flashloader && bank.flashloader.Ok.secure;
  if (target.securityState !== (secure && !disabledOnly ? 'secure' : 'disabled')) return;
  const patch = bank.debugPatch;
  if ((bank.physicalStart ?? bank.start) !== bank.start) return;
  if (patch) {
    if (device.processor || device.ap !== 0) return;
    const codeStart = patch.codeStart ?? 0x08000000;
    if (![0, 0x08000000].includes(bank.start) || !bank.size || !Number.isSafeInteger(bank.size) || bank.size > 0xffff * 1024 ||
        !Number.isInteger(patch.part) || patch.part <= 0 || patch.part > 0xffff ||
        !validRegions(patch.regions, bank.size) || !Number.isInteger(codeStart) ||
        codeStart < bank.start || codeStart >= bank.start + bank.size ||
        (bank.start === 0 && codeStart < 2048) || (codeStart - bank.start) % patch.regions[0]![1]) return;
    const pages = bank.size / patch.regions[0]![1];
    if (Number.isInteger(pages)) return { device: device.name, part: patch.part, pages, regions: patch.regions, base: bank.start, codeStart };
    return;
  }
  if (bank.flashloader && 'Ok' in bank.flashloader) {
    const g = bank.flashloader.Ok;
    if (!g || ![0, 255].includes(g.erased) || !Number.isInteger(g.part) || g.part < 0x40000000 || g.part >= 0x80000000 ||
        g.ap !== device.ap || g.device !== device.name || g.core !== device.core || g.base !== bank.start || !bank.size || g.size > bank.size ||
        !Number.isInteger(g.base) || g.base < 0 || !Number.isInteger(g.size) || g.base + g.size > 0xffffffff ||
        g.base % 2 || !validRegions(g.regions, g.size, true)) return;
    const unit = g.regions[0]![1];
    const codeStart = g.base || Math.max(unit, 2048);
    const pages = g.size / unit;
    if (codeStart >= g.base + g.size || !Number.isInteger(pages)) return;
    return { generic: g, device: g.device, part: g.part, pages, regions: g.regions, base: g.base, codeStart };
  }
  if (device.processor || device.ap !== 0 || device.vendor !== capabilities.nvmcVendor || device.hasScript || bank.start !== 0) return;
  const profile = nrfCodeFlash.get(target.device.name);
  if (profile && target.flashBank.size === profile.pages * 4096) return profile;
}

export function cortexPointFailure(chip: string) {
  const target = importedCortexTarget(chip);
  if (!target) return;
  const loader = target.flashBank?.flashloader;
  if (loader && 'Err' in loader) return loader.Err;
  return 'Flashloader requires a selected built-in physical code bank and a single security domain';
}
