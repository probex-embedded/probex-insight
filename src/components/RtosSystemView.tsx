// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import type { TraceArchiveView } from '../services/windowSync';
import React, { useMemo, useState } from 'react';
import { Crosshair, Search, Layers } from 'lucide-react';
import {
  RtosSnapshot,
  RtosTaskInfo,
  SystemViewEvent,
  SystemViewSegment,
} from '../types/debugger';
import { ThemeDefinition } from '../theme/themes';
import { useWorkspaceText } from '../i18n';
import { SystemViewTimeline } from './SystemViewTimeline';

interface RtosSystemViewProps {
  awareness: boolean;
  halted: boolean;
  archive: TraceArchiveView | null;
  rtos: RtosSnapshot;
  revision: number;
  activeTheme: ThemeDefinition;
  inspectedTaskId: string | null;

  onInspectTask: (task: RtosTaskInfo) => void;
  onJumpToTaskCode: (task: RtosTaskInfo) => void;
  onClearTrace: () => void;
}

type RtosSubTab = 'tasks' | 'sync' | 'timers';
type EventFilter = 'ALL' | 'ISR' | 'TASK' | 'SYNC';

export const RtosSystemView: React.FC<RtosSystemViewProps> = ({
  rtos,
  archive,
  revision,
  awareness,
  halted,
  activeTheme,
  inspectedTaskId,

  onInspectTask,
  onJumpToTaskCode,
  onClearTrace,
}) => {
  const tr = useWorkspaceText();
  const [subTab, setSubTab] = useState<RtosSubTab>('tasks');
  const [selectedLaneId, setSelectedLaneId] = useState<string | null>(null);
  const [eventFilter, setEventFilter] = useState<EventFilter>('ALL');
  const [eventSearch, setEventSearch] = useState('');

  const [windowUs, setWindowUs] = useState(10000);
  const [position, seek] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [page, setPage] = useState(0);
  const [windowData, setWindowData] = useState<{ segments: SystemViewSegment[]; events: SystemViewEvent[] }>({
    segments: [],
    events: [],
  });
  const duration = archive?.duration ?? 0;
  const latest = Math.max(0, duration - windowUs);
  const minUs = Math.min(latest, position ?? latest);
  const paused = position !== null;
  const traceSegments = windowData.segments;
  const traceEvents = windowData.events;
  React.useEffect(() => {
    seek(null);
    setNotice('');
    setSelectedLaneId(null);
  }, [archive]);
  React.useEffect(() => setSubTab('tasks'), [awareness]);
  React.useEffect(() => {
    let cancelled = false;
    if (awareness || !archive) {
      setWindowData({ segments: [], events: [] });
      return;
    }
    archive
      .range(minUs, minUs + windowUs)
      .then((data) => {
        if (!cancelled) setWindowData(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setWindowData({ segments: [], events: [] });
          setNotice(String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [awareness, archive, minUs, windowUs, paused ? null : revision]);
  React.useEffect(() => setPage(0), [minUs, windowUs, eventFilter, eventSearch, selectedLaneId]);
  const handleExportTrace = async () => {
    if (!archive) return;
    try {
      setNotice(tr('已导出') + ' ' + (await archive.exportCsv()));
    } catch (err) {
      setNotice(tr('导出失败') + ' ' + String(err));
    }
  };

  const filteredEvents = useMemo(() => {
    const q = eventSearch.trim().toLowerCase();
    return traceEvents
      .filter((e) => {
        if (selectedLaneId && e.laneId !== selectedLaneId) return false;
        if (eventFilter === 'ISR' && e.type !== 'ISR_ENTER' && e.type !== 'ISR_EXIT') return false;
        if (
          eventFilter === 'TASK' &&
          e.type !== 'TASK_START' &&
          e.type !== 'TASK_STOP' &&
          e.type !== 'TASK_READY'
        ) {
          return false;
        }
        if (eventFilter === 'SYNC' && e.type !== 'SYNC') return false;
        if (!q) return true;
        return (
          e.contextName.toLowerCase().includes(q) ||
          e.apiName.toLowerCase().includes(q) ||
          e.detail.toLowerCase().includes(q)
        );
      })
      .reverse();
  }, [traceEvents, selectedLaneId, eventFilter, eventSearch]);

  const heapPct = Math.min(100, Math.round((rtos.heapUsed / Math.max(1, rtos.heapTotal)) * 100));

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-auto bg-oz-canvas">
      {awareness && (
        <>
          <div className="px-4 py-2 text-xs bg-oz-panel text-oz-secondary">
            RTOS Awareness ·{' '}
            {!halted
              ? tr('运行中，请暂停目标读取现场')
              : rtos.tasks.length
                ? tr('停机快照 · 选择任务查看保存的上下文和调用栈')
                : tr('未读取到任务，请在内核启动后暂停')}
          </div>
          {halted && (
            <div className="px-4 py-2 bg-oz-panel border-b border-oz-border flex flex-wrap items-center justify-between gap-4 shrink-0">
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-oz-accent-text" />
                  <span className="text-xs font-semibold text-oz-text whitespace-nowrap">RTOS Kernel</span>
                  <span className="text-xs text-oz-accent-text">
                    {rtos.tasks.length ? rtos.kernel.toUpperCase() : tr('自动识别')}
                  </span>
                </div>

                <div className="text-[11px] font-mono text-oz-muted flex items-center gap-2 whitespace-nowrap tabular-nums">
                  <span className="text-oz-text">{rtos.kernelVersion}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    TCB Ptr <span className="text-oz-accent-text">{rtos.kernelSymbol}</span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Tick <span className="text-oz-text">{rtos.tickCount}</span> ({rtos.tickRateHz}Hz)
                  </span>
                  {rtos.heapTotal > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Heap <span className="text-oz-text">{(rtos.heapUsed / 1024).toFixed(1)}</span>/
                        {(rtos.heapTotal / 1024).toFixed(0)} KB ({heapPct}%)
                      </span>
                    </>
                  )}
                </div>
              </div>

              {rtos.cpuLoad.taskPercent + rtos.cpuLoad.idlePercent + rtos.cpuLoad.isrPercent > 0 && (
                <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums shrink-0">
                  <div className="flex items-center gap-2">
                    <span className="text-oz-warning-text">ISR {rtos.cpuLoad.isrPercent.toFixed(1)}%</span>
                    <span className="text-oz-accent-text">Tasks {rtos.cpuLoad.taskPercent.toFixed(1)}%</span>
                    <span className="text-oz-faint">Idle {rtos.cpuLoad.idlePercent.toFixed(1)}%</span>
                  </div>
                  <div className="w-32 h-2 bg-oz-canvas border border-oz-border rounded-xs overflow-hidden flex">
                    <div
                      className="bg-oz-warning h-full"
                      style={{ width: `${Math.min(100, rtos.cpuLoad.isrPercent)}%` }}
                    />
                    <div
                      className="bg-oz-accent h-full"
                      style={{ width: `${Math.min(100, rtos.cpuLoad.taskPercent)}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
      {!awareness && (
        <>
          {archive && (
            <div className="flex gap-3 items-center px-3 py-1 text-[11px] tabular-nums text-oz-secondary bg-oz-panel border-b border-oz-border">
              <span>
                RTT {archive.channel >= 0 ? archive.channel : '…'} · {(duration / 1e6).toFixed(2)} s ·{' '}
                {archive.total} {tr('条')}
              </span>
              <span title={archive.path}>
                {tr('内存')} {archive.cached}/{archive.capacity} · {archive.path ? tr('CSV 归档') : tr('等待归档')}
              </span>
              <span className={archive.lost || archive.error ? 'text-oz-danger-text' : ''}>
                {tr('目标报告丢失')} {archive.lost} · {tr('溢出')} {archive.gaps}{tr('次') ? ' ' + tr('次') : ''}
              </span>
              <button title={tr('前一窗口')} onClick={() => seek(Math.max(0, minUs - windowUs))}>
                ◀
              </button>
              <input
                className="flex-1 min-w-16"
                type="range"
                aria-label={tr('回看时间')}
                min={0}
                max={latest}
                step="any"
                value={minUs}
                onChange={(e) => seek(+e.target.value)}
              />
              <button title={tr('后一窗口')} onClick={() => seek(Math.min(latest, minUs + windowUs))}>
                ▶
              </button>
              <span>{(minUs / 1000).toFixed(2)} ms</span>
            </div>
          )}
          {(archive?.error || notice) && (
            <div className="text-xs px-3 py-1 select-text break-all text-oz-warning-text">
              {archive?.error || notice}
            </div>
          )}
          {/* Upper Half: SystemView Multi-Lane Gantt Timeline */}
          <div className="flex-[1.15] flex flex-col min-h-[145px] border-b border-oz-border">
            <SystemViewTimeline
              minUs={minUs}
              windowUs={windowUs}
              setWindowUs={setWindowUs}
              paused={paused}
              togglePause={() => seek(paused ? null : minUs)}
              handleExportTrace={asyncCallback(handleExportTrace)}
              lanes={archive?.lanes ?? []}
              segments={traceSegments}
              events={traceEvents}
              activeTheme={activeTheme}
              selectedLaneId={selectedLaneId}
              onSelectLane={setSelectedLaneId}
              onClearTrace={onClearTrace}
            />
          </div>
        </>
      )}
      <div className="flex-1 grid grid-cols-12 min-h-36 overflow-hidden">
        {awareness && halted && (
          <>
            <div className="col-span-12 lg:col-span-7 border-r border-oz-border flex flex-col min-h-0 bg-oz-panel">
              <div className="h-8 px-3 bg-oz-surface border-b border-oz-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-1">
                  {(
                    [
                      { id: 'tasks', label: `Tasks / TCB (${rtos.tasks.length})` },
                      { id: 'sync', label: `Queues / Sem / Mutex (${rtos.syncObjects.length})` },
                      { id: 'timers', label: `Software Timers (${rtos.timers.length})` },
                    ] as Array<{ id: RtosSubTab; label: string }>
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setSubTab(t.id)}
                      className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer whitespace-nowrap ${
                        subTab === t.id
                          ? 'bg-oz-elevated text-oz-accent-text'
                          : 'text-oz-muted hover:text-oz-text'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <span className="text-[10px] font-mono text-oz-faint whitespace-nowrap">
                  {tr('点击任务查看独立调用栈与 PC')}
                </span>
              </div>

              <div className="flex-1 overflow-auto">
                {subTab === 'tasks' && (
                  <table className="w-full text-[11px] font-mono tabular-nums">
                    <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0 border-b border-oz-border">
                      <tr>
                        <th className="py-1 px-2.5 text-left font-medium">Task Name</th>
                        <th className="py-1 px-2 text-left font-medium">State</th>
                        <th className="py-1 px-1.5 text-center font-medium">Prio</th>
                        <th className="py-1 px-2 text-left font-medium">TCB / PC</th>
                        <th className="py-1 px-2 text-left font-medium w-40">Stack (Peak / Size)</th>
                        <th className="py-1 px-2 text-right font-medium">SP</th>
                        <th className="py-1 px-2 text-right font-medium w-16">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-oz-divider">
                      {rtos.tasks.map((task) => {
                        const stackPct = Math.min(
                          100,
                          Math.round((task.stackHighWater / Math.max(1, task.stackSize)) * 100),
                        );
                        const isStackWarn = stackPct >= 75;
                        const isSelected = inspectedTaskId === task.id;
                        return (
                          <tr
                            key={task.id}
                            onClick={() => onInspectTask(task)}
                            className={`cursor-pointer transition-colors ${
                              isSelected ? 'bg-oz-accent-soft' : 'hover:bg-oz-surface'
                            }`}
                          >
                            <td className="py-1.5 px-2.5">
                              <div className="text-oz-text font-semibold">{task.name}</div>
                              {task.blockReason && task.state === 'Blocked' && (
                                <div className="text-[10px] text-oz-faint truncate max-w-[160px]">
                                  {task.blockReason}
                                </div>
                              )}
                            </td>
                            <td className="py-1.5 px-2">
                              <span
                                className={`font-semibold ${
                                  task.state === 'Running'
                                    ? 'text-oz-success-text'
                                    : task.state === 'Ready'
                                      ? 'text-oz-accent-text'
                                      : task.state === 'Blocked'
                                        ? 'text-oz-warning-text'
                                        : 'text-oz-faint'
                                }`}
                              >
                                {task.state}
                              </span>
                            </td>
                            <td className="py-1.5 px-1.5 text-center text-oz-secondary">{task.priority}</td>
                            <td className="py-1.5 px-2 text-oz-muted">
                              <div>0x{task.tcbAddr.toString(16).padStart(8, '0')}</div>
                              <div className="text-[10px] text-oz-faint">
                                {task.pc ? 'PC 0x' + task.pc.toString(16).padStart(8, '0') : 'PC —'}
                              </div>
                            </td>
                            <td className="py-1.5 px-2">
                              <div className="flex items-center justify-between text-[10px] mb-0.5">
                                <span
                                  className={
                                    isStackWarn ? 'text-oz-danger-text font-semibold' : 'text-oz-secondary'
                                  }
                                >
                                  {task.stackSize
                                    ? (task.stackHighWater || '—') + '/' + task.stackSize + 'B'
                                    : '—'}
                                </span>
                                <span
                                  className={
                                    isStackWarn ? 'text-oz-danger-text font-semibold' : 'text-oz-faint'
                                  }
                                >
                                  {task.stackHighWater ? stackPct + '%' : '—'}
                                </span>
                              </div>
                              <div className="h-1.5 bg-oz-canvas border border-oz-border rounded-xs overflow-hidden">
                                <div
                                  className={isStackWarn ? 'bg-oz-danger h-full' : 'bg-oz-accent h-full'}
                                  style={{ width: stackPct + '%' }}
                                />
                              </div>
                            </td>
                            <td className="py-1.5 px-2 text-right text-oz-text font-medium">
                              0x{task.sp.toString(16)}
                            </td>
                            <td className="py-1.5 px-2 text-right">
                              <button
                                type="button"
                                disabled={!task.pc}
                                title={tr('切换到该任务调用栈并定位至源码/反汇编')}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onJumpToTaskCode(task);
                                }}
                                className="px-1.5 py-0.5 inline-flex items-center gap-1 text-[10px] text-oz-accent-text hover:bg-oz-elevated border border-oz-border rounded cursor-pointer whitespace-nowrap"
                              >
                                <Crosshair className="w-3 h-3" />
                                {tr('定位')}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}

                {subTab === 'sync' && (
                  <table className="w-full text-[11px] font-mono tabular-nums">
                    <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0 border-b border-oz-border">
                      <tr>
                        <th className="py-1 px-2.5 text-left font-medium">Object Name</th>
                        <th className="py-1 px-2 text-left font-medium">Type</th>
                        <th className="py-1 px-2 text-left font-medium">Address</th>
                        <th className="py-1 px-2 text-right font-medium">Count / Bits</th>
                        <th className="py-1 px-2 text-left font-medium">Owner / Waiting</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-oz-divider">
                      {rtos.syncObjects.map((obj) => (
                        <tr key={obj.id} className="hover:bg-oz-surface">
                          <td className="py-1.5 px-2.5 text-oz-text font-semibold">{obj.name}</td>
                          <td className="py-1.5 px-2 text-oz-accent-text">{obj.kind}</td>
                          <td className="py-1.5 px-2 text-oz-faint">
                            0x{obj.address.toString(16).padStart(8, '0')}
                          </td>
                          <td className="py-1.5 px-2 text-right text-oz-secondary">
                            {obj.kind === 'EventGroup'
                              ? `0x${obj.count.toString(16).padStart(4, '0')}`
                              : obj.maxCount
                                ? `${obj.count} / ${obj.maxCount}`
                                : obj.count}
                          </td>
                          <td className="py-1.5 px-2 text-oz-muted">
                            {obj.ownerTask ? (
                              <span className="text-oz-warning-text mr-2">Owner: {obj.ownerTask}</span>
                            ) : null}
                            {obj.waitingTasks.length > 0 ? (
                              <span>Wait: {obj.waitingTasks.join(', ')}</span>
                            ) : (
                              !obj.ownerTask && <span className="text-oz-faint">Idle</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                {subTab === 'timers' && (
                  <table className="w-full text-[11px] font-mono tabular-nums">
                    <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0 border-b border-oz-border">
                      <tr>
                        <th className="py-1 px-2.5 text-left font-medium">Timer</th>
                        <th className="py-1 px-2 text-right font-medium">Period</th>
                        <th className="py-1 px-2 text-right font-medium">Remaining</th>
                        <th className="py-1 px-2 text-center font-medium">Mode</th>
                        <th className="py-1 px-2 text-left font-medium">Callback</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-oz-divider">
                      {rtos.timers.map((tmr) => (
                        <tr key={tmr.id} className="hover:bg-oz-surface">
                          <td className="py-1.5 px-2.5 text-oz-text font-semibold">{tmr.name}</td>
                          <td className="py-1.5 px-2 text-right text-oz-secondary">{tmr.periodMs} ms</td>
                          <td className="py-1.5 px-2 text-right text-oz-accent-text">
                            {tmr.active ? tmr.remainingMs + ' ms' : tr('未运行')}
                          </td>
                          <td className="py-1.5 px-2 text-center text-oz-muted">
                            {tmr.autoReload ? 'Periodic' : 'OneShot'}
                          </td>
                          <td className="py-1.5 px-2 text-oz-faint">{tmr.callbackName}()</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            <div className="col-span-12 lg:col-span-5 p-3 overflow-auto text-xs font-mono text-oz-secondary">
              {rtos.tasks
                .filter((t) => t.id === (inspectedTaskId ?? rtos.activeTaskId))
                .map((t) => (
                  <div key={t.id}>
                    <div className="text-oz-text mb-3">
                      {t.name} · {t.state === 'Interrupted' ? tr('中断前保存现场') : t.state === 'Running' ? rtos.hart === undefined ? tr('停机现场') : `Hart ${rtos.hart} ${tr('停机现场')}` : tr('任务保存现场')}
                    </div>
                    <div>
                      TCB 0x{t.tcbAddr.toString(16)} · SP 0x{t.sp.toString(16)} · PC{' '}
                      {t.pc ? '0x' + t.pc.toString(16) : '—'}
                    </div>
                    {t.savedContext && (
                      <div className="my-2">
                        {t.state === 'Running' ? tr('当前 SP') : tr('保存帧')} 0x{t.savedContext.frameSp.toString(16)}
                        {t.savedContext.ra !== undefined && ' · RA 0x' + t.savedContext.ra.toString(16)}
                        {t.savedContext.fp !== undefined && ' · FP 0x' + t.savedContext.fp.toString(16)}
                      </div>
                    )}
                    <div className="my-2">
                      {tr('栈基址')} 0x{t.stackBase.toString(16)} · {tr('优先级')} {t.priority}
                    </div>
                    <div className="text-oz-text py-2 border-b border-oz-border">{tr('调用栈')}</div>
                    {!t.stackFrames.length && <div>{tr('没有可验证的保存帧')}</div>}
                    {t.stackFrames.map((f) => (
                      <div key={f.level} className="py-1">
                        #{f.level} 0x{f.address.toString(16)} {f.functionName} {f.sourceFile} {f.sourceLine}{' '}
                        {f.argsSummary?.startsWith('SP+') ? tr('（栈扫描推测）') : ''}
                      </div>
                    ))}
                  </div>
                ))}
            </div>
          </>
        )}
        {!awareness && (
          <div className="col-span-12 flex flex-col min-h-0 bg-oz-code-bg">
            <div className="h-8 px-2.5 bg-oz-surface border-b border-oz-border flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
              <div className="flex items-center gap-0.5">
                {(['ALL', 'ISR', 'TASK', 'SYNC'] as EventFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setEventFilter(f)}
                    className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                      eventFilter === f
                        ? 'bg-oz-elevated text-oz-accent-text'
                        : 'text-oz-faint hover:text-oz-secondary'
                    }`}
                  >
                    {f}
                  </button>
                ))}
                {selectedLaneId && (
                  <button
                    type="button"
                    onClick={() => setSelectedLaneId(null)}
                    className="ml-1 px-1.5 py-0.5 text-[10px] font-mono text-oz-warning-text bg-oz-warning-soft rounded cursor-pointer"
                  >
                    {tr('清除轨道过滤')}
                  </button>
                )}
              </div>
              <div className="relative">
                <Search className="w-3 h-3 text-oz-faint absolute left-2 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={eventSearch}
                  onChange={(e) => setEventSearch(e.target.value)}
                  placeholder={tr('过滤事件 API...')}
                  className="w-28 h-6 pl-6 pr-2 text-[11px] bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
                />
              </div>
            </div>

            {filteredEvents.length > 24 && (
              <div className="flex items-center justify-center gap-4 text-xs">
                <button disabled={!page} onClick={() => setPage(page - 1)}>
                  {tr('上一页')}
                </button>
                {page + 1}/{Math.ceil(filteredEvents.length / 24)}
                <button
                  disabled={(page + 1) * 24 >= filteredEvents.length}
                  onClick={() => {
                    seek(minUs);
                    setPage(page + 1);
                  }}
                >
                  {tr('下一页')}
                </button>
              </div>
            )}
            <div className="flex-1 overflow-y-auto px-2 py-1 font-mono text-[11px] tabular-nums space-y-0.5">
              {filteredEvents.length === 0 ? (
                <div className="p-3 text-xs text-oz-faint">{tr('此时间窗口暂无匹配事件。')}</div>
              ) : (
                filteredEvents.slice(page * 24, page * 24 + 24).map((ev, slot) => (
                  <div
                    key={slot}
                    className="grid grid-cols-[96px_94px_106px_1fr] items-center gap-1.5 leading-[17px] hover:bg-oz-surface px-1 rounded-xs"
                  >
                    <span className="text-oz-faint text-right">{Math.round(ev.timestampUs)}µs</span>
                    <span
                      className={`truncate font-medium ${
                        ev.type === 'ISR_ENTER' || ev.type === 'ISR_EXIT'
                          ? 'text-oz-warning-text'
                          : ev.type === 'SYNC'
                            ? 'text-oz-success-text'
                            : 'text-oz-accent-text'
                      }`}
                    >
                      {ev.contextName}
                    </span>
                    <span className="text-oz-text truncate">{ev.apiName}</span>
                    <span className="text-oz-muted truncate">{ev.detail}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
