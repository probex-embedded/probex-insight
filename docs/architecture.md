# ProbeX Insight 系统架构总览

烧录路径的地址映射、擦除边界与失败处理见 [Flashloader 的地址与执行约束](flashloader-invariants.md)。

ProbeX Insight 采用 **前后端职责严格分离** 的桌面架构：前端聚焦高密度、低抖动的专业仪器界面与布局编排；Rust 后端独占 USB 句柄、调试状态机、DWARF 解析、原生单步流水线、内置 GDB RSP 服务与 MCP 协议网关。

---

## 1. 整体分层架构

```mermaid
flowchart TB
  subgraph UI["WebView 前端层（React 19 + TypeScript + Tailwind v4）"]
    Dock["Dockview 可停靠工作台 · 4 视角 · 多屏 Pop-out (BroadcastChannel v4)"]
    Panels["专业仪器面板：Code/Disasm · Watch/Locals · SignalWave · RTOS/SystemView · SVD · Memory · RTT · MCP 活动条"]
    Stores["Zustand 分域状态（Debug / Firmware / Session / UI） + telemetryBus 高频通道"]
    Ctrl["业务控制器：debugExecution · probeSession · workspaceIo · mcpController · popoutController"]
  end

  subgraph Shared["单一真相源配置（Rust 与 TypeScript 直接共享）"]
    Catalog["src-tauri/src/hpm-catalog.json\n（HPMicro 全系列 SoC/开发板目录、RAM 区间 / 缓存属性 / XPI 参数）"]
    CortexAssets["probex-cortex 内置算法目录 & cortex-sram.jsonl\n（7,192 条 Cortex-M 器件/处理器、543 款开发板与 SRAM 范围）"]
    WchAssets["src/engine/wchCatalog.json & catalog/wch/\n（WCH RISC-V 114 条查阅项、106 条实验性档案与加载器清单）"]
  end

  subgraph Rust["Tauri v2 Rust 原生引擎（src-tauri/src）"]
    USB["ProbeX USB V2.0 会话（nusb / usb_bulk.rs）\n会话号单调分配 · USB 互斥仲裁"]
    Engine["DebugEngine 状态机 + DebugExecutor / cortex_engine\nPX01 二进制增量帧 · 写观察点单步退休 · Cortex-M 调试与烧录"]
    Image["DebugImage（object + gimli）\nDWARF4/5 行号 · CFI 栈回溯 · entry_value / piece 还原"]
    GDB["内置 GDB RSP Server（rsp.rs + gdb_threads.rs + gdb_server/）\n共享硬件触发器池 · RTOS 线程感知 · 可选 HPM vFlash 与断点策略"]
    MCP["内置 MCP Server（mcp.rs）\n本机 Streamable HTTP · Bearer 鉴权"]
    Files["WorkspaceFiles（不透明句柄 + DWARF 源码校验）\n文件名/扩展名/大小校验 · 稳定读写校验"]
    Updates["Tauri Updater（updates.rs）\n签名更新清单检查与下载"]
    UART["原生串口（serialport）"]
  end

  UI -->|"Tauri IPC / StepIpc 消息通道"| Rust
  Shared --> UI
  Shared --> Rust
  USB -->|"WinUSB / libusb Bulk 0x02/0x81"| HW["ProbeX 硬件调试器（OB / Lite / Plus）"]
  GDB <-->|"TCP 127.0.0.1:3333"| IDE["GNU GDB / VS Code"]
  MCP <-->|"127.0.0.1 HTTP Bearer"| AI["MCP AI 客户端"]
```

---

## 2. 核心设计原则

### 2.1 状态机与控制权归属 Rust

- **单一 USB 所有权**：每个已打开的 USB 句柄拥有唯一的 `DebugEngine` 与常驻 `debug-worker`，工作台、内置 GDB 服务与 AI MCP 请求全部通过同一套 Rust 状态机与命令序号（`CommandOrder`）串行仲裁，避免多客户端抢占接口或产生半切换态。
- **原生单步流水线与 PX01 增量交付**：已提交的指令批次、源码 F10/F11 行计划、条件断点跨过与写观察点单步退休均在 Rust 执行线程内闭环，不等待 WebView 动画帧或定时器；结果由独立发布线程编码为 **PX01 位图增量帧** 交付前端，最大限度压低单步到渲染帧的延迟。
- 完整的状态转换、取消边界、回执校验与恢复契约请参阅 [桌面调试命令的执行规则](debug-command-order.md)。

### 2.2 前端高频数据与渲染隔离

- **状态分域**：`src/stores/` 将状态拆分为 `useDebugStore`（执行态/寄存器/断点/观察值）、`useFirmwareStore`（ELF/DWARF/源码/SVD）、`useSessionStore`（调试器连接/能力/采流健康）与 `useUiStore`（主题/密度/弹窗/提示）。
- **零 React 抖动的高频通道**：65,536 组示波器环形缓存（`WaveformRingBuffer`）、指令覆盖率表与 SystemView 事件归档驻留在 [`src/services/telemetryBus.ts`](../src/services/telemetryBus.ts)，由 Canvas `requestAnimationFrame` 与分帧订阅器（`useFrameValue`）按需拉取，避免高速（最高 10 kHz 可选）采流阻塞 React 主树。
- **多屏双向同步**。[windowSync.ts](../src/services/windowSync.ts) 通过 BroadcastChannel 同步浏览器和 Tauri 窗口，按主窗口、工作区和分离实例区分消息。子窗口就绪后，[dockController.ts](../src/workbench/dockController.ts) 保存标签位置和面板状态。主窗口通过 [popoutController.ts](../src/controllers/popoutController.ts) 执行受支持的调试操作。

### 2.3 安全与防误操作边界

- **桌面内容安全策略**（[tauri.conf.json](../src-tauri/tauri.conf.json)）限制脚本来源，禁用嵌入框架、插件和表单提交。保留 Tauri IPC、ELF Worker、界面动态样式和用户配置的 WebSocket 调试桥连接。WebSocket 目标未限定主机。本机 MCP 仍只绑定回环地址。

- **原生文件访问边界**（`src-tauri/src/workspace_files.rs`）：用户通过原生对话框选中的文件以不透明数字句柄管理；DWARF 自动加载的源文件由前端传入路径，但 Rust 校验它与行表源文件名一致、拒绝隐藏路径段、仅允许 `.c/.cc/.cpp/.h/.hpp/.s/.rs` 等源码扩展名且单文件不超过 512 KiB；选中文件与源码均读前后双检文件大小与修改时间戳（`stable_read`），防止编译中途读入半成品。ELF 仅接受二进制 IPC 与原生选择器，不接受任意路径。
- **RISC-V 缓存一致性与 Fail-Closed**：未在 `hpm-catalog.json` 中标记为非缓存（`uncached`）且未由 ELF `.noncacheable*` 显式声明的 RAM 区域默认禁止后台 SBA 读取，停机统一经 Program Buffer 获取 CPU 视角真实值。
- **AI 调试权限分级隔离**（`src-tauri/src/mcp.rs`）：默认只读；单步、硬件运行、RAM 镜像重新下载（按完整 SHA-256 审批，永不允许 Flash 擦写或任意地址写入）均需用户在桌面端显式勾选；每次启动生成独立 Bearer Token，仅绑定 127.0.0.1，拒绝局域网启动参数和浏览器 `Origin` 请求。

---

## 3. 代码目录速览

```text
probex-insight/
├── src/
│   ├── ui/                  # 统一设计系统原语（Button / Input / Select / Dialog / CompactControls / VirtualList）
│   ├── workbench/           # Dockview 工作台宿主、视角预设、面板注册表与多屏 Popout 入口
│   ├── panels/              # 各 Dockview 面板容器包装层（WatchLocals / Memory / RTT / Scope / RTOS / Fault / Profiling）
│   ├── components/          # 仪器视图组件（CodeDisasm / WatchTable / WatchDetails / LocalObjectRow / TargetPicker / DesktopUpdates / Mcp / Investigation 等）
│   ├── controllers/         # 应用级业务控制器（调试执行 / 会话连接 / 工作区 IO / MCP 控制面 / Popout RPC / useDwarfSource）
│   ├── stores/              # Zustand 分域 Store
│   ├── services/            # telemetryBus 高频通道与 windowSync 多窗同步
│   ├── engine/              # 纯 TS 协议与解析引擎（ELF / DWARF / 反汇编 / SVD / FLM / WCH / pickerDirectory / browserSourceFs / RTOS / 能力解码）
│   ├── i18n/                # 中英双语词库与工作区文案钩子
│   └── theme/               # 5 套视觉主题与示波器联动配色
├── src-tauri/src/
│   ├── lib.rs               # Tauri v2 入口与全部 IPC 命令注册
│   ├── probex_usb.rs        # USB 会话管理、仲裁与命令排序
│   ├── usb_bulk.rs          # nusb Bulk 传输与 ZLP 处理
│   ├── debug_engine.rs      # 目标状态机（ARM / RV32 统一控制权）
│   ├── debug_executor.rs    # 原生单步流水线、写观察点单步退休与停机等待
│   ├── debug_session.rs     # 硬件触发器池、Live Watch 与共享内存策略
│   ├── debug_worker.rs      # 常驻 USB 执行线程与 PX01 增量编码发布
│   ├── cortex_engine.rs     # ARM Cortex-M 运行控制、FPB/DWT 断点与调试桥接
│   ├── cortex_lifecycle.rs  # Cortex-M 通用复位停核证据校验
│   ├── cortex_patch.rs      # Cortex-M Flash 软件断点事务与恢复
│   ├── cortex_security.rs   # TrustZone 安全态与 AP 视图映射
│   ├── cortex_program.rs    # ARM Cortex-M 内置目录与外部 DFP 多区域 Flash 烧录
│   ├── thumb_step.rs        # Cortex-M 16/32 位 Thumb 断点跨越指令规划
│   ├── hpm_step.rs          # HPM RV32 / XAndes 断点跨越指令规划
│   ├── debug_image/         # Rust ELF + DWARF4/5 解析、CFI 回溯、entry_value 与 piece 求值
│   ├── gdb_server/          # 内置 GDB RSP 服务（vflash / hpm_vflash / cortex_points / hpm_points / replay）
│   ├── trace.rs             # SystemView CSV 事件归档
│   ├── updates.rs           # Tauri Updater 签名检查、下载与安装
│   ├── mcp.rs               # 本机 Streamable HTTP MCP 服务与协议/权限校验
│   ├── hpm6750.rs           # HPM6750 CPU1 ROM 校验唤醒与无损停驻恢复
│   ├── workspace_files.rs   # 原生文件选择、磁盘变更监控与安全 DWARF 源码加载
│   └── hpm-catalog.json     # 前后端共享 HPMicro 全系列 RAM / 缓存属性 / XPI 参数与开发板目录
├── catalog/wch/             # WCH RISC-V 来源快照、覆盖清单与 ISP 摘要档案
├── web-debug/               # 编译为 probex-debug.wasm，供 WebUI 复用 Rust ELF/DWARF/单步/回溯
├── web-cortex/              # 编译为 probex-cortex.wasm，供 WebUI 复用 Cortex-M 目录与烧录规划
├── tests/                   # TypeScript 核心引擎、协议与工作台单元测试
├── scripts/                 # 图标生成、目录同步、WASM 构建与 HIL 回归脚本
└── docs/                    # 产品文档与架构规范
```

## 4. 模块边界与回归约束

- `src/engine/probexClient.ts` 保留调试会话的对外接口。
  - `session/requestQueue.ts` 分配标签、匹配响应、处理超时和断连。`session/sessionState.ts` 管理发现、配置和会话生命周期。
  - `session/riscvDebug.ts` 处理寄存器、内存、触发器和原生停机采集。`session/targetControl.ts` 处理源码单步和步出。
  - `session/capture.ts` 管理周期采样及流帧，`session/rtt.ts` 解析 RTT 环形缓冲区并读写 SystemView 通道。
  - `transport/` 分别实现 WebUSB、WebSocket 和 Tauri USB，接口与会话类型集中在 `probeTypes.ts`。`probexProtocol.ts` 统一导出 `protocol/` 下的帧格式、控制命令、架构协议和模板。
- 桌面 GDB 接受 `RISCV_RV32` 与 `ARM_CORTEX_M`（ARM 路径通过 `ap`/`clock_hz` 选择 CoreSight MEM-AP 与时钟，使用核心寄存器批处理、内存读写、FPB/DWT 断点观察点与 DHCSR/DFSR 控制）。Cortex-M 工作台控制、内存、寄存器、断点与编程统一经 Rust `probex-cortex` 引擎与状态机；通用协议层保留 CoreSight 编解码和虚拟设备兼容逻辑，生产客户端在连接和发送帧时执行目标能力校验。
- `tests/fixtures/` 包含 MCU 模拟器、合成 RTOS 事件和虚拟探针。应用导入该目录时 Vite 会报错。测试固件需要模拟时使用 `VirtualSession`，验证目标限制时使用生产客户端。
- `mcpController.ts` 管理本机服务生命周期与请求调度，`mcpActions.ts` 执行命令，`mcpState.ts` 定义状态和接口。LAN 继续禁用。
- 浏览器中的行表、调试信息和 CFI 解析共用 `dwarfReader.ts`。桌面端使用 gimli。`tests/engine.test.ts` 和 `src-tauri/src/debug_image/freertos.rs` 读取同一份 `Os-dwarf4.elf` 和 `src-tauri/tests/fixtures/rv32-debug.json`，核对源码位置、调用者栈指针、返回地址及直接变量位置。复合表达式不能只取第一个操作作为直接位置。
