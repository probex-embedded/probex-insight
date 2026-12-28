// SPDX-License-Identifier: BSD-3-Clause
//! Cortex-M breakpoint ownership and displaced stepping for Tauri and WebUSB.
use crate::cortex_lifecycle::arm_pc;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

// Desktop may need to clean up after the script worker has stopped.
// Keep the original transport with the comparator, never infer it from APSEL.
#[derive(Clone, Copy)]
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(crate) struct PointTransport {
    pub clock_hz: u32,
    pub link: probex_cortex::programmer::ArmLink,
    pub route: Option<crate::cortex_lifecycle::DebugRoute>,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn recover_point(
    exchange: impl crate::cortex_bridge::ArmExchange + 'static,
    session: u32,
    token: u32,
    point: ArmBreakpoint,
    active: Option<crate::cortex_lifecycle::DebugRoute>,
) -> Result<(), String> {
    use probex_cortex::programmer::{Arm, ArmLink};
    let ap = point.ap();
    let transport = match point {
        ArmBreakpoint::Fpb { transport, .. } | ArmBreakpoint::Software { transport, .. } => {
            transport
        }
    };
    match (transport.route, active) {
        (None, None) => {}
        (Some(saved), Some(current))
            if saved.ap == ap
                && current.ap == ap
                && saved.port == current.port
                && matches!(transport.link, ArmLink::Swd) => {}
        _ => return Err("Breakpoint debug port changed before cleanup".into()),
    }
    let wire = crate::cortex_bridge::CortexWireBridge::borrowed(exchange);
    let mut arm = Arm::from_wire(Box::new(wire), transport.clock_hz, transport.link, ap, None);
    if let Some(route) = transport.route {
        route.bind(&mut arm)?;
    }
    arm_breakpoint_remove(&mut arm, session, ap, token)
}

#[derive(Clone, Copy)]
pub(crate) enum ArmBreakpoint {
    Fpb {
        owns_enable: bool,
        address: u32,
        ap: u8,
        register: u32,
        installed: u32,
        original: u32,
        #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
        transport: PointTransport,
    },
    Software {
        ap: u8,
        address: u32,
        original: u16,
        #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
        transport: PointTransport,
    },
}

impl ArmBreakpoint {
    fn ap(self) -> u8 {
        match self {
            Self::Fpb { ap, .. } | Self::Software { ap, .. } => ap,
        }
    }
}

type ArmBreakpoints = Mutex<HashMap<(u32, u32), ArmBreakpoint>>;
static ARM_BREAKPOINTS: OnceLock<ArmBreakpoints> = OnceLock::new();

pub(crate) fn arm_points(session: u32) -> Vec<(u32, ArmBreakpoint)> {
    ARM_BREAKPOINTS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .iter()
        .filter_map(|(&(owner, token), &point)| (owner == session).then_some((token, point)))
        .collect()
}

pub(crate) fn forget_arm_point(session: u32, token: u32) {
    ARM_BREAKPOINTS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .remove(&(session, token));
}

fn restore_arm_breakpoint(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    point: ArmBreakpoint,
) -> Result<(), String> {
    match point {
        ArmBreakpoint::Fpb {
            register,
            original,
            installed,
            ..
        } => {
            // Temporary removal for stepping keeps FP_CTRL enabled.
            let current = arm.word(register)?;
            if current == original {
                return Ok(());
            }
            if current != installed {
                return Err("FPB comparator ownership changed".into());
            }
            arm.write_word(register, original)?;
            if arm.word(register)? != original {
                return Err("FPB restore failed".into());
            }
            Ok(())
        }
        ArmBreakpoint::Software {
            address, original, ..
        } => {
            let aligned = address & !3;
            let offset = (address - aligned) as usize;
            let mut word = [0u8; 4];
            arm.debug_memory(aligned, &mut word, true)?;
            if word[offset..offset + 2] == original.to_le_bytes() {
                return Ok(());
            }
            if word[offset..offset + 2] != [0, 0xbe] {
                return Err("Software breakpoint instruction changed".into());
            }
            word[offset..offset + 2].copy_from_slice(&original.to_le_bytes());
            arm.debug_memory(aligned, &mut word, false)?;
            arm.debug_memory(aligned, &mut word, true)?;
            if word[offset..offset + 2] != original.to_le_bytes() {
                return Err("Software breakpoint restore failed".into());
            }
            let _ = arm.write_word(0xe000_ef50, 0); // best-effort ICIALLU after code patch
            Ok(())
        }
    }
}

fn require_uncached_code_patch(arm: &mut probex_cortex::programmer::Arm<'_>) -> Result<(), String> {
    // MEM-AP readback alone cannot prove CPU fetch sees the patched instruction.
    if arm.word(0xe000_ed14)? & ((1 << 16) | (1 << 17)) != 0 {
        return Err(
            "RAM software breakpoints require disabled Cortex-M caches; use hardware FPB".into(),
        );
    }
    Ok(())
}

pub(crate) fn arm_breakpoint_install(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
    token: u32,
    address: u32,
    transport: PointTransport,
    allow_sram: bool,
) -> Result<serde_json::Value, String> {
    let key = (session, token);
    let registry = ARM_BREAKPOINTS.get_or_init(|| Mutex::new(HashMap::new()));
    arm_breakpoint_remove(arm, session, ap, token)?;
    let address = address & !1;
    match arm.prepare_breakpoint(address)? {
        Some((register, original, enabled, installed)) => {
            // Every slot on the same AP inherits the original enable state so
            // teardown works in any order, including after a failed install.
            let owns_enable = enabled
                || arm_points(session).iter().any(|(_, point)| {
                    point.ap() == ap
                        && matches!(
                            point,
                            ArmBreakpoint::Fpb {
                                owns_enable: true,
                                ..
                            }
                        )
                });
            registry.lock().unwrap().insert(
                key,
                ArmBreakpoint::Fpb {
                    owns_enable,
                    address,
                    ap,
                    register,
                    installed,
                    original,
                    transport,
                },
            );
            if let Err(error) = arm.configure_breakpoint(register, installed, enabled) {
                arm_breakpoint_remove(arm, session, ap, token)
                    .map_err(|restore| format!("{error}, rollback failed: {restore}"))?;
                return Err(error);
            }
            Ok(serde_json::json!({
                "register": register, "enabled": enabled, "software": false
            }))
        }
        None => {
            if !allow_sram || !(0x2000_0000..0x4000_0000).contains(&address) {
                return Err(
                    "No FPB comparator and address is outside verified Cortex-M SRAM".into(),
                );
            }
            if !thumb_core(arm)?.supported() || arm.word(0xe000_edf0)? & (1 << 20) != 0 {
                return Err("SRAM BKPT requires a known single-domain core".into());
            }
            require_uncached_code_patch(arm)?;
            let aligned = address & !3;
            let offset = (address - aligned) as usize;
            let mut original_word = [0u8; 4];
            if let Err(error) = arm.debug_memory(aligned, &mut original_word, true) {
                return Err(format!(
                    "Cortex breakpoint at {address:#010x} failed (software read: {error})"
                ));
            }
            let original = [original_word[offset], original_word[offset + 1]];
            if original[1] == 0xbe {
                return Err("Existing BKPT instruction".into());
            }
            let mut patch = original_word;
            patch[offset] = 0x00;
            patch[offset + 1] = 0xbe;
            let point = ArmBreakpoint::Software {
                ap,
                address,
                original: u16::from_le_bytes(original),
                transport,
            };
            registry.lock().unwrap().insert(key, point);
            let result = (|| -> Result<(), String> {
                arm.debug_memory(aligned, &mut patch, false)?;
                let mut verify = [0; 4];
                arm.debug_memory(aligned, &mut verify, true)?;
                if verify != patch {
                    return Err("BKPT readback mismatch".into());
                }
                Ok(())
            })();
            if let Err(error) = result {
                arm_breakpoint_remove(arm, session, ap, token)
                    .map_err(|restore| format!("{error}, rollback failed: {restore}"))?;
                return Err(error);
            }
            let _ = arm.write_word(0xe000_ef50, 0);
            Ok(serde_json::json!({
                "address": address, "software": true
            }))
        }
    }
}

pub(crate) fn release_fpb(session: u32, token: u32, point: ArmBreakpoint) -> bool {
    matches!(
        point,
        ArmBreakpoint::Fpb {
            owns_enable: true,
            ..
        }
    ) && !arm_points(session).into_iter().any(|(id, other)| {
        id != token && other.ap() == point.ap() && matches!(other, ArmBreakpoint::Fpb { .. })
    })
}

pub(crate) fn arm_breakpoint_remove(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
    token: u32,
) -> Result<(), String> {
    let point = ARM_BREAKPOINTS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .get(&(session, token))
        .copied();
    let Some(point) = point else { return Ok(()) };
    let result = (|| {
        if point.ap() != ap {
            arm.select_ap(point.ap())?;
        }
        restore_arm_breakpoint(arm, point)?;
        if release_fpb(session, token, point) {
            use probex_cortex::programmer::FP_CTRL;
            arm.write_word(FP_CTRL, 2)?;
            if arm.word(FP_CTRL)? & 1 != 0 {
                return Err("FP_CTRL restore failed".into());
            }
        }
        forget_arm_point(session, token);
        Ok(())
    })();
    if point.ap() != ap {
        arm.select_ap(ap)?;
    }
    result
}

pub(crate) fn arm_breakpoints_clear(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
) -> Result<(), String> {
    let mut result = Ok(());
    for (token, _) in arm_points(session) {
        let removed = arm_breakpoint_remove(arm, session, ap, token);
        if removed.is_err() {
            // Re-establish the requested AP before touching any other slot.
            arm.select_ap(ap)?;
            result = result.and(removed);
        }
    }
    result
}

// A failed multi-register write can leave flags or a GPR changed with the old
// PC. A later Run must not silently execute the instruction a second time.
static INCOMPLETE_STEPS: OnceLock<Mutex<HashSet<(u32, u8)>>> = OnceLock::new();

fn thumb_registers(arm: &mut probex_cortex::programmer::Arm<'_>) -> Result<[u32; 17], String> {
    let ops: Vec<_> = (0..17).map(probex_core::ArmCoreRegOp::Read).collect();
    arm.regs(&ops)?
        .try_into()
        .map_err(|_| "Incomplete Thumb snapshot".to_owned())
}

fn thumb_core(
    arm: &mut probex_cortex::programmer::Arm<'_>,
) -> Result<crate::thumb_step::Core, String> {
    let mut core = crate::thumb_step::Core {
        cpuid: arm.word(0xe000_ed00)?,
        pfr1: None,
    };
    if core.access() == crate::thumb_step::Access::ReadPfr1 {
        core.pfr1 = Some(arm.word(0xe000_ed44)?);
    }
    Ok(core)
}

fn simulate_breakpoint(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
    pc: u32,
    point: ArmBreakpoint,
) -> Result<bool, String> {
    if arm.word(0xe000_ed30)? & 31 != 2 {
        return Ok(false);
    }
    if let ArmBreakpoint::Fpb {
        register,
        installed,
        ..
    } = point
    {
        let ctrl = arm.word(0xe000_2000)?;
        if ctrl & 1 == 0
            || probex_cortex::programmer::fpb_encoding(ctrl, pc) != Some(installed)
            || arm.word(register)? != installed
        {
            return Err("FPB comparator ownership changed".into());
        }
    }
    let core = thumb_core(arm)?;
    if pc >= 0x4000_0000 || !core.supported() {
        return Ok(false);
    }
    let ccr = arm.word(0xe000_ed14)?;
    if core.fetch_barrier(arm.word(0xe000_edf0)?, ccr).is_some() {
        return Ok(false);
    }
    let instruction = match point {
        ArmBreakpoint::Fpb { .. } => (arm.word(pc & !3)? >> ((pc & 2) * 8)) as u16,
        ArmBreakpoint::Software { original, .. } => {
            if (arm.word(pc & !3)? >> ((pc & 2) * 8)) as u16 != 0xbe00 {
                return Err("Software breakpoint instruction changed".into());
            }
            original
        }
    };
    let wide = if core.access() == crate::thumb_step::Access::Wide
        && crate::thumb_step::needs_suffix(instruction)
        && pc < 0x3fff_fffe
    {
        Some((arm.word((pc + 2) & !3)? >> (((pc + 2) & 2) * 8)) as u16)
    } else {
        None
    };
    let stop = crate::thumb_step::Stop {
        core,
        wide,
        pc,
        instruction,
        ccr,
        regs: thumb_registers(arm)?,
        dhcsr: arm.word(0xe000_edf0)?,
        dfsr: arm.word(0xe000_ed30)?,
        icsr: arm.word(0xe000_ed04)?,
    };
    let Some(plan) = stop.plan() else {
        return Ok(false);
    };
    // A script, another debugger or a bus master can change code without
    // altering the halted register set. Recheck ownership and both halfwords.
    let live = match point {
        ArmBreakpoint::Fpb {
            register,
            installed,
            ..
        } => {
            let ctrl = arm.word(0xe000_2000)?;
            if ctrl & 1 == 0
                || probex_cortex::programmer::fpb_encoding(ctrl, pc) != Some(installed)
                || arm.word(register)? != installed
            {
                return Err("FPB comparator ownership changed".into());
            }
            instruction
        }
        ArmBreakpoint::Software { .. } => 0xbe00,
    };
    if thumb_core(arm)? != core
        || (arm.word(pc & !3)? >> ((pc & 2) * 8)) as u16 != live
        || (wide.is_some()
            && Some((arm.word((pc + 2) & !3)? >> (((pc + 2) & 2) * 8)) as u16) != wide)
        || thumb_registers(arm)? != stop.regs
        || arm.word(0xe000_ed30)? != 2
        || arm.word(0xe000_ed04)? != stop.icsr
        || arm.word(0xe000_ed14)? != ccr
        || arm.word(0xe000_edf0)? & 0x037f0005 != 0x30001
    {
        return Err("Thumb stop changed before writeback".into());
    }
    let ops: Vec<_> = plan
        .writes
        .iter()
        .map(|&(i, v)| probex_core::ArmCoreRegOp::Write(i, v))
        .collect();
    let incomplete = INCOMPLETE_STEPS.get_or_init(Default::default);
    incomplete.lock().unwrap().insert((session, ap));
    arm.regs(&ops)?;
    if thumb_registers(arm)? != plan.after || arm.word(0xe000_edf0)? & 0x037f_0005 != 0x30001 {
        return Err("Unconfirmed Thumb register step. Reconnect and inspect registers".into());
    }
    arm.write_word(0xe000_ed30, 2)?;
    if arm.word(0xe000_ed30)? & 31 != 0 {
        return Err("Unexpected Thumb stop event".into());
    }
    incomplete.lock().unwrap().remove(&(session, ap));
    Ok(true)
}

pub(crate) fn forget_thumb_steps(session: u32) {
    if let Some(pending) = INCOMPLETE_STEPS.get() {
        pending
            .lock()
            .unwrap()
            .retain(|(owner, _)| *owner != session);
    }
}

pub(crate) fn step_over_breakpoint(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
    explicit_step: bool,
) -> Result<Option<u32>, String> {
    if INCOMPLETE_STEPS
        .get()
        .is_some_and(|pending| pending.lock().unwrap().contains(&(session, ap)))
    {
        return Err("Unconfirmed Thumb step. Reconnect and inspect registers".into());
    }
    let points = arm_points(session);
    if !points.iter().any(|(_, p)| p.ap() == ap) {
        return Ok(None);
    }
    if points
        .iter()
        .any(|(_, p)| matches!(p,ArmBreakpoint::Software{ap:owner,..} if *owner==ap))
    {
        require_uncached_code_patch(arm)?;
    }
    let pc = arm_pc(arm)?;
    for (_, point) in points {
        let address = match point {
            ArmBreakpoint::Software { address, .. } | ArmBreakpoint::Fpb { address, .. } => address,
        };
        if point.ap() != ap || address != pc {
            continue;
        }
        if simulate_breakpoint(arm, session, ap, pc, point)? {
            return Ok(Some(1));
        }
        if !explicit_step
            && matches!(point, ArmBreakpoint::Fpb { .. })
            && arm.word(0xe000_ed30)? & 31 != 2
        {
            return Ok(None);
        }
        let pending = INCOMPLETE_STEPS.get_or_init(Default::default);
        pending.lock().unwrap().insert((session, ap));
        restore_arm_breakpoint(arm, point)?;
        let step = arm.step_with_dfsr();
        if step.is_err() {
            arm.halt()?;
        }
        let original = match point {
            ArmBreakpoint::Fpb {
                register,
                installed,
                original,
                ..
            } => {
                if arm.word(register)? != original {
                    return Err("FPB slot changed during step".into());
                }
                arm.configure_breakpoint(register, installed, false)?;
                let cause = step?;
                pending.lock().unwrap().remove(&(session, ap));
                return Ok(Some(cause));
            }
            ArmBreakpoint::Software { original, .. } => original,
        };
        let aligned = address & !3;
        let offset = (address - aligned) as usize;
        let mut bytes = [0; 4];
        arm.debug_memory(aligned, &mut bytes, true)?;
        if bytes[offset..offset + 2] != original.to_le_bytes() {
            return Err("Instruction changed during step".into());
        }
        bytes[offset..offset + 2].copy_from_slice(&[0, 0xbe]);
        arm.debug_memory(aligned, &mut bytes, false)?;
        arm.debug_memory(aligned, &mut bytes, true)?;
        if bytes[offset..offset + 2] != [0, 0xbe] {
            return Err("Failed to rearm BKPT".into());
        }
        let _ = arm.write_word(0xe000_ef50, 0);
        let cause = step?;
        pending.lock().unwrap().remove(&(session, ap));
        return Ok(Some(cause));
    }
    Ok(None)
}

pub(crate) fn resume_from_point(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session_id: u32,
    ap: u8,
) -> Result<bool, String> {
    let interrupted =
        step_over_breakpoint(arm, session_id, ap, false)?.is_some_and(|cause| cause != 1);
    let halted = if interrupted {
        true
    } else {
        match arm.resume_and_poll()? {
            Some(cause) if cause & 0x1f == 0 => return Err("Cortex-M resume failed".into()),
            cause => cause.is_some(),
        }
    };
    Ok(halted)
}
pub(crate) fn step_from_point(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session_id: u32,
    ap: u8,
) -> Result<(u32, u32), String> {
    let (dfsr, pc) = match step_over_breakpoint(arm, session_id, ap, true)? {
        Some(cause) => (cause, arm_pc(arm)?),
        None => match arm.try_step_with_registers()? {
            Some((cause, regs)) => (cause, regs[15] & !1),
            None => (arm.step_with_dfsr()?, arm_pc(arm)?),
        },
    };
    Ok((dfsr, pc))
}
