# 参与贡献（Contributing Guide）

感谢你对 **ProbeX Insight** 的关注！无论是修复 Bug、完善文档、优化 UI 交互，还是新增芯片/开发板支持，都非常欢迎提交 Issue 与 Pull Request。

---

## 1. 开发环境准备

1. 安装 **Node.js 22.18+（22.x）或 24.11+** 与 **Rust 1.98.1**（含 `rustfmt` 与 `clippy`）。
2. 按 [README.md](README.md#方式二从源码构建运行) 安装所在操作系统的 Tauri v2 系统依赖。
3. 克隆仓库并安装依赖：
   ```bash
   npm ci
   ```

默认使用 npm 官方源和 crates.io。需要加速时，可在本机通过 `npm ci --registry=<可信镜像地址>` 临时指定 npm 源，或在用户级 `~/.cargo/config.toml` 中配置 Cargo 的 `[source.crates-io]` 和 `replace-with`。请仅使用可信镜像，保留锁文件中的官方源地址，勿提交个人配置。

---

## 2. 提交 PR 前的本地检查清单

`npm run lint` 先执行 TypeScript 7 的 `strict`、`noUncheckedIndexedAccess` 和 `noUnusedLocals` 检查，再用 ESLint 检查 JS、MJS、TS 和 TSX。编译检查显式使用 `typescript-native`（TypeScript 7）。`typescript-eslint` 使用兼容的 TypeScript 6 编译器 API，检查未处理的 Promise、异步回调误用和显式 `any`。访问外部输入时先处理缺失值，仅在长度、循环范围或协议结构已保证索引有效时使用非空断言。

所有 PR 均需通过与 [`.github/workflows/ci.yml`](.github/workflows/ci.yml) 一致的全部离线检查（无需连接实体硬件）：

```bash
# WCH 目录校验与前端严格检查、ESLint（零警告）、单元测试
python3 scripts/wch-catalog.py --check
python3 scripts/test-wch-catalog.py
npm test
npm run lint

# WebUI WASM 测试、构建与 web-cortex 检查
npm run test:web
npm run build:web
cargo fmt --manifest-path web-cortex/Cargo.toml -- --check
cargo clippy --manifest-path web-cortex/Cargo.toml --locked --target wasm32-unknown-unknown -- -D warnings

# Rust 格式、Clippy 严格模式（警告即错误）与单元测试
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

若本机安装了 `gdb-multiarch`（或已设置 `RISCV_GDB`），建议一并运行内置 GDB 回放单测：

```bash
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib gdb_server::replay::live_gnu_gdb -- --ignored --exact
```

如需进行实板回归，先运行 `npm run hil:preflight`（只读环境预检），再按 [实板验证指南](docs/hardware-verification.md) 执行并记录结果。

---

## 3. 代码与架构约定

- **UI 设计系统与双语**：新增组件请优先复用 [`src/ui/`](src/ui/index.ts) 原语（`Button`、`IconButton`、`Input`、`Select`、`Dialog`、`Badge`、`SegmentedControl`、`CompactControls`）与 Lucide 图标，避免引入裸样式表单或原始 Unicode 箭头；面向用户的文案请接入 `useWorkspaceText()`（[`src/i18n/workspace.ts`](src/i18n/workspace.ts)）保持中英双语一致。
- **状态与性能边界**：
  - 高频波形、覆盖率与 Trace 数据走 [`src/services/telemetryBus.ts`](src/services/telemetryBus.ts)，不要直接写入 Zustand 触发高频 React 重渲染；
  - 新增与主窗口联动的调试状态或交互操作时，请同步检查 [`src/services/windowSync.ts`](src/services/windowSync.ts) 与 [`src/controllers/popoutController.ts`](src/controllers/popoutController.ts)，保持多屏 Pop-out 窗口体验一致。
- **Rust 控制权与安全契约**：
  - 所有修改目标执行状态、触发器或控制权的新命令必须先遵循 [桌面调试命令的执行规则](docs/debug-command-order.md)，明确所属会话、允许状态、取消边界、成功证据与失败恢复策略；
  - 原生文件访问必须经由 [`src-tauri/src/workspace_files.rs`](src-tauri/src/workspace_files.rs) 的校验路径：手动选择使用不透明句柄，DWARF 自动读取校验源文件名、扩展名、隐藏路径段与 512 KiB 上限；
  - 芯片 RAM 区间、SBA 偏移与缓存策略统一维护在 [`src-tauri/src/hpm-catalog.json`](src-tauri/src/hpm-catalog.json)，由 [`src/engine/targetRegions.ts`](src/engine/targetRegions.ts) 与 `src-tauri/src/debug_session.rs` 共同读取，禁止在前端与 Rust 侧分别硬编码地址表。

---

## 4. 新增目标芯片或开发板

请参阅 [支持的 SoC、能力矩阵与目标移植指南](docs/targets.md#5-新增目标-soc--开发板移植指南)。新增支持前请完成实板验证，并同步更新支持范围与能力说明。

---

## 5. 提交 Pull Request

1. 保持单次 PR 聚焦单一目标（如“新增某芯片支持”、“修复某类 DWARF 表达式解析”或“改进某面板交互”）。
2. 在 PR 描述中清晰写明：**改动背景、核心方案、自动化测试结果**；如涉及实板验证，请注明所用调试器型号、开发板与关键回归命令。
3. 请勿提交临时构建产物（`build/`、`dist/`）或个人本地调试配置、令牌及证书文件。
