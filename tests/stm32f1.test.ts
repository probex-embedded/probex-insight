// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  fetchStm32F1Algorithm,
  planStm32F1Program,
  verifyStm32F103ZET6Identity,
} from '../src/engine/stm32f1Loader';
import { executeFlmStubFunction, parseCmsisFlm } from '../src/engine/flashProgrammer';
import { supportedTarget, supportsFrame, supportsTransport } from '../src/engine/platform';
import { targetProfile } from '../src/engine/targetProfile';
import { ProbeXDebugTransportKind as Link, ProbeXTunnel } from '../src/engine/protocol/frame';
import type { ProbeXSessionClient } from '../src/engine/probexClient';

const profile = targetProfile('stm32f103zet6').cortexM!;

test('STM32F103ZET6 is a qualified SWD target, not a catalog-only ARM entry', () => {
  assert.equal(supportedTarget('stm32f103zet6')?.arch, 'ARM_CORTEX_M');
  assert.equal(supportedTarget('stm32f407vg'), undefined);
  assert.equal(supportsTransport('stm32f103zet6', Link.ArmSwd), true);
  assert.equal(supportsTransport('stm32f103zet6', Link.ArmJtag), false);
  assert.equal(supportsFrame('stm32f103zet6', ProbeXTunnel.ArmCoreSight, 0, new Uint8Array()), true);
  assert.equal(supportsFrame('stm32f103zet6', ProbeXTunnel.RiscvDebug, 0, new Uint8Array()), false);
});

test('plans whole 2 KiB Flash pages and keeps SRAM writes separate', () => {
  const image = new Uint8Array(8);
  image.set([1, 2, 3, 4, 5, 6, 7, 8]);
  const ram = Uint8Array.of(9, 10, 11, 12);
  const plan = planStm32F1Program(profile, [
    { address: 0x0800_07fa, data: image },
    { address: 0x2000_0100, data: ram },
  ]);
  assert.equal(plan.pages.length, 2);
  assert.equal(plan.pages[0]!.address, 0x0800_0000);
  assert.equal(plan.pages[0]!.data.length, 2048);
  assert.equal(plan.pages[0]!.data[0x7fa], 1);
  assert.equal(plan.pages[0]!.data[0x7ff], 6);
  assert.equal(plan.pages[0]!.data[0], 0xff);
  assert.equal(plan.pages[1]!.address, 0x0800_0800);
  assert.equal(plan.pages[1]!.data[0], 7);
  assert.equal(plan.pages[1]!.data[1], 8);
  assert.equal(plan.pages[1]!.data[2], 0xff);
  assert.deepEqual(plan.ram, [{ address: 0x2000_0100, data: ram }]);
});

test('rejects a segment that crosses Flash, overlaps, or lands outside the part', () => {
  assert.throws(() => planStm32F1Program(profile, [
    { address: 0x0807_ff0, data: new Uint8Array(0x20) },
  ]), /outside/);
  assert.throws(() => planStm32F1Program(profile, [
    { address: 0x0800_0000, data: new Uint8Array(4) },
    { address: 0x0800_0002, data: new Uint8Array(4) },
  ]), /Overlapping/);
  assert.throws(() => planStm32F1Program(profile, [
    { address: 0x1fff_f000, data: new Uint8Array(4) },
  ]), /outside/);
});

test('checks the attached MCU identity and exact Flash capacity', async () => {
  const reads = (deviceId: number, sizeKb: number) => async (address: number, length: number) => {
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    if (address === 0xe004_2000) view.setUint32(0, 0x2000_0000 | (2 << 12) | deviceId, true);
    if (address === 0x1fff_f7e0) view.setUint16(0, sizeKb, true);
    return bytes;
  };
  await verifyStm32F103ZET6Identity(reads(0x414, 512), profile);
  await assert.rejects(verifyStm32F103ZET6Identity(reads(0x410, 128), profile), /not STM32F103 high-density/);
  await assert.rejects(verifyStm32F103ZET6Identity(reads(0x414, 256), profile), /requires 512 KiB/);
});

test('the bundled host-tools Flash algorithm matches its manifest and target geometry', async () => {
  const bytes = new Uint8Array(readFileSync(new URL('../public/loaders/stm32f1/ProbeX-STM32F1-2K.FLM', import.meta.url)));
  const fetcher = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  })) as unknown as typeof fetch;
  const fetched = await fetchStm32F1Algorithm(fetcher);
  assert.equal(fetched.byteLength, bytes.byteLength);

  const algorithm = parseCmsisFlm(fetched, 'ProbeX-STM32F1-2K.FLM');
  assert.equal(algorithm.devAdr, profile.flash.base);
  assert.equal(algorithm.szDev, profile.flash.size);
  assert.equal(algorithm.initAddr !== null, true);
  assert.equal(algorithm.eraseSectorAddr !== null, true);
  assert.equal(algorithm.programPageAddr !== null, true);
  assert.ok(algorithm.codeBlob.byteLength > 0);
});

test('the bundled algorithm is rejected if its bytes change', async () => {
  const bytes = new Uint8Array(6216);
  const fetcher = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes.buffer,
  })) as unknown as typeof fetch;
  await assert.rejects(fetchStm32F1Algorithm(fetcher), /integrity check/);
});

test('a Flash algorithm call ignores the halted state it resumed from', async () => {
  const writes: Array<[string, number]> = [];
  const core: Record<string, number> = { R0: 0, PRIMASK: 0 };
  let polls = 0;
  const target = {
    async readCoreRegisters() { return { ...core }; },
    async writeCoreRegister(name: string, value: number) {
      writes.push([name, value]);
      core[name] = value;
    },
    async resume() {},
    async halt() {},
    async pollTargetHalted() {
      polls++;
      // First reply still describes the pre-resume halt at the function.
      if (polls > 1) core.R0 = 42;
      return { halted: true, pc: polls === 1 ? 0x2000_0020 : 0x2000_0002 };
    },
  } as unknown as ProbeXSessionClient;

  const result = await executeFlmStubFunction(target, 0x2000_0020, 0x2000_0000, 0x2000_0400, 0x2000_0800, [1, 2, 3, 4]);
  assert.equal(result, 42);
  assert.ok(polls >= 2);
  assert.deepEqual(writes.filter(([name]) => name === 'PRIMASK'), [['PRIMASK', 1], ['PRIMASK', 0]]);
});
