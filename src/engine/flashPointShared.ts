// SPDX-License-Identifier: BSD-3-Clause
//! Architecture-neutral helpers shared between Cortex-M and HPM Flash breakpoint flows.
import { cortexPointFailure, cortexPointProfile, inCortexCode } from './targetProfile';
import { findXpiBankForRange, hpmImageKind, type HpmXpiOverrides } from './hpmXpiLoader';
import type { Breakpoint } from '../types/debugger';

export class FlashCommitUnknown extends Error {}

export function managedPoint(point: Pick<Breakpoint, 'type'>) {
  return point.type === 'SW' || point.type === 'Auto';
}

export function flashJournalKey(chip: string, serial: string) {
  return 'probex.flashBP.v1.' + JSON.stringify([chip, serial]);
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
