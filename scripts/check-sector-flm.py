# SPDX-License-Identifier: BSD-3-Clause
"""Exercise the exact M3/M4/M7 binaries against a synchronous sector controller."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import unicorn as uc
from unicorn import arm_const as arm

ASSETS = Path(__file__).resolve().parents[1] / "src-tauri/vendor/probex-host-tools/desktop/assets/stm32-sector-debug"
FLASH, CTRL, RCC, LOCK = 0x08000000, 0x40023c00, 0x40023800, 1 << 31


def check(profile, part, kib):
    core = profile["core"]
    f7 = core == "M7"
    small = profile["unitKiB"] * 1024
    name = f"ProbeX-STM32{profile['name'].upper()}.FLM"
    image = ASSETS / name
    entries = {n: int(a, 16) for a, kind, n in (line.split() for line in
               subprocess.check_output(["arm-none-eabi-nm", image], text=True).splitlines()) if kind == "T"}
    assert set(entries) == {"Init", "UnInit", "EraseSector", "ProgramPage", "ProbeXCheckRange"}
    cpu = uc.Uc(uc.UC_ARCH_ARM, uc.UC_MODE_THUMB | uc.UC_MODE_MCLASS)
    cpu.ctl_set_cpu_model(getattr(arm, "UC_CPU_ARM_CORTEX_" + core))
    selectable = profile["variant"] == "f7Selectable"
    managed = selectable or profile["variant"] == "f4Dual"
    dual = managed and not f7 and kib == 2048
    ram = 0x20020000 if selectable else 0x20010000 if f7 else 0x20000000
    density = (0x1ff0f440 if small == 32768 else 0x1ff07a20) if f7 else 0x1fff7a20
    for base in (ram, density & ~4095, 0xe000e000, 0xe0042000):
        cpu.mem_map(base, 4096)
    cpu.mem_map(FLASH, kib * 1024)
    cpu.mem_write(density, (kib << 16).to_bytes(4, "little"))
    cpu.mem_write(0xe000ed00, {"M3": 0x411fc231, "M4": 0x410fc241, "M7": 0x410fc271}[core].to_bytes(4, "little"))
    cpu.mem_write(0xe0042000, (0x10000000 | part).to_bytes(4, "little"))
    sp, trap = ram + 0x800, ram + 0xc00
    with TemporaryDirectory() as folder:
        binary = Path(folder) / "code"
        subprocess.run(["arm-none-eabi-objcopy", "-O", "binary", "-j", "PrgCode", image, binary], check=True)
        cpu.mem_write(trap + 4, binary.read_bytes())
    regs = {RCC: 3, CTRL: 3, CTRL + 12: 0, CTRL + 16: LOCK, CTRL + 20: 0xfffaa31}
    if managed:
        cpu.mem_map(0x40013000, 4096)
        regs[RCC + 0x44] = 1 << 14
        if selectable:
            regs[CTRL + 20] |= 1 << 29
        if dual:
            regs[CTRL + 24] = 0xfff0000
    keys, erases = [], []
    error = False

    def read(_, offset, size, data):
        assert size == 4
        if not dual:
            assert RCC + offset != CTRL + 24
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
    # Invalid identity must not attempt to read a sibling's density word.
    density_reads = []
    cpu.hook_add(uc.UC_HOOK_MEM_READ, lambda *args: density_reads.append(args[2]),
                 begin=density, end=density + 3)
    for address, bad in [(0xe000ed00, 0), (density, 0), (density, 4096 << 16),
                         (0xe0042000, part), (0xe0042000, 0xffff0000 | part),
                         (0xe0042000, 0x10000fff)]:
        old = bytes(cpu.mem_read(address, 4))
        cpu.mem_write(address, bad.to_bytes(4, "little"))
        density_reads.clear()
        call("Init", FLASH, 0, 1, expected=1)
        call("EraseSector", FLASH, expected=1)
        call("ProgramPage", FLASH, 1024, sp, expected=1)
        call("UnInit", 1, expected=1)
        if address != density:
            assert not density_reads
        cpu.mem_write(address, old)
    for pointer in (0, sp - 4, sp + 4, FLASH, CTRL):
        call("ProgramPage", FLASH, 1024, pointer, expected=1)
    # Reject capacities valid for a sibling sharing the same controller but
    # not listed for this ID. Exercise both destructive entry points directly.
    allowed = set().union(*profile["devices"][hex(part)].values())
    for wrong in {64, 128, 256, 384, 512, 768, 1024} - allowed:
        cpu.mem_write(density, (wrong << 16).to_bytes(4, "little"))
        call("EraseSector", target, expected=1)
        call("ProgramPage", target, 1024, sp, expected=1)
    cpu.mem_write(density, (kib << 16).to_bytes(4, "little"))
    if managed:
        for entry, args in [("EraseSector", (target,)), ("ProgramPage", (target, 1024, sp))]:
            regs[RCC + 0x24] = 1 << 14
            call(entry, *args, expected=1)
            regs[RCC + 0x24] = 0
            regs[RCC + 0x44] = 0
            call(entry, *args, expected=1)
            regs[RCC + 0x44] = 1 << 14
            cpu.mem_write(0x40013800, (256).to_bytes(4, "little"))
            call(entry, *args, expected=1)
            cpu.mem_write(0x40013800, bytes(4))
            mode = 1 << (29 if f7 else 30)
            regs[CTRL + 20] ^= mode
            call(entry, *args, expected=4)
            regs[CTRL + 20] ^= mode
    units = [small] * 4 + [small * 4] + [small * 8] * (3 if f7 and not selectable else 7)
    for ordinal, unit in enumerate(units * (2 if dual else 1)):
        bank, local = divmod(ordinal, 12)
        index = bank * 16 + local
        protection = CTRL + 20 + 4 * bank
        if target == FLASH + kib * 1024:
            break
        call("ProbeXCheckRange", target, unit)
        call("ProbeXCheckRange", target + 2, unit, expected=1)
        regs[protection] ^= 1 << (16 + local)
        call("EraseSector", target, expected=4)
        call("ProgramPage", target, 1024, sp, expected=4)
        regs[protection] ^= 1 << (16 + local)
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
    print(f"PASS {name} {part:#x} {kib} KiB")


if __name__ == "__main__":
    for profile in json.loads((ASSETS.parents[1] / "tools/stm32-sector-debug/profiles.json").read_text()):
        for part, models in profile["devices"].items():
            for kib in sorted(set().union(*models.values())):
                check(profile, int(part,16), kib)
