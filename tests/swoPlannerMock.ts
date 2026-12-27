// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { SwoEdit, SwoPlanRequest, SwoSnapshot } from '../src/engine/swoPlan';

// Fixed wire vectors for probes with the same ceiling but different discrete rates.
export const rates50 = Buffer.from('010601011027000080f0fa0200127a0080f0fa02', 'hex');
export const rates20And50 = Buffer.from('010601021027000080f0fa0200127a00002d310180f0fa02', 'hex');

type PlannerArgs =
  | { request: SwoPlanRequest; snapshot?: SwoSnapshot }
  | { body: number[]; maxBaud: number }
  | { demcr: number }
  | { edit: SwoEdit; current: number; retainTrace: boolean };

const edits = [
  { name: 'ITM_TER', address: 0xe0000e00, mask: 1, before: 0, after: 1 },
  { name: 'ITM_TCR', address: 0xe0000e80, mask: 0x10001, before: 0, after: 0x10001 },
];

// Session tests run before WASM is built. Real rate decisions are covered in webCortex.test.ts.
export function mockSwoPlanner(t: TestContext) {
  const key = '__TAURI_INTERNALS__';
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  });
  Object.defineProperty(globalThis, key, { configurable: true, value: {
    async invoke(command: string, args: PlannerArgs) {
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
      if ('demcr' in args) {
        assert.equal(command, 'swo_trace_gate');
        assert.equal(args.demcr, 1 << 24);
        return null;
      }
      if ('edit' in args) {
        assert.equal(command, 'restore_swo_field');
        assert.deepEqual(args.edit, edits.find(edit => edit.address === args.edit.address));
        assert.equal(args.current, args.edit.after);
        assert.equal(args.retainTrace, false);
        return args.edit.before;
      }
      const { request } = args;
      if (request.requested_baud > request.max_baud) throw Error('SWO baud exceeds probe maximum');
      const rate = { requested_baud: request.requested_baud, actual_baud: request.actual_baud ?? null };
      if (request.trace_clock_hz === undefined) {
        assert.equal(command, 'plan_swo');
        assert.equal(request.max_divisor, undefined);
        return { ...rate, divisor: null, target_baud: null };
      }
      assert.equal(request.trace_clock_hz, 72_000_000);
      assert.equal(request.max_divisor, 8192);
      assert.equal(request.requested_baud, 2_000_000);
      assert.ok(request.actual_baud === undefined || request.actual_baud === 2_000_000);
      const baud = { ...rate, divisor: 36, target_baud: 2_000_000 };
      if (command === 'plan_swo' || command === 'plan_swo_target_baud') return baud;
      assert.equal(command, 'plan_swo_target');
      assert.deepEqual(args.snapshot, {
        demcr: 1 << 24, dbg_cr: 0, acpr: 0, sppr: 1, ffcr: 0x102,
        tcr: 0, ter: 0, lsr: 0, devid: 0x800,
      });
      return { baud, edits: structuredClone(edits) };
    },
  } });
}
