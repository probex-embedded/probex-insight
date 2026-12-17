# `probex-cli` User Guide

[English](README.md) | [简体中文](README.zh-CN.md) · [← Back to Host Tools](../README.md)

`probex-cli` is the command-line utility for ProbeX. Use it to inspect connected probes, debug **RISC-V and Arm Cortex-M** targets interactively or from scripts, read and write memory or registers, program Flash, benchmark RAM throughput, drain SEGGER RTT logs, clock raw JTAG scans, and drive or sample probe GPIO pins.

You can launch it interactively from a terminal to pick a board and step through commands in one held session, or pass connection flags once for headless automation and CI workflows.

---

## Quick Start: Interactive vs. Automation

### 1. Interactive Mode (Desktop / Bench Work)

Connect your probe to the target board and run:

```sh
probex-cli
```

`probex-cli` guides you through setup and drops into an interactive shell:

1. **Select a probe**: Lists attached ProbeX adapters by product name, serial number, and USB handle. If only one probe is attached, it is selected automatically; with multiple probes, choose by index or handle (or preselect upfront with `--probe`).
2. **Select a target device**: Opens the target picker window so you can search by board name, MCU/SoC part number, or family. Choose **Generic RISC-V** for targets outside the built-in catalog. Click **Cancel** or press `Esc` to return to the shell.
   - **No graphical session**: Falls back to a terminal prompt—type a board name, part number, or `generic` (`q` cancels back to the shell).
3. **Choose transport and clock**: Pick the debug interface (such as JTAG, cJTAG, WCH SDI, or RVSWD) and clock frequency in the terminal to open the session.

If you already know the target board, pass `--device` to skip the search window:

```sh
probex-cli --device hpm5100evk
```

### 2. Non-Interactive / Script Mode (CI, HIL & Automation)

For scripts and automated runners, pass all connection flags alongside `--non-interactive` so no prompt ever blocks execution:

```sh
probex-cli --non-interactive --probe PXLITE-FB71D740 --device hpm5100evk \
  --transport jtag --clock-hz 1000000 --hart 0 regs
```

- **Probe matching**: Passing a full USB serial number to `--probe` survives USB replugs and port changes. If two attached probes share the exact same serial number, `probex-cli` prints their handles and refuses the ambiguous match—select one explicitly via `BUS:ADDR` (e.g. `1:17`).
- Pass `--clock-hz auto` or `0` for automatic selection. WCH uses the interface recommendation.
- **One-shot vs. held session**: A single subcommand opens the session and releases USB on exit. To run multiple commands in the same debug session (keeping breakpoints or stop snapshots intact), pass `run commands.txt` or pipe lines into `shell`.

---

## Global Connection Options

Global options can appear either before or after the subcommand:

| Option | Default | Description |
|---|---|---|
| `--probe <HANDLE>` | `any` | Probe selector: full USB serial number, `BUS:ADDR` handle, or `any` (auto-picks when one probe is connected) |
| `--device <NAME>` | None | Board name or unambiguous catalog part number (e.g. `hpm5100evk`, `STM32F030C6`); also supplies Flash configuration |
| `--transport <WIRE>` | Target/prompt | Physical debug wire: `jtag`, `cjtag`, `wch-sdi`, `wch-rvswd` for RISC-V/WCH (plus `jtag4_wire`, `cjtag2_wire_oscan1`, `wch_sdi`, `wch_rvswd`), and `swd` or `arm-jtag` for Arm Cortex-M |
| `--clock-hz <HZ>` | From configuration | Decimal Hz, `auto` or `0`. Nonzero WCH values must match an advertised rate. |
| `--hart <N>` | `0` | Zero-based hart index on multi-hart RISC-V targets |
| `--ap <N>` | Profile or `0` | Cortex-M MEM-AP index |
| `--bypass-ir-bits <N>` | `0` | With `--transport arm-jtag`, total instruction-register bits of the downstream TAPs placed in BYPASS |
| `--processor <NAME>` | None | Processor name in a multi-core Cortex-M profile, or a core hint for `core-info` without `--device` (e.g. `Cortex-M42`) |
| `--vendor <NAME>` | None | Vendor filter when the bundled Cortex-M catalog has duplicate part names |
| `--dfp <PATH>` | None | Local CMSIS device pack (`.pack` / `.pdsc`) for Cortex-M discovery or flashing |
| `--mode <MODE>` | `direct` | Session mode: `direct` for standard debug commands or `raw` for TAP-level `scan` vectors |
| `--non-interactive` | Off | Disable terminal prompts for automated/headless runs |
| `--daemon <MODE>` | `auto` | `auto`, `required`, `off`, or an explicit `probexd` Unix socket path |
| `--format <FORMAT>` | `text` | `text`, `json`, or `jsonl`; global and accepted before or after the subcommand |
| `--json` | Off | Alias for `--format json`; conflicts with an explicitly supplied `--format` |

---

## Machine-Readable Output

Automation should use `--format json` or `--json`. In these modes `stdout` contains only JSON/JSONL; prompts and progress go to `stderr`.

```sh
probex-cli --non-interactive --format json devices
probex-cli core-info --json
probex-cli --non-interactive --format jsonl rtt read 0 --bytes 128
```

Successful JSON commands use:

```json
{"schema_version":1,"ok":true,"command":"devices","data":{"output":"..."}}
```

Failures preserve the documented exit code and use:

```json
{"schema_version":1,"ok":false,"command":"read","error":{"code":"usage","exit_code":1,"message":"...","hint":null}}
```

`--format jsonl` emits line-delimited events and always ends with one `result` event, or one terminal `error` event.

### Daemon Selection

`--daemon auto|required|off|<path>` controls `probexd` discovery. `auto` never starts a daemon; `required` and explicit paths fail with exit code `2` instead of falling back to in-process USB.
Run `probex-cli --daemon required sessions --json` to inspect control and observation leases. Add `--observe` to `status`, `read` or `regs` to join an existing compatible RISC-V session without requesting control. [Linux](../docs/Linux-Daemon.md)

---

## WCH on ProbeX PLUS

For `--device ch32x315 --transport wch-sdi`, the interactive clock menu lists the intersection of the PLUS references and verified CH32X315 identification rates of 5, 6, 7, 8, 9 and 10 MHz. Use `--clock-hz 8000000` to select 8 MHz directly. Generic probe capability queries still report all hardware references.

Set `PROBE` to the PLUS handle from `probes`. Use `probe-info` for both complete clock tables and recommendations. Auto prefers 8 MHz SDI or 30 MHz RVSWD. Read `data.clock_hz` and `data.wch` from `connect`. A fixed 29 MHz RVSWD request fails. Choose 25 or 30 MHz instead.

```sh
probex-cli --probe "$PROBE" --json probe-info
probex-cli --probe "$PROBE" --device ch32x315 --transport wch-rvswd --clock-hz auto --json connect
```

## WCH on HSLink Pro

Connect the CH32X315 using the HSLink Pro wiring guide. Set `PROBEX_SERIAL` to your probe's USB serial number and start at 100 kHz to check the connection with either interface.

```sh
probex-cli --probe "$PROBEX_SERIAL" --device ch32x315 --non-interactive \
  --transport wch-sdi --clock-hz 100000 regs pc
probex-cli --probe "$PROBEX_SERIAL" --device ch32x315 --non-interactive \
  --transport wch-rvswd --clock-hz 100000 regs pc
```

## Arm Cortex-M Debugging & Flashing

Pass `--transport swd` (or `--transport arm-jtag` on JTAG-capable parts) to inspect, debug, and flash Cortex-M devices:

```sh
# Probe core architecture, revision, MPU regions, and breakpoint/watchpoint slots
probex-cli --probe PXLITE-FB71D740 --transport swd --clock-hz 1000000 core-info
probex-cli --probe PXLITE-FB71D740 --transport swd --clock-hz 100000 --ap 1 core-info
probex-cli --probe PXLITE-FB71D740 --transport arm-jtag --bypass-ir-bits 18 --clock-hz 20000000 --ap 2 core-info

# Validate image and Flash layout without erasing or writing
probex-cli --probe PXLITE-FB71D740 --transport swd --device STM32F030C6 flash app.hex --dry-run

# Program ELF / HEX / BIN and verify automatically
probex-cli --probe PXLITE-FB71D740 --transport swd --device STM32F030C6 flash app.elf
```

- **Supported one-shot debug commands**: `status`, `halt`, `resume`, `step`, `regs`, `regs-write`, `read`, and `write` (memory addresses and lengths must be 4-byte aligned), plus `devices` (optionally scoped by `--dfp`).
- **Hardware points**: In `shell` or `run`, use `break <addr>`, `breaks`, and `unbreak <addr>` for FPB breakpoints. Use `watch set <addr> --access read --length 4`, `watch list`, `watch clear <addr>`, and `watch caps` for DWT watchpoints. The watched range must have a power-of-two length and start at an address aligned to that length. Use `resume` and `wait-stop --timeout-ms 1000` to wait for a hit. The session clears its points on `disconnect`, `quit`, EOF, or a script error.
- **SEGGER RTT**: Pass `--rtt-control-addr <hex>` when the control block address is known. In a shell or script, `rtt scan <start-hex> <length-decimal>` remembers the discovered address for the session. Use `rtt channels`, `rtt status 0`, `rtt read 0 --bytes 256`, and `rtt write 0 <data> --hex` for channel inspection and transfers. Omit `--hex` to send UTF-8 text.
- **`core-info` capabilities**: Reports core architecture, revision, MPU region count, and hardware breakpoint/watchpoint slot counts on the selected AP (`*_slots` for hardware totals, `*_slots_available` for unconfigured slots, and `null` when undetermined). Reading DWT comparator settings may clear a latched match flag. Without a device profile, `--processor Cortex-M42` supplies a core name hint while keeping the measured `CPUID` and marking the name as profile-supplied.
- See [Cortex-M core information](docs/cortex-m-core-info.md) for architecture rules, supported core IDs, and register visibility limits.
- **Flashing**: `.elf` and `.hex` images carry their own load addresses; raw `.bin` files accept `--base`. Use `--flash-bank` to select a specific Flash bank. Cortex-M programming always verifies written bytes.

---

## Command Reference

> **Input formats**: Addresses, register values, hex byte strings, and JTAG scan vectors are **hexadecimal** (with an optional `0x` prefix). Byte lengths, step counts, RTT channel numbers, GPIO instance indices, benchmark runs, and clocks (in Hz) are **decimal**.
>
> Run `probex-cli help <command>` in your terminal—or `help`, `help <command>`, or `<command> --help` inside the shell—for exact argument help at any time.

### 1. Probe Discovery & Session Status

| Command | Behavior |
|---|---|
| `probes` | List connected ProbeX adapters with product name, serial number, and USB `BUS:ADDR` handle |
| `probe-info` | Print JSON describing probe identity, advertised debug interfaces and supported clocks, firmware/hardware version, debug port state, VTref/IO voltage, and USB diagnostics. Works both standalone and mid-session; fields the probe cannot report appear under `query_errors` |
| `devices` | List target boards, part numbers, hart counts, and supported debug interfaces in the catalog |
| `connect` | Re-run interactive probe/target setup from the shell (retains your previously chosen board as default if an earlier probe check failed) |
| `status` | Show current session and target halt/run status |
| `disconnect` | Release the currently held debug session so you can `connect` to another target |

Inspect a probe from another terminal without attaching to a target chip:

```sh
probex-cli --probe 1:17 probe-info
```

---

### 2. Registers & Memory

```sh
# Read default snapshot: x0–x31 (with ABI names), pc, and mstatus
probex-cli --non-interactive --device hpm5100evk regs

# Read specific registers by ABI or architectural name
probex-cli --non-interactive --device hpm5100evk regs a0 pc x10

# Write a batch of RV32 registers in hex
probex-cli --non-interactive --device hpm5100evk regs-write a0=0x12 pc=0x2000

# Read 16 bytes from 0x200000
probex-cli --non-interactive --device hpm5100evk read 0x200000 16

# Write hex bytes in the given order (whitespace, :, ,, -, or _ separators optional)
probex-cli --non-interactive --device hpm5100evk write 0x200000 deadbeef
probex-cli --non-interactive --device hpm5100evk write 0x200000 "de:ad:be:ef"
```

---

### 3. Run Control, Stop Snapshots, Breakpoints & Watchpoints

| Command | Usage & Behavior |
|---|---|
| `halt` | Halt the selected hart |
| `step [N]` | Single-step `N` instructions (`1` by default) |
| `resume [--if-stop ID]` | Resume target execution; with `--if-stop <ID>`, resumes only if the session's latest stop ID matches, preventing accidental resumes past a newer stop |
| `stop-snapshot` | Show the latest stop event cached in this session along with its session-local ID and stop evidence |
| `reset --kind <KIND> [--halt]` | Reset the target using `ndm` (default), `hart`, `tap`, or `soft`; pass `--halt` to keep the target halted out of reset |
| `break <ADDR> [--hw]` | Set a breakpoint (software `ebreak` patch by default, or hardware trigger with `--hw`). Retain breakpoints across commands via `shell` or `run` |
| `unbreak <ADDR>` | Remove the breakpoint at `<ADDR>` |
| `breaks` | List breakpoints installed in the current session |

#### CPU Data Watchpoints

For CH32X315 over SDI or RVSWD, run `core-info --json` and inspect `data.hardware_triggers.wch_core`. Only the tested combination of chip ID `0x31500010`, `marchid` `0xDC68D866` and `mimpid` `0xDC688003` uses four execution breakpoint slots and zero data watchpoint slots. Load and store enables read back on this revision, but SRAM accesses failed to halt the core. Other revisions retain normal probing.

For `--device ch32v407vet6`, the tested IDs are `0x46700010`, `0xDC68D876` and `0xDC688003`. Execution breakpoints and read, write and access watchpoints share four slots. For user-mode trigger stops the GDB server reports a watch address only when the PC, instruction, access and trigger ownership identify a unique match.

On WCH SDI or RVSWD inspect `probe_native_operations` with `core-info --json`. The tested CH32X315 and CH32V407 revisions both returned `cmderr=2` for standard Quick Access (`cmdtype=1`) over both links. The `abstract` memory path uses Access Memory (`cmdtype=2`).

Watchpoints are session-scoped (`shell` or `run`). **Halt the target (`halt`) before running `watch caps` for the first time:**

```text
halt
watch caps
watch set 0x20001000 --access write --length 4
watch set 0x20001000 --access access --length 4 --access-size 4 --value 0x12345678
watch list
watch clear 0x20001000
```

- `--access`: Trigger condition—`read`, `write` (default), or `access` (read or write).
- `--length`: Watched address span in decimal bytes (default `1`).
- `--access-size`: CPU access width filter (`0` = any width, or `1`, `2`, `4`, `8` subject to target comparator support).
- `--value` / `--value-mask`: Optional hex data-value comparison. Supplying `--value` without `--value-mask` requires an exact match across all bits; `--value-mask` masks ignored bits.

---

### 4. Flash Programming (`flash`)

For CH32V407VET6 and CH32X315, select WCH SDI or RVSWD and specify the code flash address with `flash app.bin --base <address>`. Programming erases affected sectors and verifies by default. On CH32V407VET6, `0x0007F000` and `0x0807F000` refer to the same location.

`flash` erases affected sectors, writes firmware, and verifies written bytes using the Flash configuration for `--device` (or `--board`):

```sh
# RISC-V / HPMicro target (raw .bin image)
probex-cli --non-interactive --probe PXLITE-FB71D740 --device hpm5100evk \
  flash build/app.bin --base 0x80000000

# Arm Cortex-M target (supports .elf / .hex / .bin directly)
probex-cli --probe PXLITE-FB71D740 --transport swd --device STM32F030C6 flash app.elf
```

- **Image formats**: RISC-V HPM targets take **raw binaries (`.bin`)** (convert `.elf` files first); Cortex-M targets (`--transport swd` / `arm-jtag`) accept `.elf`, `.hex`, and `.bin` natively.
- `--base`: Hex start address for raw binaries (defaults to `0x80000000` on RISC-V).
- `--flash-bank <ADDR>` (Cortex-M): Select a Flash bank by hex start address.
- `--dry-run` (Cortex-M): Validate the image against target Flash geometry without erasing or writing.
- `--no-verify` (RISC-V): Skip read-back verification (Cortex-M programming always verifies).
- `--board <NAME>` (RISC-V): Supply the target board profile when `--device` is omitted.

---

### 5. RAM Throughput Benchmark (`ram-speed`)

Measure sustained read and write speed against a dedicated scratch RAM buffer on the target:

```sh
probex-cli --non-interactive --probe "$PROBEX_SERIAL" --device hpm5100evk \
  ram-speed "$SCRATCH_RAM_ADDR" 4096 --method sba --runs 3
```

- Choose `--method auto` to use the same firmware selection as ordinary memory reads and writes. To force a supported path, specify `sba`, `progbuf` or `abstract`. The option is required.
- On WCH, `auto` can still use the program buffer. Aligned RAM transfers use 4-byte accesses in auto mode. Forced `progbuf` uses 1-byte accesses when the probe does not advertise word access. This can affect throughput.
- **Alignment & size**: Word-aligned hex address (`% 4 == 0`) and `256`–`65536` bytes in multiples of `4`.
- `--runs`: Passes per direction (`1`–`20`, default `1`).
- **Safety behavior**: Halts the target hart, backs up the scratch range, verifies test writes, and restores and re-checks the original RAM contents (returning a nonzero exit code if restoration verification fails). Reported `B/s` numbers exclude backup and restore time. Always target a dedicated scratch RAM region.

---

<a id="primitive-read"></a>

### Batching JTAG and cJTAG primitive reads (`primitive-read`)

Use direct USB. The first command reads debug module and hart status. The second requires an already halted RV32 hart. Neither command halts or resumes the hart automatically.

```sh
probex-cli --daemon off --probe "$PROBEX_SERIAL" --device hpm5100evk --transport jtag --clock-hz 50000000 --json primitive-read dmstatus hart
probex-cli --daemon off --probe "$PROBEX_SERIAL" --device hpm5100evk --transport jtag --clock-hz 50000000 --json primitive-read dpc gpr16 --repeat 8
probex-cli --daemon off --probe "$PROBEX_SERIAL" --device hpm5100evk --transport cjtag --clock-hz 30000000 --json primitive-read dmstatus hart --repeat 8
```

The supported reads are `dmcontrol`, `dmstatus`, `hart`, `dpc`, `dcsr` and `gpr16`. The last three require a halted RV32 hart. Each `gpr16` returns sixteen 32-bit values in x0 through x15 order. Like a scalar hart status query, `hart` can acknowledge a pending reset.

`--repeat` repeats the whole list, up to 4096 requests in total. Results are ordered but independent. A window can finish executing after one request fails. JSON `data.results` holds all results. The `elapsed_ns` and `requests_s` fields measure the batch exchange, excluding session setup, preflight checks and output formatting. Each `gpr16` counts as one request.

---

### Periodic word capture (`periodic-dump`)

Capture one aligned 32-bit RISC-V RAM word over direct USB. Replace the HPM5100EVK test address with safe readable RAM on your target. Sustained 500 kHz requires a compatible probe image and target.

```sh
probex-cli --daemon off --probe "$PROBEX_SERIAL" --transport jtag --clock-hz 50000000 \
  --format json periodic-dump 0x011b0080 --period-us 2 --samples 0 \
  --cancel-after 67000000 --output rx.bin
```

- `--samples 0` sends one continuous request. Press Ctrl+C or use `--cancel-after N` to request cancellation after at least N samples. The CLI accepts in-flight packets and checks the receipt, so the final count can be higher. For exactly N samples use `--samples N` without `--cancel-after`.
- The output must be a new file. USB queues 64 asynchronous IN transfers. A separate disk writer buffers up to 1,024 packets. A full writer queue cancels capture and fails the command. Probe overflow preserves the valid prefix and the `0x0C` receipt and exits with an error.
- The binary file stores complete ProbeX replies in receive order. Each has an 8-byte wire header. Successful `0x2D` packets carry a 20-byte sampling header followed by little-endian u64 cycle timestamps paired with u32 values. The cancellation receipt is `0x16`. Allow about 6.02 MB/s at 500 kHz.
- `samples_per_second` measures from request to terminal receipt. `including_flush_ns` also includes draining the writer and flushing file buffers. Check `late_frames` and timestamps to assess timing.

---

### 6. SEGGER RTT

Inspect channel status or drain buffered target output from up-channels `0`–`15`:

```sh
probex-cli --non-interactive --device hpm5100evk rtt status 0
probex-cli --non-interactive --device hpm5100evk rtt read 0 --bytes 128
```

- `--bytes` defaults to `256` and bounds the maximum number of buffered bytes consumed in one call.

---

### 7. Raw JTAG and cJTAG scans (`scan`, `scan-batch`)

Start with `--mode raw` to clock 1–64 raw JTAG cycles directly onto TMS/TDI without RISC-V target attachment:

```sh
probex-cli --non-interactive --mode raw --transport jtag --clock-hz 10000000 scan 8 01 ff
```

- Syntax: `scan <bits(1..64)> <tms-hex> <tdi-hex>`
- Both outgoing TMS/TDI vectors and returned TDO bits are **LSB-first**.

`scan-batch` joins `BITS:TMS:TDI` vectors. Use decimal lengths totalling at most 32,704 cycles and hexadecimal TMS and TDI values. Short values are zero-extended. The CLI inserts no clocks, resets or padding between vectors. Only combine scans when later vectors are independent of earlier replies.

Opening a raw cJTAG session activates OScan1 once and leaves the TAP in Idle. This example selects BYPASS on a single HPM5100 and clocks a 65-cycle scan.

```sh
probex-cli --daemon off --probe "$PROBEX_SERIAL" --mode raw --transport cjtag --clock-hz 30000000 --json scan-batch 11:303:1f0 65:c000000000000001:12345678
```

JSON `data.tdo` contains one hex string per vector in input order. `elapsed_ns` covers runtime dispatch, packing, USB exchange and probe execution. It excludes session setup, OScan1 activation, result splitting and printing.

---

### 8. Probe GPIO / PIN Control & Capture

`gpio` runs over the probe's separate control session—no target debug attachment required. Firmware enforces timed operations and automatically releases every selected pin when the command exits:

```sh
# 1. Inspect numbered single-pin GPIO instances advertised by the probe
probex-cli gpio capabilities

# 2. Sample multiple pins in one transaction (repeat --instance)
probex-cli gpio read --instance 0 --instance 1 --bias pull-up

# 3. Drive a 40 ms high pulse (supports --open-drain) and auto-release
probex-cli gpio pulse --instance 0 --level 1 --duration-us 40000

# 4. Capture rising/falling edges over a 500 ms window with 50 us debounce
probex-cli gpio capture --instance 1 --edge both --duration-us 500000 --debounce-us 50
```

All `gpio` subcommands print JSON containing per-instance identifiers, actual sampled pin levels, probe clock ticks, and operation receipts (if the probe refuses an action or cleanup fails, the receipt is still printed and the command exits with refusal code `3`).

---

## RISC-V stop context

In a held `shell` or `run` session with a breakpoint set, use

```text
resume
wait-stop --timeout-ms 3000 --context breakpoint --elf app.elf --max-frames 8
```

`halt`, `step`, `wait-stop` and `stop-snapshot` accept `--context brief|fault|breakpoint`. Brief and fault contexts read register batches. Breakpoint context can reuse the register snapshot from the DM wait on the selected RV32 hart over JTAG or cJTAG. A hart switch requires a separate selection. A plain `stop-snapshot` shows the recorded event.

`--elf` implies breakpoint context and uses the matching RV32 image for source locations and stack unwinding. `--max-frames` counts the stopped frame (1–9, default 8). Unwinding stops when the next frame needs data outside the captured stack pairs. If context collection fails after a halt or step, inspect the stop before issuing another control command.

## Interactive Shell & Batch Scripts (`shell` / `run`)

When an operation spans multiple steps in one held session (for instance: `halt`, `break` / `watch set`, `resume`, `stop-snapshot`), run a script file via `run` or pipe commands into `shell`:

```text
# demo.probex — install a hardware breakpoint and inspect state in one session
halt
break 0x80000400 --hw
resume
stop-snapshot
step 2
regs a0 pc
```

```sh
probex-cli --non-interactive --device hpm5100evk run demo.probex
```

- JSON and JSONL modes skip interactive prompts. `probex-cli probes --json` exposes the inventory in `data.probes` and retains `data.output`.
- Scripts accept UTF-8 with an optional BOM and CRLF. Double-quote paths containing spaces or `#`. Backslashes remain literal. Outside quotes, `#` starts a comment.
- **Built-in shell commands**: `help`, `help <command>`, `disconnect`, `quit`, `exit`, or `Ctrl-D`.
- **Error handling**:
  - In an **interactive** terminal shell, individual failures print an error and keep the session open for your next command.
  - **`run <file>` and non-interactive `shell`** exit immediately on the first failing command with its corresponding exit code.

---

## Exit Codes & Troubleshooting

Command output is written to **stdout** and diagnostics/errors go to **stderr**, with coarse exit codes designed for scripts:

| Exit Code | Meaning | Typical Cause |
|---|---|---|
| `0` | Success | Command completed normally |
| `1` | Usage / input error | Invalid address, size, flag, or file argument |
| `2` | Runtime communication failure / timeout | USB transfer timeout or runtime communication error |
| `3` | Operation refused | Target not halted, comparator limit hit, flash verification failed, or GPIO action refused |
| `4` | Probe / session unavailable | Probe disconnected, claimed by another process, or ambiguous duplicate serial numbers |

### Quick Troubleshooting

- **USB interface busy / probe claimed**: Close or disconnect ProbeX Desktop, `probex-gdbserver`, `probex-mcp`, or any other CLI instance holding the same probe before retrying.
- **Named floating-point register or CSR fails**: Not every target core exposes every optional CSR or FPU register. Run bare `regs` to verify the default register set first, then query individual implemented registers.
- **`watch caps` fails**: Halt the target (`halt`) before querying watchpoint comparator capabilities for the first time.
- **Duplicate serial number error**: Unplug duplicate probes or run `probex-cli probes` and pass the exact `--probe BUS:ADDR` handle.

### RTT alongside a strict SWD capture

Use `rtt capture --address <word-address> --period-us <period> --samples <count> --channel <up-channel>`
with `--transport swd --clock-hz 30000000 --ap <ap> --rtt-control-addr <control-block>`.
On supported FGPIO firmware, periods of 33–100 µs allow interleaved RTT reads from the same session.
Use at least 405 samples and a four-byte-aligned address. Periods outside that range return `BUSY`.
The JSON result includes sample timing, raw RTT bytes, and the number of bytes received before the capture's terminal frame.
