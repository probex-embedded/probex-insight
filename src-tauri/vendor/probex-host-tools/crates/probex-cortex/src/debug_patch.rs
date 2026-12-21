// SPDX-License-Identifier: BSD-3-Clause
//! Attached, single-domain FLM execution. Never attach, reset,
//! run programming hooks, select a different AP, or call EraseChip.
use super::*;
use std::cell::Cell;

#[path = "debug_context.rs"]
mod context;
#[path = "debug_controller.rs"]
mod controller;
use crate::debug_mcu::Core;
use controller::Controller;

#[derive(PartialEq)]
struct Snapshot {
    core: context::Snapshot,
    flash: controller::State,
}
impl Arm<'_> {
    fn patch_guard(
        &mut self,
        reset: &Cell<bool>,
        core: Core,
        controller: Controller<'_>,
    ) -> Result<Snapshot, String> {
        Ok(Snapshot {
            core: self.core_snapshot(reset, core)?,
            flash: controller.capture(self)?,
        })
    }
    /// `images` contains complete replacement sectors, in planner order.
    /// A failed call never starts another FLM entry, including UnInit.
    pub fn debug_patch_sectors(
        &mut self,
        target: &DebugTarget,
        settings: &Settings,
        images: &[Segment],
        before: &BTreeMap<u32, Vec<u8>>,
        identity: &[u32; 5],
        preflight: bool,
    ) -> Result<(), String> {
        use crate::debug_mcu::identify;
        let part = u16::try_from(identity[0]).map_err(|_| "Invalid debug identity")?;
        let uid = &identity[2..];
        let loader = target.loader();
        let plan = &target.work(settings, images)?;
        if part != target.part() || identity[1] != loader.flash.size / 1024 || self.ap != 0 {
            return Err("Wrong debug target or capacity".into());
        }
        let reset = Cell::new(false);
        if !self.patch_halt(&reset)? {
            return Err("Debug FLM requires a halted target".into());
        }
        let cpuid = self.word(0xe000ed00)?;
        let policy = crate::debug_mcu::policy(part).ok_or("Unsupported debug device")?;
        let core = policy.algorithm.core;
        if !core.matches(cpuid) {
            return Err("Wrong debug core".into());
        }
        if core == Core::M33 && self.word(0xe000ed44)? != 0x200 {
            return Err("Unverified Armv8-M security domain".into());
        }
        let [code_addr, size_addr] = policy.signature();
        let controller = Controller::new(policy.controller, loader);
        let code_at_start = self.word(code_addr)?;
        if !policy.matches_code(code_at_start) {
            return Err("Unverified chip designer or identity".into());
        }
        let density_at_start = self.word(size_addr)?;
        let vendor_ok = |arm: &mut Self| -> Result<bool, String> {
            for (addr, mask, expected) in policy.designer_checks() {
                if arm.word(addr)? & mask != expected {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        if !vendor_ok(self)?
            || !target.accepts_density(density_at_start)
            || identify(code_at_start, density_at_start) != Some(part)
        {
            return Err("Unverified chip designer or identity".into());
        }
        let layout = &plan.layout;
        if images.is_empty() || images.len() != plan.sectors.len() {
            return Err("Expected complete debug sectors".into());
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
        let state = self.patch_guard(&reset, core, controller)?;
        controller.check(&state.flash, plan, loader.flash.start)?;
        let same_chip = |arm: &mut Self| -> Result<bool, String> {
            let base = policy.uid_base();
            Ok(arm.word(code_addr)? == code_at_start
                && arm.word(size_addr)? == density_at_start
                && vendor_ok(arm)?
                && policy.capacity(density_at_start) * 1024 == loader.flash.size
                && uid == [arm.word(base)?, arm.word(base + 4)?, arm.word(base + 8)?])
        };
        if !same_chip(self)? {
            return Err("Debug UID changed".into());
        }
        let result = self.with_debug_context(
            core,
            layout.ram,
            preflight,
            |arm| {
                if !same_chip(arm)? {
                    return Err("Target changed during debug FLM recovery".into());
                }
                arm.check_device_id(plan)?;
                controller.validate_environment(arm, &state.flash)
            },
            |arm| {
                if !same_chip(arm)? || arm.patch_guard(&reset, core, controller)? != state {
                    return Err("Debug FLM failed to restore peripherals".into());
                }
                Ok(())
            },
            |work, reset| {
                if work.patch_guard(reset, core, controller)? != state {
                    return Err("Debug context changed before upload".into());
                }
                work.upload_loader(loader, layout)?;
                let mut code = vec![0, 0xbe, 0xfd, 0xe7];
                code.extend(&loader.code);
                if work.read(layout.code, code.len())? != code {
                    return Err("FLM upload mismatch".into());
                }
                let call = |arm: &mut Self, entry, args, timeout| -> Result<(), String> {
                    if !arm.patch_halt(reset)?
                        || !same_chip(arm)?
                        || arm.patch_guard(reset, core, controller)? != state
                    {
                        return Err("Target changed before FLM entry".into());
                    }
                    let value =
                        arm.call_entry(loader, layout, entry, args, timeout, Some(reset))?;
                    if arm.word(DFSR)? != 2
                        || !arm.patch_halt(reset)?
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
                                    reset,
                                ),
                                "Restoring Flash controller",
                            );
                        }
                        return error;
                    }
                    Ok(())
                };
                let init = |arm: &mut Self, mode| {
                    call(arm, loader.init, [loader.flash.start, 0, mode], 5000)
                };
                let finish = |arm: &mut Self, mode| call(arm, uninit, [mode, 0, 0], 5000);
                if let Some(check) = loader.check_range {
                    init(work, 3)?;
                    for s in &plan.sectors {
                        call(work, check, [s.start, s.size, 0], loader.program_ms)?;
                    }
                    finish(work, 3)?;
                }
                for part in images {
                    let s = part.region;
                    init(work, 1)?;
                    if work.read(s.start, s.size as usize)? != before[&s.start]
                        || work.patch_guard(reset, core, controller)? != state
                    {
                        return Err("Sector or context changed before debug erase".into());
                    }
                    call(work, loader.erase_sector, [s.start, 0, 0], loader.erase_ms)?;
                    finish(work, 1)?;
                    if work
                        .read(s.start, s.size as usize)?
                        .iter()
                        .any(|&b| b != 255)
                    {
                        return Err("Debug erase failed verification".into());
                    }
                    init(work, 2)?;
                    for (i, bytes) in part.bytes.chunks_exact(loader.page as usize).enumerate() {
                        if bytes.iter().all(|&b| b == 255) {
                            continue;
                        }
                        if !work.patch_halt(reset)? {
                            return Err("Lost halt before FLM buffer upload".into());
                        }
                        work.write(layout.buffer, bytes)?;
                        if work.read(layout.buffer, bytes.len())? != bytes {
                            return Err("Debug FLM buffer mismatch".into());
                        }
                        call(
                            work,
                            loader.program_page,
                            [s.start + i as u32 * loader.page, loader.page, layout.buffer],
                            loader.program_ms,
                        )?;
                    }
                    finish(work, 2)?;
                    if work.read(s.start, s.size as usize)? != part.bytes {
                        return Err("Debug sector verification failed".into());
                    }
                }
                Ok(())
            },
        );
        result?;
        if !preflight {
            if !self.patch_halt(&reset)? || self.word(DFSR)? != 2 {
                return Err("Unexpected stop before debug FLM cleanup".into());
            }
            self.write_word(DFSR, 2)?;
            if self.word(DFSR)? != 0 {
                return Err("Unexpected stop after FLM".into());
            }
        }
        Ok(())
    }
}
