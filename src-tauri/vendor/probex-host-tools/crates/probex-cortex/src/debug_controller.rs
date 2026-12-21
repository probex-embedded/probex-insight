// SPDX-License-Identifier: BSD-3-Clause
//! Flash controller policy. No core register or journal handling here.
use super::*;
use crate::debug_mcu::ControllerKind::{self, *};
const RCC: u32 = 0x40021000;
const FLASH: u32 = 0x40022000;

#[derive(Clone, Copy)]
pub(super) struct Controller {
    pub kind: ControllerKind,
    pub size: u32,
}

#[derive(PartialEq)]
pub(super) struct State {
    clock: u32,
    latency: u32,
    options: u32,
    protection: u32,
    address: Option<u32>,
}

impl Controller {
    pub fn needs_check(self) -> bool {
        matches!(self.kind, StF0 | StF1)
    }
    pub fn capture(self, arm: &mut Arm<'_>) -> Result<State, String> {
        if self.kind == GdDual
            && self.size > 0x80000
            && (arm.word(FLASH + 0x4c)? != 0 || arm.word(FLASH + 0x50)? != 128)
        {
            return Err("GD32 Bank1 busy, unlocked or error flags set".into());
        }
        if arm.word(FLASH + 12)? != 0
            || arm.word(FLASH + 16)? != 128
            || arm.word(RCC + 0x14)? & 3 != 0
        {
            return Err("Flash busy, unlocked, error flags or active DMA".into());
        }
        Ok(State {
            clock: arm.word(RCC)?,
            latency: arm.word(FLASH)?,
            options: arm.word(FLASH + 28)?,
            protection: arm.word(FLASH + 32)?,
            address: if self.kind == GdE23 {
                Some(arm.word(FLASH + 20)?)
            } else {
                None
            },
        })
    }
    pub fn check(self, s: &State, plan: &FlashPlan, base: u32) -> Result<(), String> {
        let small = (self.kind == StF0) || self.kind == GdE23;
        if (self.kind == StF0) && s.clock & 3 != 3 || small && s.options & 0x100 == 0 {
            return Err("Unsafe Flash clock or watchdog mode".into());
        }
        let groups = (self.size >> 12).min(32);
        let mask = if small {
            u32::MAX.checked_shr(32 - groups).unwrap_or(0)
        } else if !self.needs_check() {
            u32::MAX
        } else {
            0
        };
        if s.options & (if small || self.kind == GdValue { 7 } else { 3 }) != 0
            || !s.protection & mask != 0
            || plan
                .sectors
                .iter()
                .any(|sector| !s.protection & (1 << ((sector.start - base) >> 12).min(31)) != 0)
        {
            return Err("Debug sector is protected".into());
        }
        Ok(())
    }
    // Only a verified return from a known entry permits peripheral cleanup.
    // Never write through a busy controller or guess the effect of a lost call.
    pub fn recover_timeout(
        self,
        arm: &mut Arm<'_>,
        s: &State,
        erase: bool,
        target: u32,
        reset: &Cell<bool>,
    ) -> Result<(), String> {
        let Some(address) = s.address else {
            return Ok(());
        };
        for _ in 0..32 {
            let flags = arm.word(FLASH + 12)?;
            if flags & 1 != 0 {
                continue;
            }
            let mode = arm.word(FLASH + 16)?;
            let ws = arm.word(FLASH)?;
            let addr = arm.word(FLASH + 20)?;
            if flags & !0x3c != 0
                || mode != if erase { 2 } else { 1 }
                || (erase && (addr != target || ws != s.latency))
                || (!erase && (addr != address || ws != s.latency & !0x8000))
                || !arm.patch_halt(reset)?
                || arm.word(FLASH + 12)? != flags
            {
                return Err("Unexpected Flash state after timeout".into());
            }
            arm.write_word(FLASH + 16, 0)?;
            if flags != 0 {
                arm.write_word(FLASH + 12, flags)?;
            }
            if addr != address {
                arm.write_word(FLASH + 20, address)?;
            }
            if ws != s.latency {
                arm.write_word(FLASH, s.latency)?;
            }
            arm.write_word(FLASH + 16, 128)?;
            if self.capture(arm)? != *s {
                return Err("Flash recovery verification failed".into());
            }
            return Ok(());
        }
        Err("Flash still busy after timeout".into())
    }
}
