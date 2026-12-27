// SPDX-License-Identifier: BSD-3-Clause
import { exportScopeRecording } from '../controllers/scopeSampling';
import { asyncCallback } from '../engine/asyncCallback';
import { observeDisplaySize } from '../ui/observeDisplaySize';
import { isPopoutWindow, subscribeScopeHistory } from '../services/windowSync';
import { useWorkspaceText } from '../i18n';
import { StableLabel } from '../ui';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Download, Trash2, Layers, Rows2 } from 'lucide-react';
import {
  SignalWaveTriggerConfig,
  WatchVariable,
  WaveformSample,
} from '../types/debugger';
import { armSingleShot, displayRange, resolveSweep, scopeRange, type ScopeRange } from '../engine/scopeDisplay';
import { ScopeChannelLabel, ScopeReadout } from './ScopeChannelLabel';
import { ScopePersistence, type ScopeTraces } from './scopePersistence';
import { ScopeHistory, type HistoryWindow, type TraceCache } from '../engine/scopeHistory';
import { WaveformRingBuffer } from '../engine/waveformRingBuffer';
import { getThemeChannelColor, ThemeDefinition } from '../theme/themes';

export interface CursorMeasurement {
  sampleA: WaveformSample | null;
  sampleB: WaveformSample | null;
  deltaMs: number | null;
}

interface OscilloscopeCanvasProps {
  samples: WaveformSample[];
  ringBuffer?: WaveformRingBuffer;
  watchVariables: WatchVariable[];
  activeTheme: ThemeDefinition;
  expanded?: boolean;
  trigger?: SignalWaveTriggerConfig;
  rearmNonce?: number;
  onRollingMode?: () => void;
  onWindowStats?: (stats: WindowStats) => void;
  sharedScale?: boolean;
  splitChannels?: boolean;
  showYAxisLabels?: boolean;
  colorIndices?: Record<string, number>;
  showSplitToggle?: boolean;
  onToggleSplitChannels?: () => void;
  onTriggerStatusChange?: (status: 'free' | 'armed' | 'triggered') => void;
  onCursorsChange?: (m: CursorMeasurement) => void;
  onClearSamples: () => void;
}

type WindowSizeOption = 150 | 400 | 1000 | 4000 | 16000;

const WINDOW_PRESETS: Array<{ size: WindowSizeOption; label: string }> = [
  { size: 150, label: '150pt' },
  { size: 400, label: '400pt' },
  { size: 1000, label: '1k' },
  { size: 4000, label: '4k' },
  { size: 16000, label: '16k' },
];

interface ResolvedWindow extends ReturnType<typeof resolveSweep> {
  firstSequence?: number;
  frozenSlice: WaveformSample[] | null;
  history?: HistoryWindow;
}

export type WindowStats = Record<string, { min: number; max: number; avg: number; last: number }>;

// Read the exact sweep drawn on this frame, including trigger alignment and freeze.
// Raw windows stay column-oriented. The ten-second history caches per-page totals.
function measureWindow(win: ResolvedWindow, ring: WaveformRingBuffer | undefined, ids: string[]): WindowStats {
  const stats: WindowStats = {};
  if (!win.length) return stats;
  const historyTail = win.history?.at(win.length - 1);
  for (const id of ids) {
    if (win.history) {
      const summary = win.history.stats(id);
      if (summary) stats[id] = { ...summary, last: historyTail?.values[id] ?? NaN };
      continue;
    }
    let min = Infinity, max = -Infinity, sum = 0, n = 0, last = NaN;
    for (let i = 0; i < win.length; i++) {
      last = win.frozenSlice ? win.frozenSlice[i]!.values[id] ?? NaN
        : ring!.getValueAt(win.startLogical + i, id);
      if (!Number.isFinite(last)) continue;
      min = Math.min(min, last);
      max = Math.max(max, last);
      sum += last;
      n++;
    }
    if (n) stats[id] = { min, max, avg: sum / n, last };
  }
  return stats;
}

interface LaneRect {
  top: number;
  height: number;
}

interface CanvasLayoutMetrics {
  isSplit: boolean;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  plotW: number;
  outerTop: number;
  outerBottom: number;
  lanes: LaneRect[];
}

function formatAxisTick(val: number, step?: number): string {
  if (Number.isInteger(val)) return String(val);
  // A small window around a large DC offset needs more significant digits.
  const digits = step ? Math.ceil(Math.log10(Math.abs(val) / step)) + 2 : 6;
  return String(Number(val.toPrecision(Math.min(17, Math.max(6, digits)))));
}

export function computeCanvasLayout(
  width: number,
  height: number,
  plottedCount: number,
  expanded: boolean,
  sharedScale: boolean,
  splitChannels: boolean,
  showYAxisLabels: boolean
): CanvasLayoutMetrics {
  const isSplit = splitChannels && plottedCount > 1;
  const padRight = 10;
  const padTop = expanded ? 24 : 16;
  const padBottom = expanded ? 24 : 18;
  const showAxis = isSplit || sharedScale || showYAxisLabels;
  const padLeft = showAxis ? (expanded ? (isSplit ? 56 : 52) : 44) : 10;
  const plotW = Math.max(10, width - padLeft - padRight);
  const availTotal = Math.max(10, height - padTop - padBottom);

  if (!isSplit) {
    return {
      isSplit: false,
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotW,
      outerTop: padTop,
      outerBottom: padTop + availTotal,
      lanes: [{ top: padTop, height: availTotal }],
    };
  }

  const laneGap = expanded ? 10 : 6;
  const totalPlotH = Math.max(plottedCount * 20, availTotal - laneGap * (plottedCount - 1));
  const laneH = totalPlotH / plottedCount;
  const lanes: LaneRect[] = [];
  for (let i = 0; i < plottedCount; i++) {
    lanes.push({ top: padTop + i * (laneH + laneGap), height: laneH });
  }
  const last = lanes[lanes.length - 1]!;
  return {
    isSplit: true,
    padLeft,
    padRight,
    padTop,
    padBottom,
    plotW,
    outerTop: padTop,
    outerBottom: last.top + last.height,
    lanes,
  };
}

function drawYAxisTicks(
  ctx: CanvasRenderingContext2D,
  range: { min: number; max: number },
  rect: LaneRect,
  padLeft: number,
  hLines: number,
  color: string,
  unit?: string
) {
  ctx.fillStyle = color;
  ctx.font = '10px "JetBrains Mono", monospace';
  ctx.textAlign = 'right';
  if (unit) ctx.fillText(unit, padLeft - 5, rect.top - 4, padLeft - 8);
  for (let i = 0; i <= hLines; i++) {
    const val = i === hLines ? range.min : range.max - (range.max - range.min) * (i / hLines);
    const y = rect.top + (rect.height * i) / hLines;
    const clampedY = Math.min(rect.top + rect.height - 2, Math.max(rect.top + 8, y + 3));
    ctx.fillText(formatAxisTick(val, (range.max - range.min) / hLines), padLeft - 5, clampedY, padLeft - 8);
  }
}

function sampleX(win: ResolvedWindow, index: number, plotW: number) {
  if (win.history && index >= 0) {
    const { startMs, endMs } = win.history;
    return plotW * (win.history.timeAt(index) - startMs) / (endMs - startMs || 1);
  }
  return Math.min(plotW, ((index + win.sampleOffset) / (win.displayLength - 1)) * plotW);
}

function drawChannelTrace(
  ctx: CanvasRenderingContext2D,
  win: ResolvedWindow,
  rb: WaveformRingBuffer | undefined,
  channelId: string,
  traceColor: string,
  lineWidth: number,
  range: { min: number; max: number },
  rect: LaneRect,
  padLeft: number,
  plotW: number,
  useDecimation: boolean,
  numCols: number,
  startSlot: number,
  cap: number,
  traces: ScopeTraces | undefined,
  historyCache: TraceCache
) {
  const span = range.max - range.min;
  if (!(span > 0)) return;
  const xForIndex = (idx: number) => padLeft + sampleX(win, idx, plotW);

  ctx.save();
  ctx.beginPath();
  ctx.rect(padLeft, rect.top - 1, plotW, rect.height + 2);
  ctx.clip();

  ctx.strokeStyle = traceColor;
  ctx.lineWidth = lineWidth;
  const cached = traces?.get(channelId);
  if (cached) {
    ctx.stroke(cached.path);
    ctx.restore();
    return;
  }
  const trace = traces ? new Path2D() : undefined;
  const path = trace ?? ctx;
  if (!trace) ctx.beginPath();

  if (win.history) {
    const { startMs, endMs, gapMs } = win.history;
    const scale = plotW / (endMs - startMs || 1);
    let lastTime = -Infinity;
    for (const page of win.history.trace(channelId, numCols, historyCache)) {
      if (!page.length) lastTime = -Infinity;
      for (const point of page) {
        const x = padLeft + (point.time - startMs) * scale;
        const y = rect.top + rect.height - ((point.value - range.min) / span) * rect.height;
        if (point.breakBefore || (point === page[0] && point.time - lastTime > gapMs)) path.moveTo(x, y);
        else path.lineTo(x, y);
        lastTime = point.time;
      }
    }
  } else if (!useDecimation) {
    let started = false;
    if (win.frozenSlice) {
      for (let i = 0; i < win.length; i++) {
        const v = win.frozenSlice[i]!.values[channelId];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const x = xForIndex(i);
        const y = rect.top + rect.height - ((v - range.min) / span) * rect.height;
        if (!started) {
          path.moveTo(x, y);
          started = true;
        } else {
          path.lineTo(x, y);
        }
      }
    } else if (rb) {
      const chArr = rb.getChannelArray(channelId);
      if (chArr) {
        const base = startSlot + win.startLogical;
        for (let i = 0; i < win.length; i++) {
          const v = chArr[(base + i) % cap]!;
          if (!Number.isFinite(v)) continue;
          const x = xForIndex(i);
          const y = rect.top + rect.height - ((v - range.min) / span) * rect.height;
          if (!started) {
            path.moveTo(x, y);
            started = true;
          } else {
            path.lineTo(x, y);
          }
        }
      }
    }
  } else {
    const samplesPerCol = win.length / numCols;
    const chArr = rb ? rb.getChannelArray(channelId) : undefined;
    const base = startSlot + win.startLogical;
    let prevEndY: number | null = null;

    for (let col = 0; col < numCols; col++) {
      const i0 = Math.floor(col * samplesPerCol);
      const i1 = Math.min(win.length, Math.max(i0 + 1, Math.floor((col + 1) * samplesPerCol)));
      let cMin = Infinity;
      let cMax = -Infinity;
      let firstVal = Number.NaN;
      let lastVal = Number.NaN;

      if (win.frozenSlice) {
        for (let i = i0; i < i1; i++) {
          const v = win.frozenSlice[i]!.values[channelId];
          if (typeof v === 'number' && Number.isFinite(v)) {
            if (!Number.isFinite(firstVal)) firstVal = v;
            lastVal = v;
            if (v < cMin) cMin = v;
            if (v > cMax) cMax = v;
          }
        }
      } else if (chArr) {
        for (let i = i0; i < i1; i++) {
          const v = chArr[(base + i) % cap]!;
          if (Number.isFinite(v)) {
            if (!Number.isFinite(firstVal)) firstVal = v;
            lastVal = v;
            if (v < cMin) cMin = v;
            if (v > cMax) cMax = v;
          }
        }
      }

      if (!Number.isFinite(cMin)) continue;
      const x = padLeft + sampleX(win, (col + 0.5) * (win.length - 1) / numCols, plotW);
      const yMin = rect.top + rect.height - ((cMax - range.min) / span) * rect.height;
      const yMax = rect.top + rect.height - ((cMin - range.min) / span) * rect.height;
      const yFirst = rect.top + rect.height - ((firstVal - range.min) / span) * rect.height;
      const yLast = rect.top + rect.height - ((lastVal - range.min) / span) * rect.height;

      if (prevEndY === null) {
        path.moveTo(x, yFirst);
      } else {
        path.lineTo(x, yFirst);
      }
      path.lineTo(x, yMin);
      path.lineTo(x, yMax);
      path.lineTo(x, yLast);
      prevEndY = yLast;
    }
  }

  if (trace) {
    ctx.stroke(trace);
    traces?.set(channelId, { path: trace, color: traceColor, width: lineWidth,
      clip: [padLeft, rect.top - 1, plotW, rect.height + 2] });
  } else {
    ctx.stroke();
  }
  ctx.restore();
}

export const OscilloscopeCanvas: React.FC<OscilloscopeCanvasProps> = ({
  samples,
  ringBuffer,
  watchVariables,
  activeTheme,
  expanded = false,
  trigger,
  rearmNonce = 0,
  onRollingMode,
  onWindowStats,
  sharedScale = false,
  splitChannels = false,
  showYAxisLabels = false,
  colorIndices,
  showSplitToggle = false,
  onToggleSplitChannels,
  onTriggerStatusChange,
  onCursorsChange,
  onClearSamples,
}) => {
  const tr = useWorkspaceText();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);
  const [timeMode, setTimeMode] = useState(false);
  const [scopeMode, setScopeMode] = useState(false);
  const [persistenceMs, setPersistenceMs] = useState(1000);
  const [selectedSize, setWindowSize] = useState<WindowSizeOption>();
  // Secondary windows receive snapshots of the most recent 400 samples.
  // Leave headroom to find a complete sweep unless the user chose a size.
  const [snapshotOnly] = useState(isPopoutWindow);
  const windowSize = selectedSize ?? (scopeMode && snapshotOnly ? 150 : 400);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [markerA, setMarkerA] = useState<number | null>(null);
  const [markerB, setMarkerB] = useState<number | null>(null);
  const [readoutValues, setReadoutValues] = useState<Record<string, number>>({});
  const [bufferDepth, setBufferDepth] = useState<number>(0);

  const frozenWindowRef = useRef<ResolvedWindow | null>(null);
  const singleShotCapturedRef = useRef<boolean>(false);
  const singleShotBaselineWrittenRef = useRef<number>(0);
  const lastResolvedWindowRef = useRef<ResolvedWindow>({
    length: 0,
    displayLength: 0,
    sampleOffset: 0,
    sync: undefined,
    startLogical: 0,
    frozenSlice: null,
    triggerIdxInWindow: -1,
    trigState: 'free',
  });
  const lastTrigStatusRef = useRef<'free' | 'armed' | 'triggered'>('free');
  const sizeRef = useRef<{ width: number; height: number; dpr: number; version: number }>({
    width: 0,
    height: 0,
    dpr: 1,
    version: 0,
  });

  const plottedVars = useMemo(
    () =>
      watchVariables
        .map((w, idx) => ({
          ...w,
          traceColor: getThemeChannelColor(activeTheme, colorIndices?.[w.id] ?? idx),
        }))
        .filter((w) => w.plotEnabled),
    [watchVariables, activeTheme, colorIndices]
  );

  const allChannelIds = useMemo(() => watchVariables.map((w) => w.id), [watchVariables]);
  const [axisId, setAxisId] = useState<string>();
  const axisChannel = plottedVars.find(w => w.id === axisId) ?? plottedVars[0];
  const labels = useMemo(() => JSON.stringify(plottedVars.map(w => [w.alias, w.unit])), [plottedVars]);

  // Keep latest render inputs in a ref so the rAF loop stays stable
  const renderInputsRef = useRef({
    axisChannel,
    labels,
    tr,
    samples,
    ringBuffer,
    plottedVars,
    allChannelIds,
    activeTheme,
    expanded,
    sharedScale,
    splitChannels,
    showYAxisLabels,
    trigger,
    rearmNonce,
    timeMode,
    scopeMode,
    persistenceMs,
    windowSize,
    paused,
    hoverIdx,
    markerA,
    markerB,
    onWindowStats,
    onTriggerStatusChange,
    onCursorsChange,
  });

  renderInputsRef.current = {
    axisChannel,
    labels,
    tr,
    samples,
    ringBuffer,
    plottedVars,
    allChannelIds,
    activeTheme,
    expanded,
    sharedScale,
    splitChannels,
    showYAxisLabels,
    trigger,
    rearmNonce,
    timeMode,
    scopeMode,
    persistenceMs,
    windowSize,
    paused,
    hoverIdx,
    markerA,
    markerB,
    onWindowStats,
    onTriggerStatusChange,
    onCursorsChange,
  };

  useEffect(() => {
    if (snapshotOnly && (timeMode || (trigger?.mode === 'single' && !paused))) return subscribeScopeHistory();
  }, [timeMode, snapshotOnly, trigger?.mode, paused]);

  // Reset single-shot capture whenever rearmNonce or trigger config changes
  useEffect(() => {
    singleShotCapturedRef.current = false;
    singleShotBaselineWrittenRef.current = ringBuffer?.getLength()
      ? ringBuffer.getTotalWritten()
      : samples.length;
    if (trigger && trigger.mode !== 'off') setTimeMode(false);
    if (trigger?.mode === 'single') {
      setPaused(false);
    }
  }, [rearmNonce, trigger?.mode, trigger?.channelId, trigger?.edge, trigger?.level]);

  const syncCanvasSizeRef = useRef<() => void>(() => {});
  // ResizeObserver: allocate canvas backing store ONLY when container size or DPR changes
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const syncSize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      const dpr = window.devicePixelRatio || 1;
      if (w <= 0 || h <= 0) return;
      const prev = sizeRef.current;
      if (prev.width !== w || prev.height !== h || prev.dpr !== dpr) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        sizeRef.current = { width: w, height: h, dpr, version: prev.version + 1 };
      }
    };

    syncCanvasSizeRef.current = syncSize;
    const stopObserving = observeDisplaySize(container, syncSize);
    return () => {
      stopObserving();
      syncCanvasSizeRef.current = () => {};
    };
  }, []);

  // Helper to materialize a single sample at window-relative index
  const materializeWindowSample = (win: ResolvedWindow, relIdx: number): WaveformSample | null => {
    if (relIdx < 0 || relIdx >= win.length) return null;
    if (win.history) return win.history.at(relIdx);
    if (win.frozenSlice) {
      return win.frozenSlice[relIdx] ?? null;
    }
    const rb = renderInputsRef.current.ringBuffer;
    if (rb && rb.getLength() > 0) {
      return rb.materializeSampleAt(win.startLogical + relIdx, renderInputsRef.current.allChannelIds);
    }
    const arr = renderInputsRef.current.samples;
    const start = Math.max(0, arr.length - win.length);
    return arr[start + relIdx] ?? null;
  };

  const [deltaTimeMs, setDeltaTimeMs] = useState<number | null>(null);

  const freezeWindow = (win: ResolvedWindow) => {
    const { ringBuffer, allChannelIds } = renderInputsRef.current;
    const frozenSlice = win.history ? null : win.frozenSlice ??
      ringBuffer?.exportWindowSlice(win.startLogical, win.startLogical + win.length, allChannelIds) ?? [];
    frozenWindowRef.current = { ...win, frozenSlice, startLogical: 0 };
    lastResolvedWindowRef.current = frozenWindowRef.current;
    setPaused(true);
  };

  useEffect(() => {
    if (!ringBuffer || paused || timeMode || trigger?.mode !== 'single') return;
    singleShotCapturedRef.current = false;
    return armSingleShot(ringBuffer, windowSize, trigger, sweep => {
      singleShotCapturedRef.current = true;
      freezeWindow({ ...sweep, frozenSlice: null });
    });
  }, [ringBuffer, windowSize, paused, timeMode, rearmNonce, trigger?.mode, trigger?.edge, trigger?.channelId, trigger?.level]);

  const refreshSnapshot = useRef<() => void>(() => {});

  // Decoupled 60 FPS requestAnimationFrame renderer with dirty-fingerprint skip & min/max decimation
  useEffect(() => {
    let rafId = 0;
    let lastFingerprint = '';
    let lastReadoutSyncMs = 0;
    let readoutPending = false;

    let lastView = '';
    let lastRing: WaveformRingBuffer | undefined;
    const autoRanges = new Map<string, ScopeRange>();
    let persistence: ScopePersistence | undefined;
    let projection = '';
    let pausedAt: number | undefined;
    const historyCache: TraceCache = new WeakMap();

    const resolveWindow = (rb: WaveformRingBuffer | undefined, reset: boolean): ResolvedWindow => {
      const inp = renderInputsRef.current;
      const frozen = frozenWindowRef.current;
      if (inp.timeMode) {
        if (inp.paused && frozen?.history) return frozen;
        let history = inp.ringBuffer?.history.window();
        if (!history?.length) {
          const fallback = new ScopeHistory();
          for (const s of inp.samples) fallback.push(s.timestampMs, s.cycle, s.values, s.irqEvent);
          history = fallback.window();
        }
        return {
          history, length: history.length, displayLength: history.length, frozenSlice: null,
          startLogical: 0, sampleOffset: 0, sync: undefined, triggerIdxInWindow: -1, trigState: 'free',
        };
      }
      if (inp.paused && frozen?.frozenSlice) {
        const slice = frozen.frozenSlice.slice(-inp.windowSize);
        const triggerIdx = frozen.triggerIdxInWindow - (frozen.length - slice.length);
        return {
          ...frozen, length: slice.length, frozenSlice: slice,
          displayLength: inp.scopeMode ? inp.windowSize : slice.length,
          sampleOffset: inp.scopeMode && triggerIdx >= 0 ? frozen.sampleOffset : 0,
          triggerIdxInWindow: Math.max(-1, triggerIdx),
          trigState: triggerIdx >= 0 ? 'triggered' : 'free',
        };
      }
      const sweep = resolveSweep(
        rb, inp.samples, inp.windowSize, inp.trigger, inp.scopeMode ? inp.plottedVars : [],
        reset ? undefined : lastResolvedWindowRef.current.sync,
        rb && inp.trigger?.mode === 'single' ? Infinity : singleShotBaselineWrittenRef.current
      );
      const start = sweep.startLogical;
      return { ...sweep, firstSequence: rb && rb.getTotalWritten() - rb.getLength() + start,
        frozenSlice: rb ? null : inp.samples.slice(start, start + sweep.length) };
    };

    const drawFrame = (nowMs: number) => {
      rafId = requestAnimationFrame(drawFrame);
      draw(nowMs);
    };
    const draw = (nowMs: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      // Panels can mount hidden (inactive dock tab / just-opened perspective)
      // and a missed resize callback must not leave the scope blank until the
      // next layout change; re-measure on the next frame while unsized.
      if (sizeRef.current.width <= 0 || sizeRef.current.height <= 0) syncCanvasSizeRef.current();
      const { width, height, dpr, version: sizeVer } = sizeRef.current;
      if (width <= 0 || height <= 0) return;

      const inp = renderInputsRef.current;
      const ring = inp.ringBuffer?.getLength() ? inp.ringBuffer : undefined;
      const tail = inp.samples.at(-1);
      // An array snapshot may be replaced in place at the same timestamp (e.g. halted reads).
      const dataVer = inp.paused ? 'frozen' : (inp.timeMode ? inp.ringBuffer : ring)?.getVersion()
        ?? [inp.samples.length, tail?.cycle, tail?.timestampMs, ...inp.allChannelIds.map(id => tail?.values[id])].join(':');
      const view = [
        sizeVer, inp.activeTheme.id, inp.allChannelIds.join(','), inp.expanded, inp.sharedScale, inp.splitChannels, inp.showYAxisLabels,
        inp.windowSize, inp.timeMode, inp.scopeMode, inp.rearmNonce,
        ring && !snapshotOnly ? ring.getTotalWritten() - ring.getCaptureCount() : 0,
        inp.plottedVars.map(w => `${w.id}:${w.address}:${w.type}:${w.traceColor}:${w.yMin}:${w.yMax}`).join(','),
        inp.trigger && inp.trigger.mode !== 'off'
          ? `${inp.trigger.mode}:${inp.trigger.channelId}:${inp.trigger.edge}:${inp.trigger.level}`
          : 'off',
      ].join('|');
      const reset = view !== lastView || ring !== lastRing;
      const fp = [view, dataVer, inp.axisChannel?.id, inp.labels,
        inp.tr('冻结波形'), inp.persistenceMs, inp.paused,
        inp.hoverIdx, inp.markerA, inp.markerB].join('|');

      const changed = reset || fp !== lastFingerprint;
      const fading = !inp.paused && persistence?.needsRedraw(nowMs);
      const syncReadout = !ring || nowMs - lastReadoutSyncMs >= 100 || inp.hoverIdx !== null || reset || inp.paused;
      // A burst may finish inside the throttle window. Update its readout
      // on the next eligible frame even if the canvas is already current.
      if (!changed && !fading && !(readoutPending && syncReadout)) return;
      lastFingerprint = fp;
      lastView = view;
      lastRing = ring;
      if (reset) {
        autoRanges.clear();
        persistence = undefined;
      }
      if (inp.paused) pausedAt ??= nowMs;
      else if (pausedAt !== undefined) {
        pausedAt = undefined;
        persistence = undefined;
      }
      const displayTime = pausedAt ?? nowMs;
      const win = changed ? resolveWindow(ring, reset) : lastResolvedWindowRef.current;
      lastResolvedWindowRef.current = win;

      // Notify trigger status changes without redundant React state updates
      if (win.trigState !== lastTrigStatusRef.current) {
        lastTrigStatusRef.current = win.trigState;
        inp.onTriggerStatusChange?.(win.trigState);
      }

      // Single-shot auto latch
      if (
        inp.trigger?.mode === 'single' &&
        !inp.paused &&
        !singleShotCapturedRef.current &&
        win.trigState === 'triggered' &&
        win.triggerIdxInWindow >= 0
      ) {
        singleShotCapturedRef.current = true;
        freezeWindow(win);
      }

      // Throttled header readout sync (~10 Hz) so high-rate streams don't churn React DOM
      readoutPending ||= changed;
      if (syncReadout && readoutPending) {
        readoutPending = false;
        lastReadoutSyncMs = nowMs;
        const depth = win.history?.length ?? inp.ringBuffer?.getLength() ?? inp.samples.length;
        setBufferDepth(depth);
        inp.onWindowStats?.(measureWindow(win, inp.ringBuffer, inp.allChannelIds));
        const sampleA = inp.markerA === null ? null : materializeWindowSample(win, inp.markerA);
        const sampleB = inp.markerB === null ? null : materializeWindowSample(win, inp.markerB);
        const deltaMs = sampleA && sampleB ? Math.abs(sampleB.timestampMs - sampleA.timestampMs) : null;
        setDeltaTimeMs(deltaMs);
        inp.onCursorsChange?.({ sampleA, sampleB, deltaMs });
        if (win.length > 0) {
          const targetIdx =
            inp.hoverIdx !== null && inp.hoverIdx < win.length ? inp.hoverIdx : win.length - 1;
          const nextVals: Record<string, number> = {};
          if (win.history || win.frozenSlice) {
            const s = win.history?.at(targetIdx) ?? win.frozenSlice?.[targetIdx];
            if (s) {
              for (const w of inp.plottedVars) {
                const v = s.values[w.id];
                if (typeof v === 'number') nextVals[w.id] = v;
              }
            }
          } else if (inp.ringBuffer) {
            const logical = win.startLogical + targetIdx;
            for (const w of inp.plottedVars) {
              const v = inp.ringBuffer.getValueAt(logical, w.id);
              if (Number.isFinite(v)) nextVals[w.id] = v;
            }
          }
          setReadoutValues(nextVals);
        } else setReadoutValues({});
      }

      if (!changed && !fading) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const palette = inp.activeTheme.canvas;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);

      const layout = computeCanvasLayout(
        width,
        height,
        inp.plottedVars.length,
        inp.expanded,
        inp.sharedScale,
        inp.splitChannels,
        inp.showYAxisLabels
      );
      const { isSplit, padLeft, padRight, plotW, outerTop, outerBottom, lanes } = layout;
      const vLines = inp.expanded ? 10 : 6;

      // Precision instrument grid (shared plot box or stacked vertical lanes)
      ctx.strokeStyle = palette.grid;
      ctx.lineWidth = 1;
      for (const rect of lanes) {
        const hLines = isSplit ? (rect.height >= 72 ? 4 : 2) : inp.expanded ? 6 : 4;
        for (let i = 0; i <= hLines; i++) {
          const y = rect.top + (rect.height * i) / hLines;
          ctx.beginPath();
          ctx.moveTo(padLeft, Math.round(y) + 0.5);
          ctx.lineTo(width - padRight, Math.round(y) + 0.5);
          ctx.stroke();
        }
        for (let i = 0; i <= vLines; i++) {
          const x = padLeft + (plotW * i) / vLines;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, rect.top);
          ctx.lineTo(Math.round(x) + 0.5, rect.top + rect.height);
          ctx.stroke();
        }
      }

      const rb = !win.frozenSlice && !win.history ? inp.ringBuffer : undefined;
      const cap = rb ? rb.capacity : 1;
      const startSlot = rb ? rb.getStartSlot() : 0;

      // Keep auto-scale hysteresis independent of the displayed limits.
      let sharedMin = Infinity;
      let sharedMax = -Infinity;
      const channelRanges = new Map<string, ScopeRange>();

      for (const w of inp.plottedVars) {
        let minV = Infinity;
        let maxV = -Infinity;

        if (w.yMin !== undefined && w.yMax !== undefined) {
          channelRanges.set(w.id, { min: w.yMin, max: w.yMax });
          sharedMin = Math.min(sharedMin, w.yMin);
          sharedMax = Math.max(sharedMax, w.yMax);
          continue;
        } else if (win.history) {
          const stats = win.history.stats(w.id);
          if (stats) {
            minV = stats.min;
            maxV = stats.max;
          }
        } else if (win.frozenSlice) {
          for (let i = 0; i < win.length; i++) {
            const v = win.frozenSlice[i]!.values[w.id];
            if (typeof v === 'number' && Number.isFinite(v)) {
              if (v < minV) minV = v;
              if (v > maxV) maxV = v;
            }
          }
        } else if (rb) {
          const chArr = rb.getChannelArray(w.id);
          if (chArr) {
            const base = startSlot + win.startLogical;
            for (let i = 0; i < win.length; i++) {
              const v = chArr[(base + i) % cap]!;
              if (Number.isFinite(v)) {
                if (v < minV) minV = v;
                if (v > maxV) maxV = v;
              }
            }
          }
        }

        if (inp.trigger && inp.trigger.mode !== 'off' && inp.trigger.channelId === w.id) {
          if (inp.trigger.level < minV) minV = inp.trigger.level;
          if (inp.trigger.level > maxV) maxV = inp.trigger.level;
        }
        if (!Number.isFinite(minV)) {
          autoRanges.delete(w.id);
          continue;
        }
        const auto = scopeRange(minV, maxV, displayTime, autoRanges.get(w.id));
        if (inp.scopeMode) autoRanges.set(w.id, auto);
        const range = displayRange(auto, w);
        channelRanges.set(w.id, range);
        if (range.min < sharedMin) sharedMin = range.min;
        if (range.max > sharedMax) sharedMax = range.max;
      }

      let traces: ScopeTraces | undefined;
      if (inp.scopeMode && inp.persistenceMs && win.length === inp.windowSize) {
        // Never superimpose different time origins, lanes or vertical scales.
        const key = [inp.persistenceMs, win.triggerIdxInWindow, win.sync?.channelId, win.sync?.level,
          ...Array.from(channelRanges, ([id, r]) => `${id}:${r.min}:${r.max}`)].join('|');
        if (!persistence || key !== projection) {
          projection = key;
          persistence = new ScopePersistence(inp.persistenceMs);
        }
        const i = win.startLogical + win.length - 1;
        const end = win.frozenSlice?.at(-1);
        const sweep = rb ? `${rb.getCycleAt(i)}:${rb.getTimestampAt(i)}` : `${end?.cycle}:${end?.timestampMs}`;
        traces = persistence.draw(ctx, displayTime, sweep, width, height);
      } else {
        persistence = undefined;
      }

      if (!isSplit && inp.axisChannel && (inp.sharedScale || inp.showYAxisLabels)) {
        const axis = inp.axisChannel;
        const axisRange = inp.sharedScale
          ? Number.isFinite(sharedMin) && Number.isFinite(sharedMax)
            ? { min: sharedMin, max: sharedMax }
            : undefined
          : channelRanges.get(axis.id);
        if (axisRange) {
          const unit = inp.sharedScale && inp.plottedVars.some(w => w.unit !== axis.unit) ? undefined : axis.unit;
          const color = inp.sharedScale || inp.plottedVars.length === 1 ? palette.axisText : axis.traceColor;
          const steps = lanes[0]!.height < 120 ? 2 : inp.expanded ? 6 : 4;
          drawYAxisTicks(ctx, axisRange, lanes[0]!, padLeft, steps, color, unit);
        }
      }

      if (isSplit) {
        inp.plottedVars.forEach((w, idx) => {
          const range = channelRanges.get(w.id);
          const rect = lanes[idx]!;
          if (range) drawYAxisTicks(ctx, range, rect, padLeft, rect.height >= 54 ? 2 : 1, palette.axisText);
        });
      }

      if (win.length < 2 || inp.plottedVars.length === 0) {
        persistence = undefined;
        autoRanges.clear();
        ctx.fillStyle = palette.emptyText;
        ctx.font = '12px "DM Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(
          inp.plottedVars.length === 0
            ? inp.tr('请在左侧勾选需要绘图的变量通道')
            : inp.expanded ? inp.tr('运行目标后点击「开始采集」') : inp.tr('点击变量旁的波形图标开始采集'),
          padLeft + plotW / 2, height / 2, plotW
        );
        return;
      }

      const xForIndex = (idx: number) => padLeft + sampleX(win, idx, plotW);
      const triggerX = xForIndex(win.triggerIdxInWindow - win.sampleOffset);

      // Draw IRQ event vertical markers across all vertical lanes
      const irqStride = win.length > 2000 ? Math.ceil(win.length / 2000) : 1;
      for (let i = 0; i < win.length; i += irqStride) {
        const irq = win.frozenSlice
          ? win.frozenSlice[i]!.irqEvent
          : rb?.getIrqAt(win.startLogical + i);
        if (!irq) continue;
        const x = xForIndex(i);
        ctx.strokeStyle = palette.irqLine;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x, outerTop);
        ctx.lineTo(x, outerBottom);
        ctx.stroke();
        ctx.setLineDash([]);
        if (inp.expanded && win.length <= 1500) {
          ctx.fillStyle = palette.irqText;
          ctx.font = '10px "JetBrains Mono", monospace';
          ctx.textAlign = 'left';
          ctx.fillText(irq, x + 3, outerTop + 10);
        }
      }

      // Draw Trigger Level Guide inside the trigger channel's lane & crossing marker across lanes
      if (inp.trigger && inp.trigger.mode !== 'off' && inp.trigger.channelId) {
        const trigIdx = inp.plottedVars.findIndex((w) => w.id === inp.trigger?.channelId);
        const trigLane = isSplit && trigIdx >= 0 ? lanes[trigIdx]! : lanes[0]!;
        const range = !isSplit && inp.sharedScale
          ? { min: sharedMin, max: sharedMax }
          : channelRanges.get(inp.trigger.channelId);
        if (range && Number.isFinite(range.min) && range.max > range.min) {
          const norm = (inp.trigger.level - range.min) / (range.max - range.min);
          const trigY = trigLane.top + trigLane.height - norm * trigLane.height;
          if (trigY >= trigLane.top && trigY <= trigLane.top + trigLane.height) {
            ctx.strokeStyle = palette.irqText;
            ctx.lineWidth = 1;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(padLeft, Math.round(trigY) + 0.5);
            ctx.lineTo(width - padRight, Math.round(trigY) + 0.5);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = palette.irqText;
            ctx.font = '600 10px "JetBrains Mono", monospace';
            ctx.textAlign = 'right';
            ctx.fillText(
              `T ${inp.trigger.edge === 'rising' ? '↗' : '↘'} ${inp.trigger.level}`,
              width - padRight - 4,
              Math.max(trigLane.top + 10, trigY - 4)
            );
          }

          if (win.triggerIdxInWindow >= 0 && win.triggerIdxInWindow < win.length) {
            const tx = triggerX;
            ctx.strokeStyle = palette.irqText;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(tx, outerTop);
            ctx.lineTo(tx, outerBottom);
            ctx.stroke();

            ctx.fillStyle = palette.irqText;
            ctx.beginPath();
            ctx.arc(tx, trigY, 3.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Plot each channel trace (overlaid or in its dedicated vertical lane)
      const useDecimation = win.displayLength > plotW * 2;
      const numCols = Math.max(1, Math.floor(plotW * win.length / win.displayLength));
      const lineWidth = inp.expanded ? 1.85 : 1.55;

      inp.plottedVars.forEach((w, idx) => {
        const range = !isSplit && inp.sharedScale
          ? { min: sharedMin, max: sharedMax }
          : channelRanges.get(w.id);
        const rect = isSplit ? lanes[idx]! : lanes[0]!;
        if (isSplit) {
          ctx.strokeStyle = palette.grid;
          ctx.lineWidth = 1;
          ctx.strokeRect(padLeft + 0.5, rect.top + 0.5, plotW - 1, rect.height - 1);
        }
        if (range) {
          drawChannelTrace(
            ctx,
            win,
            rb,
            w.id,
            w.traceColor,
            lineWidth,
            range,
            rect,
            padLeft,
            plotW,
            useDecimation,
            win.history ? Math.round(plotW * dpr) : numCols,
            startSlot,
            cap,
            traces,
            historyCache
          );
        }
        if (isSplit) {
          const lastIdx = win.length - 1;
          const vNow = win.history?.at(lastIdx).values[w.id] ?? win.frozenSlice?.[lastIdx]?.values[w.id]
            ?? rb?.getValueAt(win.startLogical + lastIdx, w.id);
          const tag =
            typeof vNow === 'number' && Number.isFinite(vNow)
              ? `${w.alias ?? w.name}  ${formatAxisTick(vNow)}${w.unit ? ' ' + w.unit : ''}`
              : w.alias ?? w.name;
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = Math.min(ctx.measureText(tag).width + 14, plotW - 8);
          ctx.save();
          ctx.fillStyle = palette.bg;
          ctx.globalAlpha = 0.82;
          ctx.fillRect(padLeft + 4, rect.top + 3, tw, 15);
          ctx.globalAlpha = 1;
          ctx.fillStyle = w.traceColor;
          ctx.fillRect(padLeft + 6, rect.top + 6, 3, 9);
          ctx.fillStyle = palette.axisText;
          ctx.textAlign = 'left';
          ctx.fillText(tag, padLeft + 13, rect.top + 13, tw - 14);
          ctx.restore();
        }
      });

      // Draw A/B measurement cursors across all lanes
      const drawMarker = (idx: number | null, label: string, color: string) => {
        if (idx === null || idx < 0 || idx >= win.length) return;
        const x = xForIndex(idx);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(x, outerTop);
        ctx.lineTo(x, outerBottom);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(label, x, outerTop - 4);
      };
      drawMarker(inp.markerA, 'A', palette.markerA);
      drawMarker(inp.markerB, 'B', palette.markerB);

      // Crosshair hover vertical line across all lanes
      if (inp.hoverIdx !== null && inp.hoverIdx >= 0 && inp.hoverIdx < win.length) {
        const x = xForIndex(inp.hoverIdx);
        ctx.strokeStyle = palette.crosshair;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, outerTop);
        ctx.lineTo(x, outerBottom);
        ctx.stroke();
      }

      // Use trigger-relative time so the labels stop racing during capture.
      const timeAt = (i: number) => win.frozenSlice
        ? win.frozenSlice[i]!.timestampMs : rb!.getTimestampAt(win.startLogical + i);
      const aligned = inp.scopeMode && win.triggerIdxInWindow >= 0;
      const origin = aligned ? timeAt(win.triggerIdxInWindow) : 0;
      const timeLabel = (i: number) => {
        if (win.history) return `${Number(((win.history.timeAt(i) - win.history.endMs) / 1000).toFixed(3))} s`;
        const ms = timeAt(i) - origin;
        return aligned && Math.abs(ms) < 1 ? `${Math.round(ms * 1000)} µs` :
          `${aligned ? Number(ms.toFixed(2)) : Math.round(ms)} ms`;
      };
      ctx.fillStyle = palette.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(timeLabel(0), padLeft, height - 6);
      const lastX = xForIndex(win.length - 1);
      if (lastX - padLeft > 120) {
        ctx.textAlign = 'right';
        ctx.fillText(timeLabel(win.length - 1), lastX, height - 6);
      }
      if (aligned && plotW > 240) {
        ctx.textAlign = 'center';
        ctx.fillStyle = palette.irqText;
        ctx.fillText('0 ms', triggerX, height - 6);
      }
    };

    refreshSnapshot.current = () => draw(performance.now());
    rafId = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(rafId);
  }, []);

  // Halted reads can arrive without a running acquisition or an animation tick.
  useEffect(() => {
    if (!ringBuffer) refreshSnapshot.current();
  }, [samples, ringBuffer]);

  // The ring can advance after painting and before a click. Translate the
  // original sequence to its new logical position, or redraw if it was evicted.
  const displayedWindow = () => {
    const win = lastResolvedWindowRef.current;
    if (!ringBuffer || win.firstSequence === undefined || win.frozenSlice || win.history) return win;
    const startLogical = win.firstSequence - (ringBuffer.getTotalWritten() - ringBuffer.getLength());
    if (startLogical >= 0) return { ...win, startLogical };
    refreshSnapshot.current();
    return lastResolvedWindowRef.current;
  };

  const togglePause = () => {
    if (!paused) {
      freezeWindow(displayedWindow());
    } else {
      singleShotCapturedRef.current = false;
      singleShotBaselineWrittenRef.current = ringBuffer?.getLength() ? ringBuffer.getTotalWritten() : samples.length;
      frozenWindowRef.current = null;
      setPaused(false);
    }
  };

  const exportRows = (win: ResolvedWindow) =>
    win.history?.samples() ?? win.frozenSlice ??
    ringBuffer?.exportWindowSlice(win.startLogical, win.startLogical + win.length, allChannelIds) ??
    samples.slice(-windowSize);

  // Keep export memory proportional to encoded output, not millions of
  // sample objects and separate row strings. Yield to the stream between chunks.
  const download = (parts: BlobPart[], extension: 'csv' | 'vcd') => {
    const type = extension === 'csv' ? 'text/csv' : 'text/plain';
    const url = URL.createObjectURL(new Blob(parts, { type: type + ';charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `probex-insight-signalwave-${Date.now()}.${extension}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportCsv = async () => {
    const rows = exportRows(displayedWindow());
    const parts: BlobPart[] = [];
    const lines = [['timestamp_ms', 'sample_index', 'irq_event', ...plottedVars.map(w => w.name)].join(',')];
    for (const s of rows) {
      lines.push([s.timestampMs, s.cycle, s.irqEvent ?? '', ...plottedVars.map(w => s.values[w.id] ?? '')].join(','));
      if (lines.length >= 16384) {
        parts.push(new Blob([lines.join('\n') + '\n']));
        lines.length = 0;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    parts.push(lines.join('\n'));
    download(parts, 'csv');
  };

  const handleExportVcd = async () => {
    const win = displayedWindow();
    if (!win.length || !plottedVars.length) return;
    const parts: BlobPart[] = [];
    const rowsSource = exportRows(win);

    const lines: string[] = [
      `$date ${new Date().toISOString()} $end`,
      '$version ProbeX Insight SignalWave VCD Exporter 2.0 $end',
      '$timescale 1us $end',
      '$scope module probex_signalwave $end',
    ];
    const idChars = '!"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    plottedVars.forEach((w, idx) => {
      const sym = idChars[idx % idChars.length];
      const safeName = w.name.replace(/[^A-Za-z0-9_]/g, '_');
      lines.push(`$var real 64 ${sym} ${safeName} $end`);
    });
    lines.push('$upscope $end');
    lines.push('$enddefinitions $end');

    const t0 = materializeWindowSample(win, 0)!.timestampMs;
    let processed = 0;
    const prevVals = new Map<string, number>();
    for (const s of rowsSource) {
      const tUs = Math.max(0, Math.round((s.timestampMs - t0) * 1000));
      const changes: string[] = [];
      plottedVars.forEach((w, idx) => {
        const v = s.values[w.id];
        if (typeof v === 'number' && Number.isFinite(v) && prevVals.get(w.id) !== v) {
          prevVals.set(w.id, v);
          changes.push(`r${String(v)} ${idChars[idx % idChars.length]}`);
        }
      });
      if (changes.length > 0) {
        lines.push(`#${tUs}`);
        lines.push(...changes);
      }
      if (++processed % 16384 === 0) {
        parts.push(new Blob([lines.join('\n') + '\n']));
        lines.length = 0;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    if (lines.length) parts.push(lines.join('\n') + '\n');
    download(parts, 'vcd');
  };

  const sampleAtPointer = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const win = lastResolvedWindowRef.current;
    if (win.length < 2) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    const layout = computeCanvasLayout(
      rect.width,
      rect.height,
      plottedVars.length,
      expanded,
      sharedScale,
      splitChannels,
      showYAxisLabels
    );
    const relX = Math.max(
      0,
      Math.min(1, (e.clientX - rect.left - layout.padLeft) / Math.max(1, layout.plotW))
    );
    const idx = win.history?.nearest(relX) ?? Math.max(0, Math.round(relX * (win.displayLength - 1) - win.sampleOffset));
    return idx < win.length ? idx : null;
  };

  const selectTimeMode = (enabled: boolean) => {
    if (enabled === timeMode) return;
    if (enabled) {
      setScopeMode(false);
      onRollingMode?.();
    }
    setTimeMode(enabled);
    setMarkerA(null);
    setMarkerB(null);
    setHoverIdx(null);
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const index = sampleAtPointer(e);
    if (!expanded || index === null) return;
    if (markerA === null || (markerA !== null && markerB !== null)) {
      setMarkerA(index);
      setMarkerB(null);
    } else {
      setMarkerB(index);
    }
  };

  return (
    <div className="flex flex-col flex-auto shrink-0 min-w-0 bg-oz-code-bg">
      {/* Oscilloscope Control Header */}
      <div className="@container min-h-8 pl-1.5 scroll-safe-end py-0.5 bg-oz-panel border-b border-oz-border flex flex-wrap items-center justify-between gap-x-1 shrink-0">
        {/* Keep the readouts above WebKitGTK's overlay scrollbar, including
            when larger sample values cause horizontal overflow mid-capture. */}
        <div data-scope-legend className="flex grow basis-40 @max-[780px]:basis-16 @max-[520px]:basis-5 h-7 pt-0.5 items-start gap-3 text-[11px] leading-4 font-mono tabular-nums min-w-0 overflow-x-auto empty:hidden">
          {plottedVars.map((w) => {
            const val = readoutValues[w.id] ?? w.value;
            return (
              <span key={w.id} className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                {showYAxisLabels && !splitChannels && !sharedScale && plottedVars.length > 1 ? (
                  <button type="button" aria-current={axisChannel?.id === w.id}
                    title={tr('显示此通道的 Y 轴')} aria-label={tr('显示此通道的 Y 轴') + ' · ' + (w.alias ?? w.name)}
                    className="size-4 rounded border border-transparent aria-[current=true]:border-current cursor-pointer font-bold"
                    style={{ color: w.traceColor }} onClick={() => setAxisId(w.id)}>Y</button>
                ) : (
                  <span className="w-4 h-0.5 inline-block" style={{ backgroundColor: w.traceColor }} />
                )}
                <ScopeChannelLabel watch={w} />
                <span className="text-oz-text font-semibold">
                  <ScopeReadout value={val} unit={w.unit} legend />
                </span>
              </span>
            );
          })}
          {deltaTimeMs !== null && (
            <span className="text-oz-accent-text font-semibold whitespace-nowrap">
              Δt = {Number(deltaTimeMs.toFixed(3))} ms
              {deltaTimeMs > 0 ? ` (${(1000 / deltaTimeMs).toFixed(1)} Hz)` : ''}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1 @max-[620px]:gap-0 @max-[620px]:[&>button]:px-1 @max-[520px]:[&>button]:px-0.5">
          {showSplitToggle && onToggleSplitChannels && plottedVars.length > 1 && (
            <button
              type="button"
              onClick={onToggleSplitChannels}
              title={tr('切换垂直分轨 / 叠加波形')}
              data-testid="inline-scope-track-mode"
              className={`w-20 justify-center px-1.5 py-0.5 inline-flex items-center gap-1 text-[10px] font-mono rounded cursor-pointer whitespace-nowrap border ${
                splitChannels
                  ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                  : 'text-oz-muted border-transparent hover:text-oz-text hover:bg-oz-elevated'
              }`}
            >
              {splitChannels ? <Rows2 className="w-3 h-3" /> : <Layers className="w-3 h-3" />}
              <StableLabel labels={[tr('叠加显示'), tr('垂直分轨')]} index={splitChannels ? 1 : 0} />
            </button>
          )}
          <div className="inline-flex items-center text-[10px] whitespace-nowrap">
            <button
              type="button"
              aria-pressed={scopeMode}
              title={tr('示波器模式自动对齐上升沿，手动触发优先。关闭后恢复滚动。')}
              disabled={timeMode && paused}
              onClick={() => { selectTimeMode(false); setScopeMode(!scopeMode); }}
              className={`h-6 w-12 rounded-l cursor-pointer border ${
                scopeMode ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                  : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
              }`}
            >
              {tr('示波器')}
            </button>
            <select
              aria-label={tr('余晖')}
              title={tr('余晖只影响显示，不改变采样和导出数据')}
              className="h-6 w-24 rounded-r pl-1 bg-oz-canvas border border-l-0 border-oz-border text-oz-text disabled:text-oz-faint enabled:cursor-pointer"
              disabled={!scopeMode}
              value={scopeMode ? persistenceMs : 0}
              onChange={e => setPersistenceMs(Number(e.target.value))}
            >
              <option value={0}>{tr('余晖关')}</option>
              {[500, 1000, 3000].map(ms => (
                <option key={ms} value={ms}>{tr('余晖')} {ms / 1000} s</option>
              ))}
            </select>
          </div>
          <span className="hidden @min-[690px]:inline w-[10ch] text-right text-[10px] font-mono text-oz-faint tabular-nums mr-1 whitespace-nowrap">
            {bufferDepth.toLocaleString()}{!timeMode && '/65k'}
          </span>
          {WINDOW_PRESETS.map((p) => (
            <button
              key={p.size}
              type="button"
              disabled={(timeMode && paused) || (snapshotOnly && p.size > 400)}
              title={snapshotOnly && p.size > 400 ? tr('独立窗口最多显示最近 400 个原始采样点') : undefined}
              onClick={() => { selectTimeMode(false); setWindowSize(p.size); }}
              className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer whitespace-nowrap disabled:opacity-40 ${
                !timeMode && windowSize === p.size
                  ? 'bg-oz-elevated text-oz-accent-text'
                  : 'text-oz-faint hover:text-oz-secondary'
              }`}
            >
              {p.label}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={timeMode}
            disabled={paused && !timeMode}
            title={tr('滚动显示最近 10 秒，关闭触发和余晖')}
            onClick={() => selectTimeMode(true)}
            className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer whitespace-nowrap disabled:opacity-50 ${
              timeMode ? 'bg-oz-elevated text-oz-accent-text' : 'text-oz-faint hover:text-oz-secondary'
            }`}
          >
            10 s
          </button>
          <button
            type="button"
            onClick={togglePause}
            title={paused ? tr('继续采样') : tr('冻结波形')}
            className={`p-1 rounded cursor-pointer ${
              paused
                ? 'text-oz-warning-text bg-oz-warning-soft'
                : 'text-oz-muted hover:text-oz-text hover:bg-oz-elevated'
            }`}
          >
            {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={asyncCallback(handleExportCsv)}
            title={tr('导出 CSV')}
            className="px-1.5 py-0.5 inline-flex items-center gap-0.5 text-[10px] font-mono text-oz-muted hover:text-oz-text hover:bg-oz-elevated rounded cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3 h-3 @max-[520px]:hidden" />
            CSV
          </button>
          <button
            type="button"
            disabled={!samples.length}
            onClick={asyncCallback(exportScopeRecording)}
            title={tr('导出本次全部采样和原始字节 (CSV)')}
            className="px-1.5 py-0.5 text-[10px] font-mono text-oz-muted hover:text-oz-accent-text hover:bg-oz-elevated rounded cursor-pointer whitespace-nowrap"
          >
            RAW
          </button>
          <button
            type="button"
            onClick={asyncCallback(handleExportVcd)}
            title={tr('导出 IEEE 1364 VCD (支持 GTKWave / PulseView)')}
            className="px-1.5 py-0.5 text-[10px] font-mono text-oz-muted hover:text-oz-accent-text hover:bg-oz-elevated rounded cursor-pointer whitespace-nowrap"
          >
            VCD
          </button>
          <button
            type="button"
            onClick={() => {
              setMarkerA(null);
              setMarkerB(null);
              frozenWindowRef.current = null;
              singleShotCapturedRef.current = false;
              setPaused(false);
              onClearSamples();
            }}
            title={tr('清空波形')}
            className="p-1 text-oz-muted hover:text-oz-danger-text hover:bg-oz-elevated rounded cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Canvas Stage */}
      <div ref={containerRef} className="flex-auto min-h-[120px] relative">
        <canvas
          ref={canvasRef}
          onMouseMove={e => setHoverIdx(sampleAtPointer(e))}
          onMouseLeave={() => setHoverIdx(null)}
          onClick={handleCanvasClick}
          className="absolute inset-0 w-full h-full block cursor-crosshair"
        />
      </div>
    </div>
  );
};
