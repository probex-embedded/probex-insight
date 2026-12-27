<p align="center">
  <img src="public/icon.png" alt="ProbeX Insight Logo" width="92" height="92" />
</p>

<h1 align="center">ProbeX Insight</h1>

<p align="center">
  <strong>面向 HPMicro RV32、Arm Cortex-M 与 WCH RISC-V（实验性）的开源调试工作台</strong>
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

## 第一次调试

Desktop 和 WebUI 都能调试 HPMicro RV32、Arm Cortex-M 与实验性的 WCH RISC-V。需要实时 GDB 或 MCP 时，选 Desktop。

接好 ProbeX OB、Lite 或 Plus。在顶栏选探针、开发板或芯片，再核对接口和频率。根据你要调试的固件和目标，选一个入口。

| 你想做什么 | 点哪个按钮 |
| --- | --- |
| 调试板上已有的固件（HPMicro / Cortex-M） | **附加到目标**。支持直接附加的目标不会下载、复位或主动暂停。目标已绑定调试脚本时，**连接并暂停**和**下载并调试**会自动执行脚本。某些脚本会使直接附加不可用。 |
| 调试 WCH RISC-V（实验性） | **连接并暂停**（SDI / RVSWD）。初始化需写调试配置，不支持无扰附加，也暂未开放 GDB、数据观察点、复位和 Flash 断点。 |
| 运行新编译的固件 | 打开 ELF，点 **下载并调试**（`Ctrl+F5`）。无需先附加。工作台按加载地址选择 RAM 或 Flash。写 Flash 前请核对目标和地址，确认后才会擦写。 |

附加时可以打开 ELF 查看符号和源码。**未验证** 表示还不能确定 ELF 与板上固件一致。反汇编显示的是 ELF 里的指令，不能用它核对板上内容。下载后，只有调试流程支持且 ELF 含 `main` 符号时，才会自动停在 `main`（WCH RISC-V 下载后保持暂停，不自动运行到 `main`）。

点 **释放目标** 可保留探针的 USB 连接。USB 重新连上后，目标仍未附加。要继续调试，请手动附加。

## 我的板子能做什么？

- **HPMicro RV32** 支持 JTAG / cJTAG、RAM 下载和 XPI Flash 烧录。HPM6300 / HPM6700 可分别配置 XPI0 和 XPI1。HPM5E00 可选 XPI0 和 Hybrid 窗口。
- **Arm Cortex-M** 按芯片选择 SWD 或 JTAG。烧录前核对处理器、安全域和 Flash 区域。内置目录涵盖 22 家厂商、7,193 条器件/处理器记录、8,086 个 Flash Bank 和 543 个去重后的开发板名称。多核芯片可能占多条记录，多个型号也能共用同一算法。
- **WCH RISC-V（实验性）** 通过 SDI 或 RVSWD 连接，目录包含 114 条查阅项，其中 106 条实验性支持调试和 RAM 下载（103 条随包提供 Flash 加载器，另 3 条需本地构建）。ProbeX OB 暂未启用 WCH。详见 [WCH RISC-V 目录与验证边界](docs/wch-riscv.md)。

查[目标能力](docs/targets.md)确认接口和烧录方式，查[目录说明](docs/cortex-catalog-coverage.md)了解算法选择。目录记录数不等于算法数，也不等于通过[实板验证](docs/hardware-verification.md)的型号数。

## 选 Desktop 还是 WebUI？

两端共用调试和烧录算法，各自管理探针连接。

| 功能 | Desktop | WebUI |
| --- | --- | --- |
| 探针连接 | Windows、macOS、Linux 原生 USB。以太网探针可从顶栏扫描或手动添加，也可通过 `PROBEX_TCP` 指定地址。参见[连接指南](docs/user-guide.md#2-选择目标芯片与连接调试器) | WebUSB + Rust/WASM。使用支持 WebUSB 的浏览器，在 HTTPS 或 localhost 下授权探针 |
| Cortex-M 烧录 | 内置算法，也可导入 CMSIS DFP / J-Link 包 | 内置算法，浏览器需支持 WebAssembly JSPI |
| 源码 | 在已授权目录中按需查找 | 授权挂载本地源码目录一次即可按需加载，也可手动 `+ 源码` |
| GDB / MCP | 本机实时服务 | [可选桥接](docs/web-parity.md)只提供已暂停的 RV32 快照，不能控制执行或写入目标 |

- **GDB 下载**。Desktop 的 [`vFlash`](docs/gdb-vflash.md) 在支持的 HPM XPI 和 Cortex-M Flash 配置（含手动选择且无需目标脚本的外部 DFP 算法）上默认开启，启用时须使用 Hardware 断点策略。HPM5100EVK 已通过实板验证，其他支持的配置仍为实验性。
- **服务与采集**。同一工作台的面板共享探针会话，部分操作互斥。开始 SystemView 采集前先停止 GDB 服务。在 [MCP](docs/desktop-mcp.md) 中停止服务或取消运行都不能急停硬件，也无法撤销已下发的操作。

## 调试与采集

- **源码与变量**。在 Source、Mixed、Split 和 Disassembly 间切换。变量和调用栈能显示多少，取决于 DWARF 信息、编译优化和当前停点。Trace 保留最近 256 个停点或单步采集的 PC 值，无法还原连续指令流。
- **断点**。支持条件断点和日志点。部分 HPM XPI 和 Cortex-M 配置还支持 Flash 软件断点（详见 [Cortex-M Flash 软件断点审核](docs/cortex-debug-flash.md)）。
- **Watch 与波形**。Live Watch 目标刷新率为 20 Hz。SignalWave 最多 8 通道，Live Scope 可选采样率最高 200 kHz（5 µs），支持上升沿/下降沿触发和 CSV / VCD 导出。Cortex-M 可由探针采样或主机轮询，实际速率取决于探针、链路和采样配置。RV32 上观察缓存数据时，请核对 SBA 读取与停机刷新的差别。
- **RTOS**。暂停后可查看 FreeRTOS、ThreadX、µC/OS-III、RT-Thread 等系统的任务。识别 NuttX 需要 ELF 提供 `g_tcbinfo`，还要有 `g_running_tasks` 或 `g_readytorun`。只有能确定栈边界时才可估算栈水位。
- **诊断**。可查看 SVD 外设寄存器、RTT 输出并解码 SWO/ITM 数据。解码功能不代表探针能直接采集 SWO 引脚信号。`.probex-dump` 离线回放目前仅支持 HPM RV32。
- **多屏**。右键点击标签页分离面板，关闭独立窗口即可回挂。WebUI 需允许弹窗。操作步骤见[使用指南](docs/user-guide.md)。

## 安装与构建

### 方式一：下载预编译安装包（推荐）

从 [GitHub Releases](https://github.com/probex-embedded/probex-insight/releases) 下载对应平台的安装包。

- **Windows**：`.exe` (NSIS) / `.msi`
- **macOS**：Universal `.dmg`（Apple Silicon & Intel）
- **Linux**：`.deb` / `.AppImage` / `.rpm`

从 v0.3.0 起，带更新签名的桌面版会在启动后和每隔 6 小时检查 GitHub 最新正式版。点击左上角图标可手动检查，或点击“新版本”下载更新。验证签名后，保存工作、停止 GDB 服务并断开探针，再选择“安装并重启”。关闭应用会清除已下载的更新包。旧版用户需先手动安装一次支持更新的版本。[发布配置](docs/desktop-updates.md)

> **Linux** 下载 [99-probex-usb.rules](https://raw.githubusercontent.com/probex-embedded/probex-insight/main/src-tauri/resources/99-probex-usb.rules)，在保存文件的目录运行以下命令。
> ```bash
> sudo install -m 644 99-probex-usb.rules /etc/udev/rules.d/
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
| [docs/wch-riscv.md](docs/wch-riscv.md) | WCH RISC-V 目录、实验性下载范围与验证边界 |
| [docs/cortex-catalog-coverage.md](docs/cortex-catalog-coverage.md) | Cortex-M 内置 Flash 算法目录与开发板覆盖说明 |
| [docs/cortex-debug-flash.md](docs/cortex-debug-flash.md) | Cortex-M Flash 软件断点兼容性审核与支持范围 |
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
  - [WCH ISP 加载器许可声明（Apache-2.0）](public/loaders/wch-isp-LICENSE.txt)与[来源说明](public/loaders/wch-isp-NOTICE.txt)
  - [Cortex-M 第 05 至 09 批算法许可及来源](public/dfp-flash-NOTICE.txt)
- 欢迎通过 Issue 与 Pull Request 反馈问题、提交新芯片适配或参与功能开发，请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

### SWD 链路检查

使用支持 DAP 批处理的探针，在桌面端暂停 ARM SWD 目标，点击“SWD 链路检查”校验 256 次 DPIDR 读取。GDB 接管连接时，在暂停状态执行 `monitor swd-check 513`（默认 256，范围 1 至 4096）。结果包含包数和微秒耗时。TCP 仅对独立身份读取启用最多四包预读。
