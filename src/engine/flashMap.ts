// SPDX-License-Identifier: BSD-3-Clause
import { prepareWebCortex } from './webCortex';
import type { TauriInternalsLike } from './probeTypes';

export interface FlashPiece { bank: number; input: number; offset: number; length: number }

// Both paths call probex_core::flash_map::plan. Only addresses cross this boundary.
export async function planFlash(windows: number[][], spans: number[][]): Promise<FlashPiece[]> {
  const native = (globalThis as { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
  if (native?.invoke) return native.invoke<FlashPiece[]>('plan_flash', { windows, spans });
  const module = await prepareWebCortex(false);
  let result: { Ok?: FlashPiece[]; Err?: string } = {};
  const unavailable = () => { throw Error('Unexpected target access during address planning'); };
  const instance = await WebAssembly.instantiate(module, { env: {
    exchange: unavailable, query: unavailable, cancelled: () => 0, wait_ms: unavailable, now_ms: () => performance.now(),
    notify(ptr: number, length: number) {
      result = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, length)));
    },
  } });
  const wasm = instance.exports as unknown as {
    memory: WebAssembly.Memory; reserve_input(length: number): number; plan_flash(): void;
  };
  const request = new TextEncoder().encode(JSON.stringify({ windows, spans }));
  const ptr = wasm.reserve_input(request.length);
  new Uint8Array(wasm.memory.buffer, ptr, request.length).set(request);
  wasm.plan_flash();
  if (!result.Ok) throw Error(result.Err ?? 'Missing Flash plan');
  return result.Ok;
}
