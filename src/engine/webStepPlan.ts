// SPDX-License-Identifier: BSD-3-Clause
type Planner = {
  memory: WebAssembly.Memory;
  reserve_input(length: number): number;
  hpm_step(): number;
  arm_context_plan(): number;
  thumb_access(): number;
  thumb_step(): number;
  cortex_probe(): number;
  cortex_pages(): number;
  output(): number;
};
let modulePromise: Promise<Planner> | undefined;
async function load() {
  const response = await fetch((import.meta.env?.BASE_URL ?? '/') + 'probex-debug.wasm');
  if (!response.ok) throw Error('Missing instruction step planner');
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  return instance.exports as unknown as Planner;
}
export async function webStepPlan<T>(op: 'arm_context_plan' | 'hpm_step' | 'thumb_access' | 'thumb_step' | 'cortex_probe' | 'cortex_pages', input: unknown): Promise<T | null> {
  try {
    const wasm = await (modulePromise ??= load());
    const request = new TextEncoder().encode(JSON.stringify(input));
    const ptr = wasm.reserve_input(request.length);
    new Uint8Array(wasm.memory.buffer, ptr, request.length).set(request);
    const n = wasm[op]();
    if (!n) return null;
    const bytes = new Uint8Array(wasm.memory.buffer, wasm.output(), n);
    return JSON.parse(new TextDecoder().decode(bytes)) as T | null;
  } catch {
    // No target mutation has occurred. Old WebViews can still step on the hart.
    modulePromise = undefined;
    return null;
  }
}
