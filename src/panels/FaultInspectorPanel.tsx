// SPDX-License-Identifier: BSD-3-Clause
import type { IDockviewPanelProps } from 'dockview-react';
import React, { Suspense } from 'react';
import { clearFault, jumpToAddress, runProbeQuickAction } from '../controllers';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';

import { dockController } from '../workbench/dockController';

import { LazyFaultInspectorView, PanelLoadingFallback } from './panelViews';
export const FaultInspectorPanel: React.FC<IDockviewPanelProps> = () => {
  const setErrorBanner = useUiStore((s) => s.setErrorBanner);
  const elf = useFirmwareStore((s) => s.elf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const probexSession = useSessionStore((s) => s.probexSession);

  const status = useDebugStore((s) => s.status);
  const rtos = useDebugStore((s) => s.snapshot.rtos);
  const hardwareRtosSnapshot = useDebugStore((s) => s.hardwareRtosSnapshot);
  const hardwareFaultReport = useDebugStore((s) => s.hardwareFaultReport);

  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && telemetryBus.probexClient?.isConnected()
  );
  const activeRtos = offlineCrashDump ? offlineCrashDump.bundle.rtos : (hardwareRtosSnapshot ?? rtos);
  const fault = useDebugStore((s) => s.snapshot.fault);
  const activeFault = offlineCrashDump ? offlineCrashDump.bundle.fault : (hardwareFaultReport ?? fault);

  return (
    <Suspense fallback={<PanelLoadingFallback />}>
      <LazyFaultInspectorView
        elf={elf}
        rtos={activeRtos}
        liveFault={activeFault}
        onReadFault={() =>
          hardwareAttachedNow && status !== 'running'
            ? runProbeQuickAction('read-fault')
            : setErrorBanner('请先连接并暂停目标')
        }
        onClearFault={clearFault}
        onJumpToCode={(addr) => {
          jumpToAddress(addr, false);
          dockController.openOrFocusPanel('code-disasm');
        }}
        onJumpToMemory={(addr) => {
          jumpToAddress(addr, true);
          dockController.openOrFocusPanel('memory-hex');
        }}
      />
    </Suspense>
  );
};
