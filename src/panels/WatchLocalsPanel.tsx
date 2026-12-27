// SPDX-License-Identifier: BSD-3-Clause
import { useQueryPreview } from '../controllers/mcpQueryController';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import React, { useMemo } from 'react';
import {
  addEvaluatedWatch,
  addWatchSymbol,
  changeWatchType,
  clearSamples,
  editLocalVariable,
  editWatchValue,
  evaluateExpression,
  inspectRam,
  jumpToAddress,
  removeWatch,
  toggleWatchPlot,
} from '../controllers';
import { openSignalDockPanel, openWatchWaveform } from '../controllers/watchWaveform';
import { evaluateCurrentFrameLocals, formatTypedScalar } from '../engine/dwarfInfoParser';
import { beginLiveWatchEdit, writableLiveWatch } from '../controllers/liveWatchEdit';
import { stoppedWatches } from '../engine/watchTypes';
import { isPopoutWindow } from '../services/windowSync';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';

import { dockController } from '../workbench/dockController';

import { WatchLocalsView } from '../components/WatchLocalsView';
import { editWatchField, selectStackFrame, toggleHaltOnly, toggleLiveRunningWatch } from '../controllers';
import { useFrameValue } from './useFrameValue';

export const WatchLocalsPanel: React.FC<IDockviewPanelProps> = () => {
  const themeId = useUiStore((s) => s.themeId);
  const density = useUiStore((s) => s.density);
  const elf = useFirmwareStore((s) => s.elf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

  const probexSession = useSessionStore((s) => s.probexSession);
  const status = useDebugStore((s) => s.status);
  const setShowLocals = useUiStore((s) => s.setShowLocals);
  const showLocals = useUiStore((s) => s.showLocals);
  // With an empty Watch list only the Locals badge can change. Switching
  // tabs reads the current stop directly, without waiting for another step.
  const watchActive = !offlineCrashDump;
  const needLocals = showLocals || !elf.nativeImageId || !!offlineCrashDump;
  const snapshot =
    useFrameValue(
      (s) => (watchActive && (needLocals || s.snapshot.watchVariables.length) ? s.snapshot : null),
      watchActive
    ) ?? useDebugStore.getState().snapshot;
  const watchHart = useSessionStore((s) => s.activeCoreIndex);
  const watchChip = useSessionStore((s) => s.selectedChipId);
  const caps = deviceCapabilities(watchChip, probexSession, watchHart);
  const stopped = useMemo(
    () => (watchActive ? stoppedWatches(snapshot.watchVariables, watchChip, elf, watchHart) : undefined),
    [watchActive, snapshot.watchVariables, watchChip, elf, watchHart]
  );
  const localCount = useFrameValue(
    (s) => {
      if (!watchActive || needLocals || s.status !== 'halted') return;
      const frame = s.selectedFrame ?? s.hardwareCallStack?.[0];
      return (frame?.objects?.length ?? 0) + (frame?.locals?.length ?? 0) + (frame?.unavailableLocals?.length ?? 0);
    },
    watchActive && !needLocals
  );
  const samples = useDebugStore((s) => s.samples);
  const liveRunningWatch = useDebugStore((s) => s.liveRunningWatch);

  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && (isPopoutWindow() || telemetryBus.probexClient?.isConnected())
  );

  const busy = useSessionStore(s => s.isFlashing || s.gdbServerStatus.running);
  const liveEdits = useMemo(() => {
    const active = probexSession?.activeTransport;
    if (!hardwareAttachedNow || status !== 'running' || busy || !liveRunningWatch || !caps.liveWatch ||
        !active || active.arch !== elf.header.architecture || probexSession.streaming || !stopped) return;
    return new Set(snapshot.watchVariables.filter(w =>
      writableLiveWatch(w, watchChip, watchHart, elf, stopped, !!active.rv?.exact)).map(w => w.id));
  }, [hardwareAttachedNow, status, busy, liveRunningWatch, caps.liveWatch, probexSession, stopped,
      snapshot.watchVariables, watchChip, watchHart, elf]);

  const displayedPc = offlineCrashDump ? offlineCrashDump.bundle.pc : snapshot.pc;
  const displayedCycle = offlineCrashDump ? offlineCrashDump.bundle.cycle : snapshot.cycle;
  const displayedRegisters = offlineCrashDump
    ? offlineCrashDump.bundle.registers
    : status === 'running'
      ? []
      : snapshot.registers;
  const displayedWatchVariables = offlineCrashDump
    ? offlineCrashDump.bundle.watchVariables
    : snapshot.watchVariables;
  const selectedFrame = useDebugStore((s) => s.selectedFrame);
  const frames = useFrameValue((s) => (needLocals ? s.hardwareCallStack : undefined), needLocals);
  const innermost = frames?.[0];
  const topFrame = selectedFrame ?? innermost;
  const frameLocals = useMemo(
    () =>
      !needLocals || (!elf.fileSize && !elf.nativeImageId && !offlineCrashDump)
        ? undefined
        : elf.nativeImageId && !offlineCrashDump
          ? status === 'halted' && topFrame && (selectedFrame || topFrame.address === displayedPc)
            ? {
                functionName: topFrame.functionName,
                frame: topFrame,
                frames: frames ?? [],
                select: selectStackFrame,
                objects: topFrame.objects?.flatMap(({index, name, address}) => {
                  const variable = elf.dwarfVariables?.[index];
                  return variable?.scope === 'local' && variable.name === name &&
                    variable.subprogramName === topFrame.functionName ? [{variable, address}] : [];
                }),
                locals: (topFrame.locals ?? []).map(({ raw, byteSize, scalarKind, bitsHigh, ...v }) => ({
                  ...v,
                  byteSize,
                  ...formatTypedScalar(raw, v.typeName, byteSize, scalarKind, bitsHigh),
                })),
              }
            : undefined
          : evaluateCurrentFrameLocals(elf, displayedPc, displayedRegisters, (addr) => {
              const clean = addr >>> 0;
              for (const r of offlineCrashDump?.memoryRegions ?? snapshot.memoryRegions) {
                const off = clean - (r.baseAddr >>> 0);
                if (off >= 0 && off < r.data.byteLength) return r.data[off]!;
              }
              return offlineCrashDump ? 0 : telemetryBus.snapshotCache.readByte(addr);
            }),
    [
      needLocals,
      elf,
      displayedPc,
      displayedRegisters,
      displayedCycle,
      snapshot.memoryRegions,
      offlineCrashDump,
      selectedFrame,
      topFrame,
      frames,
      status,
    ]
  );

  const preview = useQueryPreview();
  const visible = useDebugStore(s => !!preview.items.length && preview.snapshot === s.snapshot && (s.status === 'halted' || s.status === 'fault'));
  return (
    <div className="flex h-full min-h-0 flex-col">
    {visible && <div className="max-h-28 shrink-0 overflow-auto border-b border-oz-border font-mono text-xs" data-mcp-preview>
      {preview.items.map((item,i) => <div key={i} className="flex items-center gap-2 px-3 h-6">
        <span className="text-oz-accent-text">AI</span>
        <span className="flex-1 truncate" title={item.expression}>{item.expression}</span>
        <span className="max-w-[50%] truncate" title={item.formatted ?? item.error}>{item.formatted ?? item.error}</span>
        <span className="w-24 truncate text-oz-muted">{item.typeName}</span>
      </div>)}
    </div>}
    <WatchLocalsView
      activeTheme={activeTheme}
      density={density}
      architecture={elf.header.architecture}
      localCount={localCount}
      cycle={displayedCycle}
      inspectRam={hardwareAttachedNow && !offlineCrashDump && status === 'halted' ? (address, length) => inspectRam(address, length, showLocals) : undefined}
      watchVariables={displayedWatchVariables}
      samples={samples}
      ringBuffer={telemetryBus.waveformRing}
      symbols={elf.symbols}
      isHalted={hardwareAttachedNow && !offlineCrashDump && status === 'halted' && !selectedFrame}
      isHardwareAttached={hardwareAttachedNow}
      onEvaluateExpression={
        selectedFrame || (!offlineCrashDump && status !== 'halted') ? undefined : evaluateExpression
      }
      onAddEvaluatedWatch={addEvaluatedWatch}
      frameLocals={frameLocals}
      onEditLocal={editLocalVariable}
      liveRunningWatch={caps.liveWatch && liveRunningWatch}
      onToggleLiveRunningWatch={caps.liveWatch ? toggleLiveRunningWatch : undefined}
      onToggleWatchPlot={toggleWatchPlot}
      stopped={stopped}
      onToggleHaltOnly={offlineCrashDump || !probexSession?.activeTransport ? undefined : toggleHaltOnly}
      onOpenWaveform={caps.periodic && !offlineCrashDump ? openWatchWaveform : undefined}
      onDockWaveform={caps.periodic && !offlineCrashDump ? openSignalDockPanel : undefined}
      onChangeWatchType={changeWatchType}
      onEditWatchValue={editWatchValue}
      liveEdits={liveEdits}
      onBeginLiveEdit={beginLiveWatchEdit}
      onRemoveWatch={removeWatch}
      onAddWatchSymbol={addWatchSymbol}
      onClearSamples={clearSamples}
      onJumpToMemory={(addr) => {
        jumpToAddress(addr, true);
        dockController.openOrFocusPanel('memory-hex');
      }}
      showLocals={showLocals}
      onShowLocals={setShowLocals}
      onEditWatchField={editWatchField}
    />
    </div>
  );
};
