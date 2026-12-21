# SPDX-License-Identifier: BSD-3-Clause
"""Compare Thumb register effects with Unicorn 2.1.4 on Cortex-M0, Cortex-M4 and Cortex-M33."""
import random
import struct
import subprocess
import tempfile
from pathlib import Path

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_MCLASS, UC_MODE_THUMB
from unicorn.arm_const import (
    UC_CPU_ARM_CORTEX_M0, UC_CPU_ARM_CORTEX_M4, UC_CPU_ARM_CORTEX_M33, UC_ARM_REG_R0, UC_ARM_REG_R12,
    UC_ARM_REG_SP, UC_ARM_REG_LR, UC_ARM_REG_PC, UC_ARM_REG_XPSR,
)

# Run the production decoder with a stable breakpoint snapshot. No USB access.
DRIVER = """
mod thumb_step;
use std::io::{Read, Write};
fn main() {
    let m33=std::env::args().nth(1).as_deref()==Some("m33");
    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input).unwrap();
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    for row in input.chunks_exact(72) {
        let i=u32::from_le_bytes(row[68..].try_into().unwrap());
        let regs = std::array::from_fn(|n| u32::from_le_bytes(row[4*n..4*n+4].try_into().unwrap()));
        let stop = thumb_step::Stop {
            pc: regs[15], instruction: i as u16, core:thumb_step::Core{
                cpuid:if m33 {0x410fd211}else if i>65535{0x410fc241}else{0x410cc200},
                pfr1:m33.then_some(0x200)
            }, wide: (i>65535).then_some((i>>16) as u16), regs,
            dhcsr: 0x30001, dfsr: 2, icsr: 0, ccr: 0
        };
        if let Some(step) = stop.plan() {
            let mut written = regs;
            for (key, value) in step.writes { written[key as usize] = value; }
            assert_eq!(written, step.after);
            out.write_all(&i.to_le_bytes()).unwrap();
            for value in written { out.write_all(&value.to_le_bytes()).unwrap(); }
        }
    }
}
"""
BASE = 0x08002000
IDS = [*range(UC_ARM_REG_R0, UC_ARM_REG_R12 + 1), UC_ARM_REG_SP, UC_ARM_REG_LR,
       UC_ARM_REG_PC, UC_ARM_REG_XPSR]
EDGES = [0, 1, 31, 32, 33, 63, 64, 255, 0x80000000, 0x7fffffff, 0xffffffff]


def compare(executable, wide=False, m33=False):
    rng = random.Random(21)
    cpu = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
    cpu.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M33 if m33 else UC_CPU_ARM_CORTEX_M4 if wide else UC_CPU_ARM_CORTEX_M0)
    cpu.mem_map(BASE - 4096, 12288)
    for trial in range(4):
        inputs = bytearray()
        rows = {}
        for i in range(65536):
            op = i
            if wide:
                hi = rng.choice([0xf200, 0xf2a0, 0xf240, 0xf2c0]) | rng.randrange(16) | rng.randrange(2) << 10
                if i & 1:
                    hi = 0xea00 | rng.randrange(512)
                op = hi | rng.randrange(1, 32768) << 16
            if op in rows:
                continue
            rows[op] = len(inputs)
            regs = [rng.getrandbits(32) for _ in range(15)]
            regs.extend([BASE + 2 * (op % 2), 0x01000000 | rng.randrange(16) << 28])
            regs[13] &= ~3
            if trial in (1, 2):
                regs[:8] = [rng.choice(EDGES) for _ in range(8)]
            inputs.extend(struct.pack('<18I', *regs, op))
        output = subprocess.check_output([executable, 'm33' if m33 else 'legacy'], input=inputs)
        count = 0
        for op, *expected in struct.iter_unpack('<18I', output):
            regs = struct.unpack_from('<17I', inputs, rows[op])
            pc = regs[15]
            cpu.mem_write(pc, op.to_bytes(4 if wide else 2, 'little'))
            cpu.ctl_remove_cache(pc, pc + 4)
            for reg, value in zip(IDS, regs):
                cpu.reg_write(reg, value)
            cpu.emu_start(pc | 1, 0, count=1)
            actual = [cpu.reg_read(reg) for reg in IDS]
            if expected != actual:
                raise AssertionError((trial, hex(op), regs, expected, actual))
            count += 1
        if (wide and count < 30000) or (not wide and count != 25980):
            raise AssertionError(f'Check Thumb coverage change ({count} encodings)')
        print(f'PASS {"M33" if m33 else "M4" if wide else "M0"} trial {trial + 1}, {count} encodings', flush=True)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        source = Path(__file__).resolve().parents[1] / 'src-tauri/src/thumb_step.rs'
        # The standalone rustc driver has no IPC serialization dependencies.
        code = source.read_text().replace('#[derive(serde::Deserialize)]', '').replace('#[derive(serde::Serialize)]', '')
        code = code.replace('serde::Deserialize, ', '').replace('serde::Serialize, ', '')
        (work / 'thumb_step.rs').write_text(code)
        (work / 'main.rs').write_text(DRIVER)
        subprocess.run(['rustc', '--edition=2021', '-O', 'main.rs'], cwd=work, check=True)
        compare(work / 'main', m33=True)
        compare(work / 'main', wide=True, m33=True)
        compare(work / 'main')
        compare(work / 'main', True)
