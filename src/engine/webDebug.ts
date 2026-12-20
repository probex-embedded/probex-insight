// SPDX-License-Identifier: BSD-3-Clause
import type { NativeMetadata } from './nativeDebug';

// Negative handles never cross the native IPC boundary. Keep the previous image
// alive until the new ELF has passed architecture and session checks.
class WebImage {
  private worker = new Worker(new URL('./webDebugWorker.ts', import.meta.url), {type: 'module'});
  private next = 0;
  private closed = false;
  private pending = new Map<number, {resolve(value: unknown): void; reject(reason: Error): void}>();
  constructor() {
    this.worker.onmessage = ({data: {seq, error, value}}) => {
      const job = this.pending.get(seq);
      this.pending.delete(seq);
      if (error) job?.reject(Error(error));
      else job?.resolve(value);
    };
    this.worker.onerror = () => this.close();
  }
  run<T>(op: string, input: unknown): Promise<T> {
    if (this.closed) return Promise.reject(Error('Web debug worker stopped'));
    const seq = ++this.next;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(seq, {resolve: value => resolve(value as T), reject});
      try { this.worker.postMessage({seq, op, input}); }
      catch (error) {
        this.pending.delete(seq);
        reject(error);
      }
    });
  }
  close() {
    this.closed = true;
    this.worker.terminate();
    for (const job of this.pending.values()) job.reject(Error('Web debug image closed'));
    this.pending.clear();
  }
}
let nextId = 0;
let current: number | undefined;
const images = new Map<number, WebImage>();
export async function webIndex(bytes: Uint8Array) {
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') return;
  let image: WebImage | undefined;
  try {
    image = new WebImage();
    const metadata = await image.run<NativeMetadata>('index', bytes);
    metadata.id = --nextId;
    images.set(metadata.id, image);
    return metadata;
  } catch {
    image?.close(); // Restricted browser or unsupported ELF: retain the TypeScript parser.
    return;
  }
}
export function finishWebImage(id: number | undefined, activate: boolean) {
  const discard = activate ? current : id;
  if (discard !== undefined && discard !== (activate ? id : current)) {
    images.get(discard)?.close();
    images.delete(discard);
  }
  if (activate) current = id;
}
export async function webDebug<T>(id: number, op: 'plan' | 'unwind' | 'evaluate', input: unknown) {
  const image = images.get(id);
  if (!image) throw Error('Web debug image unavailable');
  return image.run<T>(op, input);
}
