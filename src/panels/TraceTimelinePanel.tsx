// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import { Play, Square } from 'lucide-react';
import React, { Suspense, useMemo } from 'react';
import { inspectTask, jumpToTaskCode, togglePeriodicStream } from '../controllers';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc, getPopoutTraceArchive, isPopoutTraceRunning, isPopoutWindow } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';
import { Badge, Button } from '../ui';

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

  return (
    <div className="h-full w-full flex flex-col min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-oz-panel border-b border-oz-border text-xs text-oz-secondary shrink-0">
        <span className="font-medium text-oz-text">
          Trace Timeline · 实时任务与中断追踪（兼容 RTT / SystemView）
        </span>
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant={tracing ? 'warning' : 'accent'}
            disabled={!hardwareAttachedNow || (!tracing && (!canStart || status !== 'running' || probexSession?.streaming))}
            onClick={() => {
              setActiveView('rtos-trace');
              togglePeriodicStream(!tracing, samplePeriod, true);
            }}
          >
            {tracing ? (
              <>
                <Square className="w-3 h-3 fill-current" />
                停止采集
              </>
            ) : (
              <>
                <Play className="w-3 h-3 fill-current" />
                开始采集
              </>
            )}
          </Button>
          {tracing && archive && (
            <Badge tone="accent">RTT 轮询暂停 · {archive.total} 条记录</Badge>
          )}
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
