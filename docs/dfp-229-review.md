# Cortex-M 优先队列再分发审核与内置结果

2026-12-20 · dev/add-cortexm-support · 第 05 至 08 批

**229 个包、3,084 条目标记录中，已内置 1,514 条，暂缓 1,570 条。** 84 个包的本轮目标全部内置，5 个包仅放行部分目标，140 个包全部暂缓。内置总数从 5,300 增至 6,814，占 16,878 条 Cortex-M 目标记录的 40.4%。当前共有 7,707 个可选 Flash 区域，仍有 10,064 条记录缺少内置算法。此前搁置的 Holtek 332 和 Nuvoton 047 没有纳入本轮。

[逐包清单](dfp-229-packs.csv)列出版本、来源、摘要和处理理由。[目标对照表](../scripts/dfp-review/targets.tsv)以厂商、型号、核心、处理器和 AP 定位记录，最后三列为横线的条目暂缓。[算法来源表](../scripts/dfp-review/loaders.tsv)中 id 是目标包编号，source 是实际提供二进制的包编号或已内置的 NXP 资源。编号按三位文本读取。

## 发布批次

| 批次 | 目标包 | 增加记录 | 内置累计 | 本批处理 |
| --- | ---: | ---: | ---: | --- |
| 05 | 17 | 433 | 5,733 | Keil EFM32、EFR32、EZR32，7 份算法 |
| 06 | 42 | 867 | 6,600 | NXP、Cypress、Microchip、Toshiba、TI 等，156 份算法，其中 9 份已存在 |
| 07 | 29 | 213 | 6,813 | Silicon Labs 目标复用第 05 批中内容相同的 GECKOS1 和 GECKOP2 |
| 08 | 1 | 1 | 6,814 | ADuCM410，保留 ADI 完整协议和处理器使用限制 |

3,101 个选区按文件 SHA-256 去重得到 406 份算法。164 份用于本轮内置，其中新增 155 份。另 242 份未放行。每个新增目标仅启用一个确认过的编程区。支持情况指软件模型验证，尚未进行实板擦写。

## 专项复核

重新核对 155 份新增 FLM 的来源、摘要和许可，另有 9 份复用算法。打包时校验整份许可声明及其中的算法来源和工程证据，避免删减条款或替换来源。ADI 许可按原包全文核对，忽略换行和行末空白。

逐条按处理器核对 PDSC 的 Flash 和 RAM。1,514 条记录中有 382 条的算法容量大于设备选区，按设备范围限制写入。回归测试逐个遍历擦除扇区，检查首尾地址、连续性和范围。38 条记录需使用小于 1 KiB 的默认栈，其中 36 条为 512 字节，2 条为 256 字节。实际占用的栈、页缓冲和代码须全部位于该算法声明的工作 RAM 中。此检查也适用于共享的 NXP Kinetis 内置算法。栈的实际峰值仍需硬件验证。

唯一的 Cortex-M33 为 ADuCM410，原包声明 `Dtz="NO_TZ"`。限定 Flash 为 `0x00000000–0x0007FFFF`，每次擦除 8 KiB。拒绝 Secure 和 Non-secure 请求，不从 1 MiB 的算法容量推断第二个区域。

## 放行依据

先按原始清单核对 229 份包、PDSC 及候选算法的 SHA-256，再检查包级声明、目录中的许可文件、算法源码声明、工程目标、编译依赖和二进制对应关系。审核结论限定于表中的版本、文件和当前分发方式。涉及工程对应关系的判断属于本次工程审核，未取得厂商另行出具的逐文件授权书。

| 依据 | 目标数 | 说明 |
| --- | ---: | --- |
| 算法文件级许可 | 1,247 | Keil 的 FlashDev.c 和 FlashPrg.c 有允许商业使用及再分发的 zlib 风格声明。对照工程输出名、参与编译的源文件、FLM 内嵌文件名或路径与相应头文件。保留原始二进制和署名。 |
| 内容相同的独立来源 | 213 | 从第 05 批中读取已审核的算法，与目标包逐字节比对。仅复用目标包的设备名称和存储器映射等事实信息。 |
| 已有 BSD-3-Clause 资源 | 53 | 使用库中已有的 MCUXpresso Kinetis 算法，匹配内容、目标和 RAM，沿用原始许可。 |
| ADI 对象码条款 | 1 | 023 的 License/License.txt 第 1、2 条允许对象码分发。限 ADI 处理器使用，随附协议及第三方声明，原算法不改动。 |

第 05 批另核对 em_device.h 和 em_msc.h。第 06 批中的 415 以 BlueNRG1 工程输出与 BlueNRG-1 路径核对，423 的 TMPM03x_128 以输出名、内嵌路径和源文件名核对。部分包的 FlashOS.h 采用 Apache-2.0。参见 [zlib 许可文本](https://opensource.org/license/zlib)、[Apache-2.0 第 4 条](https://www.apache.org/licenses/LICENSE-2.0)、[Keil LPC1100 版本页](https://www.keil.arm.com/packs/lpc1100_dfp-keil/versions/)及 [ADuCM410 版本页](https://www.keil.arm.com/packs/aducm410_dfp-analogdevices/versions/)。实际适用条款及文件归属见[随附许可声明](../public/dfp-flash-NOTICE.txt)，也写入目录 ZIP 的 licenses/dfp-review/NOTICE.txt。

## 暂缓项

| 原因 | 目标数 | 解除条件 |
| --- | ---: | --- |
| 厂商条件 | 655 | 逐项确认独立烧录工具的适用范围、处理器限制、所需声明与第三方许可。部分包的算法源码有宽松条款，但原包二进制的适用范围仍待核实。 |
| 缺少适用声明 | 548 | 取得覆盖目标 FLM 的许可，或找到可验证的独立合规来源。 |
| 仅组件许可 | 200 | 现有依据限于 CMSIS、示例、驱动等，需补算法本身的授权。 |
| 来源待核对 | 163 | 核对同名工程、额外链接库、输出与原包二进制的对应关系，或取得替代实现。 |
| 需确认提取权 | 4 | 020 的协议提到序列化软件副本，需确认能否独立提取和分发 FLM。 |

部分放行的包为 355（61/82）、360（6/14）、361（6/17）、366（3/11）、424（48/65）。其中暂缓 65 条。其余 1,505 条分布在 140 个整包暂缓的版本。暂缓不代表厂商明令禁止。

在线条款参考 [Silicon Labs MSLA](https://www.silabs.com/about-us/legal/master-software-license-agreement) 和 [ADI SLA](https://www.analog.com/en/support/software-license-agreement.html)。本轮没有将在线条款自动套用到其他版本。按后续处理量，Silicon Labs 545 条、Toshiba 203 条、XHSC 125 条是暂缓数量最多的三家。

## 重建与验证

以完成第 01、02 批的目录为基础，使用[版本清单](../scripts/dfp-review/packs.tsv)指定的本地包。目录中可使用原始文件名或三位编号加 .pack。以下命令按顺序处理四批，也可以将 all 改成 05、06、07、08 逐批运行。07 依赖 05。

```sh
python3 scripts/bundle-dfp.py --batch all /path/to/packs
python3 tests/test_dfp_bundle.py
cargo test --locked --manifest-path src-tauri/Cargo.toml --test dfp_review
npm run test:web
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
```

生成器核对原包、获准的算法路径和内容摘要、目标绑定摘要、Flash 和工作 RAM。测试比较归档与随附声明，WebAssembly 对照 3,084 条记录逐条校验，对新增目标验证首尾各 4 字节及越界拒绝。Desktop 与 Chrome 通过独立界面实例验证各批代表型号、算法选择及完整目录一致性。回放用例使用 GD32F303RC 和 STM32F407VG，不代表新增型号的硬件测试。

本轮目录 ZIP 的 SHA-256 为 `c9b7cee41d511f6dfea3b07dbe84f0aebff82c6728140a1e4605db2174cbe5d2`。
