// SPDX-License-Identifier: BSD-3-Clause
import { prepareWebCortex } from './webCortex';

export type SwoPlanner = 'plan_swo' | 'parse_swo_rates' | 'plan_swo_target_baud' |
  'swo_trace_gate' | 'plan_swo_target' | 'restore_swo_field';
type Planner = 'plan_flash' | 'describe_ap_fault' | SwoPlanner;
type Exports = Record<Planner, () => void> & {
  memory: WebAssembly.Memory;
  reserve_input(length: number): number;
};

type PlanResult = { Ok: unknown } | { Err: string };
let planner: ReturnType<typeof createPlanner> | undefined;

async function createPlanner() {
  let result: PlanResult | undefined;
  const unavailable = () => { throw Error('Unexpected target access during planning'); };
  const instance = await WebAssembly.instantiate(await prepareWebCortex(false), { env: {
    exchange: unavailable, query: unavailable, cancelled: () => 0, wait_ms: unavailable, now_ms: () => performance.now(),
    notify(ptr: number, length: number) {
      result = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, length)));
    },
  } });
  const wasm = instance.exports as unknown as Exports;
  // The module has one input buffer. Keep reserve, call and notification synchronous.
  return (name: Planner, input: unknown) => {
    if (typeof wasm[name] !== 'function') throw Error('Missing ' + name + ' in probex-cortex.wasm');
    const bytes = new TextEncoder().encode(JSON.stringify(input));
    const ptr = wasm.reserve_input(bytes.length);
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
    result = undefined;
    wasm[name]();
    return result as PlanResult | undefined;
  };
}

export async function runWebPlan<T>(name: Planner, input: unknown): Promise<T> {
  const run = await (planner ??= createPlanner().catch(error => {
    planner = undefined;
    throw error;
  }));
  const result = run(name, input);
  if (!result) throw Error('Missing ' + name + ' result');
  if ('Err' in result) throw Error(result.Err);
  return result.Ok as T;
}
