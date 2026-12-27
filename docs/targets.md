# 支持的 SoC、能力矩阵与目标移植指南

ProbeX Insight 是通用的嵌入式 ELF 调试工作台，当前版本支持 **HPMicro RISC-V（RV32）全系列** SoC（涵盖 HPM5100、HPM5300、HPM5E00、HPM6200、HPM6300、HPM6700/6400、HPM6800、HPM6E00、HPM6P00 系列及 12 款官方 EVK 开发板）、**ARM Cortex-M** 调试与 Flash 烧录（内置 22 家厂商、7,193 条器件/处理器记录、543 款开发板，Desktop 另支持外部 CMSIS DFP / J-Link 包导入），以及 **WCH RISC-V（实验性）** 调试与下载（见 [WCH RISC-V 目录与验证边界](wch-riscv.md)）。所有 HPMicro 目标均使用统一的目标档案、能力协商模型与统一 XPI Flash 加载器。

---

## 1. ARM Cortex-M 支持（内置目录与外部 DFP）

ProbeX Insight 在桌面端与浏览器 WebUSB 中内置了统一的 Rust `probex-cortex` 引擎，覆盖 **22 家厂商、7,193 条器件/处理器记录（8,086 个 Flash Bank）** 与 **543 款开发板（560 个选项，涵盖 ST、NXP、Silicon Labs、ArteryTek、GigaDevice 等厂商）**，另保留单独的 `STM32F103ZET6` 固定档案（Cortex-M3、512 KiB Flash、64 KiB SRAM、2 KiB 页，`ProbeX-STM32F1-2K.FLM` + SHA-256 与 `DBGMCU_IDCODE` 校验）；Desktop 还支持导入外部 CMSIS DFP / J-Link 包（编程前校验 CPUID 身份、TrustZone 安全状态与 Secure Flash 归属）。详细目录分布见 [Cortex-M 目录覆盖说明](cortex-catalog-coverage.md)。

### 1.1 内置 Cortex-M 厂商与器件总览（22 家厂商 / 7,193 条记录 / 8,086 个 Flash Bank）

下表汇总当前随 Desktop 与 WebUI（`probex-cortex.wasm`）内置分发的全部 22 家 ARM Cortex-M 厂商（完整逐 Bank 清单见 [cortex-debug-flash.tsv](cortex-debug-flash.tsv)，开发板与 Flash 断点覆盖见 [Cortex-M 目录覆盖说明](cortex-catalog-coverage.md)）。其中另含 543 款开发板（560 个选项，主要覆盖 ST 242、NXP 112、GigaDevice 23、ArteryTek 4 等）：

| 厂商 | 内置器件/处理器记录 | Flash Bank 数 | 覆盖内核 | 代表系列 |
| --- | ---: | ---: | --- | --- |
| **STMicroelectronics** | 3,606 | 4,040 | M0 / M0+ / M3 / M4 / M7 / M33 / M55 | STM32C0 / F0 / F1 / F2 / F3 / F4 / F7 / G0 / G4 / G5 / H5 / H7 / L0 / L1 / L4 / L5 / U0 / U5 / WB / WL 等 |
| **NXP** | 1,224 | 1,616 | M0 / M0+ / M3 / M4 / M7 / M23 / M33 | i.MX RT10xx/11xx、LPC8xx/11xx/54xx/55xx、MCX A/C/L/N/W、Kinetis K/KE/KM/KW |
| **Silicon Labs** | 646 | 646 | M0+ / M3 / M4 | EFR32MG/BG/FG、EFM32LG/WG/GG、EZR32 |
| **ArteryTek（雅特力）** | 378 | 378 | M0+ / M4 | AT32F / AT32A / AT32L / AT32M / AT32W |
| **GigaDevice（兆易创新）** | 375 | 387 | M3 / M4 / M23 / M33 | GD32F / GD32E / GD32W |
| **Cypress** | 222 | 222 | M3 | FM3（MB9A / MB9B） |
| **Microchip** | 185 | 185 | M0+ / M4 | SAM D21 / L21 / C20 / C21 等 |
| **NSING（国民技术）** | 183 | 183 | M0 / M4 / M7 | N32G / N32H / N32L / N32A / N32M |
| **Toshiba（东芝）** | 129 | 130 | M0 / M3 / M4 | TMPM3x / TMPM4x |
| **Renesas（瑞萨）** | 85 | 140 | M4 / M23 / M33 / M85 | RA 系列（R7FA / R7KA） |
| **Texas Instruments** | 71 | 71 | M4 | TM4C（Tiva C） |
| **XHSC（小华半导体）** | 30 | 30 | M4 | HC32F |
| **Nordic Semiconductor** | 20 | 20 | M0 / M4 / M33 | nRF51 / nRF52 / nRF53 / nRF91 |
| **SONiX（松翰）** | 15 | 15 | M0 | SN32F |
| **AirM2M（合宙）** | 5 | 5 | M3 | Air32F |
| **Analog Devices (Maxim)** | 5 | 5 | M4 | MAX32 |
| **Maxim** | 4 | 4 | M3 | MAX71 |
| **WCH（沁恒）** | 4 | 4 | M3 | CH32F |
| **Infineon (Cypress)** | 2 | 2 | M0+ / M4 | PSoC 6（CY8C） |
| **Analog Devices** | 1 | 1 | M33 | ADuCM410 |
| **RaspberryPi** | 1 | 1 | M33 | Pico2-RP2350 |
| **Nuvoton（新唐）** | 1 | 1 | M4 | M46x |

> 说明：上表按 `(device, core, ap)` 汇总为 7,192 条唯一记录；Toshiba `TMPM411F20XBG` 存在同 AP 的多处理器条目，展开后应用内共展示 **7,193 条**可选择记录（Toshiba 130 条）与 **8,086 个** Flash Bank，另单独保留 `STM32F103ZET6` 固定档案。上表中的 `WCH（沁恒）` 4 条记录为 Cortex-M3（CH32F）；WCH RISC-V 系列另见下方第 2.4 节与 [wch-riscv.md](wch-riscv.md)。其余未内置的芯片可在 Desktop 中直接导入厂商 CMSIS DFP / J-Link 包。

### 1.2 内置 Cortex-M 烧录流程

4 MiB Pico 2 可直接搜索 `Pico2-RP2350`，选择 SWD、AP0 和 Secure。烧录和改写 Flash 软件断点时自动暂停核 1，结束后恢复原运行状态。可同时设置同扇区或跨扇区的多个软件断点。主机按内核能力和调试状态模拟支持的 Thumb 指令，包括条件执行、部分 DSP 运算和受保护的 SRAM 访问。STRB、STRH 按原宽度写入并回读校验。仅在无法模拟且可安全搬移时使用预留 RAM 执行。其余情况恢复原指令、硬件单步并重插断点。此类回退和增删断点会增加 Flash 擦写次数。设置断点时将核 0 暂停在 Secure 特权线程模式，关闭跟踪，避免核 1 执行断点所在指令。确保 DMA 空闲，保留 0x20070000 起的 8 KiB RAM。内置算法通过 Boot ROM 擦写 Flash，无需导入 DFP。

在 WebUI 或 Desktop 的目标选择器中打开 **Cortex-M / DFP…**，可直接选择内置器件或开发板（多核器件按处理器分别计数），无需另行提供 DFP：

1. 搜索厂商、系列、型号、处理器或 AP。可选 TrustZone 内核需明确选择当前安全状态。
2. 对同一处理器、AP 和安全状态下的多个独立区域，可选 **按地址自动选择**（如 MKE14Z128VLH7 同时写入 `0x00000000` 程序区和 `0x10000000` 数据区）。手动指定算法时，所有镜像段必须在该算法覆盖范围内；同地址的多种 Flash 或板载外部存储需明确选择板上对应的算法。切换 AP 后请重新选择处理器。
3. 连接探针并停止采样。加载 ELF，或在硬件面板的“其他烧录选项”中选择 HEX、BIN（BIN 需核对起始地址）。单段可跨越连续区域，分散的镜像段可跳过空洞；落入空洞、命中多个算法或混用同一物理存储的两个地址别名会在擦除前拒绝。
4. 核对文件、范围、目标、AP 和算法后确认。引擎先检查全部区域的地址、擦除几何和工作区配置，再在同一会话中依次擦除、写入和回读校验，完成后重新连接、复位暂停并恢复调试资源。运行中取消或目标报错会停止后续区域，已写入内容不会回滚。纯 RAM 下载仍走 RAM 写入与校验流程。

WebUSB 烧录需要支持 WebAssembly JSPI 的浏览器（详见 [WebUI 与 Desktop 对照验证](web-parity.md)）；外部 DFP 包导入与烧录保留在 Desktop。

### 1.3 已接入的 Cortex-M 调试与观测能力

- **调试与烧录引擎**：`probex-cortex` 驱动 AP 安全视图映射（AHB3/AHB5/AXI/APB CSW 安全位、AP IDR 类型）、TrustZone 双视图寄存器读取与恢复、DSCSR 当前安全态、Secure Flash 归属检查、DFP 动态算法序列与查询（截止时间/取消/断开中止）、FLM 前后 FPU/Helium 寄存器与 M7 缓存维护、ES/CSW 还原。
- **链路与内核差异**：支持 Arm SWD 与 Arm JTAG（设备未声明 JTAG 能力时提供手动 `Arm JTAG (?)` 选项，支持 TAP 链旁路配置如 STM32F103 5-bit / PSoC 6 18-bit）；PSoC 6（`CY8C624ABZI-S2D44`）额外包含 SWD/JTAG 切换与复位停核稳定性校验，并在 JTAG 模式下提示核对 `P6.4/P6.5` 复用与 `TDI/TDO` 接线；区分 Cortex-M0/M0+（无 DWT 数据观察点）、M23（受限观察点槽位）及 M33/M35P/M42/M52/M55/M85/STAR-MC1/2/3 的 CPUID/TrustZone/FPU/DSP/Helium/Cache 能力模型。
- **统一调试与受控 Flash 断点**：内核 Halt/Resume/Step/Reset-Halt、寄存器/内存读写、FPB 硬件断点、DWT 观察点、受控 Cortex-M Flash 断点（补丁前校验 FPB remap 与 STM32F1 DMA 通道及恢复期时钟）、AP 选择与多核切换均经 Rust 引擎；内置 GDB RSP 支持 `ARM_CORTEX_M`（含 RTOS 线程视图）；MCP 支持 ARM 会话、单步、硬件断点/观察点目标、内存/表达式查询与 RAM 恢复。
- **实时观测链路**：基于内置器件 SRAM 范围表（`cortex-sram.jsonl` / `cortex-sram-extra.jsonl`）支持 WebUI 与 Desktop 的 Live Watch 与 SignalWave 周期采样；支持 ARM RTT 上下行、SWO/ITM 目标侧初始化（`swo <cpu_hz> <baud_hz>`）及串口/Semihosting（`BKPT 0xAB`）解码链路。
- **探针 SWO 接收**：支持 SWO 的固件可在空闲 Arm SWD 会话中[被动采集 NRZ 数据](user-guide.md#通过探针采集-swo)。目标需自行输出或由用户显式初始化。无接线验证仅覆盖能力查询、采集控制与资源释放，实际信号质量和丢包率待接线验证。

---

## 2. HPMicro RISC-V（RV32）支持系列与开发板

| 芯片系列 | 内核数 | 内核 ISA（按厂商 `coreArch` 规范化） | 内置开发板 | 内存映射 | 下载与复位 |
| --- | :---: | --- | --- | --- | --- |
| **HPM5100 系列** | 1 | RV32IMAFC + Zba/Zbb/Zbc/Zbs + XAndes（D25，单精度 FPU） | `hpm5100evk`（支持 cJTAG OScan1） | `hpm5151` | RAM 下载 + 统一 XPI Flash（`0xF00E0000`，`0xFCF90002 / 0x5 / 0x1000`）；复位策略 `ndm` |
| **HPM5300 系列** | 1 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D25） | `hpm5301evklite`、`hpm5300evk` | `hpm5301` / `hpm5361` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90002 / 0x5 / 0x1000`） |
| **HPM5E00 系列** | 1 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D45） | `hpm5e00evk` | `hpm5e31` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，支持 `0x80000000` 与混合 Bank `0xB0000000`） |
| **HPM6200 系列** | 1–2 | RV32IMAFDC + XAndes（D45） | `hpm6200evk` | `hpm6280` | RAM 下载 + 统一 XPI Flash（`0xF3040000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6300 系列** | 1 | RV32IMAFDC + XAndes（D45） | `hpm6300evk` | `hpm6360` | RAM 下载 + 统一 XPI Flash（`0xF3040000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6700/6400 系列** | 1–2 | RV32IMAFDC + XAndes（D45） | `hpm6750evk`、`hpm6750evk2`、`hpm6750evkmini` | `hpm6750` | RAM 下载 + 统一 XPI Flash（`0xF3040000`，`0xFCF90001 / 0x7 / 0x0`）；HPM6750 系列双核型号支持 CPU1 停驻释放 `rom-park-v1`（其他双核型号支持 Hart 切换） |
| **HPM6800 系列** | 1 | RV32IMAFDC + XAndes（D45） | `hpm6800evk` | `hpm6880` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6E00 系列** | 2 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D45） | `hpm6e00evk` | `hpm6e80` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90001 / 0x7 / 0x0`） |
| **HPM6P00 系列** | 1–2 | RV32IMAFDC + Zba/Zbb/Zbc/Zbs + XAndes（D45） | `hpm6p00evk` | `hpm6p81` | RAM 下载 + 统一 XPI Flash（`0xF3000000`，`0xFCF90002 / 0x5 / 0x1000`） |

> **说明**
> - **实板验证状态**：当前公开提交记录中包含实板回归结果的平台为 **HPM5100EVK**（ProbeX OB，25 MHz JTAG，含 5 kHz 波形采样）与 **HPM6E00EVK**（ProbeX Lite，20 MHz JTAG，含时钟回退与波形采样）。其余目录目标已通过目录参数、内存/缓存策略、XPI 配置与脚本化测试校验，但未逐一列入公开实板回归记录；2026-12-17 已在分支上以 ProbeX OB `PXOB-8B645F04` + HPM5100EVK 完成除 HPM6750 双核外的全功能实板回归（含 cJTAG、RTT、Flash XPI 擦写与恢复、UART、RTOS/SystemView、SignalWave、SVD、GDB、MCP、源码步进；见[实板验证指南](hardware-verification.md)）；其余实板项目在实板上使用前请按该指南与第 6 节流程验证。
> - **Cortex-M 实板验证状态**：2026-12-23 以 ProbeX Lite `PXLITE-2816AD38` + EK-RA8P1（`R7KA8P1KF`，Cortex-M85，TrustZone disabled，Code MRAM）完成可见 Desktop 回归，覆盖 Code MRAM Flash 烧录/校验、寄存器/内存/Watch/RTT/SignalWave/Fault Inspector/MCP/GDB 与 1 MiB 备份恢复（见[实板验证指南](hardware-verification.md) 5.4）；其余 Cortex-M 目录目标仍按通用目录/模拟测试覆盖，实板使用前请按相同流程验证。
> - **统一 XPI Flash 加载器与自动探测**：HPMicro 全系列目录目标共用同一个位置无关的 RV32 统一加载器镜像 [`public/loaders/hpm_xpi_flash.bin`](../public/loaders/hpm_xpi_flash.bin)（SHA-256 校验固定）。运行时由 [`src/engine/hpmXpiLoader.ts`](../src/engine/hpmXpiLoader.ts) 传入目标显式声明的 `flash_init(flash_base, header, opt0, opt1, controller_base)` 配置参数，经目标 BootROM API 自动探测板载 NOR Flash 的容量、页大小与扇区大小（`flash_get_info`），再执行增量擦除、编程与回读校验，并在加载器占用 Core 0 ILM 时优先使用 Program Buffer 访问 CPU 本地内存。
> - **调试接口**：HPMicro 全系列支持 4 线 JTAG；仅 **HPM5100 系列**支持 2 线 cJTAG（OScan1），其余系列（含 HPM6200、HPM6700/6400 等）均不支持 cJTAG。
> - **芯片模式与开发板模式的区别**：开发板模式额外声明板载 NOR Flash 标称容量，下载前即可按板卡容量静态预检；芯片模式适用于自定义板卡，静态放行控制器地址窗口并在连接后以 `flash_get_info` 实测容量为准校验镜像范围。
> - **固件下载**：所有 HPMicro 目录目标在探针固件支持复位事务（`resetTransaction`）与 `FENCE.I`、选中核 0 且未处于波形采样时，均支持 RAM 映像下载与统一 XPI Flash 烧录。
> - **RTOS ABI**：所有 HPMicro 目录目标统一配置 `andes-rv32` RTOS ABI，可识别 FreeRTOS / ThreadX / µC/OS-III / RT-Thread 等已适配端口；具体功能仍取决于固件符号与目标能力位。
> - 多款 HPMicro SoC（包括 HPM5100 与 HPM6700/6400 等系列）共用相同的 JTAG IDCODE（`0x1000563D`）；连接前请在顶栏或 **Hardware & Flash** 核对所选的具体目标型号。
> - 协议与解析层（ELF/DWARF/SVD/FLM）同时支撑 HPMicro RV32 全系列与 ARM Cortex-M（见第 1 节），并可按第 6 节移植指南扩展其他架构。
> - **ISA 元数据与校验模式**：各系列的 `coreArch` 由 `hpm_socs.yaml` 同步写入 `hpm-catalog.json`，目标选择器展示该 ISA 并自动应用到 ELF Inspector。ISA 面板提供“自动（显示覆盖）”（合并 SoC、ELF 属性与已解码指令，不报超出）、“按所选 SoC 校验”（仅以目标 ISA 为基线标出超集指令）以及由目标目录动态生成的 HPMicro 家族预设（D25 / D45+B / D45，含 `XAndes` 开关）；HPM5100（D25）仅支持单精度 FPU（HPM SDK 禁止 double FPU），目标校验基线不启用 D。

### 2.1 统一内存映射与缓存策略

前后端统一读取 [`src-tauri/src/hpm-catalog.json`](../src-tauri/src/hpm-catalog.json)（同步自 `probex-solution` 的 `boards.json` `workspace` 定义），获取各系列的片上 RAM 区间、硬件非缓存属性（`uncached`）与必要的 SBA 总线地址转换。区间为半开区间 `[start, end)`：

- 硬件固定非缓存的 `ILM`、`DLM`、`AHB SRAM` 默认允许运行态 SBA 实时采样（Live Watch / SignalWave）；
- 受 PMA 配置影响的 `AXI` / `Shared` / `APB` 等区域运行态默认禁止后台 SBA 读取，需停机经 Program Buffer 读取，或由 ELF `.noncacheable*` 段显式声明。

### 2.2 HPM6300 和 HPM6700 双 XPI 下载

WebUI 和 Desktop 支持目录中的 HPM63xx、HPM67xx 芯片。板卡配置覆盖 `hpm6300evk`、`hpm6750evk`、`hpm6750evk2` 和 `hpm6750evkmini`。CLI 和 GDB 使用同一组板卡配置。

| 区域 | 映射起址 | 控制器 | 配置 |
| --- | --- | --- | --- |
| XPI0 | `0x80000000` | `0xF3040000` | 沿用目标参数和板载容量限制 |
| XPI1 | `0x90000000` | `0xF3044000` | 可选外接 NOR，独立自动探测，软件窗口上限 32 MiB |

WebUI 和 Desktop 首次选择双控制器芯片或开发板时只勾选 XPI0。勾选框决定允许烧录的窗口，点击名称切换参数页。两个控制器独立保存参数。ELF 预览会提示未勾选的窗口，整笔下载在擦除前中止。更改窗口或参数后需重新确认下载。如果双窗口目标的已保存配置无效，请重新勾选并保存。

镜像按物理加载地址分区，各区依次复用同一份加载器。只写 XPI0 时无需连接 XPI1。跨区镜像在首次擦除前探测两颗 NOR，地址空洞、无响应或容量不足会中止下载。已完成的擦写无法自动回滚。XPI0 的自定义参数只应用于 XPI0。可选区域由 [xpi-secondary.json](../src-tauri/vendor/probex-backend/crates/probex-targets/xpi-secondary.json) 定义。

CLI 可用 `probex-cli --device hpm6300evk flash app.elf`，也支持 Intel HEX。单独写入 XPI1 的 BIN 文件时指定 `--base 0x90000000`。多段下载强制回读校验。Desktop 的 [GDB 下载](gdb-vflash.md) 要求 4 KiB 擦除扇区，按 GDB 请求重建擦除扇区。

### 2.3 HPM5E00 混合模式与 Cortex-M 地址别名

HPM5E00 芯片和 HPM5E00EVK 默认同时勾选 XPI0（`0x80000000`）与 XPI0 Hybrid（`0xB0000000`）。两者共享 `0xF3000000` 控制器及同一组配置字。可按镜像的加载地址使用任一窗口，也可只勾选一个。单次下载混用这两个窗口会在擦除前中止。

对于支持可选 TrustZone 的 Cortex-M 目标，先选择与芯片实际配置匹配的安全状态。按地址自动选择只在同一 AP 和安全状态内匹配算法。对目录明确标注为同一物理区域的多个地址别名，每次下载只能使用一个别名。

### 2.4 WCH RISC-V（实验性）

Desktop 和 WebUI 共用同一套 WCH RISC-V 目录（[wchCatalog.json](../src/engine/wchCatalog.json)）、选型、调试和下载流程，当前尚未完成 Insight 实板验证：

- **覆盖范围**：114 条查阅项中，106 条实验性支持调试和 RAM 下载，103 条随包提供 Code Flash 加载器，另 3 条（CH569、CH571、CH573）需本地构建 ISP 加载器。详见 [WCH RISC-V 目录与验证边界](wch-riscv.md) 及 [coverage.csv](../catalog/wch/coverage.csv)。
- **接口与行为边界**：按型号使用 SDI 或 RVSWD（ProbeX OB 暂未启用）；入口为 **连接并暂停**（不支持无扰附加）。下载后校验并保持暂停（ELF 将 PC 设为入口，不自动复位或运行到 `main`）；暂未开放复位、GDB、数据观察点、Flash 软件断点、整片擦除和解除保护。

---

## 3. 调试器支持与动态能力矩阵

ProbeX Insight 支持原生 ProbeX USB V2.0 调试器（如 **ProbeX OB**、**ProbeX Lite**、**ProbeX Plus**）。连接后，工作台通过 [`deviceCapabilities.ts`](../src/engine/deviceCapabilities.ts) 依据「目标档案 × 调试接口 × 调试器固件声明的能力位」一次性解析出本次会话的可用功能，并在 **Hardware & Flash** 展示能力摘要：

| 功能模块 | 启用前提条件 |
| --- | --- |
| **运行控制 / 单步** | HPMicro：调试器支持 RV32 执行控制与 `STEP` 能力；Cortex-M：探针支持 Arm SWD / Arm JTAG CoreSight 访问 |
| **复位（Reset）** | HPMicro 目标配置 `reset: 'ndm'` 时需固件支持复位事务（`resetTransaction`），其余目标只需运行控制；Cortex-M 经 CoreSight `AIRCR` / `nRESET` 复位暂停 |
| **Live Watch (20 Hz)** | HPMicro：固件支持强制 SBA 读取（`MEMORY_SBA_ONLY`），可缓存或未确认属性的 RAM 自动降级为停机 Program Buffer 读取；Cortex-M：基于内置器件 SRAM 范围表（`cortex-sram.jsonl`）经 MEM-AP 读取 |
| **SignalWave 波形采样** | HPMicro：固件支持周期区域采样（`0x2D`）；Cortex-M：探针支持 Arm 周期采样且地址位于器件 SRAM 范围；启动时目标处于运行态且至少勾选 1 个可采样标量通道 |
| **SEGGER RTT 终端** | 固件支持通过 SBA（HPMicro）或 MEM-AP（Cortex-M）读取控制块描述符；上行轮询与下行发送按能力位分别判断 |
| **SEGGER SystemView** | 原生 USB（Desktop）或 WebUSB（支持双向 SBA RTT 的 HPM 目标）+ 已声明目标内存映射 + 停止内置 GDB 服务 + 固件含 `SysView` RTT 通道 |
| **SWO / ITM 与 Semihosting** | 探针接收要求 Cortex-M SWD 会话及固件 SWO 能力。目标侧初始化脚本另受 `supportsSwo` 限制。串口和 Semihosting 解码独立于探针接收能力。详见 [SWO 波特率与接口所有权](swo-baud.md) |
| **RTOS Awareness** | 目标已连接且目标档案配置 `rtosAbi`（HPMicro 全系列 `andes-rv32`）或为 `ARM_CORTEX_M` 会话（支持 FreeRTOS / ThreadX / µC/OS-III / RT-Thread / Zephyr） |
| **内置 GDB RSP 服务** | Desktop 原生 USB 或 Ethernet TCP + 运行控制 + 已声明目标内存映射（或 Cortex-M 引擎），目标暂停后可启动；支持 `RISCV_RV32`（HPMicro）与 `ARM_CORTEX_M`，暂不支持 WCH RISC-V。支持的 Cortex-M 和 HPM XPI 配置（含手动选择且无需目标脚本的外部 DFP 算法）默认启用 `vFlash` 烧录（除 `hpm5100evk` 外标为实验性）。使用 Flash 软件断点前需关闭下载，见 [gdb-vflash.md](gdb-vflash.md) |
| **固件下载（RAM）** | HPMicro：目标档案支持 + 真实硬件链路 + 固件支持复位事务与 `FENCE.I` + 当前选中核 0 + 未处于波形采集中；Cortex-M：当前选中目标 AP、未处于采样中且具备已解析的 SRAM 范围；WCH RISC-V：核验芯片身份 + 寄存器批量访问 / Progbuf / `FENCE.I` + 匹配核且未处于采样中 |
| **Flash 烧录** | HPMicro：在 RAM 下载条件基础上具备显式 XPI Bank 参数（统一加载器 `xpi-v1`，支持 HPM6300/6700 双 XPI 与 HPM5E00 混合窗口）；Cortex-M：目标具备可用 Flash 算法且选中对应 AP（Desktop 支持内置目录与外部 DFP，WebUSB 支持内置目录）；WCH RISC-V：实验性 Code Flash（见 [wch-riscv.md](wch-riscv.md)，部分 CH5xx 需本地构建 ISP 加载器） |
| **多核切换** | 目标配置包含多核拓扑 + 未处于周期波形采集中 |

---

## 4. 浏览器 WebUSB 与桌面端能力差异

| 功能 | 浏览器 WebUSB | Desktop |
| --- | --- | --- |
| 连接与调试 | 需要支持 WebUSB 的浏览器、安全上下文和设备授权。可执行目标支持的运行控制、寄存器与内存访问 | 原生 USB 枚举、局域网扫描与手动 TCP 地址（含 `PROBEX_TCP`），支持原生单步采集 |
| Cortex-M 烧录 | 内置 7,193 条器件/处理器记录，使用 `probex-cortex.wasm`（WebAssembly JSPI）与 WebUSB | 同一套内置算法与多区域规划，另支持导入外部 CMSIS DFP / J-Link 包 |
| ELF 与源码 | 授权挂载本地源码目录一次即可按需自动加载（也支持手动 `+ 源码`），`npm run build:web` 使用共享 `probex-debug.wasm`（Rust/WASM）索引，保留 TypeScript 回退 | 使用原生 `object` 与 `gimli`，支持授权目录内按需关联源码及优化变量求值 |
| 调用栈 | 共享 Rust/WASM 回溯，回退模式使用基础 CFI | 原生回溯与任务上下文解析 |
| 采集与外部工具 | 支持符合条件的 HPM RTT/SystemView 采集，以及可选本机只读 GDB/MCP 快照桥（`scripts/snapshot-bridge.mjs`） | 支持符合条件的 SystemView 采集、内置 GDB RSP 服务（含可选 `vFlash`）及本机 MCP 服务（LAN 禁用） |

详见 [WebUI 与 Desktop 对照验证](web-parity.md)。两端都需要手动选择目标，具体能力取决于目标配置、固件和探针。

---

## 5. 目标目录元数据（`hpm-catalog.json` 与 `probex-cortex`）

- **HPMicro 目录（`src-tauri/src/hpm-catalog.json`）**：同步自探针固件的目标目录（`probex-solution/host-tools/crates/probex-targets` 的 `boards.json` 与 `xpi_manifest.json`，许可声明见 [PROBEX-SOLUTION-NOTICE.txt](PROBEX-SOLUTION-NOTICE.txt)），提供 HPMicro 全系列的芯片 RAM 基础区间、缓存属性（`uncached`）、SBA 总线别名（`bus`）、IDCODE、开发板型号与 XPI 配置参数。Rust（[`debug_session.rs`](../src-tauri/src/debug_session.rs)）与 TypeScript（[`targetRegions.ts`](../src/engine/targetRegions.ts)）直接共享该文件。
- **Cortex-M 目录与 SRAM 资产**：由 vendored `probex-cortex` 提供的内置 Flash 算法目录（7,193 条记录、543 款开发板，许可声明见 [dfp-flash-NOTICE.txt](../public/dfp-flash-NOTICE.txt)）与 `cortex-sram.jsonl` / `cortex-sram-extra.jsonl` 器件 SRAM 范围表，同时编译进 Desktop 原生引擎与 WebUI `probex-cortex.wasm`。

日常构建直接读取仓库内置数据，无需相邻仓库。如需同步或校验上游 HPMicro 目录数据：

```bash
# 默认从相邻目录读取，也可通过 PROBEX_SOLUTION 指定路径
node scripts/sync-hpm-catalog.mjs
node scripts/sync-hpm-catalog.mjs --check
```

---

## 6. 新增目标 SoC / 开发板移植指南

如需为新的 SoC 或开发板添加支持，请按目标架构选择对应路径：

- **ARM Cortex-M 目标**：
  - 优先在 Desktop 中直接导入厂商 **CMSIS DFP / J-Link 包**使用；
  - 如需合入内置目录或补充器件 SRAM 范围（用于 Live Watch / SignalWave / 纯 RAM 下载），更新 `probex-cortex` 目录资产与 `cortex-sram-extra.jsonl`，并运行 `npm run test:cortex`、`npm run test:web` 与 Rust 单测验证。
- **HPMicro RISC-V 目标**（按以下 5 步提交改动）：
  1. **同步目录与 XPI 参数**：在 `probex-solution` 的 `boards.json`（含 `workspace` RAM 区间、`cpu_cache` 标志与可选 `sba_start`）和 `xpi_manifest.json`（`flash_banks` / `flash_configurations`）中声明目标，运行 `node scripts/sync-hpm-catalog.mjs` 更新 [`src-tauri/src/hpm-catalog.json`](../src-tauri/src/hpm-catalog.json)；切勿根据地址或共享 IDCODE 猜测控制器基址与选项字。
  2. **核对显式档案与支持边界**：确认 [`src/engine/chipDatabase.ts`](../src/engine/chipDatabase.ts)、[`src/engine/targetProfile.ts`](../src/engine/targetProfile.ts) 与 [`src/engine/platform.ts`](../src/engine/platform.ts) 自动解析核拓扑（`cores`）、复位策略、IDCODE、RTOS ABI 与 XPI 参数，并同步更新本文件第 2 节支持列表。
  3. **映射协议能力位（不要按产品名硬编码）**：协议位解码统一放在 [`src/engine/rvCapabilities.ts`](../src/engine/rvCapabilities.ts)，会话能力组合放在 [`src/engine/deviceCapabilities.ts`](../src/engine/deviceCapabilities.ts)。
  4. **核对 RTOS 栈布局（如适用）**：在 [`src/engine/rtosAbi.ts`](../src/engine/rtosAbi.ts) 维护任务与保存寄存器上下文布局。
  5. **补齐测试与回归**：运行 `npm test`、`npm run test:xpi`、`cargo test` 与实板回归清单。
