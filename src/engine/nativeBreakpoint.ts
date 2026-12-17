// SPDX-License-Identifier: BSD-3-Clause
import type { Breakpoint } from '../types/debugger';
import { coreAliases } from './registers';

type Comparison = [string, number, number];
export interface NativeRule {
  address: number;
  hits: number;
  reg: number | null;
  condition: Comparison | null;
  gate: Comparison | null;
}

// Only compile expressions that have identical unsigned semantics in both
// evaluators. All other expressions, including logpoints, stay on the host.
export function compileNativeRule(bp: Breakpoint): NativeRule | undefined {
  const expr = bp.condition?.trim();
  const hit = bp.hitCondition?.trim();
  if (!bp.enabled || bp.temporary || bp.type !== 'HW' || bp.logMessage?.trim() || (!expr && !hit))
    return;
  const rule: NativeRule = { address: bp.address >>> 0, hits: bp.hitCount, reg: null, condition: null, gate: null };
  if (expr) {
    const m = /^(\$?[a-z][a-z0-9]*)\s*(==|!=|>=|<=|>|<)\s*(0x[\da-f]+|\d+)$/i.exec(expr);
    if (!m || +m[3]! > 0xffffffff) return;
    const name = m[1]!.toLowerCase();
    if (name !== '$hit') {
      const raw = name.replace(/^\$/, '');
      const reg = /^x(?:[0-9]|[12]\d|3[01])$/.test(raw) ? +raw.slice(1) : coreAliases.indexOf(raw);
      if (reg < 0) return;
      rule.reg = reg;
    }
    rule.condition = [m[2]!, +m[3]!, 0];
  }
  if (hit) {
    const mod = /^(?:\$?hit\s*)?%\s*(\d+)(?:\s*==\s*(\d+))?$/i.exec(hit);
    const cmp = /^(?:\$?hit\s*)?(==|!=|>=|<=|>|<)\s*(\d+)$/i.exec(hit);
    if (mod && +mod[1]!) rule.gate = ['%', +mod[1]!, +(mod[2] ?? 0)];
    else if (cmp) rule.gate = [cmp[1]!, +cmp[2]!, 0];
    else if (/^\d+$/.test(hit)) rule.gate = ['>=', +hit, 0];
    else return;
    if (rule.gate[1] > 0xffffffff || rule.gate[2] > 0xffffffff) return;
  }
  if (!Number.isSafeInteger(bp.hitCount) || bp.hitCount < 0 || bp.hitCount > 0xffffffff - 65) return;
  return rule;
}
