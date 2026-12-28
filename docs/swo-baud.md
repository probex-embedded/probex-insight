# SWO 波特率由谁决定

**默认被动监听，支持显式配置 STM32F103ZE、桌面 USB 上的 MCXN947 及部分内置 DFP 目标。** 本文只讨论异步 NRZ。配置与恢复已用寄存器模型测试，尚未完成 F103ZE 实板验证。当前操作见[使用指南](user-guide.md#通过探针采集-swo)。

MCU 已在输出时，用户填写已知的发送速率，探针尝试按这个速率接收。只有用户明确选择配置目标并确认本次写入，录制面板才可以改变发送端。改变 SWD 的 SWCLK 不会设置 SWO 波特率。

| 参与方 | 决定什么 | 依据 |
| --- | --- | --- |
| 目标 MCU | 线上发送速率 | 实际跟踪时钟、输出协议和分频。用户程序也可能在运行中改时钟 |
| 探针固件 | 能接受哪些请求、当前能否占用引脚、接收器最终配置速率 | 当前硬件、固件构建、接收器时钟和资源占用 |
| probex-backend | 统一的速率匹配、请求校验、会话与清理策略 | 当前探针能力、工作模式、请求值和可验证的目标信息 |
| Insight | 收集用户意图、展示限制和实际结果、确认目标改动 | 默认不改目标，不以型号、历史配置或最高速率代替当前查询 |

例如，目标已按 **2 Mbaud** 输出，探针报告最高 **8 Mbaud**。本次应请求 **2 Mbaud**。若固件返回 **2 Mbaud**，只能确认接收器已按该速率配置。没有接线时同样可能得到这个结果。

## 同类工具如何处理速率

| 官方资料 | 行为及对 Insight 的影响 |
| --- | --- |
| [SEGGER J-Link SWO Viewer](https://kb.segger.com/J-Link_SWO_Viewer) | 普通模式会初始化目标，可根据 CPU 频率和探针能力选择速率。`-swoattach 1` 跳过初始化，要求明确提供 `-swofreq`。Insight 采用后者作为默认行为，避免改变已运行的固件。 |
| [SEGGER J-Link GDB Server](https://kb.segger.com/J-Link_GDB_Server) | `SWO EnableTarget` 支持测量当前 CPU 频率和自动选速。如果运行时会换频，当前值可能不适用。Insight 不把一次测量长期绑定到目标型号。 |
| [Keil ULINKpro 跟踪设置](https://www.keil.com/support/man/docs/ulinkpro/ulinkpro_tr_general.asp)和[时钟限制](https://www.keil.com/support/docs/3874.htm) | µVision 允许单独指定 Trace Clock。ULINKpro 的 Manchester 模式可关闭自动选择后手动指定分频。Insight 的 NRZ 预览采用独立时钟输入，无法自动测量线速。 |
| [Arm CMSIS-DAP DAP_SWO_Baudrate](https://arm-software.github.io/CMSIS-DAP/latest/group__DAP__SWO__Baudrate.html) | 请求值和实际设置值可不同，未配置时返回 0。此命令可反复用于寻找可用速率。ProbeX v1 的 `START` 会占用引脚，不能拿它做循环试速。 |

**计算分频**直接使用用户提供的跟踪时钟，只做数学计算。**写目标配置**还需要检查具体器件、资源占用和恢复条件。两种模式都按用户填写的速率发起接收请求，不会扫描或自动降速。

## 现有路径与边界

- [Insight 录制面板](../src/components/SwoRecorder.tsx)在空闲 Cortex-M SWD 会话下查询上限和可选速率表。[采集协议](../src/engine/protocol/swo.ts)在启动前重新查询，即使上限相同也要重新核对可用档位。仅在当前会话校验通过后发送一次指定速率的 `START`。
- [初始化脚本](../src/engine/initScriptRunner.ts)中的 `swo <cpu_hz> <baud_hz>` 单独调用 [`configureSwo`](../src/engine/probexClient.ts)，以传入频率估算分频并写 DEMCR、TPIU 和 ITM。这个参数不能证明实际跟踪时钟等于 CPU 主频。脚本和录制面板目前不共享配置计划。
- [Rust 会话](../src-tauri/vendor/probex-backend/crates/probex-core/src/session/arm_swo.rs)允许在 HELLO 后独立被动接收，也支持与 SWD 共用会话。Insight 目前仅开放后者。目标档案的 `supportsSwo` 用于判断目标初始化支持，不能替代接收器能力查询，也不能单独授权写目标。
- [Desktop 命令](../src-tauri/src/lib.rs)与 [WebAssembly 导出](../web-cortex/src/lib.rs)均使用 `plan_swo` 调用[同一 Rust 规划器](../src-tauri/vendor/probex-backend/crates/probex-core/src/swo_baud.rs)。TypeScript 仍负责同一会话上的采集命令、解码与文件写入。规划器不可访问设备。

### 保持 v1 兼容

ARM 隧道 `0x03` 的 SWO 操作码为 `0x11`。请求体为 1 字节子命令和 4 字节小端参数。子命令 0–5 的成功响应体仍使用 24 字节固定头，只有 `READ` 可以追加数据。固件实现见 `probex-firmware/firmware/ports/hpm/swo_rx.inc`。

| 来源 | 含义 | 使用规则 |
| --- | --- | --- |
| `CAPS` 响应体偏移 8 | 探针接收上限，单位 baud | v1 请求至少 10,000 baud。忙、上限无效或超限时不发 `START`。切换探针、会话或链路后丢弃旧结果 |
| `START` 参数 | 本次请求的接收速率 | 按原值请求一次。即使上限为 50 Mbaud，固件仍可拒绝 20 Mbaud。禁止扫描档位、自动降速或重放 |
| `START` 响应体偏移 8 | 固件回报的接收器配置速率 | 当前流式路径按请求值校验误差，超过 2% 则终止并释放。此检查没有测量目标信号 |

### 可选速率表 RATES

只有 `CAPS` 响应体偏移 2 的标志位 `0x80` 表示支持扩展。旧固件未置位时只使用上限，不发送额外命令，也不推断连续范围。接收器忙或请求已超上限时立即退出。否则，若该位置位，发送 `06 00 00 00 00`。查询只读，不改变采集 ID、引脚、CDC 或 DMA 状态。返回独立的描述符，长度必须恰好是 `16 + 4 × N` 字节。

| 字节偏移 | 内容 | 约束 |
| --- | --- | --- |
| 0–3 | 版本、子命令、编码、离散档位数，均为 u8 | 依次为 1、6、1（NRZ）、N（0–32） |
| 4、8 | `min_baud`、`max_baud` | 最小值至少 10,000，最大值必须与同次查询的 `CAPS` 一致 |
| 12 | `continuous_max_baud` | 非零时连续区间为闭区间 [最小值, 连续上限]。零表示只有离散档位，首项须等于最小值 |
| 16 起 | `discrete_bauds` | N 个严格递增且高于连续上限的速率。末项须等于最大值，无离散档位时连续上限须等于最大值 |

所有速率均为小端 u32，单位 baud。桌面和 Web 通过 `parse_swo_rates` 共用 backend 的 `swo_baud::parse_rates`。声明支持后，查询超时、命令被拒绝、描述符错误或编码未知都会终止本次操作。不会退回仅看上限，也不会沿用旧表。

Lite 固件 `5148a2f` 的描述符为 `01 06 01 00 10 27 00 00 00 12 7a 00 00 12 7a 00`，可请求 10,000 到 8,000,000 baud，无额外档位。该集合描述允许提交的请求，接收器实际分频、资源占用和信号质量仍需分别确认。

## 两种模式的执行规则

### 被动监听（默认）

只配置接收器。不读写目标跟踪寄存器，不停核、不改引脚复用、不执行初始化脚本。用户不知道发送速率时，提示核对应用配置和跟踪时钟，不自动试速。界面分开显示请求速率、当前探针可请求范围或上限、上次采集接收器回报。只读分频预览另列预计发送速率，不会把估算值回填到请求框。空采集只说明未收到数据。

### 桌面 USB 并发采集

[原生采集任务](../src-tauri/src/probex_usb/swo_stream.rs)复用当前 USB 会话的 HELLO 回复，避免重新握手导致 SWD 断开。
`with_swo_source` 管理接收器生命周期。被动模式不写跟踪寄存器，自动配置由对应的 `SwoDriver` 保存、配置并恢复目标字段。
`arm_swo_read_step` 在两次排空 SWO 之间读取指定 MEM-AP 的 RAM。每次至多一帧，积压达到半个读取帧或四分之一接收环时优先排空跟踪。
原生任务最多暂存 2 MiB，前端每约 15 ms 拉取一批。积压超限或连续 4 秒无人拉取时停止采集并尝试恢复目标。
最后一批携带最近一次 RAM 读取的实际内容。SWD 吞吐按读回字节数除以采集循环时间计算，不含预检与恢复。
详见[操作说明](user-guide.md#swo-与-swd-并发读取-ram)。

### STM32F103ZE 配置目标并采集（需显式选择）

[录制入口](../src/panels/RttTerminalPanel.tsx)只对明确选择的内置 STM32F103ZE 档案开放，包括 STM32F103ZET6。要求 Cortex-M3、SWD、AP0 和空闲会话。烧录、其他采集、切核、GDB 服务或待恢复的会话会阻止配置。只支持 PB3 上未格式化的异步 NRZ 和 ITM 端口 0。工具不停核、不改系统时钟、不替应用产生 ITM 数据，也不会因配置失败自动切换到被动监听。

#### 只读预检与单次授权

1. 用户填写请求速率和当前实际 HCLK（整数 Hz，1–72,000,000）。分频系数取 1–8192。例如 HCLK 为 72 MHz、请求 2 Mbaud 时，预计分频系数为 36，`ACPR = 35`。采集期间必须保持 HCLK 稳定。
2. 点击 **只读预检** 后，[目标会话](../src/engine/swoTarget.ts)查询探针能力，读取 CPUID、器件 ID、Flash 容量、UID、复位状态、`RCC_CFGR`、`DEMCR` 和 `DBGMCU_CR`。检查 Cortex-M3、高密度器件 ID `0x414`、512 KiB Flash 和跟踪路由占用情况。器件 ID 与容量无法独立证明具体封装，UID 用于复核是否仍为同一目标。预检不启动接收器、不写目标。
3. 若 `DEMCR.TRCENA = 1`，继续读取 ITM 和 TPIU，显示预计速率、误差、分频及待改寄存器的地址、掩码和前后值。若 `TRCENA = 0`，TPIU 读数为零，不能用于恢复。此时只列出可确认的 `DEMCR` 和 `DBGMCU_CR` 改动，明确标记其余原值未知。参见 [ST RM0008 第 1108 页](https://www.st.com/resource/en/reference_manual/rm0008-stm32f103xx-advanced-armbased-32bit-mcus-stmicroelectronics.pdf#page=1108)。
4. 用户须核对实际型号、HCLK 和板级接线，确认 [PB3/TRACESWO](https://www.st.com/resource/en/datasheet/stm32f103ze.pdf#page=36) 空闲且接到探针，独占跟踪资源，并授权写入本次配置。改变模式、请求速率、时钟、连接或刷新速率表会使预检失效。每次确认只允许在同一连接上启动一次。即使取消选择文件或启动失败，也要重新预检和确认。

#### 启动与目标写入

1. 重新查询并比对探针的完整速率能力，复核会话、目标身份、时钟配置、`DEMCR` 和 `DBGMCU_CR`。旧版 `CAPS` 仅提供上限时仍可按用户指定速率尝试一次。若已声明支持 `RATES`，必须成功读取并匹配该表。
2. 发送一次 `START`。检查接收器回报、收发误差和已确认的分频系数，再次核对目标。探针拒绝、应答不明确、速率失配或需要改变分频时，均不写目标。
3. 若预检时跟踪访问关闭，先置位并读回 `DEMCR.TRCENA`，再读取、保存真实的 ITM/TPIU 原值。若已开放访问，则复核预检快照。发现 ITM 被锁定或占用、TPIU 未报告 NRZ 支持等情况时停止配置，尝试撤销已执行的改动，不强行解锁。
4. [Rust 寄存器规划器](../src-tauri/vendor/probex-backend/crates/probex-core/src/swo_target.rs)仅列出需要修改的字段。依次开启 `DBGMCU_CR.TRACE_IOEN`、设置 `TPIU_ACPR`、选择 `TPIU_SPPR = 2`、清除 `TPIU_FFCR.EnFCont`、开启 `ITM_TER` 端口 0，最后设置 `ITM_TCR`。每次写入前核对原值，写入后按掩码读回。异步路由见 [ST RM0008 第 1109 页](https://www.st.com/resource/en/reference_manual/rm0008-stm32f103xx-advanced-armbased-32bit-mcus-stmicroelectronics.pdf#page=1109)，字段定义见 [Arm CMSIS Cortex-M3](https://github.com/ARM-software/CMSIS_5/blob/develop/CMSIS/Core/Include/core_cm3.h)。

录制期间约每秒及正常停止前复核目标身份、复位状态和 `RCC_CFGR`。若只有时钟配置变化，终止采集并尝试恢复。若目标身份变化、检测到复位或读取复位状态的应答丢失，当前快照永久失效。复位状态位可能在读取时清零，后续读到零也不能授权回写。此检查不能测量实际 HCLK，也无法保证发现两次检查之间的短暂换频。

#### 恢复与释放

正常停止时先恢复 `ITM_TER`，等待 `ITM_TCR.BUSY` 清零，再恢复 `ITM_TCR`。只有确认输出已停止，才按相反顺序恢复 TPIU 和引脚配置。若端口关闭失败、ITM 持续忙或有其他跟踪源接管，停止后续寄存器写入。此时接收器仍在工作。正常流程随后对本次采集 ID 执行 `STOP`、排空尾包并确认 `RELEASE`。此期间协议台不能发送原始帧。

- 写入前即记录待改字段。即使写应答丢失，也会核对该字段。仅在原会话、目标身份和访问条件仍可确认时尝试恢复。已回到原值的字段跳过，值被外部改动的字段不强行覆盖。断连后不向新连接补写旧快照。
- 恢复时合并最新读数，保留掩码外的改动。原先已开启的 `TRCENA` 保持开启。如果 DWT 等功能仍依赖本次开启的 `TRCENA`，则保留该位并单独提示。前面的恢复步骤失败时也保留该位，报告恢复未确认。
- 发生采集、读回或文件写入错误时，仍尝试恢复目标并释放有可信 ID 的接收器。恢复失败和 `RELEASE` 未确认会分别报告，任一情况都要求重新连接。恢复失败时还应检查目标上的跟踪配置和 PB3 状态。空数据、接收器释放和目标恢复须分开判断。

### 分频与误差校验

对于使用 `ACPR` 的目标，设跟踪时钟为 `F`，合法整数分频为 `D = ACPR + 1`，预计发送速率为 `T = F / D`。规划时比较相邻合法分频，不能只对 CPU 主频做一次四舍五入。

当前规划器按 2% 作为软件容差上限。设 `R` 为 `START` 回报的接收器配置速率。只读预览检查预计发送速率与用户请求，被动录制检查接收器回报与接收请求。同时提供两端信息时规划器还检查收发两端直接偏差 `abs(R - T) / T`。不能把两个独立的 2% 误差叠加。比较使用未取整的值，显示时再舍入。

以下示例用于通用只读分频预览。STM32F103ZE 配置模式只接受不超过 72 MHz 的 HCLK。

| 假设跟踪时钟 | 期望速率 | 预计发送速率 | 若接收器恰好达到期望速率 |
| --- | --- | --- | --- |
| 120 MHz | 8 Mbaud | ÷15 得 8 Mbaud，`ACPR = 14` | 速率匹配 |
| 100 MHz | 8 Mbaud | ÷12 得 8.333 Mbaud，÷13 得 7.692 Mbaud | 两者收发偏差均为 4%，规划失败，不写目标 |

## 异常与引脚所有权

以下是两端应统一达到的行为，参考 [backend 会话契约](../src-tauri/vendor/probex-backend/docs/INTEGRATION.md#optional-swo-receiver)。

| 事件 | 必须采取的动作 |
| --- | --- |
| JTAG 已占用、CDC 冲突或固件明确拒绝 | 拒绝本次操作，保留可用的 SWD 会话，不抢占、不重试 |
| `START` 已发出但应答丢失或无法确认 ID | 标为所有权未知，阻止再次启动和切换引脚。不能从 `CAPS` 猜 ID。显式恢复会话后重新查询 |
| 正常停止 | 用本次 ID 执行 `STOP`，按冻结的剩余字节数读完尾包，确认 `RELEASE`。只有这时才可释放 SWD 并切到 JTAG |
| 读取、文件写入或校验失败 | 标记记录不完整。持有可信 ID 时仍尝试释放。未确认释放时禁止自动复用引脚 |
| 断连、换探针，或在配置目标模式检测到复位、时钟配置变化 | 废弃计划，不自动续录。恢复通信后重新确认所有权和能力，目标配置需要重新授权 |

## backend 接口与扩展边界

会话接口拥有设备。速率规划单独运行，不会发出 HELLO、START 或目标读写命令。

| 操作 | 输入和结果 |
| --- | --- |
| 查询 `arm_swo_capabilities_with_rates()` | Rust 会话返回当前接收器状态和可选速率表。Insight 使用已有帧传输发送相同的查询，复用 Rust 解码器。旧固件缺失的字段保持未知 |
| 规划 `swo_baud::plan` | 必填 `requested_baud`、`max_baud`。收到启动应答后传 `actual_baud`。只有计算分频时才成对提供 `trace_clock_hz` 和 `max_divisor`，返回 `divisor` 和 `target_baud` 或拒绝原因。 |
| 配置规划 `swo_target` | `plan_baud` 校验 HCLK、速率和分频。`trace_gate` 单独规划跟踪访问使能。`plan` 根据可读快照生成字段改动。`restore` 用最新读数计算单个字段的恢复值，遇到冲突时拒绝覆盖。 |
| 执行 `arm_swo(...)` 或 `stream_swo(...)` | 重新校验会话与能力，按计划启动一次。返回接收器配置速率和采集状态。公共规划逻辑不持有 USB 句柄，UI 不自行构造第二套启动序列 |

## 按依赖顺序实施

1. **统一 v1 策略（已实施）。** 保留一个命令发送者。通过 [Insight 规划入口](../src/engine/swoPlan.ts)复用 Rust 的上限、误差和分频校验。启动或释放应答不明确时要求重新连接，不能根据界面 `streaming = false` 推断引脚空闲。
2. **扩展固件能力查询（已实施）。** 依据完整的 `RATES` 集合过滤预设并拦截空档。例如连续范围到 8 Mbaud、额外只支持 50 Mbaud 时，20 Mbaud 会在启动前被拒绝。最终仍检查 `START` 回报。
3. **显式配置 STM32F103ZE（已实施）。** 由 Insight 负责会话、单次确认、寄存器读写与恢复。桌面和 Web 复用 Rust 的分频、字段规划和恢复校验。MCXN947 桌面路径见上文。桌面 USB 可用内置 DFP 的 TraceStart 配置部分 Cortex-M3/M4/M7/M33，支持 APv1 和 APv2，详见[使用指南](user-guide.md#使用内置-dfp-自动配置-swo)。其余目标保留被动监听及已有的显式初始化脚本。

### 验收边界

- **免接线可验。** [会话测试](../tests/probeSession.test.ts)、[浏览器测试](../tests/swoRecorder.html)、[Rust 回环测试](../src-tauri/vendor/probex-backend/crates/probex-transport-native/tests/swo_session.rs) 和 [WASM 规划测试](../tests/webCortex.test.ts)覆盖模拟上限、离散拒绝、忙、预检与单次授权、旧会话回复、分频与误差、停止排空和异常释放。
- **寄存器模型可验。** [目标配置测试](../tests/swoTarget.test.ts)将真实 Cortex WASM 规划器接到模拟寄存器和探针应答，覆盖门控、只读预检、接收器拒绝或失配时零写入、部分写入失败、断连、共享位保护和恢复失败后释放。模型无法验证硅片实际读写行为、时钟精度、板级复用、物理断连或线上数据。
- **F103ZE 实板待验。** 需接好 PB3/SWO 与共地，用已知内容和速率的 ITM0 输出验证收发匹配、寄存器恢复、异常中断、长时间字节完整性、溢出和丢包。按探针、固件、目标及实际档位记录。空采集、模拟数据或 `START` 成功均不能替代这一项。
