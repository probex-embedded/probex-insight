// SPDX-License-Identifier: BSD-3-Clause
import { FlashCommitUnknown } from './flashBreakpoints';
import { showOriginalCode } from './hpmStep';
import { cortexPointProfile } from './targetProfile';
import { webStepPlan } from './webStepPlan';
import type { ProbeXSessionClient as Client } from './probexClient';
import type { Breakpoint } from '../types/debugger';

function desktopPlanner() {
  return (globalThis as { __TAURI_INTERNALS__?: import('./probeTypes').TauriInternalsLike }).__TAURI_INTERNALS__
    ?.invoke;
}
const PAGE = 4096;
const CONFIG = 0x4001e504;
const READY = 0x4001e400;
const checks = [
  0xe000edf0,
  0xe000ed14,
  0x4001e540,
  READY,
  CONFIG,
  0x10000100,
  0x10000010,
  0x10000014,
  0x10000060,
  0x10000064,
];
type Pages = Record<number, number[]>;
type Journal = { identity: number[]; addresses: number[]; original: Pages };
type Plan = { patched: Pages; actions: Record<number, [number, number][]> };
const same = (a: ArrayLike<number>, b: number[]) => a.length === b.length && b.every((v, i) => a[i] === v);
const config = (points: Breakpoint[]) =>
  JSON.stringify(points.filter((p) => p.enabled).map((p) => [p.type, p.address, p.extraAddresses]));
// Bind the original halfwords (which cannot be read back under BKPT) to
// the rest of the backup. The native RSP owner writes the same envelope.
async function backup(journal: Journal) {
  const data = new TextEncoder().encode(JSON.stringify(journal));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return JSON.stringify({ journal, checksum: Array.from(new Uint8Array(digest)) });
}
const baseOf = (a: number) => Math.floor(a / PAGE) * PAGE;

export class CortexFlashRun {
  readonly software = new Set<number>();
  private tokens: number[] = [];
  private configuration = '';
  private journal?: Journal;
  private patched?: Pages;
  private readonly chip: string;
  private readonly transport;
  parked = false;
  stepped = false;
  constructor(
    private c: Client,
    private key: string,
  ) {
    this.chip = c.targetId;
    this.transport = c.getSession()?.activeTransport;
  }

  private guard() {
    const profile = cortexPointProfile(this.chip);
    if (
      !profile ||
      this.chip !== this.c.targetId ||
      this.transport?.arch !== 'ARM_CORTEX_M' ||
      this.transport !== this.c.getSession()?.activeTransport ||
      this.c.getActiveCoreIndex() !== 0 ||
      !this.c.isConnected()
    )
      throw Error('Cortex Flash target changed');
    return profile;
  }

  private async read(addr: number, n = 4) {
    this.guard();
    const bytes = await this.c.readPhysicalMemory(addr, n);
    this.guard();
    if (bytes.length !== n) throw Error('Short Cortex-M read');
    return bytes;
  }

  private async word(addr: number) {
    const bytes = await this.read(addr);
    return new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
  }

  private async write(addr: number, value: number) {
    this.guard();
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    await this.c.writeMemory(addr, bytes);
  }

  matches(points: Breakpoint[]) {
    return this.configuration === config(points);
  }

  async allocate(points: Breakpoint[]) {
    this.configuration = config(points);
    const seen = new Set<number>();
    const profile = this.guard();
    for (const point of points.filter((p) => p.enabled)) {
      for (const addr of [point.address, ...(point.extraAddresses ?? [])]) {
        if (seen.has(addr)) throw Error('Duplicate Cortex breakpoint');
        seen.add(addr);
        if (point.type === 'HW') continue;
        if (!Number.isInteger(addr) || addr < 0 || addr % 2 || addr >= profile.pages * PAGE)
          throw Error('Outside nRF52 code Flash');
        if (point.type === 'Auto') {
          const ctrl = await this.word(0xe0002000);
          const count = ((ctrl >>> 8) & 112) | ((ctrl >>> 4) & 15);
          let free = false;
          for (let i = 0; i < count; i++)
            if (!((await this.word(0xe0002008 + 4 * i)) & 1)) {
              free = true;
              break;
            }
          if (free) {
            const token = 0x70000000 + this.tokens.length;
            await this.c.installBreakpoint(addr, token);
            this.tokens.push(token);
            continue;
          }
        }
        this.software.add(addr);
      }
    }
  }

  async releaseHardware() {
    while (this.tokens.length) {
      await this.c.removeBreakpoint(this.tokens.at(-1)!);
      this.tokens.pop();
    }
  }

  private async snapshot() {
    const profile = this.guard();
    const cpuid = await this.word(0xe000ed00);
    if (((cpuid & 0xff0ffff0) >>> 0) !== 0x410fc240) throw Error('nRF52 Flash requires a Cortex-M4');
    const values = [cpuid];
    for (const addr of checks) values.push(await this.word(addr));
    if (values[6] !== profile.part || values[8] !== profile.pages) throw Error('nRF52 identity mismatch');
    if (
      (values[1]! & 0x027f0005) !== 0x30001 ||
      values[2]! & 0xb0000 ||
      values[3]! & 1 ||
      values[4] !== 1 ||
      values[5] !== 0
    )
      throw Error('Require halted nRF52 with caches disabled and idle NVMC');
    return values;
  }

  private async pages(bases: number[]) {
    const profile = this.guard();
    const pages: Pages = {};
    for (const base of bases) {
      if (!Number.isInteger(base) || base < 0 || base % PAGE || base >= profile.pages * PAGE)
        throw Error('Invalid backup address');
      pages[base] = Array.from(await this.read(base, PAGE));
    }
    return pages;
  }

  private async ready() {
    for (let i = 0; i < 512; i++) if ((await this.word(READY)) === 1) return;
    throw Error('NVMC timeout');
  }

  private async transaction(journal: Journal, restore: boolean, native?: string) {
    const values = await this.snapshot();
    const live = await this.pages(Object.keys(journal.original).map(Number));
    const input = { journal, checks: values, live, restore };
    const invoke = desktopPlanner();
    const result = invoke
      ? { Ok: await invoke<Plan>('plan_cortex_pages', input) }
      : await webStepPlan<{ Ok: Plan } | { Err: string }>('cortex_pages', input);
    if (!result || 'Err' in result) throw Error(result?.Err ?? 'Missing Cortex Flash planner');
    const { patched, actions } = result.Ok;
    const text = await backup(journal);
    if (native !== undefined && text !== native) throw Error('Invalid native Cortex Flash backup checksum');
    if (!restore) {
      if (!this.key || localStorage.getItem(this.key) !== null)
        throw Error('Missing serial or pending Flash recovery');
      localStorage.setItem(this.key, text);
      this.journal = journal;
      this.patched = patched;
    }
    const checkRecord = () => {
      if (native === undefined && localStorage.getItem(this.key) !== text) throw Error('Cortex backup changed');
    };
    checkRecord();
    for (const [key, ops] of Object.entries(actions)) {
      const base = Number(key);
      if (!same(await this.snapshot(), values) || !same(await this.read(base, PAGE), live[base]!))
        throw Error('Flash target changed');
      checkRecord();
      try {
        for (const [addr, value] of ops) {
          await this.write(addr, value);
          await this.ready();
          if (addr === 0x4001e508 && (await this.read(base, PAGE)).some((b) => b !== 255))
            throw Error('NVMC page erase was not confirmed');
          if (addr === CONFIG && (await this.word(CONFIG)) !== value) throw Error('NVMC mode rejected');
        }
      } catch (cause) {
        try {
          await this.ready();
          await this.write(CONFIG, 0);
          await this.ready();
          if ((await this.word(CONFIG)) !== 0) throw Error('NVMC still writable', { cause });
        } catch {
          throw new FlashCommitUnknown('Inspect NVMC and saved Flash pages before continuing', { cause });
        }
        throw cause;
      }
      if (!same(await this.read(base, PAGE), (restore ? journal.original : patched)[base]!))
        throw Error('Flash page verification failed');
    }
    checkRecord();
    if (!same(await this.snapshot(), values))
      throw Error('Device changed during Flash verification');
    for (const [key, expected] of Object.entries(restore ? journal.original : patched))
      if (!same(await this.read(Number(key), PAGE), expected))
        throw Error('Flash page changed during transaction');
    checkRecord();
    if (restore && native === undefined) localStorage.removeItem(this.key);
  }

  async arm() {
    const addresses = [...this.software].sort((a, b) => a - b);
    const identity = (await this.snapshot()).slice(6);
    const original = await this.pages([...new Set(addresses.map(baseOf))]);
    await this.transaction({ addresses, identity, original }, false);
  }

  async restore(reconnect = false, native?: string) {
    const journal: Journal | undefined = reconnect
      ? JSON.parse(native ?? localStorage.getItem(this.key) ?? 'null')?.journal
      : this.journal;
    if (!journal && reconnect) throw Error('Invalid Cortex Flash backup');
    if (journal) await this.transaction(journal, true, native);
    this.journal = undefined;
    this.patched = undefined;
    showOriginalCode(this.c);
    this.parked = false;
  }

  private async verify() {
    if (!this.journal || !this.patched || localStorage.getItem(this.key) !== (await backup(this.journal)))
      throw Error('Missing Cortex Flash backup');
    const state = await this.snapshot();
    if (!same(state.slice(6), this.journal.identity)) throw Error('Unsafe Cortex Flash state');
    for (const [base, bytes] of Object.entries(this.patched))
      if (!same(await this.read(Number(base), PAGE), bytes)) throw Error('Cortex Flash page changed');
    return this.journal;
  }

  async park(pc: number) {
    if (!this.software.has(pc)) return false;
    const j = await this.verify();
    this.parked = true;
    this.stepped = false;
    showOriginalCode(this.c, (addr, data) => {
      for (const a of j.addresses)
        for (let i = 0; i < 2; i++) {
          const offset = a + i - addr;
          if (data[offset] === (i ? 0xbe : 0)) data[offset] = j.original[baseOf(a)]![(a % PAGE) + i]!;
        }
    });
    return true;
  }

  async displace(pc: number, current: () => boolean) {
    if (!this.parked || this.stepped || !this.software.has(pc)) return;
    const j = await this.verify();
    const page = j.original[baseOf(pc)]!;
    const off = pc % PAGE;
    const instruction = page[off]! | (page[off + 1]! << 8);
    const readRegs = async () => {
      const r = await this.c.readCoreRegisters();
      return [...Array.from({ length: 13 }, (_, i) => r['R' + i]!), r.SP!, r.LR!, r.PC!, r.xPSR!];
    };
    const regs = await readRegs();
    const icsr = await this.word(0xe000ed04);
    const wide =
      instruction >= 0xe800 ? page[off + 2]! | (page[off + 3]! << 8) : undefined;
    type Step = { after: number[]; writes: [number, number][] };
    const input = {
      pc,
      instruction,
      core: { cpuid: await this.word(0xe000ed00) },
      wide,
      regs,
      icsr,
      ccr: await this.word(0xe000ed14),
      dhcsr: await this.word(0xe000edf0),
      dfsr: await this.word(0xe000ed30),
    };
    const invoke = desktopPlanner();
    const plan = invoke
      ? await invoke<Step | null>('plan_thumb_step', { input })
      : await webStepPlan<Step>('thumb_step', input);
    if (!plan) return;
    await this.verify();
    if (
      !same(await readRegs(), regs) ||
      (await this.word(0xe000ed04)) !== icsr ||
      (await this.word(0xe000ed30)) !== input.dfsr ||
      (await this.word(0xe000ed00)) !== input.core.cpuid ||
      (await this.word(0xe000ed14)) !== input.ccr ||
      ((await this.word(0xe000edf0)) & 0x037f0005) !== 0x30001 ||
      !current()
    )
      throw Error('Thumb stop changed');
    try {
      for (const [i, value] of plan.writes) {
        this.guard();
        await this.c.writeCoreRegister(i === 16 ? 'xPSR' : i === 15 ? 'PC' : 'R' + i, value);
      }
      if (!same(await readRegs(), plan.after) || ((await this.word(0xe000edf0)) & 0x037f0005) !== 0x30001)
        throw Error('Unexpected Thumb state');
      await this.write(0xe000ed30, 2);
      if ((await this.word(0xe000ed30)) & 31) throw Error('Unexpected stop event');
    } catch (cause) {
      throw new FlashCommitUnknown('Unconfirmed Cortex register step. Reconnect before continuing.', { cause });
    }
    this.stepped = true;
    return plan.after[15]!;
  }

  async continuePatched(current: () => boolean) {
    if (!this.parked || !this.stepped) throw Error('Missing Thumb step');
    await this.verify();
    if (!current()) throw Error('Cortex resume cancelled');
    this.parked = false;
    this.stepped = false;
    showOriginalCode(this.c);
    await this.c.resume(current);
  }
}
