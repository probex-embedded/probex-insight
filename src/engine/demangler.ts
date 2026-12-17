// SPDX-License-Identifier: BSD-3-Clause
/**
 * Lightweight Itanium C++ ABI Symbol Demangler (`_Z...`)
 *
 * Handles standard GCC / Clang / ARMCC v6 C++ firmware symbol names:
 *  - Nested names (`_ZN3foc13PidController6updateEf`) -> `foc::PidController::update(float)`
 *  - Const qualifiers (`_ZNK...`)
 *  - Common `std::` substitutions (`St`, `Sa`, `Sb`, `Ss`, `Si`, `So`, `Sd`)
 *  - Constructors / destructors (`C1`/`C2`, `D1`/`D2`)
 *  - Built-in parameter types (`v`, `b`, `c`, `h`, `s`, `t`, `i`, `j`, `l`, `m`, `f`, `d`, `P`, `R`, `K`)
 *  - Falls back safely to raw symbol name for C / assembly symbols.
 */

const BUILTIN_TYPES: Record<string, string> = {
  v: 'void',
  w: 'wchar_t',
  b: 'bool',
  c: 'char',
  a: 'signed char',
  h: 'uint8_t',
  s: 'int16_t',
  t: 'uint16_t',
  i: 'int',
  j: 'unsigned int',
  l: 'long',
  m: 'unsigned long',
  x: 'int64_t',
  y: 'uint64_t',
  f: 'float',
  d: 'double',
  e: 'long double',
  z: '...',
};

const STD_SUBS: Record<string, string> = {
  St: 'std::',
  Sa: 'std::allocator',
  Sb: 'std::basic_string',
  Ss: 'std::string',
  Si: 'std::istream',
  So: 'std::ostream',
  Sd: 'std::iostream',
};

const demangleCache = new Map<string, string>();

export function demangleCppSymbol(raw: string): string {
  if (!raw || (!raw.startsWith('_Z') && !raw.startsWith('__Z'))) return raw;
  const cached = demangleCache.get(raw);
  if (cached !== undefined) return cached;

  try {
    const result = parseItanium(raw.startsWith('__Z') ? raw.slice(3) : raw.slice(2));
    const finalName = result || raw;
    if (demangleCache.size < 20000) {
      demangleCache.set(raw, finalName);
    }
    return finalName;
  } catch {
    return raw;
  }
}

function parseItanium(src: string): string | null {
  let pos = 0;
  const subs: string[] = [];

  const readDigits = (): number | null => {
    const start = pos;
    while (pos < src.length && src[pos]! >= '0' && src[pos]! <= '9') pos++;
    if (pos === start) return null;
    return Number.parseInt(src.slice(start, pos), 10);
  };

  const readSourceName = (): string | null => {
    const len = readDigits();
    if (len === null || len <= 0 || pos + len > src.length) return null;
    const str = src.slice(pos, pos + len);
    pos += len;
    return str;
  };

  const readTemplateArgs = (): string => {
    if (src[pos] !== 'I') return '';
    pos++; // skip 'I'
    const args: string[] = [];
    let guard = 0;
    while (pos < src.length && src[pos] !== 'E' && guard++ < 16) {
      if (src[pos] === 'L') {
        // literal template arg: L<type><val>E
        pos++;
        readType();
        const litStart = pos;
        while (pos < src.length && src[pos] !== 'E') pos++;
        args.push(src.slice(litStart, pos));
        if (src[pos] === 'E') pos++;
      } else {
        const t = readType();
        if (!t) break;
        args.push(t);
      }
    }
    if (src[pos] === 'E') pos++;
    return `<${args.join(', ')}>`;
  };

  const readNestedName = (): { name: string; isConst: boolean } | null => {
    if (src[pos] !== 'N') return null;
    pos++;
    let isConst = false;
    while (pos < src.length && (src[pos] === 'K' || src[pos] === 'V' || src[pos] === 'r')) {
      if (src[pos] === 'K') isConst = true;
      pos++;
    }
    const parts: string[] = [];
    let guard = 0;
    while (pos < src.length && src[pos] !== 'E' && guard++ < 32) {
      if (src[pos] === 'S' && src[pos + 1] === 't') {
        parts.push('std');
        pos += 2;
      } else if (src[pos] === 'C' && (src[pos + 1] === '1' || src[pos + 1] === '2' || src[pos + 1] === '3')) {
        const cls = parts[parts.length - 1]?.replace(/<.*>$/, '') || 'ctor';
        parts.push(cls);
        pos += 2;
      } else if (src[pos] === 'D' && (src[pos + 1] === '0' || src[pos + 1] === '1' || src[pos + 1] === '2')) {
        const cls = parts[parts.length - 1]?.replace(/<.*>$/, '') || 'dtor';
        parts.push(`~${cls}`);
        pos += 2;
      } else if (src[pos] === 'I') {
        const tmpl = readTemplateArgs();
        if (parts.length > 0) parts[parts.length - 1] += tmpl;
      } else {
        const seg = readSourceName();
        if (!seg) break;
        parts.push(seg);
        subs.push(parts.join('::'));
      }
    }
    if (src[pos] === 'E') pos++;
    if (parts.length === 0) return null;
    return { name: parts.join('::'), isConst };
  };

  const readType = (): string | null => {
    if (pos >= src.length) return null;
    const ch = src[pos]!;
    if (ch === 'P') {
      pos++;
      const inner = readType();
      return inner ? `${inner}*` : 'void*';
    }
    if (ch === 'R') {
      pos++;
      const inner = readType();
      return inner ? `${inner}&` : '&';
    }
    if (ch === 'K') {
      pos++;
      const inner = readType();
      return inner ? `const ${inner}` : 'const';
    }
    if (ch === 'V') {
      pos++;
      const inner = readType();
      return inner ? `volatile ${inner}` : 'volatile';
    }
    if (ch === 'S') {
      const two = src.slice(pos, pos + 2);
      if (STD_SUBS[two]) {
        pos += 2;
        if (two === 'St') {
          const rest = readSourceName();
          return rest ? `std::${rest}` : 'std';
        }
        return STD_SUBS[two];
      }
      pos++;
      if (src[pos] === '_') {
        pos++;
        return subs[0] ?? 'T';
      }
      let idxStr = '';
      while (pos < src.length && src[pos] !== '_') idxStr += src[pos++];
      if (src[pos] === '_') pos++;
      const idx = Number.parseInt(idxStr, 36) + 1;
      return subs[idx] ?? 'T';
    }
    if (ch === 'N') {
      const nested = readNestedName();
      return nested ? nested.name : null;
    }
    if (ch >= '0' && ch <= '9') {
      const name = readSourceName();
      if (!name) return null;
      const tmpl = src[pos] === 'I' ? readTemplateArgs() : '';
      const full = name + tmpl;
      subs.push(full);
      return full;
    }
    if (BUILTIN_TYPES[ch]) {
      pos++;
      return BUILTIN_TYPES[ch];
    }
    pos++;
    return null;
  };

  // Handle vtable / typeinfo prefixes
  if (src.startsWith('TV')) {
    pos = 2;
    const t = readType();
    return t ? `vtable for ${t}` : null;
  }
  if (src.startsWith('TI')) {
    pos = 2;
    const t = readType();
    return t ? `typeinfo for ${t}` : null;
  }

  let baseName: string;
  let isConst = false;
  if (src[pos] === 'N') {
    const nested = readNestedName();
    if (!nested) return null;
    baseName = nested.name;
    isConst = nested.isConst;
  } else {
    const seg = readSourceName();
    if (!seg) return null;
    baseName = seg;
    if (src[pos] === 'I') baseName += readTemplateArgs();
  }

  // Remaining characters are parameter types (unless empty)
  if (pos >= src.length) {
    return baseName;
  }
  const params: string[] = [];
  let guard = 0;
  while (pos < src.length && guard++ < 16) {
    const p = readType();
    if (!p) break;
    params.push(p);
  }
  const paramStr =
    params.length === 1 && params[0] === 'void' ? '' : params.join(', ');
  return `${baseName}(${paramStr})${isConst ? ' const' : ''}`;
}
