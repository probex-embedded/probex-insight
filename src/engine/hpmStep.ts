// SPDX-License-Identifier: BSD-3-Clause
import { webStepPlan } from './webStepPlan';

// Keep raw SBA reads for programming/verification separate from debugger reads.
const overlays = new WeakMap<object, (address: number, data: Uint8Array) => void>();
export function showOriginalCode(client: object, overlay?: (address: number, data: Uint8Array) => void) {
  if (overlay) overlays.set(client, overlay);
  else overlays.delete(client);
}
export function applicationCode(client: object, address: number, data: Uint8Array) {
  overlays.get(client)?.(address, data);
  return data;
}

// The order is shared with rv32::STOP. Use a dedicated instance so a step
// cannot overwrite the debug image worker's buffers.
export const stopRegisters = [
  ...Array.from({ length: 32 }, (_, i) => 0x1000 + i),
  0x7b1, 0x300, 0x301, 0x304, 0x305, 0x341, 0x342, 0x343, 0x344, 0x7b0,
];
export async function planHpmStep(pc: number, original: Uint8Array, regs: number[], andes: boolean) {
  try {
    const invoke = (globalThis as { __TAURI_INTERNALS__?: import('./probeTypes').TauriInternalsLike }).__TAURI_INTERNALS__?.invoke;
    const input = { pc, original: [...original], regs, andes };
    if (invoke) return await invoke<[number, number][] | null>('plan_hpm_step', input);
    return await webStepPlan<[number, number][]>('hpm_step', input);
  } catch {
    return null;
  }
}
