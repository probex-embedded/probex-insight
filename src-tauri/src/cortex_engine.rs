// SPDX-License-Identifier: BSD-3-Clause
//! Rust-side entry point for the vendored probex-cortex programming engine.

use crate::cortex_bridge::{
    exchange_channel, ChannelExchange, CortexWireBridge, ExchangeReply, FrameRequest,
};
use crate::cortex_core::{core_profile, CortexCoreProfile, FeatureSupport};
use crate::cortex_security::{read_security_views, ApPort, SecurityViewSnapshot};
use crate::probex_usb::ProbeXUsbState;
use probex_core::ArmDapBatchTransport;
use probex_cortex::catalog::Catalog;
use probex_cortex::profile::Profile;
#[cfg(test)]
use probex_cortex::programmer::{program, program_sequence};
use probex_cortex::programmer::{
    program_sequence_with_cancel, program_with_cancel, ArmLink, CortexSecurityState, FlashMethod,
    Progress,
};
use probex_cortex::{Range, Segment};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

static CATALOG: OnceLock<Result<Catalog, String>> = OnceLock::new();
#[derive(Clone, Copy)]
pub(crate) enum ArmBreakpoint {
    Fpb {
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

fn catalog() -> Result<&'static Catalog, String> {
    CATALOG
        .get_or_init(|| Ok(Catalog::bundled()))
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexSegmentInput {
    address: u32,
    data: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexProgramRequest {
    session_id: u32,
    device_name: String,
    vendor: Option<String>,
    core: Option<String>,
    processor: Option<String>,
    clock_hz: u32,
    cpu_hz: Option<u32>,
    ap: Option<u8>,
    link: Option<String>,
    bypass_ir_bits: Option<u8>,
    pack_id: Option<String>,
    security_state: Option<String>,
    #[serde(rename = "swdTargetSel", alias = "swdTargetsel")]
    swd_targetsel: Option<u32>,
    query_timeout_ms: Option<u64>,
    image_path: Option<String>,
    support_path: Option<String>,
    ram_start: Option<u32>,
    ram_size: Option<u32>,
    stack_bytes: Option<u32>,
    segments: Vec<CortexSegmentInput>,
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
            // Leave FP_CTRL enabled so another active comparator is not disabled.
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
) -> Result<serde_json::Value, String> {
    let key = (session, token);
    let registry = ARM_BREAKPOINTS.get_or_init(|| Mutex::new(HashMap::new()));
    arm_breakpoint_remove(arm, session, ap, token)?;
    let address = address & !1;
    match arm.prepare_breakpoint(address)? {
        Some((register, original, enabled, installed)) => {
            registry.lock().unwrap().insert(
                key,
                ArmBreakpoint::Fpb {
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
            if !(0x2000_0000..0x4000_0000).contains(&address) {
                return Err("No FPB comparator and address is outside Cortex-M SRAM".into());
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

fn arm_pc(arm: &mut probex_cortex::programmer::Arm<'_>) -> Result<u32, String> {
    arm.regs(&[probex_core::ArmCoreRegOp::Read(15)])?
        .first()
        .map(|pc| pc & !1)
        .ok_or_else(|| "Missing Cortex-M PC".into())
}

fn step_over_software(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    session: u32,
    ap: u8,
) -> Result<Option<u32>, String> {
    let points = arm_points(session);
    if !points
        .iter()
        .any(|(_, p)| matches!(p, ArmBreakpoint::Software { ap: owner, .. } if *owner == ap))
    {
        return Ok(None);
    }
    require_uncached_code_patch(arm)?;
    let pc = arm_pc(arm)?;
    for (_, point) in points {
        let ArmBreakpoint::Software {
            ap: owner,
            address,
            original,
            ..
        } = point
        else {
            continue;
        };
        if owner != ap || address != pc {
            continue;
        }
        restore_arm_breakpoint(arm, point)?;
        let step = arm.step_with_dfsr();
        if step.is_err() {
            arm.halt()?;
        }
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
        return step.map(Some);
    }
    Ok(None)
}

/// Reset the Cortex-M core via SYSRESETREQ, require S_RESET_ST evidence and
/// halt at the reset vector. The DEMCR bit is restored on both paths.
fn arm_reset_halt(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    timeout: std::time::Duration,
) -> Result<u32, String> {
    let demcr = arm.word(0xe000_edfc)?;
    let reset = (|| -> Result<(), String> {
        arm.write_word(0xe000_edfc, demcr | 1)?; // VC_CORERESET
        arm.write_word(0xe000_ed30, 0x1f)?; // clear DFSR
        let _ = arm.word(0xe000_edf0); // read clears sticky S_RESET_ST
        let reset_write = arm.write_word(0xe000_ed0c, 0x05fa_0004); // AIRCR SYSRESETREQ
        let deadline = std::time::Instant::now() + timeout;
        let mut saw_reset = false;
        let mut reset_error = None;
        loop {
            match arm.word(0xe000_edf0) {
                Ok(dhcsr) => {
                    if dhcsr & (1 << 25) != 0 {
                        saw_reset = true;
                        break;
                    }
                }
                Err(error) => reset_error = Some(error),
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        if !saw_reset {
            let detail = reset_write
                .err()
                .or(reset_error)
                .unwrap_or_else(|| "DHCSR.S_RESET_ST did not assert".into());
            return Err(format!("Cortex reset did not complete: {detail}"));
        }
        Ok(())
    })();
    let restore = arm.write_word(0xe000_edfc, demcr);
    match (reset, restore) {
        (Err(primary), Err(cleanup)) => {
            return Err(format!("{primary}; DEMCR restore failed: {cleanup}"))
        }
        (Err(error), _) | (_, Err(error)) => return Err(error),
        _ => {}
    }
    arm.halt()?;
    arm_pc(arm)
}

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
    programming: Option<bool>,
    selector: Option<u8>,
    value: Option<u32>,
    address: Option<u32>,
    length: Option<u32>,
    data: Option<Vec<u8>>,
    token: Option<u32>,
) -> Result<serde_json::Value, String> {
    use probex_core::ArmCoreRegOp;
    use probex_cortex::programmer::Arm;
    let link = match link
        .as_deref()
        .unwrap_or("swd")
        .to_ascii_lowercase()
        .as_str()
    {
        "swd" => ArmLink::Swd,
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
        )
    {
        return Err("Invalid loader operation".into());
    }
    let controls = matches!(
        action.as_str(),
        "halt" | "step" | "resume" | "reset_halt" | "select_ap"
    );
    let mutated = controls || matches!(action.as_str(), "write_register" | "write_memory");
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
                let wire = Box::new(CortexWireBridge::new(exchange));
                let mut arm = Arm::from_wire(wire, clock_hz, link, ap, None);
                let value = match action.as_str() {
                    "halt" => {
                        arm.halt()?;
                        let pc = arm_pc(&mut arm)?;
                        (serde_json::json!({ "pc": pc }), Some(Target::Halted))
                    }
                    "resume" => {
                        let interrupted = step_over_software(&mut arm, session_id, ap)?
                            .is_some_and(|cause| cause != 1);
                        let halted = if interrupted {
                            true
                        } else {
                            arm.resume()?;
                            match arm.halted_dfsr()? {
                                Some(cause) if cause & 0x1f == 0 => return Err("Cortex-M resume failed".into()),
                                cause => cause.is_some(),
                            }
                        };
                        let target = if halted { Target::Halted } else { Target::Running };
                        (serde_json::json!({ "halted": halted }), Some(target))
                    }
                    "step" => {
                        let dfsr = match step_over_software(&mut arm, session_id, ap)? {
                            Some(cause) => cause,
                            None => arm.step_with_dfsr()?,
                        };
                        let pc = arm_pc(&mut arm)?;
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
                    "read_stack" => {
                        let selector = selector.filter(|s| (0x18..=0x1b).contains(s)).ok_or("Invalid stack bank")?;
                        let sp = arm.regs(&[ArmCoreRegOp::Read(selector)])?.first().copied().ok_or("Missing stack register")?;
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
                        let pc = arm_reset_halt(&mut arm, std::time::Duration::from_secs(3))?;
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
            Some(u32::from(ap)),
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
        let catalog = Catalog::open(&final_path)?;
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
        let catalog = Catalog::open(&staging_path)?;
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

fn validate_security_state(
    device: &str,
    core: &str,
    ap: Option<u8>,
    security_state: Option<&str>,
) -> Result<(), String> {
    match core_profile(core).trust_zone {
        FeatureSupport::Optional => {
            if !matches!(security_state, Some("disabled" | "secure" | "non-secure")) {
                return Err(format!(
                    "{device} supports optional TrustZone; select disabled, secure or non-secure before programming"
                ));
            }
            if matches!(security_state, Some("secure" | "non-secure")) && ap.is_none() {
                return Err(
                    "Secure and non-secure programming require an explicit AP selection".into(),
                );
            }
        }
        FeatureSupport::No => {
            if matches!(security_state, Some("secure" | "non-secure")) {
                return Err(format!("{device} has no TrustZone security state"));
            }
        }
        _ => {
            return Err(format!(
                "TrustZone support for {core} is unknown; refusing to select a security state"
            ))
        }
    }
    Ok(())
}

fn run_engine(
    request: CortexProgramRequest,
    exchange: ChannelExchange,
    app: AppHandle,
) -> Result<(), String> {
    if request.segments.is_empty() {
        return Err("The image contains no Flash segments".into());
    }
    let pack_path = request
        .pack_id
        .as_deref()
        .map(|id| installed_pack_path(&app, id))
        .transpose()?;
    let profile = Profile::load_with_ap(
        &request.device_name,
        request.vendor.as_deref(),
        request.processor.as_deref(),
        request.ap,
        pack_path.as_deref(),
    )?;
    let device = profile.device();
    if let Some(core) = request.core.as_deref() {
        if !device.core.eq_ignore_ascii_case(core) {
            return Err(format!(
                "{} is a {}, not a {core}",
                device.name, device.core
            ));
        }
    }
    validate_security_state(
        &device.name,
        &device.core,
        request.ap,
        request.security_state.as_deref(),
    )?;

    let mut segments = Vec::with_capacity(request.segments.len());
    for input in request.segments {
        let length =
            u32::try_from(input.data.len()).map_err(|_| "Program segment exceeds 4 GiB")?;
        segments.push(Segment {
            region: Range::new(input.address, length)?,
            bytes: input.data,
        });
    }
    segments.sort_by_key(|segment| segment.region.start);

    let link = match request
        .link
        .as_deref()
        .unwrap_or("swd")
        .to_ascii_lowercase()
        .as_str()
    {
        "swd" => ArmLink::Swd,
        "jtag" => ArmLink::Jtag {
            bypass_ir_bits: request.bypass_ir_bits.unwrap_or(0),
        },
        other => return Err(format!("Unsupported Cortex link {other}; use swd or jtag")),
    };
    let mut settings = profile.settings(
        "ProbeX".to_owned(),
        request.clock_hz,
        link,
        request.ap,
        None,
    )?;
    settings.security_state = match request.security_state.as_deref() {
        Some("disabled") => Some(CortexSecurityState::Disabled),
        Some("secure") => Some(CortexSecurityState::Secure),
        Some("non-secure") => Some(CortexSecurityState::NonSecure),
        _ => None,
    };
    if let Some(targetsel) = request.swd_targetsel {
        if targetsel & 1 == 0 || targetsel == u32::MAX {
            return Err("SWD TARGETSEL must have bit 0 set and cannot be 0xffffffff".into());
        }
        settings.dfp_inputs.swd_targets.insert(0, targetsel);
    }
    if let Some(timeout_ms) = request.query_timeout_ms {
        if !(100..=600_000).contains(&timeout_ms) {
            return Err("DFP query timeout must be between 100 ms and 600000 ms".into());
        }
        settings.dfp_inputs.query_timeout = Some(std::time::Duration::from_millis(timeout_ms));
    }
    if let Some(cpu_hz) = request.cpu_hz {
        if cpu_hz == 0 {
            return Err("CPU frequency must be nonzero".into());
        }
        settings.cpu_hz = cpu_hz;
    }
    settings.dfp_inputs.device = device.name.clone();
    if let Some(image) = request.image_path {
        let path = PathBuf::from(image);
        if !path.is_file() {
            return Err(format!("Firmware image is unavailable: {}", path.display()));
        }
        settings.dfp_inputs.image = Some(path);
    }
    if let Some(support) = request.support_path {
        let path = PathBuf::from(support);
        if !path.is_dir() {
            return Err(format!(
                "DFP support directory is unavailable: {}",
                path.display()
            ));
        }
        settings.dfp_inputs.support = Some(path);
    }

    // A base address disambiguates multi-bank devices without assuming that
    // the image starts at the bank's first byte.
    let matches_image = |start: u32, size: u32| {
        let end = u64::from(start) + u64::from(size);
        segments
            .iter()
            .all(|segment| segment.region.start >= start && segment.region.end() <= end)
    };
    let bank_base = device
        .banks
        .iter()
        .filter(|bank| {
            bank.default
                && bank
                    .size
                    .is_some_and(|size| matches_image(bank.start, size))
        })
        .map(|bank| bank.start)
        .next()
        .or_else(|| {
            device
                .banks
                .iter()
                .filter(|bank| {
                    bank.size
                        .is_some_and(|size| matches_image(bank.start, size))
                })
                .map(|bank| bank.start)
                .next()
        })
        .or_else(|| {
            device
                .dfp_flash
                .iter()
                .filter(|flash| matches_image(flash.region.start, flash.region.size))
                .map(|flash| flash.region.start)
                .next()
        });

    let method = profile.flash_method(&mut settings, bank_base)?;
    match (request.ram_start, request.ram_size) {
        (Some(start), Some(size)) => settings.ram = Some(Range::new(start, size)?),
        (None, None) => {}
        _ => return Err("Both RAM start and RAM size are required for a manual work area".into()),
    }
    if let Some(stack) = request.stack_bytes {
        if stack == 0 {
            return Err("Stack size must be nonzero".into());
        }
        settings.stack_bytes = stack;
    }
    let bridge = CortexWireBridge::new(exchange);
    let check_cancel = || {
        if PROGRAM_CANCEL.load(Ordering::Relaxed) {
            Err("Programming cancelled by user".to_string())
        } else {
            Ok(())
        }
    };
    match method {
        FlashMethod::Flm(loader, bank) => program_with_cancel(
            Box::new(bridge),
            &loader,
            &bank,
            &segments,
            settings,
            |progress| report_progress(&app, progress),
            check_cancel,
        ),
        FlashMethod::Sequence(flash) => program_sequence_with_cancel(
            Box::new(bridge),
            &flash,
            &segments,
            settings,
            |progress| report_progress(&app, progress),
            check_cancel,
        ),
    }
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogDevice {
    vendor: String,
    family: String,
    name: String,
    core: String,
    processor: Option<String>,
    jtag_debug: Option<bool>,
    banks: Vec<CortexCatalogBank>,
    has_script: bool,
    has_dfp_flash: bool,
    flash_regions: Vec<CortexCatalogRange>,
    ram_regions: Vec<CortexCatalogRange>,
    ap: u8,
    core_profile: CortexCoreProfile,
    support_level: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pack_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogBank {
    name: String,
    start: u32,
    size: Option<u32>,
    default: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogRange {
    start: u32,
    size: u32,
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

fn catalog_devices_response(
    catalog: &Catalog,
    query: &str,
    limit: usize,
    pack_id: Option<String>,
) -> Vec<CortexCatalogDevice> {
    let needle = query.trim().to_ascii_lowercase();
    catalog
        .devices
        .iter()
        .filter(|device| {
            needle.is_empty()
                || device.name.to_ascii_lowercase().contains(&needle)
                || device.family.to_ascii_lowercase().contains(&needle)
                || device.vendor.to_ascii_lowercase().contains(&needle)
        })
        .take(limit)
        .map(|device| CortexCatalogDevice {
            vendor: device.vendor.clone(),
            family: device.family.clone(),
            name: device.name.clone(),
            core: device.core.clone(),
            processor: device.processor.clone(),
            jtag_debug: device.jtag_debug,
            banks: device
                .banks
                .iter()
                .map(|bank| CortexCatalogBank {
                    name: bank.name.clone(),
                    start: bank.start,
                    size: bank.size,
                    default: bank.default,
                })
                .collect(),
            flash_regions: device
                .flash_regions
                .iter()
                .map(|r| CortexCatalogRange {
                    start: r.start,
                    size: r.size,
                })
                .collect(),
            ram_regions: device
                .ram_regions
                .iter()
                .map(|range| CortexCatalogRange {
                    start: range.start,
                    size: range.size,
                })
                .collect(),
            has_script: device.script.is_some(),
            has_dfp_flash: !device.dfp_flash.is_empty(),
            ap: device.ap,
            core_profile: core_profile(&device.core),
            support_level: if pack_id.is_some() {
                "catalog"
            } else {
                "model"
            },
            pack_id: pack_id.clone(),
        })
        .collect()
}

/// Search the vendored catalog without transferring all 23k records over IPC.
#[tauri::command]
pub async fn cortex_catalog_search(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
    pack_id: Option<String>,
) -> Result<Vec<CortexCatalogDevice>, String> {
    tokio::task::spawn_blocking(move || {
        let imported: Option<Catalog> = match pack_id.as_deref() {
            Some(id) => Some(Catalog::open(&installed_pack_path(&app, id)?)?),
            None => None,
        };
        let catalog = match &imported {
            Some(catalog) => catalog,
            None => catalog()?,
        };
        let limit = limit.unwrap_or(100).min(500);
        Ok(catalog_devices_response(catalog, &query, limit, pack_id))
    })
    .await
    .map_err(|error| format!("Cortex catalog task failed: {error}"))?
}

/// Search the bundled catalog and every installed DFP pack in one response.
#[tauri::command]
pub async fn cortex_catalog_search_all(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<CortexCatalogDevice>, String> {
    tokio::task::spawn_blocking(move || {
        let limit = limit.unwrap_or(100).min(500);
        let mut devices = catalog_devices_response(catalog()?, &query, limit, None);
        for record in installed_packs(&app)? {
            if devices.len() >= limit {
                break;
            }
            let Ok(imported) = Catalog::open(&installed_pack_path(&app, &record.id)?) else {
                continue;
            };
            let remaining = limit - devices.len();
            devices.extend(catalog_devices_response(
                &imported,
                &query,
                remaining,
                Some(record.id),
            ));
        }
        Ok(devices)
    })
    .await
    .map_err(|error| format!("Cortex catalog task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    static QUERY_TEST_LOCK: Mutex<()> = Mutex::new(());
    mod mock_hil;

    #[test]
    fn bundled_catalog_contains_the_broad_cortex_catalog_and_stm32f1() {
        let catalog = catalog().expect("bundled catalog");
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
        let catalog = Catalog::open(&dir.join(format!("{}.pack", record.id))).unwrap();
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
mod pack_fixture {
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
