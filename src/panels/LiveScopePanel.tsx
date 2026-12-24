// SPDX-License-Identifier: BSD-3-Clause
import { formatScopeRate, scopePeriodsUs } from '../engine/scopeRates';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import { ExternalLink, LayoutGrid, Play, Plus, Square, X } from 'lucide-react';
import React, { Suspense, useMemo, useState } from 'react';
import { addScopeChannel, clearSamples, togglePeriodicStream, toggleWatchPlot } from '../controllers';
import { scopeChannelTypes, stoppedWatches } from '../engine/watchTypes';
import { useWorkspaceText } from '../i18n';
import { telemetryBus } from '../services/telemetryBus';
import { addPopoutScopeChannel, isPopoutWindow, openPopoutPanelWindow } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { getThemeById, getThemeChannelColor } from '../theme/themes';
import { WatchValueType } from '../types/debugger';
import { Badge, Button, Input, Select } from '../ui';
import { dockController } from '../workbench/dockController';

import { LazyLiveGraphView, PanelLoadingFallback } from './panelViews';
import { useFrameValue } from './useFrameValue';

export const LiveScopePanel: React.FC<IDockviewPanelProps<Record<string, unknown>>> = (props) => {
  const tr = useWorkspaceText();
  const themeId = useUiStore((s) => s.themeId);
  const channelAddress = useUiStore((s) => s.channelAddress);
  const channelType = useUiStore((s) => s.channelType);
  const samplePeriod = useUiStore((s) => s.samplePeriod);
  const setChannelAddress = useUiStore((s) => s.setChannelAddress);
  const setChannelType = useUiStore((s) => s.setChannelType);
  const setSamplePeriod = useUiStore((s) => s.setSamplePeriod);
  const setErrorBanner = useUiStore((s) => s.setErrorBanner);
  const setActiveView = useUiStore((s) => s.setActiveView);

  const elf = useFirmwareStore((s) => s.elf);
  const probexSession = useSessionStore((s) => s.probexSession);
  const sampleHealth = useSessionStore((s) => s.sampleHealth);
  const status = useDebugStore((s) => s.status);
  const watches = useFrameValue((s) => s.snapshot.watchVariables);
  const chip = useSessionStore((s) => s.selectedChipId);
  const hart = useSessionStore((s) => s.activeCoreIndex);
  const watchVariables = useMemo(() => {
    const stopped = stoppedWatches(watches, chip, elf, hart);
    return watches.filter((w) => !stopped.has(w.id));
  }, [watches, chip, elf, hart]);
  const colorIndices = useMemo(() => {
    const map: Record<string, number> = {};
    watchVariables.forEach((w, idx) => {
      map[w.id] = idx;
    });
    return map;
  }, [watchVariables]);

  const rawChannelId = typeof props.params?.channelId === 'string' ? props.params.channelId : undefined;
  const rawChannelName = typeof props.params?.channelName === 'string' ? props.params.channelName : undefined;
  const isChannelView = Boolean(rawChannelId || rawChannelName);
  const focusedWatch = useMemo(() => {
    if (!isChannelView) return undefined;
    return watchVariables.find(
      (w) => (rawChannelId && w.id === rawChannelId) || (rawChannelName && w.name === rawChannelName)
    );
  }, [isChannelView, watchVariables, rawChannelId, rawChannelName]);
  const displayedWatches = useMemo(
    () => (isChannelView ? (focusedWatch ? [focusedWatch] : []) : watchVariables),
    [isChannelView, focusedWatch, watchVariables]
  );

  const samples = useDebugStore((s) => s.samples);
  const [addingChannel, setAddingChannel] = useState(false);

  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const canStart = deviceCapabilities(chip, probexSession).periodic;
  const popout = isPopoutWindow();
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && (popout || telemetryBus.probexClient?.isConnected())
  );
  const submitChannel = async () => {
    setAddingChannel(true);
    try {
      if (popout) await addPopoutScopeChannel(channelAddress, channelType);
      else {
        const error = addScopeChannel(channelAddress, channelType);
        if (error) throw Error(error);
      }
      setChannelAddress('');
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error));
    } finally {
      setAddingChannel(false);
    }
  };
  const focusedLabel = focusedWatch?.name ?? rawChannelName ?? rawChannelId ?? 'Signal';
  const focusedColor = focusedWatch
    ? getThemeChannelColor(activeTheme, colorIndices[focusedWatch.id] ?? 0)
    : activeTheme.canvas.crosshair;

  return (
    <div className="h-full w-full flex flex-col min-h-0">
      {isChannelView ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-oz-panel border-b border-oz-border text-xs text-oz-secondary shrink-0">
          <div className="flex items-center gap-2 min-w-0 font-mono">
            <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: focusedColor }} />
            <span className="font-semibold text-oz-text truncate">{focusedLabel}</span>
            {focusedWatch && (
              <>
                <span className="text-[11px] text-oz-faint">{focusedWatch.type}</span>
                <span className="text-[11px] text-oz-faint">
                  0x{(focusedWatch.address >>> 0).toString(16).padStart(8, '0')}
                </span>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="xs"
              variant={probexSession?.streaming ? 'warning' : 'accent'}
              disabled={!hardwareAttachedNow || (!probexSession?.streaming && (!canStart || status !== 'running'))}
              onClick={() => {
                setActiveView('live-graph');
                togglePeriodicStream(!probexSession?.streaming, samplePeriod, false);
              }}
            >
              {probexSession?.streaming ? (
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
            {probexSession?.streaming && !telemetryBus.traceCapture && (
              <Badge tone="accent">
                {probexSession.sampleSource === 'host' ? 'Host · ' : probexSession.sampleSource === 'burst' ? 'Probe bursts · ' : 'Probe · '}
              {telemetryBus.waveformRing.getCaptureCount()} 组 · {formatScopeRate(sampleHealth.rate)} · 断序{' '}
                {sampleHealth.gaps} · 迟到 {sampleHealth.late}
              </Badge>
            )}
            {!popout && (
              <>
                <Button
                  size="xs"
                  variant="ghost"
                  title={tr('切换至主示波器总览面板')}
                  onClick={() => dockController.openOrFocusPanel('live-scope')}
                >
                  <LayoutGrid className="w-3 h-3" />
                  {tr('主示波器')}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  title={tr('弹出此信号至独立系统窗口')}
                  onClick={() =>
                    void openPopoutPanelWindow('live-scope', `Scope · ${focusedLabel}`, {
                      channelId: focusedWatch?.id ?? rawChannelId,
                      channelName: focusedLabel,
                    })
                  }
                >
                  <ExternalLink className="w-3 h-3" />
                  {tr('弹出窗口')}
                </Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-oz-panel border-b border-oz-border text-xs text-oz-secondary shrink-0">
          <Input
            size="xs"
            aria-label="采样地址"
            list="watch-symbols-panel"
            placeholder="ELF 变量名或对齐地址"
            value={channelAddress}
            disabled={addingChannel}
            onChange={(e) => setChannelAddress(e.target.value)}
            className="w-48"
          />
          <datalist id="watch-symbols-panel">
            {elf.symbols
              .filter((s) => s.type === 'OBJECT')
              .slice(0, 500)
              .map((s) => (
                <option key={s.index} value={s.name} />
              ))}
          </datalist>
          <Select
            size="xs"
            aria-label="采样类型"
            value={channelType}
            disabled={addingChannel}
            onChange={(e) => setChannelType(e.target.value as WatchValueType)}
          >
            {scopeChannelTypes.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
          <Button
            size="xs"
            variant="secondary"
            disabled={addingChannel || !!probexSession?.streaming}
            onClick={() => { void submitChannel(); }}
          >
            <Plus className="w-3 h-3" />
            添加通道
          </Button>
          <Select
            size="xs"
            aria-label="采样频率"
            disabled={!!probexSession?.streaming}
            value={samplePeriod}
            onChange={(e) => setSamplePeriod(+e.target.value)}
          >
            {scopePeriodsUs.map((n) => (
              <option key={n} value={n}>
                {formatScopeRate(1_000_000 / n)}
              </option>
            ))}
          </Select>
          <Button
            size="xs"
            variant={probexSession?.streaming ? 'warning' : 'accent'}
            disabled={!hardwareAttachedNow || (!probexSession?.streaming && (!canStart || status !== 'running'))}
            onClick={() => {
              setActiveView('live-graph');
              togglePeriodicStream(!probexSession?.streaming, samplePeriod, false);
            }}
          >
            {probexSession?.streaming ? (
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
          {probexSession?.streaming && !telemetryBus.traceCapture && (
            <Badge tone="accent">
              {probexSession.sampleSource === 'host' ? 'Host · ' : probexSession.sampleSource === 'burst' ? 'Probe bursts · ' : 'Probe · '}
              {telemetryBus.waveformRing.getCaptureCount()} 组 · {formatScopeRate(sampleHealth.rate)} · 断序{' '}
              {sampleHealth.gaps} · 迟到 {sampleHealth.late}
            </Badge>
          )}
        </div>
      )}
      {isChannelView && !focusedWatch ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-4 bg-oz-canvas text-xs text-oz-muted">
          <span>{tr('当前通道尚未添加到实时监控或已移除')}</span>
          {!popout && props.api?.close && (
            <Button size="xs" variant="secondary" onClick={() => props.api.close()}>
              <X className="w-3 h-3" />
              {tr('移除面板')}
            </Button>
          )}
        </div>
      ) : (
        <Suspense fallback={<PanelLoadingFallback />}>
          <LazyLiveGraphView
            activeTheme={activeTheme}
            watchVariables={displayedWatches}
            samples={samples}
            ringBuffer={telemetryBus.waveformRing}
            singleChannel={isChannelView}
            colorIndices={colorIndices}
            onDockChannelScope={
              !isChannelView && !popout
                ? (w) => {
                    dockController.spawnSignalScopePanel(w);
                  }
                : undefined
            }
            onPopoutChannelScope={
              !isChannelView && !popout
                ? (w) => {
                    void openPopoutPanelWindow('live-scope', `Scope · ${w.name}`, {
                      channelId: w.id,
                      channelName: w.name,
                    });
                  }
                : undefined
            }
            onSplitDockPanels={
              !isChannelView && !popout
                ? () => {
                    const active = watchVariables.filter((w) => w.plotEnabled);
                    dockController.splitSignalsToDockPanels(active.length ? active : watchVariables);
                  }
                : undefined
            }
            onToggleWatchPlot={toggleWatchPlot}
            onClearSamples={clearSamples}
          />
        </Suspense>
      )}
    </div>
  );
};
