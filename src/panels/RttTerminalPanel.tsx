// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import React from 'react';
import { feedSwoTrace, isHardwareAttachedNow, sendTerminal } from '../controllers';
import { setRttPolling } from '../controllers/popoutController';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';

import { RttTerminalView } from '../components/RttTerminalView';

export const RttTerminalPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const terminalPeriod = useUiStore((s) => s.terminalPeriod);
  const terminalChannel = useUiStore((s) => s.terminalChannel === 1 ? 1 : 0);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

  const probexSession = useSessionStore((s) => s.probexSession);
  const rttAutoPoll = useSessionStore((s) => s.rttAutoPoll);
  const rttLogs = useDebugStore((s) => s.rttLogs);
  const chip = useSessionStore(s => s.selectedChipId);
  const swoPackets = useDebugStore((s) => s.swoPackets);
  const setRttLogs = useDebugStore((s) => s.setRttLogs);
  const setSwoPackets = useDebugStore((s) => s.setSwoPackets);
  const hardwareAttachedNow = !offlineCrashDump && isHardwareAttachedNow();

  const caps = deviceCapabilities(chip, probexSession);
  const displayedRttLogs = offlineCrashDump ? offlineCrashDump.bundle.rttTail : rttLogs;
  return (
    <RttTerminalView
      density={density}
      rttLogs={displayedRttLogs}
      isHardwareAttached={hardwareAttachedNow}
      rttAutoPoll={rttAutoPoll}
      onToggleRttAutoPoll={caps.rttRead ? () => setRttPolling({ enabled: !rttAutoPoll }) : undefined}
      showSwo={caps.swo}
      swoPackets={swoPackets}
      onClearSwo={() => setSwoPackets([])}
      onSwoBytes={caps.swo ? feedSwoTrace : undefined}
      onSendRttCommand={caps.rttWrite && !offlineCrashDump ? sendTerminal : undefined}
      onClearRttLogs={() => setRttLogs([])}
      terminalChannel={terminalChannel}
      onRttChannel={(channel) => setRttPolling({ channel })}
      period={terminalPeriod}
      onPeriod={(period) => setRttPolling({ period })}
    />
  );
};
