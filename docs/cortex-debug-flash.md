# Cortex-M Flash 软件断点兼容性审核

本轮读取 7,192 条内置目标记录，逐 Bank 解析 8,085 条烧录绑定。按加载到 RAM 的算法代码字节计算 SHA-256，得到 385 个不同的代码摘要。同一份代码可配不同的地址、容量、扇区和工作区。准入以目标和所选 Bank 为单位。完整结果见 [逐 Bank 清单](cortex-debug-flash.tsv)。

## Software 策略与覆盖率

[逐目标路径](flm-audit/flashloader.tsv)按设备记录统计，每条选择一个可用 Bank 举例。共 7,192 条，其中 1,110 条有专用路径，6,034 条可尝试通用 Flashloader，48 条返回无法写入的原因。运行 python3 -B scripts/page-debug.py --write 可更新清单。

- Software 优先使用专用路径。其余内置设备使用所选 Bank 的下载算法，按目录与 FLM 交集限定地址。Auto 不会自动运行通用下载算法。Hardware 保持原行为。
- WebUI、Desktop 和 GDB Server 共用现场预检。调试时不执行板级初始化脚本或整片擦除。先保存完整扇区，再调用 FLM 擦除、按页写入含 Thumb BKPT 的镜像并回读整个扇区。移除时先比对补丁，数据变化时保留备份并报错。
- 覆盖率依据通用路径首尾扇区的烧录规划。实际写入还取决于现场、保护状态和算法返回值。通用路径缺少统一的芯片 UID 与外设状态校验，需确认型号、容量和 Bank。下载算法可能改变时钟、看门狗等状态。执行中断且无法确认清理成功时保留备份，在检查原始扇区和设备状态前不要继续运行。

### 扇区与工作区限制

仅有一个擦除扇区的代码 Flash 禁用软件断点，避免修改断点时擦除整个存储区。判断依据是所选 Bank 与算法交集内的擦除几何，与起始地址和编程页大小无关。硬件断点和普通下载不受影响。

算法可使用目录声明的 ITCM 或 SRAM，包括零地址工作区，但不能与向量表、Flash 或其别名重叠。板载映射、算法自带的外部存储属性以及 `mappedReadLoaders` 声明的厂商和算法文件名组合均启用 XIP 读取校验。PSoC 6 的两个核共用 CM0+ 烧录服务，要求两核已暂停且 CM0+ 的 NMI 向量必须位于目标 Flash 之外并指向 ROM 处理程序。调试器不会代为复位或改写向量。任一核发生复位时，停止恢复旧现场。

### 外部 Flash 与 XIP

选择与实物一致的板卡和 Bank。开始时须能通过当前 AP 读取 XIP 窗口，内核必须停在受支持的单安全域，缓存关闭。工作区使用所选算法声明的 RAM，禁止覆盖正在使用的向量表或栈。调试期间不重跑复位、板级配置或 ECC 清零。

外部算法通过 Init(3) 建立读取模式。每次擦除前、擦除后、写入后均对比读取模式与 UnInit 后的整扇区内容。擦写模式内不读取 XIP。通用算法在恢复 RAM 前和恢复寄存器后分别校验全部目标扇区。校验失败时不写回应用 PC。三端在最终回读确认前保留未完成标记与备份，并阻止继续运行。回读校验不能证明控制器时序和所有外设寄存器均已还原。

本批 183 条 NXP 记录包含 162 条外部 Flash、19 条 MCXE3 内部 Flash 和 2 条板卡绑定的 MKE。MCXE3 复用只读的容量、工作区与双核状态检查，要求运行中的 SRAM 已完成初始化。模拟探针逐条测试一个可用 Bank 的写入与撤销，未执行真机验证。其余记录见[阻塞清单](flm-audit/flashloader-blocked.csv)。

## 批量算法分析

[全量审核结果](flm-audit/README.md)包含分类统计、厂商覆盖率和优先复核清单。审核范围为内置目录中能被 `Catalog::loader` 解析的所有 Bank，另含实际选用的调试替代算法。仅有 DFP 链接、没有可解析算法的目标不进入分母。

### 运行与复现

在仓库根目录使用 Python 3.10+、Unicorn 2.1.4、Rust 项目构建环境，以及 PATH 中的 `arm-none-eabi-objdump`。生成当前快照时使用 Arm GNU Toolchain 13.2.Rel1。不同版本的反汇编器或模拟器可能改变观测结果。

```sh
python3 -m pip install unicorn==2.1.4
python3 -B scripts/audit_flm.py
python3 -B scripts/audit_flm.py --check
python3 -B scripts/test_flm_audit.py
```

首次运行会调用 Rust 的离线导出测试，在临时目录写入算法和实际 RAM 布局，退出后清理。可用 `--out <目录>` 指定输出位置。`--check` 在临时目录重新生成数据，再逐文件比较。测试会核对原有的 [Bank 基线](cortex-debug-flash.tsv) 和运行时审批清单。目录发生变化时，先按文末步骤复核并更新基线。

### 如何读清单

- [algorithms.tsv](flm-audit/algorithms.tsv) 按运行时指纹汇总。代码相同但入口、静态基址偏移或页长不同的记录分开。四个分类列给出各自的 Bank 数，`profiles` 指向候选描述编号。
- [banks.tsv](flm-audit/banks.tsv) 保留目录记录和 Bank 索引。`download` 和 `debug` 分别标明两条路径对应的描述编号，`approved` 关联现有清单，`path` 表示可用的调试路径。索引只在同一版快照内有效。
- [candidates.json](flm-audit/candidates.json) 按指纹、内核、地址、工作区和扇区表等实际仿真参数去重。`static` 以代码摘要为键，`profiles` 包含入口、RAM、读写地址、模拟返回值和分类依据。`candidate` 给出可复核的算法字段。控制器保留为空，贡献者仍须确认控制器、设备签名、工作区和异常恢复策略。工具不会改写运行时清单。

分类先匹配现有 `DebugTarget` 审批。原算法通过时记为 `direct`，使用专用替代时将原算法归入 `replace`。未获批的算法若缺少 UnInit 或命中[替代审核规则](../scripts/flm_audit_rules.json)，也归入 `replace`。当前规则要求同厂商、同一次 Init 调用中同时观察到三个指定地址和值，表示该路径有配置看门狗的风险。若能证明路径对特定设备不可达，可以重新审核。其余有外部存储、独立处理器、特殊地址窗口、安全视图或固定工作区等障碍的归入 `unsupported`。剩余项目归入 `guard`，包括待核对的身份、控制器、内核、脚本和现场保护。成功返回不能自动获得准入，多个障碍可以同时存在。

### 仿真证据的边界

静态扫描按 Thumb 线性反汇编，记录 PC 相对加载可能引用的外设地址和特殊指令。数据池可能被误解为指令，常量也可能只是数值。静态线索不能单独证明运行时访问。

Unicorn 在隔离内存中加载代码，设置实际的入口、栈、R9、返回陷阱和页缓冲区。采样擦除及编程两种 Init 和 UnInit、首扇区擦除、首页编程及存在的范围检查入口。每个入口独立启动，避免 Init 轮询挡住其他入口。Init 成功时再在同一实例调用匹配的 UnInit。每次调用上限 4,096 条指令，最多补映射 32 个清零数据页。轨迹截断会标记 `truncated`。M0+ 和 M23 使用 M0 近似，M55 和 M85 使用 M33 近似。

这是路径采样。外设没有真实时序、写一清零、只读或自动上锁等语义。独立调用可能缺少初始化状态，固件可能停在身份检查、轮询或 ROM 调用处。非零残留、异常和超时均需复核。只采样首地址无法证明整片 Flash、所有 Bank、其他安全域或异常恢复正确。已审批算法另用文末的专用控制器仿真测试，真机结论仍需 HIL。

## 专用路径支持范围

| 路径 | 目标数 | 范围 |
| --- | ---: | --- |
| 调试专用 FLM | 184 | STM32F0 13 个子系列，105 条按 1 KiB 擦除，79 条按 2 KiB 擦除 |
| 内置 FLM | 85 | STM32F100（17）、F101（26）、F102（6）、F103（26）、F105（6）、F107（4）。其中 36 个目标按 1 KiB 擦除，49 个按 2 KiB 擦除 |
| 内置 FLM | 121 | GD32F101、F103、F105、F107 分别为 29、35、19、17 条，F130、F150、F170、F190 分别为 9、4、5、3 条。其中 36 条横跨两个硬件 Bank |
| 内置 FLM | 15 | GD32E230、GD32E231，单安全域 Cortex-M23，1 KiB 擦除 |
| 调试专用 FLM | 85 | STM32F205、207、215、217，M3 |
| 调试专用 FLM | 324 | STM32F401、405、407、410、411、412、415、417、427、429、437、439、446、469、479，M4 |
| 调试专用 FLM | 198 | STM32F722、723、732、733、745、746、756、765、767、768、769、777、778、779，M7 |
| 调试专用 FLM | 94 | AT32F415（14）、F421（24）、F423（22）、F425（16）、KL25/KL26/KL46（3）、K32L2B（15） |
| 停核直写 | 4 | nRF52832_xxAA、nRF52832_xxAB、nRF52833_xxAA、nRF52840_xxAA |

选择内置芯片或开发板对应的 Main Flash。KL25Z128 和 KL46Z256 的物理 Flash 从零开始，断点从 `0x800` 起开放。其他 FLM 使用从 `0x08000000` 开始的物理代码窗口，拒绝地址零的启动别名。更新前已缓存的设备如缺少调试算法字段，需要从新目录重新选择。WebUSB 使用支持 WebAssembly JSPI 的浏览器。默认 Hardware 走 FPB，Auto 优先 FPB，显式 Software 才强制写入。无法确认调试现场时会停止操作。

共计 1,110 条目录记录，其中 1,106 条走 FLM。目录可能同时收录基本型号与封装后缀。通过目录审核的记录仍需每次进行现场预检。

## 通用执行模型

普通下载继续使用 `FlashPlan`。断点使用独立的 `DebugTarget`，由内置目录解析生成。WebUI、Desktop 和 GDB 只能提交设备选择和断点日志，不能指定要执行的代码、入口地址或工作区。

1. **设备与算法分开审核。** 设备提供身份、内核、物理 Bank 和 RAM。算法审核覆盖实际装入 RAM 的代码和调用约定。相同算法可以覆盖多个容量和封装，设备之间保留各自的边界与身份检查。
2. **目录展示与执行共用准入。** `DebugTarget::resolve` 检查设备策略、完整擦除布局、算法和实际 RAM 布局。普通下载和调试使用不同算法时，两者必须覆盖相同的物理扇区。执行时重新解析并将算法范围收窄到选中的 Bank。
3. **每次操作单独预检。** [事务执行器](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/src/debug_patch.rs) 调用通用烧录规划器生成实际扇区集合。内核模块保存寄存器和工作 RAM，控制器模块检查保护和时钟。任一步失败都不能自动切换为普通下载或重新擦除。
4. **失败后按证据恢复。** 核对停核、复位、异常和芯片身份后才能恢复原现场。控制器仅处理已知的可逆变化。无法确认写入结果时保留日志并禁止自动继续。

目前 1,106 条 FLM 绑定复用 27 份调试算法，另有 4 条 NVMC 记录使用停核直写。两条路径共用地址规划和日志格式。普通下载算法的数量、调试算法的数量和设备记录数分别统计。

## 贡献者接入指南

[共享能力清单](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/debug-capabilities.json) 随程序构建。原生端与两个 WASM 模块使用同一个 [Rust 解析器](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/src/debug_mcu.rs)。前端从清单读取 NVMC 名称和容量，FLM 能力由目录解析后提供。导入 DFP 或发送 RPC 都不能添加调试能力。

| 变化 | 接入位置 | 需要验证 |
| --- | --- | --- |
| 同系列新型号或封装 | `devices[].variants` | 核对内置来源、厂商、型号前缀、Flash 与 SRAM 容量。相同来源、厂商和容量下的前缀不能重叠 |
| 新硬件身份 | `identities` 和 `devices` | 只读签名地址、修订号、芯片代码和掩码、容量格式、可选设计者字段。保持日志中的 `part` 稳定且唯一 |
| 新算法或算法升级 | `algorithms` | 复核代码副作用、控制器及调用约定，验证入口偏移、扇区、页长和工作区。不要仅更新摘要来消除失败 |
| 同一控制器布局的策略差异 | `controllers` | 核对时钟、选项位、保护范围、第二个 Bank 的起始偏移及超时恢复模式。使用 `rangeCheck` 时算法必须提供范围检查入口 |
| 新寄存器布局或恢复动作 | [控制器适配](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/src/debug_controller.rs) | 先实现只读预检、忙状态检查、成功后的状态等价性和错误恢复。配置不能添加任意寄存器写入 |
| 新内核能力 | [现场保护](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/src/debug_context.rs) | 只访问已实现寄存器，验证栈、向量表和安全域。复位或异常后禁止写回旧现场 |

例如，若新封装沿用 `GD32E230` 前缀、相同内置来源和已有容量组合，加入普通目录后即可复用现有绑定。若新型号只有 16 KiB Flash 和 4 KiB SRAM，应在相应设备的 `variants` 中单独增加一组，避免误放行同一算法支持的其他容量。以下前缀仅为示例。

```json
{"prefixes": ["EXAMPLE239"], "kib": [[16, 4]]}
```

`kib` 的第二项为签名中的 SRAM 容量，零表示签名不提供该字段。`regions` 使用字节偏移和擦除字节数，`workspace` 依次给出相对 RAM 的偏移、长度和栈大小，单位均为字节。同一份经审核的代码可以用于不同的布局。为每种布局定义独立的算法名称，保留实际代码指纹。页式控制器的 `secondBank` 是第二个 Bank 相对于 Flash 起点的字节偏移，零表示单 Bank。它必须落在扇区边界上。若两侧擦除粒度相同，无需在 `regions` 重复声明。

清单格式或引用无效时停用该清单。运行时若硬件签名同时匹配多个身份，停止探测，不按声明顺序选取。新增内置来源、只读寄存器地址、替代算法二进制或控制器动作仍须在 Rust 中审核接入。

[共享规划器](../src-tauri/src/cortex_flash.rs) 负责分批读取、地址校验和整扇区日志。WebUI 和 Desktop 在首次读取前核对缓存的完整扇区表。GDB 从内置目录重新绑定设备。三端在读取 UID 前按选中型号核对签名中的 SRAM 容量。目录向前端返回 `part` 和 `regions`，其中每项为相对偏移和擦除字节数。目录、GDB 和执行器通过同一绑定函数核对物理 Bank、实际容量和每个擦除区间。相邻区间的分界必须对两侧的擦除单位都对齐。执行器对最终使用的算法再次核对布局。GDB 协议和持久化日志无需携带算法或寄存器地址。旧缓存缺少几何信息时需重选设备。

运行时审核摘要由 `fingerprint` 计算。先写入加载后的代码字节，再依次写入 Init、UnInit、EraseSector、ProgramPage、ProbeXCheckRange 的入口偏移、静态基址偏移和编程页长。数值均为小端 u32，缺失入口用 `0xffffffff` 表示，最后计算 SHA-256。TSV 的 `code_sha256` 仅用于统计普通下载代码。运行时独立检查控制器兼容性和布局，不能用 TSV 摘要代替审核。

目前这组 FLM 适配器只适用于 AP0、单安全域、已审核的物理基址和兼容的控制器寄存器布局。不同基址、TrustZone 双域、外部存储或其他控制器需要补相应能力和测试。普通下载成功不能证明能恢复调试现场。

## 调试专用控制器与扩展内核

设备描述通过算法绑定到 `driver: page` 或 `driver: sector`。页式和扇区式驱动分别实现快照、范围检查和超时恢复，描述文件不能提供寄存器写入脚本。[现场保护层](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/src/debug_context.rs) 独立处理停核、工作 RAM、向量表、栈和寄存器。新控制器必须明确给出超时后还能安全执行的动作。扇区保护位和擦除超时命令按已验证的 FLM 扇区表从物理起点编号，跨区间不重新计数。

恢复前重新检查整份内核快照，包括 VTOR、FPB、DEMCR、缓存与浮点状态。只有工作 RAM 写回并逐字节读回一致后才恢复寄存器。每批写入前确认停核且未复位，最后一批恢复 PC。若检测到目标已重新启动，不再为旧操作请求停核。链路丢失或目标状态变化仍可能导致现场只恢复了一部分，此时需保留日志并人工检查。

- M4、M7 和 M33 检查 CPACR、浮点活动状态和缓存。浮点可访问时保存并读回校验 S0–S31 和 FPSCR。拒绝惰性浮点压栈、活动异常、工作区与栈指针或向量表重叠等情况。
- M33 仅接受单安全域证据，检查 MSPLIM、PSPLIM，拒绝安全扩展或状态不明确的目标。专用路径目前只有模拟探针覆盖。[GD32E50x 手册第 270 页](https://www.gd32mcu.com/data/documents/userManual/GD32E50x_User_Manual_Rev2.2.pdf#page=270) 和 [DFP 1.3.2](https://gd32mcu.com/data/documents/pack/GigaDevice.GD32E50x_DFP.1.3.2.pack) 未提供足以准入的实测身份匹配值。
- [STM32F401](https://github.com/STMicroelectronics/cmsis-device-f4/blob/master/Include/stm32f401xc.h) 和 [STM32F746](https://github.com/STMicroelectronics/cmsis-device-f7/blob/master/Include/stm32f746xx.h) 共用[扇区算法源码](../src-tauri/vendor/probex-host-tools/desktop/tools/stm32-sector-debug/flash.c)。扇区分别为 16/64/128 和 32/128/256 KiB，按实际容量截断。编程单次 1 KiB，逐字节写入。拒绝 DMA 或窗口看门狗时钟开启、HSI 未就绪、硬件看门狗模式、Flash 加速器开启或目标受保护的情况。算法不改变时钟、等待周期、选项字节或看门狗。
- [STM32F1](https://github.com/STMicroelectronics/cmsis-device-f1/blob/master/Include/stm32f103xb.h) 也要求 HSI 已就绪、OBR 的 IWDG_SW 置位。STM32F0 和 STM32F1 的页式驱动通过 `checkWindowWatchdog` 检查 APB1 窗口看门狗时钟，开启时拒绝执行。软件模式无法证明应用没有启动独立看门狗。不能排除运行途中复位时，应优先用硬件断点。
- 扇区算法返回超时后，仅在确认同一目标仍停核、控制器已空闲、命令与环境完全符合预期时清理完成位并重新上锁。超时依然返回失败。忙、状态异常或响应丢失时禁止猜测控制器状态。复位或异常进入后禁止回写原寄存器现场。保留未确认的扇区日志供恢复。

### STM32F2、F4、F7 扇区批量准入

[逐型号清单](stm32-sector-admission.tsv)列出新增审核的 602 条目录记录及每条的绑定数量，不含原有 F401 和 F746 共 59 条。F2 新增 85/85，F4 新增 291/330，F7 新增 172/187。合计新增 548 条，暂缓 54 条。多个封装可以共用同一硬件 ID，不能用封装名推断芯片版本。

| 控制器配置 | 核心 | ID | 扇区 KiB | 最大保护位数 | 容量半字地址 |
|---|---|---|---|---:|---|
| f2 | M3 | 411 | 16、64、128 | 12 | 0x1FFF7A22 |
| f4 | M4 | 423、433、413、458、431、441、421 | 16、64、128 | 12 | 0x1FFF7A22 |
| f72 | M7 | 452 | 16、64、128 | 8 | 0x1FF07A22 |
| f7 | M7 | 449 | 32、128、256 | 8 | 0x1FF0F442 |
| f42 | M4 | 419、434 | 每 Bank 16、64、128 | 每 Bank 12 | 0x1FFF7A22 |
| f76 | M7 | 451 | 32、128、256 | 12 | 0x1FF0F442 |

ID 按十六进制列出。先匹配 CPUID、停核、设备 ID 和版本，再取相应地址的对齐字高半字，匹配型号容量后才访问 UID。ID 参考 [OpenOCD STM32F2x 驱动](https://github.com/openocd-org/openocd/blob/master/src/flash/nor/stm32f2x.c)，不执行其 ID 修正逻辑。寄存器和保护位参见 ST 的 [F205](https://github.com/STMicroelectronics/cmsis-device-f2/blob/master/Include/stm32f205xx.h)、[F407](https://github.com/STMicroelectronics/cmsis-device-f4/blob/master/Include/stm32f407xx.h)、[F722](https://github.com/STMicroelectronics/cmsis-device-f7/blob/master/Include/stm32f722xx.h)、[F745](https://github.com/STMicroelectronics/cmsis-device-f7/blob/master/Include/stm32f745xx.h) 及 [F4 HAL 扇区定义](https://github.com/STMicroelectronics/stm32f4xx-hal-driver/blob/master/Inc/stm32f4xx_hal_flash_ex.h)。

#### 第六阶段的 257 条候选

| 布局 | 目录记录 | 运行时准入条件 |
|---|---:|---|
| F42x、43x、46x、47x，512 KiB 或 1 MiB | 95 | 单 Bank，DB1M 清零 |
| 同系列 2 MiB | 74 | 两个 1 MiB Bank，保守要求 DB1M 清零，拒绝交换 |
| F76x、77x，1 MiB 或 2 MiB | 88 | nDBANK 置位的单 Bank。30 条有两份下载描述，仅允许与单 Bank 扇区表一致的那份 |

三端在确认身份后检查选项字锁定状态、SYSCFG 时钟和复位状态。读取 MEMRMP 前后两次采样必须一致，SYSCFG 必须已脱离复位。禁止打开外设时钟或从启动选项猜测当前映射。每个身份与容量组合只允许一种物理布局，因而现有日志可以沿用。恢复时即使扇区看似已经还原，也要重新探测。时钟关闭、映射交换、F4 的 1 MiB 双 Bank 或 F7 的双 Bank 模式均停止操作。寄存器见 [F429](https://github.com/STMicroelectronics/cmsis-device-f4/blob/master/Include/stm32f429xx.h)、[F469](https://github.com/STMicroelectronics/cmsis-device-f4/blob/master/Include/stm32f469xx.h)、[F767](https://github.com/STMicroelectronics/cmsis-device-f7/blob/master/Include/stm32f767xx.h) 和 [F7 HAL 模式定义](https://github.com/STMicroelectronics/stm32f7xx-hal-driver/blob/master/Inc/stm32f7xx_hal_flash_ex.h)。

`BankMap` 在窗口偏移和物理 Bank、局部偏移之间双向转换。F4 的第二个 Bank 从 `0x08100000` 重新计算扇区，写保护取 OPTCR1 的局部 nWRP 位，擦除命令用局部编号加 16，参见 [OpenOCD 扇区编码](https://github.com/openocd-org/openocd/blob/master/src/flash/nor/stm32f2x.c#L589-L598)。主机和片上算法在首次擦除前检查整个计划。主机在每次调用前核对映射和两组保护位。超时后仅当控制器空闲且命令与目标物理扇区匹配时允许重新上锁。恢复工作 RAM 前、写回原 PC 前分别复核身份、映射与保护状态。若这些条件变化，保持停核并保留日志。日志可区分完整原图与完整补丁，遇到部分写入或状态不明时保留备份并禁止自动继续。

| 暂缓原因 | 记录 | 补充条件 |
|---|---:|---|
| extended-protection | 36 | F413/423 待核对扩展保护位与扇区编号，暂不按小容量截断放行。 |
| value-line-axi | 14 | F730/750 的 64 KiB AXI 绑定需独立确认物理窗口、身份和执行映射。 |
| alternate-source | 4 | pyOCD 的通用型号记录缺少本批审核的 DFP 来源和精确容量约束。 |

同一寄存器布局的新型号只改 [profiles.json](../src-tauri/vendor/probex-host-tools/desktop/tools/stm32-sector-debug/profiles.json) 中已审核的 ID、型号前缀和 KiB 集合。生成器按型号保留不同的容量限制，按 ID 汇总 FLM 内部的合法容量，生成受限的寄存器配置、算法指纹、设备描述和静态资源映射。修改后复核差异并运行下方测试。新控制器布局仍需审核硬件语义。清单中的条目仅允许进入运行时预检，不能绕过现场保护。

生成前校验 JSON 重复键、未知字段、ID 冲突、型号容量重叠、扇区边界和 DFP 来源。生成器仅更新由它管理的扇区配置。原生和 WASM 解析器还会独立检查布局、容量上限、算法来源和工作区。FLM 在读取容量前校验内核、芯片 ID 和修订号，编程只接受约定的 1 KiB 页缓冲区。缓冲区地址由 RAM 基址加 2048 字节得到，主机在擦除前验证实际规划结果。变更此约定时需要同步更新生成器、运行时校验和模拟测试。

从仓库根目录重建并仿真。修改二进制后需要重新审核算法指纹。Unicorn 验证控制器模型和访存范围，模拟探针覆盖主机恢复逻辑，两者均未验证真机时序。

```sh
python3 -B scripts/test_sector_profiles.py -v
python3 -B src-tauri/vendor/probex-host-tools/desktop/tools/build_stm32_sector_debug.py
python3 -B src-tauri/vendor/probex-host-tools/desktop/tools/build_stm32_sector_debug.py --check
python3 -B scripts/check-sector-flm.py
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib sector_catalog_admission
```

测试默认逐行比对已审核清单。调整准入范围时，先核对变化原因和预期数量，再以 `PROBEX_SECTOR_AUDIT="$PWD/docs/stm32-sector-admission.tsv"` 环境变量运行上述 Rust 测试更新清单，随后重新生成逐 Bank 和全量审核报告。Web 目录测试逐条比对相同的清单，GDB 回放测试检查所有已准入的算法及错误容量。

## STM32F0 调试专用算法

普通下载保留目录中原有的 6 份 DFP 算法。这些算法在初始化时修改 FLASH_ACR，存在配置和刷新独立看门狗的路径。软件断点只使用[自研 FLM](../src-tauri/vendor/probex-host-tools/desktop/tools/stm32f0-debug/flash.c)，两种构建均按 256 字节编程。算法只向 Flash 控制器的 KEYR、SR、CR、AR 和目标 Flash 半字写入。没有整片擦除入口，不写时钟、等待周期、选项字节或看门狗。

| DBGMCU ID | 型号 | 容量 KiB | 擦除 KiB |
| --- | --- | --- | ---: |
| 0x444 | F030x4/x6、F031、F038 | 16、32 | 1 |
| 0x445 | F042、F048、F070x6 | 16、32 | 1 |
| 0x440 | F030x8、F051、F058 | 16、32、64 | 1 |
| 0x448 | F070xB、F071、F072、F078 | 64、128 | 2 |
| 0x442 | F030xC、F091、F098 | 128、256 | 2 |

表内容量为每组的并集。运行时还要与所选 Bank 精确匹配。器件 ID 和页组织参见 ST [RM0091](https://www.st.com/resource/en/reference_manual/rm0091-stm32f0x1stm32f0x2stm32f0x8-advanced-armbased-32bit-mcus-stmicroelectronics.pdf) 和 [RM0360 调试章节](https://docs.dirba.io/rm0360-stm32f030x4-x6-x8-xc-070x6-xb/26-debug-support-dbg/)。调试 ID、容量和 UID 分别从 `0x40015800`、`0x1FFFF7CC` 和 `0x1FFFF7AC` 读取，见 [ST CMSIS 头文件](https://pigweed.googlesource.com/third_party/github/STMicroelectronics/cmsis_device_f0/%2B/585a3b869a351f4c372a51171b5ffa2b5be2efaf/Include/stm32f030x6.h)。

- 只接受 HSI 已启用且就绪、软件看门狗模式、无读写保护、控制器空闲且上锁的现场。调试 ID 无法读取时停止，不代为开时钟。软件模式仍可能已启动看门狗，运行期间发生复位时禁止回写旧现场。
- 在声明的工作 RAM 内使用 `[0x20000100, 0x20000800)`，保留可能映射到地址零的 SRAM 向量表。M0 不访问 M3 的 VTOR、FP_REMAP、MPU、CFSR 和 HFSR。检测到 SRAM 断点冲突、活动异常或 DMA 时拒绝执行。
- Armv6-M 区分 Cortex-M0 和 M0+。M0+ 有可选的 VTOR 和 MPU，需按具体芯片审核，禁止套用 STM32F0 身份。意外复位、异常进入或丢失停核证据时保留备份，避免伪造异常返回。控制器持续忙时不强行重锁，也不自动重试擦除。

## STM32F1 XL

STM32F101/103 的 768 KiB 和 1 MiB 型号使用同一份 XL 算法，两个 Bank 都按 2 KiB 擦除。分界地址为 `0x08080000`。根据 [ST PM0068](https://www.st.com.cn/resource/en/programming_manual/pm0068-stm32f10xxx-xldensity-flash-programming-stmicroelectronics.pdf)，只接受 BFB2 和 WDG_SW 均置位的配置。跨界写入前检查两个 Bank 的状态和写保护，排除同器件码的已知 GD32 修订号。

## NXP 和 AT32 页擦写

三端通过同一份控制器配置选择驱动。新封装只需目录提供匹配的系列、内核、主 Flash 和工作 RAM。每次调试仍会读取硬件身份和容量，核对物理地址、擦除布局及保护状态。下载算法满足执行条件且指纹一致时直接复用，否则使用同一 Flashloader 加载匹配的调试驱动。全量审核从 Rust 导出实际选择结果。

旧版 AT32 断点标识按封装分配。升级前请先清除软件断点并恢复原扇区，升级后重新选择设备，避免将旧恢复日志误用于新布局。

在仓库根目录运行。需要 Python 3、Unicorn 2.1.4、Arm GNU Toolchain、Rust、rustfmt 和项目的 Web 构建依赖。从手册重提 PID 表还需 pdftotext。

```sh
# 离线核对生成物和 Unicorn 擦写、恢复测试
python3 -B scripts/page-debug.py --quick
# 完整回归，包括 Rust、GDB 协议回放、目录审核、前端和 WebAssembly
python3 -B scripts/page-debug.py
# 下载并校验手册，重建算法、绑定和覆盖报告，再跑完整回归
python3 -B scripts/page-debug.py --write --manual-dir /tmp/probex-manuals --fetch
```

新系列先审核寄存器语义、擦除粒度、看门狗、缓存、工作区和异常恢复条件，再更新[系列配置](../src-tauri/vendor/probex-host-tools/desktop/tools/page-debug-profiles.json)。AT32 按控制器类、UID 系列和容量定义擦除布局。手册 PID 表仅用于回归采样，更新样本时复核提取结果及 `pidSha256`。Kinetis 的 SDID、容量和 RAM 偏移取自人工审核的配置。脚本校验下载的手册哈希，已有缓存可省略 `--fetch`。不传目录时直接使用仓库中的 PID 表。[逐型号清单](flm-audit/page-debug-review.tsv)列出匹配算法和待审原因。容量提示用于筛查，不能单独作为准入证据。

- [K32 L2 容量表](https://www.nxp.com/docs/en/fact-sheet/K32-L2-FS.pdf)与内置 FLM 的 FlashDevice 描述符一致。[封装配置](../src-tauri/vendor/probex-host-tools/desktop/tools/kinetis-banks.json)修正 K32L2A31 的 3 条记录和 K32L2B11、21 的 10 条记录。A31 使用 2 KiB 扇区，只开放普通烧录。B11、21、31 分别为 64、128、256 KiB，按 [K32L2B 手册](https://www.mouser.com/pdfdocs/NXP_K32L2B_RM.pdf) 检查 SIM_SDID 和 FCFG1，保留前两个扇区。通用 K32L2B 条目不自动选择容量。
- [KL26](https://www.nxp.com/docs/en/data-sheet/KL26P121M48SF4.pdf) 和 [KL27](https://www.nxp.com/docs/pcn_attachments/16881_KL27P64M48SF6.pdf) 的 256 KiB 型号均使用 32 KiB RAM。FRDM-KL27Z 单独保留 MKL27Z64VLH4 的 64 KiB 映射。KL27 的 SUBFAMID 未能唯一确认，仅开放普通烧录。
- [AT32F423](https://www.arterychip.com/download/RM/RM_AT32F423_V2.04_EN.pdf) 的 64、128 KiB 型号使用 1 KiB 扇区，256 KiB 型号使用 2 KiB 扇区。主机与 RAM 算法均核对 UID 高字节的系列号，避免相同 PID 跨系列误识别。
- [KL46 参考手册](https://community.nxp.com/pwmxy87654/attachments/pwmxy87654/kinetis/30012/2/KL46P121M48SF4RM.pdf) 中的 256 KiB 配置复用下述 FTFA 约束。工作区从 `0x20000000` 开始。
- [AT32F421](https://www.arterychip.com/download/RM/RM_AT32F421_V2.05_EN.pdf) 和 [AT32F425](https://www.arterychip.com/download/RM/RM_AT32F425_V2.06_EN.pdf) 按 1 KiB 擦除。要求两组预取均已关闭。每次写控制寄存器保留 LPMEN，结束后核对原值。

- [KL25 参考手册](https://community.nxp.com/pwmxy87654/attachments/pwmxy87654/kinetis/8734/1/KL25P80M48SF0RM.pdf) 第 12、18、27 章。FRDM-KL25Z 使用 MKL25Z128xxx4，按 1 KiB 擦除。保留向量表和 Flash 配置所在的前两个扇区。要求 RUN 模式、FTFA 时钟开启、COP 关闭、DMA 和 USB 时钟关闭、缓存和推测读取关闭。算法只发送扇区擦除与长字编程命令，完成后恢复命令缓冲。忙超时保留备份并停核。
- [AT32F415 参考手册](https://www.arterychip.com/file/download/2002) 第 5、23 章。64 和 128 KiB 型号采用 1 KiB 扇区，256 KiB 型号采用 2 KiB 扇区。按 IDCODE 高 20 位、UID 系列和容量匹配，AT-START-F415 对应 AT32F415RCT7-7。要求 HICK 稳定，预取、sLib、扩展映射和硬件看门狗关闭，整片无读写保护。
- 恢复时先核对控制器状态和工作 RAM，再回读通用寄存器及已保存的浮点寄存器。控制器仍忙、命令缓冲区改变或寄存器回读不一致时，保持停核并保留 Flash 日志，不写回原 PC。两端和 GDB 都不会代改上述应用配置。条件不满足时使用硬件断点。验证范围为寄存器模型、Unicorn 和协议回放，尚未实板验证。

## GD32F1、GD32E23 和 AT32

共检查 724 条记录。GD32F1 的 147 条中有 121 条可进入运行时预检。第二阶段审核剩余的 98 条，新增 36 条单 Bank 和 36 条双 Bank，另有 26 条保持关闭。以下数量是目录适配范围，未进行板级 HIL。

### GD32F1 身份识别

| 内置算法 | 记录 | 调试 ID 筛选 | Flash 容量 KiB | UID 首地址 |
| --- | ---: | --- | --- | --- |
| GD32F10x-MD | 22 | `0x13030410` | 16、32、64、128 | `0x1FFFF7E8` |
| GD32F10x HD | 18 | `0x13090414` | 256、384、512 | `0x1FFFF7E8` |
| GD32F10x XD | 24 | `0x13090430` | 768、1024、2048、3072 | `0x1FFFF7E8` |
| GD32F10x CL | 36 | 低 16 位 `0x0418`，有效版本及厂商校验 | 64、128、256、384、512、768、1024 | `0x1FFFF7E8` |
| GD32F1x0 | 21 | `0x13030410` | 32、64 | `0x1FFFF7AC` |

HD、XD 和 CL 复用同一份 ProbeX-GD32F10x.FLM。按所选型号和容量核对 [Flash 与 SRAM 组合](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/src/debug_mcu.rs)，对应 GD32F10x DFP 2.0.3 和 GD32F1x0 DFP 3.2.1。先读取 `0x1FFFF7E0` 中的两个容量字段，再按算法组选择 UID 地址。电子签名布局见 [GD32F10x 手册](https://www.gd32mcu.com/data/documents/userManual/GD32F10x_User_Manual_Rev2.9.pdf#page=42) 和 [GD32F1x0 手册](https://www.gd32mcu.com/data/documents/userManual/GD32F1x0_User_Manual_Rev3.6.pdf#page=46)。

[公开样本](https://mecrisp-stellaris-folkdoc.sourceforge.io/bluepill-diags-v1.640.html)包括 GD32F103VK、GD32F103VE 和 GD32F130C8，不能外推到所有批次。CL 的筛选条件只经过模拟验证。执行器还要求 CoreSight ROM 表的 JEP106 厂商为 GigaDevice（续码 7、标识 81，参考[读取示例](https://www.blaatschaap.be/some-side-notes/)），防止把同样使用 0x418 的其他厂商芯片误作 GD32。实际芯片的调试 ID 或厂商码不符合时拒绝执行。

**以下两组不自动选择 UID 地址。** [GD32F101 数据手册](https://www.gd32mcu.com/data/documents/datasheet/GD32F101xx%20Datasheet_Rev3.3.pdf#page=9) 和 [GD32F150 数据手册](https://macrogroup.ru/upload/iblock/830/5rua7khaeb9a8cuxgzsx6pyg2g0bp21v/GD32F150xxDatasheetRev3.5.pdf#page=9) 显示容量组合存在重叠。需要独立的只读型号证据，不能依赖用户所选型号或猜测哪个地址看起来像 UID。

| Flash / SRAM KiB | 记录 | 保留硬件断点的系列 |
| --- | ---: | --- |
| 16 / 4 | 16 | GD32F101、F130、F150、F170、F190 的 x4 |
| 32 / 6 | 10 | GD32F101、F150、F190 的 x6 |

### GD32F1 双 Bank 事务

同一个目录 Main Flash 包含两个擦除区域。Bank0 从 `0x08000000` 开始，每次擦除 2 KiB。Bank1 从 `0x08080000` 开始，每次擦除 4 KiB。两者均按 1 KiB 编程。协议中的 pages 继续按首区单位表达容量。备份、原指令读取、断点跨越、写入和恢复按每个地址查实际扇区。执行前再次与 FLM 的扇区表比对。

双 Bank 器件即便只改 Bank0，也会在写入前核对两个控制器是否空闲、无错误且已上锁。执行各入口前复核设备标识和保护状态，完成后回读。第二组控制器的寄存器见 [GD32F10x 手册](https://download.gigadevice.com/User_Manual/GD32F10x_User_Manual_Rev2.9.pdf#page=60)。跨 Bank 写入中断时保留全事务原文和待处理标记，禁止自动运行或再次擦除。已恢复的完整扇区无需重写。出现半写扇区时需人工检查。

- **GD32E23** 只接入目录中已审核的 [E230](https://www.keil.arm.com/devices/gigadevice-gd32e230c6/processors/) 和 [E231](https://www.keil.arm.com/devices/gigadevice-gd32e231c6/processors/) 单安全域型号。核对 [DBG ID 和修订号](https://openocd.org/doc-release/doxygen/stm32f1x_8c_source.html)、[Flash 和 SRAM 配对](https://www.gd32mcu.com/data/documents/userManual/GD32E23x_User_Manual_Rev2.6.pdf#page=36) 以及 UID。M23 的 ID_PFR1 不能单独证明安全扩展缺失。校验活动 SP 与 CONTROL 选择的 MSP 或 PSP 一致，拒绝异常返回、跨域返回和 SRAM 断点冲突。保持硬件单步，不推测安全域或写入安全栈限制。
- 只有算法从约定的 BKPT 返回超时码、身份和停核状态仍一致、控制器已经空闲且仅出现预期变化时，才清理编程或擦除状态、恢复等待周期寄存器或地址寄存器并重新上锁。返回原错误并保留日志。若仍忙、发生复位或返回位置不明，禁止尝试控制器写入。
- **AT32** 的 378 条记录支持主 Flash 烧录。其中 76 条通过软件断点准入。

## 审核口径

TSV 中每行代表一个 Bank。地址、容量和编程页长分别见 `start`、`bytes`、`page`。编程页长与擦除单位分开。每行只记第一个匹配的分类，排除原因可能重叠。静态筛查仅用于选择进一步审查的对象，未证明所有被排除算法都存在副作用。

| policy | Bank 数 | 判定依据或继续开放需要的证据 |
| --- | ---: | --- |
| debug-flm | 206 | 内置 ProbeX STM32F1 和 GD32F1 算法。校验代码摘要、全部扇区几何、范围检查方式和退出入口 |
| gd-identity | 26 | 低容量 GD32F101 和 GD32F1x0 无法可靠区分 UID 地址 |
| debug-f0 | 184 | TSV 的页长与摘要对应普通下载算法。断点专用算法单独固定代码摘要，并逐扇区与目录对照 |
| debug-sector | 607 | STM32F2、F4 和 F7 已审核的 Bank 布局，必须通过时钟、加速器、保护及扩展现场检查 |
| debug-e23 | 15 | 单安全域 M23，核对内置算法摘要、物理容量、扇区和工作区 |
| direct-nvmc | 4 | 已适配停核写入，无需调用目录中的 FLM |
| small-workspace | 10 | 16 KiB 型号的工作区条件尚未验证 |
| processor-selection | 1,533 | 非 AP0 或具有明确处理器选择，需核对实际执行核、工作区和共享 Flash |
| external-or-board | 344 | 外部或板级存储，需要证明时钟、引脚和 XIP 映射能恢复 |
| debug-page | 94 | 复用调试现场与恢复日志，使用专用页擦写算法 |
| fixed-work-area | 66 | 预设固定布局，需确认保留区、复位和辅助核操作 |
| extended-context | 3,021 | 尚未通过设备级审核的扩展内核，需要验证缓存、浮点、安全域、控制器和工作区 |
| script-or-setup | 907 | 需审核脚本或初始化步骤，确认不依赖复位及不可逆配置 |
| unreviewed-side-effects | 1,068 | 尚需逐算法确认控制器、时钟、看门狗及失败路径的副作用 |

外部导入 DFP 没有获得软件断点权限。普通下载继续沿用原有流程。Armv8-M 和 Armv8.1-M 的执行上下文诊断与硬件单步策略保持不变。

## 事务和恢复

1. WebUI、Desktop 和 GDB 使用同一 Rust 规划器。FLM 和 NVMC 共用 `probe_step`，先确认内核和停核状态，再核对设备及容量，最后读取 UID。取整扇区原文后，检查断点对齐、重叠、跨扇区宽指令和已有 BKPT。FLM 路径再次从内置目录解析精确型号和 Bank，检查实际 CPUID、DBGMCU ID、容量及 96 位 UID。电子签名地址见 [ST RM0008](https://www.st.com/resource/en/reference_manual/rm0008-stm32f103xx-advanced-armbased-32bit-mcus-stmicroelectronics.pdf#page=1077)。
2. 只读预检覆盖停核、特权线程、异常、写保护、FPB 重映射、跟踪、MPU、DMA 时钟、RAM 和寄存器。执行前持久化原始扇区、地址、身份及校验和。实际写入阶段再次校验，复用 Flashloader 的布局、上传和调用逻辑。跳过常规连接、复位及下载脚本，禁止整片擦除。
3. 主机验证每个完整扇区的边界。STM32F0、F1 及本批扇区驱动额外调用 ProbeXCheckRange。GD32F1 无此入口，要求 FMC_WP 全为 1，选项保护位清零。擦除前再次比对保护寄存器及原文，擦除后验空、按页编程并回读。STM32F0 和 STM32F1 每页 256 字节，GD32F1、GD32E23 及本批扇区驱动每页 1024 字节。调试器保存工作 RAM 和寄存器，包括 MSP、PSP、xPSR、CONTROL 和屏蔽寄存器。返回后核对寄存器、RAM、控制器及关键调试状态。DFSR 的加载器陷阱由调试器清除，原停机原因由上层记录。
4. 正常重连只恢复能与备份及预期补丁匹配的内容，已恢复扇区不会再次擦写。FLM 执行期间 WebUI 和 Desktop 保存 pending 标记，GDB 使用同目录的 .pending 文件。断线、目标复位、部分写入或恢复无法确认时，保留记录并阻止自动继续，避免用旧上下文覆盖新启动状态。此时应保留备份，核对设备、Flash 内容与固件，无法确认时用已知正确的完整固件重新建立调试现场。RAM 和寄存器快照只存在于本次连接，不能跨断电恢复。

FLM 会临时运行内核。外设计时、看门狗、NMI 和运行期间产生的外部事件无法回滚。多扇区写入也不具备掉电原子性。需要严格保持时间或外设状态的场景应选择 Hardware。当前证据来自模拟探针、GNU GDB 回环和模拟执行，仍需真机验证。

## 复现

在仓库根目录运行。调试算法已经内置，第一行仅在重建 STM32F0 算法时运行，当前编译器为 arm-none-eabi-gcc 13.2.1。最后一项需要 Unicorn 2.1.4 以及 arm-none-eabi-nm 和 arm-none-eabi-objcopy。它在 Cortex-M0 和 Cortex-M3 模型执行原始 FLM，模拟同步完成的 Flash 控制器，覆盖 STM32F0 的 6 组、STM32F1 的 8 组容量和 GD32F1 的 36 组容量与 Bank 组合。另用 M0 模型执行 GD32E23 的 3 组算法指令，M23 现场保护由模拟探针测试覆盖。共 53 组，检查受保护时拒绝操作、最后一个扇区的补丁与还原、时钟状态和控制器重新上锁。

```sh
python3 -B src-tauri/vendor/probex-host-tools/desktop/tools/build_stm32f0_debug.py
PROBEX_PATCH_AUDIT="$PWD/docs/cortex-debug-flash.tsv" cargo test --locked --manifest-path src-tauri/Cargo.toml --lib audit_debug_loaders
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib debug_flm
npm run test:web
python3 src-tauri/vendor/probex-host-tools/desktop/tools/build_page_debug.py --check
python3 scripts/check-debug-flm.py
```
