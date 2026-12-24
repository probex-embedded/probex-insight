// SPDX-License-Identifier: BSD-3-Clause
import { ProbeXDebugTransportKind } from './protocol/frame';
import type { CortexEngineProfile } from './targetProfile';
import { matchesWchId } from './wch';
import type { ProbeXDiscoveredSession } from './probexClient';
import { supportedTarget, supportsTransport } from './platform';
import { cortexDebugProfile, cortexGdbRamRanges, supportsSwo, targetProfile } from './targetProfile';
import { findChipById } from './chipDatabase';
import hpmCatalog from '../../src-tauri/src/hpm-catalog.json';

const hpmGdbFlashBoards = new Set<string>(
  Object.values(hpmCatalog).flatMap(part => part.boards
    .filter(({ flashSizeKB, xpiBanks }) => {
      if (!flashSizeKB) return false;
      if (xpiBanks.length === 1) return part.cores === 1;
      return xpiBanks.length === 2 && (xpiBanks[0]!.controllerBase !== xpiBanks[1]!.controllerBase ||
        (part.cores === 1 && xpiBanks[1]!.name === 'xpi0_hybrid'));
    })
    .map(board => board.id)),
);

type Session = Pick<ProbeXDiscoveredSession, 'activeTransport' | 'link' | 'streaming'>;

export function cortexGdbFlashProfile(engine: CortexEngineProfile | undefined, active: Session['activeTransport'] | undefined) {
  if (!engine?.flashAvailable || active?.arch !== 'ARM_CORTEX_M') return;
  if (!engine.builtin && (!engine.flashBank || engine.hasScript)) return;
  const jtag = active.kind === ProbeXDebugTransportKind.ArmJtag;
  // GDB currently uses a zero-bit JTAG bypass.
  if (jtag && engine.jtagBypassIrBits) return;
  return {
    ...(!engine.builtin && { packId: engine.packId }),
    device: engine.deviceName, vendor: engine.vendor, core: engine.core,
    processor: engine.processor, ap: engine.ap, securityState: engine.securityState,
    bankStart: engine.flashBank?.start, bankName: engine.flashBank?.name,
    dpidr: jtag ? undefined : active.idcodeOrDpidr,
  };
}

// Resolve once per session change. Never query USB from a renderer or a store selector.
export function deviceCapabilities(id: string, session: Session | null, core = 0) {
  const target = supportedTarget(id);
  const profile = targetProfile(id);
  const active = session?.activeTransport;
  const attached =
    !!target &&
    !!active &&
    active.arch === target.arch &&
    supportsTransport(id, active.kind) &&
    (!profile.wch || (active.wchTargetId === id && matchesWchId(profile.wch, active.idcodeOrDpidr) && core === profile.wch.hart)) &&
    (profile.idcode === undefined || active.idcodeOrDpidr === profile.idcode);
  const rv = attached ? active.rv : undefined;
  const cortexM = attached && active.arch === 'ARM_CORTEX_M' && profile.cortexM;
  const engine = profile.cortexEngine;
  const runControl = cortexM || (engine && attached) ? true : !!rv?.step;
  const legacyCore = findChipById(id)?.core ?? '';
  const baseline = target?.arch === 'ARM_CORTEX_M' && /Cortex-M0(?:\+|plus)?\b/i.test(legacyCore);
  const dataWatchpoints = !target || profile.wch ? 'none' : cortexDebugProfile(id, core)?.dataWatchpoints
    ?? (baseline ? 'none' : 'full');
  const watchpointSlots = dataWatchpoints === 'none' ? 0 : dataWatchpoints === 'limited' ? 2 : 4;
  const cortexFlash = engine?.flashAvailable && core === engine.ap;
  const loader = target ? (profile.loader ?? profile.cortexM?.loader ?? (cortexFlash ? 'cortex-engine' : undefined)) : undefined;
  const cortexWrite = !!engine && core === engine.ap && attached && !session?.streaming &&
    (session?.link === 'tauri-usb' || (engine.builtin && session?.link === 'webusb'));
  const canDownload = profile.wch ? profile.wch.mode !== 'debug' && !!rv?.step && rv.registers && rv.progbufMethod && rv.fenceI && core === profile.wch.hart && !session?.streaming
    : engine
    ? !!cortexFlash && cortexWrite
    : cortexM
    ? !!profile.cortexM?.loader && core === 0 && !session?.streaming
    : !!target &&
      !!profile.memory &&
      session?.link !== 'virtual-v2' &&
      !!rv?.resetTransaction &&
      rv.fenceI &&
      core === 0 &&
      !session?.streaming;
  const gdbFlash = attached && session?.link === 'tauri-usb' && canDownload &&
    (engine ? !!cortexGdbFlashProfile(engine, active) : !!rv?.sba && !!rv.progbufMethod && hpmGdbFlashBoards.has(id));
  return {
    attached,
    loader,
    canDownload,
    canLoadRam: engine ? cortexWrite && cortexGdbRamRanges(profile, core).length > 0 : canDownload,
    runControl,
    dataWatchpoints,
    watchpointSlots,
    reset: profile.wch ? false : engine ? attached : cortexM ? true : profile.reset === 'ndm' ? !!rv?.resetTransaction : runControl,
    switchCore: attached && (profile.cores?.length ?? 1) > 1 && !session?.streaming,
    liveWatch: !!rv?.sba || (attached && active?.arch === 'ARM_CORTEX_M'),
    progbuf: !!rv?.progbuf,
    periodic: !!rv?.periodic || (attached && active?.arch === 'ARM_CORTEX_M'),
    rttRead: !!rv?.rttRead || (attached && active?.arch === 'ARM_CORTEX_M'),
    rttWrite: !!rv?.rttWrite || (attached && active?.arch === 'ARM_CORTEX_M'),
    systemView: !!rv?.rttRead && rv.rttWrite && (session?.link === 'tauri-usb' || session?.link === 'webusb') && !!profile.memory,
    swo: !!target && supportsSwo(id, active?.arch),
    gdb: attached && session?.link === 'tauri-usb' && (!!profile.memory || !!engine || !!profile.cortexM) && runControl,
    rtos: attached && (!!profile.rtosAbi || active?.arch === 'ARM_CORTEX_M'),
    gdbFlash,
    // Newly added catalog profiles remain experimental until hardware qualification.
    gdbFlashExperimental: gdbFlash && id !== 'hpm5100evk',
  };
}
