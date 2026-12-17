// SPDX-License-Identifier: BSD-3-Clause
import type { ParsedElfImage, RegisterInfo } from '../../src/types/debugger';

// Demo fixtures have no DWARF variable records, so tests that need frame
// locals for the synthetic Cortex-M4 / RV32 images use this small deterministic
// stand-in instead of keeping built-in special cases in the production parser.
export function evaluateDemoLocals(
  elf: ParsedElfImage,
  _pc: number,
  registers: RegisterInfo[],
  readByte?: (addr: number) => number,
) {
  const isRiscv = elf.header.architecture === 'RISCV_RV32';
  const value = (...names: string[]) => {
    for (const name of names) {
      const reg = registers.find(
        (r) => r.name.toLowerCase() === name || r.alias?.toLowerCase() === name,
      );
      if (reg) return reg.value >>> 0;
    }
    return 0;
  };
  const args = isRiscv
    ? [value('x10', 'a0'), value('x11', 'a1'), value('x12', 'a2')]
    : [value('r0'), value('r1'), value('r2')];
  const saved = isRiscv
    ? [value('x8', 's0', 'fp'), value('x9', 's1')]
    : [value('r4'), value('r5')];
  const sp = isRiscv ? value('x2', 'sp') : value('sp', 'r13');
  const slotAddr = (sp + 4) >>> 0;
  let slot = 0;
  if (readByte) {
    for (let i = 0; i < 4; i++) slot |= readByte((slotAddr + i) >>> 0) << (8 * i);
    slot >>>= 0;
  }
  const names = isRiscv
    ? ['ctx', 'id_meas_q15', 'iq_meas_q15', 'crc_acc', 'sector_idx', 'saved_ra_slot']
    : ['pid', 'setpoint_q16', 'measured_q16', 'err_clamped', 'pwm_ccr', 'stack_guard'];
  const values = [...args, ...saved, slot];
  return {
    functionName: isRiscv ? 'foc_step' : 'PID_Control',
    locals: names.map((name, i) => ({
      name,
      typeName: i === 0 ? (isRiscv ? 'foc_state_t*' : 'pid_ctrl_t*') : i < 3 ? 'int32_t' : 'uint32_t',
      isParameter: i < 3,
      locationLabel:
        i < 3
          ? `arg${i}`
          : i < 5
            ? `saved${i - 3}`
            : `sp+4 @ 0x${slotAddr.toString(16).padStart(8, '0')}`,
      address: i === 0 ? values[0] : i === 5 ? slotAddr : undefined,
      byteSize: 4,
      raw: values[i] ?? 0,
      formatted: String(values[i] ?? 0),
    })),
  };
}
