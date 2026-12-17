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
        this.api.panels.find((p) => p.id === panelId || p.id.startsWith(`${panelId}-`));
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
}

export const dockController = new WorkbenchDockController();
