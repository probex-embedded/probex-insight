// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { ramPolicy } from '../engine/targetMemory';
import { encodeScalar, stoppedWatches, watchPath, widthOf } from '../engine/watchTypes';
import { workspaceNotice, useI18nStore } from '../i18n';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc, isPopoutWindow } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import type { ParsedElfImage, WatchVariable } from '../types/debugger';

// Live samples replace Watch objects at 20 Hz. Only rescan ELF metadata
// when a watch changes identity or width, never for a value refresh.
const eligibility = new WeakMap<ParsedElfImage, Map<string, boolean>>();

function writableObject(w: WatchVariable, elf: ParsedElfImage, size: number) {
  if (w.typeName && elf.dwarfTypes?.[w.typeName]?.fields?.length) return false;
  const variable = elf.dwarfVariables?.find(v => v.name === w.name && v.address === w.address);
  if (variable && (variable.scope !== 'global' || variable.byteSize !== size || variable.array ||
      variable.localFields?.length)) return false;
  const symbol = elf.symbols.find(s => s.type === 'OBJECT' && s.name === w.name && s.value === w.address);
  if (symbol?.size && symbol.size !== size) return false;
  const path = watchPath(elf, w.name);
  if (path && (path.address !== w.address || widthOf(path.type) !== size)) return false;
  // A pinned stack local can refer to a different object after resume.
  const root = w.name.split(/[.[]/, 1)[0];
  if (!path && !symbol && !variable && elf.dwarfVariables?.some(v =>
    v.scope === 'local' && v.name === root)) return false;
  // SHF_ALLOC sections that are read-only or executable are off limits.
  return !elf.sections.some(s => (s.flags & 2) && (!(s.flags & 1) || (s.flags & 4)) &&
    w.address < s.addr + s.size && s.addr < w.address + size);
}

export function writableLiveWatch(w: WatchVariable, chip: string, hart: number, elf: ParsedElfImage,
  stopped: ReadonlySet<string>, exactSba: boolean) {
  const size = widthOf(w.type);
  if (stopped.has(w.id) || w.haltOnly || w.children?.length || w.address % size || size > 4 ||
      (size < 4 && !(elf.header.architecture === 'RISCV_RV32' && exactSba))) return false;
  const region = ramPolicy(chip, w.address, size, hart);
  if (!region || region.name === 'ILM') return false;
  let cache = eligibility.get(elf);
  if (!cache) eligibility.set(elf, cache = new Map());
  const key = JSON.stringify([w.name, w.address, w.typeName, size]);
  const known = cache.get(key);
  if (known !== undefined) return known;
  const allowed = writableObject(w, elf, size);
  cache.set(key, allowed);
  return allowed;
}

function notice(message: string) {
  useUiStore.getState().setErrorBanner(workspaceNotice(useI18nStore.getState().locale, message));
}

// Bind the edit to the original target, not to a snapshot object: live reads
// replace the latter every 50 ms while the user types.
export function beginLiveWatchEdit(watch: WatchVariable) {
  if (isPopoutWindow()) {
    const state = useSessionStore.getState();
    const dbg = useDebugStore.getState();
    const { elf, offlineCrashDump } = useFirmwareStore.getState();
    const session = state.probexSession;
    const active = session?.activeTransport;
    const chip = state.selectedChipId;
    const hart = state.activeCoreIndex;
    const watches = dbg.snapshot.watchVariables;
    const target = watches.find((w) => w.id === watch.id);
    const stopped = stoppedWatches(watches, chip, elf, hart);
    if (
      dbg.popoutEditVersion === undefined ||
      !session ||
      !active ||
      session.targetLost ||
      session.reconnectRequired ||
      active.arch !== elf.header.architecture ||
      session.streaming ||
      state.isFlashing ||
      state.gdbServerStatus.running ||
      offlineCrashDump ||
      dbg.status !== 'running' ||
      dbg.selectedFrame ||
      !dbg.liveRunningWatch ||
      !deviceCapabilities(chip, session, hart).liveWatch ||
      !target ||
      !writableLiveWatch(target, chip, hart, elf, stopped, !!active.rv?.exact)
    ) {
      notice('该变量当前不可在线写入，请暂停目标后重试');
      return;
    }
    return async (value: number) => {
      dispatchPopoutRpc({
        op: 'liveWatchWrite',
        id: watch.id,
        address: watch.address,
        type: watch.type,
        value,
      }, dbg.popoutEditVersion);
    };
  }
  const client = telemetryBus.probexClient;
  const active = client?.getSession()?.activeTransport;
  const { selectedChipId: chip, activeCoreIndex: hart } = useSessionStore.getState();
  const { elf } = useFirmwareStore.getState();
  const epoch = telemetryBus.controlEpoch;
  const current = () => {
    const session = client?.getSession();
    const state = useSessionStore.getState();
    const dbg = useDebugStore.getState();
    const firmware = useFirmwareStore.getState();
    if (!client || client !== telemetryBus.probexClient || !client.isConnected() || !session ||
        !active || session.activeTransport !== active || session.targetLost || session.reconnectRequired ||
        active.arch !== elf.header.architecture || session.streaming || state.isFlashing || state.gdbServerStatus.running ||
        client.targetId !== chip || state.selectedChipId !== chip || hart !== client.getActiveCoreIndex() ||
        state.activeCoreIndex !== hart || firmware.elf !== elf || firmware.offlineCrashDump ||
        telemetryBus.backgroundPaused || epoch !== telemetryBus.controlEpoch || dbg.status !== 'running' ||
        dbg.selectedFrame || !dbg.liveRunningWatch || !deviceCapabilities(chip, session, hart).liveWatch) return;
    const watches = dbg.snapshot.watchVariables;
    const target = watches.find(w => w.id === watch.id);
    const stopped = stoppedWatches(watches, chip, elf, hart);
    if (target && target.address === watch.address && target.type === watch.type && target.name === watch.name &&
        writableLiveWatch(target, chip, hart, elf, stopped, !!active.rv?.exact)) return stopped;
  };
  if (!client || !active || !current()) {
    notice('该变量当前不可在线写入，请暂停目标后重试');
    return;
  }
  return async (value: number) => {
    if (telemetryBus.liveWritePending || !current()) return notice('调试状态已改变，请重新编辑');
    const data = encodeScalar(watch.type, value);
    telemetryBus.liveWritePending = true;
    telemetryBus.liveWriteRevision++;
    try {
      await client.writeLiveScalar(watch.address, data);
      if (!current()) return notice('写入后调试状态已改变，未能确认结果');
      const got = active.arch === 'ARM_CORTEX_M'
        ? await client.readPhysicalMemory(watch.address, data.length)
        : await client.readSba(watch.address, data.length);
      const retain = current();
      if (!retain) return notice('写入后调试状态已改变，未能确认结果');
      if (got.length !== data.length) throw Error('Incomplete Live Watch readback');
      useDebugStore.getState().setSnapshot(telemetryBus.snapshotCache.cache(watch.address, got, retain));
      if (data.some((byte, index) => byte !== got[index]))
        notice('回读与写入值不同，运行中的程序可能已更新该变量');
    } catch (error) {
      notice(String(error));
    } finally {
      telemetryBus.liveWritePending = false;
    }
  };
}
