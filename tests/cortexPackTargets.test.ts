// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { ramPolicy } from '../src/engine/targetMemory';
import { resolveProbeLink } from '../src/engine/attachPreference';
import { refreshCortexTransport, BUILTIN_CORTEX, buildImportedCores, importedCortexTarget, importedCortexTargets, manualImportedCores, pruneImportedCortexTargets, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { armStackLength, armUnwindContext } from '../src/engine/armFaultFrame';
import { supportedTarget, supportsTransport } from '../src/engine/platform';
import { cortexDebugProfile, cortexGdbRamRanges, cortexTargetAp, cortexTransportTarget, targetProfile } from '../src/engine/targetProfile';
import { filterCortexTargets, type CortexCatalogDevice } from '../src/engine/cortexEngine';
import { useSessionStore } from '../src/stores/useSessionStore';
import { cortexGdbFlashProfile, deviceCapabilities } from '../src/engine/deviceCapabilities';
import { extractElfFlashSegments } from '../src/engine/flashProgrammer';
import { inspectFirmware, inspectSegments } from '../src/engine/hardwareSession';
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
  const d = { ...target.device, packId: undefined, jtagDebug: null };
  const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, {
    ...d, banks: d.banks.map(b => ({ ...b, jtagBypassIrBits: 18 })),
  }, 'disabled');
  assert.equal(targetProfile(id).cortexEngine?.jtagBypassIrBits, 18);
  const jtag = { kind: Link.ArmJtag, name: 'Arm JTAG', available: true, flags: 0, maxHz: 1000000,
    supportedFrequenciesHz: [1000000], freqBitmap: [0, 0, 0, 0] as [number, number, number, number] };
  const swd = { ...jtag, kind: Link.ArmSwd, name: 'Arm SWD' };
  const pref = { serial: 'Lite', chip: id, kind: Link.ArmJtag, clockHz: 1000000 };
  assert.equal(supportsTransport(id, Link.ArmJtag), true);
  assert.equal(resolveProbeLink(id, [jtag]), undefined);
  assert.equal(resolveProbeLink(id, [jtag, swd])?.kind, Link.ArmSwd);
  assert.equal(resolveProbeLink(id, [jtag, swd], pref)?.kind, Link.ArmJtag);
  assert.equal(resolveProbeLink(id, [swd], pref)?.kind, Link.ArmSwd);
  assert.equal(refreshCortexTransport(id, [{ ...d, jtagDebug: true, jtagBypassIrBits: 5 }]), true);
  assert.equal(targetProfile(id).cortexEngine?.jtagBypassIrBits, 5);
  assert.equal(resolveProbeLink(id, [jtag])?.kind, Link.ArmJtag);
  const updated = { ...d, jtagDebug: true, jtagBypassIrBits: 5,
    ramRegions: [{ start: 0x20000000, size: 65536 }] };
  assert.equal(refreshCortexTransport(id, [updated]), true);
  assert.equal(cortexTransportTarget(id), importedCortexTarget(id));
  assert.equal(refreshCortexTransport(id, [updated]), false);
  assert.equal(ramPolicy(id, 0x20002248, 4)?.bus, 0x20002248);
  assert.equal(ramPolicy(id, 0x2000ffff, 2), undefined);
  assert.deepEqual(cortexGdbRamRanges(targetProfile(id), d.ap), [[0x20000000, 0x20010000]]);
  assert.equal(refreshCortexTransport(target.id, [updated]), false);
  assert.equal(resolveProbeLink(id, [jtag])?.kind, Link.ArmJtag);
  for (const link of [swd, jtag]) {
    const fast = { ...link, maxHz: 20000000, supportedFrequenciesHz: [20000000, 1000000, 10000000] };
    assert.equal(resolveProbeLink(id, [fast])?.clockHz, 10000000);
    assert.equal(resolveProbeLink(id, [fast], { ...pref, kind: link.kind })?.clockHz, 1000000);
    const sparse = { ...fast, supportedFrequenciesHz: [20000000, 8000000, 12000000] };
    assert.equal(resolveProbeLink(id, [sparse])?.clockHz, 12000000);
    assert.equal(resolveProbeLink(id, [{ ...sparse, maxHz: 9000000 }])?.clockHz, 8000000);
  }
  const multidrop = registerImportedCortexTarget(BUILTIN_CORTEX, d, 'disabled', { swdTargetSel: 1 });
  assert.equal(supportsTransport(multidrop.id, Link.ArmJtag), false);
});

test('saved board follows current bank capacity, but never a renamed bank or another board', () => {
  const board = { name: 'Demo EVK', part: 'DEMO', aliases: '' };
  const main = { name: 'Main.FLM', start: 0x08000000, size: 512 * 1024, default: true,
    autoSelect: true, securityStates: ['disabled'], boards: [board] };
  const raw: CortexCatalogDevice = {
    vendor: 'Example', family: 'Demo', name: 'DEMO', core: 'Cortex-M4', processor: null, ap: 0,
    jtagDebug: true, hasScript: false, hasDfpFlash: false, banks: [main],
    coreProfile: { name: 'M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'no',
      dsp: 'no', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24 },
  };
  const select = () => registerImportedCortexTarget(BUILTIN_CORTEX, { ...raw, board }, 'disabled',
    { swdTargetSel: 1 }, [[0, 'User core']]);
  const { id } = select();
  const other = { ...main, name: 'Other.FLM', start: 0x09000000, boards: [{ ...board, name: 'Other EVK' }] };
  const updated = { ...main, size: 256 * 1024 };
  const row = { ...raw, banks: [updated, other] };
  assert.equal(refreshCortexTransport(id, [row]), true);
  assert.equal(refreshCortexTransport(id, [row]), false);
  const fresh = importedCortexTarget(id)!;
  assert.deepEqual(fresh.device.banks.map(b => [b.name, b.size]), [['Main.FLM', 256 * 1024]]);
  assert.equal(fresh.device.banks[0]!.autoSelect, false);
  assert.equal(supportedTarget(id)?.flashSizeKB, 256);
  assert.equal(targetProfile(id).cortexEngine?.flashBank?.size, 256 * 1024);
  assert.equal(fresh.swdTargetSel, 1);
  assert.deepEqual(fresh.cores, [[0, 'User core']]);

  for (const rows of [
    [{ ...row, banks: [{ ...updated, name: 'New.FLM' }, other] }],
    [{ ...row, banks: [{ ...updated, boards: other.boards }] }],
    [{ ...row, banks: [{ ...updated, securityStates: ['secure'] }] }],
    [],
  ]) {
    select();
    assert.equal(refreshCortexTransport(id, rows), true);
    assert.equal(supportedTarget(id), undefined);
    assert.equal(targetProfile(id).cortexEngine, undefined);
    assert.equal('device' in cortexTransportTarget(id), false);
  }
  const next = registerImportedCortexTarget(BUILTIN_CORTEX, { ...raw, board, banks: [{ ...updated, name: 'New.FLM' }] }, 'disabled');
  assert.notEqual(next.id, id);
  assert.equal(targetProfile(next.id).cortexEngine?.flashBank?.name, 'New.FLM');
});

test('saved automatic routing requires re-selection when a bank is added or removed', () => {
  const bank = { name: 'First', start: 0, size: 256, default: true, autoSelect: true, securityStates: ['disabled'] };
  const device: CortexCatalogDevice = {
    vendor: 'Example', family: 'Demo', name: 'AUTO_REFRESH', core: 'M4', processor: null, ap: 0,
    jtagDebug: true, hasScript: false, hasDfpFlash: false, banks: [bank, { ...bank, name: 'Second', start: 0x1000 }],
    coreProfile: { name: 'M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'no',
      dsp: 'no', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24 },
  };
  for (const banks of [[bank], [...device.banks, { ...bank, name: 'Extra', start: 0x2000 }]]) {
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled', {autoFlash: true});
    assert.equal(refreshCortexTransport(id, [{ ...device, banks }]), true);
    assert.equal(importedCortexTarget(id), undefined);
  }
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
    banks: [{ ...base.banks[0]!, size: 16, physicalStart: 0x20000080 }],
    ramRegions: [{ start: 0x20000000, size: 256 }],
    flashRegions: [{ start: 0x20000020, size: 32 }],
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
  };
  sibling.debugCores = [{ core: base.core, processor: base.processor, ap: 0, hasScript: false, coreProfile: base.coreProfile }];
  const cores = buildImportedCores(sibling, [base, sibling]);
  assert.deepEqual(cores.map(([ap]) => ap), [3, 0]);
  assert.match(cores[0]![1], /CM4.*AP3/);
  const target = registerImportedCortexTarget('e'.repeat(64), sibling, 'disabled', {}, cores);
  const single = registerImportedCortexTarget('c'.repeat(64), sibling, 'disabled');
  assert.equal(cortexTargetAp(cortexTransportTarget(single.id), 0), 3);
  const profile = targetProfile(target.id);
  for (const core of [undefined, 0, 3, 99]) {
    assert.equal(cortexTargetAp(cortexTransportTarget(target.id), core), cortexTargetAp(profile, core));
  }
  assert.deepEqual(profile.cores?.map(([ap]) => ap), [3, 0]);
  assert.equal(cortexDebugProfile(target.id, 0)?.name, "Cortex-M7");
  assert.equal(cortexDebugProfile(target.id, 3)?.name, "Cortex-M4");
  assert.equal(cortexTargetAp(profile), 3);
  assert.equal(cortexTargetAp(profile, 0), 0);
  assert.ok(ramPolicy(target.id, 0x20000000, 4, 3));
  assert.equal(ramPolicy(target.id, 0x20000000, 4, 0), undefined);
  assert.equal(cortexTargetAp(profile, 99), 3);
  assert.deepEqual(cortexGdbRamRanges(profile, 3), [[0x20000000, 0x20000020], [0x20000040, 0x20000080], [0x20000090, 0x20000100]]);
  assert.deepEqual(cortexGdbRamRanges(profile, 0), []);
  assert.equal(armStackLength(target.id, 0, 0x20000040), 0);
  assert.equal(armStackLength(target.id, 3, 0x20000040), 64);
  assert.equal(armStackLength(target.id, 3, 0x20000080), 0);
  assert.equal(armStackLength(target.id, 3, 0x200000e0), 32);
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

test('built-in algorithms keep same-address banks distinct across both USB backends', () => {
  const first = { name: 'Small', start: 0x08000000, size: 256, default: true, securityStates: ['disabled'] };
  const second = { ...first, name: 'Large', size: 512 };
  const device: CortexCatalogDevice = {
    vendor: 'Example', family: 'Dual', name: 'MCU77', core: 'Cortex-M4', processor: 'CM4', ap: 3,
    jtagDebug: false, banks: [first, second], hasScript: true, hasDfpFlash: false,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
  };
  const rows = [...Array(501).fill({...device, ap: 1}), device];
  assert.deepEqual(filterCortexTargets(rows, 'EXAMPLE ap3  mcu77 CM4'), [device]);
  assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled'), /algorithm/);
  assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX, device, 'secure', {flashBank: first}), /security/);
  const targets = device.banks.map(flashBank =>
    registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled', { flashBank }));
  const small = targets[0]!.id, large = targets[1]!.id;
  assert.notEqual(small, large);
  pruneImportedCortexTargets([]);
  assert.equal(targetProfile(small).cortexEngine?.flashBank?.name, first.name);
  const segments = [{ address: first.start + 254, data: Uint8Array.of(1, 2, 3, 4), name: 'app' }];
  assert.throws(() => inspectSegments(segments, small), /outside/);
  assert.equal(inspectSegments(segments, large).kind, 'flash');
  const activeTransport = { kind: Link.ArmSwd, arch: 'ARM_CORTEX_M', clockHz: 1000000, generation: 1, idcodeOrDpidr: 0, name: 'SWD' } as const;
  for (const link of ['tauri-usb', 'webusb'] as const) {
    const session = { link, streaming: false, activeTransport };
    assert.equal(deviceCapabilities(small, session, 3).gdbFlash, link === 'tauri-usb');
    assert.equal(deviceCapabilities(small, session, 0).gdbFlash, false);
    assert.equal(deviceCapabilities(small, { ...session, streaming: true }, 3).gdbFlash, false);
    assert.equal(deviceCapabilities(small, session, 3).canDownload, true);
    assert.equal(deviceCapabilities(small, session, 0).canDownload, false);
    assert.equal(deviceCapabilities(small, { ...session, streaming: true }, 3).canDownload, false);
  }
  const engine = targetProfile(small).cortexEngine!;
  assert.deepEqual(cortexGdbFlashProfile(engine, { ...activeTransport, idcodeOrDpidr: 0x2ba01477 }), {
    device: device.name, vendor: device.vendor, core: device.core, processor: engine.processor,
    ap: 3, securityState: 'disabled', bankStart: first.start, bankName: first.name, dpidr: 0x2ba01477,
  });
  const jtag = { ...activeTransport, kind: Link.ArmJtag };
  assert.equal(cortexGdbFlashProfile({ ...engine, jtagBypassIrBits: 1 }, jtag), undefined);
  assert.equal(cortexGdbFlashProfile(engine, jtag)?.dpidr, undefined);
  const imported = registerImportedCortexTarget('f'.repeat(64), device);
  assert.equal(deviceCapabilities(imported.id, { link: 'tauri-usb', streaming: false, activeTransport }, 3).gdbFlash, false);
  assert.equal(deviceCapabilities(imported.id, { link: 'webusb', streaming: false, activeTransport }, 3).canDownload, false);
  const flm = registerImportedCortexTarget(imported.packId, { ...device, hasScript: false }, 'disabled', { flashBank: first });
  const native = { link: 'tauri-usb', streaming: false, activeTransport } as const;
  assert.equal(deviceCapabilities(flm.id, native, 3).gdbFlash, true);
  assert.equal(deviceCapabilities(flm.id, native, 0).gdbFlash, false);
  assert.equal(deviceCapabilities(flm.id, { ...native, link: 'webusb' }, 3).gdbFlash, false);
  const selected = targetProfile(flm.id).cortexEngine!;
  assert.deepEqual(cortexGdbFlashProfile(selected, activeTransport), {
    ...cortexGdbFlashProfile(engine, activeTransport), packId: imported.packId,
  });
  assert.equal(cortexGdbFlashProfile({ ...selected, hasScript: true }, activeTransport), undefined);
  assert.equal(cortexGdbFlashProfile({ ...selected, flashBank: undefined }, activeTransport), undefined);
});

test('automatic Flash routing persists independently and accepts sparse writes but rejects gaps and aliases', () => {
  const low = { name: 'Bank0', start: 0x8000000, size: 256, default: true, autoSelect: true, securityStates: ['disabled'] };
  const high = { ...low, start: low.start + 256, name: 'Bank1' };
  const device: CortexCatalogDevice = {
    vendor: 'Example', family: 'Dual', name: 'MULTI', core: 'Cortex-M4', ap: 2, processor: null,
    jtagDebug: false, banks: [high, low], hasScript: false, hasDfpFlash: false,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
  };
  const segment = (address: number) => ({ address, name: 'app', data: Uint8Array.of(1, 2, 3, 4) });
  const crossing = [segment(high.start - 2)];
  for (const core of ['Cortex-M23', 'Cortex-M33', 'Cortex-M35P', 'Cortex-M42', 'Cortex-M52', 'Cortex-M55', 'Cortex-M85']) {
    const secure = { ...low, securityStates: ['secure'] };
    const view = { ...secure, name: 'Alias', start: 0x0c000000, physicalStart: secure.start };
    const nonSecure = { ...low, name: 'NS', start: 0x10000000, securityStates: ['non-secure'] };
    const part: CortexCatalogDevice = { ...device, name: core + '-TZ', core,
      coreProfile: { ...device.coreProfile, name: core, architecture: 'arm-v8-m-mainline', trustZone: 'optional' }, banks: [secure, view, nonSecure] };
    const route = registerImportedCortexTarget(BUILTIN_CORTEX, part, 'secure', { autoFlash: true });
    assert.deepEqual(armUnwindContext(route.id, 2), {armv8m:true, trustZone:true});
    assert.deepEqual(targetProfile(route.id).cortexEngine?.autoBanks, [secure, view]);
    assert.equal(inspectSegments([segment(view.start)], route.id).kind, 'flash');
    assert.throws(() => inspectSegments([segment(nonSecure.start)], route.id), /outside/);
    assert.throws(() => inspectSegments([segment(secure.start), segment(view.start)], route.id), /aliases/);
    assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX, part, 'non-secure', { autoFlash: true }), /compatible/);
    assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX, part, undefined, { autoFlash: true }), /compatible/);
  }
  for (const source of [BUILTIN_CORTEX, 'b'.repeat(64)]) {
    const { id } = registerImportedCortexTarget(source, device, 'disabled', { autoFlash: true });
    const locked = registerImportedCortexTarget(source, device, 'disabled', { flashBank: low });
    assert.notEqual(id, locked.id);
    assert.deepEqual(targetProfile(id).cortexEngine?.autoBanks, [low, high]);
    assert.equal(inspectSegments(crossing, id).kind, 'flash');
    assert.throws(() => inspectSegments(crossing, locked.id), /outside/);
    assert.throws(() => inspectSegments([segment(high.start + 255)], id), /outside/);
    for (const invalid of [{ start: low.start }, { physicalStart: low.start }, { autoSelect: false }, { securityStates: ['secure'] }]) {
      assert.throws(() => registerImportedCortexTarget(source, {
        ...device, banks: [low, { ...high, ...invalid }],
      }, 'disabled', { autoFlash: true }), /distinct compatible/);
    }
    const alias = { ...high, name: 'Alias', start: high.start + 512, physicalStart: high.start };
    const views = registerImportedCortexTarget(source, {
      ...device, name: 'VIEWS', banks: [low, high, alias],
    }, 'disabled', { autoFlash: true });
    assert.equal(inspectSegments([segment(low.start), segment(alias.start)], views.id).kind, 'flash');
    assert.throws(() => inspectSegments([segment(high.start), segment(alias.start)], views.id), /aliases/);
    const sparse = registerImportedCortexTarget(source, {
      ...device, name: 'SPARSE', banks: [low, { ...high, start: high.start + 16 }],
    }, 'disabled', { autoFlash: true });
    assert.throws(() => inspectSegments(crossing, sparse.id), /outside/);
    assert.equal(inspectSegments([segment(low.start), segment(high.start + 16)], sparse.id).kind, 'flash');
  }
});

test('debug-only views survive refresh without borrowing an incompatible Flash bank', () => {
  const device: CortexCatalogDevice = {
    vendor: 'Example', family: 'Mixed', name: 'Mixed33', core: 'Cortex-M33', processor: 'CM33', ap: 2,
    jtagDebug: false, hasScript: false, hasDfpFlash: true,
    banks: [{ name: 'Main', start: 0x08000000, size: 512, default: true, securityStates: ['disabled'] }],
    coreProfile: { name: 'Cortex-M33', architecture: 'armv8-m', trustZone: 'optional', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xd21 },
  };
  const select = (aps: number[]) => registerImportedCortexTarget(BUILTIN_CORTEX, device, 'secure',
    { debugOnly: true }, manualImportedCores(device, aps));
  const { id } = select([2, 4]);
  assert.notEqual(id, registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled').id);
  assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX, device, 'secure'), /compatible/);
  assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX, device, 'secure',
    { debugOnly: true, flashBank: device.banks[0] }), /debug-only/);
  refreshCortexTransport(id, [device]);
  const engine = targetProfile(id).cortexEngine!;
  assert.equal(engine.securityState, 'secure');
  assert.equal(engine.flashAvailable, false);
  assert.equal(supportedTarget(id)?.flashSizeKB, 0);
  assert.equal(cortexGdbFlashProfile(engine, undefined), undefined);
  assert.throws(() => inspectSegments([{ address: 0x08000000, data: Uint8Array.of(1), name: 'x' }], id));
  const old = useSessionStore.getState();
  try {
    assert.ok(old.setSelectedChipId(id));
    assert.equal(useSessionStore.getState().activeCoreIndex, 2);
    old.setActiveCoreIndex(4);
    const revision = useSessionStore.getState().targetRevision;
    assert.equal(select([2, 7]).id, id);
    assert.ok(old.setSelectedChipId(id));
    assert.equal(useSessionStore.getState().activeCoreIndex, 2);
    assert.ok(useSessionStore.getState().targetRevision > revision);
    assert.deepEqual(targetProfile(id).cores?.map(([ap]) => ap), [2, 7]);
  } finally {
    useSessionStore.setState(old);
  }
});
