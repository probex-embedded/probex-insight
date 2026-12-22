<p align="center">
  <img src="public/icon.png" alt="ProbeX Insight Logo" width="92" height="92" />
</p>

<h1 align="center">ProbeX Insight</h1>

<p align="center">
  <strong>One Rust Engine for Desktop &amp; Browser WebUSB Embedded Debugging</strong><br />
  Source &amp; DWARF4/5 · 5 kHz Scope · RTT-Free RTOS · Built-In GDB · Human-in-the-Loop AI (MCP) — Zero Probe Contention
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="docs/README.md">Documentation Hub</a> ·
  <a href="docs/user-guide.md">User Guide (中文)</a> ·
  <a href="docs/desktop-mcp.md">AI Debugging (MCP)</a> ·
  <a href="docs/targets.md">Supported Targets</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/Rust-Native%20USB%20%26%20DWARF-000000?logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/React-19%20%2B%20TypeScript-3178C6?logo=typescript&logoColor=white" alt="React 19 + TypeScript" />
  <img src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-4B5563" alt="Platforms" />
  <img src="https://img.shields.io/badge/License-BSD--3--Clause-2EA043" alt="BSD-3-Clause" />
</p>

---

**ProbeX Insight** is a cross-platform (Windows, macOS, Linux) open-source embedded ELF debugger and analysis workbench built with **Tauri v2**, **Rust**, and **React 19**—shipping both a native Desktop app and a **WebUSB + Rust/WASM** browser workbench. Instead of chaining OpenOCD and separate single-purpose utilities, a single Rust state machine owns the **ProbeX USB V2.0** session and unifies source/optimized-code debugging, 20 Hz Live Watch, 5 kHz SignalWave waveforms, RTT-free RTOS diagnostics, SystemView tracing, a thread-aware built-in GDB RSP server, and **human-in-the-loop AI debugging (MCP)** inside one dockable instrument UI.

The current release supports the full **HPMicro RISC-V (RV32)** series (9 families, 69 package-qualified parts across 36 base parts, and 12 boards in the catalog, plus an HPM6400 compatibility profile) and **ARM Cortex-M** debugging and multi-region Flash programming (21 vendors, 7,192 bundled device/processor records, 543 board entries, plus external CMSIS DFP / J-Link pack import on Desktop). See [Supported Targets](docs/targets.md).

---

## What Makes ProbeX Insight Different?

Traditional embedded debugging forces engineers to juggle an IDE/GDB client, OpenOCD, a separate waveform viewer, SystemView, a serial terminal, and ad-hoc AI scripts—constantly fighting over USB handles and hardware breakpoints. ProbeX Insight takes a different architectural approach:

| Challenge | Traditional Multi-Tool Stack | ProbeX Insight |
| --- | --- | --- |
| **Fragmented tools & probe contention** | IDE, OpenOCD, scope, and serial tools compete for USB and require constant reconnects | **Single Rust state machine owns the USB handle**—workbench, 5 kHz scope, RTT, built-in GDB, and MCP share one live session and hardware trigger pool |
| **Desktop vs. zero-install browser** | Switching machines means reinstalling drivers, OpenOCD configs, and heavy IDEs | **Shared Rust engine across Desktop & WebUSB** (`probex-debug.wasm` / `probex-cortex.wasm` + JSPI): debug, capture waveforms, and plan Flash writes straight from the browser |
| **Safe AI hardware debugging** | AI runs blind CLI commands in the background, risking stale state or bricked Flash | **Human-in-the-loop loopback MCP**: attaches to the visible Desktop session with a live activity strip, 24-step timeline, and instant kill-switch; read-only by default, SHA-256-approved RAM reloads only, **never exposes arbitrary memory writes or Flash programming** |
| **Hardware-safety guardrails** | SBA silently reads stale cached RAM; debugging stops when hardware breakpoints run out; corrupted RTOS stacks go unnoticed | **Fail-closed RISC-V D-Cache guard**; **guarded Flash software breakpoints** (HPM XPI sector backup & recovery / Cortex-M pre-patch FPB remap & DMA checks); **RTT-free RTOS checks** flagging damaged lists, out-of-range SPs, and low stack margins |
| **Unified dual-architecture workbench** | Separate debuggers and IDEs for RISC-V vs. ARM Cortex-M | Native **HPMicro RV32 + 21-vendor ARM Cortex-M (7,192 built-in algorithms + external DFP import)** in one consistent instrument UI |

---

## Key Features

### 1. Dockable Instrument Workbench & Multi-Monitor Pop-Out
- **Flexible Perspectives**: Powered by Dockview with four built-in perspectives (**Debug**, **Scope & Trace**, **Diagnostics**, **Hardware & Flash**) and multi-instance **Memory Hex** and **Live Scope** panels.
- **Detachable panels** – In WebUI and Desktop, detach a tab from its group or context menu. Windows share the main debug session. Dock a panel back individually or recover all detached panels together.
- **Ergonomic Craft**: Five synchronized workbench/oscilloscope themes, Standard & Compact densities, Chinese/English UI toggle, and a global `Ctrl+K` Command & Symbol Palette.

### 2. Source, Mixed Disassembly & Optimized DWARF4/5 Debugging
- **Synchronized Code Modes**: **Source**, **Mixed**, **Split**, and **Disassembly** with line/conditional/hit-count breakpoints, logpoints, Run to Cursor, live instruction coverage heatmap, and 256-entry PC trace backtrack; supports **HPM XPI Flash software breakpoints** and guarded **Cortex-M Flash breakpoints** (Hardware / Auto / Software policies).
- **Lazy Local DWARF Source Loading**: Automatically resolves and loads local source files on demand from DWARF line tables with directory prefix mapping, MD5 byte-level verification, and automatic reload on disk rebuilds.
- **Optimized-Code Reconstruction (`-Os` / `-O2` / `-O3`)**: Rust `gimli` engine evaluates DWARF4 and zlib-compressed DWARF5 expressions (`DW_OP_entry_value`, `DW_OP_piece`, inlined frames, lexical ranges), alongside 160 ms hover inspection and expandable local structs/arrays in **Locals**.

### 3. Live Watch, SignalWave Waveforms & RISC-V Cache Safety
- **20 Hz Live Watch & Deep Data Inspection**: Typed scalar capture (`i8`–`f64` with 6-entry bit-change history), inline typed RAM edits, 3-level nested DWARF struct expansion, paginated scalar arrays, and 6-level recursive `*p` pointer dereferencing.
- **RISC-V D-Cache Coherency Guard**: Automatically inspects target memory maps and ELF `.noncacheable*` sections so background SBA reads never return stale cached RAM; every Watch item supports one-click `SBA` / `On halt` override.
- **SignalWave 5 kHz Oscilloscope**: Up to 8 channels, 65,536-sample ring buffer, edge & single-shot triggers, A/B delta-time cursors, and **CSV / VCD** export.

### 4. RTOS Awareness, SystemView, Diagnostics, CMSIS-SVD & Terminals
- **RTOS Awareness (No RTT Required)**: Reads target RAM on halt to inspect **FreeRTOS**, **ThreadX**, **µC/OS-III**, **RT-Thread**, and **Zephyr** tasks, stack watermarks (with out-of-range SP and low-margin alerts), sync objects, and saved call stacks.
- **SEGGER SystemView & Diagnostics**: Auto-discovers `SysView` RTT channels while running to render task/ISR scheduling timelines and event logs; includes **PC Profiling**, **Fault Inspector** (HardFault/Trap diagnostics and offline `.probex-dump` replay), and **ELF Inspector** (memory map and ISA validation).
- **CMSIS-SVD Peripherals**: Load vendor `.svd` files with read/write access guards, bitfield/enum decoding, and register snapshot diffing.
- **SEGGER RTT, SWO/ITM & Native UART**: Built-in multi-channel RTT console, Cortex-M SWO/ITM and Semihosting decoding, and native Rust `serialport` UART terminal (WebSerial in browser mode).

### 5. Native Hardware Link, Multi-Core & Built-In GDB RSP Server
- **One-Stop Connection Bar & Multi-Format Downloads**: Select probe, SoC/board, JTAG/cJTAG/SWD interface, and clock directly in the top toolbar; supports **ELF** (distinguishing RAM vs. Flash from `PT_LOAD` physical addresses), **Intel HEX**, and **BIN** downloads, including HPM dual-XPI (XPI0 + XPI1), HPM5E00 Hybrid windows, and automatic multi-bank selection on Cortex-M.
- **Multi-Core Debugging**: Hart 0 / Hart 1 switching on dual-core HPM6700/6400 (with ROM-verified CPU1 wake and non-destructive park restore on HPM6750) and HPM6E00 targets, plus Cortex-M AP selection and multi-core switching.
- **Built-In Thread-Aware GDB RSP Server**: Shares the live USB session and hardware trigger pool for both **RV32** and **ARM Cortex-M**, exposes RTOS threads to GNU GDB (`info threads` / `thread N`), supports opt-in **HPM XPI `vFlash` downloads** and **GDB breakpoint policies (including XPI software breakpoints)**, and generates VS Code `launch.json` with one click.

### 6. Human-in-the-Loop AI Debugging (MCP)
- Built-in **loopback-only Streamable HTTP** MCP server (supporting RV32 and ARM Cortex-M sessions) lets external AI coding/debugging agents inspect and step through real hardware inside the visible Desktop workbench without competing for USB ownership.
- **Fail-Closed Permission Model**: Read-only by default; stepping, hardware watchpoint runs, and SHA-256-approved RAM image reloads require explicit user opt-in. Arbitrary memory writes and Flash programming are never exposed to MCP.
- **Full Visibility**: Live activity strip, expandable 24-step debug timeline, instant kill-switch, and a persistent **AI Investigation** dialog with cross-image stack/evidence comparisons. See [docs/desktop-mcp.md](docs/desktop-mcp.md).

---

## Supported Hardware & Targets

| Category | Scope |
| --- | --- |
| **Debug Probes** | ProbeX USB V2.0 family (**ProbeX OB**, **ProbeX Lite**, **ProbeX Plus**) via native `nusb` (Desktop) or WebUSB (WebUI) |
| **HPMicro RISC-V (RV32)** | **Full HPMicro RISC-V series**: HPM5100, HPM5300, HPM5E00, HPM6200, HPM6300, HPM6700/6400, HPM6800, HPM6E00, and HPM6P00 series with 12 official EVK boards. All targets share the unified debug pipeline, RAM download, and unified HPM XPI Flash loader (auto-probing NOR capacity and sectors, with dual-XPI support on HPM6300/HPM6700 and Hybrid window support on HPM5E00); dual-core **HPM6700/6400** and **HPM6E00** parts support Hart 0/1 switching |
| **ARM Cortex-M** | **21 vendors, 7,192 built-in device/processor records** (8,085 Flash banks) and **543 board names** (560 choices across ST, NXP, Silicon Labs, ArteryTek, GigaDevice, Cypress, Microchip, NSING, Toshiba, Renesas, TI, XHSC, Nordic, and more) with SWD/JTAG debugging, multi-region Flash programming, TrustZone security state selection, and guarded Flash breakpoints; Desktop also supports importing external CMSIS DFP / J-Link packs |

See [docs/targets.md](docs/targets.md) and [docs/cortex-catalog-coverage.md](docs/cortex-catalog-coverage.md) for the supported SoC list, capability matrix, and porting guide.

---

### Browser WebUSB and Desktop capabilities

| Feature | Browser WebUSB | Desktop |
| --- | --- | --- |
| Connection and debugging | Requires WebUSB, a secure context and device permission. Run control, registers and memory depend on the target | Native USB discovery, session management and native step capture |
| Cortex-M Flash | 7,192 built-in device/processor entries via WebAssembly JSPI and WebUSB | Same built-in algorithms and selection flow plus external DFP / J-Link pack import |
| ELF and source | Authorize source files manually. build:web uses the shared Rust/WASM index with a TypeScript fallback | object and gimli, on-demand source lookup in authorized directories and optimized variable evaluation |
| Call stacks | Shared WASM unwinder with basic CFI fallback | Native unwinding and task contexts |
| Capture and integrations | HPM RTT/SystemView on supported probes, optional read-only local GDB/MCP snapshots | SystemView on supported targets, GDB server and loopback MCP. LAN is disabled |

[WebUI builds, read-only bridge and hardware comparisons (Chinese)](docs/web-parity.md)

Select the target manually in both environments. Features depend on the target profile, firmware and probe.

## Quick Start

### Option 1: Prebuilt Installers

Download installers from **GitHub Releases** or trigger **Actions → Release ProbeX Insight Desktop**:
- **Windows**: `.exe` (NSIS) / `.msi`
- **macOS**: Universal `.dmg` (Apple Silicon & Intel)
- **Linux**: `.deb` / `.AppImage` / `.rpm`

Starting with v0.3.0, signed desktop releases check GitHub for stable updates on startup and every six hours. Click the app icon to check manually or the new version badge to download. After verification, save your work, stop GDB and disconnect the probe before choosing **Install and restart**. Closing the app discards the download. Users on older builds must install an updater-enabled release manually once. [Release setup](docs/desktop-updates.md)

> **Linux USB Permissions (first-time setup)**:
> ```bash
> sudo cp src-tauri/resources/99-probex-usb.rules /etc/udev/rules.d/
> sudo udevadm control --reload-rules && sudo udevadm trigger
> ```
> Replug your ProbeX probe to allow non-root access.

### Option 2: Build from Source

#### Prerequisites
- **Common**: [Node.js 22.18+ (22.x) or 24.11+](https://nodejs.org/), [Rust 1.98.1 (rustup)](https://rustup.rs/)
- **Windows**: [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (Desktop C++) & WebView2
- **macOS**: `xcode-select --install`
- **Ubuntu / Debian**:
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf libudev-dev
  ```

#### Commands

```bash
# Install frontend dependencies
npm ci

# Run Desktop in development mode
npm run tauri:dev

# Build production Desktop installers (output in src-tauri/target/release/bundle/)
npm run tauri:build

# Or run / build the WebUI (http://localhost:3000)
rustup target add wasm32-unknown-unknown
npm run dev:web
npm run build:web
```

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` / `Cmd+K` | Global Command, Symbol, Source File & Peripheral Palette |
| `Ctrl+F5` | Download current ELF & Start Debugging |
| `F5` | Run / Resume |
| `F6` | Halt |
| `F10` | Step Over |
| `F11` | Step Into |
| `Shift+F11` | Step Out |

---

## Documentation

- [Documentation Hub](docs/README.md)
- [User Guide (Chinese)](docs/user-guide.md)
- [AI Debugging with MCP](docs/desktop-mcp.md)
- [Supported Targets & Porting Guide](docs/targets.md)
- [Cortex-M Catalog Coverage](docs/cortex-catalog-coverage.md)
- [GDB `vFlash` Downloads & HPM XPI Breakpoints](docs/gdb-vflash.md)
- [WebUI Builds, Read-Only Bridge & Parity Tests (Chinese)](docs/web-parity.md)
- [Hardware Verification Guide](docs/hardware-verification.md)
- [System Architecture Overview](docs/architecture.md)
- [Desktop Debug Command & State Machine Spec](docs/debug-command-order.md)
- [Contributing Guide](CONTRIBUTING.md)

---

## License & Notices

- ProbeX Insight source code is licensed under the [BSD 3-Clause License](LICENSE). Bundled resources have separate notices.
  - [ProbeX Catalog Data Notice](docs/PROBEX-SOLUTION-NOTICE.txt)
  - [Bundled XPI Flash Loader License](public/loaders/LICENSE.txt)
  - [Cortex-M Flash algorithm licenses and sources for batches 05–09](public/dfp-flash-NOTICE.txt)
- Issues, target ports, and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
