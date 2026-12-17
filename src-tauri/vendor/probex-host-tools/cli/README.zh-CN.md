# `probex-cli` 使用手册

[English](README.md) | [简体中文](README.zh-CN.md) · [← 返回上位机工具](../README.zh-CN.md)

`probex-cli` 是 ProbeX 的命令行工具，用来查看探针状态、连线调试 **RISC-V 与 Arm Cortex-M** 目标、读写内存和寄存器、烧录 Flash、做 RAM 测速、读取 SEGGER RTT、发送原始 JTAG 扫描，以及单独控制和测量探针上的 GPIO 引脚。

既可以在终端里交互式点选板卡后一条条敲命令，也可以带上连接参数直接嵌入自动化脚本或 CI 流程。

---

## 快速上手：两种使用方式

### 1. 交互模式（适合桌面手调）

接好探针并连上目标板后，在终端直接运行：

```sh
probex-cli
```

软件会按顺序完成连接准备，之后进入交互式 Shell：

1. **选择探针**：识别当前接入的 ProbeX 硬件，展示产品名、序列号和 USB 路径。只有一台探针时会自动选中；多台同时接在电脑上时，按提示编号或标识挑出连着目标板的那台（也可以启动时直接加 `--probe`）。
2. **选择目标设备**：默认会弹出图形化目标选择窗，直接按板卡名、芯片型号或系列搜索即可；目录以外的 RISC-V 芯片选 **Generic RISC-V**。在弹框里点 **Cancel** 或按 `Esc` 会直接退回命令行。
   - **纯终端环境**（无图形界面）下会自动切回终端输入：直接键入板卡名、芯片型号或 `generic` 即可，输入 `q` 返回命令行。
3. **选择接口与时钟**：在终端选定调试口（如 JTAG、cJTAG、WCH SDI / RVSWD）和目标频率后，就会进入保持连接的调试会话。

如果手里已经明确目标板卡，传入 `--device` 可以跳过搜索弹窗，例如：

```sh
probex-cli --device hpm5100evk
```

### 2. 非交互与脚本模式（适合自动化 / HIL / CI）

在自动化脚本当中，建议把连接参数和操作命令一次性写全，并加上 `--non-interactive` 关掉所有交互提示：

```sh
probex-cli --non-interactive --probe PXLITE-FB71D740 --device hpm5100evk \
  --transport jtag --clock-hz 1000000 --hart 0 regs
```

- `--probe` 建议优先填**完整 USB 序列号**，这样拔插或换 USB 口之后依然能自动重新定位；如果有两台设备恰好序列号相同，工具会列出冲突的 USB 句柄并拒绝连接，此时改用 `BUS:ADDR`（例如 `1:17`）精确指定即可。
- 用 `--clock-hz auto` 或 `0` 自动选频。WCH 依接口选择推荐档位。
- 一行里只跑单条命令时，命令执行完就会自动释放 USB 会话；如果想在**同一个会话里连续跑多条命令**（比如设完断点再继续运行、读取快照），把末尾的命令换成 `run commands.txt` 或通过管道传给 `shell`。

---

## 全局连接参数

以下全局选项可以放在子命令前面或后面：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--probe <标识>` | `any` | 指定探针：填完整 USB 序列号、`BUS:ADDR` 句柄，或 `any`（仅接一台探针时自动匹配） |
| `--device <名称>` | 无 | 预选目标板卡名或无歧义芯片型号（例如 `hpm5100evk`、`STM32F030C6`）；同时用于匹配 Flash 算法与配置 |
| `--transport <接口>` | 按目标选择 | 物理调试接口：RISC-V/WCH 支持 `jtag`、`cjtag`、`wch-sdi`、`wch-rvswd`（及完整别名 `jtag4_wire`、`cjtag2_wire_oscan1`、`wch_sdi`、`wch_rvswd`）；Arm Cortex-M 支持 `swd`、`arm-jtag` |
| `--clock-hz <Hz>` | 按配置 | 十进制 Hz、`auto` 或 `0`。WCH 非零值须精确匹配支持档位。 |
| `--hart <编号>` | `0` | RISC-V 多核目标中要调试的 Hart 编号（十进制） |
| `--ap <编号>` | 按芯片档案或 `0` | Arm Cortex-M 目标的 MEM-AP 编号（多核或特定 AP 场景使用） |
| `--bypass-ir-bits <位数>` | `0` | 配合 `--transport arm-jtag` 使用，指定置于 BYPASS 的下游 TAP 指令寄存器总位数 |
| `--processor <名称>` | 无 | 多核 Cortex-M 器件中的目标内核名称，或在未指定 `--device` 时作为 `core-info` 的型号提示（如 `Cortex-M42`） |
| `--vendor <名称>` | 无 | 当内置 Cortex-M 目录出现重名型号时指定厂商消除歧义 |
| `--dfp <路径>` | 无 | 指定本地 CMSIS 设备支持包（`.pack` / `.pdsc`），用于扩充 Cortex-M 支持或查询 |
| `--mode <模式>` | `direct` | 会话模式：`direct`（常规调试命令）或 `raw`（配合 `scan` 做原始 JTAG 移位） |
| `--non-interactive` | 关闭 | 禁用所有终端交互提示，适合脚本与无头环境调用 |
| `--daemon <模式>` | `auto` | `auto`、`required`、`off`，或显式指定 `probexd` Unix 套接字路径 |
| `--format <格式>` | `text` | `text`、`json` 或 `jsonl`，可放在子命令前后 |
| `--json` | 关闭 | 等价于 `--format json`；与显式 `--format` 同时使用会报冲突 |

---

## 机器可读输出

自动化脚本应使用 `--format json` 或 `--json`。开启后 `stdout` 只包含合法 JSON/JSONL，交互提示、进度和诊断信息全部写入 `stderr`。

```sh
probex-cli --non-interactive --format json devices
probex-cli core-info --json
probex-cli --non-interactive --format jsonl rtt read 0 --bytes 128
```

成功 JSON：

```json
{"schema_version":1,"ok":true,"command":"devices","data":{"output":"..."}}
```

失败时保持原有退出码契约：

```json
{"schema_version":1,"ok":false,"command":"read","error":{"code":"usage","exit_code":1,"message":"...","hint":null}}
```

`--format jsonl` 逐行输出事件，并以唯一的 `result` 事件收尾；失败则以唯一的 `error` 事件收尾。

### Daemon 选择

`--daemon auto|required|off|<路径>` 控制 `probexd` 发现策略。`auto` 不会自动拉起 Daemon；`required` 与显式路径失败时返回退出码 `2`，不会静默回退到 In-Process USB。
用 `probex-cli --daemon required sessions --json` 查看控制端和观察端数量。在 `status`、`read` 或 `regs` 上加 `--observe` 可加入已有兼容的 RISC-V 会话，不申请控制权。 [Linux](../docs/Linux-Daemon.zh-CN.md)

---

## 通过 ProbeX PLUS 调试 WCH

使用 `--device ch32x315 --transport wch-sdi` 时，交互时钟菜单只列出 PLUS 上报且通过 CH32X315 识别验证的参考频率，包括 5、6、7、8、9、10 MHz。可用 `--clock-hz 8000000` 直接选择 8 MHz。查询通用探针能力仍返回硬件提供的全部参考频率。

将 `PROBE` 设为 `probes` 列出的 PLUS 句柄。用 `probe-info` 查看两张完整频率表及推荐值。Auto 优先选 SDI 8 MHz 或 RVSWD 30 MHz。`connect` 返回 `data.clock_hz` 和 `data.wch`。RVSWD 固定 29 MHz 会报错，可选 25 或 30 MHz。

```sh
probex-cli --probe "$PROBE" --json probe-info
probex-cli --probe "$PROBE" --device ch32x315 --transport wch-rvswd --clock-hz auto --json connect
```

## 通过 HSLink Pro 调试 WCH

按 HSLink Pro 接线说明连接 CH32X315，将 `PROBEX_SERIAL` 设为探针的 USB 序列号。从 100 kHz 开始，可分别用两种接口读取 PC，确认连接。

```sh
probex-cli --probe "$PROBEX_SERIAL" --device ch32x315 --non-interactive \
  --transport wch-sdi --clock-hz 100000 regs pc
probex-cli --probe "$PROBEX_SERIAL" --device ch32x315 --non-interactive \
  --transport wch-rvswd --clock-hz 100000 regs pc
```

## Arm Cortex-M 调试与烧录

连接 Arm Cortex-M 目标时，将 `--transport` 设为 `swd`（或支持 JTAG 的型号使用 `arm-jtag`），支持以下命令：

```sh
# 探测 Cortex-M 核心架构、版本、MPU 与断点/观察点槽位
probex-cli --probe PXLITE-FB71D740 --transport swd --clock-hz 1000000 core-info
probex-cli --probe PXLITE-FB71D740 --transport swd --clock-hz 100000 --ap 1 core-info
probex-cli --probe PXLITE-FB71D740 --transport arm-jtag --bypass-ir-bits 18 --clock-hz 20000000 --ap 2 core-info

# 检查固件镜像与 Flash 分区几何（不实际擦写）
probex-cli --probe PXLITE-FB71D740 --transport swd --device STM32F030C6 flash app.hex --dry-run

# 烧录 ELF / HEX / BIN 并自动回读校验
probex-cli --probe PXLITE-FB71D740 --transport swd --device STM32F030C6 flash app.elf
```

- **支持的单次调试命令**：`status`、`halt`、`resume`、`step`、`regs`、`regs-write`、`read` 和 `write`（内存读写地址与字节长度需按 4 字节对齐），以及 `devices`（配合可选 `--dfp` 列出目录器件）。
- **硬件断点和观察点**：在 `shell` 或 `run` 中使用 `break <地址>`、`breaks` 和 `unbreak <地址>` 管理 FPB 硬件断点。用 `watch set <地址> --access read --length 4`、`watch list`、`watch clear <地址>` 和 `watch caps` 管理 DWT 观察点。观察范围的长度须为 2 的幂，起始地址按长度对齐。执行 `resume` 后可用 `wait-stop --timeout-ms 1000` 等待命中。`disconnect`、`quit`、输入结束或脚本报错时会清理本会话设置的点。
- **SEGGER RTT**：已知控制块地址时传 `--rtt-control-addr <十六进制地址>`。在 shell 或脚本中可用 `rtt scan <十六进制起始地址> <十进制长度>` 查找并记住地址。用 `rtt channels`、`rtt status 0`、`rtt read 0 --bytes 256` 和 `rtt write 0 <数据> --hex` 查看或读写通道。省略 `--hex` 即发送 UTF-8 文本。
- **`core-info` 核心能力探测**：返回所选 AP 对应核心的架构、版本、MPU 区域数以及硬件断点/观察点数量。其中 `*_slots` 表示硬件总槽位数，`*_slots_available` 表示当前空闲槽位，`null` 表示探针未能测出该项。注意读取 DWT 比较器配置可能会清除已锁存的匹配标志。若手头尚无设备配置档案，可传 `--processor Cortex-M42` 提供核心名提示，输出会保留实读 `CPUID` 并标明型号来自参数提示。
- 各内核的型号定义、寄存器可见性及读取限制，详见 [Cortex-M 核心能力参考](docs/cortex-m-core-info.md)。
- **烧录说明**：ELF 与 HEX 自动按镜像内地址烧录，原始 `.bin` 可用 `--base` 指定加载基址；多 Bank 器件可通过 `--flash-bank` 指定目标区域。Cortex-M 烧录在写后始终自动校验（不支持 `--no-verify`）。

---

## 常用命令详解

> **格式约定**：地址、寄存器值、字节串与扫描向量统一使用**十六进制**（`0x` 前缀可写可不写）；读取长度、单步步数、RTT 通道号、引脚编号、运行次数和时钟频率统一使用**十进制**。
>
> 在终端随时运行 `probex-cli help <命令>`，或在交互 Shell 内输入 `help`、`help <命令>`、`<命令> --help` 都可以查看具体帮助。

### 1. 探针诊断与目标连接

| 命令 | 说明 |
|---|---|
| `probes` | 列出本机当前识别到的 ProbeX 探针（产品名、序列号与 USB 句柄） |
| `probe-info` | 以 JSON 输出所选探针的身份信息、支持的调试接口与时钟列表、固件/硬件版本、调试口状态、VTref / IO 电压及 USB 诊断信息；支持在连接目标前或调试过程中查询。探针无法上报的字段会在 `query_errors` 中给出原因 |
| `devices` | 列出内置目录支持的开发板、芯片型号、Hart 数量与调试接口 |
| `connect` | 重新打开连接配置流程。若此前探针检查失败，重试时会保留你已选好的板卡作为默认项 |
| `status` | 查看当前调试会话与目标核运行/停机状态 |
| `disconnect` | 释放当前持有的目标调试会话，随后可重新 `connect` 切换目标 |

单独用另一终端看探针状态（无需连目标芯片）：

```sh
probex-cli --probe 1:17 probe-info
```

---

### 2. 寄存器与内存读写

```sh
# 读取默认寄存器快照：x0–x31（带 ABI 名称）、pc 与 mstatus
probex-cli --non-interactive --device hpm5100evk regs

# 只看指定寄存器（支持 ABI 名或架构名）
probex-cli --non-interactive --device hpm5100evk regs a0 pc x10

# 批量写入 RV32 寄存器（值为十六进制）
probex-cli --non-interactive --device hpm5100evk regs-write a0=0x12 pc=0x2000

# 读取 0x200000 起 16 字节内存
probex-cli --non-interactive --device hpm5100evk read 0x200000 16

# 按给定顺序写入字节（支持空白、冒号、逗号、连字符或下划线分隔，或连写）
probex-cli --non-interactive --device hpm5100evk write 0x200000 deadbeef
probex-cli --non-interactive --device hpm5100evk write 0x200000 "de:ad:be:ef"
```

---

### 3. 运行控制、停机快照、断点与观察点

| 命令 | 用法与说明 |
|---|---|
| `halt` | 暂停目标核运行 |
| `step [N]` | 单步执行 `N` 条指令（省略 `N` 默认单步 `1` 条） |
| `resume [--if-stop ID]` | 恢复目标运行；传入 `--if-stop <ID>` 时，仅当会话里最新记录的停机事件 ID 匹配时才放行，防止误恢复后续新触发的停机 |
| `stop-snapshot` | 读取本会话内记录到的最近一次停机事件信息及会话内 ID |
| `reset --kind <方式> [--halt]` | 复位目标；`<方式>` 支持 `ndm`（默认，整片除调试模块外复位）、`hart`、`tap`、`soft`，加上 `--halt` 可要求复位后直接停住等待调试 |
| `break <地址> [--hw]` | 设置断点（默认软件断点 `ebreak` 补丁；加 `--hw` 强制使用调试模块硬件触发器）。断点随会话存在，需配合 `shell` 或 `run` 保持到后续命令 |
| `unbreak <地址>` | 移除指定地址的断点 |
| `breaks` | 列出当前会话已设置的断点 |

#### CPU 数据观察点（Watchpoint）

CH32X315 通过 SDI 或 RVSWD 连接时，可用 `core-info --json` 查看 `data.hardware_triggers.wch_core`。仅当芯片 ID、`marchid`、`mimpid` 分别为 `0x31500010`、`0xDC68D866`、`0xDC688003` 时，ProbeX 按真机结果保留 4 个执行断点槽，并将数据观察点槽数报告为 0。该版本的读写触发位能回读，但实测访问 SRAM 未触发停机。其他版本沿用常规探测。

对于 `--device ch32v407vet6`，实测组合为 `0x46700010`、`0xDC68D876`、`0xDC688003`。4 个槽由执行断点与读、写、读写观察点共享。GDB 在用户态触发时会核对 PC、指令、访存地址和触发器归属，仅在能唯一匹配时报告观察点地址。

在 WCH SDI 或 RVSWD 上，用 `core-info --json` 查看 `probe_native_operations`。实测上述 CH32X315 和 CH32V407 版本在两条链路上对标准 Quick Access（`cmdtype=1`）均返回 `cmderr=2`。内存路径 `abstract` 使用 Access Memory（`cmdtype=2`）。

观察点同样绑定当前调试会话，建议在 `shell` 或 `run` 会话里搭配使用；**首次查询硬件比较器能力前请先停核（`halt`）**：

```text
halt
watch caps
watch set 0x20001000 --access write --length 4
watch set 0x20001000 --access access --length 4 --access-size 4 --value 0x12345678
watch list
watch clear 0x20001000
```

- `--access`：触发类型，支持 `read`、`write`（默认）或 `access`（读或写）。
- `--length`：监视地址范围长度（十进制字节数，默认 `1`）。
- `--access-size`：CPU 访问宽度限制（`0` 为不限，或指定 `1`、`2`、`4`、`8`，具体以芯片硬件支持为准）。
- `--value` / `--value-mask`：可选按数据值触发对比；传入 `--value` 但不传 `--value-mask` 时要求全 32 位精确匹配，`--value-mask` 用来屏蔽不关心的比特位。

---

### 4. Flash 烧录（`flash`）

对于 CH32V407VET6 和 CH32X315，选择 WCH SDI 或 RVSWD，并用 `flash app.bin --base <地址>` 指定代码 Flash 地址。写入会擦除涉及的扇区，默认回读校验。CH32V407VET6 的 `0x0007F000` 和 `0x0807F000` 对应同一位置。

`flash` 会根据 `--device`（或 `--board`）匹配的板卡/芯片配置，自动擦除镜像涉及的扇区并写入固件：

```sh
# RISC-V / HPMicro 目标（写入原始 .bin）
probex-cli --non-interactive --probe PXLITE-FB71D740 --device hpm5100evk \
  flash build/app.bin --base 0x80000000

# Arm Cortex-M 目标（直接支持 .elf / .hex / .bin）
probex-cli --probe PXLITE-FB71D740 --transport swd --device STM32F030C6 flash app.elf
```

- **镜像格式**：RISC-V HPM 目标目前仅接受**原始二进制镜像（`.bin`）**，需先从 `.elf` 转换；Cortex-M 目标（`--transport swd` / `arm-jtag`）原生支持 `.elf`、`.hex` 与 `.bin`（其中 ELF/HEX 自动沿用镜像地址）。
- `--base`：指定 `.bin` 的十六进制起始地址（RISC-V 默认 `0x80000000`）。
- `--flash-bank <地址>`（Cortex-M）：指定要写入的 Flash Bank 起始地址。
- `--dry-run`（Cortex-M）：仅解析并校验镜像与 Flash 几何区间是否匹配，不执行实际擦写。
- `--no-verify`（RISC-V）：跳过写后回读校验（默认会开启校验；Cortex-M 写后始终自动校验）。
- `--board <板卡名>`（RISC-V）：当命令行未传 `--device` 时，单独指定用于读取 Flash 配置的目标板名。

---

### 5. RAM 读写测速（`ram-speed`）

用于在真机上实测指定内存访问通道的实际读写带宽：

```sh
probex-cli --non-interactive --probe "$PROBEX_SERIAL" --device hpm5100evk \
  ram-speed "$SCRATCH_RAM_ADDR" 4096 --method sba --runs 3
```

- 必须指定 `--method`。选 `auto` 时与普通内存读写一样，由固件选择访问路径。也可指定探针和目标均支持的 `sba`、`progbuf` 或 `abstract`。
- WCH 的 `auto` 也可能使用程序缓冲区。测速时，`auto` 对齐访问 RAM 的宽度为 4 字节。如果探针未声明支持程序缓冲区按字访问，指定 `progbuf` 时会按 1 字节访问，这会影响吞吐率。
- **地址与长度限制**：地址必须按 4 字节对齐；长度范围 `256`–`65536` 字节且为 `4` 的倍数。
- `--runs`：每个方向重复测试轮数（`1`–`20`，默认 `1`）。
- **测试安全性**：测速前会暂停选中 Hart、备份原始 RAM，测试期间临时覆盖这段区域，最后自动还原并校验原有数据（校验失败会以非零退出码报错）；输出带宽（`B/s`）不包含备份与恢复时间。请务必填入预留的临时测试 RAM 区间。

---

<a id="primitive-read"></a>

### JTAG 与 cJTAG 调试原语批读 (`primitive-read`)

使用直连 USB。第一条命令读取调试模块及靶核状态。第二条命令要求选定的 RV32 靶核已暂停，命令不会自动暂停或恢复靶核。

```sh
probex-cli --daemon off --probe "$PROBEX_SERIAL" --device hpm5100evk --transport jtag --clock-hz 50000000 --json primitive-read dmstatus hart
probex-cli --daemon off --probe "$PROBEX_SERIAL" --device hpm5100evk --transport jtag --clock-hz 50000000 --json primitive-read dpc gpr16 --repeat 8
probex-cli --daemon off --probe "$PROBEX_SERIAL" --device hpm5100evk --transport cjtag --clock-hz 30000000 --json primitive-read dmstatus hart --repeat 8
```

支持 `dmcontrol`、`dmstatus`、`hart`、`dpc`、`dcsr` 和 `gpr16`。后面三项要求 RV32 靶核已暂停。`gpr16` 一次按 x0 到 x15 的顺序读取 16 个 32 位寄存器。`hart` 和普通靶核状态查询一样，可能确认待处理的复位事件。

`--repeat` 重复整个列表，总计最多 4096 条请求。各请求独立执行，按顺序返回，不能假定整个列表是同一时刻的快照。单个窗口内其余已提交的请求在某条请求失败后仍可能执行。JSON 的 `data.results` 保留全部结果。`elapsed_ns` 与 `requests_s` 统计批量交换，排除打开会话、前置检查及打印。一个 `gpr16` 计作一次请求。

---

### 32 位字周期采集（`periodic-dump`）

使用直连 USB 采集一个四字节对齐的 RISC-V RAM 地址。示例中的地址属于 HPM5100EVK 测试区域，请换成靶板可安全读取的 RAM。持续 500 kHz 需要支持该速率的探针固件和靶板。

```sh
probex-cli --daemon off --probe "$PROBEX_SERIAL" --transport jtag --clock-hz 50000000 \
  --format json periodic-dump 0x011b0080 --period-us 2 --samples 0 \
  --cancel-after 67000000 --output rx.bin
```

- `--samples 0` 只发送一次持续采集请求。按 Ctrl+C 取消，或用 `--cancel-after N` 在收到至少 N 点后请求取消。CLI 继续接收在途包并核对取消回执，所以最终有效点数可能更大。要精确采集 N 点，请改用 `--samples N` 并省略 `--cancel-after`。
- 命令只新建文件。64 个 USB IN 请求异步排队，独立写盘线程最多缓冲 1,024 个包。主机写入队列耗尽会取消采集并返回失败。探针溢出会保留有效前缀和 `0x0C` 错误回执并以非零状态退出。
- 二进制文件按接收顺序保留完整的 ProbeX 回复。每包有 8 字节 USB 协议头，成功的 `0x2D` 回复另含 20 字节采样头，每点为小端 u64 周期时间戳和 u32 数值。取消回执为 `0x16`。500 kHz 时文件约每秒增加 6.02 MB。
- `samples_per_second` 包含发出采集请求到最终回执的时间。`including_flush_ns` 另计入写盘线程排空和文件缓冲刷新。检查 `late_frames` 和采样时间戳来判断节拍。

---

### 6. SEGGER RTT 读取

在已经运行或连接好的会话内查看上行通道（`0`–`15`）状态与数据：

```sh
probex-cli --non-interactive --device hpm5100evk rtt status 0
probex-cli --non-interactive --device hpm5100evk rtt read 0 --bytes 128
```

- `--bytes` 默认 `256`，单次最多从对应上行通道消费指定字节数的缓存输出。

---

### 7. 原始 JTAG 与 cJTAG 扫描（`scan`、`scan-batch`）

需要脱离 RISC-V 调试协议、直接对 TAP 链路发 TMS/TDI 时序时，用 `--mode raw` 启动再执行 `scan`：

```sh
probex-cli --non-interactive --mode raw --transport jtag --clock-hz 10000000 scan 8 01 ff
```

- 格式：`scan <位数(1..64)> <TMS十六进制向量> <TDI十六进制向量>`
- 发送的 TMS/TDI 向量与返回的 TDO 均按**最低位先传（LSB-first）**解释。

`scan-batch` 将多个 `位数:TMS:TDI` 向量首尾相接。位数用十进制，合计最多 32,704 拍。TMS 和 TDI 用十六进制，高位补零。向量间不插入时钟、复位或对齐位。仅合并无须根据前一段 TDO 决定后续动作的扫描。

直连 cJTAG 时，每次打开 raw 会话会激活一次 OScan1，并使 TAP 进入 Idle。以下命令适用于单片 HPM5100，依次选择 BYPASS 并扫描 65 拍。

```sh
probex-cli --daemon off --probe "$PROBEX_SERIAL" --mode raw --transport cjtag --clock-hz 30000000 --json scan-batch 11:303:1f0 65:c000000000000001:12345678
```

JSON 的 `data.tdo` 按原向量顺序返回十六进制字符串。`elapsed_ns` 包含运行时调度、打包、USB 往返和探针执行，排除建连、OScan1 激活、结果拆分与打印。

---

### 8. 探针 GPIO / PIN 测量与控制

`gpio` 子命令直接在探针的独立控制通道上运行，**无需连接目标 MCU 的调试口**，定时动作由探针固件精确执行并在命令结束后自动释放引脚：

```sh
# 1. 查询当前探针支持哪些带编号的 GPIO 引脚实例
probex-cli gpio capabilities

# 2. 同时读取多个引脚电平（可重复传 --instance）
probex-cli gpio read --instance 0 --instance 1 --bias pull-up

# 3. 输出高电平定时脉冲 40 ms（支持 --open-drain 开漏输出），结束后自动释放
probex-cli gpio pulse --instance 0 --level 1 --duration-us 40000

# 4. 在 500 ms 窗口内捕获双边沿跳变事件（可选去抖时间）
probex-cli gpio capture --instance 1 --edge both --duration-us 500000 --debounce-us 50
```

所有 `gpio` 子命令均以 JSON 输出各引脚实例的编号、实际采样电平、探针时间戳（tick）及每步执行结果；如果探针拒绝或未完整执行某一步动作，工具仍会把详细结果打印出来，并以退出码 `3` 报错退出。

---

## RISC-V 停机上下文

在已设置断点的同一 `shell` 或 `run` 会话中执行

```text
resume
wait-stop --timeout-ms 3000 --context breakpoint --elf app.elf --max-frames 8
```

`halt`、`step`、`wait-stop` 和 `stop-snapshot` 均支持 `--context brief|fault|breakpoint`。前两种模式批量读取寄存器。断点模式通过 JTAG 或 cJTAG 等待已选中的 RV32 hart 停机时，可复用 DM 等待回包中的寄存器快照。切换 hart 需要单独选核。单独执行 `stop-snapshot` 查看已记录的事件。

`--elf` 隐含断点模式，使用匹配的 RV32 镜像定位源码并回溯调用栈。`--max-frames` 包含当前帧，可选 1–9，默认 8。回溯所需数据超出已采集的栈帧数据时停止。若停机或单步完成后采集上下文失败，请先检查停机状态，避免重复执行控制命令。

## 交互 Shell 与批量执行（`shell` / `run`）

当调试动作需要跨多条命令保持上下文（例如先 `halt`，再 `break` / `watch set`、`resume`，最后 `stop-snapshot`）时，推荐使用 `run` 执行命令文件，或通过标准输入喂给 `shell`：

```text
# demo.probex — 同一会话中设置硬件断点并单步观察
halt
break 0x80000400 --hw
resume
stop-snapshot
step 2
regs a0 pc
```

```sh
probex-cli --non-interactive --device hpm5100evk run demo.probex
```

- JSON / JSONL 模式不弹出交互提示。`probex-cli probes --json` 在 `data.probes` 中返回可供脚本使用的探针列表，并保留 `data.output`。
- 脚本使用 UTF-8，可带 BOM 和 CRLF。用双引号包住含空格或 `#` 的路径，反斜杠原样保留。引号外的 `#` 开始注释。
- **Shell 内建命令**：`help`、`help <命令>`、`disconnect`、`quit`、`exit` 或按 `Ctrl-D` 退出。
- **错误处理差异**：
  - 交互式终端中单条命令失败会打印错误并留在 Shell 里继续等你输入下一条；
  - `run <文件>` 与非交互模式下通过管道传入的 `shell` 遇到第一条失败命令就会立刻中止并带着对应退出码退出。

---

## 退出码与排错指南

面向脚本集成时，业务结果全部输出到 **stdout**，报错信息输出到 **stderr**，脚本可直接读取退出码区分故障类型：

| 退出码 | 含义 | 常见原因 |
|---|---|---|
| `0` | 成功 | 命令正常执行完成 |
| `1` | 参数或输入错误 | 非法地址/长度、参数缺失或格式不对 |
| `2` | 运行时通信失败或超时 | USB 通信超时或底层运行时通信中断 |
| `3` | 操作被拒绝 | 目标未停核、比较器资源不足、校验失败或引脚请求被硬件拒绝 |
| `4` | 探针或会话不可用 | 未找到探针、探针被其他软件占用或硬件序列号重复未区分 |

### 常见问题排查

- **提示 USB 接口忙 / 探针被占用**：检查后台是否正开着 ProbeX Desktop、另一个 `probex-cli`、`probex-gdbserver` 或 `probex-mcp` 会话，先释放占用再重试。
- **读取某个浮点寄存器或特定 CSR 报错**：说明当前目标核或调试口不支持按该名字直接访问，先运行不带参数的 `regs` 查看支持的默认快照，再点名读取已实现的寄存器。
- **`watch caps` 报错**：首次查询数据观察点比较器能力之前，需要先让目标核处于停机（`halt`）状态。
- **提示找到多个相同序列号的探针**：拔掉多余设备，或通过 `probex-cli probes` 查出对应句柄后用 `--probe BUS:ADDR` 精确指定。

### 严格 SWD 采样期间读取 RTT

使用 `rtt capture --address <字地址> --period-us <周期> --samples <点数> --channel <上行通道>`，
并指定 `--transport swd --clock-hz 30000000 --ap <AP> --rtt-control-addr <控制块地址>`。
支持并发的 FGPIO 固件可在同一会话中交错处理 33–100 µs 采样和 RTT 读取。
采样地址按 4 B 对齐，点数至少 405。超出并发周期范围返回 `BUSY`。
JSON 结果包含采样时序、原始 RTT 字节和采样终帧前收到的 RTT 字节数。
