// SPDX-License-Identifier: BSD-3-Clause
import { FlashRun, flashPointRange, instructionPatch, validateFlashJournal } from '../src/engine/flashBreakpoints';
import { TriggerBankFull } from '../src/engine/session/riscvDebug';
import type { Breakpoint } from '../src/types/debugger';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildRiscvRv32gcbDemoElf } from './fixtures/demoFirmwareBuilder';
import { ProbeXVirtualTransport, VirtualSession } from './fixtures/virtualProbe';
import { McuSimulator } from './fixtures/simulator';
import { ProbeXSessionClient, ProbeXTauriUsbTransport, ProbeXWebUsbTransport } from '../src/engine/probexClient';
import {
  buildTaskWalk, parseTaskWalk, parseRvExact, parseRvWait, parseRvStopSnapshot, buildRvReadv, parseRiscvInterfaceInfoResponse,
  buildRiscvNativePayload, buildRiscvWriteMemoryPayload, decodeProbeXFrame, encodeProbeXFrame,
  ProbeXControlOp, ProbeXFlags, ProbeXStatus,
  parseFirmwareInfoResponse, buildArmRttPayload, parseRiscvCsrBatchResponse, parseRiscvReadRegBatchResponse, ProbeXDebugTransportKind,
  ProbeXRiscvOp, ProbeXTunnel, rv32TriggerArgs, rv32RemovalArgs, rv32StepPastArgs, parseRv32StepPast,
} from '../src/engine/probexProtocol';
import { extractElfFlashSegments, programAndVerifyTarget, massEraseTargetChip } from '../src/engine/flashProgrammer';
import { checkBytes, hpmImageKind, hpmSectors, normalizeXpiFlashOptions, overlaySector, programHpmXpi, SECTOR_SIZE, verifiedHpmLoader, XPI_BASE, XPI_SIZE, XpiExecutionUnknown } from '../src/engine/hpmXpiLoader';

import { xpiFixture } from './fixtures/xpiProbe';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex.replaceAll(' ', ''), 'hex'));
const callbacks = { onWireLog() {}, onSessionUpdate() {}, onMetricsDelta() {}, onDisconnected() {}, onPeriodicBatch() {} };

test('RV32 batch includes count, per-item status and width, and rejects incomplete data', () => {
  const good = bytes('0200 0004 00000000 0004 ec5a0080');
  assert.deepEqual(parseRiscvReadRegBatchResponse(good, 2), [0, 0x80005aec]);
  assert.throws(() => parseRiscvReadRegBatchResponse(good, 1));
  assert.throws(() => parseRiscvReadRegBatchResponse(good.slice(0, -1), 2));
  good[9] = 8;
  assert.throws(() => parseRiscvReadRegBatchResponse(good, 2), /width/);
  good[9] = 4;
  good[8] = 8;
  assert.throws(() => parseRiscvReadRegBatchResponse(good, 2), /IO_FAULT/);
  assert.throws(() => parseRiscvCsrBatchResponse(bytes('040108 0000000000000000')), /IO_FAULT/);
  assert.throws(() => parseRiscvCsrBatchResponse(bytes('040100 00000000')));
});

test('RV32 trigger removal uses slot and both fingerprints, with an independent increasing operation ID', () => {
  const install = buildRiscvNativePayload(1, 1, 0, rv32TriggerArgs(0x2c44));
  assert.deepEqual(install, bytes('01 01000000 00000000 04010001 00000000 0000 442c0000'));
  const points = bytes('00008021 00000000 00000000 44100028 442c0000 00000000');
  const receipt = new Uint8Array([...bytes('00005101 03000000 a2034300'), ...points]);
  const remove = buildRiscvNativePayload(2, 2, 0, rv32RemovalArgs(receipt));
  assert.deepEqual(remove, new Uint8Array([...bytes('02 02000000 00000000 0301'), ...points]));
  assert.throws(() => rv32TriggerArgs(3));
  assert.deepEqual(rv32TriggerArgs(0x20882c, 2, 4), bytes('02010001 00000000 0100 2d882000'));
  assert.throws(() => rv32TriggerArgs(0x20882d, 2, 4), /aligned/);
  assert.deepEqual(rv32StepPastArgs(0x2c44, rv32RemovalArgs(receipt)), bytes('03 442c0000 44100028 442c0000 00000000'));
  const step = bytes('00005102 03010000 a2034300 462c0000 03010040');
  assert.equal(parseRv32StepPast(step, 3), 0x2c46);
  assert.throws(() => parseRv32StepPast(step, 4));
  for (const i of [0, 1, 2, 3, 5, 17]) {
    const stale = step.slice();
    stale[i]! ^= 1;
    assert.throws(() => parseRv32StepPast(stale, 3));
  }
  assert.throws(() => rv32RemovalArgs(receipt.slice(0, -1)));
});

test('RV32 session exercises real register encoding, zero PC, exact byte writes, chunking and cleanup', async () => {
  const sim = new McuSimulator(buildRiscvRv32gcbDemoElf());
  const transport = new ProbeXVirtualTransport(() => sim);
  const frames: NonNullable<ReturnType<typeof decodeProbeXFrame>>[] = [];
  const send = transport.sendFrame.bind(transport);
  transport.sendFrame = async data => {
    const frame = decodeProbeXFrame(data)!;
    if (frame.tunnelId === ProbeXTunnel.RiscvDebug) frames.push(frame);
    return send(data);
  };
  const client = new VirtualSession(transport, callbacks);
  await client.connectAndDiscover();
  await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 10_000_000);
  assert.deepEqual(frames.map(f => f.opcode), [1, 5, 6]);
  await client.writeCoreRegister('pc', 0);
  await client.writeCoreRegister('x5', 0xabcdefff);
  assert.deepEqual(frames.at(-1)?.payload, bytes('04 0510 ffefcdab'));
  assert.equal(frames.at(-1)?.opcode, 0x11);
  const regs = await client.readCoreRegisters();
  assert.equal(regs.pc, 0);
  assert.equal(regs.x5, 0xabcdefff);
  assert.equal(Object.keys(regs).length, 33);
  const base = sim.getSnapshot().memoryRegions.find(region => region.writable)!.baseAddr;
  await client.writeMemory(base, Uint8Array.of(1, 2, 3, 4));
  await client.writeMemory(base + 1, Uint8Array.of(9, 8));
  assert.deepEqual([...await client.readMemory(base, 4)], [1, 9, 8, 4]);
  assert.throws(() => buildRiscvWriteMemoryPayload(0, Uint8Array.of(1), 4));
  await assert.rejects(client.readMemory(0xffffffff, 2), /range/);
  await client.writeMemory(base, new Uint8Array(8171));
  assert.deepEqual(frames.slice(-2).map(f => f.payload.length), [8180, 15]);
  assert.equal((await client.readMemory(base, 8171)).length, 8171);
  await client.installBreakpoint(0x2c44, 99);
  await client.installWatchpoint(0x20882c, 4, 'write', 99);
  await client.removeWatchpoint(99);
  assert(client.hasRvTriggers());
  await client.close();
  const triggers = frames.filter(f => f.opcode === ProbeXRiscvOp.RV32_NATIVE);
  assert.deepEqual(triggers.map(f => [f.payload[0], f.payload[1], f.payload.length]),
    [[1, 1, 23], [1, 2, 23], [2, 3, 35], [2, 4, 35]]);
  assert(!client.hasRvTriggers());
  assert.equal(transport.isOpen(), false);
});

test('only four-wire JTAG retries discovery once after IO_FAULT, releasing a failed attach', async () => {
  const { RiscvJtag, RiscvCjtag } = ProbeXDebugTransportKind;
  for (const [kind, faults] of [[RiscvJtag, 1], [RiscvJtag, 2], [RiscvCjtag, 1]] as const) {
    const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
    const open = transport.open.bind(transport);
    const send = transport.sendFrame.bind(transport);
    let reply: (raw: Uint8Array) => void;
    let syncs = 0, queries = 0, releases = 0;
    transport.open = async rx => { reply = rx; await open(rx); };
    transport.sendFrame = async raw => {
      const frame = decodeProbeXFrame(raw)!;
      if (frame.tunnelId === ProbeXTunnel.RawJtag) {
        syncs++;
        assert.deepEqual(frame.payload, bytes('001800 aaaaaaaaaa2a'));
        return reply(encodeProbeXFrame({ ...frame, flags: ProbeXFlags.RESP, payload: bytes('1800000000') }));
      }
      if (frame.tunnelId === ProbeXTunnel.RiscvDebug && frame.opcode === ProbeXRiscvOp.GET_INTERFACE_INFO && ++queries <= faults) {
        return reply(encodeProbeXFrame({ ...frame, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.IO_FAULT }));
      }
      if (frame.tunnelId === ProbeXTunnel.Control && frame.opcode === ProbeXControlOp.RELEASE) releases++;
      return send(raw);
    };
    const client = new VirtualSession(transport, callbacks);
    await client.connectAndDiscover();
    const attach = client.attachTransport(kind, 10_000_000);
    if (kind === RiscvJtag && faults === 1) await attach;
    else {
      await assert.rejects(attach, /IO_FAULT/);
      assert.equal(client.getSession()?.activeTransport, null);
      assert.equal(releases, 1);
    }
    assert.equal(syncs, Number(kind === RiscvJtag));
    assert.equal(queries, syncs + 1);
    await client.close();
  }
});

test('failed 30 MHz JTAG attach (VERSION_MISMATCH) releases cleanly and recovers at 20 MHz', async () => {
  const { RiscvJtag } = ProbeXDebugTransportKind;
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const open = transport.open.bind(transport);
  const send = transport.sendFrame.bind(transport);
  let reply: (raw: Uint8Array) => void;
  let configuredHz = 0;
  let first20MhzFault = true;
  let syncs = 0;
  transport.open = async rx => { reply = rx; await open(rx); };
  transport.sendFrame = async raw => {
    const frame = decodeProbeXFrame(raw)!;
    if (frame.tunnelId === ProbeXTunnel.Control && frame.opcode === ProbeXControlOp.CONFIGURE) {
      configuredHz = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength).getUint32(4, true);
    }
    if (frame.tunnelId === ProbeXTunnel.RawJtag) {
      syncs++;
      return reply(encodeProbeXFrame({ ...frame, flags: ProbeXFlags.RESP, payload: bytes('1800000000') }));
    }
    if (frame.tunnelId === ProbeXTunnel.RiscvDebug && frame.opcode === ProbeXRiscvOp.GET_INTERFACE_INFO) {
      if (configuredHz >= 30_000_000) {
        return reply(encodeProbeXFrame({ ...frame, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.VERSION_MISMATCH }));
      }
      if (configuredHz === 20_000_000 && first20MhzFault) {
        first20MhzFault = false;
        return reply(encodeProbeXFrame({ ...frame, flags: ProbeXFlags.RESP_ERROR, aux: ProbeXStatus.VERSION_MISMATCH }));
      }
    }
    return send(raw);
  };
  const client = new VirtualSession(transport, callbacks);
  await client.connectAndDiscover();
  await assert.rejects(client.attachTransport(RiscvJtag, 30_000_000), /VERSION_MISMATCH/);
  assert.equal(client.getSession()?.activeTransport, null);
  const recovered = await client.attachTransport(RiscvJtag, 20_000_000);
  assert.equal(recovered.clockHz, 20_000_000);
  assert.equal(syncs, 2);
  await client.close();
});

test('HPM load map preserves physical zero, sector edges and sparse holes, rejects wrong targets', async () => {
  const elf = buildRiscvRv32gcbDemoElf();
  elf.programHeaders = [{ ...elf.programHeaders[0]!, type: 1, paddr: 0, vaddr: 0x200000, offset: 0, filesz: 4 }];
  elf.header.phNum = 1;
  const ram = extractElfFlashSegments(elf, 'hpm5100evk');
  assert.throws(() => extractElfFlashSegments({ ...elf, rawBytes: new Uint8Array(3) }, 'hpm5100evk'), /file range/);
  for (const invalid of [{ machine: 40 }, { phNum: 2 }, { elfClass: 64 as const }]) {
    assert.throws(() => extractElfFlashSegments({ ...elf, header: { ...elf.header, ...invalid } }, 'hpm5100evk'), /RV32/);
  }
  assert.equal(ram[0]!.address, 0);
  assert.equal(hpmImageKind(ram), 'ram');
  const segment = (address: number) => ({ address, data: Uint8Array.of(1, 2, 3, 4), name: 'test' });
  const segments = [segment(XPI_BASE + SECTOR_SIZE - 2), segment(XPI_BASE + 4 * SECTOR_SIZE + 1)];
  assert.deepEqual(hpmSectors(segments), [XPI_BASE, XPI_BASE + SECTOR_SIZE, XPI_BASE + 4 * SECTOR_SIZE]);
  const before = new Uint8Array(SECTOR_SIZE).fill(55);
  assert.deepEqual([...overlaySector(XPI_BASE, before, segments).slice(-4)], [55, 55, 1, 2]);
  assert.deepEqual([...overlaySector(XPI_BASE + SECTOR_SIZE, before, segments).slice(0, 4)], [3, 4, 55, 55]);
  assert.equal(before[0], 55);
  assert.throws(() => hpmImageKind([...ram, ...segments]), /mixed/);
  assert.throws(() => hpmSectors([segment(XPI_BASE + XPI_SIZE - 2)]), /range/);
  assert.throws(() => hpmSectors([segment(XPI_BASE), segment(XPI_BASE + 3)]), /overlap/);
  assert.throws(() => checkBytes(before, new Uint8Array(SECTOR_SIZE), XPI_BASE), /80000000/);
  const client = new VirtualSession(new ProbeXVirtualTransport(() => new McuSimulator(elf)), callbacks);
  await assert.rejects(programAndVerifyTarget(client, segments, {
    chipId: 'hpm5100evk', verify: true, resetAfter: true, onProgress() {},
  }), /下载目标与调试会话不一致/);
  await assert.rejects(massEraseTargetChip(client, 'hpm5100evk', () => {}), /不支持/);
});

test('HPM ELF uses physical load addresses for both XPI windows, preserving the gap', () => {
  const elf = buildRiscvRv32gcbDemoElf();
  elf.programHeaders = [0x90001000, 0x80001000].map((paddr, i) => ({
    ...elf.programHeaders[0]!, type: 1, paddr, vaddr: 0x200000 + i * 4, offset: i * 4, filesz: 4,
  }));
  elf.header.phNum = 2;
  const parts = extractElfFlashSegments(elf, 'hpm6750evk');
  assert.equal(hpmImageKind(parts, 'hpm6750evk'), 'flash_xip');
  assert.deepEqual(hpmSectors(parts, 'hpm6750evk'), [0x80001000, 0x90001000]);
  assert.equal(parts.reduce((bytes, part) => bytes + part.data.length, 0), 8);
});

test('packaged XPI loader is pinned and a single-bit change is rejected', async () => {
  const image = readFileSync('public/loaders/hpm_xpi_flash.bin');
  assert.equal((await verifiedHpmLoader(image)).length, 4176);
  image[5]! ^= 1;
  await assert.rejects(verifiedHpmLoader(image), /integrity/);
});

test('a disconnected OB after XPI RESUME must not overwrite a potentially executing loader', async () => {
  const writes: number[] = [];
  const loader = readFileSync('public/loaders/hpm_xpi_flash.bin');
  const client = {
    targetId:'hpm5100evk',
    getSession: () => ({ link: 'tauri-usb', firmware: { profileId: 99 },
      activeTransport: { arch:'RISCV_RV32', rv:{resetTransaction:true,fenceI:true}, kind: ProbeXDebugTransportKind.RiscvJtag, idcodeOrDpidr: 0x1000563d } }),
    getActiveCoreIndex: () => 0, hasRvTriggers: () => false, async halt() {}, async fenceI() {},
    async readRv32Registers(regs: number[]) { return regs.length === 2 ? [0xb003, 0] : regs.map(() => 0); },
    async writeRv32Registers() {},
    async readMemory(_: number, len: number) { return len === loader.length ? loader : new Uint8Array(len); },
    async writeMemory(_: number, data: Uint8Array) { writes.push(data.length); },
    async resume() { throw new Error('Lost USB response'); },
  } as unknown as ProbeXSessionClient;
  const seg = [{ address: XPI_BASE, name: 'test', data: bytes('1234') }];
  const incomplete = Object.create(client) as ProbeXSessionClient;
  incomplete.readRv32Registers = async () => [0];
  await assert.rejects(programHpmXpi(incomplete, seg, () => assert.fail('unexpected erase'), loader), /Incomplete XPI/);
  assert.deepEqual(writes, []);
  await assert.rejects(readStopRegisters(client, [], [0]), /Incomplete RV32/);
  await assert.rejects(programHpmXpi(client, seg, () => assert.fail('unexpected erase'), loader), XpiExecutionUnknown);
  assert.deepEqual(writes, [loader.length]);
});

test('unified HPM XPI loader passes target-specific flash_init arguments, auto-probes geometry, and uses progbuf RAM', async () => {
  const loader = readFileSync('public/loaders/hpm_xpi_flash.bin');

  async function runUnifiedFlash(options: Parameters<typeof xpiFixture>[0]) {
    const fixture = xpiFixture(options);
    const {client, bank, calls} = fixture;
    const changed = await programHpmXpi(client, options.segments, () => {}, loader, options.xpiOverrides);
    return { bank, changed, initArgs: fixture.initArgs, calls, ...fixture.stats() };
  }

  const dual = [
    { address: 0x90001004, name: 'assets', data: bytes('aabb') },
    { address: 0x80001004, name: 'code', data: bytes('1234') },
  ];
  for (const id of ['hpm6300evk', 'hpm6360xpax', 'hpm6750xvmx', 'hpm6750evk', 'hpm6750evk2', 'hpm6750evkmini']) {
    assert.equal(hpmImageKind(dual, id), 'flash_xip');
    assert.throws(() => hpmImageKind([...dual, { ...dual[0]!, address: 0x88000000 }], id));
  }
  assert.throws(() => hpmImageKind(dual, 'hpm5100evk'));
  const native = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { configurable: true, value: {
    async invoke(cmd: string, { windows, spans }: { windows: number[][]; spans: number[][] }) {
      assert.equal(cmd, 'plan_flash');
      assert.deepEqual(windows, [[0x80000000, 0x1000000, 0x80000000], [0x90000000, 0x2000000, 0x90000000]]);
      assert.deepEqual(spans, [[0x80001004, 2], [0x90001004, 2]]);
      return spans.map(([, length], input) => ({ bank: input, input, offset: 0, length }));
    },
  } });
  try {
    const options = { targetId: 'hpm6300evk', segments: dual, probedTotalSize: 0x1000000,
      xpiOverrides: { enabled: 'both' as const, xpi0: { header: 0xfcf90002 as const, opt0: 5, opt1: 0x100 } } };
    const erases: number[] = [];
    await assert.rejects(runUnifiedFlash({ ...options, erases, xpiOverrides: {} }), /XPI1 未启用/);
    await assert.rejects(runUnifiedFlash({ ...options, erases, xpiOverrides: { enabled: 'xpi1' } }), /XPI0 未启用/);
    await assert.rejects(runUnifiedFlash({ ...options, erases, segments: [dual[0]!], xpiOverrides: {} }), /XPI1 未启用/);
    assert.deepEqual(erases, []);
    await assert.rejects(runUnifiedFlash({ ...options, erases, secondarySize: 4096 }), /exceeds probed/);
    assert.deepEqual(erases, []);
    const result = await runUnifiedFlash({ ...options, erases });
    assert.equal(result.changed, 2);
    assert.deepEqual(erases, [0x80001000, 0x90001000]);
    const init = result.calls.filter(c => c.pc === 0).map(c => [c.a0, c.a1, c.a2, c.a3, c.a4]);
    const primary = [0x80000000, 0xfcf90002, 5, 0x100, 0xf3040000];
    const secondary = [0x90000000, 0xfcf90001, 7, 0, 0xf3044000];
    assert.deepEqual(init, [primary, secondary, primary, secondary]);
    assert.equal(result.sbaReads, 2);
    const only = await runUnifiedFlash({ ...options, segments: [dual[0]!] });
    assert.deepEqual(only.initArgs, secondary);
    assert.equal(only.calls.filter(c => c.pc === 0).length, 1);
    const xpi1 = { header: 0xfcf90002 as const, opt0: 4, opt1: 0x10e };
    const custom = [0x90000000, xpi1.header, 4, 0x10e, 0xf3044000];
    const both = await runUnifiedFlash({ ...options, xpiOverrides: { ...options.xpiOverrides, xpi1 } });
    assert.deepEqual(both.calls.filter(c => c.pc === 0).map(c => [c.a0, c.a1, c.a2, c.a3, c.a4]),
      [primary, custom, primary, custom]);
    const single = await runUnifiedFlash({ ...options, segments: [dual[0]!], xpiOverrides: { enabled: 'xpi1', xpi1 } });
    assert.deepEqual(single.initArgs, custom);
    for (const failure of [0x80000000, 0x90000000]) {
      const touched: number[] = [];
      await assert.rejects(runUnifiedFlash({ ...options, erases: touched, failProgramAt: failure }),
        failure === 0x80000000 ? /XPI0.*0 sectors updated.*program returned/ : /XPI1.*1 sectors updated.*program returned/);
      assert.deepEqual(touched, failure === 0x80000000 ? [0x80001000] : [0x80001000, 0x90001000]);
    }
    const rejected: number[] = [];
    await assert.rejects(runUnifiedFlash({ ...options, erases: rejected,
      xpiOverrides: { enabled: 'both', xpi1: { ...xpi1, opt1: -1 } } }), /option1/);
    assert.deepEqual(rejected, []);
  } finally {
    if (native) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', native);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
  }

  // HPM6750EVK: 16 MB NOR @ 0x80000000, controller 0xF3040000, header 0xFCF90001, opt0=7, opt1=0
  const evk6750 = await runUnifiedFlash({
    targetId: 'hpm6750evk',
    segments: [{ address: 0x80800004, name: 'text', data: bytes('deadbeef11223344') }],
    probedTotalSize: 16 * 1024 * 1024,
    progbufMethod: true,
  });
  assert.equal(evk6750.changed, 1);
  assert.deepEqual(evk6750.initArgs, [0x80000000, 0xfcf90001, 7, 0, 0xf3040000]);
  assert(evk6750.progbufReads > 0 && evk6750.progbufWrites > 0);
  assert.equal(evk6750.memReads, 0);
  assert.equal(evk6750.memWrites, 0);
  assert.equal(evk6750.sbaReads, 1);

  // HPM6800EVK: controller 0xF3000000, auto-probed 8 KiB sector size
  const evk6800 = await runUnifiedFlash({
    targetId: 'hpm6800evk',
    segments: [{ address: 0x80001ff0, name: 'text', data: bytes('aabbccdd') }],
    probedTotalSize: 16 * 1024 * 1024,
    probedSectorSize: 8192,
  });
  assert.equal(evk6800.changed, 1);
  assert.deepEqual(evk6800.initArgs, [0x80000000, 0xfcf90001, 7, 0, 0xf3000000]);
  assert.equal(evk6800.calls.find((c) => c.pc === 6)?.a2, 8192);

  const fault = { targetId: 'hpm5100evk', probedTotalSize: 1 << 20, erases: [] as number[],
    segments: [{ address: XPI_BASE, name: 'partial', data: bytes('1234') }] };
  await assert.rejects(runUnifiedFlash({ ...fault, probedTotalSize: 0x80001000 }), /Unexpected XPI geometry/);
  for (const shortRead of [0x50a0, 4096, 16]) {
    await assert.rejects(runUnifiedFlash({ ...fault, shortRead }), /Short XPI RAM read/);
  }
  await assert.rejects(runUnifiedFlash({ ...fault, probedSectorSize: 65536, shortRead: 12288 }), /Short XPI RAM read/);
  await assert.rejects(runUnifiedFlash({ ...fault, failCalls: [24, 36] }), /info returned.*cleanup failed.*deinit returned/);
  assert.deepEqual(fault.erases, []);
  assert.throws(() => hpmSectors(fault.segments, fault.targetId, 2 << 20), /exceeds the selected bank/);

  // HPM5E00EVK hybrid bank @ 0xB0000000: controller 0xF3000000, header 0xFCF90002, opt0=5, opt1=0x1000
  const evk5e = await runUnifiedFlash({
    targetId: 'hpm5e00evk',
    segments: [{ address: 0xb0000100, name: 'hybrid', data: bytes('01020304') }],
    probedTotalSize: 4 * 1024 * 1024,
  });
  const hybrid = { address: 0xb0000100, name: 'hybrid', data: bytes('01020304') };
  const normal = { ...hybrid, address: 0x80000100 };
  const shared = { header: 0xfcf90001 as const, opt0: 4, opt1: 0 };
  for (const targetId of ['hpm5e00evk', 'hpm5e31xgnx']) {
    const args = { targetId, probedTotalSize: 4 * 1024 * 1024, erases: [] as number[] };
    await assert.rejects(runUnifiedFlash({ ...args, segments: [hybrid, normal] }), /mixed/);
    await assert.rejects(runUnifiedFlash({ ...args, segments: [hybrid],
      xpiOverrides: { xpi1: { header: 0xfcf90001, opt0: 5, opt1: 0 } } }), /secondary options/);
    await assert.rejects(runUnifiedFlash({ ...args, segments: [hybrid], xpiOverrides: { enabled: 'xpi0' } }), /Hybrid/);
    await assert.rejects(runUnifiedFlash({ ...args, segments: [normal], xpiOverrides: { enabled: 'xpi0_hybrid' } }), /XPI0/);
    assert.deepEqual(args.erases, []);
    for (const segment of [normal, hybrid]) {
      const result = await runUnifiedFlash({ ...args, segments: [segment], xpiOverrides: { xpi0: shared } });
      assert.deepEqual(result.initArgs, [segment.address - 0x100, shared.header, 4, 0, 0xf3000000]);
    }
  }
  assert.equal(evk5e.changed, 1);
  assert.deepEqual(evk5e.initArgs, [0xb0000000, 0xfcf90002, 5, 0x1000, 0xf3000000]);

  // SoC-level HPM5151 auto-probes mounted flash size (2 MB) and rejects images past probed capacity
  const soc5151 = await runUnifiedFlash({
    targetId: 'hpm5151',
    segments: [{ address: 0x80100000, name: 'custom-board', data: bytes('55667788') }],
    probedTotalSize: 2 * 1024 * 1024,
  });
  assert.equal(soc5151.changed, 1);
  assert.deepEqual(soc5151.initArgs, [0x80000000, 0xfcf90002, 5, 0x1000, 0xf00e0000]);
  await assert.rejects(
    runUnifiedFlash({
      targetId: 'hpm5151',
      segments: [{ address: 0x80200000, name: 'too-large', data: bytes('11223344') }],
      probedTotalSize: 2 * 1024 * 1024,
    }),
    /probed XPI flash size/,
  );

  // Custom chip-mode XPI Flash option override (e.g. Channel B 0x100 on custom HPM6750 board)
  const custom6750 = await runUnifiedFlash({
    targetId: 'hpm6750',
    segments: [{ address: 0x80000000, name: 'custom-chb', data: bytes('cafebabe') }],
    probedTotalSize: 8 * 1024 * 1024,
    xpiOverrides: { xpi0: { header: 0xfcf90002, opt0: 5, opt1: 0x100 } },
  });
  assert.equal(custom6750.changed, 1);
  assert.deepEqual(custom6750.initArgs, [0x80000000, 0xfcf90002, 5, 0x100, 0xf3040000]);
  assert.throws(() => normalizeXpiFlashOptions({ header: 0xfcf90000, opt0: 7, opt1: 0 }), /header/);
});

test('Tauri Channel orders asynchronous responses and unregisters the callback on close', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let deliver: (event: unknown) => void = () => assert.fail('missing IPC callback');
  const callbacks = new Map<number, typeof deliver>();
  const internals = {
    transformCallback: (fn: typeof deliver) => {
      const id = 45 + callbacks.size;
      callbacks.set(id, fn);
      return id;
    },
    unregisterCallback: (id: number) => { assert(callbacks.delete(id)); },
    invoke: async (name: string, data: Record<string, string>) => {
      if (name === 'probex_v2_open') {
        assert.equal(data.serialNumber, 'PXOB-TEST');
        assert.equal(data.binaryStreams, true);
        assert.equal(data.batchStreams, true);
        assert.equal(data.onFrame, '__CHANNEL__:45');
        assert.equal(data.onStep, '__CHANNEL__:46');
        deliver = callbacks.get(45)!;
        return ['ProbeX OB', 7];
      }
      assert.equal(name, 'probex_v2_close');
      assert.equal(data.sessionId, 7);
      assert.equal(callbacks.get(45), deliver);
      deliver({ index: 2, end: true });
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport('PXOB-TEST');
    const received: number[] = [];
    await link.open(data => received.push(...data), () => assert.fail('unexpected disconnect'));
    deliver({ index: 1, message: [3] });
    deliver({ index: 0, message: Uint8Array.of(1, 2).buffer });
    assert.deepEqual(received, [1, 2, 3]);
    await link.close();
    assert.equal(callbacks.size, 0);
    deliver({ index: 2, end: true });
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('HPM5151 RTT accesses DLM directly and locates the down ring after all up descriptors', async () => {
  const header = new Uint8Array(24);
  header.set(new TextEncoder().encode('SEGGER RTT'));
  header[16] = header[20] = 3;
  const client = new ProbeXSessionClient(new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf())), {...callbacks, targetChipId: () => 'hpm5100evk'});
  const session = await client.connectAndDiscover();
  session.firmware.profileId = 99;
  const link = await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 10000000);
  link.idcodeOrDpidr = 0x1000563d;
  client.getSession()!.link = 'tauri-usb';
  client.readSba = async address => {
    if (address === 0x20083c) return header;
    assert.equal(address, 0x20083c + 24 + 3 * 24);
    return bytes('00000000 e40c2000 10000000 00000000 00000000 00000000');
  };
  const send = client.request.bind(client);
  client.request = async (t, op, payload, ...rest) => {
    if (op === ProbeXRiscvOp.RTT_WRITE_DOWN_SBA) {
      assert.deepEqual(payload, bytes('00 0300 e40c2000 3c08200000000000 e40c200000000000 10000000 4f420a'));
    }
    return send(t, op, payload, ...rest);
  };
  await client.writeRttDown(0x20083c, 'OB');
  header[0] = 0;
  await assert.rejects(client.pollRttUp(0x20083c), /not initialized/);
  await client.close();
});

import { inspectFirmware, selectProbe } from '../src/engine/hardwareSession';

test('desktop probe selection never silently replaces a missing serial or defaults to the first of many', () => {
  const ob = { id: 'ob', serialNumber: 'PXOB-TEST', source:'tauri-usb' as const, productName:'ProbeX OB', vid:0x34b7, pid:0x8003 };
  const plus = { ...ob, id:'plus', serialNumber:'USB-001:057', productName:'ProbeX PLUS' };
  assert.equal(selectProbe([plus,ob],''),'');
  assert.equal(selectProbe([plus,ob],ob.serialNumber),ob.serialNumber);
  assert.equal(selectProbe([plus],ob.serialNumber),ob.serialNumber);
  assert.equal(selectProbe([ob],''),ob.serialNumber);
  assert.equal(selectProbe([],ob.serialNumber),ob.serialNumber);
});

test('RV32 hex input rejects malformed addresses and overflow', () => {
  assert.equal(parseRegisterValue('0x80003000', 'hex'), 0x80003000);
  assert.equal(parseRegisterValue('00000000', 'hex'), 0);
  for (const input of ['', '100000000', '-1', '0x12junk']) {
    assert.equal(parseRegisterValue(input, 'hex'), undefined);
  }
});

test('hardware ELF import resolves main, RTT and physical RAM without touching the target',()=>{
  const elf=buildRiscvRv32gcbDemoElf();
  elf.header.phNum=1;
  elf.programHeaders=[{...elf.programHeaders[0]!,paddr:0,vaddr:0}];
  elf.symbols=[{...elf.symbols[0]!,name:'main',value:16,type:'FUNC',sectionIndex:1},
    {...elf.symbols[0]!,name:'_SEGGER_RTT',value:0x20083c,type:'OBJECT',sectionIndex:2}];
  const image=inspectFirmware(elf, 'hpm5100evk');
  assert.equal(image.main,16);
  assert.equal(image.rtt,0x20083c);
  assert.equal(image.kind,'ram');
  assert.equal(image.elf, elf);
});

import { parseRegisterValue, readRegisterView, readStopRegisters } from '../src/engine/registers';

test('register edit checks the whole input and RV32 range', () => {
  assert.equal(parseRegisterValue('0xffffffff', 'dec'), 0xffffffff);
  assert.equal(parseRegisterValue('4294967295', 'dec'), 0xffffffff);
  assert.equal(parseRegisterValue('101', 'bin'), 5);
  assert.equal(parseRegisterValue('4294967296', 'dec'), undefined);
  assert.equal(parseRegisterValue('102', 'bin'), undefined);
  assert.equal(parseRegisterValue('12xyz', 'hex'), undefined);
});

test('halt snapshots retain actual values, ABI aliases and optional register availability', async () => {
  const core = { x0: 0, x2: 0, pc: 4 };
  const client = { readRv32Registers: async (ids: number[]) => ids.map(id => id === 0x301 ? 32 : 0) };
  const first = await readRegisterView(client, core);
  assert.match(first.fpNote!, /FS = 0/);
  assert.equal(first.rows.find(r => r.name === 'x0')?.readOnly, true);
  assert.ok(first.rows.every(r => !r.changed));
  const next = await readRegisterView(client, { ...core, x2: 8 }, first);
  assert.equal(next.rows.find(r => r.name === 'x0'), first.rows.find(r => r.name === 'x0'));
  const settled = await readRegisterView(client, { ...core, x2: 8 }, next);
  assert.equal(settled.rows.find(r => r.name === 'x2')?.changed, false);
  assert.equal(settled.rows.find(r => r.name === 'x2')?.prevValue, 8);
  assert.deepEqual(next.rows.filter(r => r.changed).map(r => [r.alias, r.prevValue]), [['sp', 0]]);
  const unavailable = await readRegisterView({ readRv32Registers: async () => { throw Error(); } }, core);
  assert.equal(unavailable.rows.length, 3);
  assert.ok(unavailable.warning);
});

import { buildRiscvPeriodicDumpPayload, parseRiscvPeriodicDumpStream } from '../src/engine/probexProtocol';
import { hpmRamBusAddress } from '../src/engine/hpmXpiLoader';
import { WaveformRingBuffer } from '../src/engine/waveformRingBuffer';

test('OB 0x2D uses the firmware wire layout and hart-local RAM aliases', () => {
  const bytes = buildRiscvPeriodicDumpPayload({
    periodUs: 500, sampleCount: 0, samplesPerFrame: 16,
    regions: [{ addr: hpmRamBusAddress(0x200814, 4), len: 4, accessSize: 4 }],
  });
  assert.deepEqual([...bytes], [
    1,0,0,244,1,0,0,0,0,0,0,16,0,0,0,
    0x14,8,0x20,0,0,0,0,0,4,0,0,0,4,0,0,0,
  ]);
  assert.equal(hpmRamBusAddress(0, 4), 0);
  assert.equal(hpmRamBusAddress(0, 4, 'hpm6750'), 0x01000000);
  assert.equal(hpmRamBusAddress(0x80004, 4, 'hpm6750'), 0x01040004);
  assert.throws(() => hpmRamBusAddress(0x21fffe, 4));
  assert.throws(() => hpmRamBusAddress(0x80000000, 4));
  const frame = new Uint8Array(32);
  const dv = new DataView(frame.buffer);
  dv.setUint32(6,1000000,true);
  dv.setUint16(10,1,true);
  dv.setUint16(12,1,true);
  dv.setUint32(16,4,true);
  dv.setBigUint64(20,12345678900n,true);
  assert.equal(parseRiscvPeriodicDumpStream(frame)?.records[0]!.timestampTicks,12345678900n);
  assert.equal(parseRiscvPeriodicDumpStream(frame.slice(0,-1)),null);
});

test('SignalWave preserves exact u32, signed words and fractional timestamps across wrap', () => {
  const buffer = new WaveformRingBuffer(2);
  for (let i=0;i<3;i++) buffer.push(i/5,i,{a:0xffffffff-i,b:-123});
  assert.equal(buffer.getLength(),2);
  assert.equal(buffer.getTimestampAt(0),0.2);
  assert.equal(buffer.getValueAt(0,'a'),0xfffffffe);
  assert.equal(buffer.getValueAt(1,'b'),-123);
});

import { THEMES, getThemeChannelColor } from '../src/theme/themes';

test('all eight scope lanes have independent colors and survive ring wrap', () => {
  const lanes = Array.from({length: 8}, (_, i) => i);
  for (const theme of THEMES) {
    assert.equal(new Set(lanes.map(i => getThemeChannelColor(theme, i))).size, 8);
  }
  const buffer = new WaveformRingBuffer(16);
  for (let n = 0; n < 105; n++) {
    buffer.push(n / 5, n, Object.fromEntries(lanes.map(i => [String(i), (i+1)*0x1000000+n])));
  }
  assert.equal(buffer.getTotalWritten(), 105);
  assert.equal(buffer.getLength(), 16);
  for (const i of lanes) {
    for (let j = 0; j < 16; j++) {
      assert.equal(buffer.getValueAt(j, String(i)), (i+1)*0x1000000+89+j);
    }
  }
});

test('enabled FPU maps all 32 raw RV32F words without rounding or writing', async () => {
  const view = await readRegisterView({
    readRv32Registers: async ids => ids.map(id => {
      if (id === 0x300) return 0x6000;
      if (id === 0x301) return 32;
      return id >= 0x1020 ? 0x3f800000 + ((id-0x1020)<<17) : 0;
    }),
  }, {x0: 0, pc: 0x620});
  const fp = view.rows.filter(r => r.group === 'fp');
  assert.equal(fp.length, 32);
  assert.ok(fp.every((r,i) => r.readOnly && r.name === 'f'+i && r.value === 0x3f800000 + (i<<17)));
  assert.equal(fp[31]!.alias, 'ft11');
});

import { TraceArchive } from '../src/engine/traceArchive';
import { WorkbenchSnapshot, emptyElf } from '../src/engine/workbenchSnapshot';

test('offline workbench has no fabricated registers', () => {
  assert.deepEqual(new WorkbenchSnapshot(emptyElf).getSnapshot().registers, []);
});

import { readHardwareRtosSnapshot, readPausedContexts } from '../src/engine/hardwareRtosParser';

test('FreeRTOS follows the selected RAM map and hart before reading a separate TCB', async () => {
  const parse = async (chip: string, hart: number, root: number, tcb: number) => {
    const reads: number[] = [];
    const reader = Object.assign({
      isConnected: () => true,
      getSession: () => ({activeTransport: {}}),
      readCurrentTask: async () => ({roots: [tcb], task: undefined}),
      readMemory: async (addr: number, n: number) => {
        reads.push(addr);
        const data = new Uint8Array(n);
        data.set(new TextEncoder().encode('worker'), 52);
        return data;
      },
    } as unknown as ProbeXSessionClient, {chip, hart});
    const snapshot = await readHardwareRtosSnapshot(reader, {
      ...emptyElf, symbols: [{name:'pxCurrentTCB', value:root, size:4, type:'OBJECT',
        bind:'GLOBAL', index:0, sectionIndex:1, sectionName:'.bss'}],
    });
    assert.deepEqual(reads, snapshot ? [tcb] : []);
    return snapshot?.tasks[0]!.name;
  };
  assert.equal(await parse('hpm6750', 1, 0x88000, 0x1080100), 'worker');
  assert.equal(await parse('hpm6400', 0, 0x88000, 0x1080100), 'worker');
  assert.equal(await parse('stm32f407vg', 0, 0x20000100, 0x20000200), 'worker');
  assert.equal(await parse('hpm5100evk', 0, 0x88000, 0x1080100), undefined);
  assert.equal(await parse('hpm6750', 2, 0x88000, 0x1080100), undefined);
  assert.equal(await parse('hpm6750', 1, 0x88000, 0xf4001800), undefined);
  assert.equal(await parse('unknown', 0, 0x20000100, 0x20000200), undefined);
});

test('SDK task layouts reject broken lists and missing current TCBs', async () => {
  const base = 0x200000, tcb = base + 256;
  const bytes = new Uint8Array(1024);
  const word = (address: number, value: number) => new DataView(bytes.buffer).setUint32(address - base, value, true);
  const client = {
    isConnected: () => true,
    getSession: () => ({ activeTransport: {} }),
    readMemory: async (address: number, size: number) => bytes.slice(address - base, address - base + size),
  } as unknown as ProbeXSessionClient;
  let evidence: import("../src/engine/hardwareRtosParser").RtosWalkEvidence;
  const parse = (fields: [string, number, number?][]) => readHardwareRtosSnapshot(Object.assign(client,{ chip:'hpm5100evk', hart:0 }), {
    ...emptyElf, symbols: fields.map(([name, value, size = 4]) => ({
      name, value, size, type: 'OBJECT', bind: 'GLOBAL', index: 0, sectionIndex: 1, sectionName: '.bss',
    })),
  }, evidence = {});
  word(base, tcb);
  const rt = () => parse([['rt_current_thread', base], ['_object_container', base + 16]]);
  word(base + 28, 144);
  word(base + 20, tcb + 20);
  word(tcb + 20, base + 20);
  word(tcb + 48, base + 512);
  word(tcb + 52, 512);
  bytes[256 + 61] = 21;
  assert.equal((await rt())?.tasks[0]!.priority, 21);
  word(tcb + 20, tcb + 20);
  assert.equal(await rt(), null);

  bytes.fill(0, 4);
  const tx = () => parse([['_tx_thread_current_ptr', base], ['_tx_thread_created_ptr', base + 4],
    ['_tx_thread_created_count', base + 8], ['_tx_timer_thread', tcb, 180]]);
  word(base + 4, tcb);
  word(base + 8, 1);
  word(tcb, 0x54485244);
  word(tcb + 12, base + 512);
  word(tcb + 20, 512);
  word(tcb + 136, tcb);
  assert.equal((await tx())?.tasks[0]!.state, 'Running');
  word(base + 8, 2);
  assert.equal(await tx(), null);
  assert.equal(evidence!.list?.expected, 2);
  assert.equal(evidence!.list?.accepted, 1);
  assert.equal(evidence!.active?.tcbAddr, tcb);
  word(tcb, 0);
  assert.equal(await tx(), null);
  assert.equal(evidence!.active, undefined);
  assert.equal(evidence!.list?.stoppedAt, tcb);
  assert.deepEqual(evidence!.issue, {code: 'invalid_tcb_signature', address: tcb, signature: 0});

  bytes.fill(0, 4);
  const uc = () => parse([['OSTCBCurPtr', base], ['OSTickCtr', base + 4], ['PrintTaskTCB', tcb, 168]]);
  word(tcb + 28, base + 512);
  word(tcb + 56, 128);
  assert.equal((await uc())?.tasks[0]!.stackSize, 512);
  word(base, tcb + 8);
  assert.equal(await uc(), null);
});

test('µC/OS-III checks SystemView offsets before walking and rejects damaged static tasks', async () => {
  const { inspectStop } = await import('../src/engine/stopDiagnostics');
  const base = 0x200000, tcb = base + 256, other = base + 512;
  const bytes = new Uint8Array(1024);
  const word = (offset: number, value: number) => new DataView(bytes.buffer).setUint32(offset, value, true);
  word(256 + 32, base + 1024);
  word(256 + 68, 256);
  word(256 + 184, 64);
  bytes.set([0, 9, 11], 256 + 58);
  const walks: number[] = [];
  const client = {
    isConnected: () => true,
    getSession: () => ({ activeTransport: {} }),
    readCurrentTask: async (_roots: number[], size: number) => {
      walks.push(size);
      return {roots: [tcb, 42], task: bytes.slice(256, 256 + size)};
    },
    readMemory: async (address: number, size: number) => bytes.slice(address - base, address - base + size),
  } as unknown as ProbeXSessionClient;
  const fields = Object.entries({StkPtr: 0, StkBasePtr: 32, TaskState: 58, Prio: 59, BasePrio: 60,
    StkSize: 68, Opt: 72, StkUsed: 184}).map(([name, offset]) => ({
    name, offset, typeName: '', kind: 'uint' as const, byteSize: name.startsWith('Stk') ? 4 : name === 'Opt' ? 2 : 1,
  }));
  const elf: typeof emptyElf = {
    ...emptyElf,
    dwarfTypes: {os_tcb: {name: 'os_tcb', byteSize: 208, kind: 'struct', fields}},
    symbols: ['OSTCBCurPtr', 'OSTickCtr', 'StartTaskTCB', 'OtherTCB', 'OS_TaskInitTCB'].map((name, index) => ({
      name, index, value: [base, base + 4, tcb, other, base + 768][index]!, size: index < 2 ? 4 : 208,
      type: index === 4 ? 'FUNC' : 'OBJECT', bind: 'GLOBAL', sectionIndex: 1, sectionName: '.bss',
    })),
  };
  let evidence: import('../src/engine/hardwareRtosParser').RtosWalkEvidence;
  const parse = () => readHardwareRtosSnapshot(Object.assign(client, {chip: 'hpm5100evk', hart: 0}), elf, evidence = {});
  word(768, 1);
  const snapshot = await parse();
  assert.equal(snapshot?.tasks.length, 1);
  const task = snapshot!.tasks[0]!;
  assert.deepEqual([task.priority, task.basePriority, task.stackSize, task.stackHighWater], [9, 11, 1024, 256]);
  word(512 + 68, 0xffffffff);
  assert.equal(await parse(), null);
  assert.deepEqual(evidence!.issue, {code: 'invalid_task_stack', address: other, stackBase: 0, stackSize: 0xffffffff * 4});
  const result = inspectStop(elf, {pc: 0, registers: []}, null, null, evidence!);
  assert.equal(result.kernel.state, 'inconsistent');
  assert.equal(result.diagnosis.findings[0]?.code, 'invalid_task_stack');
  fields[1]!.offset = 28;
  assert.equal(await parse(), null);
  assert.equal(evidence!.issue?.code, 'unsupported_tcb_layout');
  delete elf.dwarfTypes;
  assert.equal(await parse(), null);
  assert.deepEqual(walks, [208, 208]);
});

import { SystemViewDecoder } from '../src/engine/systemView';

test('Trace archive reads evicted pages and exports the exact prefix including a partial page', async () => {
  const chunks: Buffer[] = [];
  const trace = new TraceArchive(async (op, offset, count, data) => {
    if (op === 'read') return Buffer.concat(chunks).subarray(offset, offset + count).toString();
    if (op === 'export') return Buffer.concat(chunks).subarray(0, offset).toString() + data;
    assert.equal(chunks.reduce((sum, c) => sum + c.length, 0), offset);
    chunks.push(Buffer.from(data));
    return 'test.csv';
  });
  trace.record({id:24,args:[1000000,400000000,0,0],delta:0,payload:'',text:''});
  trace.record({id:9,args:[0x200004,3],delta:0,payload:'',text:'任务,1'});
  for (let i = 0; i < 70121; i++) {
    trace.record({id:4,args:[0x200004],delta:55,payload:'84808001',text:''});
    if (i % 500 === 0) { trace.flush(); await new Promise(resolve => setImmediate(resolve)); }
  }
  assert.ok(trace.cached <= trace.capacity && trace.evicted > 0);
  const early = await trace.range(0, 55);
  assert.deepEqual(early.events.map(e => e.id), [1, 2, 3]);
  const csv = await trace.exportCsv();
  assert.equal(csv.trimEnd().split('\n').length, 70124);
  trace.finish();
  assert.equal(await trace.exportCsv(), csv);
  assert.equal(trace.error, '');
});

test('SystemView binary parser handles sync, split varints and nested ISR returns', async () => {
  const trace = new TraceArchive();
  const wire = [99,...Array(10).fill(0),10,1,24,8,192,132,61,192,132,61,0,0,0,
    9,128,1,1,1,65,0,4,128,1,0,2,7,50,2,8,5,3,10,3,5,1,3,10,4,128,1,20,5,10,11,1];
  for (const byte of wire) trace.feed(Uint8Array.of(byte), -1);
  assert.equal(trace.total, 0);
  assert.equal(trace.lanes[0]?.name, 'A');
  for(const byte of wire)trace.feed(Uint8Array.of(byte),1);
  const {segments, events} = await trace.range(0, 200);
  assert.deepEqual(segments.map(s=>[s.label,s.endUs-s.startUs]),
    [['A',50],['IRQ 7',5],['IRQ 8',10],['IRQ 7',5],['A',10]]);
  assert.equal(events.at(-1)?.apiName,'Trace stop');
  assert.equal(trace.lost,3);
  assert.equal(trace.channel,1);
});

test('SystemView preserves unknown length-prefixed events without losing synchronization', () => {
  const decoder=new SystemViewDecoder();
  const ids:number[]=[];
  decoder.feed(Uint8Array.from([...Array(10).fill(0), 129, 1, 2, 255, 9, 0, 17, 0]), p=>ids.push(p.id));
  assert.deepEqual(ids,[129,17]);
});

test('scope count starts at zero per capture without resetting trigger sequence', () => {
  const ring = new WaveformRingBuffer(2);
  for (let i = 0; i < 5; i++) ring.push(i, i, { signal: i });
  assert.equal(ring.getCaptureCount(), 5);
  ring.clear();
  assert.equal(ring.getCaptureCount(), 0);
  ring.push(6, 6, { signal: 6 });
  assert.equal(ring.getCaptureCount(), 1);
  assert.equal(ring.getTotalWritten(), 6);
});

test('SVD coalesces adjacent words without reading a skipped address', async () => {
  const sim = new McuSimulator(buildRiscvRv32gcbDemoElf());
  const client = new VirtualSession(new ProbeXVirtualTransport(() => sim), callbacks);
  await client.connectAndDiscover();
  try {
    await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 10_000_000);
    const reads: number[][] = [];
    client.readMemory = async (addr, length) => {
      reads.push([addr, length]);
      return Uint8Array.from({ length }, (_, i) => (addr + i) & 255);
    };
    const results = await client.readPeripheralRegisters([
      { name: 'C', address: 0x100c },
      { name: 'A', address: 0x1000 },
      { name: 'B', address: 0x1004 },
    ]);
    assert.deepEqual(reads, [[0x1000, 8], [0x100c, 4]]);
    assert.deepEqual(results.map(r => r.value), [0x0f0e0d0c, 0x03020100, 0x07060504]);
  } finally {
    await client.close();
  }
});

test('RV32 stop capabilities, halt evidence and zero-depth capture fail closed', () => {
  const info = bytes('011f01 f7000000 ff9f0ff8 3d560010 71700000 010707000020 ffbfe0f3 00000000 00000000 00000000');
  assert.equal(parseRiscvInterfaceInfoResponse(info).caps1, 0xf3e0bfff);
  assert.equal(parseRiscvInterfaceInfoResponse(info.slice(0,25)).caps1, 0);
  const wait = bytes('0101 0100 00000000 00000000 0102 00000000 ffff0000 462c0000 00000000');
  assert.deepEqual(parseRvWait(wait, 0), { halted: true, cause: 2, pc: 0x2c46 });
  assert.throws(() => parseRvWait(wait, 1));
  assert.throws(() => parseRvWait(wait.slice(1), 0));
  wait[1] = 0;
  assert.throws(() => parseRvWait(wait, 0));
  const observation = bytes('00000000 00000000 01 01 00');
  const snap = bytes('0200 94360000 00002000 4c2c0000 00000000 00000000 00000000 80000000 00000000');
  const result = { halted: true, pc: 0x3694, ra: 0x2c4c, cause: 2 };
  assert.deepEqual(parseRvStopSnapshot(snap, 0, false), result);
  assert.deepEqual(parseRvStopSnapshot(Uint8Array.of(...observation, ...snap), 0, true), result);
  assert.throws(() => parseRvStopSnapshot(snap.slice(0, -1), 0, false));
  observation[10] = 1;
  assert.throws(() => parseRvStopSnapshot(observation, 0, true));
  snap[0] = 3;
  assert.throws(() => parseRvStopSnapshot(snap, 0, false));
});

test('DM_READV validates word alignment, count, span, total and address boundaries', () => {
  const span = { address: 0x200040, length: 256 };
  assert.deepEqual(buildRvReadv([span, { address: 0x200008, length: 4 }]),
    bytes('02 00000000 40002000 40 08002000 01'));
  for (const invalid of [[], [span, span, span, span, span], [{ ...span, address: 1 }],
    [{ ...span, address: 0xfffffffc }], [{ ...span, length: 0 }], [{ ...span, length: 260 }],
    Array(33).fill({ ...span, length: 4 })]) assert.throws(() => buildRvReadv(invalid));
});

test('DM_WALK validates DLM pointers, record address, length and range boundary', () => {
  const ram = {start:0x200000, end:0x220000};
  assert.throws(() => buildTaskWalk([0xf4001800], 80, ram));
  assert.throws(() => buildTaskWalk([0x200001], 80, ram));
  assert.throws(() => buildTaskWalk([0x200000], 260, ram));
  assert.equal(parseTaskWalk(new Uint8Array(5), 1, 80, ram).task, undefined);
  const record = new Uint8Array([...bytes('00012000 01 00 00012000 14'), ...new Uint8Array(80)]);
  assert.equal(parseTaskWalk(record, 1, 80, ram).task?.length, 80);
  assert.throws(() => parseTaskWalk(record.slice(0, -1), 1, 80, ram));
  record[6] = 4;
  assert.throws(() => parseTaskWalk(record, 1, 80, ram));
  const boundary = bytes('fcff2000 01 00 fcff2000 01 01020304');
  assert.deepEqual(parseTaskWalk(boundary, 1, 80, ram).task, bytes('01020304'));
});

test('DM_WALK respects nonstandard RAM windows and rejects malformed skipped paths', () => {
  const ram = { start: 0x30001000, end: 0x30031800 };
  const body = buildTaskWalk([ram.start], 68, ram);
  const v = new DataView(body.buffer, buildRvReadv([{address: ram.start, length: 4}]).length);
  assert.equal(v.getUint8(2), 4);
  assert.equal(v.getUint32(28, true), 0x30031000);
  assert.equal(v.getUint32(32, true), 0x800);
  assert.throws(() => buildTaskWalk([ram.start], 68, {...ram, end: ram.start + 0x40004}));
  assert.throws(() => buildTaskWalk([ram.end], 68, ram));
  assert.throws(() => parseTaskWalk(bytes('00100030 00'), 1, 68, ram));
  assert.deepEqual(parseTaskWalk(bytes('00100020 00'), 1, 68, ram), {roots:[0x20001000], task:undefined});
});

test('Exact SBA requires a complete receipt even for writes', () => {
  assert.deepEqual(parseRvExact(bytes('0000 0100 0000 12345678'), 1, false), bytes('12345678'));
  assert.equal(parseRvExact(bytes('0000 0100 0000'), 1, true).length, 0);
  assert.throws(() => parseRvExact(bytes('0000 0100 0000'), 1, false));
  assert.throws(() => parseRvExact(bytes('0000 0100 0000'), 2, true));
  assert.throws(() => parseRvExact(bytes('0000 0100 0101'), 1, true));
});

test('Tauri execution rejects late snapshots and forwards the committed compatibility reply once', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let finish!: (v: unknown) => void;
  const internals = {
    transformCallback: () => 12,
    unregisterCallback() {},
    invoke: async (name: string) => {
      if (name === 'probex_v2_open') return ['ProbeX OB', 42];
      if (name === 'probex_debug_state') return { revision: 10, target: 'running' };
      if (name === 'probex_v2_send') return [1,1,3,0,0,0,9,0];
      if (name === 'probex_ob_capture') return new Promise(done => { finish = done; });
      assert.equal(name, 'probex_v2_close');
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport('PXOB-TEST');
    const received: number[] = [];
    await link.open(frame => received.push(...frame), () => assert.fail('disconnect'));
    await link.sendFrame(Uint8Array.of(1,0,3,0,0,0,9,0));
    assert.deepEqual(received, [1,1,3,0,0,0,9,0]);
    const pending = link.capture('step');
    assert.equal((await link.engineState())?.revision, 10);
    finish({ revision: 9, registers: [1] });
    await assert.rejects(pending, /Stale debug snapshot/);
    const stale = link.capture('halt');
    await link.close();
    finish({ revision: 11, registers: [2] });
    await assert.rejects(stale, /session changed/);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('step push matches session and serial independently of receipt order and never retries', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const callbacks: ((event: unknown) => void)[] = [];
  const receipts: ((value: null) => void)[] = [];
  const internals = {
    transformCallback(fn: (event: unknown) => void) { return callbacks.push(fn) - 1; },
    unregisterCallback() {},
    invoke(name: string, args: { serial: number; onStep: string }) {
      if (name === 'probex_v2_open') {
        assert.equal(args.onStep, '__CHANNEL__:1');
        return Promise.resolve(['ProbeX OB', 7]);
      }
      if (name === 'probex_ob_capture') {
        assert.equal(args.serial, receipts.length + 1);
        return new Promise<null>(resolve => receipts.push(resolve));
      }
      assert.equal(name, 'probex_v2_close');
      return Promise.resolve();
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport();
    await link.open(() => assert.fail('unexpected frame'), () => assert.fail('unexpected disconnect'));
    const push = (session: number, serial: number, revision: number) =>
      callbacks[1]!({ message: [session, serial, { revision, registers: [revision] }] });
    const first = link.capture('step');
    push(8, 1, 90);
    push(7, 2, 91);
    push(7, 1, 10);
    assert.equal((await first)?.revision, 10);
    receipts[0]!(null);
    const second = link.capture('step');
    receipts[1]!(null);
    await Promise.resolve();
    push(7, 1, 92);
    push(7, 2, 11);
    assert.equal((await second)?.revision, 11);
    const third = assert.rejects(link.capture('step'), /session changed/);
    await link.close();
    push(7, 3, 12);
    receipts[2]!(null);
    await third;
    assert.equal(receipts.length, 3);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('Tauri chains submit immediately, accept reversed push order and recover a lost push without stepping again', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: (number | undefined)[] = [];
  const callbacks: ((event: unknown) => void)[] = [];
  const snapshot = (serial: number) => ({ session_id: 7, serial, revision: serial, registers: [serial] });
  let reads = 0;
  const internals = {
    transformCallback(fn: (event: unknown) => void) { return callbacks.push(fn) - 1; },
    unregisterCallback() {},
    async invoke(name: string, args: { plan: { after?: number } }) {
      if (name === 'probex_v2_open') return ['ProbeX OB', 7];
      if (name === 'probex_ob_capture') {
        calls.push(args.plan.after);
        return null;
      }
      if (name === 'probex_native_snapshot') {
        reads++;
        return snapshot(3);
      }
      assert.equal(name, 'probex_v2_close');
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport();
    await link.open(() => assert.fail(), () => assert.fail());
    const chain = {};
    const first = link.capture('step', undefined, { repeat: 8, chain });
    const second = link.capture('step', undefined, { repeat: 4, chain });
    assert.deepEqual(calls, [undefined, 1]);
    callbacks[1]!({ message: [7, 2, snapshot(2)] });
    await Promise.resolve();
    callbacks[1]!({ message: [7, 1, snapshot(1)] });
    assert.equal((await first)?.revision, 1);
    assert.equal((await second)?.revision, 2);
    assert.equal((await link.capture('step', undefined, { repeat: 1, chain: {} }))?.revision, 3);
    assert.equal(reads, 1);
    assert.deepEqual(calls, [undefined, 1, undefined]);
    await link.close();
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

function stepPacket(serial: number, base: number) {
  const tail = new TextEncoder().encode(JSON.stringify({ serial, revision: 10, session_id: 7, watches: [[0x200000, 4]] }));
  const frame = new Uint8Array(46 + (base ? 3 : 107) * 4 + tail.length);
  frame.set([80, 88, 48, 49]);
  const view = new DataView(frame.buffer);
  view.setUint32(4, 7, true);
  view.setUint32(8, serial, true);
  view.setUint32(16, base, true);
  view.setUint16(24, 256, true);
  view.setUint16(26, 4, true);
  let pos = 46;
  for (let i = 0; i < 107; i++) {
    if (base && ![32, 42, 106].includes(i)) continue;
    frame[32 + (i >> 3)]! |= 1 << (i & 7);
    view.setUint32(pos, (serial << 24) | i, true);
    pos += 4;
  }
  frame.set(tail, pos);
  return frame.buffer;
}

test('PX01 decodes independent deltas, rejects mismatched bases and truncated frames', async () => {
  const { decodeStep } = await import('../src/engine/stepSnapshot');
  const first = decodeStep(stepPacket(1, 0));
  // Copy both sides of the serial from the previous UTF-8 document.
  const metadata = first.base.metadata;
  const digit = metadata.indexOf(49);
  const tail = [0, metadata.length, 0, digit, 128, 0, 0, 1, 0, 51, metadata.length - digit - 1, 128, digit + 1, 0];
  const compressed = new Uint8Array(58 + tail.length);
  compressed.set(new Uint8Array(stepPacket(3, 1), 0, 58));
  compressed.set(tail, 58);
  const third = decodeStep(compressed.buffer, first.base);
  assert.deepEqual(third.base.metadata, decodeStep(stepPacket(3, 1), first.base).base.metadata);
  compressed[64] = 255;
  assert.throws(() => decodeStep(compressed.buffer, first.base), /metadata reference/);
  const second = decodeStep(stepPacket(2, 1), first.base);
  assert.equal(first.result.registers[32], 0x1000020);
  assert.equal(third.result.registers[32], 0x3000020);
  assert.equal(second.result.registers[31], 0x100001f);
  assert.deepEqual(third.result.stack?.slice(0, 8), [42,0,0,3,43,0,0,1]);
  assert.deepEqual(second.result.watch_data, [106,0,0,2]);
  assert.throws(() => decodeStep(stepPacket(3, 1), second.base), /base/);
  assert.throws(() => decodeStep(stepPacket(2, 1), { ...first.base, session: 5 }), /base/);
  assert.throws(() => decodeStep(stepPacket(1, 0).slice(0, 55)));
});

test('packed invoke replies acknowledge the decoded base and recover a mismatched serial without replay', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const bases: (number | undefined)[] = [];
  let reads = 0;
  const internals = {
    transformCallback() { return 1; },
    unregisterCallback() {},
    async invoke(name: string, args: { packedSteps?: boolean; serial: number; base?: number }) {
      if (name === 'probex_v2_open') {
        assert.equal(args.packedSteps, true);
        return ['ProbeX OB', 7];
      }
      if (name === 'probex_ob_capture') {
        bases.push(args.base);
        const serial = args.serial === 3 ? 99 : args.serial;
        const packet = stepPacket(serial, args.base ?? 0);
        return args.base ? packet : Array.from(new Uint8Array(packet));
      }
      if (name === 'probex_native_snapshot') {
        reads++;
        return { serial: 3, session_id: 7, revision: 10, registers: [3] };
      }
      assert.equal(name, 'probex_v2_close');
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport();
    await link.open(() => assert.fail(), () => assert.fail());
    assert.equal((await link.capture('step'))?.wire?.delta, false);
    assert.equal((await link.capture('step'))?.wire?.delta, true);
    assert.equal((await link.capture('step'))?.serial, 3);
    assert.equal((await link.capture('step'))?.wire?.delta, false);
    assert.equal(reads, 1);
    assert.deepEqual(bases, [undefined, 1, 2, undefined]);
    await link.close();
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('direct delivery starts read-only recovery immediately and ignores duplicate receipts', async () => {
  const { StepDelivery } = await import('../src/engine/stepDelivery');
  let reads = 0, sends = 0;
  const delivery = new StepDelivery(7, async () => { reads++; return null; });
  const pending = delivery.submit(1, async () => { sends++; return stepPacket(2, 0); });
  await Promise.resolve();
  assert.equal(reads, 1);
  await assert.rejects(pending, /no longer matches/);
  assert.equal(sends, 1);
  const result = delivery.submit(2, async () => stepPacket(2, 0));
  delivery.push(stepPacket(2, 0));
  delivery.push(stepPacket(2, 0));
  assert.equal((await result).serial, 2);
  assert.equal(reads, 1);
  delivery.close();
  await assert.rejects(delivery.submit(3, async () => assert.fail()), /session changed/);
});

test('late damaged step cannot evict a newer delta base or revive a closed session', async () => {
  const { StepDelivery } = await import('../src/engine/stepDelivery');
  let release!: (packet: ArrayBuffer) => void;
  const delivery = new StepDelivery(7, async () => null);
  await delivery.submit(1, async () => stepPacket(1, 0));
  const old = delivery.submit(2, () => new Promise<ArrayBuffer>(done => { release = done; }));
  await delivery.submit(3, async () => stepPacket(3, 1));
  release(new ArrayBuffer(2));
  await assert.rejects(old, /no longer matches/);
  const current = await delivery.submit(4, async base => {
    assert.equal(base, 3);
    return stepPacket(4, base);
  });
  assert.equal(current.serial, 4);
  const outstanding = delivery.submit(5, () => new Promise<ArrayBuffer>(done => { release = done; }));
  delivery.close();
  release(stepPacket(5, 4));
  await assert.rejects(outstanding, /session changed/);
});

test('stop message bridge restricts the document and sends exactly one correlated request', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = readFileSync(new URL('../src-tauri/src/step_ipc.js', import.meta.url), 'utf8')
    .replace('__STEP_KEY__', '"fixture"');
  const messages: string[] = [];
  const pending = new Map<number, (data: unknown) => void>();
  let seq = 0, timers = 0;
  function load(host: string, label = 'main', nested = false) {
    const api = {
      metadata: { currentWindow: { label } },
      transformCallback(cb: (data: unknown) => void) { pending.set(++seq, cb); return seq; },
      unregisterCallback(id: number) { pending.delete(id); },
      captureStop: undefined as undefined | ((payload: object, signal?: AbortSignal) => Promise<unknown>),
    };
    const win = { __TAURI_INTERNALS__: api, ipc: { postMessage: (s: string) => messages.push(s) }, top: {} };
    if (!nested) win.top = win;
    runInNewContext(script, { window: win, location: { host, protocol: host === 'localhost' ? 'tauri:' : 'https:' },
      setTimeout() { timers++; return timers; }, clearTimeout });
    return api.captureStop;
  }
  assert.equal(load('example.org'), undefined);
  assert.equal(load('localhost', 'popout'), undefined);
  assert.equal(load('localhost', 'main', true), undefined);
  for (const host of ['localhost', 'tauri.localhost']) {
    const step = load(host)!;
    await assert.rejects(step({ action: 'resume' }), /Expected step/);
    const payload = { action: 'step', sessionId: 7, serial: 10, plan: { repeat: 1 } };
    const result = step(payload);
    assert.equal(messages.length, 1);
    const message = JSON.parse(messages.pop()!);
    assert.deepEqual(message.payload, payload);
    assert.equal(message.cmd, 'probex_ob_capture');
    assert.equal(message.__TAURI_INVOKE_KEY__, 'fixture');
    pending.get(message.callback)!(123);
    assert.equal(await result, 123);
    assert.equal(pending.size, 0);
    const failed = step(payload);
    pending.get(JSON.parse(messages.pop()!).error)!(Error('rejected'));
    await assert.rejects(failed, /rejected/);
    assert.equal(pending.size, 0);
    const before = timers;
    for (const command of [
      { action: 'step', plan: { source: [7, true, 0] } },
      { action: 'runTo', point: { id: 1, address: 4 } },
      { action: 'resume', onRunning: '__CHANNEL__:7' },
    ]) {
      const session = new AbortController();
      const stop = step(command, session.signal);
      assert.equal(JSON.parse(messages.pop()!).payload.action, command.action);
      assert.equal(pending.size, 2);
      session.abort();
      await assert.rejects(stop, /session changed/);
      assert.equal(pending.size, 0);
      await assert.rejects(step(command, session.signal), /session changed/);
      assert.equal(messages.length, 0);
    }
    assert.equal(timers, before);
  }
});

test('WebView2 transfers restrict actions, correlate replies and cancel on close', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = readFileSync(new URL('../src-tauri/src/step_ipc.js', import.meta.url), 'utf8')
    .replace('__STEP_KEY__', '"fixture"');
  const sent: Array<{ cmd: string; callback: number; error: number; payload: object }> = [];
  const pending = new Map<number, (value: unknown) => void>();
  let next = 0;
  const api = {
    metadata: { currentWindow: { label: 'main' } },
    transformCallback(cb: (value: unknown) => void) { pending.set(++next, cb); return next; },
    unregisterCallback(id: number) { pending.delete(id); },
    probeTransfer: undefined as import('../src/engine/probeTypes').TauriInternalsLike['probeTransfer'],
  };
  const win = { __TAURI_INTERNALS__: api, top: {}, chrome: { webview: {} },
    ipc: { postMessage(s: string) { sent.push(JSON.parse(s)); } } };
  win.top = win;
  runInNewContext(script, { window: win, location: { host: 'tauri.localhost', protocol: 'http:' }, clearTimeout });
  const send = api.probeTransfer!;
  const session = new AbortController();
  const read = send('cortex_debug_arm', { action: 'read_memory', length: 4 }, session.signal);
  const write = send('cortex_debug_arm', { action: 'write_memory', data: [31] }, session.signal);
  assert.equal(sent.length, 2);
  pending.get(sent[1]!.error)!('write failed');
  pending.get(sent[0]!.callback)!([1, 2, 3, 4]);
  assert.deepEqual(await read, [1, 2, 3, 4]);
  await assert.rejects(write, /write failed/);
  assert.equal(pending.size, 0);
  await assert.rejects(send('cortex_debug_arm', {
    action: 'read_memory', toJSON: () => ({ action: 'resume' }),
  }, session.signal), /Expected/);
  await assert.rejects(send('probex_v2_send', { frame: [3, 0, 1, 0, 0, 0, 4, 0] }, session.signal), /Expected/);
  for (const [tunnel, op] of [[3, 8], [1, 0x31], [1, 0x38]]) {
    const receipt = send('probex_v2_send', { frame: [tunnel, 0, 1, 0, 0, 0, op, 0] }, session.signal);
    const last = sent.at(-1)!;
    assert.equal(last.cmd, 'probex_v2_send');
    pending.get(last.callback)!(null);
    assert.equal(await receipt, null);
  }
  const observation = send('cortex_debug_arm', { action: 'halted_status' }, session.signal);
  const reply = { halted: true, dfsr: 1 };
  pending.get(sent.at(-1)!.callback)!(reply);
  assert.equal(await observation, reply);
  await assert.rejects(send('cortex_debug_arm', { action: 'status' }, session.signal), /Expected/);
  const outstanding = send('cortex_debug_arm', { action: 'read_memory' }, session.signal);
  session.abort();
  await assert.rejects(outstanding, /session changed/);
  assert.equal(pending.size, 0);
  assert.equal(sent.length, 7);
});

test('WebView2 data receipts handle out-of-order delivery, failed writes and cancelled requests once', async () => {
  const { runInNewContext } = await import('node:vm');
  const script = readFileSync(new URL('../src-tauri/src/step_ipc.js', import.meta.url), 'utf8')
    .replace('__STEP_KEY__', '"fixture"');
  const sent: Array<{ callback: number; error: number; options?: { headers: Record<string, string> } }> = [];
  const pending = new Map<number, (value: unknown) => void>();
  let next = 0;
  let receive!: (event: { data: { probeReceipt: string; value: unknown } }) => void;
  const api = {
    metadata: { currentWindow: { label: 'main' } },
    transformCallback(cb: (value: unknown) => void) { pending.set(++next, cb); return next; },
    unregisterCallback(id: number) { pending.delete(id); },
    probeTransfer: undefined as import('../src/engine/probeTypes').TauriInternalsLike['probeTransfer'],
  };
  const win = {
    __TAURI_INTERNALS__: api, top: {}, crypto: { randomUUID: () => 'ticket-' + (++next) },
    chrome: { webview: { addEventListener(name: string, callback: typeof receive) {
      assert.equal(name, 'message');
      receive = callback;
    } } },
    ipc: { postMessage(payload: string) { sent.push(JSON.parse(payload)); } },
  };
  win.top = win;
  runInNewContext(script, { window: win, location: { host: 'tauri.localhost', protocol: 'http:' }, clearTimeout });
  const send = api.probeTransfer!;
  const session = new AbortController();
  const ticket = (i: number) => sent[i]!.options!.headers['x-probex-receipt']!;
  const reply = (i: number, value: unknown) => receive({ data: { probeReceipt: ticket(i), value } });
  const read = send('cortex_debug_arm', { action: 'read_memory', length: 4 }, session.signal);
  const write = send('cortex_debug_arm', { action: 'write_memory', data: [1] }, session.signal);
  assert.notEqual(ticket(0), ticket(1));
  receive({ data: { probeReceipt: 'unknown', value: [0] } });
  reply(1, null);
  reply(1, 'duplicate');
  assert.equal(await write, null);
  reply(0, [1, 2, 3, 4]);
  assert.deepEqual(await read, [1, 2, 3, 4]);
  const failed = send('cortex_debug_arm', { action: 'write_memory', data: [2] }, session.signal);
  pending.get(sent[2]!.error)!('write failed');
  reply(2, null);
  await assert.rejects(failed, /write failed/);
  const fallback = send('cortex_debug_arm', { action: 'halted_status' }, session.signal);
  pending.get(sent[3]!.callback)!({ halted: true });
  assert.deepEqual(await fallback, { halted: true });
  const rtt = send('probex_v2_send', { frame: [3, 0, 1, 0, 0, 0, 8] }, session.signal);
  assert.equal(sent[4]!.options, undefined);
  pending.get(sent[4]!.callback)!(null);
  await rtt;
  const cancelled = send('cortex_debug_arm', { action: 'read_memory', length: 4 }, session.signal);
  session.abort();
  reply(5, [1]);
  await assert.rejects(cancelled, /session changed/);
  assert.equal(pending.size, 0);
  assert.equal(sent.length, 6);
});

test('desktop memory resolves the current AP without enumerating Flash and rejects a late completion', async () => {
  const { registerImportedCortexTarget, BUILTIN_CORTEX } = await import('../src/engine/cortexPackRegistry');
  const device: import('../src/engine/cortexEngine').CortexCatalogDevice = {
    vendor: 'Example', family: 'Example', name: 'Dynamic', core: 'Cortex-M4', ap: 3,
    jtagDebug: false, processor: null, hasScript: true, hasDfpFlash: false,
    coreProfile: { name: 'M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'no',
      dsp: 'no', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24 },
    banks: [{ name: 'Main', start: 0x08000000, size: 4096, default: true }],
  };
  const select = (pack: string) => registerImportedCortexTarget(
    pack, device, 'disabled', { swdTargetSel: 7 }, [[3, 'primary'], [0, 'secondary']]);
  const target = select(BUILTIN_CORTEX);
  const scripted = select('5'.repeat(64));
  let selection = target.id;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousInternals = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  const calls: Record<string, unknown>[] = [];
  const transport = new ProbeXTauriUsbTransport();
  const client = new ProbeXSessionClient(transport, { ...callbacks, targetChipId: () => selection });
  const activeTransport = { arch: 'ARM_CORTEX_M', kind: ProbeXDebugTransportKind.ArmSwd,
    clockHz: 10_000_000, idcodeOrDpidr: 0x123 };
  const internals = {
    transformCallback: () => 1, unregisterCallback() {},
    async invoke(cmd: string) {
      if (cmd === 'probex_v2_open') return ['probe', 42];
      assert.equal(cmd, 'probex_v2_close');
    },
    async probeTransfer(cmd: string, args: Record<string, unknown>) {
      assert.equal(cmd, 'cortex_debug_arm');
      calls.push(args);
      return args.action === 'read_memory' ? [1, 2, 3, 4] : null;
    },
  };
  Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { configurable: true, value: internals });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  const originalBanks = target.device.banks;
  try {
    await transport.open(() => {}, () => {});
    Object.assign(client, { session: { activeTransport }, activeCoreIndex: 3 });
    Object.defineProperty(target.device, 'banks', { configurable: true, get() { throw Error('Flash walk'); } });
    assert.deepEqual(await client.readMemory(0x20000000, 4), Uint8Array.of(1, 2, 3, 4));
    const pending = client.writeMemory(0x20000000, Uint8Array.of(4, 3, 2, 1));
    Object.assign(client, { activeCoreIndex: 0 });
    await assert.rejects(pending, /transfer target changed/);
    await client.readMemory(0x20000000, 4);
    assert.deepEqual(calls.map(c => [c.ap, c.swdDpidr, c.swdTargetsel]),
      [[3, 0x123, 7], [3, 0x123, 7], [0, 0x123, 7]]);
    // An external pack with its own setup must not reselect the DP.
    selection = scripted.id;
    await client.readMemory(0x20000000, 4);
    assert.equal(calls[3]!.swdDpidr, undefined);
    assert.equal(calls[3]!.swdTargetsel, undefined);
  } finally {
    Object.defineProperty(target.device, 'banks', { configurable: true, writable: true, value: originalBanks });
    await transport.close();
    if (previousInternals) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', previousInternals);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('Desktop small transfers never resend a rejected write and large transfers keep invoke', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: string[] = [];
  const internals = {
    transformCallback: () => 1, unregisterCallback() {},
    async invoke(cmd: string) {
      calls.push(cmd);
      if (cmd === 'probex_v2_open') return ['probe', 42];
      return null;
    },
    async probeTransfer(cmd: string) { calls.push('message ' + cmd); throw Error('unknown completion'); },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  const transport = new ProbeXTauriUsbTransport();
  try {
    await transport.open(() => {}, () => {});
    await assert.rejects(transport.tryMemoryMessage({ action: 'write_memory', data: [4] })!, /unknown completion/);
    assert.equal(transport.tryMemoryMessage({ action: 'read_memory', length: 1025 }), undefined);
    assert.equal(transport.tryMemoryMessage({ action: 'registers' }), undefined);
    assert.equal(transport.tryMemoryMessage({ action: 'status' }), undefined);
    await assert.rejects(transport.tryMemoryMessage({ action: 'halted_status' })!, /unknown completion/);
    await assert.rejects(transport.sendFrame(bytes('0300 0100 0000 0800')), /unknown completion/);
    await transport.sendFrame(bytes('0300 0200 0000 0f00'));
    assert.deepEqual(calls, [
      'probex_v2_open', 'message cortex_debug_arm', 'message cortex_debug_arm',
      'message probex_v2_send', 'probex_v2_send',
    ]);
  } finally {
    await transport.close();
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a failed stop message cannot cause a second capture via invoke', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let messages = 0, invokes = 0;
  const internals = {
    transformCallback: () => 1, unregisterCallback() {},
    async captureStop() { messages++; throw Error('unknown completion'); },
    async invoke(name: string) {
      if (name === 'probex_v2_open') return ['ProbeX OB', 7];
      if (name === 'probex_ob_capture') { invokes++; return stepPacket(2, 0); }
      assert.equal(name, 'probex_v2_close');
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport();
    await link.open(() => assert.fail(), () => assert.fail());
    await assert.rejects(link.capture('step', undefined, { repeat: 1 }), /unknown completion/);
    assert.deepEqual([messages, invokes], [1, 0]);
    await assert.rejects(link.capture('step', undefined, { source: [1, true, 0] }), /unknown completion/);
    await assert.rejects(link.capture('runTo', { address: 4, id: 1 }), /unknown completion/);
    await assert.rejects(link.capture('resume', undefined, { cursor: true, onRunning() {} }), /unknown completion/);
    assert.deepEqual([messages, invokes], [4, 0]);
    await link.close();
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('cursor cancellation is terminal, ordinary resume stays on invoke and stale run-to receipts fail', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const route: string[] = [];
  const internals = {
    transformCallback: () => 2, unregisterCallback() {},
    async captureStop(args: { action: string; cursor?: boolean; plan?: { cursor?: boolean } }) {
      assert.equal(args.cursor, undefined);
      assert.equal(args.plan?.cursor, undefined);
      route.push('direct ' + args.action);
      return args.action === 'resume' ? null : { session_id: 8, serial: 3, revision: 99, registers: [0] };
    },
    async invoke(name: string, args: { action: string }) {
      if (name === 'probex_v2_open') return ['ProbeX OB', 7];
      if (name === 'probex_ob_capture') { route.push('invoke ' + args.action); return null; }
      assert.equal(name, 'probex_v2_close');
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: internals } });
  try {
    const link = new ProbeXTauriUsbTransport();
    await link.open(() => assert.fail(), () => assert.fail());
    assert.equal(await link.capture('resume', undefined, { cursor: true, onRunning() {} }), null);
    assert.equal(await link.capture('resume', undefined, { onRunning() {} }), null);
    await assert.rejects(link.capture('runTo', { address: 4, id: 1 }), /Mismatched/);
    assert.deepEqual(route, ['direct resume', 'invoke resume', 'direct runTo']);
    await link.close();
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('HPM67/64 translates only local SBA fields on the wire, preserving CPU and explicit SLV addresses', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  // Exercise the physical RTT descriptor path with deterministic wire responses.
  Object.defineProperty(transport, 'linkKind', {value: 'webusb'});
  const open = transport.open.bind(transport), send = transport.sendFrame.bind(transport);
  let reply: (raw: Uint8Array) => void;
  transport.open = async rx => { reply = rx; await open(rx); };
  const reads: number[] = [];
  let periodic: number[] = [], rtt: number[] = [];
  transport.sendFrame = async raw => {
    const frame = decodeProbeXFrame(raw)!;
    if (frame.tunnelId !== ProbeXTunnel.RiscvDebug) return send(raw);
    const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset);
    const addr = (off: number) => Number(dv.getBigUint64(off, true));
    const ok = (payload: Uint8Array) => reply(encodeProbeXFrame({...frame, flags: ProbeXFlags.RESP, payload}));
    switch (frame.opcode) {
      case ProbeXRiscvOp.SELECT_HART:
        return ok(bytes(dv.getUint32(0,true) === 1 ? '01000000 82030000 41' : '00000000 82030000 41'));
      case ProbeXRiscvOp.READ_MEMORY_PROGBUF:
      case ProbeXRiscvOp.READ_MEMORY_SBA: {
        reads.push(addr(3));
        const data = new Uint8Array(dv.getUint8(0) * dv.getUint16(1,true));
        if (addr(3) === 0x011c0100) {
          data.set(new TextEncoder().encode('SEGGER RTT'));
          data[16] = 1;
        }
        if (addr(3) === 0x011c0118) {
          new DataView(data.buffer).setUint32(4, 0x200, true);
          data[8] = 64;
        }
        return ok(data);
      }
      case ProbeXRiscvOp.RTT_READ_UP_SBA:
        rtt = [dv.getUint32(3,true), addr(7), addr(15)];
        return ok(new Uint8Array(10));
      case ProbeXRiscvOp.PERIODIC_REGION_DUMP:
        periodic = [addr(15), addr(31), addr(47)];
        return;
      default: return send(raw);
    }
  };
  let chip = 'hpm6450';
  const client = new ProbeXSessionClient(transport, {...callbacks, targetChipId: () => chip});
  await client.connectAndDiscover();
  try {
    await assert.rejects(client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 25_000_000), /时钟/);
    await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 20_000_000);
    for (const a of [0, 0x3fffc, 0x80000, 0xbfffc, 0x011c0010, 0x80000000]) await client.readSba(a,4);
    assert.deepEqual(reads.splice(0), [0x1000000,0x103fffc,0x1040000,0x107fffc,0x11c0010,0x80000000]);
    for (const a of [0x3fffc, 0x7fffc, 0xbfffc, 0xfffffffc]) await assert.rejects(client.readSba(a,8));
    chip = 'HPM6750';
    await client.selectTargetCore(1);
    await assert.rejects(client.selectTargetCore(2));
    for (const a of [4, 0x80004, 0x01040004, 0x01180004]) await client.readSba(a,4);
    await client.readProgbuf(0x80004,4);
    await client.readProgbuf(0x01040004,4);
    assert.deepEqual(reads.splice(0), [0x1180004,0x11c0004,0x1040004,0x1180004,0x80004,0x1040004]);
    await client.pollRttUp(0x80100);
    assert.deepEqual(reads.splice(0), [0x11c0100,0x11c0118]);
    assert.deepEqual(rtt,[0x200,0x11c0100,0x1180200]);
    chip = 'hpm5100evk';
    await client.readSba(0x80004,4);
    assert.deepEqual(reads.splice(0),[0x80004]);
    chip = 'ch32v307vct6';
    await assert.rejects(client.readSba(0x80004,4), /不支持/);
    assert.deepEqual(reads, []);
    chip = 'hpm6700';
    await client.startPeriodicSampling([0,0x80000,0x01040000].map(addr => ({addr,bytes:4})));
    assert.deepEqual(periodic,[0x1180000,0x11c0000,0x1040000]);
    await assert.rejects(client.selectTargetCore(0), /周期采样/);
  } finally { await client.close(); }
});

test('CPU1 preparation requires the HPM6750 profile and selection commits only confirmed hart evidence', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const open = transport.open.bind(transport), send = transport.sendFrame.bind(transport);
  let reply: (raw: Uint8Array) => void;
  transport.open = async rx => { reply = rx; await open(rx); };
  let chip = 'hpm6450', flags = 1;
  const prepare: boolean[] = [];
  transport.sendFrame = async (raw, hpm6750?: boolean) => {
    const frame = decodeProbeXFrame(raw)!;
    if (frame.tunnelId !== ProbeXTunnel.RiscvDebug || frame.opcode !== ProbeXRiscvOp.SELECT_HART)
      return send(raw);
    prepare.push(!!hpm6750);
    const payload = new Uint8Array(9);
    payload.set(frame.payload);
    payload[8] = flags;
    reply(encodeProbeXFrame({...frame, flags:ProbeXFlags.RESP, payload}));
  };
  const client = new VirtualSession(transport, {...callbacks, targetChipId: () => chip});
  await client.connectAndDiscover();
  try {
    await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag,25_000_000);
    await client.selectTargetCore(0);
    chip = 'hpm6750';
    for (flags of [0,3,4,8]) {
      await assert.rejects(client.selectTargetCore(1), /unavailable/);
      assert.equal(client.getActiveCoreIndex(),0);
    }
    flags = 2;
    assert.equal((await client.selectTargetCore(1))?.running,true);
    assert.equal(client.getActiveCoreIndex(),1);
    assert.deepEqual(prepare,[false,false,true,true,true,true,true]);
  } finally { await client.close(); }
});

test('RV32 instruction capture uses capabilities and window sizes independently of profile, IDCODE and hart', async () => {
  const transport = new ProbeXTauriUsbTransport();
  const client = new ProbeXSessionClient(transport, callbacks);
  const session = {
    activeTransport: { arch: 'RISCV_RV32', idcodeOrDpidr: 0x12345679 },
    firmware: { profileId: 99 }, hello: { probePayloadMax: 512 },
    limits: { reqMax: 128, respMax: 254 }, streaming: false,
  };
  const caps = { caps0: (1 << 6) | (1 << 17) | (1 << 18), caps1: 0 };
  Object.assign(transport, { sessionId: 42 });
  Object.assign(client, { session, activeCoreIndex: 3, rvCaps: caps });
  client.setWireLoggingEnabled(false);
  assert.equal(client.canPipelineSteps(), true);
  let calls = 0;
  transport.capture = async (_, __, plan) => {
    calls++;
    assert.deepEqual(plan?.instruction, { hart: 3, memory: undefined, stack: false });
    assert.deepEqual(plan?.watches, []);
    throw Error('lost receipt');
  };
  await assert.rejects(client.tryObCapture('step', undefined, {repeat: 1, watches: [[0x80000,4]]}), /lost receipt/);
  assert.equal(calls, 1);
  for (const bit of [6, 17, 18]) {
    caps.caps0 ^= 1 << bit;
    assert.equal(client.canPipelineSteps(), false);
    caps.caps0 ^= 1 << bit;
  }
  session.limits.reqMax--;
  assert.equal(client.canPipelineSteps(), false);
  session.limits.reqMax++;
  session.limits.respMax--;
  assert.equal(client.canPipelineSteps(), false);
  session.limits.respMax++;
  session.streaming = true;
  assert.equal(client.canPipelineSteps(), false);
  session.streaming = false;
  client.setWireLoggingEnabled(true);
  assert.equal(client.canPipelineSteps(), false);
});

import { targetProfile, supportsSwo } from '../src/engine/targetProfile';
import { freeRtosAbi, savedFrameAbi } from '../src/engine/rtosAbi';
import { rvCapabilities } from '../src/engine/rvCapabilities';
import { initPresets, runTargetInitScript } from '../src/engine/initScriptRunner';
import { resolveBuiltinFlashDriver } from '../src/engine/flashProgrammer';

test('profile aliases share memory only, and cannot opt into flash or ROM startup', () => {
  assert.equal(targetProfile('HPM6750').release,'rom-park-v1');
  assert.equal(targetProfile('HPM6750').loader,'xpi-v1');
  assert.equal(targetProfile('hpm6280').rtosAbi,'andes-rv32');
  assert.equal(targetProfile('hpm6450xvmx').loader,'xpi-v1');
  assert.equal(targetProfile('hpm6450').loader,'xpi-v1');
  assert.equal(targetProfile('hpm6750xanx').xpiBanks?.[0]?.opt1, 0x10e);
  assert.deepEqual(targetProfile('hpm6499'),{memory:'hpm6750xvmx'});
  assert.equal(targetProfile('hpm6499').loader,undefined);
  assert.equal(targetProfile('hpm6400').loader,'xpi-v1');
  assert.equal(targetProfile('hpm5100evk').release,undefined);
  assert.equal(resolveBuiltinFlashDriver('unknown-stm32f4'), null);
  assert.equal(targetProfile('constructor').memory,undefined);
});

test('SWO requires a matching target and link, unsupported scripts fail before any side effect', async () => {
  assert.equal(supportsSwo('stm32f407vg','ARM_CORTEX_M'),true);
  assert.equal(supportsSwo('stm32f407vg','RISCV_RV32'),false);
  assert.equal(supportsSwo('hpm6750','ARM_CORTEX_M'),false);
  assert.equal(supportsSwo('rp2040'),false);
  assert.ok(initPresets('stm32f407vg').some(p=>/swo /i.test(p.script)));
  assert.ok(initPresets('hpm6750').every(p=>!/(stm32|swo)/i.test(p.script)));
  const fail = async (): Promise<never> => assert.fail('unexpected hardware access');
  const results = await runTargetInitScript('write32 4 8\n  SwO 1000 10', {
    read32:fail, write32:fail, halt:fail, reset:fail, selectCore:fail,
  });
  assert.equal(results.length,1);
  assert.equal(results[0]!.lineNo,2);
  assert.equal(results[0]!.ok,false);
});

test('RV32 native capture is negotiated per operation without probe model checks', () => {
  const transport = new ProbeXTauriUsbTransport();
  Object.assign(transport,{sessionId:45});
  let chip = 'hpm6400';
  const c = new ProbeXSessionClient(transport,{...callbacks,targetChipId:()=>chip});
  const caps = {caps0:(1<<6)|(1<<17)|(1<<18), caps1:(1<<28)|(1<<23)|(1<<1)};
  const session = {activeTransport:{arch:'RISCV_RV32',idcodeOrDpidr:0x12345},firmware:{profileId:99},
    limits:{reqMax:128,respMax:256},hello:{probePayloadMax:512}};
  Object.assign(c,{session,rvCaps:caps});
  c.setWireLoggingEnabled(false);
  assert.equal(c.supportsCapture('step'),true);
  assert.equal(c.supportsCapture('reset'),false);
  assert.equal(rvCapabilities(caps,0).triggers,false);
  assert.equal(rvCapabilities(caps,14).triggers,true);
  chip='unknown';
  assert.equal(c.supportsCapture('step'),false);
  chip='hpm5100evk';
  assert.equal(c.supportsCapture('reset'),true);
  caps.caps1 &= ~(1<<1);
  assert.equal(c.supportsCapture('reset'),false);
  session.limits.respMax--;
  assert.equal(c.supportsCapture('step'),false);
});

test('FreeRTOS ABI uses DWARF offsets and rejects incompatible lists and unqualified restore ports', () => {
  const fields = ['pxTopOfStack','uxPriority','pxStack','pcTaskName'].map((name,i)=>({
    name,offset:[0,52,56,60][i]!,byteSize:i===3?24:4,kind:'uint' as const,typeName:'test',
  }));
  const tcb = {name:'TCB_t',kind:'struct' as const,byteSize:120,fields};
  const layout = freeRtosAbi({dwarfTypes:{TCB_t:tcb}});
  assert.equal(layout?.size,84);
  assert.equal(layout?.priority,52);
  assert.equal(freeRtosAbi({dwarfTypes:{TCB_t:tcb,List_t:{...tcb,byteSize:24}}}),undefined);
  const elf = buildRiscvRv32gcbDemoElf();
  const port = {...elf,symbols:[{...elf.symbols[0]!,name:'freertos_restore_context_from_stack',sectionIndex:1}]};
  assert.equal(savedFrameAbi('hpm6750','freertos',port)?.size,132);
  assert.equal(savedFrameAbi('hpm6750','freertos',elf),undefined);
  assert.equal(savedFrameAbi('esp32c3','freertos',port),undefined);
});

test('compatibility source stepping distinguishes into, over and a non-link jump', async () => {
  const elf = buildRiscvRv32gcbDemoElf();
  const client = new ProbeXSessionClient(new ProbeXTauriUsbTransport(),callbacks);
  let steps=0;
  client.step = async () => ({pc:++steps===1 ? 0x104 : 0x200});
  client.runToTemporaryBreakpoint = async pc=>({pc});
  const inst = {...elf.instructions[0]!,address:0x100,size:4 as const,sourceFile:'caller.c',sourceLine:9,mnemonic:'auipc'};
  const call = {...inst,address:0x104,mnemonic:'jalr',operands:'ra,0(ra)'};
  const image = {...elf,nativeImageId:undefined,instructions:[inst,call]};
  assert.equal((await client.stepSourceOver(image,0x100,false,true)).pc,0x200);
  assert.equal((await client.stepSourceOver(image,0x104,false,false)).pc,0x108);
  assert.equal((await client.stepSourceOver({...image,instructions:[{...call,operands:'x0,0(ra)'}]},0x104)).pc,0x200);
});

import { deviceCapabilities } from '../src/engine/deviceCapabilities';
import { supportedTargets } from '../src/engine/platform';
import { regionsFor } from '../src/engine/targetRegions';

test('target capability intersection follows the attached link, not a debugger model', () => {
  const rv = rvCapabilities({caps0:(1<<6)|(1<<11)|(1<<30),caps1:(1<<1)|(1<<3)|(1<<12)});
  const activeTransport = {
    arch:'RISCV_RV32' as const, kind:ProbeXDebugTransportKind.RiscvJtag, name:'JTAG',
    clockHz:25000000, generation:1, idcodeOrDpidr:0x1000563d, rv
  };
  const session = {link:'tauri-usb' as const, activeTransport, streaming:false};
  const board = deviceCapabilities('hpm5100evk',session);
  assert.ok(board.canDownload && board.liveWatch && board.gdb && board.periodic && board.progbuf);
  assert.ok(!board.swo && !board.switchCore);
  assert.equal(board.gdbFlash, false, 'missing Program Buffer method');
  for (const id of ['hpm5100evk', 'hpm5301evklite', 'hpm5300evk', 'hpm6300evk', 'hpm6800evk', 'hpm6750evk']) {
    const caps = deviceCapabilities(id, { ...session, activeTransport: {
      ...activeTransport, idcodeOrDpidr: targetProfile(id).idcode!, rv: { ...rv, progbufMethod: true },
    } });
    assert.equal(caps.gdbFlash, true, id);
    assert.equal(caps.gdbFlashExperimental, id !== 'hpm5100evk', id);
  }
  assert.equal(deviceCapabilities('hpm5151',session).canDownload,true);
  assert.equal(deviceCapabilities('hpm5100evk',session,1).canDownload,false);
  assert.equal(deviceCapabilities('hpm5100evk',{...session,streaming:true}).canDownload,false);
  assert.equal(deviceCapabilities('hpm5100evk',{...session,link:'virtual-v2'}).canDownload,false);
  assert.equal(deviceCapabilities('hpm6750evk2',session).switchCore,true);
  assert.equal(deviceCapabilities('hpm6750evk2',{...session,streaming:true}).switchCore,false);
  assert.equal(deviceCapabilities('hpm6750evkmini',{...session,activeTransport:{...activeTransport,
    kind:ProbeXDebugTransportKind.RiscvCjtag}}).attached,false);
  assert.equal(deviceCapabilities('hpm5100evk',{...session,activeTransport:{...activeTransport,
    idcodeOrDpidr:1}}).canDownload,false);
  assert.equal(deviceCapabilities('hpm5100evk',null).runControl,false);
  assert.equal(deviceCapabilities('hpm5100evk',{...session,activeTransport:null}).liveWatch,false);
  assert.equal(deviceCapabilities('stm32f407vg',session).attached,false);
  rv.fenceI=false;
  assert.equal(deviceCapabilities('hpm5100evk',session).canDownload,false);
  activeTransport.rv=rvCapabilities({caps0:(1<<8)|(1<<6),caps1:0});
  const limited = deviceCapabilities('hpm5100evk',session);
  assert.ok(limited.runControl && !limited.liveWatch && !limited.periodic && !limited.reset && !limited.canDownload);
  assert.equal(deviceCapabilities('hpm6750',session).reset,true);
});

test('all HPMicro catalog chips and boards are supported with unified target profiles', () => {
  const rv = rvCapabilities({caps0:(1<<6)|(1<<11)|(1<<30),caps1:(1<<1)|(1<<3)|(1<<12)|(1<<15)|(1<<21)});
  const activeTransport = {
    arch:'RISCV_RV32' as const, kind:ProbeXDebugTransportKind.RiscvJtag, name:'JTAG',
    clockHz:25000000, generation:1, idcodeOrDpidr:0x1000563d, rv
  };
  const session = {link:'tauri-usb' as const, activeTransport, streaming:false};
  const targets = supportedTargets.filter(t => t.vendor === 'HPMicro');
  const chips = targets.filter(t => t.category === 'chip');
  const boards = targets.filter(t => t.category === 'board');
  assert.equal(chips.length, 69);
  assert.equal(boards.length, 12);
  for (const chip of chips) {
    const profile = targetProfile(chip.id);
    assert.equal(profile.rtosAbi, 'andes-rv32', chip.id);
    assert.ok(profile.memory, chip.id);
    assert.ok(regionsFor(chip.id)?.length, chip.id);
    assert.equal(profile.loader, 'xpi-v1', chip.id);
    assert.ok(profile.xpiBanks?.length, chip.id);
  }
  for (const board of boards) {
    const profile = targetProfile(board.id);
    assert.equal(profile.loader, 'xpi-v1', board.id);
    assert.ok(profile.xpiBanks?.length, board.id);
  }
  for (const target of targets) {
    const caps = deviceCapabilities(target.id, session);
    assert.ok(caps.attached && caps.runControl && caps.reset, target.id);
    assert.ok(caps.rtos && caps.gdb && caps.systemView, target.id);
    const web = deviceCapabilities(target.id, {...session, link: "webusb"});
    assert.deepEqual(web, {...caps, gdb: false, gdbFlash: false, gdbFlashExperimental: false}, target.id);
    assert.equal(deviceCapabilities(target.id, {...session, link: "virtual-v2"}).systemView, false);
    assert.ok(caps.canDownload, target.id);
  }
  assert.equal(deviceCapabilities('hpm6e00evk',session).switchCore,true);
  assert.equal(deviceCapabilities('hpm5300evk',session).switchCore,false);
});

test('RTT descriptor reads, upload, download and periodic sampling negotiate independently', () => {
  const upload = 1 << 15;
  const download = 1 << 21;
  const sbaOnly = 1 << 30;
  const flags = (caps0: number, caps1: number) => {
    const {rttRead,rttWrite,periodic} = rvCapabilities({caps0,caps1});
    return [rttRead,rttWrite,periodic];
  };
  assert.deepEqual(flags(1 << 8, upload | download), [false,false,false]);
  assert.deepEqual(flags(sbaOnly, upload), [true,false,false]);
  assert.deepEqual(flags(sbaOnly, download), [false,true,false]);
  assert.deepEqual(flags(0, 1 << 3), [false,false,true]);
  assert.deepEqual(flags(sbaOnly, upload | download), [true,true,false]);
});

test('secondary-hart RunTo never replays a cancellation or an ambiguous cleanup', async () => {
  const transport = new ProbeXTauriUsbTransport();
  Object.assign(transport, { sessionId: 45 });
  const client = new ProbeXSessionClient(transport, {...callbacks, targetChipId: () => 'hpm6750'});
  Object.assign(client, {
    activeCoreIndex: 1,
    rvCaps: { caps0: (1<<6)|(1<<17)|(1<<18), caps1: (1<<28)|(1<<23) },
    session: { activeTransport: { arch:'RISCV_RV32' }, nativeCaps: { rv32Actions:14 },
      limits:{reqMax:128,respMax:256}, hello:{probePayloadMax:512} },
  });
  let calls = 0;
  client.installBreakpoint = async () => assert.fail('must not replay through compatibility path');
  transport.capture = async (action, point, plan) => {
    assert.equal(action, 'runTo');
    assert.equal(plan?.run_hart, 1);
    assert.equal(point?.address, 0x10000);
    if (++calls === 1) return null;
    throw Error('TEMPORARY_CLEANUP_REQUIRED: missing receipt');
  };
  await assert.rejects(client.runToTemporaryBreakpoint(0x10000, 9), /cancelled/);
  await assert.rejects(client.runToTemporaryBreakpoint(0x10000, 9), /reconnect/);
  assert.equal(client.getSession()?.reconnectRequired, true);
  await assert.rejects(client.runToTemporaryBreakpoint(0x10000, 9), /reconnect/);
  assert.equal(calls, 2);
});

test('compatibility RunTo cancels at HALT and never hides failed comparator removal', async () => {
  const client = new ProbeXSessionClient(new ProbeXTauriUsbTransport(), callbacks);
  Object.assign(client, {session:{activeTransport:{arch:'RISCV_RV32'}}});
  let removals = 0;
  client.installBreakpoint = async () => {};
  client.resume = async () => {};
  client.removeBreakpoint = async () => { removals++; };
  client.pollTargetHalted = async () => {
    await client.tryObCapture('halt');
    return {halted:true, pc:4};
  };
  await assert.rejects(client.runToTemporaryBreakpoint(4, 1), /cancelled/);
  assert.equal(removals, 1);
  client.pollTargetHalted = async () => ({halted:true, pc:4});
  client.removeBreakpoint = async () => { throw Error('lost receipt'); };
  await assert.rejects(client.runToTemporaryBreakpoint(4, 1), /reconnect/);
  assert.equal(client.getSession()?.reconnectRequired, true);
});

import { createRttPoll } from '../src/engine/rttPoll';

test('waveform wrap drops absent channels in the raw ring and exported samples', () => {
  const ring = new WaveformRingBuffer(2);
  ring.push(0, 0, { a: 11, b: 22 });
  ring.push(1, 1, { a: 33 });
  ring.push(2, 2, { b: 0 });
  assert.ok(Number.isNaN(ring.getValueAt(1, 'a')));
  assert.ok(Number.isNaN(ring.getChannelArray('a')![0]));
  assert.equal(ring.getValueAt(0, 'a'), 33);
  ring.push(3, 3, {});
  assert.deepEqual(ring.exportWindowSlice(0, 2, ['a', 'b']).map(v => v.values), [{b: 0}, {}]);
});

test('RTT effect replacement cannot publish old data or overlap a pending read', async () => {
  let finish!: (data: string) => void;
  const calls: number[] = [];
  const output: string[] = [];
  const client = { async pollRttUp(_addr: number, channel = 0) {
    calls.push(channel);
    if (!channel) return new Promise<string>(resolve => { finish = resolve; });
    return 'live';
  }};
  const start = (channel: number) => createRttPoll(client, 4, channel, () => true, text => output.push(text));
  const old = start(0);
  const pending = old.tick();
  old.stop();
  const next = start(1);
  await next.tick();
  assert.deepEqual(calls, [0]);
  finish('late');
  await pending;
  await old.tick();
  await next.tick();
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(output, ['live']);
});

test('cancelled RTT descriptor lookup never consumes target ring data', async () => {
  const client = new ProbeXSessionClient(new ProbeXTauriUsbTransport(), {...callbacks, targetChipId: () => 'hpm6750'});
  Object.assign(client, {session:{activeTransport:{arch:'RISCV_RV32', rv:{rttRead:true}}}});
  let reads = 0, consumes = 0;
  const poll = createRttPoll(client, 0x80100, 0, () => true, () => assert.fail('stale data'));
  client.readSba = async () => {
    const bytes = new Uint8Array(24);
    if (++reads === 1) {
      bytes.set(new TextEncoder().encode('SEGGER RTT'));
      bytes[16] = 1;
    } else {
      new DataView(bytes.buffer).setUint32(4, 0x80200, true);
      bytes[8] = 64;
      poll.stop();
    }
    return bytes;
  };
  client.request = async () => { consumes++; throw Error('unexpected ring read'); };
  await poll.tick();
  assert.equal(reads, 2);
  assert.equal(consumes, 0);
});

test('WebUSB identifies the claimed serial and closes a stalled session once', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const reads: ((res: {status:string; data?:DataView}) => void)[] = [];
  const writes: number[] = [];
  const closed: string[] = [];
  let releases = 0;
  const device = {
    productName: 'ProbeX OB', serialNumber: 'PXOB-TEST',
    configuration: {interfaces:[]}, async open() {}, async claimInterface() {},
    async releaseInterface() { releases++; }, async close() {},
    transferIn: () => new Promise(resolve => reads.push(resolve)),
    async transferOut(_endpoint: number, data: Uint8Array) {
      writes.push(data.byteLength);
      return {status: data.byteLength ? 'ok' : 'stall', bytesWritten:data.byteLength};
    },
  };
  Object.defineProperty(globalThis, 'navigator', {configurable:true, value:{usb:{requestDevice:async () => device}}});
  const transport = new ProbeXWebUsbTransport();
  const client = new ProbeXSessionClient(transport, {...callbacks, onDisconnected: reason => closed.push(String(reason))});
  try {
    const opening = client.connectAndDiscover();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(transport.label, 'ProbeX OB · PXOB-TEST (WebUSB 34B7:8003)');
    assert.equal(writes.length, 1);
    reads.shift()!({status:'stall'});
    await assert.rejects(opening, /Bulk IN: stall/);
    assert.equal(client.isConnected(), false);
    assert.equal(client.getSession(), null);
    const frames: number[] = [];
    const reopen = () => transport.open(bytes => frames.push(bytes[0]!), reason => closed.push(String(reason)));
    await reopen();
    await assert.rejects(transport.sendFrame(new Uint8Array(512)), /Bulk OUT: stall/);
    assert.deepEqual(writes.slice(-2), [512, 0]);
    assert.equal(transport.isOpen(), false);
    await reopen();
    reads.shift()!({status:'stall'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(transport.isOpen(), true);
    assert.equal(reads.length, 1);
    await transport.close();
    reads.shift()!({status:'ok', data:new DataView(Uint8Array.of(42).buffer)});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(frames, []);
    assert.deepEqual(closed, ['WebUSB Bulk IN: stall', 'WebUSB Bulk OUT: stall']);
    assert.equal(releases, 3);
  } finally {
    await transport.close();
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('stop diagnostics separate handler CSRs from historical records and system SP', async () => {
  const { inspectStop } = await import('../src/engine/stopDiagnostics');
  const elf = {
    ...emptyElf,
    header: {...emptyElf.header, architecture: 'RISCV_RV32' as const},
    symbols: [{ name:'platform_exception_handler', type:'FUNC' as const, value:128, size:16,
      index:1, sectionIndex:1, sectionName:'.text', bind:'GLOBAL' as const }],
  };
  const active = {id:'t', tcbAddr:4096, name:'worker', stackBase:5000, stackSize:200};
  const inspect = (pc:number, mcause:number, sp:number) => {
    const regs = {mcause, mepc:100, mtval:1, mtvec:64, mie:0, mip:0, mstatus:0, x2:sp, x1:0};
    const registers = Object.entries(regs).map(([name,value]) =>
      ({name,value,prevValue:value,changed:false,readOnly:true,group:'core' as const}));
    return inspectStop(elf, {pc,registers}, null, null, {active});
  };
  const trap = inspect(130, 7, 2000);
  assert.equal(trap.fault.site?.pc, 100);
  assert.equal(trap.report?.riscvRegs?.savedContext.a0, undefined);
  assert.equal(trap.diagnosis.stackMarginBytes, null);
  assert.deepEqual(trap.diagnosis.findings.map(f => f.code), ['exception']);
  assert.equal(inspect(144, 7, 5100).fault.state, 'unconfirmed_record');
  assert.equal(inspect(130, 0x80000007, 2000).fault.state, 'interrupt_record');
  assert.equal(inspect(130, 11, 2000).report, undefined);
  assert.equal(inspect(144, 0, 5100).diagnosis.status, 'incomplete');
  assert.equal(inspect(144, 0, 4950).diagnosis.stackMarginBytes, -50);
  assert.equal(inspect(144, 0, 4950).diagnosis.findings[0]!.code, 'sp_outside_task_stack');
});

test('Desktop close waits for temporary trigger removal even after cancellation was requested', async () => {
  const transport = new ProbeXTauriUsbTransport();
  const calls: string[] = [];
  let finish!: () => void;
  const receipt = new Promise<void>(resolve => { finish = resolve; });
  Object.assign(transport, { openFlag: true, sessionId: 5, internals: {
    invoke: async (cmd: string) => {
      calls.push(cmd);
      if (cmd === 'probex_ob_capture') {
        await receipt;
        throw Error('Temporary run cancelled');
      }
    },
  } });
  const run = assert.rejects(transport.capture('runTo', {address:0x2000,id:1}), /cancelled/);
  transport.cancelMonitor();
  const closing = transport.close();
  await Promise.resolve();
  assert.deepEqual(calls, ['probex_ob_capture','probex_cancel_monitor']);
  finish();
  await Promise.all([closing,run]);
  assert.equal(calls.at(-1),'probex_v2_close');
});

test('native halt and reset omit the step plan rejected by the Rust executor', async () => {
  const transport = new ProbeXTauriUsbTransport();
  const client = new ProbeXSessionClient(transport, callbacks);
  Object.assign(client, { session: {}, supportsCapture: () => true });
  transport.capture = async (_action, _point, plan) => {
    assert.equal(plan, undefined);
    throw Error('dispatch verified');
  };
  for (const action of ['halt', 'reset'] as const) {
    await assert.rejects(client.tryObCapture(action), /dispatch verified/);
  }
});

test('Step Out rejects missing, sentinel and self returns without stepping', async () => {
  const client = new ProbeXSessionClient(new ProbeXTauriUsbTransport(), callbacks);
  client.step = async () => { throw Error('unexpected single step'); };
  client.runToTemporaryBreakpoint = async pc => ({ pc });
  for (const address of [0, 1, 0xffffffff, 0x101]) {
    await assert.rejects(client.stepSourceOut(address, false, undefined, 0x100), /reliable caller/);
  }
  assert.equal((await client.stepSourceOut(0x205)).pc, 0x204);
});

test('FreeRTOS on a separate ISR stack keeps the interrupted task saved PC and SP', async () => {
  const elf = buildRiscvRv32gcbDemoElf();
  const image = { ...elf, nativeImageId: undefined,
    symbols: ['freertos_restore_context_from_stack', 'xISRStackTop'].map(name =>
      ({ ...elf.symbols[0]!, name, sectionIndex: 1 })),
    sections: [
      { ...elf.sections[0]!, name: '.stack', addr: 0x206000, size: 0x1000, flags: 3 },
      { ...elf.sections[0]!, name: '.text', addr: 0x80001000, size: 0x1000, flags: 6 },
    ],
  };
  const reader = { chip: 'hpm5100evk', hart: 0, async readMemory(addr: number, length: number) {
    const bytes = new Uint8Array(length);
    if (addr === 0x201100) new DataView(bytes.buffer).setUint32(0, 0x80001048, true);
    return bytes;
  }} as import('../src/engine/hardwareRtosParser').HaltedTaskReader;
  for (const isr of [true, false]) {
    const snapshot = { kernel: 'freertos', activeTaskId: 'a', tasks: [
      { id: 'a', state: 'Running', stackBase: 0x201000, stackSize: 0, sp: 0x201100 },
    ] } as import('../src/types/debugger').RtosSnapshot;
    const sp = isr ? 0x206800 : 0x201200;
    await readPausedContexts(reader, image, snapshot, { x2: sp }, 0x80001080);
    const task = snapshot.tasks[0]!;
    assert.equal(task.state, isr ? 'Interrupted' : 'Running');
    assert.equal(snapshot.activeTaskId, isr ? '' : 'a');
    assert.equal(task.pc, isr ? 0x80001048 : 0x80001080);
    assert.equal(task.sp, isr ? 0x201100 + 132 : sp);
  }
});

for (const kernel of ['zephyr', 'nuttx'] as const) {
  test(kernel + ' resolves current and saved RV32 contexts from exported offsets', async () => {
    const z = kernel === 'zephyr';
    const base = 0x200000, a = base + 0x100, b = base + 0x200;
    const ram = new Uint8Array(4096);
    const data = new Uint8Array(160);
    const view = new DataView(data.buffer);
    const put = (addr: number, value: number) => new DataView(ram.buffer).setUint32(addr - base, value, true);
    const fields: [string, number, number][] = z
      ? [['_kernel',base,64],['_kernel_thread_info_offsets',0x80000000,40]]
      : [['g_running_tasks',base,4],['g_npidhash',base+4,4],['g_pidhash',base+8,4],
          ['g_tcbinfo',0x80000000,24],['g_reg_offs',0x80000040,66]];
    if (z) {
      [1,20,28,0,4,8,9,10,16,32].forEach((v,i) => view.setUint32(i*4,v,true));
      put(base+20,a); put(base+28,b); put(b+4,a);
      put(b+16,base+0x600); put(b+20,0x80001010);
      ram[b-base+10] = 255;
      ram[b-base+8] = 128;
    } else {
      [0,8,10,32,16,20,24,33].forEach((v,i) => view.setUint16(i*2,v,true));
      view.setUint32(16,0x80000040,true);
      for (const i of [1,2,8,32]) view.setUint16(64+2*i,i*4,true);
      put(base,a); put(base+4,4); put(base+8,base+64);
      put(base+64,a); put(base+72,b); put(base+76,a);
      put(b+16,base+0x500); put(b+20,512); put(b+24,base+0x500);
      put(base+0x508,base+0x600); put(base+0x580,0x80001010);
      ram[b-base+8] = 2;
    }
    ram.set(new TextEncoder().encode('active'),a-base+32);
    ram.set(new TextEncoder().encode('saved'),b-base+32);
    const reader = Object.assign({
      isConnected: () => true, getSession: () => ({activeTransport:{}}),
      readMemory: async (addr: number, n: number) => {
        assert.ok(addr >= base && addr+n <= base+ram.length);
        return ram.slice(addr-base,addr-base+n);
      },
    } as unknown as ProbeXSessionClient, {chip:'hpm5100evk',hart:0});
    const elf = {...emptyElf,
      sections: [{index:1,addr:0x80000000,data,flags:2,size:data.length},
        {index:2,addr:0x80001000,data:new Uint8Array(64),flags:6,size:64}] as typeof emptyElf.sections,
      symbols: fields.map(([name,value,size],index) => ({name,value,size,index,
        type:'OBJECT' as const, bind:'GLOBAL' as const, sectionIndex:1,sectionName:'.rodata'})),
    };
    const snap = await readHardwareRtosSnapshot(reader,elf);
    assert.ok(snap);
    assert.equal(snap.kernel,kernel);
    assert.equal(snap.currentTaskPointerAddress,base+(z?20:0));
    assert.deepEqual(snap.tasks.map(t=>t.name),['active','saved']);
    assert.equal(snap.tasks[1]!.state,'Ready');
    assert.equal(snap.tasks[1]!.pc,0x80001010);
    assert.equal(snap.tasks[1]!.sp,base+0x600);
    if (z) assert.equal(snap.tasks[1]!.priority,-1);
    await readPausedContexts(reader,elf,snap,{x2:base+0x800,x1:0x80001020},0x80001008);
    assert.equal(snap.tasks[0]!.pc,0x80001008);
    assert.equal(snap.tasks[1]!.stackFrames[0]!.address,0x80001010);
    if (z) put(a+4,b);
    else put(base+72,0xf0000000);
    const evidence: {partial?: boolean} = {};
    assert.ok(await readHardwareRtosSnapshot(reader,elf,evidence));
    assert.equal(evidence.partial,true);
    assert.equal(await readHardwareRtosSnapshot(reader,{...elf,sections:[]}),null);
    put(base+(z?20:0),0xf0000000);
    assert.equal(await readHardwareRtosSnapshot(reader,elf),null);
  });
}

test('production session enforces the HPMicro transport policy even on a virtual link', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const client = new ProbeXSessionClient(transport, { ...callbacks, targetChipId: () => 'hpm5100evk' });
  try {
    await client.connectAndDiscover();
    await assert.rejects(client.attachTransport(ProbeXDebugTransportKind.ArmSwd, 10_000_000), /HPMicro/);
    await assert.rejects(client.request(ProbeXTunnel.ArmCoreSight, 1), /不支持/);
  } finally {
    await client.close();
  }
});

test('session routes out-of-order replies by tag and rejects outstanding requests on close', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const open = transport.open.bind(transport);
  let receive!: (data: Uint8Array) => void;
  transport.open = async rx => { receive = rx; await open(rx); };
  const client = new VirtualSession(transport, callbacks);
  await client.connectAndDiscover();
  const sent: NonNullable<ReturnType<typeof decodeProbeXFrame>>[] = [];
  transport.sendFrame = async raw => { sent.push(decodeProbeXFrame(raw)!); };
  const request = () => client.request(ProbeXTunnel.Control, ProbeXControlOp.GET_LIMITS);
  const pending = Promise.all([request(), request()]);
  assert.notEqual(sent[0]!.tag, sent[1]!.tag);
  for (const index of [1, 0]) {
    receive(encodeProbeXFrame({ ...sent[index]!, flags: ProbeXFlags.RESP, payload: Uint8Array.of(index) }));
  }
  assert.deepEqual((await pending).map(frame => frame.payload[0]), [0, 1]);
  const closed = assert.rejects(request(), /Client closed/);
  await client.close();
  await closed;
  assert.equal(client.getSession(), null);
});

test('periodic capture rolls back the stream tag and session after a failed send', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const errors: string[] = [];
  const client = new VirtualSession(transport, { ...callbacks, onSamplingError: error => errors.push(error) });
  await client.connectAndDiscover();
  await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 10_000_000);
  const send = transport.sendFrame.bind(transport);
  transport.sendFrame = async () => { throw Error('capture failed'); };
  try {
    await assert.rejects(client.startPeriodicSampling([{ addr: 0x80000, bytes: 4 }]), /capture failed/);
    assert.equal(client.getActiveStreamTag(), null);
    assert.equal(client.getSession()?.streaming, false);
    assert.deepEqual(errors, ['Error: capture failed']);
  } finally {
    transport.sendFrame = send;
    await client.close();
  }
});

test('periodic stop cancels the RISC-V stream and restores transport read depth', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const streamingDepth: boolean[] = [];
  Object.assign(transport, { setStreaming: (on: boolean) => { streamingDepth.push(on); } });
  const send = transport.sendFrame.bind(transport);
  const open = transport.open.bind(transport);
  let receive!: (data: Uint8Array) => void;
  transport.open = async rx => { receive = rx; await open(rx); };
  const client = new VirtualSession(transport, callbacks);
  await client.connectAndDiscover();
  await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 10_000_000);
  const sent: NonNullable<ReturnType<typeof decodeProbeXFrame>>[] = [];
  transport.sendFrame = async raw => {
    const frame = decodeProbeXFrame(raw)!;
    sent.push(frame);
    if (frame.tunnelId === ProbeXTunnel.RiscvDebug && frame.opcode === ProbeXRiscvOp.CANCEL_MEMORY_STREAM) {
      receive(encodeProbeXFrame({ ...frame, flags: ProbeXFlags.RESP, payload: new Uint8Array(0) }));
      return;
    }
    return send(raw);
  };
  try {
    await client.startPeriodicSampling([{ addr: 0x80000, bytes: 4 }]);
    assert.equal(client.getSession()?.streaming, true);
    assert.equal(streamingDepth.at(-1), true);
    sent.length = 0;
    await client.stopPeriodicSampling();
    assert.deepEqual(
      sent.map(frame => [frame.tunnelId, frame.opcode]),
      [[ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.CANCEL_MEMORY_STREAM]],
    );
    assert.equal(client.getSession()?.streaming, false);
    assert.equal(client.getActiveStreamTag(), null);
    assert.equal(streamingDepth.at(-1), false);
  } finally {
    await client.close();
  }
});

test('HPM6E00 and catalogued HPM53/5E/62/63/68/6E/6P families use NDM reset and RESET_HART UNAVAILABLE falls back cleanly', async () => {
  const { ProbeXResponseError } = await import('../src/engine/session/requestQueue');
  for (const id of ['hpm5100evk', 'hpm5300evk', 'hpm5e00evk', 'hpm6200evk', 'hpm6300evk', 'hpm6800evk', 'hpm6e00evk', 'hpm6p00evk']) {
    assert.equal(targetProfile(id).reset, 'ndm', id);
  }

  let resetTxCalled = 0;
  const fakeTransport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const client = new ProbeXSessionClient(fakeTransport, {
    ...callbacks,
    targetChipId: () => 'hpm6400',
  });
  Object.assign(client, {
    session: {
      activeTransport: { arch: 'RISCV_RV32', kind: ProbeXDebugTransportKind.RiscvJtag, clockHz: 10_000_000 },
      limits: { reqMax: 128, respMax: 256 },
      hello: { probePayloadMax: 512 },
    },
    rvCaps: { caps0: 1 << 8, caps1: 1 << 1 },
    resetRv32System: async (halt: boolean) => {
      assert.equal(halt, true);
      resetTxCalled++;
    },
    readDpc: async () => 0x00003cd4,
  });
  client.request = async (_tunnel, opcode) => {
    if (opcode === ProbeXRiscvOp.RESET_HART) {
      throw new ProbeXResponseError({
        flags: ProbeXFlags.RESP,
        tunnelId: ProbeXTunnel.RiscvDebug,
        opcode,
        aux: ProbeXStatus.UNAVAILABLE,
        tag: 1,
        payload: new Uint8Array(),
      });
    }
    throw Error(`Unexpected opcode ${opcode}`);
  };
  const halted = await client.resetHalt();
  assert.equal(resetTxCalled, 1);
  assert.equal(halted.pc, 0x00003cd4);
});

test('WebUSB transport pipelines 64 ordered Bulk IN transfers only while streaming', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const reads: Array<(res: {status: string; data?: DataView}) => void> = [];
  const frames: number[] = [];
  const device = {
    vendorId: 0x34b7,
    productId: 0x8003,
    opened: true,
    configuration: { interfaces: [{ interfaceNumber: 0, alternate: { endpoints: [{ direction: 'out', endpointNumber: 2, packetSize: 512 }] } }] },
    open: async () => undefined,
    close: async () => undefined,
    selectConfiguration: async () => undefined,
    claimInterface: async () => undefined,
    releaseInterface: async () => undefined,
    transferIn: () => new Promise(resolve => reads.push(resolve)),
    transferOut: async () => ({ status: 'ok', bytesWritten: 0 }),
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { usb: { requestDevice: async () => device } } });
  const transport = new ProbeXWebUsbTransport();
  try {
    await transport.open(bytes => frames.push(bytes[0]!), () => undefined);
    assert.equal(reads.length, 1);

    transport.setStreaming(true);
    assert.equal(reads.length, 64);

    // Resolve transfer #1 out of order before transfer #0; delivery must stay strictly FIFO.
    const r0 = reads.shift()!;
    const r1 = reads.shift()!;
    r1({ status: 'ok', data: new DataView(Uint8Array.of(22).buffer) });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(frames, []);

    r0({ status: 'ok', data: new DataView(Uint8Array.of(11).buffer) });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(frames, [11, 22]);
    assert.equal(reads.length, 64);

    transport.setStreaming(false);
    while (reads.length > 1) {
      reads.shift()!({ status: 'ok', data: new DataView(Uint8Array.of(0).buffer) });
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(reads.length, 1);
  } finally {
    await transport.close();
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('WebUSB never prompts or opens another probe when a selected serial is missing or ambiguous', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let prompts = 0, opens = 0;
  const device = (serialNumber: string) => ({ serialNumber, vendorId: 0x34b7, productId: 0x8003,
    open: async () => { opens++; throw Error('stop before claiming USB'); } });
  let granted = [device('B')];
  const usb = { getDevices: async () => granted, requestDevice: async () => { prompts++; return device('B'); } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { usb } });
  try {
    const open = () => new ProbeXWebUsbTransport('A').open(() => {}, () => {});
    await assert.rejects(open, /ProbeX.*A/);
    granted = [device('A'), device('A')];
    await assert.rejects(open, /ProbeX.*A/);
    assert.equal(opens, 0);
    granted = [device('A')];
    await assert.rejects(open, /stop before claiming USB/);
    assert.equal(opens, 1);
    assert.equal(prompts, 0);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('HPM live stack diagnosis preserves the writer and the damaged TCB as separate evidence', async () => {
  const { inspectStop } = await import('../src/engine/stopDiagnostics');
  for (const [name, tcbAddr, stackBase, sp, margin] of [
    ['thread 0', 0x2006b8, 0x200d7c, 0x200ad0, -684],
    ['PrintTaskTCB', 0x200b60, 0x200c08, 0x200b00, -264],
    ['Led0TaskTCB', 0x2006b8, 0x200760, 0x2004a0, -704],
  ] as const) {
    const active = { name, id: name, tcbAddr, stackBase, stackSize: 1024 };
    const registers = [{ name: 'x2', value: sp }] as import('../src/types/debugger').RegisterInfo[];
    const facts = inspectStop(emptyElf, {pc: 0, registers}, null, null, {
      active, issue: {code: 'invalid_tcb_signature', address: 0x200af0, signature: 0},
    });
    assert.deepEqual(facts.kernel.tasks, []);
    assert.equal(facts.kernel.stackAlerts[0]?.tcb, tcbAddr);
    assert.equal(facts.kernel.stackAlerts[0]?.margin, margin);
    assert.deepEqual(facts.diagnosis.findings.map(f => f.code), ['invalid_tcb_signature', 'sp_outside_task_stack']);
  }
});

test('stack reserve separates live, saved frame and estimated low water from overflow', async () => {
  const { inspectTaskStacks } = await import('../src/engine/stopDiagnostics');
  const task = {id: 'a', name: 'worker', tcbAddr: 10, stackBase: 1000, stackSize: 200, state: 'Running', sp: 900};
  const snapshot = {activeTaskId: 'a', tasks: [task]} as import('../src/types/debugger').RtosSnapshot;
  const inspect = (value: number) => inspectTaskStacks(emptyElf, {
    pc: 0, registers: [{name: 'x2', value}] as import('../src/types/debugger').RegisterInfo[],
  }, snapshot, {});
  assert.deepEqual(inspect(1200).alerts, []);
  assert.equal(inspect(1204).alerts[0]?.code, 'sp_outside_task_stack');
  assert.equal(inspect(1000).alerts[0]?.code, 'low_stack_margin');
  assert.equal(inspect(1020).alerts[0]?.source, 'live');
  assert.deepEqual(inspect(1021).alerts, []);
  const saved = {...snapshot.tasks[0]!, id: 'b', tcbAddr: 20, state: 'Blocked' as const,
    sp: 1136, savedContext: {frameSp: 992}, fillEstimate: {byte: 239, untouchedPrefix: 16}};
  snapshot.tasks.push(saved);
  const alert = inspect(1100).alerts[0]!;
  assert.equal(alert.code, 'saved_sp_outside_task_stack');
  assert.equal(alert.margin, -8);
  assert.equal(alert.source, 'saved');
  saved.savedContext.frameSp = 1100;
  assert.equal(inspect(1100).alerts[0]?.source, 'fill');
  saved.fillEstimate.untouchedPrefix = 0;
  assert.deepEqual(inspect(1100).alerts, []);
  saved.stackSize = 0;
  saved.savedContext.frameSp = 992;
  assert.deepEqual(inspect(1100).alerts, []);
});

test('system SP and interrupted tasks never inherit live SP via walk fallback', async () => {
  const { inspectStop } = await import('../src/engine/stopDiagnostics');
  const elf = {...emptyElf, sections: [{name: '.stack', addr: 800, size: 160}] as typeof emptyElf.sections};
  const active = {id: 'a', name: 'worker', tcbAddr: 10, stackBase: 1000, stackSize: 200};
  const stop = {pc: 0, registers: [{name: 'x2', value: 900}] as import('../src/types/debugger').RegisterInfo[]};
  assert.equal(inspectStop(elf, stop, null, null, {active}).diagnosis.stackMarginBytes, null);
  const snapshot = {activeTaskId: '', tasks: [{...active, state: 'Interrupted', sp: 1100, savedContext: { frameSp: 1016 }}]} as import('../src/types/debugger').RtosSnapshot;
  const result = inspectStop(emptyElf, stop, null, snapshot, {active, current: active.tcbAddr});
  assert.equal(result.kernel.current, null);
  assert.equal(result.kernel.tasks[0]?.sp, 1100);
  const { stackUsage } = await import('../src/controllers/mcpStudy');
  const sample = stackUsage(result)[0]!;
  assert.equal(sample.method, 'saved');
  assert.equal(sample.sp, 1016);
  assert.equal(sample.margin, 16);
  assert.equal(sample.alert?.margin, sample.margin);
});

test('HPM unwind never reads through an out-of-range live or saved SP', async () => {
  const elf = buildRiscvRv32gcbDemoElf();
  const image = {...elf, nativeImageId: undefined, symbols: [
    {...elf.symbols[0]!, name: '_tx_thread_schedule', sectionIndex: 1},
  ]};
  const stackBase = 0x201000, stackSize = 1024;
  const reads: number[] = [];
  const reader = {chip: 'hpm5100evk', hart: 0, async readMemory(address: number, size: number) {
    reads.push(address);
    return new Uint8Array(size);
  }} as import('../src/engine/hardwareRtosParser').HaltedTaskReader;
  for (const sp of [stackBase - 4, stackBase + stackSize, stackBase + stackSize + 4]) {
    const snapshot = {kernel: 'threadx', tasks: [
      {state: 'Running', stackBase, stackSize, sp},
      {state: 'Blocked', stackBase, stackSize, sp},
    ]} as import('../src/types/debugger').RtosSnapshot;
    await readPausedContexts(reader, image, snapshot, {x2: sp}, 0x80001000);
    assert(snapshot.tasks.every(t => !t.savedContext));
  }
  assert(reads.every(a => a === stackBase));
});

test('FreeRTOS recovers heap bounds even when live SP is below the allocation', async () => {
  const { inspectTaskStacks } = await import('../src/engine/stopDiagnostics');
  const elf = buildRiscvRv32gcbDemoElf();
  const stackBase = 0x201010;
  const image = { ...elf, nativeImageId: undefined,
    symbols: ['freertos_restore_context_from_stack', 'ucHeap', 'pxEnd'].map(name =>
      ({ ...elf.symbols[0]!, name, sectionIndex: 1, value: stackBase - 16, size: 4096 })),
  };
  const reader = { chip: 'hpm5100evk', hart: 0, async readMemory(addr: number, length: number) {
    assert.equal(addr, stackBase - 16);
    const bytes = new Uint8Array(length);
    new DataView(bytes.buffer).setUint32(4, 0x80000410, true);
    return bytes;
  }} as import('../src/engine/hardwareRtosParser').HaltedTaskReader;
  const snapshot = { kernel: 'freertos', activeTaskId: 'a', tasks: [
    { id: 'a', state: 'Running', stackBase, stackSize: 0, sp: stackBase + 512 },
  ] } as import('../src/types/debugger').RtosSnapshot;
  const sp = stackBase - 32;
  await readPausedContexts(reader, image, snapshot, { x2: sp }, 0x80001080);
  assert.equal(snapshot.tasks[0]?.stackSize, 1024);
  assert.equal(snapshot.tasks[0]?.savedContext, undefined);
  const registers = [{ name: 'x2', value: sp }] as import('../src/types/debugger').RegisterInfo[];
  const result = inspectTaskStacks(image, { pc: 0, registers }, snapshot, {});
  assert.equal(result.alerts[0]?.margin, -32);
});

test('WebUSB SysView streams binary RTT exclusively and stops on a malformed read', async () => {
  const failures: string[] = [];
  const client = new ProbeXSessionClient(new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf())), {
    ...callbacks, targetChipId: () => 'hpm5100evk', onSamplingError: msg => failures.push(msg),
  });
  const session = await client.connectAndDiscover();
  session.firmware.profileId = 99;
  const link = await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 10000000);
  link.idcodeOrDpidr = 0x1000563d;
  client.getSession()!.link = 'webusb';
  const ctrl = 0x20083c;
  client.readSba = async (address, length) => {
    if (address === ctrl) {
      const header = new Uint8Array(24);
      header.set(new TextEncoder().encode('SEGGER RTT'));
      header[16] = header[20] = 1;
      return header;
    }
    if (address === 0x200900) return new TextEncoder().encode('SysView\0');
    assert.ok(address === ctrl + 24 || address === ctrl + 48);
    return bytes('00092000 e40c2000 10000000 00000000 00000000 00000000').slice(0, length);
  };
  const commands: number[] = [];
  const packets: number[][] = [];
  const reads = ['0100 00000000 00000000 99', '0000 00000000 00000000',
    '0200 00000000 00000000 ff00', '0300 00000000 00000000 00'];
  const send = client.request.bind(client);
  client.request = async (tunnelId, opcode, data, ...rest) => {
    if (opcode === ProbeXRiscvOp.RTT_WRITE_DOWN_SBA) commands.push(data!.at(-1)!);
    else if (opcode !== ProbeXRiscvOp.RTT_READ_UP_SBA) return send(tunnelId, opcode, data, ...rest);
    const payload = bytes(opcode === ProbeXRiscvOp.RTT_WRITE_DOWN_SBA ? '0100 00000000 00000000' : reads.shift()!);
    return {tunnelId, opcode, payload, aux:0, flags:0, tag:0};
  };
  try {
    client.startSystemView(ctrl, (data, channel) => packets.push([channel, ...data]));
    assert.throws(() => client.startSystemView(ctrl, () => {}));
    for (let i=0; i<100 && client.getSession()?.streaming; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(commands, [2,1,2]);
    assert.deepEqual(packets, [[-1,153],[0,255,0]]);
    assert.match(failures.join(' '), /Invalid SystemView RTT length/);
    assert.equal(client.getSession()?.streaming, false);
    commands.length = 0;
    client.startSystemView(ctrl, () => assert.fail('cancelled capture'));
    await client.stopPeriodicSampling();
    assert.ok(!commands.includes(1));
    assert.equal(client.getSession()?.streaming, false);
  } finally { await client.close(); }
});

function bp(address: number, type: Breakpoint['type']): Breakpoint {
  return { id: String(address), address, type, enabled: true, hitCount: 0 };
}

test('SW accepts only complete RV32 instructions in an enabled XPI range', () => {
  assert.deepEqual(instructionPatch(bytes('0100')), bytes('0290'));
  assert.deepEqual(instructionPatch(bytes('13000000')), bytes('73001000'));
  for (const bad of ['ff', 'ffff', '1300', '0290', '73001000']) assert.throws(() => instructionPatch(bytes(bad)));
  for (const address of [0, 0x80000001, 0x800ffffe, 0x80100000])
    assert.throws(() => flashPointRange('hpm5100evk', address, 4, {}));
  assert.throws(() => flashPointRange('hpm6750evk', 0x90001000, 2, { enabled: 'xpi0' }));
  flashPointRange('hpm6750evk', 0x90001000, 2, { enabled: 'both' });
});

test('Auto uses available slots and only falls back on a clean capacity rejection', async () => {
  const slots = new Map<number, number>();
  const client = {
    targetId: 'hpm5100evk',
    async installBreakpoint(address: number, id: number) {
      if (address === XPI_BASE + 10) throw Error('timeout');
      if (slots.size) throw new TriggerBankFull();
      slots.set(id, address);
    },
    async removeBreakpoint(id: number) { assert.ok(slots.delete(id)); },
  } as unknown as ProbeXSessionClient;
  const run = new FlashRun(client, 'test', {});
  await run.allocate([bp(XPI_BASE, 'HW'), bp(XPI_BASE + 2, 'Auto'), bp(XPI_BASE + 4, 'Auto'),
  bp(XPI_BASE + 6, 'SW'), { ...bp(XPI_BASE + 8, 'SW'), enabled: false }]);
  assert.deepEqual([...slots.values()], [XPI_BASE + 2]);
  assert.deepEqual([...run.software], [XPI_BASE + 4, XPI_BASE + 6]);
  await run.releaseHardware();
  assert.equal(slots.size, 0);
  await assert.rejects(run.allocate([bp(XPI_BASE + 10, 'Auto')]), /timeout/);
  await assert.rejects(run.allocate([bp(XPI_BASE, 'HW'), bp(XPI_BASE, 'SW')]), /Duplicate/);
});

test('FlashRun groups patches by erase sector, preserves adjacent bytes and verifies recovery', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map<string, string>();
  let full = false;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { if (full) throw Error('storage full'); storage.set(k, v); },
      removeItem: (k: string) => storage.delete(k),
    }
  });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'localStorage', old); else Reflect.deleteProperty(globalThis, 'localStorage'); });
  const a = XPI_BASE + 0x3000;
  const erases: number[] = [];
  const { client, nor } = xpiFixture({
    targetId: 'hpm5100evk', probedTotalSize: XPI_SIZE, erases,
    segments: [{ name: 'test', address: a, data: bytes('0100') }]
  });
  const loader = readFileSync('public/loaders/hpm_xpi_flash.bin');
  const fresh = () => new FlashRun(client, 'journal', {}, loader);
  const data = bytes('aabb010013000000ccdd');
  data.forEach((v, i) => nor.set(a + i, v));
  const points = [bp(a + 2, 'SW'), bp(a + 4, 'SW')];
  const unsafe = fresh();
  await unsafe.allocate(points);
  await client.writeRv32Registers([[0x7b1, a + 6]]);
  await assert.rejects(unsafe.arm(), /PC is inside/);
  assert.equal(storage.size, 0);
  assert.deepEqual(erases, []);
  await client.writeRv32Registers([[0x7b1, a + 4]]);
  const run = fresh();
  await run.allocate(points);
  await run.arm();
  assert.deepEqual(erases, [a]);
  assert.deepEqual(await client.readSba(a, 10), bytes('aabb029073001000ccdd'));
  const record = JSON.parse(storage.get('journal')!);
  record.sectors[0].original[9] = 1;
  assert.throws(() => validateFlashJournal(record, client.targetId), /Invalid saved/);
  record.ready = false;
  assert.throws(() => validateFlashJournal(record, client.targetId), /Interrupted/);
  nor.set(a, 0x55);
  await assert.rejects(fresh().restore(true), /Flash changed/);
  assert.equal(storage.size, 1);
  assert.deepEqual(erases, [a]);
  nor.set(a, 0xaa);
  await fresh().restore(true);
  assert.deepEqual(await client.readSba(a, 10), data);
  assert.deepEqual(erases, [a, a]);
  assert.equal(storage.size, 0);
  full = true;
  const blocked = fresh();
  await blocked.allocate(points);
  await assert.rejects(blocked.arm(), /storage full/);
  assert.deepEqual(erases, [a, a]);
  full = false;
  const crossing = a + 4094;
  bytes('13000000').forEach((v, i) => nor.set(crossing + i, v));
  const pair = fresh();
  await pair.allocate([bp(crossing, 'SW')]);
  await pair.arm();
  assert.deepEqual(await client.readSba(crossing, 4), bytes('73001000'));
  // Native GDB stores the same sector journal outside localStorage.
  const native = storage.get('journal')!;
  storage.clear();
  const duplicate = JSON.parse(native);
  duplicate.sectors.push(duplicate.sectors[0]);
  assert.throws(() => validateFlashJournal(duplicate, client.targetId), /Duplicate/);
  await fresh().restore(true, native);
  assert.equal(storage.size, 0);
  assert.deepEqual(await client.readSba(crossing, 4), bytes('13000000'));
  assert.deepEqual(erases.slice(-4), [a, a + 4096, a, a + 4096]);
});

test('GDB and Desktop share the attached probe journal and only acknowledge verified recovery', async t => {
  const { recoverFlashRun, gdbPointPolicy } = await import('../src/controllers/flashPointController');
  const { client } = xpiFixture({
    targetId: 'hpm5100evk', probedTotalSize: XPI_SIZE, erases: [], segments: [{ name: 'test', address: XPI_BASE, data: bytes('0100') }],
  });
  const serial = 'FIXTURE-01';
  const key = FlashRun.key(client.targetId, serial);
  let local: string | null = null;
  let native: string | null = null;
  const events: string[] = [];
  function mock(k: string, value: unknown) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, k, old); else Reflect.deleteProperty(globalThis, k); });
  }
  mock('localStorage', { getItem: () => local });
  mock('__TAURI_INTERNALS__', {
    async invoke(cmd: string, args: { key: string; completed?: string }) {
      assert.equal(cmd, 'probex_gdb_flash_journal');
      assert.equal(args.key, key);
      if (args.completed !== undefined) {
        assert.equal(args.completed, native);
        events.push('ack');
        native = null;
      }
      return native;
    },
  });
  Object.assign(client, {
    async programming(active: boolean) { events.push(active ? 'lock' : 'unlock'); },
    async withoutRvTriggers(task: () => Promise<void>) { await task(); },
    async fenceI() { events.push('fence'); },
  });
  await recoverFlashRun(client, serial);
  assert.equal(gdbPointPolicy(client, 'HW'), undefined);
  assert.deepEqual(gdbPointPolicy(client, 'Auto'), { mode: 'Auto', key });
  assert.deepEqual(gdbPointPolicy(client, 'SW'), { mode: 'SW', key });
  const original = Array<number>(4096).fill(0xff);
  original[0] = 1;
  original[1] = 0;
  const expected = [...original];
  expected.splice(0, 2, 2, 0x90);
  const record = { ready: true, addresses: [XPI_BASE], options: { enabled: 'xpi0' }, dcsr: 3,
    sectors: [{ base: XPI_BASE, original, expected }] };
  native = JSON.stringify(record);
  local = native;
  await assert.rejects(recoverFlashRun(client, serial), /Conflicting/);
  assert.throws(() => gdbPointPolicy(client, 'SW'), /recovery/);
  local = null;
  Object.assign(client, { async readSba() { return new Uint8Array(4096); } });
  await assert.rejects(recoverFlashRun(client, serial), /Flash changed/);
  assert.ok(native);
  assert.deepEqual(events, ['lock', 'unlock']);
  Object.assign(client, { async readSba() { return Uint8Array.from(original); } });
  await recoverFlashRun(client, serial);
  assert.equal(native, null);
  assert.deepEqual(events.slice(-4), ['lock', 'fence', 'unlock', 'ack']);
  await recoverFlashRun(client, 'USB-1:2');
  assert.throws(() => gdbPointPolicy(client, 'Auto'), /serial/);
});

test('WAIT_HART_STOP never maps an unavailable or nonexistent hart to running', () => {
  const wait = new Uint8Array(30);
  wait[2] = 1;
  wait[0] = 2;
  assert.throws(() => parseRvWait(wait, 0), /unavailable/);
  wait[0] = 0;
  wait[12] = 8;
  assert.throws(() => parseRvWait(wait, 0), /unavailable/);
  wait[12] = 2;
  assert.deepEqual(parseRvWait(wait, 0), { halted: false });
});

test('WCH SDI and RVSWD check DMI before halt, then require core identity on the same generation', async () => {
  const {WchSdi, WchRvswd} = ProbeXDebugTransportKind;
  for (const [kind, target, chip, count] of [
    [WchSdi,'wch:ch32x315',0x31500010,32], [WchRvswd,'wch:ch32x315',0x31500010,32],
    [WchSdi,'wch:ch32h417qeu6:v5f',0x4170051d,32],[WchRvswd,'wch:ch32h416rdu6:v3f',0x4160051d,32],
    [WchSdi,'wch:ch586',0x89,32],[WchRvswd,'wch:ch587',0x89,32],[WchSdi,'wch:ch595',0x97,32],[WchRvswd,'wch:ch596',0x96,32],
    [WchSdi,'wch:ch584',0x92,32],[WchRvswd,'wch:ch32v103c8t6',0x25004102,32],
    [WchSdi,'wch:ch570',0x70,32], [WchRvswd,'wch:ch569',0x71,32],
    [WchRvswd,'wch:ch583',0x83,32], [WchSdi,'wch:ch585',0x93,32], [WchRvswd,'wch:ch592',0x92,32],
    [WchSdi,'wch:ch32v002f4p6',0x00200610,16], [WchRvswd,'wch:ch32m030c8',0x03b10800,32],
    [WchRvswd,'wch:ch643',0x64310601,32], [WchSdi,'wch:ch32v003f4p6',0x00300510,16], [WchRvswd,'wch:ch32v203f6p6',0x20390520,32],
    [WchRvswd,'wch:ch32v307vct6',0x30700518,32],
  ] as const) {
    const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
    const open = transport.open.bind(transport), send = transport.sendFrame.bind(transport);
    let reply: (raw: Uint8Array) => void;
    const isp = chip < 256, shared = target.includes('ch32h'), legacy = target.includes('ch32v103');
    const hart = target.endsWith('v5f') ? 1 : 0;
    let selected = 0, peerRunning = false, chunks = 0;
    let swapped = chip===0x89 || chip===0x97 || chip===0x96;
    let badCpbr = chip === 0x92;
    let wrong = true, halts = 0;
    transport.open = async rx => { reply = rx; await open(rx); };
    transport.sendFrame = async raw => {
      const f = decodeProbeXFrame(raw)!;
      const respond = (payload: Uint8Array) => reply(encodeProbeXFrame({...f,flags:ProbeXFlags.RESP,payload}));
      if (f.tunnelId === ProbeXTunnel.Control && f.opcode === ProbeXControlOp.CONFIGURE) {
        assert.equal(f.payload[0],kind);
        return respond(Uint8Array.of(kind,...bytes('000000 03000000 40420f00')));
      }
      if (f.tunnelId !== ProbeXTunnel.RiscvDebug) return send(raw);
      switch(f.opcode) {
        case ProbeXRiscvOp.GET_INTERFACE_INFO:
          return respond(Uint8Array.of(1,31,kind,3,0,0,0,255,255,255,127,...new Uint8Array(30)));
        case 3:
          if (f.payload[0]===0x7c) return respond(Uint8Array.of(0,0,badCpbr !== (target==='wch:ch584') ? 1 : 0,0));
          assert.deepEqual(f.payload,bytes('7f000000'));
          return respond(new Uint8Array(Uint32Array.of(wrong ? chip ^ 1 : isp || legacy ? 0 : chip).buffer));
        case ProbeXRiscvOp.WRITE_MEMORY_PROGBUF: {
          chunks++;
          const current = client.getSession()!;
          current.activeTransport = {...current.activeTransport!};
          return respond(new Uint8Array());
        }
        case ProbeXRiscvOp.READ_MEMORY_PROGBUF: {
          const addr = new DataView(f.payload.buffer,f.payload.byteOffset).getUint32(3,true);
          if (legacy) {
            assert.equal(addr,0x1ffff884);
            return respond(new Uint8Array(Uint32Array.of(chip).buffer));
          }
          if (chip===0x89 && addr===0x40001040)
            return respond(Uint8Array.of((target==='wch:ch587') !== swapped ? 128 : 0));
          if ((chip===0x97 || chip===0x96) && addr===0x40001041) {
            assert.equal(addr,0x40001041);
            return respond(Uint8Array.of(swapped ? chip^1 : chip));
          }
          const start = chip===0x71 ? 0x40001001 : 0x40001041;
          assert.ok(isp && f.payload[0]===1 && (addr===start || addr===start+1));
          return respond(Uint8Array.of(addr===start?chip:chip===0x71?2:12));
        }
        case ProbeXRiscvOp.SELECT_HART:
          assert.ok(shared);
          selected = f.payload[0]!;
          return respond(Uint8Array.of(selected,0,0,0,0,0,0,0,peerRunning && selected!==hart ? 2 : 1));
        case ProbeXRiscvOp.HALT:
          assert.equal(selected,hart);
          halts++;
          return respond(Uint8Array.of(selected,0,0,0,0,0,0,0,1));
        case ProbeXRiscvOp.READ_REGISTERS_BATCH: {
          if (f.payload[0] === 2) return respond(bytes('0200 0004 66d868dc 0004 038068dc'));
          if (shared && f.payload[0]===1 && f.payload[3]===0x14)
            return respond(Uint8Array.of(1,0,0,4,selected,0,0,0));
          const n = f.payload[0]!;
          assert.ok(n === 1 || n === count+1);
          const data = new Uint8Array(2+6*n);
          data[0] = n;
          for (let i=0; i<n; i++) {
            assert.equal(f.payload[3+3*i]! | f.payload[4+3*i]! << 8, i===n-1 ? 0x7b1 : 0x1000+i);
            data[3+6*i] = 4;
            data[4+6*i] = i;
          }
          return respond(data);
        }
        default: assert.fail('Unexpected WCH operation '+f.opcode);
      }
    };
    const client = new ProbeXSessionClient(transport,{...callbacks,targetChipId:()=> target});
    const session = await client.connectAndDiscover();
    session.transports = [{kind,available:true,name:'WCH',flags:0,maxHz:1000000,
      supportedFrequenciesHz:[1000000],freqBitmap:[2,0,0,0]}];
    try {
      await assert.rejects(client.attachTransport(kind,1000000),/DMI/);
      assert.equal(halts,0);
      wrong = false;
      if (swapped) {
        await assert.rejects(client.attachTransport(kind,1000000),/identity mismatch/);
        assert.equal(session.activeTransport,null);
        swapped = false;
        halts = 0;
      }
      if (badCpbr) {
        await assert.rejects(client.attachTransport(kind,1000000),/CPBR/);
        assert.equal(session.activeTransport,null);
        badCpbr = false;
        halts = 0;
      }
      const attached = await client.attachTransport(kind,1000000);
      assert.equal(attached.idcodeOrDpidr,chip);
      assert.equal(attached.wchTargetId,target);
      if (shared) {
        assert.equal(client.getActiveCoreIndex(),hart);
        peerRunning = true;
        await assert.rejects(client.checkWchPeer(()=>{}),/other hart/);
        assert.equal(selected,hart);
        peerRunning = false;
        await client.checkWchPeer(()=>{});
        assert.equal(selected,hart);
      }
      const snapshot = await client.readCoreRegisters();
      assert.equal(snapshot.pc,count);
      assert.equal(Object.keys(snapshot).length,count+1);
      assert.equal(halts,1);
      if (target==='wch:ch587') {
        await assert.rejects(client.writeProgbuf(0x20000000,new Uint8Array(16384)),/memory session changed/);
        assert.equal(chunks,1);
      }
    } finally {await client.close();}
  }
});

test('running Watch uses one exact SBA write at the selected hart alias and never retries', async () => {
  const transport = new ProbeXVirtualTransport(() => new McuSimulator(buildRiscvRv32gcbDemoElf()));
  const client = new ProbeXSessionClient(transport, { ...callbacks, targetChipId: () => 'hpm6450' });
  await client.connectAndDiscover();
  const request = client.request;
  try {
    await client.attachTransport(ProbeXDebugTransportKind.RiscvJtag, 20_000_000);
    const active = client.getSession()!.activeTransport!;
    const sent: Uint8Array[] = [];
    let receipt = bytes('0000 0100 0000');
    client.request = async (tunnelId, opcode, payload) => {
      assert.equal(tunnelId, ProbeXTunnel.RiscvDebug);
      assert.equal(opcode, 0x28);
      sent.push(payload!);
      return { tunnelId, opcode, tag: 1, flags: ProbeXFlags.RESP, aux: 0, payload: receipt };
    };
    Object.assign(active.rv!, { sba: true, exact: true });
    await client.writeLiveScalar(0x80002, bytes('1234'));
    assert.deepEqual(sent[0], bytes('82 0100 0200040100000000 00 1234'));
    receipt = bytes('0000 0000 0000');
    await assert.rejects(client.writeLiveScalar(0x80000, bytes('ff')), /Exact SBA/);
    Object.assign(active.rv!, { exact: false });
    await assert.rejects(client.writeLiveScalar(0x80000, bytes('ff')), /width/);
    await assert.rejects(client.writeLiveScalar(0x80001, bytes('12345678')), /Invalid/);
    await assert.rejects(client.writeLiveScalar(0xf4001800, bytes('12345678')), /Invalid/);
    assert.equal(sent.length, 2);
    await client.writeLiveScalar(0x80004, bytes('12345678'));
    assert.deepEqual(sent[2], bytes('04 0100 0400040100000000 00 12345678'));
  } finally {
    client.request = request;
    await client.close();
  }
});

import { NativePoll, type PollResult } from '../src/engine/session/nativePoll';

test('host capture drains exactly once across a concurrent read, replacement and stop', async () => {
  const calls: string[] = [];
  const empty: PollResult = { records: [], skipped: 0, error: null };
  let finish!: (value: PollResult) => void;
  const inFlight = new Promise<PollResult>(resolve => { finish = resolve; });
  let owner = 0;
  const stream = new NativePoll(async token => { owner = token; }, async (token, stop) => {
    assert.equal(token, owner);
    calls.push(stop ? 'stop' : 'read');
    return stop ? empty : inFlight;
  });
  await stream.ready();
  const read = stream.read();
  assert.equal(stream.read(), read);
  const stop = stream.stop();
  assert.equal(stream.stop(), stop);
  assert.throws(() => stream.read(), /closing/);
  await Promise.resolve();
  assert.deepEqual(calls, ['read']);
  finish(empty);
  await Promise.all([read, stop]);
  assert.deepEqual(calls, ['read', 'stop']);
  const replacement = new NativePoll(async token => { assert.notEqual(token, owner); }, async () => empty);
  await replacement.stop();
});

test('desktop RTT drains UTF-8 records in order and does not resubmit a failed read', async () => {
  const text: string[] = [];
  let starts = 0, stops = 0;
  const client = {
    async startRttAuto(address: number, channel: number, period: number) {
      assert.deepEqual([address, channel, period], [0x20000000, 1, 50000]);
      starts++;
      return new NativePoll(async () => {}, async (_, stop) => {
        if (stop) stops++;
        return { records: stop ? [] : [[10, [0xe4, 0xb8]], [20, [0xad]]],
          skipped: 0, error: stop ? null : 'link lost' };
      });
    },
    async pollRttUp(): Promise<string> { throw Error('must not fall back'); },
  };
  const poll = createRttPoll(client, 0x20000000, 1, () => true, value => text.push(value), 50);
  await poll.tick();
  poll.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(text, ['中']);
  assert.deepEqual([starts, stops], [1, 0]);
});

test('RTT delivers the final drain once to the original decoder during sampling handoff', async () => {
  for (const changedCore of [false, true]) {
    const text: string[] = [];
    const warnings: string[] = [];
    let running = true, owner = true, stops = 0;
    const producer = new NativePoll(async () => {}, async (_, stop) => {
      if (stop) stops++;
      return { records: [[0, stop ? [0xad, 65] : [0xe4, 0xb8]]], skipped: 0, error: null };
    });
    const client = {
      async startRttAuto() { return producer; },
      async pollRttUp(): Promise<string> { throw Error('unexpected fallback'); },
    };
    const poll = createRttPoll(client, 4, 0, () => running, value => text.push(value), 50,
      value => warnings.push(value), () => owner);
    await poll.tick();
    running = false;
    owner = !changedCore;
    const external = producer.stop();
    poll.stop();
    await external;
    assert.equal(stops, 1);
    assert.deepEqual(text, changedCore ? [] : ['中A']);
    assert.equal(warnings.length, changedCore ? 1 : 0);
    if (changedCore) assert.match(warnings[0]!, /2 字节/);
  }
});

test('permanent desktop RTT rejection is reported once and stops the producer', async () => {
  const messages: string[] = [];
  let starts = 0;
  const client = {
    async startRttAuto() {
      starts++;
      return new NativePoll(async () => {}, async () => ({
        records: [], skipped: 0, error: 'RTT read failed: 0x02',
      }));
    },
    async pollRttUp(): Promise<string> { throw Error('unexpected fallback'); },
  };
  const poll = createRttPoll(client, 4, 0, () => true, () => {}, 50, text => messages.push(text));
  for (let i = 0; i < 10; i++) await poll.tick();
  assert.deepEqual([starts, messages.length], [1, 1]);
});

test('desktop RTT starts only on a probe advertising the extended route', async () => {
  for (const supported of [true, false]) {
    const client = new ProbeXSessionClient(new ProbeXTauriUsbTransport(),
      { ...callbacks, targetChipId: () => 'stm32f103zet6' });
    Object.assign(client, { session: {
      activeTransport: { arch: 'ARM_CORTEX_M', idcodeOrDpidr: 0x3000, clockHz: 1000000 },
    } });
    let queries = 0, starts = 0;
    const warnings: string[] = [];
    client.armMonitorBase = async () => 0x2000;
    Object.assign(client, { request: async (_: number, op: number, data: Uint8Array) => {
      queries++;
      assert.equal(op, 10);
      assert.deepEqual(data, Uint8Array.of(2));
      return { payload: Uint8Array.of(2, 16, supported ? 35 : 3, 0, 0, 128, 0, 0, 32, 78, 0, 0) };
    } });
    client.startDesktopPoll = plan => {
      starts++;
      assert.ok('rtt' in plan);
      assert.deepEqual(plan.rtt.slice(10), [0, 0x40, 0, 32, 0, 0, 0, 0, 0, 0]);
      return new NativePoll(async () => {}, async () => ({ records: [], skipped: 0, error: null }));
    };
    const poll = createRttPoll(client, 0x20000000, 0, () => true, () => {}, 50,
      value => warnings.push(value));
    await poll.tick();
    await poll.tick();
    poll.stop();
    assert.deepEqual([queries, starts, warnings.length], supported ? [1, 1, 0] : [1, 0, 1]);
    if (!supported) assert.match(warnings[0]!, /APv2 RTT/);
  }
});

test('MCU-Link PA6 firmware reports profile 18', () => {
  const body = Uint8Array.of(1, 18, 5, 7, 0, ...Buffer.from('0.6.12a9630e'));
  assert.equal(parseFirmwareInfoResponse(body).profileName, 'ProbeX MCU-Link PA6');
});

test('JTAG APv2 RTT uses a distinct route for both directions', () => {
  for (const isDown of [true, false]) {
    const frame = buildArmRttPayload({ clockHz: 1000000, ctrlAddr: 0x20000000,
      ap: 3, apv2Base: 0x123400004000, jtag: true, limit: 1, channel: 7, isDown,
      downData: isDown ? Uint8Array.of(65) : undefined });
    assert.deepEqual([...frame.slice(10, 20)], [0, isDown ? 0xa7 : 0x27, 0, 64, 0, 0, 52, 18, 0, 0]);
  }
});

test('a terminal Rust drain owns the last records even when a switch races the read', async () => {
  let calls = 0;
  const result: PollResult = { records: [[0, [65]]], skipped: 0, error: 'RTT read failed: 0x03' };
  const stream = new NativePoll(async () => {}, async (_, stop) => {
    calls++;
    assert.equal(stop, false);
    return result;
  });
  stream.onFinalDrain(() => assert.fail('duplicate final records'));
  const read = stream.read();
  const stop = stream.stop();
  assert.equal(await read, result);
  assert.deepEqual((await stop).records, []);
  await stream.stop();
  assert.equal(calls, 1);
});
