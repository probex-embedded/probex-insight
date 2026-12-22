// SPDX-License-Identifier: BSD-3-Clause
import { wchCatalog, wchProfile } from './wch';
import catalog from '../../src-tauri/src/hpm-catalog.json';
import { ChipTargetProfile } from '../types/debugger';
import { ProbeXDebugTransportKind } from './probexProtocol';

/**
 * Curated CMSIS / RISC-V Device Support Catalog for ProbeX Insight.
 * Selecting a target chip auto-configures transport kind, safe SWD/JTAG clock,
 * BIN Flash base address, Connect-Under-Reset recommendation, and memory map hints.
 */
const library: ChipTargetProfile[] = [
  {
    id: 'stm32f103zet6',
    vendor: 'STMicroelectronics',
    name: 'STM32F103ZET6',
    core: 'Cortex-M3 @ 72 MHz (high-density, 512 KiB Flash)',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x0800_0000,
    flashSizeKB: 512,
    ramBase: 0x2000_0000,
    ramSizeKB: 64,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    svdHint: 'STM32F103xx.svd',
  },
  {
    id: 'stm32f407vg',
    vendor: 'STMicroelectronics',
    name: 'STM32F407VG',
    core: 'Cortex-M4F @ 168 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x08000000,
    flashSizeKB: 1024,
    ramBase: 0x20000000,
    ramSizeKB: 192,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    svdHint: 'STM32F407.svd',
  },
  {
    id: 'stm32h743vi',
    vendor: 'STMicroelectronics',
    name: 'STM32H743VI',
    core: 'Cortex-M7 @ 480 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x08000000,
    flashSizeKB: 2048,
    ramBase: 0x20000000,
    ramSizeKB: 1024,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 25_000_000,
    connectUnderResetRecommended: true,
    svdHint: 'STM32H743.svd',
  },
  {
    id: 'stm32h747xi',
    vendor: 'STMicroelectronics',
    name: 'STM32H747XI',
    core: 'Cortex-M7 + M4 Dual-Core',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x08000000,
    flashSizeKB: 2048,
    ramBase: 0x20000000,
    ramSizeKB: 1024,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 25_000_000,
    connectUnderResetRecommended: true,
    multiCore: 'AP0: M7 · AP3: M4',
    svdHint: 'STM32H747_CM7.svd',
  },
  {
    id: 'stm32g474re',
    vendor: 'STMicroelectronics',
    name: 'STM32G474RE',
    core: 'Cortex-M4F + FMAC/CORDIC @ 170 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x08000000,
    flashSizeKB: 512,
    ramBase: 0x20000000,
    ramSizeKB: 128,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    svdHint: 'STM32G474.svd',
  },
  {
    id: 'stm32u575ri',
    vendor: 'STMicroelectronics',
    name: 'STM32U575RI',
    core: 'Cortex-M33 @ 160 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x08000000,
    flashSizeKB: 2048,
    ramBase: 0x20000000,
    ramSizeKB: 786,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    connectUnderResetRecommended: true,
    trustZone: true,
    svdHint: 'STM32U575.svd',
  },
  {
    id: 'gd32f303rc',
    vendor: 'GigaDevice',
    name: 'GD32F303RC',
    core: 'Cortex-M4F @ 120 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x08000000,
    flashSizeKB: 256,
    ramBase: 0x20000000,
    ramSizeKB: 48,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    svdHint: 'GD32F30x_HD.svd',
  },
  {
    id: 'nrf52840',
    vendor: 'Nordic Semi',
    name: 'nRF52840-QIAA',
    core: 'Cortex-M4F @ 64 MHz (BLE 5.3)',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x00000000,
    flashSizeKB: 1024,
    ramBase: 0x20000000,
    ramSizeKB: 256,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    svdHint: 'nrf52840.svd',
  },
  {
    id: 'rp2040',
    vendor: 'Raspberry Pi',
    name: 'RP2040',
    core: 'Dual Cortex-M0+ @ 133 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x10000000,
    flashSizeKB: 2048,
    ramBase: 0x20000000,
    ramSizeKB: 264,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 10_000_000,
    multiCore: 'SMP Core0 + Core1',
    svdHint: 'rp2040.svd',
  },
  {
    id: 'mimxrt1062',
    vendor: 'NXP',
    name: 'i.MX RT1062 (FlexSPI)',
    core: 'Cortex-M7 @ 600 MHz',
    arch: 'ARM_CORTEX_M',
    flashBase: 0x60000000,
    flashSizeKB: 8192,
    ramBase: 0x20200000,
    ramSizeKB: 1024,
    defaultTransport: 'ArmSwd',
    defaultClockHz: 25_000_000,
    svdHint: 'MIMXRT1062.svd',
  },
  {
    id: 'esp32c3',
    riscvIsa: 'rv32imc',
    vendor: 'Espressif',
    name: 'ESP32-C3',
    core: 'RV32IMC @ 160 MHz',
    arch: 'RISCV_RV32',
    flashBase: 0x42000000,
    flashSizeKB: 4096,
    ramBase: 0x3fc80000,
    ramSizeKB: 400,
    defaultTransport: 'RiscvJtag',
    defaultClockHz: 10_000_000,
    svdHint: 'esp32c3.svd',
  },
  {
    id: 'gd32vf103vbt6',
    riscvIsa: 'rv32imac',
    vendor: 'GigaDevice',
    name: 'GD32VF103VBT6',
    core: 'Nuclei Bumblebee (RV32IMAC) @ 108 MHz',
    arch: 'RISCV_RV32',
    flashBase: 0x08000000,
    flashSizeKB: 128,
    ramBase: 0x20000000,
    ramSizeKB: 32,
    defaultTransport: 'RiscvJtag',
    defaultClockHz: 10_000_000,
    svdHint: 'GD32VF103.svd',
  },
];

const HPM_BASE_OVERRIDES: Record<string, Pick<ChipTargetProfile, 'defaultClockHz' | 'svdHint'>> = {
  HPM5151: { defaultClockHz: 10_000_000 },
  HPM6750: { defaultClockHz: 20_000_000, svdHint: 'HPM6750.svd' },
};

const HPM_CORE_LABELS: Record<string, string> = {
  HPM5100: 'RV32IMAFC · Andes D25',
  HPM5300: 'RV32IMAFDC · Andes D25',
  HPM5E00: 'RV32IMAFDC · Andes D45',
  HPM6200: 'RV32IMAFDC · Andes D45',
  HPM6300: 'RV32IMAFDC · Andes D45',
  HPM6700: 'RV32IMAFDC · Andes D45',
  HPM6800: 'RV32IMAFDC · Andes D45',
  HPM6E00: 'RV32IMAFDC · Andes D45',
  HPM6P00: 'RV32IMAFDC · Andes D45',
};

// Normalize the catalog family core_arch into a string the subset parser reads.
// HPM5100 (Andes D25) implements a single-precision FPU only; the probe vendor
// family descriptor carries the generic RV32IMAFDC spelling for every series.
function hpmRiscvIsa(device: { family: string; coreArch?: string }): string | undefined {
  if (!device.coreArch) return undefined;
  const tokens = device.coreArch.toLowerCase().split('_');
  const base = (tokens[0] ?? '').replace(/^rv(?:32|64)/, '');
  const letters = device.family === 'HPM5100' ? base.replace('d', '') : base;
  const exts = new Set(tokens.slice(1));
  exts.add('zicsr');
  exts.add('zifencei');
  return [letters, ...exts].join('_');
}

// Preserve qualified overrides (core topology, aliases and image geometry).
// Only board-independent information is inherited from the upstream inventory.
const parts: ChipTargetProfile[] = [
  ...library,
  ...Object.entries(catalog).map(([id, device]): ChipTargetProfile => {
    const ov = HPM_BASE_OVERRIDES[device.basePart];
    return {
      id,
      vendor: 'HPMicro',
      name: device.part,
      arch: 'RISCV_RV32',
      core: HPM_CORE_LABELS[device.family] ?? 'RV32',
      flashBase: 0x80000000,
      flashSizeKB: 0,
      ramBase: parseInt(device.ram[0]!.start, 16),
      ramSizeKB: 0,
      defaultTransport: 'RiscvJtag',
      defaultClockHz: ov?.defaultClockHz ?? 10_000_000,
      riscvIsa: hpmRiscvIsa(device),
      coreArch: device.coreArch,
      multiCore: device.cores > 1 ? 'Dual Hart0 + Hart1' : undefined,
      svdHint: ov?.svdHint ?? device.basePart + '_svd.xml',
    };
  }),
];

export type CatalogTarget = ChipTargetProfile & {
  category: 'chip' | 'board';
  family: string;
  socId: string;
  basePart?: string;
  package?: string;
  cjtag?: boolean;
};

const verifiedFamilies: Record<string, string> = { stm32f103zet6: 'STM32F1' };

function chipFamilyFor(part: ChipTargetProfile): string {
  if (verifiedFamilies[part.id]) return verifiedFamilies[part.id]!;
  const entry = catalog[part.id as keyof typeof catalog];
  if (entry) return entry.family === 'HPM6700' ? 'HPM6700/6400' : entry.family;
  const m = part.name.match(/^([A-Z]+[0-9][A-Z0-9])/i);
  return m ? m[1]!.toUpperCase() : part.vendor;
}

export const CHIP_DATABASE: CatalogTarget[] = parts.flatMap((part): CatalogTarget[] => {
  const entry = catalog[part.id as keyof typeof catalog];
  const variants = entry?.boards ?? [];
  const socId = part.id;
  const family = chipFamilyFor(part);
  return [
    {
      ...part,
      category: 'chip',
      family,
      socId,
      basePart: entry?.basePart,
      package: entry?.package || undefined,
      cjtag: family === 'HPM5100' || variants.some((b) => b.cjtag),
    },
    ...variants.map((b) => ({
      ...part,
      category: 'board' as const,
      family,
      socId,
      basePart: entry?.basePart,
      package: entry?.package || undefined,
      id: b.id,
      cjtag: b.cjtag,
      name: b.id.toUpperCase() + ' · ' + b.partNumber,
      flashBase: b.flashBase,
      flashSizeKB: b.flashSizeKB,
    })),
  ];
});

for (const row of wchCatalog) {
  const p = wchProfile(row.id);
  if (!p) continue;
  CHIP_DATABASE.push({
    id: row.id, socId: row.id, name: row.name, vendor: 'WCH', family: row.family, category: 'chip',
    package: row.package, core: p.core, coreArch: p.core, arch: 'RISCV_RV32',
    ...(p.mode === 'debug' ? {flashBase:0, flashSizeKB:0, ramBase:0, ramSizeKB:0} :
      {flashBase:p.mode === 'isp' ? 0 : 0x08000000+p.flashStart, flashSizeKB:p.codeKB, ramBase:p.ramStart, ramSizeKB:p.ramKB}),
    defaultTransport: row.wire === 'SDI' ? 'WchSdi' : 'WchRvswd', defaultClockHz: 1000000,
  });
}

// Map legacy short base-part IDs (e.g. "hpm6750", "hpm5151") to their canonical
// package-qualified part (preferring the variant with an attached EVK board).
export const LEGACY_CHIP_ALIASES = new Map<string, string>();
for (const [id, device] of Object.entries(catalog)) {
  const baseId = device.basePart.toLowerCase();
  if (!LEGACY_CHIP_ALIASES.has(baseId) || device.boards.length > 0) {
    LEGACY_CHIP_ALIASES.set(baseId, id);
  }
}

export function resolveChipId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const lower = id.toLowerCase();
  if (CHIP_DATABASE.some((c) => c.id === lower)) return lower;
  return LEGACY_CHIP_ALIASES.get(lower);
}

export function mapChipDefaultTransport(
  profile: ChipTargetProfile
): ProbeXDebugTransportKind {
  switch (profile.defaultTransport) {
    case 'ArmJtag':
      return ProbeXDebugTransportKind.ArmJtag;
    case 'RiscvJtag':
      return ProbeXDebugTransportKind.RiscvJtag;
    case 'RiscvCjtag':
      return ProbeXDebugTransportKind.RiscvCjtag;
    case 'WchSdi': return ProbeXDebugTransportKind.WchSdi;
    case 'WchRvswd':
      return ProbeXDebugTransportKind.WchRvswd;
    case 'ArmSwd':
    default:
      return ProbeXDebugTransportKind.ArmSwd;
  }
}

export function findChipById(id: string | undefined): CatalogTarget | undefined {
  const resolved = resolveChipId(id);
  if (!resolved) return undefined;
  return CHIP_DATABASE.find((c) => c.id === resolved);
}
