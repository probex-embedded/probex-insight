// SPDX-License-Identifier: BSD-3-Clause
import type { ProbeXPeriodicSampleBatch } from './probeTypes';
import type { WatchVariable } from '../types/debugger';
import { readScalar, scopeLayout } from './watchTypes';

const PAGE = 512 * 1024;
const HEADER = 24;
const hex = Array.from({length: 256}, (_, i) => i.toString(16).padStart(2, '0'));
type Channel = Pick<WatchVariable, 'name' | 'address' | 'type'>;
type Page = { data?: ArrayBuffer };

// The connection owns this temporary database. Queue deletion immediately:
// IndexedDB waits for the open connection (and any active export) to close.
// WebViews without IndexedDB keep the same binary pages in memory.
function temporaryStore(): Promise<IDBDatabase | undefined> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const name = 'probex.scope.' + crypto.randomUUID();
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('pages');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      resolve(request.result);
      indexedDB.deleteDatabase(name);
    };
  }).catch(() => undefined);
}

function pageIo(db: IDBDatabase, index: number, data?: ArrayBuffer) {
  return new Promise<ArrayBuffer | undefined>((resolve, reject) => {
    const tx = db.transaction('pages', data ? 'readwrite' : 'readonly');
    const store = tx.objectStore('pages');
    const request = data ? store.add(data, index) : store.get(index);
    tx.oncomplete = () => data ? resolve(undefined) : resolve(request.result);
    tx.onabort = () => reject(tx.error ?? Error('Scope storage unavailable'));
  });
}

// The preview can roll over or be frozen independently. Store the original
// bytes, exact probe ticks and the display time, without allocating JS objects
// per archived row. Only the current page is mutable.
export class ScopeRecording {
  private readonly channels;
  private readonly layout;
  private readonly pages: Page[] = [];
  private readonly db = temporaryStore();
  private readonly buffer = new ArrayBuffer(PAGE);
  private readonly bytes = new Uint8Array(this.buffer);
  private readonly view = new DataView(this.buffer);
  private end = 0;
  private readers = 0;
  private disposed = false;
  private failed = false;
  private resident = 0;
  count = 0;

  constructor(channels: Channel[], private readonly onError: (message: string) => void) {
    this.channels = channels.map(({ name, type, address }) => ({ name, type, address }));
    this.layout = scopeLayout(this.channels);
  }

  private fail(message: string) {
    if (this.disposed || this.failed) return;
    this.failed = true;
    this.onError(message);
  }

  private seal() {
    const page: Page = { data: this.buffer.slice(0, this.end) };
    const index = this.pages.push(page) - 1;
    this.end = 0;
    this.resident++;
    void this.db.then(async db => {
      if (!db || (this.disposed && !this.readers)) return;
      await pageIo(db, index, page.data);
      page.data = undefined;
      this.resident--;
    }).catch(e => this.fail(String(e)));
    // Never evict uncommitted data to accommodate more samples. The current
    // command still drains and its remaining frames stay available to export.
    if (this.resident >= 256) this.fail('Scope storage cannot keep up');
  }

  append(batch: ProbeXPeriodicSampleBatch, gap = false) {
    const size = HEADER + batch.records.length * (16 + batch.sampleBytes);
    if (batch.sampleBytes !== this.layout.bytes || size > PAGE) throw Error('Invalid scope recording layout');
    if (this.end + size > PAGE) this.seal();
    const v = this.view;
    let p = this.end;
    v.setUint32(p, batch.records.length, true);
    v.setUint32(p + 4, batch.timerHz, true);
    v.setUint32(p + 8, batch.first ?? this.count, true);
    v.setUint32(p + 12, batch.burst ?? 0, true);
    v.setInt32(p + 16, batch.seq ?? -1, true);
    v.setUint32(p + 20, Number(gap) | (batch.late ? 2 : 0), true);
    p += HEADER;
    for (const record of batch.records) {
      v.setFloat64(p, record.timestampMs, true);
      if (typeof record.ticks === 'bigint') v.setBigUint64(p + 8, record.ticks, true);
      else {
        const ticks = record.ticks ?? Math.round(record.timestampMs * batch.timerHz / 1000);
        v.setUint32(p + 8, ticks, true);
        v.setUint32(p + 12, ticks / 0x100000000, true);
      }
      this.bytes.set(record.data, p + 16);
      p += 16 + batch.sampleBytes;
    }
    this.count += batch.records.length;
    this.end = p;
  }

  dispose() {
    this.disposed = true;
    if (!this.readers) void this.db.then(db => db?.close());
  }

  async csv() {
    // Pin exactly the prefix visible at click time, including the unsealed tail.
    const pages = this.pages.concat({ data: this.buffer.slice(0, this.end) });
    this.readers++;
    try {
      const db = await this.db;
      const columns = this.channels.map(c => '"' + c.name.replaceAll('"', '""') + '"');
      const parts: BlobPart[] = [['timestamp_ms', 'sample_index', ...columns,
        'burst', 'probe_index', 'frame_seq', 'ticks', 'timer_hz', 'gap', 'late', 'raw_le_hex'].join(',') + '\n'];
      let index = 0;
      for (const [key, page] of pages.entries()) {
        const buffer = page.data ?? (db && await pageIo(db, key));
        if (!buffer) throw Error('Missing raw scope page ' + key);
        const v = new DataView(buffer);
        let lines: string[] = [];
        let p = 0;
        while (p < buffer.byteLength) {
          const n = v.getUint32(p, true);
          const hz = v.getUint32(p + 4, true);
          const first = v.getUint32(p + 8, true);
          const burst = v.getUint32(p + 12, true);
          const seq = v.getInt32(p + 16, true);
          const flags = v.getUint32(p + 20, true);
          p += HEADER;
          for (let i = 0; i < n; i++) {
            const time = v.getFloat64(p, true);
            const ticks = v.getBigUint64(p + 8, true);
            p += 16;
            const values = this.channels.map((c, j) => readScalar(v, p + this.layout.offsets[j]!, c.type));
            let raw = '0x';
            for (let j = 0; j < this.layout.bytes; j++) raw += hex[v.getUint8(p++)];
            lines.push([time, index++, ...values, burst, first + i, seq < 0 ? '' : seq,
              ticks, hz, i ? 0 : flags & 1, flags >> 1, raw].join(','));
            if (lines.length >= 4096) {
              parts.push(new Blob([lines.join('\n') + '\n']));
              lines = [];
              await new Promise(resolve => setTimeout(resolve, 0));
            }
          }
        }
        if (lines.length) parts.push(new Blob([lines.join('\n') + '\n']));
      }
      return new Blob(parts, { type: 'text/csv;charset=utf-8' });
    } finally {
      this.readers--;
      if (this.disposed) this.dispose();
    }
  }
}
