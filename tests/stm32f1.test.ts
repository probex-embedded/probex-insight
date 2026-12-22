// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  fetchStm32F1Algorithm,
  planStm32F1Program,
  verifyStm32F103ZET6Identity,
} from '../src/engine/stm32f1Loader';
import { executeFlmStubFunction, parseCmsisFlm, programAndVerifyTarget, parseIntelHex, parseBinImage } from '../src/engine/flashProgrammer';
import { supportedTarget, supportsFrame, supportsTransport } from '../src/engine/platform';
import { targetProfile } from '../src/engine/targetProfile';
import { deviceCapabilities } from '../src/engine/deviceCapabilities';
import { ProbeXDebugTransportKind as Link, ProbeXTunnel } from '../src/engine/protocol/frame';
import type { ProbeXSessionClient } from '../src/engine/probexClient';

const profile = targetProfile('stm32f103zet6').cortexM!;

test('the flash panel exposes the STM32F1 loader on SWD and JTAG for both clients', () => {
  for (const link of ['tauri-usb', 'webusb'] as const) for (const kind of [Link.ArmSwd, Link.ArmJtag]) {
    const session = {
      link, streaming: false, activeTransport: {
        arch: 'ARM_CORTEX_M' as const, kind, clockHz: 1_000_000,
        idcodeOrDpidr: 0x2ba01477, name: 'SWD', generation: 1,
      },
    };
    const caps = deviceCapabilities('stm32f103zet6', session);
    assert.equal(caps.loader, profile.loader);
    assert.equal(caps.canDownload, true);
    assert.equal(deviceCapabilities('stm32f103zet6', { ...session, streaming: true }).canDownload, false);
  }
});

test('STM32F103ZET6 is a qualified SWD target, not a catalog-only ARM entry', () => {
  assert.equal(supportedTarget('stm32f103zet6')?.arch, 'ARM_CORTEX_M');
  assert.equal(supportedTarget('stm32f407vg'), undefined);
  assert.equal(supportsTransport('stm32f103zet6', Link.ArmSwd), true);
  assert.equal(supportsTransport('stm32f103zet6', Link.ArmJtag), true);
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
  assert.equal(algorithm.szPage, 256);
  assert.deepEqual(algorithm.sectors, [{ addrOffset: 0, size: 2048 }]);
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

test('STM32F1 SRAM-only images preserve adjacent bytes without a preliminary padded write', async () => {
  const ram = Uint8Array.of(1, 2, 3, 4);
  const base = 0x2000_0000;
  let writes = 0;
  const client = {
    targetId: 'stm32f103zet6',
    getLinkKind: () => 'webusb',
    getSession: () => ({ activeTransport: { arch: 'ARM_CORTEX_M' } }),
    async halt() {},
    async resetHalt() { assert.fail('SRAM-only downloads must stay halted without reset'); },
    async readMemory(address: number, length: number) {
      if (address === 0xe004_2000) return Uint8Array.of(0x14, 4, 0, 0x20);
      if (address === 0x1fff_f7e0) return Uint8Array.of(0, 2);
      return ram.slice(address - base, address - base + length);
    },
    async writeMemory(address: number, data: Uint8Array) {
      writes++;
      assert.equal(address, base);
      ram.set(data);
    },
  } as unknown as ProbeXSessionClient;
  const result = await programAndVerifyTarget(client, [
    { address: base + 1, data: Uint8Array.of(9), name: 'data' },
  ], { chipId: client.targetId, verify: true, resetAfter: true, onProgress() {} });
  assert.equal(result.verified, true);
  assert.equal(writes, 1);
  assert.deepEqual([...ram], [1, 9, 3, 4]);
});

test('HEX and BIN input validates complete records and addresses before programming', () => {
  const eof = ':00000001FF';
  const data = ':0400000001020304F2';
  const hex = [':020000040800F2', data, eof].join('\n');
  const [segment] = parseIntelHex(hex);
  assert.equal(segment?.address, 0x08000000);
  assert.deepEqual(segment?.data, Uint8Array.of(1, 2, 3, 4));
  for (const invalid of [hex.replace('04F2', '04F1'), hex.replace('04F2', 'F2'), data,
    [data, data, eof].join('\n'), [eof, data].join('\n')]) {
    assert.throws(() => parseIntelHex(invalid), /HEX/);
  }
  for (const addr of [NaN, -1, 0xfffffffe, 0x100000000]) {
    assert.throws(() => parseBinImage(new Uint8Array(4), addr), /BIN/);
  }
});
