// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { unwindHardwareCallStack } from '../src/engine/stackUnwinder';
import { goalAddresses } from '../src/engine/mcpGoal';
import { findArmStoreWriter } from '../src/engine/armStoreEvidence';
import type { ParsedElfImage } from '../src/types/debugger';
import {
  ARM_EXTENDED_INTEGRITY_SIGNATURE,
  ARM_BASIC_INTEGRITY_SIGNATURE,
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
  view.setUint32(0, ARM_BASIC_INTEGRITY_SIGNATURE, true);
  const xpsr = 0x28 + 0x1c;
  view.setUint32(xpsr, 1 << 9, true);
  const layout = armExceptionFrameLayout(0xffffffdd, secured, stack);
  assert.ok(layout);
  assert.equal(layout.stateOffset, 0x28);
  assert.equal(layout.pcOffset, 0x40);
  assert.equal(layout.frameSize, 0x4c);
  assert.equal(layout.integritySignature, ARM_BASIC_INTEGRITY_SIGNATURE);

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
  securedView.setUint32(0x20, ARM_BASIC_INTEGRITY_SIGNATURE, true);
  securedView.setUint32(0x5c, 0x0800_3333, true);
  securedView.setUint32(0x60, 0x0800_4444, true);
  const secureFrame = parseArmRtosTaskFrame(secured, true);
  assert.ok(secureFrame);
  assert.equal(secureFrame.pc, 0x0800_4444);
  assert.equal(secureFrame.lr, 0x0800_3333);
  assert.equal(secureFrame.nextSpOffset, 0x68);
  assert.equal(secureFrame.securityState, 'secure');

  securedView.setUint32(0x20, ARM_EXTENDED_INTEGRITY_SIGNATURE, true);
  assert.notEqual(parseArmRtosTaskFrame(secured, true)?.securityState, 'non-secure');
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
  view.setUint32(0x38, 0x08000044, true); // S-register bits coinciding with executable memory
  assert.equal(parseArmRtosTaskFrame(frame.subarray(0, 0x70), false), null);
  assert.equal(parseArmRtosTaskFrame(frame.subarray(0, 0x70), false, pc => pc === 0x08000044), null);
  const parsed = parseArmRtosTaskFrame(frame, false);
  assert.ok(parsed);
  assert.equal(parsed.registers.r0, 1);
  assert.equal(parsed.lr, 0x08000011);
  assert.equal(parsed.pc, 0x08000022);
  assert.equal(parsed.nextSpOffset, 0x64 + 0x20 + 0x48);
});


test('RTOS frame parser falls back to another port layout when EXC_RETURN-like R0 is not executable', () => {
  const frame = new Uint8Array(0x80);
  const view = new DataView(frame.buffer);
  // Baseline R4-R11 layout: R0 at 0x20 coincidentally resembles EXC_RETURN.
  view.setUint32(0x20, 0xfffffffd, true);
  view.setUint32(0x38, 0x0800_2222, true);
  const parsed = parseArmRtosTaskFrame(frame, false, (address) => address === 0x0800_2222);
  assert.ok(parsed);
  assert.equal(parsed.pc, 0x0800_2222);
  assert.equal(parsed.nextSpOffset, 0x40);
});


test('ARM store evidence matches the preceding store instruction and watched address', () => {
  const elf = {
    instructions: [
      { address: 0x0800_0100, size: 4, mnemonic: 'str.w', operands: 'r0, [r1, #4]', bytes: Uint8Array.of(0x41, 0xf8, 0x04, 0x00), bytesHex: '41f80400' },
      { address: 0x0800_0200, size: 2, mnemonic: 'strb', operands: 'r0, [r1]', bytes: Uint8Array.of(0x08, 0x70), bytesHex: '0870' },
      { address: 0x0800_0300, size: 2, mnemonic: 'push', operands: '{r4-r7, lr}', bytes: Uint8Array.of(0xf4, 0xb5), bytesHex: 'f4b5' },
    ],
  } as unknown as Parameters<typeof findArmStoreWriter>[0];
  const registers = { R0: 0x11, R1: 0x2000_0000, SP: 0x2000_0fec };
  const str = findArmStoreWriter(elf, registers, 0x0800_0104, 0x2000_0004, 4);
  assert.equal(str?.pc, 0x0800_0100);
  assert.equal(str?.width, 4);
  assert.equal(str?.opcode, 0x0004_f841);
  assert.equal(findArmStoreWriter(elf, registers, 0x0800_0104, 0x2000_0000, 4), undefined);
  const strb = findArmStoreWriter(elf, registers, 0x0800_0202, 0x2000_0000, 1);
  assert.equal(strb?.pc, 0x0800_0200);
  assert.equal(strb?.width, 1);
  const push = findArmStoreWriter(elf, registers, 0x0800_0302, 0x2000_0fec, 4);
  assert.equal(push?.pc, 0x0800_0300);
  assert.equal(push?.width, 4);
});

test('rejects invalid EXC_RETURN and incomplete or mismatched frame state', () => {
  assert.equal(classifyArmExceptionReturn(0xffffffff, secured), 'unsupported');
  assert.equal(armExceptionFrameLayout(0xffffffed, classic, new Uint8Array(32)), null);
  const stack = new Uint8Array(0x90);
  const view = new DataView(stack.buffer);
  view.setUint32(0, ARM_BASIC_INTEGRITY_SIGNATURE, true);
  assert.equal(armExceptionFrameLayout(0xfffffffc, secured, stack)?.pcOffset, 0x40);
  assert.equal(armExceptionFrameLayout(0xffffffcd, secured, stack), null);
  view.setUint32(0, ARM_EXTENDED_INTEGRITY_SIGNATURE, true);
  assert.equal(armExceptionFrameLayout(0xffffffcd, secured, stack)?.frameSize, 0x90);
});

test('writer evidence uses post-store registers and rejects ambiguous predecessors', () => {
  const regs = { R1: 0x20000010, R2: 4 };
  const writer = (operands: string, address: number, copies = 1, pc = 0x104) => {
    const inst = { address: 0x100, size: 4, mnemonic: 'str.w', operands, bytes: new Uint8Array(4) };
    return findArmStoreWriter({ instructions: Array(copies).fill(inst) } as ParsedElfImage, regs, pc, address, 4);
  };
  assert.equal(writer('r0, [r1, #4]!', 0x20000010)?.address, 0x20000010);
  assert.equal(writer('r0, [r1], #4', 0x2000000c)?.address, 0x2000000c);
  assert.equal(writer('r0, [r1, r2, lsl #2]', 0x20000020)?.address, 0x20000020);
  assert.equal(writer('r0, [r1]', 0x20000010, 2), undefined);
  assert.equal(writer('r0, [r1]', 0x20000010, 1, 0x100), undefined);
});
