// SPDX-License-Identifier: BSD-3-Clause
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useUiStore } from '../stores';
import { dockController } from '../workbench/dockController';
import { toggleWatchPlot } from './debugExecutionController';
import { togglePeriodicStream } from './probeSessionController';

export function openWatchWaveform(id: string) {
  if (dispatchPopoutRpc({ op: 'openWatchWaveform', id })) return;
  const session = telemetryBus.probexClient?.getSession();
  const { snapshot, status } = useDebugStore.getState();
  const watch = snapshot.watchVariables.find((w) => w.id === id);
  if (!watch || !session?.activeTransport || useFirmwareStore.getState().offlineCrashDump) return;
  const ui = useUiStore.getState();
  if (
    session.streaming &&
    (telemetryBus.traceCapture || !telemetryBus.streamWatches.some((w) => w.id === id))
  ) {
    ui.setErrorBanner('请先停止当前采集，再切换通道');
    return;
  }
  if (!watch.plotEnabled) toggleWatchPlot(id);
  ui.setActiveView('live-graph');
  dockController.switchPerspective('scope-trace');
  dockController.openOrFocusPanel('live-scope');
  if (status === 'running' && !session.streaming) togglePeriodicStream(true, ui.samplePeriod);
}
