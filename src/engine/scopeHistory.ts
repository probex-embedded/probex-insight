// SPDX-License-Identifier: BSD-3-Clause
import type { WaveformSample } from '../types/debugger';

export const HISTORY_MS = 10_000;
const PAGE = 4096;

// Pages are append-only. A frozen window pins its pages and end index without
// materializing up to three million JS objects or stopping the acquisition.
interface Page {
  start: number;
  count: number;
  times: Float64Array;
  cycles: Float64Array;
  channels: Map<string, Float64Array>;
  irqs: Map<number, string>;
  gaps?: Set<number>;
}

export interface HistoryUpdate {
  reset: boolean;
  first: number;
  gapMs: number;
  pages: Page[];
}

export class ScopeHistory {
  private pages: Page[] = [];
  private gapMs = Infinity;
  generation = 0;
  written = 0;

  clear(periodUs?: number) {
    this.generation++;
    this.written = 0;
    this.pages = [];
    if (periodUs) this.gapMs = 3 * periodUs / 1000;
  }

  push(time: number, cycle: number, values: Record<string, number>, irq?: string, gap = false) {
    if (!Number.isFinite(time)) return;
    let tail = this.pages.at(-1);
    if (tail && time < tail.times[tail.count - 1]!) {
      this.clear();
      tail = undefined;
    }
    if (!tail || tail.count === PAGE) {
      tail = { start: this.written, count: 0, times: new Float64Array(PAGE), cycles: new Float64Array(PAGE),
        channels: new Map(), irqs: new Map() };
      this.pages.push(tail);
    }
    const i = tail.count++;
    tail.times[i] = time;
    tail.cycles[i] = cycle;
    if (irq) tail.irqs.set(i, irq);
    if (gap) (tail.gaps ??= new Set()).add(i);
    for (const id in values) {
      let lane = tail.channels.get(id);
      if (!lane) {
        lane = new Float64Array(PAGE).fill(NaN);
        tail.channels.set(id, lane);
      }
      lane[i] = values[id]!;
    }
    this.written++;
    // Also bound memory if a broken probe stops advancing its clock. The
    // fastest supported 300 kHz grid needs 3,000,001 samples including endpoints.
    while (this.pages.length > 1 && (this.pages[0]!.times[PAGE - 1]! < time - HISTORY_MS ||
      this.pages.length > Math.ceil(HISTORY_MS * 300 / PAGE) + 1)) this.pages.shift();
  }

  window() {
    return new HistoryWindow(this.pages.slice(), this.gapMs);
  }

  // Structured clone copies typed columns. Re-send only the incomplete page
  // plus any newer pages, so a popout never relies on the 400-row stats tail.
  update(after?: number): HistoryUpdate {
    const first = this.pages[0]?.start ?? 0;
    const pages = this.pages.filter(p => after === undefined || p.start + p.count > after);
    return { reset: after === undefined, first, gapMs: this.gapMs, pages };
  }

  apply(update: HistoryUpdate) {
    if (update.reset) this.clear();
    const from = update.pages[0]?.start ?? Infinity;
    this.pages = this.pages.filter(p => p.start >= update.first && p.start < from).concat(update.pages);
    const last = this.pages.at(-1);
    this.written = last ? last.start + last.count : 0;
    this.gapMs = update.gapMs;
  }
}

export type TracePoint = { time: number; value: number; breakBefore: boolean };
// Each canvas has its own resolution. Keys expire with the underlying raw pages.
export type TraceCache = WeakMap<Float64Array, { bucketMs: number; points: TracePoint[] }>;
type Totals = { min: number; max: number; sum: number; count: number };
const totals = new WeakMap<Float64Array, Totals>();

function measure(values: Float64Array, start: number, end: number): Totals {
  const complete = !start && end === PAGE;
  const cached = complete && totals.get(values);
  if (cached) return cached;
  const result = { min: Infinity, max: -Infinity, sum: 0, count: 0 };
  for (let i = start; i < end; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) continue;
    result.min = Math.min(result.min, v);
    result.max = Math.max(result.max, v);
    result.sum += v;
    result.count++;
  }
  if (complete) totals.set(values, result);
  return result;
}

// Anchor buckets to the page so scrolling only shifts the X transform.
// Never combine samples across a gap, even inside one physical pixel.
function project(page: Page, values: Float64Array, start: number, end: number, gapMs: number, bucketMs: number, gap: boolean) {
  const times = page.times;
  const points: TracePoint[] = [];
  for (let i = start; i < end;) {
    if (!Number.isFinite(values[i])) { gap = true; i++; continue; }
    if (page.gaps?.has(i) || (i > start && times[i]! - times[i - 1]! > gapMs)) gap = true;
    let low = i, high = i, j = i + 1;
    const limit = times[i]! + bucketMs;
    while (j < end && !page.gaps?.has(j) && times[j]! < limit && times[j]! - times[j - 1]! <= gapMs && Number.isFinite(values[j])) {
      if (values[j]! < values[low]!) low = j;
      if (values[j]! > values[high]!) high = j;
      j++;
    }
    let prior = -1;
    for (const k of [i, Math.min(low, high), Math.max(low, high), j - 1]) {
      if (k === prior) continue;
      points.push({ time: times[k]!, value: values[k]!, breakBefore: gap });
      gap = false;
      prior = k;
    }
    i = j;
  }
  return points;
}

export class HistoryWindow {
  private readonly offset: number;
  readonly length: number;
  readonly startMs: number;
  readonly endMs: number;

  constructor(private readonly pages: Page[], readonly gapMs: number) {
    const last = pages.at(-1);
    this.endMs = last ? last.times[last.count - 1]! : 0;
    const first = pages[0];
    let offset = 0;
    let hi = first?.count ?? 0;
    while (offset < hi) {
      const mid = (offset + hi) >>> 1;
      if (first!.times[mid]! < this.endMs - HISTORY_MS) offset = mid + 1;
      else hi = mid;
    }
    this.offset = offset;
    this.length = last ? (pages.length - 1) * PAGE + last.count - offset : 0;
    this.startMs = this.length ? this.timeAt(0) : 0;
  }

  timeAt(i: number) {
    const n = this.offset + i;
    return this.pages[Math.floor(n / PAGE)]!.times[n % PAGE]!;
  }

  at(i: number): WaveformSample {
    const n = this.offset + i;
    const page = this.pages[Math.floor(n / PAGE)]!;
    const slot = n % PAGE;
    const values: Record<string, number> = {};
    for (const [id, lane] of page.channels) if (Number.isFinite(lane[slot])) values[id] = lane[slot]!;
    return { timestampMs: page.times[slot]!, cycle: page.cycles[slot]!, values, irqEvent: page.irqs.get(slot) };
  }

  nearest(fraction: number) {
    const time = this.startMs + fraction * (this.endMs - this.startMs);
    let lo = 0, hi = this.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timeAt(mid) < time) lo = mid + 1;
      else hi = mid;
    }
    return lo && time - this.timeAt(lo - 1) < this.timeAt(lo) - time ? lo - 1 : lo;
  }

  *samples() {
    for (let i = 0; i < this.length; i++) yield this.at(i);
  }

  stats(id: string) {
    let min = Infinity, max = -Infinity, sum = 0, count = 0;
    this.pages.forEach((page, i) => {
      const lane = page.channels.get(id);
      if (!lane) return;
      const part = measure(lane, i ? 0 : this.offset, Math.min(PAGE, this.offset + this.length - i * PAGE));
      min = Math.min(min, part.min);
      max = Math.max(max, part.max);
      sum += part.sum;
      count += part.count;
    });
    return count ? { min, max, avg: sum / count } : undefined;
  }

  trace(id: string, pixels: number, cache: TraceCache = new WeakMap()) {
    // Quantize the span while filling the window. This avoids re-projecting
    // millions of points on every frame as the right edge advances.
    const span = Math.max(1, this.endMs - this.startMs);
    const level = Math.max(0, Math.round(Math.log2(HISTORY_MS / span)));
    const bucketMs = HISTORY_MS / (2 ** level * Math.max(1, pixels));
    return this.pages.map((page, i) => {
      const lane = page.channels.get(id);
      if (!lane) return [];
      const start = i ? 0 : this.offset;
      const end = Math.min(PAGE, this.offset + this.length - i * PAGE);
      const full = !start && end === PAGE;
      const cached = full && cache.get(lane);
      if (cached && cached.bucketMs === bucketMs) return cached.points;
      const gap = i > 0 && !Number.isFinite(this.pages[i - 1]!.channels.get(id)?.[PAGE - 1]);
      const points = project(page, lane, start, end, this.gapMs, bucketMs, gap);
      if (full) cache.set(lane, { bucketMs, points });
      return points;
    });
  }
}
