// SPDX-License-Identifier: BSD-3-Clause
import { useWorkspaceText } from '../i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Download, Trash2 } from 'lucide-react';
import {
  SignalWaveTriggerConfig,
  WatchVariable,
  WaveformSample,
} from '../types/debugger';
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
  sharedScale?: boolean;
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

interface ResolvedWindow {
  length: number;
  startLogical: number; // for ringBuffer mode
  frozenSlice: WaveformSample[] | null;
  triggerIdxInWindow: number;
  trigState: 'free' | 'armed' | 'triggered';
}

function findTriggerInArray(src: WaveformSample[], trig: SignalWaveTriggerConfig): number {
  if (!trig.channelId || src.length < 2) return -1;
  for (let i = src.length - 1; i >= 1; i--) {
    const prev = src[i - 1]!.values[trig.channelId];
    const curr = src[i]!.values[trig.channelId];
    if (typeof prev !== 'number' || typeof curr !== 'number') continue;
    if (trig.edge === 'rising' && prev < trig.level && curr >= trig.level) return i;
    if (trig.edge === 'falling' && prev > trig.level && curr <= trig.level) return i;
  }
  return -1;
}

function findTriggerInRing(
  ring: WaveformRingBuffer,
  trig: SignalWaveTriggerConfig,
  searchLimit: number
): number {
  const len = ring.getLength();
  if (!trig.channelId || len < 2) return -1;
  const arr = ring.getChannelArray(trig.channelId);
  if (!arr) return -1;
  const cap = ring.capacity;
  const startSlot = ring.getStartSlot();
  const minIdx = Math.max(1, len - searchLimit);

  for (let i = len - 1; i >= minIdx; i--) {
    const prev = arr[(startSlot + i - 1) % cap]!;
    const curr = arr[(startSlot + i) % cap]!;
    if (!Number.isFinite(prev) || !Number.isFinite(curr)) continue;
    if (trig.edge === 'rising' && prev < trig.level && curr >= trig.level) return i;
    if (trig.edge === 'falling' && prev > trig.level && curr <= trig.level) return i;
  }
  return -1;
}

export const OscilloscopeCanvas: React.FC<OscilloscopeCanvasProps> = ({
  samples,
  ringBuffer,
  watchVariables,
  activeTheme,
  expanded = false,
  trigger,
  rearmNonce = 0,
  sharedScale = false,
  onTriggerStatusChange,
  onCursorsChange,
  onClearSamples,
}) => {
  const tr = useWorkspaceText();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);
  const [windowSize, setWindowSize] = useState<WindowSizeOption>(400);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [markerA, setMarkerA] = useState<number | null>(null);
  const [markerB, setMarkerB] = useState<number | null>(null);
  const [readoutValues, setReadoutValues] = useState<Record<string, number>>({});
  const [bufferDepth, setBufferDepth] = useState<number>(0);

  const frozenSamplesRef = useRef<WaveformSample[]>([]);
  const singleShotCapturedRef = useRef<boolean>(false);
  const singleShotBaselineWrittenRef = useRef<number>(0);
  const lastResolvedWindowRef = useRef<ResolvedWindow>({
    length: 0,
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
          traceColor: getThemeChannelColor(activeTheme, idx),
        }))
        .filter((w) => w.plotEnabled),
    [watchVariables, activeTheme]
  );

  const allChannelIds = useMemo(() => watchVariables.map((w) => w.id), [watchVariables]);

  // Keep latest render inputs in a ref so the rAF loop stays allocation-free and stable
  const renderInputsRef = useRef({
    tr,
    samples,
    ringBuffer,
    plottedVars,
    allChannelIds,
    activeTheme,
    expanded,
    sharedScale,
    trigger,
    windowSize,
    paused,
    hoverIdx,
    markerA,
    markerB,
    onTriggerStatusChange,
    onCursorsChange,
  });

  renderInputsRef.current = {
    tr,
    samples,
    ringBuffer,
    plottedVars,
    allChannelIds,
    activeTheme,
    expanded,
    sharedScale,
    trigger,
    windowSize,
    paused,
    hoverIdx,
    markerA,
    markerB,
    onTriggerStatusChange,
    onCursorsChange,
  };

  // Reset single-shot capture whenever rearmNonce or trigger config changes
  useEffect(() => {
    singleShotCapturedRef.current = false;
    singleShotBaselineWrittenRef.current = ringBuffer
      ? ringBuffer.getTotalWritten()
      : samples.length;
    if (trigger?.mode === 'single') {
      setPaused(false);
    }
  }, [rearmNonce, trigger?.mode, trigger?.channelId, trigger?.edge, trigger?.level]);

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
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
        sizeRef.current = { width: w, height: h, dpr, version: prev.version + 1 };
      }
    };

    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // Helper to materialize a single sample at window-relative index
  const materializeWindowSample = (win: ResolvedWindow, relIdx: number): WaveformSample | null => {
    if (relIdx < 0 || relIdx >= win.length) return null;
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

  // Emit cursor measurements whenever A/B cursors or samples update
  const deltaTimeMs = useMemo(() => {
    const win = lastResolvedWindowRef.current;
    if (markerA === null || markerB === null) return null;
    const sA = materializeWindowSample(win, markerA);
    const sB = materializeWindowSample(win, markerB);
    if (!sA || !sB) return null;
    return Math.abs(sB.timestampMs - sA.timestampMs);
  }, [markerA, markerB, samples.length, paused, windowSize]);

  useEffect(() => {
    if (!onCursorsChange) return;
    const win = lastResolvedWindowRef.current;
    onCursorsChange({
      sampleA: markerA !== null ? materializeWindowSample(win, markerA) : null,
      sampleB: markerB !== null ? materializeWindowSample(win, markerB) : null,
      deltaMs: deltaTimeMs,
    });
  }, [markerA, markerB, deltaTimeMs, onCursorsChange, samples.length, paused, windowSize]);

  // Decoupled 60 FPS requestAnimationFrame renderer with dirty-fingerprint skip & min/max decimation
  useEffect(() => {
    let rafId = 0;
    let lastFingerprint = '';
    let lastReadoutSyncMs = 0;

    const resolveWindow = (): ResolvedWindow => {
      const inp = renderInputsRef.current;
      const { trigger: trig, windowSize: winSz, paused: isPaused, ringBuffer: rb, samples: arr } =
        inp;

      if (isPaused) {
        const sliced = frozenSamplesRef.current.slice(-winSz);
        const tIdx = trig && trig.mode !== 'off' ? findTriggerInArray(sliced, trig) : -1;
        return {
          length: sliced.length,
          startLogical: 0,
          frozenSlice: sliced,
          triggerIdxInWindow: tIdx,
          trigState:
            singleShotCapturedRef.current || tIdx >= 0 ? 'triggered' : 'free',
        };
      }

      if (rb && rb.getLength() > 0) {
        const totalLen = rb.getLength();
        if (!trig || trig.mode === 'off') {
          const sliceLen = Math.min(totalLen, winSz);
          return {
            length: sliceLen,
            startLogical: totalLen - sliceLen,
            frozenSlice: null,
            triggerIdxInWindow: -1,
            trigState: 'free',
          };
        }

        const crossingIdx = findTriggerInRing(rb, trig, Math.min(totalLen, winSz * 2));
        const hasNewForSingle =
          trig.mode === 'single'
            ? rb.getTotalWritten() > singleShotBaselineWrittenRef.current && crossingIdx >= 0
            : crossingIdx >= 0;

        if (crossingIdx >= 0 && hasNewForSingle) {
          const preTrigger = Math.floor(winSz * 0.35);
          const start = Math.max(0, crossingIdx - preTrigger);
          const end = Math.min(totalLen, start + winSz);
          return {
            length: end - start,
            startLogical: start,
            frozenSlice: null,
            triggerIdxInWindow: crossingIdx - start,
            trigState: 'triggered',
          };
        }

        const sliceLen = Math.min(totalLen, winSz);
        return {
          length: sliceLen,
          startLogical: totalLen - sliceLen,
          frozenSlice: null,
          triggerIdxInWindow: -1,
          trigState: 'armed',
        };
      }

      // Fallback: array prop mode
      const sliced = arr.slice(-winSz);
      if (!trig || trig.mode === 'off') {
        return {
          length: sliced.length,
          startLogical: 0,
          frozenSlice: sliced,
          triggerIdxInWindow: -1,
          trigState: 'free',
        };
      }
      const crossingGlobalIdx = findTriggerInArray(arr, trig);
      if (crossingGlobalIdx >= 0) {
        const preTrigger = Math.floor(winSz * 0.35);
        const start = Math.max(0, crossingGlobalIdx - preTrigger);
        const end = Math.min(arr.length, start + winSz);
        const winArr = arr.slice(start, end);
        return {
          length: winArr.length,
          startLogical: 0,
          frozenSlice: winArr,
          triggerIdxInWindow: crossingGlobalIdx - start,
          trigState: 'triggered',
        };
      }
      return {
        length: sliced.length,
        startLogical: 0,
        frozenSlice: sliced,
        triggerIdxInWindow: -1,
        trigState: 'armed',
      };
    };

    const drawFrame = (nowMs: number) => {
      rafId = requestAnimationFrame(drawFrame);

      const canvas = canvasRef.current;
      if (!canvas) return;
      const { width, height, dpr, version: sizeVer } = sizeRef.current;
      if (width <= 0 || height <= 0) return;

      const inp = renderInputsRef.current;
      const dataVer = inp.ringBuffer
        ? inp.ringBuffer.getVersion()
        : inp.samples.length > 0
        ? inp.samples.length * 100000 + inp.samples[inp.samples.length - 1]!.cycle
        : 0;

      const fp = [
        dataVer,
        sizeVer,
        inp.activeTheme.id,
        inp.tr('冻结波形'),
        inp.expanded ? 1 : 0,
        inp.sharedScale ? 1 : 0,
        inp.windowSize,
        inp.paused ? 1 : 0,
        inp.hoverIdx ?? -1,
        inp.markerA ?? -1,
        inp.markerB ?? -1,
        inp.plottedVars.map((w) => w.id).join(','),
        inp.trigger
          ? `${inp.trigger.mode}:${inp.trigger.channelId}:${inp.trigger.edge}:${inp.trigger.level}`
          : 'off',
      ].join('|');

      if (fp === lastFingerprint) return;
      lastFingerprint = fp;

      const win = resolveWindow();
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
        if (win.frozenSlice) {
          frozenSamplesRef.current = [...win.frozenSlice];
        } else if (inp.ringBuffer) {
          frozenSamplesRef.current = inp.ringBuffer.exportWindowSlice(
            win.startLogical,
            win.startLogical + win.length,
            inp.allChannelIds
          );
        }
        setPaused(true);
      }

      // Throttled header readout sync (~10 Hz) so high-rate streams don't churn React DOM
      if (nowMs - lastReadoutSyncMs >= 100 || inp.hoverIdx !== null) {
        lastReadoutSyncMs = nowMs;
        const depth = inp.ringBuffer ? inp.ringBuffer.getLength() : inp.samples.length;
        setBufferDepth(depth);
        if (win.length > 0) {
          const targetIdx =
            inp.hoverIdx !== null && inp.hoverIdx < win.length ? inp.hoverIdx : win.length - 1;
          const nextVals: Record<string, number> = {};
          if (win.frozenSlice) {
            const s = win.frozenSlice[targetIdx];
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
        }
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const palette = inp.activeTheme.canvas;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);

      const padLeft = inp.expanded && inp.sharedScale ? 52 : 10;
      const padRight = 10;
      const padTop = inp.expanded ? 24 : 16;
      const padBottom = inp.expanded ? 24 : 18;
      const plotW = Math.max(10, width - padLeft - padRight);
      const plotH = Math.max(10, height - padTop - padBottom);

      // Precision instrument grid
      ctx.strokeStyle = palette.grid;
      ctx.lineWidth = 1;
      const hLines = inp.expanded ? 6 : 4;
      for (let i = 0; i <= hLines; i++) {
        const y = padTop + (plotH * i) / hLines;
        ctx.beginPath();
        ctx.moveTo(padLeft, Math.round(y) + 0.5);
        ctx.lineTo(width - padRight, Math.round(y) + 0.5);
        ctx.stroke();
      }
      const vLines = inp.expanded ? 10 : 6;
      for (let i = 0; i <= vLines; i++) {
        const x = padLeft + (plotW * i) / vLines;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, padTop);
        ctx.lineTo(Math.round(x) + 0.5, height - padBottom);
        ctx.stroke();
      }

      if (win.length < 2 || inp.plottedVars.length === 0) {
        ctx.fillStyle = palette.emptyText;
        ctx.font = '12px "DM Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(
          inp.plottedVars.length === 0
            ? inp.tr('请在左侧勾选需要绘图的变量通道')
            : inp.expanded ? inp.tr('运行目标后点击「开始采集」') : inp.tr('点击变量旁的波形图标开始采集'),
          width / 2,
          height / 2
        );
        return;
      }

      const xForIndex = (idx: number) =>
        padLeft + (idx / Math.max(1, win.length - 1)) * plotW;

      const rb = !win.frozenSlice ? inp.ringBuffer : undefined;
      const cap = rb ? rb.capacity : 1;
      const startSlot = rb ? rb.getStartSlot() : 0;

      // Compute Y bounds per channel (O(N) zero-allocation loop)
      let sharedMin = Infinity;
      let sharedMax = -Infinity;
      const channelRanges = new Map<string, { min: number; max: number }>();

      for (const w of inp.plottedVars) {
        let minV = Infinity;
        let maxV = -Infinity;

        if (win.frozenSlice) {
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
        if (!Number.isFinite(minV)) continue;
        if (Math.abs(maxV - minV) < 1e-4) {
          minV -= 1;
          maxV += 1;
        } else {
          const pad = (maxV - minV) * 0.12;
          minV -= pad;
          maxV += pad;
        }
        channelRanges.set(w.id, { min: minV, max: maxV });
        if (minV < sharedMin) sharedMin = minV;
        if (maxV > sharedMax) sharedMax = maxV;
      }

      if (inp.sharedScale && Number.isFinite(sharedMin) && Number.isFinite(sharedMax) && inp.expanded) {
        ctx.fillStyle = palette.axisText;
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        for (let i = 0; i <= hLines; i++) {
          const val = sharedMax - ((sharedMax - sharedMin) * i) / hLines;
          const y = padTop + (plotH * i) / hLines;
          ctx.fillText(Math.abs(val) >= 100 ? val.toFixed(0) : val.toFixed(1), padLeft - 5, y + 3);
        }
      }

      // Draw IRQ event vertical markers (cap marker drawing when window is huge)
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
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        if (inp.expanded && win.length <= 1500) {
          ctx.fillStyle = palette.irqText;
          ctx.font = '10px "JetBrains Mono", monospace';
          ctx.textAlign = 'left';
          ctx.fillText(irq, x + 3, padTop + 10);
        }
      }

      // Draw Trigger Level Guide & Crossing Marker
      if (inp.trigger && inp.trigger.mode !== 'off' && inp.trigger.channelId) {
        const range = inp.sharedScale
          ? { min: sharedMin, max: sharedMax }
          : channelRanges.get(inp.trigger.channelId);
        if (range && Number.isFinite(range.min) && range.max > range.min) {
          const norm = (inp.trigger.level - range.min) / (range.max - range.min);
          const trigY = padTop + plotH - norm * plotH;
          if (trigY >= padTop && trigY <= padTop + plotH) {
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
              trigY - 4
            );
          }

          if (win.triggerIdxInWindow >= 0 && win.triggerIdxInWindow < win.length) {
            const tx = xForIndex(win.triggerIdxInWindow);
            ctx.strokeStyle = palette.irqText;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(tx, padTop);
            ctx.lineTo(tx, padTop + plotH);
            ctx.stroke();

            ctx.fillStyle = palette.irqText;
            ctx.beginPath();
            ctx.arc(tx, trigY, 3.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Plot each channel trace with automatic pixel-column min/max decimation for deep windows
      const useDecimation = win.length > plotW * 2;
      const numCols = Math.max(1, Math.floor(plotW));

      for (const w of inp.plottedVars) {
        const range = inp.sharedScale
          ? { min: sharedMin, max: sharedMax }
          : channelRanges.get(w.id);
        if (!range) continue;

        const span = range.max - range.min;
        ctx.strokeStyle = w.traceColor;
        ctx.lineWidth = inp.expanded ? 1.85 : 1.55;
        ctx.beginPath();

        if (!useDecimation) {
          let started = false;
          if (win.frozenSlice) {
            for (let i = 0; i < win.length; i++) {
              const v = win.frozenSlice[i]!.values[w.id];
              if (typeof v !== 'number' || !Number.isFinite(v)) continue;
              const x = xForIndex(i);
              const y = padTop + plotH - ((v - range.min) / span) * plotH;
              if (!started) {
                ctx.moveTo(x, y);
                started = true;
              } else {
                ctx.lineTo(x, y);
              }
            }
          } else if (rb) {
            const chArr = rb.getChannelArray(w.id);
            if (chArr) {
              const base = startSlot + win.startLogical;
              for (let i = 0; i < win.length; i++) {
                const v = chArr[(base + i) % cap]!;
                if (!Number.isFinite(v)) continue;
                const x = xForIndex(i);
                const y = padTop + plotH - ((v - range.min) / span) * plotH;
                if (!started) {
                  ctx.moveTo(x, y);
                  started = true;
                } else {
                  ctx.lineTo(x, y);
                }
              }
            }
          }
        } else {
          // Min/Max pixel-column envelope decimation (preserves every glitch/spike at 60 FPS)
          const samplesPerCol = win.length / numCols;
          const chArr = rb ? rb.getChannelArray(w.id) : undefined;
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
                const v = win.frozenSlice[i]!.values[w.id];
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
            const x = padLeft + col + 0.5;
            const yMin = padTop + plotH - ((cMax - range.min) / span) * plotH;
            const yMax = padTop + plotH - ((cMin - range.min) / span) * plotH;
            const yFirst = padTop + plotH - ((firstVal - range.min) / span) * plotH;
            const yLast = padTop + plotH - ((lastVal - range.min) / span) * plotH;

            if (prevEndY === null) {
              ctx.moveTo(x, yFirst);
            } else {
              ctx.lineTo(x, yFirst);
            }
            ctx.lineTo(x, yMin);
            ctx.lineTo(x, yMax);
            ctx.lineTo(x, yLast);
            prevEndY = yLast;
          }
        }
        ctx.stroke();
      }

      // Draw A/B measurement cursors
      const drawMarker = (idx: number | null, label: string, color: string) => {
        if (idx === null || idx < 0 || idx >= win.length) return;
        const x = xForIndex(idx);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(label, x, padTop - 4);
      };
      drawMarker(inp.markerA, 'A', palette.markerA);
      drawMarker(inp.markerB, 'B', palette.markerB);

      // Crosshair hover vertical line
      if (inp.hoverIdx !== null && inp.hoverIdx >= 0 && inp.hoverIdx < win.length) {
        const x = xForIndex(inp.hoverIdx);
        ctx.strokeStyle = palette.crosshair;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
        ctx.stroke();
      }

      // Bottom timebase labels
      const firstT = win.frozenSlice
        ? win.frozenSlice[0]?.timestampMs ?? 0
        : rb?.getTimestampAt(win.startLogical) ?? 0;
      const lastT = win.frozenSlice
        ? win.frozenSlice[win.length - 1]?.timestampMs ?? 0
        : rb?.getTimestampAt(win.startLogical + win.length - 1) ?? 0;
      ctx.fillStyle = palette.axisText;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`${Math.round(firstT)} ms`, padLeft, height - 6);
      ctx.textAlign = 'right';
      ctx.fillText(`${Math.round(lastT)} ms`, width - padRight, height - 6);
    };

    rafId = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const togglePause = () => {
    if (!paused) {
      const win = lastResolvedWindowRef.current;
      if (win.frozenSlice) {
        frozenSamplesRef.current = [...win.frozenSlice];
      } else if (ringBuffer) {
        frozenSamplesRef.current = ringBuffer.exportWindowSlice(
          win.startLogical,
          win.startLogical + win.length,
          allChannelIds
        );
      }
    } else {
      singleShotCapturedRef.current = false;
    }
    setPaused((p) => !p);
  };

  const handleExportCsv = () => {
    const win = lastResolvedWindowRef.current;
    const rowsSource = win.frozenSlice
      ? win.frozenSlice
      : ringBuffer
      ? ringBuffer.exportWindowSlice(win.startLogical, win.startLogical + win.length, allChannelIds)
      : samples.slice(-windowSize);

    const cols = ['timestamp_ms', 'cycle', 'irq_event', ...plottedVars.map((w) => w.name)];
    const rows = rowsSource.map((s) =>
      [
        s.timestampMs,
        s.cycle,
        s.irqEvent ?? '',
        ...plottedVars.map((w) => s.values[w.id] ?? ''),
      ].join(',')
    );
    const blob = new Blob([[cols.join(','), ...rows].join('\n')], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `probex-insight-signalwave-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportVcd = () => {
    const win = lastResolvedWindowRef.current;
    const rowsSource = win.frozenSlice
      ? win.frozenSlice
      : ringBuffer
      ? ringBuffer.exportWindowSlice(win.startLogical, win.startLogical + win.length, allChannelIds)
      : samples.slice(-windowSize);
    if (rowsSource.length === 0 || plottedVars.length === 0) return;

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

    const t0 = rowsSource[0]!.timestampMs;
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
    }

    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `probex-insight-signalwave-${Date.now()}.vcd`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const winLen = lastResolvedWindowRef.current.length;
    if (winLen < 2) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const padLeft = expanded && sharedScale ? 52 : 10;
    const relX = Math.max(
      0,
      Math.min(1, (e.clientX - rect.left - padLeft) / Math.max(1, rect.width - padLeft - 10))
    );
    const idx = Math.round(relX * (winLen - 1));
    setHoverIdx(idx);
  };

  const handleCanvasClick = () => {
    if (!expanded || hoverIdx === null) return;
    if (markerA === null || (markerA !== null && markerB !== null)) {
      setMarkerA(hoverIdx);
      setMarkerB(null);
    } else {
      setMarkerB(hoverIdx);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-w-0 min-h-0 bg-oz-code-bg">
      {/* Oscilloscope Control Header */}
      <div className="@container min-h-8 px-1.5 py-1 bg-oz-panel border-b border-oz-border flex flex-wrap items-center justify-between gap-1 shrink-0">
        <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums min-w-0 overflow-x-auto empty:hidden">
          {plottedVars.map((w) => {
            const val = readoutValues[w.id] ?? w.value;
            return (
              <span key={w.id} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span
                  className="w-2.5 h-0.5 inline-block"
                  style={{ backgroundColor: w.traceColor }}
                />
                <span className="text-oz-muted">{w.name}</span>
                <span className="text-oz-text font-semibold">
                  {typeof val === 'number' ? val.toFixed(2) : val}
                  {w.unit ? ` ${w.unit}` : ''}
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

        <div className="flex flex-wrap items-center gap-1 @max-[360px]:gap-0 @max-[360px]:[&>button]:px-1">
          {bufferDepth > 0 && (
            <span className="hidden lg:inline text-[10px] font-mono text-oz-faint tabular-nums mr-1 whitespace-nowrap">
              {bufferDepth.toLocaleString()}/65k
            </span>
          )}
          {WINDOW_PRESETS.map((p) => (
            <button
              key={p.size}
              type="button"
              onClick={() => setWindowSize(p.size)}
              className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer whitespace-nowrap ${
                windowSize === p.size
                  ? 'bg-oz-elevated text-oz-accent-text'
                  : 'text-oz-faint hover:text-oz-secondary'
              }`}
            >
              {p.label}
            </button>
          ))}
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
            onClick={handleExportCsv}
            title={tr('导出 CSV')}
            className="px-1.5 py-0.5 inline-flex items-center gap-0.5 text-[10px] font-mono text-oz-muted hover:text-oz-text hover:bg-oz-elevated rounded cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3 h-3" />
            CSV
          </button>
          <button
            type="button"
            onClick={handleExportVcd}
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
              frozenSamplesRef.current = [];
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
      <div ref={containerRef} className="flex-1 min-h-[120px] relative">
        <canvas
          ref={canvasRef}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
          onClick={handleCanvasClick}
          className="w-full h-full block cursor-crosshair"
        />
      </div>
    </div>
  );
};
