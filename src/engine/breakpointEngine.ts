// SPDX-License-Identifier: BSD-3-Clause
/**
 * Conditional Breakpoint, Hit-Count Gate & Non-Stop Logpoint Engine
 *
 * Evaluates breakpoint rules on every target/simulator hit:
 *  - Condition expression (`if`): full C expression via `evaluateCExpression` + `$hit` counter
 *  - Hit-count gate (`hit`): supports `>= N`, `== N`, `> N`, `% N == 0`, `% N`, or plain `N`
 *  - Non-stop Logpoint (`log`): interpolates `{hit}` and `{<C expr>}` into RTT Console and auto-resumes
 */

import type { Breakpoint } from '../types/debugger';
import { evaluateCExpression, EvalContext, EvalResult } from './expressionEvaluator';

export interface BreakpointHitDecision {
  shouldHalt: boolean;
  nextHitCount: number;
  skippedReason?: 'condition' | 'hit-count' | 'logpoint';
  logLine?: string;
  conditionError?: string;
}

/**
 * Evaluate a hit-count expression against the 1-based `hitCount` of the current pass.
 * Examples:
 *  - "10" or ">= 10"  -> halt on 10th hit and onward
 *  - "== 5"           -> halt only on 5th hit
 *  - "> 3"            -> halt starting on 4th hit
 *  - "% 10" or "% 10 == 0" -> halt every 10th hit
 *  - "% 10 == 3"      -> halt when hitCount % 10 === 3
 */
export function evaluateHitCondition(
  hitCondition: string | undefined,
  hitCount: number
): boolean {
  const raw = (hitCondition ?? '').trim();
  if (!raw) return true;

  // Plain integer: "10" => hitCount >= 10
  if (/^\d+$/.test(raw)) {
    const n = Number.parseInt(raw, 10);
    return n <= 1 ? true : hitCount >= n;
  }

  // Modulo form: "% 5" or "% 5 == 0" or "hit % 5 == 0"
  const modMatch = raw.match(/^(?:\$?hit\s*)?%\s*(\d+)(?:\s*==\s*(\d+))?$/i);
  if (modMatch) {
    const divisor = Number.parseInt(modMatch[1]!, 10);
    const rem = modMatch[2] !== undefined ? Number.parseInt(modMatch[2], 10) : 0;
    if (divisor <= 0) return true;
    return hitCount % divisor === rem;
  }

  // Comparison form: ">= 10", "== 5", "> 3", "<= 2", "hit >= 10"
  const cmpMatch = raw.match(/^(?:\$?hit\s*)?(>=|<=|==|!=|>|<)\s*(\d+)$/i);
  if (cmpMatch) {
    const op = cmpMatch[1];
    const target = Number.parseInt(cmpMatch[2]!, 10);
    switch (op) {
      case '>=':
        return hitCount >= target;
      case '<=':
        return hitCount <= target;
      case '==':
        return hitCount === target;
      case '!=':
        return hitCount !== target;
      case '>':
        return hitCount > target;
      case '<':
        return hitCount < target;
      default:
        return true;
    }
  }

  return true;
}

/**
 * Expand a non-stop Logpoint template such as:
 *   "PID #{hit} rpm={g_motor_rpm} r0={R0}"
 */
export function formatLogpointMessage(
  template: string,
  hitCount: number,
  evalFn: (expr: string) => EvalResult
): string {
  return template.replace(/\{([^}]+)\}/g, (_full, inner: string) => {
    const expr = inner.trim();
    if (!expr) return '';
    if (expr === 'hit' || expr === '$hit') return String(hitCount);
    const res = evalFn(expr);
    if (!res.ok) return `<err:${res.error ?? 'eval'}>`;
    return res.formatted;
  });
}

/**
 * Unified breakpoint rule evaluator called whenever execution reaches a breakpoint address.
 */
export function evaluateBreakpointHit(
  bp: Breakpoint,
  ctx: EvalContext
): BreakpointHitDecision {
  const nextHitCount = bp.hitCount + 1;

  const evalWithHit = (rawExpr: string): EvalResult => {
    const expanded = rawExpr.replace(/\$hit\b/gi, String(nextHitCount));
    return evaluateCExpression(expanded, ctx);
  };

  // 1. Check conditional expression (`if`)
  const cond = bp.condition?.trim();
  if (cond) {
    const condRes = evalWithHit(cond);
    if (!condRes.ok) {
      // Surface syntax/symbol error and halt safely so the engineer notices
      return {
        shouldHalt: true,
        nextHitCount,
        conditionError: condRes.error ?? '条件表达式求值失败',
      };
    }
    if (condRes.value === 0) {
      return {
        shouldHalt: false,
        nextHitCount,
        skippedReason: 'condition',
      };
    }
  }

  // 2. Check hit-count gate (`hit`)
  if (!evaluateHitCondition(bp.hitCondition, nextHitCount)) {
    return {
      shouldHalt: false,
      nextHitCount,
      skippedReason: 'hit-count',
    };
  }

  // 3. Check non-stop Logpoint (`log`)
  const logTpl = bp.logMessage?.trim();
  if (logTpl) {
    const formatted = formatLogpointMessage(logTpl, nextHitCount, evalWithHit);
    const loc = bp.symbolName ?? `0x${(bp.address >>> 0).toString(16).padStart(8, '0')}`;
    return {
      shouldHalt: false,
      nextHitCount,
      skippedReason: 'logpoint',
      logLine: `[Logpoint @ ${loc} #${nextHitCount}] ${formatted}`,
    };
  }

  return {
    shouldHalt: true,
    nextHitCount,
  };
}
