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

这些检查**不解锁真实探针、不访问目标**，不能替代实板验证。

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
12. 启动内置 GDB 服务（默认 `127.0.0.1:3333`），用 GNU GDB 执行 `target remote`、`info registers`、`info threads`、单步/继续；确认 `vFlash` 不被支持且服务释放触发器。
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

- 分支/基线：`fix/review-defects-2026-12-17` @ `b0178bf`，另加本次新增的 `scripts/hil-hpm5100evk.ts` / `src-tauri/examples/probex_ob.rs`。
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

## 6. 已知限制

- 仓库当前可追溯的实板验证记录请见 [docs/targets.md](targets.md)；其余目录目标仅经过目录/配置/脚本化测试。
- 模拟器与测试夹具（`tests/fixtures/`）不能证明真实硬件行为。
- `insight_evaluate` 等活动核求值现在按选中核执行；保存帧求值仍只读取 RAM 快照。
