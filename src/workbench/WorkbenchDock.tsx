// SPDX-License-Identifier: BSD-3-Clause
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BuiltInContextMenuItem,
  DockviewReact,
  DockviewReadyEvent,
  DockviewTheme,
  GetTabContextMenuItemsParams,
  IDockviewHeaderActionsProps,
  IDockviewPanel,
  IWatermarkPanelProps,
  ReactContextMenuItemConfig,
} from 'dockview-react';
import 'dockview/dist/styles/dockview.css';
import './dockview-theme.css';
import { ExternalLink, Maximize2, Minimize2, Plus, RotateCcw } from 'lucide-react';
import { getThemeById } from '../theme/themes';
import { useUiStore } from '../stores';
import { buildDockviewComponentsMap, WORKBENCH_PANELS } from './panelRegistry';
import { dockController } from './dockController';
import { useI18n } from '../i18n';
import { Button } from '../ui';

const detachPanel = (panel: IDockviewPanel) => {
  void dockController.detachPanel(panel).catch(error =>
    useUiStore.getState().setErrorBanner(error instanceof Error ? error.message : String(error)));
};

const RightGroupActions: React.FC<IDockviewHeaderActionsProps> = ({ containerApi, group }) => {
  const { t } = useI18n();
  const [isMaximized, setIsMaximized] = useState<boolean>(() =>
    containerApi.hasMaximizedGroup()
  );

  useEffect(() => {
    const disposable = containerApi.onDidMaximizedGroupChange(() => {
      setIsMaximized(containerApi.hasMaximizedGroup());
    });
    return () => disposable.dispose();
  }, [containerApi]);

  const toggleMaximize = () => {
    if (group.api.isMaximized()) {
      group.api.exitMaximized();
    } else {
      group.api.maximize();
    }
  };

  const handlePopoutActive = () => {
    const active = group.activePanel;
    if (!active) return;
    detachPanel(active);
  };

  return (
    <div className="h-full flex items-center gap-0.5 px-1.5">
      <button
        type="button"
        onClick={() => dockController.spawnMemoryWindow()}
        title={t('nav.newMemory')}
        className="h-5 w-5 inline-flex items-center justify-center rounded text-oz-muted hover:text-oz-accent-text hover:bg-oz-elevated transition-colors cursor-pointer"
      >
        <Plus className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={handlePopoutActive}
        title={t('dock.popout')}
        className="h-5 w-5 inline-flex items-center justify-center rounded text-oz-muted hover:text-oz-accent-text hover:bg-oz-elevated transition-colors cursor-pointer"
      >
        <ExternalLink className="w-3 h-3" />
      </button>
      <button
        type="button"
        onClick={toggleMaximize}
        title={isMaximized ? t('dock.restore') : t('dock.maximize')}
        className="h-5 w-5 inline-flex items-center justify-center rounded text-oz-muted hover:text-oz-text hover:bg-oz-elevated transition-colors cursor-pointer"
      >
        {isMaximized ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
      </button>
    </div>
  );
};

const EmptyWorkbenchWatermark: React.FC<IWatermarkPanelProps> = () => {
  const { t } = useI18n();
  return (
    <div className="h-full w-full flex flex-col items-center justify-center gap-4 p-6 bg-oz-canvas text-center">
      <div className="space-y-1">
        <div className="font-display text-sm font-semibold text-oz-text">
          {t('dock.emptyTitle')}
        </div>
        <div className="text-xs text-oz-muted">{t('dock.emptyHint')}</div>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 max-w-md">
        <Button
          variant="accent"
          size="sm"
          onClick={() => dockController.resetActivePerspective()}
        >
          <RotateCcw className="w-3.5 h-3.5" />
          {t('dock.restoreDefault')}
        </Button>
        {WORKBENCH_PANELS.slice(0, 5).map((p) => {
          const Icon = p.icon;
          return (
            <Button
              key={p.id}
              variant="secondary"
              size="sm"
              onClick={() => dockController.openOrFocusPanel(p.id)}
            >
              <Icon className="w-3.5 h-3.5 text-oz-accent-text" />
              {p.title}
            </Button>
          );
        })}
      </div>
    </div>
  );
};

export const WorkbenchDock: React.FC = React.memo(function WorkbenchDock() {
  const { t } = useI18n();
  const themeId = useUiStore((s) => s.themeId);
  const density = useUiStore((s) => s.density);
  const activeTheme = useMemo(() => getThemeById(themeId), [themeId]);
  const components = useMemo(() => buildDockviewComponentsMap(), []);
  const host = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const disposablesRef = useRef<Array<{ dispose: () => void }>>([]);

  const dockviewTheme = useMemo<DockviewTheme>(
    () => ({
      name: 'probex',
      className: 'dockview-theme-probex',
      colorScheme: activeTheme.isDark ? 'dark' : 'light',
      gap: 0,
      dndOverlayMounting: 'absolute',
      dndPanelOverlay: 'group',
    }),
    [activeTheme.isDark]
  );

  const handleReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    dockController.attachApi(api);

    const scheduleSave = () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        dockController.saveActiveLayout();
      }, 300);
    };

    disposablesRef.current.push(
      api.onDidLayoutChange(({ reasons }) => {
        if (reasons.has('geometry') || reasons.has('structure')) dockController.updateDefaultLayout();
        scheduleSave();
      })
    );
  }, []);

  useEffect(() => {
    // Dockview commits its ResizeObserver measurement on the next frame.
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => dockController.updateDefaultLayout());
    });
    resize.observe(host.current!);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      for (const d of disposablesRef.current) d.dispose();
      disposablesRef.current = [];
      dockController.detachApi();
    };
  }, []);

  const getTabContextMenuItems = useCallback(
    (
      params: GetTabContextMenuItemsParams
    ): Array<BuiltInContextMenuItem | ReactContextMenuItemConfig> => {
      const panel = params.panel;
      return [
        {
          label: t('dock.popout'),
          action: () => detachPanel(panel),
        },
        {
          label: t('nav.newMemory'),
          action: () => dockController.spawnMemoryWindow(),
        },
        'separator',
        'maximize',
        'close',
        'closeOthers',
        'separator',
        {
          label: t('nav.resetLayout'),
          action: () => dockController.resetActivePerspective(),
        },
      ];
    },
    [t]
  );

  return (
    <div
      ref={host}
      data-density={density}
      className="flex-1 min-h-0 min-w-0 relative overflow-hidden dockview-theme-probex"
    >
      <DockviewReact
        theme={dockviewTheme}
        components={components}
        rightHeaderActionsComponent={RightGroupActions}
        watermarkComponent={EmptyWorkbenchWatermark}
        getTabContextMenuItems={getTabContextMenuItems}
        onReady={handleReady}
      />
    </div>
  );
});
