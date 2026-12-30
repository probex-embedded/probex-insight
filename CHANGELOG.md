# ProbeX Insight

## Unreleased / 未发布

- Fixed the HPM6700 and HPM6E00 memory maps so the debugger recognizes the 240 KiB of AXI SRAM used by secondary-core SDK images. Variables in that range are now accessible through Watch and the memory viewer.
- 补全 HPM6700 和 HPM6E00 系列 SDK 为副核分配的 240 KiB AXI SRAM，修复 Watch 和内存窗口无法读取这段地址内变量的问题。
