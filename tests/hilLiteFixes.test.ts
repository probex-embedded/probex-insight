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

test('decodeArmCpuid, decodeTapOrDpIdentity and recommendTargets rank hardware and ELF matches', async () => {
  const { decodeArmCpuid, decodeTapOrDpIdentity, recommendTargets } = await import(
    '../src/engine/targetDetection'
  );
  const { emptyElf } = await import('../src/engine/workbenchSnapshot');

  assert.equal(decodeArmCpuid(0x410fc241), 'Cortex-M4');
  assert.equal(decodeArmCpuid(0x411fd210), 'Cortex-M33');
  assert.equal(decodeArmCpuid(0x631f1320), 'STAR-MC1');

  const swdM4 = decodeTapOrDpIdentity('ARM_CORTEX_M', Link.ArmSwd, 0x2ba01477, 0x410fc241);
  assert.equal(swdM4.coreName, 'Cortex-M4');
  assert.equal(swdM4.designerLabel, 'Arm CoreSight');
  const m4Rec = recommendTargets({ hardware: swdM4 });
  assert.ok(m4Rec);
  assert.equal(m4Rec.source, 'probe');
  const { pickerDirectory } = await import('../src/engine/pickerDirectory');
  const { matchesDetectedTarget } = await import('../src/engine/targetDetection');
  const f407 = m4Rec.candidates.find(c => c.name === 'STM32F407VG');
  assert.ok(f407?.preview && matchesDetectedTarget(f407, swdM4));
  for (const cpuid of [0x410fc231, 0x410fd213, 0x410fc241, 0x410fc201, 0x410fc601]) {
    const hardware = decodeTapOrDpIdentity('ARM_CORTEX_M', Link.ArmSwd, 0x2ba01477, cpuid);
    const result = recommendTargets({ hardware, elf: {
      ...emptyElf, fileSize: 128, fileName: 'STM32U575RI.elf',
      header: { ...emptyElf.header, architecture: 'ARM_CORTEX_M' },
    } });
    assert.ok(result?.candidates.length);
    for (const row of result.candidates) {
      const visible = pickerDirectory('', row.category).targets(row.vendor);
      assert.ok(visible.some(t => t.id === row.id && t.family === row.family));
      assert.ok(matchesDetectedTarget(row, hardware), row.name);
      if (hardware.coreName === 'Cortex-M3') assert.doesNotMatch(row.preview?.core ?? row.coreArch ?? '', /M33/);
      if (hardware.coreName === 'Cortex-M0') assert.doesNotMatch(row.preview?.core ?? row.coreArch ?? '', /M0\+/);
    }
  }
  assert.ok(!m4Rec.candidates.some((c) => c.id === 'stm32f103zet6'));

  const hpmTap = decodeTapOrDpIdentity('RISCV_RV32', Link.RiscvJtag, 0x1000563d);
  assert.equal(hpmTap.designerLabel, 'HPMicro / Andes V5');
  const selected = pickerDirectory('', 'board').targets('HPMicro').find(t => t.id === 'hpm6750evk2');
  assert.ok(selected && matchesDetectedTarget(selected, hpmTap));
  assert.ok(!matchesDetectedTarget(f407, hpmTap));
  const hpmElf = {
    ...emptyElf,
    fileName: 'hello_world.elf',
    fileSize: 4096,
    header: { ...emptyElf.header, architecture: 'RISCV_RV32' as const },
    sections: [
      {
        index: 1,
        name: '.text',
        type: 1,
        typeName: 'PROGBITS',
        flags: 6,
        flagsText: 'AX',
        addr: 0x80003000,
        offset: 0x1000,
        size: 1024,
        link: 0,
        info: 0,
        addralign: 4,
        entsize: 0,
        region: 'FLASH' as const,
        data: new Uint8Array(0),
      },
    ],
    sourceFiles: [{ name: 'board.c', path: 'boards/hpm5100evk/board.c', language: 'c' as const, lines: [] }],
  };
  const hpmRec = recommendTargets({ hardware: hpmTap, elf: hpmElf });
  assert.ok(hpmRec);
  assert.equal(hpmRec.candidates[0]?.id, 'hpm5100evk');
});

test('detached popout panels forward register, memory and watch edits with panel fencing and cycle checks', async () => {
  const globals = ['window', 'BroadcastChannel'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const put = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let input = (_data: import('../src/services/windowSync').SyncMessage) => {};
  const sent: import('../src/services/windowSync').SyncMessage[] = [];
  class Broadcast {
    onmessage?: (event: { data: import('../src/services/windowSync').SyncMessage }) => void;
    constructor() {
      input = (data) => this.onmessage?.({ data });
    }
    postMessage(msg: import('../src/services/windowSync').SyncMessage) {
      sent.push(msg);
    }
    close() {}
  }
  put('BroadcastChannel', Broadcast);
  put('window', {
    location: { search: '', origin: 'http://localhost', pathname: '/' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    open: () => ({
      closed: false,
      close() {
        this.closed = true;
      },
    }),
  });

  const { startMainWindowSyncHost, windowSyncOwnerId, openPopoutPanelWindow } = await import(
    '../src/services/windowSync'
  );
  const { executePopoutRpcCommand } = await import('../src/controllers/popoutController');
  const { inspectRam } = await import('../src/controllers/memoryRegisterController');
  const { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } = await import(
    '../src/stores'
  );
  const { telemetryBus } = await import('../src/services/telemetryBus');

  const origClient = telemetryBus.probexClient;
  const origDebug = useDebugStore.getState();
  const origFw = useFirmwareStore.getState();
  const origSess = useSessionStore.getState();
  const origUi = useUiStore.getState();

  const regWrites: Array<[string, number]> = [];
  const memWrites: Array<[number, number[]]> = [];
  let memValue = new Uint8Array([0x78, 0x56, 0x34, 0x12]);
  const activeSession = {
    activeTransport: {
      arch: 'ARM_CORTEX_M' as const,
      kind: Link.ArmSwd,
      name: 'Arm SWD',
      clockHz: 10_000_000,
      generation: 1,
      idcodeOrDpidr: 0x1ba01477,
    },
    streaming: false,
  };

  try {
    telemetryBus.probexClient = {
      targetId: 'stm32f103zet6',
      features: { progbuf: false },
      isConnected: () => true,
      getActiveCoreIndex: () => 0,
      getSession: () => activeSession,
      pollTargetHalted: async () => ({ halted: true, pc: 0x08000100 }),
      writeCoreRegister: async (name: string, val: number) => {
        regWrites.push([name, val >>> 0]);
      },
      readCoreRegisters: async () => ({
        PC: 0x08000100,
        SP: 0x20001000,
        LR: 0x08000081,
        xPSR: 0x01000000,
        R0: regWrites.at(-1)?.[1] ?? 0,
      }),
      writeMemory: async (addr: number, data: Uint8Array) => {
        memWrites.push([addr, Array.from(data)]);
        memValue = new Uint8Array(data);
      },
      readMemory: async (_addr: number, len: number) => memValue.slice(0, len),
      readMemoryPage: async (_addr: number, len: number) => new Uint8Array(len).fill(0xaa),
      readHaltedRam: async (spans: Array<{ address: number; length: number }>) =>
        spans.map(span => {
          const data = new Uint8Array(span.length);
          for (const [address, bytes] of memWrites) {
            const offset = address - span.address;
            if (offset >= 0 && offset + bytes.length <= data.length) data.set(bytes, offset);
          }
          return data;
        }),
      engineState: async () => undefined,
    } as unknown as NonNullable<typeof origClient>;

    useFirmwareStore.setState({
      offlineCrashDump: null,
      elf: {
        ...origFw.elf, fileSize: 128,
        header: { ...origFw.elf.header, architecture: 'ARM_CORTEX_M' },
        dwarfVariables: [
          { name: 'unknown', scope: 'local', typeName: 'uint32_t', byteSize: 4 },
          { name: 'regLocal', scope: 'local', typeName: 'uint32_t', byteSize: 4, registerIndex: 0 },
          { name: 'stackLocal', scope: 'local', typeName: 'uint32_t', byteSize: 4, baseRegIndex: 13, baseRegOffset: 4 },
        ],
      },
    });
    useSessionStore.setState({
      selectedChipId: 'stm32f103zet6',
      activeCoreIndex: 0,
      isFlashing: false,
      probexSession: activeSession as unknown as ReturnType<
        NonNullable<typeof origClient>['getSession']
      >,
    });

    telemetryBus.resetSnapshotCache(useFirmwareStore.getState().elf);
    telemetryBus.snapshotCache.capture(0x08000100, [
      { name: 'PC', value: 0x08000100, prevValue: 0x08000100, changed: false, group: 'core' },
      { name: 'R0', value: 0, prevValue: 0, changed: false, group: 'core' },
    ]);
    const snapWithWatch = telemetryBus.snapshotCache.addWatchVariable(
      'g_counter',
      0x20000010,
      'u32',
      0
    );
    const watchId = snapWithWatch.watchVariables[0]!.id;
    useDebugStore.setState({
      status: 'halted',
      selectedFrame: null,
      snapshot: snapWithWatch,
    });

    const stopHost = startMainWindowSyncHost(
      executePopoutRpcCommand,
      undefined,
      undefined,
      inspectRam
    );
    const detach = async (panel: 'inspector' | 'memory-hex' | 'watch-locals') => {
      const detachId = 'pop-' + panel;
      const client = 'cli-' + panel;
      const meta = { owner: windowSyncOwnerId, client, detachId, panel };
      const opening = openPopoutPanelWindow(panel, panel, {}, {
        detachId,
        onReady: () => true,
        onReturn: () => true,
      });
      input({ kind: 'POPOUT_HELLO', ...meta });
      input({ kind: 'POPOUT_READY', ...meta });
      await opening;
      return meta;
    };

    try {
      const inspectorMeta = await detach('inspector');
      const memMeta = await detach('memory-hex');
      const watchMeta = await detach('watch-locals');
      const latest = () => {
        const msg = [...sent].reverse().find(m => m.kind === 'STATE_SNAPSHOT');
        assert.ok(msg?.kind === 'STATE_SNAPSHOT' && msg.editVersion);
        return { ...msg.debug, editVersion: msg.editVersion };
      };
      const waitUntil = async (done: () => boolean) => {
        const end = Date.now() + 2500;
        while (!done()) {
          assert.ok(Date.now() < end, 'waiting for the host to publish the edit result');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      };
      const cycle0 = latest().snapshot.cycle;

      // Cross-panel spoofing must be blocked (memory-hex cannot write registers; inspector cannot write raw bytes)
      input({
        kind: 'POPOUT_RPC', editVersion: latest().editVersion,
        ...memMeta,
        command: { op: 'writeRegister', name: 'R0', value: 0xdeadbeef, cycle: cycle0 },
      });
      input({
        kind: 'POPOUT_RPC', editVersion: latest().editVersion,
        ...inspectorMeta,
        command: { op: 'writeBytes', addr: 0x20000000, bytes: [0x42], cycle: cycle0 },
      });
      assert.deepEqual(regWrites, []);
      assert.deepEqual(memWrites, []);

      // Stale cycle must be discarded
      input({
        kind: 'POPOUT_RPC', editVersion: latest().editVersion,
        ...inspectorMeta,
        command: { op: 'writeRegister', name: 'R0', value: 0x11223344, cycle: cycle0 + 99 },
      });
      assert.deepEqual(regWrites, []);

      // Valid register edit from inspector popout succeeds
      input({
        kind: 'POPOUT_RPC', editVersion: latest().editVersion,
        ...inspectorMeta,
        command: { op: 'writeRegister', name: 'R0', value: 0x12345678, cycle: cycle0 },
      });
      await waitUntil(() => latest().snapshot.cycle > cycle0);
      assert.deepEqual(regWrites, [['R0', 0x12345678]]);

      // Valid byte edit from memory-hex popout succeeds
      const cycle1 = useDebugStore.getState().snapshot.cycle;
      input({
        kind: 'POPOUT_RPC', editVersion: latest().editVersion,
        ...memMeta,
        command: { op: 'writeBytes', addr: 0x20000004, bytes: [0xab], cycle: cycle1 },
      });
      await waitUntil(() => latest().snapshot.cycle > cycle1);
      assert.deepEqual(memWrites, [[0x20000004, [0xab]]]);

      // Valid watch edit from watch-locals popout succeeds
      const cycle2 = useDebugStore.getState().snapshot.cycle;
      input({
        kind: 'POPOUT_RPC', editVersion: latest().editVersion,
        ...watchMeta,
        command: { op: 'editWatchValue', id: watchId, value: 0x01020304, cycle: cycle2 },
      });
      await waitUntil(() => latest().snapshot.cycle > cycle2);
      assert.deepEqual(memWrites.at(-1), [0x20000010, [4, 3, 2, 1]]);

      // RAM_INSPECT_REQUEST succeeds for watch-locals within target SRAM and rejects out-of-RAM MMIO
      input({
        kind: 'RAM_INSPECT_REQUEST',
        ...watchMeta,
        id: 77,
        address: 0x20000000,
        length: 4,
      });
      input({
        kind: 'RAM_INSPECT_REQUEST',
        ...watchMeta,
        id: 78,
        address: 0x40000000,
        length: 4,
      });
      await waitUntil(() => sent.some(m => m.kind === 'VIEW_REPLY' && m.id === 78));
      const okReply = sent.find((m) => m.kind === 'VIEW_REPLY' && m.id === 77);
      const mmioReply = sent.find((m) => m.kind === 'VIEW_REPLY' && m.id === 78);
      assert.ok(okReply?.kind === 'VIEW_REPLY' && okReply.result instanceof Uint8Array);
      assert.ok(mmioReply?.kind === 'VIEW_REPLY' && mmioReply.result === undefined);

      // No native locals in the top frame. Re-resolve from ELF and the owner's current registers.
      const editLocal = (name: string, locationLabel: string, address?: number) => {
        const cycle = latest().snapshot.cycle;
        input({
          kind: 'POPOUT_RPC', ...watchMeta, editVersion: latest().editVersion,
          command: { op: 'editLocalVariable', name, locationLabel, address, text: '77', cycle },
        });
        return cycle;
      };
      editLocal('regLocal', 'R1');
      assert.ok(sent.some(m => m.kind === 'POPOUT_EDIT_ERROR' && m.client === watchMeta.client &&
        m.message.includes('局部变量')));
      editLocal('unknown', 'fp @ 0x20001000', 0x20001000);
      assert.equal(sent.filter(m => m.kind === 'POPOUT_EDIT_ERROR' && m.client === watchMeta.client).length, 2);
      const regStop = editLocal('regLocal', 'R0');
      await waitUntil(() => latest().snapshot.cycle > regStop);
      assert.deepEqual(regWrites.at(-1), ['R0', 77]);
      const ramStop = editLocal('stackLocal', 'SP+4 @ 0x20001004', 0x20001004);
      await waitUntil(() => latest().snapshot.cycle > ramStop);
      assert.deepEqual(memWrites.at(-1), [0x20001004, [77, 0, 0, 0]]);
      assert.equal(latest().snapshot.memoryRegions.find(r => r.baseAddr === 0x20001000)?.data[4], 77);
      const staleWrite = {
        kind: 'POPOUT_RPC' as const, ...memMeta, editVersion: latest().editVersion,
        command: { op: 'writeBytes' as const, addr: 0x20000004, bytes: [9], cycle: latest().snapshot.cycle },
      };
      useSessionStore.setState({ activeCoreIndex: 1 });
      useSessionStore.setState({ activeCoreIndex: 0 });
      input(staleWrite);
      input({ ...staleWrite, editVersion: undefined });
      assert.equal(sent.filter(m => m.kind === 'POPOUT_EDIT_ERROR' && m.client === memMeta.client).length, 2);

      useDebugStore.setState({ status: 'running', liveRunningWatch: true });
      await waitUntil(() => latest().status === 'running');
      const editVersion = latest().editVersion;
      const live = {
        kind: 'POPOUT_RPC' as const, ...watchMeta, editVersion,
        command: { op: 'liveWatchWrite' as const, id: watchId, address: 0x20000010, type: 'u32' as const, value: 77 },
      };
      const writes: number[] = [];
      const next = { ...activeSession, activeTransport: { ...activeSession.activeTransport, generation: 2 } };
      Object.assign(telemetryBus.probexClient!, {
        getSession: () => next,
        writeLiveScalar: async (_addr: number, bytes: Uint8Array) => { writes.push(bytes[0]!); },
        readPhysicalMemory: async () => Uint8Array.of(77, 0, 0, 0),
      });
      useSessionStore.setState({ probexSession: next as typeof origSess.probexSession });
      input(live); // The new snapshot has not been published yet.
      await waitUntil(() => latest().editVersion !== editVersion);
      input(live); // Late edit after the new connection was published.
      assert.deepEqual(writes, []);
      assert.equal(memWrites.length, 3);
      const current = latest().editVersion;
      useDebugStore.setState({ snapshot: { ...useDebugStore.getState().snapshot } });
      input({ ...live, editVersion: current });
      await waitUntil(() => !telemetryBus.liveWritePending);
      assert.deepEqual(writes, [77]);
    } finally {
      stopHost();
    }
  } finally {
    telemetryBus.probexClient = origClient;
    useUiStore.setState(origUi);
    useSessionStore.setState(origSess);
    useFirmwareStore.setState(origFw);
    useDebugStore.setState(origDebug);
    for (const [key, saved] of globals) {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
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
