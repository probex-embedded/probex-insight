# ProbeX Insight 文档中心

欢迎查阅 **ProbeX Insight** 文档。本目录按读者角色拆分为产品使用、AI 协同调试、目标芯片适配与系统架构四个板块。

## 快速导航

### 面向嵌入式开发者（使用与调试）

| 文档 | 内容说明 |
| --- | --- |
| [使用指南](user-guide.md) | 从连接调试器、加载 ELF 与 DWARF 源码、RAM/Flash 下载，到 Live Watch、SignalWave 波形、RTOS/SystemView、SVD 外设、RTT 终端、内置 GDB 服务与多屏弹窗的完整说明 |
| [AI 协同调试（MCP）指南](desktop-mcp.md) | 如何在 Desktop 中启用本机 Streamable HTTP MCP 服务、配置权限与审批镜像、使用活动时间线和 AI 调试调查记录，以及完整工具参考 |
| [支持的 SoC 与能力矩阵](targets.md) | HPMicro RISC-V 全系列 SoC（HPM5100 / HPM5300 / HPM5E00 / HPM6200 / HPM6300 / HPM6700/6400 / HPM6800 / HPM6E00 / HPM6P00 系列）与开发板、内存映射、连接后动态能力表，以及新增 SoC/开发板的移植步骤 |
| [实板验证指南与记录](hardware-verification.md) | 无硬件 CI 检查范围、只读预检查脚本、手动实板回归清单与结果记录模板 |

### 面向贡献者与架构师（原理与扩展）

| 文档 | 内容说明 |
| --- | --- |
| [系统架构总览](architecture.md) | 前端 Dockview/Zustand 与 Rust 原生引擎（`nusb`、`gimli`、GDB RSP、MCP）的分层架构、单一真相源数据表与安全边界 |
| [桌面调试命令的执行规则](debug-command-order.md) | Rust 调试状态机（`DebugEngine`）、命令流水线、PX01 增量快照、触发器仲裁、RISC-V 缓存一致性与多核控制权的完整工程契约 |
| [贡献指南](../CONTRIBUTING.md) | 本地开发环境、CI 校验清单、新增目标芯片流程与 PR 规范 |

### 许可声明

- [ProbeX 目录数据许可声明 (BSD-3-Clause)](PROBEX-SOLUTION-NOTICE.txt)
- [内置 XPI Flash 加载器许可声明 (BSD-3-Clause)](../public/loaders/LICENSE.txt)
