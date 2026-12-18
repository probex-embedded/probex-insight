// SPDX-License-Identifier: BSD-3-Clause
import { create } from 'zustand';
import { computeDownloadPlan, useFirmwareStore, useSessionStore, useDebugStore } from '../stores';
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
    !fw.elf.nativeImageId ||
    !fingerprint(fw.elf)
  )
    throw Error(loadOnly ? 'Open a supported Cortex-M RAM ELF first' : 'Open a supported RAM ELF with main first');
  return fw;
}
export function pinRam() {
  const target = useSessionStore.getState().selectedChipId;
  const { elf, localSourceFiles, pathRules } = checkedRam(target);
  const image = fingerprint(elf)!;
  const images = useRamImages.getState().images.filter((i) => i.image !== image);
  if (images.length >= 4) throw Error('Maximum 4 RAM images');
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
  const item = useRamImages.getState().images.find((i) => i.target === target && i.image === image);
  if (!item || !client)
    throw Error('Select an approved RAM fingerprint from insight_capabilities');
  const [session, hart, revision] = stopId.split('/').map(Number);
  const current = useFirmwareStore.getState().elf;
  const check = async () => {
    const state = await client.engineState();
    const dbg = useDebugStore.getState();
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
      client.hasRvTriggers() ||
      dbg.breakpoints.some((b) => b.enabled) ||
      dbg.watchpoints.some((w) => w.enabled) ||
      !deviceCapabilities(target, client.getSession(), hart).canDownload
    )
      throw Error('RAM restore needs an unchanged idle halt with no active points');
  };
  await check();
  const key = await workspaceKey(item.name, item.bytes);
  if (key.split('.').pop() !== image || current !== useFirmwareStore.getState().elf)
    throw Error('Image changed');
  if (current.workspaceKey !== key) {
    await loadElfFile(new File([item.bytes], item.name), key, true, check);
  }
  await check();
  const fw = checkedRam(target);
  if (fw.elf.workspaceKey !== key) throw Error('Image switch failed');
  useFirmwareStore.setState({
    localSourceFiles: item.sources,
    pathRules: item.rules,
    selectedSourcePath: null,
    openSourcePaths: [],
  });
  const result = await programCurrentElf(true, !targetProfile(target).cortexEngine, false, true);
  if (
    !active() ||
    !result || !('verified' in result) || !result.verified ||
    fw.elf !== useFirmwareStore.getState().elf ||
    client !== telemetryBus.probexClient
  )
    throw Error('RAM restore unconfirmed. Check Desktop before continuing');
  return {
    bytes: result.totalBytes, verified: true, crc32: result.crc32,
    ...('started' in result && result.started === false ? { started: false as const } : {}),
  };
}
