# SPDX-License-Identifier: BSD-3-Clause
"""Rebuild or verify the debug-only page drivers."""
import argparse
from pathlib import Path
from build_vendor_dfp_catalog import build_native_loader


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    out = Path(__file__).resolve().parents[1] / "assets/page-debug"
    for name, cpu, source, kib, params in [
        ("AT32F415-1K", "cortex-m4", "stm32f0-debug", 128, {"AT32F415": 1, "SECTOR": 1024}),
        ("AT32F415-2K", "cortex-m4", "stm32f0-debug", 256, {"AT32F415": 1, "SECTOR": 2048}),
        ("KL25-128", "cortex-m0plus", "ftfa-debug", 128, {}),
    ]:
        image = build_native_loader("arm-none-eabi-gcc", cpu, source, {
            "FLASH_NAME": f'"ProbeX-{name}"', "FLASH_SIZE": kib * 1024, **params,
        }, ["-Wall", "-Wextra", "-Werror"])
        path = out / f"ProbeX-{name}.FLM"
        if args.check:
            if image != path.read_bytes():
                raise ValueError(f"stale {path}")
        else:
            out.mkdir(exist_ok=True)
            path.write_bytes(image)


if __name__ == "__main__":
    main()
