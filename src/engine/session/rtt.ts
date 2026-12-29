// SPDX-License-Identifier: BSD-3-Clause
import { memoryProfile } from '../targetRegions';
import { ramPolicy, sbaAddress } from '../targetMemory';
import { findChipById } from '../chipDatabase';
import {
  buildArmRttPayload,
  buildRiscvRttSbaPayload,
  parseArmRttResponse,
  parseRiscvRttSbaResponse,
  ProbeXDebugTransportKind,
  ProbeXStatus,
  ProbeXArmOp,
  ProbeXRiscvOp,
  ProbeXTunnel,
} from '../probexProtocol';
import type { IProbeXFrameTransport, TauriInternalsLike } from '../probeTypes';
import { ProbeXTauriUsbTransport } from '../transport/tauriUsb';
import type { ProbeXSessionClient } from '../probexClient';
import { ProbeXResponseError } from './requestQueue';
import { RttUnavailable } from '../rttPoll';
import type { NativePoll } from './nativePoll';
import { cortexTransportTarget, cortexTargetAp } from '../targetProfile';

type RttClient = Pick<ProbeXSessionClient, 'getSession' | 'targetId' | 'getActiveCoreIndex' | 'request' | 'readSba' | 'armMonitorBase' | 'startDesktopPoll'>;

export class RttChannel {
  constructor(
    private readonly client: RttClient,
    private readonly transport: IProbeXFrameTransport,
    private readonly resolveBuffer: RttChannel['rvRttBuffer'],
  ) {}

  private get session() { return this.client.getSession(); }

  async readSystemView(ctrl:number,receive:(data:Uint8Array,channel:number)=>void,stopped:()=>boolean){
    const web = this.session?.link === 'webusb';
    const host = (globalThis as typeof globalThis & { __TAURI_INTERNALS__?: TauriInternalsLike }).__TAURI_INTERNALS__;
    if (!web && !host) throw Error('Missing SystemView transport');
    const sessionId = this.transport instanceof ProbeXTauriUsbTransport ? this.transport.usbSessionId : undefined;
    const invoke=async(op:string,route:number[]=[])=>new Uint8Array(await host!.invoke<ArrayBuffer>('trace_rtt',{op,route,sessionId}));
    const header=await this.client.readSba(this.rttAddress(ctrl,24),24);
    const dv=new DataView(header.buffer,header.byteOffset);
    const up=dv.getUint32(16,true), down=dv.getUint32(20,true);
    if(new TextDecoder().decode(header.slice(0,10))!=='SEGGER RTT'||up>16||down>16)throw Error('RTT 未初始化');
    const name=async(index:number)=>{
      const desc=await this.client.readSba(this.rttAddress(ctrl+24+index*24,4),4);
      const ptr=new DataView(desc.buffer,desc.byteOffset).getUint32(0,true);
      if(!ptr)return '';
      const addr=this.rttAddress(ptr,8,true);
      return new TextDecoder().decode(await this.client.readSba(addr,8)).split('\0')[0];
    };
    let channel=-1;
    for(let i=0;i<Math.min(up,down);i++){
      if(await name(i)==='SysView'&&await name(up+i)==='SysView'){channel=i;break}
    }
    if(channel<0)throw Error('没有找到 SysView RTT 上下行通道，请使用启用了 SEGGER SystemView 的固件');
    const rx=await this.resolveBuffer(ctrl,channel,false,true);
    const tx=await this.resolveBuffer(ctrl,channel,true,true);
    const command=async(code:number)=>{
      const reply=await this.client.request(ProbeXTunnel.RiscvDebug,ProbeXRiscvOp.RTT_WRITE_DOWN_SBA,
        buildRiscvRttSbaPayload({...tx,channel,limit:1,downData:Uint8Array.of(code)}));
      if(reply.payload.length !== 10 || parseRiscvRttSbaResponse(reply.payload).confirmed!==1)throw Error('SystemView 命令未写入');
    };
    const limit=Math.min(4096,this.session!.hello.probePayloadMax-10,this.session!.limits.respMax-10);
    if (limit < 1) throw Error('Invalid SystemView payload limit');
    const payload = buildRiscvRttSbaPayload({...rx, channel, limit});
    if (stopped()) return;
    await command(2);
    if (web) {
      const read = async () => {
        const reply = await this.client.request(ProbeXTunnel.RiscvDebug, ProbeXRiscvOp.RTT_READ_UP_SBA, payload);
        const { data, confirmed } = parseRiscvRttSbaResponse(reply.payload);
        if (confirmed !== data.length || confirmed > limit) throw Error('Invalid SystemView RTT length');
        return data;
      };
      // Drain the previous recording. Never interleave reads or queue unbounded USB work.
      const active = () => !stopped() && this.session?.streaming;
      await new Promise(resolve => setTimeout(resolve, 80));
      let drained = 0;
      while (active()) {
        const bytes = await read();
        if (!bytes.length) break;
        drained += bytes.length;
        if (drained > rx.cap) throw Error('SystemView failed to stop');
        receive(bytes, -1);
      }
      if (!active()) return;
      try {
        await command(1);
        while (active()) {
          const bytes = await read();
          if (bytes.length) receive(bytes, channel);
          else await new Promise(resolve => setTimeout(resolve, 4));
        }
      } finally {
        if (this.session?.activeTransport) await command(2);
      }
      return;
    }
    const route = Array.from(payload);
    await invoke('start',route);
    try{
      // Drain pre-session bytes before requesting a fresh Sync/Init record.
      await new Promise(resolve=>setTimeout(resolve,80));
      receive(await invoke('read'),-1);
      await command(1);
      while(!stopped()&&this.session?.streaming){
        await new Promise(resolve=>setTimeout(resolve,40));
        receive(await invoke('read'),channel);
      }
    }finally{
      try{if(this.session?.activeTransport)await command(2)}
      finally{receive(await invoke('stop'),channel)}
    }
  }

  private rttAddress(addr: number, length: number, allowFlash = false) {
    const chip = this.client.targetId;
    const device = findChipById(chip);
    if (allowFlash && device && addr >= device.flashBase && addr + length <= device.flashBase + device.flashSizeKB * 1024) return addr;
    if (!memoryProfile(chip)) return sbaAddress(this.client.targetId, this.client.getActiveCoreIndex(), addr, length);
    const region = ramPolicy(chip, addr, length, this.client.getActiveCoreIndex());
    if (!region) throw Error('RTT address outside target RAM');
    return region.bus;
  }

  async rvRttBuffer(ctrl: number, channel: number, down: boolean, binary=false, current = () => true) {
    const bus = (addr: number, length: number) => this.rttAddress(addr, length);
    if (!Number.isInteger(channel) || channel < 0 || channel > 15 || !ctrl || (ctrl & 3)) {
      throw new Error('Invalid RTT channel or control block');
    }
    const ctrlSba = bus(ctrl, 24);
    const header = await this.client.readSba(ctrlSba, 24);
    if (!current()) throw Error('RTT poll cancelled');
    const view = new DataView(header.buffer, header.byteOffset);
    const up = view.getUint32(16, true), dn = view.getUint32(20, true);
    if (new TextDecoder().decode(header.subarray(0, 10)) !== 'SEGGER RTT' ||
        up > 16 || dn > 16 || channel >= (down ? dn : up)) {
      throw new Error('RTT control block not initialized or channel unavailable');
    }
    const address = ctrl + 24 + 24 * (channel + (down ? up : 0));
    bus(ctrl, address + 24 - ctrl); // The firmware indexes descriptors relative to ctrlSba.
    const desc = await this.client.readSba(bus(address, 24), 24);
    if (!current()) throw Error('RTT poll cancelled');
    const ring = new DataView(desc.buffer, desc.byteOffset);
    const cpuBuf = ring.getUint32(4, true), cap = ring.getUint32(8, true);
    const namePtr=ring.getUint32(0,true);
    if(memoryProfile(this.client.targetId) && !binary && namePtr && channel>0){
      const address=this.rttAddress(namePtr,8,true);
      const name=new TextDecoder().decode(await this.client.readSba(address,8));
      if(name==='SysView\0')throw Error('SysView 是二进制通道，请在 RTOS Trace 中采集');
    }
    if (!cpuBuf || cap < 2 || ring.getUint32(12, true) >= cap || ring.getUint32(16, true) >= cap) {
      throw new Error('Invalid SEGGER RTT ring descriptor');
    }
    return { cpuBuf, ctrlSba, bufSba: bus(cpuBuf, cap), cap };
  }

  // A DPv3 target says nothing about the connected probe's RTT firmware.
  // Share the first query between terminal input and output on this attachment.
  private readonly rttCaps = new WeakMap<object, Promise<boolean>>();

  private async queryRttCaps(jtag: boolean) {
    try {
      const { payload } = await this.client.request(
        ProbeXTunnel.ArmCoreSight, ProbeXArmOp.GET_DFP_CAPS, Uint8Array.of(2),
      );
      if (payload.length !== 12 || payload[0] !== 2 || !payload[1] ||
          !new DataView(payload.buffer, payload.byteOffset).getUint32(8, true))
        throw new RttUnavailable('探针返回的 APv2 RTT 能力描述无效，请检查固件版本。');
      if (jtag) return !!(payload[2]! & 0x40) && !!(payload[7]! & 0x02);
      return !!(payload[2]! & 0x20) && !!(payload[5]! & 0x80);
    } catch (error) {
      if (error instanceof ProbeXResponseError &&
          [ProbeXStatus.UNSUPPORTED_OPCODE, ProbeXStatus.LENGTH_MISMATCH,
            ProbeXStatus.INVALID_ARGUMENT].includes(error.frame.aux)) return false;
      throw error;
    }
  }

  private async rttBase(active: { kind: ProbeXDebugTransportKind }, ap: number) {
    const base = await this.client.armMonitorBase(ap);
    if (active !== this.session?.activeTransport) throw Error('RTT session changed');
    if (base === undefined) return;
    const jtag = active.kind === ProbeXDebugTransportKind.ArmJtag;
    let caps = this.rttCaps.get(active);
    if (!caps) {
      caps = this.queryRttCaps(jtag).catch(error => {
        this.rttCaps.delete(active);
        throw error;
      });
      this.rttCaps.set(active, caps);
    }
    if (!await caps) throw new RttUnavailable(`当前探针固件不支持 ${jtag ? 'JTAG' : 'SWD'} APv2 RTT，请升级探针固件后重新连接。`);
    return base;
  }

  private auto?: NativePoll;

  stopAuto() {
    const poll = this.auto;
    if (!poll) return;
    return poll.stop().finally(() => {
      if (this.auto === poll) this.auto = undefined;
    });
  }

  async startAuto(ctrlAddr: number, channel: number, periodUs: number, current: () => boolean) {
    const active = this.session?.activeTransport;
    if (!(this.transport instanceof ProbeXTauriUsbTransport) || active?.arch !== 'ARM_CORTEX_M') return;
    const ap = cortexTargetAp(cortexTransportTarget(this.client.targetId), this.client.getActiveCoreIndex());
    const apv2Base = await this.rttBase(active, ap);
    if (!current() || this.session?.streaming || active !== this.session?.activeTransport ||
        ap !== cortexTargetAp(cortexTransportTarget(this.client.targetId), this.client.getActiveCoreIndex()))
      throw Error('RTT session changed');
    const payload = buildArmRttPayload({ ctrlAddr, channel, clockHz: active.clockHz,
      limit: 512, ap, apv2Base, jtag: active.kind === ProbeXDebugTransportKind.ArmJtag });
    const poll = this.client.startDesktopPoll({ periodUs, rtt: Array.from(payload) });
    if (!poll) throw Error('Desktop RTT unavailable');
    this.auto = poll;
    poll.onClosed(() => {
      if (this.auto === poll) this.auto = undefined;
    });
    try {
      await poll.ready();
      return poll;
    } catch (error) {
      if (this.auto === poll) this.auto = undefined;
      throw error;
    }
  }

  public async pollRttUp(ctrlAddr: number, channel = 0, current = () => true, decoder?: TextDecoder): Promise<string> {
    const active = this.session?.activeTransport;
    if (!active) throw new Error('请先 Attach 一个调试通道。');
    if (active.arch === 'ARM_CORTEX_M') {
      const ap = cortexTargetAp(cortexTransportTarget(this.client.targetId), this.client.getActiveCoreIndex());
      const apv2Base = active.kind === ProbeXDebugTransportKind.ArmJtag || ((active.idcodeOrDpidr >>> 12) & 15) === 3
        ? await this.rttBase(active, ap) : undefined;
      if (active !== this.session?.activeTransport ||
          ap !== cortexTargetAp(cortexTransportTarget(this.client.targetId), this.client.getActiveCoreIndex()))
        throw Error('ARM RTT target changed');
      if (!current()) return '';
      const res = await this.client.request(
        ProbeXTunnel.ArmCoreSight,
        ProbeXArmOp.RTT,
        buildArmRttPayload({
          ctrlAddr,
          clockHz: active.clockHz,
          limit: 512,
          channel,
          isDown: false,
          ap, apv2Base, jtag: active.kind === ProbeXDebugTransportKind.ArmJtag,
        })
      );
      const parsed = parseArmRttResponse(res.payload);
      if (parsed.confirmed !== parsed.data.length || parsed.confirmed > 512) throw Error('Invalid RTT read length');
      return (decoder ?? new TextDecoder()).decode(parsed.data, { stream: !!decoder });
    }
    if (!active.rv?.rttRead) throw Error('调试器不支持 RTT 上行');
    const buffer = await this.resolveBuffer(ctrlAddr, channel, false, false, current);
    if (!current()) return '';
    const res = await this.client.request(
      ProbeXTunnel.RiscvDebug,
      ProbeXRiscvOp.RTT_READ_UP_SBA,
      buildRiscvRttSbaPayload({
        channel,
        limit: 512,
        ...buffer,
      })
    );
    const parsed = parseRiscvRttSbaResponse(res.payload);
    if (parsed.confirmed !== parsed.data.length || parsed.confirmed > 512) throw new Error('Invalid RTT read length');
    return (decoder ?? new TextDecoder()).decode(parsed.data, { stream: !!decoder });
  }

  private pendingWrite?: Promise<void>;

  public async writeRttDown(ctrlAddr: number, text: string, channel = 0, raw = false): Promise<void> {
    // A second keystroke must not reuse the first write's ring offset.
    const active = this.session?.activeTransport;
    if (!active) return;
    const core = this.client.getActiveCoreIndex();
    const send = () => {
      if (this.session?.activeTransport !== active || this.client.getActiveCoreIndex() !== core ||
          this.session.streaming) throw Error('RTT session changed');
      return this.sendDown(ctrlAddr, text, channel, raw);
    };
    const pending = this.pendingWrite ? this.pendingWrite.then(send) : send();
    this.pendingWrite = pending;
    try { await pending; }
    finally { if (this.pendingWrite === pending) this.pendingWrite = undefined; }
  }

  private async sendDown(ctrlAddr: number, text: string, channel: number, raw: boolean) {
    const active = this.session!.activeTransport!;
    const data = new TextEncoder().encode(raw || text.endsWith('\n') ? text : `${text}\n`);
    if (active.arch === 'ARM_CORTEX_M') {
      const ap = cortexTargetAp(cortexTransportTarget(this.client.targetId), this.client.getActiveCoreIndex());
      const apv2Base = active.kind === ProbeXDebugTransportKind.ArmJtag || ((active.idcodeOrDpidr >>> 12) & 15) === 3
        ? await this.rttBase(active, ap) : undefined;
      if (active !== this.session?.activeTransport ||
          ap !== cortexTargetAp(cortexTransportTarget(this.client.targetId), this.client.getActiveCoreIndex()))
        throw Error('ARM RTT target changed');
      const res = await this.client.request(
        ProbeXTunnel.ArmCoreSight,
        ProbeXArmOp.RTT,
        buildArmRttPayload({
          ctrlAddr,
          clockHz: active.clockHz,
          limit: data.byteLength,
          channel,
          isDown: true,
          downData: data,
          ap, apv2Base, jtag: active.kind === ProbeXDebugTransportKind.ArmJtag,
        })
      );
      const receipt = parseArmRttResponse(res.payload);
      if (receipt.data.length || receipt.confirmed > data.length) throw Error('Invalid ARM RTT write receipt');
      if (receipt.confirmed !== data.length) throw Error(`RTT short write: ${receipt.confirmed}/${data.length} bytes`);
      return;
    }
    if (!active.rv?.rttWrite) throw Error('调试器不支持 RTT 下行');
    if (data.length > 8152) throw new Error('RTT message exceeds ProbeX payload limit');
    const res = await this.client.request(
      ProbeXTunnel.RiscvDebug,
      ProbeXRiscvOp.RTT_WRITE_DOWN_SBA,
      buildRiscvRttSbaPayload({
        channel,
        limit: data.byteLength,
        ...await this.resolveBuffer(ctrlAddr, channel, true),
        downData: data,
      })
    );
    const { confirmed } = parseRiscvRttSbaResponse(res.payload);
    if (confirmed !== data.length) throw new Error(`RTT short write: ${confirmed}/${data.length} bytes`);
  }

}
