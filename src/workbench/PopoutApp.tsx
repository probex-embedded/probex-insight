// SPDX-License-Identifier: BSD-3-Clause
import type { IDockviewPanelProps } from 'dockview-react';
import React, { useEffect, useMemo, useState } from 'react';
import { useI18n, workspaceNotice } from '../i18n';
import { returnPopoutPanel, startPopoutWindowSyncClient } from '../services/windowSync';
import { useDebugStore, useSessionStore, useUiStore } from '../stores';
import { getThemeById } from '../theme/themes';
import { Badge, Button } from '../ui';
import { getPanelDefinition, PanelId } from './panelRegistry';

interface PopoutAppProps {
  panelId: PanelId;
  title: string;
  params?: Record<string, unknown>;
  detachId?: string;
}

export const PopoutApp: React.FC<PopoutAppProps> = ({ panelId, title, params, detachId }) => {
  const { locale, t } = useI18n();
  const [returning, setReturning] = useState(false);
  const [returnError, setReturnError] = useState<string | null>(null);
  const dockBack = async () => {
    setReturning(true);
    setReturnError(null);
    try {
      if (!await returnPopoutPanel()) setReturnError(t('dock.returnFailed'));
    } catch (error) {
      setReturnError(error instanceof Error ? error.message : String(error));
    } finally {
      setReturning(false);
    }
  };
  const diskNotice = useUiStore((s) => s.diskNotice);
  const errorBanner = useUiStore((s) => s.errorBanner);
  const reason = useDebugStore((s) => s.stopLabel);
  const lost = useDebugStore((s) => !!s.disconnectedSnapshot);
  const core = useSessionStore((s) => s.activeCoreIndex);
  const attached = useSessionStore((s) => !!s.probexSession?.activeTransport);
  const themeId = useUiStore((s) => s.themeId);
  const status = useDebugStore((s) => s.status);
  const def = useMemo(() => getPanelDefinition(panelId), [panelId]);
  const Icon = def.icon;
  const PanelComponent = def.component;

  useEffect(() => {
    const activeTheme = getThemeById(themeId);
    document.documentElement.dataset.theme = activeTheme.id;
    document.documentElement.style.colorScheme = activeTheme.isDark ? 'dark' : 'light';
    if (activeTheme.isDark) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  }, [themeId]);

  useEffect(() => {
    document.title = `ProbeX Insight — ${title}`;
    return startPopoutWindowSyncClient();
  }, [title]);

  const fakeDockProps = useMemo(
    () =>
      ({
        params: params ?? {},
        api: {} as IDockviewPanelProps['api'],
        containerApi: {} as IDockviewPanelProps['containerApi'],
      }) as IDockviewPanelProps,
    [params]
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-oz-canvas text-oz-text overflow-hidden">
      <header className="h-8 px-3 bg-oz-panel border-b border-oz-border flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
          <span className="text-xs font-semibold text-oz-text truncate">{title}</span>
          <Badge tone="neutral">Pop-out</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {detachId && (
            <Button size="xs" variant="secondary" onClick={() => void dockBack()} disabled={returning}>
              {t('dock.return')}
            </Button>
          )}
          <Badge tone={status === 'running' ? 'success' : status === 'fault' ? 'danger' : 'warning'}>
            {attached && 'CPU' + core + ' · '}
            {lost
              ? workspaceNotice(locale, '连接丢失 · 只读')
              : status === 'halted' && reason
                ? workspaceNotice(locale, reason)
                : !attached
                  ? workspaceNotice(locale, '未连接')
                  : status.toUpperCase()}
          </Badge>
        </div>
      </header>
      {(returnError || errorBanner) && (
        <div role="alert" className="text-xs px-3 py-1 text-oz-danger-text border-b border-oz-border">
          {returnError ?? workspaceNotice(locale, errorBanner!)}
        </div>
      )}
      {diskNotice && (
        <div role="status" className="text-xs px-3 py-1 text-oz-muted border-b border-oz-border">
          {workspaceNotice(locale, diskNotice)}
        </div>
      )}
      <main className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
        <PanelComponent {...fakeDockProps} />
      </main>
    </div>
  );
};
