# WCH RISC-V 目录与验证边界

Desktop 和 WebUI 共用选型、调试和下载流程。下表列出已接入的实验性配置。尚未在 Insight 上做真机验证。

| 选型 | 核 | 允许写入的 Code Flash | 应用 RAM |
| --- | --- | --- | --- |
| CH32X315、CH32X305 | V3F | 480 KiB | 0x20000000 起 64 KiB |
| CH32V407 / V467（7 个料号） | V3V | 前 480 KiB | 0x20000400 起 135 KiB |
| CH32V003、CH641 | V2A | 16 KiB | 2 KiB |
| CH32V203 密度码 6 / 8 | V4B | 32 / 64 KiB | 10 / 20 KiB |
| CH32V203 密度码 B、CH32V208 | V4B / V4C | 前 128 KiB | 前 32 KiB |
| CH32V303/305/307/317 | V4F | 前 128 KiB | 前 32 KiB |
| CH32V002/004/005/006/007 | V2C | 16 / 32 / 62 KiB | 4 / 6 / 8 KiB |
| CH32L103、M103 | V4C | 64 KiB | 20 KiB |
| CH32X033、X035、CH643 | V4C | 62 KiB | 20 KiB |
| CH32M030C8/G8/K8 | V3B | 64 KiB | 12 KiB |
| CH32M007E8、G8 | V2C | 62 KiB | 8 KiB |
| CH32V103C8T6、R8T6 | V3A | 64 KiB | 20 KiB |
| CH32V203CCT6、V205 | V3B | 256 KiB | 32 KiB |
| CH32H415/416/417 | V3F | 0 起 64 KiB | 0x20100000 起 64 KiB |
| CH32H415/416/417 | V5F | 0x10000 起 128 KiB | 0x200a0000 起 128 KiB |
| CH571、573 | V3A | 192 / 448 KiB，需本地构建 | 0x20003800 起 18 KiB |
| CH584 | V3C | 448 KiB | 96 KiB |
| CH591 | V4C | 192 KiB | 26 KiB |
| CH569 | V3A | 448 KiB，需本地构建 | 16 KiB 主 RAM |
| CH570、572 | V3C | 240 KiB | 12 KiB |
| CH582、583 | V4A | 448 KiB | 32 KiB |
| CH586、CH587 | V3C | 前 448 KiB | 256 KiB |
| CH595、CH596 | V3C | 240 KiB | 32 KiB |
| CH585 | V3C | 448 KiB | 128 KiB |
| CH592 | V4C | 448 KiB | 26 KiB |

[逐项覆盖表](../catalog/wch/coverage.csv)中 106 条实验性记录可调试和下载 RAM，103 条随包提供 Flash 加载器，另 3 条需本地构建。未注明的 RAM 起点为 0x20000000。CH32M007K8/G8 组合目前只核验 G8 身份。

按选型器提供的 SDI 或 RVSWD 接线。点 **连接并暂停** 会初始化接口并暂停所选核。两种接口初始化都需要写调试配置，不支持无扰附加。探针必须在当前接线和模式下直接支持该链路。不会自动切换线制。ProbeX OB 未启用 WCH。

打开 ELF 后可直接点 **下载并调试**。也可在硬件面板选择 HEX 或指定基址的 BIN。Flash 确认框显示按实际擦除单位（128 B、256 B、1 KiB、2 KiB、4 KiB 或 8 KiB）扩展的范围。写入后校验并保持暂停，ELF 将 PC 设为入口。未自动复位、启动或运行到 main。暂未开放 GDB、数据观察点、Flash 软件断点、整片擦除和解除保护。

## 证据与限制

- [控制器档案](../catalog/wch/controllers.json)复用仓库内 ProbeX 的 WCH Code Flash 驱动及核身份记录。X315 和 V407 先比对 DMI 0x7f，再检查暂停回执、marchid 和 mimpid。下载前另读 0x1ffff704。仅凭通用 ID 无法确定封装或容量。
- [官方 EVT 文件清单](../catalog/wch/evt.json)锁定 105 个文件，包括第三方镜像中的 EVT。[解析结果](../catalog/wch/evt-facts.json)保留链接脚本默认窗口和控制器定义。示例的默认分区不能当作全系列的物理容量。[CH32X315、X305 应用手册](https://www.wch.cn/downloads/CH32X315RM_PDF.html)第 1.2.1 节和表 23-1 确认 480 KiB 用户区（0x08000000–0x08077FFF）。EVT 示例只使用前 192 KiB 零等待区，后 288 KiB 非零等待区同样可烧录。V407 取各分区共有的 480 KiB，跳过向量栈保留的首个 KiB。
- [半字编程档案](../catalog/wch/halfword.json)按 EVT 普通擦除单位和链接脚本分区交集生成。V103 的 DMI 标识为零时需暂停后读取 0x1ffff884。其他型号用 DBGMCU 的封装 ID 比对 DMI 0x7f，仅忽略修订位。暂停后读取 DPC，下载前要求内存 ID 与 DMI 完全相同。V2A 仅读 x0–x15。加载器使用 2 KiB RAM，其中代码、缓冲区和栈分别占 1024、512、512 字节。
- [缓冲页档案](../catalog/wch/buffered.json)使用快速页擦除。M030 每页 128 B，每次装载两个字，并执行 EVT 要求的同步操作。其余缓冲页每页 256 B，每次装载一个字。V2C 仅读 x0–x15。只有 EVT 标明 x 的修订位可以变化，CH643 和 M030 校验完整 ID。
- CH5xx 在 DMI 0x7f 返回零后暂停，再读取芯片 ID 和安全访问 ID。选错型号也可能暂停目标。CH592 和 CH584 共用 0x92，额外检查 [DMCPBR](https://github.com/cnlohr/ch32fun/blob/master/minichlink/minichlink.c)。CH569 只接受当前 EVT 标明的 CH569W 0x71。身份不符时不建立可写会话。
- CH5xx 仅接受从零开始的 Code ROM 窗口，拒绝 0x08000000 别名和启用重映射时的 Flash 下载。CH595、CH596 按 2 KiB 擦除，其余按 4 KiB 擦除。每次编程 256 B。CH569 的 ROMA 库自行处理物理偏移。仅使用主 RAM，未开放 RAMX。加载器借用首个 6 KiB，正常结束时恢复。
- 其他系列 Code Flash 接受零地址映射或 0x08000000 物理地址。禁止混用别名、跨介质或越界。每个变化的扇区先合并原数据，再擦除，按半字或对应的快速页编程并回读整个扇区。若执行结果未知，停止后续写入，不自动恢复或重试。
- 失败可能留下部分已修改的 Flash。加载器执行状态未知时，不能假定寄存器或 SRAM 已恢复。RAM 下载直接覆盖请求的范围。
- [双核档案](../catalog/wch/shared.json)只允许选定核的窗口。下载前检查另一核已暂停，再选回当前核并核对 MHARTID。不会替用户暂停另一核。Flash 还须核对控制器擦除模式。
- CH32H417/6/5 和 CH32V407/467 是系列入口，点击具体料号和内核后再连接。

## 补充核对

[补充档案](../catalog/wch/supplement.json)区分官方发布信息、控制器候选参数和可执行能力。运行 `python3 scripts/check-wch-supplement.py` 可联网复核版本和适用型号。从官网下载五个 EVT 包后，运行 `python3 scripts/wch-archives.py ~/Downloads` 校验[压缩包摘要和解析结果](../catalog/wch/archives.json)。

- [CH595EVT](https://www.wch.cn/downloads/CH595EVT_ZIP.html) 的 CH595SFR.h 定义 CH595、CH596 身份值 0x97 和 0x96。两者共用页锁存控制器。只开放程序区，不写 BootLoader。
- [CH587DS1](https://www.wch.cn/downloads/CH587DS1_PDF.html) 的选型表及 R8_SAFE_ACCESS_SIG 说明了容量和身份差异。CH586、CH587 都返回 0x89，分别要求 0x40001040 的位 7 为 0、1。部分封装只有 448 KiB，系列入口不采用 [CH587EVT](https://www.wch.cn/downloads/CH587EVT_ZIP.html) 的 960 KiB 示例上限。
- 以上两类控制器使用[项目内驱动](../scripts/wch-isp/internal.c)，仅在模拟环境验证。两端共用同一份二进制和下载规则。
- [CH32M006](https://www.wch.cn/products/CH32M006.html) 支持单线和双线，但关联的 CH32V006EVT 未列出其 DBGMCU 身份值。
- CH32V103EVT 2.9 和 CH32V20xEVT 2.52 列出 CH32V103C6T6、CH32V103C8U6、CH32V203C6U6。当前锁定源码没有这三个封装的独立身份值。
- CH564 必须区分 192 和 448 KiB 两种程序区。CH645 的 RAM 容量在官方选型表和社区档案中分别为 48 和 72 KiB，社区档案的两个器件 ID 均为零。两者均未开放。

## CH5xx 加载器

[构建脚本](../scripts/build-wch-isp.py)按锁定的 Git blob 校验官方输入，用 xPack RISC-V GCC 15.2.0 构建并核对镜像 SHA-256。[CH570](https://github.com/openwch/ch570) 使用 EVT 的 ROM 擦写函数和本项目的调用适配。[CH583](https://github.com/openwch/ch583)、[CH585](https://github.com/openwch/ch585)、[CH592](https://github.com/openwch/ch592) 链接各自的 ISP 库。四个仓库的 Apache-2.0 许可及修改说明随加载器提供，仅用于 WCH 芯片。

[CH569](https://github.com/openwch/ch569)、CH571 和 CH573 未找到明确的库再分发许可。默认仅将本地镜像输出到缓存。需要在自己的 WebUI 和 Desktop 中使用时，在构建应用前执行以下命令。不要分发包含本地镜像的构建产物。缺少镜像时仍可调试和下载 RAM。

```sh
python3 scripts/build-wch-isp.py /tmp/wch-evt /path/to/riscv-none-elf --local
```

不带 `--local` 构建后，设置 `WCH_LOCAL_ISP=/tmp/wch-evt/wch-ch569.bin` 可让 `npm test` 和 `python3 scripts/test-wch-loader.py` 包含本地镜像。Unicorn 模拟就绪状态并检查控制器命令、地址与数据，无法证明真机时序、保护状态或掉电恢复。

## 如何计数

[官方总览](https://special.wch.cn/zh_cn/RISCV_MCU_Index/)有 32 个产品标签。选型表分别来自[通用](https://www.wch.cn/products/productsCenter/mcuInterface?categoryId=70)、[无线](https://www.wch.cn/products/productsCenter/mcuInterface?categoryId=74)和[特色应用](https://www.wch.cn/products/productsCenter/mcuInterface?categoryId=75)。以选型表所属架构为准，不能从 CH 前缀判断内核。

| 来源 | 原始行 | 处理 |
| --- | ---: | --- |
| 通用 | 76 | 保留订货号和封装。CH32H415/416/417 的 5 个料号各列出 V5F、V3F 两个核 |
| 无线 | 18 | 4 个 CH32V208 料号与通用表重复，合并来源。其余 14 行按系列展示 |
| 特色应用 | 19 | 保留厂商的系列或组合名，不把封装列表与容量做笛卡尔积 |

共 109 个不同名称，展开已核实的异构核后有 114 个查阅项，其中 112 项有核标识，109 项关联了 EVT 示例。33 个系列或组合条目与具体料号可能重叠。总览的 CH569/5 原样保留为检索别名，缺少独立订货号证据。尚未完成所有系列的 EVT 和封装核对，不能据此统计全部量产料号。

[快照](../catalog/wch/sources.json)保存取数日期、表地址、原响应 SHA-256 和逐行事实。行内依次为名称、封装、Flash、RAM、产品页文件名。容量字段保留厂商标注，不用于推导可写范围。[补充资料](../catalog/wch/profiles.json)记录手册、官方内核说明及哈希。[逐条结果](../src/engine/wchCatalog.json)的 sources 对应表号，core 或 wire 为空表示缺证据。

## 自动化复现

- `python3 scripts/wch-evt.py /tmp/wch-evt --check` 从锁定的官方版本提取事实并校验 Git blob。已有完整缓存时无需联网。厂商库的构建和分发范围见上节。
- `python3 scripts/wch-catalog.py --check` 和 `python3 scripts/test-wch-catalog.py` 检查目录及冲突。核分类来自仓库内 [wch-cores.tsv](../src-tauri/vendor/probex-host-tools/crates/probex-cortex/wch-cores.tsv) 和有来源的覆盖表。仅在更新快照时使用 `--refresh`。
- `bash scripts/build-wch-loader.sh /path/to/riscv-none-elf` 使用 GCC 15.2.0 将快速驱动链接到 0x20000400，半字和缓冲页驱动链接到 0x20000000。使用 Unicorn 2.1.4 执行 `python3 scripts/test-wch-loader.py` 核对真实机器码和模拟寄存器。编译器更换后须核对镜像摘要。
- `npm test` 测试帧、模拟事务、确认和失联路径。`npm run test:web` 检查 Wasm 目录。在与 test:cortex 相同的隔离环境中运行 `node scripts/check-wch-targets.mjs` 检查 Chrome 和 Desktop 的实际选型与工具栏。未验证物理链路、电气时序、实际写保护或上电启动。
