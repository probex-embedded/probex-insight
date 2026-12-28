// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {buildCortexM4DemoElf, buildRiscvRv32gcbDemoElf} from './fixtures/demoFirmwareBuilder';
import {parseElfBinary} from '../src/engine/elfParser';
import {webIndex} from '../src/engine/webDebug';

for (const fixture of [buildCortexM4DemoElf, buildRiscvRv32gcbDemoElf]) {
  test('shared WebAssembly debug image ' + fixture.name, async () => {
    const elf = fixture();
    assert.equal(await webIndex(elf.rawBytes), undefined); // no Worker in Node
    const {instance} = await WebAssembly.instantiate(readFileSync('public/probex-debug.wasm'));
    const api = instance.exports as unknown as {
      memory:WebAssembly.Memory; reserve_input(n:number):number; output():number;
      index():number; plan():number; unwind():number; evaluate():number;
    };
    const run = (op:'index'|'plan'|'unwind'|'evaluate', value:unknown) => {
      const data = value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value));
      const offset = api.reserve_input(data.length);
      new Uint8Array(api.memory.buffer, offset, data.length).set(data);
      const n = api[op]();
      if (!n) return undefined;
      return JSON.parse(new TextDecoder().decode(new Uint8Array(api.memory.buffer, api.output(), n)));
    };
    assert.equal(run('index',Uint8Array.of(1,2)), undefined);
    const debug = run('index',elf.rawBytes);
    assert.ok(debug);
    const parsed = parseElfBinary(elf.rawBytes, elf.fileName, {debug:{...debug,id:-1}});
    assert.equal(parsed.nativeImageId, undefined);
    assert.equal(parsed.wasmImageId,-1);
    const pc = elf.instructions[0]!.address;
    assert.ok(Array.isArray(run('plan',{pc}).line));
    const regs = Array(32).fill(0);
    assert.equal(run('unwind',{contexts:[{pc,regs,stack:[]} ]})[0].pc,pc);
    assert.equal(run('evaluate',{expr:'5 + 6', regs, memory:[]}).value,11);
  });
}

test('RV32 WASM plans integer, multiply, compressed and qualified Andes effects only', async t => {
  const {planHpmStep} = await import('../src/engine/hpmStep');
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const regs = Array<number>(42).fill(0);
  regs[1] = 6;
  regs[2] = 7;
  regs[32] = 0x1000;
  regs[34] = 0x4000112d;
  regs[41] = 0x8043;
  const plan = (hex: string, perf = false) => planHpmStep(0x1000, Buffer.from(hex,'hex'), regs, perf);
  assert.deepEqual(await plan('8500'), [[0x1001,7],[0x7b1,0x1002]]);
  assert.deepEqual(await plan('b3812002'), [[0x1003,42],[0x7b1,0x1004]]);
  assert.deepEqual(await plan('6f000000'), [[0x7b1,0x1000]]);
  assert.deepEqual(await plan('5bf45500', true), [[0x7b1,0x1008]]);
  assert.equal(await plan('5bf45500'), null);
  for (const hex of ['afa12000','afa10010','afa12018','83a10000','23a02000','73100130','0f100000']) {
    assert.equal(await plan(hex), null);
  }
  regs[41] = 0x8083;
  assert.equal(await plan('8500'), null);
});

test('workbench keeps verified XPI patches across 100 hits and refuses partial register commits', async t => {
  const {xpiFixture} = await import('./fixtures/xpiProbe');
  const {FlashRun, FlashCommitUnknown} = await import('../src/engine/flashBreakpoints');
  const {applicationCode} = await import('../src/engine/hpmStep');
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new Map<string,string>();
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
    getItem:(k:string) => storage.get(k) ?? null,
    setItem:(k:string,v:string) => storage.set(k,v),
    removeItem:(k:string) => storage.delete(k),
  }});
  t.after(() => { if (old) Object.defineProperty(globalThis, 'localStorage', old); else Reflect.deleteProperty(globalThis, 'localStorage'); });
  const a = 0x80003000;
  const erases: number[] = [];
  const {client,nor} = xpiFixture({targetId:'hpm5100evk',probedTotalSize:0x800000,erases,
    segments:[{address:a,name:'code',data:Uint8Array.of(0x85,0)}]});
  nor.set(a,0x85);
  nor.set(a+1,0);
  const run = new FlashRun(client,'test',{},readFileSync('public/loaders/hpm_xpi_flash.bin'));
  await run.allocate([{id:'1',address:a,type:'SW',enabled:true,hitCount:0}]);
  await run.arm();
  await client.writeRv32Registers([[0x301,0x4000112d],[0x7b0,0x8043],[0x1001,6],[0x7b1,a]]);
  const resume = t.mock.method(client,'resume',async () => {});
  for (let i = 0; i < 100; ++i) {
    assert.equal(await run.park(a),true);
    assert.deepEqual(await client.readSba(a,2),Uint8Array.of(2,0x90));
    assert.deepEqual(applicationCode(client,a,await client.readSba(a,2)),Uint8Array.of(0x85,0));
    assert.equal(await run.displace(a,()=>true),a+2);
    assert.equal(await run.displace(a,()=>true),undefined);
    assert.deepEqual(await client.readRv32Registers([0x1001,0x7b1]),[7+i,a+2]);
    await run.continuePatched(()=>true);
    await client.writeRv32Registers([[0x7b1,a]]);
  }
  await client.writeRv32Registers([[0x7b0,0x43]]);
  assert.equal(await run.park(a),false);
  await client.writeRv32Registers([[0x7b0,0x8043]]);
  assert.equal(await run.park(a),true);
  await run.displace(a,()=>true);
  await client.writeRv32Registers([[0x7b0,0x43]]);
  await assert.rejects(run.continuePatched(()=>true),/EBREAKM/);
  await client.writeRv32Registers([[0x7b0,0x8043],[0x7b1,a],[0x1001,106]]);
  assert.equal(resume.mock.callCount(),100);
  resume.mock.restore();
  assert.deepEqual(erases,[a]);
  assert.equal(await run.park(a),true);
  nor.set(a,3);
  await assert.rejects(run.displace(a,()=>true),/Flash changed/);
  nor.set(a,2);
  const write = client.writeRv32Registers.bind(client);
  const fault = t.mock.method(client,'writeRv32Registers',async (pairs:[number,number][]) => {
    await write(pairs.slice(0,1));
    throw Error('lost receipt');
  });
  await assert.rejects(run.displace(a,()=>true),FlashCommitUnknown);
  fault.mock.restore();
  assert.deepEqual(await client.readRv32Registers([0x1001,0x7b1]),[107,a]);
  await run.restore();
  assert.deepEqual(erases,[a,a]);
  assert.equal(storage.size,0);
  assert.equal(nor.get(a),0x85);
});

test('Desktop routes the same snapshot to Rust and fails closed on a missing IPC command', async t => {
  const {planHpmStep} = await import('../src/engine/hpmStep');
  const key = '__TAURI_INTERNALS__';
  const old = Object.getOwnPropertyDescriptor(globalThis,key);
  t.after(() => { if (old) Object.defineProperty(globalThis,key,old); else Reflect.deleteProperty(globalThis,key); });
  const regs = Array<number>(42).fill(0);
  regs[32] = 4096;
  regs[34] = 0x4000112d;
  regs[41] = 0x8043;
  const expected = [[0x7b1,4098]];
  const invoke = t.mock.fn(async () => expected);
  Object.defineProperty(globalThis,key,{configurable:true,value:{invoke}});
  const plan = () => planHpmStep(4096,Uint8Array.of(1,0),regs,true);
  assert.deepEqual(await plan(),expected);
  assert.deepEqual(invoke.mock.calls[0]?.arguments,['plan_hpm_step',{pc:4096,original:[1,0],regs,andes:true}]);
  invoke.mock.mockImplementation(async () => { throw Error('unavailable'); });
  assert.equal(await plan(),null);
});

test('workbench recomputes Andes branches after register edits and restores before fallback', async t => {
  const {xpiFixture} = await import('./fixtures/xpiProbe');
  const {useDebugStore} = await import('../src/stores');
  const {recoverFlashRun,resumeFlashRun,finishFlashRun,parkedFlash,stepParkedFlash,stepFromFlashStop,flashUncertain} =
    await import('../src/controllers/flashPointController');
  const debug = useDebugStore.getState();
  t.after(() => useDebugStore.setState(debug,true));
  t.mock.method(globalThis,'fetch',async (path:string) => new Response(new Uint8Array(readFileSync('public'+path))));
  const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const storage = new Map<string,string>();
  Object.defineProperty(globalThis,'localStorage',{ configurable:true, value:{
    getItem:(k:string) => storage.get(k) ?? null,
    setItem:(k:string,v:string) => storage.set(k,v),
    removeItem:(k:string) => storage.delete(k),
  }});
  t.after(() => { if (old) Object.defineProperty(globalThis,'localStorage',old); else Reflect.deleteProperty(globalThis,'localStorage'); });
  const pc = 0x80003000;
  const code = Uint8Array.of(0x5b,0xf4,0x55,0x00,0x85,0);
  for (const [name,nativeSession] of [['web',undefined],['desktop',{}],['lost-step',{}]] as const) {
    useDebugStore.setState({status:'halted',breakpoints:[pc,pc+4].map(address =>
      ({id:String(address),address,type:'SW',enabled:true,hitCount:0}))});
    const erases:number[] = [];
    const {client,nor} = xpiFixture({targetId:'hpm5100evk',probedTotalSize:0x800000,erases,
      segments:[{name:'code',address:pc,data:code}]});
    code.forEach((v,i)=>nor.set(pc+i,v));
    const loader = client.resume.bind(client);
    let hardwareSteps = 0;
    Object.assign(client,{
      nativeSession, isConnected:()=>true, async readySession(){}, async configureSession(){},
      async programming(){}, async withoutRvTriggers(run:()=>Promise<void>){await run();},
      async resume(){ if ((await client.pollTargetHalted()).pc! < pc) await loader(); },
      async step(){
        assert.deepEqual(await client.readSba(pc,6),code);
        hardwareSteps++;
        if (name === 'lost-step') throw Error('hardware step reply lost');
        await client.writeRv32Registers([[0x7b1,pc+6],[0x7b0,0x103]]);
      },
    });
    const current = () => true;
    const stop = async (at:number) => {
      await client.writeRv32Registers([[0x7b1,at],[0x7b0,0x8043],[0x301,0x4000112d]]);
      await finishFlashRun(client,false,true);
      assert.ok(parkedFlash(client));
    };
    await recoverFlashRun(client,'PXLITE-TEST-'+name);
    await resumeFlashRun(client,current);
    await stop(pc);
    await client.writeRv32Registers([[0x100b,32]]);
    await resumeFlashRun(client,current);
    assert.equal((await client.pollTargetHalted()).pc,pc+4);
    assert.deepEqual(erases,[pc]);
    await stop(pc+4);
    await client.writeRv32Registers([[0x301,0]]);
    if (name === 'lost-step') {
      await assert.rejects(resumeFlashRun(client,current),/hardware step reply lost/);
      assert.ok(flashUncertain(client));
      await assert.rejects(resumeFlashRun(client,current),/Reconnect/);
      assert.equal(hardwareSteps,1);
      assert.deepEqual(erases,[pc,pc]);
      continue;
    }
    await resumeFlashRun(client,current);
    assert.equal(hardwareSteps,1);
    assert.deepEqual(erases,[pc,pc,pc]);
    await stop(pc+4);
    const write = client.writeRv32Registers.bind(client);
    t.mock.method(client,'writeRv32Registers',async (pairs:[number,number][]) => {
      await write(pairs.slice(0,1));
      throw Error('lost receipt');
    });
    await assert.rejects(stepParkedFlash(client,current),/Unconfirmed/);
    assert.ok(flashUncertain(client));
    await assert.rejects(stepFromFlashStop(client,()=>client.step()),/Reconnect/);
    await assert.rejects(resumeFlashRun(client,current),/Reconnect/);
    assert.equal(hardwareSteps,1);
  }
  assert.equal(storage.size,2);
});

test('WebUSB Thumb hit uses verified FPB slot and WASM, falls back on load and blocks replay', async (t) => {
  const { ProbeXSessionClient } = await import('../src/engine/probexClient');
  const { ProbeXArmOp } = await import('../src/engine/protocol/frame');
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))),
  );
  const pc = 0x08000102;
  for (const mode of ['step', 'run', 'load', 'partial', 'slot', 'interrupt', 'wide', 'lob', 'm23','m33','tz','m55','m85','m42','m52','adjacent','stale']) {
    const ops: number[] = [];
    let dfsr = mode === 'adjacent' ? 0 : 2;
    let polls = 0;
    const regs = Array<number>(17).fill(0);
    regs[0] = 0xffffffff;
    regs[15] = pc;
    regs[16] = 0x01000000;
    const client = new ProbeXSessionClient(
      {
        label: 'Mock',
        linkKind: 'webusb',
        isOpen: () => true,
        async open() {},
        async close() {},
        async sendFrame() {},
      },
      {
        targetChipId: () => 'stm32f103zet6',
        onPeriodicBatch() {},
        onSessionUpdate() {},
        onWireLog() {},
        onMetricsDelta() {},
        onDisconnected() {},
      },
    );
    Object.assign(client, {
      session: { activeTransport: { arch: 'ARM_CORTEX_M', clockHz: 1000000 } },
      async webArmCommand(action: number) {
        ops.push(action);
        if (action === 4) {
          regs[15] = pc + 2;
          dfsr = 1;
        }
        return {
          token: ops.length,
          detail: 0x101,
          pc: regs[15],
          dhcsr: action === 3 ? 0 : 0x30001,
          stopId: mode === 'stale' && action === 1 && ++polls > 1 ? 100 : 99,
          dfsr,
        };
      },
      async armWord(address: number) {
        switch (address) {
          case 0xe0002000:
            return 0x21;
          case 0xe000200c:
            return mode === 'slot' ? 0 : 0x88000101;
          case 0xe000ed14:
            return mode === 'lob' ? 1 << 19 : 0;
          case 0xe000ed04:
            return mode === 'interrupt' ? 1 << 12 : 0;
          case 0xe000edf0:
            return 0x30001;
          case 0xe000ed30:
            return dfsr;
          case 0xe000ed00:
            return ({m52:0x630fd240,stale:0x410fd220,m23:0x410cd200,m33:0x410fd210,tz:0x410fd210,m55:0x410fd220,m85:0x410fd230,m42:0x630fd250} as Record<string, number>)[mode] ?? 0x410fc231;
          case 0xe000ed44:
            assert.ok(mode==='tz'||mode==='m33');
            return mode==='tz'?0x210:0x200;
          case pc + 2:
            return 0x30cd;
          case pc - 2:
            assert.ok(!['lob','m23','tz','m55','m85','m42','m52','adjacent','stale'].includes(mode),'Do not fetch through an unproven debug view');
            return mode === 'wide' ? 0xf64a0000 : mode === 'load' ? 0x68010000 : 0x30010000;
          default:
            throw Error('Unexpected read');
        }
      },
      async armWriteWord(address: number, value: number) {
        assert.equal(address, 0xe000ed30);
        dfsr &= ~value;
      },
      async readCoreRegisters() {
        return Object.fromEntries(regs.map((v, i) => [['SP', 'LR', 'PC', 'xPSR'][i - 13] ?? 'R' + i, v]));
      },
      async request(_t: number, op: number, body: Uint8Array) {
        assert.equal(op, ProbeXArmOp.CORE_REGISTER_BATCH);
        const n = body[5]!;
        const view = new DataView(body.buffer, body.byteOffset);
        assert.equal(body[7 + 6 * (n - 1)], 15);
        for (let i = 0; i < n; i++) {
          regs[body[7 + i * 6]!] = view.getUint32(8 + i * 6, true);
          if (mode === 'partial') throw Error('lost write receipt');
        }
        const payload = new Uint8Array(1 + 5 * n);
        payload[0] = n;
        return { payload };
      },
    });
    await client.installBreakpoint(pc, 10);
    if (mode === 'partial') {
      await assert.rejects(client.step(), /lost write/);
      await assert.rejects(client.resume(), /Unconfirmed/);
      assert.equal(regs[15], pc);
      assert.ok(!ops.includes(4));
    } else if (mode === 'wide') {
      assert.equal((await client.step()).pc, pc + 4);
      assert.equal(regs[0], 0xabcd);
      assert.deepEqual(
        ops.filter((op) => op !== 1),
        [7],
      );
    } else if (mode === 'stale') {
      await assert.rejects(client.step(), /stop changed/);
      assert.deepEqual(ops.filter(op => op !== 1), [7]);
    } else if (mode === 'slot') {
      await assert.rejects(client.step(), /ownership/);
      assert.equal(regs[0], 0xffffffff);
    } else if (['load','interrupt','lob','m23','tz','m55','m85','m42','m52','adjacent','stale'].includes(mode)) {
      assert.equal((await client.step()).pc, pc + 2);
      assert.deepEqual(
        ops.filter((op) => op !== 1),
        [7, 8, 4, 7],
      );
      assert.equal(regs[0], 0xffffffff);
    } else {
      if (mode === 'run') await client.resume();
      else assert.equal((await client.step()).pc, pc + 2);
      assert.equal(regs[0], 0);
      assert.equal(regs[16], 0x61000000);
      assert.equal(dfsr, 0);
      assert.deepEqual(
        ops.filter((op) => op !== 1),
        mode === 'run' ? [7, 3] : [7],
      );
    }
  }
});

test('Cortex Flash groups BKPTs, simulates Thumb-2, falls back and only recovers matching pages', async (t) => {
  const { useDebugStore } = await import('../src/stores');
  const { webStepPlan } = await import('../src/engine/webStepPlan');
  const { registerImportedCortexTarget, BUILTIN_CORTEX } = await import('../src/engine/cortexPackRegistry');
  const { id: targetId } = registerImportedCortexTarget(
    BUILTIN_CORTEX,
    {
      vendor: 'Nordic Semiconductor',
      name: 'nRF52840_xxAA',
      core: 'Cortex-M4',
      ap: 0,
      hasScript: false,
      banks: [{ name: 'nrf52xxx.flm', start: 0, size: 1048576, securityStates: ['disabled'] }],
    } as Parameters<typeof registerImportedCortexTarget>[1],
    'disabled',
  );
  const { recoverFlashRun, resumeFlashRun, finishFlashRun, parkedFlash, stepParkedFlash, gdbPointPolicy } =
    await import('../src/controllers/flashPointController');
  const debug = useDebugStore.getState();
  t.after(() => useDebugStore.setState(debug, true));
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))),
  );
  const storage = new Map<string, string>();
  function mock(key: string, value: unknown) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  mock('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  });
  const pc = 0x1002;
  for (const link of ['webusb', 'tauri-usb']) {
    const serial = 'PROBE-' + link;
    const session = { link, activeTransport: { arch: 'ARM_CORTEX_M' } };
    const calls: string[] = [];
    if (link === 'tauri-usb')
      mock('__TAURI_INTERNALS__', {
        async invoke(command: string, args: Record<string, unknown>) {
          calls.push(command);
          if (command === 'cortex_probe') return webStepPlan('cortex_probe', args.input);
          if (command === 'probex_gdb_flash_journal') return null;
          if (command === 'plan_thumb_step') return webStepPlan('thumb_step', args.input);
          assert.equal(command, 'plan_cortex_pages');
          const reply = await webStepPlan<{ Ok?: unknown; Err?: string }>('cortex_pages', args);
          if (!reply?.Ok) throw Error(reply?.Err);
          return reply.Ok;
        },
      });
    const mem = new Map<number, number>([
      [0xe000edf0, 0x30001],
      [0x4001e400, 1],
      [0x10000100, 0x52840],
      [0x10000010, 4096],
      [0x10000014, 256],
      [0x10000060, 123],
      [0xe000ed00, 0x410fc241],
      [0xe0002000, 0x11],
    ]);
    const regs: Record<string, number> = { SP: 0x20001000, PC: 0x1200, LR: 1, xPSR: 0x1000000 };
    for (let i = 0; i < 13; i++) regs['R' + i] = 0;
    const original = new Uint8Array(4096).fill(255);
    original.set([0x4a, 0xf6, 0xcd, 0x30, 0x01, 0x68, 0x03, 0x30], 2);
    const page = original.slice();
    let erases = 0,
      steps = 0,
      lease = false,
      fail = false;
    const client = {
      targetId,
      getSession: () => session,
      isConnected: () => true,
      getActiveCoreIndex: () => 0,
      async programming(on: boolean) {
        assert.notEqual(on, lease);
        lease = on;
      },
      async installBreakpoint(a: number) {
        assert.equal(a, pc + 6);
        mem.set(0xe0002008, 1);
      },
      async removeBreakpoint() {
        mem.set(0xe0002008, 0);
      },
      async readySession() {},
      async halt() {},
      async resume() {
        assert.ok(!lease);
      },
      async pollTargetHalted() {
        return { halted: true, pc: regs.PC, dfsr: mem.get(0xe000ed30) ?? 0 };
      },
      async step() {
        assert.deepEqual(page, original);
        steps++;
        regs.PC! += 2;
        mem.set(0xe000ed30, 1);
      },
      async readCoreRegisters() {
        return { ...regs };
      },
      async writeCoreRegister(name: string, v: number) {
        regs[name] = v;
      },
      async readPhysicalMemory(a: number, n: number) {
        if (a === 4096 && n === 4096) return page.slice();
        assert.equal(n, 4);
        return new Uint8Array(Uint32Array.of(mem.get(a) ?? 0).buffer);
      },
      async writeMemory(a: number, b: Uint8Array) {
        const v = new DataView(b.buffer).getUint32(0, true);
        if (a === 0xe000ed30) {
          mem.set(a, 0);
          return;
        }
        assert.equal(lease, link === 'tauri-usb');
        assert.equal(storage.size, 1);
        if (a === 0x4001e504) mem.set(a, v);
        else if (a === 0x4001e508) {
          assert.equal(mem.get(0x4001e504), 2);
          assert.equal(v, 4096);
          erases++;
          page.fill(255);
        } else {
          assert.equal(mem.get(0x4001e504), 1);
          if (fail) throw Error('interrupted page write');
          page.set(b, a - 4096);
        }
      },
    } as unknown as Parameters<typeof recoverFlashRun>[0];
    const current = () => true;
    useDebugStore.setState({
      status: 'halted',
      breakpoints: [pc + 6, pc, pc + 4].map((address) => ({
        id: String(address),
        address,
        type: address === pc ? 'SW' : 'Auto',
        enabled: true,
        hitCount: 0,
      })),
    });
    await recoverFlashRun(client, serial);
    assert.deepEqual(gdbPointPolicy(client, 'SW')?.cortex, { part: 0x52840, pages: 256 });
    await resumeFlashRun(client, current);
    assert.equal(erases, 1);
    assert.deepEqual([...page.slice(2, 10)], [0, 0xbe, 0xcd, 0x30, 0, 0xbe, 3, 0x30]);
    regs.PC = pc;
    mem.set(0xe000ed30, 2);
    assert.ok((await finishFlashRun(client, false, true))?.software);
    assert.ok(parkedFlash(client));
    assert.equal(await stepParkedFlash(client, current), pc + 4);
    assert.equal(regs.R0, 0xabcd);
    await resumeFlashRun(client, current);
    assert.equal(erases, 1);
    mem.set(0xe000ed30, 2);
    await finishFlashRun(client, false, true);
    await resumeFlashRun(client, current);
    assert.equal(steps, 1);
    assert.equal(erases, 3);
    const [key, record] = [...storage.entries()][0]!;
    const corrupted = JSON.parse(record);
    corrupted.journal.original[4096][2] ^= 1;
    storage.set(key, JSON.stringify(corrupted));
    await assert.rejects(recoverFlashRun(client, serial), /backup changed/);
    storage.set(key, record);
    mem.set(0x10000060, 456);
    await assert.rejects(recoverFlashRun(client, serial), /Wrong device/);
    mem.set(0x10000060, 123);
    page[100] = 0;
    await assert.rejects(recoverFlashRun(client, serial), /Flash changed/);
    assert.equal(erases, 3);
    page[100] = 255;
    await recoverFlashRun(client, serial);
    assert.deepEqual(page, original);
    assert.equal(storage.size, 0);
    if (link === 'tauri-usb') assert.ok(calls.includes('plan_thumb_step'));
    const { CortexFlashRun } = await import('../src/engine/cortexFlashPoints');
    const run = new CortexFlashRun(client, 'recovery');
    run.software.add(pc);
    assert.equal(erases, 4); // Restoring the patched page erased it once more.
    mem.set(0xe000ed00, 0x410fd220);
    await assert.rejects(run.arm(), /Cortex-M4/);
    assert.equal(storage.size, 0);
    assert.equal(erases, 4);
    mem.set(0xe000ed00, 0x410fc241);
    fail = true;
    lease = link === 'tauri-usb';
    await assert.rejects(run.arm(), /interrupted/);
    assert.equal(mem.get(0x4001e504), 0);
    await assert.rejects(run.restore(true), /Flash changed/);
    assert.ok(storage.has('recovery'));
    storage.clear();
  }
});

test('Armv8-M WebAssembly context preserves logical PC and stops on stale security or stack evidence', async t => {
  const { collectArmContext } = await import('../src/engine/armExecutionContext');
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const flash: [number, number, number][] = [[0xc000000, 4096, 0x8000000]];
  const regs = new Map([
    [0xe000edf0, 0x130001], [0xe000ed00, 0x410fd220], [0xe000ed44, 0x230],
    [0xe000ed28, 0], [0xe000ede4, 0], [0xe000efb8, 0x33], [0xe000ee08, 0x10000], [0xe000ed14, 1<<19], [0xe000ef44, 0x200],
    [13, 0x30001000], [14, 0xffffffbd], [15, 0xc000100], [16, 0x1000003], [20, 0],
    [25, 0x20001000], [31, 0x20000000],
  ]);
  const run = (change?:number) => {
    const seen = new Set<number>();
    return collectArmContext(flash, async reg => {
      if (!regs.has(reg)) throw Error('missing');
      const value = regs.get(reg)!;
      if (reg === change && seen.has(reg)) return value ^ 0x10000;
      seen.add(reg);
      return value;
    }, () => {}, async () => [0x24770011, 0x800042]);
  };
  const report = await run();
  assert.equal(report?.status, 'ok');
  assert.equal(report.stack, 'PSP_NS');
  assert.equal(report.sp, 0x20001000);
  assert.equal(report.mve, 2);
  assert.equal(report.loopEnabled, true);
  assert.equal(report.registerContext, false);
  assert.equal(report.pc, 0xc000100);
  assert.equal(report.physicalPc, 0x8000100);
  assert.equal((await run(0xe000ee08))?.status, 'domain-changed');
  assert.equal((await run(15))?.status, 'halt-changed');
  assert.equal((await run(25))?.status, 'stack-changed');
  assert.equal((await run(31))?.status, 'stack-changed');
  let retired = true;
  const retirement = () => collectArmContext(flash, async reg => {
    const v = regs.get(reg)!;
    if (reg !== 0xe000edf0) return v;
    retired = !retired;
    return v | (retired ? 0 : 1 << 24);
  }, () => {});
  assert.equal((await retirement())?.status, 'ok');
  retired = false;
  assert.equal((await retirement())?.status, 'halt-changed');
  regs.delete(31);
  assert.equal((await run())?.status, 'unknown-limit');
  flash.push([0xc000000, 4096, 0]);
  assert.equal((await run())?.status, 'ambiguous-flash');
  let reads = 0;
  await assert.rejects(collectArmContext([], async () => ++reads, () => {
    if (reads) throw Error('AP changed');
  }), /AP changed/);
  assert.equal(reads, 1);
});

test('Armv8.1-M context matches across Web and Desktop and rejects changes between samples', async t => {
  const { collectArmContext } = await import('../src/engine/armExecutionContext');
  const { executionRows } = await import('../src/engine/trustZoneSnapshot');
  const { webStepPlan } = await import('../src/engine/webStepPlan');
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const regs = new Map([
    [0xe000edf0, 0x130001], [0xe000ed00, 0x410fd220], [0xe000ed44, 0x230],
    [0xe000efb8, 0x33], [0xe000ee08, 0x10000], [0xe000ed14, 1<<19], [0xe000ef44, 0x200],
    [13, 0x30001000], [14, 0x801], [15, 0xc000100], [16, 0x1000000], [20, 4<<24],
    [26, 0x30001000], [28, 0x30000000], [0xe000ef34, 4], [0x24, 0xa51234], [0x21, 2<<16],
    [0xe000edd0, 1], [0xe000edd4, 1], [0xe000eddc, 0xc000000], [0xe000ede0, 0xc000103],
  ]);
  const run = (change?:number) => {
    const seen = new Set<number>();
    let apReads = 0;
    return collectArmContext([], async reg => {
      const value = regs.get(reg) ?? 0;
      if (reg === change && seen.has(reg)) return value ^ 1;
      seen.add(reg);
      return value;
    }, () => {}, async () => [0x24770011, change === -1 && apReads++ ? 0x40800042 : 0x800042]);
  };
  const web = await run();
  assert.ok(web && web.status === 'ok');
  assert.equal(web.sauPc, 'nsc');
  assert.equal(web.attribution, 'idau-unknown');
  assert.equal(web.memAp, 'secure');
  assert.equal(web.stackViewMatches, true);
  assert.equal(web.vectorState, 'vpt');
  assert.equal(web.loopState, 'hidden-branch-state');
  assert.equal(web.registerContext, false);
  regs.set(16, 0x01204000);
  regs.set(20, 0xf4000000);
  const landing = await run();
  assert.equal(landing?.btiPending, true);
  assert.equal(landing?.itIciEci, 0x40);
  assert.equal(landing?.pacBtiControl, 15);
  assert.equal(landing?.hardwareReason, 'bti-landing-pad');
  regs.set(16, 0x01004000);
  assert.equal((await run())?.hardwareReason, 'it-ici-eci');
  regs.set(16, 0x01000000);
  regs.set(20, 4 << 24);
  const rows = executionRows(web);
  assert.deepEqual(rows.find(r => r.name === 'VPR')?.bitFields?.map(f => f.value), [0x1234,5,10]);
  assert.equal(rows.find(r => r.name === 'FPSCR.LTPSIZE')?.value, 2);
  assert.ok(rows.every(row => row.readOnly));
  const key = '__TAURI_INTERNALS__';
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => { if (old) Object.defineProperty(globalThis,key,old); else Reflect.deleteProperty(globalThis,key); });
  let calls = 0;
  Object.defineProperty(globalThis, key, { configurable:true, value:{
    invoke(command: string, args: {input:unknown}) {
      assert.equal(command, 'arm_context_plan');
      calls++;
      return webStepPlan('arm_context_plan', args.input);
    },
  }});
  assert.deepEqual(await run(), web);
  assert.ok(calls);
  for (const [reg,status] of [[-1,'ap-changed'],[0xe000ed0c,'aircr-changed'],[0xe000ede4,'fault-changed'],[0xe000ede0,'sau-changed'],[0x24,'predicate-changed'],
    [0x21,'predicate-changed'],[0xe000ef34,'fp-context-changed'],[0xe000ed14,'features-changed'],
    [0xe000ef44,'features-changed'], [0xe000ed00,'core-changed']] as const) {
    const failed = await run(reg);
    assert.equal(failed?.status, status);
    assert.equal(failed.pc, null);
    assert.equal(failed.sp, null);
    assert.equal(failed.vpr, null);
    assert.deepEqual(executionRows(failed), []);
  }
});

test('Cortex-M0, M0+, M3, M4, M7 and M23 FLM transactions share sector checks and retain an interrupted backup', async (t) => {
  const { CortexFlashRun } = await import('../src/engine/cortexFlashPoints');
  const { webStepPlan } = await import('../src/engine/webStepPlan');
  const { registerImportedCortexTarget, BUILTIN_CORTEX } = await import('../src/engine/cortexPackRegistry');
  const { flashPointRange } = await import('../src/engine/flashBreakpoints');
  const saved = new Map<string, string>();
  function mock(key: string, value: unknown) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  mock('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => saved.set(k, v),
    removeItem: (k: string) => saved.delete(k),
  });
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))),
  );
  for (const link of ['webusb', 'tauri-usb']) {
    if (link === 'tauri-usb')
      mock('__TAURI_INTERNALS__', {
        async invoke(command: string, args: unknown) {
          if (command === 'cortex_probe') return webStepPlan('cortex_probe', (args as { input: unknown }).input);
          assert.equal(command, 'plan_cortex_pages');
          const plan = await webStepPlan<{ Ok?: unknown; Err?: string }>('cortex_pages', args);
          if (!plan?.Ok) throw Error(plan?.Err);
          return plan.Ok;
        },
      });
    const targets = [
      { name: 'DownloadM4', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x40000001, code: 0, density: 64, uid: 0xe000ed0c },
      { name: 'MKL25Z128xxx4', core: 'Cortex-M0+', cpuid: 0x410cc601, part: 0x2515, code: 0x25150008, density: 0x07000000, uid: 0x40048058 },
      { name: 'K32L2B11VFM0A', core: 'Cortex-M0+', cpuid: 0x410cc601, part: 0x4116, code: 0x41160d88, density: 0x05000000, uid: 0x40048058 },
      { name: 'MKL26Z256xxx4', core: 'Cortex-M0+', cpuid: 0x410cc601, part: 0x2616, code: 0x26160008, density: 0x09000000, uid: 0x40048058 },
      { name: 'AT32F423C8T7', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0xae07, code: 0x7003210b, density: 64, uid: 0x1ffff7e8 },
      { name: 'MKL46Z256xxx4', core: 'Cortex-M0+', cpuid: 0x410cc601, part: 0x4616, code: 0x46160008, density: 0x09000000, uid: 0x40048058 },
      { name: 'AT32F415R8T7-7', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x7e07, code: 0x700305ab, density: 64, uid: 0x1ffff7e8 },
      { name: 'AT32F415C8T7', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x7e07, code: 0x70030109, density: 64, uid: 0x1ffff7e8 },
      { name: 'AT32F425C8T7', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x9e06, code: 0x50092106, density: 64, uid: 0x1ffff7e8 },
      { name: 'AT32F421C8T7', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x8e06, code: 0x50020100, density: 64, uid: 0x1ffff7e8 },
      { name: 'STM32F205RG', core: 'Cortex-M3', cpuid: 0x411fc231, part: 0x411, code: 0x10000411, density: 1024 << 16, uid: 0x1fff7a10 },
      { name: 'STM32F407VG', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x413, code: 0x10000413, density: 1024 << 16, uid: 0x1fff7a10 },
      { name: 'STM32F722ZE', core: 'Cortex-M7', cpuid: 0x410fc271, part: 0x452, code: 0x10000452, density: 512 << 16, uid: 0x1ff07a10 },
      { name: 'STM32F429ZI', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x419, code: 0x10000419, density: 2048 << 16, uid: 0x1fff7a10 },
      { name: 'STM32F765BG', core: 'Cortex-M7', cpuid: 0x410fc271, part: 0x451, code: 0x10000451, density: 1024 << 16, uid: 0x1ff0f420 },
      { name: 'STM32F401CC', core: 'Cortex-M4', cpuid: 0x410fc241, part: 0x423, code: 0x10000423, density: 256 << 16, uid: 0x1fff7a10 },
      { name: 'STM32F746ZG', core: 'Cortex-M7', cpuid: 0x410fc271, part: 0x449, code: 0x10000449, density: 1024 << 16, uid: 0x1ff0f420 },
      { name: 'GD32E230C8', core: 'Cortex-M23', cpuid: 0x410cd200, part: 0x3410, code: 0x19090410, density: 0x80040, uid: 0x1ffff7ac },
      { name: 'STM32F103C8', core: 'Cortex-M3', cpuid: 0x411fc231, part: 0x410, code: 0x10010410, density: 0xffff0040, uid: 0x1ffff7e8 },
      { name: 'GD32F130C8', core: 'Cortex-M3', cpuid: 0x411fc231, part: 0x2410, code: 0x13030410, density: 0x80040, uid: 0x1ffff7ac },
      { name: 'STM32F030C8', core: 'Cortex-M0', cpuid: 0x410cc200, part: 0x440, code: 0x10010440, density: 0xffff0040, uid: 0x1ffff7ac },
      { name: 'STM32F103ZG', core: 'Cortex-M3', cpuid: 0x411fc231, part: 0x430, code: 0x10000430, density: 0xffff0400, uid: 0x1ffff7e8 },
      { name: 'GD32F103ZG', core: 'Cortex-M3', cpuid: 0x411fc231, part: 0x1430, code: 0x13090430, density: 0x600400, uid: 0x1ffff7e8 },
    ];
    for (const { name, core, cpuid, part, code, density, uid } of targets) {
      const kl = name.startsWith("MKL") || name.startsWith("K32");
      const uidHigh = ({ 0x7e07: 5, 0x8e06: 9, 0x9e06: 15, 0xae07: 18 } as Record<number, number>)[part]! << 24;
      const at = name.startsWith("AT32");
      const base = kl ? 0 : 0x08000000;
      const split = part === 0x419;
      const dual = split || (density & 0xffff) > 512;
      const sector = !kl && (density & 0xffff) === 0;
      const unit = part === 0x449 || part === 0x451 ? 32768 : 16384;
      const kib = kl ? (density === 0x09000000 ? 256 : density === 0x07000000 ? 128 : 64) : sector ? density >>> 16 : density & 0xffff;
      const densityAddress = kl ? 0x4004804c : sector ? (part === 0x449 || part === 0x451 ? 0x1ff0f440 : part === 0x452 ? 0x1ff07a20 : 0x1fff7a20)
        : core === 'Cortex-M0' ? 0x1ffff7cc : 0x1ffff7e0;
      const { id: targetId } = registerImportedCortexTarget(
        BUILTIN_CORTEX,
        {
          name,
          vendor: kl ? 'NXP' : at ? 'ArteryTek' : name.startsWith('GD') ? 'GigaDevice' : 'STMicroelectronics',
          ap: part === 0x40000001 ? 3 : 0,
          core,
          hasScript: true,
          banks: [
            {
              name: 'Main Flash',
              start: base,
              size: kib * 1024,
              flashloader: part === 0x40000001 ? { Ok: {
                device: name, ap: 3, core, part, base, erased: 0, size: kib * 1024, regions: [[0, 1024]],
              } } : undefined,
              debugPatch: part === 0x40000001 ? undefined : { part, codeStart: kl ? 2048 : base, regions: split ? [[0, unit], [65536, 65536], [131072, 131072],
                [1048576, unit], [1114112, 65536], [1179648, 131072]] : sector ? [[0, unit], [4 * unit, 4 * unit], [8 * unit, 8 * unit]] : part === 0x430 ? [[0, 2048]] : dual ? [[0, 2048], [524288, 4096]] : [[0, 1024]] },
              securityStates: ['disabled'],
            },
          ],
        } as Parameters<typeof registerImportedCortexTarget>[1],
        'disabled',
      );
      assert.throws(() => flashPointRange(targetId, 0, 2, {}));
      flashPointRange(targetId, kl ? 2052 : base + 4, 2, {});
      const activeTransport = { arch: 'ARM_CORTEX_M' };
      const first = kl ? 2048 : split ? base + 0xe0000 : sector ? base + 8 * unit : dual ? base + 0x7f800 : base;
      const second = base + (split ? 0x100000 : 0x80000);
      const page = new Uint8Array(sector ? 8 * unit : dual ? 2048 : 1024).fill(1);
      const bank1 = new Uint8Array(split ? unit : part === 0x430 ? 2048 : 4096).fill(1);
      const regs = new Map([
        [0xe000ed00, cpuid],
        [0xe000edf0, 0x30001],
        [0x4004803c, 1],
        [kl ? 0x40048024 : at || sector || core === 'Cortex-M3' ? 0xe0042000 : 0x40015800, code],
        [densityAddress, density],
        [0x40023844, 1 << 14],
        [0x40023c14, part === 0x451 ? 0x2fffaa31 : 0x0fffaa31],
        [uid, 123],
        [uid + 8, uidHigh],
        [sector ? 0x40023c10 : 0x40022010, sector ? 0x80000000 : part === 0x8e06 || part === 0x9e06 ? 0x20080 : 128],
      ]);
      const calls: string[] = [];
      let fail = false;
      let activeAp = 0;
      const c = {
        targetId,
        getActiveCoreIndex: () => activeAp,
        isConnected: () => true,
        getSession: () => ({ activeTransport, link }),
        async readPhysicalMemory(address: number, len: number) {
          if (address === 0xe000edf0) {
            const dhcsr = regs.get(address)!;
            regs.set(address, dhcsr & ~(1 << 24));
            return new Uint8Array(Uint32Array.of(dhcsr).buffer);
          }
          if (dual && address === second) {
            assert.equal(len, bank1.length);
            return bank1.slice();
          }
          if (address === first) {
            assert.equal(len, page.length);
            return page.slice();
          }
          assert.equal(len, 4);
          return new Uint8Array(Uint32Array.of(regs.get(address) ?? 0).buffer);
        },
        async debugPatch({
          device,
          journal,
          restore,
          preflight,
        }: import('../src/engine/webCortex').PatchRequest) {
          assert.equal(device, name);
          assert.deepEqual(journal.identity, part === 0x40000001 ? [part, kib * 1024, cpuid, 0, 123] : [part, kib, 123, 0, uidHigh]);
          assert.deepEqual(Object.keys(journal.original), dual ? [String(first), String(second)] : [String(first)]);
          if (preflight) {
            calls.push('check');
            return;
          }
          assert.equal(JSON.parse(saved.get(link)!).pending, true);
          calls.push(restore ? 'restore' : 'patch');
          if (fail && part === 0x40000001) return; // Transport acknowledged a dropped write.
          for (const [start, data] of [[first, page], [second, bank1]] as const) {
            if (start === second && !dual) continue;
            if (fail && (!dual || start === second)) throw Error('lost receipt');
            data.set(journal.original[start]!);
            if (!restore) {
              for (const address of journal.addresses)
                if (address >= start && address < start + data.length) data.set([0, 190], address - start);
            }
          }
        },
      } as unknown as ConstructorParameters<typeof CortexFlashRun>[0];
      const run = new CortexFlashRun(c, link);
      run.software.add(first + 4);
      run.software.add(first + 6);
      if (part === 0x40000001) {
        await assert.rejects(run.arm(), /target changed/);
        assert.deepEqual(calls, []);
        activeAp = 3;
      }
      if (dual) {
        run.software.add(second + 4);
        run.software.add(second + bank1.length - 2);
      }
      regs.set(part === 0x40000001 ? 0xe000ed00 : densityAddress, at || core === 'Cortex-M0' ? 32 : 0x140040);
      await assert.rejects(run.arm(), /Wrong or busy/);
      assert.deepEqual(calls, []);
      regs.set(densityAddress, density);
      regs.set(0xe000ed00, cpuid);
      if (split || part === 0x451) {
        regs.set(0x40023824, 1 << 14);
        await assert.rejects(run.arm(), /Wrong or busy/);
        regs.set(0x40023824, 0);
        regs.set(0x40013800, 256);
        await assert.rejects(run.arm(), /Wrong or busy/);
        regs.set(0x40013800, 0);
        assert.deepEqual(calls, []);
      }
      await run.arm();
      assert.deepEqual([...page.slice(4, 8)], [0, 190, 0, 190]);
      if (dual) {
        assert.deepEqual([...bank1.slice(-2)], [0, 190]);
        assert.deepEqual([...bank1.slice(4, 6)], [0, 190]);
      }
      const recovery = new CortexFlashRun(c, link);
      const native = saved.get(link)!;
      await assert.rejects(recovery.restore(true, native), /backup changed/);
      assert.equal(saved.get(link), native);
      regs.set(uid, 124);
      await assert.rejects(recovery.restore(true), /Wrong device/);
      regs.set(uid, 123);
      (dual ? bank1 : page)[33] = 2;
      await assert.rejects(recovery.restore(true), /Flash changed/);
      (dual ? bank1 : page)[33] = 1;
      regs.set(0xe000edf0, 0x01030001);
      if (name === 'STM32F407VG') {
        saved.delete(link);
        const { checksum, journal } = JSON.parse(native);
        await assert.rejects(recovery.restore(true, JSON.stringify({ checksum: [], journal })), /checksum/);
        await recovery.restore(true, JSON.stringify({ checksum, journal }, null, 2));
      } else {
        await recovery.restore(true);
      }
      assert.ok(bank1.every((b) => b === 1));
      assert.ok(page.every((b) => b === 1));
      assert.deepEqual(calls, ['check', 'patch', 'check', 'restore']);
      assert.equal(saved.has(link), false);
      fail = true;
      await assert.rejects(run.arm(), part === 0x40000001 ? /Flash page changed/ : /FLM interrupted/);
      assert.equal(JSON.parse(saved.get(link)!).pending, true);
      if (dual) {
        assert.equal(page[5], 190);
        assert.equal(bank1[5], 1);
        const pending = JSON.parse(saved.get(link)!);
        assert.equal(pending.journal.original[first].length, page.length);
        assert.equal(pending.journal.original[second].length, bank1.length);
      }
      await assert.rejects(recovery.restore(true), /Interrupted debug FLM/);
      assert.ok(saved.has(link));
      saved.clear();
    }
  }
});

test('WASM checks the selected capability before requesting the UID', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const { webStepPlan } = await import('../src/engine/webStepPlan');
  const probe = (part: number, cpu: number, code: number, density: number) =>
    webStepPlan<{ reads: number[] }>('cortex_probe', {
      part, pages: 64, regions: [[0, 1024]],
      device: part === 0x1410 ? 'GD32F103C8' : part === 0x2410 ? 'GD32F130C8' : 'GD32E230C8',
      values: [cpu, 0x30001, 0, 0, 128, 0, code, density],
    });
  for (const [device, part, pages, codeStart, values, size] of [
    ['MKL25Z128xxx4', 0x2515, 128, 2048, [0x410cc601, 0x30001, 0, 1, 0, 0, 0x25150008], 0x4004804c],
    ['AT32F415C8T7', 0x7e07, 64, 0x08000000, [0x410fc241, 0x30001, 0, 0, 128, 0, 0x70030109], 0x1ffff7e0],
  ] as const) {
    const request = { device, part, pages, codeStart, regions: [[0, 1024]], values };
    const step = (words: readonly number[]) => webStepPlan<{reads: number[]}>('cortex_probe', { ...request, values: words });
    assert.equal((await step(values.slice(0, 2)))?.reads.includes(size), false);
    assert.equal(await step([...values.slice(0, 6), 0]), null);
    assert.deepEqual((await step(values))?.reads, [size]);
    assert.equal(await webStepPlan('cortex_probe', { ...request, codeStart: 0 }), null);
  }
  // The same code can select different hardware and UID locations by RAM density.
  assert.deepEqual((await probe(0x1410, 0x410fc230, 0x13030410, 0x140040))?.reads,
    [0x1ffff7e8, 0x1ffff7ec, 0x1ffff7f0]);
  assert.deepEqual((await probe(0x2410, 0x410fc230, 0x13030410, 0x80040))?.reads,
    [0x1ffff7ac, 0x1ffff7b0, 0x1ffff7b4]);
  assert.equal(await probe(0x1410, 0x410fc230, 0x13030410, 0x80040), null);
  assert.equal(await probe(0x3410, 0x410cd200, 0x19090410, 0x60040), null);
  assert.equal(await probe(0x3410, 0x410cd200, 0x19080410, 0x80040), null);
  assert.equal(await probe(0x3410, 0x410fc230, 0x19090410, 0x80040), null);
});

test('WASM refuses stale sector tables and a sibling with the same ID and Flash size', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const { webStepPlan } = await import('../src/engine/webStepPlan');
  const request = {
    device: 'GD32F103C8', part: 0x1410, pages: 64, regions: [[0, 1024]],
    values: [0x410fc230, 0x30001, 0, 0, 128, 0, 0x13030410, 0x140040],
  };
  assert.ok(await webStepPlan('cortex_probe', request));
  assert.equal(await webStepPlan('cortex_probe', { ...request, device: 'GD32F101C8' }), null);
  assert.equal(await webStepPlan('cortex_probe', {
    ...request, values: [], regions: [[0, 1024], [32768, 2048]],
  }), null);
});

test('download FLM plans a region-relative sector and rejects stale layouts', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(readFileSync('public/probex-debug.wasm'))));
  const { webStepPlan } = await import('../src/engine/webStepPlan');
  const part = 0x40000022;
  const generic = { part, ap: 0, device: 'Mixed', core: 'Cortex-M4', base: 0, size: 8192,
    regions: [[0, 1024], [2048, 3072]], erased: 0 };
  const checks = [0x410fc241, 0x30001, 0, 0, 0, 0, 0, 0, 0x410fc241, 0x30001, 0];
  const original = { 5120: Array(3072).fill(1) };
  const journal = { identity: [part, 8192, checks[0], 0, 0], original, addresses: [5124] };
  const request = { journal, checks, live: original, restore: false };
  const plan = await webStepPlan<{ Ok: { actions: object; flm: number[]; patched: typeof original } }>(
    'cortex_pages', { ...request, generic });
  assert.deepEqual(plan?.Ok.flm, [5120]);
  assert.deepEqual(plan?.Ok.actions, {});
  assert.deepEqual(plan?.Ok.patched[5120].slice(3, 7), [1, 0, 190, 1]);
  for (const layout of [undefined, { ...generic, regions: [[0, 1024]] }]) {
    const result = await webStepPlan<{Err: string}>('cortex_pages', { ...request, generic: layout });
    assert.ok(result?.Err);
  }
});
