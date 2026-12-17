// SPDX-License-Identifier: BSD-3-Clause
import type { RegisterInfo, StackFrame } from '../types/debugger';

export function windowTop(current: number, row: number, height: number, viewport: number, count: number) {
  const margin = Math.min(height * 3, Math.max(0, (viewport - height) / 2));
  const offset = row * height - current;
  const move = row >= 0 && (offset < margin || offset + height > viewport - margin);
  const wanted = move ? Math.round(row * height - Math.min(viewport * 0.35, Math.max(0, viewport - height))) : current;
  return Math.max(0, Math.min(wanted, count * height - viewport));
}

// Only PC and SP are guaranteed by the unwinder. Never mix live registers into a caller.
export function callerRegisters(frame: StackFrame): RegisterInfo[] {
  return [frame.address, frame.sp].map((value, i) => ({
    name: i ? 'SP' : 'PC', value, prevValue: value, readOnly: true, changed: false, group: 'core',
  }));
}

export function stopLabel(cause: number | undefined, breakpoint: boolean,
  context?: { notice?: string; cursor?: boolean; irq?: number | null; completed?: boolean }) {
  if (context?.notice) return context.notice;
  if (cause === 2 && breakpoint) return context?.cursor ? '已到达光标' : '断点命中';
  if (cause === 2 && context?.completed) return '单步完成';
  if (cause === 4 && context?.irq != null) return '中断现场 IRQ ' + context.irq;
  switch (cause) {
    case 1: return 'EBREAK';
    case 2: return '硬件触发';
    case 3: return '请求暂停';
    case 4: return '单步完成';
    case 5: return '复位停机';
    default: return null;
  }
}
