// SPDX-License-Identifier: BSD-3-Clause
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  Terminal,
  Cpu,
  FileCode2,
  MapPin,
  CornerDownLeft,
  Sliders,
} from 'lucide-react';
import { ElfSymbol, PeripheralDef, SourceFile } from '../types/debugger';
import { demangleCppSymbol } from '../engine/demangler';
import { useWorkspaceText } from '../i18n';

export interface CommandPaletteAction {
  id: string;
  label: string;
  subtitle?: string;
  shortcut?: string;
  category: 'Debug' | 'Flash' | 'View' | 'Tools';
  keywords?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  actions: CommandPaletteAction[];
  symbols: ElfSymbol[];
  sourceFiles: SourceFile[];
  peripherals: PeripheralDef[];
  onJumpToCode: (addr: number) => void;
  onJumpToMemory: (addr: number) => void;
  onOpenSourceFile: (path: string) => void;
}

interface PaletteItem {
  id: string;
  kind: 'address' | 'action' | 'symbol' | 'file' | 'peripheral';
  label: string;
  subtitle: string;
  shortcut?: string;
  badge: string;
  run: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  actions,
  symbols,
  sourceFiles,
  peripherals,
  onJumpToCode,
  onJumpToMemory,
  onOpenSourceFile,
}) => {
  const tr = useWorkspaceText();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    if (!open) return [];
    const q = query.trim();
    const qLow = q.toLowerCase();
    const out: PaletteItem[] = [];

    // 1. Direct hex address jump (e.g., 0x08000100 or 20000000)
    const hexMatch = q.match(/^(?:0x)?([0-9a-fA-F]{4,8})$/);
    if (hexMatch) {
      const addr = Number.parseInt(hexMatch[1]!, 16) >>> 0;
      const hexLabel = '0x' + addr.toString(16).padStart(8, '0');
      out.push({
        id: `addr-code-${hexLabel}`,
        kind: 'address',
        label: `${tr('跳转反汇编 / 代码至')} ${hexLabel}`,
        subtitle: tr('定位到目标程序地址'),
        badge: 'CODE',
        run: () => onJumpToCode(addr),
      });
      out.push({
        id: `addr-mem-${hexLabel}`,
        kind: 'address',
        label: `${tr('在内存十六进制窗口查看')} ${hexLabel}`,
        subtitle: tr('打开 Memory Viewer 并跳转'),
        badge: 'MEM',
        run: () => onJumpToMemory(addr),
      });
    }

    // 2. Quick Debug & Workbench Actions
    for (const act of actions) {
      if (
        !qLow ||
        act.label.toLowerCase().includes(qLow) ||
        (act.subtitle && act.subtitle.toLowerCase().includes(qLow)) ||
        (act.keywords && act.keywords.toLowerCase().includes(qLow)) ||
        act.category.toLowerCase().includes(qLow)
      ) {
        out.push({
          id: `act-${act.id}`,
          kind: 'action',
          label: act.label,
          subtitle: act.subtitle || act.category,
          shortcut: act.shortcut,
          badge: act.category.toUpperCase(),
          run: act.run,
        });
      }
    }

    // 3. ELF Symbols (functions & global variables)
    const maxSyms = qLow ? 28 : 8;
    let symCount = 0;
    for (const sym of symbols) {
      if (sym.value === 0) continue;
      if (sym.type !== 'FUNC' && sym.type !== 'OBJECT') continue;
      const disp = demangleCppSymbol(sym.name);
      const addrHex = '0x' + (sym.value >>> 0).toString(16).padStart(8, '0');
      if (
        qLow &&
        !disp.toLowerCase().includes(qLow) &&
        !sym.name.toLowerCase().includes(qLow) &&
        !addrHex.includes(qLow)
      ) {
        continue;
      }
      out.push({
        id: `sym-${sym.name}-${sym.value}`,
        kind: 'symbol',
        label: disp,
        subtitle: `${addrHex} · ${sym.size}B · ${sym.sectionName}`,
        badge: sym.type === 'FUNC' ? 'FUNC' : 'DATA',
        run: () => {
          if (sym.type === 'FUNC') onJumpToCode(sym.value >>> 0);
          else onJumpToMemory(sym.value >>> 0);
        },
      });
      symCount++;
      if (symCount >= maxSyms) break;
    }

    // 4. Source Files
    if (qLow) {
      for (const sf of sourceFiles) {
        const sfPath = sf.path || sf.name;
        if (sfPath.toLowerCase().includes(qLow) || sf.name.toLowerCase().includes(qLow)) {
          out.push({
            id: `file-${sfPath}`,
            kind: 'file',
            label: sf.name,
            subtitle: sfPath,
            badge: 'FILE',
            run: () => onOpenSourceFile(sfPath),
          });
        }
      }

      // 5. Peripherals & MMIO Registers
      let pCount = 0;
      for (const p of peripherals) {
        const baseHex = '0x' + (p.baseAddress >>> 0).toString(16).padStart(8, '0');
        if (p.name.toLowerCase().includes(qLow) || p.description.toLowerCase().includes(qLow)) {
          out.push({
            id: `periph-${p.name}`,
            kind: 'peripheral',
            label: `${p.name} (${baseHex})`,
            subtitle: `${p.description} · ${tr('在内存窗口查看 MMIO')}`,
            badge: 'MMIO',
            run: () => onJumpToMemory(p.baseAddress >>> 0),
          });
          pCount++;
          if (pCount >= 10) break;
        }
      }
    }

    return out.slice(0, 50);
  }, [
    tr,
    open,
    query,
    actions,
    symbols,
    sourceFiles,
    peripherals,
    onJumpToCode,
    onJumpToMemory,
    onOpenSourceFile,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const executeItem = (item: PaletteItem) => {
    onClose();
    item.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // WebKit can clear isComposing before the key confirming an IME candidate.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length > 0 ? (prev + 1) % items.length : 0));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length > 0 ? (prev - 1 + items.length) % items.length : 0));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = items[activeIndex];
      if (target) executeItem(target);
    }
  };

  const renderIcon = (kind: PaletteItem['kind']) => {
    switch (kind) {
      case 'address':
        return <MapPin className="w-3.5 h-3.5 text-oz-warning-text shrink-0" />;
      case 'symbol':
        return <Cpu className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />;
      case 'file':
        return <FileCode2 className="w-3.5 h-3.5 text-oz-success-text shrink-0" />;
      case 'peripheral':
        return <Sliders className="w-3.5 h-3.5 text-oz-secondary shrink-0" />;
      default:
        return <Terminal className="w-3.5 h-3.5 text-oz-muted shrink-0" />;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/55 flex items-start justify-center pt-[12dvh] pb-3 px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={tr('全局命令与符号搜索面板')}
        onKeyDown={handleKeyDown}
        className="w-full max-w-[620px] max-h-full bg-oz-panel border border-oz-border-strong rounded-md shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Search Input */}
        <div className="shrink-0 px-3.5 py-2.5 border-b border-oz-border flex items-center gap-2.5 bg-oz-surface">
          <Search className="w-4 h-4 text-oz-accent-text shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr('输入命令、ELF 符号、源文件名、外设或十六进制地址 (如 0x08000100)...')}
            className="min-w-0 flex-1 bg-transparent text-xs font-mono text-oz-text placeholder:text-oz-faint focus:outline-none"
          />
          <kbd className="px-1.5 py-0.5 text-[10px] font-mono text-oz-faint bg-oz-canvas border border-oz-border rounded-xs">
            ESC
          </kbd>
        </div>

        {/* Results */}
        <div ref={listRef} className="min-h-0 max-h-[400px] overflow-y-auto divide-y divide-oz-divider">
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs font-mono text-oz-faint">
              {tr('未找到匹配项')} “{query}”
            </div>
          ) : (
            items.map((item, idx) => {
              const isSelected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  data-idx={idx}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeItem(item)}
                  className={`w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                    isSelected ? 'bg-oz-accent-soft' : 'hover:bg-oz-surface'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    {renderIcon(item.kind)}
                    <div className="min-w-0 flex-1">
                      <div
                        className={`text-xs font-mono truncate ${
                          isSelected ? 'text-oz-accent-text font-semibold' : 'text-oz-text'
                        }`}
                      >
                        {item.label}
                      </div>
                      <div className="text-[10px] font-mono text-oz-faint truncate">
                        {item.subtitle}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {item.shortcut && (
                      <kbd className="px-1.5 py-0.5 text-[10px] font-mono text-oz-secondary bg-oz-canvas border border-oz-border rounded-xs">
                        {item.shortcut}
                      </kbd>
                    )}
                    <span className="text-[10px] font-mono text-oz-faint w-11 text-right">
                      {item.badge}
                    </span>
                    <CornerDownLeft className={`w-3 h-3 text-oz-accent-text ${isSelected ? '' : 'invisible'}`} />
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Footer Hint */}
        <div className="shrink-0 px-3.5 py-1.5 bg-oz-surface border-t border-oz-border flex items-center justify-between text-[10px] font-mono text-oz-faint">
          <span>{tr('↑↓ 选择 · Enter 执行 · 支持 0x 地址直达')}</span>
          <span className="tabular-nums">{tr('结果')} · {items.length}</span>
        </div>
      </div>
    </div>
  );
};
