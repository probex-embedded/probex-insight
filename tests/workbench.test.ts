// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';

// Minimal localStorage polyfill for Node test runtime
const memStorage = new Map<string, string>();
if (typeof globalThis.localStorage === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => void memStorage.set(k, String(v)),
      removeItem: (k: string) => void memStorage.delete(k),
      clear: () => memStorage.clear(),
    },
    configurable: true,
  });
}

import {
  computeVisibleMemoryPages,
  formatU16,
  formatWord32,
  parseMemoryAddressInput,
  readMemoryByte,
} from '../src/panels/MemoryFormatters';
import { flashAtStop, memoryPageRead } from '../src/engine/memoryView';
import {
  deleteCustomTheme,
  getThemeById,
  parseImportedThemeJson,
  readCustomThemes,
  saveCustomTheme,
  THEMES,
} from '../src/theme/themes';
import { translate, MessageKey } from '../src/i18n';
import { telemetryBus } from '../src/services/telemetryBus';
import { computeActiveSourceFiles, computeDownloadPlan, useFirmwareStore } from '../src/stores/useFirmwareStore';
import { computeCoreSlots, useSessionStore, loadXpiOptions } from '../src/stores/useSessionStore';
import { emptyElf } from '../src/engine/workbenchSnapshot';
import type { ParsedElfImage, SourceFile } from '../src/types/debugger';

test('MemoryFormatters decodes U16, U32, and IEEE-754 F32 in both LE and BE', () => {
  assert.equal(formatU16(0x34, 0x12, true), '1234');
  assert.equal(formatU16(0x34, 0x12, false), '3412');

  assert.equal(formatWord32([0x78, 0x56, 0x34, 0x12], 'u32', true), '12345678');
  assert.equal(formatWord32([0x78, 0x56, 0x34, 0x12], 'u32', false), '78563412');

  // 1.5f in IEEE-754 = 0x3FC00000
  assert.equal(formatWord32([0x00, 0x00, 0xc0, 0x3f], 'f32', true), '1.500');
  assert.equal(formatWord32([0x3f, 0xc0, 0x00, 0x00], 'f32', false), '1.500');
});

test('MemoryViewer address parser and visible scroll page window support hex, symbols, and forward prefetch', () => {
  const syms = [
    { name: 'main', value: 0x800062b8 },
    { name: 'hpm_core_clock', value: 0x00204cf8 },
    { name: 'adc', value: 0x00201000 },
  ];
  assert.equal(parseMemoryAddressInput('0x80003000', syms), 0x80003000);
  assert.equal(parseMemoryAddressInput('8000_0400', syms), 0x80000400);
  assert.equal(parseMemoryAddressInput('00200000', syms), 0x00200000);
  assert.equal(parseMemoryAddressInput('main', syms), 0x800062b8);
  assert.equal(parseMemoryAddressInput('hpm_core_clock', syms), 0x00204cf8);
  assert.equal(parseMemoryAddressInput('adc', syms), 0x00201000);
  assert.equal(parseMemoryAddressInput('0xadc', syms), 0xadc);
  assert.equal(parseMemoryAddressInput('_adc', syms), null);
  assert.equal(parseMemoryAddressInput('', syms), null);
  assert.equal(parseMemoryAddressInput('not_a_symbol', syms), null);
  assert.equal(parseMemoryAddressInput('0x100000000', syms), null);

  // Initial viewport at 0x80003000 (24px row, 480px viewport = 20 rows = 320B -> 2 pages + 1 prefetch = 3 pages)
  assert.deepEqual(
    computeVisibleMemoryPages(0x80003000, 0, 480, 24, 256, 1),
    [0x80003000, 0x80003100, 0x80003200],
  );
  // Scrolled down 32 rows (768px) -> prefetches 1 page above (overscan) and 1 page below
  assert.deepEqual(
    computeVisibleMemoryPages(0x80003000, 32 * 24, 480, 24, 256, 1),
    [0x80003100, 0x80003200, 0x80003300, 0x80003400],
  );
  // Clamps cleanly at 32-bit address space end without wrapping
  assert.deepEqual(
    computeVisibleMemoryPages(0xffffff00, 0, 480, 24, 256, 1),
    [0xffffff00],
  );
});

test('MemoryViewer limits prefetched pages to the bank and prefers the latest hardware slice', () => {
  const plan = (base: number) => computeVisibleMemoryPages(base, 0, 480, 24)
    .flatMap(page => memoryPageRead('hpm5100evk', 0, base, page) ?? []);
  assert.deepEqual(plan(0x40000020), []);
  assert.deepEqual(plan(0x80000000), []);
  assert.deepEqual(plan(0x21fff0), [{ address: 0x21fff0, length: 16, writable: true }]);
  assert.deepEqual(plan(0x200020), [
    { address: 0x200020, length: 224, writable: true },
    { address: 0x200100, length: 256, writable: true },
    { address: 0x200200, length: 256, writable: true },
  ]);
  const cached = { baseAddr: 0x200000, name: 'RAM', data: new Uint8Array(256).fill(1), writable: true };
  const cache = new Map([[cached.baseAddr, cached]]);
  const fresh = { ...cached, baseAddr: 0x200020, data: Uint8Array.of(0, 42) };
  assert.equal(readMemoryByte(0x200020, cache, fresh, []).val, 0);
  assert.equal(readMemoryByte(0x200021, cache, fresh, []).val, 42);
  assert.equal(readMemoryByte(0x200022, cache, fresh, []).val, 1);
  cache.clear();
  assert.equal(readMemoryByte(0x200021, cache, null, []).valid, false);
});

const xipStop = {
  pc: 0x80005aec, cycle: 1,
  registers: [{ name: 'pc', group: 'core' as const, value: 0x80005aec, prevValue: 0, changed: false }],
};
const memorySession = (arch: 'RISCV_RV32' | 'ARM_CORTEX_M' = 'RISCV_RV32') =>
  ({ activeTransport: { arch }, streaming: false } as import('../src/engine/probeTypes').ProbeXDiscoveredSession);

test('XIP scrolling requires a real stop and stays within the enabled board NOR', () => {
  const chip = 'hpm5100evk';
  const target = { selectedChipId: chip, activeCoreIndex: 0, probexSession: memorySession(), xpiFlashOverrides: {} };
  const flash = flashAtStop(target, xipStop);
  assert.deepEqual(flash, { start: 0x80000000, end: 0x80100000 });
  const plan = (base: number, rows = 0) => computeVisibleMemoryPages(base, rows * 24, 480, 24)
    .flatMap(page => memoryPageRead(chip, 0, base, page, flash) ?? []);
  assert.deepEqual(plan(0x80003000).map(p => p.address), [0x80003000, 0x80003100, 0x80003200]);
  assert.deepEqual(plan(0x80003000, 32).map(p => p.address), [0x80003100, 0x80003200, 0x80003300, 0x80003400]);
  for (const base of [0x80000000, 0x80001000, 0x80003000, 0x80003390, 0x80005ae0]) {
    const pages = plan(base);
    assert.equal(pages[0]?.address, base);
    assert.ok(pages.every(p => !p.writable));
  }
  assert.deepEqual(plan(0x800ffff0), [{ address: 0x800ffff0, length: 16, writable: false }]);
  assert.deepEqual(plan(0x80100000), []);
  assert.deepEqual(plan(0x7ffffff0), []); // prefetch cannot enter a different bank
  assert.deepEqual(plan(0x40000000), []);
  assert.equal(flashAtStop(target, { ...xipStop, cycle: 0 }), undefined);
  assert.equal(flashAtStop(target, { ...xipStop, registers: [] }), undefined);
  assert.equal(flashAtStop(target, { ...xipStop, pc: 0x2c44 }), undefined);
  assert.equal(flashAtStop({ ...target, selectedChipId: 'hpm5151xpex' }, xipStop), undefined);
  assert.equal(flashAtStop({ ...target, xpiFlashOverrides: { [chip]: { enabled: 'none' } } }, xipStop), undefined);
  assert.equal(flashAtStop({ ...target, selectedChipId: 'hpm6750evk',
    xpiFlashOverrides: { hpm6750evk: { enabled: 'both' } } }, { ...xipStop, pc: 0x90003000 }), undefined);
});

test('Cortex-M memory viewing uses only the current AP and qualified code bank', async () => {
  const stop = { ...xipStop, pc: 0x08001000 };
  const target = { selectedChipId: 'stm32f103zet6', activeCoreIndex: 0,
    probexSession: memorySession('ARM_CORTEX_M'), xpiFlashOverrides: {} };
  const flash = flashAtStop(target, stop);
  assert.deepEqual(flash, { start: 0x08000000, end: 0x08080000 });
  assert.deepEqual(memoryPageRead(target.selectedChipId, 0, 0x0807fff0, 0x0807ff00, flash),
    { address: 0x0807fff0, length: 16, writable: false });
  assert.equal(flashAtStop({ ...target, activeCoreIndex: 1 }, stop), undefined);
  assert.equal(flashAtStop({ ...target, selectedChipId: 'rp2040' }, { ...stop, pc: 0x10000100 }), undefined);
  const { BUILTIN_CORTEX, registerImportedCortexTarget } = await import('../src/engine/cortexPackRegistry');
  const bank = { name: 'Main', start: 0x08000000, size: 0x80000, default: true,
    securityStates: ['disabled'], debugPatch: { part: 0x414, regions: [[0, 2048] as [number, number]] } };
  const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, {
    vendor: 'Example', family: 'Demo', name: 'Viewer-M3', core: 'Cortex-M3', processor: null, ap: 0,
    jtagDebug: false, hasScript: false, hasDfpFlash: false,
    coreProfile: { name: 'Cortex-M3', architecture: 'armv7-m', trustZone: 'no', fpu: 'no',
      dsp: 'no', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc23 },
    banks: [bank], flashRegions: [{ start: 0x60000000, size: 0x800000 }],
  }, 'disabled');
  assert.deepEqual(flashAtStop({ ...target, selectedChipId: id }, stop), flash);
  assert.equal(flashAtStop({ ...target, selectedChipId: id, activeCoreIndex: 1 }, stop), undefined);
  assert.equal(flashAtStop({ ...target, selectedChipId: id }, { ...stop, pc: 0x60000100 }), undefined);
});

test('readMemoryWindow allows explicit Flash/non-RAM reads and routes RISC-V progbufMethod / multi-core SBA safely', async () => {
  const { readMemoryWindow } = await import('../src/controllers/debugExecutionController');
  const { ProbeXSessionClient } = await import('../src/engine/probexClient');
  const { useDebugStore } = await import('../src/stores');
  const oldClient = telemetryBus.probexClient;
  const dbg = useDebugStore.getState();
  const sess = useSessionStore.getState();
  const fw = useFirmwareStore.getState();
  const reads: Array<{ mode: string; addr: number; len: number }> = [];
  const fakeClient = {
    targetId: 'hpm5100evk',
    activeCoreIndex: 0,
    getActiveCoreIndex() { return this.activeCoreIndex; },
    isConnected: () => true,
    features: { progbuf: true },
    session: { activeTransport: { arch: 'RISCV_RV32', rv: { progbuf: true, progbufMethod: true, sba: true } }, streaming: false },
    getSession() { return this.session; },
    async readProgbuf(addr: number, len: number) {
      reads.push({ mode: 'progbuf', addr, len });
      return new Uint8Array(len).fill(0x5a);
    },
    readSba: ProbeXSessionClient.prototype.readSba,
    sbaAddress: Reflect.get(ProbeXSessionClient.prototype, 'sbaAddress'),
    async readRvMemory(addr: number, len: number) {
      reads.push({ mode: 'sba', addr, len });
      return new Uint8Array(len).fill(0x3c);
    },
    async readMemory(addr: number, len: number) {
      reads.push({ mode: 'generic', addr, len });
      return new Uint8Array(len).fill(0xa5);
    },
    readMemoryPage: ProbeXSessionClient.prototype.readMemoryPage,
  };
  try {
    telemetryBus.probexClient = fakeClient as unknown as typeof telemetryBus.probexClient;
    useSessionStore.setState({ selectedChipId: 'hpm5100evk', isFlashing: false });
    useDebugStore.setState({ status: 'halted' });
    // Automatic non-RAM read is blocked, explicit Flash read succeeds via progbufMethod
    assert.equal(await readMemoryWindow(0x80003000, 256, false), undefined);
    assert.equal(await readMemoryWindow(0x40000020, 256), undefined);
    assert.equal(await readMemoryWindow(0x0021fff0, 256), undefined);
    assert.equal(await readMemoryWindow(0x00200000, 257), undefined);
    assert.equal(await readMemoryWindow(0x100000000, 16, true), undefined);
    assert.equal(await readMemoryWindow(-1, 1, true), undefined);
    const flash = await readMemoryWindow(0x80003000, 256, true);
    assert.equal(flash?.length, 256);
    assert.equal(flash?.[0], 0x5a);
    assert.deepEqual(reads, [{ mode: 'progbuf', addr: 0x80003000, len: 256 }]);

    // Without progbufMethod, RAM falls back to SBA (per-hart slave alias aware) and Flash falls back to generic readMemory
    reads.length = 0;
    fakeClient.targetId = 'hpm6750';
    fakeClient.activeCoreIndex = 1;
    fakeClient.session.activeTransport.rv.progbufMethod = false;
    useSessionStore.setState({ selectedChipId: 'hpm6750', activeCoreIndex: 1 });
    const ram = await readMemoryWindow(0x00080000, 256, true);
    assert.equal(ram?.[0], 0x3c);
    const flashFallback = await readMemoryWindow(0x80003000, 256, true);
    assert.equal(flashFallback?.[0], 0xa5);
    assert.deepEqual(reads, [
      { mode: 'sba', addr: 0x011c0000, len: 256 },
      { mode: 'generic', addr: 0x80003000, len: 256 },
    ]);
    reads.length = 0;
    const axi = 0x01080000;
    await assert.rejects(readMemoryWindow(axi, 256), /Program Buffer/);
    useFirmwareStore.setState({ elf: { ...fw.elf, noncacheable: [[axi, axi + 255]] } });
    await assert.rejects(readMemoryWindow(axi, 256, true), /Program Buffer/);
    assert.deepEqual(reads, []);
    useFirmwareStore.setState({ elf: { ...fw.elf, noncacheable: [[axi, axi + 256]] } });
    await readMemoryWindow(axi, 256);
    assert.deepEqual(reads, [{ mode: 'sba', addr: axi, len: 256 }]);
  } finally {
    telemetryBus.probexClient = oldClient;
    useSessionStore.setState(sess, true);
    useDebugStore.setState(dbg, true);
    useFirmwareStore.setState(fw, true);
  }
});

test('Flash pages are read-only, never authorize pointer reads, and expire when the stop changes', async t => {
  const { inspectRam, readMemoryWindow, requestHardwareMemoryPage } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const session = useSessionStore.getState();
  const debug = useDebugStore.getState();
  const ui = useUiStore.getState();
  const original = telemetryBus.probexClient;
  t.after(() => {
    telemetryBus.probexClient = original;
    useSessionStore.setState(session, true);
    useDebugStore.setState(debug, true);
    useUiStore.setState(ui, true);
  });
  const attached = memorySession();
  const reads: [number, number][] = [];
  const chip = 'hpm5100evk';
  let fail = false;
  telemetryBus.probexClient = {
    targetId: chip, getActiveCoreIndex: () => 0, isConnected: () => true, getSession: () => attached,
    async readMemoryPage(address: number, length: number) {
      reads.push([address, length]);
      if (fail) throw Error('XIP bus fault');
      return new Uint8Array(length).fill(0x5a);
    },
  } as unknown as NonNullable<typeof original>;
  useSessionStore.setState({ selectedChipId: chip, activeCoreIndex: 0, probexSession: attached, xpiFlashOverrides: {} });
  useDebugStore.setState({ snapshot: { ...debug.snapshot, ...xipStop }, status: 'halted' });
  useUiStore.setState({ errorBanner: 'unrelated connection warning' });
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  requestHardwareMemoryPage(xipStop.pc);
  await settle();
  assert.deepEqual(reads, [[0x80005ae0, 32]]);
  const result = useDebugStore.getState().hardwareMemorySlice;
  assert.equal(result?.writable, false);
  assert.equal(result?.data[12], 0x5a);
  assert.equal(await inspectRam(0x80003000, 4), undefined);
  assert.equal(await inspectRam(0x80003000, 4, true), undefined);
  assert.equal(await readMemoryWindow(0x800ffff0, 32), undefined);
  assert.equal(await readMemoryWindow(0x40000020, 256), undefined);
  assert.equal(reads.length, 1);

  fail = true;
  requestHardwareMemoryPage(0x80003000);
  await settle();
  assert.deepEqual(useDebugStore.getState().memoryRequest, { address: 0x80003000, error: 'Error: XIP bus fault' });
  assert.equal(useDebugStore.getState().hardwareMemorySlice, null);
  assert.equal(useUiStore.getState().errorBanner, 'unrelated connection warning');
  fail = false;
  requestHardwareMemoryPage(0x80003000);
  await settle();
  assert.equal(useDebugStore.getState().memoryRequest, null);
  assert.equal(useDebugStore.getState().hardwareMemorySlice?.writable, false);

  const stale = readMemoryWindow(0x80003100, 256);
  useSessionStore.setState({ xpiFlashOverrides: { [chip]: { enabled: 'none' } } });
  assert.equal(await stale, undefined);
  assert.equal(await readMemoryWindow(0x80003100, 256), undefined);
  useSessionStore.setState({ xpiFlashOverrides: {}, isFlashing: true });
  assert.equal(await readMemoryWindow(0x80003100, 256), undefined);
  useSessionStore.setState({ isFlashing: false });
  useDebugStore.setState({ snapshot: { ...debug.snapshot, ...xipStop, pc: 0x2c44, cycle: 2 } });
  assert.equal(await readMemoryWindow(0x80003100, 256), undefined);
  assert.deepEqual(reads.slice(1), [[0x80003000, 256], [0x80003000, 256], [0x80003100, 256]]);
});

test('Memory page jumps discard stale replies, reject popup MMIO and clear a failed explicit refresh', async () => {
  const { requestHardwareMemoryPage } = await import('../src/controllers/debugExecutionController');
  const { executePopoutRpcCommand } = await import('../src/controllers/popoutController');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const debug = useDebugStore.getState();
  const session = useSessionStore.getState();
  const ui = useUiStore.getState();
  const oldClient = telemetryBus.probexClient;
  const reads: [number, number][] = [];
  const attached = { activeTransport: { arch: 'RISCV_RV32' } };
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  let finish: (data: Uint8Array) => void = () => assert.fail('no pending read');
  let fail = false;
  try {
    telemetryBus.probexClient = {
      targetId: 'hpm5100evk', isConnected: () => true, getActiveCoreIndex: () => 0,
      getSession: () => attached,
      readMemoryPage(address: number, length: number) {
        reads.push([address, length]);
        if (fail) return Promise.reject(Error('bus fault'));
        return new Promise<Uint8Array>(resolve => { finish = resolve; });
      },
    } as unknown as NonNullable<typeof oldClient>;
    useSessionStore.setState({ selectedChipId: 'hpm5100evk', isFlashing: false });
    useDebugStore.setState({ status: 'halted', hardwareMemorySlice: null });
    requestHardwareMemoryPage(0x40000023);
    const popup = { op: 'requestHardwareMemoryPage', baseAddr: 0x40000023, explicit: true } as const;
    executePopoutRpcCommand(popup);
    assert.deepEqual(reads, []);
    requestHardwareMemoryPage(0x40000023, true);
    const first = finish;
    requestHardwareMemoryPage(0x21fff3);
    assert.deepEqual(reads, [[0x40000020, 256], [0x21fff0, 16]]);
    finish(new Uint8Array(16));
    await settle();
    first(new Uint8Array(256));
    await settle();
    assert.equal(useDebugStore.getState().memoryFocusAddr, 0x21fff3);
    assert.equal(useDebugStore.getState().hardwareMemorySlice?.baseAddr, 0x21fff0);
    fail = true;
    requestHardwareMemoryPage(0x21fff3, true);
    await settle();
    assert.equal(useDebugStore.getState().hardwareMemorySlice, null);
    assert.deepEqual(useDebugStore.getState().memoryRequest, { address: 0x21fff0, error: 'Error: bus fault' });
    assert.equal(useUiStore.getState().errorBanner, ui.errorBanner);
    fail = false;
    requestHardwareMemoryPage(0x40000023, true);
    assert.deepEqual(useDebugStore.getState().memoryRequest, { address: 0x40000020 });
    const fresh = { name: 'HW_MEM', baseAddr: 0x40000020, data: Uint8Array.of(0xef), writable: false };
    useDebugStore.getState().setHardwareMemorySlice(fresh);
    finish(new Uint8Array(256).fill(0xcd));
    await settle();
    assert.equal(useDebugStore.getState().hardwareMemorySlice, fresh);
    fail = true;
    requestHardwareMemoryPage(0x40000023, true);
    await settle();
    assert.deepEqual(useDebugStore.getState().memoryRequest, { address: 0x40000020, error: 'Error: bus fault' });
    useUiStore.getState().setErrorBanner('different operation');
    fail = false;
    requestHardwareMemoryPage(0x40000023, true);
    finish(new Uint8Array(256));
    await settle();
    assert.equal(useUiStore.getState().errorBanner, 'different operation');
    assert.equal(useDebugStore.getState().memoryRequest, null);
  } finally {
    telemetryBus.probexClient = oldClient;
    useSessionStore.setState(session, true);
    useDebugStore.setState(debug, true);
    useUiStore.setState(ui, true);
  }
});

test('Memory popout host checks the live stop, Flash capacity and RAM limits for every page', async () => {
  const { startMainWindowSyncHost, windowSyncOwnerId } = await import('../src/services/windowSync');
  const { useDebugStore } = await import('../src/stores');
  const debug = useDebugStore.getState();
  const oldChannel = globalThis.BroadcastChannel;
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const session = useSessionStore.getState();
  const forwarded: [number, number][] = [];
  let dispatch: (data: object) => void = () => assert.fail('no channel');
  class Channel {
    onmessage?: (event: { data: object }) => void;
    constructor() {
      dispatch = data => this.onmessage?.({ data: { owner: windowSyncOwnerId, client: 'memory', ...data } });
    }
    postMessage() {}
    close() {}
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
  globalThis.BroadcastChannel = Channel as unknown as typeof BroadcastChannel;
  useSessionStore.setState({ selectedChipId: 'hpm5100evk', activeCoreIndex: 0, probexSession: memorySession() });
  const stop = startMainWindowSyncHost(undefined, async (address, length) => {
    forwarded.push([address, length]);
    return new Uint8Array(length);
  });
  try {
    dispatch({ kind: 'POPOUT_HELLO', panel: 'memory-hex' });
    const read = (address: number, length: number) => dispatch({ kind: 'MEMORY_REQUEST', address, length });
    read(0x40000020, 16);
    read(0x80000000, 256);
    read(0x0021fff0, 256);
    read(0x00200000, 257);
    read(0x00200001, 16);
    read(0x0021fff0, 16);
    read(0x00200000, 256);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(forwarded, [[0x21fff0, 16], [0x200000, 256]]);
    forwarded.length = 0;
    useDebugStore.setState({ snapshot: { ...debug.snapshot, ...xipStop } });
    read(0x80003000, 256);
    read(0x80003100, 256);
    read(0x800ffff0, 16);
    read(0x800ffff0, 32);
    read(0x80100000, 16);
    read(0x40000000, 16);
    await new Promise<void>(resolve => setImmediate(resolve));
    useSessionStore.setState({ isFlashing: true });
    read(0x80003000, 256);
    useSessionStore.setState({ isFlashing: false });
    useDebugStore.setState({ status: 'running' });
    read(0x80003000, 256);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(forwarded, [[0x80003000, 256], [0x80003100, 256], [0x800ffff0, 16]]);
  } finally {
    stop();
    useDebugStore.setState(debug, true);
    useSessionStore.setState(session, true);
    globalThis.BroadcastChannel = oldChannel;
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('Bridge RAM sample confirms halt and never uses the MMIO focus address', async () => {
  const { runProbeQuickAction } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const debug = useDebugStore.getState();
  const session = useSessionStore.getState();
  const ui = useUiStore.getState();
  const oldClient = telemetryBus.probexClient;
  const oldSeq = telemetryBus.rttSeq;
  const attached = { activeTransport: { arch: 'RISCV_RV32' } } as NonNullable<typeof session.probexSession>;
  const reads: [number, number][] = [];
  let polls = 0, halted = false;
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    telemetryBus.probexClient = {
      targetId: 'hpm5100evk', isConnected: () => true, getActiveCoreIndex: () => 0,
      getSession: () => attached,
      async pollTargetHalted() { polls++; return { halted }; },
      async readMemoryPage(address: number, length: number) {
        reads.push([address, length]);
        return new Uint8Array(length);
      },
    } as unknown as NonNullable<typeof oldClient>;
    useSessionStore.setState({ selectedChipId: 'hpm5100evk', probexSession: attached, isFlashing: false });
    useDebugStore.setState({ status: 'running', memoryFocusAddr: 0x40000020 });
    runProbeQuickAction('read-mem');
    assert.equal(polls, 0);
    useDebugStore.setState({ status: 'halted' });
    runProbeQuickAction('read-mem');
    await settle();
    assert.equal(polls, 1);
    assert.deepEqual(reads, []);
    halted = true;
    runProbeQuickAction('read-mem');
    await settle();
    assert.deepEqual(reads, [[0, 64]]);
  } finally {
    telemetryBus.probexClient = oldClient;
    telemetryBus.rttSeq = oldSeq;
    useSessionStore.setState(session, true);
    useDebugStore.setState(debug, true);
    useUiStore.setState(ui, true);
  }
});

test('All 10 curated themes provide complete semantic CanvasThemePalette tokens with 8 channel colors', () => {
  assert.equal(THEMES.length, 10);
  for (const theme of THEMES) {
    assert.ok(theme.canvas.bg);
    assert.ok(theme.canvas.rulerBg);
    assert.ok(theme.canvas.laneHeaderBg);
    assert.ok(theme.canvas.selectedLaneBg);
    assert.ok(theme.canvas.zebraBg);
    assert.ok(theme.canvas.labelText);
    assert.ok(theme.canvas.barLabelText);
    assert.equal(theme.canvas.channelColors.length, 8);
    assert.equal(new Set(theme.canvas.channelColors).size, 8);
  }
  assert.equal(getThemeById('non-existent').id, 'obsidian');

  // Custom theme save, lookup, JSON import, and delete round-trip
  const custom = saveCustomTheme('Bench Night', {
    ...THEMES[0]!.palette,
    accent: '#55AA99',
  });
  assert.ok(custom.id.startsWith('custom-'));
  assert.equal(getThemeById(custom.id).name, 'Bench Night');
  assert.equal(getThemeById(custom.id).palette.accent, '#55AA99');
  assert.equal(readCustomThemes().some((t) => t.id === custom.id), true);

  const imported = parseImportedThemeJson(JSON.stringify({ name: 'Imported', palette: custom.palette }));
  assert.ok(imported);
  assert.equal(imported.palette.accent, '#55AA99');

  deleteCustomTheme(custom.id);
  assert.equal(getThemeById(custom.id).id, 'obsidian');
});

test('i18n dictionary covers all core workbench keys in both zh-CN and en-US', () => {
  const keys: MessageKey[] = [
    'nav.panels',
    'nav.newMemory',
    'nav.openElf',
    'toolbar.run',
    'toolbar.halt',
    'toolbar.stepOver',
    'toolbar.downloadDebug',
    'dock.popout',
    'serial.nativeConnect',
  ];
  for (const k of keys) {
    const zh = translate('zh-CN', k);
    const en = translate('en-US', k);
    assert.ok(zh.length > 0, `zh-CN missing ${k}`);
    assert.ok(en.length > 0, `en-US missing ${k}`);
    assert.notEqual(zh, en, `Expected distinct translation for ${k}`);
  }
});

test('TelemetryBus aggregates PC hotspot profiling, C++ demangling, and instruction coverage', () => {
  telemetryBus.pcSampleCounts.clear();
  telemetryBus.coverageMap.clear();

  const mockElf: ParsedElfImage = {
    ...emptyElf,
    symbols: [
      {
        index: 1,
        name: '_ZN5Motor3Pid6UpdateEf',
        value: 0x08001000,
        size: 0x40,
        type: 'FUNC',
        bind: 'GLOBAL',
        sectionIndex: 1,
        sectionName: '.text',
      },
      {
        index: 2,
        name: 'main',
        value: 0x08001100,
        size: 0x20,
        type: 'FUNC',
        bind: 'GLOBAL',
        sectionIndex: 1,
        sectionName: '.text',
      },
    ],
    instructions: [
      {
        address: 0x08001004,
        bytes: new Uint8Array([0x00, 0xbf]),
        bytesHex: '00bf',
        mnemonic: 'nop',
        operands: '',
        size: 2,
      },
    ],
  };

  const entry = telemetryBus.recordPcSample(0x08001005, mockElf, 100);
  telemetryBus.recordPcSample(0x08001005, mockElf, 200);
  telemetryBus.recordPcSample(0x08001005, mockElf, 300);
  telemetryBus.recordPcSample(0x08001104, mockElf, 400);

  assert.equal(entry.address, 0x08001004);
  assert.equal(entry.mnemonic, 'nop');
  assert.equal(telemetryBus.coverageMap.get(0x08001004), 3);

  const { profilingHotspots, profilingTotalSamples } = telemetryBus.computeProfilingHotspots();
  assert.equal(profilingTotalSamples, 4);
  assert.equal(profilingHotspots.length, 2);
  assert.equal(profilingHotspots[0]!.samples, 3);
  assert.equal(Math.round(profilingHotspots[0]!.percent), 75);
  assert.ok(profilingHotspots[0]!.demangledName.includes('Motor::Pid::Update'));
});

test('computeActiveSourceFiles remaps build-server DWARF paths onto locally mounted sources', () => {
  const elf: ParsedElfImage = {
    ...emptyElf,
    dwarfAddressLines: [
      [0x08000200, 'C:\\ci\\workspace\\fw\\src\\main.c', 2],
      [0x08000204, 'C:\\ci\\workspace\\fw\\src\\main.c', 2],
    ],
  };
  const localFiles: SourceFile[] = [
    {
      name: 'main.c',
      path: 'src/main.c',
      language: 'c',
      isLocalMounted: true,
      lines: [
        { file: 'main.c', line: 1, text: 'int main(void) {', addresses: [] },
        { file: 'main.c', line: 2, text: '  return 0;', addresses: [] },
      ],
    },
  ];

  const mapped = computeActiveSourceFiles(elf, localFiles, [
    { id: 'r1', fromPrefix: 'C:/ci/workspace/fw/', toPrefix: '' },
  ]);
  assert.deepEqual(mapped[0]!.lines[1]!.addresses, [0x08000200, 0x08000204]);
});

test('computeCoreSlots resolves multi-core AP/Hart topology per chip family', () => {
  assert.equal(computeCoreSlots('RISCV_RV32', 'hpm5100evk').length, 1);
  const h7 = computeCoreSlots('ARM_CORTEX_M', 'stm32h747xi');
  assert.equal(h7.length, 2);
  assert.equal(h7[1]!.apOrHart, 3);
  assert.equal(computeCoreSlots('ARM_CORTEX_M', 'rp2040').length, 2);
});

import { parseDwarfLineSection } from '../src/engine/dwarfLineParser';
import { disassembleCodeSection } from '../src/engine/disassembler';

test('DWARF rows use the last view at a PC, include zero and exclude sequence ends', () => {
  const header = [
    1, 1, 1, 251, 14, 13, ...Array(12).fill(0), 0,
    ...Buffer.from('main.c'), 0, 0, 0, 0, 0,
  ];
  const program = [
    0, 5, 2, 0, 0, 0, 0, // set address 0
    1, 3, 34, 1, // two rows at 0, the second selects line 35
    2, 4, 3, 1, 1, // advance to PC 4, line 36
    2, 20, 0, 1, 1, // end sequence at PC 24
  ];
  const unit = [4, 0, header.length, 0, 0, 0, ...header, ...program];
  const { addressToLine } = parseDwarfLineSection(Uint8Array.of(unit.length, 0, 0, 0, ...unit), true, 32);
  assert.deepEqual([...addressToLine].map(([pc, loc]) => [pc, loc.line, loc.endAddress]),
    [[0, 35, 4], [4, 36, 24]]);
});

test('disassembly includes code beyond the old 2500 instruction cutoff', () => {
  const code = new Uint8Array(6000);
  const decoded = disassembleCodeSection(code, 0x1000, 'RISCV_RV32', true, []);
  assert.equal(decoded.at(-1)?.address, 0x1000 + 5998);
});

test('mounted files with duplicate names use unique directory suffixes and never merge', () => {
  const source = (path: string): SourceFile => ({
    path, name: 'main.c', language: 'c',
    lines: [{ line: 1, file: 'main.c', text: 'int main(void)', addresses: [] }],
  });
  const elf: ParsedElfImage = { ...emptyElf, dwarfAddressLines: [
    [8, '/ci/app/./main.c', 1], [4, '/ci/app/main.c', 1], [10, '/ci/boot/main.c', 1],
  ] };
  const mapped = computeActiveSourceFiles(elf, [source('project/app/main.c'), source('project/boot/main.c')], []);
  assert.deepEqual(mapped.map(f => f.lines[0]!.addresses), [[4, 8], [10]]);
  assert.deepEqual(computeActiveSourceFiles(elf, [source('main.c')], [])[0]!.lines[0]!.addresses, []);
});

test('hardware selection starts empty and stays locked while a connection opens', () => {
  const initial = useSessionStore.getInitialState();
  assert.equal(initial.selectedChipId, '');
  assert.equal(computeDownloadPlan({ ...emptyElf, fileSize: 128 }, '', false, false, null), null);
  const before = useSessionStore.getState();
  try {
    before.setSelectedProbeSerial('probe-A');
    before.setSelectedChipId('hpm6750');
    before.setProbe(p => ({ ...p, status: 'connecting' }));
    before.setSelectedProbeSerial('probe-B');
    before.setSelectedChipId('hpm5100evk');
    assert.equal(useSessionStore.getState().selectedProbeSerial, 'probe-A');
    assert.equal(useSessionStore.getState().selectedChipId, 'hpm6750');
  } finally {
    useSessionStore.setState({ probe: before.probe });
    before.setSelectedProbeSerial(before.selectedProbeSerial);
    before.setSelectedChipId(before.selectedChipId);
  }
});

test('auto ISA follows SoC and ELF; strict validation and family presets stay opt-in', () => {
  const initial = useFirmwareStore.getState();
  const session = useSessionStore.getState();
  const fw = useFirmwareStore.getState;
  try {
    const elf = {
      ...initial.elf,
      header: { ...initial.elf.header, architecture: 'RISCV_RV32' as const },
      instructions: [],
    };
    session.setSelectedChipId('hpm5100evk');
    initial.setElf(elf);
    assert.equal(fw().activePresetId, 'auto');
    assert.equal(fw().riscvSubset.F, true);
    assert.equal(fw().riscvSubset.D, false);
    assert.equal(fw().riscvSubset.Zba, true);
    assert.equal(fw().riscvSubset.Zbc, true);
    assert.equal(fw().riscvSubset.Zicsr, true);
    assert.equal(fw().riscvSubset.XAndes, true);

    session.setSelectedChipId('hpm6750');
    assert.equal(fw().riscvSubset.F, true);
    assert.equal(fw().riscvSubset.D, true);
    assert.equal(fw().riscvSubset.Zba, false);
    assert.equal(fw().riscvSubset.XAndes, true);

    const declared = { ...fw().riscvSubset, D: false, Zba: true };
    session.setSelectedChipId('hpm5100evk');
    initial.setElf({
      ...elf,
      header: { ...elf.header, riscvExtensions: declared },
      instructions: [{ address: 0, bytes: Uint8Array.of(2, 96), bytesHex: '02 60',
        size: 2, mnemonic: 'c.flwsp', operands: 'ft0, 0(sp)', isaExt: 'C+F+D' }],
    });
    assert.equal(fw().riscvSubset.D, true);
    assert.equal(fw().riscvSubset.Zba, true);
    assert.equal(declared.D, false);

    // Strict validation uses only the selected SoC baseline, ignoring ELF/decoded extensions.
    initial.setRiscvPreset('strict');
    assert.equal(fw().activePresetId, 'strict');
    assert.equal(fw().riscvSubset.D, false);
    assert.equal(fw().riscvSubset.F, true);
    assert.equal(fw().riscvSubset.Zba, true);
    assert.equal(fw().riscvSubset.Zicsr, true);

    // Strict mode follows the selected SoC.
    session.setSelectedChipId('hpm6750');
    assert.equal(fw().activePresetId, 'strict');
    assert.equal(fw().riscvSubset.D, true);
    assert.equal(fw().riscvSubset.Zba, false);
    assert.equal(fw().riscvSubset.XAndes, true);

    // Family presets are fixed compatibility profiles and survive chip switches.
    const presets = riscvSubsetPresets();
    assert.equal(presets.length, 3);
    const d25 = presets.find((p) => !p.extensions.D);
    assert.ok(d25);
    assert.ok(d25!.extensions.Zba && d25!.extensions.XAndes);
    initial.setRiscvPreset(d25!.id);
    assert.equal(fw().activePresetId, d25!.id);
    assert.equal(fw().riscvSubset.D, false);
    session.setSelectedChipId('hpm6750');
    assert.equal(fw().riscvSubset.D, false);

    initial.setRiscvPreset('auto');
    assert.equal(fw().activePresetId, 'auto');
    assert.equal(fw().riscvSubset.D, true);
    initial.toggleRiscvExtension('D');
    assert.equal(fw().activePresetId, 'custom');
    assert.equal(fw().riscvSubset.D, false);
    initial.setRiscvPreset('auto');
    assert.equal(fw().activePresetId, 'auto');
    assert.equal(fw().riscvSubset.D, true);
    assert.equal(fw().riscvSubset.XAndes, true);
  } finally {
    session.setSelectedChipId(session.selectedChipId);
    useFirmwareStore.setState(initial);
  }
});

test('every HPMicro family exposes catalog ISA data and matching extension capabilities', () => {
  const expectB = new Set(['HPM5100', 'HPM5300', 'HPM5E00', 'HPM6E00', 'HPM6P00']);
  for (const chip of targetChoices('HPMicro', 'chip')) {
    assert.match(chip.coreArch ?? '', /^RV32IMAFDC_/i, chip.id);
    assert.ok(chip.riscvIsa, chip.id);
    const ext = parseRiscvIsaString(chip.riscvIsa);
    assert.equal(ext.I && ext.M && ext.A && ext.F && ext.C, true, chip.id);
    assert.equal(ext.D, chip.family !== 'HPM5100', chip.id);
    const hasB = expectB.has(chip.family);
    assert.equal(ext.Zba, hasB, chip.id);
    assert.equal(ext.Zbb, hasB, chip.id);
    assert.equal(ext.Zbc, hasB, chip.id);
    assert.equal(ext.Zbs, hasB, chip.id);
    assert.equal(ext.Zicsr && ext.Zifencei && ext.XAndes, true, chip.id);
  }
  for (const board of targetChoices('HPMicro', 'board')) {
    assert.ok(board.coreArch, board.id);
    assert.ok(board.riscvIsa, board.id);
    assert.equal(board.coreArch, supportedTarget(board.socId)?.coreArch, board.id);
  }
  const parsed = parseRiscvIsaString(
    'rv32i2p1_m2p0_a2p1_c2p0_b1p0_zicsr2p0_zifencei2p0_zmmul1p0_zca1p0_zba1p0_zbb1p0_zbc1p0_zbs1p0',
  );
  assert.deepEqual(
    [parsed.I, parsed.M, parsed.A, parsed.C, parsed.Zicsr, parsed.Zifencei, parsed.Zba, parsed.Zbb, parsed.Zbc, parsed.Zbs],
    [true, true, true, true, true, true, true, true, true, true],
  );
  const andes = parseRiscvIsaString('rv32imafdcp');
  assert.equal(andes.D && andes.XAndes, true);
});

test('popout sync sends ELF only on handshake and firmware replacement', async () => {
  const { startMainWindowSyncHost, windowSyncOwnerId } = await import('../src/services/windowSync');
  const messages: import('../src/services/windowSync').WindowSyncSnapshot[] = [];
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const initial = useDebugStore.getState();
  const ui = useUiStore.getState();
  const savedChannel = globalThis.BroadcastChannel;
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const fw = useFirmwareStore.getState();
  const session = useSessionStore.getState();
  let hello: (panel?: string) => void = () => {};
  let bye = () => {};
  let flush: (() => void) | undefined;
  class Channel {
    onmessage?: (event: { data: { kind: string; client: string; owner: string; panel?: string } }) => void;
    constructor() {
      hello = panel => this.onmessage?.({ data: { kind: 'POPOUT_HELLO', owner: windowSyncOwnerId, client: 'test', panel } });
      bye = () => this.onmessage?.({ data: { kind: 'POPOUT_BYE', owner: windowSyncOwnerId, client: 'test' } });
    }
    postMessage(msg: import('../src/services/windowSync').SyncMessage) {
      if (msg.kind === 'STATE_SNAPSHOT') messages.push(msg);
    }
    close() {}
  }
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{
    setTimeout: (callback: () => void) => { flush = callback; return 1; },
    clearTimeout: () => {},
  }});
  globalThis.BroadcastChannel = Channel as unknown as typeof BroadcastChannel;
  const stop = startMainWindowSyncHost();
  try {
    session.setSelectedChipId(session.selectedChipId);
    assert.equal(typeof flush, 'undefined');
    hello();
    assert.equal(messages[0]!.elf, fw.elf);
    session.setSelectedChipId(session.selectedChipId);
    assert.ok(flush);
    flush();
    assert.equal('elf' in messages[1]!, false);
    const next = { ...fw.elf };
    fw.setElf(next);
    flush();
    assert.equal(messages[2]!.elf, next);
    hello();
    assert.equal(messages[3]!.elf, next);

    const frame = { level: 1, address: 0x102, sp: 0x8000, functionName: 'main' };
    useDebugStore.setState({
      hardwareCallStack: [frame], selectedFrame: frame, stopLabel: '单步完成',
      disconnectedSnapshot: initial.snapshot, liveRunningWatch: false, followPc: false,
    });
    useUiStore.setState({diskNotice: 'Updated'});
    flush();
    const payload = structuredClone(messages[4]!);
    assert.deepEqual(Object.keys(payload.debug).sort(), Object.entries(initial)
      .filter(([, value]) => typeof value !== 'function').map(([key]) => key).sort());
    assert.equal(payload.debug.selectedFrame, payload.debug.hardwareCallStack?.[0]);
    assert.equal(payload.debug.liveRunningWatch, false);
    assert.equal(payload.debug.stopLabel, '单步完成');
    assert.equal(payload.debug.disconnectedSnapshot, payload.debug.snapshot);
    assert.equal(payload.diskNotice, 'Updated');
    assert.equal('offlineCrashDump' in payload, false);
    assert.equal('elf' in payload, false);
    bye();
    flush = undefined;
    initial.toggleLiveRunningWatch();
    assert.equal(flush, undefined);
    hello();
    assert.equal(messages[5]!.elf, next);
    assert.equal('profiles' in messages[5]!, false);
    assert.equal('coverage' in messages[5]!, false);
    hello('profiling');
    assert.ok(messages[6]!.profiles instanceof Map);
    assert.equal('coverage' in messages[6]!, false);
    initial.bumpCoverageVersion();
    assert.ok(flush);
    (flush as () => void)();
    assert.equal('profiles' in messages[7]!, false);
    initial.bumpProfilingVersion();
    (flush as () => void)();
    assert.ok(messages[8]!.profiles instanceof Map);
    hello('code-disasm');
    assert.ok(messages[9]!.coverage instanceof Map);
    assert.equal('profiles' in messages[9]!, false);
  } finally {
    stop();
    useDebugStore.setState(initial, true);
    useUiStore.setState(ui, true);
    useFirmwareStore.setState(fw);
    globalThis.BroadcastChannel = savedChannel;
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('detached tabs transfer ownership only after their own popup and return acknowledgement', async () => {
  const { openPopoutPanelWindow, startMainWindowSyncHost, windowSyncOwnerId } = await import('../src/services/windowSync');
  type SyncMessage = import('../src/services/windowSync').SyncMessage;
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevChannel = globalThis.BroadcastChannel;
  let host: { onmessage?: (event: { data: SyncMessage }) => void } | undefined;
  const messages: SyncMessage[] = [];
  let opened = '';
  let ready = 0;
  let returned = 0;
  let allowReturn = false;
  let restoredAddress = 0;
  let operations = 0;
  const firmware = useFirmwareStore.getState();
  class Channel {
    onmessage?: (event: { data: SyncMessage }) => void;
    constructor() { host = this; }
    postMessage(msg: SyncMessage) { messages.push(msg); }
    close() {}
  }
  Object.defineProperty(globalThis, 'window', {configurable: true, value: {
    location: { origin: 'https://localhost', pathname: '/' },
    setTimeout, clearTimeout,
    open(url: string) { opened = url; return { closed: false, close() {} }; },
  }});
  globalThis.BroadcastChannel = Channel as unknown as typeof BroadcastChannel;
  useFirmwareStore.setState({ elf: { ...firmware.elf, workspaceKey: 'detach-workspace-a' } });
  const stop = startMainWindowSyncHost(() => { operations++; });
  const detachId = 'panel-instance-test';
  try {
    const opening = openPopoutPanelWindow('memory-hex', 'Memory', { initialBaseAddr: 0x20000000 }, {
      detachId, onReady: () => { ready++; },
      onReturn: state => {
        if (!allowReturn) return false;
        returned++;
        if (state?.panel === 'memory-hex') restoredAddress = state.address;
      },
    });
    const url = new URL(opened);
    assert.equal(url.searchParams.get('owner'), windowSyncOwnerId);
    assert.equal(url.searchParams.get('detachId'), detachId);
    const msg = { kind: 'POPOUT_HELLO' as const, owner: 'other-main-tab', client: 'popup', panel: 'memory-hex', detachId };
    host?.onmessage?.({ data: msg });
    assert.equal(ready, 0);
    host?.onmessage?.({ data: { ...msg, owner: windowSyncOwnerId } });
    assert.equal(ready, 0);
    host?.onmessage?.({ data: { ...msg, owner: windowSyncOwnerId, kind: 'POPOUT_READY' } });
    await opening;
    assert.equal(ready, 1);
    const rpc = { kind: 'POPOUT_RPC' as const, owner: windowSyncOwnerId, client: 'popup', command: { op: 'resetProfiling' as const } };
    host?.onmessage?.({ data: rpc });
    assert.equal(operations, 1);
    useFirmwareStore.setState({ elf: { ...firmware.elf, workspaceKey: 'detach-workspace-b' } });
    host?.onmessage?.({ data: rpc });
    assert.equal(operations, 1, 'an inactive ELF window must not act on the new workspace');
    host?.onmessage?.({ data: { ...msg, owner: windowSyncOwnerId, kind: 'POPOUT_RETURN', client: 'other-popup' } });
    assert.equal(returned, 0);
    const dockBack = { ...msg, owner: windowSyncOwnerId, kind: 'POPOUT_RETURN' as const, state: { panel: 'memory-hex' as const, address: 0x20002000 } };
    host?.onmessage?.({ data: dockBack });
    assert.equal(returned, 0);
    assert.deepEqual(messages.at(-1), { kind: 'POPOUT_RETURN_ACK', owner: windowSyncOwnerId, client: 'popup', accepted: false });
    allowReturn = true;
    host?.onmessage?.({ data: dockBack });
    assert.equal(returned, 1);
    assert.equal(restoredAddress, 0x20002000);
    assert.deepEqual(messages.at(-1), { kind: 'POPOUT_RETURN_ACK', owner: windowSyncOwnerId, client: 'popup', accepted: true });
    // A lost ACK must not restore the panel a second time or strand a valid retry.
    host?.onmessage?.({ data: { ...msg, owner: windowSyncOwnerId, kind: 'POPOUT_RETURN' } });
    assert.equal(returned, 1);
    assert.deepEqual(messages.at(-1), { kind: 'POPOUT_RETURN_ACK', owner: windowSyncOwnerId, client: 'popup', accepted: true });
  } finally {
    stop();
    useFirmwareStore.setState(firmware);
    globalThis.BroadcastChannel = prevChannel;
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

import { StepQueue } from '../src/engine/stepQueue';
import { compileNativeRule } from '../src/engine/nativeBreakpoint';
import type { Breakpoint } from '../src/types/debugger';

test('step queue batches adjacent instructions only, drains FIFO, stops on cancellation', async () => {
  const q = new StepQueue();
  const seen: string[] = [];
  const dispatch = async (mode: string, count: number) => {
    seen.push(mode + count);
    if (mode === 'out') q.cancel();
    return count;
  };
  await Promise.all((['inst','inst','over','inst','out','into'] as const).map(m => q.submit(m, dispatch)));
  assert.deepEqual(seen, ['inst2','over1','inst1','out1']);
  assert.equal(q.busy, false);
  await Promise.all(Array.from({length: 10}, () => q.submit('inst', dispatch)));
  assert.deepEqual(seen.slice(-2), ['inst8','inst2']);
});

test('step queue does not replay on failure or cancellation before dispatch', async () => {
  const q = new StepQueue();
  let ran = 0;
  const fail = async () => { ran++; throw Error('unknown target state'); };
  const first = q.submit('inst', fail);
  q.cancel();
  await first;
  assert.equal(ran, 0);
  await assert.rejects(q.submit('inst', fail), /unknown target/);
  assert.equal(ran, 1);
  assert.equal(q.busy, false);
});

test('native gate accepts RV32 register comparisons and hit gates only', () => {
  const base: Breakpoint = { address: 0x80000004, enabled: true, type: 'HW', id: 'b', hitCount: 2 };
  const gate = compileNativeRule({ ...base, condition: '$sp > 0x200000', hitCondition: 'hit % 4 == 3' });
  assert.equal(gate?.reg, 2);
  assert.deepEqual(gate?.condition, ['>', 0x200000, 0]);
  assert.deepEqual(gate?.gate, ['%', 4, 3]);
  assert.deepEqual(compileNativeRule({ ...base, condition: '$hit != 4' })?.condition, ['!=',4,0]);
  assert.deepEqual(compileNativeRule({ ...base, hitCondition: '9' })?.gate, ['>=',9,0]);
  for (const condition of ['x32 == 0', 'x1 && x2', '*ptr', 'count > 9', 'a0 < -1', 'x0==4294967296'])
    assert.equal(compileNativeRule({ ...base, condition }), undefined);
  assert.equal(compileNativeRule({ ...base, hitCondition: '%0' }), undefined);
  assert.equal(compileNativeRule({ ...base, condition: 'x0 == 0', logMessage: '{hit}' }), undefined);
});

test('instruction index preserves image order across overlaps, high addresses and Thumb aliases', async () => {
  const { instructionAt } = await import('../src/engine/instructionIndex');
  const rows = [4, 5, 8, 0x80000000, 0, 2, 4, 4, 0xfffffff0].map(address =>
    ({ address, bytes: new Uint8Array(2), bytesHex: '0000', mnemonic: 'nop', operands: '', size: 2 as const }));
  for (const addr of [0, 1, 2, 4, 5, 7, 8, 0x80000000, 0xfffffff1, 0xffffffff]) {
    assert.equal(instructionAt(rows, addr), rows.find(r => r.address === addr));
    assert.equal(instructionAt(rows, addr, true), rows.find(r => (r.address & ~1) === (addr & ~1)));
  }
  assert.equal(instructionAt([], 0), undefined);
});

test('native steps submit while the first result is withheld; source commands remain barriers', async () => {
  type Snap = { continuable: boolean; pc: number };
  const q = new StepQueue<Snap>();
  const events: string[] = [];
  const finish: ((s: Snap) => void)[] = [];
  const native = {
    async send(count: number) {
      events.push('send' + count);
      return new Promise<Snap>(done => finish.push(done));
    },
    async publish(s: Snap) { events.push('show' + s.pc); },
  };
  const submit = (mode: 'inst' | 'into' | 'over') =>
    q.submit(mode, async () => { events.push('over'); return 1; }, native);
  const pending = submit('inst');
  await Promise.resolve();
  const queued = [submit('inst'), submit('inst'), submit('into'), submit('over')];
  await Promise.resolve();
  assert.deepEqual(events, ['send1', 'send2', 'send1']);
  finish[2]!({ continuable: true, pc: 8 });
  finish[1]!({ continuable: true, pc: 6 });
  finish[0]!({ continuable: true, pc: 2 });
  await Promise.all([pending, ...queued]);
  assert.deepEqual(events, ['send1', 'send2', 'send1', 'show8', 'over']);
});

test('a non-step stop terminates a native pipeline even when later receipts reject', async () => {
  const q = new StepQueue<{ continuable: boolean }>();
  const published: boolean[] = [];
  let sends = 0;
  const pending = Array.from({ length: 16 }, () => q.submit('inst', async () => assert.fail(), {
    async send(count) {
      assert.equal(count, 8);
      if (++sends === 2) throw Error('Step chain stopped');
      return { continuable: false };
    },
    async publish(s) { published.push(s.continuable); },
  }));
  assert.throws(() => q.submit('inst', async () => 1), /已满/);
  await Promise.all(pending);
  assert.equal(sends, 2);
  assert.deepEqual(published, [false]);
  assert.equal(q.busy, false);
});

test('cancellation discards submitted results and a failed chain is never replayed', async () => {
  const q = new StepQueue<{ continuable: boolean }>();
  let sends = 0;
  const submit = () => q.submit('inst', async () => assert.fail(), {
    async send() {
      if (++sends === 1) q.cancel();
      else throw Error('lost command');
      return { continuable: true };
    },
    async publish() { assert.fail('cancelled snapshot'); },
  });
  await submit();
  await assert.rejects(submit(), /lost command/);
  assert.equal(sends, 2);
});

import { parseElfAsync } from '../src/engine/elfAsyncLoader';
import { buildRiscvRv32gcbDemoElf } from './fixtures/demoFirmwareBuilder';
import { finishElf, hardwareFrameBatch, hardwareFrames } from '../src/engine/nativeDebug';

test('desktop uses native line ranges and reuses frames only for the matching image and PC', async () => {
  const { rawBytes: bytes, instructions } = buildRiscvRv32gcbDemoElf();
  const [first, second] = instructions;
  assert.ok(first && second);
  const pc = first.address;
  const calls: string[] = [];
  const frame = { level: 0, functionName: 'entry', sp: 0x200000, address: pc };
  const stop = { id: 41, pc, frames: [frame], plan: { line: [pc], call: null, out: null } };
  const host = {
    invoke(cmd: string, args: unknown) {
      calls.push(cmd);
      if (cmd === 'probex_index_elf') {
        assert.equal(args, bytes);
        return { id: 41, files: ['demo/main.c'], rows: [[pc, second.address, 0, 37]],
          unitCount: 1, types: {}, variables: [] };
      }
      if (cmd === 'probex_finish_elf') {
        assert.deepEqual(args, { id: 41, activate: true });
        return;
      }
      assert.equal(cmd, 'probex_debug_stops');
      return (args as { contexts: unknown[] }).contexts.map(() => stop);
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { configurable: true, value: host });
  try {
    const elf = await parseElfAsync(bytes, 'demo.elf');
    await finishElf(elf.nativeImageId, true);
    assert.deepEqual(elf.dwarfAddressLines, [[pc, 'demo/main.c', 37]]);
    assert.equal(elf.instructions[0]!.sourceFile, 'main.c');
    assert.equal(elf.instructions[1]!.sourceLine, undefined);
    const frames = (capture: typeof stop) => hardwareFrames(elf, { pc }, frame.sp, new Uint8Array(8), capture);
    assert.equal(await frames(stop), stop.frames);
    assert.deepEqual(calls, ['probex_index_elf', 'probex_finish_elf']);
    await frames({ ...stop, id: 40 });
    await frames({ ...stop, pc: pc + 2 });
    assert.deepEqual(calls.slice(2), ['probex_debug_stops', 'probex_debug_stops']);
    const context = { registers: { pc }, sp: frame.sp, bytes: new Uint8Array(8) };
    assert.equal((await hardwareFrameBatch(elf, [context, context])).length, 2);
    assert.deepEqual(calls.slice(4), ['probex_debug_stops']);
  } finally {
    if (previous) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', previous);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
  }
});

test('panel frames publish immediately, coalesce bursts, and never delay the first stop after reset', async () => {
  const { panelFrames } = await import('../src/engine/panelFrames');
  const callbacks = new Map<number, FrameRequestCallback>();
  const seen: number[] = [];
  let sequence = 0, value = 0;
  const frames = panelFrames(() => seen.push(value), cb => {
    const id = sequence++;
    callbacks.set(id, cb);
    return id;
  }, id => callbacks.delete(id));
  const tick = () => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const cb of pending) cb(0);
  };
  for (value = 1; value < 1000; value++) frames.update();
  assert.deepEqual(seen, [1]);
  assert.equal(callbacks.size, 1);
  value = 999;
  tick();
  assert.deepEqual(seen, [1, 999]);
  value = 1000;
  frames.update();
  frames.reset();
  assert.equal(callbacks.size, 0);
  value = 1;
  frames.update();
  assert.deepEqual(seen, [1, 999, 1]);
  tick();
  assert.equal(callbacks.size, 0);
  assert.deepEqual(seen, [1, 999, 1]);
});

test('desktop delivery timings join by session and serial, reject missing and duplicate replies', async () => {
  const { deliveryReport } = await import('./fixtures/deliveryReport');
  const frames = Array.from({ length: 63 }, (_, serial) => ({
    session: 1, serial, frames: 1, full: serial === 62 ? 21 : 10,
  }));
  const encoded = frames.map(({ serial }) => [1, serial, serial * 10000 + 250]);
  const callbacks = frames.map(({ serial }) => [1, serial, serial * 11]).reverse();
  const lines = (events: number[][]) => [
    'Delivery encoded ' + JSON.stringify(encoded),
    'Delivery dispatch ' + JSON.stringify(events),
    'Delivery frame-boundaries ' + JSON.stringify(frames),
  ];
  const report = deliveryReport(lines([...callbacks, [2, 0, 123]]));
  assert.deepEqual(report.encodedToCallback, [30.75, 58.75, 61.75]);
  assert.deepEqual(report.late.map((s: { id: string }) => s.id), ['1/62']);
  assert.throws(() => deliveryReport(lines(callbacks.slice(1))), /Unmatched/);
  assert.throws(() => deliveryReport(lines([...callbacks, callbacks[0]!])), /Duplicate/);
});

test('virtual source list includes the destination in its first render before scroll events', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VirtualList } = await import('../src/ui/VirtualList');
  const items = Array.from({ length: 1000 }, (_, index) => index);
  const render = (focusIndex: number) => renderToStaticMarkup(createElement(VirtualList<number>, {
    items, rowHeight: 20, overscan: 3, focusIndex,
    renderRow: index => 'row-' + index + '!',
  }));
  for (const index of [777, 999]) {
    const markup = render(index);
    assert.ok(markup.includes('row-' + index + '!'));
    assert.ok(!markup.includes('row-0!'));
  }
  assert.ok(render(-1).includes('row-0!'));
});

test('code windows preserve context and keep the target visible near both ends', async () => {
  const { windowTop } = await import('../src/engine/codeNavigation');
  assert.equal(windowTop(200, 18, 20, 400, 200), 200);
  assert.equal(windowTop(200, -1, 20, 400, 200), 200);
  for (const viewport of [20, 39, 180, 420, 4040]) {
    for (const row of [0, 1, 3, 22, 198, 199]) {
      const top = windowTop(1800, row, 20, viewport, 200);
      assert.ok(top >= 0 && top <= row * 20 && top + viewport >= (row + 1) * 20);
      assert.equal(windowTop(top, row, 20, viewport, 200), top);
    }
  }
});

test('caller context exposes only recovered read-only PC and SP, stop reason requires evidence', async () => {
  const { callerRegisters, stopLabel } = await import('../src/engine/codeNavigation');
  const rows = callerRegisters({ level: 1, address: 0x102, sp: 0x8000, functionName: 'main' });
  assert.deepEqual(rows.map(r => [r.name, r.value, r.readOnly]), [['PC', 0x102, true], ['SP', 0x8000, true]]);
  assert.equal(stopLabel(2, true), '断点命中');
  assert.equal(stopLabel(2, false), '硬件触发');
  assert.equal(stopLabel(4, true), '单步完成');
  assert.equal(stopLabel(2, false, {completed:true}), '单步完成');
  assert.equal(stopLabel(2, true, {completed:true}), '断点命中');
  assert.equal(stopLabel(2, true, {cursor:true}), '已到达光标');
  assert.equal(stopLabel(2, true, {notice:'未确认原任务'}), '未确认原任务');
  assert.equal(stopLabel(4, false, {irq:7}), '中断现场 IRQ 7');
  assert.equal(stopLabel(3, false, {irq:7}), '请求暂停');
  assert.equal(stopLabel(undefined, true), null);
});

test('resuming drops the selected caller and explicit session cleanup forgets retained context', async () => {
  const { useDebugStore } = await import('../src/stores/useDebugStore');
  const initial = useDebugStore.getState();
  const caller = { level: 1, address: 0x102, sp: 0x8000, functionName: 'main' };
  try {
    useDebugStore.setState({ selectedFrame: caller, stopLabel: '断点命中', followPc: false });
    initial.setStatus('running');
    assert.equal(useDebugStore.getState().selectedFrame, null);
    assert.equal(useDebugStore.getState().stopLabel, null);
    useDebugStore.setState({ disconnectedSnapshot: initial.snapshot });
    initial.setHardwareCallStack(null);
    assert.equal(useDebugStore.getState().disconnectedSnapshot, null);
    assert.equal(useDebugStore.getState().followPc, true);
  } finally {
    useDebugStore.setState(initial, true);
  }
});

test('inspection reads stop at RAM bank boundaries and reject unverified ranges', async () => {
  const { ramRange, ramPageSize } = await import('../src/engine/inspection');
  const chip = 'hpm5100evk';
  assert.equal(ramPageSize(chip, 0x21fff0), 16);
  assert.equal(ramPageSize(chip, 0x200000), 256);
  assert.equal(ramPageSize(chip, 0x220000), 0);
  assert.equal(ramPageSize(chip, 0xf4001800), 0);
  assert.equal(ramRange(chip, 0x21fffe, 4), false);
  assert.equal(ramRange(chip, 0xffffffff, 4), false);
  assert.equal(ramRange('unknown', 0x20000000, 4), false);
  assert.equal(ramRange('stm32f407vg', 0x20000000, 4), true);
});

test('native Watch preserves current and previous bits across type and display switches', async () => {
  const { WorkbenchSnapshot, emptyElf } = await import('../src/engine/workbenchSnapshot');
  const { displayValue, valueChanged } = await import('../src/engine/inspection');
  const cache = new WorkbenchSnapshot(emptyElf);
  const address = 0x200000;
  const id = cache.addWatchVariable('word', address, 'u32').watchVariables[0]!.id;
  for (const value of [0x3f800000, 0xc0000000]) cache.applyNative([{address, type: 'u32', value, bits: value}]);
  const w = cache.changeWatchType(id, 'f32').watchVariables[0]!;
  assert.equal(w.value, -2);
  assert.equal(w.prevValue, 1);
  assert.equal(displayValue(w.value, w.type, 'hex'), '0xc0000000');
  assert.equal(displayValue(w.value, w.type, 'bin').replaceAll(' ', ''), '11' + '0'.repeat(30));
  assert.equal(cache.changeWatchType(id, 'i32').watchVariables[0]!.value, -1073741824);
  cache.applyNative([{address, type:'i32', value:0x7fc00001, bits:0x7fc00001}]);
  assert.ok(Number.isNaN(cache.changeWatchType(id, 'f32').watchVariables[0]!.value));
  assert.equal(cache.changeWatchType(id, 'hex32').watchVariables[0]!.value, 0x7fc00001);
  cache.applyNative([]);
  assert.ok(Number.isNaN(cache.changeWatchType(id, 'u32').watchVariables[0]!.value));
  assert.equal(valueChanged(NaN, NaN), false);
  assert.equal(valueChanged(1, NaN), false);
});

test('field deltas follow member identity and reset on the next unchanged sample', async () => {
  const { WorkbenchSnapshot, emptyElf } = await import('../src/engine/workbenchSnapshot');
  const cache = new WorkbenchSnapshot(emptyElf);
  const address = 0x200000;
  cache.addWatchVariable('object', address, 'u32');
  const field = (n: number) => ({name:'sub.x',address,offset:0,typeName:'unsigned',valueText:String(n),rawValue:n});
  const sample = (n: number) => cache.applyNative([{address,type:'u32',value:n,children:[field(n)]}]).watchVariables[0]!.children![0]!;
  assert.ok(!sample(0).changed);
  assert.equal(sample(1).previousText, '0');
  assert.ok(!sample(1).changed);
  cache.applyNative([]);
  assert.ok(!sample(2).changed);
});

test('watch input requires a complete in-range value of the edited type', async () => {
  const { parseWatchInput } = await import('../src/engine/inspection');
  assert.equal(parseWatchInput('0xffffffff', 'hex32'), 4294967295);
  assert.equal(parseWatchInput('FFg', 'hex32'), undefined);
  assert.equal(parseWatchInput('1.25e-3', 'f32'), 0.00125);
  assert.equal(parseWatchInput('1e90', 'f32'), undefined);
  assert.equal(parseWatchInput('-2147483648', 'i32'), -2147483648);
  assert.equal(parseWatchInput('-2147483649', 'i32'), undefined);
  assert.equal(parseWatchInput('1.3', 'u32'), undefined);
  assert.equal(parseWatchInput('-1', 'u32'), undefined);
});

test('workspace identity isolates same-name ELFs and migrates a legacy profile only once', async () => {
  const { workspaceKey, readProfile, profileKey, sameBuildFamily } = await import('../src/engine/workspaceCache');
  const elf = {...emptyElf, fileName:'isolated.elf', fileSize:3};
  const a = await workspaceKey(elf.fileName, Uint8Array.of(1,2,3));
  const b = await workspaceKey(elf.fileName, Uint8Array.of(1,2,4));
  assert.notEqual(a,b);
  assert.equal(a, await workspaceKey(elf.fileName, Uint8Array.of(1,2,3)));
  const data = JSON.stringify({version:2, architecture:elf.header.architecture, elfFileName:elf.fileName, memory:0, breakpoints:[], watchpoints:[]});
  const legacy = 'probex.profile.v1.' + elf.fileName;
  const migration = 'probex.migrated.' + elf.fileName;
  try {
    localStorage.setItem(legacy, data);
    assert.equal(readProfile(a,elf)?.memory,0);
    localStorage.setItem(profileKey(a),data);
    localStorage.setItem(migration,a);
    assert.equal(readProfile(b,elf),undefined);
    localStorage.setItem(profileKey(b),'broken');
    assert.equal(readProfile(b,elf),undefined);
    assert.equal(readProfile(a,elf)?.memory,0);
    assert.equal(sameBuildFamily(elf,elf),false);
  } finally {
    for (const k of [legacy,migration,profileKey(a),profileKey(b)]) localStorage.removeItem(k);
  }
});

test('restoring a Watch definition keeps its layout and channel choice without stale samples', async () => {
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const elf: ParsedElfImage = {...emptyElf, dwarfTypes: { S:{name:'S',kind:'struct',byteSize:4,
    fields:[{name:'x',kind:'uint',byteSize:4,offset:0,typeName:'unsigned'}]} }};
  const cache = new WorkbenchSnapshot(elf);
  const definition = {address:0x200000,name:'foo',type:'hex32' as const,typeName:'S',plotEnabled:false};
  const w = cache.restoreWatch(definition).watchVariables[0]!;
  assert.equal(w.typeName,'S');
  assert.equal(w.plotEnabled,false);
  assert.ok(Number.isNaN(w.value));
  assert.equal(w.bits, undefined);
  assert.equal(cache.restoreWatch(definition).watchVariables.length, 1);
});

test('disk replacement waits for two matching stamps, including delete/rename during a build', async () => {
  const { StableChanges } = await import('../src/engine/workspaceFiles');
  const edits = new StableChanges();
  const file = { id: 0, path: 'demo.elf', stamp: 'first' };
  const check = (stamp: string | null) => edits.changes([file], {0: stamp});
  assert.deepEqual(check('partial'), []);
  assert.deepEqual(check(null), []);
  assert.deepEqual(check('partial'), []);
  assert.deepEqual(check('complete'), []);
  assert.deepEqual(check('complete'), [{ ...file, stamp:'complete' }]);
  assert.deepEqual(check('first'), []);
});

test('pre-connect preferences are scoped to serial and chip and require a supported clock', async () => {
  const {preferredLink, rememberLink, supportsLink, persistentSerial} = await import('../src/engine/attachPreference');
  assert.equal(persistentSerial('USB-001:057'), '');
  assert.equal(persistentSerial('WEBUSB-2'), '');
  assert.equal(persistentSerial('PXOB-2'), 'PXOB-2');
  const pref = {serial:'demo-1',chip:'hpm5100evk',kind:1,clockHz:25000000};
  rememberLink(pref);
  assert.deepEqual(preferredLink(pref.serial,pref.chip), pref);
  assert.equal(preferredLink('demo-2',pref.chip,pref),undefined);
  assert.equal(preferredLink(pref.serial,'other',pref),undefined);
  const link = {kind:1, name:'JTAG', available:true, flags:0, maxHz:25000000,
    freqBitmap:[0,0,0,0] as [number,number,number,number],supportedFrequenciesHz:[25000000]};
  assert.equal(supportsLink([link],pref),true);
  assert.equal(supportsLink([{...link,available:false}],pref),false);
  assert.equal(supportsLink([{...link,maxHz:10000000}],pref),false);
  assert.equal(supportsLink([link],{...pref,clockHz:12000000}),false);
});

test('firmware transport frequencies and fallback clock selection handle ProbeX Lite bitmap', async () => {
  const { pickSupportedClockHz, transportFrequenciesHz } = await import('../src/engine/attachPreference');
  const { decodeFreqBitmapHz, PROBEX_BOARD_PROFILES } = await import('../src/engine/probexProtocol');
  assert.equal(PROBEX_BOARD_PROFILES[6], 'ProbeX Lite');
  // ProbeX Lite (akalink_lite) JTAG bitmap: 100k, 500k, 1M, 2M, 5M, 10M, 15M, 20M, 30M
  const liteBitmap: [number, number, number, number] = [0x40108427, 0, 0, (1 << 5) | (1 << 11)];
  const liteFreqs = decodeFreqBitmapHz(liteBitmap);
  assert.deepEqual(liteFreqs, [100_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 15_000_000, 20_000_000, 30_000_000]);
  const rec = { kind: 1, name: 'JTAG', available: true, flags: 0, maxHz: 30_000_000, freqBitmap: liteBitmap, supportedFrequenciesHz: liteFreqs };
  assert.deepEqual(transportFrequenciesHz(rec), liteFreqs);
  assert.deepEqual(transportFrequenciesHz(null), []);
  assert.deepEqual(transportFrequenciesHz({ ...rec, available: false }), []);
  assert.equal(pickSupportedClockHz(liteFreqs, 20_000_000), 20_000_000);
  assert.equal(pickSupportedClockHz(liteFreqs, 25_000_000), 20_000_000);
  assert.equal(pickSupportedClockHz(liteFreqs, 4_000_000), 2_000_000);
  assert.equal(pickSupportedClockHz(liteFreqs, 50_000), 100_000);
  assert.equal(pickSupportedClockHz([], 10_000_000), undefined);
});

test('scopeChannelRejection validates alignment, non-Flash RAM, uncached policy, and scalar types', async () => {
  const { scopeChannelRejection } = await import('../src/engine/watchTypes');
  const elf = {
    header: { architecture: 'RISCV_RV32' as const },
    dwarfTypes: { S: { name: 'S', kind: 'struct' as const, byteSize: 4, fields: [{ name: 'a', kind: 'int' as const, typeName: 'int', byteSize: 4, offset: 0 }] } },
    dwarfVariables: [{ name: 'arr', address: 0x00200100, scope: 'global' as const, array: { kind: 'int' as const, count: 4, stride: 4 as const }, typeName: 'int', byteSize: 16 }],
    noncacheable: [] as [number, number][],
  };
  assert.ok(scopeChannelRejection('hpm5100evk', elf, 0, 'unaligned', 0x00200101, 'u32'));
  assert.ok(scopeChannelRejection('hpm5100evk', elf, 0, 'flash', 0x80000000, 'u32'));
  assert.ok(scopeChannelRejection('hpm6e00evk', elf, 0, 'axi_cached', 0x01200000, 'u32'));
  assert.ok(scopeChannelRejection('hpm6e00evk', elf, 0, 'arr', 0x00200100, 'u32'));
  assert.ok(scopeChannelRejection('hpm6e00evk', elf, 0, 'rec', 0x00200100, 'u32', 'S'));
  assert.equal(scopeChannelRejection('hpm6e00evk', elf, 0, 'wave_count', 0x00200000, 'u32'), null);
  assert.equal(scopeChannelRejection('hpm5100evk', elf, 0, 'wave_ramp', 0x002006b8, 'f32'), null);
});

test('array pages never read past the last element or wrap the address space', async () => {
  const {arrayPage,arrayValues} = await import('../src/engine/inspection');
  const a = {kind:'int',stride:2,count:35} as const;
  assert.deepEqual(arrayPage(0x200000,a,32),{address:0x200040,length:6});
  assert.equal(arrayPage(0x200000,a,35), undefined);
  assert.equal(arrayPage(0xfffffffe,a,0), undefined);
  assert.deepEqual(arrayValues(Uint8Array.of(0,255,255,1,0).subarray(1),a),[-1,1]);
});

test('field writes preserve exact width and reject invalid values', async () => {
  const {encodeField} = await import('../src/engine/inspection');
  assert.deepEqual(encodeField('-128','int',1),Uint8Array.of(128));
  assert.deepEqual(encodeField('0x1234','uint',2),Uint8Array.of(52,18));
  assert.equal(encodeField('-129','int',1),undefined);
  assert.equal(encodeField('65536','uint',2),undefined);
  assert.equal(encodeField('1','float',2),undefined);
  assert.equal(encodeField('1','unknown',4),undefined);
  assert.equal(encodeField('1','struct',4),undefined);
});

test('nested Watch rows keep leaf identity and propagate changes through folded groups', async () => {
  const {visibleMembers} = await import('../src/engine/inspection');
  const field = {name:'a.b.x', offset:4, address:0x200004, typeName:'int', valueText:'1', rawValue:1};
  const fields = [field, {...field,name:'a.b.y',changed:true}, {...field,name:'c.b.x'}];
  const folded = visibleMembers(fields, () => false);
  assert.deepEqual(folded.map(r => [r.path,r.changed]), [['a',true],['c',false]]);
  const rows = visibleMembers(fields, path => path.startsWith('a'));
  assert.deepEqual(rows.map(r => r.path), ['a','a.b','a.b.x','a.b.y','c']);
  assert.equal(rows[2]!.field,field);
  assert.equal(rows[1]!.changed,true);
});

test('local edits respect DWARF signedness and width even for typedefs', async () => {
  const {localBytes} = await import('../src/engine/inspection');
  const {formatTypedScalar} = await import('../src/engine/dwarfInfoParser');
  const local = {name:'v',locationLabel:'CFA-2',typeName:'Sample',isParameter:false,byteSize:2,
    ...formatTypedScalar(0xffff, 'Sample', 2, 'int')};
  assert.equal(local.rawValue,-1);
  assert.deepEqual(localBytes(local,'-2'),new Uint8Array([254,255]));
  assert.equal(localBytes(local,'32768'),undefined);
  assert.equal(localBytes({...local,readOnly:true}, '1'),undefined);
  assert.deepEqual(localBytes({...local,byteSize:1},'0x80'),new Uint8Array([128]));
  assert.equal(localBytes({...local,byteSize:1},'-129'),undefined);
  assert.equal(localBytes({...local,byteSize:8},'1'),undefined);
});

test('cached Watch expansion uses one captured span and never invents missing child bytes', async () => {
  const {materializeStructFields} = await import('../src/engine/dwarfInfoParser');
  const inner = {name:'Inner',kind:'struct' as const,byteSize:4,fields:[
    {name:'level',offset:0,kind:'uint' as const,typeName:'short',byteSize:2},
    {name:'guard',offset:2,kind:'uint' as const,typeName:'short',byteSize:2},
  ]};
  const outer = {name:'Outer',kind:'struct' as const,byteSize:8,fields:[
    {name:'config',offset:4,kind:'struct' as const,typeName:'Inner',byteSize:4},
    {name:'loop',offset:0,kind:'struct' as const,typeName:'Outer',byteSize:8},
  ]};
  let reads = 0;
  const fields = materializeStructFields(outer,0x200000,() => {
    reads++;
    return Uint8Array.of(0,0,0,0,91,0,73);
  }, {Inner:inner,Outer:outer});
  assert.equal(reads,1);
  assert.equal(fields[0]!.address,0x200004);
  assert.equal(fields[0]!.rawValue,91);
  assert.deepEqual(fields.map(f=>f.name),['config.level','loop.config.level','loop.loop.config.level']);
});

test('source hover keeps nested member paths and ignores unsupported bases', async () => {
  const {memberPath} = await import('../src/engine/sourceInspection');
  assert.equal(memberPath('item',' . ','config'),'item.config');
  assert.equal(memberPath('item.config','.','value'),'item.config.value');
  assert.equal(memberPath('p',' -> ','value'),'p->value');
  assert.equal(memberPath('call','().','value'),undefined);
  assert.equal(memberPath('index','].','value'),undefined);
  assert.equal(memberPath(undefined,'.','value'),undefined);
  assert.equal(memberPath('a',' + ','b'),'b');
});

test('source hover honors frame scope and never pins a narrow local as a word', async () => {
  const {localHover} = await import('../src/engine/sourceInspection');
  const lv = {name:'count',typeName:'Alias',scalarKind:'int',raw:65535,byteSize:2,
    isParameter:false,locationLabel:'CFA-4',address:0x200100};
  const frame = {level:0,functionName:'run',address:100,sp:0x200080,locals:[lv]};
  assert.equal(localHover(frame,'count')?.formatted,'-1');
  const computed = localHover({...frame,locals:[{...lv,readOnly:true}]}, 'count');
  assert.equal(computed?.readOnly, true);
  assert.equal(computed?.pin, undefined);
  assert.equal(localHover(frame,'count')?.pin?.type,'i16');
  assert.equal(localHover({...frame,locals:[lv,lv]},'count'),null);
  const wide = {...frame,locals:[{...lv,byteSize:4}]};
  assert.equal(localHover(wide,'count')?.pin?.address,lv.address);
  assert.equal(localHover({...wide,level:1},'count')?.pin,undefined);
});

test('source hover uses the requested leaf, never the first word for a missing member', async () => {
  const {watchedHover} = await import('../src/engine/sourceInspection');
  const w = {id:'1',type:'u32' as const,name:'r',address:0x200000,bits:2,value:2,prevValue:1,plotEnabled:false,color:'',
    children:[{name:'a.x',kind:'uint',typeName:'short',byteSize:2,offset:4,address:0x200004,
      bits:91,rawValue:91,valueText:'91'}]};
  assert.equal(watchedHover(w,'a.x')?.formatted,'91');
  assert.equal(watchedHover(w,'a.x')?.address,0x200004);
  assert.equal(watchedHover(w,'b.x'),null);
});

test('Watch preserves independent aliases, narrow signed values and every double bit', async () => {
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const { displayValue, parseWatchInput, encodeField, arrayValues } = await import('../src/engine/inspection');
  const c = new WorkbenchSnapshot(emptyElf);
  const base = 0x200000;
  c.addWatchVariable('a',base,'u32');
  c.addWatchVariable('a[0]',base,'i8');
  c.addWatchVariable('a[0]',base,'i8');
  c.addWatchVariable('n',base+1,'i16');
  c.addWatchVariable('d',base+4,'f64');
  const bytes = new Uint8Array(12);
  bytes.set([0x80,0xff,0xfe,0x7f]);
  bytes.set(encodeField('1.0000000000000002','float',8)!,4);
  const items = c.cache(base,bytes).watchVariables;
  assert.equal(items.length,4);
  assert.equal(items[1]!.value,-128);
  assert.equal(items[2]!.value,-257);
  assert.equal(items[3]!.value,1+Number.EPSILON);
  assert.equal(displayValue(items[3]!.value,'f64','hex'),'0x3ff0000000000001');
  assert.deepEqual(arrayValues(bytes.subarray(4),{kind:'float',stride:8,count:1}),[1+Number.EPSILON]);
  assert.equal(displayValue(-1,'i8','hex'),'0xff');
  assert.equal(displayValue(-2,'i16','dec'),'-2');
  assert.equal(parseWatchInput('256','u8'),undefined);
  assert.equal(parseWatchInput('-32769','i16'),undefined);
  assert.equal(parseWatchInput('1e90','f64'),1e90);
  assert.equal(parseWatchInput('1e309','f64'),undefined);
  const remaining = c.removeWatchVariable(items[0]!.id).watchVariables;
  assert.equal(remaining[0]!.name,'a[0]');
  assert.ok(Number.isNaN(c.changeWatchType(items[1]!.id,'f64').watchVariables[0]!.value));
});

test('Watch paths resolve against new member offsets and array strides', async () => {
  const {watchPath} = await import('../src/engine/watchTypes');
  const {relocateWatchVariablesOnElf} = await import('../src/engine/projectWorkspace');
  const elf: ParsedElfImage = {...emptyElf,dwarfVariables:[
    {scope:'global',name:'a',address:0x200100,byteSize:16,typeName:'double[2]',array:{kind:'float',stride:8,count:2}},
    {scope:'global',name:'r',address:0x200200,byteSize:8,typeName:'S'},
  ],dwarfTypes:{S:{name:'S',kind:'struct',byteSize:8,fields:[
    {name:'y',offset:6,byteSize:2,typeName:'short',kind:'int'},
  ]}}};
  assert.deepEqual(watchPath(elf,'a[1]'),{name:'a[1]',address:0x200108,type:'f64'});
  assert.equal(watchPath(elf,'a[2]'),undefined);
  const result = relocateWatchVariablesOnElf(['r.y','r.deleted'].map(name=>({name,address:0x200000,type:'u32',plotEnabled:false})),elf);
  assert.deepEqual(result.watchVariables,[{name:'r.y',address:0x200206,type:'i16',plotEnabled:false}]);
});

test('a suspended WebView frame cannot indefinitely hold the last Watch update', async () => {
  const {panelFrames} = await import('../src/engine/panelFrames');
  let fallback: (() => void) | undefined;
  let value = 0, frame = 0;
  const seen: number[] = [], cancelled: number[] = [];
  const frames = panelFrames(() => seen.push(value), () => ++frame, id => cancelled.push(id),
    cb => { fallback = cb; return () => { fallback = undefined; }; });
  frames.update();
  assert.ok(!fallback);
  value = 1;
  frames.update();
  value = 2;
  frames.update();
  (fallback as (() => void) | undefined)?.();
  assert.deepEqual(seen,[0,2]);
  assert.deepEqual(cancelled,[1]);
  frames.update();
  frames.reset();
  assert.equal(fallback,undefined);
  assert.deepEqual(cancelled,[1,2]);
});

test('Scope aliases share physical words and preserve logical order and double width', async () => {
  const { scopeLayout, readScalar } = await import('../src/engine/watchTypes');
  const channels = [
    {address: 0x200018, type: 'f64'}, {address: 0x200003, type: 'i8'},
    {address: 0x200000, type: 'u16'}, {address: 0x200004, type: 'f32'},
    {address: 0x20001c, type: 'u32'},
  ] as const;
  const layout = scopeLayout([...channels]);
  assert.deepEqual(layout.spans, [
    {address: 0x200000, length: 8, offset: 0},
    {address: 0x200018, length: 8, offset: 8},
  ]);
  assert.equal(layout.bytes, 16);
  const dv = new DataView(new ArrayBuffer(layout.bytes));
  dv.setInt8(3, -7);
  dv.setUint16(0, 65535, true);
  dv.setFloat32(4, -2.75, true);
  dv.setFloat64(8, 1 + Number.EPSILON, true);
  assert.deepEqual(channels.map((w,i) => readScalar(dv,layout.offsets[i]!,w.type)),
    [1 + Number.EPSILON, -7, 65535, -2.75, 0x3ff00000]);
});

test('Watch retains six preceding changes across native and streamed samples, isolated by type', async () => {
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const cache = new WorkbenchSnapshot(emptyElf);
  const address = 0x200000;
  const watch = () => cache.getSnapshot().watchVariables[0]!;
  cache.addWatchVariable('count', address, 'u32');
  for (let i = 0; i <= 8; i++) {
    cache.applyNative([{ address, type: 'u32', value: i, bits: i }]);
    cache.cache(address, Uint8Array.of(i,0,0,0));
  }
  assert.deepEqual(watch().history?.map(h => h.value), [7,6,5,4,3,2]);
  cache.changeWatchType(watch().id, 'f64');
  assert.equal(watch().history, undefined);
  for (const high of [0x3ff00000,0xbff00000]) {
    cache.applyNative([{ address, type: 'f64', bits: 1, bitsHigh: high, value: null }]);
  }
  assert.equal(watch().history?.[0]!.value, 1 + Number.EPSILON);
  assert.equal(watch().value, -1 - Number.EPSILON);
});

test('RISC-V cache policy excludes unknown RAM and same-word aliases from Live and Scope', async () => {
  const { stoppedWatches } = await import('../src/engine/watchTypes');
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const c = new WorkbenchSnapshot(emptyElf);
  const list = () => c.getSnapshot().watchVariables;
  c.addWatchVariable('count', 0x200000, 'u32');
  c.addWatchVariable('sub', 0x200001, 'u8');
  c.addWatchVariable('fast', 0x200004, 'i32');
  c.addWatchVariable('shared', 0x11e0040, 'u32');
  c.addWatchVariable('ahb', 0xf0200000, 'u32');
  const ids = list().map(w => w.id);
  const stopped = () => [...stoppedWatches(list(), 'hpm5100evk', emptyElf)];
  assert.deepEqual(stopped(), [ids[3]]);
  assert.deepEqual([...stoppedWatches(list(), 'hpm6750', emptyElf)], ids);
  c.cache(0x200000, Uint8Array.of(0,12,0,0));
  c.toggleHaltOnly(ids[1]!, true);
  assert.deepEqual(stopped(), [ids[0],ids[1],ids[3]]);
  assert.ok(Number.isNaN(list()[1]!.value));
  c.applyNative([{address: 0x200001, type:'u8', value: 23, bits:23}]);
  c.applyNative([{address: 0x200004, type:'i32', value: 42, bits:42}], new Set(stopped()));
  c.cache(0x200000, Uint8Array.of(0,99,0,0), new Set(stopped()));
  assert.equal(list()[1]!.value, 23);
  assert.equal(list()[2]!.value, 42);
  c.applyNative([], new Set(stopped()));
  assert.equal(list()[1]!.value, 23);
  assert.ok(Number.isNaN(list()[2]!.value));
  const restored = new WorkbenchSnapshot(emptyElf);
  for (const w of list()) restored.restoreWatch(w);
  assert.deepEqual([...stoppedWatches(restored.getSnapshot().watchVariables, 'hpm5100evk', emptyElf)], stopped());
});

test('ELF noncacheable ranges must cover a full RAM transfer and never override manual stops', async () => {
  const { stoppedWatches } = await import('../src/engine/watchTypes');
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const c = new WorkbenchSnapshot(emptyElf);
  c.addWatchVariable('local', 0x3ffe0, 'u32');
  c.addWatchVariable('alias', 0x0103ffe1, 'u8');
  c.addWatchVariable('mmio', 0xf4001800, 'u32');
  const [local, alias, mmio] = c.getSnapshot().watchVariables.map(w => w.id);
  const blocked = (start: number, end: number) => [...stoppedWatches(c.getSnapshot().watchVariables,
    'hpm6750', {...emptyElf, noncacheable:[[start,end],[0xf4001800,0xf4001804]]})];
  assert.deepEqual(blocked(0x0103ffe1,0x0103ffe4), [local,alias,mmio]);
  assert.deepEqual(blocked(0x0103ffe0,0x0103ffe4), [mmio]);
  c.toggleHaltOnly(alias!,false);
  assert.deepEqual(blocked(0x0103ffe0,0x0103ffe4), [local,alias,mmio]);
  const ax = new WorkbenchSnapshot(emptyElf);
  ax.addWatchVariable('axi',0x01081000,'f64');
  assert.equal(stoppedWatches(ax.getSnapshot().watchVariables,'hpm6750',emptyElf).size,1);
  assert.equal(stoppedWatches(ax.getSnapshot().watchVariables,'hpm6750',
    {...emptyElf,noncacheable:[[0x01081000,0x01081008]]}).size,0);
});

test('ELF cache policy accepts HPM allocated sections and ordered linker boundaries only', async () => {
  const { noncacheableRanges } = await import('../src/engine/elfParser');
  const section = {name:'.noncacheable.init', flags:3, addr:0x1140000, size:16};
  const start = {name:'__noncacheable_start__', sectionIndex:0xfff1, bind:'GLOBAL' as const, value:0x1130000};
  const end = {...start, name:'__noncacheable_end__', value:0x1140000};
  assert.deepEqual(noncacheableRanges([section, {...section, flags:7}, {...section, flags:1},
    {...section, name:'.noncacheable_backup'}], [start,end]), [[0x1140000,0x1140010],[0x1130000,0x1140000]]);
  assert.deepEqual(noncacheableRanges([], [start,{...end,sectionIndex:0}]), []);
  assert.deepEqual(noncacheableRanges([], [start,{...end,value:start.value-4}]), []);
});

test('HPM67/64 Live Watch matches aliases only on the selected hart and keeps SLV cache policy', async () => {
  const { stoppedWatches } = await import('../src/engine/watchTypes');
  const { ramRange } = await import('../src/engine/inspection');
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const c = new WorkbenchSnapshot(emptyElf);
  for (const address of [4, 0x80004, 0x01040005, 0x01180005, 0xf0300000])
    c.addWatchVariable(String(address), address, 'u8');
  const watches = c.getSnapshot().watchVariables;
  const [ilm,dlm,alias0,alias1] = watches.map(w => w.id);
  assert.deepEqual([...stoppedWatches(watches,'hpm6450',emptyElf,0)], [dlm, alias0, alias1]);
  assert.deepEqual([...stoppedWatches(watches,'hpm6750',emptyElf,1)], [ilm, alias0, alias1]);
  assert.equal(stoppedWatches(watches,'hpm6750',{...emptyElf,
    noncacheable:[[0x01040004,0x01040008],[0x01180004,0x01180008]]},1).size,0);
  for (const chip of ['hpm6400','hpm6750']) {
    assert.ok(ramRange(chip,0,4) && ramRange(chip,0xbfffc,4));
    assert.ok(!ramRange(chip,0x3fffc,8) && !ramRange(chip,0x01150000,4));
  }
});

test('shared target memory validates complete transfers before applying aliases', async () => {
  const { ramPolicy, sbaAddress } = await import('../src/engine/targetMemory');
  const catalog = (await import('../src-tauri/src/hpm-catalog.json')).default;
  for (const [chip, device] of Object.entries(catalog)) {
    const regions = device.ram;
    assert.ok(regions.some(r => r.name === 'ILM' && 'uncached' in r && r.uncached), chip);
    assert.ok(regions.some(r => r.name === 'DLM' && 'uncached' in r && r.uncached), chip);
    assert.ok(regions.some(r => r.name === 'AHB' && 'uncached' in r && r.uncached), chip);
    for (const region of regions) {
      const start = parseInt(region.start, 16), end = parseInt(region.end, 16);
      assert.ok(start < end);
      assert.ok(regions.every(r => r === region || parseInt(r.end,16) <= start || parseInt(r.start,16) >= end));
      assert.equal(ramPolicy(chip, end - 1, 2), undefined);
      assert.equal(ramPolicy(chip, start, 0), undefined);
      const buses = 'bus' in region && region.bus ? region.bus : [region.start];
      for (const [hart, bus] of buses.entries()) {
        for (const address of [start, end - 4]) {
          const mapped = sbaAddress(chip, hart, address, 4);
          assert.equal(mapped, parseInt(bus, 16) + address - start);
          assert.equal(sbaAddress(chip, hart, mapped, 4), mapped);
          assert.equal(ramPolicy(chip, address, 4, hart)?.uncached, 'uncached' in region && !!region.uncached);
        }
      }
    }
  }
  assert.throws(() => sbaAddress('hpm6750', 0, 0x7ffff, 4));
  assert.equal(sbaAddress('hpm5100evk', 0, 0, 4), 0);
  assert.equal(sbaAddress('hpm5100evk', 0, 0x200004, 4), 0x200004);
  assert.equal(sbaAddress('hpm5300evk', 0, 0x80004, 4), 0x80004);
  assert.equal(sbaAddress('hpm6750', 0, 0x80004, 4), 0x01040004);
  assert.equal(sbaAddress('hpm5100evk', 0, 0xf4001800, 4), 0xf4001800);
});

test('workspace labels preserve whole phrases before resolving dynamic details', async () => {
  const { workspaceNotice } = await import('../src/i18n');
  assert.equal(workspaceNotice('en-US', '连接丢失 · 只读'), 'Connection lost · Read only');
  assert.equal(workspaceNotice('en-US', '等待磁盘文件更新 · dev.elf'), 'Waiting for disk changes · dev.elf');
  assert.equal(workspaceNotice('zh-CN', '单步完成'), '单步完成');
});


import { chipFamilies, supportedTarget, supportedTargets, vendors, targetChoices, supportsFrame, supportsTransport, supportedImage } from '../src/engine/platform';
import { parseRiscvIsaString, riscvSubsetPresets } from '../src/engine/riscvIsa';
import { targetProfile } from '../src/engine/targetProfile';
import { regionsFor } from '../src/engine/targetRegions';

test('HPMicro product catalog separates part capabilities from board wiring and geometry', () => {
  assert.deepEqual(vendors,['STMicroelectronics','HPMicro','WCH']);
  assert.deepEqual(chipFamilies('HPMicro'),[
    'HPM5100','HPM5300','HPM5E00','HPM6200','HPM6300','HPM6700/6400','HPM6800','HPM6E00','HPM6P00',
  ]);
  assert.deepEqual(targetChoices('HPMicro','chip','HPM6700/6400').map(c=>c.name),[
    'HPM6430xANx','HPM6430xVMx','HPM6450xANx','HPM6450xVMx','HPM6454xANx',
    'HPM6730xANx','HPM6730xVMx','HPM6750xANx','HPM6750xVMx','HPM6754xANx','HPM6754xVMx',
  ]);
  assert.deepEqual(targetChoices('HPMicro','chip','HPM5100').map(c=>c.name),[
    'HPM5151xN5x','HPM5151xN6x','HPM5151xN8x','HPM5151xPEx',
  ]);
  assert.equal(targetChoices('HPMicro','chip','HPM5300').length, 12);
  assert.equal(targetChoices('HPMicro','chip','HPM6200').length, 12);
  assert.equal(targetChoices('HPMicro','chip','HPM6300').length, 10);
  assert.equal(targetChoices('HPMicro','chip','HPM6E00').length, 10);
  assert.equal(targetChoices('HPMicro','chip','HPM6P00').length, 3);
  assert.equal(targetChoices('HPMicro','chip').length, 69);
  assert.equal(supportedTarget('hpm6750xvmx')?.package, 'BGA289');
  assert.equal(supportedTarget('hpm6750xanx')?.package, 'BGA196');
  assert.equal(targetProfile('hpm6750xanx').xpiBanks?.[0]?.opt1, 0x10e);
  const boards = targetChoices('HPMicro','board');
  assert.ok(boards.length >= 12);
  assert.equal(new Set(supportedTargets.map(c=>c.id)).size,supportedTargets.length);
  for (const board of boards) {
    const part = supportedTarget(board.socId)!;
    assert.equal(part.category,'chip');
    assert.equal(part.flashSizeKB,0);
    assert.equal(targetProfile(board.id).memory,targetProfile(part.id).memory);
    assert.ok(regionsFor(board.id)?.length);
    assert.equal(supportsTransport(board.id,1),true);
    for (const kind of [3,4,5,6]) assert.equal(supportsTransport(board.id,kind),false);
  }
  assert.equal(supportedTarget('hpm6750evkmini')?.flashSizeKB,8192);
  assert.equal(supportedTarget('hpm6750evk2')?.flashSizeKB,16384);
  assert.equal(supportsTransport('hpm5100evk',2),true);
  assert.equal(supportsTransport('hpm5151',2),true);
  assert.equal(supportsTransport('hpm6200evk',2),false);
  assert.equal(supportsTransport('hpm6750evkmini',2),false);
  assert.equal(supportsTransport('hpm6750evk2',2),false);
  assert.equal(supportsTransport('hpm6750',2),false);
  assert.equal(targetProfile('hpm5151').loader,'xpi-v1');
  assert.equal(targetProfile('hpm5100evk').loader,'xpi-v1');
  assert.equal(targetProfile('hpm6400').loader,'xpi-v1');
  assert.equal(targetProfile('hpm6450').loader,'xpi-v1');
  assert.equal(targetProfile('hpm6499').loader,undefined);
  assert.equal(targetProfile('hpm5100evk').xpiBanks?.[0]?.controllerBase,0xf00e0000);
  assert.equal(targetProfile('hpm6750evk2').xpiBanks?.[0]?.controllerBase,0xf3040000);
  assert.equal(targetProfile('hpm6800evk').xpiBanks?.[0]?.controllerBase,0xf3000000);
  assert.equal(targetProfile('hpm5e00evk').xpiBanks?.length,2);
  assert.equal(computeCoreSlots('RISCV_RV32','hpm6750evk2').length,2);
  assert.equal(computeCoreSlots('RISCV_RV32','hpm6e00evk').length,2);
});

test('XPI settings keep legacy primary values, validate both before saving and reset independently', () => {
  const id = 'hpm6750xvmx';
  const xpi0 = { header: 0xfcf90002 as const, opt0: 5, opt1: 0x100 };
  const xpi1 = { header: 0xfcf90001 as const, opt0: 4, opt1: 0 };
  const save = useSessionStore.getState().setXpiFlashOptions;
  const read = () => useSessionStore.getState().xpiFlashOverrides[id];
  assert.deepEqual(loadXpiOptions(null, JSON.stringify({ [id]: xpi0 })), { [id]: { xpi0 } });
  const damaged = loadXpiOptions(JSON.stringify({
    [id]: { enabled: 'xpi1', xpi1: { ...xpi1, opt0: -1 } },
    hpm5e00evk: { enabled: 'xpi1' },
    hpm6300evk: { enabled: 'xpi1', xpi1 },
  }));
  assert.deepEqual(damaged[id], { enabled: 'none' });
  assert.deepEqual(damaged.hpm5e00evk, { enabled: 'none' });
  assert.deepEqual(damaged.hpm6300evk, { enabled: 'xpi1', xpi1 });
  assert.throws(() => save(id, { enabled: 'xpi0_hybrid' }), /Invalid XPI/);
  save(id, { xpi0, xpi1 });
  assert.deepEqual(read(), { xpi0, xpi1 });
  assert.throws(() => save(id, { xpi1: { ...xpi1, opt0: -1 } }), /option0/);
  assert.deepEqual(read(), { xpi0, xpi1 });
  save(id, { enabled: 'xpi1', xpi1 });
  assert.deepEqual(read(), { enabled: 'xpi1', xpi1 });
  save(id, {});
  assert.equal(read(), undefined);
});

test('unsupported platforms cannot enter via saved selection, raw transport or an incompatible ELF', () => {
  const session = useSessionStore.getState();
  for (const id of ['stm32f407vg','esp32c3','hpm9999','ch32v307vct6']) {
    session.setSelectedChipId(id);
    assert.equal(useSessionStore.getState().selectedChipId,session.selectedChipId);
    assert.equal(supportedTarget(id),undefined);
  }
  for (const tunnel of [3,4]) assert.equal(supportsFrame('hpm6750',tunnel,1,new Uint8Array()),false);
  assert.equal(supportsFrame('hpm6750',0,0x21,Uint8Array.of(3)),false);
  assert.equal(supportsFrame('hpm6750',0,0x21,Uint8Array.of(1)),true);
  assert.ok(supportedImage(emptyElf));
  assert.ok(!supportedImage({header:{...emptyElf.header,elfClass:64}}));
  assert.ok(!supportedImage({header:{...emptyElf.header,machine:40}}));
  assert.ok(!supportedImage({header:{...emptyElf.header,endianness:'big'}}));
});

test('stack entry arguments use signed type widths and omit derived locals', async () => {
  const {entryArguments, locationText} = await import('../src/engine/sourceInspection');
  const arg = {name:'delta',typeName:'int8_t',scalarKind:'int',raw:255,byteSize:1,
    isParameter:true,locationLabel:'entry',readOnly:true};
  const frame = {level:0,functionName:'f',address:100,sp:0x8000,locals:[
    arg,{...arg,isParameter:false},{...arg,locationLabel:'x10'}]};
  assert.equal(entryArguments(frame),'delta=-1');
  assert.equal(locationText('entry'),'入口值');
  assert.equal(locationText('x9'),'x9');
  assert.equal(locationText('computed'),'计算值');
});

import { detectDesktopHost } from '../src/engine/desktopHost';
import { xpiReferenceTarget } from '../src/engine/targetProfile';
import { XPI_BASE } from '../src/engine/hpmXpiLoader';

test('desktop detection requires invoke and prioritizes Tauri over preload bridges', () => {
  const bridge = { invoke: () => {} };
  assert.equal(detectDesktopHost(), 'browser');
  assert.equal(detectDesktopHost({ __TAURI_INTERNALS__: { invoke: true } }), 'browser');
  assert.equal(detectDesktopHost({ probexNative: bridge }), 'electron');
  assert.equal(detectDesktopHost({ ozonexNative: bridge }), 'electron');
  assert.equal(detectDesktopHost({ __TAURI_INTERNALS__: bridge, probexNative: bridge }), 'tauri');
});

test('disconnected workbench rejects execution and download without changing the snapshot', async () => {
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const { runTarget, haltTarget, controlStep, resetTarget } = await import('../src/controllers/debugExecutionController');
  const { flashCurrentElf } = await import('../src/controllers/probeSessionController');
  const ui = useUiStore.getState();
  const before = useDebugStore.getState();
  assert.ok(!telemetryBus.probexClient);
  try {
    for (const action of [runTarget, haltTarget, () => controlStep('over'), resetTarget, () => flashCurrentElf(true, false)]) {
      ui.setErrorBanner(null);
      await action();
      assert.match(useUiStore.getState().errorBanner ?? '', /连接.*ProbeX/);
      assert.equal(useDebugStore.getState().snapshot, before.snapshot);
      assert.equal(useDebugStore.getState().status, before.status);
      assert.equal(useSessionStore.getState().isFlashing, false);
    }
  } finally {
    ui.setErrorBanner(ui.errorBanner);
  }
});

test('XPI preview and confirmation follow the selected windows and option words', async () => {
  const { useFirmwareStore, useUiStore } = await import('../src/stores');
  const { programCurrentElf } = await import('../src/controllers/probeSessionController');
  const elf = buildRiscvRv32gcbDemoElf();
  elf.header.phNum = 1;
  const ph = { ...elf.programHeaders[0]!, type: 1, filesz: 4, memsz: 4, paddr: 0x90000000 };
  elf.programHeaders = [ph];
  const id = 'hpm6750evk';
  const plan = (chip: string, enabled?: 'xpi0' | 'xpi1' | 'both' | 'xpi0_hybrid') =>
    computeDownloadPlan(elf, chip, false, false, null, { enabled });
  assert.match(plan(id)?.error ?? '', /XPI1 未启用/);
  assert.equal(plan(id, 'xpi1')?.kind, 'flash_xip');
  ph.paddr = 0xb0000000;
  assert.equal(plan('hpm5e00evk')?.kind, 'flash_xip');
  assert.match(plan('hpm5e00evk', 'xpi0')?.error ?? '', /Hybrid/);
  ph.paddr = 0x80000000;
  assert.match(plan('hpm5e00evk', 'xpi0_hybrid')?.error ?? '', /XPI0 未启用/);
  assert.match(plan('hpm5100evk', 'xpi1')?.error ?? '', /Invalid XPI/);
  const original = telemetryBus.probexClient;
  const session = useSessionStore.getState();
  const fw = useFirmwareStore.getState();
  const ui = useUiStore.getState();
  try {
    const activeTransport = {};
    telemetryBus.probexClient = {
      isConnected: () => true, getSession: () => ({ activeTransport }), getActiveCoreIndex: () => 0,
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    useFirmwareStore.setState({ elf, diskElfPending: false, importFailed: false, isParsingElf: false, offlineCrashDump: null });
    useSessionStore.setState({ selectedChipId: id, xpiFlashOverrides: {} });
    await programCurrentElf(true, true);
    const first = useUiStore.getState().confirmDownload;
    assert.equal(first?.kind, 'flash_xip');
    const updated = { enabled: 'both' as const, xpi0: { header: 0xfcf90001 as const, opt0: 4, opt1: 0 } };
    useSessionStore.setState({ xpiFlashOverrides: { [id]: updated } });
    await programCurrentElf(true, true, true);
    assert.equal(useUiStore.getState().confirmDownload?.xpiOverrides, updated);
    assert.notEqual(useUiStore.getState().confirmDownload, first);
    useSessionStore.setState({ xpiFlashOverrides: { [id]: { enabled: 'xpi1' } } });
    await programCurrentElf(true, true, true);
    assert.equal(useUiStore.getState().confirmDownload, null);
    assert.match(useUiStore.getState().errorBanner ?? '', /XPI0 未启用/);
  } finally {
    telemetryBus.probexClient = original;
    useSessionStore.setState(session);
    useFirmwareStore.setState(fw);
    useUiStore.setState(ui);
  }
});

test('same named ELF files route by physical PT_LOAD addresses, ignoring BSS and runtime relocation', () => {
  const elf = buildRiscvRv32gcbDemoElf();
  elf.fileName = 'demo.elf';
  const ph = { ...elf.programHeaders[0]!, type: 1, filesz: 4, memsz: 8 };
  elf.header.phNum = 3;
  elf.programHeaders = [
    { ...ph, paddr: XPI_BASE, vaddr: 0 },
    { ...ph, paddr: XPI_BASE + 4, vaddr: 0x200000 },
    { ...ph, paddr: 0x200004, filesz: 0 },
  ];
  const plan = () => computeDownloadPlan(elf, xpiReferenceTarget, false, false, null);
  const flash = plan();
  assert.equal(flash?.kind, 'flash_xip');
  assert.equal(flash?.segments?.length, 2);
  assert.match(flash?.detail ?? '', /0x80000000.*0x80000007.*8 B/);
  elf.programHeaders[0]!.paddr = 0;
  elf.programHeaders[1]!.paddr = 4;
  const ram = plan();
  assert.equal(ram?.kind, 'ram');
  assert.equal(ram?.segments?.reduce((n, segment) => n + segment.data.length, 0), 8);
  elf.programHeaders[1]!.paddr = XPI_BASE;
  const mixed = plan();
  assert.equal(mixed?.segments, undefined);
  assert.match(mixed?.error ?? '', /mixed/);
});

test('HPMicro family download plans accept RAM images and use unified XPI configs for catalogued targets', () => {
  const elf = buildRiscvRv32gcbDemoElf();
  const ph = { ...elf.programHeaders[0]!, type: 1, offset: 0, filesz: 4, memsz: 4, paddr: 0, vaddr: 0 };
  elf.header.phNum = 1;
  elf.programHeaders = [ph];
  elf.symbols = [{ ...elf.symbols[0]!, name: 'main', value: 0, type: 'FUNC', sectionIndex: 1 }];
  const ram = computeDownloadPlan(elf, 'hpm5300evk', false, false, null);
  assert.equal(ram?.kind, 'ram');
  assert.equal(ram?.main, 0);
  assert.equal(ram?.segments?.length, 1);
  const flashElf = { ...elf, programHeaders: [{ ...ph, paddr: 0x80000000, vaddr: 0x80000000 }] };
  for (const target of ['hpm5100evk', 'hpm5151', 'hpm5300evk', 'hpm6450', 'hpm6750', 'hpm6750evk2', 'hpm6800evk']) {
    const allowed = computeDownloadPlan(flashElf, target, false, false, null);
    assert.equal(allowed?.kind, 'flash_xip', target);
  }
  const rejected = computeDownloadPlan(flashElf, 'hpm6499', false, false, null);
  assert.equal(rejected?.segments, undefined);
  assert.match(rejected?.error ?? '', /Flash 下载算法/);
});

test('MCP checks endpoint permissions and consumes a stopped state only once', async () => {
  const { cancelTaskRefresh } = await import('../src/controllers/debugExecutionController');
  const oldCache = telemetryBus.snapshotCache;
  const epoch = telemetryBus.controlEpoch;
  telemetryBus.resetSnapshotCache(emptyElf);
  const { performMcp, useMcp } = await import('../src/controllers/mcpController');
  const { useDebugStore } = await import('../src/stores');
  const prev = useDebugStore.getState();
  const original = telemetryBus.probexClient;
  const active = () => true;
  const request = { id: 'one', peer: '127.0.0.1', lan: false, args: { purpose: 'Check PC' } };
  let revision = 1;
  let executions = 0;
  const activeTransport = { rv: { step: true } };
  try {
    telemetryBus.probexClient = {
      getLinkKind: () => 'tauri-usb',
      isConnected: () => true,
      getSession: () => ({ link: 'tauri-usb', activeTransport }),
      engineState: async () => ({ sessionId: 20, hart: 0, revision, target: 'halted' }),
      supportsCapture: () => true,
      canPipelineSteps: () => true,
      getActiveCoreIndex: () => 0,
      tryObCapture: async (action: string) => {
        assert.equal(action, 'step');
        executions++;
        revision++;
        const registers = Array(42).fill(0);
        registers[32] = 0x10104;
        return { registers, continuable:true, session_id:20, revision };
      },
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    useDebugStore.setState({
      status: 'halted', disconnectedSnapshot: null,
      snapshot: { ...prev.snapshot, registers: [{name:'pc', value:4, prevValue:4, changed:false, group:'core'}] }
    });
    const { useFirmwareStore } = await import('../src/stores');
    const originalFirmware = useFirmwareStore.getState();
    try {
      useFirmwareStore.setState({elf:{...emptyElf,nativeImageId:123}, diskElfPending:false, importFailed:false});
      const session = await performMcp({...request,name:'insight_session'},active);
      assert.ok('stopId' in session && session.stopId);
      for (const name of ['insight_rtos','insight_fault','insight_diagnose'] as const) {
        const args = {...request.args,stopId:session.stopId};
        const current = await performMcp({...request,name,args,lan:true},active);
        assert.ok('stopId' in current && current.stopId === session.stopId);
        await assert.rejects(performMcp({...request,name,args:{...args,stopId:'old'}},active));
      }
      const { clearQueryPreview, useQueryPreview } = await import('../src/controllers/mcpQueryController');
      const args = { ...request.args, stopId: session.stopId, expressions: ['x2', 'bad'] };
      const client = telemetryBus.probexClient!;
      client.evaluateBatch = async (_id, _pc, rev, expressions) => {
        assert.equal(rev, revision);
        assert.deepEqual(expressions, args.expressions);
        return [
          { expression: 'x2', ok:true, formatted:'42', value:42, hex:'0x2a', watchType:'u32', isFloat:false },
          { expression: 'bad', ok:false, error:'unavailable', value:NaN, formatted:'', hex:'', watchType:'u32', isFloat:false },
        ];
      };
      const watches = useDebugStore.getState().snapshot.watchVariables;
      const result = await performMcp({...request, name:'insight_evaluate', args},active);
      assert.ok('items' in result && result.items.length === 2);
      assert.equal(useQueryPreview.getState().items[0]!.formatted,'42');
      assert.equal(useDebugStore.getState().snapshot.watchVariables,watches);
      clearQueryPreview();
      for (const name of ['insight_evaluate','insight_inspect','insight_source'] as const)
        await assert.rejects(performMcp({...request,name,args:{...args,stopId:'old'}},active));
      client.evaluateBatch = async () => {
        revision++;
        return [{expression:'x2',ok:true,formatted:'42',value:42,hex:'0x2a',watchType:'u32',isFloat:false}];
      };
      await assert.rejects(performMcp({...request,name:'insight_evaluate',args:{...args,expressions:['x2']}},active), /changed/);
      assert.equal(useQueryPreview.getState().items.length,0);
      assert.equal(executions, 0);
    } finally {
      useFirmwareStore.setState(originalFirmware,true);
    }
    const snapshot = await performMcp({...request, name:'insight_session'}, active);
    assert.ok('stopId' in snapshot && snapshot.stopId);
    const ram = {...request,name:'insight_download',args:{...request.args,stopId:snapshot.stopId,image:'a'.repeat(64)}} as const;
    await assert.rejects(performMcp(ram,active), /permission/);
    useMcp.setState({control:true,ram:true});
    await assert.rejects(performMcp({...ram,lan:true},active),/permission/);
    await assert.rejects(performMcp({...ram,args:{...ram.args,stopId:'expired'}},active),/permission/);
    await assert.rejects(performMcp(ram,active),/approved/);
    const remote = await performMcp({...request,name:'insight_capabilities',lan:true},active);
    assert.ok('permissions' in remote && !remote.permissions.ram);
    useMcp.setState({control:false,ram:false});
    const step = {...request, name:'insight_step', args: {...request.args, mode:'inst', stopId:snapshot.stopId}} as const;
    await assert.rejects(performMcp(step, active));
    useMcp.setState({control:true});
    await assert.rejects(performMcp({...step, lan:true}, active));
    revision++;
    await assert.rejects(performMcp(step, active));
    assert.equal(executions, 0);
    const current = await performMcp({...request, name:'insight_session'}, active);
    assert.ok('stopId' in current && current.stopId);
    const fresh = {...step, args:{...step.args,stopId:current.stopId}};
    const result = await performMcp(fresh, active);
    assert.ok('pc' in result && result.pc === '0x00010104');
    assert.ok('stepCompleted' in result && result.stepCompleted);
    assert.ok('registers' in result && result.registers.x10 === '0x00000000');
    assert.ok('locals' in result && result.locals.length <= 8);
    const report = await performMcp({...request, name:'insight_report', args:{purpose:'Check',finding:'Matched'}}, active);
    assert.equal(report.summary, 'Matched');
    assert.equal(useDebugStore.getState().focusAddress, 0x10104);
    await assert.rejects(performMcp(fresh, active));
    assert.equal(executions, 1);
    // Optional stopId & purpose work seamlessly for read/step/control, and static source works without a halted probe.
    const noStopStep = await performMcp({ id: 'opt-step', peer: '127.0.0.1', lan: false, name: 'insight_step', args: { mode: 'inst' } }, active);
    assert.ok('stepCompleted' in noStopStep && noStopStep.stepCompleted);
    assert.equal(executions, 2);
    let haltedCalled = 0;
    (telemetryBus.probexClient as unknown as { halt: (x: boolean) => Promise<{ pc: number }> }).halt = async () => {
      haltedCalled++;
      return { pc: 0x10104 };
    };
    const origTryOb = telemetryBus.probexClient!.tryObCapture;
    telemetryBus.probexClient!.tryObCapture = async (action: string) => {
      if (action === 'halt') {
        haltedCalled++;
        const registers = Array(42).fill(0);
        registers[32] = 0x10104;
        return { registers, continuable: true, session_id: 20, revision } as never;
      }
      return origTryOb(action as never);
    };
    const ctrlRes = await performMcp({ id: 'ctrl-halt', peer: '127.0.0.1', lan: false, name: 'insight_control', args: { action: 'halt' } }, active);
    assert.ok('action' in ctrlRes && ctrlRes.action === 'halt');
    assert.equal(haltedCalled, 1);
    await assert.rejects(performMcp({...request,name:'insight_session'}, () => false));
  } finally {
    cancelTaskRefresh();
    telemetryBus.controlEpoch = epoch;
    telemetryBus.snapshotCache = oldCache;
    useMcp.setState({control:false});
    telemetryBus.probexClient = original;
    useDebugStore.setState(prev,true);
  }
});

test('MCP goals require unambiguous source mappings and stable raw local values', async () => {
  const { goalAddresses, localSample } = await import('../src/engine/mcpGoal');
  const elf = {
    dwarfAddressLines: [[4, 'a/main.c', 3], [8, 'a/main.c', 3], [12, 'b/main.c', 4]],
    symbols: [{type:'FUNC', name:'main', value:4, sectionIndex:1}],
  } as unknown as import('../src/types/debugger').ParsedElfImage;
  assert.equal(goalAddresses(elf, 'line', 'main.c:3'), undefined);
  assert.deepEqual(goalAddresses(elf, 'line', 'a/main.c:3'), new Set([4,8]));
  assert.equal(goalAddresses(elf, 'line', 'a/main.c:4'), undefined);
  assert.deepEqual(goalAddresses(elf, 'function', 'main'), new Set([4]));
  elf.symbols.push({...elf.symbols[0]!, value:12});
  assert.equal(goalAddresses(elf, 'function', 'main'), undefined);
  const local = {name:'n', raw:3, bitsHigh:1, byteSize:8, typeName:'uint64_t', isParameter:false, locationLabel:'CFA-8'};
  const frame = {level:0, functionName:'main', address:4, sp:64, locals:[local]};
  const sample = localSample(frame,'n');
  assert.equal(sample?.value,'0x0000000100000003');
  assert.notEqual(sample?.identity, localSample({...frame,sp:32},'n')?.identity);
  assert.equal(localSample({...frame,locals:[local,local]},'n'), undefined);
  assert.equal(localSample({...frame,locals:[{...local,bitsHigh:undefined}]},'n'), undefined);
});

test('MCP auto uses source locations and direct calls instead of byte distance', async () => {
  const { selectGoalMethod } = await import('../src/engine/mcpGoal');
  const elf = {
    symbols: [],
    instructions: [{ address: 4, mnemonic: 'li' }, { address: 8, mnemonic: 'jal', branchTarget: 4096 }],
    dwarfAddressLines: [[6, 'a.c', 1], [8, 'a.c', 1], [10, 'a.c', 2]],
  } as unknown as import('../src/types/debugger').ParsedElfImage;
  const choose = (kind: 'function' | 'line', target: number, available = true) =>
    selectGoalMethod(elf, 4, kind, new Set([target]), undefined, available, undefined, 8);
  assert.equal(choose('function', 4096), 'step');
  assert.equal(choose('function', 2048), 'breakpoint');
  // A missing call site in the source plan stays conservative and uses source stepping.
  assert.equal(
    selectGoalMethod(elf, 4, 'function', new Set([4096]), undefined, true, undefined, undefined),
    'step',
  );
  assert.equal(choose('line', 10), 'step');
  assert.equal(choose('line', 12), 'breakpoint');
  assert.equal(choose('line', 12, false), 'step');
  assert.equal(choose('line', 2), 'step');
  elf.instructions = [];
  assert.equal(choose('function', 4096), 'step');
});

test('MCP auto only watches aligned RAM scalars with available triggers', async () => {
  const { selectGoalMethod } = await import('../src/engine/mcpGoal');
  const elf = {} as import('../src/types/debugger').ParsedElfImage;
  const choose = (address: number | undefined, size: number, available = true) =>
    selectGoalMethod(elf, 4, 'changed', undefined, { address, size, value: '0x00', identity: 'n' },
      available, [{start: 0x100, end: 0x200}]);
  for (const width of [1, 2, 4]) assert.equal(choose(0x200 - width, width), 'watchpoint');
  assert.equal(choose(0x100, 8), 'step');
  assert.equal(choose(0x101, 2), 'step');
  assert.equal(choose(0x200, 4), 'step');
  assert.equal(choose(undefined, 4), 'step');
  assert.equal(choose(0x100, 4, false), 'step');
});

test('MCP auto crosses sized function boundaries independent of link order', async () => {
  const { selectGoalMethod } = await import('../src/engine/mcpGoal');
  const elf = {
    symbols: [0x100, 0x120].map(value => ({type:'FUNC', sectionIndex:1, value, size:32})),
  } as unknown as import('../src/types/debugger').ParsedElfImage;
  const choose = (pc: number, targets: number[], available = true) =>
    selectGoalMethod(elf, pc, 'line', new Set(targets), undefined, available, undefined);
  assert.equal(choose(0x120, [0x11e]), 'breakpoint');
  assert.equal(choose(0x11e, [0x120]), 'breakpoint');
  assert.equal(choose(0x120, [0x11e], false), 'step');
  assert.equal(choose(0x120, [0x11e, 0x122]), 'step');
  assert.equal(choose(0x124, [0x120]), 'step');
  assert.equal(choose(0x140, [0x11e]), 'step');
  elf.symbols[0]!.size = 0;
  assert.equal(choose(0x120, [0x102]), 'step');
});

test('MCP write plans require an unambiguous aligned scalar in target RAM', async () => {
  const { writeTarget } = await import('../src/engine/mcpTrace');
  const elf: ParsedElfImage = {
    ...emptyElf,
    dwarfVariables: [{name:'obj',scope:'global',address:0x200100,typeName:'T',byteSize:8}],
    dwarfTypes: {T:{name:'T',kind:'struct',byteSize:8,fields:[
      {name:'count',offset:4,byteSize:2,kind:'uint',typeName:'unsigned short'},
    ]}},
  };
  const resolve = (name:string) => writeTarget(elf, undefined, name, 'hpm5100evk', 0);
  assert.deepEqual(resolve('obj.count'), {target:'obj.count',address:0x200104,size:2});
  assert.equal(resolve('0x200105:1')?.size,1);
  for (const bad of ['obj','obj.missing','0x200105:2','0x200100:8','0xffffffff:1','0x200100:4+1'])
    assert.equal(resolve(bad),undefined);
});

test('Trace comparison suppresses missing tasks on incomplete walks and ignores moved locals', async () => {
  const {compareStops} = await import('../src/engine/mcpTrace');
  const a = {registers:new Map([['x2','0x100']]),variables:new Map([['a@1',1]]),
    context:{state:'available' as const,tick:0,thread:'one',tcb:1,stackMarginBytes:32},
    tasks:new Map(),objects:new Map()};
  a.tasks.set('1',{id:1});
  const delta = compareStops(a, {...a,context:{...a.context,state:'inconsistent'},
    tasks:new Map(),variables:new Map([['a@2',2]]),registers:new Map([['x2','0x080']])});
  assert.equal(delta.tasks.removed,null);
  assert.equal(delta.variables.length,0);
  assert.deepEqual(delta.registers,[{name:'x2',before:'0x100',after:'0x080'}]);
});

test('offline MCP queries resolve ELF targets without borrowing the previous PC', async () => {
  const { performMcp } = await import('../src/controllers/mcpActions');
  const { useDebugStore } = await import('../src/stores');
  const debug = useDebugStore.getState();
  const fw = useFirmwareStore.getState();
  const client = telemetryBus.probexClient;
  try {
    telemetryBus.probexClient = null;
    useDebugStore.setState({ snapshot: { ...debug.snapshot, pc: 0x12345678 } });
    useFirmwareStore.setState({
      elf: { ...emptyElf, nativeImageId: 1, symbols: [
        { name: 'entry', index: 1, sectionName: '.text', sectionIndex: 1, type: 'FUNC',
          value: 0x20, size: 4, bind: 'GLOBAL' },
      ] },
      localSourceFiles: [], diskElfPending: false, importFailed: false, isParsingElf: false,
    });
    const base = { id: 'offline', peer: 'localhost', lan: false };
    const inspect = (target: string) => performMcp({
      ...base, name: 'insight_inspect', args: { target, format: 'resolve' },
    }, () => true);
    for (const target of ['entry', '0x20']) {
      const result = await inspect(target);
      assert.ok('address' in result && result.address === '0x00000020');
      assert.ok('pc' in result && result.pc === null);
    }
    await assert.rejects(inspect('pc'), /No current PC/);
    const source = (target?: string) => performMcp({
      ...base, name: 'insight_source', args: { target },
    }, () => true);
    assert.ok('items' in await source('files'));
    await assert.rejects(source('pc'), /No current PC/);
    await assert.rejects(source(), /No current PC/);
  } finally {
    telemetryBus.probexClient = client;
    useDebugStore.setState(debug, true);
    useFirmwareStore.setState(fw, true);
  }
});

test('MCP source queries page mounted files, distinguish ambiguous basenames and resolve calls', async () => {
  const { sourceQuery, symbolAddress, codeAround } = await import('../src/engine/mcpQueries');
  const file: SourceFile = {
    name: 'worker.c', path: 'a/worker.c', language: 'c',
    lines: [0, 4, 8].map((address, i) => ({file:'worker.c', line:i+1, text:'line '+i, addresses:[address]})),
  };
  const elf: ParsedElfImage = {
    ...emptyElf, symbols: ['start','callee'].map((name,i)=>({
      name,index:i,sectionName:'.text',sectionIndex:1,type:'FUNC',value:i*8,size:8,bind:'GLOBAL'
    })),
    instructions: [{address:0,bytes:new Uint8Array(4),bytesHex:'ef 00 80 00',size:4,
      mnemonic:'jal',operands:'ra, 8',branchTarget:8}],
  };
  assert.equal(symbolAddress(elf,'start',8),0);
  const first = sourceQuery(elf,[file],0,{target:'start',limit:1,format:'mixed'});
  assert.ok('file' in first && first.file==='a/worker.c');
  assert.equal(first.calls[0]!.name,'callee');
  assert.equal(first.nextOffset,1);
  const next = sourceQuery(elf,[file],0,{target:'start',offset:1,limit:1});
  assert.ok('file' in next && next.items[0]!.line===2 && next.nextOffset===null);
  assert.throws(()=>sourceQuery(elf,[file,{...file,path:'b/worker.c'}],0,{target:'worker.c:2'}));
  assert.throws(()=>codeAround(elf,2));
  assert.throws(()=>symbolAddress(elf,'0x100000000',0));
});

test('MCP inspected RAM uses the selected hart and never reads cacheable data by SBA alone', async () => {
  const { ramReadPlan, memoryData, resolveAddress } = await import('../src/engine/mcpQueries');
  const caps = {sba:true,progbuf:true};
  const ram = (address:number,length:number,hart=1)=>ramReadPlan(emptyElf,'hpm6750',hart,address,length,caps);
  assert.equal(ram(0x80003,2).bus,0x11c0000);
  assert.equal(ram(0x80003,2,0).bus,0x1040000);
  assert.equal(ram(0x1080000,4).method,'Progbuf');
  assert.throws(()=>ram(0xbffff,2));
  assert.equal(ram(0x80000,4096).length,4096);
  assert.throws(()=>ram(0x80000,4097));
  assert.throws(()=>ramReadPlan(emptyElf,'hpm6750',1,0x1080000,4,{sba:true,progbuf:false}));
  const elf: ParsedElfImage = {...emptyElf, noncacheable:[[0x1080000,0x1080010]],
    dwarfVariables:[{name:'state',scope:'global',byteSize:8,typeName:'State',address:0x1080000}],
    dwarfTypes:{State:{kind:'struct',name:'State',byteSize:8,fields:[
      {name:'count',offset:4,byteSize:4,kind:'uint',typeName:'unsigned'}
    ]}}};
  assert.equal(ramReadPlan(elf,'hpm6750',1,0x1080000,4,caps).method,'SBA');
  assert.equal(resolveAddress(elf,0x1080005).variables[0]!.fields[0]!.name,'count');
  const values=memoryData(Uint8Array.of(0,0,128,63,65),'f32');
  assert.deepEqual(values.values,[1]);
  assert.equal(values.ascii,'...?A');
  assert.equal(values.remaining,1);
});


test('investigation evidence strips write authorization and bounds historical previews', async () => {
  const { snapshotDetails } = await import('../src/controllers/mcpEvidence');
  const details = snapshotDetails({ token:'sensitive', pc:'0x10', evidence:'record' });
  assert.doesNotMatch(details, /sensitive/);
  assert.match(details, /record/);
  assert.equal(snapshotDetails({data:'x'.repeat(6000)}).length,4096);
});

test('persisted investigation evidence rejects malformed and tampered rows on load', async () => {
  const { parseEvidenceRows } = await import('../src/controllers/mcpEvidence');
  const valid = {
    id: 'ok', started: 1, purpose: 'Check', action: 'session', result: 'halted',
    category: 'observation', target: 'hpm5100evk', elf: 'app.elf', elapsed: 2, failed: false,
    image: 'sha', evidence: 'ev', details: '{}',
  };
  const withComparison = {
    ...valid, id: 'cmp', comparison: { images: 'a → b', tasks: [{ name: 'worker', before: 1, after: 2 }] },
  };
  const rows = parseEvidenceRows([
    valid,
    withComparison,
    null,
    'text',
    { ...valid, id: 7 },
    { ...valid, started: Number.NaN },
    { ...valid, failed: 'no' },
    { ...valid, image: 5 },
    { ...valid, id: 'bad-cmp', comparison: { images: 'a', tasks: 'oops' } },
    { ...valid, id: 'bad-task', comparison: { images: 'a', tasks: [null] } },
  ]);
  assert.deepEqual(rows.map((r) => r.id), ['ok', 'cmp']);
  assert.equal(rows[1]!.comparison?.tasks[0]!.name, 'worker');
  assert.deepEqual(parseEvidenceRows('not-an-array'), []);
});

test('detached Fault Inspector routes its read to the current owner, not a child probe', async () => {
  const { runProbeQuickAction } = await import('../src/controllers/debugExecutionController');
  const { startPopoutWindowSyncClient, windowSyncOwnerId } = await import('../src/services/windowSync');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldChannel = globalThis.BroadcastChannel;
  const oldClient = telemetryBus.probexClient;
  const dbg = useDebugStore.getState();
  const session = useSessionStore.getState();
  const ui = useUiStore.getState();
  const sent: import('../src/services/windowSync').SyncMessage[] = [];
  type Msg = import('../src/services/windowSync').SyncMessage;
  let incoming: ((msg: Msg) => void) | undefined;
  class Channel {
    onmessage?: (event: { data: Msg }) => void;
    constructor() { incoming = data => this.onmessage?.({ data }); }
    postMessage(msg: Msg) { sent.push(msg); }
    close() {}
  }
  const owner = 'fault-worksheet-owner';
  Object.defineProperty(globalThis, 'window', {configurable: true, value: {
    location: { search: '?popout=fault-inspector&owner=' + owner + '&detachId=fault-1' },
    addEventListener() {}, removeEventListener() {}, setInterval: () => 1,
    clearInterval() {}, close() {},
  }});
  globalThis.BroadcastChannel = Channel as unknown as typeof BroadcastChannel;
  telemetryBus.probexClient = null;
  const stop = startPopoutWindowSyncClient();
  try {
    useDebugStore.setState({ status: 'halted' });
    useSessionStore.setState({
      probexSession: { link: 'tauri-usb', activeTransport: { arch: 'RISCV_RV32' } } as NonNullable<typeof session.probexSession>,
      isFlashing: false,
      gdbServerStatus: { ...session.gdbServerStatus, clientConnected: false },
    });
    const rpc = () => sent.filter(msg => msg.kind === 'POPOUT_RPC');
    runProbeQuickAction('read-fault');
    assert.equal(rpc().length, 0, 'unacknowledged owner cannot receive commands');
    incoming?.({ kind: 'POPOUT_ACK', owner, client: windowSyncOwnerId, accepted: true });
    runProbeQuickAction('read-fault');
    assert.deepEqual(rpc(), [{
      kind: 'POPOUT_RPC', owner, client: windowSyncOwnerId,
      command: { op: 'runProbeQuickAction', action: 'read-fault' },
    }]);
    useDebugStore.setState({ status: 'running' });
    runProbeQuickAction('read-fault');
    assert.equal(rpc().length, 1, 'a running target does not dispatch a read');
    incoming?.({ kind: 'HOST_CLOSED', owner });
    useDebugStore.setState({ status: 'halted' });
    runProbeQuickAction('read-fault');
    assert.equal(rpc().length, 1, 'a departed owner cannot receive commands');
  } finally {
    stop();
    telemetryBus.probexClient = oldClient;
    useDebugStore.setState(dbg, true);
    useUiStore.setState(ui, true);
    useSessionStore.setState(session, true);
    globalThis.BroadcastChannel = oldChannel;
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('fault CSR reads require a hardware halt and discard results from a superseded stop', async () => {
  const { runProbeQuickAction } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const oldClient = telemetryBus.probexClient;
  const oldEpoch = telemetryBus.controlEpoch;
  const dbg = useDebugStore.getState();
  const session = useSessionStore.getState();
  const ui = useUiStore.getState();
  const attached = { link: 'tauri-usb', activeTransport: { arch: 'RISCV_RV32' }, streaming: false } as NonNullable<typeof session.probexSession>;
  const csr = {arch: 'RISCV_RV32', mcause: 2, mepc: 0x3380, mtval: 0, mstatus: 0, mtvec: 0, mie: 0, mip: 0} as const;
  let physicalHalt = false;
  let pollCalls = 0;
  let readCalls = 0;
  let finishRead: ((value: typeof csr) => void) | undefined;
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    useDebugStore.setState({ status: 'running', hardwareFaultReport: null });
    useSessionStore.setState({
      probexSession: attached,
      isFlashing: false,
      gdbServerStatus: { ...session.gdbServerStatus, clientConnected: false },
    });
    telemetryBus.probexClient = {
      isConnected: () => true,
      getSession: () => attached,
      pollTargetHalted: async () => { pollCalls++; return { halted: physicalHalt }; },
      readFaultRegisters: () => {
        readCalls++;
        return new Promise<typeof csr>(resolve => { finishRead = resolve; });
      },
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;

    runProbeQuickAction('read-fault');
    useDebugStore.setState({ status: 'uncertain' });
    runProbeQuickAction('read-fault');
    assert.equal(pollCalls, 0, 'running/unknown state never touches the probe');

    useDebugStore.setState({ status: 'halted' });
    useSessionStore.setState({ probexSession: null });
    runProbeQuickAction('read-fault');
    assert.equal(pollCalls, 0, 'a disconnected workbench never touches the probe');
    useSessionStore.setState({ probexSession: attached });
    runProbeQuickAction('read-fault');
    await settle();
    assert.equal(pollCalls, 1);
    assert.equal(readCalls, 0, 'a stale halted display cannot authorize CSR reads');

    physicalHalt = true;
    runProbeQuickAction('read-fault');
    await settle();
    assert.equal(readCalls, 1);
    telemetryBus.controlEpoch++;
    finishRead?.(csr);
    await settle();
    assert.equal(useDebugStore.getState().hardwareFaultReport, null);

    runProbeQuickAction('read-fault');
    await settle();
    assert.equal(readCalls, 2);
    finishRead?.(csr);
    await settle();
    assert.ok(useDebugStore.getState().hardwareFaultReport, 'valid fault report is published by its owner');
  } finally {
    telemetryBus.probexClient = oldClient;
    telemetryBus.controlEpoch = oldEpoch;
    useDebugStore.setState(dbg, true);
    useUiStore.setState(ui, true);
    useSessionStore.setState(session, true);
  }
});

test('controlStep freshness guard discards queued work if the stop changed', async () => {
  const { controlStep } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore } = await import('../src/stores');
  const oldCache = telemetryBus.snapshotCache;
  const oldEpoch = telemetryBus.controlEpoch;
  const original = telemetryBus.probexClient;
  const dbg = useDebugStore.getState();
  let calls = 0;
  try {
    telemetryBus.resetSnapshotCache(emptyElf);
    useDebugStore.setState({ status: 'halted', disconnectedSnapshot: null });
    telemetryBus.probexClient = {
      isConnected: () => true,
      getSession: () => ({ link: 'tauri-usb', activeTransport: { rv: { step: true } } }),
      getActiveCoreIndex: () => 0,
      supportsCapture: () => true,
      canPipelineSteps: () => true,
      stepContext: async () => { calls++; return { halted: true, pc: 4 }; },
      step: async () => { calls++; return {}; },
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    const ran = await controlStep('inst', 'mcp', undefined, () => false);
    assert.equal(ran, false);
    assert.equal(calls, 0);
  } finally {
    telemetryBus.probexClient = original;
    telemetryBus.snapshotCache = oldCache;
    telemetryBus.controlEpoch = oldEpoch;
    telemetryBus.executingStep = false;
    useDebugStore.setState(dbg, true);
  }
});

test('StepQueue drops a guarded queued job when its precondition fails', async () => {
  const { StepQueue } = await import('../src/engine/stepQueue');
  const q = new StepQueue<{ continuable: boolean }>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ran: string[] = [];
  const first = q.submit('over', async () => {
    ran.push('first');
    await gate;
    return 1;
  });
  await new Promise((resolve) => setImmediate(resolve));
  let fresh = true;
  const second = q.submit('inst', async () => {
    if (!fresh) return 0;
    ran.push('second');
    return 1;
  }, undefined, true);
  fresh = false;
  release();
  await Promise.all([first, second]);
  assert.deepEqual(ran, ['first']);
  assert.equal(q.busy, false);
});

test('MCP pins an independent RAM image and excludes Flash, pending rebuilds and other targets', async () => {
  const { approvedImages, clearRamImages, pinRam, useRamImages } = await import('../src/controllers/mcpRam');
  const { workspaceKey } = await import('../src/engine/workspaceCache');
  const firmware = useFirmwareStore.getState();
  const session = useSessionStore.getState();
  const previous = useRamImages.getState();
  try {
    clearRamImages();
    useSessionStore.setState({ selectedChipId: xpiReferenceTarget });
    const elf = buildRiscvRv32gcbDemoElf();
    elf.nativeImageId = 1;
    elf.workspaceKey = await workspaceKey(elf.fileName, elf.rawBytes);
    elf.header.phNum = 1;
    elf.programHeaders = [{ ...elf.programHeaders[0]!, type: 1, paddr: XPI_BASE, filesz: 4, memsz: 4 }];
    elf.symbols = [{ ...elf.symbols[0]!, name: 'main', type: 'FUNC', value: 0 }];
    useFirmwareStore.setState({
      elf, isParsingElf: false, importFailed: false, diskElfPending: false, offlineCrashDump: null,
    });
    assert.throws(pinRam, /RAM ELF/);
    elf.programHeaders[0]!.paddr = 0;
    useFirmwareStore.setState({ diskElfPending: true });
    assert.throws(pinRam, /RAM ELF/);
    useFirmwareStore.setState({ diskElfPending: false });
    pinRam();
    pinRam();
    assert.equal(approvedImages(xpiReferenceTarget).length, 1);
    assert.equal(approvedImages(xpiReferenceTarget)[0]!.image, elf.workspaceKey.split('.').pop());
    assert.deepEqual(approvedImages('another-target'), []);
    const original = elf.rawBytes[0];
    elf.rawBytes[0]! ^= 1;
    assert.equal(useRamImages.getState().images[0]!.bytes[0], original);
    for (let i = 1; i <= 4; i++) {
      elf.rawBytes[0] = original! + i;
      elf.workspaceKey = await workspaceKey(elf.fileName, elf.rawBytes);
      pinRam();
    }
    assert.equal(approvedImages(xpiReferenceTarget).length, 5);
    clearRamImages();
    assert.deepEqual(approvedImages(xpiReferenceTarget), []);
  } finally {
    useRamImages.setState(previous, true);
    useSessionStore.setState(session, true);
    useFirmwareStore.setState(firmware, true);
  }
});

test('MCP investigation retains only the newest 512 entries and clears the saved copy', async () => {
  const { archive, useEvidence } = await import('../src/controllers/mcpEvidence');
  const previous = useEvidence.getState();
  const key = 'probex.investigations.v1';
  const saved = localStorage.getItem(key);
  try {
    const record = {
      started: 1, purpose: 'Check', action: 'session', result: 'halted', category: 'observation',
      target: 'target', elf: 'example.elf', elapsed: 1, failed: false,
    };
    useEvidence.setState({ rows: Array.from({ length: 512 }, (_, n) => ({ ...record, id: String(n) })) });
    archive({ ...record, id: 'new' });
    const { rows, error } = useEvidence.getState();
    assert.equal(error, false);
    assert.equal(rows.length, 512);
    assert.equal(rows[0]!.id, 'new');
    assert.equal(rows.at(-1)?.id, '510');
    assert.deepEqual(JSON.parse(localStorage.getItem(key)!), rows);
    archive();
    assert.deepEqual(useEvidence.getState().rows, []);
    assert.equal(localStorage.getItem(key), null);
  } finally {
    useEvidence.setState(previous, true);
    if (saved === null) localStorage.removeItem(key);
    else localStorage.setItem(key, saved);
  }
});

test('call stack clears only a collapsed caret inside changing rows', async () => {
  const { clearStackCaret } = await import('../src/components/LeftSidebar');
  const row = {} as Node;
  const list = { contains: (node: Node) => node === list || node === row } as HTMLElement;
  let cleared = 0;
  const caret = (anchorNode: Node, isCollapsed = true) =>
    ({ anchorNode, isCollapsed, removeAllRanges: () => cleared++ }) as unknown as Selection;
  clearStackCaret(list, null);
  clearStackCaret(list, caret({} as Node));
  clearStackCaret(list, caret(row, false));
  assert.equal(cleared, 0);
  clearStackCaret(list, caret(row));
  clearStackCaret(list, caret(list));
  assert.equal(cleared, 2);
});

test('study matches relocated symbols and unique task names without equating addresses', async () => {
  const { remember, compareEvidence, clearStudy, stackUsage } = await import('../src/controllers/mcpStudy');
  const stacks = stackUsage({
    kernel: { current: 'a', currentTcb: 1, tasks: [
      { id: 'a', name: 'active', tcb: 1, sp: 90, stack: { base: 100, endExclusive: 200 } },
      { name: 'worker', tcb: 2, sp: 320, stack: { base: 300, endExclusive: 400 } },
      { name: 'unknown', tcb: 3, sp: null, stack: null },
    ] },
    diagnosis: { stackMarginBytes: -10 },
  } as unknown as Parameters<typeof stackUsage>[0]);
  assert.equal(stacks[0]!.margin, -10);
  assert.equal(stacks[0]!.sampledBytes, null);
  assert.equal(stacks[1]!.sampledBytes, 80);
  assert.equal(stacks[1]!.method, 'saved');
  assert.equal(stacks[2]!.sampledBytes, null);
  assert.equal(stacks[2]!.fillEstimate, null);
  const field = { target: 'obj.member', size: 4, before: '0', after: '1', address: 32 };
  const a = { target:'board', hart:0, pc:'0x4', elf:'same.elf', image:'first', stopId:'s',
    evidenceId:'a', observation:field, summary:'sample', stacks };
  try {
    remember(a);
    const moved = { ...field, address: 128 };
    remember({ ...a, image:'second', evidenceId:'b', observation:moved,
      stacks:[{ ...stacks[0]!, tcb:11, size:200 },stacks[1]!,stacks[1]!] });
    const delta = compareEvidence('a','b','board',0);
    assert.equal(delta.sameField,true);
    assert.deepEqual(delta.tasks.map(t=>[t.name,t.before,t.after]),[['active',100,200]]);
    assert.throws(()=>compareEvidence('a','b','board',1));
    assert.throws(()=>compareEvidence('a','b','other',0));
    remember({ ...a, evidenceId:'raw', observation:{...field,target:'0x20:4'} });
    assert.equal(compareEvidence('raw','raw','board',0).sameField,false);
    for (let i=0; i<128; i++) remember({...a,evidenceId:String(i)});
    assert.throws(()=>compareEvidence('a','127','board',0));
  } finally { clearStudy(); }
  assert.throws(()=>compareEvidence('127','127','board',0));
});

test('source substitution uses the first matching directory and preserves the remaining path', async () => {
  const { sourceResolver } = await import('../src/engine/sourcePaths');
  const resolve = sourceResolver([
    { id: 'board', fromPrefix: '/ci/fw/board/', toPrefix: '/local/board' },
    { id: 'project', fromPrefix: '/ci/fw', toPrefix: '/local/fw' },
    { id: 'windows', fromPrefix: 'C:/src', toPrefix: '/dev/src' },
  ]);
  assert.equal(resolve('/ci/fw/board/bsp/main.c'), '/local/board/bsp/main.c');
  assert.equal(resolve('/ci/fw/app/main.c'), '/local/fw/app/main.c');
  assert.equal(resolve('/ci/fw2/main.c'), '/ci/fw2/main.c');
  assert.equal(resolve('C:\\src\\lib\\..\\demo.c'), '/dev/src/demo.c');
  assert.equal(resolve('ci/fw/main.c'), 'ci/fw/main.c');
});

test('DWARF-loaded files never acquire another directory’s same-name source lines', () => {
  const elf: ParsedElfImage = { ...emptyElf, dwarfAddressLines: [[12, '/ci/lib/main.c', 1]] };
  const local: SourceFile = { fromDwarf: true, name: 'main.c', path: '/local/app/main.c', language: 'c',
    lines: [{ line: 1, file: 'main.c', text: 'main', addresses: [] }] };
  assert.deepEqual(computeActiveSourceFiles(elf, [local], [])[0]!.lines[0]!.addresses, []);
  const rule = { id: 'lib', fromPrefix: '/ci/lib', toPrefix: '/local/app' };
  assert.deepEqual(computeActiveSourceFiles(elf, [local], [rule])[0]!.lines[0]!.addresses, [12]);
});

test('source index groups instructions by file and line and leaves unopened files lazy', async () => {
  const { sourceCatalog, sourceIndex } = await import('../src/engine/sourceIndex');
  const elf: ParsedElfImage = { ...emptyElf, dwarfAddressLines: [
    [0, '/ci/a/main.c', 14], [2, '/ci/a/main.c', 14], [4, '/ci/b/main.c', 14],
  ] };
  const rules = [{ id: 'root', fromPrefix: '/ci', toPrefix: '/local' }];
  const index = sourceIndex(elf, rules);
  assert.equal(index, sourceIndex(elf, rules));
  assert.deepEqual(index.entries.get('/local/a/main.c')?.lines.get(14), [0, 2]);
  assert.deepEqual(sourceCatalog(elf, rules, []).map(f => [f.path, f.indexedAddress, f.lines.length]),
    [['/local/a/main.c', 0, 0], ['/local/b/main.c', 4, 0]]);
  assert.equal(index.originalAt.get(3), undefined);
});

test('source version checks exact bytes before size or timestamp hints', async () => {
  const { sourceVersion } = await import('../src/engine/sourceIndex');
  const { sourceText } = await import('../src/engine/sourceText');
  const file = await sourceText(new File(['abc'], 'a.c', { lastModified: 5000 }));
  const elf = { ...emptyElf, modified: 1000, sourceVersions: {
    a: { md5: '900150983cd24fb0d6963f7d28e17f72', size: 3, timestamp: 2 },
    b: { size: 4, timestamp: 0 }, c: { size: 3, timestamp: 3 },
  } };
  assert.equal(sourceVersion(file, elf, 'a'), 'verified');
  assert.equal(sourceVersion({ ...file, digest: 'different' }, elf, 'a'), 'mismatch');
  assert.equal(sourceVersion(file, elf, 'b'), 'mismatch');
  assert.equal(sourceVersion(file, elf, 'c'), 'changed');
  assert.equal(sourceVersion(file, elf, 'missing'), 'newer');
});

test('search roots keep order, avoid ambiguous basenames and never override explicit mapping', async () => {
  const { sourceCandidates } = await import('../src/engine/sourcePaths');
  const roots = ['/sdk', '/project'].map(toPrefix => ({ id: toPrefix, fromPrefix: '', toPrefix, search: true }));
  const path = '/ci/lib/main.c';
  assert.deepEqual(sourceCandidates(path, path, roots, true),
    [path, '/sdk/ci/lib/main.c', '/sdk/main.c', '/project/ci/lib/main.c', '/project/main.c']);
  assert.deepEqual(sourceCandidates(path, path, roots, false),
    [path, '/sdk/ci/lib/main.c', '/project/ci/lib/main.c']);
  assert.deepEqual(sourceCandidates(path, '/chosen/main.c', roots, true), ['/chosen/main.c']);
});

test('DWARF relocation preserves logical paths and respects explicit mappings and permission errors', async () => {
  const { readDwarfSource } = await import('../src/engine/workspaceFiles');
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  const logical = 'D:/build/src/main.c';
  const local = '/project/src/main.c';
  const calls: boolean[] = [];
  let failure = '源码文件不存在';
  const host = { async invoke(cmd: string, args: { relocate: boolean }) {
    if (cmd === 'workspace_read') return new TextEncoder().encode('int main() {}').buffer;
    assert.equal(cmd, 'probex_source_file');
    calls.push(args.relocate);
    if (!args.relocate) throw Error(failure);
    return { id: 2, path: local, stamp: '13-1000000' };
  }};
  Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { configurable: true, value: host });
  try {
    const file = await readDwarfSource(1, 42, [logical], 0, true);
    assert.equal(file.disk.path, logical);
    assert.equal(file.disk.resolvedPath, local);
    assert.deepEqual(calls, [false, true]);
    calls.length = 0;
    await assert.rejects(readDwarfSource(1, 42, ['/chosen/main.c'], 0), /不存在/);
    failure = '没有源码读取权限';
    await assert.rejects(readDwarfSource(1, 42, [logical], 0, true), /权限/);
    assert.deepEqual(calls, [false, false]);
  } finally {
    if (previous) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', previous);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
  }
});

test('reset waits for the cancelled native step to release its comparator', async () => {
  const q = new StepQueue();
  const events: string[] = [];
  let release!: () => void;
  const lease = new Promise<void>(resolve => { release = resolve; });
  const pending = q.submit('out', async () => {
    events.push('armed');
    await lease;
    events.push('removed');
    throw Error('Temporary run cancelled');
  });
  await Promise.resolve();
  q.cancel();
  const reset = q.settled().then(() => events.push('reset'));
  await Promise.resolve();
  assert.deepEqual(events, ['armed']);
  release();
  await assert.rejects(pending, /cancelled/);
  await reset;
  assert.deepEqual(events, ['armed', 'removed', 'reset']);
  assert.equal(q.busy, false);
});

test('OscilloscopeCanvas vertical split layout produces stacked non-overlapping lanes', async () => {
  const { computeCanvasLayout } = await import('../src/components/OscilloscopeCanvas');

  const overlay = computeCanvasLayout(800, 400, 3, true, false, false, false);
  assert.equal(overlay.isSplit, false);
  assert.equal(overlay.lanes.length, 1);
  assert.equal(overlay.padLeft, 10);

  const single = computeCanvasLayout(800, 400, 1, true, false, true, true);
  assert.equal(single.isSplit, false);
  assert.equal(single.lanes.length, 1);
  assert.equal(single.padLeft, 52);

  const split = computeCanvasLayout(800, 400, 3, true, false, true, false);
  assert.equal(split.isSplit, true);
  assert.equal(split.lanes.length, 3);
  assert.equal(split.padLeft, 56);
  for (let i = 0; i < split.lanes.length; i++) {
    assert.ok(split.lanes[i]!.height > 90);
    if (i > 0) {
      assert.ok(split.lanes[i]!.top > split.lanes[i - 1]!.top + split.lanes[i - 1]!.height);
      assert.ok(Math.abs(split.lanes[i]!.height - split.lanes[0]!.height) < 0.01);
    }
  }
  assert.equal(split.outerTop, split.lanes[0]!.top);
  assert.equal(split.outerBottom, split.lanes[2]!.top + split.lanes[2]!.height);
});

test('useUiStore toggles and persists scopeTrackMode', async () => {
  localStorage.clear();
  const { useUiStore, STORAGE_SCOPE_TRACK_MODE_KEY } = await import('../src/stores/useUiStore');
  useUiStore.getState().setScopeTrackMode('overlay');
  assert.equal(useUiStore.getState().scopeTrackMode, 'overlay');
  useUiStore.getState().toggleScopeTrackMode();
  assert.equal(useUiStore.getState().scopeTrackMode, 'split');
  assert.equal(localStorage.getItem(STORAGE_SCOPE_TRACK_MODE_KEY), 'split');
  useUiStore.getState().toggleScopeTrackMode();
  assert.equal(useUiStore.getState().scopeTrackMode, 'overlay');
});

test('dockController spawns and vertically splits individual signal Dockview panels', async () => {
  const { dockController } = await import('../src/workbench/dockController');
  interface MockPanel {
    id: string;
    component: string;
    title: string;
    params?: Record<string, unknown>;
    position?: unknown;
    initialWidth?: number;
    initialHeight?: number;
    group: { api: { width: number; height: number } };
    api: { setActive: () => void; setTitle: (t: string) => void; close: () => void };
  }
  const panels: MockPanel[] = [];
  let active: MockPanel | undefined;
  let cleared = false;

  const mkPanel = (opts: {
    id: string;
    component: string;
    title: string;
    params?: Record<string, unknown>;
    position?: unknown;
    initialWidth?: number;
    initialHeight?: number;
  }): MockPanel => {
    const p: MockPanel = {
      ...opts,
      group: { api: { width: 1000, height: 600 } },
      api: {
        setActive: () => {
          active = p;
        },
        setTitle: (t: string) => {
          p.title = t;
        },
        close: () => {
          const idx = panels.indexOf(p);
          if (idx >= 0) panels.splice(idx, 1);
        },
      },
    };
    return p;
  };

  const mockApi = {
    get panels() {
      return panels;
    },
    get activePanel() {
      return active;
    },
    clear() {
      cleared = true;
      panels.length = 0;
    },
    getPanel(id: string) {
      return panels.find((p) => p.id === id);
    },
    addPanel(opts: Parameters<typeof mkPanel>[0]) {
      const p = mkPanel(opts);
      panels.push(p);
      return p;
    },
    toJSON() {
      return { grid: { root: {} }, panels: Object.fromEntries(panels.map((p) => [p.id, p])) };
    },
    fromJSON() {},
  };

  dockController.attachApi(mockApi as never);
  try {
    // 1. Debug perspective: spawn individual signal next to watch-locals, then stack 2nd below 1st
    mockApi.clear();
    panels.push(
      mkPanel({ id: 'code-disasm', component: 'code-disasm', title: 'Code / Disasm' }),
      mkPanel({ id: 'watch-locals', component: 'watch-locals', title: 'Watch & Locals' })
    );
    active = panels[0];
    const id1 = dockController.spawnSignalScopePanel({ id: 'w-sq', name: 'wave_square' });
    const id2 = dockController.spawnSignalScopePanel({ id: 'w-cnt', name: 'wave_count' });
    assert.equal(id1, 'live-scope-ch-w-sq');
    assert.equal(id2, 'live-scope-ch-w-cnt');
    const p1 = mockApi.getPanel(id1!)!;
    const p2 = mockApi.getPanel(id2!)!;
    assert.deepEqual(p1.params, { channelId: 'w-sq', channelName: 'wave_square' });
    assert.equal((p1.position as { referencePanel: MockPanel; direction: string }).referencePanel.id, 'watch-locals');
    assert.equal((p1.position as { direction: string }).direction, 'right');
    assert.equal((p2.position as { referencePanel: MockPanel; direction: string }).referencePanel.id, id1);
    assert.equal((p2.position as { direction: string }).direction, 'below');
    // Re-spawning focuses existing panel cleanly without creating a duplicate
    assert.equal(dockController.spawnSignalScopePanel({ id: 'w-sq', name: 'wave_square' }), id1);
    assert.equal(active?.id, id1);
    assert.equal(panels.filter((p) => p.id === id1).length, 1);

    // openOrFocusPanel('live-scope') must spawn master 'live-scope', never hijack 'live-scope-ch-*'
    dockController.openOrFocusPanel('live-scope');
    assert.ok(mockApi.getPanel('live-scope'));

    // 2. Scope & Trace splitSignalsToDockPanels puts channel 0 right of live-scope & stacks remaining below
    mockApi.clear();
    panels.push(mkPanel({ id: 'live-scope', component: 'live-scope', title: 'Live Scope' }));
    const created = dockController.splitSignalsToDockPanels([
      { id: 'w1', name: 'ch1' },
      { id: 'w2', name: 'ch2' },
      { id: 'w3', name: 'ch3' },
    ]);
    assert.deepEqual(created, ['live-scope-ch-w1', 'live-scope-ch-w2', 'live-scope-ch-w3']);
    const c1 = mockApi.getPanel('live-scope-ch-w1')!;
    const c2 = mockApi.getPanel('live-scope-ch-w2')!;
    const c3 = mockApi.getPanel('live-scope-ch-w3')!;
    assert.equal((c1.position as { referencePanel: MockPanel; direction: string }).referencePanel.id, 'live-scope');
    assert.equal((c1.position as { direction: string }).direction, 'right');
    assert.equal((c2.position as { referencePanel: MockPanel; direction: string }).referencePanel.id, c1.id);
    assert.equal((c2.position as { direction: string }).direction, 'below');
    assert.equal(c2.initialHeight, 400);
    assert.equal((c3.position as { referencePanel: MockPanel; direction: string }).referencePanel.id, c2.id);
    assert.equal(c3.initialHeight, 200);
    assert.equal(cleared, true);
  } finally {
    dockController.detachApi();
  }
});

test('MCP Cortex-M session and step use the ARM debug state and complete', async () => {
  const { cancelTaskRefresh } = await import('../src/controllers/debugExecutionController');
  const oldCache = telemetryBus.snapshotCache;
  const epoch = telemetryBus.controlEpoch;
  const armElf = {
    ...emptyElf,
    fileName: 'arm.elf',
    header: {
      ...emptyElf.header,
      architecture: 'ARM_CORTEX_M' as const,
      machine: 40,
      elfClass: 32 as const,
      endianness: 'little' as const,
    },
    nativeImageId: 55,
  };
  telemetryBus.resetSnapshotCache(armElf);
  const { performMcp, useMcp } = await import('../src/controllers/mcpController');
  const { useDebugStore, useFirmwareStore, useSessionStore } = await import('../src/stores');
  const prevDebug = useDebugStore.getState();
  const prevFirmware = useFirmwareStore.getState();
  const prevSession = useSessionStore.getState();
  const original = telemetryBus.probexClient;
  const active = () => true;
  let pc = 0x0800_0100;
  let revision = 5;
  const registers = () => ({
    R0: 0, R1: 0, R2: 0, R3: 0, R4: 0, R5: 0, R6: 0, R7: 0,
    R8: 0, R9: 0, R10: 0, R11: 0, R12: 0, SP: 0x2000_1000, LR: 0xffff_ffff,
    PC: pc, xPSR: 0x0100_0000, MSP: 0x2000_1000, PSP: 0, PRIMASK: 0,
  });
  const armSession = {
    link: 'tauri-usb',
    streaming: false,
    activeTransport: { arch: 'ARM_CORTEX_M', kind: 0, clockHz: 1_000_000, name: 'SWD' },
  };
  try {
    telemetryBus.probexClient = {
      getLinkKind: () => 'tauri-usb',
      isConnected: () => true,
      getSession: () => armSession,
      engineState: async () => ({ sessionId: 7, hart: 0, revision, target: 'halted' }),
      supportsCapture: () => false,
      canPipelineSteps: () => false,
      hasRvTriggers: () => false,
      getActiveCoreIndex: () => 0,
      pollTargetHalted: async () => ({ halted: true, pc }),
      stepContext: async () => ({ halted: true, pc }),
      readCoreRegisters: async () => registers(),
      step: async () => {
        pc += 2;
        revision++;
        return { pc };
      },
      readMemory: async (_address: number, length: number) => new Uint8Array(length),
      readHaltedRam: async () => undefined,
      removeTemporaryBreakpoint: async () => undefined,
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    useFirmwareStore.setState({ ...prevFirmware, elf: armElf as never, diskElfPending: false, importFailed: false, isParsingElf: false, offlineCrashDump: null });
    useSessionStore.setState({
      ...prevSession, selectedChipId: 'stm32f103zet6', isFlashing: false,
      gdbServerStatus: { running: false, clientConnected: false, port: 3333, threadCount: 0, packetsHandled: 0 },
    });
    const snapshot = telemetryBus.snapshotCache.getSnapshot();
    useDebugStore.setState({
      ...prevDebug, status: 'halted', disconnectedSnapshot: null,
      snapshot: {
        ...snapshot,
        pc,
        registers: [
          { name: 'PC', value: pc, prevValue: pc, changed: false, group: 'core' },
          { name: 'SP', value: 0x2000_1000, prevValue: 0x2000_1000, changed: false, group: 'core' },
        ],
      },
    });
    useMcp.setState({ control: true, ram: false });
    const request = { id: 'arm-one', peer: '127.0.0.1', lan: false, args: { purpose: 'Check ARM PC' } };
    const session = await performMcp({ ...request, name: 'insight_session' }, active);
    assert.ok('stopId' in session && session.stopId);
    assert.equal('status' in session ? session.status : undefined, 'halted');
    const result = await performMcp({
      ...request,
      name: 'insight_step',
      args: { ...request.args, mode: 'inst', stopId: session.stopId },
    }, active);
    assert.ok('pc' in result && result.pc === '0x08000102');
    assert.ok('stepCompleted' in result && result.stepCompleted);
    assert.ok('registers' in result && result.registers.PC === '0x08000102');
    const afterStep = await performMcp({ ...request, name: 'insight_session' }, active);
    assert.ok('stopId' in afterStep && afterStep.stopId);
    const evaluate = await performMcp({
      ...request,
      name: 'insight_evaluate',
      args: { ...request.args, stopId: afterStep.stopId, expressions: ['$sp', '*0x20000000'] },
    }, active);
    const evaluated = (evaluate as { items?: Array<{ ok?: boolean; value?: number }> }).items;
    assert.equal(evaluated?.length, 2);
    assert.equal(evaluated?.[0]?.ok, true);
    assert.equal(evaluated?.[0]?.value, 0x2000_1000);
    assert.equal(evaluated?.[1]?.ok, true);
    assert.equal(evaluated?.[1]?.value, 0);
  } finally {
    cancelTaskRefresh();
    telemetryBus.controlEpoch = epoch;
    telemetryBus.snapshotCache = oldCache;
    useMcp.setState({ control: false });
    telemetryBus.probexClient = original;
    useDebugStore.setState(prevDebug, true);
    useFirmwareStore.setState(prevFirmware, true);
    useSessionStore.setState(prevSession, true);
  }
});

test('ARM hardware goal installs extra points and reports watchpoint events', async () => {
  const { cancelTaskRefresh, runHardwareGoal } = await import('../src/controllers/debugExecutionController');
  const oldCache = telemetryBus.snapshotCache;
  const epoch = telemetryBus.controlEpoch;
  const armElf = {
    ...emptyElf,
    fileName: 'arm.elf',
    header: {
      ...emptyElf.header,
      architecture: 'ARM_CORTEX_M' as const,
      machine: 40,
      elfClass: 32 as const,
      endianness: 'little' as const,
    },
    nativeImageId: 56,
    instructions: [
      { address: 0x0800_0100, size: 2 as const, mnemonic: 'str', operands: 'r0, [r1]', bytes: Uint8Array.of(0x08, 0x60), bytesHex: '0860' },
      { address: 0x0800_0102, size: 2 as const, mnemonic: 'str', operands: 'r0, [r1]', bytes: Uint8Array.of(0x08, 0x60), bytesHex: '0860' },
    ],
  };
  telemetryBus.resetSnapshotCache(armElf);
  const { useDebugStore, useFirmwareStore, useSessionStore } = await import('../src/stores');
  const prevDebug = useDebugStore.getState();
  const prevFirmware = useFirmwareStore.getState();
  const prevSession = useSessionStore.getState();
  const original = telemetryBus.probexClient;
  let pc = 0x0800_0100;
  let revision = 7;
  const bytes = new Map<number, number>();
  const setWord = (address: number, value: number) => {
    for (let i = 0; i < 4; i++) bytes.set(address + i, (value >>> (8 * i)) & 0xff);
  };
  setWord(0x2000_0000, 0x20);
  setWord(0x2000_0010, 0x100);
  setWord(0x2000_0020, 0x2000_0100);
  const installedBreakpoints: number[] = [];
  const removedBreakpoints: number[] = [];
  const installedWatchpoints: number[] = [];
  const removedWatchpoints: number[] = [];
  let resumes = 0;
  const registers = () => ({
    R0: 0x30, R1: 0x2000_0000, R2: 0, R3: 0, R4: 0, R5: 0, R6: 0, R7: 0,
    R8: 0, R9: 0, R10: 0, R11: 0, R12: 0, SP: 0x2000_1000, LR: 0xffff_ffff,
    PC: pc, xPSR: 0x0100_0000, MSP: 0x2000_1000, PSP: 0, PRIMASK: 0,
  });
  const armSession = {
    link: 'tauri-usb',
    streaming: false,
    activeTransport: { arch: 'ARM_CORTEX_M', kind: 0, clockHz: 1_000_000, name: 'SWD' },
  };
  try {
    telemetryBus.probexClient = {
      getLinkKind: () => 'tauri-usb',
      isConnected: () => true,
      getSession: () => armSession,
      engineState: async () => ({ sessionId: 8, hart: 0, revision, target: 'halted' }),
      supportsCapture: () => false,
      canPipelineSteps: () => false,
      hasRvTriggers: () => false,
      getActiveCoreIndex: () => 0,
      readCoreRegisters: async () => registers(),
      readMemory: async (address: number, length: number) => {
        const out = new Uint8Array(length);
        for (let i = 0; i < length; i++) out[i] = bytes.get(address + i) ?? 0;
        return out;
      },
      installBreakpoint: async (address: number, token: number) => {
        installedBreakpoints.push(address, token);
      },
      removeBreakpoint: async (token: number) => {
        removedBreakpoints.push(token);
      },
      installWatchpoint: async (address: number, size: number, _access: string, slot: number) => {
        installedWatchpoints.push(address, size, slot);
        setWord(0xe000_1028 + slot * 16, 6);
      },
      removeWatchpoint: async (slot: number) => {
        removedWatchpoints.push(slot);
        setWord(0xe000_1028 + slot * 16, 0);
      },
      resume: async () => {
        resumes++;
        setWord(0xe000_1028, (1 << 24) | 6);
        if (resumes === 1) setWord(0x2000_0000, 0x10);
        else {
          setWord(0x2000_0000, 0x30);
          setWord(0x2000_0010, 0x200);
        }
        pc = 0x0800_0100 + resumes * 2;
        revision++;
      },
      pollTargetHalted: async () => ({ halted: true, pc, dfsr: 4 }),
      halt: async () => ({ pc }),
      readHaltedRam: async () => undefined,
      removeTemporaryBreakpoint: async () => undefined,
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    useFirmwareStore.setState({
      ...prevFirmware, elf: armElf as never, diskElfPending: false,
      importFailed: false, isParsingElf: false, offlineCrashDump: null,
    });
    useSessionStore.setState({
      ...prevSession, selectedChipId: 'stm32f103zet6', isFlashing: false,
      gdbServerStatus: { running: false, clientConnected: false, port: 3333, threadCount: 0, packetsHandled: 0 },
    });
    const snapshot = telemetryBus.snapshotCache.getSnapshot();
    useDebugStore.setState({
      ...prevDebug, status: 'halted', disconnectedSnapshot: null,
      snapshot: {
        ...snapshot,
        pc: 0x0800_0100,
        registers: [
          { name: 'PC', value: 0x0800_0100, prevValue: 0x0800_0100, changed: false, group: 'core' },
          { name: 'SP', value: 0x2000_1000, prevValue: 0x2000_1000, changed: false, group: 'core' },
        ],
      },
    });
    const capture = await runHardwareGoal(0x2000_0000, revision, 4, 100, {
      extra: [[0x2000_0010, 4]],
      limit: 3,
      condition: 'after > before',
      mask: 0xffff_ffff,
      value: 0x30,
      task: 0x2000_0100,
      current_tcb: 0x2000_0020,
      sp_below: 0x2000_2000,
    });
    assert.deepEqual(installedWatchpoints, [0x2000_0000, 4, 0, 0x2000_0010, 4, 1]);
    assert.equal(installedBreakpoints.length, 0);
    assert.deepEqual(removedWatchpoints, [1, 0]);
    assert.equal(resumes, 2);
    assert.equal(capture.timed_out, false);
    assert.equal(capture.write_completed, true);
    assert.equal(capture.events?.length, 2);
    assert.equal(capture.events?.[0]?.address, 0x2000_0000);
    assert.equal(capture.events?.[0]?.matched, false);
    assert.equal(capture.events?.[0]?.before, 0x20);
    assert.equal(capture.events?.[0]?.after, 0x10);
    assert.equal(capture.events?.[1]?.address, 0x2000_0000);
    assert.equal(capture.events?.[1]?.matched, true);
    assert.equal(capture.events?.[1]?.before, 0x10);
    assert.equal(capture.events?.[1]?.after, 0x30);
    assert.equal(capture.events?.[1]?.tcb, 0x2000_0100);
    assert.equal(capture.events?.[1]?.sp, 0x2000_1000);
    assert.equal(capture.events?.[0]?.writer?.[0], 0x0800_0100);
    assert.equal(capture.events?.[1]?.writer?.[0], 0x0800_0102);
    assert.equal(capture.writer?.[0], 0x0800_0102);
  } finally {
    cancelTaskRefresh();
    telemetryBus.controlEpoch = epoch;
    telemetryBus.snapshotCache = oldCache;
    telemetryBus.probexClient = original;
    useDebugStore.setState(prevDebug, true);
    useFirmwareStore.setState(prevFirmware, true);
    useSessionStore.setState(prevSession, true);
  }
});

test('ARM multi-address source breakpoints install and remove every slot', async () => {
  const { toggleBreakpoint, deleteBreakpoint } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore, useFirmwareStore, useSessionStore } = await import('../src/stores');
  const prevDebug = useDebugStore.getState();
  const prevFirmware = useFirmwareStore.getState();
  const prevSession = useSessionStore.getState();
  const original = telemetryBus.probexClient;
  const installs: Array<[number, number]> = [];
  const removals: number[] = [];
  const path = '/proj/src/main.c';
  const sourceFile = {
    path,
    name: 'main.c',
    language: 'c' as const,
    lines: Array.from({ length: 12 }, (_, index) => ({
      line: index + 1,
      file: path,
      text: index === 9 ? '  a = 1; b = 2;' : '  ;',
      addresses: [],
    })),
  };
  const elf = {
    ...emptyElf,
    dwarfAddressLines: [[0x0800_0100, path, 10], [0x0800_0108, path, 10]] as Array<[number, string, number]>,
    dwarfStatements: [0x0800_0100, 0x0800_0108],
    instructions: [
      { address: 0x0800_0100, size: 4 as const, mnemonic: 'mov', operands: 'r0, #1', bytes: new Uint8Array(4), bytesHex: '00000000' },
      { address: 0x0800_0108, size: 4 as const, mnemonic: 'mov', operands: 'r1, #2', bytes: new Uint8Array(4), bytesHex: '00000000' },
    ],
  };
  try {
    const activeTransport = { arch: 'ARM_CORTEX_M', kind: 0, clockHz: 1_000_000, name: 'SWD' };
    telemetryBus.probexClient = {
      isConnected: () => true,
      getSession: () => ({ link: 'tauri-usb', streaming: false, activeTransport }),
      installBreakpoint: async (address: number, token: number) => { installs.push([address, token]); },
      removeTemporaryBreakpoint: async (token: number) => { removals.push(token); },
      removeBreakpoint: async (token: number) => { removals.push(token); },
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    telemetryBus.bpHwSlotMap.clear();
    telemetryBus.bpExtraSlots.clear();
    telemetryBus.bpHwSlotCounter = 1;
    useSessionStore.setState({
      ...prevSession,
      gdbServerStatus: { running: false, clientConnected: false, port: 3333, threadCount: 0, packetsHandled: 0 },
    });
    useFirmwareStore.setState({ ...prevFirmware, elf: elf as never, pathRules: [] });
    useDebugStore.setState({ ...prevDebug, breakpoints: [] });
    toggleBreakpoint(0x0800_0100, 'main', 'main.c:10', sourceFile);
    assert.deepEqual(installs, [[0x0800_0100, 1], [0x0800_0108, 2]]);
    const breakpoint = useDebugStore.getState().breakpoints[0]!;
    assert.deepEqual(breakpoint.extraAddresses, [0x0800_0108]);
    assert.equal(breakpoint.sync, 'pending');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(useDebugStore.getState().breakpoints[0]?.enabled, true);
    deleteBreakpoint(breakpoint.id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(useDebugStore.getState().breakpoints.length, 0);
    assert.deepEqual(removals.sort((a, b) => a - b), [1, 2]);
  } finally {
    telemetryBus.probexClient = original;
    telemetryBus.bpHwSlotMap.clear();
    telemetryBus.bpExtraSlots.clear();
    telemetryBus.bpHwSlotCounter = 1;
    useDebugStore.setState(prevDebug, true);
    useFirmwareStore.setState(prevFirmware, true);
    useSessionStore.setState(prevSession, true);
  }
});

test('run to main preserves unsigned RV32 addresses and only strips the Thumb flag for ARM', async () => {
  const { atMain } = await import('../src/controllers/probeSessionController');
  assert.ok(atMain(0x80001000, 0x80001000, 'RISCV_RV32'));
  assert.ok(!atMain(0x80001001, 0x80001000, 'RISCV_RV32'));
  assert.ok(atMain(0x80001000, 0x80001001, 'ARM_CORTEX_M'));
});

test('Cortex-M RAM stays halted and DFP Flash releases debug before acquiring the lease', async () => {
  const { registerImportedCortexTarget } = await import('../src/engine/cortexPackRegistry');
  const { programCurrentElf, flashExternalFile } = await import('../src/controllers/probeSessionController');
  const { cancelTaskRefresh } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const target = registerImportedCortexTarget('6'.repeat(64), {
    vendor: 'Example', family: 'RAM', name: 'LoadOnly', core: 'Cortex-M4', processor: 'CM4', ap: 0, jtagDebug: false,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
    ramRegions: [{ start: 0x2000_0000, size: 0x1000 }],
    banks: [], hasScript: false, hasDfpFlash: false,
  });
  const rawBytes = new Uint8Array(256);
  rawBytes.set([0x00, 0x10, 0x00, 0x20, 0x21, 0x00, 0x00, 0x20]);
  const pc = 0x0800_1234;
  const main = {
    index: 1, name: 'main', value: 0x2000_0041, size: 4, type: 'FUNC' as const,
    bind: 'GLOBAL' as const, sectionIndex: 1, sectionName: '.text',
  };
  const elf: ParsedElfImage = {
    ...emptyElf, rawBytes, fileName: 'load-only.elf', fileSize: rawBytes.byteLength,
    header: {
      ...emptyElf.header, architecture: 'ARM_CORTEX_M', machine: 40,
      elfClass: 32, endianness: 'little', phNum: 1, phEntSize: 32,
    },
    programHeaders: [{
      index: 0, type: 1, typeName: 'LOAD', flags: 5, offset: 0,
      paddr: 0x2000_0000, vaddr: 0x2000_0000, filesz: 256, memsz: 256, flagsText: 'R E', align: 4,
    }],
  };
  const oldFirmware = useFirmwareStore.getState();
  const oldSession = useSessionStore.getState();
  const oldDebug = useDebugStore.getState();
  const oldUi = useUiStore.getState();
  const oldClient = telemetryBus.probexClient;
  const oldCache = telemetryBus.snapshotCache;
  let written = new Uint8Array(0);
  let executionCalls = 0;
  let halted = true;
  let writeCalls = 0;
  let ap = 0;
  let session = 7;
  let cleanups = 0;
  const ramTransport = { arch: 'ARM_CORTEX_M' };
  const host = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  try {
    telemetryBus.probexClient = {
      isConnected: () => true,
      targetId: target.id,
      getDesktopSessionId: () => session,
      getActiveCoreIndex: () => ap,
      releaseTransport: async () => {
        cleanups++;
        assert.equal(useSessionStore.getState().isFlashing, true);
        ap = 3;
      },
      getSession: () => ({ activeTransport: ramTransport }),
      pollTargetHalted: async () => ({ halted, pc }),
      writeMemory: async (address: number, bytes: Uint8Array) => {
        assert.equal(address, 0x2000_0000);
        written = new Uint8Array(bytes);
        writeCalls++;
      },
      readMemory: async (address: number, length: number) =>
        address === 0x2000_0000 ? written.slice(0, length) : new Uint8Array(length),
      readCoreRegisters: async () => ({ PC: pc, SP: 0, LR: 0, xPSR: 0x0100_0000 }),
      runToTemporaryBreakpoint: async () => { executionCalls++; return { pc }; },
      resume: async () => { executionCalls++; },
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    useSessionStore.setState({ selectedChipId: target.id });
    for (const symbols of [[main], []]) {
      const image = { ...elf, symbols };
      useFirmwareStore.setState({ elf: image, diskElfPending: false, offlineCrashDump: null, importFailed: false, isParsingElf: false });
      telemetryBus.resetSnapshotCache(image);
      const loaded = await programCurrentElf(true, true, false, true);
      assert.ok(loaded && 'verified' in loaded && loaded.verified);
      assert.equal('started' in loaded && loaded.started, false);
      assert.deepEqual(written, rawBytes);
      assert.equal(useSessionStore.getState().flashProgress?.stage, 'done');
    }
    halted = false;
    assert.equal(await programCurrentElf(true, false, false, true), undefined);
    assert.match(useUiStore.getState().errorBanner ?? '', /requires a confirmed halt/);
    assert.equal(writeCalls, 2);
    assert.equal(executionCalls, 0);
    await programCurrentElf(true, true);
    assert.equal(useUiStore.getState().confirmDownload?.kind, 'ram');
    assert.equal(writeCalls, 2);
    session++;
    await programCurrentElf(true, true, true);
    assert.equal(useUiStore.getState().confirmDownload?.session, session);
    assert.equal(writeCalls, 2);
    halted = true;
    const fromUi = await programCurrentElf(true, true, true);
    assert.ok(fromUi && 'started' in fromUi && fromUi.started === false);
    assert.equal(writeCalls, 3);
    assert.equal(executionCalls, 0);
    assert.equal(useUiStore.getState().confirmDownload, null);
    assert.equal(cleanups, 0);
    const flash = { ...elf, programHeaders: [{ ...elf.programHeaders[0]!, paddr: 0x0800_0000 }] };
    useFirmwareStore.setState({ elf: flash });
    await programCurrentElf(true, true);
    assert.match(useUiStore.getState().errorBanner ?? '', /No Flash algorithm/);
    assert.equal(useUiStore.getState().confirmDownload, null);
    assert.equal(cleanups, 0);
    // Only a pack with a Flash method should reach confirmation and the lease.
    registerImportedCortexTarget(target.packId, { ...target.device, hasDfpFlash: true });
    await programCurrentElf(true, true, false, true);
    assert.match(useUiStore.getState().errorBanner ?? '', /Only RAM/);
    assert.equal(writeCalls, 3);
    await programCurrentElf(true, true);
    assert.equal(useUiStore.getState().confirmDownload?.kind, 'flash');
    ap = 3;
    await programCurrentElf(true, true, true);
    assert.match(useUiStore.getState().errorBanner ?? '', /AP0/);
    assert.equal(cleanups, 0);
    ap = 0;
    await programCurrentElf(true, true, true);
    assert.equal(cleanups, 1);
    assert.match(useUiStore.getState().errorBanner ?? '', /DFP download session changed/);
    assert.equal(useSessionStore.getState().isFlashing, false);

    ap = 0;
    const calls: string[] = [];
    let attached = true;
    const active = { arch: 'ARM_CORTEX_M', kind: 3, clockHz: 1_000_000 };
    Object.assign(telemetryBus.probexClient, {
      getSession: () => ({ activeTransport: attached ? active : null }),
      releaseTransport: async () => { calls.push('release'); attached = false; },
      programming: async (acquire: boolean) => { calls.push(acquire ? 'acquire' : 'unlock'); },
      attachTransport: async (kind: number, hz: number) => {
        assert.equal(kind, active.kind);
        assert.equal(hz, active.clockHz);
        calls.push('reattach');
        attached = true;
      },
      resetHalt: async () => { calls.push('reset'); return { pc }; },
      configureSession: async () => { calls.push('restore'); return true; },
      runToTemporaryBreakpoint: async (address: number) => { calls.push('main'); return { pc: address & ~1 }; },
    });
    Object.defineProperty(globalThis, '__TAURI_INTERNALS__', {
      configurable: true,
      value: { invoke: async (command: string) => { calls.push(command); } },
    });
    useFirmwareStore.setState({ elf: { ...flash, symbols: [{ ...main, value: 0x0800_0041 }] } });
    await programCurrentElf(true, true);
    assert.equal(calls.length, 0);
    const result = await programCurrentElf(true, true, true);
    assert.deepEqual(calls, ['release', 'acquire', 'cortex_program', 'unlock', 'reattach', 'reset', 'restore', 'main']);
    assert.ok(result?.verified);
    assert.equal(useSessionStore.getState().isFlashing, false);
    calls.length = 0;
    await flashExternalFile(new File([Uint8Array.of(1, 2, 3)], 'update.bin'), 0x0800_0010, true, true);
    const external = useUiStore.getState().confirmDownload?.external;
    assert.equal(external?.name, 'update.bin');
    assert.equal(external?.segments[0]?.address, 0x0800_0010);
    assert.equal(calls.length, 0);
    const bin = await programCurrentElf(true, true, true);
    assert.equal(bin?.totalBytes, 3);
    assert.deepEqual(calls, ['release', 'acquire', 'cortex_program', 'unlock', 'reattach', 'reset', 'restore']);
    assert.equal(writeCalls, 3);
    for (const fail of ['reset', 'reattach', 'cortex_program']) {
      calls.length = 0;
      attached = true;
      useDebugStore.getState().setStatus('halted');
      const record = (action: string) => {
        calls.push(action);
        if (action === fail) throw Error('failed ' + action);
      };
      Object.defineProperty(globalThis, '__TAURI_INTERNALS__', {
        configurable: true, value: { invoke: async (command: string) => record(command) },
      });
      Object.assign(telemetryBus.probexClient, {
        attachTransport: async () => { record('reattach'); attached = true; },
        resetHalt: async () => { record('reset'); return { pc }; },
      });
      await programCurrentElf(true, true);
      await programCurrentElf(true, true, true);
      const expected = ['release', 'acquire', 'cortex_program', 'unlock'];
      if (fail !== 'cortex_program') expected.push('reattach');
      if (fail === 'reset') expected.push('reset');
      assert.deepEqual(calls, expected);
      assert.equal(useDebugStore.getState().status, 'uncertain');
      assert.equal(useSessionStore.getState().isFlashing, false);
      assert.match(useUiStore.getState().errorBanner ?? '', new RegExp('failed ' + fail));
    }
  } finally {
    if (host) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', host);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
    cancelTaskRefresh();
    telemetryBus.probexClient = oldClient;
    telemetryBus.snapshotCache = oldCache;
    useFirmwareStore.setState(oldFirmware);
    useSessionStore.setState(oldSession);
    useDebugStore.setState(oldDebug);
    useUiStore.setState(oldUi);
  }
});

test('target search crosses categories and preserves the preferred tab when both match', async () => {
  const { searchTargets } = await import('../src/engine/platform');
  const evk = searchTargets(' HPM5100evk ', 'chip');
  assert.equal(evk.category, 'board');
  assert.deepEqual([...evk.matches], ['hpm5100evk']);
  assert.equal(searchTargets('HPM5151xN5x', 'board').category, 'chip');
  for (const category of ['chip', 'board'] as const) {
    assert.equal(searchTargets('HPM5100', category).category, category);
    assert.equal(searchTargets('', category).category, category);
    assert.equal(searchTargets('no_such_device', category).matches.size, 0);
  }
});

test('link resolution requires a compatible interface and a firmware-supported clock', async () => {
  const { resolveProbeLink } = await import('../src/engine/attachPreference');
  const jtag = { kind: 1, name: 'JTAG', flags: 0, available: true, maxHz: 10000000,
    freqBitmap: [0, 0, 0, 0] as [number, number, number, number], supportedFrequenciesHz: [20000000, 5000000] };
  const cjtag = { ...jtag, kind: 2, name: 'cJTAG' };
  const pref = { chip: 'hpm5100evk', serial: 'A', kind: 1, clockHz: 10000000 };
  assert.deepEqual(resolveProbeLink(pref.chip, [cjtag, jtag], pref), { kind: 1, clockHz: 5000000 });
  assert.deepEqual(resolveProbeLink(pref.chip, [{ ...jtag, available: false }, cjtag], pref),
    { kind: 2, clockHz: 5000000 });
  assert.equal(resolveProbeLink(pref.chip, [{ ...jtag, supportedFrequenciesHz: [] }], pref), undefined);
  assert.equal(resolveProbeLink('hpm6750evkmini', [cjtag]), undefined);
});

test('probe selection drains the latest query and locks before awaiting discovery', async t => {
  const { ProbeXSessionClient, ProbeXTauriUsbTransport } = await import('../src/engine/probexClient');
  const { ensureProbeTransports, connectProbeX } = await import('../src/controllers/probeSessionController');
  const before = useSessionStore.getState();
  const { useUiStore } = await import('../src/stores/useUiStore');
  const ui = useUiStore.getState();
  const { probexClient, manualDisconnect } = telemetryBus;
  const devices = ['A', 'B', 'C'].map(serialNumber => ({
    serialNumber, id: serialNumber, source: 'tauri-usb' as const, vid: 0x34b7, pid: 0x8003, productName: 'ProbeX',
  }));
  const queried: string[] = [];
  const releases: (() => void)[] = [];
  const clients: string[] = [];
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  t.mock.method(ProbeXSessionClient.prototype, 'discoverTransportsOnly', async function (this: InstanceType<typeof ProbeXSessionClient>) {
    const serial = Reflect.get(Reflect.get(this, 'transport'), 'preferredSerialNumber');
    queried.push(serial);
    await new Promise<void>(resolve => releases.push(resolve));
    return [{ name: serial, kind: 1, available: true, flags: 0, maxHz: 10000000,
      freqBitmap: [0, 0, 0, 0], supportedFrequenciesHz: [5000000, 10000000] }];
  });
  t.mock.method(ProbeXTauriUsbTransport.prototype, 'open', async function (this: InstanceType<typeof ProbeXTauriUsbTransport>) {
    clients.push(Reflect.get(this, 'preferredSerialNumber'));
    throw Error('test stop before USB');
  });
  try {
    useSessionStore.setState({ selectedChipId: 'hpm5100evk', selectedProbeSerial: 'A',
      discoveredProbes: devices, probeTransportsBySerial: {} });
    ensureProbeTransports('A');
    for (const sn of ['B', 'C']) {
      before.setSelectedProbeSerial(sn);
      ensureProbeTransports(sn);
    }
    before.setDiscoveredProbes(devices.slice(1));
    releases.shift()!();
    await tick();
    assert.deepEqual(queried, ['A', 'C']);
    assert.equal(useSessionStore.getState().probeTransportsBySerial.A, undefined);
    releases.shift()!();
    await tick();
    assert.equal(useSessionStore.getState().probeTransportsBySerial.C?.[0]?.name, 'C');
    before.setDiscoveredProbes(devices.slice(1, 2));
    assert.equal(useSessionStore.getState().probeTransportsBySerial.C, undefined);
    before.setSelectedProbeSerial('B');
    ensureProbeTransports('B');
    void connectProbeX('tauri-usb');
    assert.equal(useSessionStore.getState().probe.status, 'connecting');
    before.setSelectedProbeSerial('A');
    before.setSelectedChipId('hpm5300evk');
    void connectProbeX('tauri-usb');
    assert.equal(useSessionStore.getState().selectedProbeSerial, 'B');
    assert.equal(useSessionStore.getState().selectedChipId, 'hpm5100evk');
    releases.shift()!();
    await tick();
    assert.deepEqual(clients, ['B']);
    assert.equal(useSessionStore.getState().probe.status, 'error');
  } finally {
    before.setSelectedProbeSerial(before.selectedProbeSerial);
    before.setSelectedChipId(before.selectedChipId);
    useSessionStore.setState(before);
    useUiStore.setState(ui);
    Object.assign(telemetryBus, { probexClient, manualDisconnect });
  }
});

test('Cortex-M Scope refreshes live watch values but preserves halt-only words and aliases', async () => {
  const { scopeLayout, stoppedWatches } = await import('../src/engine/watchTypes');
  const { handlePeriodicProbeBatch } = await import('../src/controllers/probeSessionController');
  const { useDebugStore } = await import('../src/stores');
  const { WaveformRingBuffer } = await import('../src/engine/waveformRingBuffer');
  const previous = { ...telemetryBus };
  const oldDebug = useDebugStore.getState();
  const oldFirmware = useFirmwareStore.getState();
  const oldSession = useSessionStore.getState();
  try {
    const elf = { ...emptyElf, header: { ...emptyElf.header, architecture: 'ARM_CORTEX_M' as const } };
    const chip = 'stm32f103zet6';
    useFirmwareStore.setState({ elf });
    useSessionStore.setState({ selectedChipId: chip });
    const cache = telemetryBus.resetSnapshotCache(elf);
    cache.addWatchVariable('running', 0x20000000, 'u32', 0);
    cache.addWatchVariable('held', 0x20000004, 'u32', 7);
    cache.addWatchVariable('alias', 0x20000005, 'u8', 8);
    cache.toggleHaltOnly(cache.getSnapshot().watchVariables[1]!.id, false);
    const watches = cache.getSnapshot().watchVariables;
    assert.deepEqual([...stoppedWatches(watches, chip, elf)], watches.slice(1).map(w => w.id));
    useDebugStore.setState({ status: 'running', liveRunningWatch: true, snapshot: cache.getSnapshot() });
    telemetryBus.probexClient = {
      getSession: () => ({ activeTransport: { arch: 'ARM_CORTEX_M' } }),
      getActiveCoreIndex: () => 0,
    } as unknown as NonNullable<typeof telemetryBus.probexClient>;
    telemetryBus.waveformRing = new WaveformRingBuffer(16);
    telemetryBus.sampleMetrics = { seq: undefined, gaps: 0, late: 0 };
    telemetryBus.streamWatches = watches;
    telemetryBus.streamLayout = scopeLayout(watches);
    telemetryBus.lastLivePublish = -100;
    handlePeriodicProbeBatch({
      arch: 'ARM_CORTEX_M', timerHz: 1000, sampleBytes: 8,
      records: [{ timestampMs: 1, data: Uint8Array.of(42, 0, 0, 0, 100, 101, 0, 0) }],
    });
    assert.deepEqual(useDebugStore.getState().snapshot.watchVariables.map(w => w.value), [42, 7, 8]);
  } finally {
    Object.assign(telemetryBus, previous);
    useDebugStore.setState(oldDebug);
    useSessionStore.setState(oldSession);
    useFirmwareStore.setState(oldFirmware);
  }
});

test('built-in BIN and HEX use the same confirmation, bank and reattach flow on Desktop and WebUSB', async t => {
  const { BUILTIN_CORTEX, registerImportedCortexTarget } = await import('../src/engine/cortexPackRegistry');
  const { programCurrentElf, flashExternalFile } = await import('../src/controllers/probeSessionController');
  const { cancelTaskRefresh } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const { probexClient, snapshotCache } = telemetryBus;
  const previousSession = useSessionStore.getState();
  const previousUi = useUiStore.getState();
  const previousFirmware = useFirmwareStore.getState();
  const previousDebug = useDebugStore.getState();
  t.after(() => {
    cancelTaskRefresh();
    Object.assign(telemetryBus, { probexClient, snapshotCache });
    useSessionStore.setState(previousSession, true);
    useUiStore.setState(previousUi, true);
    useFirmwareStore.setState(previousFirmware, true);
    useDebugStore.setState(previousDebug, true);
  });
  const target = registerImportedCortexTarget(BUILTIN_CORTEX, {
    vendor: 'Example', family: 'Demo', name: 'Demo-M4', core: 'Cortex-M4', processor: 'CM4', ap: 3,
    jtagDebug: false, hasScript: false, hasDfpFlash: false,
    coreProfile: {
      name: 'Cortex-M4', architecture: 'armv7-m', trustZone: 'no', fpu: 'optional',
      dsp: 'optional', helium: 'no', cache: 'no', dataWatchpoints: 'full', cpuidPart: 0xc24,
    },
    banks: [{ name: 'BoardFlash', start: 0x08000000, size: 1024, default: true }],
  }, 'disabled');
  const calls: string[] = [];
  const requests: import('../src/engine/cortexEngine').CortexProgramRequest[] = [];
  const override = (object: object, key: string, value: unknown) => {
    const old = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(object, key, old);
      else Reflect.deleteProperty(object, key);
    });
  };
  override(globalThis, '__TAURI_INTERNALS__', {
    invoke: async (command: string, args: {request: typeof requests[number]}) => {
      if (command === 'cortex_program') { requests.push(args.request); calls.push('program'); }
    },
  });
  override(globalThis, 'fetch', async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)));
  override(globalThis, 'Worker', class {
    onmessage!: (event: { data: unknown }) => void;
    postMessage(message: import('../src/engine/webCortex').WorkerCommand) {
      if (message.kind === 'start') {
        assert.ok(message.request && !('action' in message.request));
        requests.push(message.request);
        this.onmessage({ data: { kind: 'exchange', frame: { tunnel: 3, opcode: 1, body: new Uint8Array(), timeout: 500 } } });
      } else if (message.kind === 'reply') {
        this.onmessage({ data: { kind: 'done', error: message.value instanceof Uint8Array && message.value[0] === 0 ? null : 'exchange failed' } });
      }
    }
    terminate() {}
  });
  useSessionStore.setState({ selectedChipId: target.id, activeCoreIndex: 3 });
  useFirmwareStore.setState({ elf: emptyElf, diskElfPending: false, offlineCrashDump: null, isParsingElf: false });
  telemetryBus.resetSnapshotCache(emptyElf);
  const bin = new File([Uint8Array.of(1, 2, 3, 4)], 'update.bin');
  const hex = new File([':020000040800F2\n:0400100001020304E2\n:00000001FF\n'], 'update.hex');
  let attached = true;
  let active = { arch: 'ARM_CORTEX_M', kind: 3, clockHz: 1000000 };
  let web = false;
  telemetryBus.probexClient = {
    targetId: target.id, isConnected: () => true, getActiveCoreIndex: () => 3,
    getDesktopSessionId: () => web ? undefined : 7,
    getSession: () => ({ link: web ? 'webusb' : 'tauri-usb', activeTransport: attached ? active : null }),
    releaseTransport: async () => { calls.push('release'); attached = false; },
    programming: async (acquire: boolean) => { calls.push(acquire ? 'acquire' : 'unlock'); },
    cortexExchange: async () => { calls.push('program'); return {status: 0, body: new Uint8Array()}; },
    attachTransport: async () => { calls.push('reattach'); attached = true; },
    resetHalt: async () => { calls.push('reset'); return { pc: 0x08000010 }; },
    configureSession: async () => { calls.push('restore'); return true; },
    readCoreRegisters: async () => ({ PC: 0x08000010, SP: 0 }),
    readMemory: async (_address: number, length: number) => new Uint8Array(length),
  } as unknown as NonNullable<typeof telemetryBus.probexClient>;
  for (const file of [bin, hex]) {
    web = file === hex;
    if (web) {
      await flashExternalFile(bin, 0x08000010, true, true);
      active = { ...active };
      await programCurrentElf(true, true, true);
      assert.match(useUiStore.getState().errorBanner ?? '', /session changed/);
      assert.equal(useUiStore.getState().confirmDownload, null);
      override(WebAssembly, 'Suspending', undefined);
      override(WebAssembly, 'promising', () => {});
      await flashExternalFile(bin, 0x08000010, true, true);
      await programCurrentElf(true, true, true);
      assert.match(useUiStore.getState().errorBanner ?? '', /JSPI/);
      assert.deepEqual(calls, []);
      Object.defineProperty(WebAssembly, 'Suspending', { value: class {}, configurable: true });
    }
    await flashExternalFile(file, 0x08000010, true, true);
    assert.equal(useUiStore.getState().confirmDownload?.external?.name, file.name);
    assert.deepEqual(calls, []);
    const result = await programCurrentElf(true, true, true);
    assert.ok(result?.verified, useUiStore.getState().errorBanner ?? 'missing result');
    assert.deepEqual(calls.splice(0), ['release', 'acquire', 'program', 'unlock', 'reattach', 'reset', 'restore']);
    assert.equal(useSessionStore.getState().isFlashing, false);
  }
  const [desktop, browser] = requests;
  assert.equal(desktop!.sessionId, 7);
  assert.deepEqual(browser, { ...desktop, sessionId: 0 });
  assert.equal(browser!.packId, undefined);
  assert.equal(browser!.ap, 3);
  assert.deepEqual(browser!.flashBank, { name: 'BoardFlash', start: 0x08000000 });
  assert.deepEqual(browser!.segments, [{ address: 0x08000010, data: [1, 2, 3, 4] }]);
});

test('toolbar readiness follows the dispatcher until the last control releases its snapshot', () => {
  const states: boolean[] = [];
  const unsubscribe = telemetryBus.pendingControls.subscribe(count => states.push(count > 0));
  const initial = telemetryBus.controlPending;
  try {
    assert.equal(initial, 0);
    telemetryBus.controlPending++;
    telemetryBus.controlPending++;
    telemetryBus.controlPending--;
    assert.equal(telemetryBus.backgroundPaused, true);
    telemetryBus.controlPending--;
    assert.equal(telemetryBus.pendingControls.getState(), 0);
    assert.deepEqual(states, [true, true, true, false]);
  } finally {
    unsubscribe();
    telemetryBus.controlPending = initial;
  }
});

test('immediate WebUSB reconnect waits for the old session to finish closing', async t => {
  const { ProbeXSessionClient, ProbeXWebUsbTransport } = await import('../src/engine/probexClient');
  const { disconnectProbeX, connectProbeX } = await import('../src/controllers/probeSessionController');
  const { useUiStore, useDebugStore } = await import('../src/stores');
  const original = useSessionStore.getState();
  const ui = useUiStore.getState();
  const debug = useDebugStore.getState();
  const { probexClient, manualDisconnect, snapshotCache } = telemetryBus;
  const events: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(ProbeXWebUsbTransport.prototype, 'open', async () => {
    events.push('open');
    throw Error('stop before hardware');
  });
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  try {
    useSessionStore.setState({ selectedChipId: 'hpm5100evk', selectedProbeSerial: 'PXOB-TEST' });
    telemetryBus.probexClient = { close: async () => {
      events.push('release'); await pending; events.push('closed');
    } } as unknown as InstanceType<typeof ProbeXSessionClient>;
    const close = disconnectProbeX();
    void connectProbeX('webusb');
    await tick();
    assert.deepEqual(events, ['release']);
    release();
    await close;
    await tick();
    assert.deepEqual(events, ['release', 'closed', 'open']);
  } finally {
    release();
    useSessionStore.setState(original);
    useUiStore.setState(ui);
    useDebugStore.setState(debug);
    Object.assign(telemetryBus, { probexClient, manualDisconnect, snapshotCache });
  }
});

test('automatic reconnect follows only the previously attached persistent USB probe', async t => {
  const { ProbeXSessionClient } = await import('../src/engine/probexClient');
  const { connectProbeX } = await import('../src/controllers/probeSessionController');
  const { useUiStore, useDebugStore } = await import('../src/stores');
  const original = useSessionStore.getState();
  const ui = useUiStore.getState();
  const debug = useDebugStore.getState();
  const { probexClient, manualDisconnect, snapshotCache, reconnectTimer } = telemetryBus;
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const timers: (() => void)[] = [];
  Object.defineProperty(globalThis, 'window', {configurable:true, value:{
    setTimeout(fn: () => void, ms: number) { if (ms === 1500 || ms === 2500) timers.push(fn); return 1; },
    clearTimeout() {},
  }});
  Object.defineProperty(globalThis, 'navigator', { configurable:true, value:{} });
  const attempts: string[] = [];
  t.mock.method(ProbeXSessionClient.prototype, 'connectAndDiscover', async function(this: InstanceType<typeof ProbeXSessionClient>) {
    const serial = Reflect.get(Reflect.get(this, 'transport'), 'preferredSerialNumber');
    attempts.push(serial);
    const callbacks = Reflect.get(this, 'callbacks');
    callbacks.onSessionUpdate({ activeTransport: {}, firmware: { profileName: 'OB' } });
    callbacks.onSessionUpdate(null);
    callbacks.onDisconnected('link lost');
    return new Promise(() => {});
  });
  try {
    for (const link of ['webusb', 'tauri-usb'] as const) {
      for (const serial of ['PXOB-TEST', 'WEBUSB-1', 'USB-1:2']) {
        timers.length = 0;
        attempts.length = 0;
        telemetryBus.probexClient = null;
        useSessionStore.setState({selectedChipId: 'hpm5100evk', selectedProbeSerial: serial, autoReconnect: true,
          discoveredProbes: [], probexSession: null, probe: {...original.probe,status:'disconnected'}});
        void connectProbeX(link);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(attempts, [serial]);
        assert.equal(timers.length, serial === 'PXOB-TEST' ? 1 : 0);
        if (!timers.length) continue;
        // A stale inventory must not trigger open when live USB enumeration is empty.
        useSessionStore.setState({discoveredProbes: [{serialNumber:serial, source:link,
          id:serial, vid:0x34b7, pid:0x8003, productName:'Lite', manufacturerName:'ProbeX'}]});
        timers.shift()!();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(attempts, [serial]);
        assert.equal(timers.length, 1);
        useSessionStore.setState({selectedProbeSerial:'OTHER'});
        timers.shift()!();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(attempts, [serial]);
      }
    }
  } finally {
    if (oldWindow) Object.defineProperty(globalThis,'window',oldWindow);
    else Reflect.deleteProperty(globalThis,'window');
    if (oldNavigator) Object.defineProperty(globalThis,'navigator',oldNavigator);
    else Reflect.deleteProperty(globalThis,'navigator');
    useSessionStore.setState(original);
    useUiStore.setState(ui);
    useDebugStore.setState(debug);
    Object.assign(telemetryBus, { probexClient, manualDisconnect, snapshotCache, reconnectTimer });
  }
});

test('workbench keeps Auto and Software out of both hardware comparator banks', async t => {
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const { telemetryBus } = await import('../src/services/telemetryBus');
  const { toggleBreakpoint, restoreHardwareDebugResources } = await import('../src/controllers/debugExecutionController');
  const { buildCurrentWorkspaceProfile } = await import('../src/controllers/workspaceIoController');
  const debug = useDebugStore.getState(), session = useSessionStore.getState(), ui = useUiStore.getState();
  const oldSlots = new Map(telemetryBus.bpHwSlotMap);
  const oldCounter = telemetryBus.bpHwSlotCounter;
  t.after(() => {
    useDebugStore.setState(debug, true);
    useSessionStore.setState(session, true);
    useUiStore.setState(ui, true);
    telemetryBus.bpHwSlotMap.clear();
    oldSlots.forEach((v, k) => telemetryBus.bpHwSlotMap.set(k, v));
    telemetryBus.bpHwSlotCounter = oldCounter;
  });
  useSessionStore.setState({ selectedChipId: 'hpm5100evk' });
  useDebugStore.setState({ status: 'halted', breakpoints: [], watchpoints: [], breakpointPolicy: 'HW' });
  toggleBreakpoint(0x80003004);
  useDebugStore.setState({ breakpointPolicy: 'SW' });
  toggleBreakpoint(0x80003008);
  toggleBreakpoint(0x2000);
  assert.match(useUiStore.getState().errorBanner ?? '', /HPM XPI/);
  useDebugStore.setState({ breakpointPolicy: 'Auto' });
  toggleBreakpoint(0x8000300c);
  toggleBreakpoint(0x2000);
  assert.deepEqual(buildCurrentWorkspaceProfile().breakpoints.map(b => b.type), ['HW', 'SW', 'Auto', 'HW']);
  for (const native of [true, false]) {
    const installed: number[] = [];
    const activeTransport = {};
    const client = {
      getSession: () => ({ activeTransport }),
      async configureSession(points: { address: number }[]) {
        if (native) installed.push(...points.map(p => p.address));
        return native;
      },
      async installBreakpoint(address: number) { installed.push(address); },
    };
    await restoreHardwareDebugResources(client as unknown as Parameters<typeof restoreHardwareDebugResources>[0]);
    assert.deepEqual(installed, [0x80003004, 0x2000]);
  }
});

test('mixed Flash stop preserves the execute hit across loader EBREAK and masks only its address', async t => {
  const { useDebugStore } = await import('../src/stores');
  const { resumeFlashRun, finishFlashRun, hasFlashStop } = await import('../src/controllers/flashPointController');
  const debug = useDebugStore.getState();
  t.after(() => useDebugStore.setState(debug, true));
  const pc = 0x80003004;
  useDebugStore.setState({
    breakpoints: [
      { id: 'code', type: 'HW', address: pc, extraAddresses: [pc + 4], enabled: true, hitCount: 0 },
      { id: 'auto', type: 'Auto', address: pc + 20, enabled: true, hitCount: 0 },
    ],
    watchpoints: [{ id: 'data', address: 0x200000, size: 4, access: 'write', enabled: true, slot: 0 }],
  });
  for (const nativeSession of [undefined, {}]) {
    const log: string[] = [];
    let cause = 3;
    const client = {
      nativeSession,
      targetId: 'hpm5100evk',
      isConnected: () => true,
      async readySession() { },
      async pollTargetHalted() { return { halted: true, pc, cause }; },
      async installBreakpoint() { log.push('arm auto'); },
      async removeBreakpoint() { log.push('remove auto'); },
      async readRv32Registers(regs: number[]) { return regs.map(r => r === 0x7b1 ? pc : cause << 6); },
      async configureSession(points: { address: number }[]) {
        assert.deepEqual(points.map(p => p.address), [cause === 1 ? pc + 4 : pc, 0x200000]);
        return true;
      },
      async withoutRvTriggers(run: () => Promise<void>, safe: () => boolean, address: number) {
        assert.equal(address, pc);
        assert.ok(safe());
        log.push('mask');
        await run();
        log.push('restore');
      },
      async step() { cause = 4; log.push('step'); },
      async resume() { log.push('resume'); },
    } as unknown as Parameters<typeof resumeFlashRun>[0];
    await resumeFlashRun(client, () => true);
    cause = 2;
    await finishFlashRun(client);
    assert.ok(hasFlashStop(client));
    cause = 1;
    await resumeFlashRun(client, () => true);
    assert.deepEqual(log, ['arm auto', 'resume', 'remove auto', 'mask', 'step', 'restore', 'arm auto', 'resume']);
    await finishFlashRun(client);
  }
});

test('toolbar entry keeps USB across releases, binds downloads and never replays on loss', async t => {
  const { ProbeXSessionClient } = await import('../src/engine/probexClient');
  const { useUiStore, useFirmwareStore, useDebugStore } = await import('../src/stores');
  const { connectProbeX, releaseTransport, flashCurrentElf, probeEntryBusy } = await import('../src/controllers/probeSessionController');
  const original = useSessionStore.getState(), ui = useUiStore.getState(), fw = useFirmwareStore.getState();
  const debug = useDebugStore.getState(), bus = { ...telemetryBus };
  const elf = buildRiscvRv32gcbDemoElf();
  elf.header.phNum = 1;
  elf.programHeaders = [{ ...elf.programHeaders[0]!, type: 1, filesz: 4, memsz: 4, paddr: 0x80000000 }];
  const calls: string[] = [];
  const proto = ProbeXSessionClient.prototype;
  type Client = InstanceType<typeof ProbeXSessionClient>;
  function update(client: Client, activeTransport: unknown) {
    const session = { ...client.getSession(), activeTransport, targetLost: false };
    Reflect.set(client, 'session', session);
    Reflect.get(client, 'callbacks').onSessionUpdate(session);
  }
  t.mock.method(proto, 'connectAndDiscover', async function(this: Client) {
    calls.push('usb');
    Reflect.set(this, 'session', { link: this.getLinkKind(), firmware: {profileName: 'test'}, tunnels: [],
      transports: [{kind: 1, available: true, supportedFrequenciesHz: [10000000]}] });
    update(this, null);
    return this.getSession();
  });
  t.mock.method(proto, 'attachTransport', async function(this: Client) {
    calls.push('attach');
    update(this, {kind: 1, arch: 'RISCV_RV32', clockHz: 10000000, idcodeOrDpidr: 0x1000563d,
      rv: {resetTransaction: true, fenceI: true}});
  });
  t.mock.method(proto, 'releaseTransport', async function(this: Client) {
    calls.push('release');
    update(this, null);
  });
  t.mock.method(proto, 'isConnected', () => true);
  const { startStopMonitor } = await import('../src/controllers/stopMonitor');
  let lost = false;
  t.mock.method(proto, 'pollTargetHalted', async () => {
    if (lost) throw Error('Hart unavailable');
    return {halted:false};
  });
  for (const op of ['halt','resetHalt','writeMemory','installBreakpoint'] as const)
    t.mock.method(proto, op, () => { calls.push(op); throw Error(op); });
  try {
    for (const hostEnvironment of ['browser', 'tauri'] as const) {
      calls.length = 0;
      telemetryBus.probexClient = null;
      useFirmwareStore.setState({elf, diskElfPending:false, importFailed:false, isParsingElf:false, offlineCrashDump:null});
      useSessionStore.setState({selectedChipId:'hpm5100evk',selectedProbeSerial:'PX-TEST', autoReconnect:false,
        probexSession:null, probe:{...original.probe,hostEnvironment,status:'disconnected'}});
      await flashCurrentElf(true,true);
      const c = useUiStore.getState().confirmDownload?.client;
      assert.ok(c, useUiStore.getState().errorBanner ?? 'missing confirmation');
      ui.setConfirmDownload(null);
      assert.deepEqual(calls, ['usb','attach']);
      await flashCurrentElf(true,true);
      assert.equal(useUiStore.getState().confirmDownload?.client,c);
      telemetryBus.controlPending++;
      try {
        releaseTransport();
        assert.deepEqual(calls, ['usb','attach']);
        assert.equal(useUiStore.getState().confirmDownload?.client,c);
      } finally {
        telemetryBus.controlPending--;
      }
      releaseTransport();
      assert.equal(probeEntryBusy.getState(),true);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(probeEntryBusy.getState(),false);
      assert.equal(useUiStore.getState().confirmDownload,null);
      assert.equal(useSessionStore.getState().probexSession?.activeTransport,null);
      assert.equal(telemetryBus.probexClient,c);
      const link = hostEnvironment === 'tauri' ? 'tauri-usb' : 'webusb';
      await connectProbeX(link);
      assert.equal(useDebugStore.getState().status,'running');
      lost = true;
      const stopMonitor = startStopMonitor();
      await new Promise(resolve => setImmediate(resolve));
      stopMonitor();
      lost = false;
      assert.equal(useSessionStore.getState().probexSession?.targetLost,true);
      await connectProbeX(link);
      await flashCurrentElf(true,true);
      Reflect.get(c,'callbacks').onDisconnected('USB lost');
      assert.equal(useUiStore.getState().confirmDownload,null);
      assert.equal(telemetryBus.probexClient,null);
      await flashCurrentElf(true,true,true);
      assert.deepEqual(calls,['usb','attach','release','attach','attach']);
    }
  } finally {
    Object.assign(telemetryBus,bus);
    useSessionStore.setState(original);
    useUiStore.setState(ui);
    useFirmwareStore.setState(fw);
    useDebugStore.setState(debug);
  }
});

test('WCH confirmation binds the erase range, exact bytes and transport before taking a lease', async () => {
  const {useFirmwareStore,useUiStore} = await import('../src/stores');
  const {programCurrentElf} = await import('../src/controllers/probeSessionController');
  const old = telemetryBus.probexClient, ui = useUiStore.getState();
  const fw = useFirmwareStore.getState(), sess = useSessionStore.getState();
  const elf = buildRiscvRv32gcbDemoElf();
  elf.header.phNum = 1;
  elf.header.entryPoint = 4094;
  elf.programHeaders = [{...elf.programHeaders[0]!,type:1,offset:0,paddr:4094,filesz:4,memsz:4}];
  let leases = 0;
  try {
    for (const link of ['tauri-usb','webusb']) {
      const chip = 'wch:ch32x315';
      let activeTransport = {};
      telemetryBus.probexClient = {
        targetId:chip,isConnected:()=>true,getSession:()=>({link,activeTransport}),
        getActiveCoreIndex:()=>0,programming:async()=>{leases++;},
      } as unknown as NonNullable<typeof telemetryBus.probexClient>;
      useSessionStore.setState({selectedChipId:chip,isFlashing:false});
      useFirmwareStore.setState({elf,diskElfPending:false,importFailed:false,isParsingElf:false,offlineCrashDump:null});
      assert.match(computeDownloadPlan(elf,chip,false,false,null)?.detail ?? '',/0x08000000–0x08001fff/);
      await programCurrentElf(true,true);
      assert.equal(useUiStore.getState().confirmDownload?.kind,'flash');
      ui.setConfirmDownload(null);
      await programCurrentElf(true,true,true);
      await programCurrentElf(true,true);
      activeTransport = {};
      await programCurrentElf(true,true,true);
      assert.match(useUiStore.getState().errorBanner ?? '',/session changed/);
      await programCurrentElf(true,true);
      elf.header.entryPoint = elf.header.entryPoint === 4094 ? 4096 : 4094;
      await programCurrentElf(true,true,true);
      assert.match(useUiStore.getState().errorBanner ?? '',/plan changed/);
      await programCurrentElf(true,true);
      elf.rawBytes[0] = elf.rawBytes[0]! ^ 1;
      await programCurrentElf(true,true,true);
      assert.match(useUiStore.getState().errorBanner ?? '',/plan changed/);
      assert.equal(leases,0);
    }
  } finally {
    telemetryBus.probexClient=old;
    useUiStore.setState(ui);useFirmwareStore.setState(fw);useSessionStore.setState(sess);
  }
});

test('Live Watch writes once without halting, survives refresh and rejects stale or busy edits', async t => {
  const { beginLiveWatchEdit } = await import('../src/controllers/liveWatchEdit');
  const { useDebugStore, useUiStore } = await import('../src/stores');
  const { ProbeXDebugTransportKind } = await import('../src/engine/probexProtocol');
  const previous = { ...telemetryBus };
  const debug = useDebugStore.getState(), firmware = useFirmwareStore.getState();
  const session = useSessionStore.getState(), ui = useUiStore.getState();
  t.after(() => {
    Object.assign(telemetryBus, previous);
    useDebugStore.setState(debug);
    useFirmwareStore.setState(firmware);
    useSessionStore.setState(session);
    useUiStore.setState(ui);
  });
  const elf = { ...emptyElf, header: { ...emptyElf.header, architecture: 'ARM_CORTEX_M' as const } };
  const chip = 'stm32f103zet6';
  const address = 0x20000000;
  const conn = { activeTransport: { arch: 'ARM_CORTEX_M', kind: ProbeXDebugTransportKind.ArmSwd }, streaming: false };
  const writes: number[][] = [];
  const cache = telemetryBus.resetSnapshotCache(elf);
  telemetryBus.probexClient = {
    targetId: chip, isConnected: () => true, getSession: () => conn, getActiveCoreIndex: () => 0,
    writeLiveScalar: async (addr: number, bytes: Uint8Array) => { writes.push([addr, ...bytes]); },
    readPhysicalMemory: async () => Uint8Array.of(12, 0, 0, 0),
  } as unknown as NonNullable<typeof telemetryBus.probexClient>;
  useFirmwareStore.setState({ elf, offlineCrashDump: null });
  useSessionStore.setState({ selectedChipId: chip, activeCoreIndex: 0, isFlashing: false });
  cache.addWatchVariable('counter', address, 'u32', 0);
  cache.addWatchVariable('small', address + 4, 'u16', 0);
  cache.addWatchVariable('wide', address + 8, 'f64', 0);
  cache.addWatchVariable('peripheral', 0x40000000, 'u32', 0);
  cache.addWatchVariable('unaligned', address + 17, 'u32', 0);
  useDebugStore.setState({ status: 'running', liveRunningWatch: true, selectedFrame: null, snapshot: cache.getSnapshot() });
  const [word, ...blocked] = cache.getSnapshot().watchVariables;
  for (const w of blocked) assert.equal(beginLiveWatchEdit(w), undefined, w.name);
  const commit = beginLiveWatchEdit(word!);
  assert.ok(commit);
  useDebugStore.getState().setSnapshot(cache.cache(address, Uint8Array.of(2, 0, 0, 0)));
  await commit(11);
  assert.deepEqual(writes, [[address, 11, 0, 0, 0]]);
  assert.equal(useDebugStore.getState().snapshot.watchVariables[0]!.value, 12);
  assert.match(useUiStore.getState().errorBanner ?? '', /回读|Readback/);
  assert.equal(useDebugStore.getState().status, 'running');
  const stale = beginLiveWatchEdit(word!);
  assert.ok(stale);
  telemetryBus.controlEpoch++;
  await stale(15);
  conn.streaming = true;
  assert.equal(beginLiveWatchEdit(word!), undefined);
  conn.streaming = false;
  useSessionStore.setState({ isFlashing: true });
  assert.equal(beginLiveWatchEdit(word!), undefined);
  useSessionStore.setState({ isFlashing: false });
  useDebugStore.getState().setSnapshot(cache.toggleHaltOnly(word!.id, false));
  assert.equal(beginLiveWatchEdit(word!), undefined);
  assert.equal(writes.length, 1);
});

test('live writes honor RAM, ELF width, local lifetime and exact SBA limits', async () => {
  const { writableLiveWatch } = await import('../src/controllers/liveWatchEdit');
  const { WorkbenchSnapshot } = await import('../src/engine/workbenchSnapshot');
  const { stoppedWatches } = await import('../src/engine/watchTypes');
  const address = 0x80000;
  const watch = new WorkbenchSnapshot(emptyElf).addWatchVariable('v', address, 'u16').watchVariables[0]!;
  const canWrite = (elf: typeof emptyElf, exact = true) =>
    writableLiveWatch(watch, 'hpm6450', 0, elf, stoppedWatches([watch], 'hpm6450', elf), exact);
  assert.equal(canWrite(emptyElf), true);
  assert.equal(canWrite(emptyElf, false), false);
  assert.equal(canWrite({ ...emptyElf, dwarfVariables: [
    { scope: 'local', name: 'v', typeName: 'short', byteSize: 2, frameOffset: 8 },
  ] }), false);
  assert.equal(canWrite({ ...emptyElf, dwarfVariables: [
    { scope: 'global', name: 'v', typeName: 'char', byteSize: 1, address },
  ] }), false);
  for (const flags of [2, 7]) {
    const section = { flags, addr: address, size: 4 } as typeof emptyElf.sections[number];
    assert.equal(canWrite({ ...emptyElf, sections: [section] }), false);
  }
});

test('failed attach leaves target and probe selectable and retries with the newly chosen chip', async t => {
  const { ProbeXSessionClient } = await import('../src/engine/probexClient');
  const { useUiStore, useDebugStore } = await import('../src/stores');
  const { connectProbeX, releaseTransport, selectProbeSerial } = await import('../src/controllers/probeSessionController');
  const original = useSessionStore.getState();
  const ui = useUiStore.getState();
  const debug = useDebugStore.getState();
  const bus = { ...telemetryBus };
  const proto = ProbeXSessionClient.prototype;
  type Client = InstanceType<typeof ProbeXSessionClient>;
  const attemptedTargets: string[] = [];
  let closed = 0;

  function publish(client: Client, activeTransport: unknown) {
    const session = { ...client.getSession(), activeTransport, targetLost: false };
    Reflect.set(client, 'session', session);
    Reflect.get(client, 'callbacks').onSessionUpdate(session);
  }

  t.mock.method(proto, 'connectAndDiscover', async function(this: Client) {
    Reflect.set(this, 'session', {
      link: this.getLinkKind(),
      firmware: { profileName: 'test' },
      tunnels: [],
      transports: [{ kind: 1, available: true, supportedFrequenciesHz: [10_000_000] }],
    });
    publish(this, null);
    return this.getSession();
  });
  t.mock.method(proto, 'attachTransport', async function(this: Client) {
    attemptedTargets.push(this.targetId);
    if (this.targetId === 'hpm5100evk') throw Error('JTAG IDCODE 与目标配置不符');
    publish(this, { kind: 1, arch: 'RISCV_RV32', clockHz: 10_000_000 });
  });
  t.mock.method(proto, 'releaseTransport', async function(this: Client) {
    publish(this, null);
  });
  t.mock.method(proto, 'close', async function(this: Client) {
    closed++;
    Reflect.set(this, 'session', null);
  });
  t.mock.method(proto, 'isConnected', () => true);
  t.mock.method(proto, 'pollTargetHalted', async () => ({ halted: false }));

  try {
    telemetryBus.probexClient = null;
    useSessionStore.setState({
      selectedChipId: 'hpm5100evk',
      selectedProbeSerial: 'PX-A',
      autoReconnect: false,
      probexSession: null,
      probe: { ...original.probe, hostEnvironment: 'tauri', status: 'disconnected' },
    });

    // 1. Wrong target fails attach; USB probe remains open with targetLost=true and activeTransport=null.
    await connectProbeX('tauri-usb');
    assert.deepEqual(attemptedTargets, ['hpm5100evk']);
    assert.equal(useSessionStore.getState().probexSession?.activeTransport, null);
    assert.equal(useSessionStore.getState().probexSession?.targetLost, true);

    // 2. Target device MUST remain re-selectable after attach failure, and retry uses the new chip.
    useSessionStore.getState().setSelectedChipId('hpm6750');
    assert.equal(useSessionStore.getState().selectedChipId, 'hpm6750');
    await connectProbeX('tauri-usb');
    assert.deepEqual(attemptedTargets, ['hpm5100evk', 'hpm6750']);
    assert.ok(useSessionStore.getState().probexSession?.activeTransport);

    // 3. While actively attached, target chip selection remains locked.
    useSessionStore.getState().setSelectedChipId('hpm5100evk');
    assert.equal(useSessionStore.getState().selectedChipId, 'hpm6750');

    // 4. After release, switching probe cleanly disconnects the unattached probe and selects the new serial.
    releaseTransport();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(useSessionStore.getState().probexSession?.activeTransport, null);
    await selectProbeSerial('PX-B');
    assert.equal(closed, 1);
    assert.equal(useSessionStore.getState().probexSession, null);
    assert.equal(useSessionStore.getState().selectedProbeSerial, 'PX-B');
  } finally {
    Object.assign(telemetryBus, bus);
    useSessionStore.setState(original);
    useUiStore.setState(ui);
    useDebugStore.setState(debug);
  }
});

test('MCP prepares an empty passive RV session once and leaves busy targets alone', async t => {
  const { prepareHardwareGoal, hardwareGoalAvailable } = await import('../src/controllers/debugExecutionController');
  const { useDebugStore } = await import('../src/stores');
  const debug = useDebugStore.getState();
  const { probexClient } = telemetryBus;
  t.after(() => {
    useDebugStore.setState(debug, true);
    Object.assign(telemetryBus, { probexClient });
  });
  let updates = 0, armed = false;
  let activeTransport: { arch: string } | undefined;
  const client = {
    getSession: () => ({ link: 'tauri-usb', activeTransport }),
    hasRvTriggers: () => armed,
    supportsCapture: () => true,
    nativeSession: undefined as object | undefined,
    async configureSession(points: unknown[], ...args: unknown[]) {
      assert.equal(args[3], 17);
      assert.deepEqual(points, []);
      updates++;
      this.nativeSession = {};
      return true;
    },
  };
  Object.assign(telemetryBus, { probexClient: client });
  useDebugStore.setState({ status: 'running', breakpoints: [], watchpoints: [] });
  await prepareHardwareGoal(17);
  useDebugStore.setState({ status: 'halted' });
  await prepareHardwareGoal(17);
  activeTransport = { arch: 'ARM_CORTEX_M' };
  await prepareHardwareGoal(17);
  activeTransport = { arch: 'RISCV_RV32' };
  armed = true;
  await prepareHardwareGoal(17);
  armed = false;
  await prepareHardwareGoal(NaN);
  useDebugStore.setState({ breakpoints: [{ id: 'saved' } as typeof debug.breakpoints[number]] });
  await prepareHardwareGoal(17);
  useDebugStore.setState({ breakpoints: [] });
  assert.equal(updates, 0);
  assert.equal(hardwareGoalAvailable(), false);
  await prepareHardwareGoal(17);
  await prepareHardwareGoal(17);
  assert.equal(updates, 1);
  assert.equal(hardwareGoalAvailable(), true);
});

test('halted monitor leaves the wire to a step and invalidates an older poll', async () => {
  const { startStopMonitor } = await import('../src/controllers/stopMonitor');
  const { useDebugStore, useFirmwareStore } = await import('../src/stores');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const debug = useDebugStore.getState(), firmware = useFirmwareStore.getState();
  const session = useSessionStore.getState();
  const { probexClient, executingStep, controlEpoch } = telemetryBus;
  let tick!: () => void;
  let stop: (() => void) | undefined;
  let polls = 0;
  let valid!: () => boolean;
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      setTimeout(callback: () => void) { tick = callback; return 0; },
    } });
    useFirmwareStore.setState({ offlineCrashDump: null });
    useDebugStore.setState({ status: 'halted' });
    useSessionStore.setState({ isFlashing: false,
      gdbServerStatus: { ...session.gdbServerStatus, running: false, clientConnected: false } });
    telemetryBus.probexClient = {
      isConnected: () => true,
      getSession: () => ({ activeTransport: {}, link: 'tauri-usb' }),
      async pollTargetHalted(_limit: number, current: () => boolean, detail: string) {
        assert.equal(detail, 'haltedMonitor');
        polls++;
        valid = current;
        return { halted: false };
      },
    } as unknown as NonNullable<typeof probexClient>;
    telemetryBus.executingStep = true;
    stop = startStopMonitor();
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 0);
    telemetryBus.executingStep = false;
    tick();
    assert.equal(polls, 1);
    assert.equal(valid(), true);
    telemetryBus.controlEpoch++;
    assert.equal(valid(), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(useDebugStore.getState().status, 'halted');
  } finally {
    stop?.();
    Object.assign(telemetryBus, { probexClient, executingStep, controlEpoch });
    useDebugStore.setState(debug);
    useFirmwareStore.setState(firmware);
    useSessionStore.setState(session);
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
