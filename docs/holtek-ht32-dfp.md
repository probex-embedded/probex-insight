# Holtek HT32 算法再分发审核

2026-12-20 · 第 03 批 · 目录编号 332

**结论为待授权，新增内置记录 0 条。** 已核对当前设备目录对应的 512 条记录，全部通过本地外部包的主 Flash 离线规划。尚未找到允许将两份 FLM 提取、打包并随 ProbeX Insight Desktop 和 WebUI 分发的条款。保持现有设备元数据及 Desktop 外部导入路径。WebUI 内置列表不增加这些设备。

## 算法与范围

| 原包中的文件 | 记录 | Flash 起点 | 核对结果 |
| --- | ---: | --- | --- |
| `ARM/Flash/HT32F.FLM` | 511 | `0x00000000` | 按各型号声明的主 Flash 长度限制写入 |
| `ARM/Flash/HT32F675xx_FLASH_V2.0.FLM` | 1 | `0x10000000` | 仅 HT32F67593_28LGA，1 MiB |

512 条中有 Cortex-M0+ 446 条、M3 56 条、M4 10 条，均使用 AP0。第一组 511 条同时声明了默认的 `HT32F_OPT.FLM`。它操作选项区，自动选择主 Flash 时必须排除。包中另外四份 MX25L 算法也不在本批范围内。Holtek 的其他四个包共 24 条记录另行评估。

## 许可依据

[Arm Keil 版本记录](https://www.keil.arm.com/packs/ht32_dfp-holtek/versions/)列出 [Holtek 1.0.81](https://www.holtek.com.tw/pack/Holtek.HT32_DFP.1.0.81.pack) 和 [1.0.82](https://www.holtek.com.tw/pack/Holtek.HT32_DFP.1.0.82.pack)。型号统计以 1.0.81 为准，1.0.82 仅用于复核许可与文件摘要。

- 两版 `Holtek.HT32_DFP.pdsc` 的 `license` 均位于 XML 注释内，没有生效的 `licenseSets`。未找到覆盖整包或 FLM 的独立许可文件。[CMSIS-Pack 规范](https://open-cmsis-pack.github.io/Open-CMSIS-Pack-Spec/main/html/pdsc_licenseSets_pg.html)允许整包和组件各自声明许可。头文件或启动代码中的授权没有明确涵盖这里的算法。
- `ARM/Flash/HT32/HT32.uvproj` 列出 HT32F 与 HT32F_OPT 构建目标。相邻的 `FlashDev.c` 与 `FlashPrg.c` 均有 Keil Software 2011 年版权及保留所有权利的声明。未找到允许第三方再分发对应二进制的条款。
- 未找到单独覆盖 HT32F675xx 算法的许可。两个版本中的七份 FLM 逐文件 SHA-256 相同，升级包版本未补足本批授权证据。

| 文件 | SHA-256 |
| --- | --- |
| Holtek.HT32_DFP.1.0.81.pack | `496130f9ef88722f8861191fee2da8d37d638f48f9e76a6fcb279b8bf69ac820` |
| Holtek.HT32_DFP.1.0.82.pack | `3cca7541c76a8139977f1c11a389589870773e4a381a197fd16f9978ca85c5c9` |
| HT32F.FLM | `53f80ba9f18e80f69f40d4fee94858376ddab44fdcc1de98821a9e8f48a9c56d` |
| HT32F675xx_FLASH_V2.0.FLM | `ffb689a66327be8e308e4d3c766c0a8f8b4d6cd45849686f0f9be748ebb42c47` |

## 验证和后续处理

普通回归检查 512 条记录保持无内置算法。外部包用例要求本地提供 1.0.81 原包，按厂商、型号、核心、处理器、AP 匹配每条记录，检查单一主区、首尾各 4 字节和越界拒绝。用例在规划阶段结束，无需硬件。

```sh
export HOLTEK_HT32_PACK=/absolute/path/to/Holtek.HT32_DFP.1.0.81.pack
cargo test --manifest-path src-tauri/vendor/probex-host-tools/Cargo.toml \
  -p probex-cortex --features bundled-catalog --lib holtek_ht32 -- --include-ignored
```

本次还验证了打包脚本拒绝两个未获批准的原包，内置 ZIP 摘要不变，归档内无上述七份 FLM 的相同内容。没有执行真机擦写。

后续需由 Holtek 或相关权利方明确授权两份主算法的独立提取、原样二进制再分发、随 Desktop 安装包和 WebUI Wasm 发布，以及适用的署名和第三方条款。可按文件分别放行。取得授权后，按摘要固定可发布文件，排除选项区及外部 Flash，更新许可副本、目录和回归预期，再进行双端选择测试及实板验证。
