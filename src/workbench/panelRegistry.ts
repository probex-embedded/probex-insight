// SPDX-License-Identifier: BSD-3-Clause
import React from 'react';
import type { IDockviewPanelProps } from 'dockview-react';
import {
  Activity,
  Binary,
  Code2,
  Cpu,
  Eye,
  FileSearch,
  FolderTree,
  Flame,
  GanttChartSquare,
  Layers,
  ShieldAlert,
  Terminal,
  Usb,
} from 'lucide-react';
import {
  CodeDisasmPanel,
  ElfInspectorPanel,
  ExplorerPanel,
  FaultInspectorPanel,
  InspectorPanel,
  LiveScopePanel,
  MemoryHexDockPanel,
  ProbeBridgePanel,
  ProfilingPanel,
  RtosTasksPanel,
  RttTerminalPanel,
  TraceTimelinePanel,
  WatchLocalsPanel,
} from '../panels/workbenchPanels';

export type PanelId =
  | 'explorer'
  | 'code-disasm'
  | 'inspector'
  | 'watch-locals'
  | 'memory-hex'
  | 'rtt-terminal'
  | 'profiling'
  | 'live-scope'
  | 'rtos-tasks'
  | 'trace-timeline'
  | 'fault-inspector'
  | 'elf-inspector'
  | 'probe-bridge';

export interface WorkbenchPanelDefinition {
  id: PanelId;
  title: string;
  category: 'Core' | 'Inspect' | 'Trace' | 'Hardware';
  icon: React.ComponentType<{ className?: string }>;
  component: React.FC<IDockviewPanelProps<Record<string, unknown>>>;
  allowMultiple?: boolean;
  keywords?: string;
}

export const WORKBENCH_PANELS: WorkbenchPanelDefinition[] = [
  {
    id: 'code-disasm',
    title: 'Code / Disasm',
    category: 'Core',
    icon: Code2,
    component: CodeDisasmPanel,
    keywords: 'source disassembly mixed assembly pc breakpoint coverage',
  },
  {
    id: 'explorer',
    title: 'Explorer',
    category: 'Core',
    icon: FolderTree,
    component: ExplorerPanel,
    keywords: 'files symbols breakpoints watchpoints callstack',
  },
  {
    id: 'inspector',
    title: 'Registers & SVD',
    category: 'Inspect',
    icon: Cpu,
    component: InspectorPanel,
    keywords: 'registers fpu csr peripherals svd mmio',
  },
  {
    id: 'watch-locals',
    title: 'Watch & Locals',
    category: 'Inspect',
    icon: Eye,
    component: WatchLocalsPanel,
    keywords: 'live watch locals expression dwarf struct',
  },
  {
    id: 'memory-hex',
    title: 'Memory Hex',
    category: 'Inspect',
    icon: Binary,
    component: MemoryHexDockPanel,
    allowMultiple: true,
    keywords: 'memory hex ram flash dump viewer endian float',
  },
  {
    id: 'rtt-terminal',
    title: 'RTT / UART',
    category: 'Inspect',
    icon: Terminal,
    component: RttTerminalPanel,
    keywords: 'rtt terminal uart serial console log',
  },
  {
    id: 'profiling',
    title: 'PC Profiling',
    category: 'Trace',
    icon: Flame,
    component: ProfilingPanel,
    keywords: 'profiling hotspot pc sampling',
  },
  {
    id: 'live-scope',
    title: 'Live Scope',
    category: 'Trace',
    icon: Activity,
    component: LiveScopePanel,
    allowMultiple: true,
    keywords: 'live scope signalwave oscilloscope waveform trigger',
  },
  {
    id: 'rtos-tasks',
    title: 'RTOS Tasks',
    category: 'Trace',
    icon: Layers,
    component: RtosTasksPanel,
    keywords: 'rtos freertos rtthread awareness tasks tcb heap',
  },
  {
    id: 'trace-timeline',
    title: 'Trace Timeline',
    category: 'Trace',
    icon: GanttChartSquare,
    component: TraceTimelinePanel,
    keywords: 'trace timeline systemview gantt isr scheduler',
  },
  {
    id: 'fault-inspector',
    title: 'Fault Inspector',
    category: 'Inspect',
    icon: ShieldAlert,
    component: FaultInspectorPanel,
    keywords: 'fault hardfault trap cfsr hfsr mcause crash',
  },
  {
    id: 'elf-inspector',
    title: 'ELF Inspector',
    category: 'Inspect',
    icon: FileSearch,
    component: ElfInspectorPanel,
    keywords: 'elf treemap sections symbols stack rv32gcb',
  },
  {
    id: 'probe-bridge',
    title: 'Probe & Flash',
    category: 'Hardware',
    icon: Usb,
    component: ProbeBridgePanel,
    keywords: 'probe usb flash flm cmsis pack gdb server gpio script',
  },
];

export function getPanelDefinition(id: PanelId): WorkbenchPanelDefinition {
  return WORKBENCH_PANELS.find((p) => p.id === id) ?? WORKBENCH_PANELS[0]!;
}

export function buildDockviewComponentsMap(): Record<string, React.FC<IDockviewPanelProps>> {
  const map: Record<string, React.FC<IDockviewPanelProps>> = {};
  for (const def of WORKBENCH_PANELS) {
    map[def.id] = def.component;
  }
  return map;
}
