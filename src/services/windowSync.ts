// SPDX-License-Identifier: BSD-3-Clause
import { PanelId } from '../workbench/panelRegistry';
import { getThemeById, ThemeId } from '../theme/themes';
import type { UiDensity, WatchValueType, StackFrame } from '../types/debugger';
import { ProbeXQuickAction } from '../components/ProbeBridgeView';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { telemetryBus } from './telemetryBus';
import { Locale, useI18nStore } from '../i18n';

export const SYNC_CHANNEL_NAME = 'probex-insight-window-sync-v2';

type DebugState = ReturnType<typeof useDebugStore.getState>;
type DebugData = {
  [K in keyof DebugState as DebugState[K] extends Function ? never : K]: DebugState[K];
};

export type PopoutRpcCommand =
  | { op: 'selectFrame'; cycle: number; frame: Pick<StackFrame, 'level' | 'sp' | 'address'> }
  | { op: 'toggleLiveRunningWatch' }
  | { op: 'toggleHaltOnly'; id: string }
  | { op: 'addWatchSymbol'; index: number; name: string; address: number }
  | { op: 'changeWatchType'; id: string; type: WatchValueType; layout?: string }
  | { op: 'removeWatch'; id: string }
  | { op: 'writeRegister'; name: string; value: number }
  | { op: 'writeBytes'; addr: number; bytes: number[] }
  | { op: 'requestHardwareMemoryPage'; baseAddr: number; explicit?: boolean }
  | { op: 'sendTerminal'; cmd: string }
  | { op: 'jumpToAddress'; addr: number; isData: boolean }
  | { op: 'runProbeQuickAction'; action: ProbeXQuickAction }
  | { op: 'toggleWatchPlot'; id: string }
  | { op: 'followPc'; follow: boolean }
  | { op: 'selectCore'; hart: number }
  | { op: 'resetProfiling' }
  | { op: 'openWatchWaveform'; id: string }
  | { op: 'openSignalDockPanel'; id: string }
  | { op: 'togglePeriodicStream'; enable: boolean; periodUs: number }
  | { op: 'clearSamples' }
  | { op: 'clearFault' }
  | { op: 'editPeripheralRegister'; periphName: string; regName: string; newVal: number }
  | { op: 'refreshPeripheralFromHardware'; periphName: string; regName?: string }
  | { op: 'addWatchpoint'; addr: number; size: 1 | 2 | 4; access: 'write' | 'read' | 'rw' };

export interface WindowSyncSnapshot {
  kind: 'STATE_SNAPSHOT';
  themeId: ThemeId;
  density: UiDensity;
  locale: Locale;
  elf?: ReturnType<typeof useFirmwareStore.getState>['elf'];
  activePresetId: string;
  riscvSubset: ReturnType<typeof useFirmwareStore.getState>['riscvSubset'];
  customSvd: ReturnType<typeof useFirmwareStore.getState>['customSvd'];
  probexSession: ReturnType<typeof useSessionStore.getState>['probexSession'];
  sampleHealth: ReturnType<typeof useSessionStore.getState>['sampleHealth'];
  debug: DebugData;
  profiles?: typeof telemetryBus.pcSampleCounts;
  coverage?: typeof telemetryBus.coverageMap;
  diskNotice: string | null;
  selectedChipId: string;
  activeCoreIndex: number;
  offlineCrashDump?: ReturnType<typeof useFirmwareStore.getState>['offlineCrashDump'];
}

export type SyncMessage =
  | { kind: 'POPOUT_HELLO' | 'POPOUT_BYE' | 'POPOUT_ALIVE'; client: string; panel?: string }
  | { kind: 'POPOUT_RPC'; command: PopoutRpcCommand }
  | WindowSyncSnapshot;

let popoutCounter = 1;
let popoutClientChannel: BroadcastChannel | null = null;
let popoutModeFlag = false;

export function isPopoutWindow(): boolean {
  return popoutModeFlag;
}

/**
 * Dispatches an interactive command from a detached multi-monitor pop-out window
 * back to the main window that owns the live ProbeX USB session.
 */
export function dispatchPopoutRpc(command: PopoutRpcCommand): boolean {
  if (!popoutModeFlag || !popoutClientChannel) return false;
  try {
    popoutClientChannel.postMessage({ kind: 'POPOUT_RPC', command } satisfies SyncMessage);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens a detached native OS window (Tauri v2 WebviewWindow) or browser popup for any registered panel.
 */
export async function openPopoutPanelWindow(
  panelId: PanelId,
  title: string,
  params?: Record<string, unknown>
): Promise<void> {
  const query = new URLSearchParams({
    popout: panelId,
    title,
  });
  if (params && Object.keys(params).length > 0) {
    query.set('params', JSON.stringify(params));
  }
  const urlPath = `index.html?${query.toString()}`;
  const label = `popout-${panelId}-${Date.now().toString(36)}-${popoutCounter++}`;

  const tauri = (
    window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
      };
    }
  ).__TAURI_INTERNALS__;

  if (tauri?.invoke) {
    await tauri.invoke('probex_open_panel_window', {
      label,
      title,
      urlPath,
      width: 960,
      height: 640,
    });
    return;
  }

  const url = `${window.location.origin}${window.location.pathname}?${query.toString()}`;
  window.open(url, label, 'width=960,height=640,menubar=no,toolbar=no,location=no,status=no');
}

function buildSnapshotPayload(): WindowSyncSnapshot {
  const ui = useUiStore.getState();
  const fw = useFirmwareStore.getState();
  const sess = useSessionStore.getState();
  const dbg = useDebugStore.getState();
  const locale = useI18nStore.getState().locale;

  return {
    kind: 'STATE_SNAPSHOT',
    themeId: ui.themeId,
    density: ui.density,
    locale,
    elf: fw.elf,
    activePresetId: fw.activePresetId,
    riscvSubset: fw.riscvSubset,
    customSvd: fw.customSvd,
    probexSession: sess.probexSession,
    sampleHealth: sess.sampleHealth,
    diskNotice: ui.diskNotice,
    selectedChipId: sess.selectedChipId,
    activeCoreIndex: sess.activeCoreIndex,
    offlineCrashDump: fw.offlineCrashDump,
    // One clone preserves shared references between selectedFrame and the stack.
    debug: Object.fromEntries(Object.entries(dbg).filter(([, v]) => typeof v !== 'function')) as DebugData,
  };
}

/**
 * Starts the main-window BroadcastChannel publisher & bidirectional RPC host.
 */
export function startMainWindowSyncHost(onRemoteRpc?: (cmd: PopoutRpcCommand) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
  let timer: number | null = null;
  // pagehide normally unsubscribes immediately. Expire crashed WebViews too.
  const subscribers = new Map<string, { seen: number; panel?: string }>();
  const forget = (id: string) => {
    subscribers.delete(id);
    if (!subscribers.size) {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      publishedElf = undefined;
      publishedDump = undefined;
    }
  };

  // Structured cloning the entire disassembly on each step stalls the UI.
  // A new subscriber always receives a full image, then only replacements.
  let publishedElf: WindowSyncSnapshot['elf'];
  let publishedDump: WindowSyncSnapshot['offlineCrashDump'];
  let profileVersion: number | undefined;
  let coverageVersion: number | undefined;
  const publish = (full: boolean) => {
    const msg = buildSnapshotPayload();
    const elf = msg.elf;
    if (!full && elf === publishedElf) delete msg.elf;
    const dump = msg.offlineCrashDump;
    if (!full && dump === publishedDump) delete msg.offlineCrashDump;
    // Counters live outside Zustand. Only send changed maps to active consumers.
    for (const { panel } of subscribers.values()) {
      if (panel === 'profiling' && (full || profileVersion !== msg.debug.profilingVersion))
        msg.profiles = telemetryBus.pcSampleCounts;
      if (panel === 'code-disasm' && (full || coverageVersion !== msg.debug.coverageVersion))
        msg.coverage = telemetryBus.coverageMap;
    }
    ch.postMessage(msg);
    if (msg.profiles) profileVersion = msg.debug.profilingVersion;
    if (msg.coverage) coverageVersion = msg.debug.coverageVersion;
    publishedDump = dump;
    publishedElf = elf;
  };
  const schedulePublish = () => {
    if (!publishedElf || timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      const now = Date.now();
      for (const [id, { seen }] of subscribers) if (now - seen > 30000) forget(id);
      if (!subscribers.size) return;
      try {
        publish(false);
      } catch {
        // ignore non-cloneable edge cases
      }
    }, 60);
  };

  ch.onmessage = (ev: MessageEvent<SyncMessage>) => {
    if (ev.data?.kind === 'POPOUT_BYE') return forget(ev.data.client);
    if (ev.data?.kind === 'POPOUT_HELLO' || ev.data?.kind === 'POPOUT_ALIVE') {
      const known = subscribers.has(ev.data.client);
      subscribers.set(ev.data.client, { seen: Date.now(), panel: ev.data.panel });
      if (known && ev.data.kind === 'POPOUT_ALIVE' && publishedElf) return;
      try {
        publish(true);
      } catch {
        // ignore
      }
      return;
    }
    if (ev.data?.kind === 'POPOUT_RPC') {
      onRemoteRpc?.(ev.data.command);
    }
  };

  const unsubs = [
    useUiStore.subscribe(schedulePublish),
    useFirmwareStore.subscribe(schedulePublish),
    useDebugStore.subscribe(schedulePublish),
    useSessionStore.subscribe(schedulePublish),
    useI18nStore.subscribe(schedulePublish),
  ];

  return () => {
    if (timer !== null) window.clearTimeout(timer);
    for (const u of unsubs) u();
    ch.close();
  };
}

/**
 * Starts the pop-out window BroadcastChannel subscriber & RPC sender.
 */
export function startPopoutWindowSyncClient(): () => void {
  popoutModeFlag = true;
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
  popoutClientChannel = ch;

  const applyThemeDom = (themeId: ThemeId) => {
    const activeTheme = getThemeById(themeId);
    document.documentElement.dataset.theme = activeTheme.id;
    document.documentElement.style.colorScheme = activeTheme.isDark ? 'dark' : 'light';
    if (activeTheme.isDark) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  };

  ch.onmessage = (ev: MessageEvent<SyncMessage>) => {
    const msg = ev.data;
    if (!msg || msg.kind !== 'STATE_SNAPSHOT') return;

    useUiStore.setState({ themeId: msg.themeId, density: msg.density, diskNotice: msg.diskNotice });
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
      selectedChipId: msg.selectedChipId,
      activeCoreIndex: msg.activeCoreIndex,
    });
    if (msg.profiles) telemetryBus.pcSampleCounts = msg.profiles;
    if (msg.coverage) telemetryBus.coverageMap = msg.coverage;
    telemetryBus.waveformRing.clear();
    if (msg.debug.samples.length) telemetryBus.waveformRing.pushBatch(msg.debug.samples);
    useDebugStore.setState(msg.debug);
  };

  const client = window.location.href + '-' + Math.random().toString(36).slice(2);
  const panel = new URLSearchParams(location.search).get('popout') ?? undefined;
  const announce = (kind: 'POPOUT_HELLO' | 'POPOUT_ALIVE' | 'POPOUT_BYE') =>
    ch.postMessage({ kind, client, panel } satisfies SyncMessage);
  const leave = () => announce('POPOUT_BYE');
  window.addEventListener('pagehide', leave);
  const heartbeat = window.setInterval(() => announce('POPOUT_ALIVE'), 10000);
  announce('POPOUT_HELLO');

  return () => {
    window.removeEventListener('pagehide', leave);
    window.clearInterval(heartbeat);
    leave();
    popoutClientChannel = null;
    popoutModeFlag = false;
    ch.close();
  };
}
