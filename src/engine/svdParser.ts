// SPDX-License-Identifier: BSD-3-Clause
import {
  PeripheralDef,
  PeripheralInterrupt,
  PeripheralRegister,
  PeripheralRegisterField,
  SvdEnumValue,
} from '../types/debugger';

export interface ParsedSvdDevice {
  deviceName: string;
  description: string;
  peripherals: PeripheralDef[];
}

interface XmlNodeLike {
  readonly tagName: string;
  readonly parent: XmlNodeLike | null;
  readonly children: XmlNodeLike[];
  readonly textContent: string;
  getAttribute(name: string): string | null;
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, ent: string) => {
    switch (ent) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        if (ent.startsWith('#x') || ent.startsWith('#X')) {
          const cp = Number.parseInt(ent.slice(2), 16);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
        }
        if (ent.startsWith('#')) {
          const cp = Number.parseInt(ent.slice(1), 10);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
        }
        return '';
    }
  });
}

function wrapDomElement(el: Element, parent: XmlNodeLike | null): XmlNodeLike {
  const children: XmlNodeLike[] = [];
  const node: XmlNodeLike = {
    tagName: el.tagName,
    parent,
    children,
    get textContent() {
      return el.textContent ?? '';
    },
    getAttribute(name: string) {
      return el.getAttribute(name);
    },
  };
  for (let i = 0; i < el.children.length; i++) {
    children.push(wrapDomElement(el.children[i]!, node));
  }
  return node;
}

/**
 * Lightweight pure-TS XML parser fallback for Node.js tests (when DOMParser is
 * unavailable). Handles XML declarations, comments, CDATA, attributes, entities,
 * and self-closing tags cleanly.
 */
function parseXmlFallback(xmlText: string): XmlNodeLike {
  interface MutableNode extends XmlNodeLike {
    attrs: Record<string, string>;
    textParts: string[];
  }
  const root: MutableNode = {
    tagName: '#document',
    parent: null,
    children: [],
    attrs: {},
    textParts: [],
    get textContent() {
      return this.textParts.join('');
    },
    getAttribute(name: string) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
    },
  };

  const stack: MutableNode[] = [root];
  const len = xmlText.length;
  let pos = 0;

  while (pos < len) {
    const lt = xmlText.indexOf('<', pos);
    if (lt < 0) {
      const tail = xmlText.slice(pos);
      if (tail) stack[stack.length - 1]!.textParts.push(decodeXmlEntities(tail));
      break;
    }
    if (lt > pos) {
      const text = xmlText.slice(pos, lt);
      stack[stack.length - 1]!.textParts.push(decodeXmlEntities(text));
    }
    if (xmlText.startsWith('<!--', lt)) {
      const end = xmlText.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('SVD XML 解析失败：未闭合的注释。');
      pos = end + 3;
      continue;
    }
    if (xmlText.startsWith('<![CDATA[', lt)) {
      const end = xmlText.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('SVD XML 解析失败：未闭合的 CDATA。');
      stack[stack.length - 1]!.textParts.push(xmlText.slice(lt + 9, end));
      pos = end + 3;
      continue;
    }
    if (xmlText.startsWith('<?', lt)) {
      const end = xmlText.indexOf('?>', lt + 2);
      if (end < 0) throw new Error('SVD XML 解析失败：未闭合的处理指令。');
      pos = end + 2;
      continue;
    }
    if (xmlText.startsWith('<!', lt)) {
      const end = xmlText.indexOf('>', lt + 2);
      if (end < 0) throw new Error('SVD XML 解析失败。');
      pos = end + 1;
      continue;
    }
    if (xmlText.startsWith('</', lt)) {
      const gt = xmlText.indexOf('>', lt + 2);
      if (gt < 0) throw new Error('SVD XML 解析失败：未闭合的结束标签。');
      const closeTag = xmlText.slice(lt + 2, gt).trim();
      const top = stack[stack.length - 1]!;
      if (stack.length <= 1 || top.tagName !== closeTag) {
        throw new Error(`SVD XML 解析失败：标签不匹配 </${closeTag}>。`);
      }
      stack.pop();
      pos = gt + 1;
      continue;
    }

    const gt = xmlText.indexOf('>', lt + 1);
    if (gt < 0) throw new Error('SVD XML 解析失败：未闭合的标签。');
    const selfClosing = xmlText[gt - 1] === '/';
    const inner = xmlText.slice(lt + 1, selfClosing ? gt - 1 : gt).trim();
    const spaceIdx = inner.search(/\s/);
    const tagName = spaceIdx < 0 ? inner : inner.slice(0, spaceIdx);
    if (!tagName) throw new Error('SVD XML 解析失败：空标签名。');

    const attrs: Record<string, string> = {};
    if (spaceIdx >= 0) {
      const attrPart = inner.slice(spaceIdx + 1);
      const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let m: RegExpExecArray | null;
      while ((m = attrRe.exec(attrPart)) !== null) {
        attrs[m[1]!] = decodeXmlEntities(m[2] ?? m[3] ?? '');
      }
    }

    const parent = stack[stack.length - 1]!;
    const el: MutableNode = {
      tagName,
      parent,
      children: [],
      attrs,
      textParts: [],
      get textContent() {
        if (this.children.length === 0) return this.textParts.join('');
        return (
          this.textParts.join('') +
          this.children.map((c) => c.textContent).join('')
        );
      },
      getAttribute(name: string) {
        return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
      },
    };
    parent.children.push(el);
    if (!selfClosing) stack.push(el);
    pos = gt + 1;
  }

  if (stack.length !== 1) {
    throw new Error(`SVD XML 解析失败：未闭合标签 <${stack[stack.length - 1]!.tagName}>。`);
  }
  return root;
}

function parseXmlDocument(xmlText: string): XmlNodeLike {
  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('SVD XML 解析失败，请确认上传的是标准 CMSIS-SVD (.svd) 文件。');
    }
    const rootEl = doc.documentElement;
    if (!rootEl) {
      throw new Error('无效的 CMSIS-SVD 文件：缺少 <device> 根节点。');
    }
    return {
      tagName: '#document',
      parent: null,
      children: [wrapDomElement(rootEl, null)],
      textContent: '',
      getAttribute: () => null,
    };
  }
  return parseXmlFallback(xmlText);
}

function childOf(parent: XmlNodeLike, tagName: string): XmlNodeLike | undefined {
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i]!;
    if (child.tagName === tagName) return child;
  }
  return undefined;
}

function childrenOf(parent: XmlNodeLike, tagName: string): XmlNodeLike[] {
  const out: XmlNodeLike[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i]!;
    if (child.tagName === tagName) out.push(child);
  }
  return out;
}

function textOf(parent: XmlNodeLike, tagName: string): string {
  const child = childOf(parent, tagName);
  return child ? child.textContent.trim() : '';
}

function rawTextOf(parent: XmlNodeLike, tagName: string): string {
  const child = childOf(parent, tagName);
  return child ? child.textContent : '';
}

/**
 * Preserves multi-line datasheet comments from SVD `<description>` elements
 * while stripping XML indentation noise and normalizing line breaks.
 */
export function cleanSvdDescription(raw: string): string {
  if (!raw) return '';
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[0]!.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  if (!lines.length) return '';

  // Compute common leading indentation on subsequent non-empty lines (line 0 often starts right after `<description>`).
  let minIndent = Infinity;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const m = line.match(/^([ \t]+)/);
    minIndent = Math.min(minIndent, m ? m[1]!.length : 0);
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;

  const cleaned: string[] = [];
  let blankRun = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(/[ \t]+$/g, '');
    if (i === 0) {
      line = line.trimStart();
    } else if (minIndent > 0) {
      line = line.slice(Math.min(minIndent, line.search(/\S|$/) ));
    }
    if (!line.trim()) {
      blankRun++;
      if (blankRun <= 1) cleaned.push('');
    } else {
      blankRun = 0;
      cleaned.push(line);
    }
  }
  return cleaned.join('\n').trim();
}

function parseSvdNumber(raw: string): number {
  const s = raw.trim().replace(/_/g, '');
  if (!s) return 0;
  if (/^0x/i.test(s)) return Number.parseInt(s.slice(2), 16) >>> 0;
  if (/^#/.test(s)) return Number.parseInt(s.slice(1), 2) >>> 0;
  if (/^0b/i.test(s)) return Number.parseInt(s.slice(2), 2) >>> 0;
  const n = Number.parseInt(s, 10);
  return Number.isNaN(n) ? 0 : n >>> 0;
}

function parseSvdOptionalNumber(raw: string): number | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  return parseSvdNumber(s);
}

function mapAccess(raw: string): 'RW' | 'RO' | 'WO' {
  const low = raw.trim().toLowerCase();
  if (low === 'read-only') return 'RO';
  if (low === 'write-only' || low === 'writeonce') return 'WO';
  return 'RW';
}

export function formatFieldAccessBadge(
  access?: 'RW' | 'RO' | 'WO',
  modifiedWriteValues?: string,
  readAction?: string,
): string {
  const mwv = (modifiedWriteValues ?? '').trim().toLowerCase();
  if (mwv === 'onetoclear') return 'W1C';
  if (mwv === 'onetoset') return 'W1S';
  if (mwv === 'onetotoggle') return 'W1T';
  if (mwv === 'zerotoclear') return 'W0C';
  if (mwv === 'zerotoset') return 'W0S';
  if (mwv === 'zerototoggle') return 'W0T';
  const ra = (readAction ?? '').trim().toLowerCase();
  if (ra === 'clear' && access === 'RO') return 'RC';
  if (ra === 'clear') return 'RW/RC';
  return access ?? 'RW';
}

function parseFieldRange(fieldEl: XmlNodeLike): { lsb: number; msb: number; bitWidth: number; bitsLabel: string } {
  const bitRange = textOf(fieldEl, 'bitRange');
  if (bitRange) {
    const m = bitRange.match(/\[(\d+):(\d+)\]/);
    if (m) {
      const a = Number.parseInt(m[1]!, 10);
      const b = Number.parseInt(m[2]!, 10);
      const msb = Math.max(a, b);
      const lsb = Math.min(a, b);
      return { lsb, msb, bitWidth: msb - lsb + 1, bitsLabel: msb === lsb ? `${lsb}` : `${msb}:${lsb}` };
    }
  }
  const bitOffsetStr = textOf(fieldEl, 'bitOffset');
  const bitWidthStr = textOf(fieldEl, 'bitWidth');
  if (bitOffsetStr) {
    const lsb = Number.parseInt(bitOffsetStr, 10) || 0;
    const width = Math.max(1, Number.parseInt(bitWidthStr, 10) || 1);
    const msb = lsb + width - 1;
    return { lsb, msb, bitWidth: width, bitsLabel: msb === lsb ? `${lsb}` : `${msb}:${lsb}` };
  }
  const lsb = Number.parseInt(textOf(fieldEl, 'lsb'), 10) || 0;
  const msb = Number.parseInt(textOf(fieldEl, 'msb'), 10) || lsb;
  const lo = Math.min(lsb, msb);
  const hi = Math.max(lsb, msb);
  return { lsb: lo, msb: hi, bitWidth: hi - lo + 1, bitsLabel: hi === lo ? `${lo}` : `${hi}:${lo}` };
}

export function extractFieldValue(regValue: number, bitsLabel: string): number {
  const parts = bitsLabel.split(':');
  const msb = Number.parseInt(parts[0]!, 10);
  const lsb = parts.length > 1 ? Number.parseInt(parts[1]!, 10) : msb;
  if (Number.isNaN(msb) || Number.isNaN(lsb)) return 0;
  const width = Math.max(1, Math.min(32, msb - lsb + 1));
  const mask = width === 32 ? 0xffffffff : ((1 << width) - 1) >>> 0;
  return ((regValue >>> lsb) & mask) >>> 0;
}

/**
 * Writes a bitfield value into a 32-bit peripheral register using SVD `[msb:lsb]` notation.
 */
export function setFieldValue(regValue: number, bitsLabel: string, fieldVal: number): number {
  const parts = bitsLabel.split(':');
  const msb = Number.parseInt(parts[0]!, 10);
  const lsb = parts.length > 1 ? Number.parseInt(parts[1]!, 10) : msb;
  if (Number.isNaN(msb) || Number.isNaN(lsb)) return regValue >>> 0;
  const width = Math.max(1, Math.min(32, msb - lsb + 1));
  const mask = width === 32 ? 0xffffffff : ((1 << width) - 1) >>> 0;
  const shiftedMask = (mask << lsb) >>> 0;
  const cleared = (regValue >>> 0) & (~shiftedMask >>> 0);
  const inserted = (((fieldVal >>> 0) & mask) << lsb) >>> 0;
  return (cleared | inserted) >>> 0;
}

/**
 * Resolves a human-readable SVD `<enumeratedValue>` label for a bitfield value.
 */
export function formatFieldEnumLabel(value: number, enums?: SvdEnumValue[]): string | null {
  if (!enums || enums.length === 0) return null;
  const target = value >>> 0;
  const hit = enums.find((item) => (item.value >>> 0) === target);
  return hit ? hit.name : null;
}

function parseLiteralToken(raw: string): number | null {
  const t = raw.trim().replace(/_/g, '');
  if (/^0x[0-9a-f]+$/i.test(t)) return Number.parseInt(t.slice(2), 16) >>> 0;
  if (/^0b[01]+$/i.test(t)) return Number.parseInt(t.slice(2), 2) >>> 0;
  if (/^\d+'b[01]+$/i.test(t)) return Number.parseInt(t.split(/'b/i)[1]!, 2) >>> 0;
  if (/^\d+'h[0-9a-f]+$/i.test(t)) return Number.parseInt(t.split(/'h/i)[1]!, 16) >>> 0;
  if (/^\d+'d\d+$/i.test(t)) return Number.parseInt(t.split(/'d/i)[1]!, 10) >>> 0;
  if (/^[01]+b$/i.test(t)) return Number.parseInt(t.slice(0, -1), 2) >>> 0;
  if (/^\d+$/.test(t)) return Number.parseInt(t, 10) >>> 0;
  return null;
}

/**
 * Extracts structured value-option tables embedded inside multi-line vendor SVD
 * `<description>` blocks (common in HPMicro and vendor-generated SVDs that omit
 * `<enumeratedValues>`): e.g.
 *   `0: auto turn on and off`
 *   `1 - Enable`
 *   `0x0: 1 byte`
 *   `0b01: divide by 2`
 */
export function parseDescriptionEnums(description: string, bitWidth: number): SvdEnumValue[] | undefined {
  if (!description || bitWidth < 1 || bitWidth > 8) return undefined;
  // Per-bit multi-bit bus registers describe bit 0/1 meaning per pin, not whole-field enum values.
  if (bitWidth > 1 && /each bit\b|per bit\b|bit\s*\[\s*\w+\s*\]/i.test(description)) return undefined;

  const maxVal = (1 << bitWidth) - 1;
  const parsed: SvdEnumValue[] = [];
  const seen = new Set<number>();

  const lineRe =
    /^\s*(?:[-*•]\s*)?(0x[0-9a-f]+|0b[01]+|\d+'[bhd][0-9a-f]+|[01]{2,}b|\d+)\s*(?:[:：=]|=>|->|\s[-–—]\s)\s*(.+?)\s*$/i;

  for (const line of description.split('\n')) {
    const m = line.match(lineRe);
    if (!m) continue;
    const val = parseLiteralToken(m[1]!);
    if (val === null || val < 0 || val > maxVal || seen.has(val)) continue;
    const text = m[2]!.trim();
    if (!text) continue;
    seen.add(val);
    const shortName = text.length > 52 ? text.slice(0, 49).trimEnd() + '…' : text;
    parsed.push({
      name: shortName,
      value: val,
      description: text,
      inferred: true,
    });
  }

  if (parsed.length < 2) return undefined;
  parsed.sort((a, b) => a.value - b.value);
  return parsed;
}

function parseEnumeratedValuesNode(evGroupEl: XmlNodeLike): SvdEnumValue[] | undefined {
  const enumEls = childrenOf(evGroupEl, 'enumeratedValue');
  if (enumEls.length === 0) return undefined;
  const parsed: SvdEnumValue[] = [];
  const seen = new Set<number>();
  for (const evEl of enumEls) {
    const rawVal = textOf(evEl, 'value');
    if (!rawVal || /[xX]/.test(rawVal.replace(/^0x/i, ''))) {
      continue;
    }
    const name = textOf(evEl, 'name');
    if (!name) continue;
    const val = parseSvdNumber(rawVal);
    if (seen.has(val)) continue;
    seen.add(val);
    const desc = cleanSvdDescription(rawTextOf(evEl, 'description'));
    parsed.push({
      name,
      value: val,
      description: desc || undefined,
    });
  }
  if (parsed.length === 0) return undefined;
  parsed.sort((a, b) => a.value - b.value);
  return parsed;
}

function addressNumber(raw: string): number {
  const clean = raw.trim();
  if (!/^(?:0x[\da-f]+|\d+|0b[01]+|#[01]+)$/i.test(clean) ||
      Number(clean.replace(/^#/, '0b')) > 0xffffffff) {
    throw Error('SVD 地址无效: ' + raw);
  }
  return parseSvdNumber(clean);
}

/**
 * Expands CMSIS-SVD `<dimIndex>` values:
 * - `0-7` (numeric range)
 * - `A-F` (single-letter range)
 * - `CMP0,CMP1,CMP2` (comma-separated list)
 * - `0-3,5-7` (mixed comma-separated ranges)
 */
function expandDimIndex(dimIndex: string, count: number, ownerName: string): string[] {
  const trimmed = dimIndex.trim();
  if (!trimmed) {
    return Array.from({ length: count }, (_, i) => String(i));
  }
  const labels: string[] = [];
  for (const token of trimmed.split(',').map((s) => s.trim()).filter(Boolean)) {
    const numRange = token.match(/^(\d+)-(\d+)$/);
    if (numRange) {
      const start = Number.parseInt(numRange[1]!, 10);
      const end = Number.parseInt(numRange[2]!, 10);
      if (!Number.isSafeInteger(end) || end < start || end - start + 1 > count - labels.length) {
        throw Error('SVD dimIndex 范围无效: ' + ownerName);
      }
      for (let i = start; i <= end; i++) labels.push(String(i));
      continue;
    }
    const alphaRange = token.match(/^([A-Za-z])-([A-Za-z])$/);
    if (alphaRange) {
      const start = alphaRange[1]!.charCodeAt(0);
      const end = alphaRange[2]!.charCodeAt(0);
      if (end < start) throw Error('SVD dimIndex 范围无效: ' + ownerName);
      for (let c = start; c <= end; c++) labels.push(String.fromCharCode(c));
      continue;
    }
    labels.push(token);
  }
  if (labels.length !== count) {
    throw Error('SVD dimIndex 与 dim 不匹配: ' + ownerName);
  }
  return labels;
}

function inherited(node: XmlNodeLike, key: string): string {
  for (let current: XmlNodeLike | null = node; current; current = current.parent) {
    if (current.tagName === 'registers' || current.tagName === 'peripherals' || current.tagName === 'fields') {
      continue;
    }
    const value = textOf(current, key);
    if (value) return value;
  }
  return '';
}

function cloneFields(fields?: PeripheralRegisterField[]): PeripheralRegisterField[] | undefined {
  return fields?.map((f) => ({
    ...f,
    enumeratedValues: f.enumeratedValues?.map((e) => ({ ...e })),
  }));
}

function cloneRegister(r: PeripheralRegister, baseAddress: number): PeripheralRegister {
  return {
    ...r,
    address: (baseAddress + r.offset) >>> 0,
    fields: cloneFields(r.fields),
  };
}

interface EnumRegistry {
  byKey: Map<string, SvdEnumValue[]>;
  byShortName: Map<string, SvdEnumValue[]>;
}

function resolveDerivedEnum(
  derivedFrom: string,
  periphName: string,
  regName: string,
  fieldName: string,
  enums: EnumRegistry,
): SvdEnumValue[] | undefined {
  const candidates = [
    derivedFrom,
    `${periphName}.${regName}.${fieldName}.${derivedFrom}`,
    `${periphName}.${regName}.${derivedFrom}`,
    `${periphName}.${derivedFrom}`,
  ];
  for (const key of candidates) {
    const hit = enums.byKey.get(key);
    if (hit) return hit.map((e) => ({ ...e }));
  }
  const shortHit = enums.byShortName.get(derivedFrom);
  return shortHit?.map((e) => ({ ...e }));
}

function parseFieldsOfRegister(
  rEl: XmlNodeLike,
  periphName: string,
  rName: string,
  resetVal: number,
  regAccessRaw: string,
  regMwv: string,
  regReadAction: string,
  enums: EnumRegistry,
  fieldRegistry: Map<string, PeripheralRegisterField>,
): PeripheralRegisterField[] | undefined {
  const fieldsContainer = childOf(rEl, 'fields');
  if (!fieldsContainer) return undefined;
  const fieldEls = childrenOf(fieldsContainer, 'field');
  if (!fieldEls.length) return undefined;

  const out: PeripheralRegisterField[] = [];
  const localByName = new Map<string, PeripheralRegisterField>();

  for (const fEl of fieldEls) {
    const rawName = textOf(fEl, 'name') || 'BIT';
    const derivedFrom = fEl.getAttribute('derivedFrom');
    const baseField = derivedFrom
      ? localByName.get(derivedFrom) ??
        fieldRegistry.get(derivedFrom) ??
        fieldRegistry.get(`${periphName}.${rName}.${derivedFrom}`) ??
        fieldRegistry.get(`${periphName}.${derivedFrom}`)
      : undefined;

    const hasExplicitRange =
      Boolean(textOf(fEl, 'bitRange')) ||
      Boolean(textOf(fEl, 'bitOffset')) ||
      Boolean(textOf(fEl, 'lsb'));
    const range = hasExplicitRange
      ? parseFieldRange(fEl)
      : baseField && baseField.lsb !== undefined && baseField.msb !== undefined
        ? {
            lsb: baseField.lsb,
            msb: baseField.msb,
            bitWidth: baseField.bitWidth ?? baseField.msb - baseField.lsb + 1,
            bitsLabel: baseField.bits,
          }
        : parseFieldRange(fEl);

    const dimStr = textOf(fEl, 'dim');
    const dimCount = dimStr ? addressNumber(dimStr) : 1;
    const dimInc = dimStr ? addressNumber(textOf(fEl, 'dimIncrement')) : 0;
    const labels = dimStr ? expandDimIndex(textOf(fEl, 'dimIndex'), dimCount, rawName) : [''];

    const fDesc = cleanSvdDescription(rawTextOf(fEl, 'description')) || baseField?.description || '';
    const fAccessRaw = textOf(fEl, 'access') || regAccessRaw;
    const fAccess = fAccessRaw ? mapAccess(fAccessRaw) : baseField?.access ?? 'RW';
    const fMwv = textOf(fEl, 'modifiedWriteValues') || regMwv || baseField?.modifiedWriteValues || '';
    const fReadAction = textOf(fEl, 'readAction') || regReadAction || baseField?.readAction || '';

    // Parse <enumeratedValues> (supports multiple read/write blocks & derivedFrom)
    const evGroups = childrenOf(fEl, 'enumeratedValues');
    let enumeratedValues: SvdEnumValue[] | undefined;
    for (const evGroup of evGroups) {
      const evDerived = evGroup.getAttribute('derivedFrom');
      let parsedEv = parseEnumeratedValuesNode(evGroup);
      if (!parsedEv && evDerived) {
        parsedEv = resolveDerivedEnum(evDerived, periphName, rName, rawName, enums);
      }
      if (parsedEv) {
        const evName = textOf(evGroup, 'name');
        if (evName) {
          enums.byKey.set(`${periphName}.${rName}.${rawName}.${evName}`, parsedEv);
          enums.byKey.set(`${periphName}.${evName}`, parsedEv);
          enums.byKey.set(evName, parsedEv);
          if (!enums.byShortName.has(evName)) enums.byShortName.set(evName, parsedEv);
        }
        // Prefer read-write or first available enumeratedValues block
        const usage = textOf(evGroup, 'usage').toLowerCase();
        if (!enumeratedValues || usage === 'read-write') {
          enumeratedValues = parsedEv;
        }
      }
    }
    if (!enumeratedValues && baseField?.enumeratedValues) {
      enumeratedValues = baseField.enumeratedValues.map((e) => ({ ...e }));
    }
    if (!enumeratedValues && fDesc) {
      enumeratedValues = parseDescriptionEnums(fDesc, range.bitWidth);
    }

    for (let i = 0; i < dimCount; i++) {
      const label = labels[i]!;
      const fName = dimStr
        ? rawName.includes('%s')
          ? rawName.replaceAll('%s', label)
          : `${rawName}${label}`
        : rawName;
      const lsb = range.lsb + i * dimInc;
      const msb = lsb + range.bitWidth - 1;
      const bitsLabel = msb === lsb ? `${lsb}` : `${msb}:${lsb}`;
      const fieldObj: PeripheralRegisterField = {
        name: fName,
        bits: bitsLabel,
        lsb,
        msb,
        bitWidth: range.bitWidth,
        access: fAccess,
        modifiedWriteValues: fMwv || undefined,
        readAction: fReadAction || undefined,
        value: extractFieldValue(resetVal, bitsLabel),
        description: fDesc || undefined,
        enumeratedValues: enumeratedValues?.map((e) => ({ ...e })),
      };
      out.push(fieldObj);
      localByName.set(fName, fieldObj);
      fieldRegistry.set(`${periphName}.${rName}.${fName}`, fieldObj);
      if (!dimStr) fieldRegistry.set(`${periphName}.${fName}`, fieldObj);
    }
  }

  out.sort((a, b) => (b.msb ?? Number.parseInt(b.bits, 10)) - (a.msb ?? Number.parseInt(a.bits, 10)));
  return out.length > 0 ? out : undefined;
}

// Cluster and register offsets are relative to their immediate parent.
function* expandRegisters(
  parent: XmlNodeLike,
  ancestors: Set<XmlNodeLike>,
  clusterNodes: Map<string, XmlNodeLike>,
  prefix = '',
  base = 0,
  reserved = false,
): Generator<{ rEl: XmlNodeLike; rName: string; offset: number; reserved: boolean }> {
  if (ancestors.has(parent)) throw Error('SVD cluster 循环引用');
  ancestors.add(parent);
  for (const node of parent.children) {
    if (node.tagName !== 'cluster' && node.tagName !== 'register') continue;
    const name = textOf(node, 'name');
    const offset = base + addressNumber(textOf(node, 'addressOffset'));
    const dim = textOf(node, 'dim');
    const count = dim ? addressNumber(dim) : 1;
    const stride = dim ? addressNumber(textOf(node, 'dimIncrement')) : 0;
    if (!count || (count > 1 && !stride) || offset + (count - 1) * stride > 0xffffffff) throw Error('SVD 数组大小无效: ' + name);
    const labels = dim ? expandDimIndex(textOf(node, 'dimIndex'), count, name) : [''];

    if (node.tagName === 'cluster') {
      clusterNodes.set(name, node);
    }

    for (let i = 0; i < count; i++) {
      const label = labels[i]!;
      const rName =
        prefix +
        (name.includes('%s') ? name.replaceAll('%s', label) : dim ? `${name}[${label}]` : name);
      const relative = offset + i * stride;
      const skip = reserved || /^(?:rsv|reserved)\d*$/i.test(label) || /^reserved/i.test(name);
      if (node.tagName === 'cluster') {
        const derivedClusterName = node.getAttribute('derivedFrom');
        const hasLocalChildren = node.children.some(
          (c) => c.tagName === 'register' || c.tagName === 'cluster',
        );
        const targetCluster =
          !hasLocalChildren && derivedClusterName
            ? clusterNodes.get(derivedClusterName) ?? node
            : node;
        yield* expandRegisters(targetCluster, ancestors, clusterNodes, rName + '.', relative, skip);
      } else {
        yield { rEl: node, rName, offset: relative, reserved: skip };
      }
    }
  }
  ancestors.delete(parent);
}

function parseInterrupts(pEl: XmlNodeLike): PeripheralInterrupt[] | undefined {
  const irqEls = childrenOf(pEl, 'interrupt');
  if (!irqEls.length) return undefined;
  const out: PeripheralInterrupt[] = [];
  const seen = new Set<string>();
  for (const irq of irqEls) {
    const name = textOf(irq, 'name');
    const valStr = textOf(irq, 'value');
    if (!name || !valStr) continue;
    const value = parseSvdNumber(valStr);
    const key = `${name}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const desc = cleanSvdDescription(rawTextOf(irq, 'description'));
    out.push({ name, value, description: desc || undefined });
  }
  out.sort((a, b) => a.value - b.value);
  return out.length ? out : undefined;
}

/**
 * Parses a standard CMSIS-SVD XML file into ProbeX Insight PeripheralDef[] with
 * full multi-line comments, bitfields, access/write semantics, interrupts,
 * `<enumeratedValues>` (plus description-embedded option tables), dim arrays,
 * and forward/chained `derivedFrom` inheritance.
 */
export function parseCmsisSvdXml(xmlText: string): ParsedSvdDevice {
  const doc = parseXmlDocument(xmlText);
  const deviceEl = childOf(doc, 'device');
  if (!deviceEl) {
    throw new Error('无效的 CMSIS-SVD 文件：缺少 <device> 根节点。');
  }

  const deviceName = textOf(deviceEl, 'name') || 'Custom MCU';
  const description = cleanSvdDescription(rawTextOf(deviceEl, 'description')) || 'CMSIS-SVD Peripheral Map';
  const peripheralsContainer = childOf(deviceEl, 'peripherals');
  const periphEls = peripheralsContainer ? childrenOf(peripheralsContainer, 'peripheral') : [];

  const elByName = new Map<string, XmlNodeLike>();
  const orderedNames: string[] = [];
  for (const pEl of periphEls) {
    const name = textOf(pEl, 'name');
    if (!name) continue;
    elByName.set(name, pEl);
    orderedNames.push(name);
  }

  const byName = new Map<string, PeripheralDef>();
  const resolving = new Set<string>();
  const enums: EnumRegistry = { byKey: new Map(), byShortName: new Map() };
  const regRegistry = new Map<string, PeripheralRegister>();
  const fieldRegistry = new Map<string, PeripheralRegisterField>();
  const clusterRegistry = new Map<string, XmlNodeLike>();

  const parseLocalRegisters = (
    pEl: XmlNodeLike,
    periphName: string,
    baseAddress: number,
  ): PeripheralRegister[] => {
    const regEls = childOf(pEl, 'registers');
    if (!regEls) return [];
    const registers: PeripheralRegister[] = [];
    const localRegByName = new Map<string, PeripheralRegister>();

    for (const { rEl, rName, offset, reserved } of expandRegisters(regEls, new Set(), clusterRegistry)) {
      if (baseAddress + offset > 0xffffffff) throw Error('SVD 地址溢出: ' + rName);
      const rDerived = rEl.getAttribute('derivedFrom');
      const baseReg = rDerived
        ? localRegByName.get(rDerived) ??
          regRegistry.get(rDerived) ??
          regRegistry.get(`${periphName}.${rDerived}`)
        : undefined;

      const resetValStr = inherited(rEl, 'resetValue');
      const resetVal = resetValStr ? parseSvdNumber(resetValStr) : baseReg?.resetValue ?? 0;
      const resetMask = parseSvdOptionalNumber(inherited(rEl, 'resetMask')) ?? baseReg?.resetMask;
      const sizeStr = inherited(rEl, 'size');
      const sizeBits = sizeStr ? parseSvdNumber(sizeStr) : baseReg?.sizeBits ?? 32;
      const accessRaw = inherited(rEl, 'access');
      const access = accessRaw ? mapAccess(accessRaw) : baseReg?.access ?? 'RW';
      const mwv = textOf(rEl, 'modifiedWriteValues') || inherited(rEl, 'modifiedWriteValues') || baseReg?.modifiedWriteValues || '';
      const readActionType = textOf(rEl, 'readAction') || inherited(rEl, 'readAction') || baseReg?.readActionType || '';
      const alternateGroup = textOf(rEl, 'alternateGroup') || baseReg?.alternateGroup || undefined;
      const rDesc = cleanSvdDescription(rawTextOf(rEl, 'description')) || baseReg?.description || rName;

      const parsedFields = parseFieldsOfRegister(
        rEl,
        periphName,
        rName,
        resetVal,
        accessRaw,
        mwv,
        readActionType,
        enums,
        fieldRegistry,
      );
      const fields = parsedFields ?? cloneFields(baseReg?.fields)?.map((f) => ({
        ...f,
        value: extractFieldValue(resetVal, f.bits),
      }));

      const hasFieldReadAction = Boolean(fields?.some((f) => Boolean(f.readAction)));
      const effectiveAccess =
        access !== 'RW'
          ? access
          : fields?.every((f) => f.access === 'RO')
            ? 'RO'
            : fields?.every((f) => f.access === 'WO')
              ? 'WO'
              : 'RW';

      const reg: PeripheralRegister = {
        name: rName,
        offset,
        address: (baseAddress + offset) >>> 0,
        value: resetVal,
        prevValue: resetVal,
        resetValue: resetVal,
        resetMask,
        sizeBits,
        reserved,
        readAction: Boolean(readActionType) || hasFieldReadAction,
        readActionType: readActionType || undefined,
        modifiedWriteValues: mwv || undefined,
        alternateGroup,
        access: effectiveAccess,
        description: rDesc,
        fields,
      };
      registers.push(reg);
      localRegByName.set(rName, reg);
      regRegistry.set(`${periphName}.${rName}`, reg);
    }

    return registers;
  };

  const resolvePeripheral = (name: string): PeripheralDef => {
    const cached = byName.get(name);
    if (cached) return cached;
    const pEl = elByName.get(name);
    if (!pEl) throw Error('SVD 未找到基类外设: ' + name);
    if (resolving.has(name)) throw Error('SVD 外设继承存在循环引用: ' + name);
    resolving.add(name);

    const baseAddress = addressNumber(textOf(pEl, 'baseAddress'));
    const derivedFrom = pEl.getAttribute('derivedFrom');
    const pDesc = cleanSvdDescription(rawTextOf(pEl, 'description'));
    const pGroup = textOf(pEl, 'groupName');
    const localIrqs = parseInterrupts(pEl);

    let parentDef: PeripheralDef | undefined;
    let registers: PeripheralRegister[] = [];

    if (derivedFrom) {
      parentDef = resolvePeripheral(derivedFrom);
      if (parentDef.registers.some((r) => baseAddress + r.offset > 0xffffffff)) {
        throw Error('SVD 外设范围无效: ' + name);
      }
      registers = parentDef.registers.map((r) => cloneRegister(r, baseAddress));
    }

    const localRegisters = parseLocalRegisters(pEl, name, baseAddress);
    if (localRegisters.length > 0) {
      if (registers.length === 0) {
        registers = localRegisters;
      } else {
        const byRegName = new Map(registers.map((r, idx) => [r.name, idx]));
        for (const lr of localRegisters) {
          const existingIdx = byRegName.get(lr.name);
          if (existingIdx !== undefined) {
            registers[existingIdx] = lr;
          } else {
            byRegName.set(lr.name, registers.length);
            registers.push(lr);
          }
        }
      }
    }

    const def: PeripheralDef = {
      name,
      groupName: pGroup || parentDef?.groupName || undefined,
      baseAddress,
      description: pDesc || parentDef?.description || (derivedFrom ? `Derived from ${derivedFrom}` : name),
      interrupts: localIrqs ?? parentDef?.interrupts?.map((i) => ({ ...i })),
      registers,
    };

    resolving.delete(name);
    byName.set(name, def);
    return def;
  };

  const peripherals: PeripheralDef[] = [];
  for (const name of orderedNames) {
    peripherals.push(resolvePeripheral(name));
  }

  if (peripherals.length === 0) {
    throw new Error('SVD 文件中未找到任何 <peripheral> 定义。');
  }

  return { deviceName, description, peripherals };
}

// The memory transport currently performs aligned 32-bit peripheral accesses.
export function canReadSvdRegister(r: PeripheralRegister) {
  return !r.reserved && (r.sizeBits ?? 32) === 32 && !(r.address & 3) && r.access !== 'WO' && !r.readAction;
}

export function canWriteSvdRegister(r: PeripheralRegister) {
  return !r.reserved && (r.sizeBits ?? 32) === 32 && !(r.address & 3) && r.access !== 'RO';
}
