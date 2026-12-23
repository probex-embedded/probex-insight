// SPDX-License-Identifier: BSD-3-Clause
import type {
  ParsedElfImage,
  SourceFile,
  StackFrame,
  WatchValueType,
  DwarfVariableDef,
} from '../types/debugger';
import { instructionIndexAt } from './instructionIndex';
import { sourceRow } from './sourceLineIndex';
import { ramPolicy } from './targetMemory';
import { hex32 } from './mcpTrace';
import { readScalar, watchPath, watchSpan, widthOf } from './watchTypes';

export type QueryArgs = {
  target?: string;
  offset?: number;
  limit?: number;
  format?: 'source' | 'mixed' | 'memory' | 'code' | 'resolve';
  length?: number;
  scalar?: WatchValueType;
  expressions?: string[];
  frame?: number;
  thread?: string;
};
export function symbolAddress(elf: ParsedElfImage, target: string, pc: number | null) {
  if (target === 'pc') {
    if (pc === null) throw Error('No current PC. Use a file, ELF symbol, or explicit address.');
    return pc;
  }
  if (/^0x[\da-f]{1,8}$/i.test(target)) return Number(target);
  const data = watchPath(elf, target);
  if (data) return data.address;
  const matches = elf.symbols.filter(
    (s) => s.sectionIndex && s.name === target && ['FUNC', 'OBJECT'].includes(s.type),
  );
  if (matches.length !== 1) throw Error('Unknown or ambiguous ELF target: ' + target);
  const symbol = matches[0]!;
  return elf.header?.architecture === 'ARM_CORTEX_M' && symbol.type === 'FUNC'
    ? symbol.value & ~1
    : symbol.value;
}

export function layout(elf: ParsedElfImage, v: DwarfVariableDef, address: number, at?: number) {
  const fields = v.localFields ?? elf.dwarfTypes?.[v.typeName]?.fields ?? [];
  const members = fields.filter(
    (f) => at === undefined || (at >= address + f.offset && at < address + f.offset + f.byteSize),
  );
  return {
    typeName: v.typeName,
    byteSize: v.byteSize,
    address: hex32(address),
    array: v.array,
    fields: members
      .slice(0, 96)
      .map((f) => ({ name: f.name, type: f.typeName, address: hex32(address + f.offset), size: f.byteSize })),
    truncated: members.length > 96,
  };
}

export function resolveAddress(elf: ParsedElfImage, address: number, length = 1) {
  const overlaps = (base: number, size: number) =>
    base < address + length && base + Math.max(1, size) > address;
  const symbols = elf.symbols.filter(
    (s) => s.sectionIndex && ['FUNC', 'OBJECT'].includes(s.type) && overlaps(s.value, s.size),
  );
  const variables = (elf.dwarfVariables ?? []).filter(
    (v) => v.scope === 'global' && v.address !== undefined && overlaps(v.address, v.byteSize),
  );
  const line = elf.dwarfAddressLines?.find(([a]) => a === address);
  return {
    address: hex32(address),
    source: line && { file: line[1], line: line[2] },
    symbols: symbols
      .slice(0, 32)
      .map((s) => ({ name: s.name, type: s.type, address: hex32(s.value), size: s.size })),
    variables: variables
      .slice(0, 16)
      .map((v) => ({ name: v.name, ...layout(elf, v, v.address!, length === 1 ? address : undefined) })),
    truncated: symbols.length > 32 || variables.length > 16,
  };
}

export function codeAround(elf: ParsedElfImage, address: number, count = 16) {
  const i = instructionIndexAt(elf.instructions, address);
  if (i < 0) throw Error('No instruction at ' + hex32(address));
  const start = Math.max(0, i - Math.min(5, Math.floor(count / 3)));
  return elf.instructions
    .slice(start, start + count)
    .map((r) => ({
      address: hex32(r.address),
      bytes: r.bytesHex,
      instruction: (r.mnemonic + ' ' + r.operands).trim(),
      target: r.branchTarget === undefined ? undefined : hex32(r.branchTarget),
      source: r.sourceFile && r.sourceFile + ':' + r.sourceLine,
    }));
}

function page<T>(rows: T[], offset: number, limit: number) {
  return {
    total: rows.length,
    offset,
    nextOffset: offset + limit < rows.length ? offset + limit : null,
    items: rows.slice(offset, offset + limit),
  };
}

export function sourceQuery(
  elf: ParsedElfImage,
  files: SourceFile[],
  pc: number | null,
  args: QueryArgs,
  frame?: StackFrame,
) {
  const { target = 'pc', offset = 0, limit = 40 } = args;
  if (target === 'files')
    return {
      ...page(
        files.map((f) => ({ file: f.path || f.name, lines: f.lines.length })),
        offset,
        limit,
      ),
      summary: 'Source · ' + files.length,
    };
  if (target.startsWith('symbols:')) {
    const query = target.slice(8).toLowerCase();
    const matches = elf.symbols.filter(
      (s) => s.sectionIndex && ['FUNC', 'OBJECT'].includes(s.type) && s.name.toLowerCase().includes(query),
    );
    return {
      ...page(
        matches.map((s) => ({ name: s.name, address: hex32(s.value), type: s.type, size: s.size })),
        offset,
        limit,
      ),
      summary: 'ELF · ' + matches.length,
    };
  }
  const spec = /^(.+):([1-9]\d*)$/.exec(target);
  const address = spec ? undefined : symbolAddress(elf, target, pc);
  const fn =
    address === undefined
      ? undefined
      : elf.symbols.find(
          (s) => s.type === 'FUNC' && s.sectionIndex && address >= s.value && address < s.value + s.size,
        );
  const candidates = files.filter((f) =>
    spec
      ? (f.path || f.name) === spec[1] || ('/' + (f.path || f.name)).endsWith('/' + spec[1])
      : sourceRow(f, address!) >= 0,
  );
  if (candidates.length > 1) throw Error('Ambiguous source mapping');
  const file = candidates[0];
  if (!file) {
    if (address === undefined) throw Error('Source not mounted. List files first.');
    return {
      focus: address,
      summary: 'ELF · ' + hex32(address),
      ...resolveAddress(elf, address),
      code: codeAround(elf, address, Math.min(limit, 48)),
      sourceAvailable: false,
    };
  }
  const index = spec ? Number(spec[2]) - 1 : sourceRow(file, address!);
  if (!file.lines[index]) throw Error('Line outside source file');
  const focus = address ?? file.lines[index].addresses[0];
  const byFunction = fn && target === fn.name;
  const mapped = byFunction
    ? file.lines.flatMap((line, i) =>
        line.addresses.some((a) => a >= fn.value && a < fn.value + fn.size) ? [i] : [],
      )
    : [];
  const start = mapped.length
    ? mapped[0]
    : spec
      ? index
      : Math.max(0, index - Math.min(8, Math.floor(limit / 3)));
  const end = mapped.length ? mapped[mapped.length - 1]! + 1 : file.lines.length;
  const rows = page(file.lines.slice(start, end), offset, limit);
  const source = rows.items.map((l) => ({
    line: l.line,
    text: l.text.slice(0, 512),
    addresses: l.addresses.slice(0, 12).map(hex32),
  }));
  const path = file.path || file.name;
  const calls = fn
    ? elf.instructions
        .filter(
          (r) =>
            r.address >= fn.value &&
            r.address < fn.value + fn.size &&
            r.branchTarget != null &&
            /^(jal|c\.jal|call)$/.test(r.mnemonic) &&
            !/^zero,/.test(r.operands),
        )
        .slice(0, 48)
        .map((r) => ({
          at: hex32(r.address),
          to: hex32(r.branchTarget!),
          name: elf.symbols.find((s) => s.type === 'FUNC' && s.value === r.branchTarget)?.name,
        }))
    : [];
  const center = (!offset ? focus : undefined) ?? rows.items.find((l) => l.addresses.length)?.addresses[0];
  return {
    ...rows,
    items: source,
    file: path,
    focus: center,
    sourceAvailable: true,
    function: fn?.name,
    calls,
    inline: frame && frame.address === focus ? frame.inlineCalls : undefined,
    code:
      args.format === 'mixed' && center !== undefined
        ? codeAround(elf, center, Math.min(limit, 48))
        : undefined,
    summary: path + ':' + (offset ? source[0]?.line : index + 1),
    evidence: file.lines[index].text.trim().slice(0, 160),
  };
}

export function ramReadPlan(
  elf: ParsedElfImage,
  chip: string,
  hart: number,
  address: number,
  length: number,
  caps: { sba: boolean; progbuf: boolean },
) {
  if (!Number.isInteger(address) || !Number.isInteger(length) || length < 1 || length > 4096)
    throw Error('Invalid RAM range');
  const span = watchSpan(address, length);
  const region = ramPolicy(chip, span.address, span.length, hart);
  if (!region) throw Error('Outside target RAM or crosses a bank');
  const uncached =
    region.uncached ||
    elf.noncacheable?.some(([a, b]) => span.address >= a && span.address + span.length <= b);
  if (uncached && caps.sba) return { ...span, method: 'SBA' as const, bus: region.bus };
  if (!caps.progbuf) throw Error('Halted Progbuf required');
  return { ...span, method: 'Progbuf' as const, bus: span.address };
}
export function memoryData(data: Uint8Array, scalar: WatchValueType) {
  const width = widthOf(scalar),
    view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const hex = Array.from(data, (b) => b.toString(16).padStart(2, '0')).join(' ');
  const ascii = Array.from(data, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
  const values = Array.from({ length: Math.floor(data.length / width) }, (_, i) => {
    const n = readScalar(view, i * width, scalar);
    return Number.isFinite(n) ? n : String(n);
  });
  return { hex, ascii, scalar, values, remaining: data.length % width };
}
