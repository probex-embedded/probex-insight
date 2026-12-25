// SPDX-License-Identifier: BSD-3-Clause
//! Rust-side entry point for the vendored probex-cortex programming engine.

use crate::cortex_bridge::{
    exchange_channel, ChannelExchange, CortexWireBridge, ExchangeReply, FrameRequest,
};
#[cfg(test)]
use crate::cortex_lifecycle::arm_reset_halt;
use crate::cortex_lifecycle::{arm_pc, Command, Lifecycle};
#[cfg(test)]
use crate::cortex_program::validate_security_state;
use crate::cortex_program::{
    catalog_devices_response, pack_catalog, run_program, CortexCatalogDevice, CortexProgramRequest,
};
use crate::cortex_security::{read_security_views, ApPort, SecurityViewSnapshot};
use crate::probex_usb::ProbeXUsbState;
use probex_core::ArmDapBatchTransport;
use probex_cortex::catalog::Catalog;
#[cfg(test)]
use probex_cortex::profile::Profile;
#[cfg(test)]
use probex_cortex::programmer::{program, program_sequence, program_with_cancel};
use probex_cortex::programmer::{ArmLink, Progress};
#[cfg(test)]
use probex_cortex::{
    programmer::{CortexSecurityState, FlashMethod},
    Range, Segment,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Copy)]
pub(crate) enum ArmBreakpoint {
    Fpb {
        owns_enable: bool,
        address: u32,
        ap: u8,
        register: u32,
        installed: u32,
        original: u32,
        clock_hz: u32,
    },
    Software {
        ap: u8,
        address: u32,
        original: u16,
        clock_hz: u32,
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

/// Read secure and non-secure banked registers through one explicitly selected
/// AP. The caller holds the programming lease and has halted the core.
#[tauri::command]
pub async fn cortex_security_snapshot(
    app: AppHandle,
    session_id: u32,
    clock_hz: u32,
    ap: u8,
    ap_base: Option<u64>,
    transport: Option<String>,
) -> Result<SecurityViewSnapshot, String> {
    let transport = match transport
        .as_deref()
        .unwrap_or("swd")
        .to_ascii_lowercase()
        .as_str()
    {
        "swd" => ArmDapBatchTransport::Swd,
        "jtag" => ArmDapBatchTransport::Jtag,
        other => return Err(format!("Unsupported Cortex transport {other}")),
    };
    let (exchange, requests) = exchange_channel();
    let transport_app = app.clone();
    std::thread::Builder::new()
        .name("cortex-security-transport".into())
        .spawn(move || {
            if let Err(error) = pump(transport_app, session_id, requests) {
                eprintln!("cortex security transport: {error}");
            }
        })
        .map_err(|error| format!("Unable to start Cortex security transport: {error}"))?;
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("cortex-security-snapshot".into())
        .spawn(move || {
            let mut bridge = CortexWireBridge::new(exchange);
            let port = ap_base.map_or(ApPort::AdiV5(ap), ApPort::AdiV6);
            let result = read_security_views(&mut bridge, transport, clock_hz, port);
            let _ = done_tx.send(result);
        })
        .map_err(|error| format!("Unable to start Cortex security snapshot: {error}"))?;
    done_rx
        .await
        .map_err(|_| "Cortex security snapshot stopped without a result".to_string())?
}

pub(crate) struct ScriptJob {
    pub command: Command,
    pub pack: Option<PathBuf>,
    pub owner: Option<Weak<()>>,
    pub reply: tokio::sync::oneshot::Sender<Result<u32, String>>,
}

// Only the interpreter thread changes the owner, between commands. The
// transport verifies the weak lease on every frame, including cleanup.
struct ScriptExchange(AppHandle, u32, Arc<Mutex<Option<Weak<()>>>>);
impl crate::cortex_bridge::ArmExchange for ScriptExchange {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<ExchangeReply, String> {
        let usb = self.0.state::<ProbeXUsbState>();
        let owner = self
            .2
            .lock()
            .map_err(|_| "Script owner unavailable")?
            .clone();
        let (status, body) = tauri::async_runtime::block_on(usb.cortex_owned_exchange(
            self.1,
            owner.as_ref(),
            tunnel,
            opcode,
            body,
            timeout_ms,
        ))?;
        Ok(ExchangeReply { status, body })
    }
}

// Arm owns a non-Send script context. Keep it on one thread until the USB
// handle drops, and only hold cortex_operation during individual commands.
pub(crate) fn script_worker(app: AppHandle, session: u32) -> Result<Sender<ScriptJob>, String> {
    let (tx, rx) = std::sync::mpsc::channel::<ScriptJob>();
    std::thread::Builder::new()
        .name("cortex-script".into())
        .spawn(move || {
            let mut state = None;
            let current = Arc::new(Mutex::new(None));
            for ScriptJob {
                command,
                pack,
                owner,
                reply,
            } in rx
            {
                // GDB has no interactive query dialog. Unanswered requests
                // must fail immediately without choosing a default.
                let interactive = owner.is_none();
                *current.lock().unwrap() = owner;
                let result = Lifecycle::execute(
                    &mut state,
                    command,
                    pack.as_deref(),
                    || ScriptExchange(app.clone(), session, current.clone()),
                    |q| {
                        if interactive {
                            report_progress(&app, Progress::Query(q))
                        }
                    },
                );
                if reply.send(result).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(tx)
}

#[tauri::command]
pub async fn cortex_lifecycle(
    app: AppHandle,
    session_id: u32,
    request: Command,
) -> Result<u32, String> {
    let usb = app.state::<ProbeXUsbState>();
    let _operation = usb.cortex_operation.lock().await;
    let pack = match &request {
        Command::Attach { target } => target
            .pack_id
            .as_deref()
            .map(|id| installed_pack_path(&app, id))
            .transpose()?,
        _ => None,
    };
    let reset = matches!(request, Command::ResetHalt);
    let ap = match &request {
        Command::Attach { target } => Some(u32::from(target.ap)),
        _ => None,
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    usb.send_script(
        &app,
        session_id,
        ScriptJob {
            command: request,
            pack,
            owner: None,
            reply: tx,
        },
    )
    .await?;
    let result = rx.await.map_err(|_| "Cortex script worker terminated")?;
    if ap.is_some() && result.is_err() {
        usb.discard_script(session_id).await;
    }
    if reset || ap.is_some() {
        use crate::debug_engine::Target;
        let target = if reset && result.is_ok() {
            Target::Halted
        } else {
            Target::Uncertain
        };
        usb.cortex_debug_update_state(
            session_id,
            false,
            Some(target),
            ap.filter(|_| result.is_ok()),
            true,
        )
        .await?;
    }
    result
}

pub(crate) async fn generic_gdb_reset(
    app: AppHandle,
    session: u32,
    owner: Weak<()>,
    config: crate::gdb_server::ArmGdb,
) -> Result<u32, String> {
    tokio::task::spawn_blocking(move || {
        let exchange = ScriptExchange(app, session, Arc::new(Mutex::new(Some(owner))));
        let mut arm = probex_cortex::programmer::Arm::from_wire(
            Box::new(CortexWireBridge::borrowed(exchange)),
            config.clock_hz,
            config.link(),
            config.ap,
            None,
        );
        crate::cortex_lifecycle::reset_halt_with_reconnect(
            &mut arm,
            std::time::Duration::from_secs(3),
            config.psoc6,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn pump_debug(
    app: AppHandle,
    session: u32,
    requests: Receiver<FrameRequest>,
) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("Unable to start Cortex debug transport: {error}"))?;
    while let Ok(request) = requests.recv() {
        let state = app.state::<ProbeXUsbState>();
        let result = runtime.block_on(state.cortex_debug_exchange(
            session,
            request.tunnel,
            request.opcode,
            &request.body,
            request.timeout_ms,
        ));
        let _ = request
            .reply
            .send(result.map(|(status, body)| ExchangeReply { status, body }));
    }
    Ok(())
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

fn arm_breakpoint_install(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
    token: u32,
    address: u32,
    clock_hz: u32,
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
                    clock_hz,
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
                clock_hz,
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

fn arm_breakpoint_remove(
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

fn arm_breakpoints_clear(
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

fn step_over_breakpoint(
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

mod apv2;

/// Execute one Cortex-M debug operation through the Rust host-tools engine.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn cortex_debug_arm(
    app: AppHandle,
    session_id: u32,
    clock_hz: u32,
    ap: u8,
    link: Option<String>,
    action: String,
    apv2_base: Option<u64>,
    apv2_action: Option<probex_core::Apv2Action>,
    register_ops: Option<Vec<probex_core::ArmCoreRegOp>>,
    point_op: Option<probex_core::ArmNativeOp>,
    psoc6: Option<bool>,
    programming: Option<bool>,
    patch: Option<crate::cortex_patch::Request>,
    part: Option<u32>,
    allow_sram: Option<bool>,
    selector: Option<u8>,
    value: Option<u32>,
    address: Option<u32>,
    length: Option<u32>,
    data: Option<Vec<u8>>,
    token: Option<u32>,
) -> Result<serde_json::Value, String> {
    use probex_core::ArmCoreRegOp;
    use probex_cortex::programmer::Arm;
    let psoc6 = psoc6 == Some(true) && action == "reset_halt" && matches!(ap, 1 | 2);
    let link = match link
        .as_deref()
        .unwrap_or("swd")
        .to_ascii_lowercase()
        .as_str()
    {
        "swd" => ArmLink::Swd,
        "jtag" if psoc6 => ArmLink::Jtag { bypass_ir_bits: 18 },
        "jtag" => ArmLink::Jtag { bypass_ir_bits: 0 },
        other => return Err(format!("Unsupported Cortex link {other}")),
    };
    if clock_hz == 0 {
        return Err("Cortex debug clock must be nonzero".into());
    }
    // Keep multi-frame read/modify/write sequences under one owner.
    let usb = app.state::<ProbeXUsbState>();
    let _operation = usb.cortex_operation.lock().await;
    let programming = programming.unwrap_or(false);
    if programming
        && !matches!(
            action.as_str(),
            "halt"
                | "resume"
                | "status"
                | "reset_halt"
                | "registers"
                | "write_register"
                | "read_memory"
                | "write_memory"
                | "debug_patch"
        )
    {
        return Err("Invalid loader operation".into());
    }
    use probex_core::Apv2Action::*;
    let extension = matches!(
        action.as_str(),
        "register_batch" | "native_point" | "native_caps"
    );
    if extension && apv2_base.is_some_and(|base| base & 4095 != 0 || base >> 52 != 0) {
        return Err("Invalid ADIv6 MEM-AP component base".into());
    }
    let native = match (action.as_str(), apv2_base, apv2_action) {
        ("apv2", Some(base), Some(op)) if base & 4095 == 0 && base >> 52 == 0 => {
            Some((usb.arm_native_state(session_id).await?, base, op))
        }
        ("apv2", _, _) => return Err("Invalid APv2 operation or component base".into()),
        (_, _, None) if extension => None,
        (_, None, None) => None,
        _ => return Err("APv2 parameters require an APv2 operation".into()),
    };
    let control_state =
        if (extension || matches!(action.as_str(), "resume" | "step")) && !programming {
            Some(usb.arm_native_state(session_id).await?)
        } else {
            None
        };
    let point_change =
        action == "native_point" && !matches!(point_op, Some(probex_core::ArmNativeOp::Inventory));
    let controls = point_change
        || matches!(apv2_action, Some(Halt | Resume | Step | StepRegisters))
        || (action == "debug_patch" && patch.as_ref().is_some_and(|p| !p.preflight))
        || matches!(
            action.as_str(),
            "halt" | "step" | "resume" | "reset_halt" | "select_ap"
        );
    let mutated = controls
        || (matches!(action.as_str(), "register_batch" | "thumb_register_batch")
            && register_ops
                .as_ref()
                .is_some_and(|ops| ops.iter().any(|op| matches!(op, ArmCoreRegOp::Write(..)))))
        || matches!(
            action.as_str(),
            "write_register" | "write_memory" | "thumb_store"
        );
    let (exchange, requests) = exchange_channel();
    let transport_app = app.clone();
    std::thread::Builder::new()
        .name("cortex-debug-transport".into())
        .spawn(move || {
            let exchange_frames = if programming { pump } else { pump_debug };
            if let Err(error) = exchange_frames(transport_app, session_id, requests) {
                eprintln!("cortex debug transport: {error}");
            }
        })
        .map_err(|error| format!("Unable to start Cortex debug transport: {error}"))?;
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("cortex-debug-engine".into())
        .spawn(move || {
            let result = (|| -> Result<(serde_json::Value, Option<crate::debug_engine::Target>), String> {
                use crate::debug_engine::Target;
                if let Some((state, base, op)) = native {
                    let stop = apv2::execute(state, exchange, clock_hz, base, op)?;
                    let target = if stop.core.halted { Target::Halted } else { Target::Running };
                    return Ok((serde_json::json!(stop), Some(target)));
                }
                let mut bridge = CortexWireBridge::borrowed(exchange);
                if let Some(state) = control_state {
                    bridge = bridge.with_native(state);
                }
                if extension {
                    return apv2::extension(&mut bridge, clock_hz, ap, apv2_base, &action, register_ops, point_op);
                }
                let wire = Box::new(bridge);
                let mut arm = Arm::from_wire(wire, clock_hz, link, ap, None);
                let value = match action.as_str() {
                    "debug_patch" if programming => {
                        crate::cortex_patch::execute(&mut arm, patch.ok_or("Missing Flash journal")?)?;
                        (serde_json::Value::Null, Some(Target::Halted))
                    }
                    "halt" => {
                        arm.halt()?;
                        let pc = arm_pc(&mut arm)?;
                        (serde_json::json!({ "pc": pc }), Some(Target::Halted))
                    }
                    "resume" => {
                        let interrupted = step_over_breakpoint(&mut arm, session_id, ap,false)?
                            .is_some_and(|cause| cause != 1);
                        let halted = if interrupted {
                            true
                        } else {
                            match arm.resume_and_poll()? {
                                Some(cause) if cause & 0x1f == 0 => return Err("Cortex-M resume failed".into()),
                                cause => cause.is_some(),
                            }
                        };
                        let target = if halted { Target::Halted } else { Target::Running };
                        (serde_json::json!({ "halted": halted }), Some(target))
                    }
                    "step" => {
                        let (dfsr, pc) = match step_over_breakpoint(&mut arm, session_id, ap,true)? {
                            Some(cause) => (cause, arm_pc(&mut arm)?),
                            None => match arm.try_step_with_registers()? {
                                Some((cause, regs)) => (cause, regs[15] & !1),
                                None => (arm.step_with_dfsr()?, arm_pc(&mut arm)?),
                            },
                        };
                        (serde_json::json!({ "pc": pc, "dfsr": dfsr }), Some(Target::Halted))
                    }
                    "status" => {
                        let dhcsr = arm.word(0xe000_edf0)?;
                        let dfsr = arm.word(0xe000_ed30)?;
                        let halted = dhcsr & (1 << 17) != 0;
                        let pc = if halted {
                            arm_pc(&mut arm)?
                        } else {
                            0
                        };
                        (serde_json::json!({ "halted": halted, "dhcsr": dhcsr, "dfsr": dfsr, "pc": pc }),
                         Some(if halted { Target::Halted } else { Target::Running }))
                    }
                    "registers" => {
                        let selectors = [0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 0x11, 0x12, 0x14];
                        let ops: Vec<_> = selectors.iter().map(|selector| ArmCoreRegOp::Read(*selector)).collect();
                        (serde_json::json!(arm.regs(&ops)?), None)
                    }
                    "thumb_register_batch" => {
                        // Keep the complete snapshot under the session lock. Arm::regs
                        // handles packet limits and transport-specific fallbacks.
                        let ops = register_ops.ok_or("Missing step register batch")?;
                        if ops.is_empty() || ops.len() > 34 || ops.iter().any(|op| {
                            let (ArmCoreRegOp::Read(id) | ArmCoreRegOp::Write(id, _)) = *op;
                            !matches!(id, 0..=16 | 33 | 36 | 64..=95)
                        }) {
                            return Err("Invalid step register batch".into());
                        }
                        (serde_json::json!(arm.regs(&ops)?), None)
                    }
                    "thumb_fp_registers" => {
                        let ops: Vec<_> = std::iter::once(33).chain(64..96).map(ArmCoreRegOp::Read).collect();
                        (serde_json::json!(arm.regs(&ops)?), None)
                    }
                    "read_context_register" => {
                        let selector = selector.filter(|s| matches!(*s, 13..=18 | 20 | 0x18..=0x1f | 0x21..=0x24 | 0x40..=0x5f)).ok_or("Invalid ARM context register")?;
                        let sp = arm.regs(&[ArmCoreRegOp::Read(selector)])?.first().copied().ok_or("Missing ARM context register")?;
                        (serde_json::json!(sp), None)
                    }
                    "write_register" => {
                        let selector = selector.ok_or("Missing register selector")?;
                        arm.regs(&[ArmCoreRegOp::Write(selector, value.ok_or("Missing register value")?)])?;
                        (serde_json::json!({}), None)
                    }
                    "read_memory" => {
                        let address = address.ok_or("Missing memory address")?;
                        let length = length.ok_or("Missing memory length")?;
                        let mut bytes = vec![0u8; length as usize];
                        arm.debug_memory(address, &mut bytes, true)?;
                        (serde_json::json!(bytes), None)
                    }
                    "thumb_store" => {
                        let mut bytes = data.ok_or("Missing store data")?;
                        arm.thumb_store(part.ok_or("Missing Flash bank")?, address.ok_or("Missing store address")?, &mut bytes)?;
                        (serde_json::json!({}), None)
                    }
                    "write_memory" => {
                        let address = address.ok_or("Missing memory address")?;
                        let mut bytes = data.ok_or("Missing memory data")?;
                        arm.debug_memory(address, &mut bytes, false)?;
                        (serde_json::json!({}), None)
                    }
                    "select_ap" => {
                        arm.select_ap(ap)?;
                        (serde_json::json!({ "ap": ap }), Some(Target::Uncertain))
                    }
                    "reset_halt" => {
                        let pc = crate::cortex_lifecycle::reset_halt_with_reconnect(&mut arm, std::time::Duration::from_secs(3), psoc6)?;
                        (serde_json::json!({ "pc": pc }), Some(Target::Halted))
                    }
                    "install_breakpoint" => {
                        let address = address.ok_or("Missing breakpoint address")?;
                        let token = token.unwrap_or(1);
                        (
                            arm_breakpoint_install(
                                &mut arm,
                                session_id,
                                ap,
                                token,
                                address,
                                clock_hz,
                                allow_sram.unwrap_or(false),
                            )?,
                            None,
                        )
                    }
                    "remove_breakpoint" => {
                        let token = token.unwrap_or(1);
                        arm_breakpoint_remove(&mut arm, session_id, ap, token)?;
                        (serde_json::json!({}), None)
                    }
                    "clear_breakpoints" => {
                        arm_breakpoints_clear(&mut arm, session_id, ap)?;
                        (serde_json::json!({}), None)
                    }
                    other => return Err(format!("Unsupported Cortex debug action {other}")),
                };
                Ok(value)
            })();
            let _ = done_tx.send(result);
        })
        .map_err(|error| format!("Unable to start Cortex debug engine: {error}"))?;
    let result = done_rx
        .await
        .map_err(|_| "Cortex debug engine stopped without a result".to_string())
        .and_then(|r| r);
    let (value, target) = match result {
        Ok(result) => result,
        Err(error) => {
            if controls {
                app.state::<ProbeXUsbState>()
                    .cortex_debug_update_state(
                        session_id,
                        programming,
                        Some(crate::debug_engine::Target::Uncertain),
                        None,
                        true,
                    )
                    .await?;
            }
            return Err(error);
        }
    };
    app.state::<ProbeXUsbState>()
        .cortex_debug_update_state(
            session_id,
            programming,
            target,
            apv2_base.is_none().then_some(u32::from(ap)),
            mutated,
        )
        .await?;
    Ok(value)
}

#[tauri::command]
pub async fn cortex_pick_support_directory() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Select DFP support directory")
        .pick_folder()
        .await
        .map(|file| file.path().to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn cortex_pick_image_file() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Select firmware image for DFP scripts")
        .add_filter("Firmware", &["elf", "axf", "bin", "hex", "ihex"])
        .pick_file()
        .await
        .map(|file| file.path().to_string_lossy().into_owned())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexPendingQuery {
    id: u64,
    kind: String,
    message: String,
    choices: Vec<u64>,
    default_value: Option<u64>,
    deadline_ms: u64,
}

struct QueryEntry {
    sender: Sender<u64>,
    query: CortexPendingQuery,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexProgramProgress {
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    stage: Option<String>,
    current: u64,
    total: u64,
    bytes_done: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

static PROGRAM_PROGRESS: OnceLock<Mutex<Option<CortexProgramProgress>>> = OnceLock::new();
static PROGRAM_CANCEL: AtomicBool = AtomicBool::new(false);

fn progress_slot() -> &'static Mutex<Option<CortexProgramProgress>> {
    PROGRAM_PROGRESS.get_or_init(|| Mutex::new(None))
}

fn set_program_progress(progress: Option<CortexProgramProgress>) {
    if let Ok(mut slot) = progress_slot().lock() {
        *slot = progress;
    }
}

fn update_program_progress(progress: &Progress) {
    let Ok(mut slot) = progress_slot().lock() else {
        return;
    };
    let entry = slot.get_or_insert_with(|| CortexProgramProgress {
        kind: "stage".into(),
        stage: Some("Attach".into()),
        current: 0,
        total: 1,
        bytes_done: 0,
        message: Some("Preparing Cortex programming".into()),
    });
    match progress {
        Progress::Stage(stage, current, total) => {
            entry.kind = "stage".into();
            entry.stage = Some((*stage).to_string());
            entry.current = *current as u64;
            entry.total = *total as u64;
            entry.message = Some(format!("{stage} ({current}/{total})"));
        }
        Progress::TransferredBytes(bytes) => {
            entry.bytes_done = entry.bytes_done.saturating_add(*bytes as u64);
            entry.kind = "bytes".into();
        }
        Progress::Message(message) => {
            entry.kind = "message".into();
            entry.message = Some(message.clone());
        }
        Progress::Query(query) => {
            entry.kind = "message".into();
            entry.message = Some(query.message.clone());
        }
    }
}

static NEXT_QUERY: AtomicU64 = AtomicU64::new(1);
static QUERIES: OnceLock<Mutex<HashMap<u64, QueryEntry>>> = OnceLock::new();

fn query_registry() -> &'static Mutex<HashMap<u64, QueryEntry>> {
    QUERIES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clear_queries() {
    if let Ok(mut queries) = query_registry().lock() {
        queries.clear();
    }
}

/// Drop every pending DFP question so the engine unblocks on disconnect or cancel.
pub(crate) fn abort_queries() {
    clear_queries();
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn report_progress(app: &AppHandle, progress: Progress) {
    update_program_progress(&progress);
    let payload = match progress {
        Progress::Stage(stage, current, total) => serde_json::json!({
            "kind": "stage", "stage": stage, "current": current, "total": total
        }),
        Progress::TransferredBytes(bytes) => serde_json::json!({
            "kind": "bytes", "bytes": bytes
        }),
        Progress::Message(message) => serde_json::json!({
            "kind": "message", "message": message
        }),
        Progress::Query(query) => {
            let id = NEXT_QUERY.fetch_add(1, Ordering::Relaxed);
            let remaining = query
                .deadline
                .saturating_duration_since(std::time::Instant::now());
            let deadline_ms = epoch_ms().saturating_add(remaining.as_millis() as u64);
            let (kind, choices, default_value) = match query.kind {
                probex_cortex::programmer::QueryKind::Choices(values) => {
                    ("choices".to_string(), values.to_vec(), None)
                }
                probex_cortex::programmer::QueryKind::Value(default) => {
                    ("value".to_string(), Vec::new(), Some(default))
                }
            };
            let pending = CortexPendingQuery {
                id,
                kind,
                message: query.message.clone(),
                choices,
                default_value,
                deadline_ms,
            };
            if let Ok(mut queries) = query_registry().lock() {
                queries.insert(
                    id,
                    QueryEntry {
                        sender: query.answer,
                        query: pending.clone(),
                    },
                );
            }
            serde_json::json!({
                "kind": "query", "query": pending
            })
        }
    };
    let _ = app.emit("cortex://progress", payload);
}

const MAX_PACK_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexPackRecord {
    id: String,
    file_name: String,
    size: u64,
    device_count: usize,
    vendors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
}

fn packs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Application data directory is unavailable: {error}"))?
        .join("cortex-packs");
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Unable to create DFP pack storage: {error}"))?;
    Ok(dir)
}

fn valid_pack_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn read_pack_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let metadata =
        fs::metadata(path).map_err(|error| format!("Unable to inspect DFP pack: {error}"))?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_PACK_BYTES {
        return Err(format!(
            "DFP pack must be a nonempty file no larger than {} MiB",
            MAX_PACK_BYTES >> 20
        ));
    }
    let file = File::open(path).map_err(|error| format!("Unable to open DFP pack: {error}"))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_PACK_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Unable to read DFP pack: {error}"))?;
    if bytes.len() as u64 > MAX_PACK_BYTES {
        return Err("DFP pack grew while it was being imported".into());
    }
    Ok(bytes)
}

fn pack_record(id: &str, file_name: String, size: u64, catalog: &Catalog) -> CortexPackRecord {
    let vendors: HashSet<&str> = catalog
        .devices
        .iter()
        .map(|device| device.vendor.as_str())
        .collect();
    let mut vendors: Vec<String> = vendors.into_iter().map(str::to_owned).collect();
    vendors.sort();
    CortexPackRecord {
        id: id.to_owned(),
        file_name,
        size,
        device_count: catalog.devices.len(),
        vendors,
        version: catalog.version.clone(),
    }
}

fn install_pack_bytes(
    app: &AppHandle,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<CortexPackRecord, String> {
    install_pack_into(&packs_dir(app)?, file_name, bytes)
}

fn install_pack_into(
    dir: &Path,
    file_name: String,
    bytes: Vec<u8>,
) -> Result<CortexPackRecord, String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Unable to create DFP pack storage: {error}"))?;
    let id: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let final_path = dir.join(format!("{id}.pack"));
    let record_path = dir.join(format!("{id}.json"));
    if final_path.is_file() {
        if let Ok(record) = fs::read_to_string(&record_path)
            .map_err(|error| error.to_string())
            .and_then(|text| {
                serde_json::from_str::<CortexPackRecord>(&text).map_err(|error| error.to_string())
            })
        {
            if record.id == id {
                return Ok(record);
            }
        }
        let catalog = pack_catalog(&final_path)?;
        let record = pack_record(&id, file_name, bytes.len() as u64, &catalog);
        write_pack_record(&record_path, &record)?;
        return Ok(record);
    }

    let staging_path = dir.join(format!(".{id}.{}.staging.pack", std::process::id()));
    let write_staging = || -> Result<CortexPackRecord, String> {
        let mut staging = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staging_path)
            .map_err(|error| format!("Unable to stage DFP pack: {error}"))?;
        staging
            .write_all(&bytes)
            .and_then(|_| staging.sync_all())
            .map_err(|error| format!("Unable to save DFP pack: {error}"))?;
        drop(staging);
        let catalog = pack_catalog(&staging_path)?;
        let record = pack_record(&id, file_name, bytes.len() as u64, &catalog);
        match fs::rename(&staging_path, &final_path) {
            Ok(()) => {}
            Err(_) if final_path.is_file() => {
                let _ = fs::remove_file(&staging_path);
            }
            Err(error) => return Err(format!("Unable to install DFP pack: {error}")),
        }
        write_pack_record(&record_path, &record)?;
        Ok(record)
    };
    let result = write_staging();
    if result.is_err() {
        let _ = fs::remove_file(&staging_path);
    }
    result
}

fn write_pack_record(path: &Path, record: &CortexPackRecord) -> Result<(), String> {
    let staging = path.with_extension(format!("{}.tmp", std::process::id()));
    let text = serde_json::to_vec_pretty(record).map_err(|error| error.to_string())?;
    fs::write(&staging, text).map_err(|error| format!("Unable to save pack metadata: {error}"))?;
    fs::rename(&staging, path).map_err(|error| format!("Unable to commit pack metadata: {error}"))
}

fn installed_pack_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_pack_id(id) {
        return Err("Invalid DFP pack identifier".into());
    }
    let path = packs_dir(app)?.join(format!("{id}.pack"));
    if !path.is_file() {
        return Err("The selected DFP pack is no longer installed".into());
    }
    let metadata = fs::metadata(&path)
        .map_err(|error| format!("Unable to inspect installed DFP pack: {error}"))?;
    if metadata.len() == 0 || metadata.len() > MAX_PACK_BYTES {
        return Err("Installed DFP pack is outside the accepted size limits".into());
    }
    let mut file =
        File::open(&path).map_err(|error| format!("Unable to open installed DFP pack: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("Unable to verify installed DFP pack: {error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let actual: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual != id {
        return Err("Installed DFP pack no longer matches its recorded checksum".into());
    }
    Ok(path)
}

fn installed_packs(app: &AppHandle) -> Result<Vec<CortexPackRecord>, String> {
    let dir = packs_dir(app)?;
    let mut records = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|error| format!("Unable to list DFP packs: {error}"))? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<CortexPackRecord>(&text) else {
            continue;
        };
        if valid_pack_id(&record.id) && dir.join(format!("{}.pack", record.id)).is_file() {
            records.push(record);
        }
    }
    records.sort_by(|left, right| {
        left.file_name
            .to_lowercase()
            .cmp(&right.file_name.to_lowercase())
    });
    Ok(records)
}

fn run_engine(
    request: CortexProgramRequest,
    exchange: ChannelExchange,
    app: AppHandle,
) -> Result<(), String> {
    let pack = request
        .pack_id
        .as_deref()
        .map(|id| installed_pack_path(&app, id))
        .transpose()?;
    run_program(
        request,
        pack.as_deref(),
        exchange,
        |p| report_progress(&app, p),
        || PROGRAM_CANCEL.load(Ordering::Relaxed),
    )
}

fn pump(app: AppHandle, session: u32, requests: Receiver<FrameRequest>) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("Unable to start Cortex transport: {error}"))?;
    while let Ok(request) = requests.recv() {
        let state = app.state::<ProbeXUsbState>();
        let result = runtime.block_on(state.cortex_exchange(
            session,
            request.tunnel,
            request.opcode,
            &request.body,
            request.timeout_ms,
        ));
        let _ = request
            .reply
            .send(result.map(|(status, body)| ExchangeReply { status, body }));
    }
    Ok(())
}

#[tauri::command]
pub async fn cortex_program(app: AppHandle, request: CortexProgramRequest) -> Result<(), String> {
    let session = request.session_id;
    clear_queries();
    PROGRAM_CANCEL.store(false, Ordering::Relaxed);
    set_program_progress(Some(CortexProgramProgress {
        kind: "stage".into(),
        stage: Some("Attach".into()),
        current: 0,
        total: 1,
        bytes_done: 0,
        message: Some("Starting Cortex programming".into()),
    }));
    let (exchange, requests) = exchange_channel();
    let transport_app = app.clone();
    std::thread::Builder::new()
        .name("cortex-transport".into())
        .spawn(move || {
            if let Err(error) = pump(transport_app, session, requests) {
                eprintln!("cortex transport: {error}");
            }
        })
        .map_err(|error| format!("Unable to start Cortex transport: {error}"))?;

    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("cortex-engine".into())
        .spawn(move || {
            let result = run_engine(request, exchange, app);
            let _ = done_tx.send(result);
        })
        .map_err(|error| format!("Unable to start Cortex engine: {error}"))?;

    let result = done_rx
        .await
        .map_err(|_| "Cortex engine stopped without a result".to_string())?;
    clear_queries();
    if let Ok(mut slot) = progress_slot().lock() {
        if let Some(entry) = slot.as_mut() {
            match &result {
                Ok(()) => {
                    entry.kind = "done".into();
                    entry.stage = Some("done".into());
                    entry.current = entry.total.max(1);
                    entry.total = entry.total.max(1);
                    entry.message = Some("Programming complete".into());
                }
                Err(error) => {
                    entry.kind = "error".into();
                    entry.message = Some(error.clone());
                }
            }
        }
    }
    result
}

#[tauri::command]
pub fn cortex_program_progress() -> Option<CortexProgramProgress> {
    progress_slot().lock().ok().and_then(|slot| slot.clone())
}

#[tauri::command]
pub fn cortex_cancel_program() -> Result<(), String> {
    PROGRAM_CANCEL.store(true, Ordering::Relaxed);
    clear_queries();
    Ok(())
}

#[tauri::command]
pub fn cortex_query_pending() -> Option<CortexPendingQuery> {
    let now = epoch_ms();
    let mut queries = query_registry().lock().ok()?;
    queries.retain(|_, entry| entry.query.deadline_ms > now);
    queries
        .values()
        .map(|entry| entry.query.clone())
        .min_by_key(|query| query.id)
}

#[tauri::command]
pub fn cortex_query_answer(id: u64, value: Option<u64>) -> Result<(), String> {
    let mut queries = query_registry()
        .lock()
        .map_err(|_| "DFP query registry is unavailable")?;
    if let Some(value) = value {
        let query = queries.get(&id).ok_or("DFP query has already ended")?;
        if query.query.kind == "choices" && !query.query.choices.contains(&value) {
            return Err("DFP query answer is not one of the offered choices".into());
        }
    }
    let entry = queries.remove(&id).ok_or("DFP query has already ended")?;
    if let Some(value) = value {
        entry
            .sender
            .send(value)
            .map_err(|_| "DFP query is no longer waiting")?;
    }
    Ok(())
}

#[tauri::command]
pub async fn cortex_pack_import(app: AppHandle) -> Result<Option<CortexPackRecord>, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Import CMSIS Device Family Pack")
        .add_filter("CMSIS DFP", &["pack", "zip"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let source = file.path().to_owned();
    let file_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("device.pack")
        .to_owned();
    let bytes = tokio::task::spawn_blocking(move || read_pack_bytes(&source))
        .await
        .map_err(|error| format!("DFP pack read task failed: {error}"))??;
    tokio::task::spawn_blocking(move || install_pack_bytes(&app, file_name, bytes))
        .await
        .map_err(|error| format!("DFP pack import task failed: {error}"))?
        .map(Some)
}

#[tauri::command]
pub async fn cortex_pack_list(app: AppHandle) -> Result<Vec<CortexPackRecord>, String> {
    tokio::task::spawn_blocking(move || installed_packs(&app))
        .await
        .map_err(|error| format!("DFP pack listing task failed: {error}"))?
}

#[tauri::command]
pub async fn cortex_pack_delete(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_pack_id(&id) {
        return Err("Invalid DFP pack identifier".into());
    }
    let dir = packs_dir(&app)?;
    let pack_path = dir.join(format!("{id}.pack"));
    let record_path = dir.join(format!("{id}.json"));
    if !pack_path.is_file() {
        return Err("The selected DFP pack is no longer installed".into());
    }
    fs::remove_file(&pack_path).map_err(|error| format!("Unable to remove DFP pack: {error}"))?;
    let _ = fs::remove_file(&record_path);
    Ok(())
}

pub(crate) fn target_catalog(
    app: &AppHandle,
    pack_id: Option<&str>,
) -> Result<Arc<Catalog>, String> {
    match pack_id {
        Some(id) => pack_catalog(&installed_pack_path(app, id)?),
        None => Ok(Catalog::bundled_shared()),
    }
}

#[tauri::command]
pub async fn cortex_catalog_search(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
    pack_id: Option<String>,
) -> Result<Vec<CortexCatalogDevice>, String> {
    tokio::task::spawn_blocking(move || {
        let catalog = target_catalog(&app, pack_id.as_deref())?;
        let limit = limit.unwrap_or(100).min(500);
        Ok(catalog_devices_response(
            &catalog, &query, limit, pack_id, false,
        ))
    })
    .await
    .map_err(|error| format!("Cortex catalog task failed: {error}"))?
}

/// Return the complete programmable catalog. Filter and paginate on the client
/// so a broad family search never hides targets beyond the first 500 matches.
#[tauri::command]
pub async fn cortex_bundled_targets() -> Result<Vec<CortexCatalogDevice>, String> {
    tokio::task::spawn_blocking(|| {
        crate::cortex_program::bundled_targets(&Catalog::bundled_shared())
    })
    .await
    .map_err(|error| error.to_string())
}

/// Search installed packs only. Built-in devices have no pack id.
#[tauri::command]
pub async fn cortex_catalog_search_all(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<CortexCatalogDevice>, String> {
    tokio::task::spawn_blocking(move || {
        let limit = limit.unwrap_or(100).min(500);
        let mut devices = Vec::new();
        for record in installed_packs(&app)? {
            if devices.len() >= limit {
                break;
            }
            let Ok(imported) = pack_catalog(&installed_pack_path(&app, &record.id)?) else {
                continue;
            };
            let remaining = limit - devices.len();
            devices.extend(catalog_devices_response(
                &imported,
                &query,
                remaining,
                Some(record.id),
                false,
            ));
        }
        Ok(devices)
    })
    .await
    .map_err(|error| format!("Cortex catalog task failed: {error}"))?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    static QUERY_TEST_LOCK: Mutex<()> = Mutex::new(());
    pub(crate) mod mock_hil;

    #[test]
    fn bundled_catalog_contains_the_broad_cortex_catalog_and_stm32f1() {
        let catalog = Catalog::bundled_shared();
        assert!(
            catalog.devices.len() > 1_000,
            "catalog has {} devices",
            catalog.devices.len()
        );
        let device = catalog
            .devices
            .iter()
            .find(|device| device.name == "STM32F103ZE" && device.core == "Cortex-M3")
            .expect("STM32F103ZE");
        assert!(device
            .banks
            .iter()
            .any(|bank| bank.start == 0x0800_0000 && bank.size == Some(512 * 1024)));
    }
    #[test]
    fn rejected_pack_does_not_leave_an_installed_artifact() {
        let dir = std::env::temp_dir().join(format!(
            "probex-pack-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let result = install_pack_into(&dir, "broken.pack".into(), b"not a zip".to_vec());
        assert!(result.is_err());
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(
            leftovers.is_empty(),
            "staging files remained: {leftovers:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mock_pack_imports_with_the_engine_parser() {
        let bytes = pack_fixture::mock_pack_bytes();
        let dir = std::env::temp_dir().join(format!(
            "probex-pack-import-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let record = install_pack_into(&dir, "mock.pack".into(), bytes).unwrap();
        assert_eq!(record.device_count, 1);
        let catalog = pack_catalog(&dir.join(format!("{}.pack", record.id))).unwrap();
        assert!(catalog.devices.iter().any(|device| device.name == "MOCKM4"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dfp_queries_remain_pending_until_a_valid_answer_arrives() {
        let _guard = QUERY_TEST_LOCK.lock().unwrap();
        clear_queries();
        let (sender, receiver) = std::sync::mpsc::channel();
        let query = CortexPendingQuery {
            id: 77,
            kind: "choices".into(),
            message: "Select clock".into(),
            choices: vec![1, 2],
            default_value: None,
            deadline_ms: epoch_ms() + 60_000,
        };
        query_registry()
            .lock()
            .unwrap()
            .insert(77, QueryEntry { sender, query });
        assert_eq!(cortex_query_pending().unwrap().id, 77);
        assert!(cortex_query_answer(77, Some(3)).is_err());
        assert_eq!(cortex_query_pending().unwrap().id, 77);
        cortex_query_answer(77, Some(2)).unwrap();
        assert_eq!(receiver.recv().unwrap(), 2);
        assert!(cortex_query_pending().is_none());
    }

    #[test]
    fn dfp_queries_support_multiple_pending_cancel_timeout_and_disconnect() {
        let _guard = QUERY_TEST_LOCK.lock().unwrap();
        clear_queries();
        let wait = || std::time::Duration::from_millis(100);
        let (sender_a, receiver_a) = std::sync::mpsc::channel();
        let (sender_b, receiver_b) = std::sync::mpsc::channel();
        let (sender_c, receiver_c) = std::sync::mpsc::channel();
        let entry = |id, sender, deadline_ms| QueryEntry {
            sender,
            query: CortexPendingQuery {
                id,
                kind: "choices".into(),
                message: format!("Query {id}"),
                choices: vec![1, 2],
                default_value: None,
                deadline_ms,
            },
        };
        {
            let mut queries = query_registry().lock().unwrap();
            queries.insert(101, entry(101, sender_a, epoch_ms() + 60_000));
            queries.insert(102, entry(102, sender_b, epoch_ms() + 60_000));
            queries.insert(103, entry(103, sender_c, epoch_ms().saturating_sub(1)));
        }
        // Expired entries are pruned on poll and the waiting engine unblocks.
        assert_eq!(cortex_query_pending().unwrap().id, 101);
        assert!(receiver_c.recv_timeout(wait()).is_err());
        // Invalid answers leave the query pending; cancellation removes it and
        // drops the wait channel without inventing an answer.
        assert!(cortex_query_answer(101, Some(9)).is_err());
        assert_eq!(cortex_query_pending().unwrap().id, 101);
        cortex_query_answer(101, None).unwrap();
        assert!(receiver_a.recv_timeout(wait()).is_err());
        assert_eq!(cortex_query_pending().unwrap().id, 102);
        cortex_query_answer(102, Some(2)).unwrap();
        assert_eq!(receiver_b.recv_timeout(wait()).unwrap(), 2);
        // Disconnect aborts any remaining query.
        let (sender_d, receiver_d) = std::sync::mpsc::channel();
        query_registry().lock().unwrap().insert(
            104,
            QueryEntry {
                sender: sender_d,
                query: CortexPendingQuery {
                    id: 104,
                    kind: "value".into(),
                    message: "Value".into(),
                    choices: vec![],
                    default_value: Some(1),
                    deadline_ms: epoch_ms() + 60_000,
                },
            },
        );
        abort_queries();
        assert!(receiver_d.recv_timeout(wait()).is_err());
        assert!(cortex_query_pending().is_none());
    }

    #[test]
    fn trust_zone_devices_require_an_explicit_security_state() {
        assert!(validate_security_state("M33", "Cortex-M33", Some(0), None).is_err());
        assert!(validate_security_state("M33", "Cortex-M33", Some(0), Some("secure")).is_ok());
        assert!(validate_security_state("M33", "Cortex-M33", None, Some("secure")).is_err());
        assert!(validate_security_state("M3", "Cortex-M3", Some(0), Some("non-secure")).is_err());
        assert!(validate_security_state("M42", "Cortex-M42", Some(0), Some("disabled")).is_ok());
        assert!(
            validate_security_state("Mystery", "MysteryCore", Some(0), Some("disabled")).is_err()
        );
    }

    #[test]
    fn cortex_request_accepts_camel_case_targetsel_and_query_timeout() {
        let request: CortexProgramRequest = serde_json::from_value(serde_json::json!({
            "sessionId": 1,
            "deviceName": "DEMO",
            "clockHz": 1_000_000,
            "swdTargetSel": 0x1234_5677u32,
            "queryTimeoutMs": 5000,
            "segments": []
        }))
        .unwrap();
        assert_eq!(request.swd_targetsel, Some(0x1234_5677));
        assert_eq!(request.query_timeout_ms, Some(5000));
    }

    #[test]
    fn pack_ids_are_fixed_length_lowercase_digests() {
        assert!(valid_pack_id(&"a".repeat(64)));
        assert!(!valid_pack_id("../escape"));
        assert!(!valid_pack_id(&"A".repeat(64)));
    }
}

#[cfg(test)]
pub(crate) mod pack_fixture {
    use std::io::{Cursor, Write};

    pub fn mock_pack_bytes() -> Vec<u8> {
        let pdsc = r#"<package>
          <vendor>Example</vendor><name>MockDFP</name><description>Mock DFP</description>
          <devices><family Dfamily="MOCK" Dvendor="Example:1">
            <device Dname="MOCKM4">
              <processor Dcore="Cortex-M4" Dfpu="0" Dmpu="0" Dendian="Little-endian" Dclock="1000000"/>
              <memory name="Flash" access="rx" start="0x08000000" size="0x80000"/>
              <memory name="RAM" access="rwx" start="0x20000000" size="0x8000"/>
              <algorithm name="Flash/mock.flm" start="0x08000000" size="0x80000"
                         RAMstart="0x20000000" RAMsize="0x4000" default="1"/>
            </device>
          </family></devices>
        </package>"#;
        pack_with_pdsc(pdsc)
    }

    pub fn pack_with_pdsc(pdsc: &str) -> Vec<u8> {
        let loader = include_bytes!("../../public/loaders/stm32f1/ProbeX-STM32F1-2K.FLM");
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("Example.MockDFP.pdsc", options).unwrap();
            zip.write_all(pdsc.as_bytes()).unwrap();
            zip.start_file("Flash/mock.flm", options).unwrap();
            zip.write_all(loader).unwrap();
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    pub fn mock_dfp_sequence_pack_bytes() -> Vec<u8> {
        let pdsc = r#"<package>
          <vendor>Example</vendor><name>MockDFP</name><description>Mock DFP sequences</description>
          <devices><family Dfamily="MOCK" Dvendor="Example:1">
            <device Dname="MOCKSEQUENCE">
              <processor Dcore="Cortex-M33" Dfpu="0" Dmpu="0" Dendian="Little-endian" Dclock="1000000"/>
              <memory name="Secure Flash" access="rx" start="0x08000000" size="0x80000"/>
              <memory name="RAM" access="rwx" start="0x20000000" size="0x8000"/>
              <algorithm name="Flash/mock.flm" start="0x08000000" size="0x80000"
                         RAMstart="0x20000000" RAMsize="0x4000" default="1"/>
              <flashinfo name="Secure Flash" start="0x08000000" pagesize="0x400">
                <block count="1" size="0x800" arg="0"/>
              </flashinfo>
              <sequences>
                <sequence name="FlashEraseSetup">
                  <block>FlashLoadAlgorithm("Flash/mock.flm", 0x20000000, 0x4000); __Result = 0;</block>
                </sequence>
                <sequence name="FlashProgramSetup">
                  <block>FlashLoadAlgorithm("Flash/mock.flm", 0x20000000, 0x4000); __Result = 0;</block>
                </sequence>
                <sequence name="FlashEraseSector">
                  <block>__Result = 0;</block>
                </sequence>
                <sequence name="FlashProgramPage">
                  <block>__Result = 0;</block>
                </sequence>
              </sequences>
            </device>
          </family></devices>
        </package>"#;
        let loader = include_bytes!("../../public/loaders/stm32f1/ProbeX-STM32F1-2K.FLM");
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("Example.MockDFP.pdsc", options).unwrap();
            zip.write_all(pdsc.as_bytes()).unwrap();
            zip.start_file("Flash/mock.flm", options).unwrap();
            zip.write_all(loader).unwrap();
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }
}
