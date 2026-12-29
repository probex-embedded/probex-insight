// SPDX-License-Identifier: BSD-3-Clause
import { picoGridPeriods, picoPeriodFits } from './protocol/picoCapture';
import type { ProbeXDiscoveredSession } from './probeTypes';
import {
  PROBEX_ETHERNET_PROFILE_ID, PROBEX_HSLINK_PRO_PROFILE_ID, PROBEX_LITE_PROFILE_ID,
  PROBEX_MAX_PAYLOAD_BYTES, PROBEX_OB_PROFILE_ID, ProbeXDebugTransportKind as Link,
} from './protocol/frame';

// Standard clocks encode whole microseconds. Only Pico supports the additional kHz grid.
export const scopePeriodsUs = [10_000, 2_000, 1_000, 500, 250, 200, 100, 50, 40, 25, 20, 10, 8, 5] as const;

// Same short-period boundary as PROBEX_PACED_SHORT_PERIOD_US in the probe.
export const ARM_SHORT_PERIOD_US = 32;

// Match ARM_DAP_SAMPLE_WINDOW_BYTES and prepare_capture in arm_paced.c.
// Adjacent watches can merge across a TAR auto-increment boundary. Each
// physical window needs its own TAR and RDBUFF, then one final CTRL/STAT
// covers the group. A single fixed address uses one posted DRW instead.
export function armSwdForegroundClocks(words: number, regions: readonly {addr?: number; bytes: number}[]) {
  const transferClocks = 46;
  if (words === 1) return transferClocks;
  const windowBytes = 1024;
  let windows = 0;
  for (const region of regions) {
    const offset = (region.addr ?? 0) % windowBytes;
    windows += Math.ceil((offset + region.bytes) / windowBytes);
  }
  return transferClocks * (words + 2 * windows + 1);
}

// One timer tick per word. Only a single aligned MEM-AP window can
// use the compact kernel, with BD0..3 for a multi-word group.
const armTimerTicks = new Map([[20e6, 6], [30e6, 5]]);
const armGroupPeriods = [...armTimerTicks.values()].flatMap(tick => [1, 2, 3, 4].map(words => tick * words));
const defaultGrid = [...scopePeriodsUs, ...picoGridPeriods];
export const allScopePeriods = [...new Set([...defaultGrid, ...armGroupPeriods])].sort((a, b) => b - a);

function compactSwdPeriod(hz: number, regions: readonly {addr?: number; bytes: number}[]) {
  const tick = armTimerTicks.get(hz);
  const region = regions[0];
  if (!tick || regions.length !== 1 || !region || ![4, 8, 12, 16].includes(region.bytes)) return;
  if (region.bytes > 4 && (region.addr == null || (region.addr & 15) + region.bytes > 16)) return;
  return tick * (region.bytes / 4);
}

export function formatScopeRate(hz: number): string {
  return hz >= 1_000 ? `${+(hz / 1_000).toFixed(3)} kHz` : `${hz} Hz`;
}

// riscv_dtm.c adds the clock guard and the adaptive BUSY delay to
// DTMCS.idle. The transition into Run-Test/Idle supplies the first clock.
function additionalIdle(hz: number, cjtag: boolean, idle: number, extra: number) {
  const base = Math.max(0, idle - 1);
  if (cjtag) return hz === 50_000_000 ? Math.max(12, base) + extra : base;
  const mhz = hz / 1e6;
  const guard = [8, 9, 10, 12, 15, 18, 20].includes(mhz) ? 2
    : [25, 30].includes(mhz) ? 6 : [33, 36, 37.5].includes(mhz) ? 8
    : [40, 42, 45].includes(mhz) ? 10 : mhz === 50 ? 14 : 0;
  return base + guard + extra;
}

export type ScopeRates = {
  periods: readonly number[];
  fixedPeriods?: readonly number[];
  recommendedUs?: number;
  frameCapacity?: number;
};

// OB 0.5.1 HIL: 320 us frames overflowed immediately and 512 us
// occasionally under load. Allow six high-speed USB microframes per batch.
const OB_SERVICE_US = 750;

export function scopeFrameSamples(rates: ScopeRates, periodUs: number) {
  const capacity = rates.frameCapacity;
  if (!capacity) return 16;
  // Preserve generic Ethernet batching. Its region loop has a different
  // service budget and can shorten a frame to service the transport.
  if (rates.fixedPeriods && !rates.fixedPeriods.includes(periodUs)) return Math.min(16, capacity);
  // Bound low-rate display latency. Zero asks the probe for its full slot.
  let target = Math.max(1, Math.floor(10_000 / periodUs));
  if (!rates.fixedPeriods && rates.recommendedUs && periodUs < rates.recommendedUs) {
    // At the OB scan limit, long copies can miss the next timer deadline.
    // At 125 kHz this gives 96 records. Full slots missed a timer tick.
    target = 8 * Math.ceil(OB_SERVICE_US / (8 * periodUs));
  }
  return target >= capacity ? 0 : target;
}

// Used only when the probe does not advertise both engines. Ethernet
// 0.5.0 / 193ec45 requires fixed scans. The non-PLB 0.5.1 build uses
// the region loop for every period.
function ethernetRegionOnly(version?: string): boolean {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  return major > 0 || minor > 5 || (minor === 5 && patch >= 1);
}

// Input is the merged, word-aligned SBA layout, including shared Live Watch
// reads. Channel count alone overcharges aliases and misses wide scalars.
export function scopeRatesFor(
  session: ProbeXDiscoveredSession | null,
  regions: readonly { addr?: number; bytes: number }[],
): ScopeRates {
  const link = session?.activeTransport;
  if (!link || !regions.length || !link.clockHz) return { periods: scopePeriodsUs };
  const { clockHz: hz, kind } = link;
  const words = regions.reduce((n, r) => n + r.bytes / 4, 0);
  const wireUs = (clocks: number) => Math.ceil(clocks * 1e6 / hz);
  const atLeast = (us: number) => ({ periods: scopePeriodsUs.filter(p => p >= us) });
  if (kind === Link.ArmSwd || kind === Link.ArmJtag) {
    // Minimum wire time for a data transfer, even with pipelined reads.
    const rates = atLeast(wireUs(words * (kind === Link.ArmSwd ? 46 : 40)));
    const board = session.firmware?.board;
    if (board === 'pico1' || board === 'pico2') {
      const limit = Math.min(PROBEX_MAX_PAYLOAD_BYTES, session.hello?.probePayloadMax ?? Infinity,
        session.limits?.respMax ?? Infinity);
      return { periods: defaultGrid.filter(us =>
        us >= words * (kind === Link.ArmSwd ? 46 : 40) * 1e6 / hz &&
        picoPeriodFits(board, hz, regions, us, limit)) };
    }
    const profile = session.firmware?.profileId;
    const apv1 = ((link.idcodeOrDpidr >>> 12) & 15) < 3;
    if (kind === Link.ArmSwd && apv1 &&
        (profile === PROBEX_HSLINK_PRO_PROFILE_ID || profile === PROBEX_LITE_PROFILE_ID)) {
      const compact = compactSwdPeriod(hz, regions);
      const foregroundClocks = armSwdForegroundClocks(words, regions);
      const cyclesPerUs = 360;
      // Match probex_hpm_swd_post_cycles for the standard DRW packet,
      // including eight stop idles. The compact tick has a separate budget.
      const packetCycles = Math.ceil(54 * cyclesPerUs * 1e6 / hz) + 700;
      const periods = rates.periods.filter(us => words === 1
        ? us > ARM_SHORT_PERIOD_US || packetCycles * 100 <= cyclesPerUs * us * 65
        : us >= (compact ?? 0) && us * hz > foregroundClocks * 1e6);
      return { periods: compact ? [...new Set<number>([...periods, compact])].sort((a, b) => b - a) : periods };
    }
    return rates;
  }
  const cjtag = kind === Link.RiscvCjtag;
  if (kind !== Link.RiscvJtag && !cjtag) return { periods: scopePeriodsUs };
  const profile = session.firmware?.profileId;
  const dmi = link.rv?.dmi;
  const idle = additionalIdle(hz, cjtag, dmi?.idle ?? 0, dmi?.extraIdle ?? 0);
  const scan = (39 + (dmi?.addressBits || 7) + idle) * (cjtag ? 3 : 1);
  // PERIODIC_REGION_DUMP has a 20-byte response header and a 64-bit
  // timestamp per merged sample. OB has a separate 5760-byte paced slot.
  const payload = Math.min(PROBEX_MAX_PAYLOAD_BYTES, session.hello?.probePayloadMax ?? Infinity,
    session.limits?.respMax ?? Infinity);
  const slot = profile === PROBEX_OB_PROFILE_ID ? 5760 : Infinity;
  const frameCapacity = Math.floor(Math.min(slot, payload - 20) / (8 + 4 * words));
  if (frameCapacity < 1) return { periods: [] };

  if (profile === PROBEX_OB_PROFILE_ID) {
    const obRates = (scanUs: number, tight = false): ScopeRates => {
      const periods = scopePeriodsUs.filter(p => p >= scanUs && p * frameCapacity >= OB_SERVICE_US);
      const recommendedUs = tight && periods.at(-1) === scanUs ? periods.at(-2) : undefined;
      return { periods, recommendedUs, frameCapacity };
    };
    // ProbeX OB: ob_paced_stream_start and riscv_debug_paced_set_start.
    if (words === 1) {
      // probex_paced_timer_tick uses a 6 us tick at 20 MHz. A 5 us
      // foreground stream times out even with full slots on OB 0.5.1.
      const timerUs = hz === 20_000_000 && session.firmware.version === '0.5.1' ? 6 : 5;
      const scanUs = wireUs(scan);
      // Only scans up to 4 us have a foreground guard. Longer scans
      // at the timing limit benefit from shorter transfers.
      return obRates(Math.max(timerUs, scanUs + (cjtag ? 6 : 2)), !cjtag && scanUs > 4);
    }
    if (regions.length === 1) {
      const scans = words + 2; // contiguous auto-increment, rewind and check
      return obRates(wireUs(scans * scan) + 2 + Math.floor(scans / 8));
    }
    const scans = regions.reduce((n, { bytes }) => {
      const count = bytes / 4;
      return n + (count >= 5 ? count + 3 : 2 * count);
    }, 2);
    return obRates(wireUs(scans * (51 + idle) * (cjtag ? 3 : 1)) + Math.ceil(scans / 2) + 4);
  }

  if (profile === PROBEX_ETHERNET_PROFILE_ID && !session.firmware.board && !cjtag) {
    const minimum = 46 + Math.max(idle, hz === 50_000_000 ? 20 : hz === 20_000_000 ? 10 : 0);
    if (link.rv?.pacedRegions) {
      // Continuous DR41. Every set must fit exactly, including its final
      // SBCS read. A single-word scanner needs only one DMI transfer.
      if (dmi?.addressBits !== 7 || hz > 50e6 || hz % 1000 || words > 16 ||
          regions.some(r => r.bytes <= 0 || r.bytes % 4)) return { periods: [], fixedPeriods: [] };
      const scans = regions.length === 1 ? words + 1 : words * 2;
      const scanTicks = Math.max(56, Math.ceil(minimum / 2) * 2);
      const setTicks = scans * scanTicks + 46 + idle;
      const periods = scopePeriodsUs.filter(us => {
        const ticks = us * hz / 1e6;
        if (!Number.isInteger(ticks)) return false;
        if (words === 1 && us <= 3000 && ticks <= 8192) return idle <= 54 && ticks >= minimum;
        return scanTicks <= 66 && ticks >= setTicks;
      });
      return { periods, fixedPeriods: periods, frameCapacity: words === 1 ? frameCapacity : Math.min(frameCapacity, 64) };
    }
    // riscv_debug_sample_regions_sba: two DMI scans per word. Across a
    // frame boundary also allow 6 scans each for configuring and restoring
    // SBCS (ready, write, read back) and 2 to drain and check the pipeline.
    const wire = wireUs((2 * words + 14) * scan);
    const dual = !!link.rv?.fixedWordWithRegionFallback;
    const hasFixed = words === 1 && (dual || !ethernetRegionOnly(session.firmware.version));
    const regionDma = link.rv?.fixedRegions20MHz && hz === 20e6 && words >= 2 && words <= 8;
    const timerDma = link.rv?.timerRegions20MHz && hz === 20e6 && words >= 1 && words <= 8;
    // One rewind per contiguous group, or one address per scattered word.
    // Each SBA scan needs 56 clocks. The final SBCS check needs DMI idle.
    const regionTicks = (regions.length === 1 ? words + 1 : 2 * words) * 56 + 46 + idle;
    const periods: number[] = [];
    const fixedPeriods: number[] = [];
    for (const us of scopePeriodsUs) {
      const ticks = us * hz / 1e6;
      // Match plb6e_capture_period_too_long. Only long intervals can use
      // the region sampler. Never substitute it for invalid fast periods.
      if ((regionDma && us <= 250) || (timerDma && us >= 500)) {
        if (us < 20 || dmi?.addressBits !== 7 || idle > 10 || ticks < regionTicks) continue;
        fixedPeriods.push(us);
      } else if (hasFixed && us <= 3000 && ticks <= 8192) {
        if (hz > 50_000_000 || hz % 1000 || idle > 54 || (dmi?.addressBits && dmi.addressBits !== 7) ||
            !Number.isInteger(ticks) || ticks < minimum) continue;
        fixedPeriods.push(us);
      } else if ((hasFixed && !dual) || us < wire) continue;
      periods.push(us);
    }
    // Ethernet 0.5.0 on HPM5100EVK: two-word frames under load took up
    // to 263 us at 10 MHz and 373 us at 5 MHz, including 98/188 us on
    // the wire. Round the remaining 165/185 us up for advice only.
    const frameMarginUs = 200;
    const recommendedUs = periods.filter(us => !fixedPeriods.includes(us) && us >= wire + frameMarginUs).at(-1);
    return { periods, fixedPeriods, recommendedUs, frameCapacity: regionDma ? Math.min(frameCapacity, 64) : frameCapacity };
  }
  // Other engines may pipeline data. Only enforce the physical wire floor.
  return atLeast(wireUs(words * scan));
}
