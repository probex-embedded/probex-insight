#!/usr/bin/env bash
# SPDX-License-Identifier: BSD-3-Clause
set -eu
cd "$(dirname "$0")/.."
base=src-tauri/vendor/probex-host-tools/flashloader
tmp=$(mktemp -d)
trap 'rm -f "$tmp/linker.ld" "$tmp/entry.S" "$tmp/build.sh"; rmdir "$tmp"' EXIT
cp "$base"/rv32-code-flash/{build.sh,entry.S} "$tmp/"
# Keep the first KiB free for the QingKe vector stack.
sed 's/0x20000000/0x20000400/' "$base/rv32-code-flash/linker.ld" >"$tmp/linker.ld"
sed -i 's/-ffreestanding/-ffreestanding -DPROBEX_WCH_PACKAGE_ID/' "$tmp/build.sh"
bash "$tmp/build.sh" "${1:-riscv-none-elf}" "$base/wch" public/loaders/wch-code.bin
# The same RV32E image runs on RV32I. Reserve 512 bytes each for data and stack.
sed 's/rv32imac_zicsr_zifencei/rv32ec/;s/ilp32/ilp32e/' "$base/rv32-code-flash/build.sh" >"$tmp/build.sh"
sed 's/0x1000/0x400/' "$base/rv32-code-flash/linker.ld" >"$tmp/linker.ld"
bash "$tmp/build.sh" "${1:-riscv-none-elf}" scripts/wch-halfword public/loaders/wch-halfword.bin
bash "$tmp/build.sh" "${1:-riscv-none-elf}" scripts/wch-buffered public/loaders/wch-buffered.bin
# H41x executes from a different RAM_CODE window on each core.
for cfg in "0 0x20100000 0x08000000 65536" "1 0x200a0000 0x08010000 131072"; do
    read -r hart ram start size <<<"$cfg"
    sed "s/0x1000/0x400/;s/0x20000000/$ram/" "$base/rv32-code-flash/linker.ld" >"$tmp/linker.ld"
    sed "s/-ffreestanding/-ffreestanding -DSHARED -DHART=$hart -DWORKSPACE=$ram -DBASE=$start -DWINDOW=$size/" "$base/rv32-code-flash/build.sh" >"$tmp/build.sh"
    bash "$tmp/build.sh" "${1:-riscv-none-elf}" scripts/wch-halfword "public/loaders/wch-shared-$hart.bin"
done
