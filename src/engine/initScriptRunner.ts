// SPDX-License-Identifier: BSD-3-Clause
import { supportsSwo, targetProfile } from './targetProfile';
import { findChipById } from './chipDatabase';
/**
 * Target Initialization Script Runner
 *
 * Allows engineers to execute pre-debug / post-reset register scripts directly against
 * ProbeX V2.0 hardware or the built-in simulator (e.g., enabling DBGMCU sleep clocks,
 * configuring SWO trace, unlocking Flash option bytes, or switching AP/Hart cores).
 *
 * Supported commands:
 *   write32 <addr> <value>
 *   read32 <addr>
 *   setbits32 <addr> <mask>
 *   clearbits32 <addr> <mask>
 *   delay <ms>
 *   halt
 *   reset
 *   core <ap_or_hart_index>
 *   swo <cpu_hz> <baud_hz>
 */

export interface InitScriptPreset {
  id: string;
  label: string;
  description: string;
  script: string;
}

export interface InitScriptLineResult {
  lineNo: number;
  command: string;
  ok: boolean;
  output: string;
}

export interface InitScriptAdapter {
  read32: (addr: number) => Promise<number>;
  write32: (addr: number, val: number) => Promise<void>;
  halt: () => Promise<void>;
  reset: () => Promise<void>;
  selectCore: (coreIndex: number) => Promise<void>;
  configureSwo?: (cpuHz: number, baudHz: number) => Promise<void>;
}

export function initPresets(chip: string, connectedArch?: string) {
  const profile = targetProfile(chip);
  const arch = findChipById(chip)?.arch;
  if (!arch || (connectedArch && arch !== connectedArch)) return [];
  return INIT_SCRIPT_PRESETS.filter(p => {
    if (p.id === 'rv32-dual-hart') return arch === 'RISCV_RV32' && (profile.cores?.length ?? 1) > 1;
    if (p.id === 'flash-unlock-stm32') return profile.builtinFlash === 'stm32f4';
    if (!supportsSwo(chip, connectedArch)) return false;
    return (p.id === 'stm32h7-dbgmcu' && profile.builtinFlash === 'stm32h7') ||
      (p.id === 'stm32f4-swo-2m' && profile.builtinFlash === 'stm32f4');
  });
}

export const INIT_SCRIPT_PRESETS: InitScriptPreset[] = [
  {
    id: 'stm32h7-dbgmcu',
    label: 'STM32H7 DBGMCU 低功耗与 Trace 使能',
    description: '开启 D1/D3 睡眠调试时钟与 SWO/TPIU 跟踪时钟，防止 WFI 断连',
    script: `# STM32H7 DBGMCU_CR (0x5C001004): Enable Sleep/Stop/Standby Debug + TRACECLKEN
halt
read32 0x5C001000
setbits32 0x5C001004 0x00100007
read32 0x5C001004
# Enable CoreSight TRCENA in DEMCR
setbits32 0xE000EDFC 0x01000000
swo 480000000 2000000`,
  },
  {
    id: 'stm32f4-swo-2m',
    label: 'STM32F4 SWO/ITM 2MHz 跟踪初始化',
    description: '配置 DBGMCU_CR 异步 SWO 并开启 ITM Port 0 实时输出',
    script: `# STM32F4 DBGMCU_CR (0xE0042004): TRACE_IOEN + DBG_SLEEP/STOP
setbits32 0xE0042004 0x00000027
read32 0xE0042004
swo 168000000 2000000`,
  },
  {
    id: 'flash-unlock-stm32',
    label: 'STM32 Flash KEYR 解锁序列',
    description: '写入标准 KEY1/KEY2 解锁 Flash CR 并读取状态寄存器',
    script: `# Unlock STM32 Flash Control Register (FLASH_KEYR = 0x40023C04)
halt
write32 0x40023C04 0x45670123
write32 0x40023C04 0xCDEF89AB
read32 0x40023C10`,
  },
  {
    id: 'rv32-dual-hart',
    label: 'RISC-V 多核 Hart 0 复位与同步 Halt',
    description: '切换至 Hart 0 并执行复位暂停，读取 mstatus',
    script: `# Select Hart 0 and reset-halt
core 0
reset
delay 20
halt`,
  },
];

function parseU32Token(tok: string | undefined): number {
  if (!tok) throw new Error('缺少数值参数');
  const clean = tok.trim();
  const val = clean.toLowerCase().startsWith('0x')
    ? Number.parseInt(clean.slice(2), 16)
    : Number.parseInt(clean, 10);
  if (Number.isNaN(val)) throw new Error(`无法解析数字: ${tok}`);
  return val >>> 0;
}

function fmtHex(v: number): string {
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

export async function runTargetInitScript(
  scriptText: string,
  adapter: InitScriptAdapter
): Promise<InitScriptLineResult[]> {
  const lines = scriptText.replace(/\r\n/g, '\n').split('\n');
  // Reject the entire script before any preceding register write can run.
  const unsupported = lines.findIndex(line => /^swo(?:\s|$)/i.test(line.trim()));
  if (unsupported >= 0 && !adapter.configureSwo) return [{
    lineNo: unsupported+1, command: lines[unsupported]!.trim(), ok:false, output:'当前目标不支持 SWO/ITM',
  }];
  const results: InitScriptLineResult[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('//')) continue;

    const parts = raw.split(/\s+/);
    const cmd = parts[0]!.toLowerCase();
    const lineNo = idx + 1;

    try {
      if (cmd === 'write32') {
        const addr = parseU32Token(parts[1]);
        const val = parseU32Token(parts[2]);
        await adapter.write32(addr, val);
        results.push({ lineNo, command: raw, ok: true, output: `[${fmtHex(addr)}] <- ${fmtHex(val)}` });
      } else if (cmd === 'read32') {
        const addr = parseU32Token(parts[1]);
        const val = await adapter.read32(addr);
        results.push({ lineNo, command: raw, ok: true, output: `[${fmtHex(addr)}] == ${fmtHex(val)}` });
      } else if (cmd === 'setbits32') {
        const addr = parseU32Token(parts[1]);
        const mask = parseU32Token(parts[2]);
        const prev = await adapter.read32(addr);
        const next = (prev | mask) >>> 0;
        await adapter.write32(addr, next);
        results.push({
          lineNo,
          command: raw,
          ok: true,
          output: `[${fmtHex(addr)}] ${fmtHex(prev)} | ${fmtHex(mask)} -> ${fmtHex(next)}`,
        });
      } else if (cmd === 'clearbits32') {
        const addr = parseU32Token(parts[1]);
        const mask = parseU32Token(parts[2]);
        const prev = await adapter.read32(addr);
        const next = (prev & ~mask) >>> 0;
        await adapter.write32(addr, next);
        results.push({
          lineNo,
          command: raw,
          ok: true,
          output: `[${fmtHex(addr)}] ${fmtHex(prev)} & ~${fmtHex(mask)} -> ${fmtHex(next)}`,
        });
      } else if (cmd === 'delay') {
        const ms = Math.min(5000, Math.max(1, parseU32Token(parts[1])));
        await new Promise((r) => setTimeout(r, ms));
        results.push({ lineNo, command: raw, ok: true, output: `Slept ${ms} ms` });
      } else if (cmd === 'halt') {
        await adapter.halt();
        results.push({ lineNo, command: raw, ok: true, output: 'Target halted' });
      } else if (cmd === 'reset') {
        await adapter.reset();
        results.push({ lineNo, command: raw, ok: true, output: 'Target reset-halt ok' });
      } else if (cmd === 'core' || cmd === 'ap' || cmd === 'hart') {
        const coreIdx = parseU32Token(parts[1]);
        await adapter.selectCore(coreIdx);
        results.push({ lineNo, command: raw, ok: true, output: `Switched active AP/Hart -> #${coreIdx}` });
      } else if (cmd === 'swo') {
        const cpuHz = parseU32Token(parts[1]);
        const baudHz = parseU32Token(parts[2]);
        await adapter.configureSwo!(cpuHz, baudHz);
        results.push({
          lineNo,
          command: raw,
          ok: true,
          output: `SWO configured: CPU ${(cpuHz / 1e6).toFixed(1)}MHz / ${(baudHz / 1e6).toFixed(2)}Mbps`,
        });
      } else {
        results.push({ lineNo, command: raw, ok: false, output: `未知指令: ${cmd}` });
      }
    } catch (err) {
      results.push({
        lineNo,
        command: raw,
        ok: false,
        output: err instanceof Error ? err.message : String(err),
      });
      break;
    }
  }

  return results;
}
