// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { CortexCatalogDevice, CortexProgramRequest } from '../src/engine/cortexEngine';
import { defaultCortexSecurity, automaticBanks, BUILTIN_CORTEX, buildImportedCores, registerImportedCortexTarget } from '../src/engine/cortexPackRegistry';
import { planFlash } from '../src/engine/flashMap';
import { pickerDirectory } from '../src/engine/pickerDirectory';
import { buildPickerIndex, pickerCatalog, pickerGroups, searchRow } from '../src/engine/targetPickerCatalog';
import { supportedTarget } from '../src/engine/platform';
import { cortexPointProfile, inCortexCode, cortexSectorSize, targetProfile } from '../src/engine/targetProfile';

function checkBoardSelections(catalog: CortexCatalogDevice[], rows: ReturnType<typeof pickerCatalog>) {
  const boards = pickerGroups(rows, '', 'board').vendors;
  assert.deepEqual(Object.fromEntries([...boards].map(([vendor, list]) => [vendor, list.length])), {
    HPMicro: 12, STMicroelectronics: 242, NXP: 112, GigaDevice: 23,
    ArteryTek: 4, Microchip: 5, NSING: 63, Nuvoton: 1, Renesas: 64, XHSC: 10,
    "Nordic Semiconductor": 19, "Infineon (Cypress)": 26, "Texas Instruments": 1, "Silicon Labs": 3,
  });
  const all = [...boards.values()].flat().filter(b => b.builtin);
  assert.equal(new Set(all.map(b => b.name)).size, 543);
  assert.equal(new Set(all.map(b => [b.name,b.package].join(':'))).size, 546);
  assert.equal(pickerGroups(rows, 'EVK-MIMXRT1060', 'chip').category, 'board');
  assert.equal(pickerGroups(rows, 'GD32450Z_EVAL', 'chip').counts.board, 1);
  assert.equal(pickerGroups(rows, 'AT32F437', 'chip').counts.chip, 24);
  assert.equal(all.filter(b => b.name === 'NUCLEO-F401RE').length, 1);
  assert.deepEqual(all.filter(b => b.name === 'LPCXpresso55S06CP').map(b => b.package),
    ['LPC5502JHI48', 'LPC5504JHI48', 'LPC5506JHI48']);
  assert.deepEqual(all.filter(b => b.name === 'STM32H747I-DISCO').map(b => b.builtin!.ap), [3, 0]);
  assert.deepEqual(all.filter(b => b.name === 'CY8CKIT-062S2-43012').map(b => b.builtin!.ap), [1, 2]);
  const expectedPatch = new Map([
    ['Blue Pill F103C8', true], ['WeAct Black Pill F411CE', true],
    ['GD32103B-EVAL', true], ['GD32E230C-EVAL', true],
    ['AT-START-F415', true], ['FRDM-KL25Z', true], ['AT-START-F437', false],
    ['FRDM-K32L2B', true], ['FRDM-KL27Z', false],
    ['AT-START-F403A', false], ['AT-START-F421', true],
  ]);
  const boardIds = new Set<string>();
  for (const row of all) {
    const device = row.builtin!;
    assert.ok(device.banks.length);
    for (const bank of device.banks) {
      assert.ok(bank.boards?.some(b => b.name === row.name && b.part === row.package));
      const state = bank.securityStates![0]!;
      assert.ok(state === 'disabled' || state === 'secure' || state === 'non-secure');
      const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, state, { flashBank: bank });
      assert.ok(!boardIds.has(id));
      boardIds.add(id);
      if (expectedPatch.has(row.name)) {
        const selected = cortexPointProfile(id);
        assert.equal(!!selected && !selected.generic, expectedPatch.get(row.name), row.name);
        expectedPatch.delete(row.name);
      }
      assert.equal(supportedTarget(id)?.category, 'board');
      assert.equal(targetProfile(id).cortexEngine?.deviceName, device.name);
      assert.equal(targetProfile(id).cortexEngine?.flashBank?.name, bank.name);
    }
  }
  assert.equal(expectedPatch.size, 0);
  assert.equal(boardIds.size, 621);
  // KE15Z exposes Data Flash by chip, but its board only qualifies Program Flash.
  const ke15 = all.find(b => b.name === 'FRDM-KE15Z')!.builtin!;
  assert.equal(automaticBanks(catalog.find(d => d.name === ke15.name)!, 'disabled').length, 2);
  assert.deepEqual(ke15.banks.map(b => b.name), ['MKE1x_P256_2KB_SEC.FLM']);
  assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX,
    ke15, 'disabled', { autoFlash: true }), /Automatic Flash routing/);
  const mcxe = all.find(b => b.name === 'FRDM-MCXE31B')!.builtin!;
  const multiBoard = registerImportedCortexTarget(BUILTIN_CORTEX, mcxe, 'disabled', { autoFlash: true });
  assert.deepEqual(targetProfile(multiBoard.id).cortexEngine?.autoBanks?.map(b => b.name),
    ['Code Flash', 'Data Flash']);
  assert.equal(pickerGroups(rows, 'MKE14Z128VLH7', 'board').category, 'chip');
  const revB = all.find(b => b.name === 'MIMXRT1060-EVKB')!.builtin!;
  const revC = all.find(b => b.name === 'MIMXRT1060-EVKC')!.builtin!;
  assert.deepEqual([revB.banks.length, revC.banks.length], [1, 1]);
  const profiles = [revB,revC].map(board => {
    const {id} = registerImportedCortexTarget(BUILTIN_CORTEX,board,'disabled');
    const selected = cortexPointProfile(id);
    assert.ok(selected?.generic);
    return selected;
  });
  assert.notEqual(profiles[0]!.part, profiles[1]!.part);
  assert.equal(inCortexCode(profiles[0]!, 0x60800000),false);
  assert.equal(inCortexCode(profiles[1]!, 0x60800000),true);
  assert.deepEqual([revB.banks[0]!.size, revC.banks[0]!.size], [8 << 20, 16 << 20]);
  assert.throws(() => registerImportedCortexTarget(BUILTIN_CORTEX,
    { ...revB, banks: revC.banks }, 'disabled'), /does not match/);
  for (const banks of [[], [{ ...revB.banks[0]!, size: 0 }], [{ ...revB.banks[0]!, securityStates: [] }]]) {
    const hidden = pickerCatalog([{ ...revB, board: undefined, banks }]);
    assert.ok(!hidden.some(row => row.target.builtin));
  }
}

test('the shipped Wasm catalog round-trips every target and rejects invalid writes before WebUSB', async (t) => {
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
    memory: WebAssembly.Memory; reserve_input(size: number): number; catalog(): void; program(): void; patch(): void; debug(): void; lifecycle(): void;
  };
  wasm.catalog();
  const catalog = result as CortexCatalogDevice[];
  // Check source pack profiles independently of the shipped script index.
  const audit: { profiles: { vendor: string; device: string; core: string; processor: string | null; bundled: string }[] }[] =
    JSON.parse(readFileSync('src-tauri/vendor/probex-backend/tools/dfp-script-audit.json', 'utf8'));
  const sequences = new Set(audit.flatMap(pack => pack.profiles.filter(d => d.bundled === 'same_script').map(d =>
    [d.vendor, d.device, d.core, d.processor].join('|'))));
  const matchedSequences = new Set<string>();
  for (const device of catalog) {
    for (const core of [device, ...device.debugCores ?? []]) {
      const key = [device.vendor, device.name, core.core, core.processor].join('|');
      if (sequences.has(key)) {
        assert.equal(core.hasScript, true, key);
        matchedSequences.add(key);
      }
    }
  }
  assert.ok(matchedSequences.size > 0);
  const stm32 = catalog.filter(d => d.vendor === 'STMicroelectronics' && d.name.startsWith('STM32'));
  assert.equal(stm32.length, 3602);
  assert.equal(new Set(stm32.map(d => d.name.slice(0, 7))).size, 22);
  assert.equal(stm32.filter(d => d.hasScript).length, 2918);
  for (const device of stm32) {
    assert.ok(device.banks.some(b => b.securityStates?.includes('disabled')), device.name);
    for (const profile of [device, ...device.debugCores ?? []]) {
      assert.equal(profile.canSkipScriptOnPassiveAttach, profile.hasScript,
        [device.name, profile.core, profile.ap].join(' '));
    }
  }
  for (const name of ['STM32H750VBTx', 'STM32F407VE']) {
    assert.ok(stm32.find(d => d.name === name)?.hasScript, name);
  }
  for (const [vendor, part, core, processor, ap, skippable] of [
    ['NXP', 'LPC55S69', 'Cortex-M33', 'cm33_core0', 0, false],
    ['NXP', 'LPC55S69', 'Cortex-M33', 'cm33_core1', 1, false],
    ['NXP', 'MIMXRT1166DVM6A', 'Cortex-M7', 'cm7', 0, false],
    ['NXP', 'MIMXRT1166DVM6A', 'Cortex-M4', 'cm4', 1, false],
    ['NXP', 'MIMXRT1186CVJ8C', 'Cortex-M33', 'cm33', 3, false],
    ['NXP', 'MIMXRT1186CVJ8C', 'Cortex-M7', 'cm7', 2, false],
    ['Renesas', 'R7KA8P1KF', 'Cortex-M85', 'CPU0', 0, true],
  ] as const) {
    const device = catalog.find(d => d.vendor === vendor && d.name === part);
    assert.ok(device, part);
    const profile = [device, ...device.debugCores ?? []].find(d => d.core === core && d.processor === processor && d.ap === ap);
    assert.ok(profile?.hasScript, [part, processor, ap].join(' '));
    assert.equal(profile.canSkipScriptOnPassiveAttach, skippable);
  }
  assert.equal(catalog.length, 7193);
  const pico = catalog.find(d => d.name === 'Pico2-RP2350')!;
  await t.test('APv2 selectors come from the catalog and reject unbound debug requests before I/O', () => {
    assert.deepEqual(buildImportedCores(pico, []).map(([ap]) => ap), [0, 1]);
    assert.equal(pico.debugCores?.[0]?.hasScript, true);
    const request = (call: 'debug' | 'lifecycle', body: unknown) => {
      const bytes = new TextEncoder().encode(JSON.stringify(body));
      const ptr = wasm.reserve_input(bytes.length);
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      wasm[call]();
      return result as { error?: string };
    };
    assert.match(request('debug', { ap: 1, operation: 'resume' }).error ?? '', /detached/);
    const target = { deviceName: pico.name, vendor: pico.vendor, core: pico.core, clockHz: 10000000, link: 'swd' };
    assert.ok(request('lifecycle', { action: 'attach', target: { ...target, ap: 2 } }).error);
    assert.match(request('lifecycle', { action: 'attach', target: { ...target, ap: 1, link: 'jtag' } }).error ?? '', /transport|SWD|swd/);
  });
  assert.equal(pico.ap, 0);
  assert.equal(defaultCortexSecurity(pico), 'secure');
  assert.equal(defaultCortexSecurity({ ...pico, vendor: 'Other' }), '');
  assert.equal(defaultCortexSecurity({ ...pico, banks: [
    { ...pico.banks[0]!, securityStates: ['secure', 'non-secure'] },
  ] }), '');
  assert.deepEqual(pico.banks[0]!.securityStates, ['secure']);
  await t.test('Cortex-M33 simulates MOV and executes LDR from RAM with Flash points armed', async t => {
    const { CortexFlashRun } = await import('../src/engine/cortexFlashPoints');
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, pico, 'secure', { flashBank: pico.banks[0] });
    const saved = new Map<string, string>();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => saved.set(k, v),
      removeItem: (k: string) => saved.delete(k),
    } });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-debug.wasm')));
    const base = 0x10200000;
    const flash = new Uint8Array(8192);
    for (let i = 1; i < flash.length; i += 2) flash[i] = 0xbf;
    flash.set([0x08, 0x46, 0x00, 0x68, 0x02, 0x48, 0x48, 0x70, 0x10, 0xfb, 0x00, 0xf0, 0x00, 0xdf], 2); // MOV, LDR via R0, literal LDR, STRB, SMULBB, SVC
    flash.set([0x00, 0xee, 0x10, 0x0a, 0x81, 0xed, 0x01, 0x0a], 20); // VMOV S0,R0 and VSTR S0,[R1,#4]
    flash.set([0x30, 0xee, 0x00, 0x0a], 28); // VADD.F32 S0,S0,S0
    flash.set(flash.slice(14, 16), 4116);
    const original = flash.slice();
    const activeTransport = { arch: 'ARM_CORTEX_M' };
    let pc = base + 2;
    let steps = 0;
    let edits = 0;
    let stores = 0;
    let polls = 0;
    const reads: number[][] = [];
    let s0 = 0;
    let r0 = 0;
    const words = new Map([[0xe000ed88, 0xf00000], [0xe000ef40, 0x10110021], [0xe000ed6c, 0x30], [0xe000ed00, 0x411fd210], [0xe000edf0, 0x130003], [0xe000ed30, 2],
      [0xe000ed44, 0x210], [0xe000ee08, 0x30000], [0x40000000, 0x10004927]]);

    const client = {
      targetId: id, isConnected: () => true, getActiveCoreIndex: () => 0, getSession: () => ({ activeTransport }),
      async readPhysicalMemory(a: number, n: number) {
        if (a >= base && a < base + flash.length) return flash.slice(a - base, a - base + n);
        return new Uint8Array(Uint32Array.of(words.get(a) ?? 0).buffer);
      },
      async debugPatch({ journal, restore, preflight }: import('../src/engine/webCortex').PatchRequest) {
        if (preflight) return;
        edits++;
        for (const [a, bytes] of Object.entries(journal.original)) flash.set(bytes, Number(a) - base);
        if (!restore) for (const a of journal.addresses) flash.set([0, 190], a - base);
      },
      async resume() {},
      async thumbFpRegisters() { return [0, s0, ...Array<number>(31).fill(0)]; },
      async thumbDataContext() { return { special: 0x0c000000, simulate_memory: pc !== base + 4 }; },
      async thumbStore(_part: number, addr: number, bytes: Uint8Array) {
        assert.equal(addr, 0x20000001);
        assert.deepEqual([...bytes], [0]);
        stores++;
      },
      async readCoreRegisters() {
        return { ...Object.fromEntries(Array.from({length:13}, (_,i) => ['R'+i, 0])),
          R0: r0, R1: 0x20000000, SP: 0, LR: 0, PC: pc, xPSR: 0x01000000 };
      },
      async writeCoreRegister(name: string, value: number) {
        if (name === 'PC') pc = value;
        else if (name === 'S0') s0 = value;
        else { assert.equal(name, 'R0'); r0 = value; }
      },
      async writeMemory(a: number, bytes: Uint8Array) {
        words.set(a, a === 0xe000ed30 ? 0 : new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true));
      },
      async thumbRegisterBatch(this: { writeCoreRegister(name: string, value: number): Promise<void>; readCoreRegisters(): Promise<Record<string, number>> }, ids: number[], writes: [number, number][] = []) {
        if (ids.length) reads.push(ids);
        const names = [...Array.from({length:13}, (_, i) => 'R'+i), 'SP', 'LR', 'PC', 'xPSR'];
        for (const [id, value] of writes) await this.writeCoreRegister(names[id] ?? 'S'+(id-64), value);
        const regs: Record<string, number> = await this.readCoreRegisters();
        return ids.map(id => id === 64 ? s0 : regs[names[id]!] ?? 0);
      },
      async pollTargetHalted() { polls++; return { halted: true, pc, dfsr: words.get(0xe000ed30) }; },
      async step() {
        if (pc === base + 4116) assert.equal(flash[4117], original[4117]);
        else if (pc === base + 14) {
          if (flash[21] === 190 || flash[4117] === 190) assert.equal(flash[15], original[15]);
          else assert.deepEqual(flash, original);
        }
        else {
          assert.deepEqual(flash, patched);
          assert.equal(words.get(pc), 0xbe006800);
        }
        pc += 2;
        steps++;
        words.set(0xe000ed30, 1);
      },
    } as unknown as ConstructorParameters<typeof CortexFlashRun>[0];
    const assigned: number[] = [];
    const auto = new CortexFlashRun(Object.assign(client, {
      async installBreakpoint(addr: number) { assigned.push(addr); },
      async removeBreakpoint() { assigned.pop(); },
    }), 'auto');
    words.set(0xe0002000, 0x10);
    const points = [2, 14].map(offset => ({
      id: String(offset), enabled: true, hitCount: 0, type: 'Auto' as const, address: base + offset,
    }));
    await assert.rejects(auto.allocate(points), /No hardware slots/);
    assert.deepEqual(assigned, []);
    await auto.allocate(points, addresses => {
      assert.deepEqual(addresses, [base + 2]);
      return true;
    });
    assert.deepEqual(assigned, [base + 14]);
    assert.deepEqual([...auto.software], [base + 2]);
    await auto.releaseHardware();
    assert.deepEqual(assigned, []);
    words.delete(0xe0002000);
    const run = new CortexFlashRun(client, 'pico');
    for (const offset of [2, 4, 6, 8, 10, 14, 20, 24, 28, 4100]) run.software.add(base + offset);
    await run.arm();
    const patched = flash.slice();
    for (const offset of [2, 4, 6, 8, 10, 14, 20, 24, 28, 4100]) assert.equal(patched[offset + 1], 190);
    assert(await run.park(pc));
    await assert.rejects(run.stepFlash(pc, () => false, task => task()), /Stale/);
    assert.equal(await run.stepFlash(pc, () => true, task => task()), base + 4);
    assert.equal(steps, 0);
    assert.equal(r0, 0x20000000);
    assert.equal(edits, 1);
    assert.deepEqual(flash, patched);
    await run.continuePatched(() => true);
    words.set(0xe000ed30, 2);
    assert(await run.park(pc));
    const count = polls;
    reads.length = 0;
    assert.equal(await run.stepFlash(pc, () => true, task => task(), { halted: true, pc, dfsr: 2 }), base + 6);
    assert.equal(polls, count + 2); // RAM completion and scratch restoration still require live polls.
    assert.deepEqual(reads[0], [14, 15, 16, 0, 13]);
    assert.equal(steps, 1);
    assert.equal(edits, 1);
    assert.equal(words.get(0x20070000), 0);
    assert.deepEqual(flash, patched);
    await run.continuePatched(() => true);
    words.set(0xe000ed30, 2);
    assert(await run.park(pc));
    assert.equal(await run.stepFlash(pc, () => true, task => task()), base + 8);
    assert.equal(r0, 0xbf00bf00);
    assert.equal(steps, 1);
    assert.equal(edits, 1);
    await run.continuePatched(() => true);
    words.set(0xe000ed30, 2);
    assert(await run.park(pc));
    assert.equal(await run.stepFlash(pc, () => true, task => task()), base + 10);
    assert.equal(stores, 1);
    assert.equal(edits, 1);
    await run.continuePatched(() => true);
    words.set(0xe000ed30, 2);
    assert(await run.park(pc));
    assert.equal(await run.stepFlash(pc, () => true, task => task()), base + 14);
    assert.equal(r0, 0x10810000);
    assert.equal(steps, 1);
    assert.equal(edits, 1);
    await run.continuePatched(() => true);
    words.set(0xe000ed30, 2);
    assert(await run.park(pc));
    assert.equal(await run.stepFlash(pc, () => true, task => task()), base + 16);
    assert.equal(steps, 2);
    assert.equal(edits, 3);
    for (const offset of [20, 24, 28]) {
      await run.continuePatched(() => true);
      pc = base + offset;
      words.set(0xe000ed30, 2);
      assert(await run.park(pc));
      assert.equal(await run.stepFlash(pc, () => true, task => task()), base + offset + 4);
      assert.equal(edits, 3);
      assert.equal(steps, 2);
    }
    assert.equal(s0, 0x11010000);
    assert.equal(words.get(0x20000004), 0x10810000);
    assert.deepEqual(flash, patched);
    await run.restore();
    assert.deepEqual(flash, original);
    assert.equal(saved.has('pico'), false);
    words.set(0xe0002000, 0x10);
    const hot = new CortexFlashRun(client, 'adaptive');
    await hot.allocate([{ ...points[0]!, address: base + 20 }, points[1]!], () => true);
    assert.deepEqual(assigned, [base + 20]);
    await hot.arm();
    const initial = edits;
    for (let n = 1; n <= 3; n++) {
      pc = base + 14;
      words.set(0xe000ed30, 2);
      assert(await hot.park(pc));
      assert.equal(await hot.stepFlash(pc, () => true, task => task()), base + 16);
      assert.equal(edits - initial, Math.min(n, 2) * 2);
      assert.deepEqual(assigned, [base + (n === 1 ? 20 : 14)]);
      await hot.continuePatched(() => true);
    }
    await hot.restore();
    await hot.releaseHardware();
    assert.deepEqual(assigned, []);
    assert.deepEqual(flash, original);
    const cross = new CortexFlashRun(client, 'cross');
    const remote = base + 4116;
    const pair = [{ ...points[0]!, address: remote }, points[1]!];
    await cross.allocate(pair, addresses => {
      assert.deepEqual(addresses, [base + 14, remote]);
      return true;
    });
    await cross.arm();
    const start = edits;
    for (let n = 1; n <= 6; n++) {
      pc = base + 14;
      words.set(0xe000ed30, 2);
      assert(await cross.park(pc));
      assert.equal(await cross.stepFlash(pc, () => true, task => task()), base + 16);
      assert.equal(edits - start, Math.min(n, 4) * 2);
      assert.deepEqual(assigned, [n < 4 ? remote : base + 14]);
      if (n >= 4) {
        assert.deepEqual(flash.slice(0, 4096), original.slice(0, 4096));
        assert.equal(flash[4117], 190);
      }
      await cross.continuePatched(() => true);
    }
    // Six alternating stops cannot displace the new owner. A sustained
    // reversal must repay the cost before ending the cooldown early.
    for (let i = 0; i < 15; i++) {
      pc = i < 6 && i % 2 ? base + 14 : remote;
      const next = pc + 2;
      words.set(0xe000ed30, 2);
      assert(await cross.park(pc));
      assert.equal(await cross.stepFlash(pc, () => true, task => task()), next);
      assert.deepEqual(assigned, [i < 11 ? base + 14 : remote]);
      await cross.continuePatched(() => true);
    }
    await cross.restore();
    await cross.releaseHardware();
    assert.deepEqual(flash, original);
    assert.equal(saved.has('cross'), false);


  });
  for (const name of ['STM32F103ZE', 'STM32F407VG']) {
    const chip = catalog.find(d => d.name === name)!;
    assert.equal(chip.jtagDebug, true);
    assert.equal(chip.jtagBypassIrBits, 5);
  }
  assert.equal(catalog.find(d => d.name === 'STM32F030C8')?.jtagDebug, false);
  let downloads = 0;
  for (const device of catalog) {
    if (device.banks.some(b => b.debugPatch)) continue;
    const flashBank = device.banks.find(b => b.flashloader && 'Ok' in b.flashloader);
    if (!flashBank) continue;
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, device === pico ? 'secure' : 'disabled', { flashBank });
    const p = cortexPointProfile(id);
    assert.ok(p?.generic, device.name);
    assert.equal(p.generic.ap, device.ap);
    assert.ok(inCortexCode(p, p.codeStart!));
    assert.ok(!inCortexCode(p, p.generic.base + p.generic.size));
    downloads++;
  }
  assert.equal(downloads, 6050);
  const single = catalog.filter(d => d.banks.some(b => b.flashloader && 'Err' in b.flashloader && b.flashloader.Err.includes('Single erase sector')));
  assert.equal(single.length, 16);
  for (const device of single) {
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled');
    assert.equal(cortexPointProfile(id), undefined, device.name);
  }
  const selected = catalog.filter(d => /^(CY8C624ABZI-S2D44|MIMXRT105[12]|N32H76[025]xIx7)$/.test(d.name));
  assert.equal(selected.length, 7);
  for (const device of selected) {
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled');
    const generic = cortexPointProfile(id)?.generic;
    assert.ok(generic);
    assert.equal(generic.ap, device.ap);
    // An older catalog may still advertise a single sector at a nonzero base.
    const flashBank = { ...device.banks[0]!, flashloader: { Ok: { ...generic, size: generic.regions[0]![1] } } };
    const cached = registerImportedCortexTarget(BUILTIN_CORTEX, { ...device, banks: [flashBank] }, 'disabled');
    assert.equal(cortexPointProfile(cached.id), undefined);
  }
  const nrf = catalog.filter(d=>d.name.startsWith('nRF528')).flatMap(d=>{
    const {id}=registerImportedCortexTarget(BUILTIN_CORTEX,d,'disabled');
    const profile=cortexPointProfile(id);
    if (!profile || profile.generic) return [];
    assert.equal(profile.pages*4096,d.banks[0]!.size);
    assert.equal(d.banks[0]!.start,0);
    return [d.name];
  });
  assert.deepEqual(nrf.sort(),['nRF52832_xxAA','nRF52832_xxAB','nRF52833_xxAA','nRF52840_xxAA']);
  const debugBanks = catalog.flatMap((device) =>
    device.banks.filter((b) => b.debugPatch).map((flashBank) => ({ device, flashBank })),
  );
  const approved = new Map<string, number>();
  for (const row of readFileSync('docs/flm-audit/page-debug-review.tsv', 'utf8').trim().split('\n').slice(1)) {
    const [name, driver, part] = row.split('\t');
    if (driver !== '-') approved.set(name!, Number(part));
  }
  assert.equal(debugBanks.length, 1012 + approved.size);
  // Every admission and deferral must agree with the native catalog snapshot.
  const byName = new Map(catalog.map(d => [d.name, d]));
  assert.equal(byName.get('MKL25Z128xxx4')?.hasScript, true);
  for (const [name, part] of approved) {
    assert.equal(byName.get(name)?.banks[0]?.debugPatch?.part, part, name);
  }
  const at32 = catalog.filter(d => d.vendor === 'ArteryTek');
  assert.equal(at32.length, 378);
  assert.equal(new Set(at32.map(d => d.family)).size, 30);
  for (const d of at32) {
    assert.equal(d.banks.length, 1);
    assert.ok(d.ramRegions && d.ramRegions.length);
    assert.equal(new Set(d.ramRegions.map(r => JSON.stringify(r))).size, d.ramRegions.length);
    assert.equal(!!d.banks[0]!.debugPatch, approved.has(d.name), d.name);
  }
  for (const [prefix, kib, count] of [
    ['K32L2A31', 256, 3], ['K32L2B11', 64, 5], ['K32L2B21', 128, 5], ['K32L2B31', 256, 5],
    ['MKL26Z256xxx4', 256, 1], ['MKL27Z256xxx4', 256, 1], ['MKL27Z64VLH4', 64, 1],
  ] as const) {
    const matches = catalog.filter(d => d.name.startsWith(prefix) && d.banks.length);
    assert.equal(matches.length, count, prefix);
    for (const d of matches) {
      assert.equal(d.banks[0]?.size, kib * 1024, d.name);
      assert.equal(!!d.banks[0]?.debugPatch, approved.has(d.name), d.name);
    }
  }
  const corrected = byName.get('AT32F437ZDT7')!.banks[0]!;
  assert.equal(corrected.name, 'AT32F437_448.FLM');
  assert.equal(corrected.size, 448 * 1024);
  const decisions = readFileSync('docs/stm32-sector-admission.tsv', 'utf8').trimEnd().split('\n').slice(1);
  assert.equal(decisions.length, 602);
  for (const line of decisions) {
    const [name, core, kib, , part, decision] = line.split('\t');
    const device = byName.get(name!);
    assert.ok(device, name);
    assert.equal(device.core, core);
    const admitted = device.banks.filter(bank => bank.debugPatch);
    if (decision === 'admitted') {
      assert.equal(admitted.length, 1, name);
      assert.equal(admitted[0]!.debugPatch!.part, Number(part), name);
      assert.equal(admitted[0]!.size, Number(kib) * 1024, name);
    } else {
      assert.equal(admitted.length, 0, name);
    }
  }
  assert.equal(debugBanks.filter(d => d.device.core === "Cortex-M4").length, 324 + [...approved.keys()].filter(n => n.startsWith("AT32")).length);
  assert.equal(debugBanks.filter(d => d.device.core === "Cortex-M7").length, 198);
  assert.equal(debugBanks.filter((d) => d.device.vendor === 'GigaDevice').length, 136);
  assert.equal(debugBanks.filter(d => d.device.core === "Cortex-M23").length, 15);
  assert.equal(debugBanks.filter(({device}) => device.name.startsWith('STM32F0')).length, 184);
  const sample = debugBanks.find(({ device }) => device.name === 'GD32F103ZG')!;
  for (const debugPatch of [
    0x1430, // cached pre-descriptor catalog
    { part: 0x1430, regions: [null] },
    { part: 0x1430, regions: [[0, 2048], [1024, 1024]] },
    { part: 0x1430, regions: [[0, 2048], [2048, 4096]] },
    { part: 0x1430, regions: [[0, 2048], [0, 4096]] },
    { part: 0x52840, regions: [[0, 4096]] },
  ]) {
    const bank = { ...sample.flashBank, debugPatch } as typeof sample.flashBank;
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, { ...sample.device, banks: [bank] }, 'disabled');
    assert.equal(cortexPointProfile(id), undefined);
  }
  for (const { device, flashBank } of debugBanks) {
    const { id } = registerImportedCortexTarget(BUILTIN_CORTEX, device, 'disabled', { flashBank });
    const policy = cortexPointProfile(id);
    assert.ok(policy, device.name);
    assert.equal(policy.device, device.name);
    assert.equal(cortexSectorSize(policy) * policy.pages, flashBank.size);
    const end = flashBank.start + flashBank.size!;
    if (device.vendor === 'GigaDevice' && end > 0x08080000) {
      assert.equal(cortexSectorSize(policy, 0x0807fffe), 2048);
      assert.equal(cortexSectorSize(policy, 0x08080000), 4096);
      assert.equal(cortexSectorSize(policy, end - 2), 4096);
    }
    const first = flashBank.start || 2048;
    if (!flashBank.start) {
      assert.ok(approved.has(device.name));
      for (const a of [0, 1024, 2046]) assert.equal(inCortexCode(policy, a), false);
    }
    assert.ok(inCortexCode(policy, first) && inCortexCode(policy, end - 2));
    for (const addr of [0, flashBank.start - 2, end - 1, end])
      assert.equal(inCortexCode(policy, addr), false);
  }
  for (const device of [
    'GD32F130C6',
    'GD32F103ZG',
    'GD32F107VC',
    'GD32E230C8',
    'STM32F030C8',
    'AT32F403ACCT7',
    'STM32F103C4',
    'STM32F103ZG',
    'STM32F407VG',
    'STM32F103C8',
  ]) {
    const input = new TextEncoder().encode(
      JSON.stringify({
        clockHz: 1000000,
        jtag: false,
        patch: {
          device,
          journal: { identity: [0x410, 128, 1, 2, 3], original: {}, addresses: [] },
          restore: false,
          preflight: true,
        },
      }),
    );
    new Uint8Array(wasm.memory.buffer, wasm.reserve_input(input.length), input.length).set(input);
    wasm.patch();
    assert.ok((result as { error: string }).error);
  }
  const rows = pickerCatalog(catalog);
  const pickerIndex = JSON.parse(readFileSync(new URL('../src/engine/cortexPickerIndex.json', import.meta.url), 'utf8'));
  assert.deepEqual(pickerIndex, buildPickerIndex(rows), 'Regenerate with node --import tsx scripts/build-picker-index.ts');
  for (const category of ['chip', 'board'] as const) {
    const directory = pickerDirectory('', category);
    const full = pickerGroups(rows, '', category);
    assert.deepEqual(directory.counts, full.counts);
    assert.equal(directory.vendors.size, full.vendors.size);
    for (const [vendor, targets] of full.vendors) {
      assert.equal(directory.vendors.get(vendor), targets.length, vendor);
      const keys = (items: typeof targets) => items.map(t => [t.id, searchRow(t).text, t.flashSizeKB]).sort();
      assert.deepEqual(keys(directory.targets(vendor)), keys(targets), vendor);
    }
  }
  for (const term of ['STM32H747XIHx CM4', 'EVK-MIMXRT1060', 'CH32H417', 'HPM5100EVK', 'no-such-target']) {
    const fast = pickerDirectory(term, 'chip');
    const full = pickerGroups(rows, term, 'chip');
    assert.deepEqual(fast.counts, full.counts);
    assert.equal(fast.category, full.category);
  }
  assert.equal(new Set(rows.map(r => r.target.id)).size, rows.length);
  const chips = pickerGroups(rows, '', 'chip');
  assert.equal(chips.vendors.size, 23);
  assert.deepEqual(chips.counts, {chip: 7263 + 114, board: 585});
  assert.equal(chips.vendors.get('HPMicro')?.length, 69);
  const cm4 = pickerGroups(rows, ' STM32H747XIHx  cm4 ', 'chip');
  assert.equal(cm4.category, 'chip');
  assert.equal(cm4.counts.chip, 1);
  assert.equal(cm4.vendors.get('STMicroelectronics')?.[0]?.builtin?.ap, 3);
  assert.equal(pickerGroups(rows, 'NXP MKE14Z128VLH7', 'chip').counts.chip, 1);
  assert.equal(pickerGroups(rows, 'HPM5100EVK', 'chip').category, 'board');
  checkBoardSelections(catalog, rows);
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
  // The review includes partial packs and inventory-only devices.
  const reviewed = readFileSync(new URL('../scripts/dfp-review/targets.tsv', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).slice(1);
  assert.equal(reviewed.length, 3084);
  const index = new Map(catalog.map(d => [[d.vendor, d.name, d.core, d.processor, d.ap].join('|'), d]));
  let added = 0;
  for (const row of reviewed) {
    const [pack, vendor, part, core, processor, ap, name, base, length] = row.split('\t');
    const device = index.get([vendor, part, core, processor, ap].join('|'));
    const label = pack + ' ' + part;
    if (name === '-') {
      assert.equal(device, undefined, label);
      continue;
    }
    assert.ok(device && name, label);
    assert.equal(device.banks.length, 1, label);
    const start = Number(base);
    const size = Number(length);
    const bank = device.banks[0]!;
    assert.deepEqual([bank.name, bank.start, bank.size, bank.securityStates], [name, start, size, ['disabled']], label);
    const write = (address: number, extra: Partial<CortexProgramRequest> = {}) => preflight(device.name, {
      vendor: device.vendor, core: device.core, processor: device.processor, ap: device.ap,
      flashBank: { name, start }, segments: [{ address, data: [1, 2, 3, 4] }], ...extra,
    });
    assert.match(write(start), /cancelled/, label);
    assert.match(write(start + size - 4), /cancelled/, label);
    assert.match(write(start + size), /outside/, label);
    assert.match(write(start, { ramStart: 0x40000000, ramSize: 0x10000 }), /work RAM/, label);
    if (part === 'ADuCM410') {
      // The M33 in this DFP explicitly has Dtz="NO_TZ".
      for (const securityState of ['secure', 'non-secure'] as const) {
        assert.match(write(start, { securityState }), /ownership/, label);
      }
    }
    added++;
  }
  assert.equal(added, 1514);
  const h7p = catalog.filter(d => d.name.startsWith('STM32H7P'));
  assert.equal(h7p.length, 58);
  for (const device of h7p) {
    const size = device.name[10] === 'G' ? 0x100000 : 0x200000;
    assert.equal(device.ap, 1);
    assert.equal(device.banks.length, 1);
    const flashBank = { name: 'STM32H7Pxx.xldr', start: 0x08000000 };
    assert.equal(device.banks[0]!.size, size, device.name);
    const write = (address: number) => preflight(device.name, {
      flashBank, segments: [{ address, data: [1, 2, 3, 4] }],
    });
    assert.match(write(flashBank.start + size - 4), /cancelled/, device.name);
    assert.match(write(flashBank.start + size), /outside/, device.name);
  }
  const g5 = catalog.filter(d => d.name.startsWith('STM32G5'));
  assert.equal(g5.length, 401);
  for (const device of g5) {
    assert.equal(device.ap, 1);
    assert.equal(device.banks.length, 2);
    for (const securityState of ['disabled', 'non-secure', 'secure'] as const) {
      const secure = securityState === 'secure';
      const start = secure ? 0x0c000000 : 0x08000000;
      const compatible = device.banks.filter(b => b.securityStates?.includes(securityState));
      assert.deepEqual(compatible.map(b => b.start), [start], device.name);
      assert.equal(compatible[0]!.physicalStart, 0x08000000);
      assert.deepEqual(automaticBanks(device, securityState), []);
      const { name, size } = compatible[0]!;
      const flashBank = { name, start };
      const write = (address: number, extra: Partial<CortexProgramRequest> = {}) => preflight(device.name, {
        securityState, flashBank, segments: [{ address, data: [1, 2, 3, 4] }], ...extra,
      });
      assert.match(write(start + size! - 4), /cancelled/, device.name);
      assert.match(write(start + size!), /outside/, device.name);
      if (device === g5[0]) {
        const other = secure ? 0x08000000 : 0x0c000000;
        assert.match(write(other, { flashBank: { name, start: other } }), /ownership/);
        assert.match(write(start, { ramStart: secure ? 0x20000000 : 0x30000000, ramSize: 0xf000 }), /work RAM/);
        assert.match(write(start, { segments: [start, other].map(address => ({ address, data: [1, 2, 3, 4] })) }), /outside/);
      }
    }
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
  assert.match(preflight(part, { flashBank, ap: 7 }), /absent from the selected catalog/);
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

test('SWO plans use the shipped Cortex module without opening a probe', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-cortex.wasm')));
  const { planSwo } = await import('../src/engine/swoPlan');
  const passive = { requested_baud: 8_000_000, max_baud: 8_000_000 };
  const target = { ...passive, trace_clock_hz: 120_000_000, max_divisor: 8192 };
  const [preview, listening] = await Promise.all([
    planSwo(target), planSwo({ ...passive, actual_baud: 8_160_000 }),
  ]);
  assert.deepEqual(preview, { requested_baud: 8_000_000, divisor: 15, target_baud: 8_000_000, actual_baud: null });
  assert.deepEqual(listening, { requested_baud: 8_000_000, divisor: null, target_baud: null, actual_baud: 8_160_000 });
  await assert.rejects(planSwo({ ...passive, actual_baud: 8_160_001 }), /2%/);
  await assert.rejects(planSwo({ ...target, trace_clock_hz: 100_000_000 }), /divisor/);
  await assert.rejects(planSwo({ ...target, max_divisor: 14 }), /divisor/);
  // Each end is within 2% of 8 Mbaud, but their mutual error exceeds 2%.
  await assert.rejects(planSwo({ ...target, trace_clock_hz: 118_200_000, actual_baud: 8_120_000 }), /divisor/);
});

test('SWO plans gate START and release a capture with excessive receiver error', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-cortex.wasm')));
  const { captureSwo } = await import('../src/engine/protocol/swo');
  const ops: number[] = [];
  const exchange = async (request: Uint8Array) => {
    const op = request[0]!;
    ops.push(op);
    const reply = new Uint8Array(24);
    reply.set([1, op, 0, op === 1 ? 1 : 0]);
    const view = new DataView(reply.buffer);
    view.setUint32(4, 7, true);
    view.setUint32(8, op === 0 ? 8_000_000 : 7_839_999, true);
    view.setUint32(20, 8192, true);
    return reply;
  };
  await assert.rejects(captureSwo(exchange, 8_000_001, 1, () => false), /maximum/);
  assert.deepEqual(ops.splice(0), [0]);
  await assert.rejects(captureSwo(exchange, 8_000_000, 1, () => false), /2%/);
  assert.deepEqual(ops, [0, 1, 5]);
});

function capsWithRates(max: number) {
  const caps = new Uint8Array(24);
  caps.set([1, 0, 0x80, 0]);
  const view = new DataView(caps.buffer);
  view.setUint32(8, max, true);
  view.setUint32(20, 8192, true);
  return caps;
}

function rateTable(min: number, max: number, continuous: number, ...discrete: number[]) {
  const body = new Uint8Array(16 + 4 * discrete.length);
  body.set([1, 6, 1, discrete.length]);
  const view = new DataView(body.buffer);
  [min, max, continuous, ...discrete].forEach((baud, i) => view.setUint32(4 + i * 4, baud, true));
  return body;
}

test('MEM-AP snapshot failures use the negotiated decoder without target I/O', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-cortex.wasm')));
  const { runWebPlan } = await import('../src/engine/webPlan');
  const caps = [1, 16, 0, 0, 0xfb, 0xfb, 0xf5, 0xfe, 32, 78, 0, 0];
  const receipt = [11, 4, 1, 0, 1, 0, 2, 1, 0, 0, 1, 0, 0, 0, 17, 0, 119, 36, 0, 0, 0, 0,
    1, 0x7b, 14, 2, 7, 4, 0, 1, 255, 0, 0, 0];
  const describe = () => runWebPlan<string>('describe_ap_fault', { caps, ap: 2, receipt });
  assert.match(await describe(), /AP 2 CSW.*RDBUFF after CSW.*WAIT retries 7/);
  caps[5] = 0xff;
  receipt[22] = 2;
  const v2 = () => runWebPlan<string>('describe_ap_fault', { caps, ap: 2, base: 0x100004000, receipt });
  assert.match(await v2(), /RDBUFF after CSW/);
  receipt[23] = 0xab;
  await assert.rejects(v2, /invalid SWD diagnostic/);
  caps[4] = 0xdb;
  await assert.rejects(describe, /invalid SWD diagnostic/);
});

test('SWO RATES uses the shipped decoder for ranges, gaps and discrete-only receivers', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-cortex.wasm')));
  const { readSwoCapabilities, swoBaudPresets, swoBaudSupported } = await import('../src/engine/protocol/swo');
  const max = 50_000_000;
  const caps = capsWithRates(max);
  const query = (body: Uint8Array) => readSwoCapabilities(async request => {
    if (request[0] === 0) return caps;
    assert.deepEqual([...request], [6, 0, 0, 0, 0]);
    return body;
  });
  const [range, mixed, discrete] = await Promise.all([
    query(rateTable(10_000, max, max)),
    query(rateTable(230_400, max, 7_500_000, 10_000_000, max)),
    query(rateTable(2_000_000, max, 0, 2_000_000, max)),
  ]);
  assert.equal(swoBaudSupported(range, 20_123_456), true);
  assert.deepEqual(mixed.rates, {
    min_baud: 230_400, max_baud: max, continuous_max_baud: 7_500_000,
    discrete_bauds: [10_000_000, max],
  });
  assert.deepEqual(swoBaudPresets(mixed),
    [230_400, 500_000, 1_000_000, 2_000_000, 4_000_000, 7_500_000, 10_000_000, max]);
  for (const baud of [230_399, 230_400.5, 7_500_001, 20_000_000, max + 1])
    assert.equal(swoBaudSupported(mixed, baud), false);
  assert.deepEqual(swoBaudPresets(discrete), [2_000_000, max]);
  assert.equal(swoBaudSupported(discrete, 2_000_001), false);
  const list = Array.from({ length: 32 }, (_, i) => max - 31 + i);
  assert.deepEqual(swoBaudPresets(await query(rateTable(list[0]!, max, 0, ...list))), list);
});

test('SWO never sends START when advertised RATES is invalid or excludes the request', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(readFileSync('public/probex-cortex.wasm')));
  const { captureSwo } = await import('../src/engine/protocol/swo');
  const max = 50_000_000;
  const caps = capsWithRates(max);
  const overLimit: number[] = [];
  await assert.rejects(captureSwo(async request => {
    overLimit.push(request[0]!);
    return caps;
  }, max + 1, 1, () => false), /maximum/);
  assert.deepEqual(overLimit, [0]);
  const good = rateTable(10_000, max, 8_000_000, max);
  const reject = async (body: Uint8Array, error: RegExp) => {
    const ops: number[] = [];
    await assert.rejects(captureSwo(async request => {
      ops.push(request[0]!);
      return request[0] === 0 ? caps : body;
    }, 20_000_000, 1, () => false), error);
    assert.deepEqual(ops, [0, 6]);
  };
  await reject(good, /not supported/);
  for (const i of [0, 1, 2, 3]) {
    const invalid = good.slice();
    invalid[i] = 2;
    await reject(invalid, /RATES/);
  }
  for (const invalid of [
    good.subarray(0, 15), good.subarray(0, 19), Uint8Array.of(...good, 0),
    rateTable(10_000, max - 1, max - 1), rateTable(10_000, max, 8_000_000),
    rateTable(10_000, max, 0, 20_000, max), rateTable(10_000, max, 10_000, 10_000, max),
    rateTable(10_000, max, 0, ...Array.from({ length: 33 }, (_, i) => i === 32 ? max : 10_000 + i)),
  ]) await reject(invalid, /RATES/);
});

for (const device of [
  { vendor: 'RaspberryPi', deviceName: 'Pico2-RP2350', core: 'Cortex-M33', ap: 1, cpuid: 0x411fd210, base: 0x4000n },
  { vendor: 'STMicroelectronics', deviceName: 'STM32F103ZE', core: 'Cortex-M3', ap: 0, cpuid: 0x411fc231, base: undefined },
]) test(`WebUSB ${device.deviceName} breakpoint ownership and displaced execution`, () => {
  const { base, cpuid, ...descriptor } = device;
  const target = { ...descriptor, clockHz: 10000000, link: 'swd' };
  const { ap } = target;
  const module = new WebAssembly.Module(readFileSync(new URL('../public/probex-cortex.wasm', import.meta.url)));
  const ctrl = 0xe0002000, slot = ctrl + 8, code = base ? 0x10000100 : 0x08000100;
  const dhcsr = 0xe000edf0, dfsr = 0xe000ed30;
  const memory = new Map<number, number>([
    [0x40000000, 0x30004927], [0xe000ed00, cpuid], [0xd0000000, 1],
    [ctrl, 0x10000020], [dhcsr, 0x130003], [dfsr, 2],
  ]);
  let csw = 0x43800042;
  const views: number[] = [];
  memory.set(0xe000ed44, 0x210);
  memory.set(0xe000efb8, 0xff);
  let pc = code;
  let registers = true;
  const blocks: number[] = [];
  const nativeOps: number[] = [];
  let caps = base !== undefined;
  let dropWrite = false;
  let failStatus = false;
  let failedReads = 0;
  let result: { value?: unknown; error?: string; port?: {ap: number; kind: string} };
  const writes: number[] = [];
  function write(addr: number, value: number) {
    writes.push(addr);
    if (addr === slot && dropWrite) {
      dropWrite = false;
      return;
    }
    if (addr === ctrl) memory.set(ctrl, 0x10000020 | (value & 1));
    else if (addr === dhcsr + 4) memory.set(dhcsr + 8, value === 15 ? pc : 0);
    else if (addr === dfsr) memory.set(dfsr, (memory.get(dfsr) ?? 0) & ~value);
    else if (addr === dhcsr) {
      if (value & 4) {
        assert.equal(memory.get(slot), 0);
        pc += 2;
        memory.set(dfsr, 1);
      }
      memory.set(dhcsr, value & 6 ? 0x130003 : 0x110001);
    } else memory.set(addr, value);
  }
  function exchange(op: number, body: Buffer): Buffer {
    if (op === 1) return Buffer.from([0, 1, 0, 0, 0, 0x77, 0x34, 1, 0x4c]);
    if (base && !registers && op === 9) {
      assert.equal(body.readBigUInt64LE(18), base);
      return Buffer.from([0, 2, 13, 0, 0, 0, 0, 0, 0xab, 0, 0, 0]);
    }
    if (base && !registers && op === 14) {
      nativeOps.push(body[0] === 0 ? 0 : body[1]!);
      if (body[0] === 0) return Buffer.from([0, 1, 8, 16, 20, 254, 223, 1, 0]);
      assert.equal(body[0], 11);
      assert.equal(body.readBigUInt64LE(16), base);
      const reply = Buffer.alloc(33);
      reply[1] = body[1]!;
      reply[4] = 4;
      reply.writeUInt32LE(body.readUInt32LE(8), 5);
      if (body[1] === 5) {
        reply[2] = 5;
        reply.writeUInt32LE(1 << 25, 17);
      } else {
        assert.equal(body[1], 16);
        assert.equal(body.readUInt32LE(12), 2);
        reply.writeUInt32LE(1 << 17, 17);
        // No free comparators. No point to remove.
      }
      return reply;
    }
    if (op === 14) {
      assert.deepEqual([...body], [0]);
      return Buffer.of(1); // Legacy firmware has no native debug actions.
    }
    if (op === 10 && !caps) return Buffer.of(1); // UnsupportedOpcode
    if (op === 10) {
      if (body.length) {
        assert.deepEqual([...body], [2]);
        blocks.push(10);
      }
      return Buffer.from([0, body.length ? 2 : 1, 16, body.length ? 3 : 0, 0, 0xfb, registers ? 0xbb : 0xb9, 0xf5, 0x3e, 32, 78, 0, 0]);
    }
    if (base && (op === 3 || op === 4)) {
      blocks.push(op);
      assert.equal(body.readBigUInt64LE(12), base);
      assert.equal(body.readUInt16LE(10), 0x100);
      assert.equal(body.readUInt32LE(4), 0x20000000);
      assert.equal(body.readUInt16LE(8), 2);
      if (op === 3) return Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      assert.deepEqual([...body.subarray(20)], [1, 2, 3, 4, 5, 6, 7, 8]);
      return Buffer.of(0);
    }
    if (op === 2) return body[4]! & 2 ? Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0xf0]) : Buffer.from([0, 1]);
    if (!base) {
      if (op === 9) {
        assert.equal(body[4], ap);
        const n = body[5]!;
        const reply = Buffer.alloc(2 + n * 5);
        reply[1] = n;
        for (let i = 0; i < n; i++) {
          assert.equal(body[6 + 6 * i], 0);
          reply.writeUInt32LE(body[7 + 6 * i] === 15 ? pc : 0, 3 + i * 5);
        }
        return reply;
      }
      assert.equal(body[10], ap);
      assert.equal(body.readUInt16LE(8), 1);
      const addr = body.readUInt32LE(4);
      if (op === 3) {
        const reply = Buffer.alloc(5);
        reply.writeUInt32LE(memory.get(addr) ?? 0, 1);
        return reply;
      }
      assert.equal(op, 4);
      write(addr, body.readUInt32LE(12));
      return Buffer.of(0);
    }
    assert.equal(op, 11);
    assert.equal(body[5], 0x80);
    if (failStatus) {
      assert.equal(body[8], 9);
      assert.equal(body.readUInt32LE(22), dhcsr);
      failedReads++;
      return Buffer.from([8, 0, 0, 0, 0, 7, 1, 0, 0, 1, 0xab, 14, 7, 0, 8, 255, 0, 255, 0, 0, 0]);
    }
    const count = body.readUInt16LE(6);
    const reply = Buffer.alloc(9 + count * 12);
    reply.writeUInt16LE(count, 1);
    reply.writeUInt16LE(0xffff, 3);
    for (let i = 0; i < count; i++) {
      const at = 8 + i * 30;
      if (body[at] === 8) {
        const offset: number = Number(body.readBigUInt64LE(at + 6) - base);
        assert.ok(offset === 0xdfc || offset === 0xd00);
        reply[9 + i * 12] = 1;
        if (body[at + 2]) {
          reply.writeUInt32LE(offset === 0xdfc ? 0x34770008 : csw, 13 + i * 12);
        } else {
          assert.equal(offset, 0xd00);
          csw = body.readUInt32LE(at + 14);
          views.push(csw);
        }
        continue;
      }
      assert.equal(body[at], 9, body.toString('hex'));
      assert.equal(body[at + 2], 6);
      assert.equal(body.readBigUInt64LE(at + 6), base);
      const addr = body.readUInt32LE(at + 14);
      const value = body.readUInt32LE(at + 22);
      reply[9 + i * 12] = 1;
      if (body[at + 4]) {
        reply.writeUInt32LE(memory.get(addr) ?? 0, 13 + i * 12);
      } else {
        write(addr, value);
      }
    }
    return reply;
  }
  const wasm = new WebAssembly.Instance(module, { env: {
    now_ms: () => performance.now(), cancelled: () => 0, wait_ms: () => {}, query: () => -1,
    exchange(tunnel: number, op: number, p: number, n: number, _: number, out: number) {
      const data = Buffer.from(wasm.memory.buffer);
      const reply = tunnel === 0 && op === 0x23 ? Buffer.of(0) : exchange(op, data.subarray(p, p + n));
      data.set(reply, out);
      return reply.length;
    },
    notify(p: number, n: number) {
      result = JSON.parse(Buffer.from(wasm.memory.buffer, p, n).toString());
    },
  } }).exports as unknown as {
    memory: WebAssembly.Memory; reserve_input(n: number): number; debug(): void; lifecycle(): void;
  };
  function call(fn: 'debug' | 'lifecycle', body: object) {
    const input = Buffer.from(JSON.stringify(body));
    const p = wasm.reserve_input(input.length);
    new Uint8Array(wasm.memory.buffer, p, input.length).set(input);
    wasm[fn]();
    return result;
  }
  const debug = (operation: string, args = {}) => call('debug', { operation, ap, token: 7, address: code, ...args });
  const attach = () => call('lifecycle', { action: 'attach', target });
  assert.deepEqual(attach().port, base ? { ap, kind: 'apv2', base: Number(base) } : { ap, kind: 'apv1' });
  if (base) {
    failStatus = true;
    assert.match(debug('status').error ?? '', /RDBUFF after DRW.*ACK 0x07/);
    assert.match(debug('install_breakpoint').error ?? '', /reattach/);
    assert.match(call('lifecycle', { action: 'disconnect' }).error ?? '', /CSW not restored/);
    assert.equal(failedReads, 1);
    assert.deepEqual(views, [0x03800042]);
    failStatus = false;
    // Model a fresh target after operator recovery, not a successful
    // restoration by the disconnected session.
    csw = 0x43800042;
    views.length = 0;
    assert.deepEqual(attach().port, { ap, kind: 'apv2', base: Number(base) });
    const address = 0x20000000;
    for (let i = 0; i < 2; i++) {
      const data = debug('read_memory', { address, length: 8 }).value;
      assert.deepEqual(data, [1, 2, 3, 4, 5, 6, 7, 8]);
      assert.equal(debug('write_memory', { address, data }).error, null);
    }
    assert.deepEqual(blocks, [3, 10, 4, 3, 4]);
  }
  const before = writes.length;
  assert.match(debug('install_breakpoint', { ap: 1 - ap }).error ?? '', /selector/);
  assert.equal(writes.length, before);
  dropWrite = true;
  assert.match(debug('install_breakpoint', { allowSram: true }).error ?? '', /readback/);
  assert.equal(writes.filter(a => a === slot).length, 1);
  assert.ok(!writes.includes(code));
  assert.equal(debug('install_breakpoint').error, null);
  assert.equal(memory.get(slot), code + 1);
  assert.equal(memory.get(ctrl), 0x10000021);
  assert.deepEqual(debug('step').value, { dfsr: 1, pc: code + 2 });
  assert.equal(memory.get(slot), code + 1);
  assert.equal(debug('clear_breakpoints').error, null);
  assert.equal(memory.get(slot), 0);
  assert.equal(memory.get(ctrl), 0x10000020);

  pc = code;
  memory.set(dfsr, 2);
  assert.equal(debug('install_breakpoint').error, null);
  assert.equal(debug('install_breakpoint', { token: 8, address: code + 4 }).error, null);
  assert.match(debug('install_breakpoint', { token: 9, address: code + 8 }).error ?? '', /No FPB/);
  assert.match(call('lifecycle', { action: 'resetHalt' }).error ?? '', /Clear breakpoints/);
  assert.match(call('lifecycle', { action: 'disconnect' }).error ?? '', /Clear breakpoints/);
  assert.deepEqual(debug('resume').value, { halted: false });
  assert.equal(pc, code + 2);
  assert.equal(memory.get(slot), code + 1);
  assert.equal(debug('remove_breakpoint').error, null);
  assert.equal(memory.get(ctrl), 0x10000021);
  memory.set(slot + 4, 0x1235);
  assert.match(debug('clear_breakpoints').error ?? '', /ownership/);
  assert.equal(memory.get(slot + 4), 0x1235);
  memory.set(slot + 4, code + 5);
  assert.equal(debug('clear_breakpoints').error, null);
  assert.equal(memory.get(ctrl), 0x10000020);
  assert.equal(memory.get(slot + 4), 0);

  // Preserve a comparator and enable bit already owned by another debugger.
  memory.set(ctrl, 0x10000021);
  memory.set(slot, 0x5679);
  assert.equal(debug('install_breakpoint').error, null);
  assert.equal(debug('clear_breakpoints').error, null);
  assert.equal(memory.get(slot), 0x5679);
  assert.equal(memory.get(ctrl), 0x10000021);
  assert.equal(call('lifecycle', { action: 'disconnect' }).error, null);
  if (!base) return;
  assert.deepEqual(views, [0x03800042, 0x43800042]);
  memory.set(0xe000efb8, 0x2f);
  assert.match(attach().error ?? '', /DAUTHSTATUS/);
  assert.equal(views.length, 2);
  // Extended memory was available before direct AP register operations.
  registers = false;
  assert.deepEqual(attach().port, { ap, kind: 'apv2', base: Number(base) });
  const apv2Base = Number(base);
  assert.match(debug('native_profile', { apv2Base: apv2Base + 4096 }).error ?? '', /component/);
  assert.deepEqual(debug('native_profile', { apv2Base }).value, {
    actions: 0x1dffe, trackedPoints: 16, maxWaitMs: 20, maxGroup: 16,
    apv2: true, apv2Extensions: true, fpbFull: true, waitEvent: true,
  });
  const batch = debug('register_batch', { apv2Base, registerOps: [{ Read: 34 }, { Read: 36 }] });
  assert.equal((batch.value as { items: {value: number}[] }).items[1]?.value, 0xab);
  const pointOp = { InstallGroup: { count: 2, addresses: [0, 2, ...Array<number>(14).fill(0)] } };
  const full = debug('native_point', { apv2Base, pointOp });
  assert.equal((full.value as { fpbFull: boolean }).fpbFull, true);
  const wait = debug('apv2', { apv2Base, apv2Action: { wait: { after: 0, wait_ms: 1 } } });
  assert.equal((wait.value as { core: { reset_sticky: boolean } }).core.reset_sticky, true);
  assert.deepEqual(nativeOps, [0, 16, 5]);
  assert.equal(call('lifecycle', { action: 'disconnect' }).error, null);
  assert.equal(views.length, 2);
  caps = false;
  assert.match(attach().error ?? '', /batch|DFP/);
  assert.match(debug('install_breakpoint').error ?? '', /detached/);
});
