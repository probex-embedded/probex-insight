# 支持的 SoC、能力矩阵与目标移植指南

ProbeX Insight 是通用的嵌入式 ELF 调试工作台，当前版本正式支持 **HPMicro RISC-V（RV32）全系列** SoC（涵盖 HPM5100、HPM5300、HPM5E00、HPM6200、HPM6300、HPM6700/6400、HPM6800、HPM6E00、HPM6P00 系列及 12 款官方 EVK 开发板），并内置 **ARM Cortex-M** 调试与 Flash 烧录支持（7,192 条内置器件/处理器记录、543 款开发板与外部 CMSIS DFP 导入；当前为模型验证状态，待实板验证）。所有 HPMicro 目标均使用统一的目标档案、能力协商模型与统一 XPI Flash 加载器。

---

## Cortex-M 支持（模型 / 目录 / 实板状态）

Cortex-M 支持分为三类，界面与文档明确区分，**尚未在真实 Cortex-M 板卡与厂商 DFP 包上完成实板验证**：

- **模型验证（`model`）**：内置目录/模型条目及 `STM32F103ZET6`（Cortex-M3、512 KiB Flash、64 KiB SRAM、2 KiB 擦除页）路径。STM32F1 路径在附加后校验 `DBGMCU_IDCODE` 与 Flash 容量（器件 ID `0x414`），使用 `ProbeX-STM32F1-2K.FLM` 执行解锁、按页擦除、编程与回读校验；算法加载前校验 SHA-256。ELF Flash 段按 2 KiB 页规划，SRAM 段单独写入，越界/重叠镜像在擦除前拒绝。该路径已通过 TS 单测、Rust mock HIL 与状态机测试，**待实板验证**。
- **仅目录（`catalog`）**：从用户导入的 CMSIS DFP/J-Link 包解析出的器件。目标选择器与 DFP 包面板显示“仅目录 / 待实板”标记；导入包保留原始 Flash 算法、脚本与版本信息，编程前校验 CPUID 身份、TrustZone/安全状态与 Secure Flash 归属。**待厂商包与实板验证**。
- **已验证（`verified`）**：当前没有任何 Cortex-M 条目标记为已验证。

### 内置 Cortex-M 烧录流程

在 WebUI 或 Desktop 的目标选择器中打开 **Cortex-M / DFP…**，选择内置算法。当前包含 7,192 条器件与处理器记录，均可直接选择，无需另行提供 DFP。多核器件按处理器分别计数，全部标为模型验证。

1. 搜索厂商、系列、型号、处理器或 AP。可选 TrustZone 内核需明确选择当前安全状态。
2. 对同一处理器、AP 和安全状态下的多个独立区域，可选 **按地址自动选择**。例如 MKE14Z128VLH7 可同时写入从 `0x00000000` 开始的程序区和从 `0x10000000` 开始的数据区。手动指定算法时，所有镜像段必须在该算法覆盖范围内。同地址的多种 Flash 和板载外部存储需要明确选择板上对应的算法。切换 AP 后请重新选择处理器。
3. 连接探针并停止采样。加载 ELF，或在硬件面板的“其他烧录选项”中选择 HEX、BIN。BIN 需要核对起始地址。单段可跨越连续区域，分散的镜像段可以跳过空洞。任何一段落入空洞、命中多个算法或同时使用同一物理存储的两个地址视图，都会在烧录前被拒绝。
4. 核对文件、范围、目标、AP 和算法后确认。引擎完成烧录和校验后重新连接，复位暂停并恢复调试资源。纯 RAM 下载仍走 RAM 写入和校验流程。

引擎会先检查所有涉及区域的地址、擦除几何和工作区配置，再在同一调试会话中依次擦除、写入和校验。运行中取消或目标报错会停止后续区域，已经写入的内容不会回滚。重新烧录前请检查目标状态。

WebUSB 烧录的构建和浏览器要求见[双端验证说明](web-parity.md)。Desktop 另支持安装外部厂商包。

已接入的 Cortex-M 调试能力（Rust 引擎 + 模型/Mock HIL 验证）：

- **调试与烧录引擎**：`probex-cortex` 驱动 AP 安全视图映射（AHB3/AHB5/AXI/APB CSW 安全位、AP IDR 类型）、TrustZone 双视图寄存器读取与恢复、DSCSR 当前安全态、Secure Flash 归属检查、DFP 动态算法序列与查询（截止时间/取消/断开中止）、Flash 进度与取消、FLM 前后 FPU/Helium 寄存器与 M7 缓存维护、ES/CSW 还原。
- **内核差异**：Cortex-M0/M0+ 无 DWT 数据观察点、M23 受限观察点槽位、M33/M35P/M42/M52/M55/M85/STAR-MC1/2/3 CPUID 身份与架构/TrustZone/FPU/DSP/Helium/Cache 能力模型。
- **统一调试路径**：内核 Halt/Resume/Step/Reset-Halt、寄存器读写、内存读写、FPB 断点、DWT 观察点、AP 选择与多核切换/停驻均经 Rust 引擎；内置 GDB RSP 支持 `ARM_CORTEX_M`（寄存器、内存、FPB/DWT 断点观察点、step/continue、线程视图）；MCP 支持 ARM 会话、单步、硬件断点/观察点目标、内存/表达式查询与 RAM 恢复。
- **观测链路**：ARM RTT 上下行、Live Watch/周期采样、SWO/ITM 目标侧初始化（`swo <cpu_hz> <baud_hz>` 初始化脚本）、串口/Semihosting 字节流进入 SWO/ITM 解码存储链路（Halt 时捕获 BKPT 0xAB）。
- **未完成 / 待实板**：真实 ProbeX 固件下的 Cortex-M SWO 硬件线采集、厂商 DFP 包全流程（多核处理器分组与真实 FLM/DFP 序列）、真实目标 TrustZone 安全调试解锁与 Secure Flash 编程。所有上述条目在实板通过前保持“模型/待实板”标注，不写入已验证记录。

---

## 1. 支持的 SoC 系列与开发板

| 芯片系列 | 内核数 | 内核 ISA（按厂商 `coreArch` 规范化） | 内置开发板 | 内存映射 | 下载与复位 |
| --- | :---: | --- | --- | --- | --- |
| **HPM5100 系列** | 1 | RV32IMAFC + Zba/Zbb/Zbc/Zbs + XAndes（D25，单精度 FPU） | `hpm5100evk`（支持 cJTAG OScan1） | `hpm5151` | RAM 下载 + 统一 XPI Flash（`0xF00E0000`，`0xFCF90002 / 0x5 / 0x1000`）；复位策略 `ndm` |
| **HPM5300 系列** | 1 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D25） | `hpm5301evklite`、`hpm5300evk` | `hpm5301` / `hpm5361` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90002 / 0x5 / 0x1000`） |
| **HPM5E00 系列** | 1 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D45） | `hpm5e00evk` | `hpm5e31` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，支持 `0x80000000` 与混合 Bank `0xB0000000`） |
| **HPM6200 系列** | 1–2 | RV32IMAFDC + XAndes（D45） | `hpm6200evk` | `hpm6280` | RAM 下载 + 统一 XPI Flash（`0xF3040000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6300 系列** | 1 | RV32IMAFDC + XAndes（D45） | `hpm6300evk` | `hpm6360` | RAM 下载 + 统一 XPI Flash（`0xF3040000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6700/6400 系列** | 1–2 | RV32IMAFDC + XAndes（D45） | `hpm6750evk`、`hpm6750evk2`、`hpm6750evkmini` | `hpm6750` | RAM 下载 + 统一 XPI Flash（`0xF3040000`，`0xFCF90001 / 0x7 / 0x0`）；HPM6750 系列双核型号支持 CPU1 停驻释放 `rom-park-v1`（其他双核型号可切换 Hart，停驻释放待实板验证） |
| **HPM6800 系列** | 1 | RV32IMAFDC + XAndes（D45） | `hpm6800evk` | `hpm6880` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6E00 系列** | 2 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D45） | `hpm6e00evk` | `hpm6e80` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6P00 系列** | 1–2 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D45） | `hpm6p00evk` | `hpm6p81` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90002 / 0x5 / 0x1000`） |

> **说明**
> - **实板验证状态**：当前公开提交记录中包含实板回归结果的平台为 **HPM5100EVK**（ProbeX OB，25 MHz JTAG，含 5 kHz 波形采样）与 **HPM6E00EVK**（ProbeX Lite，20 MHz JTAG，含时钟回退与波形采样）。其余目录目标已通过目录参数、内存/缓存策略、XPI 配置与脚本化测试校验，但未逐一列入公开实板回归记录；2026-12-17 已在分支上以 ProbeX OB `PXOB-8B645F04` + HPM5100EVK 完成除 HPM6750 双核外的全功能实板回归（含 cJTAG、RTT、Flash XPI 擦写与恢复、UART、RTOS/SystemView、SignalWave、SVD、GDB、MCP、源码步进；见[实板验证指南](hardware-verification.md)）；其余实板项目在实板上使用前请按该指南与第 5 节流程验证。
> - **统一 XPI Flash 加载器与自动探测**：HPMicro 全系列目录目标共用同一个位置无关的 RV32 统一加载器镜像 [`public/loaders/hpm_xpi_flash.bin`](../public/loaders/hpm_xpi_flash.bin)（SHA-256 校验固定）。运行时由 [`src/engine/hpmXpiLoader.ts`](../src/engine/hpmXpiLoader.ts) 传入目标显式声明的 `flash_init(flash_base, header, opt0, opt1, controller_base)` 配置参数，经目标 BootROM API 自动探测板载 NOR Flash 的容量、页大小与扇区大小（`flash_get_info`），再执行增量擦除、编程与回读校验，并在加载器占用 Core 0 ILM 时优先使用 Program Buffer 访问 CPU 本地内存。
> - **调试接口**：HPMicro 全系列支持 4 线 JTAG；仅 **HPM5100 系列**支持 2 线 cJTAG（OScan1），其余系列（含 HPM6200、HPM6700/6400 等）均不支持 cJTAG。
> - **芯片模式与开发板模式的区别**：开发板模式额外声明板载 NOR Flash 标称容量，下载前即可按板卡容量静态预检；芯片模式适用于自定义板卡，静态放行控制器地址窗口并在连接后以 `flash_get_info` 实测容量为准校验镜像范围。
> - **固件下载**：所有 HPMicro 目录目标在探针固件支持复位事务（`resetTransaction`）与 `FENCE.I`、选中核 0 且未处于波形采样时，均支持 RAM 映像下载与统一 XPI Flash 烧录。
> - **RTOS ABI**：所有 HPMicro 目录目标统一配置 `andes-rv32` RTOS ABI，可识别 FreeRTOS / ThreadX / µC/OS-III / RT-Thread 等已适配端口；具体功能仍取决于固件符号与目标能力位。
> - 多款 HPMicro SoC（包括 HPM5100 与 HPM6700/6400 等系列）共用相同的 JTAG IDCODE（`0x1000563D`）；连接前请在顶栏或 **Hardware & Flash** 核对所选的具体目标型号。
> - 协议与解析层（ELF/DWARF/SVD/FLM）同时支撑 HPMicro RV32 全系列与内置 ARM Cortex-M 路径（后者当前为模型验证状态，见上方「Cortex-M 支持」章节），并可按第 5 节移植指南扩展其他架构。
> - **ISA 元数据与校验模式**：各系列的 `coreArch` 由 `hpm_socs.yaml` 同步写入 `hpm-catalog.json`，目标选择器展示该 ISA 并自动应用到 ELF Inspector。ISA 面板提供“自动（显示覆盖）”（合并 SoC、ELF 属性与已解码指令，不报超出）、“按所选 SoC 校验”（仅以目标 ISA 为基线标出超集指令）以及由目标目录动态生成的 HPMicro 家族预设（D25 / D45+B / D45，含 `XAndes` 开关）；HPM5100（D25）仅支持单精度 FPU（HPM SDK 禁止 double FPU），目标校验基线不启用 D。

### 1.1 统一内存映射与缓存策略

前后端统一读取 [`src-tauri/src/hpm-catalog.json`](../src-tauri/src/hpm-catalog.json)（同步自 `probex-solution` 的 `boards.json` `workspace` 定义），获取各系列的片上 RAM 区间、硬件非缓存属性（`uncached`）与必要的 SBA 总线地址转换。区间为半开区间 `[start, end)`：

- 硬件固定非缓存的 `ILM`、`DLM`、`AHB SRAM` 默认允许运行态 SBA 实时采样（Live Watch / SignalWave）；
- 受 PMA 配置影响的 `AXI` / `Shared` / `APB` 等区域运行态默认禁止后台 SBA 读取，需停机经 Program Buffer 读取，或由 ELF `.noncacheable*` 段显式声明。

### 1.2 HPM6300 和 HPM6700 双 XPI 下载

WebUI 和 Desktop 支持目录中的 HPM63xx、HPM67xx 芯片。板卡配置覆盖 `hpm6300evk`、`hpm6750evk`、`hpm6750evk2` 和 `hpm6750evkmini`。CLI 和 GDB 使用同一组板卡配置。双 XPI 路径已通过模拟测试，仍待实板验证。

| 区域 | 映射起址 | 控制器 | 配置 |
| --- | --- | --- | --- |
| XPI0 | `0x80000000` | `0xF3040000` | 沿用目标参数和板载容量限制 |
| XPI1 | `0x90000000` | `0xF3044000` | 可选外接 NOR，独立自动探测，软件窗口上限 32 MiB |

WebUI 和 Desktop 首次选择双控制器芯片或开发板时只勾选 XPI0。勾选框决定允许烧录的窗口，点击名称切换参数页。两个控制器独立保存参数。ELF 预览会提示未勾选的窗口，整笔下载在擦除前中止。更改窗口或参数后需重新确认下载。如果双窗口目标的已保存配置无效，请重新勾选并保存。

镜像按物理加载地址分区，各区依次复用同一份加载器。只写 XPI0 时无需连接 XPI1。跨区镜像在首次擦除前探测两颗 NOR，地址空洞、无响应或容量不足会中止下载。已完成的擦写无法自动回滚。XPI0 的自定义参数只应用于 XPI0。可选区域由 [xpi-secondary.json](../src-tauri/vendor/probex-host-tools/crates/probex-targets/xpi-secondary.json) 定义。

CLI 可用 `probex-cli --device hpm6300evk flash app.elf`，也支持 Intel HEX。单独写入 XPI1 的 BIN 文件时指定 `--base 0x90000000`。多段下载强制回读校验。Desktop 的 [GDB 下载](gdb-vflash.md) 要求 4 KiB 擦除扇区，按 GDB 请求重建擦除扇区。

### 1.3 HPM5E00 混合模式与 Cortex-M 地址别名

HPM5E00 芯片和 HPM5E00EVK 默认同时勾选 XPI0（`0x80000000`）与 XPI0 Hybrid（`0xB0000000`）。两者共享 `0xF3000000` 控制器及同一组配置字。可按镜像的加载地址使用任一窗口，也可只勾选一个。单次下载混用这两个窗口会在擦除前中止。

对于支持可选 TrustZone 的 Cortex-M 目标，先选择与芯片实际配置匹配的安全状态。按地址自动选择只在同一 AP 和安全状态内匹配算法。对目录明确标注为同一物理区域的多个地址别名，每次下载只能使用一个别名。

---

## 2. 调试器支持与动态能力矩阵

ProbeX Insight 支持原生 ProbeX USB V2.0 调试器（如 **ProbeX OB**、**ProbeX Lite**、**ProbeX Plus**）。连接后，工作台通过 [`deviceCapabilities.ts`](../src/engine/deviceCapabilities.ts) 依据「目标档案 × 调试接口 × 调试器固件声明的能力位」一次性解析出本次会话的可用功能，并在 **Hardware & Flash** 展示能力摘要：

| 功能模块 | 启用前提条件 |
| --- | --- |
| **运行控制 / 单步** | HPMicro：调试器支持 RV32 执行控制与 `STEP` 能力；Cortex-M：探针支持 Arm SWD / Arm JTAG CoreSight 访问 |
| **复位（Reset）** | HPMicro 目标配置 `reset: 'ndm'` 时需固件支持复位事务（`resetTransaction`），其余目标只需运行控制；Cortex-M 经 CoreSight `AIRCR` / `nRESET` 复位暂停 |
| **Live Watch (20 Hz)** | HPMicro：固件支持强制 SBA 读取（`MEMORY_SBA_ONLY`），可缓存或未确认属性的 RAM 自动降级为停机 Program Buffer 读取；Cortex-M：基于内置器件 SRAM 范围表（`cortex-sram.jsonl`）经 MEM-AP 读取 |
| **SignalWave 波形采样** | HPMicro：固件支持周期区域采样（`0x2D`）；Cortex-M：探针支持 Arm 周期采样且地址位于器件 SRAM 范围；启动时目标处于运行态且至少勾选 1 个可采样标量通道 |
| **SEGGER RTT 终端** | 固件支持通过 SBA（HPMicro）或 MEM-AP（Cortex-M）读取控制块描述符；上行轮询与下行发送按能力位分别判断 |
| **SEGGER SystemView** | Desktop 原生 USB + 双向 RTT 能力 + 已声明目标内存映射 + 停止内置 GDB 服务 + 固件含 `SysView` RTT 通道（支持双向 SBA RTT 的 HPM WebUSB 亦可在浏览器实时采集） |
| **RTOS Awareness** | 目标已连接且目标档案配置了 `rtosAbi`（HPMicro 全系列配置 `andes-rv32`） |
| **内置 GDB RSP 服务** | Desktop 原生 USB + 运行控制 + 已声明目标内存映射，目标暂停后可启动；支持 `RISCV_RV32` 与 `ARM_CORTEX_M`，HPMicro 单核/双 XPI 板卡可显式勾选开启 `vFlash` 烧录与 XPI 软件断点（见 [gdb-vflash.md](gdb-vflash.md)） |
| **固件下载（RAM）** | HPMicro：目标档案支持 + 真实硬件链路 + 固件支持复位事务与 `FENCE.I` + 当前选中核 0 + 未处于波形采集中；Cortex-M：支持纯 RAM 写入与回读校验 |
| **Flash 烧录** | HPMicro：在上述条件基础上具备显式 XPI Bank 参数（统一加载器 `xpi-v1`，支持 HPM6300/6700 双 XPI 与 HPM5E00 混合窗口）；Cortex-M：通过内置 FLM 算法目录或外部 DFP 包按单/多区域规划擦写与校验 |
| **多核切换** | 目标配置包含多核拓扑 + 未处于周期波形采集中 |

---

## 3. 浏览器 WebUSB 与桌面端能力差异

| 功能 | 浏览器 WebUSB | Desktop |
| --- | --- | --- |
| 连接与调试 | 需要支持 WebUSB 的浏览器、安全上下文和设备授权。可执行目标支持的运行控制、寄存器与内存访问 | 原生 USB 枚举与会话管理，支持原生单步采集 |
| ELF 与源码 | 手动提供文件，使用 TypeScript 解析。DWARF 5 的 `strx`、`addrx` 索引和复杂变量位置可能无法还原 | 使用 object 和 gimli，支持授权目录内按需关联源码及优化变量求值 |
| 调用栈 | 支持基础 CFI 回溯，优化代码的帧和局部变量可能不完整 | 原生回溯与任务上下文解析，支持更多位置表达式 |
| 采集与外部工具 | RTT 取决于探针能力。无原生 SystemView 采集、内置 GDB 服务或本机 MCP | 支持符合条件的 SystemView 采集、GDB 服务及本机 MCP，LAN 禁用 |

两端都需要手动选择目标。具体能力取决于目标配置、固件和探针。

---

## 4. 目标目录元数据（`hpm-catalog.json`）

`src-tauri/src/hpm-catalog.json` 同步自探针固件的目标目录（`probex-solution/host-tools/crates/probex-targets` 的 `boards.json` 与 `xpi_manifest.json`，许可声明见 [PROBEX-SOLUTION-NOTICE.txt](PROBEX-SOLUTION-NOTICE.txt)），提供 HPMicro 全系列的芯片 RAM 基础区间、开发板型号、Flash 容量与 XPI 配置参数等元数据。

- **运行时加载方式**：Rust（[`debug_session.rs`](../src-tauri/src/debug_session.rs)）与 TypeScript（[`targetRegions.ts`](../src/engine/targetRegions.ts)）统一直接读取 `hpm-catalog.json` 中由 `boards.json` `workspace` 同步生成的完整 RAM 区间、缓存属性（`uncached`）、SBA 总线别名（`bus`）与 IDCODE，无需任何针对单个板卡的手工覆盖表。
- **支持范围**：目录中的全部 HPMicro 芯片与开发板均作为本项目支持目标启用；`sync-hpm-catalog.mjs` 会交叉校验 `xpi_manifest.json` 的 `flash_banks` 与 `flash_configurations` 并写入 `xpiBanks`，`targetProfile.ts` 自动为每个目录目标生成内存、核拓扑、IDCODE、RTOS ABI 与统一 `xpi-v1` 参数档案（HPM6400 与 HPM6700 属同一 HPM6700/6400 系列，共享相同的内存映射与 XPI0 参数）。

日常构建直接读取仓库内置 JSON，无需相邻仓库。如需同步或校验上游目录数据：

```bash
# 默认从相邻目录读取，也可通过 PROBEX_SOLUTION 指定路径
node scripts/sync-hpm-catalog.mjs
node scripts/sync-hpm-catalog.mjs --check
```

---

## 5. 新增目标 SoC / 开发板移植指南

如需为新的 SoC 或开发板添加正式支持，请按以下 5 个步骤提交改动：

1. **注册目标与显式档案**：
   - 在 [`src/engine/chipDatabase.ts`](../src/engine/chipDatabase.ts) 注册设备基本信息，并在 [`src/engine/targetProfile.ts`](../src/engine/targetProfile.ts) 为其配置核拓扑（`cores`）、内存表键（`memory`）、复位策略（`reset`）、副核释放策略（`release`）、IDCODE 与 RTOS ABI（`rtosAbi`）。只有显式配置的目标才会启用副核释放或下载算法；
   - HPMicro 新板卡/SoC 无需重新编译 Flash 加载器二进制：在 `probex-solution` 的 `boards.json` 与 `xpi_manifest.json` 中声明 `flash_banks` / `flash_configurations` 后，运行 `node scripts/sync-hpm-catalog.mjs` 即可将 `xpiBanks` 参数同步至 [`src-tauri/src/hpm-catalog.json`](../src-tauri/src/hpm-catalog.json)，由统一加载器 [`src/engine/hpmXpiLoader.ts`](../src/engine/hpmXpiLoader.ts) 传入 `flash_init` 并自动探测板载 Flash；切勿根据地址或共享 IDCODE 猜测控制器基址与选项字；
   - 在 [`src/engine/platform.ts`](../src/engine/platform.ts) 确认当前版本开放的目标支持列表（HPMicro RV32 全系列），并同步更新本文件第 1 节的支持列表。
2. **同步前后端共享内存映射与缓存策略**：
   - 在 `probex-solution` 的 `boards.json` `workspace` 中声明该系列的全部片上 RAM 区间、`cpu_cache` 标志及（仅在存在 SLV 别名窗口时）每核 `sba_start`，再运行 `node scripts/sync-hpm-catalog.mjs` 同步至 [`src-tauri/src/hpm-catalog.json`](../src-tauri/src/hpm-catalog.json)；
   - Rust（`debug_session.rs`）与 TypeScript（`targetRegions.ts`）共用同一份 `hpm-catalog.json`；未声明 `uncached` 的 RAM 区域默认不会参与运行态 SBA 批量采样。
3. **映射协议能力位（不要按产品名硬编码）**：
   - 协议位解码统一放在 [`src/engine/rvCapabilities.ts`](../src/engine/rvCapabilities.ts)，会话能力组合放在 [`src/engine/deviceCapabilities.ts`](../src/engine/deviceCapabilities.ts)；通用操作不得依赖调试器名称或序列号分支判断。
4. **核对 RTOS 栈布局（如适用）**：
   - 在 [`src/engine/rtosAbi.ts`](../src/engine/rtosAbi.ts) 维护任务与保存寄存器上下文布局。FreeRTOS 优先读取 DWARF 结构体偏移，仅在移植层与 ELF 符号匹配时解析保存寄存器。
5. **补齐测试与回归**：
   - 补充 `tests/` 前端单元测试与 `src-tauri/` Rust 单元测试，确保全部 CI 检查通过。
