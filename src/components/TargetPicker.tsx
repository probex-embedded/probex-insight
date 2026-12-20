// SPDX-License-Identifier: BSD-3-Clause
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Cpu, Search, SlidersHorizontal, X } from 'lucide-react';
import { chipFamilies, searchTargets, supportedTarget, targetChoices, vendors } from '../engine/platform';
import type { CatalogTarget } from '../engine/chipDatabase';
import { targetProfile } from '../engine/targetProfile';
import type { HpmXpiFlashOptions } from '../engine/hpmXpiLoader';
import { formatXpiSummary } from '../engine/hpmXpiOptions';
import { HpmXpiFlashConfig, parseHexU32, type XpiFlashDraft } from './HpmXpiFlashConfig';
import { CortexPackPicker } from './CortexPackPicker';
import { useSessionStore } from '../stores/useSessionStore';
import { Badge, Button, Dialog, Input, SegmentedControl } from '../ui';
import { useI18n, useWorkspaceText } from '../i18n';

type Category = CatalogTarget['category'];

const hex32 = (n: number) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
const hexShort = (n: number) => '0x' + (n >>> 0).toString(16).toUpperCase();

function initialFlashDraft(
  chipId: string,
  overrides: Record<string, HpmXpiFlashOptions>,
): XpiFlashDraft | null {
  const bank = targetProfile(chipId).xpiBanks?.[0];
  if (!bank) return null;
  const ov = overrides[chipId];
  const header = ov?.header ?? (bank.header === 0xfcf90002 ? 0xfcf90002 : 0xfcf90001);
  const opt0 = ov?.opt0 ?? bank.opt0;
  const opt1 = header === 0xfcf90002 ? (ov?.opt1 ?? bank.opt1) : 0;
  return { header, opt0: hexShort(opt0), opt1: hexShort(opt1) };
}

export function TargetSelectorDialog({
  value,
  onSelect,
  onDismiss,
}: {
  value: string;
  onSelect: (id: string) => void;
  onDismiss: () => void;
}) {
  const tr = useWorkspaceText();
  const { locale } = useI18n();
  const en = locale === 'en-US';
  const xpiFlashOverrides = useSessionStore((s) => s.xpiFlashOverrides);
  const setXpiFlashOptions = useSessionStore((s) => s.setXpiFlashOptions);
  const current = supportedTarget(value);

  const [preferredCategory, setCategory] = useState<Category>(() => current?.category ?? 'chip');
  const [query, setQuery] = useState('');
  const [vendor, setVendor] = useState<string>(() => current?.vendor ?? vendors[0] ?? 'HPMicro');
  const [family, setFamily] = useState<string>(
    () => current?.family ?? chipFamilies(current?.vendor ?? vendors[0] ?? 'HPMicro')[0] ?? '',
  );
  const [selectedId, setSelectedId] = useState<string>(() => current?.id ?? '');
  const [flashDraft, setFlashDraft] = useState<XpiFlashDraft | null>(() =>
    current?.category === 'chip' ? initialFlashDraft(current.id, xpiFlashOverrides) : null,
  );
  const [flashError, setFlashError] = useState<string | null>(null);
  const [showPacks, setShowPacks] = useState(() => value.startsWith('pack:'));

  const q = query.trim();
  const { category, matches, chip, board } = useMemo(() => searchTargets(q, preferredCategory), [q, preferredCategory]);

  // Filtered vendors that have at least one matching target in the active category.
  const visibleVendors = useMemo(
    () => vendors.filter((v) => targetChoices(v, category).some((t) => matches.has(t.id))),
    [category, matches],
  );
  const activeVendor = visibleVendors.includes(vendor) ? vendor : (visibleVendors[0] ?? '');

  // Filtered chip families for the active vendor.
  const visibleFamilies = useMemo(() => {
    if (!activeVendor || category !== 'chip') return [];
    return chipFamilies(activeVendor).filter((f) =>
      targetChoices(activeVendor, 'chip', f).some((t) => matches.has(t.id)),
    );
  }, [activeVendor, category, matches]);
  const activeFamily = visibleFamilies.includes(family) ? family : (visibleFamilies[0] ?? '');

  // Filtered models / boards for the final column.
  const visibleChips = useMemo(() => {
    if (!activeVendor || !activeFamily || category !== 'chip') return [];
    return targetChoices(activeVendor, 'chip', activeFamily).filter((t) => matches.has(t.id));
  }, [activeVendor, activeFamily, category, matches]);

  const visibleBoards = useMemo(() => {
    if (!activeVendor || category !== 'board') return [];
    return targetChoices(activeVendor, 'board').filter((t) => matches.has(t.id));
  }, [activeVendor, category, matches]);

  const finalList = category === 'chip' ? visibleChips : visibleBoards;
  const activeTarget = finalList.find((t) => t.id === selectedId) ?? finalList[0] ?? null;

  useEffect(() => {
    if (activeTarget?.category === 'chip' && activeTarget.vendor === 'HPMicro') {
      setFlashDraft(initialFlashDraft(activeTarget.id, xpiFlashOverrides));
      setFlashError(null);
    } else {
      setFlashDraft(null);
      setFlashError(null);
    }
  }, [activeTarget?.id, activeTarget?.category, activeTarget?.vendor, xpiFlashOverrides]);

  const bank = activeTarget ? targetProfile(activeTarget.id).xpiBanks?.[0] : undefined;

  const isCustomFlash = useMemo(() => {
    if (!bank || !flashDraft) return false;
    const o0 = parseHexU32(flashDraft.opt0);
    const o1 = flashDraft.header === 0xfcf90002 ? parseHexU32(flashDraft.opt1) : 0;
    return flashDraft.header !== bank.header || o0 !== bank.opt0 || o1 !== bank.opt1;
  }, [bank, flashDraft]);

  const confirm = (target: CatalogTarget | null = activeTarget) => {
    if (!target) return;
    if (target.category === 'chip' && target.vendor === 'HPMicro' && bank && flashDraft) {
      const parsed0 = parseHexU32(flashDraft.opt0);
      const parsed1 = flashDraft.header === 0xfcf90002 ? parseHexU32(flashDraft.opt1) : 0;
      if (parsed0 === null || parsed1 === null) {
        setFlashError(tr('请输入有效的 32 位十六进制值'));
        return;
      }
      if (flashDraft.header === bank.header && parsed0 === bank.opt0 && parsed1 === bank.opt1) {
        setXpiFlashOptions(target.id, null);
      } else {
        setXpiFlashOptions(target.id, { header: flashDraft.header, opt0: parsed0, opt1: parsed1 });
      }
    }
    onSelect(target.id);
    onDismiss();
  };

  const resetFlashToDefault = () => {
    if (!bank) return;
    setFlashDraft({
      header: bank.header === 0xfcf90002 ? 0xfcf90002 : 0xfcf90001,
      opt0: hexShort(bank.opt0),
      opt1: bank.header === 0xfcf90002 ? hexShort(bank.opt1) : '0x0',
    });
    setFlashError(null);
  };

  if (showPacks) {
    return (
      <Dialog title={en ? 'Select Cortex-M device' : '选择 Cortex-M 器件'} onDismiss={onDismiss} className="w-[780px]" data-target-dialog>
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              className="text-xs text-oz-accent-text hover:underline"
              onClick={() => setShowPacks(false)}
            >
              ← {en ? 'Back to target list' : '返回目标列表'}
            </button>
            <span className="text-[11px] text-oz-muted">
              {en ? 'Built-in Flash algorithms · Hardware verification pending' : '内置 Flash 算法 · 待实板验证'}
            </span>
          </div>
          <CortexPackPicker initialQuery={query}
            onSelect={(id) => {
              onSelect(id);
              onDismiss();
            }}
          />
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={tr('选择目标设备')}
      onDismiss={onDismiss}
      className="w-[780px]"
      data-target-dialog
    >
      <div className="space-y-3">
        {/* Top bar: mode switch + search */}
        <div className="flex flex-wrap items-center gap-2.5">
          <SegmentedControl<Category>
            value={category}
            className="h-8 shrink-0"
            onChange={(nextCat) => {
              setCategory(nextCat);
              setFlashError(null);
            }}
            options={[
              { id: 'chip', label: q ? `${tr('芯片')} (${chip.size})` : tr('芯片'), disabled: !!q && !chip.size },
              { id: 'board', label: q ? `${tr('开发板')} (${board.size})` : tr('开发板'), disabled: !!q && !board.size },
            ]}
          />
          <Button variant="secondary" className="h-8 shrink-0" onClick={() => setShowPacks(true)}>
            Cortex-M / DFP…
          </Button>
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-oz-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              data-target-search
              className="w-full pl-8 pr-7 h-8"
              placeholder={tr('搜索厂商、芯片家族、芯片型号或开发板…')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            {query && (
              <button
                type="button"
                aria-label={tr('清除')}
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-oz-muted hover:text-oz-text"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Cascading Columns: Vendor -> Family -> Device (Chip) OR Vendor -> Board List (Board) */}
        <div
          className={`grid border border-oz-border rounded bg-oz-canvas overflow-hidden h-[230px] ${
            category === 'chip' ? 'grid-cols-[170px_190px_1fr]' : 'grid-cols-[190px_1fr]'
          }`}
        >
          {/* Level 1: Vendor */}
          <div className="border-r border-oz-border flex flex-col min-h-0" data-target-col="vendor">
            <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
              1 · {tr('厂商')}
            </div>
            <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
              {visibleVendors.map((v) => {
                const count = targetChoices(v, category).filter((t) => matches.has(t.id)).length;
                const active = v === activeVendor;
                return (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setVendor(v)}
                    className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded text-left transition-colors ${
                      active
                        ? 'bg-oz-accent-soft text-oz-accent-text font-medium'
                        : 'text-oz-text hover:bg-oz-hover'
                    }`}
                  >
                    <span className="truncate">{v}</span>
                    <span className="text-[10px] font-mono opacity-75 shrink-0">{count}</span>
                  </button>
                );
              })}
              {!visibleVendors.length && (
                <div className="px-2 py-4 text-center text-oz-muted">{tr('无匹配项')}</div>
              )}
            </div>
          </div>

          {category === 'chip' ? (
            <>
              {/* Level 2: Chip Family */}
              <div className="border-r border-oz-border flex flex-col min-h-0" data-target-col="family">
                <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
                  2 · {tr('芯片家族')}
                </div>
                <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
                  {visibleFamilies.map((f) => {
                    const count = targetChoices(activeVendor, 'chip', f).filter((t) =>
                      matches.has(t.id),
                    ).length;
                    const active = f === activeFamily;
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setFamily(f)}
                        className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded text-left transition-colors ${
                          active
                            ? 'bg-oz-accent-soft text-oz-accent-text font-medium'
                            : 'text-oz-text hover:bg-oz-hover'
                        }`}
                      >
                        <span className="truncate font-mono">{f}</span>
                        <span className="text-[10px] font-mono opacity-75 shrink-0">{count}</span>
                      </button>
                    );
                  })}
                  {!visibleFamilies.length && (
                    <div className="px-2 py-4 text-center text-oz-muted">{tr('无匹配项')}</div>
                  )}
                </div>
              </div>

              {/* Level 3: Chip Model */}
              <div className="flex flex-col min-h-0" data-target-col="model">
                <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
                  3 · {tr('芯片型号')}
                </div>
                <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
                  {visibleChips.map((chip) => {
                    const active = activeTarget?.id === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => setSelectedId(chip.id)}
                        onDoubleClick={() => confirm(chip)}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left transition-colors ${
                          active
                            ? 'bg-oz-accent-soft text-oz-accent-text font-medium'
                            : 'text-oz-text hover:bg-oz-hover'
                        }`}
                      >
                        <span className="truncate font-mono">{chip.name}</span>
                        <div className="flex items-center gap-1 shrink-0">
                          {chip.package && <Badge tone="neutral">{chip.package}</Badge>}
                          {chip.cjtag && <Badge tone="neutral">cJTAG</Badge>}
                        </div>
                      </button>
                    );
                  })}
                  {!visibleChips.length && (
                    <div className="px-2 py-4 text-center text-oz-muted">{tr('无匹配项')}</div>
                  )}
                </div>
              </div>
            </>
          ) : (
            /* Level 2 (Board mode): Board List */
            <div className="flex flex-col min-h-0" data-target-col="board">
              <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
                2 · {tr('开发板列表')}
              </div>
              <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
                {visibleBoards.map((board) => {
                  const active = activeTarget?.id === board.id;
                  return (
                    <button
                      key={board.id}
                      type="button"
                      onClick={() => setSelectedId(board.id)}
                      onDoubleClick={() => confirm(board)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left transition-colors ${
                        active
                          ? 'bg-oz-accent-soft text-oz-accent-text font-medium'
                          : 'text-oz-text hover:bg-oz-hover'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono">{board.name}</div>
                        <div className="truncate text-[10px] opacity-75">
                          {board.family} · Flash {board.flashSizeKB >= 1024 ? `${board.flashSizeKB / 1024} MB` : `${board.flashSizeKB} KB`}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {board.cjtag && <Badge tone="neutral">cJTAG</Badge>}
                        <Badge tone="neutral">JTAG</Badge>
                      </div>
                    </button>
                  );
                })}
                {!visibleBoards.length && (
                  <div className="px-2 py-4 text-center text-oz-muted">{tr('无匹配项')}</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Level 4 (HPMicro Chip mode): XPI Flash Parameters */}
        {activeTarget?.category === 'chip' && activeTarget.vendor === 'HPMicro' && bank && flashDraft && (
          <HpmXpiFlashConfig
            bank={bank}
            draft={flashDraft}
            isCustom={isCustomFlash}
            error={flashError}
            onChange={(next) => {
              setFlashDraft(next);
              setFlashError(null);
            }}
            onReset={resetFlashToDefault}
          />
        )}

        {/* Board summary strip */}
        {activeTarget?.category === 'board' && bank && (
          <div className="bg-oz-panel border border-oz-border rounded px-3 py-2 space-y-1 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-oz-text font-medium">
                {activeTarget.vendor} · {activeTarget.family}
              </span>
              <span className="font-mono text-oz-muted">
                {bank.name.toUpperCase()} @ {hex32(bank.controllerBase)} · {hex32(bank.header)} / {hexShort(bank.opt0)} / {hexShort(bank.opt1)}
              </span>
            </div>
            <div className="text-oz-secondary">
              {tr('板载 XPI Flash')}: {formatXpiSummary(bank.header, bank.opt0, bank.opt1, en)}
            </div>
          </div>
        )}

        {/* Footer: breadcrumb + Confirm / Cancel */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-oz-border">
          <div className="flex items-center gap-1 text-[11px] text-oz-muted min-w-0 truncate">
            {activeTarget ? (
              <>
                <span>{activeTarget.vendor}</span>
                <ChevronRight className="w-3 h-3 shrink-0" />
                <span>{activeTarget.category === 'chip' ? activeTarget.family : tr('开发板')}</span>
                <ChevronRight className="w-3 h-3 shrink-0" />
                <span className="font-mono text-oz-text font-medium truncate">{activeTarget.name}</span>
                {activeTarget.coreArch && (
                  <span className="font-mono text-oz-faint truncate" data-target-isa>
                    · {activeTarget.coreArch}
                  </span>
                )}
              </>
            ) : (
              <span>{tr('选择目标设备')}</span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button variant="ghost" onClick={onDismiss}>
              {tr('取消')}
            </Button>
            <Button variant="accent" disabled={!activeTarget} onClick={() => confirm()}>
              {tr('确认选择')}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * Target summary card + modal trigger for Hardware & Flash view.
 */
export function TargetPicker({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const tr = useWorkspaceText();
  const { locale } = useI18n();
  const en = locale === 'en-US';
  const [open, setOpen] = useState(false);
  const current = supportedTarget(value);
  const banks = current ? targetProfile(current.id).xpiBanks : undefined;
  const bank = banks?.[0];
  const secondary = banks?.find(b => b.name === 'xpi1');
  const override = useSessionStore((s) => (current ? s.xpiFlashOverrides[current.id] : undefined));
  const effHeader = override?.header ?? bank?.header;
  const effOpt0 = override?.opt0 ?? bank?.opt0;
  const effOpt1 = effHeader === 0xfcf90002 ? (override?.opt1 ?? bank?.opt1 ?? 0) : 0;

  return (
    <>
      <div
        data-target-picker
        className="flex flex-wrap items-center justify-between gap-3 bg-oz-surface border border-oz-border rounded px-3 py-2 text-xs"
      >
        <div className="min-w-0 space-y-1">
          {current ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5 text-oz-text">
                <Cpu className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
                <span className="text-oz-muted">{current.vendor}</span>
                <ChevronRight className="w-3 h-3 text-oz-muted" />
                <Badge tone="neutral">
                  {current.category === 'chip' ? `${tr('芯片')} · ${current.family}` : tr('开发板')}
                </Badge>
                <ChevronRight className="w-3 h-3 text-oz-muted" />
                <span className="font-mono font-semibold">{current.name}</span>
              </div>
              {current.coreArch && (
                <div className="text-[11px] font-mono text-oz-muted" data-target-isa>
                  ISA · {current.coreArch}
                </div>
              )}
              {current.vendor === 'HPMicro' && bank && effHeader !== undefined && effOpt0 !== undefined && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-oz-muted">
                  <span className="text-oz-secondary">
                    {formatXpiSummary(effHeader, effOpt0, effOpt1, en)}
                  </span>
                  <span className="font-mono text-oz-faint">
                    ({bank.name.toUpperCase()} · {hex32(effHeader)} / {hexShort(effOpt0)} / {hexShort(effOpt1)})
                  </span>
                  {current.category === 'chip' && override && <Badge tone="accent">{tr('自定义参数')}</Badge>}
                  {secondary && (
                    <span className="font-mono">
                      XPI1 · {hex32(secondary.flashBase)} · {en ? 'Probe when used' : '按需探测'}
                    </span>
                  )}
                </div>
              )}
            </>
          ) : (
            <span className="text-oz-muted">{tr('尚未选择目标设备')}</span>
          )}
        </div>
        <Button
          data-target-open
          variant="secondary"
          disabled={disabled}
          onClick={() => setOpen(true)}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          {current ? tr('切换目标 / 配置 Flash') : tr('选择目标设备')}
        </Button>
      </div>
      {open && (
        <TargetSelectorDialog
          value={value}
          onSelect={onChange}
          onDismiss={() => setOpen(false)}
        />
      )}
    </>
  );
}

/**
 * Compact toolbar trigger button that opens the cascading Target Selector Dialog.
 */
export function TargetSelect({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const tr = useWorkspaceText();
  const [open, setOpen] = useState(false);
  const current = supportedTarget(value);
  const label = current ? current.name : tr('选择目标设备');
  return (
    <>
      <Button
        data-target-model
        variant="secondary"
        mono={!!current}
        disabled={disabled}
        aria-label={tr('选择目标设备')}
        title={
          current
            ? `${current.vendor} › ${current.category === 'chip' ? current.family : tr('开发板')} › ${current.name}`
            : tr('选择目标设备')
        }
        className="max-w-[210px]"
        onClick={() => setOpen(true)}
      >
        <Cpu className="w-3.5 h-3.5 text-oz-accent-text shrink-0" />
        <span className="truncate">{label}</span>
        <ChevronDown className="w-3 h-3 text-oz-muted shrink-0" />
      </Button>
      {open && (
        <TargetSelectorDialog
          value={value}
          onSelect={onChange}
          onDismiss={() => setOpen(false)}
        />
      )}
    </>
  );
}
