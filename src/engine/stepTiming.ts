// SPDX-License-Identifier: BSD-3-Clause
import type { ObStepCapture } from './probexClient';

// Retain numeric observations only. Never retain snapshots, ELF data or DOM
// nodes here. Frame means the next animation callback, not a GPU timestamp.
export interface StepTiming {
  input: number; single: boolean; session: number; serial: number; pc: number; submitted: number;
  send: number; queue: number; acquire: number; usb: number; work: number;
  encode: number; delivery: number; decode: number; received: number;
  bytes: number; delta: boolean; published?: number; dom?: number; frame?: number;
}
const recent: StepTiming[] = [];
export const stepTimings = () => recent.map(t => ({ ...t }));
export function clearStepTimings() { recent.length = 0; pending = undefined; }
export function receivedStep(s: ObStepCapture, input: number, submitted: number, wall: number, single: boolean) {
  const received = performance.now();
  const usb = s.timings.reduce((n, [, us]) => n + us, 0) / 1000;
  const queue = (s.queue_us ?? 0) / 1000;
  const acquire = (s.acquire_us ?? 0) / 1000;
  const encode = (s.wire?.encodeUs ?? 0) / 1000;
  const decode = s.wire?.decodeMs ?? 0;
  const timing: StepTiming = {
    input, single, session: s.session_id, serial: s.serial, pc: s.registers[32]!, submitted, received,
    send: Math.max(0, s.entered_ms - wall - queue), queue, acquire, usb,
    work: Math.max(0, (s.work_us ?? 0) / 1000 - usb), encode,
    delivery: Math.max(0, Date.now() - s.completed_ms - encode - decode), decode,
    bytes: s.wire?.bytes ?? 0, delta: !!s.wire?.delta,
  };
  if (recent.length >= 256) recent.shift();
  recent.push(timing);
  s.timing = timing;
}

let pending: StepTiming | undefined;
export function publishingStep(s?: ObStepCapture) {
  pending = s?.timing;
  if (pending) pending.published = performance.now();
}
export function committedStep(pc: number) {
  const step = pending;
  if (!step || step.pc !== pc) return;
  pending = undefined;
  step.dom = performance.now();
  requestAnimationFrame(() => { step.frame = performance.now(); });
}


// Summarize only when requested. Never sort on the execution or render path.
export function stepSummary() {
  const samples = recent.filter(t => t.single && t.frame !== undefined && t.dom !== undefined && t.published !== undefined);
  const series = samples.map(t => [
    t.submitted - t.input, t.send, t.queue, t.acquire, t.usb, t.work, t.encode, t.delivery,
    t.decode, t.published! - t.received, t.dom! - t.published!, t.frame! - t.dom!, t.frame! - t.input, t.bytes,
  ]);
  const rows = series[0]?.map((_, i) => {
    const sorted = series.map(row => row[i]!).sort((a, b) => a - b);
    const n = sorted.length;
    return [(sorted[(n-1)>>1]! + sorted[n>>1]!)/2, sorted[Math.ceil(n*.95)-1]!, sorted[n-1]!];
  }) ?? [];
  return { count: samples.length, deltas: samples.filter(t => t.delta).length, rows };
}
