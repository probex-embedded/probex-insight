// SPDX-License-Identifier: BSD-3-Clause
import { SwoRestoreError, type SwoRecording, type SwoSink } from './protocol/swo';
import { cortexGdbRamRanges, targetProfile } from './targetProfile';
import type { ProbeXTauriUsbTransport } from './transport/tauriUsb';

export interface DfpSelection {
  vendor: string;
  device: string;
  processor: string | null;
  ap: number;
  clock: number;
}
export type TraceSource = { dfp: DfpSelection } | { kind: 'passive' };
export interface MemoryRead extends SramWindow { vendor: string; device: string; ap: number }
export function swoRamMap(chip: string, ap: number) {
  const profile = targetProfile(chip);
  const engine = profile.cortexEngine;
  const ranges = cortexGdbRamRanges(profile, ap);
  if (!ranges.length) return;
  if (engine?.builtin) return { vendor: engine.vendor, device: engine.deviceName, ap, ranges };
  if (profile.cortexM?.catalogDevice) return { ...profile.cortexM.catalogDevice, ap, ranges };
}

export function resolveSwoMemory(chip: string, ap: number, window?: SramWindow): MemoryRead | undefined {
  if (!window) return;
  const map = swoRamMap(chip, ap);
  const { address, words } = window;
  if (!map || !Number.isInteger(words) || words <= 0 || !Number.isInteger(address) || address % 4 ||
      !map.ranges.some(([lo, hi]) => address >= lo && address + 4 * words <= hi))
    throw Error('Select aligned words inside a single RAM region on the active AP');
  return { address, words, vendor: map.vendor, device: map.device, ap };
}

export interface SramWindow { address: number; words: number }
export type NativeCapture = (ms: number, stop: () => boolean, receive?: SwoSink) => Promise<SwoRecording>;

// Binary poll header: done, u64 SRAM bytes, u32 snapshot length, u64 elapsed µs.
export async function captureNativeSwo(usb: Pick<ProbeXTauriUsbTransport, 'sessionCommand'>, baud: number,
  source: TraceSource, hz: number, memory: MemoryRead | undefined, ms: number, stop: () => boolean,
  receive?: SwoSink): Promise<SwoRecording> {
  if (stop() || !Number.isInteger(ms) || ms < 0 || ms > 0xffffffff) throw Error('Invalid or cancelled SWO capture');
  const ticket = crypto.getRandomValues(new Uint32Array(1))[0]!;
  const config = { baud, source, hz, ms, memory: memory ?? null };
  await usb.sessionCommand('swo_stream_start', { ticket, config }).catch(e => { throw Error(String(e)); });
  const ring = new Uint8Array(1024 * 1024);
  let total = 0;
  let sinkError: Error | undefined;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 15));
    const bytes = await usb.sessionCommand<ArrayBuffer>('swo_stream_poll', { ticket, stop: !!sinkError || stop() })
      .catch(e => { throw new SwoRestoreError('SWO: ' + String(e)); });
    if (bytes.byteLength < 21) throw new SwoRestoreError('Invalid SWO batch');
    const view = new DataView(bytes);
    const n = view.getUint32(9, true);
    if (n % 4 || n > (memory?.words ?? 0) * 4 || 21 + n > bytes.byteLength)
      throw new SwoRestoreError('Invalid RAM snapshot length');
    const chunk = new Uint8Array(bytes, 21 + n);
    total += chunk.length;
    const keep = chunk.subarray(-ring.length);
    const pos = (total - keep.length) % ring.length;
    ring.set(keep.subarray(0, ring.length - pos), pos);
    ring.set(keep.subarray(ring.length - pos));
    if (!sinkError && chunk.length) {
      try { await receive?.(chunk, total); }
      catch (e) { sinkError = e instanceof Error ? e : Error(String(e)); }
    }
    if (!view.getUint8(0)) continue;
    if (sinkError) throw sinkError;
    const data = ring.slice(0, Math.min(total, ring.length));
    if (total > ring.length) {
      const start = total % ring.length;
      data.set(ring.subarray(start));
      data.set(ring.subarray(0, start), ring.length - start);
    }
    const read = Number(view.getBigUint64(1, true));
    const micros = Number(view.getBigUint64(13, true));
    return { baud, total, data, targetRestored: 'kind' in source && source.kind === 'passive' ? undefined : true,
      swd: memory && { bytes: read, mbps: micros ? read / micros : 0, address: memory.address, snapshot: new Uint8Array(bytes.slice(21, 21 + n)) } };
  }
}
