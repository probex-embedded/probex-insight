// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ARM_SECURE_INTEGRITY_SIGNATURE,
  armExceptionFrameLayout,
  classifyArmExceptionReturn,
  type ArmUnwindContext,
} from '../src/engine/stackUnwinder';

const classic: ArmUnwindContext = { armv8m: false, trustZone: false };
const secured: ArmUnwindContext = { armv8m: true, trustZone: true };

test('classifies only layouts allowed by the target architecture', () => {
  assert.equal(classifyArmExceptionReturn(0xfffffff1, classic), 'basic');
  assert.equal(classifyArmExceptionReturn(0xffffffe9, classic), 'extended-fpu');
  assert.equal(classifyArmExceptionReturn(0xffffffb1, classic), 'unsupported');
  assert.equal(classifyArmExceptionReturn(0xfefefefd, secured), 'fnc-return');
  assert.equal(classifyArmExceptionReturn(0xffffffb1, secured), 'basic');
  assert.equal(classifyArmExceptionReturn(0xffffffdd, secured), 'basic');
  assert.equal(classifyArmExceptionReturn(0xffffffdd, { armv8m: true, trustZone: false }), 'unsupported');
});

test('extended FP frames keep the standard context at the base and add 0x48 bytes', () => {
  const stack = new Uint8Array(0x70);
  const layout = armExceptionFrameLayout(0xffffffe9, classic, stack);
  assert.ok(layout);
  assert.equal(layout.kind, 'extended-fpu');
  assert.equal(layout.pcOffset, 0x18);
  assert.equal(layout.frameSize, 0x68);
  assert.equal(layout.stateOffset, 0);
});

test('TrustZone additional state shifts basic context and honors stack realignment', () => {
  const stack = new Uint8Array(0x60);
  const view = new DataView(stack.buffer);
  view.setUint32(0x20, ARM_SECURE_INTEGRITY_SIGNATURE, true);
  const xpsr = 0x28 + 0x1c;
  view.setUint32(xpsr, 1 << 9, true);
  const layout = armExceptionFrameLayout(0xffffffdd, secured, stack);
  assert.ok(layout);
  assert.equal(layout.stateOffset, 0x28);
  assert.equal(layout.pcOffset, 0x40);
  assert.equal(layout.frameSize, 0x4c);
  assert.equal(layout.integritySignature, ARM_SECURE_INTEGRITY_SIGNATURE);

  const corrupted = new Uint8Array(0x60);
  new DataView(corrupted.buffer).setUint32(0x20, 0xdeadbeef, true);
  assert.equal(armExceptionFrameLayout(0xffffffdd, secured, corrupted), null);
});
