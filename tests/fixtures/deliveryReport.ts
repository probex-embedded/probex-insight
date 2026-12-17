// SPDX-License-Identifier: BSD-3-Clause
// Join step-delivery timings by request identity, never callback order.
// Keep signed clock estimates so millisecond quantization is visible rather than hidden by clamping.
type FrameSample = {
  session: number;
  serial: number;
  full: number;
  frames: number;
  firstAt?: number;
  firstState?: string;
  received?: number;
  dom?: number;
};

export function deliveryReport(lines: string[]) {
  const read = <T>(key: string): T[] => {
    const prefix = 'Delivery ' + key + ' ';
    const matches = lines.filter((line) => line.startsWith(prefix));
    if (matches.length !== 1) throw Error('Missing or duplicate delivery record ' + key);
    const raw = matches[0]!.slice(prefix.length);
    return JSON.parse(raw) as T[];
  };
  const index = (key: string) => {
    const map = new Map<string, number[]>();
    for (const [session, serial, ...data] of read<number[]>(key)) {
      const id = session + '/' + serial;
      if (map.has(id)) throw Error('Duplicate ' + key + ' ' + id);
      map.set(id, data);
    }
    return map;
  };
  const encoded = index('encoded');
  const callbacks = index('dispatch');
  const ids = new Set<string>();
  const samples = read<FrameSample>('frame-boundaries').map(
    ({ session, serial, full, frames, firstAt, firstState, received, dom }) => {
      const id = session + '/' + serial;
      if (ids.has(id) || !encoded.has(id) || !callbacks.has(id)) throw Error('Unmatched delivery ' + id);
      ids.add(id);
      const [entry] = callbacks.get(id)!;
      return {
        id,
        full,
        frames,
        firstAt,
        firstState,
        received,
        dom,
        encodedToCallback: (entry! * 1000 - encoded.get(id)![0]!) / 1000,
      };
    },
  );
  if (samples.length !== 63) throw Error('Expected 63 delivery samples');
  const sorted = samples.map((s) => s.encodedToCallback).sort((a, b) => a - b);
  if (!sorted.every(Number.isFinite)) throw Error('Invalid delivery timestamps');
  return {
    encodedToCallback: [sorted[31], sorted[59], sorted[62]],
    late: samples.filter((s) => s.frames > 1 || s.full > 20),
  };
}
