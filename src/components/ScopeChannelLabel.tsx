// SPDX-License-Identifier: BSD-3-Clause
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Pencil } from 'lucide-react';
import { setChannelDisplay } from '../controllers/scopeSampling';
import { aliasLength, unitLength, validScopeBounds } from '../engine/scopeDisplay';
import { useWorkspaceText } from '../i18n';
import { useFirmwareStore } from '../stores';
import type { WatchVariable } from '../types/debugger';
import { Button, Dialog, Input, TextButton } from '../ui';

const empty = { alias: '', unit: '', yMin: '', yMax: '' };

function bound(value: string) {
  const text = value.trim();
  if (!text) return undefined;
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
}

function ChannelDialog({ watch, dismiss }: { watch: WatchVariable; dismiss: () => void }) {
  const tr = useWorkspaceText();
  // New samples update the watch while this form is open. Keep the user's draft.
  const [draft, setDraft] = useState(() => ({
    alias: watch.alias ?? '', unit: watch.unit ?? '',
    yMin: watch.yMin?.toString() ?? '', yMax: watch.yMax?.toString() ?? '',
  }));
  const yMin = bound(draft.yMin);
  const yMax = bound(draft.yMax);
  const valid = validScopeBounds(yMin, yMax);
  const field = (key: keyof typeof draft, label: string, placeholder: string, maxLength?: number) => (
    <label className="flex flex-col gap-1 min-w-0">
      {label}
      <Input value={draft[key]} placeholder={placeholder} maxLength={maxLength}
        aria-invalid={(key === 'yMin' || key === 'yMax') && !valid} className="w-full min-w-0 aria-invalid:border-oz-danger"
        onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
    </label>
  );
  return (
    <Dialog title={tr('通道显示设置')} onDismiss={dismiss}>
      <form onSubmit={event => {
        event.preventDefault();
        if (!valid) return;
        setChannelDisplay(watch.id, { alias: draft.alias, unit: draft.unit, yMin, yMax });
        dismiss();
      }}>
        <div className="flex items-center gap-2 text-oz-secondary font-mono mb-3">
          <span className="truncate" title={watch.name}>{watch.name}</span>
          <span className="shrink-0 text-oz-muted">0x{(watch.address >>> 0).toString(16).padStart(8, '0')}</span>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {field('alias', tr('变量别名'), watch.name, aliasLength)}
          {field('unit', tr('显示单位'), 'V, °C, rpm', unitLength)}
          {field('yMin', tr('Y 轴下限'), tr('自动'))}
          {field('yMax', tr('Y 轴上限'), tr('自动'))}
        </div>
        <div className="mt-3 text-oz-muted leading-5">
          <p>{tr('Y 轴范围留空时自动调整。单位仅作标注，不换算数值。')}</p>
          <p>{tr('共用 Y 轴时显示所有已绘制通道的范围并集。')}</p>
        </div>
        <div role="alert" className="min-h-6 text-oz-danger-text">
          {!valid && tr('请输入有效数字，且下限须小于上限。')}
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" className="mr-auto" onClick={() => setDraft(empty)}>{tr('重置')}</Button>
          <Button onClick={dismiss}>{tr('取消')}</Button>
          <Button variant="primary" type="submit" disabled={!valid}>{tr('应用设置')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function ScopeChannelLabel({ watch, showSymbol }: { watch: WatchVariable; showSymbol?: boolean }) {
  const [editing, setEditing] = useState(false);
  const tr = useWorkspaceText();
  const offline = useFirmwareStore(s => !!s.offlineCrashDump);
  if (offline) return <span className="truncate">{watch.name}</span>;
  const title = [tr('通道显示设置'), watch.alias, watch.name].filter(Boolean).join(' · ');
  return (
    <>
      <TextButton className={`inline-flex min-w-0 items-center gap-1 hover:text-oz-accent-text ${showSymbol ? '' : 'w-[16ch] justify-between'}`}
        title={title} aria-label={title} aria-haspopup="dialog" onClick={() => setEditing(true)}>
        <span className="max-w-[20ch] truncate">
          {watch.alias ?? watch.name}
          {showSymbol && watch.alias && <span className="text-oz-muted"> ({watch.name})</span>}
        </span>
        <Pencil className="size-3 shrink-0 text-oz-muted" />
      </TextButton>
      {editing && createPortal(<ChannelDialog watch={watch} dismiss={() => setEditing(false)} />, document.body)}
    </>
  );
}

// Keep the next channel and the table actions stationary when a value changes
// sign or a unit is added. Preserve the number if the unit needs truncation.
export function ScopeReadout({ value, unit, legend }: { value: number; unit?: string; legend?: boolean }) {
  const number = Number.isFinite(value) ? value.toFixed(legend ? 2 : 3) : '—';
  const label = unit ? number + ' ' + unit : number;
  return (
    <span title={label} className={`inline-flex w-[20ch] items-baseline align-bottom ${legend ? '' : 'justify-end'}`}>
      <span className="shrink-0">{number.length > 15 ? value.toExponential(6) : number}</span>
      {unit && <span className="overflow-hidden text-ellipsis whitespace-pre">{' ' + unit}</span>}
    </span>
  );
}
