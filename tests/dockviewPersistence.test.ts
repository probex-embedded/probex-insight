// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import type { PopoutPanelState, SyncMessage } from '../src/services/windowSync';

type Pane = ReturnType<IDockviewPanel['toJSON']>;
type MockPanel = { id: string; group: MockGroup; title?: string; params?: Pane['params']; api: {
  component?: string; setActive(): void;
}; toJSON(): Pane };
type MockGroup = { id: string; panels: MockPanel[]; api: { width: number; height: number } };

test('detached layout journals retain edits and stable tab slots, recovering in their original workspace', async () => {
  const previous = ['window', 'localStorage', 'BroadcastChannel'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const values = new Map<string, string>();
  const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let failParking = false;
  define('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failParking && value.includes('"parkedTabs":[')) throw Error('mock storage full');
      values.set(key, value);
    },
    removeItem: (key: string) => values.delete(key),
  });
  const urls: URL[] = [];
  const replies: SyncMessage[] = [];
  let inbound: (data: SyncMessage) => void = () => undefined;
  class Broadcast {
    onmessage?: (event: { data: SyncMessage }) => void;
    constructor() { inbound = data => this.onmessage?.({ data }); }
    postMessage(message: SyncMessage) { replies.push(message); }
    close() {}
  }
  define('BroadcastChannel', Broadcast);
  define('window', {
    location: { origin: 'http://localhost', pathname: '/' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    open: (url: string) => {
      urls.push(new URL(url));
      return { closed: false, close() { this.closed = true; } };
    },
  });
  const { dockController } = await import('../src/workbench/dockController');
  const { useUiStore } = await import('../src/stores');
  const { startMainWindowSyncHost, windowSyncOwnerId } = await import('../src/services/windowSync');
  const stop = startMainWindowSyncHost();
  const group: MockGroup = { id: 'demo', panels: [], api: { width: 600, height: 400 } };
  const add = (state: Pane, index = group.panels.length) => {
    const panel: MockPanel = {
      id: state.id, title: state.title, params: state.params, group,
      api: { component: state.contentComponent, setActive() {} },
      toJSON: () => structuredClone(state),
    };
    group.panels.splice(index, 0, panel);
    return panel;
  };
  const fakeApi = {
    get panels() { return group.panels; }, groups: [group],
    getPanel: (id: string) => group.panels.find(p => p.id === id),
    getGroup: (id: string) => id === group.id ? group : undefined,
    toJSON: () => ({ grid: {}, panels: Object.fromEntries(group.panels.map(p => [p.id, p.toJSON()])) }),
    fromJSON: (layout: { panels: Record<string, Pane> }) => {
      group.panels = [];
      for (const p of Object.values(layout.panels)) add(p);
    },
    addPanelFromJSON: (state: Pane, { position }: { position?: { index?: number } }) => add(state, position?.index),
    removePanel: (panel: MockPanel) => { group.panels = group.panels.filter(p => p !== panel); },
  };
  Object.assign(group, { element: { getBoundingClientRect: () => ({ left: 0, right: 600, top: 0, bottom: 400 }) } });
  const pane = (id: string, contentComponent = id): Pane => ({ id, contentComponent, title: id });
  const ids = () => group.panels.map(p => p.id);
  const layout = (scope: string, ...panes: Pane[]) => values.set('probex.dock.v1.debug.' + scope,
    JSON.stringify({ grid: {}, panels: Object.fromEntries(panes.map(p => [p.id, p])) }));
  layout('A', pane('watch-locals'), pane('memory-hex'), pane('rtt-terminal'), pane('inspector'));
  layout('B', pane('code-disasm'));
  const detach = (id: string) => {
    const panel = fakeApi.getPanel(id)!;
    const pending = dockController.detachPanel(panel as unknown as IDockviewPanel);
    const url = urls.at(-1)!;
    const detachId = url.searchParams.get('detachId')!;
    const common = { owner: windowSyncOwnerId, client: 'popup-' + detachId, panel: panel.api.component, detachId };
    inbound({ kind: 'POPOUT_HELLO', ...common });
    assert.ok(fakeApi.getPanel(id), 'do not remove until child acknowledges its first snapshot');
    inbound({ kind: 'POPOUT_READY', ...common });
    return { common, pending };
  };
  const back = (popup: ReturnType<typeof detach>, state?: PopoutPanelState) => {
    inbound({ kind: 'POPOUT_RETURN', ...popup.common, state });
    assert.ok(replies.some(r => r.kind === 'POPOUT_RETURN_ACK' && r.client === popup.common.client && r.accepted));
  };
  try {
    dockController.bindWorkspace('A', false);
    dockController.attachApi(fakeApi as unknown as DockviewApi);

    const watch = detach('watch-locals');
    await watch.pending;
    const memory = detach('memory-hex');
    await memory.pending;
    assert.deepEqual(ids(), ['rtt-terminal', 'inspector']);
    back(watch);
    back(memory);
    assert.deepEqual(ids(), ['watch-locals', 'memory-hex', 'rtt-terminal', 'inspector']);

    const watchAgain = detach('watch-locals');
    await watchAgain.pending;
    add({
      ...pane('memory-hex-2', 'memory-hex'),
      params: { initialBaseAddr: 0x20001000, followGlobalFocus: false },
    });
    const extra = detach('memory-hex-2');
    await extra.pending;
    const inspector = detach('inspector');
    await inspector.pending;
    dockController.bindWorkspace('B', false);
    useUiStore.setState({ inspectorTab: 'registers' });
    inbound({ kind: 'POPOUT_STATE', ...inspector.common, state: { panel: 'inspector', tab: 'peripherals' } });
    back(inspector);
    assert.equal(useUiStore.getState().inspectorTab, 'registers', 'returning must not change an unrelated workspace');
    back(extra, { panel: 'memory-hex', address: 0x20001234 });
    back(watchAgain);
    assert.deepEqual(ids(), ['code-disasm']);
    dockController.bindWorkspace('A', false);
    assert.deepEqual(ids(), ['watch-locals', 'memory-hex', 'rtt-terminal', 'inspector', 'memory-hex-2']);
    assert.deepEqual(fakeApi.getPanel('memory-hex-2')?.params, { initialBaseAddr: 0x20001234, followGlobalFocus: false });
    assert.equal(fakeApi.getPanel('memory-hex-2')?.title, 'Mem 0x20001234');
    assert.equal(useUiStore.getState().inspectorTab, 'peripherals');

    const waiting = detach('watch-locals');
    await waiting.pending;
    add(pane('memory-hex-3', 'memory-hex'));
    failParking = true;
    dockController.bindWorkspace('B', false);
    inbound({ kind: 'POPOUT_RETURN', ...waiting.common });
    const failedReturn = replies.at(-1);
    assert.ok(failedReturn?.kind === 'POPOUT_RETURN_ACK' && !failedReturn.accepted);
    dockController.bindWorkspace('A', false);
    assert.deepEqual(ids(), ['memory-hex', 'rtt-terminal', 'inspector', 'memory-hex-2', 'memory-hex-3']);
    failParking = false;
    back(waiting);
    assert.deepEqual(ids(), ['watch-locals', 'memory-hex', 'rtt-terminal', 'inspector', 'memory-hex-2', 'memory-hex-3']);

    failParking = true;
    await assert.rejects(detach('watch-locals').pending);
    assert.deepEqual(ids(), ['watch-locals', 'memory-hex', 'rtt-terminal', 'inspector', 'memory-hex-2', 'memory-hex-3']);
  } finally {
    dockController.detachApi();
    stop();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
