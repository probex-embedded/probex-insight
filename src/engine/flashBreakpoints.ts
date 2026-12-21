// SPDX-License-Identifier: BSD-3-Clause
import { cortexPointFailure, cortexPointProfile, inCortexCode } from './targetProfile';
import { findChipById } from './chipDatabase';
import { planHpmStep, showOriginalCode, stopRegisters } from './hpmStep';
import { TriggerBankFull } from './session/riscvDebug';
import type { Breakpoint } from '../types/debugger';
import type { ProbeXSessionClient } from './probexClient';
import { checkBytes, checkHpmTarget, findXpiBankForRange, hpmImageKind, programHpmXpi, type HpmXpiOverrides } from './hpmXpiLoader';

export function managedPoint(point: Pick<Breakpoint, 'type'>) {
  return point.type === 'SW' || point.type === 'Auto';
}

export function instructionPatch(bytes: Uint8Array) {
  if (bytes.length < 2 || (bytes[0]! & 31) === 31) throw Error('Unsupported XPI instruction');
  const patch = (bytes[0]! & 3) === 3 ? Uint8Array.of(0x73, 0, 0x10, 0) : Uint8Array.of(2, 0x90);
  if (bytes.length < patch.length || patch.every((b, i) => b === bytes[i]))
    throw Error('Incomplete instruction or existing EBREAK');
  return patch;
}

export function flashPointRange(chip: string, address: number, length: number, options: HpmXpiOverrides) {
  const arm = cortexPointProfile(chip);
  if (!arm) {
    const reason = cortexPointFailure(chip);
    if (reason) throw Error(reason);
  }
  if (arm && length === 2 && inCortexCode(arm, address)) return;
  if (!Number.isInteger(address) || (address & 1) || !findXpiBankForRange(chip, address, address + length))
    throw Error('Software breakpoints require an aligned HPM XPI or supported Cortex-M Flash instruction');
  hpmImageKind([{ name: 'Breakpoint', address, data: new Uint8Array(length) }], chip, options);
}

// Retain complete original sectors until verified restoration. Store the
// expected bytes as well, so recovery never overwrites a changed sector.
type Sector = { base: number; original: number[]; expected: number[] };
type Journal = { ready: boolean; addresses: number[]; sectors: Sector[]; options: HpmXpiOverrides; dcsr: number };
const DCSR = 0x7b0;
const EBREAK = 0xb000;
const same = (a: Uint8Array, b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

// A stale or malformed record must not turn reconnect into a general
// Flash write. Reconstruct every permitted change from the saved instruction.
export function validateFlashJournal(record: Journal, chip: string) {
  if (!record.ready) throw Error('Interrupted XPI operation. Check target context and Flash before recovery.');
  if (!Number.isInteger(record.dcsr) || !record.options || !record.addresses.length)
    throw Error('Invalid Flash breakpoint journal');
  if (!Array.isArray(record.sectors) || !record.sectors.length) throw Error('Missing saved XPI sector');
  const seen = new Set<number>();
  const sectors = record.sectors.map(s => {
    if (seen.has(s.base)) throw Error('Duplicate saved XPI sector');
    seen.add(s.base);
    const size = s.original.length;
    if (!Array.isArray(s.original) || !Array.isArray(s.expected) || !size || (size & (size - 1)) || s.base % size || s.expected.length !== size ||
      !s.original.every(x => Number.isInteger(x) && x >= 0 && x <= 255)) throw Error('Invalid saved XPI sector');
    flashPointRange(chip, s.base, size, record.options);
    return { ...s, used: false, bytes: Uint8Array.from(s.original) };
  });
  const byteAt = (a: number) => {
    const s = sectors.find(x => a >= x.base && a < x.base + x.bytes.length);
    if (!s) throw Error('Missing saved XPI sector');
    s.used = true;
    return { bytes: s.bytes, offset: a - s.base };
  };
  let end = 0;
  for (const a of record.addresses) {
    const { bytes, offset } = byteAt(a);
    const size = (bytes[offset]! & 3) === 3 ? 4 : 2;
    flashPointRange(chip, a, size, record.options);
    if (a < end) throw Error('Overlapping XPI instructions');
    end = a + size;
    const instruction = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      const at = byteAt(a + i);
      instruction[i] = at.bytes[at.offset]!;
    }
    instructionPatch(instruction).forEach((v, i) => {
      const at = byteAt(a + i);
      at.bytes[at.offset] = v;
    });
  }
  for (const s of sectors) if (!s.used || !same(s.bytes, s.expected)) throw Error('Invalid saved XPI patch');
}

export class FlashCommitUnknown extends Error {}

function enabledPoints(points: Breakpoint[]) {
  return JSON.stringify(points.filter(p => p.enabled).map(p => [p.type, p.address, p.extraAddresses]));
}

export class FlashRun {
  private originals = new Map<number, Uint8Array>();
  private configuration = '';
  // The original code is visible to the debugger while NOR remains patched.
  parked = false;
  stepped = false;

  matches(points: Breakpoint[], options: HpmXpiOverrides) {
    return this.configuration === enabledPoints(points) && JSON.stringify(this.options) === JSON.stringify(options);
  }

  private async verify() {
    const record = this.record;
    if (!record?.ready || localStorage.getItem(this.key) !== JSON.stringify(record))
      throw Error('Missing Flash breakpoint recovery record');
    for (const sector of record.sectors) {
      if (!same(await this.client.readSba(sector.base, sector.expected.length), sector.expected))
        throw Error('Flash changed during debugging. Recovery required at 0x' + sector.base.toString(16));
    }
  }

  private async effect(pc: number) {
    const original = this.originals.get(pc);
    if (!original || this.client.getActiveCoreIndex() !== 0) return;
    const regs = await this.client.readRv32Registers(stopRegisters).catch(() => undefined);
    if (!regs) return;
    const arch = findChipById(this.client.targetId)?.coreArch;
    const writes = await planHpmStep(pc, original, regs, !!arch?.toLowerCase().split('_').includes('xandesperf'));
    const next = writes?.at(-1)?.[1];
    if (!writes || next === undefined || this.originals.get(next - 2)?.length === 4) return;
    return { regs, writes };
  }

  async park(pc: number) {
    if (!(await this.effect(pc))) return false;
    await this.verify();
    this.parked = true;
    this.stepped = false;
    showOriginalCode(this.client, (addr, data) => {
      for (const s of this.record?.sectors ?? []) {
        const end = Math.min(addr + data.length, s.base + s.expected.length);
        for (let a = Math.max(addr, s.base); a < end; a++) {
          if (data[a - addr] === s.expected[a - s.base]) data[a - addr] = s.original[a - s.base]!;
        }
      }
    });
    return true;
  }

  async displace(pc: number, current: () => boolean) {
    if (!this.parked || this.stepped) return;
    await this.verify();
    const plan = await this.effect(pc);
    if (!plan) return;
    const { regs, writes } = plan;
    const expected = regs.slice(0, 33);
    for (const [r, v] of writes) expected[r === 0x7b1 ? 32 : r - 0x1000] = v;
    const stop = await this.client.pollTargetHalted();
    if (!stop.halted || stop.pc !== pc || !current()) throw Error('Flash step cancelled');
    try {
      await this.client.writeRv32Registers(writes);
      const after = await this.client.readRv32Registers(stopRegisters.slice(0, 33));
      if (expected.some((v, i) => after[i] !== v) || !(await this.client.pollTargetHalted()).halted)
        throw Error('Unexpected register or halt state');
    } catch (cause) {
      this.parked = false;
      throw new FlashCommitUnknown('Unconfirmed RV32 register step. Reconnect before continuing.', { cause });
    }
    this.stepped = true;
    return expected[32];
  }

  async continuePatched(current: () => boolean) {
    if (!this.parked || !this.stepped) throw Error('Missing Flash step');
    await this.verify();
    const stop = await this.client.pollTargetHalted();
    const [dcsr] = await this.client.readRv32Registers([DCSR]);
    if (!stop.halted || stop.pc === undefined || !current()) throw Error('Flash run cancelled');
    this.checkPatchPc(stop.pc);
    if (dcsr === undefined || !(dcsr & 0x8000)) throw Error('EBREAKM unavailable');
    this.parked = false;
    this.stepped = false;
    showOriginalCode(this.client);
    await this.client.resume(current);
  }

  private checkPatchPc(pc: number) {
    if (this.originals.get(pc - 2)?.length === 4) throw Error('PC is inside a 32-bit XPI breakpoint');
  }

  private tokens: number[] = [];
  readonly software = new Set<number>();
  private record?: Journal;
  constructor(private client: ProbeXSessionClient, private key: string, private options: HpmXpiOverrides,
    private loader?: Uint8Array) { }

  static key(chip: string, serial: string) {
    return 'probex.flashBP.v1.' + JSON.stringify([chip, serial]);
  }

  async allocate(points: Breakpoint[]) {
    this.configuration = enabledPoints(points);
    const targets = new Map<number, Breakpoint['type']>();
    for (const bp of points) {
      if (!bp.enabled) continue;
      for (const addr of [bp.address, ...bp.extraAddresses ?? []]) {
        if (targets.has(addr)) throw Error('Duplicate breakpoint address');
        targets.set(addr, bp.type);
      }
    }
    for (const [address, type] of targets) {
      if (type === 'HW') continue;
      if (type === 'Auto') {
        const token = -1 - this.tokens.length;
        try {
          await this.client.installBreakpoint(address, token);
          this.tokens.push(token);
          continue;
        } catch (error) {
          if (!(error instanceof TriggerBankFull)) throw error;
        }
      }
      flashPointRange(this.client.targetId, address, 2, this.options);
      this.software.add(address);
    }
  }

  async releaseHardware() {
    while (this.tokens.length) {
      await this.client.removeBreakpoint(this.tokens.at(-1)!);
      this.tokens.pop();
    }
  }

  async arm() {
    const c = this.client;
    checkHpmTarget(c);
    if (!this.key || localStorage.getItem(this.key)) throw Error('Flash breakpoint recovery required or missing probe serial');
    const segments: { name: string; address: number; data: Uint8Array; original: Uint8Array }[] = [];
    let end = 0;
    for (const address of [...this.software].sort((a, b) => a - b)) {
      if (address < end) throw Error('Overlapping XPI breakpoints');
      const first = await c.readSba(address, 2);
      const size = (first[0]! & 3) === 3 ? 4 : 2;
      flashPointRange(c.targetId, address, size, this.options);
      const original = size === 2 ? first : await c.readSba(address, size);
      const data = instructionPatch(original);
      this.originals.set(address, original);
      segments.push({ name: 'EBREAK', address, data, original });
      end = address + data.length;
    }
    const [pc, dcsr] = await c.readRv32Registers([0x7b1, DCSR]);
    if (pc === undefined) throw Error('Missing DPC');
    this.checkPatchPc(pc);
    if (dcsr === undefined) throw Error('Missing DCSR');
    const record: Journal = { ready: false, addresses: segments.map(s => s.address), sectors: [], options: this.options, dcsr };
    this.record = record;
    const save = () => {
      const serialized = JSON.stringify(record);
      localStorage.setItem(this.key, serialized);
      if (localStorage.getItem(this.key) !== serialized) throw Error('Cannot retain Flash breakpoint recovery data');
    };
    await programHpmXpi(c, segments, () => { }, this.loader, this.options, (base, before, after) => {
      for (const { address, original } of segments) {
        const start = Math.max(base, address), stop = Math.min(base + before.length, address + original.length);
        if (stop > start) checkBytes(original.slice(start - address, stop - address), before.slice(start - base, stop - base), start);
      }
      record.sectors.push({ base, original: Array.from(before), expected: Array.from(after) });
      save();
    });
    record.ready = true;
    save();
    await c.writeRv32Registers([[DCSR, dcsr | EBREAK]]);
    if (!((await c.readRv32Registers([DCSR]))[0]! & 0x8000)) throw Error('EBREAKM unavailable');
    await c.fenceI();
  }

  async restore(reconnect = false, native?: string) {
    const c = this.client;
    const record: Journal | undefined = reconnect ? JSON.parse(native ?? localStorage.getItem(this.key) ?? 'null') : this.record;
    if (!record) {
      if (native !== undefined) throw Error('Invalid native breakpoint journal');
      return;
    }
    if (reconnect) validateFlashJournal(record, c.targetId);
    if (!record.sectors.length) return;
    const segments = [];
    for (const { base, original, expected } of record.sectors) {
      flashPointRange(c.targetId, base, original.length, record.options);
      const actual = await c.readSba(base, original.length);
      if (same(actual, original)) continue;
      if (!same(actual, expected)) throw Error('Flash changed during debugging. Recovery required at 0x' + base.toString(16));
      segments.push({ name: 'Restore XPI', address: base, data: Uint8Array.from(original) });
    }
    if (segments.length) {
      if (native === undefined) localStorage.setItem(this.key, JSON.stringify({ ...record, ready: false }));
      await programHpmXpi(c, segments, () => { }, this.loader, record.options, (base, before, after) => {
        const saved = record.sectors.find(s => s.base === base);
        if (!saved || !same(before, saved.expected) || !same(after, saved.original)) throw Error('XPI sector changed during recovery');
      });
    }
    const [dcsr] = await c.readRv32Registers([DCSR]);
    if (dcsr === undefined) throw Error('Missing DCSR');
    await c.writeRv32Registers([[DCSR, (dcsr & ~EBREAK) | (record.dcsr & EBREAK)]]);
    await c.fenceI();
    const [restored] = await c.readRv32Registers([DCSR]);
    if (restored === undefined || ((restored ^ record.dcsr) & EBREAK)) throw Error('DCSR breakpoint bits not restored');
    if (native === undefined) localStorage.removeItem(this.key);
    showOriginalCode(c);
    this.parked = false;
    this.record = undefined;
  }
}
