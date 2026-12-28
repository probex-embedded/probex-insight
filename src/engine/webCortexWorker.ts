// SPDX-License-Identifier: BSD-3-Clause
/// <reference lib="webworker" />
import type { WorkerCommand, WorkerEvent } from './webCortex';

// JSPI suspends the synchronous Rust engine at each asynchronous USB
// exchange. Exactly one call is outstanding, including while a query is open.
const jsp = WebAssembly as typeof WebAssembly & {
  Suspending: new (fn: (...args: number[]) => Promise<number | void>) => CallableFunction;
  promising(fn: CallableFunction): () => Promise<void>;
};
let cancelled = false;
let pending: ((reply: Uint8Array) => void) | undefined;
let question: { id: number; finish: (value: number) => void } | undefined;
let seq = 0;
const post = (data: WorkerEvent) => self.postMessage(data);
const decoder = new TextDecoder();

let instance: WebAssembly.Instance | undefined;
let memory: WebAssembly.Memory;
async function start(module: WebAssembly.Module, request?: Extract<WorkerCommand, {kind: 'start'}>['request']) {
  const bytes = (p: number, n: number) => new Uint8Array(memory.buffer, p, n);
  const read = (p: number, n: number) => JSON.parse(decoder.decode(bytes(p, n)));
  const suspending = (fn: (...args: number[]) => Promise<number | void>) =>
    request ? new jsp.Suspending(fn) : () => { throw Error('Unexpected call during catalog load'); };
  instance ??= new WebAssembly.Instance(module, { env: {
    now_ms: () => performance.now(),
    cancelled: () => Number(cancelled),
    wait_ms: suspending(ms => new Promise<void>(resolve => setTimeout(resolve, Math.ceil(ms)))),
    exchange: suspending(async (tunnel, opcode, p, n, timeout, output, capacity) => {
      const reply = await new Promise<Uint8Array>(resolve => {
        pending = resolve;
        post({kind: 'exchange', frame: {tunnel, opcode, body: bytes(p, n).slice(), timeout}});
      });
      if (!reply.length || reply.length > capacity) return -1;
      bytes(output, capacity).set(reply);
      return reply.length;
    }),
    query: suspending((p, n, timeout) => new Promise<number>(resolve => {
      if (cancelled) return resolve(-1);
      const id = ++seq;
      const timer = setTimeout(() => question?.finish(-1), timeout);
      question = { id, finish(value) { clearTimeout(timer); question = undefined; resolve(value); } };
      post({ kind: 'query', question: { defaultValue: null, ...read(p, n), id, deadlineMs: Date.now() + timeout } });
    })),
    notify(p: number, n: number) {
      const value = read(p, n);
      if (!request) post({kind: 'catalog', devices: value});
      else if (value.complete) post({kind: 'done', error: value.error, value: value.value, port: value.port ?? undefined});
      else post({kind: 'progress', value});
    },
  }});
  const wasm = instance.exports as unknown as {
    memory: WebAssembly.Memory; reserve_input(n: number): number; program(): void; patch(): void; lifecycle(): void; debug(): void; catalog(): void;
  };
  memory = wasm.memory;
  if (!request) return wasm.catalog();
  const input = new TextEncoder().encode(JSON.stringify(request));
  bytes(wasm.reserve_input(input.length), input.length).set(input);
  const entry = 'action' in request && request.action === 'debug' ? wasm.debug
    : 'patch' in request ? wasm.patch : 'action' in request ? wasm.lifecycle : wasm.program;
  await jsp.promising(entry)();
}

self.onmessage = ({data}: MessageEvent<WorkerCommand>) => {
  if (data.kind === 'cancel') {
    cancelled = true;
    question?.finish(-1);
  } else if (data.kind === 'reply') {
    if (typeof data.value === 'number') {
      if (question && data.id === question.id) question.finish(data.value);
    } else {
      const reply = pending;
      pending = undefined;
      reply?.(data.value);
    }
  } else {
    void start(data.module, data.request).catch(error => post({kind: 'done', error: String(error)}));
  }
};
