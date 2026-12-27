// SPDX-License-Identifier: BSD-3-Clause
import type { RiscvInterfaceInfo } from './protocol/riscv';

// ProbeX RV32 tunnel capability words. Keep wire bit positions out of policy.
export function rvCapabilities({ caps0, caps1, caps2 = 0, dmi }: Pick<RiscvInterfaceInfo, 'caps0' | 'caps1' | 'caps2' | 'dmi'>, actions = 0) {
  // RTT descriptors are read via MEMORY_SBA_ONLY before the ring operation.
  const sba = !!(caps0 & (1 << 30));
  return {
    ...(dmi && { dmi }),
    step: !!(caps0 & (1 << 6)),
    periodic: !!(caps1 & (1 << 3)),
    fixedWordWithRegionFallback: !!(caps2 & 1),
    fixedRegions20MHz: !!(caps2 & 2),
    timerRegions20MHz: !!(caps2 & 4),
    pacedRegions: !!(caps2 & 8),
    // Live reads require MEMORY_SBA_ONLY, not just SBA_MEMORY (bit 8).
    sba,
    rttRead: sba && !!(caps1 & (1 << 15)),
    rttWrite: sba && !!(caps1 & (1 << 21)),
    progbuf: !!(caps0 & (1 << 11)),
    progbufMethod: !!(caps0 & (1 << 11)) && !!(caps0 & (1 << 19)),
    registers: !!(caps0 & (1 << 17)),
    wait: !!(caps0 & (1 << 18)),
    resetTransaction: !!(caps1 & (1 << 1)),
    fenceI: !!(caps1 & (1 << 12)),
    exact: !!(caps1 & (1 << 11)),
    triggers: !!(caps1 & (1 << 23)) && (actions & 14) === 14,
    past: !!(caps1 & (1 << 25)) && !!(actions & (1 << 6)),
    readv: !!(caps1 & (1 << 28)),
    walk: !!(caps1 & (1 << 30)),
    stopSnapshot: !!(caps1 & (1 << 29)),
    waitSnapshot: !!(caps1 & (1 << 31)),
  };
}
