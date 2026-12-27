// SPDX-License-Identifier: BSD-3-Clause
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { flashPointRange, managedPoint } from '../engine/flashPointShared';
import { findXpiBankForRange } from '../engine/hpmXpiLoader';
import type { ProbeXSessionClient } from '../engine/probexClient';
import { resolveBreakpointSymbolAnchor } from '../engine/projectWorkspace';
import { makeSourceAnchor, matchesPoint, statementLocations } from '../engine/sourceBreakpoints';
import { sourceIndex } from '../engine/sourceIndex';
import { cortexPointProfile, inCortexCode } from '../engine/targetProfile';
import { useI18nStore, workspaceNotice } from '../i18n';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import type { Breakpoint, SourceFile, Watchpoint } from '../types/debugger';
import { appendRttInfo } from './debugShared';
import {
  finishFlashRun,
  flashBusy,
  hasFlashRun,
  parkedFlash,
  submitSession,
} from './flashPointController';

// Only compatibility transports allocate comparator identifiers in JS.
export function legacyPointClient() {
  const client = telemetryBus.probexClient;
  return client?.nativeSession ? null : client;
}

function removeBreakpointSlots(
  client: ProbeXSessionClient | null | undefined,
  id: string,
  hwReady: boolean
) {
  const slot = telemetryBus.bpHwSlotMap.get(id);
  if (slot !== undefined) {
    telemetryBus.bpHwSlotMap.delete(id);
    if (hwReady && client) {
      void client
        .removeTemporaryBreakpoint(slot)
        .catch((err) => useUiStore.getState().setErrorBanner(String(err)));
    }
  }
  const extras = telemetryBus.bpExtraSlots.get(id);
  if (extras) {
    telemetryBus.bpExtraSlots.delete(id);
    if (hwReady && client) {
      for (const token of extras) {
        void client
          .removeBreakpoint(token)
          .catch((err) => useUiStore.getState().setErrorBanner(String(err)));
      }
    }
  }
}

function breakpointTokens(id: string, extraCount: number): number[] {
  const existingExtra = telemetryBus.bpExtraSlots.get(id);
  if (existingExtra?.length === extraCount) return existingExtra;
  const tokens = Array.from({ length: extraCount }, () => telemetryBus.bpHwSlotCounter++);
  if (tokens.length) telemetryBus.bpExtraSlots.set(id, tokens);
  else telemetryBus.bpExtraSlots.delete(id);
  return tokens;
}

export function clearTemporaryBreakpoints(): void {
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setBreakpoints((prev) => {
    if (!prev.some((b) => b.temporary)) return prev;
    for (const b of prev) {
      if (b.temporary) removeBreakpointSlots(client, b.id, hwReady);
    }
    return prev.filter((b) => !b.temporary);
  });
}

export { submitSession };

// Compatibility transports have no atomic point bank. Keep the last acknowledged
// state until every comparator has answered, including rollback of a partial install.
async function editHardwarePoint(
  client: ProbeXSessionClient,
  point: Breakpoint | Watchpoint,
  op: 'install' | 'disable' | 'delete'
) {
  if (point.sync === 'pending') return;
  const { id } = point;
  const watch = 'slot' in point;
  const installing = op === 'install';
  const update = (enabled: boolean, sync?: 'pending' | 'unknown', remove = false) => {
    const dbg = useDebugStore.getState();
    if (watch)
      dbg.setWatchpoints((list) =>
        remove
          ? list.filter((w) => w.id !== id)
          : list.map((w) => (w.id === id ? { ...w, enabled, sync } : w))
      );
    else
      dbg.setBreakpoints((list) =>
        remove
          ? list.filter((b) => b.id !== id)
          : list.map((b) => (b.id === id ? { ...b, enabled, sync } : b))
      );
  };
  const owner = telemetryBus.probexClient;
  const transport = client.getSession()?.activeTransport;
  const current = () =>
    owner === telemetryBus.probexClient && transport === client.getSession()?.activeTransport;
  telemetryBus.controlPending++;
  update(!installing && point.enabled, 'pending');
  let uncertain = !installing;
  try {
    if (watch) {
      if (installing)
        await client.installWatchpoint(point.address, point.size, point.access, point.slot);
      else await client.removeWatchpoint(point.slot);
    } else {
      const slot = telemetryBus.bpHwSlotMap.get(id) ?? telemetryBus.bpHwSlotCounter++;
      const addresses = [point.address, ...(point.extraAddresses ?? [])];
      const tokens = [slot, ...breakpointTokens(id, addresses.length - 1)];
      telemetryBus.bpHwSlotMap.set(id, slot);
      const remove = (token: number) =>
        token === slot && client.removeTemporaryBreakpoint
          ? client.removeTemporaryBreakpoint(token)
          : client.removeBreakpoint(token);
      const result = await Promise.allSettled(
        tokens.map(async (token, i) =>
          installing ? client.installBreakpoint(addresses[i]!, token) : remove(token)
        )
      );
      if (!current() || telemetryBus.bpHwSlotMap.get(id) !== slot) return;
      const failure = result.find((r) => r.status === 'rejected');
      if (installing && failure) {
        const undo = await Promise.allSettled(
          tokens.filter((_, i) => result[i]?.status === 'fulfilled').map(remove)
        );
        uncertain = undo.some((r) => r.status === 'rejected');
      }
      if (!current() || telemetryBus.bpHwSlotMap.get(id) !== slot) return;
      if ((!installing && !failure) || (installing && failure && !uncertain)) {
        telemetryBus.bpHwSlotMap.delete(id);
        telemetryBus.bpExtraSlots.delete(id);
      }
      if (failure) throw failure.reason;
    }
    if (!current()) return;
    update(installing, undefined, op === 'delete');
    if (watch && installing)
      appendRttInfo(
        `Watchpoint Slot ${point.slot} armed @ 0x${point.address.toString(16).padStart(8, '0')} (${point.size}B ${point.access.toUpperCase()})`
      );
  } catch (err) {
    if (!current()) return;
    update(false, uncertain ? 'unknown' : undefined);
    useUiStore.getState().setErrorBanner(String(err));
  } finally {
    telemetryBus.controlPending--;
  }
}

export async function restoreHardwareDebugResources(client: ProbeXSessionClient): Promise<void> {
  if (await submitSession(client)) return;
  const { breakpoints, watchpoints } = useDebugStore.getState();
  for (const bp of breakpoints) {
    if (bp.enabled && !managedPoint(bp)) await editHardwarePoint(client, bp, 'install');
  }
  for (const wp of watchpoints) {
    if (wp.enabled) await editHardwarePoint(client, wp, 'install');
  }
}

export function pointsLocked(retry: () => void): boolean {
  if (useFirmwareStore.getState().offlineCrashDump || useSessionStore.getState().isFlashing)
    return true;
  const c = telemetryBus.probexClient;
  if (c && parkedFlash(c) && !flashBusy(c) && useDebugStore.getState().status === 'halted') {
    const epoch = telemetryBus.controlEpoch;
    void finishFlashRun(c)
      .then(() => {
        if (c === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch) retry();
      })
      .catch((error) => useUiStore.getState().setErrorBanner(String(error)));
    return true;
  }
  if (
    hasFlashRun(telemetryBus.probexClient) ||
    (telemetryBus.probexClient && flashBusy(telemetryBus.probexClient))
  ) {
    useUiStore.getState().setErrorBanner('Halt before editing active Flash breakpoints');
    return true;
  }
  if (!useSessionStore.getState().gdbServerStatus.clientConnected) return false;
  useUiStore
    .getState()
    .setErrorBanner(
      workspaceNotice(
        useI18nStore.getState().locale,
        'GDB 已接管调试，请断开客户端后再编辑断点和观察点'
      )
    );
  return true;
}

export function toggleBreakpoint(
  address: number,
  symbolName?: string,
  sourceLocation?: string,
  sourceFile?: SourceFile
): void {
  if (pointsLocked(() => toggleBreakpoint(address, symbolName, sourceLocation, sourceFile))) return;
  const client = legacyPointClient();
  const hwAttached = Boolean(
    client && client.isConnected() && client.getSession()?.activeTransport
  );
  const { elf, pathRules } = useFirmwareStore.getState();
  const index = sourceFile && sourceIndex(elf, pathRules);
  const pc = address >>> 0;
  const raw = index?.originalAt.get(pc);
  const line = index?.lineAt.get(pc);
  const sourceAnchor =
    sourceFile && raw && line ? makeSourceAnchor(sourceFile, raw, line) : undefined;
  const [clean = pc, ...extraAddresses] = sourceAnchor
    ? statementLocations(elf, sourceAnchor.path, sourceAnchor.line)
    : [pc];
  const debug = useDebugStore.getState();
  const session = useSessionStore.getState();
  const chip = session.selectedChipId;
  const arm = cortexPointProfile(chip);
  const inFlash =
    (arm && inCortexCode(arm, clean)) || findXpiBankForRange(chip, clean, clean + 2);
  const type =
    debug.breakpointPolicy === 'Auto' && (!inFlash || arm?.generic)
      ? 'HW'
      : debug.breakpointPolicy;
  if (
    type !== 'HW' &&
    !debug.breakpoints.some((b) => matchesPoint(b, pc) || matchesPoint(b, clean))
  ) {
    try {
      if (session.gdbServerStatus.running || debug.status === 'running')
        throw Error('Stop GDB Server and halt before adding Flash breakpoints');
      for (const a of [clean, ...extraAddresses])
        flashPointRange(chip, a, 2, session.xpiFlashOverrides[chip] ?? {});
    } catch (error) {
      useUiStore.getState().setErrorBanner(String(error));
      return;
    }
  }
  const exists = debug.breakpoints.find((b) => matchesPoint(b, pc) || matchesPoint(b, clean));
  if (exists) return deleteBreakpoint(exists.id);
  const anchor = resolveBreakpointSymbolAnchor(clean, elf);
  const hardware = type === 'HW' && hwAttached && client;
  const point: Breakpoint = {
    id: `bp-${clean.toString(16)}-${Date.now()}`,
    address: clean,
    enabled: !hardware,
    hitCount: 0,
    symbolName: symbolName ?? anchor.symbolName,
    symbolOffset: anchor.symbolOffset,
    sourceLocation: sourceLocation ?? anchor.sourceLocation,
    ...(sourceAnchor && { sourceAnchor, extraAddresses }),
    type,
  };
  debug.setBreakpoints((prev) => [...prev, point]);
  if (hardware) void editHardwarePoint(hardware, point, 'install');
}

export function addBreakpointByAddress(address: number): void {
  const sym = useFirmwareStore
    .getState()
    .elf.symbols.find((s) => (s.value & ~1) === (address & ~1));
  toggleBreakpoint(address, sym?.name);
}

export function toggleBreakpointEnabled(id: string): void {
  if (pointsLocked(() => toggleBreakpointEnabled(id))) return;
  const client = legacyPointClient();
  const dbg = useDebugStore.getState();
  const bp = dbg.breakpoints.find((b) => b.id === id);
  if (!bp || bp.unresolved || bp.sync === 'pending') return;
  if (!managedPoint(bp) && client?.isConnected() && client.getSession()?.activeTransport)
    return void editHardwarePoint(
      client,
      bp,
      bp.enabled || bp.sync === 'unknown' ? 'disable' : 'install'
    );
  dbg.setBreakpoints((list) =>
    list.map((b) => (b.id === id ? { ...b, enabled: !b.enabled, sync: undefined } : b))
  );
}

export function setBreakpointCondition(id: string, condition: string): void {
  if (pointsLocked(() => setBreakpointCondition(id, condition))) return;
  const trimmed = condition.trim();
  useDebugStore
    .getState()
    .setBreakpoints((prev) =>
      prev.map((b) => (b.id === id ? { ...b, condition: trimmed || undefined } : b))
    );
}

export function setBreakpointRules(
  id: string,
  rules: { condition?: string; hitCondition?: string; logMessage?: string }
): void {
  if (pointsLocked(() => setBreakpointRules(id, rules))) return;
  useDebugStore.getState().setBreakpoints((prev) =>
    prev.map((bp) =>
      bp.id === id
        ? {
            ...bp,
            condition: rules.condition,
            hitCondition: rules.hitCondition,
            logMessage: rules.logMessage,
          }
        : bp
    )
  );
}

export function resetBreakpointHits(): void {
  if (pointsLocked(resetBreakpointHits)) return;
  const c = telemetryBus.probexClient;
  if (c?.nativeSession)
    void submitSession(c, true).catch((err) =>
      useUiStore.getState().setErrorBanner(String(err))
    );
  useDebugStore.getState().setBreakpoints((prev) => prev.map((bp) => ({ ...bp, hitCount: 0 })));
}

export function deleteBreakpoint(id: string): void {
  if (pointsLocked(() => deleteBreakpoint(id))) return;
  const client = legacyPointClient();
  const bp = useDebugStore.getState().breakpoints.find((b) => b.id === id);
  if (bp?.sync === 'pending') return;
  if (
    bp &&
    !managedPoint(bp) &&
    telemetryBus.bpHwSlotMap.has(id) &&
    client?.isConnected() &&
    client.getSession()?.activeTransport
  )
    return void editHardwarePoint(client, bp, 'delete');
  removeBreakpointSlots(client, id, false);
  useDebugStore.getState().setBreakpoints((prev) => prev.filter((b) => b.id !== id));
}

export function addWatchpoint(addr: number, size: number, access: 'write' | 'read' | 'rw'): void {
  if (
    dispatchPopoutRpc({ op: 'addWatchpoint', addr, size, access }) ||
    pointsLocked(() => addWatchpoint(addr, size, access))
  )
    return;
  const elf = useFirmwareStore.getState().elf;
  const { setErrorBanner } = useUiStore.getState();
  const client0 = telemetryBus.probexClient;
  const caps = deviceCapabilities(
    useSessionStore.getState().selectedChipId,
    client0?.getSession() ?? null
  );
  if (caps.watchpointSlots === 0) {
    setErrorBanner('当前目标内核不支持 DWT 硬件数据观察点。');
    return;
  }

  const dbg = useDebugStore.getState();
  const prev = dbg.watchpoints;
  const client = legacyPointClient();
  const hardware = client?.isConnected() && client.getSession()?.activeTransport && client;
  if (prev.length >= caps.watchpointSlots) {
    setErrorBanner(`硬件数据观察点最多支持 ${caps.watchpointSlots} 个比较器槽位。`);
    return;
  }
  const usedSlots = new Set(prev.map((w) => w.slot));
  let slot = 0;
  while (usedSlots.has(slot) && slot < caps.watchpointSlots) slot++;
  const sym = elf.symbols.find((s) => (s.value >>> 0) === (addr >>> 0));
  const nextWp: Watchpoint = {
    id: `wp-${addr.toString(16)}-${Date.now()}`,
    address: addr >>> 0,
    size,
    access,
    enabled: !hardware,
    label: sym?.name,
    slot,
  };
  dbg.setWatchpoints([...prev, nextWp]);
  if (hardware) void editHardwarePoint(hardware, nextWp, 'install');
}

function changeWatchpoint(id: string, remove: boolean) {
  if (pointsLocked(() => changeWatchpoint(id, remove))) return;
  const dbg = useDebugStore.getState();
  const point = dbg.watchpoints.find((w) => w.id === id);
  if (!point || point.sync === 'pending') return;
  const client = legacyPointClient();
  const active = point.enabled || point.sync === 'unknown';
  if ((!remove || active) && client?.isConnected() && client.getSession()?.activeTransport)
    return void editHardwarePoint(client, point, remove ? 'delete' : active ? 'disable' : 'install');
  dbg.setWatchpoints((list) =>
    remove
      ? list.filter((w) => w.id !== id)
      : list.map((w) => (w.id === id ? { ...w, enabled: !w.enabled, sync: undefined } : w))
  );
}

export function toggleWatchpoint(id: string) {
  changeWatchpoint(id, false);
}
export function deleteWatchpoint(id: string) {
  changeWatchpoint(id, true);
}
