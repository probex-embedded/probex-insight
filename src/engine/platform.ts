// SPDX-License-Identifier: BSD-3-Clause
// Product boundary. Keep the protocol, file parsers and device library reusable.
import { CHIP_DATABASE, resolveChipId } from './chipDatabase';
import { ProbeXDebugTransportKind as Link, ProbeXTunnel, ProbeXControlOp } from './probexProtocol';
import type { ParsedElfImage } from '../types/debugger';

const enabledVendors = new Set(['HPMicro']);
export const supportedTargets = CHIP_DATABASE.filter(
  (c) => enabledVendors.has(c.vendor) && c.arch === 'RISCV_RV32',
);
export const vendors = [...new Set(supportedTargets.map((c) => c.vendor))];
export function chipFamilies(vendor: string) {
  return [...new Set(supportedTargets.filter((t) => t.vendor === vendor && t.category === 'chip').map((t) => t.family))]
    .sort((a, b) => a.localeCompare(b));
}
export function targetChoices(vendor: string, category: 'chip' | 'board', family?: string) {
  return supportedTargets
    .filter((t) => t.vendor === vendor && t.category === category && (!family || t.family === family))
    .sort((a, b) => a.name.localeCompare(b.name));
}
export function searchTargets(query: string, preferred: 'chip' | 'board') {
  const q = query.trim().toLowerCase();
  const chip = new Set<string>();
  const board = new Set<string>();
  for (const t of supportedTargets) {
    if (q && ![t.vendor, t.family, t.id, t.name, t.package].join(' ').toLowerCase().includes(q)) continue;
    (t.category === 'chip' ? chip : board).add(t.id);
  }
  const other = preferred === 'chip' ? 'board' : 'chip';
  const counts = { chip, board };
  const category = q && !counts[preferred].size && counts[other].size ? other : preferred;
  return { chip, board, category, matches: counts[category] };
}
export function supportedTarget(chip: string | undefined) {
  const resolved = resolveChipId(chip);
  if (!resolved) return undefined;
  return supportedTargets.find((c) => c.id === resolved);
}
export function supportsTransport(chip: string, kind: number) {
  const device = supportedTarget(chip);
  if (!device) return false;
  return kind === Link.RiscvJtag || (kind === Link.RiscvCjtag && device.cjtag === true);
}
export function supportsFrame(chip: string, tunnel: number, op: number, bytes: Uint8Array) {
  if (tunnel === ProbeXTunnel.ArmCoreSight || tunnel === ProbeXTunnel.WchDirect) return false;
  return (
    tunnel !== ProbeXTunnel.Control || op !== ProbeXControlOp.CONFIGURE || supportsTransport(chip, bytes[0]!)
  );
}
export function supportedImage({ header }: Pick<ParsedElfImage, 'header'>) {
  return (
    header.architecture === 'RISCV_RV32' &&
    header.machine === 243 &&
    header.elfClass === 32 &&
    header.endianness === 'little'
  );
}
