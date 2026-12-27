// SPDX-License-Identifier: BSD-3-Clause
import { create } from 'zustand';
import { readStoredThemeId, STORAGE_THEME_KEY, ThemeId } from '../theme/themes';
import { ParsedElfImage, UiDensity, WatchValueType, WorkspaceView } from '../types/debugger';
import type { ProbeXDiscoveredSession } from '../engine/probeTypes';
import type { HpmXpiOverrides } from '../engine/hpmXpiLoader';
import type { FlashSegment } from '../engine/flashProgrammer';
import { ProbeXSessionClient } from '../engine/probexClient';

export type BottomTab = 'watch' | 'rtos' | 'profiling' | 'fault' | 'memory' | 'rtt';

export const STORAGE_DENSITY_KEY = 'probex.density';
const LEGACY_DENSITY_KEY = 'ozonex.density';
export const STORAGE_LAYOUT_KEY = 'probex.workbench.layout.v1';
export const STORAGE_SCOPE_TRACK_MODE_KEY = 'probex.scopeTrackMode';

export type ScopeTrackMode = 'overlay' | 'split';

function readInitialScopeTrackMode(): ScopeTrackMode {
  if (typeof localStorage === 'undefined') return 'overlay';
  return localStorage.getItem(STORAGE_SCOPE_TRACK_MODE_KEY) === 'split' ? 'split' : 'overlay';
}

export interface PanelLayout {
  leftWidth: number;
  rightWidth: number;
  bottomHeight: number;
}

export interface ConfirmDownloadState {
  previewImage: FlashSegment[];
  wchEntry?: number;
  core?: number;
  transport?: NonNullable<ProbeXDiscoveredSession['activeTransport']>;
  xpiOverrides?: HpmXpiOverrides;
  xpiDetail?: string;
  external?: { name: string; segments: FlashSegment[]; detail: string };
  chip: string;
  session?: number;
  webTransport?: NonNullable<ProbeXDiscoveredSession['activeTransport']>;
  kind?: string;
  elf: ParsedElfImage;
  client: ProbeXSessionClient;
}

function readInitialDensity(): UiDensity {
  if (typeof localStorage === 'undefined') return 'compact';
  const saved =
    localStorage.getItem(STORAGE_DENSITY_KEY) ?? localStorage.getItem(LEGACY_DENSITY_KEY);
  return saved === 'standard' ? 'standard' : 'compact';
}

function readInitialLayout(): PanelLayout {
  if (typeof localStorage === 'undefined') {
    return { leftWidth: 256, rightWidth: 344, bottomHeight: 242 };
  }
  try {
    const raw = localStorage.getItem(STORAGE_LAYOUT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PanelLayout>;
      return {
        leftWidth: Math.min(440, Math.max(190, Number(parsed.leftWidth) || 256)),
        rightWidth: Math.min(540, Math.max(260, Number(parsed.rightWidth) || 344)),
        bottomHeight: Math.min(480, Math.max(165, Number(parsed.bottomHeight) || 242)),
      };
    }
  } catch {
    // ignore invalid stored layout
  }
  return { leftWidth: 256, rightWidth: 344, bottomHeight: 242 };
}

interface UiState {
  explorerTab: import('../components/LeftSidebar').LeftTab;
  inspectorTab: 'registers' | 'peripherals';
  activeView: WorkspaceView;
  bottomTab: BottomTab;
  showLocals: boolean;
  setShowLocals: (show: boolean) => void;
  themeId: ThemeId;
  density: UiDensity;
  panelLayout: PanelLayout;
  commandPaletteOpen: boolean;
  diskNotice: string | null;
  errorBanner: string | null;
  isDraggingFile: boolean;
  confirmDownload: ConfirmDownloadState | null;
  channelAddress: string;
  channelType: WatchValueType;
  samplePeriod: number;
  scopeTrackMode: ScopeTrackMode;
  terminalChannel: number;
  terminalPeriod: number;

  setActiveView: (view: WorkspaceView) => void;
  setBottomTab: (tab: BottomTab) => void;
  setThemeId: (id: ThemeId) => void;
  toggleDensity: () => void;
  setPanelLayout: (layout: PanelLayout | ((prev: PanelLayout) => PanelLayout)) => void;
  setCommandPaletteOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  setErrorBanner: (msg: string | null) => void;
  setIsDraggingFile: (dragging: boolean) => void;
  setConfirmDownload: (confirm: ConfirmDownloadState | null) => void;
  setChannelAddress: (val: string) => void;
  setChannelType: (val: WatchValueType) => void;
  setSamplePeriod: (val: number) => void;
  setScopeTrackMode: (mode: ScopeTrackMode) => void;
  toggleScopeTrackMode: () => void;
  setTerminalChannel: (val: number) => void;
  setTerminalPeriod: (val: number) => void;
}

export const useUiStore = create<UiState>((set) => ({
  activeView: 'workbench',
  bottomTab: 'watch',
  explorerTab: 'files',
  inspectorTab: 'registers',
  showLocals: false,
  setShowLocals: (showLocals) => set({showLocals}),
  themeId: readStoredThemeId(),
  density: readInitialDensity(),
  panelLayout: readInitialLayout(),
  commandPaletteOpen: false,
  diskNotice: null,
  errorBanner: null,
  isDraggingFile: false,
  confirmDownload: null,
  channelAddress: '',
  channelType: 'u32',
  samplePeriod: 1000,
  scopeTrackMode: readInitialScopeTrackMode(),
  terminalChannel: 0,
  terminalPeriod: 100,

  setActiveView: (activeView) => set({ activeView }),
  setBottomTab: (bottomTab) => set({ bottomTab }),
  setThemeId: (themeId) => {
    localStorage.setItem(STORAGE_THEME_KEY, themeId);
    set({ themeId });
  },
  toggleDensity: () =>
    set((s) => {
      const next: UiDensity = s.density === 'compact' ? 'standard' : 'compact';
      localStorage.setItem(STORAGE_DENSITY_KEY, next);
      return { density: next };
    }),
  setPanelLayout: (layout) =>
    set((s) => {
      const next = typeof layout === 'function' ? layout(s.panelLayout) : layout;
      try {
        localStorage.setItem(STORAGE_LAYOUT_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota
      }
      return { panelLayout: next };
    }),
  setCommandPaletteOpen: (open) =>
    set((s) => ({
      commandPaletteOpen: typeof open === 'function' ? open(s.commandPaletteOpen) : open,
    })),
  setErrorBanner: (errorBanner) => set({ errorBanner }),
  setIsDraggingFile: (isDraggingFile) => set({ isDraggingFile }),
  setConfirmDownload: (confirmDownload) => set({ confirmDownload }),
  setChannelAddress: (channelAddress) => set({ channelAddress }),
  setChannelType: (channelType) => set({ channelType }),
  setSamplePeriod: (samplePeriod) => set({ samplePeriod }),
  setScopeTrackMode: (scopeTrackMode) => {
    try {
      localStorage.setItem(STORAGE_SCOPE_TRACK_MODE_KEY, scopeTrackMode);
    } catch {
      // ignore storage quota
    }
    set({ scopeTrackMode });
  },
  toggleScopeTrackMode: () =>
    set((s) => {
      const next: ScopeTrackMode = s.scopeTrackMode === 'overlay' ? 'split' : 'overlay';
      try {
        localStorage.setItem(STORAGE_SCOPE_TRACK_MODE_KEY, next);
      } catch {
        // ignore storage quota
      }
      return { scopeTrackMode: next };
    }),
  setTerminalChannel: (terminalChannel) => set({ terminalChannel }),
  setTerminalPeriod: (terminalPeriod) => set({ terminalPeriod }),
}));
