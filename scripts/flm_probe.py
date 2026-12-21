# SPDX-License-Identifier: BSD-3-Clause
"""Bounded offline observations, never an authorization to execute a loader."""
import os
import re
import subprocess

import unicorn as uc
from unicorn import arm_const as arm

MODELS = {m: getattr(arm, "UC_CPU_ARM_CORTEX_" + m) for m in ("M0", "M3", "M4", "M7", "M33")}
# Instruction approximations only. No security, vector, cache or vendor model.
APPROX = {"M0+": "M0", "M23": "M0", "M55": "M33", "M85": "M33"}


def region(addr):
    if 0x40000000 <= addr < 0x60000000:
        return "peripheral"
    if 0xE0000000 <= addr < 0xE0100000:
        return "system"
    return "other"


def static_scan(path):
    """Linear Thumb decode. Literal pools can look like instructions."""
    text = subprocess.check_output([
        "arm-none-eabi-objdump", "-b", "binary", "-marm", "-D", "-Mforce-thumb", path
    ], text=True, env={**os.environ, "LC_ALL": "C"})
    code = path.read_bytes()
    literals, special = set(), set()
    for line in text.splitlines():
        ins = re.match(r"\s*[\da-f]+:\s+(?:[\da-f]{4}\s+){1,2}([a-z][\w.]*)\s", line)
        if not ins:
            continue
        op = ins[1].split(".")[0]
        if op in {"cpsid", "cpsie", "msr", "mrs", "svc", "wfi", "wfe", "bkpt", "udf"}:
            special.add(op)
        if op == "ldr" and "[pc," in line:
            ref = re.search(r"@\s*\(0x([0-9a-f]+)\)", line)
            if ref:
                offset = int(ref[1], 16)
                value = int.from_bytes(code[offset:offset + 4], "little")
                if region(value) != "other":
                    literals.add(hex(value))
    return {"possibleMmio": sorted(literals), "possibleInstructions": sorted(special)}


def emulate(code, image, core, base, budget=4096):
    """Sample each ABI entry independently so a polling Init cannot hide other paths."""
    arch = core.removeprefix("Cortex-")
    model = APPROX.get(arch, arch)
    layout = image["layout"]
    if not layout or model not in MODELS:
        return {"skip": "layout" if not layout else "cpu"}
    start, length = layout["ram"]["start"], layout["ram"]["size"]
    trap, buffer = layout["code"], layout["buffer"]
    page = image["page"]
    entry = trap + 4
    header = image["header"] or ([0, 190, 10, 224] if image["fixed"] else [0, 190, 253, 231])
    result = {"model": model, "approximate": model != arch, "calls": {}}
    reads, writes = set(), set()
    # Keep the first few distinct values at a register for sequence matching.
    stores = {}

    def run(name, offset, args):
        cpu = uc.Uc(uc.UC_ARCH_ARM, uc.UC_MODE_THUMB | uc.UC_MODE_MCLASS)
        cpu.ctl_set_cpu_model(MODELS[model])
        first = start & ~4095
        cpu.mem_map(first, ((start + length + 4095) & ~4095) - first)
        cpu.mem_write(trap, bytes(header) + code)
        cpu.mem_write(buffer, b"\xa5" * page)
        pages = set()
        stop = []
        touched = {}

        def fault(machine, access, address, size, value, data):
            # Synthetic, zero-filled data pages only. Never follow external code.
            if len(pages) >= 32:
                return False
            block = address & ~4095
            machine.mem_map(block, 4096, uc.UC_PROT_READ | uc.UC_PROT_WRITE)
            pages.add(block)
            return True

        def memory(machine, access, address, size, value, data):
            if start <= address and address + size <= start + length:
                return
            if base <= address and address + size <= base + page:
                result["targetWrite" if access == uc.UC_MEM_WRITE else "targetRead"] = True
                return
            bucket = writes if access == uc.UC_MEM_WRITE else reads
            if bucket is writes and region(address) != "other":
                if len(stores) >= 64 and hex(address) not in stores:
                    result["truncated"] = True
                    return
                touched[address] = size
                values = stores.setdefault(hex(address), [])
                if not values or values[-1] != [name, hex(value)]:
                    if len(values) < 8:
                        values.append([name, hex(value)])
                    else:
                        result["truncated"] = True
            if address in bucket:
                return
            if len(bucket) < 128:
                bucket.add(address)
            else:
                result["truncated"] = True

        def block(machine, address, size, data):
            if not entry <= address < entry + len(code):
                stop.append("outside-code")
                machine.emu_stop()

        cpu.hook_add(uc.UC_HOOK_MEM_READ_UNMAPPED | uc.UC_HOOK_MEM_WRITE_UNMAPPED, fault)
        cpu.hook_add(uc.UC_HOOK_MEM_READ | uc.UC_HOOK_MEM_WRITE, memory)
        cpu.hook_add(uc.UC_HOOK_BLOCK, block)

        def invoke(offset, args):
            cpu.reg_write(arm.UC_ARM_REG_R3, 0)
            for reg, value in zip((arm.UC_ARM_REG_R0, arm.UC_ARM_REG_R1, arm.UC_ARM_REG_R2), args):
                cpu.reg_write(reg, value)
            cpu.reg_write(arm.UC_ARM_REG_R9, entry + image["static"])
            cpu.reg_write(arm.UC_ARM_REG_SP, layout["sp"])
            cpu.reg_write(arm.UC_ARM_REG_LR, trap | 1)
            cpu.reg_write(arm.UC_ARM_REG_PRIMASK, 1)
            try:
                cpu.emu_start((entry + offset) | 1, trap, count=budget)
            except uc.UcError as exc:
                return f"fault-{exc.errno}"
            if stop or cpu.reg_read(arm.UC_ARM_REG_PC) != trap:
                return stop[0] if stop else "budget"
            return f"return-{cpu.reg_read(arm.UC_ARM_REG_R0)}"

        outcome = invoke(offset, args)
        uninit = image["entries"]["uninit"]
        if name.startswith("init") and outcome == "return-0" and uninit is not None:
            # Preserve RAM and synthetic register values for the matching UnInit.
            name = name + "Cleanup"
            cleanup = invoke(uninit, (args[2], 0, 0))
            result["calls"][name] = cleanup
            if cleanup == "return-0":
                result.setdefault("nonzeroAfterCleanup", {})[name] = [
                    hex(addr) for addr, size in sorted(touched.items()) if any(cpu.mem_read(addr, size))
                ]
        return outcome

    calls = {"init": (base, 0, 1), "uninit": (1, 0, 0), "erase": (base, 0, 0),
             "program": (base, page, buffer), "check": (base, image["regions"][0][1], 0)}
    for name, args in calls.items():
        offset = image["entries"][name]
        if offset is None:
            continue
        result["calls"][name] = run(name, offset, args)
        if name in ("init", "uninit"):
            program_args = (*args[:2], 2) if name == "init" else (2, 0, 0)
            result["calls"][name + "Program"] = run(name + "Program", offset, program_args)
    result["stores"] = stores
    result["reads"] = list(map(hex, sorted(reads)))
    result["writes"] = list(map(hex, sorted(writes)))
    return result
