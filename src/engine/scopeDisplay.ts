// SPDX-License-Identifier: BSD-3-Clause
import type { ScopeChannelDisplay, SignalWaveTriggerConfig, WaveformSample } from '../types/debugger';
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

function matchesEdge(before: number, after: number, trigger: SignalWaveTriggerConfig) {
  return Number.isFinite(before) && Number.isFinite(after) && (trigger.edge === 'falling'
    ? before > trigger.level && after <= trigger.level : before < trigger.level && after >= trigger.level);
}

// Inspect each candidate exactly once, as soon as its post-trigger tail arrives.
// The caller copies the window synchronously before the next sample can overwrite it.
export function armSingleShot(ring: WaveformRingBuffer, size: number, trigger: SignalWaveTriggerConfig,
  capture: (window: ReturnType<typeof resolveSweep>) => void) {
  const baseline = ring.getTotalWritten();
  const pre = Math.floor(size * 0.35);
  const stop = ring.observeSamples(() => {
    const edge = ring.getLength() - size + pre;
    const sequence = ring.getTotalWritten() - size + pre;
    if (ring.getLength() < size || sequence < baseline || !ring.continuous(edge)) return;
    if (!matchesEdge(ring.getValueAt(edge - 1, trigger.channelId), ring.getValueAt(edge, trigger.channelId), trigger)) return;
    const win = resolveSweep(ring, [], size, trigger, [{ id: trigger.channelId }], undefined, sequence);
    stop();
    capture(win);
  });
  return stop;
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
    const read = reader(ring, samples, trigger.channelId);
    if (trigger.mode === 'single') {
      for (let i = Math.max(1, pre, armedAt - base); i <= last; i++) {
        if (matchesEdge(read(i - 1), read(i), trigger) && (ring ? ring.continuous(i) : !samples[i]?.gapBefore)) {
          edge = i;
          break;
        }
      }
    } else {
      for (let i = last; i >= first; i--) {
        if (matchesEdge(read(i - 1), read(i), trigger) && (ring ? ring.continuous(i) : !samples[i]?.gapBefore)) {
          edge = i;
          break;
        }
      }
    }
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

export const aliasLength = 48;
export const unitLength = 16;

export function validScopeBounds(min?: number, max?: number) {
  return (min === undefined || Number.isFinite(min)) && (max === undefined || Number.isFinite(max)) &&
    (min === undefined || max === undefined || (min < max && Number.isFinite(max - min)));
}

// Whitelist only display fields from saved projects and secondary windows.
export function channelDisplay({ alias, unit, yMin, yMax }: ScopeChannelDisplay): ScopeChannelDisplay {
  const valid = validScopeBounds(yMin, yMax);
  return {
    alias: typeof alias === 'string' ? alias.trim().slice(0, aliasLength) || undefined : undefined,
    unit: typeof unit === 'string' ? unit.trim().slice(0, unitLength) || undefined : undefined,
    yMin: valid ? yMin : undefined,
    yMax: valid ? yMax : undefined,
  };
}

export function displayRange(auto: ScopeRange, { yMin, yMax }: ScopeChannelDisplay): ScopeRange {
  if (yMin === undefined && yMax === undefined) return auto;
  const min = yMin ?? auto.min;
  const max = yMax ?? auto.max;
  if (min < max && Number.isFinite(max - min)) return { min, max };
  // If the entire signal is out of view, keep the fixed end and a usable span.
  const anchor = yMin ?? yMax!;
  const span = Math.max(auto.max - auto.min, Math.abs(anchor) * 0.01, 1);
  const other = yMin === undefined ? anchor - span : anchor + span;
  if (!Number.isFinite(other)) return auto;
  return yMin === undefined ? { min: other, max: anchor } : { min: anchor, max: other };
}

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
