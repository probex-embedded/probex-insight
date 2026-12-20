// SPDX-License-Identifier: BSD-3-Clause
import { SystemViewDecoder, type Packet } from './systemView';
import type { SystemViewSegment, SystemViewEvent, SystemViewLane } from '../types/debugger';

type Row = {
  id: number;
  startUs: number;
  endUs: number;
  code: number;
  context: number;
  running: number;
  payload: string;
};
const names = [
  'NOP',
  'Overflow',
  'ISR enter',
  'ISR exit',
  'Task start',
  'Task stop',
  'Task ready',
  'Task wait',
  'Task create',
  'Task info',
  'Trace start',
  'Trace stop',
  'Cycles',
  'Time',
  'Description',
  'Mark start',
  'Mark stop',
  'Idle',
  'ISR to scheduler',
  'Timer enter',
  'Timer exit',
  'Stack info',
  'Module',
  'Sample',
  'Init',
  'Resource',
  'Print',
  'Modules',
  'End call',
  'Task terminate',
];
const types: Record<number, SystemViewEvent['type']> = {
  2: 'ISR_ENTER',
  3: 'ISR_EXIT',
  18: 'ISR_EXIT',
  4: 'TASK_START',
  5: 'TASK_STOP',
  6: 'TASK_READY',
  7: 'TASK_STOP',
  17: 'TASK_START',
};
type Page = { start: number; end: number; offset: number; bytes: number; rows?: Row[] };
type IO = (op: string, offset: number, count: number, data: string) => Promise<string>;
const header = 'id,start_us,end_us,event_id,context_id,running_id,payload_hex,event,context\n';
const bytes = (s: string) => new TextEncoder().encode(s).length;
const pageSize = 1024;
let writes = Promise.resolve();

function desktopFile(): IO | undefined {
  const tauri = (globalThis as typeof globalThis & { __TAURI_INTERNALS__?: import('./probeTypes').TauriInternalsLike }).__TAURI_INTERNALS__;
  if (!tauri) return;
  const id = crypto.randomUUID().replaceAll('-', '');
  return (op, offset, count, data) => tauri.invoke('trace_io', { op, id, offset, count, data });
}

// Pages in the hot ring can be evicted only after they have been submitted
// for archiving. The time index stays resident for random access.
export class TraceArchive {
  readonly capacity = 65536;
  total = 0;
  lost = 0;
  channel = -1;
  gaps = 0;
  evicted = 0;
  path = '';
  error = '';
  duration = 0;
  private pages: Page[] = [];
  private tail: Row[] = [];
  private boot = {decoder: new SystemViewDecoder(), base: 0, shift: 0};
  private decoder = new SystemViewDecoder();
  private hz = 0;
  private ticks = 0;
  private base = 0;
  private shift = 0;
  private current = 0;
  private irqStack: number[] = [];
  private contexts = new Map<number, SystemViewLane>();
  get lanes() {
    return Array.from(this.contexts.values());
  }
  private lane(key: number, name?: string, priority = 0) {
    if (!key) return;
    if (this.contexts.has(key) && !name) return;
    const label = name || (key < 0 ? 'IRQ ' + (-key - 1) : '0x' + key.toString(16));
    this.contexts.set(key, {
      id: String(key),
      name: label,
      shortName: label.slice(0, 15),
      priority,
      kind: key < 0 ? 'isr' : key === 2 ** 32 || label.toLowerCase() === 'idle' ? 'idle' : 'task',
      colorIdx: this.contexts.get(key)?.colorIdx ?? this.contexts.size % 8,
    });
  }
  private label(key: number) {
    return this.contexts.get(key)?.name ?? 'System';
  }
  feed(data: Uint8Array, channel: number) {
    if (channel < 0) {
      // A target started at boot may only publish names during task creation.
      // Do not add these pre-session events to the capture.
      // A WebUSB read can end in the middle of a task-info record.
      const boot = this.boot;
      boot.decoder.feed(data, (p) => {
        if (p.id === 24) {
          boot.base = p.args[2] ?? 0;
          boot.shift = p.args[3] ?? 0;
        }
        if (p.id === 9) this.lane((boot.base + p.args[0]! * 2 ** boot.shift) >>> 0, p.text, p.args[1]);
      });
      return;
    }
    this.channel = channel;
    this.decoder.feed(data, (p) => this.record(p));
  }
  record(p: Packet) {
    const { id: code, args } = p;
    if (this.finished) return;
    if (code === 24) {
      if (args.length < 4) throw Error('Incomplete SystemView INIT');
      this.hz = args[0]!;
      this.base = args[2]!;
      this.shift = args[3]!;
      if (!this.hz || this.shift > 31) throw Error('无效的 SystemView INIT');
    }
    if (this.hz) this.ticks += p.delta;
    this.duration = this.hz ? (this.ticks * 1e6) / this.hz : 0;
    const prev = this.tail.at(-1);
    if (prev && code !== 1) prev.endUs = this.duration;
    const task = (this.base + args[0]! * 2 ** this.shift) >>> 0;
    let context = this.current;
    switch (code) {
      case 1:
        this.lost += args[0]!;
        this.gaps++;
        this.current = 0;
        this.irqStack = [];
        context = 0;
        break;
      case 2:
        this.irqStack.push(this.current);
        context = this.current = -args[0]! - 1;
        this.lane(context);
        break;
      case 3:
        this.current = this.irqStack.pop() ?? 0;
        break;
      case 18:
        this.irqStack.pop();
        this.current = 0;
        break;
      case 4:
        context = this.current = task;
        this.lane(task);
        break;
      case 5:
      case 11:
        this.current = 0;
        break;
      case 6:
      case 7:
      case 8:
      case 21:
      case 29:
        context = task;
        this.lane(task);
        break;
      case 9:
        context = task;
        this.lane(task, p.text, args[1]);
        break;
      case 17:
        context = this.current =
          Array.from(this.contexts).find(([, lane]) => lane.name.toLowerCase() === 'idle')?.[0] ?? 2 ** 32;
        this.lane(context, 'Idle');
        break;
    }
    if (this.tail.length === pageSize) this.seal();
    if (!this.tail.length && this.pages.length >= this.capacity / pageSize) {
      const drop = this.pages[this.pages.length - this.capacity / pageSize]!;
      this.evicted += drop.rows!.length;
      drop.rows = undefined;
    }
    this.tail.push({
      id: ++this.total,
      startUs: this.duration,
      endUs: this.duration,
      context,
      code,
      running: this.current,
      payload: p.payload,
    });
  }
  private offset = bytes(header);
  private pending = 0;
  private writtenRows = 0;
  private writtenBytes = 0;
  private flushedAt = 0;
  private io?: IO;
  private finished = false;
  private lastWrite = Promise.resolve();

  constructor(io = desktopFile()) {
    this.io = io;
    if (io) this.queue('create', 0, header);
  }
  private queue(op: string, offset: number, data: string) {
    if (!this.io || this.error) return;
    if (this.pending >= 32) {
      this.error = '磁盘写入积压，归档已停止';
      return;
    }
    this.pending++;
    this.lastWrite = writes = writes
      .then(async () => {
        if (this.error) return;
        const path = await this.io!(op, offset, 0, data);
        if (op === 'create') this.path = path;
      })
      .catch((e) => {
        this.error = String(e);
      })
      .finally(() => {
        this.pending--;
      });
  }
  private csv(rows: Row[]) {
    return rows
      .map((r) => {
        const name = this.label(r.context)
          .replace(/[\r\n]/g, ' ')
          .replace(/"/g, '""')
          .replace(/^[=+@-]/, "'$&");
        return (
          [
            r.id,
            r.startUs,
            r.endUs,
            r.code,
            r.context,
            r.running,
            r.payload,
            names[r.code] ?? 'Event ' + r.code,
            '"' + name + '"',
          ].join(',') + '\n'
        );
      })
      .join('');
  }
  // Periodically archive completed intervals even on low-frequency kernels.
  flush() {
    if (this.duration - this.flushedAt < 1e6 || this.finished) return;
    this.flushedAt = this.duration;
    this.append(Math.max(0, this.tail.length - 1));
  }
  private append(end: number) {
    if (end <= this.writtenRows) return;
    const data = this.csv(this.tail.slice(this.writtenRows, end));
    this.queue('append', this.offset + this.writtenBytes, data);
    this.writtenBytes += bytes(data);
    this.writtenRows = end;
  }
  private seal() {
    const rows = this.tail;
    if (!rows.length) return;
    this.append(rows.length);
    this.pages.push({
      start: rows[0]!.startUs,
      end: rows.at(-1)!.endUs,
      offset: this.offset,
      bytes: this.writtenBytes,
      rows,
    });
    this.offset += this.writtenBytes;
    this.writtenRows = this.writtenBytes = 0;
    this.tail = [];
  }
  finish() {
    if (this.finished) return;
    this.finished = true;
    this.seal();
    if (!this.hz || this.decoder.incomplete)
      this.error ||= !this.hz ? '没有收到 SystemView INIT' : 'SystemView 末包不完整';
  }
  get cached() {
    return this.total - this.evicted;
  }
  get saving() {
    return this.pending > 0;
  }
  async exportCsv() {
    const offset = this.offset + this.writtenBytes,
      tail = this.csv(this.tail.slice(this.writtenRows));
    await this.lastWrite;
    if (this.error) throw Error(this.error);
    if (!this.io) throw Error('完整归档需要桌面版');
    return this.io('export', offset, 0, tail);
  }
  private event(r: Row): SystemViewEvent {
    return {
      id: r.id,
      timestampUs: r.startUs,
      laneId: String(r.context),
      contextName: this.label(r.context),
      type: types[r.code] ?? 'USER',
      apiName: names[r.code] ?? 'Event ' + r.code,
      detail: r.payload,
    };
  }
  private async load(p: Page) {
    if (p.rows) return p.rows;
    await this.lastWrite;
    if (!this.io || this.error) throw Error(this.error || '历史区间已离开内存窗口');
    const csv = await this.io('read', p.offset, p.bytes, '');
    return csv
      .trimEnd()
      .split('\n')
      .map((line) => {
        const parts = line.split(',', 7);
        const [id, startUs, endUs, code, context, running] = parts.slice(0, 6).map(Number);
        if (id === undefined || startUs === undefined || endUs === undefined || code === undefined ||
            context === undefined || running === undefined || parts[6] === undefined)
          throw Error('Incomplete trace row');
        return { id, startUs, endUs, code, context, running, payload: parts[6] };
      });
  }
  async range(from: number, to: number) {
    const rows: Row[] = [];
    let lo = 0,
      hi = this.pages.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.pages[mid]!.end < from) lo = mid + 1;
      else hi = mid;
    }
    const take = (page: Row[]) => {
      for (const r of page) if (r.endUs >= from && r.startUs <= to) rows.push({ ...r });
    };
    for (let i = lo; i < this.pages.length && this.pages[i]!.start <= to; i++)
      take(await this.load(this.pages[i]!));
    take(this.tail);
    const segments: SystemViewSegment[] = [];
    for (const row of rows) {
      if (!row.running || row.startUs === row.endUs) continue;
      const laneId = String(row.running);
      const prev = segments.at(-1);
      if (prev && prev.laneId === laneId && prev.endUs === row.startUs && row.code !== 4)
        prev.endUs = row.endUs;
      else
        segments.push({
          id: row.id,
          laneId,
          startUs: row.startUs,
          endUs: row.endUs,
          label: this.label(row.running),
        });
    }
    return { segments, events: rows.filter((r) => r.startUs >= from).map((r) => this.event(r)) };
  }
}
