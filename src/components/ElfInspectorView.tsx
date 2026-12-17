// SPDX-License-Identifier: BSD-3-Clause
import React, { useMemo, useRef, useState } from 'react';
import {
  Search,
  Crosshair,
  Eye,
  AlertTriangle,
  CheckCircle2,
  LayoutGrid,
  Layers,
  FileUp,
} from 'lucide-react';
import {
  ElfSymbol,
  ParsedElfImage,
  RiscvIsaExtensions,
} from '../types/debugger';
import {
  isInstructionAllowedBySubset,
} from '../engine/disassembler';
import {
  analyzeStaticStackUsage,
  buildElfFootprintItems,
  computeTreemapLayout,
  parseGccStackUsageText,
} from '../engine/elfAnalyzer';
import { VirtualList } from '../ui';
import { useWorkspaceText } from '../i18n';
import { riscvSubsetPresets } from '../engine/riscvIsa';

interface ElfInspectorViewProps {
  elf: ParsedElfImage;
  riscvSubset: RiscvIsaExtensions;
  activePresetId: string;
  onSelectRiscvPreset: (presetId: string) => void;
  onToggleRiscvExtension: (key: keyof RiscvIsaExtensions) => void;
  onJumpToCode: (addr: number) => void;
  onJumpToMemory: (addr: number) => void;
  onAddWatchSymbol: (sym: ElfSymbol) => void;
}

const ALL_RV32_EXT_KEYS = [
  { key: 'I', group: 'G', desc: '基础整数指令集' },
  { key: 'M', group: 'G', desc: '整数乘除法' },
  { key: 'A', group: 'G', desc: '原子操作 (lr/sc/amo)' },
  { key: 'F', group: 'G', desc: '单精度浮点 (32-bit)' },
  { key: 'D', group: 'G', desc: '双精度浮点 (64-bit)' },
  { key: 'Zicsr', group: 'G', desc: '控制与状态寄存器' },
  { key: 'Zifencei', group: 'G', desc: '指令流同步 fence.i' },
  { key: 'C', group: 'C', desc: '16位压缩指令' },
  { key: 'Zba', group: 'B', desc: '地址生成 (sh1/2/3add)' },
  { key: 'Zbb', group: 'B', desc: '基础位操作 (clz/rev8/min)' },
  { key: 'Zbc', group: 'B', desc: '无进位乘法 (clmul)' },
  { key: 'Zbs', group: 'B', desc: '单比特操作 (bset/bext)' },
  { key: 'XAndes', group: 'X', desc: 'Andes 扩展 (DSP / 性能 / 紧凑编码)' },
] as const satisfies ReadonlyArray<{
  key: keyof RiscvIsaExtensions;
  group: string;
  desc: string;
}>;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${bytes} B`;
}

export const ElfInspectorView: React.FC<ElfInspectorViewProps> = ({
  elf,
  riscvSubset,
  activePresetId,
  onSelectRiscvPreset,
  onToggleRiscvExtension,
  onJumpToCode,
  onJumpToMemory,
  onAddWatchSymbol,
}) => {
  const tr = useWorkspaceText();
  const [activeTable, setActiveTable] = useState<
    'treemap' | 'stack' | 'sections' | 'symbols' | 'programs'
  >('treemap');
  const [treemapRegion, setTreemapRegion] = useState<'FLASH' | 'RAM'>('FLASH');
  const [symQuery, setSymQuery] = useState('');
  const [suEntries, setSuEntries] = useState<ReturnType<typeof parseGccStackUsageText>>([]);
  const [suFileName, setSuFileName] = useState<string | null>(null);
  const suInputRef = useRef<HTMLInputElement | null>(null);

  const { header, footprint, sections, programHeaders, symbols, instructions } = elf;
  const flashPct = Math.min(100, (footprint.flashUsed / footprint.flashCapacity) * 100);
  const ramPct = Math.min(100, (footprint.ramUsed / footprint.ramCapacity) * 100);

  const treemapItems = useMemo(
    () => buildElfFootprintItems(elf, treemapRegion, 32),
    [elf, treemapRegion]
  );
  const treemapRects = useMemo(() => computeTreemapLayout(treemapItems), [treemapItems]);
  const stackEntries = useMemo(
    () => analyzeStaticStackUsage(elf, suEntries),
    [elf, suEntries]
  );

  const extInstructionCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const ins of instructions) {
      const ext = ins.isaExt ?? 'Other';
      for (const part of ext.split('+')) {
        counts[part] = (counts[part] ?? 0) + 1;
      }
    }
    return counts;
  }, [instructions]);

  const violationCount = useMemo(() => {
    if (header.architecture !== 'RISCV_RV32') return 0;
    return instructions.filter((ins) => !isInstructionAllowedBySubset(ins.isaExt, riscvSubset)).length;
  }, [header.architecture, instructions, riscvSubset]);

  const filteredSymbols = useMemo(() => {
    const q = symQuery.trim().toLowerCase();
    if (!q) return symbols;
    return symbols.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.sectionName.toLowerCase().includes(q) ||
        s.value.toString(16).includes(q)
    );
  }, [symbols, symQuery]);

  return (
    <div className="flex-1 overflow-y-auto bg-oz-canvas p-6">
      <div className="max-w-[1360px] mx-auto space-y-6">
        {/* Top Metadata Header */}
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-oz-border pb-4">
          <div>
            <h1 className="font-display text-xl font-semibold text-oz-text">
              {elf.fileName}
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs font-mono text-oz-muted">
              <span>ELF{header.elfClass}</span>
              <span aria-hidden="true">·</span>
              <span>{header.endianness === 'little' ? 'Little-Endian' : 'Big-Endian'}</span>
              <span aria-hidden="true">·</span>
              <span className="text-oz-accent-text">{header.machineName}</span>
              <span aria-hidden="true">·</span>
              <span>{header.typeName}</span>
              <span aria-hidden="true">·</span>
              <span>Entry 0x{(header.entryPoint >>> 0).toString(16).padStart(8, '0')}</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(elf.fileSize)}</span>
            </div>
          </div>
          {header.isaString && (
            <div className="text-xs font-mono text-oz-secondary bg-oz-panel border border-oz-border px-3 py-1.5 rounded">
              ISA: <span className="text-oz-accent-text">{header.isaString}</span>
              {header.floatAbi ? ` · Float ABI: ${header.floatAbi}` : ''}
            </div>
          )}
        </div>

        {/* Flash & RAM Memory Footprint Row */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Flash Footprint */}
          <div className="bg-oz-panel border border-oz-border rounded-lg p-4 space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="font-display text-sm font-semibold text-oz-text">
                {tr('Flash / ROM 占用分布')}
              </h2>
              <div className="font-mono text-xs text-oz-secondary tabular-nums">
                <span className="text-oz-accent-text font-semibold">{formatBytes(footprint.flashUsed)}</span>
                <span className="text-oz-faint">
                  {' '}
                  / {formatBytes(footprint.flashCapacity)} ({flashPct.toFixed(2)}%)
                </span>
              </div>
            </div>
            <div className="h-3 bg-oz-canvas rounded overflow-hidden flex border border-oz-border">
              {footprint.flashSegments.map((seg) => (
                <div
                  key={seg.name}
                  style={{
                    width: `${Math.max(2, (seg.size / Math.max(1, footprint.flashUsed)) * 100)}%`,
                    backgroundColor: seg.color,
                  }}
                  title={`${seg.name}: ${seg.size} B`}
                />
              ))}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono text-oz-muted">
              {footprint.flashSegments.map((seg) => (
                <span key={seg.name} className="inline-flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-xs inline-block" style={{ backgroundColor: seg.color }} />
                  <span className="text-oz-text">{seg.name}</span>
                  <span>{formatBytes(seg.size)}</span>
                </span>
              ))}
            </div>
          </div>

          {/* RAM Footprint */}
          <div className="bg-oz-panel border border-oz-border rounded-lg p-4 space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="font-display text-sm font-semibold text-oz-text">
                {tr('SRAM 占用分布')}
              </h2>
              <div className="font-mono text-xs text-oz-secondary tabular-nums">
                <span className="text-oz-warning-text font-semibold">{formatBytes(footprint.ramUsed)}</span>
                <span className="text-oz-faint">
                  {' '}
                  / {formatBytes(footprint.ramCapacity)} ({ramPct.toFixed(2)}%)
                </span>
              </div>
            </div>
            <div className="h-3 bg-oz-canvas rounded overflow-hidden flex border border-oz-border">
              {footprint.ramSegments.map((seg) => (
                <div
                  key={seg.name}
                  style={{
                    width: `${Math.max(2, (seg.size / Math.max(1, footprint.ramUsed)) * 100)}%`,
                    backgroundColor: seg.color,
                  }}
                  title={`${seg.name}: ${seg.size} B`}
                />
              ))}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono text-oz-muted">
              {footprint.ramSegments.map((seg) => (
                <span key={seg.name} className="inline-flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-xs inline-block" style={{ backgroundColor: seg.color }} />
                  <span className="text-oz-text">{seg.name}</span>
                  <span>{formatBytes(seg.size)}</span>
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* RISC-V RV32GCB & Subset Compliance Matrix */}
        {header.architecture === 'RISCV_RV32' && (
          <div className="bg-oz-panel border border-oz-border rounded-lg p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-sm font-semibold text-oz-text">
                  {tr('RISC-V RV32GCB 指令集扩展与子集校验矩阵')}
                </h2>
                <p className="text-xs text-oz-muted mt-0.5">
                  {tr('自动模式显示 SoC 与 ELF 实际覆盖到的扩展，不报超出；按所选 SoC 校验以目标 ISA 为基线标出超集指令；也可选择 HPMicro 家族预设或手动切换扩展做子集检查。')}
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs font-mono">
                {activePresetId === 'auto' ? (
                  <span className="text-oz-secondary">{tr('自动（显示覆盖）')} · {instructions.length} {tr('条指令')}</span>
                ) : violationCount === 0 ? (
                  <span className="inline-flex items-center gap-1.5 text-oz-success-text">
                    <CheckCircle2 className="w-4 h-4" />
                    {tr('全部')} {instructions.length}{' '}
                    {activePresetId === 'strict' ? tr('条指令符合所选 SoC ISA') : tr('条指令符合当前子集')}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-oz-warning-text">
                    <AlertTriangle className="w-4 h-4" />
                    {tr('发现')} {violationCount}{' '}
                    {activePresetId === 'strict' ? tr('条指令超出所选 SoC ISA') : tr('条指令超出所选子集')}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: 'auto', label: tr('自动（显示覆盖）') },
                { id: 'strict', label: tr('按所选 SoC 校验') },
                ...riscvSubsetPresets().map((p) => ({ id: p.id, label: p.label })),
                ...(activePresetId === 'custom' ? [{ id: 'custom', label: tr('自定义') }] : []),
              ].map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectRiscvPreset(p.id)}
                  className={`px-2.5 py-1 text-xs font-mono rounded border transition-colors cursor-pointer whitespace-nowrap ${
                    activePresetId === p.id
                      ? 'bg-oz-accent-soft border-oz-accent-border text-oz-accent-text'
                      : 'bg-oz-canvas border-oz-border text-oz-muted hover:text-oz-text'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
              {ALL_RV32_EXT_KEYS.map((item) => {
                const enabled = riscvSubset[item.key];
                const usedCount = extInstructionCounts[item.key] ?? 0;
                const declaredInElf = header.riscvExtensions?.[item.key] ?? false;
                const isViolation = !enabled && (usedCount > 0 || declaredInElf);
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onToggleRiscvExtension(item.key)}
                    className={`p-2.5 rounded border text-left transition-colors cursor-pointer ${
                      isViolation
                        ? 'bg-oz-warning-soft border-oz-warning-border'
                        : enabled
                        ? 'bg-oz-surface border-oz-accent-border hover:border-oz-accent'
                        : 'bg-oz-canvas border-oz-border opacity-60 hover:opacity-90'
                    }`}
                  >
                    <div className="flex items-center justify-between font-mono text-xs">
                      <span className={enabled ? 'text-oz-text font-semibold' : 'text-oz-faint'}>
                        {item.key}
                      </span>
                      <span className="text-[10px] text-oz-faint">
                        {item.group} · {usedCount} inst
                      </span>
                    </div>
                    <div className="text-[11px] text-oz-muted truncate mt-1">{tr(item.desc)}</div>
                    <div className="text-[10px] font-mono mt-1 text-oz-faint">
                      {isViolation && usedCount > 0
                        ? tr('子集禁用但代码已使用')
                        : isViolation
                        ? tr('ELF 声明超出当前子集')
                        : declaredInElf
                        ? tr('ELF 属性已声明')
                        : tr('未在 ELF 中声明')}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Section / Symbol / Program / Treemap / Stack Tables */}
        <div className="bg-oz-panel border border-oz-border rounded-lg overflow-hidden">
          <input
            ref={suInputRef}
            type="file"
            accept=".su,.txt"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                void f.text().then((txt) => {
                  setSuEntries(parseGccStackUsageText(txt));
                  setSuFileName(f.name);
                });
              }
              e.target.value = '';
            }}
          />
          <div className="px-4 py-2.5 bg-oz-surface border-b border-oz-border flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  { id: 'treemap', label: tr('体积 Treemap') },
                  { id: 'stack', label: `${tr('静态栈深')} (${stackEntries.length})` },
                  { id: 'sections', label: `Sections (${sections.length})` },
                  { id: 'symbols', label: `Symbols (${symbols.length})` },
                  { id: 'programs', label: `Program Headers (${programHeaders.length})` },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTable(t.id)}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                    activeTable === t.id
                      ? 'bg-oz-elevated text-oz-accent-text'
                      : 'text-oz-muted hover:text-oz-text'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {activeTable === 'treemap' && (
              <div className="flex items-center gap-1.5 text-xs font-mono">
                <LayoutGrid className="w-3.5 h-3.5 text-oz-accent-text" />
                {(['FLASH', 'RAM'] as const).map((reg) => (
                  <button
                    key={reg}
                    type="button"
                    onClick={() => setTreemapRegion(reg)}
                    className={`h-6 px-2 rounded border cursor-pointer ${
                      treemapRegion === reg
                        ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border font-semibold'
                        : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
                    }`}
                  >
                    {reg === 'FLASH' ? 'Flash / ROM' : 'SRAM'}
                  </button>
                ))}
              </div>
            )}

            {activeTable === 'stack' && (
              <div className="flex items-center gap-2 text-xs font-mono">
                {suFileName && (
                  <span className="text-[11px] text-oz-success-text">
                    {tr('已叠加 GCC .su:')} {suFileName} ({suEntries.length} {tr('函数')})
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => suInputRef.current?.click()}
                  className="h-7 px-2.5 inline-flex items-center gap-1 text-xs text-oz-secondary hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer whitespace-nowrap"
                >
                  <FileUp className="w-3.5 h-3.5 text-oz-accent-text" />
                  {tr('导入 GCC -fstack-usage (.su)')}
                </button>
              </div>
            )}

            {activeTable === 'symbols' && (
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-oz-faint absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={symQuery}
                  onChange={(e) => setSymQuery(e.target.value)}
                  placeholder={tr('过滤符号名、节区或地址...')}
                  className="w-60 h-7 pl-8 pr-2.5 text-xs bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
                />
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            {activeTable === 'treemap' && (
              <div className="p-4 space-y-3">
                <div className="flex items-center justify-between text-xs font-mono text-oz-muted">
                  <span>
                    {treemapRegion === 'FLASH' ? 'Flash / ROM' : 'SRAM'} Top {treemapItems.length}{' '}
                    {tr('符号体积占比（点击任意色块直接跳转代码或内存）')}
                  </span>
                  <span className="tabular-nums text-oz-secondary">
                    {tr('合计')} {formatBytes(treemapItems.reduce((a, b) => a + b.size, 0))}
                  </span>
                </div>
                {treemapRects.length === 0 ? (
                  <div className="h-56 flex items-center justify-center text-xs font-mono text-oz-faint bg-oz-canvas border border-oz-border rounded">
                    {[tr('当前 ELF 中未检测到'), treemapRegion, tr('符号体积信息')].filter(Boolean).join(' ')}
                  </div>
                ) : (
                  <div className="relative w-full h-72 bg-oz-canvas border border-oz-border rounded overflow-hidden">
                    {treemapRects.map((rect, idx) => {
                      const palette = [
                        'bg-oz-accent-soft border-oz-accent-border text-oz-accent-text',
                        'bg-oz-surface border-oz-border-strong text-oz-text',
                        'bg-oz-warning-soft border-oz-warning-border text-oz-warning-text',
                        'bg-oz-success-soft border-oz-success-border text-oz-success-text',
                        'bg-oz-elevated border-oz-border-strong text-oz-secondary',
                      ];
                      const tone = palette[idx % palette.length];
                      const showLabel = rect.w >= 9 && rect.h >= 12;
                      return (
                        <button
                          key={rect.item.id}
                          type="button"
                          onClick={() =>
                            rect.item.region === 'FLASH'
                              ? onJumpToCode(rect.item.address)
                              : onJumpToMemory(rect.item.address)
                          }
                          title={`${rect.item.demangledName} (${rect.item.sectionName}) · ${formatBytes(rect.item.size)} (${rect.item.percent.toFixed(1)}%) @ 0x${rect.item.address.toString(16).padStart(8, '0')}`}
                          style={{
                            position: 'absolute',
                            left: `${rect.x}%`,
                            top: `${rect.y}%`,
                            width: `${rect.w}%`,
                            height: `${rect.h}%`,
                          }}
                          className={`p-1.5 border text-left overflow-hidden flex flex-col justify-between transition-opacity hover:opacity-85 cursor-pointer font-mono ${tone}`}
                        >
                          {showLabel && (
                            <>
                              <span className="text-[11px] font-semibold truncate block w-full">
                                {rect.item.demangledName}
                              </span>
                              <span className="text-[10px] opacity-80 tabular-nums truncate block w-full">
                                {formatBytes(rect.item.size)} ({rect.item.percent.toFixed(1)}%)
                              </span>
                            </>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {activeTable === 'stack' && (
              <table className="w-full text-xs font-mono">
                <thead className="bg-oz-surface-alt text-oz-muted border-b border-oz-border">
                  <tr>
                    <th className="py-2 px-3 text-left font-medium">
                      <span className="inline-flex items-center gap-1">
                        <Layers className="w-3.5 h-3.5 text-oz-accent-text" />
                        {tr('函数名 (Call Root)')}
                      </span>
                    </th>
                    <th className="py-2 px-3 text-right font-medium">{tr('自身栈帧')}</th>
                    <th className="py-2 px-3 text-right font-medium">{tr('最坏调用链栈深')}</th>
                    <th className="py-2 px-3 text-left font-medium">{tr('来源')}</th>
                    <th className="py-2 px-3 text-left font-medium">{tr('静态调用子函数 (Callees)')}</th>
                    <th className="py-2 px-3 text-right font-medium">{tr('操作')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-oz-divider">
                  {stackEntries.map((st) => (
                    <tr key={st.functionName} className="hover:bg-oz-surface">
                      <td className="py-2 px-3 text-oz-text font-medium" title={st.sourceHint || st.functionName}>
                        {st.demangledName}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums text-oz-secondary">
                        {st.selfBytes} B
                      </td>
                      <td
                        className={`py-2 px-3 text-right tabular-nums font-semibold ${
                          st.worstCaseBytes >= 512
                            ? 'text-oz-danger-text'
                            : st.worstCaseBytes >= 192
                            ? 'text-oz-warning-text'
                            : 'text-oz-success-text'
                        }`}
                      >
                        {st.worstCaseBytes} B
                      </td>
                      <td className="py-2 px-3 text-[11px] text-oz-muted">
                        {st.qualifier === 'estimated' ? tr('反汇编估算') : `GCC .su (${st.qualifier})`}
                      </td>
                      <td className="py-2 px-3 text-[11px] text-oz-faint truncate max-w-[260px]">
                        {st.callees.length > 0 ? st.callees.join(', ') : tr('— (叶子函数)')}
                      </td>
                      <td className="py-2 px-3 text-right">
                        {st.address > 0 && (
                          <button
                            type="button"
                            onClick={() => onJumpToCode(st.address)}
                            className="inline-flex items-center gap-1 text-oz-accent-text hover:underline cursor-pointer"
                          >
                            <Crosshair className="w-3 h-3" />
                            {tr('定位')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {activeTable === 'sections' && (
              <table className="w-full text-xs font-mono">
                <thead className="bg-oz-surface-alt text-oz-muted border-b border-oz-border">
                  <tr>
                    <th className="py-2 px-3 text-left font-medium">#</th>
                    <th className="py-2 px-3 text-left font-medium">Name</th>
                    <th className="py-2 px-3 text-left font-medium">Type</th>
                    <th className="py-2 px-3 text-left font-medium">Region</th>
                    <th className="py-2 px-3 text-left font-medium">VMA Addr</th>
                    <th className="py-2 px-3 text-right font-medium">Offset</th>
                    <th className="py-2 px-3 text-right font-medium">Size</th>
                    <th className="py-2 px-3 text-left font-medium">Flags</th>
                    <th className="py-2 px-3 text-right font-medium">{tr('操作')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-oz-divider">
                  {sections.map((sec) => (
                    <tr key={sec.index} className="hover:bg-oz-surface">
                      <td className="py-2 px-3 text-oz-faint">{sec.index}</td>
                      <td className="py-2 px-3 text-oz-text font-medium">{sec.name || '(null)'}</td>
                      <td className="py-2 px-3 text-oz-muted">{sec.typeName}</td>
                      <td className="py-2 px-3">
                        <span
                          className={
                            sec.region === 'FLASH'
                              ? 'text-oz-accent-text'
                              : sec.region === 'RAM'
                              ? 'text-oz-warning-text'
                              : 'text-oz-faint'
                          }
                        >
                          {sec.region}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-oz-secondary">
                        0x{(sec.addr >>> 0).toString(16).padStart(8, '0')}
                      </td>
                      <td className="py-2 px-3 text-right text-oz-muted">
                        0x{sec.offset.toString(16)}
                      </td>
                      <td className="py-2 px-3 text-right text-oz-text">{sec.size} B</td>
                      <td className="py-2 px-3 text-oz-muted">{sec.flagsText}</td>
                      <td className="py-2 px-3 text-right">
                        {sec.addr > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              sec.flagsText.includes('X')
                                ? onJumpToCode(sec.addr)
                                : onJumpToMemory(sec.addr)
                            }
                            className="inline-flex items-center gap-1 text-oz-accent-text hover:underline cursor-pointer"
                          >
                            <Crosshair className="w-3 h-3" />
                            {tr('定位')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {activeTable === 'symbols' && (
              <div className="text-xs font-mono">
                <div className="grid grid-cols-[minmax(180px,2.2fr)_110px_76px_72px_72px_minmax(90px,1fr)_120px] items-center bg-oz-surface-alt text-oz-muted border-b border-oz-border py-2 px-3 font-medium">
                  <span>Symbol ({filteredSymbols.length.toLocaleString()})</span>
                  <span>Address</span>
                  <span className="text-right">Size</span>
                  <span>Type</span>
                  <span>Bind</span>
                  <span>Section</span>
                  <span className="text-right">{tr('操作')}</span>
                </div>
                <VirtualList
                  items={filteredSymbols}
                  rowHeight={30}
                  className="h-[440px]"
                  getKey={(sym) => `${sym.index}-${sym.name}`}
                  emptyState={
                    <div className="py-8 text-center text-oz-faint">{tr('未找到匹配符号')}</div>
                  }
                  renderRow={(sym) => {
                    const cleanAddr =
                      header.architecture === 'ARM_CORTEX_M' && sym.type === 'FUNC'
                        ? (sym.value & ~1) >>> 0
                        : sym.value >>> 0;
                    return (
                      <div className="h-full grid grid-cols-[minmax(180px,2.2fr)_110px_76px_72px_72px_minmax(90px,1fr)_120px] items-center px-3 border-b border-oz-divider hover:bg-oz-surface tabular-nums">
                        <span className="text-oz-text font-medium truncate pr-2" title={sym.name}>
                          {sym.name}
                        </span>
                        <span className="text-oz-accent-text">
                          0x{cleanAddr.toString(16).padStart(8, '0')}
                        </span>
                        <span className="text-right text-oz-secondary pr-2">{sym.size} B</span>
                        <span className="text-oz-muted truncate">{sym.type}</span>
                        <span className="text-oz-muted truncate">{sym.bind}</span>
                        <span className="text-oz-muted truncate pr-2">{sym.sectionName}</span>
                        <div className="flex items-center justify-end gap-3">
                          {sym.type === 'OBJECT' && (
                            <button
                              type="button"
                              onClick={() => onAddWatchSymbol(sym)}
                              className="inline-flex items-center gap-1 text-oz-warning-text hover:underline cursor-pointer"
                            >
                              <Eye className="w-3 h-3" />
                              {tr('监视')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              sym.type === 'OBJECT'
                                ? onJumpToMemory(cleanAddr)
                                : onJumpToCode(cleanAddr)
                            }
                            className="inline-flex items-center gap-1 text-oz-accent-text hover:underline cursor-pointer"
                          >
                            <Crosshair className="w-3 h-3" />
                            {tr('跳转')}
                          </button>
                        </div>
                      </div>
                    );
                  }}
                />
              </div>
            )}

            {activeTable === 'programs' && (
              <table className="w-full text-xs font-mono">
                <thead className="bg-oz-surface-alt text-oz-muted border-b border-oz-border">
                  <tr>
                    <th className="py-2 px-3 text-left font-medium">#</th>
                    <th className="py-2 px-3 text-left font-medium">Type</th>
                    <th className="py-2 px-3 text-left font-medium">Flags</th>
                    <th className="py-2 px-3 text-left font-medium">Offset</th>
                    <th className="py-2 px-3 text-left font-medium">VirtAddr</th>
                    <th className="py-2 px-3 text-left font-medium">PhysAddr</th>
                    <th className="py-2 px-3 text-right font-medium">FileSiz</th>
                    <th className="py-2 px-3 text-right font-medium">MemSiz</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-oz-divider">
                  {programHeaders.map((ph) => (
                    <tr key={ph.index} className="hover:bg-oz-surface">
                      <td className="py-2 px-3 text-oz-faint">{ph.index}</td>
                      <td className="py-2 px-3 text-oz-text">{ph.typeName}</td>
                      <td className="py-2 px-3 text-oz-accent-text">{ph.flagsText}</td>
                      <td className="py-2 px-3 text-oz-muted">0x{ph.offset.toString(16)}</td>
                      <td className="py-2 px-3 text-oz-secondary">
                        0x{(ph.vaddr >>> 0).toString(16).padStart(8, '0')}
                      </td>
                      <td className="py-2 px-3 text-oz-muted">
                        0x{(ph.paddr >>> 0).toString(16).padStart(8, '0')}
                      </td>
                      <td className="py-2 px-3 text-right text-oz-secondary">{ph.filesz} B</td>
                      <td className="py-2 px-3 text-right text-oz-secondary">{ph.memsz} B</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
