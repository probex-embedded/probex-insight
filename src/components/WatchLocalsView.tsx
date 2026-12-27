// SPDX-License-Identifier: BSD-3-Clause
import { useTargetEdit } from './useTargetEdit';
import { ArrowUpRight, Plus } from 'lucide-react';
import React, { useMemo, useState } from 'react';
import { locationText, unavailableMessage } from '../engine/sourceInspection';
import { formatTypedScalar } from '../engine/dwarfInfoParser';
import { displayValue, localBytes, ramRange, type DisplayFormat } from '../engine/inspection';
import { sizedType } from '../engine/watchTypes';
import { useWorkspaceText } from '../i18n';
import { useSessionStore, useUiStore } from '../stores';
import { DwarfVariableDef, ElfSymbol, LiveLocalVariable, StackFrame, WatchValueType, WaveformSample } from '../types/debugger';
import { InlineEdit, Input, MiniSelect, TextButton } from '../ui';
import { LocalObjectRow } from './LocalObjectRow';
import { PointerPreview } from './WatchDetails';
import { WatchTable, type WatchTableProps } from './WatchTable';

import { EvalResult } from '../engine/expressionEvaluator';
import { WaveformRingBuffer } from '../engine/waveformRingBuffer';
import { OscilloscopeCanvas } from './OscilloscopeCanvas';

interface Props extends WatchTableProps {
  localCount?: number;
  samples: WaveformSample[];
  ringBuffer?: WaveformRingBuffer;
  symbols: ElfSymbol[];
  onAddWatchSymbol: (sym: ElfSymbol) => void;
  onClearSamples: () => void;
  isHardwareAttached?: boolean;
  onEvaluateExpression?: (expr: string) => Promise<EvalResult>;
  onAddEvaluatedWatch?: (name: string, addr: number, type: WatchValueType, initial?: number) => void;
  frameLocals?: {
    functionName: string;
    locals: LiveLocalVariable[];
    objects?: {variable: DwarfVariableDef; address: number}[];
    frame?: StackFrame;
    frames?: StackFrame[];
    select?: (frame: StackFrame) => void;
  };
  onEditLocal?: (local: LiveLocalVariable, newValue: string) => void;
  liveRunningWatch?: boolean;
  onToggleLiveRunningWatch?: () => void;
  showLocals: boolean;
  onShowLocals: (show: boolean) => void;
}

export const WatchLocalsView: React.FC<Props> = ({
  activeTheme,
  density,
  architecture,
  cycle,
  localCount,
  inspectRam,
  watchVariables,
  samples,
  ringBuffer,
  symbols,
  isHalted,
  stopped,
  onToggleHaltOnly,
  onOpenWaveform,
  onDockWaveform,
  onToggleWatchPlot,
  onChangeWatchType,
  onEditWatchValue,
  liveEdits,
  onBeginLiveEdit,
  onRemoveWatch,
  onAddWatchSymbol,
  onClearSamples,
  onJumpToMemory,
  isHardwareAttached = false,
  onEvaluateExpression,
  onAddEvaluatedWatch,
  frameLocals,
  onEditLocal,
  liveRunningWatch = false,
  onToggleLiveRunningWatch,
  showLocals,
  onShowLocals,
  onEditWatchField,
}) => {
  const tr = useWorkspaceText();
  const isCompact = density === 'compact';
  const watchSubMode = showLocals ? 'locals' : 'watch';
  const [format, setFormat] = useState<DisplayFormat>('auto');
  const chip = useSessionStore((s) => s.selectedChipId);
  const scopeTrackMode = useUiStore((s) => s.scopeTrackMode);
  const toggleScopeTrackMode = useUiStore((s) => s.toggleScopeTrackMode);
  const colorIndices = useMemo(() => {
    const map: Record<string, number> = {};
    watchVariables.forEach((w, idx) => {
      map[w.id] = idx;
    });
    return map;
  }, [watchVariables]);
  const pointer = (address?: number) =>
    inspectRam && address && !(address & 3) && ramRange(chip, address, 4) ? (
      <PointerPreview
        chip={chip}
        key={[cycle, frameLocals?.frame?.level, address].join(':')}
        address={address}
        read={inspectRam}
        jump={onJumpToMemory}
      />
    ) : null;
  const addressLink = (address: number) => (
    <TextButton
      type="button"
      title={tr('在 Memory 中定位变量') + ' 0x' + address.toString(16)}
      data-watch-address={address}
      onClick={() => onJumpToMemory(address)}
      className="shrink-0 text-[10px] text-oz-muted hover:text-oz-accent-text hover:underline cursor-pointer"
    >
      <ArrowUpRight className="size-3" />
    </TextButton>
  );
  // A frame selection is not a new stop. Match the same activation even when
  // a call changes its level, and never compare two recursive calls by name alone.
  const lastStop = React.useRef<{ frames?: StackFrame[]; previous?: StackFrame[] }>({});
  const frames = frameLocals?.frames;
  const unavailable = frameLocals?.frame?.unavailableLocals ?? [];
  const objects = frameLocals?.objects ?? [];
  const count = localCount ?? (frameLocals?.locals.length ?? 0) + unavailable.length + objects.length;
  const frameName = (frame: StackFrame) =>
    [frame.functionName, ...(frame.inlineCalls ?? []).map(call => call.name)].join(' → ');
  const baseline = frames === lastStop.current.frames ? lastStop.current.previous : lastStop.current.frames;
  const priorFrame = baseline?.find(
    (f) => f.sp === frameLocals?.frame?.sp && f.functionName === frameLocals?.functionName
  );
  React.useLayoutEffect(() => {
    if (!isHardwareAttached) lastStop.current = {};
    else if (frames && frames !== lastStop.current.frames)
      lastStop.current = { frames, previous: lastStop.current.frames };
  }, [frames, isHardwareAttached]);
  const pinWatch = (name: string, address: number, type: WatchValueType | undefined, initial: number) => {
    if (!type || !onAddEvaluatedWatch || !isHalted) return null;
    const added = watchVariables.some((w) => w.name === name && w.address === address);
    return (
      <TextButton
        type="button"
        data-pin-watch={name}
        disabled={added}
        title={added ? name + ' ' + tr('已在 Watch') : tr('独立观察') + ' ' + name}
        aria-label={tr('独立观察') + ' ' + name}
        className="shrink-0 text-[10px] text-oz-accent-text hover:underline disabled:text-oz-faint"
        onClick={() => onAddEvaluatedWatch(name, address, type, initial)}
      >
        {added ? '✓' : '+W'}
      </TextButton>
    );
  };
  const priorOffline = React.useRef<typeof frameLocals>(undefined);
  const previous = useMemo(
    () =>
      !frames && priorOffline.current?.functionName === frameLocals?.functionName
        ? priorOffline.current
        : undefined,
    [frames, frameLocals]
  );
  React.useLayoutEffect(() => {
    priorOffline.current = frames ? undefined : frameLocals;
  }, [frames, frameLocals]);
  const [editingLocalKey, setEditingLocalKey] = useTargetEdit<string | null>(null);
  React.useEffect(() => {
    setEditingLocalKey(null);
  }, [cycle, isHalted, frameLocals?.frame, frameLocals?.functionName]);
  const [localDraft, setLocalDraft] = useState('');
  const [selectedAddSym, setSelectedAddSym] = useState('');
  React.useEffect(() => setSelectedAddSym(''), [symbols]);
  const [exprInput, setExprInput] = useState('');
  const evalSeq = React.useRef(0);
  const [exprResult, setExprResult] = useState<EvalResult | null>(null);
  const [expandedWatchIds, setExpandedWatchIds] = useState<Set<string>>(new Set());

  const toggleWatchExpand = (id: string) => {
    setExpandedWatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const objectSymbols = useMemo(() => symbols.filter((s) => s.type === 'OBJECT' && s.value > 0), [symbols]);

  const watchOptions = useMemo(
    () =>
      objectSymbols.map((s) => (
        <option key={s.index} value={s.index}>
          {s.name} (0x{s.value.toString(16)})
        </option>
      )),
    [objectSymbols]
  );
  return (
    <section className="w-full h-full flex-1 bg-oz-panel flex flex-col min-h-0 @container/dock">
      <div className="flex-1 grid grid-cols-[minmax(340px,1fr)_minmax(300px,1fr)] @min-[2000px]/dock:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] @max-[640px]/dock:grid-cols-1 @max-[640px]/dock:grid-rows-[minmax(240px,1fr)_minmax(160px,1fr)] min-h-0 overflow-auto">
        {/* Left: Variable Watch / Frame Locals Table */}
        <div className="@container/vars min-w-0 border-r border-oz-border flex flex-col min-h-0">
          <div className="p-1.5 border-b border-oz-border space-y-1 bg-oz-surface-alt shrink-0">
            <div className="grid grid-cols-[auto_68px] @min-[432px]/vars:grid-cols-[auto_68px_minmax(0,1fr)] items-center justify-between gap-1.5">
              <div className="flex justify-self-start items-center gap-0.5 bg-oz-canvas p-0.5 rounded border border-oz-border">
                <TextButton
                  type="button"
                  onClick={() => onShowLocals(false)}
                  className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                    watchSubMode === 'watch'
                      ? 'bg-oz-elevated text-oz-accent-text font-semibold'
                      : 'text-oz-faint hover:text-oz-secondary'
                  }`}
                >
                  Watch <span className="inline-block min-w-[5ch]">({watchVariables.length})</span>
                </TextButton>
                <TextButton
                  type="button"
                  onClick={() => onShowLocals(true)}
                  className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                    watchSubMode === 'locals'
                      ? 'bg-oz-elevated text-oz-accent-text font-semibold'
                      : 'text-oz-faint hover:text-oz-secondary'
                  }`}
                >
                  Locals <span className="inline-block min-w-[5ch]">({count})</span>
                </TextButton>
              </div>

              <MiniSelect
                aria-label={tr('数值显示')}
                value={format}
                onChange={(e) => setFormat(e.target.value as DisplayFormat)}
                title={tr('只改变显示，编辑仍按变量类型输入')}
                className="text-oz-secondary"
              >
                <option value="auto">{tr('自动')}</option>
                <option value="hex">HEX</option>
                <option value="dec">DEC</option>
                <option value="bin">BIN</option>
                <option value="f32">F32</option>
              </MiniSelect>
              {watchSubMode === 'watch' ? (
                <div className="flex items-center gap-1 @max-[432px]/vars:col-span-full min-w-0 h-6">
                  <MiniSelect
                    aria-label={tr('选择符号添加到 Live Watch')}
                    value={selectedAddSym}
                    onChange={(e) => setSelectedAddSym(e.target.value)}
                    className="flex-1"
                  >
                    <option value="">{tr('+ 添加符号...')}</option>
                    {watchOptions}
                  </MiniSelect>
                  <TextButton
                    aria-label={tr('添加选中符号到 Live Watch')}
                    type="button"
                    onClick={() => {
                      const found = objectSymbols.find((s) => String(s.index) === selectedAddSym);
                      if (found) {
                        onAddWatchSymbol(found);
                        setSelectedAddSym('');
                      }
                    }}
                    className="h-6 px-1.5 inline-flex items-center gap-0.5 text-[10px] bg-oz-elevated hover:bg-oz-hover text-oz-text rounded cursor-pointer shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                  </TextButton>
                  {onToggleLiveRunningWatch && (
                    <TextButton
                      type="button"
                      onClick={onToggleLiveRunningWatch}
                      aria-pressed={liveRunningWatch}
                      data-live-watch
                      title={tr('运行时自动读取 RAM，目标刷新率 20 Hz。波形采集中复用采样数据。')}
                      className={`h-6 px-1.5 text-[10px] font-mono rounded border cursor-pointer shrink-0 whitespace-nowrap ${
                        liveRunningWatch
                          ? 'bg-oz-success-soft text-oz-success-text border-oz-success-border font-semibold'
                          : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
                      }`}
                    >
                      Live 20 Hz
                    </TextButton>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-1 @max-[432px]/vars:col-span-full min-w-0 h-6 text-[11px] font-mono text-oz-muted">
                  {frames && frames.length > 1 ? (
                    <MiniSelect
                      aria-label={tr('局部变量栈帧')}
                      className="text-oz-accent-text"
                      value={frameLocals?.frame?.level}
                      onChange={(e) => {
                        const frame = frames.find((f) => f.level === Number(e.target.value));
                        if (frame) frameLocals?.select?.(frame);
                      }}
                    >
                      {frames.map((f) => (
                        <option key={f.level} value={f.level}>
                          #{f.level} {frameName(f)}
                        </option>
                      ))}
                    </MiniSelect>
                  ) : (
                    <span className="truncate">Frame: {frameLocals?.frame ? frameName(frameLocals.frame) : frameLocals?.functionName ?? '—'}</span>
                  )}
                  {!!frameLocals?.frame?.level && <span className="shrink-0">{tr('只读')}</span>}
                </div>
              )}
            </div>
            {onEvaluateExpression && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!exprInput.trim()) return;
                  const seq = ++evalSeq.current;
                  void onEvaluateExpression(exprInput).then((result) => {
                    if (evalSeq.current === seq) setExprResult(result);
                  });
                }}
                className="flex items-center gap-1"
              >
                <Input
                  size="xs"
                  type="text"
                  value={exprInput}
                  onChange={(e) => {
                    evalSeq.current++;
                    setExprResult(null);
                    setExprInput(e.target.value);
                  }}
                  placeholder={tr('C 表达式求值: g_pid_ctx.kp * 2 或 *(float*)0x20000000')}
                  className="flex-1 min-w-0"
                />
                <TextButton
                  type="submit"
                  className="h-6 px-1.5 text-[10px] font-mono bg-oz-elevated text-oz-accent-text border border-oz-border rounded cursor-pointer shrink-0"
                >
                  {tr('求值')}
                </TextButton>
              </form>
            )}
            {exprResult && (
              <div className="px-1.5 py-0.5 bg-oz-canvas border border-oz-divider rounded flex items-center justify-between gap-2 text-[10px] font-mono">
                <span
                  className={`truncate ${exprResult.ok ? 'text-oz-success-text' : 'text-oz-danger-text'}`}
                >
                  {exprResult.ok ? `= ${exprResult.formatted}` : `ERR: ${exprResult.error}`}
                </span>
                {exprResult.ok && exprResult.address !== undefined && onAddEvaluatedWatch && (
                  <TextButton
                    type="button"
                    onClick={() => {
                      onAddEvaluatedWatch(
                        exprInput.trim(),
                        exprResult.address!,
                        sizedType(exprResult.watchType, exprResult.byteSize) ?? exprResult.watchType
                      );
                      setExprInput('');
                      setExprResult(null);
                    }}
                    className="text-oz-accent-text hover:underline shrink-0 cursor-pointer"
                  >
                    +Watch
                  </TextButton>
                )}
              </div>
            )}
          </div>

          <div className="flex-1 overflow-auto scroll-safe-end whitespace-nowrap">
            {watchSubMode === 'locals' ? (
              <table className={`w-full ${isCompact ? 'text-[11px]' : 'text-xs'} font-mono`}>
                <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0">
                  <tr>
                    <th className="py-1 px-2 text-left font-medium">{tr('变量 / 形参')}</th>
                    <th className="py-1 px-2 text-left font-medium">{tr('位置')}</th>
                    <th className="py-1 px-2 text-right font-medium">{tr('当前值')}</th>
                    <th className="py-1 px-1.5 w-8" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-oz-divider">
                  {count === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-4 text-center text-[11px] text-oz-faint">
                        {tr('当前栈帧无 DWARF 局部变量信息')}
                      </td>
                    </tr>
                  ) : (
                    (frameLocals?.locals ?? []).map((lv) => {
                      const localKey = `${lv.name}-${lv.locationLabel}`;
                      const editable = !lv.readOnly && isHalted && !!onEditLocal;
                      const isEditingLocal = editable && editingLocalKey === localKey;
                      const prior = priorFrame?.locals?.find(
                        (v) =>
                          v.name === lv.name &&
                          v.typeName === lv.typeName &&
                          v.locationLabel === lv.locationLabel
                      );
                      const prev = prior
                        ? formatTypedScalar(
                            prior.raw,
                            prior.typeName,
                            prior.byteSize,
                            prior.scalarKind,
                            prior.bitsHigh
                          )
                        : previous?.locals.find(
                            (v) =>
                              v.name === lv.name &&
                              v.typeName === lv.typeName &&
                              v.locationLabel === lv.locationLabel
                          );
                      const changed = prev && prev.hexText !== lv.hexText;
                      return (
                        <tr key={localKey} data-local={lv.name} className="hover:bg-oz-surface">
                          <td className="py-1 px-2">
                            <div className="flex flex-wrap items-center gap-1 max-w-48 whitespace-normal [overflow-wrap:anywhere]">
                              <span
                                className={`text-[9px] px-1 rounded-xs border ${
                                  lv.isParameter
                                    ? 'text-oz-accent-text bg-oz-accent-soft border-oz-accent-border'
                                    : 'text-oz-muted bg-oz-canvas border-oz-border'
                                }`}
                              >
                                {lv.isParameter ? 'arg' : 'loc'}
                              </span>
                              <span className="text-oz-text font-medium">{lv.name}</span>
                              <span className="text-[10px] text-oz-faint">{lv.typeName}</span>
                            </div>
                          </td>
                          <td className="py-1 px-2 text-[10px] text-oz-muted truncate max-w-[120px]">
                            {lv.address !== undefined ? (
                              <span title={lv.locationLabel}>{addressLink(lv.address)}</span>
                            ) : (
                              lv.readOnly ? locationText(lv.locationLabel, tr) : lv.locationLabel
                            )}
                          </td>
                          <td
                            className="py-1 px-2 text-right tabular-nums text-oz-text font-semibold"
                            title={editable ? `${lv.hexText} (${tr('点击修改')})` : lv.hexText}
                          >
                            {lv.readOnly ? (
                              <span data-read-only title={tr('只读')}>
                                {displayValue(lv.rawValue, lv.watchType, format, lv.valueText)}
                              </span>
                            ) : isEditingLocal ? (
                              <InlineEdit
                                type="text"
                                autoFocus
                                value={localDraft}
                                aria-label={tr('编辑局部变量') + ' ' + lv.name}
                                aria-invalid={!localBytes(lv, localDraft)}
                                onChange={(e) => setLocalDraft(e.target.value)}
                                onBlur={() => setEditingLocalKey(null)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    setEditingLocalKey(null);
                                  } else if (e.key === 'Enter') {
                                    const txt = localDraft.trim();
                                    if (!localBytes(lv, txt) || !isHalted || !onEditLocal || e.repeat) return;
                                    onEditLocal(lv, txt);
                                    setEditingLocalKey(null);
                                  }
                                }}
                              />
                            ) : (
                              <TextButton
                                type="button"
                                disabled={!isHalted || !onEditLocal}
                                onClick={() => {
                                  if (!isHalted || !onEditLocal) return;
                                  setEditingLocalKey(localKey);
                                  setLocalDraft(lv.valueText);
                                }}
                                className={`tabular-nums ${
                                  isHalted && onEditLocal
                                    ? 'hover:text-oz-accent-text hover:underline cursor-pointer'
                                    : 'cursor-default'
                                }`}
                              >
                                <span
                                  data-changed={!!changed}
                                  className={changed ? 'text-oz-warning-text bg-oz-warning-soft' : ''}
                                  title={changed ? tr('上次') + ' ' + prev.valueText : lv.hexText}
                                >
                                  {displayValue(lv.rawValue, lv.watchType, format, lv.valueText)}
                                </span>
                              </TextButton>
                            )}
                          </td>
                          <td className="py-1 px-1 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {(!lv.readOnly || lv.watchType === 'hex32') && (lv.byteSize ?? 4) === 4 &&
                                !lv.watchType.startsWith('f') &&
                                pointer(lv.rawValue)}
                              {!lv.readOnly && lv.address !== undefined &&
                                pinWatch(
                                  lv.name,
                                  lv.address,
                                  sizedType(lv.watchType, lv.byteSize),
                                  lv.rawValue
                                )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                  {objects.map(({variable, address}) => (
                    <LocalObjectRow key={[cycle, frameLocals?.frame?.level, address, variable.name].join(':')}
                      variable={variable} address={address} chip={chip} format={format}
                      read={inspectRam} jump={onJumpToMemory} />
                  ))}
                  {unavailable.map(v => (
                    <tr key={v.name} data-unavailable-local={v.name} className="text-oz-muted">
                      <td className="px-2 py-1">{v.name} <span className="text-oz-faint">{v.typeName}</span></td>
                      <td colSpan={3} className="px-2 py-1 whitespace-normal text-right">
                        {tr(unavailableMessage[v.reason])}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <WatchTable
                architecture={architecture}
                activeTheme={activeTheme}
                density={density}
                cycle={cycle}
                watchVariables={watchVariables}
                isHalted={isHalted}
                inspectRam={inspectRam}
                stopped={stopped}
                onJumpToMemory={onJumpToMemory}
                onToggleHaltOnly={onToggleHaltOnly}
                onOpenWaveform={onOpenWaveform}
                onDockWaveform={onDockWaveform}
                onToggleWatchPlot={onToggleWatchPlot}
                onChangeWatchType={onChangeWatchType}
                onEditWatchValue={onEditWatchValue}
                liveEdits={liveEdits}
                onBeginLiveEdit={onBeginLiveEdit}
                onRemoveWatch={onRemoveWatch}
                onEditWatchField={onEditWatchField}
                format={format}
                pointer={pointer}
                addressLink={addressLink}
                pinWatch={pinWatch}
                expandedWatchIds={expandedWatchIds}
                toggleWatchExpand={toggleWatchExpand}
              />
            )}
          </div>
        </div>

        {/* Right: Real-time Oscilloscope Canvas */}
        <div className="min-w-0 flex flex-col min-h-0 overflow-auto">
          <OscilloscopeCanvas
            samples={samples}
            ringBuffer={ringBuffer}
            watchVariables={stopped?.size ? watchVariables.filter((w) => !stopped.has(w.id)) : watchVariables}
            activeTheme={activeTheme}
            splitChannels={scopeTrackMode === 'split'}
            showYAxisLabels
            showSplitToggle
            onToggleSplitChannels={toggleScopeTrackMode}
            colorIndices={colorIndices}
            onClearSamples={onClearSamples}
          />
        </div>
      </div>
    </section>
  );
};
