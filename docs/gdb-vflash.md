# GDB Flash downloads

ProbeX Insight Desktop supports GDB Flash downloads with the bundled HPM XPI
NOR backend. The RSP memory map and erase/write staging use the adapter's
address range and erase size, not a specific board. Insight resolves the
controller, option words and usable onboard NOR size from the selected board
profile. It confirms the real NOR capacity and erase size before any erase.

GDB Flash downloads are off by default. HPM5100EVK has passed hardware
validation. Probe Bridge marks the remaining profiles as experimental,
including HPM5301EVK-Lite, HPM5300EVK, HPM6800EVK and the dual-XPI boards.

HPM6300EVK, HPM6750EVK, HPM6750EVK2 and HPM6750EVKmini expose XPI0 at
`0x80000000` and an optional XPI1 window at `0x90000000`. The 32 MiB
XPI1 window is a software limit. The board must have a connected NOR that
supports automatic configuration. A load targeting only XPI0 skips XPI1.
For a dual-XPI load, the server probes both NOR devices before the first
erase and checks the requested sectors against the detected capacities.
The Desktop server requires 4 KiB erase sectors and runs the loader on
hart 0 without checking or halting the other hart.

The Desktop target picker enables only XPI0 by default on dual-controller
boards. HPM5E00EVK enables both XPI0 and XPI0 Hybrid (`0xB0000000`) by
default. These two windows share the XPI0 settings. Each load must use a
single window on HPM5E00EVK. GDB sees both Flash windows in the memory map.
The server rejects loads that touch a disabled window before any erase.
Restart the server to apply changes to the selected windows or option words.

1. Select the exact supported board, connect via JTAG or cJTAG, and halt hart 0.
2. Stop capture and remove Workbench hardware breakpoints and watchpoints.
3. In **Probe Bridge → Built-in GDB RSP Server**, select **Allow GDB Flash
   downloads** and start the server. It listens only on local loopback.
4. Use the GDB from the HPM toolchain with the board's Flash XIP ELF:

   ```gdb
   file path/to/demo.elf
   set remotetimeout 120
   target remote 127.0.0.1:3333
   load
   ```

Use the SDK's complete XIP image, including any boot configuration and
headers required by the board. An erased sector is rebuilt from the bytes
GDB sends; gaps in an erased sector become `0xff`. Sectors not requested
for erase are not changed. On success Insight verifies all affected sectors
and leaves the target halted; it does not reset or run it automatically.
Reinstall any GDB breakpoints after download.

If GDB reports a Flash error or disconnects during programming, do not
assume the original firmware is intact. A disconnect before `vFlashDone`
discards the staged data. Once `vFlashDone` has started the physical
operation, an erase cannot be rolled back. A missing or inconsistent
loader receipt prevents further loader calls, writes, or automatic
resume; recover the original board with a known-good image before running it.

Protocol reference: [GNU GDB remote packets](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Packets.html)
and [memory maps](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Memory-Map-Format.html).
