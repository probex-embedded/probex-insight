// SPDX-License-Identifier: BSD-3-Clause
import { indexElf, finishElf, type NativeMetadata } from './nativeDebug';
import { ParsedElfImage } from '../types/debugger';
import { parseElfBinary } from './elfParser';
import { decompressElfDebugSections } from './elfDecompress';
import type { ElfWorkerRequest, ElfWorkerResponse } from './elfWorker';

let workerSeq = 1;

/**
 * Parses an ELF binary inside a dedicated ES module Web Worker so large
 * firmware images (multi-MB .text + .debug_line) never block the React UI thread.
 * Falls back transparently to synchronous main-thread parsing if Workers are restricted.
 */
export async function parseElfAsync(rawBytes: Uint8Array, fileName: string): Promise<ParsedElfImage> {
  const debug = await indexElf(rawBytes);
  try {
    return await parseDisplay(rawBytes, fileName, debug);
  } catch (error) {
    await finishElf(debug?.id, false);
    throw error;
  }
}

async function parseOnMainThread(
  rawBytes: Uint8Array,
  fileName: string,
  debug?: NativeMetadata,
): Promise<ParsedElfImage> {
  const decompressedSections = debug ? undefined : await decompressElfDebugSections(rawBytes);
  return parseElfBinary(rawBytes, fileName, { isBuiltIn: false, debug, decompressedSections });
}

function parseDisplay(rawBytes: Uint8Array, fileName: string, debug?: NativeMetadata): Promise<ParsedElfImage> {
  if (typeof Worker === 'undefined') {
    return parseOnMainThread(rawBytes, fileName, debug);
  }

  return new Promise<ParsedElfImage>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./elfWorker.ts', import.meta.url), { type: 'module' });
    } catch {
      void parseOnMainThread(rawBytes, fileName, debug).then(resolve, reject);
      return;
    }

    const reqId = workerSeq++;
    let settled = false;

    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };

    worker.onmessage = (event: MessageEvent<ElfWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.id !== reqId || settled) return;
      settled = true;
      cleanup();
      if (msg.ok && msg.elf) {
        resolve(msg.elf);
      } else {
        reject(new Error(msg.error || 'ELF Worker 解析失败'));
      }
    };

    worker.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      // Fallback to main thread if bundled worker fails to boot in a restricted iframe
      void parseOnMainThread(rawBytes, fileName, debug).then(resolve, reject);
    };

    const req: ElfWorkerRequest = { id: reqId, rawBytes, fileName, debug };
    worker.postMessage(req);
  });
}
