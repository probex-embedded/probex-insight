// SPDX-License-Identifier: BSD-3-Clause
// RV32E. Only fast page operations in Code Flash, no option or block erase.
#include <stdint.h>
#define BASE 0x08000000u
#define REG(n) (*(volatile uint32_t *)(0x40022000u + (n)))
#define CTRL REG(16)
#define ADDR REG(20)
#define PG 0x10000u
#define ERASE 0x20000u
#define LOCK 0x80u
#define FLOCK 0x8000u
#define BUFFER 0x20000400u
static unsigned capacity, page, control, address;

static int ready(void)
{
    for (unsigned i = 0; i < 1000000; i++) {
        unsigned status = REG(12);
        if (!(status & 1))
            return (status & (page == 128 ? 0x100010 : 0x10)) ? 3 : 0;
    }
    return 2;
}

int code_init(unsigned base, unsigned size, unsigned chip, volatile unsigned *id, unsigned unit)
{
    capacity = 0;
    page = unit;
    if (base != BASE || !size || size > 256*1024 || (unit != 128 && unit != 256)
        || (size & (unit-1)) || (uintptr_t)id != (unit == 128 ? 0x1ffff384 : 0x1ffff704)
        || *id != chip || ready() || (CTRL & (0xf007f | (1u<<23))))
        return 1;
    address = ADDR;
    control = CTRL;
    capacity = size;
    return 0;
}

static void key(volatile uint32_t *reg)
{
    *reg = 0x45670123;
    *reg = 0xcdef89ab;
}

static int begin(unsigned base, unsigned off, unsigned len)
{
    if (base != BASE || off >= capacity || len != page || (off & (page-1))) return 1;
    int rc = ready();
    if (rc) return rc;
    if (CTRL & LOCK) key(&REG(4));
    if (CTRL & FLOCK) key(&REG(36));
    return (CTRL & (LOCK | FLOCK)) ? 3 : 0;
}

// Paired-word hardware requires a read from the opposite 256-byte window.
static void sync_word(unsigned addr)
{
    if (page == 128) REG(52) = *(volatile unsigned *)(addr ^ 256u);
}

static int commit(unsigned addr, unsigned mode)
{
    CTRL = mode;
    ADDR = addr;
    CTRL = mode | 64;
    int rc = ready();
    if (rc != 2) CTRL = 0;
    if (!rc) sync_word(addr);
    return rc;
}

int code_erase(unsigned base, unsigned off, unsigned len)
{
    int rc = begin(base,off,len);
    return rc ? rc : commit(BASE + off, ERASE);
}

int code_program(unsigned base, unsigned off, const unsigned *src, unsigned len)
{
    if ((uintptr_t)src != BUFFER) return 1;
    int rc = begin(base,off,len);
    if (rc) return rc;
    CTRL = PG;
    CTRL = PG | 0x80000;
    rc = ready();
    for (unsigned pos = 0; !rc && pos < len; pos += page == 128 ? 8 : 4) {
        volatile unsigned *dst = (volatile unsigned *)(BASE + off + pos);
        dst[0] = *src++;
        if (page == 128) dst[1] = *src++;
        CTRL = PG | 0x40000;
        rc = ready();
        if (!rc) sync_word((unsigned)dst);
    }
    if (!rc) return commit(BASE + off, PG);
    if (rc != 2) CTRL = 0;
    return rc;
}

int code_read(void) { return 1; }

int code_info(unsigned base, unsigned *out)
{
    if (!capacity || base != BASE || (uintptr_t)out != BUFFER) return 1;
    out[0] = capacity;
    out[1] = out[2] = out[3] = page;
    return 0;
}

int code_deinit(void)
{
    if (!capacity || ready() == 2) return 2;
    capacity = 0;
    if (!(CTRL & LOCK)) {
        ADDR = address;
        CTRL = control & ~LOCK;
        if (control & LOCK) CTRL = control;
    }
    return CTRL != control;
}
