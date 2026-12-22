// SPDX-License-Identifier: BSD-3-Clause
import type { FlashSegment } from './flashProgrammer';
import type { ProbeXSessionClient } from './probexClient';
import { checkBytes, overlaySector } from './hpmXpiLoader';
import { matchesWchId, wchProfile, type WchDebugProfile, type WchProfile } from './wch';
import { deviceCapabilities } from './deviceCapabilities';


const compactDigest = 'e85b7ff6576c358fa84f0d769b71a006da4a538a522c8af0d550969bb84e366c';
const DCSR = 0x7b0, DPC = 0x7b1, STATUS = 0x300, RA = 0x1001, A0 = 0x100a;
const digest = '3dc992591e7fa5f3543a68c4f044f89de863fe162a77755d1b22f57cacdc508c';

export function wchPlan(p: WchDebugProfile, input: FlashSegment[]) {
  if (p.mode === 'debug') throw Error('WCH debug only: missing download profile');
  const BASE = p.mode === 'isp' ? 0 : 0x08000000;
  const SECTOR = p.sector;
  if (!input.length) throw Error('Empty WCH image');
  const sectors = new Set<number>();
  let end = 0;
  let view: number | undefined;
  const segments = input.map(({address, data, name}) => {
    const start = address >= p.ramStart ? p.ramStart : address >= BASE ? BASE : 0;
    const minimum = start === p.ramStart ? start : start+p.flashStart;
    const size = (start === p.ramStart ? p.ramKB : p.codeKB) * 1024;
    if (!Number.isInteger(address) || !data.length || address < end || address < minimum || address + data.length > minimum + size)
      throw Error('Invalid, overlapping or out-of-range WCH segment');
    if (view !== undefined && view !== start) throw Error('Mixed WCH RAM or Flash aliases');
    view = start;
    end = address + data.length;
    if (start !== p.ramStart) {
      for (let off = Math.floor((address-start)/SECTOR)*SECTOR; off < end-start; off += SECTOR)
        sectors.add(BASE + off);
    }
    return {address: address + (start === 0 ? BASE : 0), data, name};
  });
  const spans = sectors.size ? [...sectors].map(address => ({address, length:SECTOR}))
    : segments.map(s => ({address:s.address, length:s.data.length}));
  const ranges: {start:number; end:number}[] = [];
  for (const {address,length} of spans) {
    const last = ranges.at(-1);
    if (last?.end === address) last.end += length;
    else ranges.push({start:address, end:address+length});
  }
  return {kind: sectors.size ? 'flash' : 'ram', segments, sectors:[...sectors], ranges};
}

async function loader(p:WchProfile) {
  const mode = p.mode;
  const compact = mode !== 'fast' && mode !== 'isp';
  const shared = mode === 'shared';
  const expected = shared ? (p.hart ? '6382164234ddd9118669b6a356e81e611ee8c3a3a636f095dafd24c515f9f01a'
    : 'ee9190b3481f8b343e408fd27d3bb0f39156f3907b8460eba1c31c8b11d956b8') : p.mode === 'isp' ? p.digest : mode === 'buffered' ? '6d31b18347267abbcb90a2f795cfa16ea0a71667ad68812b36b8502a3f381f13'
    : compact ? compactDigest : digest;
  const res = await fetch('/loaders/wch-'+(shared ? 'shared-'+p.hart : p.mode === 'isp' ? p.driver : compact ? mode : 'code')+'.bin');
  if (p.mode === 'isp' && p.local && (!res.ok || res.headers.get('content-type')?.includes('text/html')))
    throw Error('Local WCH ISP loader required. See docs/wch-riscv.md');
  if (!res.ok) throw Error('Missing WCH Flashloader');
  const image = new Uint8Array(await res.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', image));
  if (image.length > (compact ? 1024 : 4096) || Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('') !== expected)
    throw Error('Invalid WCH Flashloader');
  return image;
}

// The confirmed operation owns a single transport generation. Never run cleanup
// on a replacement connection, or while SRAM may still contain executing code.
export async function programWch(client: ProbeXSessionClient, id: string, input: FlashSegment[], entry?: number) {
  const p = wchProfile(id);
  const session = client.getSession(), active = session?.activeTransport;
  if (!p || p.mode === 'debug' || !active || !matchesWchId(p,active.idcodeOrDpidr) ||
      !deviceCapabilities(id, session, client.getActiveCoreIndex()).canDownload || client.hasRvTriggers())
    throw Error('WCH download requires matching hardware, register and memory access, and no active triggers');
  const plan = wchPlan(p,input.map(s=>({...s,data:s.data.slice()})));
  const guard = () => {
    const now = client.getSession();
    if (!client.isConnected() || client.targetId !== id || now?.activeTransport !== active ||
        now.targetLost || now.reconnectRequired || now.streaming || client.getActiveCoreIndex() !== p.hart)
      throw Error('WCH session changed');
  };
  const read = async (addr:number,len:number) => {
    guard();
    const bytes = await client.readProgbuf(addr,len);
    guard();
    if (bytes.length !== len) throw Error('Short WCH read');
    return bytes;
  };
  const write = async (addr:number,data:Uint8Array) => {
    guard();
    await client.writeProgbuf(addr,data);
    checkBytes(data, await read(addr,data.length), addr);
  };
  const flash = plan.kind === 'flash';
  // ELF entry is a VMA. Compare it with normalized LMAs without accepting a
  // second alias in the image or extending the selected hart's Flash window.
  const pc = entry !== undefined && flash && p.mode !== 'isp' && entry < 0x08000000
    ? entry + 0x08000000 : entry;
  if (pc !== undefined && (!Number.isSafeInteger(pc) || pc % 2 || entry! < 0 ||
      !plan.segments.some(s => pc >= s.address && pc+2 <= s.address+s.data.length)))
    throw Error('WCH entry outside image');
  const isp = p.mode === 'isp';
  const BASE = isp ? 0 : 0x08000000+p.flashStart;
  const compact = !isp && p.mode !== 'fast';
  const SECTOR = p.sector, LOAD = isp || compact ? p.ramStart : 0x20000400;
  const BUFFER = LOAD + (compact ? 1024 : 4096), chunk = isp ? 256 : compact ? Math.min(512,SECTOR) : SECTOR;
  const STACK = BUFFER + (isp ? 2048 : compact ? 1024 : SECTOR + 1024);
  const image = flash ? await loader(p) : null;
  guard();
  await client.halt(false);
  if (isp) {
    if (await client.readWchIspIdentity(p,guard) !== active.idcodeOrDpidr) throw Error('WCH identity mismatch');
    if (flash && ((await read(p.idAddress+3,1))[0]! & 16)) throw Error('WCH Flash remap active');
  } else {
    const word = await read(p.idAddress,4);
    const chip = new DataView(word.buffer,word.byteOffset).getUint32(0,true);
    if (chip !== active.idcodeOrDpidr) throw Error('WCH identity mismatch');
  }
  guard();
  if (p.mode === 'fast') {
    const [arch,impl] = await client.readRv32Registers([0xf12,0xf13]);
    if (arch !== parseInt(p.marchid,16) || impl !== parseInt(p.mimpid,16)) throw Error('WCH identity mismatch');
  }
  if (p.mode === 'shared') {
    await client.checkWchPeer(guard);
    if (flash) {
      const cfg = await read(0x4002202c,4);
      if ((cfg[3]! & 16 ? 8192 : 4096) !== SECTOR) throw Error('WCH erase mode mismatch');
    }
  }
  if (!image) {
    for (const s of plan.segments) await write(s.address,s.data);
    guard();
    await client.fenceI();
  } else {
    const regs = [DCSR, STATUS, DPC, ...Array.from({length:p.gprs-1},(_,i)=>RA+i)];
    guard();
    const saved = await client.readRv32Registers(regs);
    if (saved.length !== regs.length) throw Error('Short WCH register snapshot');
    const ram = await read(LOAD, STACK-LOAD);
    let executing = false, initialized = false, restored = false, controllerUncertain = false, last = 'none', affected = 'none';
    async function call(offset:number,...args:number[]) {
      guard();
      const params: [number,number][] = args.map((arg,i)=>[A0+i,arg]);
      await client.writeRv32Registers([...params,[RA,LOAD+24],[RA+1,STACK],[DPC,LOAD+offset]]);
      guard();
      executing = true;
      await client.resume();
      const deadline = performance.now()+5000;
      for (;;) {
        guard();
        const stop = await client.pollTargetHalted();
        guard();
        if (stop.halted) {
          const [csr,result] = await client.readRv32Registers([DCSR,A0]);
          guard();
          if (stop.pc !== LOAD+24 || ((csr!>>>6)&7)!==1) throw Error('Unexpected WCH stop');
          executing = false;
          if (result !== 0) {
            // A busy timeout can outlive the loader's return to EBREAK.
            controllerUncertain = result === 2;
            throw Error('WCH loader status '+result);
          }
          return;
        }
        if (performance.now() >= deadline) throw Error('WCH loader timeout');
        await new Promise(r=>setTimeout(r,2));
      }
    }
    async function cleanup() {
      if (executing) return;
      try {
        if (initialized && !controllerUncertain) await call(20);
      } catch (error) {
        controllerUncertain = true;
        throw error;
      } finally {
        if (!executing) await restore();
      }
    }
    async function restore() {
      await write(LOAD,ram);
      guard();
      await client.fenceI();
      guard();
      await client.writeRv32Registers(regs.map((reg,i)=>[reg,saved[i]!]));
      guard();
      const actual = await client.readRv32Registers(regs);
      // DCSR.cause is read-only and reflects the loader's EBREAK.
      if (actual.length !== regs.length || regs.some((reg,i) =>
        ((actual[i]! ^ saved[i]!) & (reg === DCSR ? ~0x1c0 : -1)) !== 0))
        throw Error('WCH register restore mismatch');
      restored = true;
    }
    try {
      try {
        await write(LOAD,image);
        guard();
        await client.fenceI();
        guard();
        await client.writeRv32Registers([[DCSR,(saved[0]! & ~7)|0xb003],[STATUS,saved[1]! & ~0x2000f]]);
        const [csr,status] = await client.readRv32Registers([DCSR,STATUS]);
        if ((csr! & 0x8007)!==0x8003 || status === undefined || status & 0x2000f) throw Error('WCH debug setup failed');
        await call(0,BASE,p.loaderKB*1024,active.idcodeOrDpidr,...(isp || compact ? [p.idAddress,SECTOR] : []));
        initialized = true;
        await call(16,BASE,BUFFER);
        const info = await read(BUFFER,16);
        const dv = new DataView(info.buffer,info.byteOffset);
        if ([p.loaderKB*1024,p.mode === 'buffered' ? SECTOR : compact ? 2 : 256,SECTOR,SECTOR].some((n,i)=>dv.getUint32(i*4,true)!==n))
          throw Error('WCH geometry mismatch');
        for (const base of plan.sectors) {
          const before = await read(base,SECTOR);
          const after = overlaySector(base,before,plan.segments);
          if (after.some((v,i)=>v!==before[i])) {
            await write(BUFFER,after.subarray(0,chunk));
            affected = '0x'+base.toString(16)+'..0x'+(base+SECTOR-1).toString(16);
            await call(4,BASE,base-BASE,SECTOR);
            for (let pos=0; pos<SECTOR; pos+=chunk) {
              if (pos) await write(BUFFER,after.subarray(pos,pos+chunk));
              await call(8,BASE,base-BASE+pos,BUFFER,chunk);
            }
            checkBytes(after,await read(base,SECTOR),base);
          }
          last = '0x'+(base+SECTOR-1).toString(16);
          affected = 'none';
        }
      } finally {
        await cleanup();
      }
    } catch (error) {
      if ((!restored || controllerUncertain) && client.getSession()?.activeTransport === active)
        client.markTargetLost();
      throw Error('WCH last verified '+last+', possibly modified '+affected+': '+String(error), {cause:error});
    }
  }
  guard();
  if (entry !== undefined) {
    try {
      await client.writeRv32Registers([[DPC,entry]]);
      guard();
      if ((await client.readRv32Registers([DPC]))[0] !== entry) throw Error('WCH entry PC mismatch');
    } catch (error) {
      if (client.getSession()?.activeTransport === active) client.markTargetLost();
      throw error;
    }
  }
  guard();
}
