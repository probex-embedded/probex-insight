// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { SwoPlanRequest } from '../src/engine/swoPlan';

// Session tests run before WASM is built. Real rate decisions are covered in webCortex.test.ts.
export function mockSwoPlanner(t: TestContext) {
  const key = '__TAURI_INTERNALS__';
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  });
  Object.defineProperty(globalThis, key, { configurable: true, value: {
    async invoke(command: string, { request }: { request: SwoPlanRequest }) {
      assert.equal(command, 'plan_swo');
      assert.equal(request.trace_clock_hz, undefined);
      assert.equal(request.max_divisor, undefined);
      if (request.requested_baud > request.max_baud) throw Error('SWO baud exceeds probe maximum');
      return { requested_baud: request.requested_baud, actual_baud: request.actual_baud ?? null,
        divisor: null, target_baud: null };
    },
  } });
}
