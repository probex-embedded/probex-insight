// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PopoutRpcCommand, SyncMessage } from '../src/services/windowSync';
import type { ProbeXSessionClient } from '../src/engine/probexClient';

test('detached Scope and RTT share the owning workbench state and fence other panes', async () => {
  const globals = ['window', 'BroadcastChannel', 'localStorage'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const put = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const sent: SyncMessage[] = [];
  let input = (_data: SyncMessage) => {};
  class Broadcast {
    onmessage?: (event: { data: SyncMessage }) => void;
    constructor() { input = data => this.onmessage?.({ data }); }
    postMessage(msg: SyncMessage) { sent.push(msg); }
    close() {}
  }
  put('BroadcastChannel', Broadcast);
  put('localStorage', { getItem: () => null, setItem: () => {} });
  put('window', {
    location: { search: '', origin: 'http://localhost', pathname: '/' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    open: () => ({ closed: false, close() { this.closed = true; } }),
  });
  const { startMainWindowSyncHost, windowSyncOwnerId, openPopoutPanelWindow } =
    await import('../src/services/windowSync');
  const { addScopeChannel } = await import('../src/controllers/debugExecutionController');
  const { executePopoutRpcCommand } = await import('../src/controllers/popoutController');
  const { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } = await import('../src/stores');
  const { telemetryBus } = await import('../src/services/telemetryBus');
  const originalClient = telemetryBus.probexClient;
  const originalDebug = useDebugStore.getState();
  const originalFirmware = useFirmwareStore.getState();
  const originalSession = useSessionStore.getState();
  const originalUi = useUiStore.getState();
  const conn = { activeTransport: { arch: 'ARM_CORTEX_M' }, streaming: false };
  const writes: Array<[number, string, number, boolean]> = [];
  telemetryBus.probexClient = {
    getSession: () => conn,
    isConnected: () => true,
    getActiveStreamTag: () => null,
    writeRttDown: async (addr: number, cmd: string, ch: number, raw: boolean) => { writes.push([addr, cmd, ch, raw]); },
  } as unknown as ProbeXSessionClient;
  useFirmwareStore.setState({ elf: {
    ...originalFirmware.elf,
    header: { ...originalFirmware.elf.header, architecture: 'ARM_CORTEX_M' },
  } });
  useSessionStore.setState({
    probexSession: conn as ReturnType<ProbeXSessionClient['getSession']>,
    selectedChipId: 'stm32f103zet6', rttAutoPoll: false, rttCtrlAddr: 0x200000f0,
  });
  useUiStore.setState({ terminalChannel: 0, terminalPeriod: 100 });
  const end = startMainWindowSyncHost(executePopoutRpcCommand, undefined, addScopeChannel);
  const detach = (panel: 'live-scope' | 'rtt-terminal') => {
    const detachId = 'detach-' + panel;
    const client = 'child-' + panel;
    const owner = windowSyncOwnerId;
    const meta = { owner, client, detachId, panel };
    const parked = openPopoutPanelWindow(panel, panel, {}, {
      detachId, onReady: () => true, onReturn: () => true,
    });
    input({ kind: 'POPOUT_HELLO', ...meta });
    return { meta, parked };
  };
  const rpc = (sender: ReturnType<typeof detach>, command: PopoutRpcCommand) =>
    input({ kind: 'POPOUT_RPC', ...sender.meta, command });
  const scopeFull = detach('live-scope');
  const rttFull = detach('rtt-terminal');
  try {
    rpc(rttFull, { op: 'setRttPolling', enabled: true, channel: 1, period: 50 });
    assert.equal(useSessionStore.getState().rttAutoPoll, false, 'not ready cannot change polling');
    for (const sender of [scopeFull, rttFull]) {
      input({ kind: 'POPOUT_READY', ...sender.meta });
      await sender.parked;
    }

    const historyUpdates = () => sent.filter(m => m.kind === 'STATE_SNAPSHOT' && m.scopeHistory);
    assert.equal(historyUpdates().length, 0);
    input({ kind: 'SCOPE_HISTORY', ...rttFull.meta, enabled: true });
    assert.equal(historyUpdates().length, 0);
    input({ kind: 'SCOPE_HISTORY', ...scopeFull.meta, enabled: true });
    assert.equal(historyUpdates().length, 1);
    input({ kind: 'SCOPE_HISTORY', ...scopeFull.meta, enabled: false });
    rpc(scopeFull, { op: 'setRttPolling', enabled: true, channel: 1 });
    rpc(scopeFull, { op: 'sendTerminal', cmd: 'wrong panel', channel: 0 });
    assert.equal(useSessionStore.getState().rttAutoPoll, false);
    assert.deepEqual(writes, []);
    rpc(rttFull, { op: 'setRttPolling', enabled: true, channel: 1, period: 50 });
    assert.equal(useSessionStore.getState().rttAutoPoll, true);
    assert.equal(useUiStore.getState().terminalChannel, 1);
    assert.equal(useUiStore.getState().terminalPeriod, 50);
    // An in-flight UI command must use its own explicitly displayed channel,
    // even if the authoritative polling route has already switched.
    rpc(rttFull, { op: 'sendTerminal', cmd: 'qx42', channel: 0 });
    rpc(rttFull, { op: 'sendTerminal', cmd: '\x03', channel: 1, raw: true });
    assert.deepEqual(writes, [[0x200000f0, 'qx42', 0, false], [0x200000f0, '\x03', 1, true]]);
    rpc(rttFull, { op: 'setRttPolling', enabled: false, period: -1 });
    assert.equal(useSessionStore.getState().rttAutoPoll, false);
    assert.equal(useUiStore.getState().terminalPeriod, 50);
    input({ kind: 'POPOUT_ALIVE', ...rttFull.meta });
    input({ kind: 'POPOUT_HELLO', ...rttFull.meta });
    const sync = [...sent].reverse().find(msg => msg.kind === 'STATE_SNAPSHOT');
    assert.ok(sync?.kind === 'STATE_SNAPSHOT');
    assert.deepEqual([sync.rttAutoPoll, sync.terminalChannel, sync.terminalPeriod], [false, 1, 50]);

    await Promise.resolve(); // Flush the command echo before clearing.
    const logs = [{ id: 1, timestampMs: 0, channel: 'RTT1', level: 'INFO', message: 'old' }] as const;
    const packets = [{ id: 2, timestampMs: 1, port: 0, kind: 'itm', text: 'trace' }] as const;
    useDebugStore.setState({ rttLogs: [...logs], swoPackets: [...packets] });
    const snapshot = () => {
      const start = sent.length;
      input({ kind: 'POPOUT_HELLO', ...rttFull.meta });
      const update = sent.slice(start).find(msg => msg.kind === 'STATE_SNAPSHOT');
      assert.ok(update?.kind === 'STATE_SNAPSHOT');
      return update;
    };
    rpc(scopeFull, { op: 'clearTerminalLogs', source: 'RTT' });
    assert.deepEqual(useDebugStore.getState().rttLogs, logs);
    rpc(rttFull, { op: 'clearTerminalLogs', source: 'RTT' });
    const cleared = snapshot().debug;
    assert.deepEqual(cleared.rttLogs, []);
    assert.deepEqual(cleared.swoPackets, packets);
    rpc(scopeFull, { op: 'selectScopePeriod', periodUs: 250 });
    assert.equal(snapshot().samplePeriod, 250);
    rpc(rttFull, { op: 'selectScopePeriod', periodUs: 500 });
    rpc(scopeFull, { op: 'selectScopePeriod', periodUs: -1 });
    assert.equal(useUiStore.getState().samplePeriod, 250);
    useDebugStore.getState().setRttLogs([...logs]);
    rpc(rttFull, { op: 'clearTerminalLogs', source: 'SWO' });
    const next = snapshot().debug;
    assert.deepEqual(next.rttLogs, logs);
    assert.deepEqual(next.swoPackets, []);

    const add = (sender: ReturnType<typeof detach>, id: number, value: string) =>
      input({ kind: 'SCOPE_ADD_REQUEST', ...sender.meta, id, input: value, valueType: 'u32' });
    add(rttFull, 1, '0x20000008');
    assert.ok(!sent.some(msg => msg.kind === 'VIEW_REPLY' && msg.id === 1));
    add(scopeFull, 2, '0x20000001');
    const reject = sent.find(msg => msg.kind === 'VIEW_REPLY' && msg.id === 2);
    assert.ok(reject?.kind === 'VIEW_REPLY' && reject.error?.includes('对齐'));
    add(scopeFull, 3, '0x20000004');
    const accept = sent.find(msg => msg.kind === 'VIEW_REPLY' && msg.id === 3);
    assert.ok(accept?.kind === 'VIEW_REPLY' && accept.result === '');
    assert.equal(useDebugStore.getState().snapshot.watchVariables.at(-1)?.address, 0x20000004);
    const id = useDebugStore.getState().snapshot.watchVariables.at(-1)!.id;
    const display = { alias: 'Current', unit: 'A', yMin: -5, yMax: 5, name: 'wrong', address: 0 };
    rpc(rttFull, { op: 'setChannelDisplay', id, display });
    assert.equal(useDebugStore.getState().snapshot.watchVariables.at(-1)!.alias, undefined);
    rpc(scopeFull, { op: 'setChannelDisplay', id, display });
    const updated = snapshot().debug.snapshot.watchVariables.at(-1)!;
    assert.deepEqual([updated.name, updated.address, updated.alias, updated.unit, updated.yMin, updated.yMax],
      ['0x20000004', 0x20000004, 'Current', 'A', -5, 5]);

    await Promise.resolve();
    for (const sender of [scopeFull, rttFull]) input({ kind: 'POPOUT_RETURN', ...sender.meta });
    rpc(rttFull, { op: 'setRttPolling', enabled: true });
    rpc(rttFull, { op: 'clearTerminalLogs', source: 'RTT' });
    assert.deepEqual(useDebugStore.getState().rttLogs, logs);
    assert.equal(useSessionStore.getState().rttAutoPoll, false, 'returned child cannot mutate state');
  } finally {
    end();
    telemetryBus.probexClient = originalClient;
    telemetryBus.snapshotCache.removeWatchVariable('watch-536870916:0x20000004');
    useUiStore.setState(originalUi);
    useSessionStore.setState(originalSession);
    useFirmwareStore.setState(originalFirmware);
    useDebugStore.setState(originalDebug);
    for (const [key, saved] of globals) {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
