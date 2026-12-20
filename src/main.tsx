// SPDX-License-Identifier: BSD-3-Clause
import { publishStops } from './controllers/webSnapshot';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import { createRoot } from 'react-dom/client';
import { restoreLastWorkspace } from './controllers/workspaceIoController';
import App from './App';
import { startStopMonitor } from './controllers/stopMonitor';
import { PopoutApp } from './workbench/PopoutApp';
import { PanelId, WORKBENCH_PANELS } from './workbench/panelRegistry';
import './index.css';

const params = new URLSearchParams(window.location.search);
const popoutId = params.get('popout');
const validPanel = WORKBENCH_PANELS.find((p) => p.id === popoutId);

if (validPanel) {
  let parsedParams: Record<string, unknown> | undefined;
  const rawParams = params.get('params');
  if (rawParams) {
    try {
      parsedParams = JSON.parse(rawParams) as Record<string, unknown>;
    } catch {
      parsedParams = undefined;
    }
  }
  const title = params.get('title') || validPanel.title;
  createRoot(document.getElementById('root')!).render(
    <PopoutApp panelId={validPanel.id as PanelId} title={title} params={parsedParams} detachId={params.get('detachId') || undefined} />
  );
} else {
  const stop = startStopMonitor();
  publishStops();
  import.meta.hot?.dispose(stop);
  const root = document.getElementById('root')!;
  root.textContent = '正在恢复调试工作区…';
  void restoreLastWorkspace().finally(() => createRoot(root).render(<App />));
}
