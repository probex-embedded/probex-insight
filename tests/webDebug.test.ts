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
