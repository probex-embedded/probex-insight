// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage } from '../types/debugger';
import { CHIP_DATABASE, type CatalogTarget } from './chipDatabase';
import { pickerDirectory } from './pickerDirectory';
import { ProbeXDebugTransportKind } from './probexProtocol';
import type { PickerTarget } from './targetPickerCatalog';
import { targetProfile } from './targetProfile';

export interface DetectedHardwareIdentity {
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32';
  transport: ProbeXDebugTransportKind;
  idcodeOrDpidr: number;
  cpuid?: number;
  coreName?: string;
  designerLabel?: string;
}

export interface TargetRecommendationResult {
  source: 'probe' | 'elf';
  summary: string;
  suggestedCategory?: 'chip' | 'board';
  suggestedVendor?: string;
  suggestedFamily?: string;
  suggestedQuery?: string;
  candidates: PickerTarget[];
}

const hex32 = (v: number) => '0x' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');

const ARM_CPUID_CORES: Record<number, string> = {
  0xc20: 'Cortex-M0',
  0xc60: 'Cortex-M0+',
  0xc21: 'Cortex-M1',
  0xc23: 'Cortex-M3',
  0xc24: 'Cortex-M4',
  0xc27: 'Cortex-M7',
  0xd20: 'Cortex-M23',
  0xd21: 'Cortex-M33',
  0xd24: 'Cortex-M52',
  0xd22: 'Cortex-M55',
  0xd23: 'Cortex-M85',
};

export function decodeArmCpuid(cpuid: number | undefined): string | undefined {
  if (cpuid === undefined || cpuid === 0 || cpuid === 0xffff_ffff) return undefined;
  const u = cpuid >>> 0;
  const implementer = (u >>> 24) & 0xff;
  const partno = (u >>> 4) & 0xfff;
  if (implementer === 0x41) return ARM_CPUID_CORES[partno];
  if (implementer === 0x63 && partno === 0x132) return 'STAR-MC1';
  if (implementer === 0x63 && partno === 0xd24) return 'Cortex-M52';
  return undefined;
}

function inferCoreFromDpidr(dpidr: number): string | undefined {
  const part = (dpidr >>> 12) & 0xffff;
  if (part === 0xbc11 || part === 0xbc12) return 'Cortex-M0+';
  if (part === 0xbc01) return 'Cortex-M0';
  if (part === 0xbe02) return 'Cortex-M33';
  return undefined;
}

export function decodeTapOrDpIdentity(
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32',
  transport: ProbeXDebugTransportKind,
  idcodeOrDpidr: number,
  cpuid?: number
): DetectedHardwareIdentity {
  const raw = idcodeOrDpidr >>> 0;
  const jep106 = (raw >>> 1) & 0x7ff;
  let designerLabel: string | undefined;
  let coreName = decodeArmCpuid(cpuid);

  if (raw === 0x1000_563d || jep106 === 0x31e) {
    designerLabel = 'HPMicro / Andes V5';
    coreName ??= 'Andes RV32';
  } else if (jep106 === 0x23b) {
    designerLabel = 'Arm CoreSight';
    if (arch === 'ARM_CORTEX_M') coreName ??= inferCoreFromDpidr(raw);
  } else if (jep106 === 0x493) {
    designerLabel = 'Raspberry Pi';
  } else if (jep106 === 0x020) {
    designerLabel = 'STMicroelectronics';
  } else if (jep106 === 0x3a8 || jep106 === 0x751) {
    designerLabel = 'GigaDevice / Nuclei';
  } else if (jep106 === 0x612) {
    designerLabel = 'Espressif';
  }

  return {
    arch,
    transport,
    idcodeOrDpidr: raw,
    ...(cpuid !== undefined && cpuid !== 0 && cpuid !== 0xffff_ffff ? { cpuid: cpuid >>> 0 } : {}),
    ...(coreName ? { coreName } : {}),
    ...(designerLabel ? { designerLabel } : {}),
  };
}

export function formatHardwareSummary(hw: DetectedHardwareIdentity): string {
  const idLabel =
    hw.transport === ProbeXDebugTransportKind.ArmSwd
      ? `SWD DPIDR ${hex32(hw.idcodeOrDpidr)}`
      : `JTAG IDCODE ${hex32(hw.idcodeOrDpidr)}`;
  const cpuidPart = hw.cpuid !== undefined ? `CPUID ${hex32(hw.cpuid)}` : undefined;
  const detail = [hw.coreName, hw.designerLabel].filter(Boolean).join(' · ');
  return [idLabel, cpuidPart, detail].filter(Boolean).join(' · ');
}

function matchesCoreName(text: string, core: string) {
  // Match a whole core identifier. M3/M33 and M0/M0+ are different cores.
  const names = text.toLowerCase().match(/\b(?:cortex-m\d+\+?|star-mc\d+)f?(?![a-z0-9+])/g);
  return names?.some(name => name.replace(/f$/, '') === core.toLowerCase()) ?? false;
}

// The short catalog supplies ranking hints only. Return the actual selectable
// rows, including processor/AP-specific keys for devices from the built-in pack.
function pickerRows(entry: CatalogTarget): PickerTarget[] {
  const rows = pickerDirectory('', entry.category).targets(entry.vendor);
  const native = rows.find(row => row.id === entry.id);
  if (native) return [native];
  if (entry.arch !== 'ARM_CORTEX_M') return [];
  const variants = rows.filter(row => row.preview?.name.toLowerCase().startsWith(entry.id));
  const exact = variants.filter(row => row.preview!.name.toLowerCase() === entry.id);
  return exact.length ? exact : variants;
}

export function matchesDetectedTarget(row: PickerTarget, hw: DetectedHardwareIdentity) {
  if (row.preview) return hw.arch === 'ARM_CORTEX_M' &&
    (!hw.coreName || matchesCoreName(row.preview.core, hw.coreName));
  const native = CHIP_DATABASE.find(target => target.id === row.id);
  if (!native || native.arch !== hw.arch) return false;
  const id = targetProfile(native.id).idcode;
  if (id !== undefined && id !== hw.idcodeOrDpidr) return false;
  return hw.arch !== 'ARM_CORTEX_M' || !hw.coreName || matchesCoreName(native.core, hw.coreName);
}

function extractElfHints(elf: ParsedElfImage | undefined) {
  if (!elf || !elf.fileSize) return null;
  const arch =
    elf.header.architecture === 'ARM_CORTEX_M' || elf.header.architecture === 'RISCV_RV32'
      ? elf.header.architecture
      : undefined;
  const allocBases = elf.sections
    .filter((s) => s.region !== 'META' && s.size > 0)
    .map((s) => s.addr >>> 0);
  const pathCorpus = [
    elf.fileName,
    ...elf.sourceFiles.slice(0, 64).map((f) => f.path || f.name),
  ]
    .join(' ')
    .toLowerCase();
  return { arch, allocBases, pathCorpus };
}

function scoreCatalogTarget(
  target: CatalogTarget,
  hw: DetectedHardwareIdentity | undefined,
  elfHints: ReturnType<typeof extractElfHints>
): number {
  const effectiveArch = hw?.arch ?? elfHints?.arch;
  if (effectiveArch && target.arch !== effectiveArch) return -1;

  const profile = targetProfile(target.id);
  let score = 0;

  if (hw) {
    if (profile.idcode !== undefined) {
      if (profile.idcode >>> 0 === hw.idcodeOrDpidr >>> 0) score += 100;
      else return -1;
    } else if (hw.arch === 'RISCV_RV32' && hw.idcodeOrDpidr === 0x1000_563d) {
      return -1;
    }

    if (hw.designerLabel?.includes('HPMicro') && target.vendor === 'HPMicro') score += 45;
    if (hw.designerLabel === 'Raspberry Pi' && target.vendor === 'Raspberry Pi') score += 80;
    if (hw.designerLabel === 'STMicroelectronics' && target.vendor === 'STMicroelectronics')
      score += 55;
    if (hw.designerLabel?.includes('GigaDevice') && target.vendor === 'GigaDevice') score += 60;
    if (hw.designerLabel === 'Espressif' && target.vendor === 'Espressif') score += 80;

    if (hw.coreName && hw.arch === 'ARM_CORTEX_M') {
      if (matchesCoreName(`${target.core} ${target.coreArch ?? ''}`, hw.coreName)) score += 65;
      else return -1;
    }
  }

  if (elfHints) {
    const idLower = target.id.toLowerCase();
    const baseLower = target.basePart?.toLowerCase();
    const familyLower = target.family.toLowerCase().replace(/\/.*$/, '');
    if (idLower.length >= 5 && elfHints.pathCorpus.includes(idLower)) score += 95;
    else if (baseLower && baseLower.length >= 5 && elfHints.pathCorpus.includes(baseLower))
      score += 75;
    else if (familyLower.length >= 5 && elfHints.pathCorpus.includes(familyLower)) score += 45;

    for (const addr of elfHints.allocBases) {
      if (
        target.flashSizeKB > 0 &&
        addr >= target.flashBase &&
        addr < target.flashBase + target.flashSizeKB * 1024
      ) {
        score += 25;
        break;
      }
      if (target.vendor === 'HPMicro' && addr >= 0x8000_0000 && addr < 0x9000_0000) {
        score += 20;
        break;
      }
    }
    if (
      target.vendor === 'HPMicro' &&
      elfHints.allocBases.some((a) => a < 0x0022_0000)
    ) {
      score += 15;
    }
  }

  if (score <= 0) return -1;
  if (target.category === 'board') score += 6;
  return score;
}

export function recommendTargets(params: {
  hardware?: DetectedHardwareIdentity | null;
  elf?: ParsedElfImage;
}): TargetRecommendationResult | null {
  const hw = params.hardware ?? undefined;
  const elfHints = hw && hw.arch !== params.elf?.header.architecture
    ? null : extractElfHints(params.elf);
  if (!hw && !elfHints?.arch) return null;

  const scored: Array<{ target: PickerTarget; score: number }> = [];
  const seen = new Set<string>();

  for (const entry of CHIP_DATABASE) {
    const score = scoreCatalogTarget(entry, hw, elfHints);
    if (score <= 0) continue;
    for (const target of pickerRows(entry)) {
      if (seen.has(target.id)) continue;
      if (hw?.coreName && target.preview && !matchesCoreName(target.preview.core, hw.coreName)) continue;
      seen.add(target.id);
      scored.push({ target, score });
    }
  }

  // When an Arm Cortex-M core is identified (e.g. Cortex-M23 / M33 / M55 / M85)
  // that has few or no entries in the curated quick list, pull matching entries
  // from the built-in Cortex-M picker directory as well.
  if (hw?.arch === 'ARM_CORTEX_M' && hw.coreName && scored.length < 6) {
    const dir = pickerDirectory(hw.coreName, 'board');
    for (const vendor of dir.vendors.keys()) {
      for (const item of dir.targets(vendor)) {
        if (seen.has(item.id)) continue;
        if (!matchesCoreName(item.preview?.core ?? item.coreArch ?? '', hw.coreName)) continue;
        seen.add(item.id);
        scored.push({ target: item, score: 45 + (item.category === 'board' ? 4 : 0) });
        if (scored.length >= 18) break;
      }
      if (scored.length >= 18) break;
    }
  }

  scored.sort((a, b) => b.score - a.score || a.target.name.localeCompare(b.target.name));
  const candidates = scored.slice(0, 6).map((s) => s.target);
  const top = candidates[0];
  if (!hw && !top) return null;

  const summary = hw
    ? formatHardwareSummary(hw)
    : [
        params.elf?.fileName,
        elfHints?.arch === 'RISCV_RV32' ? 'RISC-V RV32' : 'Arm Cortex-M',
        elfHints?.allocBases[0] !== undefined ? hex32(elfHints.allocBases[0]) : undefined,
      ]
        .filter(Boolean)
        .join(' · ');

  return {
    source: hw ? 'probe' : 'elf',
    summary,
    suggestedCategory: top?.category,
    suggestedVendor: top?.vendor,
    suggestedFamily: top?.category === 'chip' ? top.family : undefined,
    suggestedQuery:
      hw?.arch === 'ARM_CORTEX_M' && hw.coreName && !hw.designerLabel?.includes('Raspberry')
        ? hw.coreName
        : undefined,
    candidates,
  };
}
