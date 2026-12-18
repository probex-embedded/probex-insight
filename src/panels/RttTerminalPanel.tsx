// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import React from 'react';
import { feedSwoTrace, sendTerminal } from '../controllers';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';

import { RttTerminalView } from '../components/RttTerminalView';

export const RttTerminalPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const terminalPeriod = useUiStore((s) => s.terminalPeriod);
  const setTerminalChannel = useUiStore((s) => s.setTerminalChannel);
  const setTerminalPeriod = useUiStore((s) => s.setTerminalPeriod);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

  const probexSession = useSessionStore((s) => s.probexSession);
  const rttAutoPoll = useSessionStore((s) => s.rttAutoPoll);
  const setRttAutoPoll = useSessionStore((s) => s.setRttAutoPoll);
  const rttLogs = useDebugStore((s) => s.rttLogs);
  const chip = useSessionStore(s => s.selectedChipId);
  const swoPackets = useDebugStore((s) => s.swoPackets);
  const setRttLogs = useDebugStore((s) => s.setRttLogs);
  const setSwoPackets = useDebugStore((s) => s.setSwoPackets);
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && telemetryBus.probexClient?.isConnected()
  );

  const caps = deviceCapabilities(chip, probexSession);
  const displayedRttLogs = offlineCrashDump ? offlineCrashDump.bundle.rttTail : rttLogs;
  return (
    <RttTerminalView
      density={density}
      rttLogs={displayedRttLogs}
      isHardwareAttached={hardwareAttachedNow}
      rttAutoPoll={rttAutoPoll}
      onToggleRttAutoPoll={caps.rttRead ? () => setRttAutoPoll((v) => !v) : undefined}
      showSwo={caps.swo}
      swoPackets={swoPackets}
      onClearSwo={() => setSwoPackets([])}
      onSwoBytes={caps.swo ? feedSwoTrace : undefined}
      onSendRttCommand={caps.rttWrite && !offlineCrashDump ? sendTerminal : undefined}
      onClearRttLogs={() => setRttLogs([])}
      onRttChannel={setTerminalChannel}
      period={terminalPeriod}
      onPeriod={setTerminalPeriod}
    />
  );
};
