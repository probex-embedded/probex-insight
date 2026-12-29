// SPDX-License-Identifier: BSD-3-Clause
import test from 'node:test';
import assert from 'node:assert/strict';
import { armSingleShot, channelDisplay, displayRange, resolveSweep, scopeRange, validScopeBounds } from '../src/engine/scopeDisplay';
import { WorkbenchSnapshot, emptyElf } from '../src/engine/workbenchSnapshot';
import { parseProjectWorkspaceJson, relocateWatchVariablesOnElf } from '../src/engine/projectWorkspace';
import { WaveformRingBuffer } from '../src/engine/waveformRingBuffer';

const channels = [{ id: 'dc' }, { id: 'signal' }];
const trigger = { mode: 'normal', channelId: 'signal', level: 0, edge: 'rising' } as const;
const sample = (cycle: number, signal: number) =>
  ({ cycle, timestampMs: cycle / 100, values: { dc: 1, signal } });
const periodic = (cycle: number) => sample(cycle, cycle % 40 < 20 ? 1 : -1);

test('fixed and one-sided scope bounds never move a specified zero or mutate the automatic range', () => {
  const auto = { min: -3, max: 5, shrinkSince: 10 };
  assert.equal(displayRange(auto, {}), auto);
  assert.deepEqual(displayRange(auto, { yMin: 0, yMax: 0.002 }), { min: 0, max: 0.002 });
  assert.deepEqual(displayRange(auto, { yMin: 0 }), { min: 0, max: 5 });
  assert.deepEqual(displayRange(auto, { yMax: 0 }), { min: -3, max: 0 });
  assert.deepEqual(displayRange(auto, { yMin: 7 }), { min: 7, max: 15 });
  assert.deepEqual(displayRange(auto, { yMax: -9 }), { min: -17, max: -9 });
  assert.deepEqual(auto, { min: -3, max: 5, shrinkSince: 10 });
  for (const [min, max] of [[NaN, 1], [0, Infinity], [1, 0], [0, 0], [-1e308, 1e308]]) {
    assert.equal(validScopeBounds(min, max), false);
    assert.equal(displayRange(auto, channelDisplay({ yMin: min, yMax: max })), auto);
  }
});

test('scope aliases survive ELF relocation by symbol and malformed project fields cannot replace a watch', () => {
  const profile = parseProjectWorkspaceJson(JSON.stringify({ version: 2, watchVariables: [
    { name: 'adc', address: 16, type: 'u32', plotEnabled: true, alias: '  电压 ', unit: ' mV ', yMin: 0, yMax: 3300 },
    { name: 'raw', address: 32, type: 'u32', plotEnabled: true, alias: 3, unit: {}, yMin: 'bad', yMax: 1 },
  ] }));
  const elf = { ...emptyElf, symbols: [{ name: 'adc', value: 64, type: 'OBJECT' },
    { name: '电压', value: 128, type: 'OBJECT' }] as typeof emptyElf.symbols };
  const cache = new WorkbenchSnapshot(elf);
  for (const w of relocateWatchVariablesOnElf(profile.watchVariables, elf).watchVariables) cache.restoreWatch(w);
  const [adc, raw] = cache.getSnapshot().watchVariables;
  assert.equal(adc!.address, 64);
  assert.equal(adc!.name, 'adc');
  assert.deepEqual(channelDisplay(adc!), { alias: '电压', unit: 'mV', yMin: 0, yMax: 3300 });
  assert.deepEqual(channelDisplay(raw!), channelDisplay({}));
  cache.setChannelDisplay(adc!.id, {});
  assert.deepEqual(channelDisplay(cache.getSnapshot().watchVariables[0]!), channelDisplay({}));
});

test('scope keeps the same phase through partial periods, irregular batches and ring wrap', () => {
  const ring = new WaveformRingBuffer(420);
  for (let i = 0; i < 1400; i++) {
    ring.pushSample(periodic(i));
    if (i < 330 || i % 7) continue;
    const win = resolveSweep(ring, [], 150, undefined, channels);
    assert.equal(win.sync?.channelId, 'signal');
    assert.equal(win.length, 150);
    assert.equal(win.triggerIdxInWindow, 52);
    const crossing = ring.getCycleAt(win.startLogical + win.triggerIdxInWindow);
    assert.equal(crossing % 40, 0);
    assert.ok(crossing + 97 <= i && crossing + 97 + 40 > i);
    const arr = ring.exportWindowSlice(0, ring.getLength(), ['signal', 'dc']);
    assert.deepEqual(resolveSweep(undefined, arr, 150, undefined, channels), win);
  }
});

test('manual edge and threshold take priority and never stretch an incomplete sweep', () => {
  const arr = Array.from({ length: 340 }, (_, i) => periodic(i));
  const falling = resolveSweep(undefined, arr, 150, { ...trigger, edge: 'falling' }, channels);
  assert.equal(falling.startLogical + falling.triggerIdxInWindow, 220);
  assert.equal(falling.length, 150);
  const armed = resolveSweep(undefined, arr, 150, { ...trigger, level: 2 }, channels);
  assert.equal(armed.trigState, 'armed');
  assert.equal(armed.triggerIdxInWindow, -1);
  const roll = resolveSweep(undefined, arr, 150, undefined, []);
  assert.equal(roll.startLogical, 190);
  assert.equal(roll.trigState, 'free');
});

test('single shot ignores old crossings after re-arm and waits for the post-trigger tail', () => {
  const ring = new WaveformRingBuffer(250);
  for (let i = 0; i < 401; i++) ring.pushSample(periodic(i));
  const baseline = ring.getTotalWritten();
  const resolve = () => resolveSweep(ring, [], 150, { ...trigger, mode: 'single' }, channels, undefined, baseline);
  for (let i = 401; i < 537; i++) ring.pushSample(periodic(i));
  assert.equal(resolve().trigState, 'armed');
  ring.pushSample(periodic(537));
  const win = resolve();
  assert.equal(win.trigState, 'triggered');
  assert.equal(ring.getCycleAt(win.startLogical + win.triggerIdxInWindow), 440);
});

test('automatic sync ignores missing values and chatter, and holds the level through small fluctuations', () => {
  const arr = Array.from({ length: 320 }, (_, i) => sample(i, i < 100 ? -1 : 1));
  arr[160] = sample(160, -0.01);
  arr[170] = sample(170, -1);
  arr[171] = sample(171, NaN);
  arr[180] = sample(180, -0.01);
  const win = resolveSweep(undefined, arr, 150, undefined, channels);
  assert.equal(win.startLogical + win.triggerIdxInWindow, 100);
  arr[190] = sample(190, 1.1);
  assert.equal(resolveSweep(undefined, arr, 150, undefined, channels, win.sync).sync?.level, 0);
  const flat = arr.map((_, i) => sample(i, 0));
  assert.equal(resolveSweep(undefined, flat, 150, undefined, channels).trigState, 'free');
});

test('vertical scaling resists noise, expands immediately and contracts after sustained change', () => {
  const scale = scopeRange(-1, 1, 0);
  assert.deepEqual(scopeRange(-1.05, 1.07, 100, scale), scale);
  const peak = scopeRange(-1, 8, 300, scale);
  assert.ok(peak.max > 8);
  const hold = scopeRange(-1, 1, 500, peak);
  assert.equal(hold.max, peak.max);
  assert.deepEqual(scopeRange(-1, 1, 1500, hold), scale);
});

test('fractional phase shifts lock to the interpolated crossing without altering samples', () => {
  for (const offset of [0, 0.25, 0.75]) {
    const arr = Array.from({ length: 320 }, (_, i) => sample(i, Math.max(-1, Math.min(1, i - 150 + offset))));
    const win = resolveSweep(undefined, arr, 150, undefined, channels);
    assert.equal(win.sampleOffset, offset);
    assert.equal(arr[win.startLogical + win.triggerIdxInWindow]!.values.signal, offset);
  }
  const short = Array.from({ length: 12 }, (_, i) => periodic(i));
  assert.equal(resolveSweep(undefined, short, 150, undefined, channels).displayLength, 150);
  assert.equal(resolveSweep(undefined, short, 150, undefined, []).displayLength, 12);
});

test('ten-second history retains every raw point beyond a 65k ring, including peaks and non-peak values', () => {
  for (const hz of [100, 1000, 12500, 100000, 200000, 300000]) {
    const ring = new WaveformRingBuffer();
    ring.clear(1e6 / hz);
    const count = hz * 10;
    const values = { input: 0 };
    const value = (i: number) => i === 991 ? 9999 : (i % 91) / 8;
    for (let i = 0; i <= count + 157; i++) {
      values.input = value(i);
      ring.push(i * 1000 / hz, i, values);
    }
    const view = ring.history.window();
    assert.equal(view.length, count + 1, String(hz));
    assert.equal(view.at(0).cycle, 157);
    assert.equal(view.at(count).cycle, count + 157);
    assert.equal(view.nearest(0.5), count / 2);
    assert.equal(view.at(100).values.input, value(257));
    assert.ok(view.trace('input', 900).some(page => page.some(p => p.value === 9999)));
    let i = 157;
    for (const s of view.samples()) {
      assert.equal(s.cycle, i);
      assert.equal(s.values.input, value(i++));
    }
    ring.clear();
    assert.equal(ring.history.window().length, 0);
    assert.equal(view.at(0).cycle, 157);
  }
});

test('popout history replaces partial pages, survives eviction and stays stable while frozen', () => {
  const host = new WaveformRingBuffer();
  const remote = new WaveformRingBuffer();
  host.clear(80);
  let last = 0;
  for (const end of [3000, 11001, 125001, 133555, 249999]) {
    const before = host.history.window();
    for (let i = last; i < end; i++) host.push(i * 0.08, i, { x: i, y: 2**32 - i });
    if (last) {
      assert.equal(before.length, Math.min(last, 125001));
      assert.equal(before.at(before.length - 1).values.x, last - 1);
    }
    const update = structuredClone(host.history.update(last || undefined));
    assert.ok(update.pages.length <= Math.ceil((end - last) / 4096) + 1);
    const snapshot = host.exportWindowSlice(host.getLength() - 400, host.getLength(), ['x', 'y']);
    remote.replaceSnapshot(snapshot, update);
    remote.replaceSnapshot(snapshot);
    const view = remote.history.window();
    assert.equal(remote.getLength(), 400);
    assert.equal(view.length, host.history.window().length);
    assert.equal(view.at(view.length - 1).cycle, end - 1);
    assert.equal(view.at(0).cycle, end - view.length);
    assert.equal(view.at(32).values.y, 2**32 - (end - view.length + 32));
    last = end;
  }
  host.clear();
  remote.replaceSnapshot([], host.history.update());
  assert.equal(remote.history.window().length, 0);
});

test('ten-second statistics use all raw values including isolated peaks on a page boundary', () => {
  const ring = new WaveformRingBuffer(400);
  ring.clear(100);
  for (let i = 0; i <= 110000; i++)
    ring.push(i / 10, i, { x: i === 9999 ? -100 : i === 16384 ? 1234 : 1 });
  const view = ring.history.window();
  assert.deepEqual(view.stats('x'), { min: 1, max: 1234, avg: (100000 + 1234) / 100001 });
  assert.ok(view.trace('x', 900).some(page => page.some(p => p.value === 1234)));
  assert.equal(view.stats('missing'), undefined);
  ring.push(11000.1, 110001, { x: 1235 });
  assert.equal(view.stats('x')?.max, 1234);
  assert.equal(ring.history.window().stats('x')?.max, 1235);
});

test('200 kHz scrolling reuses sealed pages and only reduces drawing vertices', () => {
  const ring = new WaveformRingBuffer(400);
  const cache = new WeakMap();
  ring.clear(5);
  const push = (i: number) => ring.push(i / 200, i, { x: i === 8192 ? -1 : i === 8193 ? 1e7 : i });
  for (let i = 0; i <= 2_000_000; i++) push(i);
  const held = ring.history.window();
  const narrow = held.trace('x', 640, cache);
  assert.ok(narrow.flat().length <= 4 * (640 + narrow.length), 'drawing scaled with sample count');
  assert.deepEqual(narrow[2]!.slice(0, 2).map(p => p.value), [-1, 1e7]);
  for (let i = 2_000_001; i <= 2_001_000; i++) push(i);
  const view = ring.history.window();
  const next = view.trace('x', 640, cache);
  assert.notEqual(next[0], narrow[0], 'left edge must be clipped again');
  assert.equal(next[0]![0]!.value, 1000);
  assert.equal(next[2], narrow[2], 'interior page projected more than once');
  assert.equal(next.at(-1)!.at(-1)!.value, 2_001_000);
  const wide = view.trace('x', 3840, cache);
  assert.ok(wide.flat().length > next.flat().length);
  assert.notEqual(wide[2], next[2]);
  assert.equal(held.at(held.length - 1).values.x, 2_000_000);
  assert.equal(view.length, 2_000_001);
  assert.equal(view.at(view.nearest(0.5)).values.x, 1_001_000);
  assert.equal(view.stats('x')!.max, 1e7);
});

test('missing values and time gaps break the live trace even inside a pixel or across pages', () => {
  const ring = new WaveformRingBuffer(64);
  ring.clear(5);
  for (let i = 0; i < 9000; i++) {
    ring.push((i + (i >= 6500 ? 20 : 0)) / 200, i, i === 4095 || i === 4521 ? {} : { x: i });
  }
  const points = ring.history.window().trace('x', 20).flat();
  assert.deepEqual(points.filter(p => p.breakBefore).map(p => p.value), [4096, 4522, 6500]);
});

const single = { ...trigger, mode: 'single' } as const;

test('single shot latches the first complete edge before a long burst overwrites the ring', () => {
  const ring = new WaveformRingBuffer(512);
  ring.clear(10);
  const captures: number[] = [];
  armSingleShot(ring, 400, single, win => {
    assert.equal(win.trigState, 'triggered');
    assert.equal(win.length, 400);
    captures.push(ring.getCycleAt(win.startLogical + win.triggerIdxInWindow));
  });
  for (let i = 0; i < 3333; i++) ring.pushSample(sample(i, i === 200 || i === 475 ? 1 : -1));
  assert.deepEqual(captures, [200]);
  const retained = new WaveformRingBuffer();
  for (let i = 0; i < 3333; i++) retained.pushSample(sample(i, i === 200 || i === 475 ? 1 : -1));
  const sweep = resolveSweep(retained, [], 400, single, channels);
  assert.equal(sweep.startLogical + sweep.triggerIdxInWindow, 200);
});

test('single shot rejects discontinuous edges and can be rearmed after a full capture', () => {
  const ring = new WaveformRingBuffer(512);
  ring.clear(10);
  const captures: number[] = [];
  const arm = () => armSingleShot(ring, 400, single, win => {
    captures.push(ring.getCycleAt(win.startLogical + win.triggerIdxInWindow));
  });
  arm();
  for (let i = 0; i < 1100; i++) {
    const v = [200, 400, 600].includes(i) ? 1 : -1;
    ring.push(i * 0.01 + (i >= 200 ? 100 : 0), i, { signal: v }, undefined, i === 400);
  }
  assert.deepEqual(captures, [600]);
  arm();
  for (let i = 1100; i < 1500; i++) ring.push(i * 0.01 + 100, i, { signal: i === 1150 ? 1 : -1 });
  assert.deepEqual(captures, [600, 1150]);
});

test('popout ignores duplicate or stale snapshots but catches edges between publications', () => {
  const host = new WaveformRingBuffer(), remote = new WaveformRingBuffer();
  host.clear(10);
  const rows = () => host.exportWindowSlice(host.getLength() - 400, host.getLength(), ['signal']);
  for (let i = 0; i < 400; i++) host.pushSample(sample(i, i === 140 ? 1 : -1));
  const first = rows();
  remote.replaceSnapshot(first, undefined, 1, 10);
  const baseline = remote.getTotalWritten();
  const captures: number[] = [];
  armSingleShot(remote, 400, single, win => {
    captures.push(remote.getCycleAt(win.startLogical + win.triggerIdxInWindow));
  });
  remote.replaceSnapshot(first, undefined, 1, 10);
  assert.equal(remote.getTotalWritten(), baseline);
  assert.equal(resolveSweep(remote, [], 400, single, channels, undefined, baseline).trigState, 'armed');
  for (let i = 400; i < 3600; i++)
    host.pushSample({ ...sample(i, [480, 540, 805].includes(i) ? 1 : -1), gapBefore: i === 480 });
  const pages = host.history.update();
  remote.replaceSnapshot(rows(), pages, 1, 10);
  remote.replaceSnapshot(rows(), pages, 1, 10);
  assert.deepEqual(captures, [540]);
  assert.equal(remote.getTotalWritten(), 3600);
  assert.equal(remote.getLength(), 400);
  remote.replaceSnapshot([sample(0, 0)], undefined, 2, 10);
  remote.replaceSnapshot(first, undefined, 1, 10);
  assert.equal(remote.getLength(), 1);
  assert.equal(remote.getCycleAt(0), 0);
});

test('clearing a capture releases old channel arrays and starts with clean gap markers', () => {
  const ring = new WaveformRingBuffer(16);
  for (let i = 0; i < 500; i++) {
    const id = 'sensor' + i;
    ring.push(0, i, { [id]: i });
    ring.push(1, i + 1, { [id]: i }, undefined, true);
    ring.clear(1000);
    assert.equal(ring.getChannelArray(id), undefined);
  }
  ring.push(0, 0, { current: 0 });
  ring.push(1, 1, { current: 1 });
  assert.ok(ring.continuous(1));
});

test('desktop recording uses returned page keys and keeps a pending export alive through disposal', async () => {
  const { ScopeRecording } = await import('../src/engine/scopeRecording');
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__TAURI_INTERNALS__');
  const pages = new Map<number, ArrayBuffer>();
  const reads: number[] = [];
  const errors: string[] = [];
  let closed = 0;
  const invoke = async (command: string, args: Uint8Array | { rid: number; key: number }) => {
    if (command === 'scope_pages_open') return 0xfedcba98;
    if (command === 'scope_pages_append') {
      assert(args instanceof Uint8Array);
      assert.equal(new DataView(args.buffer).getUint32(0, true), 0xfedcba98);
      const key = 42 - pages.size;
      pages.set(key, args.slice(4).buffer);
      return key;
    }
    assert(!('byteLength' in args));
    assert.equal(args.rid, 0xfedcba98);
    if (command === 'scope_pages_read') {
      assert.equal(closed, 0);
      reads.push(args.key);
      return pages.get(args.key);
    }
    assert.equal(command, 'scope_pages_close');
    closed++;
  };
  Object.defineProperty(globalThis, '__TAURI_INTERNALS__', { value: { invoke }, configurable: true });
  try {
    const rec = new ScopeRecording([{ name: 'word', type: 'u32', address: 0x20040000 }], e => errors.push(e));
    const data = new Uint8Array(4);
    const records = Array.from({ length: 256 }, (_, i) => ({ timestampMs: i, ticks: BigInt(i), data }));
    for (let n = 0; n < 256; n++) {
      data[0] = n;
      rec.append({ arch: 'ARM_CORTEX_M', records, timerHz: 1000, sampleBytes: 4 });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pages.size, 2);
    const exported = rec.csv();
    rec.dispose();
    const rows = (await (await exported).text()).trimEnd().split('\n');
    assert.equal(rows.length, 65537);
    assert.deepEqual(reads, [42, 41]);
    for (let n = 0; n < 256; n++) assert.equal(rows[1 + n * 256]!.split(',')[2], String(n));
    assert.deepEqual(errors, []);
    rec.dispose();
    assert.equal(closed, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, '__TAURI_INTERNALS__', previous);
    else Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__');
  }
});
