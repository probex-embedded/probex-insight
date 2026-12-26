// SPDX-License-Identifier: BSD-3-Clause
import type { ProbeXDiscoveredSession } from './probeTypes';
import { PROBEX_ETHERNET_PROFILE_ID, PROBEX_OB_PROFILE_ID, ProbeXDebugTransportKind as Link } from './protocol/frame';

// Both probe protocols encode the requested period in whole microseconds.
export const scopePeriodsUs = [10_000, 2_000, 1_000, 500, 250, 200, 100, 50, 40, 25, 20, 10, 8, 5] as const;

export function formatScopeRate(hz: number): string {
  return hz >= 1_000 ? `${hz / 1_000} KHz` : `${hz} Hz`;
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
};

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
  regions: readonly { bytes: number }[],
): ScopeRates {
  const link = session?.activeTransport;
  if (!link || !regions.length || !link.clockHz) return { periods: scopePeriodsUs };
  const { clockHz: hz, kind } = link;
  const words = regions.reduce((n, r) => n + r.bytes / 4, 0);
  const wireUs = (clocks: number) => Math.ceil(clocks * 1e6 / hz);
  const atLeast = (us: number) => ({ periods: scopePeriodsUs.filter(p => p >= us) });
  if (kind === Link.ArmSwd || kind === Link.ArmJtag) {
    // Minimum wire time for a data transfer, even with pipelined reads.
    return atLeast(wireUs(words * (kind === Link.ArmSwd ? 46 : 40)));
  }
  const cjtag = kind === Link.RiscvCjtag;
  if (kind !== Link.RiscvJtag && !cjtag) return { periods: scopePeriodsUs };
  const profile = session.firmware?.profileId;
  const dmi = link.rv?.dmi;
  const idle = additionalIdle(hz, cjtag, dmi?.idle ?? 0, dmi?.extraIdle ?? 0);
  const scan = (39 + (dmi?.addressBits || 7) + idle) * (cjtag ? 3 : 1);

  if (profile === PROBEX_OB_PROFILE_ID) {
    // ProbeX OB: ob_paced_stream_start and riscv_debug_paced_set_start.
    if (words === 1) return atLeast(wireUs(scan) + (cjtag ? 6 : 2));
    if (regions.length === 1) {
      const scans = words + 2; // contiguous auto-increment, rewind and check
      return atLeast(wireUs(scans * scan) + 2 + Math.floor(scans / 8));
    }
    const scans = regions.reduce((n, { bytes }) => {
      const count = bytes / 4;
      return n + (count >= 5 ? count + 3 : 2 * count);
    }, 2);
    return atLeast(wireUs(scans * (51 + idle) * (cjtag ? 3 : 1)) + Math.ceil(scans / 2) + 4);
  }

  if (profile === PROBEX_ETHERNET_PROFILE_ID && !cjtag) {
    // riscv_debug_sample_regions_sba: two DMI scans per word. Across a
    // frame boundary also allow 6 scans each for configuring and restoring
    // SBCS (ready, write, read back) and 2 to drain and check the pipeline.
    const wire = wireUs((2 * words + 14) * scan);
    const dual = !!link.rv?.fixedWordWithRegionFallback;
    const hasFixed = words === 1 && (dual || !ethernetRegionOnly(session.firmware.version));
    const periods: number[] = [];
    const fixedPeriods: number[] = [];
    const minimum = 46 + Math.max(idle, hz === 50_000_000 ? 20 : hz === 20_000_000 ? 10 : 0);
    for (const us of scopePeriodsUs) {
      const ticks = us * hz / 1e6;
      // Match plb6e_capture_period_too_long. Only long intervals can use
      // the region sampler. Never substitute it for invalid fast periods.
      if (hasFixed && us <= 3000 && ticks <= 8192) {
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
    return { periods, fixedPeriods, recommendedUs };
  }
  // Other engines may pipeline data. Only enforce the physical wire floor.
  return atLeast(wireUs(words * scan));
}
