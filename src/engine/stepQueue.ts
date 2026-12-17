// SPDX-License-Identifier: BSD-3-Clause
export type StepMode = 'over' | 'out' | 'into' | 'sourceInto' | 'inst';

// Shared only by adjacent native instruction batches. The transport assigns
// serials synchronously, before the first await. Delivery can arrive reordered.
export interface StepChain {
  tail?: number;
  received?: Promise<void>;
}

interface Pipeline<T> {
  send(count: number, chain: StepChain, input: number): Promise<T>;
  publish(snapshot: T): Promise<void>;
}

// The UI queue caps outstanding inputs, including already submitted batches.
// Native successors depend on a Rust stop receipt, never a JS acknowledgement.
type StepJob<T> = {
  mode: StepMode;
  input: number;
  execute: (mode: StepMode, count: number, input: number) => Promise<number>;
  // Guarded jobs (MCP freshness checks) carry their own execute closure and must
  // never be merged into another job's native pipeline or run another closure.
  guarded: boolean;
  native?: Pipeline<T>;
};

export class StepQueue<T extends { continuable: boolean } = never> {
  private pending: StepJob<T>[] = [];
  private draining?: Promise<void>;
  private generation = 0;
  private pump?: () => void;

  get busy() { return !!this.draining; }

  async settled() {
    // The executing owner handles errors. A reset only needs the lease released.
    await this.draining?.catch(() => {});
  }

  cancel() {
    this.generation++;
    this.pending.length = 0;
    this.pump = undefined;
  }

  private batch(offset: number) {
    let count = 1;
    while (
      this.pending[offset]!.mode === 'inst' &&
      count < 8 &&
      this.pending[offset + count]?.mode === 'inst' &&
      !this.pending[offset + count]?.guarded
    )
      count++;
    return count;
  }

  private async pipeline(native: Pipeline<T>, generation: number) {
    const chain: StepChain = {};
    const jobs: Promise<{ value: T } | { error: unknown }>[] = [];
    let submitted = 0;
    const pump = () => {
      while (this.pump === pump && generation === this.generation) {
        const next = this.pending[submitted]!;
        const mode = next?.mode;
        if (!next || next.guarded || (mode !== 'inst' && mode !== 'into')) break;
        const count = this.batch(submitted);
        submitted += count;
        // Observe errors immediately even if the predecessor is still pending.
        jobs.push(native.send(count, chain, next.input).then(value => ({ value }), error => ({ error })));
      }
    };
    this.pump = pump;
    pump();
    let latest: T | undefined;
    let failure: { error: unknown } | undefined;
    for (const job of jobs) {
      const result = await job;
      if (failure || (latest && !latest.continuable)) continue;
      if ('error' in result) failure = result;
      else latest = result.value;
      if (failure || !latest?.continuable) this.pump = undefined;
    }
    this.pump = undefined;
    if (generation !== this.generation) return 0;
    if (failure) throw failure.error;
    if (!latest) return 0;
    await native.publish(latest);
    return latest.continuable ? submitted : 0;
  }

  submit(
    mode: StepMode,
    execute: (mode: StepMode, count: number, input: number) => Promise<number>,
    native?: Pipeline<T>,
    guarded = false,
  ) {
    if (this.pending.length >= 16) throw Error('单步队列已满，请等待当前操作完成');
    this.pending.push({ mode, input: performance.now(), execute, guarded, native });
    if (this.pump) queueMicrotask(this.pump);
    if (!this.draining) {
      const generation = this.generation;
      this.draining = Promise.resolve().then(async () => {
        try {
          while (this.pending.length && generation === this.generation) {
            const head = this.pending[0]!;
            const consumed = head.native && !head.guarded && (head.mode === 'inst' || head.mode === 'into')
              ? await this.pipeline(head.native, generation)
              : await head.execute(head.mode, head.guarded ? 1 : this.batch(0), head.input);
            if (!consumed || generation !== this.generation) break;
            this.pending.splice(0, consumed);
          }
        } finally {
          this.pump = undefined;
          this.pending.length = 0;
          this.draining = undefined;
        }
      });
    }
    return this.draining;
  }
}
