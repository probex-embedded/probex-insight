// SPDX-License-Identifier: BSD-3-Clause
import { wchPlan } from './wchLoader';
import type { ParsedElfImage, ProbeXUsbDeviceInfo } from '../types/debugger';
import { ramPolicy } from './targetMemory';
import { targetProfile } from './targetProfile';
import { extractElfFlashSegments, type FlashSegment } from './flashProgrammer';
import { hpmImageKind, type HpmXpiOverrides } from './hpmXpiLoader';
import { planStm32F1Program } from './stm32f1Loader';

export function selectProbe(devices: ProbeXUsbDeviceInfo[], previous: string) {
  if (previous) return previous;
  return devices.length === 1 ? devices[0]!.serialNumber : '';
}

export function inspectFirmware(elf: ParsedElfImage, chip: string, xpiOverrides: HpmXpiOverrides = {}) {
  const profile = targetProfile(chip);
  if (!profile.wch && !profile.memory && !profile.cortexM && !profile.cortexEngine) throw Error('未配置目标下载算法');
  const main = elf.symbols.find((s) => s.name === 'main' && s.type === 'FUNC')?.value;
  const rtt = elf.symbols.find((s) => /^_?SEGGER_RTT$/i.test(s.name) && s.sectionIndex !== 0)?.value;
  const segments = extractElfFlashSegments(elf, chip);
  return { elf, main, rtt, ...inspectSegments(segments, chip, xpiOverrides) };
}

export function inspectSegments(segments: FlashSegment[], chip: string, xpiOverrides: HpmXpiOverrides = {}) {
  const profile = targetProfile(chip);
  if (profile.wch) {
    const plan = wchPlan(profile.wch,segments);
    return {kind:plan.kind,segments,ranges:plan.ranges,bytes:segments.reduce((n,s)=>n+s.data.length,0)};
  }
  let kind: string;
  if (profile.cortexEngine) {
    let end = 0;
    for (const { address, data } of segments) {
      if (address < end) throw Error('Overlapping Cortex-M image segments');
      end = address + data.byteLength;
      if (end > 0x1_0000_0000) throw Error('Cortex-M image exceeds address space');
    }
    kind = segments.length && segments.every(({ address, data }) =>
      ramPolicy(chip, address, data.byteLength)) ? 'ram' : 'flash';
    if (kind === 'flash' && !profile.cortexEngine.flashAvailable) throw Error('No Flash algorithm for this debug core');
    const bank = profile.cortexEngine.flashBank;
    const bankEnd = bank?.size ? bank.start + bank.size : 0;
    const auto = profile.cortexEngine.autoBanks;
    if (kind === 'flash' && auto) {
      const used = new Set<typeof auto[number]>();
      for (const { address, data } of segments) {
        let cursor = address;
        const end = cursor + data.byteLength;
        for (const candidate of auto) {
          if (cursor >= end || cursor < candidate.start) break;
          if (cursor >= candidate.start + candidate.size!) continue;
          used.add(candidate);
          cursor = candidate.start + candidate.size!;
        }
        if (cursor < end) throw Error('Image lies outside the available Cortex-M Flash banks');
      }
      const physical = [...used].map(b => ({ start: b.physicalStart ?? b.start, size: b.size! }))
        .sort((a, b) => a.start - b.start);
      if (physical.some((b, i) => i > 0 && physical[i - 1]!.start + physical[i - 1]!.size > b.start))
        throw Error('Multiple aliases of the same physical Flash were selected');
    } else if (kind === 'flash' && (profile.cortexEngine.builtin || bank) && (!bank ||
        !segments.every(({ address, data }) => address >= bank.start && address + data.byteLength <= bankEnd))) {
      throw Error('Image lies outside the selected Cortex-M Flash bank');
    }
  } else if (profile.cortexM) {
    const plan = planStm32F1Program(profile.cortexM, segments);
    kind = plan.pages.length ? 'flash' : 'ram';
  } else {
    const hpmKind = hpmImageKind(segments, chip, xpiOverrides);
    if (hpmKind === 'flash_xip' && profile.loader !== 'xpi-v1')
      throw Error('当前目标未绑定 Flash 下载算法，仅支持 RAM 下载');
    kind = hpmKind;
  }
  // Group adjacent LMAs for display without including gaps or zero-fill sections.
  const ranges: { start: number; end: number }[] = [];
  for (const { address, data } of segments) {
    const last = ranges.at(-1);
    if (last && last.end === address) last.end += data.length;
    else ranges.push({ start: address, end: address + data.length });
  }
  const bytes = segments.reduce((sum, s) => sum + s.data.length, 0);
  return { kind, segments, ranges, bytes };
}
