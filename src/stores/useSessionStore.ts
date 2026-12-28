// SPDX-License-Identifier: BSD-3-Clause
import { supportedTarget } from '../engine/platform';
import { cortexTargetAp, targetProfile } from '../engine/targetProfile';
import { rememberLink, persistentSerial, preferredLink } from '../engine/attachPreference';
import { create } from 'zustand';
import {
  type ParsedElfImage,
  GpioPinState,
  ProbeConnectionState,
  ProbeXUsbDeviceInfo,
  TargetCoreSlot,
} from '../types/debugger';
import { detectDesktopHost } from '../engine/desktopHost';
import type { ProbeXDebugTransportRecord } from '../engine/probexProtocol';
import { ProbeXDiscoveredSession } from '../engine/probexClient';
import { FlashProgress } from '../engine/flashProgrammer';
import { normalizeXpiFlashOptions, validateXpiSelection, type HpmXpiOverrides } from '../engine/hpmXpiLoader';
import type { CortexPendingQuery } from '../engine/cortexEngine';

export const STORAGE_WS_URL_KEY = 'probex.probe.wsUrl';
const LEGACY_WS_URL_KEY = 'ozonex.probe.wsUrl';
export const STORAGE_BINARY_WS_URL_KEY = 'probex.probe.binaryWsUrl';
const LEGACY_BINARY_WS_URL_KEY = 'ozonex.probe.binaryWsUrl';
export const STORAGE_PROBEX_WS_URL_KEY = 'probex.v2.wsUrl';

export interface GdbServerStatusState {
  running: boolean;
  recoveryRequired?: boolean;
  port: number;
  clientConnected: boolean;
  packetsHandled: number;
  threadCount: number;
}

export interface PendingCortexQueryState {
  query: CortexPendingQuery;
  resolve: (value: number | null) => void;
}

export interface SampleHealthState {
  rate: number;
  gaps: number;
  late: number;
}

function readStorage(key: string): string | null {
  return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
}

const targetKey = 'probex.manualTarget.v1';
const serialKey = 'probex.selectedSerial.v1';
const xpiOptionsKey = 'probex.xpiFlashOptions.v2';

function normalizeXpiSettings(id: string, options: HpmXpiOverrides): HpmXpiOverrides {
  const result: HpmXpiOverrides = {};
  const banks = targetProfile(id).xpiBanks;
  if (banks?.length) validateXpiSelection(banks, options);
  if (options.enabled !== undefined) result.enabled = options.enabled;
  if (options.xpi0 !== undefined) result.xpi0 = normalizeXpiFlashOptions(options.xpi0);
  if (options.xpi1 !== undefined) result.xpi1 = normalizeXpiFlashOptions(options.xpi1);
  return result;
}

export function loadXpiOptions(
  raw = readStorage(xpiOptionsKey),
  legacy = readStorage('probex.xpiFlashOptions.v1'),
): Record<string, HpmXpiOverrides> {
  const valid: Record<string, HpmXpiOverrides> = {};
  try {
    const parsed = JSON.parse(raw ?? legacy ?? '{}');
    for (const [id, value] of Object.entries(parsed)) {
      try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid XPI settings');
        // v1 stored the primary controller's option words directly under the target ID.
        valid[id] = raw === null
          ? { xpi0: normalizeXpiFlashOptions(value as Parameters<typeof normalizeXpiFlashOptions>[0]) }
          : normalizeXpiSettings(id, value);
      } catch {
        // Require a new selection instead of restoring XPI0 or both Hybrid windows.
        if (targetProfile(id).xpiBanks?.length === 2) valid[id] = { enabled: 'none' };
      }
    }
  } catch { /* Ignore invalid local storage. */ }
  return valid;
}

function persistSelection(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* session only */ }
}

export function bindWebUsbSelection(serial: string) {
  persistSelection(serialKey, persistentSerial(serial));
  useSessionStore.setState({ selectedProbeSerial: serial });
}

function createInitialProbeState(): ProbeConnectionState {
  const hostEnv = detectDesktopHost();
  return {
    mode: 'probex-v2',
    activeBackend: 'probex-v2',
    hostEnvironment: hostEnv,
    nativeSandboxEnabled: hostEnv === 'browser',
    wsUrl: readStorage(STORAGE_WS_URL_KEY) || readStorage(LEGACY_WS_URL_KEY) || 'ws://127.0.0.1:3333',
    binaryWsUrl:
      readStorage(STORAGE_BINARY_WS_URL_KEY) ||
      readStorage(LEGACY_BINARY_WS_URL_KEY) ||
      'ws://127.0.0.1:3333',
    probexWsUrl: readStorage(STORAGE_PROBEX_WS_URL_KEY) || 'ws://127.0.0.1:3333',
    status: 'disconnected',
    probeName: 'ProbeX · 未连接',
    metrics: {
      framesRx: 0,
      bytesRx: 0,
      rpcTx: 0,
      rpcRx: 0,
      lastLatencyMs: null,
    },
    packets: [],
  };
}

export function computeCoreSlots(
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32' | 'OTHER',
  selectedChipId: string
): TargetCoreSlot[] {
  const cores = targetProfile(selectedChipId).cores;
  const architecture = (supportedTarget(selectedChipId)?.arch ?? arch) === 'ARM_CORTEX_M' ? 'ARM_CORTEX_M' : 'RISCV_RV32';
  if (cores) return cores.map(([apOrHart,label],index) => ({index,label,arch:architecture,apOrHart}));
  return [{index:0,label:architecture === 'RISCV_RV32' ? 'Hart 0' : 'AP0',arch:architecture,apOrHart:0}];
}

interface SessionState {
  probe: ProbeConnectionState;
  probexSession: ProbeXDiscoveredSession | null;
  wireCaptureEnabled: boolean;
  selectedChipId: string;
  targetRevision: number;
  discoveredProbes: ProbeXUsbDeviceInfo[];
  probeTransportsBySerial: Record<string, ProbeXDebugTransportRecord[]>;
  selectedProbeSerial: string;
  activeCoreIndex: number;
  savedAttach?: import('../engine/workspaceCache').WorkspaceView['attach'];
  autoReconnect: boolean;
  isFlashing: boolean;
  verifiedDownload?: {
    elf: ParsedElfImage;
    chip: string;
    core: number;
    transport: NonNullable<ProbeXDiscoveredSession['activeTransport']>;
  };
  flashProgress: FlashProgress | null;
  cortexQuery: PendingCortexQueryState | null;
  gdbServerStatus: GdbServerStatusState;
  gpioPins: GpioPinState[];
  rttCtrlAddr: number;
  rttAutoDiscovered: boolean;
  rttAutoPoll: boolean;
  sampleHealth: SampleHealthState;
  xpiFlashOverrides: Record<string, HpmXpiOverrides>;

  setProbe: (
    next: ProbeConnectionState | ((prev: ProbeConnectionState) => ProbeConnectionState)
  ) => void;
  setProbexSession: (sess: ProbeXDiscoveredSession | null) => void;
  setWireCaptureEnabled: (enabled: boolean) => void;
  setSelectedChipId: (chipId: string | ((prev: string) => string)) => boolean;
  setDiscoveredProbes: (list: ProbeXUsbDeviceInfo[]) => void;
  setProbeTransports: (serial: string, transports: ProbeXDebugTransportRecord[]) => void;
  setSelectedProbeSerial: (sn: string | ((prev: string) => string)) => void;
  setActiveCoreIndex: (idx: number) => void;
  toggleAutoReconnect: () => void;
  setIsFlashing: (v: boolean) => void;
  setFlashProgress: (p: FlashProgress | null) => void;
  setCortexQuery: (query: PendingCortexQueryState | null) => void;
  answerCortexQueryDialog: (value: number | null) => void;
  setGdbServerStatus: (
    st: GdbServerStatusState | ((prev: GdbServerStatusState) => GdbServerStatusState)
  ) => void;
  setGpioPins: (pins: GpioPinState[] | ((prev: GpioPinState[]) => GpioPinState[])) => void;
  setRttCtrlAddr: (addr: number, autoDiscovered?: boolean) => void;
  setRttAutoPoll: (v: boolean | ((prev: boolean) => boolean)) => void;
  setSampleHealth: (h: SampleHealthState) => void;
  setXpiFlashOptions: (chipId: string, options: HpmXpiOverrides) => void;
}

const initialTarget = supportedTarget(readStorage(targetKey) ?? '')?.id ?? '';
const initialSerial = readStorage(serialKey) ?? '';

export const useSessionStore = create<SessionState>((set, get) => ({
  probe: createInitialProbeState(),
  probexSession: null,
  wireCaptureEnabled: false,
  selectedChipId: initialTarget,
  targetRevision: 0,
  discoveredProbes: [],
  probeTransportsBySerial: {},
  selectedProbeSerial: initialSerial,
  savedAttach: preferredLink(initialSerial, initialTarget),
  activeCoreIndex: 0,
  autoReconnect: true,
  isFlashing: false,
  flashProgress: null,
  cortexQuery: null,
  gdbServerStatus: {
    running: false,
    port: 3333,
    clientConnected: false,
    packetsHandled: 0,
    threadCount: 0,
  },
  gpioPins: [
    { pin: 0, name: 'nRST', high: true, output: true },
    { pin: 1, name: 'BOOT0', high: false, output: true },
    { pin: 2, name: 'PWR_EN', high: true, output: true },
    { pin: 3, name: 'AUX0', high: false, output: true },
  ],
  rttCtrlAddr: 0x80001000,
  rttAutoDiscovered: false,
  rttAutoPoll: false,
  sampleHealth: { rate: 0, gaps: 0, late: 0 },
  xpiFlashOverrides: loadXpiOptions(),

  setProbe: (next) =>
    set((s) => ({ probe: typeof next === 'function' ? next(s.probe) : next })),
  setProbexSession: (probexSession) => set(s => {
    const probeTransportsBySerial =
      probexSession && s.selectedProbeSerial
        ? { ...s.probeTransportsBySerial, [s.selectedProbeSerial]: probexSession.transports }
        : s.probeTransportsBySerial;
    const active = probexSession?.activeTransport;
    if (!active) return { verifiedDownload: undefined, probexSession, probeTransportsBySerial, activeCoreIndex: 0 };
    if (!s.selectedProbeSerial) return { probexSession, probeTransportsBySerial };
    const before = s.savedAttach;
    if (before && before.serial === s.selectedProbeSerial && before.chip === s.selectedChipId &&
        before.kind === active.kind && before.clockHz === active.clockHz) return { probexSession, probeTransportsBySerial };
    const savedAttach = { serial: s.selectedProbeSerial, chip: s.selectedChipId, kind: active.kind, clockHz: active.clockHz };
    rememberLink(savedAttach);
    return { probexSession, probeTransportsBySerial, savedAttach };
  }),
  setWireCaptureEnabled: (wireCaptureEnabled) => set({ wireCaptureEnabled }),
  setSelectedChipId: (chipId) => {
    let accepted = false;
    set((s) => {
      if (
        s.probexSession?.activeTransport ||
        s.probexSession?.reconnectRequired ||
        s.isFlashing ||
        s.probe.status === 'connecting'
      ) return s;
      const selectedChipId = typeof chipId === 'function' ? chipId(s.selectedChipId) : chipId;
      if (selectedChipId && !supportedTarget(selectedChipId)) return s;
      accepted = true;
      persistSelection(targetKey, selectedChipId);
      const profile = targetProfile(selectedChipId);
      const previous = selectedChipId === s.selectedChipId ? s.activeCoreIndex : undefined;
      const activeCoreIndex = profile.cortexEngine ? cortexTargetAp(profile, previous) : previous ?? 0;
      return { selectedChipId, activeCoreIndex, targetRevision: s.targetRevision + 1 };
    });
    return accepted;
  },
  setDiscoveredProbes: (discoveredProbes) => set(s => ({
    discoveredProbes,
    probeTransportsBySerial: Object.fromEntries(Object.entries(s.probeTransportsBySerial)
      .filter(([serial]) => discoveredProbes.some(d => d.serialNumber === serial))),
  })),
  setProbeTransports: (serial, transports) =>
    set((s) => ({
      probeTransportsBySerial: { ...s.probeTransportsBySerial, [serial]: transports },
    })),
  setSelectedProbeSerial: (sn) =>
    set((s) => {
      if (s.probexSession || s.probe.status === 'connecting' || s.isFlashing) return s;
      const selectedProbeSerial = typeof sn === 'function' ? sn(s.selectedProbeSerial) : sn;
      if (selectedProbeSerial === s.selectedProbeSerial) return s;
      persistSelection(serialKey, persistentSerial(selectedProbeSerial));
      return { selectedProbeSerial };
    }),
  setActiveCoreIndex: (activeCoreIndex) => set({ activeCoreIndex }),
  toggleAutoReconnect: () => set((s) => ({ autoReconnect: !s.autoReconnect })),
  setIsFlashing: (isFlashing) => set(isFlashing ? { isFlashing, verifiedDownload: undefined } : { isFlashing }),
  setFlashProgress: (flashProgress) => set({ flashProgress }),
  setCortexQuery: (cortexQuery) => set({ cortexQuery }),
  answerCortexQueryDialog: (value) => {
    const pending = get().cortexQuery;
    set({ cortexQuery: null });
    pending?.resolve(value);
  },
  setGdbServerStatus: (st) =>
    set((s) => ({
      gdbServerStatus: typeof st === 'function' ? st(s.gdbServerStatus) : st,
    })),
  setGpioPins: (pins) =>
    set((s) => ({ gpioPins: typeof pins === 'function' ? pins(s.gpioPins) : pins })),
  setRttCtrlAddr: (addr, autoDiscovered) =>
    set((s) => ({
      rttCtrlAddr: addr >>> 0,
      rttAutoDiscovered: autoDiscovered !== undefined ? autoDiscovered : s.rttAutoDiscovered,
    })),
  setRttAutoPoll: (v) =>
    set((s) => ({ rttAutoPoll: typeof v === 'function' ? v(s.rttAutoPoll) : v })),
  setSampleHealth: (sampleHealth) => set({ sampleHealth }),
  setXpiFlashOptions: (chipId, options) =>
    set((s) => {
      const next = { ...s.xpiFlashOverrides };
      const normalized = normalizeXpiSettings(chipId, options);
      if (Object.keys(normalized).length) next[chipId] = normalized;
      else delete next[chipId];
      persistSelection(xpiOptionsKey, JSON.stringify(next));
      return { xpiFlashOverrides: next };
    }),
}));
