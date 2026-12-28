// SPDX-License-Identifier: BSD-3-Clause
import {
  CpuArchitecture,
  DisasmInstruction,
  ElfSymbol,
  RiscvIsaExtensions,
} from '../types/debugger';

const ARM_REGS = [
  'r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7',
  'r8', 'r9', 'r10', 'r11', 'r12', 'sp', 'lr', 'pc',
];

const ARM_COND = [
  'eq', 'ne', 'cs', 'cc', 'mi', 'pl', 'vs', 'vc',
  'hi', 'ls', 'ge', 'lt', 'gt', 'le', '', '',
];

const RV_REGS = [
  'zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2',
  's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5',
  'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7',
  's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6',
];

const RV_FREGS = [
  'ft0', 'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7',
  'fs0', 'fs1', 'fa0', 'fa1', 'fa2', 'fa3', 'fa4', 'fa5',
  'fa6', 'fa7', 'fs2', 'fs3', 'fs4', 'fs5', 'fs6', 'fs7',
  'fs8', 'fs9', 'fs10', 'fs11', 'ft8', 'ft9', 'ft10', 'ft11',
];

const RV_CSRS: Record<number, string> = {
  0x001: 'fflags',
  0x002: 'frm',
  0x003: 'fcsr',
  0x300: 'mstatus',
  0x301: 'misa',
  0x304: 'mie',
  0x305: 'mtvec',
  0x340: 'mscratch',
  0x341: 'mepc',
  0x342: 'mcause',
  0x343: 'mtval',
  0x344: 'mip',
  0xb00: 'mcycle',
  0xb02: 'minstret',
  0xc00: 'cycle',
  0xc01: 'time',
  0xc02: 'instret',
};

const RV_RM = ['rne', 'rtz', 'rdn', 'rup', 'rmm', 'rsv5', 'rsv6', 'dyn'];

export const FULL_RV32GCB_EXTENSIONS: RiscvIsaExtensions = {
  I: true,
  M: true,
  A: true,
  F: true,
  D: true,
  C: true,
  Zicsr: true,
  Zifencei: true,
  Zba: true,
  Zbb: true,
  Zbc: true,
  Zbs: true,
  XAndes: false,
};

function signExtend(val: number, bits: number): number {
  const shift = 32 - bits;
  return (val << shift) >> shift;
}

function hex32(val: number): string {
  return '0x' + (val >>> 0).toString(16).padStart(8, '0');
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

function formatRegList(mask: number, extraReg?: string): string {
  const regs: string[] = [];
  for (let i = 0; i < 8; i++) {
    if (mask & (1 << i)) regs.push(ARM_REGS[i]!);
  }
  if (extraReg) regs.push(extraReg);
  return `{${regs.join(', ')}}`;
}

function formatCsr(csr: number): string {
  return RV_CSRS[csr] ?? `0x${csr.toString(16).padStart(3, '0')}`;
}

function formatAmoAqRl(word: number): string {
  const aq = (word >>> 26) & 1;
  const rl = (word >>> 25) & 1;
  if (aq && rl) return '.aqrl';
  if (aq) return '.aq';
  if (rl) return '.rl';
  return '';
}

function decodeArmThumb(
  view: DataView,
  offset: number,
  addr: number,
  littleEndian: boolean,
  symMap: Map<number, string>
): DisasmInstruction {
  const hw1 = view.getUint16(offset, littleEndian);
  const top5 = hw1 >>> 11;
  const is32Bit = top5 === 0x1d || top5 === 0x1e || top5 === 0x1f;

  if (is32Bit && offset + 4 <= view.byteLength) {
    const hw2 = view.getUint16(offset + 2, littleEndian);
    const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, 4);
    const bytesHex = bytesToHex(bytes);

    // BL / BLX / B.W (Thumb-2)
    if ((hw1 & 0xf800) === 0xf000 && (hw2 & 0xc000) === 0xc000) {
      const S = (hw1 >>> 10) & 1;
      const J1 = (hw2 >>> 13) & 1;
      const J2 = (hw2 >>> 11) & 1;
      const I1 = ~(J1 ^ S) & 1;
      const I2 = ~(J2 ^ S) & 1;
      const imm10 = hw1 & 0x3ff;
      const imm11 = hw2 & 0x7ff;
      const rawImm = (S << 24) | (I1 << 23) | (I2 << 22) | (imm10 << 12) | (imm11 << 1);
      const disp = signExtend(rawImm, 25);
      const target = (addr + 4 + disp) >>> 0;
      const sym = symMap.get(target) ?? symMap.get(target | 1);
      const isLink = (hw2 & 0x4000) !== 0;
      const mnemonic = isLink ? 'bl' : 'b.w';
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic,
        operands: sym ? `${hex32(target)} <${sym}>` : hex32(target),
        isaExt: 'Thumb-2',
        branchTarget: target,
      };
    }

    // MOVW / MOVT
    if ((hw1 & 0xfb30) === 0xf200 && (hw2 & 0x8000) === 0) {
      const isMovt = ((hw1 >>> 7) & 1) === 1;
      const imm4 = hw1 & 0xf;
      const i = (hw1 >>> 10) & 1;
      const imm3 = (hw2 >>> 12) & 0x7;
      const rd = (hw2 >>> 8) & 0xf;
      const imm8 = hw2 & 0xff;
      const imm16 = (imm4 << 12) | (i << 11) | (imm3 << 8) | imm8;
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: isMovt ? 'movt' : 'movw',
        operands: `${ARM_REGS[rd]}, #0x${imm16.toString(16)}`,
        isaExt: 'Thumb-2',
      };
    }

    // LDR.W / STR.W immediate unsigned offset
    if ((hw1 & 0xffe0) === 0xf8d0 || (hw1 & 0xffe0) === 0xf8c0) {
      const isLoad = (hw1 & 0x0010) !== 0;
      const rn = hw1 & 0xf;
      const rt = (hw2 >>> 12) & 0xf;
      const imm12 = hw2 & 0xfff;
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: isLoad ? 'ldr.w' : 'str.w',
        operands: `${ARM_REGS[rt]}, [${ARM_REGS[rn]}${imm12 ? `, #0x${imm12.toString(16)}` : ''}]`,
        isaExt: 'Thumb-2',
      };
    }

    // MUL.W / SDIV / UDIV
    if ((hw1 & 0xfff0) === 0xfb00 && (hw2 & 0x00f0) === 0x0000) {
      const rn = hw1 & 0xf;
      const rd = (hw2 >>> 8) & 0xf;
      const rm = hw2 & 0xf;
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: 'mul.w',
        operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, ${ARM_REGS[rm]}`,
        isaExt: 'Thumb-2',
      };
    }

    if ((hw1 & 0xffd0) === 0xfb90 && (hw2 & 0xf0f0) === 0xf0f0) {
      const isUnsigned = ((hw1 >>> 5) & 1) === 1;
      const rn = hw1 & 0xf;
      const rd = (hw2 >>> 8) & 0xf;
      const rm = hw2 & 0xf;
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: isUnsigned ? 'udiv' : 'sdiv',
        operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, ${ARM_REGS[rm]}`,
        isaExt: 'Thumb-2',
      };
    }

    // VFP / Cortex-M4F basic float ops (VLDR / VSTR / VADD.F32 / VMUL.F32 / VMLA.F32)
    if ((hw1 & 0xff30) === 0xed10 && (hw2 & 0x0f00) === 0x0a00) {
      const isLoad = ((hw1 >>> 4) & 1) === 1;
      const rn = hw1 & 0xf;
      const D = (hw1 >>> 6) & 1;
      const vd = (((hw2 >>> 12) & 0xf) << 1) | D;
      const imm8 = (hw2 & 0xff) << 2;
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: isLoad ? 'vldr.f32' : 'vstr.f32',
        operands: `s${vd}, [${ARM_REGS[rn]}${imm8 ? `, #${imm8}` : ''}]`,
        isaExt: 'FPv4-SP',
      };
    }

    return {
      address: addr,
      bytes,
      bytesHex,
      size: 4,
      mnemonic: '.word',
      operands: `0x${((hw1 << 16) | hw2 >>> 0).toString(16).padStart(8, '0')}`,
      isaExt: 'Thumb-2',
    };
  }

  const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, 2);
  const bytesHex = bytesToHex(bytes);

  // NOP / WFI / WFE / SEV
  if (hw1 === 0xbf00) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'nop', operands: '', isaExt: 'Thumb' };
  if (hw1 === 0xbf30) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'wfi', operands: '', isaExt: 'Thumb' };
  if (hw1 === 0xb672) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'cpsid', operands: 'i', isaExt: 'Thumb' };
  if (hw1 === 0xb662) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'cpsie', operands: 'i', isaExt: 'Thumb' };

  // PUSH / POP
  if ((hw1 & 0xfe00) === 0xb400) {
    const lr = (hw1 & 0x0100) ? 'lr' : undefined;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'push', operands: formatRegList(hw1 & 0xff, lr), isaExt: 'Thumb' };
  }
  if ((hw1 & 0xfe00) === 0xbc00) {
    const pc = (hw1 & 0x0100) ? 'pc' : undefined;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'pop', operands: formatRegList(hw1 & 0xff, pc), isaExt: 'Thumb' };
  }

  // ADD/SUB SP immediate
  if ((hw1 & 0xff80) === 0xb000) {
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'add', operands: `sp, #${(hw1 & 0x7f) << 2}`, isaExt: 'Thumb' };
  }
  if ((hw1 & 0xff80) === 0xb080) {
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'sub', operands: `sp, #${(hw1 & 0x7f) << 2}`, isaExt: 'Thumb' };
  }

  // BX / BLX
  if ((hw1 & 0xff87) === 0x4700) {
    const rm = (hw1 >>> 3) & 0xf;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'bx', operands: ARM_REGS[rm]!, isaExt: 'Thumb' };
  }
  if ((hw1 & 0xff87) === 0x4780) {
    const rm = (hw1 >>> 3) & 0xf;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'blx', operands: ARM_REGS[rm]!, isaExt: 'Thumb' };
  }

  // MOV high registers
  if ((hw1 & 0xff00) === 0x4600) {
    const rd = ((hw1 >>> 4) & 0x8) | (hw1 & 0x7);
    const rm = (hw1 >>> 3) & 0xf;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'mov', operands: `${ARM_REGS[rd]}, ${ARM_REGS[rm]}`, isaExt: 'Thumb' };
  }

  // MOVS / CMP / ADDS / SUBS imm8
  if ((hw1 & 0xe000) === 0x2000) {
    const op = (hw1 >>> 11) & 0x3;
    const rd = (hw1 >>> 8) & 0x7;
    const imm8 = hw1 & 0xff;
    const mnemonics = ['movs', 'cmp', 'adds', 'subs'];
    return {
      address: addr,
      bytes,
      bytesHex,
      size: 2,
      mnemonic: mnemonics[op]!,
      operands: `${ARM_REGS[rd]}, #${imm8}`,
      isaExt: 'Thumb',
    };
  }

  // Shift / Add / Sub register (0x0000..0x1fff)
  if ((hw1 & 0xe000) === 0x0000) {
    const op = (hw1 >>> 11) & 0x3;
    const rd = hw1 & 0x7;
    const rn = (hw1 >>> 3) & 0x7;
    const imm5 = (hw1 >>> 6) & 0x1f;
    if (op === 3) {
      const subOp = (hw1 >>> 9) & 0x3;
      const rmOrImm3 = (hw1 >>> 6) & 0x7;
      if (subOp === 0) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'adds', operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, ${ARM_REGS[rmOrImm3]}`, isaExt: 'Thumb' };
      if (subOp === 1) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'subs', operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, ${ARM_REGS[rmOrImm3]}`, isaExt: 'Thumb' };
      if (subOp === 2) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'adds', operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, #${rmOrImm3}`, isaExt: 'Thumb' };
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'subs', operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, #${rmOrImm3}`, isaExt: 'Thumb' };
    }
    const shiftMn = ['lsls', 'lsrs', 'asrs'][op]!;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: shiftMn, operands: `${ARM_REGS[rd]}, ${ARM_REGS[rn]}, #${imm5}`, isaExt: 'Thumb' };
  }

  // Data-processing ALU (0x4000..0x43ff)
  if ((hw1 & 0xfc00) === 0x4000) {
    const aluOps = [
      'ands', 'eors', 'lsls', 'lsrs', 'asrs', 'adcs', 'sbcs', 'rors',
      'tst', 'rsbs', 'cmp', 'cmn', 'orrs', 'muls', 'bics', 'mvns',
    ];
    const op = (hw1 >>> 6) & 0xf;
    const rm = (hw1 >>> 3) & 0x7;
    const rd = hw1 & 0x7;
    return { address: addr, bytes, bytesHex, size: 2, mnemonic: aluOps[op]!, operands: `${ARM_REGS[rd]}, ${ARM_REGS[rm]}`, isaExt: 'Thumb' };
  }

  // LDR literal (PC-relative)
  if ((hw1 & 0xf800) === 0x4800) {
    const rt = (hw1 >>> 8) & 0x7;
    const imm8 = (hw1 & 0xff) << 2;
    const target = ((addr + 4) & ~3) + imm8;
    const sym = symMap.get(target);
    return {
      address: addr,
      bytes,
      bytesHex,
      size: 2,
      mnemonic: 'ldr',
      operands: `${ARM_REGS[rt]}, [pc, #${imm8}]`,
      comment: sym ? `= ${sym} (${hex32(target)})` : `= ${hex32(target)}`,
      isaExt: 'Thumb',
    };
  }

  // STR / LDR immediate word (0x6000..0x6fff)
  if ((hw1 & 0xf000) === 0x6000) {
    const isLoad = (hw1 & 0x0800) !== 0;
    const imm5 = ((hw1 >>> 6) & 0x1f) << 2;
    const rn = (hw1 >>> 3) & 0x7;
    const rt = hw1 & 0x7;
    return {
      address: addr,
      bytes,
      bytesHex,
      size: 2,
      mnemonic: isLoad ? 'ldr' : 'str',
      operands: `${ARM_REGS[rt]}, [${ARM_REGS[rn]}${imm5 ? `, #${imm5}` : ''}]`,
      isaExt: 'Thumb',
    };
  }

  // STR / LDR SP-relative (0x9000..0x9fff)
  if ((hw1 & 0xf000) === 0x9000) {
    const isLoad = (hw1 & 0x0800) !== 0;
    const rt = (hw1 >>> 8) & 0x7;
    const imm8 = (hw1 & 0xff) << 2;
    return {
      address: addr,
      bytes,
      bytesHex,
      size: 2,
      mnemonic: isLoad ? 'ldr' : 'str',
      operands: `${ARM_REGS[rt]}, [sp${imm8 ? `, #${imm8}` : ''}]`,
      isaExt: 'Thumb',
    };
  }

  // Conditional branch B<c>
  if ((hw1 & 0xf000) === 0xd000 && (hw1 & 0x0f00) < 0x0e00) {
    const cond = (hw1 >>> 8) & 0xf;
    const disp = signExtend((hw1 & 0xff) << 1, 9);
    const target = (addr + 4 + disp) >>> 0;
    const sym = symMap.get(target);
    return {
      address: addr,
      bytes,
      bytesHex,
      size: 2,
      mnemonic: `b${ARM_COND[cond]}`,
      operands: sym ? `${hex32(target)} <${sym}>` : hex32(target),
      branchTarget: target,
      isaExt: 'Thumb',
    };
  }

  // Unconditional branch B
  if ((hw1 & 0xf800) === 0xe000) {
    const disp = signExtend((hw1 & 0x7ff) << 1, 12);
    const target = (addr + 4 + disp) >>> 0;
    const sym = symMap.get(target);
    return {
      address: addr,
      bytes,
      bytesHex,
      size: 2,
      mnemonic: 'b',
      operands: sym ? `${hex32(target)} <${sym}>` : hex32(target),
      branchTarget: target,
      isaExt: 'Thumb',
    };
  }

  return {
    address: addr,
    bytes,
    bytesHex,
    size: 2,
    mnemonic: '.hword',
    operands: `0x${hw1.toString(16).padStart(4, '0')}`,
    isaExt: 'Thumb',
  };
}

/**
 * Complete RV32GCB (I + M + A + F + D + C + Zicsr + Zifencei + Zba + Zbb + Zbc + Zbs) Decoder
 */
function decodeRiscvCompressed(
  hw: number,
  bytes: Uint8Array,
  bytesHex: string,
  addr: number,
  symMap: Map<number, string>
): DisasmInstruction {
  const op = hw & 0x3;
  const funct3 = (hw >>> 13) & 0x7;
  const rdPrime = 8 + ((hw >>> 2) & 0x7);
  const rs1Prime = 8 + ((hw >>> 7) & 0x7);
  const rs2Prime = 8 + ((hw >>> 2) & 0x7);

  if (op === 0) {
    if (funct3 === 0) {
      const nzuimm =
        (((hw >>> 5) & 1) << 3) |
        (((hw >>> 6) & 1) << 2) |
        (((hw >>> 7) & 0xf) << 6) |
        (((hw >>> 11) & 0x3) << 4);
      if (nzuimm !== 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.addi4spn', operands: `${RV_REGS[rdPrime]}, sp, ${nzuimm}`, isaExt: 'C' };
      }
    }
    if (funct3 === 1) {
      const uimm = (((hw >>> 5) & 0x3) << 6) | (((hw >>> 10) & 0x7) << 3);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.fld', operands: `${RV_FREGS[rdPrime]}, ${uimm}(${RV_REGS[rs1Prime]})`, isaExt: 'C+D' };
    }
    if (funct3 === 2) {
      const uimm = (((hw >>> 5) & 1) << 6) | (((hw >>> 6) & 1) << 2) | (((hw >>> 10) & 0x7) << 3);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.lw', operands: `${RV_REGS[rdPrime]}, ${uimm}(${RV_REGS[rs1Prime]})`, isaExt: 'C' };
    }
    if (funct3 === 3) {
      const uimm = (((hw >>> 5) & 1) << 6) | (((hw >>> 6) & 1) << 2) | (((hw >>> 10) & 0x7) << 3);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.flw', operands: `${RV_FREGS[rdPrime]}, ${uimm}(${RV_REGS[rs1Prime]})`, isaExt: 'C+F' };
    }
    if (funct3 === 5) {
      const uimm = (((hw >>> 5) & 0x3) << 6) | (((hw >>> 10) & 0x7) << 3);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.fsd', operands: `${RV_FREGS[rs2Prime]}, ${uimm}(${RV_REGS[rs1Prime]})`, isaExt: 'C+D' };
    }
    if (funct3 === 6) {
      const uimm = (((hw >>> 5) & 1) << 6) | (((hw >>> 6) & 1) << 2) | (((hw >>> 10) & 0x7) << 3);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.sw', operands: `${RV_REGS[rs2Prime]}, ${uimm}(${RV_REGS[rs1Prime]})`, isaExt: 'C' };
    }
    if (funct3 === 7) {
      const uimm = (((hw >>> 5) & 1) << 6) | (((hw >>> 6) & 1) << 2) | (((hw >>> 10) & 0x7) << 3);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.fsw', operands: `${RV_FREGS[rs2Prime]}, ${uimm}(${RV_REGS[rs1Prime]})`, isaExt: 'C+F' };
    }
  }

  if (op === 1) {
    const rd = (hw >>> 7) & 0x1f;
    const nzimm6 = signExtend((((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f), 6);
    if (funct3 === 0) {
      if (rd === 0 && nzimm6 === 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.nop', operands: '', isaExt: 'C' };
      }
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.addi', operands: `${RV_REGS[rd]}, ${nzimm6}`, isaExt: 'C' };
    }
    if (funct3 === 1 || funct3 === 5) {
      const jImm =
        (((hw >>> 12) & 1) << 11) |
        (((hw >>> 11) & 1) << 4) |
        (((hw >>> 9) & 0x3) << 8) |
        (((hw >>> 8) & 1) << 10) |
        (((hw >>> 7) & 1) << 6) |
        (((hw >>> 6) & 1) << 7) |
        (((hw >>> 3) & 0x7) << 1) |
        (((hw >>> 2) & 1) << 5);
      const disp = signExtend(jImm, 12);
      const target = (addr + disp) >>> 0;
      const sym = symMap.get(target);
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 2,
        mnemonic: funct3 === 1 ? 'c.jal' : 'c.j',
        operands: sym ? `${hex32(target)} <${sym}>` : hex32(target),
        branchTarget: target,
        isaExt: 'C',
      };
    }
    if (funct3 === 2) {
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.li', operands: `${RV_REGS[rd]}, ${nzimm6}`, isaExt: 'C' };
    }
    if (funct3 === 3) {
      if (rd === 2) {
        const imm16 =
          (((hw >>> 12) & 1) << 9) |
          (((hw >>> 6) & 1) << 4) |
          (((hw >>> 5) & 1) << 6) |
          (((hw >>> 3) & 0x3) << 7) |
          (((hw >>> 2) & 1) << 5);
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.addi16sp', operands: `sp, ${signExtend(imm16, 10)}`, isaExt: 'C' };
      }
      const luiImm = (((hw >>> 12) & 1) << 17) | (((hw >>> 2) & 0x1f) << 12);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.lui', operands: `${RV_REGS[rd]}, 0x${((luiImm >>> 12) & 0xfffff).toString(16)}`, isaExt: 'C' };
    }
    if (funct3 === 4) {
      const subOp = (hw >>> 10) & 0x3;
      const shamt = (((hw >>> 12) & 1) << 5) | ((hw >>> 2) & 0x1f);
      if (subOp === 0) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.srli', operands: `${RV_REGS[rs1Prime]}, ${shamt}`, isaExt: 'C' };
      if (subOp === 1) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.srai', operands: `${RV_REGS[rs1Prime]}, ${shamt}`, isaExt: 'C' };
      if (subOp === 2) return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.andi', operands: `${RV_REGS[rs1Prime]}, ${nzimm6}`, isaExt: 'C' };
      const aluSub = (hw >>> 5) & 0x3;
      const aluNames = ['c.sub', 'c.xor', 'c.or', 'c.and'];
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: aluNames[aluSub]!, operands: `${RV_REGS[rs1Prime]}, ${RV_REGS[rs2Prime]}`, isaExt: 'C' };
    }
    if (funct3 === 6 || funct3 === 7) {
      const bImm =
        (((hw >>> 12) & 1) << 8) |
        (((hw >>> 10) & 0x3) << 3) |
        (((hw >>> 5) & 0x3) << 6) |
        (((hw >>> 3) & 0x3) << 1) |
        (((hw >>> 2) & 1) << 5);
      const disp = signExtend(bImm, 9);
      const target = (addr + disp) >>> 0;
      const sym = symMap.get(target);
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 2,
        mnemonic: funct3 === 6 ? 'c.beqz' : 'c.bnez',
        operands: `${RV_REGS[rs1Prime]}, ${sym ? `${hex32(target)} <${sym}>` : hex32(target)}`,
        branchTarget: target,
        isaExt: 'C',
      };
    }
  }

  if (op === 2) {
    const rd = (hw >>> 7) & 0x1f;
    const rs2 = (hw >>> 2) & 0x1f;
    if (funct3 === 0) {
      const shamt = (((hw >>> 12) & 1) << 5) | rs2;
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.slli', operands: `${RV_REGS[rd]}, ${shamt}`, isaExt: 'C' };
    }
    if (funct3 === 1) {
      const uimm = (((hw >>> 12) & 1) << 5) | (((hw >>> 5) & 0x3) << 3) | (((hw >>> 2) & 0x7) << 6);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.fldsp', operands: `${RV_FREGS[rd]}, ${uimm}(sp)`, isaExt: 'C+D' };
    }
    if (funct3 === 2) {
      const uimm = (((hw >>> 12) & 1) << 5) | (((hw >>> 4) & 0x7) << 2) | (((hw >>> 2) & 0x3) << 6);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.lwsp', operands: `${RV_REGS[rd]}, ${uimm}(sp)`, isaExt: 'C' };
    }
    if (funct3 === 3) {
      const uimm = (((hw >>> 12) & 1) << 5) | (((hw >>> 4) & 0x7) << 2) | (((hw >>> 2) & 0x3) << 6);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.flwsp', operands: `${RV_FREGS[rd]}, ${uimm}(sp)`, isaExt: 'C+F' };
    }
    if (funct3 === 4) {
      const bit12 = (hw >>> 12) & 1;
      if (bit12 === 0 && rs2 === 0 && rd !== 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: rd === 1 ? 'ret' : 'c.jr', operands: rd === 1 ? '' : RV_REGS[rd]!, isaExt: 'C' };
      }
      if (bit12 === 0 && rs2 !== 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.mv', operands: `${RV_REGS[rd]}, ${RV_REGS[rs2]}`, isaExt: 'C' };
      }
      if (bit12 === 1 && rd === 0 && rs2 === 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.ebreak', operands: '', isaExt: 'C' };
      }
      if (bit12 === 1 && rs2 === 0 && rd !== 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.jalr', operands: RV_REGS[rd]!, isaExt: 'C' };
      }
      if (bit12 === 1 && rs2 !== 0) {
        return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.add', operands: `${RV_REGS[rd]}, ${RV_REGS[rs2]}`, isaExt: 'C' };
      }
    }
    if (funct3 === 5) {
      const uimm = (((hw >>> 10) & 0x7) << 3) | (((hw >>> 7) & 0x7) << 6);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.fsdsp', operands: `${RV_FREGS[rs2]}, ${uimm}(sp)`, isaExt: 'C+D' };
    }
    if (funct3 === 6) {
      const uimm = (((hw >>> 9) & 0xf) << 2) | (((hw >>> 7) & 0x3) << 6);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.swsp', operands: `${RV_REGS[rs2]}, ${uimm}(sp)`, isaExt: 'C' };
    }
    if (funct3 === 7) {
      const uimm = (((hw >>> 9) & 0xf) << 2) | (((hw >>> 7) & 0x3) << 6);
      return { address: addr, bytes, bytesHex, size: 2, mnemonic: 'c.fswsp', operands: `${RV_FREGS[rs2]}, ${uimm}(sp)`, isaExt: 'C+F' };
    }
  }

  return {
    address: addr,
    bytes,
    bytesHex,
    size: 2,
    mnemonic: '.hword',
    operands: `0x${hw.toString(16).padStart(4, '0')}`,
    isaExt: 'C',
  };
}

function decodeRiscv32(
  view: DataView,
  offset: number,
  addr: number,
  littleEndian: boolean,
  symMap: Map<number, string>,
  andes: boolean
): DisasmInstruction {
  const hw = view.getUint16(offset, littleEndian);
  // Check 16-bit compressed RVC instruction: low 2 bits != 0b11
  if ((hw & 0x3) !== 0x3 || offset + 4 > view.byteLength) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, 2);
    return decodeRiscvCompressed(hw, bytes, bytesToHex(bytes), addr, symMap);
  }

  const word = view.getUint32(offset, littleEndian);
  const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, 4);
  const bytesHex = bytesToHex(bytes);

  const opcode = word & 0x7f;
  const rd = (word >>> 7) & 0x1f;
  const funct3 = (word >>> 12) & 0x7;
  const rs1 = (word >>> 15) & 0x1f;
  const rs2 = (word >>> 20) & 0x1f;
  const funct7 = (word >>> 25) & 0x7f;
  const funct5 = (word >>> 27) & 0x1f;

  const immI = signExtend(word >>> 20, 12);
  const immS = signExtend(((word >>> 25) << 5) | ((word >>> 7) & 0x1f), 12);
  const immB = signExtend(
    (((word >>> 31) & 1) << 12) |
      (((word >>> 7) & 1) << 11) |
      (((word >>> 25) & 0x3f) << 5) |
      (((word >>> 8) & 0xf) << 1),
    13
  );
  const immU = (word & 0xfffff000) >>> 0;
  const immJ = signExtend(
    (((word >>> 31) & 1) << 20) |
      (((word >>> 12) & 0xff) << 12) |
      (((word >>> 20) & 1) << 11) |
      (((word >>> 21) & 0x3ff) << 1),
    21
  );

  // Custom opcode spaces are vendor-specific. Only use Andes encodings
  // when the ELF declares XAndes.
  if (andes) {
    const nds = (name: string, operands: string): DisasmInstruction => ({
      address: addr, bytes, bytesHex, size: 4, mnemonic: 'nds.' + name, operands, isaExt: 'XAndes',
    });
    if (opcode === 0x5b) {
      if (funct3 === 0 && funct7 >= 5 && funct7 <= 7) {
        return nds(['lea.h', 'lea.w', 'lea.d'][funct7 - 5]!, `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${RV_REGS[rs2]}`);
      }
      if (funct3 === 2 || funct3 === 3) {
        return nds(funct3 === 2 ? 'bfoz' : 'bfos',
          `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${word >>> 26}, ${(word >>> 20) & 63}`);
      }
      if (funct3 >= 5) {
        const bit30 = (word >>> 30) & 1;
        const name = funct3 === 7 ? (bit30 ? 'bbs' : 'bbc') : (funct3 === 5 ? 'beqc' : 'bnec');
        const constant = rs2 | ((rd & 1) << 5) | (funct3 === 7 ? 0 : bit30 << 6);
        const delta = signExtend(((word >>> 31) << 10) | ((funct7 & 31) << 5) | (rd & 30), 11);
        const target = (addr + delta) >>> 0;
        const label = symMap.get(target);
        const dest = label ? `${hex32(target)} <${label}>` : hex32(target);
        return { ...nds(name, `${RV_REGS[rs1]}, ${constant}, ${dest}`), branchTarget: target };
      }
    }
    // Match rv32-breakpoint-step's gp_effect: for opcode 0x0b bit 14 is
    // imm[0] in all four operations, including addigp. 0x2b uses all of funct3.
    const gp = opcode === 0x0b
      ? ['lbgp', 'addigp', 'lbugp', 'sbgp'][funct3 & 3]
      : opcode === 0x2b ? ['shgp', 'lhgp', 'lwgp', '', 'swgp', 'lhugp'][funct3] : '';
    if (gp) {
      const store = gp.startsWith('s');
      // GP-relative offsets reuse the S/I fields with rotated upper bits.
      const low = store ? rd : rs2;
      const high = ((rs1 & 3) << 15) | ((rs1 >>> 2) << 12) | ((low & 1) << 11)
        | ((funct7 & 63) << 5);
      const offset = gp === 'lwgp' || gp === 'swgp'
        ? signExtend(high | (low & 28) | ((low & 2) << 16) | ((word >>> 31) << 18), 19)
        : signExtend(high | (low & 30) | (opcode === 0x0b ? funct3 >>> 2 : 0) | ((word >>> 31) << 17), 18);
      return nds(gp, `${RV_REGS[store ? rs2 : rd]}, ${offset}`);
    }
  }

  switch (opcode) {
    case 0x37: // LUI
      return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'lui', operands: `${RV_REGS[rd]}, 0x${(immU >>> 12).toString(16)}`, isaExt: 'I' };
    case 0x17: // AUIPC
      return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'auipc', operands: `${RV_REGS[rd]}, 0x${(immU >>> 12).toString(16)}`, isaExt: 'I' };
    case 0x6f: { // JAL
      const target = (addr + immJ) >>> 0;
      const sym = symMap.get(target);
      const targetStr = sym ? `${hex32(target)} <${sym}>` : hex32(target);
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: rd === 0 ? 'j' : 'jal',
        operands: rd === 0 ? targetStr : `${RV_REGS[rd]}, ${targetStr}`,
        branchTarget: target,
        isaExt: 'I',
      };
    }
    case 0x67: // JALR
      if (rd === 0 && rs1 === 1 && immI === 0) {
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'ret', operands: '', isaExt: 'I' };
      }
      return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'jalr', operands: `${RV_REGS[rd]}, ${immI}(${RV_REGS[rs1]})`, isaExt: 'I' };
    case 0x63: { // Branches
      const bOps: Record<number, string> = { 0: 'beq', 1: 'bne', 4: 'blt', 5: 'bge', 6: 'bltu', 7: 'bgeu' };
      const target = (addr + immB) >>> 0;
      const sym = symMap.get(target);
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: bOps[funct3] ?? 'b?',
        operands: `${RV_REGS[rs1]}, ${RV_REGS[rs2]}, ${sym ? `${hex32(target)} <${sym}>` : hex32(target)}`,
        branchTarget: target,
        isaExt: 'I',
      };
    }
    case 0x03: { // Integer Loads
      const lOps: Record<number, string> = { 0: 'lb', 1: 'lh', 2: 'lw', 4: 'lbu', 5: 'lhu' };
      return { address: addr, bytes, bytesHex, size: 4, mnemonic: lOps[funct3] ?? 'l?', operands: `${RV_REGS[rd]}, ${immI}(${RV_REGS[rs1]})`, isaExt: 'I' };
    }
    case 0x07: { // FP Loads (F / D)
      if (funct3 === 2) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'flw', operands: `${RV_FREGS[rd]}, ${immI}(${RV_REGS[rs1]})`, isaExt: 'F' };
      if (funct3 === 3) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fld', operands: `${RV_FREGS[rd]}, ${immI}(${RV_REGS[rs1]})`, isaExt: 'D' };
      break;
    }
    case 0x23: { // Integer Stores
      const sOps: Record<number, string> = { 0: 'sb', 1: 'sh', 2: 'sw' };
      return { address: addr, bytes, bytesHex, size: 4, mnemonic: sOps[funct3] ?? 's?', operands: `${RV_REGS[rs2]}, ${immS}(${RV_REGS[rs1]})`, isaExt: 'I' };
    }
    case 0x27: { // FP Stores (F / D)
      if (funct3 === 2) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fsw', operands: `${RV_FREGS[rs2]}, ${immS}(${RV_REGS[rs1]})`, isaExt: 'F' };
      if (funct3 === 3) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fsd', operands: `${RV_FREGS[rs2]}, ${immS}(${RV_REGS[rs1]})`, isaExt: 'D' };
      break;
    }
    case 0x13: { // OP-IMM (I + Zbb + Zbs)
      const shamt = rs2;
      if (funct3 === 0) {
        if (rd === 0 && rs1 === 0 && immI === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'nop', operands: '', isaExt: 'I' };
        if (immI === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'mv', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'I' };
        if (rs1 === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'li', operands: `${RV_REGS[rd]}, ${immI}`, isaExt: 'I' };
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'addi', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${immI}`, isaExt: 'I' };
      }
      if (funct3 === 1) {
        if (funct7 === 0x00) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'slli', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'I' };
        if (funct7 === 0x14) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'bseti', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'Zbs' };
        if (funct7 === 0x24) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'bclri', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'Zbs' };
        if (funct7 === 0x34) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'binvi', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'Zbs' };
        if (funct7 === 0x30) {
          if (rs2 === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'clz', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
          if (rs2 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'ctz', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
          if (rs2 === 2) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'cpop', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
          if (rs2 === 4) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sext.b', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
          if (rs2 === 5) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sext.h', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
        }
      }
      if (funct3 === 2) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'slti', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${immI}`, isaExt: 'I' };
      if (funct3 === 3) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sltiu', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${immI}`, isaExt: 'I' };
      if (funct3 === 4) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'xori', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${immI}`, isaExt: 'I' };
      if (funct3 === 5) {
        if (funct7 === 0x00) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'srli', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'I' };
        if (funct7 === 0x20) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'srai', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'I' };
        if (funct7 === 0x30) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'rori', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'Zbb' };
        if (funct7 === 0x24) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'bexti', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${shamt}`, isaExt: 'Zbs' };
        if ((word >>> 20) === 0x287) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'orc.b', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
        if ((word >>> 20) === 0x698) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'rev8', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
      }
      if (funct3 === 6) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'ori', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${immI}`, isaExt: 'I' };
      if (funct3 === 7) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'andi', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${immI}`, isaExt: 'I' };
      break;
    }
    case 0x33: { // OP (I + M + Zba + Zbb + Zbc + Zbs)
      const ops = `${RV_REGS[rd]}, ${RV_REGS[rs1]}, ${RV_REGS[rs2]}`;
      // Base RV32I
      if (funct7 === 0x00) {
        const m = ['add', 'sll', 'slt', 'sltu', 'xor', 'srl', 'or', 'and'][funct3]!;
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: m, operands: ops, isaExt: 'I' };
      }
      if (funct7 === 0x20) {
        if (funct3 === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sub', operands: ops, isaExt: 'I' };
        if (funct3 === 5) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sra', operands: ops, isaExt: 'I' };
        if (funct3 === 4) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'xnor', operands: ops, isaExt: 'Zbb' };
        if (funct3 === 6) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'orn', operands: ops, isaExt: 'Zbb' };
        if (funct3 === 7) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'andn', operands: ops, isaExt: 'Zbb' };
      }
      // RV32M
      if (funct7 === 0x01) {
        const m = ['mul', 'mulh', 'mulhsu', 'mulhu', 'div', 'divu', 'rem', 'remu'][funct3]!;
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: m, operands: ops, isaExt: 'M' };
      }
      // Zba: sh1add / sh2add / sh3add
      if (funct7 === 0x10) {
        if (funct3 === 2) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sh1add', operands: ops, isaExt: 'Zba' };
        if (funct3 === 4) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sh2add', operands: ops, isaExt: 'Zba' };
        if (funct3 === 6) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'sh3add', operands: ops, isaExt: 'Zba' };
      }
      // Zbb: min/minu/max/maxu, zext.h, rol/ror
      if (funct7 === 0x05) {
        if (funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'clmul', operands: ops, isaExt: 'Zbc' };
        if (funct3 === 2) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'clmulr', operands: ops, isaExt: 'Zbc' };
        if (funct3 === 3) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'clmulh', operands: ops, isaExt: 'Zbc' };
        if (funct3 === 4) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'min', operands: ops, isaExt: 'Zbb' };
        if (funct3 === 5) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'minu', operands: ops, isaExt: 'Zbb' };
        if (funct3 === 6) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'max', operands: ops, isaExt: 'Zbb' };
        if (funct3 === 7) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'maxu', operands: ops, isaExt: 'Zbb' };
      }
      if (funct7 === 0x04 && funct3 === 4 && rs2 === 0) {
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'zext.h', operands: `${RV_REGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'Zbb' };
      }
      if (funct7 === 0x30) {
        if (funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'rol', operands: ops, isaExt: 'Zbb' };
        if (funct3 === 5) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'ror', operands: ops, isaExt: 'Zbb' };
      }
      // Zbs: bset/bclr/binv/bext
      if (funct7 === 0x14 && funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'bset', operands: ops, isaExt: 'Zbs' };
      if (funct7 === 0x24 && funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'bclr', operands: ops, isaExt: 'Zbs' };
      if (funct7 === 0x34 && funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'binv', operands: ops, isaExt: 'Zbs' };
      if (funct7 === 0x24 && funct3 === 5) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'bext', operands: ops, isaExt: 'Zbs' };
      break;
    }
    case 0x2f: { // RV32A Atomic extension
      if (funct3 === 2) {
        const suffix = formatAmoAqRl(word);
        if (funct5 === 0x02) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `lr.w${suffix}`, operands: `${RV_REGS[rd]}, (${RV_REGS[rs1]})`, isaExt: 'A' };
        const amoMap: Record<number, string> = {
          0x03: 'sc.w',
          0x01: 'amoswap.w',
          0x00: 'amoadd.w',
          0x04: 'amoxor.w',
          0x0c: 'amoand.w',
          0x08: 'amoor.w',
          0x10: 'amomin.w',
          0x14: 'amomax.w',
          0x18: 'amominu.w',
          0x1c: 'amomaxu.w',
        };
        if (amoMap[funct5]) {
          return {
            address: addr,
            bytes,
            bytesHex,
            size: 4,
            mnemonic: `${amoMap[funct5]}${suffix}`,
            operands: `${RV_REGS[rd]}, ${RV_REGS[rs2]}, (${RV_REGS[rs1]})`,
            isaExt: 'A',
          };
        }
      }
      break;
    }
    case 0x43: // FMADD
    case 0x47: // FMSUB
    case 0x4b: // FNMSUB
    case 0x4f: { // FNMADD
      const fmt = (word >>> 25) & 0x3;
      const rs3 = (word >>> 27) & 0x1f;
      const isDouble = fmt === 1;
      const sfx = isDouble ? '.d' : '.s';
      const baseMap: Record<number, string> = {
        0x43: 'fmadd',
        0x47: 'fmsub',
        0x4b: 'fnmsub',
        0x4f: 'fnmadd',
      };
      return {
        address: addr,
        bytes,
        bytesHex,
        size: 4,
        mnemonic: `${baseMap[opcode]}${sfx}`,
        operands: `${RV_FREGS[rd]}, ${RV_FREGS[rs1]}, ${RV_FREGS[rs2]}, ${RV_FREGS[rs3]}`,
        isaExt: isDouble ? 'D' : 'F',
      };
    }
    case 0x53: { // OP-FP (RV32F / RV32D)
      const fmt = funct7 & 0x3; // 0 = single (.s), 1 = double (.d)
      const isDouble = fmt === 1;
      const sfx = isDouble ? '.d' : '.s';
      const ext = isDouble ? 'D' : 'F';
      const fops = `${RV_FREGS[rd]}, ${RV_FREGS[rs1]}, ${RV_FREGS[rs2]}`;

      if (funct5 === 0x00) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fadd${sfx}`, operands: fops, isaExt: ext };
      if (funct5 === 0x01) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fsub${sfx}`, operands: fops, isaExt: ext };
      if (funct5 === 0x02) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fmul${sfx}`, operands: fops, isaExt: ext };
      if (funct5 === 0x03) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fdiv${sfx}`, operands: fops, isaExt: ext };
      if (funct5 === 0x0b) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fsqrt${sfx}`, operands: `${RV_FREGS[rd]}, ${RV_FREGS[rs1]}`, isaExt: ext };
      if (funct5 === 0x04) {
        const sgn = ['fsgnj', 'fsgnjn', 'fsgnjx'][funct3]!;
        if (sgn) return { address: addr, bytes, bytesHex, size: 4, mnemonic: `${sgn}${sfx}`, operands: fops, isaExt: ext };
      }
      if (funct5 === 0x05) {
        const mm = funct3 === 0 ? 'fmin' : 'fmax';
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: `${mm}${sfx}`, operands: fops, isaExt: ext };
      }
      if (funct5 === 0x08) {
        if (fmt === 0 && rs2 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fcvt.s.d', operands: `${RV_FREGS[rd]}, ${RV_FREGS[rs1]}`, isaExt: 'D' };
        if (fmt === 1 && rs2 === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fcvt.d.s', operands: `${RV_FREGS[rd]}, ${RV_FREGS[rs1]}`, isaExt: 'D' };
      }
      if (funct5 === 0x14) {
        const cmp = funct3 === 2 ? 'feq' : funct3 === 1 ? 'flt' : 'fle';
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: `${cmp}${sfx}`, operands: `${RV_REGS[rd]}, ${RV_FREGS[rs1]}, ${RV_FREGS[rs2]}`, isaExt: ext };
      }
      if (funct5 === 0x18) {
        const toType = rs2 === 1 ? 'wu' : 'w';
        const rmStr = funct3 !== 7 ? `, ${RV_RM[funct3]}` : '';
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fcvt.${toType}${sfx}`, operands: `${RV_REGS[rd]}, ${RV_FREGS[rs1]}${rmStr}`, isaExt: ext };
      }
      if (funct5 === 0x1a) {
        const fromType = rs2 === 1 ? 'wu' : 'w';
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: `fcvt${sfx}.${fromType}`, operands: `${RV_FREGS[rd]}, ${RV_REGS[rs1]}`, isaExt: ext };
      }
      if (funct5 === 0x1c && fmt === 0) {
        if (funct3 === 0) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fmv.x.w', operands: `${RV_REGS[rd]}, ${RV_FREGS[rs1]}`, isaExt: 'F' };
        if (funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fclass.s', operands: `${RV_REGS[rd]}, ${RV_FREGS[rs1]}`, isaExt: 'F' };
      }
      if (funct5 === 0x1c && fmt === 1 && funct3 === 1) {
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fclass.d', operands: `${RV_REGS[rd]}, ${RV_FREGS[rs1]}`, isaExt: 'D' };
      }
      if (funct5 === 0x1e && fmt === 0 && funct3 === 0) {
        return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fmv.w.x', operands: `${RV_FREGS[rd]}, ${RV_REGS[rs1]}`, isaExt: 'F' };
      }
      break;
    }
    case 0x0f: { // FENCE / FENCE.I (Zifencei)
      if (funct3 === 1) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fence.i', operands: '', isaExt: 'Zifencei' };
      return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'fence', operands: 'iorw, iorw', isaExt: 'I' };
    }
    case 0x73: { // SYSTEM / Zicsr
      if (funct3 === 0) {
        if (word === 0x00000073) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'ecall', operands: '', isaExt: 'I' };
        if (word === 0x00100073) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'ebreak', operands: '', isaExt: 'I' };
        if (word === 0x30200073) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'mret', operands: '', isaExt: 'I' };
        if (word === 0x10500073) return { address: addr, bytes, bytesHex, size: 4, mnemonic: 'wfi', operands: '', isaExt: 'I' };
      }
      const csr = (word >>> 20) & 0xfff;
      const csrName = formatCsr(csr);
      const csrOps: Record<number, string> = {
        1: 'csrrw', 2: 'csrrs', 3: 'csrrc',
        5: 'csrrwi', 6: 'csrrsi', 7: 'csrrci',
      };
      if (csrOps[funct3]) {
        const src = funct3 >= 5 ? `${rs1}` : RV_REGS[rs1]!;
        return {
          address: addr,
          bytes,
          bytesHex,
          size: 4,
          mnemonic: csrOps[funct3],
          operands: `${RV_REGS[rd]}, ${csrName}, ${src}`,
          isaExt: 'Zicsr',
        };
      }
      break;
    }
  }

  return {
    address: addr,
    bytes,
    bytesHex,
    size: 4,
    mnemonic: '.word',
    operands: `0x${word.toString(16).padStart(8, '0')}`,
    isaExt: 'I',
  };
}

export function isInstructionAllowedBySubset(
  isaExt: string | undefined,
  allowed: RiscvIsaExtensions
): boolean {
  if (!isaExt) return true;
  const parts = isaExt.split('+');
  return parts.every((ext) => {
    if (ext in allowed) {
      return allowed[ext as keyof RiscvIsaExtensions];
    }
    return true;
  });
}

export function disassembleCodeSection(
  data: Uint8Array,
  baseAddr: number,
  architecture: CpuArchitecture,
  littleEndian: boolean,
  symbols: ElfSymbol[],
  maxInstructions = data.byteLength / 2,
  andes = false
): DisasmInstruction[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const symMap = new Map<number, string>();
  for (const sym of symbols) {
    if (architecture === 'RISCV_RV32' && /^\$(?:x(?:rv\d+.*)?|d)(?:\.|$)/.test(sym.name)) continue;
    if (sym.name && (sym.value > 0 || (sym.type === 'FUNC' && sym.sectionIndex > 0)) && (sym.type === 'FUNC' || sym.type === 'NOTYPE')) {
      // Mask LSB for ARM Thumb function symbols
      const cleanAddr = architecture === 'ARM_CORTEX_M' ? (sym.value & ~1) >>> 0 : sym.value >>> 0;
      if (!symMap.has(cleanAddr) || sym.type === 'FUNC') {
        symMap.set(cleanAddr, sym.name);
      }
    }
  }

  const instructions: DisasmInstruction[] = [];
  let offset = 0;

  while (offset + 2 <= data.byteLength && instructions.length < maxInstructions) {
    const addr = (baseAddr + offset) >>> 0;
    let inst: DisasmInstruction;

    if (architecture === 'ARM_CORTEX_M') {
      inst = decodeArmThumb(view, offset, addr, littleEndian, symMap);
    } else if (architecture === 'RISCV_RV32') {
      inst = decodeRiscv32(view, offset, addr, littleEndian, symMap, andes);
    } else {
      const size = offset + 4 <= data.byteLength ? 4 : 2;
      const slice = new Uint8Array(data.buffer, data.byteOffset + offset, size);
      const val = size === 4 ? view.getUint32(offset, littleEndian) : view.getUint16(offset, littleEndian);
      inst = {
        address: addr,
        bytes: slice,
        bytesHex: bytesToHex(slice),
        size: size as 2 | 4,
        mnemonic: size === 4 ? '.word' : '.hword',
        operands: `0x${val.toString(16).padStart(size * 2, '0')}`,
      };
    }

    const label = symMap.get(addr);
    if (label) {
      inst.symbolLabel = label;
    }

    instructions.push(inst);
    offset += inst.size;
  }

  return instructions;
}
