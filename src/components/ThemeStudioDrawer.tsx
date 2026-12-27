// SPDX-License-Identifier: BSD-3-Clause
import { Check, Copy, Download, Palette, RotateCcw, Save, Trash2, X } from 'lucide-react';
import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useI18n } from '../i18n';
import {
  applyPaletteToElement,
  deleteCustomTheme,
  getThemesVersion,
  parseImportedThemeJson,
  readCustomThemes,
  saveCustomTheme,
  subscribeThemes,
  ThemeColorPalette,
  ThemeDefinition,
  ThemeId,
  THEMES,
} from '../theme/themes';
import { Button, IconButton, Input, TextButton } from '../ui';

interface ThemeStudioDrawerProps {
  activeTheme: ThemeDefinition;
  onSelectTheme: (id: ThemeId) => void;
  onClose: () => void;
}

type StudioTab = 'presets' | 'custom';

interface ColorFieldDef {
  key: keyof ThemeColorPalette;
  zh: string;
  en: string;
}

const BG_FIELDS: ColorFieldDef[] = [
  { key: 'canvas', zh: '底图画布', en: 'Canvas BG' },
  { key: 'panel', zh: '面板背景', en: 'Panel BG' },
  { key: 'surface', zh: '工具栏底色', en: 'Toolbar BG' },
  { key: 'codeBg', zh: '代码/波形底', en: 'Code / Scope BG' },
];

const FG_FIELDS: ColorFieldDef[] = [
  { key: 'text', zh: '主文字前景', en: 'Primary Text' },
  { key: 'textMuted', zh: '次要/辅助字', en: 'Muted Text' },
  { key: 'accent', zh: '主题强调色', en: 'Accent' },
  { key: 'warning', zh: '断点/警告色', en: 'BP / Warning' },
];

const SYNTAX_FIELDS: ColorFieldDef[] = [
  { key: 'kw', zh: '关键字 (kw)', en: 'Keyword (kw)' },
  { key: 'fn', zh: '函数/指令', en: 'Function / Mnemonic' },
  { key: 'num', zh: '数字/常量', en: 'Number / Const' },
  { key: 'str', zh: '字符串/波形', en: 'String / Trace' },
  { key: 'cmt', zh: '注释 (cmt)', en: 'Comment (cmt)' },
];

export const ThemeStudioDrawer: React.FC<ThemeStudioDrawerProps> = ({
  activeTheme,
  onSelectTheme,
  onClose,
}) => {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<StudioTab>('presets');
  const [preview, setPreview] = useState<ThemeColorPalette | null>(null);
  const draft = preview ?? activeTheme.palette;
  const [customName, setCustomName] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const version = useSyncExternalStore(subscribeThemes, getThemesVersion, getThemesVersion);
  const customThemes = React.useMemo(() => {
    void version;
    return readCustomThemes();
  }, [version]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  // Saving, deleting or reverting can remove or disable the focused button.
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (focused === document.body || focused?.matches(':disabled')) dialogRef.current?.focus();
  }, [tab, version, preview]);

  // Reselecting the current theme keeps its ID, so the workbench effect won't run.
  useLayoutEffect(() => {
    if (!preview) return;
    const root = document.documentElement;
    applyPaletteToElement(root, preview, activeTheme.id);
    return () => applyPaletteToElement(root, activeTheme.palette, activeTheme.id);
  }, [activeTheme, preview]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 2400);
  };

  const selectTheme = (id: ThemeId) => {
    setPreview(null);
    setCustomName('');
    onSelectTheme(id);
  };

  const handleSaveCustom = () => {
    const fallbackName = zh
      ? `自定义主题 ${customThemes.length + 1}`
      : `Custom Theme ${customThemes.length + 1}`;
    const saved = saveCustomTheme(customName.trim() || fallbackName, draft);
    selectTheme(saved.id);
    setTab('presets');
    flashNotice(zh ? `已保存主题「${saved.name}」` : `Saved theme "${saved.name}"`);
  };

  const handleDeleteCustom = (id: string, name: string) => {
    deleteCustomTheme(id);
    if (activeTheme.id === id) {
      selectTheme(THEMES[0]!.id);
    }
    flashNotice(zh ? `已删除主题「${name}」` : `Deleted "${name}"`);
  };

  const handleCopyJson = async () => {
    const payload = JSON.stringify(
      {
        name: customName.trim() || (zh ? activeTheme.name : activeTheme.nameEn),
        palette: draft,
      },
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(payload);
      flashNotice(zh ? '已复制主题 JSON 到剪贴板' : 'Copied theme JSON to clipboard');
    } catch {
      window.prompt(zh ? '复制以下 JSON：' : 'Copy theme JSON:', payload);
    }
  };

  const handleImportJson = () => {
    const raw = window.prompt(zh ? '粘贴主题 JSON 配置：' : 'Paste theme JSON:');
    if (!raw) return;
    const parsed = parseImportedThemeJson(raw);
    if (!parsed) {
      flashNotice(zh ? 'JSON 格式无效，至少需要 canvas/panel/text' : 'Invalid theme JSON');
      return;
    }
    setPreview(parsed.palette);
    setCustomName(parsed.name);
    flashNotice(
      zh ? `已载入预览「${parsed.name}」，点击保存即可持久化` : `Previewing "${parsed.name}" — click Save to keep`
    );
  };

  const renderFieldGroup = (title: string, fields: ColorFieldDef[]) => (
    <div className="mb-3.5">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-oz-faint mb-2">
        {title}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {fields.map((f) => (
          <label
            key={f.key}
            className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-oz-surface border border-oz-border hover:border-oz-border-strong transition-colors cursor-pointer"
          >
            <span className="text-[11.5px] text-oz-secondary truncate">{zh ? f.zh : f.en}</span>
            <span className="inline-flex items-center gap-1.5 shrink-0">
              <span className="font-mono text-[10px] text-oz-muted">{draft[f.key]}</span>
              <input
                type="color"
                value={draft[f.key]}
                onChange={(e) => setPreview({ ...draft, [f.key]: e.target.value.toUpperCase() })}
                className="w-5 h-5 rounded cursor-pointer border-0 bg-transparent p-0"
              />
            </span>
          </label>
        ))}
      </div>
    </div>
  );

  return (
    <dialog
      ref={dialogRef}
      aria-label={zh ? '主题与自定义配色' : 'Themes & Custom Palette'}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (['F5', 'F6', 'F10', 'F11'].includes(e.key) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      className="my-0 ml-auto mr-0 w-[410px] max-w-[94vw] h-dvh max-h-none bg-oz-panel text-oz-text border-l border-oz-border-strong p-0 shadow-2xl backdrop:bg-black/35"
    >
      <div className="h-full flex flex-col">
        <div className="px-4 py-3 border-b border-oz-border flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Palette className="w-4 h-4 text-oz-accent-text" />
            <h2 className="text-sm font-semibold text-oz-text">
              {zh ? '主题与自定义配色' : 'Themes & Custom Palette'}
            </h2>
          </div>
          <IconButton size="xs" variant="ghost" onClick={onClose} aria-label={zh ? '关闭' : 'Close'}>
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        <div className="px-4 py-2 bg-oz-surface border-b border-oz-border flex items-center gap-2 shrink-0">
          <Button
            size="xs"
            variant={tab === 'presets' ? 'accent' : 'secondary'}
            className="flex-1"
            onClick={() => setTab('presets')}
          >
            {zh ? `内置护眼主题 (${THEMES.length})` : `Curated Themes (${THEMES.length})`}
          </Button>
          <Button
            size="xs"
            variant={tab === 'custom' ? 'accent' : 'secondary'}
            className="flex-1"
            onClick={() => setTab('custom')}
          >
            {zh ? '自定义前景 / 背景 / 高亮' : 'Customize Palette'}
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {notice && (
            <div className="mb-3 px-3 py-1.5 rounded-md bg-oz-accent-soft border border-oz-accent-border text-oz-accent-text text-xs">
              {notice}
            </div>
          )}

          {tab === 'presets' ? (
            <>
              <div className="text-[11px] font-semibold uppercase tracking-wider text-oz-faint mb-2.5">
                {zh ? '低眩光护眼暗色与清爽浅色（点击即时切换）' : 'Low-glare dark & daylight themes'}
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                {THEMES.map((theme) => {
                  const isSelected = theme.id === activeTheme.id && !preview;
                  const swatches = [
                    theme.palette.canvas,
                    theme.palette.panel,
                    theme.palette.accent,
                    theme.palette.kw,
                    theme.palette.str,
                  ];
                  return (
                    <TextButton
                      key={theme.id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => selectTheme(theme.id)}
                      className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between ${
                        isSelected
                          ? 'bg-oz-accent-soft border-oz-accent shadow-xs'
                          : 'bg-oz-surface border-oz-border hover:border-oz-border-strong'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-1 mb-1">
                          <span className="text-xs font-semibold text-oz-text truncate">
                            {zh ? theme.name : theme.nameEn}
                          </span>
                          <span className="inline-flex items-center gap-1 shrink-0">
                            {isSelected && <Check className="w-3.5 h-3.5 text-oz-accent-text" />}
                            <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-oz-elevated text-oz-muted">
                              {theme.isDark ? 'Dark' : 'Light'}
                            </span>
                          </span>
                        </div>
                        <p className="text-[10.5px] text-oz-muted leading-snug mb-2 line-clamp-2">
                          {zh ? theme.subtitle : theme.subtitleEn}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        {swatches.map((hex, idx) => (
                          <span
                            key={idx}
                            className="h-2.5 flex-1 rounded-[3px] border border-oz-border"
                            style={{ backgroundColor: hex }}
                          />
                        ))}
                      </div>
                    </TextButton>
                  );
                })}
              </div>

              {customThemes.length > 0 && (
                <div className="mt-5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-oz-faint mb-2">
                    {zh ? '我的自定义主题（已保存）' : 'Saved Custom Themes'}
                  </div>
                  <div className="space-y-2">
                    {customThemes.map((theme) => {
                      const isSelected = theme.id === activeTheme.id && !preview;
                      const swatches = [
                        theme.palette.canvas,
                        theme.palette.panel,
                        theme.palette.accent,
                        theme.palette.str,
                      ];
                      return (
                        <div
                          key={theme.id}
                          className={`px-3 py-2 rounded-lg border flex items-center justify-between gap-2 ${
                            isSelected
                              ? 'bg-oz-accent-soft border-oz-accent'
                              : 'bg-oz-surface border-oz-border hover:border-oz-border-strong'
                          }`}
                        >
                          <TextButton
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => selectTheme(theme.id)}
                            className="flex-1 text-left min-w-0 cursor-pointer"
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-semibold text-oz-text truncate">
                                ★ {theme.name}
                              </span>
                              {isSelected && <Check className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />}
                            </div>
                            <div className="flex items-center gap-1 mt-1.5 max-w-36">
                              {swatches.map((hex, i) => (
                                <span
                                  key={i}
                                  className="h-2 flex-1 rounded-[2px] border border-oz-border"
                                  style={{ backgroundColor: hex }}
                                />
                              ))}
                            </div>
                          </TextButton>
                          <IconButton
                            size="xs"
                            variant="danger"
                            title={zh ? '删除主题' : 'Delete theme'}
                            onClick={() => handleDeleteCustom(theme.id, theme.name)}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </IconButton>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="text-[11.5px] text-oz-muted mb-3">
                {zh
                  ? '基于当前主题微调任意前景、背景与代码高亮色，拖动即实时预览，满意后可命名保存。'
                  : 'Tweak any foreground, background, or syntax color with instant live preview, then save as your own theme.'}
              </p>

              {renderFieldGroup(zh ? '背景与容器' : 'Backgrounds & Surfaces', BG_FIELDS)}
              {renderFieldGroup(zh ? '前景文字与强调色' : 'Foreground & Accents', FG_FIELDS)}
              {renderFieldGroup(zh ? '代码高亮与波形通道色' : 'Syntax Highlight & Scope', SYNTAX_FIELDS)}

              <div className="pt-2 border-t border-oz-divider space-y-2">
                <div className="flex items-center gap-2">
                  <Input
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                    placeholder={zh ? '主题名称，例如：深夜护眼绿' : 'Theme name, e.g. Midnight Mint'}
                    className="flex-1"
                  />
                  <Button size="sm" variant="primary" onClick={handleSaveCustom}>
                    <Save className="w-3.5 h-3.5" />
                    {zh ? '保存' : 'Save'}
                  </Button>
                </div>

                <div className="flex items-center gap-2">
                  <Button size="xs" variant="secondary" className="flex-1" onClick={() => void handleCopyJson()}>
                    <Copy className="w-3 h-3" />
                    {zh ? '复制 JSON' : 'Copy JSON'}
                  </Button>
                  <Button size="xs" variant="secondary" className="flex-1" onClick={handleImportJson}>
                    <Download className="w-3 h-3" />
                    {zh ? '导入 JSON' : 'Import JSON'}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!preview}
                    onClick={() => setPreview(null)}
                    title={zh ? '恢复到当前主题' : 'Revert unsaved changes'}
                  >
                    <RotateCcw className="w-3 h-3" />
                    {zh ? '还原' : 'Revert'}
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
};
