// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyArmExceptionReturn } from '../src/engine/stackUnwinder';

test('only classic basic Cortex-M exception frames are parsed generically', () => {
  assert.equal(classifyArmExceptionReturn(0xfffffff1), 'basic');
  assert.equal(classifyArmExceptionReturn(0xfffffff9), 'basic');
  assert.equal(classifyArmExceptionReturn(0xfffffffd), 'basic');
  assert.equal(classifyArmExceptionReturn(0xffffffe1), 'extended-fpu');
  assert.equal(classifyArmExceptionReturn(0xffffffed), 'extended-fpu');
  assert.equal(classifyArmExceptionReturn(0xffffffb1), 'unsupported'); // ARMv8-M security bit form
  assert.equal(classifyArmExceptionReturn(0x12345679), 'not-exception');
});
