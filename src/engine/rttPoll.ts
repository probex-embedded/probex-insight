// SPDX-License-Identifier: BSD-3-Clause
import type { NativePoll } from './session/nativePoll';
import type { ProbeXSessionClient } from './probexClient';

export const rttPollPeriods = [50, 100, 200, 500] as const;

type Reader = Pick<ProbeXSessionClient, 'pollRttUp'> & Partial<Pick<ProbeXSessionClient, 'startRttAuto'>>;
// A replacement effect may start while the old channel is still draining.
const pending = new WeakSet<Reader>();

export function createRttPoll(
  client: Reader,
  address: number,
  channel: number,
  current: () => boolean,
  publish: (text: string) => void,
  periodMs?: number,
) {
  const decoder = new TextDecoder();
  let active = true;
  let producer: NativePoll | undefined;
  function release() {
    void producer?.stop().catch(() => undefined);
    producer = undefined;
  }
  const valid = () => active && current();
  return {
    stop() { active = false; release(); },
    async tick() {
      if (!valid()) { release(); return; }
      if (pending.has(client)) return;
      pending.add(client);
      try {
        if (!producer && periodMs && client.startRttAuto) {
          producer = await client.startRttAuto(address, channel, periodMs * 1000, valid);
          if (!valid()) { release(); return; }
        }
        if (producer) {
          const { records, error } = await producer.read();
          for (const [, bytes] of records) {
            if (!valid()) break;
            const text = decoder.decode(Uint8Array.from(bytes), { stream: true });
            if (text) publish(text);
          }
          if (error) release();
          return;
        }
        const text = await client.pollRttUp(address, channel, valid, decoder);
        if (text && valid()) publish(text);
      } catch {
        release();
        // Target startup and transport changes can temporarily invalidate RTT.
      } finally {
        pending.delete(client);
      }
    },
  };
}
