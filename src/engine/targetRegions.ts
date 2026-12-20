// SPDX-License-Identifier: BSD-3-Clause
import catalog from '../../src-tauri/src/hpm-catalog.json';

import { targetProfile } from './targetProfile';

// Hex, half-open CPU ranges from the unified HPMicro catalog. Only SoCs with
// slave alias windows (HPM6700/6400) declare per-hart bus bases.
// An absent cache attribute always requires a halt or an explicit ELF range.
const hex = (s: string) => parseInt(s, 16);
type Region = { name: string; start: string; end: string; bus?: string[]; uncached?: boolean };
const profiles = new Map<string, Array<{ name: string; start: number; end: number; bus?: number[]; uncached: boolean }>>();
for (const [id, target] of Object.entries(catalog)) {
  const regions = (target.ram as Region[]).map((r) => ({
    name: r.name,
    start: hex(r.start),
    end: hex(r.end),
    bus: r.bus?.map(hex),
    uncached: r.uncached === true,
  }));
  profiles.set(id, regions);
  const baseId = target.basePart.toLowerCase();
  if (!profiles.has(baseId)) profiles.set(baseId, regions);
}

export function memoryProfile(chip: string) {
  return targetProfile(chip).memory;
}

export function regionsFor(chip: string) {
  const engine = targetProfile(chip).cortexEngine;
  if (engine) {
    const imported = engine.ramRegions ?? [];
    const regions: Array<{ name: string; start: number; end: number; bus?: number[]; uncached: boolean }> =
      imported.map((range) => ({
        name: 'RAM',
        start: range.start,
        end: range.start + range.size,
        uncached: false,
      }));
    return regions;
  }
  return profiles.get(memoryProfile(chip) ?? '');
}
