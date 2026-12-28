// SPDX-License-Identifier: BSD-3-Clause
import { parseSwoRates, planSwo, type SwoRates } from '../swoPlan';
import type { SwoTarget } from '../swoTarget';
import { ProbeXArmOp, ProbeXFlags, ProbeXResponseError, ProbeXStatus, ProbeXTunnel } from './frame';

// The browser and Tauri frame transports share the same ARM 0x11 contract.
export interface SwoRecording {
  baud: number;
  total: number;
  data: Uint8Array<ArrayBuffer>;
  swd?: { bytes: number; mbps: number; address: number; snapshot: Uint8Array<ArrayBuffer> };
  targetRestored?: boolean;
  traceRetained?: boolean;
}
enum Op { Caps, Start, Read, Status, Stop, Release, Rates }
const CAPS_HAS_RATES = 0x80;
type Exchange = (request: Uint8Array) => Promise<Uint8Array>;

export interface SwoCapabilities {
  max_baud: number;
  rates?: SwoRates;
}

// A lost START or RELEASE acknowledgement leaves ownership of the shared pin unknown.
export class SwoOwnershipError extends Error {}
export class SwoRestoreError extends Error {}

export function swoErrorText(error: unknown) {
  try { return String(error); }
  catch { return 'Unprintable SWO error'; }
}

function refusedStart(error: unknown) {
  if (!(error instanceof ProbeXResponseError)) return false;
  const { tunnelId, opcode, flags, payload, aux } = error.frame;
  return tunnelId === ProbeXTunnel.ArmCoreSight && opcode === ProbeXArmOp.SWO &&
    flags === ProbeXFlags.RESP_ERROR && !payload.length && [
      ProbeXStatus.UNSUPPORTED_OPCODE, ProbeXStatus.UNAVAILABLE, ProbeXStatus.INVALID_ARGUMENT,
      ProbeXStatus.NOT_CONFIGURED, ProbeXStatus.RESOURCE_CONFLICT,
    ].includes(aux);
}

async function command(exchange: Exchange, op: Exclude<Op, Op.Rates>, arg = 0) {
  const request = new Uint8Array(5);
  request[0] = op;
  new DataView(request.buffer).setUint32(1, arg, true);
  const bytes = await exchange(request);
  if (bytes.length < 24 || bytes[0] !== 1 || bytes[1] !== op) throw Error('Invalid SWO header');
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const word = (at: number) => view.getUint32(at, true);
  const id = word(4), baud = word(8), offset = word(12), remaining = word(16), capacity = word(20);
  const data = bytes.subarray(24), flags = bytes[2]!, state = bytes[3]!;
  if (state > 2 || !capacity || remaining + data.length > capacity || data.length > 4096 ||
      (op !== Op.Read && data.length) || (op === Op.Start && (!id || state !== 1)) ||
      (op >= Op.Read && id !== arg) || (op === Op.Release && state !== 0))
    throw Error('Invalid SWO response or capture ID');
  return { id, baud, state, offset, remaining, capacity, flags, data };
}

export const MIN_SWO_BAUD = 10_000;

async function idleCaps(exchange: Exchange) {
  const caps = await command(exchange, Op.Caps);
  if (caps.state) throw Error('SWO busy');
  if (caps.baud < MIN_SWO_BAUD) throw Error('Invalid SWO baud limit');
  return caps;
}

// Only the CAPS flag enables RATES. An advertised query must succeed, even if
// a previous capture on the same link returned a usable rate table.
async function readRates(exchange: Exchange, caps: { baud: number; flags: number }): Promise<SwoCapabilities> {
  const max_baud = caps.baud;
  if (!(caps.flags & CAPS_HAS_RATES)) return { max_baud };
  const bytes = await exchange(Uint8Array.of(Op.Rates, 0, 0, 0, 0));
  return { max_baud, rates: await parseSwoRates(bytes, max_baud) };
}

export async function readSwoCapabilities(exchange: Exchange) {
  return readRates(exchange, await idleCaps(exchange));
}

export function swoBaudSupported({ max_baud, rates }: SwoCapabilities, baud: number): boolean {
  if (!Number.isInteger(baud) || baud < MIN_SWO_BAUD || baud > max_baud) return false;
  if (!rates) return true;
  return (baud >= rates.min_baud && baud <= rates.continuous_max_baud) || rates.discrete_bauds.includes(baud);
}

export function swoBaudPresets(caps: SwoCapabilities): number[] {
  const { max_baud, rates } = caps;
  const presets = [115_200, 500_000, 1_000_000, 2_000_000, 4_000_000, 8_000_000, max_baud];
  if (rates) presets.push(rates.min_baud, rates.continuous_max_baud, ...rates.discrete_bauds);
  return [...new Set(presets)].filter(rate => swoBaudSupported(caps, rate)).sort((a, b) => a - b);
}

// Stream every verified chunk. The in-memory download retains only the newest MiB.
export type SwoSink = (data: Uint8Array, total: number) => void | Promise<void>;
export async function captureSwo(
  exchange: Exchange, baud: number, ms: number, stop: () => boolean, receive?: SwoSink, target?: SwoTarget,
): Promise<SwoRecording> {
  if (!Number.isInteger(baud) || baud < MIN_SWO_BAUD || baud > 0xffff_ffff ||
      !Number.isSafeInteger(ms) || ms < 0)
    throw Error('Invalid SWO baud or duration');
  // Match backend START ordering. A request above CAPS needs no RATES exchange.
  const caps = await idleCaps(exchange);
  const request = { requested_baud: baud, max_baud: caps.baud };
  await planSwo(request);
  const capabilities = await readRates(exchange, caps);
  if (!swoBaudSupported(capabilities, baud)) throw Error('SWO baud not supported by this probe: ' + baud);
  if (target) await target.preflight(baud, capabilities);
  if (stop()) throw Error('SWO cancelled');
  const start = await command(exchange, Op.Start, baud).catch((error: unknown) => {
    if (refusedStart(error)) throw error;
    throw new SwoOwnershipError('SWO START unconfirmed, reconnect before continuing', { cause: error });
  });
  const { id } = start;
  const send = (op: Op.Read | Op.Stop | Op.Release) => command(exchange, op, id);
  let offset = 0;
  const check = (reply: typeof start, state: number) => {
    if (reply.flags) throw Error('SWO gap, framing or DMA error (flags ' + reply.flags + ')');
    if (reply.offset !== (offset >>> 0) || reply.state !== state || reply.baud !== start.baud || reply.capacity !== start.capacity)
      throw Error('SWO capture discontinuity');
  };
  let restored = false;
  let restoreFailure: { error: unknown } | undefined;
  const restore = async () => {
    if (!target || restored) return;
    restored = true;
    try { await target.restore(); }
    catch (error) { restoreFailure = { error }; }
  };
  const collect = async () => {
    check(start, 1);
    if (target) await target.enable(start.baud, caps.baud, stop);
    else await planSwo({ ...request, actual_baud: start.baud });
    const deadline = ms ? performance.now() + ms : Infinity;
    let nextCheck = performance.now() + 1000;
    const buffer = new Uint8Array(1024 * 1024);
    let tail: number | undefined;
    while (tail !== 0) {
      if (tail === undefined && (stop() || performance.now() >= deadline)) {
        // Quiesce the producer while the receiver can still collect the tail.
        if (target) {
          await target.verifyCapture();
          await restore();
        }
        const frozen = await send(Op.Stop);
        check(frozen, 2);
        tail = frozen.remaining;
        continue;
      }
      if (target && tail === undefined && performance.now() >= nextCheck) {
        await target.verifyCapture();
        nextCheck = performance.now() + 1000;
      }
      const reply = await send(Op.Read);
      check(reply, tail === undefined ? 1 : 2);
      const n = reply.data.length;
      if ((!n && (reply.remaining || tail !== undefined)) || (tail !== undefined && tail !== n + reply.remaining))
        throw Error('Invalid SWO drain count');
      if (n) {
        const pos = offset % buffer.length;
        const first = Math.min(n, buffer.length - pos);
        buffer.set(reply.data.subarray(0, first), pos);
        buffer.set(reply.data.subarray(first), 0);
        offset += n;
      }
      await receive?.(reply.data, offset);
      if (tail !== undefined) tail = reply.remaining;
      else if (!n) await new Promise(resolve => setTimeout(resolve, 1));
    }
    const data = new Uint8Array(Math.min(offset, buffer.length));
    const pos = offset > buffer.length ? offset % buffer.length : 0;
    data.set(buffer.subarray(pos, pos + data.length));
    data.set(buffer.subarray(0, pos), data.length - pos);
    return { baud: start.baud, total: offset, data };
  };
  // Release before formatting any thrown value from an external sink. Even
  // rejection without a reason must count as a failure.
  let recording: SwoRecording | undefined, failure: unknown;
  try { recording = await collect(); }
  catch (error) { failure = error; }
  if (target) await restore();
  let releaseFailure: { error: unknown } | undefined;
  try { await send(Op.Release); }
  catch (error) { releaseFailure = { error }; }
  const errors = recording ? [] : [failure];
  if (restoreFailure) errors.push(restoreFailure.error);
  const reason = recording ? '' : swoErrorText(failure) + '. ';
  let status = '';
  if (restoreFailure) {
    status = 'SWO target restore failed: ' + swoErrorText(restoreFailure.error) + '. ' + target!.gateStatus + ' ';
  } else if (target) {
    status = target.traceRetained ? 'SWO fields restored, shared TRCENA retained. ' :
      target.touched ? 'SWO target restored. ' : 'SWO target unchanged. ';
  }
  if (releaseFailure) {
    const { error } = releaseFailure;
    const cause = errors.length ? new AggregateError([...errors, error]) : error;
    throw new SwoOwnershipError(reason + status + 'SWO RELEASE unconfirmed: ' +
      swoErrorText(error) + '. Reconnect before continuing.', { cause });
  }
  if (restoreFailure)
    throw new SwoRestoreError(reason + status + 'Receiver released. Check target before reconnecting.', { cause: new AggregateError(errors) });
  if (!recording) {
    if (target) throw Error(reason + status + 'Receiver released.', { cause: failure });
    throw failure;
  }
  return target ? { ...recording, targetRestored: true, traceRetained: target.traceRetained } : recording;
}
