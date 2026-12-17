// SPDX-License-Identifier: BSD-3-Clause
import type { IDockviewPanelProps } from 'dockview-react';
import React, { useMemo } from 'react';
import { jumpToAddress, resetProfiling } from '../controllers';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useUiStore } from '../stores';

import { dockController } from '../workbench/dockController';

import { ProfilingView } from '../components/ProfilingView';

export const ProfilingPanel: React.FC<IDockviewPanelProps> = () => {
  const density = useUiStore((s) => s.density);
  const profilingVersion = useDebugStore((s) => s.profilingVersion);
  const { profilingHotspots, profilingTotalSamples } = useMemo(() => {
    void profilingVersion;
    return telemetryBus.computeProfilingHotspots();
  }, [profilingVersion]);
  return (
    <ProfilingView
      density={density}
      profilingHotspots={profilingHotspots}
      profilingTotalSamples={profilingTotalSamples}
      onResetProfiling={resetProfiling}
      onJumpToCode={(addr) => {
        jumpToAddress(addr, false);
        dockController.openOrFocusPanel('code-disasm');
      }}
    />
  );
};
