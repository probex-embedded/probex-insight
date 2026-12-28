# WebUI 与 Desktop 对照验证

## 构建

首次准备 Rust 目标后，构建带共享调试引擎的浏览器版本。

```sh
rustup target add wasm32-unknown-unknown
npm run build:web
npm run test:web
```

开发时使用 `npm run dev:web`。Web Worker 从同源加载 `probex-debug.wasm`，复用 Desktop 的 ELF32 索引、DWARF 行表、单步计划、栈回溯和局部变量恢复。浏览器端可通过「定位源码目录」挂载一次本地源码目录（File System Access API 或 `webkitdirectory` 回退）以按需自动加载 DWARF 源码并配合路径映射，也可手动点击 `+ 源码` 选择文件。停机状态下的 RV32 表达式使用快照中的寄存器和内存，不额外访问目标。缺失的内存、部分表达式和不支持的镜像会回退到 TypeScript。只有 Desktop 执行原生调试事务。普通 Vite 构建不会自行编译 Rust，若 public 中已有 WASM 文件会一同打包。加载成功后 ELF 按钮提示包含 Rust/WASM。修改共享 Rust 模块后需重新运行 build:web 或 dev:web。

在支持 RTT 双向 SBA 的 HPM 目标上，WebUSB 可从 ELF 的 `_SEGGER_RTT` 定位 SysView 通道。运行后在 Trace Timeline 开始或停止采集。浏览器串行读取二进制数据，保留最近 65536 条事件。完整文件归档使用桌面端。浏览器后台节流和目标环形缓冲区容量会影响采集。

WCH RISC-V 目标同样在 WebUI 与 Desktop 间共用选型、调试与下载流程（实验性），见 [WCH RISC-V 目录与验证边界](wch-riscv.md)。

## Cortex-M 内置算法

WebUI 打开器件选择器时按需加载同源的 `probex-cortex.wasm`。使用 `npm run dev:web` 或 `npm run build:web` 生成该文件。烧录需要安全上下文、WebUSB 授权和支持 WebAssembly JSPI 的浏览器。缺少 JSPI 时仍可查阅目录，烧录请求会在释放调试接口前停止。Desktop 直接使用原生 Rust 引擎。外部 DFP 文件的安装和烧录保留在 Desktop。

两端共用[选型和下载流程](targets.md#12-内置-cortex-m-烧录流程)。`npm run test:web` 检查发布版 Wasm 的 7,193 条记录以及错误 AP、算法、地址、取消等路径。Rust 单测按每个 Flash 区域和支持的安全状态生成写入计划。

`npm run test:cortex` 使用下方 Dockview 双端回归相同的独立环境、已构建的 `dist` 和 Desktop 二进制。保持探针断开。脚本核对多核选择、MKE14Z128VLH7 程序区与数据区的自动选择和重载恢复、外部 Flash 算法、TrustZone 选择和完整目录，再用 Chrome Worker 重放原生模拟探针的 GD32F303RC 和 STM32F407VG 烧录请求，逐次比较通道、操作码、载荷和超时。该测试不写入真实设备。

## 可选本机只读快照

在仓库根目录构建 WebUI 后运行以下命令。直接启动 Node 可避免 npm 日志干扰 MCP stdio。

```sh
node scripts/snapshot-bridge.mjs --gdb
```

进程只在 127.0.0.1 提供预览。用独立 Chrome 窗口打开 stderr 中的配对链接，确认共享后再连接 WebUSB。链接包含本次进程的配对信息，请勿转发。每 500 ms 发布一次已暂停的 RV32 寄存器和当前内存窗口的前 4096 字节。两秒未刷新后不再接受新的快照读取。关闭配对页面停止发布，退出进程关闭服务。普通 WebUI 页面不自动配对。

- 可选的 `--gdb` 打开随机本机端口。仅在信任本机其他用户时开启，端口不要求额外认证。暂停后用带 RV32 ELF 的 GDB 执行 `target remote 127.0.0.1:端口`。连接固定读取当时的快照，切换停点需 detach 后重新连接。允许读取寄存器和已发布内存，禁止写入、运行控制和 Flash。
- MCP 客户端使用 stdio 启动同一命令，工作目录设为仓库根目录。通过进程 stderr 获取配对链接。支持 `insight_session` 和 `insight_snapshot`。完整实时控制仍需 Desktop。

## HPM5100EVK 双端回归

使用 Node 22、Linux WebKitWebDriver 和单独的 Chrome 测试配置，避免覆盖日常工作区。测试会修改两个配置中的语言、板型、探针选择和 ELF，并向目标 RAM 下载固件。只连接指定的 OB，测试中不要操作目标。此脚本不会确认 Flash 写入。

1. 构建上述 WebUI，然后运行 `cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin probex-insight`。
2. 在独立配置目录下设置 `TAURI_WEBVIEW_AUTOMATION=true`，启动 `WebKitWebDriver --host=127.0.0.1 --port=17444`。另用 `python3 -m http.server 38121 --bind 127.0.0.1 -d dist` 提供 WebUI。
3. 用全新用户目录和 `--remote-debugging-port=38122` 启动 Chrome，打开 `http://127.0.0.1:38121/`，通过工具栏授权 ProbeX OB，保持断开。只在测试环境使用该调试端口。
4. 设置环境变量 `DESKTOP` 为上述二进制的绝对路径，`SERIAL` 为 OB 序列号，`SDK` 为 HPM SDK 绝对路径，`ELF` 为测试 RAM hello_world.elf。运行 `npm run hil:parity`。该固定样例要求 main、F10、F11、Shift+F11 分别为 0x2c44、0x2c48、0x3680、0x2c4c。脚本还会对照源码行、混合视图和实际引擎。若主动测试 TypeScript 回退，使用不包含 WASM 的构建并设置 `WEB_ENGINE=typescript`。
5. 使用 SystemView 固件时指定对应 ELF 和十六进制 main 地址，例如 `TRACE=1 PC=3358 npm run hil:parity`。对照两端事件是否持续增长，以及停机后任务列表中的名称。采样时间和事件总量可能不同。
6. 可选的 `XIP_CONFIRM=1` 模式使用 XIP ELF，比对两端确认框中的探针序列号和写入范围并取消。该模式只验证确认流程。结束后关闭测试进程。

## Dockview 双端窗口回归

`npm run test:layout` 在临时无头 Chrome 中测试中英文界面。它点击工具栏、侧栏、编辑器、寄存器、连接和采集面板的控件，对比切换前后的坐标和尺寸，并检查窄面板的布局。连接和采集状态由测试模拟，无需探针。默认使用 `google-chrome`，可以用 `CHROME` 指定 Chromium 可执行文件。

其中的内存面板测试也可以单独运行 `npm run test:memory`，验证 Flash 只读分页、失败重试、面板内错误提示和 MMIO 单次读取。

`npm run test:dockview` 不需要接板或加载 ELF。按上方步骤 1 至 3 启动 WebKitWebDriver、静态服务器和 Chrome，跳过 USB 授权。使用独立空白测试配置，保留一个工作台页面，设置 `DESKTOP` 指向当前构建的二进制文件。测试会切换为英文并修改布局。可用 `DRIVER`、`CDP` 和 `WEB_URL` 指定测试端口及回环地址。

在没有窗口管理器的 Xvfb 中，建议用 `--headless=new --disable-popup-blocking` 启动独立的 Chrome 测试实例。否则打开第一个子窗口后，即使主窗口已获得焦点，Chrome 仍可能暂停主窗口的动画帧，使 Dockview 无法激活下一个标签。Desktop 仍用 Xvfb 中的 WebKitWebDriver。

测试先在 Desktop 再在 WebUI 分离全部 13 类面板，确认原标签移出、独立窗口加载、回挂后只恢复一个标签。另测最大化和还原、多实例内存地址、直接关窗、同时收回两个窗口和存在分离面板时重载工作台。真实探针操作需另做 HIL 验证。

## Cortex-M 断点与端口寻址

连接时由设备描述和所选处理器决定调试端口。Worker 保存连接时的 Arm 实例，只向前端返回端口类型和逻辑编号。调试请求不能指定或覆盖物理基址。切核先清理原端口的断点，再断开和重新绑定。

| 会话 | 断点执行者 | 访问方式 |
| --- | --- | --- |
| Desktop 或已绑定 Worker 的 APv1 | 共享 Rust 断点模块 | 通过已选 AP 读写内存和寄存器 |
| Desktop 或已绑定 Worker 的 APv2 | 同一 Rust 断点模块 | 由后端通过设备描述解析的完整基址访问 |
| 未建立脚本会话的传统 WebUSB APv1 | 原有固件命令路径 | 按事务令牌查询结果和清理，保留旧固件兼容性 |

Cortex-M 断点模块只处理 FPB、受限的 SRAM 软件断点和带断点执行。安装、移除、清理、单步及继续执行使用同一个所有者。写入和恢复时核对比较器，发现其他调试器已改写槽位便报告冲突。寄存器更新结果不确定时阻止继续执行。缺少必要的扩展 DAP 能力时，APv2 连接失败，禁止截断地址或尝试 APSEL。

运行 `npm run test:web` 会用模拟传输调用实际 WASM，分别验证 APv1 和 APv2 的断点生命周期。`npm test` 覆盖 Worker 分派、旧固件回执和切核。Windows Rust 用例 `descriptor_routes_breakpoints_without_a_flash_bank_or_board_identity` 覆盖外部 DFP、非连续逻辑编号和高于 32 位的基址。浏览器使用内置目录，外部包安装由桌面端提供。
