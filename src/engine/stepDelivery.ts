// SPDX-License-Identifier: BSD-3-Clause
import { asyncCallback } from '../engine/asyncCallback';
import type { ObStepCapture } from './probexClient';
import { decodeStep, type StepBase } from './stepSnapshot';

export type StepReply = ObStepCapture | ArrayBuffer | number[] | null;
type Pending = {
  base?: StepBase;
  resolve: (snapshot: ObStepCapture) => void;
  reject: (error: unknown) => void;
  recovery?: ReturnType<typeof setTimeout>;
  timeout?: ReturnType<typeof setTimeout>;
};

// Transport only. Never execute a hardware command from a recovery callback.
// The caller owns revision ordering and decides which stop to publish.
export class StepDelivery {
  private base?: StepBase;
  private pending = new Map<number, Pending>();
  private closed = false;

  constructor(private session: number, private readCommitted: () => Promise<ObStepCapture | null>) {}

  close() {
    this.closed = true;
    this.base = undefined;
    for (const serial of this.pending.keys()) this.fail(serial, Error('Debug session changed'));
  }

  private take(serial: number) {
    const request = this.pending.get(serial);
    if (request) {
      this.pending.delete(serial);
      if (request.recovery !== undefined) clearTimeout(request.recovery);
      if (request.timeout !== undefined) clearTimeout(request.timeout);
    }
    return request;
  }

  private fail(serial: number, error: unknown) {
    this.take(serial)?.reject(error);
  }

  private accept(serial: number, value: Exclude<StepReply, null>) {
    const request = this.pending.get(serial);
    if (!request) return false;
    let snapshot: ObStepCapture;
    if (value instanceof ArrayBuffer || Array.isArray(value)) {
      try {
        const frame = value instanceof ArrayBuffer ? value : Uint8Array.from(value).buffer;
        const decoded = decodeStep(frame, request.base);
        if (decoded.base.session !== this.session || decoded.base.serial !== serial) return false;
        if (!this.base || serial > this.base.serial) this.base = decoded.base;
        snapshot = decoded.result;
      } catch {
        return false;
      }
    } else {
      // Older hosts identify a pushed snapshot in the envelope only.
      if ((value.session_id !== undefined && value.session_id !== this.session) ||
          (value.serial !== undefined && value.serial !== serial)) return false;
      snapshot = value;
    }
    this.take(serial)?.resolve(snapshot);
    return true;
  }

  push(payload: unknown) {
    if (payload instanceof ArrayBuffer && payload.byteLength >= 16) {
      const header = new DataView(payload);
      if (header.getUint32(4, true) === this.session)
        this.accept(Number(header.getBigUint64(8, true)), payload);
    } else if (Array.isArray(payload) && payload[0] === this.session && payload[2]) {
      this.accept(payload[1], payload[2]);
    }
  }

  submit(serial: number, send: (base?: number) => Promise<StepReply>) {
    return new Promise<ObStepCapture>((resolve, reject) => {
      if (this.closed) throw Error('Debug session changed');
      if (this.pending.has(serial)) throw Error('Duplicate step serial');
      const request: Pending = { base: this.base, resolve, reject };
      this.pending.set(serial, request);
      let receipt: Promise<StepReply>;
      try { receipt = send(request.base?.serial); }
      catch (error) { this.fail(serial, error); return; }
      receipt.then(value => {
        if (!this.pending.has(serial)) return;
        if (value !== null && this.accept(serial, value)) return;
        const legacy = value === null;
        const recover = async () => {
          if (!this.pending.has(serial)) return;
          try {
            const saved = await this.readCommitted();
            if (saved?.session_id === this.session && saved.serial === serial && this.accept(serial, saved)) return;
            if (!legacy) this.fail(serial, Error('Committed snapshot no longer matches step'));
          } catch (error) {
            if (!legacy) this.fail(serial, error);
          }
        };
        request.timeout = setTimeout(() => this.fail(serial, Error('Missing native step snapshot')), 1500);
        if (legacy) request.recovery = setTimeout(asyncCallback(recover), 40);
        else {
          // No push is expected for a malformed direct receipt. Do not
          // invalidate a newer base if this is an out-of-order failure.
          if (this.base === request.base) this.base = undefined;
          void recover();
        }
      }, error => this.fail(serial, error));
    });
  }
}
