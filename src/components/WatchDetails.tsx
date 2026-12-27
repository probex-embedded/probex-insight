// SPDX-License-Identifier: BSD-3-Clause
import { useTargetEdit } from './useTargetEdit';
import { asyncCallback } from '../engine/asyncCallback';
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import React, { useState } from 'react';
import {
  arrayPage,
  arrayValues,
  displayValue,
  encodeField,
  ramRange,
  type DisplayFormat,
} from '../engine/inspection';
import { scalarType } from '../engine/watchTypes';
import { useWorkspaceText } from '../i18n';
import type { ScalarArray, WatchChildField } from '../types/debugger';
import { InlineEdit, TextButton } from '../ui';

type Reader = (address: number, length: number) => Promise<Uint8Array | undefined>;
type Inspect = { address: number; chip: string; read: Reader; jump: (address: number) => void };
const hex = (n: number) => '0x' + n.toString(16).padStart(8, '0');

export function PointerPreview({ address, chip, read, jump, path = [] }: Inspect & { path?: number[] }) {
  const tr = useWorkspaceText();
  const [result, setResult] = useState<number | '…' | '不可用' | '读取失败'>();
  if (path.includes(address)) return <span title={hex(address)}>{tr('循环引用')}</span>;
  if (!address || address % 4 || !ramRange(chip, address, 4)) return null;
  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-oz-accent-text">
      <TextButton
        type="button"
        aria-expanded={result !== undefined}
        title={tr('按地址读取 32 位值') + ' ' + hex(address)}
        disabled={result === '…'}
        onClick={asyncCallback(async () => {
          if (result !== undefined) return setResult(undefined);
          setResult('…');
          try {
            const bytes = await read(address, 4);
            setResult(bytes ? new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true) : '不可用');
          } catch {
            setResult('读取失败');
          }
        })}
        className="hover:underline cursor-pointer"
      >
        {result === undefined ? (
          <>
            <ChevronRight className="inline size-3" />
            *p
          </>
        ) : (
          <>
            <ChevronDown className="inline size-3" />
            {typeof result === 'number' ? hex(result) : result === '…' ? result : tr(result)}
          </>
        )}
      </TextButton>
      <TextButton
        type="button"
        title={tr('定位指针目标') + ' ' + hex(address)}
        onClick={() => jump(address)}
        className="hover:underline cursor-pointer"
      >
        <ArrowUpRight className="size-3" />
      </TextButton>
      {typeof result === 'number' && path.length < 5 && (
        <PointerPreview address={result} path={[...path, address]} chip={chip} read={read} jump={jump} />
      )}
    </span>
  );
}

export function ArrayPreview({
  address,
  chip,
  read,
  jump,
  array,
  format,
  pin,
}: Inspect & {
  array: ScalarArray;
  format: DisplayFormat;
  pin?: (index: number, addr: number, value: number) => React.ReactNode;
}) {
  const tr = useWorkspaceText();
  const [page, setPage] = useState<{ start: number; values: number[] }>();
  const [status, setStatus] = useState<'读取中' | '超出 RAM 范围' | '不可用' | '读取失败'>();
  const busy = status === '读取中';
  const load = async (start: number) => {
    const range = arrayPage(address, array, start);
    if (!range || !ramRange(chip, range.address, range.length)) return setStatus('超出 RAM 范围');
    setStatus('读取中');
    try {
      const data = await read(range.address, range.length);
      if (!data) return setStatus('不可用');
      setPage({ start, values: arrayValues(data, array) });
      setStatus(undefined);
    } catch {
      setStatus('读取失败');
    }
  };
  const started = React.useRef(false);
  React.useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load(0);
  }, []);
  const type = scalarType(array.kind, array.stride) ?? 'u32';
  return (
    <div className="px-2 py-1 text-[11px]">
      <div className="flex items-center gap-2 text-oz-accent-text [&>button:disabled]:opacity-40">
        {page && (
          <>
            <TextButton type="button" disabled={busy || !page.start} onClick={asyncCallback(() => load(page.start - 16))}>
              {tr('上一页')}
            </TextButton>
            <span>
              {page.start}–{page.start + page.values.length - 1}
            </span>
            <TextButton
              type="button"
              disabled={busy || page.start + 16 >= array.count}
              onClick={asyncCallback(() => load(page.start + 16))}
            >
              {tr('下一页')}
            </TextButton>
          </>
        )}
        <span className="text-oz-muted">{status && tr(status)}</span>
      </div>
      {page && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-x-3">
          {page.values.map((v, i) => {
            const index = i + page.start,
              addr = address + index * array.stride;
            return (
              <div key={index} className="flex gap-1 items-center justify-between min-w-0">
                <TextButton
                  type="button"
                  data-array-index={index}
                  title={hex(addr)}
                  onClick={() => jump(addr)}
                  className="text-left hover:text-oz-accent-text truncate py-0.5"
                >
                  <span className="text-oz-muted">[{index}] </span>
                  {displayValue(v, type, format)}
                </TextButton>
                {pin?.(index, addr, v)}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function FieldValue({
  field,
  format,
  edit,
}: {
  field: WatchChildField;
  format: DisplayFormat;
  edit?: (text: string) => void;
}) {
  const tr = useWorkspaceText();
  const [draft, setDraft] = useTargetEdit<string | undefined>(undefined);
  const type = scalarType(field.kind, field.byteSize);
  const value = type
    ? displayValue(field.rawValue, type, format, field.valueText, field.bits, field.bitsHigh)
    : field.valueText;
  if (draft !== undefined && edit) {
    const valid = !!encodeField(draft, field.kind, field.byteSize);
    return (
      <InlineEdit
        autoFocus
        aria-label={tr('编辑') + ' ' + field.name}
        value={draft}
        aria-invalid={!valid}
        onChange={(e) => setDraft(e.target.value)}
        title={tr('Enter 写入并回读，Esc 或失焦取消')}
        onBlur={() => setDraft(undefined)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setDraft(undefined);
          if (e.key === 'Enter' && valid && !e.repeat) {
            setDraft(undefined);
            edit(draft);
          }
        }}
      />
    );
  }
  return (
    <TextButton
      type="button"
      data-watch-field={field.name}
      disabled={!edit || !encodeField('0', field.kind, field.byteSize)}
      title={
        (field.changed ? tr('上次') + ' ' + field.previousText : field.typeName) +
        (edit ? ' ' + tr('· 点击编辑') : '')
      }
      onClick={() => setDraft(field.valueText)}
      className={
        field.changed ? 'text-oz-warning-text bg-oz-warning-soft' : 'enabled:hover:text-oz-accent-text'
      }
    >
      {value}
    </TextButton>
  );
}
