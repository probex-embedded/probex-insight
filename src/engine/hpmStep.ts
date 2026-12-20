// SPDX-License-Identifier: BSD-3-Clause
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
type Planner = {
  memory: WebAssembly.Memory;
  reserve_input(length: number): number;
  hpm_step(): number;
  output(): number;
};
let modulePromise: Promise<Planner> | undefined;
async function load() {
  const response = await fetch((import.meta.env?.BASE_URL ?? '/') + 'probex-debug.wasm');
  if (!response.ok) throw Error('Missing RV32 step planner');
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  return instance.exports as unknown as Planner;
}
export async function planHpmStep(pc: number, original: Uint8Array, regs: number[], andes: boolean) {
  try {
    const invoke = (globalThis as { __TAURI_INTERNALS__?: import('./probeTypes').TauriInternalsLike }).__TAURI_INTERNALS__?.invoke;
    const input = { pc, original: [...original], regs, andes };
    if (invoke) return await invoke<[number, number][] | null>('plan_hpm_step', input);
    const wasm = await (modulePromise ??= load());
    const request = new TextEncoder().encode(JSON.stringify(input));
    const ptr = wasm.reserve_input(request.length);
    new Uint8Array(wasm.memory.buffer, ptr, request.length).set(request);
    const n = wasm.hpm_step();
    if (!n) return null;
    const bytes = new Uint8Array(wasm.memory.buffer, wasm.output(), n);
    return JSON.parse(new TextDecoder().decode(bytes)) as [number, number][] | null;
  } catch {
    // No target mutation has occurred. Old WebViews can still step on the hart.
    modulePromise = undefined;
    return null;
  }
}
