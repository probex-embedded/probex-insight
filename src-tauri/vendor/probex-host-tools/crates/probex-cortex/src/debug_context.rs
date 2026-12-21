// SPDX-License-Identifier: BSD-3-Clause
//! Single-domain core and work RAM preservation. No Flash controller access.
use super::*;
use crate::debug_mcu::Core;
const FP_CTRL: u32 = 0xe0002000;

#[derive(PartialEq)]
pub(super) struct Snapshot {
    fp: u32,
    ccr: u32,
    vtor: u32,
    demcr: u32,
}

impl Core {
    pub(super) fn faulted(self, arm: &mut Arm<'_>) -> Result<bool, String> {
        Ok(self == Self::M3 && (arm.word(0xe000ed28)? != 0 || arm.word(0xe000ed2c)? != 0))
    }
}

impl Arm<'_> {
    fn patch_registers(&mut self) -> Result<Vec<u32>, String> {
        let ops: Vec<_> = (0..=18).chain([20]).map(Reg::Read).collect();
        let values = self.regs(&ops)?;
        if values.len() != ops.len() {
            return Err("Incomplete register snapshot".into());
        }
        Ok(values)
    }

    // S_RESET_ST is read-to-clear. Never write an old context over a new boot.
    pub(super) fn patch_halt(&mut self, reset: &Cell<bool>) -> Result<bool, String> {
        let dhcsr = self.word(DHCSR)?;
        if dhcsr & (1 << 25) != 0 {
            reset.set(true);
            return Err("Reset during debug FLM".into());
        }
        Ok(dhcsr & 0x037f000d == 0x30001)
    }

    pub(super) fn core_snapshot(
        &mut self,
        reset: &Cell<bool>,
        core: Core,
    ) -> Result<Snapshot, String> {
        if !self.patch_halt(reset)?
            || !core.matches(self.word(0xe000ed00)?)
            || self.word(0xe000ed04)? & 0x9efff1ff != 0
            || core.faulted(self)?
            || self.word(0xe000edfc)? & (1 << 24) != 0
            || matches!(core, Core::M3 | Core::M23)
                && self.word(0xe000ed90)? & 0xff00 != 0
                && self.word(0xe000ed94)? & 1 != 0
        {
            return Err("Unsafe halt, trace, MPU or exception state for debug FLM".into());
        }
        // FPB v1 code comparators cannot match the SRAM loader. Reject
        // remapping and unreviewed FPB revisions.
        let fp = self.word(FP_CTRL)?;
        if fp >> 28 != 0 && !(core == Core::M23 && fp >> 28 == 1)
            || core == Core::M3 && self.word(FP_CTRL + 4)? & 0x1fffffe0 != 0
        {
            return Err("FPB remap or unknown revision may interfere with debug FLM".into());
        }
        if core != Core::M3 && fp & 1 != 0 {
            // Baseline comparators can match SRAM. Never let a loader hit one.
            for i in 0..((fp >> 4) & 15) {
                let cmp = self.word(FP_CTRL + 8 + i * 4)?;
                if cmp & 1 != 0 && cmp & 0x20000000 != 0 {
                    return Err("Active SRAM breakpoint".into());
                }
            }
        }
        Ok(Snapshot {
            fp,
            ccr: self.word(0xe000ed14)?,
            vtor: if matches!(core, Core::M3 | Core::M23) {
                self.word(0xe000ed08)?
            } else {
                0
            },
            demcr: self.word(0xe000edfc)?,
        })
    }

    pub(super) fn save_context(
        &mut self,
        core: Core,
        ram: Range,
        state: &Snapshot,
    ) -> Result<SavedContext, String> {
        if (ram.start..ram.end() as u32).contains(&state.vtor) {
            return Err("Vector table overlaps the FLM work area".into());
        }
        let saved = self.patch_registers()?;
        let cause = self.word(DFSR)?;
        if core == Core::M23
            && (saved[13] != saved[17 + ((saved[19] >> 25) & 1) as usize]
                || saved[13] == 0
                || saved[13] & 3 != 0
                || saved[14] >= 0xff000000
                || matches!(
                    saved[14],
                    0xfeff_fffe | 0xfeff_ffff | 0xfefe_fefd | 0xfefe_fffd
                ))
            || core != Core::M3 && saved[19] & !0x03000001 != 0
            || saved[16] & 0x0720fdff != 0x01000000
            || saved[19] >> 24 & 1 != 0
            || !matches!(cause, 0 | 1 | 2 | 16)
            || ram.end() > u64::from(saved[13]) && saved[13] >= ram.start
        {
            return Err(
                "Debug FLM requires privileged Thumb thread mode and a separate stack".into(),
            );
        }

        let backup = self.read(ram.start, ram.size as usize)?;

        if self.patch_registers()? != saved || self.word(DFSR)? != cause {
            return Err("Debug context changed before upload".into());
        }
        Ok(SavedContext {
            registers: saved,
            ram,
            backup,
        })
    }
    pub(super) fn require_recovery_halt(
        &mut self,
        core: Core,
        reset: &Cell<bool>,
    ) -> Result<(), String> {
        let stopped = self.word(DHCSR)?;
        if stopped & (1 << 17) == 0 {
            let receipt = self
                .wire
                .arm_core_halt(self.clock, self.ap)
                .map_err(error)?;
            if receipt.reset_sticky {
                reset.set(true);
            }
        }
        if reset.get()
            || stopped & (1 << 25) != 0
            || self.word(DHCSR)? & 0x020e0001 != 0x20001
            || !core.matches(self.word(0xe000ed00)?)
        {
            return Err("Lost halt or reset during debug FLM".into());
        }
        // Register writes cannot undo exception entry or an active
        // exception in the NVIC. Never synthesize a return to thread mode.
        if self.word(0xe000ed04)? & 0x1ff != 0
            || self.patch_registers()?[16] & 0x1ff != 0
            || core.faulted(self)?
            || !self.patch_halt(reset)?
        {
            return Err("Unsafe exception state during FLM recovery".into());
        }

        Ok(())
    }
    pub(super) fn restore_context(&mut self, context: SavedContext) -> Result<(), String> {
        let SavedContext {
            registers: saved,
            ram,
            backup,
        } = context;
        let ram_restore = self.write(ram.start, &backup);
        let mut ops = vec![Reg::Write(20, saved[19])];
        for i in (0..=14).chain([17, 18, 16, 15]) {
            ops.push(Reg::Write(i, saved[i as usize]));
        }
        let registers = self.regs(&ops).map(|_| ());
        combine(ram_restore, registers, "Restoring registers")?;
        if self.read(ram.start, backup.len())? != backup || self.patch_registers()? != saved {
            return Err("Debug FLM failed to restore RAM or registers".into());
        }
        Ok(())
    }
}

pub(super) struct SavedContext {
    registers: Vec<u32>,
    ram: Range,
    backup: Vec<u8>,
}
