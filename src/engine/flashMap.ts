// SPDX-License-Identifier: BSD-3-Clause
import { runWebPlan } from './webPlan';
import type { TauriInternalsLike } from './probeTypes';

export interface FlashPiece { bank: number; input: number; offset: number; length: number }

// Both paths call probex_core::flash_map::plan. Only addresses cross this boundary.
export async function planFlash(windows: number[][], spans: number[][]): Promise<FlashPiece[]> {
  const native = (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
  if (native?.invoke) return native.invoke<FlashPiece[]>('plan_flash', { windows, spans });
  return runWebPlan<FlashPiece[]>('plan_flash', { windows, spans });
}
