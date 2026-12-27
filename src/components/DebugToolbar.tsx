// SPDX-License-Identifier: BSD-3-Clause
import { useStore } from 'zustand';
import { telemetryBus } from '../services/telemetryBus';
import { asyncCallback } from '../engine/asyncCallback';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import {
    AlertTriangle,
    ArrowRight,
    Bug,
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
import { ThemeDefinition, ThemeId } from '../theme/themes';
import { ThemeStudioDrawer } from './ThemeStudioDrawer';
import {
    ExecutionStatus,
    ParsedElfImage,
    UiDensity,
} from '../types/debugger';
import { Button, Checkbox, Dialog, Input, StableLabel, TextButton } from '../ui';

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
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const profileInputRef = useRef<HTMLInputElement | null>(null);
  const dumpInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (workspaceMenuRef.current && !workspaceMenuRef.current.contains(target)) {
        setWorkspaceMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setWorkspaceMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [workspaceMenuOpen]);

  const isCompact = density === 'compact';
  const stepping = locale === 'zh-CN' ? '单步执行中 · F6 暂停' : 'Stepping · F6 to halt';
  const stopReason = reason ? workspaceNotice(locale, reason) : tr('目标已暂停');

  return (
    <div
      className={`${
        isCompact ? 'min-h-9 min-[900px]:px-3 py-1 min-[900px]:gap-2' : 'min-h-11 min-[900px]:px-4 py-1.5 min-[900px]:gap-3'
      } bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between shrink-0 relative z-30 px-2 gap-1`}
    >
      {/* Left: Target Firmware & Probe Link */}
      <div className="flex w-full flex-wrap items-center gap-1.5 max-[800px]:gap-1 min-w-0">{targetControls}</div>

      {/* Center: Prominent Matte Debug Transport Controls */}
      <div className="inline-flex items-center gap-1 p-[3px] rounded-lg bg-oz-canvas border border-oz-border-strong shrink-0 max-xl:[&_button]:px-1.5">
        {!needsHalt ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={pending || !connected || !caps.runControl || offlineDumpActive}
            onClick={onRun}
            title={`${t('toolbar.run')} (F5)`}
            className="h-[26px] w-18 px-3 rounded-md font-semibold bg-[#2e8564] hover:bg-[#359671] text-[#eef8f4] border border-white/10 shadow-xs"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            {t('toolbar.run')}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={!connected || !caps.runControl || offlineDumpActive}
            onClick={onHalt}
            title={`${t('toolbar.halt')} (F6)`}
            className="h-[26px] w-18 px-3 rounded-md font-semibold bg-[#b58432] hover:bg-[#c5913a] text-[#fdf8ee] border border-white/12 shadow-xs"
          >
            <Pause className="w-3.5 h-3.5 fill-current" />
            {t('toolbar.halt')}
          </Button>
        )}

        <div className="w-px h-3.5 bg-oz-border-strong mx-0.5" />

        <Button
          size="xs"
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onStepOver}
          title={`${t('toolbar.stepOver')} (F10)`}
          className="h-[26px] px-2.5 rounded-md bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong hover:border-oz-accent-border text-oz-text shadow-xs"
        >
          <StepForward className="w-3.5 h-3.5 text-oz-accent-text" />
          <span className="hidden min-[1080px]:inline">{t('toolbar.stepOver')}</span>
        </Button>

        <Button
          size="xs"
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onStepInto}
          title={`${t('toolbar.stepInto')} (F11)`}
          className="h-[26px] px-2.5 rounded-md bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong hover:border-oz-accent-border text-oz-text shadow-xs"
        >
          <CornerDownRight className="w-3.5 h-3.5 text-oz-accent-text" />
          <span className="hidden min-[1080px]:inline">{t('toolbar.stepInto')}</span>
        </Button>

        <Button
          size="xs"
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onStepOut}
          title={`${t('toolbar.stepOut')} (Shift+F11)`}
          className="h-[26px] px-2.5 rounded-md bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong hover:border-oz-accent-border text-oz-text shadow-xs"
        >
          <CornerUpLeft className="w-3.5 h-3.5 text-oz-accent-text" />
          <span className="hidden min-[1080px]:inline">{t('toolbar.stepOut')}</span>
        </Button>

        <Button
          size="xs"
          variant="ghost"
          disabled={pending || needsHalt || !connected || !caps.runControl || offlineDumpActive}
          onClick={onInstStep}
          title={t('toolbar.inst')}
          className="h-[26px] px-2.5 rounded-md bg-oz-elevated hover:bg-oz-hover border border-oz-border-strong hover:border-oz-accent-border text-oz-text shadow-xs"
        >
          <ArrowRight className="w-3.5 h-3.5 text-oz-code-kw" />
          <span className="max-[600px]:sr-only">{t('toolbar.inst')}</span>
        </Button>

        <div className="w-px h-3.5 bg-oz-border-strong mx-0.5" />

        <Button
          size="xs"
          variant="ghost"
          disabled={pending || !connected || !caps.reset || offlineDumpActive}
          onClick={onReset}
          title={t('toolbar.reset')}
          className="h-[26px] px-2.5 rounded-md bg-oz-elevated hover:bg-oz-warning-soft border border-oz-border-strong hover:border-oz-warning-border text-oz-text hover:text-oz-warning-text shadow-xs"
        >
          <RotateCcw className="w-3.5 h-3.5 text-oz-warning-text" />
          <span className="hidden xl:inline">{t('toolbar.reset')}</span>
        </Button>
      </div>

      {/* Right: State Readout + Workspace/Snapshot Menu + Density + Theme Picker */}
      <div className="flex max-[900px]:contents flex-1 basis-[32rem] min-w-0 items-center justify-end gap-2.5">
        {/* The reason can use two lines within the transport row. PC and BP
            keep their own columns even when no PC is safe to display. */}
        <div data-testid="debug-readout" className="grid flex-1 min-w-0 max-w-[68ch] max-[900px]:order-last max-[900px]:basis-full max-[900px]:max-w-none h-[34px] grid-cols-[minmax(0,1fr)_2ch_10ch_7ch] items-center gap-1.5 text-[11px] xl:text-xs font-mono tabular-nums text-oz-muted whitespace-nowrap">
          {flashing ? (
            <span className="max-w-48 truncate" title={progress?.message}>{progress ? progress.percent + '% · ' + progress.message : tr("下载准备中")}</span>
          ) : offlineDumpActive ? <span>{tr("离线快照")}</span> : !connected ? (
            <span className="truncate">{lost ? tr("连接丢失 · 只读") : t('toolbar.disconnected')}</span>
          ) : waiting ? (
            <span className="truncate text-oz-warning-text" title={stepping}>{stepping}</span>
          ) : status === 'running' ? (
            <span className="inline-flex min-w-0 items-center gap-1 text-oz-success-text font-medium">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate" title={tr("Running · 上次快照")}>{tr("Running · 上次快照")}</span>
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
            <span className="inline-flex min-w-0 items-center gap-1 text-oz-warning-text font-medium">
              <CircleStop className="w-3.5 h-3.5 shrink-0" />
              <span data-testid="stop-reason" className="line-clamp-2 whitespace-normal leading-4 [overflow-wrap:anywhere]" title={stopReason}>{stopReason}</span>
            </span>
          )}
          <span>PC</span>
          <ToolbarPc hidden={!offlineDumpActive && (!connected || needsHalt || pending)} />
          <span className="text-right" data-testid="breakpoint-count">BP {breakpointCount}</span>
        </div>

        <div className="pl-2 border-l border-oz-border flex items-center gap-1.5 shrink-0 max-[600px]:gap-1 max-[600px]:pl-0 max-[600px]:border-0">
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
              aria-label={offlineDumpActive ? t('toolbar.replayActive') : t('toolbar.workspaceMenu')}
              aria-haspopup="menu"
              aria-expanded={workspaceMenuOpen}
              onClick={() => {
                setWorkspaceMenuOpen((v) => !v);
              }}
              title={tr("工程配置与离线故障快照 (.probex-proj / .probex-dump)")}
            >
              <FolderCog className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden xl:inline">
                <StableLabel labels={[t('toolbar.workspaceMenu'), t('toolbar.replayActive')]} index={offlineDumpActive ? 1 : 0} />
              </span>
              <ChevronDown className="w-3 h-3 text-oz-muted max-[600px]:hidden" />
            </Button>

            {workspaceMenuOpen && (
              <div
                role="menu"
                aria-label={t('toolbar.workspaceMenu')}
                className="absolute right-0 max-[900px]:-right-20 mt-1.5 max-h-[50vh] overflow-y-auto w-60 bg-oz-panel border border-oz-border-strong rounded-lg shadow-xl py-1.5 z-50"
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
            className="w-14 px-2"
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
            <span className="hidden min-[1440px]:inline">
              <StableLabel labels={[t('toolbar.densityCompact'), t('toolbar.densityStandard')]} index={isCompact ? 0 : 1} />
            </span>
          </Button>

          <Button
            variant="secondary"
            aria-haspopup="dialog"
            aria-expanded={themeMenuOpen}
            onClick={(e) => {
              e.currentTarget.focus();
              setThemeMenuOpen(true);
              setWorkspaceMenuOpen(false);
            }}
            title={locale === 'zh-CN' ? '切换内置护眼主题或自定义配色' : 'Switch curated themes or customize palette'}
          >
            <Palette className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
            <span className="hidden xl:inline-flex items-center gap-0.5 shrink-0">
              {activeTheme.swatches.map((hex, i) => (
                <span
                  key={i}
                  className="w-2 h-2 rounded-xs border border-oz-border-strong"
                  style={{ backgroundColor: hex }}
                />
              ))}
            </span>
            <span className="hidden min-[1440px]:inline-block w-[6em] truncate" title={locale === 'zh-CN' ? activeTheme.name : activeTheme.nameEn}>
              {locale === 'zh-CN' ? activeTheme.shortName : activeTheme.shortNameEn}
            </span>
            <ChevronDown className="w-3 h-3 text-oz-muted max-[600px]:hidden" />
          </Button>

          {themeMenuOpen && (
            <ThemeStudioDrawer
              activeTheme={activeTheme}
              onSelectTheme={onSelectTheme}
              onClose={() => setThemeMenuOpen(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
};
