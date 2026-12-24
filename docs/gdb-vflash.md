# GDB Flash downloads

In Desktop, attach over USB or ProbeX Ethernet TCP and halt the target. Probe Bridge enables GDB Flash downloads by default on supported targets
with Hardware breakpoints. Start the server. In GDB, use `target remote 127.0.0.1:3333` and `load`. Uncheck downloads before starting the server to block Flash programming. Loading an image can erase affected sectors.

## Cortex-M (experimental)

Select a Cortex-M device with Flash support and its matching AP.
Bundled profiles support both manual and automatic bank selection.
For imported CMSIS packs, select a specific FLM on a device without a target
script. Desktop verifies the installed pack ID and resolves the algorithm
by name and address in that pack. A missing or changed pack prevents server
startup. JTAG chains requiring nonzero bypass bits are unsupported.
Flash download and software breakpoint support are independent.

## HPM XPI

ProbeX Insight Desktop supports GDB Flash downloads with the bundled HPM XPI
NOR backend. The RSP memory map and erase/write staging use the adapter's
address range and erase size, not a specific board. Insight resolves the
controller, option words and usable onboard NOR size from the selected board
profile. It confirms the real NOR capacity and erase size before any erase.

HPM5100EVK has passed hardware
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
and leaves the target halted when the download completes. Reinstall any
GDB breakpoints after download.

On a single-core HPM target, an explicit GDB detach resumes execution at
the current PC after breakpoint cleanup. For a data-only download, restore
the application PC before detaching. Losing the connection or stopping the
server does not request a resume.

If GDB reports a Flash error or disconnects during programming, do not
assume the original firmware is intact. A disconnect before `vFlashDone`
discards the staged data. Once `vFlashDone` has started the physical
operation, an erase cannot be rolled back. A missing or inconsistent
loader receipt prevents further loader calls, writes, or automatic
resume; recover the original board with a known-good image before running it.

Protocol reference: [GNU GDB remote packets](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Packets.html)
and [memory maps](https://sourceware.org/gdb/current/onlinedocs/gdb.html/Memory-Map-Format.html).

## HPM XPI breakpoints

The WebUI and Desktop workbench use **Breakpoints → New breakpoint policy**.
Desktop's built-in GDB server has a separate **GDB breakpoint policy** in
Probe Bridge. It starts in Hardware mode. Selecting Auto or Software grants
permission to rewrite XPI sectors for that server session. Keep the board
powered while points are installed or being restored.

| Policy | Workbench and GDB `break` (Z0) |
| --- | --- |
| Hardware | Allocate a hardware trigger. Report exhaustion without touching NOR. |
| Auto | Try a trigger first. Only a complete resource-conflict receipt with successful cleanup can select a software point in an enabled XPI window. |
| Software | Patch a complete 16-bit or 32-bit instruction in enabled XPI NOR. Reject invalid widths, unsupported instructions and existing EBREAKs. |

GDB `hbreak` (Z1) and watchpoints always require hardware. Software points
can exceed the hardware trigger count. Sector erase endurance, available
recovery storage and programming time still limit practical use.

Use a supported board on halted hart 0 with a stable probe serial. Remove
Workbench hardware points and stop capture before starting GDB. For
downloads, select **Allow GDB Flash downloads**. For software breakpoints,
stop that server, leave downloads unchecked and select Auto or Software.
GNU GDB can reject software points locally when the server advertises a
Flash memory map. In breakpoint mode the server omits that map, refuses
vFlash requests and continues to restrict direct memory writes to RAM.

With the matching ELF loaded into GDB and the firmware already on the board,
use `target remote 127.0.0.1:3333`, `break main` and `continue`. Set
`remotetimeout` high enough for all affected sectors. Patches are batched
at continue. Each sector is backed up before erase. The server checks the
original bytes again through the loader and verifies the result through SBA.
At a verified machine-mode EBREAK, the server can keep the patches installed
while stopped. Debugger reads show the original instructions. Raw SBA reads
still see the physical patches. Detach successfully before removing power.

WebUI (WASM), Desktop and GDB use the same Rust RV32 instruction planner.
On continue or a single instruction step it recomputes the result from live
registers, verifies the patched sectors and checks the register writes.
Supported operations include integer arithmetic, branches, multiply/divide,
compressed register operations and catalog-qualified XAndesPerf instructions.
The planner models register results and PC only. It does not advance hardware
performance counters or emit instruction trace. Loads, stores, LR/SC, AMOs,
CSR operations and unknown extensions require restoring the instruction and
stepping on the hart. A lost register write receipt blocks execution to avoid
replaying a partially applied instruction. Inspect register state before
resuming after recovery.

Independent XPI0 and XPI1 points can share a run. Hybrid aliases of one
controller cannot be mixed in one run.

After a lost connection, reconnect in Desktop with the same board profile,
probe and target. Desktop checks the saved modifications and live sectors
before recovery. A changed sector stops recovery. A pending loader operation
with no confirmed completion requires manual inspection of the target and
the backup under the app data directory's `flash-points` folder. Never
resume a potentially partial image. The GNU GDB breakpoint tests use a
simulated NOR target. Hardware validation of downloads does not cover them.
