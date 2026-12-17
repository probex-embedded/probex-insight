// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import { dispatchPopoutRpc, isPopoutWindow } from '../services/windowSync';
import type { IDockviewPanelProps } from 'dockview-react';
import React, { Suspense, useMemo, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  addBreakpointByAddress,
  addEvaluatedWatch,
  addPathRule,
  addWatchpoint,
  addWatchSymbol,
  attachTransport,
  clearCoverage,
  clearLocalFolder,
  clearPackets,
  closeSourceTab,
  connectUnderReset,
  deleteBreakpoint,
  deleteWatchpoint,
  editPeripheralRegister,
  evaluateHoverToken,
  exportDiagnostics,
  flashCurrentElf,
  flashExternalFile,
  importSvdFile,
  jumpToAddress,
  loadCmsisPack,
  loadFlmFile,
  massEraseChip,
  mountLocalFolder,
  openWorkspaceFiles,
  refreshPeripheralFromHardware,
  releaseTransport,
  removePathRule,
  resetBreakpointHits,
  runInitScript,
  runProbeQuickAction,
  runToAddress,
  selectCore,
  selectSourceFile,
  sendRawProbeXFrame,
  setBreakpointCondition,
  setBreakpointRules,
  setPcHere,
  setVoltagePreset,
  toggleBreakpoint,
  toggleBreakpointEnabled,
  toggleGdbServer,
  toggleGpioPin,
  togglePeriodicStream,
  toggleWatchpoint,
  toggleWireCapture,
  unlockChipRdp,
  writeRegister,
} from '../controllers';
import { callerRegisters } from '../engine/codeNavigation';
import { resolveBuiltinFlashDriver } from '../engine/flashProgrammer';
import { telemetryBus } from '../services/telemetryBus';
import {
  computeActiveSourceFiles,
  computeCoreSlots,
  computeDownloadPlan,
  useDebugStore,
  useFirmwareStore,
  useSessionStore,
  useUiStore,
} from '../stores';

import { CodeDisasmView } from '../components/CodeDisasmView';
import { LeftSidebar, type LeftTab } from '../components/LeftSidebar';
import { RightInspector } from '../components/RightInspector';
import { sourceRow } from '../engine/sourceLineIndex';
import { dockController } from '../workbench/dockController';
import { MemoryViewerPanel } from './MemoryViewerPanel';

import { selectStackFrame } from '../controllers';
import { LazyElfInspectorView, LazyProbeBridgeView, PanelLoadingFallback } from './panelViews';
import { useFrameValue } from './useFrameValue';
export { FaultInspectorPanel } from './FaultInspectorPanel';
export { LiveScopePanel } from './LiveScopePanel';
export { ProfilingPanel } from './ProfilingPanel';
export { RtosTasksPanel } from './RtosTasksPanel';
export { RttTerminalPanel } from './RttTerminalPanel';
export { TraceTimelinePanel } from './TraceTimelinePanel';
export { WatchLocalsPanel } from './WatchLocalsPanel';
import { sourceCatalog, sourceIndex } from '../engine/sourceIndex';
import {
  getBrowserSourceRevision,
  hasBrowserSourceRoots,
  subscribeBrowserSourceRoots,
} from '../engine/browserSourceFs';

export const ExplorerPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const elf = useFirmwareStore((s) => s.elf);
  const localSourceFiles = useFirmwareStore((s) => s.localSourceFiles);
  const selectedSourcePath = useFirmwareStore((s) => s.selectedSourcePath);
  const pathRules = useFirmwareStore((s) => s.pathRules);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const browserSourceRev = useSyncExternalStore(
    subscribeBrowserSourceRoots,
    getBrowserSourceRevision,
    getBrowserSourceRevision,
  );
  const hasBrowserRoots = useMemo(
    () => (void browserSourceRev, hasBrowserSourceRoots()),
    [browserSourceRev],
  );

  const tab = useUiStore(s => s.explorerTab);
  const setTab = (explorerTab: LeftTab) => useUiStore.setState({ explorerTab });
  const breakpoints = useDebugStore((s) => s.breakpoints);
  const watchpoints = useDebugStore((s) => s.watchpoints);
  const setInspectedTaskId = useDebugStore((s) => s.setInspectedTaskId);
  const activeSourceFiles = useMemo(
    () => computeActiveSourceFiles(elf, localSourceFiles, pathRules),
    [elf, localSourceFiles, pathRules]
  );
  const catalog = useMemo(() => sourceCatalog(elf, pathRules, activeSourceFiles), [elf, pathRules, activeSourceFiles]);
  const index = useMemo(() => sourceIndex(elf, pathRules), [elf, pathRules]);
  // Files only needs to repaint when the set of PC badges changes. Multiple
  // files may map the same address. Hidden stack frames need no subscription.
  const pcFiles = useDebugStore(
    useShallow((s) => {
      const pc = offlineCrashDump?.bundle.pc ?? s.snapshot.pc;
      const raw = index.originalAt.get(pc);
      const path = raw && index.resolve(raw);
      return new Set(tab === 'files' ? catalog.filter(file =>
        file.indexedAddress !== undefined ? file.path === path : sourceRow(file, pc) >= 0) : []);
    })
  );
  const inspectedTask = useDebugStore((s) => {
    if (tab !== 'callstack' || !s.inspectedTaskId) return null;
    const rtos = offlineCrashDump?.bundle.rtos ?? s.hardwareRtosSnapshot ?? s.snapshot.rtos;
    return rtos.tasks.find((t) => t.id === s.inspectedTaskId) ?? null;
  });
  const selectedFrame = useDebugStore((s) => s.selectedFrame);
  const displayedStackFrames = useFrameValue((s) => {
    if (tab !== 'callstack') return null;
    return (
      offlineCrashDump?.bundle.stackFrames ??
      inspectedTask?.stackFrames ??
      (s.hardwareCallStack?.length ? s.hardwareCallStack : s.snapshot.stackFrames)
    );
  }, tab === 'callstack');

  return (
    <LeftSidebar
      onOpenFolder={(input) => openWorkspaceFiles('folder', input)}
      fillContainer
      sourceFiles={catalog}
      selectedSourcePath={selectedSourcePath}
      tab={tab}
      onSelectTab={setTab}
      pcFiles={pcFiles}
      hasLocalMountedFiles={localSourceFiles.some(f => !f.fromDwarf) || hasBrowserRoots}
      symbols={elf.symbols}
      breakpoints={breakpoints}
      watchpoints={watchpoints}
      stackFrames={displayedStackFrames ?? []}
      selectedFrame={selectedFrame}
      onSelectFrame={offlineCrashDump || inspectedTask ? undefined : selectStackFrame}
      architecture={elf.header.architecture}
      density={density}
      inspectedTaskName={inspectedTask?.name ?? null}
      pathRules={pathRules}
      onClearInspectedTask={() => setInspectedTaskId(null)}
      onSelectSourceFile={(path) => {
        const entry = index.entries.get(path);
        if (entry) {
          const dbg = useDebugStore.getState();
          const original = index.originalAt.get(dbg.snapshot.pc);
          dbg.setFocusAddress(original && index.resolve(original) === path ? dbg.snapshot.pc : entry.first);
        }
        selectSourceFile(path);
        dockController.openOrFocusPanel('code-disasm');
      }}
      onMountLocalFolder={(files) => void mountLocalFolder(files)}
      onClearLocalFolder={clearLocalFolder}
      onAddPathRule={addPathRule}
      onRemovePathRule={removePathRule}
      onJumpToAddress={(addr, isData) => {
        jumpToAddress(addr, isData);
        dockController.openOrFocusPanel(isData ? 'memory-hex' : 'code-disasm');
      }}
      onAddWatchSymbol={(sym) => {
        addWatchSymbol(sym);
        dockController.openOrFocusPanel('watch-locals');
      }}
      onToggleBreakpointEnabled={toggleBreakpointEnabled}
      onSetBreakpointCondition={setBreakpointCondition}
      onSetBreakpointRules={setBreakpointRules}
      onResetBreakpointHits={resetBreakpointHits}
      onDeleteBreakpoint={deleteBreakpoint}
      onAddBreakpointByAddress={addBreakpointByAddress}
      onAddWatchpoint={addWatchpoint}
      onToggleWatchpoint={toggleWatchpoint}
      onDeleteWatchpoint={deleteWatchpoint}
    />
  );
};

export const CodeDisasmPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const elf = useFirmwareStore((s) => s.elf);
  const localSourceFiles = useFirmwareStore((s) => s.localSourceFiles);
  const pathRules = useFirmwareStore((s) => s.pathRules);
  const codeViewMode = useFirmwareStore((s) => s.codeViewMode);
  const selectedSourcePath = useFirmwareStore((s) => s.selectedSourcePath);
  const openSourcePaths = useFirmwareStore((s) => s.openSourcePaths);
  const riscvSubset = useFirmwareStore((s) => s.riscvSubset);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const setCodeViewMode = useFirmwareStore((s) => s.setCodeViewMode);

  const pc = useDebugStore((s) => s.disconnectedSnapshot?.pc ?? s.snapshot.pc);
  const cycle = useDebugStore((s) => s.snapshot.cycle);
  const breakpoints = useDebugStore((s) => s.breakpoints);
  const focusAddress = useDebugStore((s) => s.focusAddress);
  const coverageVersion = useDebugStore((s) => s.coverageVersion);
  const traceHistory = useDebugStore((s) => s.traceHistory);
  const setFocusAddress = useDebugStore((s) => s.setFocusAddress);

  const activeSourceFiles = useMemo(
    () => computeActiveSourceFiles(elf, localSourceFiles, pathRules),
    [elf, localSourceFiles, pathRules]
  );
  const displayedPc = offlineCrashDump ? offlineCrashDump.bundle.pc : pc;
  const followPc = useDebugStore((s) => s.followPc);
  const selectedFrame = useDebugStore((s) => s.selectedFrame);
  const halted = useDebugStore((s) => s.status === 'halted');
  const connected = useSessionStore((s) => !!s.probexSession?.activeTransport);
  const live = connected && halted && !offlineCrashDump;
  const canInspect = live && !selectedFrame;

  return (
    <div className="h-full w-full flex flex-col min-h-0">
      <CodeDisasmView
        key={elf.nativeImageId ?? elf.fileName}
        elf={elf}
        sourceFiles={activeSourceFiles}
        viewMode={codeViewMode}
        selectedSourcePath={selectedSourcePath}
        openSourcePaths={openSourcePaths}
        pc={displayedPc}
        cycle={cycle}
        followPc={followPc}
        onFollowPc={(follow) => {
          if (dispatchPopoutRpc({op:'followPc', follow})) return;
          useDebugStore.setState(
            follow
              ? { followPc: true, selectedFrame: null, focusAddress: displayedPc }
              : { followPc: false, focusAddress: focusAddress ?? displayedPc }
          );
        }}
        frame={selectedFrame}
        breakpoints={breakpoints}
        focusAddress={focusAddress}
        riscvSubset={riscvSubset}
        density={density}
        coverageMap={telemetryBus.coverageMap}
        coverageVersion={coverageVersion}
        traceHistory={traceHistory}
        onClearCoverage={clearCoverage}
        onChangeViewMode={setCodeViewMode}
        onSelectSourceFile={selectSourceFile}
        onPickSources={(input, mode) => openWorkspaceFiles('sources', input, mode)}
        onOpenSources={(files, mode) => void mountLocalFolder(files, mode, true)}
        onCloseSourceTab={closeSourceTab}
        onToggleBreakpoint={toggleBreakpoint}
        onJumpToAddress={setFocusAddress}
        onJumpToMemory={(addr) => {
          jumpToAddress(addr, true);
          dockController.openOrFocusPanel('memory-hex');
        }}
        onRunToAddress={canInspect ? runToAddress : undefined}
        onSetPcHere={canInspect ? setPcHere : undefined}
        onEvaluateHoverToken={live || offlineCrashDump ? evaluateHoverToken : undefined}
        onAddEvaluatedWatch={
          !live
            ? undefined
            : (name, addr, type) => {
                useUiStore.setState({ showLocals: false });
                addEvaluatedWatch(name, addr, type);
                dockController.openOrFocusPanel('watch-locals');
              }
        }
      />
    </div>
  );
};

export const InspectorPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const customSvd = useFirmwareStore((s) => s.customSvd);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const setCustomSvd = useFirmwareStore((s) => s.setCustomSvd);
  const probexSession = useSessionStore((s) => s.probexSession);

  const status = useDebugStore((s) => s.status);
  const tab = useUiStore(s => s.inspectorTab);
  const registers = useFrameValue(
    (s) => (tab === 'registers' ? s.snapshot.registers : null),
    tab === 'registers'
  );
  const peripherals = useDebugStore((s) => s.snapshot.peripherals);

  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && telemetryBus.probexClient?.isConnected()
  );
  const frame = useDebugStore((s) => s.selectedFrame);
  const lost = useDebugStore((s) => s.disconnectedSnapshot);
  const displayedRegisters = offlineCrashDump
    ? offlineCrashDump.bundle.registers
    : lost
      ? lost.registers
      : frame
        ? callerRegisters(frame)
        : (registers ?? []);
  const displayedPeripherals = customSvd ? customSvd.peripherals : peripherals;

  return (
    <RightInspector
      tab={tab}
      onTabChange={inspectorTab => useUiStore.setState({ inspectorTab })}
      fillContainer
      registers={displayedRegisters}
      contextLabel={
        offlineCrashDump
          ? '离线快照'
          : lost
            ? hardwareAttachedNow
              ? '已重连 · 断线前快照（只读）'
              : '连接丢失 · 上次快照（只读）'
            : frame
              ? '#' + frame.level + ' ' + frame.functionName + ' · PC / SP（只读）'
              : status === 'running'
                ? '运行中 · 上次停机快照（只读）'
                : status === 'uncertain'
                  ? '状态未知 · 只读'
                  : undefined
      }
      peripherals={displayedPeripherals}
      isHalted={hardwareAttachedNow && !offlineCrashDump && !frame && !lost && status === 'halted'}
      density={density}
      svdDeviceName={customSvd?.deviceName ?? null}
      isHardwareAttached={hardwareAttachedNow}
      onImportSvdFile={(file) => void importSvdFile(file)}
      onResetSvd={() => setCustomSvd(null)}
      onRefreshPeripheralFromHardware={refreshPeripheralFromHardware}
      onEditRegister={(name, val) => void writeRegister(name, val)}
      onEditPeripheralRegister={editPeripheralRegister}
      onJumpToCode={(addr) => {
        jumpToAddress(addr, false);
        dockController.openOrFocusPanel('code-disasm');
      }}
      onOpenMemoryAt={(addr) => dockController.spawnMemoryWindow(addr)}
      onJumpToMemory={(addr) => {
        jumpToAddress(addr, true);
        dockController.openOrFocusPanel('memory-hex');
      }}
      onAddWatchpointAt={(addr) => addWatchpoint(addr, 4, 'write')}
    />
  );
};

export const MemoryHexDockPanel: React.FC<
  IDockviewPanelProps<{ initialBaseAddr?: number; followGlobalFocus?: boolean }>
> = ({ params, api }) => (
  <MemoryViewerPanel
    onAddressChange={(address) => {
      if (isPopoutWindow()) return;
      api.updateParameters({ initialBaseAddr: address, followGlobalFocus: false });
      api.setTitle('Mem 0x' + address.toString(16).padStart(8, '0'));
      dockController.saveActiveLayout();
    }}
    initialBaseAddr={params?.initialBaseAddr}
    followGlobalFocus={isPopoutWindow() || (params?.followGlobalFocus ?? true)}
  />
);

export const ElfInspectorPanel: React.FC<IDockviewPanelProps> = () => {
  const elf = useFirmwareStore((s) => s.elf);
  const riscvSubset = useFirmwareStore((s) => s.riscvSubset);
  const activePresetId = useFirmwareStore((s) => s.activePresetId);
  const setRiscvPreset = useFirmwareStore((s) => s.setRiscvPreset);
  const toggleRiscvExtension = useFirmwareStore((s) => s.toggleRiscvExtension);

  return (
    <Suspense fallback={<PanelLoadingFallback />}>
      <LazyElfInspectorView
        elf={elf}
        riscvSubset={riscvSubset}
        activePresetId={activePresetId}
        onSelectRiscvPreset={setRiscvPreset}
        onToggleRiscvExtension={toggleRiscvExtension}
        onJumpToCode={(addr) => {
          jumpToAddress(addr, false);
          dockController.openOrFocusPanel('code-disasm');
        }}
        onJumpToMemory={(addr) => {
          jumpToAddress(addr, true);
          dockController.openOrFocusPanel('memory-hex');
        }}
        onAddWatchSymbol={(sym) => {
          addWatchSymbol(sym);
          dockController.openOrFocusPanel('watch-locals');
        }}
      />
    </Suspense>
  );
};

export const ProbeBridgePanel: React.FC<IDockviewPanelProps> = () => {
  const elf = useFirmwareStore((s) => s.elf);
  const importFailed = useFirmwareStore((s) => s.importFailed);
  const isParsingElf = useFirmwareStore((s) => s.isParsingElf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const loadedFlm = useFirmwareStore((s) => s.loadedFlm);
  const loadedPack = useFirmwareStore((s) => s.loadedPack);
  const setLoadedFlm = useFirmwareStore((s) => s.setLoadedFlm);

  const probe = useSessionStore((s) => s.probe);
  const probexSession = useSessionStore((s) => s.probexSession);
  const rttCtrlAddr = useSessionStore((s) => s.rttCtrlAddr);
  const rttAutoDiscovered = useSessionStore((s) => s.rttAutoDiscovered);
  const wireCaptureEnabled = useSessionStore((s) => s.wireCaptureEnabled);
  const flashProgress = useSessionStore((s) => s.flashProgress);
  const isFlashing = useSessionStore((s) => s.isFlashing);
  const selectedChipId = useSessionStore((s) => s.selectedChipId);
  const activeCoreIndex = useSessionStore((s) => s.activeCoreIndex);
  const autoReconnect = useSessionStore((s) => s.autoReconnect);
  const gdbServerStatus = useSessionStore((s) => s.gdbServerStatus);
  const gpioPins = useSessionStore((s) => s.gpioPins);
  const setRttCtrlAddr = useSessionStore((s) => s.setRttCtrlAddr);
  const setSelectedChipId = useSessionStore((s) => s.setSelectedChipId);
  const toggleAutoReconnect = useSessionStore((s) => s.toggleAutoReconnect);

  const coreSlots = useMemo(
    () => computeCoreSlots(elf.header.architecture, selectedChipId),
    [elf.header.architecture, selectedChipId]
  );
  const downloadPlan = useMemo(
    () => computeDownloadPlan(elf, selectedChipId, importFailed, isParsingElf, offlineCrashDump),
    [elf, selectedChipId, importFailed, isParsingElf, offlineCrashDump]
  );
  const diskElfPending = useFirmwareStore((s) => s.diskElfPending);
  const canDownload = Boolean(!diskElfPending && downloadPlan?.segments && !isFlashing && !isParsingElf);
  const destination = isParsingElf
    ? '解析中'
    : importFailed
      ? '导入失败'
      : downloadPlan?.error
        ? '地址无效'
        : downloadPlan?.label;
  const destinationHint = downloadPlan?.error ?? downloadPlan?.detail;
  const builtinFlashDriver = useMemo(() => resolveBuiltinFlashDriver(selectedChipId), [selectedChipId]);

  return (
    <Suspense fallback={<PanelLoadingFallback />}>
      <LazyProbeBridgeView
        probe={probe}
        probexSession={probexSession}
        targetArch={elf.header.architecture}
        rttCtrlAddr={rttCtrlAddr}
        rttAutoDiscovered={rttAutoDiscovered}
        wireCaptureEnabled={wireCaptureEnabled}
        onUpdateRttCtrlAddr={(addr) => setRttCtrlAddr(addr >>> 0, false)}
        onToggleWireCapture={toggleWireCapture}
        onAttachTransport={attachTransport}
        onReleaseTransport={releaseTransport}
        onSetVoltagePreset={setVoltagePreset}
        onTogglePeriodicStream={togglePeriodicStream}
        onRunQuickAction={runProbeQuickAction}
        onSendRawFrame={sendRawProbeXFrame}
        onClearPackets={clearPackets}
        flashProgress={flashProgress}
        loadedFlm={loadedFlm}
        isFlashing={isFlashing}
        downloadReady={canDownload}
        downloadSummary={[destination, destinationHint].filter(Boolean).join(' · ')}
        onFlashCurrentElf={flashCurrentElf}
        onFlashExternalFile={flashExternalFile}
        firmwareName={elf.fileSize ? elf.fileName : ''}
        onLoadFlmFile={(file) => void loadFlmFile(file)}
        onClearFlm={() => setLoadedFlm(null)}
        selectedChipId={selectedChipId}
        onSelectChip={setSelectedChipId}
        onConnectUnderReset={connectUnderReset}
        onExportDiagnostics={exportDiagnostics}
        loadedPack={loadedPack}
        onLoadCmsisPack={(file) => void loadCmsisPack(file)}
        coreSlots={coreSlots}
        activeCoreIndex={activeCoreIndex}
        onSelectCore={asyncCallback(selectCore)}
        autoReconnect={autoReconnect}
        onToggleAutoReconnect={toggleAutoReconnect}
        gdbServerStatus={gdbServerStatus}
        onToggleGdbServer={toggleGdbServer}
        onRunInitScript={runInitScript}
        gpioPins={gpioPins}
        onToggleGpioPin={toggleGpioPin}
        builtinFlashDriverName={builtinFlashDriver?.familyName ?? null}
        onMassEraseChip={massEraseChip}
        onUnlockChipRdp={unlockChipRdp}
      />
    </Suspense>
  );
};
