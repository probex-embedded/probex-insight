// SPDX-License-Identifier: BSD-3-Clause
import { CommandPaletteAction } from '../components/CommandPalette';
import type { useWorkspaceText } from '../i18n';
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
  tr: ReturnType<typeof useWorkspaceText>;
  density: UiDensity;
  selectedChipId: string;
  canControl?: boolean;
  canProgram?: boolean;
  canErase?: boolean;
  onTriggerLoadElf: () => void;
}): CommandPaletteAction[] {
  const { tr } = opts;
  const toggleDensity = useUiStore.getState().toggleDensity;

  const panelActions: CommandPaletteAction[] = WORKBENCH_PANELS.map((panel) => ({
    id: `panel-${panel.id}`,
    label: `${tr('打开面板')} · ${panel.title}`,
    subtitle: `${panel.category}${panel.allowMultiple ? ' · ' + tr('支持多实例') : ''}`,
    category: 'View',
    keywords: `${panel.id} ${panel.title} ${panel.keywords ?? ''}`,
    run: () => dockController.openOrFocusPanel(panel.id),
  }));

  const perspectiveActions: CommandPaletteAction[] = PERSPECTIVES.map((p) => ({
    id: `perspective-${p.id}`,
    label: `${tr('切换工作台视角')} · ${p.label}`,
    subtitle: tr(p.description),
    category: 'View',
    keywords: `perspective layout ${p.id} ${p.label}`,
    run: () => dockController.switchPerspective(p.id),
  }));

  const actions: CommandPaletteAction[] = [
    {
      id: 'run',
      label: tr('继续运行目标 (Resume)'),
      subtitle: tr('恢复目标 MCU 执行'),
      shortcut: 'F5',
      category: 'Debug',
      keywords: 'run resume continue',
      run: runTarget,
    },
    {
      id: 'halt',
      label: tr('暂停目标 (Halt)'),
      subtitle: tr('立即挂起 CPU 并同步寄存器与栈帧'),
      shortcut: 'F6',
      category: 'Debug',
      keywords: 'halt pause break stop',
      run: haltTarget,
    },
    {
      id: 'step-over',
      label: tr('单步步过 (Step Over)'),
      subtitle: tr('执行当前源码行并跳过函数调用'),
      shortcut: 'F10',
      category: 'Debug',
      keywords: 'step over next',
      run: () => void controlStep('over'),
    },
    {
      id: 'step-into',
      label: tr('单步步入 (Step Into)'),
      subtitle: tr('进入子函数内部执行'),
      shortcut: 'F11',
      category: 'Debug',
      keywords: 'step into',
      run: () => void controlStep('into'),
    },
    {
      id: 'reset',
      label: tr('复位并暂停 (Reset-Halt)'),
      subtitle: tr('复位目标芯片到入口点'),
      category: 'Debug',
      keywords: 'reset restart',
      run: resetTarget,
    },
    {
      id: 'load-elf',
      label: tr('打开本地 ELF / AXF 固件'),
      subtitle: tr('加载并解析 ELF 符号、反汇编与 DWARF 信息'),
      category: 'Tools',
      keywords: 'open load elf firmware',
      run: opts.onTriggerLoadElf,
    },
    {
      id: 'flash-elf',
      label: tr('下载并调试当前 ELF'),
      subtitle: tr('根据 ELF 的 PT_LOAD 物理地址自动识别 RAM 或 Flash XIP'),
      category: 'Flash',
      keywords: 'flash program burn download',
      run: () => void flashCurrentElf(true, true),
    },
    {
      id: 'mass-erase',
      label: tr('整片擦除芯片 Flash (Mass Erase)'),
      subtitle: `${tr('当前芯片')} · ${opts.selectedChipId}`,
      category: 'Flash',
      keywords: 'mass erase wipe flash',
      run: massEraseChip,
    },
    {
      id: 'rdp-unlock',
      label: tr('解除芯片读保护 (Option Bytes RDP Unlock)'),
      subtitle: tr('将 RDP Level 1 降级为 Level 0 并解锁芯片'),
      category: 'Flash',
      keywords: 'rdp unlock readout protection option bytes',
      run: unlockChipRdp,
    },
    {
      id: 'spawn-memory',
      label: tr('新建独立 Memory Hex 窗口'),
      subtitle: tr('多实例内存检查器，支持 8/16/32-bit/F32 与大小端切换'),
      category: 'View',
      keywords: 'memory new window hex ram flash split',
      run: () => dockController.spawnMemoryWindow(),
    },
    {
      id: 'reset-layout',
      label: tr('重置当前视角面板布局'),
      subtitle: tr('恢复默认停靠分布'),
      category: 'View',
      keywords: 'reset layout dock perspective default',
      run: () => dockController.resetActivePerspective(),
    },
    ...perspectiveActions,
    ...panelActions,
    {
      id: 'export-crash-dump',
      label: tr('导出离线故障快照 (.probex-dump)'),
      category: 'Tools',
      keywords: 'crash dump export snapshot',
      run: exportCrashDump,
    },
    {
      id: 'export-diag',
      label: tr('导出调试器协议诊断包 (.json)'),
      category: 'Tools',
      keywords: 'diagnostics export json',
      run: exportDiagnostics,
    },
    {
      id: 'toggle-density',
      label: opts.density === 'compact' ? tr('切换到标准密度') : tr('切换到紧凑密度'),
      category: 'Tools',
      keywords: 'density compact standard ui',
      run: toggleDensity,
    },
  ];
  return actions.filter(({ id, category }) => {
    if (category === 'Debug' && !opts.canControl) return false;
    if (id === 'flash-elf') return opts.canProgram;
    if (id === 'mass-erase' || id === 'rdp-unlock') return opts.canErase;
    return true;
  });
}
