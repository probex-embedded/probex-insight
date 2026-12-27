// SPDX-License-Identifier: BSD-3-Clause
import capabilities from '../../src-tauri/vendor/probex-backend/crates/probex-cortex/debug-capabilities.json';
import { swoBaudSupported, type SwoCapabilities } from './protocol/swo';
import {
  planSwoTargetBaud, planSwoTarget, restoreSwoField, swoTraceGate,
  type SwoEdit, type SwoSnapshot, type SwoTargetPlan,
} from './swoPlan';
import { decodeArmCpuid } from './targetDetection';
import { targetProfile } from './targetProfile';

// Explicitly scoped to the STM32F103ZE SWD AP0 profile. Script support alone
// does not authorize the recorder to take over a trace port.
export function canConfigureSwoTarget(chip: string) {
  const profile = targetProfile(chip);
  if (profile.cortexM) return chip.toLowerCase() === 'stm32f103zet6';
  const engine = profile.cortexEngine;
  return !!engine?.builtin && engine.vendor === 'STMicroelectronics' &&
    engine.deviceName === 'STM32F103ZE' && engine.core === 'Cortex-M3' && engine.ap === 0;
}

export interface SwoTargetPreview {
  traceClockHz: number;
  gated: boolean;
  plan: SwoTargetPlan;
}

interface TargetIo {
  current(): boolean;
  traceInUse(): boolean;
  read(address: number): Promise<number>;
  write(address: number, value: number): Promise<void>;
}

const st = capabilities.identities.find(row => row.name === 'st-main')!;
export const MAX_SWO_TRACE_CLOCK_HZ = 72_000_000;
const DEMCR = 0xe000_edfc, TRCENA = 1 << 24;
const DBG_CR = 0xe004_2004, RCC_CFGR = 0x4002_1004;
const ITM_TER = 0xe000_0e00, ITM_TCR = 0xe000_0e80, BUSY = 1 << 23;

// One preview and at most one capture on the very same link. The UI receives
// a display copy, never the journal used to write or restore hardware.
export class SwoTarget {
  private approved?: {
    preview: SwoTargetPreview;
    caps: string;
    identity: string;
    clock: number;
    demcr: number;
    dbg: number;
    snapshot?: SwoSnapshot;
  };
  private readonly attempted: SwoEdit[] = [];
  private started = false;
  private resetObserved = false;
  private sharedGate = false;

  constructor(private readonly io: TargetIo) {}

  private check() {
    if (!this.io.current()) throw Error('SWO session, target or AP changed');
  }

  private async read(address: number) {
    this.check();
    const word = await this.io.read(address);
    this.check();
    if (!Number.isInteger(word) || word < 0 || word > 0xffff_ffff) throw Error('Invalid target read');
    return word;
  }

  // S_RESET_ST clears on read. Once observed, cleanup must not use this
  // session's register snapshot even if the UID and clock are unchanged.
  private async checkReset() {
    if (this.resetObserved || ((await this.read(0xe000_edf0)) & (1 << 25))) {
      this.resetObserved = true;
      throw Error('Target reset detected. Preview SWO again.');
    }
  }

  private async identity() {
    const cpuid = await this.read(0xe000_ed00);
    if (decodeArmCpuid(cpuid) !== 'Cortex-M3') throw Error('SWO requires a Cortex-M3');
    const id = await this.read(Number(st.codeAddress));
    const size = await this.read(Number(st.densityAddress));
    if ((id & 0xfff) !== 0x414 || st.excludeRevisions?.includes(id >>> 16) ||
        (size & 0xffff) !== 512 || ![0, 0xffff].includes(size >>> 16))
      throw Error('SWO requires the STM32F103ZE high-density 512 KiB profile');
    const uid = [];
    for (let i = 0; i < 3; i++) uid.push(await this.read(Number(st.uidAddress) + 4 * i));
    if (uid.every(x => x === 0) || uid.every(x => x === 0xffff_ffff))
      throw Error('SWO target UID unavailable');
    await this.checkReset();
    return [cpuid, id, size, ...uid].join('/');
  }

  private async snapshot(demcr: number, dbg_cr: number): Promise<SwoSnapshot> {
    if (!(demcr & TRCENA)) throw Error('SWO trace access disabled');
    return {
      demcr, dbg_cr, devid: await this.read(0xe004_0fc8), lsr: await this.read(0xe000_0fb4),
      ter: await this.read(ITM_TER), tcr: await this.read(ITM_TCR),
      acpr: await this.read(0xe004_0010), sppr: await this.read(0xe004_00f0), ffcr: await this.read(0xe004_0304),
    };
  }

  async preview(baud: number, traceClockHz: number, caps: SwoCapabilities): Promise<SwoTargetPreview> {
    if (this.started || !swoBaudSupported(caps, baud) || !Number.isInteger(traceClockHz) ||
        traceClockHz < 1 || traceClockHz > MAX_SWO_TRACE_CLOCK_HZ) throw Error('Invalid STM32F103ZE clock or SWO rate');
    const request = { requested_baud: baud, max_baud: caps.max_baud, trace_clock_hz: traceClockHz, max_divisor: 8192 };
    const rate = await planSwoTargetBaud(request);
    const identity = await this.identity();
    const clock = await this.read(RCC_CFGR);
    if (clock === 0xffff_ffff) throw Error('Invalid RCC clock configuration');
    const demcr = await this.read(DEMCR), dbg = await this.read(DBG_CR);
    if (dbg & 0xe0) throw Error('STM32 trace pins are already in use');
    const gate = await swoTraceGate(demcr);
    // RM0008: a gated TPIU reads as zero. Never save these zeros for rollback.
    const snapshot = gate ? undefined : await this.snapshot(demcr, dbg);
    const plan = gate ? { baud: rate, edits: [gate, {
      name: 'DBGMCU_CR', address: DBG_CR, before: dbg, after: (dbg | 32) >>> 0, mask: 32,
    }] } : await planSwoTarget(request, snapshot!);
    this.check();
    const preview = { traceClockHz, gated: !!gate, plan };
    this.approved = { preview, caps: JSON.stringify(caps), identity, clock, demcr, dbg, snapshot };
    return structuredClone(preview);
  }

  async preflight(baud: number, caps: SwoCapabilities) {
    const saved = this.approved;
    if (this.started || !saved || saved.preview.plan.baud.requested_baud !== baud ||
        saved.caps !== JSON.stringify(caps)) throw Error('SWO settings changed. Preview again.');
    this.started = true;
    await this.recheck();
  }

  private async recheck() {
    const saved = this.approved!;
    if (saved.identity !== await this.identity() || saved.clock !== await this.read(RCC_CFGR) ||
        saved.demcr !== await this.read(DEMCR) || saved.dbg !== await this.read(DBG_CR))
      throw Error('SWO target or clock changed. Preview again.');
  }

  async verifyCapture() {
    await this.checkReset();
    if (await this.read(RCC_CFGR) !== this.approved!.clock)
      throw Error('SWO clock configuration changed. Preview again.');
  }

  private async write(edit: SwoEdit, value: number) {
    this.check();
    await this.io.write(edit.address, value);
    const actual = await this.read(edit.address);
    if (actual === 0xffff_ffff || ((actual ^ value) & edit.mask) !== 0) throw Error(edit.name + ' readback failed');
  }

  private async apply(edit: SwoEdit, stop: () => boolean) {
    if (await this.read(edit.address) !== edit.before) throw Error(edit.name + ' changed before SWO configuration');
    if (stop()) throw Error('SWO cancelled');
    // A lost write acknowledgement does not prove that the word was untouched.
    this.attempted.push(edit);
    await this.write(edit, edit.after);
  }

  async enable(actual: number, max: number, stop: () => boolean) {
    const saved = this.approved!;
    const { plan, traceClockHz, gated } = saved.preview;
    const request = {
      requested_baud: plan.baud.requested_baud, max_baud: max, trace_clock_hz: traceClockHz,
      max_divisor: 8192, actual_baud: actual,
    };
    const rate = await planSwoTargetBaud(request);
    if (rate.divisor !== plan.baud.divisor) throw Error('SWO receiver changed the approved divisor');
    await this.recheck();
    if (gated) await this.apply(plan.edits[0]!, stop);
    const snapshot = await this.snapshot(await this.read(DEMCR), await this.read(DBG_CR));
    if (saved.snapshot && JSON.stringify(saved.snapshot) !== JSON.stringify(snapshot))
      throw Error('SWO registers changed. Preview again.');
    const confirmed = await planSwoTarget(request, snapshot);
    for (const edit of confirmed.edits) await this.apply(edit, stop);
  }

  async restore() {
    if (!this.attempted.length) return;
    if (await this.identity() !== this.approved!.identity) throw Error('SWO target identity changed');
    if (this.attempted.some(edit => edit.address !== DEMCR)) {
      const demcr = await this.read(DEMCR);
      if (demcr === 0xffff_ffff || !(demcr & TRCENA)) throw Error('SWO trace access lost');
      // A new ITM producer now depends on the same output and formatter.
      const ter = await this.read(ITM_TER), tcr = await this.read(ITM_TCR);
      if ((ter & ~1) || (tcr & 0xc1e)) throw Error('ITM configuration changed outside SWO capture');
    }
    const errors: string[] = [];
    // Block new software stimuli before waiting for the ITM to drain.
    const reverse = this.attempted.slice().reverse();
    const port = reverse.findIndex(e => e.address === ITM_TER);
    if (port > 0) reverse.unshift(...reverse.splice(port, 1));
    for (const edit of reverse) {
      this.check();
      try {
        let current = await this.read(edit.address);
        if (edit.address === ITM_TCR) {
          for (let retries = 0; (current & BUSY) && retries < 8; retries++) current = await this.read(ITM_TCR);
          if (current & BUSY) throw Error('ITM still busy');
        }
        let retain = false;
        if (edit.address === DEMCR && (current & TRCENA)) {
          const dwt = await this.read(0xe000_1000);
          if (dwt === 0xffff_ffff) throw Error('DWT status unavailable');
          retain = this.io.traceInUse() || errors.length > 0 || !!(dwt & 0x007f_1001);
          this.sharedGate = retain;
        }
        const value = await restoreSwoField(edit, current, retain);
        if (value !== current) {
          // IPC may have yielded to another owner. Never replay an old full word.
          if (await this.read(edit.address) !== current) throw Error('register changed during restore');
          await this.write(edit, value);
        }
      } catch (error) {
        errors.push(edit.name + ' ' + String(error));
      }
    }
    if (errors.length) throw Error(errors.join(', '));
  }

  get touched() { return this.attempted.length !== 0; }
  get traceRetained() { return this.sharedGate; }
}
