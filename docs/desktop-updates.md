# 桌面版更新发布

桌面版使用 [Tauri Updater](https://v2.tauri.app/plugin/updater/) 检查 GitHub Releases 的 `latest.json`。只有带更新公钥的构建会联网。WebUI、本地默认构建和普通手动构建不会检查更新。用户需要能够直接访问 GitHub Release 附件。

## 首次发布前

1. 在可信机器上运行 `npm run tauri -- signer generate -w ~/.tauri/probex-insight.key`，设置密码并妥善备份密钥。已有更新密钥时继续使用原密钥。不要将私钥或密码提交到仓库。
2. 在 GitHub 仓库 Settings → Secrets and variables → Actions 中配置以下值。

| 类型 | 名称 | 值 |
| --- | --- | --- |
| Variable | `TAURI_SIGNING_PUBLIC_KEY` | `.key.pub` 文件内容 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | `.key` 文件内容 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码，无密码时留空 |

3. 使用递增的正式版标签，从 `v0.3.0` 开始，例如下一次补丁发布使用 `v0.3.1`。工作流从标签读取版本号，构建时写入桌面配置，开启更新包签名。各平台完成上传后，发布任务检查安装包、签名中的版本和密钥 ID，生成一份清单，再公开草稿。缺少签名配置或产物时发布会失败。

> 注：仓库内的 `package.json`、`src-tauri/Cargo.toml` 和 `src-tauri/tauri.conf.json` 保留基础版本号（如 `0.3.0`），仅在正式标签发布时由 `scripts/desktop-release.mjs configure` 覆写 `tauri.conf.json`，因此本地源码构建的“关于”对话框可能显示基础版本号。另外，手动触发的工作流 Artifact 上传列表不包含 `.rpm`，正式标签 Release 会同时构建并上传 `.deb`、`.AppImage` 与 `.rpm`。

## 验收

首次手动安装带公钥的版本。发布更高版本后，检查顶栏提示和“关于”中的下载按钮。Windows 使用原安装格式 MSI 或 NSIS，macOS 的 Intel 和 Apple Silicon 使用同一个 Universal 应用归档，Linux 按 AppImage、deb 或 rpm 匹配。Linux 系统包可能要求管理员授权。

下载后客户端验证安装包签名和签名绑定的版本，安装前再次验证。验证失败时保留当前版本。安装重启后，在“关于”中确认版本号并重新检查更新。若私钥丢失，已安装的客户端无法信任新密钥，用户需要手动安装包含新公钥的版本。
