// SPDX-License-Identifier: BSD-3-Clause
import type { ObStepCapture } from './probexClient';

export interface StepBase { session: number; serial: number; words: Uint32Array; metadata: Uint8Array }
export interface StepWire { bytes: number; delta: boolean; encodeUs: number; decodeMs: number }
const utf8 = new TextDecoder('utf-8', { fatal: true });

// PX01 is little-endian even if the WebView host isn't. The base belongs to
// the submitted request. Another callback may already have advanced the UI.
export function decodeStep(buffer: ArrayBuffer, base?: StepBase) {
  const start = performance.now();
  const view = new DataView(buffer);
  if (view.byteLength < 32 || view.getUint32(0) !== 0x50583031) throw Error('Invalid step frame');
  const session = view.getUint32(4, true);
  const serial = Number(view.getBigUint64(8, true));
  const previous = Number(view.getBigUint64(16, true));
  const stack = view.getUint16(24, true), watches = view.getUint16(26, true);
  if (!session || !Number.isSafeInteger(serial) || !serial || (stack && stack !== 256) ||
      watches > 640 || watches % 4) throw Error('Invalid step layout');
  const count = 42 + (stack + watches) / 4;
  if (previous && (previous >= serial || base?.session !== session || base.serial !== previous ||
      base.words.length !== count)) throw Error('Wrong step delta base');
  const words = previous ? base!.words.slice() : new Uint32Array(count);
  let offset = 32 + Math.ceil(count / 8);
  for (let i = 0; i < count; i++) {
    if (view.getUint8(32 + (i >> 3)) & (1 << (i & 7))) {
      words[i] = view.getUint32(offset, true);
      offset += 4;
    } else if (!previous) throw Error('Incomplete step keyframe');
  }
  const metadata = view.getUint8(offset) === 0
    ? restoreMetadata(view, offset + 1, previous ? base?.metadata : undefined)
    : new Uint8Array(buffer, offset);
  const result: ObStepCapture = JSON.parse(utf8.decode(metadata));
  if (result.serial !== serial || result.session_id !== session ||
      result.watches?.reduce((n, [, size]) => n + size, 0) !== watches)
    throw Error('Mismatched step metadata');
  const bytes = (first: number, length: number) => {
    const data = new Array<number>(length);
    for (let i = 0; i < length; i++) data[i] = (words[first + (i >> 2)]! >>> (8 * (i & 3))) & 255;
    return data;
  };
  result.registers = Array.from(words.subarray(0, 42));
  result.stack = stack ? bytes(42, stack) : null;
  result.watch_data = bytes(42 + stack / 4, watches);
  result.wire = { bytes: buffer.byteLength, delta: !!previous, encodeUs: view.getUint32(28, true), decodeMs: performance.now() - start };
  return { result, base: { session, serial, words, metadata } };
}


function restoreMetadata(view: DataView, offset: number, old?: Uint8Array) {
  if (!old) throw Error('Missing metadata base');
  const read = () => { const value = view.getUint16(offset, true); offset += 2; return value; };
  const result = new Uint8Array(read());
  let written = 0;
  while (offset < view.byteLength) {
    const run = read(), count = run & 0x7fff;
    if (!count || written + count > result.length) throw Error('Invalid metadata length');
    if (run & 0x8000) {
      const start = read();
      if (start + count > old.length) throw Error('Invalid metadata reference');
      result.set(old.subarray(start, start + count), written);
    } else {
      result.set(new Uint8Array(view.buffer, offset, count), written);
      offset += count;
    }
    written += count;
  }
  if (written !== result.length) throw Error('Incomplete metadata');
  return result;
}
