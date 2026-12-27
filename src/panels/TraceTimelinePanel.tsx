// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import { Play, Square } from 'lucide-react';
import React, { Suspense, useMemo } from 'react';
import { inspectTask, jumpToTaskCode, togglePeriodicStream } from '../controllers';
import { useWorkspaceText } from '../i18n';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc, getPopoutTraceArchive, isPopoutTraceRunning, isPopoutWindow } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';
import { Badge, Button, StableLabel } from '../ui';

import { dockController } from '../workbench/dockController';

import { LazyRtosSystemView, PanelLoadingFallback } from './panelViews';
export const TraceTimelinePanel: React.FC<IDockviewPanelProps> = () => {
  const themeId = useUiStore((s) => s.themeId);
  const samplePeriod = useUiStore((s) => s.samplePeriod);
  const setErrorBanner = useUiStore((s) => s.setErrorBanner);
  const setActiveView = useUiStore((s) => s.setActiveView);

  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const probexSession = useSessionStore((s) => s.probexSession);

  const status = useDebugStore((s) => s.status);
  const rtos = useDebugStore((s) => s.snapshot.rtos);
  const hardwareRtosSnapshot = useDebugStore((s) => s.hardwareRtosSnapshot);
  const traceVersion = useDebugStore((s) => s.traceVersion);
  const inspectedTaskId = useDebugStore((s) => s.inspectedTaskId);
  const bumpTraceVersion = useDebugStore((s) => s.bumpTraceVersion);

  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const chip = useSessionStore(s => s.selectedChipId);
  const gdb = useSessionStore(s => s.gdbServerStatus.running);
  const canStart = deviceCapabilities(chip, probexSession).systemView && !gdb;
  const popout = isPopoutWindow();
  const tracing = popout ? isPopoutTraceRunning() : !!telemetryBus.traceCapture;
  const archive = popout ? getPopoutTraceArchive() : telemetryBus.traceArchive;
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && (popout || telemetryBus.probexClient?.isConnected())
  );
  const activeRtos = offlineCrashDump ? offlineCrashDump.bundle.rtos : (hardwareRtosSnapshot ?? rtos);

  const tr = useWorkspaceText();
  const title = 'Trace Timeline · ' + tr('实时任务与中断追踪（兼容 RTT / SystemView）');
  const progress = tracing && archive ? `${tr('RTT 轮询暂停')} · ${archive.total} ${tr('条记录')}` : '';
  return (
    <div className="h-full w-full flex flex-col min-h-0">
      <div className="flex items-center gap-2 px-3 py-1.5 bg-oz-panel border-b border-oz-border text-xs text-oz-secondary shrink-0">
        <div className="flex flex-1 min-w-0 items-center justify-between gap-2">
          <span className="font-medium text-oz-text truncate" title={title}>{title}</span>
          {progress && (
            <Badge tone="accent" className="max-w-full" title={progress} data-trace-count={archive?.total}>
              <span className="truncate">{progress}</span>
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            data-testid={tracing ? 'stop-trace' : 'start-trace'}
            size="xs"
            variant={tracing ? 'warning' : 'accent'}
            disabled={!hardwareAttachedNow || (!tracing && (!canStart || status !== 'running' || probexSession?.streaming))}
            onClick={() => {
              setActiveView('rtos-trace');
              togglePeriodicStream(!tracing, samplePeriod, true);
            }}
          >
            {tracing ? <Square className="w-3 h-3 fill-current" /> : <Play className="w-3 h-3 fill-current" />}
            <StableLabel labels={[tr('开始采集'), tr('停止采集')]} index={tracing ? 1 : 0} />
          </Button>
        </div>
      </div>
      <Suspense fallback={<PanelLoadingFallback />}>
        <LazyRtosSystemView
          awareness={false}
          halted={status === 'halted'}
          rtos={activeRtos}
          archive={archive}
          revision={traceVersion}
          activeTheme={activeTheme}
          inspectedTaskId={inspectedTaskId}
          onInspectTask={(task) => {
            inspectTask(task);
            dockController.openOrFocusPanel('code-disasm');
          }}
          onJumpToTaskCode={(task) => {
            jumpToTaskCode(task);
            dockController.openOrFocusPanel('code-disasm');
          }}
          onClearTrace={() => {
            if (dispatchPopoutRpc({ op: 'clearTrace' })) return;
            if (telemetryBus.traceCapture) {
              return setErrorBanner('请先停止采集再清空时间轴');
            }
            telemetryBus.traceArchive = null;
            bumpTraceVersion();
          }}
        />
      </Suspense>
    </div>
  );
};
