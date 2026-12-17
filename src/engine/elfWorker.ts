// SPDX-License-Identifier: BSD-3-Clause
/// <reference lib="webworker" />
import { parseElfBinary } from './elfParser';
import { decompressElfDebugSections } from './elfDecompress';
import { ParsedElfImage } from '../types/debugger';

export interface ElfWorkerRequest {
  id: number;
  debug?: import('./nativeDebug').NativeMetadata;
  rawBytes: Uint8Array;
  fileName: string;
}

export interface ElfWorkerResponse {
  id: number;
  ok: boolean;
  elf?: ParsedElfImage;
  error?: string;
}

self.onmessage = async (event: MessageEvent<ElfWorkerRequest>) => {
  const { id, rawBytes, fileName, debug } = event.data;
  try {
    const decompressedSections = debug ? undefined : await decompressElfDebugSections(rawBytes);
    const elf = parseElfBinary(rawBytes, fileName, {
      isBuiltIn: false,
      debug,
      decompressedSections,
    });
    const response: ElfWorkerResponse = { id, ok: true, elf };
    self.postMessage(response);
  } catch (err) {
    const response: ElfWorkerResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
