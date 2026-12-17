// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, SourceFile, SourcePathRule } from '../types/debugger';
import { sourcePath, sourceResolver } from './sourcePaths';

type Entry = {
  original: string;
  first: number;
  lines: Map<number, number[]>;
};
type Index = {
  entries: Map<string, Entry>;
  statements: Set<number>;
  lineAt: Map<number, number>;
  originalAt: Map<number, string>;
  counts: Map<string, number>;
  resolve: (path: string) => string;
  mapped: WeakMap<SourceFile, SourceFile>;
};

const indexes = new WeakMap<ParsedElfImage, WeakMap<SourcePathRule[], Index>>();

export function sourceIndex(elf: ParsedElfImage, rules: SourcePathRule[]): Index {
  let cache = indexes.get(elf);
  if (!cache) indexes.set(elf, cache = new WeakMap());
  const known = cache.get(rules);
  if (known) return known;
  const resolve = sourceResolver(rules);
  const entries = new Map<string, Entry>();
  const lineAt = new Map<number, number>();
  const originalAt = new Map<number, string>();
  function add(raw: string, line: number, address: number) {
    const path = resolve(raw);
    let entry = entries.get(path);
    if (!entry) entries.set(path, entry = { original: raw, first: address, lines: new Map() });
    lineAt.set(address, line);
    originalAt.set(address, raw);
    const addresses = entry.lines.get(line);
    if (addresses) addresses.push(address);
    else entry.lines.set(line, [address]);
  }
  for (const [pc, path, line] of elf.dwarfAddressLines ?? []) add(path, line, pc);
  for (const file of elf.sourceFiles) {
    for (const line of file.lines) for (const pc of line.addresses) add(file.path || file.name, line.line, pc);
  }
  const counts = new Map<string, number>();
  for (const path of entries.keys()) {
    const name = path.split('/').pop()!;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const index = { statements: new Set(elf.dwarfStatements), entries, lineAt, originalAt, resolve, counts, mapped: new WeakMap<SourceFile, SourceFile>() };
  cache.set(rules, index);
  return index;
}

export function sourceCatalog(elf: ParsedElfImage, rules: SourcePathRule[], loaded: SourceFile[]): SourceFile[] {
  const { entries } = sourceIndex(elf, rules);
  const paths = new Set(loaded.map(f => sourcePath(f.path || f.name)));
  const associated = new Set<number>();
  for (const file of loaded) {
    if (!file.fromDwarf) for (const line of file.lines) for (const pc of line.addresses) associated.add(pc);
  }
  const result = [...loaded];
  for (const [path, entry] of entries) {
    if (paths.has(path) || associated.has(entry.first)) continue;
    result.push({ name: path.split('/').pop()!, path, language: 'text', lines: [], indexedAddress: entry.first });
  }
  return result;
}

export function sourceVersion(file: SourceFile, elf: ParsedElfImage, original: string): SourceFile['version'] {
  const info = elf.sourceVersions?.[original];
  if (info?.md5 && file.digest) return info.md5 === file.digest ? 'verified' : 'mismatch';
  if (info?.size && file.byteLength !== undefined && info.size !== file.byteLength) return 'mismatch';
  if (info?.timestamp && file.modified && Math.floor(file.modified / 1000) !== info.timestamp) return 'changed';
  if (elf.modified && file.modified && file.modified > elf.modified) return 'newer';
  return undefined;
}
