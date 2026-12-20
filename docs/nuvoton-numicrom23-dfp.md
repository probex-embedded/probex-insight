# Nuvoton NuMicroM23 算法再分发审核

2026-12-20 · 第 04 批 · 目录编号 047

**177 条目标记录暂保留为外部 DFP，新增内置记录 0 条。** 在厂商发布材料中未找到覆盖候选 FLM 二进制的再分发授权。Desktop 可导入本地原包，WebUI 不增加这些目标。未执行真机擦写。

## 版本与许可证据

[Arm Keil 发布页](https://www.keil.arm.com/packs/numicrom23_dfp-nuvoton/boards/)列出 NuMicroM23_DFP 1.0.9。本次检查了 [OpenNuvoton 的固定版本原包](https://github.com/OpenNuvoton/cmsis-packs/blob/6018289b178f7b6ac7b1b01ce890738cd07e3d6e/Nuvoton_DFP/Nuvoton.NuMicroM23_DFP.1.0.9.pack)，本地文件与仓库中的 Git blob 一致。

| 核对项 | 结果 |
| --- | --- |
| 原包 SHA-256 | `aa955ea27f091a00e6a9a726fd3440931353c026b13b8265bb16d96fe8d02473` |
| PDSC SHA-256 | `a76186f8f72f574593e909d127b034aee9e7a29151e6a9d67281a7f637bd54f0` |
| PDSC 与原包 | 没有有效的 `license` 或 `licenseSets`，未找到整包授权文件 |
| [官方仓库](https://github.com/OpenNuvoton/cmsis-packs/tree/6018289b178f7b6ac7b1b01ce890738cd07e3d6e) | 根目录与 DFP 目录均未找到适用于 FLM 的授权文件 |
| 文件级声明 | 1,014 个文件含 Apache-2.0 SPDX 标记，全部在 `Device/` 下。`Flash/` 下的 70 份 FLM 未发现对应声明 |
| 其他来源 | 核对了相关 BSP 和 [Keil 支持包仓库](https://github.com/OpenNuvoton/keil_packs)，未找到授权相同候选二进制再分发的材料。[M2351 BSP 协议](https://github.com/OpenNuvoton/M2351BSP/blob/master/NUVOTON%20SOFTWARE%20LICENSE%20AGREEMENT.pdf)的许可对象定义为其软件包中的源程序，无法据此确认另一个 DFP 内的 FLM 获准分发 |

## 映射与纠错

全部记录均为 Cortex-M23、AP0。按设备和算法文件分别计数，共 197 个 APROM 选项，按 SHA-256 去重后为 30 个算法。197 个选项包括同址备选和不同地址视图，不能据此推算物理 Flash 容量。

| 设备分组 | 目标 | 每个目标的候选 | 合计 |
| --- | ---: | --- | ---: |
| M2351 | 6 | 主 APROM、普通非安全算法、MKROM 非安全算法 | 18 |
| M2354 | 8 | 主 APROM、非安全算法 | 16 |
| 其他 12 个系列 | 163 | 主 APROM | 163 |

- M2351 与 M2354 将 `0x10000000` 列为 IROM2，未填写 alias。两系列的设备头文件声明了相同的 NS_OFFSET。解析器在主窗口与非安全窗口等长、存在对应非安全算法且没有显式别名时，将非安全地址映射到从 `0x00000000` 开始的同一物理存储。
- `M2351_NS_MKROM.FLM` 的 FlashDevice 名称明确指出 Non-Secure。此前仅通过文件名末尾的 `_NS.FLM` 识别此类文件，遗漏了 6 条 MKROM 选项。现在这 6 条按非安全状态预检，覆盖基线清单中的旧分类。M2351 的两个非安全算法同址，须按名称明确选择。
- 主 APROM 的 177 个选项按 disabled 状态进行软件预检，另有 20 个选项按 non-secure 预检。未据此认定实际芯片的 TrustZone 配置、Secure 编程权限或工作 RAM 可用性。LD、SP、DATA 等辅助算法未纳入本批候选。

## 回归与放行条件

默认回归验证未获准的设备仍只保留元数据，并用小型设备描述验证 MKROM 归属和别名边界。使用本地原包执行以下测试，可复核 177 条设备键、197 个选项的首尾各 4 字节写入规划、越界拒绝、非安全算法的错误状态拒绝以及同址歧义。测试不连接硬件。

```sh
export NUMICRO_M23_PACK=/absolute/path/to/Nuvoton.NuMicroM23_DFP.1.0.9.pack
cargo test --manifest-path src-tauri/vendor/probex-host-tools/Cargo.toml \
  -p probex-cortex --features bundled-catalog --lib numicro_m23 -- --ignored
```

已验证打包脚本拒绝该未批准原包，内置 ZIP 摘要不变，归档未包含原包 70 份 FLM 中任何一份的相同内容。

后续需取得覆盖指定 FLM 的授权，明确是否允许从 DFP 提取二进制并随 Desktop 安装包、WebUI Wasm 分发，以及适用的署名和第三方条款。可按获准的文件摘要分批放行。放行时需按目标、地址和算法名筛选，验证同址选择、访问状态和工作 RAM，补齐双端实测及代表型号真机验证。
