// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import { TargetPicker } from './TargetPicker';
import { supportedTarget } from '../engine/platform';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { targetProfile } from '../engine/targetProfile';
import { useDebugStore } from '../stores/useDebugStore';
import { useWorkspaceText } from '../i18n';
import { useLinkSettings } from './ConnectionSettings';
import { Button, Checkbox, Input, MiniSelect, Select } from '../ui';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Usb,
  Copy,
  Check,
  Download,
  Send,
  AlertTriangle,
  Cpu,
  Zap,
  Activity,
  Terminal,
  Play,
  Square,
  RotateCcw,
  StepForward,
  Pause,
  RefreshCw,
  HardDrive,
  FileUp,
  X,
  FileDown,
  Package,
  Server,
  Sliders,
  Trash2,
  Unlock,
} from 'lucide-react';
import { CmsisPackSummary, GpioPinState, ProbeConnectionState, TargetCoreSlot } from '../types/debugger';
import {
  LOCAL_GDB_BRIDGE_SCRIPT,
  PROBEX_LINUX_UDEV_RULES,
} from '../engine/probeBridge';
import { initPresets, InitScriptLineResult } from '../engine/initScriptRunner';
import {
  formatHzShort,
  PROBEX_TAURI_USB_RUST_TEMPLATE,
  PROBEX_USB_WS_DAEMON_TEMPLATE,
  PROBEX_V2_WIRE_HEADER_TEMPLATE,
  PROBEX_VOLTAGE_PRESET_LABELS,
  ProbeXDebugTransportKind,
  ProbeXTunnel,
  ProbeXVoltagePreset,
} from '../engine/probexProtocol';
import { ProbeXDiscoveredSession } from '../engine/probexClient';
import { FlashProgress, ParsedFlmAlgorithm } from '../engine/flashProgrammer';

export type ProbeXQuickAction =
  'halt' | 'resume' | 'step' | 'reset' | 'read-regs' | 'read-mem' | 'read-fault' | 'poll-rtt';

interface ProbeBridgeViewProps {
  probe: ProbeConnectionState;
  probexSession: ProbeXDiscoveredSession | null;
  targetArch: 'ARM_CORTEX_M' | 'RISCV_RV32' | 'OTHER';
  rttCtrlAddr: number;
  rttAutoDiscovered: boolean;
  wireCaptureEnabled: boolean;
  onUpdateRttCtrlAddr: (addr: number) => void;
  onToggleWireCapture: (enabled: boolean) => void;
  onAttachTransport: (kind: ProbeXDebugTransportKind, clockHz: number) => void;
  onReleaseTransport: () => void;
  onSetVoltagePreset: (preset: ProbeXVoltagePreset) => void;
  onTogglePeriodicStream: (enable: boolean, periodUs: number) => void;
  onRunQuickAction: (action: ProbeXQuickAction) => void;
  onSendRawFrame: (tunnelId: number, opcode: number, aux: number, payloadHex: string) => void;
  onClearPackets: () => void;
  flashProgress: FlashProgress | null;
  loadedFlm: ParsedFlmAlgorithm | null;
  isFlashing: boolean;
  firmwareName: string;
  downloadReady: boolean;
  downloadSummary: string;
  onFlashCurrentElf: (verify: boolean, resetAfter: boolean) => void;
  onFlashExternalFile: (file: File, baseAddr: number, verify: boolean, resetAfter: boolean) => void;
  onLoadFlmFile: (file: File) => void;
  onClearFlm: () => void;
  selectedChipId: string;
  onSelectChip: (chipId: string) => void;
  onConnectUnderReset: (kind: ProbeXDebugTransportKind, clockHz: number) => void;
  onExportDiagnostics: () => void;
  loadedPack: CmsisPackSummary | null;
  onLoadCmsisPack: (file: File) => void;
  coreSlots: TargetCoreSlot[];
  activeCoreIndex: number;
  onSelectCore: (apOrHart: number) => void;
  autoReconnect: boolean;
  onToggleAutoReconnect: () => void;
  gdbServerStatus: {
    running: boolean;
    port: number;
    clientConnected: boolean;
    packetsHandled: number;
    threadCount?: number;
  };
  onToggleGdbServer: (port: number) => void;
  onRunInitScript: (script: string) => Promise<InitScriptLineResult[]>;
  gpioPins: GpioPinState[];
  onToggleGpioPin: (pin: number) => void;
  builtinFlashDriverName: string | null;
  onMassEraseChip: () => void;
  onUnlockChipRdp: () => void;
}

type TemplateTab =
  | 'spec'
  | 'usb-daemon'
  | 'tauri-nusb'
  | 'wire-header'
  | 'udev-rules'
  | 'gdb-bridge';

const VOLTAGE_PRESETS: ProbeXVoltagePreset[] = [
  ProbeXVoltagePreset.V3_3,
  ProbeXVoltagePreset.V1_8,
  ProbeXVoltagePreset.V5_0,
  ProbeXVoltagePreset.V1_2,
  ProbeXVoltagePreset.V2_5,
  ProbeXVoltagePreset.Auto,
];

function HardwareTools({ title, children }: { title: string; children: () => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="px-4 py-2 text-xs font-medium text-oz-secondary hover:bg-oz-surface cursor-pointer">
        {title}
      </summary>
      {open && <div className="px-3 pb-3 space-y-3">{children()}</div>}
    </details>
  );
}

export const ProbeBridgeView: React.FC<ProbeBridgeViewProps> = ({
  probe,
  probexSession,
  targetArch,
  rttCtrlAddr,
  rttAutoDiscovered,
  wireCaptureEnabled,
  onUpdateRttCtrlAddr,
  onToggleWireCapture,
  onAttachTransport,
  onReleaseTransport,
  onSetVoltagePreset,
  onTogglePeriodicStream,
  onRunQuickAction,
  onSendRawFrame,
  onClearPackets,
  flashProgress,
  loadedFlm,
  isFlashing,
  firmwareName,
  downloadReady,
  downloadSummary,
  onFlashCurrentElf,
  onFlashExternalFile,
  onLoadFlmFile,
  onClearFlm,
  selectedChipId,
  onSelectChip,
  onConnectUnderReset,
  onExportDiagnostics,
  loadedPack,
  onLoadCmsisPack,
  coreSlots,
  activeCoreIndex,
  onSelectCore,
  autoReconnect,
  onToggleAutoReconnect,
  gdbServerStatus,
  onToggleGdbServer,
  onRunInitScript,
  gpioPins,
  onToggleGpioPin,
  builtinFlashDriverName,
  onMassEraseChip,
  onUnlockChipRdp,
}) => {
  const tr = useWorkspaceText();
  const selectedChip = useMemo(() => supportedTarget(selectedChipId), [selectedChipId]);
  const caps = deviceCapabilities(selectedChipId, probexSession, activeCoreIndex);
  const halted = useDebugStore(s => s.status === 'halted');
  const managedDownload = !!selectedChip && (!!caps.loader || !!targetProfile(selectedChipId).memory);
  const armFlash = probexSession?.activeTransport?.arch === 'ARM_CORTEX_M';
  const [streamPeriodUs, setStreamPeriodUs] = useState<number>(1000);
  const [templateTab, setTemplateTab] = useState<TemplateTab>('spec');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [rttAddrDraft, setRttAddrDraft] = useState<string>(
    '0x' + (rttCtrlAddr >>> 0).toString(16).padStart(8, '0'),
  );
  const [verifyAfterFlash, setVerifyAfterFlash] = useState(true);
  const [resetAfterFlash, setResetAfterFlash] = useState(true);
  const [binBaseAddrDraft, setBinBaseAddrDraft] = useState(
    () => '0x' + (selectedChip?.flashBase ?? 0x08000000).toString(16).padStart(8, '0'),
  );
  const flashFileInputRef = useRef<HTMLInputElement | null>(null);
  const flmFileInputRef = useRef<HTMLInputElement | null>(null);
  const packFileInputRef = useRef<HTMLInputElement | null>(null);
  const [gdbPortDraft, setGdbPortDraft] = useState<string>(String(gdbServerStatus.port || 3333));
  const arch = probexSession?.activeTransport?.arch;
  const presets = useMemo(() => initPresets(selectedChipId,arch), [selectedChipId, arch]);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [scriptDraft, setScriptDraft] = useState('');
  const [scriptResults, setScriptResults] = useState<InitScriptLineResult[]>([]);
  const [isRunningScript, setIsRunningScript] = useState(false);

  useEffect(() => {
    setSelectedPresetId('');
    setScriptDraft('');
    setScriptResults([]);
  }, [selectedChipId, arch]);

  const handleCopyVscodeLaunch = async () => {
    const port = Number.parseInt(gdbPortDraft, 10) || 3333;
    const launchConfig = JSON.stringify(
      {
        version: '0.2.0',
        configurations: [
          {
            name: 'ProbeX Insight · GDB RSP Attach',
            cwd: '${workspaceFolder}',
            program: '${workspaceFolder}/build/firmware.elf',
            request: 'launch',
            type: 'cppdbg',
            MIMode: 'gdb',
            miDebuggerPath: 'riscv-none-elf-gdb',
            miDebuggerServerAddress: `127.0.0.1:${port}`,
            launchCompleteCommand: 'None',
          },
        ],
      },
      null,
      2,
    );
    try {
      await navigator.clipboard.writeText(launchConfig);
      setCopiedKey('vscode-launch');
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const handleExecuteInitScript = async () => {
    setIsRunningScript(true);
    try {
      const results = await onRunInitScript(scriptDraft);
      setScriptResults(results);
    } finally {
      setIsRunningScript(false);
    }
  };

  useEffect(() => {
    setRttAddrDraft('0x' + (rttCtrlAddr >>> 0).toString(16).padStart(8, '0'));
  }, [rttCtrlAddr]);

  // Raw 8-byte V2.0 frame sender state
  const [rawTunnel, setRawTunnel] = useState<number>(ProbeXTunnel.Control);
  const [rawOpcode, setRawOpcode] = useState<string>('0x0B');
  const [rawAux, setRawAux] = useState<string>('0x00');
  const [rawPayloadHex, setRawPayloadHex] = useState<string>('');

  const { selectedKind, selectedFreqHz, choose, transports, freqChoices,
    activeTransportRecord, preselect, preference, connecting } = useLinkSettings();

  useEffect(() => {
    if (selectedChip) setBinBaseAddrDraft('0x' + selectedChip.flashBase.toString(16).padStart(8,'0'));
  }, [selectedChip]);

  const getTemplateContent = (tab: TemplateTab): { fileName: string; code: string } => {
    if (tab === 'usb-daemon') {
      return { fileName: 'probex-usb-daemon.mjs', code: PROBEX_USB_WS_DAEMON_TEMPLATE };
    }
    if (tab === 'tauri-nusb') {
      return { fileName: 'probex_v2_usb.rs', code: PROBEX_TAURI_USB_RUST_TEMPLATE };
    }
    if (tab === 'wire-header') {
      return { fileName: 'probex_v2_wire.h', code: PROBEX_V2_WIRE_HEADER_TEMPLATE };
    }
    if (tab === 'udev-rules') {
      return { fileName: '99-probex-usb.rules', code: PROBEX_LINUX_UDEV_RULES };
    }
    return { fileName: 'probex-bridge.mjs', code: LOCAL_GDB_BRIDGE_SCRIPT };
  };

  const handleCopyTemplate = async (tab: TemplateTab) => {
    const { code } = getTemplateContent(tab);
    try {
      await navigator.clipboard.writeText(code);
      setCopiedKey(tab);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const handleDownloadTemplate = (tab: TemplateTab) => {
    const { fileName, code } = getTemplateContent(tab);
    const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSubmitRawFrame = (e: React.FormEvent) => {
    e.preventDefault();
    const op = Number.parseInt(rawOpcode.trim(), 16);
    const aux = Number.parseInt(rawAux.trim(), 16);
    if (Number.isNaN(op)) return;
    onSendRawFrame(rawTunnel, op & 0xff, Number.isNaN(aux) ? 0 : aux & 0xff, rawPayloadHex);
  };

  const isConnected = probexSession !== null;
  const isAttached = probexSession?.activeTransport !== null && probexSession !== null;

  const active = probexSession?.activeTransport;
  const tunnels = probexSession?.tunnels.filter(t=>![ProbeXTunnel.ArmCoreSight,ProbeXTunnel.WchDirect].includes(t.tunnelId)) ?? [];
  const canAttach = !isFlashing && activeTransportRecord?.available && freqChoices.includes(selectedFreqHz);
  const unchanged = active?.kind === selectedKind && active.clockHz === selectedFreqHz;

  return (
    <div data-hardware-panel className="h-full w-full min-h-0 overflow-auto bg-oz-canvas p-4">
      <div className="max-w-[1000px] mx-auto space-y-3">
        <section className="bg-oz-panel border border-oz-border rounded px-4 py-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-oz-text">
              <Cpu className="w-4 h-4 text-oz-muted" />
              {tr("目标设置")}
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-oz-muted">
              <Usb className="w-3.5 h-3.5" />
              {probexSession ? (
                <>
                  <span>
                    {probexSession.firmware.profileName} · v{probexSession.firmware.version}
                  </span>
                  <span className="font-mono text-oz-secondary">
                    {active ? active.name + ' · ' + formatHzShort(active.clockHz) : tr("尚未连接目标")}
                  </span>
                </>
              ) : probe.status === 'connecting' ? (
                tr("正在连接 ProbeX…")
              ) : (
                tr("请在顶部工具栏选择并连接 ProbeX")
              )}
            </div>
          </div>
          <TargetPicker value={selectedChipId} disabled={isFlashing || connecting || !!probexSession} onChange={onSelectChip}/>
          <div className="flex flex-wrap items-end gap-3">
            {(probexSession || preselect) && (
              <>
                <label className="flex-1 basis-40 min-w-0 grid gap-1.5 text-xs text-oz-muted">
                  {tr("调试接口")}
                  <Select
                    className="w-full min-w-0"
                    value={selectedKind}
                    aria-label={tr("调试接口")} disabled={connecting || isFlashing || transports.length < 2}
                    onChange={e => choose(Number(e.target.value), selectedFreqHz)}
                  >
                    {!transports.length && <option>{tr("无可用接口")}</option>}
                    {transports.map((t) => (
                      <option key={t.kind} value={t.kind}>
                        {t.name}
                      </option>
                    ))}
                  </Select>
                </label>
                <label className="flex-1 basis-32 min-w-0 grid gap-1.5 text-xs text-oz-muted">
                  {tr("调试时钟")}
                  <Select
                    aria-label={tr("调试时钟频率")}
                    className="w-full min-w-0"
                    value={freqChoices.length > 0 ? selectedFreqHz : ''}
                    disabled={connecting || isFlashing || freqChoices.length === 0 || (!preselect && !activeTransportRecord?.available)}
                    onChange={e => choose(selectedKind, Number(e.target.value))}
                  >
                    {freqChoices.length === 0 && <option value="">{tr("调试时钟")}</option>}
                    {freqChoices.map((hz) => (
                      <option key={hz} value={hz}>
                        {formatHzShort(hz)}
                      </option>
                    ))}
                  </Select>
                </label>
                {probexSession && coreSlots.length > 1 && (
                  <label className="flex-1 basis-32 min-w-0 grid gap-1.5 text-xs text-oz-muted">
                    {tr("内核")}
                    <Select
                      className="w-full min-w-0"
                      aria-label={tr("选择调试内核")}
                      value={activeCoreIndex}
                      disabled={!caps.switchCore || isFlashing}
                      onChange={(e) => onSelectCore(Number(e.target.value))}
                    >
                      {coreSlots.map((slot) => (
                        <option key={slot.index} value={slot.apOrHart}>
                          {slot.label}
                        </option>
                      ))}
                    </Select>
                  </label>
                )}
                {preselect ? (
                  <span className="text-xs text-oz-muted leading-7">{preference ? tr("已记住 · 连接时校验") : tr("连接时校验")}</span>
                ) : (
                  <Button
                    variant="secondary"
                    disabled={!canAttach || unchanged}
                    onClick={() => onAttachTransport(selectedKind, selectedFreqHz)}
                  >
                    {active ? tr("应用设置") : tr("连接目标")}
                  </Button>
                )}
              </>
            )}
          </div>
          {selectedChip && (
            <div className="text-[11px] font-mono text-oz-muted break-words">
              {selectedChip.family} · Flash {selectedChip.flashSizeKB ? `${selectedChip.flashSizeKB} KB` : tr("外置")} · 0x
              {selectedChip.flashBase.toString(16).padStart(8, '0')}
              {selectedChip.connectUnderResetRecommended && ' ' + tr("· 建议在高级设置中使用复位下连接")}
            </div>
          )}
          {caps.attached && (
            <div data-device-capabilities className="text-[11px] text-oz-secondary break-words">
              {tr("可用功能")} · {[caps.runControl && tr("单步"), caps.reset && tr("复位"), caps.liveWatch && 'Live Watch',
                caps.progbuf && 'Progbuf', caps.periodic && tr("周期采样"), caps.gdb && 'GDB',
                caps.rttRead && 'RTT ↑', caps.rttWrite && 'RTT ↓', caps.systemView && 'SystemView',
                caps.rtos && 'RTOS ABI', caps.canDownload && (caps.loader ? 'XPI' : 'RAM'), caps.swo && 'SWO'].filter(Boolean).join(' · ') || '—'}
            </div>
          )}
        </section>
        {probe.errorMessage && (
          <div className="px-3.5 py-2.5 text-xs font-mono text-oz-warning-text bg-oz-warning-soft border border-oz-warning-border rounded flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{probe.errorMessage}</span>
          </div>
        )}
        {(managedDownload || armFlash) && <div className="bg-oz-panel border border-oz-border rounded px-4 py-3 space-y-3">
          <input
            ref={flashFileInputRef}
            type="file"
            accept=".hex,.bin"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                const parsedBase = Number.parseInt(binBaseAddrDraft.trim().replace(/^0x/i, ''), 16);
                onFlashExternalFile(
                  f,
                  Number.isNaN(parsedBase) ? 0x08000000 : parsedBase >>> 0,
                  verifyAfterFlash,
                  resetAfterFlash,
                );
              }
              e.target.value = '';
            }}
          />
          {armFlash && <input
            ref={flmFileInputRef}
            type="file"
            accept=".flm,.FLM,.elf"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onLoadFlmFile(f);
              e.target.value = '';
            }}
          />}

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-oz-divider pb-2">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-oz-muted" />
              <h2 className="text-sm font-semibold text-oz-text">{tr("固件下载")}</h2>
            </div>
            <div className="flex items-center gap-3 text-[11px] font-mono text-oz-secondary">
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <Checkbox
                  checked={managedDownload || verifyAfterFlash}
                  disabled={managedDownload}
                  onChange={(e) => setVerifyAfterFlash(e.target.checked)}
                />
                {tr("回读校验")}
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <Checkbox
                  checked={managedDownload || resetAfterFlash}
                  disabled={managedDownload}
                  onChange={(e) => setResetAfterFlash(e.target.checked)}
                />
                {managedDownload ? tr("下载后暂停") : tr("烧录后复位并暂停")}
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-0 basis-52">
              <div className="text-xs font-mono text-oz-text truncate" title={firmwareName}>
                {firmwareName || tr("请在顶部工具栏打开 ELF")}
              </div>
              {managedDownload && active && !caps.canDownload ? <div className="text-xs text-oz-muted">{tr("下载需要复位和 FENCE.I 支持，请选择核 0 并停止采样")}</div> : downloadSummary && (
                <div className="mt-1 text-xs text-oz-muted break-words">{downloadSummary}</div>
              )}
            </div>
            <Button
              variant="primary"
              disabled={!caps.canDownload || !downloadReady || isFlashing}
              onClick={() => onFlashCurrentElf(verifyAfterFlash, resetAfterFlash)}
            >
              <Zap className="w-3.5 h-3.5" />
              {isFlashing ? tr("下载中...") : tr("下载并调试")}
            </Button>
          </div>
          {flashProgress && flashProgress.stage !== 'idle' && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                <span
                  className={
                    flashProgress.stage === 'error'
                      ? 'text-oz-danger-text'
                      : flashProgress.stage === 'done'
                        ? 'text-oz-success-text'
                        : 'text-oz-accent-text'
                  }
                >
                  {flashProgress.message}
                </span>
                <span className="text-oz-muted shrink-0 ml-2">
                  {flashProgress.percent}%
                  {flashProgress.speedKBps > 0 ? ` · ${flashProgress.speedKBps.toFixed(1)} KB/s` : ''}
                </span>
              </div>
              <div className="h-1.5 w-full bg-oz-canvas border border-oz-border rounded-xs overflow-hidden">
                <div
                  className={`h-full transition-all duration-150 ${
                    flashProgress.stage === 'error'
                      ? 'bg-oz-danger'
                      : flashProgress.stage === 'done'
                        ? 'bg-oz-success'
                        : 'bg-oz-accent'
                  }`}
                  style={{ width: `${Math.max(2, Math.min(100, flashProgress.percent))}%` }}
                />
              </div>
            </div>
          )}
        </div>}

        <div className="rounded border border-oz-border bg-oz-panel divide-y divide-oz-divider">
          <HardwareTools title={tr("高级设置 · 重连与调试器诊断")}>
            {() => (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-2 text-xs text-oz-secondary cursor-pointer">
                    <Checkbox checked={autoReconnect} onChange={onToggleAutoReconnect} />
                    {tr("断线自动重连")}
                  </label>
                  {probexSession && (
                    <>
                      <Button
                        variant="secondary"
                        disabled={!canAttach}
                        onClick={() => onConnectUnderReset(selectedKind, selectedFreqHz)}
                      >
                        {tr("复位下连接")}
                      </Button>
                      {active && (
                        <Button
                          variant="secondary"
                          disabled={isFlashing}
                          onClick={onReleaseTransport}
                        >
                          {tr("释放目标")}
                        </Button>
                      )}
                    </>
                  )}
                  <Button
                    variant="secondary"
                    mono
                    onClick={onExportDiagnostics}
                    title={tr("导出调试器连接状态、协商会话与最近 200 帧协议诊断包 (.json)")}
                  >
                    <FileDown className="w-3.5 h-3.5" />
                    {tr("导出诊断包")}
                  </Button>
                </div>
                {probexSession && (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                    {/* Probe Identity & Discovered Tunnels (7 cols) */}
                    <div className="lg:col-span-7 bg-oz-panel border border-oz-border rounded p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-oz-divider pb-2">
                        <h2 className="font-display text-xs font-semibold text-oz-text">
                          {tr("已协商会话（Control 0x01 HELLO / 0x02 ENUM_TUNNELS / 0x0B FIRMWARE）")}
                        </h2>
                        <span className="text-[11px] font-mono text-oz-accent-text tabular-nums">
                          v{probexSession.hello.major}.{probexSession.hello.minor} · nonce 0x
                          {probexSession.hello.nonce.toString(16).padStart(8, '0')} ·{' '}
                          {(probexSession.hello.timebaseHz / 1e6).toFixed(0)} MHz
                        </span>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono">
                        <div>
                          <div className="text-[10px] text-oz-faint">Board Profile</div>
                          <div className="text-oz-text font-semibold mt-0.5">
                            {probexSession.firmware.profileName}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-oz-faint">Firmware / SHA</div>
                          <div className="text-oz-text mt-0.5 truncate">
                            {probexSession.firmware.version} ({probexSession.firmware.gitSha})
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-oz-faint">Max Payload / Queue</div>
                          <div className="text-oz-text tabular-nums mt-0.5">
                            {probexSession.limits.reqMax} B · Q={probexSession.limits.recommendedQueueDepth}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-oz-faint">HW Rev</div>
                          <div className="text-oz-text tabular-nums mt-0.5">
                            {probexSession.firmware.hwVersion ?? 'N/A'}
                          </div>
                        </div>
                      </div>

                      <div className="pt-2 border-t border-oz-divider">
                        <div className="text-[10px] font-mono text-oz-faint mb-1.5">
                          {tr("已发现通道（")}{tunnels.length} {tr("个 Tunnel）")}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-mono text-oz-secondary">
                          {tunnels.map((t) => (
                            <span key={t.tunnelId} className="whitespace-nowrap">
                              <span className="text-oz-accent-text">
                                0x{t.tunnelId.toString(16).padStart(2, '0')}
                              </span>{' '}
                              {t.name}{' '}
                              <span className="text-oz-faint">
                                v{t.major}.{t.minor}
                              </span>
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Electrical / VTref (0x27) Panel (5 cols) */}
                    <div className="lg:col-span-5 bg-oz-panel border border-oz-border rounded p-4 space-y-3">
                      <div className="flex items-center justify-between gap-2 border-b border-oz-divider pb-2">
                        <h2 className="font-display text-xs font-semibold text-oz-text">
                          {tr("电气与目标参考电平（Control 0x27 ELECTRICAL）")}
                        </h2>
                        {probexSession.electricalStatus && (
                          <span className="text-xs font-mono tabular-nums text-oz-success-text">
                            VTref {(probexSession.electricalStatus.vrefMv / 1000).toFixed(2)}V · IO{' '}
                            {(probexSession.electricalStatus.ioMv / 1000).toFixed(2)}V
                          </span>
                        )}
                      </div>

                      {probexSession.electricalStatus ? (
                        <>
                          <div className="grid grid-cols-3 gap-1.5">
                            {VOLTAGE_PRESETS.map((preset) => {
                              const active = probexSession.electricalStatus?.preset === preset;
                              const supported =
                                !probexSession.electricalCaps ||
                                ((probexSession.electricalCaps.presetMask >>> preset) & 1) !== 0;
                              return (
                                <button
                                  key={preset}
                                  type="button"
                                  disabled={!supported}
                                  onClick={() => onSetVoltagePreset(preset)}
                                  className={`h-7 px-2 text-[11px] font-mono rounded border cursor-pointer disabled:opacity-40 whitespace-nowrap ${
                                    active
                                      ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border font-semibold'
                                      : 'bg-oz-surface text-oz-secondary border-oz-border hover:text-oz-text'
                                  }`}
                                >
                                  {PROBEX_VOLTAGE_PRESET_LABELS[preset]}
                                </button>
                              );
                            })}
                          </div>
                          <div className="text-[11px] font-mono text-oz-muted">
                            {tr("范围:")} {((probexSession.electricalCaps?.minVrefMv ?? 1200) / 1000).toFixed(1)}V –{' '}
                            {((probexSession.electricalCaps?.maxVrefMv ?? 5000) / 1000).toFixed(1)}{tr("V · 切换电平档位将实时下发 subcmd 0x02")}
                          </div>
                        </>
                      ) : (
                        <div className="text-xs text-oz-muted">
                          {tr("该调试器未上报电气状态。")}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </HardwareTools>
          {(managedDownload || armFlash) && <HardwareTools title={tr("其他烧录选项 · HEX、BIN")}>
            {() => (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!(caps.canDownload || armFlash) || isFlashing}
                  onClick={() => flashFileInputRef.current?.click()}
                  className="h-7 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-oz-text bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong rounded cursor-pointer disabled:opacity-45 whitespace-nowrap"
                >
                  <FileUp className="w-3.5 h-3.5 text-oz-accent-text" />
                  {tr("写入 HEX / BIN")}
                </button>

                <div className="flex items-center gap-1 text-[11px] font-mono">
                  <span className="text-oz-faint">{tr("BIN 基址")}</span>
                  <input
                    type="text"
                    value={binBaseAddrDraft}
                    onChange={(e) => setBinBaseAddrDraft(e.target.value)}
                    className="w-24 h-7 px-1.5 bg-oz-canvas text-oz-text border border-oz-border rounded"
                  />
                </div>
                {armFlash && <>
                <input
                  ref={packFileInputRef}
                  type="file"
                  accept=".pack,.zip"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onLoadCmsisPack(f);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => packFileInputRef.current?.click()}
                  title={tr("一键导入 ARM CMSIS-Pack (.pack / .zip)，自动提取 .pdsc、.svd 外设定义与 .flm Flash 算法")}
                  className={`h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-mono border rounded cursor-pointer whitespace-nowrap ${
                    loadedPack
                      ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                      : 'text-oz-secondary hover:text-oz-text bg-oz-surface hover:bg-oz-elevated border-oz-border'
                  }`}
                >
                  <Package className="w-3.5 h-3.5" />
                  {loadedPack
                    ? `${loadedPack.packName} v${loadedPack.version} (${loadedPack.svdPeripheralsCount} SVD${loadedPack.flmFileName ? ' · FLM' : ''})`
                    : tr("导入 CMSIS .pack")}
                </button>
                {!managedDownload && (
                  <>
                    {loadedFlm ? (
                      <div className="inline-flex items-center gap-1.5 px-2 py-1 bg-oz-accent-soft border border-oz-accent-border rounded text-[11px] font-mono text-oz-accent-text">
                        <span>
                          FLM: {loadedFlm.deviceName} · Page {loadedFlm.szPage}B ·{' '}
                          {loadedFlm.codeBlob.byteLength}B
                        </span>
                        <button
                          type="button"
                          onClick={onClearFlm}
                          title={tr("卸载 .FLM 算法")}
                          className="hover:text-oz-danger-text cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ) : (
                      <>
                        {builtinFlashDriverName && (
                          <span
                            title={tr("未加载外部 .FLM 时自动使用内置芯片 Flash 寄存器序列解锁并烧录")}
                            className="h-7 px-2 inline-flex items-center text-[11px] font-mono text-oz-success-text bg-oz-success-soft border border-oz-success-border rounded whitespace-nowrap"
                          >
                            {tr("内置驱动:")} {builtinFlashDriverName}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => flmFileInputRef.current?.click()}
                          className="h-7 px-2.5 inline-flex items-center gap-1.5 text-xs text-oz-secondary hover:text-oz-text bg-oz-surface border border-oz-border rounded cursor-pointer whitespace-nowrap"
                        >
                          <FileUp className="w-3.5 h-3.5" />
                          {tr("加载 CMSIS .FLM 算法")}
                        </button>
                      </>
                    )}
                  </>
                )}
                {armFlash && builtinFlashDriverName && (
                  <>
                    <button
                      type="button"
                      disabled={!isAttached || isFlashing || !armFlash || !builtinFlashDriverName}
                      onClick={onMassEraseChip}
                      title={tr("调用芯片原生 Flash 控制器执行全片擦除 (MER / ERASEALL)")}
                      className="h-7 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-oz-warning-text bg-oz-warning-soft hover:opacity-90 border border-oz-warning-border rounded cursor-pointer disabled:opacity-45 whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {tr("整片擦除")}
                    </button>

                    <button
                      type="button"
                      disabled={!isAttached || isFlashing || !armFlash || !builtinFlashDriverName}
                      onClick={onUnlockChipRdp}
                      title={tr("修改 Option Bytes 解除芯片读保护 (RDP Level 1 → Level 0，将触发自动全片擦除)")}
                      className="h-7 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-oz-danger-text bg-oz-danger-soft hover:opacity-90 border border-oz-danger-border rounded cursor-pointer disabled:opacity-45 whitespace-nowrap"
                    >
                      <Unlock className="w-3.5 h-3.5" />
                      {tr("解除读保护 (RDP)")}
                    </button>
                  </>
                )}
                </>}
              </div>
            )}
          </HardwareTools>}
          <HardwareTools title={tr("GDB 服务、初始化脚本与 GPIO")}>
            {() => (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                {/* Col 1: Built-in GDB RSP TCP Server (4 cols) */}
                <div className="lg:col-span-4 bg-oz-panel border border-oz-border rounded p-4 flex flex-col justify-between gap-3">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 border-b border-oz-divider pb-2">
                      <div className="flex items-center gap-1.5">
                        <Server className="w-3.5 h-3.5 text-oz-accent-text" />
                        <h2 className="font-display text-xs font-semibold text-oz-text">
                          {tr("内置 GDB RSP Server")}
                        </h2>
                      </div>
                      <span
                        className={`text-[10px] font-mono ${
                          gdbServerStatus.running ? 'text-oz-success-text' : 'text-oz-faint'
                        }`}
                      >
                        {gdbServerStatus.running ? `LISTENING :${gdbServerStatus.port}` : 'IDLE'}
                      </span>
                    </div>
                    <p className="text-[11px] text-oz-muted leading-relaxed">
                      {tr("实验性本机 GDB 服务。请先连接目标并暂停。仅支持调试，Flash 下载请使用工作台。")}
                    </p>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-mono text-oz-faint">127.0.0.1:</span>
                      <Input
                        type="text"
                        aria-label="GDB port"
                        value={gdbPortDraft}
                        onChange={(e) => setGdbPortDraft(e.target.value)}
                        disabled={gdbServerStatus.running}
                        className="w-20"
                      />
                      <Button
                        variant={gdbServerStatus.running ? 'danger' : 'primary'}
                        disabled={!gdbServerStatus.running && (!caps.gdb || !halted || isFlashing)}
                        onClick={() => onToggleGdbServer(Number.parseInt(gdbPortDraft, 10) || 3333)}
                      >
                        {gdbServerStatus.running ? tr("停止服务") : tr("启动 GDB Server")}
                      </Button>
                    </div>
                    <div className="text-[11px] font-mono text-oz-muted tabular-nums">
                      {tr("状态:")} {gdbServerStatus.clientConnected ? tr("IDE 已附着") : tr("等待 IDE 连接")} {tr("· 已处理")}{' '}
                      {gdbServerStatus.packetsHandled} {tr("帧 RSP")}
                      {(gdbServerStatus.threadCount ?? 0) > 0 && (
                        <>
                          {' '}
                          {tr("· 已导出")} {gdbServerStatus.threadCount} {tr("个 RTOS 线程")}
                        </>
                      )}
                    </div>
                  </div>

                  <Button
                    variant="secondary"
                    mono
                    onClick={asyncCallback(handleCopyVscodeLaunch)}
                    className="w-full"
                  >
                    {copiedKey === 'vscode-launch' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-oz-success-text" />
                        {tr("已复制 VS Code launch.json")}
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        {tr("复制 VS Code RISC-V launch.json")}
                      </>
                    )}
                  </Button>
                </div>

                {/* Col 2: Target Init Script Runner (5 cols) */}
                <div className="lg:col-span-5 bg-oz-panel border border-oz-border rounded p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-oz-divider pb-2">
                    <div className="flex items-center gap-1.5">
                      <Terminal className="w-3.5 h-3.5 text-oz-accent-text" />
                      <h2 className="font-display text-xs font-semibold text-oz-text">
                        {tr("Target Init Script（芯片初始化脚本）")}
                      </h2>
                    </div>
                    <MiniSelect
                      aria-label={tr("选择目标初始化脚本模板")}
                      value={selectedPresetId}
                      onChange={(e) => {
                        const id = e.target.value;
                        setSelectedPresetId(id);
                        const found = presets.find((p) => p.id === id);
                        setScriptDraft(found?.script ?? '');
                      }}
                      className="max-w-[210px]"
                    >
                      <option value="">—</option>
                      {presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </MiniSelect>
                  </div>

                  <textarea
                    value={scriptDraft}
                    onChange={(e) => setScriptDraft(e.target.value)}
                    rows={4}
                    spellCheck={false}
                    className="w-full p-2 text-[11px] leading-relaxed font-mono bg-oz-canvas text-oz-text border border-oz-border rounded resize-none"
                  />

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-mono text-oz-faint">
                      {tr("支持 read32 / write32 / setbits32 / clearbits32 / delay / halt / reset / core")}{caps.swo && ' / swo'}
                    </span>
                    <Button
                      variant="primary"
                      disabled={isRunningScript || !scriptDraft.trim() || !isAttached}
                      onClick={asyncCallback(handleExecuteInitScript)}
                    >
                      <Play className="w-3 h-3" />
                      {isRunningScript ? tr("执行中...") : tr("执行初始化脚本")}
                    </Button>
                  </div>

                  {scriptResults.length > 0 && (
                    <div className="max-h-24 overflow-y-auto bg-oz-canvas border border-oz-divider rounded p-1.5 space-y-0.5 text-[10px] font-mono">
                      {scriptResults.map((r) => (
                        <div
                          key={`${r.lineNo}-${r.command}`}
                          className={r.ok ? 'text-oz-success-text' : 'text-oz-danger-text'}
                        >
                          L{r.lineNo}: {r.output}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Col 3: ProbeX GPIO Tunnel (0x12) Control (3 cols) */}
                <div className="lg:col-span-3 bg-oz-panel border border-oz-border rounded p-4 flex flex-col justify-between gap-3">
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 border-b border-oz-divider pb-2">
                      <div className="flex items-center gap-1.5">
                        <Sliders className="w-3.5 h-3.5 text-oz-accent-text" />
                        <h2 className="font-display text-xs font-semibold text-oz-text">{tr("GPIO 隧道 (0x12)")}</h2>
                      </div>
                      <span className="text-[10px] font-mono text-oz-faint">{tr("实时拉高/拉低")}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {gpioPins.map((g) => (
                        <button
                          key={g.pin}
                          type="button"
                          onClick={() => onToggleGpioPin(g.pin)}
                          className={`p-2 text-left rounded border cursor-pointer transition-colors ${
                            g.high
                              ? 'bg-oz-success-soft border-oz-success-border text-oz-success-text'
                              : 'bg-oz-surface border-oz-border text-oz-secondary hover:text-oz-text'
                          }`}
                        >
                          <div className="flex items-center justify-between text-[11px] font-mono font-semibold">
                            <span>{g.name}</span>
                            <span>P{g.pin}</span>
                          </div>
                          <div className="text-[10px] font-mono mt-0.5 opacity-85">
                            {g.high ? 'HIGH (3.3V)' : 'LOW (0V)'}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="text-[10px] font-mono text-oz-faint leading-relaxed">
                    {tr("常用于远程控制板卡 nRST 硬件复位、BOOT0 进 Bootloader 或电源使能上下电。")}
                  </div>
                </div>
              </div>
            )}
          </HardwareTools>
          <HardwareTools title={tr("调试操作与协议监视")}>
            {() => (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                {/* Left 5 cols: Operations & Raw Frame Console */}
                <div className="lg:col-span-5 bg-oz-panel border border-oz-border rounded p-4 space-y-4">
                  {/* Target Control & Inspection */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h3 className="font-display text-xs font-semibold text-oz-text">
                        {tr("目标控制与读写原语（Native Debug / Batch / Fault）")}
                      </h3>
                      <span className="text-[11px] font-mono tabular-nums text-oz-muted">
                        TX {probe.metrics.rpcTx} · RX {probe.metrics.rpcRx}
                        {probe.metrics.lastLatencyMs !== null
                          ? ` · ${probe.metrics.lastLatencyMs.toFixed(1)}ms`
                          : ''}
                      </span>
                    </div>

                    <div className="grid grid-cols-4 gap-1.5">
                      <button
                        type="button"
                        disabled={!caps.runControl || isFlashing}
                        onClick={() => onRunQuickAction('halt')}
                        className="h-7 px-2 inline-flex items-center justify-center gap-1 text-[11px] font-mono bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        <Pause className="w-3 h-3 text-oz-warning-text" />
                        Halt
                      </button>
                      <button
                        type="button"
                        disabled={!caps.runControl || isFlashing}
                        onClick={() => onRunQuickAction('resume')}
                        className="h-7 px-2 inline-flex items-center justify-center gap-1 text-[11px] font-mono bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        <Play className="w-3 h-3 text-oz-success-text" />
                        Resume
                      </button>
                      <button
                        type="button"
                        disabled={!caps.runControl || isFlashing}
                        onClick={() => onRunQuickAction('step')}
                        className="h-7 px-2 inline-flex items-center justify-center gap-1 text-[11px] font-mono bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        <StepForward className="w-3 h-3 text-oz-accent-text" />
                        Step
                      </button>
                      <button
                        type="button"
                        disabled={!caps.reset || isFlashing}
                        onClick={() => onRunQuickAction('reset')}
                        className="h-7 px-2 inline-flex items-center justify-center gap-1 text-[11px] font-mono bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        <RotateCcw className="w-3 h-3 text-oz-danger-text" />
                        Reset
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                      <button
                        type="button"
                        disabled={!isAttached}
                        onClick={() => onRunQuickAction('read-regs')}
                        className="h-7 px-2 text-[11px] font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        {tr("读核心寄存器 (0x09 / 0x1C)")}
                      </button>
                      <button
                        type="button"
                        disabled={!isAttached}
                        onClick={() => onRunQuickAction('read-mem')}
                        className="h-7 px-2 text-[11px] font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        {tr("读 64B SRAM (0x03 / 0x12)")}
                      </button>
                      <button
                        type="button"
                        disabled={!isAttached}
                        onClick={() => onRunQuickAction('read-fault')}
                        className="h-7 px-2 text-[11px] font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        {tr("采集故障寄存器 (SCB / CSR)")}
                      </button>
                      <button
                        type="button"
                        disabled={!caps.rttRead}
                        onClick={() => onRunQuickAction('poll-rtt')}
                        className="h-7 px-2 text-[11px] font-mono text-oz-text bg-oz-surface hover:bg-oz-elevated border border-oz-border rounded cursor-pointer disabled:opacity-45"
                      >
                        {tr("拉取 RTT 上行 (0x08 / 0x31)")}
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5 pt-1 text-[11px] font-mono">
                      <span className="text-oz-muted whitespace-nowrap shrink-0">_SEGGER_RTT:</span>
                      <input
                        type="text"
                        value={rttAddrDraft}
                        onChange={(e) => setRttAddrDraft(e.target.value)}
                        onBlur={() => {
                          const parsed = parseInt(rttAddrDraft.trim().replace(/^0x/i, ''), 16);
                          if (!Number.isNaN(parsed) && parsed > 0) onUpdateRttCtrlAddr(parsed >>> 0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            const parsed = parseInt(rttAddrDraft.trim().replace(/^0x/i, ''), 16);
                            if (!Number.isNaN(parsed) && parsed > 0) onUpdateRttCtrlAddr(parsed >>> 0);
                          }
                        }}
                        className="w-28 h-6 px-1.5 bg-oz-canvas text-oz-text border border-oz-border rounded"
                      />
                      <span
                        className={`text-[10px] truncate ${
                          rttAutoDiscovered ? 'text-oz-success-text' : 'text-oz-faint'
                        }`}
                      >
                        {rttAutoDiscovered ? tr("已从 ELF 符号表自动识别") : tr("默认地址（可手动修改）")}
                      </span>
                    </div>
                  </div>

                  {/* Hardware Periodic Stream -> SignalWave Oscilloscope */}
                  <div className="space-y-2 pt-3 border-t border-oz-divider">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-display text-xs font-semibold text-oz-text flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-oz-accent-text" />
                        {tr("硬件周期采样流（RV32 0x2D → SignalWave）")}
                      </h3>
                      <span className="text-[11px] font-mono tabular-nums text-oz-accent-text">
                        {probexSession?.streamSamplesRx ?? 0} pts
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={streamPeriodUs}
                        onChange={(e) => setStreamPeriodUs(Number(e.target.value))}
                        aria-label={tr("采样周期")}
                        className="h-7 px-2 text-xs font-mono bg-oz-canvas text-oz-text border border-oz-border rounded"
                      >
                        <option value={250}>250 µs (4 kHz)</option>
                        <option value={500}>500 µs (2 kHz)</option>
                        <option value={1000}>1000 µs (1 kHz)</option>
                        <option value={2000}>2000 µs (500 Hz)</option>
                      </select>
                      {probexSession?.streaming ? (
                        <button
                          type="button"
                          onClick={() => onTogglePeriodicStream(false, streamPeriodUs)}
                          className="flex-1 h-7 px-2.5 inline-flex items-center justify-center gap-1.5 text-xs font-medium text-oz-danger-text bg-oz-danger-soft border border-oz-danger-border rounded cursor-pointer whitespace-nowrap"
                        >
                          <Square className="w-3 h-3" />
                          {tr("停止连续流 (0x0F空帧 / 0x16)")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!caps.periodic || isFlashing}
                          onClick={() => onTogglePeriodicStream(true, streamPeriodUs)}
                          className="flex-1 h-7 px-2.5 inline-flex items-center justify-center gap-1.5 text-xs font-medium text-oz-on-accent bg-oz-accent hover:bg-oz-accent-hover rounded cursor-pointer disabled:opacity-45 whitespace-nowrap"
                        >
                          <Play className="w-3 h-3" />
                          {tr("启动连续周期采样流")}
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] text-oz-muted leading-relaxed">
                      {tr("将自动采集当前 Watch 列表中的变量地址，收到的")}{' '}
                      <code className="font-mono text-oz-secondary">STREAM|MORE (0x0B)</code>{' '}
                      {tr("硬件时间戳帧会直接绘制到 SignalWave 实时示波器。")}
                    </p>
                  </div>

                  {/* Raw 8B-Header V2.0 Frame Injector */}
                  <div className="space-y-2 pt-3 border-t border-oz-divider">
                    <h3 className="font-display text-xs font-semibold text-oz-text flex items-center gap-1.5">
                      <Terminal className="w-3.5 h-3.5 text-oz-secondary" />
                      {tr("自定义 ProbeX V2.0 原始帧发送器")}
                    </h3>
                    <form onSubmit={handleSubmitRawFrame} className="space-y-1.5">
                      <div className="grid grid-cols-12 gap-1.5">
                        <select
                          value={rawTunnel}
                          onChange={(e) => setRawTunnel(Number(e.target.value))}
                          className="col-span-5 h-7 px-1.5 text-[11px] font-mono bg-oz-canvas text-oz-text border border-oz-border rounded"
                        >
                          <option value={ProbeXTunnel.Control}>0x00 Control</option>
                          <option value={ProbeXTunnel.RiscvDebug}>0x01 RISC-V</option>
                          <option value={ProbeXTunnel.RawJtag}>0x02 Raw JTAG</option>
                          <option value={ProbeXTunnel.Spi}>0x11 SPI</option>
                          <option value={ProbeXTunnel.Gpio}>0x12 GPIO</option>
                        </select>
                        <input
                          type="text"
                          value={rawOpcode}
                          onChange={(e) => setRawOpcode(e.target.value)}
                          placeholder="op 0x0B"
                          className="col-span-4 h-7 px-2 text-[11px] font-mono bg-oz-canvas text-oz-text border border-oz-border rounded"
                        />
                        <input
                          type="text"
                          value={rawAux}
                          onChange={(e) => setRawAux(e.target.value)}
                          placeholder="aux 0x00"
                          className="col-span-3 h-7 px-2 text-[11px] font-mono bg-oz-canvas text-oz-text border border-oz-border rounded"
                        />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={rawPayloadHex}
                          onChange={(e) => setRawPayloadHex(e.target.value)}
                          placeholder={tr("可选 Hex Payload，例如: 01 (ELECTRICAL 读状态)")}
                          className="flex-1 h-7 px-2 text-[11px] font-mono bg-oz-canvas text-oz-text border border-oz-border rounded"
                        />
                        <button
                          type="submit"
                          disabled={!isConnected}
                          className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-medium text-oz-text bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong rounded cursor-pointer disabled:opacity-45 whitespace-nowrap"
                        >
                          <Send className="w-3 h-3" />
                          {tr("发送帧")}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>

                {/* Right 7 cols: Real-Time 8-Byte Header Hex Wire Monitor */}
                <div className="lg:col-span-7 bg-oz-panel border border-oz-border rounded flex flex-col overflow-hidden min-h-[390px]">
                  <div className="px-3.5 py-2 bg-oz-surface border-b border-oz-border flex items-center justify-between gap-2">
                    <h3 className="font-display text-xs font-semibold text-oz-text">
                      {tr("ProbeX USB V2.0 实时抓包监视台（8B Header + Hex Payload）")}
                    </h3>
                    <div className="flex items-center gap-2.5">
                      <span className="text-[11px] font-mono tabular-nums text-oz-muted">
                        {probe.metrics.framesRx} {tr("帧 ·")} {(probe.metrics.bytesRx / 1024).toFixed(2)} KB
                      </span>
                      <button
                        type="button"
                        onClick={() => onToggleWireCapture(!wireCaptureEnabled)}
                        title={tr("高速 SignalWave 采样流期间暂停抓包可消除 UI 字符串开销")}
                        className={`h-6 px-2 text-[10px] font-mono rounded border cursor-pointer whitespace-nowrap ${
                          wireCaptureEnabled
                            ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                            : 'bg-oz-canvas text-oz-faint border-oz-border hover:text-oz-text'
                        }`}
                      >
                        {wireCaptureEnabled ? tr("抓包: 开") : tr("抓包: 暂停")}
                      </button>
                      <button
                        type="button"
                        onClick={onClearPackets}
                        className="text-[11px] font-mono text-oz-muted hover:text-oz-text inline-flex items-center gap-1 cursor-pointer"
                      >
                        <RefreshCw className="w-3 h-3" />
                        {tr("清空")}
                      </button>
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto p-3 font-mono text-[11px] bg-oz-code-bg space-y-1.5">
                    {probe.packets.length === 0 ? (
                      <div className="text-oz-faint leading-relaxed">
                        {tr("尚无报文。请在顶部工具栏连接调试器并开启报文记录。")}
                      </div>
                    ) : (
                      probe.packets.map((pkt) => (
                        <div key={pkt.id} className="flex items-start gap-2.5 leading-5">
                          <span className="text-oz-faint shrink-0 tabular-nums">{pkt.timestamp}</span>
                          <span
                            className={`shrink-0 font-semibold w-7 ${
                              pkt.direction === 'TX'
                                ? 'text-oz-accent-text'
                                : pkt.direction === 'RX'
                                  ? 'text-oz-success-text'
                                  : 'text-oz-warning-text'
                            }`}
                          >
                            {pkt.direction}
                          </span>
                          <span className="text-oz-text break-all flex-1">{pkt.raw}</span>
                          <span
                            className="text-oz-muted shrink-0 text-right max-w-[260px] truncate"
                            title={pkt.summary}
                          >
                            {pkt.summary}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}
          </HardwareTools>
          <HardwareTools title={tr("协议参考与开发模板")}>
            {() => (
              <div className="bg-oz-panel border border-oz-border rounded overflow-hidden">
                <div className="px-3.5 py-2 bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    {(
                      [
                        { id: 'spec', label: tr("ProbeX V2.0 帧格式与命令映射") },
                        { id: 'usb-daemon', label: 'WebUI · probex-usb-daemon.mjs' },
                        { id: 'tauri-nusb', label: 'Desktop · probex_v2_usb.rs (nusb)' },
                        { id: 'wire-header', label: tr("C 头文件 · probex_v2_wire.h") },
                        { id: 'udev-rules', label: 'Linux · 99-probex-usb.rules' },
                        { id: 'gdb-bridge', label: tr("兼容 · GDB-RSP 桥接") },
                      ] as Array<{ id: TemplateTab; label: string }>
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setTemplateTab(tab.id)}
                        className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap cursor-pointer ${
                          templateTab === tab.id
                            ? 'bg-oz-elevated text-oz-accent-text'
                            : 'text-oz-muted hover:text-oz-text'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  {templateTab !== 'spec' && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={asyncCallback(() => handleCopyTemplate(templateTab))}
                        className="h-7 px-2.5 inline-flex items-center gap-1 text-xs text-oz-text bg-oz-elevated hover:bg-oz-hover border border-oz-border rounded cursor-pointer"
                      >
                        {copiedKey === templateTab ? (
                          <Check className="w-3.5 h-3.5 text-oz-success-text" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        {copiedKey === templateTab ? tr("已复制") : tr("复制代码")}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadTemplate(templateTab)}
                        className="h-7 px-2.5 inline-flex items-center gap-1 text-xs text-oz-accent-text bg-oz-accent-soft border border-oz-accent-border rounded cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {tr("下载文件")}
                      </button>
                    </div>
                  )}
                </div>

                {templateTab === 'spec' ? (
                  <div className="p-4 grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
                    <div className="space-y-2">
                      <h3 className="font-display text-xs font-semibold text-oz-text">
                        {tr("冻结 8 字节小端帧头布局（Max 8,188 B = 8 B + 8,180 B）")}
                      </h3>
                      <table className="w-full font-mono text-[11px] border border-oz-border">
                        <thead className="bg-oz-surface-alt text-[10px] text-oz-faint border-b border-oz-border">
                          <tr>
                            <th className="py-1 px-2 text-left">Offset</th>
                            <th className="py-1 px-2 text-left">Field</th>
                            <th className="py-1 px-2 text-left">Frozen V2.0 Semantics</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-oz-divider">
                          <tr>
                            <td className="py-1 px-2 text-oz-faint">0</td>
                            <td className="py-1 px-2 text-oz-accent-text">tunnel_id (u8)</td>
                            <td className="py-1 px-2 text-oz-text">
                              0x00 Ctrl · 0x01 RV · 0x11 SPI · 0x12 GPIO
                            </td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-faint">1</td>
                            <td className="py-1 px-2 text-oz-accent-text">flags (u8)</td>
                            <td className="py-1 px-2 text-oz-text">
                              0x00 REQ · 0x01 RESP · 0x05 ERR · 0x0B STREAM|MORE · 0x03 STREAM
                            </td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-faint">2..3</td>
                            <td className="py-1 px-2 text-oz-accent-text">tag (u16 LE)</td>
                            <td className="py-1 px-2 text-oz-text">
                              {tr("1..65535 并发匹配；0 保留给 SESSION_FAULT")}
                            </td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-faint">4..5</td>
                            <td className="py-1 px-2 text-oz-accent-text">payload_len (u16)</td>
                            <td className="py-1 px-2 text-oz-text">
                              {tr("0..8180 字节（满帧 8188 B 天然避开 HS 512B ZLP）")}
                            </td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-faint">6</td>
                            <td className="py-1 px-2 text-oz-accent-text">opcode (u8)</td>
                            <td className="py-1 px-2 text-oz-text">
                              {tr("各通道指令码（HELLO 0x01 / STRICT_DUMP 0x0F / PERIODIC 0x2D）")}
                            </td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-faint">7</td>
                            <td className="py-1 px-2 text-oz-accent-text">aux (u8)</td>
                            <td className="py-1 px-2 text-oz-text">
                              {tr("REQ: 0 或实例号；RESP/STREAM: probex_status_t (0x00..0x0F)")}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>

                    <div className="space-y-2">
                      <h3 className="font-display text-xs font-semibold text-oz-text">
                        {tr("ProbeX Insight 工作台能力 ↔ ProbeX USB V2.0 指令映射")}
                      </h3>
                      <table className="w-full font-mono text-[11px] border border-oz-border">
                        <thead className="bg-oz-surface-alt text-[10px] text-oz-faint border-b border-oz-border">
                          <tr>
                            <th className="py-1 px-2 text-left">{tr("工作台功能")}</th>
                            <th className="py-1 px-2 text-left">RISC-V Debug (0x01)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-oz-divider">
                          <tr>
                            <td className="py-1 px-2 text-oz-text">Attach / IDCODE</td>
                            <td className="py-1 px-2 text-oz-accent-text">Ctrl 0x21 + 0x01 IF_INFO</td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-text">Halt / Run / Step / BP</td>
                            <td className="py-1 px-2 text-oz-accent-text">0x08..0x0B + 0x3A NATIVE</td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-text">{tr("核心寄存器 & Fault")}</td>
                            <td className="py-1 px-2 text-oz-accent-text">0x1C REG_BATCH + 0x39 CSR</td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-text">{tr("SignalWave 高速实时波形")}</td>
                            <td className="py-1 px-2 text-oz-success-text">0x2D PERIODIC_DUMP + 0x16</td>
                          </tr>
                          <tr>
                            <td className="py-1 px-2 text-oz-text">{tr("SEGGER RTT 双向终端")}</td>
                            <td className="py-1 px-2 text-oz-success-text">0x31 UP_SBA / 0x38 DOWN_SBA</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <pre className="p-4 text-[11px] font-mono text-oz-secondary bg-oz-code-bg overflow-auto max-h-[380px] leading-5">
                    {getTemplateContent(templateTab).code}
                  </pre>
                )}
              </div>
            )}
          </HardwareTools>
        </div>
      </div>
    </div>
  );
};
