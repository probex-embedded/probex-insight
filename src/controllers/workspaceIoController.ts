// SPDX-License-Identifier: BSD-3-Clause
import { hasFlashRun } from './flashPointController';
import { channelDisplay } from '../engine/scopeDisplay';
import { asyncCallback } from '../engine/asyncCallback';
import { breakpointSources } from '../engine/sourceBreakpoints';
import { sourceIndex } from '../engine/sourceIndex';
import { sourceText } from '../engine/sourceText';
import { targetProfile } from '../engine/targetProfile';
import { supportedTarget, supportedImage } from '../engine/platform';
import {
  Breakpoint,
  CodeViewMode,
  ParsedElfImage,
  RttLogEntry,
  SourceFile,
  WatchVariable,
  Watchpoint,
  WorkspaceProfile,
} from '../types/debugger';
import { pickFiles, readSelected, versions, StableChanges, type DiskFile, type PickKind } from '../engine/workspaceFiles';
import {
  clearBrowserSourceRoots,
  collectSampleFilesFromDirectory,
  pickBrowserDirectoryRoot,
  readBrowserDwarfSource,
  registerBrowserFileList,
  supportsDirectoryPicker,
} from '../engine/browserSourceFs';
import { sourceCandidates } from '../engine/sourcePaths';
import { cacheEnabled, disableCache, enableCache, cachedSources, lastImage, profileKey, readProfile, sameBuildFamily, saveFiles, workspaceKey, type WorkspaceView } from '../engine/workspaceCache';
import { finishElf } from '../engine/nativeDebug';
import { parseElfAsync } from '../engine/elfAsyncLoader';
import { parseCmsisSvdXml } from '../engine/svdParser';
import { parseCmsisFlm } from '../engine/flashProgrammer';
import { loadCmsisPackArchive } from '../engine/cmsisPackLoader';
import {
  parseProjectWorkspaceJson,
  relocateBreakpointsOnElf,
  relocateWatchpointsOnElf,
  relocateWatchVariablesOnElf,
} from '../engine/projectWorkspace';
import {
  buildCrashDumpBundle,
  downloadCrashDump,
  parseCrashDumpJson,
} from '../engine/crashDump';
import { telemetryBus } from '../services/telemetryBus';
import { computeActiveSourceFiles, useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { appendRttInfo, cancelTaskRefresh, syncHardwareSnapshotOnHalt } from './debugExecutionController';
import { cancelExternalDownload, probeEntryBusy, updateProbexWsUrl } from './probeSessionController';
import { dockController } from '../workbench/dockController';

const ALLOWED_SOURCE_EXT =
  /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|s|asm|ld|lds|icf|rs|py|txt|md|cmake|mk|json|yaml|yml|cfg|ini|toml|sh|Makefile)$/i;
const IGNORED_PATH_SEGMENTS =
  /(^|\/)(\.git|node_modules|target|__pycache__|\.vscode|\.idea|dist|out)(\/|$)/i;

export function findRttSymbolAddress(elf: ParsedElfImage): {
  addr: number;
  autoDiscovered: boolean;
} {
  const rttSym = elf.symbols.find(
    (s) => s.name === '_SEGGER_RTT' || s.name === 'SEGGER_RTT' || s.name === '_segger_rtt'
  );
  if (rttSym && rttSym.value > 0) {
    return { addr: rttSym.value >>> 0, autoDiscovered: true };
  }
  return {
    addr: elf.header.architecture === 'RISCV_RV32' ? 0x80001000 : 0x20001000,
    autoDiscovered: false,
  };
}

export function loadElfImage(nextElf: ParsedElfImage, opts?: { pointSources?: Map<string, SourceFile>; preserveSession?: boolean; saved?: WorkspaceView; files?: SourceFile[] }): void {
  const fw = useFirmwareStore.getState();
  const dbg = useDebugStore.getState();
  const sess = useSessionStore.getState();
  const ui = useUiStore.getState();

  if (hasFlashRun(telemetryBus.probexClient)) throw Error('Halt before replacing ELF');
  if (!supportedImage(nextElf)) throw Error('当前版本不支持此 ELF 架构或格式');
  const prevArch = fw.elf.header.architecture;
  const prevBps = dbg.breakpoints.filter(b => !b.temporary);
  const prevWps = dbg.watchpoints;
  const prevWatchVars = dbg.snapshot.watchVariables.map(workspaceWatch);
  const shouldRelocateCurrent =
    Boolean(opts?.preserveSession) && prevArch === nextElf.header.architecture;

  const live = !!telemetryBus.probexClient?.getSession()?.activeTransport;
  if (!live) dbg.setStatus('halted');
  cancelTaskRefresh();
  useDebugStore.setState({ selectedFrame: null });
  ui.setErrorBanner(null);
  dbg.setHardwareFaultReport(null);
  dbg.setHardwareCallStack(null);
  dbg.setHardwareRtosSnapshot(null);
  dbg.setHardwareMemorySlice(null);
  cancelExternalDownload();

  telemetryBus.pcSampleCounts.clear();
  dbg.bumpProfilingVersion();
  telemetryBus.coverageMap.clear();
  dbg.bumpCoverageVersion();
  dbg.setTraceHistory([]);

  const saved = opts?.saved;
  if (!shouldRelocateCurrent) {
    useFirmwareStore.setState({
      localSourceFiles: !fw.elf.fileSize && fw.localSourceFiles.length ? fw.localSourceFiles : opts?.files ?? [],
      pathRules: [], selectedSourcePath: null, openSourcePaths: [],
      codeViewMode: 'disassembly',
      // A saved Source view predating responsive layouts is a user choice.
      autoSplitSource: saved?.autoSplitSource ?? (saved?.mode !== 'source'),
    });
  }

  if (shouldRelocateCurrent && fw.localSourceFiles.some(f => f.fromDwarf)) {
    fw.setLocalSourceFiles(fw.localSourceFiles.filter(f => !f.fromDwarf));
  }
  const cache = telemetryBus.resetSnapshotCache(nextElf);
  telemetryBus.resetScope();
  if (live) {
    cache.adoptStop(dbg.snapshot);
  } else {
    telemetryBus.bpHwSlotMap.clear();
    telemetryBus.bpExtraSlots.clear();
    telemetryBus.bpHwSlotCounter = 1;
  }

  const rttDiscovery = findRttSymbolAddress(nextElf);
  sess.setRttCtrlAddr(rttDiscovery.addr, rttDiscovery.autoDiscovered);
  sess.setRttAutoPoll(rttDiscovery.autoDiscovered);
  ui.setTerminalChannel(0);

  fw.setElf(nextElf);
  let nextSnap = cache.getSnapshot();
  dbg.setSamples([]);
  const nextLogs: RttLogEntry[] = [];
  telemetryBus.traceArchive = null;
  dbg.bumpTraceVersion();
  dbg.setInspectedTaskId(null);
  const main = nextElf.symbols.find(s => s.name === 'main')?.value;
  dbg.setFocusAddress(fw.offlineCrashDump?.bundle.pc ?? (live ? nextSnap.pc : (main ?? nextSnap.pc)));
  if (!shouldRelocateCurrent) dbg.setMemoryFocusAddr(null);

  if (live) {
    // Keep physical points bound to their installed addresses. A symbol-only
    // change must not reprogram the target or lose the comparator handles.
    for (const w of prevWatchVars) nextSnap = cache.restoreWatch(w);
  } else if (shouldRelocateCurrent) {
    const bpRes = relocateBreakpointsOnElf(prevBps, nextElf, fw.elf.workspaceKey !== nextElf.workspaceKey, opts?.pointSources);
    if (bpRes.unresolvedCount && fw.elf.workspaceKey !== nextElf.workspaceKey)
      ui.setErrorBanner(`有 ${bpRes.unresolvedCount} 个断点无法定位，已停用，请检查断点列表。`);
    const wpRes = relocateWatchpointsOnElf(prevWps, nextElf);
    const wvRes = relocateWatchVariablesOnElf(prevWatchVars, nextElf);

    dbg.setBreakpoints(bpRes.breakpoints);
    dbg.setWatchpoints(wpRes.watchpoints);
    for (const wv of wvRes.watchVariables) {
      nextSnap = cache.restoreWatch(wv);
    }

    nextLogs.push({
      id: Date.now() + telemetryBus.rttSeq++,
      timestampMs: nextSnap.elapsedMs,
      channel: 'RTT0',
      level: 'INFO',
      message: `[ELF 重加载] ${nextElf.fileName}: 保留现场并重定位 ${bpRes.breakpoints.length} 个断点 (移动 ${bpRes.relocatedCount})、${wvRes.watchVariables.length} 个 Watch 变量 (移动 ${wvRes.relocatedCount})`,
    });
  } else {
    dbg.setBreakpoints([]);
    dbg.setWatchpoints([]);

    try {
      if (saved) {
        if (Array.isArray(saved.watchVariables)) {
          for (const w of saved.watchVariables) {
            if (typeof w?.name === 'string' && Number.isInteger(w.address) && w.address >= 0 &&
                w.address <= 0xffffffff && ['i8','u8','i16','u16','i32','u32','f32','f64','hex32'].includes(w.type)) nextSnap = cache.restoreWatch(w);
          }
        }
        if (Number.isInteger(saved.memory) && saved.memory! >= 0 && saved.memory! <= 0xffffffff)
          dbg.setMemoryFocusAddr(saved.memory!);
        if (saved.layout && Object.values(saved.layout).every(Number.isFinite)) ui.setPanelLayout(saved.layout);
        if (Array.isArray(saved.breakpoints) && saved.breakpoints.length > 0) {
          const hydrated: Breakpoint[] = saved.breakpoints.map((b, i) => ({
            id: `bp-restored-${i}-${b.address.toString(16)}`,
            address: b.address >>> 0,
            enabled: b.enabled !== false,
            hitCount: 0,
            symbolName: b.symbolName,
            symbolOffset: b.symbolOffset,
            sourceLocation: b.sourceLocation, sourceAnchor: b.sourceAnchor,
            condition: b.condition,
            hitCondition: b.hitCondition,
            logMessage: b.logMessage,
            type: b.type === 'Auto' || b.type === 'SW' ? b.type : 'HW',
          }));
          dbg.setBreakpoints(relocateBreakpointsOnElf(hydrated, nextElf).breakpoints);
        }
        if (Array.isArray(saved.watchpoints) && saved.watchpoints.length > 0) {
          const hydratedWps: Watchpoint[] = saved.watchpoints.slice(0, 4).map((w, i) => ({
            id: `wp-restored-${i}-${w.address.toString(16)}`,
            address: w.address >>> 0,
            size: w.size,
            access: w.access,
            enabled: w.enabled !== false,
            label: w.label,
            slot: i,
          }));
          dbg.setWatchpoints(relocateWatchpointsOnElf(hydratedWps, nextElf).watchpoints);
        }
        if (
          typeof saved.rttCtrlAddr === 'number' &&
          saved.rttCtrlAddr > 0 &&
          !rttDiscovery.autoDiscovered
        ) {
          sess.setRttCtrlAddr(saved.rttCtrlAddr >>> 0);
        }
        if (Array.isArray(saved.pathRules)) {
          fw.setPathRules(saved.pathRules);
        }
      }
    } catch {
      // ignore corrupted profile
    }
  }

  dbg.setSnapshot(nextSnap);
  if (!live) dbg.setRttLogs(nextLogs);

  if (saved) {
    const state = useFirmwareStore.getState();
    const files = computeActiveSourceFiles(nextElf, state.localSourceFiles, state.pathRules);
    const paths = files.map(f => f.path || f.name);
    const indexed = sourceIndex(nextElf, state.pathRules);
    const reopen = saved.selected ? indexed.entries.get(saved.selected) : undefined;
    if (reopen && saved.selected && !paths.includes(saved.selected)) paths.unshift(saved.selected);
    const tabs = Array.isArray(saved.tabs) ? saved.tabs.filter(key => paths.includes(key)) : [];
    const selected = saved.selected && paths.includes(saved.selected) ? saved.selected : tabs[0] ?? paths[0] ?? null;
    const mode = saved.mode && ['mixed','source','split','disassembly'].includes(saved.mode) ? saved.mode : 'disassembly';
    useFirmwareStore.setState({ selectedSourcePath: selected, openSourcePaths: tabs,
      codeViewMode: !selected && (mode === 'source' || mode === 'split') ? 'disassembly' : mode });
    const first = files.find(f => (f.path || f.name) === selected)?.lines.find(l => l.addresses.length);
    if (!live && reopen && selected === saved.selected) dbg.setFocusAddress(reopen.first);
    else if (!live && first) dbg.setFocusAddress(first.addresses[0]!);
  } else if (!shouldRelocateCurrent && !nextElf.sourceFiles.length && !fw.localSourceFiles.length) {
    fw.setCodeViewMode((prev) => (prev === 'source' ? 'source' : 'disassembly'));
  }
}

export async function loadElfFile(file: File & {disk?: DiskFile}, expectedKey?: string, rebuild = false,
  verifyAttachedSwitch?: () => Promise<void>): Promise<void> {
  if (useSessionStore.getState().isFlashing) return;
  // Flush edits before switching images, even inside the debounce window.
  if (useFirmwareStore.getState().elf.workspaceKey) {
    void saveWorkspace().catch(err => useUiStore.getState().setErrorBanner(String(err)));
  }
  const seq = ++telemetryBus.importSeq;
  useUiStore.getState().setConfirmDownload(null);
  useSessionStore.getState().setFlashProgress(null);
  useFirmwareStore.getState().setIsParsingElf(true);
  useFirmwareStore.getState().setImportFailed(true);

  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const key = await workspaceKey(file.name, bytes).catch(() => undefined);
    if (expectedKey && key !== expectedKey) throw Error('ELF 缓存校验失败，请重新打开文件');
    const parsed = await parseElfAsync(bytes, file.name);
    if (!supportedImage(parsed)) {
      await finishElf(parsed.nativeImageId ?? parsed.wasmImageId, false);
      throw Error('当前版本不支持此 ELF 架构或格式');
    }
    parsed.disk = file.disk;
    if (!expectedKey) parsed.modified = file.lastModified;
    if (rebuild && ((!verifyAttachedSwitch && busyTarget()) || parsed.header.architecture !== useFirmwareStore.getState().elf.header.architecture)) {
      await finishElf(parsed.nativeImageId ?? parsed.wasmImageId, false);
      throw Error('目标状态或 ELF 架构改变，请重新打开 ELF');
    }
    parsed.restoredFromCache = !!expectedKey;
    parsed.workspaceKey = key;
    const stored = key && import.meta.env?.VITE_NO_WORKSPACE !== '1' ? readProfile(key, parsed) : undefined;
    const saved = stored?.selectedChipId && !supportedTarget(stored.selectedChipId) ? undefined : stored;
    const files = key && !rebuild ? await cachedSources(key).catch(() => []) : [];
    try {
      // Disk rebuilds still require a disconnected target. An explicitly approved
      // RAM switch must revalidate the hardware stop after parsing, before activation.
      if (verifyAttachedSwitch) await verifyAttachedSwitch();
      const c = telemetryBus.probexClient;
      if (seq === telemetryBus.importSeq && c?.getSession()?.streaming) await c.stopPeriodicSampling();
    } catch (error) {
      await finishElf(parsed.nativeImageId ?? parsed.wasmImageId, false);
      throw error;
    }
    await finishElf(parsed.nativeImageId ?? parsed.wasmImageId, seq === telemetryBus.importSeq);
    if (seq !== telemetryBus.importSeq) return;
    const old = useFirmwareStore.getState().elf;
    const preserveSession = rebuild || (!!key && old.workspaceKey === key) || (!saved && sameBuildFamily(old, parsed));

    const pointSources = preserveSession && old.workspaceKey !== parsed.workspaceKey
      ? await breakpointSources(parsed, useDebugStore.getState().breakpoints, useFirmwareStore.getState().pathRules)
      : undefined;
    if (seq !== telemetryBus.importSeq) return;
    loadElfImage(parsed, { pointSources, preserveSession, saved: preserveSession ? undefined : saved, files });
    useUiStore.setState({ diskNotice: null });
    if (key) dockController.bindWorkspace(key, preserveSession);
    useFirmwareStore.getState().setImportFailed(false);
  } catch (err) {
    if (seq !== telemetryBus.importSeq) return;
    const msg = err instanceof Error ? err.message : 'ELF 文件解析失败。';
    useUiStore.getState().setErrorBanner(msg);
  } finally {
    if (seq === telemetryBus.importSeq) useFirmwareStore.getState().setIsParsingElf(false);
  }
}

export function selectSourceFile(path: string, mode: CodeViewMode = 'source'): void {
  const fw = useFirmwareStore.getState();
  fw.setSelectedSourcePath(path);
  fw.setOpenSourcePaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
  fw.setCodeViewMode(mode);
}

export function closeSourceTab(path: string): void {
  const fw = useFirmwareStore.getState();
  fw.setOpenSourcePaths((prev) => {
    const next = prev.filter((p) => p !== path);
    fw.setSelectedSourcePath((curr) => (curr !== path ? curr : next[next.length - 1] ?? null));
    return next;
  });
}

export async function mountLocalFolder(fileList: FileList | File[], mode: CodeViewMode = 'source', append = false, refresh = false): Promise<void> {
  const before = useFirmwareStore.getState();
  const rawList = Array.from(fileList);
  const isBrowserFolder =
    !refresh &&
    !append &&
    !before.elf.nativeImageId &&
    rawList.some((f) => Boolean((f as File & { webkitRelativePath?: string }).webkitRelativePath));
  if (isBrowserFolder) {
    registerBrowserFileList(rawList);
    useFirmwareStore.setState({ missingPaths: new Set() });
  }
  const names = new Set(before.elf.dwarfStats?.files.map(path => path.split(/[\\/]/).pop()));
  const candidates = rawList
    .filter((f) => {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      if (IGNORED_PATH_SEGMENTS.test(rel)) return false;
      if (f.size > 512 * 1024) return false;
      return ALLOWED_SOURCE_EXT.test(f.name) || f.name === 'Makefile' || f.name === 'CMakeLists.txt';
    })
    .sort((a, b) => Number(names.has(b.name)) - Number(names.has(a.name)))
    .slice(0, 300);

  if (candidates.length === 0) {
    useUiStore
      .getState()
      .setErrorBanner('所选目录中未发现可读取的源码文件（支持 .c/.h/.cpp/.s/.ld/.rs/.txt 等文本源码）。');
    return;
  }

  const loaded: SourceFile[] = [];
  for (const file of candidates) {
    try {
      const source = await sourceText(file);
      if (refresh) source.fromDwarf = before.localSourceFiles.find(f => f.disk?.id === source.disk?.id)?.fromDwarf;
      loaded.push(source);
    } catch {
      // ignore unreadable files
    }
  }

  if (refresh) {
    const fw = useFirmwareStore.getState();
    if (busyTarget() || before.elf !== fw.elf || before.localSourceFiles !== fw.localSourceFiles) return;
    fw.setLocalSourceFiles(fw.localSourceFiles.map(old => loaded.find(f => f.disk?.id === old.disk?.id) ?? old));
    return;
  }
  if (loaded.length > 0) {
    useUiStore.getState().setErrorBanner(null);
    const fw = useFirmwareStore.getState();
    const files = append ? [...fw.localSourceFiles.filter(f => !loaded.some(l => l.path === f.path)), ...loaded] : loaded;
    fw.setLocalSourceFiles(files);
    const mapped = computeActiveSourceFiles(fw.elf, files, fw.pathRules);
    const dbg = useDebugStore.getState();
    const target = dbg.focusAddress ?? dbg.snapshot.pc;
    const main = fw.elf.symbols.find(s => s.name === 'main')?.value;
    const owner = (address?: number) => address === undefined ? undefined :
      mapped.find(f => f.lines.some(l => l.addresses.includes(address)));
    const preferred = owner(target) ?? owner(main) ??
      mapped.find(f => f.language === 'c' && f.lines.some(l => l.addresses.length)) ??
      loaded.find(f => f.language === 'c') ?? loaded[0];
    if (!preferred) return;
    if (!owner(target)) {
      const address = owner(main) ? main : preferred.lines.find(l => l.addresses.length)?.addresses[0];
      if (address !== undefined) dbg.setFocusAddress(address);
    }
    const firstPath = preferred.path || preferred.name;
    if (!append) fw.setOpenSourcePaths([]);
    selectSourceFile(firstPath, mode);
    dockController.openOrFocusPanel('code-disasm');
  } else {
    useUiStore.getState().setErrorBanner('无法读取选中的源码文件。');
  }
}

export function clearLocalFolder(): void {
  clearBrowserSourceRoots();
  const fw = useFirmwareStore.getState();
  useFirmwareStore.setState({ missingPaths: new Set() });
  fw.setLocalSourceFiles([]);
  const first = fw.elf.sourceFiles[0];
  if (first) {
    const firstPath = first.path || first.name;
    fw.setSelectedSourcePath(firstPath);
    fw.setOpenSourcePaths([firstPath]);
  } else {
    fw.setSelectedSourcePath(null);
    fw.setOpenSourcePaths([]);
    fw.setCodeViewMode('disassembly');
  }
}

export function addPathRule(fromPrefix: string, toPrefix: string): void {
  const cleanFrom = fromPrefix.trim();
  if (!cleanFrom) return;
  useFirmwareStore.getState().setPathRules((prev) => [
    ...prev.filter(r => r.fromPrefix !== cleanFrom),
    { id: `pr-${Date.now()}-${prev.length}`, fromPrefix: cleanFrom, toPrefix: toPrefix.trim() },
  ]);
}

export function removePathRule(id: string): void {
  useFirmwareStore.getState().setPathRules((prev) => prev.filter((r) => r.id !== id));
}

export const SVD_FILE_PATTERN = /\.(svd|xml)$/i;

export async function importSvdFile(file: File): Promise<void> {
  if (!SVD_FILE_PATTERN.test(file.name)) {
    useUiStore.getState().setErrorBanner(`不支持的文件类型：${file.name}。请选择 .svd 或 .xml 文件。`);
    return;
  }
  try {
    const xmlText = await file.text();
    const parsed = parseCmsisSvdXml(xmlText);
    useFirmwareStore.getState().setCustomSvd({
      deviceName: parsed.deviceName,
      peripherals: parsed.peripherals,
    });
    useUiStore.getState().setErrorBanner(null);
    appendRttInfo(
      `Loaded CMSIS-SVD ${parsed.deviceName} (${parsed.peripherals.length} peripherals)`
    );
  } catch (err) {
    useUiStore.getState().setErrorBanner(err instanceof Error ? err.message : 'SVD 文件解析失败。');
  }
}

export async function loadFlmFile(file: File): Promise<void> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const flm = parseCmsisFlm(bytes, file.name);
    useFirmwareStore.getState().setLoadedFlm(flm);
    useUiStore.getState().setErrorBanner(null);
    appendRttInfo(
      `Loaded CMSIS-FLM ${flm.deviceName} · Page ${flm.szPage}B · Code ${flm.codeBlob.byteLength}B`
    );
  } catch (err) {
    useUiStore
      .getState()
      .setErrorBanner(err instanceof Error ? err.message : 'CMSIS .FLM 文件解析失败。');
  }
}

export async function loadCmsisPack(file: File): Promise<void> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const loaded = await loadCmsisPackArchive(bytes, file.name);
    const fw = useFirmwareStore.getState();
    fw.setLoadedPack(loaded.summary);
    if (loaded.svd) {
      fw.setCustomSvd({
        deviceName: loaded.svd.deviceName,
        peripherals: loaded.svd.peripherals,
      });
    }
    if (loaded.flm) {
      fw.setLoadedFlm(loaded.flm);
    }
    useUiStore.getState().setErrorBanner(null);
    appendRttInfo(
      `Loaded CMSIS-Pack ${loaded.summary.packName} v${loaded.summary.version} (${loaded.summary.svdPeripheralsCount} SVD peripherals${loaded.flm ? `, FLM ${loaded.flm.deviceName}` : ''})`
    );
  } catch (err) {
    useUiStore
      .getState()
      .setErrorBanner(err instanceof Error ? err.message : 'CMSIS .pack 解析失败。');
  }
}

function workspaceWatch(w: WatchVariable): WorkspaceProfile['watchVariables'][number] {
  return {
    ...channelDisplay(w),
    name: w.name, address: w.address >>> 0, type: w.type,
    plotEnabled: w.plotEnabled, haltOnly: w.haltOnly, typeName: w.typeName,
  };
}

export function buildCurrentWorkspaceProfile(): WorkspaceProfile {
  const fw = useFirmwareStore.getState();
  const sess = useSessionStore.getState();
  const dbg = useDebugStore.getState();
  const ui = useUiStore.getState();

  return {
    version: 2,
    format: 'probex-project',
    savedAt: new Date().toISOString(),
    elfFileName: fw.elf.fileName,
    architecture: fw.elf.header.architecture,
    selectedChipId: sess.selectedChipId,
    svdFileName: fw.customSvd?.deviceName,
    flmFileName: fw.loadedFlm?.fileName,
    rttCtrlAddr: sess.rttCtrlAddr,
    breakpoints: dbg.breakpoints.filter(b => !b.temporary).map((b) => ({
      address: b.address >>> 0,
      type: b.type,
      enabled: b.enabled,
      symbolName: b.symbolName,
      symbolOffset: b.symbolOffset,
      sourceLocation: b.sourceLocation, sourceAnchor: b.sourceAnchor,
      condition: b.condition,
      hitCondition: b.hitCondition,
      logMessage: b.logMessage,
    })),
    watchpoints: dbg.watchpoints.map((w) => ({
      address: w.address >>> 0,
      size: w.size,
      access: w.access,
      enabled: w.enabled,
      label: w.label,
    })),
    watchVariables: dbg.snapshot.watchVariables.map(workspaceWatch),
    pathRules: fw.pathRules,
    probexWsUrl: sess.probe.probexWsUrl,
    layout: ui.panelLayout,
  };
}

export async function restoreLastWorkspace() {
  try {
    const image = await lastImage();
    if (!image || telemetryBus.importSeq) return;
    if (!(image.bytes instanceof Uint8Array) || !image.key || typeof image.name !== 'string')
      throw Error('ELF 缓存校验失败，请重新打开文件');
    if (!telemetryBus.importSeq) await loadElfFile(new File([image.bytes as Uint8Array<ArrayBuffer>], image.name), image.key);
  } catch (err) { useUiStore.getState().setErrorBanner(String(err)); }
}

export async function saveWorkspace() {
  const fw = useFirmwareStore.getState();
  const key = fw.elf.workspaceKey;
  if (import.meta.env?.VITE_NO_WORKSPACE === '1' || !key || fw.isParsingElf || fw.importFailed || fw.offlineCrashDump) return;
  const session = useSessionStore.getState();
  const profile: WorkspaceView = {
    ...buildCurrentWorkspaceProfile(), tabs: fw.openSourcePaths, selected: fw.selectedSourcePath,
    mode: fw.codeViewMode, autoSplitSource: fw.autoSplitSource, memory: useDebugStore.getState().memoryFocusAddr,
    probe: session.selectedProbeSerial, attach: session.savedAttach,
  };
  localStorage.setItem(profileKey(key), JSON.stringify(profile));
  localStorage.setItem('probex.migrated.' + fw.elf.fileName, key);
  await saveFiles(key, fw.elf, fw.localSourceFiles);
}

export function exportProfile(): void {
  const profile = buildCurrentWorkspaceProfile();
  const blob = new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${profile.elfFileName.replace(/\.elf$/i, '')}.probex-proj`;
  a.click();
  URL.revokeObjectURL(url);
  appendRttInfo(
    `已导出工程文件 ${a.download} (${profile.breakpoints.length} BPs, ${profile.watchpoints.length} WPs, ${profile.watchVariables.length} Watch)`
  );
}

export async function importProfile(file: File): Promise<void> {
  if (hasFlashRun(telemetryBus.probexClient)) return useUiStore.getState().setErrorBanner('Halt before importing breakpoints');
  try {
    const parsed = parseProjectWorkspaceJson(await file.text());
    const fw = useFirmwareStore.getState();
    const sess = useSessionStore.getState();
    const dbg = useDebugStore.getState();
    const ui = useUiStore.getState();

    if (parsed.architecture !== 'RISCV_RV32' && parsed.architecture !== 'ARM_CORTEX_M') {
      throw Error('当前版本不支持此工程文件的架构');
    }
    if (fw.elf.fileSize > 0 && fw.elf.header.architecture !== parsed.architecture) {
      throw Error('工程文件架构与当前已加载 ELF 不一致');
    }
    if (typeof parsed.selectedChipId === 'string' && parsed.selectedChipId) {
      const target = supportedTarget(parsed.selectedChipId);
      if (!target) throw Error('工作区目标不在当前支持列表中');
      if (target.arch !== parsed.architecture) throw Error('工程文件目标架构与文件声明不一致');
      if (sess.probexSession?.activeTransport && parsed.selectedChipId !== sess.selectedChipId)
        throw Error('请先断开当前设备再导入其他目标的工作区');
      sess.setSelectedChipId(parsed.selectedChipId);
    }
    if (Array.isArray(parsed.pathRules)) {
      fw.setPathRules(parsed.pathRules);
    }
    if (typeof parsed.rttCtrlAddr === 'number' && parsed.rttCtrlAddr > 0) {
      sess.setRttCtrlAddr(parsed.rttCtrlAddr >>> 0, false);
    }
    if (typeof parsed.probexWsUrl === 'string' && parsed.probexWsUrl) {
      updateProbexWsUrl(parsed.probexWsUrl);
    }
    if (parsed.layout) {
      ui.setPanelLayout({
        leftWidth: Math.min(440, Math.max(190, parsed.layout.leftWidth || 256)),
        rightWidth: Math.min(540, Math.max(260, parsed.layout.rightWidth || 344)),
        bottomHeight: Math.min(480, Math.max(165, parsed.layout.bottomHeight || 242)),
      });
    }

    let relocatedBps = 0;
    let relocatedWvs = 0;
    if (Array.isArray(parsed.breakpoints)) {
      const rawBps: Breakpoint[] = parsed.breakpoints.map((b, i) => ({
        id: `bp-imp-${i}-${(b.address >>> 0).toString(16)}`,
        address: b.address >>> 0,
        // Importing another person's project cannot consent to NOR writes.
        enabled: b.enabled !== false && b.type !== 'SW' && b.type !== 'Auto',
        hitCount: 0,
        symbolName: b.symbolName,
        symbolOffset: b.symbolOffset,
        sourceLocation: b.sourceLocation, sourceAnchor: b.sourceAnchor,
        condition: b.condition,
        hitCondition: b.hitCondition,
        logMessage: b.logMessage,
        type: b.type === 'Auto' || b.type === 'SW' ? b.type : 'HW',
      }));
      const sources = await breakpointSources(fw.elf, rawBps, useFirmwareStore.getState().pathRules);
      if (fw.elf !== useFirmwareStore.getState().elf) throw Error('ELF 已切换，请重新导入工程');
      const bpRes = relocateBreakpointsOnElf(rawBps, fw.elf, false, sources);
      if (bpRes.unresolvedCount) ui.setErrorBanner(`有 ${bpRes.unresolvedCount} 个断点无法定位，已停用。`);
      relocatedBps = bpRes.relocatedCount;
      dbg.setBreakpoints(bpRes.breakpoints);
    }
    if (Array.isArray(parsed.watchpoints)) {
      const rawWps: Watchpoint[] = parsed.watchpoints.slice(0, 4).map((w, i) => ({
        id: `wp-imp-${i}-${(w.address >>> 0).toString(16)}`,
        address: w.address >>> 0,
        size: w.size,
        access: w.access,
        enabled: w.enabled !== false,
        label: w.label,
        slot: i,
      }));
      dbg.setWatchpoints(relocateWatchpointsOnElf(rawWps, fw.elf).watchpoints);
    }
    if (Array.isArray(parsed.watchVariables)) {
      const wvRes = relocateWatchVariablesOnElf(parsed.watchVariables, fw.elf);
      relocatedWvs = wvRes.relocatedCount;
      let lastSnap = telemetryBus.snapshotCache.getSnapshot();
      for (const wv of wvRes.watchVariables) {
        lastSnap = telemetryBus.snapshotCache.restoreWatch(wv);
      }
      dbg.setSnapshot(lastSnap);
    }
    ui.setErrorBanner(null);
    appendRttInfo(
      `已导入工程文件 ${file.name}（自动重定位 ${relocatedBps} 个断点、${relocatedWvs} 个 Watch 变量）`
    );
  } catch (err) {
    useUiStore
      .getState()
      .setErrorBanner(err instanceof Error ? err.message : '导入 .probex-proj 工程文件失败。');
  }
}

export function exportCrashDump(): void {
  const fw = useFirmwareStore.getState();
  const sess = useSessionStore.getState();
  const dbg = useDebugStore.getState();

  if (fw.offlineCrashDump) {
    // This is a copy of an existing capture, including its original identity and acquisition time.
    downloadCrashDump(fw.offlineCrashDump.bundle);
    return;
  }
  if (dbg.status === 'running' || dbg.status === 'uncertain' || !dbg.snapshot.registers.length) {
    useUiStore.getState().setErrorBanner('请先暂停目标并成功读取寄存器');
    return;
  }
  const activeRtos = dbg.hardwareRtosSnapshot ?? dbg.snapshot.rtos;
  const displayedStackFrames = dbg.hardwareCallStack?.length ? dbg.hardwareCallStack : dbg.snapshot.stackFrames;
  const displayedMemoryRegions = dbg.hardwareMemorySlice
    ? [dbg.hardwareMemorySlice, ...dbg.snapshot.memoryRegions] : dbg.snapshot.memoryRegions;
  const displayedPc = dbg.snapshot.pc;
  const activeFault = dbg.hardwareFaultReport ?? dbg.snapshot.fault;

  const bundle = buildCrashDumpBundle({
    elfFileName: fw.elf.fileName,
    architecture: fw.elf.header.architecture,
    chipId: sess.selectedChipId,
    pc: displayedPc,
    cycle: dbg.snapshot.cycle,
    registers: dbg.snapshot.registers,
    stackFrames: displayedStackFrames,
    fault: activeFault,
    rtos: activeRtos,
    watchVariables: dbg.snapshot.watchVariables,
    memoryRegions: displayedMemoryRegions,
    rttLogs: dbg.rttLogs,
    notes: activeFault.hasFault
      ? `${activeFault.exceptionName}${activeFault.rootCauses[0] ? `: ${activeFault.rootCauses[0].title}` : ''}`
      : `Captured at PC=0x${(displayedPc >>> 0).toString(16).padStart(8, '0')}`,
  });
  downloadCrashDump(bundle);
  appendRttInfo(
    `Exported .probex-dump snapshot (${bundle.registers.length} regs, ${bundle.memorySlices.length} RAM slices)`
  );
}

export async function exitCrashDump() {
  const fw = useFirmwareStore.getState();
  if (!fw.offlineCrashDump) return;
  const client = telemetryBus.probexClient;
  const transport = client?.getSession()?.activeTransport;
  const dbg = useDebugStore.getState();
  dbg.setInspectedTaskId(null);
  dbg.setFocusAddress(dbg.snapshot.pc);
  if (!client?.isConnected() || !transport) {
    fw.setOfflineCrashDump(null);
    return;
  }
  const epoch = ++telemetryBus.controlEpoch;
  dbg.setStatus('uncertain');
  fw.setOfflineCrashDump(null);
  const current = () => client === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch &&
    client.getSession()?.activeTransport === transport && !useFirmwareStore.getState().offlineCrashDump &&
    !useSessionStore.getState().gdbServerStatus.clientConnected;
  if (!current()) return;
  telemetryBus.controlPending++;
  try {
    const stop = await client.pollTargetHalted();
    if (!current()) return;
    if (stop.halted && !await syncHardwareSnapshotOnHalt(client, stop.pc)) return;
    if (current()) dbg.setStatus(stop.halted ? 'halted' : 'running');
  } catch (err) {
    if (current()) useUiStore.getState().setErrorBanner(String(err));
  } finally {
    telemetryBus.controlPending--;
  }
}

export async function importCrashDump(file: File): Promise<void> {
  try {
    const decoded = parseCrashDumpJson(await file.text());
    const chip = decoded.bundle.chipId;
    const target = supportedTarget(chip);
    if (decoded.bundle.architecture !== 'RISCV_RV32' || (chip && (!target || !targetProfile(target.id).memory)))
      throw Error('当前版本仅支持 HPMicro RV32 快照');
    const session = useSessionStore.getState();
    if (session.isFlashing || session.gdbServerStatus.running || session.probexSession?.streaming ||
        telemetryBus.executingStep || telemetryBus.controlPending || probeEntryBusy.getState() ||
        hasFlashRun(telemetryBus.probexClient) || useFirmwareStore.getState().isParsingElf)
      throw Error('请先结束调试操作、采样或 GDB 服务，再进入离线复盘');
    cancelExternalDownload();
    telemetryBus.controlEpoch++;
    cancelTaskRefresh();
    useUiStore.getState().setConfirmDownload(null);
    useFirmwareStore.getState().setOfflineCrashDump(decoded);
    useDebugStore.getState().setInspectedTaskId(null);
    useDebugStore.getState().setFocusAddress(decoded.bundle.pc >>> 0);

    if (decoded.bundle.fault.hasFault) {
      useUiStore.getState().setActiveView('fault-inspector');
      dockController.switchPerspective('post-mortem');
      dockController.openOrFocusPanel('fault-inspector');
    }
    useUiStore.getState().setErrorBanner(null);
    appendRttInfo(
      `Loaded offline Crash Dump ${file.name} (PC=0x${(decoded.bundle.pc >>> 0).toString(16).padStart(8, '0')})`
    );
  } catch (err) {
    useUiStore
      .getState()
      .setErrorBanner(err instanceof Error ? err.message : '加载 .probex-dump 快照失败。');
  }
}

async function activateBrowserDirectoryRoot(rootId: string, rootName: string, mode: CodeViewMode): Promise<void> {
  const fw = useFirmwareStore.getState();
  useFirmwareStore.setState({ missingPaths: new Set() });
  useUiStore.getState().setErrorBanner(null);

  if (fw.elf.dwarfAddressLines?.length) {
    const index = sourceIndex(fw.elf, fw.pathRules);
    const dbg = useDebugStore.getState();
    const targetAddr = dbg.focusAddress ?? dbg.snapshot.pc;
    const mainAddr = fw.elf.symbols.find((s) => s.name === 'main')?.value;
    const orderedPaths: string[] = [];
    const pushAddr = (addr?: number) => {
      if (addr === undefined) return;
      const raw = index.originalAt.get(addr >>> 0);
      if (raw) {
        const resolved = index.resolve(raw);
        if (!orderedPaths.includes(resolved)) orderedPaths.push(resolved);
      }
    };
    pushAddr(targetAddr);
    pushAddr(mainAddr);
    if (fw.selectedSourcePath && index.entries.has(fw.selectedSourcePath) && !orderedPaths.includes(fw.selectedSourcePath)) {
      orderedPaths.unshift(fw.selectedSourcePath);
    }
    for (const p of index.entries.keys()) {
      if (!orderedPaths.includes(p)) orderedPaths.push(p);
      if (orderedPaths.length >= 64) break;
    }

    for (const resolved of orderedPaths) {
      const entry = index.entries.get(resolved);
      if (!entry) continue;
      const unique = index.counts.get(resolved.split('/').pop()!) === 1;
      const candidates = sourceCandidates(entry.original, resolved, fw.pathRules, unique);
      const file = await readBrowserDwarfSource(entry.original, candidates, unique);
      if (!file) continue;
      const loaded = await sourceText(file);
      const cur = useFirmwareStore.getState();
      if (cur.elf !== fw.elf) return;
      cur.setLocalSourceFiles([
        ...cur.localSourceFiles.filter((f) => f.path !== resolved),
        { ...loaded, fromDwarf: true },
      ]);
      if (!index.originalAt.has((dbg.focusAddress ?? dbg.snapshot.pc) >>> 0)) {
        dbg.setFocusAddress(entry.first);
      }
      selectSourceFile(resolved, mode);
      dockController.openOrFocusPanel('code-disasm');
      appendRttInfo(`已挂载浏览器源码目录 ${rootName}（按需解析 DWARF 路径，已定位 ${loaded.name}）`);
      return;
    }

    appendRttInfo(`已挂载浏览器源码目录 ${rootName}（可在路径映射中配置前缀或点击文件树按需加载）`);
    return;
  }

  const sampled = await collectSampleFilesFromDirectory(rootId, 200);
  if (sampled.length > 0) {
    await mountLocalFolder(sampled, mode);
  } else {
    useUiStore
      .getState()
      .setErrorBanner('所选目录中未发现可读取的源码文件（支持 .c/.h/.cpp/.s/.ld/.rs/.txt 等文本源码）。');
  }
}

export function openWorkspaceFiles(kind: PickKind, fallback: HTMLInputElement | null, mode: CodeViewMode = 'source') {
  const fw = useFirmwareStore.getState();
  const selected = pickFiles(kind, fw.elf.dwarfStats?.files.map(p => p.split(/[\\/]/).pop()!) ?? []);
  if (!selected) {
    if (kind === 'folder' && supportsDirectoryPicker()) {
      void pickBrowserDirectoryRoot()
        .then(async (root) => {
          if (!root) return;
          await activateBrowserDirectoryRoot(root.id, root.name, mode);
        })
        .catch((error) => useUiStore.getState().setErrorBanner(String(error)));
      return;
    }
    return fallback?.click();
  }
  void selected.then(async records => {
    if (!records.length) return;
    if (kind === 'elf') return loadElfFile(await readSelected(records[0]!));
    const files = [];
    for (const record of records) files.push(await readSelected(record));
    if (fw.elf === useFirmwareStore.getState().elf) await mountLocalFolder(files, mode, kind === 'sources');
  }).catch(error => useUiStore.getState().setErrorBanner(String(error)));
}

function busyTarget() {
  const session = useSessionStore.getState();
  return !!session.probexSession || session.probe.status === 'connecting' || session.isFlashing ||
    !!useFirmwareStore.getState().offlineCrashDump;
}

export function monitorWorkspace(elf: ParsedElfImage, sources: SourceFile[]) {
  const files = [elf.disk, ...sources.map(s => s.disk)].filter((f): f is DiskFile => !!f && f.id >= 0);
  if (!files.length) return;
  const stable = new StableChanges();
  let stopped = false, timer = 0, failed = '';
  const current = () => {
    const fw = useFirmwareStore.getState();
    return !stopped && fw.elf === elf && fw.localSourceFiles === sources && !fw.isParsingElf;
  };
  const tick = async () => {
    try {
      const stamps = await versions(files.map(f => f.id));
      if (!current()) return;
      const updates = stable.changes(files, stamps);
      if (!updates.length) return;
      const image = updates.find(f => f.id === elf.disk?.id);
      if (busyTarget()) {
        if (image && !useFirmwareStore.getState().diskElfPending) {
          useFirmwareStore.setState({diskElfPending:true});
          useUiStore.getState().setConfirmDownload(null);
        }
        if (!useUiStore.getState().diskNotice)
          useUiStore.setState({ diskNotice: '磁盘上的工程文件已更新。当前会话保留原版本，断开调试器或退出离线复盘后自动重载。' });
        return;
      }
      if (image && failed !== image.stamp) {
        const file = await readSelected(image);
        if (!current() || busyTarget()) return;
        failed = image.stamp;
        await loadElfFile(file, undefined, true);
        if (current() && useFirmwareStore.getState().importFailed) {
          useUiStore.setState({ diskNotice: '新 ELF 加载失败，已保留原版本。文件再次更新时会重试，也可手动重新打开。' });
        }
        return;
      }
      if (image) return;
      const changed = [];
      for (const update of updates) changed.push(await readSelected(update));
      if (current() && !busyTarget()) {
        await mountLocalFolder(changed, 'source', true, true);
        useUiStore.setState({ diskNotice: null });
      }
    } catch (error) {
      if (current() && !useUiStore.getState().diskNotice)
        useUiStore.setState({ diskNotice: '等待磁盘文件更新 · ' + String(error) });
    } finally {
      if (!stopped) timer = window.setTimeout(asyncCallback(tick), 1000);
    }
  };
  timer = window.setTimeout(asyncCallback(tick), 1000);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    if (useUiStore.getState().diskNotice) useUiStore.setState({ diskNotice: null });
  };
}

export const workspaceCacheEnabled = cacheEnabled;

export async function setWorkspaceCacheEnabled(enabled: boolean) {
  try {
    if (enabled) {
      enableCache();
      await saveWorkspace();
    } else await disableCache();
  } catch (error) {
    useUiStore.getState().setErrorBanner(String(error));
  }
  return cacheEnabled();
}
