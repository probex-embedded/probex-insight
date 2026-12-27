// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { SwoPlanRequest } from '../src/engine/swoPlan';

// Fixed wire vectors for probes with the same ceiling but different discrete rates.
export const rates50 = Buffer.from('010601011027000080f0fa0200127a0080f0fa02', 'hex');
export const rates20And50 = Buffer.from('010601021027000080f0fa0200127a00002d310180f0fa02', 'hex');

// Session tests run before WASM is built. Real rate decisions are covered in webCortex.test.ts.
export function mockSwoPlanner(t: TestContext) {
  const key = '__TAURI_INTERNALS__';
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  });
  Object.defineProperty(globalThis, key, { configurable: true, value: {
    async invoke(command: string, args: { request: SwoPlanRequest } | { body: number[]; maxBaud: number }) {
      if ('body' in args) {
        assert.equal(command, 'parse_swo_rates');
        assert.equal(args.maxBaud, 50_000_000);
        assert.ok(Array.isArray(args.body));
        const body = Buffer.from(args.body);
        const rates = { min_baud: 10_000, max_baud: 50_000_000, continuous_max_baud: 8_000_000 };
        if (body.equals(rates50)) return { ...rates, discrete_bauds: [50_000_000] };
        if (body.equals(rates20And50)) return { ...rates, discrete_bauds: [20_000_000, 50_000_000] };
        throw Error('Invalid SWO rates response');
      }
      assert.equal(command, 'plan_swo');
      const { request } = args;
      assert.equal(request.trace_clock_hz, undefined);
      assert.equal(request.max_divisor, undefined);
      if (request.requested_baud > request.max_baud) throw Error('SWO baud exceeds probe maximum');
      return { requested_baud: request.requested_baud, actual_baud: request.actual_baud ?? null,
        divisor: null, target_baud: null };
    },
  } });
}
