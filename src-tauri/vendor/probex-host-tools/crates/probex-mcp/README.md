# `probex-mcp` User Guide

[English](README.md) | [简体中文](README.zh-CN.md) · [← Host Tools](../../README.md)

`probex-mcp` is a Model Context Protocol (`MCP`, stdio or Streamable HTTP JSON-RPC 2.0) server that connects AI coding agents—such as Claude Code, Cursor, Antigravity, and Codex—directly to ProbeX hardware for Arm, RISC-V, WCH, FPGA, SPI, and GPIO debugging, programming, SEGGER RTT streaming, and real-time variable monitoring.

---

## Client Configuration (Claude Code / Cursor / Antigravity / Codex)

Run `probex-mcp --print-config --readonly --daemon off` in your project directory to print an stdio `mcpServers` entry with absolute executable and project paths. Supply absolute paths for custom `--allow-artifact-root` options. Printing the entry opens no USB devices and changes no configuration files. For [Linux session sharing](../../docs/Linux-Daemon.md), select `--daemon required` and pass `"lease":"observe"` to `probex_session_open` to join a live RISC-V session.

Add `probex` to your client's MCP server configuration:

```json
{
  "mcpServers": {
    "probex": {
      "command": "/path/to/probex-mcp",
      "args": ["--probe", "any"]
    }
  }
}
```

- **Standalone build**: `default` features are minimal for library embedding; build standalone deployments with `cargo build -p probex-mcp --features cortex-m-bundled,http`.
- **Selecting a probe**: `--probe` defaults to `any` (auto-picks when one probe is connected). With multiple probes attached, pass a full USB serial number or `BUS:ADDR` handle (such as `"1:17"`) in `--probe` or in per-tool `probe` arguments. Serial selectors resolve against the live USB inventory after replugs.
- **Toolset selection**: `--toolset full|core|debug` sets the initial exposed tools (`full`: all 29 tools; `core`: 26 tools omitting low-level `probex_jtag_raw`/`probex_cjtag_oscan1`/`probex_riscv_dmi`; `debug`: 19 core debug/flash/RTT/symbol/fault/SVD/periodic tools to reduce schema tokens). Unless `--lock-toolset` is set, `probex_session_manage(action="set_toolset")` can switch toolsets dynamically (even under `--readonly`, emitting `notifications/tools/list_changed`) and opening a `raw` session unlocks raw link tools automatically (`core` stays capped against escalating to `full`). Calling unknown or toolset-disabled tools returns JSON-RPC `-32602`.
- **Daemon & artifact sandbox**: `--daemon auto|required|off|<path>` selects `probexd`; `auto` never starts a daemon. Local `--readonly`, power, bootloader, erase-chip, flash-range, and `--allow-artifact-root` flags can only tighten the policy. Canonicalized `--allow-artifact-root` checks confine firmware images, ELF/SVD artifacts, memory read/write files, RTT payloads/exports, periodic dumps, SPI captures, and view presets/recordings/ELFs.
- **Streamable HTTP**: build with `--features http` and use `--transport http --bind 127.0.0.1 --port 8765`; HTTP authenticates Bearer tokens and enforces loopback `Origin` / unauthenticated loopback `Host` checks (DNS-rebinding defense) before method/path routing, echoes `MCP-Protocol-Version`, issues and validates `Mcp-Session-Id` (`DELETE /mcp` terminates active sessions with `204` and invalidates the ID), handles `notifications/cancelled` out-of-band (`202`) during blocking tool calls, and requires `--auth-token` when binding non-loopback addresses.
- **Library embedding**: `probex-mcp` exports `McpServer`, `McpPolicy`, `ApprovalHook` and `AuditEvent` for Desktop or other native hosts.

---

## Capabilities & Agent-Friendly Design

- **Unified multi-architecture workflow**:
  - **Arm Cortex-M** (`arm_swd`, `arm_jtag`): DP/AP access, multi-AP (`MEM-AP`) selection, automatic debug power-up and `nRESET`, batched core/FPU snapshots, pipelined memory transfers, FPB hardware breakpoints, DWT data watchpoints, SEGGER RTT (with background drain), and timed periodic sampling.
  - **RISC-V & WCH** (`jtag`, `cjtag` OScan1, `wch_sdi`, `wch_rvswd`): multi-hart control, flexible memory access paths (`auto`, `sba`, `progbuf`, `abstract`, `exact`), GPR/FPU/CSR batches, software/hardware/Flash breakpoints, data watchpoints, HPMicro XPI Flash programming, SEGGER RTT, and firmware-timed region sampling; includes trigger attribution and single-step-past support on compatible RV32 targets.
  - **Raw link scanning & peripheral fixtures**: `raw` sessions for FPGAs and custom TAP chains (raw TDI/TMS scans and JEDEC IDCODE discovery), plus probe-side **SPI** and **GPIO/PIN** testing.
- **29 consolidated tools with full `outputSchema` and `annotations`**: every tool declares MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`) and a typed JSON `outputSchema` matching its `structuredContent` payload.
- **Implicit active session**: omit `session_id` whenever a single debug session is open.
- **Flexible integer parsing**: addresses, masks, and register values accept both decimal integers and `"0x..."` hex strings.
- **Context-window protection**: large memory reads and high-rate captures support compact word arrays, truncated previews, or direct `output_file` binary/CSV/JSONL export.
- **Structured actionable errors**: runtime/firmware refusals return `{ code, message, hint }` explaining next steps (for example, halting before core-only access or checking `VTref` on a safety interlock).

---

## Tool Catalog (29 Tools)

| Tool | Role |
|---|---|
| `probex_probe_discover` | Read-only probe enumeration, capabilities, firmware build info, USB diagnostics, and VTref/IO telemetry |
| `probex_probe_power_set` | High-risk target voltage control; requires explicit policy opt-in or foreground approval |
| `probex_probe_bootloader` | High-risk probe bootloader entry; requires explicit policy opt-in or foreground approval |
| `probex_session_open` | Open `riscv`, `arm_swd`, `arm_jtag`, or `raw` (pins-only JTAG/cJTAG) sessions |
| `probex_session_manage` | Query session status and pending stop events, decode capability masks, `reset_session`, `select_hart`, `probe_frames`, or `close` |
| `probex_core_control` | Run control (`halt`, `step`, `resume`, resets), `wait_stop`, `stop_snapshot`, and target capability queries (`capabilities`, `native_caps`) |
| `probex_register_dump` | Fast batched GPR, core, FPU, and CSR register snapshots |
| `probex_register_batch` | Ordered batched reads and writes across GPR, CSR, ARM Core, and ARM DAP registers |
| `probex_memory_read` | Multi-path memory reads (`auto`, `sba`, `progbuf`, `abstract`, `code`, `flash`, `exact`, scattered SBA reads, ARM MEM-AP) + file export |
| `probex_memory_write` | Multi-path memory writes from hex, Base64, UTF-8, or local file |
| `probex_breakpoints` | Manage hardware breakpoints and data watchpoints on RISC-V and native Cortex-M (clear using the returned `point_id`; RISC-V also supports software and Flash breakpoints) |
| `probex_flash` | HPMicro XPI and Cortex-M `geometry`, `sfdp`, `read`, `checksums`, `verify_blank`, `erase_*`, and chunked `program` with cancellation and optional post-flash RTT capture |
| `probex_rtt` | RISC-V and Arm SEGGER RTT `scan`, `channels`, `read`, `write`, and bounded `wait_for_pattern` |
| `probex_symbols_load` | Bind per-core ELF/SVD context, cache `_SEGGER_RTT`, and synchronize symbol context with `probexd` |
| `probex_symbol_inspect` | Decode variables, struct members, arrays, and bitfields through non-intrusive SBA/MEM-AP reads |
| `probex_diagnose_fault` | Architecture-aware Cortex-M/RISC-V fault-register decoding and strict DWARF unwind confidence |
| `probex_peripheral_read` | SVD-aware register reads with `readAction` side-effect protection |
| `probex_peripheral_write` | SVD-aware raw/RMW writes with field access checks and W1C/W0C sticky-bit protection |
| `probex_monitor` | Unified Arm/RISC-V SEGGER RTT background drain with per-consumer byte cursors over the host ring cache ([details](docs/monitor-and-debug-interface.zh-CN.md)) |
| `probex_cpu_trace` | Decode fixed 32-byte ProbeX CPU trace records into task-switch/ISR/ready/blocked/marker events, with sequence-gap, duplicate, malformed-frame and resynchronization statistics |
| `probex_cpu_monitor` | Consume ProbeX CPU trace and auto-detected SystemView fixed/variable records from an RTT channel, aggregate CPU/ISR/task utilization, optionally merge a `probex_cpu_stats_t` snapshot for stack/heap/ISR latency, and publish a CPU Resource `ViewBatch` to `probexd`/Desktop |
| `probex_view` | Composable monitoring panels binding Arm ELF variables to live instruments and charts with saved layouts and offline playback. Use `period_us: 0` with `strict: false` for free-running capture within each window. Install Pillow in the viewer's Python environment to antialias plots. [View spec v1](docs/view-v1.zh-CN.md) |
| `probex_periodic_dump` | Firmware-timed multi-region sampling and CSV/JSONL export. Set `strict: true` with a positive `period_us` to verify sequence and cadence across frames on RISC-V, Arm SWD and Lite Arm JTAG. |
| `probex_ram_speed_test` | Benchmarks reads and writes in scratch RAM, then restores and verifies the original contents. Returns the requested `path` (`auto` by default, or `progbuf`, `abstract`, `sba`). |
| `probex_jtag_raw` | Raw JTAG/cJTAG `info`, arbitrary-length `execute`, multi-segment `sequence`, and `tap_reset_idcode` |
| `probex_cjtag_oscan1` | IEEE 1149.7 `escape`, `set_format_oscan1`, `zero_bit_scans`, and `activate_oscan1` |
| `probex_riscv_dmi` | Low-level RISC-V `dmi_read`/`dmi_write`, `dm_info`, `target_setup`, and WCH Direct register access |
| `probex_spi` | Query SPI capabilities, run DMA transfers, hold CS# across steps, perform phased multi-lane flash commands, or toggle config pins |
| `probex_gpio` | Enumerate single-pin GPIO instances, open leases, and read levels or execute timed pin sequences |

---

## Built-in MCP Resources

MCP clients supporting resources can read the 6 static resource URIs directly via `resources/list` (plus live `probex://view/<id>` entries emitted dynamically while views are open), or discover the parameterized `probex://view/{id}` URI template via `resources/templates/list`:

| Resource / Template URI | Kind | Contents |
|---|---|---|
| `probex://probes` | Resource | Attached ProbeX probes and handles |
| `probex://boards` | Resource | Shared RISC-V target board catalog and interface profiles |
| `probex://session/state` | Resource | Live target connection and execution state of the active session |
| `probex://session/capabilities` | Resource | Supported transports, breakpoints, sampling, and memory capabilities |
| `probex://target/description` | Resource | Discovered cores, APs, register groups, and Flash info |
| `probex://rtt/channels` | Resource | Discovered SEGGER RTT up/down channels |
| `probex://view/{id}` | Template (`resources/templates/list`) | Read-only statistics for a native view (open views appear as `probex://view/<id>` in `resources/list`) |

---

## Key Workflows

### 1. Probe Discovery & Capability Check

- Read `probex://boards` to select a board profile, and call `probex_probe_discover` with `status` (identity, firmware, supported transports/clocks, VTref, USB stats) or `capabilities` (`capabilities.native_debug` lists `cortex_m` and `rv32` accelerated operations even before attaching to a target; omitted on older probe firmware).
- If this server already holds a probe, pass `session_id` instead of `probe` when checking status.

### 2. Arm Cortex-M Debugging

Both architectures support `probex_core_control` with `native_caps` (see `common_operations` and `extension_operations`) and `operation_result`. Supply the mutation `token` on Cortex-M. RV32 can omit it to query the latest native mutation if it belongs to the selected hart. Lookup never repeats the command. Use `if_stop_id` with `resume` or `step`. RV32 checks the current stop in the runtime, while native Cortex-M checks it in firmware.

The `transports` field in `native_caps` lists the active session transport. On older Cortex-M probes without a native catalog, the list is empty and the Arm command still supplies operation limits.

RV32 keeps the raw `detail` bytes. Known installation receipts include `first_slot` and `slots` with before/after trigger values. Step-past receipts include `slot`, `progress` and `registers_valid`. Only valid snapshots include `dpc`, `dcsr` and `dcsr_cause`.

RV32 filters the probe directory by the active transport and its capability mask. Unreported limits are null.

Use `list_bp` and `list_wp` to find handles. On Cortex-M, clear by `point_id` or by an address unique to the selected AP and point type. Reset invalidates the affected ledger. A failed point command sets `isError` and includes its receipt. Remove entries marked `cleanup_required` by ID before retrying.

Use `context="brief"` for key registers. On supported cores, `context="fault"` captures core and SCB registers in one engine turn. A changed stop or failed read returns the control receipt and `context_error` without a partial context.

- Open an `arm_swd` or `arm_jtag` session via `probex_session_open`, query `native_caps` on `probex_core_control`, and set `ap` to select a MEM-AP (for example, AP 1 for M0+ and AP 2 for M4 on dual-core PSoC 6).
- With native Cortex-M firmware, add `"context":"core"` to `halt`, a single `step`, `stop_snapshot`, `wait_stop` or `resume`. When the core stops, `result.context` contains the AP, stop ID and 20 hex registers (r0–r12, sp, lr, pc, xpsr, msp, psp and special). For example, send `{"action":"resume","ap":2,"if_stop_id":41,"context":"core"}` using the actual current stop ID. An immediate breakpoint can return the registers in this call. If the core is still running, send `{"action":"wait_stop","ap":2,"after_stop_id":41,"context":"core"}`. A timeout or stale ID returns no register context. If `context_error` appears, keep the control receipt and retry only the read. Use a matching probexd build for daemon sessions.
- **Stop-ID safety guard**: `stop_snapshot` returns the AP's CPUID, stop ID, PC, DHCSR, and DFSR. Pass `if_stop_id` on `resume`, `step`, `register_dump`, and `arm_core` batches, and use `wait_stop` with `after_stop_id` (default 1000 ms, max 5000 ms) so a new asynchronous stop is never resumed accidentally.
- **High-speed reads & monitoring**: Pass `path="exact"` with a `reads` array to `probex_memory_read` for ordered sparse MEM-AP reads; set `strict: true` on `probex_periodic_dump` for strict-period multi-frame captures; or stream Arm RTT continuously via `probex_monitor` and `probex_view`.

### 3. RISC-V & WCH Debugging

1. Call `probex_probe_discover` with `{"action":"capabilities"}`. Check `capabilities.wch_sdi.reference_clocks_hz`, `wch_rvswd.clocks_hz` and each `recommended_hz`. Include `session_id` for an open session.
2. Pass `{"board":"CH32X315","transport":"wch_rvswd","clock_hz":"auto"}` to `probex_session_open`. This board defaults to SDI if transport is omitted. Zero also means Auto. Fixed rates must be listed. Check `opened.clock_hz`, `opened.wch.chip_id` and `opened.wch.sdi_handoff_hz`.
3. When authorized to halt, call `probex_core_control` with `{"action":"halt","context":"debug"}` for a 16-register batch. For an existing stop use `probex_register_dump` with `group="debug"`. Read contiguous SRAM with `probex_memory_read`, `path="auto"` and `format="base64"`. RVSWD can use 12 KiB chunks for firmware batches and queued reads.
4. Guard follow-up actions with `if_stop_id`. Resume as appropriate and call `probex_session_manage` with `action="close"`. After a handoff or recovery error check wiring, identity and state before retrying any write.

In a CH32V407VET6 or CH32X315 WCH SDI or RVSWD session, call `probex_flash` with `action="program"`, a `board` such as `ch32v407vet6`, an explicit `address` and raw binary data. Programming erases affected sectors and verifies by default. On CH32V407VET6, `0x0007F000` and `0x0807F000` refer to the same location.

WCH interface information lists vector reads, stop snapshots, pointer walks and wait-with-snapshot support under `rv32_capture`. Use `trigger_candidates` at a trigger stop or `step_past_owned` for a single session-owned execution breakpoint. Both require the current `if_stop_id`. Both software and hardware breakpoints return `point_id`.

Pass `context` to `probex_core_control` with `halt`, `step`, `wait_stop` or `stop_snapshot`. Omit it to keep the original response. For example, wait for a new stop and read the trap registers in one call.

```json
{"action":"wait_stop","after_stop_id":7,"timeout_ms":1000,"context":"fault"}
```

- `brief` reads PC, SP, RA, a0 and a1. `fault` reads PC, SP, RA, dcsr, mstatus, mepc, mcause and mtval. Trap CSRs can retain earlier events. Check the stop reason before interpreting them.
- `result.context` includes hart, stop_id and hexadecimal registers. The runtime reads one XLEN-wide batch and rechecks the observed stop. A baseline without a stop ID cannot identify a stop. A timed-out wait skips the read.
- On `result.context_error`, keep the control receipt and check `stop_snapshot` before proceeding. Never replay a completed step. Use `stop_snapshot` for an already halted hart.

#### Breakpoint context

Bind the matching debug ELF to the selected hart with `probex_symbols_load`, set the breakpoint and resume. Replace `after_stop_id` with the previous stop ID. For an already reported stop, use `stop_snapshot` and omit the wait arguments.

RV32 breakpoint context over JTAG or cJTAG requires both `STOP_SNAPSHOT` and `DM_READV`. The host derives frame-pointer layouts from ELF CFI. One probe request returns the cause, eight registers and up to eight saved s0/ra pairs. The host checks each address and uses DWARF-directed `DM_READV` for other layouts. In `context.dm_snapshot`, `cause` is the raw DCSR cause and `stack_pairs` counts prefetched pairs.

For the currently selected hart with verified RV32 width, including in a multi-hart session, `WAIT_STOP_SNAPSHOT` (`0x3E`, bit 63) returns registers and authorized stack pairs in the USB exchange that detects the halt. With `wait_stop` and `context="breakpoint"`, `result.dm_wait_polls` counts polls in the fused command that detected the hit. Cached stops, timeouts and shared sessions requiring full trigger attribution omit this field. Capture failures preserve the halt receipt with `context_error` and do not replay the capture.

For repeated `wait_stop` and `stop_snapshot` calls, each session, hart and ELF binding retains at most four verified DWARF read plans. The first request resolves locations in separate steps. Matching selections, depth, pointer ranges and budget permit a guarded request. Firmware executes `DM_WALK` before restoring scratch registers only if all eight live registers and the full saved frame prefix match. On each hit, the host unwinds the live stack again. It can reuse source lines and local variable locations when the frame PCs, stack pointers, canonical frame addresses and saved register locations agree. Each request reads fresh values and checks the stop identity. A combined result sets `result.dm_walk_fused=true`.

Bounded RV32 pointer chasing uses firmware `DM_WALK` (capability bit 62) for up to 64 paths with 1–3 hops each. The probe checks each pointer and the full aligned load, merges neighboring reads and reuses authorized indirect bytes only within the call. The host verifies addresses, lengths and order against the requested paths. For more than 64 paths, the host uses `DM_READV` by dependency level under the same budget. Supply ordinary RAM only. Exclude peripheral registers and memory with read side effects.

`context.dm_walk.paths` counts submitted paths including blocked ones. `records` counts actual indirect spans. `pointer_reads.bytes` includes alignment costs. `context.dm_readv` counts firmware variable batches, total spans and additional GPRs, excluding initial capture and unwinding. One MCP call can use multiple USB requests. Failed submissions are never replayed automatically.

The example range belongs to this repository’s HIL fixture. Use verified CPU RAM ranges from the target memory map and exclude peripheral registers.

```json
{
  "action": "wait_stop",
  "after_stop_id": 1,
  "timeout_ms": 1000,
  "context": "breakpoint",
  "max_frames": 8,
  "parameters": ["sample", "bias"],
  "locals": ["nested.**", "bins[1]", "*score", "view->next->payload.reading.error"],
  "pointer_ranges": [{"address": "0x10124", "length": 32}],
  "pointer_bytes": 64,
  "callers": [
    {"frame": 1, "parameters": ["base"], "locals": ["packet.values[1]", "delta", "view->payload.reading.values[0]"]},
    {"frame": 2, "parameters": [], "locals": ["seed"]}
  ],
  "variables": ["telemetry.count", "head->payload.**"]
}
```

- Read `reason`, `stop_id`, `hart`, `registers`, `frames`, `parameters`, `locals` and `variables` in `result.context`. The register set includes PC, SP, RA, s0, a0, a1, dcsr and mstatus. A `trigger_hit` alone cannot distinguish an instruction breakpoint from a data watchpoint.
- `frames[0].source` identifies the stopped PC. Caller frames preserve raw return addresses and use the last halfword of the RISC-V call to look up scope and source. The default depth is 8 frames, with a maximum of 32. The unwinder handles common RISC-V SP or s0 plus offset DWARF CFI rules. Source can be null without a line table. Check `unwind_confidence` and `unwind_stop_reason` for incomplete stacks. It never scans the stack for plausible code addresses.
- Omit `parameters` or `locals` to include up to 16 visible names in that group from the stopped frame. Use a list of up to 16 names to filter, or `[]` to skip a group. Check `parameters_truncated`, `locals_truncated` and `scope_error` when present.
- The server uses DWARF ranges and locations at the stopped PC. It reads scalars in integer registers, bounded stack slots and simple constants. A bare pointer name returns its address value. It batches missing registers and never guesses argument values from the calling convention. A missing or unsupported value has a per-name error such as `optimized_out`, `not_in_scope` or `unsupported_expression`. Caller register values require evidence from the unwinder. Stale live registers are never substituted for caller values.
- Omit `callers` to keep caller scopes out of the response. Request up to four distinct indices from 1 through `max_frames - 1`. The direct caller is 1. Read `frames[i].parameters` and `frames[i].locals` for each selected caller. Current values stay at the context root. Check `caller_errors` if unwinding stopped before a requested frame.
- In each group, a struct or array name alone returns `kind` and `expandable`. Use `packet.code`, `packet.offsets[1]`, `packet.*` or `packet.offsets[*]` to return flat, path-keyed results. Terminal `.*` and `[*]` expand one level. Each group returns up to 16 entries per frame. Select higher indices explicitly. Invalid fields or out-of-range indices return `invalid_path`. Only fixed-size, zero-based arrays and supported DWARF locations are expanded. Split register pieces and variable-length arrays are unsupported.
- Supply up to 16 paths rooted at fixed ELF addresses in `variables`, including struct fields, array elements and bitfields. Fixed paths are resolved before control actions. The server reads stack data and variables through ProgBuf using 32-bit CPU addresses and coalesces adjacent variable reads. Plain 64-bit integers are decimal strings. Check little-endian `raw_hex` and per-variable `error`. The runtime rechecks the stop after memory reads. Other harts or DMA can still change shared RAM.
- `nested.**` expands up to four levels of by-value structs and arrays, stopping at pointer addresses. Use `*score` for a scalar, `view->field` for a field, `view->*` for one level and `view->**` for a recursive view of the pointee. Each path allows up to three explicit dereferences. These selectors apply to the stopped frame, callers and globals, with up to 16 results per group.
- Omitting `pointer_ranges` disables dereferences. Specify up to four CPU RAM spans of at most 65536 bytes each, using half-open intervals `[address, address + length)`. Each pointer base and its entire word-aligned transfer must fit one span. The server checks addresses. The caller identifies RAM.
- `pointer_bytes` bounds indirect transfers across the call, defaults to 256 B and accepts 1–1024 B. Root variables, stack unwinding and register reads are separate. Inspect `pointer_reads` for submitted bytes and requests. A blocked path reports `null_pointer`, `pointer_range_required`, `pointer_out_of_range` or `pointer_budget_exceeded` without discarding other results.

- **Data watchpoints**: Halt the target and run `wp_caps` to inspect comparator slots; `set_wp` supports `wp_length`, `wp_access_size`, `wp_value`, and `wp_value_mask` alongside `list_wp` and `clear_wp`.
- **Trigger attribution & step-past**: On supported targets, `trigger_candidates` (with `if_stop_id`) inspects matching trigger CSRs after a stop, and `step_past_owned` single-steps past a session's enabled hardware breakpoint cleanly before deciding whether to resume.
- **Resets & RTT**: Use `reset_request` when custom timing, SoC writes, or GPCR soft resets are required. On `probex_rtt`, pass `limit`, `control_addr` (to skip RAM scanning), `format="utf8"`, or `output_file`.

### 4. SPI & GPIO Peripheral Tools

- **GPIO (`probex_gpio`)**: Call `capabilities` to map numbered pin instances (e.g. on HPM5300EVK / HPM5301EVK Lite, instance `0` is PA27 and instance `1` is PA28), open one or more instances with `open`, then use `config`, `read`, `renew`, `run`, `result`, and `release` on the returned runtime-owned `gpio_session`.
- **SPI (`probex_spi`)**: Call `capabilities` for per-instance modes, lane widths, and clocks, then pass ordered steps to `execute`. Supports `begin`/`continue`/`end` to hold CS#, per-instance `configurations`, phased multi-lane flash commands (`read_phased`/`write_phased`), `config_io` pins (such as `CDONE`/reset), and continuous capture with `repeat` (2–256) + `output_file`. SPI pins are released automatically when each call completes.

```json
{"action":"execute","clock_hz":1000000,"mode":0,"steps":[{"op":"transfer","tx_hex":"9f","rx_len":3}]}
```

In a Lite Arm JTAG session, `probex_view` with `strict: true` streams until the view stops. Signals must merge into one to four contiguous words within an aligned 16 B window. Choose an integer number of microseconds per word (at least 5 at 30 MHz or 6 at 20 MHz) and multiply by the word count for `period_us`. JTAG streams do not support concurrent RTT.

For a single-word, strict ARM SWD waveform, `probex_view` accepts
`"rtt": {"control_addr": 135201808, "channel": 0}` in the `package` request.
Use supported FGPIO firmware, 30 MHz SWD, and `period_us` from 33 to 100. Replace the example address with the target's RTT control block address.
The view displays RTT text, and `read` returns raw bytes and `bytes_during_capture`.
Requests outside the concurrent period range return `BUSY`.

RTT-enabled waveforms on FGPIO firmware with continuous capture keep a single probe
stream open until the view stops. Display windows group points without restarting
the probe timer. Stop the view before issuing other target commands on the same session.
