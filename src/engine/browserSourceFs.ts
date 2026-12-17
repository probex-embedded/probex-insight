// SPDX-License-Identifier: BSD-3-Clause
import { sourcePath } from './sourcePaths';

export interface BrowserDirectoryHandleLike {
  readonly kind?: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string): Promise<BrowserDirectoryHandleLike>;
  getFileHandle(name: string): Promise<BrowserFileHandleLike>;
  values?(): AsyncIterable<BrowserDirectoryHandleLike | BrowserFileHandleLike>;
}

export interface BrowserFileHandleLike {
  readonly kind?: 'file';
  readonly name: string;
  getFile(): Promise<File>;
}

export interface BrowserSourceRootInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: 'directory' | 'files';
  readonly fileCount?: number;
}

interface DirectoryRoot {
  readonly id: string;
  readonly name: string;
  readonly kind: 'directory';
  readonly handle: BrowserDirectoryHandleLike;
  readonly mappedDirs: Set<string>;
}

interface FilesRoot {
  readonly id: string;
  readonly name: string;
  readonly kind: 'files';
  readonly byRelPath: Map<string, File>;
  readonly bySuffix: Map<string, File | null>;
  readonly fileCount: number;
  readonly mappedDirs: Set<string>;
}

type BrowserSourceRoot = DirectoryRoot | FilesRoot;

const IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'target',
  '__pycache__',
  '.vscode',
  '.idea',
  'dist',
  'out',
]);

const ALLOWED_SOURCE_EXT =
  /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|s|asm|ld|lds|icf|rs|py|txt|md|cmake|mk|json|yaml|yml|cfg|ini|toml|sh|Makefile)$/i;

let rootSeq = 1;
let revision = 0;
const roots: BrowserSourceRoot[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  revision++;
  for (const fn of listeners) fn();
}

export function getBrowserSourceRevision(): number {
  return revision;
}

export function subscribeBrowserSourceRoots(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export function hasBrowserSourceRoots(): boolean {
  return roots.length > 0;
}

export function listBrowserSourceRoots(): BrowserSourceRootInfo[] {
  return roots.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    fileCount: r.kind === 'files' ? r.fileCount : undefined,
  }));
}

export function removeBrowserSourceRoot(id: string): void {
  const idx = roots.findIndex((r) => r.id === id);
  if (idx < 0) return;
  roots.splice(idx, 1);
  notify();
}

export function clearBrowserSourceRoots(): void {
  if (!roots.length) return;
  roots.length = 0;
  notify();
}

function parentDirOf(rawPath: string): string {
  const norm = sourcePath(rawPath);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

export function registerBrowserDirectoryHandle(
  handle: BrowserDirectoryHandleLike,
  hintOriginalPath?: string,
): BrowserSourceRootInfo {
  const mappedDirs = new Set<string>();
  if (hintOriginalPath) {
    const dir = parentDirOf(hintOriginalPath);
    if (dir) mappedDirs.add(dir);
  }
  const existing = roots.find((r) => r.kind === 'directory' && r.handle === handle);
  if (existing && existing.kind === 'directory') {
    for (const d of mappedDirs) existing.mappedDirs.add(d);
    notify();
    return { id: existing.id, name: existing.name, kind: 'directory' };
  }
  const root: DirectoryRoot = {
    id: `bfs-dir-${rootSeq++}`,
    name: handle.name || 'workspace',
    kind: 'directory',
    handle,
    mappedDirs,
  };
  roots.unshift(root);
  notify();
  return { id: root.id, name: root.name, kind: 'directory' };
}

export async function pickBrowserDirectoryRoot(
  hintOriginalPath?: string,
): Promise<BrowserSourceRootInfo | null> {
  if (!supportsDirectoryPicker()) return null;
  const picker = (
    window as unknown as {
      showDirectoryPicker: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<BrowserDirectoryHandleLike>;
    }
  ).showDirectoryPicker;
  try {
    const handle = await picker({ mode: 'read' });
    return registerBrowserDirectoryHandle(handle, hintOriginalPath);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return null;
    throw err;
  }
}

export function registerBrowserFileList(
  fileList: FileList | File[],
  hintOriginalPath?: string,
): BrowserSourceRootInfo | null {
  const byRelPath = new Map<string, File>();
  const bySuffix = new Map<string, File | null>();
  let rootName = '';

  for (const file of Array.from(fileList)) {
    const relRaw = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const rel = sourcePath(relRaw).replace(/^\/+/, '');
    if (!rel) continue;
    const parts = rel.split('/');
    if (parts.some((seg) => IGNORED_SEGMENTS.has(seg))) continue;
    if (file.size > 2 * 1024 * 1024) continue;
    if (!ALLOWED_SOURCE_EXT.test(file.name) && file.name !== 'Makefile' && file.name !== 'CMakeLists.txt') {
      continue;
    }
    if (!rootName && parts.length > 1) rootName = parts[0]!;
    byRelPath.set(rel, file);
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      bySuffix.set(suffix, bySuffix.has(suffix) ? null : file);
    }
  }

  if (byRelPath.size === 0) return null;

  const mappedDirs = new Set<string>();
  if (hintOriginalPath) {
    const dir = parentDirOf(hintOriginalPath);
    if (dir) mappedDirs.add(dir);
  }

  const root: FilesRoot = {
    id: `bfs-files-${rootSeq++}`,
    name: rootName || 'sources',
    kind: 'files',
    byRelPath,
    bySuffix,
    fileCount: byRelPath.size,
    mappedDirs,
  };
  roots.unshift(root);
  notify();
  return { id: root.id, name: root.name, kind: 'files', fileCount: root.fileCount };
}

async function getFileAtSegments(
  rootHandle: BrowserDirectoryHandleLike,
  segments: string[],
): Promise<File | null> {
  if (!segments.length) return null;
  let dir = rootHandle;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (!seg || seg === '.' || seg === '..') return null;
    try {
      dir = await dir.getDirectoryHandle(seg);
    } catch {
      return null;
    }
  }
  const fileName = segments[segments.length - 1]!;
  if (!fileName || fileName === '.' || fileName === '..') return null;
  try {
    const fh = await dir.getFileHandle(fileName);
    return await fh.getFile();
  } catch {
    return null;
  }
}

function buildSuffixCandidates(
  candidatePath: string,
  rootName: string,
  allowBareBasename: boolean,
): string[][] {
  const norm = sourcePath(candidatePath).replace(/^(?:[A-Za-z]:)?\/+/, '');
  const parts = norm.split('/').filter((seg) => seg && seg !== '.' && seg !== '..');
  if (!parts.length) return [];

  const result: string[][] = [];
  const seen = new Set<string>();
  const push = (segs: string[]) => {
    if (!segs.length) return;
    if (segs.length === 1 && !allowBareBasename) return;
    const key = segs.join('/');
    if (seen.has(key)) return;
    seen.add(key);
    result.push(segs);
  };

  // 1. Highest priority: anchor directly on matching root directory name (e.g. `hpm_sdk/.../main.c` -> `.../main.c`).
  const rootLower = rootName.toLowerCase();
  for (let i = parts.length - 2; i >= 0; i--) {
    if (parts[i] === rootName) {
      push(parts.slice(i + 1));
    }
  }
  for (let i = parts.length - 2; i >= 0; i--) {
    if (parts[i]!.toLowerCase() === rootLower && parts[i] !== rootName) {
      push(parts.slice(i + 1));
    }
  }

  // 2. Fallback: longest-to-shortest path suffixes inside the mounted directory (handles renamed checkouts / CI prefixes).
  for (let i = 0; i < parts.length; i++) {
    push(parts.slice(i));
  }

  return result;
}

async function resolveInDirectoryRoot(
  root: DirectoryRoot,
  originalPath: string,
  candidates: string[],
  uniqueName: boolean,
): Promise<{ file: File; resolvedPath: string } | null> {
  const allowBasename = uniqueName || root.mappedDirs.has(parentDirOf(originalPath));
  const tried = new Set<string>();

  for (const candidate of candidates) {
    const segLists = buildSuffixCandidates(candidate, root.name, allowBasename);
    for (const segs of segLists) {
      const key = segs.join('/');
      if (tried.has(key)) continue;
      tried.add(key);
      const file = await getFileAtSegments(root.handle, segs);
      if (file) {
        return { file, resolvedPath: `${root.name}/${key}` };
      }
    }
  }
  return null;
}

function resolveInFilesRoot(
  root: FilesRoot,
  originalPath: string,
  candidates: string[],
  uniqueName: boolean,
): { file: File; resolvedPath: string } | null {
  const allowBasename = uniqueName || root.mappedDirs.has(parentDirOf(originalPath));

  for (const candidate of candidates) {
    const norm = sourcePath(candidate).replace(/^(?:[A-Za-z]:)?\/+/, '');
    const parts = norm.split('/').filter((seg) => seg && seg !== '.' && seg !== '..');
    if (!parts.length) continue;

    // Exact match including root folder name
    const direct = root.byRelPath.get(parts.join('/'));
    if (direct) return { file: direct, resolvedPath: parts.join('/') };

    // Anchor on root folder name
    for (let i = parts.length - 2; i >= 0; i--) {
      if (parts[i]!.toLowerCase() === root.name.toLowerCase()) {
        const rel = [root.name, ...parts.slice(i + 1)].join('/');
        const hit = root.byRelPath.get(rel);
        if (hit) return { file: hit, resolvedPath: rel };
      }
    }

    // Longest unique suffix match
    const minLen = allowBasename ? 1 : 2;
    for (let i = 0; i <= parts.length - minLen; i++) {
      const suffix = parts.slice(i).join('/');
      const hit = root.bySuffix.get(suffix);
      if (hit) {
        const rel = sourcePath((hit as File & { webkitRelativePath?: string }).webkitRelativePath || hit.name);
        return { file: hit, resolvedPath: rel };
      }
    }
  }
  return null;
}

/**
 * Resolves a DWARF source file on demand against all mounted browser source
 * roots (File System Access API directory handles or lazy `webkitdirectory` sets).
 */
export async function readBrowserDwarfSource(
  originalPath: string,
  candidates: string[],
  uniqueName: boolean,
): Promise<(File & { virtualPath?: string; resolvedPath?: string }) | null> {
  if (!roots.length) return null;
  const first = candidates[0];
  if (!first) return null;

  for (const root of roots) {
    const hit =
      root.kind === 'directory'
        ? await resolveInDirectoryRoot(root, originalPath, candidates, uniqueName)
        : resolveInFilesRoot(root, originalPath, candidates, uniqueName);
    if (hit) {
      return Object.assign(hit.file, { virtualPath: first, resolvedPath: hit.resolvedPath });
    }
  }
  return null;
}

/**
 * Collects up to `maxFiles` text source files from a mounted directory handle
 * (used only when no DWARF line index is present and the user wants to browse
 * arbitrary local files).
 */
export async function collectSampleFilesFromDirectory(
  rootId: string,
  maxFiles = 200,
): Promise<Array<File & { virtualPath?: string }>> {
  const root = roots.find((r) => r.id === rootId);
  if (!root || root.kind !== 'directory' || !root.handle.values) return [];
  const out: Array<File & { virtualPath?: string }> = [];

  const walk = async (dir: BrowserDirectoryHandleLike, prefix: string, depth: number) => {
    if (depth > 10 || out.length >= maxFiles || !dir.values) return;
    for await (const entry of dir.values()) {
      if (out.length >= maxFiles) break;
      if (IGNORED_SEGMENTS.has(entry.name)) continue;
      if (entry.kind === 'directory') {
        await walk(entry as BrowserDirectoryHandleLike, `${prefix}/${entry.name}`, depth + 1);
      } else if (
        entry.kind === 'file' &&
        (ALLOWED_SOURCE_EXT.test(entry.name) ||
          entry.name === 'Makefile' ||
          entry.name === 'CMakeLists.txt')
      ) {
        try {
          const file = await (entry as BrowserFileHandleLike).getFile();
          if (file.size <= 512 * 1024) {
            const relPath = `${prefix}/${entry.name}`;
            out.push(Object.assign(file, { virtualPath: relPath }));
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  await walk(root.handle, root.name, 0);
  return out;
}
