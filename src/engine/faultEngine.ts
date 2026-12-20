// SPDX-License-Identifier: BSD-3-Clause
import {
  ArmFaultRegisters,
  CpuArchitecture,
  DecodedFaultFlag,
  FaultDiagnosticReport,
  FaultRootCause,
  FaultScenarioPreset,
  ParsedElfImage,
  RiscvFaultRegisters,
  RtosSnapshot,
} from '../types/debugger';

export const FAULT_SCENARIO_PRESETS: FaultScenarioPreset[] = [
  // ARM Cortex-M4F scenarios
  {
    id: 'arm-divbyzero',
    arch: 'ARM_CORTEX_M',
    label: 'UsageFault · 除零异常 (DIVBYZERO)',
    shortTag: 'DIVBYZERO',
    description: 'PID 控制周期分母归零触发 UsageFault，因未单独使能升级为 HardFault (FORCED)',
  },
  {
    id: 'arm-bus-precise',
    arch: 'ARM_CORTEX_M',
    label: 'BusFault · 外设时钟未使能/非法地址写 (PRECISERR)',
    shortTag: 'PRECISERR',
    description: '向未开启时钟或保留区外设地址 0x4001F014 写入触发精确总线错误，BFAR 有效',
  },
  {
    id: 'arm-mem-null',
    arch: 'ARM_CORTEX_M',
    label: 'MemManage · 空指针解引用 / MPU 越界 (DACCVIOL)',
    shortTag: 'DACCVIOL',
    description: '空结构体指针偏移 0x00000018 访问触发数据访问违例，MMFAR 精确锁定地址',
  },
  {
    id: 'arm-stack-overflow',
    arch: 'ARM_CORTEX_M',
    label: 'HardFault · RTOS 任务栈溢出 (MSTKERR)',
    shortTag: 'MSTKERR',
    description: '中断压栈时 PSP 越过任务栈底 MPU Guard 区，触发异常入栈错误',
  },
  {
    id: 'arm-invstate',
    arch: 'ARM_CORTEX_M',
    label: 'UsageFault · 函数指针 Thumb 位丢失 (INVSTATE)',
    shortTag: 'INVSTATE',
    description: '间接跳转至 bit[0]=0 的偶数函数地址导致 EPSR.T 清零，进入非法执行状态',
  },
  {
    id: 'arm-nocp',
    arch: 'ARM_CORTEX_M',
    label: 'UsageFault · FPU 协处理器未使能 (NOCP)',
    shortTag: 'NOCP',
    description: '执行 VMLA.F32 浮点指令时 SCB->CPACR 未开启 CP10/CP11 访问权限',
  },

  // RISC-V RV32GCB scenarios
  {
    id: 'rv-load-access',
    arch: 'RISCV_RV32',
    label: 'Trap #5 · 空指针/非法外设读 (Load Access Fault)',
    shortTag: 'CAUSE=5',
    description: '读取非法外设/空指针地址 0x00000024 触发 PMP/总线 Load Access Fault，mtval 锁定目标地址',
  },
  {
    id: 'rv-illegal-inst',
    arch: 'RISCV_RV32',
    label: 'Trap #2 · 非法指令 / Zbb 或 FPU 未开启 (Illegal Inst)',
    shortTag: 'CAUSE=2',
    description: '当前核未开启对应扩展或 mstatus.FS=Off，执行扩展指令触发 Illegal Instruction，mtval 保存机器码',
  },
  {
    id: 'rv-load-misaligned',
    arch: 'RISCV_RV32',
    label: 'Trap #4 · 非对齐 32 位访存 (Load Misaligned)',
    shortTag: 'CAUSE=4',
    description: 'lw 指令访问未按 4 字节对齐的缓冲区偏移 0x80000143，硬件不支持非对齐访问而陷入 Trap',
  },
  {
    id: 'rv-store-stack',
    arch: 'RISCV_RV32',
    label: 'Trap #7 · 任务栈溢出触碰 PMP 保护区 (Store Access Fault)',
    shortTag: 'CAUSE=7',
    description: '深度递归或大局部数组导致 sp 越过栈底 PMP 只读警戒页，压栈写操作触发 Store Access Fault',
  },
  {
    id: 'rv-inst-access',
    arch: 'RISCV_RV32',
    label: 'Trap #1 · 回调空指针跳转 (Instruction Access Fault)',
    shortTag: 'CAUSE=1',
    description: '未初始化的回调函数指针为 0x00000000，jalr 跳转取指触发 Instruction Access Fault',
  },
];

export interface FaultDecodeContext {
  elf?: ParsedElfImage;
  rtos?: RtosSnapshot;
  capturedAtMs?: number;
  scenarioId?: string;
}

function hex32(v: number | null): string {
  if (v === null) return 'N/A';
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

function lookupSymbolAndInstruction(
  elf: ParsedElfImage | undefined,
  pc: number
): { symbol?: string; source?: string; instruction?: string } {
  if (!elf) return {};
  const cleanPc = elf.header.architecture === 'ARM_CORTEX_M' ? (pc & ~1) >>> 0 : pc >>> 0;
  const funcs = elf.symbols
    .filter((s) => s.type === 'FUNC')
    .map((s) => ({
      ...s,
      cleanAddr: elf.header.architecture === 'ARM_CORTEX_M' ? (s.value & ~1) >>> 0 : s.value >>> 0,
    }))
    .sort((a, b) => a.cleanAddr - b.cleanAddr);

  let symName: string | undefined;
  for (const f of funcs) {
    if (f.cleanAddr <= cleanPc) {
      const offset = cleanPc - f.cleanAddr;
      symName = offset > 0 ? `${f.name}+0x${offset.toString(16)}` : f.name;
    } else {
      break;
    }
  }

  const inst = elf.instructions.find((ins) => (ins.address >>> 0) === cleanPc);
  const instruction = inst ? `${inst.mnemonic} ${inst.operands}`.trim() : undefined;
  const source =
    inst?.sourceFile && inst?.sourceLine ? `${inst.sourceFile}:${inst.sourceLine}` : undefined;

  return { symbol: symName, source, instruction };
}

export function decodeExcReturn(excReturn: number): string {
  const val = excReturn >>> 0;
  if (((val & 0xffff_ff82) >>> 0) !== 0xffff_ff80 || (val & 0xc) === 4) {
    return `非标准 EXC_RETURN (${hex32(val)})`;
  }
  const returnToThread = ((val >>> 3) & 1) === 1;
  const usePsp = ((val >>> 2) & 1) === 1;
  const hasFpuFrame = ((val >>> 4) & 1) === 0;
  return `${returnToThread ? 'Thread Mode' : 'Handler Mode'} · ${usePsp ? 'PSP (Task Stack)' : 'MSP (Main Stack)'} · ${
    hasFpuFrame ? 'Extended FPU Frame (104B)' : 'Basic Frame (32B)'
  }`;
}

export function decodeArmFault(
  regs: ArmFaultRegisters,
  ctx: FaultDecodeContext = {}
): FaultDiagnosticReport {
  const hfsr = regs.hfsr >>> 0;
  const cfsr = regs.cfsr >>> 0;
  const mmfsr = cfsr & 0xff;
  const bfsr = (cfsr >>> 8) & 0xff;
  const ufsr = (cfsr >>> 16) & 0xffff;
  const dfsr = regs.dfsr >>> 0;
  const sfsr = regs.sfsr === undefined ? 0 : regs.sfsr >>> 0;
  const sfar = regs.sfar;

  const flags: DecodedFaultFlag[] = [
    {
      id: 'hfsr-forced',
      register: 'HFSR',
      bit: '30',
      name: 'FORCED',
      active: ((hfsr >>> 30) & 1) === 1,
      summary: '可配置异常 (Mem/Bus/Usage) 因未使能或优先级不足升级为 HardFault',
    },
    {
      id: 'hfsr-vecttbl',
      register: 'HFSR',
      bit: '1',
      name: 'VECTTBL',
      active: ((hfsr >>> 1) & 1) === 1,
      summary: '异常入口读取中断向量表时发生总线错误 (检查 VTOR)',
    },
    {
      id: 'hfsr-debugevt',
      register: 'HFSR',
      bit: '31',
      name: 'DEBUGEVT',
      active: ((hfsr >>> 31) & 1) === 1,
      summary: '调试事件触发的 HardFault',
    },
    {
      id: 'mmfsr-iaccviol',
      register: 'CFSR',
      subGroup: 'MMFSR',
      bit: '0',
      name: 'IACCVIOL',
      active: ((mmfsr >>> 0) & 1) === 1,
      summary: '指令取指违反 MPU 权限或尝试从不可执行区 (XN) 执行',
    },
    {
      id: 'mmfsr-daccviol',
      register: 'CFSR',
      subGroup: 'MMFSR',
      bit: '1',
      name: 'DACCVIOL',
      active: ((mmfsr >>> 1) & 1) === 1,
      summary: '数据读/写访问违反 MPU 权限或访问禁止区域 (检查 MMFAR)',
    },
    {
      id: 'mmfsr-munstkerr',
      register: 'CFSR',
      subGroup: 'MMFSR',
      bit: '3',
      name: 'MUNSTKERR',
      active: ((mmfsr >>> 3) & 1) === 1,
      summary: '异常返回出栈时发生 MemManage 错误 (堆栈指针损坏)',
    },
    {
      id: 'mmfsr-mstkerr',
      register: 'CFSR',
      subGroup: 'MMFSR',
      bit: '4',
      name: 'MSTKERR',
      active: ((mmfsr >>> 4) & 1) === 1,
      summary: '异常入口硬件压栈时发生 MemManage 错误 (典型栈溢出)',
    },
    {
      id: 'mmfsr-mlsperr',
      register: 'CFSR',
      subGroup: 'MMFSR',
      bit: '5',
      name: 'MLSPERR',
      active: ((mmfsr >>> 5) & 1) === 1,
      summary: 'FPU 惰性压栈 (Lazy State Preservation) 期间发生 MemManage 错误',
    },
    {
      id: 'mmfsr-mmarvalid',
      register: 'CFSR',
      subGroup: 'MMFSR',
      bit: '7',
      name: 'MMARVALID',
      active: ((mmfsr >>> 7) & 1) === 1,
      summary: 'MMFAR 寄存器中保存了精确的故障访问地址',
    },
    {
      id: 'bfsr-ibuserr',
      register: 'CFSR',
      subGroup: 'BFSR',
      bit: '8',
      name: 'IBUSERR',
      active: ((bfsr >>> 0) & 1) === 1,
      summary: '指令预取总线错误 (PC 跳转到非法地址或 Flash 等待周期不足)',
    },
    {
      id: 'bfsr-preciserr',
      register: 'CFSR',
      subGroup: 'BFSR',
      bit: '9',
      name: 'PRECISERR',
      active: ((bfsr >>> 1) & 1) === 1,
      summary: '精确数据总线错误：栈帧 PC 直接指向故障指令，BFAR 保存故障地址',
    },
    {
      id: 'bfsr-impreciserr',
      register: 'CFSR',
      subGroup: 'BFSR',
      bit: '10',
      name: 'IMPRECISERR',
      active: ((bfsr >>> 2) & 1) === 1,
      summary: '非精确写缓冲总线错误：PC 可能滞后若干条指令，可置 ACTLR.DISDEFWBUF=1 精确定位',
    },
    {
      id: 'bfsr-unstkerr',
      register: 'CFSR',
      subGroup: 'BFSR',
      bit: '11',
      name: 'UNSTKERR',
      active: ((bfsr >>> 3) & 1) === 1,
      summary: '异常返回出栈总线错误 (SP 指向无效内存)',
    },
    {
      id: 'bfsr-stkerr',
      register: 'CFSR',
      subGroup: 'BFSR',
      bit: '12',
      name: 'STKERR',
      active: ((bfsr >>> 4) & 1) === 1,
      summary: '异常入口压栈总线错误 (主栈或任务栈溢出到无映射区)',
    },
    {
      id: 'bfsr-bfarvalid',
      register: 'CFSR',
      subGroup: 'BFSR',
      bit: '15',
      name: 'BFARVALID',
      active: ((bfsr >>> 7) & 1) === 1,
      summary: 'BFAR 寄存器中保存了精确的总线故障地址',
    },
    {
      id: 'ufsr-undefinstr',
      register: 'CFSR',
      subGroup: 'UFSR',
      bit: '16',
      name: 'UNDEFINSTR',
      active: ((ufsr >>> 0) & 1) === 1,
      summary: '执行了未定义指令编码 (可能跳转到了数据区/擦除后的 0xFFFF Flash)',
    },
    {
      id: 'ufsr-invstate',
      register: 'CFSR',
      subGroup: 'UFSR',
      bit: '17',
      name: 'INVSTATE',
      active: ((ufsr >>> 1) & 1) === 1,
      summary: 'EPSR.T 位为 0 或非法 IT 块状态 (常见于函数指针最低位未置 1)',
    },
    {
      id: 'ufsr-invpc',
      register: 'CFSR',
      subGroup: 'UFSR',
      bit: '18',
      name: 'INVPC',
      active: ((ufsr >>> 2) & 1) === 1,
      summary: '异常返回时 EXC_RETURN 魔数被破坏或非法加载 PC',
    },
    {
      id: 'ufsr-nocp',
      register: 'CFSR',
      subGroup: 'UFSR',
      bit: '19',
      name: 'NOCP',
      active: ((ufsr >>> 3) & 1) === 1,
      summary: '访问未使能或不存在的协处理器 (典型为未配置 SCB->CPACR 开启 FPU)',
    },
    {
      id: 'ufsr-unaligned',
      register: 'CFSR',
      subGroup: 'UFSR',
      bit: '24',
      name: 'UNALIGNED',
      active: ((ufsr >>> 8) & 1) === 1,
      summary: '非对齐内存访问 (LDM/STM/LDRD/STRD 或开启 CCR.UNALIGN_TRP)',
    },
    {
      id: 'ufsr-divbyzero',
      register: 'CFSR',
      subGroup: 'UFSR',
      bit: '25',
      name: 'DIVBYZERO',
      active: ((ufsr >>> 9) & 1) === 1,
      summary: '执行 SDIV/UDIV 整数除法指令时除数为 0 (CCR.DIV_0_TRP=1)',
    },
    ...[
      ['INVEP', '0', '非法进入 Secure 状态入口点'],
      ['INVIS', '1', '异常栈帧完整性签名无效 (可能跨安全域或栈被破坏)'],
      ['INVER', '2', '非法异常返回 (EXC_RETURN 安全状态位不匹配)'],
      ['AUVIOL', '3', 'SAU/IDAU 归属单元违例 (访问了安全资源)'],
      ['INVTRAN', '4', '非法安全域切换 (缺少 BLXNS 等域切换标记)'],
      ['LSPERR', '5', '浮点惰性状态保存期间发生安全错误'],
      ['SFARVALID', '6', 'SFAR 中保存了有效的安全故障地址'],
      ['LSERR', '7', '浮点惰性状态保存/恢复失败'],
    ].map(([name, bitIndex, summary]) => ({
      id: `sfsr-${name!.toLowerCase()}`,
      register: 'SFSR',
      bit: bitIndex!,
      name: name!,
      active: ((sfsr >>> Number(bitIndex)) & 1) === 1,
      summary: summary!,
    })),
  ];

  const hasFault = hfsr !== 0 || cfsr !== 0 || sfsr !== 0;

  const bfarValid = ((bfsr >>> 7) & 1) === 1;
  const mmarValid = ((mmfsr >>> 7) & 1) === 1;
  const sfarValid = ((sfsr >>> 6) & 1) === 1 && sfar !== undefined;
  const faultAddressValid = sfarValid || bfarValid || mmarValid;
  const faultAddress = sfarValid
    ? sfar! >>> 0
    : bfarValid
      ? regs.bfar >>> 0
      : mmarValid
        ? regs.mmfar >>> 0
        : null;
  const faultAddressLabel = sfarValid ? 'SFAR' : bfarValid ? 'BFAR' : mmarValid ? 'MMFAR' : 'N/A';

  const faultPc = regs.stackedFrame?.pc ?? null;
  const returnAddr = regs.stackedFrame?.lr ?? null;
  const sp = regs.stackedFrame?.sp ?? null;

  const activeTask = ctx.rtos?.tasks.find((t) => t.id === ctx.rtos?.activeTaskId);
  const stackOverflowSuspected =
    ((mmfsr >>> 4) & 1) === 1 ||
    ((bfsr >>> 4) & 1) === 1 ||
    // Nested exceptions stack handler state on MSP, outside the task's PSP.
    (activeTask !== undefined && regs.excReturn !== null && (regs.excReturn & 0xc) === 0xc &&
      sp !== null && sp < activeTask.stackBase);

  const symInfo = faultPc === null ? {} : lookupSymbolAndInstruction(ctx.elf, faultPc);

  let exceptionName = 'No Active Fault';
  let exceptionCode = 'Nominal';
  let escalatedFrom: string | undefined;

  if (hasFault) {
    const subParts: string[] = [];
    if (ufsr !== 0) subParts.push('UsageFault');
    if (bfsr !== 0) subParts.push('BusFault');
    if (mmfsr !== 0) subParts.push('MemManage');

    if (((hfsr >>> 30) & 1) === 1) {
      exceptionName = 'HardFault (Escalated)';
      exceptionCode = 'IPSR #3 · FORCED';
      escalatedFrom = subParts.length > 0 ? subParts.join(' + ') : 'Configurable Fault';
    } else if (hfsr !== 0) {
      exceptionName = 'HardFault';
      exceptionCode = 'IPSR #3';
    } else if (mmfsr !== 0) {
      exceptionName = 'MemManage Fault';
      exceptionCode = 'IPSR #4';
    } else if (bfsr !== 0) {
      exceptionName = 'BusFault';
      exceptionCode = 'IPSR #5';
    } else if (ufsr !== 0) {
      exceptionName = 'UsageFault';
      exceptionCode = 'IPSR #6';
    } else if (sfsr !== 0) {
      exceptionName = 'SecureFault';
      exceptionCode = 'IPSR #7';
    }
    if (sfsr !== 0 && hfsr === 0 && cfsr === 0) {
      exceptionName = 'SecureFault';
      exceptionCode = 'IPSR #7';
      escalatedFrom = undefined;
    }
  }

  const rootCauses: FaultRootCause[] = [];

  if (((ufsr >>> 9) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-div0',
      title: '整数除法指令除数为 0 (SDIV / UDIV Divide-by-Zero)',
      confidence: 'High',
      category: 'Arithmetic',
      evidence: `CFSR.UFSR.DIVBYZERO (bit 25) = 1 · Stacked PC = ${hex32(faultPc)}`,
      explanation:
        'SCB->CCR.DIV_0_TRP 已使能，CPU 在执行整数除法指令时检测到除数寄存器为 0，触发 UsageFault。常见于采样周期 dt、标定系数或传感器分母未做非零保护。',
      remediation: [
        `点击跳转到 ${hex32(faultPc)} 查看触发指令（SDIV/UDIV）及对应 C 源码行`,
        '检查源操作数寄存器（如 R1/R2）为何为 0，在除法前增加 if (denom == 0) 饱和保护',
        '若希望在 UsageFault_Handler 独立捕获而非升级 HardFault，请置位 SCB->SHCSR.USGFAULTENA',
      ],
    });
  }

  if (((bfsr >>> 1) & 1) === 1) {
    const isPeriph = faultAddress !== null && faultAddress >= 0x40000000 && faultAddress < 0x60000000;
    rootCauses.push({
      id: 'rc-arm-preciserr',
      title: isPeriph
        ? '访问未使能时钟或保留区的外设寄存器 (Precise BusFault)'
        : '向无效物理地址执行读写访问 (Precise BusFault)',
      confidence: 'High',
      category: 'Peripheral / Bus',
      evidence: `CFSR.BFSR.PRECISERR = 1${bfarValid ? ` · BFAR = ${hex32(regs.bfar)}` : ''}`,
      explanation: isPeriph
        ? `总线返回精确错误，目标地址 ${hex32(regs.bfar)} 位于片上外设地址段 (0x40000000–0x5FFFFFFF)。在 Cortex-M MCU 上，最常见原因是未先在 RCC 中打开对应外设时钟，或寄存器偏移地址计算越界。`
        : `总线控制器拒绝了针对 ${bfarValid ? hex32(regs.bfar) : '目标地址'} 的同步读写事务，可能由野指针、越界数组或未映射外部存储器地址引起。`,
      remediation: [
        `在反汇编定位 ${hex32(faultPc)} 检查基址寄存器 (R0-R3/R4) 来源`,
        isPeriph
          ? '确认 RCC APB1/APB2/AHB 外设时钟使能位已置 1 且外设未处于 Reset 状态'
          : '检查指针合法性与结构体偏移量，并打开 Memory Hex 核对上下文字段',
      ],
    });
  }

  if (((bfsr >>> 2) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-impreciserr',
      title: '异步写缓冲总线错误 (Imprecise BusFault)',
      confidence: 'High',
      category: 'Peripheral / Bus',
      evidence: `CFSR.BFSR.IMPRECISERR (bit 10) = 1 · Stacked PC = ${hex32(faultPc)} (可能滞后)`,
      explanation:
        '由于 Cortex-M 写缓冲器 (Write Buffer) 异步提交 STR 写操作，真正的非法写指令位于当前 Stacked PC 之前 1~4 条指令处，BFAR 无效。',
      remediation: [
        '调试期间临时置位 SCB->ACTLR.DISDEFWBUF (bit 1 = 1) 关闭默认写缓冲，可将错误转为 PRECISERR 并获得精确 BFAR',
        `向上回溯 ${hex32(faultPc)} 之前的 STR/STM 写内存指令`,
      ],
    });
  }

  if (((mmfsr >>> 1) & 1) === 1) {
    const isNullOffset = faultAddress !== null && faultAddress < 0x1000;
    rootCauses.push({
      id: 'rc-arm-daccviol',
      title: isNullOffset
        ? `空指针结构体成员解引用 (NULL + 0x${(faultAddress ?? 0).toString(16)})`
        : 'MPU 内存区域权限违例 (Data Access Violation)',
      confidence: 'High',
      category: 'Memory',
      evidence: `CFSR.MMFSR.DACCVIOL = 1${mmarValid ? ` · MMFAR = ${hex32(regs.mmfar)}` : ''}`,
      explanation: isNullOffset
        ? `MMFAR 指向极低地址 ${hex32(regs.mmfar)}，属于典型 NULL 指针加结构体字段偏移访问（例如 ptr->field，ptr == NULL）。`
        : `数据访问地址 ${mmarValid ? hex32(regs.mmfar) : '未知'} 触发了 MPU 权限检查失败（只读区写入、特权区越权访问或禁止访问保护页）。`,
      remediation: [
        `跳转到 ${hex32(faultPc)} 检查基址寄存器是否为 0x00000000`,
        '检查指针初始化顺序、malloc/pvPortMalloc 返回值判空逻辑',
        '若启用了 MPU，核对 Region 基址对齐与 AP/XN 属性配置',
      ],
    });
  }

  if (((mmfsr >>> 4) & 1) === 1 || ((bfsr >>> 4) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-stkerr',
      title: 'RTOS 任务栈或主栈溢出导致异常压栈失败 (Stacking Fault)',
      confidence: 'High',
      category: 'Stack / RTOS',
      evidence: `${((mmfsr >>> 4) & 1) === 1 ? 'MMFSR.MSTKERR = 1' : 'BFSR.STKERR = 1'} · SP = ${hex32(sp)} · EXC_RETURN = ${hex32(regs.excReturn)}`,
      explanation:
        '硬件在进入中断/异常自动压入 8 字（含 FPU 时 26 字）现场帧时触碰非法内存或 MPU Stack Guard 页。说明当前任务栈或中断主栈空间不足，或局部变量/递归消耗了过多栈空间。',
      remediation: [
        '在 RTOS Tasks 面板检查各任务 Stack High-Water Mark，增大高水位任务的栈字节数',
        '排查大尺寸局部数组（如 char buf[512]）、printf/snprintf 浮点格式化或深层递归调用',
        '开启 FreeRTOS configCHECK_FOR_STACK_OVERFLOW = 2 与 MPU 栈底警戒区',
      ],
    });
  }

  if (((ufsr >>> 1) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-invstate',
      title: '函数指针 Thumb 位 (bit 0) 丢失或 xPSR 损坏 (INVSTATE)',
      confidence: 'High',
      category: 'Interrupt / State',
      evidence: !regs.stackedFrame ? 'CFSR.UFSR.INVSTATE = 1' : `CFSR.UFSR.INVSTATE = 1 · Stacked xPSR = ${hex32(regs.stackedFrame.xpsr)} (T=${(regs.stackedFrame.xpsr >>> 24) & 1})`,
      explanation:
        'ARM Cortex-M 仅支持 Thumb 指令集，所有通过 BX/BLX 跳转的目标函数地址 bit[0] 必须为 1。若强转偶数地址为函数指针、中断向量表条目缺少 | 1、或栈覆盖破坏了出栈的 xPSR，将清空 EPSR.T 位立即触发 INVSTATE。',
      remediation: [
        `核对 Stacked LR (${hex32(returnAddr)}) 与调用点传递的函数指针值，确认最低位为奇数 (addr | 1)`,
        '检查链接脚本与启动文件向量表中 ISR 符号是否标记为 .thumb_func',
      ],
    });
  }

  if (((ufsr >>> 3) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-nocp',
      title: 'FPU 协处理器未使能即执行浮点指令 (NOCP)',
      confidence: 'High',
      category: 'Instruction',
      evidence: `CFSR.UFSR.NOCP (bit 19) = 1 · Stacked PC = ${hex32(faultPc)}`,
      explanation:
        '固件使用 -mfpu=fpv4-sp-d16 -mfloat-abi=hard 编译并执行了 VFP/FPU 指令，但 SystemInit() 中尚未设置 SCB->CPACR |= (0xF << 20) 允许 CP10/CP11 全访问。',
      remediation: [
        '在复位启动阶段 SystemInit() 早期添加 SCB->CPACR |= ((3UL << 10*2) | (3UL << 11*2)); __DSB(); __ISB();',
        '检查编译器浮点 ABI 与目标芯片是否带 FPU 单元保持一致',
      ],
    });
  }

  if (((ufsr >>> 8) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-unaligned',
      title: '非对齐多字/双字内存访问 (UNALIGNED)',
      confidence: 'High',
      category: 'Memory',
      evidence: `CFSR.UFSR.UNALIGNED (bit 24) = 1 · Stacked PC = ${hex32(faultPc)}`,
      explanation:
        'Cortex-M 的 LDM/STM/LDRD/STRD/VLDR 指令强制要求 4 字节对齐；或者 SCB->CCR.UNALIGN_TRP=1 禁止了任意非对齐访存。常见于将协议字节流 uint8_t* 强转为 uint32_t* 或结构体指针。',
      remediation: [
        '改用 memcpy() 或 __packed 结构体访问通信协议帧字段，避免直接指针强转',
        '确认 DMA 缓冲区与结构体使用 __attribute__((aligned(4))) 对齐',
      ],
    });
  }

  if (((ufsr >>> 0) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-undefinstr',
      title: '执行了非法/未定义 Thumb 指令 (UNDEFINSTR)',
      confidence: 'High',
      category: 'Instruction',
      evidence: `CFSR.UFSR.UNDEFINSTR (bit 16) = 1 · Stacked PC = ${hex32(faultPc)}`,
      explanation:
        'CPU 取指译码失败，通常由于栈溢出覆盖返回地址 (LR) 跳转到数据段/已擦除 Flash (0xFFFF)，或编译目标架构 (-mcpu) 高于实际 MCU 核心。',
      remediation: [
        `在 Memory Hex 中查看 ${hex32(faultPc)} 处的机器码是否为合法 Thumb-2 指令`,
        '检查编译器 -mcpu 标志与调用栈 LR 是否被缓冲区越界踩踏',
      ],
    });
  }

  if (((hfsr >>> 1) & 1) === 1) {
    rootCauses.push({
      id: 'rc-arm-vecttbl',
      title: '中断向量表读取失败 (HFSR.VECTTBL)',
      confidence: 'High',
      category: 'Interrupt / State',
      evidence: 'HFSR.VECTTBL (bit 1) = 1',
      explanation: '异常响应时读取 SCB->VTOR 指向的向量表发生总线错误，通常由 Bootloader 跳转后 VTOR 未重定位或对齐错误引起。',
      remediation: ['核对 SCB->VTOR 地址是否按向量表大小对齐且位于有效 Flash/SRAM 区间'],
    });
  }

  if (sfsr !== 0) {
    const secure = summarizeSecureFault(sfsr, sfar);
    rootCauses.push({
      id: 'rc-arm-securefault',
      title: `SecureFault (${secure.codes.join(', ') || '未分类'})`,
      confidence: 'High',
      category: 'Interrupt / State',
      evidence: `SFSR=${hex32(sfsr)}${sfarValid ? ` · SFAR=${hex32(sfar!)}` : ''}${
        regs.currentSecurity ? ` · 当前域=${regs.currentSecurity}` : ''
      }`,
      explanation:
        'SecureFault 表示安全域检查、栈帧完整性签名、异常返回安全位或 SAU/IDAU 归属规则违例。仅在 Secure 调试视图下可读取该组寄存器。',
      remediation: [
        sfarValid ? `跳转到安全故障地址 ${hex32(sfar!)} 检查访问该地址的代码与安全属性` : '检查 SFSR 标志位对应的安全边界与异常返回路径',
        '核对 BLXNS/BXNS 等跨安全域调用指令、栈帧完整性签名以及 SAU/IDAU 区域配置',
      ],
    });
  }

  if (hasFault && rootCauses.length === 0) {
    rootCauses.push({
      id: 'rc-arm-generic',
      title: '检测到未分类 HardFault / 调试异常',
      confidence: 'Medium',
      category: 'Interrupt / State',
      evidence: `HFSR=${hex32(hfsr)} · CFSR=${hex32(cfsr)} · DFSR=${hex32(dfsr)}`,
      explanation: '系统已进入异常态但未匹配特定细分位，建议结合 Stacked PC、LR 与调用栈进一步排查。',
      remediation: [
        `检查故障指令地址 ${hex32(faultPc)} 与返回地址 ${hex32(returnAddr)}`,
        '确认所有外设中断服务函数均已正确定义且未落入 Default_Handler',
      ],
    });
  }

  return {
    hasFault,
    severity: hasFault ? 'critical' : 'none',
    architecture: 'ARM_CORTEX_M',
    exceptionName,
    exceptionCode,
    escalatedFrom,
    capturedAtMs: ctx.capturedAtMs ?? 0,
    scenarioId: ctx.scenarioId,
    faultPc,
    returnAddr,
    faultAddress,
    faultAddressValid,
    faultAddressLabel,
    faultSymbol: symInfo.symbol,
    faultSource: symInfo.source,
    faultInstruction: symInfo.instruction,
    activeTaskName: activeTask?.name,
    stackPointer: sp,
    stackOverflowSuspected,
    excReturnDecoded: regs.excReturn === null ? undefined : decodeExcReturn(regs.excReturn),
    armRegs: regs,
    secureFault: sfsr !== 0 ? summarizeSecureFault(sfsr, sfar) : undefined,
    flags,
    rootCauses,
  };
}

type ExceptionInfo = { name: string; summary: string };
const RISCV_EXCEPTION_TABLE: Record<number, ExceptionInfo> & Record<0 | 1 | 2 | 4 | 5 | 6 | 7, ExceptionInfo> = {
  0: { name: 'Instruction Address Misaligned', summary: '跳转目标 PC 未按 IALIGN (2B/4B) 对齐' },
  1: { name: 'Instruction Access Fault', summary: '取指违反 PMP 权限或访问无映射总线地址' },
  2: { name: 'Illegal Instruction', summary: '非法指令编码、未开启 ISA 扩展或特权级不足' },
  3: { name: 'Breakpoint (EBREAK)', summary: '触发软件/硬件断点指令' },
  4: { name: 'Load Address Misaligned', summary: 'lw/lh/flw 读内存地址未按数据宽度对齐' },
  5: { name: 'Load Access Fault', summary: '读内存触发 PMP 违例、空指针保护或总线错误' },
  6: { name: 'Store/AMO Address Misaligned', summary: 'sw/sh/amo 写内存地址未按数据宽度对齐' },
  7: { name: 'Store/AMO Access Fault', summary: '写内存触发 PMP 保护页违例（含栈溢出）或总线错误' },
  8: { name: 'Environment Call from U-mode', summary: '用户态执行 ecall 系统调用' },
  11: { name: 'Environment Call from M-mode', summary: '机器态执行 ecall 指令' },
  12: { name: 'Instruction Page Fault', summary: '指令页表权限违例' },
  13: { name: 'Load Page Fault', summary: '读数据页表权限违例' },
  15: { name: 'Store/AMO Page Fault', summary: '写数据页表权限违例' },
};

export function decodeRiscvFault(
  regs: RiscvFaultRegisters,
  ctx: FaultDecodeContext = {}
): FaultDiagnosticReport {
  const mcause = regs.mcause >>> 0;
  const isInterrupt = ((mcause >>> 31) & 1) === 1;
  const code = mcause & 0x7fffffff;
  const mepc = regs.mepc >>> 0;
  const mtval = regs.mtval >>> 0;
  const mstatus = regs.mstatus >>> 0;

  const hasFault = !isInterrupt && mcause !== 0;
  const excMeta = RISCV_EXCEPTION_TABLE[code] ?? {
    name: isInterrupt ? `Machine Interrupt #${code}` : `Reserved Exception #${code}`,
    summary: '未在标准基础表列出的同步异常编码',
  };

  const fsBits = (mstatus >>> 13) & 3;
  const mppBits = (mstatus >>> 11) & 3;
  const mtvecMode = regs.mtvec & 3;

  const flags: DecodedFaultFlag[] = [
    {
      id: 'rv-is-exc',
      register: 'mcause',
      bit: '31',
      name: isInterrupt ? 'INTERRUPT=1' : 'EXCEPTION=0',
      active: hasFault,
      summary: isInterrupt ? '异步外部/定时器中断' : '同步指令执行异常 (Trap)',
    },
    {
      id: 'rv-code-0',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '0',
      name: 'INST_MISALIGN',
      active: hasFault && code === 0,
      summary: RISCV_EXCEPTION_TABLE[0].summary,
    },
    {
      id: 'rv-code-1',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '1',
      name: 'INST_ACCESS',
      active: hasFault && code === 1,
      summary: RISCV_EXCEPTION_TABLE[1].summary,
    },
    {
      id: 'rv-code-2',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '2',
      name: 'ILLEGAL_INST',
      active: hasFault && code === 2,
      summary: RISCV_EXCEPTION_TABLE[2].summary,
    },
    {
      id: 'rv-code-4',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '4',
      name: 'LOAD_MISALIGN',
      active: hasFault && code === 4,
      summary: RISCV_EXCEPTION_TABLE[4].summary,
    },
    {
      id: 'rv-code-5',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '5',
      name: 'LOAD_ACCESS',
      active: hasFault && code === 5,
      summary: RISCV_EXCEPTION_TABLE[5].summary,
    },
    {
      id: 'rv-code-6',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '6',
      name: 'STORE_MISALIGN',
      active: hasFault && code === 6,
      summary: RISCV_EXCEPTION_TABLE[6].summary,
    },
    {
      id: 'rv-code-7',
      register: 'mcause',
      subGroup: 'ExcCode',
      bit: '7',
      name: 'STORE_ACCESS',
      active: hasFault && code === 7,
      summary: RISCV_EXCEPTION_TABLE[7].summary,
    },
    {
      id: 'rv-mstatus-fs',
      register: 'mstatus',
      subGroup: 'Status',
      bit: '14:13',
      name: `FS=${fsBits === 0 ? 'Off' : fsBits === 1 ? 'Init' : fsBits === 2 ? 'Clean' : 'Dirty'}`,
      active: hasFault && code === 2 && fsBits === 0,
      summary: '浮点单元状态位，为 Off (0) 时执行任意 F/D 指令都会触发 Illegal Instruction',
    },
    {
      id: 'rv-mstatus-mpp',
      register: 'mstatus',
      subGroup: 'Status',
      bit: '12:11',
      name: `MPP=${mppBits === 3 ? 'M-mode' : mppBits === 1 ? 'S-mode' : 'U-mode'}`,
      active: false,
      summary: '陷入异常前的特权模式',
    },
    {
      id: 'rv-mtvec-mode',
      register: 'mtvec',
      subGroup: 'Trap',
      bit: '1:0',
      name: mtvecMode === 1 ? 'VECTORED' : 'DIRECT',
      active: false,
      summary: `Trap 向量入口 ${hex32(regs.mtvec & ~3)} (${mtvecMode === 1 ? '向量模式' : '直接模式'})`,
    },
  ];

  const sp = regs.savedContext.sp >>> 0;
  const activeTask = ctx.rtos?.tasks.find((t) => t.id === ctx.rtos?.activeTaskId);
  const stackOverflowSuspected =
    hasFault &&
    code === 7 &&
    ((activeTask !== undefined &&
      (sp <= activeTask.stackBase + 32 || mtval <= activeTask.stackBase + 32)) ||
      (mtval >= 0x80000000 && Math.abs(mtval - sp) < 256));

  const symInfo = lookupSymbolAndInstruction(ctx.elf, mepc);
  const isMemoryTrap = code === 0 || code === 1 || code === 4 || code === 5 || code === 6 || code === 7;
  const faultAddress = hasFault && isMemoryTrap ? mtval : null;
  const faultAddressValid = hasFault && isMemoryTrap;
  const faultAddressLabel = code === 2 ? 'mtval (Opcode)' : 'mtval (Bad Addr)';

  const rootCauses: FaultRootCause[] = [];

  if (hasFault && code === 5) {
    const isNull = mtval < 0x1000;
    rootCauses.push({
      id: 'rc-rv-load-access',
      title: isNull
        ? `空指针结构体读解引用 (NULL + 0x${mtval.toString(16)})`
        : '非法物理/外设地址读操作 (Load Access Fault)',
      confidence: 'High',
      category: isNull ? 'Memory' : 'Peripheral / Bus',
      evidence: `mcause = 5 (Load Access Fault) · mepc = ${hex32(mepc)} · mtval = ${hex32(mtval)}`,
      explanation: isNull
        ? `mtval = ${hex32(mtval)} 落在 0x0 附近保护页，表明 lw/lh/lb 指令使用的基址寄存器为 0（未初始化或已释放的指针）。`
        : `目标地址 ${hex32(mtval)} 未通过 PMP (Physical Memory Protection) 读权限检查或片上总线无从设备响应。`,
      remediation: [
        `点击跳转到 mepc (${hex32(mepc)}) 检查加载指令基址寄存器 (a0/s0/t0)`,
        isNull
          ? '补充指针判空逻辑并排查句柄初始化时序'
          : '确认 PMP Region 配置（pmpcfg/pmpaddr）及外设时钟门控是否已打开',
      ],
    });
  }

  if (hasFault && code === 2) {
    const isFpOff = fsBits === 0;
    rootCauses.push({
      id: 'rc-rv-illegal-inst',
      title: isFpOff
        ? 'mstatus.FS = Off 导致浮点指令陷入非法指令异常'
        : '当前芯片未实现该 RV32GCB 扩展指令或指令流损坏 (Illegal Instruction)',
      confidence: 'High',
      category: 'Instruction',
      evidence: `mcause = 2 · mepc = ${hex32(mepc)} · mtval (Opcode) = ${hex32(mtval)} · mstatus.FS = ${fsBits}`,
      explanation: isFpOff
        ? 'mstatus[14:13] (FS) 为 0 (Off)，硬件关闭了 F/D 浮点上下文，任意 fmadd/flw/fsw 指令均会立即触发 Illegal Instruction。'
        : `译码器无法识别机器码 ${hex32(mtval)}。在 RV32GCB 生态中，常见于编译器启用了 -march=rv32gcb (Zba/Zbb/Zbs/F/D/A) 但目标 MCU 仅支持子集（如 RV32IMAC），或跳转到了数据区。`,
      remediation: [
        isFpOff
          ? '在启动代码 _start 中置位 mstatus.FS = 01 (Initial)：csrs mstatus, (1 << 13)'
          : '核对 ELF Inspector 中的编译 ISA 扩展与芯片实际 misa 寄存器，调整 -march 编译子集',
        `在反汇编定位 ${hex32(mepc)} 检查指令编码 ${hex32(mtval)} 所属扩展`,
      ],
    });
  }

  if (hasFault && (code === 4 || code === 6)) {
    rootCauses.push({
      id: 'rc-rv-misaligned',
      title: `${code === 4 ? '读' : '写'}内存地址未按边界对齐 (${excMeta.name})`,
      confidence: 'High',
      category: 'Memory',
      evidence: `mcause = ${code} · mtval = ${hex32(mtval)} (低 2 位 = ${(mtval & 3).toString(2).padStart(2, '0')}b)`,
      explanation: `目标地址 ${hex32(mtval)} 不是 4 字节对齐地址。许多嵌入式 RISC-V 核为节省面积不提供硬件非对齐访存支持，强行将 uint8_t* 转为 uint32_t* 解引用将直接陷入 Trap #${code}。`,
      remediation: [
        '使用 memcpy() 替代裸指针类型强转，或添加 __attribute__((packed)) 由编译器生成逐字节访存',
        '对 DMA/通信结构体添加 __attribute__((aligned(4))) 强制对齐',
      ],
    });
  }

  if (hasFault && code === 7) {
    rootCauses.push({
      id: 'rc-rv-store-access',
      title: stackOverflowSuspected
        ? 'RTOS 任务栈溢出触碰 PMP 只读警戒区 (Store Access Fault)'
        : '向只读区域或非法总线地址写入 (Store/AMO Access Fault)',
      confidence: 'High',
      category: stackOverflowSuspected ? 'Stack / RTOS' : 'Memory',
      evidence: `mcause = 7 · mtval = ${hex32(mtval)} · sp = ${hex32(sp)}`,
      explanation: stackOverflowSuspected
        ? `写故障地址 ${hex32(mtval)} 紧邻当前栈指针 sp (${hex32(sp)}) 且低于任务栈底保护边界，表明函数调用或大局部数组导致栈向下生长击穿了栈警戒页。`
        : `sw/sh/sb/amo 写入地址 ${hex32(mtval)} 违反 PMP 写权限（例如误写 Flash/RODATA 区）或目标外设寄存器只读。`,
      remediation: [
        stackOverflowSuspected
          ? '在 RTOS Tasks 查看任务高水位并增大任务栈尺寸，排查大局部数组或深层嵌套中断'
          : '确认写入指针未指向 .rodata / Flash 区间，核对 PMP W 权限位',
        `点击跳转到 mepc (${hex32(mepc)}) 与 Memory Hex (${hex32(mtval)}) 核对现场`,
      ],
    });
  }

  if (hasFault && code === 1) {
    rootCauses.push({
      id: 'rc-rv-inst-access',
      title:
        mtval === 0
          ? '调用空函数指针 (Function Pointer == NULL)'
          : '跳转至不可执行/无映射地址取指 (Instruction Access Fault)',
      confidence: 'High',
      category: 'Instruction',
      evidence: `mcause = 1 · mepc = ${hex32(mepc)} · mtval = ${hex32(mtval)} · ra = ${hex32(regs.savedContext.ra)}`,
      explanation:
        mtval === 0
          ? 'PC 被加载为 0x00000000 尝试取指失败。通常由于回调函数指针未注册即通过 jalr 调用，或栈溢出清空了保存的返回地址 ra。'
          : `取指地址 ${hex32(mtval)} 无 PMP X (Execute) 权限或超出 Flash/RAM 物理范围。`,
      remediation: [
        `检查返回地址 ra (${hex32(regs.savedContext.ra)}) 定位调用该空指针的上级函数`,
        '在调用所有回调函数指针前增加 if (cb != NULL) 校验',
      ],
    });
  }

  if (hasFault && rootCauses.length === 0) {
    rootCauses.push({
      id: 'rc-rv-generic',
      title: `同步 Trap 异常：${excMeta.name}`,
      confidence: 'Medium',
      category: 'Interrupt / State',
      evidence: `mcause = ${hex32(mcause)} · mepc = ${hex32(mepc)} · mtval = ${hex32(mtval)}`,
      explanation: excMeta.summary,
      remediation: [
        `跳转到 mepc (${hex32(mepc)}) 检查触发指令与当前寄存器上下文`,
        `核对返回地址 ra (${hex32(regs.savedContext.ra)}) 与栈指针 sp (${hex32(sp)})`,
      ],
    });
  }

  return {
    hasFault,
    severity: hasFault ? 'critical' : 'none',
    architecture: 'RISCV_RV32',
    exceptionName: hasFault ? excMeta.name : 'No Active Fault',
    exceptionCode: hasFault ? `mcause = #${code}` : 'Nominal',
    capturedAtMs: ctx.capturedAtMs ?? 0,
    scenarioId: ctx.scenarioId,
    faultPc: mepc,
    returnAddr: regs.savedContext.ra >>> 0,
    faultAddress,
    faultAddressValid,
    faultAddressLabel,
    faultSymbol: symInfo.symbol,
    faultSource: symInfo.source,
    faultInstruction: symInfo.instruction,
    activeTaskName: activeTask?.name,
    stackPointer: sp,
    stackOverflowSuspected,
    riscvRegs: regs,
    flags,
    rootCauses,
  };
}

export function buildNominalFaultReport(
  arch: CpuArchitecture,
  pc: number,
  sp: number,
  raOrLr: number,
  ctx: FaultDecodeContext = {}
): FaultDiagnosticReport {
  if (arch === 'RISCV_RV32') {
    return decodeRiscvFault(
      {
        mcause: 0,
        mepc: pc >>> 0,
        mtval: 0,
        mstatus: 0x80007888,
        mtvec: 0x20000000,
        mie: 0x00000880,
        mip: 0x00000000,
        savedContext: {
          ra: raOrLr >>> 0,
          sp: sp >>> 0,
          a0: 0,
          a1: 0,
          t0: 0,
          s0: 0,
        },
      },
      ctx
    );
  }

  return decodeArmFault(
    {
      hfsr: 0,
      cfsr: 0,
      mmfar: 0,
      bfar: 0,
      shcsr: 0x00070000,
      dfsr: 0,
      afsr: 0,
      excReturn: 0xfffffffd,
      stackedFrame: {
        r0: 0,
        r1: 0,
        r2: 0,
        r3: 0,
        r12: 0,
        lr: raOrLr >>> 0,
        pc: pc >>> 0,
        xpsr: 0x21000000,
        sp: sp >>> 0,
      },
    },
    ctx
  );
}

export function formatFaultReportMarkdown(report: FaultDiagnosticReport): string {
  const lines: string[] = [
    `# ProbeX Insight Fault Diagnostic Report`,
    ``,
    `- **Architecture**: ${report.architecture === 'RISCV_RV32' ? 'RISC-V RV32GCB' : 'ARM Cortex-M'}`,
    `- **Exception**: ${report.exceptionName} (${report.exceptionCode})`,
    ...(report.escalatedFrom ? [`- **Escalated From**: ${report.escalatedFrom}`] : []),
    ...(report.secureFault ? [`- **SecureFault**: ${report.secureFault.summary}`] : []),
    `- **Captured At**: ${report.capturedAtMs} ms`,
    `- **Faulting PC**: ${hex32(report.faultPc)}${report.faultSymbol ? ` (${report.faultSymbol})` : ''}`,
    ...(report.faultSource ? [`- **Source**: ${report.faultSource}`] : []),
    ...(report.faultInstruction ? [`- **Instruction**: \`${report.faultInstruction}\``] : []),
    `- **Return Addr (LR/RA)**: ${hex32(report.returnAddr)}`,
    `- **Fault Address (${report.faultAddressLabel})**: ${
      report.faultAddress !== null ? hex32(report.faultAddress) : 'N/A'
    }`,
    `- **Stack Pointer**: ${hex32(report.stackPointer)}${
      report.activeTaskName ? ` (RTOS Task: ${report.activeTaskName})` : ''
    }`,
    ``,
    `## Active Hardware Fault Flags`,
    ...report.flags
      .filter((f) => f.active)
      .map(
        (f) =>
          `- **${f.register}${f.subGroup ? `.${f.subGroup}` : ''}.${f.name}** (bit ${f.bit}): ${f.summary}`
      ),
    ``,
    `## Probable Root Causes`,
    ...report.rootCauses.flatMap((rc, idx) => [
      `### ${idx + 1}. [${rc.confidence}] ${rc.title}`,
      `- **Evidence**: ${rc.evidence}`,
      `- **Analysis**: ${rc.explanation}`,
      ...rc.remediation.map((step) => `  - ${step}`),
      ``,
    ]),
  ];
  return lines.join('\n');
}

export interface SecureFaultSummary {
  codes: string[];
  faultAddress?: number;
  summary: string;
}

/** Decode ARMv8-M SecureFault status without guessing a fault address. */
export function summarizeSecureFault(sfsr: number, sfar?: number): SecureFaultSummary {
  const value = sfsr >>> 0;
  const names: Array<[number, string]> = [
    [0, 'INVEP'], [1, 'INVIS'], [2, 'INVER'], [3, 'AUVIOL'],
    [4, 'INVTRAN'], [5, 'LSPERR'], [6, 'SFARVALID'], [7, 'LSERR'],
  ];
  const codes = names.filter(([bit]) => ((value >>> bit) & 1) !== 0).map(([, name]) => name);
  const faultAddress = (value & (1 << 6)) !== 0 ? (sfar === undefined ? undefined : sfar >>> 0) : undefined;
  return {
    codes,
    faultAddress,
    summary: codes.length ? `SecureFault: ${codes.join(', ')}` : 'No SecureFault flags set',
  };
}
