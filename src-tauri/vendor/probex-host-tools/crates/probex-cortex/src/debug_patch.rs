// SPDX-License-Identifier: BSD-3-Clause
//! Attached, single-domain FLM execution. Never attach, reset,
//! run programming hooks, select a different AP, or call EraseChip.
use super::*;
use std::cell::Cell;

const FP_CTRL: u32 = 0xe0002000;
#[path = "debug_controller.rs"]
mod controller;
use controller::Controller;

#[derive(PartialEq)]
struct Snapshot {
    fp: u32,
    ccr: u32,
    vtor: u32,
    demcr: u32,
    flash: controller::State,
}

use crate::debug_mcu::Core;
impl Core {
    fn faulted(self, arm: &mut Arm<'_>) -> Result<bool, String> {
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
    fn patch_halt(&mut self, reset: &Cell<bool>) -> Result<bool, String> {
        let dhcsr = self.word(DHCSR)?;
        if dhcsr & (1 << 25) != 0 {
            reset.set(true);
            return Err("Reset during debug FLM".into());
        }
        Ok(dhcsr & 0x037f000d == 0x30001)
    }

    fn patch_guard(
        &mut self,
        reset: &Cell<bool>,
        core: Core,
        controller: Controller,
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
            return Err("Unsafe halt, trace, MPU, exception or Flash state for debug FLM".into());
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
            flash: controller.capture(self)?,
        })
    }

    /// `images` contains complete replacement sectors, in planner order.
    /// A failed call never starts another FLM entry, including UnInit.
    pub fn debug_patch_sectors(
        &mut self,
        loader: &Loader,
        plan: &FlashPlan,
        images: &[Segment],
        before: &BTreeMap<u32, Vec<u8>>,
        identity: &[u32; 5],
        preflight: bool,
    ) -> Result<(), String> {
        use crate::debug_mcu::{designer_checks, identify, loader_part, uid_base};
        let part = u16::try_from(identity[0]).map_err(|_| "Invalid debug identity")?;
        let uid = &identity[2..];
        let f0 = crate::debug_mcu::f0(part);
        let cpuid = self.word(0xe000ed00)?;
        let policy = crate::debug_mcu::policy(part).ok_or("Unsupported debug device")?;
        let core = policy.core;
        if !crate::debug_mcu::matches_cpu(part, cpuid)
            || (if f0 {
                !plan.debug_f0
            } else {
                plan.debug_flm_part != Some(loader_part(part))
            })
        {
            return Err("Unreviewed core or loader".into());
        }
        let [code_addr, size_addr] = crate::debug_mcu::signature(part);
        let controller = Controller {
            kind: policy.controller,
            size: loader.flash.size,
        };
        let density_at_start = self.word(size_addr)?;
        let code_at_start = self.word(code_addr)?;
        let vendor_ok = |arm: &mut Self| -> Result<bool, String> {
            for &(addr, mask, expected) in designer_checks(part) {
                if arm.word(addr)? & mask != expected {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        if !vendor_ok(self)? || identify(code_at_start, density_at_start) != Some(part) {
            return Err("Unverified chip designer or identity".into());
        }
        let layout = &plan.layout;
        if self.ap != 0
            || (controller.needs_check() && loader.check_range.is_none())
            || loader.external_flash
            || loader.fixed.is_some()
            || loader.pinned.is_some()
            || loader.erased != 255
            || layout.ram.start != if f0 { 0x20000100 } else { 0x20000000 }
            || layout.ram.size > 4096
            || images.is_empty()
            || images.len() != plan.sectors.len()
            || loader.page == 0
        {
            return Err("Unsupported debug loader or work area".into());
        }

        let uninit = loader.uninit.ok_or("FLM lacks UnInit")?;
        for (part, sector) in images.iter().zip(&plan.sectors) {
            if part.region != *sector
                || part.bytes.len() != sector.size as usize
                || !sector.size.is_multiple_of(loader.page)
                || before
                    .get(&sector.start)
                    .is_none_or(|b| b.len() != part.bytes.len())
            {
                return Err("Expected complete debug sectors".into());
            }
        }
        self.check_device_id(plan)?;
        let reset = Cell::new(false);
        let state = self.patch_guard(&reset, core, controller)?;
        controller.check(&state.flash, plan, loader.flash.start)?;
        let same_chip = |arm: &mut Self| -> Result<bool, String> {
            let density = arm.word(size_addr)?;
            let base = uid_base(part);
            Ok(density == density_at_start
                && arm.word(code_addr)? == code_at_start
                && vendor_ok(arm)?
                && (density & 0xffff) * 1024 == loader.flash.size
                && uid == [arm.word(base)?, arm.word(base + 4)?, arm.word(base + 8)?])
        };
        if !same_chip(self)? {
            return Err("Debug UID changed".into());
        }
        if (layout.ram.start..layout.ram.end() as u32).contains(&state.vtor) {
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
            || layout.ram.end() > u64::from(saved[13]) && saved[13] >= layout.ram.start
        {
            return Err(
                "Debug FLM requires privileged Thumb thread mode and a separate stack".into(),
            );
        }
        let ram = layout.ram;
        let backup = self.read(ram.start, ram.size as usize)?;
        if self.patch_registers()? != saved
            || self.word(DFSR)? != cause
            || self.patch_guard(&reset, core, controller)? != state
        {
            return Err("Debug context changed before upload".into());
        }
        if preflight {
            return Ok(());
        }
        let result = (|| {
            self.upload_loader(loader, layout)?;
            let mut code = vec![0, 0xbe, 0xfd, 0xe7];
            code.extend(&loader.code);
            if self.read(layout.code, code.len())? != code {
                return Err("FLM upload mismatch".into());
            }
            let call = |arm: &mut Self, entry, args, timeout| -> Result<(), String> {
                if !arm.patch_halt(&reset)?
                    || !same_chip(arm)?
                    || arm.patch_guard(&reset, core, controller)? != state
                {
                    return Err("Target changed before FLM entry".into());
                }
                let value = arm.call_entry(loader, layout, entry, args, timeout, Some(&reset))?;
                if arm.word(DFSR)? != 2
                    || !arm.patch_halt(&reset)?
                    || core.faulted(arm)?
                    || arm.word(0xe000ed04)? & 0x1ff != 0
                {
                    return Err("Unexpected debug FLM stop".into());
                }
                if value != 0 {
                    let error = Err(format!("Debug FLM entry +{entry:#x} returned {value:#x}"));
                    if value == 2
                        && (entry == loader.erase_sector || entry == loader.program_page)
                        && same_chip(arm)?
                    {
                        return combine(
                            error,
                            controller.recover_timeout(
                                arm,
                                &state.flash,
                                entry == loader.erase_sector,
                                args[0],
                                &reset,
                            ),
                            "Restoring Flash controller",
                        );
                    }
                    return error;
                }
                Ok(())
            };
            let init =
                |arm: &mut Self, mode| call(arm, loader.init, [loader.flash.start, 0, mode], 5000);
            let finish = |arm: &mut Self, mode| call(arm, uninit, [mode, 0, 0], 5000);
            if let Some(check) = loader.check_range {
                init(self, 3)?;
                for s in &plan.sectors {
                    call(self, check, [s.start, s.size, 0], loader.program_ms)?;
                }
                finish(self, 3)?;
            }
            for part in images {
                let s = part.region;
                init(self, 1)?;
                if self.read(s.start, s.size as usize)? != before[&s.start]
                    || self.patch_guard(&reset, core, controller)? != state
                {
                    return Err("Sector or context changed before debug erase".into());
                }
                call(self, loader.erase_sector, [s.start, 0, 0], loader.erase_ms)?;
                finish(self, 1)?;
                if self
                    .read(s.start, s.size as usize)?
                    .iter()
                    .any(|&b| b != 255)
                {
                    return Err("Debug erase failed verification".into());
                }
                init(self, 2)?;
                for (i, bytes) in part.bytes.chunks_exact(loader.page as usize).enumerate() {
                    if bytes.iter().all(|&b| b == 255) {
                        continue;
                    }
                    self.write(layout.buffer, bytes)?;
                    if self.read(layout.buffer, bytes.len())? != bytes {
                        return Err("Debug FLM buffer mismatch".into());
                    }
                    call(
                        self,
                        loader.program_page,
                        [s.start + i as u32 * loader.page, loader.page, layout.buffer],
                        loader.program_ms,
                    )?;
                }
                finish(self, 2)?;
                if self.read(s.start, s.size as usize)? != part.bytes {
                    return Err("Debug sector verification failed".into());
                }
            }
            Ok(())
        })();
        let restore = (|| {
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
                || !same_chip(self)?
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
                || !self.patch_halt(&reset)?
            {
                return Err("Unsafe exception state during FLM recovery".into());
            }
            self.check_device_id(plan)?;
            let ram_restore = self.write(ram.start, &backup);
            let mut ops = vec![Reg::Write(20, saved[19])];
            for i in (0..=14).chain([17, 18, 16, 15]) {
                ops.push(Reg::Write(i, saved[i as usize]));
            }
            let registers = self.regs(&ops).map(|_| ());
            combine(ram_restore, registers, "Restoring registers")?;
            if self.read(ram.start, backup.len())? != backup
                || self.patch_registers()? != saved
                || self.patch_guard(&reset, core, controller)? != state
            {
                return Err("Debug FLM failed to restore RAM, registers or peripherals".into());
            }
            // DFSR is write-one-to-clear. Do not report the loader trap as
            // the next application breakpoint. The caller owns the stop.
            if result.is_ok() {
                self.write_word(DFSR, 2)?;
                if self.word(DFSR)? != 0 {
                    return Err("Unexpected stop after FLM".into());
                }
            }
            Ok(())
        })();
        combine(result, restore, "Restoring debug FLM context")
    }
}
