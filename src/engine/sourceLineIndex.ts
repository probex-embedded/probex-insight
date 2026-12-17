// SPDX-License-Identifier: BSD-3-Clause
import type { SourceFile } from '../types/debugger';

// Source mapping replaces the lines array on remap. Preserve findIndex's
// first match when several source lines share an instruction address.
const indexes = new WeakMap<SourceFile['lines'], Map<number, number>>();

export function sourceRow(file: SourceFile, address: number): number {
  let rows = indexes.get(file.lines);
  if (!rows) {
    rows = new Map();
    for (const [index, line] of file.lines.entries()) {
      for (const addr of line.addresses) {
        if (!rows.has(addr >>> 0)) rows.set(addr >>> 0, index);
      }
    }
    indexes.set(file.lines, rows);
  }
  return rows.get(address >>> 0) ?? -1;
}

// Only move a pending line breakpoint locally, within the same lexical block.
export function breakpointLine(file: SourceFile, line: SourceFile['lines'][number]) {
  if (line.addresses.length) return line;
  if (file.lines[line.line - 1] !== line) return undefined;
  for (let i = line.line - 1; i < line.line + 5; i++) {
    const row = file.lines[i];
    if (!row || /^\s*(?:#|})/.test(row.text)) break;
    if (row.addresses.length) return row;
    if (/[{}]/.test(row.text)) break;
  }
  return undefined;
}
