// SPDX-License-Identifier: BSD-3-Clause
import type { ProbeXSessionClient } from './probexClient';

export const rttPollPeriods = [50, 100, 200, 500] as const;

type Reader = Pick<ProbeXSessionClient, 'pollRttUp'>;
// A replacement effect may start while the old channel is still draining.
const pending = new WeakSet<Reader>();

export function createRttPoll(
  client: Reader,
  address: number,
  channel: number,
  current: () => boolean,
  publish: (text: string) => void,
) {
  const decoder = new TextDecoder();
  let active = true;
  const valid = () => active && current();
  return {
    stop() { active = false; },
    async tick() {
      if (!valid() || pending.has(client)) return;
      pending.add(client);
      try {
        const text = await client.pollRttUp(address, channel, valid, decoder);
        if (text && valid()) publish(text);
      } catch {
        // Target startup and transport changes can temporarily invalidate RTT.
      } finally {
        pending.delete(client);
      }
    },
  };
}
