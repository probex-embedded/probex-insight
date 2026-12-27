// SPDX-License-Identifier: BSD-3-Clause
import type { TauriInternalsLike } from './probeTypes';
import { runWebPlan } from './webPlan';

// Same schema as probex_core::swo_baud. Omit both clock fields for passive reception.
export interface SwoPlanRequest {
  requested_baud: number;
  max_baud: number;
  actual_baud?: number;
  trace_clock_hz?: number;
  max_divisor?: number;
}

export interface SwoPlan {
  requested_baud: number;
  divisor: number | null;
  target_baud: number | null;
  actual_baud: number | null;
}

export interface SwoRates {
  min_baud: number;
  max_baud: number;
  // Zero denotes a discrete-only receiver.
  continuous_max_baud: number;
  discrete_bauds: number[];
}

async function runSwo<T>(command: 'plan_swo' | 'parse_swo_rates', args: Record<string, unknown>, input: unknown) {
  const native = (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
  if (!native?.invoke) return runWebPlan<T>(command, input);
  try {
    return await native.invoke<T>(command, args);
  } catch (error) {
    throw error instanceof Error ? error : Error(String(error));
  }
}

export function planSwo(request: SwoPlanRequest) {
  return runSwo<SwoPlan>('plan_swo', { request }, request);
}

export function parseSwoRates(bytes: Uint8Array, maxBaud: number) {
  const body = Array.from(bytes);
  return runSwo<SwoRates>('parse_swo_rates', { body, maxBaud }, { body, max_baud: maxBaud });
}
