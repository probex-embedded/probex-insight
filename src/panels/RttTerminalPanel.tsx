// SPDX-License-Identifier: BSD-3-Clause
import { ProbeXDebugTransportKind } from '../engine/probexProtocol';
import { telemetryBus } from '../services/telemetryBus';
import { SwoItmStreamDecoder } from '../engine/swoCapture';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import React from 'react';
import { feedSwoTrace, isHardwareAttachedNow, sendTerminal } from '../controllers';
import { clearTerminalLogs, setRttPolling } from '../controllers/popoutController';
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
  const hardwareAttachedNow = !offlineCrashDump && isHardwareAttachedNow();

  const caps = deviceCapabilities(chip, probexSession);
  // Receiving the probe pin is independent of permission to configure target registers.
  const receiver = !offlineCrashDump && probexSession?.activeTransport?.kind === ProbeXDebugTransportKind.ArmSwd;
  const activeLink = probexSession?.activeTransport;
  const flashing = useSessionStore(s => s.isFlashing);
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
      readSwoCapabilities={receiver && !flashing ? readCapabilities : undefined}
      recordSwo={receiver ? async (baud, ms, signal, receive) => {
        const client = telemetryBus.probexClient;
        if (!client || client.getSession()?.activeTransport !== activeLink || useSessionStore.getState().isFlashing)
          throw Error('SWO unavailable');
        const active = client.getSession()?.activeTransport;
        const decoder = new SwoItmStreamDecoder();
        let pending: ReturnType<typeof decoder.push> = [];
        let refreshed = performance.now();
        const flush = () => {
          if (client !== telemetryBus.probexClient || client.getSession()?.activeTransport !== active)
            throw Error('SWO session changed');
          if (pending.length) {
            const batch = pending;
            pending = [];
            useDebugStore.getState().setSwoPackets(prev => [...prev, ...batch].slice(-500));
          }
          refreshed = performance.now();
        };
        const trace = await client.recordSwo(baud, ms, signal, (chunk, total) => {
          const packets = decoder.push(chunk);
          if (packets.length) pending = pending.concat(packets).slice(-500);
          if (performance.now() - refreshed >= 100) flush();
          return receive(chunk, total);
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
