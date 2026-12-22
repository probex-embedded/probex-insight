// SPDX-License-Identifier: BSD-3-Clause
import { wchLinks } from './wch';
import { mapChipDefaultTransport } from './chipDatabase';
import { targetProfile } from './targetProfile';
import { supportedTarget, supportsTransport } from './platform';
import { ProbeXDebugTransportKind as Link, PROBEX_TRANSPORT_KIND_META, type ProbeXDebugTransportRecord } from './probexProtocol';
import type { WorkspaceView } from './workspaceCache';

export type AttachPreference = NonNullable<WorkspaceView['attach']>;
const key = (serial: string, chip: string) => 'probex.link.v1.' + JSON.stringify([serial, chip]);

// Address-based USB keys are valid only for the current enumeration.
export function persistentSerial(serial: string) {
  return /^(WEBUSB-\d+|USB-\d+:\d+)$/.test(serial) ? '' : serial;
}

export function rememberLink(pref: AttachPreference) {
  if (!persistentSerial(pref.serial)) return;
  try { localStorage.setItem(key(pref.serial, pref.chip), JSON.stringify(pref)); } catch { /* session only */ }
}

export function preferredLink(serial: string, chip: string, fallback?: AttachPreference): AttachPreference | undefined {
  if (!serial) return;
  let stored;
  if (persistentSerial(serial)) {
    try { stored = JSON.parse(localStorage.getItem(key(serial, chip)) ?? 'null'); } catch { /* session only */ }
  }
  return [stored, fallback].find(p => p?.serial === serial && p.chip === chip &&
    Number.isInteger(p.kind) && supportsTransport(chip, p.kind) && PROBEX_TRANSPORT_KIND_META[p.kind as keyof typeof PROBEX_TRANSPORT_KIND_META] &&
    Number.isInteger(p.clockHz) && p.clockHz > 0 && p.clockHz <= 100_000_000);
}

export function supportsLink(transports: ProbeXDebugTransportRecord[], link: Pick<AttachPreference, 'kind' | 'clockHz'>) {
  return transports.some(t => t.available && t.kind === link.kind &&
    (!t.maxHz || link.clockHz <= t.maxHz) && t.supportedFrequenciesHz.includes(link.clockHz));
}

export function transportFrequenciesHz(transport: ProbeXDebugTransportRecord | null | undefined): number[] {
  if (!transport?.available) return [];
  const { maxHz, supportedFrequenciesHz } = transport;
  return supportedFrequenciesHz.filter(hz => !maxHz || hz <= maxHz);
}

/**
 * Picks the exact desired frequency if supported by the probe firmware;
 * otherwise selects the highest firmware-supported frequency <= desiredHz,
 * or the lowest supported frequency if all supported rates exceed desiredHz.
 */
export function pickSupportedClockHz(supportedHz: readonly number[], desiredHz: number): number | undefined {
  if (!supportedHz.length) return undefined;
  if (supportedHz.includes(desiredHz)) return desiredHz;
  let bestBelow: number | undefined;
  let lowest = supportedHz[0]!;
  for (const hz of supportedHz) {
    if (hz < lowest) lowest = hz;
    if (hz <= desiredHz && (bestBelow === undefined || hz > bestBelow)) {
      bestBelow = hz;
    }
  }
  return bestBelow ?? lowest;
}

// Prefer the first supported ARM rate at or above the default. Explicit
// requests retain the normal downward rounding policy.
export function defaultArmClockHz(rates: number[], desired = 10_000_000) {
  const fast = rates.filter(hz => hz >= desired);
  return fast.length ? Math.min(...fast) : pickSupportedClockHz(rates, desired);
}

// Resolve the same interface and clock for preselection and for the live HELLO response.
export function resolveProbeLink(chip: string, transports: ProbeXDebugTransportRecord[], preference?: AttachPreference) {
  const target = supportedTarget(chip);
  if (!target) return;
  if (targetProfile(chip).wch) transports = wchLinks(chip, transports);
  const available = transports.filter(t => supportsTransport(chip, t.kind) && transportFrequenciesHz(t).length);
  const preferredKind = preference?.kind ?? mapChipDefaultTransport(target);
  // Unknown JTAG wiring requires an explicit selection, even on JTAG-only probes.
  if (targetProfile(chip).wch && preference && !available.some(t => t.kind === preferredKind)) return;
  const record = available.find(t => t.kind === preferredKind) ??
    available.find(t => t.kind !== Link.ArmJtag || targetProfile(chip).cortexEngine?.jtag === true);
  if (!record) return;
  const rates = transportFrequenciesHz(record);
  const clockHz = target.arch === 'ARM_CORTEX_M' && preference?.kind !== record.kind
    ? defaultArmClockHz(rates, target.defaultClockHz)
    : pickSupportedClockHz(rates, preference?.clockHz ?? target.defaultClockHz);
  if (clockHz !== undefined) return { kind: record.kind, clockHz };
}
