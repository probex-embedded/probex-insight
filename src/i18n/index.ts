// SPDX-License-Identifier: BSD-3-Clause
import { workspaceEnglish } from './workspace';
import { create } from 'zustand';

export type Locale = 'zh-CN' | 'en-US';

export const STORAGE_LOCALE_KEY = 'probex.locale';

function readInitialLocale(): Locale {
  if (typeof localStorage === 'undefined') return 'zh-CN';
  const saved = localStorage.getItem(STORAGE_LOCALE_KEY);
  return saved === 'en-US' ? 'en-US' : 'zh-CN';
}

const MESSAGES = {
  'zh-CN': {
    'nav.panels': '面板 / 窗口',
    'nav.newMemory': '新建 Memory 窗口',
    'nav.resetLayout': '重置当前视角为默认布局',
    'nav.cmdPalette': '命令 / 符号',
    'nav.openElf': '打开 ELF',
    'nav.popout': '弹出独立窗口',
    'nav.cat.Core': '核心调试视图',
    'nav.cat.Inspect': '检查器与内存',
    'nav.cat.Trace': '波形与 RTOS 追踪',
    'nav.cat.Hardware': '硬件与烧录',
    'nav.multiInstance': '多实例',
    'toolbar.selectProbe': '选择调试器',
    'toolbar.refreshProbe': '刷新 USB 调试器列表',
    'toolbar.connect': '连接',
    'toolbar.disconnect': '断开',
    'toolbar.attach': '附加到目标',
    'toolbar.release': '释放目标',
    'toolbar.reattach': '重新附加',
    'toolbar.unavailable': '目标不可用',
    'toolbar.unverified': 'ELF 未验证',
    'toolbar.verified': '上次 ELF 下载已校验',
    'toolbar.downloadDebug': '下载并调试',
    'toolbar.destination': '下载区域',
    'toolbar.run': '运行',
    'toolbar.halt': '暂停',
    'toolbar.stepOver': '步过',
    'toolbar.stepInto': '步入',
    'toolbar.stepOut': '步出',
    'toolbar.inst': '指令',
    'toolbar.reset': '复位',
    'toolbar.disconnected': '未连接',
    'toolbar.workspaceMenu': '工程 / 快照',
    'toolbar.replayActive': '离线复盘',
    'toolbar.densityCompact': '高密度',
    'toolbar.densityStandard': '标准',
    'toolbar.themeHeader': '工作台视觉主题（含示波器同步）',
    'toolbar.exportProj': '导出调试工程配置',
    'toolbar.importProj': '导入工程（按符号重定位）',
    'toolbar.exportDump': '导出当前现场故障快照',
    'toolbar.importDump': '加载故障快照离线复盘',
    'dock.maximize': '最大化当前面板组',
    'dock.restore': '还原面板布局',
    'dock.popout': '分离当前面板到独立窗口',
    'dock.return': '停靠回主窗口',
    'dock.returnFailed': '未能将面板停靠回主窗口。请确认主窗口仍打开后重试。',
    'dock.returnBeforeReset': '请先将分离的面板停靠回主窗口，再重置布局。',
    'dock.recoverAll': '收回所有分离面板',
    'dock.emptyTitle': '当前工作台区域暂无打开的面板',
    'dock.emptyHint': '拖拽任意标签页至此停靠，或点击下方快速恢复预设布局 / 打开核心仪器面板',
    'dock.restoreDefault': '恢复默认布局',
    'serial.nativeConnect': '打开原生串口',
    'serial.webConnect': '打开 WebSerial 串口',
    'serial.disconnect': '断开串口',
    'serial.refresh': '扫描系统串口',
    'serial.noPorts': '未检测到串口',
  },
  'en-US': {
    'nav.panels': 'Panels',
    'nav.newMemory': 'New Memory',
    'nav.resetLayout': 'Reset perspective layout',
    'nav.cmdPalette': 'Search',
    'nav.openElf': 'Open ELF',
    'nav.popout': 'Pop out window',
    'nav.cat.Core': 'Core Debug',
    'nav.cat.Inspect': 'Inspect & Memory',
    'nav.cat.Trace': 'Scope & RTOS Trace',
    'nav.cat.Hardware': 'Hardware & Flash',
    'nav.multiInstance': 'Multi',
    'toolbar.selectProbe': 'Select Probe',
    'toolbar.refreshProbe': 'Scan USB probes',
    'toolbar.connect': 'Connect',
    'toolbar.disconnect': 'Disconnect',
    'toolbar.attach': 'Attach to Target',
    'toolbar.release': 'Release Target',
    'toolbar.reattach': 'Reattach',
    'toolbar.unavailable': 'Target unavailable',
    'toolbar.unverified': 'ELF unverified',
    'toolbar.verified': 'Last ELF download verified',
    'toolbar.downloadDebug': 'Download & Debug',
    'toolbar.destination': 'Download area',
    'toolbar.run': 'Run',
    'toolbar.halt': 'Halt',
    'toolbar.stepOver': 'Step Over',
    'toolbar.stepInto': 'Step Into',
    'toolbar.stepOut': 'Step Out',
    'toolbar.inst': 'Inst',
    'toolbar.reset': 'Reset',
    'toolbar.disconnected': 'Disconnected',
    'toolbar.workspaceMenu': 'Project / Dump',
    'toolbar.replayActive': 'Replay',
    'toolbar.densityCompact': 'Compact',
    'toolbar.densityStandard': 'Standard',
    'toolbar.themeHeader': 'Workbench Theme (Syncs Scope & Timeline)',
    'toolbar.exportProj': 'Export Project (.probex-proj)',
    'toolbar.importProj': 'Import Project (Relocate Symbols)',
    'toolbar.exportDump': 'Export Crash Dump (.probex-dump)',
    'toolbar.importDump': 'Load Crash Dump Replay',
    'dock.maximize': 'Maximize panel group',
    'dock.restore': 'Restore panel layout',
    'dock.popout': 'Detach active panel to an external window',
    'dock.return': 'Dock back',
    'dock.returnFailed': 'Could not dock the panel. Make sure the main window is open and try again.',
    'dock.returnBeforeReset': 'Dock detached panels back before resetting the layout.',
    'dock.recoverAll': 'Recover all detached panels',
    'dock.emptyTitle': 'No open panels in this workspace',
    'dock.emptyHint': 'Drag tabs here to dock, or restore the default perspective layout below',
    'dock.restoreDefault': 'Restore Layout',
    'serial.nativeConnect': 'Open Native UART',
    'serial.webConnect': 'Open WebSerial',
    'serial.disconnect': 'Close UART',
    'serial.refresh': 'Scan serial ports',
    'serial.noPorts': 'No serial ports',
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)['zh-CN'];

interface I18nState {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
}

export const useI18nStore = create<I18nState>((set) => ({
  locale: readInitialLocale(),
  setLocale: (locale) => {
    localStorage.setItem(STORAGE_LOCALE_KEY, locale);
    set({ locale });
  },
  toggleLocale: () =>
    set((s) => {
      const next: Locale = s.locale === 'zh-CN' ? 'en-US' : 'zh-CN';
      localStorage.setItem(STORAGE_LOCALE_KEY, next);
      return { locale: next };
    }),
}));

export function translate(locale: Locale, key: MessageKey): string {
  return MESSAGES[locale][key] ?? MESSAGES['zh-CN'][key];
}

export function useI18n() {
  const locale = useI18nStore((s) => s.locale);
  const toggleLocale = useI18nStore((s) => s.toggleLocale);
  const t = (key: MessageKey) => translate(locale, key);
  return { locale, toggleLocale, t };
}

type WorkspaceKey = keyof typeof workspaceEnglish;
const english = (key: WorkspaceKey) => workspaceEnglish[key];
const chinese = (key: WorkspaceKey) => key;

export function useWorkspaceText(): (key: WorkspaceKey) => string {
  return useI18nStore((s) => (s.locale === 'en-US' ? english : chinese));
}

// Engine messages may include a dynamic detail after the separator.
export function workspaceNotice(locale: Locale, message: string): string {
  if (locale === 'zh-CN' || !message) return message;
  const trimmed = message.startsWith('Error: ') ? message.slice(7) : message;
  if (Object.hasOwn(workspaceEnglish, trimmed)) return workspaceEnglish[trimmed as WorkspaceKey];
  const watchSlots = /^硬件数据观察点最多支持 (\d+) 个比较器槽位。$/.exec(trimmed);
  if (watchSlots) return `Hardware data watchpoints support up to ${watchSlots[1]} comparator slots.`;
  const unsupportedTransport = /^ProbeX 不支持 (.+)$/.exec(trimmed);
  if (unsupportedTransport) return `ProbeX does not support ${unsupportedTransport[1]}`;
  const parts = trimmed.split(' · ');
  if (parts.length > 1 && parts.some((p) => Object.hasOwn(workspaceEnglish, p))) {
    return parts
      .map((p) => (Object.hasOwn(workspaceEnglish, p) ? workspaceEnglish[p as WorkspaceKey] : p))
      .join(' · ');
  }
  return message;
}
