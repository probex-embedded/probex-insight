// SPDX-License-Identifier: BSD-3-Clause
/**
 * Real C Debugger Expression Evaluator
 *
 * Evaluates C-like debugger expressions against live target registers, ELF symbols,
 * DWARF struct/type definitions, and live RAM/Flash memory regions.
 *
 * Supported syntax:
 *  - Hex / Dec / Float / Binary literals: `0x20000000`, `42`, `3.14f`, `0b1010`
 *  - Registers: `$pc`, `$sp`, `$r0`, `R0`, `x10`, `a0`, `LR`, `xPSR`
 *  - ELF symbols & DWARF globals: `g_pid_ctx`, `g_foc_ctx`, `pid_update`
 *  - Struct members & pointer arrows: `g_pid_ctx.kp`, `g_pid_ctx.output`, `ptr->field`
 *  - Array indexing: `arr[2]`, `((uint32_t*)0x20000000)[1]`
 *  - Pointer dereference & address-of: `*0x20000000`, `*(float*)0x20000010`, `&g_pid_ctx.ki`
 *  - C type casts: `(uint32_t)`, `(int32_t)`, `(uint16_t)`, `(int16_t)`, `(uint8_t)`, `(float)`, `(uint32_t*)`, `(float*)`
 *  - Arithmetic, Bitwise, Comparison & Logical ops: `+ - * / % & | ^ << >> ~ ! == != < <= > >= && ||`
 */

import {
  DwarfTypeDef,
  MemoryRegionSlice,
  ParsedElfImage,
  RegisterInfo,
  WatchValueType,
} from '../types/debugger';

export interface EvalContext {
  elf: ParsedElfImage;
  registers: RegisterInfo[];
  memoryRegions: MemoryRegionSlice[];
  readByte?: (addr: number) => number;
}

export interface EvalResult {
  byteSize?: number;
  ok: boolean;
  value: number;
  isFloat: boolean;
  address?: number;
  typeName?: string;
  watchType: WatchValueType;
  formatted: string;
  hex: string;
  error?: string;
}

interface InternalVal {
  num: number;
  isFloat: boolean;
  lvalueAddr?: number;
  pointeeType?: string;
  dwarfTypeName?: string;
  castScalarType?: string;
}

type TokenKind =
  | 'num'
  | 'ident'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'lbrack'
  | 'rbrack'
  | 'dot'
  | 'arrow'
  | 'eof';

interface Token {
  kind: TokenKind;
  text: string;
}

const SCALAR_TYPES = new Set([
  'uint8_t',
  'int8_t',
  'uint16_t',
  'int16_t',
  'uint32_t',
  'int32_t',
  'float',
  'double',
  'int',
  'unsigned',
  'char',
  'short',
  'void',
  'u8',
  'i8',
  'u16',
  'i16',
  'u32',
  'i32',
  'f32',
]);

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const s = input.trim();

  while (i < s.length) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', text: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', text: ')' });
      i++;
      continue;
    }
    if (ch === '[') {
      tokens.push({ kind: 'lbrack', text: '[' });
      i++;
      continue;
    }
    if (ch === ']') {
      tokens.push({ kind: 'rbrack', text: ']' });
      i++;
      continue;
    }
    if (ch === '.' && !/[0-9]/.test(s[i + 1] ?? '')) {
      tokens.push({ kind: 'dot', text: '.' });
      i++;
      continue;
    }
    if (ch === '-' && s[i + 1] === '>') {
      tokens.push({ kind: 'arrow', text: '->' });
      i += 2;
      continue;
    }

    // Two-character operators
    const two = s.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '<<', '>>', '&&', '||'].includes(two)) {
      tokens.push({ kind: 'op', text: two });
      i += 2;
      continue;
    }

    if ('+-*/%&|^~!<>=,'.includes(ch)) {
      tokens.push({ kind: 'op', text: ch });
      i++;
      continue;
    }

    // Numeric literal (0x..., 0b..., float, dec)
    if (/[0-9]/.test(ch)) {
      const start = i;
      if (ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X')) {
        i += 2;
        while (i < s.length && /[0-9a-fA-F]/.test(s[i]!)) i++;
      } else if (ch === '0' && (s[i + 1] === 'b' || s[i + 1] === 'B')) {
        i += 2;
        while (i < s.length && /[01]/.test(s[i]!)) i++;
      } else {
        while (i < s.length && /[0-9.]/.test(s[i]!)) i++;
        if (s[i] === 'f' || s[i] === 'F' || s[i] === 'u' || s[i] === 'U') i++;
      }
      tokens.push({ kind: 'num', text: s.slice(start, i) });
      continue;
    }

    // Identifier or $register
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < s.length && /[a-zA-Z0-9_]/.test(s[i]!)) i++;
      tokens.push({ kind: 'ident', text: s.slice(start, i) });
      continue;
    }

    throw new Error(`无法识别的字符 '${ch}'`);
  }

  tokens.push({ kind: 'eof', text: '' });
  return tokens;
}

function readBytesFromCtx(ctx: EvalContext, addr: number, len: number): Uint8Array {
  const cleanAddr = addr >>> 0;
  const out = new Uint8Array(len);

  // Check explicit memoryRegions first (includes HW_SRAM / HW_MEM overlay)
  for (const reg of ctx.memoryRegions) {
    const start = reg.baseAddr >>> 0;
    const end = (start + reg.data.byteLength) >>> 0;
    if (cleanAddr >= start && cleanAddr + len <= end) {
      out.set(reg.data.subarray(cleanAddr - start, cleanAddr - start + len), 0);
      return out;
    }
  }

  if (ctx.readByte) {
    for (let i = 0; i < len; i++) {
      out[i] = ctx.readByte((cleanAddr + i) >>> 0) & 0xff;
    }
    return out;
  }

  // Fallback to ELF sections
  for (const sec of ctx.elf.sections) {
    if (sec.data.byteLength === 0) continue;
    const start = sec.addr >>> 0;
    const end = (start + sec.data.byteLength) >>> 0;
    if (cleanAddr >= start && cleanAddr + len <= end) {
      out.set(sec.data.subarray(cleanAddr - start, cleanAddr - start + len), 0);
      return out;
    }
  }
  return out;
}

function readTypedScalar(
  ctx: EvalContext,
  addr: number,
  typeName = 'uint32_t'
): { num: number; isFloat: boolean; watchType: WatchValueType } {
  const norm = typeName.replace(/\s+/g, '').toLowerCase();
  if (norm === 'float' || norm === 'f32') {
    const b = readBytesFromCtx(ctx, addr, 4);
    const val = new DataView(b.buffer).getFloat32(0, true);
    return { num: Number.isFinite(val) ? val : 0, isFloat: true, watchType: 'f32' };
  }
  if (norm === 'double') {
    const b = readBytesFromCtx(ctx, addr, 8);
    const val = new DataView(b.buffer).getFloat64(0, true);
    return { num: Number.isFinite(val) ? val : 0, isFloat: true, watchType: 'f64' };
  }
  if (norm === 'uint8_t' || norm === 'u8' || norm === 'char') {
    const b = readBytesFromCtx(ctx, addr, 1);
    return { num: b[0]!, isFloat: false, watchType: 'u32' };
  }
  if (norm === 'int8_t' || norm === 'i8') {
    const b = readBytesFromCtx(ctx, addr, 1);
    return { num: new DataView(b.buffer).getInt8(0), isFloat: false, watchType: 'i32' };
  }
  if (norm === 'uint16_t' || norm === 'u16') {
    const b = readBytesFromCtx(ctx, addr, 2);
    return { num: new DataView(b.buffer).getUint16(0, true), isFloat: false, watchType: 'u32' };
  }
  if (norm === 'int16_t' || norm === 'i16' || norm === 'short') {
    const b = readBytesFromCtx(ctx, addr, 2);
    return { num: new DataView(b.buffer).getInt16(0, true), isFloat: false, watchType: 'i32' };
  }
  if (norm === 'int32_t' || norm === 'i32' || norm === 'int') {
    const b = readBytesFromCtx(ctx, addr, 4);
    return { num: new DataView(b.buffer).getInt32(0, true), isFloat: false, watchType: 'i32' };
  }
  const b = readBytesFromCtx(ctx, addr, 4);
  return { num: new DataView(b.buffer).getUint32(0, true) >>> 0, isFloat: false, watchType: 'hex32' };
}

function scalarByteSize(typeName?: string): number {
  const norm = (typeName ?? 'uint32_t').replace(/\s+/g, '').toLowerCase();
  if (norm === 'uint8_t' || norm === 'int8_t' || norm === 'u8' || norm === 'i8' || norm === 'char') return 1;
  if (norm === 'uint16_t' || norm === 'int16_t' || norm === 'u16' || norm === 'i16' || norm === 'short') return 2;
  if (norm === 'double') return 8;
  return 4;
}

function floatToHexBits(n: number): string {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, n, true);
  return `0x${(new DataView(buf).getUint32(0, true) >>> 0).toString(16).padStart(8, '0')}`;
}

export function evaluateCExpression(expr: string, ctx: EvalContext): EvalResult {
  const trimmed = expr.trim();
  if (!trimmed) {
    return {
      ok: false,
      value: 0,
      isFloat: false,
      watchType: 'hex32',
      formatted: '',
      hex: '0x00000000',
      error: '表达式为空',
    };
  }

  try {
    const tokens = tokenize(trimmed);
    let pos = 0;

    const peek = (offset = 0): Token => tokens[Math.min(tokens.length - 1, pos + offset)]!;
    const next = (): Token => tokens[pos++]!;

    const lookupDwarfType = (name?: string): DwarfTypeDef | undefined => {
      if (!name || !ctx.elf.dwarfTypes) return undefined;
      return ctx.elf.dwarfTypes[name];
    };

    const parseLogicalOr = (): InternalVal => {
      let left = parseLogicalAnd();
      while (peek().kind === 'op' && peek().text === '||') {
        next();
        const right = parseLogicalAnd();
        left = { num: left.num !== 0 || right.num !== 0 ? 1 : 0, isFloat: false };
      }
      return left;
    };

    const parseLogicalAnd = (): InternalVal => {
      let left = parseBitOr();
      while (peek().kind === 'op' && peek().text === '&&') {
        next();
        const right = parseBitOr();
        left = { num: left.num !== 0 && right.num !== 0 ? 1 : 0, isFloat: false };
      }
      return left;
    };

    const parseBitOr = (): InternalVal => {
      let left = parseBitXor();
      while (peek().kind === 'op' && peek().text === '|') {
        next();
        const right = parseBitXor();
        left = { num: ((left.num | right.num) >>> 0), isFloat: false };
      }
      return left;
    };

    const parseBitXor = (): InternalVal => {
      let left = parseBitAnd();
      while (peek().kind === 'op' && peek().text === '^') {
        next();
        const right = parseBitAnd();
        left = { num: ((left.num ^ right.num) >>> 0), isFloat: false };
      }
      return left;
    };

    const parseBitAnd = (): InternalVal => {
      let left = parseEquality();
      while (peek().kind === 'op' && peek().text === '&') {
        next();
        const right = parseEquality();
        left = { num: ((left.num & right.num) >>> 0), isFloat: false };
      }
      return left;
    };

    const parseEquality = (): InternalVal => {
      let left = parseRelational();
      while (peek().kind === 'op' && (peek().text === '==' || peek().text === '!=')) {
        const op = next().text;
        const right = parseRelational();
        const eq = left.isFloat || right.isFloat
          ? Math.abs(left.num - right.num) < 1e-6
          : (left.num >>> 0) === (right.num >>> 0);
        left = { num: op === '==' ? (eq ? 1 : 0) : eq ? 0 : 1, isFloat: false };
      }
      return left;
    };

    const parseRelational = (): InternalVal => {
      let left = parseShift();
      while (
        peek().kind === 'op' &&
        (peek().text === '<' || peek().text === '<=' || peek().text === '>' || peek().text === '>=')
      ) {
        const op = next().text;
        const right = parseShift();
        let res: boolean;
        if (op === '<') res = left.num < right.num;
        else if (op === '<=') res = left.num <= right.num;
        else if (op === '>') res = left.num > right.num;
        else res = left.num >= right.num;
        left = { num: res ? 1 : 0, isFloat: false };
      }
      return left;
    };

    const parseShift = (): InternalVal => {
      let left = parseAdditive();
      while (peek().kind === 'op' && (peek().text === '<<' || peek().text === '>>')) {
        const op = next().text;
        const right = parseAdditive();
        left = {
          num: op === '<<' ? ((left.num << right.num) >>> 0) : ((left.num >>> right.num) >>> 0),
          isFloat: false,
        };
      }
      return left;
    };

    const parseAdditive = (): InternalVal => {
      let left = parseMultiplicative();
      while (peek().kind === 'op' && (peek().text === '+' || peek().text === '-')) {
        const op = next().text;
        const right = parseMultiplicative();
        const isFloat = left.isFloat || right.isFloat;
        left = {
          num: op === '+' ? left.num + right.num : left.num - right.num,
          isFloat,
          pointeeType: left.pointeeType,
        };
      }
      return left;
    };

    const parseMultiplicative = (): InternalVal => {
      let left = parseUnary();
      while (peek().kind === 'op' && (peek().text === '*' || peek().text === '/' || peek().text === '%')) {
        const op = next().text;
        const right = parseUnary();
        const isFloat = left.isFloat || right.isFloat;
        if (op === '*') {
          left = { num: left.num * right.num, isFloat };
        } else if (op === '/') {
          if (right.num === 0) throw new Error('除数为 0');
          left = {
            num: isFloat ? left.num / right.num : Math.trunc(left.num / right.num),
            isFloat,
          };
        } else {
          if (right.num === 0) throw new Error('取模除数为 0');
          left = { num: left.num % right.num, isFloat: false };
        }
      }
      return left;
    };

    const isCastAhead = (): boolean => {
      if (peek(0).kind !== 'lparen' || peek(1).kind !== 'ident') return false;
      const typeName = peek(1).text;
      const knownType = SCALAR_TYPES.has(typeName) || Boolean(lookupDwarfType(typeName));
      if (!knownType) return false;
      if (peek(2).kind === 'rparen') return true;
      if (peek(2).kind === 'op' && peek(2).text === '*' && peek(3).kind === 'rparen') return true;
      return false;
    };

    const parseUnary = (): InternalVal => {
      if (isCastAhead()) {
        next(); // '('
        const tName = next().text;
        let isPtr = false;
        if (peek().kind === 'op' && peek().text === '*') {
          isPtr = true;
          next();
        }
        next(); // ')'
        const target = parseUnary();
        if (isPtr) {
          return {
            num: target.num >>> 0,
            isFloat: false,
            pointeeType: tName,
            lvalueAddr: target.num >>> 0,
          };
        }
        if (tName === 'float' || tName === 'f32' || tName === 'double') {
          return { num: Number(target.num), isFloat: true, castScalarType: tName };
        }
        if (tName === 'int32_t' || tName === 'i32' || tName === 'int') {
          return { num: target.num | 0, isFloat: false, castScalarType: tName };
        }
        if (tName === 'uint8_t' || tName === 'u8') {
          return { num: target.num & 0xff, isFloat: false, castScalarType: tName };
        }
        if (tName === 'uint16_t' || tName === 'u16') {
          return { num: target.num & 0xffff, isFloat: false, castScalarType: tName };
        }
        return { num: target.num >>> 0, isFloat: false, castScalarType: tName };
      }

      if (peek().kind === 'op') {
        const op = peek().text;
        if (op === '-') {
          next();
          const v = parseUnary();
          return { num: -v.num, isFloat: v.isFloat };
        }
        if (op === '+') {
          next();
          return parseUnary();
        }
        if (op === '~') {
          next();
          const v = parseUnary();
          return { num: (~v.num) >>> 0, isFloat: false };
        }
        if (op === '!') {
          next();
          const v = parseUnary();
          return { num: v.num === 0 ? 1 : 0, isFloat: false };
        }
        if (op === '&') {
          next();
          const v = parseUnary();
          if (v.lvalueAddr === undefined) {
            throw new Error('无法对非内存左值取地址 (&)');
          }
          return { num: v.lvalueAddr >>> 0, isFloat: false, pointeeType: v.dwarfTypeName ?? 'uint32_t' };
        }
        if (op === '*') {
          next();
          const v = parseUnary();
          const ptrAddr = v.num >>> 0;
          const pt = v.pointeeType ?? 'uint32_t';
          const structDef = lookupDwarfType(pt);
          if (structDef && structDef.kind === 'struct') {
            return {
              num: ptrAddr,
              isFloat: false,
              lvalueAddr: ptrAddr,
              dwarfTypeName: pt,
            };
          }
          const scalar = readTypedScalar(ctx, ptrAddr, pt);
          return {
            num: scalar.num,
            isFloat: scalar.isFloat,
            lvalueAddr: ptrAddr,
            castScalarType: pt,
          };
        }
      }
      return parsePostfix();
    };

    const parsePostfix = (): InternalVal => {
      let val = parsePrimary();
      while (true) {
        if (peek().kind === 'dot' || peek().kind === 'arrow') {
          const isArrow = next().kind === 'arrow';
          const fieldTok = next();
          if (fieldTok.kind !== 'ident') {
            throw new Error('结构体成员访问后缺少字段名');
          }
          const baseAddr = isArrow
            ? (val.num >>> 0)
            : val.lvalueAddr !== undefined
            ? (val.lvalueAddr >>> 0)
            : (val.num >>> 0);
          const structTypeName = isArrow ? (val.pointeeType ?? val.dwarfTypeName) : val.dwarfTypeName;
          const structDef = lookupDwarfType(structTypeName);
          if (!structDef || !structDef.fields) {
            throw new Error(`类型 ${structTypeName ?? 'unknown'} 缺少 DWARF 字段定义`);
          }
          const field = structDef.fields.find((f) => f.name === fieldTok.text);
          if (!field) {
            throw new Error(`结构体 ${structDef.name} 中不存在字段 .${fieldTok.text}`);
          }
          const fieldAddr = (baseAddr + field.offset) >>> 0;
          if (field.kind === 'struct' && field.structTypeName) {
            val = {
              num: fieldAddr,
              isFloat: false,
              lvalueAddr: fieldAddr,
              dwarfTypeName: field.structTypeName,
            };
          } else {
            const mappedType =
              field.kind === 'float'
                ? 'float'
                : field.kind === 'int'
                ? field.byteSize === 2
                  ? 'int16_t'
                  : field.byteSize === 1
                  ? 'int8_t'
                  : 'int32_t'
                : field.byteSize === 2
                ? 'uint16_t'
                : field.byteSize === 1
                ? 'uint8_t'
                : 'uint32_t';
            const read = readTypedScalar(ctx, fieldAddr, mappedType);
            val = {
              num: read.num,
              isFloat: read.isFloat,
              lvalueAddr: fieldAddr,
              castScalarType: field.typeName,
              pointeeType: field.kind === 'pointer' ? field.typeName.replace('*', '').trim() : undefined,
            };
          }
          continue;
        }

        if (peek().kind === 'lbrack') {
          next();
          const idxVal = parseLogicalOr();
          if (peek().kind !== 'rbrack') throw new Error('缺少右中括号 ]');
          next();
          const idx = Math.trunc(idxVal.num);
          const elemType = val.pointeeType ?? val.castScalarType ?? 'uint32_t';
          const structDef = lookupDwarfType(elemType);
          const elemSize = structDef ? Math.max(1, structDef.byteSize) : scalarByteSize(elemType);
          const base = val.lvalueAddr !== undefined ? val.lvalueAddr : val.num >>> 0;
          const elemAddr = (base + idx * elemSize) >>> 0;
          if (structDef && structDef.kind === 'struct') {
            val = { num: elemAddr, isFloat: false, lvalueAddr: elemAddr, dwarfTypeName: elemType };
          } else {
            const read = readTypedScalar(ctx, elemAddr, elemType);
            val = {
              num: read.num,
              isFloat: read.isFloat,
              lvalueAddr: elemAddr,
              castScalarType: elemType,
            };
          }
          continue;
        }

        break;
      }
      return val;
    };

    const parsePrimary = (): InternalVal => {
      const tok = peek();
      if (tok.kind === 'lparen') {
        next();
        const inner = parseLogicalOr();
        if (peek().kind !== 'rparen') throw new Error('缺少右括号 )');
        next();
        return inner;
      }
      if (tok.kind === 'num') {
        next();
        const raw = tok.text;
        if (raw.startsWith('0x') || raw.startsWith('0X')) {
          return { num: Number.parseInt(raw.slice(2), 16) >>> 0, isFloat: false };
        }
        if (raw.startsWith('0b') || raw.startsWith('0B')) {
          return { num: Number.parseInt(raw.slice(2), 2) >>> 0, isFloat: false };
        }
        if (raw.includes('.') || raw.endsWith('f') || raw.endsWith('F')) {
          return { num: Number.parseFloat(raw), isFloat: true };
        }
        return { num: Number.parseInt(raw, 10), isFloat: false };
      }
      if (tok.kind === 'ident') {
        next();
        const rawName = tok.text;
        const cleanReg = rawName.startsWith('$') ? rawName.slice(1) : rawName;

        // 1. Register lookup (explicit $reg or exact match on name/alias)
        const reg = ctx.registers.find(
          (r) =>
            r.name.toLowerCase() === cleanReg.toLowerCase() ||
            (r.alias && r.alias.toLowerCase() === cleanReg.toLowerCase())
        );
        if (reg && (rawName.startsWith('$') || reg.name.toLowerCase() === rawName.toLowerCase() || reg.alias?.toLowerCase() === rawName.toLowerCase())) {
          return {
            num: reg.floatValue !== undefined ? reg.floatValue : reg.value >>> 0,
            isFloat: reg.floatValue !== undefined,
            castScalarType: reg.floatValue !== undefined ? 'float' : 'uint32_t',
          };
        }

        // 2. DWARF variable lookup (rich struct/type aware)
        const dwarfVar = ctx.elf.dwarfVariables?.find((v) => v.name === rawName);
        if (dwarfVar && dwarfVar.address !== undefined) {
          const td = lookupDwarfType(dwarfVar.typeName);
          if (td && td.kind === 'struct') {
            return {
              num: dwarfVar.address >>> 0,
              isFloat: false,
              lvalueAddr: dwarfVar.address >>> 0,
              dwarfTypeName: td.name,
            };
          }
          const read = readTypedScalar(ctx, dwarfVar.address, dwarfVar.typeName);
          return {
            num: read.num,
            isFloat: read.isFloat,
            lvalueAddr: dwarfVar.address >>> 0,
            castScalarType: dwarfVar.typeName,
          };
        }

        // 3. ELF symbol lookup
        const sym = ctx.elf.symbols.find((s) => s.name === rawName);
        if (sym) {
          const addr = sym.value >>> 0;
          if (sym.type === 'FUNC') {
            return { num: addr, isFloat: false, lvalueAddr: addr, castScalarType: 'func*' };
          }
          const isFloatGuess = /float|pid|kp|ki|kd|rpm|temp|volt|curr|duty|pitch|gyro|iq/i.test(rawName);
          const read = readTypedScalar(ctx, addr, isFloatGuess ? 'float' : 'uint32_t');
          return {
            num: read.num,
            isFloat: read.isFloat,
            lvalueAddr: addr,
            castScalarType: isFloatGuess ? 'float' : 'uint32_t',
          };
        }

        throw new Error(`未找到符号或寄存器 '${rawName}'`);
      }

      throw new Error(`语法错误：意外的标记 '${tok.text || 'EOF'}'`);
    };

    const result = parseLogicalOr();
    if (peek().kind !== 'eof') {
      throw new Error(`语法错误：多余的标记 '${peek().text}'`);
    }

    const byteSize = scalarByteSize(result.castScalarType);
    const watchType: WatchValueType = result.isFloat
      ? byteSize === 8 ? 'f64' : 'f32'
      : result.castScalarType?.startsWith('int') || result.castScalarType?.startsWith('i')
      ? 'i32'
      : 'hex32';

    const hex = watchType === 'f64' ? '0x' + new DataView(new Float64Array([result.num]).buffer).getBigUint64(0,true).toString(16).padStart(16,'0')
      : result.isFloat
      ? floatToHexBits(result.num)
      : `0x${(result.num >>> 0).toString(16).padStart(8, '0')}`;

    const formatted = result.dwarfTypeName
      ? `struct ${result.dwarfTypeName} @ 0x${((result.lvalueAddr ?? result.num) >>> 0).toString(16).padStart(8, '0')}`
      : watchType === 'f64' ? String(result.num) : result.isFloat
      ? result.num.toFixed(4)
      : `${result.num} (${hex})`;

    return {
      ok: true,
      value: result.num,
      isFloat: result.isFloat,
      address: result.lvalueAddr,
      byteSize: result.dwarfTypeName ? undefined : byteSize,
      typeName: result.dwarfTypeName ?? result.castScalarType,
      watchType,
      formatted,
      hex,
    };
  } catch (err) {
    return {
      ok: false,
      value: 0,
      isFloat: false,
      watchType: 'hex32',
      formatted: '',
      hex: '0x00000000',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
