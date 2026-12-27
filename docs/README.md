# ProbeX Insight 文档中心

欢迎查阅 **ProbeX Insight** 文档。本目录按读者角色拆分为产品使用、AI 协同调试、目标芯片适配与系统架构四个板块。

## 快速导航

### 面向嵌入式开发者（使用与调试）

| 文档 | 内容说明 |
| --- | --- |
| [使用指南](user-guide.md) | 从连接调试器、加载 ELF 与 DWARF 源码、RAM/Flash 下载，到 Live Watch、SignalWave 波形、RTOS/SystemView、SVD 外设、RTT 终端、内置 GDB 服务与多屏弹窗的完整说明 |
| [AI 协同调试（MCP）指南](desktop-mcp.md) | 如何在 Desktop 中启用本机 Streamable HTTP MCP 服务、配置权限与审批镜像、使用活动时间线和 AI 调试调查记录，以及完整工具参考 |
| [支持的 SoC 与能力矩阵](targets.md) | HPMicro RISC-V 全系列 SoC（HPM5100–HPM6P00）、内置 ARM Cortex-M 与 WCH RISC-V 入口、内存映射、双 XPI/多区域下载、连接后动态能力表与移植步骤 |
| [WCH RISC-V 目录与验证边界](wch-riscv.md) | WCH RISC-V 114 条查阅项与 106 条实验性调试/下载配置（SDI/RVSWD）、随包与本地 ISP 加载器构建及限制 |
| [Cortex-M 目录覆盖说明](cortex-catalog-coverage.md) | Cortex-M 内置 Flash 算法目录（7,193 条器件/处理器、8,086 个 Bank、543 款开发板）与多区域烧录说明 |
| [Cortex-M Flash 软件断点审核](cortex-debug-flash.md) | 专用调试路径（1,110 条）、通用 Flashloader 覆盖（6,034 条）与批量算法审核方法 |
| [GDB Flash 下载与 HPM XPI 断点](gdb-vflash.md) | 内置 GDB RSP `vFlash` 烧录（含双 XPI 与 HPM5E00 混合窗口）以及 HPM XPI 软件断点策略与恢复规则 |
| [WebUI 与 Desktop 对照验证](web-parity.md) | WebUI WASM 构建（`probex-debug.wasm` / `probex-cortex.wasm`）、本机只读快照桥与双端真机/窗口回归说明 |
| [桌面版更新发布](desktop-updates.md) | Tauri Updater 签名公钥、GitHub Release `latest.json` 清单发布与验收流程 |
| [实板验证指南与记录](hardware-verification.md) | 无硬件 CI 检查范围、只读预检查脚本、手动实板回归清单与结果记录模板 |

### 面向贡献者与架构师（原理与扩展）

| 文档 | 内容说明 |
| --- | --- |
| [系统架构总览](architecture.md) | 前端 Dockview/Zustand 与 Rust 原生引擎（`nusb`、`gimli`、GDB RSP、MCP）的分层架构、单一真相源数据表与安全边界 |
| [SWO 波特率与接口所有权](swo-baud.md) | 目标发送速率与探针接收能力、默认被动监听、目标配置权限和异常释放 |
| [桌面调试命令的执行规则](debug-command-order.md) | Rust 调试状态机（`DebugEngine`）、命令流水线、PX01 增量快照、触发器仲裁、RISC-V 缓存一致性与多核控制权的完整工程契约 |
| [Flashloader 地址与执行约束](flashloader-invariants.md) | 烧录路径的地址映射、擦除边界、安全校验与失败恢复不变量 |
| [Cortex-M 问题清单与修复状态](cortex-m-issues.md) | Cortex-M（P0–P4）已知问题、模型/Mock 验证证据与待实板项目 |
| [内置 Flash 算法批量审核](flm-audit/README.md) | 按代码摘要、指纹和厂商统计的内置下载算法分类与复核清单 |
| [贡献指南](../CONTRIBUTING.md) | 本地开发环境、CI 校验清单、新增目标芯片流程与 PR 规范 |

### 许可声明

- [ProbeX 目录数据许可声明 (BSD-3-Clause)](PROBEX-SOLUTION-NOTICE.txt)
- [内置 XPI Flash 加载器许可声明 (BSD-3-Clause)](../public/loaders/LICENSE.txt)
- [WCH ISP 加载器许可声明 (Apache-2.0)](../public/loaders/wch-isp-LICENSE.txt) · [来源说明](../public/loaders/wch-isp-NOTICE.txt)
- [Cortex-M 第 05 至 09 批算法许可及来源](../public/dfp-flash-NOTICE.txt)
