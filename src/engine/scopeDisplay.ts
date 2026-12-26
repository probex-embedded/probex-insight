// SPDX-License-Identifier: BSD-3-Clause
import type { SignalWaveTriggerConfig, WaveformSample } from '../types/debugger';
import type { WaveformRingBuffer } from './waveformRingBuffer';

type ReadValue = (i: number) => number;
type SyncLevel = { channelId: string; level: number };

// Keep ring reads column-oriented. Triggering never materializes sample objects.
function reader(ring: WaveformRingBuffer | undefined, samples: WaveformSample[], id: string): ReadValue {
  if (!ring) return i => samples[i]!.values[id] ?? NaN;
  const data = ring.getChannelArray(id);
  const start = ring.getStartSlot();
  return i => data?.[(start + i) % ring.capacity] ?? NaN;
}

// Search backwards for the newest edge with a complete pre/post-trigger window.
// Automatic sync requires a low excursion before the crossing to reject chatter.
function crossing(read: ReadValue, first: number, last: number, level: number, falling: boolean, hysteresis = 0) {
  let next = read(last);
  let candidate = -1;
  for (let i = last; i >= first; i--) {
    const prev = read(i - 1);
    if (!Number.isFinite(prev) || !Number.isFinite(next)) {
      candidate = -1;
    } else {
      if (falling ? prev > level && next <= level : prev < level && next >= level) {
        if (!hysteresis) return i;
        candidate = i;
      }
      if (candidate >= 0 && prev <= level - hysteresis) return candidate;
    }
    next = prev;
  }
  return -1;
}

export function resolveSweep(
  ring: WaveformRingBuffer | undefined,
  samples: WaveformSample[],
  size: number,
  trigger: SignalWaveTriggerConfig | undefined,
  autoChannels: readonly { id: string }[],
  previous?: SyncLevel,
  armedAt = 0,
) {
  const count = ring?.getLength() ?? samples.length;
  const length = Math.min(count, size);
  const manual = trigger && trigger.mode !== 'off';
  const pre = Math.floor(size * 0.35);
  const first = Math.max(1, pre, count - size * 2);
  const last = count - size + pre;
  let edge = -1;
  let sync: SyncLevel | undefined;
  if (first <= last && manual) {
    const base = (ring?.getTotalWritten() ?? count) - count;
    const min = trigger.mode === 'single' ? Math.max(first, armedAt - base) : first;
    edge = crossing(reader(ring, samples, trigger.channelId), min, last, trigger.level, trigger.edge === 'falling');
  } else if (first <= last) {
    for (const { id } of autoChannels) {
      const read = reader(ring, samples, id);
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = Math.max(0, count - 2 * size); i < count; i++) {
        const value = read(i);
        if (!Number.isFinite(value)) continue;
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
      if (!(hi > lo)) continue;
      const mid = lo + (hi - lo) / 2;
      const level = previous?.channelId === id && Math.abs(previous.level - mid) < (hi - lo) * 0.1
        ? previous.level : mid;
      edge = crossing(read, first, last, level, false, (hi - lo) * 0.05);
      if (edge >= 0) {
        sync = { channelId: id, level };
        break;
      }
    }
  }
  // A crossing normally falls between samples. Move the display by that
  // fraction of a sample, leaving measurement and export indices untouched.
  const source = manual ? trigger : sync;
  let sampleOffset = 0;
  if (source && edge >= 0 && autoChannels.length) {
    const read = reader(ring, samples, source.channelId);
    const after = read(edge);
    sampleOffset = (after - source.level) / (after - read(edge - 1));
  }
  return {
    sampleOffset,
    displayLength: autoChannels.length ? size : length,
    startLogical: edge >= 0 ? edge - pre : count - length,
    length,
    triggerIdxInWindow: edge >= 0 ? pre : -1,
    trigState: edge >= 0 ? 'triggered' as const : manual ? 'armed' as const : 'free' as const,
    sync,
  };
}

export type ScopeRange = { min: number; max: number; shrinkSince?: number };

// Hold the padded scale through small fluctuations. Show outliers immediately,
// but wait for a sustained smaller signal before zooming back in.
export function scopeRange(min: number, max: number, now: number, previous?: ScopeRange): ScopeRange {
  const span = max - min;
  const pad = span < 1e-4 ? 1 : span * 0.12;
  if (previous && min >= previous.min && max <= previous.max) {
    if ((span + 2 * pad) >= (previous.max - previous.min) * 0.6) {
      return { min: previous.min, max: previous.max };
    }
    const shrinkSince = previous.shrinkSince ?? now;
    if (now - shrinkSince < 1000) return { ...previous, shrinkSince };
  }
  return { min: min - pad, max: max + pad };
}
