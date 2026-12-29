// SPDX-License-Identifier: BSD-3-Clause
import type { NativePoll, PollResult } from './session/nativePoll';
import type { ProbeXSessionClient } from './probexClient';
import { ProbeXResponseError, ProbeXStatus } from './probexProtocol';

export const rttPollPeriods = [50, 100, 200, 500] as const;
export class RttUnavailable extends Error {}

type Reader = Pick<ProbeXSessionClient, 'pollRttUp'> & Partial<Pick<ProbeXSessionClient, 'startRttAuto'>>;
// A replacement effect may start while the old channel is still draining.
const pending = new WeakSet<Reader>();
const closing = new WeakMap<Reader, Promise<PollResult>>();

export function createRttPoll(
  client: Reader,
  address: number,
  channel: number,
  current: () => boolean,
  publish: (text: string) => void,
  periodMs?: number,
  warn: (message: string) => void = () => {},
  sameOwner = current,
) {
  const decoder = new TextDecoder();
  let active = true;
  let producer: NativePoll | undefined;
  const valid = () => active && current();

  function unavailable(message: string) {
    if (active && sameOwner()) warn(message);
    active = false;
  }

  function consume({ records, error }: PollResult) {
    if (!sameOwner()) {
      const bytes = records.reduce((count, [, data]) => count + data.length, 0);
      if (bytes) warn(`RTT 通道 ${channel} 的会话或内核已切换，跳过旧通道的 ${bytes} 字节。`);
      return;
    }
    for (const [, bytes] of records) {
      const text = decoder.decode(Uint8Array.from(bytes), { stream: true });
      if (text) publish(text);
    }
    if (error && /^RTT read failed: 0x0[129]$/i.test(error))
      unavailable('探针拒绝 RTT 请求，请检查通道、控制块地址和探针固件版本。');
  }

  function release() {
    if (!producer) return;
    const stopped = producer.stop();
    producer = undefined;
    closing.set(client, stopped);
    const done = () => { if (closing.get(client) === stopped) closing.delete(client); };
    void stopped.then(done, done);
  }

  return {
    stop() { active = false; release(); },
    async tick() {
      if (!valid() || producer?.stopping) { release(); return; }
      if (pending.has(client) || closing.has(client)) return;
      pending.add(client);
      try {
        if (!producer && periodMs && client.startRttAuto) {
          producer = await client.startRttAuto(address, channel, periodMs * 1000, valid);
          producer?.onFinalDrain(consume);
          if (!valid() || producer?.stopping) { release(); return; }
        }
        if (producer) {
          const result = await producer.read();
          consume(result);
          if (result.error) release();
          return;
        }
        const text = await client.pollRttUp(address, channel, valid, decoder);
        if (text && valid()) publish(text);
      } catch (error) {
        release();
        if (error instanceof RttUnavailable) unavailable(error.message);
        else if (error instanceof ProbeXResponseError &&
                 [ProbeXStatus.UNSUPPORTED_OPCODE, ProbeXStatus.INVALID_ARGUMENT,
                   ProbeXStatus.LENGTH_MISMATCH].includes(error.frame.aux))
          unavailable(error.message);
        // Target startup and transport changes can temporarily invalidate RTT.
      } finally {
        pending.delete(client);
      }
    },
  };
}
