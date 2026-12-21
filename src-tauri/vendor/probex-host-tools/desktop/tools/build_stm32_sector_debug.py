# SPDX-License-Identifier: BSD-3-Clause
"""Rebuild single-bank debug-only loaders with Arm GNU Toolchain 13.2.Rel1."""
from pathlib import Path
from build_vendor_dfp_catalog import build_native_loader

if __name__ == "__main__":
    assets = Path(__file__).resolve().parents[1] / "assets" / "stm32-sector-debug"
    assets.mkdir(exist_ok=True)
    for f7 in (0, 1):
        name = "ProbeX-STM32F7" if f7 else "ProbeX-STM32F4"
        data = build_native_loader("arm-none-eabi-gcc", "cortex-m7" if f7 else "cortex-m4",
                                   "stm32-sector-debug", {"F7": f7, "FLASH_NAME": f'"{name}"'},
                                   ["-mfloat-abi=soft", "-Wall", "-Wextra", "-Werror"])
        (assets / f"{name}.FLM").write_bytes(data)
