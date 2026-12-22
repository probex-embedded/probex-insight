// SPDX-License-Identifier: BSD-3-Clause
// Single sector / aligned page only. The host handles merge and verification.
// Register sequences: CH595EVT 1.1 and CH587EVT 1.3, StdPeriphDriver.
#include <stdint.h>
#define REG(type, a) (*(volatile type *)(a))
#define B(a) REG(uint8_t, a)
#define W(a) REG(uint32_t, a)
#define KEY B(0x40001040)
#define CONFIG B(0x40001044)
#define LIMIT 100000u

static inline void open_access(void)
{
    KEY = 0x57;
    KEY = 0xa8;
    __asm__ volatile("nop; nop; nop; nop" ::: "memory");
}

#ifdef LATCH
#define AUTO REG(uint16_t, 0x40001016)
#define ADDR W(0x4000180c)
#define CTRL B(0x40001807)
static int ready(void)
{
    for (unsigned i=0; i<LIMIT; i++)
        if ((W(0x40001820) & 0x80080000u) == 0x80000u) return 1;
    return 0;
}

static int transfer(unsigned address, const unsigned *words)
{
    CTRL = 0;
    CTRL = 0x30;
    if (!words) {
        ADDR = address;
        B(0x40001800) = 2;
        B(0x40001800) = 0x12;
        if (!ready()) return 2;
        B(0x40001802) = 0x11;
        if (!ready()) return 2;
        B(0x40001802) = 0;
    } else {
        B(0x40001801) = 1;
        if (!ready()) return 2;
        CTRL = 0x34;
        B(0x40001801) = 0x20;
        ADDR = address;
        for (unsigned i=0; i<64; i++) {
            if (!ready()) return 2;
            W(0x40001810) = words[i];
        }
        if (!ready()) return 2;
        ADDR = address;
        B(0x40001803) = 1;
        if (!ready()) return 2;
    }
    return 0;
}
#else
#define AUTO B(0x40001010)
#define CTRL B(0x40001806)
#define DATA B(0x40001804)
static int ready(void)
{
    for (unsigned i=0; i<LIMIT; i++) if (!(CTRL & 0x80)) return 1;
    return 0;
}
static void command(unsigned op)
{
    CTRL = 0;
    CTRL = 5;
    __asm__ volatile("nop; nop; nop; nop" ::: "memory");
    DATA = op;
}
static int transfer(unsigned address, const unsigned *words)
{
    CTRL = 4;
    command(0xff);
    if (!ready()) return 2;
    command(6);
    if (!ready()) return 2;
    command(words ? 2 : 0x20);
    for (int shift=16; shift>=0; shift-=8) {
        if (!ready()) return 2;
        DATA = address >> shift;
    }
    if (words) {
        for (unsigned i=0; i<64; i++) {
            W(0x40001800) = words[i];
            for (unsigned j=0; j<4; j++) {
                if (!ready()) return 2;
                CTRL = 0x15;
            }
        }
    }
    if (!ready()) return 2;
    for (unsigned i=0; i<0x80000; i++) {
        command(5);
        if (!ready()) return 2;
        (void)DATA;
        if (!ready()) return 2;
        unsigned status = DATA;
        if (!ready()) return 2;
        CTRL = 0;
        if (!(status & 1)) return 0;
    }
    return 2;
}
#endif

uint32_t FLASH_EEPROM_CMD(uint8_t op, uint32_t addr, void *src, uint32_t len)
{
    if (addr >= CAPACITY || (op == 1 ? (src || len != SECTOR || addr % SECTOR)
        : (op != 2 || (uintptr_t)src != BUFFER || len != 256 || addr % 256))) return 1;
    unsigned saved = AUTO;
#ifdef LATCH
    AUTO = saved & ~0x100u;
    open_access();
    W(0x40001044) = 0xe1;
#else
    AUTO = saved & ~1u;
    open_access();
    CONFIG |= 0xe0;
#endif
    int result = transfer(addr,src);
    CTRL = 0;
    CONFIG &= 0x10;
    AUTO = saved;
    KEY = 0;
    return result;
}
