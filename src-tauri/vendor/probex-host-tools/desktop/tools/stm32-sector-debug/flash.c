/* SPDX-License-Identifier: BSD-3-Clause */
/* Debug-only single-bank sector driver (RM0368 / RM0385).
 * No clock, cache, option-byte, watchdog or interrupt configuration.
 * The host independently verifies the CPU, identity, RAM and register state. */
#include <stdint.h>

#define REG(a) (*(volatile uint32_t *)(uintptr_t)(a))
#define FLASH(off) REG(0x40023c00u + (off))
#define SR FLASH(12)
#define CR FLASH(16)
#define OPTIONS FLASH(20)

enum {
    BASE = 0x08000000, CHUNK = 1024, SMALL = F7 ? 32768 : 16384,
    BUSY = 1 << 16, LOCK = 0x80000000u, PG = 1, SER = 2, START = 1 << 16,
    FLAGS = F7 ? 0xf3 : 0x1f3,
    INVALID = 1, TIMEOUT = 2, ERROR = 3, PROTECTED = 4,
};

static uint32_t capacity(void)
{
    uint32_t id = REG(0xe0042000) & 0xfff;
    uint32_t kib = REG(F7 ? 0x1ff0f440 : 0x1fff7a20) >> 16;
    if ((REG(0xe000ed00) & 0xff0ffff0u) != (F7 ? 0x410fc270 : 0x410fc240))
        return 0;
    if (F7)
        return id == 0x449 && (kib == 512 || kib == 1024) ? kib << 10 : 0;
    if ((id == 0x423 && (kib == 128 || kib == 256)) ||
        (id == 0x433 && (kib == 384 || kib == 512)))
        return kib << 10;
    return 0;
}

static uint32_t ready(void)
{
    uint32_t mask = F7 ? 0xff33 : 0x8000ff23u;
    uint32_t valid = F7 ? 0xaa31 : 0xaa21;
    if ((REG(0x40023800) & 3) != 3 || (REG(0x40023830) & 0x600000) ||
        (REG(0x40023840) & 0x800) || (FLASH(0) & (F7 ? 0xb00 : 0x1f00)) ||
        CR != LOCK || SR != 0)
        return INVALID;
    return (OPTIONS & mask) == valid ? 0 : PROTECTED;
}

uint32_t Init(uint32_t base, uint32_t clock, uint32_t mode)
{
    (void)clock;
    (void)mode;
    return base == BASE && capacity() ? ready() : INVALID;
}

uint32_t UnInit(uint32_t mode)
{
    (void)mode;
    return ready();
}

static uint32_t sector(uint32_t offset)
{
    return offset < 4 * SMALL ? offset / SMALL : 4 + offset / (8 * SMALL);
}

static uint32_t check(uint32_t addr, uint32_t length, uint32_t erase)
{
    uint32_t size = capacity(), offset = addr - BASE;
    if (offset >= size || length > size - offset)
        return INVALID;
    uint32_t n = sector(offset);
    uint32_t unit = erase ? (n < 4 ? SMALL : n == 4 ? 4 * SMALL : 8 * SMALL) : CHUNK;
    if (length != unit || (offset & (unit - 1)))
        return INVALID;
    if (!(OPTIONS & (1u << (16 + n))))
        return PROTECTED;
    return ready();
}

uint32_t ProbeXCheckRange(uint32_t addr, uint32_t length)
{
    return check(addr, length, 1);
}

static uint32_t unlock(void)
{
    FLASH(4) = 0x45670123;
    FLASH(4) = 0xcdef89ab;
    return CR == 0 ? 0 : ERROR;
}

/* Never write CR or clear flags on timeout. The host quarantines the journal. */
static uint32_t complete(void)
{
    for (uint32_t i = 0; i < 200000000; ++i) {
        uint32_t status = SR;
        if (!(status & BUSY)) {
            if (status & FLAGS)
                SR = status & FLAGS;
            return status & ~1u ? ERROR : 0;
        }
    }
    return TIMEOUT;
}

static uint32_t finish(uint32_t result)
{
    if (result != TIMEOUT) {
        CR = 0;
        CR = LOCK;
        __asm__ volatile ("dsb\nisb" ::: "memory");
        if (CR != LOCK || SR != 0)
            return ERROR;
    }
    return result;
}

uint32_t EraseSector(uint32_t addr)
{
    uint32_t offset = addr - BASE;
    uint32_t unit = offset < 4 * SMALL ? SMALL : offset < 8 * SMALL ? 4 * SMALL : 8 * SMALL;
    uint32_t status = ProbeXCheckRange(addr, unit);
    if (status || (status = unlock()))
        return status;
    uint32_t command = SER | (sector(offset) << 3);
    CR = command;
    CR = command | START;
    __asm__ volatile ("dsb" ::: "memory");
    return finish(complete());
}

uint32_t ProgramPage(uint32_t addr, uint32_t length, const uint8_t *data)
{
    uint32_t status = check(addr, length, 0);
    if (status || !data)
        return status ? status : INVALID;
    if ((status = unlock()))
        return status;
    CR = PG; /* byte parallelism */
    for (uint32_t i = 0; !status && i < CHUNK; ++i) {
        if (data[i] != 255) {
            *(volatile uint8_t *)(uintptr_t)(addr + i) = data[i];
            __asm__ volatile ("dsb" ::: "memory");
            status = complete();
        }
    }
    return finish(status);
}

__attribute__((section(".flash_device"))) const struct {
    uint16_t version;
    char name[128];
    uint16_t type;
    uint32_t base, size, page_size, reserved;
    uint8_t erased;
    uint32_t program_ms, erase_ms;
    struct { uint32_t size, offset; } sectors[4];
} FlashDevice = {
    0x0101, FLASH_NAME, 1, BASE, 32 * SMALL, CHUNK, 0, 0xff, 3000, 10000,
    {{SMALL, 0}, {4 * SMALL, 4 * SMALL}, {8 * SMALL, 8 * SMALL}, {UINT32_MAX, UINT32_MAX}},
};
