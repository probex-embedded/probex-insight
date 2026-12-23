# 在 Desktop 中跟随 AI 调试

Insight 的 MCP 服务使用当前主窗口的调试会话。AI 客户端无需直接打开 USB 调试器。请勿同时让独立的 `probex-mcp` 占用同一台调试器。

## 开启和连接

1. 正常启动 Desktop，打开 ELF。要读取停机现场、单步或控制目标，先在 Desktop 连接目标。
2. 点击顶部 **MCP**，选择权限模式：
   - **完整调试**：查看源码、符号、内存、变量、寄存器、RTOS/异常诊断，并允许单步、硬件断点/写观察点、`halt`/`resume`/`reset` 控制及重载当前 RAM ELF。
   - **只读观测**：仅允许查看与导航，不执行目标代码。
   服务运行期间可随时在设置窗口或顶部活动条点击模式徽章**实时热切换**，无需重启服务。已连接的客户端若仍显示旧工具，请刷新工具列表或重连。
3. 端口默认为固定本机端口 `17419`（可自定义或填 `0` 自动分配），并持久化到本地偏好中，下次打开客户端配置无需反复修改。
4. 本机回环（`127.0.0.1` / `localhost`）默认免 Bearer 令牌，开箱即连；如需令牌鉴权，可在设置中勾选「需要 Bearer 令牌」，令牌会持久保存且支持手动重新生成。外部网页 Origin 仍会被拒绝。
5. 点击 **开启本机服务** 后，点击 **复制配置** 导入到支持 Streamable HTTP 的 MCP 客户端即可。
6. 点击 **完成** 返回工作区。主窗口下方的活动条会实时显示 AI 的操作与结果，点击模式徽章可一键在「完整调试 / 只读」之间切换，遇到硬件运行时可随时点击 **取消运行**。

## 常用工具

所有工具的 `purpose` 和 `stopId` 均为**可选参数**：省略 `purpose` 时界面会自动生成简短描述；省略 `stopId` 时默认作用于当前最新的停机现场（显式传入 `stopId` 时仍按乐观锁校验）。浏览已加载源码或反汇编（`insight_source`、`insight_inspect` 的 `code`/`resolve`）可以离线使用：指定文件、符号或地址即可。选择 `pc` 时需要当前停机现场；未连接或运行中没有当前 PC，不会代入上一次的 PC。

| 工具 | 行为 |
| --- | --- |
| `insight_session` / `insight_capabilities` | 返回目标、核、固件、接口、能力、权限和连接状态，可用时返回 PC 和停机标识 |
| `insight_control` | 完整调试模式下提供：`halt`（暂停）、`resume`（继续运行）、`reset`（复位并暂停） |
| `insight_step` / `insight_until` / `insight_plan` | 完整调试模式下提供：单步、按行/函数/变量变化执行（最多 64 步，默认 `auto` 自动选择单步或硬件断点/观察点），或连续执行 1–6 步（`expectedPc` 可选） |
| `insight_run_until` / `insight_monitor` / `insight_health_monitor` | 硬件断点、异常捕获、写观察点监测（`kind=write` 可直接传变量或 `0xADDR:SIZE`，无需两步 token；单次运行超时支持 1–30000 ms，默认 5000 ms；健康监测支持 1–90 s） |
| `insight_restart` / `insight_download` | 完整调试模式下可直接重载当前已打开的 RAM ELF（无需每次编译重新手动固定）；如需 A/B 切换多个镜像，可在设置中展开「多 RAM 镜像切换」固定 |
| `insight_source` / `insight_evaluate` / `insight_inspect` | 浏览源码/反汇编、批量求值表达式、检查地址归属或读取停机 RAM（单次最多 4096 字节） |
| `insight_rtos` / `insight_fault` / `insight_diagnose` / `insight_stack_usage` / `insight_batch` | 只读停机诊断：RTOS 任务表与栈余量、异常状态、调用栈及合并检查 |
| `insight_show` / `insight_symbol` / `insight_snapshot` / `insight_compare` / `insight_report` | 导航工作区面板、定位符号、查看快照、对比停机/历史证据、在时间线记录结论（最长 2048 字符，支持多行） |

单步成功时会一并返回调用者、关键寄存器（RV32 为 `x1`、`x2`、`x10` 至 `x17`；Cortex-M 为 `R0–R12`、`SP`、`LR`、`PC`、`xPSR`）和当前帧最多 8 个局部变量的原始值。数据来自同一份停机快照。局部变量在赋值前可能含有旧值。仅在需要完整列表时再请求 `insight_snapshot`。

所有工具都要求填写简短的 `purpose`。同一时刻只处理一个工作区操作。目标运行中、烧录中、GDB 占用或停机标识过期时，不执行单步；若排队等待期间停机现场已变化，该单步会被丢弃并返回错误。超时后先核实当前现场，避免重复操作。服务不开放任意地址写入、独立复位或 Flash 烧录。重新下载 RAM 镜像会重置目标执行现场，运行的代码可能改变外设状态。

## 自主复现、持续监测和调查记录

在正式应用打开 RAM ELF 和配套源码，在 MCP 设置中选择「添加当前 RAM 镜像」。可依次添加最多四份，在开启服务前核对目标、文件名、指纹和源码数量。连接调试器并暂停。勾选本机单步、运行至硬件目标、重新下载和所需的记录选项；服务固定只监听 `127.0.0.1`，界面不提供局域网选项。关闭服务会清空镜像授权。磁盘重建不继承旧指纹的授权。

| 工具 | 使用约束 |
| --- | --- |
| `insight_capabilities` / `insight_session` | 查询已连接的调试器、固件、实际接口时钟、设备能力、当前镜像指纹和权限。仅获得本机 RAM 权限的客户端可见 approvedImages |
| `insight_download` | 提交当前 stopId、purpose 和已授权的 image（完整 SHA-256）。使用 GUI 的 RAM 下载与校验流程，拒绝 Flash、任意路径和其他目标。RV32 完成后运行到 `main`；导入的 Cortex-M 镜像不要求含 `main` 并保持暂停（返回 `started: false`） |
| `insight_restart` | 在当前已授权镜像上重新执行上述流程，重新初始化 RAM。返回新 stopId（导入的 Cortex-M 镜像同样保持暂停）。不会断电恢复外设 |
| `insight_monitor` | 需要硬件运行权限。提交 stopId、purpose、kind、target 和 timeoutMs（1–30000）。function、line、exception 接受与 run_until 相同的目标，write 直接使用稳定的 RAM 标量路径或 0xADDRESS:SIZE |
| `insight_report` | finding 最多 1024 字符。category 可选 observation、hypothesis、verification、limitation 和 conclusion。客户端报告与实际停机证据分开记录 |

写监测支持 1、2、4 字节自然对齐的标量。maxEvents 为 1–1000。省略 maxEvents 时默认最多捕获一次。未指定条件时，带 maxEvents 按次数停止，否则首写即停。需要跳过多次不匹配的写入时，请同时指定条件和次数上限。condition 支持 any、count、after < before、after > before、after == before 和 after != before，比较无符号原始位。达到次数上限返回 event_limit，不能推断条件已命中。每条 events 记录 PC、SP、可用的当前任务指针、写入前后数值及是否匹配。仅在指令和单步回执确认后自动继续。每次命中都会暂停 CPU，监测会影响实时性。超时为轮询预算，停机、清理和结果交付另需时间。

以下示例在计数首次回退、达到 100 次写入或等待 5 秒时停止。使用前请替换停机标识和变量名。

```json
{"purpose":"检查计数是否回退","stopId":"<当前停机标识>","kind":"write","target":"counter","condition":"after < before","maxEvents":100,"timeoutMs":5000}
```

勾选本地保存后，可从 MCP 设置打开「AI 调试调查」，按 ELF 指纹筛选、回看摘要、跳转当前匹配镜像中的 PC、导出 JSON 或清空。筛选只改变显示范围，导出及清空均作用于全部记录。最多保留 512 个操作，普通详情保留前 4096 个字符，含栈或跨版本对照的详情保留前 16384 个字符。记录可能包含源码和 RAM 内容，导出前请检查。历史详情不会恢复或更改硬件现场。

## 关联事件、栈分析与健康监测

`insight_snapshot` 支持可选的当前 `stopId`，旧客户端仍可省略。源码分页默认 40 行，单次最多 512 行。参数不合法时，JSON-RPC 错误的 data 包含工具名、对应 schema 和 executed=false。硬件操作回执不确定时，先检查现场，禁止直接重发。

| 工具 | 参数及边界 |
| --- | --- |
| `insight_batch` | 提交 purpose 和当前 stopId，合并读取内核、异常现场、调用链、诊断和任务栈 |
| `insight_stack_usage` | 同上。`method` 区分现场 SP 和保存的 SP。保存帧可用时取帧起始地址，包含上下文保存开销。`margin` 是 SP 减任务栈底。SP 越界或无法计算时，`sampledBytes` 为 null |
| `insight_monitor` | 可在主目标外通过 also 指定最多三个附加目标，每个目标都需要 kind 和 target。以写入为主目标才能附加写入。受可用硬件比较器限制，安装失败时不恢复运行，回收已取得有效安装回执的比较器 |
| `insight_health_monitor` | 需要硬件运行权限。target 是异常处理入口函数或源码行，counter 是全局 RAM 标量或地址及宽度，timeoutMs 为 1000–90000。长窗口由服务端限制：单次操作最多约 110 秒、单连接最多 120 秒，客户端超时建议设为 115 秒左右 |
| `insight_compare` | 除原有 fromStopId 用法外，本机可提交当前 stopId、fromEvidence 和 toEvidence。两种模式互斥。比较相同目标及核心的两份历史结果，按唯一任务名和相同符号路径、字节宽度对照。绝对地址不视为跨版本身份 |

组合监测示例。先在对象完成初始化后停机。下面的请求在一次运行中收集写入，直到异常入口、写入次数上限或超时。每次命中涉及停机、确认、单步和重新装入，可能改变调度。用最新停机标识和实际符号替换示例值。

```json
{"purpose":"检查对象变化与后续异常的顺序","stopId":"<stopId>","kind":"write","target":"state.next","condition":"count","maxEvents":32,"also":[{"kind":"exception","target":"fault_handler"}],"timeoutMs":5000}
```

所有写入共享一组可选条件。mask 先对前后值按位与，value 比较掩码后的新值，task 指定当前任务控制块地址，spBelow 要求写入前 SP 严格小于阈值。需要满足条件后立即停止时使用 any 或比较运算，count 始终按次数收集。events 中的 at_us 为本次请求进入原生监测循环后的主机相对时间，包含命中处理开销。frames 用写入前寄存器、栈和当前 ELF 回溯，最多 8 帧。未能展开调用者时检查 unwind。terminal 记录最后停机原因、PC、stopId 和此前写入数。事件顺序不能单独证明数据依赖。

健康窗口持续布设指定异常入口断点，runningMs 来自主机从恢复回执到停机观测或请求暂停的时间，不含前后停机采样、模型思考或 GUI 交付。计数器、Tick、任务和同步对象只在窗口边界取样。计数改变不代表期间每个任务都持续推进。fillEstimate 仅在现有 RTOS 解析器识别出可用填充前缀时提供；须核实固件实际填充策略。估计值不等于历史精确峰值，缺失或填充耗尽时不推断安全余量。

本机监测、联合检查和栈分析返回 evidenceId、镜像 SHA-256 与停机标识。当前服务在内存中保留最近 128 份可比较结果，跨 RAM 镜像切换保留，关闭服务清空。GUI 的可选持久记录独立保存，调查窗口显示对照表和历史详情。旧记录不能授权运行。导出前检查敏感内容。

## 只读停机诊断

上述三个诊断工具均接受 `purpose` 和 `stopId`，无需单步或硬件运行授权。连接后先执行 `insight_session`。每次执行操作后换用最新的停机标识。以下参数用于 `insight_diagnose`。

```json
{"purpose":"检查活动栈范围、任务列表与异常寄存器","stopId":"<当前停机标识>"}
```

工具共用 Desktop 的停机寄存器、原生调用栈和同一次 RTOS 读取。现场改变即丢弃结果。切换面板或查看故障指令不会移动实际 PC。任务和对象识别依赖目标内存映射、固件符号及已有的 RTOS ABI。空对象列表只表示没有识别到对象。

- `kernel.state` 表示采集质量。链表校验失败时返回 `inconsistent`，隐藏整张任务表。若当前 TCB 独立通过校验，`currentThread.evidence` 为 `individual_tcb`，只用于该停机现场。不得据此还原其他线程。
- `fault.stoppedStack` 是实际停机位置的调用栈，`fault.site` 是从 mepc 映射的指令。当前 TCB 与首先破坏内存的任务可能不同。处理器的异常寄存器可能保留旧值，只有 PC 命中已识别的处理函数或向量入口、且原因是受支持的同步异常时才报告异常。自定义入口、被裁剪的符号及嵌套陷入可能影响识别。中断记录不触发故障告警。
- `insight_stack_usage` 和 `kernel` 的 `stackAlerts` 标明现场 SP（`live`）、保存的 SP（`saved`）或填充估算（`fill`）。SP 低于栈底或高于栈顶时报告越界，等于栈顶允许表示空栈。SP 余量或可识别的未改写填充区不超过栈大小的 10% 时报告 `low_stack_margin`，仅提示余量不足。任务表校验失败时，已独立验证的当前任务仍可产生告警。
- `diagnosis.status` 为 `anomaly`、`incomplete` 或 `no_anomaly_observed`。栈余量是该停机点的 SP 减去栈下界。系统异常栈和未知栈大小不参与比较。异常写地址由处理器报告，不会自动解引用。一次停机无法证明历史最低栈余量或首次写入者。

## 源码、变量和内存查询

这三项只读工具均要求已加载的 ELF、有效停机现场、最新 `stopId` 和 `purpose`。工具可以访问已在 Desktop 加载的源码与目标 RAM。请确认本机客户端适合接收这些数据。查询不授予主机文件系统访问权限。目标执行、重连或 ELF 切换后不要复用旧的停机标识。

| 工具 | 参数与结果 |
| --- | --- |
| `insight_source` | `target` 可用 `files`、`symbols:片段`、`pc`、函数名、十六进制地址或 `file.c:行号`。以 `offset` 和 `limit`（1–512）分页，沿用同一 limit 和返回的 nextOffset。函数范围来自 ELF 符号及 DWARF 映射，含直接调用和可用的当前帧内联信息。源码每行最多 512 字符。重名文件用完整相对路径。未加载源文件时按地址返回 ELF 反汇编。 |
| `insight_evaluate` | `expressions` 接受 1–8 项，单项最多 120 字符。顶帧表达式复用 Rust 求值器和同一份停机数据，最多补读 8 个 RAM 块，按当前选中核的停机现场求值。单项失败保留其他结果。结构体或数组名可查布局。可选 `thread` 使用 RTOS 工具返回的任务 ID，`frame` 从 0 开始。保存的帧只接受可用的命名变量及可寻址成员或数组元素，不借用活动核寄存器求值。AI 结果随停机现场失效，不加入用户 Watch。 |
| `insight_inspect` | `target` 可用十六进制地址、符号、全局标量路径或 `pc`。`format` 为 `resolve` 时只做地址归属查询，为 `code` 时查 ELF 指令，为 `memory` 时读取目标 RAM 1–256 字节。返回原始十六进制、ASCII、小端整数或浮点值及未成组的尾部字节。只有完整对齐范围已知不缓存且支持 SBA 时走 SBA，由调试器客户端按核转换总线地址；其余 RAM 经停机 Progbuf 读取。越界、跨区或能力缺失均报错。 |

以下为三个独立请求的参数示例，使用前先替换停机标识及程序符号。

```json
{"stopId":"<stopId>","purpose":"查看程序入口及调用位置","target":"main","format":"mixed","limit":32}
{"stopId":"<stopId>","purpose":"核对变量及成员地址","expressions":["counter","state.count","&state.count"]}
{"stopId":"<stopId>","purpose":"检查对象原始内存","target":"state","format":"memory","length":32,"scalar":"u32"}
```

## 按目标调试

先读取 `insight_session`，再向 `insight_until` 提交当前的 `stopId`。下例用于 HPM5100EVK 示例已停在 `board_timer_create` 内且能读取局部变量的情况。

```json
{"purpose":"观察时钟初始化结果","kind":"changed","target":"gptmr_freq","maxSteps":5,"stopId":"<当前停机标识>"}
```

| kind | target 示例 | 执行方式 |
| --- | --- | --- |
| `line` | `hello_world.c:20` | 源码步过，直到 PC 对应目标行。重名文件需补充目录。不会自动进入被调函数。 |
| `function` | `board_timer_create` | 源码步入，直到 PC 命中 ELF 中唯一的函数入口。遇到其他调用也会步入，不保证到达目标。 |
| `changed` | `gptmr_freq` | 比较相邻源码步过后栈顶同一位置的局部标量或形参原始位，支持 1、2、4、8 字节。 |

每次请求限 1 至 16 步，总时限 20 秒。返回的 `current` 为最后现场，`stops` 只记录实际执行的步骤。已在目标位置时返回 `already_at_target`，不执行指令。命中返回 `reached`。达到步数上限、变量不可用、单步被中断时分别返回 `step_limit`、`scope_lost`、`interrupted`。先检查返回值，再决定是否使用新的停机标识继续。

变量观察仅比较停机快照，可能漏掉一步内写入又恢复的变化。检查每次写访问时请使用硬件观察点。赋值前的栈内容不代表有效变量值。

### 运行到硬件目标

在 MCP 设置中先授权所需入口单步，再勾选运行到硬件断点或写观察点。第二项默认关闭，开启后对所有已授权单步的入口生效。省略 `strategy` 仍按上述步数执行。这些权限只在用户在 MCP 设置中手动勾选后启用。

```json
{"purpose":"检查定时器时钟赋值","kind":"changed","target":"gptmr_freq","strategy":"hardware","maxSteps":1,"stopId":"<当前停机标识>"}
```

硬件模式的 `maxSteps:1` 表示一次自由运行，期间可能执行任意数量的指令并产生外设副作用。Rust 最多等待 1.2 秒再请求暂停，实际返回还需停机和清理时间。执行前要求原生托管会话已暂停、停机版本匹配且没有已启用的断点或观察点。失败后不会自动改用单步或重试。

- 源码行取映射的最低地址，函数取唯一入口。内联、分支或循环可能绕过所选地址。
- 写观察点跟踪自然对齐的 1、2、4 字节 RAM 地址。仅在变量地址和栈帧稳定时使用，栈槽可能被复用。寄存器变量和 8 字节值请用默认模式。
- 若目标在写入前停机，Rust 在移除临时观察点后，核对 RAM 中当前 RV32 存储指令的有效地址和宽度，匹配时补执行一条指令并重新采样。仅在同一变量的原始值发生变化时报告 `reached`。收到 `write_stop` 表示未观察到值变化，不能据此断定写入已完成。

### 让 Desktop 自动选择执行方式

启用上述硬件运行权限后，客户端可显式提交 `strategy: "auto"`。未授权的入口不提供该参数。旧客户端省略参数时仍然限步，避免旧请求意外执行自由运行。

```json
{"purpose":"定位计数器启动行","kind":"line","target":"board.c:259","strategy":"auto","maxSteps":16,"stopId":"<当前停机标识>"}
```

`maxSteps` 只限制源码步数。每个请求在第一次执行前选择一次，硬件路径最多自由运行一次。若原生会话不支持临时运行、已有触发器或配置尚未完成，选择源码单步。执行中若遇到错误、中断或超时，请重新检查现场，服务不会自动重试。

| 目标 | 选择规则 |
| --- | --- |
| 源码行 | 若 ELF 中有明确的函数范围，目标最低地址属于其他函数且当前函数没有该行映射，优先使用硬件断点，地址高低均适用。否则，当 PC 与目标最低地址之间有至少两个不同的源码位置时使用硬件断点，其余使用源码步过。 |
| 函数入口 | 复用 Rust 源码步入计划，检查本行准备参数后的首个调用。缺少可解析调用点、直接调用目标函数或调用地址无法静态解析时使用源码步入，其他情况使用硬件断点。 |
| 变量变化 | 能定位到目标内存表中自然对齐的 1、2、4 字节 RAM 变量时使用写观察点，其他可比较的标量使用源码步过。 |

时间线显示实际动作。执行后读取 `current.method` 或 `stops[].method`，取值为 `step`、`breakpoint` 或 `watchpoint`。已经位于目标时没有执行动作。源码位置数量用于估算，遇到分支、循环或内联代码时不一定反映真实执行距离。
