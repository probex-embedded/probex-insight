// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildImportedCores, importedCortexTargets, manualImportedCores, pruneImportedCortexTargets, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { supportedTarget, supportsTransport } from '../src/engine/platform';
import { cortexGdbRamRanges, cortexTargetAp, targetProfile } from '../src/engine/targetProfile';
import type { CortexCatalogDevice } from '../src/engine/cortexEngine';
import { useSessionStore } from '../src/stores/useSessionStore';
import { deviceCapabilities } from '../src/engine/deviceCapabilities';
import { extractElfFlashSegments } from '../src/engine/flashProgrammer';
import { inspectFirmware } from '../src/engine/hardwareSession';
import { emptyElf } from '../src/engine/workbenchSnapshot';
import { ProbeXDebugTransportKind as Link } from '../src/engine/protocol/frame';

test('a selected DFP device participates in target lookup and engine routing', () => {
  const target = registerImportedCortexTarget('a'.repeat(64), {
    vendor: 'Example',
    family: 'Demo',
    name: 'DEMO123',
    core: 'Cortex-M4',
    processor: 'CM4',
    jtagDebug: false,
    ap: 0,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
    banks: [{ name: 'Main', start: 0x0800_0000, size: 262144, default: true }],
    hasScript: true,
    hasDfpFlash: false,
  });
  assert.equal(supportedTarget(target.id)?.name, 'DEMO123');
  assert.equal(targetProfile(target.id).cortexEngine?.packId, 'a'.repeat(64));
  assert.equal(targetProfile(target.id).cortexEngine?.deviceName, 'DEMO123');
  assert.equal(supportsTransport(target.id, Link.ArmSwd), true);
  assert.equal(supportsTransport(target.id, Link.ArmJtag), false);
});

test('stale imported targets are pruned when a DFP pack is removed', () => {
  const device: CortexCatalogDevice = {
    vendor: 'Example',
    family: 'Demo',
    name: 'PRUNE_ME',
    core: 'Cortex-M4',
    processor: 'CM4',
    jtagDebug: false,
    ap: 0,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
    banks: [{ name: 'Main', start: 0x0800_0000, size: 262144, default: true }],
    hasScript: false,
    hasDfpFlash: false,
  };
  const target = registerImportedCortexTarget('b'.repeat(64), device);
  assert.equal(pruneImportedCortexTargets(['c'.repeat(64)]), true);
  assert.equal(importedCortexTargets().some((entry) => entry.id === target.id), false);
});

test('cortex query dialog resolves a cancellation once and clears state', () => {
  const resolved: Array<number | null> = [];
  useSessionStore.getState().setCortexQuery({
    query: {
      id: 9,
      kind: 'choices',
      message: 'Choose clock',
      choices: [1, 2],
      defaultValue: 1,
      deadlineMs: Date.now() + 1000,
    },
    resolve: (value) => resolved.push(value),
  });
  useSessionStore.getState().answerCortexQueryDialog(null);
  useSessionStore.getState().answerCortexQueryDialog(2);
  assert.deepEqual(resolved, [null]);
  assert.equal(useSessionStore.getState().cortexQuery, null);
});


test('imported Cortex devices expose their default AP and accept ARM ELF segments', () => {
  const target = registerImportedCortexTarget('d'.repeat(64), {
    vendor: 'Example',
    family: 'Dual',
    name: 'DUAL_AP2',
    ramRegions: [{ start: 0x20000000, size: 0x100 }, { start: 0x08000000, size: 0x100 }],
    core: 'Cortex-M7',
    processor: 'CM7',
    jtagDebug: false,
    ap: 2,
    coreProfile: {
      name: 'Cortex-M7', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'optional', dataWatchpoints: 'full', cpuidPart: 0xc27,
    },
    banks: [{ name: 'Main', start: 0x0800_0000, size: 262144, default: true }],
    hasScript: false,
    hasDfpFlash: false,
  });
  const profile = targetProfile(target.id);
  assert.deepEqual(profile.cores, [[2, 'CM7 · DUAL_AP2']]);
  const caps = deviceCapabilities(target.id, {
    link: 'tauri-usb',
    streaming: false,
    activeTransport: {
      arch: 'ARM_CORTEX_M',
      kind: Link.ArmSwd,
      clockHz: 1_000_000,
      idcodeOrDpidr: 0,
      name: 'SWD',
    },
  } as never, 2);
  assert.equal(caps.canDownload, true);
  assert.equal(caps.loader, 'cortex-engine');
  assert.equal(deviceCapabilities(target.id, { link: 'tauri-usb', streaming: false, activeTransport: null }, 2).canDownload, false);
  assert.equal(caps.reset, true);
  assert.equal(caps.gdb, true);
  assert.equal(cortexTargetAp(profile, 0), 2);
  assert.equal(cortexTargetAp(profile, 2), 2);
  const dual = targetProfile('stm32h747xi');
  assert.equal(cortexTargetAp(dual, 3), 3);
  assert.equal(cortexTargetAp(dual, 1), 0);
  const elf = {
    ...emptyElf,
    header: { ...emptyElf.header, architecture: 'ARM_CORTEX_M' as const, machine: 40, elfClass: 32 as const, endianness: 'little' as const },
    rawBytes: Uint8Array.of(1, 2, 3, 4),
    programHeaders: [{
      index: 0, type: 1, typeName: 'LOAD', flags: 5, offset: 0, vaddr: 0x0800_0000, paddr: 0x0800_0000,
      filesz: 4, memsz: 4, flagsText: 'R E', align: 4,
    }],
    headerWithProgramHeaders: undefined,
  };
  elf.header = { ...elf.header, phNum: 1, phEntSize: 32 };
  const segments = extractElfFlashSegments(elf as never, target.id);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]!.address, 0x0800_0000);
  assert.deepEqual(Array.from(segments[0]!.data), [1, 2, 3, 4]);
  assert.equal(inspectFirmware(elf, target.id).kind, 'flash');
  elf.programHeaders[0]!.paddr = 0x200000fc;
  assert.equal(inspectFirmware(elf, target.id).kind, 'ram');
  elf.programHeaders[0]!.paddr = 0xffff_fffe;
  assert.throws(() => inspectFirmware(elf, target.id), /exceeds address space/);
  elf.programHeaders[0]!.paddr = 0x200000fe;
  assert.equal(inspectFirmware(elf, target.id).kind, 'flash');
  elf.header.phNum = 2;
  elf.programHeaders.push({ ...elf.programHeaders[0]!, paddr: 0x200000fc });
  assert.throws(() => inspectFirmware(elf, target.id), /Overlapping/);
});


test('imported DFP sibling processors are grouped into switchable AP cores', () => {
  const base: CortexCatalogDevice = {
    vendor: 'Example', family: 'Dual', name: 'MULTI', core: 'Cortex-M7', processor: 'CM7',
    jtagDebug: false, ap: 0,
    coreProfile: {
      name: 'Cortex-M7', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'optional', dataWatchpoints: 'full', cpuidPart: 0xc27,
    },
    banks: [{ name: 'Main', start: 0x0800_0000, size: 262144, default: true }],
    hasScript: false, hasDfpFlash: false, packId: 'e'.repeat(64),
  };
  const sibling: CortexCatalogDevice = {
    ...base, core: 'Cortex-M4', processor: 'CM4', ap: 3,
    ramRegions: [{ start: 0x20000000, size: 256 }],
    flashRegions: [{ start: 0x20000020, size: 32 }],
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
  };
  const cores = buildImportedCores(sibling, [base, sibling]);
  assert.deepEqual(cores.map(([ap]) => ap), [3, 0]);
  assert.match(cores[0]![1], /CM4.*AP3/);
  const target = registerImportedCortexTarget('e'.repeat(64), sibling, 'disabled', {}, cores);
  const profile = targetProfile(target.id);
  assert.deepEqual(profile.cores?.map(([ap]) => ap), [3, 0]);
  assert.equal(cortexTargetAp(profile), 3);
  assert.equal(cortexTargetAp(profile, 0), 0);
  assert.equal(cortexTargetAp(profile, 99), 3);
  assert.deepEqual(cortexGdbRamRanges(profile, 3), [[0x20000000, 0x20000020], [0x20000040, 0x20000100]]);
  assert.deepEqual(cortexGdbRamRanges(profile, 0), []);
  assert.deepEqual(cortexGdbRamRanges(targetProfile('stm32f103zet6'), 0), [[0x20000000, 0x20010000]]);
});


test('manual AP override keeps the selected processor first and rejects bad values', () => {
  const device: CortexCatalogDevice = {
    vendor: 'Example', family: 'Dual', name: 'MANUAL_AP', core: 'Cortex-M7', processor: 'CM7',
    jtagDebug: false, ap: 2,
    coreProfile: {
      name: 'Cortex-M7', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'optional', dataWatchpoints: 'full', cpuidPart: 0xc27,
    },
    banks: [], hasScript: false, hasDfpFlash: false,
  };
  assert.deepEqual(manualImportedCores(device, [0, 3]).map(([ap]) => ap), [2, 0, 3]);
  assert.match(manualImportedCores(device, [0, 3])[1]![1], /AP0/);
  assert.deepEqual(manualImportedCores(device, [2]), [[2, 'CM7 · MANUAL_AP (AP2)']]);
  assert.deepEqual(manualImportedCores(device, [256]), []);
});
