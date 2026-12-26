// SPDX-License-Identifier: BSD-3-Clause
import { md5 } from 'js-md5';
import type { Breakpoint, ParsedElfImage, SourceAnchor, SourceFile, SourcePathRule } from '../types/debugger';
import { sourceIndex, sourceVersion } from './sourceIndex';
import { sourceCandidates, sourcePath } from './sourcePaths';
import { dwarfSourceAccess, readDwarfSource } from './workspaceFiles';
import { hasBrowserSourceRoots, readBrowserDwarfSource } from './browserSourceFs';
import { sourceText } from './sourceText';

const noRules: SourcePathRule[] = [];
const digest = (text: string) => md5(text.trim());

export function matchesPoint(bp: Breakpoint, address: number) {
  return !bp.unresolved && (bp.address === address || !!bp.extraAddresses?.includes(address));
}

export function statementLocations(elf: ParsedElfImage, path: string, line: number) {
  const index = sourceIndex(elf, noRules);
  const pcs = index.entries.get(sourcePath(path))?.lines.get(line) ?? [];
  const starts = pcs.filter(pc => index.statements.has(pc));
  // Old line tables may have no is_stmt rows. Use the first instruction
  // of each disjoint range, never every instruction in a straight line.
  if (starts.length) return [...new Set(starts)];
  const addresses = new Set(pcs);
  if (!addresses.size) return [];
  const result: number[] = [];
  let end: number | undefined;
  for (const inst of elf.instructions) {
    if (!addresses.has(inst.address)) continue;
    if (inst.address !== end) result.push(inst.address);
    end = inst.address + inst.size;
  }
  return result;
}

export function makeSourceAnchor(file: SourceFile, path: string, line: number): SourceAnchor | undefined {
  const row = file.lines[line - 1];
  if (!row?.text.trim()) return;
  return { path, line, digest: digest(row.text),
    before: line > 1 ? digest(file.lines[line - 2]!.text) : undefined,
    after: line < file.lines.length ? digest(file.lines[line]!.text) : undefined };
}

export function restoreSourcePoint(bp: Breakpoint, elf: ParsedElfImage, file?: SourceFile) {
  const anchor = bp.sourceAnchor!;
  const pending = { ...bp, enabled: false, unresolved: true, extraAddresses: [], hitCount: 0 };
  if (typeof anchor.path !== 'string' || !Number.isInteger(anchor.line)) return pending;
  let next = anchor;
  if (file) {
    if (sourceVersion(file, elf, anchor.path) === 'mismatch') return pending;
    const rows = file.lines.filter(row => digest(row.text) === anchor.digest);
    const matches = rows.length <= 1 ? rows : rows.filter(row => {
      const candidate = makeSourceAnchor(file, anchor.path, row.line);
      return candidate && candidate.before === anchor.before && candidate.after === anchor.after;
    });
    if (matches.length !== 1) return pending;
    next = makeSourceAnchor(file, anchor.path, matches[0]!.line)!;
  }
  const [address, ...extraAddresses] = statementLocations(elf, next.path, next.line);
  if (address === undefined) return pending;
  return { ...bp, address, extraAddresses, sourceAnchor: next, unresolved: false, hitCount: 0,
    sourceLocation: next.path.split('/').pop() + ':' + next.line };
}

// Read only files that have a logical breakpoint, after the new ELF is active.
export async function breakpointSources(elf: ParsedElfImage, points: Breakpoint[], rules: SourcePathRule[]) {
  const files = new Map<string, SourceFile>();
  if (!points.some(bp => bp.sourceAnchor)) return files;
  const index = sourceIndex(elf, rules);
  for (const { sourceAnchor } of points) {
    if (typeof sourceAnchor?.path !== 'string' || files.has(sourceAnchor.path)) continue;
    const raw = sourceAnchor.path;
    const path = index.resolve(raw);
    const entry = index.entries.get(path);
    if (!entry) continue;
    const access = dwarfSourceAccess(elf.nativeImageId);
    if (access === 'missing-index' || (access === 'browser' && !hasBrowserSourceRoots())) continue;
    try {
      const unique = index.counts.get(path.split('/').pop()!) === 1;
      const candidates = sourceCandidates(raw, path, rules, unique);
      const file = access === 'native' && elf.nativeImageId
        ? await readDwarfSource(elf.nativeImageId, entry.first, candidates, elf.disk?.id, path === sourcePath(raw))
        : await readBrowserDwarfSource(raw, candidates, unique);
      if (file) files.set(raw, await sourceText(file));
    } catch { /* Ambiguous or unavailable source stays unresolved. */ }
  }
  return files;
}
