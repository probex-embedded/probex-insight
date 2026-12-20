// SPDX-License-Identifier: BSD-3-Clause
import assert from 'node:assert/strict';
import type { ProbeXSessionClient } from '../../src/engine/probexClient';
import { ProbeXDebugTransportKind } from '../../src/engine/probexProtocol';
import { resolveXpiBank, type HpmXpiOverrides } from '../../src/engine/hpmXpiLoader';

export function xpiFixture(options: {
  targetId: string;
  segments: { address: number; name: string; data: Uint8Array }[];
  probedTotalSize: number;
  secondarySize?: number;
  shortRead?: number;
  failCalls?: number[];
  failProgramAt?: number;
  erases?: number[];
  probedPageSize?: number;
  probedSectorSize?: number;
  progbufMethod?: boolean;
  xpiOverrides?: HpmXpiOverrides;
}) {
  const bank = resolveXpiBank(options.targetId, [options.segments[0]!]);
  const pageSize = options.probedPageSize ?? 256;
  const sectorSize = options.probedSectorSize ?? 4096;
  const ilm = new Uint8Array(0x50a0);
  const nor = new Map<number, number>();
  let regs = new Map<number, number>([[0x7b0, 0x40000003], [0x300, 0]]);
  let initArgs: number[] | undefined;
  const calls: { pc: number; a0: number; a1: number; a2: number; a3: number; a4: number }[] = [];
  let progbufReads = 0, progbufWrites = 0, memReads = 0, memWrites = 0, sbaReads = 0;

  function readBuf(addr: number, len: number) {
    if (addr + len <= ilm.length) return ilm.slice(addr, addr + len - (len === options.shortRead ? 1 : 0));
    const out = new Uint8Array(len).fill(0xff);
    for (let i = 0; i < len; i++) {
      const b = nor.get(addr + i);
      if (b !== undefined) out[i] = b;
    }
    return out;
  }
  function writeBuf(addr: number, data: Uint8Array) {
    assert(addr + data.length <= ilm.length, `unexpected RAM write @ 0x${addr.toString(16)}`);
    ilm.set(data, addr);
  }

  const client = {
    targetId: options.targetId,
    getSession: () => ({
      link: 'tauri-usb',
      firmware: { profileId: 99 },
      activeTransport: {
        arch: 'RISCV_RV32',
        rv: { resetTransaction: true, fenceI: true, sba: true, progbuf: true, progbufMethod: options.progbufMethod ?? false },
        kind: ProbeXDebugTransportKind.RiscvJtag,
        idcodeOrDpidr: 0x1000563d,
      },
    }),
    getActiveCoreIndex: () => 0,
    hasRvTriggers: () => false,
    async halt() {},
    async fenceI() {},
    async readRv32Registers(regnos: number[]) {
      return regnos.map((r) => regs.get(r) ?? 0);
    },
    async writeRv32Registers(items: [number, number][]) {
      for (const [r, v] of items) regs.set(r, v >>> 0);
    },
    async readMemory(addr: number, len: number) {
      memReads++;
      return readBuf(addr, len);
    },
    async writeMemory(addr: number, data: Uint8Array) {
      memWrites++;
      writeBuf(addr, data);
    },
    async readProgbuf(addr: number, len: number) {
      progbufReads++;
      return readBuf(addr, len);
    },
    async writeProgbuf(addr: number, data: Uint8Array) {
      progbufWrites++;
      writeBuf(addr, data);
    },
    async readSba(addr: number, len: number) {
      sbaReads++;
      return readBuf(addr, len);
    },
    async resume() {
      const pc = regs.get(0x7b1) ?? 0;
      const a0 = regs.get(0x100a) ?? 0;
      const a1 = regs.get(0x100b) ?? 0;
      const a2 = regs.get(0x100c) ?? 0;
      const a3 = regs.get(0x100d) ?? 0;
      const a4 = regs.get(0x100e) ?? 0;
      calls.push({ pc, a0, a1, a2, a3, a4 });
      if (pc === 0) {
        initArgs = [a0, a1, a2, a3, a4];
      } else if (pc === 24) {
        const dv = new DataView(ilm.buffer, a1, 16);
        dv.setUint32(0, a0 === 0x90000000 ? options.secondarySize ?? options.probedTotalSize : options.probedTotalSize, true);
        dv.setUint32(4, pageSize, true);
        dv.setUint32(8, sectorSize, true);
        dv.setUint32(12, 65536, true);
      } else if (pc === 18) {
        for (let i = 0; i < a3; i++) {
          ilm[a1 + i] = nor.get(a0 + a2 + i) ?? 0xff;
        }
      } else if (pc === 6) {
        options.erases?.push(a0 + a1);
        for (let i = 0; i < a2; i++) nor.set(a0 + a1 + i, 0xff);
      } else if (pc === 12) {
        for (let i = 0; i < a3; i++) nor.set(a0 + a1 + i, ilm[a2 + i]!);
      } else if (pc !== 36) {
        assert.fail(`Unexpected flashloader entry pc=${pc}`);
      }
      regs.set(0x7b1, pc + 4);
      regs.set(0x7b0, ((regs.get(0x7b0) ?? 0) & ~(7 << 6)) | (1 << 6));
      regs.set(0x100a, options.failCalls?.includes(pc) || (pc === 12 && a0 === options.failProgramAt) ? 1 : 0);
    },
    async pollTargetHalted() {
      return { halted: true, pc: regs.get(0x7b1) };
    },
  } as unknown as ProbeXSessionClient;

  return { client, bank, nor, calls, get initArgs() { return initArgs; },
    stats: () => ({progbufReads, progbufWrites, memReads, memWrites, sbaReads}) };
}
