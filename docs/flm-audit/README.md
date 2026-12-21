# 内置 Flash 算法批量审核

当前可用调试路径覆盖 **1,004 / 6,814 条目标记录（14.73%）**。其中 209 条直接使用下载算法，791 条使用调试替代算法，4 条走 NVMC 直写。下表只对原始下载算法分类。

| 分类 | 代码摘要 | 算法指纹 | 目标记录 | Bank 绑定 |
|---|---:|---:|---:|---:|
| 可直接复用 (direct) | 6 | 6 | 209 | 209 |
| 需要额外保护或审核 (guard) | 43 | 43 | 964 | 970 |
| 需要替代算法 (replace) | 42 | 43 | 2,188 | 2,218 |
| 暂不支持 (unsupported) | 267 | 268 | 3,453 | 4,310 |
| 合计 | 358 | 360 | 6,814 | 7,707 |

同一组按表中从上到下首个适用分类计一次。目标按目录记录计，可能含同名核或封装。同一代码可有不同入口和页长。5 个指纹跨越多个分类，支持判定始终以具体 Bank 为准。

静态扫描 366 份代码（含调试专用代码）。Unicorn 采样覆盖 360/360 个下载指纹，共 444 种调用环境，其中 0 种跳过。入口调用 3,154 次，返回 2,463 次（含错误码），达到指令上限 409 次，异常或离开代码区 282 次。

Init 与 UnInit 配对成功返回 446 次。212 种调用环境在清理后仍有非零的模拟寄存器。模拟页没有真实外设语义，这些记录只用来定位需要核对的寄存器。

替代组中，791 条绑定已有调试专用算法。1,413 条命中看门狗配置写入规则（30 个指纹），14 条缺少 UnInit。后两类均需重新审查或提供替代实现。

## 各厂商覆盖

| 厂商 | 可烧录目标 | 可用调试目标 | 覆盖率 | 需保护 | 需替代 | 暂不支持 |
|---|---:|---:|---:|---:|---:|---:|
| STMicroelectronics | 3,606 | 864 | 23.96% | 545 | 2,174 | 814 |
| NXP | 1,224 | 0 | 0.00% | 0 | 10 | 1,214 |
| Silicon Labs | 646 | 0 | 0.00% | 0 | 0 | 646 |
| GigaDevice | 375 | 136 | 36.27% | 239 | 0 | 0 |
| Cypress | 222 | 0 | 0.00% | 0 | 0 | 222 |
| Microchip | 185 | 0 | 0.00% | 0 | 0 | 185 |
| NSING | 183 | 0 | 0.00% | 180 | 0 | 3 |
| Toshiba | 130 | 0 | 0.00% | 0 | 0 | 130 |
| Renesas | 85 | 0 | 0.00% | 0 | 0 | 85 |
| Texas Instruments | 71 | 0 | 0.00% | 0 | 0 | 71 |
| XHSC | 30 | 0 | 0.00% | 0 | 0 | 30 |
| Nordic Semiconductor | 20 | 4 | 20.00% | 0 | 0 | 20 |
| SONiX | 15 | 0 | 0.00% | 0 | 0 | 15 |
| AirM2M | 5 | 0 | 0.00% | 0 | 0 | 5 |
| Analog Devices (Maxim) | 5 | 0 | 0.00% | 0 | 4 | 1 |
| Maxim | 4 | 0 | 0.00% | 0 | 0 | 4 |
| WCH | 4 | 0 | 0.00% | 0 | 0 | 4 |
| Infineon (Cypress) | 2 | 0 | 0.00% | 0 | 0 | 2 |
| Analog Devices | 1 | 0 | 0.00% | 0 | 0 | 1 |
| Nuvoton | 1 | 0 | 0.00% | 0 | 0 | 1 |

调试覆盖包含替代算法及 NVMC 直写，后三列按原下载算法分类，不能与调试目标数相加。

## 优先复核的候选算法

按尚未覆盖的目标记录数排序。同一目标可能涉及多个算法，数量不可相加。

| 示例型号 | 算法指纹前缀 | 目标记录 | 主要检查项 |
|---|---|---:|---|
| STM32U535CBTx | `afe5e07f9fbf` | 162 | cleanup-residue, core-context, identity-controller-review, incomplete-sample, peripheral-write, privileged-instruction-review, script-setup |
| GD32F405RE | `9b15e1918c37` | 54 | core-context, identity-controller-review, incomplete-sample |
| STM32U375CGTx | `0399721e3e33` | 47 | core-context, identity-controller-review, incomplete-sample, peripheral-write, privileged-instruction-review, script-setup |
| STM32U356CETx | `afcffa483899` | 46 | core-context, identity-controller-review, incomplete-sample, peripheral-write, privileged-instruction-review, script-setup |
| STM32H723VEHx | `ce77c43d5e96` | 42 | core-context, identity-controller-review, incomplete-sample, script-setup |
| GD32F303CB | `0cf0d1ffb9f1` | 40 | core-context, identity-controller-review, incomplete-sample |
| STM32H742AGIx | `deb9ed9f6045` | 40 | cleanup-residue, core-context, identity-controller-review, incomplete-sample, peripheral-write, script-setup |
| STM32L552CCTx | `7185187bec5b` | 38 | cleanup-residue, core-context, identity-controller-review, incomplete-sample, peripheral-write, script-setup |
| STM32U335CCTx | `6142f889d0a4` | 37 | core-context, identity-controller-review, incomplete-sample, peripheral-write, privileged-instruction-review, script-setup |
| GD32F310C8 | `7c970696021c` | 36 | core-context, identity-controller-review, incomplete-sample |

[算法清单](algorithms.tsv) · [逐 Bank 清单](banks.tsv) · [候选描述与采样证据](candidates.json) · [方法、限制与复现步骤](../cortex-debug-flash.md#批量算法分析)
