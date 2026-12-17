// SPDX-License-Identifier: BSD-3-Clause
import type { IDockviewPanelProps } from 'dockview-react';
import React, { Suspense, useMemo } from 'react';
import { inspectTask, jumpToTaskCode } from '../controllers';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';

import { useI18nStore } from '../i18n';
import { dockController } from '../workbench/dockController';

import { LazyRtosSystemView, PanelLoadingFallback } from './panelViews';
export const RtosTasksPanel: React.FC<IDockviewPanelProps> = () => {
  const themeId = useUiStore((s) => s.themeId);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const status = useDebugStore((s) => s.status);
  const rtos = useDebugStore((s) => s.snapshot.rtos);
  const hardwareRtosSnapshot = useDebugStore((s) => s.hardwareRtosSnapshot);
  const traceVersion = useDebugStore((s) => s.traceVersion);
  const inspectedTaskId = useDebugStore((s) => s.inspectedTaskId);

  const issue = useDebugStore((s) => s.rtosIssue);
  const zh = useI18nStore((s) => s.locale === 'zh-CN');
  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const activeRtos = offlineCrashDump ? offlineCrashDump.bundle.rtos : (hardwareRtosSnapshot ?? rtos);

  if (!offlineCrashDump && issue?.list && (status === 'halted' || status === 'fault')) {
    return (
      <section className="p-3 text-xs space-y-2 overflow-auto" data-rtos-invalid>
        <p className="text-oz-warning-text">
          {issue.kernel} ·{' '}
          {zh
            ? '线程列表校验失败，已隐藏不完整的任务表'
            : 'Thread list validation failed. Incomplete table hidden.'}
        </p>
        <p>
          {zh ? '通过校验' : 'Validated'} {issue.list.accepted} / {issue.list.expected ?? issue.list.visited}
          {' · '}
          {zh ? '链表闭合' : 'Closed'} {String(issue.list.closed)} · 0x{issue.list.stoppedAt.toString(16)}
        </p>
        {issue.active && (
          <p className="font-mono">
            {zh ? '当前线程' : 'Current thread'} {issue.active.name}
            {' · TCB 0x'}
            {issue.active.tcbAddr.toString(16)} · {issue.active.stackSize} B
          </p>
        )}
      </section>
    );
  }
  return (
    <Suspense fallback={<PanelLoadingFallback />}>
      <LazyRtosSystemView
        awareness
        halted={status === 'halted' || status === 'fault'}
        rtos={activeRtos}
        archive={telemetryBus.traceArchive}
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
        onClearTrace={() => undefined}
      />
    </Suspense>
  );
};
