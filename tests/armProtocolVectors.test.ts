// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  buildArmCoreRegBatchPayload,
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
