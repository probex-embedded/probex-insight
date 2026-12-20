# GDB Flash downloads

ProbeX Insight Desktop supports GDB Flash downloads with the bundled HPM XPI
NOR backend. The RSP memory map and erase/write staging use the adapter's
address range and erase size, not a specific board. Insight resolves the
controller, option words and usable onboard NOR size from the selected board
profile. It confirms the real NOR capacity and erase size before any erase.

The current adapter enables explicit single-hart, single-bank profiles:
HPM5100EVK, HPM5301EVK-Lite, HPM5300EVK, HPM6300EVK and HPM6800EVK.
HPM5100EVK is the first hardware-validated board; the other listed profiles
are enabled from the board catalog and marked experimental in Probe Bridge
until they pass hardware testing. Flash
downloads remain disabled for multi-hart and multi-bank boards until their
isolation or bank routing is implemented. GDB Flash downloads are off by default.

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
