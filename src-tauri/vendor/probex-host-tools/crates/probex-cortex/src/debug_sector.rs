// SPDX-License-Identifier: BSD-3-Clause
//! Single-bank sector controller. All clock, accelerator and watchdog checks are read-only.
use super::*;
const RCC: u32 = 0x40023800;
const FLASH: u32 = 0x40023c00;
const LOCK: u32 = 1 << 31;

#[derive(PartialEq)]
pub(crate) struct State {
    clock: u32,
    clock_config: u32,
    ahb: u32,
    apb: u32,
    latency: u32,
    options: u32,
}

#[derive(Clone, Copy)]
pub(crate) struct Controller<'a> {
    pub variant: SectorVariant,
    pub loader: &'a Loader,
}
impl Controller<'_> {
    // Protection and timeout cleanup must number the same physical sectors
    // as the planner, even when the transaction starts in a later region.
    fn index(self, target: u32) -> Result<u32, String> {
        let mut start = self.loader.flash.start;
        for index in 0..self.variant.slots() {
            let range = self.loader.sector(start)?;
            if start == target {
                return Ok(index);
            }
            start = start
                .checked_add(range.size)
                .ok_or("Invalid Flash geometry")?;
        }
        Err("Sector outside controller protection map".into())
    }
}
impl State {
    fn environment(arm: &mut Arm<'_>, v: SectorVariant) -> Result<Self, String> {
        let state = Self {
            clock: arm.word(RCC)?,
            clock_config: arm.word(RCC + 8)?,
            ahb: arm.word(RCC + 0x30)?,
            apb: arm.word(RCC + 0x40)?,
            latency: arm.word(FLASH)?,
            options: arm.word(FLASH + 20)?,
        };
        let (mask, expected) = match v {
            SectorVariant::F4 => (0x8000ff23, 0xaa21),
            SectorVariant::F7 => (0xff33, 0xaa31),
        };
        if state.clock & 3 != 3
            || state.ahb & 0x600000 != 0
            || state.apb & 0x800 != 0
            || state.latency & v.accelerator_mask() != 0
            || state.options & mask != expected
        {
            return Err("Unsafe clock, DMA, watchdog, accelerator or Flash options".into());
        }
        Ok(state)
    }
    pub fn capture(arm: &mut Arm<'_>, v: SectorVariant) -> Result<Self, String> {
        if arm.word(FLASH + 12)? != 0 || arm.word(FLASH + 16)? != LOCK {
            return Err("Flash busy, unlocked or error flags set".into());
        }
        Self::environment(arm, v)
    }
    pub(super) fn check(&self, driver: Controller<'_>, plan: &FlashPlan) -> Result<(), String> {
        for s in &plan.sectors {
            let index = driver.index(s.start)?;
            if self.options & (1 << (16 + index)) == 0 {
                return Err("Debug sector is protected".into());
            }
        }
        Ok(())
    }
    // A timeout return gives us ownership only of the exact command this driver issued.
    // Never write while busy, after reset, on a lost response or with changed options.
    pub(super) fn recover_timeout(
        &self,
        arm: &mut Arm<'_>,
        driver: Controller<'_>,
        erase: bool,
        target: u32,
        reset: &Cell<bool>,
    ) -> Result<(), String> {
        let command = if erase {
            2 | (driver.index(target)? << 3)
        } else {
            1
        };
        for _ in 0..32 {
            let status = arm.word(FLASH + 12)?;
            if status & (1 << 16) != 0 {
                continue;
            }
            if status & !1 != 0
                || arm.word(FLASH + 16)? != command
                || Self::environment(arm, driver.variant)? != *self
                || !arm.patch_halt(reset)?
                || arm.word(FLASH + 12)? != status
                || arm.word(FLASH + 16)? != command
            {
                return Err("Unverified sector controller after timeout".into());
            }
            if status == 1 {
                arm.write_word(FLASH + 12, 1)?;
            }
            arm.write_word(FLASH + 16, 0)?;
            arm.write_word(FLASH + 16, LOCK)?;
            if Self::capture(arm, driver.variant)? != *self {
                return Err("Flash recovery verification failed".into());
            }
            return Ok(());
        }
        Err("Flash still busy after timeout".into())
    }
}
