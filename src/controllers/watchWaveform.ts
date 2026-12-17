// SPDX-License-Identifier: BSD-3-Clause
import { WatchVariable } from '../types/debugger';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useUiStore } from '../stores';
import { dockController } from '../workbench/dockController';
import { toggleWatchPlot } from './debugExecutionController';
import { togglePeriodicStream } from './probeSessionController';

function prepareWatchWaveform(id: string): { watch: WatchVariable; shouldStartStream: boolean } | null {
  const session = telemetryBus.probexClient?.getSession();
  const { snapshot, status } = useDebugStore.getState();
  const watch = snapshot.watchVariables.find((w) => w.id === id);
  if (!watch || !session?.activeTransport || useFirmwareStore.getState().offlineCrashDump) return null;
  const ui = useUiStore.getState();
  if (
    session.streaming &&
    (telemetryBus.traceCapture || !telemetryBus.streamWatches.some((w) => w.id === id))
  ) {
    ui.setErrorBanner('请先停止当前采集，再切换通道');
    return null;
  }
  if (!watch.plotEnabled) toggleWatchPlot(id);
  ui.setActiveView('live-graph');
  return { watch, shouldStartStream: status === 'running' && !session.streaming };
}

export function openWatchWaveform(id: string) {
  if (dispatchPopoutRpc({ op: 'openWatchWaveform', id })) return;
  const prepared = prepareWatchWaveform(id);
  if (!prepared) return;
  dockController.switchPerspective('scope-trace');
  dockController.openOrFocusPanel('live-scope');
  if (prepared.shouldStartStream) togglePeriodicStream(true, useUiStore.getState().samplePeriod);
}

/** Opens an individual signal scope pane in the active Dockview layout without switching perspectives. */
export function openSignalDockPanel(id: string) {
  if (dispatchPopoutRpc({ op: 'openSignalDockPanel', id })) return;
  const prepared = prepareWatchWaveform(id);
  if (!prepared) return;
  dockController.spawnSignalScopePanel(prepared.watch);
  if (prepared.shouldStartStream) togglePeriodicStream(true, useUiStore.getState().samplePeriod);
}
