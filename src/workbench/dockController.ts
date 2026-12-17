// SPDX-License-Identifier: BSD-3-Clause
import type { DockviewApi, SerializedDockview } from 'dockview-react';
import { getPanelDefinition, PanelId } from './panelRegistry';
import {
  buildDefaultPerspectiveLayout,
  PerspectiveId,
  storageKeyForPerspective,
} from './perspectives';

export const STORAGE_ACTIVE_PERSPECTIVE_KEY = 'probex.dock.activePerspective';

class WorkbenchDockController {
  private api: DockviewApi | null = null;
  private suffix = '';
  private activePerspective: PerspectiveId = this.readStoredPerspective();
  private memoryInstanceCounter = 1;
  private listeners = new Set<() => void>();

  private readStoredPerspective(): PerspectiveId {
    const saved = localStorage.getItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + this.suffix);
    if (
      saved === 'debug' ||
      saved === 'scope-trace' ||
      saved === 'post-mortem' ||
      saved === 'hardware'
    ) {
      return saved;
    }
    return 'debug';
  }

  bindWorkspace(key: string, inherit: boolean) {
    const suffix = '.' + key;
    if (this.suffix === suffix) return;
    this.saveActiveLayout();
    this.suffix = suffix;
    const existing = localStorage.getItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + suffix);
    if (!existing && this.api && inherit) {
      this.saveActiveLayout();
      return;
    }
    this.activePerspective = this.readStoredPerspective();
    this.emit();
    if (this.api) this.loadPerspectiveIntoApi(this.activePerspective, false);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }

  getActivePerspective(): PerspectiveId {
    return this.activePerspective;
  }

  attachApi(api: DockviewApi): void {
    this.api = api;
    this.loadPerspectiveIntoApi(this.activePerspective, false);
  }

  detachApi(): void {
    this.api = null;
  }

  saveActiveLayout(): void {
    if (!this.api) return;
    try {
      const serialized = this.api.toJSON();
      localStorage.setItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + this.suffix, this.activePerspective);
      localStorage.setItem(
        storageKeyForPerspective(this.activePerspective) + this.suffix,
        JSON.stringify(serialized)
      );
    } catch {
      // ignore storage quota errors
    }
  }

  switchPerspective(id: PerspectiveId): void {
    if (this.activePerspective === id && this.api && this.api.panels.length > 0) return;
    this.saveActiveLayout();
    this.activePerspective = id;
    localStorage.setItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + this.suffix, id);
    this.emit();
    if (this.api) {
      this.loadPerspectiveIntoApi(id, false);
    }
  }

  resetActivePerspective(): void {
    localStorage.removeItem(storageKeyForPerspective(this.activePerspective) + this.suffix);
    if (this.api) {
      this.loadPerspectiveIntoApi(this.activePerspective, true);
    }
  }

  private loadPerspectiveIntoApi(id: PerspectiveId, forceDefault: boolean): void {
    if (!this.api) return;
    if (!forceDefault) {
      try {
        const raw = localStorage.getItem(storageKeyForPerspective(id) + this.suffix);
        if (raw) {
          const parsed = JSON.parse(raw) as SerializedDockview;
          if (parsed && parsed.grid && Object.keys(parsed.panels || {}).length > 0) {
            this.api.fromJSON(parsed);
            for (const panel of this.api.panels) {
              const match = /^memory-hex-(\d+)$/.exec(panel.id);
              if (match) this.memoryInstanceCounter = Math.max(this.memoryInstanceCounter, Number(match[1]));
            }
            return;
          }
        }
      } catch {
        // fall back to default layout
      }
    }
    buildDefaultPerspectiveLayout(this.api, id);
    this.saveActiveLayout();
  }

  openOrFocusPanel(
    panelId: PanelId,
    opts?: {
      direction?: 'within' | 'right' | 'below' | 'left' | 'above';
      params?: Record<string, unknown>;
    }
  ): void {
    if (!this.api) return;
    const def = getPanelDefinition(panelId);

    // If singleton or default focus requested, activate existing panel first
    if (!def.allowMultiple) {
      const existing = this.api.getPanel(panelId);
      if (existing) {
        existing.api.setActive();
        return;
      }
    } else if (!opts?.params) {
      const existing =
        this.api.getPanel(panelId) ??
        (panelId === 'live-scope'
          ? undefined
          : this.api.panels.find((p) => p.id === panelId || p.id.startsWith(`${panelId}-`)));
      if (existing) {
        existing.api.setActive();
        return;
      }
    }

    const activePanel = this.api.activePanel;
    const instanceId = def.allowMultiple
      ? this.api.getPanel(panelId)
        ? `${panelId}-${++this.memoryInstanceCounter}`
        : panelId
      : panelId;

    const title =
      panelId === 'memory-hex'
        ? `Memory #${instanceId === 'memory-hex' ? 1 : this.memoryInstanceCounter}`
        : def.title;

    const created = this.api.addPanel({
      id: instanceId,
      component: panelId,
      title,
      params: opts?.params,
      position: activePanel
        ? { referencePanel: activePanel, direction: opts?.direction ?? 'within' }
        : undefined,
    });
    created.api.setActive();
  }

  spawnMemoryWindow(baseAddr?: number): void {
    if (!this.api) return;
    const num = ++this.memoryInstanceCounter;
    const activePanel = this.api.activePanel;
    const existingMem = this.api.panels.find((p) => p.id.startsWith('memory-hex'));
    const refPanel = existingMem ?? activePanel;
    const panel = this.api.addPanel({
      id: `memory-hex-${num}`,
      component: 'memory-hex',
      title:
        baseAddr !== undefined
          ? `Mem 0x${(baseAddr >>> 0).toString(16).padStart(8, '0')}`
          : `Memory #${num}`,
      params: {
        initialBaseAddr: baseAddr,
        followGlobalFocus: false,
      },
      position: refPanel
        ? { referencePanel: refPanel, direction: existingMem ? 'right' : 'below' }
        : undefined,
    });
    panel.api.setActive();
  }

  /** Opens or focuses a Dockview Live Scope panel dedicated to a single watch signal. */
  spawnSignalScopePanel(
    watch: { id: string; name: string },
    opts?: {
      direction?: 'within' | 'right' | 'below' | 'left' | 'above';
      referencePanelId?: string;
      initialWidth?: number;
      initialHeight?: number;
    }
  ): string | null {
    if (!this.api) return null;
    const panelId = `live-scope-ch-${encodeURIComponent(watch.id)}`;
    const title = `Scope · ${watch.name}`;
    const existing = this.api.getPanel(panelId);
    if (existing) {
      existing.api.setTitle(title);
      existing.api.setActive();
      return panelId;
    }

    const explicitRef = opts?.referencePanelId ? this.api.getPanel(opts.referencePanelId) : undefined;
    const existingChannelPanels = this.api.panels.filter((p) => p.id.startsWith('live-scope-ch-'));
    const lastChannelPanel = existingChannelPanels.at(-1);
    const masterScopePanel = this.api.getPanel('live-scope');
    const watchPanel = this.api.getPanel('watch-locals');

    let referencePanel = explicitRef;
    let direction = opts?.direction;
    if (!referencePanel) {
      if (lastChannelPanel) {
        referencePanel = lastChannelPanel;
        direction = 'below';
      } else if (masterScopePanel) {
        referencePanel = masterScopePanel;
        direction = 'below';
      } else if (watchPanel) {
        referencePanel = watchPanel;
        direction = 'right';
      } else {
        referencePanel = this.api.activePanel;
        direction = 'below';
      }
    }

    const created = this.api.addPanel({
      id: panelId,
      component: 'live-scope',
      title,
      params: {
        channelId: watch.id,
        channelName: watch.name,
      },
      position: referencePanel
        ? { referencePanel, direction: direction ?? 'below' }
        : undefined,
      initialWidth: opts?.initialWidth,
      initialHeight: opts?.initialHeight,
    });
    created.api.setActive();
    this.saveActiveLayout();
    return panelId;
  }

  /** Splits active scope channels into stacked vertical Dockview panels alongside Live Scope. */
  splitSignalsToDockPanels(watches: Array<{ id: string; name: string }>): string[] {
    if (!this.api || watches.length === 0) return [];
    const master = this.api.getPanel('live-scope');
    const createdIds: string[] = [];
    let colHeight = 0;

    for (let i = 0; i < watches.length; i++) {
      const watch = watches[i]!;
      const existing = this.api.getPanel(`live-scope-ch-${encodeURIComponent(watch.id)}`);
      if (existing) {
        if (i === 0) colHeight = existing.group?.api?.height ?? 0;
        createdIds.push(existing.id);
        continue;
      }

      if (i === 0) {
        const masterWidth = master?.group?.api?.width ?? 0;
        const id = this.spawnSignalScopePanel(watch, {
          referencePanelId: master ? 'live-scope' : undefined,
          direction: master ? 'right' : undefined,
          initialWidth: masterWidth > 320 ? Math.round(masterWidth * 0.56) : undefined,
        });
        if (!id) continue;
        createdIds.push(id);
        colHeight = this.api.getPanel(id)?.group?.api?.height ?? master?.group?.api?.height ?? 0;
      } else {
        const prevId = createdIds[createdIds.length - 1]!;
        const remaining = watches.length - i;
        const id = this.spawnSignalScopePanel(watch, {
          referencePanelId: prevId,
          direction: 'below',
          initialHeight:
            colHeight > 0 ? Math.max(88, Math.round((colHeight * remaining) / watches.length)) : undefined,
        });
        if (id) createdIds.push(id);
      }
    }
    return createdIds;
  }
}

export const dockController = new WorkbenchDockController();
