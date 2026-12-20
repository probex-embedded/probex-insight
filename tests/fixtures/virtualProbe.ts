// SPDX-License-Identifier: BSD-3-Clause
import { ProbeXSessionClient } from '../../src/engine/probexClient';
import type { ProbeXClientCallbacks } from '../../src/engine/probeTypes';
import {
  decodeProbeXFrame,
  encodeFreqBitmapHz,
  encodeProbeXFrame,
  PROBEX_MAX_PAYLOAD_BYTES,
  PROBEX_PROTOCOL_MAJOR,
  PROBEX_PROTOCOL_MINOR,
  ProbeXArmOp,
  ProbeXControlOp,
  ProbeXDebugTransportKind,
  ProbeXFlags,
  ProbeXFrame,
  ProbeXRiscvOp,
  ProbeXStatus,
  ProbeXTunnel,
  ProbeXVoltagePreset,
  ProbeXWchOp,
} from '../../src/engine/probexProtocol';
import { McuSimulator } from './simulator';
import type { ProbeXConnectionLink, IProbeXFrameTransport } from '../../src/engine/probeTypes';

// ============================================================================
// 4. Byte-Accurate Virtual ProbeX V2.0 Loopback Probe (Backed by McuSimulator)
// ============================================================================

export class ProbeXVirtualTransport implements IProbeXFrameTransport {
  public readonly linkKind: ProbeXConnectionLink = 'virtual-v2';
  public readonly label = 'Virtual ProbeX PLUS V2.0 (Sim Loopback)';
  private getSim: () => McuSimulator;
  private onRx: ((bytes: Uint8Array) => void) | null = null;
  private openFlag = false;
  private activeKind = 0;
  private activeClockHz = 10_000_000;
  private generation = 1;
  private voltagePreset: ProbeXVoltagePreset = ProbeXVoltagePreset.V3_3;
  private vrefMv = 3304;
  private ioMv = 3298;
  private streamTimer: number | null = null;
  private streamSeq = 0;
  private streamSampleIdx = 0;
  private rttOffset = 0;
  private virtualHalted = true;
  private virtualFlash = new Map<number, number>();
  private readonly debugWords = new Map<number, number>([
    [0xe0001000, 2 << 28], [0xe000edfc, 0], [0xe0001020, 0x20000200],
    [0xe0001024, 1], [0xe0001028, 0], [0xe0001038, 5],
  ]);

  constructor(getSim: () => McuSimulator) {
    this.getSim = getSim;
  }

  public async open(onRxFrame: (bytes: Uint8Array) => void): Promise<void> {
    this.onRx = onRxFrame;
    this.openFlag = true;
  }

  public async close(): Promise<void> {
    this.stopStream();
    this.openFlag = false;
    this.onRx = null;
  }

  public isOpen(): boolean {
    return this.openFlag;
  }

  private stopStream(): void {
    if (this.streamTimer !== null) {
      globalThis.clearInterval(this.streamTimer as unknown as ReturnType<typeof setInterval>);
      this.streamTimer = null;
    }
  }

  private emit(frame: ProbeXFrame): void {
    if (!this.openFlag || !this.onRx) return;
    const raw = encodeProbeXFrame(frame);
    globalThis.setTimeout(() => {
      this.onRx?.(raw);
    }, 4);
  }

  public async sendFrame(bytes: Uint8Array): Promise<void> {
    if (!this.openFlag) throw new Error('Virtual ProbeX transport closed');
    const req = decodeProbeXFrame(bytes);
    if (!req) {
      this.emit({
        tunnelId: ProbeXTunnel.Control,
        flags: ProbeXFlags.RESP_ERROR,
        tag: 0,
        opcode: 0,
        aux: ProbeXStatus.LENGTH_MISMATCH,
        payload: new Uint8Array(0),
      });
      return;
    }

    switch (req.tunnelId) {
      case ProbeXTunnel.Control:
        this.handleControl(req);
        break;
      case ProbeXTunnel.ArmCoreSight:
        this.handleArm(req);
        break;
      case ProbeXTunnel.RiscvDebug:
        this.handleRiscv(req);
        break;
      case ProbeXTunnel.WchDirect:
        this.handleWch(req);
        break;
      default:
        this.emit({
          tunnelId: req.tunnelId,
          flags: ProbeXFlags.RESP_ERROR,
          tag: req.tag,
          opcode: req.opcode,
          aux: ProbeXStatus.UNSUPPORTED_OPCODE,
          payload: new Uint8Array(0),
        });
    }
  }

  private ok(req: ProbeXFrame, payload: Uint8Array = new Uint8Array(0)): void {
    this.emit({
      tunnelId: req.tunnelId,
      flags: ProbeXFlags.RESP,
      tag: req.tag,
      opcode: req.opcode,
      aux: ProbeXStatus.OK,
      payload,
    });
  }

  private handleControl(req: ProbeXFrame): void {
    if (req.opcode === ProbeXControlOp.HELLO) {
      const p = new Uint8Array(13);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, PROBEX_PROTOCOL_MAJOR);
      dv.setUint8(1, PROBEX_PROTOCOL_MINOR);
      dv.setUint8(2, 0x01);
      dv.setUint16(3, PROBEX_MAX_PAYLOAD_BYTES, true);
      dv.setUint32(5, 0x50580200, true);
      dv.setUint32(9, 24_000_000, true); // 24 MHz HPM timer
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.ENUM_TUNNELS) {
      const entries: Array<[number, number, number]> = [
        [ProbeXTunnel.Control, 2, 0],
        [ProbeXTunnel.RiscvDebug, 1, 31],
        [ProbeXTunnel.RawJtag, 1, 4],
        [ProbeXTunnel.ArmCoreSight, 1, 1],
        [ProbeXTunnel.WchDirect, 1, 0],
        [ProbeXTunnel.RawCjtag, 1, 4],
        [ProbeXTunnel.Spi, 1, 3],
        [ProbeXTunnel.Gpio, 1, 1],
      ];
      const p = new Uint8Array(1 + entries.length * 3);
      p[0] = entries.length;
      entries.forEach(([id, maj, min], idx) => {
        p[1 + idx * 3] = id;
        p[2 + idx * 3] = maj;
        p[3 + idx * 3] = min;
      });
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.GET_LIMITS) {
      const p = new Uint8Array(6);
      const dv = new DataView(p.buffer);
      dv.setUint16(0, PROBEX_MAX_PAYLOAD_BYTES, true);
      dv.setUint16(2, PROBEX_MAX_PAYLOAD_BYTES, true);
      dv.setUint8(4, 4);
      dv.setUint8(5, 2);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.GET_FIRMWARE_INFO) {
      const enc = new TextEncoder();
      const ver = enc.encode('2.0.4-probex');
      const sha = enc.encode('a8f42e9');
      const utc = enc.encode('2026-04-12T08:00:00Z');
      const p = new Uint8Array(5 + ver.length + sha.length + utc.length + 3);
      p[0] = 1; // format
      p[1] = 5; // ProbeX PLUS
      p[2] = ver.length;
      p[3] = sha.length;
      p[4] = utc.length;
      let off = 5;
      p.set(ver, off); off += ver.length;
      p.set(sha, off); off += sha.length;
      p.set(utc, off); off += utc.length;
      p[off] = 2; p[off + 1] = 1; p[off + 2] = 0;
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.ENUM_DEBUG_TRANSPORTS) {
      const records: Array<{ kind: ProbeXDebugTransportKind; maxHz: number; freqs: number[] }> = [
        {
          kind: ProbeXDebugTransportKind.RiscvJtag,
          maxHz: 40_000_000,
          freqs: [100_000, 500_000, 1_000_000, 4_000_000, 10_000_000, 20_000_000, 40_000_000],
        },
        {
          kind: ProbeXDebugTransportKind.RiscvCjtag,
          maxHz: 20_000_000,
          freqs: [100_000, 500_000, 1_000_000, 4_000_000, 10_000_000, 20_000_000],
        },
        {
          kind: ProbeXDebugTransportKind.ArmSwd,
          maxHz: 50_000_000,
          freqs: [100_000, 500_000, 1_000_000, 4_000_000, 10_000_000, 25_000_000, 50_000_000],
        },
        {
          kind: ProbeXDebugTransportKind.ArmJtag,
          maxHz: 30_000_000,
          freqs: [100_000, 500_000, 1_000_000, 4_000_000, 10_000_000, 20_000_000, 30_000_000],
        },
        {
          kind: ProbeXDebugTransportKind.WchSdi,
          maxHz: 12_000_000,
          freqs: [500_000, 1_000_000, 4_000_000, 8_000_000, 12_000_000],
        },
        {
          kind: ProbeXDebugTransportKind.WchRvswd,
          maxHz: 15_000_000,
          freqs: [500_000, 1_000_000, 4_000_000, 10_000_000, 15_000_000],
        },
      ];
      const p = new Uint8Array(4 + records.length * 24);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, records.length);
      records.forEach((rec, i) => {
        const off = 4 + i * 24;
        const bmp = encodeFreqBitmapHz(rec.freqs);
        dv.setUint8(off, rec.kind);
        dv.setUint8(off + 1, 1);
        dv.setUint8(off + 2, 0x01);
        dv.setUint32(off + 4, rec.maxHz, true);
        dv.setUint32(off + 8, bmp[0], true);
        dv.setUint32(off + 12, bmp[1], true);
        dv.setUint32(off + 16, bmp[2], true);
        dv.setUint32(off + 20, bmp[3], true);
      });
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.CONFIGURE) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      this.activeKind = dvIn.getUint8(0);
      const mode = dvIn.getUint8(1);
      this.activeClockHz = dvIn.getUint32(4, true) || 10_000_000;
      this.generation++;
      const p = new Uint8Array(12);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, this.activeKind);
      dv.setUint8(1, mode);
      dv.setUint32(4, this.generation, true);
      dv.setUint32(8, this.activeClockHz, true);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.STATUS) {
      const p = new Uint8Array(12);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, this.activeKind ? 1 : 0);
      dv.setUint8(1, this.activeKind);
      dv.setUint32(4, this.generation, true);
      dv.setUint32(8, this.activeClockHz, true);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXControlOp.RELEASE) {
      this.stopStream();
      this.activeKind = 0;
      this.ok(req);
      return;
    }

    if (req.opcode === ProbeXControlOp.ELECTRICAL) {
      const sub = req.payload[0] ?? 0;
      if (sub === 0x00) {
        const p = new Uint8Array(10);
        const dv = new DataView(p.buffer);
        dv.setUint8(0, 1);
        dv.setUint8(1, 0x0f);
        dv.setUint8(2, ProbeXVoltagePreset.V3_3);
        dv.setUint16(4, 0x003f, true); // all 6 presets supported
        dv.setUint16(6, 1200, true);
        dv.setUint16(8, 5000, true);
        this.ok(req, p);
        return;
      }
      if (sub === 0x01) {
        const p = new Uint8Array(6);
        const dv = new DataView(p.buffer);
        dv.setUint8(0, this.voltagePreset);
        dv.setUint8(1, 0x01);
        dv.setUint16(2, this.vrefMv, true);
        dv.setUint16(4, this.ioMv, true);
        this.ok(req, p);
        return;
      }
      if (sub === 0x02) {
        const preset = (req.payload[1] ?? 0) as ProbeXVoltagePreset;
        this.voltagePreset = preset;
        const mvMap: Record<number, number> = {
          [ProbeXVoltagePreset.V3_3]: 3304,
          [ProbeXVoltagePreset.V1_8]: 1802,
          [ProbeXVoltagePreset.V5_0]: 4988,
          [ProbeXVoltagePreset.V1_2]: 1205,
          [ProbeXVoltagePreset.V2_5]: 2501,
          [ProbeXVoltagePreset.Auto]: 3301,
        };
        this.ioMv = mvMap[preset] ?? 3300;
        const p = new Uint8Array([preset, 0x00]);
        this.ok(req, p);
        return;
      }
    }

    if (req.opcode === ProbeXControlOp.GET_NATIVE_DEBUG_CAPS) {
      const p = new Uint8Array(12);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, 1);
      dv.setUint8(1, 0x03); // SWD + JTAG
      dv.setUint8(2, 0x0f); // JTAG + cJTAG + WCH
      dv.setUint32(4, 0x000003ff, true);
      dv.setUint32(8, 0x000000ff, true);
      this.ok(req, p);
      return;
    }

    this.emit({
      tunnelId: req.tunnelId,
      flags: ProbeXFlags.RESP_ERROR,
      tag: req.tag,
      opcode: req.opcode,
      aux: ProbeXStatus.UNSUPPORTED_OPCODE,
      payload: new Uint8Array(0),
    });
  }

  private handleArm(req: ProbeXFrame): void {
    const sim = this.getSim();
    const snap = sim.getSnapshot();

    if (req.opcode === ProbeXArmOp.PROBE_SWD) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      this.activeKind = ProbeXDebugTransportKind.ArmSwd;
      this.activeClockHz = dvIn.getUint32(0, true) || 10_000_000;
      const p = new Uint8Array(8);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, 0x01); // SWD ACK OK
      dv.setUint32(4, 0x2ba01477, true); // Cortex-M4 SW-DP DPIDR
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXArmOp.TRANSFER_SWD) {
      this.ok(req, req.payload[4] === 6 ? Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0xf0) : Uint8Array.of(1, 0, 0, 0));
      return;
    }

    if (req.opcode === ProbeXArmOp.ATTACH_JTAG) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      this.activeKind = ProbeXDebugTransportKind.ArmJtag;
      this.activeClockHz = dvIn.getUint32(0, true) || 10_000_000;
      const p = new Uint8Array(4);
      new DataView(p.buffer).setUint32(0, 0x4ba00477, true);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXArmOp.MEM_READ) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const addr = dvIn.getUint32(4, true);
      const words = Math.min(2042, dvIn.getUint16(8, true));
      const p = new Uint8Array(words * 4);
      const dvOut = new DataView(p.buffer);

      // Map Cortex-M SCB Fault registers 0xE000ED24..0xE000ED3C if requested
      if (addr >= 0xe000ed24 && addr <= 0xe000ed3c) {
        const scb = snap.peripherals.find((per) => per.name === 'SCB_FAULT');
        const mapAddr = (a: number): number => {
          const r = scb?.registers.find((reg) => (reg.address >>> 0) === (a >>> 0));
          return r ? r.value >>> 0 : 0;
        };
        for (let i = 0; i < words; i++) {
          dvOut.setUint32(i * 4, mapAddr(addr + i * 4), true);
        }
      } else {
        for (let i = 0; i < words; i++) {
          const wordAddr = (addr + i * 4) >>> 0;
          const val = this.virtualFlash.has(wordAddr)
            ? this.virtualFlash.get(wordAddr)!
            : this.debugWords.get(wordAddr) ?? sim.readU32(wordAddr);
          dvOut.setUint32(i * 4, val >>> 0, true);
        }
      }
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXArmOp.MEM_WRITE) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const addr = dvIn.getUint32(4, true);
      const words = dvIn.getUint16(8, true);
      for (let i = 0; i < words; i++) {
        const off = 12 + i * 4;
        if (off + 4 <= req.payload.byteLength) {
          const word = addr + i * 4;
          if (this.debugWords.has(word)) this.debugWords.set(word, dvIn.getUint32(off, true));
          else sim.writeU32(word, dvIn.getUint32(off, true));
        }
      }
      this.ok(req);
      return;
    }

    if (req.opcode === ProbeXArmOp.NRESET) {
      this.ok(req, Uint8Array.of(Number(req.payload[0] === 1)));
      return;
    }

    if (req.opcode === ProbeXArmOp.CORE_REGISTER_BATCH) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const count = dvIn.getUint8(5);
      const p = new Uint8Array(1 + count * 5);
      const dvOut = new DataView(p.buffer);
      dvOut.setUint8(0, count);
      const selMap: Record<number, string> = {
        0: 'R0', 1: 'R1', 2: 'R2', 3: 'R3', 4: 'R4', 5: 'R5', 6: 'R6', 7: 'R7',
        8: 'R8', 9: 'R9', 10: 'R10', 11: 'R11', 12: 'R12', 13: 'SP', 14: 'LR',
        15: 'PC', 16: 'xPSR', 17: 'MSP', 18: 'PSP', 0x14: 'PRIMASK',
      };
      for (let i = 0; i < count; i++) {
        const offIn = 6 + i * 6;
        const kind = dvIn.getUint8(offIn);
        const sel = dvIn.getUint8(offIn + 1);
        const writeVal = dvIn.getUint32(offIn + 2, true);
        const regName = selMap[sel];
        if (kind === 1 && regName) {
          // DCRSR selector 0x14 packs PRIMASK in bit 0.
          if (sel === 0x14 && (writeVal & ~1) !== 0x03008000) throw Error('CFBP fields were overwritten');
          sim.editRegister(regName, sel === 0x14 ? (writeVal & 1) : writeVal);
        }
        const latestSnap = sim.getSnapshot();
        const cur = latestSnap.registers.find((r) => r.name === regName);
        const val = sel === 15
          ? latestSnap.pc
          : sel === 0x14 ? (0x03008000 | ((cur?.value ?? 0) & 1)) : cur?.value ?? 0;
        dvOut.setUint8(1 + i * 5, ProbeXStatus.OK);
        dvOut.setUint32(2 + i * 5, val >>> 0, true);
      }
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXArmOp.NATIVE_DEBUG) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const action = dvIn.getUint8(0);
      const token = dvIn.getUint32(8, true);
      if (action === 2) {
        this.virtualHalted = true;
      } else if (action === 3) {
        // Check if target is launching a CMSIS .FLM RAM stub with LR -> BKPT #0 (0xBE00) in SRAM
        const curSnap = sim.getSnapshot();
        const getReg = (name: string) =>
          curSnap.registers.find((r) => r.name === name)?.value ?? 0;
        const lr = getReg('LR') >>> 0;
        const lrAddr = (lr & ~1) >>> 0;
        const isFlmTrampoline =
          lrAddr >= 0x20000000 &&
          lrAddr < 0x20040000 &&
          (sim.readU32(lrAddr) & 0xffff) === 0xbe00;

        if (isFlmTrampoline) {
          const r0 = getReg('R0') >>> 0;
          const r1 = getReg('R1') >>> 0;
          const r2 = getReg('R2') >>> 0;
          // ProgramPage(adr=R0, sz=R1, buf=R2): copy staging buffer from SRAM into target flash
          if (
            r2 >= 0x20000000 &&
            r2 < 0x20040000 &&
            r1 >= 4 &&
            r1 <= 65536 &&
            r0 >= 0x08000000 &&
            r0 < 0x10000000
          ) {
            const alignedLen = (r1 + 3) & ~3;
            for (let off = 0; off < alignedLen; off += 4) {
              const word = sim.readU32((r2 + off) >>> 0);
              const dstAddr = (r0 + off) >>> 0;
              this.virtualFlash.set(dstAddr, word >>> 0);
              sim.writeU32(dstAddr, word);
            }
          }
          sim.editRegister('R0', 0); // CMSIS FLM return 0 = OK
          sim.editRegister('PC', lrAddr);
          this.virtualHalted = true;
        } else {
          this.virtualHalted = false;
        }
      } else if (action === 4) {
        sim.step('inst', []);
        this.virtualHalted = true;
      }
      const nextSnap = sim.getSnapshot();
      const isHalted = this.virtualHalted || nextSnap.fault.hasFault;
      const p = new Uint8Array(32);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, action);
      dv.setUint8(1, 0);
      dv.setUint8(2, 0);
      dv.setUint8(3, isHalted ? 12 : 4);
      dv.setUint32(4, token, true);
      dv.setUint32(8, 0x410fc241, true); // Cortex-M4 r0p1 CPUID
      dv.setUint32(12, 1, true);
      dv.setUint32(16, isHalted ? 0x00020003 : 0x00000001, true); // DHCSR (bit17 S_HALT)
      dv.setUint32(20, action === 4 ? 0x00000001 : 0x00000002, true); // DFSR
      dv.setUint32(24, nextSnap.pc >>> 0, true);
      dv.setUint32(28, 0, true);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXArmOp.RTT) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const flags = dvIn.getUint8(11);
      const isDown = (flags & 0x80) !== 0;
      if (isDown) {
        const downText = new TextDecoder().decode(req.payload.subarray(12)).trim();
        if (downText) sim.executeTerminalCommand(downText);
        const p = new Uint8Array(12);
        const dv = new DataView(p.buffer);
        dv.setUint16(0, req.payload.byteLength - 12, true);
        this.ok(req, p);
      } else {
        const msg = `[ProbeX V2.0 Arm RTT] PC=0x${snap.pc.toString(16).padStart(8, '0')} cyc=${snap.cycle} SWD=${(this.activeClockHz / 1e6).toFixed(1)}MHz`;
        const textBytes = new TextEncoder().encode(msg);
        const p = new Uint8Array(12 + textBytes.length);
        const dv = new DataView(p.buffer);
        dv.setUint16(0, textBytes.length, true);
        this.rttOffset += textBytes.length;
        dv.setUint32(4, this.rttOffset, true);
        dv.setUint32(8, this.rttOffset, true);
        p.set(textBytes, 12);
        this.ok(req, p);
      }
      return;
    }

    if (req.opcode === ProbeXArmOp.STRICT_DUMP) {
      if (req.payload.byteLength === 0) {
        // Stop continuous stream
        this.stopStream();
        this.ok(req);
        return;
      }
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const samples = dvIn.getUint16(5, true);
      const samplesPerFrame = Math.max(1, Math.min(16, dvIn.getUint16(11, true) || 4));
      const regionCount = Math.floor((req.payload.byteLength - 13) / 6);
      const regions: Array<{ addr: number; bytes: number }> = [];
      let sampleBytes = 0;
      for (let i = 0; i < regionCount; i++) {
        const off = 13 + i * 6;
        const addr = dvIn.getUint32(off, true);
        const bytesLen = dvIn.getUint16(off + 4, true);
        regions.push({ addr, bytes: bytesLen });
        sampleBytes += bytesLen;
      }

      this.stopStream();
      this.streamSampleIdx = 0;
      const tag = req.tag;
      const emitBurst = () => {
        const curSim = this.getSim();
        const stride = 8 + sampleBytes;
        const p = new Uint8Array(20 + samplesPerFrame * stride);
        const dv = new DataView(p.buffer);
        dv.setUint32(0, 24_000_000, true);
        dv.setUint16(4, sampleBytes, true);
        dv.setUint16(6, this.streamSampleIdx & 0xffff, true);
        dv.setUint16(8, samplesPerFrame, true);
        dv.setBigUint64(12, BigInt(Date.now()) * 24_000n, true);

        for (let s = 0; s < samplesPerFrame; s++) {
          curSim.step('run-tick', []);
          const off = 20 + s * stride;
          dv.setBigUint64(off, BigInt(Date.now() * 24_000 + s * 24_000), true);
          let cursor = off + 8;
          for (const reg of regions) {
            for (let b = 0; b < reg.bytes; b++) {
              p[cursor++] = curSim.readByte(reg.addr + b);
            }
          }
          this.streamSampleIdx++;
        }

        const isFinal = samples > 0 && this.streamSampleIdx >= samples;
        this.emit({
          tunnelId: ProbeXTunnel.ArmCoreSight,
          flags: isFinal ? ProbeXFlags.STREAM : ProbeXFlags.STREAM_MORE,
          tag,
          opcode: ProbeXArmOp.STRICT_DUMP,
          aux: ProbeXStatus.OK,
          payload: p,
        });
        if (isFinal) this.stopStream();
      };

      emitBurst();
      if (samples === 0 || this.streamSampleIdx < samples) {
        this.streamTimer = globalThis.setInterval(emitBurst, 220) as unknown as number;
      }
      return;
    }

    this.ok(req);
  }

  private handleRiscv(req: ProbeXFrame): void {
    const sim = this.getSim();
    const snap = sim.getSnapshot();

    if (req.opcode === ProbeXRiscvOp.GET_INTERFACE_INFO) {
      const p = new Uint8Array(41);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, 1);
      dv.setUint8(1, 31);
      dv.setUint8(2, this.activeKind || ProbeXDebugTransportKind.RiscvJtag);
      dv.setUint32(3, this.generation, true);
      dv.setUint32(7, 0x0000ffff | (1 << 30), true); // SBA-only reads
      dv.setUint32(25, (1 << 3) | (1 << 15) | (1 << 21), true); // Region dump and RTT up/down
      dv.setUint32(11, 0x1000563d, true); // RV32GCB JTAG IDCODE
      dv.setUint32(15, 0x00000071, true); // dtmcs
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.GET_DM_INFO) {
      const p = new Uint8Array(28);
      const dv = new DataView(p.buffer);
      dv.setUint8(0, 2);
      dv.setUint32(6, 0x00000c82, true);
      this.ok(req, p);
      return;
    }

    if (
      req.opcode === ProbeXRiscvOp.SELECT_HART ||
      req.opcode === ProbeXRiscvOp.GET_HART_STATUS ||
      req.opcode === ProbeXRiscvOp.HALT ||
      req.opcode === ProbeXRiscvOp.RESUME ||
      req.opcode === ProbeXRiscvOp.STEP ||
      req.opcode === ProbeXRiscvOp.RESET_HART
    ) {
      if (req.opcode === ProbeXRiscvOp.STEP) sim.step('inst', []);
      if (req.opcode === ProbeXRiscvOp.RESET_HART) sim.reset();
      if (req.opcode === ProbeXRiscvOp.RESUME) this.virtualHalted = false;
      if ([ProbeXRiscvOp.STEP, ProbeXRiscvOp.HALT, ProbeXRiscvOp.RESET_HART].includes(req.opcode)) {
        this.virtualHalted = true;
      }
      const p = new Uint8Array(9);
      const dv = new DataView(p.buffer);
      dv.setUint32(0, 0, true);
      dv.setUint32(4, this.virtualHalted ? 0x00000382 : 0x00000c82, true);
      dv.setUint8(8, this.virtualHalted ? 0x41 : 0x42);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.READ_MEMORY || req.opcode === ProbeXRiscvOp.READ_MEMORY_SBA) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const width = dvIn.getUint8(0) || 4;
      const count = dvIn.getUint16(1, true);
      const addr = Number(dvIn.getBigUint64(3, true) & 0xffffffffn);
      const total = Math.min(PROBEX_MAX_PAYLOAD_BYTES, width * count);
      const p = new Uint8Array(total);
      for (let i = 0; i < total; i++) {
        p[i] = sim.readByte(addr + i);
      }
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.WRITE_MEMORY) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const addr = Number(dvIn.getBigUint64(3, true) & 0xffffffffn);
      const data = req.payload.subarray(12);
      for (let i = 0; i < data.byteLength; i++) {
        sim.writeByte(addr + i, data[i]!);
      }
      this.ok(req);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.READ_REGISTERS_BATCH) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const count = dvIn.getUint16(0, true);
      const p = new Uint8Array(2 + count * 6);
      const dvOut = new DataView(p.buffer);
      dvOut.setUint16(0, count, true);
      for (let i = 0; i < count; i++) {
        const regno = dvIn.getUint16(2 + i * 3 + 1, true);
        let val = 0;
        if (regno >= 0x1000 && regno <= 0x101f) {
          const gprIdx = regno - 0x1000;
          val = snap.registers.find((r) => r.name === `x${gprIdx}`)?.value ?? 0;
        } else if (regno === 0x07b1) {
          val = snap.pc;
        }
        dvOut.setUint8(3 + i * 6, 4);
        dvOut.setUint32(4 + i * 6, val >>> 0, true);
      }
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.WRITE_REGISTER) {
      const dv = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.length);
      sim.editRegister(`x${dv.getUint16(1, true) - 0x1000}`, dv.getUint32(3, true));
      this.ok(req);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.RV32_NATIVE) {
      const installed = req.payload[0] === 1;
      const receipt = new Uint8Array(installed ? 36 : 12);
      receipt[3] = 1;
      if (installed) receipt.set(req.payload.subarray(19, 23), 28);
      this.ok(req, receipt);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.CSR_BATCH) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const count = dvIn.getUint8(0);
      const p = new Uint8Array(2 + count * 9);
      const dvOut = new DataView(p.buffer);
      dvOut.setUint8(0, 4); // RV32
      dvOut.setUint8(1, count);
      const csrNameMap: Record<number, string> = {
        0x300: 'mstatus',
        0x301: 'misa',
        0x304: 'mie',
        0x305: 'mtvec',
        0x341: 'mepc',
        0x342: 'mcause',
        0x343: 'mtval',
        0x344: 'mip',
        0x7b1: 'pc',
      };
      for (let i = 0; i < count; i++) {
        const offIn = 1 + i * 11;
        const csr = dvIn.getUint16(offIn + 1, true);
        const name = csrNameMap[csr];
        if (dvIn.getUint8(offIn) === 1 && name) {
          sim.editRegister(name, dvIn.getUint32(offIn + 3, true));
          continue;
        }
        const val =
          csr === 0x7b1
            ? snap.pc
            : snap.registers.find((r) => r.name === name)?.value ??
              (csr === 0x304 ? 0x00000880 : 0);
        dvOut.setUint8(2 + i * 9, ProbeXStatus.OK);
        dvOut.setBigUint64(3 + i * 9, BigInt(val >>> 0), true);
      }
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.RTT_READ_UP_SBA) {
      const msg = `[ProbeX V2.0 RV32 RTT-SBA] PC=0x${snap.pc.toString(16).padStart(8, '0')} cyc=${snap.cycle} JTAG=${(this.activeClockHz / 1e6).toFixed(1)}MHz`;
      const textBytes = new TextEncoder().encode(msg);
      const p = new Uint8Array(10 + textBytes.length);
      const dv = new DataView(p.buffer);
      dv.setUint16(0, textBytes.length, true);
      this.rttOffset += textBytes.length;
      dv.setUint32(2, this.rttOffset, true);
      dv.setUint32(6, this.rttOffset, true);
      p.set(textBytes, 10);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.RTT_WRITE_DOWN_SBA) {
      const downText = new TextDecoder().decode(req.payload.subarray(27)).trim();
      if (downText) sim.executeTerminalCommand(downText);
      const p = new Uint8Array(10);
      new DataView(p.buffer).setUint16(0, Math.max(0, req.payload.byteLength - 27), true);
      this.ok(req, p);
      return;
    }

    if (req.opcode === ProbeXRiscvOp.PERIODIC_REGION_DUMP) {
      const dvIn = new DataView(req.payload.buffer, req.payload.byteOffset, req.payload.byteLength);
      const sampleCount = dvIn.getUint32(7, true);
      const samplesPerFrame = Math.max(1, Math.min(16, dvIn.getUint16(11, true) || 4));
      const regionCount = dvIn.getUint8(0);
      const regions: Array<{ addr: number; len: number }> = [];
      let sampleBytes = 0;
      for (let i = 0; i < regionCount; i++) {
        const off = 15 + i * 16;
        const addr = Number(dvIn.getBigUint64(off, true) & 0xffffffffn);
        const len = dvIn.getUint32(off + 8, true);
        regions.push({ addr, len });
        sampleBytes += len;
      }

      this.stopStream();
      this.streamSeq = 0;
      this.streamSampleIdx = 0;
      const tag = req.tag;

      const emitBurst = () => {
        const curSim = this.getSim();
        const stride = 8 + sampleBytes;
        const p = new Uint8Array(20 + samplesPerFrame * stride);
        const dv = new DataView(p.buffer);
        dv.setUint16(0, this.streamSeq++, true);
        dv.setUint32(2, this.streamSampleIdx + samplesPerFrame, true);
        dv.setUint32(6, 24_000_000, true);
        dv.setUint16(10, regions.length, true);
        dv.setUint16(12, samplesPerFrame, true);
        dv.setUint16(14, 0, true);
        dv.setUint32(16, sampleBytes, true);

        for (let s = 0; s < samplesPerFrame; s++) {
          curSim.step('run-tick', []);
          const off = 20 + s * stride;
          dv.setBigUint64(off, BigInt(Date.now() * 24_000 + s * 24_000), true);
          let cursor = off + 8;
          for (const reg of regions) {
            for (let b = 0; b < reg.len; b++) {
              p[cursor++] = curSim.readByte(reg.addr + b);
            }
          }
          this.streamSampleIdx++;
        }

        const isFinal = sampleCount > 0 && this.streamSampleIdx >= sampleCount;
        this.emit({
          tunnelId: ProbeXTunnel.RiscvDebug,
          flags: isFinal ? ProbeXFlags.STREAM : ProbeXFlags.STREAM_MORE,
          tag,
          opcode: ProbeXRiscvOp.PERIODIC_REGION_DUMP,
          aux: ProbeXStatus.OK,
          payload: p,
        });
        if (isFinal) this.stopStream();
      };

      emitBurst();
      if (sampleCount === 0 || this.streamSampleIdx < sampleCount) {
        this.streamTimer = globalThis.setInterval(emitBurst, 220) as unknown as number;
      }
      return;
    }

    if (req.opcode === ProbeXRiscvOp.CANCEL_MEMORY_STREAM) {
      this.stopStream();
      this.ok(req);
      return;
    }

    this.ok(req);
  }

  private handleWch(req: ProbeXFrame): void {
    if (req.opcode === ProbeXWchOp.READ_REG) {
      const reg = req.payload[0] ?? 0x7c;
      const p = new Uint8Array(4);
      const val = reg === 0x7c ? 0x00001053 : reg === 0x7d ? 0x00000001 : 0x00000000;
      new DataView(p.buffer).setUint32(0, val, true);
      this.ok(req, p);
      return;
    }
    this.ok(req);
  }
}

// Only the in-memory probe accepts legacy transports and synthesizes RTT data.
export class VirtualSession extends ProbeXSessionClient {
  constructor(transport: ProbeXVirtualTransport, callbacks: ProbeXClientCallbacks) {
    super(transport, callbacks);
  }

  protected override allowsFrame() { return true; }
  protected override validateLink() {}
  protected override async rvRttBuffer(ctrl: number) {
    return { ctrlSba: ctrl, cpuBuf: 0, bufSba: 0, cap: 1024 };
  }
}
