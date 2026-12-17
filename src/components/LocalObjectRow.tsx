// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { displayValue, ramRange, type DisplayFormat } from '../engine/inspection';
import { readScalar, scalarType } from '../engine/watchTypes';
import { useWorkspaceText } from '../i18n';
import type { DwarfVariableDef } from '../types/debugger';
import { TextButton } from '../ui';
import { ArrayPreview } from './WatchDetails';

interface Props {
  variable: DwarfVariableDef;
  address: number;
  chip: string;
  format: DisplayFormat;
  read?: (address: number, length: number) => Promise<Uint8Array | undefined>;
  jump: (address: number) => void;
}

export function LocalObjectRow({variable, address, chip, format, read, jump}: Props) {
  const tr = useWorkspaceText();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<DataView | '读取中' | '不可用' | '读取失败'>();
  const {array, byteSize, localFields, name, typeName} = variable;
  const allowed = read && ramRange(chip, address, byteSize) &&
    (array ? array.count * array.stride === byteSize : byteSize <= 256 && !!localFields?.length);
  const toggle = async () => {
    if (open) return setOpen(false);
    if (!allowed || !read) return;
    setOpen(true);
    if (array) return;
    setResult('读取中');
    try {
      const data = await read(address, byteSize);
      setResult(data?.byteLength === byteSize ? new DataView(data.buffer, data.byteOffset, byteSize) : '不可用');
    } catch {
      setResult('读取失败');
    }
  };
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <>
      <tr data-local-object={name} className="hover:bg-oz-surface">
        <td className="py-1 px-2" colSpan={2}>
          <TextButton type="button" aria-expanded={open} onClick={asyncCallback(toggle)}
            disabled={!allowed || result === '读取中'} title={tr(array ? '展开数组' : '展开结构体成员')}
            className="flex items-center gap-1 max-w-full hover:text-oz-accent-text">
            <Icon className="size-3 shrink-0" />
            <span className="truncate">{name}</span>
            <span className="text-oz-faint text-[10px] truncate">{typeName}</span>
          </TextButton>
        </td>
        <td colSpan={2} className="px-2 text-right text-oz-muted">
          {allowed ? tr('只读') : tr('不可用')}
        </td>
      </tr>
      {open && allowed && (
        <tr data-local-details={name}>
          <td colSpan={4} className="bg-oz-canvas">
            {array ? <ArrayPreview {...{address, chip, read, jump, array, format}} /> :
              result instanceof DataView ? localFields?.map(({name, kind, byteSize, offset}, index) => {
                const type = scalarType(kind, byteSize);
                if (!type || !Number.isSafeInteger(offset) || offset < 0 || offset + byteSize > result.byteLength) return null;
                const value = readScalar(result, offset, type);
                return (
                  <TextButton key={index} type="button" data-local-field={name} onClick={() => jump(address + offset)}
                    className="flex w-full items-center justify-between gap-2 pl-6 pr-2 py-1 hover:text-oz-accent-text">
                    <span className="truncate">{name}</span>
                    <span className="tabular-nums">{displayValue(value, type, format)}</span>
                  </TextButton>
                );
              }) : <span className="px-2 text-oz-muted">{result && tr(result)}</span>}
          </td>
        </tr>
      )}
    </>
  );
}
