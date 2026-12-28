// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import { dispatchPopoutRpc, isPopoutWindow, updatePopoutPanelState } from '../services/windowSync';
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
  importCrashDump,
  loadElfFile,
  requestWebUsbProbe,
  scanProbes,
  jumpToAddress,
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
  writeRegister,
} from '../controllers';
import { callerRegisters } from '../engine/codeNavigation';
import { Button } from '../ui';
import { FileCode2, History, Usb } from 'lucide-react';
import { useI18n, useWorkspaceText, workspaceNotice } from '../i18n';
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

function StartDebugging() {
  const { t, locale } = useI18n();
  const zh = locale === 'zh-CN';
  const desktop = useSessionStore(s => s.probe.hostEnvironment === 'tauri');
  const attached = useSessionStore(s => !!s.probexSession?.activeTransport);
  const parsing = useFirmwareStore(s => s.isParsingElf);
  const failed = useFirmwareStore(s => s.importFailed);
  const dump = useFirmwareStore(s => s.offlineCrashDump);
  const elfInput = React.useRef<HTMLInputElement>(null);
  const dumpInput = React.useRef<HTMLInputElement>(null);
  return (
    <div data-debug-start className="h-full overflow-auto bg-oz-canvas flex flex-col p-4">
      <section className="mx-auto my-auto w-full max-w-lg space-y-3">
        <h2 className="text-sm font-semibold text-oz-text">
          {dump ? dump.bundle.elfFileName : attached ? (zh ? '已附加目标' : 'Target attached')
            : failed ? (zh ? '无法打开固件' : 'Could not open firmware') : (zh ? '开始调试' : 'Start debugging')}
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="accent" disabled={parsing} onClick={() => openWorkspaceFiles('elf', elfInput.current)}>
            <FileCode2 className="size-4" />{parsing ? (zh ? '正在解析…' : 'Parsing…') : t('nav.openElf')}
          </Button>
          {!attached && !dump && <Button onClick={desktop ? scanProbes : requestWebUsbProbe}>
            <Usb className="size-4" />{desktop ? (zh ? '扫描探针' : 'Scan probes') : (zh ? '授权 WebUSB' : 'Authorize WebUSB')}
          </Button>}
          <Button onClick={() => dumpInput.current?.click()}>
            <History className="size-4" />{zh ? '导入故障快照' : 'Import crash dump'}
          </Button>
        </div>
        <p className="text-xs leading-relaxed text-oz-muted">
          {attached || dump
            ? (zh ? '打开匹配的 ELF 查看源码和反汇编。此操作不会下载固件。' : 'Open the matching ELF for source and disassembly. This does not program the target.')
            : (zh ? '可离线查看 ELF。调试板上程序时，请在顶栏选择探针和目标设备，再连接目标。' : 'Open an ELF offline, or select a probe and target in the toolbar to debug the device.')}
        </p>
        <input ref={elfInput} type="file" hidden accept=".elf,.axf,.out" onChange={e => {
          const file = e.target.files?.[0];
          if (file) void loadElfFile(file);
          e.target.value = '';
        }} />
        <input ref={dumpInput} type="file" hidden accept=".probex-dump" onChange={e => {
          const file = e.target.files?.[0];
          if (file) void importCrashDump(file);
          e.target.value = '';
        }} />
      </section>
    </div>
  );
}

export const CodeDisasmPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const elf = useFirmwareStore((s) => s.elf);
  const localSourceFiles = useFirmwareStore((s) => s.localSourceFiles);
  const pathRules = useFirmwareStore((s) => s.pathRules);
  const codeViewMode = useFirmwareStore((s) => s.codeViewMode);
  const autoSplitSource = useFirmwareStore((s) => s.autoSplitSource);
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
  if (!elf.fileSize && !activeSourceFiles.length && !isPopoutWindow()) return <StartDebugging />;

  return (
    <div className="h-full w-full flex flex-col min-h-0">
      <CodeDisasmView
        key={elf.nativeImageId ?? elf.fileName}
        elf={elf}
        sourceFiles={activeSourceFiles}
        viewMode={codeViewMode}
        autoSplitSource={autoSplitSource}
        onChooseSourceLayout={split => useFirmwareStore.setState({ autoSplitSource: split })}
        selectedSourcePath={selectedSourcePath}
        openSourcePaths={openSourcePaths}
        pc={displayedPc}
        cycle={offlineCrashDump?.bundle.cycle ?? cycle}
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
  const tr = useWorkspaceText();
  const density = useUiStore((s) => s.density);
  const customSvd = useFirmwareStore((s) => s.customSvd);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const setCustomSvd = useFirmwareStore((s) => s.setCustomSvd);
  const probexSession = useSessionStore((s) => s.probexSession);

  const status = useDebugStore((s) => s.status);
  const tab = useUiStore(s => s.inspectorTab);
  // Keep the tab count when viewing SVD, without subscribing to register frames.
  const registers = useFrameValue(s => s.snapshot.registers, tab === 'registers');
  const peripherals = useDebugStore((s) => s.snapshot.peripherals);

  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && (isPopoutWindow() || telemetryBus.probexClient?.isConnected())
  );
  const frame = useDebugStore((s) => s.selectedFrame);
  const lost = useDebugStore((s) => s.disconnectedSnapshot);
  const displayedRegisters = offlineCrashDump
    ? offlineCrashDump.bundle.registers
    : lost
      ? lost.registers
      : frame
        ? callerRegisters(frame)
        : registers;
  const displayedPeripherals = customSvd ? customSvd.peripherals : peripherals;

  return (
    <RightInspector
      tab={tab}
      onTabChange={inspectorTab => {
        useUiStore.setState({ inspectorTab });
        updatePopoutPanelState({ panel: 'inspector', tab: inspectorTab });
      }}
      fillContainer
      registers={displayedRegisters}
      contextLabel={
        offlineCrashDump
          ? tr('离线快照')
          : lost
            ? hardwareAttachedNow
              ? tr('已重连 · 断线前快照（只读）')
              : tr('连接丢失 · 上次快照（只读）')
            : frame
              ? '#' + frame.level + ' ' + frame.functionName + ' · ' + tr('PC / SP（只读）')
              : status === 'running'
                ? tr('运行中 · 上次停机快照（只读）')
                : status === 'uncertain'
                  ? tr('状态未知 · 只读')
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
      if (isPopoutWindow()) {
        updatePopoutPanelState({ panel: 'memory-hex', address });
        return;
      }
      api.updateParameters({ initialBaseAddr: address, followGlobalFocus: false });
      api.setTitle('Mem 0x' + address.toString(16).padStart(8, '0'));
      dockController.saveActiveLayout();
    }}
    initialBaseAddr={params?.initialBaseAddr}
    followGlobalFocus={params?.followGlobalFocus ?? true}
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
  const tr = useWorkspaceText();
  const { locale } = useI18n();
  const elf = useFirmwareStore((s) => s.elf);
  const importFailed = useFirmwareStore((s) => s.importFailed);
  const isParsingElf = useFirmwareStore((s) => s.isParsingElf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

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

  // Re-registering the same target can replace its AP list without changing its id.
  const targetRevision = useSessionStore(s => s.targetRevision);
  const coreSlots = useMemo(
    () => computeCoreSlots(elf.header.architecture, selectedChipId),
    [elf.header.architecture, selectedChipId, targetRevision]
  );
  const xpiOverrides = useSessionStore(s => s.xpiFlashOverrides[selectedChipId]);
  const downloadPlan = useMemo(
    () => computeDownloadPlan(elf, selectedChipId, importFailed, isParsingElf, offlineCrashDump, xpiOverrides),
    [elf, selectedChipId, targetRevision, importFailed, isParsingElf, offlineCrashDump, xpiOverrides]
  );
  const diskElfPending = useFirmwareStore((s) => s.diskElfPending);
  const canDownload = Boolean(!diskElfPending && downloadPlan?.segments && !isFlashing && !isParsingElf);
  const destination = isParsingElf
    ? tr('解析中')
    : importFailed
      ? tr('导入失败')
      : downloadPlan?.error
        ? tr('地址无效')
        : downloadPlan?.label;
  const destinationHint = downloadPlan?.error
    ? workspaceNotice(locale, downloadPlan.error)
    : downloadPlan?.detail;

  if (offlineCrashDump) return <div className="p-4 text-sm text-oz-secondary">{tr('离线复盘期间已禁用硬件操作。退出复盘后可重新操作目标。')}</div>;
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
        isFlashing={isFlashing}
        downloadReady={canDownload}
        downloadSummary={[destination, destinationHint].filter(Boolean).join(' · ')}
        onFlashCurrentElf={(...args) => void flashCurrentElf(...args)}
        onFlashExternalFile={(...args) => void flashExternalFile(...args)}
        firmwareName={elf.fileSize ? elf.fileName : ''}
        selectedChipId={selectedChipId}
        onSelectChip={setSelectedChipId}
        onConnectUnderReset={connectUnderReset}
        onExportDiagnostics={exportDiagnostics}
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
      />
    </Suspense>
  );
};
