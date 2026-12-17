// SPDX-License-Identifier: BSD-3-Clause
import React, { useEffect, useMemo, useState } from 'react';
import {
  ExternalLink,
  Layers,
  PanelBottomOpen,
  RotateCcw,
  Rows2,
  SlidersHorizontal,
  SplitSquareVertical,
  Zap,
} from 'lucide-react';
import { useWorkspaceText } from '../i18n';
import { useUiStore } from '../stores';
import {
  SignalWaveTriggerConfig,
  SignalWaveTriggerEdge,
  SignalWaveTriggerMode,
  ParsedElfImage,
  WatchVariable,
  WaveformSample,
} from '../types/debugger';
import { getThemeChannelColor, ThemeDefinition } from '../theme/themes';
import { WaveformRingBuffer } from '../engine/waveformRingBuffer';
import { CursorMeasurement, OscilloscopeCanvas } from './OscilloscopeCanvas';

interface LiveGraphViewProps {
  elf: ParsedElfImage;
  activeTheme: ThemeDefinition;
  watchVariables: WatchVariable[];
  samples: WaveformSample[];
  ringBuffer?: WaveformRingBuffer;
  singleChannel?: boolean;
  colorIndices?: Record<string, number>;
  onDockChannelScope?: (watch: WatchVariable) => void;
  onPopoutChannelScope?: (watch: WatchVariable) => void;
  onSplitDockPanels?: () => void;
  onToggleWatchPlot: (id: string) => void;
  onClearSamples: () => void;
  onSendStimulusCommand: (cmd: string) => void;
}

export const LiveGraphView: React.FC<LiveGraphViewProps> = ({
  elf,
  activeTheme,
  watchVariables,
  samples,
  ringBuffer,
  singleChannel = false,
  colorIndices,
  onDockChannelScope,
  onPopoutChannelScope,
  onSplitDockPanels,
  onToggleWatchPlot,
  onClearSamples,
  onSendStimulusCommand,
}) => {
  const tr = useWorkspaceText();
  const scopeTrackMode = useUiStore((s) => s.scopeTrackMode);
  const toggleScopeTrackMode = useUiStore((s) => s.toggleScopeTrackMode);
  const splitMode = !singleChannel && scopeTrackMode === 'split';
  const plottedCount = watchVariables.filter((w) => w.plotEnabled).length;
  const defaultTrigChannel = watchVariables[0]?.id ?? '';
  const defaultTrigLevel = Number.isFinite(watchVariables[0]?.value) ? Math.round(watchVariables[0]!.value * 10) / 10 : 0;

  const [trigger, setTrigger] = useState<SignalWaveTriggerConfig>({
    mode: 'off',
    channelId: defaultTrigChannel,
    edge: 'rising',
    level: defaultTrigLevel,
  });
  const [trigLevelDraft, setTrigLevelDraft] = useState(String(defaultTrigLevel));
  const [rearmNonce, setRearmNonce] = useState(0);
  const [trigStatus, setTrigStatus] = useState<'free' | 'armed' | 'triggered'>('free');
  const [sharedScale, setSharedScale] = useState(false);
  const [cursors, setCursors] = useState<CursorMeasurement>({
    sampleA: null,
    sampleB: null,
    deltaMs: null,
  });

  // Reset trigger channel cleanly when ELF firmware switches
  useEffect(() => {
    const first = watchVariables[0];
    if (!first) return;
    if (!watchVariables.some((w) => w.id === trigger.channelId)) {
      const lvl = Number(first.value.toFixed(1))||0;
      setTrigger((prev) => ({ ...prev, channelId: first.id, level: lvl }));
      setTrigLevelDraft(String(lvl));
    }
  }, [elf.id, watchVariables, trigger.channelId]);

  const channelStats = useMemo(() => {
    const stats: Record<string, { min: number; max: number; avg: number }> = {};
    for (const w of watchVariables) {
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      let count = 0;
      for (const s of samples) {
        const v = s.values[w.id];
        if (typeof v === 'number' && Number.isFinite(v)) {
          if (v < min) min = v;
          if (v > max) max = v;
          sum += v;
          count++;
        }
      }
      stats[w.id] = {
        min: count > 0 ? min : w.value,
        max: count > 0 ? max : w.value,
        avg: count > 0 ? sum / count : w.value,
      };
    }
    return stats;
  }, [watchVariables, samples]);

  const commitTriggerLevel = () => {
    const parsed = parseFloat(trigLevelDraft);
    if (Number.isFinite(parsed)) {
      setTrigger((prev) => ({ ...prev, level: parsed }));
    } else {
      setTrigLevelDraft(String(trigger.level));
    }
  };

  const snapTriggerToCurrent = () => {
    const ch = watchVariables.find((w) => w.id === trigger.channelId);
    if (!ch) return;
    const lvl = Number(ch.value.toFixed(2))||0;
    setTrigger((prev) => ({ ...prev, level: lvl }));
    setTrigLevelDraft(String(lvl));
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-oz-canvas">
      {/* SignalWave Hardware Trigger & Stimulus Bar */}
      <div className="px-4 py-2 bg-oz-panel border-b border-oz-border flex flex-wrap items-center justify-between gap-3 shrink-0">
        {/* Left: SignalWave Trigger Controls */}
        <div className="flex items-center gap-2 flex-wrap text-xs font-mono">
          <span className="inline-flex items-center gap-1 font-sans font-semibold text-oz-text whitespace-nowrap">
            <Zap className="w-3.5 h-3.5 text-oz-warning-text" />
            Live Scope Trigger
          </span>

          <div className="flex items-center gap-0.5 bg-oz-canvas p-0.5 rounded border border-oz-border">
            {(['off', 'auto', 'normal', 'single'] as SignalWaveTriggerMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setTrigger((prev) => ({ ...prev, mode: m }))}
                className={`px-1.5 py-0.5 text-[10px] uppercase rounded cursor-pointer whitespace-nowrap ${
                  trigger.mode === m
                    ? 'bg-oz-elevated text-oz-accent-text font-semibold'
                    : 'text-oz-faint hover:text-oz-secondary'
                }`}
              >
                {m}
              </button>
            ))}
          </div>

          <select
            aria-label={tr('触发通道')}
            disabled={trigger.mode === 'off'}
            value={trigger.channelId}
            onChange={(e) => {
              const ch = watchVariables.find((w) => w.id === e.target.value);
              const lvl = ch ? Number(ch.value.toFixed(2))||0 : 0;
              setTrigger((prev) => ({ ...prev, channelId: e.target.value, level: lvl }));
              setTrigLevelDraft(String(lvl));
            }}
            className="h-6 px-1.5 text-[11px] bg-oz-canvas text-oz-text border border-oz-border rounded disabled:opacity-40 cursor-pointer"
          >
            {watchVariables.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-0.5 bg-oz-canvas p-0.5 rounded border border-oz-border">
            {(['rising', 'falling'] as SignalWaveTriggerEdge[]).map((edge) => (
              <button
                key={edge}
                type="button"
                disabled={trigger.mode === 'off'}
                onClick={() => setTrigger((prev) => ({ ...prev, edge }))}
                className={`px-1.5 py-0.5 text-[10px] rounded cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                  trigger.edge === edge
                    ? 'bg-oz-elevated text-oz-warning-text font-semibold'
                    : 'text-oz-faint hover:text-oz-secondary'
                }`}
              >
                {edge === 'rising' ? '↗ Rising' : '↘ Falling'}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            <span className="text-[11px] text-oz-muted">Lvl</span>
            <input
              type="text"
              disabled={trigger.mode === 'off'}
              value={trigLevelDraft}
              onChange={(e) => setTrigLevelDraft(e.target.value)}
              onBlur={commitTriggerLevel}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitTriggerLevel();
              }}
              className="w-16 h-6 px-1.5 text-right text-[11px] bg-oz-canvas text-oz-text border border-oz-border rounded disabled:opacity-40"
            />
            <button
              type="button"
              disabled={trigger.mode === 'off'}
              onClick={snapTriggerToCurrent}
              title={tr('将触发电平对齐至当前通道值')}
              className="h-6 px-1.5 text-[10px] text-oz-muted hover:text-oz-text bg-oz-surface border border-oz-border rounded cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              {tr('当前值')}
            </button>
          </div>

          {trigger.mode === 'single' && (
            <button
              type="button"
              onClick={() => setRearmNonce((n) => n + 1)}
              className="h-6 px-2 inline-flex items-center gap-1 text-[10px] text-oz-accent-text bg-oz-accent-soft border border-oz-accent-border rounded cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              Re-arm
            </button>
          )}

          <span
            className={`text-[11px] font-semibold whitespace-nowrap ${
              trigStatus === 'triggered'
                ? 'text-oz-success-text'
                : trigStatus === 'armed'
                ? 'text-oz-warning-text'
                : 'text-oz-faint'
            }`}
          >
            {trigStatus === 'triggered'
              ? 'Triggered'
              : trigStatus === 'armed'
              ? 'Armed'
              : 'Free-Run'}
          </span>

          <div className="w-px h-4 bg-oz-border mx-0.5" />

          {!singleChannel && (
            <button
              type="button"
              data-testid="scope-track-mode"
              onClick={toggleScopeTrackMode}
              title={tr('切换垂直分轨 / 叠加波形')}
              className={`h-6 px-2 inline-flex items-center gap-1 text-[10px] border rounded cursor-pointer whitespace-nowrap ${
                splitMode
                  ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                  : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
              }`}
            >
              {splitMode ? <Rows2 className="w-3 h-3" /> : <Layers className="w-3 h-3" />}
              Tracks: {splitMode ? tr('垂直分轨') : tr('叠加显示')}
            </button>
          )}

          <button
            type="button"
            disabled={splitMode}
            onClick={() => setSharedScale((s) => !s)}
            className={`h-6 px-2 text-[10px] border rounded whitespace-nowrap ${
              splitMode
                ? 'opacity-40 bg-oz-canvas text-oz-faint border-oz-border cursor-not-allowed'
                : sharedScale
                ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border cursor-pointer'
                : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text cursor-pointer'
            }`}
          >
            Y-Axis: {sharedScale ? 'Shared' : 'Auto'}
          </button>

          {!singleChannel && plottedCount > 1 && onSplitDockPanels && (
            <button
              type="button"
              data-testid="scope-dock-split"
              onClick={onSplitDockPanels}
              title={tr('将当前通道拆分为垂直 Dockview 面板')}
              className="h-6 px-2 inline-flex items-center gap-1 text-[10px] bg-oz-canvas text-oz-muted hover:text-oz-accent-text border border-oz-border hover:border-oz-accent-border rounded cursor-pointer whitespace-nowrap"
            >
              <SplitSquareVertical className="w-3 h-3" />
              {tr('拆分分窗')}
            </button>
          )}
        </div>

        {/* Right: Quick Step Stimulus Buttons */}
        {elf.isBuiltIn && (
          <div className="flex items-center gap-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1 text-oz-muted whitespace-nowrap">
              <SlidersHorizontal className="w-3 h-3" />
              {tr('阶跃激励')}
            </span>
            {elf.builtInProfile === 'cortex-m4-pid' ? (
              <>
                <button
                  type="button"
                  onClick={() => onSendStimulusCommand('set setpoint 2400')}
                  className="h-6 px-2 font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  SP → 2400
                </button>
                <button
                  type="button"
                  onClick={() => onSendStimulusCommand('set setpoint 1200')}
                  className="h-6 px-2 font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  SP → 1200
                </button>
                <button
                  type="button"
                  onClick={() => onSendStimulusCommand('set kp 2.2')}
                  className="h-6 px-2 font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  Kp = 2.2
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onSendStimulusCommand('set target 30')}
                  className="h-6 px-2 font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  Pitch → 30°
                </button>
                <button
                  type="button"
                  onClick={() => onSendStimulusCommand('set target -15')}
                  className="h-6 px-2 font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  Pitch → -15°
                </button>
                <button
                  type="button"
                  onClick={() => onSendStimulusCommand('reset_ctrl')}
                  className="h-6 px-2 font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  {tr('恢复默认')}
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* Main Expanded SignalWave Oscilloscope */}
      <div className="flex-1 flex flex-col min-h-0">
        <OscilloscopeCanvas
          samples={samples}
          ringBuffer={ringBuffer}
          watchVariables={watchVariables}
          activeTheme={activeTheme}
          expanded
          trigger={trigger}
          rearmNonce={rearmNonce}
          sharedScale={!splitMode && sharedScale}
          splitChannels={splitMode}
          showYAxisLabels={singleChannel || sharedScale || splitMode}
          colorIndices={colorIndices}
          onTriggerStatusChange={setTrigStatus}
          onCursorsChange={setCursors}
          onClearSamples={onClearSamples}
        />
      </div>

      {/* Bottom Channel Statistics + Dual-Cursor Δy Measurement Table */}
      {singleChannel && watchVariables[0] ? (
        (() => {
          const w = watchVariables[0]!;
          const st = channelStats[w.id]!;
          const channelColor = getThemeChannelColor(activeTheme, colorIndices?.[w.id] ?? 0);
          const curVal = samples.at(-1)?.values[w.id] ?? w.value;
          const yA = cursors.sampleA?.values[w.id];
          const yB = cursors.sampleB?.values[w.id];
          const dy = typeof yA === 'number' && typeof yB === 'number' ? yB - yA : null;
          return (
            <div className="bg-oz-panel border-t border-oz-border px-3 py-1.5 shrink-0 flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono tabular-nums">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-2.5 h-0.5 inline-block shrink-0" style={{ backgroundColor: channelColor }} />
                <span className="text-oz-text font-semibold">{w.name}</span>
                <span className="text-oz-faint">0x{(w.address >>> 0).toString(16).padStart(8, '0')}</span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-oz-accent-text font-semibold">
                  {Number.isFinite(curVal) ? curVal.toFixed(3) : '—'} {w.unit ?? ''}
                </span>
                <span className="text-oz-secondary">Min {st.min.toFixed(2)}</span>
                <span className="text-oz-secondary">Max {st.max.toFixed(2)}</span>
                <span className="text-oz-muted">Avg {st.avg.toFixed(2)}</span>
                {typeof yA === 'number' && <span className="text-oz-secondary">A {yA.toFixed(3)}</span>}
                {typeof yB === 'number' && <span className="text-oz-secondary">B {yB.toFixed(3)}</span>}
                {dy !== null && (
                  <span className="text-oz-text font-medium">
                    Δy {dy >= 0 ? '+' : ''}
                    {dy.toFixed(3)}
                  </span>
                )}
              </div>
            </div>
          );
        })()
      ) : (
        <div className="bg-oz-panel border-t border-oz-border px-4 py-2 shrink-0 overflow-x-auto">
          <table className="w-full text-[11px] font-mono tabular-nums">
            <thead className="text-[10px] text-oz-faint border-b border-oz-border">
              <tr>
                <th className="py-1 text-left font-medium w-8">{tr('图')}</th>
                <th className="py-1 text-left font-medium">{tr('变量符号')}</th>
                <th className="py-1 text-left font-medium">{tr('SRAM 地址')}</th>
                <th className="py-1 text-right font-medium">{tr('当前值')}</th>
                <th className="py-1 text-right font-medium">Min</th>
                <th className="py-1 text-right font-medium">Max</th>
                <th className="py-1 text-right font-medium">Avg</th>
                <th className="py-1 text-right font-medium text-oz-accent-text">Cursor A</th>
                <th className="py-1 text-right font-medium text-oz-warning-text">Cursor B</th>
                <th className="py-1 text-right font-medium">Δy (B−A)</th>
                {(onDockChannelScope || onPopoutChannelScope) && (
                  <th className="py-1 text-right font-medium w-14">Dock</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-oz-divider">
              {watchVariables.map((w, idx) => {
                const st = channelStats[w.id]!;
                const channelColor = getThemeChannelColor(activeTheme, colorIndices?.[w.id] ?? idx);
                const yA = cursors.sampleA?.values[w.id];
                const yB = cursors.sampleB?.values[w.id];
                const dy =
                  typeof yA === 'number' && typeof yB === 'number' ? yB - yA : null;
                return (
                  <tr key={w.id} className="hover:bg-oz-surface">
                    <td className="py-1">
                      <input
                        type="checkbox"
                        checked={w.plotEnabled}
                        onChange={() => onToggleWatchPlot(w.id)}
                        style={{ accentColor: channelColor }}
                        className="cursor-pointer"
                      />
                    </td>
                    <td className="py-1">
                      <span className="inline-flex items-center gap-1.5 text-oz-text">
                        <span
                          className="w-2.5 h-0.5 inline-block"
                          style={{ backgroundColor: channelColor }}
                        />
                        {w.name}
                      </span>
                    </td>
                    <td className="py-1 text-oz-faint">
                      0x{(w.address >>> 0).toString(16).padStart(8, '0')}
                    </td>
                    <td className="py-1 text-right text-oz-accent-text font-semibold">
                      {Number.isFinite(samples.at(-1)?.values[w.id]??w.value)?(samples.at(-1)?.values[w.id]??w.value).toFixed(3):'—'} {w.unit ?? ''}
                    </td>
                    <td className="py-1 text-right text-oz-secondary">{st.min.toFixed(2)}</td>
                    <td className="py-1 text-right text-oz-secondary">{st.max.toFixed(2)}</td>
                    <td className="py-1 text-right text-oz-muted">{st.avg.toFixed(2)}</td>
                    <td className="py-1 text-right text-oz-secondary">
                      {typeof yA === 'number' ? yA.toFixed(3) : '—'}
                    </td>
                    <td className="py-1 text-right text-oz-secondary">
                      {typeof yB === 'number' ? yB.toFixed(3) : '—'}
                    </td>
                    <td className="py-1 text-right text-oz-text font-medium">
                      {dy !== null ? `${dy >= 0 ? '+' : ''}${dy.toFixed(3)}` : '—'}
                    </td>
                    {(onDockChannelScope || onPopoutChannelScope) && (
                      <td className="py-1 text-right">
                        <div className="inline-flex items-center justify-end gap-1">
                          {onDockChannelScope && (
                            <button
                              type="button"
                              data-dock-channel={w.name}
                              title={tr('在 Dockview 中打开此信号的独立面板')}
                              onClick={() => onDockChannelScope(w)}
                              className="p-0.5 text-oz-muted hover:text-oz-accent-text rounded cursor-pointer"
                            >
                              <PanelBottomOpen className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {onPopoutChannelScope && (
                            <button
                              type="button"
                              data-popout-channel={w.name}
                              title={tr('弹出此信号至独立系统窗口')}
                              onClick={() => onPopoutChannelScope(w)}
                              className="p-0.5 text-oz-muted hover:text-oz-accent-text rounded cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
