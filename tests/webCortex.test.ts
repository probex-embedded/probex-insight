// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { CortexCatalogDevice, CortexProgramRequest } from '../src/engine/cortexEngine';
import { automaticBanks, BUILTIN_CORTEX, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { planFlash } from '../src/engine/flashMap';
import { targetProfile } from '../src/engine/targetProfile';

test('the shipped Wasm catalog round-trips every target and rejects invalid writes before WebUSB', () => {
  const module = new WebAssembly.Module(readFileSync(new URL('../public/probex-cortex.wasm', import.meta.url)));
  let result: unknown;
  const instance = new WebAssembly.Instance(module, { env: {
    now_ms: () => performance.now(),
    cancelled: () => 1,
    wait_ms: () => assert.fail('unexpected delay'),
    query: () => assert.fail('unexpected DFP query'),
    exchange: () => assert.fail('no USB exchanges allowed during preflight'),
    notify(ptr: number, size: number) {
      result = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, size)));
    },
  } });
  const wasm = instance.exports as unknown as {
    memory: WebAssembly.Memory; reserve_input(size: number): number; catalog(): void; program(): void;
  };
  wasm.catalog();
  const catalog = result as CortexCatalogDevice[];
  assert.equal(catalog.length, 4841);
  const ids = new Set<string>();
  for (const device of catalog) {
    const flashBank = device.banks.find(b => b.size && b.securityStates?.length);
    assert.ok(flashBank, device.name);
    const state = flashBank.securityStates![0]!;
    assert.ok(state === 'disabled' || state === 'secure' || state === 'non-secure');
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, state, { flashBank });
    ids.add(id);
    const profile = targetProfile(id).cortexEngine!;
    assert.equal(profile.builtin, true);
    assert.equal(profile.deviceName, device.name);
    assert.equal(profile.processor, device.processor);
    assert.equal(profile.ap, device.ap);
    assert.equal(profile.flashBank?.name, flashBank.name);
  }
  assert.equal(ids.size, catalog.length);
  assert.deepEqual(catalog.filter(d => d.name === 'CY8C624ABZI-S2D44')
    .map(d => d.banks[0]!.jtagBypassIrBits), [18, 18]);
  function preflight(part: string, overrides: Partial<CortexProgramRequest> = {}) {
    const { vendor, name, core, processor, ap, banks } = catalog.find(d => d.name === part)!;
    const request: CortexProgramRequest = {
      sessionId: 0, deviceName: name, clockHz: 1000000, vendor, core, processor, ap,
      securityState: 'disabled', segments: [{ address: banks[0]!.start, data: [1, 2, 3, 4] }],
      ...overrides,
    };
    const input = new TextEncoder().encode(JSON.stringify(request));
    const ptr = wasm.reserve_input(input.length);
    new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
    result = null;
    wasm.program();
    const response = result as unknown as { complete: boolean; error: string };
    assert.equal(response.complete, true);
    return response.error;
  }
  let multiCount = 0;
  for (const device of catalog) {
    const banks = automaticBanks(device, 'disabled');
    if (!banks.length) continue;
    const error = preflight(device.name, {
      vendor: device.vendor, processor: device.processor, core: device.core, ap: device.ap,
      autoFlash: true, segments: banks.map(({ start }) => ({ address: start, data: [1, 2, 3, 4] })),
    });
    assert.match(error, /cancelled/, device.name + ' ' + error);
    multiCount++;
  }
  assert.equal(multiCount, 54);
  const multi = 'MKE14Z128VLH7';
  const segments = [0, 0x10000000].map(address => ({ address, data: [1, 2, 3, 4] }));
  assert.match(preflight(multi, { autoFlash: true, segments }), /cancelled/);
  assert.match(preflight(multi, { autoFlash: true, segments: [{ address: 0x1ffff, data: [1, 2] }] }), /outside/);
  assert.match(preflight(multi, { segments, flashBank: { name: 'MKE1x_P256_2KB_SEC.FLM', start: 0 } }), /outside/);
  const part = 'LPC54005';
  const flashBank = { name: 'LPC540xx_W25Q128JVFM', start: 0x10000000 };
  assert.match(preflight(part), /Choose a built-in Flash algorithm/);
  assert.match(preflight(part, { autoFlash: true }), /Select the board/);
  assert.match(preflight(part, { autoFlash: true, flashBank }), /automatic routing/);
  assert.match(preflight('GD32F450VG', { autoFlash: true }), /Multiple Flash algorithms/);
  assert.match(preflight('STM32F407VG', { autoFlash: true }), /cancelled/);
  assert.match(preflight(part, { flashBank: { ...flashBank, name: 'missing' } }), /Unknown built-in Flash algorithm/);
  assert.match(preflight(part, { flashBank, ap: 7 }), /Unknown built-in/);
  assert.match(preflight(part, { flashBank, packId: 'other' }), /pack is unavailable/);
  assert.match(preflight(part, { flashBank, sessionId: 2 }), /Unexpected native session/);
  assert.match(preflight(part, { flashBank, segments: [{ address: 0x10ffffff, data: [1, 2] }] }), /outside/);
  assert.match(preflight(part, { flashBank, segments: [0, 1].map(i => ({address: flashBank.start + i, data: [1, 2]})) }), /Overlapping/);
  assert.match(preflight('STM32U575RITx', { securityState: undefined }), /TrustZone/);
  assert.match(preflight(part, { flashBank }), /cancelled/);
  assert.match(preflight('STM32F407VG'), /cancelled/);
});

test('WebUI routes XPI spans through the shipped planner without accessing USB', async (t) => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (++requests === 1) return new Response('', { status: 503 });
    assert.equal(url, '/probex-cortex.wasm');
    return new Response(readFileSync('public/probex-cortex.wasm'));
  });
  const windows = [[0x80000000, 0x1000000, 0x80000000], [0x90000000, 0x2000000, 0x90000000]];
  const spans = [[0x80001004, 2], [0x90001004, 2]];
  await assert.rejects(planFlash(windows, spans), /module unavailable/);
  assert.deepEqual(await planFlash(windows, spans), [
    { bank: 0, input: 0, offset: 0, length: 2 }, { bank: 1, input: 1, offset: 0, length: 2 },
  ]);
  await assert.rejects(planFlash(windows, [[0x80ffffff, 2]]));
  await assert.rejects(planFlash([windows[0]!, [0x90000000, 0x2000000, 0x80000000]], spans), /aliases/);
  assert.equal(requests, 2);
});
