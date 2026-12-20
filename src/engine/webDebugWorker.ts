// SPDX-License-Identifier: BSD-3-Clause
/// <reference lib="webworker" />
type DebugModule = {
  memory: WebAssembly.Memory;
  reserve_input(size: number): number;
  output(): number;
  index(): number;
  plan(): number;
  unwind(): number;
  evaluate(): number;
};
let moduleInstance: DebugModule;
self.onmessage = async ({data: {seq, op, input}}: MessageEvent<{
  seq: number; op: 'index' | 'plan' | 'unwind' | 'evaluate'; input: unknown;
}>) => {
  try {
    if (op === 'index') {
      const response = await fetch(import.meta.env.BASE_URL + 'probex-debug.wasm', {signal: AbortSignal.timeout(15000)});
      if (!response.ok) throw Error('Web debug module unavailable');
      const {instance} = await WebAssembly.instantiate(await response.arrayBuffer(), {});
      moduleInstance = instance.exports as unknown as DebugModule;
    }
    const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(JSON.stringify(input));
    const ptr = moduleInstance.reserve_input(bytes.length);
    new Uint8Array(moduleInstance.memory.buffer, ptr, bytes.length).set(bytes);
    const size = moduleInstance[op]();
    if (!size) throw Error('Unsupported debug data');
    const result = new Uint8Array(moduleInstance.memory.buffer, moduleInstance.output(), size);
    self.postMessage({seq, value: JSON.parse(new TextDecoder().decode(result))});
  } catch (err) {
    self.postMessage({seq, error: String(err)});
  }
};
export {};
