// SPDX-License-Identifier: BSD-3-Clause
//! Read-address discovery for host-side Cortex-M Thumb memory-step plans.
//!
//! Returns `null` when the instruction is not handled by the extended Thumb
//! planner (callers may still use the register-only planner or hardware step).
//! An empty array means the extended planner needs no memory reads (e.g. PUSH,
//! SP adjustments and STR [SP]); address reads must be 4-byte aligned and below
//! the code/peripheral boundary, matching the backend planner contract.
export function thumbMemoryReadAddresses(
  pc: number,
  instruction: number,
  sp: number,
): number[] | null {
  const h = instruction & 0xffff;
  const addrs: number[] = [];
  if (h >= 0x4800 && h <= 0x4fff) {
    // LDR Rt, [PC, #imm8<<2]
    addrs.push((((pc + 4) & ~3) + ((h & 0xff) << 2)) >>> 0);
  } else if (h >= 0x9800 && h <= 0x9fff) {
    // LDR Rt, [SP, #imm8<<2]
    addrs.push((sp + ((h & 0xff) << 2)) >>> 0);
  } else if (h >= 0xbc00 && h <= 0xbdff) {
    // POP {reglist, pc}
    const mask = (h & 0xff) | (h & 0x100 ? 1 << 15 : 0);
    let count = 0;
    for (let bits = mask; bits; bits >>>= 1) count += bits & 1;
    if (!count) return null;
    for (let i = 0; i < count; i++) addrs.push((sp + i * 4) >>> 0);
  } else if (
    (h >= 0xb000 && h <= 0xb0ff) || // ADD/SUB SP, #imm7<<2
    (h >= 0xa800 && h <= 0xafff) || // ADD Rd, SP, #imm8<<2
    (h >= 0x9000 && h <= 0x97ff) || // STR Rt, [SP, #imm8<<2]
    (h >= 0xb400 && h <= 0xb5ff)    // PUSH {reglist, lr}
  ) {
    // No memory reads; still route through the extended planner for writes.
  } else {
    return null;
  }
  if (addrs.some((addr) => (addr & 3) !== 0 || addr >= 0x4000_0000)) return null;
  return addrs;
}
