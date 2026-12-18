// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeSecureFault } from '../src/engine/faultEngine';

test('SecureFault decoding only reports SFAR when SFARVALID is set', () => {
  assert.deepEqual(summarizeSecureFault((1 << 3) | (1 << 6), 0x20004000), {
    codes: ['AUVIOL', 'SFARVALID'], faultAddress: 0x20004000,
    summary: 'SecureFault: AUVIOL, SFARVALID',
  });
  const stale = summarizeSecureFault(1 << 3, 0x20004000);
  assert.equal(stale.faultAddress, undefined);
});
