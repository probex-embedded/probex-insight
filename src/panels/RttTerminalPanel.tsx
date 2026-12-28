// SPDX-License-Identifier: BSD-3-Clause
import { ProbeXDebugTransportKind } from '../engine/probexProtocol';
import { telemetryBus } from '../services/telemetryBus';
import { SwoItmStreamDecoder } from '../engine/swoCapture';
import { swoRamMap, type SramWindow } from '../engine/nativeSwo';
import { cortexTargetAp, targetProfile } from '../engine/targetProfile';
import { canConfigureSwoTarget, nativeSwoProfile } from '../engine/swoTarget';
import { SwoOwnershipError, SwoRestoreError } from '../engine/protocol/swo';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import React from 'react';
import { useStore } from 'zustand';
import { feedSwoTrace, isHardwareAttachedNow, sendTerminal } from '../controllers';
import { hasFlashRun } from '../controllers/flashPointController';
import { clearTerminalLogs, setRttPolling } from '../controllers/popoutController';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';

import { RttTerminalView } from '../components/RttTerminalView';

// Recheck the live owner after async steps such as a file picker.
function targetClient(memory = false) {
  const { activeCoreIndex, selectedChipId, isFlashing, gdbServerStatus } = useSessionStore.getState();
  const client = telemetryBus.probexClient;
  const session = client?.getSession();
  if (!client?.isConnected() || session?.activeTransport?.kind !== ProbeXDebugTransportKind.ArmSwd ||
      session.activeTransport.arch !== 'ARM_CORTEX_M' || session.streaming || session.reconnectRequired ||
      session.targetLost || isFlashing || hasFlashRun(client) || gdbServerStatus.running ||
      gdbServerStatus.recoveryRequired || gdbServerStatus.clientConnected ||
      telemetryBus.backgroundPaused || telemetryBus.switchingCore || telemetryBus.liveWritePending ||
      client.getActiveCoreIndex() !== activeCoreIndex || client.targetId !== selectedChipId) return null;
  if (memory) return client.getDesktopSessionId() ? client : null;
  const setup = nativeSwoProfile(selectedChipId);
  if (setup ? !client.getDesktopSessionId() || cortexTargetAp(targetProfile(selectedChipId), activeCoreIndex) !== setup.ap
    : activeCoreIndex !== 0 || !canConfigureSwoTarget(selectedChipId)) return null;
  return client;
}

export const RttTerminalPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const terminalPeriod = useUiStore((s) => s.terminalPeriod);
  const terminalChannel = useUiStore((s) => s.terminalChannel === 1 ? 1 : 0);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

  const probexSession = useSessionStore((s) => s.probexSession);
  const rttAutoPoll = useSessionStore((s) => s.rttAutoPoll);
  const rttLogs = useDebugStore((s) => s.rttLogs);
  const chip = useSessionStore(s => s.selectedChipId);
  const setup = React.useMemo(() => nativeSwoProfile(chip), [chip]);
  const swoPackets = useDebugStore((s) => s.swoPackets);
  const hardwareAttachedNow = !offlineCrashDump && isHardwareAttachedNow();

  const caps = deviceCapabilities(chip, probexSession);
  // Receiving the probe pin is independent of permission to configure target registers.
  const receiver = !offlineCrashDump && probexSession?.activeTransport?.kind === ProbeXDebugTransportKind.ArmSwd;
  const activeLink = probexSession?.activeTransport;
  const flashing = useSessionStore(s => s.isFlashing);
  const pending = useStore(telemetryBus.pendingControls, count => count > 0);
  const core = useSessionStore(s => s.activeCoreIndex);
  const blocked = useSessionStore(s => s.gdbServerStatus.running ||
    s.gdbServerStatus.recoveryRequired || s.gdbServerStatus.clientConnected);
  const owner = receiver && !flashing && !pending && !blocked ? targetClient() : null;
  const memoryOwner = receiver && !flashing && !pending && !blocked ? targetClient(true) : null;
  const map = memoryOwner ? swoRamMap(chip, cortexTargetAp(targetProfile(chip), core)) : undefined;
  const previewTarget = React.useCallback(async (baud: number, traceClockHz: number, signal: AbortSignal, memory?: SramWindow) => {
    if (!owner || targetClient() !== owner || owner.getSession()?.activeTransport !== activeLink)
      throw Error('SWO unavailable');
    return owner.previewSwoTarget(baud, traceClockHz, signal, memory);
  }, [activeLink, owner]);
  const readCapabilities = React.useCallback(async () => {
    const client = telemetryBus.probexClient;
    if (!client || client.getSession()?.activeTransport !== activeLink || useSessionStore.getState().isFlashing)
      throw Error('SWO unavailable');
    return client.swoCapabilities();
  }, [activeLink]);
  const displayedRttLogs = offlineCrashDump ? offlineCrashDump.bundle.rttTail : rttLogs;
  return (
    <RttTerminalView
      density={density}
      rttLogs={displayedRttLogs}
      isHardwareAttached={hardwareAttachedNow}
      rttAutoPoll={rttAutoPoll}
      onToggleRttAutoPoll={caps.rttRead ? () => setRttPolling({ enabled: !rttAutoPoll }) : undefined}
      showSwo={caps.swo || receiver}
      swoPackets={swoPackets}
      onClearSwo={() => clearTerminalLogs('SWO')}
      readSwoCapabilities={receiver ? readCapabilities : undefined}
      swoDisabled={flashing || probexSession?.reconnectRequired || probexSession?.targetLost}
      setup={setup}
      ramStart={map?.ranges[0]?.[0]}
      previewTarget={owner ? previewTarget : undefined}
      recordSwo={receiver ? async (baud, ms, signal, receive, target, memory) => {
        const client = telemetryBus.probexClient;
        if (!client || client.getSession()?.activeTransport !== activeLink || useSessionStore.getState().isFlashing ||
            (memory && (client !== memoryOwner || client !== targetClient(true) || client.targetId !== chip || client.getActiveCoreIndex() !== core)) ||
            (target && (client !== owner || client !== targetClient())))
          throw Error('SWO unavailable');
        const active = client.getSession()?.activeTransport;
        const decoder = new SwoItmStreamDecoder();
        let pending: ReturnType<typeof decoder.push> = [];
        let refreshed = performance.now();
        const flush = () => {
          // Disconnect detaches the UI before close() drains the original receiver.
          // Keep writing its file, but never publish that tail to a new session.
          const batch = pending;
          pending = [];
          if (batch.length && client === telemetryBus.probexClient && client.getSession()?.activeTransport === active)
            useDebugStore.getState().setSwoPackets(prev => [...prev, ...batch].slice(-500));
          refreshed = performance.now();
        };
        const trace = await client.recordSwo(baud, ms, signal, (chunk, total) => {
          const packets = decoder.push(chunk);
          if (packets.length) pending = pending.concat(packets).slice(-500);
          if (performance.now() - refreshed >= 100) flush();
          return receive(chunk, total);
        }, target, memory).catch((error: unknown) => {
          // Losing the link also unmounts the recorder and its inline status.
          if (target && (error instanceof SwoRestoreError || error instanceof SwoOwnershipError))
            useUiStore.getState().setErrorBanner(error.message);
          throw error;
        });
        flush();
        return trace;
      } : undefined}
      onSwoBytes={caps.swo ? feedSwoTrace : undefined}
      onSendRttCommand={caps.rttWrite && !offlineCrashDump ? sendTerminal : undefined}
      onClearRttLogs={() => clearTerminalLogs('RTT')}
      terminalChannel={terminalChannel}
      onRttChannel={(channel) => setRttPolling({ channel })}
      period={terminalPeriod}
      onPeriod={(period) => setRttPolling({ period })}
    />
  );
};
