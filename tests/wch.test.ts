// SPDX-License-Identifier: BSD-3-Clause
import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceCapabilities } from '../src/engine/deviceCapabilities';
import { matchesWchId, wchCapabilities, wchCatalog, wchProfile } from '../src/engine/wch';
import { pickerCatalog, pickerGroups } from '../src/engine/targetPickerCatalog';
import { supportsFrame, supportsTransport, supportedTarget } from '../src/engine/platform';
import { parseDebugTransportsResponse, ProbeXControlOp as Op, ProbeXTunnel as Tunnel, ProbeXDebugTransportKind as Link,
  type ProbeXDebugTransportRecord } from '../src/engine/probexProtocol';
import { extractElfFlashSegments, programAndVerifyTarget, resolveBuiltinFlashDriver } from '../src/engine/flashProgrammer';
import type { ProbeXSessionClient } from '../src/engine/probexClient';
import { buildRiscvRv32gcbDemoElf } from './fixtures/demoFirmwareBuilder';

function transport(kind: Link): ProbeXDebugTransportRecord {
  return {kind, name: Link[kind], flags: 0, available: true, maxHz: 2000000,
    freqBitmap: [34,0,0,0], supportedFrequenciesHz: [0, 1000000, 5000000]};
}
const sdi = transport(Link.WchSdi);
const rv = transport(Link.WchRvswd);

test('WCH picker preserves part, package and core identity independently of Cortex pack loading', () => {
  const rows = pickerCatalog([]);
  assert.equal(wchCatalog.length, 114);
  assert.equal(new Set(wchCatalog.map(row => row.id)).size, wchCatalog.length);
  for (const row of wchCatalog) {
    const group = pickerGroups(rows, row.name + ' ' + row.package, 'board');
    assert.ok(group.vendors.get('WCH')?.some(item => item.id === row.id && item.wch === row));
  }
  assert.deepEqual(pickerGroups(rows, 'CH32H417QEU6', 'chip').vendors.get('WCH')?.map(t => t.coreArch).sort(), ['V3F','V5F']);
  assert.equal(pickerGroups(rows, 'CH32M007G8', 'chip').counts.chip, 1);
  assert.equal(pickerGroups(rows, 'CH32F', 'chip').counts.chip, 0);
});

test('wire evidence intersects the live probe clocks without falling back to Arm or JTAG', () => {
  for (const row of wchCatalog) {
    const result = wchCapabilities(row, [rv,sdi,transport(Link.ArmSwd),transport(Link.RiscvJtag)]);
    const expected = row.wire === 'SDI' ? [5] : row.wire === 'RVSWD' ? [6] : row.wire === 'both' ? [5,6] : [];
    assert.deepEqual(result.links, expected.map(kind => ({kind, clocks:[1000000]})));
    assert.deepEqual(wchCapabilities(row, [rv,rv,{...sdi, available:false}]).links, []);
    assert.equal(wchCapabilities(row, []).reason, row.wire ? 'missing-link' : 'unknown-wire');
    assert.equal(wchCapabilities(row).reason, row.wire ? 'probe-unknown' : 'unknown-wire');
    assert.ok(!result.attach && result.debug === !!wchProfile(row.id) && !result.ram && !result.flash && !result.gdb);
  }
});

test('catalog-only and legacy WCH targets cannot send frames, plan ELF writes or use the generic FLM path', async () => {
  const elf = buildRiscvRv32gcbDemoElf();
  const bytes = new Uint8Array([1]);
  for (const id of [...wchCatalog.filter(r => !wchProfile(r.id)).map(r => r.id), 'ch32v307vct6']) {
    assert.equal(supportedTarget(id), undefined);
    const caps = deviceCapabilities(id, null);
    assert.equal(caps.watchpointSlots, 0);
    assert.ok(!caps.attached && !caps.gdb && !caps.canDownload && !caps.canLoadRam && !caps.runControl);
    assert.equal(resolveBuiltinFlashDriver(id), null);
    for (const kind of [Link.WchSdi, Link.WchRvswd, Link.RiscvJtag, Link.ArmSwd]) {
      assert.equal(supportsTransport(id, kind), false);
      assert.equal(supportsFrame(id, Tunnel.Control, Op.CONFIGURE, Uint8Array.of(kind)), false);
    }
    assert.ok(supportsFrame(id, Tunnel.Control, Op.ENUM_DEBUG_TRANSPORTS, bytes));
    for (const tunnel of [Tunnel.RiscvDebug, Tunnel.ArmCoreSight, Tunnel.WchDirect])
      assert.equal(supportsFrame(id, tunnel, 1, bytes), false);
    assert.throws(() => extractElfFlashSegments(elf, id), /WCH/);
    const client = {targetId:id} as ProbeXSessionClient;
    for (const chipId of [id, undefined, 'hpm5100evk']) {
      await assert.rejects(programAndVerifyTarget(client, [{name:'image',address:0x08000000,data:bytes}],
        {chipId,verify:true,resetAfter:true,forceFlmExecution:true,onProgress:()=>assert.fail()}), /WCH/);
    }
  }
});

test('ENUM_DEBUG_TRANSPORTS keeps SDI and RVSWD timings separate and never guesses a WCH clock', () => {
  const row = wchCatalog.find(r => r.wire === 'both')!;
  const data = new Uint8Array(52);
  const view = new DataView(data.buffer);
  data[0] = 2;
  for (const [index,kind] of [Link.WchSdi, Link.WchRvswd].entries()) {
    const offset = 4 + index * 24;
    data[offset] = kind;
    data[offset + 1] = 1;
    view.setUint32(offset + 4, 10000000, true);
  }
  const read = () => wchCapabilities(row, parseDebugTransportsResponse(data)).links;
  assert.deepEqual(read(), []);
  view.setUint32(12, 1 << 9, true);
  view.setUint32(36, 1 << 5, true);
  assert.deepEqual(read(), [{kind:5,clocks:[9000000]}, {kind:6,clocks:[5000000]}]);
  data[5] = 0;
  assert.deepEqual(read(), [{kind:6,clocks:[5000000]}]);
});

import { existsSync, readFileSync } from 'node:fs';
import { programWch, wchPlan } from '../src/engine/wchLoader';

const segment = (address:number, ...values:number[]) => ({address,data:Uint8Array.from(values),name:'test'});

test('WCH common windows reject mixed aliases, gaps, overlap and reserved vector SRAM', () => {
  for (const row of wchCatalog) {
    const p = wchProfile(row.id);
    if (!p || p.mode==='debug') continue;
    assert.equal(wchPlan(p,[segment(p.flashStart,3)]).segments[0]!.address,p.mode==='isp'?0:0x08000000+p.flashStart);
    assert.equal(wchPlan(p,[segment(p.ramStart,3)]).kind,'ram');
    for (const image of [[segment(0,1),segment(0x8000004,2)],[segment(0,1),segment(p.ramStart,1)],
      [segment(0,1,2),segment(1,2)],[segment(p.ramStart-1,1)],[segment(p.flashStart+p.codeKB*1024-1,3,4)],
      [segment(p.ramStart+p.ramKB*1024,3)]]) assert.throws(()=>wchPlan(p,image));
  }
});

test('WCH transactions preserve sparse sectors and workspace, stop on wrong ID, verify error or disconnect', async t => {
  t.mock.method(globalThis,'fetch', async (url:string) => new Response(readFileSync(url.endsWith('wch-ch569.bin') && process.env.WCH_LOCAL_ISP ? process.env.WCH_LOCAL_ISP : 'public'+url)));
  for (const link of ['tauri-usb','webusb']) for (const {id} of wchCatalog) {
    const p = wchProfile(id);
    if (!p || p.mode==='debug') continue;
    const isp = p.mode === 'isp';
    const compact = !isp && p.mode !== 'fast';
    const base = isp ? 0 : 0x8000000+p.flashStart, ramBase = isp || compact ? p.ramStart : 0x20000000;
    const load = isp || compact ? p.ramStart : 0x20000400, buf = isp ? 4096 : compact ? 1024 : 0x1400;
    const unit = p.sector, chunk = isp ? 256 : compact ? Math.min(512,unit) : unit;
    const kind = p.wire==='SDI' || (p.wire==='both' && link==='webusb') ? 5 : 6;
    assert.equal(supportsTransport(id,kind),true);
    assert.equal(supportsTransport(id,11-kind),p.wire==='both');
    for (const fault of ['none','id','verify','disconnect','ram','restore','cleanup','busy','entry',...(isp ? ['remap'] : p.mode==='shared' ? ['peer','geometry'] : [])]) {
      if (isp && p.local && !(p.driver==='ch569' && process.env.WCH_LOCAL_ISP) && !existsSync('public/loaders/wch-'+p.driver+'.bin') && fault!=='ram') continue;
      const ram = new Uint8Array(compact ? 2048 : 65536).fill(37), flash = new Uint8Array(2*unit).fill(42);
      const regs: Map<number,number> = new Map(p.mode!=='fast' ? [] : [[0xf12,parseInt(p.marchid,16)],[0xf13,parseInt(p.mimpid,16)]]);
      const chip = isp ? p.ids[0]! : parseInt(p.patterns[0]!.replace('x','a'),16);
      assert.ok(matchesWchId(p,chip) && !matchesWchId(p,chip^1));
      let connected = true, erased = 0, programmed = 0, writes = 0, cleanup = 0;
      const activeTransport = {wchTargetId:id,kind,arch:'RISCV_RV32',idcodeOrDpidr:chip,
        rv:{step:true,registers:true,progbufMethod:true,fenceI:true}};
      const client = {
        targetId:id,getSession:()=>({activeTransport,link}), getActiveCoreIndex:()=>p.hart,
        checkWchPeer:async()=>{if(fault==='peer')throw Error('peer running');},
        isConnected:()=>connected, hasRvTriggers:()=>false,halt:async()=>{},fenceI:async()=>{},
        readWchIspIdentity:async()=>fault==='id'?0:chip,
        readProgbuf:async (a:number,n:number) => a===p.idAddress ? new Uint8Array(Uint32Array.of(fault==='id'?0:chip).buffer)
          : a===0x4002202c ? Uint8Array.of(0,0,0,(unit===8192)!==(fault==='geometry')?16:0)
          : a===p.idAddress+3 ? Uint8Array.of(fault==='remap'?16:0) : a>=0x20000000 ? ram.slice(a-ramBase,a-ramBase+n) : flash.slice(a-base,a-base+n),
        writeProgbuf:async(a:number,data:Uint8Array)=>{assert.ok(connected); writes++;ram.set(data,a-ramBase);},
        readRv32Registers:async (r:number[])=>r.map(x=>{assert.ok(x<0x1000+p.gprs);return regs.get(x)??0;}),
        writeRv32Registers:async (pairs:[number,number][])=>{assert.ok(connected);for(const [r,v] of pairs) regs.set(r,v);
          if(fault==='restore' && pairs.length>10) regs.set(0x1001,0xdead);},
        resume:async()=>{
          const off = regs.get(0x100b)!;
          switch(regs.get(0x7b1)!-load) {
            case 0:break;
            case 20:cleanup++;if(fault==='cleanup') throw Error('deinit failed');break;
            case 16:ram.set(new Uint8Array(Uint32Array.of(p.loaderKB*1024,p.mode==='buffered'?unit:compact?2:256,unit,unit).buffer),buf);break;
            case 4:flash.fill(255,off,off+unit);erased++;if(fault==='disconnect')connected=false;break;
            case 8:flash.set(ram.slice(buf,buf+chunk),off);programmed++;if(fault==='verify')flash[off]=0;break;
            default:assert.fail();
          }
          regs.set(0x7b0,0x8043);regs.set(0x100a,fault==='busy' && erased ? 2 : 0);
        },
        pollTargetHalted:async()=>({halted:true,pc:load+24}),markTargetLost:()=>{connected=false;},
      } as unknown as ProbeXSessionClient;
      const run = fault==='entry'
        ? programWch(client,id,[segment(base,7,9)],p.flashStart)
        : programWch(client,id,[segment(fault==='ram'?p.ramStart:p.flashStart+unit-1,7,9)]);
      if (fault==='entry') {
        await run;
        assert.equal(regs.get(0x7b1),p.flashStart);
        continue;
      }
      if (fault==='restore' || fault==='cleanup' || fault==='busy') {
        await assert.rejects(run,fault==='restore'?/restore mismatch/:fault==='cleanup'?/deinit failed/:/loader status 2/);
        assert.equal(connected,false);
        if (fault==='busy') assert.equal(programmed+cleanup,0);
        continue;
      }
      if (fault==='peer' || fault==='geometry') {
        await assert.rejects(run,/peer running|erase mode mismatch/);
        assert.equal(writes+erased+programmed,0);
      } else if (fault==='remap') {
        await assert.rejects(run,/remap/);
        assert.equal(writes+erased+programmed,0);
      } else if (fault==='ram') {await run;assert.equal(erased,0);assert.equal(ram[p.ramStart-ramBase],7);}
      else if (fault==='none') {
        await run;
        assert.equal(programmed,2*unit/chunk);
        assert.deepEqual([...flash.slice(unit-2,unit+2)],[42,7,9,42]);
        assert.ok(ram.every(b=>b===37));
      } else {
        await assert.rejects(run, fault==='id'?/identity/:/possibly modified/);
        assert.equal(erased,fault==='id'?0:1);
        if (fault==='id') assert.equal(writes,0);
        if (fault==='disconnect') assert.equal(programmed,0);
      }
    }
  }
});

test('EVT density windows and confirmation ranges use normal erase units, not fast pages', () => {
  assert.equal(wchCatalog.filter(r=>wchProfile(r.id)).length,106);
  for (const [key,kib,ram,sector] of [
    ['ch32m030c8',64,12,128], ['ch32v002a4m6',16,4,256], ['ch32v003f4p6',16,2,1024], ['ch32v203f6p6',32,10,4096],
    ['ch32v203c8t6',64,20,4096], ['ch32v307vct6',128,32,4096],
  ] as const) {
    const p = wchProfile('wch:'+key)!;
    assert.notEqual(p.mode,'debug');
    if (p.mode==='debug') throw Error(key);
    assert.deepEqual([p.codeKB,p.ramKB],[kib,ram]);
    assert.deepEqual(wchPlan(p,[segment(sector-1,1,2)]).ranges,[{start:0x08000000,end:0x08000000+2*sector}]);
  }
  for (const id of ['ch32v103c6t6','ch32v103c8u6','ch32v203c6u6'])
    assert.equal(wchProfile('wch:'+id),undefined);
});

test('CH5xx plans physical ROM at zero and requires the matching ISP before any target operation', async t => {
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:404}));
  for (const {id,isp} of wchCatalog) {
    if (!isp) continue;
    const p = wchProfile(id)!;
    assert.deepEqual(wchPlan(p,[segment(0,7)]).ranges,[{start:0,end:isp.sector}]);
    assert.throws(()=>wchPlan(p,[segment(0x08000000,7)]));
    const activeTransport = {wchTargetId:id,kind:6,arch:'RISCV_RV32',idcodeOrDpidr:isp.ids[0],
      rv:{step:true,registers:true,progbufMethod:true,fenceI:true}};
    const client = {getSession:()=>({activeTransport}),getActiveCoreIndex:()=>0,hasRvTriggers:()=>false,
      halt:()=>assert.fail()} as unknown as ProbeXSessionClient;
    await assert.rejects(programWch(client,id,[segment(0,7)]),isp.local?/Local WCH ISP/:/Missing WCH/);
  }
});

test('WCH series windows exclude larger packages and data flash', () => {
  for (const [name,kib,unit] of [['ch586',448,4096],['ch587',448,4096],['ch595',240,2048],['ch596',240,2048]] as const) {
    const p = wchProfile('wch:'+name)!;
    assert.equal(p.mode,'isp');
    assert.deepEqual(wchPlan(p,[segment(kib*1024-1,7)]).ranges,[{start:kib*1024-unit,end:kib*1024}]);
    assert.throws(()=>wchPlan(p,[segment(kib*1024,7)]));
    assert.throws(()=>wchPlan(p,[segment(0x20000000+(unit===2048?32:256)*1024,7)]));
  }
});

test('shared silicon IDs do not transfer a verified session to a different profile', () => {
  for (const [from,to,chip] of [['ch586','ch587',0x89],['ch584','ch592',0x92],['ch569','ch571',0x71]] as const) {
    const activeTransport = {kind:6,arch:'RISCV_RV32',idcodeOrDpidr:chip,wchTargetId:'wch:'+from,
      rv:{step:true,registers:true,progbufMethod:true,fenceI:true}};
    for (const link of ['webusb','tauri-usb']) {
      const session = {activeTransport,link} as ReturnType<ProbeXSessionClient['getSession']>;
      assert.ok(deviceCapabilities('wch:'+from,session).canDownload);
      assert.equal(deviceCapabilities('wch:'+to,session).attached,false);
      assert.equal(deviceCapabilities('wch:'+to,session).canDownload,false);
    }
  }
});

test('X315 and X305 include all 1920 pages, independent of the EVT linker window', () => {
  for (const name of ['ch32x315','ch32x305']) {
    const p = wchProfile('wch:'+name)!;
    assert.equal(p.mode,'fast');
    for (const base of [0,0x08000000]) {
      assert.deepEqual(wchPlan(p,[segment(base+0x2ffff,1,2)]).ranges,
        [{start:0x0802f000,end:0x08031000}]);
      assert.deepEqual(wchPlan(p,[segment(base+0x77fff,1)]).ranges,
        [{start:0x08077000,end:0x08078000}]);
      assert.throws(()=>wchPlan(p,[segment(base+0x77fff,1,2)]));
      assert.throws(()=>wchPlan(p,[segment(base+0x78000,1)]));
    }
  }
});
