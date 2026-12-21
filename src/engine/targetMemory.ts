// SPDX-License-Identifier: BSD-3-Clause
import { findChipById } from './chipDatabase';
import { cortexTargetAp, targetProfile } from './targetProfile';
import { regionsFor } from './targetRegions';


function valid(address: number, length: number) {
  return (
    Number.isInteger(address) &&
    address >= 0 &&
    Number.isInteger(length) &&
    length > 0 &&
    address + length <= 0x100000000
  );
}

export function ramPolicy(chip: string, address: number, length: number, hart?: number) {
  if (!valid(address, length)) return;
  const regions = regionsFor(chip);
  const end = address + length;
  const profile = targetProfile(chip);
  const engine = profile.cortexEngine;
  if (engine && cortexTargetAp(profile, hart) !== engine.ap) return;
  const flash = engine?.flashRegions;
  if (flash?.some((r) => address < r.start + r.size && r.start < end)) return;
  if (!regions) {
    const device = findChipById(chip);
    if (device && address >= device.ramBase && end <= device.ramBase + device.ramSizeKB * 1024)
      return { name: 'RAM', start: device.ramBase, end: device.ramBase + device.ramSizeKB * 1024, bus: address, uncached: false };
    return;
  }
  hart ??= 0;
  const region = regions.find((r) => address >= r.start && end <= r.end);
  if (!region || (region.bus && region.bus[hart] === undefined)) return;
  return {
    name: region.name,
    start: region.start,
    end: region.end,
    uncached: region.uncached,
    bus: region.bus ? region.bus[hart]! + address - region.start : address,
  };
}

// Explicit raw SBA may also target non-RAM. Never split a local alias across banks.
export function sbaAddress(chip: string, hart: number, address: number, length: number) {
  const regions = regionsFor(chip);
  if (!regions || length === 0) return address;
  if (!valid(address, length)) throw Error('Invalid RV32 SBA range');
  const policy = ramPolicy(chip, address, length, hart);
  if (policy) return policy.bus;
  if (regions.some((r) => r.bus && address < r.end && address + length > r.start)) {
    if (ramPolicy(chip, address, length)) throw Error('Invalid hart for local SBA');
    throw Error('SBA range crosses local RAM boundary');
  }
  return address;
}
