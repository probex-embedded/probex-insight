// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import type { IDockviewPanelProps } from 'dockview-react';
import { Play, Plus, Square } from 'lucide-react';
import React, { Suspense, useMemo } from 'react';
import { clearSamples, sendTerminal, togglePeriodicStream, toggleWatchPlot } from '../controllers';
import { stoppedWatches, widthOf } from '../engine/watchTypes';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';
import { WatchValueType } from '../types/debugger';
import { Badge, Button, Input, Select } from '../ui';

import { LazyLiveGraphView, PanelLoadingFallback } from './panelViews';
import { useFrameValue } from './useFrameValue';
export const LiveScopePanel: React.FC<IDockviewPanelProps> = () => {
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
  const samples = useDebugStore((s) => s.samples);
  const setSnapshot = useDebugStore((s) => s.setSnapshot);

  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const canStart = deviceCapabilities(chip, probexSession).periodic;
  const hardwareAttachedNow = Boolean(
    probexSession?.activeTransport && telemetryBus.probexClient?.isConnected()
  );

  return (
    <div className="h-full w-full flex flex-col min-h-0">
      <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-oz-panel border-b border-oz-border text-xs text-oz-secondary shrink-0">
        <Input
          size="xs"
          aria-label="采样地址"
          list="watch-symbols-panel"
          placeholder="ELF 变量名或对齐地址"
          value={channelAddress}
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
          onChange={(e) => setChannelType(e.target.value as WatchValueType)}
        >
          {['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'f32', 'f64'].map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>
        <Button
          size="xs"
          variant="secondary"
          disabled={!!probexSession?.streaming}
          onClick={() => {
            const sym = elf.symbols.find((s) => s.name === channelAddress);
            const a =
              sym?.value ??
              (/^(0x)?[0-9a-f]{1,8}$/i.test(channelAddress) ? parseInt(channelAddress, 16) : NaN);
            if (!Number.isFinite(a) || a % Math.min(4, widthOf(channelType)) !== 0) {
              return setErrorBanner('请填写有效变量名或与采样类型对齐的地址');
            }
            setSnapshot(telemetryBus.snapshotCache.addWatchVariable(channelAddress, a, channelType));
            setChannelAddress('');
          }}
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
          {[10000, 1000, 500, 200].map((n) => (
            <option key={n} value={n}>
              {1e6 / n} Hz
            </option>
          ))}
        </Select>
        <Button
          size="xs"
          variant={probexSession?.streaming ? 'warning' : 'accent'}
          disabled={!hardwareAttachedNow || (!probexSession?.streaming && (!canStart || status !== 'running'))}
          onClick={() => {
            setActiveView('live-graph');
            togglePeriodicStream(!probexSession?.streaming, samplePeriod);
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
            {telemetryBus.waveformRing.getCaptureCount()} 组 · {sampleHealth.rate} Hz · 断序{' '}
            {sampleHealth.gaps} · 迟到 {sampleHealth.late}
          </Badge>
        )}
      </div>
      <Suspense fallback={<PanelLoadingFallback />}>
        <LazyLiveGraphView
          elf={elf}
          activeTheme={activeTheme}
          watchVariables={watchVariables}
          samples={samples}
          ringBuffer={telemetryBus.waveformRing}
          onToggleWatchPlot={toggleWatchPlot}
          onClearSamples={clearSamples}
          onSendStimulusCommand={sendTerminal}
        />
      </Suspense>
    </div>
  );
};
