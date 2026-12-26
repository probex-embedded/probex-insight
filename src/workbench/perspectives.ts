// SPDX-License-Identifier: BSD-3-Clause
import type { DockviewApi } from 'dockview-react';
import { getPanelDefinition } from './panelRegistry';

export type PerspectiveId = 'debug' | 'scope-trace' | 'post-mortem' | 'hardware';

export interface PerspectiveDefinition {
  id: PerspectiveId;
  label: string;
  description: string;
}

export const PERSPECTIVES: PerspectiveDefinition[] = [
  {
    id: 'debug',
    label: 'Debug',
    description: '源码/汇编 · 寄存器/SVD · Watch/Memory/RTT 全功能调试视角',
  },
  {
    id: 'scope-trace',
    label: 'Scope & Trace',
    description: '高速变量示波器 + RTOS 调度时间轴 + 终端与寄存器并排联动',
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
];

export function storageKeyForPerspective(id: PerspectiveId): string {
  return `probex.dock.v1.${id}`;
}

export function buildDefaultPerspectiveLayout(api: DockviewApi, id: PerspectiveId): void {
  api.clear();

  if (id === 'debug') {
    const code = api.addPanel({
      id: 'code-disasm',
      component: 'code-disasm',
      title: getPanelDefinition('code-disasm').title,
    });

    api.addPanel({
      id: 'explorer',
      component: 'explorer',
      title: getPanelDefinition('explorer').title,
      position: { referencePanel: code, direction: 'left' },
      initialWidth: 204,
      minimumWidth: 160,
    });

    api.addPanel({
      id: 'inspector',
      component: 'inspector',
      title: getPanelDefinition('inspector').title,
      position: { referencePanel: code, direction: 'right' },
      initialWidth: 344,
    });

    const watch = api.addPanel({
      id: 'watch-locals',
      component: 'watch-locals',
      title: getPanelDefinition('watch-locals').title,
      position: { referencePanel: code, direction: 'below' },
      initialHeight: 248,
    });

    api.addPanel({
      id: 'memory-hex',
      component: 'memory-hex',
      title: 'Memory #1',
      params: { followGlobalFocus: true },
      position: { referencePanel: watch, direction: 'within' },
    });

    api.addPanel({
      id: 'rtt-terminal',
      component: 'rtt-terminal',
      title: getPanelDefinition('rtt-terminal').title,
      position: { referencePanel: watch, direction: 'within' },
    });

    api.addPanel({
      id: 'profiling',
      component: 'profiling',
      title: getPanelDefinition('profiling').title,
      position: { referencePanel: watch, direction: 'within' },
    });

    api.addPanel({
      id: 'rtos-tasks',
      component: 'rtos-tasks',
      title: getPanelDefinition('rtos-tasks').title,
      position: { referencePanel: watch, direction: 'within' },
    });

    watch.api.setActive();
    code.api.setActive();
    return;
  }

  if (id === 'scope-trace') {
    const scope = api.addPanel({
      id: 'live-scope',
      component: 'live-scope',
      title: getPanelDefinition('live-scope').title,
    });

    const timeline = api.addPanel({
      id: 'trace-timeline',
      component: 'trace-timeline',
      title: getPanelDefinition('trace-timeline').title,
      position: { referencePanel: scope, direction: 'below' },
      initialHeight: 290,
    });

    api.addPanel({
      id: 'rtt-terminal',
      component: 'rtt-terminal',
      title: getPanelDefinition('rtt-terminal').title,
      position: { referencePanel: timeline, direction: 'right' },
      initialWidth: 400,
    });

    api.addPanel({
      id: 'inspector',
      component: 'inspector',
      title: getPanelDefinition('inspector').title,
      position: { referencePanel: scope, direction: 'right' },
      initialWidth: 330,
    });

    scope.api.setActive();
    return;
  }

  if (id === 'post-mortem') {
    const fault = api.addPanel({
      id: 'fault-inspector',
      component: 'fault-inspector',
      title: getPanelDefinition('fault-inspector').title,
    });

    api.addPanel({
      id: 'explorer',
      component: 'explorer',
      title: getPanelDefinition('explorer').title,
      position: { referencePanel: fault, direction: 'left' },
      initialWidth: 204,
      minimumWidth: 160,
    });

    api.addPanel({
      id: 'code-disasm',
      component: 'code-disasm',
      title: getPanelDefinition('code-disasm').title,
      position: { referencePanel: fault, direction: 'below' },
      initialHeight: 280,
    });

    const inspector = api.addPanel({
      id: 'inspector',
      component: 'inspector',
      title: getPanelDefinition('inspector').title,
      position: { referencePanel: fault, direction: 'right' },
      initialWidth: 344,
    });

    api.addPanel({
      id: 'memory-hex',
      component: 'memory-hex',
      title: 'Memory #1',
      params: { followGlobalFocus: true },
      position: { referencePanel: inspector, direction: 'below' },
      initialHeight: 260,
    });

    fault.api.setActive();
    return;
  }

  // 'hardware'
  const bridge = api.addPanel({
    id: 'probe-bridge',
    component: 'probe-bridge',
    title: getPanelDefinition('probe-bridge').title,
  });

  const elf = api.addPanel({
    id: 'elf-inspector',
    component: 'elf-inspector',
    title: getPanelDefinition('elf-inspector').title,
    position: { referencePanel: bridge, direction: 'within' },
  });

  api.addPanel({
    id: 'rtt-terminal',
    component: 'rtt-terminal',
    title: getPanelDefinition('rtt-terminal').title,
    position: { referencePanel: bridge, direction: 'within' },
  });

  void elf;
  bridge.api.setActive();
}
