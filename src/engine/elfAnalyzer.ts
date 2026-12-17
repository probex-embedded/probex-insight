// SPDX-License-Identifier: BSD-3-Clause
/**
 * ELF Firmware Bloat Treemap & Static Stack-Depth Analyzer
 *
 * - Builds a proportional visual Treemap of Flash (ROM) & SRAM symbol/section footprint
 *   so engineers can immediately spot oversized functions, lookup tables, or static buffers.
 * - Parses GCC `-fstack-usage` (`.su`) files and estimates worst-case call-chain stack depth
 *   by combining per-function frame sizes (from `.su` or prologue disassembly SP decrements)
 *   with branch/call target edges (`BL`/`CALL`/`JAL`).
 */

import { ElfSymbol, ParsedElfImage } from '../types/debugger';
import { demangleCppSymbol } from './demangler';

export interface TreemapItem {
  id: string;
  name: string;
  demangledName: string;
  sectionName: string;
  region: 'FLASH' | 'RAM';
  address: number;
  size: number;
  percent: number;
  symbol?: ElfSymbol;
}

export interface TreemapRect {
  item: TreemapItem;
  x: number; // 0..100 (%)
  y: number; // 0..100 (%)
  w: number; // 0..100 (%)
  h: number; // 0..100 (%)
}

export interface StaticStackEntry {
  functionName: string;
  demangledName: string;
  address: number;
  selfBytes: number;
  worstCaseBytes: number;
  qualifier: 'static' | 'dynamic' | 'bounded' | 'estimated';
  sourceHint?: string;
  callees: string[];
}

/**
 * Extracts ranked Flash or RAM items from symbols (falling back to sections if stripped).
 */
export function buildElfFootprintItems(
  elf: ParsedElfImage,
  region: 'FLASH' | 'RAM',
  limit = 32
): TreemapItem[] {
  const secRegionByName = new Map<string, 'FLASH' | 'RAM' | 'META'>();
  for (const s of elf.sections) {
    secRegionByName.set(s.name, s.region);
  }

  const items: TreemapItem[] = [];
  for (const sym of elf.symbols) {
    if (sym.size <= 0) continue;
    const secReg = secRegionByName.get(sym.sectionName);
    const inferredReg: 'FLASH' | 'RAM' =
      secReg === 'FLASH'
        ? 'FLASH'
        : secReg === 'RAM'
        ? 'RAM'
        : sym.type === 'FUNC'
        ? 'FLASH'
        : 'RAM';
    if (inferredReg !== region) continue;
    items.push({
      id: `${sym.index}-${sym.name}`,
      name: sym.name,
      demangledName: demangleCppSymbol(sym.name),
      sectionName: sym.sectionName,
      region,
      address:
        elf.header.architecture === 'ARM_CORTEX_M' && sym.type === 'FUNC'
          ? (sym.value & ~1) >>> 0
          : sym.value >>> 0,
      size: sym.size,
      percent: 0,
      symbol: sym,
    });
  }

  // Fallback for stripped ELFs: build treemap directly from section headers
  if (items.length === 0) {
    for (const s of elf.sections) {
      if (s.region !== region || s.size <= 0) continue;
      items.push({
        id: `sec-${s.index}-${s.name}`,
        name: s.name || `sec_${s.index}`,
        demangledName: s.name || `sec_${s.index}`,
        sectionName: s.name,
        region,
        address: s.addr >>> 0,
        size: s.size,
        percent: 0,
      });
    }
  }

  items.sort((a, b) => b.size - a.size);
  const top = items.slice(0, limit);
  const total = top.reduce((acc, it) => acc + it.size, 0) || 1;
  for (const it of top) {
    it.percent = (it.size / total) * 100;
  }
  return top;
}

/**
 * Computes a clean binary-partitioned Treemap layout in percentage coordinates (0..100).
 */
export function computeTreemapLayout(items: TreemapItem[]): TreemapRect[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => b.size - a.size);
  const rects: TreemapRect[] = [];

  const layoutSlice = (
    subset: TreemapItem[],
    x: number,
    y: number,
    w: number,
    h: number
  ) => {
    if (subset.length === 0 || w <= 0 || h <= 0) return;
    if (subset.length === 1) {
      rects.push({ item: subset[0]!, x, y, w, h });
      return;
    }

    const total = subset.reduce((s, it) => s + it.size, 0) || 1;
    let acc = 0;
    let splitIdx = 1;
    for (let i = 0; i < subset.length - 1; i++) {
      acc += subset[i]!.size;
      if (acc >= total * 0.48) {
        splitIdx = i + 1;
        break;
      }
      splitIdx = i + 1;
    }

    const left = subset.slice(0, splitIdx);
    const right = subset.slice(splitIdx);
    const leftRatio = (left.reduce((s, it) => s + it.size, 0) || 1) / total;

    if (w >= h) {
      const lw = w * leftRatio;
      layoutSlice(left, x, y, lw, h);
      layoutSlice(right, x + lw, y, w - lw, h);
    } else {
      const lh = h * leftRatio;
      layoutSlice(left, x, y, w, lh);
      layoutSlice(right, x, y + lh, w, h - lh);
    }
  };

  layoutSlice(sorted, 0, 0, 100, 100);
  return rects;
}

/**
 * Parses GCC `-fstack-usage` (`.su`) output lines:
 *   `src/pid.c:42:6:pid_compute_step\t48\tstatic`
 */
export function parseGccStackUsageText(
  text: string
): Array<{
  sourceHint: string;
  functionName: string;
  selfBytes: number;
  qualifier: 'static' | 'dynamic' | 'bounded';
}> {
  const out: Array<{
    sourceHint: string;
    functionName: string;
    selfBytes: number;
    qualifier: 'static' | 'dynamic' | 'bounded';
  }> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\t+|\s{2,}/);
    if (parts.length < 2) continue;
    const left = parts[0]!;
    const bytes = Number.parseInt(parts[1]!, 10);
    if (Number.isNaN(bytes)) continue;
    const qualRaw = (parts[2] ?? 'static').toLowerCase();
    const qualifier: 'static' | 'dynamic' | 'bounded' = qualRaw.includes('dynamic')
      ? 'dynamic'
      : qualRaw.includes('bounded')
      ? 'bounded'
      : 'static';

    // Format: file:line:col:funcName or file:line:funcName
    const lastColon = left.lastIndexOf(':');
    const functionName = lastColon >= 0 ? left.slice(lastColon + 1).trim() : left.trim();
    const sourceHint = lastColon >= 0 ? left.slice(0, lastColon).trim() : '';
    if (!functionName) continue;
    out.push({ sourceHint, functionName, selfBytes: bytes, qualifier });
  }
  return out;
}

/**
 * Estimates static per-function frame size & worst-case call-chain stack depth
 * directly from ELF disassembly prologues (`sub sp, #N` / `addi sp, sp, -N` / `push`)
 * merged with optional GCC `.su` data.
 */
export function analyzeStaticStackUsage(
  elf: ParsedElfImage,
  suEntries: ReturnType<typeof parseGccStackUsageText> = []
): StaticStackEntry[] {
  const isArm = elf.header.architecture === 'ARM_CORTEX_M';
  const funcs = elf.symbols
    .filter((s) => s.type === 'FUNC' || (s.type === 'NOTYPE' && s.sectionName.includes('text')))
    .map((s) => ({
      name: s.name,
      start: (isArm ? s.value & ~1 : s.value) >>> 0,
      end: ((isArm ? s.value & ~1 : s.value) + Math.max(4, s.size || 64)) >>> 0,
    }))
    .sort((a, b) => a.start - b.start);

  const suMap = new Map(suEntries.map((e) => [e.functionName, e]));
  const fnByAddr = new Map<number, string>();
  for (const f of funcs) fnByAddr.set(f.start, f.name);

  const selfBytesMap = new Map<string, number>();
  const qualMap = new Map<string, StaticStackEntry['qualifier']>();
  const srcHintMap = new Map<string, string>();
  const addrMap = new Map<string, number>();
  const callGraph = new Map<string, Set<string>>();

  for (const f of funcs) {
    addrMap.set(f.name, f.start);
    callGraph.set(f.name, new Set());
    const su = suMap.get(f.name);
    if (su) {
      selfBytesMap.set(f.name, su.selfBytes);
      qualMap.set(f.name, su.qualifier);
      srcHintMap.set(f.name, su.sourceHint);
    } else {
      selfBytesMap.set(f.name, 16); // baseline callee-saved / frame alignment estimate
      qualMap.set(f.name, 'estimated');
    }
  }

  // Inspect disassembly instructions inside each function for SP adjustments & call targets
  for (const inst of elf.instructions) {
    const pc = (inst.address & ~1) >>> 0;
    let owner: (typeof funcs)[number] | null = null;
    for (const f of funcs) {
      if (pc >= f.start && pc < f.end) {
        owner = f;
        break;
      }
    }
    if (!owner) continue;

    // Extract call edges (ARM bl / RV32 jal / call)
    const mn = inst.mnemonic.toLowerCase();
    if (
      (mn === 'bl' || mn === 'jal' || mn === 'c.jal' || mn === 'call') &&
      inst.branchTarget !== undefined
    ) {
      const targetName = fnByAddr.get((inst.branchTarget & ~1) >>> 0);
      if (targetName && targetName !== owner.name) {
        callGraph.get(owner.name)?.add(targetName);
      }
    }

    // If no GCC .su override, inspect prologue SP decrements
    if (!suMap.has(owner.name)) {
      let frameAcc = selfBytesMap.get(owner.name) ?? 16;
      if (mn === 'push') {
        const regCount = Math.max(1, inst.operands.split(',').length);
        frameAcc = Math.max(frameAcc, regCount * 4 + 8);
      } else if (mn === 'sub' || mn === 'sub.w' || mn === 'addi' || mn === 'c.addi16sp') {
        const spMatch = inst.operands.match(/sp\s*,\s*(?:sp\s*,\s*)?#?-?(0x[0-9a-f]+|\d+)/i);
        if (spMatch) {
          const val = spMatch[1]!.toLowerCase().startsWith('0x')
            ? Number.parseInt(spMatch[1]!.slice(2), 16)
            : Number.parseInt(spMatch[1]!, 10);
          if (val > 0 && val <= 4096) {
            frameAcc = Math.max(frameAcc, val);
          }
        }
      }
      selfBytesMap.set(owner.name, frameAcc);
    }
  }

  // Also include any GCC .su entries not matched to ELF symbols
  for (const su of suEntries) {
    if (!selfBytesMap.has(su.functionName)) {
      selfBytesMap.set(su.functionName, su.selfBytes);
      qualMap.set(su.functionName, su.qualifier);
      srcHintMap.set(su.functionName, su.sourceHint);
      addrMap.set(su.functionName, 0);
      callGraph.set(su.functionName, new Set());
    }
  }

  // Compute worst-case call-chain stack depth with cycle protection
  const memo = new Map<string, number>();
  const computeWorst = (fn: string, visiting: Set<string>): number => {
    const cached = memo.get(fn);
    if (cached !== undefined) return cached;
    if (visiting.has(fn)) return selfBytesMap.get(fn) ?? 16;
    visiting.add(fn);
    const selfSz = selfBytesMap.get(fn) ?? 16;
    let maxChild = 0;
    for (const callee of callGraph.get(fn) ?? []) {
      const childDepth = computeWorst(callee, visiting);
      if (childDepth > maxChild) maxChild = childDepth;
    }
    visiting.delete(fn);
    const total = selfSz + maxChild;
    memo.set(fn, total);
    return total;
  };

  const results: StaticStackEntry[] = [];
  for (const fn of selfBytesMap.keys()) {
    results.push({
      functionName: fn,
      demangledName: demangleCppSymbol(fn),
      address: addrMap.get(fn) ?? 0,
      selfBytes: selfBytesMap.get(fn) ?? 0,
      worstCaseBytes: computeWorst(fn, new Set()),
      qualifier: qualMap.get(fn) ?? 'estimated',
      sourceHint: srcHintMap.get(fn),
      callees: Array.from(callGraph.get(fn) ?? []),
    });
  }

  results.sort((a, b) => b.worstCaseBytes - a.worstCaseBytes || b.selfBytes - a.selfBytes);
  return results;
}
