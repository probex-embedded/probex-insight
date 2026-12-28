// SPDX-License-Identifier: BSD-3-Clause
import type { CortexCatalogDevice, CortexPendingQuery, CortexProgramProgress, CortexProgramRequest } from './cortexEngine';

export interface WireRequest { tunnel: number; opcode: number; body: Uint8Array; timeout: number }
export type WebCortexExchange = (frame: WireRequest) => Promise<{ status: number; body: Uint8Array }>;
type DebugPort = { ap: number; kind: 'apv1' | 'apv2'; base?: number };
export type WorkerEvent =
  | { kind: 'catalog'; devices: CortexCatalogDevice[] }
  | { kind: 'progress'; value: CortexProgramProgress }
  | { kind: 'query'; question: CortexPendingQuery }
  | { kind: 'exchange'; frame: WireRequest }
  | { kind: 'done'; error?: string; value?: unknown; port?: DebugPort };
export type WorkerCommand =
  | { kind: 'start'; module: WebAssembly.Module; request?: CortexProgramRequest | ScriptRequest }
  | { kind: 'cancel' }
  | { kind: 'reply'; value: Uint8Array | number; id?: number };

export type PatchRequest = { device: string; journal: import('./cortexFlashPoints').Journal; restore: boolean; preflight: boolean };
export type ScriptRequest =
  | { action: 'debug'; operation: string; ap: number }
  | { action: 'thumbStore'; ap: number; patch: { part: number; address: number; data: number[] }; clockHz: number; jtag: boolean }
  | { action: 'debugPatch'; ap: number; patch: PatchRequest; clockHz: number; jtag: boolean }
  | { action: 'attach'; target: { vendor: string; deviceName: string; core: string; processor: string | null;
      ap: number; clockHz: number; link: string; packId?: string; securityState?: string; bypassIrBits?: number; swdTargetSel?: number;
      supportPath?: string; imagePath?: string } }
  | { action: 'disconnect' | 'resetHalt' | 'afterHalt' | 'beforeGo' };

let compiled: Promise<WebAssembly.Module> | undefined;
let active: Worker | undefined;

export function prepareWebCortex(program: boolean) {
  if (program && (typeof Reflect.get(WebAssembly, 'Suspending') !== 'function' || typeof Reflect.get(WebAssembly, 'promising') !== 'function')) {
    throw Error('Cortex-M scripts and Flash require WebAssembly JSPI. Use a current WebUSB browser or Desktop.');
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
  try {
    const result = await runWorker(worker, module, options?.request, options);
    if (!Array.isArray(result)) throw Error('Unexpected Cortex-M response');
    return result;
  } finally {
    worker.terminate();
    if (active === worker) active = undefined;
  }
}

export class WebScript {
  private worker?: Worker;
  private port?: DebugPort;

  snapshotBase(ap: number) {
    if (this.port && this.port.ap !== ap) throw Error('Cortex-M port changed');
    if (this.requiresExtendedAddress && this.port?.base === undefined) throw Error('Missing APv2 component base');
    return this.port?.base;
  }

  get requiresExtendedAddress() { return this.port?.kind === 'apv2'; }

  // The worker that owns the Arm must also own displaced execution and cleanup.
  // Other APv1 operations retain the existing firmware command path.
  handles(operation: string) {
    return this.requiresExtendedAddress || (!!this.port &&
      ['install_breakpoint', 'remove_breakpoint', 'clear_breakpoints', 'step', 'resume'].includes(operation));
  }

  private cancel?: () => void;
  async debug<T>(operation: string, ap: number, args: Record<string, unknown>, exchange: WebCortexExchange): Promise<T> {
    if (!this.worker || this.port?.ap !== ap) throw Error('Missing or changed Cortex-M port');
    const request = { ...args, action: 'debug' as const, operation, ap };
    if (this.cancel) throw Error('Cortex-M script busy');
    const cancelled = new Promise<never>((_, reject) => {
      this.cancel = () => reject(Error('Cortex-M script session closed'));
    });
    try {
      const module = await Promise.race([prepareWebCortex(true), cancelled]);
      return await Promise.race([runWorker(this.worker, module, request, { exchange }), cancelled]) as T;
    } finally {
      this.cancel = undefined;
    }
  }
  async run(request: ScriptRequest, exchange: WebCortexExchange,
    query?: (q: CortexPendingQuery) => Promise<number | null>): Promise<number> {
    const cancelled = new Promise<never>((_, reject) => {
      this.cancel = () => reject(Error('Cortex-M script session closed'));
    });
    const module = await Promise.race([prepareWebCortex(true), cancelled]);
    this.worker ??= new Worker(new URL('./webCortexWorker.ts', import.meta.url), { type: 'module' });
    let reported: DebugPort | undefined;
    try {
      const result = await Promise.race([runWorker(this.worker, module, request, {
        exchange, query, route: port => { reported = port; },
      }), cancelled]);
      if (typeof result !== 'number') throw Error('Missing Cortex-M script response');
      if (request.action === 'attach') {
        if (!reported || reported.ap !== request.target.ap || !['apv1', 'apv2'].includes(reported.kind))
          throw Error('Missing or mismatched Cortex-M port');
        this.port = reported;
      } else if (request.action === 'disconnect') {
        this.port = undefined;
      } else if (this.port && (reported?.ap !== this.port.ap || reported.kind !== this.port.kind || reported.base !== this.port.base)) {
        throw Error('Cortex-M port changed. Reattach first.');
      }
      return result;
    } finally {
      this.cancel = undefined;
    }
  }
  close() {
    this.port = undefined;
    this.cancel?.();
    this.cancel = undefined;
    this.worker?.terminate();
    this.worker = undefined;
  }
}

function runWorker(worker: Worker, module: WebAssembly.Module, request?: CortexProgramRequest | ScriptRequest,
  options?: { exchange: WebCortexExchange; route?: (port?: DebugPort) => void; progress?: (value: CortexProgramProgress) => void;
    query?: (question: CortexPendingQuery) => Promise<number | null> }) {
  let failure: unknown;
  return new Promise<unknown>((resolve, reject) => {
    worker.onerror = e => reject(Error(e.message || 'Cortex-M worker failed'));
    worker.onmessageerror = () => reject(Error('Invalid Cortex-M worker response'));
    const send = (message: WorkerCommand) => worker.postMessage(message);
    worker.onmessage = async ({ data }: MessageEvent<WorkerEvent>) => {
      switch (data.kind) {
        case 'catalog': resolve(data.devices); break;
        case 'done':
          if (failure || data.error) reject(failure ?? Error(data.error));
          else { options?.route?.(data.port); resolve(data.value ?? []); }
          break;
        case 'progress': options?.progress?.(data.value); break;
        case 'query': {
          const value = await options?.query?.(data.question).catch(() => null);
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
    send({ kind: 'start', module, request });
  });
}
