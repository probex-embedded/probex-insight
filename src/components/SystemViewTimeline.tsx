// SPDX-License-Identifier: BSD-3-Clause
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Download, Trash2 } from 'lucide-react';
import { useWorkspaceText } from '../i18n';
import { StableLabel } from '../ui';
import { SystemViewEvent, SystemViewLane, SystemViewSegment } from '../types/debugger';
import { getThemeChannelColor, ThemeDefinition } from '../theme/themes';

interface SystemViewTimelineProps {
  minUs: number;
  windowUs: number;
  setWindowUs: (value: number) => void;
  paused: boolean;
  togglePause: () => void;
  handleExportTrace: () => void;
  lanes: SystemViewLane[];
  segments: SystemViewSegment[];
  events: SystemViewEvent[];
  activeTheme: ThemeDefinition;
  selectedLaneId: string | null;
  onSelectLane: (laneId: string | null) => void;
  onClearTrace: () => void;
}

const WINDOW_PRESETS_US: Array<{ us: number; label: string }> = [
  { us: 200, label: '200 µs' },
  { us: 2000, label: '2 ms' },
  { us: 5000, label: '5 ms' },
  { us: 10000, label: '10 ms' },
  { us: 100000, label: '100 ms' },
  { us: 1000000, label: '1 s' },
];

export const SystemViewTimeline: React.FC<SystemViewTimelineProps> = ({
  lanes,
  segments,
  events,
  activeTheme,
  selectedLaneId,
  onSelectLane,
  onClearTrace,
  minUs,
  windowUs,
  setWindowUs,
  paused,
  togglePause,
  handleExportTrace,
}) => {
  const tr = useWorkspaceText();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [hoverTimeUs, setHoverTimeUs] = useState<number | null>(null);
  const [hoverLaneIdx, setHoverLaneIdx] = useState<number | null>(null);
  const [cursorAUs, setCursorAUs] = useState<number | null>(null);
  const [cursorBUs, setCursorBUs] = useState<number | null>(null);

  const maxUs = minUs + windowUs;
  const visibleSegments = segments;
  const visibleSyncEvents = useMemo(() => events.filter((e) => e.type === 'SYNC'), [events]);

  const hoveredSeg = useMemo(() => {
    if (hoverTimeUs === null || hoverLaneIdx === null) return null;
    const lane = lanes[hoverLaneIdx];
    if (!lane) return null;
    return (
      visibleSegments.find(
        (s) => s.laneId === lane.id && hoverTimeUs >= s.startUs && hoverTimeUs <= s.endUs,
      ) ?? null
    );
  }, [hoverTimeUs, hoverLaneIdx, lanes, visibleSegments]);

  const LABEL_COL_W = 126;
  const RULER_H = 24;
  const sizeRef = useRef<{ width: number; height: number; dpr: number }>({
    width: 0,
    height: 0,
    dpr: 1,
  });
  const [sizeVersion, setSizeVersion] = useState(0);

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
        sizeRef.current = { width: w, height: h, dpr };
        setSizeVersion((v) => v + 1);
      }
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const rafId = requestAnimationFrame(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const { width, height, dpr } = sizeRef.current;
      if (width <= 0 || height <= 0) return;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const palette = activeTheme.canvas;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Background
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);

      const plotW = Math.max(40, width - LABEL_COL_W - 10);
      const plotH = Math.max(40, height - RULER_H - 6);
      const laneCount = Math.max(1, lanes.length);
      const laneH = plotH / laneCount;
      const spanUs = Math.max(1, maxUs - minUs);

      const xForTime = (t: number) => LABEL_COL_W + ((t - minUs) / spanUs) * plotW;

      // Top Ruler Band
      ctx.fillStyle = palette.rulerBg;
      ctx.fillRect(0, 0, width, RULER_H);
      ctx.strokeStyle = palette.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, RULER_H + 0.5);
      ctx.lineTo(width, RULER_H + 0.5);
      ctx.stroke();

      // Vertical Time Grid Lines + Microsecond Labels
      const divisions = 8;
      ctx.font = '10px "JetBrains Mono", monospace';
      for (let i = 0; i <= divisions; i++) {
        const t = minUs + (spanUs * i) / divisions;
        const x = Math.round(xForTime(t)) + 0.5;
        ctx.strokeStyle = palette.grid;
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, height);
        ctx.stroke();

        ctx.fillStyle = palette.axisText;
        ctx.textAlign = i === divisions ? 'right' : 'left';
        const label = t >= 1000 ? `${(t / 1000).toFixed(2)}ms` : `${Math.round(t)}µs`;
        ctx.fillText(label, i === divisions ? x - 3 : x + 3, 15);
      }

      // Left Lane Header Column Divider
      ctx.fillStyle = palette.laneHeaderBg;
      ctx.fillRect(0, RULER_H, LABEL_COL_W, height - RULER_H);
      ctx.strokeStyle = palette.grid;
      ctx.beginPath();
      ctx.moveTo(LABEL_COL_W + 0.5, 0);
      ctx.lineTo(LABEL_COL_W + 0.5, height);
      ctx.stroke();

      // Draw Horizontal Lane Rows & Labels
      lanes.forEach((lane, idx) => {
        const y = RULER_H + idx * laneH;
        const laneColor = getThemeChannelColor(activeTheme, lane.colorIdx);
        const isSelected = selectedLaneId === lane.id;

        if (isSelected) {
          ctx.fillStyle = palette.selectedLaneBg;
          ctx.fillRect(0, y, width, laneH);
        } else if (idx % 2 === 1) {
          ctx.fillStyle = palette.zebraBg;
          ctx.fillRect(LABEL_COL_W, y, plotW + 10, laneH);
        }

        // Row divider
        ctx.strokeStyle = palette.grid;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y + laneH) + 0.5);
        ctx.lineTo(width, Math.round(y + laneH) + 0.5);
        ctx.stroke();

        // Left color stripe + lane text
        ctx.fillStyle = laneColor;
        ctx.fillRect(6, y + 5, 3, Math.max(8, laneH - 10));

        ctx.fillStyle = lane.kind === 'idle' ? palette.axisText : palette.labelText;
        ctx.font = '600 11px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.fillText(lane.shortName, 14, y + laneH / 2 + 4);

        ctx.fillStyle = palette.axisText;
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        const tag = lane.kind === 'isr' ? 'ISR' : lane.kind === 'idle' ? 'P0' : `P${lane.priority}`;
        ctx.fillText(tag, LABEL_COL_W - 6, y + laneH / 2 + 3);
      });

      // Clip to timeline plot region
      ctx.save();
      ctx.beginPath();
      ctx.rect(LABEL_COL_W + 1, RULER_H + 1, plotW + 8, plotH);
      ctx.clip();

      // Render Execution Gantt Bars
      const laneIdxMap = new Map<string, number>();
      lanes.forEach((l, i) => laneIdxMap.set(l.id, i));

      for (const seg of visibleSegments) {
        const idx = laneIdxMap.get(seg.laneId);
        if (idx === undefined) continue;
        const lane = lanes[idx]!;
        const x1 = xForTime(Math.max(minUs, seg.startUs));
        const x2 = xForTime(Math.min(maxUs, seg.endUs));
        const barW = Math.max(2, x2 - x1);
        const y = RULER_H + idx * laneH;
        const barPad = Math.max(3, Math.floor(laneH * 0.16));
        const barH = Math.max(10, laneH - barPad * 2);
        const barColor = getThemeChannelColor(activeTheme, lane.colorIdx);

        ctx.globalAlpha = lane.kind === 'idle' ? 0.25 : 0.86;
        ctx.fillStyle = barColor;
        ctx.fillRect(x1, y + barPad, barW, barH);
        ctx.globalAlpha = 1;

        // Highlight border for preempted segment
        if (seg.preempted) {
          ctx.strokeStyle = palette.irqText;
          ctx.lineWidth = 1.25;
          ctx.strokeRect(x1 + 0.5, y + barPad + 0.5, Math.max(1, barW - 1), barH - 1);
        }

        // Duration label inside wide enough bars
        if (barW >= 42 && lane.kind !== 'idle') {
          const dur = Math.round(seg.endUs - seg.startUs);
          ctx.fillStyle = palette.barLabelText;
          ctx.font = '600 9.5px "JetBrains Mono", monospace';
          ctx.textAlign = 'left';
          ctx.fillText(`${dur}µs`, x1 + 4, y + barPad + barH / 2 + 3);
        }
      }

      // Draw Sync Event Diamonds (Semaphore / Queue / Mutex signals)
      for (const ev of visibleSyncEvents) {
        const idx = laneIdxMap.get(ev.laneId);
        if (idx === undefined) continue;
        const x = xForTime(ev.timestampUs);
        const y = RULER_H + idx * laneH + laneH / 2;
        ctx.fillStyle = palette.irqText;
        ctx.beginPath();
        ctx.moveTo(x, y - 4);
        ctx.lineTo(x + 4, y);
        ctx.lineTo(x, y + 4);
        ctx.lineTo(x - 4, y);
        ctx.closePath();
        ctx.fill();
      }

      // Measurement Cursors A & B
      const drawCursor = (tUs: number | null, label: string, color: string) => {
        if (tUs === null || tUs < minUs || tUs > maxUs) return;
        const x = Math.round(xForTime(tUs)) + 0.5;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, height);
        ctx.stroke();

        ctx.fillStyle = color;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(label, x, RULER_H + 11);
      };
      drawCursor(cursorAUs, 'A', palette.markerA);
      drawCursor(cursorBUs, 'B', palette.markerB);

      // Crosshair hover line
      if (hoverTimeUs !== null && hoverTimeUs >= minUs && hoverTimeUs <= maxUs) {
        const x = Math.round(xForTime(hoverTimeUs)) + 0.5;
        ctx.strokeStyle = palette.crosshair;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, height);
        ctx.stroke();
      }

      ctx.restore();
    });
    return () => cancelAnimationFrame(rafId);
  }, [
    lanes,
    visibleSegments,
    visibleSyncEvents,
    minUs,
    maxUs,
    activeTheme,
    selectedLaneId,
    hoverTimeUs,
    cursorAUs,
    cursorBUs,
    sizeVersion,
  ]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < LABEL_COL_W || y < RULER_H) {
      setHoverTimeUs(null);
      setHoverLaneIdx(null);
      return;
    }
    const plotW = Math.max(40, rect.width - LABEL_COL_W - 10);
    const relX = Math.max(0, Math.min(1, (x - LABEL_COL_W) / plotW));
    setHoverTimeUs(minUs + relX * (maxUs - minUs));
    const plotH = Math.max(40, rect.height - RULER_H - 6);
    const idx = Math.floor(((y - RULER_H) / plotH) * lanes.length);
    setHoverLaneIdx(idx >= 0 && idx < lanes.length ? idx : null);
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (y < RULER_H) return;

    const plotH = Math.max(40, rect.height - RULER_H - 6);
    const laneIdx = Math.floor(((y - RULER_H) / plotH) * lanes.length);

    if (x < LABEL_COL_W) {
      const clickedLane = lanes[laneIdx];
      if (clickedLane) {
        onSelectLane(selectedLaneId === clickedLane.id ? null : clickedLane.id);
      }
      return;
    }

    if (hoverTimeUs === null) return;
    if (cursorAUs === null || (cursorAUs !== null && cursorBUs !== null)) {
      setCursorAUs(hoverTimeUs);
      setCursorBUs(null);
    } else {
      setCursorBUs(hoverTimeUs);
    }
  };

  const deltaUs = cursorAUs !== null && cursorBUs !== null ? Math.abs(cursorBUs - cursorAUs) : null;

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-oz-code-bg">
      {/* Timeline Control Header */}
      <div className="h-8 px-3 bg-oz-panel border-b border-oz-border flex items-center justify-between gap-2 shrink-0 overflow-x-auto">
        <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums min-w-0 overflow-x-auto">
          <span className="font-semibold text-oz-text whitespace-nowrap">{tr('SystemView 多轨调度时间轴')}</span>
          {hoveredSeg ? (
            <span className="text-oz-accent-text whitespace-nowrap">
              {hoveredSeg.label} · {Math.round(hoveredSeg.startUs)}→{Math.round(hoveredSeg.endUs)}µs (
              {Math.round(hoveredSeg.endUs - hoveredSeg.startUs)}µs)
            </span>
          ) : (
            <span className="text-oz-faint whitespace-nowrap">{tr('点击时间轴放置 A/B 游标')}</span>
          )}
          {deltaUs !== null && (
            <span className="text-oz-warning-text font-semibold whitespace-nowrap">
              Δt = {deltaUs.toFixed(0)} µs ({(1_000_000 / Math.max(1, deltaUs)).toFixed(1)} Hz)
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {WINDOW_PRESETS_US.map((p) => (
            <button
              key={p.us}
              type="button"
              onClick={() => setWindowUs(p.us)}
              className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer whitespace-nowrap ${
                windowUs === p.us
                  ? 'bg-oz-elevated text-oz-accent-text'
                  : 'text-oz-faint hover:text-oz-secondary'
              }`}
            >
              {p.label}
            </button>
          ))}
          <div className="w-px h-3.5 bg-oz-border mx-1" />
          <button
            type="button"
            onClick={togglePause}
            title={paused ? tr('跟随最新数据') : tr('冻结时间轴')}
            className={`px-1.5 py-0.5 inline-flex items-center gap-1 text-[10px] font-mono rounded cursor-pointer whitespace-nowrap ${
              paused
                ? 'bg-oz-warning-soft text-oz-warning-text'
                : 'text-oz-muted hover:text-oz-text hover:bg-oz-elevated'
            }`}
          >
            {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
            <StableLabel labels={['Live', 'Frozen']} index={paused ? 1 : 0} />
          </button>
          <button
            type="button"
            onClick={handleExportTrace}
            title={tr('导出全部记录到下载目录')}
            className="p-1 text-oz-muted hover:text-oz-text hover:bg-oz-elevated rounded cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setCursorAUs(null);
              setCursorBUs(null);
              onClearTrace();
            }}
            title={tr('清空视图，保留磁盘记录')}
            className="p-1 text-oz-muted hover:text-oz-danger-text hover:bg-oz-elevated rounded cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* High-DPI Timeline Canvas */}
      <div ref={containerRef} className="flex-1 min-h-[180px] relative">
        <canvas
          ref={canvasRef}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => {
            setHoverTimeUs(null);
            setHoverLaneIdx(null);
          }}
          onClick={handleCanvasClick}
          className="w-full h-full block cursor-crosshair"
        />
      </div>
    </div>
  );
};
