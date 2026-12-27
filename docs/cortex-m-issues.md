# Cortex-M 问题清单与修复状态（P0–P4）

本清单是当前仓库对 Cortex-M（ARMv7-M / ARMv8-M / ARMv8.1-M）工作的权威问题列表。
没有真实 Cortex-M 板卡或厂商 DFP 包的环境只完成模型验证与 Mock HIL 验证；实板验证状态见
[`targets.md`](targets.md) 与 [`hardware-verification.md`](hardware-verification.md)。

状态说明：`Fixed` 表示已实现并有自动测试/模型验证；`Hardware pending` 表示代码链路已接入，
但真实目标/固件/厂商包验证仍需实板记录。

## P0 — TrustZone 安全调试与安全故障

| ID | 问题 | 状态 | 证据 |
| --- | --- | --- | --- |
| P0-1 | TrustZone 双视图寄存器读取（MSP/PSP/VTOR/fault/SFSR/SFAR/DSCSR） | Fixed | `cortex_security.rs`、`trustZoneSnapshot.ts`、`tests/trustZoneSnapshot.test.ts` |
| P0-2 | AP 安全视图切换与 CSW 恢复（AHB3/AHB5/AXI/APB4/5、APv2） | Fixed | `ApViewControl`、`programmer.rs`、mock HIL |
| P0-3 | AP/安全域校验与 AP IDR 类型映射 | Fixed | `cortex_security.rs` 单测 |
| P0-4 | 读取当前安全态（DSCSR.CDS） | Fixed | `SecurityViewSnapshot::current_security` |
| P0-5 | Secure Flash 归属检查与未知归属 fail-closed | Fixed | `FlashOwnership`、`check_flash_ownership`、`dfp_flash.rs` 单测 |
| P0-6 | Secure Fault 面板（SFSR/SFAR/DSCSR） | Fixed | `faultEngine.ts`、`FaultInspectorView.tsx`、`tests/secureFault.test.ts` |
| P0-7 | FNC_RETURN 与完整性签名校验（Rust/TS 一致） | Fixed | `debug_image.rs`、`stackUnwinder.ts`、`tests/fixtures/arm-unwind-vectors.json` |
| P0-8 | 安全调试解锁审计消息 | Fixed | `secure_debug_audit`、mock HIL |

## P1 — DFP/烧录与内核差异

| ID | 问题 | 状态 | 证据 |
| --- | --- | --- | --- |
| P1-1 | 真实/合成 DFP 动态算法序列执行 | Fixed | `dfp_runtime.rs`、`program_sequence`、mock HIL `MOCKSEQUENCE` |
| P1-2 | DFP 查询正式 UI、截止时间与取消 | Fixed | `CortexQueryDialog.tsx`、`cortexEngine.ts`、`cortex_engine.rs` 查询注册表 |
| P1-3 | 查询取消/超时/断开/多项查询测试 | Fixed | `dfp_queries_support_multiple_pending_cancel_timeout_and_disconnect` |
| P1-4 | 支持文件目录与脚本镜像路径参数 | Fixed | `CortexPackPicker.tsx`、`CortexProgramRequest`、`dfp_files.rs` |
| P1-5 | SWD TARGETSEL 输入校验与引擎传入 | Fixed | `CortexPackPicker.tsx`、`cortex_engine.rs`、`arm_batch.rs` |
| P1-6 | Flash 进度轮询与取消 | Fixed | `cortex_program_progress`、`cortex_cancel_program`、`ProbeBridgeView.tsx` |
| P1-7 | 烧录后重新挂接并运行到 main | Fixed | `withProgrammingLease` 后置回调、租约释放顺序、核心索引恢复 |
| P1-8 | DFP 包删除/更新/版本/失效目标清理/跨包搜索 | Fixed | `cortex_pack_delete`、`cortex_catalog_search_all`、`pruneImportedCortexTargets` |
| P1-9 | M42/STAR 系列 CPUID 身份与烧录接受 | Fixed | `cortex_core.rs`、`check_core`、mock HIL `mock_hil_accepts_m42_and_star_cpuid_identities` |
| P1-10 | M52 CPUID 身份（0x63/0xd24） | Fixed | `cortex_core.rs` 单测 |
| P1-11 | M0/M0+ 无 DWT 观察点与 M23 受限槽位 | Fixed | `deviceCapabilities.ts`、`riscvDebug.ts` 槽位校验 |
| P1-12 | Flashloader 前后 FPU/Helium 与 MSPLIM/PSPLIM 上下文保存 | Fixed | `with_flash_work_area`、FPSCR/S0–S31 及 0x1C–0x1F 栈限寄存器恢复断言 |
| P1-13 | M7/M52/M55/M85/M42/STAR 缓存维护 | Fixed | `cache_clean_invalidate`（D-Cache DCCISW + I-Cache ICIALLU） |
| P1-14 | M23 受限调试资源建模 | Fixed | `WatchpointSupport::Limited`、观察点槽位限制 |

### NXP 和 Renesas 调试序列覆盖

- 内置 LPC55S69、MIMXRT1166DVM6A 和 MIMXRT1186CVJ8C 已按处理器和 AP 绑定脚本。RT1166 的 M7/M4 分别使用 AP0/AP1，RT1186 的 M33/M7 分别使用 AP3/AP2。
- NXP 26.09.00 DFP 中，RT1166 的 CVM5A、XVM5A 和 xxxxx 条目，以及 RT1186 的 XVJ8C 和 xxxxx 条目声明了调试序列。这些条目尚缺对应的内置脚本；开发板绑定的 FlexSPI Flash 参数仅适用于已核对的板卡。
- Renesas RA 6.7.0 DFP 在 RA4M2、RA4M3、RA6M4、RA6M5 和 RA6T2 的 21 个条目中声明了调试或跟踪序列。这些序列尚未内置，仍需按设备状态验证实际使用的钩子。EK-RA8P1 的 R7KA8P1KF CPU0（Cortex-M85、AP0）已内置 Code MRAM 写入前的保护钩子。

## P2 — 调试路径统一、观测与验证

| ID | 问题 | 状态 | 证据 |
| --- | --- | --- | --- |
| P2-1 | 普通调试统一到 Rust Cortex 引擎 | Fixed | `cortex_debug_arm`、`cortex_bridge.rs`、`desktopCortexDebug` 路由 |
| P2-2 | GDB RSP Cortex-M 支持（含 RTOS 保存线程上下文） | Fixed | ARM 寄存器/内存/控制/FPB/DWT（含 BKPT 软件断点回退）、17 寄存器 saved-thread 布局及 FreeRTOS 保存寄存器、`p`/`m` 边界保护、`arm_gdb_exposes_threads_registers_points_and_saved_contexts` 回放测试 |
| P2-3 | MCP Cortex-M 调试与控制权限接入 | Fixed | 引擎 halt/hart/revision 状态、`mcpActions` ARM 单步、`runHardwareGoal` ARM 多点/超时/事件循环及 condition/mask/value/task/spBelow 过滤、RAM 恢复 |
| P2-4 | Live Watch / 周期采样 / SignalWave Cortex-M | Fixed | `capture.ts` ARM STRICT_DUMP、`riscvDebug.ts` ARM 内存读写 |
| P2-5 | ARMv8-M RTOS 安全任务上下文 | Fixed | `hardwareRtosParser.ts` DSCSR/安全态与 FreeRTOS ARM 解析 |
| P2-6 | 多核 Cortex AP 选择、切核与停驻/恢复 | Fixed | `cortexTargetAp`、`select_ap`、`switchCore` 停驻状态回读、导入 DFP 同器件处理器分组 `buildImportedCores`、手动 AP 列表覆盖、重连显式恢复核 0 |
| P2-7 | SWO/ITM 采集链路 | Fixed（硬件线采集 Hardware pending） | `configureSwo`、串口字节解码开关、Semihosting 捕获、`swoCapture.ts` 测试 |
| P2-8 | 协议向量、半包/部分批处理、Flash 中断、栈回溯对照测试 | Fixed | `arm-protocol-vectors.json`、`truncated_arm_replies_fail_closed_without_retrying`、`arm_batch_failure_reports_partial_completion_without_reissuing`、`mock_hil_cancel_after_erase_aborts_programming_and_restores_state`、`arm-unwind-vectors.json` |
| P2-9 | UI 支持级别标记（model/catalog/待实板） | Fixed | `CortexPackPicker.tsx`、`ProbeBridgeView.tsx`、`docs/targets.md` |

## P3 — 一致性、边界行为与 UX 修补（本轮审计新增）

| ID | 问题 | 状态 | 证据 |
| --- | --- | --- | --- |
| P3-1 | 跨包搜索设备列表 React key 缺少 packId/AP，可能重复 | Fixed | `CortexPackPicker.tsx` key 包含 `packId/vendor/name/core/processor/ap` |
| P3-2 | 单核/无 cores 目标接受任意 AP 索引 | Fixed | `selectTargetCore` 按 `profile.cores` / 默认 AP 严格校验 |
| P3-3 | ARM RTT 直接读取 `cortexEngine.ap` 绕过核映射 | Fixed | `cortexTargetAp` 统一解析并在 `rtt.ts`/`riscvDebug.ts` 共用 |
| P3-4 | 引擎烧录后重新挂接未恢复活动核心索引 | Fixed | `probeSessionController.ts` afterRelease 选择主核并同步 store |
| P3-5 | ARM FPB 断点缓存随会话关闭泄漏 | Fixed | `clear_arm_breakpoints` 在 `probex_v2_close` 清理 |
| P3-6 | 串口数据无条件进入 SWO/ITM 解码器，与普通 UART 文本串扰 | Fixed | `RttTerminalView.tsx` 增加显式“SWO 解码”开关，默认关闭 |
| P3-7 | M42/STAR 未纳入 TrustZone/FPU/缓存上下文策略 | Fixed | `programmer.rs` 扩展 `core_has_trust_zone`/`core_may_have_fpu`/`core_has_cache` |
| P3-8 | Cortex 引擎 ARM ELF 段提取把 ARM 机器类型当 RV32 拒绝 | Fixed | `flashProgrammer.ts` expectedMachine 与 `tests/cortexPackTargets.test.ts` |
| P3-9 | Cortex 引擎不支持 MCP RAM 恢复且提前返回未配置下载算法 | Fixed | `probeSessionController.ts` RAM-only 分支、`mcpRam.ts` |
| P3-10 | 异常帧/查询/编辑等边界行为缺少模型测试 | Fixed | `tests/armExceptionFrames.test.ts`、`tests/secureFault.test.ts`、查询生命周期测试 |
| P3-11 | GDB ARM 选中已保存 RTOS 线程时返回 33 个 RV32 寄存器而非 17 个 ARM 寄存器 | Fixed | `Threads::saved_arm`、ARM GDB 回放测试 |
| P3-12 | 导入 DFP 多核处理器未合并为可切换 AP 列表 | Fixed | `buildImportedCores`、`CortexPackPicker` 同器件处理器查询、目标 profile `cores` |
| P3-13 | ARM MCP trace 仅支持单点，超时被当命中且无事件记录 | Fixed | `runHardwareGoal` 多点安装/清理、`timed_out`、watchpoint 前后值事件、`runHardwareGoal` 单测 |
| P3-14 | M7/M55 等 FLM 上下文未保存 MSPLIM/PSPLIM | Fixed | `with_flash_work_area` 保存/恢复 0x1C–0x1F，mock HIL 断言 |
| P3-15 | ARM MCP 事件监测忽略 maxEvents/condition/mask/value/task/spBelow，且只停在首写 | Fixed | `runHardwareGoal` ARM 监测循环与条件过滤、多事件记录、mock 测试 |
| P3-16 | GDB ARM `p` 允许 17–32 号寄存器导致切片越界；零长度 `arm_read_memory` 切片风险 | Fixed | ARM `p` 限制 0–16、空读保护、ARM GDB 回放测试 |
| P3-17 | 导入多核目标重连时显式核 0 被覆盖为选中核 | Fixed | `connectProbeX` 区分未指定与显式 `resumeCore=0` |
| P3-18 | 导入/ARM 目标的 RTOS 能力标记未显示 | Fixed | `deviceCapabilities.rtos` 对 ARM 架构启用 |
| P3-19 | reset-halt 未观察到 S_RESET_ST 时仍返回成功 | Fixed | `arm_reset_halt` 强制复位证据、恢复 DEMCR，mock HIL 成功/失败测试 |
| P3-20 | DFP 包选择异步竞态与删除后陈旧目标清理顺序 | Fixed | `choosing` 互斥、设备按钮禁用、删除后先清理目标再刷新 |
| P3-21 | ARM 断点仅支持 FPB，RAM/高地址代码或无 FPB 内核无法下断点 | Fixed | `arm_breakpoint_install` BKPT 回退与对齐 RMW 还原、GDB `Z0` 回退、mock HIL 与 ARM GDB 回放测试、断开会话恢复 |
| P3-22 | ARM MCP 事件列表中间事件缺少栈帧回溯 | Fixed | 每次停机读取寄存器/栈并独立执行 `hardwareFrames`，写入事件 `frames` |
| P3-23 | `swdTargetSel` 前端字段与 Rust serde 字段不匹配导致 TARGETSEL 静默丢失；DFP 查询超时固定 120s | Fixed | serde `swdTargetSel` 映射、`queryTimeoutMs` 透传到 `DfpInputs.query_timeout`、请求反序列化测试 |
| P3-24 | TrustZone 挂起 RTOS 任务安全态未知且附加状态帧偏移固定 | Fixed | `parseArmRtosTaskFrame` 识别 0xFEFA125A/B 完整性签名、设置安全态并修正 0x28 附加状态偏移 |
| P3-25 | GDB ARM 保存线程仅暴露 SP/LR/PC/xPSR，R0–R12 为 x | Fixed | FreeRTOS 保存帧解析 R0–R12/R4–R11/xPSR 并经 `Thread.registers` 传入 `saved_arm` |
| P3-26 | 引擎烧录前未释放 ARM 断点/重挂接后未恢复用户断点 | Fixed | 烧录前 `clearCortexDebugPoints` 恢复目标状态，重挂接后 `restoreHardwareDebugResources` |
| P3-27 | 切核/跨 AP 移除断点遗漏、FPB 移除一个断点会关闭其他比较器 | Fixed | 断点表按 session+token 存储并记录 AP、跨 AP 选择/恢复、FPB 删除保留使能；mock HIL 测试 |
| P3-28 | ARM 监测把无关停机或 DFSR=0 伪造为写事件 | Fixed | 仅在写入值变化或 DWTTRAP 置位时生成写事件 |
| P3-29 | GDB 断开时未先停核即恢复 ARM 软件断点 | Fixed | 清理阶段对 ARM 软件断点先 halt 再写回原指令 |
| P3-30 | PRIMASK 读写把 DCRSR 特殊寄存器原始打包值误当 PRIMASK | Fixed | 按 bits[31:24] 解包/打包并写回，虚拟探针同步模拟 |
| P3-31 | 串口分块字节流按块独立解码 SWO，跨块包丢失 | Fixed | `decodeSwoItmStreamPartial` + `SwoItmStreamDecoder` 保留未完包，新增分块测试 |
| P3-32 | DFP 查询解析回调异常时未取消等待导致引擎挂起 | Fixed | resolver 抛错时回答 null 取消，避免等待至超时 |
| P3-33 | FreeRTOS ARM_CM4F R14/S16–S31 帧与栈对齐未解析 | Fixed | 识别保存的 EXC_RETURN/扩展 FP 帧、加入 xPSR 对齐填充，新增测试 |
| P3-34 | ARM MCP 表达式求值走 RV32 Rust 批量求值，Thumb 目标地址未规范化 | Fixed | TS ARM 本地表达式求值（两阶段目标内存读取）、goal/symbol 地址去除 Thumb 位并测试 |
| P3-35 | RAM 载入后的执行状态与原始 ARM 非对齐读写 | Fixed | Cortex-M 纯 RAM 载入回读校验后保持暂停，不复位、不运行到 main。raw ARM 读对齐、写 RMW 并增加测试。 |
| P3-36 | 多核切核未迁移断点/观察点；烧录前断点清理在编程租约内被拒 | Fixed | 切核前移除旧 AP 断点/观察点并在新核停驻后重建；清理移至租约获取前 |
| P3-37 | 源行多地址断点在 ARM 兼容路径被禁用 | Fixed | `bpExtraSlots` 多令牌安装/移除/恢复，重定位、启用/禁用、删除和烧录恢复均支持 |
| P3-38 | ARM 数据观察点无指令级 writer 证据 | Fixed（可确认时） | `findArmStoreWriter` 从停机 PC 前一存储指令与寄存器有效地址确认 writer，事件与 `capture.writer` 输出，无法确认时保持缺失 |
| P3-39 | 自定义/旧 RTOS 任务帧布局只按固定偏移解析 | Fixed（常见布局 + 回退） | 识别保存的 EXC_RETURN/扩展 FP/TrustZone 附加状态，并按可执行 PC 在校验候选布局间回退 |
| P3-40 | Cortex-M 初始 SP 位于 RAM 末尾时，停机快照按 256 B 越界读取并导致 ARM MEM_READ `IO_FAULT` 与 UI 会话丢失 | Fixed | `armFaultFrame.ts` 的 `snapshotStackLength` 对全部 Cortex-M 按目标 RAM 区间裁剪；`tests/hilLiteFixes.test.ts`；2026-12-23 ProbeX Lite + STM32F103ZET6 实板验证 |
| P3-41 | 固定 Cortex-M 档案（`profile.cortexM`）未满足 `deviceCapabilities.gdb`，Desktop 内置 GDB Server 被错误禁用 | Fixed | `deviceCapabilities.ts` 将固定 Cortex-M 档案纳入 GDB 能力；单元测试覆盖 SWD/JTAG；实板启动 GDB Server 并完成 RSP 读写 |
| P3-42 | Cortex-M `.probex-proj` 导出正常但导入被硬编码为仅 HPMicro RV32 | Fixed | `workspaceIoController.ts` 按受支持 ELF 架构通用校验，并核对与当前 ELF/目标架构一致；ARM 导入与架构不匹配测试；可见 Desktop 实板导入验证 |
| P3-43 | GDB 租约期间单步/继续后线程表 revision 失效，stop reply 退回线程 `1`，GNU GDB 线程列表错乱 | Fixed | `probex_usb.rs` 在 GDB 活动且同 hart 停核时保留最近有效任务表，避免未知线程 ID；真实 GNU GDB `info threads`、`stepi` 实板通过 |
| P3-44 | DWARF 2–4 使用 `DW_OP_plus_uconst` 等表达式编码结构体成员偏移时，原生索引漏字段导致 MCP 结构体求值失败 | Fixed | `debug_image.rs` 解析常量与单操作偏移表达式，拒绝动态地址；Rust 单测与实板 MCP `state.count`/`state.flags` 求值通过 |
| P3-45 | Flash 软件断点命中在 `PUSH/POP` 等带内存操作的 Thumb 指令时，`CortexFlashRun.displace` 仅调用寄存器规划器而返回无解，依赖恢复 Flash 后硬件单步 | Fixed | `thumbMemory.ts` 计算规划器所需内存读地址，`plan_thumb_step`/`thumb_step` 接入后端 `plan_with_memory`，主机先写栈再按 SP/LR/PC 正确名写寄存器；实板 6 HW 槽用尽后第 7 个 Auto 软断点完成 PUSH/POP 仿真、原地再命中与退出恢复 |
| P3-46 | Cortex-M TrustZone-disabled 目标（R7KA8P1KF / Cortex-M85）AHB5-AP 停留在 Non-secure 视图，访问 Secure MRAM/SRAM 返回 `IO_FAULT`，Flash 无法下载 | Fixed | `CortexSecurityState::security_view_for_core` 对 TrustZone-capable core 的 Disabled 选择 Secure 视图；`configure_debug_view`/`apply_security_view` 按 core 传递；RA8P1 实板 Flash/寄存器/内存读写通过 |
| P3-47 | 开启 D-cache 的 Cortex-M85 FLM 烧录时，调试器经 AP 写入页缓冲/恢复工作 RAM 绕过缓存，ProgramPage/Verify 读到旧页数据或恢复现场失败 | Fixed | `run_loader` 在 ProgramPage/Verify 页缓冲写入前做 cache clean/invalidate，恢复工作 RAM backup 前再次 clean/invalidate；RA8P1 开启缓存状态下实板烧录校验通过 |
| P3-48 | 全局修改 `default_stack` 会破坏已审核 FLM 布局与目录测试；RA8P1 Code MRAM FLM 需要目标级 4 KiB 工作栈 | Fixed | `Bank.stack_bytes` 可选绑定目标 Bank，RA8 Code MRAM 设为 4096，其他 Bank 保持原默认栈；`probex-cortex` 121 项单测通过 |
| P3-49 | `Registers & SVD` 顶部内联位域条长寄存器名（如 `DAUTHSTATUS`）与字段值重叠 | Fixed | `RightInspector.tsx` 位域条改为 `items-start`、名称自适应宽度、字段区 `min-w-0 flex-1 flex-wrap`；RA8P1 可见 UI 截图复核 |
| P3-50 | Cortex-M85/M7 cache 关闭时仍无条件写 `ICIALLU`，在 RA8P1 上触发 AP sticky `IO_FAULT`，导致 1 MiB/多扇区 FLM 烧录在中途写出失败 | Fixed | `cache_clean_invalidate` 按 `CCR.DC/IC` 仅在对应 cache 启用时维护；关闭缓存的 1 MiB UI 烧录/校验通过 |
| P3-51 | `Breakpoint policy = Software` 对 Cortex-M55/M85 返回 `No Flashloader context save` | Fixed | 扩展 debug context `Core::{M55,M85}`、Armv8.1-M 栈上限/FPB v1 检查与 `debug_patch` 核心列表；RA8P1 Software 断点命中 `0x0200046a` |
| P3-52 | Fault Inspector 在处理函数已压栈时按当前 SP 解析硬件异常帧失败（`Exception frame unavailable`） | Fixed | `armFaultFrame.ts` 从当前 SP 向上扫描对齐的异常帧并校验 xPSR/PC；RA8P1 实板解码 `SP=0x2207ffb8`、`PC=0x020003ee` |
| P3-53 | 只有 Flash hook 的内置脚本（如 RA8 `prepare-mram.hpscript`）阻止被动 Attach | Fixed | `permits_passive_attach` 允许仅含 Flash hooks 的内置脚本跳过；RA8P1 被动 Attach 实板通过 |
| P3-54 | GDB Server 面板 `clientConnected/packetsHandled` 启动后不刷新，始终显示 0 帧 | Fixed | Desktop 面板在服务运行期间轮询 `probex_gdb_server_status` 更新状态；RA8P1 实板显示 `Processed 34 RSP frames` |

## P4 — 清理与健壮性

| ID | 问题 | 状态 | 证据 |
| --- | --- | --- | --- |
| P4-1 | `FeatureSupport::Yes` 死代码与未使用警告 | Fixed | 移除该变体，`validate_security_state` 只匹配 `Optional` |
| P4-2 | 安全视图测试 `caps(extended)` 无效参数/相同分支告警 | Fixed | 简化测试 helper，`cargo clippy --all-targets` 无告警 |
| P4-3 | 新增 Rust 代码格式与 clippy 告警 | Fixed | `cargo fmt --all -- --check`、`cargo clippy --all-targets` 通过 |
| P4-4 | DFP 查询全局注册表测试并行竞争 | Fixed | `QUERY_TEST_LOCK` 串行化查询生命周期测试 |
| P4-5 | 文档与代码能力不一致（Cortex-M 旧“未启用”描述） | Fixed | 更新 `docs/targets.md`、`docs/architecture.md`、`docs/hardware-verification.md` |
| P4-6 | TrustZone 快照注释仍称无法读取当前安全态，与 DSCSR.CDS 实现不符 | Fixed | 更新 `trustZoneSnapshot.ts` 注释 |

## 审阅后已知的剩余模型限制

- 完全自定义的 RTOS/汇编任务帧若不在常见 ARM_CM3/ARM_CM4F/TrustZone 布局内，仍需按目标 ABI 扩展解析；候选回退依赖可执行段地址校验。
- ARM 数据观察点的指令级 `writer` 证据仅在停机 PC 前一存储指令、寄存器有效地址与观察范围可唯一匹配时给出；反汇编缺失或地址不匹配时保持缺失而不猜测。

## 无法在无硬件环境修复/验证的剩余项（保持“待实板”标注）

- Cortex-M SWO 引脚接线后的 TPIU 输出速率、数据完整性与持续接收能力。支持 SWO 的固件已提供 ARM `0x11` 采集命令，空采集和模拟数据的[验证边界](swo-baud.md#验收边界)与真实信号验证分开记录。
- 真实 Cortex-M 板卡上的 TrustZone 双视图切换、安全调试解锁与 Secure Flash 烧录。
- 厂商 DFP 包中真实 FLM/DFP 算法序列与目标复位/重新运行流程。
- 真实 Cortex-M7/M55 等内核上 FLM 写缓冲 `DSB` 语义与缓存维护效果验证（调试器无法代替 CPU 执行 `DSB` 指令）。
- 真实目标上的 Reset-Halt `DHCSR.S_RESET_ST` 时序与多 AP 切换后的外设状态恢复。

这些项目缺少硬件、固件与厂商包，按 P2 要求保留 `model` / `catalog` / “待实板”标记，未写入已验证记录。

## 2026-12-20 合入 main 后的复核

分支基线为 `880f43f`，同步到 `main` 的 `f5bceec`。下表记录代码检查和自动回归覆盖的范围。WebUSB 报文与 `probex-firmware` 的 `027136d` 中 `tunnel_arm_native.c` 和 `tunnel_arm.c` 对照过。固件须启用 ARM native debug 才能执行相应操作。

| 路径 | 检查结果与预期行为 | 回归位置 |
| --- | --- | --- |
| 多 AP | 新 AP 状态同步完成后才更新客户端索引。回滚也失败时要求重连。 | `tests/armProtocolVectors.test.ts` |
| WebUSB 执行断点 | 安装操作的事务序号标识断点。移除时发送新序号，参数指向原序号，切核前先移除旧 AP 上的断点。 | `tests/armProtocolVectors.test.ts` |
| Fault Inspector | 手动与自动诊断共用异常栈帧读取逻辑。无法确认 EXC_RETURN、RAM 边界或帧布局时保留 SCB 证据，故障 PC、LR 和 SP 为空。 | `tests/armExceptionFrames.test.ts` |
| DWT 与 GDB | 只撤销本次设置的 TRCENA，保留其他位。覆盖无空闲比较器、多个观察点、已有跟踪和清理重试。 | `tests/armProtocolVectors.test.ts`、`src-tauri/src/gdb_server/replay.rs` |
| 异常步出 | 拒绝把 EXC_RETURN 或 FNC_RETURN 当作临时断点地址。 | `tests/armExceptionFrames.test.ts` |
| 复位与连接 | DFSR 写失败时仍尝试恢复 DEMCR。nRST 请求体为一个字节，连接失败后仍请求释放。WebUSB 复位使用 SYSRESETREQ 并检查复位证据。 | `src-tauri/src/cortex_engine/tests/mock_hil.rs`、`tests/armProtocolVectors.test.ts` |
| SWO | 每个 ITM 端口单独保存 UTF-8 解码状态，流重置时清空。 | `tests/swoCapture.test.ts` |
| RTOS | 用 SP 和 xPSR 区分线程与异常处理现场。越界 SP 不参与栈展开，异常处理期间避免将 MSP 当成任务 SP。 | `tests/armExceptionFrames.test.ts` |
| DFP 下载 | 检查主 AP 约束、清理断点期间的会话变化、RAM 回读及保持暂停行为。 | `tests/workbench.test.ts` |
| RTT | 检查控制块和通道范围，拒绝截断上行包。下行部分写入报告确认字节数，避免重发已有内容。 | `tests/armProtocolVectors.test.ts` |
| Scope | 检查 16 个区域和 4096 字节记录槽限制。宽度不符和截断帧不发布，连续流请求停止。 | `tests/armProtocolVectors.test.ts` |
| 内存 | 拒绝 32 位地址回绕。分段传输和非对齐读改写期间核对 AP 与连接。 | `tests/armProtocolVectors.test.ts` |
| ARM GDB | GNU GDB 连接模拟目标，验证多线程寄存器、FPB、DWT、单步及分离。 | `src-tauri/src/gdb_server/replay.rs` |

### 分支复审

对照 `origin/main`（`f5bceec`）检查了截至 `552bd18` 的 38 个提交。下表首尾提交均计入范围。复审重点是分支合并后的执行路径，随仓库引入的 host-tools 仅核对相关模块。

| 首个至末个提交 | 复审与修复 | 回归位置 |
| --- | --- | --- |
| `68a373a` 至 `381decd` | 按 [Armv8-M 架构手册 D1.2.21](https://community.arm.com/cfs-file/__key/communityserver-discussions-components-files/471/DDI0553B_5F00_y_5F00_armv8m_5F00_arm.pdf#page=1500) 校正 DAUTHSTATUS 显示和诊断。二进制 `10` 表示禁止，`11` 表示允许，保留值不得视为授权。 | `tests/trustZoneSnapshot.test.ts`、`src-tauri/src/cortex_engine/tests/mock_hil.rs` |
| `f24c3d5` 至 `6ebe124` | 普通 SWD 连接和重连使用选定的 TARGETSEL，等待调试与系统上电应答。核对寄存器读写期间 AP 和会话是否变化。 | `tests/armProtocolVectors.test.ts`、`tests/cortexPackTargets.test.ts` |
| `defc7b7` 至 `143b70d` | 在 DFP 独占编程前清理调试点并释放连接。Flash 写入后重新附加、复位暂停，再恢复调试点。外部 HEX/BIN 也使用目标下载算法。 | `tests/workbench.test.ts` |
| `374e77e` 至 `20ff483` | 修正 STM32F1 烧录期间的桌面引擎命令路由、纯 SRAM 载入和校验失败处理，避免非对齐写入覆盖相邻字节。检查 ARM Scope 更新 Live Watch 的条件。 | `tests/stm32f1.test.ts`、`tests/workbench.test.ts` |
| `d7dd7f4`、`552bd18` | 核对两端的下载入口、WebUSB 能力和面板分离、回收、刷新恢复。导入的 DFP 仍需要桌面端 USB 会话。 | `tests/cortexPackTargets.test.ts`、`scripts/check-dockview.mjs` |

### 仍需验证的边界

- 普通 SWD 连接、DFP 编程和重新连接均传入 TARGETSEL。需用多点目标确认三次操作选中相同的 DP，并验证上电超时处理。
- 普通界面和 MCP 对纯 RAM 镜像均执行写入和回读，并保持暂停。需用同一 RAM ELF 在实板上核对写入地址、最终 PC 与暂停状态。
- TrustZone 安全态与非安全态的栈指针读取、附加状态签名和嵌套异常仅有模型覆盖。处理函数修改 MSP 或 LR 后，可能无法从当前寄存器确定原始栈帧。
- GNU GDB 回放覆盖 RV32 和 ARM 模拟目标。仍需连接真实 Cortex-M 板，验证硬件停机及比较器恢复。
