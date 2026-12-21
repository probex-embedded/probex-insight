# SPDX-License-Identifier: BSD-3-Clause
"""Exercise the shipped debug FLMs using Unicorn and a synchronous STM32/GD32 Flash model."""
from pathlib import Path
from zipfile import ZipFile
import subprocess
import json
from tempfile import TemporaryDirectory

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_MODE_MCLASS, UC_HOOK_MEM_WRITE
from unicorn.arm_const import (
    UC_CPU_ARM_CORTEX_M0, UC_CPU_ARM_CORTEX_M3, UC_ARM_REG_SP, UC_ARM_REG_LR, UC_ARM_REG_PC,
    UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2,
)

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "src-tauri/vendor/probex-host-tools/desktop/assets/stm32f1-flash"
FLASH, RAM, RCC, CTRL = 0x08000000, 0x20000000, 0x40021000, 0x40022000
CODE, BUFFER = RAM + 0x900, RAM + 0x400


def load_image(path, baseline):
    symbols = subprocess.check_output(["arm-none-eabi-nm", path], text=True)
    entries = {s: int(addr, 16) for addr, kind, s in
               (line.split() for line in symbols.splitlines()) if kind == "T"}
    cpu = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
    cpu.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M0 if baseline else UC_CPU_ARM_CORTEX_M3)
    cpu.mem_map(RAM, 4096)
    with TemporaryDirectory() as temp:
        out = Path(temp) / "code.bin"
        subprocess.run(["arm-none-eabi-objcopy", "-O", "binary", "-j", "PrgCode", path, out], check=True)
        cpu.mem_write(CODE, out.read_bytes())
    def call(name, *args, expect=0):
        for r, value in zip((UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2), args):
            cpu.reg_write(r, value)
        cpu.reg_write(UC_ARM_REG_SP, BUFFER)
        cpu.reg_write(UC_ARM_REG_LR, (CODE - 4) | 1)
        cpu.emu_start((CODE + entries[name]) | 1, CODE - 4, count=100000)
        assert cpu.reg_read(UC_ARM_REG_PC) == CODE - 4
        result = cpu.reg_read(UC_ARM_REG_R0)
        assert result == expect, (name, result, expect)

    return cpu, call


def check(unit, kib, gd=None, ram=0, f0=False, first_bank=False, e23=None, at=None, pid=0, mode=0, series=0):
    path = ASSETS / f"ProbeX-STM32F1-{unit // 1024}K.FLM"
    xl = not gd and kib > 512
    if xl:
        path = ASSETS / "ProbeX-STM32F1-XL.FLM"
    if gd:
        path = ASSETS.parent / "gd32-main-flash" / f"ProbeX-{gd}.FLM"
    if f0:
        path = ASSETS.parent / "stm32f0-debug" / f"ProbeX-STM32F0-{unit // 1024}K.FLM"
    if at:
        path = ASSETS.parent / "page-debug" / f"ProbeX-{at}-{unit // 1024}K.FLM"
    if e23:
        path = e23
    page = 1024 if gd or e23 else 256
    cpu, call = load_image(path, f0 or e23)
    for start in (0x1FFFF000, 0xE000E000):
        cpu.mem_map(start, 4096)
    cpu.mem_map(FLASH, kib * 1024)
    cpu.mem_write(0xE000ED00, (0x410CD200 if e23 else 0x410CC200 if f0 else 0x411FC231).to_bytes(4, "little"))
    cpu.mem_write(0x1FFFF7CC if f0 else 0x1FFFF7E0, (kib | ram << 16).to_bytes(4, "little"))
    if at:
        cpu.mem_map(0xe0042000, 4096)
        cpu.mem_write(0x1ffff7f0, (series << 24).to_bytes(4, "little"))
        cpu.mem_write(0xe0042000, pid.to_bytes(4, "little"))
        cpu.mem_write(0xe000ed00, (0x410fc241).to_bytes(4, "little"))
    regs = {RCC: 3, CTRL + 12: 0, CTRL + 16: 128 | mode, CTRL + 32: 0xFFFFFFFF}
    if at:
        regs[CTRL + 28] = 4
    if f0:
        regs[CTRL + 28] = 0x100
    if e23:
        regs[CTRL] = 0x8001
        regs[CTRL + 20] = FLASH + 1024
    dual = xl or gd == "GD32F10x" and kib > 512
    if dual:
        regs[CTRL + 0x50] = 128
        regs[CTRL + 0x4c] = 0
    controller = CTRL + (0x40 if dual and not first_bank else 0)
    injected = 0
    erased = []
    key = []

    def read(_, offset, size, base):
        assert size == 4
        return regs.get(base + offset, 0)

    def write(_, offset, size, value, base):
        addr = base + offset
        assert size == 4
        if addr == controller + 4:
            key.append(value)
            if len(key) == 2:
                assert key == [0x45670123, 0xCDEF89AB]
                regs[controller + 16] = mode
                key.clear()
        elif addr == controller + 12:
            regs[addr] = regs.get(addr, 0) & ~value
        elif addr == controller + 16:
            assert value & 0x20000 == mode
            assert not value & 4, "mass erase"
            if value & 64:
                assert value & 2 and not regs[addr] & 128
                sector = regs[controller + 20]
                assert sector == target
                erased.append(sector)
                cpu.mem_write(sector, b"\xff" * unit)
                regs[controller + 12] = 32
            regs[addr] = value & ~64
        elif addr == controller + 20:
            regs[addr] = value
        elif addr == CTRL and e23:
            assert value in (1, 0x8001)
            regs[addr] = value
        elif addr == RCC and not f0 and not e23:
            regs[addr] = 3 if value & 1 else 0
        else:
            raise AssertionError(hex(addr))

    def store(_, access, address, size, value, data):
        assert target <= address < target + unit and size == (4 if gd or e23 else 2)
        assert regs[controller + 16] == 1 | mode and cpu.mem_read(address, size) == b"\xff" * size
        regs[controller + 12] = injected or 32

    for base in (CTRL, RCC):
        cpu.mmio_map(base, 4096, read, base, write, base)
    cpu.hook_add(UC_HOOK_MEM_WRITE, store, begin=FLASH, end=FLASH + kib * 1024 - 1)

    target = FLASH + (512 if first_bank else kib) * 1024 - unit
    if dual and not xl:
        assert unit == (2048 if first_bank else 4096)
        # Validate the 2 KiB half-sector at the start of Bank1 is refused.
        call("EraseSector", FLASH + 0x80800, expect=1)
        assert not erased and not key
    original = bytes(range(256)) * (unit // 256)
    cpu.mem_write(target, original)
    if f0:
        regs[RCC] = 0
        call("Init", FLASH, 0, 1, expect=1)
        regs[RCC] = 3
        for options in (0, 0x101, 0x102, 0x104):
            regs[CTRL + 28] = options
            call("EraseSector", target, expect=4)
        regs[CTRL + 28] = 0x100
        for invalid in (FLASH - unit, target + 2, target + unit):
            call("EraseSector", invalid, expect=1)
        call("ProgramPage", target + 2, 256, BUFFER, expect=1)
        assert not erased and not key and cpu.mem_read(target, unit) == original
    if at:
        for address, good, bad in [(0x1ffff7f0, series << 24, (series ^ 1) << 24),
                                   (0xe0042000, pid, pid ^ 0x8000),
                                   (0x1ffff7e0, kib, 512)]:
            cpu.mem_write(address, bad.to_bytes(4, "little"))
            call("EraseSector", FLASH, expect=1)
            call("ProgramPage", FLASH, 256, BUFFER, expect=1)
            cpu.mem_write(address, good.to_bytes(4, "little"))
        for reg, bad in [(RCC + 0x14, 1), (RCC + 0x1c, 1 << 11),
                         (CTRL, 0x30), (CTRL, 0x40), (CTRL, 0x80), (CTRL + 0x74, 8), (RCC, 0), (CTRL + 28, 0)]:
            old = regs.get(reg, 0)
            regs[reg] = bad
            call("EraseSector", target, expect=4 if reg == CTRL + 28 else 1)
            regs[reg] = old
        assert not erased and not key
    for clock, image in [(3 if f0 or at else 0, original[:4] + b"\x00\xbe" + original[6:]), (3, original)]:
        regs[RCC] = clock
        if gd or e23:
            regs[CTRL + 28] = 2
            call("Init", FLASH, 0, 1, expect=1)
            regs[CTRL + 28] = 0
        else:
            call("Init", FLASH, 0, 3)
            regs[CTRL + 32] = 0
            call("ProbeXCheckRange", target, unit, 0, expect=4)
            regs[CTRL + 32] = 0xFFFFFFFF
            call("ProbeXCheckRange", target, unit, 0)
            call("UnInit", 3)
        call("Init", FLASH, 0, 1)
        call("EraseSector", target)
        call("UnInit", 1)
        call("Init", FLASH, 0, 2)
        for pos in range(0, unit, page):
            cpu.mem_write(BUFFER, image[pos:pos + page])
            call("ProgramPage", target + pos, page, BUFFER)
        call("UnInit", 2)
        assert cpu.mem_read(target, unit) == image
        if dual:
            assert regs[CTRL + 0x50] == 128 and regs[CTRL + 0x4c] == 0
        if e23:
            assert regs[CTRL] == 0x8001 and regs[CTRL + 20] == FLASH + 1024
        assert regs[RCC] == clock and regs[CTRL + 16] == 128 | mode and regs[CTRL + 12] == 0
    assert erased == [target, target]
    if f0:
        for injected, error in [(4, 3), (16, 4)]:
            cpu.mem_write(target, b"\xff" * unit)
            cpu.mem_write(BUFFER, bytes(page))
            call("ProgramPage", target, page, BUFFER, expect=error)
            assert regs[CTRL + 16] == 128 | mode and regs[CTRL + 12] == 0
            assert cpu.mem_read(target + 2, unit - 2) == b"\xff" * (unit - 2)
    print(f"PASS {path.name} {kib} KiB (SRAM field {ram}, erase {unit})")


def check_ftfa(family, total, sdid, density):
    cpu, call = load_image(ASSETS.parent / f"page-debug/ProbeX-{family}-{total//1024}.FLM", True)
    cpu.mem_map(0, total)
    for base in (0x40048000, 0xf0003000, 0x4007e000):
        cpu.mem_map(base, 4096)
    for addr, value in [(0x40048024, sdid | 8), (0x4004804c, density),
                        (0x4004803c, 1), (0xf000300c, 0xa000), (0x4007e000, 1 << 24)]:
        cpu.mem_write(addr, value.to_bytes(4, "little"))

    regs = {0: 0x80, 1: 0, 2: 2, 4: 0x12345678, 8: 0x89abcdef, 16: 0xffffffff}
    saved = regs.copy()
    launches = []
    error = 0

    def read(_, offset, size, data):
        assert size == (1 if offset < 4 else 4)
        return regs[offset]

    def write(_, offset, size, value, data):
        if offset in (4, 8):
            assert size == 4 and regs[0] & 128
            regs[offset] = value
            return
        assert offset == 0 and size == 1 and value == regs[0] == 128
        op, addr = divmod(regs[4], 1 << 24)
        assert 2048 <= addr < total
        launches.append((op, addr))
        if error:
            regs[0] |= error
        elif op == 9:
            assert addr % 1024 == 0
            cpu.mem_write(addr, bytes([255]) * 1024)
        else:
            assert op == 6 and addr % 4 == 0 and cpu.mem_read(addr, 4) == bytes([255]) * 4
            cpu.mem_write(addr, regs[8].to_bytes(4, "little"))

    cpu.mmio_map(0x40020000, 4096, read, None, write, None)
    for bad in (0, 1024, 2049, total, 0xfffffc00):
        call("EraseSector", bad, expect=1)
        call("ProgramPage", bad, 256, BUFFER, expect=1)
    for addr, good in [(0x40048024, sdid | 8), (0x4004804c, density)]:
        cpu.mem_write(addr, (good ^ 0x01000000).to_bytes(4, "little"))
        call("EraseSector", 2048, expect=1)
        cpu.mem_write(addr, good.to_bytes(4, "little"))
    for offset, bad in [(0, 0), (1, 128), (2, 0), (16, 0)]:
        regs[offset] = bad
        call("EraseSector", 2048, expect=1)
        regs.update(saved)
    assert not launches
    original = bytes(range(256)) * 4
    for base in (2048, total - 1024):
        cpu.mem_write(base, original)
        for image in (original[:4] + bytes([0, 190]) + original[6:], original):
            call("Init", 0, 0, 1)
            call("EraseSector", base)
            call("UnInit", 1)
            call("Init", 0, 0, 2)
            for offset in range(0, 1024, 256):
                cpu.mem_write(BUFFER, image[offset:offset+256])
                call("ProgramPage", base + offset, 256, BUFFER)
            call("UnInit", 2)
            assert regs == saved and cpu.mem_read(base, 1024) == image
    error = 0x10
    call("ProgramPage", 2048, 256, BUFFER, expect=3)
    assert regs == {**saved, 0: 0x90}
    call("EraseSector", 2048, expect=1)
    assert len(launches) == 4 * 257 + 1
    print("PASS FTFA reserved sectors, command restore, error and round trips")


if __name__ == "__main__":
    tools = ASSETS.parents[1] / "tools"
    profiles = json.loads((tools / "page-debug-profiles.json").read_bytes())
    ids = (tools / "page-debug-ids.tsv").read_text().splitlines()[1:]
    banks = json.loads((tools / "kinetis-banks.json").read_bytes())
    profiles.update({name: p for name, p in banks.items() if "sdid" in p})
    for family, p in profiles.items():
        if "sdid" in p:
            code = int(p["sdid"], 16) << (0 if "loader" in p else 16)
            check_ftfa(family, p["kib"] * 1024, code, {64: 5, 128: 7, 256: 9}[p["kib"]] << 24)
            continue
        # Exercise unlisted package bits for every class as well as published examples.
        for size, signature in p["classes"].items():
            unit, = [int(u) for u, sizes in p["sectors"].items() if int(size) in sizes]
            check(unit, int(size), at=family, pid=int(signature, 16) | 0x56a, series=p["uidSeries"])
        for row in ids:
            name, pid, size = row.split()
            if not name.startswith(family):
                continue
            unit, = [int(u) for u, sizes in p["sectors"].items() if int(size) in sizes]
            for mode in ([0, 0x20000] if p["lpm"] else [0]):
                check(unit, int(size), at=family, pid=int(pid, 16), mode=mode, series=p["uidSeries"])
    with TemporaryDirectory() as temp, ZipFile(ASSETS.parent / "programmer-catalog.zip") as archive:
        algorithm = Path(temp) / "ProbeX-GD32E23x.FLM"
        algorithm.write_bytes(archive.read("algorithms/Gd32e23x/" + algorithm.name))
        for size, ram in [(16, 4), (32, 6), (64, 8)]:
            check(1024, size, ram=ram, e23=algorithm)
    for size in (16, 32, 64):
        check(1024, size, f0=True)
    for size in (64, 128, 256):
        check(2048, size, f0=True)
    for size in (768, 1024):
        for first in (False, True):
            check(2048, size, first_bank=first)
    for size in (32, 64, 128):
        check(1024, size)
    for size in (64, 128, 256, 384, 512):
        check(2048, size)
    for size, ram in [(64, 10), (64, 20), (128, 16), (128, 20)]:
        check(1024, size, "GD32F10x-MD", ram)
    for size, ram in [(256, 32), (256, 48), (384, 48), (384, 64), (512, 48), (512, 64)]:
        check(2048, size, "GD32F10x", ram)
    check(1024, 64, "GD32F1x0", 8)
    check(1024, 32, "GD32F1x0", 4)
    for size, ram in [(16, 6), (32, 10)]:
        check(1024, size, "GD32F10x-MD", ram)
    for size, ram in [(64, 64), (128, 64), (128, 96), (256, 96), (384, 96), (512, 96)]:
        check(2048, size, "GD32F10x", ram)
    for size in (768, 1024, 2048, 3072):
        for ram in (80, 96):
            check(2048, size, "GD32F10x", ram, first_bank=True)
            check(4096, size, "GD32F10x", ram)
