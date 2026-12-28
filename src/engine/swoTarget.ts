// SPDX-License-Identifier: BSD-3-Clause
import type { DfpSelection } from './nativeSwo';
import capabilities from '../../src-tauri/vendor/probex-backend/crates/probex-cortex/debug-capabilities.json';
import { swoBaudSupported, swoErrorText, type SwoCapabilities } from './protocol/swo';
import {
  planSwoTargetBaud, planSwoTarget, restoreSwoField, swoTraceGate,
  type SwoEdit, type SwoSnapshot, type SwoTargetPlan,
} from './swoPlan';
import { decodeArmCpuid } from './targetDetection';
import { targetProfile } from './targetProfile';

type Label = keyof typeof import('../i18n/workspace').workspaceEnglish;

const mcx = {
  ap: 0,
  title: 'MCXN947 · AP0 · NRZ · ITM0 · P0_2/SWO · ALT1',
  clockLabel: 'MAIN_CLK (TRACECLKDIV 前)',
  maxClock: 150_000_000,
  setupNote: '确认后启用 PORT0 时钟，检查 P0_2 ALT1，配置 DEMCR、TPIU NRZ、Funnel 输入 0 和 ITM0。跟踪资源已占用时退出。',
  consent: '我确认目标为 MCXN947，已填写实际主时钟，P0_2 已设为 ALT1，允许独占跟踪资源并临时写入跟踪寄存器。',
} as const;

export interface NativeSwoProfile {
  ap: number;
  title: string;
  clockLabel: string;
  maxClock: number;
  setupNote: Label;
  consent: Label;
  source(main: number): import('./nativeSwo').TraceSource;
  preview(baud: number, main: number, caps: SwoCapabilities,
    read: (address: number) => Promise<number>,
    route: (selection: DfpSelection) => Promise<RoutePreview>): Promise<SwoTargetPreview>;
}
type RoutePreview = { clockInput?: [string, number] | null; fields: RouteField[]; checks: [number, number, number, number][]; apv2: boolean };
type RouteField = { ap: number; width: number; address: number; mask: number; value: number };
export function nativeSwoProfile(chip: string): NativeSwoProfile | undefined {
  const e = targetProfile(chip).cortexEngine;
  if (!e?.builtin || !e.hasSwoSequence || e.securityState === 'non-secure' ||
      (e.vendor === 'STMicroelectronics' && e.deviceName === 'STM32F103ZE')) return;
  const part = new Map([['Cortex-M3', 0xc23], ['Cortex-M4', 0xc24], ['Cortex-M7', 0xc27], ['Cortex-M33', 0xd21]]).get(e.core);
  if (!part) return;
  const mainClock = e.vendor === 'NXP' && e.deviceName.startsWith('MCXN947');
  const selection = (clock: number) => ({
    vendor: e.vendor, device: e.deviceName, processor: e.processor ?? null, ap: e.ap, clock,
  });
  const setupNote = '将执行内置 DFP 的 SWO 路由并配置 DEMCR、TPIU 和 ITM0。掩码仅显示路由字段，内核标识不能验证具体型号。';
  return {
    ap: e.ap, title: e.deviceName + ' · AP' + e.ap + ' · DFP · NRZ · ITM0',
    clockLabel: e.swoClockInput ?? 'TPIU TRACECLKIN', maxClock: 0xffffffff,
    setupNote, consent: e.swoClockInput ? '我已核对芯片、AP 和分频前的输入时钟，允许临时配置时钟和路由，并独占相关资源。' : '我确认芯片型号、调试端口和 TPIU 输入时钟正确，允许临时更改引脚复用并独占跟踪资源。',
    ...(mainClock ? mcx : {}),
    source: clock => ({ dfp: selection(clock) }),
    async preview(baud, clock, caps, read, route) {
      const divisor = clock / baud;
      if (!swoBaudSupported(caps, baud) || !Number.isInteger(divisor) || divisor < 1 || divisor > (mainClock || e.swoClockInput ? 256 * 8192 : 8192))
        throw Error('Need an exact TPIU divisor');
      const { fields, checks, apv2, clockInput } = await route(selection(clock));
      if (clockInput?.[0] !== e.swoClockInput) throw Error('Trace clock input changed. Refresh the device profile.');
      if (clockInput && (!Number.isInteger(clockInput[1]) || clockInput[1] < 1 ||
          divisor % clockInput[1] || divisor / clockInput[1] > 8192)) throw Error('Invalid trace prescaler');
      if (!fields.length && !apv2) throw Error('No SWO route');
      if (((await read(0xe000ed00) & 0xff0ffff0) >>> 0) !== 0x410f0000 + part * 16)
        throw Error('Unexpected Cortex-M core on selected AP');
      for (const [address, mask, low, high] of checks) {
        const word = (await read(address)) >>> 0;
        const value = (word & mask) >>> 0;
        if (word === 0xffffffff || value < low || value > high)
          throw Error('Trace precondition failed at 0x' + address.toString(16));
      }
      return { traceClockHz: clock, gated: true,
        clockInput: clockInput ?? undefined,
        setupNote: clockInput ? (clockInput[0] === 'MCK' ? '将临时解除 PMC 写保护，选择 MCK 并启用 PCK3，完成时钟配置后立即恢复原保护状态。' : clockInput[0] === 'PERI_PCLK GR7' ? '将临时使用 GR7 的 16.5 位分频器 0。预览显示逻辑地址，启动和恢复时会检查 PPC 权限并选择实际地址。请确认独占分频器并核对 SWO 接线。' : '将临时使用 GR0 的 24.5 位分频器 0。请确认此分频器没有其他使用者，并核对 SWO 接线和引脚复用。') : !fields.length ? '此 APv2 目标仅配置标准 CoreSight。请确认引脚、时钟和跟踪路由均已配置，且硬件支持异步 NRZ。' : mainClock ? mcx.setupNote : setupNote, route: fields,
        plan: { baud: { requested_baud: baud, divisor, target_baud: baud, actual_baud: null }, edits: [] } };
    },
  };
}

export function canConfigureSwoTarget(chip: string) {
  if (nativeSwoProfile(chip)) return true;
  const profile = targetProfile(chip);
  if (profile.cortexM) return chip.toLowerCase() === 'stm32f103zet6';
  const engine = profile.cortexEngine;
  return !!engine?.builtin && engine.vendor === 'STMicroelectronics' &&
    engine.deviceName === 'STM32F103ZE' && engine.core === 'Cortex-M3' && engine.ap === 0;
}

export interface SwoTargetPreview {
  route?: RouteField[];
  clockInput?: [string, number];
  setupNote?: Label;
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
export const legacySwoSetup = {
  title: 'STM32F103ZE · AP0 · NRZ · ITM0 · PB3/SWO',
  clockLabel: 'Trace Clock (HCLK)',
  maxClock: MAX_SWO_TRACE_CLOCK_HZ,
  consent: '我确认目标为 STM32F103ZE，所填数值为实际 HCLK，PB3 空闲且跟踪资源由我独占，允许本次写入目标寄存器。',
} as const;
const DEMCR = 0xe000_edfc, TRCENA = 1 << 24;
const DBG_CR = 0xe004_2004, RCC_CFGR = 0x4002_1004;
const ITM_TER = 0xe000_0e00, ITM_TCR = 0xe000_0e80, BUSY = 1 << 23;
const ITM_OTHER_SOURCES = (3 << 10) | 0x1e;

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
  private invalid?: Error;
  private sharedGate = false;
  private gateConfirmed = false;

  constructor(private readonly io: TargetIo) {}

  private check() {
    if (!this.io.current()) this.invalid ??= Error('SWO session, target or AP changed');
    if (this.invalid) throw this.invalid;
  }

  private async read(address: number) {
    this.check();
    const word = await this.io.read(address);
    this.check();
    if (!Number.isInteger(word) || word < 0 || word > 0xffff_ffff) throw Error('Invalid target read');
    return word;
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
    if (await this.read(0xe000_edf0) & (1 << 25)) throw Error('Target reset detected. Preview SWO again.');
    return [cpuid, id, size, ...uid].join('/');
  }

  // DHCSR.S_RESET_ST clears on read, even if the response never reaches us.
  // A later successful read cannot revalidate the original snapshot.
  private async verifyIdentity() {
    this.check();
    try {
      if (await this.identity() !== this.approved!.identity) throw Error('SWO target identity changed');
    } catch (error) {
      this.invalid ??= error instanceof Error ? error : Error('SWO identity or reset status unavailable', { cause: error });
      throw this.invalid;
    }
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
    await this.verifyIdentity();
    if (saved.clock !== await this.read(RCC_CFGR) ||
        saved.demcr !== await this.read(DEMCR) || saved.dbg !== await this.read(DBG_CR))
      throw Error('SWO target or clock changed. Preview again.');
  }

  async verifyCapture() {
    await this.verifyIdentity();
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
    await this.verifyCapture();
    if (edit.address !== DEMCR) await this.checkGate();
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

  private async checkGate() {
    this.gateConfirmed = false;
    const demcr = await this.read(DEMCR);
    if (demcr === 0xffff_ffff || !(demcr & TRCENA)) {
      this.invalid = Error('SWO trace access lost');
      throw this.invalid;
    }
    this.gateConfirmed = true;
  }

  private async traceInUse() {
    const dwt = await this.read(0xe000_1000);
    if (dwt === 0xffff_ffff) throw Error('DWT status unavailable');
    return this.io.traceInUse() || !!(dwt & 0x007f_1001);
  }

  private async checkItmIdle() {
    if (await this.read(ITM_TER) || (await this.read(ITM_TCR) & (BUSY | ITM_OTHER_SOURCES | 1))) {
      this.invalid = Error('ITM resumed during SWO restore');
      throw this.invalid;
    }
  }

  private async restoreField(edit: SwoEdit, current: number, retain = false) {
    const value = await restoreSwoField(edit, current, retain);
    if (value === current) return;
    // Planning can yield to IPC. Recheck both the owner and the complete word.
    await this.verifyIdentity();
    await this.checkGate();
    if (edit.address !== ITM_TER && edit.address !== ITM_TCR) await this.checkItmIdle();
    if (edit.address === DEMCR && await this.traceInUse()) {
      this.sharedGate = true;
      return;
    }
    if (await this.read(edit.address) !== current) throw Error(edit.name + ' changed during restore');
    if (edit.address === DEMCR) this.gateConfirmed = false;
    await this.write(edit, value);
  }

  private async stopItm() {
    const port = this.attempted.find(e => e.address === ITM_TER);
    const control = this.attempted.find(e => e.address === ITM_TCR);
    const ter = await this.read(ITM_TER);
    const tcr = await this.read(ITM_TCR);
    if ((ter & ~1) || (!port && ter) || (tcr & ITM_OTHER_SOURCES) || (!control && (tcr & 1)))
      throw Error('ITM configuration changed outside SWO capture');

    // Do not reroute the formatter or pins until the source is quiescent.
    if (port) await this.restoreField(port, ter);
    for (let retries = 0; retries <= 8; retries++) {
      const current = await this.read(ITM_TCR);
      if (current & BUSY) continue;
      if ((current & ITM_OTHER_SOURCES) || (!control && (current & 1)) || await this.read(ITM_TER))
        throw Error('ITM configuration changed during drain');
      if (control) await this.restoreField(control, current);
      return;
    }
    throw Error('ITM still busy');
  }

  async restore() {
    if (!this.attempted.length) return;
    await this.verifyIdentity();
    const gate = this.attempted.find(e => e.address === DEMCR);
    // A lost gate write might never have opened access to the trace registers.
    if (gate && this.attempted.length === 1 && !((await this.read(DEMCR)) & TRCENA)) return;
    await this.checkGate();
    await this.stopItm();

    const errors: unknown[] = [];
    const messages: string[] = [];
    for (const edit of this.attempted.slice().reverse()) {
      if ([ITM_TER, ITM_TCR, DEMCR].includes(edit.address)) continue;
      try {
        await this.checkGate();
        await this.restoreField(edit, await this.read(edit.address));
      } catch (error) {
        errors.push(error);
        messages.push(edit.name + ' ' + swoErrorText(error));
        if (this.invalid) break;
      }
    }
    if (errors.length) throw new AggregateError(errors, messages.join(', '));
    if (!gate) return;
    this.sharedGate = await this.traceInUse();
    await this.restoreField(gate, await this.read(DEMCR), this.sharedGate);
  }

  get touched() { return this.attempted.length !== 0; }
  get traceRetained() { return this.sharedGate; }
  get gateStatus() {
    return this.gateConfirmed && !this.invalid ? 'TRCENA retained.' : 'TRCENA state unconfirmed.';
  }
}
