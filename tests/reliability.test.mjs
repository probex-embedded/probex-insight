// SPDX-License-Identifier: BSD-3-Clause
// Exercise the actual controllers with simulated transports. No browser or hardware.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settled } from 'node:timers/promises';
import { xpiFixture } from './fixtures/xpiProbe.ts';
import { buildRiscvRv32gcbDemoElf } from './fixtures/demoFirmwareBuilder.ts';
import { telemetryBus as bus } from '../src/services/telemetryBus.ts';
import { useDebugStore as debug, useSessionStore as session, useFirmwareStore as fw, useUiStore as ui } from '../src/stores/index.ts';
import { blankSnapshot, emptyElf } from '../src/engine/workbenchSnapshot.ts';
import { buildCrashDumpBundle } from '../src/engine/crashDump.ts';
import { requiresCortexHalt } from '../src/engine/cortexPackRegistry.ts';

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem() {}, removeItem() {} } });
globalThis.window = globalThis;
globalThis.fetch = async url => {
  assert.equal(url, '/loaders/hpm_xpi_flash.bin');
  return new Response(readFileSync('public/loaders/hpm_xpi_flash.bin'));
};
const { flashExternalFile, cancelExternalDownload, flashCurrentElf, connectProbeX } =
  await import('../src/controllers/probeSessionController.ts');
const { loadElfImage, importCrashDump, exitCrashDump, exportCrashDump } =
  await import('../src/controllers/workspaceIoController.ts');
const { addWatchpoint, deleteWatchpoint, toggleBreakpointEnabled, runProbeQuickAction, reflectExternalExecution,
  syncHardwareSnapshotOnHalt, writeRegister, writeBytes } = await import('../src/controllers/debugExecutionController.ts');

const targetId = 'hpm5100evk';
const address = 0x80003000;
const data = Uint8Array.of(85, 34, 0, 1);
const bin = new File([data], 'build.bin');
const hex = new File([':0200000480007A\n:043000005522000154\n:00000001FF'], 'build.hex');
const confirm = () => flashCurrentElf(true, true, true);
const dump = buildCrashDumpBundle({ ...blankSnapshot(emptyElf), architecture: 'RISCV_RV32',
  chipId: targetId, elfFileName: 'motor.elf', pc: address, rttLogs: [], notes: 'run 27',
  memoryRegions: [{ name: 'DLM', baseAddr: 0x200000, writable: true, data }] });
const replay = (extra = {}) => importCrashDump(new File([JSON.stringify({ ...dump, ...extra })], 'motor.probex-dump'));

beforeEach(() => {
  for (const store of [debug, fw, session, ui]) store.setState(store.getInitialState(), true);
  bus.bpHwSlotMap.clear();
  bus.bpExtraSlots.clear();
  bus.resetSnapshotCache(emptyElf);
  bus.probexClient = null;
  assert.equal(bus.controlPending, 0);
});
function attach(client = {}) {
  const link = client.getSession?.() ?? { link: 'webusb', activeTransport: {
    arch: 'RISCV_RV32', kind: 1, clockHz: 10000000, idcodeOrDpidr: 0x1000563d, rv: { step: true, registers: true },
  } };
  bus.probexClient = { targetId, getActiveCoreIndex: () => 0, getDesktopSessionId: () => undefined,
    pollTargetHalted: async () => ({ halted: true, pc: address }), ...client,
    getSession: () => link, isConnected: () => true, getLinkKind: () => link.link };
  session.setState({ selectedChipId: targetId, probexSession: link, selectedProbeSerial: 'PX-SIM' });
  debug.setState({ status: 'halted' });
  return bus.probexClient;
}
function attachFlash() {
  const erases = [], leases = [];
  const fixture = xpiFixture({ targetId, segments: [{ name: 'image', address, data }], erases, probedTotalSize: 8 << 20 });
  const client = attach(Object.assign(fixture.client, {
    getDesktopSessionId: () => 1,
    programming: async on => { leases.push(on); },
    resetHalt: async () => { throw Error('reset interrupted'); },
  }));
  return { erases, leases, client, nor: fixture.nor };
}

for (const file of [bin, hex]) {
  test('HPM ' + file.name + ' requires one confirmation and reports a later reset error without losing verification', async () => {
    const { erases, leases, nor } = attachFlash();
    await flashExternalFile(file, address, true, true);
    const plan = ui.getState().confirmDownload;
    assert.equal(plan?.external.name, file.name, ui.getState().errorBanner);
    assert.match(plan.external.detail, /80003000.*80003003/);
    assert.deepEqual([erases, leases], [[], []]);
    await Promise.all([confirm(), confirm()]);
    assert.deepEqual(leases, [true, false], ui.getState().errorBanner);
    assert.deepEqual(erases, [address]);
    assert.deepEqual(Array.from(data, (_, i) => nor.get(address + i)), [...data]);
    assert.equal(ui.getState().confirmDownload, null);
    const result = session.getState().flashProgress;
    assert.equal(result.stage, 'error');
    assert.equal(result.percent, 98);
    assert.equal(debug.getState().status, 'uncertain');
    assert.match(result.message, /reset interrupted/);
    assert.equal(session.getState().verifiedDownload, undefined);
  });
}

for (const [change, invalidate] of Object.entries({
  cancel: () => ui.getState().setConfirmDownload(null),
  'BIN address': cancelExternalDownload,
  hart: client => { client.getActiveCoreIndex = () => 1; },
  target: () => session.setState({ selectedChipId: 'hpm6750evk' }),
  transport: client => { client.getSession().activeTransport = { ...client.getSession().activeTransport }; },
  reconnect: client => { client.getDesktopSessionId = () => 2; },
  XPI: () => session.setState({ xpiFlashOverrides: { [targetId]: {} } }),
  bytes: () => { ui.getState().confirmDownload.external.segments[0].data[0] ^= 1; },
  replay: () => replay(),
})) {
  test('HPM preview invalidated by ' + change + ' never acquires the programming lease', async () => {
    const { erases, leases, client } = attachFlash();
    await flashExternalFile(bin, address, true, true);
    assert.ok(ui.getState().confirmDownload);
    await invalidate(client);
    await confirm();
    assert.deepEqual([erases, leases], [[], []]);
    assert.equal(ui.getState().confirmDownload, null);
  });
}

test('replay blocks both new and in-flight picks and preserves the original bundle on export', async t => {
  const { leases, erases, client } = attachFlash();
  let finish;
  const slow = { name: bin.name, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) };
  const loading = flashExternalFile(slow, address, true, true);
  await replay();
  assert.ok(fw.getState().offlineCrashDump, ui.getState().errorBanner);
  finish(data.buffer.slice(0));
  await loading;
  await flashExternalFile(hex, address, true, true);
  await flashCurrentElf(true, true);
  assert.equal(ui.getState().confirmDownload, null);
  assert.deepEqual([leases, erases], [[], []]);
  loadElfImage(buildRiscvRv32gcbDemoElf());
  assert.equal(fw.getState().offlineCrashDump.bundle.elfFileName, 'motor.elf');
  let blob;
  t.mock.method(URL, 'createObjectURL', value => { blob = value; return 'blob:test'; });
  globalThis.document = { createElement: () => ({ click() {} }) };
  try { exportCrashDump(); } finally { delete globalThis.document; }
  assert.deepEqual(JSON.parse(await blob.text()), JSON.parse(JSON.stringify(dump)));
  client.pollTargetHalted = async () => ({ halted: false });
  await exitCrashDump();
  assert.equal(debug.getState().status, 'running');
});

test('invalid replay data is rejected before replacing an existing view', async () => {
  await replay();
  const view = fw.getState().offlineCrashDump;
  assert.ok(view);
  for (const broken of [{ capturedAt: undefined }, { capturedAt: 'not a date' }, { elfFileName: null },
    { capturedAt: '2026-02-30T00:00:00Z' }, { chipId: 'stm32f103ze' }, { rtos: { ...dump.rtos, tasks: [{}] } }, { fault: { hasFault: true } },
    { pc: -1 }, { memorySlices: [{ name: 'bad', baseAddr: 0xffffffff, dataBase64: 'AAAA' }] }]) {
    await replay(broken);
    assert.ok(ui.getState().errorBanner, JSON.stringify(broken));
    assert.equal(fw.getState().offlineCrashDump, view);
  }
});

test('replay exit never fabricates a stop without a target or after a failed poll', async () => {
  debug.setState({ status: 'running' });
  await replay();
  await exitCrashDump();
  assert.equal(debug.getState().status, 'running');
  attach({ pollTargetHalted: async () => { throw Error('poll interrupted'); } });
  await replay();
  await exitCrashDump();
  assert.equal(debug.getState().status, 'uncertain');
  assert.match(ui.getState().errorBanner, /poll interrupted/);
});

test('switching ELF keeps the hardware PC, registers, stop sequence and installed slot', () => {
  attach();
  const pc = 0x80004444;
  debug.setState({ snapshot: { ...debug.getState().snapshot, pc, cycle: 9, registers: [{ name: 'pc', value: pc }] } });
  bus.bpHwSlotMap.set('bp', 7);
  loadElfImage(buildRiscvRv32gcbDemoElf());
  const { snapshot, status } = debug.getState();
  assert.equal(status, 'halted');
  assert.equal(snapshot.pc, pc);
  assert.equal(snapshot.registers[0].value, pc);
  assert.equal(snapshot.cycle, 9);
  assert.equal(bus.bpHwSlotMap.get('bp'), 7);
});

test('failed register read invalidates old data and cannot produce a success log', async () => {
  let reads = 0;
  attach({ canBatchStopRegisters: () => false, readCoreRegisters: async () => { reads++; throw Error('interrupted'); } });
  debug.setState({ snapshot: { ...debug.getState().snapshot, registers: [{ name: 'pc', value: address }] } });
  loadElfImage(buildRiscvRv32gcbDemoElf());
  runProbeQuickAction('read-regs');
  await settled();
  assert.equal(reads, 1);
  assert.equal(debug.getState().status, 'uncertain');
  assert.deepEqual(debug.getState().snapshot.registers, []);
  assert.doesNotMatch(debug.getState().rttLogs.map(r => r.message).join('\n'), /ProbeX synced regs/);
});

test('a late register response cannot replace the next connection’s stop', async () => {
  const client = attach({ canBatchStopRegisters: () => false, readCoreRegisters: async () => {
    client.getSession().activeTransport = { ...client.getSession().activeTransport };
    return { pc: address };
  } });
  const previous = debug.getState().snapshot;
  assert.equal(await syncHardwareSnapshotOnHalt(client), undefined);
  assert.equal(debug.getState().snapshot, previous);
  assert.equal(debug.getState().status, 'halted');
  assert.equal(ui.getState().errorBanner, null);
});

test('a partial breakpoint install rolls back successful comparators and an unacknowledged watch stays disabled', async () => {
  const removed = [];
  attach({ installBreakpoint: async addr => { if (addr !== address) throw Error('no slot'); },
    removeBreakpoint: async slot => { removed.push(slot); },
    installWatchpoint: async () => { throw Error('no watch comparator'); } });
  debug.setState({ breakpoints: [{ id: 'bp', enabled: false, address, extraAddresses: [address + 4], type: 'HW', hitCount: 0 }] });
  toggleBreakpointEnabled('bp');
  assert.equal(debug.getState().breakpoints[0].sync, 'pending');
  const slot = bus.bpHwSlotMap.get('bp');
  await settled();
  assert.deepEqual(removed, [slot]);
  assert.equal(bus.bpHwSlotMap.has('bp'), false);
  assert.equal(debug.getState().breakpoints[0].enabled, false);
  addWatchpoint(0x200000, 4, 'write');
  await settled();
  assert.equal(debug.getState().watchpoints[0].enabled, false);
  assert.doesNotMatch(debug.getState().rttLogs.map(r => r.message).join('\n'), /Slot \d+ armed/);
});

test('failed watchpoint removal remains visible and can be retried', async () => {
  const client = attach({ installWatchpoint: async () => {}, removeWatchpoint: async () => { throw Error('no reply'); } });
  addWatchpoint(0x200000, 4, 'write');
  await settled();
  const point = debug.getState().watchpoints[0];
  assert.equal(point.enabled, true);
  deleteWatchpoint(point.id);
  await settled();
  assert.equal(debug.getState().watchpoints[0].sync, 'unknown');
  client.removeWatchpoint = async () => {};
  deleteWatchpoint(point.id);
  await settled();
  assert.equal(debug.getState().watchpoints.length, 0);
});

test('external programming and GDB ownership both invalidate an earlier ELF verification', () => {
  const client = attach();
  for (const state of [{ programming: true }, { gdb: true }]) {
    session.setState({ verifiedDownload: { elf: emptyElf, chip: targetId } });
    reflectExternalExecution(client, { target: 'running', revision: 1, sessionId: 1, gdbPoints: [], ...state });
    assert.equal(session.getState().verifiedDownload, undefined);
  }
});

test('Cortex attach label and passive attach preflight share script and security requirements', () => {
  const device = { hasScript: true, canSkipScriptOnPassiveAttach: true };
  const target = { device, packId: 'builtin' };
  assert.equal(requiresCortexHalt(target), false);
  assert.equal(requiresCortexHalt({ ...target, securityState: 'secure' }), true);
  assert.equal(requiresCortexHalt({ ...target, supportPath: 'config' }), true);
  assert.equal(requiresCortexHalt({ ...target, packId: 'external' }), true);
  assert.equal(requiresCortexHalt({ ...target, device: { hasScript: true } }), true);
});

test('replay exit republishes a real stop and repeated polls do not overwrite a new connection', async () => {
  const client = attach({ canBatchStopRegisters: () => false, readCoreRegisters: async () => ({ pc: address + 8 }) });
  await replay();
  await exitCrashDump();
  assert.equal(debug.getState().status, 'halted', ui.getState().errorBanner);
  assert.equal(debug.getState().snapshot.pc, address + 8);
  await replay();
  client.pollTargetHalted = async () => {
    client.getSession().activeTransport = { ...client.getSession().activeTransport };
    debug.setState({ status: 'running' });
    return { halted: true, pc: address };
  };
  await exitCrashDump();
  assert.equal(debug.getState().status, 'running');
});

test('replay cannot take ownership of a GDB session and a streaming target cannot be programmed', async () => {
  const { client, leases } = attachFlash();
  session.getState().setGdbServerStatus(prev => ({ ...prev, running: true, clientConnected: true }));
  await replay();
  assert.equal(fw.getState().offlineCrashDump, null);
  await flashExternalFile(bin, address, true, true);
  session.getState().setGdbServerStatus(prev => ({ ...prev, running: false, clientConnected: false }));
  client.getSession().streaming = true;
  await flashExternalFile(bin, address, true, true);
  await flashCurrentElf(true, true);
  assert.equal(ui.getState().confirmDownload, null);
  assert.deepEqual(leases, []);
});

test('short reads cannot use the halt hint as fresh registers, a successful retry restores the stop', async () => {
  const client = attach({ canBatchStopRegisters: () => true, readRv32Registers: async () => [0, 0] });
  assert.equal(await syncHardwareSnapshotOnHalt(client, address), undefined);
  assert.equal(debug.getState().status, 'uncertain');
  client.canBatchStopRegisters = () => false;
  client.readCoreRegisters = async () => ({ pc: address + 4 });
  runProbeQuickAction('read-regs');
  await settled();
  assert.equal(debug.getState().status, 'halted', ui.getState().errorBanner);
  assert.equal(debug.getState().snapshot.pc, address + 4);
  assert.ok(debug.getState().rttLogs.some(row => row.message.includes('ProbeX synced regs')));
});

test('invalid ELF preflight leaves the detached transport untouched, explicit halt checks a second poll', async () => {
  const calls = [];
  const client = attach({ canBatchStopRegisters: () => false, readCoreRegisters: async () => ({ pc: address }),
    attachTransport: async (kind, clockHz, mode) => {
      calls.push(mode);
      client.getSession().activeTransport = { ...active, kind, clockHz };
    },
    pollTargetHalted: async () => { calls.push('poll'); return { halted: calls.includes('halt'), pc: address }; },
    halt: async reset => { assert.equal(reset, false); calls.push('halt'); },
    markTargetLost: () => { calls.push('lost'); },
  });
  const active = client.getSession().activeTransport;
  client.getSession().transports = [{ kind: 1, available: true, supportedFrequenciesHz: [10000000] }];
  client.getSession().activeTransport = null;
  fw.setState({ elf: { ...buildRiscvRv32gcbDemoElf(), programHeaders: [] } });
  await flashCurrentElf(true, true);
  assert.deepEqual(calls, []);
  await connectProbeX('webusb', 'halt');
  assert.deepEqual(calls, ['debug', 'poll', 'halt', 'poll'], ui.getState().errorBanner);
  assert.equal(debug.getState().status, 'halted', ui.getState().errorBanner);
});

test('opening replay during a stop poll cancels register and memory edits before dispatch', async () => {
  let resume;
  const poll = new Promise(resolve => { resume = resolve; });
  let polls = 0, writes = 0;
  attach({ pollTargetHalted: () => { polls++; return poll; }, features: {},
    writeCoreRegister: async () => { writes++; }, writeMemory: async () => { writes++; } });
  debug.setState({ snapshot: { ...debug.getState().snapshot, registers: [{ name: 'pc', value: address }] } });
  const reg = writeRegister('pc', address + 4);
  const ram = writeBytes(0x200000, data);
  assert.equal(polls, 2);
  await replay();
  assert.ok(fw.getState().offlineCrashDump);
  resume({ halted: true });
  await Promise.all([reg, ram]);
  assert.equal(writes, 0);
});

test('invalid external HPM RAM entry is rejected before a lease or confirmation', async () => {
  const { leases } = attachFlash();
  await flashExternalFile(bin, 0x200000, true, true);
  assert.equal(ui.getState().confirmDownload, null);
  assert.match(ui.getState().errorBanner, /ILM entry/);
  assert.deepEqual(leases, []);
});
