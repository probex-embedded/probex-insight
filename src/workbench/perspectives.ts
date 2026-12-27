// SPDX-License-Identifier: BSD-3-Clause
import type { DockviewApi, IDockviewPanel } from 'dockview-react';
import { getPanelDefinition, type PanelId } from './panelRegistry';

export type PerspectiveId = 'debug' | 'scope-trace' | 'post-mortem' | 'hardware';

export interface PerspectiveDefinition {
  id: PerspectiveId;
  label: string;
  description: string;
}

export const PERSPECTIVES = [
  {
    id: 'debug',
    label: 'Debug',
    description: '源码/汇编 · 寄存器/SVD · Watch/Memory/RTT 全功能调试视角',
  },
  {
    id: 'scope-trace',
    label: 'Scope & Trace',
    description: '高速变量示波器 · RTOS 调度时间轴 · 终端与寄存器',
  },
  {
    id: 'post-mortem',
    label: 'Diagnostics',
    description: '诊断 HardFault 和 Trap，查看反汇编、调用栈和栈内存',
  },
  {
    id: 'hardware',
    label: 'Hardware & Flash',
    description: '目标设置、固件下载与 ELF 内存分布',
  },
] as const satisfies readonly PerspectiveDefinition[];

export function storageKeyForPerspective(id: PerspectiveId): string {
  return `probex.dock.v1.${id}`;
}

interface DockGroup {
  tabs: [PanelId, ...PanelId[]];
  beside?: PanelId;
  direction?: 'left' | 'right' | 'below';
  width?: number;
  height?: number;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

// Use the dock's remaining space after localized toolbars, not the screen size.
// The first tab is the group's anchor. Keep it stable across breakpoints.
export function defaultGroups(id: PerspectiveId, width: number, height: number): DockGroup[] {
  const wide = width >= 1440; // 204 explorer + 344 registers + at least 892 for code
  const explorerWidth = Math.min(Math.max(160, width - 890), clamp(Math.round(width / 8), 204, 320));
  // Preserve the compact layout on laptops. Give tall docks room for more
  // watch rows, stack frames and trace lanes without growing the sidebars.
  const bottomHeight = (compactRatio: number, compactCap: number, tallRatio: number) => {
    const cap = clamp(Math.round(height * tallRatio), compactCap, 520);
    return Math.min(Math.round(height * compactRatio), cap);
  };
  if (id === 'debug') {
    const tools: DockGroup['tabs'] = ['watch-locals', 'memory-hex', 'rtt-terminal', 'profiling', 'rtos-tasks'];
    // A snapped window should keep code and its jump controls usable.
    // Use tabs for the explorer, or for every tool in a short viewport.
    if (height < 410) return [{ tabs: ['code-disasm', 'explorer', 'inspector', ...tools] }];
    if (width < 1024) return [
      { tabs: ['code-disasm', 'explorer'] },
      { tabs: ['watch-locals', 'inspector', ...tools.slice(1)], beside: 'code-disasm',
        direction: 'below', height: bottomHeight(0.42, 260, 0.27) },
    ];
    const groups: DockGroup[] = [
      { tabs: ['code-disasm'] },
      { tabs: ['explorer'], beside: 'code-disasm', direction: 'left', width: explorerWidth },
      { tabs: tools, beside: 'code-disasm', direction: 'below',
        height: Math.max(205, bottomHeight(0.36, 260, 0.27)) },
    ];
    if (wide) groups.push({ tabs: ['inspector'], beside: 'code-disasm', direction: 'right', width: 344 });
    else tools.splice(1, 0, 'inspector');
    return groups;
  }

  if (id === 'scope-trace') {
    // Leave enough room for the trigger, a 120px plot and five channel rows.
    const available = height - (width >= 1320 ? 430 : width >= 900 ? 470 : 550);
    if (available < 135) return [{ tabs: ['live-scope', 'rtt-terminal', 'trace-timeline', 'inspector'] }];
    const tools: DockGroup['tabs'] = ['trace-timeline'];
    const groups: DockGroup[] = [
      { tabs: ['live-scope'] },
      { tabs: tools, beside: 'live-scope', direction: 'below',
        height: Math.min(available, bottomHeight(0.28, 270, 0.24)) },
    ];
    // The English RTT toolbar alone needs about 730px plus padding.
    if (width >= 1720) groups.push({ tabs: ['rtt-terminal', 'inspector'], beside: 'trace-timeline', direction: 'right',
      width: clamp(Math.round(width / 3), 780, 1200) });
    else tools.push('rtt-terminal', 'inspector');
    return groups;
  }

  if (id === 'post-mortem') {
    const tools: DockGroup['tabs'] = ['code-disasm', 'memory-hex'];
    if (height < 410) return [{ tabs: ['fault-inspector', ...tools, 'inspector', 'explorer'] }];
    const groups: DockGroup[] = [
      { tabs: ['fault-inspector'] },
      { tabs: tools, beside: 'fault-inspector', direction: 'below',
        height: bottomHeight(0.41, 265, 0.27) },
    ];
    if (width < 1200) tools.push('inspector', 'explorer');
    else {
      const registers: DockGroup['tabs'] = ['inspector'];
      groups.push({ tabs: registers, beside: 'fault-inspector', direction: 'right', width: 344 });
      if (wide) groups.push({ tabs: ['explorer'], beside: 'fault-inspector', direction: 'left', width: explorerWidth });
      else registers.push('explorer');
    }
    return groups;
  }

  return [{ tabs: ['probe-bridge', 'elf-inspector', 'rtt-terminal'] }];
}

const edges = { below: 'bottom', left: 'left', right: 'right' } as const;

// Reuse mounted panels on resize. Only move tabs when their grouping changes.
export function arrangeDefaultPerspective(api: DockviewApi, id: PerspectiveId): void {
  const groups = defaultGroups(id, api.width, api.height);
  const active = api.activePanel;
  const openingTools = !active || (active.id === 'live-scope' && api.groups.length !== groups.length);
  const anchors = new Set<IDockviewPanel['group']>();
  for (const { tabs, beside, direction, width, height } of groups) {
    const ref = beside && api.getPanel(beside);
    const first = api.getPanel(tabs[0]);
    if (!first) {
      api.addPanel({
        id: tabs[0], component: tabs[0], title: getPanelDefinition(tabs[0]).title,
        position: ref && direction ? { referencePanel: ref, direction } : undefined,
        initialWidth: width, initialHeight: height,
      });
    } else if (ref && direction && anchors.has(first.group)) {
      // Debug's explorer spans both code and tools. When tools are already
      // below code, a split relative to code alone would stop at the tools.
      if (id === 'debug' && tabs[0] === 'explorer') {
        const group = api.addGroup({ direction: 'left', skipSetActive: true });
        first.api.moveTo({ group, position: 'center', skipSetActive: true });
      } else {
        first.api.moveTo({ group: ref.group, position: edges[direction], skipSetActive: true });
      }
    }
    anchors.add(api.getPanel(tabs[0])!.group);
  }

  for (const { tabs: [head, ...others] } of groups) {
    const first = api.getPanel(head)!;
    for (const [i, tab] of others.entries()) {
      const panel = api.getPanel(tab);
      if (!panel) {
        const memory = tab === 'memory-hex';
        api.addPanel({
          id: tab, component: tab, title: memory ? 'Memory #1' : getPanelDefinition(tab).title,
          params: memory ? { followGlobalFocus: true } : undefined,
          position: { referencePanel: first, direction: 'within' },
          inactive: true,
        });
      } else if (panel.group !== first.group) {
        panel.api.moveTo({ group: first.group, position: 'center', index: i + 1, skipSetActive: true });
      }
    }
  }

  // Joining groups redistributes free space. Size the right column last so
  // widening the explorer cannot leave the inspector with the remainder.
  const splits = groups.filter(group => group.direction);
  splits.sort((a, b) => Number(a.direction === 'right') - Number(b.direction === 'right'));
  for (const { tabs: [head], width, height } of splits) {
    api.getPanel(head)!.group.api.setSize?.({ width, height });
  }

  if (id === 'scope-trace' && groups.length === 2 && openingTools) {
    api.getPanel('rtt-terminal')!.api.setActive();
  }
  const selected = active ?? api.getPanel(groups[0]!.tabs[0])!;
  if (api.activePanel !== selected) selected.api.setActive();
}
