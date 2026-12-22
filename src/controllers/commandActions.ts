// SPDX-License-Identifier: BSD-3-Clause
import { CommandPaletteAction } from '../components/CommandPalette';
import { UiDensity } from '../types/debugger';
import { useUiStore } from '../stores';
import { WORKBENCH_PANELS } from '../workbench/panelRegistry';
import { PERSPECTIVES } from '../workbench/perspectives';
import { dockController } from '../workbench/dockController';
import {
  controlStep,
  haltTarget,
  resetTarget,
  runTarget,
} from './debugExecutionController';
import {
  exportDiagnostics,
  flashCurrentElf,
  massEraseChip,
  unlockChipRdp,
} from './probeSessionController';
import { exportCrashDump } from './workspaceIoController';

export function buildCommandPaletteActions(opts: {
  density: UiDensity;
  selectedChipId: string;
  onTriggerLoadElf: () => void;
}): CommandPaletteAction[] {
  const toggleDensity = useUiStore.getState().toggleDensity;

  const panelActions: CommandPaletteAction[] = WORKBENCH_PANELS.map((panel) => ({
    id: `panel-${panel.id}`,
    label: `打开面板 · ${panel.title}`,
    subtitle: `${panel.category}${panel.allowMultiple ? ' · 支持多实例' : ''}`,
    category: 'View',
    keywords: `${panel.id} ${panel.title} ${panel.keywords ?? ''}`,
    run: () => dockController.openOrFocusPanel(panel.id),
  }));

  const perspectiveActions: CommandPaletteAction[] = PERSPECTIVES.map((p) => ({
    id: `perspective-${p.id}`,
    label: `切换工作台视角 · ${p.label}`,
    subtitle: p.description,
    category: 'View',
    keywords: `perspective layout ${p.id} ${p.label}`,
    run: () => dockController.switchPerspective(p.id),
  }));

  return [
    {
      id: 'run',
      label: '继续运行目标 (Resume)',
      subtitle: '恢复目标 MCU 执行',
      shortcut: 'F5',
      category: 'Debug',
      keywords: 'run resume continue',
      run: runTarget,
    },
    {
      id: 'halt',
      label: '暂停目标 (Halt)',
      subtitle: '立即挂起 CPU 并同步寄存器与栈帧',
      shortcut: 'F6',
      category: 'Debug',
      keywords: 'halt pause break stop',
      run: haltTarget,
    },
    {
      id: 'step-over',
      label: '单步步过 (Step Over)',
      subtitle: '执行当前源码行并跳过函数调用',
      shortcut: 'F10',
      category: 'Debug',
      keywords: 'step over next',
      run: () => void controlStep('over'),
    },
    {
      id: 'step-into',
      label: '单步步入 (Step Into)',
      subtitle: '进入子函数内部执行',
      shortcut: 'F11',
      category: 'Debug',
      keywords: 'step into',
      run: () => void controlStep('into'),
    },
    {
      id: 'reset',
      label: '复位并暂停 (Reset-Halt)',
      subtitle: '复位目标芯片到入口点',
      category: 'Debug',
      keywords: 'reset restart',
      run: resetTarget,
    },
    {
      id: 'load-elf',
      label: '打开本地 ELF / AXF 固件',
      subtitle: '加载并解析 ELF 符号、反汇编与 DWARF 信息',
      category: 'Tools',
      keywords: 'open load elf firmware',
      run: opts.onTriggerLoadElf,
    },
    {
      id: 'flash-elf',
      label: '下载并调试当前 ELF',
      subtitle: '根据 ELF 的 PT_LOAD 物理地址自动识别 RAM 或 Flash XIP',
      category: 'Flash',
      keywords: 'flash program burn download',
      run: () => void flashCurrentElf(true, true),
    },
    {
      id: 'mass-erase',
      label: '整片擦除芯片 Flash (Mass Erase)',
      subtitle: `当前芯片: ${opts.selectedChipId}`,
      category: 'Flash',
      keywords: 'mass erase wipe flash',
      run: massEraseChip,
    },
    {
      id: 'rdp-unlock',
      label: '解除芯片读保护 (Option Bytes RDP Unlock)',
      subtitle: '将 RDP Level 1 降级为 Level 0 并解锁芯片',
      category: 'Flash',
      keywords: 'rdp unlock readout protection option bytes',
      run: unlockChipRdp,
    },
    {
      id: 'spawn-memory',
      label: '新建独立 Memory Hex 窗口',
      subtitle: '多实例内存检查器，支持 8/16/32-bit/F32 与大小端切换',
      category: 'View',
      keywords: 'memory new window hex ram flash split',
      run: () => dockController.spawnMemoryWindow(),
    },
    {
      id: 'reset-layout',
      label: '重置当前视角面板布局',
      subtitle: '恢复默认停靠分布',
      category: 'View',
      keywords: 'reset layout dock perspective default',
      run: () => dockController.resetActivePerspective(),
    },
    ...perspectiveActions,
    ...panelActions,
    {
      id: 'export-crash-dump',
      label: '导出离线故障快照 (.probex-dump)',
      category: 'Tools',
      keywords: 'crash dump export snapshot',
      run: exportCrashDump,
    },
    {
      id: 'export-diag',
      label: '导出调试器协议诊断包 (.json)',
      category: 'Tools',
      keywords: 'diagnostics export json',
      run: exportDiagnostics,
    },
    {
      id: 'toggle-density',
      label: `切换界面密度 (当前: ${opts.density === 'compact' ? '紧凑' : '标准'})`,
      category: 'Tools',
      keywords: 'density compact standard ui',
      run: toggleDensity,
    },
  ];
}
