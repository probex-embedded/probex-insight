// SPDX-License-Identifier: BSD-3-Clause
import type { DockviewApi, IDockviewPanel, SerializedDockview } from 'dockview-react';
import { translate, useI18nStore } from '../i18n';
import { newWindowToken, openPopoutPanelWindow, type PopoutPanelState } from '../services/windowSync';
import { useUiStore } from '../stores';
import { getPanelDefinition, PanelId } from './panelRegistry';
import {
  arrangeDefaultPerspective,
  defaultGroups,
  PerspectiveId,
  storageKeyForPerspective,
} from './perspectives';

export const STORAGE_ACTIVE_PERSPECTIVE_KEY = 'probex.dock.activePerspective';

type Edge = 'left' | 'right' | 'above' | 'below';
type PanelState = ReturnType<IDockviewPanel['toJSON']>;
type ParkedTab = {
  panel: PanelState;
  groupId: string;
  order: string[];
  fallback?: { groupId: string; direction: Edge };
  size: { initialWidth: number; initialHeight: number };
  state?: PopoutPanelState;
};
type DetachedPanel = { scope: string; panelId: string; tab?: ParkedTab };
type Layout = SerializedDockview & {
  // Older snapshots cannot tell us if the user moved a splitter. Keep them intact.
  responsive?: boolean;
  parkedTabs?: ParkedTab[];
  inspectorTab?: ReturnType<typeof useUiStore.getState>['inspectorTab'];
};

// Dockview serializes maximizedNode in the grid but omits it from SerializedDockview.
const maximized = (grid: Layout['grid']) => 'maximizedNode' in grid && !!grid.maximizedNode;

function sameArrangement(a: Layout['grid'], b: Layout['grid']) {
  // Dockview resizes its splits proportionally with the host. A change in
  // split sizes at a fixed host size, however, is a user edit.
  const resized = a.width !== b.width || a.height !== b.height || maximized(a) || maximized(b);
  const shape = (grid: Layout['grid']) => JSON.stringify(grid.root, (key, value) =>
    key === 'activeView' || (resized && key === 'size') ? undefined : value);
  return a.orientation === b.orientation && shape(a) === shape(b);
}

// Opening an extra panel can split a group and redistribute every splitter.
// Only ignore that redistribution when the surviving tabs kept their slots.
function tabGroups(node: Layout['grid']['root']): { id: string; views: string[] }[] {
  return Array.isArray(node.data) ? node.data.flatMap(tabGroups) : [node.data];
}

function onlyExtraTabsChanged(before: Layout['grid'], after: Layout['grid'], required: Set<string>) {
  const a = tabGroups(before.root);
  const b = tabGroups(after.root);
  const ids = new Set(b.flatMap(g => g.views));
  if ([...required].some(id => !ids.has(id))) return false;
  const old = new Set(a.flatMap(g => g.views));
  if (old.size === ids.size && [...old].every(id => ids.has(id))) return false;
  const retained = (groups: typeof a) => groups.flatMap(g => {
    const views = g.views.filter(id => old.has(id) && ids.has(id));
    return views.length ? [[g.id, ...views]] : [];
  });
  return JSON.stringify(retained(a)) === JSON.stringify(retained(b));
}

// Locate a logical tab slot by surviving siblings, without reordering any
// tabs the user moved while this one was out of the dock.
function tabIndex(order: string[], id: string, visible: string[]) {
  const i = order.indexOf(id);
  for (let n = i + 1; n < order.length; n++) {
    const next = visible.indexOf(order[n]!);
    if (next !== -1) return next;
  }
  for (let n = i - 1; n >= 0; n--) {
    const previous = visible.indexOf(order[n]!);
    if (previous !== -1) return previous + 1;
  }
  return Math.min(i < 0 ? visible.length : i, visible.length);
}

const validAddress = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;

function rememberPanelState(tab: ParkedTab, state: PopoutPanelState): ParkedTab | undefined {
  if (tab.panel.contentComponent !== state.panel) return;
  if (state.panel === 'memory-hex') {
    if (tab.panel.params?.followGlobalFocus !== false || !validAddress(state.address)) return;
    return {
      ...tab, state,
      panel: {
        ...tab.panel, title: 'Mem 0x' + state.address.toString(16).padStart(8, '0'),
        params: { ...tab.panel.params, initialBaseAddr: state.address, followGlobalFocus: false },
      },
    };
  }
  if (state.panel === 'inspector' && (state.tab === 'registers' || state.tab === 'peripherals'))
    return { ...tab, state };
}

function closestGroup(api: DockviewApi, panel: IDockviewPanel) {
  const box = panel.group.element.getBoundingClientRect();
  let best: { groupId: string; direction: Edge; distance: number } | undefined;
  for (const group of api.groups) {
    if (group === panel.group || group.api.location.type !== 'grid') continue;
    const target = group.element.getBoundingClientRect();
    if (!target.width || !target.height) continue;
    const dx = (box.left + box.right - target.left - target.right) / 2;
    const dy = (box.top + box.bottom - target.top - target.bottom) / 2;
    const distance = Math.hypot(dx, dy);
    const overlapsVertically = box.top < target.bottom && target.top < box.bottom;
    const overlapsHorizontally = box.left < target.right && target.left < box.right;
    const horizontal = overlapsVertically !== overlapsHorizontally ? overlapsVertically : Math.abs(dx) >= Math.abs(dy);
    const direction = horizontal ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'above' : 'below');
    if (!best || distance < best.distance) best = { groupId: group.id, direction, distance };
  }
  return best;
}

class WorkbenchDockController {
  private api: DockviewApi | null = null;
  private defaultGrid?: Layout['grid'];
  private suffix = '';
  private activePerspective: PerspectiveId = this.readStoredPerspective();
  private memoryInstanceCounter = 1;
  private listeners = new Set<() => void>();
  private detached = new Map<string, DetachedPanel>();
  // Keep failed recoveries in the persisted journal rather than dropping them
  // on the next ordinary layout edit.
  private unrestored = new Map<string, ParkedTab[]>();
  private unsavedLayouts = new Map<string, Layout>();

  private get scope() { return storageKeyForPerspective(this.activePerspective) + this.suffix; }

  private isDetached(panelId?: string) {
    return [...this.detached.values()].some(p => !!p.tab && p.scope === this.scope &&
      (panelId === undefined || panelId === p.panelId));
  }

  private journal() {
    return [
      ...(this.unrestored.get(this.scope) ?? []),
      ...[...this.detached.values()].flatMap(p => p.scope === this.scope && p.tab ? [p.tab] : []),
    ];
  }

  private defaultTabs(grid: Layout['grid']) {
    return new Set<string>(defaultGroups(this.activePerspective, grid.width, grid.height).flatMap(g => g.tabs));
  }

  private keepDefaults(layout: SerializedDockview) {
    if (!this.defaultGrid) return false;
    if (this.journal().length || (!sameArrangement(this.defaultGrid, layout.grid) &&
        !onlyExtraTabsChanged(this.defaultGrid, layout.grid, this.defaultTabs(layout.grid)))) {
      this.defaultGrid = undefined;
      return false;
    }
    return true;
  }

  private arrangeDefaults() {
    const api = this.api!;
    arrangeDefaultPerspective(api, this.activePerspective);
    this.defaultGrid = api.toJSON().grid;
  }

  // Called after Dockview has measured the host, and on divider/tab edits.
  updateDefaultLayout() {
    const api = this.api;
    const baseline = this.defaultGrid;
    if (!api || !baseline || !api.width || !api.height || api.hasMaximizedGroup()) return;
    const layout = api.toJSON();
    if (!this.keepDefaults(layout)) return;
    // Pause reflow while extra panels are open. Record their geometry too,
    // so a subsequent divider drag is still recognized as a custom layout.
    if (api.panels.length > this.defaultTabs(layout.grid).size) {
      this.defaultGrid = layout.grid;
    } else if (maximized(baseline) || api.width !== baseline.width || api.height !== baseline.height ||
        !sameArrangement(baseline, layout.grid)) {
      this.arrangeDefaults();
    }
  }

  private snapshot(): Layout | undefined {
    const api = this.api;
    if (!api) return;
    const layout = api.toJSON();
    const tabs = this.journal().filter(tab => !Object.hasOwn(layout.panels, tab.panel.id));
    return {
      ...layout,
      responsive: this.keepDefaults(layout) || undefined,
      parkedTabs: tabs.length ? tabs : undefined,
      inspectorTab: useUiStore.getState().inspectorTab,
    };
  }

  private readLayout(scope: string): Layout | undefined {
    const unsaved = this.unsavedLayouts.get(scope);
    if (unsaved) return unsaved;
    try {
      const raw = localStorage.getItem(scope);
      if (!raw) return;
      const layout = JSON.parse(raw) as Layout;
      if (!layout?.grid || !layout.panels) return;
      return layout;
    } catch { /* use a default layout for invalid or inaccessible storage */ }
  }

  private writeLayout(scope: string, layout: Layout) {
    try {
      localStorage.setItem(scope, JSON.stringify(layout));
      this.unsavedLayouts.delete(scope);
      return true;
    } catch {
      return false;
    }
  }

  private persistInactive(scope: string, tab: ParkedTab) {
    const layout = this.readLayout(scope);
    if (!layout) return false;
    const id = tab.panel.id;
    if (!layout.parkedTabs?.some(item => item.panel.id === id)) return false;
    return this.writeLayout(scope, {
      ...layout,
      parkedTabs: layout.parkedTabs.map(item => item.panel.id === id ? tab : item),
    });
  }

  private parkPanel(panel: IDockviewPanel, state?: PopoutPanelState): ParkedTab {
    const group = panel.group;
    const order = group.panels.map(p => p.id);
    // A second detach from the same group must still see the first tab's
    // position. Reinsert the parked IDs into the logical order, not the UI.
    for (const tab of this.journal()) {
      if (tab.groupId === group.id && !order.includes(tab.panel.id)) {
        order.splice(tabIndex(tab.order, tab.panel.id, order), 0, tab.panel.id);
      }
    }
    return {
      panel: panel.toJSON(), groupId: group.id, order, state,
      fallback: closestGroup(this.api!, panel),
      size: { initialWidth: group.api.width, initialHeight: group.api.height },
    };
  }

  private restoreTab(api: DockviewApi, tab: ParkedTab, activate = false) {
    const { panel, groupId, order, fallback, size } = tab;
    if (api.getPanel(panel.id)) return;
    // When the last tab left, Dockview may have removed the group. If a
    // sibling already returned, join its new group rather than creating a
    // second group for the same original row.
    const group = api.getGroup(groupId) ?? order.map(id => api.getPanel(id)?.group).find(Boolean);
    const relative = fallback && api.getGroup(fallback.groupId);
    const position = group
      ? { referenceGroup: group.id, direction: 'within' as const, index: tabIndex(order, panel.id, group.panels.map(p => p.id)) }
      : relative && fallback
        ? { referenceGroup: relative.id, direction: fallback.direction }
        : undefined;
    const restored = api.addPanelFromJSON(panel, {
      position, inactive: !activate, ...(!group && relative ? size : {}),
    });
    if (activate) restored.api.setActive();
    if (tab.state?.panel === 'inspector') useUiStore.setState({ inspectorTab: tab.state.tab });
    return restored;
  }

  private restoreLayout(layout: Layout) {
    const api = this.api;
    if (!api) return;
    this.defaultGrid = undefined;
    api.fromJSON(layout);
    if (layout.inspectorTab === 'registers' || layout.inspectorTab === 'peripherals')
      useUiStore.setState({ inspectorTab: layout.inspectorTab });
    for (const panel of api.panels) {
      if (this.isDetached(panel.id)) api.removePanel(panel);
    }
    const unresolved: ParkedTab[] = [];
    if (Array.isArray(layout.parkedTabs)) {
      for (const tab of layout.parkedTabs) {
        if (!tab?.panel?.id || !Array.isArray(tab.order) || this.isDetached(tab.panel.id)) continue;
        try { this.restoreTab(api, tab); }
        catch { unresolved.push(tab); }
      }
    }
    if (unresolved.length) this.unrestored.set(this.scope, unresolved);
    else this.unrestored.delete(this.scope);
    if (layout.responsive && !layout.parkedTabs?.length && !this.isDetached()) {
      // Moving groups while maximized would invalidate Dockview's restore path.
      if (maximized(layout.grid)) this.defaultGrid = layout.grid;
      else if (api.panels.length > this.defaultTabs(layout.grid).size) this.defaultGrid = api.toJSON().grid;
      else this.arrangeDefaults();
    }
    for (const panel of api.panels) {
      const match = /^memory-hex-(\d+)$/.exec(panel.id);
      if (match) this.memoryInstanceCounter = Math.max(this.memoryInstanceCounter, Number(match[1]));
    }
  }

  async detachPanel(panel: IDockviewPanel) {
    const api = this.api;
    if (!api || api.getPanel(panel.id) !== panel) return;
    const component = panel.api.component as PanelId;
    const title = panel.title || getPanelDefinition(component).title;
    const detachId = newWindowToken();
    const record: DetachedPanel = { scope: this.scope, panelId: panel.id };
    if ([...this.detached.values()].some(p => p.scope === record.scope && p.panelId === record.panelId)) return;
    this.detached.set(detachId, record);
    const base = panel.params?.initialBaseAddr;
    const initial: PopoutPanelState | undefined = component === 'inspector'
      ? { panel: 'inspector', tab: useUiStore.getState().inspectorTab }
      : component === 'memory-hex' && panel.params?.followGlobalFocus === false && validAddress(base)
        ? { panel: 'memory-hex', address: base } : undefined;
    const persist = (tab: ParkedTab) => this.api && this.scope === record.scope
      ? this.saveActiveLayout()
      : this.persistInactive(record.scope, tab);
    const onState = (state: PopoutPanelState) => {
      const old = record.tab;
      if (!old) return false;
      const updated = rememberPanelState(old, state);
      if (!updated) return false;
      record.tab = updated;
      if (persist(updated)) return true;
      record.tab = old;
      return false;
    };
    try {
      await openPopoutPanelWindow(component, title, panel.params, {
        detachId, state: initial, onState,
        onReady: () => {
          if (record.tab) return true;
          if (this.api !== api || this.scope !== record.scope || api.getPanel(panel.id) !== panel) return false;
          // Checkpoint the existing dock before moving a live panel, then
          // atomically store its absence together with its recovery slot.
          if (!this.saveActiveLayout()) return false;
          const tab = this.parkPanel(panel, initial);
          record.tab = tab;
          api.removePanel(panel);
          if (this.saveActiveLayout()) return true;
          record.tab = undefined;
          this.restoreTab(api, tab, true);
          this.saveActiveLayout(); // replace the provisional volatile snapshot after rollback
          return false;
        },
        onReturn: state => {
          if (state && !onState(state)) return false;
          const tab = record.tab;
          const current = this.api;
          if (!tab) {
            this.detached.delete(detachId);
            return true;
          }
          if (!current || this.scope !== record.scope) {
            // The original view is not displayed. Keep the journal entry so
            // its next activation restores the panel (not the current view).
            if (!this.persistInactive(record.scope, tab)) return false;
            this.detached.delete(detachId);
            return true;
          }
          try {
            const inspectorTab = useUiStore.getState().inspectorTab;
            const restored = this.restoreTab(current, tab, true);
            this.detached.delete(detachId);
            if (this.saveActiveLayout()) return true;
            this.detached.set(detachId, record);
            if (restored) current.removePanel(restored);
            if (tab.state?.panel === 'inspector') useUiStore.setState({ inspectorTab });
            this.saveActiveLayout(); // preserve the still-detached state in memory
            return false;
          } catch (error) {
            useUiStore.getState().setErrorBanner(String(error));
            return false;
          }
        },
      });
    } catch (error) {
      if (!record.tab) this.detached.delete(detachId);
      throw error;
    }
  }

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
    const inherited = inherit ? this.snapshot() : undefined;
    this.checkpointBeforeNavigation();
    this.suffix = suffix;
    const existing = localStorage.getItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + suffix);
    if (!existing && this.api && inherited) {
      // New builds inherit the logical workspace, not just the visible tabs.
      this.restoreLayout(inherited);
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
    this.defaultGrid = undefined;
  }

  saveActiveLayout(): boolean {
    try {
      const layout = this.snapshot();
      if (!layout) return false;
      if (!this.writeLayout(this.scope, layout)) {
        this.unsavedLayouts.set(this.scope, layout);
        return false;
      }
      try { localStorage.setItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + this.suffix, this.activePerspective); }
      catch { /* layout and recovery slots have already been saved */ }
      return true;
    } catch {
      return false;
    }
  }

  private checkpointBeforeNavigation() {
    if (this.api && !this.saveActiveLayout()) {
      const zh = useI18nStore.getState().locale === 'zh-CN';
      useUiStore.getState().setErrorBanner(zh
        ? '布局未能写入存储，仅在本次打开期间保留。'
        : 'Layout storage is unavailable. Changes will be retained only while this window remains open.');
    }
  }

  switchPerspective(id: PerspectiveId): void {
    if (this.activePerspective === id && this.api && this.api.panels.length > 0) return;
    this.checkpointBeforeNavigation();
    this.activePerspective = id;
    try { localStorage.setItem(STORAGE_ACTIVE_PERSPECTIVE_KEY + this.suffix, id); }
    catch { /* the active perspective still changes in this window */ }
    this.emit();
    if (this.api) {
      this.loadPerspectiveIntoApi(id, false);
    }
  }

  resetActivePerspective(): void {
    if (this.isDetached()) {
      useUiStore.getState().setErrorBanner(translate(useI18nStore.getState().locale, 'dock.returnBeforeReset'));
      return;
    }
    this.unsavedLayouts.delete(this.scope);
    localStorage.removeItem(this.scope);
    if (this.api) {
      this.loadPerspectiveIntoApi(this.activePerspective, true);
    }
  }

  private loadPerspectiveIntoApi(id: PerspectiveId, forceDefault: boolean): void {
    if (!this.api) return;
    if (!forceDefault) {
      try {
        const saved = this.readLayout(this.scope);
        if (saved && (Object.keys(saved.panels).length > 0 || saved.parkedTabs?.length)) {
          this.restoreLayout(saved);
          this.saveActiveLayout();
          return;
        }
      } catch {
        // fall back to default layout
      }
    }
    this.api.clear();
    this.arrangeDefaults();
    this.unrestored.delete(this.scope);
    this.saveActiveLayout();
  }

  openOrFocusPanel(
    panelId: PanelId,
    opts?: {
      direction?: 'within' | 'right' | 'below' | 'left' | 'above';
      params?: Record<string, unknown>;
    }
  ): void {
    if (!this.api || this.isDetached(panelId)) return;
    const def = getPanelDefinition(panelId);

    // A pinned memory view and a single-channel scope cannot follow global
    // navigation. Reopen the main instance if only dedicated views remain.
    if (!def.allowMultiple || !opts?.params) {
      const existing = this.api.getPanel(panelId);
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
    if (this.isDetached(panelId)) return null;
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
