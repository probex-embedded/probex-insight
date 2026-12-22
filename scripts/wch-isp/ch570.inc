// SPDX-License-Identifier: BSD-3-Clause
uint32_t FLASH_EEPROM_CMD(uint8_t cmd, uint32_t addr, void *data, uint32_t length)
{
    pR8_SYS_SFR = (volatile uint8_t *)DEF_ADDR_SYS_SFR;
    uint32_t result = cmd == 1 ? FLASH_CMD_ROM_ERASE(addr, data, length)
                               : FLASH_CMD_ROM_WRITE(addr, data, length/4);
    R8_SAFE_ACCESS_SIG = 0x57;
    R8_SAFE_ACCESS_SIG = 0xa8;
    R8_GLOB_ROM_CFG &= 0x10;
    return result;
}
