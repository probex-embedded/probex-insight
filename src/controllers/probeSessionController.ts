// SPDX-License-Identifier: BSD-3-Clause
import { ScopeRecording } from '../engine/scopeRecording';
import { importedCortexTarget, requiresCortexHalt } from '../engine/cortexPackRegistry';
import { createStore } from 'zustand/vanilla';
import { useI18nStore, workspaceNotice } from '../i18n';
import { cortexGdbFlashProfile, deviceCapabilities } from '../engine/deviceCapabilities';
import { supportsTransport } from '../engine/platform';
import { cortexDebugProfile, cortexGdbRamRanges, cortexTargetAp, supportsSwo, cortexPointFailure, cortexPointProfile, targetProfile } from '../engine/targetProfile';
import { decodeTapOrDpIdentity, type DetectedHardwareIdentity } from '../engine/targetDetection';
import { checkHpmRamEntry, xpiPreview } from '../engine/hpmXpiLoader';
import { memoryProfile } from '../engine/targetRegions';
import { ramPolicy } from '../engine/targetMemory';
import { dispatchPopoutRpc } from '../services/windowSync';
import { isLanProbeIdle, mergeLanProbes } from '../services/lanDiscovery';
import { stoppedWatches, readScalar } from '../engine/watchTypes';
import { currentScopePlan, reportScopeWarning, scopeRateWarning } from './scopeSampling';
import { scopeFrameSamples } from '../engine/scopeRates';
import { bindWebUsbSelection } from '../stores/useSessionStore';
import { parkedFlash, releaseParked, gdbPointPolicy, finishFlashRun, flashUncertain, forgetFlashStop, flashBusy, hasFlashRun, recoverFlashRun } from './flashPointController';
import { persistentSerial, preferredLink, resolveProbeLink, supportsLink } from '../engine/attachPreference';
import { TraceArchive } from '../engine/traceArchive';
import { inspectSegments, selectProbe } from '../engine/hardwareSession';
import { createGdbLog } from '../engine/probeBridge';
import { findChipById } from '../engine/chipDatabase';
import { InitScriptLineResult, runTargetInitScript } from '../engine/initScriptRunner';
import {
  massEraseTargetChip,
  parseBinImage,
  parseIntelHex,
  programAndVerifyTarget,
  unlockChipReadProtection,
  crc32Segments,
} from '../engine/flashProgrammer';
import { prepareWebCortex } from '../engine/webCortex';
import { programWithCortexEngine, syncBuiltinTransport } from '../engine/cortexEngine';
import {
  listProbeXUsbDevices,
  requestProbeXUsbDevice,
  ProbeXConnectionLink,
  ProbeXPeriodicSampleBatch,
  ProbeXSessionClient,
  ProbeXTauriUsbTransport,
  ProbeXWebUsbTransport,
  ProbeXWsBridgeTransport,
} from '../engine/probexClient';
import { ProbeXDebugTransportKind, ProbeXVoltagePreset, type ProbeXDebugTransportRecord } from '../engine/probexProtocol';
import { telemetryBus } from '../services/telemetryBus';
import {
  computeDownloadPlan,
  STORAGE_PROBEX_WS_URL_KEY,
  useDebugStore,
  useFirmwareStore,
  useSessionStore,
  useUiStore,
} from '../stores';
import {
  appendRttInfo,
  clearTarget,
  clearTemporaryBreakpoints,
  cancelTaskRefresh,
  requireHardware,
  restoreHardwareDebugResources,
  reflectExternalExecution,
  syncHardwareSnapshotOnHalt,
  u32ToLeBytes,
} from './debugExecutionController';
import { findRttSymbolAddress } from './workspaceIoController';

const MAX_SAMPLES = 400;

function refreshTraceThrottled(capture: TraceArchive): void {
  if (performance.now() - telemetryBus.lastStreamStatsSyncMs < 300) return;
  telemetryBus.lastStreamStatsSyncMs = performance.now();
  capture.flush();
  useDebugStore.getState().bumpTraceVersion();
}

function publishScopeStats(health: typeof telemetryBus.sampleMetrics) {
  if (health.syncTimer !== undefined) {
    clearTimeout(health.syncTimer);
    health.syncTimer = undefined;
  }
  const { waveformRing: rb, streamWatches } = telemetryBus;
  const n = rb.getLength();
  if (health !== telemetryBus.sampleMetrics || !n || telemetryBus.traceCapture) return;
  telemetryBus.lastStreamStatsSyncMs = performance.now();
  const span = rb.getTimestampAt(n - 1) - rb.getTimestampAt(0);
  useSessionStore.getState().setSampleHealth({
    rate: span > 0 ? Math.round((1000 * (n - 1)) / span) : 0,
    gaps: health.gaps,
    late: health.late,
  });
  useDebugStore.getState().setSamples(
    rb.exportWindowSlice(Math.max(0, n - MAX_SAMPLES), n, streamWatches.map(w => w.id))
  );
}

export function handlePeriodicProbeBatch(batch: ProbeXPeriodicSampleBatch): void {
  const health = telemetryBus.sampleMetrics;
  const gap = !!batch.gap || batch.seq !== undefined &&
    health.seq !== undefined &&
    batch.seq !== ((health.seq + 1) & 65535);
  if (gap) health.gaps++;
  health.seq = batch.seq;
  if (batch.late) health.late++;

  const watchVars = telemetryBus.streamWatches;
  const rb = telemetryBus.waveformRing;
  const { spans, bytes, offsets } = telemetryBus.streamLayout;
  if (!watchVars.length || batch.sampleBytes !== bytes || batch.records.some(r => r.data.length !== bytes)) return;

  if (batch.records.length > 0) {
    if (!health.recording) {
      const recording = new ScopeRecording(watchVars, message => {
        if (telemetryBus.sampleMetrics !== health || health.recording !== recording) return;
        const banner = useUiStore.getState().setErrorBanner;
        banner(workspaceNotice(useI18nStore.getState().locale, '原始采样存储异常，正在停止采集') + ' · ' + message);
        void telemetryBus.probexClient?.stopPeriodicSampling().catch(error => banner(String(error)));
      });
      health.recording = recording;
    }
    health.recording.append(batch, gap);
    // Both buffers copy the scalar columns synchronously. Reuse the decoder
    // scratch space instead of allocating a second array of sample objects.
    const values: Record<string, number> = {};
    for (const rec of batch.records) {
      const dv = new DataView(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
      for (let i = 0; i < watchVars.length; i++) {
        const w = watchVars[i]!;
        values[w.id] = readScalar(dv, offsets[i]!, w.type);
      }
      rb.push(rec.timestampMs, rb.getTotalWritten(), values, undefined, gap && rec === batch.records[0]);
    }

    const now = performance.now();
    const dbg = useDebugStore.getState();
    const active = telemetryBus.probexClient?.getSession()?.activeTransport;
    if (dbg.liveRunningWatch && (active?.rv?.sba || active?.arch === 'ARM_CORTEX_M') && dbg.status === 'running' && !telemetryBus.backgroundPaused &&
        now - telemetryBus.lastLivePublish >= 50) {
      telemetryBus.lastLivePublish = now;
      const latest = batch.records.at(-1)!.data;
      const cache = telemetryBus.snapshotCache;
      const retain = stoppedWatches(dbg.snapshot.watchVariables, useSessionStore.getState().selectedChipId,
        useFirmwareStore.getState().elf, telemetryBus.probexClient?.getActiveCoreIndex());
      for (const {address, length, offset} of spans)
        cache.cache(address, latest.subarray(offset, offset + length), retain);
      dbg.setSnapshot(cache.getSnapshot());
    }
  }
  // Ethernet DMA sends a burst of frames, then may pause for over 600 ms.
  // Publish the tail even if no more frames arrive in this capture.
  const delay = 240 - (performance.now() - telemetryBus.lastStreamStatsSyncMs);
  if (delay <= 0) publishScopeStats(health);
  else if (health.syncTimer === undefined) {
    health.syncTimer = setTimeout(() => publishScopeStats(health), delay);
  }
}

export function updateProbexWsUrl(url: string): void {
  localStorage.setItem(STORAGE_PROBEX_WS_URL_KEY, url);
  useSessionStore.getState().setProbe((prev) => ({ ...prev, probexWsUrl: url }));
}

let scanning = false;
let transportQueryPending: Promise<void> | null = null;
let connectionAttempt = 0;
// A new client owns a different transport instance, but the same physical
// interface. Wait for RELEASE and close even when the UI has already detached.
let closingSession: Promise<void> | undefined;

/**
 * Queries the selected ProbeX's firmware (`HELLO` + `ENUM_DEBUG_TRANSPORTS`) while
 * disconnected so the UI frequency selector always reflects real probe capabilities
 * instead of a hardcoded list.
 */
export function ensureProbeTransports(serial: string): void {
  // HELLO releases a probe's existing transport. A LAN selection must never
  // take over a remote session just to populate the clock dropdown.
  if (!serial || serial.startsWith('tcp://') || transportQueryPending || closingSession || probeEntryBusy.getState()) return;
  const state = useSessionStore.getState();
  if (
    state.probexSession ||
    state.isFlashing ||
    state.probe.status === 'connecting' ||
    telemetryBus.probexClient ||
    state.probeTransportsBySerial[serial]
  ) {
    return;
  }
  const device = state.discoveredProbes.find((d) => d.serialNumber === serial);
  if (!device) return;
  const task = (async () => {
    const transport =
      device.source === 'webusb'
        ? new ProbeXWebUsbTransport(serial, false)
        : new ProbeXTauriUsbTransport(serial);
    const client = new ProbeXSessionClient(transport, {
      targetChipId: () => useSessionStore.getState().selectedChipId,
      onWireLog: () => {},
      onSessionUpdate: () => {},
      onDisconnected: () => {},
      onPeriodicBatch: () => {},
      onMetricsDelta: () => {},
    });
    try {
      const transports = await client.discoverTransportsOnly();
      if (transports.length && useSessionStore.getState().discoveredProbes.includes(device)) {
        useSessionStore.getState().setProbeTransports(serial, transports);
      }
    } catch {
      // Leave the cache empty so a later scan can retry.
    }
  })();
  transportQueryPending = task;
  void task.finally(() => {
    if (transportQueryPending !== task) return;
    transportQueryPending = null;
    // Selection or enumeration may have changed while USB was busy.
    const latest = useSessionStore.getState();
    if (latest.selectedProbeSerial !== serial || !latest.discoveredProbes.includes(device)) {
      ensureProbeTransports(latest.selectedProbeSerial);
    }
  });
}

export function scanProbes(): void {
  if (scanning) return;
  scanning = true;
  const { setDiscoveredProbes, setSelectedProbeSerial, setProbe } = useSessionStore.getState();
  void listProbeXUsbDevices()
    .then((rawList) => {
      const list = mergeLanProbes(rawList);
      const state = useSessionStore.getState();
      if (JSON.stringify(list) === JSON.stringify(state.discoveredProbes)) {
        ensureProbeTransports(state.selectedProbeSerial);
        return;
      }
      setDiscoveredProbes(list);
      if (!probeEntryBusy.getState()) setSelectedProbeSerial((old) => selectProbe(list, old));
      const tcp = list.filter((device) => device.serialNumber.startsWith('tcp://')).length;
      appendRttInfo(`ProbeX · USB × ${list.length - tcp} · TCP × ${tcp}`);
    })
    .catch((err) => {
      setProbe((prev) => ({
        ...prev,
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    }).finally(() => { scanning = false; });
}

export function requestWebUsbProbe(): void {
  const { setDiscoveredProbes, selectedProbeSerial, setProbe } = useSessionStore.getState();
  const attempt = connectionAttempt;
  const { setErrorBanner } = useUiStore.getState();
  void requestProbeXUsbDevice()
    .then(async (picked) => {
      const list = await listProbeXUsbDevices();
      const merged = list.some((d) => d.serialNumber === picked.serialNumber) ? list : [...list, picked];
      setDiscoveredProbes(merged);
      if (attempt !== connectionAttempt || selectedProbeSerial !== useSessionStore.getState().selectedProbeSerial) return;
      await selectProbeSerial(picked.serialNumber);
      appendRttInfo(`WebUSB 已授权设备：${picked.productName} (${picked.serialNumber})`);
    })
    .catch((err) => {
      if (err instanceof Error && err.name === 'NotFoundError') return;
      const msg = err instanceof Error ? err.message : String(err);
      setErrorBanner(msg);
      setProbe((prev) => ({ ...prev, errorMessage: msg }));
    });
}

export async function disconnectProbeX(): Promise<void> {
  if (probeEntryBusy.getState()) return;
  await closeProbeSession();
}

async function closeProbeSession(): Promise<void> {
  const client = telemetryBus.probexClient;
  if (client && flashBusy(client)) return;
  if (!client || !flashUncertain(client)) useUiStore.getState().setErrorBanner(null);
  if (client && hasFlashRun(client) && client.isConnected() && !flashUncertain(client)) {
    telemetryBus.controlEpoch++;
    try {
      await finishFlashRun(client,true);
      useDebugStore.getState().setStatus('halted');
    } catch (err) { useUiStore.getState().setErrorBanner(String(err)); return; }
  }
  connectionAttempt++;
  const { running, recoveryRequired } = useSessionStore.getState().gdbServerStatus;
  if (running || recoveryRequired) {
    try {
      const invoke = desktopGdb()?.invoke;
      if (!invoke) throw Error('无法确认 GDB 已停止，保留当前连接');
      await invoke('probex_gdb_server_stop');
    } catch (err) {
      useUiStore.getState().setErrorBanner(err instanceof Error ? err.message : String(err));
      return;
    }
  }
  if (client !== telemetryBus.probexClient) return;
  useUiStore.getState().setConfirmDownload(null);
  clearTarget();
  telemetryBus.manualDisconnect = true;
  if (telemetryBus.reconnectTimer !== null) {
    window.clearTimeout(telemetryBus.reconnectTimer);
    telemetryBus.reconnectTimer = null;
  }
  telemetryBus.probexClient = null;
  clearTemporaryBreakpoints();
  const closing = client?.close().catch((err) => useUiStore.getState().setErrorBanner(String(err)));
  if (closing) closingSession = closing;
  const sess = useSessionStore.getState();
  sess.setGdbServerStatus(prev => ({ ...prev, running: false, clientConnected: false, recoveryRequired: false, threadCount: 0 }));
  sess.setProbexSession(null);
  sess.setProbe((prev) => ({
    ...prev,
    mode: 'probex-v2',
    activeBackend: 'probex-v2',
    status: 'disconnected',
    probeName: 'ProbeX · 未连接',
    errorMessage: undefined,
    packets: [
      ...prev.packets.slice(-118),
      createGdbLog(telemetryBus.packetIdSeq++, 'SYS', 'CLOSE', 'ProbeX USB V2.0 session closed'),
    ],
  }));
  try {
    await closing;
  } finally {
    if (closingSession === closing) closingSession = undefined;
  }
}

export const probeEntryBusy = createStore<boolean>(() => false);

async function attachEntry(client: ProbeXSessionClient, mode: 'debug' | 'passive' | 'halt',
  preview?: ProbeXDebugTransportRecord[], requested?: {kind: ProbeXDebugTransportKind; clockHz: number}) {
  const state = useSessionStore.getState();
  const chip = state.selectedChipId;
  const session = client.getSession();
  if (!session || probeEntryBusy.getState() || session.activeTransport || client.targetId !== chip) return;
  probeEntryBusy.setState(true);
  const ui = useUiStore.getState();
  ui.setErrorBanner(null);
  state.setProbe(prev => ({ ...prev, status: 'connecting' }));
  const current = () => telemetryBus.probexClient === client && client.isConnected() &&
    useSessionStore.getState().selectedChipId === chip;
  try {
    if (targetProfile(chip).cortexEngine?.builtin) await syncBuiltinTransport(chip);
    if (!current()) return;
    if (session.targetLost && (client.nativeSession || client.hasRvTriggers() || hasFlashRun(client)))
      throw Error('Previous debug resources require an explicit USB disconnect');
    const pref = preferredLink(state.selectedProbeSerial, chip, state.savedAttach);

    const attach = requested ?? resolveProbeLink(chip, preview ?? session.transports, pref);
    if (!attach || !supportsLink(session.transports, attach)) throw Error('Unsupported target interface or clock');
    if (mode === 'passive' && (attach.kind === ProbeXDebugTransportKind.WchSdi || attach.kind === ProbeXDebugTransportKind.WchRvswd))
      throw Error('Passive attach is unavailable for this interface');
    // A verified restore needs the selected AP and a halted executor.
    // Passive and run-on-attach modes must never write a pending journal.
    if (mode !== 'halt') await recoverFlashRun(client, state.selectedProbeSerial, true);
    if (!current()) return;
    useDebugStore.getState().setStatus('uncertain');
    await client.attachTransport(attach.kind, attach.clockHz, mode === 'halt' ? 'debug' : mode);
    if (!current()) return;
    const core = targetProfile(chip).cores?.[0]?.[0] ?? client.getActiveCoreIndex();
    if (core !== client.getActiveCoreIndex()) await client.selectTargetCore(core);
    if (!current()) return;
    state.setActiveCoreIndex(client.getActiveCoreIndex());
    const inspect = mode === 'halt' && client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M';
    let stop = inspect ? await client.haltForInspection() : await client.pollTargetHalted();
    if (!current()) return;
    if (!inspect && mode === 'halt' && !stop.halted) {
      await client.halt(false);
      if (!current()) return;
      stop = await client.pollTargetHalted();
      if (!current()) return;
      if (!stop.halted) throw Error('Target did not halt');
    }
    if (mode === 'halt') {
      if (!stop.halted) throw Error('Cannot restore Flash before confirming halt');
      await recoverFlashRun(client, state.selectedProbeSerial);
      if (!current()) return;
    }
    useDebugStore.setState({ disconnectedSnapshot: null, status: stop.halted ? 'halted' : 'running' });
    if (stop.halted) await syncHardwareSnapshotOnHalt(client, stop.pc);
    if (current()) return client;
  } catch (error) {
    if (!current()) return;
    const failure = await client.failTargetEntry(error);
    if (!current()) return;
    useDebugStore.getState().setStatus('uncertain');
    ui.setErrorBanner(String(failure));
  } finally {
    probeEntryBusy.setState(false);
    if (current()) state.setProbe(prev => ({ ...prev, status: 'connected' }));
  }
}

export async function detectTargetFromProbe(): Promise<DetectedHardwareIdentity | null> {
  if (useFirmwareStore.getState().isParsingElf || useFirmwareStore.getState().offlineCrashDump) {
    return null;
  }
  const state = useSessionStore.getState();
  const active = state.probexSession?.activeTransport;
  if (active) {
    return decodeTapOrDpIdentity(active.arch, active.kind, active.idcodeOrDpidr);
  }
  if (
    state.isFlashing ||
    state.probe.status === 'connecting' ||
    probeEntryBusy.getState() ||
    state.probexSession?.reconnectRequired
  ) {
    return null;
  }
  const serial = state.selectedProbeSerial;
  if (state.probe.hostEnvironment === 'tauri' && !serial && !telemetryBus.probexClient) {
    useUiStore.getState().setErrorBanner('请按序列号选择 USB 调试器');
    return null;
  }

  probeEntryBusy.setState(true);
  try {
    if (closingSession) await closingSession;
    if (transportQueryPending) await transportQueryPending.catch(() => undefined);
    const liveClient = telemetryBus.probexClient;
    if (liveClient && liveClient.isConnected() && !liveClient.getSession()?.activeTransport) {
      return await liveClient.probeTargetIdentity();
    }
    const latest = useSessionStore.getState();
    const device = latest.discoveredProbes.find((d) => d.serialNumber === serial);
    const transport =
      latest.probe.hostEnvironment === 'tauri' && (!device || device.source !== 'webusb')
        ? new ProbeXTauriUsbTransport(serial || undefined)
        : new ProbeXWebUsbTransport(serial || undefined, false);
    const tempClient = new ProbeXSessionClient(transport, {
      targetChipId: () => useSessionStore.getState().selectedChipId,
      onWireLog: () => {},
      onSessionUpdate: () => {},
      onDisconnected: () => {},
      onPeriodicBatch: () => {},
      onMetricsDelta: () => {},
    });
    try {
      const sess = await tempClient.connectAndDiscover();
      if (serial && sess.transports.length) {
        useSessionStore.getState().setProbeTransports(serial, sess.transports);
      }
      return await tempClient.probeTargetIdentity();
    } finally {
      await tempClient.close().catch(() => undefined);
    }
  } finally {
    probeEntryBusy.setState(false);
  }
}

export async function selectProbeSerial(serial: string): Promise<void> {
  const state = useSessionStore.getState();
  if (serial === state.selectedProbeSerial) return;
  if (state.isFlashing || state.probe.status === 'connecting' || probeEntryBusy.getState()) return;
  if (!state.probexSession) {
    state.setSelectedProbeSerial(serial);
    return;
  }
  if (state.probexSession.activeTransport || state.probexSession.reconnectRequired) return;
  // closeProbeSession publishes disconnected before the native close completes.
  // Keep attach/download excluded until the new selection has been committed.
  probeEntryBusy.setState(true);
  try {
    await closeProbeSession();
    const after = useSessionStore.getState();
    if (after.selectedProbeSerial === state.selectedProbeSerial && !after.probexSession) {
      after.setSelectedProbeSerial(serial);
    }
  } finally {
    probeEntryBusy.setState(false);
  }
}

export async function connectProbeX(link: ProbeXConnectionLink, intent: 'attach' | 'download' | 'probe' | 'halt' = 'attach') {
  if (link === 'virtual-v2') return requireHardware();
  if (useFirmwareStore.getState().isParsingElf || useFirmwareStore.getState().offlineCrashDump) return;
  const sessState = useSessionStore.getState();
  if (!sessState.selectedChipId) {
    useUiStore.getState().setErrorBanner('请先选择目标设备');
    return;
  }
  if (sessState.probe.status === 'connecting' || sessState.isFlashing || probeEntryBusy.getState()) return;
  const mode = intent === 'attach' ? 'passive' : intent === 'halt' ? 'halt' : 'debug';
  if (sessState.probexSession) {
    const existing = telemetryBus.probexClient;
    if (existing && !sessState.probexSession.activeTransport && intent !== 'probe')
      return attachEntry(existing, mode);
    return;
  }
  if (link === 'tauri-usb' && !sessState.selectedProbeSerial) {
    useUiStore.getState().setErrorBanner('请按序列号选择 USB 调试器');
    return;
  }

  telemetryBus.manualDisconnect = false;
  if (telemetryBus.reconnectTimer !== null) {
    window.clearTimeout(telemetryBus.reconnectTimer);
    telemetryBus.reconnectTimer = null;
  }

  const attempt = ++connectionAttempt;
  const { setProbe, setProbexSession } = sessState;
  const preferredSn = sessState.selectedProbeSerial || undefined;

  const { setErrorBanner } = useUiStore.getState();
  setProbe(prev => ({ ...prev, status: 'connecting', errorMessage: undefined }));
  setErrorBanner(null);

  return (async () => {
    if (closingSession) await closingSession;
    if (transportQueryPending) await transportQueryPending.catch(() => undefined);
    if (attempt !== connectionAttempt) return;
    if (telemetryBus.probexClient) {
      const previous = telemetryBus.probexClient;
      telemetryBus.probexClient = null;
      await previous.close().catch(err => setErrorBanner(String(err)));
      if (attempt !== connectionAttempt) return;
    }

    const transport =
      link === 'webusb'
        ? new ProbeXWebUsbTransport(preferredSn)
        : link === 'ws-usb-daemon'
        ? new ProbeXWsBridgeTransport(sessState.probe.probexWsUrl)
        : new ProbeXTauriUsbTransport(preferredSn);

    // Keep individual USB frames off React's render path. Publish all counts
    // together and discard pending deltas when a session is replaced.
    let metrics = { framesRx: 0, bytesRx: 0, rpcTx: 0, rpcRx: 0, latencyMs: undefined as number | undefined };
    let pendingMetrics = false;
    let attached = false;
    // An idle probe can be retargeted after a failed attach or a release.
    // Late cleanup of an attached or retired client must keep its own profile.
    let boundChip = sessState.selectedChipId;
    const client: ProbeXSessionClient = new ProbeXSessionClient(transport, {
      targetChipId: () => client === telemetryBus.probexClient && !client.getSession()?.activeTransport
        ? useSessionStore.getState().selectedChipId : boundChip,
      onWireLog: (ev) => {
        useSessionStore.getState().setProbe((prev) => ({
          ...prev,
          packets: [
            ...prev.packets.slice(-118),
            createGdbLog(telemetryBus.packetIdSeq++, ev.direction, ev.raw, ev.summary),
          ],
        }));
      },
      onSessionUpdate: (sess) => {
        if (telemetryBus.probexClient !== client) return;
        if (sess?.activeTransport) boundChip = useSessionStore.getState().selectedChipId;
        if (sess) attached = !!sess.activeTransport;
        if (sess && !preferredSn && transport instanceof ProbeXWebUsbTransport && transport.serialNumber &&
            !useSessionStore.getState().selectedProbeSerial) {
          bindWebUsbSelection(transport.serialNumber);
          scanProbes();
        }
        if (!sess?.streaming && telemetryBus.traceCapture) {
          telemetryBus.traceCapture.finish();
          useDebugStore.getState().bumpTraceVersion();
          telemetryBus.traceCapture = null;
        }
        if (!sess?.streaming && telemetryBus.sampleMetrics.syncTimer !== undefined)
          publishScopeStats(telemetryBus.sampleMetrics);
        if (sess?.streaming && performance.now() - telemetryBus.lastSessionSyncMs < 250) return;
        telemetryBus.lastSessionSyncMs = sess?.streaming ? performance.now() : 0;
        useSessionStore.getState().setProbexSession(sess);
        if (sess) {
          useSessionStore.getState().setProbe((prev) => ({
            ...prev,
            mode: 'probex-v2',
            activeBackend: 'probex-v2',
            status: probeEntryBusy.getState() ? 'connecting' : 'connected',
            probeName: `${sess.firmware.profileName} (${sess.link})`,
          }));
        }
      },
      onCortexQuery: query => new Promise(resolve => useSessionStore.getState().setCortexQuery({ query, resolve })),
      onCortexQueryEnd: () => useSessionStore.getState().answerCortexQueryDialog(null),
      onSamplingError: (msg) => useUiStore.getState().setErrorBanner(msg),
      onPeriodicBatch: batch => {
        if (client === telemetryBus.probexClient && client.getSession()?.streaming) handlePeriodicProbeBatch(batch);
      },
      onDisconnected: (reason) => {
        if (telemetryBus.probexClient !== client) return;
        telemetryBus.probexClient = null;
        useUiStore.getState().setConfirmDownload(null);
        // Retain only a read-only display of the last stop. Invalidate all live caches.
        const { snapshot, disconnectedSnapshot } = useDebugStore.getState();
        clearTarget();
        clearTemporaryBreakpoints();
        useDebugStore.setState({ disconnectedSnapshot: disconnectedSnapshot ?? snapshot, status: 'uncertain' });
        useSessionStore.getState().setGdbServerStatus(prev => ({ ...prev, running: false, clientConnected: false, threadCount: 0 }));
        useSessionStore.getState().setProbexSession(null);
        useSessionStore.getState().setProbe((prev) => ({
          ...prev,
          mode: 'probex-v2',
          activeBackend: 'probex-v2',
          status: 'disconnected',
          probeName: 'ProbeX · 未连接',
          errorMessage: reason,
        }));
        const previous = useSessionStore.getState();
        const serial = previous.selectedProbeSerial;
        if (!attached || telemetryBus.manualDisconnect || !previous.autoReconnect ||
            (link !== 'tauri-usb' && link !== 'webusb') || !persistentSerial(serial)) return;

        appendRttInfo(`调试器断连 (${reason || 'link lost'})，等待 ${serial} 重新上线`, 'WARN');
        const lan = link === 'tauri-usb' && serial.startsWith('tcp://');
        let reconnectAttempt = attempt;
        const stillWaiting = () => {
          const now = useSessionStore.getState();
          return reconnectAttempt === connectionAttempt && now.autoReconnect && !telemetryBus.manualDisconnect &&
            now.selectedProbeSerial === serial && now.selectedChipId === previous.selectedChipId &&
            now.savedAttach === previous.savedAttach && !now.probexSession && now.probe.status !== 'connecting';
        };
        const reconnect = () => {
          telemetryBus.reconnectTimer = null;
          if (!stillWaiting()) return;
          // The UI inventory can still contain the unplugged device. Never
          // open a stale or ambiguous serial, or take over a newer selection.
          const online = lan
            ? isLanProbeIdle(serial)
            : listProbeXUsbDevices().then(devices =>
              devices.filter(d => d.source === link && d.serialNumber === serial).length === 1);
          void online.catch(() => false).then(async available => {
            if (!stillWaiting()) return;
            if (available) {
              const opening = connectProbeX(link, 'probe');
              if (!lan) return opening;
              // The TCP listener can still be releasing the check socket or
              // have become busy again. Retry only while we own this attempt.
              reconnectAttempt = connectionAttempt;
              await opening;
              if (!stillWaiting()) return;
            }
            telemetryBus.reconnectTimer = window.setTimeout(reconnect, 2500);
          });
        };
        scanProbes();
        telemetryBus.reconnectTimer = window.setTimeout(reconnect, 1500);
      },
      onMetricsDelta: (d) => {
        metrics.framesRx += d.framesRx ?? 0;
        metrics.bytesRx += d.bytesRx ?? 0;
        metrics.rpcTx += d.rpcTx ?? 0;
        metrics.rpcRx += d.rpcRx ?? 0;
        metrics.latencyMs = d.latencyMs ?? metrics.latencyMs;
        if (pendingMetrics) return;
        pendingMetrics = true;
        window.setTimeout(() => {
          pendingMetrics = false;
          if (telemetryBus.probexClient !== client) return;
          const delta = metrics;
          metrics = { framesRx: 0, bytesRx: 0, rpcTx: 0, rpcRx: 0, latencyMs: undefined };
          useSessionStore.getState().setProbe(prev => ({
            ...prev,
            metrics: {
              framesRx: prev.metrics.framesRx + delta.framesRx,
              bytesRx: prev.metrics.bytesRx + delta.bytesRx,
              rpcTx: prev.metrics.rpcTx + delta.rpcTx,
              rpcRx: prev.metrics.rpcRx + delta.rpcRx,
              lastLatencyMs: delta.latencyMs ?? prev.metrics.lastLatencyMs,
            },
          }));
        }, 200);
      },
    });

    if (transport instanceof ProbeXTauriUsbTransport) {
      transport.onExternal = state => reflectExternalExecution(client, state);
    }
    client.setWireLoggingEnabled(sessState.wireCaptureEnabled);
    telemetryBus.probexClient = client;

    try {
      const sess = await client.connectAndDiscover();
      appendRttInfo(
        `ProbeX V2.0 connected: ${sess.firmware.profileName} v${sess.firmware.version} (${sess.tunnels.length} tunnels)`
      );

      if (intent !== 'probe' && client === telemetryBus.probexClient)
        return await attachEntry(client, mode, sessState.probeTransportsBySerial[sessState.selectedProbeSerial]);
    } catch (err) {
      await client.close().catch(() => undefined);
      if (telemetryBus.probexClient !== client) return;
      telemetryBus.probexClient = null;
      setProbexSession(null);
      const msg = err instanceof Error ? err.message : String(err);
      setErrorBanner(msg);
      setProbe((prev) => ({
        ...prev,
        status: 'error',
        errorMessage: msg,
      }));
    }
  })();
}

function waitForFlashRecovery(retry: () => void) {
  const client = telemetryBus.probexClient;
  if (!client || !hasFlashRun(client)) return false;
  if (parkedFlash(client)) {
    void releaseParked(client).then(retry).catch(error => useUiStore.getState().setErrorBanner(String(error)));
  } else {
    useUiStore.getState().setErrorBanner('Halt to restore Flash breakpoints first');
  }
  return true;
}

export function attachTransport(kind: ProbeXDebugTransportKind, clockHz: number): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  const client = telemetryBus.probexClient;
  if (!client) return;
  if (!supportsTransport(client.targetId, kind) || !supportsLink(client.getSession()?.transports ?? [], {kind, clockHz})) {
    useUiStore.getState().setErrorBanner('Select a supported interface and clock');
    return;
  }
  const attach = () => {
    if (client === telemetryBus.probexClient)
      void attachEntry(client, targetProfile(client.targetId).wch || requiresCortexHalt(importedCortexTarget(client.targetId)) ? 'halt' : 'passive', undefined, {kind, clockHz});
  };
  if (client.getSession()?.activeTransport) {
    if (waitForFlashRecovery(() => attachTransport(kind, clockHz))) return;
    releaseActiveTransport(attach, kind);
  } else attach();
}

export function releaseTransport(): void {
  if (waitForFlashRecovery(() => releaseTransport())) return;
  releaseActiveTransport();
}

function releaseActiveTransport(afterRelease?: () => void, next?: ProbeXDebugTransportKind): void {
  const client = telemetryBus.probexClient;
  if (!client) return;
  const state = useSessionStore.getState();
  if (probeEntryBusy.getState() || state.isFlashing || state.gdbServerStatus.running || telemetryBus.controlPending) {
    useUiStore.getState().setErrorBanner('Stop GDB or finish the current debug operation before release');
    return;
  }
  useUiStore.getState().setConfirmDownload(null);
  probeEntryBusy.setState(true);
  let releasing = false;
  const release = async () => {
    const profile = targetProfile(client.targetId).cortexEngine;
    const active = client.getSession()?.activeTransport;
    if (next === ProbeXDebugTransportKind.ArmJtag && active?.kind === ProbeXDebugTransportKind.ArmSwd &&
        profile?.builtin && profile.deviceName === 'CY8C624ABZI-S2D44') {
      if (client.getSession()?.streaming) throw Error('请先停止采样再切换 JTAG');
      const pins = await client.readMemory(0x40300064, 4);
      if (client !== telemetryBus.probexClient || client.getSession()?.activeTransport !== active)
        throw Error('Cortex-M session changed');
      if (pins[0] !== 0x1d || pins[1] !== 0x1d)
        throw Error('P6.4/P6.5 未配置为 JTAG，请检查 UART 复用。已保留 SWD 连接');
    }
    releasing = true;
    clearTarget();
    await client.releaseTransport();
  };
  void release().finally(() => {
    probeEntryBusy.setState(false);
    if (client === telemetryBus.probexClient) state.setProbe(prev => ({ ...prev, status: 'connected' }));
  }).then(afterRelease).catch((err) => {
    if (client !== telemetryBus.probexClient) return;
    const message = err instanceof Error ? err.message : String(err);
    if (!releasing) {
      useUiStore.getState().setErrorBanner(workspaceNotice(useI18nStore.getState().locale, message));
      return;
    }
    useDebugStore.getState().setStatus('uncertain');
    useUiStore.getState().setErrorBanner(String(err));
    useSessionStore.getState().setProbe((prev) => ({
      ...prev,
      errorMessage: err instanceof Error ? err.message : String(err),
    }));
  });
}

export function connectUnderReset(kind: ProbeXDebugTransportKind, clockHz: number): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  const client = telemetryBus.probexClient;
  const state = useSessionStore.getState();
  const session = client?.getSession();
  if (!client || !session || session.reconnectRequired || !client.isConnected() ||
      probeEntryBusy.getState() || state.probe.status === 'connecting' || state.isFlashing ||
      state.gdbServerStatus.running || telemetryBus.backgroundPaused || telemetryBus.switchingCore) return;
  const chip = state.selectedChipId;
  const current = () => client === telemetryBus.probexClient && client.isConnected() &&
    useSessionStore.getState().selectedChipId === chip;
  if (waitForFlashRecovery(() => { if (current()) connectUnderReset(kind, clockHz); })) return;

  // RELEASE temporarily clears activeTransport. Keep the original target
  // selected until nRST release and all of the client's cleanup have finished.
  probeEntryBusy.setState(true);
  state.setProbe(prev => ({ ...prev, status: 'connecting', errorMessage: undefined }));
  useUiStore.getState().setConfirmDownload(null);
  cancelTaskRefresh();
  telemetryBus.controlEpoch++;
  telemetryBus.controlPending++;
  useDebugStore.getState().setStatus('uncertain');
  void (async () => {
    try {
      if (session.targetLost && (client.nativeSession || client.hasRvTriggers() || hasFlashRun(client)))
        throw Error('Previous debug resources require an explicit USB disconnect');
      await recoverFlashRun(client, state.selectedProbeSerial, true);
      if (!current()) return;
      const res = await client.connectUnderReset(kind, clockHz);
      if (!current()) return;
      state.setActiveCoreIndex(client.getActiveCoreIndex());
      await restoreHardwareDebugResources(client);
      if (!current()) return;
      useDebugStore.getState().setStatus('halted');
      appendRttInfo(
        `Connect-Under-Reset ok: ${res.name} @ ${(res.clockHz / 1e6).toFixed(2)} MHz · ID=0x${res.idcodeOrDpidr.toString(16).padStart(8, '0')}`
      );
      await syncHardwareSnapshotOnHalt(client);
    } catch (err) {
      if (current()) state.setProbe(prev => ({
        ...prev, errorMessage: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      telemetryBus.controlPending--;
      probeEntryBusy.setState(false);
      if (current()) state.setProbe(prev => ({ ...prev, status: 'connected' }));
    }
  })();
}

export function setVoltagePreset(preset: ProbeXVoltagePreset): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  const client = telemetryBus.probexClient;
  if (!client) return;
  void client.setVoltagePreset(preset).catch((err) => {
    useSessionStore.getState().setProbe((prev) => ({
      ...prev,
      errorMessage: err instanceof Error ? err.message : String(err),
    }));
  });
}

export function togglePeriodicStream(enable: boolean, periodUs: number, trace?: boolean): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  if (waitForFlashRecovery(() => togglePeriodicStream(enable, periodUs, trace))) return;
  if (dispatchPopoutRpc({ op: 'togglePeriodicStream', enable, periodUs, trace })) return;
  const client = telemetryBus.probexClient;
  if (!client) return;
  if (!enable) {
    void client.stopPeriodicSampling().catch((err) => {
      useSessionStore.getState().setProbe((prev) => ({
        ...prev,
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    });
    return;
  }

  const { status } = useDebugStore.getState();
  const { activeView, setErrorBanner } = useUiStore.getState();
  const { elf } = useFirmwareStore.getState();
  const { selectedChipId, setSampleHealth } = useSessionStore.getState();

  try {
    if (status !== 'running') throw Error('请先运行目标');
    const caps = deviceCapabilities(selectedChipId, client.getSession());
    if (trace ?? activeView === 'rtos-trace') {
      if (client.getSession()?.streaming) throw Error('请先停止当前采集');
      if (!caps.systemView || useSessionStore.getState().gdbServerStatus.running)
        throw Error('SystemView 需要 USB RTT 上下行支持，并且 GDB 服务已停止');
      const rtt = findRttSymbolAddress(elf);
      if (!rtt.autoDiscovered || !memoryProfile(selectedChipId)) {
        throw Error('需要已配置 RAM 的目标和包含 _SEGGER_RTT 的 SystemView ELF');
      }
      setErrorBanner(null);
      const capture = new TraceArchive();
      telemetryBus.traceCapture = telemetryBus.traceArchive = capture;
      useDebugStore.getState().bumpTraceVersion();
      client.startSystemView(rtt.addr, (bytes, channel) => {
        capture.feed(bytes, channel);
        refreshTraceThrottled(capture);
      });
      return;
    }

    if (!caps.periodic) throw Error('调试器不支持连续周期采样');
    if (client.getSession()?.streaming || client.getActiveStreamTag() !== null)
      throw Error('请等待上一条周期采样结束');
    const { watches, layout, regions, rates, error } = currentScopePlan(client.getSession(), client.getActiveCoreIndex());
    const locale = useI18nStore.getState().locale;
    if (error) return setErrorBanner(workspaceNotice(locale, error));
    if (!rates.periods.includes(periodUs)) return reportScopeWarning(scopeRateWarning(rates, periodUs, locale));
    telemetryBus.resetScope(periodUs);
    telemetryBus.streamLayout = layout;
    telemetryBus.lastLivePublish = 0;
    setSampleHealth({ rate: 0, gaps: 0, late: 0 });
    useDebugStore.getState().setSamples([]);
    telemetryBus.streamWatches = watches;
    setErrorBanner(null);
    void client
      .startPeriodicSampling(regions, periodUs, scopeFrameSamples(rates, periodUs), true)
      .catch((err) => setErrorBanner(String(err)));
  } catch (err) {
    setErrorBanner(String(err));
  }
}

export function toggleWireCapture(enabled: boolean): void {
  useSessionStore.getState().setWireCaptureEnabled(enabled);
  telemetryBus.probexClient?.setWireLoggingEnabled(enabled);
}

export function sendRawProbeXFrame(
  tunnelId: number,
  opcode: number,
  aux: number,
  payloadHex: string
): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  const client = telemetryBus.probexClient;
  if (!client) return;
  const cleanHex = payloadHex.replace(/[^0-9a-fA-F]/g, '');
  const payload = new Uint8Array(Math.floor(cleanHex.length / 2));
  for (let i = 0; i < payload.length; i++) {
    payload[i] = Number.parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
  }
  void client.sendRawRequest(tunnelId, opcode, payload, aux).catch((err) => {
    useSessionStore.getState().setProbe((prev) => ({
      ...prev,
      errorMessage: err instanceof Error ? err.message : String(err),
    }));
  });
}

export function clearPackets(): void {
  useSessionStore.getState().setProbe((prev) => ({ ...prev, packets: [] }));
}

async function withProgrammingLease<T>(
  client: ProbeXSessionClient,
  run: () => Promise<T>,
  progress: boolean,
  afterRelease?: (result: T) => Promise<void>,
  beforeLease?: () => Promise<void>,
) {
  const session = useSessionStore.getState();
  const ui = useUiStore.getState();
  if (useFirmwareStore.getState().offlineCrashDump) return;
  if (parkedFlash(client)) {
    try { await releaseParked(client); }
    catch (error) { ui.setErrorBanner(String(error)); return; }
  }
  if (useFirmwareStore.getState().offlineCrashDump || client !== telemetryBus.probexClient ||
      useSessionStore.getState().gdbServerStatus.running || hasFlashRun(client) ||
      useSessionStore.getState().isFlashing || telemetryBus.executingStep || telemetryBus.controlPending) {
    ui.setErrorBanner('调试操作尚未结束');
    return;
  }
  if (progress) session.setFlashProgress(null);
  session.setIsFlashing(true);
  let released = false;
  try {
    if (beforeLease) await beforeLease();
    await client.programming(true);
    let result: T;
    try {
      result = await run();
    } finally {
      await client.programming(false);
    }
    // RunTo needs the native executor. Keep UI controls gated until its stop is published.
    released = true;
    if (client !== telemetryBus.probexClient) throw Error("Debug session changed");
    await afterRelease?.(result);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (progress && !released) {
      const last = useSessionStore.getState().flashProgress;
      if (last && client === telemetryBus.probexClient) useDebugStore.getState().setStatus('uncertain');
      session.setFlashProgress({
        percent: 0, bytesDone: 0, bytesTotal: 0, speedKBps: 0, crc32: 0, ...last,
        stage: 'error', message: `${last ? last.message + ' · ' : ''}烧录失败: ${message}`,
      });
    }
    ui.setErrorBanner(message);
  } finally {
    session.setIsFlashing(false);
  }
}

export function flashCurrentElf(verify: boolean, resetAfter: boolean, confirmed = false) {
  return downloadEntry(verify, resetAfter, confirmed).catch(error => useUiStore.getState().setErrorBanner(String(error)));
}

async function downloadEntry(verify: boolean, resetAfter: boolean, confirmed: boolean) {
  const state = useSessionStore.getState();
  const firmware = useFirmwareStore.getState();
  if (probeEntryBusy.getState() || state.isFlashing || state.probe.status === 'connecting') return;
  if (firmware.offlineCrashDump || state.gdbServerStatus.running || telemetryBus.controlPending || telemetryBus.executingStep) return;
  if (!confirmed && !state.probexSession?.activeTransport) {
    if (!state.selectedChipId) {
      useUiStore.getState().setErrorBanner('请先选择目标设备并连接 ProbeX');
      return;
    }
    if (!firmware.elf?.fileSize || firmware.diskElfPending || firmware.isParsingElf || firmware.offlineCrashDump) return;
    const plan = computeDownloadPlan(firmware.elf, state.selectedChipId, firmware.importFailed,
      firmware.isParsingElf, firmware.offlineCrashDump, state.xpiFlashOverrides[state.selectedChipId]);
    if (!plan?.segments) {
      useUiStore.getState().setErrorBanner(plan?.error ?? '请先成功加载 ELF');
      return;
    }
    const client = await connectProbeX(state.probe.hostEnvironment === 'tauri' ? 'tauri-usb' : 'webusb', 'download');
    if (!client || client !== telemetryBus.probexClient || firmware.elf !== useFirmwareStore.getState().elf ||
        state.selectedChipId !== useSessionStore.getState().selectedChipId) return;
  }
  const client = telemetryBus.probexClient;
  const current = useSessionStore.getState();
  if (client && targetProfile(current.selectedChipId).memory &&
      (client.targetId !== current.selectedChipId ||
       !deviceCapabilities(current.selectedChipId, client.getSession(), client.getActiveCoreIndex()).canDownload)) {
    useUiStore.getState().setConfirmDownload(null);
    useUiStore.getState().setErrorBanner('请检查目标、调试接口与下载能力，切换至 Hart 0 并停止采样。');
    return;
  }
  await programCurrentElf(verify, resetAfter, confirmed);
}

export function atMain(pc: number | undefined, main: number, arch: string) {
  if (pc === undefined) return false;
  return arch === 'ARM_CORTEX_M' ? (pc & ~1) === (main & ~1) : (pc >>> 0) === (main >>> 0);
}

export async function programCurrentElf(verify: boolean, resetAfter: boolean, confirmed = false, ramOnly = false) {
  const client = telemetryBus.probexClient;
  const ui = useUiStore.getState();
  const fw = useFirmwareStore.getState();
  const sess = useSessionStore.getState();

  if (!client || !client.isConnected() || !client.getSession()?.activeTransport) {
    if (confirmed) ui.setConfirmDownload(null);
    ui.setErrorBanner('请先连接 ProbeX 并 Attach 调试接口后再执行烧录。');
    return;
  }
  if (fw.offlineCrashDump || sess.gdbServerStatus.running || telemetryBus.executingStep || telemetryBus.controlPending) {
    ui.setConfirmDownload(null);
    return;
  }
  const activeProfile = targetProfile(sess.selectedChipId);
  if (!activeProfile.wch && !activeProfile.memory && !activeProfile.cortexM && !activeProfile.cortexEngine && client.getLinkKind() !== 'virtual-v2') {
    ui.setErrorBanner('当前目标未配置下载算法');
    return;
  }

  if (fw.diskElfPending) {
    if (confirmed) ui.setConfirmDownload(null);
    ui.setErrorBanner('ELF 已更新，请先断开调试器以重载新版本。');
    return;
  }

  const pending = ui.confirmDownload;
  if (confirmed && !pending) return;
  if (confirmed && !activeProfile.cortexEngine && pending?.transport && (pending.transport !== client.getSession()?.activeTransport ||
      pending.core !== client.getActiveCoreIndex() || pending.client !== client || pending.chip !== sess.selectedChipId ||
      pending.elf !== fw.elf || pending.session !== client.getDesktopSessionId?.())) {
    ui.setConfirmDownload(null);
    ui.setErrorBanner('Download session changed');
    return;
  }
  const external = confirmed && !ramOnly ? ui.confirmDownload?.external : undefined;
  if (external && (pending?.client !== client || pending.transport !== client.getSession()?.activeTransport ||
      pending.core !== client.getActiveCoreIndex() || client.targetId !== sess.selectedChipId ||
      pending.xpiOverrides !== sess.xpiFlashOverrides[sess.selectedChipId] || client.getSession()?.streaming ||
      pending.chip !== sess.selectedChipId || pending.elf !== fw.elf ||
      pending.session !== client.getDesktopSessionId?.() || fw.offlineCrashDump ||
      (pending.webTransport && pending.webTransport !== client.getSession()?.activeTransport))) {
    ui.setConfirmDownload(null);
    ui.setErrorBanner('DFP download session changed');
    return;
  }
  const xpiOverrides = sess.xpiFlashOverrides[sess.selectedChipId];
  const downloadPlan = external
    ? { segments: external.segments, kind: ui.confirmDownload?.kind, main: undefined, error: undefined }
    : computeDownloadPlan(fw.elf, sess.selectedChipId, fw.importFailed, fw.isParsingElf, fw.offlineCrashDump, xpiOverrides);
  if (sess.isFlashing || fw.isParsingElf || !downloadPlan?.segments) {
    if (confirmed) ui.setConfirmDownload(null);
    ui.setErrorBanner(downloadPlan?.error ?? '请先成功加载 ELF');
    return;
  }

  const { segments, main } = downloadPlan;
  const xpiDetail = downloadPlan.kind === 'flash_xip' ? xpiPreview(sess.selectedChipId, segments, xpiOverrides) : undefined;
  if (confirmed && (!pending || pending.kind !== downloadPlan.kind ||
      (activeProfile.wch && !external && pending.wchEntry !== fw.elf.header.entryPoint) ||
      pending.previewImage.length !== segments.length || pending.previewImage.some((prev,i) => {
        const next = segments[i]!;
        return prev.address !== next.address || prev.data.length !== next.data.length ||
          prev.data.some((value,j) => value !== next.data[j]);
      }))) {
    ui.setConfirmDownload(null);
    ui.setErrorBanner('Download plan changed');
    return;
  }
  const recordVerification = () => {
    const transport = client.getSession()?.activeTransport;
    if (!external && transport && client === telemetryBus.probexClient &&
        fw.elf === useFirmwareStore.getState().elf && client.targetId === sess.selectedChipId) {
      useSessionStore.setState({ verifiedDownload: {
        elf: fw.elf, chip: sess.selectedChipId, core: client.getActiveCoreIndex(), transport,
      } });
    }
  };
  const engine = activeProfile.cortexEngine;
  if (engine) {
    const core = client.getActiveCoreIndex();
    const usbSession = client.getDesktopSessionId();
    if (downloadPlan.kind === 'flash' && !engine.flashAvailable) {
      ui.setConfirmDownload(null);
      ui.setErrorBanner('No Flash algorithm for this debug core');
      return;
    }
    if (core !== engine.ap) {
      ui.setErrorBanner(`请先切换到所选 Cortex-M 目标的内核 AP${engine.ap}`);
      return;
    }
    if (sess.gdbServerStatus.running || telemetryBus.controlPending || telemetryBus.executingStep) {
      ui.setErrorBanner('调试操作尚未结束');
      return;
    }
    const active = client.getSession()?.activeTransport;
    const web = engine.builtin && client.getSession()?.link === 'webusb';
    if ((!web && usbSession === undefined) || active?.arch !== 'ARM_CORTEX_M' ||
        client.targetId !== sess.selectedChipId || client.getSession()?.streaming) {
      ui.setErrorBanner(engine.builtin ? '请连接匹配的 Cortex-M USB 目标并停止采样' : '请连接匹配的桌面端 Cortex-M 目标并停止采样');
      return;
    }
    ui.setErrorBanner(null);
    if (!ramOnly) {
      if (!confirmed || ui.confirmDownload?.client !== client || ui.confirmDownload.elf !== fw.elf ||
          ui.confirmDownload.chip !== sess.selectedChipId || ui.confirmDownload.session !== usbSession ||
          ui.confirmDownload.transport !== active || ui.confirmDownload.kind !== downloadPlan.kind) {
        ui.setConfirmDownload({ elf: fw.elf, client, chip: sess.selectedChipId, session: usbSession, transport: active, core,
          previewImage: segments.map(s => ({ ...s, data: s.data.slice() })),
          webTransport: web ? active : undefined, kind: downloadPlan.kind });
        return;
      }
      ui.setConfirmDownload(null);
    }
    const total = segments.reduce((sum, segment) => sum + segment.data.byteLength, 0);
    if (ramOnly || downloadPlan.kind === 'ram') {
      // The Cortex memory bridge performs word RMW for unaligned ranges.
      if (downloadPlan.kind !== 'ram' || !segments.every(({ address, data }) => {
        const start = (address & ~3) >>> 0;
        const end = Math.ceil((address + data.byteLength) / 4) * 4;
        return ramPolicy(sess.selectedChipId, start, end - start, core);
      })) {
        ui.setErrorBanner('Only RAM downloads authorized');
        return;
      }
      const checkSession = () => {
        if (telemetryBus.probexClient !== client || client.getDesktopSessionId() !== usbSession ||
            client.getActiveCoreIndex() !== core || useSessionStore.getState().selectedChipId !== sess.selectedChipId ||
            useFirmwareStore.getState().elf !== fw.elf || useFirmwareStore.getState().diskElfPending ||
            (web && client.getSession()?.activeTransport !== active) || !client.getSession()?.activeTransport || client.getSession()?.streaming) throw Error('RAM download session changed');
      };
      const expectedCrc = crc32Segments(segments);
      const started = performance.now();
      const sessionStore = useSessionStore.getState();
      sessionStore.setIsFlashing(true);
      telemetryBus.controlPending++;
      try {
        const st = await client.pollTargetHalted();
        checkSession();
        if (!st.halted) throw Error('Cortex-M RAM download requires a confirmed halt');
        let done = 0;
        for (const segment of segments) {
          checkSession();
          await client.writeMemory(segment.address, segment.data);
          checkSession();
          const readback = await client.readMemory(segment.address, segment.data.byteLength);
          checkSession();
          if (readback.byteLength !== segment.data.byteLength) throw Error('Snapshot readback length mismatch');
          for (let i = 0; i < segment.data.byteLength; i++) {
            if (readback[i] !== segment.data[i]) {
              throw Error(`RAM readback mismatch @ 0x${(segment.address + i).toString(16)}`);
            }
          }
          done += segment.data.byteLength;
          useSessionStore.getState().setFlashProgress({
            stage: 'verify', percent: Math.round((done / total) * 100), bytesDone: done, bytesTotal: total,
            speedKBps: 0, crc32: expectedCrc, message: `Cortex 引擎 RAM 回读校验 ${done}/${total}`,
          });
        }
        // A RAM image does not establish a reset context. Do not resume from
        // the old PC, even when this ELF contains a symbol named main.
        const after = await client.pollTargetHalted();
        checkSession();
        if (!after.halted) throw Error('Cortex-M RAM download could not confirm final halt');
        useDebugStore.getState().setStatus('halted');
        await syncHardwareSnapshotOnHalt(client, after.pc);
        checkSession();
        useSessionStore.getState().setFlashProgress({
          stage: 'done', percent: 100, bytesDone: total, bytesTotal: total,
          speedKBps: 0, crc32: expectedCrc,
          message: 'Cortex-M RAM 镜像已写入并回读校验；保持暂停，未启动新镜像',
        });
        recordVerification();
        return { totalBytes: total, crc32: expectedCrc, durationMs: performance.now() - started, verified: true, started: false as const };
      } catch (error) {
        ui.setErrorBanner(error instanceof Error ? error.message : String(error));
        useSessionStore.getState().setFlashProgress({
          stage: 'error', percent: 0, bytesDone: 0, bytesTotal: total, speedKBps: 0, crc32: expectedCrc,
          message: `RAM 下载失败: ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      } finally {
        telemetryBus.controlPending--;
        useSessionStore.getState().setIsFlashing(false);
      }
    }
    const checkTarget = (attached: boolean) => {
      const firmware = useFirmwareStore.getState();
      if (client !== telemetryBus.probexClient || client.getDesktopSessionId() !== usbSession ||
          client.getActiveCoreIndex() !== core || useSessionStore.getState().selectedChipId !== sess.selectedChipId ||
          firmware.elf !== fw.elf || firmware.diskElfPending || !client.isConnected() ||
          (web && client.getSession()?.link !== 'webusb') ||
          !!client.getSession()?.activeTransport !== attached) {
        throw Error('DFP download session changed');
      }
    };
    return withProgrammingLease(client, async () => {
      checkTarget(false);
      const link = active.kind === ProbeXDebugTransportKind.ArmJtag ? 'jtag' : 'swd';
      useSessionStore.getState().setFlashProgress({
        stage: 'halt', percent: 0, bytesDone: 0, bytesTotal: total,
        speedKBps: 0, crc32: 0, message: 'Cortex 引擎正在接管目标…',
      });
      try {
        await programWithCortexEngine({
          sessionId: usbSession ?? 0,
          deviceName: engine.deviceName,
          vendor: engine.vendor,
          core: engine.core,
          processor: engine.processor,
          clockHz: active.clockHz,
          link,
          bypassIrBits: link === 'jtag' ? engine.jtagBypassIrBits : undefined,
          ap: engine.ap,
          packId: engine.builtin ? undefined : engine.packId,
          autoFlash: engine.autoBanks ? true : undefined,
          packBank: !engine.builtin && engine.flashBank ? { name: engine.flashBank.name, start: engine.flashBank.start } : undefined,
          flashBank: engine.builtin && engine.flashBank ? { name: engine.flashBank.name, start: engine.flashBank.start } : undefined,
          securityState: engine.securityState,
          supportPath: engine.supportPath,
          imagePath: engine.imagePath,
          swdTargetSel: engine.swdTargetSel,
          segments: segments.map((segment) => ({
            address: segment.address,
            data: Array.from(segment.data),
          })),
        }, {
          onProgress: (progress) => useSessionStore.getState().setFlashProgress(progress),
          webExchange: web ? ({ tunnel, opcode, body, timeout }) => {
            checkTarget(false);
            return client.cortexExchange(tunnel, opcode, body, timeout);
          } : undefined,
          resolveQuery: (query) => new Promise<number | null>((resolve) => {
            useSessionStore.getState().setCortexQuery({ query, resolve });
          }),
        });
      } finally {
        useSessionStore.getState().setCortexQuery(null);
      }
      useSessionStore.getState().setFlashProgress({
        stage: 'done', percent: 100, bytesDone: total, bytesTotal: total,
        speedKBps: 0, crc32: 0, message: '引擎已完成烧录并释放调试接口',
      });
      appendRttInfo(`Cortex engine: ${external?.name ?? fw.elf.fileName} (${total} B) programmed by ${engine.builtin ? engine.deviceName : "DFP " + engine.packId.slice(0, 12)}`);
      return { totalBytes: total, verified: true, crc32: crc32Segments(segments) };
    }, true, async () => {
      checkTarget(false);
      await client.attachTransport(active.kind, active.clockHz);
      checkTarget(true);
      useSessionStore.getState().setActiveCoreIndex(core);
      recordVerification();
      // FLM restores the pre-programming context. Never run a new image
      // from that stale PC or restore breakpoints before the reset.
      const stop = await client.resetHalt();
      checkTarget(true);
      useDebugStore.getState().setStatus('halted');
      await restoreHardwareDebugResources(client);
      checkTarget(true);
      let pc = stop.pc;
      if (main !== undefined && !atMain(pc, main, fw.elf.header.architecture)) {
        pc = (await client.runToTemporaryBreakpoint(main, 97)).pc;
        checkTarget(true);
        if (!atMain(pc, main, fw.elf.header.architecture)) throw Error('未停在 main，请检查目标 PC');
      }
      await syncHardwareSnapshotOnHalt(client, pc);
    }, async () => {
      // releaseTransport also clears debug points. Both must finish before
      // the programming lease rejects ordinary debug exchanges.
      if (web) {
        await prepareWebCortex(true);
        if (client.getSession()?.activeTransport !== active) throw Error('Cortex-M connection changed');
      }
      checkTarget(true);
      await client.releaseTransport();
      checkTarget(false);
      // Only a verified halt on the reattached target can restore debug state.
      useDebugStore.getState().setStatus('uncertain');
    });
  }
  if (
    ramOnly && downloadPlan.kind !== 'ram'
  ) throw Error('Only RAM downloads authorized');

  if (
    (downloadPlan.kind === 'flash_xip' || downloadPlan.kind === 'flash') &&
    (!confirmed || ui.confirmDownload?.client !== client || ui.confirmDownload.elf !== fw.elf ||
      ui.confirmDownload.chip !== sess.selectedChipId || ui.confirmDownload.kind !== downloadPlan.kind ||
      ui.confirmDownload.xpiOverrides !== xpiOverrides || ui.confirmDownload.xpiDetail !== xpiDetail)
  ) {
    if (external) {
      ui.setConfirmDownload(null);
      ui.setErrorBanner('XPI settings changed');
      return;
    }
    ui.setConfirmDownload({ elf: fw.elf, client, chip: sess.selectedChipId, kind: downloadPlan.kind, xpiOverrides, xpiDetail,
      wchEntry: activeProfile.wch ? fw.elf.header.entryPoint : undefined,
      previewImage: segments.map(s => ({ ...s, data: s.data.slice() })), session: client.getDesktopSessionId?.(),
      transport: client.getSession()?.activeTransport ?? undefined, core: client.getActiveCoreIndex() });
    return;
  }

  forgetFlashStop(client);
  // Consume the confirmation only after matching both the client and the image.
  ui.setConfirmDownload(null);
  const targetElf = fw.elf;
  const entryPoint = external ? undefined : targetElf.header.entryPoint;
  const authorized = confirmed && pending ? pending.previewImage : segments;
  const transport = client.getSession()?.activeTransport;
  const chipId = sess.selectedChipId;
  const flm = fw.loadedFlm;

  if (activeProfile.wch && (client.targetId !== chipId || client.getActiveCoreIndex() !== activeProfile.wch.hart ||
      (downloadPlan.kind === 'flash' && (!confirmed || !pending?.transport)))) throw Error('WCH download session changed');
  const managedDownload = !!targetProfile(chipId).memory || !!targetProfile(chipId).cortexM;
  const loadOnly = !!activeProfile.wch || !!activeProfile.cortexM && downloadPlan.kind === 'ram';
  const effectiveReset = !loadOnly && (managedDownload || resetAfter);
  return withProgrammingLease(client, async () => {
    if ((external || activeProfile.memory) && (useFirmwareStore.getState().offlineCrashDump || client !== telemetryBus.probexClient ||
        client.getSession()?.activeTransport !== transport || targetElf !== useFirmwareStore.getState().elf ||
        (confirmed && (client.getDesktopSessionId?.() !== pending?.session || client.getActiveCoreIndex() !== pending?.core)) ||
        client.targetId !== chipId ||
        chipId !== useSessionStore.getState().selectedChipId || useSessionStore.getState().xpiFlashOverrides[chipId] !== xpiOverrides))
      throw Error('Download session changed');
    if (activeProfile.wch && (!transport || client.getSession()?.activeTransport !== transport ||
        client.getSession()?.activeTransport !== sess.probexSession?.activeTransport ||
        targetElf !== useFirmwareStore.getState().elf || chipId !== useSessionStore.getState().selectedChipId ||
        telemetryBus.probexClient !== client || useFirmwareStore.getState().diskElfPending))
      throw Error('WCH download session changed');
    const effectiveVerify = managedDownload || verify;

    if (client.getSession()?.streaming) await client.stopPeriodicSampling();
    useUiStore.getState().setErrorBanner(null);

    const dbg = useDebugStore.getState();
    dbg.setHardwareRtosSnapshot(null);
    telemetryBus.traceArchive = null;
    dbg.bumpTraceVersion();
    dbg.setTraceHistory([]);
    telemetryBus.resetScope();
    dbg.setSamples([]);
    dbg.setRttLogs([]);

    const result = await programAndVerifyTarget(client, authorized, {
      entryPoint,
      wchConfirmed: !!activeProfile.wch,
      flm,
      chipId,
      xpiOverrides,
      verify: effectiveVerify,
      resetAfter: effectiveReset,
      onProgress: (p) => useSessionStore.getState().setFlashProgress(p),
    });
    return loadOnly ? { ...result, started: false as const } : result;
  }, true, async (res) => {
    if (targetElf !== useFirmwareStore.getState().elf || chipId !== useSessionStore.getState().selectedChipId)
      throw Error('下载期间目标或 ELF 已切换，已取消运行到 main');
    if ((managedDownload || verify) && res.verified) recordVerification();
    if (effectiveReset && managedDownload && main !== undefined && res.verified) {
      const st = await client.runToTemporaryBreakpoint(main, 97);
      if (!atMain(st.pc, main, targetElf.header.architecture)) throw Error('未停在 main，请检查目标 PC');
    }

    appendRttInfo(
      `下载 ${external?.name ?? targetElf.fileName}: ${res.totalBytes}B · CRC32=0x${res.crc32.toString(16).padStart(8, '0')} · ${res.verified ? 'VERIFIED' : 'MISMATCH'}`
    );
    if (effectiveReset || loadOnly) {
      useDebugStore.getState().setStatus('halted');
      await syncHardwareSnapshotOnHalt(client);
    }
  });
}

// A picker result is a preview only. Keep the file bytes, transport and settings
// together until the user accepts this specific plan.
let fileRequest = 0;
export function cancelExternalDownload() {
  fileRequest++;
  const ui = useUiStore.getState();
  if (ui.confirmDownload?.external) ui.setConfirmDownload(null);
}

export async function flashExternalFile(file: File, baseAddr: number, _verify: boolean, _resetAfter: boolean) {
  const request = ++fileRequest;
  const ui = useUiStore.getState();
  ui.setConfirmDownload(null);
  const client = telemetryBus.probexClient;
  const active = client?.getSession()?.activeTransport;
  const state = useSessionStore.getState();
  const fw = useFirmwareStore.getState();
  if (fw.offlineCrashDump || state.isFlashing || state.gdbServerStatus.running || fw.isParsingElf || fw.diskElfPending) return;
  if (!client?.isConnected() || !active) {
    ui.setErrorBanner('请先连接 ProbeX 并 Attach 调试接口后再执行烧录。');
    return;
  }
  const chip = state.selectedChipId;
  const profile = targetProfile(chip);
  const core = client.getActiveCoreIndex();
  const session = client.getDesktopSessionId?.();
  const xpiOverrides = state.xpiFlashOverrides[chip];
  const webTransport = client.getSession()?.link === 'webusb' ? active : undefined;
  try {
    const raw = file.name.toLowerCase().endsWith('.hex')
      ? parseIntelHex(await file.text(), file.name)
      : parseBinImage(new Uint8Array(await file.arrayBuffer()), baseAddr, file.name);
    if (request !== fileRequest) return;
    const { segments, kind, bytes, ranges } = inspectSegments(raw, chip, xpiOverrides);
    if (profile.memory && kind === 'ram') checkHpmRamEntry(chip, segments, 0);
    const now = useSessionStore.getState();
    const firmware = useFirmwareStore.getState();
    if (!bytes || client !== telemetryBus.probexClient || !client.isConnected() ||
        client.targetId !== chip || chip !== now.selectedChipId || session !== client.getDesktopSessionId?.() ||
        active !== client.getSession()?.activeTransport || client.getSession()?.streaming ||
        core !== client.getActiveCoreIndex() || core !== (profile.cortexEngine?.ap ?? profile.wch?.hart ?? 0) ||
        ((profile.cortexEngine || profile.wch) && session === undefined &&
          !(webTransport && (profile.cortexEngine?.builtin || profile.wch))) ||
        (profile.memory && !deviceCapabilities(chip, client.getSession(), core).canDownload) ||
        firmware.offlineCrashDump || firmware.elf !== fw.elf || firmware.isParsingElf || firmware.diskElfPending ||
        now.isFlashing || now.gdbServerStatus.running || now.xpiFlashOverrides[chip] !== xpiOverrides)
      throw Error('Download session changed');
    const detail = ranges.map(({ start, end }) => `0x${start.toString(16)}–0x${(end - 1).toString(16)}`).join(' · ');
    ui.setErrorBanner(null);
    ui.setConfirmDownload({
      elf: fw.elf, client, chip, session, core, webTransport, transport: active, kind, xpiOverrides,
      previewImage: segments.map(s => ({ ...s, data: s.data.slice() })),
      xpiDetail: kind === 'flash_xip' ? xpiPreview(chip, segments, xpiOverrides) : undefined,
      external: { name: file.name, segments, detail: `${detail} · ${bytes} B` },
    });
  } catch (error) {
    if (request === fileRequest) ui.setErrorBanner(String(error));
  }
}

export function massEraseChip(): void {
  const client = telemetryBus.probexClient;
  if (!client || !client.isConnected() || !client.getSession()?.activeTransport) {
    useUiStore.getState().setErrorBanner('请先连接 ProbeX 并 Attach 调试接口后再执行整片擦除。');
    return;
  }
  const { selectedChipId } = useSessionStore.getState();
  void withProgrammingLease(client, async () => {
    const res = await massEraseTargetChip(client, selectedChipId, (p) =>
      useSessionStore.getState().setFlashProgress(p)
    );
    appendRttInfo(`Mass Erase (${res.driverName}): completed in ${res.durationMs.toFixed(0)} ms`);
  }, false);
}

export function unlockChipRdp(): void {
  const client = telemetryBus.probexClient;
  if (!client || !client.isConnected() || !client.getSession()?.activeTransport) {
    useUiStore.getState().setErrorBanner('请先连接 ProbeX 并 Attach 调试接口后再执行读保护解锁。');
    return;
  }
  const { selectedChipId } = useSessionStore.getState();
  void withProgrammingLease(client, async () => {
    const res = await unlockChipReadProtection(client, selectedChipId, (p) =>
      useSessionStore.getState().setFlashProgress(p)
    );
    appendRttInfo(`RDP Unlock (${res.driverName}): ${res.message}`, 'WARN');
  }, false);
}

function resetCoreSnapshot(status: 'running' | 'halted' | 'uncertain') {
  const dbg = useDebugStore.getState();
  const cache = telemetryBus.resetSnapshotCache(useFirmwareStore.getState().elf);
  for (const watch of dbg.snapshot.watchVariables) cache.restoreWatch(watch);
  useDebugStore.setState({
    status, snapshot: cache.getSnapshot(),
    selectedFrame: null, stopLabel: null, hardwareCallStack: null, hardwareMemorySlice: null, memoryRequest: null,
    hardwareRtosSnapshot: null, rtosIssue: null, hardwareFaultReport: null, disconnectedSnapshot: null,
    inspectedTaskId: null, samples: [], traceHistory: [], focusAddress: null,
  });
}

async function switchCore(client: ProbeXSessionClient, index: number) {
  const session = useSessionStore.getState();
  if (client.getSession()?.streaming) throw Error('切换内核前请先停止周期采样');
  if (parkedFlash(client)) await releaseParked(client);
  if (probeEntryBusy.getState() || hasFlashRun(client) || telemetryBus.switchingCore || telemetryBus.backgroundPaused || session.isFlashing || session.gdbServerStatus.running)
    throw Error('调试操作进行中，请稍后切换内核');
  telemetryBus.switchingCore = true;
  telemetryBus.controlPending++;
  const epoch = ++telemetryBus.controlEpoch;
  cancelTaskRefresh();
  client.cancelMonitor();
  try {
    const arm = client.getSession()?.activeTransport?.arch === 'ARM_CORTEX_M';
    const dbg = useDebugStore.getState();
    if (arm && dbg.status === 'uncertain') {
      await client.halt(false);
    }
    let state: { halted: boolean } | undefined;
    if (arm) {
      const previous = client.getActiveCoreIndex();
      const owner = client.getSession()?.activeTransport;
      try {
        await client.selectTargetCore(index, dbg.status === 'running', true);
      } catch (error) {
        if (client === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch) {
          telemetryBus.resetScope();
          resetCoreSnapshot('uncertain');
          if (client.isConnected() && !client.getSession()?.reconnectRequired &&
              client.getSession()?.activeTransport === owner && client.getActiveCoreIndex() === previous &&
              client.targetId === session.selectedChipId) {
            try {
              // Only touch the previous AP while it still belongs to this session.
              await client.haltForInspection();
              if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch) return;
              dbg.setStatus('halted');
              await restoreHardwareDebugResources(client);
              await syncHardwareSnapshotOnHalt(client);
            } catch (restore) {
              throw new AggregateError([error, restore], String(error) + ' · AP restore failed: ' + String(restore),
                { cause: restore });
            }
          }
        }
        throw error;
      }
      if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch) return;
      // Switching AP already succeeded even if the following halt fails.
      telemetryBus.resetScope();
      resetCoreSnapshot('uncertain');
      session.setActiveCoreIndex(client.getActiveCoreIndex());
      state = await client.haltForInspection();
      if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch) return;
      if (state.halted) await restoreHardwareDebugResources(client);
      if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch) return;
      dbg.setStatus(state.halted ? 'halted' : 'running');
    } else {
      state = await client.selectTargetCore(index);
    }
    if (client !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch) return;
    if (!arm && state) {
      telemetryBus.resetScope();
      resetCoreSnapshot(state.halted ? 'halted' : 'running');
    }
    session.setActiveCoreIndex(client.getActiveCoreIndex());
    appendRttInfo(`已切换至 AP/Hart #${index}`);
    if (state ? state.halted : dbg.status !== 'running') await syncHardwareSnapshotOnHalt(client);
  } finally {
    telemetryBus.switchingCore = false;
    telemetryBus.controlPending--;
  }
}

export async function selectCore(apOrHart: number): Promise<void> {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  if (dispatchPopoutRpc({op: 'selectCore', hart: apOrHart})) return;
  const client = telemetryBus.probexClient;
  if (client?.isConnected() && client.getSession()?.activeTransport) {
    try { await switchCore(client, apOrHart); }
    catch (error) { useUiStore.getState().setErrorBanner(error instanceof Error ? error.message : String(error)); }
  } else {
    useSessionStore.getState().setActiveCoreIndex(apOrHart);
    appendRttInfo(`Selected target core AP/Hart #${apOrHart}`);
  }
}

function desktopGdb() {
  return (globalThis as {
    __TAURI_INTERNALS__?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  }).__TAURI_INTERNALS__;
}

export function toggleGdbServer(port: number, allowFlash = false, pointMode: 'Auto' | 'SW' | 'HW' = 'HW'): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  if (waitForFlashRecovery(() => toggleGdbServer(port, allowFlash, pointMode))) return;
  const tauriInternals = desktopGdb();

  const { gdbServerStatus, setGdbServerStatus } = useSessionStore.getState();
  const activeTransport = telemetryBus.probexClient?.getSession()?.activeTransport;
  const arch = activeTransport?.arch;
  const state = useSessionStore.getState();
  const memory = memoryProfile(state.selectedChipId);
  const profile = targetProfile(state.selectedChipId);
  const ap = cortexTargetAp(profile, telemetryBus.probexClient?.getActiveCoreIndex());
  const stopping = gdbServerStatus.running || gdbServerStatus.recoveryRequired;
  if (!stopping && telemetryBus.probexClient?.configuringSwoTarget) {
    useUiStore.getState().setErrorBanner('请先停止 SWO 采集再启动 GDB');
    return;
  }
  if (!stopping && (!deviceCapabilities(state.selectedChipId, state.probexSession).gdb ||
      (arch !== 'RISCV_RV32' && arch !== 'ARM_CORTEX_M') || state.isFlashing ||
      useDebugStore.getState().status !== 'halted')) {
    useUiStore.getState().setErrorBanner('请先通过 Desktop 连接支持 GDB 的目标并暂停');
    return;
  }

  if (tauriInternals?.invoke) {
    const invoke = tauriInternals.invoke;
    if (stopping) {
      void invoke<{
        running: boolean;
        port: number;
        client_connected: boolean;
        packets_handled: number;
        thread_count?: number;
      }>('probex_gdb_server_stop')
        .then((st) => {
          setGdbServerStatus({
            running: st.running,
            port: st.port,
            clientConnected: st.client_connected,
            packetsHandled: st.packets_handled,
            threadCount: st.thread_count ?? 0,
          });
          if (gdbServerStatus.recoveryRequired) useUiStore.getState().setErrorBanner(null);
          appendRttInfo('Built-in GDB RSP Server stopped');
        })
        .catch((err) =>
          useUiStore.getState().setErrorBanner(err instanceof Error ? err.message : String(err))
        );
    } else {
      const currentCore = telemetryBus.probexClient?.getActiveCoreIndex() ?? -1;
      const overrides = state.xpiFlashOverrides[state.selectedChipId] ?? {};
      if (allowFlash && pointMode !== 'HW') {
        useUiStore.getState().setErrorBanner('Select either GDB Flash download or Flash breakpoints');
        return;
      }
      const cortexPoints = arch === 'ARM_CORTEX_M' && cortexPointProfile(state.selectedChipId);
      if (arch === 'ARM_CORTEX_M' && pointMode === 'SW' && !cortexPoints) {
        useUiStore.getState().setErrorBanner(cortexPointFailure(state.selectedChipId) ?? 'Selected Cortex-M Flash bank has no approved debug loader');
        return;
      }
      const hardwareOnly = arch === 'ARM_CORTEX_M' && (!cortexPoints || !!cortexPoints.generic) && pointMode === 'Auto';
      const canDownload = deviceCapabilities(state.selectedChipId, state.probexSession, currentCore).gdbFlash;
      const armFlashProfile = allowFlash && canDownload
        ? cortexGdbFlashProfile(profile.cortexEngine, activeTransport)
        : undefined;
      if (allowFlash && arch === 'ARM_CORTEX_M' && !armFlashProfile) {
        useUiStore.getState().setErrorBanner('GDB Flash requires a supported Cortex-M Flash algorithm on the active AP.');
        return;
      }
      const needsXpi = arch === 'RISCV_RV32' && (allowFlash || pointMode !== 'HW');
      if (needsXpi && overrides.enabled === 'none') {
        useUiStore.getState().setErrorBanner('请重新选择并保存 XPI Flash 地址窗口。');
        return;
      }
      const flash = needsXpi && canDownload
        ? { board: state.selectedChipId, options: overrides.xpi0, secondaryOptions: overrides.xpi1, enabled: overrides.enabled }
        : undefined;
      if (needsXpi && !flash) {
        useUiStore.getState().setErrorBanner('GDB Flash requires a supported HPM board with SBA, Program Buffer and FENCE.I.');
        return;
      }
      let pointPolicy;
      if (!hardwareOnly && pointMode !== 'HW') {
        try {
          const client = telemetryBus.probexClient;
          if (!client || client.targetId !== state.selectedChipId) throw Error('GDB target changed');
          pointPolicy = gdbPointPolicy(client, pointMode);
        }
        catch (error) {
          useUiStore.getState().setErrorBanner(String(error));
          return;
        }
      }
      void invoke<{
        running: boolean;
        port: number;
        client_connected: boolean;
        packets_handled: number;
        thread_count?: number;
      }>('probex_gdb_server_start', {
        port,
        flash,
        pointPolicy,
        arch,
        memory,
        ap,
        armJtag: activeTransport?.kind === ProbeXDebugTransportKind.ArmJtag,
        armJtagFlags: activeTransport?.jtagFlags,
        armSwdFlags: activeTransport?.swdFlags,
        armFlashProfile,
        psoc6: profile.cortexEngine?.builtin && profile.cortexEngine.deviceName === 'CY8C624ABZI-S2D44',
        armFlash: arch === 'ARM_CORTEX_M' && profile.cortexEngine?.ap === ap ? profile.cortexEngine.flashWindows : undefined,
        armRam: arch === 'ARM_CORTEX_M' ? cortexGdbRamRanges(profile, ap) : undefined,
        dwtV2: cortexDebugProfile(state.selectedChipId, ap)?.architecture.replaceAll('-', '').startsWith('armv8') ?? false,
        clockHz: activeTransport?.clockHz ?? 1_000_000,
      })
        .then((st) => {
          setGdbServerStatus({
            running: st.running,
            port: st.port,
            clientConnected: st.client_connected,
            packetsHandled: st.packets_handled,
            threadCount: st.thread_count ?? 0,
          });
          appendRttInfo(`Built-in GDB RSP Server listening on 127.0.0.1:${st.port} (${arch})`);
        })
        .catch((err) =>
          useUiStore.getState().setErrorBanner(err instanceof Error ? err.message : String(err))
        );
    }
    return;
  }

  setGdbServerStatus((prev) => {
    const nextRunning = !prev.running;
    appendRttInfo(
      nextRunning
        ? `GDB RSP Server 配置已就绪 (127.0.0.1:${port}) · WebUI 浏览器沙箱无法监听 TCP 端口，请在 Desktop (Tauri v2) 版中使用原生监听`
        : 'GDB RSP Server 已停止',
      nextRunning ? 'WARN' : 'INFO'
    );
    return {
      running: nextRunning,
      port,
      clientConnected: false,
      packetsHandled: prev.packetsHandled,
      threadCount: prev.threadCount,
    };
  });
}

export async function runInitScript(scriptText: string): Promise<InitScriptLineResult[]> {
  if (useFirmwareStore.getState().offlineCrashDump) throw Error("Offline replay");
  const client = telemetryBus.probexClient;
  if (client?.configuringSwoTarget) throw Error('请先停止 SWO 采集再执行初始化脚本');
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  if (!hwReady || !client) throw Error('请先连接硬件');

  const results = await runTargetInitScript(scriptText, {
    read32: async (addr) => {
      const bytes = await client.readMemory(addr >>> 0, 4);
      return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
    },
    write32: async (addr, val) => {
      await client.writeMemory(addr >>> 0, u32ToLeBytes(val >>> 0));
    },
    halt: async () => {
      const res = await client.halt();
      useDebugStore.getState().setStatus('halted');
      await syncHardwareSnapshotOnHalt(client, res.pc);
    },
    reset: async () => {
      const res = await client.resetHalt();
      useDebugStore.getState().setStatus('halted');
      await syncHardwareSnapshotOnHalt(client, res.pc);
    },
    selectCore: async (idx) => {
      await switchCore(client, idx);
    },
    configureSwo: supportsSwo(client.targetId, client.getSession()?.activeTransport?.arch)
      ? (cpuHz, baudHz) => client.configureSwo(cpuHz, baudHz) : undefined,
  });
  const okCount = results.filter((r) => r.ok).length;
  appendRttInfo(`Init Script executed: ${okCount}/${results.length} commands succeeded`);
  return results;
}

export function toggleGpioPin(pin: number): void {
  if (useFirmwareStore.getState().offlineCrashDump) return;
  useSessionStore.getState().setGpioPins((prev) =>
    prev.map((g) => {
      if (g.pin !== pin) return g;
      const nextHigh = !g.high;
      const client = telemetryBus.probexClient;
      if (client && client.isConnected()) {
        void client.setGpioPin(pin, nextHigh).catch((err) => {
          useUiStore.getState().setErrorBanner(err instanceof Error ? err.message : String(err));
        });
      }
      appendRttInfo(`ProbeX GPIO P${pin} (${g.name}) -> ${nextHigh ? 'HIGH (3.3V)' : 'LOW (0V)'}`);
      return { ...g, high: nextHigh };
    })
  );
}

export function exportDiagnostics(): void {
  const { probe, probexSession, discoveredProbes, selectedChipId, rttCtrlAddr } =
    useSessionStore.getState();
  const { elf } = useFirmwareStore.getState();

  const payload = {
    exportedAt: new Date().toISOString(),
    hostEnvironment: probe.hostEnvironment,
    elfFileName: elf.fileName,
    architecture: elf.header.architecture,
    selectedChip: findChipById(selectedChipId) ?? null,
    rttCtrlAddr: '0x' + (rttCtrlAddr >>> 0).toString(16).padStart(8, '0'),
    probeStatus: probe.status,
    probeName: probe.probeName,
    metrics: probe.metrics,
    session: probexSession,
    discoveredProbes,
    recentWirePackets: probe.packets.slice(-200),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `probex-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  appendRttInfo('Exported ProbeX diagnostics bundle (.json)');
}
