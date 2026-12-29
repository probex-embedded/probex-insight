// SPDX-License-Identifier: BSD-3-Clause
import { wchCatalog, wchCapabilities, wchProfile } from '../engine/wch';
import { useEffect, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { ChevronDown, ChevronRight, Cpu, ScanSearch, Search, SlidersHorizontal, X } from 'lucide-react';
import { supportedTarget } from '../engine/platform';
import { bundledCortexTargets, type CortexCatalogDevice } from '../engine/cortexEngine';
import { BUILTIN_CORTEX, buildImportedCores, importedCortexTarget, refreshCortexTransport, registerImportedCortexTarget } from '../engine/cortexPackRegistry';
import { pickerDirectory, resolvePickerDevice } from '../engine/pickerDirectory';
import { pickerKey, type PickerTarget } from '../engine/targetPickerCatalog';
import type { CatalogTarget } from '../engine/chipDatabase';
import { targetProfile, type XpiBankConfig } from '../engine/targetProfile';
import {
  decodeTapOrDpIdentity,
  matchesDetectedTarget,
  recommendTargets,
  type DetectedHardwareIdentity,
} from '../engine/targetDetection';
import { defaultXpiWindows, xpiWindowLabel, type HpmXpiFlashOptions, type HpmXpiOverrides } from '../engine/hpmXpiLoader';
import { formatXpiSummary } from '../engine/hpmXpiOptions';
import { HpmXpiFlashConfig, parseHexU32, type XpiFlashDraft } from './HpmXpiFlashConfig';
import { CortexPackPicker } from './CortexPackPicker';
import { detectTargetFromProbe, probeEntryBusy } from '../controllers/probeSessionController';
import { useFirmwareStore } from '../stores/useFirmwareStore';
import { useSessionStore } from '../stores/useSessionStore';
import { Badge, Button, Dialog, Input, SegmentedControl } from '../ui';
import { useI18n, useWorkspaceText, workspaceNotice } from '../i18n';

type Category = CatalogTarget['category'];

const flashSize = (kib: number) => kib % 1024 === 0 ? (kib / 1024) + ' MiB' : kib + ' KiB';
const hex32 = (n: number) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
const hexShort = (n: number) => '0x' + (n >>> 0).toString(16).toUpperCase();

type Controller = 'xpi0' | 'xpi1';

function initialFlashDraft(bank: XpiBankConfig, ov?: HpmXpiFlashOptions): XpiFlashDraft {
  const header = ov?.header ?? (bank.header === 0xfcf90002 ? 0xfcf90002 : 0xfcf90001);
  const opt0 = ov?.opt0 ?? bank.opt0;
  const opt1 = header === 0xfcf90002 ? (ov?.opt1 ?? bank.opt1) : 0;
  return { header, opt0: hexShort(opt0), opt1: hexShort(opt1) };
}

function isCustomFlash(bank: XpiBankConfig, draft: XpiFlashDraft) {
  return draft.header !== bank.header || parseHexU32(draft.opt0) !== bank.opt0 ||
    (draft.header === 0xfcf90002 && parseHexU32(draft.opt1) !== bank.opt1);
}

export function TargetSelectorDialog({
  value,
  onSelect,
  onDismiss,
}: {
  value: string;
  onSelect: (id: string) => boolean | void;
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
  const imported = importedCortexTarget(value);
  const [vendor, setVendor] = useState(current?.vendor ?? 'HPMicro');
  const [family, setFamily] = useState(current?.family ?? '');
  const [selectedId, setSelectedId] = useState(() =>
    imported?.packId === BUILTIN_CORTEX ? pickerKey(imported.device) : current?.id ?? '');
  const [requested, setRequested] = useState<string>();
  const [boardDetails, setBoardDetails] = useState<CortexCatalogDevice>();
  const [failure, setFailure] = useState<{ id: string; message: string }>();
  const [edit, setEdit] = useState<{
    target: string;
    controller: Controller;
    enabled: Record<Controller, boolean>;
    drafts: Partial<Record<Controller, XpiFlashDraft>>;
  }>();
  const [flashError, setFlashError] = useState<string | null>(null);
  const [showPacks, setShowPacks] = useState(() => !!imported && imported.packId !== BUILTIN_CORTEX);
  const [configure, setConfigure] = useState<CortexCatalogDevice>();
  const elf = useFirmwareStore((s) => s.elf);
  const offlineCrashDump = useFirmwareStore((s) => s.offlineCrashDump);
  const probexSession = useSessionStore((s) => s.probexSession);
  const selectedProbeSerial = useSessionStore((s) => s.selectedProbeSerial);
  const hostEnvironment = useSessionStore((s) => s.probe.hostEnvironment);
  const isFlashing = useSessionStore((s) => s.isFlashing);
  const connecting = useSessionStore((s) => s.probe.status === 'connecting');
  const entryBusy = useStore(probeEntryBusy);
  const [detectedHw, setDetectedHw] = useState<DetectedHardwareIdentity | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detectNotice, setDetectNotice] = useState<string | null>(null);
  const liveHw = useMemo(() => {
    const active = probexSession?.activeTransport;
    return active
      ? decodeTapOrDpIdentity(active.arch, active.kind, active.idcodeOrDpidr)
      : null;
  }, [probexSession?.activeTransport]);
  const recommendation = useMemo(
    () =>
      recommendTargets({
        hardware: detectedHw ?? liveHw,
        elf: elf.fileSize && !offlineCrashDump ? elf : undefined,
      }),
    [detectedHw, liveHw, elf, offlineCrashDump]
  );
  const canProbeTarget =
    !offlineCrashDump &&
    !isFlashing &&
    !connecting &&
    !entryBusy &&
    !detecting &&
    !probexSession?.reconnectRequired &&
    (Boolean(probexSession) || hostEnvironment !== 'tauri' || Boolean(selectedProbeSerial));

  const focusCandidate = (candidate: PickerTarget) => {
    setQuery('');
    setCategory(candidate.category);
    setVendor(candidate.vendor);
    if (candidate.category === 'chip') setFamily(candidate.family);
    setSelectedId(candidate.id);
    setFlashError(null);
  };

  const handleDetectTarget = async () => {
    setDetecting(true);
    setDetectNotice(null);
    try {
      const hw = await detectTargetFromProbe();
      setDetectedHw(hw);
      if (!hw) {
        setDetectNotice(
          tr('未探测到响应的目标芯片（请检查目标板供电、SWD/JTAG 接线或使用复位下连接）')
        );
        return;
      }
      // A core or TAP ID can be shared by many devices. Never replace a
      // deliberate selection with the highest-ranked suggestion.
      if (!activeTarget || activeTarget.id !== selectedId || !matchesDetectedTarget(activeTarget, hw))
        setSelectedId('');
    } catch (err) {
      setDetectedHw(null);
      setDetectNotice(workspaceNotice(locale, err instanceof Error ? err.message : String(err)));
    } finally {
      setDetecting(false);
    }
  };
  const q = query.trim();
  const { category, counts, vendors, targets } = useMemo(
    () => pickerDirectory(q, preferredCategory), [q, preferredCategory]);
  const visibleVendors = [...vendors.keys()].sort((a,b) => Number(b === 'HPMicro') - Number(a === 'HPMicro') || a.localeCompare(b));
  const activeVendor = vendors.has(vendor) ? vendor : (visibleVendors[0] ?? '');
  const families = useMemo(() => {
    const groups = new Map<string, PickerTarget[]>();
    for (const item of targets(activeVendor)) {
      const key = category === 'chip' ? item.family : '';
      const list = groups.get(key);
      if (list) list.push(item);
      else groups.set(key, [item]);
    }
    for (const list of groups.values()) list.sort((a,b) => a.name.localeCompare(b.name));
    return groups;
  }, [activeVendor, targets, category]);
  const visibleFamilies = [...families.keys()].sort((a,b) => a.localeCompare(b));
  const activeFamily = families.has(family) ? family : visibleFamilies[0] ?? '';
  const visibleChips = families.get(activeFamily) ?? [];
  const visibleBoards = families.get('') ?? [];

  const finalList = category === 'chip' ? visibleChips : visibleBoards;
  const activeTarget = finalList.find((t) => t.id === selectedId) ?? (detectedHw ? null : finalList[0] ?? null);

  useEffect(() => {
    const selected = document.querySelectorAll('[data-target-col] button[aria-pressed="true"]');
    for (const button of selected) button.scrollIntoView({ block: 'nearest' });
  }, [activeVendor, activeFamily, activeTarget?.id]);

  const transports = useSessionStore(s => s.probexSession?.transports);
  const wch = activeTarget?.wch;
  const status = wch && wchCapabilities(wch, transports);
  const selectedBoard = boardDetails && pickerKey(boardDetails) === activeTarget?.id ? boardDetails : undefined;
  const banks = activeTarget?.vendor === 'HPMicro' ? targetProfile(activeTarget.id).xpiBanks : undefined;
  const primary = banks?.find(b => b.name === 'xpi0');
  const hybrid = banks?.find(b => b.name === 'xpi0_hybrid');
  const secondary = hybrid ?? banks?.find(b => b.name === 'xpi1');
  const configurable = primary && (activeTarget?.category === 'chip' || secondary);
  const targetId = activeTarget?.id ?? '';
  const saved = xpiFlashOverrides[targetId] ?? {};
  const editing = edit?.target === targetId ? edit : undefined;
  const selection = saved.enabled ?? defaultXpiWindows(banks);
  const enabled = editing?.enabled ?? {
    xpi0: !secondary || selection === 'both' || selection === 'xpi0',
    xpi1: !!secondary && (selection === 'both' || selection === secondary.name),
  };
  const controller = editing?.controller ?? (enabled.xpi0 ? 'xpi0' : 'xpi1');
  const bank = controller === 'xpi1' ? secondary : primary;
  const draftFor = (name: Controller, config: XpiBankConfig) =>
    editing?.drafts[hybrid ? 'xpi0' : name] ?? initialFlashDraft(config, saved[hybrid ? 'xpi0' : name]);
  const flashDraft = bank && draftFor(controller, bank);
  const selectController = (name: Controller, draft?: XpiFlashDraft) => {
    setEdit({ target: targetId, controller: name, enabled,
      drafts: draft ? { ...editing?.drafts, [hybrid ? 'xpi0' : name]: draft } : editing?.drafts ?? {} });
    setFlashError(null);
  };

  const finishSelection = (id: string) => {
    if (!supportedTarget(id) || onSelect(id) === false) {
      setDetectNotice(tr('目标选择未生效，请检查连接状态或重新选择'));
      setShowPacks(false);
      return;
    }
    onDismiss();
  };

  // Only the live engine may authorize a selection. Keep the list usable
  // during resolution, and discard stale replies after navigation or close.
  const pending = !showPacks && requested === targetId;
  const catalogError = failure?.id === targetId ? failure.message : undefined;
  const model = activeTarget?.preview?.name;
  const resolveId = !showPacks && (pending || (activeTarget?.preview?.board && !catalogError)) ? targetId : '';
  useEffect(() => {
    if (requested && !pending) setRequested(undefined);
    if (!resolveId) return;
    let active = true;
    void bundledCortexTargets(model).then(devices => {
      if (!active) return;
      const sameSelection = pending && imported?.packId === BUILTIN_CORTEX && pickerKey(imported.device) === resolveId;
      if (sameSelection) refreshCortexTransport(imported.id, devices);
      const device = resolvePickerDevice(devices, activeVendor, resolveId);
      if (!device) throw Error(en ? 'Device missing from the installed catalog' : '当前器件目录中找不到该型号');
      if (device.board) setBoardDetails(device);
      if (!pending) return;
      setRequested(undefined);
      const restored = sameSelection && importedCortexTarget(imported.id);
      if (restored && device.coreProfile.trustZone !== 'optional' && device.banks.length === 1 && device.banks[0]?.autoSelect !== false) {
        finishSelection(restored.id);
      } else if ((sameSelection && !restored) || device.coreProfile.trustZone === 'optional' || device.banks.length !== 1 ||
          (!device.board && device.banks[0]?.autoSelect === false)) {
        setConfigure(device);
        setShowPacks(true);
        return;
      } else {
        const registered = registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled', {},
          buildImportedCores(device, devices));
        finishSelection(registered.id);
      }
    }).catch(error => {
      if (!active) return;
      setRequested(undefined);
      setFailure({ id: resolveId, message: String(error) });
    });
    return () => { active = false; };
  }, [resolveId, model, pending, activeVendor, value]);

  const confirm = (target: PickerTarget | null = activeTarget) => {
    if (!target || (target.wch && !wchProfile(target.id))) return;
    if (target.preview) {
      setFailure(undefined);
      setSelectedId(target.id);
      setRequested(target.id);
      return;
    }
    if (configurable && target.id === targetId) {
      if (!enabled.xpi0 && !enabled.xpi1) return;
      const options: HpmXpiOverrides = {
        enabled: enabled.xpi0 ? (enabled.xpi1 ? 'both' : 'xpi0') : hybrid ? 'xpi0_hybrid' : 'xpi1',
      };
      for (const name of ['xpi0', 'xpi1'] as const) {
        const config = name === 'xpi0' ? primary : secondary;
        if (hybrid && name === 'xpi1') continue;
        if (!config) continue;
        const draft = draftFor(name, config);
        const opt0 = parseHexU32(draft.opt0);
        const opt1 = draft.header === 0xfcf90002 ? parseHexU32(draft.opt1) : 0;
        if (opt0 === null || opt1 === null) {
          selectController(hybrid ? controller : name);
          setFlashError(name.toUpperCase() + ' · ' + tr('请输入有效的 32 位十六进制值'));
          return;
        }
        if (isCustomFlash(config, draft)) options[name] = { header: draft.header, opt0, opt1 };
      }
      setXpiFlashOptions(target.id, options);
    }
    finishSelection(target.id);
  };

  if (showPacks) {
    return (
      <Dialog title={en ? 'Select Cortex-M device' : '选择 Cortex-M 器件'} onDismiss={onDismiss} className="w-[780px]" data-target-dialog>
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              className="text-xs text-oz-accent-text hover:underline"
              onClick={() => { setShowPacks(false); setConfigure(undefined); }}
            >
              ← {en ? 'Back to target list' : '返回目标列表'}
            </button>
            <span className="text-[11px] text-oz-muted">
              {en ? 'Built-in Flash algorithms · Hardware verification pending' : '内置 Flash 算法 · 待实板验证'}
            </span>
          </div>
          <CortexPackPicker initialQuery={configure?.name ?? query} initialDevice={configure}
            onSelect={finishSelection}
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
              { id: 'chip', label: `${tr('芯片')} (${counts.chip})`, disabled: !!q && !counts.chip },
              { id: 'board', label: `${tr('开发板')} (${counts.board})`, disabled: !!q && !counts.board },
            ]}
          />
          <Button variant="secondary" className="h-8 shrink-0" onClick={() => setShowPacks(true)}>
            Cortex-M / DFP…
          </Button>
          <Button
            data-target-detect
            variant="secondary"
            className="h-8 shrink-0"
            disabled={!canProbeTarget}
            title={tr('根据探针探测到的 IDCODE / CPUID 或当前 ELF 特征推荐候选型号')}
            onClick={() => void handleDetectTarget()}
          >
            <ScanSearch className="w-3.5 h-3.5 text-oz-accent-text" />
            {detecting ? tr('探测中…') : tr('探测板载芯片')}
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

        {detectedHw && !detectNotice && !activeTarget && (
          <div role="status" className="text-xs text-oz-warning-text">{tr('探测结果无法唯一确定型号，请核对并选择目标')}</div>
        )}
        {detectNotice && (
          <div role="status" className="text-xs text-oz-warning-text">
            {detectNotice}
          </div>
        )}

        {recommendation && (
          <div
            data-target-recommendations
            className="rounded border border-oz-border bg-oz-surface px-2.5 py-2 space-y-1.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <Badge tone={recommendation.source === 'probe' ? 'accent' : 'neutral'}>
                  {tr(recommendation.source === 'probe' ? '来自探针探测' : '来自 ELF 特征')}
                </Badge>
                <span className="font-mono text-[11px] text-oz-secondary truncate">
                  {recommendation.summary}
                </span>
              </div>
              {recommendation.suggestedQuery && query !== recommendation.suggestedQuery && (
                <button
                  type="button"
                  onClick={() => setQuery(recommendation.suggestedQuery!)}
                  className="text-[11px] text-oz-accent-text hover:underline cursor-pointer shrink-0"
                >
                  {en
                    ? `Filter all ${recommendation.suggestedQuery} devices`
                    : `筛选全部 ${recommendation.suggestedQuery} 型号`}
                </button>
              )}
            </div>
            {recommendation.candidates.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {recommendation.candidates.map((cand) => {
                  const isCurrent = activeTarget?.id === cand.id;
                  return (
                    <Button
                      key={cand.id}
                      size="xs"
                      mono
                      variant={isCurrent ? 'accent' : 'secondary'}
                      title={`${cand.vendor} › ${cand.category === 'chip' ? cand.family : tr('开发板')} › ${cand.name}`}
                      onClick={() => focusCandidate(cand)}
                      onDoubleClick={() => { if (cand.id === targetId) confirm(); }}
                    >
                      {cand.name}
                    </Button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {catalogError ? <div role="alert" className="text-xs text-oz-danger-text">{catalogError}</div>
          : (pending || (resolveId && !selectedBoard)) && <div role="status" className="text-xs text-oz-muted">{en ? 'Loading device details…' : '正在加载器件详情…'}</div>}
        {/* Cascading Columns: Vendor -> Family -> Device (Chip) OR Vendor -> Board List (Board) */}
        <div
          className={`@container/picker grid border border-oz-border rounded bg-oz-canvas overflow-hidden h-[230px] ${
            category === 'chip'
              ? 'grid-cols-[min(24%,170px)_min(26%,190px)_minmax(0,1fr)]'
              : 'grid-cols-[min(32%,190px)_minmax(0,1fr)]'
          }`}
        >
          {/* Level 1: Vendor */}
          <div className="border-r border-oz-border flex flex-col min-h-0" data-target-col="vendor">
            <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide">
              1 · {tr('厂商')}
            </div>
            <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
              {visibleVendors.map((v) => {
                const count = vendors.get(v)!;
                const active = v === activeVendor;
                return (
                  <button
                    key={v} aria-pressed={active}
                    type="button" title={v}
                    onClick={() => setVendor(v)}
                    className={`w-full flex items-center justify-between gap-2 px-2 @max-[540px]/picker:px-1 @max-[540px]/picker:gap-1 py-1.5 rounded text-left transition-colors ${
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
                <div className="px-2.5 py-1.5 text-[11px] font-semibold text-oz-muted bg-oz-panel border-b border-oz-border uppercase tracking-wide @max-[540px]/picker:px-1 @max-[540px]/picker:tracking-normal">
                  2 · {tr('芯片家族')}
                </div>
                <div className="overflow-y-auto flex-1 p-1 space-y-0.5">
                  {visibleFamilies.map((f) => {
                    const count = families.get(f)!.length;
                    const active = f === activeFamily;
                    return (
                      <button
                        key={f} aria-pressed={active}
                        type="button"
                        title={f}
                        onClick={() => setFamily(f)}
                        className={`w-full flex items-center justify-between gap-2 px-2 @max-[540px]/picker:px-1 @max-[540px]/picker:gap-1 py-1.5 rounded text-left transition-colors ${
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
                        key={chip.id} aria-pressed={active} data-builtin-device={chip.preview?.name} data-wch-device={chip.wch?.id}
                        type="button"
                        onClick={() => setSelectedId(chip.id)}
                        onDoubleClick={() => confirm(chip)}
                        className={`w-full flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2.5 py-1.5 rounded text-left transition-colors ${
                          active
                            ? 'bg-oz-accent-soft text-oz-accent-text font-medium'
                            : 'text-oz-text hover:bg-oz-hover'
                        }`}
                      >
                        <span className="font-mono [overflow-wrap:anywhere]">{chip.name}</span>
                        <div className="flex flex-wrap items-center gap-1">
                          {chip.wch?.core && <Badge tone="neutral">{chip.wch.core}</Badge>}
                          {chip.package && <Badge tone="neutral">{chip.package}</Badge>}
                          {(chip.preview || targetProfile(chip.id).cortexM) && <Badge tone="neutral">SWD</Badge>}
                          {(chip.preview ? chip.preview.jtagDebug : targetProfile(chip.id).cortexM?.jtagBypassIrBits) && <Badge tone="neutral">JTAG</Badge>}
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
                      key={board.id} aria-pressed={active} data-target-board={board.name} data-board-core={board.preview?.processor} data-board-part={board.package}
                      type="button"
                      onClick={() => setSelectedId(board.id)}
                      onDoubleClick={() => confirm(board)}
                      className={`w-full flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2.5 py-1.5 rounded text-left transition-colors ${
                        active
                          ? 'bg-oz-accent-soft text-oz-accent-text font-medium'
                          : 'text-oz-text hover:bg-oz-hover'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-mono [overflow-wrap:anywhere]">{board.name}</div>
                        <div className="truncate text-[11px] opacity-75">
                          {board.preview ? board.package : board.family + ' · Flash ' + flashSize(board.flashSizeKB)}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {board.preview && <>
                          {board.flashSizeKB > 0 && <span className="mr-2 text-[11px] font-mono opacity-75">{flashSize(board.flashSizeKB)}</span>}
                          <Badge tone="neutral">{board.coreArch}</Badge>
                          <Badge tone="neutral">SWD</Badge>
                        </>}
                        {board.cjtag && <Badge tone="neutral">cJTAG</Badge>}
                        {(!board.preview || board.preview.jtagDebug) && <Badge tone="neutral">JTAG</Badge>}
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

        {configurable && bank && flashDraft && (
          <HpmXpiFlashConfig
            key={targetId}
            bank={bank}
            draft={flashDraft}
            isCustom={isCustomFlash(bank, flashDraft)}
            error={editing ? flashError : null}
            onChange={next => selectController(controller, next)}
            onReset={() => selectController(controller, initialFlashDraft(bank))}
            enabled={enabled[controller]}
            controllers={secondary && primary && (
              <div className="grid grid-cols-2 gap-2 px-3 pt-2.5" role="group" aria-label="XPI">
                {(['xpi0', 'xpi1'] as const).map(name => {
                  const config = name === 'xpi0' ? primary : secondary;
                  const selected = name === controller;
                  const custom = isCustomFlash(config, draftFor(name, config));
                  return (
                    <div key={name}
                      className={`flex items-center gap-1 rounded border px-2 text-xs transition-colors ${selected
                        ? 'bg-oz-accent-soft border-oz-accent text-oz-accent-text'
                        : 'bg-oz-canvas border-oz-border text-oz-muted hover:bg-oz-hover'}`}>
                      <label className="flex p-1 cursor-pointer">
                        <input type="checkbox" data-xpi-enable={config.name} className="size-3.5 cursor-pointer accent-oz-accent"
                          aria-label={en ? 'Enable ' + xpiWindowLabel(config.name) : '启用 ' + xpiWindowLabel(config.name)}
                          checked={enabled[name]}
                          onChange={event => {
                            const checked = event.target.checked;
                            const next = { ...enabled, [name]: checked };
                            const other = name === 'xpi0' ? 'xpi1' : 'xpi0';
                            setEdit({ target: targetId, enabled: next, drafts: editing?.drafts ?? {},
                              controller: checked || !next[other] ? name : other });
                            setFlashError(null);
                          }} />
                      </label>
                      <button type="button" data-xpi-bank={config.name} aria-pressed={selected}
                        onClick={() => selectController(name)}
                        className="flex flex-1 items-center gap-2 py-2 pr-1">
                        <span className="font-semibold">{xpiWindowLabel(config.name)}</span>
                        <span className="font-mono text-[11px]">{hex32(config.flashBase)}</span>
                        <span className="ml-auto text-[11px]">{!enabled[name] ? (en ? 'Disabled' : '未启用')
                          : custom ? tr('自定义参数') : tr('默认参数')}</span>
                      </button>
                    </div>
                  );
                })}
                {hybrid && (
                  <p className="col-span-2 text-[11px] text-oz-secondary">
                    {en ? 'Both windows share XPI0 settings. Use only one window per image.'
                      : '两个地址窗口共享 XPI0 参数。每次烧录的镜像只能使用其中一个窗口。'}
                  </p>
                )}
                {!enabled.xpi0 && !enabled.xpi1 && (
                  <p role="alert" className="col-span-2 text-[11px] text-oz-danger-text">
                    {en ? 'Select at least one XPI window.' : '请至少勾选一个 XPI 地址窗口。'}
                  </p>
                )}
              </div>
            )}
          />
        )}

        {selectedBoard && (
          <div data-board-details className="rounded border border-oz-border bg-oz-panel px-3 py-2 text-xs space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono font-medium">{selectedBoard.name} · {selectedBoard.processor ?? selectedBoard.core} · AP{selectedBoard.ap}</span>
              <span className="text-[11px] text-oz-muted">{en ? 'Built-in Flash' : '内置 Flash 算法'}</span>
            </div>
            {selectedBoard.banks.map(b => (
              <div key={b.name + b.start} className="flex justify-between gap-2 font-mono text-[11px] text-oz-secondary">
                <span className="truncate" title={b.name}>{b.name}</span>
                <span className="shrink-0">{hex32(b.start)} · {flashSize(b.size! / 1024)}</span>
              </div>
            ))}
          </div>
        )}

        {/* Board summary strip */}
        {activeTarget?.category === 'board' && !configurable && bank && (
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

        {wch && status && (
          <div role="status" data-wch-status={status.reason} className="text-xs text-oz-secondary">
            {wch.parts ? <>
              {en ? 'Select the exact part and core' : '请选择具体料号和内核'}
              {wchCatalog.filter(row => wch.parts?.includes(row.id)).map(row =>
                <button key={row.id} type="button" data-wch-part={row.id} className="ml-2 underline"
                  onClick={() => { setQuery(row.name); setFamily(row.family); setSelectedId(row.id); }}>
                  {row.name} {row.core}
                </button>)}
            </> : wch.debugOnly ? (en ? 'Experimental · Connect and halt only · RAM and Flash downloads unavailable'
              : '实验性 · 仅支持连接并暂停调试，暂不支持 RAM 和 Flash 下载') : wch.shared ? (en ? 'Experimental · Connect and halt · Downloads require the other hart halted'
              : '实验性 · 连接并暂停 · 下载前需另一核已暂停') : wch.isp?.local && !import.meta.env.WCH_ISP_DRIVERS.includes(wch.isp.driver) ? (en ? 'Experimental · Connect and halt · RAM · Flash requires a local ISP build'
              : '实验性 · 连接并暂停 · RAM 下载 · Flash 需本地构建 ISP 加载器') : wchProfile(wch.id) ? (en ? 'Experimental · Connect and halt · RAM and Code Flash after identity check'
              : '实验性 · 连接并暂停 · 核验身份后可下载 RAM 和程序 Flash') : <>
            {wch.scope === 'group' && (en ? 'Series listing · ' : '系列条目 · ')}
            {wch.wire === 'both' ? 'SDI / RVSWD' : wch.wire} {({
              'identity-required': '',
              'unknown-wire': en ? 'Debug interface unconfirmed.' : '调试接口待核实。',
              'probe-unknown': en ? 'Probe capabilities unknown.' : '尚未获取探针能力。',
              'missing-link': en ? 'No matching probe interface and clock.' : '探针未提供匹配的接口和时钟。',
              'missing-profile': en ? 'Probe interface available. Target profile incomplete.' : '探针接口可用，目标档案尚不完整。',
            })[status.reason]}
            {en ? ' Catalog only. Debug and download unavailable.' : ' 仅供查阅，暂不支持调试和下载。'}</>}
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
            <Button variant="accent" disabled={pending || !activeTarget || (!!wch && !wchProfile(wch.id)) || (!enabled.xpi0 && !enabled.xpi1)} onClick={() => confirm()}>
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
  onChange: (id: string) => boolean | void;
}) {
  const tr = useWorkspaceText();
  const { locale } = useI18n();
  const en = locale === 'en-US';
  const [open, setOpen] = useState(false);
  const current = supportedTarget(value);
  const banks = current ? targetProfile(current.id).xpiBanks : undefined;
  const saved = useSessionStore(s => s.xpiFlashOverrides);
  const overrides = saved[current?.id ?? ''] ?? {};
  const dual = banks?.length === 2;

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
              {current.vendor === 'HPMicro' && banks?.map(bank => {
                if (bank.name !== 'xpi0' && bank.name !== 'xpi1' && bank.name !== 'xpi0_hybrid') return null;
                const selected = overrides.enabled ?? defaultXpiWindows(banks);
                if (dual && selected !== 'both' && selected !== bank.name) return null;
                const override = overrides[bank.name === 'xpi0_hybrid' ? 'xpi0' : bank.name];
                const { header, opt0, opt1 } = override ?? bank;
                return (
                  <div key={bank.name} className="flex flex-wrap items-center gap-2 text-[11px] text-oz-muted">
                    <span className="font-mono">
                      {xpiWindowLabel(bank.name)} · {hex32(bank.flashBase)}
                      {dual && (en ? ' · Probe when used' : ' · 按需探测')}
                    </span>
                    <span className="text-oz-secondary">{formatXpiSummary(header, opt0, opt1, en)}</span>
                    <span className="font-mono text-oz-faint">
                      {hex32(header)} / {hexShort(opt0)} / {hexShort(opt1)}
                    </span>
                    {override && <Badge tone="accent">{tr('自定义参数')}</Badge>}
                  </div>
                );
              })}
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
  onChange: (id: string) => boolean | void;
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
        className="w-[240px] max-[640px]:w-[calc(100%-232px)] min-[1720px]:w-[268px] disabled:opacity-100 disabled:text-oz-secondary"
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
