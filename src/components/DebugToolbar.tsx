// SPDX-License-Identifier: BSD-3-Clause
import { useStore } from 'zustand';
import { telemetryBus } from '../services/telemetryBus';
import { asyncCallback } from '../engine/asyncCallback';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import {
    AlertTriangle,
    ArrowRight,
    Bug,
    Check,
    CheckCircle2,
    ChevronDown,
    CircleStop,
    CornerDownRight,
    CornerUpLeft,
    FolderCog,
    FolderInput,
    History,
    Languages,
    LayoutGrid,
    Palette,
    Pause,
    Play,
    RotateCcw,
    Rows3,
    Save,
    StepForward,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { setWorkspaceCacheEnabled, workspaceCacheEnabled } from '../controllers/workspaceIoController';
import { stepSummary } from '../engine/stepTiming';
import { useI18n, useWorkspaceText, workspaceNotice } from '../i18n';
import { useDebugStore, useFirmwareStore, useSessionStore } from '../stores';
import { ThemeDefinition, ThemeId, THEMES } from '../theme/themes';
import {
    ExecutionStatus,
    ParsedElfImage,
    UiDensity,
} from '../types/debugger';
import { Button, Checkbox, Dialog, Input, TextButton } from '../ui';

function ToolbarPc({ hidden }: { hidden: boolean }) {
  const offlinePc = useFirmwareStore(s => s.offlineCrashDump?.bundle.pc);
  const pc = useDebugStore(s => hidden ? null : offlinePc ?? s.snapshot.pc);
  const zh = useI18n().locale === 'zh-CN';
  const [stats, setStats] = useState<ReturnType<typeof stepSummary>>();
  const title = zh ? '指令单步耗时' : 'Instruction step timings';
  return (
    <>
      <TextButton type="button" data-testid="toolbar-pc" className="transform-gpu text-oz-text hover:underline cursor-pointer"
        title={title} disabled={hidden || offlinePc !== undefined}
        onClick={() => { setStats(stepSummary()); }}>
        {pc === null ? '—' : '0x' + (pc >>> 0).toString(16).padStart(8, '0')}
      </TextButton>
      {stats && <Dialog data-step-timing title={title + ' · ms'} onDismiss={() => setStats(undefined)}>
          <p className="text-oz-secondary mb-2">
            {zh ? '已显示的单步' : 'Displayed steps'} {stats.count} · {zh ? '增量帧' : 'Deltas'} {stats.deltas}
          </p>
          {stats.count > 0 && <table className="w-full text-right tabular-nums">
            <thead><tr><th className="text-left">{zh ? '阶段' : 'Stage'}</th><th>P50</th><th>P95</th><th>Max</th></tr></thead>
            <tbody>{stats.rows.map((row, i) => <tr key={i} className={i === 12 ? 'border-t border-oz-border text-oz-accent-text font-semibold' : ''}>
              <td className="text-left py-0.5">{(zh
                ? ['输入排队','提交至 Rust','Worker 排队','等待 USB 锁','USB 交互','Rust 处理','快照编码','返回 WebView','快照解码','状态发布','代码视图提交','等待帧回调','输入到帧回调','快照字节数']
                : ['Input queue','To Rust','Worker queue','USB lock','USB exchanges','Rust work','Encode','To WebView','Decode','Publish','Code commit','Frame wait','Input to frame','Payload bytes'])[i]}</td>
              {row.map((v, k) => <td key={k}>{v.toFixed(i === 13 ? 0 : 2)}</td>)}
            </tr>)}</tbody>
          </table>}
          <p className="whitespace-normal mt-2 text-oz-muted">{zh
            ? '仅统计最近 256 批中的单指令样本。帧回调时间不含显示器扫描输出。'
            : 'Single instructions from the last 256 batches. Frame callbacks exclude display scanout.'}</p>
      </Dialog>}
    </>
  );
}

interface DebugToolbarProps {
  elf: ParsedElfImage;
  status: ExecutionStatus;
  breakpointCount: number;
  activeTheme: ThemeDefinition;
  density: UiDensity;
  onSelectTheme: (id: ThemeId) => void;
  onToggleDensity: () => void;
  targetControls: React.ReactNode;
  connected: boolean;
  onRun: () => void;
  onHalt: () => void;
  onStepOver: () => void;
  onStepInto: () => void;
  onStepOut: () => void;
  onInstStep: () => void;
  onReset: () => void;
  onOpenFaultInspector: () => void;
  onExportProfile: () => void;
  onImportProfile: (file: File) => void;
  offlineDumpActive?: boolean;
  onExportCrashDump: () => void;
  onImportCrashDump: (file: File) => void;
}

export const DebugToolbar: React.FC<DebugToolbarProps> = ({
  elf,
  status,
  breakpointCount,
  activeTheme,
  density,
  onSelectTheme,
  onToggleDensity,
  targetControls,
  connected,
  onRun,
  onHalt,
  onStepOver,
  onStepInto,
  onStepOut,
  onInstStep,
  onReset,
  onOpenFaultInspector,
  onExportProfile,
  onImportProfile,
  offlineDumpActive = false,
  onExportCrashDump,
  onImportCrashDump,
}) => {
  const tr = useWorkspaceText();
  const { locale, toggleLocale, t } = useI18n();
  const reason = useDebugStore(s => s.stopLabel);
  const lost = useDebugStore(s => !!s.disconnectedSnapshot);
  const session = useSessionStore(s => s.probexSession);
  const chip = useSessionStore(s => s.selectedChipId);
  const caps = deviceCapabilities(chip, session);
  const flashing = useSessionStore(s => s.isFlashing);
  const progress = useSessionStore(s => s.flashProgress);
  const waiting = useDebugStore(s => s.waitingForStep);
  const pending = useStore(telemetryBus.pendingControls, count => count > 0);
  const needsHalt = connected && !offlineDumpActive && (waiting || status === 'running' || status === 'uncertain');
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const desktopCacheAvailable = useSessionStore(s => s.probe.hostEnvironment === 'tauri');
  const [remember, setRemember] = useState(workspaceCacheEnabled);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const profileInputRef = useRef<HTMLInputElement | null>(null);
  const dumpInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!themeMenuOpen && !workspaceMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (themeMenuRef.current && !themeMenuRef.current.contains(target)) {
        setThemeMenuOpen(false);
      }
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(target)) {
        setWorkspaceMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setThemeMenuOpen(false);
        setWorkspaceMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [themeMenuOpen, workspaceMenuOpen]);

  const isCompact = density === 'compact';

  return (
    <div
      className={`${
        isCompact ? 'min-h-9 px-3 py-1 gap-2' : 'min-h-11 px-4 py-1.5 gap-3'
      } bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between shrink-0 relative z-30`}
    >
      {/* Left: Target Firmware & Probe Link */}
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">{targetControls}</div>

      </div>

      {/* Center: Debugger Execution Transport Controls */}
      <div className="flex items-center gap-1 shrink-0">
        {!needsHalt ? (
          <Button
            variant="success"
            disabled={pending || !connected || !caps.runControl || offlineDumpActive}
            onClick={onRun}
            title={`${t('toolbar.run')} (F5)`}
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            {t('toolbar.run')}
          </Button>
        ) : (
          <Button variant="warning" disabled={!connected || !caps.runControl || offlineDumpActive} onClick={onHalt} title={`${t('toolbar.halt')} (F6)`}>
            <Pause className="w-3.5 h-3.5 fill-current" />
            {t('toolbar.halt')}
          </Button>
        )}

        <div className="w-px h-4 bg-oz-border mx-1" />

        <Button
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onStepOver}
          title={`${t('toolbar.stepOver')} (F10)`}
          className="px-2 text-oz-text"
        >
          <StepForward className="w-3.5 h-3.5 text-oz-accent-text" />
          <span className="hidden lg:inline">{t('toolbar.stepOver')}</span>
        </Button>

        <Button
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onStepInto}
          title={`${t('toolbar.stepInto')} (F11)`}
          className="px-2 text-oz-text"
        >
          <CornerDownRight className="w-3.5 h-3.5 text-oz-accent-text" />
          <span className="hidden lg:inline">{t('toolbar.stepInto')}</span>
        </Button>

        <Button
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onStepOut}
          title={`${t('toolbar.stepOut')} (Shift+F11)`}
          className="px-2 text-oz-text"
        >
          <CornerUpLeft className="w-3.5 h-3.5 text-oz-accent-text" />
          <span className="hidden lg:inline">{t('toolbar.stepOut')}</span>
        </Button>

        <Button
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onInstStep}
          title={t('toolbar.inst')}
          className="px-2"
        >
          <ArrowRight className="w-3.5 h-3.5 text-oz-muted" />
          <span>{t('toolbar.inst')}</span>
        </Button>

        <div className="w-px h-4 bg-oz-border mx-1" />

        <Button
          variant="ghost"
          disabled={pending || !connected || !caps.reset || offlineDumpActive}
          onClick={onReset}
          title={t('toolbar.reset')}
          className="px-2 text-oz-muted hover:text-oz-text"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span className="hidden xl:inline">{t('toolbar.reset')}</span>
        </Button>
      </div>

      {/* Right: State Readout + Workspace/Snapshot Menu + Density + Theme Picker */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="hidden xl:flex items-center gap-2 text-xs font-mono tabular-nums text-oz-muted whitespace-nowrap">
          {flashing ? (
            <span className="max-w-48 truncate" title={progress?.message}>{progress ? progress.percent + '% · ' + progress.message : tr("下载准备中")}</span>
          ) : offlineDumpActive ? <span>{tr("离线快照")}</span> : !connected ? (
            <span>{lost ? tr("连接丢失 · 只读") : t('toolbar.disconnected')}</span>
          ) : waiting ? (
            <span className="text-oz-warning-text">{locale === 'zh-CN' ? '单步执行中 · F6 暂停' : 'Stepping · F6 to halt'}</span>
          ) : status === 'running' ? (
            <span className="inline-flex items-center gap-1 text-oz-success-text font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {tr("Running · 上次快照")}
            </span>
          ) : status === 'uncertain' ? (
            <span className="text-oz-warning-text">{locale === 'zh-CN' ? '状态未知' : 'Unknown'}</span>
          ) : status === 'fault' ? (
            <TextButton
              type="button"
              onClick={onOpenFaultInspector}
              title={tr("点击打开 Fault Inspector 查看异常原因")}
              className="inline-flex items-center gap-1 text-oz-danger-text font-semibold hover:underline cursor-pointer"
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              Fault
            </TextButton>
          ) : (
            <span className="inline-flex items-center gap-1 text-oz-warning-text font-medium">
              <CircleStop className="w-3.5 h-3.5" />
              <span data-testid="stop-reason" className="max-w-56 truncate" title={reason ? workspaceNotice(locale, reason) : undefined}>{reason ? workspaceNotice(locale, reason) : 'Halted'}</span>
            </span>
          )}
          <span aria-hidden="true">·</span>
          <ToolbarPc hidden={!offlineDumpActive && (!connected || needsHalt || pending)} />
          <span>BP {breakpointCount}</span>
        </div>

        <div className="pl-2 border-l border-oz-border flex items-center gap-1.5">
          {/* Hidden file pickers for Workspace Profile & Crash Dump */}
          <Input size="xs"
            ref={profileInputRef}
            type="file"
            accept=".probex-proj,.json,.probex.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onImportProfile(f);
              e.target.value = '';
            }}
          />
          <Input size="xs"
            ref={dumpInputRef}
            type="file"
            accept=".probex-dump,.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onImportCrashDump(f);
              e.target.value = '';
            }}
          />

          {/* Compact Workspace / CrashDump Dropdown Menu */}
          <div ref={workspaceMenuRef} className="relative">
            <Button
              variant={offlineDumpActive ? 'warning' : 'secondary'}
              aria-haspopup="menu"
              aria-expanded={workspaceMenuOpen}
              onClick={() => {
                setWorkspaceMenuOpen((v) => !v);
                setThemeMenuOpen(false);
              }}
              title={tr("工程配置与离线故障快照 (.probex-proj / .probex-dump)")}
            >
              <FolderCog className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden md:inline">
                {offlineDumpActive ? t('toolbar.replayActive') : t('toolbar.workspaceMenu')}
              </span>
              <ChevronDown className="w-3 h-3 text-oz-muted" />
            </Button>

            {workspaceMenuOpen && (
              <div
                role="menu"
                aria-label={t('toolbar.workspaceMenu')}
                className="absolute right-0 mt-1.5 w-60 bg-oz-panel border border-oz-border-strong rounded-lg shadow-xl py-1.5 z-50"
              >
                <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-oz-faint">
                  .probex-proj
                </div>
                {desktopCacheAvailable && (
                  <label className="px-3 py-1.5 flex items-center gap-2 text-xs cursor-pointer hover:bg-oz-surface"
                    title={tr("在本机保存最近的 ELF 和各工程源码副本。关闭会清除文件缓存，保留调试配置。")}>
                    <Checkbox checked={remember} onChange={asyncCallback(async e => {
                      const next = e.currentTarget.checked;
                      setRemember(await setWorkspaceCacheEnabled(next));
                    })} />
                    {tr("重启恢复 ELF 和源码副本")}
                  </label>
                )}
                <TextButton
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setWorkspaceMenuOpen(false);
                    onExportProfile();
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-xs text-oz-text hover:bg-oz-surface cursor-pointer text-left"
                >
                  <Save className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
                  <span>{t('toolbar.exportProj')}</span>
                </TextButton>
                <TextButton
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setWorkspaceMenuOpen(false);
                    profileInputRef.current?.click();
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-xs text-oz-text hover:bg-oz-surface cursor-pointer text-left"
                >
                  <FolderInput className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
                  <span>{t('toolbar.importProj')}</span>
                </TextButton>
                <div className="my-1.5 border-t border-oz-divider" />
                <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-oz-faint">
                  .probex-dump
                </div>
                <TextButton
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setWorkspaceMenuOpen(false);
                    onExportCrashDump();
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-xs text-oz-text hover:bg-oz-surface cursor-pointer text-left"
                >
                  <Bug className="w-3.5 h-3.5 text-oz-warning-text shrink-0" />
                  <span>{t('toolbar.exportDump')}</span>
                </TextButton>
                <TextButton
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setWorkspaceMenuOpen(false);
                    dumpInputRef.current?.click();
                  }}
                  className="w-full px-3 py-1.5 flex items-center gap-2 text-xs text-oz-text hover:bg-oz-surface cursor-pointer text-left"
                >
                  <History className="w-3.5 h-3.5 text-oz-warning-text shrink-0" />
                  <span>{t('toolbar.importDump')}</span>
                </TextButton>
              </div>
            )}
          </div>

          <Button
            variant="secondary"
            mono
            onClick={toggleLocale}
            title={tr("Switch UI Language / 切换中英文界面")}
            className="px-2"
          >
            <Languages className="w-3.5 h-3.5 text-oz-muted" />
            <span>{locale === 'zh-CN' ? '中' : 'EN'}</span>
          </Button>

          <Button
            variant="secondary"
            active={isCompact}
            onClick={onToggleDensity}
            title={isCompact ? t('toolbar.densityCompact') : t('toolbar.densityStandard')}
          >
            {isCompact ? (
              <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <Rows3 className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="hidden sm:inline">
              {isCompact ? t('toolbar.densityCompact') : t('toolbar.densityStandard')}
            </span>
          </Button>

          <div ref={themeMenuRef} className="relative">
            <Button
              variant="secondary"
              aria-haspopup="listbox"
              aria-expanded={themeMenuOpen}
              onClick={() => {
                setThemeMenuOpen((v) => !v);
                setWorkspaceMenuOpen(false);
              }}
            >
              <Palette className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
              <span className="inline-flex items-center gap-0.5 shrink-0">
                {activeTheme.swatches.map((hex, i) => (
                  <span
                    key={i}
                    className="w-2 h-2 rounded-xs border border-oz-border-strong"
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </span>
              <span className="hidden sm:inline">{workspaceNotice(locale, activeTheme.shortName)}</span>
              <ChevronDown className="w-3 h-3 text-oz-muted" />
            </Button>

            {themeMenuOpen && (
              <div
                role="listbox"
                aria-label={tr("选择工作台视觉主题")}
                className="absolute right-0 mt-1.5 w-64 bg-oz-panel border border-oz-border-strong rounded-lg shadow-xl py-1.5 z-50"
              >
                <div className="px-3 py-1 text-[11px] font-medium text-oz-muted border-b border-oz-divider mb-1">
                  {t('toolbar.themeHeader')}
                </div>
                {THEMES.map((t) => {
                  const isSelected = t.id === activeTheme.id;
                  return (
                    <TextButton
                      key={t.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => {
                        onSelectTheme(t.id);
                        setThemeMenuOpen(false);
                      }}
                      className={`w-full px-3 py-2 flex items-center justify-between gap-2.5 text-left transition-colors cursor-pointer ${
                        isSelected ? 'bg-oz-accent-soft' : 'hover:bg-oz-surface'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="inline-flex items-center gap-0.5 p-0.5 rounded bg-oz-canvas border border-oz-border shrink-0">
                          {t.swatches.map((hex, idx) => (
                            <span
                              key={idx}
                              className="w-2.5 h-4 rounded-[2px]"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-oz-text truncate">{workspaceNotice(locale, t.name)}</div>
                          <div className="text-[11px] text-oz-muted truncate">{workspaceNotice(locale, t.subtitle)}</div>
                        </div>
                      </div>
                      {isSelected && <Check className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />}
                    </TextButton>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
