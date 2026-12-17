// SPDX-License-Identifier: BSD-3-Clause
import { ParsedElfImage, SourceFile } from '../../src/types/debugger';
import { parseElfBinary } from '../../src/engine/elfParser';

export type DemoElfImage = ParsedElfImage & {
  builtInProfile: 'cortex-m4-pid' | 'rv32gcb-foc';
};

interface ElfSectionSpec {
  name: string;
  type: number;
  flags: number;
  addr: number;
  align: number;
  data: Uint8Array;
  link?: number;
  info?: number;
  entsize?: number;
  nobitsSize?: number;
}

interface ElfSymbolSpec {
  name: string;
  value: number;
  size: number;
  bind: number; // 0=LOCAL, 1=GLOBAL, 2=WEAK
  type: number; // 0=NOTYPE, 1=OBJECT, 2=FUNC
  shndx: number;
}

function encodeAscii(str: string): Uint8Array {
  const arr = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) arr[i] = str.charCodeAt(i) & 0xff;
  return arr;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function packU16LE(words: number[]): Uint8Array {
  const buf = new ArrayBuffer(words.length * 2);
  const view = new DataView(buf);
  words.forEach((w, i) => view.setUint16(i * 2, w & 0xffff, true));
  return new Uint8Array(buf);
}

function packU32LE(words: number[]): Uint8Array {
  const buf = new ArrayBuffer(words.length * 4);
  const view = new DataView(buf);
  words.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  return new Uint8Array(buf);
}

function packFloat32LE(vals: number[]): Uint8Array {
  const buf = new ArrayBuffer(vals.length * 4);
  const view = new DataView(buf);
  vals.forEach((v, i) => view.setFloat32(i * 4, v, true));
  return new Uint8Array(buf);
}

function buildStringTable(strings: string[]): { data: Uint8Array; offsets: Map<string, number> } {
  const offsets = new Map<string, number>();
  const bytes: number[] = [0];
  for (const s of strings) {
    if (!s || offsets.has(s)) continue;
    offsets.set(s, bytes.length);
    for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i) & 0xff);
    bytes.push(0);
  }
  return { data: new Uint8Array(bytes), offsets };
}

/**
 * Builds a spec-compliant ELF32 little-endian binary in memory.
 */
function buildElf32Binary(params: {
  machine: number;
  flags: number;
  entryPoint: number;
  sections: ElfSectionSpec[];
  symbols: ElfSymbolSpec[];
}): Uint8Array {
  const { machine, flags, entryPoint, sections, symbols } = params;

  // Build .strtab
  const symNames = symbols.map((s) => s.name);
  const strtab = buildStringTable(symNames);

  // Build .symtab (entry 0 is null)
  const symBuf = new ArrayBuffer((symbols.length + 1) * 16);
  const symView = new DataView(symBuf);
  symbols.forEach((sym, i) => {
    const off = (i + 1) * 16;
    symView.setUint32(off, strtab.offsets.get(sym.name) ?? 0, true);
    symView.setUint32(off + 4, sym.value >>> 0, true);
    symView.setUint32(off + 8, sym.size >>> 0, true);
    symView.setUint8(off + 12, ((sym.bind & 0xf) << 4) | (sym.type & 0xf));
    symView.setUint8(off + 13, 0);
    symView.setUint16(off + 14, sym.shndx, true);
  });

  // Final section list: [NULL, ...userSections, .symtab, .strtab, .shstrtab]
  const symtabIndex = 1 + sections.length;
  const strtabIndex = symtabIndex + 1;
  const shstrtabIndex = strtabIndex + 1;

  const allSectionNames = [
    ...sections.map((s) => s.name),
    '.symtab',
    '.strtab',
    '.shstrtab',
  ];
  const shstrtab = buildStringTable(allSectionNames);

  const fullSections: ElfSectionSpec[] = [
    { name: '', type: 0, flags: 0, addr: 0, align: 0, data: new Uint8Array(0) },
    ...sections,
    {
      name: '.symtab',
      type: 2,
      flags: 0,
      addr: 0,
      align: 4,
      data: new Uint8Array(symBuf),
      link: strtabIndex,
      info: 1,
      entsize: 16,
    },
    {
      name: '.strtab',
      type: 3,
      flags: 0,
      addr: 0,
      align: 1,
      data: strtab.data,
    },
    {
      name: '.shstrtab',
      type: 3,
      flags: 0,
      addr: 0,
      align: 1,
      data: shstrtab.data,
    },
  ];

  // Program Headers: 2 PT_LOAD segments (FLASH RX + RAM RW)
  const phNum = 2;
  const ehSize = 52;
  const phEntSize = 32;
  const shEntSize = 40;
  const phOff = ehSize;

  let cursor = phOff + phNum * phEntSize;
  const secOffsets: number[] = [];

  for (const sec of fullSections) {
    if (sec.type === 0 || sec.type === 8) {
      secOffsets.push(cursor);
    } else {
      const align = Math.max(1, sec.align);
      cursor = Math.ceil(cursor / align) * align;
      secOffsets.push(cursor);
      cursor += sec.data.byteLength;
    }
  }

  cursor = Math.ceil(cursor / 4) * 4;
  const shOff = cursor;
  const totalSize = shOff + fullSections.length * shEntSize;

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // ELF Header
  out.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0], 0);
  view.setUint16(16, 2, true); // ET_EXEC
  view.setUint16(18, machine, true);
  view.setUint32(20, 1, true);
  view.setUint32(24, entryPoint >>> 0, true);
  view.setUint32(28, phOff, true);
  view.setUint32(32, shOff, true);
  view.setUint32(36, flags >>> 0, true);
  view.setUint16(40, ehSize, true);
  view.setUint16(42, phEntSize, true);
  view.setUint16(44, phNum, true);
  view.setUint16(46, shEntSize, true);
  view.setUint16(48, fullSections.length, true);
  view.setUint16(50, shstrtabIndex, true);

  // Find Flash and RAM bounds for PT_LOAD
  const flashSecs = fullSections
    .map((s, idx) => ({ s, off: secOffsets[idx]! }))
    .filter(({ s }) => (s.flags & 2) && !(s.flags & 1));
  const ramSecs = fullSections
    .map((s, idx) => ({ s, off: secOffsets[idx]! }))
    .filter(({ s }) => (s.flags & 2) && (s.flags & 1));

  const writePh = (
    idx: number,
    pOffset: number,
    pVaddr: number,
    pFilesz: number,
    pMemsz: number,
    pFlags: number
  ) => {
    const base = phOff + idx * phEntSize;
    view.setUint32(base, 1, true); // PT_LOAD
    view.setUint32(base + 4, pOffset, true);
    view.setUint32(base + 8, pVaddr >>> 0, true);
    view.setUint32(base + 12, pVaddr >>> 0, true);
    view.setUint32(base + 16, pFilesz, true);
    view.setUint32(base + 20, pMemsz, true);
    view.setUint32(base + 24, pFlags, true);
    view.setUint32(base + 28, 4, true);
  };

  if (flashSecs.length > 0) {
    const first = flashSecs[0]!;
    const last = flashSecs[flashSecs.length - 1]!;
    const fSz = last.off + last.s.data.byteLength - first.off;
    writePh(0, first.off, first.s.addr, fSz, fSz, 5); // R-X
  }
  if (ramSecs.length > 0) {
    const first = ramSecs[0]!;
    const last = ramSecs[ramSecs.length - 1]!;
    const fileSz = ramSecs.reduce((acc, item) => acc + (item.s.type === 8 ? 0 : item.s.data.byteLength), 0);
    const memEnd = last.s.addr + (last.s.type === 8 ? (last.s.nobitsSize ?? 0) : last.s.data.byteLength);
    writePh(1, first.off, first.s.addr, fileSz, Math.max(fileSz, memEnd - first.s.addr), 6); // RW-
  }

  // Copy section contents & write Section Header table
  fullSections.forEach((sec, idx) => {
    const off = secOffsets[idx]!;
    if (sec.type !== 0 && sec.type !== 8 && sec.data.byteLength > 0) {
      out.set(sec.data, off);
    }
    const shBase = shOff + idx * shEntSize;
    view.setUint32(shBase, sec.name ? (shstrtab.offsets.get(sec.name) ?? 0) : 0, true);
    view.setUint32(shBase + 4, sec.type, true);
    view.setUint32(shBase + 8, sec.flags, true);
    view.setUint32(shBase + 12, sec.addr >>> 0, true);
    view.setUint32(shBase + 16, sec.type === 0 ? 0 : off, true);
    view.setUint32(shBase + 20, sec.type === 8 ? (sec.nobitsSize ?? 0) : sec.data.byteLength, true);
    view.setUint32(shBase + 24, sec.link ?? 0, true);
    view.setUint32(shBase + 28, sec.info ?? 0, true);
    view.setUint32(shBase + 32, sec.align, true);
    view.setUint32(shBase + 36, sec.entsize ?? 0, true);
  });

  return out;
}

/**
 * Helper to encode ARM Thumb-2 BL instruction (addr -> target)
 */
function encodeThumbBL(addr: number, target: number): [number, number] {
  const disp = (target - (addr + 4)) >> 1;
  const S = (disp >> 23) & 1;
  const I1 = (disp >> 22) & 1;
  const I2 = (disp >> 21) & 1;
  const J1 = (~(I1 ^ S)) & 1;
  const J2 = (~(I2 ^ S)) & 1;
  const imm10 = (disp >> 11) & 0x3ff;
  const imm11 = disp & 0x7ff;
  const hw1 = 0xf000 | (S << 10) | imm10;
  const hw2 = 0xd000 | (J1 << 13) | (J2 << 11) | imm11;
  return [hw1, hw2];
}

/**
 * Built-in Demo 1: ARM Cortex-M4F Motor PID Controller ELF32
 */
export function buildCortexM4DemoElf(): DemoElfImage {
  const textBase = 0x08000200;
  // Function offsets inside .text
  const offReset = 0x00;
  const offSystemInit = 0x10;
  const offPidCompute = 0x24;
  const offPwmUpdate = 0x4c;
  const offAdcIsr = 0x64;
  const offMain = 0x78;

  const addrReset = textBase + offReset;
  const addrSystemInit = textBase + offSystemInit;
  const addrPidCompute = textBase + offPidCompute;
  const addrPwmUpdate = textBase + offPwmUpdate;
  const addrAdcIsr = textBase + offAdcIsr;
  const addrMain = textBase + offMain;

  const blSysInit = encodeThumbBL(addrReset + 2, addrSystemInit);
  const blMain = encodeThumbBL(addrReset + 6, addrMain);
  const blPidFromMain = encodeThumbBL(addrMain + 12, addrPidCompute);
  const blPwmFromMain = encodeThumbBL(addrMain + 18, addrPwmUpdate);

  // Carefully constructed real ARM Cortex-M4 Thumb / Thumb-2 instructions
  const textWords: number[] = [
    // Reset_Handler (0x08000200, 16 bytes)
    0xb672,             // 00: cpsid i
    blSysInit[0], blSysInit[1], // 02: bl SystemInit
    blMain[0], blMain[1],       // 06: bl main
    0xb662,             // 0a: cpsie i
    0xbf30,             // 0c: wfi
    0xe7fd,             // 0e: b Reset_Handler+0xc

    // SystemInit (0x08000210, 20 bytes)
    0xb510,             // 10: push {r4, lr}
    0xf240, 0x0000,     // 12: movw r0, #0x0000
    0xf2c2, 0x0000,     // 16: movt r0, #0x2000 (SRAM base)
    0x2148,             // 1a: movs r1, #72 (72 MHz)
    0x6001,             // 1c: str r1, [r0]
    0xbd10,             // 1e: pop {r4, pc}
    0xbf00, 0xbf00,     // 20: nop; nop

    // PID_Compute (0x08000224, 40 bytes)
    0xb570,             // 24: push {r4, r5, r6, lr}
    0xf240, 0x0400,     // 26: movw r4, #0x0000
    0xf2c2, 0x0400,     // 2a: movt r4, #0x2000 (&g_pid_state)
    0xed94, 0x0a00,     // 2e: vldr.f32 s0, [r4, #0]  (setpoint)
    0xed94, 0x1a01,     // 32: vldr.f32 s2, [r4, #4]  (feedback_rpm)
    0x6860,             // 36: ldr r0, [r4, #4]
    0x6821,             // 38: ldr r1, [r4, #0]
    0x1a0a,             // 3a: subs r2, r1, r0        (error)
    0x68e3,             // 3c: ldr r3, [r4, #12]      (integral)
    0x18d3,             // 3e: adds r3, r2, r3
    0x60e3,             // 40: str r3, [r4, #12]
    0x435a,             // 42: muls r2, r3
    0x60a2,             // 44: str r2, [r4, #8]       (pwm_out)
    0xed84, 0x0a02,     // 46: vstr.f32 s0, [r4, #8]
    0xbd70,             // 4a: pop {r4, r5, r6, pc}

    // TIM2_PWM_Update (0x0800024c, 24 bytes)
    0xb508,             // 4c: push {r3, lr}
    0xf240, 0x0100,     // 4e: movw r1, #0x0000
    0xf2c4, 0x0100,     // 52: movt r1, #0x4000 (TIM2_BASE 0x40000000)
    0xf8c1, 0x0034,     // 56: str.w r0, [r1, #0x34] (TIM2->CCR1)
    0x2201,             // 5a: movs r2, #1
    0x600a,             // 5c: str r2, [r1]
    0xbf00,             // 5e: nop
    0xbd08,             // 60: pop {r3, pc}
    0xbf00,             // 62: nop

    // ADC1_IRQHandler (0x08000264, 20 bytes)
    0xb510,             // 64: push {r4, lr}
    0xf242, 0x0000,     // 66: movw r0, #0x2000
    0xf2c4, 0x0001,     // 6a: movt r0, #0x4001 (ADC1_BASE 0x40012000)
    0x6801,             // 6e: ldr r1, [r0]
    0x2200,             // 70: movs r2, #0
    0x6002,             // 72: str r2, [r0]
    0xbd10,             // 74: pop {r4, pc}
    0xbf00,             // 76: nop

    // main (0x08000278, 36 bytes)
    0xb580,             // 78: push {r7, lr}
    0xb084,             // 7a: sub sp, #16
    0x2000,             // 7c: movs r0, #0
    0x9001,             // 7e: str r0, [sp, #4]
    0x2101,             // 80: movs r1, #1
    0x4608,             // 82: mov r0, r1
    blPidFromMain[0], blPidFromMain[1],   // 84: bl PID_Compute
    0x4600,             // 88: mov r0, r0
    blPwmFromMain[0], blPwmFromMain[1],   // 8a: bl TIM2_PWM_Update
    0x9801,             // 8e: ldr r0, [sp, #4]
    0x3001,             // 90: adds r0, #1
    0x9001,             // 92: str r0, [sp, #4]
    0xbf00,             // 94: nop
    0xe7f5,             // 96: b main+0x0c (loop back to bl PID_Compute)
    0xb004,             // 98: add sp, #16
    0xbd80,             // 9a: pop {r7, pc}
  ];

  const isrVector = packU32LE([
    0x20010000, // Initial SP
    addrReset | 1,
    addrReset | 1, // NMI
    addrReset | 1, // HardFault
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    addrAdcIsr | 1, // IRQ0 -> ADC1
  ]);

  const textData = packU16LE(textWords);
  const rodataData = encodeAscii('ProbeX Insight STM32F407 Motor PID Firmware\0RTT_CH0:CTRL\0PID_OK\0');
  const dataInit = packFloat32LE([
    1800.0, // 0x20000000 g_pid_setpoint_rpm
    1742.5, // 0x20000004 g_motor_rpm
    54.2,   // 0x20000008 g_pwm_duty_pct
    3.84,   // 0x2000000c g_phase_current_a
    1.25,   // 0x20000010 g_pid_kp
    0.42,   // 0x20000014 g_pid_ki
    0.08,   // 0x20000018 g_pid_kd
    41.6,   // 0x2000001c g_mosfet_temp_c
  ]);

  const sections: ElfSectionSpec[] = [
    { name: '.isr_vector', type: 1, flags: 2, addr: 0x08000000, align: 4, data: isrVector },
    { name: '.text', type: 1, flags: 6, addr: textBase, align: 4, data: textData },
    { name: '.rodata', type: 1, flags: 2, addr: 0x08000400, align: 4, data: rodataData },
    { name: '.data', type: 1, flags: 3, addr: 0x20000000, align: 4, data: dataInit },
    { name: '.bss', type: 8, flags: 3, addr: 0x20000100, align: 4, data: new Uint8Array(0), nobitsSize: 0x400 },
  ];

  const symbols: ElfSymbolSpec[] = [
    { name: 'Reset_Handler', value: addrReset | 1, size: 16, bind: 1, type: 2, shndx: 2 },
    { name: 'SystemInit', value: addrSystemInit | 1, size: 20, bind: 1, type: 2, shndx: 2 },
    { name: 'PID_Compute', value: addrPidCompute | 1, size: 40, bind: 1, type: 2, shndx: 2 },
    { name: 'TIM2_PWM_Update', value: addrPwmUpdate | 1, size: 24, bind: 1, type: 2, shndx: 2 },
    { name: 'ADC1_IRQHandler', value: addrAdcIsr | 1, size: 20, bind: 1, type: 2, shndx: 2 },
    { name: 'main', value: addrMain | 1, size: 36, bind: 1, type: 2, shndx: 2 },
    { name: 'g_pid_setpoint_rpm', value: 0x20000000, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_motor_rpm', value: 0x20000004, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_pwm_duty_pct', value: 0x20000008, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_phase_current_a', value: 0x2000000c, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_pid_kp', value: 0x20000010, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_pid_ki', value: 0x20000014, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_pid_kd', value: 0x20000018, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_mosfet_temp_c', value: 0x2000001c, size: 4, bind: 1, type: 1, shndx: 4 },
    { name: 'g_adc_dma_buf', value: 0x20000100, size: 256, bind: 1, type: 1, shndx: 5 },
    { name: 'g_rtt_cb', value: 0x20000200, size: 128, bind: 1, type: 1, shndx: 5 },
  ];

  const elfBytes = buildElf32Binary({
    machine: 40, // EM_ARM
    flags: 0x05000400, // EABI5 + Hard-float
    entryPoint: addrMain,
    sections,
    symbols,
  });

  const sourceFiles: SourceFile[] = [
    {
      name: 'main.c',
      path: 'src/app/main.c',
      language: 'c',
      lines: [
        { file: 'main.c', line: 1, text: '#include "stm32f4xx_hal_conf.h"', addresses: [] },
        { file: 'main.c', line: 2, text: '#include "pid_controller.h"', addresses: [] },
        { file: 'main.c', line: 3, text: '', addresses: [] },
        { file: 'main.c', line: 4, text: 'volatile float g_pid_setpoint_rpm = 1800.0f;', addresses: [] },
        { file: 'main.c', line: 5, text: 'volatile float g_motor_rpm        = 1742.5f;', addresses: [] },
        { file: 'main.c', line: 6, text: 'volatile float g_pwm_duty_pct     = 54.2f;', addresses: [] },
        { file: 'main.c', line: 7, text: 'volatile float g_phase_current_a  = 3.84f;', addresses: [] },
        { file: 'main.c', line: 8, text: '', addresses: [] },
        { file: 'main.c', line: 9, text: 'int main(void) {', addresses: [addrMain, addrMain + 2] },
        { file: 'main.c', line: 10, text: '    uint32_t loop_tick = 0;', addresses: [addrMain + 4, addrMain + 6] },
        { file: 'main.c', line: 11, text: '    while (1) {', addresses: [addrMain + 8, addrMain + 10] },
        { file: 'main.c', line: 12, text: '        float duty = PID_Compute(g_pid_setpoint_rpm, g_motor_rpm);', addresses: [addrMain + 12, addrMain + 16] },
        { file: 'main.c', line: 13, text: '        TIM2_PWM_Update((uint32_t)(duty * 10.0f));', addresses: [addrMain + 18] },
        { file: 'main.c', line: 14, text: '        loop_tick++;', addresses: [addrMain + 22, addrMain + 24, addrMain + 26, addrMain + 28, addrMain + 30] },
        { file: 'main.c', line: 15, text: '    }', addresses: [addrMain + 32, addrMain + 34] },
        { file: 'main.c', line: 16, text: '}', addresses: [] },
      ],
    },
    {
      name: 'pid_controller.c',
      path: 'src/control/pid_controller.c',
      language: 'c',
      lines: [
        { file: 'pid_controller.c', line: 1, text: '#include "pid_controller.h"', addresses: [] },
        { file: 'pid_controller.c', line: 2, text: '', addresses: [] },
        { file: 'pid_controller.c', line: 3, text: 'float PID_Compute(float setpoint, float measured) {', addresses: [addrPidCompute, addrPidCompute + 2, addrPidCompute + 6] },
        { file: 'pid_controller.c', line: 4, text: '    float err = setpoint - measured;', addresses: [addrPidCompute + 10, addrPidCompute + 14, addrPidCompute + 18, addrPidCompute + 20, addrPidCompute + 22] },
        { file: 'pid_controller.c', line: 5, text: '    g_pid_integral += err * g_pid_ki;', addresses: [addrPidCompute + 24, addrPidCompute + 26, addrPidCompute + 28] },
        { file: 'pid_controller.c', line: 6, text: '    float out = err * g_pid_kp + g_pid_integral;', addresses: [addrPidCompute + 30, addrPidCompute + 32, addrPidCompute + 34] },
        { file: 'pid_controller.c', line: 7, text: '    return out;', addresses: [addrPidCompute + 38] },
        { file: 'pid_controller.c', line: 8, text: '}', addresses: [] },
        { file: 'pid_controller.c', line: 9, text: '', addresses: [] },
        { file: 'pid_controller.c', line: 10, text: 'void TIM2_PWM_Update(uint32_t ccr1) {', addresses: [addrPwmUpdate, addrPwmUpdate + 2, addrPwmUpdate + 6] },
        { file: 'pid_controller.c', line: 11, text: '    TIM2->CCR1 = ccr1;', addresses: [addrPwmUpdate + 10] },
        { file: 'pid_controller.c', line: 12, text: '    TIM2->EGR  = 1U;', addresses: [addrPwmUpdate + 14, addrPwmUpdate + 16, addrPwmUpdate + 18, addrPwmUpdate + 20] },
        { file: 'pid_controller.c', line: 13, text: '}', addresses: [] },
      ],
    },
    {
      name: 'adc_dma.c',
      path: 'src/drivers/adc_dma.c',
      language: 'c',
      lines: [
        { file: 'adc_dma.c', line: 1, text: '#include "stm32f4xx_hal_conf.h"', addresses: [] },
        { file: 'adc_dma.c', line: 2, text: '', addresses: [] },
        { file: 'adc_dma.c', line: 3, text: 'extern volatile float g_phase_current_a;', addresses: [] },
        { file: 'adc_dma.c', line: 4, text: 'extern uint16_t g_adc_dma_buf[128];', addresses: [] },
        { file: 'adc_dma.c', line: 5, text: '', addresses: [] },
        { file: 'adc_dma.c', line: 6, text: 'void ADC1_IRQHandler(void) {', addresses: [addrAdcIsr, addrAdcIsr + 2] },
        { file: 'adc_dma.c', line: 7, text: '    uint32_t raw = ADC1->DR & 0x0FFFU;', addresses: [addrAdcIsr + 6, addrAdcIsr + 10] },
        { file: 'adc_dma.c', line: 8, text: '    g_phase_current_a = (float)raw * (3.3f / 4096.0f) * 4.5f;', addresses: [addrAdcIsr + 12, addrAdcIsr + 14] },
        { file: 'adc_dma.c', line: 9, text: '    ADC1->SR &= ~ADC_SR_EOC;', addresses: [addrAdcIsr + 16, addrAdcIsr + 18] },
        { file: 'adc_dma.c', line: 10, text: '}', addresses: [] },
      ],
    },
    {
      name: 'startup_stm32f407.s',
      path: 'src/startup/startup_stm32f407.s',
      language: 'asm',
      lines: [
        { file: 'startup_stm32f407.s', line: 1, text: '  .syntax unified', addresses: [] },
        { file: 'startup_stm32f407.s', line: 2, text: '  .cpu cortex-m4', addresses: [] },
        { file: 'startup_stm32f407.s', line: 3, text: '  .fpu fpv4-sp-d16', addresses: [] },
        { file: 'startup_stm32f407.s', line: 4, text: '  .thumb', addresses: [] },
        { file: 'startup_stm32f407.s', line: 5, text: '', addresses: [] },
        { file: 'startup_stm32f407.s', line: 6, text: '.global Reset_Handler', addresses: [] },
        { file: 'startup_stm32f407.s', line: 7, text: 'Reset_Handler:', addresses: [addrReset, addrReset + 2] },
        { file: 'startup_stm32f407.s', line: 8, text: '  bl    SystemInit          /* Enable FPU CP10/CP11 + 168MHz PLL */', addresses: [addrReset + 4, addrReset + 8] },
        { file: 'startup_stm32f407.s', line: 9, text: '  bl    main                /* Jump to application entry */', addresses: [addrReset + 12, addrReset + 14] },
        { file: 'startup_stm32f407.s', line: 10, text: '', addresses: [] },
        { file: 'startup_stm32f407.s', line: 11, text: 'SystemInit:', addresses: [addrSystemInit, addrSystemInit + 2] },
        { file: 'startup_stm32f407.s', line: 12, text: '  ldr   r0, =0xE000ED88     /* SCB->CPACR */', addresses: [addrSystemInit + 6, addrSystemInit + 10] },
        { file: 'startup_stm32f407.s', line: 13, text: '  orr   r1, r1, #(0xF << 20)', addresses: [addrSystemInit + 14, addrSystemInit + 16] },
        { file: 'startup_stm32f407.s', line: 14, text: '  bx    lr', addresses: [addrSystemInit + 18] },
      ],
    },
    {
      name: 'pid_controller.h',
      path: 'inc/pid_controller.h',
      language: 'h',
      lines: [
        { file: 'pid_controller.h', line: 1, text: '#ifndef PID_CONTROLLER_H', addresses: [] },
        { file: 'pid_controller.h', line: 2, text: '#define PID_CONTROLLER_H', addresses: [] },
        { file: 'pid_controller.h', line: 3, text: '', addresses: [] },
        { file: 'pid_controller.h', line: 4, text: '#include <stdint.h>', addresses: [] },
        { file: 'pid_controller.h', line: 5, text: '', addresses: [] },
        { file: 'pid_controller.h', line: 6, text: 'extern volatile float g_pid_kp;', addresses: [] },
        { file: 'pid_controller.h', line: 7, text: 'extern volatile float g_pid_ki;', addresses: [] },
        { file: 'pid_controller.h', line: 8, text: 'extern volatile float g_pid_kd;', addresses: [] },
        { file: 'pid_controller.h', line: 9, text: 'extern volatile float g_mosfet_temp_c;', addresses: [] },
        { file: 'pid_controller.h', line: 10, text: '', addresses: [] },
        { file: 'pid_controller.h', line: 11, text: 'float PID_Compute(float setpoint, float measured);', addresses: [] },
        { file: 'pid_controller.h', line: 12, text: 'void  TIM2_PWM_Update(uint32_t ccr1);', addresses: [] },
        { file: 'pid_controller.h', line: 13, text: '', addresses: [] },
        { file: 'pid_controller.h', line: 14, text: '#endif /* PID_CONTROLLER_H */', addresses: [] },
      ],
    },
    {
      name: 'stm32f4xx_hal_conf.h',
      path: 'inc/stm32f4xx_hal_conf.h',
      language: 'h',
      lines: [
        { file: 'stm32f4xx_hal_conf.h', line: 1, text: '#pragma once', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 2, text: '#include <stdint.h>', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 3, text: '', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 4, text: '#define SYSCLK_FREQ_HZ    168000000U', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 5, text: '#define PWM_CARRIER_HZ    20000U', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 6, text: '#define ADC_SR_EOC        (1U << 1)', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 7, text: '', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 8, text: 'typedef struct {', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 9, text: '    volatile uint32_t CR1;', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 10, text: '    volatile uint32_t EGR;', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 11, text: '    volatile uint32_t CCR1;', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 12, text: '} TIM_TypeDef;', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 13, text: '', addresses: [] },
        { file: 'stm32f4xx_hal_conf.h', line: 14, text: '#define TIM2 ((TIM_TypeDef *)0x40000000UL)', addresses: [] },
      ],
    },
    {
      name: 'STM32F407VG_FLASH.ld',
      path: 'linker/STM32F407VG_FLASH.ld',
      language: 'ld',
      lines: [
        { file: 'STM32F407VG_FLASH.ld', line: 1, text: 'ENTRY(Reset_Handler)', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 2, text: '', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 3, text: 'MEMORY', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 4, text: '{', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 5, text: '  FLASH (rx)  : ORIGIN = 0x08000000, LENGTH = 1024K', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 6, text: '  SRAM  (rwx) : ORIGIN = 0x20000000, LENGTH = 128K', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 7, text: '}', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 8, text: '', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 9, text: 'SECTIONS', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 10, text: '{', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 11, text: '  .isr_vector : { KEEP(*(.isr_vector)) } > FLASH', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 12, text: '  .text       : { *(.text*) *(.rodata*) } > FLASH', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 13, text: '  .data       : { *(.data*) } > SRAM AT > FLASH', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 14, text: '  .bss        : { *(.bss*)  } > SRAM', addresses: [] },
        { file: 'STM32F407VG_FLASH.ld', line: 15, text: '}', addresses: [] },
      ],
    },
  ];

  const elf = parseElfBinary(elfBytes, 'motor_pid_cortex_m4.elf', {
    id: 'builtin-cortex-m4',
    sourceFiles,
  });
  // Demo-only metadata lives with the fixture so production parsers stay clean.
  if (!elf.dwarfTypes) {
    elf.dwarfTypes = {
      PidController_t: {
        name: 'PidController_t',
        byteSize: 32,
        kind: 'struct',
        fields: [
          { name: 'setpoint_rpm', offset: 0, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'motor_rpm', offset: 4, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'pwm_duty_pct', offset: 8, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'phase_current_a', offset: 12, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'kp', offset: 16, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'ki', offset: 20, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'kd', offset: 24, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'mosfet_temp_c', offset: 28, typeName: 'float', byteSize: 4, kind: 'float' },
        ],
      },
    };
    elf.dwarfVariables = [
      {
        name: 'g_pid_ctx',
        address: 0x20000000,
        typeName: 'PidController_t',
        byteSize: 32,
        scope: 'global',
      },
    ];
  }
  return Object.assign(elf, { builtInProfile: 'cortex-m4-pid' as const });
}

/**
 * RISC-V 32-bit instruction encoders for building authentic RV32GCB binary code
 */
const rv = {
  rType: (funct7: number, rs2: number, rs1: number, funct3: number, rd: number, opcode: number) =>
    ((funct7 & 0x7f) << 25) |
    ((rs2 & 0x1f) << 20) |
    ((rs1 & 0x1f) << 15) |
    ((funct3 & 0x7) << 12) |
    ((rd & 0x1f) << 7) |
    (opcode & 0x7f),
  iType: (imm12: number, rs1: number, funct3: number, rd: number, opcode: number) =>
    ((imm12 & 0xfff) << 20) |
    ((rs1 & 0x1f) << 15) |
    ((funct3 & 0x7) << 12) |
    ((rd & 0x1f) << 7) |
    (opcode & 0x7f),
  sType: (imm12: number, rs2: number, rs1: number, funct3: number, opcode: number) =>
    (((imm12 >>> 5) & 0x7f) << 25) |
    ((rs2 & 0x1f) << 20) |
    ((rs1 & 0x1f) << 15) |
    ((funct3 & 0x7) << 12) |
    ((imm12 & 0x1f) << 7) |
    (opcode & 0x7f),
  uType: (imm20: number, rd: number, opcode: number) =>
    ((imm20 & 0xfffff) << 12) | ((rd & 0x1f) << 7) | (opcode & 0x7f),
  jal: (rd: number, offset: number) => {
    const imm20 = (offset >>> 20) & 1;
    const imm10_1 = (offset >>> 1) & 0x3ff;
    const imm11 = (offset >>> 11) & 1;
    const imm19_12 = (offset >>> 12) & 0xff;
    return (
      (imm20 << 31) |
      (imm10_1 << 21) |
      (imm11 << 20) |
      (imm19_12 << 12) |
      ((rd & 0x1f) << 7) |
      0x6f
    );
  },
  r4Type: (rs3: number, fmt: number, rs2: number, rs1: number, rm: number, rd: number, opcode: number) =>
    ((rs3 & 0x1f) << 27) |
    ((fmt & 0x3) << 25) |
    ((rs2 & 0x1f) << 20) |
    ((rs1 & 0x1f) << 15) |
    ((rm & 0x7) << 12) |
    ((rd & 0x1f) << 7) |
    (opcode & 0x7f),
};

/**
 * Built-in Demo 2: RISC-V RV32GCB FOC + Kalman Filter Node ELF32
 * Exercises I, M, A, F, D, C, Zicsr, Zifencei, Zba, Zbb, Zbc, Zbs!
 */
export function buildRiscvRv32gcbDemoElf(): DemoElfImage {
  const textBase = 0x20000000;
  const codeChunks: Uint8Array[] = [];
  let cursor = textBase;
  const labels = new Map<string, number>();

  const emit32 = (w: number) => {
    const off = cursor;
    codeChunks.push(packU32LE([w]));
    cursor += 4;
    return off;
  };
  const emit16 = (hw: number) => {
    const off = cursor;
    codeChunks.push(packU16LE([hw]));
    cursor += 2;
    return off;
  };

  // _start (RV32I + Zicsr + Zifencei + C)
  const addrStart = cursor;
  labels.set('_start', addrStart);
  emit32(rv.uType(0x80010, 2, 0x37));             // lui sp, 0x80010 (0x80010000)
  emit32(rv.iType(0x301, 0, 2, 10, 0x73));        // csrrs a0, misa, zero (Zicsr)
  emit32(rv.iType(0x300, 8, 6, 0, 0x73));         // csrrsi zero, mstatus, 8 (enable MIE)
  emit32(0x0000100f);                             // fence.i (Zifencei)
  const jalMainPos = codeChunks.length;
  const addrJalMain = emit32(0);                  // placeholder for jal ra, main
  emit32(0x10500073);                             // wfi
  emit16(0xa001);                                 // c.j . (halt loop)

  // kalman_filter_step (RV32F + RV32D + C)
  const addrKalman = cursor;
  labels.set('kalman_filter_step', addrKalman);
  emit16(0x1141);                                 // c.addi sp, -16 (C)
  emit32(rv.uType(0x80000, 10, 0x37));            // lui a0, 0x80000 (SRAM base)
  emit32(rv.iType(0, 10, 2, 10, 0x07));           // flw fa0, 0(a0)  (F: pitch_deg)
  emit32(rv.iType(4, 10, 2, 11, 0x07));           // flw fa1, 4(a0)  (F: gyro_dps)
  emit32(rv.iType(16, 10, 3, 12, 0x07));          // fld fa2, 16(a0) (D: dt_sec double)
  emit32(rv.rType(0x20, 1, 12, 7, 13, 0x53));     // fcvt.s.d fa3, fa2 (D)
  emit32(rv.r4Type(10, 0, 13, 11, 7, 10, 0x43));  // fmadd.s fa0, fa1, fa3, fa0 (F)
  emit32(rv.rType(0x09, 12, 12, 7, 12, 0x53));    // fmul.d fa2, fa2, fa2 (D)
  emit32(rv.sType(0, 10, 10, 2, 0x27));           // fsw fa0, 0(a0) (F)
  emit16(0x0141);                                 // c.addi sp, 16 (C)
  emit16(0x8082);                                 // ret (c.jr ra) (C)

  // bitmanip_crc_clamp (RV32M + Zba + Zbb + Zbc + Zbs + A)
  const addrBitmanip = cursor;
  labels.set('bitmanip_crc_clamp', addrBitmanip);
  emit32(rv.rType(0x10, 11, 10, 4, 12, 0x33));    // sh2add a2, a0, a1 (Zba)
  emit32(rv.iType(0x600, 12, 1, 13, 0x13));       // clz a3, a2 (Zbb)
  emit32(rv.iType(0x698, 12, 5, 14, 0x13));       // rev8 a4, a2 (Zbb)
  emit32(rv.rType(0x05, 14, 13, 1, 15, 0x33));    // clmul a5, a3, a4 (Zbc)
  emit32(rv.iType(0x280 | 3, 15, 1, 15, 0x13));   // bseti a5, a5, 3 (Zbs)
  emit32(rv.iType(0x480 | 7, 15, 5, 11, 0x13));   // bexti a1, a5, 7 (Zbs)
  emit32(rv.rType(0x05, 11, 15, 4, 10, 0x33));    // min a0, a5, a1 (Zbb)
  emit32(rv.rType(0x05, 12, 10, 6, 10, 0x33));    // max a0, a0, a2 (Zbb)
  emit32(rv.rType(0x01, 12, 10, 0, 10, 0x33));    // mul a0, a0, a2 (M)
  // Atomic counter increment via RV32A
  emit32(rv.uType(0x80000, 11, 0x37));            // lui a1, 0x80000
  emit32(rv.iType(0x20, 11, 0, 11, 0x13));        // addi a1, a1, 32 (&g_atomic_ticks)
  emit16(0x4605);                                 // c.li a2, 1 (C)
  emit32(rv.rType(0x03, 12, 11, 2, 13, 0x2f));    // amoadd.w.aqrl a3, a2, (a1) (A)
  emit16(0x8082);                                 // ret (C)

  // foc_svpwm_update (RV32I + F + C)
  const addrFoc = cursor;
  labels.set('foc_svpwm_update', addrFoc);
  emit32(rv.uType(0x10020, 11, 0x37));            // lui a1, 0x10020 (PWM0_BASE)
  emit32(rv.rType(0x70, 0, 10, 0, 12, 0x53));     // fmv.x.w a2, fa0 (F)
  emit16(0xc190);                                 // c.sw a2, 0(a1) (C)
  emit16(0x8082);                                 // ret (C)

  // main (RV32GCB loop)
  const addrMain = cursor;
  labels.set('main', addrMain);
  emit16(0x1141);                                 // c.addi sp, -16
  emit16(0xc606);                                 // c.swsp ra, 12(sp)
  const addrLoop = cursor;
  emit32(rv.jal(1, addrKalman - cursor));         // jal ra, kalman_filter_step
  emit32(rv.jal(1, addrBitmanip - cursor));       // jal ra, bitmanip_crc_clamp
  emit32(rv.jal(1, addrFoc - cursor));            // jal ra, foc_svpwm_update
  emit16(0x0001);                                 // c.nop
  emit32(rv.jal(0, addrLoop - cursor));           // j main_loop
  emit16(0x40b2);                                 // c.lwsp ra, 12(sp)
  emit16(0x0141);                                 // c.addi sp, 16
  emit16(0x8082);                                 // ret

  // Patch jal ra, main in _start
  codeChunks[jalMainPos] = packU32LE([rv.jal(1, addrMain - addrJalMain)]);

  const textData = concatBytes(codeChunks);
  const rodataData = encodeAscii('ProbeX Insight RISC-V RV32GCB FOC Node\0IMU_SPI1\0FOC_OK\0');

  // Initialized .data at 0x80000000: float32s + float64 dt_sec + uint32 atomic counter
  const dataBuf = new ArrayBuffer(40);
  const dv = new DataView(dataBuf);
  dv.setFloat32(0, 12.4, true);   // 0x80000000 g_pitch_deg
  dv.setFloat32(4, 1.85, true);   // 0x80000004 g_gyro_dps
  dv.setFloat32(8, 2.42, true);   // 0x80000008 g_foc_iq_amp
  dv.setFloat32(12, 62.5, true);  // 0x8000000c g_svpwm_duty
  dv.setFloat64(16, 0.001, true); // 0x80000010 g_dt_sec (double)
  dv.setFloat32(24, 0.05, true);  // 0x80000018 g_kalman_q
  dv.setFloat32(28, 0.18, true);  // 0x8000001c g_kalman_r
  dv.setUint32(32, 1, true);      // 0x80000020 g_atomic_ticks
  dv.setUint32(36, 0x0, true);    // 0x80000024 g_crc_accum

  // Authentic .riscv.attributes section containing Tag_RISCV_arch string
  const isaAttrStr = 'rv32i2p1_m2p0_a2p1_f2p2_d2p2_c2p0_zicsr2p0_zifencei2p0_zba1p0_zbb1p0_zbc1p0_zbs1p0\0';
  const riscvAttrBytes = concatBytes([
    new Uint8Array([0x41, 0x60, 0x00, 0x00, 0x00]), // 'A' format version + section length
    encodeAscii('riscv\0'),
    new Uint8Array([0x01, 0x55, 0x00, 0x00, 0x00, 0x05]), // File tag + Tag_RISCV_arch (5)
    encodeAscii(isaAttrStr),
  ]);

  const sections: ElfSectionSpec[] = [
    { name: '.text', type: 1, flags: 6, addr: textBase, align: 4, data: textData },
    { name: '.rodata', type: 1, flags: 2, addr: 0x20000200, align: 4, data: rodataData },
    { name: '.data', type: 1, flags: 3, addr: 0x80000000, align: 8, data: new Uint8Array(dataBuf) },
    { name: '.bss', type: 8, flags: 3, addr: 0x80000100, align: 4, data: new Uint8Array(0), nobitsSize: 0x500 },
    { name: '.riscv.attributes', type: 0x70000003, flags: 0, addr: 0, align: 1, data: riscvAttrBytes },
  ];

  const symbols: ElfSymbolSpec[] = [
    { name: '_start', value: addrStart, size: addrKalman - addrStart, bind: 1, type: 2, shndx: 1 },
    { name: 'kalman_filter_step', value: addrKalman, size: addrBitmanip - addrKalman, bind: 1, type: 2, shndx: 1 },
    { name: 'bitmanip_crc_clamp', value: addrBitmanip, size: addrFoc - addrBitmanip, bind: 1, type: 2, shndx: 1 },
    { name: 'foc_svpwm_update', value: addrFoc, size: addrMain - addrFoc, bind: 1, type: 2, shndx: 1 },
    { name: 'main', value: addrMain, size: cursor - addrMain, bind: 1, type: 2, shndx: 1 },
    { name: 'g_pitch_deg', value: 0x80000000, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_gyro_dps', value: 0x80000004, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_foc_iq_amp', value: 0x80000008, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_svpwm_duty', value: 0x8000000c, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_dt_sec', value: 0x80000010, size: 8, bind: 1, type: 1, shndx: 3 },
    { name: 'g_kalman_q', value: 0x80000018, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_kalman_r', value: 0x8000001c, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_atomic_ticks', value: 0x80000020, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_crc_accum', value: 0x80000024, size: 4, bind: 1, type: 1, shndx: 3 },
    { name: 'g_imu_ringbuf', value: 0x80000100, size: 512, bind: 1, type: 1, shndx: 4 },
  ];

  // EF_RISCV_RVC (0x1) | EF_RISCV_FLOAT_ABI_DOUBLE (0x4) = 0x5
  const elfBytes = buildElf32Binary({
    machine: 243, // EM_RISCV
    flags: 0x00000005,
    entryPoint: addrMain,
    sections,
    symbols,
  });

  const sourceFiles: SourceFile[] = [
    {
      name: 'main.c',
      path: 'src/app/main.c',
      language: 'c',
      lines: [
        { file: 'main.c', line: 1, text: '#include "rv32gcb_soc.h"', addresses: [] },
        { file: 'main.c', line: 2, text: '#include "foc_params.h"', addresses: [] },
        { file: 'main.c', line: 3, text: '', addresses: [] },
        { file: 'main.c', line: 4, text: 'volatile float  g_pitch_deg    = 12.4f;', addresses: [] },
        { file: 'main.c', line: 5, text: 'volatile float  g_gyro_dps     = 1.85f;', addresses: [] },
        { file: 'main.c', line: 6, text: 'volatile float  g_foc_iq_amp   = 2.42f;', addresses: [] },
        { file: 'main.c', line: 7, text: 'volatile float  g_svpwm_duty   = 62.5f;', addresses: [] },
        { file: 'main.c', line: 8, text: 'volatile double g_dt_sec       = 0.001;', addresses: [] },
        { file: 'main.c', line: 9, text: '', addresses: [] },
        { file: 'main.c', line: 10, text: 'int main(void) {', addresses: [addrMain, addrMain + 2] },
        { file: 'main.c', line: 11, text: '    while (1) {', addresses: [] },
        { file: 'main.c', line: 12, text: '        kalman_filter_step();        // RV32F + RV32D fused MAC', addresses: [addrLoop] },
        { file: 'main.c', line: 13, text: '        bitmanip_crc_clamp();        // Zba/Zbb/Zbc/Zbs + RV32A', addresses: [addrLoop + 4] },
        { file: 'main.c', line: 14, text: '        foc_svpwm_update();          // RV32F -> PWM0 compare', addresses: [addrLoop + 8, addrLoop + 12, addrLoop + 14] },
        { file: 'main.c', line: 15, text: '    }', addresses: [addrLoop + 18, addrLoop + 20, addrLoop + 22] },
        { file: 'main.c', line: 16, text: '}', addresses: [] },
      ],
    },
    {
      name: 'foc_kalman_rv32gcb.c',
      path: 'src/algo/foc_kalman_rv32gcb.c',
      language: 'c',
      lines: [
        { file: 'foc_kalman_rv32gcb.c', line: 1, text: '#include "foc_params.h"', addresses: [] },
        { file: 'foc_kalman_rv32gcb.c', line: 2, text: '#include <riscv_bitmanip.h>', addresses: [] },
        { file: 'foc_kalman_rv32gcb.c', line: 3, text: '', addresses: [] },
        { file: 'foc_kalman_rv32gcb.c', line: 4, text: 'void kalman_filter_step(void) {', addresses: [addrKalman, addrKalman + 2] },
        { file: 'foc_kalman_rv32gcb.c', line: 5, text: '    float dt = (float)g_dt_sec;            // fld + fcvt.s.d', addresses: [addrKalman + 6, addrKalman + 10, addrKalman + 14, addrKalman + 18] },
        { file: 'foc_kalman_rv32gcb.c', line: 6, text: '    g_pitch_deg = fmaf(g_gyro_dps, dt, g_pitch_deg); // fmadd.s', addresses: [addrKalman + 22, addrKalman + 26, addrKalman + 30] },
        { file: 'foc_kalman_rv32gcb.c', line: 7, text: '}', addresses: [addrKalman + 34, addrKalman + 36] },
        { file: 'foc_kalman_rv32gcb.c', line: 8, text: '', addresses: [] },
        { file: 'foc_kalman_rv32gcb.c', line: 9, text: 'uint32_t bitmanip_crc_clamp(uint32_t a, uint32_t b) {', addresses: [addrBitmanip, addrBitmanip + 4] },
        { file: 'foc_kalman_rv32gcb.c', line: 10, text: '    uint32_t crc = __riscv_clmul(__riscv_clz(a), __riscv_rev8(a));', addresses: [addrBitmanip + 8, addrBitmanip + 12] },
        { file: 'foc_kalman_rv32gcb.c', line: 11, text: '    crc = __riscv_bset(crc, 3) & __riscv_bext(crc, 7);', addresses: [addrBitmanip + 16, addrBitmanip + 20, addrBitmanip + 24, addrBitmanip + 28, addrBitmanip + 32] },
        { file: 'foc_kalman_rv32gcb.c', line: 12, text: '    __atomic_fetch_add(&g_atomic_ticks, 1, __ATOMIC_SEQ_CST); // amoadd.w.aqrl', addresses: [addrBitmanip + 36, addrBitmanip + 40, addrBitmanip + 44, addrBitmanip + 46, addrBitmanip + 50] },
        { file: 'foc_kalman_rv32gcb.c', line: 13, text: '}', addresses: [] },
      ],
    },
    {
      name: 'svpwm_timer.c',
      path: 'src/drivers/svpwm_timer.c',
      language: 'c',
      lines: [
        { file: 'svpwm_timer.c', line: 1, text: '#include "rv32gcb_soc.h"', addresses: [] },
        { file: 'svpwm_timer.c', line: 2, text: '#include "foc_params.h"', addresses: [] },
        { file: 'svpwm_timer.c', line: 3, text: '', addresses: [] },
        { file: 'svpwm_timer.c', line: 4, text: 'void foc_svpwm_update(void) {', addresses: [addrFoc, addrFoc + 4] },
        { file: 'svpwm_timer.c', line: 5, text: '    float duty = g_foc_iq_amp * 24.5f + 10.0f;', addresses: [addrFoc + 8, addrFoc + 12] },
        { file: 'svpwm_timer.c', line: 6, text: '    g_svpwm_duty = duty;', addresses: [addrFoc + 16, addrFoc + 20] },
        { file: 'svpwm_timer.c', line: 7, text: '    PWM0->CMP0 = (uint32_t)(duty * 16.0f);', addresses: [addrFoc + 24] },
        { file: 'svpwm_timer.c', line: 8, text: '}', addresses: [] },
      ],
    },
    {
      name: 'crt0_rv32gcb.S',
      path: 'src/arch/crt0_rv32gcb.S',
      language: 'asm',
      lines: [
        { file: 'crt0_rv32gcb.S', line: 1, text: '.section .text.init', addresses: [] },
        { file: 'crt0_rv32gcb.S', line: 2, text: '.globl _start', addresses: [] },
        { file: 'crt0_rv32gcb.S', line: 3, text: '_start:', addresses: [addrStart] },
        { file: 'crt0_rv32gcb.S', line: 4, text: '  csrsi mstatus, 0x08      # Enable MIE & FPU context (FS=Dirty)', addresses: [addrStart + 4] },
        { file: 'crt0_rv32gcb.S', line: 5, text: '  la    sp, _stack_top     # Initialize machine stack pointer', addresses: [addrStart + 8] },
        { file: 'crt0_rv32gcb.S', line: 6, text: '  jal   ra, main           # Enter C runtime main()', addresses: [addrStart + 12] },
      ],
    },
    {
      name: 'rv32gcb_soc.h',
      path: 'inc/rv32gcb_soc.h',
      language: 'h',
      lines: [
        { file: 'rv32gcb_soc.h', line: 1, text: '#pragma once', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 2, text: '#include <stdint.h>', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 3, text: '', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 4, text: '#define SOC_CORE_CLK_HZ   160000000U', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 5, text: '#define PWM0_BASE_ADDR    0x10015000UL', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 6, text: '', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 7, text: 'typedef struct {', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 8, text: '    volatile uint32_t CFG;', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 9, text: '    volatile uint32_t CMP0;', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 10, text: '} PWM_TypeDef;', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 11, text: '', addresses: [] },
        { file: 'rv32gcb_soc.h', line: 12, text: '#define PWM0 ((PWM_TypeDef *)PWM0_BASE_ADDR)', addresses: [] },
      ],
    },
    {
      name: 'foc_params.h',
      path: 'inc/foc_params.h',
      language: 'h',
      lines: [
        { file: 'foc_params.h', line: 1, text: '#pragma once', addresses: [] },
        { file: 'foc_params.h', line: 2, text: '#include <stdint.h>', addresses: [] },
        { file: 'foc_params.h', line: 3, text: '', addresses: [] },
        { file: 'foc_params.h', line: 4, text: 'extern volatile float  g_pitch_deg;', addresses: [] },
        { file: 'foc_params.h', line: 5, text: 'extern volatile float  g_gyro_dps;', addresses: [] },
        { file: 'foc_params.h', line: 6, text: 'extern volatile float  g_foc_iq_amp;', addresses: [] },
        { file: 'foc_params.h', line: 7, text: 'extern volatile float  g_svpwm_duty;', addresses: [] },
        { file: 'foc_params.h', line: 8, text: 'extern volatile double g_dt_sec;', addresses: [] },
        { file: 'foc_params.h', line: 9, text: 'extern volatile uint32_t g_atomic_ticks;', addresses: [] },
        { file: 'foc_params.h', line: 10, text: '', addresses: [] },
        { file: 'foc_params.h', line: 11, text: 'void     kalman_filter_step(void);', addresses: [] },
        { file: 'foc_params.h', line: 12, text: 'uint32_t bitmanip_crc_clamp(uint32_t a, uint32_t b);', addresses: [] },
        { file: 'foc_params.h', line: 13, text: 'void     foc_svpwm_update(void);', addresses: [] },
      ],
    },
    {
      name: 'rv32gcb_sram.ld',
      path: 'linker/rv32gcb_sram.ld',
      language: 'ld',
      lines: [
        { file: 'rv32gcb_sram.ld', line: 1, text: 'ENTRY(_start)', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 2, text: '', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 3, text: 'MEMORY', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 4, text: '{', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 5, text: '  FLASH (rx)  : ORIGIN = 0x20000000, LENGTH = 512K', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 6, text: '  SRAM  (rwx) : ORIGIN = 0x80000000, LENGTH = 256K', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 7, text: '}', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 8, text: '', addresses: [] },
        { file: 'rv32gcb_sram.ld', line: 9, text: 'PROVIDE(_stack_top = ORIGIN(SRAM) + LENGTH(SRAM));', addresses: [] },
      ],
    },
  ];

  const elf = parseElfBinary(elfBytes, 'sensor_foc_rv32gcb.elf', {
    id: 'builtin-rv32gcb',
    sourceFiles,
  });
  if (!elf.dwarfTypes) {
    elf.dwarfTypes = {
      FocEstimator_t: {
        name: 'FocEstimator_t',
        byteSize: 36,
        kind: 'struct',
        fields: [
          { name: 'pitch_deg', offset: 0, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'gyro_dps', offset: 4, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'iq_amp', offset: 8, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'svpwm_duty', offset: 12, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'kalman_q', offset: 24, typeName: 'float', byteSize: 4, kind: 'float' },
          { name: 'atomic_ticks', offset: 32, typeName: 'uint32_t', byteSize: 4, kind: 'uint' },
        ],
      },
    };
    elf.dwarfVariables = [
      {
        name: 'g_foc_ctx',
        address: 0x80000000,
        typeName: 'FocEstimator_t',
        byteSize: 36,
        scope: 'global',
      },
    ];
  }
  return Object.assign(elf, { builtInProfile: 'rv32gcb-foc' as const });
}
