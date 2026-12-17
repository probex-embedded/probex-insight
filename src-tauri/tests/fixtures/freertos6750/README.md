# HPM6750 FreeRTOS source debugging fixtures

The Rust tests in `src-tauri/src/debug_image/freertos.rs` parse these linked
RV32 images without running them. Register and stack inputs are reconstructed
from the assembly and are synthetic snapshots, not recordings of board activity.

Run from the repository root with the normal desktop build dependencies.

```sh
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib debug_image::freertos
```

## Provenance

These files were built with Andes GCC 14.2.0 (51225d7bd), HPM SDK
`62c710bffccf2d34b78a803eb5235b73a6231c05` and FreeRTOS Kernel V11.3.1.

The size-optimized image uses DWARF 4. The O2 and O3 C units use DWARF 5
with ELF zlib compression. The hand-written split location in `pieces.S` stays
DWARF 4 in all three images. When replacing binaries, check the line table,
call addresses and saved registers independently with `readelf --debug-dump=decodedline`
and `riscv32-elf-objdump -d` before updating test expectations.

The images include FreeRTOS, HPMicro SDK code (Copyright (c) 2021-2026 HPMicro)
and newlib routines. See the accompanying license notices.
