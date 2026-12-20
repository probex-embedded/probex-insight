// SPDX-License-Identifier: BSD-3-Clause
import { FlashRun, managedPoint } from '../engine/flashBreakpoints';
import { XpiExecutionUnknown } from '../engine/hpmXpiLoader';
import { matchesPoint } from '../engine/sourceBreakpoints';
import { persistentSerial } from '../engine/attachPreference';
import type { ProbeXSessionClient as Client } from '../engine/probexClient';
import { useDebugStore, useSessionStore } from '../stores';
import { telemetryBus } from '../services/telemetryBus';

const keys = new WeakMap<Client, string>();
const runs = new WeakMap<Client, FlashRun>();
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
  return keys.get(c) ?? '';
}

async function program(c: Client, task: () => Promise<void>) {
  if (c.getSession()?.streaming) await c.stopPeriodicSampling();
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

async function exclusive<T>(c: Client, action: () => Promise<T>) {
  if (busy.has(c)) throw Error('Flash breakpoint operation in progress');
  busy.add(c);
  telemetryBus.controlPending++;
  try { return await action(); }
  finally {
    telemetryBus.controlPending--;
    busy.delete(c);
  }
}

export async function recoverFlashRun(c: Client, serial: string) {
  if (!persistentSerial(serial)) return;
  keys.set(c, FlashRun.key(c.targetId, serial));
  const key = journalKey(c);
  if (!key || typeof localStorage === 'undefined' || !localStorage.getItem(key)) return;
  await exclusive(c, async () => {
    await c.halt();
    await program(c, () => new FlashRun(c, key, {}).restore(true));
  });
}

async function restore(c: Client, run: FlashRun) {
  await run.releaseHardware();
  if (run.software.size) await program(c, () => run.restore());
  runs.delete(c);
}

export async function finishFlashRun(c: Client, halt = false) {
  const run = runs.get(c);
  if (!run) return;
  if (uncertain.has(c)) throw Error("XPI execution unknown. Disconnect and inspect the target before continuing.");
  return exclusive(c, async () => {
    if (halt) await c.halt();
    const [pc, dcsr] = await c.readRv32Registers([0x7b1, 0x7b0]);
    if (pc === undefined || dcsr === undefined) throw Error('Missing breakpoint stop registers');
    const cause = (dcsr >>> 6) & 7;
    const software = cause === 1 && run.software.has(pc);
    if (software || (cause === 2 && useDebugStore.getState().breakpoints.some(b => b.enabled && matchesPoint(b, pc))))
      stopped.set(c, pc);
    await restore(c, run);
    return { pc, cause, software };
  });
}

export function forgetFlashStop(c: Client) { stopped.delete(c); }

export function hasFlashStop(c: Client) { return stopped.has(c); }

// The loader's own EBREAK replaces DCSR.cause. Preserve the actual stop
// across sector restoration and mask just that execute comparator while
// displacing the instruction. Data watchpoints remain active.
export async function stepFromFlashStop<T>(c: Client, execute: () => Promise<T>) {
  const pc = stopped.get(c);
  stopped.delete(c);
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
    if (runs.has(c)) throw Error('Halt to restore previous Flash breakpoints');
    const points = useDebugStore.getState().breakpoints;
    const session = useSessionStore.getState();
    if (session.gdbServerStatus.running) throw Error('Stop GDB Server before using Flash breakpoints');
    const run = new FlashRun(c, journalKey(c), session.xpiFlashOverrides[c.targetId] ?? {});
    await c.readySession();
    const state = await c.pollTargetHalted();
    if (!state.halted || !current()) throw Error('Halt before applying Flash breakpoints');
    if (state.pc !== undefined && state.cause === 2) stopped.set(c, state.pc);
    const previous = stopped.get(c);
    if (previous !== undefined && state.pc === previous && points.some(b => b.enabled && matchesPoint(b, previous))) {
      // The original instruction is back in NOR. Execute it exactly once
      // before re-arming, including when a branch jumps back to itself.
      await stepFromFlashStop(c, () => c.step());
      const [status] = await c.readRv32Registers([0x7b0]);
      if (status === undefined || ((status >>> 6) & 7) !== 4) throw Error('Interrupted breakpoint step');
    }
    if (!current()) throw Error('Breakpoint operation cancelled');
    stopped.delete(c);
    runs.set(c, run);
    try {
      await run.allocate(points);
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
