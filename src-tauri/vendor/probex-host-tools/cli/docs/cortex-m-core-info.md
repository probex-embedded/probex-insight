# Cortex-M core information

Run `probex-cli --transport swd --ap <index> core-info` to inspect one core. The command uses the selected MEM-AP's view of the System Control Space. The fields describe the core and its debug resources. Support for programming breakpoints and watchpoints also depends on the firmware and the target's debug authorization.

## Core identification

`core_source: "cpuid"` identifies a core by CPUID Implementer and PartNo. The variant and patch fields produce `core_revision`. A matching CMSIS device profile can supply a product name when the measured ID is unknown or shared with a related design. With no `--device`, `--processor Cortex-M42` supplies an explicit name for this purpose. In either case `core_source: "profile"` identifies the declaration and the output retains the measured CPUID, Implementer and PartNo.

| Core | Architecture | Implementer / PartNo |
| --- | --- | --- |
| Cortex-M0, M0+, M1 | Armv6-M | `0x41 / 0xC20, 0xC60, 0xC21` |
| Cortex-M3 | Armv7-M | `0x41 / 0xC23` |
| Cortex-M4, M7 | Armv7E-M | `0x41 / 0xC24, 0xC27` |
| Cortex-M23 | Armv8-M Baseline | `0x41 / 0xD20` |
| Cortex-M33, M35P | Armv8-M Mainline | `0x41 / 0xD21, 0xD31` |
| Cortex-M42 | Armv8.1-M Mainline | Product name from a device profile or explicit hint |
| Cortex-M52 | Armv8.1-M Mainline | `0x63 / 0xD24` |
| Cortex-M55, M85 | Armv8.1-M Mainline | `0x41 / 0xD22, 0xD23` |
| STAR-MC1 | Armv8-M Mainline | `0x63 / 0x132` |
| STAR-MC2 | Armv8.1-M Mainline | Product name from a device profile or explicit hint for the `0x63 / 0xD24` design |
| STAR-MC3 | Armv8.1-M Mainline | `0x63 / 0xD25` |

Arm documents Cortex-M42 support in CMSIS-Core as based on STAR-MC3. The public references consulted here establish the architecture and register layout, with a distinct Cortex-M42 CPUID still unverified. [Arm CMSIS-Core processor guide](https://arm-software.github.io/CMSIS_6/main/Core/index.html), [Arm CMSIS Pack changelog](https://github.com/ARM-software/CMSIS_6/blob/main/ARM.CMSIS.pdsc), [Arm China Cortex-M52 TRM](https://documentation-service.arm.com/static/65849332b52744113be61b19#page=62), [Arm China STAR family](https://www.armchina.com/mouList?dataId=111), [LLVM STAR CPUID mapping](https://github.com/llvm/llvm-project/blob/main/llvm/lib/TargetParser/Host.cpp), [Geehy STAR-MC2 integration guide](https://www.geehy.com/uploads/tool/AN1126_G32R501%20Instructions%20for%20Use%20of%20G32R501%20IDE%20and%20Tool%20Chain%20V1.1.pdf#page=48), [OpenOCD core identification table](https://github.com/openocd-org/openocd/blob/master/src/target/cortex_m.h).

## Hardware resources and visibility

| Output | Register and interpretation |
| --- | --- |
| Breakpoint total | Armv6-M uses `BP_CTRL.NUM_CODE[7:4]`. Later cores use the split `FP_CTRL.NUM_CODE[14:12,7:4]` field. The count covers instruction address comparators. |
| Breakpoint slots available | A code comparator is unconfigured when `BP_COMPn.ENABLE` or `FP_COMPn.ENABLE` is zero. A configured comparator still occupies its slot when the unit's global enable is clear. |
| Watchpoint total | `DWT_CTRL.NUMCOMP[31:28]` counts DWT comparators. These comparators can be shared by watchpoints, other debug uses and trace. Their supported match types depend on the implementation and can consume different numbers of comparators. |
| Watchpoint slots available | Armv6-M and Armv7-M use `DWT_FUNCTIONn.FUNCTION[3:0]`. Armv8-M and Armv8.1-M use `DWT_FUNCTIONn.MATCH[3:0]`. Zero means the comparator is unconfigured. |
| MPU region count | `MPU_TYPE.DREGION[15:8]` reports regions for the security view visible through the selected MEM-AP. |
| Floating point, MVE and Security Extension | `MVFR0.FPSP/FPDP`, `MVFR1.MVE` and `ID_PFR1.Security` report implemented features on cores that define those registers. |

If the DWT is disabled, its available count is `null`. A nonzero comparator total can still be reported when it is visible. A zero total with the gate closed is ambiguous and is shown as `null`. Register faults and invalid comparator IDs also produce `null` for the corresponding field. The command does not change the trace-enable or security-view settings. Reading a DWT function register can clear its latched match flag. [Cortex-M0+ TRM](https://documentation-service.arm.com/static/60411750ee937942ba301773#page=49), [Armv7-M DWT register summary](https://support.arm.com/documentation/ddi0403/d/Debug-Architecture/ARMv7-M-Debug/The-Data-Watchpoint-and-Trace-unit/DWT-register-summary), [Armv8-M Architecture Reference Manual](https://developer.arm.com/documentation/ddi0553/latest), [Cortex-M55 feature register examples](https://documentation-service.arm.com/static/619529c383e60c5c768e34ff#page=61).
