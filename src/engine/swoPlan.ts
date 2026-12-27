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

export async function planSwo(request: SwoPlanRequest): Promise<SwoPlan> {
  const native = (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
  if (!native?.invoke) return runWebPlan<SwoPlan>('plan_swo', request);
  try {
    return await native.invoke<SwoPlan>('plan_swo', { request });
  } catch (error) {
    throw error instanceof Error ? error : Error(String(error));
  }
}
