// SPDX-License-Identifier: BSD-3-Clause
import { RotateCcw } from 'lucide-react';
import React from 'react';
import { useWorkspaceText } from '../i18n';
import { ProfilingHotspot, UiDensity } from '../types/debugger';
import { TextButton } from '../ui';

interface Props {
  density: UiDensity;
  onJumpToCode: (addr: number) => void;
  profilingHotspots?: ProfilingHotspot[];
  profilingTotalSamples?: number;
  onResetProfiling?: () => void;
}

export const ProfilingView: React.FC<Props> = ({
  density,
  onJumpToCode,
  profilingHotspots = [],
  profilingTotalSamples = 0,
  onResetProfiling,
}) => {
  const tr = useWorkspaceText();
  const isCompact = density === 'compact';
  const summary = `PC Hotspot Sampling · ${profilingTotalSamples.toLocaleString()} samples`;
  return (
    <section className="w-full h-full flex-1 bg-oz-panel flex flex-col min-h-0 @container/dock">
      <div
        className={`${
          isCompact ? 'h-8 px-2.5' : 'h-9 px-3'
        } bg-oz-surface border-b border-oz-border flex items-center justify-between gap-3 shrink-0`}
      >
        <div className="flex-1 min-w-0 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
          <span className="text-oz-muted truncate" title={summary}>{summary}</span>
          {onResetProfiling && (
            <TextButton
              type="button"
              onClick={onResetProfiling}
              className="h-6 px-2 inline-flex items-center gap-1 text-[11px] text-oz-secondary hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              {tr('清零统计')}
            </TextButton>
          )}
        </div>
      </div>
      <div className="flex-1 overflow-auto bg-oz-canvas">
        {profilingHotspots.length === 0 ? (
          <div className="p-6 text-center text-xs text-oz-faint font-mono">
            {tr('暂无 PC 采样热点数据。运行目标 (Run F5) 或连接硬件调试后将自动按函数聚合 CPU 耗时占比。')}
          </div>
        ) : (
          <table className="w-full text-[11px] font-mono tabular-nums">
            <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0 border-b border-oz-border">
              <tr>
                <th className="py-1 px-3 text-left font-medium">Function (Demangled)</th>
                <th className="py-1 px-2 text-left font-medium w-24">Entry Addr</th>
                <th className="py-1 px-2 text-right font-medium w-20">Samples</th>
                <th className="py-1 px-2 text-right font-medium w-16">CPU %</th>
                <th className="py-1 px-3 text-left font-medium w-64">Hotspot Distribution</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-oz-divider">
              {profilingHotspots.map((h) => (
                <tr
                  key={`${h.functionName}-${h.address}`}
                  onClick={() => onJumpToCode(h.address)}
                  className="hover:bg-oz-surface cursor-pointer"
                >
                  <td className="py-1 px-3 text-oz-accent-text font-medium truncate max-w-[260px]">
                    {h.demangledName}
                  </td>
                  <td className="py-1 px-2 text-oz-faint">
                    0x{(h.address >>> 0).toString(16).padStart(8, '0')}
                  </td>
                  <td className="py-1 px-2 text-right text-oz-secondary">{h.samples.toLocaleString()}</td>
                  <td className="py-1 px-2 text-right text-oz-text font-semibold">{h.percent.toFixed(1)}%</td>
                  <td className="py-1 px-3">
                    <div className="h-2 bg-oz-panel border border-oz-border rounded-xs overflow-hidden">
                      <div
                        className={h.percent >= 35 ? 'bg-oz-warning h-full' : 'bg-oz-accent h-full'}
                        style={{ width: `${Math.min(100, h.percent)}%` }}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
};
