// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogDevice, CortexPendingQuery, CortexProgramProgress, CortexProgramRequest } from './cortexEngine';

export interface WireRequest { tunnel: number; opcode: number; body: Uint8Array; timeout: number }
export type WebCortexExchange = (frame: WireRequest) => Promise<{ status: number; body: Uint8Array }>;
export type WorkerEvent =
  | { kind: 'catalog'; devices: CortexCatalogDevice[] }
  | { kind: 'progress'; value: CortexProgramProgress }
  | { kind: 'query'; question: CortexPendingQuery }
  | { kind: 'exchange'; frame: WireRequest }
  | { kind: 'done'; error?: string };
export type WorkerCommand =
  | { kind: 'start'; module: WebAssembly.Module; request?: CortexProgramRequest }
  | { kind: 'cancel' }
  | { kind: 'reply'; value: Uint8Array | number; id?: number };

let compiled: Promise<WebAssembly.Module> | undefined;
let active: Worker | undefined;

export function prepareWebCortex(program: boolean) {
  if (program && (typeof Reflect.get(WebAssembly, 'Suspending') !== 'function' || typeof Reflect.get(WebAssembly, 'promising') !== 'function')) {
    throw Error('Cortex-M Flash requires WebAssembly JSPI. Use a current WebUSB browser or Desktop.');
  }
  return compiled ??= fetch((import.meta.env?.BASE_URL ?? '/') + 'probex-cortex.wasm', { signal: AbortSignal.timeout(30000) })
    .then(async response => {
      if (!response.ok) throw Error('Cortex-M module unavailable. Run npm run build:web.');
      return WebAssembly.compile(await response.arrayBuffer());
    }).catch(error => { compiled = undefined; throw error; });
}

export function cancelWebCortex() {
  if (!active) return false;
  active.postMessage({ kind: 'cancel' });
  return true;
}

export async function webCortex(options?: {
  request: CortexProgramRequest;
  exchange: WebCortexExchange;
  progress: (value: CortexProgramProgress) => void;
  query: (question: CortexPendingQuery) => Promise<number | null>;
}): Promise<CortexCatalogDevice[]> {
  const module = await prepareWebCortex(!!options);
  if (options && active) throw Error('A Cortex-M download is already active');
  const worker = new Worker(new URL('./webCortexWorker.ts', import.meta.url), { type: 'module' });
  if (options) active = worker;
  let failure: unknown;
  try {
    return await new Promise<CortexCatalogDevice[]>((resolve, reject) => {
      worker.onerror = e => reject(Error(e.message || 'Cortex-M worker failed'));
      worker.onmessageerror = () => reject(Error('Invalid Cortex-M worker response'));
      const send = (message: WorkerCommand) => worker.postMessage(message);
      worker.onmessage = async ({ data }: MessageEvent<WorkerEvent>) => {
        switch (data.kind) {
          case 'catalog': resolve(data.devices); break;
          case 'done':
            if (failure || data.error) reject(failure ?? Error(data.error));
            else resolve([]);
            break;
          case 'progress': options?.progress(data.value); break;
          case 'query': {
            const value = await options?.query(data.question).catch(() => null);
            send({ kind: 'reply', id: data.question.id, value: value ?? -1 });
            break;
          }
          case 'exchange': {
            try {
              if (failure || !options) throw failure ?? Error('Unexpected USB exchange');
              const { status, body } = await options.exchange(data.frame);
              const value = new Uint8Array(body.length + 1);
              value[0] = status;
              value.set(body, 1);
              send({kind: 'reply', value});
            } catch (error) {
              // A lost reply is not evidence that a write can safely be retried.
              failure = error;
              send({kind: 'reply', value: new Uint8Array()});
            }
            break;
          }
        }
      };
      send({ kind: 'start', module, request: options?.request });
    });
  } finally {
    worker.terminate();
    if (active === worker) active = undefined;
  }
}
