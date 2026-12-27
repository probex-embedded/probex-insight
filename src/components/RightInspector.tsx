// SPDX-License-Identifier: BSD-3-Clause
import { useTargetEdit } from './useTargetEdit';
import { contextMenuPosition } from '../ui/contextMenuPosition';
import { useWorkspaceText } from '../i18n';
import { parseRegisterValue } from '../engine/registers';
import React, { useMemo, useRef, useState } from 'react';
import {
  Binary,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Crosshair,
  Eye,
  Rows3,
  FileUp,
  RefreshCw,
  Search,
  RotateCcw,
  Camera,
  GitCompareArrows,
  Download,
  Upload,
  FileText,
  X,
} from 'lucide-react';
import { PeripheralDef, RadixFormat, RegisterInfo, UiDensity } from '../types/debugger';
import { canReadSvdRegister, canWriteSvdRegister, formatFieldAccessBadge } from '../engine/svdParser';
import { SvdRegisterDetail } from './SvdRegisterDetail';
import { StableLabel } from '../ui';

interface RightInspectorProps {
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  contextLabel?: string;
  registers: RegisterInfo[];
  peripherals: PeripheralDef[];
  isHalted: boolean;
  density: UiDensity;
  widthPx?: number;
  fillContainer?: boolean;
  svdDeviceName?: string | null;
  isHardwareAttached?: boolean;
  onImportSvdFile?: (file: File) => void;
  onResetSvd?: () => void;
  onRefreshPeripheralFromHardware?: (periphName: string, regName?: string) => void;
  onEditRegister: (regName: string, newVal: number) => void;
  onEditPeripheralRegister: (periphName: string, regName: string, newVal: number) => void;
  onJumpToCode?: (addr: number) => void;
  onJumpToMemory?: (addr: number) => void;
  onOpenMemoryAt?: (addr: number) => void;
  onAddWatchpointAt?: (addr: number) => void;
}

type InspectorTab = 'registers' | 'peripherals';
type RegGroupTab = 'all' | 'core' | 'fp' | 'special';
type FpDisplayFormat = 'float' | 'hex';

const _f32Buf = new ArrayBuffer(4);
const _f32View = new Float32Array(_f32Buf);
const _u32View = new Uint32Array(_f32Buf);

function u32ToFloat32(bits: number): number {
  _u32View[0] = bits >>> 0;
  return _f32View[0]!;
}

function float32ToU32(val: number): number {
  _f32View[0] = val;
  return _u32View[0]! >>> 0;
}

function formatFloat32(val: number, compact: boolean): string {
  if (Number.isNaN(val)) return 'NaN';
  if (!Number.isFinite(val)) return val > 0 ? '+Inf' : '-Inf';
  if (val === 0) return Object.is(val, -0) ? '-0.0' : '0.0';
  const abs = Math.abs(val);
  if (abs >= 1e5 || abs < 1e-3) return val.toExponential(compact ? 2 : 3);
  if (abs >= 100) return val.toFixed(compact ? 2 : 3);
  return val.toFixed(compact ? 3 : 4);
}

function formatRegValue(
  reg: RegisterInfo,
  radix: RadixFormat,
  fpFormat: FpDisplayFormat,
  stripHexPrefix = false
): string {
  if (reg.group === 'fp') {
    if (fpFormat === 'float') {
      const f = reg.floatValue !== undefined ? reg.floatValue : u32ToFloat32(reg.value);
      return formatFloat32(f, stripHexPrefix);
    }
    const hex = (reg.value >>> 0).toString(16).padStart(8, '0');
    return stripHexPrefix ? hex : '0x' + hex;
  }
  if (radix === 'dec') return (reg.value >>> 0).toString(10);
  if (radix === 'bin') return (reg.value >>> 0).toString(2).padStart(32, '0');
  const hex = (reg.value >>> 0).toString(16).padStart(8, '0');
  return stripHexPrefix ? hex : '0x' + hex;
}

const GROUP_LABELS: Record<'special' | 'core' | 'fp', string> = {
  special: 'CSR / Status',
  core: 'Core Registers',
  fp: 'FPU / Floating-Point',
};

export const RightInspector: React.FC<RightInspectorProps> = ({
  registers, contextLabel,
  tab, onTabChange: setTab,
  peripherals,
  isHalted,
  density,
  widthPx,
  fillContainer = false,
  svdDeviceName,
  isHardwareAttached = false,
  onImportSvdFile,
  onResetSvd,
  onRefreshPeripheralFromHardware,
  onEditRegister,
  onEditPeripheralRegister,
  onJumpToCode,
  onOpenMemoryAt, onJumpToMemory,
  onAddWatchpointAt,
}) => {
  const tr = useWorkspaceText();
  const isCompact = density === 'compact';
  const [regGroup, setRegGroup] = useState<RegGroupTab>('all');
  const [radix, setRadix] = useState<RadixFormat>('hex');
  const [fpFormat, setFpFormat] = useState<FpDisplayFormat>('float');
  const [twoColOverride, setTwoColOverride] = useState<boolean | null>(null);
  const [expandedRegs, setExpandedRegs] = useState<Record<string, boolean>>({
    xPSR: true,
    misa: false,
    mstatus: false,
  });
  const [expandedPeriphs, setExpandedPeriphs] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    peripherals.forEach((p, idx) => {
      init[p.name] = idx < 2;
    });
    return init;
  });
  const [expandedPeriphRegs, setExpandedPeriphRegs] = useState<Record<string, boolean>>({});
  const [periphQuery, setPeriphQuery] = useState('');
  const [editingKey, setEditingKey] = useTargetEdit<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [baselineSnapshot, setBaselineSnapshot] = useState<Record<string, number> | null>(null);
  const [baselineLabel, setBaselineLabel] = useState<string>('');
  const [onlyShowDiffs, setOnlyShowDiffs] = useState(false);
  const [showSvdComments, setShowSvdComments] = useState(true);
  const [periphRegLimits, setPeriphRegLimits] = useState<Record<string, number>>({});
  const [regCtxMenu, setRegCtxMenu] = useState<{
    name: string;
    value: number;
    x: number;
    y: number;
  } | null>(null);
  React.useEffect(() => {
    setBaselineSnapshot(null);
    setOnlyShowDiffs(false);
    setPeriphQuery('');
    setExpandedPeriphRegs({});
    setPeriphRegLimits({});
    setEditingKey(null);
  }, [svdDeviceName]);

  const svdInputRef = useRef<HTMLInputElement | null>(null);
  const snapshotInputRef = useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (!regCtxMenu) return;
    const close = () => setRegCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRegCtxMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [regCtxMenu]);

  const capturePeripheralSnapshot = () => {
    const snap: Record<string, number> = {};
    for (const p of peripherals) {
      for (const r of p.registers) {
        snap[`${p.name}.${r.name}`] = r.value >>> 0;
      }
    }
    const now = new Date();
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    setBaselineSnapshot(snap);
    setBaselineLabel(`${tr('快照')} ${ts}`);
  };

  const exportPeripheralSnapshot = () => {
    const snap = baselineSnapshot ?? (() => {
      const curr: Record<string, number> = {};
      for (const p of peripherals) {
        for (const r of p.registers) {
          curr[`${p.name}.${r.name}`] = r.value >>> 0;
        }
      }
      return curr;
    })();
    const payload = {
      schema: 'probex-peripheral-snapshot-v1',
      capturedAt: new Date().toISOString(),
      device: svdDeviceName || 'Builtin-MCU',
      registers: snap,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `probex-periph-snapshot-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const importPeripheralSnapshot = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { registers?: Record<string, number> } | Record<string, number>;
      const rawMap =
        parsed && typeof parsed === 'object' && 'registers' in parsed && parsed.registers
          ? parsed.registers
          : (parsed as Record<string, number>);
      const clean: Record<string, number> = {};
      for (const [k, v] of Object.entries(rawMap)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          clean[k] = v >>> 0;
        }
      }
      if (Object.keys(clean).length > 0) {
        setBaselineSnapshot(clean);
        setBaselineLabel(file.name.slice(0, 24));
        setOnlyShowDiffs(true);
      }
    } catch {
      // Ignore malformed JSON files silently
    }
  };

  const periphDiffCount = useMemo(() => {
    if (!baselineSnapshot) return 0;
    let count = 0;
    for (const p of peripherals) {
      for (const r of p.registers) {
        const key = `${p.name}.${r.name}`;
        if (key in baselineSnapshot && (baselineSnapshot[key]! >>> 0) !== (r.value >>> 0)) {
          count++;
        }
      }
    }
    return count;
  }, [peripherals, baselineSnapshot]);

  const filteredPeripherals = useMemo(() => {
    const q = periphQuery.trim().toLowerCase();
    return peripherals.filter((p) => {
      if (baselineSnapshot && onlyShowDiffs) {
        const hasDiff = p.registers.some((r) => {
          const key = `${p.name}.${r.name}`;
          return key in baselineSnapshot && (baselineSnapshot[key]! >>> 0) !== (r.value >>> 0);
        });
        if (!hasDiff) return false;
      }
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.groupName?.toLowerCase().includes(q) ?? false) ||
        p.description.toLowerCase().includes(q) ||
        p.registers.some(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            r.description.toLowerCase().includes(q) ||
            (r.fields?.some(
              (f) =>
                f.name.toLowerCase().includes(q) ||
                (f.description?.toLowerCase().includes(q) ?? false),
            ) ?? false),
        )
      );
    });
  }, [peripherals, periphQuery, baselineSnapshot, onlyShowDiffs]);

  // Auto-switch to 1 column in Binary mode since 32-bit binary strings need full width
  const useTwoCol = radix !== 'bin' && (twoColOverride ?? isCompact);

  const [changedOnly, setChangedOnly] = useState(false);
  React.useEffect(() => {
    if (!isHalted) setEditingKey(null);
  }, [isHalted]);
  const visibleRegs = useMemo(
    () => registers.filter((r) => (!changedOnly || r.changed) && (regGroup === 'all' || r.group === regGroup)),
    [registers, regGroup, changedOnly]
  );

  // Bitfield-equipped registers (xPSR, mstatus, misa) for the compact inline flag decoder strip
  const bitfieldRegs = useMemo(
    () => visibleRegs.filter((r) => r.bitFields && r.bitFields.length > 0),
    [visibleRegs]
  );

  const groupedSections = useMemo(() => {
    if (regGroup !== 'all') {
      return [{ group: regGroup, label: GROUP_LABELS[regGroup], items: visibleRegs }];
    }
    const order: Array<'special' | 'core' | 'fp'> = ['special', 'core', 'fp'];
    return order
      .map((g) => ({
        group: g,
        label: GROUP_LABELS[g],
        items: visibleRegs.filter((r) => r.group === g),
      }))
      .filter((sec) => sec.items.length > 0);
  }, [visibleRegs, regGroup]);

  const commitRegEdit = (reg: RegisterInfo) => {
    const raw = editDraft.trim();
    if (isHardwareAttached) {
      const value = parseRegisterValue(raw, radix);
      if (reg.readOnly || !isHalted || value === undefined) return;
      setEditingKey(null);
      if (value !== reg.value) onEditRegister(reg.name, value);
      return;
    }
    if (reg.group === 'fp') {
      if (/^0x/i.test(raw) || fpFormat === 'hex') {
        const parsed = parseInt(raw.replace(/^0x/i, ''), 16);
        if (!Number.isNaN(parsed)) onEditRegister(reg.name, parsed >>> 0);
      } else {
        const parsedFloat = parseFloat(raw);
        if (Number.isFinite(parsedFloat)) {
          onEditRegister(reg.name, float32ToU32(parsedFloat));
        }
      }
      setEditingKey(null);
      return;
    }

    let parsed: number;
    if (/^0x/i.test(raw)) {
      parsed = parseInt(raw.replace(/^0x/i, ''), 16);
    } else if (radix === 'bin') {
      parsed = parseInt(raw.replace(/[^01]/g, ''), 2);
    } else if (radix === 'dec') {
      parsed = parseInt(raw, 10);
    } else {
      parsed = parseInt(raw, 16);
    }
    if (!Number.isNaN(parsed)) {
      onEditRegister(reg.name, parsed >>> 0);
    }
    setEditingKey(null);
  };

  const commitPeriphEdit = (periphName: string, regName: string) => {
    const cleaned = editDraft.trim().replace(/^0x/i, '');
    const parsed = parseInt(cleaned, 16);
    if (/^[0-9a-f]{1,8}$/i.test(cleaned)) {
      onEditPeripheralRegister(periphName, regName, parsed >>> 0);
    }
    setEditingKey(null);
  };

  const editHint = isHardwareAttached && editingKey?.startsWith('reg:')
    ? parseRegisterValue(editDraft, radix) === undefined
      ? tr("请输入有效的 32 位无符号值")
      : tr("Enter 写入并回读 · Esc 或移开焦点取消")
    : undefined;
  const registerStatus = contextLabel ?? editHint ??
    (!isHardwareAttached ? tr('尚未连接目标') : isHalted ? tr('目标已暂停') : tr('只读'));

  return (
    <aside
      style={!fillContainer && widthPx ? { width: `${widthPx}px` } : undefined}
      className={`${
        fillContainer
          ? 'w-full h-full flex-1'
          : `${
              widthPx ? '' : useTwoCol ? 'w-[344px]' : isCompact ? 'w-[292px]' : 'w-[310px]'
            } border-l border-oz-border shrink-0`
      } @container/inspector bg-oz-panel flex flex-col min-h-0 overflow-y-auto`}
    >
      {/* Hidden CMSIS-SVD & Peripheral Snapshot file pickers */}
      <input
        ref={svdInputRef}
        type="file"
        accept=".svd,.SVD,.xml,.XML"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f && onImportSvdFile) onImportSvdFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={snapshotInputRef}
        type="file"
        accept=".json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void importPeripheralSnapshot(f);
          e.target.value = '';
        }}
      />
      {/* Main Inspector Tabs + Radix & Column Controls */}
      <div
        className={`${
          isCompact ? 'min-h-8 px-1.5 py-1' : 'min-h-9 px-2 py-1.5'
        } border-b border-oz-border flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 shrink-0`}
      >
        <div className="flex h-[25px] items-center gap-0.5">
          <button
            type="button"
            onClick={() => setTab('registers')}
            className={`px-2 py-0.5 ${
              isCompact ? 'text-[11px]' : 'text-xs'
            } font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
              tab === 'registers'
                ? 'bg-oz-elevated text-oz-accent-text'
                : 'text-oz-muted hover:text-oz-text'
            }`}
          >
            Registers <span className="inline-block min-w-[4ch] tabular-nums">({registers.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('peripherals')}
            className={`px-2 py-0.5 ${
              isCompact ? 'text-[11px]' : 'text-xs'
            } font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
              tab === 'peripherals'
                ? 'bg-oz-elevated text-oz-accent-text'
                : 'text-oz-muted hover:text-oz-text'
            }`}
          >
            Peripherals <span className="inline-block min-w-[5ch] tabular-nums">({peripherals.length})</span>
          </button>
        </div>

        {tab === 'registers' && (
          <>
            <div data-testid="register-context" title={registerStatus}
              className={`order-last basis-full @min-[940px]/inspector:order-none @min-[940px]/inspector:flex-1 px-2 py-1 text-[11px] truncate ${contextLabel
                ? 'text-oz-warning-text bg-oz-warning-soft' : editHint ? 'text-oz-accent-text' : 'text-oz-muted'}`}>
              {registerStatus}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                disabled={radix === 'bin'}
                onClick={() => setTwoColOverride((prev) => !(prev ?? isCompact))}
                title={useTwoCol ? tr("切换为单列寄存器视图") : tr("切换为双列高密度一屏寄存器网格")}
                className={`p-1 rounded border border-oz-border transition-colors cursor-pointer disabled:opacity-40 ${
                  useTwoCol
                    ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                    : 'bg-oz-canvas text-oz-muted hover:text-oz-text'
                }`}
              >
                {useTwoCol ? <Columns2 className="w-3 h-3" /> : <Rows3 className="w-3 h-3" />}
              </button>
              <div className="flex w-[5.5rem] items-center justify-evenly gap-0.5 bg-oz-canvas p-0.5 rounded border border-oz-border">
                {regGroup === 'fp' ? (
                  (['float', 'hex'] as FpDisplayFormat[]).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() => setFpFormat(fmt)}
                      title={fmt === 'float' ? tr("IEEE-754 单精度浮点显示") : tr("IEEE-754 原始十六进制显示")}
                      className={`px-1.5 py-0.5 text-[10px] font-mono uppercase rounded cursor-pointer ${
                        fpFormat === fmt
                          ? 'bg-oz-elevated text-oz-accent-text'
                          : 'text-oz-faint hover:text-oz-secondary'
                      }`}
                    >
                      {fmt === 'float' ? 'F32' : 'HEX'}
                    </button>
                  ))
                ) : (
                  (['hex', 'dec', 'bin'] as RadixFormat[]).map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() => setRadix(fmt)}
                      className={`px-1 py-0.5 text-[10px] font-mono uppercase rounded cursor-pointer ${
                        radix === fmt
                          ? 'bg-oz-elevated text-oz-text'
                          : 'text-oz-faint hover:text-oz-secondary'
                      }`}
                    >
                      {fmt}
                    </button>
                  ))
                )}
              </div>
            </div>
            {/* Sub-group Filter Bar */}
            <div className="flex h-[25px] items-center justify-between gap-1 basis-full @min-[940px]/inspector:basis-auto @min-[940px]/inspector:gap-3 overflow-x-auto">
              <div className="flex items-center gap-0.5">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'core', label: 'Core' },
                    { id: 'fp', label: 'FPU / FP' },
                    { id: 'special', label: 'CSR' },
                  ] as Array<{ id: RegGroupTab; label: string }>
                ).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setRegGroup(g.id)}
                    className={`px-1.5 py-0.5 text-[10px] font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                      regGroup === g.id
                        ? 'bg-oz-elevated text-oz-text'
                        : 'text-oz-muted hover:text-oz-text'
                    }`}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5 min-w-0 @min-[940px]/inspector:w-32 @min-[940px]/inspector:justify-end">
                {regGroup === 'fp' ? (
                  <span className="text-[10px] font-mono text-oz-faint truncate">
                    {fpFormat === 'float' ? 'IEEE-754 F32' : 'IEEE-754 Hex'}
                  </span>
                ) : (
                  useTwoCol && radix === 'hex' && (
                    <span className="text-[10px] font-mono text-oz-faint truncate">32b Hex</span>
                  )
                )}
                <button
                  type="button"
                  aria-pressed={changedOnly}
                  onClick={() => setChangedOnly((v) => !v)}
                  title={tr("仅显示与上次停机相比发生变化的寄存器")}
                  className={`shrink-0 min-w-10 px-1.5 py-0.5 text-[10px] font-mono rounded border transition-colors cursor-pointer whitespace-nowrap ${
                    changedOnly
                      ? 'bg-oz-warning-soft text-oz-warning-text border-oz-warning-border font-medium'
                      : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
                  }`}
                >
                  Δ {registers.filter((r) => r.changed).length}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Registers Tab */}
      {tab === 'registers' && (
        <div className="flex flex-col @min-[940px]/inspector:flex-row-reverse flex-1 min-h-0">
          {changedOnly && !visibleRegs.length && (
            <div className="p-2 text-oz-muted text-[11px] @min-[940px]/inspector:w-full">
              {tr("当前分组没有发生变化的寄存器")}
            </div>
          )}
          {/* Wide bottom panels show decoded flags alongside the first register rows. */}
          {useTwoCol && bitfieldRegs.length > 0 && (
            <div className="px-2 py-1 bg-oz-surface-alt border-b border-oz-border space-y-0.5 shrink-0 @min-[940px]/inspector:w-[32%] @min-[940px]/inspector:border-l @min-[940px]/inspector:overflow-y-auto">
              {bitfieldRegs.map((reg) => (
                <div
                  key={`bf-${reg.name}`}
                  className="flex items-start gap-1.5 text-[10px] font-mono leading-[16px]"
                >
                  <span className="text-oz-accent-text font-semibold shrink-0 min-w-12">
                    {reg.name}
                  </span>
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 flex-wrap">
                    {reg.bitFields!.map((bf) => (
                      <span
                        key={bf.name}
                        title={`${reg.name}.${bf.name} [${bf.bitRange}] = ${bf.value} — ${bf.description}`}
                        className="whitespace-nowrap tabular-nums"
                      >
                        <span className="text-oz-faint">{bf.name}:</span>
                        <span
                          className={
                            bf.value > 0
                              ? 'text-oz-text font-semibold'
                              : 'text-oz-faint/70'
                          }
                        >
                          {bf.value}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Wide bottom tabs can show more registers per row. An explicit
              two-column selection still wins over the automatic density. */}
          <div className="@container flex-1 min-h-24 @min-[940px]/inspector:min-h-12 min-w-0 overflow-y-auto [contain:layout_paint] transform-gpu">
            {useTwoCol ? (
              <div>
                {groupedSections.map((sec) => (
                  <div key={sec.group}>
                    {(regGroup === 'all' || sec.group === 'fp') && (
                      <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-oz-faint bg-oz-surface-alt border-y border-oz-border first:border-t-0 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span>{sec.label}</span>
                          <span className="font-mono font-normal">{sec.items.length}</span>
                        </div>
                        {sec.group === 'fp' && (
                          <div className="flex items-center gap-0.5 normal-case tracking-normal">
                            {(['float', 'hex'] as FpDisplayFormat[]).map((fmt) => (
                              <button
                                key={fmt}
                                type="button"
                                onClick={() => setFpFormat(fmt)}
                                className={`px-1.5 py-0 text-[10px] leading-[15px] font-mono uppercase rounded cursor-pointer transition-colors ${
                                  fpFormat === fmt
                                    ? 'bg-oz-elevated text-oz-accent-text font-semibold'
                                    : 'text-oz-faint hover:text-oz-secondary'
                                }`}
                              >
                                {fmt === 'float' ? 'Float' : 'Hex'}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <div className={twoColOverride === null
                      ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,166px),1fr))]'
                      : 'grid grid-cols-2 @max-[332px]:grid-cols-1'}>
                      {sec.items.map((reg) => (
                        <RegisterCell
                          key={reg.name} reg={reg} radix={radix} fpFormat={fpFormat}
                          isHalted={isHalted} isHardwareAttached={isHardwareAttached}
                          editor={editingKey === `reg:${reg.name}` ? { draft: editDraft, commit: commitRegEdit } : null}
                          setEditingKey={setEditingKey} setEditDraft={setEditDraft} setRegCtxMenu={setRegCtxMenu}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div>
                {groupedSections.map((sec) => (
                  <div key={`single-${sec.group}`}>
                    {(regGroup === 'all' || sec.group === 'fp') && (
                      <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-oz-faint bg-oz-surface-alt border-y border-oz-border first:border-t-0 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span>{sec.label}</span>
                          <span className="font-mono font-normal">{sec.items.length}</span>
                        </div>
                        {sec.group === 'fp' && (
                          <div className="flex items-center gap-0.5 normal-case tracking-normal">
                            {(['float', 'hex'] as FpDisplayFormat[]).map((fmt) => (
                              <button
                                key={fmt}
                                type="button"
                                onClick={() => setFpFormat(fmt)}
                                className={`px-1.5 py-0 text-[10px] leading-[15px] font-mono uppercase rounded cursor-pointer transition-colors ${
                                  fpFormat === fmt
                                    ? 'bg-oz-elevated text-oz-accent-text font-semibold'
                                    : 'text-oz-faint hover:text-oz-secondary'
                                }`}
                              >
                                {fmt === 'float' ? 'Float' : 'Hex'}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <div className="divide-y divide-oz-divider">
                      {sec.items.map((reg) => (
                        <RegisterRow
                          isExpanded={!!expandedRegs[reg.name]} setExpandedRegs={setExpandedRegs} isCompact={isCompact}
                          key={reg.name} reg={reg} radix={radix} fpFormat={fpFormat}
                          isHalted={isHalted} isHardwareAttached={isHardwareAttached}
                          editor={editingKey === `reg:${reg.name}` ? { draft: editDraft, commit: commitRegEdit } : null}
                          setEditingKey={setEditingKey} setEditDraft={setEditDraft} setRegCtxMenu={setRegCtxMenu}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Peripherals (CMSIS-SVD) Tab */}
      {tab === 'peripherals' && (
        <div className="flex-1 flex flex-col min-h-0">
          {/* SVD Import & Filter Strip */}
          <div className="@container/snapshot p-1.5 border-b border-oz-border bg-oz-surface flex flex-col gap-1.5 shrink-0 @min-[940px]/inspector:flex-row @min-[940px]/inspector:items-center">
            <div className="flex items-center gap-1.5 @min-[940px]/inspector:flex-1 min-w-0">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3 h-3 text-oz-faint absolute left-2 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={periphQuery}
                  onChange={(e) => setPeriphQuery(e.target.value)}
                  placeholder={tr("检索外设、寄存器或位域...")}
                  className="w-full h-6 pl-6 pr-2 text-[11px] font-mono bg-oz-canvas text-oz-text placeholder:text-oz-faint border border-oz-border rounded"
                />
              </div>
              {onImportSvdFile && (
                <button
                  type="button"
                  onClick={() => svdInputRef.current?.click()}
                  title={tr("加载本地 CMSIS-SVD (.svd) 芯片外设描述文件")}
                  className="h-6 px-2 inline-flex items-center gap-1 text-[10px] font-medium text-oz-accent-text bg-oz-accent-soft border border-oz-accent-border rounded cursor-pointer whitespace-nowrap shrink-0"
                >
                  <FileUp className="w-3 h-3" />
                  {tr("导入 .svd")}
                </button>
              )}
              {svdDeviceName && onResetSvd && (
                <button
                  type="button"
                  onClick={onResetSvd}
                  title={tr("恢复默认内置外设定义")}
                  className="h-6 px-1.5 text-oz-muted hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer shrink-0"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              )}
            </div>
            {svdDeviceName && (
              <div className="flex items-center justify-between text-[10px] font-mono text-oz-muted gap-2 px-0.5 @min-[940px]/inspector:max-w-[22%]">
                <span className="truncate text-oz-success-text" title={svdDeviceName}>SVD: {svdDeviceName}</span>
                <span className="tabular-nums shrink-0">{peripherals.length} {tr("外设")}</span>
              </div>
            )}

            {/* Peripheral Snapshot Diff Toolbar */}
            <div className="flex items-center justify-between gap-1 pt-0.5 border-t border-oz-divider overflow-x-auto @min-[940px]/inspector:border-t-0 @min-[940px]/inspector:pt-0">
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={capturePeripheralSnapshot}
                  aria-label={baselineSnapshot ? tr("重拍基线") : tr("快照对比")}
                  title={tr("捕获当前外设寄存器快照作为对比基线")}
                  className="h-5 px-1.5 inline-flex items-center gap-1 text-[10px] font-mono text-oz-secondary hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer whitespace-nowrap"
                >
                  <Camera className="w-2.5 h-2.5 text-oz-accent-text" />
                  <span className="hidden @min-[300px]/snapshot:inline">
                    <StableLabel labels={[tr("快照对比"), tr("重拍基线")]} index={baselineSnapshot ? 1 : 0} />
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => snapshotInputRef.current?.click()}
                  aria-label={tr("导入基线")}
                  title={tr("导入正常板卡导出的外设快照 (.json) 与当前寄存器对比")}
                  className="h-5 px-1.5 inline-flex items-center gap-1 text-[10px] font-mono text-oz-muted hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer whitespace-nowrap"
                >
                  <Upload className="w-2.5 h-2.5" />
                  <span className="hidden @min-[420px]/snapshot:inline">{tr("导入基线")}</span>
                </button>
                <button
                  type="button"
                  onClick={exportPeripheralSnapshot}
                  title={tr("导出外设寄存器快照 (.json)")}
                  className="h-5 px-1 text-oz-muted hover:text-oz-text bg-oz-canvas border border-oz-border rounded cursor-pointer"
                >
                  <Download className="w-2.5 h-2.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowSvdComments((v) => !v)}
                  aria-label={tr("注释")}
                  aria-pressed={showSvdComments}
                  title={tr("显示或隐藏位域多行注释")}
                  className={`h-5 px-1.5 inline-flex items-center gap-1 text-[10px] font-mono rounded border cursor-pointer whitespace-nowrap ${
                    showSvdComments
                      ? 'bg-oz-accent-soft text-oz-accent-text border-oz-accent-border'
                      : 'bg-oz-canvas text-oz-muted border-oz-border hover:text-oz-text'
                  }`}
                >
                  <FileText className="w-2.5 h-2.5" />
                  <span className="hidden @min-[420px]/snapshot:inline">{tr("注释")}</span>
                </button>
              </div>

              {baselineSnapshot && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setOnlyShowDiffs((prev) => !prev)}
                    aria-pressed={onlyShowDiffs}
                    aria-label={`${tr("差异")} ${periphDiffCount}`}
                    title={`${tr('基线')}: ${baselineLabel} · ${tr('点击仅显示有差异的外设寄存器')}`}
                    className={`h-5 px-1.5 inline-flex items-center gap-1 text-[10px] font-mono rounded border cursor-pointer whitespace-nowrap tabular-nums ${
                      onlyShowDiffs
                        ? 'bg-oz-warning-soft text-oz-warning-text border-oz-warning-border font-semibold'
                        : 'bg-oz-canvas text-oz-secondary border-oz-border hover:text-oz-text'
                    }`}
                  >
                    <GitCompareArrows className="w-2.5 h-2.5" />
                    <span className="hidden @min-[500px]/snapshot:inline">{tr("差异")}</span> {periphDiffCount}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBaselineSnapshot(null);
                      setOnlyShowDiffs(false);
                    }}
                    title={tr("清除对比基线")}
                    className="h-5 px-1 text-oz-faint hover:text-oz-danger-text cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="flex-1 min-h-24 @min-[940px]/inspector:min-h-8 overflow-y-auto divide-y divide-oz-border">
            {filteredPeripherals.map((periph) => {
              const isOpen =
                periphQuery.trim().length > 0
                  ? true
                  : expandedPeriphs[periph.name] ?? peripherals.length <= 4;
              return (
                <div key={periph.name}>
                  <div
                    className={`w-full ${
                      isCompact ? 'px-2 py-1' : 'px-3 py-2'
                    } bg-oz-surface hover:bg-oz-elevated flex items-center justify-between gap-2`}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedPeriphs((prev) => ({ ...prev, [periph.name]: !isOpen }))
                      }
                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      {isOpen ? (
                        <ChevronDown className="w-3.5 h-3.5 text-oz-muted shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-oz-muted shrink-0" />
                      )}
                      <span
                        className={`${
                          isCompact ? 'text-[11px]' : 'text-xs'
                        } font-mono font-semibold text-oz-text truncate`}
                      >
                        {periph.name}
                      </span>
                      {periph.groupName && periph.groupName.toUpperCase() !== periph.name.toUpperCase() && (
                        <span className="text-[9px] font-mono px-1 rounded bg-oz-canvas border border-oz-divider text-oz-faint shrink-0">
                          {periph.groupName}
                        </span>
                      )}
                      <span className="text-[10px] font-mono text-oz-faint shrink-0 tabular-nums">
                        ({periph.registers.length})
                      </span>
                    </button>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isHardwareAttached && onRefreshPeripheralFromHardware && (
                        <button
                          type="button"
                          disabled={!periph.registers.some(canReadSvdRegister)}
                          title={`${tr('通过 ProbeX MEM_READ 刷新')} ${periph.name}`}
                          onClick={() => onRefreshPeripheralFromHardware(periph.name)}
                          className="p-0.5 text-oz-muted hover:text-oz-accent-text rounded cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                      )}
                      <span className="text-[10px] font-mono text-oz-faint tabular-nums">
                        0x{(periph.baseAddress >>> 0).toString(16).padStart(8, '0')}
                      </span>
                    </div>
                  </div>

                  {isOpen && (() => {
                    const q = periphQuery.trim().toLowerCase();
                    const periphDirectMatch =
                      !q ||
                      periph.name.toLowerCase().includes(q) ||
                      (periph.groupName?.toLowerCase().includes(q) ?? false) ||
                      periph.description.toLowerCase().includes(q);
                    const matchingRegs = periph.registers.filter((r) => {
                      if (
                        q &&
                        !periphDirectMatch &&
                        !r.name.toLowerCase().includes(q) &&
                        !r.description.toLowerCase().includes(q) &&
                        !(r.fields?.some(
                          (f) =>
                            f.name.toLowerCase().includes(q) ||
                            (f.description?.toLowerCase().includes(q) ?? false),
                        ) ?? false)
                      ) {
                        return false;
                      }
                      if (!baselineSnapshot || !onlyShowDiffs) return true;
                      const k = `${periph.name}.${r.name}`;
                      return k in baselineSnapshot && (baselineSnapshot[k]! >>> 0) !== (r.value >>> 0);
                    });
                    const regLimit = periphRegLimits[periph.name] ?? 120;
                    const visibleRegsList = matchingRegs.slice(0, regLimit);
                    const hiddenCount = Math.max(0, matchingRegs.length - visibleRegsList.length);
                    const showPeriphMeta =
                      (periph.description && periph.description.toLowerCase() !== periph.name.toLowerCase()) ||
                      Boolean(periph.interrupts?.length);

                    return (
                      <div className="divide-y divide-oz-divider">
                        {showPeriphMeta && (
                          <div className="px-3 py-1.5 bg-oz-canvas/60 space-y-1">
                            {periph.description &&
                              periph.description.toLowerCase() !== periph.name.toLowerCase() && (
                                <div className="text-[11px] font-sans text-oz-muted leading-snug whitespace-pre-line break-words">
                                  {periph.description}
                                </div>
                              )}
                            {periph.interrupts && periph.interrupts.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1">
                                {periph.interrupts.map((irq) => (
                                  <span
                                    key={`${irq.name}-${irq.value}`}
                                    title={irq.description || `${irq.name} (IRQ ${irq.value})`}
                                    className="px-1.5 py-0.5 text-[9px] font-mono rounded bg-oz-surface border border-oz-divider text-oz-secondary"
                                  >
                                    IRQ {irq.value} · {irq.name}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                        {visibleRegsList.map((r) => {
                          const changed = r.value !== r.prevValue;
                          const snapKey = `${periph.name}.${r.name}`;
                          const baseVal = baselineSnapshot && snapKey in baselineSnapshot ? baselineSnapshot[snapKey] : undefined;
                          const isDiffFromBase = baseVal !== undefined && (baseVal >>> 0) !== (r.value >>> 0);
                          const editId = `periph:${periph.name}:${r.name}`;
                          const isEditing = editingKey === editId;
                          const hasFields = Boolean(r.fields && r.fields.length > 0);
                          const fieldMatchedByQuery =
                            q.length > 0 &&
                            !periphDirectMatch &&
                            !r.name.toLowerCase().includes(q) &&
                            Boolean(
                              r.fields?.some(
                                (f) =>
                                  f.name.toLowerCase().includes(q) ||
                                  (f.description?.toLowerCase().includes(q) ?? false),
                              ),
                            );
                          const fieldsOpen =
                            expandedPeriphRegs[editId] ?? fieldMatchedByQuery;
                          const regAccessBadge = formatFieldAccessBadge(
                            r.access,
                            r.modifiedWriteValues,
                            r.readActionType,
                          );
                          const firstDescLine =
                            r.description && r.description !== r.name
                              ? r.description.split('\n')[0] ?? ''
                              : '';

                          return (
                            <div
                              key={`${r.name}-${r.offset}`}
                              data-svd-register={snapKey}
                              title={
                                isDiffFromBase && baseVal !== undefined
                                  ? `${r.description}\n${tr('基线值')}: 0x${(baseVal >>> 0).toString(16).padStart(8, '0')}`
                                  : r.description
                              }
                              className={`${
                                isCompact ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'
                              } font-mono tabular-nums ${
                                isDiffFromBase
                                  ? 'bg-oz-accent-soft/60'
                                  : changed
                                  ? 'bg-oz-warning-soft'
                                  : ''
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedPeriphRegs((prev) => ({
                                      ...prev,
                                      [editId]: !fieldsOpen,
                                    }))
                                  }
                                  className="flex items-center gap-1 min-w-0 flex-1 text-left cursor-pointer"
                                >
                                  <span className="text-oz-faint hover:text-oz-text shrink-0">
                                    {fieldsOpen ? (
                                      <ChevronDown className="w-3 h-3" />
                                    ) : (
                                      <ChevronRight className="w-3 h-3" />
                                    )}
                                  </span>
                                  <span className="text-oz-text font-medium truncate">
                                    {r.name}
                                  </span>
                                  <span className="text-[9px] text-oz-faint shrink-0">
                                    +0x{r.offset.toString(16).toUpperCase()}
                                  </span>
                                  <span className="text-[9px] text-oz-faint shrink-0">
                                    {regAccessBadge}
                                  </span>
                                  {hasFields && (
                                    <span className="text-[9px] text-oz-faint shrink-0">
                                      · {r.fields!.length}f
                                    </span>
                                  )}
                                </button>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  {isHardwareAttached && onRefreshPeripheralFromHardware && canReadSvdRegister(r) && (
                                    <button type="button" title={`${tr('读取')} ${snapKey} @ 0x${r.address.toString(16)}`}
                                      aria-label={`${tr('读取')} ${snapKey}`}
                                      onClick={() => onRefreshPeripheralFromHardware(periph.name, r.name)}
                                      className="p-0.5 text-oz-muted hover:text-oz-accent-text cursor-pointer">
                                      <RefreshCw className="w-3 h-3" />
                                    </button>
                                  )}
                                  {isDiffFromBase && baseVal !== undefined && (
                                    <span
                                      title={`${tr('对比基线')} (${baselineLabel})`}
                                      className="text-[9px] text-oz-warning-text line-through opacity-85"
                                    >
                                      {(baseVal >>> 0).toString(16).padStart(8, '0')}
                                    </span>
                                  )}
                                  {isEditing ? (
                                    <input
                                      autoFocus
                                      type="text"
                                      value={editDraft}
                                      onChange={(e) => setEditDraft(e.target.value)}
                                      onBlur={() => setEditingKey(null)}
                                      title={tr("Enter 写入，Esc 取消")}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') commitPeriphEdit(periph.name, r.name);
                                        if (e.key === 'Escape') setEditingKey(null);
                                      }}
                                      className="w-24 px-1 py-0.5 text-right text-[11px] font-mono bg-oz-canvas text-oz-accent-text border border-oz-accent rounded"
                                    />
                                  ) : (
                                    <button
                                      type="button"
                                      aria-label={`${tr('编辑')} ${snapKey}`}
                                      disabled={!isHalted || !canWriteSvdRegister(r)}
                                      onClick={() => {
                                        if (!isHalted || !canWriteSvdRegister(r)) return;
                                        setEditingKey(editId);
                                        setEditDraft(
                                          '0x' + (r.value >>> 0).toString(16).padStart(8, '0')
                                        );
                                      }}
                                      className={`shrink-0 ${
                                        isDiffFromBase
                                          ? 'text-oz-accent-text font-semibold'
                                          : changed
                                          ? 'text-oz-warning-text font-semibold'
                                          : 'text-oz-secondary'
                                      } ${
                                        isHalted && canWriteSvdRegister(r)
                                          ? 'hover:text-oz-accent-text cursor-pointer'
                                          : 'cursor-default'
                                      }`}
                                    >
                                      0x{(r.value >>> 0).toString(16).padStart(8, '0')}
                                    </button>
                                  )}
                                </div>
                              </div>

                              {fieldsOpen && (
                                <SvdRegisterDetail
                                  periphName={periph.name}
                                  register={r}
                                  isHalted={isHalted}
                                  showComments={showSvdComments}
                                  highlightQuery={periphQuery}
                                  onEditRegister={onEditPeripheralRegister}
                                />
                              )}

                              {!fieldsOpen && showSvdComments && firstDescLine && (
                                <div className="text-[10.5px] font-sans text-oz-faint truncate mt-0.5 pl-4">
                                  {firstDescLine}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {hiddenCount > 0 && (
                          <div className="px-3 py-1.5 text-center bg-oz-canvas/40">
                            <button
                              type="button"
                              onClick={() =>
                                setPeriphRegLimits((prev) => ({
                                  ...prev,
                                  [periph.name]: regLimit + 200,
                                }))
                              }
                              className="text-[11px] font-mono text-oz-accent-text hover:underline cursor-pointer"
                            >
                              {tr("显示更多")} (+{hiddenCount})
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {regCtxMenu && (
        <div
          style={{ ...contextMenuPosition(regCtxMenu), zIndex: 75 }}
          onClick={(e) => e.stopPropagation()}
          className="w-56 bg-oz-panel border border-oz-border-strong rounded shadow-2xl py-1 text-xs font-mono"
        >
          <div className="px-2.5 py-1 text-[10px] text-oz-faint border-b border-oz-divider truncate">
            {regCtxMenu.name} = 0x{regCtxMenu.value.toString(16).padStart(8, '0')}
          </div>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(
                '0x' + regCtxMenu.value.toString(16).padStart(8, '0')
              );
              setRegCtxMenu(null);
            }}
            className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer"
          >
            <Copy className="w-3 h-3 text-oz-muted" />
            {tr("复制 Hex 值")}
          </button>
          {onJumpToMemory && (
            <button type="button" onClick={() => {
              onJumpToMemory(regCtxMenu.value);
              setRegCtxMenu(null);
            }} className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer">
              <Crosshair className="w-3 h-3 text-oz-accent-text" />
              {tr("在 Memory 中定位")}
            </button>
          )}
          {onOpenMemoryAt && (
            <button
              type="button"
              onClick={() => {
                onOpenMemoryAt(regCtxMenu.value);
                setRegCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer"
            >
              <Binary className="w-3 h-3 text-oz-accent-text" />
              {tr("在新 Memory 窗口查看地址")}
            </button>
          )}
          {onJumpToCode && (
            <button
              type="button"
              onClick={() => {
                onJumpToCode(regCtxMenu.value);
                setRegCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 text-left text-oz-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer"
            >
              <Crosshair className="w-3 h-3 text-oz-success-text" />
              {tr("在反汇编中定位此地址")}
            </button>
          )}
          {onAddWatchpointAt && (
            <button
              type="button"
              onClick={() => {
                onAddWatchpointAt(regCtxMenu.value);
                setRegCtxMenu(null);
              }}
              className="w-full px-2.5 py-1.5 text-left text-oz-warning-text hover:bg-oz-surface flex items-center gap-2 cursor-pointer border-t border-oz-divider mt-0.5 pt-1.5"
            >
              <Eye className="w-3 h-3" />
              {tr("设 4B 写硬件观察点")}
            </button>
          )}
        </div>
      )}
    </aside>
  );
};


type RegisterProps = {
  reg: RegisterInfo;
  radix: RadixFormat;
  fpFormat: FpDisplayFormat;
  isHalted: boolean;
  isHardwareAttached: boolean;
  editor: { draft: string; commit: (reg: RegisterInfo) => void } | null;
  setEditingKey: (key: string | null) => void;
  setEditDraft: (draft: string) => void;
  setRegCtxMenu: (menu: { name: string; value: number; x: number; y: number }) => void;
};

const RegisterRow = React.memo(function RegisterRow({
  reg, radix, fpFormat, isHalted, isHardwareAttached, isCompact, isExpanded, setExpandedRegs,
  editor, setEditingKey, setEditDraft, setRegCtxMenu,
}: RegisterProps & {
  isCompact: boolean;
  isExpanded: boolean;
  setExpandedRegs: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
}) {
  const tr = useWorkspaceText();
  const hasBits = reg.bitFields && reg.bitFields.length > 0;
  return (
    <div
      onContextMenu={(e) => {
        e.preventDefault();
        setRegCtxMenu({
          name: reg.alias ? `${reg.alias} (${reg.name})` : reg.name,
          value: reg.value >>> 0,
          x: e.clientX,
          y: e.clientY,
        });
      }}
      className={reg.changed ? 'bg-oz-warning-soft' : ''}
    >
      <div
        className={`${
          isCompact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1.5 text-xs'
        } flex items-center justify-between gap-2 font-mono tabular-nums hover:bg-oz-surface`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {hasBits ? (
            <button
              type="button"
              onClick={() =>
                setExpandedRegs((prev) => ({
                  ...prev,
                  [reg.name]: !prev[reg.name],
                }))
              }
              className="text-oz-muted hover:text-oz-text cursor-pointer"
            >
              {isExpanded ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>
          ) : (
            <span className="w-3.5 inline-block" />
          )}
          <span
            className={`font-semibold ${
              reg.name === 'PC' || reg.name === 'pc'
                ? 'text-oz-accent-text'
                : reg.changed
                ? 'text-oz-warning-text'
                : 'text-oz-text'
            }`}
          >
            {reg.name}
          </span>
          {reg.alias && (
            <span className="text-[11px] text-oz-faint">({reg.alias})</span>
          )}
        </div>

        {editor ? (
          <input
            autoFocus
            type="text"
            value={editor.draft}
            onChange={(e) => setEditDraft(e.target.value)}
            onFocus={(e) => e.target.select()}
            title={tr("Enter 写入，Esc 取消")}
            onBlur={() => isHardwareAttached ? setEditingKey(null) : editor.commit(reg)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') editor.commit(reg);
              if (e.key === 'Escape') setEditingKey(null);
            }}
            className="w-28 px-1.5 py-0.5 text-right text-xs font-mono bg-oz-canvas text-oz-accent-text border border-oz-accent rounded"
          />
        ) : (
          <button
            type="button"
            data-register={reg.name}
            data-changed={reg.changed}
            disabled={!isHalted || reg.readOnly}
            title={
              reg.group === 'fp'
                ? `f32: ${formatFloat32(
                    reg.floatValue ?? u32ToFloat32(reg.value),
                    false
                  )} · 0x${(reg.value >>> 0).toString(16).padStart(8, '0')}${
                    isHalted ? ' ' + tr("· 点击修改") : ''
                  }`
                : isHalted
                ? tr("点击修改寄存器值")
                : tr("暂停目标后可修改寄存器")
            }
            onClick={() => {
              if (!isHalted) return;
              setEditingKey(`reg:${reg.name}`);
              setEditDraft(formatRegValue(reg, radix, fpFormat));
            }}
            className={`text-right truncate max-w-[256px] inline-flex items-center gap-1.5 ${
              reg.changed
                ? 'text-oz-warning-text font-semibold'
                : 'text-oz-secondary'
            } ${
              isHalted
                ? 'hover:text-oz-accent-text cursor-pointer'
                : 'cursor-default'
            }`}
          >
            <span>{formatRegValue(reg, radix, fpFormat)}</span>
            {reg.group === 'fp' && fpFormat === 'float' && (
              <span className="text-[10px] text-oz-faint">
                {(reg.value >>> 0).toString(16).padStart(8, '0')}
              </span>
            )}
          </button>
        )}
      </div>

      {hasBits && isExpanded && (
        <div className="px-6 py-1 bg-oz-surface-alt border-t border-oz-divider space-y-0.5">
          {reg.bitFields!.map((bf) => (
            <div
              key={bf.name}
              className="flex items-center justify-between text-[11px] font-mono"
              title={bf.description}
            >
              <span className="text-oz-muted">
                {bf.name}{' '}
                <span className="text-oz-faint">[{bf.bitRange}]</span>
              </span>
              <span
                className={
                  bf.value > 0
                    ? 'text-oz-accent-text font-semibold'
                    : 'text-oz-faint'
                }
              >
                {bf.value} · {bf.description.split(' ')[0]}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const RegisterCell = React.memo(function RegisterCell({
  reg, radix, fpFormat, isHalted, isHardwareAttached,
  editor, setEditingKey, setEditDraft, setRegCtxMenu,
}: RegisterProps) {
  const tr = useWorkspaceText();
  const isPc = reg.name === 'PC' || reg.name === 'pc';
  const fullHex = '0x' + (reg.value >>> 0).toString(16).padStart(8, '0');
  const tooltip = [
    `${reg.name}${reg.alias ? ` (${reg.alias})` : ''}`,
    `${fullHex} (${reg.value >>> 0})`,
    reg.floatValue !== undefined ? `f32: ${reg.floatValue.toFixed(5)}` : null,
    reg.changed ? tr("上次 0x") + reg.prevValue.toString(16).padStart(8,'0') : null,
    reg.readOnly ? tr("只读") : isHalted ? tr("点击直接修改") : tr("暂停目标后可修改"),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      title={tooltip}
      onContextMenu={(e) => {
        e.preventDefault();
        setRegCtxMenu({
          name: reg.alias ? `${reg.alias} (${reg.name})` : reg.name,
          value: reg.value >>> 0,
          x: e.clientX,
          y: e.clientY,
        });
      }}
      className={`h-[21px] px-1.5 flex items-center justify-between gap-1 text-[11px] font-mono tabular-nums border-b border-r border-oz-divider ${
        reg.changed
          ? 'bg-oz-warning-soft'
          : isPc
          ? 'bg-oz-accent-soft'
          : 'hover:bg-oz-surface'
      }`}
    >
      <div className="flex items-center gap-1 min-w-0 truncate" title={reg.name}>
        <span
          className={`font-semibold ${
            isPc
              ? 'text-oz-accent-text'
              : reg.changed
              ? 'text-oz-warning-text'
              : 'text-oz-text'
          }`}
        >
          {reg.alias ?? reg.name}
        </span>
        {reg.alias && (
          <span className="text-[9px] text-oz-faint">{reg.name}</span>
        )}
      </div>

      {editor ? (
        <input
          autoFocus
          type="text"
          value={editor.draft}
          onChange={(e) => setEditDraft(e.target.value)}
          onFocus={(e) => e.target.select()}
          title={tr("Enter 写入，Esc 取消")}
          onBlur={() => isHardwareAttached ? setEditingKey(null) : editor.commit(reg)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') editor.commit(reg);
            if (e.key === 'Escape') setEditingKey(null);
          }}
          className="w-[78px] h-[17px] px-1 text-right text-[11px] font-mono bg-oz-canvas text-oz-accent-text border border-oz-accent rounded-xs"
        />
      ) : (
        <button
          type="button"
          data-register={reg.name}
          data-changed={reg.changed}
          disabled={!isHalted || reg.readOnly}
          onClick={() => {
            if (!isHalted) return;
            setEditingKey(`reg:${reg.name}`);
            setEditDraft(formatRegValue(reg, radix, fpFormat, false));
          }}
          className={`shrink-0 text-right truncate ${
            reg.changed
              ? 'text-oz-warning-text font-semibold'
              : isPc
              ? 'text-oz-accent-text font-semibold'
              : 'text-oz-secondary'
          } ${
            isHalted
              ? 'hover:text-oz-accent-text cursor-pointer'
              : 'cursor-default'
          }`}
        >
          {formatRegValue(
            reg,
            radix,
            fpFormat,
            reg.group === 'fp' ? true : radix === 'hex'
          )}
        </button>
      )}
    </div>
  );
});
