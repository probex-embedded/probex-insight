// SPDX-License-Identifier: BSD-3-Clause
import { useI18nStore } from '../i18n';
import { hasFlashRun } from './flashPointController';
import { asyncCallback } from '../engine/asyncCallback';
import { createRttPoll } from '../engine/rttPoll';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { executePopoutRpcCommand } from './popoutController';
import { stoppedWatches } from '../engine/watchTypes';
import { sourceRow } from '../engine/sourceLineIndex';
import { useEffect, useLayoutEffect } from 'react';
import { applyThemeToDocument, getThemesVersion, subscribeThemes } from '../theme/themes';
import { SourceFile } from '../types/debugger';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import {
  watchedSpans,
  addScopeChannel,
  appendRttInfo,
  controlStep,
  haltTarget,
  inspectRam,
  readMemoryWindow,
  runTarget,
} from './debugExecutionController';
import { dockController } from '../workbench/dockController';
import { ensureProbeTransports, flashCurrentElf, scanProbes } from './probeSessionController';
import { monitorWorkspace, saveWorkspace } from './workspaceIoController';
import { startMainWindowSyncHost } from '../services/windowSync';

/**
 * Mounts all root-level hardware polling loops, DOM theme sync, profile persistence,
 * and global debugger keyboard shortcuts (Ctrl+K, F5, Ctrl+F5, F6, F10, F11, Shift+F11).
 */
export function useWorkbenchEffects(activeSourceFiles: SourceFile[]): void {
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (hasFlashRun(telemetryBus.probexClient)) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const themeId = useUiStore((s) => s.themeId);
  const panelLayout = useUiStore((s) => s.panelLayout);
  const terminalChannel = useUiStore((s) => s.terminalChannel);
  const terminalPeriod = useUiStore((s) => s.terminalPeriod);

  const elf = useFirmwareStore((s) => s.elf);
  const codeViewMode = useFirmwareStore((s) => s.codeViewMode);
  const autoSplitSource = useFirmwareStore((s) => s.autoSplitSource);
  const customSvd = useFirmwareStore((s) => s.customSvd);
  const loadedFlm = useFirmwareStore((s) => s.loadedFlm);
  const pathRules = useFirmwareStore((s) => s.pathRules);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

  const hostEnvironment = useSessionStore(s => s.probe.hostEnvironment);
  const probexWsUrl = useSessionStore(s => s.probe.probexWsUrl);
  const probexSession = useSessionStore((s) => s.probexSession);
  const selectedChipId = useSessionStore((s) => s.selectedChipId);
  const activeCore = useSessionStore(s => s.activeCoreIndex);
  const xpiOverrides = useSessionStore(s => s.xpiFlashOverrides[selectedChipId]);
  const isFlashing = useSessionStore((s) => s.isFlashing);
  const rttCtrlAddr = useSessionStore((s) => s.rttCtrlAddr);
  const rttAutoPoll = useSessionStore((s) => s.rttAutoPoll);
  const gdbServerRunning = useSessionStore((s) => s.gdbServerStatus.running);

  const status = useDebugStore((s) => s.status);
  const followSource = codeViewMode === 'source' || codeViewMode === 'split';
  const breakpoints = useDebugStore((s) => s.breakpoints);
  const watchpoints = useDebugStore((s) => s.watchpoints);
  const liveRunningWatch = useDebugStore((s) => s.liveRunningWatch);

  // 1. Sync visual theme (built-in or custom) to DOM root
  useEffect(() => {
    const sync = () => {
      void getThemesVersion();
      applyThemeToDocument(themeId);
    };
    sync();
    return subscribeThemes(sync);
  }, [themeId]);

  const locale = useI18nStore(s => s.locale);
  // 2. Sync window title
  useEffect(() => {
    const edition = hostEnvironment === 'tauri' ? 'Desktop' : 'WebUI';
    document.title = `ProbeX Insight ${edition} — ${locale === 'zh-CN' ? '嵌入式 ELF 调试工作台' : 'Embedded ELF Debugger'}`;
  }, [hostEnvironment, locale]);

  // 3. Initial USB probe discovery + bidirectional multi-window sync host + unmount cleanup
  useEffect(() => {
    scanProbes();
    const discovery = window.setInterval(scanProbes, 2500);
    const stopSync = startMainWindowSyncHost((cmd, reject) => {
      executePopoutRpcCommand(cmd, reject);
      if (cmd.op === 'jumpToAddress') {
        dockController.openOrFocusPanel(cmd.isData ? 'memory-hex' : 'code-disasm');
      }
    }, readMemoryWindow, addScopeChannel, inspectRam);
    return () => {
      window.clearInterval(discovery);
      stopSync();
      if (telemetryBus.reconnectTimer !== null) {
        window.clearTimeout(telemetryBus.reconnectTimer);
      }
      void telemetryBus.probexClient?.close();
    };
  }, []);

  // Attach and preview can complete before React commits the session update.
  // Keep the preview only when it already belongs to the new session.
  useEffect(() => {
    const { confirmDownload: plan, setConfirmDownload } = useUiStore.getState();
    if (plan && (plan.elf !== elf || plan.chip !== selectedChipId || plan.core !== activeCore ||
        plan.transport !== probexSession?.activeTransport || plan.client !== telemetryBus.probexClient ||
        plan.xpiOverrides !== xpiOverrides || gdbServerRunning || offlineCrashDump)) setConfirmDownload(null);
  }, [elf, selectedChipId, probexSession?.activeTransport, activeCore, xpiOverrides, gdbServerRunning, offlineCrashDump]);

  // Select the source before React commits the new PC. Entering this mode
  // or choosing another tab manually must not snap back to a stationary PC.
  useLayoutEffect(() => {
    if (!followSource || offlineCrashDump) return;
    return useDebugStore.subscribe((state, prev) => {
      const pc = state.focusAddress ?? state.snapshot.pc;
      if (pc === (prev.focusAddress ?? prev.snapshot.pc) && state.followPc === prev.followPc &&
          state.selectedFrame === prev.selectedFrame) return;
      const owner = activeSourceFiles.find(file => sourceRow(file, pc) >= 0);
      if (!owner) return;
      const key = owner.path || owner.name;
      const fw = useFirmwareStore.getState();
      if (fw.selectedSourcePath !== key) fw.setSelectedSourcePath(key);
    });
  }, [followSource, activeSourceFiles, offlineCrashDump]);

  // 7. Only consume Rust samples on Desktop. Legacy links read RAM directly.
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && telemetryBus.probexClient?.isConnected()
  );
  const {liveWatch: canLiveWatch, rttRead} = deviceCapabilities(selectedChipId, probexSession);
  useEffect(() => {
    if (!canLiveWatch || isFlashing || offlineCrashDump || status !== 'running' || !liveRunningWatch || !hardwareAttachedNow) return;
    const client = telemetryBus.probexClient;
    if (!client || !client.isConnected()) return;

    let active = true;
    let busy = false;
    const timer = window.setInterval(() => {
      if (busy || telemetryBus.liveWritePending || !useDebugStore.getState().snapshot.watchVariables.length || telemetryBus.backgroundPaused || client.getSession()?.streaming || !client.isConnected()) return;
      busy = true;
      void (async () => {
        try {
          const epoch = telemetryBus.controlEpoch;
          const hart = client.getActiveCoreIndex();
          const revision = telemetryBus.liveWriteRevision;
          const current = () => active && revision === telemetryBus.liveWriteRevision && hart === client.getActiveCoreIndex() && epoch === telemetryBus.controlEpoch && !telemetryBus.backgroundPaused &&
            useDebugStore.getState().liveRunningWatch && !client.getSession()?.streaming &&
            client === telemetryBus.probexClient && useDebugStore.getState().status === 'running' &&
            !useSessionStore.getState().isFlashing;
          const retain = stoppedWatches(useDebugStore.getState().snapshot.watchVariables, selectedChipId, elf, hart);
          if (client.nativeSession && !gdbServerRunning) {
            const batch = await client.takeLiveWatch();
            if (!current() || !batch) return;
            const cache = telemetryBus.snapshotCache;
            for (const values of batch.frames) cache.applyNative(values, retain);
            if (batch.frames.length) {
              telemetryBus.liveSequence = batch.sequence;
              useDebugStore.getState().setSnapshot(cache.getSnapshot());
            } else if (batch.failures) {
              useDebugStore.getState().setSnapshot(cache.applyNative([], retain));
            }
            return;
          }
          const ranges = watchedSpans(true);
          for (const {address,length} of ranges) {
            if (!current()) return;
            const bytes =
              elf.header.architecture === 'ARM_CORTEX_M'
                ? await client.readMemory(address,length)
                : elf.header.architecture === 'RISCV_RV32'
                ? await client.readSba(address, length)
                : undefined;
            if (!bytes) continue;
            if (!current()) return;
            telemetryBus.snapshotCache.cache(address, bytes, retain);
          }
          if (ranges.length > 0) {
            useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.getSnapshot());
          }
        } catch {
          // ignore transient AHB bus busy
        } finally {
          busy = false;
        }
      })();
    }, 50);
    return () => { active = false; window.clearInterval(timer); };
  }, [elf, selectedChipId, hardwareAttachedNow, canLiveWatch, liveRunningWatch, status, isFlashing, offlineCrashDump, gdbServerRunning]);

  // 8. RTT Auto-Poll loop (paused during paced sampling)
  useEffect(() => {
    if (!rttRead || !rttAutoPoll || isFlashing || status !== 'running' || offlineCrashDump) return;
    const client = telemetryBus.probexClient;
    if (!client || !client.isConnected() || !probexSession?.activeTransport) return;

    const transport = probexSession.activeTransport;
    const sameOwner = () => client === telemetryBus.probexClient && client.isConnected() &&
      client.getSession()?.activeTransport === transport && client.getActiveCoreIndex() === activeCore;
    const poll = createRttPoll(client, rttCtrlAddr, terminalChannel, () =>
      sameOwner() && !client.getSession()?.streaming &&
      !telemetryBus.backgroundPaused && useDebugStore.getState().status === 'running' &&
      !useSessionStore.getState().isFlashing && !useFirmwareStore.getState().offlineCrashDump,
      text => appendRttInfo(text.replace(/\r?\n$/, ''), 'INFO', terminalChannel ? 'RTT1' : 'RTT0', text),
      terminalPeriod, message => appendRttInfo(message, 'WARN'), sameOwner,
    );
    const timer = window.setInterval(asyncCallback(poll.tick), terminalPeriod);
    return () => {
      poll.stop();
      window.clearInterval(timer);
    };
  }, [
    probexSession?.activeTransport,
    activeCore,
    rttRead,
    rttAutoPoll,
    rttCtrlAddr,
    isFlashing,
    terminalChannel,
    terminalPeriod,
    status,
    offlineCrashDump,
  ]);

  const sources = useFirmwareStore(s => s.localSourceFiles);
  useEffect(() => monitorWorkspace(elf, sources), [elf, sources]);
  const selected = useFirmwareStore(s => s.selectedSourcePath);
  const tabs = useFirmwareStore(s => s.openSourcePaths);
  const loading = useFirmwareStore(s => s.isParsingElf);
  const memory = useDebugStore(s => s.memoryFocusAddr);
  const serial = useSessionStore(s => s.selectedProbeSerial);
  const discoveredProbes = useSessionStore(s => s.discoveredProbes);
  const probeStatus = useSessionStore(s => s.probe.status);
  useEffect(() => {
    if (!serial || probexSession || isFlashing || probeStatus === 'connecting') return;
    ensureProbeTransports(serial);
  }, [serial, discoveredProbes, probexSession, isFlashing, probeStatus]);
  const attach = useSessionStore(s => s.savedAttach);
  useEffect(() => {
    if (loading || !elf.workspaceKey || offlineCrashDump) return;
    const persist = () => void saveWorkspace().catch(e =>
      useUiStore.getState().setErrorBanner('工作区保存失败 · ' + String(e)));
    let timer = window.setTimeout(persist, 250);
    // Ignore sampled values without serializing every snapshot in a React selector.
    const unsubscribe = useDebugStore.subscribe((state, previous) => {
      const next = state.snapshot.watchVariables, prev = previous.snapshot.watchVariables;
      if (next === prev || (next.length === prev.length && next.every((w, i) =>
        w.name === prev[i]!.name && w.address === prev[i]!.address && w.type === prev[i]!.type &&
        w.alias === prev[i]!.alias && w.unit === prev[i]!.unit && w.yMin === prev[i]!.yMin && w.yMax === prev[i]!.yMax &&
        w.plotEnabled === prev[i]!.plotEnabled && w.haltOnly === prev[i]!.haltOnly && w.typeName === prev[i]!.typeName))) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(persist, 250);
    });
    const flush = () => { dockController.saveActiveLayout(); persist(); };
    window.addEventListener('pagehide', flush);
    return () => { unsubscribe(); window.clearTimeout(timer); window.removeEventListener('pagehide', flush); };
  }, [
    elf.workspaceKey, loading, offlineCrashDump, sources, tabs, selected, codeViewMode, autoSplitSource, memory, serial, attach,
    breakpoints,
    watchpoints,
    rttCtrlAddr,
    elf.fileName,
    elf.header.architecture,
    selectedChipId,
    customSvd?.deviceName,
    loadedFlm?.fileName,
    pathRules,
    probexWsUrl,
    panelLayout,
  ]);

  // 11. Global Debugger Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Suppress browser reload even during programming and on key repeat.
      const palette = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k';
      if (!palette && !['F5', 'F6', 'F10', 'F11'].includes(e.key)) return;
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (useSessionStore.getState().isFlashing || e.repeat) return;
      if (palette) {
        useUiStore.getState().setCommandPaletteOpen((prev) => !prev);
        return;
      }
      const ui = useUiStore.getState();
      if (ui.commandPaletteOpen || ui.confirmDownload || useFirmwareStore.getState().offlineCrashDump ||
          useSessionStore.getState().gdbServerStatus.clientConnected ||
          document.querySelector('[aria-modal="true"], dialog[open], [role="alertdialog"]') ||
          (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest('input,textarea,select,[role="textbox"]')))) return;
      if (e.key === 'F5') {
        if (e.ctrlKey) void flashCurrentElf(true, true);
        else runTarget();
      } else if (e.key === 'F6') {
        haltTarget();
      } else if (e.key === 'F10') {
        void controlStep('over');
      } else if (e.key === 'F11') {
        void controlStep(e.shiftKey ? 'out' : 'into');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
