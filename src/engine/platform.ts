// SPDX-License-Identifier: BSD-3-Clause
// Product boundary. Keep the protocol, file parsers and device library reusable.
import { isWchCatalogId } from './wch';
import { CHIP_DATABASE, resolveChipId } from './chipDatabase';
import { targetProfile } from './targetProfile';
import { automaticBanks, importedCortexTarget } from './cortexPackRegistry';
import { ProbeXDebugTransportKind as Link, ProbeXTunnel, ProbeXControlOp, ProbeXRiscvOp } from './probexProtocol';
import type { ParsedElfImage } from '../types/debugger';

// A catalog entry alone is not support. HPMicro parts opt in through their
// generated memory profile; Cortex-M parts require an explicit qualified profile.
export const supportedTargets = CHIP_DATABASE.filter((c) => {
  const profile = targetProfile(c.id);
  return !!profile.wch || (profile.memory !== undefined && profile.loader === 'xpi-v1' && !!profile.xpiBanks?.length)
    || profile.cortexM?.loader === 'stm32f1-512k-v1';
});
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
  const imported = importedCortexTarget(chip);
  if (imported) {
    const device = imported.device;
    const banks = imported.debugOnly ? [] : imported.autoFlash ? automaticBanks(device, imported.securityState) : device.banks;
    const bank = imported.flashBank ?? banks.find((item) => item.default) ?? banks[0];
    return {
      id: imported.id,
      vendor: device.vendor,
      name: device.board ? [device.board.name, device.processor || device.board.part].join(' · ') : device.name,
      core: device.core,
      arch: 'ARM_CORTEX_M' as const,
      flashBase: bank?.start ?? 0,
      flashSizeKB: bank?.size ? Math.round(bank.size / 1024) : 0,
      ramBase: 0,
      ramSizeKB: 0,
      defaultTransport: 'ArmSwd' as const,
      defaultClockHz: 10_000_000,
      category: device.board ? 'board' as const : 'chip' as const,
      family: device.family,
      socId: imported.id,
    };
  }
  const resolved = resolveChipId(chip);
  if (!resolved) return undefined;
  return supportedTargets.find((c) => c.id === resolved);
}
export function supportsTransport(chip: string, kind: number) {
  const device = supportedTarget(chip);
  if (!device) return false;
  const profile = targetProfile(device.id);
  if (profile.wch) return (kind === Link.WchSdi && profile.wch.wire !== 'RVSWD') ||
    (kind === Link.WchRvswd && profile.wch.wire !== 'SDI');
  if (profile.cortexM) return kind === Link.ArmSwd || (kind === Link.ArmJtag && profile.cortexM.jtagBypassIrBits !== undefined);
  if (profile.cortexEngine) {
    return kind === Link.ArmSwd || (kind === Link.ArmJtag && profile.cortexEngine.jtag !== false && profile.cortexEngine.swdTargetSel === undefined);
  }
  return kind === Link.RiscvJtag || (kind === Link.RiscvCjtag && device.cjtag === true);
}
export function supportsFrame(chip: string, tunnel: number, op: number, bytes: Uint8Array) {
  const wch = targetProfile(chip).wch;
  if (wch) {
    if (tunnel === ProbeXTunnel.RiscvDebug && op === ProbeXRiscvOp.SELECT_HART)
      return wch.mode === 'shared' && bytes.length===4 && new DataView(bytes.buffer,bytes.byteOffset).getUint32(0,true)<=1;
    if (tunnel === ProbeXTunnel.RiscvDebug)
      return op !== ProbeXRiscvOp.RESET_HART && op !== ProbeXRiscvOp.RESET_TRANSACTION && op !== ProbeXRiscvOp.SELECT_HART;
    return tunnel === ProbeXTunnel.Control && (op !== ProbeXControlOp.CONFIGURE || supportsTransport(chip, bytes[0]!));
  }
  if (isWchCatalogId(chip)) return tunnel === ProbeXTunnel.Control &&
    [ProbeXControlOp.HELLO, ProbeXControlOp.ENUM_TUNNELS, ProbeXControlOp.GET_LIMITS,
      ProbeXControlOp.GET_FIRMWARE_INFO, ProbeXControlOp.ENUM_DEBUG_TRANSPORTS,
      ProbeXControlOp.STATUS, ProbeXControlOp.RELEASE, ProbeXControlOp.GET_NATIVE_DEBUG_CAPS].includes(op);
  const profile = targetProfile(chip);
  if (profile.cortexM || profile.cortexEngine) {
    return tunnel === ProbeXTunnel.ArmCoreSight || tunnel === ProbeXTunnel.Control;
  }
  if (tunnel === ProbeXTunnel.ArmCoreSight || tunnel === ProbeXTunnel.WchDirect) return false;
  return (
    tunnel !== ProbeXTunnel.Control || op !== ProbeXControlOp.CONFIGURE || supportsTransport(chip, bytes[0]!)
  );
}
export function supportedImage({ header }: Pick<ParsedElfImage, 'header'>) {
  if (header.elfClass !== 32 || header.endianness !== 'little') return false;
  return (
    (header.architecture === 'RISCV_RV32' && header.machine === 243) ||
    (header.architecture === 'ARM_CORTEX_M' && header.machine === 40)
  );
}
