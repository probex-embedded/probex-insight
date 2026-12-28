// SPDX-License-Identifier: BSD-3-Clause
import { formatScopeRate, scopePeriodsUs } from '../src/engine/scopeRates';
import { buildArmStrictDumpPayload } from '../src/engine/protocol/arm';
import { buildRiscvPeriodicDumpPayload } from '../src/engine/protocol/riscv';
import { readFileSync } from 'node:fs';
import { parseElfBinary } from '../src/engine/elfParser';
import { unwindFrameWithCfi } from '../src/engine/cfiUnwinder';
import { decodeLocationExpr } from '../src/engine/dwarfInfoParser';
import test from 'node:test';
import { breakpointLine, sourceRow } from '../src/engine/sourceLineIndex';
import assert from 'node:assert/strict';
import { disassembleCodeSection } from '../src/engine/disassembler';

import {
  decodeProbeXFrame,
  encodeProbeXFrame,
  ProbeXControlOp,
  ProbeXTunnel,
} from '../src/engine/probexProtocol';
import { demangleCppSymbol } from '../src/engine/demangler';
import { evaluateCExpression } from '../src/engine/expressionEvaluator';
import { decodeSwoItmStream, encodeSwoItmText } from '../src/engine/swoItmDecoder';
import { runTargetInitScript } from '../src/engine/initScriptRunner';
import { buildCrashDumpBundle, parseCrashDumpJson } from '../src/engine/crashDump';
import { extractZipEntry, listZipEntries } from '../src/engine/cmsisPackLoader';
import { buildCortexM4DemoElf } from './fixtures/demoFirmwareBuilder';
import { ProbeXVirtualTransport, VirtualSession } from './fixtures/virtualProbe';
import { McuSimulator } from './fixtures/simulator';
import { evaluateDemoLocals } from './fixtures/demoLocals';
import {
  buildFlmRamWorkspace,
  massEraseTargetChip,
  ParsedFlmAlgorithm,
  programAndVerifyTarget,
  resolveBuiltinFlashDriver,
  resolveTouchedFlmSectors,
} from '../src/engine/flashProgrammer';
import {
  analyzeStaticStackUsage,
  buildElfFootprintItems,
  computeTreemapLayout,
  parseGccStackUsageText,
} from '../src/engine/elfAnalyzer';
import { canReadSvdRegister, canWriteSvdRegister, extractFieldValue, formatFieldEnumLabel, setFieldValue } from '../src/engine/svdParser';
import { ProbeXDebugTransportKind } from '../src/engine/probexProtocol';
import {
  evaluateCfiAtPc,
  parseArmExidxEntries,
  parseDwarfCfiSections,
} from '../src/engine/cfiUnwinder';
import { unwindHardwareCallStack } from '../src/engine/stackUnwinder';
import { evaluateBreakpointHit, evaluateHitCondition } from '../src/engine/breakpointEngine';
import {
  parseProjectWorkspaceJson,
  relocateBreakpointsOnElf,
  relocateWatchpointsOnElf,
  relocateWatchVariablesOnElf,
  resolveBreakpointSymbolAnchor,
} from '../src/engine/projectWorkspace';

test('Scope labels preserve measured rates and both protocols encode 200 kHz as 5 µs', () => {
  assert.deepEqual([0, 999, 1000, 12500, 199999, 200000].map(formatScopeRate),
    ['0 Hz', '999 Hz', '1 kHz', '12.5 kHz', '199.999 kHz', '200 kHz']);
  const periodUs = Math.min(...scopePeriodsUs);
  assert.equal(periodUs, 5);
  assert.ok(scopePeriodsUs.every((p, i) => Number.isInteger(p) && (!i || p < scopePeriodsUs[i - 1]!)));
  const addr = 0x20000000;
  const arm = buildArmStrictDumpPayload({ clockHz: 30_000_000, periodUs, samples: 20000,
    samplesPerFrame: 16, regions: [{ addr, bytes: 4 }] });
  const rv = buildRiscvPeriodicDumpPayload({ periodUs, sampleCount: 0,
    samplesPerFrame: 16, regions: [{ addr, len: 4 }] });
  assert.equal(new DataView(arm.buffer, arm.byteOffset).getUint32(7, true), 5);
  assert.equal(new DataView(rv.buffer, rv.byteOffset).getUint32(3, true), 5);
});

test('ProbeX V2.0 8-byte frame codec round-trips payload and header fields', () => {
  const payload = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0xaa, 0xbb]);
  const wire = encodeProbeXFrame({
    tunnelId: ProbeXTunnel.Control,
    flags: 0x01,
    tag: 0x1234,
    opcode: ProbeXControlOp.HELLO,
    aux: 0x05,
    payload,
  });
  assert.equal(wire.byteLength, 8 + payload.byteLength);
  const decoded = decodeProbeXFrame(wire);
  assert.ok(decoded);
  assert.equal(decoded.tunnelId, ProbeXTunnel.Control);
  assert.equal(decoded.flags, 0x01);
  assert.equal(decoded.tag, 0x1234);
  assert.equal(decoded.opcode, ProbeXControlOp.HELLO);
  assert.equal(decoded.aux, 0x05);
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));
});

test('Itanium C++ symbol demangler decodes nested namespaces, templates, and built-in types', () => {
  assert.equal(
    demangleCppSymbol('_ZN3foc10Controller6updateEff'),
    'foc::Controller::update(float, float)'
  );
  assert.equal(demangleCppSymbol('_Z12pid_compute_fi'), 'pid_compute_(float, int)');
  assert.equal(demangleCppSymbol('main'), 'main');
});

test('Real C expression evaluator supports registers, arithmetic, pointer deref, and casts', () => {
  const elf = buildCortexM4DemoElf();
  const sim = new McuSimulator(elf);
  const snap = sim.getSnapshot();

  // Write a known float 3.5 into SRAM 0x20000040
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, 3.5, true);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < 4; i++) sim.writeByte(0x20000040 + i, bytes[i]!);

  const ctx = {
    elf,
    registers: snap.registers,
    memoryRegions: sim.getSnapshot().memoryRegions,
    readByte: (addr: number) => sim.readByte(addr),
  };

  const r1 = evaluateCExpression('(0x10 + 4) * 2', ctx);
  assert.equal(r1.ok, true);
  assert.equal(r1.value, 40);

  const r2 = evaluateCExpression('*(float*)0x20000040', ctx);
  assert.equal(r2.ok, true);
  assert.ok(Math.abs((r2.value ?? 0) - 3.5) < 1e-4);

  const r3 = evaluateCExpression('$pc == $pc', ctx);
  assert.equal(r3.ok, true);
  assert.equal(r3.value, 1);
});

test('ARM CoreSight SWO/ITM decoder extracts multi-port text and DWT PC sample packets', () => {
  const itm0 = encodeSwoItmText(0, 'PID_OK\n');
  const itm2 = encodeSwoItmText(2, 'T2');
  // DWT PC sample packet: header 0x17 (source=1, size=3 -> 4B), PC = 0x08001234 LE
  const dwtPc = new Uint8Array([0x17, 0x34, 0x12, 0x00, 0x08]);
  const combined = new Uint8Array(itm0.length + itm2.length + dwtPc.length);
  combined.set(itm0, 0);
  combined.set(itm2, itm0.length);
  combined.set(dwtPc, itm0.length + itm2.length);

  const res = decodeSwoItmStream(combined);
  assert.equal(res.overflowCount, 0);
  assert.equal(res.pcSamples.length, 1);
  assert.equal(res.pcSamples[0], 0x08001234);

  const port0 = res.portMessages.find((m) => m.port === 0);
  const port2 = res.portMessages.find((m) => m.port === 2);
  assert.equal(port0?.text, 'PID_OK\n');
  assert.equal(port2?.text, 'T2');
});

test('Target Init Script runner executes write32, setbits32, clearbits32, read32, core, and swo', async () => {
  const mem = new Map<number, number>();
  let selectedCore = -1;
  let swoConfig: [number, number] | null = null;

  const results = await runTargetInitScript(
    `# comment line
write32 0xE0042004 0x00000001
setbits32 0xE0042004 0x00000026
clearbits32 0xE0042004 0x00000002
read32 0xE0042004
core 3
swo 168000000 2000000`,
    {
      read32: async (addr) => mem.get(addr >>> 0) ?? 0,
      write32: async (addr, val) => {
        mem.set(addr >>> 0, val >>> 0);
      },
      halt: async () => undefined,
      reset: async () => undefined,
      selectCore: async (idx) => {
        selectedCore = idx;
      },
      configureSwo: async (cpuHz, baudHz) => {
        swoConfig = [cpuHz, baudHz];
      },
    }
  );

  assert.equal(results.length, 6);
  assert.ok(results.every((r) => r.ok));
  assert.equal(mem.get(0xe0042004), 0x00000025);
  assert.equal(selectedCore, 3);
  assert.deepEqual(swoConfig, [168000000, 2000000]);
});

test('Offline Crash Dump (.probex-dump) serializes and restores registers, fault, and memory slices', () => {
  const elf = buildCortexM4DemoElf();
  const sim = new McuSimulator(elf);
  const snap = sim.getSnapshot();
  const data = new Uint8Array(65537);
  data[65536] = 42;
  snap.memoryRegions[0]!.data = data;
  const bundle = buildCrashDumpBundle({
    elfFileName: elf.fileName,
    architecture: elf.header.architecture,
    chipId: 'stm32f407vg',
    pc: snap.pc,
    cycle: snap.cycle,
    registers: snap.registers,
    stackFrames: snap.stackFrames,
    fault: snap.fault,
    rtos: snap.rtos,
    watchVariables: snap.watchVariables,
    memoryRegions: snap.memoryRegions,
    rttLogs: [],
    notes: 'Unit test snapshot',
  });
  const parsed = parseCrashDumpJson(JSON.stringify(bundle));
  assert.equal(parsed.bundle.elfFileName, elf.fileName);
  assert.equal(parsed.bundle.pc, snap.pc);
  assert.equal(parsed.memoryRegions.length, snap.memoryRegions.length);
  assert.deepEqual(parsed.memoryRegions[0]!.data, data);
  assert.equal(parsed.memoryRegions[0]!.baseAddr, snap.memoryRegions[0]!.baseAddr);
});

test('DWARF frame locals evaluator exposes ABI parameters and locals for built-in firmware', () => {
  const elf = buildCortexM4DemoElf();
  const sim = new McuSimulator(elf);
  const snap = sim.getSnapshot();
  const res = evaluateDemoLocals(elf, snap.pc, snap.registers, (a) => sim.readByte(a));
  assert.ok(res.locals.length >= 4);
  assert.ok(res.locals.some((l) => l.isParameter));
});

test('Pure-TS CMSIS-Pack ZIP directory reader parses and extracts Store (method=0) entries', async () => {
  // Build a minimal valid ZIP archive with 1 Store file ("Demo.pdsc")
  const nameBytes = new TextEncoder().encode('Demo.pdsc');
  const bodyBytes = new TextEncoder().encode('<package><name>DemoDFP</name></package>');
  const localHdr = new Uint8Array(30 + nameBytes.length + bodyBytes.length);
  const ldv = new DataView(localHdr.buffer);
  ldv.setUint32(0, 0x04034b50, true);
  ldv.setUint16(4, 20, true);
  ldv.setUint16(8, 0, true); // Store
  ldv.setUint32(18, bodyBytes.length, true);
  ldv.setUint32(22, bodyBytes.length, true);
  ldv.setUint16(26, nameBytes.length, true);
  localHdr.set(nameBytes, 30);
  localHdr.set(bodyBytes, 30 + nameBytes.length);

  const cdOffset = localHdr.length;
  const cdHdr = new Uint8Array(46 + nameBytes.length);
  const cdv = new DataView(cdHdr.buffer);
  cdv.setUint32(0, 0x02014b50, true);
  cdv.setUint16(4, 20, true);
  cdv.setUint16(6, 20, true);
  cdv.setUint16(10, 0, true); // Store
  cdv.setUint32(20, bodyBytes.length, true);
  cdv.setUint32(24, bodyBytes.length, true);
  cdv.setUint16(28, nameBytes.length, true);
  cdv.setUint32(42, 0, true); // local header offset
  cdHdr.set(nameBytes, 46);

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, 1, true);
  edv.setUint16(10, 1, true);
  edv.setUint32(12, cdHdr.length, true);
  edv.setUint32(16, cdOffset, true);

  const zip = new Uint8Array(localHdr.length + cdHdr.length + eocd.length);
  zip.set(localHdr, 0);
  zip.set(cdHdr, cdOffset);
  zip.set(eocd, cdOffset + cdHdr.length);

  const entries = listZipEntries(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.name, 'Demo.pdsc');
  await assert.rejects(extractZipEntry(zip, { ...entries[0]!, uncompressedSize: 1 }), /长度/);
  await assert.rejects(extractZipEntry(zip, { ...entries[0]!, compressedSize: zip.length }), /越界/);
  const extracted = await extractZipEntry(zip, entries[0]!);
  assert.equal(new TextDecoder().decode(extracted), '<package><name>DemoDFP</name></package>');
});

test('Built-in Flash driver resolver matches STM32F4, STM32H7, STM32G4, CH32V, and nRF52 families', () => {
  assert.equal(resolveBuiltinFlashDriver('stm32f407vg')?.id, 'stm32f4');
  assert.equal(resolveBuiltinFlashDriver('stm32h747xi')?.id, 'stm32h7');
  assert.equal(resolveBuiltinFlashDriver('stm32g474re')?.id, 'stm32g4');
  assert.equal(resolveBuiltinFlashDriver('ch32v307vct6'), null);
  assert.equal(resolveBuiltinFlashDriver('nrf52840')?.id, 'nrf52');
});

test('ELF footprint treemap and static stack-depth analyzer compute valid layouts and GCC .su metrics', () => {
  const elf = buildCortexM4DemoElf();
  const flashItems = buildElfFootprintItems(elf, 'FLASH');
  assert.ok(flashItems.length > 0);
  const rects = computeTreemapLayout(flashItems);
  assert.equal(rects.length, flashItems.length);
  assert.ok(rects.every((r) => r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0));

  const suEntries = parseGccStackUsageText(
    `src/pid.c:42:6:pid_compute\t64\tstatic\nsrc/main.c:10:5:main\t128\tdynamic,bounded\n`
  );
  assert.equal(suEntries.find((e) => e.functionName === 'pid_compute')?.selfBytes, 64);
  assert.equal(suEntries.find((e) => e.functionName === 'main')?.qualifier, 'dynamic');

  const stackEntries = analyzeStaticStackUsage(elf, suEntries);
  assert.ok(stackEntries.length > 0);
  assert.ok(stackEntries.every((e) => e.worstCaseBytes >= e.selfBytes));
});

test('SVD bitfield helpers extract, modify, and resolve enumeratedValue labels cleanly', () => {
  const initial = 0x0000_0000;
  const updated = setFieldValue(initial, '5:4', 2);
  assert.equal(updated, 0x0000_0020);
  assert.equal(extractFieldValue(updated, '5:4'), 2);
  const enums = [
    { name: 'INPUT', value: 0 },
    { name: 'OUTPUT', value: 1 },
    { name: 'AF', value: 2 },
    { name: 'ANALOG', value: 3 },
  ];
  assert.equal(formatFieldEnumLabel(2, enums), 'AF');
  assert.equal(formatFieldEnumLabel(7, enums), null);
});

test('End-to-End Virtual ProbeX V2.0 session handshake, attach, memory R/W, breakpoint, and Mass Erase', async () => {
  const elf = buildCortexM4DemoElf();
  const sim = new McuSimulator(elf);
  const transport = new ProbeXVirtualTransport(() => sim);
  const client = new VirtualSession(transport, {
    onWireLog: () => undefined,
    onSessionUpdate: () => undefined,
    onPeriodicBatch: () => undefined,
    onDisconnected: () => undefined,
    onMetricsDelta: () => undefined,
  });

  const session = await client.connectAndDiscover();
  assert.ok(session.firmware.profileName.length > 0);
  assert.ok(session.tunnels.length >= 3);

  const attached = await client.attachTransport(ProbeXDebugTransportKind.ArmSwd, 10_000_000);
  assert.equal(attached.arch, 'ARM_CORTEX_M');
  assert.ok(attached.idcodeOrDpidr !== 0);

  const haltRes = await client.halt();
  assert.ok(haltRes.pc === undefined || typeof haltRes.pc === 'number');

  const regs = await client.readCoreRegisters();
  assert.ok(typeof regs.PC === 'number');
  assert.ok(typeof regs.SP === 'number');

  // Round-trip SRAM read/write over ProbeX V2.0 Arm CoreSight tunnel
  const testPattern = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x12, 0x34, 0x56, 0x78]);
  await client.writeMemory(0x20000100, testPattern);
  const readBack = await client.readMemory(0x20000100, 8);
  assert.deepEqual(Array.from(readBack), Array.from(testPattern));

  // Unaligned raw ARM write uses aligned RMW so neighboring bytes survive.
  const beforeUnaligned = await client.readMemory(0x20000100, 4);
  await client.writeMemory(0x20000101, Uint8Array.of(0xaa, 0xbb));
  const afterUnaligned = await client.readMemory(0x20000100, 4);
  assert.equal(afterUnaligned[0], beforeUnaligned[0]);
  assert.equal(afterUnaligned[1], 0xaa);
  assert.equal(afterUnaligned[2], 0xbb);
  assert.equal(afterUnaligned[3], beforeUnaligned[3]);

  // PRIMASK is bit 0 of CFBP.
  await client.writeCoreRegister('PRIMASK', 1);
  assert.equal((await client.readCoreRegisters()).PRIMASK, 1);
  await client.writeCoreRegister('PRIMASK', 0);
  assert.equal((await client.readCoreRegisters()).PRIMASK, 0);

  // Only acquire free DWT slots and preserve the prior comparator configuration.
  const dwt = await client.readMemory(0xe0001020, 12);
  await assert.rejects(client.installWatchpoint(0x20000100, 4, 'write', 2), /unavailable/);
  await assert.rejects(client.installWatchpoint(0x20000100, 4, 'write', 1), /already in use/);
  await client.removeWatchpoint(1);
  assert.equal((await client.readMemory(0xe0001038, 4))[0], 5);
  await client.installWatchpoint(0x20000100, 4, 'write', 0);
  assert.equal((await client.readMemory(0xe0001028, 4))[0], 6);
  const owned = await client.readMemory(0xe0001020, 4);
  const foreign = Uint8Array.of(0, 3, 0, 0x20);
  await client.writeMemory(0xe0001020, foreign);
  await assert.rejects(client.removeWatchpoint(0), /ownership/);
  await client.writeMemory(0xe0001028, new Uint8Array(4));
  await assert.rejects(client.removeWatchpoint(0), /ownership/);
  assert.deepEqual(await client.readMemory(0xe0001020, 4), foreign);
  await client.writeMemory(0xe0001020, owned);
  await client.removeWatchpoint(0);
  assert.deepEqual(await client.readMemory(0xe0001020, 12), dwt);

  // Hardware breakpoint install/remove + native Mass Erase sequence
  await client.installBreakpoint(elf.header.entryPoint >>> 0, 1);
  await client.removeBreakpoint(1);

  const eraseRes = await massEraseTargetChip(client, 'stm32f407vg', () => undefined);
  assert.ok(eraseRes.driverName.includes('STM32F4'));

  await client.close();
});

test('CMSIS .FLM variable sector resolution & E2E RAM Target-Algorithm execution', async () => {
  const flm: ParsedFlmAlgorithm = {
    fileName: 'STM32F4xx_1024.FLM',
    deviceName: 'STM32F4xx 1MB Flash',
    devAdr: 0x08000000,
    szDev: 0x00100000,
    szPage: 256,
    valEmpty: 0xff,
    sectors: [
      { addrOffset: 0x000000, size: 0x4000 }, // 4x 16KB
      { addrOffset: 0x010000, size: 0x10000 }, // 1x 64KB
      { addrOffset: 0x020000, size: 0x20000 }, // 7x 128KB
    ],
    codeBlob: new Uint8Array(64).fill(0x00),
    loadRamAddr: 0x20000000,
    initAddr: 0x0000,
    unInitAddr: 0x0010,
    eraseSectorAddr: 0x0020,
    eraseChipAddr: null,
    programPageAddr: 0x0030,
    verifyAddr: null,
  };

  // Variable sector boundary resolution: 0x08003F00..0x08010200 crosses 0x08000000, 0x08004000, 0x08008000, 0x0800C000, 0x08010000
  const touched = resolveTouchedFlmSectors(flm, [
    { address: 0x08003f00, data: new Uint8Array(0xc300), name: '.text' },
  ]);
  assert.deepEqual(touched, [0x08000000, 0x08004000, 0x08008000, 0x0800c000, 0x08010000]);

  const large = { ...flm, devAdr: 0xf0000000, szDev: 0x10000000, sectors: [{ addrOffset: 0, size: 4096 }] };
  const last = { address: 0xffffffff, data: new Uint8Array(1), name: '.text' };
  assert.deepEqual(resolveTouchedFlmSectors(large, [last]), [0xfffff000]);
  assert.throws(() => resolveTouchedFlmSectors(large, [{ ...last, data: new Uint8Array(2) }]), /outside/);
  const ws = buildFlmRamWorkspace(flm);
  assert.equal(ws.trampolineAddr, 0x20000000);
  assert.ok(ws.codeBaseAddr > ws.trampolineAddr);
  assert.ok(ws.pageBufAddr >= ws.staticBaseAddr);
  assert.ok(ws.stackTopAddr > ws.pageBufAddr + flm.szPage);

  // Full E2E FLM execution over ProbeXVirtualTransport with BKPT #0 SRAM trampoline
  const elf = buildCortexM4DemoElf();
  const sim = new McuSimulator(elf);
  const transport = new ProbeXVirtualTransport(() => sim);
  const client = new VirtualSession(transport, {
    onWireLog: () => undefined,
    onSessionUpdate: () => undefined,
    onPeriodicBatch: () => undefined,
    onDisconnected: () => undefined,
    onMetricsDelta: () => undefined,
  });
  await client.connectAndDiscover();
  await client.attachTransport(ProbeXDebugTransportKind.ArmSwd, 10_000_000);

  const payload = new Uint8Array(256);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 7 + 0x13) & 0xff;
  const stages: string[] = [];

  const summary = await programAndVerifyTarget(
    client,
    [{ address: 0x08001000, data: payload, name: '.text' }],
    {
      verify: true,
      resetAfter: false,
      flm,
      forceFlmExecution: true,
      onProgress: (p) => stages.push(p.stage),
    }
  );

  assert.equal(summary.verified, true);
  assert.equal(summary.totalBytes, 256);
  assert.ok(stages.includes('load-flm'));
  assert.ok(stages.includes('erase'));
  assert.ok(stages.includes('program'));
  assert.ok(stages.includes('verify'));
  assert.ok(stages.includes('done'));

  await client.close();
});

test('DWARF .debug_frame CFI parser unwinds -O2 frameless ARM Cortex-M call stack', () => {
  const elf = buildCortexM4DemoElf();
  const baseSec = elf.sections[0]!;
  // Synthesize a minimal binary DWARF v3 .debug_frame containing:
  //   CIE @ 0: code_align=2, data_align=-4, ra_reg=14 (LR), initial: DW_CFA_def_cfa(r13, 0)
  //   FDE @ 20: pc=0x08000400..0x08000440: DW_CFA_def_cfa_offset(16), DW_CFA_offset(r14, -4)
  //   FDE @ 40: pc=0x08000300..0x08000340: DW_CFA_def_cfa_offset(8),  DW_CFA_offset(r14, -4)
  const buf = new Uint8Array(64);
  const dv = new DataView(buf.buffer);
  let p = 0;

  // CIE (total 20 bytes: 4B len=16 + 16B body)
  dv.setUint32(p, 16, true); p += 4;
  dv.setUint32(p, 0xffffffff, true); p += 4; // CIE_id
  buf[p++] = 3; // version
  buf[p++] = 0; // augmentation ""
  buf[p++] = 2; // code_alignment_factor = 2
  buf[p++] = 0x7c; // data_alignment_factor = -4 (SLEB128)
  buf[p++] = 14; // return_address_register = LR (14)
  buf[p++] = 0x0c; buf[p++] = 13; buf[p++] = 0; // DW_CFA_def_cfa r13, 0
  buf[p++] = 0x00; buf[p++] = 0x00; buf[p++] = 0x00; buf[p++] = 0x00; // pad to 20

  // FDE #1: leaf_o2 @ 0x08000400, len=0x40 (20 bytes: 4B len=16 + 16B body)
  dv.setUint32(p, 16, true); p += 4;
  dv.setUint32(p, 0, true); p += 4; // CIE_pointer = 0
  dv.setUint32(p, 0x08000400, true); p += 4; // initial_location
  dv.setUint32(p, 0x40, true); p += 4; // address_range
  buf[p++] = 0x0e; buf[p++] = 16; // DW_CFA_def_cfa_offset 16
  buf[p++] = 0x80 | 14; buf[p++] = 1; // DW_CFA_offset r14 at CFA + 1*(-4) = CFA-4

  // FDE #2: caller_o2 @ 0x08000300, len=0x40 (20 bytes: 4B len=16 + 16B body)
  dv.setUint32(p, 16, true); p += 4;
  dv.setUint32(p, 0, true); p += 4; // CIE_pointer = 0
  dv.setUint32(p, 0x08000300, true); p += 4;
  dv.setUint32(p, 0x40, true); p += 4;
  buf[p++] = 0x0e; buf[p++] = 8; // DW_CFA_def_cfa_offset 8
  buf[p++] = 0x80 | 14; buf[p] = 1; // DW_CFA_offset r14 at CFA-4

  const syntheticElf = {
    ...elf,
    sections: [
      ...elf.sections,
      {
        ...baseSec,
        index: elf.sections.length,
        name: '.text.o2',
        type: 1,
        flags: 0x6, // SHF_ALLOC | SHF_EXECINSTR
        addr: 0x08000100,
        offset: 0,
        size: 0x500,
        data: new Uint8Array(0),
      },
      {
        ...baseSec,
        index: elf.sections.length + 1,
        name: '.debug_frame',
        type: 1,
        flags: 0,
        addr: 0,
        offset: 0,
        size: buf.byteLength,
        data: buf,
      },
    ],
    symbols: [
      ...elf.symbols,
      { index: elf.symbols.length, sectionIndex: 1, name: 'root_entry', value: 0x08000201, size: 0x40, type: 'FUNC' as const, bind: 'GLOBAL' as const, sectionName: '.text' },
      { index: elf.symbols.length + 1, sectionIndex: 1, name: 'caller_o2', value: 0x08000301, size: 0x40, type: 'FUNC' as const, bind: 'GLOBAL' as const, sectionName: '.text' },
      { index: elf.symbols.length + 2, sectionIndex: 1, name: 'leaf_o2', value: 0x08000401, size: 0x40, type: 'FUNC' as const, bind: 'GLOBAL' as const, sectionName: '.text' },
    ],
  };

  const cfiTable = parseDwarfCfiSections(syntheticElf);
  assert.equal(cfiTable.source, 'debug_frame');
  assert.equal(cfiTable.fdes.length, 2);

  const row = evaluateCfiAtPc(cfiTable, 0x08000412, 'ARM_CORTEX_M');
  assert.ok(row);
  assert.equal(row.cfaReg, 13);
  assert.equal(row.cfaOffset, 16);

  // Stack at SP = 0x20001000:
  //   Frame 0 (leaf_o2): CFA = 0x20001010, saved LR at CFA-4 = 0x2000100C -> 0x08000315 (Thumb caller_o2)
  //   Frame 1 (caller_o2): CFA = 0x20001018, saved LR at CFA-4 = 0x20001014 -> 0x08000211 (Thumb root_entry)
  const stackBytes = new Uint8Array(64);
  const sdv = new DataView(stackBytes.buffer);
  sdv.setUint32(0x0c, 0x08000315, true);
  sdv.setUint32(0x14, 0x08000211, true);

  const frames = unwindHardwareCallStack(
    syntheticElf,
    { PC: 0x08000412, SP: 0x20001000, LR: 0x00000000, R0: 0x42 },
    0x20001000,
    stackBytes
  );

  assert.equal(frames.length, 3);
  assert.equal(frames[0]!.functionName, 'leaf_o2');
  assert.equal(frames[1]!.functionName, 'caller_o2');
  assert.ok(frames[1]!.argsSummary?.includes('CFI CFA=0x20001010'));
  assert.equal(frames[2]!.functionName, 'root_entry');
  assert.ok(frames[2]!.argsSummary?.includes('CFI CFA=0x20001018'));
});

test('.ARM.exidx compact unwind entry parser decodes prel31 & compact opcodes', () => {
  const elf = buildCortexM4DemoElf();
  const baseSec = elf.sections[0]!;
  // Section at 0x08001000:
  //   Entry 0 at offset 0: prel31 = -0x200 -> funcStart = 0x08000E00; compact 0x80A803B0 (pop {r4,lr}, vsp+=16, finish)
  //   Entry 1 at offset 8: prel31 = -0x100 -> funcStart = 0x08000F08; 0x00000001 (EXIDX_CANTUNWIND)
  const exidx = new Uint8Array(16);
  const dv = new DataView(exidx.buffer);
  dv.setUint32(0, (-0x200) & 0x7fffffff, true);
  dv.setUint32(4, 0x80a803b0, true);
  dv.setUint32(8, (-0x100) & 0x7fffffff, true);
  dv.setUint32(12, 0x00000001, true);

  const syntheticElf = {
    ...elf,
    sections: [
      ...elf.sections,
      {
        ...baseSec,
        index: elf.sections.length,
        name: '.ARM.exidx',
        type: 0x70000001,
        flags: 2,
        addr: 0x08001000,
        offset: 0,
        size: exidx.byteLength,
        data: exidx,
      },
    ],
  };

  const entries = parseArmExidxEntries(syntheticElf);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.funcStart, 0x08000e00);
  assert.equal(entries[0]!.cantUnwind, false);
  assert.deepEqual(entries[0]!.compactOpcodes, [0xa8, 0x03, 0xb0]);
  assert.equal(entries[1]!.cantUnwind, true);
});

test('Conditional breakpoint, hit-count gate, and non-stop Logpoint engine', () => {
  assert.equal(evaluateHitCondition('>= 3', 2), false);
  assert.equal(evaluateHitCondition('>= 3', 3), true);
  assert.equal(evaluateHitCondition('== 5', 4), false);
  assert.equal(evaluateHitCondition('== 5', 5), true);
  assert.equal(evaluateHitCondition('% 4 == 0', 3), false);
  assert.equal(evaluateHitCondition('% 4 == 0', 4), true);
  assert.equal(evaluateHitCondition('10', 9), false);
  assert.equal(evaluateHitCondition('10', 10), true);

  const elf = buildCortexM4DemoElf();
  const sim = new McuSimulator(elf);
  sim.editRegister('R0', 42);
  const snap = sim.getSnapshot();
  const ctx = {
    elf,
    registers: snap.registers,
    memoryRegions: snap.memoryRegions,
    readByte: (a: number) => sim.readByte(a),
  };

  // Condition false -> skips halt while incrementing hitCount
  const bpCond = {
    id: 'bp-1',
    address: elf.header.entryPoint,
    enabled: true,
    hitCount: 0,
    condition: 'R0 > 100',
    type: 'HW' as const,
  };
  const d1 = evaluateBreakpointHit(bpCond, ctx);
  assert.equal(d1.shouldHalt, false);
  assert.equal(d1.nextHitCount, 1);
  assert.equal(d1.skippedReason, 'condition');

  // Condition true + hitCondition ">= 2": 1st hit skips, 2nd hit halts
  const bpHit = {
    ...bpCond,
    condition: 'R0 == 42',
    hitCondition: '>= 2',
  };
  const d2 = evaluateBreakpointHit(bpHit, ctx);
  assert.equal(d2.shouldHalt, false);
  assert.equal(d2.nextHitCount, 1);
  assert.equal(d2.skippedReason, 'hit-count');

  const d3 = evaluateBreakpointHit({ ...bpHit, hitCount: 1 }, ctx);
  assert.equal(d3.shouldHalt, true);
  assert.equal(d3.nextHitCount, 2);

  // Non-stop Logpoint: never halts, expands {hit} and {R0}
  const bpLog = {
    ...bpCond,
    symbolName: 'pid_update',
    condition: undefined,
    logMessage: 'pass=#{hit} r0={R0}',
  };
  const d4 = evaluateBreakpointHit(bpLog, ctx);
  assert.equal(d4.shouldHalt, false);
  assert.equal(d4.skippedReason, 'logpoint');
  assert.ok(d4.logLine?.includes('pass=#1'));
  assert.ok(d4.logLine?.includes('42'));
});

test('.probex-proj workspace parser and ELF reload symbol relocation', () => {
  const elfV1 = buildCortexM4DemoElf();
  const pidSym = elfV1.symbols.find((s) => s.type === 'FUNC' && s.size >= 8);
  const dataSym = elfV1.symbols.find((s) => s.type === 'OBJECT' && s.value > 0);
  assert.ok(pidSym && dataSym);

  const origBpAddr = ((pidSym.value & ~1) + 4) >>> 0;
  const anchor = resolveBreakpointSymbolAnchor(origBpAddr, elfV1);
  assert.equal(anchor.symbolName, pidSym.name);
  assert.equal(anchor.symbolOffset, 4);

  // Simulate recompiled ELF where all symbols shifted forward by +0x100 bytes
  const elfV2 = {
    ...elfV1,
    symbols: elfV1.symbols.map((s) => ({
      ...s,
      value: s.value > 0 ? (s.value + 0x100) >>> 0 : 0,
    })),
  };

  const bpReloc = relocateBreakpointsOnElf(
    [
      {
        id: 'bp-reloc',
        address: origBpAddr,
        enabled: true,
        hitCount: 7,
        symbolName: anchor.symbolName,
        symbolOffset: anchor.symbolOffset,
        condition: 'R0 > 0',
        hitCondition: '>= 2',
        type: 'HW',
      },
    ],
    elfV2
  );
  assert.equal(bpReloc.relocatedCount, 1);
  assert.equal(bpReloc.breakpoints[0]!.address, (origBpAddr + 0x100) >>> 0);
  assert.equal(bpReloc.breakpoints[0]!.hitCount, 0);
  assert.equal(bpReloc.breakpoints[0]!.hitCondition, '>= 2');

  const wvReloc = relocateWatchVariablesOnElf(
    [{ name: dataSym.name, address: dataSym.value >>> 0, type: 'f32', plotEnabled: true }],
    elfV2
  );
  assert.equal(wvReloc.relocatedCount, 1);
  assert.equal(wvReloc.watchVariables[0]!.address, ((dataSym.value >>> 0) + 0x100) >>> 0);

  const wpReloc = relocateWatchpointsOnElf(
    [
      {
        id: 'wp-1',
        address: dataSym.value >>> 0,
        size: 4,
        access: 'write',
        enabled: true,
        label: dataSym.name,
        slot: 0,
      },
    ],
    elfV2
  );
  assert.equal(wpReloc.relocatedCount, 1);
  assert.equal(wpReloc.watchpoints[0]!.address, ((dataSym.value >>> 0) + 0x100) >>> 0);

  const parsedProj = parseProjectWorkspaceJson(
    JSON.stringify({
      version: 2,
      format: 'probex-project',
      elfFileName: 'motor_v2.elf',
      architecture: 'ARM_CORTEX_M',
      rttCtrlAddr: 0x20000800,
      breakpoints: [{ address: origBpAddr, enabled: true, symbolName: pidSym.name, hitCondition: '% 5 == 0' }],
      watchpoints: [],
      watchVariables: [],
      probexWsUrl: 'ws://127.0.0.1:3333',
    })
  );
  assert.equal(parsedProj.version, 2);
  assert.equal(parsedProj.breakpoints[0]!.hitCondition, '% 5 == 0');
});




test('SVD access guards respect width, alignment, access and read side effects', () => {
  const reg = { name: 'CFG', address: 0x1000, offset: 0, access: 'RW' as const,
    description: '', value: 0, prevValue: 0 };
  assert.ok(canReadSvdRegister(reg) && canWriteSvdRegister(reg));
  assert.equal(canReadSvdRegister({ ...reg, access: 'WO' }), false);
  assert.equal(canReadSvdRegister({ ...reg, readAction: true }), false);
  assert.equal(canWriteSvdRegister({ ...reg, access: 'RO' }), false);
  for (const unsupported of [{ sizeBits: 16 }, { sizeBits: 64 }, { address: 0x1001 }, { reserved: true }]) {
    assert.equal(canReadSvdRegister({ ...reg, ...unsupported }), false);
    assert.equal(canWriteSvdRegister({ ...reg, ...unsupported }), false);
  }
});

test('Andes RV32 encodings match GNU disassembly and stay vendor scoped', () => {
  // HPM5100EVK hello_world and RT-Thread, objdump -d -M no-aliases
  const cases: [number, string, string][] = [
    [0x0400928b, 'nds.addigp', 't0, 32832'],
    [0xeb1f970b, 'nds.addigp', 'a4, -336'],
    // Andes GNU as and objdump. Bit 14 carries offset bit 0 for opcode 0x0b.
    [0x8000150b, 'nds.addigp', 'a0, -131072'],
    [0x8000550b, 'nds.addigp', 'a0, -131071'],
    [0xffffd50b, 'nds.addigp', 'a0, -1'],
    [0x0000150b, 'nds.addigp', 'a0, 0'],
    [0x0000550b, 'nds.addigp', 'a0, 1'],
    [0x7fffd50b, 'nds.addigp', 'a0, 131071'],
    [0x0000450b, 'nds.lbgp', 'a0, 1'],
    [0x0000650b, 'nds.lbugp', 'a0, 1'],
    [0x00a0700b, 'nds.sbgp', 'a0, 1'],
    [0x2b53278b, 'nds.lbugp', 'a5, 72372'],
    [0x2ae33a8b, 'nds.sbgp', 'a4, 72372'],
    [0x2c0304ab, 'nds.shgp', 'zero, 72392'],
    [0x2c9317ab, 'nds.lhgp', 'a5, 72392'],
    [0x010027ab, 'nds.lwgp', 'a5, 16'],
    [0x00e0482b, 'nds.swgp', 'a4, 16'],
    [0x3c0826db, 'nds.bfoz', 'a3, a6, 15, 0'],
    [0x0c9704db, 'nds.lea.w', 's1, a4, s1'],
  ];
  for (const [word, name, operands] of cases) {
    const data = new Uint8Array(4);
    new DataView(data.buffer).setUint32(0, word, true);
    const [inst] = disassembleCodeSection(data, 0, 'RISCV_RV32', true, [], 1, true);
    assert.ok(inst);
    assert.equal(inst.mnemonic, name);
    assert.equal(inst.operands, operands);
    assert.equal(disassembleCodeSection(data, 0, 'RISCV_RV32', true, [])[0]!.mnemonic, '.word');
  }
});

test('Andes backward branches resolve function names instead of ISA mapping symbols', () => {
  const symbol = { index: 1, bind: 'LOCAL' as const, value: 0xa88, sectionName: '.text', sectionIndex: 3, size: 0 };
  const [branch] = disassembleCodeSection(Uint8Array.of(0x5b, 0xda, 0x47, 0xae), 0xb94, 'RISCV_RV32', true, [
    { ...symbol, type: 'NOTYPE', name: '$xrv32i2p1_m2p0' },
    { ...symbol, type: 'FUNC', name: 'target' },
  ], 1, true);
  assert.ok(branch);
  assert.equal(branch.branchTarget, 0xa88);
  assert.equal(branch.mnemonic, 'nds.beqc');
  assert.equal(branch.operands, 'a5, 4, 0x00000a88 <target>');
});

test('source rows preserve first matches, high XIP addresses and remapping', () => {
  const line = { file: 'foo.c', text: 'return;', line: 1, addresses: [0x80000004, 0x80000006] };
  const file = { name: 'foo.c', language: 'c' as const, lines: [line, { ...line, line: 2 }] };
  assert.equal(sourceRow(file, 0x80000004 | 0), 0);
  assert.equal(sourceRow(file, 0x80000006), 0);
  assert.equal(sourceRow(file, 0), -1);
  file.lines = [{ ...line, addresses: [0] }];
  assert.equal(sourceRow(file, 0x80000004), -1);
  assert.equal(sourceRow(file, 0), 0);
});

test('rebuild resolves an invalid instruction offset by source or disables the breakpoint', () => {
  const elf = buildCortexM4DemoElf();
  const base = 0x08004000;
  const bp = {
    id: 'old', type: 'HW' as const, address: base + 2, enabled: true, hitCount: 1,
    symbolName: 'fn', symbolOffset: 2, sourceLocation: 'dir/a.c:9',
  };
  const result = relocateBreakpointsOnElf([bp, { ...bp, id: 'missing', sourceLocation: 'dir/a.c:10' }], {
    ...elf,
    symbols: [{ ...elf.symbols[0]!, name: 'fn', value: base + 1, size: 8, type: 'FUNC' }],
    instructions: [
      { ...elf.instructions[0]!, address: base, sourceFile: 'dir/a.c', sourceLine: 8 },
      { ...elf.instructions[0]!, address: base + 4, sourceFile: 'dir/a.c', sourceLine: 9 },
    ],
  }, true);
  assert.equal(result.breakpoints[0]!.address, base + 4);
  assert.equal(result.breakpoints[1]!.enabled, false);
  assert.equal(result.unresolvedCount, 1);
});

test('breakpoint relocation stays within a nearby block and preserves all mapped PCs', () => {
  const lines = ['int i;', '', '// initialize', 'init();', '', '}', 'next();'].map((text, i) => ({
    text, line: i + 1, file: 'foo.c', addresses: i === 3 ? [100, 104] : i === 6 ? [108] : [],
  }));
  const file = { name: 'foo.c', language: 'c' as const, lines };
  assert.equal(breakpointLine(file, lines[0]!), lines[3]);
  assert.equal(breakpointLine(file, lines[3]!), lines[3]);
  assert.equal(breakpointLine(file, lines[4]!), undefined);
  lines[1]!.text = '#endif';
  assert.equal(breakpointLine(file, lines[0]!), undefined);
});

test('logical source breakpoint follows a moved statement despite a still valid old offset', async () => {
  const { makeSourceAnchor, matchesPoint } = await import('../src/engine/sourceBreakpoints');
  const example = buildCortexM4DemoElf();
  const path = '/proj/src/a.c';
  const source = (...text: string[]) => ({ path, name: 'a.c', language: 'c' as const,
    lines: text.map((t, i) => ({ line: i + 1, file: path, text: t, addresses: [] as number[] })) });
  const base = 0x80001000;
  const bp = { id:'line', type:'HW' as const, address:base, enabled:true, hitCount:5, condition:'x1 == 1',
    symbolName:'foo', symbolOffset:0, sourceAnchor:makeSourceAnchor(source('foo()', 'target();', '}'), path, 2) };
  const elf = { ...example, sourceFiles: [],
    symbols: [{ ...example.symbols[0]!, name:'foo', value:base, size:16, type:'FUNC' as const }],
    instructions: [0,2,4,6].map(n => ({...example.instructions[0]!, address:base+n})),
    dwarfAddressLines: [0,2,4,6].map(n => [base+n,path,n ? 3 : 2] as [number,string,number]),
    dwarfStatements: [base,base+2,base+6] };
  const relocate = (...lines: string[]) => relocateBreakpointsOnElf([bp], elf, true,
    new Map([[path,source(...lines)]])).breakpoints[0]!;
  const moved = relocate('foo()', 'prepare();', ' target();', '}');
  assert.equal(moved.address, base+2);
  assert.deepEqual(moved.extraAddresses, [base+6]);
  assert.equal(matchesPoint(moved, base+6), true);
  assert.equal(matchesPoint(moved, base+4), false);
  assert.equal(moved.condition, bp.condition);
  assert.equal(moved.hitCount, 0);
  for (const lost of [relocate('foo()', 'other();', '}'), relocate('target();','target();'),
    relocateBreakpointsOnElf([bp], elf, true).breakpoints[0]!]) {
    assert.equal(lost.unresolved, true);
    assert.equal(lost.enabled, false);
    assert.equal(matchesPoint(lost, base), false);
  }
});

test('RV32 line table, CFI and direct locations match the desktop contract', () => {
  const fixtures = new URL('../src-tauri/tests/fixtures/', import.meta.url);
  const sample = JSON.parse(readFileSync(new URL('rv32-debug.json', fixtures), 'utf8'));
  const bytes = readFileSync(new URL('freertos6750/Os-dwarf4.elf', fixtures));
  const elf = parseElfBinary(new Uint8Array(bytes), 'Os-dwarf4.elf');
  const row = elf.dwarfAddressLines?.find(([pc]) => pc === sample.pc);
  assert.equal(row?.[1].split('/').pop(), sample.file);
  assert.equal(row?.[2], sample.line);
  const frame = unwindFrameWithCfi(parseDwarfCfiSections(elf), 'RISCV_RV32', sample.pc,
    { 2: sample.sp, 8: sample.fp }, (address) => {
      if (address === sample.sp + 8) return sample.savedFp;
      assert.equal(address, sample.sp + 12);
      return sample.ra;
    });
  assert.equal(frame?.callerPc, sample.ra);
  assert.equal(frame?.callerSp, sample.callerSp);
  assert.equal(frame?.callerRegs[8], sample.savedFp);
  for (const [code, expected] of sample.locations) {
    assert.deepEqual(decodeLocationExpr(Uint8Array.from(code), true, 4), expected);
  }
});
