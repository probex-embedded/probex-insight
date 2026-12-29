// SPDX-License-Identifier: BSD-3-Clause
/** A single Rust producer. Polling here only drains completed records.
 * Keep the original session and token even when an effect is replaced while
 * its start or read is in flight. A late stop cannot close the next stream. */
export interface PollResult {
  records: [number, number[]][];
  skipped: number;
  error: string | null;
}

export type PollPlan = { periodUs: number } & (
  { operations: { address: number; length: number }[] } | { rtt: number[] }
);

let nextToken = 0;

export class NativePoll {
  private readonly token = nextToken = (nextToken + 1) >>> 0 || 1;
  private readonly started: Promise<unknown>;
  private pending?: Promise<PollResult>;
  private closing?: Promise<PollResult>;
  private terminal = false;
  private closed?: () => void;

  onClosed(release: () => void) {
    this.closed = release;
  }

  constructor(
    start: (token: number) => Promise<unknown>,
    private readonly drain: (token: number, stop: boolean) => Promise<PollResult>,
  ) {
    this.started = start(this.token);
  }

  async ready() { await this.started; }

  read() {
    if (this.closing || this.terminal) throw Error('Host capture is closing');
    return this.pending ??= this.started.then(() => this.drain(this.token, false))
      .then(result => {
        // Rust retires this token in the same drain that reports the error.
        // The reader still owns the last records, including any UTF-8 tail.
        this.terminal = result.error !== null;
        return result;
      })
      .finally(() => { this.pending = undefined; });
  }

  private finalDrain?: (result: PollResult) => void;

  // A sampling or core switch can stop this producer outside the UI effect.
  // Deliver that drain to the same decoder, once, even if start was in flight.
  onFinalDrain(consume: (result: PollResult) => void) {
    if (this.closing) void this.closing.then(result => { if (!this.terminal) consume(result); }, () => undefined);
    else this.finalDrain = consume;
  }

  get stopping() { return !!this.closing; }

  stop() {
    return this.closing ??= this.started.then(async () => {
      await this.pending?.catch(() => undefined);
      if (this.terminal) return { records: [], skipped: 0, error: null };
      const result = await this.drain(this.token, true);
      this.finalDrain?.(result);
      return result;
    }).finally(() => this.closed?.());
  }
}
