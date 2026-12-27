// SPDX-License-Identifier: BSD-3-Clause
import type { IDockviewPanelProps } from 'dockview-react';
import React, { Suspense, useMemo } from 'react';
import { inspectTask, jumpToTaskCode } from '../controllers';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';

import { inspectTaskStacks } from '../engine/stopDiagnostics';
import { useI18nStore } from '../i18n';
import { dockController } from '../workbench/dockController';

import { LazyRtosSystemView, PanelLoadingFallback } from './panelViews';
export const RtosTasksPanel: React.FC<IDockviewPanelProps> = () => {
  const themeId = useUiStore((s) => s.themeId);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const status = useDebugStore((s) => s.status);
  const snapshot = useDebugStore((s) => s.snapshot);
  const elf = useFirmwareStore((s) => s.elf);
  const rtos = snapshot.rtos;
  const hardwareRtosSnapshot = useDebugStore((s) => s.hardwareRtosSnapshot);
  const traceVersion = useDebugStore((s) => s.traceVersion);
  const inspectedTaskId = useDebugStore((s) => s.inspectedTaskId);

  const walk = useDebugStore((s) => s.rtosIssue);
  const zh = useI18nStore((s) => s.locale === 'zh-CN');
  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const activeRtos = offlineCrashDump ? offlineCrashDump.bundle.rtos : (hardwareRtosSnapshot ?? rtos);

  const alerts = useMemo(() => {
    if (offlineCrashDump || (status !== 'halted' && status !== 'fault') || (!walk && !hardwareRtosSnapshot)) return [];
    return inspectTaskStacks(elf, snapshot, hardwareRtosSnapshot, walk ?? {}).alerts;
  }, [elf, snapshot, hardwareRtosSnapshot, walk, offlineCrashDump, status]);
  const warnings = alerts.length > 0 && (
    <div className="max-h-32 overflow-auto shrink-0 p-2 text-xs" data-rtos-stack-alerts>
      {alerts.map(a => (
        <p key={a.tcb} className={a.code === 'low_stack_margin' ? 'text-oz-warning-text' : 'text-oz-danger-text'}>
          {a.name} · {a.source === 'fill' ? (zh ? '填充估算' : 'Fill estimate') :
            (a.source === 'live' ? (zh ? '现场 SP' : 'Live SP') : (zh ? '保存的 SP' : 'Saved SP'))}
          {a.sp !== undefined && ' 0x' + a.sp.toString(16)} ·{' '}
          {a.code === 'low_stack_margin' ? (zh ? '栈余量低' : 'Low stack reserve') + ' ' + a.margin + ' B' :
            a.margin < 0 ? (zh ? '低于栈底，疑似溢出' : 'Below stack base, possible overflow') + ' ' + -a.margin + ' B' :
              (zh ? '超出栈顶' : 'Above stack top') + ' ' + (a.sp! - a.endExclusive) + ' B'}
          {' · [0x' + a.base.toString(16) + ', 0x' + a.endExclusive.toString(16) + ')'}
        </p>
      ))}
    </div>
  );
  const detail = walk?.issue;
  if (!offlineCrashDump && walk && (walk.list || detail) && (status === 'halted' || status === 'fault')) {
    return (
      <section className="p-3 text-xs space-y-2 overflow-auto" data-rtos-invalid>
        <p className="text-oz-warning-text">
          {walk.kernel} ·{' '}
          {zh
            ? '线程列表校验失败，已隐藏不完整的任务表'
            : 'Thread list validation failed. Incomplete table hidden.'}
        </p>
        {warnings}
        {detail?.code === 'unsupported_tcb_layout' && (
          <p>{zh ? '无法确认 OS_TCB 布局' : 'Cannot verify OS_TCB layout'}</p>
        )}
        {detail?.code === 'invalid_tcb_signature' && (
          <p>TCB 0x{detail.address.toString(16)} · {zh ? '无效标识' : 'Invalid signature'} 0x{detail.signature.toString(16)}</p>
        )}
        {detail?.code === 'invalid_task_stack' && (
          <p>TCB 0x{detail.address.toString(16)} · {zh ? '无效栈范围' : 'Invalid stack range'} 0x{detail.stackBase.toString(16)} · {detail.stackSize} B</p>
        )}
        {walk.list && <p>
          {zh ? '通过校验' : 'Validated'} {walk.list.accepted} / {walk.list.expected ?? walk.list.visited}
          {' · '}
          {zh ? '链表闭合' : 'Closed'} {String(walk.list.closed)} · 0x{walk.list.stoppedAt.toString(16)}
        </p>}
        {walk.active && (
          <p className="font-mono">
            {zh ? '当前线程' : 'Current thread'} {walk.active.name}
            {' · TCB 0x'}
            {walk.active.tcbAddr.toString(16)} · {walk.active.stackSize} B
          </p>
        )}
      </section>
    );
  }
  const view = (
    <Suspense fallback={<PanelLoadingFallback />}>
      <LazyRtosSystemView
        awareness
        halted={!!offlineCrashDump || status === 'halted' || status === 'fault'}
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
  return warnings ? (
    <div className="flex flex-col h-full">
      {warnings}
      <div className="flex-1 min-h-0">{view}</div>
    </div>
  ) : view;
};
