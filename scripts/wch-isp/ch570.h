// SPDX-License-Identifier: BSD-3-Clause
// Compile only the EVT ROM erase/write routines. The host already masks interrupts.
#include <stdint.h>
#define VOID void
#define R8_GLOB_ROM_CFG (*(volatile uint8_t *)0x40001044)
#define R8_SAFE_ACCESS_SIG (*(volatile uint8_t *)0x40001040)
#define R32_FLASH_DATA (*(volatile uint32_t *)0x40001800)
#define R8_FLASH_DATA (*(volatile uint8_t *)0x40001804)
#define R8_FLASH_CTRL (*(volatile uint8_t *)0x40001806)
#define RB_ROM_CODE_WE 0xc0
#define RB_ROM_CTRL_EN 0x20
