// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, RiscvIsaExtensions } from '../types/debugger';
import { CHIP_DATABASE, findChipById } from './chipDatabase';

export function parseRiscvIsaString(isa: string): RiscvIsaExtensions {
  const lower = isa.toLowerCase();
  const tokens = lower.split('_');
  const baseToken = (tokens[0] ?? '').replace(/^rv(?:32|64)/, '');
  const baseLetters = new Set(baseToken.replace(/\d+p\d+/g, '').replace(/\d+/g, '').split(''));
  const extNames = new Set<string>();
  for (const token of tokens.slice(1)) {
    const match = token.match(/^([a-z]+)/);
    if (match) extNames.add(match[1]!);
  }
  const hasExt = (name: string) => extNames.has(name);
  const hasLetter = (ch: string) => baseLetters.has(ch) || extNames.has(ch);
  const hasG = hasLetter('g');

  const hasB = hasLetter('b');
  const hasAndesExt = [...extNames].some((name) => name.startsWith('xandes') || name === 'xcodense');
  return {
    I: true,
    M: hasG || hasLetter('m'),
    A: hasG || hasLetter('a'),
    F: hasG || hasLetter('f') || hasLetter('d'),
    D: hasG || hasLetter('d'),
    C: hasLetter('c') || hasExt('zca') || hasExt('zc'),
    Zicsr: hasG || hasExt('zicsr'),
    Zifencei: hasG || hasExt('zifencei'),
    Zba: hasB || hasExt('zba'),
    Zbb: hasB || hasExt('zbb'),
    Zbc: hasExt('zbc'),
    Zbs: hasB || hasExt('zbs'),
    XAndes: hasAndesExt || hasLetter('p'),
  };
}

// Target capability baseline: only the selected SoC's ISA, without ELF or decoded instructions.
export function targetRiscvSubset(chipId: string): RiscvIsaExtensions {
  return parseRiscvIsaString(findChipById(chipId)?.riscvIsa ?? 'rv32i');
}

// Display coverage only. This does not assert that a target can execute the ELF.
export function autoRiscvSubset(elf: ParsedElfImage, chipId: string): RiscvIsaExtensions {
  const subset = targetRiscvSubset(chipId);
  if (elf.header.architecture !== 'RISCV_RV32') return subset;
  for (const key of Object.keys(subset) as (keyof RiscvIsaExtensions)[]) {
    subset[key] ||= !!elf.header.riscvExtensions?.[key];
  }
  // Local .option arch and hand-written assembly can exceed Tag_RISCV_arch.
  for (const inst of elf.instructions) {
    for (const part of inst.isaExt?.split('+') ?? []) {
      if (Object.hasOwn(subset, part)) subset[part as keyof RiscvIsaExtensions] = true;
    }
  }
  if (subset.D) subset.F = true;
  return subset;
}

export interface RiscvSubsetPreset {
  id: string;
  label: string;
  isa: string;
  extensions: RiscvIsaExtensions;
}

let cachedPresets: RiscvSubsetPreset[] | null = null;

// Derived from the HPMicro catalog ISA profiles instead of generic RV32GCB presets.
export function riscvSubsetPresets(): RiscvSubsetPreset[] {
  if (cachedPresets) return cachedPresets;
  const groups = new Map<string, Set<string>>();
  for (const target of CHIP_DATABASE) {
    if (target.vendor !== 'HPMicro' || target.category !== 'chip' || target.arch !== 'RISCV_RV32' || !target.riscvIsa) {
      continue;
    }
    let families = groups.get(target.riscvIsa);
    if (!families) groups.set(target.riscvIsa, (families = new Set()));
    families.add(target.family);
  }
  cachedPresets = [...groups.entries()].map(([isa, familySet]) => {
    const families = [...familySet].sort();
    const extensions = parseRiscvIsaString(isa);
    const base = extensions.D ? 'RV32IMAFDC' : extensions.F ? 'RV32IMAFC' : 'RV32IMAC';
    const summary = [
      base,
      extensions.Zba && extensions.Zbb && extensions.Zbc && extensions.Zbs ? 'B' : '',
      extensions.XAndes ? 'XAndes' : '',
    ].filter(Boolean).join('+');
    const name = families.length > 2 ? `${families.slice(0, 2).join('/')} 等` : families.join('/');
    return {
      id: `hpm-${families[0]!.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      label: `${name} · ${summary}`,
      isa,
      extensions,
    };
  }).sort((a, b) => a.label.localeCompare(b.label));
  return cachedPresets;
}
