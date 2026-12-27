// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotStackLength } from '../src/engine/armFaultFrame';
import { deviceCapabilities } from '../src/engine/deviceCapabilities';
import { ProbeXDebugTransportKind as Link } from '../src/engine/protocol/frame';
import { thumbMemoryReadAddresses } from '../src/engine/thumbMemory';

if (typeof globalThis.localStorage === 'undefined') {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
      clear: () => { values.clear(); },
    },
    configurable: true,
  });
}

test('Cortex-M snapshot stack length stays inside STM32F103 SRAM at the top', () => {
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x20010000), 0);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x2000ff00), 256);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x2000ff80), 128);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x20000002), 0);
  assert.equal(snapshotStackLength('ARM_CORTEX_M', 'stm32f103zet6', 0, 0x1fffff00), 0);
});

test('non-Cortex-M snapshot stack length keeps its 256-byte budget', () => {
  assert.equal(snapshotStackLength('RISCV_RV32', 'hpm5100evk', 0, 0x00001000), 256);
});

test('fixed STM32F103ZET6 profile allows Desktop GDB over SWD and JTAG', () => {
  for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const activeTransport = {
      arch: 'ARM_CORTEX_M' as const, kind, name: kind === Link.ArmSwd ? 'Arm SWD' : 'Arm JTAG',
      clockHz: 1_000_000, generation: 1, idcodeOrDpidr: kind === Link.ArmSwd ? 0x1ba01477 : 0x3ba00477,
    };
    const session = { link: 'tauri-usb' as const, streaming: false, activeTransport };
    const caps = deviceCapabilities('stm32f103zet6', session);
    assert.equal(caps.attached, true);
    assert.equal(caps.gdb, true);
    assert.equal(caps.gdbFlash, false);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, link: 'webusb' }).gdb, false);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, link: 'virtual-v2' }).gdb, false);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, streaming: true }).gdb, true);
  }
});

test('project profiles import for Cortex-M and reject mismatched or unsupported architectures', async () => {
  const { importProfile } = await import('../src/controllers/workspaceIoController');
  const { useSessionStore } = await import('../src/stores/useSessionStore');
  const { useUiStore } = await import('../src/stores/useUiStore');
  const project = (architecture: string, selectedChipId: string) => new File([JSON.stringify({
    version: 2, format: 'probex-project', savedAt: '2026-12-23T00:00:00.000Z',
    elfFileName: 'firmware.elf', architecture, selectedChipId, rttCtrlAddr: 0,
    breakpoints: [], watchpoints: [], watchVariables: [], pathRules: [],
    probexWsUrl: 'ws://127.0.0.1:3333',
  })], 'test.probex-proj');

  await importProfile(project('ARM_CORTEX_M', 'stm32f103zet6'));
  assert.equal(useUiStore.getState().errorBanner, null);
  assert.equal(useSessionStore.getState().selectedChipId, 'stm32f103zet6');

  await importProfile(project('ARM_CORTEX_M', 'hpm5100evk'));
  assert.match(useUiStore.getState().errorBanner ?? '', /不一致/);

  await importProfile(project('OTHER', 'stm32f103zet6'));
  assert.match(useUiStore.getState().errorBanner ?? '', /不支持此工程文件的架构/);
});

test('extended Thumb memory-step read addresses cover PUSH/POP/LDR/STR families', () => {
  assert.deepEqual(thumbMemoryReadAddresses(0x100, 0xb480, 0x20001000), []); // push {r7}
  assert.deepEqual(thumbMemoryReadAddresses(0x100, 0xbd80, 0x20001000), [0x20001000, 0x20001004]); // pop {r7,pc}
  assert.deepEqual(thumbMemoryReadAddresses(0x100, 0x4801, 0x20001000), [0x108]); // ldr r0,[pc,#4]
  assert.deepEqual(thumbMemoryReadAddresses(0x100, 0x9802, 0x20001000), [0x20001008]); // ldr r0,[sp,#8]
  assert.deepEqual(thumbMemoryReadAddresses(0x100, 0x9001, 0x20001000), []); // str r0,[sp,#4]
  assert.deepEqual(thumbMemoryReadAddresses(0x100, 0xb084, 0x20001000), []); // sub sp,#16
  assert.equal(thumbMemoryReadAddresses(0x100, 0xbd80, 0x20001002), null); // unaligned stack
  assert.equal(thumbMemoryReadAddresses(0x100, 0x4770, 0x20001000), null); // bx lr (register-only)
});

test('workspaceNotice translates Error-prefixed, parameterized and joined Chinese notices in en-US', async () => {
  const { workspaceNotice } = await import('../src/i18n');
  assert.equal(workspaceNotice('zh-CN', 'Error: 请先暂停目标'), 'Error: 请先暂停目标');
  assert.equal(workspaceNotice('en-US', 'Error: 请先暂停目标'), 'Halt the target first.');
  assert.equal(
    workspaceNotice('en-US', '硬件数据观察点最多支持 4 个比较器槽位。'),
    'Hardware data watchpoints support up to 4 comparator slots.'
  );
  assert.equal(
    workspaceNotice('en-US', 'Error: JTAG IDCODE 与目标配置不符 · 0x1000563D'),
    'JTAG IDCODE does not match the selected target · 0x1000563D'
  );
  assert.equal(
    workspaceNotice('en-US', '支持 HPMicro RV32、Arm Cortex-M 与 WCH RISC-V 小端 ELF32 固件'),
    'Supports HPMicro RV32, Arm Cortex-M and WCH RISC-V little-endian ELF32 firmware'
  );
});

test('RAW recording follows the capture, including ELF replacement and exports already in progress', async t => {
  const { telemetryBus: bus } = await import('../src/services/telemetryBus');
  const { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } = await import('../src/stores');
  const { emptyElf } = await import('../src/engine/workbenchSnapshot');
  const { scopeLayout } = await import('../src/engine/watchTypes');
  const { loadElfImage } = await import('../src/controllers/workspaceIoController');
  const { handlePeriodicProbeBatch } = await import('../src/controllers/probeSessionController');
  const { clearSamples, clearTarget } = await import('../src/controllers/debugExecutionController');
  const debug = useDebugStore.getState();
  const session = useSessionStore.getState();
  const firmware = useFirmwareStore.getState();
  const ui = useUiStore.getState();
  const previous = { ...bus };
  t.after(() => {
    bus.resetScope();
    Object.assign(bus, previous);
    useDebugStore.setState(debug);
    useSessionStore.setState(session);
    useFirmwareStore.setState(firmware);
    useUiStore.setState(ui);
  });
  const elf = { ...emptyElf, fileName: 'a.elf', fileSize: 128, workspaceKey: 'a' };
  loadElfImage(elf);
  const record = (name: string) => {
    bus.streamWatches = [{ id: 'a', name, address: 0x20000010, type: 'u32',
      value: 0, prevValue: 0, color: '', plotEnabled: true }];
    bus.streamLayout = scopeLayout(bus.streamWatches);
    handlePeriodicProbeBatch({ arch: 'ARM_CORTEX_M', timerHz: 1000, sampleBytes: 4,
      records: [{ timestampMs: 1, data: Uint8Array.of(1, 2, 3, 4) }] });
    assert.equal(bus.scopeRecording?.count, 1);
    return bus.scopeRecording!;
  };
  const exporting = record('Only_A').csv();
  loadElfImage({ ...elf, fileName: 'b.elf', workspaceKey: 'b' });
  assert.equal(bus.scopeRecording, undefined);
  assert.equal(bus.streamWatches.length, 0);
  assert.equal(bus.waveformRing.getLength(), 0);
  assert.match(await (await exporting).text(), /Only_A[\s\S]*0x01020304/);
  const second = record('Only_B');
  assert.doesNotMatch(await (await second.csv()).text(), /Only_A/);
  bus.resetScope(1000);
  assert.equal(bus.scopeRecording, undefined, 'no old capture before the new first frame');
  record('Again');
  clearSamples();
  assert.equal(bus.scopeRecording, undefined);
  assert.equal(bus.streamWatches.length, 1, 'clearing the plot keeps the running channel layout');
  record('Before_disconnect');
  clearTarget();
  assert.equal(bus.scopeRecording, undefined);
  assert.equal(bus.streamWatches.length, 0);
});
