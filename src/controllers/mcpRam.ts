// SPDX-License-Identifier: BSD-3-Clause
import { create } from 'zustand';
import { computeDownloadPlan, useFirmwareStore, useSessionStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';
import { workspaceKey } from '../engine/workspaceCache';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { targetProfile } from '../engine/targetProfile';
import { programCurrentElf } from './probeSessionController';
import { loadElfFile } from './workspaceIoController';

type Firmware = ReturnType<typeof useFirmwareStore.getState>;
type Image = {
  target: string;
  name: string;
  image: string;
  bytes: Uint8Array<ArrayBuffer>;
  sources: Firmware['localSourceFiles'];
  rules: Firmware['pathRules'];
};
export const useRamImages = create<{ images: Image[] }>(() => ({ images: [] }));
export function clearRamImages() {
  useRamImages.setState({ images: [] });
}
export function fingerprint(elf: Firmware['elf']) {
  return elf.workspaceKey?.split('.').pop();
}
function checkedRam(target: string) {
  const fw = useFirmwareStore.getState();
  const plan = computeDownloadPlan(fw.elf, target, fw.importFailed, fw.isParsingElf, fw.offlineCrashDump);
  const loadOnly = !!targetProfile(target).cortexEngine;
  if (
    fw.diskElfPending ||
    plan?.kind !== 'ram' ||
    !plan.segments ||
    (!loadOnly && plan.main === undefined) ||
    !fw.elf.nativeImageId
  )
    throw Error(loadOnly ? 'Open a supported Cortex-M RAM ELF first' : 'Open a supported RAM ELF with main first');
  return fw;
}
export function pinRam() {
  const target = useSessionStore.getState().selectedChipId;
  const { elf, localSourceFiles, pathRules } = checkedRam(target);
  const image = fingerprint(elf);
  if (!image) throw Error('Cannot identify the RAM image for pinning');
  const images = useRamImages.getState().images.filter((i) => i.target !== target || i.image !== image);
  useRamImages.setState({
    images: [
      ...images,
      {
        target,
        image,
        name: elf.fileName,
        bytes: elf.rawBytes.slice(),
        sources: localSourceFiles,
        rules: pathRules,
      },
    ],
  });
}
export function approvedImages(target: string) {
  return useRamImages
    .getState()
    .images.filter((i) => i.target === target)
    .map(({ name, image, sources }) => ({ name, image, sourceFiles: sources.length }));
}
export async function restoreRam(
  target: string,
  stopId: string,
  image: string | undefined,
  active: () => boolean,
) {
  const client = telemetryBus.probexClient;
  image = image?.toLowerCase();
  const pinned = useRamImages.getState().images.find((i) => i.target === target && i.image === image);
  const current = useFirmwareStore.getState().elf;
  const currentFp = fingerprint(current);
  const useCurrent = image === undefined || image === currentFp;
  if ((!pinned && !useCurrent) || !client)
    throw Error('Select an approved RAM fingerprint from insight_capabilities or open a RAM ELF');
  const [session, hart, revision] = stopId.split('/').map(Number);
  const check = async () => {
    const state = await client.engineState();
    if (
      !active() ||
      telemetryBus.probexClient !== client ||
      useSessionStore.getState().selectedChipId !== target ||
      !state || state.sessionId !== session ||
      state.hart !== hart ||
      state.revision !== revision ||
      state.target !== 'halted' ||
      state.gdb ||
      state.temporary ||
      state.programming ||
      telemetryBus.controlPending ||
      !deviceCapabilities(target, client.getSession(), hart).canLoadRam
    )
      throw Error('RAM restore needs an idle halted target');
  };
  await check();
  if (pinned) {
    const key = await workspaceKey(pinned.name, pinned.bytes);
    if (key.split('.').pop() !== image || current !== useFirmwareStore.getState().elf)
      throw Error('Image changed');
    if (current.workspaceKey !== key) {
      await loadElfFile(new File([pinned.bytes], pinned.name), { pinnedKey: key }, true, check);
    }
    await check();
    const fw = checkedRam(target);
    if (fw.elf.workspaceKey !== key) throw Error('Image switch failed');
    useFirmwareStore.setState({
      localSourceFiles: pinned.sources,
      pathRules: pinned.rules,
      selectedSourcePath: null,
      openSourcePaths: [],
    });
  } else {
    if (current !== useFirmwareStore.getState().elf) throw Error('Image changed');
    checkedRam(target);
  }
  const fw = useFirmwareStore.getState();
  const result = await programCurrentElf(true, !targetProfile(target).cortexEngine, false, true);
  if (
    !active() ||
    !result || !('verified' in result) || !result.verified ||
    fw.elf !== useFirmwareStore.getState().elf ||
    client !== telemetryBus.probexClient
  )
    throw Error('RAM restore could not be confirmed; call insight_session to inspect state');
  return {
    bytes: result.totalBytes, verified: true, crc32: result.crc32,
    ...('started' in result && result.started === false ? { started: false as const } : {}),
  };
}
