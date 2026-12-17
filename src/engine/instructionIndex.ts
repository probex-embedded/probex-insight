// SPDX-License-Identifier: BSD-3-Clause
import type { DisasmInstruction } from '../types/debugger';

// Executable sections are individually ordered, but the ELF section table
// need not be. Search in image order to preserve the first overlapping match.
// Store only run boundaries, not a second map of every instruction.
const endsByImage = new WeakMap<DisasmInstruction[], number[]>();

export function instructionIndexAt(rows: DisasmInstruction[], address: number, ignoreLowBit = false) {
  let ends = endsByImage.get(rows);
  if (!ends) {
    ends = [];
    for (let i = 1; i < rows.length; i++) {
      if ((rows[i]!.address >>> 0) < (rows[i - 1]!.address >>> 0)) ends.push(i);
    }
    ends.push(rows.length);
    endsByImage.set(rows, ends);
  }
  const mask = ignoreLowBit ? ~1 : -1;
  const wanted = (address & mask) >>> 0;
  let lo = 0;
  for (const end of ends) {
    let hi = end;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (((rows[mid]!.address & mask) >>> 0) < wanted) lo = mid + 1;
      else hi = mid;
    }
    if (lo < end && ((rows[lo]!.address & mask) >>> 0) === wanted) return lo;
    lo = end;
  }
  return -1;
}

export function instructionAt(rows: DisasmInstruction[], address: number, ignoreLowBit = false) {
  const index = instructionIndexAt(rows, address, ignoreLowBit);
  return index === -1 ? undefined : rows[index];
}
