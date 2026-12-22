// SPDX-License-Identifier: BSD-3-Clause
// The command ABI takes offsets in Code ROM, never the 0x08000000 alias.
#include <stdint.h>
#define BYTE(a) (*(volatile uint8_t *)(a))
#ifndef SECTOR
#define SECTOR 4096u
#endif
static unsigned initialized, identity;

#ifdef ROMA
extern uint8_t FLASH_ROMA_ERASE(unsigned, unsigned);
extern uint8_t FLASH_ROMA_WRITE(unsigned, void *, unsigned);
#else
extern uint32_t FLASH_EEPROM_CMD(uint8_t, uint32_t, void *, uint32_t);
#endif

static inline int match(unsigned id)
{
#ifdef ID_BIT
    if ((BYTE(ID_ADDR-1) >> 7) != ID_BIT) return 0;
#endif
    return BYTE(ID_ADDR) == id;
}

static int valid(void)
{
    return initialized && match(identity) && !(BYTE(ID_ADDR+3) & 0x10);
}

int code_init(unsigned base, unsigned size, unsigned id, unsigned addr, unsigned unit)
{
    initialized = 0;
    if (base || size != CAPACITY || addr != ID_ADDR || unit != SECTOR ||
        (id != CHIP && id != ALT) || !match(id) || (BYTE(ID_ADDR+3) & 0x10))
        return 1;
    identity = id;
    initialized = 1;
    return 0;
}

int code_info(unsigned base, unsigned *out)
{
    if (base || (uintptr_t)out != BUFFER || !valid()) return 1;
    out[0] = CAPACITY;
    out[1] = 256;
    out[2] = out[3] = SECTOR;
    return 0;
}

int code_erase(unsigned base, unsigned off, unsigned len)
{
    if (base || off >= CAPACITY || (off & (SECTOR-1)) || len != SECTOR || !valid()) return 1;
#ifdef ROMA
    return FLASH_ROMA_ERASE(off,len);
#else
    return FLASH_EEPROM_CMD(1,off,0,len);
#endif
}

int code_program(unsigned base, unsigned off, void *src, unsigned len)
{
    if (base || off >= CAPACITY || (off & 255) || len != 256 || (uintptr_t)src != BUFFER || !valid()) return 1;
#ifdef ROMA
    return FLASH_ROMA_WRITE(off,src,len);
#else
    return FLASH_EEPROM_CMD(2,off,src,len);
#endif
}

int code_read(void) { return 1; }
int code_deinit(void) { initialized = 0; return 0; }
