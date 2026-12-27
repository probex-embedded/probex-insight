<p align="center">
  <img src="public/icon.png" alt="ProbeX Insight Logo" width="92" height="92" />
</p>

<h1 align="center">ProbeX Insight</h1>

<p align="center">
  <strong>Open-source debugger for HPMicro RV32, Arm Cortex-M and WCH RISC-V (experimental)</strong>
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

## Start debugging

Both Desktop and WebUI support HPMicro RV32, Arm Cortex-M and experimental WCH RISC-V. Use Desktop for live GDB or MCP sessions.

Connect a ProbeX OB, Lite or Plus. In the toolbar, select the probe and your board or chip. Check the interface and clock speed, then choose the action matching your target and workflow.

| What you want to debug | What to click |
| --- | --- |
| Firmware already on the board (HPMicro / Cortex-M) | **Attach to Target**. On supported targets, this leaves the firmware in place without resetting or halting the CPU. When a target has a debug script, **Connect and Halt** and **Download & Debug** run it automatically. Some scripts make passive attach unavailable. |
| WCH RISC-V (experimental) | **Connect and Halt** (SDI / RVSWD). Initialization writes debug registers, so passive attach is unavailable; GDB, data watchpoints, reset and Flash breakpoints are not enabled. |
| A new build | Open the ELF and click **Download & Debug** (`Ctrl+F5`). No prior attach is needed. The load addresses determine whether the image goes to RAM or Flash. Check the target and address range before confirming any Flash erase or write. |

When attaching, you can open an ELF for symbols and source mapping. **Unverified** means the ELF may differ from the running firmware. The disassembly comes from the ELF, so it cannot confirm what is on the board. After a download, the debugger stops at `main` only if the selected workflow supports it and the ELF contains that symbol (WCH RISC-V stays halted without running to `main`).

**Release Target** keeps the USB probe connected. If USB disconnects and comes back, attach to the target again to resume debugging.

## Check your board

- **HPMicro RV32** supports JTAG / cJTAG, RAM downloads and XPI Flash programming. Configure XPI0 and XPI1 separately on HPM6300 and HPM6700. HPM5E00 offers XPI0 and Hybrid windows.
- **Arm Cortex-M** uses SWD or JTAG depending on the chip. Check the processor, security state and Flash region before programming. The catalog covers 22 vendors, 7,193 device/processor records, 8,086 Flash banks and 543 distinct board names. A multicore chip can have several records, and many chips can share one algorithm.
- **WCH RISC-V (experimental)** connects over SDI or RVSWD. The catalog lists 114 entries, including 106 experimental entries with debug and RAM download (103 with bundled Flash loaders, 3 requiring a local build). WCH is not enabled on ProbeX OB. See [WCH RISC-V catalog and limits (Chinese)](docs/wch-riscv.md).

Check [target capabilities](docs/targets.md) for interfaces and programming options. [Catalog counts](docs/cortex-catalog-coverage.md) do not measure algorithm count or [hardware test coverage](docs/hardware-verification.md).

## Choose Desktop or WebUI

Both clients use the same debug and programming algorithms. Each manages its own probe connection.

| Feature | Desktop | WebUI |
| --- | --- | --- |
| Probe access | Native USB on Windows, macOS and Linux. For Ethernet, open **LAN / TCP Probes** to scan or enter an address, or set `PROBEX_TCP` to the probe’s IP address and port (such as `192.0.2.10:7799`) before launching Desktop. | WebUSB with Rust/WASM. Grant device access in a compatible browser over HTTPS or localhost |
| Cortex-M programming | Built-in algorithms and external CMSIS DFP / J-Link pack import | Built-in algorithms in browsers with WebAssembly JSPI |
| Source files | On-demand lookup in authorized directories | Mount a local source directory once for on-demand lookup, or add files manually |
| GDB / MCP | Live local services | The [optional bridge](docs/web-parity.md) exposes read-only snapshots of halted RV32 targets. No execution control or writes |

- **GDB downloads**. Desktop [`vFlash`](docs/gdb-vflash.md) is enabled by default for GDB `load` on eligible HPM XPI and Cortex-M Flash profiles, including explicitly selected FLMs from imported packs without target scripts. Disable downloads before selecting Auto or Software breakpoints. HPM5100EVK has passed hardware tests. Other supported profiles are experimental.
- **Shared sessions**. Panels share the workbench’s probe session. Some operations require exclusive access. Stop GDB before starting SystemView capture. Stopping [MCP](docs/desktop-mcp.md) or cancelling a run cannot halt hardware in an emergency or undo commands already sent.

## Debugging and capture

- **Source and variables**. Switch between Source, Mixed, Split and Disassembly. Variable and stack visibility depends on DWARF data, compiler optimizations and where execution stopped. Trace shows up to 256 PC values recorded at stops and steps. It does not capture a continuous instruction stream.
- **Breakpoints**. Set conditions or log messages at a breakpoint. Selected HPM XPI and Cortex-M profiles also support software breakpoints in Flash (see the [Cortex-M Flash breakpoint audit](docs/cortex-debug-flash.md)).
- **Watch and waveforms**. Live Watch targets 20 Hz. SignalWave offers up to eight channels, selectable Live Scope rates up to 200 kHz (5 µs), rising/falling triggers and CSV / VCD export. Cortex-M samples can come from the probe or host polling. Actual rates depend on the probe, link and sampling settings. For cached RV32 data, check whether Watch reads via SBA or refreshes on halt.
- **RTOS**. Halt the target to inspect tasks on FreeRTOS, ThreadX, µC/OS-III, RT-Thread and other kernels. NuttX requires `g_tcbinfo` and either `g_running_tasks` or `g_readytorun` in the ELF. Stack watermark estimates require known stack bounds.
- **Diagnostics**. Inspect SVD peripheral registers, read RTT output and decode SWO/ITM data. Decoder support alone does not provide physical SWO pin capture. Offline `.probex-dump` replay currently supports HPM RV32 only.
- **Multiple displays**. Right-click a tab to detach a panel. Close its window to dock it again. Allow pop-ups in WebUI. See the [user guide](docs/user-guide.md).

## Installation and builds

### Option 1: Prebuilt Installers

Download the installer for your platform from [GitHub Releases](https://github.com/probex-embedded/probex-insight/releases).

- **Windows**: `.exe` (NSIS) / `.msi`
- **macOS**: Universal `.dmg` (Apple Silicon & Intel)
- **Linux**: `.deb` / `.AppImage` / `.rpm`

Starting with v0.3.0, signed desktop releases check GitHub for stable updates on startup and every six hours. Click the app icon to check manually or the new version badge to download. After verification, save your work, stop GDB and disconnect the probe before choosing **Install and restart**. Closing the app discards the download. Users on older builds must install an updater-enabled release manually once. [Release setup](docs/desktop-updates.md)

> **Linux** Download [99-probex-usb.rules](https://raw.githubusercontent.com/probex-embedded/probex-insight/main/src-tauri/resources/99-probex-usb.rules) and run these commands in the download directory.
> ```bash
> sudo install -m 644 99-probex-usb.rules /etc/udev/rules.d/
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

<details>
<summary>Linux build troubleshooting and dependency mirrors</summary>

- If a low inotify limit causes `Too many open files`, raise it temporarily and rebuild as a regular user.
  ```bash
  sudo sysctl fs.inotify.max_user_instances=1024
  npm run tauri:build
  ```
- Dependencies come from npm and crates.io by default. For mirrors, see [local setup](CONTRIBUTING.md#1-开发环境准备).

</details>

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
- [WCH RISC-V Catalog & Limits (Chinese)](docs/wch-riscv.md)
- [Cortex-M Catalog Coverage](docs/cortex-catalog-coverage.md)
- [Cortex-M Flash Software Breakpoint Audit (Chinese)](docs/cortex-debug-flash.md)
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
  - [WCH ISP Loader License (Apache-2.0)](public/loaders/wch-isp-LICENSE.txt) and [Notice](public/loaders/wch-isp-NOTICE.txt)
  - [Cortex-M Flash algorithm licenses and sources for batches 05–09](public/dfp-flash-NOTICE.txt)
- Issues, target ports, and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

### SWD link check

Pause an ARM SWD target on a batch-capable probe and use the desktop SWD link check to validate 256 DPIDR reads. When GDB owns the connection, use `monitor swd-check 513` while stopped (default 256, range 1–4096). The result includes packet count and elapsed microseconds. TCP read-ahead admits up to four independent identity requests at once.
