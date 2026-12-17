// SPDX-License-Identifier: BSD-3-Clause
import type { ProbeXDiscoveredSession } from './probexClient';
import { supportedTarget, supportsTransport } from './platform';
import { supportsSwo, targetProfile } from './targetProfile';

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
  const cortexM = attached && active.arch === 'ARM_CORTEX_M' && profile.cortexM;
  const engine = profile.cortexEngine;
  const runControl = cortexM || (engine && attached) ? true : !!rv?.step;
  const loader = target ? (profile.loader ?? (engine ? 'cortex-engine' : undefined)) : undefined;
  const canDownload = engine
    ? session?.link === 'tauri-usb' && core === 0 && !session?.streaming
    : cortexM
    ? !!profile.cortexM?.loader && core === 0 && !session?.streaming
    : !!target &&
      !!profile.memory &&
      session?.link !== 'virtual-v2' &&
      !!rv?.resetTransaction &&
      rv.fenceI &&
      core === 0 &&
      !session?.streaming;
  return {
    attached,
    loader,
    canDownload,
    runControl,
    reset: engine ? false : cortexM ? true : profile.reset === 'ndm' ? !!rv?.resetTransaction : runControl,
    switchCore: !cortexM && attached && (profile.cores?.length ?? 1) > 1 && !session?.streaming,
    liveWatch: !!rv?.sba,
    progbuf: !!rv?.progbuf,
    periodic: !!rv?.periodic,
    rttRead: !!rv?.rttRead,
    rttWrite: !!rv?.rttWrite,
    systemView: !!rv?.rttRead && rv.rttWrite && session?.link === 'tauri-usb' && !!profile.memory,
    swo: !!target && supportsSwo(id, active?.arch),
    gdb: attached && session?.link === 'tauri-usb' && !!profile.memory && runControl,
    rtos: attached && !!profile.rtosAbi,
  };
}
