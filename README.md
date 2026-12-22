<p align="center">
  <img src="public/icon.png" alt="ProbeX Insight Logo" width="92" height="92" />
</p>

<h1 align="center">ProbeX Insight</h1>

<p align="center">
  <strong>一套 Rust 引擎贯通桌面与浏览器 WebUSB 的开源嵌入式调试工作台</strong><br />
  源码调试 · 5 kHz 示波器 · 免 RTT RTOS · 内置 GDB · 可急停 AI 协同调试（MCP）——单 USB 会话零抢占
</p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="docs/README.md">文档中心</a> ·
  <a href="docs/user-guide.md">使用指南</a> ·
  <a href="docs/desktop-mcp.md">AI 协同调试 (MCP)</a> ·
  <a href="docs/targets.md">支持芯片</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-v2-24C8D8?logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/Rust-Native%20USB%20%26%20DWARF-000000?logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/React-19%20%2B%20TypeScript-3178C6?logo=typescript&logoColor=white" alt="React 19 + TypeScript" />
  <img src="https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-4B5563" alt="Platforms" />
  <img src="https://img.shields.io/badge/License-BSD--3--Clause-2EA043" alt="BSD-3-Clause" />
</p>

---

**ProbeX Insight** 是一款基于 **Tauri v2 + Rust + React 19** 构建的跨平台（Windows / macOS / Linux）开源嵌入式 ELF 调试与分析工作台，同时提供原生桌面端与 **WebUSB + Rust/WASM 浏览器端**。它绕过 OpenOCD 等中间层，由单一 Rust 状态机独占 **ProbeX USB V2.0** 硬件会话，把源码/优化变量调试、20 Hz Live Watch、5 kHz SignalWave 实时波形、免 RTT RTOS 体检、SystemView 追踪、内置线程感知 GDB 服务，以及**人在回路、安全可控的 AI 协同调试（MCP）**收口到同一套仪器界面。

当前版本支持 **HPMicro RISC-V（RV32）全系列** SoC（9 个系列、69 个封装型号 / 36 个基础型号、12 款开发板，并保留 HPM6400 兼容配置）以及 **ARM Cortex-M** 调试与多区域 Flash 烧录（内置 21 家厂商、7,192 条器件/处理器记录、543 款开发板，Desktop 另支持外部 CMSIS DFP / J-Link 包导入），详见 [支持的 SoC 与能力矩阵](docs/targets.md)。

---

## 为什么选择 ProbeX Insight？

传统嵌入式排障通常要在 IDE/GDB、OpenOCD、J-Scope、SystemView、串口工具和 AI 终端之间来回切换，不仅配置繁琐，还经常互相抢占 USB 调试器和硬件断点。ProbeX Insight 从底层架构上解决了这些割裂：

| 痛点场景 | 传统多工具拼接 | ProbeX Insight |
| --- | --- | --- |
| **工具碎片与探针抢占** | IDE + OpenOCD + 示波器 + 串口各自为政，切工具就要断开重连 | **单 Rust 状态机独占 USB 句柄**，工作台、5 kHz 波形、RTT、内置 GDB 与 MCP 共享同一会话与硬件触发器池 |
| **跨平台与免安装体验** | 换台电脑就得重装驱动、OpenOCD 脚本和桌面客户端 | **桌面 + 浏览器共用同一套 Rust 内核**（`probex-debug.wasm` / `probex-cortex.wasm` + WebUSB），插上探针打开网页即可调试、抓波形与烧录 |
| **AI 参与硬件排障** | AI 在终端盲敲 GDB/命令行，看不到过程、怕误改内存或砖板 | **人在回路的本机 MCP**：接入你眼前主窗口会话，顶部活动条与 24 步时间线全程可见、随时急停；默认只读、RAM 重下载按 SHA-256 审批、**永不开放任意写内存或 Flash 烧录** |
| **硬件级安全细节** | SBA 绕过 D-Cache 读到脏数据；硬件断点用完即止；RTOS 栈损坏难察觉 | **RISC-V D-Cache Fail-Closed 保护**；**受保护的 Flash 软件断点**（HPM XPI 扇区备份+断连恢复 / Cortex-M 补丁前校验 FPB remap 与 DMA）；**免 RTT 的 RTOS 损坏链表与越界栈主动告警** |
| **双架构统一工作台** | RISC-V 与 ARM 需要维护两套调试器、两套上位机 | 原生贯通 **HPMicro RV32 全系列 + 21 家厂商 ARM Cortex-M（7,192 内置算法 + 外部 DFP 导入）**，同一套仪器界面与交互习惯 |

---

## 核心特性

### 1. 工业级可停靠工作台与多屏协同
- **自由分屏与视角切换**：基于 Dockview 引擎，内置 **Debug**、**Scope & Trace**、**Diagnostics**、**Hardware & Flash** 四大工作视角，支持多实例 **Memory Hex** 与 **Live Scope**。
- **多屏分离与回挂**：WebUI 和 Desktop 均可从面板组或标签页右键菜单分离面板。独立窗口共享主窗口的调试会话，支持单独回挂和批量收回。
- **高密度与视觉护眼**：内置 5 套护眼主题（同步示波器与时间线配色）、标准 / 高密度排版切换、中 / 英双语界面与 `Ctrl+K` 全局命令/符号面板。

### 2. 源码、混合反汇编与优化代码调试
- **四视图联动**：支持 **Source**、**Mixed**、**Split**、**Disassembly** 视图，提供行断点、条件/次数断点、日志点、Run to Cursor、覆盖率热力（Cov）与最近 256 条 PC 指令轨迹回溯；支持 **HPM XPI Flash 软件断点**与受控 **Cortex-M Flash 断点**（Hardware / Auto / Software 策略）。
- **桌面端自动按需加载源码**：打开带 `-g` 信息的 ELF 后自动定位并按需读取本地 DWARF 源文件，支持路径前缀映射、MD5 字节级校验与断开态重编译自动重载（自动重定位断点与 Watch）。
- **GCC `-Os / -O2 / -O3` 优化变量还原**：Rust `gimli` 引擎完整支持 DWARF4 与 zlib 压缩 DWARF5（`DW_OP_entry_value`、`DW_OP_piece`、内联函数上下文、作用域生命周期），支持源码 160 ms 悬停求值与 Locals 中直接展开局部结构体/数组。

### 3. Live Watch、SignalWave 波形与 RISC-V 缓存一致性
- **20 Hz Live Watch 与深层数据透视**：支持全类型标量（含双精度 `double`）与 6 次历史值记录、在线类型化修改、DWARF 结构体 3 层展开、数组分页浏览与最多 6 级 `*p` 递归指针解引用。
- **RISC-V D-Cache 一致性保护**：自动识别 ELF `.noncacheable*` 节与共享目标内存策略，防止 SBA 绕过 CPU 数据缓存读回脏值，支持单变量一键切换 `SBA / 停机刷新`。
- **SignalWave 高速示波器**：最高 8 通道、**5 kHz** 硬件定时采样与 65,536 组环形缓存，支持边沿/单次触发、A/B 光标 Δt 测量与 **CSV / VCD** 导出。

### 4. RTOS、SystemView、诊断分析、SVD 与终端
- **RTOS Awareness（免 RTT）**：停机直读硬件内存解析 **FreeRTOS / ThreadX / µC/OS-III / RT-Thread / Zephyr** 任务、栈水位（含栈指针越界与低栈余量告警）、同步对象与调用栈。
- **SEGGER SystemView 与性能分析**：运行时自动发现 `SysView` RTT 通道，实时绘制任务/ISR 调度甘特图与事件流；内置 **PC Profiling** 热点采样、**Fault Inspector**（HardFault / Trap 诊断与 `.probex-dump` 离线崩溃快照复盘）与 **ELF Inspector**（内存分布与 ISA 校验）。
- **CMSIS-SVD 外设检查器**：加载厂商 `.svd` 文件，按读写属性防护访问、展开位域枚举，并支持寄存器快照 Diff 对比。
- **SEGGER RTT、SWO/ITM 与原生串口**：内置多通道 RTT 终端、Cortex-M SWO/ITM 与 Semihosting 解码链路，以及 Rust 原生 UART 串口终端（WebUI 支持 WebSerial）。

### 5. 原生硬件链路、多核与内置 GDB 服务
- **一键直连与多格式智能下载**：顶栏直接选择调试器、芯片/开发板、接口（JTAG / cJTAG / SWD）与频率；支持 **ELF**（按 `PT_LOAD` 物理地址自动区分 RAM 与 Flash 烧录）、**Intel HEX** 与 **BIN** 下载，涵盖 HPM 双 XPI（XPI0 + XPI1）、HPM5E00 混合窗口及 Cortex-M 多 Bank 自动选择。
- **多核调试支持**：支持 HPM6700/6400（含 HPM6750 ROM 校验释放/恢复 CPU1 停驻）、HPM6E00 等双核型号 Hart 0 / Hart 1 切换，以及 Cortex-M AP 选择与多核切换。
- **内置线程感知 GDB RSP 服务**：复用主窗口 USB 会话，同时支持 **RV32** 与 **ARM Cortex-M**，共享硬件触发器池，支持 GNU GDB `info threads` 查看 RTOS 保存现场、可选开启的 **HPM XPI `vFlash` 烧录** 与 **GDB 断点策略（含 XPI 软件断点）**，并可一键复制 VS Code `launch.json`。

### 6. 安全可控的 AI 协同调试（MCP）
- 内置 **本机 Streamable HTTP** MCP 服务（支持 RV32 与 ARM Cortex-M 会话），让外部 AI 客户端在主窗口中与你协同排障，无需抢占 USB 调试器。
- **默认只读、权限分级**：单步、硬件写观察点/监测、以及按完整 SHA-256 审批的 RAM 镜像重下载均需显式勾选，**永不开放任意地址写内存或 Flash 烧录**。
- **全程可见、随时急停**：主窗口顶部常驻实时活动条、可展开 24 步调试时间线、一键急停按钮与跨镜像 **AI 调试调查** 证据对照弹窗。详情见 [AI 协同调试（MCP）指南](docs/desktop-mcp.md)。

---

## 支持硬件与目标平台

| 类别 | 支持范围 |
| --- | --- |
| **硬件调试器** | ProbeX USB V2.0 系列（**ProbeX OB** / **ProbeX Lite** / **ProbeX Plus**），桌面端基于 `nusb` 原生免驱通信，WebUI 支持 WebUSB |
| **HPMicro RISC-V（RV32）** | **HPMicro RISC-V 全系列**：HPM5100、HPM5300、HPM5E00、HPM6200、HPM6300、HPM6700/6400、HPM6800、HPM6E00、HPM6P00 系列及 12 款官方 EVK 开发板。共享统一调试链路、RAM 下载与统一 XPI Flash 加载器（自动探测 NOR 容量与扇区，支持 HPM6300/HPM6700 双 XPI 与 HPM5E00 混合窗口）；**HPM6700/6400** 与 **HPM6E00** 双核型号支持 Hart 0/1 切换 |
| **ARM Cortex-M** | 内置 **21 家厂商、7,192 条器件/处理器记录**（8,085 个 Flash Bank）与 **543 款开发板**（560 个选项，覆盖 ST、NXP、Silicon Labs、ArteryTek、GigaDevice、Cypress、Microchip、NSING、Toshiba、Renesas、TI、XHSC、Nordic 等），支持 SWD / JTAG 调试、多区域 Flash 烧录、TrustZone 安全状态选择与受控 Flash 断点；Desktop 另支持导入外部 CMSIS DFP / J-Link 包 |

> 完整支持 SoC 列表、动态能力矩阵与新增芯片移植方法见 [支持的 SoC 与能力矩阵](docs/targets.md) 与 [Cortex-M 目录覆盖说明](docs/cortex-catalog-coverage.md)。

---

### 浏览器 WebUSB 与桌面端能力差异

| 功能 | 浏览器 WebUSB | Desktop |
| --- | --- | --- |
| 连接与调试 | 需要支持 WebUSB 的浏览器、安全上下文和设备授权。可执行目标支持的运行控制、寄存器与内存访问 | 原生 USB 枚举与会话管理，支持原生单步采集 |
| Cortex-M 烧录 | 7,192 条内置器件与处理器记录，使用 WebAssembly JSPI 和 WebUSB | 同一套内置算法与选择流程，另可导入外部 DFP / J-Link 包 |
| ELF 与源码 | 手动授权源码，build:web 使用共享 Rust/WASM 索引，保留 TypeScript 回退 | 使用 object 和 gimli，支持授权目录内按需关联源码及优化变量求值 |
| 调用栈 | WASM 共享回溯，回退模式使用基础 CFI | 原生回溯与任务上下文解析 |
| 采集与外部工具 | 支持符合条件的 HPM RTT/SystemView，可选本机只读 GDB/MCP 快照 | 支持符合条件的 SystemView 采集、GDB 服务及本机 MCP，LAN 禁用 |

[WebUI 构建、只读 Bridge 与双端真机回归](docs/web-parity.md)

两端都需要手动选择目标。具体能力取决于目标配置、固件和探针。

## 快速上手

### 方式一：下载预编译安装包（推荐）

前往仓库的 **GitHub Releases** 或运行 **Actions → Release ProbeX Insight Desktop** 获取对应平台的安装包：
- **Windows**：`.exe` (NSIS) / `.msi`
- **macOS**：Universal `.dmg`（Apple Silicon & Intel）
- **Linux**：`.deb` / `.AppImage` / `.rpm`

从 v0.3.0 起，带更新签名的桌面版会在启动后和每隔 6 小时检查 GitHub 最新正式版。点击左上角图标可手动检查，或点击“新版本”下载更新。验证签名后，保存工作、停止 GDB 服务并断开探针，再选择“安装并重启”。关闭应用会清除已下载的更新包。旧版用户需先手动安装一次支持更新的版本。[发布配置](docs/desktop-updates.md)

> **Linux USB 权限配置（首次连接实体调试器）**：
> ```bash
> sudo cp src-tauri/resources/99-probex-usb.rules /etc/udev/rules.d/
> sudo udevadm control --reload-rules && sudo udevadm trigger
> ```
> 重新插拔 ProbeX 调试器即可免 `sudo` 直接识别。

### 方式二：从源码构建运行

#### 环境依赖
- **通用**：[Node.js 22.18+（22.x）或 24.11+](https://nodejs.org/)、[Rust 1.98.1 (rustup)](https://rustup.rs/)
- **Windows**：[Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)（C++ 桌面开发）与 WebView2
- **macOS**：`xcode-select --install`
- **Ubuntu / Debian**：
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf libudev-dev
  ```

#### 构建与启动

```bash
# 1. 安装依赖
npm ci

# 2. 启动桌面端开发模式
npm run tauri:dev

# 3. 编译桌面端正式安装包（产物位于 src-tauri/target/release/bundle/）
npm run tauri:build

# 4. 或仅启动 / 构建 WebUI 浏览器版（http://localhost:3000）
rustup target add wasm32-unknown-unknown
npm run dev:web
npm run build:web
```

<details>
<summary>构建排障提示（Linux inotify 配额与镜像源说明）</summary>

- **Linux `Too many open files`**：若系统 `fs.inotify.max_user_instances` 偏低，可临时提高后以普通用户重新构建：
  ```bash
  sudo sysctl fs.inotify.max_user_instances=1024
  npm run tauri:build
  ```
- **依赖源**：默认使用 npm 官方源和 crates.io。需要加速时，请参照[本机配置说明](CONTRIBUTING.md#1-开发环境准备)。

</details>

---

## 5 分钟首次调试流程

1. **选择目标与调试器**：在顶部工具栏选中已枚举的 ProbeX 调试器、目标开发板（如 `HPM5100EVK`）及接口/频率，点击 **连接**。
2. **加载固件**：点击 **打开 ELF**（或直接拖入带 `-g` 调试信息的 `.elf`），工作台自动解析符号并按需加载本机 DWARF 源码。
3. **下载并停在 `main`**：点击 **下载并调试**（`Ctrl+F5`），自动按物理地址下载 RAM 或确认后增量烧录 Flash XIP，并自动停在 `main`。
4. **单步与观测**：使用 `F10 / F11 / Shift+F11` 单步调试；在源码中悬停查看变量，在 **Watch / Locals** 开启 `Live 20 Hz` 或一键拉起 **SignalWave** 实时波形。
5. **可选联动**：点击顶部 **MCP** 启用 AI 协同调试，或在 **Hardware & Flash** 启动内置 GDB 服务接入 VS Code。

---

## 常用快捷键

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+K` / `Cmd+K` | 打开全局命令、函数符号、源码文件与外设搜索面板 |
| `Ctrl+F5` | 下载当前 ELF 并开始调试 |
| `F5` | 继续运行（Run） |
| `F6` | 暂停目标（Halt） |
| `F10` | 源码步过（Step Over） |
| `F11` | 源码步入（Step Into） |
| `Shift+F11` | 步出当前函数（Step Out） |

---

## 文档导航

| 文档 | 说明 |
| --- | --- |
| [docs/README.md](docs/README.md) | 文档总索引 |
| [docs/user-guide.md](docs/user-guide.md) | 完整产品使用手册（源码、Watch、SignalWave、RTOS/SystemView、SVD、RTT、GDB、多屏弹窗） |
| [docs/desktop-mcp.md](docs/desktop-mcp.md) | AI 协同调试（MCP）配置指南与工具参考 |
| [docs/targets.md](docs/targets.md) | 支持芯片/开发板列表、动态能力矩阵与目标移植指南 |
| [docs/cortex-catalog-coverage.md](docs/cortex-catalog-coverage.md) | Cortex-M 内置 Flash 算法目录与开发板覆盖说明 |
| [docs/gdb-vflash.md](docs/gdb-vflash.md) | 内置 GDB `vFlash` 烧录与 HPM XPI 断点说明 |
| [docs/web-parity.md](docs/web-parity.md) | WebUI 构建、只读 Bridge 与双端真机回归说明 |
| [docs/hardware-verification.md](docs/hardware-verification.md) | 无硬件 CI 范围、实板预检脚本、手动回归清单与记录模板 |
| [docs/architecture.md](docs/architecture.md) | 前端 Dockview 与 Rust 引擎分层架构总览 |
| [docs/debug-command-order.md](docs/debug-command-order.md) | 桌面调试状态机、流水线与控制权工程规范 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开源贡献、代码规范与 PR 指南 |

---

## 开源许可与第三方声明

- ProbeX Insight 项目源码采用 [BSD 3-Clause License](LICENSE)。以下内置资源另附许可声明。
  - [ProbeX 目录数据许可声明](docs/PROBEX-SOLUTION-NOTICE.txt)
  - [内置 XPI Flash 加载器许可声明](public/loaders/LICENSE.txt)
  - [Cortex-M 第 05 至 09 批算法许可及来源](public/dfp-flash-NOTICE.txt)
- 欢迎通过 Issue 与 Pull Request 反馈问题、提交新芯片适配或参与功能开发，请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。
