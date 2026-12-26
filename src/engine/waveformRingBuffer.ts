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
    this.clearRecent();
  }

  // The short raw snapshot is replaced on every publication, the time
  // overview is incremental and must survive those replacements.
  replaceSnapshot(samples: WaveformSample[], update?: HistoryUpdate) {
    this.clearRecent();
    for (const s of samples) this.write(s.timestampMs, s.cycle, s.values, s.irqEvent);
    if (update) this.history.apply(update);
  }

  private clearRecent(): void {
    this.lastClear = this.totalWritten;
    this.writeHead = 0;
    this.count = 0;
    this.irqEvents.clear();
    for (const arr of this.channels.values()) {
      arr.fill(Number.NaN);
    }
    this.version++;
  }

  public push(timestampMs: number, cycle: number, values: Record<string, number>, irqEvent?: string, gap = false) {
    this.history.push(timestampMs, cycle, values, irqEvent, gap);
    this.write(timestampMs, cycle, values, irqEvent);
  }

  private write(
    timestampMs: number,
    cycle: number,
    values: Record<string, number>,
    irqEvent?: string
  ): void {
    const slot = this.writeHead;
    this.timestampsMs[slot] = timestampMs;
    this.cycles[slot] = cycle;
    if (irqEvent) {
      this.irqEvents.set(slot, irqEvent);
    } else if (this.irqEvents.has(slot)) {
      this.irqEvents.delete(slot);
    }

    // A missing lane is a gap, even when its previous sample occupied this slot.
    if (this.count === this.capacity) {
      for (const lane of this.channels.values()) lane[slot] = Number.NaN;
    }
    for (const key in values) {
      const arr = this.ensureChannel(key);
      arr[slot] = values[key] ?? Number.NaN;
    }

    this.writeHead = (slot + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
    this.totalWritten++;
    this.version++;
  }

  public pushSample(sample: WaveformSample): void {
    this.push(sample.timestampMs, sample.cycle, sample.values, sample.irqEvent);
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
