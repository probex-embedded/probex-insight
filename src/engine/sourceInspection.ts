// SPDX-License-Identifier: BSD-3-Clause
import { sizedType, widthOf } from './watchTypes';
import { formatTypedScalar } from './dwarfInfoParser';
import type { EvalResult } from './expressionEvaluator';
import type { StackFrame, WatchVariable, WatchValueType } from '../types/debugger';

export type HoverValue = EvalResult & {
  origin?: string;
  unavailable?: boolean;
  readOnly?: boolean;
  pin?: { name: string; address: number; type: WatchValueType };
};

export const unavailableMessage = {
  noLocation: '无存储位置，可能已优化掉',
  outsideRange: '当前位置不可用',
  incomplete: '快照无法完整求值',
} as const;

export function locationText(
  label: string,
  translate: (key: '入口值' | '计算值' | '常量' | '分片') => string = key => key,
) {
  if (label === 'entry') return translate('入口值');
  if (label === 'computed') return translate('计算值');
  if (label === 'constant') return translate('常量');
  return label === 'pieces' ? translate('分片') : label;
}

// Only form paths from adjacent identifiers. Never evaluate a call or subscript,
// or turn an unsupported member access into a lookup of an unrelated global.
export function memberPath(previous: string | undefined, gap: string, token: string) {
  const operator = gap.trim();
  if (operator === '.' || operator === '->')
    return previous && previous.length + token.length < 255 ? previous + operator + token : undefined;
  return /(?:\.|->)$/.test(operator) ? undefined : token;
}

export function localHover(frame: StackFrame, name: string): HoverValue | null {
  const locals = frame.locals?.filter(v => v.name === name);
  if (locals?.length !== 1) return null;
  const v = locals[0]!;
  const fmt = formatTypedScalar(v.raw, v.typeName, v.byteSize, v.scalarKind, v.bitsHigh);
  const type = sizedType(fmt.watchType,v.byteSize);
  return { ok: true, readOnly: v.readOnly, value: fmt.rawValue, isFloat: fmt.watchType.startsWith('f'), typeName: v.typeName,
    origin: '#' + frame.level + ' ' + frame.functionName + ' · ' + v.locationLabel,
    formatted: fmt.valueText, hex: fmt.hexText, watchType: fmt.watchType, address: v.address,
    pin: !v.readOnly && !frame.level && v.address !== undefined && type
      ? {name, address: v.address, type} : undefined };
}

export function watchedHover(w: WatchVariable, path: string): HoverValue | null {
  const field = path ? w.children?.find(f => f.name === path) : undefined;
  if (path && !field) return null;
  const bits = field ? field.bits : w.bits;
  if (bits === undefined) return null;
  const type = field?.typeName ?? w.typeName ?? w.type;
  const fmt = formatTypedScalar(bits, type, field?.byteSize ?? widthOf(w.type), field?.kind ??
    (w.type.startsWith('f') ? 'float' : w.type.startsWith('i') ? 'int' : w.type === 'hex32' ? 'pointer' : 'uint'),
    field ? field.bitsHigh : w.bitsHigh);
  return { ok: true, value: fmt.rawValue, isFloat: fmt.watchType.startsWith('f'),
    formatted: fmt.valueText, hex: fmt.hexText, watchType: fmt.watchType, typeName: type,
    address: field?.address ?? w.address, origin: 'Watch · 当前停机快照' };
}

export function entryArguments(frame: StackFrame) {
  return frame.locals
    ?.filter((v) => v.isParameter && v.locationLabel === 'entry')
    .map((v) => {
      const { valueText } = formatTypedScalar(v.raw, v.typeName, v.byteSize, v.scalarKind, v.bitsHigh);
      return v.name + '=' + valueText;
    })
    .join(', ');
}
