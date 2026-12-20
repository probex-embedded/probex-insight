// SPDX-License-Identifier: BSD-3-Clause
import type { ProbeXDiscoveredSession } from './probexClient';
import { supportedTarget, supportsTransport } from './platform';
import { supportsSwo, targetProfile } from './targetProfile';
import hpmCatalog from '../../src-tauri/src/hpm-catalog.json';

const hpmGdbFlashBoards = new Set<string>(
  Object.values(hpmCatalog).flatMap((part) => part.cores === 1
    ? part.boards.filter((board) => board.flashSizeKB > 0 && board.xpiBanks.length === 1)
      .map((board) => board.id)
    : []),
);

type Session = Pick<ProbeXDiscoveredSession, 'activeTransport' | 'link' | 'streaming'>;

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
    (profile.idcode === undefined || active.idcodeOrDpidr === profile.idcode);
  const rv = attached ? active.rv : undefined;
  const runControl = !!rv?.step;
  const loader = target && profile.loader;
  const canDownload =
    !!target &&
    !!profile.memory &&
    session?.link !== 'virtual-v2' &&
    !!rv?.resetTransaction &&
    rv.fenceI &&
    core === 0 &&
    !session?.streaming;
  const gdbFlash = attached && session?.link === 'tauri-usb' && !!rv?.sba && !!rv.progbufMethod &&
    canDownload && hpmGdbFlashBoards.has(id);
  return {
    attached,
    loader,
    canDownload,
    runControl,
    reset: profile.reset === 'ndm' ? !!rv?.resetTransaction : runControl,
    switchCore: attached && (profile.cores?.length ?? 1) > 1 && !session?.streaming,
    liveWatch: !!rv?.sba,
    progbuf: !!rv?.progbuf,
    periodic: !!rv?.periodic,
    rttRead: !!rv?.rttRead,
    rttWrite: !!rv?.rttWrite,
    systemView: !!rv?.rttRead && rv.rttWrite && session?.link === 'tauri-usb' && !!profile.memory,
    swo: !!target && supportsSwo(id, active?.arch),
    gdbFlash,
    // Newly added catalog profiles remain experimental until hardware qualification.
    gdbFlashExperimental: gdbFlash && id !== 'hpm5100evk',
    gdb: attached && session?.link === 'tauri-usb' && !!profile.memory && runControl,
    rtos: attached && !!profile.rtosAbi,
  };
}
