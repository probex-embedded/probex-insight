// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  buildArmCoreRegBatchPayload,
  parseArmNativeDebugResponse,
  parseArmCoreRegBatchResponse,
  buildArmMemReadPayload,
  buildArmMemWritePayload,
} from '../src/engine/protocol/arm';

const vectors = JSON.parse(
  readFileSync(new URL('./fixtures/arm-protocol-vectors.json', import.meta.url), 'utf8'),
);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

test('ARM protocol payloads match the shared firmware vectors', () => {
  const read = vectors.memRead;
  assert.equal(
    hex(buildArmMemReadPayload(read.clockHz, read.address, read.words, read.ap)),
    read.hex,
  );
  const write = vectors.memWrite;
  assert.equal(
    hex(buildArmMemWritePayload(write.clockHz, write.address, Uint8Array.from(write.data), write.ap)),
    write.hex,
  );
  const core = vectors.coreRegRead;
  assert.equal(
    hex(buildArmCoreRegBatchPayload(core.clockHz, [{ kind: 0, selector: core.selector }], core.ap)),
    core.hex,
  );
});

test('Cortex-M batches and debug receipts reject incomplete or unsuccessful operations', () => {
  assert.throws(() => buildArmCoreRegBatchPayload(1_000_000, Array(17).fill({ kind: 0, selector: 0 })));
  assert.throws(() => parseArmCoreRegBatchResponse(Uint8Array.of(2, 0, 1, 2, 3, 4)));
  const reply = new Uint8Array(32);
  reply[0] = 3;
  assert.throws(() => parseArmNativeDebugResponse(reply, 2));
  reply[2] = 1;
  assert.throws(() => parseArmNativeDebugResponse(reply, 3));
});
