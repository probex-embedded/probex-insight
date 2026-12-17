# Cortex-M catalog coverage against probex-host-tools

Snapshot source: `probex-host-tools/desktop/assets/programmer-catalog.zip` (`devices.json`). This is a coverage report, not a list of enabled targets.

## Current support

- Enabled: **STM32F103ZET6** (STM32F103 high-density built-in ProbeX algorithm).

- The host-tools bundle contains **23036 Cortex-M device/processor records**, **1969 families**, **252 algorithm images** and **194 `.hpscript` files**. **7,109 Cortex-M records name a script**.

- Of **242 families with flash banks**, **219 require a script for every bank**, **2 require one for some devices**, and only **21 have no script**. Script execution, DFP setup hooks, trust-zone selection, multicore release and pinned work-RAM placement are not implemented in ProbeX Insight, so none of these families are enabled by this change.

## Unsupported built-in flashloaders: script required

These families cannot be programmed correctly until the `.hpscript` runtime and its debug/flash hooks are integrated.

| Vendor | Family | Devices | With script |
| --- | --- | ---: | ---: |
| NXP | K | 28 | 28 |
| NXP | K32W1 | 1 | 1 |
| NXP | KE | 83 | 83 |
| NXP | KM | 25 | 25 |
| NXP | KW43 | 1 | 1 |
| NXP | KW45 | 1 | 1 |
| NXP | KW47 | 1 | 1 |
| NXP | LPC51U68 | 3 | 3 |
| NXP | LPC54000 | 65 | 65 |
| NXP | LPC54102 | 6 | 6 |
| NXP | LPC54114 | 3 | 3 |
| NXP | LPC55 | 74 | 74 |
| NXP | LPC800 | 40 | 40 |
| NXP | LPC812 | 5 | 5 |
| NXP | MCX A | 200 | 200 |
| NXP | MCX C | 54 | 54 |
| NXP | MCX L | 18 | 18 |
| NXP | MCX N | 114 | 114 |
| NXP | MCX W | 16 | 16 |
| NXP | MKE04Z4 | 1 | 1 |
| NXP | MKE06Z4 | 1 | 1 |
| NXP | MKV31F51212 | 3 | 3 |
| NXP | MKV58F24 | 8 | 8 |
| NXP | RW | 8 | 8 |
| NXP | i.MX RT1010 | 3 | 3 |
| NXP | i.MX RT1015 | 5 | 5 |
| NXP | i.MX RT1020 | 14 | 14 |
| NXP | i.MX RT1040 | 16 | 16 |
| NXP | i.MX RT1050 | 12 | 12 |
| NXP | i.MX RT1060 | 18 | 18 |
| NXP | i.MX RT1064 | 10 | 10 |
| NXP | i.MX RT1150 | 7 | 7 |
| NXP | i.MX RT500 | 9 | 9 |
| NXP | i.MX RT600 | 9 | 9 |
| NXP | i.MX RT700 | 10 | 10 |
| STMicroelectronics | STM32C011 | 9 | 9 |
| STMicroelectronics | STM32C031 | 12 | 12 |
| STMicroelectronics | STM32C051 | 12 | 12 |
| STMicroelectronics | STM32C071 | 30 | 30 |
| STMicroelectronics | STM32C091 | 15 | 15 |
| STMicroelectronics | STM32C092 | 15 | 15 |
| STMicroelectronics | STM32F030 | 14 | 14 |
| STMicroelectronics | STM32F031 | 19 | 19 |
| STMicroelectronics | STM32F038 | 10 | 10 |
| STMicroelectronics | STM32F042 | 22 | 22 |
| STMicroelectronics | STM32F048 | 6 | 6 |
| STMicroelectronics | STM32F051 | 27 | 27 |
| STMicroelectronics | STM32F058 | 7 | 7 |
| STMicroelectronics | STM32F070 | 8 | 8 |
| STMicroelectronics | STM32F071 | 15 | 15 |
| STMicroelectronics | STM32F072 | 19 | 19 |
| STMicroelectronics | STM32F078 | 10 | 10 |
| STMicroelectronics | STM32F091 | 17 | 17 |
| STMicroelectronics | STM32F098 | 10 | 10 |
| STMicroelectronics | STM32F205 | 31 | 31 |
| STMicroelectronics | STM32F207 | 28 | 28 |
| STMicroelectronics | STM32F215 | 12 | 12 |
| STMicroelectronics | STM32F217 | 14 | 14 |
| STMicroelectronics | STM32F301 | 14 | 14 |
| STMicroelectronics | STM32F302 | 40 | 40 |
| STMicroelectronics | STM32F303 | 42 | 42 |
| STMicroelectronics | STM32F373 | 21 | 21 |
| STMicroelectronics | STM32F3x4 | 20 | 20 |
| STMicroelectronics | STM32F3x8 | 22 | 22 |
| STMicroelectronics | STM32F401 | 33 | 33 |
| STMicroelectronics | STM32F405 | 10 | 10 |
| STMicroelectronics | STM32F407 | 14 | 14 |
| STMicroelectronics | STM32F410 | 16 | 16 |
| STMicroelectronics | STM32F411 | 16 | 16 |
| STMicroelectronics | STM32F412 | 24 | 24 |
| STMicroelectronics | STM32F413 | 24 | 24 |
| STMicroelectronics | STM32F415 | 8 | 8 |
| STMicroelectronics | STM32F417 | 14 | 14 |
| STMicroelectronics | STM32F423 | 12 | 12 |
| STMicroelectronics | STM32F427 | 18 | 18 |
| STMicroelectronics | STM32F429 | 39 | 39 |
| STMicroelectronics | STM32F437 | 16 | 16 |
| STMicroelectronics | STM32F439 | 26 | 26 |
| STMicroelectronics | STM32F446 | 20 | 20 |
| STMicroelectronics | STM32F469 | 42 | 42 |
| STMicroelectronics | STM32F479 | 28 | 28 |
| STMicroelectronics | STM32F722 | 18 | 18 |
| STMicroelectronics | STM32F723 | 18 | 18 |
| STMicroelectronics | STM32F730 | 8 | 8 |
| STMicroelectronics | STM32F732 | 9 | 9 |
| STMicroelectronics | STM32F733 | 10 | 10 |
| STMicroelectronics | STM32F745 | 16 | 16 |
| STMicroelectronics | STM32F746 | 26 | 26 |
| STMicroelectronics | STM32F750 | 6 | 6 |
| STMicroelectronics | STM32F756 | 13 | 13 |
| STMicroelectronics | STM32F765 | 24 | 24 |
| STMicroelectronics | STM32F767 | 24 | 24 |
| STMicroelectronics | STM32F768 | 2 | 2 |
| STMicroelectronics | STM32F769 | 16 | 16 |
| STMicroelectronics | STM32F777 | 12 | 12 |
| STMicroelectronics | STM32F778 | 2 | 2 |
| STMicroelectronics | STM32F779 | 8 | 8 |
| STMicroelectronics | STM32G030 | 6 | 6 |
| STMicroelectronics | STM32G031 | 21 | 21 |
| STMicroelectronics | STM32G041 | 14 | 14 |
| STMicroelectronics | STM32G050 | 5 | 5 |
| STMicroelectronics | STM32G051 | 13 | 13 |
| STMicroelectronics | STM32G061 | 13 | 13 |
| STMicroelectronics | STM32G070 | 3 | 3 |
| STMicroelectronics | STM32G071 | 20 | 20 |
| STMicroelectronics | STM32G081 | 11 | 11 |
| STMicroelectronics | STM32G0B0 | 4 | 4 |
| STMicroelectronics | STM32G0B1 | 43 | 43 |
| STMicroelectronics | STM32G0C1 | 29 | 29 |
| STMicroelectronics | STM32G411 | 22 | 22 |
| STMicroelectronics | STM32G414 | 10 | 10 |
| STMicroelectronics | STM32G431 | 27 | 27 |
| STMicroelectronics | STM32G441 | 9 | 9 |
| STMicroelectronics | STM32G471 | 17 | 17 |
| STMicroelectronics | STM32G473 | 27 | 27 |
| STMicroelectronics | STM32G474 | 25 | 25 |
| STMicroelectronics | STM32G483 | 9 | 9 |
| STMicroelectronics | STM32G484 | 9 | 9 |
| STMicroelectronics | STM32G491 | 19 | 19 |
| STMicroelectronics | STM32G4A1 | 9 | 9 |
| STMicroelectronics | STM32H503 | 5 | 5 |
| STMicroelectronics | STM32H523 | 15 | 15 |
| STMicroelectronics | STM32H533 | 8 | 8 |
| STMicroelectronics | STM32H543 | 19 | 19 |
| STMicroelectronics | STM32H553 | 10 | 10 |
| STMicroelectronics | STM32H562 | 14 | 14 |
| STMicroelectronics | STM32H563 | 21 | 21 |
| STMicroelectronics | STM32H573 | 14 | 14 |
| STMicroelectronics | STM32H5E4 | 18 | 18 |
| STMicroelectronics | STM32H5E5 | 10 | 10 |
| STMicroelectronics | STM32H5F4 | 12 | 12 |
| STMicroelectronics | STM32H5F5 | 5 | 5 |
| STMicroelectronics | STM32H742 | 16 | 16 |
| STMicroelectronics | STM32H743 | 16 | 16 |
| STMicroelectronics | STM32H745 | 20 | 20 |
| STMicroelectronics | STM32H747 | 18 | 18 |
| STMicroelectronics | STM32H753 | 8 | 8 |
| STMicroelectronics | STM32H755 | 10 | 10 |
| STMicroelectronics | STM32H757 | 10 | 10 |
| STMicroelectronics | STM32L010 | 6 | 6 |
| STMicroelectronics | STM32L011 | 14 | 14 |
| STMicroelectronics | STM32L021 | 4 | 4 |
| STMicroelectronics | STM32L031 | 14 | 14 |
| STMicroelectronics | STM32L041 | 8 | 8 |
| STMicroelectronics | STM32L051 | 14 | 14 |
| STMicroelectronics | STM32L052 | 15 | 15 |
| STMicroelectronics | STM32L053 | 8 | 8 |
| STMicroelectronics | STM32L062 | 3 | 3 |
| STMicroelectronics | STM32L063 | 3 | 3 |
| STMicroelectronics | STM32L071 | 20 | 20 |
| STMicroelectronics | STM32L072 | 22 | 22 |
| STMicroelectronics | STM32L073 | 14 | 14 |
| STMicroelectronics | STM32L081 | 5 | 5 |
| STMicroelectronics | STM32L082 | 5 | 5 |
| STMicroelectronics | STM32L083 | 11 | 11 |
| STMicroelectronics | STM32L100 | 14 | 14 |
| STMicroelectronics | STM32L151 | 88 | 88 |
| STMicroelectronics | STM32L152 | 86 | 86 |
| STMicroelectronics | STM32L162 | 31 | 31 |
| STMicroelectronics | STM32L412 | 19 | 19 |
| STMicroelectronics | STM32L422 | 7 | 7 |
| STMicroelectronics | STM32L431 | 16 | 16 |
| STMicroelectronics | STM32L432 | 2 | 2 |
| STMicroelectronics | STM32L433 | 15 | 15 |
| STMicroelectronics | STM32L442 | 1 | 1 |
| STMicroelectronics | STM32L443 | 9 | 9 |
| STMicroelectronics | STM32L451 | 12 | 12 |
| STMicroelectronics | STM32L452 | 15 | 15 |
| STMicroelectronics | STM32L462 | 7 | 7 |
| STMicroelectronics | STM32L471 | 10 | 10 |
| STMicroelectronics | STM32L475 | 6 | 6 |
| STMicroelectronics | STM32L476 | 18 | 18 |
| STMicroelectronics | STM32L486 | 5 | 5 |
| STMicroelectronics | STM32L496 | 19 | 19 |
| STMicroelectronics | STM32L4A6 | 12 | 12 |
| STMicroelectronics | STM32L4P5 | 25 | 25 |
| STMicroelectronics | STM32L4Q5 | 16 | 16 |
| STMicroelectronics | STM32L4R5 | 14 | 14 |
| STMicroelectronics | STM32L4R7 | 3 | 3 |
| STMicroelectronics | STM32L4R9 | 11 | 11 |
| STMicroelectronics | STM32L4S5 | 5 | 5 |
| STMicroelectronics | STM32L4S7 | 3 | 3 |
| STMicroelectronics | STM32L4S9 | 5 | 5 |
| STMicroelectronics | STM32L5x2 | 38 | 38 |
| STMicroelectronics | STM32U031 | 16 | 16 |
| STMicroelectronics | STM32U073 | 24 | 24 |
| STMicroelectronics | STM32U083 | 8 | 8 |
| STMicroelectronics | STM32U335 | 11 | 11 |
| STMicroelectronics | STM32U345 | 11 | 11 |
| STMicroelectronics | STM32U356 | 30 | 30 |
| STMicroelectronics | STM32U366 | 15 | 15 |
| STMicroelectronics | STM32U375 | 32 | 32 |
| STMicroelectronics | STM32U385 | 16 | 16 |
| STMicroelectronics | STM32U3B5 | 30 | 30 |
| STMicroelectronics | STM32U3C5 | 15 | 15 |
| STMicroelectronics | STM32U535 | 35 | 35 |
| STMicroelectronics | STM32U545 | 14 | 14 |
| STMicroelectronics | STM32U575 | 30 | 30 |
| STMicroelectronics | STM32U585 | 15 | 15 |
| STMicroelectronics | STM32U595 | 23 | 23 |
| STMicroelectronics | STM32U599 | 10 | 10 |
| STMicroelectronics | STM32U5A5 | 11 | 11 |
| STMicroelectronics | STM32U5A9 | 5 | 5 |
| STMicroelectronics | STM32U5F7 | 4 | 4 |
| STMicroelectronics | STM32U5F9 | 8 | 8 |
| STMicroelectronics | STM32U5G7 | 2 | 2 |
| STMicroelectronics | STM32U5G9 | 5 | 5 |
| STMicroelectronics | STM32WB10 | 1 | 1 |
| STMicroelectronics | STM32WB15 | 3 | 3 |
| STMicroelectronics | STM32WB1M | 1 | 1 |
| STMicroelectronics | STM32WB30 | 1 | 1 |
| STMicroelectronics | STM32WB35 | 2 | 2 |
| STMicroelectronics | STM32WB50 | 1 | 1 |
| STMicroelectronics | STM32WB55 | 13 | 13 |
| STMicroelectronics | STM32WB5M | 1 | 1 |
| STMicroelectronics | STM32WL54 | 4 | 4 |
| STMicroelectronics | STM32WL55 | 6 | 6 |
| STMicroelectronics | STM32WLE4 | 6 | 6 |
| STMicroelectronics | STM32WLE5 | 6 | 6 |

## Partially script-dependent families

| Vendor | Family | Devices | With script |
| --- | --- | ---: | ---: |
| NXP | K32L | 23 | 22 |
| NXP | MCX E | 30 | 11 |

## Script-free loaders not yet supported

These have no setup script but still need target-specific work: external QSPI/XSPI, dual-image/core selection, security state or loader-specific RAM placement. They are not enabled merely because the catalog has an FLM name.

| Vendor | Family | Devices |
| --- | --- | ---: |
| GigaDevice | GD32E230 | 12 |
| GigaDevice | GD32E231 | 3 |
| NXP | i.MX RT1160 | 4 |
| NXP | i.MX RT1170 | 7 |
| NXP | i.MX RT1180 | 16 |
| Nordic Semiconductor | nRF51 Series | 9 |
| Nordic Semiconductor | nRF52 Series | 8 |
| Nordic Semiconductor | nRF53 Series | 2 |
| Nordic Semiconductor | nRF91 Series | 1 |
| STMicroelectronics | STM32WBA23 | 4 |
| STMicroelectronics | STM32WBA25 | 4 |
| STMicroelectronics | STM32WBA50 | 4 |
| STMicroelectronics | STM32WBA52 | 9 |
| STMicroelectronics | STM32WBA54 | 8 |
| STMicroelectronics | STM32WBA55 | 11 |
| STMicroelectronics | STM32WBA5M | 2 |
| STMicroelectronics | STM32WBA62 | 6 |
| STMicroelectronics | STM32WBA63 | 2 |
| STMicroelectronics | STM32WBA64 | 2 |
| STMicroelectronics | STM32WBA65 | 8 |
| STMicroelectronics | STM32WBA6M | 1 |
