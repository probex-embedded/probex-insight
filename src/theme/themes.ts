// SPDX-License-Identifier: BSD-3-Clause
export type BuiltinThemeId =
  | 'obsidian'
  | 'phosphor'
  | 'one-dark-soft'
  | 'nord'
  | 'catppuccin-frappe'
  | 'kanagawa'
  | 'gruvbox'
  | 'solarized-dark'
  | 'lab-light'
  | 'paper-warm';

export type ThemeId = BuiltinThemeId | (string & {});

export interface ThemeColorPalette {
  canvas: string;
  panel: string;
  surface: string;
  codeBg: string;
  text: string;
  textMuted: string;
  accent: string;
  warning: string;
  kw: string;
  fn: string;
  num: string;
  str: string;
  cmt: string;
}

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
  nameEn: string;
  shortName: string;
  shortNameEn: string;
  subtitle: string;
  subtitleEn: string;
  isDark: boolean;
  isCustom?: boolean;
  swatches: [string, string, string];
  palette: ThemeColorPalette;
  canvas: CanvasThemePalette;
}

interface StoredCustomTheme {
  id: string;
  name: string;
  palette: ThemeColorPalette;
}

export const STORAGE_THEME_KEY = 'probex.theme';
export const LEGACY_STORAGE_THEME_KEY = 'ozonex.theme';
export const STORAGE_CUSTOM_THEMES_KEY = 'probex.customThemes.v1';

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function normalizeHex(hex: string, fallback: string): string {
  return typeof hex === 'string' && HEX_RE.test(hex.trim()) ? hex.trim().toUpperCase() : fallback;
}

function parseHexRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

export function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = parseHexRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function isLightHex(hex: string): boolean {
  const [r, g, b] = parseHexRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b > 155;
}

export function blendHex(hexA: string, hexB: string, t: number): string {
  const [r1, g1, b1] = parseHexRgb(hexA);
  const [r2, g2, b2] = parseHexRgb(hexB);
  const mix = (a: number, b: number) =>
    Math.round(a * (1 - t) + b * t)
      .toString(16)
      .padStart(2, '0');
  return `#${mix(r1, r2)}${mix(g1, g2)}${mix(b1, b2)}`.toUpperCase();
}

function buildDistinctChannels(p: ThemeColorPalette, isDark: boolean): string[] {
  const fallbacks = isDark
    ? ['#6BA4CC', '#7FB594', '#CFA562', '#AE95CE', '#C88491', '#6AB5B0', '#D6996A', '#9CB86B']
    : ['#0969DA', '#1A7F37', '#B36B00', '#7C4DFF', '#C23B5A', '#0F766E', '#C25A1E', '#4D7C0F'];
  const candidates = [
    p.accent,
    p.str,
    p.num,
    p.kw,
    p.fn,
    p.warning,
    blendHex(p.kw, p.warning, 0.5),
    blendHex(p.accent, p.str, 0.5),
    ...fallbacks,
  ];
  const unique: string[] = [];
  for (const c of candidates) {
    const up = c.toUpperCase();
    if (!unique.includes(up)) unique.push(up);
    if (unique.length === 8) break;
  }
  return unique;
}

export function buildCanvasPalette(p: ThemeColorPalette, isDark: boolean): CanvasThemePalette {
  return {
    bg: p.codeBg,
    grid: isDark ? hexToRgba(p.textMuted, 0.16) : hexToRgba(p.textMuted, 0.20),
    axisText: p.textMuted,
    emptyText: p.textMuted,
    crosshair: hexToRgba(p.text, 0.38),
    irqLine: hexToRgba(p.warning, 0.30),
    irqText: p.warning,
    markerA: p.accent,
    markerB: p.kw,
    rulerBg: isDark ? 'rgba(255, 255, 255, 0.025)' : 'rgba(15, 23, 42, 0.035)',
    laneHeaderBg: isDark ? 'rgba(255, 255, 255, 0.02)' : 'rgba(15, 23, 42, 0.025)',
    selectedLaneBg: hexToRgba(p.accent, isDark ? 0.12 : 0.09),
    zebraBg: isDark ? 'rgba(255, 255, 255, 0.012)' : 'rgba(15, 23, 42, 0.015)',
    labelText: p.text,
    barLabelText: isDark ? p.canvas : '#FFFFFF',
    channelColors: buildDistinctChannels(p, isDark),
  };
}

function makePreset(
  id: BuiltinThemeId,
  name: string,
  nameEn: string,
  shortName: string,
  shortNameEn: string,
  subtitle: string,
  subtitleEn: string,
  palette: ThemeColorPalette
): ThemeDefinition {
  const isDark = !isLightHex(palette.panel);
  return {
    id,
    name,
    nameEn,
    shortName,
    shortNameEn,
    subtitle,
    subtitleEn,
    isDark,
    swatches: [palette.canvas, palette.panel, palette.accent],
    palette,
    canvas: buildCanvasPalette(palette, isDark),
  };
}

export const THEMES: ThemeDefinition[] = [
  makePreset(
    'obsidian',
    '柔雾炭灰暗色',
    'Soft Slate',
    '柔雾炭灰',
    'Soft Slate',
    '哑光炭灰低眩光 · 长时间调试护眼',
    'Low-glare matte charcoal for long debug sessions',
    {
      canvas: '#1B1E24',
      panel: '#21252C',
      surface: '#272C35',
      codeBg: '#1E2229',
      text: '#C9D1DC',
      textMuted: '#8590A2',
      accent: '#6BA4CC',
      warning: '#CFA562',
      kw: '#AE95CE',
      fn: '#7AAAD4',
      num: '#D2AA72',
      str: '#7FB594',
      cmt: '#687385',
    }
  ),
  makePreset(
    'phosphor',
    '森雾护眼暗色',
    'Everforest Dark',
    '森雾护眼',
    'Everforest',
    'Everforest 柔和青绿 · 低疲劳护眼',
    'Gentle muted green-charcoal, easy on the eyes',
    {
      canvas: '#272E33',
      panel: '#2D353B',
      surface: '#343F44',
      codeBg: '#2B3339',
      text: '#D3C6AA',
      textMuted: '#859289',
      accent: '#7FBBB3',
      warning: '#DBBC7F',
      kw: '#D699B6',
      fn: '#83C092',
      num: '#E69875',
      str: '#A7C080',
      cmt: '#7A8478',
    }
  ),
  makePreset(
    'one-dark-soft',
    '柔光暗夜',
    'One Dark Soft',
    '柔光暗夜',
    'One Dark',
    '经典 One Dark 柔光版 · 均衡耐看',
    'Balanced low-glare One Dark IDE palette',
    {
      canvas: '#21252B',
      panel: '#282C34',
      surface: '#2F343E',
      codeBg: '#242830',
      text: '#C8CFD9',
      textMuted: '#848C9B',
      accent: '#6FA3D2',
      warning: '#D1AA6F',
      kw: '#B58FC8',
      fn: '#6AAED6',
      num: '#CC9A6B',
      str: '#8EB87C',
      cmt: '#6C7586',
    }
  ),
  makePreset(
    'nord',
    '北欧柔蓝护眼',
    'Nord Soft',
    '北欧柔蓝',
    'Nord Soft',
    '极地低对比冷灰 · 清爽舒适',
    'Arctic cool slate with calm contrast',
    {
      canvas: '#242933',
      panel: '#2E3440',
      surface: '#353C4A',
      codeBg: '#2A303B',
      text: '#D8DEE9',
      textMuted: '#929EB3',
      accent: '#88C0D0',
      warning: '#E5C687',
      kw: '#B48EAD',
      fn: '#81A1C1',
      num: '#D08770',
      str: '#A3BE8C',
      cmt: '#6E7A91',
    }
  ),
  makePreset(
    'catppuccin-frappe',
    '猫布奇诺拿铁暗',
    'Catppuccin Frappé',
    '拿铁暗色',
    'Frappé',
    'Catppuccin Frappé · 丝绒柔灰紫调',
    'Soft pastel-tinted dark slate',
    {
      canvas: '#292C3C',
      panel: '#303446',
      surface: '#383D52',
      codeBg: '#2C3040',
      text: '#C6D0F5',
      textMuted: '#949CBB',
      accent: '#8CAAEE',
      warning: '#E5C890',
      kw: '#CA9EE6',
      fn: '#85C1DC',
      num: '#EF9F76',
      str: '#A6D189',
      cmt: '#737994',
    }
  ),
  makePreset(
    'kanagawa',
    '神奈川墨浪',
    'Kanagawa Wave',
    '神奈川墨浪',
    'Kanagawa',
    '日式水墨柔灰配暖白字 · 温润耐看',
    'Ink-wash charcoal with warm foreground text',
    {
      canvas: '#1D1D26',
      panel: '#23232E',
      surface: '#2B2B38',
      codeBg: '#20202A',
      text: '#D4CFAF',
      textMuted: '#8E8A7C',
      accent: '#7E9CD8',
      warning: '#D9B97E',
      kw: '#9E88C0',
      fn: '#7FB4CA',
      num: '#DCA072',
      str: '#98B67A',
      cmt: '#75746C',
    }
  ),
  makePreset(
    'gruvbox',
    '暖棕低蓝光',
    'Gruvbox Soft',
    '暖棕柔光',
    'Gruvbox',
    'Gruvbox Soft · 温暖柔和减少夜间蓝光',
    'Warm retro dark palette with reduced blue light',
    {
      canvas: '#2B2827',
      panel: '#32302F',
      surface: '#3C3836',
      codeBg: '#2E2C2B',
      text: '#DFD2B8',
      textMuted: '#A89984',
      accent: '#D6925C',
      warning: '#D8B362',
      kw: '#C88EA0',
      fn: '#83A598',
      num: '#D6995C',
      str: '#A9B665',
      cmt: '#857A70',
    }
  ),
  makePreset(
    'solarized-dark',
    '日蚀青灰',
    'Solarized Soft',
    '日蚀青灰',
    'Solarized',
    '经典科研低眩光深青底色',
    'Classic low-glare teal instrument palette',
    {
      canvas: '#0C2B34',
      panel: '#12333D',
      surface: '#183D49',
      codeBg: '#0F2F39',
      text: '#B8C6C8',
      textMuted: '#7A9296',
      accent: '#5CA6C4',
      warning: '#C29B48',
      kw: '#9498C7',
      fn: '#52A8A0',
      num: '#C77E58',
      str: '#8CA852',
      cmt: '#617C82',
    }
  ),
  makePreset(
    'lab-light',
    '柔白精密浅色',
    'Soft Light',
    '柔白浅色',
    'Soft Light',
    '柔和灰白不刺眼 · 告别纯白反光',
    'Glare-free daylight instrument surface',
    {
      canvas: '#E7ECF2',
      panel: '#F6F8FA',
      surface: '#EEF2F6',
      codeBg: '#FAFBFC',
      text: '#24292F',
      textMuted: '#5E6B7A',
      accent: '#0969DA',
      warning: '#B36B00',
      kw: '#7C4DFF',
      fn: '#0550AE',
      num: '#A8550A',
      str: '#1A7F37',
      cmt: '#8492A2',
    }
  ),
  makePreset(
    'paper-warm',
    '护眼暖纸浅色',
    'Warm Paper',
    '护眼暖纸',
    'Warm Paper',
    '类纸暖米色 · 白天长时间看代码更舒适',
    'Paper-like warm cream for daytime comfort',
    {
      canvas: '#E7E1D3',
      panel: '#F5F0E6',
      surface: '#EDE7DA',
      codeBg: '#F8F4EC',
      text: '#352F26',
      textMuted: '#786E60',
      accent: '#1F7A70',
      warning: '#A96612',
      kw: '#8247B5',
      fn: '#2B5EA7',
      num: '#B2521E',
      str: '#3A7D44',
      cmt: '#968B7A',
    }
  ),
];

const listeners = new Set<() => void>();
let themesVersion = 0;

function emitThemesChanged(): void {
  themesVersion += 1;
  for (const listener of listeners) listener();
}

export function subscribeThemes(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getThemesVersion(): number {
  return themesVersion;
}

function sanitizePalette(raw: Partial<ThemeColorPalette> | undefined, base: ThemeColorPalette): ThemeColorPalette {
  const src = raw ?? {};
  return {
    canvas: normalizeHex(src.canvas ?? '', base.canvas),
    panel: normalizeHex(src.panel ?? '', base.panel),
    surface: normalizeHex(src.surface ?? '', base.surface),
    codeBg: normalizeHex(src.codeBg ?? '', base.codeBg),
    text: normalizeHex(src.text ?? '', base.text),
    textMuted: normalizeHex(src.textMuted ?? '', base.textMuted),
    accent: normalizeHex(src.accent ?? '', base.accent),
    warning: normalizeHex(src.warning ?? '', base.warning),
    kw: normalizeHex(src.kw ?? '', base.kw),
    fn: normalizeHex(src.fn ?? '', base.fn),
    num: normalizeHex(src.num ?? '', base.num),
    str: normalizeHex(src.str ?? '', base.str),
    cmt: normalizeHex(src.cmt ?? '', base.cmt),
  };
}

function hydrateCustomTheme(item: StoredCustomTheme): ThemeDefinition {
  const palette = sanitizePalette(item.palette, THEMES[0]!.palette);
  const isDark = !isLightHex(palette.panel);
  const cleanName = item.name.trim() || 'Custom Theme';
  return {
    id: item.id,
    name: cleanName,
    nameEn: cleanName,
    shortName: cleanName.length > 8 ? `${cleanName.slice(0, 8)}…` : cleanName,
    shortNameEn: cleanName.length > 10 ? `${cleanName.slice(0, 10)}…` : cleanName,
    subtitle: '用户自定义配色',
    subtitleEn: 'Custom saved palette',
    isDark,
    isCustom: true,
    swatches: [palette.canvas, palette.panel, palette.accent],
    palette,
    canvas: buildCanvasPalette(palette, isDark),
  };
}

export function readCustomThemes(): ThemeDefinition[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_CUSTOM_THEMES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is StoredCustomTheme => x && typeof x.id === 'string' && typeof x.name === 'string' && x.palette)
      .map(hydrateCustomTheme);
  } catch {
    return [];
  }
}

function writeCustomThemes(items: StoredCustomTheme[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_CUSTOM_THEMES_KEY, JSON.stringify(items));
  } catch {
    // ignore storage quota errors
  }
  emitThemesChanged();
}

export function saveCustomTheme(
  name: string,
  palette: ThemeColorPalette,
  existingId?: string
): ThemeDefinition {
  const existing = readCustomThemes().map<StoredCustomTheme>((t) => ({
    id: t.id,
    name: t.name,
    palette: t.palette,
  }));
  const cleanPalette = sanitizePalette(palette, THEMES[0]!.palette);
  const cleanName = name.trim() || `Custom ${existing.length + 1}`;
  const id = existingId && existingId.startsWith('custom-') ? existingId : `custom-${Date.now()}`;
  const nextItem: StoredCustomTheme = { id, name: cleanName, palette: cleanPalette };
  const idx = existing.findIndex((t) => t.id === id);
  if (idx >= 0) {
    existing[idx] = nextItem;
  } else {
    existing.unshift(nextItem);
  }
  writeCustomThemes(existing);
  return hydrateCustomTheme(nextItem);
}

export function deleteCustomTheme(id: string): void {
  const remaining = readCustomThemes()
    .filter((t) => t.id !== id)
    .map<StoredCustomTheme>((t) => ({ id: t.id, name: t.name, palette: t.palette }));
  writeCustomThemes(remaining);
}

export function getAllThemes(): ThemeDefinition[] {
  return [...THEMES, ...readCustomThemes()];
}

export function readStoredThemeId(): ThemeId {
  if (typeof localStorage === 'undefined') return THEMES[0]!.id;
  const saved =
    localStorage.getItem(STORAGE_THEME_KEY) ?? localStorage.getItem(LEGACY_STORAGE_THEME_KEY);
  return getThemeById(saved).id;
}

export function getThemeById(id: string | null | undefined): ThemeDefinition {
  if (!id) return THEMES[0]!;
  return THEMES.find((t) => t.id === id) ?? readCustomThemes().find((t) => t.id === id) ?? THEMES[0]!;
}

export function getThemeChannelColor(theme: ThemeDefinition, index: number): string {
  const arr = theme.canvas.channelColors;
  return arr[index % arr.length] ?? arr[0] ?? 'currentColor';
}

export function parseImportedThemeJson(
  raw: string
): { name: string; palette: ThemeColorPalette } | null {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object') return null;
    const palCandidate =
      obj.palette && typeof obj.palette === 'object'
        ? (obj.palette as Partial<ThemeColorPalette>)
        : (obj as Partial<ThemeColorPalette>);
    if (!palCandidate.canvas || !palCandidate.panel || !palCandidate.text) return null;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Imported Theme';
    return {
      name,
      palette: sanitizePalette(palCandidate, THEMES[0]!.palette),
    };
  } catch {
    return null;
  }
}

export function applyPaletteToElement(
  el: HTMLElement,
  p: ThemeColorPalette,
  themeId = 'custom'
): void {
  const isDark = !isLightHex(p.panel);
  const s = el.style;
  const elev = blendHex(p.surface, isDark ? '#FFFFFF' : '#000000', isDark ? 0.07 : 0.05);
  const hover = blendHex(p.surface, isDark ? '#FFFFFF' : '#000000', isDark ? 0.13 : 0.10);
  const surfaceAlt = blendHex(p.panel, p.canvas, 0.45);
  const textSec = blendHex(p.text, p.textMuted, 0.34);
  const textFaint = blendHex(p.textMuted, p.panel, 0.32);
  const accentHover = blendHex(p.accent, isDark ? '#FFFFFF' : '#000000', 0.12);
  const success = isDark ? p.str : blendHex(p.str, '#047857', 0.3);
  const danger = isDark ? '#C9787E' : '#C63636';

  el.dataset.theme = themeId;
  s.colorScheme = isDark ? 'dark' : 'light';
  if (isDark) el.classList.add('dark');
  else el.classList.remove('dark');

  s.setProperty('--oz-canvas', p.canvas);
  s.setProperty('--oz-panel', p.panel);
  s.setProperty('--oz-surface', p.surface);
  s.setProperty('--oz-surface-alt', surfaceAlt);
  s.setProperty('--oz-elevated', elev);
  s.setProperty('--oz-hover', hover);
  s.setProperty('--oz-border', isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.09)');
  s.setProperty('--oz-border-strong', isDark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(15, 23, 42, 0.16)');
  s.setProperty('--oz-divider', isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.06)');

  s.setProperty('--oz-text', p.text);
  s.setProperty('--oz-text-secondary', textSec);
  s.setProperty('--oz-text-muted', p.textMuted);
  s.setProperty('--oz-text-faint', textFaint);

  s.setProperty('--oz-accent', p.accent);
  s.setProperty('--oz-accent-hover', accentHover);
  s.setProperty('--oz-accent-text', p.accent);
  s.setProperty('--oz-on-accent', isDark ? p.canvas : '#FFFFFF');
  s.setProperty('--oz-accent-soft', hexToRgba(p.accent, isDark ? 0.14 : 0.11));
  s.setProperty('--oz-accent-border', hexToRgba(p.accent, 0.36));

  s.setProperty('--oz-success', success);
  s.setProperty('--oz-success-text', success);
  s.setProperty('--oz-success-soft', hexToRgba(success, 0.14));
  s.setProperty('--oz-success-border', hexToRgba(success, 0.34));

  s.setProperty('--oz-warning', p.warning);
  s.setProperty('--oz-warning-text', p.warning);
  s.setProperty('--oz-warning-soft', hexToRgba(p.warning, 0.13));
  s.setProperty('--oz-warning-border', hexToRgba(p.warning, 0.34));

  s.setProperty('--oz-danger', danger);
  s.setProperty('--oz-danger-text', danger);
  s.setProperty('--oz-danger-soft', hexToRgba(danger, 0.13));
  s.setProperty('--oz-danger-border', hexToRgba(danger, 0.34));

  s.setProperty('--oz-code-src', p.str);
  s.setProperty('--oz-code-branch', p.fn);
  s.setProperty('--oz-code-bg', p.codeBg);
  s.setProperty('--oz-code-kw', p.kw);
  s.setProperty('--oz-code-fn', p.fn);
  s.setProperty('--oz-code-num', p.num);
  s.setProperty('--oz-code-cmt', p.cmt);

  s.setProperty('--oz-scroll-track', surfaceAlt);
  s.setProperty('--oz-scroll-thumb', blendHex(p.surface, p.textMuted, 0.25));
  s.setProperty('--oz-scroll-thumb-hover', blendHex(p.surface, p.textMuted, 0.42));
}

export function applyThemeToDocument(
  themeId: ThemeId,
  overridePalette?: ThemeColorPalette
): ThemeDefinition {
  const theme = getThemeById(themeId);
  if (typeof document !== 'undefined') {
    applyPaletteToElement(
      document.documentElement,
      overridePalette ?? theme.palette,
      theme.id
    );
  }
  return theme;
}
