// SPDX-License-Identifier: BSD-3-Clause
import { CortexFlashRun } from '../engine/cortexFlashPoints';
import { cortexPointProfile } from '../engine/targetProfile';
import { FlashCommitUnknown, flashJournalKey, managedPoint } from '../engine/flashPointShared';
import { FlashRun } from '../engine/flashBreakpoints';
import { XpiExecutionUnknown } from '../engine/hpmXpiLoader';
import { matchesPoint } from '../engine/sourceBreakpoints';
import { persistentSerial } from '../engine/attachPreference';
import type { ProbeXSessionClient as Client } from '../engine/probexClient';
import { useDebugStore, useSessionStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';

const keys = new WeakMap<Client, { chip: string; key: string }>();
type Run = FlashRun | CortexFlashRun;
const runs = new WeakMap<Client, Run>();
const stopped = new WeakMap<Client, number>();
const busy = new WeakSet<Client>();
const uncertain = new WeakSet<Client>();
export const flashUncertain = (c: Client) => uncertain.has(c);
export const hasFlashRun = (c?: Client | null) => !!c && runs.has(c);
export const flashBusy = (c: Client) => busy.has(c);

export function submitSession(client: Client, reset = false) {
  const { breakpoints, watchpoints, snapshot, liveRunningWatch } = useDebugStore.getState();
  return client.configureSession([...breakpoints.filter(b => !managedPoint(b)), ...watchpoints], snapshot.watchVariables, reset, liveRunningWatch);
}

function journalKey(c: Client) {
  const bound = keys.get(c);
  return bound?.chip === c.targetId ? bound.key : '';
}

async function program(c: Client, task: () => Promise<void>) {
  if (c.getSession()?.streaming) await c.stopPeriodicSampling();
  if (cortexPointProfile(c.targetId)) {
    const desktop = c.getSession()?.link === 'tauri-usb';
    if (desktop) await c.programming(true, true);
    try { return await task(); }
    catch (err) {
      if (err instanceof FlashCommitUnknown) {
        uncertain.add(c);
        useDebugStore.getState().setStatus('uncertain');
      }
      throw err;
    } finally { if (desktop) await c.programming(false); }
  }
  const native = c.nativeSession;
  if (native) await c.configureSession([], []);
  try {
    await c.withoutRvTriggers(async () => {
      await c.programming(true);
      try { await task(); }
      catch (err) {
        if (err instanceof XpiExecutionUnknown) uncertain.add(c);
        throw err;
      }
      finally { await c.programming(false); }
    }, () => !uncertain.has(c) && c.isConnected());
  } finally {
    if (native && !uncertain.has(c) && c.isConnected()) await submitSession(c);
  }
}

async function exclusive<T>(c: Client, action: () => Promise<T>, queuedStep = false) {
  if (busy.has(c)) throw Error('Flash breakpoint operation in progress');
  busy.add(c);
  if (!queuedStep) telemetryBus.controlPending++;
  try { return await action(); }
  finally {
    if (!queuedStep) telemetryBus.controlPending--;
    busy.delete(c);
  }
}

// Use the serial bound at attach, never the currently highlighted probe.
export function gdbPointPolicy(client: Client, mode: 'Auto' | 'SW' | 'HW') {
  if (mode === 'HW') return;
  const key = journalKey(client);
  if (!key || localStorage.getItem(key)) throw Error('Flash breakpoint recovery required or missing probe serial');
  const cortex = cortexPointProfile(client.targetId);
  if (!cortex) return { mode, key };
  // The server resolves geometry independently from its bundled catalog.
  const { part, pages, device } = cortex;
  return { mode, key, cortex: device ? { part, pages, device } : { part, pages } };
}

export async function recoverFlashRun(c: Client, serial: string, inspectOnly = false) {
  keys.delete(c);
  if (!persistentSerial(serial)) return;
  const chip = c.targetId;
  const key = flashJournalKey(chip, serial);
  if (typeof localStorage === 'undefined') return;
  const invoke = c.getSession()?.link === 'tauri-usb' && (c.targetId.startsWith('hpm') || cortexPointProfile(chip))
    ? (globalThis as { __TAURI_INTERNALS__?: import('../engine/probeTypes').TauriInternalsLike }).__TAURI_INTERNALS__?.invoke
    : undefined;
  const native = await invoke?.<string | null>('probex_gdb_flash_journal', { key });
  if (c.targetId !== chip) throw Error("Flash breakpoint target changed");
  const local = localStorage.getItem(key);
  if (native == null && local == null) {
    keys.set(c, { chip, key });
    return;
  }
  if (inspectOnly) throw Error('Pending Flash breakpoint recovery. Passive attach cannot restore Flash.');
  if (native != null && local != null) throw Error('Conflicting Flash breakpoint recovery records');
  await exclusive(c, async () => {
    await c.halt();
    const recovery = cortexPointProfile(chip) ? new CortexFlashRun(c, key) : new FlashRun(c, key, {});
    await program(c, () => recovery.restore(true, native ?? undefined));
    if (native != null && invoke) await invoke('probex_gdb_flash_journal', { key, completed: native });
  });
  keys.set(c, { chip, key });
}

async function restore(c: Client, run: Run) {
  await run.releaseHardware();
  if (run.software.size) {
    try { await program(c, () => run.restore()); }
    catch (error) {
      if (run instanceof CortexFlashRun) {
        uncertain.add(c);
        useDebugStore.getState().setStatus('uncertain');
      }
      throw error;
    }
  }
  runs.delete(c);
}

export async function finishFlashRun(c: Client, halt = false, retain = false) {
  const run = runs.get(c);
  if (!run) return;
  if (uncertain.has(c)) throw Error("Flash execution unknown. Disconnect and inspect the target before continuing.");
  return exclusive(c, async () => {
    if (halt) await c.halt();
    if (run instanceof CortexFlashRun) {
      const { halted, pc, dfsr } = await c.pollTargetHalted();
      if (!halted || pc === undefined || dfsr === undefined) throw Error('Missing Cortex halt state');
      const hit = !run.stepped && (dfsr & 31) === 2;
      const software = hit && run.software.has(pc);
      if (hit && useDebugStore.getState().breakpoints.some(b => b.enabled && matchesPoint(b,pc))) stopped.set(c,pc);
      if (!retain || halt || !hit || !await run.park(pc)) await restore(c,run);
      return { pc, cause: hit ? 2 : 0, software };
    }
    const [pc, dcsr] = await c.readRv32Registers([0x7b1, 0x7b0]);
    if (pc === undefined || dcsr === undefined) throw Error('Missing breakpoint stop registers');
    const cause = (dcsr >>> 6) & 7;
    const software = !run.stepped && cause === 1 && run.software.has(pc);
    if (software || (cause === 2 && useDebugStore.getState().breakpoints.some(b => b.enabled && matchesPoint(b, pc))))
      stopped.set(c, pc);
    if (!retain || halt || !software || !await run.park(pc)) await restore(c, run);
    return { pc, cause, software };
  });
}

export function forgetFlashStop(c: Client) { stopped.delete(c); }

export function parkedFlash(c: Client) { return !!runs.get(c)?.parked; }

// A held patch must be restored before changing the owner of the target.
export async function releaseParked(c: Client) {
  const epoch = telemetryBus.controlEpoch;
  if (telemetryBus.controlPending || telemetryBus.executingStep || useDebugStore.getState().status !== 'halted')
    throw Error('Wait for a stable halt before restoring Flash');
  await finishFlashRun(c);
  if (c !== telemetryBus.probexClient || epoch !== telemetryBus.controlEpoch || !c.isConnected())
    throw Error('Debug session changed during Flash recovery');
}
export function hasFlashStop(c: Client) { return stopped.has(c) || parkedFlash(c); }

async function displace(c: Client, run: Run, current: () => boolean, stop?: Awaited<ReturnType<Client["pollTargetHalted"]>>) {
  const pc = stopped.get(c);
  if (pc === undefined || !run.matches(useDebugStore.getState().breakpoints,
    useSessionStore.getState().xpiFlashOverrides[c.targetId] ?? {})) return;
  try {
    const next = run instanceof CortexFlashRun && cortexPointProfile(c.targetId)?.generic
      ? await run.stepFlash(pc, current, task => program(c, task), stop)
      : await run.displace(pc, current);
    if (next !== undefined) stopped.delete(c);
    return next;
  } catch (error) {
    if (error instanceof FlashCommitUnknown) {
      uncertain.add(c);
      useDebugStore.getState().setStatus('uncertain');
    }
    throw error;
  }
}

// The step queue already owns execution. Its freshness guard requires no
// extra controlPending reservation inside this operation.
export async function stepParkedFlash(c: Client, current: () => boolean) {
  const run = runs.get(c);
  if (!run?.parked || run.stepped) return;
  if (uncertain.has(c)) throw Error('Reconnect before stepping');
  return exclusive(c, () => displace(c, run, current), true);
}

// The loader's own EBREAK replaces DCSR.cause. Preserve the actual stop
// across sector restoration and mask just that execute comparator while
// displacing the instruction. Data watchpoints remain active.
export async function stepFromFlashStop<T>(c: Client, execute: () => Promise<T>) {
  if (uncertain.has(c)) throw Error('Reconnect before stepping');
  if (parkedFlash(c)) await finishFlashRun(c);
  const pc = stopped.get(c);
  stopped.delete(c);
  if (cortexPointProfile(c.targetId)) return execute();
  const { breakpoints, watchpoints, snapshot, liveRunningWatch } = useDebugStore.getState();
  const hardware = breakpoints.filter(b => !managedPoint(b));
  if (pc === undefined || !hardware.some(b => b.enabled && matchesPoint(b, pc))) return execute();
  const native = c.nativeSession;
  if (native) {
    const remaining = hardware.flatMap(b => {
      const addresses = [b.address, ...b.extraAddresses ?? []].filter(a => a !== pc);
      return addresses.length ? [{ ...b, address: addresses[0]!, extraAddresses: addresses.slice(1) }] : [];
    });
    await c.configureSession([...remaining, ...watchpoints], snapshot.watchVariables, false, liveRunningWatch);
  }
  try {
    return await c.withoutRvTriggers(execute, () => c.isConnected(), pc);
  } finally {
    if (native && c.isConnected()) await submitSession(c);
  }
}

export function resumeFlashRun(c: Client, current: () => boolean) {
  return exclusive(c, async () => {
    const held = runs.get(c);
    if (uncertain.has(c)) throw Error('Reconnect before continuing');
    if (held && !held.parked) throw Error('Halt to restore previous Flash breakpoints');
    const points = useDebugStore.getState().breakpoints;
    const session = useSessionStore.getState();
    if (session.gdbServerStatus.running) throw Error('Stop GDB Server before using Flash breakpoints');
    const arm = cortexPointProfile(c.targetId);
    const run = arm ? new CortexFlashRun(c, journalKey(c)) : new FlashRun(c, journalKey(c), session.xpiFlashOverrides[c.targetId] ?? {});
    await c.readySession();
    const state = await c.pollTargetHalted();
    if (!state.halted || !current()) throw Error('Halt before applying Flash breakpoints');
    if (held) {
      const valid = () => current() && points === useDebugStore.getState().breakpoints;
      if (held.matches(points, session.xpiFlashOverrides[c.targetId] ?? {}) &&
          (held.stepped || (state.pc === stopped.get(c) && await displace(c, held, valid, state) !== undefined))) {
        try {
          await held.continuePatched(valid);
        } catch (error) {
          if (!held.parked && c.isConnected()) {
            await c.halt();
            await restore(c, held);
          }
          throw error;
        }
        return;
      }
      await restore(c, held);
    }
    if (state.pc !== undefined && state.cause === 2) stopped.set(c, state.pc);
    const previous = stopped.get(c);
    if (previous !== undefined && state.pc === previous && points.some(b => b.enabled && matchesPoint(b, previous))) {
      // The original instruction is back in NOR. Execute it exactly once
      // before re-arming, including when a branch jumps back to itself.
      let status: number | undefined;
      let dispatched = false;
      try {
        await stepFromFlashStop(c, () => {
          dispatched = true;
          return c.step();
        });
        if (arm) {
          const after = await c.pollTargetHalted();
          if (!after.halted || (after.dfsr! & 31) !== 1) throw Error('Interrupted Thumb step');
        } else [status] = await c.readRv32Registers([0x7b0]);
      } catch (error) {
        if (dispatched) {
          uncertain.add(c);
          useDebugStore.getState().setStatus('uncertain');
        }
        throw error;
      }
      if (!arm && (status === undefined || ((status >>> 6) & 7) !== 4)) throw Error('Interrupted breakpoint step');
    }
    if (!current()) throw Error('Breakpoint operation cancelled');
    stopped.delete(c);
    runs.set(c, run);
    try {
      if (run instanceof CortexFlashRun) {
        await run.allocate(points, addresses => current() && window.confirm(
          `Hardware breakpoints are full. Allow Flash erase and reprogramming in the sectors containing these addresses? Automatic breakpoints may move between these sectors.\n${addresses.map(a => '0x' + a.toString(16)).join(', ')}`
        ));
      } else await run.allocate(points);
      if (run.software.size) await program(c, () => run.arm());
      if (!current() || points !== useDebugStore.getState().breakpoints) throw Error('Breakpoint configuration changed');
      await c.resume(current);
    } catch (error) {
      if (!uncertain.has(c) && c.isConnected()) {
        await c.halt();
        await restore(c, run);
      }
      throw error;
    }
  });
}
