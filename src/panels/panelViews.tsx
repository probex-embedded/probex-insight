// SPDX-License-Identifier: BSD-3-Clause
import React, { lazy } from 'react';

export const LazyElfInspectorView = lazy(() =>
  import('../components/ElfInspectorView').then((m) => ({ default: m.ElfInspectorView }))
);
export const LazyLiveGraphView = lazy(() =>
  import('../components/LiveGraphView').then((m) => ({ default: m.LiveGraphView }))
);
export const LazyRtosSystemView = lazy(() =>
  import('../components/RtosSystemView').then((m) => ({ default: m.RtosSystemView }))
);
export const LazyFaultInspectorView = lazy(() =>
  import('../components/FaultInspectorView').then((m) => ({ default: m.FaultInspectorView }))
);
export const LazyProbeBridgeView = lazy(() =>
  import('../components/ProbeBridgeView').then((m) => ({ default: m.ProbeBridgeView }))
);

export const PanelLoadingFallback: React.FC = () => (
  <div className="flex-1 flex items-center justify-center bg-oz-canvas text-xs font-mono text-oz-faint">
    Loading panel...
  </div>
);
