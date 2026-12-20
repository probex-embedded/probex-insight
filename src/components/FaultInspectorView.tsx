// SPDX-License-Identifier: BSD-3-Clause
import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  Crosshair,
  Download,
  HardDrive,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import { Button } from '../ui';
import { useWorkspaceText } from '../i18n';
import {
  FaultDiagnosticReport,
  ParsedElfImage,
  RtosSnapshot,
} from '../types/debugger';
import {
  decodeRiscvFault,

  formatFaultReportMarkdown,
} from '../engine/faultEngine';

interface FaultInspectorViewProps {
  elf: ParsedElfImage;
  rtos: RtosSnapshot;
  liveFault: FaultDiagnosticReport;
  onReadFault:()=>void;
  onClearFault: () => void;
  onJumpToCode: (addr: number) => void;
  onJumpToMemory: (addr: number) => void;
}

function hex32(val: number | null): string {
  if (val === null) return 'N/A';
  return '0x' + (val >>> 0).toString(16).padStart(8, '0');
}

function parseHexInput(raw: string): number {
  const cleaned = raw.trim().replace(/^0x/i, '');
  if (!cleaned) return 0;
  const parsed = parseInt(cleaned, 16);
  return Number.isFinite(parsed) ? parsed >>> 0 : 0;
}

export const FaultInspectorView: React.FC<FaultInspectorViewProps> = ({
  elf,
  rtos,
  liveFault,
  onReadFault,
  onClearFault,
  onJumpToCode,
  onJumpToMemory,
}) => {
  const tr = useWorkspaceText();
  const [sourceMode, setSourceMode] = useState<'live' | 'manual'>('live');
  const [showOnlyActiveFlags, setShowOnlyActiveFlags] = useState(false);

  // Manual RISC-V hex fields
  const [rvDraft, setRvDraft] = useState({
    mcause: '0x00000005',
    mepc: '0x20000160',
    mtval: '0x00000024',
    mstatus: '0x80007880',
    mtvec: '0x20000000',
    ra: '0x20000088',
    sp: '0x80000f80',
  });

  const manualReport = useMemo<FaultDiagnosticReport>(() => {
    const ctx = { elf, rtos, capturedAtMs: 0 };
    return decodeRiscvFault(
        {
          mcause: parseHexInput(rvDraft.mcause),
          mepc: parseHexInput(rvDraft.mepc),
          mtval: parseHexInput(rvDraft.mtval),
          mstatus: parseHexInput(rvDraft.mstatus),
          mtvec: parseHexInput(rvDraft.mtvec),
          mie: 0x00000880,
          mip: 0x00000000,
          savedContext: {
            ra: parseHexInput(rvDraft.ra),
            sp: parseHexInput(rvDraft.sp),
            a0: 0,
            a1: 0,
            t0: parseHexInput(rvDraft.mtval),
            s0: 0,
          },
        },
        ctx
      );
  }, [elf, rtos, rvDraft]);

  const report = sourceMode === 'live' ? liveFault : manualReport;
  const activeFlagCount = report.flags.filter((f) => f.active).length;
  const visibleFlags = showOnlyActiveFlags
    ? report.flags.filter((f) => f.active)
    : report.flags;

  const handleExportReport = () => {
    const md = formatFaultReportMarkdown(report);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `probex-insight-fault-report-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-oz-canvas overflow-hidden">
      {/* Top Action & Mode Bar */}
      <div className="px-4 py-2 bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-1 bg-oz-canvas p-0.5 rounded border border-oz-border shrink-0">
            <button
              type="button"
              onClick={() => setSourceMode('live')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
                sourceMode === 'live'
                  ? 'bg-oz-elevated text-oz-accent-text'
                  : 'text-oz-muted hover:text-oz-text'
              }`}
            >
              {tr('实时目标捕获 (Live Target)')}
            </button>
            <button
              type="button"
              onClick={() => setSourceMode('manual')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer inline-flex items-center gap-1.5 ${
                sourceMode === 'manual'
                  ? 'bg-oz-elevated text-oz-accent-text'
                  : 'text-oz-muted hover:text-oz-text'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              {tr('离线 Hex 解码器')}
            </button>
          </div>

          <div className="text-xs font-mono text-oz-muted truncate">
            <span>{report.architecture === 'ARM_CORTEX_M' ? 'ARM Cortex-M Fault Analyzer' : 'RISC-V RV32 Trap Analyzer'}</span>
            <span className="mx-1.5" aria-hidden="true">·</span>
            <span className={report.hasFault ? 'text-oz-danger-text font-semibold' : 'text-oz-success-text'}>
              {report.hasFault ? `${report.exceptionName} (${report.exceptionCode})` : tr('Nominal · 无活跃异常')}
            </span>
            {report.secureFault && (
              <>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="text-oz-warning-text font-semibold">{report.secureFault.summary}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {sourceMode === 'live' && liveFault.hasFault && (
            <button
              type="button"
              onClick={onClearFault}
              className="h-7 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-oz-text bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong rounded transition-colors whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {tr('清除异常并恢复')}
            </button>
          )}
          <button
            type="button"
            onClick={handleExportReport}
            className="h-7 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-oz-accent-text bg-oz-accent-soft border border-oz-accent-border hover:opacity-90 rounded transition-colors whitespace-nowrap cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            {tr('导出诊断报告 (.md)')}
          </button>
        </div>
      </div>

      {sourceMode === 'live' ? (
        <div className="px-4 py-2 bg-oz-panel border-b border-oz-border flex items-center justify-between gap-3 shrink-0">
          <span className="text-xs text-oz-muted">
            {report.architecture === 'ARM_CORTEX_M'
              ? tr('连接目标并暂停 CPU 后，可即时读取异常状态寄存器（ARM CFSR/HFSR/SFSR/SFAR）。')
              : tr('连接目标并暂停 CPU 后，可即时读取异常状态寄存器（RISC-V mcause/mepc/mtval）。')}
          </span>
          <Button variant="accent" size="xs" onClick={onReadFault}>
            <RefreshCw className="w-3 h-3" />
            {tr('读取已暂停目标的异常寄存器')}
          </Button>
        </div>
      ) : (
        <div className="px-4 py-2.5 bg-oz-panel border-b border-oz-border space-y-2 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-oz-text">{tr('粘贴实机寄存器值即时解码:')}</span>
              <span className="text-oz-muted">RISC-V RV32</span>
            </div>
            <span className="text-[11px] text-oz-muted">
              {tr('输入十六进制值（如 0x02000000），下方原因分析与位域表将实时同步更新')}
            </span>
          </div>

            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-2">
              {(
                [
                  ['mcause', 'mcause'],
                  ['mepc', 'mepc'],
                  ['mtval', 'mtval'],
                  ['mstatus', 'mstatus'],
                  ['mtvec', 'mtvec'],
                  ['ra', 'ra'],
                  ['sp', 'sp'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex flex-col gap-0.5">
                  <span className="text-[10px] font-mono text-oz-faint">{label}</span>
                  <input
                    type="text"
                    value={rvDraft[key]}
                    onChange={(e) => setRvDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                    className="h-6 px-1.5 text-[11px] font-mono bg-oz-canvas text-oz-text border border-oz-border rounded focus:border-oz-accent focus:outline-none"
                  />
                </label>
              ))}
            </div>
        </div>
      )}

      {/* Main 12-Col Diagnostic Body */}
      <div className="flex-1 grid grid-cols-12 min-h-0 overflow-hidden">
        {/* Left 7 cols: Summary + Root Cause Diagnostics + Stacked Context */}
        <div className="col-span-12 lg:col-span-7 border-r border-oz-border overflow-y-auto p-4 space-y-4">
          {/* Exception Diagnostic Banner */}
          <div
            className={`p-3.5 rounded border ${
              report.hasFault
                ? 'bg-oz-danger-soft border-oz-danger-border'
                : 'bg-oz-surface border-oz-border'
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                {report.hasFault ? (
                  <AlertOctagon className="w-5 h-5 text-oz-danger-text shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle2 className="w-5 h-5 text-oz-success-text shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-oz-text">{report.exceptionName}</h2>
                    <span className="text-xs font-mono text-oz-muted">
                      {report.exceptionCode}
                      {report.escalatedFrom ? ` ${tr('· 升级自')} ${report.escalatedFrom}` : ''}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono tabular-nums text-oz-secondary">
                    <span>PC {hex32(report.faultPc)}</span>
                    {report.faultSymbol && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-oz-accent-text">{report.faultSymbol}</span>
                      </>
                    )}
                    {report.faultSource && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{report.faultSource}</span>
                      </>
                    )}
                    {report.activeTaskName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Task: {report.activeTaskName}</span>
                      </>
                    )}
                  </div>
                  {report.faultInstruction && (
                    <div className="mt-1.5 text-xs font-mono text-oz-text bg-oz-canvas/80 px-2 py-1 rounded border border-oz-border inline-block">
                      {report.faultInstruction}
                    </div>
                  )}
                </div>
              </div>

              {/* Jump Actions */}
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={report.faultPc === null}
                  onClick={() => report.faultPc !== null && onJumpToCode(report.faultPc)}
                  className="h-7 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-oz-text bg-oz-canvas hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                >
                  <Crosshair className="w-3.5 h-3.5 text-oz-accent-text" />
                  {tr('定位故障指令')}
                </button>
                {report.faultAddressValid && report.faultAddress !== null && (
                  <button
                    type="button"
                    onClick={() => onJumpToMemory(report.faultAddress!)}
                    className="h-7 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-oz-text bg-oz-canvas hover:bg-oz-elevated border border-oz-border-strong rounded cursor-pointer whitespace-nowrap"
                  >
                    <HardDrive className="w-3.5 h-3.5 text-oz-warning-text" />
                    {tr('查看')} {report.faultAddressLabel}
                  </button>
                )}
                <button
                  type="button"
                  disabled={report.stackPointer === null}
                  onClick={() => report.stackPointer !== null && onJumpToMemory(report.stackPointer)}
                  className="h-7 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-oz-secondary bg-oz-canvas hover:bg-oz-elevated border border-oz-border rounded cursor-pointer whitespace-nowrap"
                >
                  {tr('查看栈帧 SP')}
                </button>
              </div>
            </div>

            {report.excReturnDecoded && report.hasFault && (
              <div className="mt-2.5 pt-2 border-t border-oz-divider text-[11px] font-mono text-oz-secondary flex flex-wrap items-center gap-2">
                <span className="text-oz-faint">EXC_RETURN:</span>
                <span className="text-oz-text">{report.excReturnDecoded}</span>
                {report.stackOverflowSuspected && (
                  <span className="text-oz-danger-text font-semibold">{tr('· 检测到疑似栈溢出')}</span>
                )}
              </div>
            )}
          </div>

          {/* Probable Root Causes Section */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-oz-text flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4 text-oz-accent-text" />
                {tr('可能原因分析与排查建议')} ({report.rootCauses.length})
              </h3>
              <span className="text-[11px] text-oz-muted">
                {tr('基于硬件异常状态位、故障地址及 RTOS 栈边界推导')}
              </span>
            </div>

            {!report.hasFault ? (
              <div className="p-4 bg-oz-panel border border-oz-border rounded space-y-3">
                <p className="text-xs text-oz-secondary leading-relaxed">
                  {tr('尚未捕获异常。可暂停后读取目标寄存器，或切换至离线 Hex 解码器。')}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {report.rootCauses.map((rc, idx) => (
                  <div
                    key={rc.id}
                    className="p-3.5 bg-oz-panel border border-oz-border rounded space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[13px] font-semibold text-oz-text">
                        {idx + 1}. {rc.title}
                      </div>
                      <div className="text-[11px] font-mono text-oz-muted flex items-center gap-1.5">
                        <span>{rc.category}</span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={
                            rc.confidence === 'High'
                              ? 'text-oz-danger-text font-semibold'
                              : 'text-oz-warning-text font-semibold'
                          }
                        >
                          {rc.confidence === 'High'
                            ? tr('高置信度')
                            : rc.confidence === 'Medium'
                            ? tr('中置信度')
                            : tr('参考线索')}
                        </span>
                      </div>
                    </div>

                    <div className="text-[11px] font-mono text-oz-accent-text bg-oz-surface px-2 py-1 rounded border border-oz-divider">
                      {tr('依据:')} {rc.evidence}
                    </div>

                    <p className="text-xs text-oz-secondary leading-relaxed">{rc.explanation}</p>

                    <div className="pt-1 border-t border-oz-divider">
                      <div className="text-[11px] font-medium text-oz-muted mb-1">{tr('建议排查步骤')}</div>
                      <ol className="list-decimal list-inside space-y-1 text-xs text-oz-text">
                        {rc.remediation.map((step, sIdx) => (
                          <li key={sIdx} className="leading-relaxed">
                            {step}
                          </li>
                        ))}
                      </ol>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Hardware Stacked Frame / Saved Context Table */}
          <div className="bg-oz-panel border border-oz-border rounded overflow-hidden">
            <div className="px-3 py-2 bg-oz-surface border-b border-oz-border flex items-center justify-between">
              <span className="text-xs font-semibold text-oz-text">
                {report.armRegs
                  ? tr('异常硬件自动压栈现场 (Stacked Exception Frame)')
                  : tr('Trap 现场上下文寄存器 (Saved Machine Context)')}
              </span>
              <span className="text-[11px] font-mono text-oz-muted">
                SP = {hex32(report.stackPointer)}
              </span>
            </div>

            {report.armRegs && !report.armRegs.stackedFrame ? (
              <p className="p-3 text-oz-secondary">{tr('无法确认异常栈帧')}</p>
            ) : report.armRegs?.stackedFrame ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-oz-divider font-mono text-xs tabular-nums">
                {(
                  [
                    ['R0', report.armRegs.stackedFrame.r0, false],
                    ['R1', report.armRegs.stackedFrame.r1, false],
                    ['R2', report.armRegs.stackedFrame.r2, false],
                    ['R3', report.armRegs.stackedFrame.r3, false],
                    ['R12', report.armRegs.stackedFrame.r12, false],
                    ['LR (Return)', report.armRegs.stackedFrame.lr, true],
                    ['PC (Fault)', report.armRegs.stackedFrame.pc, true],
                    ['xPSR', report.armRegs.stackedFrame.xpsr, false],
                  ] as const
                ).map(([name, val, jumpCode]) => (
                  <div
                    key={name}
                    className="px-3 py-2 flex items-center justify-between gap-2 border-b border-oz-divider"
                  >
                    <span className="text-oz-muted text-[11px]">{name}</span>
                    {jumpCode ? (
                      <button
                        type="button"
                        onClick={() => onJumpToCode(val)}
                        className="text-oz-accent-text hover:underline cursor-pointer"
                      >
                        {hex32(val)}
                      </button>
                    ) : (
                      <span className="text-oz-text">{hex32(val)}</span>
                    )}
                  </div>
                ))}
              </div>
            ) : report.riscvRegs ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 font-mono text-xs tabular-nums">
                {(
                  [
                    ['mepc (Fault)', report.riscvRegs.mepc, 'code'],
                    ['mtval', report.riscvRegs.mtval, report.faultAddressValid ? 'mem' : 'none'],
                    ['ra (x1)', report.riscvRegs.savedContext.ra, 'code'],
                    ['sp (x2)', report.riscvRegs.savedContext.sp, 'mem'],
                    ['a0 (x10)', report.riscvRegs.savedContext.a0, 'none'],
                    ['a1 (x11)', report.riscvRegs.savedContext.a1, 'none'],
                    ['t0 (x5)', report.riscvRegs.savedContext.t0, 'none'],
                    ['s0 (x8)', report.riscvRegs.savedContext.s0, 'none'],
                  ] as const
                ).map(([name, val, action]) => (
                  <div
                    key={name}
                    className="px-3 py-2 flex items-center justify-between gap-2 border-b border-r border-oz-divider"
                  >
                    <span className="text-oz-muted text-[11px]">{name}</span>
                    {val === undefined ? '—' : action === 'code' ? (
                      <button
                        type="button"
                        onClick={() => onJumpToCode(val)}
                        className="text-oz-accent-text hover:underline cursor-pointer"
                      >
                        {hex32(val)}
                      </button>
                    ) : action === 'mem' ? (
                      <button
                        type="button"
                        onClick={() => onJumpToMemory(val)}
                        className="text-oz-warning-text hover:underline cursor-pointer"
                      >
                        {hex32(val)}
                      </button>
                    ) : (
                      <span className="text-oz-text">{hex32(val)}</span>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        {/* Right 5 cols: Raw Fault Registers + Bitfield Flag Matrix */}
        <div className="col-span-12 lg:col-span-5 flex flex-col min-h-0 overflow-hidden bg-oz-panel">
          {/* Raw Fault Registers Table */}
          <div className="border-b border-oz-border shrink-0">
            <div className="px-3 py-2 bg-oz-surface border-b border-oz-border flex items-center justify-between">
              <span className="text-xs font-semibold text-oz-text">
                {report.armRegs ? tr('SCB 硬件异常寄存器') : 'RISC-V Machine Trap CSRs'}
              </span>
              <span className="text-[11px] font-mono text-oz-muted">
                {report.armRegs ? '0xE000ED24–0xE000ED3C' : 'CSR 0x300–0x344'}
              </span>
            </div>
            <div className="grid grid-cols-2 divide-x divide-oz-divider font-mono text-xs tabular-nums">
              {(report.armRegs
                ? [
                    { name: 'HFSR', addr: '0xE000ED2C', val: report.armRegs.hfsr, active: report.armRegs.hfsr !== 0 },
                    { name: 'CFSR', addr: '0xE000ED28', val: report.armRegs.cfsr, active: report.armRegs.cfsr !== 0 },
                    { name: 'MMFAR', addr: '0xE000ED34', val: report.armRegs.mmfar, active: ((report.armRegs.cfsr >>> 7) & 1) === 1 },
                    { name: 'BFAR', addr: '0xE000ED38', val: report.armRegs.bfar, active: ((report.armRegs.cfsr >>> 15) & 1) === 1 },
                    { name: 'SHCSR', addr: '0xE000ED24', val: report.armRegs.shcsr, active: false },
                    { name: 'EXC_RET', addr: 'LR (IRQ)', val: report.armRegs.excReturn, active: report.hasFault },
                  ]
                : report.riscvRegs
                ? [
                    { name: 'mcause', addr: 'CSR 0x342', val: report.riscvRegs.mcause, active: report.riscvRegs.mcause !== 0 },
                    { name: 'mepc', addr: 'CSR 0x341', val: report.riscvRegs.mepc, active: report.hasFault },
                    { name: 'mtval', addr: 'CSR 0x343', val: report.riscvRegs.mtval, active: report.hasFault && report.riscvRegs.mtval !== 0 },
                    { name: 'mstatus', addr: 'CSR 0x300', val: report.riscvRegs.mstatus, active: false },
                    { name: 'mtvec', addr: 'CSR 0x305', val: report.riscvRegs.mtvec, active: false },
                    { name: 'mie / mip', addr: 'CSR 0x304', val: report.riscvRegs.mie, active: false },
                  ]
                : []
              ).map((reg) => (
                <div
                  key={reg.name}
                  className={`px-3 py-1.5 flex items-center justify-between gap-2 border-b border-oz-divider ${
                    reg.active ? 'bg-oz-danger-soft/60' : ''
                  }`}
                >
                  <div>
                    <div className="text-oz-text font-semibold text-[11px]">{reg.name}</div>
                    <div className="text-[10px] text-oz-faint">{reg.addr}</div>
                  </div>
                  <span
                    className={
                      reg.active ? 'text-oz-danger-text font-semibold' : 'text-oz-secondary'
                    }
                  >
                    {hex32(reg.val)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Decoded Bitfield Flags Matrix */}
          <div className="px-3 py-1.5 bg-oz-surface border-b border-oz-border flex items-center justify-between shrink-0">
            <span className="text-xs font-semibold text-oz-text">
              {tr('故障位域解码')} ({activeFlagCount} {tr('项置位')} / {report.flags.length})
            </span>
            <div className="flex items-center gap-1 bg-oz-canvas p-0.5 rounded border border-oz-border">
              <button
                type="button"
                onClick={() => setShowOnlyActiveFlags(false)}
                className={`px-2 py-0.5 text-[10px] rounded cursor-pointer ${
                  !showOnlyActiveFlags
                    ? 'bg-oz-elevated text-oz-accent-text'
                    : 'text-oz-muted hover:text-oz-text'
                }`}
              >
                {tr('全部位域')}
              </button>
              <button
                type="button"
                onClick={() => setShowOnlyActiveFlags(true)}
                className={`px-2 py-0.5 text-[10px] rounded cursor-pointer ${
                  showOnlyActiveFlags
                    ? 'bg-oz-elevated text-oz-accent-text'
                    : 'text-oz-muted hover:text-oz-text'
                }`}
              >
                {tr('仅置位')} ({activeFlagCount})
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto">
            {visibleFlags.length === 0 ? (
              <div className="p-4 text-xs text-oz-muted">
                {tr('当前无置位的硬件故障标志位。')}
              </div>
            ) : (
              <table className="w-full text-[11px] font-mono tabular-nums">
                <thead className="bg-oz-surface-alt text-[10px] text-oz-faint sticky top-0 border-b border-oz-border">
                  <tr>
                    <th className="py-1 px-2.5 text-left font-medium">Flag</th>
                    <th className="py-1 px-1.5 text-center font-medium w-10">Bit</th>
                    <th className="py-1 px-1.5 text-center font-medium w-12">State</th>
                    <th className="py-1 px-2 text-left font-medium">Hardware Meaning</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-oz-divider">
                  {visibleFlags.map((f) => (
                    <tr
                      key={f.id}
                      className={f.active ? 'bg-oz-danger-soft/75' : 'hover:bg-oz-surface'}
                    >
                      <td className="py-1.5 px-2.5 whitespace-nowrap">
                        <div
                          className={
                            f.active ? 'text-oz-danger-text font-semibold' : 'text-oz-text'
                          }
                        >
                          {f.name}
                        </div>
                        <div className="text-[10px] text-oz-faint">
                          {f.subGroup ? `${f.register}.${f.subGroup}` : f.register}
                        </div>
                      </td>
                      <td className="py-1.5 px-1.5 text-center text-oz-faint">{f.bit}</td>
                      <td className="py-1.5 px-1.5 text-center">
                        <span
                          className={
                            f.active
                              ? 'text-oz-danger-text font-semibold'
                              : 'text-oz-faint'
                          }
                        >
                          {f.active ? 'SET (1)' : '0'}
                        </span>
                      </td>
                      <td className="py-1.5 px-2 font-sans text-[11px] text-oz-secondary leading-snug">
                        {f.summary}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
