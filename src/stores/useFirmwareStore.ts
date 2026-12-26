// SPDX-License-Identifier: BSD-3-Clause
import { sourceIndex, sourceVersion } from '../engine/sourceIndex';
import { sourcePath } from '../engine/sourcePaths';
import { targetProfile } from '../engine/targetProfile';
import { create } from 'zustand';
import {
  CmsisPackSummary,
  CodeViewMode,
  ParsedElfImage,
  PeripheralDef,
  RiscvIsaExtensions,
  SourceFile,
  SourcePathRule,
} from '../types/debugger';
import { autoRiscvSubset, riscvSubsetPresets, targetRiscvSubset } from '../engine/riscvIsa';
import { useSessionStore } from './useSessionStore';
import { emptyElf } from '../engine/workbenchSnapshot';
import { ParsedFlmAlgorithm } from '../engine/flashProgrammer';
import { DecodedCrashDump } from '../engine/crashDump';
import type { HpmXpiOverrides } from '../engine/hpmXpiLoader';
import { inspectFirmware } from '../engine/hardwareSession';
import { extractElfFlashSegments, FlashSegment } from '../engine/flashProgrammer';

export interface CustomSvdState {
  deviceName: string;
  peripherals: PeripheralDef[];
}

export interface DownloadPlan {
  segments?: FlashSegment[];
  main?: number;
  kind?: string;
  label?: string;
  detail?: string;
  error?: string;
}

export function computeActiveSourceFiles(
  elf: ParsedElfImage,
  localSourceFiles: SourceFile[],
  pathRules: SourcePathRule[]
): SourceFile[] {
  if (!localSourceFiles.length) return elf.sourceFiles;
  const { entries, mapped } = sourceIndex(elf, pathRules);

  // A mounted directory includes its root name. Match the longest unique
  // path suffix on both sides, never merge unrelated files named main.c.
  function suffixIndex(paths: string[]) {
    const index = new Map<string, string | null>();
    for (const path of paths) {
      const parts = path.split('/');
      for (let i = 0; i < parts.length; i++) {
        const suffix = parts.slice(i).join('/');
        index.set(suffix, index.has(suffix) ? null : path);
      }
    }
    return index;
  }
  const local = suffixIndex(localSourceFiles.map(f => sourcePath(f.path || f.name)));
  const remote = localSourceFiles.some(f => !f.fromDwarf) ? suffixIndex([...entries.keys()]) : new Map<string, string>();
  return localSourceFiles.map(file => {
    const path = sourcePath(file.path || file.name);
    const parts = path.split('/');
    const cached = mapped.get(file);
    if (cached) return cached;
    let entry = entries.get(path);
    for (let i = 0; !file.fromDwarf && !entry && i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      const match = remote.get(suffix);
      if (match && local.get(suffix) === path) entry = entries.get(match);
    }
    if (!entry) return file;
    const lines = entry.lines;
    const result = {
      ...file,
      version: sourceVersion(file, elf, entry.original),
      lines: file.lines.map(ln => {
        const addresses = lines.get(ln.line);
        return addresses ? { ...ln, addresses: [...new Set(addresses)].sort((a, b) => a - b) } : ln;
      }),
    };
    if (file.fromDwarf) mapped.set(file, result);
    return result;
  });
}

export function computeDownloadPlan(
  elf: ParsedElfImage,
  selectedChipId: string,
  importFailed: boolean,
  isParsingElf: boolean,
  offlineCrashDump: DecodedCrashDump | null,
  xpiOverrides?: HpmXpiOverrides
): DownloadPlan | null {
  if (!selectedChipId || !elf.fileSize || importFailed || isParsingElf || offlineCrashDump) return null;
  try {
    const profile = targetProfile(selectedChipId);
    if (profile.wch || profile.memory || profile.cortexM || profile.cortexEngine) {
      const image = inspectFirmware(elf, selectedChipId, xpiOverrides);
      const ranges = image.ranges.map(
        ({ start, end }) =>
          '0x' + start.toString(16).padStart(8, '0') + '–0x' + (end - 1).toString(16).padStart(8, '0')
      );
      return {
        segments: image.segments,
        main: image.main,
        kind: image.kind,
        label: image.kind === 'ram' ? 'RAM' : image.kind === 'flash_xip' ? 'Flash XIP' : 'Flash',
        detail: ranges.join(' · ') + ' · ' + image.bytes + ' B',
      };
    }
    return {
      segments: extractElfFlashSegments(elf, selectedChipId),
      main: undefined,
      kind: 'other',
    };
  } catch (err) {
    return { error: String(err) };
  }
}

interface FirmwareState {
  elf: ParsedElfImage;
  diskElfPending: boolean;
  isParsingElf: boolean;
  importFailed: boolean;
  localSourceFiles: SourceFile[];
  codeViewMode: CodeViewMode;
  autoSplitSource: boolean;
  selectedSourcePath: string | null;
  openSourcePaths: string[];
  pathRules: SourcePathRule[];
  missingPaths: ReadonlySet<string>;
  customSvd: CustomSvdState | null;
  loadedFlm: ParsedFlmAlgorithm | null;
  loadedPack: CmsisPackSummary | null;
  activePresetId: string;
  riscvSubset: RiscvIsaExtensions;
  offlineCrashDump: DecodedCrashDump | null;

  setElf: (elf: ParsedElfImage) => void;
  setIsParsingElf: (v: boolean) => void;
  setImportFailed: (v: boolean) => void;
  setLocalSourceFiles: (files: SourceFile[]) => void;
  setCodeViewMode: (mode: CodeViewMode | ((prev: CodeViewMode) => CodeViewMode)) => void;
  setSelectedSourcePath: (path: string | null | ((prev: string | null) => string | null)) => void;
  setOpenSourcePaths: (paths: string[] | ((prev: string[]) => string[])) => void;
  setPathRules: (rules: SourcePathRule[] | ((prev: SourcePathRule[]) => SourcePathRule[])) => void;
  setCustomSvd: (
    svd: CustomSvdState | null | ((prev: CustomSvdState | null) => CustomSvdState | null)
  ) => void;
  setLoadedFlm: (flm: ParsedFlmAlgorithm | null) => void;
  setLoadedPack: (pack: CmsisPackSummary | null) => void;
  setRiscvPreset: (presetId: string) => void;
  toggleRiscvExtension: (key: keyof RiscvIsaExtensions) => void;
  setOfflineCrashDump: (dump: DecodedCrashDump | null) => void;
}

function autoIsa(elf: ParsedElfImage, mode: 'auto' | 'strict' = 'auto') {
  const chipId = useSessionStore.getState().selectedChipId;
  return {
    activePresetId: mode,
    riscvSubset: mode === 'strict' ? targetRiscvSubset(chipId) : autoRiscvSubset(elf, chipId),
  };
}

export const useFirmwareStore = create<FirmwareState>((set) => ({
  elf: emptyElf,
  diskElfPending: false,
  isParsingElf: false,
  importFailed: false,
  localSourceFiles: [],
  codeViewMode: 'disassembly',
  autoSplitSource: true,
  selectedSourcePath: null,
  openSourcePaths: [],
  pathRules: [],
  missingPaths: new Set(),
  customSvd: null,
  loadedFlm: null,
  loadedPack: null,
  ...autoIsa(emptyElf),
  offlineCrashDump: null,

  setElf: (elf) => set({ elf, missingPaths: new Set(), diskElfPending:false, ...autoIsa(elf) }),
  setIsParsingElf: (isParsingElf) => set({ isParsingElf }),
  setImportFailed: (importFailed) => set({ importFailed }),
  setLocalSourceFiles: (localSourceFiles) => set({ localSourceFiles }),
  setCodeViewMode: (mode) =>
    set((s) => ({ codeViewMode: typeof mode === 'function' ? mode(s.codeViewMode) : mode })),
  setSelectedSourcePath: (path) =>
    set((s) => ({
      selectedSourcePath: typeof path === 'function' ? path(s.selectedSourcePath) : path,
    })),
  setOpenSourcePaths: (paths) =>
    set((s) => ({
      openSourcePaths: typeof paths === 'function' ? paths(s.openSourcePaths) : paths,
    })),
  setPathRules: (rules) =>
    set(s => {
      const pathRules = typeof rules === 'function' ? rules(s.pathRules) : rules;
      const stale = new Set(s.localSourceFiles.filter(f => f.fromDwarf).map(f => f.path));
      if (!stale.size) return { pathRules, missingPaths: new Set<string>() };
      return {
        pathRules, missingPaths: new Set<string>(),
        localSourceFiles: s.localSourceFiles.filter(f => !f.fromDwarf),
        openSourcePaths: s.openSourcePaths.filter(path => !stale.has(path)),
        selectedSourcePath: s.selectedSourcePath && stale.has(s.selectedSourcePath) ? null : s.selectedSourcePath,
      };
    }),
  setCustomSvd: (svd) =>
    set((s) => ({ customSvd: typeof svd === 'function' ? svd(s.customSvd) : svd })),
  setLoadedFlm: (loadedFlm) => set({ loadedFlm }),
  setLoadedPack: (loadedPack) => set({ loadedPack }),
  setRiscvPreset: (activePresetId) => set((s) => {
    if (activePresetId === 'auto' || activePresetId === 'strict') return autoIsa(s.elf, activePresetId);
    const preset = riscvSubsetPresets().find(p => p.id === activePresetId);
    return preset ? { activePresetId, riscvSubset: { ...preset.extensions } } : s;
  }),
  toggleRiscvExtension: (key) =>
    set((s) => ({
      riscvSubset: {
        ...s.riscvSubset,
        [key]: key === 'I' ? true : !s.riscvSubset[key],
      },
      activePresetId: 'custom',
    })),
  setOfflineCrashDump: (offlineCrashDump) => set({ offlineCrashDump }),
}));

useSessionStore.subscribe((next, prev) => {
  if (next.selectedChipId === prev.selectedChipId) return;
  const fw = useFirmwareStore.getState();
  if (fw.activePresetId === 'auto' || fw.activePresetId === 'strict') fw.setRiscvPreset(fw.activePresetId);
});
