# `probex-mcp` 使用手册

[English](README.md) | [简体中文](README.zh-CN.md) · [← 返回上位机工具](../../README.zh-CN.md)

`probex-mcp` 是基于 Model Context Protocol（`MCP`，`stdio 或 Streamable HTTP JSON-RPC 2.0`）的探针服务端，让 Claude Code、Cursor、Antigravity、Codex 等 AI Coding Agent 能够直接通过 ProbeX 对 Arm、RISC-V、WCH 芯片以及 FPGA / SPI / GPIO 外设进行真机调试、烧录、RTT 监控和实时变量采样。

---

## 客户端配置（Claude Code / Cursor / Antigravity / Codex）

在项目目录运行 `probex-mcp --print-config --readonly --daemon off` 生成 stdio 的 `mcpServers` 配置。程序和默认项目目录使用绝对路径。自定义 `--allow-artifact-root` 也须为绝对路径。此命令不访问 USB，不改写配置文件。使用 [Linux 共享会话](../../docs/Linux-Daemon.zh-CN.md)时指定 `--daemon required`，向 `probex_session_open` 传入 `"lease":"observe"` 加入已有 RISC-V 会话。

在对应客户端的 MCP 配置文件中加入以下条目：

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

- **独立构建特性**：默认特性保持精简以适配库模式嵌入；完整独立部署请使用 `cargo build -p probex-mcp --features cortex-m-bundled,http`（包含内置 Cortex-M flashloader 与 Streamable HTTP）。
- **指定探针**：`--probe` 默认为 `any`（仅连接一台探针时自动匹配）；多探针环境下既可以把启动参数改成完整 USB 序列号或 `BUS:ADDR` 句柄（例如 `"1:17"`），也可以由 Agent 在调用具体工具时通过 `probe` 参数动态指定（序列号在重新拔插后依然可匹配）。
- **工具集精简与动态切换**：`--toolset full|core|debug` 设置初始工具子集（`full` 为 29 个工具；`core` 为 26 个工具，隐藏 `probex_jtag_raw`/`probex_cjtag_oscan1`/`probex_riscv_dmi`；`debug` 为 19 个核心调试、内存、Flash、RTT、符号、故障诊断、SVD 外设与周期采样工具）。未指定 `--lock-toolset` 时，即使在 `--readonly` 下也可用 `probex_session_manage(action="set_toolset")` 动态切换工具集（触发 `notifications/tools/list_changed`），打开 `raw` 会话也会自动解锁底层链路工具（`core` 仍不可提权至 `full`）。调用未注册或被 `--toolset` 禁用的工具将返回 JSON-RPC `-32602` 错误。
- **Daemon 与路径沙箱**：`--daemon auto|required|off|<path>` 选择 `probexd`；`auto` 不会自动拉起 Daemon。本地 `--readonly`、电压、Bootloader、整片擦除、Flash 范围与 `--allow-artifact-root` 参数只会收紧策略，不能放宽。经过规范化（含防符号链接逃逸）的 `--allow-artifact-root` 统一约束固件镜像、ELF/SVD、内存读写文件、RTT 载荷与导出、周期采样导出、SPI 采集导出以及 View 预设/录像/ELF。
- **Streamable HTTP**：使用 `--features http` 构建，并传 `--transport http --bind 127.0.0.1 --port 8765`；HTTP 传输先执行 Bearer Token、`Origin` 回环与未鉴权 `Host` 回环（防 DNS 重绑定）校验再做方法/路径路由，返回 `MCP-Protocol-Version` 响应头，在 `initialize` 时签发并在后续请求中校验 `Mcp-Session-Id`（支持 `DELETE /mcp` 返回 `204` 并清理会话使旧 ID 失效），支持在阻塞工具调用期间带外处理 `notifications/cancelled`（立即返回 `202` 并中止对应请求），且绑定非回环地址时必须提供 `--auth-token`。
- **库模式嵌入**：`probex-mcp` 导出 `McpServer`、`McpPolicy`、`ApprovalHook` 与 `AuditEvent`，供 Desktop 或其他原生宿主嵌入。

---

## 核心能力与面向 Agent 的设计

- **跨架构一套接入**：
  - **Arm Cortex-M**（`arm_swd`、`arm_jtag`）：支持 DP/AP 访问、多 AP（MEM-AP）选择、自动上电与复位、核心/FPU 寄存器批量快照、流水线高速内存读写、FPB 硬件断点、DWT 地址观察点、SEGGER RTT（支持后台持续排空）与固件硬件定时采样。
  - **RISC-V 与 WCH**（`jtag`、`cjtag` OScan1、`wch_sdi`、`wch_rvswd`）：支持多核 Hart 选择与运行控制、灵活内存读写路径（SBA / Program Buffer / Abstract / Exact）、GPR/FPU/CSR 批量操作、软硬/Flash 断点、数据观察点、HPMicro XPI Flash 烧录、SEGGER RTT 与固件周期采样；在支持的 RV32 目标上支持单步越过断点与触发器候选归因。
  - **原始链路与外设夹具**：`raw` 模式支持面向 FPGA 与自定义 TAP 链的裸 JTAG / cJTAG 位流扫描与 IDCODE 链识别；另独立提供探针端 **SPI** 与 **GPIO/PIN** 测试控制。
- **29 个整合工具，完整声明 `outputSchema` 与 `annotations`**：全部工具均声明 MCP `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`）及与 `structuredContent` 对齐的强类型 JSON `outputSchema`。
- **默认省掉重复传参**：当仅打开一个活跃调试会话时，后续工具调用可以省略 `session_id`。
- **兼容十进制与十六进制**：地址、掩码、寄存器值既能直接写十进制整数，也支持 `"0x..."` 字符串。
- **保护上下文窗口**：大块内存读取与高频周期采样支持紧凑字数组、截断预览，或者直接导出到 `output_file`（原始二进制 / CSV / JSONL），避免日志刷爆对话上下文。
- **带恢复提示的报错结构**：底层拒绝执行或硬件受限时返回 `{ code, message, hint }`（例如需要先 `halt` 才能操作、或触发 `VTref` 电压安全互锁），让 Agent 能直接按 `hint` 自愈。

---

## MCP 工具清单（29 个）

| 工具名 | 作用说明 |
|---|---|
| `probex_probe_discover` | 只读枚举探针，查询能力列表、固件版本、USB 诊断与 VTref/IO 遥测 |
| `probex_probe_power_set` | 高危目标电压控制；需显式策略授权或前台人工审批 |
| `probex_probe_bootloader` | 高危探针 Bootloader 切换；需显式策略授权或前台人工审批 |
| `probex_session_open` | 打开 `riscv`、`arm_swd`、`arm_jtag` 或 `raw`（纯引脚 JTAG/cJTAG）调试会话 |
| `probex_session_manage` | 查询会话状态与待处理停机事件、解码能力掩码、重置会话、切换 Hart、查看帧统计或关闭会话 |
| `probex_core_control` | 控制目标核 `halt` / `step` / `resume` / 复位、`wait_stop` 等待停机与查询 `stop_snapshot`（含能力探测 `capabilities` / `native_caps`） |
| `probex_register_dump` | 一键高速读取 GPR / 核心寄存器 / FPU / CSR 快照 |
| `probex_register_batch` | 单批次按顺序组合读写 GPR / CSR / ARM Core / ARM DAP 寄存器 |
| `probex_memory_read` | 多路径内存读取（Auto / SBA / Progbuf / Abstract / Code / Flash / Exact / 离散多地址 / ARM MEM-AP）与文件导出 |
| `probex_memory_write` | 多路径内存写入，支持 Hex、Base64、UTF-8 文本或直接写入本地文件 |
| `probex_breakpoints` | 管理 RISC-V 与原生 Cortex-M 的硬件断点、软件/Flash 断点及数据观察点（删除时传安装返回的 `point_id`） |
| `probex_flash` | HPMicro XPI 与 Cortex-M Flash 几何查询、读取、校验、擦除和可分块取消的烧录；支持烧录后捕获 RTT |
| `probex_rtt` | RISC-V 与 Arm SEGGER RTT 扫描、通道查询、读取、发送与有界 `wait_for_pattern` |
| `probex_symbols_load` | 按会话/核心绑定 ELF 与 SVD，缓存 `_SEGGER_RTT`，并与 `probexd` 同步符号上下文 |
| `probex_symbol_inspect` | 通过非侵入式 SBA/MEM-AP 读取变量、结构体成员、数组与位域 |
| `probex_diagnose_fault` | Cortex-M/RISC-V 架构感知故障寄存器解码与严格 DWARF Unwind 置信度分级 |
| `probex_peripheral_read` | 基于 SVD 的外设寄存器读取，并保护 `readAction` 读副作用 |
| `probex_peripheral_write` | 基于 SVD 的 raw/RMW 写入、字段权限检查与 W1C/W0C 粘滞位保护 |
| `probex_monitor` | Arm/RISC-V 统一 SEGGER RTT 后台排空，支持多调用方按独立字节游标读取环缓存（[详见排空说明](docs/monitor-and-debug-interface.zh-CN.md#arm-rtt-后台排空)） |
| `probex_cpu_trace` | 解码固定 32 字节 ProbeX CPU trace 记录，输出任务切换、ISR、就绪、阻塞和 Marker 事件，并统计序号缺口、重复帧、坏帧和重同步字节 |
| `probex_cpu_monitor` | 从 RTT 通道持续消费 ProbeX CPU trace 以及自动识别的 SystemView 固定/可变长记录，聚合 CPU/ISR/任务占用，可选合并 `probex_cpu_stats_t` 的栈/堆/ISR 延迟快照，并向 `probexd`/Desktop 发布 CPU Resource `ViewBatch` |
| `probex_view` | 从 ARM ELF 绑定变量与显示控件生成可组合实时监测面板，支持本地弹窗、布局复用与离线回放。用 `period_us: 0` 和 `strict: false` 开启批内自由采样。在窗口使用的 Python 环境中安装 Pillow 可启用曲线抗锯齿。[面板规范](docs/view-v1.zh-CN.md) |
| `probex_periodic_dump` | 探针硬件定时多区域采样，支持 CSV/JSONL 导出。RISC-V、Arm SWD 和 Lite Arm JTAG 可用 `strict: true` 和正数 `period_us` 校验跨帧序号与节拍。 |
| `probex_ram_speed_test` | 在预留 RAM 区间测速，随后恢复并校验原始数据。返回请求的 `path`，默认 `auto`，也可指定 `progbuf`、`abstract` 或 `sba`。 |
| `probex_jtag_raw` | Raw JTAG/cJTAG 状态查询、任意长度 TDI/TMS 位流执行、多段批量扫描与链上 IDCODE 探测 |
| `probex_cjtag_oscan1` | IEEE 1149.7 cJTAG OScan1 激活、Escape 序列、格式切换与 Zero-Bit Scan 操作 |
| `probex_riscv_dmi` | 底层 RISC-V DMI 寄存器读写、DM 信息读取、目标初始化与 WCH Direct 寄存器访问 |
| `probex_spi` | 查询探针 SPI 能力，执行 DMA 收发、跨步骤保持片选 CS#、分段多线 Flash 操作及控制配置引脚 |
| `probex_gpio` | 枚举单引脚 GPIO 实例，独立租用并读取电平或执行定时高低电平序列 |

---

## 内置 MCP 资源（Resources）

支持资源的客户端可在 `resources/list` 中直接读取 6 个静态内置资源（已打开视图时还会动态附带活跃的 `probex://view/<id>` 实例条目），或通过 `resources/templates/list` 获取参数化模板 `probex://view/{id}`：

| 资源 / 模板 URI | 类型 | 内容 |
|---|---|---|
| `probex://probes` | 静态资源 | 当前已连接的 ProbeX 探针列表与句柄 |
| `probex://boards` | 静态资源 | 内置共享 RISC-V 开发板目录与接口档案 |
| `probex://session/state` | 静态资源 | 当前活跃会话的目标连接与运行状态 |
| `probex://session/capabilities` | 静态资源 | 当前会话支持的传输、断点、采样与内存能力 |
| `probex://target/description` | 静态资源 | 已发现的目标核心、AP 列表、寄存器组与 Flash 描述 |
| `probex://rtt/channels` | 静态资源 | 当前已扫描到的 SEGGER RTT 上下行通道列表 |
| `probex://view/{id}` | 参数模板（`resources/templates/list`） | Desktop 原生视图的只读统计模板（打开中的视图作为 `probex://view/<id>` 动态出现在 `resources/list`） |

---

## 典型调试与外设工作流要点

### 1. 连接前检查探针与能力

- 先读 `probex://boards` 选好目标板卡，再用 `probex_probe_discover` 查看 `status`（确认 VTref、可用接口和时钟列表）与 `capabilities`（连接前即可获知固件支持哪些 `cortex_m` / `rv32` 原生加速能力；旧版固件未提供时会自动省略）。
- 打开探针已由本 MCP 持有时，后续状态查询直接传 `session_id` 即可。

### 2. Arm Cortex-M 调试

两种架构都可用 `probex_core_control` 的 `native_caps` 查看 `common_operations` 和 `extension_operations`，用 `operation_result` 查询变更回执。Cortex-M 需指定变更 `token`。若最近一次原生变更属于当前 hart，RV32 可省略令牌。查询不会重发变更命令。`resume` 和 `step` 均可传 `if_stop_id`。RV32 在运行时校验当前停机事件，原生 Cortex-M 在固件内校验。

`native_caps` 的 `transports` 字段列出当前会话使用的链路。旧版 Cortex-M 探针若不提供原生能力目录，该列表为空，仍可通过 Arm 命令查询操作限制。

RV32 保留原始 `detail` 字节。可识别的安装回执包含 `first_slot` 和各槽位的 `slots`，列出触发器变更前后的值。跨断点单步回执包含 `slot`、`progress` 和 `registers_valid`，仅在寄存器有效时返回 `dpc`、`dcsr` 和 `dcsr_cause`。

RV32 按当前传输接口和能力位筛选探针目录。未宣告的上限字段为 null。

通过 `list_bp` 和 `list_wp` 查找会话点位。Cortex-M 可按 `point_id` 清除，也可按当前 AP 和点位类别下唯一的地址清除。复位会使对应台账失效。点位操作失败时返回 `isError` 和回执。重试前请按 ID 清除标有 `cleanup_required` 的点位。

`context="brief"` 返回关键寄存器。在支持的内核上，`context="fault"` 在同一引擎回合采集核心和 SCB 寄存器。若停机事件变化或读取失败，仅保留控制回执和 `context_error`，不返回部分上下文。

- 用 `probex_session_open` 打开 `arm_swd` 或 `arm_jtag` 会话，通过 `probex_core_control` 的 `native_caps` 查看原生能力与限制，并用 `ap` 指定目标 MEM-AP（例如双核 PSoC 6 中 AP 1 为 M0+、AP 2 为 M4）。
- 使用支持原生调试的 Cortex-M 固件时，可在 `halt`、单次 `step`、`stop_snapshot`、`wait_stop` 或 `resume` 中加入 `"context":"core"`。停核后 `result.context` 返回 AP、stop ID 和 20 个十六进制寄存器值（r0–r12、sp、lr、pc、xpsr、msp、psp、special）。例如发送 `{"action":"resume","ap":2,"if_stop_id":41,"context":"core"}`，将 41 换成当前 stop ID。立即命中断点时本次调用直接返回寄存器。若核仍在运行，再发 `{"action":"wait_stop","ap":2,"after_stop_id":41,"context":"core"}`。超时或 ID 过期时不返回寄存器。出现 `context_error` 时保留控制回执，仅重试读取。守护进程模式需同步更新 probexd。
- **防误恢复停机保护**：`stop_snapshot` 返回当前 AP 的 CPUID、stop ID、PC 等状态；在后续 `resume`、`step`、`register_dump` 和核心寄存器批次中携带 `if_stop_id`，配合 `wait_stop` 的 `after_stop_id`（默认超时 1000 ms、上限 5000 ms），可确保在多事件并发时不会误放行一次新产生的停机。
- **高效内存与采样**：用 `memory_read`（`path="exact"` + `reads` 数组）按序离散读取多个 MEM-AP 寄存器/地址；用 `probex_periodic_dump` 开启 `strict: true` 跑严格固定微秒间隔的多帧采集；用 `probex_monitor` 开启后台 RTT 排空或 `probex_view` 打开图形变量监控面板。

### 3. RISC-V 与 WCH 调试

1. 调用 `probex_probe_discover`，传入 `{"action":"capabilities"}`。查看 `capabilities.wch_sdi.reference_clocks_hz`、`wch_rvswd.clocks_hz` 和各自的 `recommended_hz`。已有会话时带上 `session_id`。
2. 向 `probex_session_open` 传入 `{"board":"CH32X315","transport":"wch_rvswd","clock_hz":"auto"}`。省略接口时该板默认 SDI。`0` 也表示自动，固定值必须在表中。核对 `opened.clock_hz`、`opened.wch.chip_id` 和 `opened.wch.sdi_handoff_hz`。
3. 获准停核时向 `probex_core_control` 传入 `{"action":"halt","context":"debug"}`，批读 16 个寄存器。已停核时用 `probex_register_dump` 的 `group="debug"`。连续 SRAM 用 `probex_memory_read` 的 `path="auto"` 和 `format="base64"`。RVSWD 可按 12 KiB 分块，利用固件批读及排队传输。
4. 后续操作用 `if_stop_id` 核对停机状态。按需恢复运行，用 `probex_session_manage` 的 `action="close"` 释放连接。若切换或恢复失败，先复查接线、靶片和状态，避免盲目重复写操作。

在 CH32V407VET6 或 CH32X315 的 WCH SDI 或 RVSWD 会话中调用 `probex_flash` 时，使用 `action="program"`，指定 `board`（如 `ch32v407vet6`）、`address` 和原始二进制数据。写入会擦除涉及的扇区，默认回读校验。CH32V407VET6 的 `0x0007F000` 和 `0x0807F000` 对应同一位置。

WCH 的接口信息在 `rv32_capture` 中列出批读、停机快照、指针追踪和带快照的等待能力。停机后可用 `trigger_candidates` 检查候选槽。只有一个本会话拥有的执行断点时，可用 `step_past_owned` 单步越过。两者都要传入当前 `if_stop_id`。软件和硬件断点均返回 `point_id`。

对 `probex_core_control` 的 `halt`、`step`、`wait_stop` 或 `stop_snapshot` 可选传入 `context`。省略时保持原行为。等待断点命中并读取现场可以用以下参数。

```json
{"action":"wait_stop","after_stop_id":7,"timeout_ms":1000,"context":"fault"}
```

- `brief` 批读 PC、SP、RA、a0、a1。`fault` 批读 PC、SP、RA、dcsr、mstatus、mepc、mcause、mtval。异常 CSR 可能保留上一次异常值，需结合停机原因判断。
- `result.context` 包含 hart、stop_id 和十六进制 registers。寄存器按 XLEN 读取。运行时会在读取后复核停机记录。没有停机 ID 的基线状态无法关联现场。等待超时不读取寄存器。
- 若有 `result.context_error`，请保留已完成的操作回执，用 `stop_snapshot` 复核状态，避免重复单步。对已暂停的内核使用 `stop_snapshot`，无需再次发送 `halt`。

#### 断点现场

先用 `probex_symbols_load` 为选中的 hart 绑定与运行程序匹配的带调试信息 ELF，设置断点并恢复执行。把示例的 `after_stop_id` 换成上次停机 ID。若已收到停机事件，可用 `stop_snapshot` 代替 `wait_stop` 并移除等待参数。

RV32 的 JTAG 和 cJTAG 断点上下文要求固件同时支持 `STOP_SNAPSHOT` 和 `DM_READV`。主机从 ELF 的 CFI 提取标准帧指针布局。固件在一次请求中读取停机原因、8 个寄存器和最多 8 对保存的 s0/ra。主机逐帧核对地址，遇到其他布局时按 DWARF 计算所需地址并用 `DM_READV` 读取。`context.dm_snapshot` 中的 `cause` 是 DCSR 原始原因，`stack_pairs` 是实际预读对数。

多 hart 会话也可对当前已选中且已确认是 RV32 的 hart 使用 `WAIT_STOP_SNAPSHOT`（`0x3E`，能力位 63）在确认停机的同一次 USB 往返中取得寄存器和获准预读的栈帧。 对 `wait_stop` 指定 `context="breakpoint"` 时，返回的 `result.dm_wait_polls` 表示命中那条融合命令的轮询次数。已缓存的停机、超时和需要完整触发器归因的共享会话不返回该字段。若命中后采集失败，保留停机回执和 `context_error`，不重放采集。

对于重复的 `wait_stop` 或 `stop_snapshot`，每个会话、hart 和 ELF 绑定最多保留四份已验证的 DWARF 读取计划。首次请求需要分步解析。仅当变量选择、帧深度、指针范围和预算相同，且本次 8 个寄存器和全部预读帧记录都与计划匹配，固件才在恢复临时寄存器前执行 `DM_WALK`。主机每次重新展开当前调用栈。各帧的 PC、栈指针、规范帧地址和寄存器保存位置一致时，可以复用源码行和局部变量位置。每次都重新读取变量值，并核对停机事件。返回 `result.dm_walk_fused=true` 表示此次合并成功。

RV32 指针追踪使用固件的 `DM_WALK`（能力位 62）。每次最多 64 条路径，每条 1–3 跳。固件逐跳检查指针及对齐读取范围，合并相邻访问，仅在本次调用内复用已获准的间接 RAM 数据。主机核对实际读取的地址、字节和顺序。单次选择超过 64 条路径时，主机按依赖层使用 `DM_READV`，沿用同一预算。只允许普通 RAM，不得传入外设或有读取副作用的区域。

`context.dm_walk.paths` 统计提交路径数，包括最终被拦截的路径。`records` 统计实际间接读取段数。`pointer_reads.bytes` 包含对齐开销。`context.dm_readv` 统计变量的固件批次、总段数及额外 GPR，不含初始快照和回溯。一次 MCP 调用可发出多次 USB 请求，失败的批次不自动重读。

示例地址仅适用于本仓库的 HIL 测试程序。请按目标 ELF 的内存布局填写已确认可读的 CPU RAM 区间，避免覆盖外设寄存器。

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

- 在 `result.context` 中读取 `reason`、`stop_id`、`hart`、`registers`、`frames`、`parameters`、`locals` 和 `variables`。寄存器包含 PC、SP、RA、s0、a0、a1、dcsr 和 mstatus。`trigger_hit` 表示触发器命中，单凭它无法区分执行断点和数据观察点。
- `frames[0].source` 是停机 PC 的源码位置。其余帧的 PC 保留返回地址，按返回地址减二定位 RISC-V 调用指令的最后一个半字，查找作用域和源码。默认回溯 8 帧，最多 32 帧。支持常见的 RISC-V SP 或 s0 加偏移 DWARF CFI 规则。缺失调试行表时源码可为空，无法继续回溯时检查 `unwind_confidence` 和 `unwind_stop_reason`。不会从栈中猜测代码地址。
- 省略 `parameters` 或 `locals` 时，默认返回当前停机帧中该组最多 16 个可见名称。传入最多 16 个名称可按需筛选，传入 `[]` 跳过该组。若有截断或解析错误，检查 `parameters_truncated`、`locals_truncated` 和 `scope_error`。
- 按停机 PC 匹配 DWARF 作用域和位置，支持整数寄存器、有界栈槽和简单常量中的标量。只指定指针名时返回指针保存的地址。缺少的寄存器合并批读，不按调用约定猜测参数值。无法取值时逐项返回 `optimized_out`、`not_in_scope` 或 `unsupported_expression` 等错误。调用者的寄存器值必须能从栈展开信息恢复，无法恢复时不会套用当前帧的寄存器值。
- 省略 `callers` 时不读取调用者变量。最多可选 4 个不同的调用者，帧号从 1 到 `max_frames - 1`，1 表示直接调用者。通过 `frames[i].parameters` 和 `frames[i].locals` 读取调用者的参数和局部变量。当前帧的结果仍放在 `context` 下。若栈回溯提前结束，检查 `caller_errors`。
- 每组只写结构体或数组名时返回 `kind` 和 `expandable`。可以用 `packet.code`、`packet.offsets[1]`、`packet.*` 或 `packet.offsets[*]` 指定路径，返回值以完整路径为键。末尾的 `.*` 和 `[*]` 每次展开一层，每帧每组最多 16 项，后续元素可直接指定下标。字段不存在或下标越界返回 `invalid_path`。支持从零开始的定长数组和有可解析 DWARF 位置的成员，暂不支持跨寄存器分片和变长数组。
- `variables` 最多指定 16 个以 ELF 固定地址变量为起点的路径，支持结构体字段、数组元素和位域。固定路径在执行控制动作之前解析。栈和变量通过 ProgBuf 按 32 位 CPU 地址读取，相邻变量合并读取。普通 64 位整数以十进制字符串返回，另有小端 `raw_hex`。检查各变量的 `error`。运行时在读完内存后复核停机记录，其他 hart 或 DMA 仍可能改变共享 RAM。
- `nested.**` 递归展开最多 4 层内嵌结构体和数组，遇到指针只返回地址。指定 `*score` 读取标量，`view->field` 读取成员，`view->*` 展开一层，`view->**` 递归展开所指对象。每条路径最多显式解引用 3 次。当前帧、调用者和全局变量共用这些规则，每组最多返回 16 项。
- 省略 `pointer_ranges` 时禁用解引用。最多提供 4 段 CPU RAM，每段最多 65536 字节，区间为 `[address, address + length)`。每跳的指针基址与按字对齐后的完整读取都必须位于同一段内。服务端按地址检查，调用方负责确认该段属于 RAM。
- `pointer_bytes` 是整次调用的间接读取预算，默认 256 B，范围 1–1024 B。根变量、栈回溯和寄存器读取单独计算。查看 `pointer_reads` 了解实际提交的字节数及请求数。遇到 `null_pointer`、`pointer_range_required`、`pointer_out_of_range` 或 `pointer_budget_exceeded` 时停止该路径，其他结果保留。

- **数据观察点（Watchpoint）**：先 `halt` 后可用 `wp_caps` 查询比较器槽位；`set_wp` 支持精确匹配并可单独设置 `wp_length`、`wp_access_size`、`wp_value` 和 `wp_value_mask`，用 `list_wp` 和 `clear_wp` 查看或删除会话所持槽位。
- **触发器停机归因与单步越过断点**：当会话宣告支持对应能力时，停机后可用 `trigger_candidates`（带 `if_stop_id`）排查是哪个触发器槽位命中；在支持单步越过硬件断点的单核会话上，可用 `step_past_owned` 执行单步越过并根据返回结果决定是否恢复运行。
- **复位与 RTT**：复杂时序或片上复位可通过 `reset_request` 指定延时与写寄存器动作；`probex_rtt` 支持通过 `limit` 控制读取字节数、直接传入已知 `control_addr` 跳过全内存扫描，配合 `format="utf8"` 或 `output_file` 实时采集日志。

### 4. SPI 与 GPIO 外设测试

- **GPIO（`probex_gpio`）**：先用 `capabilities` 查看引脚编号映射（如 HPM5300EVK / HPM5301EVK Lite 上实例 `0` 为 PA27、实例 `1` 为 PA28），通过 `open` 拿到由运行时统一持有的 `gpio_session`，再用 `config`、`read`、`renew`、`run`、`result` 和 `release` 管理独立引脚租约；同一探针可同时打开多个实例。
- **SPI（`probex_spi`）**：先查 `capabilities` 确认各接线实例支持的模式、线宽与时钟范围；通过 `execute` 提交有序收发步骤，支持 `begin`/`continue`/`end` 跨步骤保持 CS#、`configurations` 为不同实例配置独立频率与模式、分段多线读写（`read_phased` / `write_phased`）、读写配置引脚（`config_io` 如 `CDONE`/复位），以及大流量采集时通过 `repeat`（2–256）+ `output_file` 直接落盘。每次调用结束后探针会自动释放 SPI 引脚。

```json
{"action":"execute","clock_hz":1000000,"mode":0,"steps":[{"op":"transfer","tx_hex":"9f","rx_len":3}]}
```

Lite 的 Arm JTAG 会话可在 `probex_view` 使用 `strict: true` 持续采样，停止视图时结束。信号须合并为同一 16 B 对齐窗口内的连续 1–4 个字，组周期按字数均分，每字为整数微秒，30 MHz 下至少 5 µs，20 MHz 下至少 6 µs。JTAG 持续流不支持并发 RTT。

严格采集单个 4 B Arm SWD 波形时，可在 `probex_view` 的 `package` 请求中加入
`"rtt": {"control_addr": 135201808, "channel": 0}`，将地址替换为目标 RTT 控制块地址。
支持并发的 FGPIO 固件在 30 MHz SWD、`period_us` 为 33–100 时可用。
波形窗口显示 RTT 文本，`read` 提供原始字节和 `bytes_during_capture`。
超出并发周期范围返回 `BUSY`。

支持持续采样的 FGPIO 固件在开启 RTT 的波形视图中使用同一条探针采样流，直到停止视图。
窗口仅用于分组显示，切换时探针定时器继续运行。对同一会话执行其他目标命令前，先停止视图。
