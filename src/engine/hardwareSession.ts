// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, ProbeXUsbDeviceInfo } from '../types/debugger';
import { ramPolicy } from './targetMemory';
import { targetProfile } from './targetProfile';
import { extractElfFlashSegments } from './flashProgrammer';
import { hpmImageKind } from './hpmXpiLoader';
import { planStm32F1Program } from './stm32f1Loader';

export function selectProbe(devices: ProbeXUsbDeviceInfo[], previous: string) {
  if (previous) return previous;
  return devices.length === 1 ? devices[0]!.serialNumber : '';
}

export function inspectFirmware(elf: ParsedElfImage, chip: string) {
  const profile = targetProfile(chip);
  if (!profile.memory && !profile.cortexM && !profile.cortexEngine) throw Error('未配置目标下载算法');
  const main = elf.symbols.find((s) => s.name === 'main' && s.type === 'FUNC')?.value;
  const rtt = elf.symbols.find((s) => /^_?SEGGER_RTT$/i.test(s.name) && s.sectionIndex !== 0)?.value;
  const segments = extractElfFlashSegments(elf, chip);
  let kind: string;
  if (profile.cortexEngine) {
    kind = segments.length && segments.every(({ address, data }) =>
      ramPolicy(chip, address, data.byteLength)) ? 'ram' : 'flash';
  } else if (profile.cortexM) {
    const plan = planStm32F1Program(profile.cortexM, segments);
    kind = plan.pages.length ? 'flash' : 'ram';
  } else {
    const hpmKind = hpmImageKind(segments, chip);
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
  return { elf, main, rtt, kind, segments, ranges, bytes };
}
