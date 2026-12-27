// SPDX-License-Identifier: BSD-3-Clause
// Float64 keeps full u32 precision and fractional probe timestamps across wraps.
import { ScopeHistory, type HistoryUpdate } from './scopeHistory';
import { WaveformSample } from '../types/debugger';

export class WaveformRingBuffer {
  public readonly capacity: number;
  readonly history = new ScopeHistory();
  private timestampsMs: Float64Array;
  private cycles: Float64Array;
  private channels = new Map<string, Float64Array>();
  private irqEvents = new Map<number, string>();
  private writeHead = 0;
  private count = 0;
  private totalWritten = 0;
  private lastClear = 0;
  private version = 0;
  private gapMs = Infinity;
  private readonly gaps = new Set<number>();
  private readonly observers = new Set<() => void>();
  private remoteGeneration?: number;
  private remoteCycle?: number;
  private wrapped = false;

  constructor(capacity = 65536) {
    this.capacity = capacity;
    this.timestampsMs = new Float64Array(capacity);
    this.cycles = new Float64Array(capacity);
  }

  public getVersion(): number {
    return this.version;
  }

  public getLength(): number {
    return this.count;
  }

  public getTotalWritten(): number {
    return this.totalWritten;
  }

  // Keep the lifetime counter monotonic for single-shot trigger arming.
  public getCaptureCount(): number {
    return this.totalWritten - this.lastClear;
  }

  private ensureChannel(channelId: string): Float64Array {
    let arr = this.channels.get(channelId);
    if (!arr) {
      arr = new Float64Array(this.capacity);
      arr.fill(Number.NaN);
      this.channels.set(channelId, arr);
    }
    return arr;
  }

  public clear(periodUs?: number): void {
    this.history.clear(periodUs);
    this.gapMs = periodUs ? periodUs * 3 / 1000 : Infinity;
    this.remoteCycle = undefined;
    this.clearRecent();
  }

  // Popout publications overlap. cycle is the host's monotonic sample index,
  // so a UI update (or a retransmitted page) must never count as new evidence.
  replaceSnapshot(samples: WaveformSample[], update?: HistoryUpdate, generation?: number, periodUs?: number) {
    if (generation !== undefined && this.remoteGeneration !== undefined && generation < this.remoteGeneration) return;
    if (generation !== this.remoteGeneration || (!samples.length && !update?.pages.length && this.count)) {
      this.clear(periodUs);
      this.remoteGeneration = generation;
    }
    if (periodUs) this.gapMs = periodUs * 3 / 1000;
    if (update) {
      this.history.apply(update);
      this.version++;
      // A single-shot popout subscribes to incremental history while armed.
      // Feed the missing samples between snapshots through the same detector.
      if (this.observers.size && this.remoteCycle !== undefined) {
        const values: Record<string, number> = {};
        for (const page of update.pages) {
          if (page.cycles[page.count - 1]! <= this.remoteCycle) continue;
          const channels = Array.from(page.channels);
          for (let i = 0; i < page.count; i++) {
            const cycle = page.cycles[i]!;
            if (cycle <= this.remoteCycle) continue;
            for (const [id, column] of channels) values[id] = column[i]!;
            this.write(page.times[i]!, cycle, values, page.irqs.get(i), page.gaps?.has(i) || cycle !== this.remoteCycle + 1);
            this.remoteCycle = cycle;
          }
          for (const [id] of channels) delete values[id];
        }
      }
    }
    for (const s of samples) {
      if (this.remoteCycle !== undefined && s.cycle <= this.remoteCycle) continue;
      this.write(s.timestampMs, s.cycle, s.values, s.irqEvent,
        s.gapBefore || (this.remoteCycle !== undefined && s.cycle !== this.remoteCycle + 1));
      this.remoteCycle = s.cycle;
    }
    this.count = Math.min(this.count, 400);
  }

  observeSamples(listener: () => void) {
    this.observers.add(listener);
    return () => { this.observers.delete(listener); };
  }

  continuous(index: number) {
    if (index <= 0 || this.gaps.has(this.slotAt(index))) return false;
    const elapsed = this.getTimestampAt(index) - this.getTimestampAt(index - 1);
    return elapsed >= 0 && elapsed <= this.gapMs;
  }

  private clearRecent(): void {
    this.lastClear = this.totalWritten;
    this.writeHead = 0;
    this.count = 0;
    this.irqEvents.clear();
    this.gaps.clear();
    this.channels.clear();
    this.wrapped = false;
    this.version++;
  }

  public push(timestampMs: number, cycle: number, values: Record<string, number>, irqEvent?: string, gap = false) {
    this.history.push(timestampMs, cycle, values, irqEvent, gap);
    this.write(timestampMs, cycle, values, irqEvent, gap);
  }

  private write(
    timestampMs: number,
    cycle: number,
    values: Record<string, number>,
    irqEvent?: string,
    gap = false
  ): void {
    const slot = this.writeHead;
    if (gap) this.gaps.add(slot);
    else if (this.gaps.size) this.gaps.delete(slot);
    this.timestampsMs[slot] = timestampMs;
    this.cycles[slot] = cycle;
    if (irqEvent) {
      this.irqEvents.set(slot, irqEvent);
    } else if (this.irqEvents.has(slot)) {
      this.irqEvents.delete(slot);
    }

    // A missing lane is a gap, even when its previous sample occupied this slot.
    if (this.wrapped) {
      for (const lane of this.channels.values()) lane[slot] = Number.NaN;
    }
    for (const key in values) {
      const arr = this.ensureChannel(key);
      arr[slot] = values[key] ?? Number.NaN;
    }

    this.writeHead = (slot + 1) % this.capacity;
    if (!this.writeHead) this.wrapped = true;
    if (this.count < this.capacity) this.count++;
    this.totalWritten++;
    this.version++;
    if (this.observers.size) for (const observer of this.observers) observer();
  }

  public pushSample(sample: WaveformSample): void {
    this.push(sample.timestampMs, sample.cycle, sample.values, sample.irqEvent, sample.gapBefore);
  }

  public pushBatch(samples: WaveformSample[]): void {
    for (let i = 0; i < samples.length; i++) {
      this.pushSample(samples[i]!);
    }
  }

  private slotAt(logicalIndex: number): number {
    const start = (this.writeHead - this.count + this.capacity) % this.capacity;
    return (start + logicalIndex) % this.capacity;
  }

  public getTimestampAt(logicalIndex: number): number {
    return this.timestampsMs[this.slotAt(logicalIndex)]!;
  }

  public getCycleAt(logicalIndex: number): number {
    return this.cycles[this.slotAt(logicalIndex)]!;
  }

  public getIrqAt(logicalIndex: number): string | undefined {
    return this.irqEvents.get(this.slotAt(logicalIndex));
  }

  public getValueAt(logicalIndex: number, channelId: string): number {
    const arr = this.channels.get(channelId);
    if (!arr) return Number.NaN;
    return arr[this.slotAt(logicalIndex)]!;
  }

  public getChannelArray(channelId: string): Float64Array | undefined {
    return this.channels.get(channelId);
  }

  public getStartSlot(): number {
    return (this.writeHead - this.count + this.capacity) % this.capacity;
  }

  public materializeSampleAt(logicalIndex: number, channelIds: string[]): WaveformSample | null {
    if (logicalIndex < 0 || logicalIndex >= this.count) return null;
    const slot = this.slotAt(logicalIndex);
    const values: Record<string, number> = {};
    for (let i = 0; i < channelIds.length; i++) {
      const id = channelIds[i]!;
      const arr = this.channels.get(id);
      if (arr && Number.isFinite(arr[slot])) {
        values[id] = arr[slot]!;
      }
    }
    return {
      timestampMs: this.timestampsMs[slot]!,
      cycle: this.cycles[slot]!,
      values,
      ...(this.gaps.has(slot) && { gapBefore: true }),
      irqEvent: this.irqEvents.get(slot),
    };
  }

  public exportWindowSlice(
    startLogical: number,
    endLogical: number,
    channelIds: string[]
  ): WaveformSample[] {
    const out: WaveformSample[] = [];
    const s = Math.max(0, startLogical);
    const e = Math.min(this.count, endLogical);
    for (let i = s; i < e; i++) {
      const item = this.materializeSampleAt(i, channelIds);
      if (item) out.push(item);
    }
    return out;
  }
}
