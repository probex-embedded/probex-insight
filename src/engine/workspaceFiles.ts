// SPDX-License-Identifier: BSD-3-Clause
export interface DiskFile { id: number; path: string; stamp: string; resolvedPath?: string }
export type PickKind = 'elf' | 'sources' | 'folder';
interface Host { invoke<T>(cmd: string, args: unknown): Promise<T> }
const host = () => (globalThis as { __TAURI_INTERNALS__?: Host }).__TAURI_INTERNALS__;
// An ELF parsed without a native index cannot authorize a desktop source
// read. Browser directory grants are only meaningful in the web app.
export function dwarfSourceAccess(id?: number) {
  if (!host()) return 'browser';
  return id && id > 0 ? 'native' : 'missing-index';
}
export const pickFiles = (kind: PickKind, preferred: string[]) =>
  host()?.invoke<DiskFile[]>('workspace_pick', { kind, preferred });
export async function readDwarfSource(id: number, pc: number, paths: string[], elfFile?: number, relocate = false) {
  const first = paths[0];
  if (!first) throw Error('没有可用的源码路径');
  const attempts = paths.map(path => ({ path, relocate: false }));
  if (relocate && elfFile !== undefined) attempts.push({ path: first, relocate: true });
  for (const attempt of attempts) {
    let disk: DiskFile;
    try {
      disk = await host()!.invoke<DiskFile>('probex_source_file', { id, pc, elfFile, ...attempt });
    } catch (error) {
      if (attempt === attempts.at(-1) || !/源码文件不存在|缺少 ELF 目录|源码路径需要映射|源码路径与行号表不匹配/.test(String(error))) throw error;
      continue;
    }
    return readSelected({ ...disk, path: first, resolvedPath: disk.path });
  }
  throw Error('没有可用的源码路径');
}

export function pickSourceDirectory() {
  return host()?.invoke<string | null>('workspace_source_directory', {});
}

export const versions = (ids: number[]) =>
  host()!.invoke<Record<number, string | null>>('workspace_stamps', { ids });
export function diskModified(disk: DiskFile) {
  return Math.floor(Number(disk.stamp.split('-')[1]) / 1e6);
}

export async function readSelected(disk: DiskFile): Promise<File & {disk: DiskFile}> {
  const bytes = await host()!.invoke<ArrayBuffer>('workspace_read', { id: disk.id, version: disk.stamp });
  return Object.assign(new File([bytes], disk.path.split('/').pop()!, { lastModified: diskModified(disk) }), { disk });
}

// A build often deletes the output or writes it in several passes.
export class StableChanges {
  private last = new Map<number, string>();
  changes(files: DiskFile[], stamps: Record<number, string | null>) {
    const result: DiskFile[] = [];
    for (const file of files) {
      const stamp = stamps[file.id];
      if (!stamp || stamp === file.stamp) this.last.delete(file.id);
      else if (this.last.get(file.id) === stamp) result.push({ ...file, stamp });
      else this.last.set(file.id, stamp);
    }
    return result;
  }
}
