# SPDX-License-Identifier: BSD-3-Clause
"""Exercise the exact M4/M7 binaries against a synchronous sector controller."""
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import unicorn as uc
from unicorn import arm_const as arm

ASSETS = Path(__file__).resolve().parents[1] / "src-tauri/vendor/probex-host-tools/desktop/assets/stm32-sector-debug"
FLASH, CTRL, RCC, LOCK = 0x08000000, 0x40023c00, 0x40023800, 1 << 31


def check(part, kib):
    f7 = part == 0x449
    name = "ProbeX-STM32F7.FLM" if f7 else "ProbeX-STM32F4.FLM"
    image = ASSETS / name
    entries = {n: int(a, 16) for a, kind, n in (line.split() for line in
               subprocess.check_output(["arm-none-eabi-nm", image], text=True).splitlines()) if kind == "T"}
    assert set(entries) == {"Init", "UnInit", "EraseSector", "ProgramPage", "ProbeXCheckRange"}
    cpu = uc.Uc(uc.UC_ARCH_ARM, uc.UC_MODE_THUMB | uc.UC_MODE_MCLASS)
    cpu.ctl_set_cpu_model(arm.UC_CPU_ARM_CORTEX_M7 if f7 else arm.UC_CPU_ARM_CORTEX_M4)
    ram = 0x20010000 if f7 else 0x20000000
    density = 0x1ff0f440 if f7 else 0x1fff7a20
    for base in (ram, density & ~4095, 0xe000e000, 0xe0042000):
        cpu.mem_map(base, 4096)
    cpu.mem_map(FLASH, kib * 1024)
    cpu.mem_write(density, (kib << 16).to_bytes(4, "little"))
    cpu.mem_write(0xe000ed00, (0x410fc271 if f7 else 0x410fc241).to_bytes(4, "little"))
    cpu.mem_write(0xe0042000, (0x10000000 | part).to_bytes(4, "little"))
    sp, trap = ram + 0x800, ram + 0xc00
    with TemporaryDirectory() as folder:
        binary = Path(folder) / "code"
        subprocess.run(["arm-none-eabi-objcopy", "-O", "binary", "-j", "PrgCode", image, binary], check=True)
        cpu.mem_write(trap + 4, binary.read_bytes())
    regs = {RCC: 3, CTRL: 3, CTRL + 12: 0, CTRL + 16: LOCK, CTRL + 20: 0xffaa31}
    keys, erases = [], []
    error = False

    def read(_, offset, size, data):
        assert size == 4
        return regs.get(RCC + offset, 0)

    def write(_, offset, size, value, data):
        address = RCC + offset
        assert size == 4
        if address == CTRL + 4:
            keys.append(value)
            if len(keys) == 2:
                assert keys == [0x45670123, 0xcdef89ab] and regs[CTRL + 16] == LOCK
                keys.clear()
                regs[CTRL + 16] = 0
        elif address == CTRL + 12:
            assert value == regs[address]
            regs[address] = 0
        elif address == CTRL + 16:
            assert not regs[address] & LOCK
            if value & 0x10000:
                assert value == 0x10002 | (index << 3) and regs[address] == value & 0xffff
                erases.append(target)
                cpu.mem_write(target, b"\xff" * unit)
                regs[CTRL + 12] = 1
            else:
                assert value in (0, LOCK, 1, 2 | index << 3)
            regs[address] = value & ~0x10000
        else:
            raise AssertionError(f"Unexpected peripheral write {address:#x}")

    def store(_, access, addr, size, value, data):
        if ram + 0x400 <= addr and addr + size <= sp:
            return
        if RCC <= addr < RCC + 4096:
            return  # checked by the MMIO hook
        assert target <= addr < target + 1024 and size == 1 and regs[CTRL + 16] == 1
        assert cpu.mem_read(addr, 1) == b"\xff"
        regs[CTRL + 12] = 0x10 if error else 1

    cpu.mmio_map(RCC, 4096, read, None, write, None)
    cpu.hook_add(uc.UC_HOOK_MEM_WRITE, store)

    def call(entry, *args, expected=0):
        for idx, word in enumerate(args):
            cpu.reg_write(arm.UC_ARM_REG_R0 + idx, word)
        cpu.reg_write(arm.UC_ARM_REG_SP, sp)
        cpu.reg_write(arm.UC_ARM_REG_LR, trap | 1)
        cpu.emu_start((trap + 4 + entries[entry]) | 1, trap, count=200000)
        assert cpu.reg_read(arm.UC_ARM_REG_PC) == trap, entry
        assert cpu.reg_read(arm.UC_ARM_REG_R0) == expected, (entry, args, expected)
        assert not keys and regs[CTRL + 16] == LOCK and regs[CTRL + 12] == 0

    for reg, value, expected in [(RCC, 0, 1), (RCC + 0x30, 0x200000, 1), (RCC + 0x40, 0x800, 1),
                                 (CTRL, 0x200, 1), (CTRL + 20, 0xffaa01, 4)]:
        old = regs.get(reg, 0)
        regs[reg] = value
        call("Init", FLASH, 0, 1, expected=expected)
        regs[reg] = old
    target = FLASH
    small = 32768 if f7 else 16384
    for index, unit in enumerate([small] * 4 + [small * 4] + [small * 8] * 3):
        if target == FLASH + kib * 1024:
            break
        call("ProbeXCheckRange", target, unit)
        call("ProbeXCheckRange", target + 2, unit, expected=1)
        regs[CTRL + 20] ^= 1 << (16 + index)
        call("EraseSector", target, expected=4)
        regs[CTRL + 20] ^= 1 << (16 + index)
        call("Init", FLASH, 0, 1)
        call("EraseSector", target)
        call("UnInit", 1)
        assert erases == [target]
        erases.clear()
        cpu.mem_write(sp, b"\x00\xbe" * 512)
        call("Init", FLASH, 0, 2)
        call("ProgramPage", target, 1024, sp)
        call("UnInit", 2)
        assert cpu.mem_read(target, 1024) == b"\x00\xbe" * 512
        call("EraseSector", target)
        erases.clear()
        error = True
        call("ProgramPage", target, 1024, sp, expected=3)
        error = False
        target += unit
    assert target == FLASH + kib * 1024
    call("EraseSector", target, expected=1)
    call("ProgramPage", target, 1024, sp, expected=1)
    print(f"PASS {name} {kib} KiB")


if __name__ == "__main__":
    for device, capacities in [(0x423, (128, 256)), (0x433, (384, 512)), (0x449, (512, 1024))]:
        for capacity in capacities:
            check(device, capacity)
