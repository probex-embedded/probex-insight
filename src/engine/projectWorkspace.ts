// SPDX-License-Identifier: BSD-3-Clause
import { restoreSourcePoint } from './sourceBreakpoints';
import { watchPath, widthOf } from './watchTypes';
/**
 * Reusable Project Workspace (`.probex-proj`) & Smart ELF Reload Symbol Relocation Engine
 *
 * - Serializes/parses Git-friendly `.probex-proj` (v2) and legacy `.probex.json` (v1) files
 * - Automatically relocates breakpoints (by `symbolName + symbolOffset` or `sourceFile:line`),
 *   hardware watchpoints (by `label`), and Live Watch variables (by symbol `name`) whenever a
 *   recompiled ELF image shifts code/data addresses.
 */

import type {
  Breakpoint,
  SourceFile,
  ParsedElfImage,
  Watchpoint,
  WatchValueType,
  WorkspaceProfile,
} from '../types/debugger';

export interface BreakpointRelocationResult {
  breakpoints: Breakpoint[];
  relocatedCount: number;
  unchangedCount: number;
  unresolvedCount: number;
}

export interface WatchRelocationResult {
  watchVariables: Array<{
    name: string;
    address: number;
    type: WatchValueType;
    plotEnabled: boolean;
    haltOnly?: boolean;
    typeName?: string;
  }>;
  relocatedCount: number;
}

export interface WatchpointRelocationResult {
  watchpoints: Watchpoint[];
  relocatedCount: number;
}

function cleanCodeAddr(addr: number, isArm: boolean): number {
  return isArm ? (addr & ~1) >>> 0 : addr >>> 0;
}

/**
 * Compute symbolName + byte offset within that function for a newly created breakpoint,
 * so subsequent ELF reloads can relocate it accurately even when addresses shift.
 */
export function resolveBreakpointSymbolAnchor(
  address: number,
  elf: ParsedElfImage
): { symbolName?: string; symbolOffset?: number; sourceLocation?: string } {
  const isArm = elf.header.architecture === 'ARM_CORTEX_M';
  const clean = cleanCodeAddr(address, isArm);

  let matchedSym: { name: string; start: number; size: number } | null = null;
  for (const s of elf.symbols) {
    if (s.type !== 'FUNC' || s.value === 0) continue;
    const start = cleanCodeAddr(s.value, isArm);
    const size = Math.max(4, s.size);
    if (clean >= start && clean < start + size) {
      if (!matchedSym || size < matchedSym.size) {
        matchedSym = { name: s.name, start, size };
      }
    }
  }

  const inst = elf.instructions.find((ins) => cleanCodeAddr(ins.address, isArm) === clean);
  const sourceLocation =
    inst?.sourceFile && inst.sourceLine ? `${inst.sourceFile}:${inst.sourceLine}` : undefined;

  return {
    symbolName: matchedSym?.name,
    symbolOffset: matchedSym ? (clean - matchedSym.start) >>> 0 : 0,
    sourceLocation,
  };
}

/**
 * Logical source points must match their source context on rebuild.
 * For older workspace entries without a source anchor, try:
 *   1. `symbolName` + `symbolOffset`
 *   2. `sourceLocation` (`file:line`) match in `newElf.instructions`
 *   3. Fallback to original address if within executable section bounds
 */
export function relocateBreakpointsOnElf(
  existing: Breakpoint[],
  newElf: ParsedElfImage,
  rebuild = false,
  sources?: Map<string, SourceFile>
): BreakpointRelocationResult {
  const isArm = newElf.header.architecture === 'ARM_CORTEX_M';
  const boundaries = rebuild ? new Set(newElf.instructions.map(i => i.address)) : undefined;
  const ambiguous = new Set<string>();
  const funcMap = new Map<string, { start: number; size: number }>();
  for (const s of newElf.symbols) {
    if (s.type === 'FUNC' && s.value > 0) {
      const prior = funcMap.get(s.name);
      if (prior && prior.start !== cleanCodeAddr(s.value, isArm)) ambiguous.add(s.name);
      funcMap.set(s.name, {
        start: cleanCodeAddr(s.value, isArm),
        size: rebuild ? Math.max(1, s.size) : Math.max(4, s.size),
      });
    }
  }

  let relocatedCount = 0;
  let unchangedCount = 0;
  let unresolvedCount = 0;
  const relocated: Breakpoint[] = [];

  for (const bp of existing) {
    if (bp.temporary) continue;
    const prevAddr = cleanCodeAddr(bp.address, isArm);
    if (bp.sourceAnchor) {
      const file = sources?.get(bp.sourceAnchor.path);
      const point = (rebuild || sources !== undefined) && !file
        ? { ...bp, enabled: false, unresolved: true, extraAddresses: [], hitCount: 0 }
        : restoreSourcePoint(bp, newElf, file);
      if (point.unresolved) unresolvedCount++;
      else if (point.address !== prevAddr || point.sourceLocation !== bp.sourceLocation) relocatedCount++;
      else unchangedCount++;
      relocated.push(point);
      continue;
    }
    let nextAddr: number | null = null;

    const fn = bp.symbolName ? funcMap.get(bp.symbolName) : undefined;
    const offset = bp.symbolOffset ?? 0;
    if (fn && !ambiguous.has(bp.symbolName!) && offset >= 0 && offset < fn.size &&
        (!boundaries || boundaries.has(fn.start + offset))) {
      nextAddr = fn.start + offset;
    }

    // Never silently clamp an old offset into the middle of a different instruction.
    if (nextAddr === null && bp.sourceLocation) {
      const colon = bp.sourceLocation.lastIndexOf(':');
      const path = bp.sourceLocation.slice(0, colon).replaceAll('\\', '/');
      const line = Number(bp.sourceLocation.slice(colon + 1));
      if (colon > 0 && line > 0) {
        const matches = newElf.instructions.filter(i => i.sourceLine === line && i.sourceFile &&
          (!fn || ambiguous.has(bp.symbolName!) || (i.address >= fn.start && i.address < fn.start + fn.size)) &&
          (i.sourceFile.replaceAll('\\', '/') === path || i.sourceFile.replaceAll('\\', '/').endsWith('/' + path)));
        if (matches.length && new Set(matches.map(i => i.sourceFile)).size === 1)
          nextAddr = cleanCodeAddr(matches[0]!.address, isArm);
      }
    }
    if (!bp.symbolName && !bp.sourceLocation && boundaries?.has(prevAddr)) nextAddr = prevAddr;

    if (nextAddr !== null) {
      if (nextAddr !== prevAddr) relocatedCount++;
      else unchangedCount++;
      relocated.push({
        ...bp,
        address: nextAddr,
        hitCount: 0,
      });
    } else {
      unresolvedCount++;
      relocated.push({
        ...bp,
        enabled: rebuild ? false : bp.enabled,
        address: prevAddr,
        hitCount: 0,
      });
    }
  }

  return {
    breakpoints: relocated,
    relocatedCount,
    unchangedCount,
    unresolvedCount,
  };
}

/**
 * Relocate Live Watch variables onto a new ELF by matching global/static symbol names.
 */
export function relocateWatchVariablesOnElf(
  watchVars: Array<{
    name: string;
    address: number;
    type: WatchValueType;
    plotEnabled: boolean;
    haltOnly?: boolean;
    typeName?: string;
  }>,
  newElf: ParsedElfImage
): WatchRelocationResult {
  const symMap = new Map<string, number>();
  for (const s of newElf.symbols) {
    if (s.value > 0 && s.type !== 'FUNC') {
      symMap.set(s.name, s.value >>> 0);
    }
  }

  let relocatedCount = 0;
  const out = watchVars.flatMap((wv) => {
    if (/^[A-Za-z_]\w*(?:\[\d+\]|(?:\.\w+)+)$/.test(wv.name)) {
      const resolved = watchPath(newElf,wv.name);
      if (!resolved) return [];
      if (resolved.address !== wv.address) relocatedCount++;
      return [{...wv,...resolved}];
    }
    const matched = symMap.get(wv.name);
    if (matched !== undefined) {
      if (matched !== (wv.address >>> 0)) relocatedCount++;
      const decl = watchPath(newElf,wv.name);
      const type = decl && widthOf(decl.type) !== widthOf(wv.type) ? decl.type : wv.type;
      return { ...wv, type, address: matched };
    }
    return wv;
  });

  return { watchVariables: out, relocatedCount };
}

/**
 * Relocate hardware data watchpoints onto a new ELF by matching `label` against symbol names.
 */
export function relocateWatchpointsOnElf(
  watchpoints: Watchpoint[],
  newElf: ParsedElfImage
): WatchpointRelocationResult {
  const symMap = new Map<string, number>();
  for (const s of newElf.symbols) {
    if (s.value > 0) {
      symMap.set(s.name, s.value >>> 0);
    }
  }

  let relocatedCount = 0;
  const out = watchpoints.map((wp) => {
    if (wp.label && symMap.has(wp.label)) {
      const nextAddr = symMap.get(wp.label)!;
      if (nextAddr !== (wp.address >>> 0)) relocatedCount++;
      return { ...wp, address: nextAddr };
    }
    return wp;
  });

  return { watchpoints: out, relocatedCount };
}

/**
 * Parse a `.probex-proj` (v2) or `.probex.json` (v1) workspace file with validation.
 */
export function parseProjectWorkspaceJson(rawText: string): WorkspaceProfile {
  const parsed = JSON.parse(rawText) as Partial<WorkspaceProfile>;
  if (parsed.version !== 1 && parsed.version !== 2) {
    throw new Error('不支持的工作区工程文件版本（需要 .probex-proj v2 或 .probex.json v1）。');
  }
  return {
    version: parsed.version,
    format: 'probex-project',
    savedAt: parsed.savedAt ?? new Date().toISOString(),
    elfFileName: parsed.elfFileName ?? 'firmware.elf',
    architecture: parsed.architecture ?? 'ARM_CORTEX_M',
    selectedChipId: parsed.selectedChipId,
    svdFileName: parsed.svdFileName,
    flmFileName: parsed.flmFileName,
    rttCtrlAddr: typeof parsed.rttCtrlAddr === 'number' ? parsed.rttCtrlAddr >>> 0 : 0,
    breakpoints: Array.isArray(parsed.breakpoints) ? parsed.breakpoints : [],
    watchpoints: Array.isArray(parsed.watchpoints) ? parsed.watchpoints : [],
    watchVariables: Array.isArray(parsed.watchVariables) ? parsed.watchVariables : [],
    pathRules: Array.isArray(parsed.pathRules) ? parsed.pathRules : undefined,
    probexWsUrl: parsed.probexWsUrl ?? 'ws://127.0.0.1:3333',
    layout: parsed.layout,
  };
}
