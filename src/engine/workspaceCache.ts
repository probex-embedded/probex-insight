// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, SourceFile, WorkspaceProfile } from '../types/debugger';

export type WorkspaceView = WorkspaceProfile & {
  mode?: import('../types/debugger').CodeViewMode;
  autoSplitSource?: boolean;
  tabs?: string[];
  selected?: string | null;
  memory?: number | null;
  probe?: string;
  attach?: { kind: number; clockHz: number; serial: string; chip: string };
};

export const cacheEnabled = () => import.meta.env?.VITE_NO_WORKSPACE !== '1' &&
  !!(globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ &&
  localStorage.getItem('probex.cache.disabled') !== '1';

export async function workspaceKey(name: string, bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return encodeURIComponent(name) + '.' + Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

export const profileKey = (key: string) => 'probex.profile.v2.' + key;

export function readProfile(key: string, elf: ParsedElfImage): WorkspaceView | undefined {
  try {
    const raw = localStorage.getItem(profileKey(key)) ??
      (!localStorage.getItem('probex.migrated.' + elf.fileName) ? localStorage.getItem('probex.profile.v1.' + elf.fileName) : null);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved.elfFileName !== elf.fileName || saved.architecture !== elf.header.architecture ||
        ![1,2].includes(saved.version)) return;
    const address = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
    if (!Array.isArray(saved.breakpoints) || !Array.isArray(saved.watchpoints) ||
        !saved.breakpoints.every((b: WorkspaceProfile['breakpoints'][number]) => address(b?.address)) ||
        !saved.watchpoints.every((w: WorkspaceProfile['watchpoints'][number]) => address(w?.address) &&
          [1,2,4].includes(w.size) && ['read','write','rw'].includes(w.access))) return;
    if (saved.pathRules && (!Array.isArray(saved.pathRules) ||
        !saved.pathRules.every((r: NonNullable<WorkspaceProfile['pathRules']>[number]) =>
          typeof r?.fromPrefix === 'string' && typeof r?.toPrefix === 'string'))) return;
    return saved;
  } catch { return; }
}

export function sameBuildFamily(a: ParsedElfImage, b: ParsedElfImage) {
  if (!a.fileSize || a.fileName !== b.fileName || a.header.architecture !== b.header.architecture) return false;
  const paths = a.dwarfStats?.files, next = b.dwarfStats?.files;
  if (!paths?.length || paths.length !== next?.length || paths.some((p, i) => p !== next[i])) return false;
  return /[/\\]/.test(paths[0]!);
}

type CachedSource = Pick<SourceFile, 'name' | 'path' | 'language' | 'digest' | 'byteLength' | 'modified'> & { text: string };
type LastImage = { key: string; name: string; bytes: Uint8Array };
let db: Promise<IDBDatabase> | undefined;
function openCache() {
  return db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('probex.workspace', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('files');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(Error('工作区缓存被占用'));
  });
}

async function files<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const connection = await openCache();
  return new Promise<T>((resolve, reject) => {
    const tx = connection.transaction('files', mode);
    const request = action(tx.objectStore('files'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export async function lastImage(): Promise<LastImage | undefined> {
  if (cacheEnabled()) return files('readonly', s => s.get('last'));
}

export async function cachedSources(key: string): Promise<SourceFile[]> {
  if (!cacheEnabled()) return [];
  const rows: CachedSource[] = await files('readonly', s => s.get(key)) ?? [];
  return rows.map(({text, ...file}) => ({
    ...file, isLocalMounted: true,
    lines: text.split('\n').map((line, i) => ({ line: i+1, file: file.name, text: line, addresses: [] })),
  }));
}

// Serialize only on file changes. Install source text and the last image in one transaction.
let savedImage: ParsedElfImage | undefined;
let savedSources: SourceFile[] | undefined;
let pending = Promise.resolve();
export function saveFiles(key: string, elf: ParsedElfImage, sources: SourceFile[]) {
  if (!cacheEnabled() || (savedImage === elf && savedSources === sources)) return pending;
  const imageChanged = savedImage !== elf;
  savedImage = elf;
  savedSources = sources;
  pending = pending.catch(() => {}).then(async () => {
    if (!cacheEnabled()) return;
    const rows = sources.filter(f => !f.fromDwarf).map(f => ({ name:f.name, path:f.path, language:f.language, digest:f.digest, byteLength:f.byteLength, modified:f.modified, text:f.lines.map(l => l.text).join('\n') }));
    await files('readwrite', store => {
      if (imageChanged) store.put({key, name:elf.fileName, bytes:elf.rawBytes}, 'last');
      return store.put(rows, key);
    });
  }).catch(error => {
    savedImage = undefined;
    savedSources = undefined;
    throw error;
  });
  return pending;
}

export async function disableCache() {
  localStorage.setItem('probex.cache.disabled', '1');
  await pending.catch(() => {});
  await files('readwrite', store => store.clear());
  savedImage = undefined;
  savedSources = undefined;
}

export function enableCache() {
  localStorage.removeItem('probex.cache.disabled');
}
