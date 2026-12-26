// SPDX-License-Identifier: BSD-3-Clause
import { version } from '../../src-tauri/tauri.conf.json';
import { useDesktopUpdates } from './DesktopUpdates';
import { McpSettings } from './Mcp';
import {
    Activity,
    AlertCircle,
    Bug,
    ChevronDown,
    Cpu,
    ExternalLink,
    LayoutPanelLeft,
    Plus,
    RotateCcw,
    Search
} from 'lucide-react';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessageKey, useI18n, useWorkspaceText } from '../i18n';
import { detachedPanelCount, onDetachedPanelsChanged, openPopoutPanelWindow, recoverDetachedPanels } from '../services/windowSync';
import { DesktopHostKind, UiDensity } from '../types/debugger';
import { Button, Dialog, IconButton, TextButton } from '../ui';
import { dockController } from '../workbench/dockController';
import { WORKBENCH_PANELS } from '../workbench/panelRegistry';
import { PerspectiveId, PERSPECTIVES } from '../workbench/perspectives';

interface TopBarProps {
  density: UiDensity;
  hostEnvironment: DesktopHostKind;
  hasActiveFault?: boolean;
  onOpenCommandPalette?: () => void;
}

const CATEGORY_ORDER: Array<'Core' | 'Inspect' | 'Trace' | 'Hardware'> = [
  'Core',
  'Inspect',
  'Trace',
  'Hardware',
];

const PERSPECTIVE_ICONS: Record<PerspectiveId, React.ComponentType<{ className?: string }>> = {
  debug: Bug,
  'scope-trace': Activity,
  'post-mortem': AlertCircle,
  hardware: Cpu,
};


export const TopBar: React.FC<TopBarProps> = ({
  density,
  hostEnvironment,
  hasActiveFault = false,
  onOpenCommandPalette,
}) => {
  const tr = useWorkspaceText();
  const { t } = useI18n();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [panelMenuOpen, setPanelMenuOpen] = useState(false);
  const detachedCount = useSyncExternalStore(onDetachedPanelsChanged, detachedPanelCount);
  const panelMenuRef = useRef<HTMLDivElement | null>(null);

  const activePerspective = useSyncExternalStore(
    (cb) => dockController.subscribe(cb),
    () => dockController.getActivePerspective()
  );

  const isCompact = density === 'compact';
  const isTauriDesktop = hostEnvironment === 'tauri';
  const { updateVersion, updateControls } = useDesktopUpdates(isTauriDesktop);
  const runtimeLabel = isTauriDesktop ? 'Desktop' : 'WebUI';
  const runtimeTitle = isTauriDesktop
    ? tr("ProbeX Insight Desktop (Tauri v2 原生桌面运行时)")
    : tr("ProbeX Insight WebUI (浏览器运行时)");

  useEffect(() => {
    if (!aboutOpen && !panelMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAboutOpen(false);
        setPanelMenuOpen(false);
      }
    };
    const onClickOutside = (e: MouseEvent) => {
      if (panelMenuRef.current && !panelMenuRef.current.contains(e.target as Node)) {
        setPanelMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onClickOutside);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onClickOutside);
    };
  }, [aboutOpen, panelMenuOpen]);

  return (
    <header
      className={`${
        isCompact ? 'h-10 px-4' : 'h-12 px-5'
      } bg-oz-panel border-b border-oz-border flex items-center justify-between gap-3 xl:gap-6 shrink-0 relative z-40`}
    >
      {/* Zone 1: Brand Icon + Wordmark + Runtime Edition */}
      <div className="inline-flex items-center gap-2 shrink-0">
        <TextButton
          type="button"
          onClick={() => setAboutOpen(true)}
          title={tr("关于 ProbeX Insight")}
          className="inline-flex items-center justify-center rounded-md focus:outline-none focus:ring-1 focus:ring-oz-accent hover:ring-1 hover:ring-oz-border-strong cursor-pointer shrink-0"
        >
          <img
            src="/icon.png?v=8"
            alt="ProbeX Insight"
            className={`${isCompact ? 'w-6 h-6' : 'w-7 h-7'} rounded-md object-contain`}
          />
        </TextButton>
        <TextButton
          type="button"
          onClick={() => dockController.switchPerspective('debug')}
          title={runtimeTitle}
          className="hidden min-[800px]:inline-flex items-baseline gap-1.5 font-display text-base font-semibold tracking-tight text-oz-text hover:text-oz-accent-text transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <span>ProbeX Insight</span>
          <span
            className={`font-mono text-[11px] font-medium tracking-normal ${
              isTauriDesktop ? 'text-oz-accent-text' : 'text-oz-muted'
            }`}
          >
            {runtimeLabel}
          </span>
        </TextButton>
        {isTauriDesktop && updateVersion && (
          <Button size="xs" variant="accent" className="max-[720px]:hidden" onClick={() => setAboutOpen(true)}>
            {tr("新版本")} v{updateVersion}
          </Button>
        )}
      </div>

      {aboutOpen && (
        <Dialog title={tr("关于 ProbeX Insight")} onDismiss={() => setAboutOpen(false)}>
          <div className="flex items-center gap-3.5">
            <img
              src="/icon.png?v=8"
              alt="ProbeX Insight Logo"
              className="w-14 h-14 object-contain drop-shadow-lg shrink-0"
            />
            <div>
              <h2 className="font-display text-base font-semibold tracking-tight">
                ProbeX Insight
              </h2>
              <p className="font-mono text-xs text-oz-accent-text mt-0.5">
                v{version} · {runtimeLabel}
              </p>
            </div>
          </div>
          <p className="text-xs text-oz-muted leading-relaxed mt-4">
            {tr("可停靠的嵌入式 ELF 调试工作台，集成自由分屏 Dockview 引擎、ProbeX USB V2.0 原生驱动、DWARF CFI 栈回溯、多实例内存检查器与实时变量示波器。")}
          </p>
          {updateControls}
        </Dialog>
      )}

      {/* Zone 2: Prominent Segmented Perspective Switcher */}
      <nav className="@container/views flex-1 min-w-0 flex justify-center">
        <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-oz-canvas border border-oz-border-strong">
          {PERSPECTIVES.map((persp) => {
            const isActive = activePerspective === persp.id;
            const isFaultAlert = persp.id === 'post-mortem' && hasActiveFault;
            const Icon = PERSPECTIVE_ICONS[persp.id];
            return (
              <TextButton
                key={persp.id}
                type="button"
                title={persp.label + ' · ' + tr(persp.description)}
                aria-pressed={isActive}
                onClick={() => dockController.switchPerspective(persp.id)}
                className={`h-6 px-1 @min-[500px]/views:px-2.5 rounded-md border inline-flex items-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isFaultAlert
                    ? 'bg-oz-danger-soft border-oz-danger-border text-oz-danger-text'
                    : isActive
                    ? 'bg-oz-accent-soft border-oz-accent-border text-oz-accent-text shadow-xs'
                    : 'border-transparent text-oz-secondary hover:text-oz-text hover:bg-oz-surface'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 shrink-0 ${isActive || isFaultAlert ? 'opacity-100' : 'opacity-75'}`} />
                <span className="@max-[435px]/views:sr-only">{persp.label}</span>
                {isFaultAlert && <span className="sr-only">[!]</span>}
              </TextButton>
            );
          })}
        </div>
      </nav>

      {/* Zone 3: Window/Panel Menu + Command Palette (Ctrl+K) */}
      <div className="flex items-center gap-2 shrink-0">
        {isTauriDesktop && <McpSettings />}
        <div ref={panelMenuRef} className="relative">
          <Button
            variant="secondary"
            size="sm"
            aria-haspopup="menu"
            aria-expanded={panelMenuOpen}
            onClick={() => setPanelMenuOpen((v) => !v)}
            title={t('nav.panels')}
          >
            <LayoutPanelLeft className="w-3.5 h-3.5 text-oz-accent-text" />
            <span className="hidden sm:inline">{t('nav.panels')}</span>
            <ChevronDown className="w-3 h-3 text-oz-muted" />
          </Button>

          {panelMenuOpen && (
            <div
              role="menu"
              aria-label={t('nav.panels')}
              className="absolute right-0 mt-1.5 w-72 max-h-[calc(100dvh-4rem)] overflow-y-auto scroll-safe-end bg-oz-panel border border-oz-border-strong rounded-lg shadow-2xl py-1.5 z-50"
            >
              <div className="px-2.5 pb-1.5 mb-1 border-b border-oz-divider flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="accent"
                  className="flex-1"
                  onClick={() => {
                    dockController.spawnMemoryWindow();
                    setPanelMenuOpen(false);
                  }}
                >
                  <Plus className="w-3 h-3" />
                  {t('nav.newMemory')}
                </Button>
                <IconButton
                  size="xs"
                  variant="secondary"
                  title={t('nav.resetLayout')}
                  onClick={() => {
                    dockController.resetActivePerspective();
                    setPanelMenuOpen(false);
                  }}
                >
                  <RotateCcw className="w-3 h-3" />
                </IconButton>
              </div>

              {detachedCount > 0 && (
                <div className="px-2.5 pb-1.5">
                  <Button size="xs" variant="secondary" className="w-full" onClick={() => {
                    setPanelMenuOpen(false);
                    void recoverDetachedPanels();
                  }}>
                    {t('dock.recoverAll')} ({detachedCount})
                  </Button>
                </div>
              )}

              {CATEGORY_ORDER.map((cat) => {
                const items = WORKBENCH_PANELS.filter((p) => p.category === cat);
                return (
                  <div key={cat} className="py-0.5">
                    <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-oz-faint">
                      {t(`nav.cat.${cat}` as MessageKey)}
                    </div>
                    {items.map((p) => {
                      const Icon = p.icon;
                      return (
                        <div
                          key={p.id}
                          className="px-2 py-0.5 flex items-center justify-between gap-1 hover:bg-oz-surface"
                        >
                          <TextButton
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              dockController.openOrFocusPanel(p.id);
                              setPanelMenuOpen(false);
                            }}
                            className="flex-1 px-1 py-1 flex items-center justify-between gap-2 text-xs text-oz-text cursor-pointer text-left min-w-0"
                          >
                            <span className="inline-flex items-center gap-2 min-w-0">
                              <Icon className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
                              <span className="truncate">{p.title}</span>
                            </span>
                            {p.allowMultiple && (
                              <span className="text-[10px] font-mono text-oz-faint shrink-0">
                                {t('nav.multiInstance')}
                              </span>
                            )}
                          </TextButton>
                          <TextButton
                            type="button"
                            title={t('nav.popout')}
                            onClick={() => {
                              void openPopoutPanelWindow(p.id, p.title);
                              setPanelMenuOpen(false);
                            }}
                            className="h-6 w-6 inline-flex items-center justify-center rounded text-oz-faint hover:text-oz-accent-text hover:bg-oz-elevated cursor-pointer shrink-0"
                          >
                            <ExternalLink className="w-3 h-3" />
                          </TextButton>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {onOpenCommandPalette && (
          <Button
            variant="secondary"
            size="sm"
            mono
            onClick={onOpenCommandPalette}
            title={`${t('nav.cmdPalette')} (Ctrl+K)`}
            className="text-oz-muted hover:text-oz-text border-oz-border"
          >
            <Search className="w-3.5 h-3.5 text-oz-faint" />
            <span className="hidden min-[960px]:inline font-sans">{t('nav.cmdPalette')}</span>
            <kbd className="text-[10px] text-oz-faint">Ctrl+K</kbd>
          </Button>
        )}
      </div>
    </header>
  );
};
