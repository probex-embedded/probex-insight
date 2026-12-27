// SPDX-License-Identifier: BSD-3-Clause
import { managedPoint, flashPointRange } from '../engine/flashPointShared';
import { findXpiBankForRange } from '../engine/hpmXpiLoader';
import { parkedFlash, finishFlashRun, flashBusy, hasFlashRun, submitSession } from './flashPointController';
import { matchesPoint, makeSourceAnchor, statementLocations } from '../engine/sourceBreakpoints';
import { sourceIndex } from '../engine/sourceIndex';
import { deviceCapabilities } from '../engine/deviceCapabilities';
import { useI18nStore, workspaceNotice } from '../i18n';
import { SourceFile, Watchpoint } from '../types/debugger';
import { ProbeXSessionClient } from '../engine/probexClient';
import { cortexPointProfile, inCortexCode } from '../engine/targetProfile';
import { resolveBreakpointSymbolAnchor } from '../engine/projectWorkspace';
import { telemetryBus } from '../services/telemetryBus';
import { dispatchPopoutRpc } from '../services/windowSync';
import { useDebugStore, useFirmwareStore, useSessionStore, useUiStore } from '../stores';
import { appendRttInfo } from './debugShared';

// Only compatibility transports allocate comparator identifiers in JS.
export function legacyPointClient() {
  const client = telemetryBus.probexClient;
  return client?.nativeSession ? null : client;
}

function removeBreakpointSlots(client: ProbeXSessionClient | null | undefined, id: string, hwReady: boolean) {
  const slot = telemetryBus.bpHwSlotMap.get(id);
  if (slot !== undefined) {
    telemetryBus.bpHwSlotMap.delete(id);
    if (hwReady && client) {
      void client.removeTemporaryBreakpoint(slot).catch(err => useUiStore.getState().setErrorBanner(String(err)));
    }
  }
  const extras = telemetryBus.bpExtraSlots.get(id);
  if (extras) {
    telemetryBus.bpExtraSlots.delete(id);
    if (hwReady && client) {
      for (const token of extras) {
        void client.removeBreakpoint(token).catch(err => useUiStore.getState().setErrorBanner(String(err)));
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

export async function restoreHardwareDebugResources(client: ProbeXSessionClient): Promise<void> {
  if (await submitSession(client)) return;
  const { breakpoints, watchpoints } = useDebugStore.getState();
  const { setErrorBanner } = useUiStore.getState();
  for (const bp of breakpoints) {
    if (!bp.enabled || managedPoint(bp)) continue;
    const extras = bp.extraAddresses ?? [];
    const slot = telemetryBus.bpHwSlotMap.get(bp.id) ?? telemetryBus.bpHwSlotCounter++;
    telemetryBus.bpHwSlotMap.set(bp.id, slot);
    await client.installBreakpoint(bp.address >>> 0, slot).catch((err) => setErrorBanner(String(err)));
    const extraTokens = breakpointTokens(bp.id, extras.length);
    for (let index = 0; index < extras.length; index++) {
      await client.installBreakpoint(extras[index]! >>> 0, extraTokens[index]!).catch((err) => setErrorBanner(String(err)));
    }
  }
  for (const wp of watchpoints) {
    if (!wp.enabled) continue;
    await client
      .installWatchpoint(wp.address >>> 0, wp.size, wp.access, wp.slot)
      .catch((err) => setErrorBanner(String(err)));
  }
}

export function pointsLocked(retry: () => void): boolean {
  const c = telemetryBus.probexClient;
  if (c && parkedFlash(c) && !flashBusy(c) && useDebugStore.getState().status === 'halted') {
    const epoch = telemetryBus.controlEpoch;
    void finishFlashRun(c).then(() => {
      if (c === telemetryBus.probexClient && epoch === telemetryBus.controlEpoch) retry();
    }).catch(error => useUiStore.getState().setErrorBanner(String(error)));
    return true;
  }
  if (hasFlashRun(telemetryBus.probexClient) || (telemetryBus.probexClient && flashBusy(telemetryBus.probexClient))) {
    useUiStore.getState().setErrorBanner('Halt before editing active Flash breakpoints');
    return true;
  }
  if (!useSessionStore.getState().gdbServerStatus.clientConnected) return false;
  useUiStore.getState().setErrorBanner(workspaceNotice(useI18nStore.getState().locale,
    'GDB 已接管调试，请断开客户端后再编辑断点和观察点'));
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
  const hwAttached = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  const { elf, pathRules } = useFirmwareStore.getState();
  const index = sourceFile && sourceIndex(elf, pathRules);
  const pc = address >>> 0;
  const raw = index?.originalAt.get(pc);
  const line = index?.lineAt.get(pc);
  const sourceAnchor = sourceFile && raw && line ? makeSourceAnchor(sourceFile, raw, line) : undefined;
  const [clean = pc, ...extraAddresses] = sourceAnchor ? statementLocations(elf, sourceAnchor.path, sourceAnchor.line) : [pc];
  const debug = useDebugStore.getState();
  const session = useSessionStore.getState();
  const chip = session.selectedChipId;
  const arm = cortexPointProfile(chip);
  const inFlash = (arm && inCortexCode(arm, clean)) || findXpiBankForRange(chip, clean, clean + 2);
  const type = debug.breakpointPolicy === 'Auto' && (!inFlash || arm?.generic) ? 'HW' : debug.breakpointPolicy;
  if (type !== 'HW' && !debug.breakpoints.some(b=>matchesPoint(b,pc)||matchesPoint(b,clean))) {
    try {
      if (session.gdbServerStatus.running || debug.status === 'running') throw Error('Stop GDB Server and halt before adding Flash breakpoints');
      for (const a of [clean,...extraAddresses]) flashPointRange(chip,a,2,session.xpiFlashOverrides[chip] ?? {});
    } catch (error) { useUiStore.getState().setErrorBanner(String(error)); return; }
  }
  useDebugStore.getState().setBreakpoints((prev) => {
    const exists = prev.find(b => matchesPoint(b, pc) || matchesPoint(b, clean));
    if (exists) {
      if (hwAttached && client) removeBreakpointSlots(client, exists.id, true);
      return prev.filter((b) => b.id !== exists.id);
    }
    const id = `bp-${clean.toString(16)}-${Date.now()}`;
    if (type === 'HW' && hwAttached && client) {
      const slot = telemetryBus.bpHwSlotCounter++;
      telemetryBus.bpHwSlotMap.set(id, slot);
      const extraTokens = breakpointTokens(id, extraAddresses.length);
      const targets = [[clean, slot] as const, ...extraAddresses.map((addr, index) => [addr, extraTokens[index]!] as const)];
      for (const [addr, token] of targets) {
        void client.installBreakpoint(addr, token).catch(err => {
          if (telemetryBus.bpHwSlotMap.get(id) !== slot || client !== telemetryBus.probexClient) return;
          removeBreakpointSlots(client, id, true);
          useDebugStore.getState().setBreakpoints(points => points.filter(b => b.id !== id));
          useUiStore.getState().setErrorBanner(String(err));
        });
      }
    }
    const anchor = resolveBreakpointSymbolAnchor(clean, elf);
    return [
      ...prev,
      {
        id,
        address: clean,
        enabled: true,
        hitCount: 0,
        symbolName: symbolName ?? anchor.symbolName,
        symbolOffset: anchor.symbolOffset,
        sourceLocation: sourceLocation ?? anchor.sourceLocation,
        ...(sourceAnchor && { sourceAnchor, extraAddresses }),
        type,
      },
    ];
  });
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
  const hwAttached = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setBreakpoints((prev) =>
    prev.map((b) => {
      if (b.id !== id || b.unresolved) return b;
      const nextEnabled = !b.enabled;
      if (!managedPoint(b) && hwAttached && client) {
        if (nextEnabled) {
          const slot = telemetryBus.bpHwSlotMap.get(id) ?? telemetryBus.bpHwSlotCounter++;
          telemetryBus.bpHwSlotMap.set(id, slot);
          void client.installBreakpoint(b.address, slot).catch(() => undefined);
          const extras = b.extraAddresses ?? [];
          const extraTokens = breakpointTokens(id, extras.length);
          extras.forEach((addr, index) => {
            void client.installBreakpoint(addr, extraTokens[index]!).catch(() => undefined);
          });
        } else {
          removeBreakpointSlots(client, id, true);
        }
      }
      return { ...b, enabled: nextEnabled };
    })
  );
}

export function setBreakpointCondition(id: string, condition: string): void {
  if (pointsLocked(() => setBreakpointCondition(id, condition))) return;
  const trimmed = condition.trim();
  useDebugStore.getState().setBreakpoints((prev) =>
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
  const c = telemetryBus.probexClient;
  if (c?.nativeSession) void submitSession(c, true).catch(err => useUiStore.getState().setErrorBanner(String(err)));
  useDebugStore.getState().setBreakpoints((prev) => prev.map((bp) => ({ ...bp, hitCount: 0 })));
}

export function deleteBreakpoint(id: string): void {
  if (pointsLocked(() => deleteBreakpoint(id))) return;
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  removeBreakpointSlots(client, id, hwReady);
  useDebugStore.getState().setBreakpoints((prev) => prev.filter((b) => b.id !== id));
}

export function addWatchpoint(addr: number, size: number, access: 'write' | 'read' | 'rw'): void {
  if (dispatchPopoutRpc({ op: 'addWatchpoint', addr, size, access }) || pointsLocked(() => addWatchpoint(addr, size, access))) return;
  const elf = useFirmwareStore.getState().elf;
  const { setErrorBanner } = useUiStore.getState();
  const client0 = telemetryBus.probexClient;
  const caps = deviceCapabilities(
    useSessionStore.getState().selectedChipId,
    client0?.getSession() ?? null,
  );
  if (caps.watchpointSlots === 0) {
    setErrorBanner('当前目标内核不支持 DWT 硬件数据观察点。');
    return;
  }

  useDebugStore.getState().setWatchpoints((prev) => {
    if (prev.length >= caps.watchpointSlots) {
      setErrorBanner(`硬件数据观察点最多支持 ${caps.watchpointSlots} 个比较器槽位。`);
      return prev;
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
      enabled: true,
      label: sym?.name,
      slot,
    };
    const client = legacyPointClient();
    if (client && client.isConnected() && client.getSession()?.activeTransport) {
      void client
        .installWatchpoint(nextWp.address, nextWp.size, nextWp.access, nextWp.slot)
        .catch((err) => {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        });
    }
    appendRttInfo(
      `Watchpoint Slot ${slot} armed @ 0x${nextWp.address.toString(16).padStart(8, '0')} (${size}B ${access.toUpperCase()})`
    );
    return [...prev, nextWp];
  });
}

export function toggleWatchpoint(id: string): void {
  if (pointsLocked(() => toggleWatchpoint(id))) return;
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setWatchpoints((prev) =>
    prev.map((wp) => {
      if (wp.id !== id) return wp;
      const nextEnabled = !wp.enabled;
      if (hwReady && client) {
        if (nextEnabled) {
          void client
            .installWatchpoint(wp.address, wp.size, wp.access, wp.slot)
            .catch(() => undefined);
        } else {
          void client.removeWatchpoint(wp.slot).catch(() => undefined);
        }
      }
      return { ...wp, enabled: nextEnabled };
    })
  );
}

export function deleteWatchpoint(id: string): void {
  if (pointsLocked(() => deleteWatchpoint(id))) return;
  const client = legacyPointClient();
  const hwReady = Boolean(client && client.isConnected() && client.getSession()?.activeTransport);
  useDebugStore.getState().setWatchpoints((prev) => {
    const target = prev.find((w) => w.id === id);
    if (target && hwReady && client) {
      void client.removeWatchpoint(target.slot).catch(() => undefined);
    }
    return prev.filter((w) => w.id !== id);
  });
}
