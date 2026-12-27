// SPDX-License-Identifier: BSD-3-Clause
import { useTargetEdit } from './useTargetEdit';
import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { PeripheralRegister, PeripheralRegisterField } from '../types/debugger';
import {
  canWriteSvdRegister,
  formatFieldAccessBadge,
  formatFieldEnumLabel,
  setFieldValue,
} from '../engine/svdParser';
import { useWorkspaceText } from '../i18n';

function parseFieldInput(raw: string): number | null {
  const s = raw.trim().replace(/_/g, '');
  if (!s) return null;
  let parsed: number;
  if (/^0x[0-9a-f]+$/i.test(s)) parsed = Number.parseInt(s.slice(2), 16);
  else if (/^0b[01]+$/i.test(s)) parsed = Number.parseInt(s.slice(2), 2);
  else if (/^\d+$/.test(s)) parsed = Number.parseInt(s, 10);
  else return null;
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff ? parsed >>> 0 : null;
}

function fieldBitBounds(f: PeripheralRegisterField): { lsb: number; msb: number; width: number } {
  if (f.lsb !== undefined && f.msb !== undefined) {
    return { lsb: f.lsb, msb: f.msb, width: f.bitWidth ?? f.msb - f.lsb + 1 };
  }
  const parts = f.bits.split(':');
  const msb = Number.parseInt(parts[0]!, 10) || 0;
  const lsb = parts.length > 1 ? Number.parseInt(parts[1]!, 10) || 0 : msb;
  return { lsb, msb, width: Math.max(1, msb - lsb + 1) };
}

function formatFieldRawValue(value: number, width: number): string {
  const u = value >>> 0;
  if (width === 1) return String(u & 1);
  if (width <= 4) return u > 9 ? `0x${u.toString(16).toUpperCase()}` : String(u);
  const hexDigits = Math.ceil(width / 4);
  return `0x${u.toString(16).toUpperCase().padStart(Math.min(8, hexDigits), '0')}`;
}

function accessBadgeTone(badge: string): string {
  if (badge === 'RO' || badge === 'RC') return 'text-oz-faint border-oz-divider bg-oz-canvas';
  if (badge === 'WO') return 'text-oz-warning-text border-oz-warning-border bg-oz-warning-soft/50';
  if (badge.startsWith('W1') || badge.startsWith('W0')) {
    return 'text-oz-accent-text border-oz-accent-border bg-oz-accent-soft/60';
  }
  return 'text-oz-muted border-oz-border bg-oz-canvas';
}

export const SvdRegisterDetail: React.FC<{
  periphName: string;
  register: PeripheralRegister;
  isHalted: boolean;
  showComments: boolean;
  highlightQuery: string;
  onEditRegister: (periphName: string, regName: string, newVal: number) => void;
}> = ({
  periphName,
  register: r,
  isHalted,
  showComments,
  highlightQuery,
  onEditRegister,
}) => {
  const tr = useWorkspaceText();
  const [hoveredField, setHoveredField] = useState<string | null>(null);
  const [expandedDescs, setExpandedDescs] = useState<Record<string, boolean>>({});
  const [regDescExpanded, setRegDescExpanded] = useState(false);
  const [editingField, setEditingField] = useTargetEdit<string | null>(null);
  const [fieldDraft, setFieldDraft] = useState('');

  const regWritable = isHalted && canWriteSvdRegister(r);
  const fields = r.fields ?? [];
  const q = highlightQuery.trim().toLowerCase();

  // Map each bit position (0..31) to its owning SVD bitfield for the visual bit strip.
  const bitOwners = useMemo(() => {
    const owners: Array<PeripheralRegisterField | null> = Array.from({ length: 32 }, () => null);
    for (const f of fields) {
      const { lsb, msb } = fieldBitBounds(f);
      for (let bit = Math.max(0, lsb); bit <= Math.min(31, msb); bit++) {
        owners[bit] = f;
      }
    }
    return owners;
  }, [fields]);

  const commitFieldEdit = (f: PeripheralRegisterField) => {
    const parsed = parseFieldInput(fieldDraft);
    setEditingField(null);
    if (parsed === null) return;
    const { width } = fieldBitBounds(f);
    const maxVal = width >= 32 ? 0xffffffff : ((1 << width) - 1) >>> 0;
    const clamped = Math.min(parsed, maxVal) >>> 0;
    const nextRegVal = setFieldValue(r.value, f.bits, clamped);
    onEditRegister(periphName, r.name, nextRegVal);
  };

  const regDescLines = r.description ? r.description.split('\n') : [];
  const regDescLong = regDescLines.length > 3 || r.description.length > 220;
  const regDescPreview = regDescLong && !regDescExpanded
    ? regDescLines.slice(0, 3).join('\n').slice(0, 220) + '…'
    : r.description;

  const regAccessBadge = formatFieldAccessBadge(r.access, r.modifiedWriteValues, r.readActionType);

  return (
    <div className="mt-1.5 ml-3 pl-2.5 border-l-2 border-oz-border space-y-2">
      {/* Register metadata & full multi-line comment */}
      <div className="bg-oz-canvas/80 border border-oz-divider rounded px-2 py-1.5 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] font-mono text-oz-muted">
          <span>
            @ 0x{(r.address >>> 0).toString(16).toUpperCase().padStart(8, '0')}{' '}
            <span className="text-oz-faint">(+0x{r.offset.toString(16).toUpperCase()})</span>
          </span>
          {r.resetValue !== undefined && (
            <span className="text-oz-faint">
              Reset 0x{(r.resetValue >>> 0).toString(16).toUpperCase().padStart(8, '0')}
            </span>
          )}
          <span className={`px-1 rounded border text-[9px] ${accessBadgeTone(regAccessBadge)}`}>
            {regAccessBadge}
          </span>
          {r.alternateGroup && (
            <span
              className="px-1 rounded border border-oz-border text-[9px] text-oz-secondary"
              title={tr('共用地址偏移的联合寄存器')}
            >
              {r.alternateGroup}
            </span>
          )}
          {r.readAction && (
            <span
              className="px-1 rounded border border-oz-warning-border bg-oz-warning-soft/50 text-[9px] text-oz-warning-text"
              title={tr('读取会触发硬件副作用，默认不自动轮询')}
            >
              {tr('读敏感')}{r.readActionType ? ` (${r.readActionType})` : ''}
            </span>
          )}
        </div>
        {r.description && r.description !== r.name && (
          <div className="text-[11px] font-sans text-oz-secondary leading-relaxed whitespace-pre-line break-words">
            {regDescPreview}
            {regDescLong && (
              <button
                type="button"
                onClick={() => setRegDescExpanded((v) => !v)}
                className="ml-1.5 text-[10px] font-mono text-oz-accent-text hover:underline cursor-pointer"
              >
                {regDescExpanded ? tr('收起') : tr('展开全文')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Interactive 32-bit Visual Bit Strip (31..16 / 15..0) */}
      {(r.sizeBits ?? 32) === 32 && (
        <div className="space-y-1 select-none" data-svd-bitstrip>
          {[
            { hi: 31, lo: 16 },
            { hi: 15, lo: 0 },
          ].map(({ hi, lo }) => (
            <div key={hi} className="grid grid-cols-[repeat(16,minmax(0,1fr))] gap-[2px]">
              {Array.from({ length: 16 }, (_, idx) => {
                const bit = hi - idx;
                const bitVal = (r.value >>> bit) & 1;
                const owner = bitOwners[bit] ?? null;
                const isHovered = owner !== null && hoveredField === owner.name;
                const canToggleBit = regWritable && owner !== null && owner.access !== 'RO';
                return (
                  <button
                    key={bit}
                    type="button"
                    onMouseEnter={() => setHoveredField(owner?.name ?? null)}
                    onMouseLeave={() => setHoveredField(null)}
                    onClick={() => {
                      if (canToggleBit) {
                        onEditRegister(periphName, r.name, (r.value ^ (1 << bit)) >>> 0);
                      } else if (owner) {
                        setExpandedDescs((prev) => ({
                          ...prev,
                          [owner.name]: !prev[owner.name],
                        }));
                      }
                    }}
                    title={
                      owner
                        ? `Bit ${bit} · ${owner.name} [${owner.bits}] = ${bitVal}${canToggleBit ? ` (${tr('点击翻转')})` : ''}`
                        : `Bit ${bit} · Reserved (${bitVal})`
                    }
                    className={`flex flex-col items-center justify-center rounded-[2px] py-[1px] border text-[9px] font-mono leading-tight transition-colors ${
                      isHovered
                        ? 'border-oz-accent bg-oz-accent-soft text-oz-accent-text font-semibold'
                        : owner
                          ? bitVal
                            ? 'border-oz-accent-border/70 bg-oz-accent-soft/50 text-oz-accent-text font-semibold'
                            : 'border-oz-border bg-oz-canvas text-oz-secondary'
                          : 'border-oz-divider/60 bg-oz-panel/60 text-oz-faint/60'
                    } ${canToggleBit ? 'cursor-pointer hover:border-oz-accent' : 'cursor-default'}`}
                  >
                    <span className="text-[7px] opacity-60 leading-none">{bit}</span>
                    <span>{bitVal}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {/* Structured Bitfield List with Inline Editing & Multi-line Comments */}
      {fields.length > 0 && (
        <div className="divide-y divide-oz-divider/70 border border-oz-divider rounded bg-oz-canvas/40">
          {fields.map((f) => {
            const { width } = fieldBitBounds(f);
            const enumLabel = formatFieldEnumLabel(f.value, f.enumeratedValues);
            const fieldWritable = regWritable && f.access !== 'RO';
            const hasEnums = Boolean(f.enumeratedValues && f.enumeratedValues.length > 0);
            const canEditEnum = fieldWritable && hasEnums;
            const isEditing = editingField === f.name;
            const rawValText = formatFieldRawValue(f.value, width);
            const accessBadge = formatFieldAccessBadge(f.access, f.modifiedWriteValues, f.readAction);
            const isMatched =
              q.length > 0 &&
              (f.name.toLowerCase().includes(q) || (f.description?.toLowerCase().includes(q) ?? false));
            const isHovered = hoveredField === f.name;

            const descText = f.description ?? '';
            const descLines = descText ? descText.split('\n') : [];
            const isLongDesc = descLines.length > 3 || descText.length > 180;
            const isDescExpanded = Boolean(expandedDescs[f.name]);
            const shownDesc =
              isLongDesc && !isDescExpanded
                ? descLines.slice(0, 3).join('\n').slice(0, 180) + '…'
                : descText;

            return (
              <div
                key={`${f.name}-${f.bits}`}
                data-svd-field={`${r.name}.${f.name}`}
                onMouseEnter={() => setHoveredField(f.name)}
                onMouseLeave={() => setHoveredField(null)}
                className={`px-2 py-1 space-y-0.5 transition-colors ${
                  isHovered
                    ? 'bg-oz-accent-soft/35'
                    : isMatched
                      ? 'bg-oz-warning-soft/45'
                      : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {descText && !showComments ? (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDescs((prev) => ({ ...prev, [f.name]: !prev[f.name] }))
                        }
                        title={tr('展开/收起位域注释')}
                        className="text-oz-faint hover:text-oz-text cursor-pointer shrink-0"
                      >
                        {isDescExpanded ? (
                          <ChevronDown className="w-2.5 h-2.5" />
                        ) : (
                          <ChevronRight className="w-2.5 h-2.5" />
                        )}
                      </button>
                    ) : null}
                    <span className="text-oz-text font-medium truncate" title={f.name}>
                      {f.name}
                    </span>
                    <span className="text-oz-faint shrink-0">[{f.bits}]</span>
                    <span
                      className={`px-1 rounded border text-[9px] shrink-0 ${accessBadgeTone(accessBadge)}`}
                    >
                      {accessBadge}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {canEditEnum ? (
                      <select
                        aria-label={`${r.name}.${f.name}`}
                        value={f.value}
                        onChange={(e) => {
                          const nextFieldVal = Number.parseInt(e.target.value, 10);
                          if (Number.isNaN(nextFieldVal)) return;
                          const nextRegVal = setFieldValue(r.value, f.bits, nextFieldVal);
                          onEditRegister(periphName, r.name, nextRegVal);
                        }}
                        className="h-5 max-w-[165px] px-1 text-[10px] font-mono bg-oz-canvas text-oz-accent-text border border-oz-border rounded cursor-pointer"
                      >
                        {!enumLabel && <option value={f.value}>{rawValText} (Raw)</option>}
                        {f.enumeratedValues!.map((ev) => (
                          <option key={`${ev.value}-${ev.name}`} value={ev.value}>
                            {ev.value} · {ev.name}
                          </option>
                        ))}
                      </select>
                    ) : fieldWritable && width === 1 ? (
                      <button
                        type="button"
                        aria-label={`${r.name}.${f.name}`}
                        onClick={() => {
                          const nextRegVal = setFieldValue(r.value, f.bits, f.value ? 0 : 1);
                          onEditRegister(periphName, r.name, nextRegVal);
                        }}
                        className={`h-4 px-1.5 rounded border text-[10px] font-mono cursor-pointer transition-colors ${
                          f.value
                            ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border font-semibold'
                            : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
                        }`}
                      >
                        {f.value ? '1' : '0'}
                      </button>
                    ) : fieldWritable && isEditing ? (
                      <input
                        autoFocus
                        type="text"
                        aria-label={`${r.name}.${f.name}`}
                        value={fieldDraft}
                        onChange={(e) => setFieldDraft(e.target.value)}
                        onBlur={() => setEditingField(null)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') commitFieldEdit(f);
                          if (e.key === 'Escape') setEditingField(null);
                        }}
                        className="w-20 h-5 px-1 text-right text-[10px] font-mono bg-oz-canvas text-oz-accent-text border border-oz-accent rounded"
                      />
                    ) : fieldWritable ? (
                      <button
                        type="button"
                        aria-label={`${r.name}.${f.name}`}
                        title={tr('点击编辑位域值（支持十进制、0x 十六进制、0b 二进制）')}
                        onClick={() => {
                          setEditingField(f.name);
                          setFieldDraft(rawValText);
                        }}
                        className={`px-1 rounded hover:bg-oz-elevated cursor-pointer ${
                          f.value > 0 ? 'text-oz-accent-text font-semibold' : 'text-oz-secondary'
                        }`}
                      >
                        {rawValText}
                      </button>
                    ) : (
                      <span
                        title={enumLabel ? `${rawValText} · ${enumLabel}` : rawValText}
                        className={`truncate max-w-[165px] ${
                          f.value > 0 ? 'text-oz-accent-text font-semibold' : 'text-oz-faint'
                        }`}
                      >
                        {rawValText}
                        {enumLabel ? ` · ${enumLabel}` : ''}
                      </span>
                    )}
                  </div>
                </div>

                {/* Multi-line field description (datasheet comment) */}
                {descText && (showComments || isDescExpanded) && (
                  <div className="text-[10.5px] font-sans text-oz-muted leading-snug whitespace-pre-line break-words pl-0.5">
                    {shownDesc}
                    {isLongDesc && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDescs((prev) => ({ ...prev, [f.name]: !prev[f.name] }))
                        }
                        className="ml-1.5 text-[10px] font-mono text-oz-accent-text hover:underline cursor-pointer"
                      >
                        {isDescExpanded
                          ? tr('收起')
                          : `${tr('展开')} (${descLines.length}${tr('行')})`}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
