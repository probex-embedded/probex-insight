// SPDX-License-Identifier: BSD-3-Clause
import { PanelId } from '../workbench/panelRegistry';
import { applyThemeToDocument, ThemeId } from '../theme/themes';
import type { UiDensity, WatchValueType, StackFrame, ScopeChannelDisplay } from '../types/debugger';
import { ProbeXQuickAction } from '../components/ProbeBridgeView';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from './telemetryBus';
import { Locale, useI18nStore } from '../i18n';
import type { HistoryUpdate } from '../engine/scopeHistory';
import type { TraceArchive } from '../engine/traceArchive';
import { flashAtStop, memoryPageRead } from '../engine/memoryView';

export const SYNC_CHANNEL_NAME = 'probex-insight-window-sync-v4';
// getRandomValues is available on ordinary HTTP where randomUUID isn't.
export function newWindowToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}
export const windowSyncOwnerId = newWindowToken();

type DebugState = ReturnType<typeof useDebugStore.getState>;
type DebugData = {
  [K in keyof DebugState as DebugState[K] extends Function ? never : K]: DebugState[K];
};

export type PopoutRpcCommand =
  | { op: 'selectFrame'; cycle: number; frame: Pick<StackFrame, 'level' | 'sp' | 'address'> }
  | { op: 'toggleLiveRunningWatch' }
  | { op: 'toggleHaltOnly'; id: string }
  | { op: 'addWatchSymbol'; index: number; name: string; address: number }
  | { op: 'addEvaluatedWatch'; name: string; addr: number; type: WatchValueType; initial?: number }
  | { op: 'changeWatchType'; id: string; type: WatchValueType; layout?: string }
  | { op: 'removeWatch'; id: string }
  | { op: 'editWatchValue'; id: string; value: number; cycle?: number }
  | { op: 'editWatchField'; id: string; offset: number; address: number; text: string; cycle?: number }
  | { op: 'editLocalVariable'; name: string; locationLabel: string; address?: number; text: string; cycle?: number }
  | { op: 'liveWatchWrite'; id: string; address: number; type: WatchValueType; value: number }
  | { op: 'writeRegister'; name: string; value: number; cycle?: number }
  | { op: 'writeBytes'; addr: number; bytes: number[]; cycle?: number }
  | { op: 'requestHardwareMemoryPage'; baseAddr: number }
  | { op: 'clearTerminalLogs'; source: 'RTT' | 'SWO' }
  | { op: 'sendTerminal'; cmd: string; channel: 0 | 1; raw?: boolean }
  | { op: 'setRttPolling'; enabled?: boolean; channel?: 0 | 1; period?: number }
  | { op: 'jumpToAddress'; addr: number; isData: boolean }
  | { op: 'runProbeQuickAction'; action: ProbeXQuickAction }
  | { op: 'toggleWatchPlot'; id: string }
  | { op: 'setChannelDisplay'; id: string; display: ScopeChannelDisplay }
  | { op: 'followPc'; follow: boolean }
  | { op: 'selectCore'; hart: number }
  | { op: 'resetProfiling' }
  | { op: 'openWatchWaveform'; id: string }
  | { op: 'openSignalDockPanel'; id: string }
  | { op: 'togglePeriodicStream'; enable: boolean; periodUs: number; trace?: boolean }
  | { op: 'selectScopePeriod'; periodUs: number }
  | { op: 'clearTrace' }
  | { op: 'exportScopeRecording'; generation?: number }
  | { op: 'clearSamples' }
  | { op: 'clearFault' }
  | { op: 'editPeripheralRegister'; periphName: string; regName: string; newVal: number; cycle?: number }
  | { op: 'refreshPeripheralFromHardware'; periphName: string; regName?: string }
  | { op: 'addWatchpoint'; addr: number; size: number; access: 'write' | 'read' | 'rw' };

type TraceSummary = Pick<TraceArchive, 'duration' | 'lanes' | 'channel' | 'total' | 'cached' | 'capacity' | 'path' | 'error' | 'lost' | 'gaps'>;
export type TraceArchiveView = TraceSummary & Pick<TraceArchive, 'range' | 'exportCsv'>;
type TraceResult = Awaited<ReturnType<TraceArchive['range']>> | string;
type ViewResult = TraceResult | Uint8Array;
type ViewRequest = { kind: 'TRACE_REQUEST'; archive: number; span?: [number, number] } |
  { kind: 'MEMORY_REQUEST'; address: number; length: number } |
  { kind: 'RAM_INSPECT_REQUEST'; address: number; length: number; local?: boolean } |
  { kind: 'SCOPE_ADD_REQUEST'; input: string; valueType: WatchValueType };

export interface WindowSyncSnapshot {
  kind: 'STATE_SNAPSHOT';
  owner: string;
  editVersion: number;
  themeId: ThemeId;
  density: UiDensity;
  locale: Locale;
  workspaceKey: string;
  elf?: ReturnType<typeof useFirmwareStore.getState>['elf'];
  activePresetId: string;
  riscvSubset: ReturnType<typeof useFirmwareStore.getState>['riscvSubset'];
  customSvd: ReturnType<typeof useFirmwareStore.getState>['customSvd'];
  probexSession: ReturnType<typeof useSessionStore.getState>['probexSession'];
  sampleHealth: ReturnType<typeof useSessionStore.getState>['sampleHealth'];
  samplePeriod: number;
  gdbServerStatus: ReturnType<typeof useSessionStore.getState>['gdbServerStatus'];
  debug: DebugData;
  scopeHistory?: HistoryUpdate;
  scopeGeneration?: number;
  profiles?: typeof telemetryBus.pcSampleCounts;
  coverage?: typeof telemetryBus.coverageMap;
  diskNotice: string | null;
  selectedChipId: string;
  activeCoreIndex: number;
  isFlashing: boolean;
  xpiFlashOverrides: ReturnType<typeof useSessionStore.getState>['xpiFlashOverrides'];
  rttAutoPoll: boolean;
  terminalChannel: number;
  terminalPeriod: number;
  offlineCrashDump?: ReturnType<typeof useFirmwareStore.getState>['offlineCrashDump'];
  trace?: (TraceSummary & { id: number }) | null;
  traceActive?: boolean;
}

const targetEdits = new Set<PopoutRpcCommand['op']>([
  'writeRegister', 'writeBytes', 'editPeripheralRegister', 'editWatchValue',
  'editWatchField', 'editLocalVariable', 'liveWatchWrite',
]);

export type PopoutPanelState = { panel: 'memory-hex'; address: number } |
  { panel: 'inspector'; tab: 'registers' | 'peripherals' };

export type SyncMessage =
  | { kind: 'POPOUT_HELLO' | 'POPOUT_BYE' | 'POPOUT_ALIVE' | 'POPOUT_READY' | 'POPOUT_RETURN' | 'POPOUT_STATE'; owner: string; client: string; panel?: string; detachId?: string; state?: PopoutPanelState }
  | { kind: 'SCOPE_HISTORY'; owner: string; client: string; enabled: boolean }
  | { kind: 'POPOUT_RPC'; owner: string; client: string; editVersion?: number; command: PopoutRpcCommand }
  | { kind: 'POPOUT_EDIT_ERROR'; owner: string; client: string; message: string }
  | { kind: 'POPOUT_ACK' | 'POPOUT_RETURN_ACK' | 'POPOUT_REVOKED'; owner: string; client: string; accepted?: boolean }
  | { kind: 'HOST_CLOSED'; owner: string }
  | (ViewRequest & { owner: string; client: string; id: number })
  | { kind: 'VIEW_REPLY'; owner: string; client: string; id: number; result?: ViewResult; error?: string }
  | WindowSyncSnapshot;

let popoutCounter = 1;
let popoutClient: {
  ch: BroadcastChannel; owner: string; client: string; detachId?: string;
  history?: boolean;
  scopeGeneration?: number;
  connected: boolean; paused: boolean; returning?: (ok: boolean) => void;
  returned?: boolean;
  state?: PopoutPanelState;
  request?: (args: ViewRequest) => Promise<ViewResult>;
} | null = null;
// Long rolling windows and armed single shots need samples between snapshots.
export function subscribeScopeHistory() {
  const view = popoutClient;
  if (!view) return;
  const send = (enabled: boolean) => {
    if (view !== popoutClient) return;
    view.history = enabled;
    view.ch.postMessage({ kind: 'SCOPE_HISTORY', owner: view.owner, client: view.client, enabled } satisfies SyncMessage);
    if (!enabled) telemetryBus.waveformRing.history.clear();
  };
  send(true);
  return () => send(false);
}

let popoutTrace: (TraceArchiveView & { id: number }) | null = null;
let popoutTraceActive = false;
export const getPopoutTraceArchive = () => popoutTrace;
export const isPopoutTraceRunning = () => popoutTraceActive;
export async function readPopoutMemory(address: number, length: number) {
  const result = await popoutClient?.request?.({ kind: 'MEMORY_REQUEST', address, length });
  return result instanceof Uint8Array && result.length === length ? result : undefined;
}
export async function inspectPopoutRam(address: number, length: number, local = false) {
  const result = await popoutClient?.request?.({ kind: 'RAM_INSPECT_REQUEST', address, length, local });
  return result instanceof Uint8Array && result.length === length ? result : undefined;
}
export async function addPopoutScopeChannel(input: string, valueType: WatchValueType): Promise<void> {
  const request = popoutClient?.request;
  if (!request) throw Error('主窗口未连接，或已切换 ELF 工作区');
  await request({ kind: 'SCOPE_ADD_REQUEST', input, valueType });
}

type DetachOptions = {
  detachId: string; onReady: () => boolean | void;
  state?: PopoutPanelState;
  onState?: (state: PopoutPanelState) => boolean | void;
  onReturn: (state?: PopoutPanelState) => boolean | void;
};
type DetachedWindow = DetachOptions & {
  complete: (accepted: boolean) => void; timer: number; ready: boolean; client?: string; panel: PanelId;
  opened: boolean; childReady: boolean; expired: boolean; workspaceKey: string;
  browser?: Window; nativeLabel?: string;
};
const detachedWindows = new Map<string, DetachedWindow>();
const detachListeners = new Set<() => void>();
let recoverWindows: (() => Promise<void>) | undefined;
export const detachedPanelCount = () => [...detachedWindows.values()].filter(w => w.ready).length;
export const onDetachedPanelsChanged = (callback: () => void) => {
  detachListeners.add(callback);
  return () => { detachListeners.delete(callback); };
};
export const recoverDetachedPanels = async () => { await recoverWindows?.(); };
const notifyDetaches = () => { for (const fn of detachListeners) fn(); };
const currentWorkspace = () => useFirmwareStore.getState().elf.workspaceKey ?? '';

function validPanelState(state: unknown, panel: string | null): PopoutPanelState | undefined {
  if (!state || typeof state !== 'object') return;
  const value = state as Record<string, unknown>;
  if (panel === 'memory-hex' && value.panel === panel && typeof value.address === 'number' &&
      Number.isInteger(value.address) && value.address >= 0 && value.address <= 0xffff_ffff)
    return { panel, address: value.address };
  if (panel === 'inspector' && value.panel === panel && (value.tab === 'registers' || value.tab === 'peripherals'))
    return { panel, tab: value.tab };
}

export function updatePopoutPanelState(state: PopoutPanelState): void {
  const view = popoutClient;
  if (!view?.detachId || view.returned) return;
  view.state = state;
  try {
    view.ch.postMessage({
      kind: 'POPOUT_STATE', owner: view.owner, client: view.client, detachId: view.detachId, state,
    } satisfies SyncMessage);
  } catch {
    // Keep the local value for a later Return if the channel is temporarily unavailable.
  }
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: number;
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(Error('Desktop window command timed out')), ms);
  })]).finally(() => window.clearTimeout(timer));
}

function tryPark(record: DetachedWindow): void {
  if (record.expired || record.ready || !record.opened || !record.childReady) return;
  try { record.ready = record.onReady() !== false; }
  catch { record.ready = false; }
  window.clearTimeout(record.timer);
  record.complete(record.ready);
  if (record.ready) notifyDetaches();
}

export function isPopoutWindow(): boolean {
  return typeof window !== 'undefined' && !!window.location?.search &&
    new URLSearchParams(window.location.search).has('popout');
}

function windowInvoker() {
  return (window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
  }).__TAURI_INTERNALS__?.invoke;
}

async function closePopout(): Promise<void> {
  const invoke = windowInvoker();
  if (invoke) await within(invoke('probex_close_panel_window'), 3000);
  else window.close();
}

export async function returnPopoutPanel(): Promise<boolean> {
  const view = popoutClient;
  if (view?.returned) {
    await closePopout().catch(() => { throw Error('面板已归位，独立窗口未关闭，请重试或手动关闭。'); });
    return true;
  }
  if (!view?.detachId || !view.connected || view.returning) return false;
  const accepted = await new Promise<boolean>(resolve => {
    const timer = window.setTimeout(() => {
      view.returning = undefined;
      resolve(false);
    }, 4000);
    view.returning = ok => {
      window.clearTimeout(timer);
      view.returning = undefined;
      resolve(ok);
    };
    view.ch.postMessage({
      kind: 'POPOUT_RETURN', owner: view.owner, client: view.client, detachId: view.detachId, state: view.state,
    } satisfies SyncMessage);
  });
  if (accepted) await closePopout().catch(() => { throw Error('面板已归位，独立窗口未关闭，请重试或手动关闭。'); });
  return accepted;
}

/**
 * Dispatches an interactive command from a detached multi-monitor pop-out window
 * back to the main window that owns the live ProbeX USB session.
 */
export function dispatchPopoutRpc(
  command: PopoutRpcCommand,
  editVersion = useDebugStore.getState().popoutEditVersion
): boolean {
  if (!isPopoutWindow()) return false;
  const view = popoutClient;
  if (!view?.connected || view.paused || view.returned) return true; // Never fall back to a local target in a popup.
  try {
    if (command.op === 'exportScopeRecording') command = { ...command, generation: view.scopeGeneration };
    view.ch.postMessage({ kind: 'POPOUT_RPC', owner: view.owner, client: view.client, command,
      ...(targetEdits.has(command.op) ? { editVersion } : {}),
    } satisfies SyncMessage);
    return true;
  } catch {
    return true;
  }
}

/**
 * Opens a detached native OS window (Tauri v2 WebviewWindow) or browser popup for any registered panel.
 */
export async function openPopoutPanelWindow(
  panelId: PanelId,
  title: string,
  params?: Record<string, unknown>,
  options?: DetachOptions,
): Promise<void> {
  const query = new URLSearchParams({
    popout: panelId,
    title,
    owner: popoutClient?.owner ?? windowSyncOwnerId,
  });
  if (params && Object.keys(params).length > 0) {
    query.set('params', JSON.stringify(params));
  }
  let record: DetachedWindow | undefined;
  let ready: Promise<boolean> | undefined;
  if (options) {
    if (detachedWindows.has(options.detachId)) throw Error('Panel detach already in progress');
    query.set('detachId', options.detachId);
    const workspaceKey = currentWorkspace();
    query.set('workspace', workspaceKey);
    const state = validPanelState(options.state, panelId);
    if (state) query.set('state', JSON.stringify(state));
    ready = new Promise(resolve => {
      const timer = window.setTimeout(() => {
        if (record) record.expired = true;
        resolve(false);
      }, 8000);
      record = { ...options, state, timer, complete: resolve, ready: false, opened: false, childReady: false, expired: false, panel: panelId, workspaceKey };
      detachedWindows.set(options.detachId, record);
    });
  }
  try {
    const urlPath = `index.html?${query.toString()}`;
    const label = `popout-${panelId}-${Date.now().toString(36)}-${popoutCounter++}`;
    const invoke = windowInvoker();
    const ensureReady = () => ready?.then(ok => {
      if (!ok) throw Error('独立窗口未完成连接，原面板仍在主窗口。');
    });
    if (invoke) {
      if (record) record.nativeLabel = label;
      const opened = invoke('probex_open_panel_window', {
        label, title, urlPath, width: 960, height: 640, recoverable: !!record,
      }).then(() => {
        if (record) {
          record.opened = true;
          tryPark(record);
        }
      });
      await Promise.all([
        opened,
        ensureReady(),
      ]);
    } else {
      const url = `${window.location.origin}${window.location.pathname}?${query.toString()}`;
      const browser = window.open(url, label, 'width=960,height=640,menubar=no,toolbar=no,location=no,status=no');
      if (!browser) throw Error('无法打开独立窗口，请允许此站点的弹出窗口。');
      if (record) {
        record.browser = browser;
        record.opened = true;
        tryPark(record);
      }
      await ensureReady();
    }
  } catch (error) {
    if (record) {
      window.clearTimeout(record.timer);
      record.expired = true;
      record.browser?.close();
      detachedWindows.delete(record.detachId);
      const label = record.nativeLabel;
      const invoke = windowInvoker();
      if (label && invoke) void within(invoke('probex_recover_panel_window', { label }), 3000).catch(() => undefined);
    }
    useUiStore.getState().setErrorBanner(error instanceof Error ? error.message : String(error));
    if (options) throw error;
  }
}

let nextEditVersion = 0;

function buildSnapshotPayload(editVersion: number): WindowSyncSnapshot {
  const ui = useUiStore.getState();
  const fw = useFirmwareStore.getState();
  const sess = useSessionStore.getState();
  const dbg = useDebugStore.getState();
  const locale = useI18nStore.getState().locale;

  return {
    kind: 'STATE_SNAPSHOT',
    owner: windowSyncOwnerId,
    editVersion,
    themeId: ui.themeId,
    density: ui.density,
    locale,
    workspaceKey: currentWorkspace(),
    elf: fw.elf,
    activePresetId: fw.activePresetId,
    riscvSubset: fw.riscvSubset,
    customSvd: fw.customSvd,
    probexSession: sess.probexSession,
    sampleHealth: sess.sampleHealth,
    samplePeriod: ui.samplePeriod,
    scopeGeneration: telemetryBus.waveformRing.history.generation,
    gdbServerStatus: sess.gdbServerStatus,
    diskNotice: ui.diskNotice,
    selectedChipId: sess.selectedChipId,
    activeCoreIndex: sess.activeCoreIndex,
    isFlashing: sess.isFlashing,
    xpiFlashOverrides: sess.xpiFlashOverrides,
    rttAutoPoll: sess.rttAutoPoll,
    terminalChannel: ui.terminalChannel,
    terminalPeriod: ui.terminalPeriod,
    offlineCrashDump: fw.offlineCrashDump,
    // One clone preserves shared references between selectedFrame and the stack.
    debug: Object.fromEntries(Object.entries(dbg).filter(([, v]) => typeof v !== 'function')) as DebugData,
  };
}

/**
 * Starts the main-window BroadcastChannel publisher & bidirectional RPC host.
 */
export function startMainWindowSyncHost(
  onRemoteRpc?: (cmd: PopoutRpcCommand, reject: (message: string) => void) => void,
  readPage?: (address: number, length: number) => Promise<Uint8Array | undefined>,
  addScopeChannel?: (input: string, type: WatchValueType) => string | null,
  inspectTargetRam?: (address: number, length: number, local?: boolean) => Promise<Uint8Array | undefined>,
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
  let timer: number | null = null;
  // pagehide normally unsubscribes immediately. Expire crashed WebViews too.
  const subscribers = new Map<string, { seen: number; panel?: string; detachId?: string; history?: boolean }>();
  // Keep edits valid through live sample refreshes. Re-evaluate on receipt too:
  // a reconnect can precede delivery of the next throttled snapshot.
  let editContext: unknown[] = [];
  let editVersion = 0;
  const currentEditVersion = () => {
    const session = useSessionStore.getState();
    const debug = useDebugStore.getState();
    const firmware = useFirmwareStore.getState();
    const client = telemetryBus.probexClient;
    const link = session.probexSession;
    const next = [
      client, client?.getActiveCoreIndex?.(), client?.getSession?.()?.activeTransport,
      link?.activeTransport, link?.activeTransport?.generation, link?.targetLost,
      link?.reconnectRequired, link?.streaming, session.selectedChipId, session.activeCoreIndex,
      session.isFlashing, session.gdbServerStatus.running, firmware.elf, firmware.offlineCrashDump,
      telemetryBus.controlEpoch, debug.status, debug.selectedFrame, debug.liveRunningWatch,
      debug.status === 'running' ? undefined : debug.snapshot.cycle,
    ];
    if (next.some((value, i) => value !== editContext[i])) {
      editContext = next;
      editVersion = ++nextEditVersion;
    }
    return editVersion;
  };
  const activeSubscriber = (client: string) => {
    const sub = subscribers.get(client);
    if (!sub || !sub.detachId) return sub;
    const record = detachedWindows.get(sub.detachId);
    return record?.ready && record.workspaceKey === currentWorkspace() ? sub : undefined;
  };
  const returned = new Map<string, { client: string; expires: number }>();
  const forget = (id: string) => {
    subscribers.delete(id);
    if (!subscribers.size) {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      editContext = [];
      publishedElf = undefined;
      publishedDump = undefined;
    }
  };
  const restore = (record: DetachedWindow): boolean => {
    if (!record.ready) return false;
    try {
      if (record.onReturn(record.state) === false) return false;
      detachedWindows.delete(record.detachId);
      if (record.client) {
        returned.set(record.detachId, { client: record.client, expires: Date.now() + 120000 });
        forget(record.client);
      }
      notifyDetaches();
      return true;
    } catch {
      return false;
    }
  };
  const recover = async () => {
    const windows = [...detachedWindows.values()].filter(record => record.ready);
    const closes: Promise<unknown>[] = [];
    let notRestored = 0;
    for (const record of windows) {
      if (!restore(record)) {
        notRestored++;
        continue;
      }
      if (record.client) ch.postMessage({ kind: 'POPOUT_REVOKED', owner: windowSyncOwnerId, client: record.client } satisfies SyncMessage);
      if (record.browser) record.browser.close();
      const invoke = windowInvoker();
      if (record.nativeLabel && invoke) {
        closes.push(within(invoke('probex_recover_panel_window', { label: record.nativeLabel }), 3000));
      }
    }
    const closed = await Promise.allSettled(closes);
    if (notRestored) useUiStore.getState().setErrorBanner('部分面板布局保存失败，仍可重试归位。');
    else if (closed.some(result => result.status === 'rejected'))
      useUiStore.getState().setErrorBanner('面板已恢复；部分窗口未确认关闭，可手动关掉。');
  };
  recoverWindows = recover;
  // Native crashes may not send pagehide; also watch the real browser handle.
  let checkingNative = false;
  let retryNativeAt = 0;
  let nativeFailures = 0;
  const reap = window.setInterval?.(() => {
    const now = Date.now();
    for (const [id, receipt] of returned) if (now > receipt.expires) returned.delete(id);
    for (const record of detachedWindows.values()) {
      if (record.ready && record.browser?.closed) restore(record);
    }
    for (const [id, client] of subscribers) if (now - client.seen > 120000) forget(id);
    const native = [...detachedWindows.values()].filter(record => record.ready && record.nativeLabel);
    const invoke = windowInvoker();
    if (invoke && native.length && !checkingNative && now >= retryNativeAt) {
      checkingNative = true;
      void within(invoke<string[]>('probex_panel_windows'), 2000).then(open => {
        nativeFailures = 0;
        retryNativeAt = 0;
        for (const record of native) if (detachedWindows.get(record.detachId) === record &&
            !open.includes(record.nativeLabel!)) restore(record);
      }).catch(() => {
        // A missing response is not evidence of a close. Keep ownership and
        // retry with bounded IPC and backoff; manual recovery remains available.
        retryNativeAt = Date.now() + Math.min(30000, 2500 * 2 ** Math.min(4, nativeFailures++));
      })
        .finally(() => { checkingNative = false; });
    }
  }, 2500);

  // Structured cloning the entire disassembly on each step stalls the UI.
  // A new subscriber always receives a full image, then only replacements.
  let publishedElf: WindowSyncSnapshot['elf'];
  let publishedDump: WindowSyncSnapshot['offlineCrashDump'];
  let profileVersion: number | undefined;
  let coverageVersion: number | undefined;
  let archive: TraceArchive | null = null;
  let archiveId = 0;
  let historyGeneration = -1;
  let historyWritten = 0;
  const publish = (full: boolean, initialHistory = false) => {
    const msg = buildSnapshotPayload(currentEditVersion());
    const elf = msg.elf;
    if (!full && elf === publishedElf) delete msg.elf;
    const dump = msg.offlineCrashDump;
    if (!full && dump === publishedDump) delete msg.offlineCrashDump;
    // Counters live outside Zustand. Only send changed maps to active consumers.
    for (const { panel, history } of subscribers.values()) {
      if (history && !msg.scopeHistory) {
        const source = telemetryBus.waveformRing.history;
        const reset = initialHistory || historyGeneration !== source.generation;
        if (reset || historyWritten !== source.written) msg.scopeHistory = source.update(reset ? undefined : historyWritten);
      }
      if (panel === 'profiling' && (full || profileVersion !== msg.debug.profilingVersion))
        msg.profiles = telemetryBus.pcSampleCounts;
      if (panel === 'code-disasm' && (full || coverageVersion !== msg.debug.coverageVersion))
        msg.coverage = telemetryBus.coverageMap;
      if (panel === 'trace-timeline') {
        if (archive !== telemetryBus.traceArchive) {
          archive = telemetryBus.traceArchive;
          archiveId++;
        }
        msg.trace = archive ? {
          id: archiveId, duration: archive.duration, lanes: archive.lanes, channel: archive.channel,
          total: archive.total, cached: archive.cached, capacity: archive.capacity, path: archive.path,
          error: archive.error, lost: archive.lost, gaps: archive.gaps,
        } : null;
        msg.traceActive = !!telemetryBus.traceCapture;
      }
    }
    ch.postMessage(msg);
    if (msg.scopeHistory) {
      historyGeneration = telemetryBus.waveformRing.history.generation;
      historyWritten = telemetryBus.waveformRing.history.written;
    }
    if (msg.profiles) profileVersion = msg.debug.profilingVersion;
    if (msg.coverage) coverageVersion = msg.debug.coverageVersion;
    publishedDump = dump;
    publishedElf = elf;
  };
  const schedulePublish = () => {
    if (!publishedElf) return;
    currentEditVersion();
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      if (!subscribers.size) return;
      try {
        publish(false);
      } catch {
        // ignore non-cloneable edge cases
      }
    }, 60);
  };

  ch.onmessage = (ev: MessageEvent<SyncMessage>) => {
    const msg = ev.data;
    if (msg?.owner !== windowSyncOwnerId) return;
    if (msg.kind === 'POPOUT_STATE' || msg.kind === 'POPOUT_BYE' || msg.kind === 'POPOUT_RETURN') {
      const record = msg.detachId ? detachedWindows.get(msg.detachId) : undefined;
      if (record && record.client === msg.client) {
        const state = validPanelState(msg.state, record.panel);
        if (state) {
          record.state = state;
          if (msg.kind === 'POPOUT_STATE' && record.ready) {
            try {
              if (record.onState?.(state) === false)
                useUiStore.getState().setErrorBanner('独立面板状态尚未保存，可在归位时重试。');
            } catch {
              useUiStore.getState().setErrorBanner('独立面板状态尚未保存，可在归位时重试。');
            }
          }
        }
      }
      if (msg.kind === 'POPOUT_STATE') return;
    }
    if (msg.kind === 'POPOUT_BYE' || msg.kind === 'POPOUT_RETURN') {
      const record = msg.detachId ? detachedWindows.get(msg.detachId) : undefined;
      if (msg.kind === 'POPOUT_BYE' && record && record.client === msg.client && !record.ready) {
        window.clearTimeout(record.timer);
        record.expired = true;
        record.complete(false);
        detachedWindows.delete(record.detachId);
      }
      const receipt = msg.detachId ? returned.get(msg.detachId) : undefined;
      const accepted = receipt?.client === msg.client || (!!record && record.client === msg.client && restore(record));
      if (msg.kind === 'POPOUT_RETURN') {
        ch.postMessage({ kind: 'POPOUT_RETURN_ACK', owner: windowSyncOwnerId, client: msg.client, accepted } satisfies SyncMessage);
        if (!accepted) return;
      }
      return forget(msg.client);
    }
    if (msg.kind === 'POPOUT_READY') {
      const record = msg.detachId ? detachedWindows.get(msg.detachId) : undefined;
      if (!record || record.expired || record.ready || record.client !== msg.client || !subscribers.has(msg.client)) return;
      record.childReady = true;
      tryPark(record);
      return;
    }
    if (msg.kind === 'POPOUT_HELLO' || msg.kind === 'POPOUT_ALIVE') {
      if (msg.detachId) {
        const record = detachedWindows.get(msg.detachId);
        if (!record || record.expired || (record.client && record.client !== msg.client)) {
          ch.postMessage({ kind: 'POPOUT_ACK', owner: windowSyncOwnerId, client: msg.client, accepted: false } satisfies SyncMessage);
          return;
        }
        record.client = msg.client;
      }
      const known = subscribers.get(msg.client);
      subscribers.set(msg.client, { seen: Date.now(), panel: msg.panel, detachId: msg.detachId, history: known?.history });
      ch.postMessage({ kind: 'POPOUT_ACK', owner: windowSyncOwnerId, client: msg.client, accepted: true } satisfies SyncMessage);
      if (known && msg.kind === 'POPOUT_ALIVE' && publishedElf) return;
      try {
        publish(true);
      } catch {
        // ignore
      }
      return;
    }
    if (msg.kind === 'SCOPE_HISTORY') {
      const sub = activeSubscriber(msg.client);
      if (!sub || (sub.panel !== 'live-scope' && sub.panel !== 'watch-locals')) return;
      sub.history = msg.enabled;
      if (msg.enabled) publish(false, true);
      return;
    }
    if (msg.kind === 'POPOUT_RPC') {
      const subscriber = activeSubscriber(msg.client);
      if (!subscriber) return;
      const op = msg.command?.op;
      const reject = (message: string) => ch.postMessage({
        kind: 'POPOUT_EDIT_ERROR', owner: windowSyncOwnerId, client: msg.client, message,
      } satisfies SyncMessage);
      if (op === 'setChannelDisplay' && subscriber.panel !== 'live-scope' && subscriber.panel !== 'watch-locals') return;
      if (msg.command?.op === 'exportScopeRecording') {
        if (subscriber.panel !== 'live-scope' && subscriber.panel !== 'watch-locals') return;
        if (msg.command.generation !== telemetryBus.waveformRing.history.generation) {
          reject('没有可导出的采样记录');
          return;
        }
      }
      if (op === 'selectScopePeriod' && subscriber.panel !== 'live-scope' && subscriber.panel !== 'probe-bridge') return;
      if ((op === 'setRttPolling' || op === 'sendTerminal' || op === 'clearTerminalLogs') && subscriber.panel !== 'rtt-terminal') return;
      if (subscriber.panel) {
        if ((op === 'writeRegister' || op === 'editPeripheralRegister' || op === 'refreshPeripheralFromHardware') &&
            subscriber.panel !== 'inspector') return;
        if (op === 'writeBytes' && subscriber.panel !== 'memory-hex') return;
        if ((op === 'editWatchValue' || op === 'editWatchField' || op === 'editLocalVariable' || op === 'liveWatchWrite') &&
            subscriber.panel !== 'watch-locals') return;
        if (op === 'addEvaluatedWatch' && subscriber.panel !== 'watch-locals' && subscriber.panel !== 'code-disasm') return;
      }
      if (targetEdits.has(op)) {
        if (!subscriber.panel) return;
        if (msg.editVersion !== currentEditVersion() ||
            (op !== 'liveWatchWrite' && (!('cycle' in msg.command) ||
              msg.command.cycle !== useDebugStore.getState().snapshot.cycle))) {
          reject('调试状态已改变，请重新编辑');
          schedulePublish();
          return;
        }
      }
      if (op) onRemoteRpc?.(msg.command, reject);
      return;
    }
    if (msg.kind === 'TRACE_REQUEST' || msg.kind === 'MEMORY_REQUEST' || msg.kind === 'RAM_INSPECT_REQUEST' || msg.kind === 'SCOPE_ADD_REQUEST') {
      const expectedPanel = msg.kind === 'TRACE_REQUEST' ? 'trace-timeline' :
        msg.kind === 'SCOPE_ADD_REQUEST' ? 'live-scope' :
        msg.kind === 'RAM_INSPECT_REQUEST' ? 'watch-locals' : 'memory-hex';
      if (activeSubscriber(msg.client)?.panel !== expectedPanel) return;
      const reply = (result?: ViewResult, error?: string) => {
        try { ch.postMessage({ kind: 'VIEW_REPLY', owner: windowSyncOwnerId, client: msg.client, id: msg.id, result, error } satisfies SyncMessage); }
        catch { /* the main window closed while reading data */ }
      };
      if (msg.kind === 'RAM_INSPECT_REQUEST') {
        const { address, length, local } = msg;
        const target = useSessionStore.getState();
        const debug = useDebugStore.getState();
        if (
          !Number.isInteger(address) ||
          address < 0 ||
          !Number.isInteger(length) ||
          length <= 0 ||
          length > 256 ||
          address + length > 0x100000000 ||
          target.isFlashing ||
          debug.status !== 'halted'
        ) {
          reply(undefined, 'RAM inspection unavailable');
          return;
        }
        void Promise.resolve()
          .then(() => inspectTargetRam?.(address, length, local === true))
          .then(result => result ? reply(result) : reply(undefined, 'RAM inspection unavailable'), error => reply(undefined, String(error)));
        return;
      }
      if (msg.kind === 'SCOPE_ADD_REQUEST') {
        if (!addScopeChannel) return reply(undefined, '主窗口不支持添加采样通道');
        try {
          const error = addScopeChannel(msg.input, msg.valueType);
          if (error) reply(undefined, error);
          else reply('');
        } catch (error) {
          reply(undefined, String(error));
        }
        return;
      }
      if (msg.kind === 'MEMORY_REQUEST') {
        const { address, length } = msg;
        const target = useSessionStore.getState();
        const debug = useDebugStore.getState();
        const page = memoryPageRead(target.selectedChipId, target.activeCoreIndex, address, address,
          flashAtStop(target, debug.snapshot));
        if (
          !Number.isInteger(address) ||
          address < 0 ||
          address > 0xffff_ffff ||
          address % 16 !== 0 ||
          !Number.isInteger(length) ||
          length <= 0 ||
          !page || length > page.length || target.isFlashing || debug.status !== 'halted'
        ) {
          reply(undefined, 'Memory page unavailable');
          return;
        }
        void Promise.resolve()
          .then(() => readPage?.(address, length))
          .then(result => reply(result ?? new Uint8Array()), error => reply(undefined, String(error)));
        return;
      }
      if (!archive || archiveId !== msg.archive || archive !== telemetryBus.traceArchive) {
        reply(undefined, 'Trace capture changed');
        return;
      }
      if (msg.span && (!Number.isFinite(msg.span[0]) || !Number.isFinite(msg.span[1]) ||
          msg.span[0] < 0 || msg.span[1] <= msg.span[0] || msg.span[1] - msg.span[0] > 100_000_000)) {
        reply(undefined, 'Invalid trace time range');
        return;
      }
      const work = msg.span ? archive.range(...msg.span) : archive.exportCsv();
      void work.then(result => reply(result), error => reply(undefined, String(error)));
    }
  };

  const unsubs = [
    useUiStore.subscribe(schedulePublish),
    useFirmwareStore.subscribe(schedulePublish),
    useDebugStore.subscribe(schedulePublish),
    useSessionStore.subscribe(schedulePublish),
    useI18nStore.subscribe(schedulePublish),
  ];
  const leave = () => ch.postMessage({ kind: 'HOST_CLOSED', owner: windowSyncOwnerId } satisfies SyncMessage);
  window.addEventListener?.('pagehide', leave);

  return () => {
    if (timer !== null) window.clearTimeout(timer);
    if (reap !== undefined) window.clearInterval(reap);
    for (const u of unsubs) u();
    if (recoverWindows === recover) recoverWindows = undefined;
    window.removeEventListener?.('pagehide', leave);
    leave();
    ch.close();
  };
}

/**
 * Starts the pop-out window BroadcastChannel subscriber & RPC sender.
 */
export function startPopoutWindowSyncClient(): () => void {
  const params = new URLSearchParams(window.location.search);
  const owner = params.get('owner');
  if (!owner || typeof BroadcastChannel === 'undefined') return () => undefined;
  const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
  const client = windowSyncOwnerId;
  const detachId = params.get('detachId') ?? undefined;
  const workspaceKey = params.get('workspace') ?? '';
  let state: PopoutPanelState | undefined;
  try { state = validPanelState(JSON.parse(params.get('state') ?? 'null'), params.get('popout')); }
  catch { /* use the component default */ }
  if (state?.panel === 'inspector') useUiStore.setState({ inspectorTab: state.tab });
  const view = { ch, owner, client, detachId, state, connected: false, paused: false } as NonNullable<typeof popoutClient>;
  popoutClient = view;
  let lastContact = Date.now();
  let acknowledgedSnapshot = false;
  let traceRequestId = 0;
  const traceRequests = new Map<number, (result?: ViewResult, error?: string) => void>();
  const requestView = (args: ViewRequest) => {
    if (!view.connected || view.paused || view.returned) return Promise.reject(Error('主窗口未连接，或已切换 ELF 工作区'));
    return new Promise<ViewResult>((resolve, reject) => {
      const id = ++traceRequestId;
      const settle = (result?: ViewResult, error?: string) => {
        window.clearTimeout(timer);
        traceRequests.delete(id);
        if (result === undefined) reject(Error(error || 'Trace request failed'));
        else resolve(result);
      };
      const timer = window.setTimeout(() => settle(undefined, '读取主窗口数据超时'), 5000);
      traceRequests.set(id, settle);
      ch.postMessage({ ...args, owner, client, id } satisfies SyncMessage);
    });
  };
  view.request = requestView;
  const hostLost = () => {
    view.connected = false;
    for (const settle of traceRequests.values()) settle(undefined, '主窗口已断开');
    useSessionStore.setState({ probexSession: null });
    useUiStore.getState().setErrorBanner('主窗口已断开，独立面板暂不可操作。');
  };

  const applyThemeDom = (themeId: ThemeId) => {
    applyThemeToDocument(themeId);
  };

  ch.onmessage = (ev: MessageEvent<SyncMessage>) => {
    const msg = ev.data;
    if (msg?.owner !== owner) return;
    if (msg.kind === 'POPOUT_EDIT_ERROR' && msg.client === client) {
      useUiStore.getState().setErrorBanner(msg.message);
      return;
    }
    if (msg.kind === 'HOST_CLOSED') {
      hostLost();
      if (detachId) void closePopout().catch(() => undefined);
      return;
    }
    if (msg.kind === 'POPOUT_REVOKED' && msg.client === client) {
      view.returned = true;
      view.connected = false;
      void closePopout().catch(() => useUiStore.getState().setErrorBanner('面板已归位，请关闭此窗口。'));
      return;
    }
    if (msg.kind === 'POPOUT_RETURN_ACK' && msg.client === client) {
      if (msg.accepted) {
        view.returned = true;
        view.connected = false;
        if (!view.returning) void closePopout().catch(() =>
          useUiStore.getState().setErrorBanner('面板已归位，请关闭此窗口。'));
      }
      view.returning?.(msg.accepted === true);
      return;
    }
    if (msg.kind === 'VIEW_REPLY' && msg.client === client) {
      traceRequests.get(msg.id)?.(msg.result, msg.error);
      return;
    }
    if (msg.kind === 'POPOUT_ACK' && msg.client === client) {
      if (!msg.accepted) {
        hostLost();
        if (detachId) void closePopout().catch(() => undefined);
      } else {
        if (!view.connected) useUiStore.getState().setErrorBanner(null);
        view.connected = true;
        lastContact = Date.now();
      }
      return;
    }
    if (msg.kind !== 'STATE_SNAPSHOT') return;
    lastContact = Date.now();
    if (detachId && msg.workspaceKey !== workspaceKey) {
      view.paused = true;
      for (const settle of traceRequests.values()) settle(undefined, '主窗口已切换 ELF 工作区');
      useSessionStore.setState({ probexSession: null });
      useUiStore.getState().setErrorBanner('主窗口已切换 ELF，此面板暂停同步，仍可归位。');
      return;
    }
    if (view.paused) useUiStore.getState().setErrorBanner(null);
    view.paused = false;

    useUiStore.setState({
      themeId: msg.themeId, density: msg.density, diskNotice: msg.diskNotice,
      terminalChannel: msg.terminalChannel, terminalPeriod: msg.terminalPeriod,
      samplePeriod: msg.samplePeriod,
    });
    useI18nStore.setState({ locale: msg.locale });
    applyThemeDom(msg.themeId);

    useFirmwareStore.setState({
      ...('offlineCrashDump' in msg ? { offlineCrashDump: msg.offlineCrashDump } : {}),
      ...(msg.elf ? { elf: msg.elf } : {}),
      customSvd: msg.customSvd,
      activePresetId: msg.activePresetId,
      riscvSubset: msg.riscvSubset,
    });
    useSessionStore.setState({
      probexSession: msg.probexSession,
      sampleHealth: msg.sampleHealth,
      gdbServerStatus: msg.gdbServerStatus,
      selectedChipId: msg.selectedChipId,
      activeCoreIndex: msg.activeCoreIndex,
      isFlashing: msg.isFlashing,
      xpiFlashOverrides: msg.xpiFlashOverrides,
      rttAutoPoll: msg.rttAutoPoll,
    });
    if (msg.profiles) telemetryBus.pcSampleCounts = msg.profiles;
    if (msg.coverage) telemetryBus.coverageMap = msg.coverage;
    if (panel === 'trace-timeline' && 'trace' in msg) {
      const summary = msg.trace;
      popoutTraceActive = !!msg.traceActive;
      if (!summary) popoutTrace = null;
      else if (popoutTrace?.id === summary.id) Object.assign(popoutTrace, summary);
      else {
        const id = summary.id;
        popoutTrace = {
          ...summary,
          range: async (from, to) => {
            const result = await requestView({ kind: 'TRACE_REQUEST', archive: id, span: [from, to] });
            if (typeof result === 'string' || result instanceof Uint8Array) throw Error('Invalid trace range response');
            return result;
          },
          exportCsv: async () => {
            const result = await requestView({ kind: 'TRACE_REQUEST', archive: id });
            if (typeof result !== 'string') throw Error('Invalid trace export response');
            return result;
          },
        };
      }
    }
    view.scopeGeneration = msg.scopeGeneration;
    telemetryBus.waveformRing.replaceSnapshot(msg.debug.samples, view.history ? msg.scopeHistory : undefined, msg.scopeGeneration, msg.samplePeriod);
    useDebugStore.setState({ ...msg.debug, popoutEditVersion: msg.editVersion });
    if (detachId && !acknowledgedSnapshot) {
      acknowledgedSnapshot = true;
      ch.postMessage({ kind: 'POPOUT_READY', owner, client, detachId } satisfies SyncMessage);
    }
  };

  const panel = params.get('popout') ?? undefined;
  const announce = (kind: 'POPOUT_HELLO' | 'POPOUT_ALIVE' | 'POPOUT_BYE') =>
    ch.postMessage({ kind, owner, client, panel, detachId, state: view.state } satisfies SyncMessage);
  const leave = () => announce('POPOUT_BYE');
  window.addEventListener('pagehide', leave);
  const heartbeat = window.setInterval(() => {
    if (view.returned) return;
    if (Date.now() - lastContact > 25000) hostLost();
    announce('POPOUT_ALIVE');
  }, 10000);
  announce('POPOUT_HELLO');

  return () => {
    window.removeEventListener('pagehide', leave);
    window.clearInterval(heartbeat);
    leave();
    view.returning?.(false);
    for (const settle of traceRequests.values()) settle(undefined, '独立窗口已关闭');
    popoutTrace = null;
    popoutTraceActive = false;
    if (popoutClient === view) popoutClient = null;
    ch.close();
  };
}
