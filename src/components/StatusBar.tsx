// SPDX-License-Identifier: BSD-3-Clause
import { formatScopeRate } from '../engine/scopeRates';
import { Activity, Cpu, Radio, ShieldAlert, Usb } from 'lucide-react';
import React, { useMemo, useSyncExternalStore } from 'react';
import { findChipById } from '../engine/chipDatabase';
import { useWorkspaceText } from '../i18n';
import { telemetryBus } from '../services/telemetryBus';
import { useDebugStore, useFirmwareStore, useSessionStore } from '../stores';
import { dockController } from '../workbench/dockController';
import { PERSPECTIVES } from '../workbench/perspectives';

export const StatusBar: React.FC = () => {
  const tr = useWorkspaceText();
  const elf = useFirmwareStore((s) => s.elf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);

  const probe = useSessionStore((s) => s.probe);
  const probexSession = useSessionStore((s) => s.probexSession);
  const selectedChipId = useSessionStore((s) => s.selectedChipId);
  const activeCoreIndex = useSessionStore((s) => s.activeCoreIndex);
  const sampleHealth = useSessionStore((s) => s.sampleHealth);

  const fault = useDebugStore(s => s.snapshot.fault);
  const hardwareFaultReport = useDebugStore((s) => s.hardwareFaultReport);

  const activePerspective = useSyncExternalStore(
    (cb) => dockController.subscribe(cb),
    () => dockController.getActivePerspective()
  );

  const chip = useMemo(() => findChipById(selectedChipId), [selectedChipId]);
  const perspectiveLabel = useMemo(
    () => PERSPECTIVES.find((p) => p.id === activePerspective)?.label ?? activePerspective,
    [activePerspective]
  );

  const activeFault = offlineCrashDump
    ? offlineCrashDump.bundle.fault
    : hardwareFaultReport ?? fault;
  const activeTransport = probexSession?.activeTransport;
  const isConnected = Boolean(probexSession && telemetryBus.probexClient?.isConnected());
  const linkLabel = isConnected && activeTransport
    ? `${activeTransport.name} · ${(activeTransport.clockHz / 1e6).toFixed(1)}MHz`
    : probe.probeName === 'ProbeX · 未连接' ? 'ProbeX · ' + tr('未连接') : probe.probeName;
  const streamLabel = telemetryBus.traceCapture
    ? `Trace ${telemetryBus.traceCapture.total} evts`
    : `Scope ${formatScopeRate(sampleHealth.rate)} · gaps ${sampleHealth.gaps}`;

  return (
    <footer className="h-6 px-3 bg-oz-panel border-t border-oz-border flex items-center justify-between gap-4 text-[11px] font-mono tabular-nums text-oz-muted shrink-0 select-none">
      {/* Left: Hardware Probe Link, Transport Clock, Latency & Chip/Core */}
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={() => dockController.openOrFocusPanel('probe-bridge')}
          title={tr("打开 Probe & Flash 面板")}
          className="inline-flex items-center gap-1.5 hover:text-oz-text cursor-pointer whitespace-nowrap min-w-0 w-[29ch] sm:shrink-0"
        >
          <span
            className={`w-2 h-2 rounded-full ${
              isConnected
                ? 'bg-oz-success'
                : probe.status === 'connecting'
                ? 'bg-oz-warning'
                : 'bg-oz-faint'
            }`}
          />
          <Usb className="w-3 h-3 text-oz-accent-text" />
          <span title={linkLabel} className={`truncate ${isConnected ? 'text-oz-text' : 'text-oz-muted'}`}>
            {linkLabel}
          </span>
        </button>

        <span className="text-oz-border hidden sm:inline">|</span>

        <span className="hidden sm:inline-flex items-center gap-1 text-oz-secondary truncate">
          <Cpu className="w-3 h-3 text-oz-faint shrink-0" />
          <span className="truncate" title={chip?.name ?? selectedChipId}>{chip?.name ?? selectedChipId}</span>
          {selectedChipId && <span className="text-oz-faint">#{activeCoreIndex}</span>}
        </span>
        <span className="hidden md:inline w-[12ch] h-[1lh] shrink-0 whitespace-nowrap text-oz-faint">
          {probe.metrics.lastLatencyMs !== null && isConnected && `RTT ${probe.metrics.lastLatencyMs.toFixed(1)}ms`}
        </span>
      </div>

      {/* Center: Live Telemetry / Stream Health / Fault Indicator */}
      <div className="hidden lg:flex flex-1 min-w-0 justify-end transform-gpu items-center gap-3 whitespace-nowrap">
        {activeFault.hasFault && (
          <button
            type="button"
            onClick={() => dockController.openOrFocusPanel('fault-inspector')}
            className="inline-flex items-center gap-1 text-oz-danger-text font-semibold hover:underline cursor-pointer"
          >
            <ShieldAlert className="w-3 h-3" />
            <span>{activeFault.exceptionName}</span>
          </button>
        )}

        {probexSession?.streaming && (
          <span className="inline-flex min-w-0 items-center gap-1 text-oz-accent-text" title={streamLabel}>
            <Radio className="w-3 h-3 shrink-0 animate-pulse" />
            <span className="truncate">{streamLabel}</span>
          </span>
        )}

        <ExecutionReadout />

      </div>

      {/* Right: ELF Arch + Perspective Pill */}
      <div className="flex items-center gap-2.5 shrink-0">
        {elf.fileSize > 0 && (
          <span className="hidden xl:inline text-oz-faint truncate max-w-[180px]" title={elf.fileName}>
            {elf.fileName} · {elf.header.machineName}
          </span>
        )}
        <span className="px-1.5 py-0.5 text-[10px] min-w-[19ch] text-center rounded bg-oz-surface border border-oz-border text-oz-accent-text">
          {perspectiveLabel}
        </span>
      </div>
    </footer>
  );
};

function ExecutionReadout() {
  const tr = useWorkspaceText();
  const elf = useFirmwareStore(s => s.elf);
  const coverageVersion = useDebugStore(s => s.coverageVersion);
  const coveragePct = useMemo(() => {
    void coverageVersion;
    if (elf.instructions.length === 0) return 0;
    return (telemetryBus.coverageMap.size / elf.instructions.length) * 100;
  }, [coverageVersion, elf.instructions]);

  return (
    <>
      <span className="inline-flex shrink-0 items-center gap-1 text-oz-faint"
        title={tr('停点 PC 覆盖率与命中计数，仅包括暂停和单步观测到的指令')}>
        <Activity className="w-3 h-3 text-oz-success-text" />
        Cov {elf.instructions.length ? coveragePct.toFixed(1) + '%' : '—'}
      </span>
    </>
  );
}
