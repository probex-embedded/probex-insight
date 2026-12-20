#!/usr/bin/env python3
# SPDX-License-Identifier: BSD-3-Clause
"""Exercise watch setup, listing and removal in one RV32 probex-cli shell.

Supply an unused address in the test fixture's scratch SRAM. The script leaves
the core in its initial run state and checks the state before and after the
operations. It does not execute a target load/store to test hit attribution.
Use --caps on an already-halted fixture to test explicit capability probing.
"""

import argparse
import re
import subprocess
import sys


def rv32_address(text):
    address = int(text, 16)
    if not 0 <= address <= 0xFFFFFFFF:
        raise argparse.ArgumentTypeError("address must fit RV32")
    return address


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", default="probex-cli", help="path to the CLI binary")
    parser.add_argument("--probe", required=True, help="probe handle or USB location")
    parser.add_argument("--clock-hz", type=int, default=25_000_000)
    parser.add_argument("--hart", type=int, default=0)
    parser.add_argument("--address", required=True, type=rv32_address, help="unused scratch address in hex")
    parser.add_argument("--caps", action="store_true", help="query free-slot capabilities at the end")
    args = parser.parse_args()
    addr = f"0x{args.address:08x}"
    actions = ["status", "stop-snapshot", "watch list"]
    access_modes = ("write", "read", "access")
    for access in access_modes:
        actions.extend([f"watch set {addr} --access {access}", "watch list",
                        f"watch clear {addr}", "watch list"])
    if args.caps:
        actions.append("watch caps")
    actions.extend(["stop-snapshot", "status"])
    command = [args.cli, "--probe", args.probe, "--clock-hz", str(args.clock_hz),
               "--hart", str(args.hart), "shell"]
    result = subprocess.run(command, input="\n".join(actions) + "\n", text=True, capture_output=True)
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    if result.returncode:
        return result.returncode

    states = re.findall(r"^target\s+(\w+)\s*$", result.stdout, re.MULTILINE)
    if len(states) != 2 or states[0] not in {"Halted", "Running"} or states[0] != states[1]:
        sys.exit(f"target state changed or could not be confirmed: {states}")
    lines = result.stdout.splitlines()
    for access in access_modes:
        pattern = rf"{addr} {access} length=1 access-size=0 slots=[1-9][0-9]* enabled"
        if not any(re.fullmatch(pattern, line) for line in lines):
            sys.exit(f"missing armed {access} watchpoint at {addr}")
    if lines.count("no watchpoints") != len(access_modes) + 1:
        sys.exit("expected empty watchpoint inventory before and after each operation")
    if args.caps and not any(re.fullmatch(r"[1-9][0-9]* total slots, [1-9][0-9]* with known capabilities", line)
                             for line in lines):
        sys.exit("no free-slot capabilities confirmed")
    print(f"PASS session watchpoints at {addr}, initial and final target state {states[0]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
