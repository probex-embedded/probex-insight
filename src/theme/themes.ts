// SPDX-License-Identifier: BSD-3-Clause
export type ThemeId = 'obsidian' | 'lab-light' | 'nord' | 'phosphor' | 'gruvbox';

export interface CanvasThemePalette {
  bg: string;
  grid: string;
  axisText: string;
  emptyText: string;
  crosshair: string;
  irqLine: string;
  irqText: string;
  markerA: string;
  markerB: string;
  rulerBg: string;
  laneHeaderBg: string;
  selectedLaneBg: string;
  zebraBg: string;
  labelText: string;
  barLabelText: string;
  channelColors: string[];
}

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  shortName: string;
  subtitle: string;
  isDark: boolean;
  swatches: [string, string, string];
  canvas: CanvasThemePalette;
}

export const STORAGE_THEME_KEY = 'probex.theme';
export const LEGACY_STORAGE_THEME_KEY = 'ozonex.theme';

export function readStoredThemeId(): ThemeId {
  if (typeof localStorage === 'undefined') return THEMES[0]!.id;
  const saved =
    localStorage.getItem(STORAGE_THEME_KEY) ?? localStorage.getItem(LEGACY_STORAGE_THEME_KEY);
  return getThemeById(saved).id;
}

export const THEMES: ThemeDefinition[] = [
  {
    id: 'obsidian',
    name: '柔雾石板暗色',
    shortName: '柔雾石板',
    subtitle: '低眩光哑光灰蓝 · 长时间调试护眼',
    isDark: true,
    swatches: ['#1B1F27', '#272D39', '#5EA6C2'],
    canvas: {
      bg: '#181C24',
      grid: '#282F3C',
      axisText: '#8591A6',
      emptyText: '#8591A6',
      crosshair: 'rgba(205, 213, 224, 0.38)',
      irqLine: 'rgba(201, 158, 89, 0.28)',
      irqText: '#CFA769',
      markerA: '#78B7D1',
      markerB: '#C78FA6',
      rulerBg: 'rgba(255, 255, 255, 0.025)',
      laneHeaderBg: 'rgba(255, 255, 255, 0.02)',
      selectedLaneBg: 'rgba(94, 166, 194, 0.10)',
      zebraBg: 'rgba(255, 255, 255, 0.012)',
      labelText: '#CDD5E0',
      barLabelText: '#141A21',
      channelColors: ['#69B2CE', '#CFA462', '#6FB396', '#C9879E', '#9C96C9', '#82B5CE', '#E99568', '#A4CB6C'],
    },
  },
  {
    id: 'lab-light',
    name: '实验室精密浅色',
    shortName: '实验浅色',
    subtitle: '清爽日间亮色仪表风',
    isDark: false,
    swatches: ['#F4F7FA', '#FFFFFF', '#0284C7'],
    canvas: {
      bg: '#FFFFFF',
      grid: '#E2E8F0',
      axisText: '#64748B',
      emptyText: '#475569',
      crosshair: 'rgba(15, 23, 42, 0.40)',
      irqLine: 'rgba(180, 83, 9, 0.32)',
      irqText: '#B45309',
      markerA: '#0284C7',
      markerB: '#BE185D',
      rulerBg: 'rgba(15, 23, 42, 0.035)',
      laneHeaderBg: 'rgba(15, 23, 42, 0.025)',
      selectedLaneBg: 'rgba(2, 132, 199, 0.08)',
      zebraBg: 'rgba(15, 23, 42, 0.015)',
      labelText: '#0F172A',
      barLabelText: '#FFFFFF',
      channelColors: ['#0284C7', '#D97706', '#059669', '#DB2777', '#7C3AED', '#0F766E', '#B45309', '#4D7C0F'],
    },
  },
  {
    id: 'nord',
    name: '北欧柔蓝护眼',
    shortName: '北欧柔蓝',
    subtitle: 'Nord Soft 柔和低疲劳 IDE 配色',
    isDark: true,
    swatches: ['#292E38', '#363D4B', '#7FAEC0'],
    canvas: {
      bg: '#252A34',
      grid: '#363E4E',
      axisText: '#8F9CB3',
      emptyText: '#8F9CB3',
      crosshair: 'rgba(211, 218, 230, 0.38)',
      irqLine: 'rgba(212, 185, 130, 0.30)',
      irqText: '#D6BE8C',
      markerA: '#85B3C4',
      markerB: '#B08EA8',
      rulerBg: 'rgba(255, 255, 255, 0.025)',
      laneHeaderBg: 'rgba(255, 255, 255, 0.02)',
      selectedLaneBg: 'rgba(127, 174, 192, 0.11)',
      zebraBg: 'rgba(255, 255, 255, 0.012)',
      labelText: '#D3DAE6',
      barLabelText: '#1F242D',
      channelColors: ['#84B2C4', '#D6BC88', '#99B489', '#B08EA8', '#C68D77', '#86A4C2', '#EBCB8B', '#8FBCBB'],
    },
  },
  {
    id: 'phosphor',
    name: '森雾青绿护眼',
    shortName: '森雾青绿',
    subtitle: 'Everforest 柔和青绿仪器风 · 无刺眼荧光',
    isDark: true,
    swatches: ['#222926', '#2F3834', '#78AD8A'],
    canvas: {
      bg: '#1E2421',
      grid: '#303A35',
      axisText: '#849689',
      emptyText: '#849689',
      crosshair: 'rgba(203, 213, 204, 0.38)',
      irqLine: 'rgba(201, 177, 116, 0.28)',
      irqText: '#CCB67E',
      markerA: '#7FB2B8',
      markerB: '#C78C92',
      rulerBg: 'rgba(255, 255, 255, 0.025)',
      laneHeaderBg: 'rgba(255, 255, 255, 0.02)',
      selectedLaneBg: 'rgba(120, 173, 138, 0.12)',
      zebraBg: 'rgba(255, 255, 255, 0.012)',
      labelText: '#CBD5CC',
      barLabelText: '#19201C',
      channelColors: ['#82B593', '#CCB57B', '#7DB0BA', '#C98A91', '#A4B87E', '#83B3A4', '#E3A478', '#BEB0F0'],
    },
  },
  {
    id: 'gruvbox',
    name: '暖棕柔光护眼',
    shortName: '暖棕柔光',
    subtitle: 'Gruvbox Soft 暖调低对比终端风',
    isDark: true,
    swatches: ['#2B2927', '#3A3734', '#D28B58'],
    canvas: {
      bg: '#262523',
      grid: '#3B3834',
      axisText: '#978A79',
      emptyText: '#9F9280',
      crosshair: 'rgba(214, 200, 178, 0.38)',
      irqLine: 'rgba(209, 173, 100, 0.30)',
      irqText: '#D4B26E',
      markerA: '#85A69A',
      markerB: '#C48B9B',
      rulerBg: 'rgba(255, 255, 255, 0.025)',
      laneHeaderBg: 'rgba(255, 255, 255, 0.02)',
      selectedLaneBg: 'rgba(210, 139, 88, 0.12)',
      zebraBg: 'rgba(255, 255, 255, 0.012)',
      labelText: '#D6C8B2',
      barLabelText: '#24211E',
      channelColors: ['#D4905E', '#D1B06B', '#A3B06B', '#84A599', '#C28A9A', '#CC7970', '#D3869B', '#83A598'],
    },
  },
];

export function getThemeById(id: string | null | undefined): ThemeDefinition {
  return THEMES.find((t) => t.id === id) ?? THEMES[0]!;
}

export function getThemeChannelColor(theme: ThemeDefinition, index: number): string {
  const arr = theme.canvas.channelColors;
  return arr[index % arr.length] ?? arr[0] ?? 'currentColor';
}
