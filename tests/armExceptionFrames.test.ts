// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { unwindHardwareCallStack } from '../src/engine/stackUnwinder';
import { goalAddresses } from '../src/engine/mcpGoal';
import type { ParsedElfImage } from '../src/types/debugger';
import {
  ARM_NONSECURE_INTEGRITY_SIGNATURE,
  ARM_SECURE_INTEGRITY_SIGNATURE,
  armExceptionFrameLayout,
  classifyArmExceptionReturn,
  parseArmRtosTaskFrame,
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


test('parses FreeRTOS Cortex-M task frames including TrustZone security state', () => {
  const classic = new Uint8Array(0x70);
  const classicView = new DataView(classic.buffer);
  classicView.setUint32(0x00, 0x0404_0404, true);
  classicView.setUint32(0x1c, 0x0b0b_0b0b, true);
  classicView.setUint32(0x20, 0x0000_0007, true);
  classicView.setUint32(0x3c, 1 << 9, true);
  classicView.setUint32(0x34, 0x0800_1111, true);
  classicView.setUint32(0x38, 0x0800_2222, true);
  const plain = parseArmRtosTaskFrame(classic, false);
  assert.ok(plain);
  assert.equal(plain.pc, 0x0800_2222);
  assert.equal(plain.lr, 0x0800_1111);
  assert.equal(plain.nextSpOffset, 0x44);
  assert.equal(plain.securityState, undefined);
  assert.equal(plain.registers.r0, 7);
  assert.equal(plain.registers.r4, 0x0404_0404);
  assert.equal(plain.registers.r11, 0x0b0b_0b0b);

  const secured = new Uint8Array(0x70);
  const securedView = new DataView(secured.buffer);
  securedView.setUint32(0x40, ARM_SECURE_INTEGRITY_SIGNATURE, true);
  securedView.setUint32(0x5c, 0x0800_3333, true);
  securedView.setUint32(0x60, 0x0800_4444, true);
  const secureFrame = parseArmRtosTaskFrame(secured, true);
  assert.ok(secureFrame);
  assert.equal(secureFrame.pc, 0x0800_4444);
  assert.equal(secureFrame.lr, 0x0800_3333);
  assert.equal(secureFrame.nextSpOffset, 0x68);
  assert.equal(secureFrame.securityState, 'secure');

  securedView.setUint32(0x40, ARM_NONSECURE_INTEGRITY_SIGNATURE, true);
  assert.equal(parseArmRtosTaskFrame(secured, true)?.securityState, 'non-secure');
});


test('ARM MCP function goals normalize the Thumb bit from ELF symbol values', () => {
  const elf = {
    header: { architecture: 'ARM_CORTEX_M' },
    symbols: [{ name: 'main', type: 'FUNC', sectionIndex: 1, value: 0x0800_0101 }],
  } as unknown as Parameters<typeof goalAddresses>[0];
  assert.deepEqual([...goalAddresses(elf, 'function', 'main') ?? []], [0x0800_0100]);
});


test('parses FreeRTOS ARM_CM4F saved R14 and extended FP task frames', () => {
  // 0x24-byte saved register block (R4-R11 + EXC_RETURN) + 0x40 S16-S31
  // + hardware extended frame at 0x64; basic context remains at frame base.
  const frame = new Uint8Array(0x120);
  const view = new DataView(frame.buffer);
  view.setUint32(0x20, 0xffffffed, true); // EXC_RETURN: extended FP frame
  view.setUint32(0x64 + 0x00, 0x00000001, true); // R0
  view.setUint32(0x64 + 0x14, 0x08000011, true); // LR
  view.setUint32(0x64 + 0x18, 0x08000022, true); // PC
  const parsed = parseArmRtosTaskFrame(frame, false);
  assert.ok(parsed);
  assert.equal(parsed.registers.r0, 1);
  assert.equal(parsed.lr, 0x08000011);
  assert.equal(parsed.pc, 0x08000022);
  assert.equal(parsed.nextSpOffset, 0x64 + 0x20 + 0x48);
});
