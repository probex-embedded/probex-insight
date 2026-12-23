# 实板验证指南与记录

本文档说明如何在真实 ProbeX 调试器与 HPMicro 目标板上复现回归，以及哪些检查可在无硬件环境（CI）中自动完成。仓库内不附带伪造的实板结果；只有实际执行并通过的项目才应记入 `docs/targets.md` 的验证状态。

---

## 1. 无硬件可自动完成的检查（CI）

```bash
npm ci
npm test
npm run lint
npm run build

cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

上述检查覆盖真实编译器产出的 DWARF4/5 压缩 ELF 夹具（`src-tauri/tests/fixtures/freertos6750`）、GDB RSP 会话回放（`src-tauri/tests/fixtures/gdb/gnu.rsp`）、TS/Rust 共享契约（`rv32-debug.json`）与协议/状态机单测。安装了 RISC-V 版 GNU GDB（`gdb-multiarch` 或 `RISCV_GDB`）时，还会运行：

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib \
  gdb_server::replay::live_gnu_gdb -- --ignored --exact
```

安装支持 ARM 的 `gdb-multiarch` 或用 `ARM_GDB` 指定可执行文件后，可运行 ARM 回放。GDB 通过本机 TCP 连接模拟目标。

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib \
  gdb_server::replay::live_arm_gnu_gdb -- --ignored --exact
```

这些检查**不解锁真实探针、不访问目标**，不能替代实板验证。

### 1.1 Cortex-M 无硬件验证范围（模型 / Mock HIL）

`cargo test` 与 `npm test` 覆盖以下 Cortex-M 行为，结果仅标记为**模型/Mock HIL 验证**：

- Rust `probex-cortex`：AP 安全视图映射与恢复（AHB/APB/APv2）、Secure Flash 归属与 TrustZone 双视图、DFP 动态算法序列与查询（多项并发/取消/超时/断开）、FLM/DFP 编程取消后状态还原、FPU/Helium 与 MSPLIM/PSPLIM 上下文恢复、M7 缓存维护调用、CPUID 身份（含 M42/STAR 系列）。
- 统一调试路径：`cortex_debug_arm`/桥接层的 Halt/Resume/Step/Reset-Halt、寄存器/内存、FPB 断点（含补丁前的 FPB remap 与 STM32F1 DMA 通道及恢复期时钟检查）、DWT 观察点、AP/核状态更新；高速 Arm JTAG 寄存器读取、单步恢复与基于内置器件 SRAM 范围表（`cortex-sram.jsonl`）的 WebUI/Desktop Live Watch 与 SignalWave 实时采样；GDB ARM 寄存器包、目标描述 XML、RTOS saved-thread 布局与恢复测试；ARM 回调/异常帧与完整栈回溯共享向量；MCP ARM 多点硬件目标/超时与事件验证。
- TS/Rust 协议向量一致（`tests/fixtures/arm-protocol-vectors.json`）、ARM 异常帧共享向量（`tests/fixtures/arm-unwind-vectors.json`）、Secure Fault/TrustZone 解码、SWO/ITM 与 Semihosting 解码、DFP 包管理与目标注册支持级别标记。

**上述结果不等同于实板通过**。真实 ProbeX 固件、真实 Cortex-M 板卡与厂商 DFP 包上的 SWO 硬件线采集、TrustZone 安全调试解锁与 Secure Flash 烧录仍需按第 3 节手工回归并在 `docs/targets.md` 记录为“已验证”。

### 1.2 ProbeX Lite 与 Cortex-M 单 DP、AP0 连接验证

将示例中的 `PXLITE-<serial>` 替换为探针完整序列号。第一条只检查探针、时钟和 VTref。后两条需要目标板已供电并接好相应接口。

```bash
npm run hil:cortex -- --probe PXLITE-<serial> --probe-only
npm run hil:cortex -- --probe PXLITE-<serial> --target stm32f103zet6 --link swd --clock 1000000
npm run hil:cortex -- --probe PXLITE-<serial> --target stm32f103zet6 --link jtag --clock 1000000
```

脚本默认选择 STM32F103ZET6 和 SWD。VTref 越界时会在连接前退出。连接后检查 SWD DPIDR 或 JTAG IDCODE、CPUID、非对齐读取、设备 ID、Flash 容量和运行状态。目标已暂停时额外核对 PC、SP 和 xPSR。脚本不会主动暂停、运行、复位或改写 RAM、Flash。

两端的调试接口列表均以探针实际支持的接口和时钟为准。设备未声明 JTAG 能力时，`Arm JTAG (?)` 允许手动选择，使用前请核实封装和板上引脚。指定 SWD TARGETSEL 后只允许 SWD。STM32F103 的边界扫描 TAP 使用 5 位旁路，PSoC 6 的 IOSS TAP 使用 18 位旁路。

## 2. 实板验证前预检

先关闭占用探针串口或 USB 接口的程序，然后运行只读预检脚本（不打开 USB 设备）：

```bash
npm run hil:preflight
# 或：node scripts/hil-preflight.mjs --json
# 暂未连接探针时只检查宿主环境：node scripts/hil-preflight.mjs --no-probe
```

脚本检查 Node/Rust 版本、工作树、Linux udev 规则、`/dev/serial/by-id/*HPMicro_ProbeX*`、GDB 可用性，以及可选的 `HPM_SDK_BASE` / `GNURISCV_TOOLCHAIN_PATH`。预检通过后再在图形桌面启动 Desktop（`npm run tauri:dev` 或安装包）。

### 自动 RAM 回归（HPM5100EVK + ProbeX OB）

准备 SDK 的 `hello_world` RAM ELF（如果 `build/hpm5100evk/ram/output/demo.elf` 不存在）：

```bash
cmake -S "$HPM_SDK_BASE/samples/hello_world" -B build/hpm5100evk/ram -G Ninja \
  -DBOARD=hpm5100evk -DHPM_BUILD_TYPE=ram -DCMAKE_BUILD_TYPE=Debug
cmake --build build/hpm5100evk/ram -j 4
```

然后运行无界面 RAM 回归（只写 RAM，不写 Flash，结束复位并恢复原启动）：

```bash
npm run hil:ob -- --probe PXOB-8B645F04
# 可选：--elf build/hpm5100evk/ram/output/demo.elf --clock 10000000 --no-build
```

脚本会先构建 `src-tauri/examples/probex_ob.rs` 的 stdio USB 适配器，然后验证：固件回报的调试时钟列表、按固件支持频率附着 JTAG、RAM 两段下载与独立 SBA 回读、`main` 硬件断点命中与 DCSR 原因、单步、DLM 492 字节（USB ZLP 边界）读写回读、x5 写入/恢复，以及结束时复位恢复运行。结果写入 `build/hil-hpm5100evk/<时间戳>/report.json`。该脚本不覆盖 Flash XPI、cJTAG、HPM6750 双核、UART/RTOS/SystemView、GDB 或 MCP UI 流程。

## 3. 手动实板回归清单

每轮只测试一个目标与一块板。记录表中必须写明探针型号与序列号、板卡、固件 ELF 来源、接口与时钟。

### 3.1 基础链路
1. 顶栏选择探针、目标（芯片或开发板）、接口（JTAG/cJTAG）；确认时钟列表来自固件回报，连接后核对实际时钟与连接状态。
2. 打开一份 RAM ELF，确认解析成功且顶层无错误提示。
3. 点击「下载并调试」下载到 RAM，确认停在 `main`；核对 PC、DCSR、通用寄存器与 ELF 符号一致。
4. 读取一段已初始化 RAM（8/16/32 位），写入一个字节并回读确认。

### 3.2 执行控制
5. 用 F11（指令/源码步入）、F10（步过）、Shift+F11（步出）各执行若干次；切换 Source / Mixed 视图确认行号与 PC 对应。
6. 设置一个硬件执行断点并 F5 命中；移除后确认触发器已释放。再设置一个数据观察点并触发写入。
7. 暂停、继续、复位（Reset）分别测试一次，确认状态机不进入 `uncertain` 且无需重连即可恢复。

### 3.3 观测
8. 在 Watch 中添加一个 RAM 标量，检查 Live 刷新与停机刷新；编辑标量后确认回读一致。
9. 打开 SignalWave，依次测试 100 Hz / 1 kHz / 2 kHz / 5 kHz（最高频率受目标/探针限制时记录实测值），确认 `gaps`/`late` 统计合理；测试纵向分轨与单信号分屏。
10. 目标固件提供 RTT 时，在 RTT 终端验证回显；启用 SystemView 的固件执行一次短期采集；RTOS 固件按 F6 暂停后检查任务列表与栈信息；导入 `.svd` 并读取一个寄存器。
11. 若目标为 HPM6750 双核并释放了 CPU1，先完成切核/单步/暂停检查，再断开并重连，确认 CPU1 恢复停驻且配置一致。

### 3.4 外部接口
12. 启动内置 GDB 服务（默认 `127.0.0.1:3333`），用 GNU GDB 执行 `target remote`、`info registers`、`info threads`、单步/继续；确认默认未勾选下载选项时 `vFlash` 被拒绝且服务退出时释放触发器（如需验证可选 HPM XPI `vFlash` 下载或 XPI 软件断点，按 [docs/gdb-vflash.md](gdb-vflash.md) 单独执行）。
13. 打开 MCP 服务（仅循环回执地址），调用 `insight_session` / `insight_capabilities` 检查只读能力；确认未授权时不提供单步/写观察点/重新下载工具；完成后关闭服务。
14. 若测试了 Flash XPI 烧录，必须先在可恢复板上备份受影响扇区并按目标文档准备恢复路径；默认 HIL 流程不烧写 Flash。

## 4. 结果记录模板

```text
日期：YYYY-MM-DD
提交：<git sha>
探针：<ProbeX OB / Lite / Plus>，序列号 <...>，固件版本 <...>
板卡/SoC：<例如 hpm5100evk / HPM5151xPEx>
ELF：<来源与 sha256>；是否带 DWARF：是/否
接口/时钟：<JTAG/cJTAG> @ <频率>
宿主：<OS、Desktop Release / WebUSB Production / dev>
结果：通过项 / 失败项（附现象与日志）
限制：未覆盖项（例如未测 Flash、未测双核切换）
```

通过后在 `docs/targets.md`「实板验证状态」中补充对应平台，并在 PR 描述中附带上面的摘要。不要在记录中提交令牌、私有固件或许可受限文件。

## 5. 已记录运行（2026-12-17）

- 分支/基线：`fix/review-defects-2026-12-17`（`b0178bf` 起，含本分支的 HIL/修复提交）。
- 探针：ProbeX OB `PXOB-8B645F04`，固件 `2.0.0`（git `e3073da3080ba3e91e58f99f76f2ed7359959628`）。
- 目标：HPM5100EVK / HPM5151xPEx，JTAG IDCODE `0x1000563d`，接口 JTAG @ 10 MHz。
- ELF：`build/hpm5100evk/ram/output/demo.elf`，SHA-256 `17e165b1f389aea4fe70fa5bbc6b274520f0cbb13c9ce19ca7d99c371fed45e6`。
- 结果：**6/6 通过**。
  - 固件回报 JTAG 频率 100 kHz–30 MHz；附着时钟 10 MHz。
  - RAM 段 `0x00000000`（56,456 B）与 `0x0000dc88`（1,712 B）下载并回读，入口 PC `0x00000000`，33 个寄存器。
  - `main` `0x00002c44` 断点命中（DCSR `0x40000683`），单步至 `0x00002c46`（DCSR `0x40000703`）。
  - DLM `0x0021fc00` 写入 492 B 并回读、字节写与 x5 写入均恢复。
  - 结束复位后目标运行原固件；未写入 Flash。
- 未覆盖：Flash XPI、cJTAG、HPM6750 双核、UART/RTOS/SystemView、GDB 与 MCP UI 流程。

### 5.1 可见 Desktop 真机回归（2026-12-17）

- 使用真实可见的 Tauri Desktop 窗口（`DISPLAY=:0`，1480×920，`visibilityState=visible`），经 `tauri-usb`/nusb 会话连接同一 ProbeX OB `PXOB-8B645F04` 与 HPM5100EVK；保存的 JTAG 偏好为 25 MHz，固件回报支持 100 kHz–30 MHz。
- 在真实 WebView 中加载 `demo.elf`，RAM 下载后停在 `main` `0x00002c44`（42 个寄存器，`flashProgress.stage=done`）；Rust `probex_evaluate`（显式传入目标内存表）与前端 `evaluateExpression('$sp')` 均返回 `ok`、`0x00208830`。
- 单步从 `0x00002c44` 到 `0x00002c46`；打开 Probe Bridge 与 Live Scope 面板后确认已移除的 ARM/FLM/阶跃激励控件不存在；随后复位并断开，进程正常退出。
- 方式说明：测试驱动运行在真实可见 WebView 内，通过应用控制器与真实 Tauri USB 会话执行并检查渲染后的 DOM；未使用系统文件选择器或鼠标级点击自动化。未写 Flash。

### 5.2 全功能实板回归（2026-12-17，除 HPM6750 双核外）

以下均在 ProbeX OB `PXOB-8B645F04` + HPM5100EVK 上执行并通过：

- **Headless 协议/外设回归 20/20**（`scripts/probex-ob.ts` 使用持续转发非请求帧的 stdio 适配器，支持流式采样与 SystemView）：
  - RAM HIL 6/6；Firmware 时钟发现、JTAG 10/25 MHz、RAM 下载、main 断点/单步、DLM ZLP 边界读写与 x5 恢复、复位（见 5.1 与 `hil:ob`）。
  - **cJTAG**：25 MHz 附着、IDCODE `0x1000563d`、33 个寄存器读取，切回 JTAG 25 MHz 成功。
  - **RTT**：`rtt.elf` 运行后收到 SEGGER banner，下行发送随机 token 经 RTT0 回显。
  - **硬件写观察点**：对 `scope_count` (`0x00200810`) 写入触发停机，DCSR `0x40000683`（trigger cause），清理观察点成功。
  - **SignalWave/J-Scope**：1 kHz 周期采样 40 帧/160 样本，方块通道 `±123`、计数递增、无断序，停止流后 `streaming=false`；**5 kHz** 采样 1,008 样本、实测 5,000 Hz、`gaps=0`、方块 `±123`、计数 `5→25`。
  - **Flash XPI + UART（8/8）**：1 MiB 两次读一致并落盘备份（`flash-before.bin`，SHA-256 `36b44a79…2b1`）；增量擦写 17 个 4 KiB 扇区并整片 1 MiB 比对；FLASH_XIP 入口 `0x80003000`、main `0x80005aec` 断点/单步通过；UART0 115200 8N1 `hello world` banner 与随机回显；NDM 复位后独立启动再次输出 banner；最后恢复受影响扇区并整片比对与原备份一致，复位回原启动。未保留任何 Flash 修改。
- **可见 Desktop 回归 21/21**：
  - 可见 Tauri 窗口（1480×920，`DISPLAY=:0`）、Tauri nusb 连接 OB（保存偏好 JTAG 25 MHz，固件支持列表校验）。
  - `demo.elf` RAM 下载停 main `0x2c44`（42 寄存器），Rust `probex_evaluate` 与前端 `evaluateExpression('$sp')` 返回 `0x00208830`。
  - 源码/DWARF：挂载 `hello_world.c` 与 `board.c`，源码视图/混合/反汇编切换；F10 源码步过 `0x2c44→0x2c48`，F11 步入 `0x2c48→0x3694 (board_init)`，Shift+F11 步出 `0x3694→0x2c4c`。
  - SVD：导入 `HPM5151_svd.xml`（63 外设 / 7264 寄存器），刷新 `SYSCTL.CLOCK_CPU[clk_top_cpu0]` 与直接 SBA 读取一致（`0x03010101`）。
  - 崩溃快照：导出 `.probex-dump`（约 11.8 KB，42 寄存器）并离线回放，退出复盘后目标不受影响。
  - RTT 界面终端：自动发现 `_SEGGER_RTT` (`0x0020083c`)，收到 banner，发送随机 token 收到回显。
  - SignalWave/Live Watch：加载动态固件后 1 kHz 采样 96 样本、`gaps=0`、`late=0`、`rate=1000`，`scope_square=±123`；Live Watch 独立刷新（`liveSequence=9`、`scope_count=50`）。
  - RTOS Awareness + SystemView：FreeRTOS（5 任务，267 事件）、ThreadX（9 任务，2269 事件）、µC/OS-III（6 任务，150 事件）、RT-Thread（7 任务，116 事件），全部 `lost=0`、`channel=1`，任务 PC/SP/保存现场完整。
  - GDB RSP：本地 `127.0.0.1:3333` 启动/停止，经原始 TCP RSP 验证 `qSupported`、`?`、`qC`、`g`、`m`、`Z1/z1`、`s`、`D`，`vFlashDone` 与非法 `M` 写返回 `E01`；另以真实 GNU GDB（`riscv-none-elf-gdb`）连接，`info registers pc sp`、`info threads`、`stepi`（`PC 0x2c46→0x2c48`）、`detach` 全部成功（服务共处理 65 个包）。
  - MCP（基础）：本机服务启动/停止；只读权限（15 个工具）不暴露 `insight_step/until/plan/monitor/download`；`insight_session`、`insight_capabilities`、`insight_snapshot(registers)`、`insight_evaluate('$sp')`、`insight_symbol('main')`、`insight_inspect(memory)` 均成功；控制权限（18 个工具）下 `insight_step` 改变 stopId，重复使用旧 stopId 被拒绝。
  - Watch 编辑 / 硬件执行断点：`scope_count` (`0x00200810`) `0x00000000 → 0x00001234 → 0x00000000`，Watch 显示与直接内存回读一致；通过控制器安装的硬件执行断点在 RV trigger 池中生效并在移除后释放。
  - Memory 视图：跳转 `0x00200810`，将字节改为 `ab`/`cd` 并直接回读一致；捕获 Diff 基准后编辑显示变更标记；导出 `.bin`（256 B）包含 `ab cd`；恢复原字节。
  - SignalWave UI：加载 `signal.elf` 并绘制 `scope_square`/`scope_count`；`normal` + 上升沿/下降沿 + `scope_square` 电平 `0` 触发显示 `Triggered`，`single` 单次触发、垂直分轨/叠加切换；导出 CSV（含 `timestamp_ms,cycle,irq_event,scope_square,scope_count`，148 行数据）与 IEEE 1364 VCD（574 B，`$timescale 1us`，含通道声明）。
  - Live Scope 首帧延迟观测与加固：在真实可见 WebView 中用独立诊断脚本以 Canvas 像素变化检测首次波形轨迹，`Scope & Trace` 视角、`Watch` 波形图标（`openWatchWaveform`）与 Live Scope「添加通道」三条入口在 1 kHz/5 kHz 下均为 **7–189 ms** 内出现可见波形（未复现“半天才显示”）。同时加固 `OscilloscopeCanvas`：容器初始尺寸为 0（例如面板在隐藏标签中挂载）时在下一帧 rAF 内主动重新测量，并监听窗口 `resize`，避免 ResizeObserver 未触发时画布一直空白；硬件回归再次确认触发/分轨/导出通过。
  - GDB RTOS 线程视图：加载 `fr.elf` 运行/暂停后发布 5 个 FreeRTOS 任务；真实 GNU GDB `info threads` 返回 5 个线程（`IDLE [Running]`、`task1/task2/Tmr Svc/task3 [Blocked]` 及 TCB 地址），`thread 2` 后 `info registers pc sp` 成功（`pc=0x00006038`、`sp=0x00201a00`），`detach` 成功。
  - MCP（扩展）：
    - 只读/控制：`insight_source(main)`、`insight_show(watch-locals)`、`insight_snapshot(stack/locals, stopId)`、`insight_plan`（源码步过至 `expectedPc=0x00002c48`，`completed=true`）、`insight_until(function board_init)`（`reached`）、`insight_compare` 基线与步进后 delta。
    - 硬件权限：`insight_watchpoint(scope_count)` 后 `insight_run_until(watchpoint)` 返回 `write_confirmed`；`insight_monitor(write scope_count, condition count, maxEvents=1)` 返回 1 个事件（`event_limit`）；`insight_health_monitor(exception_handler, counter=scope_count)` 在 1.2 s 超时后返回 `timeout` 与计数器结果。
    - RTOS/诊断：`fr.elf`（5 任务）上 `insight_rtos`（5 tasks）、`insight_fault`、`insight_diagnose`、`insight_stack_usage`（5 stacks）、`insight_batch` 全部成功。
    - RAM 重新下载审批：`pinRam()` 固定镜像 SHA-256 指纹后 `insight_capabilities` 列出 approved image；`insight_download` 与 `insight_restart`（control+ram 权限）均成功回到 `main 0x00002c44`。
  - Native UART 终端：在可见 Desktop 的 RTT/终端面板选择 `SERIAL`、`/dev/ttyACM4 · ProbeX OB` @115200，使用 `打开原生串口` 连接；运行 RAM `hello_world` 收到 `hello world`，发送随机 token 获得回显，断开后恢复按钮状态。
- **未覆盖/限制**：按本次范围不测试 HPM6750 双核（Hart 切换/CPU1 停驻释放）；本次测试未启用 `vFlash`，未验证 Flash 下载成功路径（[当前支持范围](gdb-vflash.md)）；Flash XPI 通过 headless 引擎与 UART 真机验证，未在可见 Desktop 中执行 UI 确认弹窗与烧录；保存帧求值仍只读取 RAM 快照；Pop-out 多窗口、工程配置导入导出与条件/日志断点 UI 流程本次未在真板复跑（由自动化单测覆盖）。

### 5.3 ProbeX Lite + STM32F103ZET6 全功能实板回归（2026-12-23）

- 分支：`dev/cortex-m-hil-fixes`（已 rebase 到 `origin/main` `e4bdd8e`，子模块 `probex-backend` `d9e3026`；含本次提交：`ba62ef7`、`45f94a1`、`499e455`、`8a7fe8b`、`adfd4c6`、`f19fee0`、`ff8cfb8`、`5a1598e`）。
- 探针：ProbeX Lite `PXLITE-2816AD38`，固件 `0.5.0`（git `379560af448cb7111604d32802c43fedded1f7a6`），VTref ≈ 3.35 V（范围 1.7–5.0 V）。
- 目标：STM32F103ZET6（DBGMCU ID `0x414`，512 KiB Flash / 64 KiB SRAM，CPUID `0x411fc231`）；SWD 1/10/30 MHz、JTAG 1/20 MHz；CH340 `/dev/ttyUSB0` ↔ USART1 115200 8N1。
- 固件与备份：测试镜像 `hil.elf`（RTT/UART 回显、UDF 故障注入、Semihosting、DWARF 结构体）与 FreeRTOS 10.4.6 `freertos.elf`（3 Worker + IDLE）；完整 Flash 备份 SHA-256 `b13223022d3b53090a5c794f299ee5df7e3e45dca9ccb5305f20995d965b9a90`，测试后全 512 KiB 逐字节恢复并运行原固件。
- **无界面引擎 15/15 通过**：探针/固件/频率表、SWD/JTAG 身份与时钟切换、STM32F1 FLM 烧录回读、Halt/寄存器/硬件断点/单步、RAM 非对齐 RMW、FPB/DWT 命中与恢复、RTT 双向、SignalWave（SWD 1 kHz 实测 ~993 Hz；JTAG 20 MHz 单区域 probe 10 kHz 实测 10000 Hz；双区域 5 kHz 请求主机回退约 3.1 kHz）、SVD 53 外设/722 寄存器、Semihosting、HardFault 解码。
- **原生 UART**：漫游窗口与无界面均验证 115200 收发及回显。
- **可见 Desktop 窗口（非无头）**：Attach/Release、ELF/DWARF 源码与反汇编、Flash 确认烧录并停在 main、F10/F11/Shift+F11、源码断点、硬件断点、条件/命中门控/非停机 Logpoint、Watch 添加/实时刷新/修改/类型切换、Memory 读写/Diff/导出 `.bin`、SVD 导入/刷新/快照导出、Live Scope 采样/触发/分轨/CSV+VCD 导出、RTT 终端与原生串口、UDF → Fault Inspector（HardFault Escalated / HFSR FORCED / CFSR UNDEFINSTR）、工程导出与 Cortex-M 工程导入。
- **Cortex-M 目录目标（STM32F103ZE）**：3/3 通过；`CortexFlashRun` 软件 Flash 断点补丁→命中→park→恢复整页一致并清理 journal；`bx lr` 指令 `displace` 返回下一 PC 并完成继续与再次命中。
- **硬件断点槽位耗尽后的 Flash 软件断点（STM32F103ZE）**：6 个 FPB 硬件槽全部占用后，第 7 个 Auto 断点自动回退为 Flash 软件断点。实板验证 `PUSH {r7}`、`POP {r7}` 与 `bx lr`：主机经 `plan_with_memory` 仿真内存读写并正确更新 SP/R7/PC，Flash 保持补丁状态、`continuePatched` 后原地再次命中；退出释放目标后 journal 清除、页面恢复、`FP_CTRL` 回到 `0x260`。
- **最终分支复跑（rebase 后 + 最新 `probex-backend d9e3026`）**：重建 WASM/Desktop/USB 适配器后，固定目标无界面 HIL 15/15、目录目标 3/3、可见 Desktop 烧录并停在 main、MCP `evaluate`/`step`、FreeRTOS 4 任务与 GNU GDB `info threads`/`stepi`（`PC 0x08000c78 → 0x08000c7a`）、7 个 Auto Flash 断点 PUSH/POP 单步与再次命中全部通过；测试后原固件 512 KiB 全量逐字节校验一致。
- **单元与构建回归**：`npm run lint` 通过，`npm test` 337/337，`cargo test --lib` 236 passed / 0 failed / 3 ignored，web-debug `wasm32` `cargo check` 通过。
- **FreeRTOS 实板**：无界面解析、可见 UI `RTOS Tasks` 与 MCP `insight_rtos` 均识别 4 任务（IDLE Running + WorkerA/B/C Blocked）；GNU `gdb-multiarch` `info threads` 返回 4 个任务线程。
- **MCP 工具流 20/20 通过**：完整模式 25 工具、只读模式 15 工具且控制工具被拒绝；`insight_session`/`capabilities`/`evaluate`/`inspect`/`source`/`symbol`/`snapshot`/`show`/`plan`/`step`/`run_until`/`watchpoint`/`monitor`/`health_monitor`/`compare`/`report`/`control` 及 RTOS/诊断工具均实板执行。
- **GDB RSP**：固定 STM32F103ZET6 档案启用 Desktop GDB Server 后，原始 RSP `qSupported/?/qC/g/m/D` 通过；真实 GNU GDB 连接后 `info registers`、`info threads`、`stepi` 正常（`PC 0x08000c7a → 0x08000bd8`），停止服务与断开后目标恢复。
- 本次发现并修复的 6 个通用缺陷见 [`cortex-m-issues.md`](cortex-m-issues.md) P3-40–P3-45：快照栈边界裁剪、固定 Cortex-M GDB 能力、Cortex-M 工程导入、GDB 租约期间线程 ID 保留、DWARF 表达式成员偏移解析，以及 Flash 软件断点 `PUSH/POP` 主机仿真步进。
- 限制/未覆盖：Cortex-M3 无 TrustZone/多核；固定档案 `supportsSwo=false`，仅验证解码链路；离线 `.probex-dump` 仅 HPM RV32；HPM XPI/SystemView 不适用；UI DWT 观察点槽位未单独点击（无界面 DWT 观察点及 MCP 写观察点/监测已通过）。

### 5.4 ProbeX Lite + Renesas R7KA8P1KF（EK-RA8P1）实板回归（2026-12-23/24）

- 分支/后端：`fix/cortex-scriptless-targets`（`85a38cd` + 本次提交），`probex-backend` `e3c87eb`（含 `b4f60fe` 通用修复与 `965244e` 按目标 Bank 绑定 FLM 栈，`R7KA8P1KF` Code MRAM 为 4096 B）。
- 探针：ProbeX Lite `PXLITE-2816AD38`，固件 `0.5.0`；目标：R7KA8P1KF（Cortex-M85，CPUID `0x411fd231`，CPU0/AP0，TrustZone disabled，Code MRAM 1 MiB @ `0x02000000`，SRAM @ `0x22000000`）；可见 Desktop（非无头）SWD 10 MHz。
- 测试固件：`build/ra8p1-hil/fw/hil.elf`（1596 B，向量表/Reset_Handler/main/RTT/变量/fault 注入，DWARF + 源码），烧录后停在 `main 0x02000464`。
- **Flash / 恢复**：内置 `ProbeX-RA8-Code-MRAM.FLM` 经可见 UI 烧录并校验成功；验证了保留原向量区的 16 B 测试镜像、1596 B HIL 固件与单扇区 32 KiB 恢复镜像，最终 1 MiB MRAM 与测试前备份逐字节一致（备份 SHA-256 `bc853ef2252722cb3004035639f4c59137f3afb5545d0442c9f9b5d02fbd238f`），原厂固件恢复运行且 `CCR=0x000f0201`（D/I cache 已开启）。
- **可见 UI 功能回归**：Attach/下载校验/停在 main；寄存器面板 38 个寄存器与 TrustZone 位域显示，R4 写入 `0x12345678` 并恢复；Step Over/Into/Out、源码断点命中 `worker`；Reset；Memory 读取 `0x22000010` 区、字节修改 `0x78→0xab→0x78`、Diff 基线与导出按钮；Watch 添加 `watch_u32/scope_square/state` 20 Hz 实时刷新并写入 `watch_u32=0x12345678`（十进制输入 305419896）；RTT 上行 `RA8P1 HIL READY`/`RA8P1 HIL` 与下行 token `RA8-ECHO-OK-77` 回显；Live Scope 3 通道 1 kHz 采样，实测 `Probe bursts · 3300 组 · 976 Hz · 断序 0 · 迟到 0`；UDF 故障注入后 Fault Inspector 解码 `HFSR=0x40000000 FORCED`、`CFSR=0x00010000 UNDEFINSTR`；MCP 完整/只读服务工具流 20/20 通过；GDB Server `127.0.0.1:3333` 连接 `gdb-multiarch`，完成寄存器/内存/线程/`stepi`（`0x0200058c→0x0200058e`）与 ELF 符号断点 `worker` 命中 `0x020003ca`。
- **修复项**：TrustZone-disabled core 选择 Secure AP view（`security_view_for_core`）；FLM 页缓冲/恢复前 cache clean-invalidate；RA8 Code MRAM Bank 绑定 4096 B 工作栈（不改全局默认栈）；`Registers & SVD` 内联位域条长寄存器名与数值重叠修复（`RightInspector.tsx`，截图 `d-ra8-reg-fixed.png`）。
- **已发现限制/待跟进**：
  - `Breakpoint policy = Software` 在 RA8P1 返回 `No Flashloader context save for Cortex-M85`（与既有 FLM 审计一致）；Auto/Hardware 断点正常。
  - 大镜像/跨多扇区连续烧录偶发 `ARM operation 0x04 failed ... IoFault`（Loader 已停在 trap，恢复阶段写工作 RAM 失败）；改为单扇区 32 KiB 烧录全部成功并完成 1 MiB 逐字节恢复。该现象待结合 `probex-firmware` dev 分支进一步定位。
  - `Peripherals (0)`：当前未提供 RA8P1 SVD；未执行 RA8P1 原生 UART、FreeRTOS/RTOS Tasks、SWO 捕获与 Semihosting 实板项（无对应测试固件/接线）；Fault Inspector 在本固件上显示异常栈帧 unavailable，仅硬件故障寄存器解码。

## 6. 已知限制

- 仓库当前可追溯的实板验证记录请见 [docs/targets.md](targets.md)；其余目录目标仅经过目录/配置/脚本化测试。
- 模拟器与测试夹具（`tests/fixtures/`）不能证明真实硬件行为。
- `insight_evaluate` 等活动核求值现在按选中核执行；保存帧求值仍只读取 RAM 快照。
