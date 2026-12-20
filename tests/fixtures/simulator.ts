// SPDX-License-Identifier: BSD-3-Clause
import {readScalar, encodeScalar, widthOf} from '../../src/engine/watchTypes';
import { decodeMisa, decodeMstatus } from '../../src/engine/registers';
import {
  Breakpoint,
  CpuArchitecture,
  FaultDiagnosticReport,
  MemoryRegionSlice,
  ParsedElfImage,
  PeripheralDef,
  RegisterBitField,
  RegisterInfo,
  RtosKernelType,
  RtosSnapshot,
  RttLogEntry,
  StackFrame,
  SystemViewEvent,
  SystemViewSegment,
  WatchVariable,
  WaveformSample,
} from '../../src/types/debugger';
import { RtosTraceEngine } from './rtosEngine';

type SimElf = ParsedElfImage & { builtInProfile?: 'cortex-m4-pid' | 'rv32gcb-foc' };
import {
  buildNominalFaultReport,
  decodeArmFault,
  decodeRiscvFault,
} from '../../src/engine/faultEngine';
import { materializeStructFields } from '../../src/engine/dwarfInfoParser';

export interface SimulationSnapshot {
  pc: number;
  cycle: number;
  elapsedMs: number;
  clockMHz: number;
  registers: RegisterInfo[];
  stackFrames: StackFrame[];
  peripherals: PeripheralDef[];
  watchVariables: WatchVariable[];
  memoryRegions: MemoryRegionSlice[];
  rtos: RtosSnapshot;
  fault: FaultDiagnosticReport;
  hitBreakpointId?: string;
  newLogs: RttLogEntry[];
  newSample?: WaveformSample;
  newTraceSegments: SystemViewSegment[];
  newTraceEvents: SystemViewEvent[];
}

const WATCH_COLORS = ['#06B6D4', '#F59E0B', '#10B981', '#EC4899', '#A78BFA', '#38BDF8'] as const;

function decodeXpsr(val: number): RegisterBitField[] {
  return [
    { name: 'N', bitRange: '31', value: (val >>> 31) & 1, description: 'Negative condition flag' },
    { name: 'Z', bitRange: '30', value: (val >>> 30) & 1, description: 'Zero condition flag' },
    { name: 'C', bitRange: '29', value: (val >>> 29) & 1, description: 'Carry condition flag' },
    { name: 'V', bitRange: '28', value: (val >>> 28) & 1, description: 'Overflow condition flag' },
    { name: 'Q', bitRange: '27', value: (val >>> 27) & 1, description: 'DSP saturation flag' },
    { name: 'T', bitRange: '24', value: (val >>> 24) & 1, description: 'Thumb execution state' },
    { name: 'IPSR', bitRange: '8:0', value: val & 0x1ff, description: 'Active exception number' },
  ];
}

export class McuSimulator {
  private elf: SimElf;
  private memoryRegions: MemoryRegionSlice[] = [];
  private registers: RegisterInfo[] = [];
  private peripherals: PeripheralDef[] = [];
  private watchVariables: WatchVariable[] = [];
  private pc = 0;
  private instIndex = 0;
  private cycle = 0;
  private elapsedMs = 0;
  private logCounter = 1;
  private stepPhase = 0;

  // Dynamic plant model states for realistic waveform & RTT interaction
  private armSetpoint = 1800.0;
  private armRpm = 1742.5;
  private armIntegral = 0.0;
  private armKp = 1.25;
  private armKi = 0.42;
  private armKd = 0.08;
  private armPrevErr = 0.0;

  private rvPitch = 12.4;
  private rvGyro = 1.85;
  private rvIq = 2.42;
  private rvTargetAngle = 15.0;
  private rvKalmanQ = 0.05;
  private rvAtomicTicks = 1;
  private rtosEngine: RtosTraceEngine;
  private faultReport!: FaultDiagnosticReport;

  constructor(elf: SimElf) {
    this.elf = elf;
    this.rtosEngine = new RtosTraceEngine(elf, 'freertos');
    this.reset();
  }

  public getElf(): ParsedElfImage {
    return this.elf;
  }

  public setRtosKernel(kernel: RtosKernelType): SimulationSnapshot {
    this.rtosEngine.setKernel(kernel);
    return this.captureSnapshot([], undefined, undefined);
  }

  public reset(): SimulationSnapshot {
    this.cycle = 0;
    this.elapsedMs = 0;
    this.stepPhase = 0;
    this.armSetpoint = 1800.0;
    this.armRpm = 1742.5;
    this.armIntegral = 0.0;
    this.armPrevErr = 0.0;
    this.rvPitch = 12.4;
    this.rvGyro = 1.85;
    this.rvIq = 2.42;
    this.rvTargetAngle = 15.0;
    this.rvAtomicTicks = 1;

    this.initMemory();
    this.initEntryPc();
    this.initRegisters();
    this.initPeripherals();
    this.initWatchVariables();
    this.syncModelToRam();
    this.rtosEngine.reset();
    this.resetFaultReport();

    const archLabel =
      this.elf.header.architecture === 'ARM_CORTEX_M'
        ? 'ARM Cortex-M4F @ 72 MHz'
        : this.elf.header.architecture === 'RISCV_RV32'
        ? `RISC-V ${this.elf.header.isaString ?? 'RV32GCB'} @ 160 MHz`
        : this.elf.header.machineName;

    const bootLogs: RttLogEntry[] = [
      {
        id: this.logCounter++,
        timestampMs: 0,
        channel: 'RTT0',
        level: 'INFO',
        message: `Target reset complete · ${this.elf.fileName} (${archLabel})`,
      },
      {
        id: this.logCounter++,
        timestampMs: 1,
        channel: 'RTT0',
        level: 'INFO',
        message: `Entry PC = 0x${(this.pc >>> 0).toString(16).padStart(8, '0')} · Symbols: ${this.elf.symbols.length} · Sections: ${this.elf.sections.length}`,
      },
    ];

    return this.captureSnapshot(bootLogs, undefined, this.createSample(undefined));
  }

  private initMemory(): void {
    this.memoryRegions = [];
    const flashSections = this.elf.sections.filter((s) => s.region === 'FLASH' && s.size > 0);
    const ramSections = this.elf.sections.filter((s) => s.region === 'RAM' && s.size > 0);

    if (flashSections.length > 0) {
      const minAddr = Math.min(...flashSections.map((s) => s.addr));
      const maxEnd = Math.max(...flashSections.map((s) => s.addr + s.size));
      const size = Math.min(65536, Math.max(4096, Math.ceil((maxEnd - minAddr) / 256) * 256));
      const flashBuf = new Uint8Array(size);
      flashBuf.fill(0xff);
      for (const s of flashSections) {
        const off = s.addr - minAddr;
        if (off >= 0 && off < flashBuf.length) {
          flashBuf.set(s.data.subarray(0, Math.min(s.data.length, flashBuf.length - off)), off);
        }
      }
      this.memoryRegions.push({ name: 'FLASH', baseAddr: minAddr, data: flashBuf, writable: false });
    }

    const defaultRamBase =
      ramSections.length > 0
        ? Math.min(...ramSections.map((s) => s.addr))
        : this.elf.header.architecture === 'RISCV_RV32'
        ? 0x80000000
        : 0x20000000;
    const ramBuf = new Uint8Array(16384);
    for (const s of ramSections) {
      const off = s.addr - defaultRamBase;
      if (off >= 0 && off < ramBuf.length && s.data.length > 0) {
        ramBuf.set(s.data.subarray(0, Math.min(s.data.length, ramBuf.length - off)), off);
      }
    }
    this.memoryRegions.push({ name: 'SRAM', baseAddr: defaultRamBase, data: ramBuf, writable: true });
  }

  private initEntryPc(): void {
    const mainSym = this.elf.symbols.find((s) => s.name === 'main');
    const rawEntry = mainSym?.value || this.elf.header.entryPoint;
    const cleanEntry =
      this.elf.header.architecture === 'ARM_CORTEX_M' ? (rawEntry & ~1) >>> 0 : rawEntry >>> 0;

    const idx = this.elf.instructions.findIndex((ins) => ins.address === cleanEntry);
    if (idx >= 0) {
      this.instIndex = idx;
      this.pc = this.elf.instructions[idx]!.address;
    } else if (this.elf.instructions.length > 0) {
      this.instIndex = 0;
      this.pc = this.elf.instructions[0]!.address;
    } else {
      this.instIndex = 0;
      this.pc = cleanEntry;
    }
  }

  private initRegisters(): void {
    const arch: CpuArchitecture = this.elf.header.architecture;
    const ramBase = this.memoryRegions.find((r) => r.name === 'SRAM')?.baseAddr ?? 0x20000000;
    const initialSp = (ramBase + 0x10000) >>> 0;

    if (arch === 'RISCV_RV32') {
      const abi = [
        'zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2',
        's0', 's1', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5',
        'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7',
        's8', 's9', 's10', 's11', 't3', 't4', 't5', 't6',
      ];
      const fAbi = [
        'ft0', 'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7',
        'fs0', 'fs1', 'fa0', 'fa1', 'fa2', 'fa3', 'fa4', 'fa5',
      ];
      const ext = this.elf.header.riscvExtensions;
      let misaVal = 0x40000100; // RV32 + I
      if (ext?.M) misaVal |= 1 << 12;
      if (ext?.A) misaVal |= 1 << 0;
      if (ext?.F) misaVal |= 1 << 5;
      if (ext?.D) misaVal |= 1 << 3;
      if (ext?.C) misaVal |= 1 << 2;
      if (ext?.Zba && ext?.Zbb && ext?.Zbs) misaVal |= 1 << 1;

      const coreRegs: RegisterInfo[] = abi.map((alias, i) => {
        let val = 0;
        if (i === 1) val = this.elf.header.entryPoint;
        else if (i === 2) val = initialSp;
        else if (i === 3) val = (ramBase + 0x800) >>> 0;
        else if (i === 10) val = ramBase;
        return {
          name: `x${i}`,
          alias,
          value: val >>> 0,
          prevValue: val >>> 0,
          changed: false,
          group: 'core',
        };
      });

      const fpRegs: RegisterInfo[] = fAbi.map((alias, i) => {
        const fVal = i === 10 ? this.rvPitch : i === 11 ? this.rvGyro : i === 12 ? 0.001 : 0;
        const bits = this.floatToU32(fVal);
        return {
          name: `f${i}`,
          alias,
          value: bits,
          floatValue: fVal,
          prevValue: bits,
          changed: false,
          group: 'fp',
        };
      });

      const mstatusVal = 0x80007888;
      const specialRegs: RegisterInfo[] = [
        { name: 'pc', value: this.pc >>> 0, prevValue: this.pc >>> 0, changed: false, group: 'special' },
        {
          name: 'mstatus',
          value: mstatusVal,
          prevValue: mstatusVal,
          changed: false,
          group: 'special',
          bitFields: decodeMstatus(mstatusVal),
        },
        {
          name: 'misa',
          value: misaVal >>> 0,
          prevValue: misaVal >>> 0,
          changed: false,
          group: 'special',
          bitFields: decodeMisa(misaVal >>> 0),
        },
        { name: 'mtvec', value: 0x20000000, prevValue: 0x20000000, changed: false, group: 'special' },
        { name: 'mepc', value: this.pc >>> 0, prevValue: this.pc >>> 0, changed: false, group: 'special' },
        { name: 'mcause', value: 0, prevValue: 0, changed: false, group: 'special' },
        { name: 'mtval', value: 0, prevValue: 0, changed: false, group: 'special' },
        { name: 'fcsr', value: 0x00000000, prevValue: 0x00000000, changed: false, group: 'special' },
      ];
      this.registers = [...specialRegs, ...coreRegs, ...fpRegs];
    } else {
      const coreNames = [
        'R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7',
        'R8', 'R9', 'R10', 'R11', 'R12', 'SP', 'LR', 'PC',
      ];
      const coreRegs: RegisterInfo[] = coreNames.map((name) => {
        let val = 0;
        if (name === 'SP') val = initialSp;
        else if (name === 'LR') val = (this.elf.header.entryPoint | 1) >>> 0;
        else if (name === 'PC') val = this.pc >>> 0;
        else if (name === 'R4') val = ramBase;
        return { name, value: val >>> 0, prevValue: val >>> 0, changed: false, group: 'core' };
      });
      const xpsrVal = 0x21000000;
      const specialRegs: RegisterInfo[] = [
        {
          name: 'xPSR',
          value: xpsrVal,
          prevValue: xpsrVal,
          changed: false,
          group: 'special',
          bitFields: decodeXpsr(xpsrVal),
        },
        { name: 'MSP', value: initialSp, prevValue: initialSp, changed: false, group: 'special' },
        { name: 'PRIMASK', value: 0, prevValue: 0, changed: false, group: 'special' },
        { name: 'CONTROL', value: 0x00000004, prevValue: 0x00000004, changed: false, group: 'special' },
      ];
      const fpRegs: RegisterInfo[] = Array.from({ length: 8 }, (_, i) => {
        const fVal = i === 0 ? this.armSetpoint : i === 2 ? this.armRpm : 0;
        const bits = this.floatToU32(fVal);
        return {
          name: `S${i}`,
          value: bits,
          floatValue: fVal,
          prevValue: bits,
          changed: false,
          group: 'fp',
        };
      });
      this.registers = [...coreRegs, ...specialRegs, ...fpRegs];
    }
  }

  private initPeripherals(): void {
    if (this.elf.header.architecture === 'RISCV_RV32') {
      this.peripherals = [
        {
          name: 'PWM0',
          baseAddress: 0x10020000,
          description: '3-Phase SVPWM Timer Controller',
          registers: [
            { name: 'PWMCFG', offset: 0x00, address: 0x10020000, value: 0x00001201, prevValue: 0x00001201, access: 'RW', description: 'PWM enable, center-aligned mode' },
            { name: 'PWMCOUNT', offset: 0x08, address: 0x10020008, value: 0x00000410, prevValue: 0x00000410, access: 'RO', description: 'Live carrier counter' },
            { name: 'PWMCMP0', offset: 0x20, address: 0x10020020, value: 0x00000271, prevValue: 0x00000271, access: 'RW', description: 'Phase U duty compare' },
            { name: 'PWMCMP1', offset: 0x24, address: 0x10020024, value: 0x000001f4, prevValue: 0x000001f4, access: 'RW', description: 'Phase V duty compare' },
          ],
        },
        {
          name: 'SPI1_IMU',
          baseAddress: 0x10024000,
          description: '6-Axis IMU High-Speed SPI Master',
          registers: [
            { name: 'SCKDIV', offset: 0x00, address: 0x10024000, value: 0x00000007, prevValue: 0x00000007, access: 'RW', description: 'SPI clock prescaler (10 MHz)' },
            { name: 'TXDATA', offset: 0x48, address: 0x10024048, value: 0x0000003b, prevValue: 0x0000003b, access: 'RW', description: 'IMU register read command' },
            { name: 'RXDATA', offset: 0x4c, address: 0x1002404c, value: 0x000007a2, prevValue: 0x000007a2, access: 'RO', description: 'Latest gyro raw sample' },
          ],
        },
        {
          name: 'PLIC / CLINT',
          baseAddress: 0x0c000000,
          description: 'Platform-Level Interrupt & Core Timer',
          registers: [
            { name: 'MTIME_LO', offset: 0xbff8, address: 0x0200bff8, value: 0x00000000, prevValue: 0x00000000, access: 'RO', description: 'Machine timer low 32-bit' },
            { name: 'MTIMECMP', offset: 0x4000, address: 0x02004000, value: 0x00027100, prevValue: 0x00027100, access: 'RW', description: '1 kHz tick compare threshold' },
            { name: 'PLIC_CLAIM', offset: 0x200004, address: 0x0c200004, value: 0x00000000, prevValue: 0x00000000, access: 'RW', description: 'Active IRQ claim ID' },
          ],
        },
      ];
    } else {
      this.peripherals = [
        {
          name: 'TIM2',
          baseAddress: 0x40000000,
          description: 'General-Purpose 32-bit PWM Timer',
          registers: [
            { name: 'CR1', offset: 0x00, address: 0x40000000, value: 0x00000081, prevValue: 0x00000081, access: 'RW', description: 'CEN=1, ARPE=1' },
            { name: 'CNT', offset: 0x24, address: 0x40000024, value: 0x00000180, prevValue: 0x00000180, access: 'RW', description: 'Current timer counter' },
            { name: 'ARR', offset: 0x2c, address: 0x4000002c, value: 0x000003e8, prevValue: 0x000003e8, access: 'RW', description: 'Auto-reload period (1000)' },
            { name: 'CCR1', offset: 0x34, address: 0x40000034, value: 0x0000021e, prevValue: 0x0000021e, access: 'RW', description: 'Channel 1 PWM capture/compare' },
          ],
        },
        {
          name: 'ADC1',
          baseAddress: 0x40012000,
          description: '12-bit Phase Current & Temp ADC',
          registers: [
            { name: 'SR', offset: 0x00, address: 0x40012000, value: 0x00000012, prevValue: 0x00000012, access: 'RW', description: 'EOC=1, STRT=1' },
            { name: 'CR2', offset: 0x08, address: 0x40012008, value: 0x00000003, prevValue: 0x00000003, access: 'RW', description: 'ADON=1, CONT=1' },
            { name: 'DR', offset: 0x4c, address: 0x4001204c, value: 0x00000628, prevValue: 0x00000628, access: 'RO', description: '12-bit conversion result' },
          ],
        },
        {
          name: 'GPIOA',
          baseAddress: 0x40020000,
          description: 'Motor Gate Driver & Status I/O',
          registers: [
            { name: 'MODER', offset: 0x00, address: 0x40020000, value: 0x0000a805, prevValue: 0x0000a805, access: 'RW', description: 'Pin mode config (AF/Out)' },
            { name: 'ODR', offset: 0x14, address: 0x40020014, value: 0x00000021, prevValue: 0x00000021, access: 'RW', description: 'Output data register (LED+EN)' },
          ],
        },
        {
          name: 'SCB_FAULT',
          baseAddress: 0xe000ed24,
          description: 'System Control Block Fault Status Registers',
          registers: [
            { name: 'SHCSR', offset: 0x00, address: 0xe000ed24, value: 0x00070000, prevValue: 0x00070000, access: 'RW', description: 'System Handler Control & State' },
            { name: 'CFSR', offset: 0x04, address: 0xe000ed28, value: 0x00000000, prevValue: 0x00000000, access: 'RW', description: 'Configurable Fault Status (UFSR|BFSR|MMFSR)' },
            { name: 'HFSR', offset: 0x08, address: 0xe000ed2c, value: 0x00000000, prevValue: 0x00000000, access: 'RW', description: 'HardFault Status Register' },
            { name: 'MMFAR', offset: 0x10, address: 0xe000ed34, value: 0x00000000, prevValue: 0x00000000, access: 'RW', description: 'MemManage Fault Address' },
            { name: 'BFAR', offset: 0x14, address: 0xe000ed38, value: 0x00000000, prevValue: 0x00000000, access: 'RW', description: 'BusFault Address Register' },
          ],
        },
      ];
    }
  }

  private initWatchVariables(): void {
    if (this.elf.builtInProfile === 'cortex-m4-pid') {
      this.watchVariables = [
        { id: 'w-pid-struct', name: 'g_pid_ctx', address: 0x20000000, type: 'hex32', typeName: 'PidController_t', value: 0x20000000, prevValue: 0x20000000, plotEnabled: false, color: WATCH_COLORS[5] },
        { id: 'w-sp', name: 'g_pid_setpoint_rpm', address: 0x20000000, type: 'f32', unit: 'RPM', value: 1800, prevValue: 1800, plotEnabled: true, color: WATCH_COLORS[0] },
        { id: 'w-rpm', name: 'g_motor_rpm', address: 0x20000004, type: 'f32', unit: 'RPM', value: 1742.5, prevValue: 1742.5, plotEnabled: true, color: WATCH_COLORS[1] },
        { id: 'w-pwm', name: 'g_pwm_duty_pct', address: 0x20000008, type: 'f32', unit: '%', value: 54.2, prevValue: 54.2, plotEnabled: true, color: WATCH_COLORS[2] },
        { id: 'w-cur', name: 'g_phase_current_a', address: 0x2000000c, type: 'f32', unit: 'A', value: 3.84, prevValue: 3.84, plotEnabled: false, color: WATCH_COLORS[3] },
        { id: 'w-kp', name: 'g_pid_kp', address: 0x20000010, type: 'f32', value: 1.25, prevValue: 1.25, plotEnabled: false, color: WATCH_COLORS[4] },
      ];
    } else if (this.elf.builtInProfile === 'rv32gcb-foc') {
      this.watchVariables = [
        { id: 'w-foc-struct', name: 'g_foc_ctx', address: 0x80000000, type: 'hex32', typeName: 'FocEstimator_t', value: 0x80000000, prevValue: 0x80000000, plotEnabled: false, color: WATCH_COLORS[5] },
        { id: 'w-pitch', name: 'g_pitch_deg', address: 0x80000000, type: 'f32', unit: 'deg', value: 12.4, prevValue: 12.4, plotEnabled: true, color: WATCH_COLORS[0] },
        { id: 'w-gyro', name: 'g_gyro_dps', address: 0x80000004, type: 'f32', unit: 'dps', value: 1.85, prevValue: 1.85, plotEnabled: true, color: WATCH_COLORS[1] },
        { id: 'w-iq', name: 'g_foc_iq_amp', address: 0x80000008, type: 'f32', unit: 'A', value: 2.42, prevValue: 2.42, plotEnabled: true, color: WATCH_COLORS[2] },
        { id: 'w-pwm', name: 'g_svpwm_duty', address: 0x8000000c, type: 'f32', unit: '%', value: 62.5, prevValue: 62.5, plotEnabled: false, color: WATCH_COLORS[3] },
        { id: 'w-at', name: 'g_atomic_ticks', address: 0x80000020, type: 'u32', value: 1, prevValue: 1, plotEnabled: false, color: WATCH_COLORS[4] },
      ];
    } else {
      // Custom uploaded ELF: auto-populate up to 6 global OBJECT symbols from .symtab / DWARF
      const objSyms = this.elf.symbols
        .filter((s) => s.type === 'OBJECT' && s.value > 0)
        .slice(0, 6);
      this.watchVariables = objSyms.map((s, idx) => {
        const dwarfVar = this.elf.dwarfVariables?.find(
          (v) => v.name === s.name || (v.address !== undefined && (v.address >>> 0) === (s.value >>> 0))
        );
        return {
          id: `w-sym-${s.index}`,
          name: s.name,
          address: s.value,
          type: 'hex32',
          typeName: dwarfVar?.typeName,
          value: this.readU32(s.value),
          prevValue: this.readU32(s.value),
          plotEnabled: idx < 2,
          color: WATCH_COLORS[idx % WATCH_COLORS.length]!,
        };
      });
    }
  }

  private floatToU32(val: number): number {
    const buf = new ArrayBuffer(4);
    const dv = new DataView(buf);
    dv.setFloat32(0, val, true);
    return dv.getUint32(0, true);
  }

  private u32ToFloat(val: number): number {
    const buf = new ArrayBuffer(4);
    const dv = new DataView(buf);
    dv.setUint32(0, val >>> 0, true);
    return dv.getFloat32(0, true);
  }

  public readByte(addr: number): number {
    for (const reg of this.memoryRegions) {
      const off = addr - reg.baseAddr;
      if (off >= 0 && off < reg.data.length) {
        return reg.data[off]!;
      }
    }
    return 0;
  }

  public readU32(addr: number): number {
    const b0 = this.readByte(addr);
    const b1 = this.readByte(addr + 1);
    const b2 = this.readByte(addr + 2);
    const b3 = this.readByte(addr + 3);
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  public writeByte(addr: number, byteVal: number): boolean {
    for (const reg of this.memoryRegions) {
      const off = addr - reg.baseAddr;
      if (off >= 0 && off < reg.data.length && reg.writable) {
        reg.data[off] = byteVal & 0xff;
        this.syncRamToModel();
        return true;
      }
    }
    return false;
  }

  public writeU32(addr: number, val: number): boolean {
    for (const reg of this.memoryRegions) {
      const off = addr - reg.baseAddr;
      if (off >= 0 && off + 4 <= reg.data.length && reg.writable) {
        const dv = new DataView(reg.data.buffer, reg.data.byteOffset, reg.data.byteLength);
        dv.setUint32(off, val >>> 0, true);
        return true;
      }
    }
    return false;
  }

  public writeFloat32(addr: number, val: number): boolean {
    return this.writeU32(addr, this.floatToU32(val));
  }

  private syncModelToRam(): void {
    if (this.elf.builtInProfile === 'cortex-m4-pid') {
      const err = this.armSetpoint - this.armRpm;
      const duty = Math.max(5, Math.min(98, 52 + err * 0.085 * this.armKp + this.armIntegral * 0.015));
      const currentA = Math.max(0.4, 1.8 + (duty / 100) * 4.2 + Math.sin(this.stepPhase * 0.7) * 0.18);
      const tempC = 39.5 + currentA * 1.15;
      this.writeFloat32(0x20000000, this.armSetpoint);
      this.writeFloat32(0x20000004, this.armRpm);
      this.writeFloat32(0x20000008, duty);
      this.writeFloat32(0x2000000c, currentA);
      this.writeFloat32(0x20000010, this.armKp);
      this.writeFloat32(0x20000014, this.armKi);
      this.writeFloat32(0x20000018, this.armKd);
      this.writeFloat32(0x2000001c, tempC);
    } else if (this.elf.builtInProfile === 'rv32gcb-foc') {
      const duty = Math.max(10, Math.min(95, 50 + this.rvIq * 7.2 + Math.sin(this.stepPhase * 0.45) * 3.0));
      this.writeFloat32(0x80000000, this.rvPitch);
      this.writeFloat32(0x80000004, this.rvGyro);
      this.writeFloat32(0x80000008, this.rvIq);
      this.writeFloat32(0x8000000c, duty);
      this.writeFloat32(0x80000018, this.rvKalmanQ);
      this.writeU32(0x80000020, this.rvAtomicTicks);
    }
    this.refreshWatchValues();
  }

  private syncRamToModel(): void {
    if (this.elf.builtInProfile === 'cortex-m4-pid') {
      const sp = this.u32ToFloat(this.readU32(0x20000000));
      const kp = this.u32ToFloat(this.readU32(0x20000010));
      if (Number.isFinite(sp) && sp >= 0 && sp <= 6000) this.armSetpoint = sp;
      if (Number.isFinite(kp) && kp >= 0 && kp <= 20) this.armKp = kp;
    } else if (this.elf.builtInProfile === 'rv32gcb-foc') {
      const pitch = this.u32ToFloat(this.readU32(0x80000000));
      if (Number.isFinite(pitch) && Math.abs(pitch) <= 180) this.rvPitch = pitch;
    }
    this.refreshWatchValues();
  }

  private readSlice(addr: number, len: number): Uint8Array {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = this.readByte((addr + i) >>> 0);
    }
    return out;
  }

  private refreshWatchValues(): void {
    const dwarfTypes = this.elf.dwarfTypes;
    this.watchVariables = this.watchVariables.map((w) => {
      const nextVal = readScalar(new DataView(this.readSlice(w.address,widthOf(w.type)).buffer),0,w.type);
      const typeDef = w.typeName && dwarfTypes ? dwarfTypes[w.typeName] : undefined;
      const children = typeDef?.fields
        ? materializeStructFields(typeDef, w.address, (a, l) => this.readSlice(a, l), this.elf.dwarfTypes)
        : w.children;
      return { ...w, prevValue: w.value, value: nextVal, children };
    });
  }

  public updateWatchVariableValue(id: string, numValue: number): SimulationSnapshot {
    const target = this.watchVariables.find((w) => w.id === id);
    if (target) {
      encodeScalar(target.type,numValue).forEach((byte,i) => this.writeByte(target.address+i,byte));
      this.syncRamToModel();
    }
    return this.captureSnapshot([], undefined, undefined);
  }

  public addWatchVariable(name: string, address: number, type: WatchVariable['type'] = 'hex32'): SimulationSnapshot {
    if (!this.watchVariables.some((w) => w.name === name && w.address === address)) {
      const val = readScalar(new DataView(this.readSlice(address,widthOf(type)).buffer),0,type);
      const dwarfVar = this.elf.dwarfVariables?.find(
        (v) => v.name === name && (v.address === undefined || (v.address >>> 0) === (address >>> 0))
      );
      const typeDef =
        dwarfVar?.typeName && this.elf.dwarfTypes
          ? this.elf.dwarfTypes[dwarfVar.typeName]
          : undefined;
      const children = typeDef?.fields
        ? materializeStructFields(typeDef, address, (a, l) => this.readSlice(a, l), this.elf.dwarfTypes)
        : undefined;
      this.watchVariables.push({
        id: `w-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        address,
        type,
        typeName: dwarfVar?.typeName,
        children,
        value: Number.isFinite(val) ? val : 0,
        prevValue: Number.isFinite(val) ? val : 0,
        plotEnabled: false,
        color: WATCH_COLORS[this.watchVariables.length % WATCH_COLORS.length]!,
      });
    }
    return this.captureSnapshot([], undefined, undefined);
  }

  public removeWatchVariable(id: string): SimulationSnapshot {
    this.watchVariables = this.watchVariables.filter((w) => w.id !== id);
    return this.captureSnapshot([], undefined, undefined);
  }

  public toggleWatchPlot(id: string): SimulationSnapshot {
    this.watchVariables = this.watchVariables.map((w) =>
      w.id === id ? { ...w, plotEnabled: !w.plotEnabled } : w
    );
    return this.captureSnapshot([], undefined, undefined);
  }

  public changeWatchType(id: string, type: WatchVariable['type']): SimulationSnapshot {
    this.watchVariables = this.watchVariables.map((w) => (w.id === id ? { ...w, type } : w));
    this.refreshWatchValues();
    return this.captureSnapshot([], undefined, undefined);
  }

  public editRegister(regName: string, newVal: number): SimulationSnapshot {
    this.registers = this.registers.map((r) => {
      if (r.name !== regName) return r;
      const u = newVal >>> 0;
      const updated: RegisterInfo = {
        ...r,
        prevValue: r.value,
        value: u,
        changed: u !== r.value,
      };
      if (r.group === 'fp') updated.floatValue = this.u32ToFloat(u);
      if (r.name === 'xPSR') updated.bitFields = decodeXpsr(u);
      if (r.name === 'mstatus') updated.bitFields = decodeMstatus(u);
      if (r.name === 'misa') updated.bitFields = decodeMisa(u);
      if (r.name === 'PC' || r.name === 'pc') {
        this.pc = u;
        const idx = this.elf.instructions.findIndex((i) => i.address === u);
        if (idx >= 0) this.instIndex = idx;
      }
      return updated;
    });
    return this.captureSnapshot([], undefined, undefined);
  }

  public editPeripheralRegister(periphName: string, regName: string, newVal: number): SimulationSnapshot {
    this.peripherals = this.peripherals.map((p) => {
      if (p.name !== periphName) return p;
      return {
        ...p,
        registers: p.registers.map((r) =>
          r.name === regName ? { ...r, prevValue: r.value, value: newVal >>> 0 } : r
        ),
      };
    });
    return this.captureSnapshot([], undefined, undefined);
  }

  /**
   * Advances simulation by N instructions (or 1 control-loop tick in continuous run)
   */
  public step(
    mode: 'inst' | 'into' | 'over' | 'out' | 'run-tick',
    breakpoints: Breakpoint[]
  ): SimulationSnapshot {
    const newLogs: RttLogEntry[] = [];
    let hitBreakpointId: string | undefined;
    const enabledBps = new Map<number, Breakpoint>();
    for (const bp of breakpoints) {
      if (bp.enabled) enabledBps.set(bp.address >>> 0, bp);
    }

    const stepsToAdvance =
      mode === 'run-tick' ? 4 : mode === 'over' ? 2 : mode === 'out' ? 5 : 1;

    // Clear previous changed flags
    this.registers = this.registers.map((r) => ({ ...r, prevValue: r.value, changed: false }));

    const instructions = this.elf.instructions;
    for (let s = 0; s < stepsToAdvance; s++) {
      if (instructions.length > 0) {
        const curInst = instructions[this.instIndex];
        let nextIdx = (this.instIndex + 1) % instructions.length;

        // Follow unconditional branches & function calls on step-into / run-tick
        if (curInst?.branchTarget !== undefined) {
          const isCall =
            curInst.mnemonic === 'bl' ||
            curInst.mnemonic === 'jal' ||
            curInst.mnemonic === 'c.jal';
          const isUncondJump =
            curInst.mnemonic === 'b' ||
            curInst.mnemonic === 'b.w' ||
            curInst.mnemonic === 'j' ||
            curInst.mnemonic === 'c.j';

          if (isUncondJump || (isCall && (mode === 'into' || mode === 'run-tick' || mode === 'inst'))) {
            const targetIdx = instructions.findIndex((i) => i.address === curInst.branchTarget);
            if (targetIdx >= 0) nextIdx = targetIdx;
          }
        } else if (
          curInst &&
          (curInst.mnemonic === 'ret' ||
            (curInst.mnemonic === 'pop' && curInst.operands.includes('pc')) ||
            curInst.mnemonic === 'bx')
        ) {
          // Return back into main loop cleanly
          const mainSym = this.elf.symbols.find((sym) => sym.name === 'main');
          if (mainSym) {
            const mainAddr =
              this.elf.header.architecture === 'ARM_CORTEX_M'
                ? (mainSym.value & ~1) >>> 0
                : mainSym.value >>> 0;
            const mainIdx = instructions.findIndex((i) => i.address === mainAddr);
            if (mainIdx >= 0) {
              const loopOffset = (Math.floor(this.stepPhase) % 3) + 2;
              nextIdx = Math.min(instructions.length - 1, mainIdx + loopOffset);
            }
          }
        }

        this.instIndex = Math.min(
          instructions.length - 1,
          Math.max(0, Math.floor(nextIdx))
        );
        this.pc = instructions[this.instIndex]!.address;
      }

      this.cycle += mode === 'run-tick' ? 185 : 6;
      this.elapsedMs += mode === 'run-tick' ? 16 : 1;
      this.stepPhase += mode === 'run-tick' ? 0.35 : 0.12;

      // Check breakpoint hit (skip exact same address on initial step)
      const hit = enabledBps.get(this.pc >>> 0);
      if (hit) {
        hitBreakpointId = hit.id;
        newLogs.push({
          id: this.logCounter++,
          timestampMs: this.elapsedMs,
          channel: 'RTT0',
          level: 'WARN',
          message: `Breakpoint hit at 0x${(this.pc >>> 0).toString(16).padStart(8, '0')}${hit.symbolName ? ` <${hit.symbolName}>` : ''}`,
        });
        break;
      }
    }

    // Update realistic physical dynamics, RTOS scheduler & SystemView trace
    const irqEvent = this.advancePhysicsAndHardware(newLogs, mode === 'run-tick');
    const rtosStep = this.rtosEngine.advanceTick(this.pc, mode === 'run-tick');
    const sample = this.createSample(irqEvent);
    return this.captureSnapshot(
      newLogs,
      hitBreakpointId,
      sample,
      rtosStep.segments,
      rtosStep.events
    );
  }

  private advancePhysicsAndHardware(newLogs: RttLogEntry[], isRunTick: boolean): string | undefined {
    let irqEvent: string | undefined;

    if (this.elf.builtInProfile === 'cortex-m4-pid') {
      const dt = isRunTick ? 0.14 : 0.04;
      // Subtle load disturbance wave
      const loadDisturbance = Math.sin(this.stepPhase * 0.28) * 18.0;
      const err = this.armSetpoint - this.armRpm;
      this.armIntegral = Math.max(-400, Math.min(400, this.armIntegral + err * this.armKi * dt));
      const deriv = (err - this.armPrevErr) / Math.max(dt, 0.01);
      this.armPrevErr = err;
      const control = err * this.armKp * 0.22 + this.armIntegral * 0.08 + deriv * this.armKd * 0.05;
      this.armRpm = Math.max(0, this.armRpm + (control - loadDisturbance * 0.18) * dt * 2.1);

      this.syncModelToRam();

      const errFixed = Math.round(err * 10);
      const dutyU32 = Math.round(this.u32ToFloat(this.readU32(0x20000008)) * 10);
      this.updateReg('PC', this.pc);
      this.updateReg('R0', Math.round(this.armRpm) >>> 0);
      this.updateReg('R1', Math.round(this.armSetpoint) >>> 0);
      this.updateReg('R2', errFixed >>> 0);
      this.updateReg('R3', Math.round(this.armIntegral) >>> 0);
      this.updateReg('S0', this.floatToU32(this.armSetpoint), this.armSetpoint);
      this.updateReg('S2', this.floatToU32(this.armRpm), this.armRpm);
      this.updateReg('xPSR', (0x21000000 | (err < 0 ? 0x80000000 : 0) | (Math.abs(err) < 2 ? 0x40000000 : 0)) >>> 0);

      // Update TIM2 & ADC1 peripherals
      this.peripherals = this.peripherals.map((p) => {
        if (p.name === 'TIM2') {
          return {
            ...p,
            registers: p.registers.map((r) => {
              if (r.name === 'CNT') return { ...r, prevValue: r.value, value: (r.value + 137) % 1000 };
              if (r.name === 'CCR1') return { ...r, prevValue: r.value, value: dutyU32 };
              return r;
            }),
          };
        }
        if (p.name === 'ADC1') {
          const adcVal = Math.max(0, Math.min(4095, Math.round(1120 + this.u32ToFloat(this.readU32(0x2000000c)) * 310)));
          return {
            ...p,
            registers: p.registers.map((r) => (r.name === 'DR' ? { ...r, prevValue: r.value, value: adcVal } : r)),
          };
        }
        return p;
      });

      if (Math.floor(this.stepPhase * 3) % 11 === 0 && isRunTick) {
        irqEvent = 'ADC1_IRQ';
        newLogs.push({
          id: this.logCounter++,
          timestampMs: this.elapsedMs,
          channel: 'RTT0',
          level: 'INFO',
          message: `PID tick · SP=${this.armSetpoint.toFixed(0)} RPM · FB=${this.armRpm.toFixed(1)} RPM · Duty=${this.u32ToFloat(this.readU32(0x20000008)).toFixed(1)}%`,
        });
      }
      if (Math.floor(this.stepPhase * 2) % 19 === 0 && isRunTick) {
        newLogs.push({
          id: this.logCounter++,
          timestampMs: this.elapsedMs,
          channel: 'RTT1',
          level: 'INFO',
          message: `[TELEM] I_phase=${this.u32ToFloat(this.readU32(0x2000000c)).toFixed(2)}A T_mos=${this.u32ToFloat(this.readU32(0x2000001c)).toFixed(1)}C`,
        });
      }
    } else if (this.elf.builtInProfile === 'rv32gcb-foc') {
      const dt = isRunTick ? 0.16 : 0.05;
      const errAngle = this.rvTargetAngle - this.rvPitch;
      this.rvGyro = this.rvGyro * 0.82 + (errAngle * 0.9 + Math.sin(this.stepPhase * 0.6) * 2.4) * 0.25;
      this.rvPitch = this.rvPitch + this.rvGyro * dt * 0.65;
      this.rvIq = Math.max(0.2, 2.2 + errAngle * 0.14 + Math.cos(this.stepPhase * 0.5) * 0.35);
      this.rvAtomicTicks = (this.rvAtomicTicks + 1) >>> 0;

      this.syncModelToRam();

      this.updateReg('pc', this.pc);
      this.updateReg('x10', (this.rvAtomicTicks * 0x104) >>> 0);
      this.updateReg('x12', (this.cycle ^ 0x5a5a) >>> 0);
      this.updateReg('x13', this.rvAtomicTicks);
      this.updateReg('x15', ((this.rvAtomicTicks << 3) | 0x8) >>> 0);
      this.updateReg('f10', this.floatToU32(this.rvPitch), this.rvPitch);
      this.updateReg('f11', this.floatToU32(this.rvGyro), this.rvGyro);

      this.peripherals = this.peripherals.map((p) => {
        if (p.name === 'PWM0') {
          const cmp0 = Math.round(this.u32ToFloat(this.readU32(0x8000000c)) * 10);
          return {
            ...p,
            registers: p.registers.map((r) => {
              if (r.name === 'PWMCOUNT') return { ...r, prevValue: r.value, value: (r.value + 211) % 2048 };
              if (r.name === 'PWMCMP0') return { ...r, prevValue: r.value, value: cmp0 };
              return r;
            }),
          };
        }
        if (p.name === 'PLIC / CLINT') {
          return {
            ...p,
            registers: p.registers.map((r) =>
              r.name === 'MTIME_LO' ? { ...r, prevValue: r.value, value: this.cycle >>> 0 } : r
            ),
          };
        }
        return p;
      });

      if (Math.floor(this.stepPhase * 3) % 10 === 0 && isRunTick) {
        irqEvent = 'MTIMER_IRQ';
        newLogs.push({
          id: this.logCounter++,
          timestampMs: this.elapsedMs,
          channel: 'RTT0',
          level: 'INFO',
          message: `FOC RV32GCB · pitch=${this.rvPitch.toFixed(2)}° · Iq=${this.rvIq.toFixed(2)}A · atomic_ticks=${this.rvAtomicTicks}`,
        });
      }
      if (Math.floor(this.stepPhase * 2) % 17 === 0 && isRunTick) {
        newLogs.push({
          id: this.logCounter++,
          timestampMs: this.elapsedMs,
          channel: 'RTT1',
          level: 'INFO',
          message: `Zbb/Zbc CRC=0x${((this.cycle * 2654435761) >>> 0).toString(16).padStart(8, '0')} · amoadd.w ok`,
        });
      }
    } else {
      // Custom uploaded ELF stepping
      const pcName = this.elf.header.architecture === 'RISCV_RV32' ? 'pc' : 'PC';
      this.updateReg(pcName, this.pc);
      this.updateReg(this.elf.header.architecture === 'RISCV_RV32' ? 'x10' : 'R0', this.cycle >>> 0);
      this.refreshWatchValues();
    }

    return irqEvent;
  }

  private updateReg(name: string, val: number, floatVal?: number): void {
    const u = val >>> 0;
    for (const r of this.registers) {
      if (r.name === name) {
        if (r.value !== u) {
          r.value = u;
          r.changed = true;
          if (floatVal !== undefined) r.floatValue = floatVal;
          if (r.name === 'xPSR') r.bitFields = decodeXpsr(u);
          if (r.name === 'mstatus') r.bitFields = decodeMstatus(u);
        }
        break;
      }
    }
  }

  public executeTerminalCommand(rawCmd: string): SimulationSnapshot {
    const cmd = rawCmd.trim();
    const parts = cmd.split(/\s+/);
    const verb = (parts[0] || '').toLowerCase();
    const logs: RttLogEntry[] = [
      {
        id: this.logCounter++,
        timestampMs: this.elapsedMs,
        channel: 'RTT0',
        level: 'CMD',
        message: `> ${cmd}`,
      },
    ];

    if (verb === 'help') {
      logs.push({
        id: this.logCounter++,
        timestampMs: this.elapsedMs,
        channel: 'RTT0',
        level: 'INFO',
        message: 'Commands: status | set setpoint <val> | set kp <val> | set target <deg> | reset_ctrl | info',
      });
    } else if (verb === 'status') {
      logs.push({
        id: this.logCounter++,
        timestampMs: this.elapsedMs,
        channel: 'RTT0',
        level: 'INFO',
        message:
          this.elf.builtInProfile === 'cortex-m4-pid'
            ? `PC=0x${this.pc.toString(16)} Cycles=${this.cycle} SP=${this.armSetpoint.toFixed(1)} RPM=${this.armRpm.toFixed(1)} Kp=${this.armKp}`
            : `PC=0x${this.pc.toString(16)} Cycles=${this.cycle} Pitch=${this.rvPitch.toFixed(2)}° Target=${this.rvTargetAngle.toFixed(1)}° Ticks=${this.rvAtomicTicks}`,
      });
    } else if (verb === 'set' && parts.length >= 3) {
      const key = parts[1]!.toLowerCase();
      const val = parseFloat(parts[2]!);
      if (!Number.isFinite(val)) {
        logs.push({ id: this.logCounter++, timestampMs: this.elapsedMs, channel: 'RTT0', level: 'ERR', message: `Invalid numeric value: ${parts[2]}` });
      } else if (key === 'setpoint') {
        this.armSetpoint = Math.max(0, Math.min(5000, val));
        this.syncModelToRam();
        logs.push({ id: this.logCounter++, timestampMs: this.elapsedMs, channel: 'RTT0', level: 'INFO', message: `Updated g_pid_setpoint_rpm = ${this.armSetpoint.toFixed(1)} RPM` });
      } else if (key === 'kp') {
        this.armKp = Math.max(0.1, Math.min(10, val));
        this.syncModelToRam();
        logs.push({ id: this.logCounter++, timestampMs: this.elapsedMs, channel: 'RTT0', level: 'INFO', message: `Updated g_pid_kp = ${this.armKp.toFixed(2)}` });
      } else if (key === 'target') {
        this.rvTargetAngle = Math.max(-90, Math.min(90, val));
        logs.push({ id: this.logCounter++, timestampMs: this.elapsedMs, channel: 'RTT0', level: 'INFO', message: `Updated FOC pitch target = ${this.rvTargetAngle.toFixed(1)} deg` });
      } else {
        logs.push({ id: this.logCounter++, timestampMs: this.elapsedMs, channel: 'RTT0', level: 'WARN', message: `Unknown parameter "${key}". Try: setpoint, kp, target` });
      }
    } else if (verb === 'reset_ctrl') {
      this.armIntegral = 0;
      this.armSetpoint = 1800;
      this.rvTargetAngle = 15;
      this.syncModelToRam();
      logs.push({ id: this.logCounter++, timestampMs: this.elapsedMs, channel: 'RTT0', level: 'INFO', message: 'Controller integrator & target restored to defaults.' });
    } else if (verb === 'info') {
      logs.push({
        id: this.logCounter++,
        timestampMs: this.elapsedMs,
        channel: 'RTT0',
        level: 'INFO',
        message: `ELF=${this.elf.fileName} ISA=${this.elf.header.isaString ?? this.elf.header.machineName} Flash=${this.elf.footprint.flashUsed}B RAM=${this.elf.footprint.ramUsed}B`,
      });
    } else {
      logs.push({
        id: this.logCounter++,
        timestampMs: this.elapsedMs,
        channel: 'RTT0',
        level: 'WARN',
        message: `Unrecognized command "${cmd}". Type "help" for supported RTT commands.`,
      });
    }

    return this.captureSnapshot(logs, undefined, this.createSample(undefined));
  }

  private buildCallStack(): StackFrame[] {
    const curInst = this.elf.instructions[this.instIndex];
    const currentFunc = this.findEnclosingFunction(this.pc);
    const spReg = this.registers.find((r) => r.name === 'SP' || r.alias === 'sp');
    const spVal = spReg?.value ?? 0x20010000;

    const frames: StackFrame[] = [
      {
        level: 0,
        functionName: currentFunc?.name ?? '0x' + this.pc.toString(16),
        address: this.pc,
        sp: spVal,
        sourceFile: curInst?.sourceFile,
        sourceLine: curInst?.sourceLine,
        argsSummary:
          currentFunc?.name === 'PID_Compute'
            ? `setpoint=${this.armSetpoint.toFixed(0)}, measured=${this.armRpm.toFixed(1)}`
            : currentFunc?.name === 'bitmanip_crc_clamp'
            ? `ticks=${this.rvAtomicTicks}`
            : undefined,
      },
    ];

    const mainSym = this.elf.symbols.find((s) => s.name === 'main');
    if (mainSym && currentFunc?.name !== 'main') {
      const mainAddr =
        this.elf.header.architecture === 'ARM_CORTEX_M'
          ? (mainSym.value & ~1) >>> 0
          : mainSym.value >>> 0;
      frames.push({
        level: 1,
        functionName: 'main',
        address: mainAddr + 12,
        sp: (spVal + 16) >>> 0,
        sourceFile: 'main.c',
        sourceLine: 12,
      });
    }

    const startSym = this.elf.symbols.find(
      (s) => s.name === 'Reset_Handler' || s.name === '_start'
    );
    if (startSym && currentFunc?.name !== startSym.name) {
      const startAddr =
        this.elf.header.architecture === 'ARM_CORTEX_M'
          ? (startSym.value & ~1) >>> 0
          : startSym.value >>> 0;
      frames.push({
        level: frames.length,
        functionName: startSym.name,
        address: startAddr,
        sp: (spVal + 32) >>> 0,
      });
    }

    return frames;
  }

  private findEnclosingFunction(addr: number) {
    const funcs = this.elf.symbols
      .filter((s) => s.type === 'FUNC')
      .map((s) => ({
        ...s,
        cleanAddr: this.elf.header.architecture === 'ARM_CORTEX_M' ? (s.value & ~1) >>> 0 : s.value >>> 0,
      }))
      .sort((a, b) => a.cleanAddr - b.cleanAddr);

    let match = funcs[0];
    for (const f of funcs) {
      if (f.cleanAddr <= addr) match = f;
      else break;
    }
    return match;
  }

  private createSample(irqEvent?: string): WaveformSample {
    const values: Record<string, number> = {};
    for (const w of this.watchVariables) {
      values[w.id] = w.value;
    }
    return {
      timestampMs: this.elapsedMs,
      cycle: this.cycle,
      values,
      irqEvent,
    };
  }

  private resetFaultReport(): void {
    const spReg = this.registers.find((r) => r.name === 'SP' || r.alias === 'sp');
    const lrReg = this.registers.find((r) => r.name === 'LR' || r.alias === 'ra');
    this.faultReport = buildNominalFaultReport(
      this.elf.header.architecture,
      this.pc,
      spReg?.value ?? 0x20010000,
      lrReg?.value ?? this.elf.header.entryPoint,
      {
        elf: this.elf,
        rtos: this.rtosEngine.getSnapshot(),
        capturedAtMs: this.elapsedMs,
      }
    );
  }

  public clearFault(): SimulationSnapshot {
    this.resetFaultReport();
    if (this.elf.header.architecture === 'RISCV_RV32') {
      this.updateReg('mcause', 0);
      this.updateReg('mtval', 0);
      this.updateReg('mepc', this.pc >>> 0);
      this.updateReg('mstatus', 0x80007888);
    } else {
      this.updateReg('xPSR', 0x21000000);
      this.updateScbFaultRegs(0x00070000, 0, 0, 0, 0);
    }
    const log: RttLogEntry = {
      id: this.logCounter++,
      timestampMs: this.elapsedMs,
      channel: 'RTT0',
      level: 'INFO',
      message: 'Fault flags cleared · Target recovered to Halted state',
    };
    return this.captureSnapshot([log], undefined, undefined);
  }

  private updateScbFaultRegs(
    shcsr: number,
    cfsr: number,
    hfsr: number,
    mmfar: number,
    bfar: number
  ): void {
    const vals: Record<string, number> = {
      SHCSR: shcsr,
      CFSR: cfsr,
      HFSR: hfsr,
      MMFAR: mmfar,
      BFAR: bfar,
    };
    this.peripherals = this.peripherals.map((p) =>
      p.name !== 'SCB_FAULT'
        ? p
        : {
            ...p,
            registers: p.registers.map((r) =>
              vals[r.name] !== undefined
                ? { ...r, prevValue: r.value, value: vals[r.name]! >>> 0 }
                : r
            ),
          }
    );
  }

  private pickFaultInstructionAddress(
    preferredMnemonics: string[],
    fallbackIndexOffset: number
  ): number {
    const insList = this.elf.instructions;
    if (insList.length === 0) return this.pc >>> 0;
    for (const mnem of preferredMnemonics) {
      const found = insList.find((ins) => ins.mnemonic.toLowerCase().includes(mnem));
      if (found) return found.address >>> 0;
    }
    const idx = Math.min(insList.length - 1, Math.max(0, fallbackIndexOffset % insList.length));
    return insList[idx]!.address >>> 0;
  }

  public injectFaultScenario(scenarioId: string): SimulationSnapshot {
    const arch = this.elf.header.architecture;
    const rtosSnap = this.rtosEngine.getSnapshot();
    const activeTask =
      rtosSnap.tasks.find((t) => t.id === rtosSnap.activeTaskId) ?? rtosSnap.tasks[0];
    const ramBase =
      this.memoryRegions.find((r) => r.name === 'SRAM')?.baseAddr ??
      (arch === 'RISCV_RV32' ? 0x80000000 : 0x20000000);
    const spReg = this.registers.find((r) => r.name === 'SP' || r.alias === 'sp');
    const lrReg = this.registers.find((r) => r.name === 'LR' || r.alias === 'ra');
    const baseSp = activeTask?.sp ?? spReg?.value ?? (ramBase + 0x1000);
    const baseLr = lrReg?.value ?? ((this.elf.header.entryPoint + 16) >>> 0);

    this.registers = this.registers.map((r) => ({ ...r, prevValue: r.value, changed: false }));

    if (arch === 'RISCV_RV32') {
      let mcause = 5;
      let mtval = 0x00000024;
      let mstatus = 0x80007880;
      let mepc = this.pickFaultInstructionAddress(['lw', 'flw', 'c.lw'], 8);
      let faultSp = baseSp >>> 0;

      if (scenarioId === 'rv-illegal-inst') {
        mcause = 2;
        mepc = this.pickFaultInstructionAddress(['clz', 'rev8', 'bset', 'fmadd', 'sh2add'], 10);
        const ins = this.elf.instructions.find((i) => i.address === mepc);
        mtval =
          ins && ins.bytes.length >= 4
            ? ((ins.bytes[0]! | (ins.bytes[1]! << 8) | (ins.bytes[2]! << 16) | (ins.bytes[3]! << 24)) >>> 0)
            : 0x60051513;
        mstatus = 0x00001880;
      } else if (scenarioId === 'rv-load-misaligned') {
        mcause = 4;
        mepc = this.pickFaultInstructionAddress(['lw', 'c.lw', 'flw'], 7);
        mtval = (ramBase + 0x0143) >>> 0;
      } else if (scenarioId === 'rv-store-stack') {
        mcause = 7;
        mepc = this.pickFaultInstructionAddress(['sw', 'c.swsp', 'fsw'], 5);
        faultSp = ((activeTask?.stackBase ?? ramBase + 0x400) - 0x10) >>> 0;
        mtval = (faultSp - 0x04) >>> 0;
      } else if (scenarioId === 'rv-inst-access') {
        mcause = 1;
        mepc = 0x00000000;
        mtval = 0x00000000;
      }

      const idx = this.elf.instructions.findIndex((i) => i.address === mepc);
      if (idx >= 0) this.instIndex = idx;
      this.pc = mepc >>> 0;

      this.updateReg('pc', mepc);
      this.updateReg('mepc', mepc);
      this.updateReg('mcause', mcause);
      this.updateReg('mtval', mtval);
      this.updateReg('mstatus', mstatus);
      this.updateReg('x2', faultSp);

      this.faultReport = decodeRiscvFault(
        {
          mcause,
          mepc,
          mtval,
          mstatus,
          mtvec: 0x20000000,
          mie: 0x00000880,
          mip: 0x00000000,
          savedContext: {
            ra: baseLr >>> 0,
            sp: faultSp,
            a0: scenarioId === 'rv-load-access' ? 0x00000000 : ramBase,
            a1: 0x00000024,
            t0: mtval >>> 0,
            s0: (faultSp + 0x20) >>> 0,
          },
        },
        {
          elf: this.elf,
          rtos: rtosSnap,
          capturedAtMs: this.elapsedMs,
          scenarioId,
        }
      );
    } else {
      let hfsr = 0x40000000;
      let cfsr = 0x02000000;
      let mmfar = 0x00000000;
      let bfar = 0x00000000;
      let shcsr = 0x00000000;
      let excReturn = 0xffffffed;
      let faultPc = this.pickFaultInstructionAddress(['sdiv', 'vdiv', 'vmla', 'mul'], 9);
      let faultSp = baseSp >>> 0;
      let stackedXpsr = 0x21000000;

      if (scenarioId === 'arm-bus-precise') {
        hfsr = 0x40000000;
        cfsr = 0x00008200;
        bfar = 0x4001f014;
        shcsr = 0x00020002;
        faultPc = this.pickFaultInstructionAddress(['str', 'ldr'], 6);
      } else if (scenarioId === 'arm-mem-null') {
        hfsr = 0x40000000;
        cfsr = 0x00000082;
        mmfar = 0x00000018;
        shcsr = 0x00010001;
        faultPc = this.pickFaultInstructionAddress(['ldr', 'str'], 4);
      } else if (scenarioId === 'arm-stack-overflow') {
        hfsr = 0x40000000;
        cfsr = 0x00000010;
        shcsr = 0x00010001;
        faultSp = ((activeTask?.stackBase ?? ramBase + 0x400) - 0x20) >>> 0;
        faultPc = this.pickFaultInstructionAddress(['push', 'stmdb', 'bl'], 3);
      } else if (scenarioId === 'arm-invstate') {
        hfsr = 0x40000000;
        cfsr = 0x00020000;
        stackedXpsr = 0x20000000;
        faultPc = this.pickFaultInstructionAddress(['blx', 'bx', 'bl'], 5);
      } else if (scenarioId === 'arm-nocp') {
        hfsr = 0x40000000;
        cfsr = 0x00080000;
        excReturn = 0xfffffffd;
        faultPc = this.pickFaultInstructionAddress(['vmla', 'vmul', 'vldr', 'vstr'], 8);
      }

      const idx = this.elf.instructions.findIndex((i) => i.address === faultPc);
      if (idx >= 0) this.instIndex = idx;
      this.pc = faultPc >>> 0;

      this.updateReg('PC', faultPc);
      this.updateReg('SP', faultSp);
      this.updateReg('LR', excReturn);
      this.updateReg('xPSR', 0x21000003);
      this.updateScbFaultRegs(shcsr, cfsr, hfsr, mmfar, bfar);

      this.faultReport = decodeArmFault(
        {
          hfsr,
          cfsr,
          mmfar,
          bfar,
          shcsr,
          dfsr: 0x00000000,
          afsr: 0x00000000,
          excReturn,
          stackedFrame: {
            r0: scenarioId === 'arm-mem-null' ? 0x00000000 : ramBase,
            r1: scenarioId === 'arm-divbyzero' ? 0x00000000 : 0x000003e8,
            r2: scenarioId === 'arm-bus-precise' ? 0x4001f014 : 0x00000010,
            r3: 0x00000001,
            r12: 0x20000100,
            lr: (baseLr | 1) >>> 0,
            pc: faultPc >>> 0,
            xpsr: stackedXpsr >>> 0,
            sp: faultSp >>> 0,
          },
        },
        {
          elf: this.elf,
          rtos: rtosSnap,
          capturedAtMs: this.elapsedMs,
          scenarioId,
        }
      );
    }

    const log: RttLogEntry = {
      id: this.logCounter++,
      timestampMs: this.elapsedMs,
      channel: 'RTT0',
      level: 'ERR',
      message: `FAULT CAPTURED · ${this.faultReport.exceptionName} (${this.faultReport.exceptionCode}) @ PC=${this.faultReport.faultPc === null ? 'N/A' : '0x' + this.faultReport.faultPc.toString(16).padStart(8, '0')}${
        this.faultReport.faultAddress !== null
          ? ` · ${this.faultReport.faultAddressLabel}=0x${this.faultReport.faultAddress.toString(16).padStart(8, '0')}`
          : ''
      }`,
    };

    return this.captureSnapshot([log], undefined, undefined);
  }

  public getSnapshot(): SimulationSnapshot {
    return this.captureSnapshot([], undefined, undefined);
  }

  private captureSnapshot(
    newLogs: RttLogEntry[],
    hitBreakpointId?: string,
    newSample?: WaveformSample,
    newTraceSegments: SystemViewSegment[] = [],
    newTraceEvents: SystemViewEvent[] = []
  ): SimulationSnapshot {
    return {
      pc: this.pc,
      cycle: this.cycle,
      elapsedMs: this.elapsedMs,
      clockMHz: this.elf.header.architecture === 'RISCV_RV32' ? 160 : 72,
      registers: this.registers.map((r) => ({ ...r })),
      stackFrames: this.buildCallStack(),
      peripherals: this.peripherals.map((p) => ({
        ...p,
        registers: p.registers.map((r) => ({ ...r })),
      })),
      watchVariables: this.watchVariables.map((w) => ({ ...w })),
      memoryRegions: this.memoryRegions.map((m) => ({
        ...m,
        data: new Uint8Array(m.data),
      })),
      rtos: this.rtosEngine.getSnapshot(),
      fault: this.faultReport,
      hitBreakpointId,
      newLogs,
      newSample,
      newTraceSegments,
      newTraceEvents,
    };
  }
}
