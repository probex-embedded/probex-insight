// SPDX-License-Identifier: BSD-3-Clause
import type { SourcePathRule } from '../types/debugger';

// DWARF may describe a different host OS. Preserve roots and drive letters.
export function sourcePath(raw: string): string {
  const path = raw.replace(/\\/g, '/');
  const root = path.startsWith('//') ? '//' : path.startsWith('/') ? '/' : '';
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return root + parts.join('/');
}

// Like GDB substitute-path, use the first rule matching a complete directory.
export function sourceResolver(rules: SourcePathRule[]) {
  const prefixes = rules.filter(rule => !rule.search).map(rule => ({
    from: sourcePath(rule.fromPrefix.trim()),
    to: sourcePath(rule.toPrefix.trim()),
  }));
  const cache = new Map<string, string>();
  return (raw: string): string => {
    const known = cache.get(raw);
    if (known !== undefined) return known;
    const path = sourcePath(raw);
    let result = path;
    for (const { from, to } of prefixes) {
      if (!from && (path.includes('/') || path.includes(':'))) continue;
      const prefix = !from || from.endsWith('/') ? from : from + '/';
      if (!path.startsWith(prefix)) continue;
      const suffix = path.slice(prefix.length);
      result = to ? sourcePath(to + (to.endsWith('/') ? '' : '/') + suffix) : suffix;
      break;
    }
    cache.set(raw, result);
    return result;
  };
}

// Search roots are fallbacks. Never guess by basename if several translation
// units have that name. An explicit substitution always remains authoritative.
export function sourceCandidates(original: string, resolved: string, rules: SourcePathRule[], uniqueName: boolean) {
  const paths = new Set([resolved]);
  if (resolved !== sourcePath(original)) return [...paths];
  const relative = resolved.replace(/^(?:[A-Za-z]:)?\/+/, '');
  const parts = relative.split('/');
  for (const rule of rules) {
    if (!rule.search || !rule.toPrefix) continue;
    const root = sourcePath(rule.toPrefix);
    if (!parts.includes('..')) paths.add(sourcePath(root + '/' + relative));
    if (uniqueName) paths.add(sourcePath(root + '/' + parts.at(-1)));
  }
  return [...paths];
}
