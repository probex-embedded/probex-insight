// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { unwindHardwareCallStack } from '../src/engine/stackUnwinder';
import type { ParsedElfImage } from '../src/types/debugger';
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

test('TS unwind layout matches shared Rust frame vectors', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/arm-unwind-vectors.json', import.meta.url), 'utf8'),
  );
  for (const key of ['classic', 'trustZone']) {
    const vector = fixture[key];
    const stack = new Uint8Array(vector.frameSize);
    const view = new DataView(stack.buffer);
    if (vector.signature !== undefined) view.setUint32(vector.signatureOffset, vector.signature, true);
    view.setUint32(vector.pcOffset, vector.stackPc, true);
    view.setUint32(vector.lrOffset, vector.stackLr, true);
    view.setUint32(vector.xpsrOffset, 0, true);
    const context: ArmUnwindContext = { armv8m: vector.armv8m, trustZone: vector.trustZone };
    const layout = armExceptionFrameLayout(vector.lr, context, stack);
    assert.ok(layout, key);
    assert.equal(layout.frameSize, vector.frameSize);
    assert.equal(layout.pcOffset, vector.pcOffset);
    assert.equal(layout.lrOffset, vector.lrOffset);

    const elf = {
      header: { architecture: 'ARM_CORTEX_M', elfClass: 32, entryPoint: 0x08000000 },
      sections: [{
        index: 1, name: '.text', flags: 6, addr: 0x08000000, offset: 0,
        size: 0x2000, data: new Uint8Array(0x2000),
      }],
      symbols: [],
      instructions: [],
      dwarfTypes: {},
    } as unknown as ParsedElfImage;
    const frames = unwindHardwareCallStack(
      elf,
      { PC: 0x08000000, SP: 0x20000000, LR: vector.lr },
      0x20000000,
      stack,
      8,
      context,
    );
    assert.ok(frames.length >= 2, key);
    assert.equal(frames[1]?.address, vector.expectedPc);
    assert.equal(frames[1]?.sp, vector.expectedSp);
  }
});
