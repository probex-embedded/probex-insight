# ProbeX MCP v1 批量调试、持续采集与共享会话提案

ProbeX 有两个独立的使用入口。VS Code 扩展提供 ELF 源码调试以及人工与 AI 的控制权交接。本地 MCP 可按指令直接打开独立仪表窗口，在目标运行时显示 RTT、读数和实时曲线。

共享会话的设计由 runtime 持有 USB。MCP 接收调试、采集、信号组合和打开仪表的请求。当前已实现 ARM DP/AP 和精确离散读取批次、AP 描述、停机守卫，以及 ARM/RISC-V 统一 RTT 后台排空。独立窗口已实现 ARM ELF 变量组合、配置复用和录制回放。跨进程会话共享、统一订阅及调试扩展按下文推进。[已实现的面板接口 v1](view-v1.zh-CN.md)

## 当前基线

PSoC 6 CY8C624ABZI-S2D44 的 SYS-AP 为 AP0，M0+ 和 M4 的核调试端口分别为 AP1、AP2。用 MCP 提交包含 DPIDR、CTRL/STAT、SELECT、posted AP IDR、RDBUFF 和恢复 SELECT 的 12 项原始 DP/AP 序列。在 25 和 30 MHz 下各比较 8 次旧路径、自动路径和强制原生路径，固件计数从 `0x02` 的 12 对降至 `0x0B` 的 1 对收发帧，读回值一致。握手和初次能力查询在计数区间之外。[MCP 分派](../src/tools/arm_dap.rs) · [固件批次绑定](../../probex-core/src/session/arm_batch.rs)

读取相同标识的 5 项逻辑 DP/AP 寄存器操作，以及跨 3 个 AP 的 9 项 8/16/32 位离散 SRAM 读取，也各在一包内通过。该固件公布的上限为 16 项、20 ms 线级执行预算。另一路径 `0x09` 在停核后读取 20 个核心寄存器、33 个 M4 浮点寄存器、53 个 M4 全部寄存器，分别为 2、3、4 包。停核寄存器路径沿用相同分包上限。

在 25 和 30 MHz SWD 上，AP0、AP1、AP2 各完成四次单区 4 字节、65,535 组、100 kHz 的严格有限采集。旧版 RTT 扫描 AP2 后会串用 AP1 的控制块地址。缓存改为按 AP 保存后，两核双向环回、隐式地址和资源查询通过回归。[采集与缓存实现](../src/tools/flash_monitor.rs)

本轮台架记录目录为 `out/probex-psoc6-mcp-hil.Vc6LUE`。新 MCP 端到端批次见 `optimized-arm-mcp-{25,30}mhz.log`，核心寄存器分包见 `batch-frames-25mhz.log`，时序见 `optimized-strict-{25,30}mhz.log`，RTT 缓存修复见 `optimized-rtt-live-30mhz.log`。

## 会话身份与能力

当前 `probex_session_manage(action="capabilities")` 的 `arm_dap_batch` 返回传输支持和固件限制。ARM 的 `target_description` 接受 `aps`，返回 DPIDR、AP IDR、CPUID、FPU 及寄存器组。

共享会话扩展 `generation` 和可寻址的 `targets`。Cortex 核用稳定的 `core_id` 关联调试 AP，内存、RTT 与周期采集另选 `ap`。AP0 能经共享 SRAM 观察两个核写出的变量，每组区域仍通过同一 AP 顺序读取、共用一个采样时间戳。RISC-V 按 `hart` 选核。共享会话请求显式指定会话及代际，发现结果、停止 ID、缓存、流及界面参与者都绑定此身份；重置或重新连接后更新代际，旧句柄返回 `stale_generation`。多个会话切换默认项时，已开的流仍绑定原会话。

能力应区分 `firmware_batch`、单包上限与固件执行时间预算、RTT、周期模式 `finite_window` / `strict_window` / `continuous_strict` 及其支持的 AP、访问宽度与时钟。时钟回执报告实际协商值。只有具备端到端取消、排空和时序证据的目标才能公布 `continuous_strict`。返回 `unknown` 或空值表示尚未测到的指标。

## 批量调试

扩展 `probex_register_batch`，继续使用 `mode="arm_dap"`、`arm_core`、`riscv_csr`、`riscv_gpr`。新增 `execution="firmware_required"` 要求探针内执行，`max_packets=1` 要求一次固件执行请求。兼容的原始调用默认走固件批次。未支持批次的探针及需要 `line_reset/check_overrun` 的原始请求走旧路径。DAP 新增 `dap_access="completed"`，由探针处理 AP 选择和 posted-read 回收，每个返回值归属于同索引操作。原有 `ap_not_dp/reg_offset` 的原始线级语义保留为 `dap_access="raw"`，由调用方管理 SELECT 和 RDBUFF。下例为新增接口示意。

```json
{"name":"probex_register_batch","arguments":{"session_id":7,"mode":"arm_dap","dap_access":"completed","execution":"firmware_required","max_packets":1,"ops":[{"op":"read","ap_not_dp":false,"reg_offset":0},{"op":"read","ap_not_dp":true,"ap":2,"reg_offset":"0xfc"}]}}
```

```json
{"session_id":7,"mode":"arm_dap","execution":"firmware","opcode":"0x0b","execution_packets":1,"completed":2,"items":[{"index":0,"status":"ok","ack":1,"value":1805657207,"hex":"0x6ba02477"},{"index":1,"status":"ok","ack":1,"value":611778577,"hex":"0x24770011"}],"failure":null}
```

runtime 先校验整批参数、能力和帧长，再按顺序执行。固件接收每个包时校验线级时间预算。`unsupported` 或 `batch_too_large` 在发送前返回，`completed=0`。对显式允许多包的请求，先验证所有分包，回报各包的完成边界。`execution_packets` 只计执行请求，能力查询和握手另计。`firmware_required` 无可用固件路径时返回错误。读取需要停核的寄存器时报告 `invalid_state`，由调用方决定是否停核。核控制继续使用 `probex_core_control` 的 `stop_snapshot/wait_stop/resume` 和 `if_stop_id`，守卫校验所选核的当前 stop ID。

原始模式逐项保留 SELECT、posted read、RDBUFF、ACK 和选项 `line_reset/check_overrun` 的语义；若 `0x0B` 无法忠实实现某一项，严格请求应在执行前指出索引和不支持的选项。连续大块内存仍走现有流水线 MEM-AP 传输。对精确宽度的离散地址，扩展 `probex_memory_read` 的 `path="exact"` 以接受 `reads[]`，每项单独选 AP、地址和访问字节数，沿用批次数量限制及回执。对 MMIO 尤须保留宽度、顺序和重复读取，任何扩大访问范围均须另行请求。[大块读取](../../probex-core/src/session/arm.rs)

```json
{"name":"probex_memory_read","arguments":{"session_id":7,"path":"exact","execution":"firmware_required","max_packets":1,"reads":[{"ap":0,"address":"0x080f0249","width":1},{"ap":1,"address":"0x080f024a","width":2},{"ap":2,"address":"0x080f0448","width":4}]}}
```

停机读取可带 `if_stop_id`，在 runtime 队列中校验停机代际后执行批量寄存器读取。`step` 使用同一守卫。共享会话的 `list_bp/list_wp` 拟从 runtime 的断点表取得核、点句柄、硬件槽和所有者。遇到未知的硬件状态时，先调用 `wp_caps` 或重新读取比较器状态。

失败回执保留确定完成的前缀，包括已生效的写入。示例中第 2 项的 ACK 为 FAULT，第 3 项未发送。失败项自身的副作用无法确定时标记 `unknown`。USB 超时或回执损坏时只报告此前已确认的包，当前包记 `outcome_unknown`；调用方通过读回或原有 `operation_result(token)`（有令牌时）核对。取消仅在确定边界生效。错误同时返回 MCP `isError=true`、结构化内容及兼容文本；普通 `wait_stop` 等待超时可正常返回 `stopped=false`。

```json
{"isError":true,"structuredContent":{"session_id":7,"completed":1,"items":[{"index":0,"status":"ok","ack":1,"value":1805657207,"hex":"0x6ba02477"}],"failure":{"index":1,"status":"IoFault","ack":4,"effect":"unknown","not_attempted_from":2},"error":{"code":"partial_failure","message":"ARM batch stopped at item 1","hint":null}},"content":[{"type":"text","text":"partial_failure at item 1, one item completed"}]}
```

## ARM / RISC-V RTT 后台排空

`probex_monitor` 支持 ARM SWD/JTAG 与 RISC-V 的 SEGGER RTT 上行通道。RISC-V 使用 `hart` 指定核心，ARM 使用 `ap` 指定 MEM-AP；两者都写入同一套按 `(session, core, channel)` 隔离的 Host 环缓存。连接时传 `control_addr` 或先用 `probex_rtt` 扫描。后台读者通过原会话的探针队列执行 `0x08`，自动依照协商帧长限制单次传输，有数据就继续读取。空读后默认等 500 µs，可用 `source.poll_us` 调整。同一会话的控制块地址和通道共享一个读者，AP0 与核 AP 的别名访问共用这一约束。

    {"action":"start","session_id":7,"source":{"kind":"rtt","ap":0,"control_addr":"0x080f0200","channel":0,"poll_us":500}}

回执给出 `stream_id`，`read` 使用从 `"0"` 起的字节游标，返回 Base64 数据、`next_cursor` 与 `dropped_before`。每个调用方分别保存游标。 `status` 给出累计已排空字节、最大单包数据、实测最大轮询间隔和 Host 缓存覆盖量。目标侧丢失量需要目标提供序号或计数器。 `stop` 保留已读缓存，`close` 释放缓存。关闭或重置会话时停止其后台读者。

## 持续订阅和读取的扩展设计

新增 `probex_monitor`，支持 `start/read/status/stop`。runtime 复用已有 `DumpSubscribe/DumpStatus/DumpStop`、`Samples`、RTT 读与通道占用语义，在同一个探针执行队列调度。当前 direct runtime 对订阅和 RTT 占用仍返回未实现，采样状态固定为空闲，控制租约直接授予。应先把这三处接入真实会话状态。RISC-V 的有限帧回调已有排空逻辑，队列满和消费者断开需分别计数。Cortex 严格采集目前整次返回，首期可选短窗口。MCP 的 `start` 和 `stop` 向后台提交后返回，`read` 默认只取当前缓存。允许等待读取的宿主连接须能并发分派、按 JSON-RPC ID 回包。串行 stdio 连接的 `wait_ms` 为零。[协议](../../probex-proto/src/messages.rs) · [direct runtime](../../probex-runtime/src/runtime.rs) · [帧投递](../../probex-runtime/src/engine/handlers.rs)

| 动作 | 请求与约定 |
| --- | --- |
| `start` | 一次绑定一个来源。周期源接受 `ap/regions/period_us/timing/window_sets`；RTT 源接受 `ap` 或 `hart`、`control_addr/channel`、`poll_ms`。返回 `stream_id`、`generation`、`state`、实际时序模式、缓存字节限额及初始游标。首个有限批次在后台执行。 |
| `read` | 带 `stream_id/cursor/max_bytes/wait_ms`。游标是不透明的下一个待读位置，响应含 `next_cursor`。缓存保留期内重读相同已到达区间得到相同数据。消费者各自保存游标。默认即时返回，等待上限 1000 ms，单次返回上限 64 KiB；满预算时截在完整记录边界，放不下首条记录则返回 `required_bytes`。旧游标返回 `cursor_expired`、丢失范围及最早可读游标。 |
| `status` | 仅读缓存状态，返回 `starting/running/stopping/stopped/failed`、已接收量、缓存占用、测得速率、迟到/丢失计数、终止原因以及最后可读游标。RTT 的目标侧丢失量若无生产者序号则为 `null`。 |
| `stop` | 仅流的生产者所有者能结束采集；消费者离开只放弃自己的游标。重复调用返回同一终态。超过 `wait_ms` 返回 `stopping`，收到硬件最后确认并排空后才报告 `stopped`。拔线、重置或 MCP 所有者断开触发清理；终态与剩余数据保留至公布的缓存期限。 |

```json
{"name":"probex_monitor","arguments":{"action":"start","session_id":7,"generation":3,"source":{"kind":"periodic","ap":0,"regions":[{"address":"0x080f0248","length":4,"access_size":4},{"address":"0x080f0448","length":4,"access_size":4}],"period_us":100,"timing":"strict_window","window_sets":257}}}
```

```json
{"stream_id":"p1","generation":3,"state":"starting","timing":"strict_window","initial_cursor":"p1:0","buffer_bytes":4194304,"retention_ms_after_stop":30000,"window_sets":257}
```

```json
{"name":"probex_monitor","arguments":{"action":"start","session_id":7,"generation":3,"source":{"kind":"rtt","ap":1,"control_addr":"0x080f0200","channel":0,"poll_ms":10}}}
```

```json
{"name":"probex_monitor","arguments":{"action":"read","session_id":7,"generation":3,"stream_id":"p1","cursor":"p1:0","max_bytes":16384,"wait_ms":0}}
```

```json
{"stream_id":"p1","generation":3,"clock":{"source":"probe_cycles","hz":360000000},"batch":{"window_id":1,"frame_seq":0,"first_seq":0,"count":2,"cycles":["100000","136000"],"region_bytes_hex":["0100000002000000","0400000008000000"],"layout":"region_major"},"next_cursor":"p1:2","gap_before":null}
```

该例按区域连续存放两组值。高吞吐传输支持同布局的 `region_bytes_base64`；整批共享一次描述，64 位计数器和时间戳用十进制字符串传输。RTT 交付原始字节、逻辑字节序号和主机单调接收时间。一个物理 RTT 上行通道只推进一次目标读指针，其他消费者读缓存。对不同 AP 可达的同一 SRAM 控制块只保留一个物理读者；未确认别名时拒绝重叠占用。扫描缓存按会话代际和访问路径区分，旧控制块显式失效。

缓存按字节限额覆盖最旧批次。生产者可继续采集，慢消费者单独取得缺口。周期批次携带设备帧序号、首样本序号和探针周期；固件报告迟到、窗口重启和缓存覆盖分别记录。持续监控可以重复有限窗口，窗口边界报告 `gap_before={"reason":"rearm","lost_sets":null}` 及实际时间差。`strict_window` 的时序保证止于本窗口。`timing="continuous_strict"` 只有端到端能力具备时才接受。RISC-V 固件支持零计数和取消，目前 host 只开放有限请求。ARM strict 的有限计数和协议不能直接表达无限订阅。[RISC-V host](../../probex-core/src/periodic_region.rs) · [ARM 采集](../../probex-core/src/session/arm.rs)

监控入口可创建或加入采集会话。采集任务的所有者负责配置周期调度、启动及停止，核的运行控制仍由调试租约管理。每个 session 至多一个周期生产者，可以同时轮询已占用的 RTT 通道。分段模式按时间预算切窗，在窗口之间优先服务取消、停核与控制移交，随后轮询 RTT，再启动下一窗。首版将 50 ms 作为默认控制服务间隔目标并公布实际窗口上限。若单个严格窗口超出预算，由调用方显式申请独占窗口。无法共存则返回 `schedule_conflict`，回执说明占用者和预计释放边界。

## 信号组合与显示数据

下文描述共享采集流接入后的接口。当前 `probex_view` 可直接使用单个 ARM 会话的 ELF 采集和已归一化的事件、快照。[当前请求与回执](view-v1.zh-CN.md)

新增 `probex_view`。`package` 绑定已有流、信号与派生列，返回版本化视图描述。`read` 对指定游标范围计算列数据和最新读数。多个视图可以共享同一采集。一个区域内可定义不同偏移、端序、整型或浮点型、位域、比例和单位。RTT 只在声明记录格式后解码，支持跨读取边界的定长记录或按行文本，保留原字节。首版派生操作为 `sum/difference/product/counter_rate`，计数器速率须给位宽，遇缺口清空前值。跨时钟源计算须给时间对齐方法及容差，无法对齐的样本返回 `null` 和原因。

```json
{"name":"probex_view","arguments":{"action":"package","session_id":7,"generation":3,"version":1,"signals":[{"id":"a","stream_id":"p1","region":0,"offset":0,"type":"u32_le","unit":"count"},{"id":"b","stream_id":"p1","region":1,"offset":0,"type":"u32_le","unit":"count"}],"derived":[{"id":"total","op":"sum","inputs":["a","b"],"unit":"count"}],"view":{"title":"双核计数","timeline":"probe_cycles","trend":["a","b","total"],"readouts":["total"]}}}
```

```json
{"view_id":"v1","version":1,"generation":3,"initial_cursors":{"p1":"p1:0"},"columns":[{"id":"a","unit":"count"},{"id":"b","unit":"count"},{"id":"total","unit":"count"}],"view":{"title":"双核计数","timeline":"probe_cycles","trend":["a","b","total"],"readouts":["total"]}}
```

```json
{"name":"probex_view","arguments":{"action":"read","session_id":7,"generation":3,"view_id":"v1","cursors":{"p1":"p1:0"},"max_bytes":16384}}
```

```json
{"view_id":"v1","version":1,"clock":{"source":"probe_cycles","hz":360000000},"cycles":["100000","136000"],"columns":{"a":[1,2],"b":[4,8],"total":[5,10]},"readouts":{"total":10},"gaps":[],"next_cursors":{"p1":"p1:2"}}
```

视图包使用 `structuredContent` 提供来源、数据模式与绑定，文本给出摘要。完整采样经有界读取交给窗口或其他消费者，模型上下文只取请求的预览。

## 本地 MCP 直接打开仪表窗口

本地 MCP 收到 `probex_view(action="open")` 后，直接启动随它发布的轻量仪表窗口组件。调用者指定 `view_id`，窗口通过本地 IPC 加入已有视图并按游标刷新。采集和信号组合留在 runtime 与 MCP。再次打开同一视图时复用窗口并请求将它带到前台。用户关闭窗口时释放该窗口的游标，采集生命周期由流的所有者管理。

```json
{"name":"probex_view","arguments":{"action":"open","session_id":7,"generation":3,"view_id":"v1"}}
```

```json
{"view_id":"v1","window_id":"w1","state":"open"}
```

窗口确认已创建后返回 `open`。本地 MCP 进程须能访问用户的图形会话。无图形会话时返回 `display_unavailable`，已创建的视图仍可通过 `read` 消费。

只看数据的用户可以向本地 MCP 发出一条操作指令，由调用端依次完成 `probex_monitor.start`、`probex_view.package` 和 `probex_view.open`。采集配置用内存地址或 RTT 字段定义信号，可绑定读数、趋势曲线和派生量。PSoC 6 可通过 AP0 读取双核在运行中写入共享 SRAM 的变量。窗口的刷新频率独立于设备采样频率。

## VS Code ELF 调试界面与 AI 共用会话

ProbeX 扩展贡献 `probex` 调试类型。用户选择项目 ELF 和目标核后，VS Code 的 Run and Debug 界面显示源代码、反汇编、调用栈、变量、寄存器、内存和断点。调试适配器按核加载与目标镜像匹配的 ELF/DWARF。[VS Code 调试扩展指南](https://code.visualstudio.com/api/extension-guides/debugger-extension)

首版 attach 配置示意。扩展使用 `sessionId` 加入 runtime 已有的会话，并将 `coreId` 解析到目标描述里的调试 AP。

```json
{"name":"ProbeX Attach M4","type":"probex","request":"attach","sessionId":7,"coreId":"ap2","elf":"${workspaceFolder}/build/cm4.elf"}
```

扩展的 Debug Adapter Protocol 适配器与 MCP 使用同一个 ProbeX runtime 和会话。独立进程通过本地 IPC 加入该会话，runtime 持有唯一的 USB 连接。适配器把 `threads/stackTrace/scopes/variables` 映射到当前核、停止快照以及 ELF/DWARF，对 `pause/next/continue/setBreakpoints` 使用同一组运行控制与断点操作。首版从已部署镜像的 attach 开始，AI 按符号设置断点时由调用方通过同一个 ELF 将符号解析为核与地址。

`probex_session_manage` 增补 `join/control_status/control_handoff`。参与者加入时携带 `session_id/generation`，取得参与者 ID 和当前快照。打开调试视图和切换核只更新参与者的观察选择。当前控制者可以修改目标及断点，其他参与者读取一致的快照和采集缓存。移交等待在途操作收尾，原子更新租约代际。对端断开时释放其租约及所属资源。

```json
{"name":"probex_session_manage","arguments":{"action":"control_handoff","session_id":7,"generation":3,"expected_owner":"mcp:1","lease_epoch":4,"to":"vscode:1"}}
```

runtime 向两个参与者发布同一个停机事件。扩展将其映射为 VS Code 的 `stopped` 事件，随后按同一个 `core_id/stop_id` 读取寄存器和栈，丢弃上一停机的迟到响应。恢复时发布 `continued`。AI 持有控制权时，用户仍能看到 AI 发出单步和断点操作后的源代码定位。用户切换到手动调试时先接管控制权。

## 发布验收

1. **批次验收**经 MCP 复测 12 项原始 DP/AP、5 项逻辑 DP/AP、跨 AP 的 9 项精确宽度内存读。各自在 `firmware_required,max_packets=1` 下验证值、顺序及恰好一次执行请求，初次能力查询独立计数。混合读写覆盖第 k 项故障、ACK、已生效前缀、未提交尾部及回执丢失。核心寄存器的 20/33/53 项分包符合 2/3/4 基线。
2. **RTT 验收**用 M0+ 与 M4 写入不同标识，轮换扫描、隐式地址、显式地址及跨 AP 共享映射。覆盖环回卷、跨批帧、双消费者、慢读、断线、重置和过期游标。目标读指针的推进量等于生产者实际读取量。
3. **周期采样验收**先复测上述 24 次 100 kHz 有限基线，再让双区窗口与 RTT 并行运行 60 秒。记录速率、窗口间隔、RTT 字节序号、内存峰值及控制响应 P99。常规窗口的控制服务间隔目标为 50 ms。验证取消后首条调试命令读到自己的响应，旧游标准确报告缺口。要公布 `continuous_strict`，另测跨越多个有限计数上限的无重启运行、全量序号、逐点时差、慢读与取消。
4. **独立仪表验收**只启动本地 MCP 及其窗口组件。通过 MCP 指令配置 PSoC 6 的两个 SRAM 信号并调用 `open`。两核保持运行，桌面窗口实时显示两路信号和合计曲线。重复 `open` 验证窗口复用，关闭窗口后检查其他订阅者仍能读取同一流。用另一消费者核对派生列、单位、时间轴、读数和缺口。
5. **共享调试验收**用 VS Code 附加到已部署 PSoC 6 镜像的 M4。AI 通过 MCP 设置硬件断点并恢复运行，编辑器自动定位源代码。调用栈、寄存器和 MCP 回执对应同一核及 stop ID。用户接管后在编辑器内单步，MCP 观察到新停机。验证整个调试过程只有一次 USB 打开，并记录双向移交、关闭界面、重新加入和另一核运行状态。
