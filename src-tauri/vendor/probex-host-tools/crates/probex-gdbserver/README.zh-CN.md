# `probex-gdbserver` 使用手册

[English](README.md) | [简体中文](README.zh-CN.md) · [← 返回上位机工具](../../README.zh-CN.md)

`probex-gdbserver` 是 ProbeX 的 **GDB Remote Serial Protocol（RSP）** 调试服务端，用来把 **RISC-V 与 Arm Cortex-M** 目标板接入 `riscv64-unknown-elf-gdb`、`arm-none-eabi-gdb` 或各类支持标准 GDB 协议的 IDE。它直接对接底层硬件探针，内置多款开发板与 Cortex-M 器件的 Flash 烧录算法及 `.hpscript` 板级初始化脚本，插上 USB 就能直接 `load` 下载并单步调试。

RISC-V 和 Cortex-M 服务均启用 `TCP_NODELAY`，避免发送 RSP 确认后等待对端 TCP 确认才发出响应。Desktop 内置服务同样生效。

---

## 快速上手

### 1. 交互式启动（自动选板卡）

直接在终端运行不带参数的 `probex-gdbserver`：

```sh
probex-gdbserver
```

- 会先列出当前支持的目标板卡并打开图形化搜索窗口（与 `probex-cli` 共用）。按板卡名、芯片型号或系列搜索选中后，再在终端选择调试接口和调试时钟。
- **纯终端环境**（无图形界面）下会自动退回命令行交互，直接输入板卡名或芯片型号即可。

### 2. 指定参数直接启动（免交互）

如果已经知道目标板卡和接口，可以把参数一次性传入，服务会立刻监听并等待 GDB 连入：

```sh
# 先查看内置支持的板卡及默认接口
probex-gdbserver --list-devices

# 直接启动监听（以 HPM6E00EVK 为例）
probex-gdbserver --device hpm6e00evk --probe any --transport jtag --clock-hz 1000000
```

- 也可以直接传一个顶部声明了 `probex-target:` 的 `.hpscript` 初始化脚本（`--script board.hpscript`），服务端会自动按脚本里的目标配置启动。
- **按需占用探针**：默认监听 `127.0.0.1:3333`。服务端启动时仅完成参数校验与端口绑定，**等到 GDB 客户端真正连入时才会去打开 USB 探针和目标芯片**，调试结束后断开即可释放。

### PSoC 6 Cortex-M4

构建时启用 `cortex-m` feature，再选择内置的 PSoC 6 Cortex-M4 档案。GDB `load` 经 CM0+ 的 ROM 服务写入主 Flash，完成后停住 Cortex-M4，可在同一个会话继续调试。

```sh
probex-gdbserver --probe "$PROBEX_SERIAL" --device CY8C624ABZI-S2D44 \
  --vendor 'Infineon (Cypress)' --processor Cortex-M4 --ap 2 \
  --transport swd --clock-hz 30000000
```

用支持 Arm 的 GDB 连接后，执行 `set mem inaccessible-by-default off` 可访问 Flash 内存映射之外的 SRAM。

Cortex-M 服务在继续运行后立即检查一次停核状态，若仍在运行则按约 2 ms 的间隔轮询。

在 CY8C624ABZI-S2D44 的 DAP + IOSS 双 TAP 链上，将上例的 `--transport swd` 换成 `--transport arm-jtag --bypass-ir-bits 18` 即可使用 JTAG 下载。选择 M0+ 时改用 `--processor CM0+ --ap 1`。下载器在编程复位后仍通过 JTAG 连接。连接前须保证 P6.4/5 已复用为 SWJ。若正常启动的应用将这两个引脚改为 UART，需先通过 SWD 恢复复用才能再次连接 JTAG。

---

## 命令行参数参考

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--device <名称>`（别名 `--board`） | 无 | 指定目标板卡名或无歧义芯片型号 |
| `--list-probes` | — | 列出 USB 句柄和序列号，不附加靶核 |
| `--probe-info` | — | 按 `--probe` 输出 JSON 能力、WCH 档位和推荐频率后退出。连接后用 `monitor info` 查看实际频率、芯片 ID 和频率表。 |
| `--non-interactive` | 关闭 | 缺少目标配置时直接报错，避免 IDE 启动时弹出选择器 |
| `--list-devices` | — | 列出所有支持的板卡及其默认调试接口后退出 |
| `--daemon` | `auto` | `auto`, `required`, `off`, [Linux 套接字](../../docs/Linux-Daemon.zh-CN.md) |
| `--probe <标识>` | `any` | 探针 USB 序列号、`BUS:ADDR` 句柄，或 `any`（仅接一台探针时自动匹配） |
| `--transport <接口>` | 按板卡默认 | 调试接口：RISC-V/WCH 支持 `jtag`、`cjtag`、`wch-sdi`、`wch-rvswd`（及完整别名 `jtag4_wire`、`cjtag2_wire_oscan1`、`wch_sdi`、`wch_rvswd`）；Arm Cortex-M 支持 `swd`、`arm-jtag` |
| `--clock-hz <Hz>` | 按配置 | 十进制 Hz、`auto` 或 `0`。WCH 非零值须精确匹配支持档位。 |
| `--port <端口>` | `3333` | GDB 连接端口（常见 IDE 与 OpenOCD 默认端口） |
| `--bind <地址>` | `127.0.0.1` | 监听地址。**安全提示**：GDB RSP 协议本身没有身份鉴权，只有确认处于可信局域网且需要远程调试时再改为非回环地址 |
| `--hart <编号>` | `0` | RISC-V 默认操作的 Hart 编号（若同时传了 `--harts`，则必须包含在其中） |
| `--harts <列表>` | 板卡声明的全部 hart | RISC-V 以逗号分隔的多核 Hart 列表（例如 `0,1`；多核同时受控时会自动禁用共享内存软件断点，请改用硬件断点） |
| `--script <路径>` | 内置脚本 | 指定自定义 `.hpscript` 板级初始化脚本（与 `--no-script` 互斥） |
| `--no-script` | 关闭 | 禁用该开发板自带的内置初始化脚本 |
| `--bypass-ir-bits <N>` | 0 | 仅用于 Arm JTAG，指定额外 BYPASS TAP 的 IR 长度（0–28 位）。PSoC 6 的 DAP + IOSS 双 TAP 链填 18。 |
| `--ap <编号>` | 按器件档案 | Cortex-M 目标的 MEM-AP 编号（多核芯片用于选择内核，不可与 `--harts` 混用） |
| `--processor <名称>` | 无 | 多核 Cortex-M 芯片中指定目标内核名称（不可与 `--harts` 混用） |
| `--vendor <名称>` | 无 | 当内置 Cortex-M 目录中出现重名型号时用于限定厂商 |
| `--dfp <路径>` | 无 | 为 Cortex-M 芯片指定本地 CMSIS 设备支持包（`.pack` / `.pdsc`） |
| `--flash-base <地址>` | 按器件默认 | 按十六进制起始地址（带 `0x`）选择 Cortex-M Flash Bank（与 `--no-flash` 互斥） |
| `--no-flash` | 默认不启用此选项 | 禁用 RISC-V 或 Cortex-M 的内置 Flash 编程 |

> 想知道当前探针到底支持哪些时钟档位，可以先跑一条 `probex-cli --probe any probe-info` 查看实时上报的能力列表。

---

## 连接 GDB 并烧录调试

在另一终端用对应架构的 GDB 打开你的 ELF 文件，连上服务端即可正常读写、烧录和断点调试：

```gdb
riscv64-unknown-elf-gdb build/demo.elf
(gdb) target remote 127.0.0.1:3333
(gdb) monitor status
(gdb) load
(gdb) info registers
(gdb) break main
(gdb) continue
```

- 在支持内置 Flash 烧录的开发板上，直接在 GDB 里执行 `load` 就会擦除涉及扇区并写入固件。

---

## RISC-V 停机回包

直连 USB、只有一个事件订阅者且没有 `AfterHalt` 钩子时，GDBServer 会请求 RV32 停机寄存器。对支持该能力的 JTAG 和 cJTAG 探针，运行时按 hart 判断。`WAIT_STOP_SNAPSHOT` 观察当前选中的 RV32 hart。切核先用 `SELECT_HART`，回包已包含运行状态。all-stop 模式仍会上报命中的 hart 并停住其他 hart。在支持快照的会话中，常规继续运行成功后立即检查一次停机状态。后续轮询间隔为 2 ms，实际延迟还包括调度和线传输时间。

快照 PC 与停机事件一致时，RSP 的 `T` 回包按目标描述中的编号附带可用的 `sp`、`ra`、`s0`、`a0` 和 `a1`。显式 `p` 和 `g` 请求仍实时读寄存器。通过守护进程转发的事件和启用了 `AfterHalt` 钩子的会话保留普通停机回包。

支持此扩展的客户端可以在 RV32 全停状态下发送 `Hg2` 选中 hart 1，收到 `OK` 后再发 `qProbeXContext:2`。线程号用十六进制表示，等于 hart 编号加一。回包以 `thread:2;` 开头，随后是一次批读取得的 `pc, ra, sp, s0, a0, a1`，每项为 4 字节小端序，共 48 个十六进制字符。线程号与当前选择不符时返回 `E01`，不会读取另一颗核。

## Arm Cortex-M 模式

探针同时宣告原生安装和移除能力时，`Z0`、`Z1` 使用 FPB，`Z2`、`Z3`、`Z4` 分别请求 DWT 写、读和访问观察点。范围按字节计，长度须为目标支持的二次幂且地址自然对齐。清除或断连时按令牌移除点位。旧探针保留 FPB 直写路径，观察点返回不支持。监控复位成功后旧句柄失效。目标不支持该点位类型时返回空 RSP 包，清理失败仍会报错。

继续运行或单步后，若能唯一确认命中了当前会话的 DWT 比较器，服务器返回 `T05watch`、`T05rwatch` 或 `T05awatch` 和观察范围的起始地址。证据缺失或有歧义时返回 `S05`。服务器在 `vFlashDone` 开始编程前释放自有点位，加载后需重新安装。

传入 `--transport swd` 或 `--transport arm-jtag` 即可进入 Arm Cortex-M 调试模式：

```sh
# 列出支持的 Cortex-M 型号（可带 --dfp 附加本地 CMSIS 包）
probex-gdbserver --transport swd --list-devices

# 直接启动监听（以 STM32F030C6 为例）
probex-gdbserver --transport swd --device STM32F030C6 --probe any --clock-hz 1000000
```

在另一终端使用 `arm-none-eabi-gdb` 连接：

```gdb
arm-none-eabi-gdb build/app.elf
(gdb) target remote 127.0.0.1:3333
(gdb) load
(gdb) monitor status
(gdb) break main
(gdb) continue
```

- 多核 Cortex-M 芯片请通过 `--ap` 或 `--processor` 选择单个目标核（不要使用 RISC-V 的 `--harts`）；需要指定特定 Flash Bank 时传入 `--flash-base 0x...`，只需附着调试不烧录时可加 `--no-flash`。

---

## `monitor` 扩展命令

在 GDB 中输入以下命令控制目标复位或查看服务状态（命令**区分大小写**，仅支持以下 7 条固定指令）：

| 命令 | 作用 |
|---|---|
| `monitor reset halt` | 复位目标核并在重启后的第一条指令处停机，方便重新调试 |
| `monitor reset run` | 复位目标并直接全速放行运行 |
| `monitor reset init` | 执行当前板级 `.hpscript` 里配置的初始化序列 |
| `monitor reset <方案名>` | 执行板卡档案或脚本里声明的具名复位方案 |
| `monitor status` | 查看当前目标状态，以及最近一次停机的详细原因 |
| `monitor info` | 查看当前连接的探针型号、固件版本、会话状态与接口速率 |
| `monitor last-error` | 原样打印最近一次失败的完整错误信息，排错必看 |

---

## 板级初始化脚本（`.hpscript`）

像 `HPM6E00EVK` 这类带有特殊复位或时钟初始化需求的板卡，服务端默认会自动加载内置且经过验证的初始化脚本：

- 如需替换成自己的初始化步骤，传 `--script my_board.hpscript`；
- 如果不想在连接或复位时跑任何默认序列，加 `--no-script` 即可完全跳过；
- 脚本语法、生命周期回调以及在文件头用 `probex-target:` 声明设备的方式，详见 [板级初始化脚本使用指南](../probex-script/board/scripts/README.zh-CN.md)（[English](../probex-script/board/scripts/README.md)）。

---

## 常见问题排查

- **连接时提示 USB 忙 / 被占用**：检查是不是同时开着 ProbeX Desktop、`probex-cli` 或 `probex-mcp` 占住了同一台探针；先退出或释放另一端的连接。
- **`load` 烧录或读写报错、看不懂原因**：在 GDB 里立刻输入 `monitor last-error`，服务端会把底层完整的拒绝或失败原因打出来。
- **多核芯片下软件断点失效**：同时指定了 `--harts` 多个 Hart 时，服务端会主动关闭共享内存软件断点以防互相干扰，改用 `hbreak` 硬件断点即可。
