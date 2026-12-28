// SPDX-License-Identifier: BSD-3-Clause
import { FlashCommitUnknown } from './flashPointShared';
import { showOriginalCode } from './hpmStep';
import { cortexPointProfile, cortexSectorSize, inCortexCode } from './targetProfile';
import { webStepPlan } from './webStepPlan';
import { thumbMemoryReadAddresses } from './thumbMemory';
import type { ProbeXSessionClient as Client } from './probexClient';
import type { Breakpoint } from '../types/debugger';

function desktopPlanner() {
  return (globalThis as { __TAURI_INTERNALS__?: import('./probeTypes').TauriInternalsLike })
    .__TAURI_INTERNALS__?.invoke;
}
const CONFIG = 0x4001e504;
const READY = 0x4001e400;
type ProbeStep = { reads: number[]; identity: number[] | null };
type Pages = Record<number, number[]>;
export type Journal = { identity: number[]; addresses: number[]; original: Pages };
type Plan = { flm: number[]; patched: Pages; actions: Record<number, [number, number][]> };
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
// Match the native snapshot. Unknown forms retain the complete core state.
function stepSelectors(h: number, l?: number) {
  const ids = new Set([14, 15, 16]);
  if (h >= 0x2000 && h <= 0x3fff) ids.add((h >>> 8) & 7);
  else if ((h >= 0x6000 && h <= 0x8fff) || (h & 0xffc0) === 0x4280)
    ids.add(h & 7).add((h >>> 3) & 7);
  else if ((h & 0xfbf0) === 0xf240 && l !== undefined && l < 0x8000) ids.add((l >>> 8) & 15);
  else if (h !== 0xbf00 && !(h >= 0xd000 && h <= 0xddff) && !(h >= 0xe000 && h <= 0xe7ff))
    return Array.from({ length: 17 }, (_, i) => i);
  return [...ids];
}

export class CortexFlashRun {
  private features = new WeakMap<Journal, Map<number, number>>();

  private async feature(j: Journal, address: number) {
    const cache = this.features.get(j) ?? new Map<number, number>();
    if (!cache.has(address)) cache.set(address, await this.word(address));
    this.features.set(j, cache);
    return cache.get(address)!;
  }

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
      this.c.getActiveCoreIndex() !== (profile.generic?.ap ?? 0) ||
      !this.c.isConnected()
    )
      throw Error('Cortex Flash target changed');
    return profile;
  }

  private unit(address?: number) {
    return cortexSectorSize(this.guard(), address);
  }
  private baseOf(a: number) {
    const unit = this.unit(a);
    const g = this.guard().generic;
    let origin = 0;
    if (g) for (const [offset] of g.regions) {
      if (g.base + offset > a) break;
      origin = g.base + offset;
    }
    return origin + Math.floor((a - origin) / unit) * unit;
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

  async allocate(points: Breakpoint[], allowFlash?: (addresses: number[]) => boolean) {
    this.configuration = config(points);
    const seen = new Set<number>();
    const profile = this.guard();
    const auto: {addr: number; priority: number}[] = [];
    for (const point of points.filter((p) => p.enabled)) {
      for (const addr of [point.address, ...(point.extraAddresses ?? [])]) {
        if (seen.has(addr)) throw Error('Duplicate Cortex breakpoint');
        seen.add(addr);
        if (point.type === 'HW') continue;
        if (!inCortexCode(profile, addr)) throw Error('Outside selected Cortex-M code Flash');
        if (point.type === 'Auto') auto.push({ addr, priority: 0 });
        else this.software.add(addr);
      }
    }
    if (!auto.length) return;
    const ctrl = await this.word(0xe0002000);
    const count = ((ctrl >>> 8) & 112) | ((ctrl >>> 4) & 15);
    let free = 0;
    for (let i = 0; i < count && free < auto.length; i++)
      if (!((await this.word(0xe0002008 + 4 * i)) & 1)) free++;
    if (free < auto.length) {
      for (const p of auto) {
        const h = (await this.word(p.addr & ~3) >>> ((p.addr & 2) * 8)) & 0xffff;
        p.priority = Number((h >= 0xb660 && h <= 0xb67f) || (h & 0xff00) === 0xbe00 ||
          [0xbf20, 0xbf30, 0xbf40, 0xe97f].includes(h) || (h & 0xfe00) === 0xde00 ||
          (h & 0xff60) === 0xe840 || (h & 0xfc00) === 0xec00 ||
          (h & 0xff80) === 0xf380 || (h & 0xfff0) === 0xf7f0 || h >= 0xfc00);
      }
      auto.sort((a, b) => b.priority - a.priority);
      // A generic loader may erase a full sector. Ask before installing any points.
      const overflow = auto.slice(free).map(p => p.addr);
      const sectors = new Set(overflow.map(a => this.baseOf(a)));
      for (const { addr } of auto.slice(0, free)) {
        const base = this.baseOf(addr);
        if (!sectors.has(base)) {
          overflow.push(addr);
          sectors.add(base);
        }
      }
      if (profile.generic && !allowFlash?.(overflow))
        throw Error('No hardware slots left. Select Software explicitly to use the download Flashloader');
      this.guard();
    }
    for (const [i, { addr }] of auto.entries()) {
      this.heat.set(addr, 0);
      if (i >= free) { this.software.add(addr); continue; }
      const token = 0x70000000 + this.tokens.length;
      await this.c.installBreakpoint(addr, token);
      this.tokens.push(token);
      this.hardware.set(addr, token);
    }
  }

  private hardware = new Map<number, number>();
  private heat = new Map<number, number>();
  private expensive = new Set<number>();
  private stops = 0;
  private cooldown = 0;
  private lastFallback?: number;
  private consecutive = 0;

  // Match Cortex BreakpointHeat. Only swap during a required sector reinsert.
  private record(pc: number, fallback: boolean) {
    const costly = fallback && this.heat.has(pc);
    this.consecutive = costly ? (this.lastFallback === pc ? this.consecutive + 1 : 1) : 0;
    this.lastFallback = costly ? pc : undefined;
    if (!this.heat.has(pc)) return;
    if (this.cooldown) this.cooldown--;
    if (++this.stops % 8 === 0)
      for (const [a, n] of this.heat) this.heat.set(a, n >>> 1);
    if (fallback) this.expensive.add(pc);
    const score = this.heat.get(pc)! + (this.expensive.has(pc) ? 8 : 1);
    this.heat.set(pc, score);
    if (!fallback || score < 16) return;
    const local = [...this.hardware.keys()]
      .filter(a => this.baseOf(a) === this.baseOf(pc) && score - this.heat.get(a)! >= 12)
      .sort((a, b) => this.heat.get(a)! - this.heat.get(b)! || b - a)[0];
    const sustained = this.cooldown <= 8 && this.consecutive >= 6;
    if (local !== undefined || (this.cooldown && !sustained)) return local;
    const patched = new Set([...this.software].map(a => this.baseOf(a)));
    const remote = [...this.hardware.keys()]
      .filter(a => this.baseOf(a) !== this.baseOf(pc))
      .map(a => {
        const writes = patched.has(this.baseOf(a)) ? 2 : 1;
        const cost = Math.ceil(writes * this.unit(a) / this.unit(pc));
        return { a, threshold: this.heat.get(a)! + ((sustained ? 1 : 3) + cost) * 8 };
      })
      .filter(p => p.threshold <= score)
      .sort((a, b) => a.threshold - b.threshold || b.a - a.a)[0];
    if (remote) {
      this.cooldown = 16;
      this.consecutive = 0;
    }
    return remote?.a;
  }

  private async takeSlot(a: number) {
    const token = this.hardware.get(a)!;
    await this.c.removeBreakpoint(token);
    this.tokens.splice(this.tokens.indexOf(token), 1);
    this.hardware.delete(a);
    return token;
  }

  private async putSlot(a: number, token: number) {
    await this.c.installBreakpoint(a, token);
    this.tokens.push(token);
    this.hardware.set(a, token);
  }

  async releaseHardware() {
    while (this.tokens.length) {
      await this.c.removeBreakpoint(this.tokens.at(-1)!);
      this.tokens.pop();
    }
  }

  private async snapshot() {
    const { part, pages, device, regions, codeStart, generic } = this.guard();
    const values: number[] = [];
    const invoke = desktopPlanner();
    for (;;) {
      const input = { part, pages, device, regions, codeStart, values, generic };
      const step = invoke
        ? await invoke<ProbeStep | null>('cortex_probe', { input })
        : await webStepPlan<ProbeStep>('cortex_probe', input);
      if (!step) {
        if (!device && values.length === 1) throw Error('nRF52 Flash requires a Cortex-M4');
        if (generic) throw Error('Wrong or busy Flashloader target. Check core, halt, thread mode and caches');
        throw Error('Wrong or busy debug target');
      }
      if (step.identity && (values.length === 11 || values.length === 18)) return { values: values.slice(0, 11), identity: step.identity };
      if (!step.reads.length || values.length + step.reads.length > 18) throw Error('Invalid Flash probe plan');
      for (const address of step.reads) values.push(await this.word(address));
    }
  }

  private async pages(bases: number[]) {
    const profile = this.guard();
    const pages: Pages = {};
    for (const base of bases) {
      if (!inCortexCode(profile, base) || base !== this.baseOf(base)) throw Error('Invalid backup address');
      pages[base] = Array.from(await this.read(base, this.unit(base)));
    }
    return pages;
  }

  private async ready() {
    for (let i = 0; i < 512; i++) if ((await this.word(READY)) === 1) return;
    throw Error('NVMC timeout');
  }

  private async transaction(journal: Journal, restore: boolean, native?: string) {
    if (native !== undefined && localStorage.getItem(this.key) !== null)
      throw Error('Cortex backup changed');
    const { values, identity } = await this.snapshot();
    if (!same(identity, journal.identity)) throw Error('Wrong device or Flash bank for this backup');
    // S_RETIRE_ST is read-to-clear. Ignore execution before this transaction,
    // but reject any new retirement observed during verification, as in RSP.
    values[1] = values[1]! & ~(1 << 24);
    const live = await this.pages(Object.keys(journal.original).map(Number));
    const input = { journal, checks: values, live, restore, generic: this.guard().generic };
    const invoke = desktopPlanner();
    const result = invoke
      ? { Ok: await invoke<Plan>('plan_cortex_pages', input) }
      : await webStepPlan<{ Ok: Plan } | { Err: string }>('cortex_pages', input);
    if (!result || 'Err' in result) throw Error(result?.Err ?? 'Missing Cortex Flash planner');
    const { patched, actions, flm } = result.Ok;
    const text = await backup(journal);
    if (native !== undefined) {
      // The digest covers the journal, not the whitespace or key order of its JSON envelope.
      const { checksum, pending } = JSON.parse(native);
      if (pending || JSON.stringify({ journal, checksum }) !== text)
        throw Error('Invalid native Cortex Flash backup checksum');
    }
    const { device } = this.guard();
    if (device ? Object.keys(actions).length : flm.length) throw Error('Unexpected Flash backend');
    if (device && flm.length) {
      await this.c.debugPatch({ device, journal, restore, preflight: true });
      this.guard();
    }
    if (!restore) {
      if (!this.key || localStorage.getItem(this.key) !== null)
        throw Error('Missing serial or pending Flash recovery');
      localStorage.setItem(this.key, text);
      this.journal = journal;
      this.patched = patched;
    }
    const verify = async () => {
      if (!same((await this.snapshot()).values, values)) throw Error('Device changed during Flash verification');
      for (const [key, expected] of Object.entries(restore ? journal.original : patched))
        if (!same(await this.read(Number(key), this.unit(Number(key))), expected))
          throw Error('Flash page changed during transaction');
    };
    const checkRecord = () => {
      if (localStorage.getItem(this.key) !== (native === undefined ? text : null))
        throw Error('Cortex backup changed');
    };
    checkRecord();
    if (device && flm.length) {
      const pending = JSON.stringify({ ...JSON.parse(text), pending: true });
      localStorage.setItem(this.key, pending);
      try {
        if (localStorage.getItem(this.key) !== pending) throw Error('Missing FLM backup');
        await this.c.debugPatch({ device, journal, restore, preflight: false });
        this.guard();
        await verify();
        this.guard();
        if (localStorage.getItem(this.key) !== pending) throw Error('FLM backup changed');
        if (native === undefined) localStorage.setItem(this.key, text);
        else localStorage.removeItem(this.key);
      } catch (cause) {
        throw new FlashCommitUnknown(
          "Debug FLM interrupted. Inspect target context and Flash before continuing. " + String(cause),
          { cause },
        );
      }
    }
    for (const [key, ops] of Object.entries(actions)) {
      const base = Number(key);
      if (!same((await this.snapshot()).values, values) || !same(await this.read(base, this.unit(base)), live[base]!))
        throw Error('Flash target changed');
      checkRecord();
      try {
        for (const [addr, value] of ops) {
          await this.write(addr, value);
          await this.ready();
          if (addr === 0x4001e508 && (await this.read(base, this.unit(base))).some((b) => b !== 255))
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
      if (!same(await this.read(base, this.unit(base)), (restore ? journal.original : patched)[base]!))
        throw Error('Flash page verification failed');
    }
    if (!device || !flm.length) {
      checkRecord();
      await verify();
      checkRecord();
    }
    if (restore && native === undefined) localStorage.removeItem(this.key);
  }

  async arm() {
    const addresses = [...this.software].sort((a, b) => a - b);
    const { identity: id } = await this.snapshot();
    const original = await this.pages([...new Set(addresses.map((a) => this.baseOf(a)))]);
    await this.transaction({ addresses, identity: id, original }, false);
  }

  async restore(reconnect = false, native?: string) {
    if (this.key && JSON.parse(localStorage.getItem(this.key) ?? 'null')?.pending)
      throw new FlashCommitUnknown('Interrupted debug FLM. Inspect saved sectors and target context.');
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

  async park(pc: number) {
    if (!this.software.has(pc) && !(this.hardware.has(pc) && this.journal && this.guard().generic)) return false;
    const j = this.journal;
    if (!j || !this.patched) throw Error('Missing Cortex Flash journal');
    this.parked = true;
    this.stepped = false;
    showOriginalCode(this.c, (addr, data) => {
      for (const a of j.addresses)
        for (let i = 0; i < 2; i++) {
          const offset = a + i - addr;
          if (data[offset] === (i ? 0xbe : 0))
            data[offset] = j.original[this.baseOf(a)]![(a - this.baseOf(a)) + i]!;
        }
    });
    return true;
  }

  private originalWord(addr: number): number | undefined {
    const j = this.journal;
    if (!j || (addr & 3) !== 0) return undefined;
    const base = this.baseOf(addr);
    const page = j.original[base];
    if (!page) return undefined;
    const off = addr - base;
    if (off < 0 || off + 4 > page.length) return undefined;
    return (page[off]! | (page[off + 1]! << 8) | (page[off + 2]! << 16) | (page[off + 3]! << 24)) >>> 0;
  }

  // Cortex-M can execute the actual instruction, including Thumb-2 and MMIO.
  // Leave programming mode before stepping and reuse the saved original bytes.
  async stepFlash(pc: number, current: () => boolean, program: (task: () => Promise<void>) => Promise<void>, stopNow?: Awaited<ReturnType<Client["pollTargetHalted"]>>) {
    if (!this.parked || this.stepped || (!this.software.has(pc) && !this.hardware.has(pc))) return;
    const journal = this.journal;
    if (!journal || !this.guard().generic) return;
    const stop = stopNow ?? await this.c.pollTargetHalted();
    if (!stop.halted || stop.pc !== pc || !current()) throw Error('Stale Cortex-M breakpoint stop');
    const hardware = this.hardware.has(pc);
    if (!hardware && stop.dfsr === 2) {
      const next = await this.displace(pc, current);
      if (next !== undefined) { this.record(pc, false); return next; }
    }
    if (!hardware) await program(() => this.restore());
    if (!current()) throw Error('Cortex-M step cancelled');
    try {
      const token = hardware ? await this.takeSlot(pc) : undefined;
      await this.c.step();
      const after = await this.c.pollTargetHalted();
      if (!after.halted || after.pc === undefined || (after.dfsr! & 31) !== 1)
        throw Error('Interrupted Cortex-M step');
      const cold = this.record(pc, !hardware);
      if (token !== undefined) {
        await this.putSlot(pc, token);
      } else {
        if (cold !== undefined) {
          await this.putSlot(pc, await this.takeSlot(cold));
          this.software.delete(pc);
          this.software.add(cold);
        }
        const addresses = [...this.software].sort((a, b) => a - b);
        const original: Pages = {};
        for (const base of new Set(addresses.map(a => this.baseOf(a)))) {
          original[base] = journal.original[base] ?? (await this.pages([base]))[base]!;
        }
        if (!current()) throw Error('Cortex-M step cancelled');
        await program(() => this.transaction({ ...journal, addresses, original }, false));
      }
      await this.park(pc);
      this.stepped = true;
      return after.pc;
    } catch (cause) {
      throw new FlashCommitUnknown('Unconfirmed Cortex-M step or breakpoint reinsert. Inspect target before continuing.', { cause });
    }
  }

  private async restoreScratch(scratch: number, saved: number) {
    this.guard();
    if (!(await this.c.pollTargetHalted()).halted) throw Error('Core not halted for RAM restore');
    await this.write(scratch, saved);
    if (await this.word(scratch) !== saved) throw Error('RAM restore failed');
  }

  async displace(pc: number, current: () => boolean) {
    if (!this.parked || this.stepped || !this.software.has(pc)) return;
    const j = this.journal;
    if (!j) throw Error('Missing Cortex Flash journal');
    const page = j.original[this.baseOf(pc)]!;
    const off = pc - this.baseOf(pc);
    const instruction = page[off]! | (page[off + 1]! << 8);
    const g = this.guard().generic;
    if (g && localStorage.getItem(this.key) !== await backup(j)) throw Error('Cortex-M backup changed');
    const wide = instruction >= 0xe800 ? page[off + 2]! | (page[off + 3]! << 8) : undefined;
    const batch = g && typeof this.c.thumbRegisterBatch === 'function';
    const v81 = !!g && ['Cortex-M52', 'Cortex-M55', 'Cortex-M85'].includes(g.core);
    const selectors = stepSelectors(instruction, wide);
    // RAM fallback checks SP even for non-stack transfers.
    if (g && !v81 && g.scratch !== undefined && !selectors.includes(13)) selectors.push(13);
    const snapshot = async () => {
      if (!batch) {
        const r = await this.c.readCoreRegisters();
        return [...Array.from({ length: 13 }, (_, i) => r['R' + i]!), r.SP!, r.LR!, r.PC!, r.xPSR!];
      }
      const regs = Array<number>(17).fill(0);
      const values = await this.c.thumbRegisterBatch(selectors);
      selectors.forEach((id, i) => { regs[id] = values[i]!; });
      return regs;
    };
    const regs = await snapshot();
    type MemWrite = { address: number; value: number };
    type Step = {
      after: number[];
      store?: number; width?: number; value?: number;
      read?: number; count?: number; gather?: number[]; lane_width?: number;
      scratch?: number; opcode?: number; next?: number;
      writes?: [number, number][];
      reg_writes?: [number, number][];
      mem_writes?: MemWrite[];
    };
    const readAddrs = g ? null : thumbMemoryReadAddresses(pc, instruction, regs[13]!);
    let memory: [number, number][] | undefined;
    if (readAddrs !== null) {
      memory = [];
      for (const addr of readAddrs) {
        const original = this.originalWord(addr);
        if (original !== undefined) {
          memory.push([addr, original]);
          continue;
        }
        try {
          const bytes = await this.c.readMemory(addr, 4);
          if (bytes.length !== 4) return;
          memory.push([addr, new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)]);
        } catch {
          return;
        }
      }
    }
    const input: Record<string, unknown> = {
      pc,
      instruction,
      core: { cpuid: await this.word(0xe000ed00) },
      wide,
      regs,
      icsr: await this.word(0xe000ed04),
      ccr: await this.word(0xe000ed14),
      dhcsr: await this.word(0xe000edf0),
      dfsr: await this.word(0xe000ed30),
      ...(memory !== undefined ? { memory } : {}),
    };
    if (g) {
      const half = async (address: number) => (await this.word(address & ~3) >>> ((address & 2) * 8)) & 0xffff;
      const live = await half(pc);
      if (live !== 0xbe00 || (wide !== undefined && await half(pc + 2) !== wide))
        throw Error('Cortex-M Flash instruction changed');
      const core = input.core as { cpuid: number; pfr1?: number };
      if (core.cpuid !== j.identity[2] || input.ccr !== j.identity[3] || await this.word(0xe000ed0c) !== j.identity[4])
        throw Error('Cortex-M target changed');
      core.pfr1 = g.core === 'Cortex-M23' ? undefined : await this.feature(j, 0xe000ed44);
      const start = this.guard().codeStart ?? g.base;
      const baseline = g.core === 'Cortex-M23';

      if (v81) {
        if (pc - start < 34) return;
        const window = new Uint8Array(34);
        const missing = Math.max(0, 34 - off);
        if (missing) {
          const previous = await this.read(pc - 34, missing);
          if (previous.some((byte, i) => (i & 1) && byte === 0xbe)) return;
          window.set(previous);
        }
        window.set(page.slice(Math.max(0, off - 34), off), missing);
        // Exclude possible Branch Future instructions within PC+30.
        for (let i = 0; i <= 30; i += 2) {
          const prefix = window[i]! | (window[i + 1]! << 8);
          const suffix = window[i + 2]! | (window[i + 3]! << 8);
          if ((prefix & 0xf800) === 0xf000 && (prefix & 0x780) && (suffix & 0xd001) === 0xc001) return;
        }
      }
      const stack = (instruction >= 0x4400 && instruction < 0x4700) ||
        (instruction >= 0xe800 && instruction < 0xfa00) || (instruction & 0xff00) === 0xb000 || (instruction & 0xf600) === 0xb400;
      const context = !(j.identity[4]! & 0x8000) && (!g.secure || !((await this.word(0xe002ed94)) & 1))
        ? await this.c.thumbDataContext(!!g.secure, v81 || core.pfr1 === 0x200 || core.pfr1 === 0x210, stack)
        : undefined;
      const vector = v81 && wide !== undefined && ((instruction >>> 8) === 0xef || (instruction >>> 8) === 0xff ||
        ((instruction & 0xffc0) === 0xf000 && (wide === 0xe801 || wide === 0xe001 ||
          ((wide & 0xf001) === 0xc001 && ![0xf00f, 0xf02f].includes(instruction)))) ||
        ((instruction & 0xffc0) === 0xfc80 && (wide & 0x1e1e) === 0x1e00) ||
        (((instruction & 0xfe61) === 0xfc20 || (instruction & 0xfee1) === 0xfc80) && (wide & 0x1ff1) === 0x840) ||
        ((instruction & 0xffb1) === 0xeea0 && [0xb10, 0xb30].includes(wide & 0xfff)) ||
        ((instruction & 0xef00) === 0xee00 && (wide & 0xe00) === 0xe00) ||
        ((instruction & 0xff81) === 0xfe01 && (wide & 0xf00) === 0xf00) ||
        ((instruction & 0xffe0) === 0xeee0 && [2, 12, 13, 14, 15].includes(instruction & 15) && (wide & 0xfff) === 0xa10) ||
        ((instruction & 0xefb1) === 0xee31 && (wide & 0xf10) === 0xf00) ||
        ((instruction & 0xff00) === 0xee00 && (wide & 0xf9f) === 0xb10 &&
          (!(instruction & 128) || !!(instruction & 16))) ||
        ((instruction & 0xfe00) === 0xec00 && !!(instruction & 0x120) && (wide & 0x1f80) === 0xf80) ||
        ((instruction & 0xee40) === 0xec00 && (wide & 0xe00) === 0xe00));
      const loopEnd = v81 && (instruction === 0xf00f || instruction === 0xf02f) &&
        wide !== undefined && (wide & 0xf001) === 0xc001;
      const cpacr = vector || loopEnd ? await this.word(0xe000ed88) : undefined;
      const mvfr1 = v81 && context ? await this.feature(j, 0xe000ef44) : undefined;
      let fp, vpr;
      const floatingInstruction = ((instruction >= 0xec00 && instruction < 0xef00) || (instruction & 0xff00) === 0xfe00) && wide !== undefined &&
          ((wide & 0xe00) === 0xa00 || (v81 && [0xed00, 0xee00, 0xee20, 0xfe00, 0xfe20].includes(instruction & 0xff20) && (wide & 0xf00) === 0x900));
      if (vector || floatingInstruction || (loopEnd && ((cpacr ?? 0) & 0xf00000))) {
        const active = g.secure ? 0x0c000000 : 0x04000000;
        if (!['Cortex-M4', 'Cortex-M7', 'Cortex-M33', 'Cortex-M35P'].includes(g.core) && !v81) return;
        if (!context?.simulate_memory || (context.special & active) !== active ||
            ((cpacr ?? await this.word(0xe000ed88)) & 0xf00000) !== 0xf00000 || ((await this.word(0xe000ef34)) & 1)) return;
        const mvfr0 = await this.feature(j, 0xe000ef40);
        if ((mvfr0 & 255) !== 0x21) return;
        if (vector) {
          if (!mvfr1 || ![1, 2].includes((mvfr1 >>> 8) & 15)) return;
          if (!batch) vpr = await this.c.thumbVectorPredicate();
        }
        const values = vector && batch
          ? await this.c.thumbRegisterBatch([36, 33, ...Array.from({ length: 32 }, (_, i) => i + 64)])
          : await this.c.thumbFpRegisters();
        if (vector && batch) vpr = values.shift();
        const [fpscr, ...singles] = values;
        fp = { mvfr0, fpscr, singles };
      }
      input.flash = {
        fp, cpacr, vpr,
        ...context,
        exact_store: typeof this.c.thumbStore === 'function',
        auth: baseline || (v81 && g.secure) ? await this.word(0xe000efb8) : undefined,
        isar3: (instruction >= 0xfa00 && instruction <= 0xfbff) || (instruction >= 0xeac0 && instruction <= 0xeacf) || (instruction >= 0xf300 && instruction <= 0xf3af)
          ? await this.feature(j, 0xe000ed6c) : undefined,
        scalar: v81 && context ? [mvfr1, context.special] : undefined,
        live, secure: !!g.secure, ram: g.ram ?? [], scratch: g.scratch,
        code: [start, g.base + g.size - start],
        guards: ((await this.word(0xe000ed94)) & 1) | ((await this.word(0xe000edfc)) & (1 << 24)),
        dscsr: g.secure || baseline || v81 ? await this.word(0xe000ee08) : 0,
      };
    }
    const invoke = desktopPlanner();
    const compute = async () => invoke
      ? await invoke<Step | null>('plan_thumb_step', { input })
      : await webStepPlan<Step>('thumb_step', input);
    let plan = await compute();
    if (g && plan?.gather) {
      const addresses = plan.gather;
      if (!addresses.length || addresses.length > 16) return;
      const values = [];
      for (const addr of addresses) {
        if (!current() || !Number.isInteger(addr) || (addr & 3) || addr < 0x20000000 || addr >= 0x40000000 ||
            j.addresses.some(a => (a & ~3) === addr)) return;
        values.push(await this.word(addr));
      }
      Object.assign(input.flash as object, { words: [addresses[0], values] });
      plan = await compute();
    } else if (g && plan?.read !== undefined) {
      const { read, count } = plan;
      if (!count || count > 32 || !current() || j.addresses.some(a => a >= read && a < read + count * 4)) return;
      const bytes = await this.read(read, count * 4);
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      Object.assign(input.flash as object, { words: [read, Array.from({ length: count }, (_, i) => data.getUint32(i * 4, true))] });
      plan = await compute();
    }
    if (!plan || plan.read !== undefined || plan.gather) return;
    const regWrites = plan.reg_writes ?? plan.writes ?? [];
    const memWrites = plan.mem_writes ?? [];
    if (!current()) throw Error('Thumb step cancelled');
    const journalPages = this.journal ? Object.keys(this.journal.original).map(Number) : [];
    const width = plan.lane_width ?? 4;
    if (![1, 2, 4].includes(width) || (width < 4 && !g)) return;
    for (const w of memWrites) {
      if (!Number.isInteger(w.address) || w.address % width !== 0 || (width < 4 && w.address < 0x20000000) || w.address >= 0x4000_0000 ||
          journalPages.some((base) => w.address >= base && w.address < base + this.unit(w.address))) return;
    }
    try {
      if (plan.scratch !== undefined) {
        const { scratch, opcode, next } = plan;
        if (scratch !== g?.scratch || opcode === undefined || next === undefined) throw Error('Invalid RAM step');
        const saved = await this.word(scratch);
        try {
          await this.write(scratch, opcode);
          if (await this.word(scratch) !== opcode || !current()) throw Error('RAM step verification failed');
          await this.c.writeCoreRegister('PC', scratch);
          if ((await this.c.readCoreRegisters()).PC !== scratch) throw Error('RAM PC mismatch');
          await this.write(0xe000ed30, 2);
          await this.c.step();
          const stop = await this.c.pollTargetHalted();
          if (!stop.halted || stop.dfsr !== 1 || stop.pc !== scratch + (next - pc)) throw Error('Interrupted RAM step');
          await this.c.writeCoreRegister('PC', next);
          if ((await this.c.readCoreRegisters()).PC !== next) throw Error('Return PC mismatch');
        } finally {
          await this.restoreScratch(scratch, saved);
        }
        this.stepped = true;
        return next;
      }
      if (plan.store !== undefined) {
        if (!g || (plan.width !== 1 && plan.width !== 2 && plan.width !== 4) || plan.value === undefined) throw Error('Invalid Thumb store');
        this.guard();
        const bytes = Uint8Array.of(plan.value, plan.value >>> 8, plan.value >>> 16, plan.value >>> 24).subarray(0, plan.width);
        await this.c.thumbStore(g.part, plan.store, bytes);
      }
      for (const w of memWrites) {
        this.guard();
        if (width < 4 && g) {
          await this.c.thumbStore(g.part, w.address, Uint8Array.of(w.value, w.value >>> 8).subarray(0, width));
          continue;
        }
        await this.write(w.address, w.value);
        if (g && await this.word(w.address) !== w.value) throw Error('Unconfirmed Cortex-M store');
      }
      const floating = regWrites.filter(([i]) => i === 33 || (i >= 64 && i < 96));
      if (floating.length && batch) {
        this.guard();
        await this.c.thumbRegisterBatch([], floating);
        const actual = await this.c.thumbRegisterBatch(floating.map(([i]) => i));
        if (floating.some(([, value], i) => actual[i] !== value))
          throw Error('Unconfirmed floating-point register write');
      } else if (floating.length) {
        for (const [i, value] of floating) {
          this.guard();
          await this.c.writeCoreRegister(i === 33 ? 'FPSCR' : 'S' + (i - 64), value);
        }
        const actual = await this.c.thumbFpRegisters();
        if (floating.some(([i, value]) => actual[i === 33 ? 0 : i - 63] !== value))
          throw Error('Unconfirmed floating-point register write');
      }
      for (const [i, value] of regWrites) {
        if (i === 36) {
          this.guard();
          await this.c.writeCoreRegister('VPR', value);
          if (await this.c.thumbVectorPredicate() !== value) throw Error('Unconfirmed vector predicate write');
          continue;
        }
        if (i === 33 || (i >= 64 && i < 96)) continue;
        if (i > 16) throw Error('Invalid core register write');
        this.guard();
        if (batch) continue;
        const name = i === 13 ? 'SP' : i === 14 ? 'LR' : i === 15 ? 'PC' : i === 16 ? 'xPSR' : 'R' + i;
        await this.c.writeCoreRegister(name, value);
      }
      if (batch) {
        this.guard();
        const core = regWrites.filter(([i]) => i <= 16);
        if (core.length) await this.c.thumbRegisterBatch([], core);
      }
      await this.write(0xe000ed30, 2);
      if (g) {
        const values = await snapshot();
        if (!same(values, plan.after) || (await this.word(0xe000ed30) & 31) !== 0)
          throw Error('Cortex-M register readback failed');
      }
    } catch (cause) {
      throw new FlashCommitUnknown('Unconfirmed Cortex register step. Reconnect before continuing.', {
        cause,
      });
    }
    this.stepped = true;
    return plan.after[15]!;
  }

  async continuePatched(current: () => boolean) {
    if (!this.parked || !this.stepped) throw Error('Missing Thumb step');
    if (!current()) throw Error('Cortex resume cancelled');
    this.parked = false;
    this.stepped = false;
    showOriginalCode(this.c);
    await this.c.resume(current);
  }
}
