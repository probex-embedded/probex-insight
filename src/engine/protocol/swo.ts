// SPDX-License-Identifier: BSD-3-Clause
import { planSwo } from '../swoPlan';
import { ProbeXArmOp, ProbeXFlags, ProbeXResponseError, ProbeXStatus, ProbeXTunnel } from './frame';

// The browser and Tauri frame transports share the same ARM 0x11 contract.
export interface SwoRecording { baud: number; total: number; data: Uint8Array<ArrayBuffer> }
enum Op { Caps, Start, Read, Status, Stop, Release }
type Exchange = (request: Uint8Array) => Promise<Uint8Array>;

// A lost START or RELEASE acknowledgement leaves ownership of the shared pin unknown.
export class SwoOwnershipError extends Error {}

function refusedStart(error: unknown) {
  if (!(error instanceof ProbeXResponseError)) return false;
  const { tunnelId, opcode, flags, payload, aux } = error.frame;
  return tunnelId === ProbeXTunnel.ArmCoreSight && opcode === ProbeXArmOp.SWO &&
    flags === ProbeXFlags.RESP_ERROR && !payload.length && [
      ProbeXStatus.UNSUPPORTED_OPCODE, ProbeXStatus.UNAVAILABLE, ProbeXStatus.INVALID_ARGUMENT,
      ProbeXStatus.NOT_CONFIGURED, ProbeXStatus.RESOURCE_CONFLICT,
    ].includes(aux);
}

async function command(exchange: Exchange, op: Op, arg = 0) {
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

// V1 CAPS reports a ceiling. Only START confirms an individual clock divisor.
export async function readSwoBaudLimit(exchange: Exchange): Promise<number> {
  const caps = await command(exchange, Op.Caps);
  if (caps.state) throw Error('SWO busy');
  if (caps.baud < MIN_SWO_BAUD) throw Error('Invalid SWO baud limit');
  return caps.baud;
}

export function swoBaudPresets(max: number): number[] {
  const rates = [115_200, 500_000, 1_000_000, 2_000_000, 4_000_000, 8_000_000];
  return [...rates.filter(rate => rate < max), max];
}

// Stream every verified chunk. The in-memory download retains only the newest MiB.
export type SwoSink = (data: Uint8Array, total: number) => void | Promise<void>;
export async function captureSwo(exchange: Exchange, baud: number, ms: number, stop: () => boolean, receive?: SwoSink): Promise<SwoRecording> {
  if (!Number.isInteger(baud) || baud < MIN_SWO_BAUD || baud > 0xffff_ffff ||
      !Number.isSafeInteger(ms) || ms < 0)
    throw Error('Invalid SWO baud or duration');
  const max = await readSwoBaudLimit(exchange);
  const request = { requested_baud: baud, max_baud: max };
  await planSwo(request);
  if (stop()) throw Error('SWO cancelled');
  const start = await command(exchange, Op.Start, baud).catch((error: unknown) => {
    if (refusedStart(error)) throw error;
    throw new SwoOwnershipError('SWO START unconfirmed, reconnect before continuing', { cause: error });
  });
  const { id } = start;
  const send = (op: Op) => command(exchange, op, id);
  let offset = 0;
  const check = (reply: typeof start, state: number) => {
    if (reply.flags) throw Error('SWO gap, framing or DMA error (flags ' + reply.flags + ')');
    if (reply.offset !== (offset >>> 0) || reply.state !== state || reply.baud !== start.baud || reply.capacity !== start.capacity)
      throw Error('SWO capture discontinuity');
  };
  let failure: unknown;
  try {
    check(start, 1);
    await planSwo({ ...request, actual_baud: start.baud });
    const deadline = ms ? performance.now() + ms : Infinity;
    const buffer = new Uint8Array(1024 * 1024);
    let tail: number | undefined;
    while (tail !== 0) {
      if (tail === undefined && (stop() || performance.now() >= deadline)) {
        const frozen = await send(Op.Stop);
        check(frozen, 2);
        tail = frozen.remaining;
        continue;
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
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await send(Op.Release).catch((error: unknown) => {
      const reason = failure === undefined ? '' : String(failure) + '. ';
      const cause = failure === undefined ? error : new AggregateError([failure, error]);
      throw new SwoOwnershipError(reason + 'SWO RELEASE unconfirmed, reconnect before continuing', { cause });
    });
  }
}
