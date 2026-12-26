// SPDX-License-Identifier: BSD-3-Clause
import { findChipById } from './chipDatabase';
import { bankMatchesSecurity, importedCortexTarget } from './cortexPackRegistry';
import { validateXpiSelection, type HpmXpiOverrides } from './hpmXpiLoader';
import { ramPageSize } from './inspection';
import { ramPolicy } from './targetMemory';
import { cortexPointProfile, targetProfile } from './targetProfile';
import type { ProbeXDiscoveredSession } from './probeTypes';

interface ViewTarget {
  selectedChipId: string;
  activeCoreIndex: number;
  probexSession: ProbeXDiscoveredSession | null;
  xpiFlashOverrides: Record<string, HpmXpiOverrides>;
}

interface Stop {
  cycle: number;
  pc: number;
  registers: readonly unknown[];
}

export interface FlashRange { start: number; end: number }

// A blank snapshot starts at the ELF entry point. Only use a captured stop
// in the current code bank, never an ELF address, as evidence of execution.
export function flashAtStop(target: ViewTarget, stop: Stop): FlashRange | undefined {
  const { selectedChipId: chip, activeCoreIndex: core, probexSession: session } = target;
  const arch = session?.activeTransport?.arch;
  if (!arch || session.streaming || session.targetLost || session.reconnectRequired || stop.cycle <= 0 ||
      !stop.registers.length || !Number.isInteger(stop.pc)) return;
  const executing = (start: number, size: number) => {
    const end = start + size;
    if (Number.isInteger(start) && start >= 0 && Number.isInteger(size) && size > 0 &&
        end <= 0x100000000 && stop.pc >= start && stop.pc < end) return { start, end };
  };
  const profile = targetProfile(chip);
  if (arch === 'RISCV_RV32') {
    const banks = profile.xpiBanks;
    const board = findChipById(chip);
    // XPI apertures can be much larger than the installed NOR. A bare
    // chip, optional second NOR or hybrid alias has no such capacity proof.
    if (!banks || board?.category !== 'board' || !profile.cores?.some(([id]) => id === core)) return;
    const bank = banks.find(b => b.name === 'xpi0' && b.flashBase === board.flashBase);
    if (!bank) return;
    try {
      const enabled = validateXpiSelection(banks, target.xpiFlashOverrides[chip] ?? {});
      if (enabled !== 'both' && enabled !== bank.name) return;
    } catch { return; }
    return executing(bank.flashBase, Math.min(bank.length, board.flashSizeKB * 1024));
  }

  // flashRegions also contains other APs, unselected algorithms and aliases.
  // Use the selected, qualified code bank and the same checks as Flash points.
  if (profile.cortexEngine) {
    const selected = importedCortexTarget(chip);
    const bank = selected?.flashBank;
    if (!selected || selected.device.ap !== core || !bank?.size ||
        !bankMatchesSecurity(selected.device, bank, selected.securityState)) return;
    const code = cortexPointProfile(chip);
    if (!code) return;
    return executing(bank.start, code.generic?.size ?? bank.size);
  }
  if (core !== 0) return;
  const flash = profile.cortexM?.flash;
  if (flash) return executing(flash.base, flash.size);
  const device = findChipById(chip);
  if (profile.builtinFlash && device?.arch === arch && !device.trustZone)
    return executing(device.flashBase, device.flashSizeKB * 1024);
}

// The viewport is anchored to a single bank. Scrolling from an unknown
// address must never authorize a read on the other side of a boundary.
export function memoryPageRead(chip: string, core: number, base: number, page: number,
  flash?: FlashRange) {
  if (!Number.isInteger(base) || base < 0 || !Number.isInteger(page) || page < 0) return;
  const address = Math.max(page, base);
  const limit = page + 256 - address;
  if (limit <= 0 || address < 0 || address >= 0x100000000) return;
  if (flash && base >= flash.start && base < flash.end) {
    const length = Math.min(limit, flash.end - address);
    if (length > 0) return { address, length, writable: false };
    return;
  }
  const ram = ramPolicy(chip, base, 1, core);
  if (!ram || address >= ram.end) return;
  const length = Math.min(limit, ram.end - address, ramPageSize(chip, address, core));
  if (length > 0) return { address, length, writable: true };
}
