// SPDX-License-Identifier: BSD-3-Clause
// Regular PER/PG only. No fast mode, option bytes or mass erase.
#include <stdint.h>
#ifndef WORKSPACE
#define WORKSPACE 0x20000000u
#define BASE 0x08000000u
#endif
#define REG(off) (*(volatile uint32_t *)(0x40022000u + (off)))
#define CR REG(16)
#define SR REG(12)
#define ADDR REG(20)
static uint32_t capacity, unit, control, address, sync_required;

// Older controllers require a read across bit 12 after every PER/PG.
static void sync_word(unsigned addr)
{
    if (sync_required)
        REG(52) = *(volatile unsigned *)((addr & ~3u) ^ 4096);
}

static int ready(void)
{
    for (unsigned i = 0; i < 1000000; ++i) {
        unsigned status = SR;
        if (!(status & 3))
            return (status & 0x14) ? 3 : 0;
    }
    return 2;
}

int code_init(unsigned base, unsigned size, unsigned chip, const volatile unsigned *id, unsigned sector)
{
    capacity = 0;
    unsigned reg = (uintptr_t)id;
#ifdef SHARED
    unsigned hart;
    __asm__ volatile("csrr %0, mhartid" : "=r"(hart));
    if (hart != HART || base != BASE || size != WINDOW || reg != 0x1ffff704 ||
        sector != ((REG(44) & (1u<<28)) ? 8192u : 4096u) ||
        *id != chip || ready() || (CR & 0x7f)) return 1;
#else
    if (base != BASE || !size || size > 128*1024 || (size & (sector-1))
        || !((sector == 4096 && reg == 0x1ffff704)
             || (sector == 1024 && (reg == 0x1ffff884 || reg == 0x1ffff7c4)))
        || *id != chip || ready() || (CR & 0x7f))
        return 1;
    sync_required = (uintptr_t)id == 0x1ffff884;
#endif
    control = CR;
    address = ADDR;
    unit = sector;
    capacity = size;
    return 0;
}

static int begin(void)
{
    int result = ready();
    if (result) return result;
    if (CR & 128) {
        REG(4) = 0x45670123;
        REG(4) = 0xcdef89ab;
    }
    return (CR & 128) ? 3 : 0;
}

int code_erase(unsigned base, unsigned off, unsigned len)
{
    if (!capacity || base != BASE || len != unit || off >= capacity || (off & (unit-1)))
        return 1;
    int result = begin();
    if (result) return result;
    CR = 2;
    ADDR = BASE + off;
    CR = 2 | 64;
    result = ready();
    if (result != 2) CR = 0;
    if (!result) sync_word(BASE + off);
    return result;
}

int code_program(unsigned base, unsigned off, const uint16_t *src, unsigned len)
{
    if (base != BASE || !len || len > 512 || (uintptr_t)src != (WORKSPACE+1024)
        || ((off | len) & 1) || off >= capacity || len > capacity-off)
        return 1;
    int result = begin();
    if (result) return result;
    CR = 1;
    volatile uint16_t *dst = (volatile uint16_t *)(BASE + off);
    for (unsigned i = 0; i < len/2; ++i) {
        if (src[i] == 0xffff) continue;
        dst[i] = src[i];
        result = ready();
        if (result) break;
        sync_word((unsigned)&dst[i]);
        if (dst[i] != src[i]) { result = 4; break; }
    }
    if (result != 2) CR = 0;
    return result;
}

int code_read(void) { return 1; }

int code_info(unsigned base, unsigned *out)
{
    if (!capacity || base != BASE || (uintptr_t)out != (WORKSPACE+1024)) return 1;
    out[0] = capacity;
    out[1] = 2;
    out[2] = out[3] = unit;
    return 0;
}

int code_deinit(void)
{
    if (!capacity || ready() == 2) return 2;
    capacity = 0;
    if (!(CR & 128)) {
        ADDR = address;
        CR = control;
    }
    return CR != control;
}
