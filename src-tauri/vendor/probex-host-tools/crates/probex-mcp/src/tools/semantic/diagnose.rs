// SPDX-License-Identifier: BSD-3-Clause

use probex_proto::{CoreKey, SessionId};
use serde_json::{json, Map, Value};

use super::super::session_id_arg;
use super::{
    core_key, little_u32, read_target, session_target_for_core, target_halted, ARM_DHCSR,
    ARM_DSCSR, ARM_FPCCR, DCRSR_MSPLIM_NS, DCRSR_MSPLIM_S, DCRSR_PSPLIM_NS, DCRSR_PSPLIM_S,
    DHCSR_S_SDE, DSCSR_CDS,
};
use crate::{
    parse,
    state::{McpContext, TargetArch},
    tools::ToolError,
};

pub(super) fn handle_diagnose_fault(
    ctx: &mut McpContext,
    args: &Value,
) -> Result<Value, ToolError> {
    diagnose_fault(ctx, args)
}

pub(super) fn diagnose_fault(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let key = core_key(ctx, sid, args)?;
    let max_frames = parse::opt_u64(args, "max_frames")?.unwrap_or(16).min(64) as usize;
    let rtt_tail_bytes = parse::opt_u64(args, "rtt_tail_bytes")?.unwrap_or(1024);
    let (arch, clock_hz, ap) = session_target_for_core(ctx, sid, key)?;
    match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            match target_halted(ctx, sid, arch, clock_hz, ap) {
                Ok(true) => diagnose_arm(ctx, sid, key, clock_hz, ap, max_frames, rtt_tail_bytes),
                Ok(false) => Ok(unavailable_fault(
                    ctx,
                    sid,
                    key,
                    "core is running; halt it before diagnosing the fault stack",
                    rtt_tail_bytes,
                )),
                Err(error) => Ok(unavailable_fault(
                    ctx,
                    sid,
                    key,
                    &format!("core status is unavailable: {error}"),
                    rtt_tail_bytes,
                )),
            }
        }
        TargetArch::Riscv => match target_halted(ctx, sid, arch, clock_hz, ap) {
            Ok(true) => diagnose_riscv(ctx, sid, key, max_frames, rtt_tail_bytes),
            Ok(false) => Ok(unavailable_fault(
                ctx,
                sid,
                key,
                "core is running; halt it before diagnosing the fault stack",
                rtt_tail_bytes,
            )),
            Err(error) => Ok(unavailable_fault(
                ctx,
                sid,
                key,
                &format!("core status is unavailable: {error}"),
                rtt_tail_bytes,
            )),
        },
        TargetArch::RawTap => Err(ToolError::runtime(
            "unsupported_arch",
            "fault diagnosis requires a debug session",
            None,
        )),
    }
}

#[allow(clippy::too_many_arguments)]
fn read_fault_register(
    ctx: &mut McpContext,
    sid: u64,
    clock_hz: u32,
    ap: u8,
    values: &mut Map<String, Value>,
    errors: &mut Map<String, Value>,
    name: &str,
    address: u32,
) {
    match ctx
        .client
        .arm_mem_read(SessionId(sid), clock_hz, ap, address, 1)
        .and_then(|bytes| {
            little_u32(&bytes).map_err(|error| {
                probex_proto::ClientError::Daemon(probex_proto::DaemonError::Other {
                    message: error.message,
                })
            })
        }) {
        Ok(value) => {
            values.insert(name.into(), json!(value));
        }
        Err(error) => {
            errors.insert(name.into(), json!(ToolError::from_client(error).message));
        }
    }
}

fn unavailable_fault(
    ctx: &mut McpContext,
    sid: u64,
    key: CoreKey,
    reason: &str,
    rtt_tail_bytes: u64,
) -> Value {
    json!({
        "session_id": sid,
        "core": key,
        "architecture": "unavailable",
        "security_state": "unknown",
        "secure_fault_regs_accessible": false,
        "fault_registers": {},
        "frames": [],
        "unwind_confidence": "unavailable",
        "unwind_stop_reason": reason,
        "stack_unreadable": true,
        "rtt_tail": rtt_tail(ctx, sid, key, rtt_tail_bytes),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ArmProfile {
    pub(super) architecture: &'static str,
    pub(super) fault_regs_present: bool,
    pub(super) mainline: bool,
    pub(super) trustzone: bool,
}

pub(super) fn arm_profile(part: u16) -> ArmProfile {
    match part {
        0xc20 | 0xc60 => ArmProfile {
            architecture: "armv6-m",
            fault_regs_present: false,
            mainline: false,
            trustzone: false,
        },
        0xd20 => ArmProfile {
            architecture: "armv8-m-baseline",
            fault_regs_present: false,
            mainline: false,
            trustzone: true,
        },
        0xc23 | 0xc24 | 0xc27 => ArmProfile {
            architecture: "armv7-m",
            fault_regs_present: true,
            mainline: true,
            trustzone: false,
        },
        0xd21 => ArmProfile {
            architecture: "armv8-m-mainline",
            fault_regs_present: true,
            mainline: true,
            trustzone: true,
        },
        0xd22 | 0xd23 => ArmProfile {
            architecture: "armv8.1-m-mainline",
            fault_regs_present: true,
            mainline: true,
            trustzone: true,
        },
        _ => ArmProfile {
            architecture: "unknown",
            fault_regs_present: false,
            mainline: false,
            trustzone: false,
        },
    }
}

pub(super) fn secure_debug_enabled(dhcsr: Option<u32>) -> bool {
    dhcsr.is_some_and(|value| value & DHCSR_S_SDE != 0)
}

pub(super) fn arm_security_state(
    profile: ArmProfile,
    dscsr: Option<u32>,
    exc_return: u32,
) -> &'static str {
    if !profile.trustzone {
        return "unknown";
    }
    if let Some(value) = dscsr {
        return if value & DSCSR_CDS != 0 {
            "secure"
        } else {
            "non_secure"
        };
    }
    if exc_return >> 24 == 0xFF {
        return if exc_return & (1 << 6) != 0 {
            "secure"
        } else {
            "non_secure"
        };
    }
    "unknown"
}

pub(super) fn secure_fault_regs_accessible(
    profile: ArmProfile,
    dhcsr: Option<u32>,
    security_state: &str,
) -> bool {
    profile.trustzone && secure_debug_enabled(dhcsr) && security_state == "secure"
}

fn read_arm_stack_limits(
    ctx: &mut McpContext,
    sid: u64,
    clock_hz: u32,
    ap: u8,
    profile: ArmProfile,
    security_state: &str,
) -> (Option<u32>, Option<u32>, Option<String>) {
    use probex_core::ArmCoreRegOp;
    if !profile.mainline || !profile.trustzone {
        return (None, None, None);
    }
    let (msp_selector, psp_selector) = match security_state {
        "secure" => (DCRSR_MSPLIM_S, DCRSR_PSPLIM_S),
        "non_secure" => (DCRSR_MSPLIM_NS, DCRSR_PSPLIM_NS),
        _ => {
            return (
                None,
                None,
                Some("current security state is unknown; stack limits were not read".into()),
            )
        }
    };
    match ctx.client.arm_core_registers_batch(
        SessionId(sid),
        clock_hz,
        ap,
        vec![
            ArmCoreRegOp::Read(msp_selector),
            ArmCoreRegOp::Read(psp_selector),
        ],
    ) {
        Ok(result) => (
            result
                .items
                .first()
                .filter(|item| {
                    item.status
                        .is_none_or(|status| status == probex_core::FirmwareStatus::Ok)
                })
                .map(|item| item.value),
            result
                .items
                .get(1)
                .filter(|item| {
                    item.status
                        .is_none_or(|status| status == probex_core::FirmwareStatus::Ok)
                })
                .map(|item| item.value),
            result
                .cleanup_status
                .filter(|status| *status != probex_core::FirmwareStatus::Ok)
                .map(|status| format!("stack-limit cleanup status {status:?}")),
        ),
        Err(error) => (None, None, Some(error.to_string())),
    }
}

pub(super) fn stack_aligned(sp: u32, address_size: u8) -> bool {
    sp != 0 && sp % u32::from(address_size.max(1)) == 0 && sp >= 0x1000
}

fn diagnose_arm(
    ctx: &mut McpContext,
    sid: u64,
    key: CoreKey,
    clock_hz: u32,
    ap: u8,
    max_frames: usize,
    rtt_tail_bytes: u64,
) -> Result<Value, ToolError> {
    use probex_core::{ArmCoreRegBatchResult, ArmCoreRegOp};
    let read_word = |ctx: &mut McpContext, address: u32| -> Result<u32, ToolError> {
        let bytes = ctx
            .client
            .arm_mem_read(SessionId(sid), clock_hz, ap, address, 1)
            .map_err(ToolError::from_client)?;
        little_u32(&bytes)
    };
    let cpuid = match read_word(ctx, 0xE000_ED00) {
        Ok(value) => value,
        Err(error) => {
            return Ok(unavailable_fault(
                ctx,
                sid,
                key,
                &format!("CPUID is unavailable: {error}"),
                rtt_tail_bytes,
            ))
        }
    };
    let part = ((cpuid >> 4) & 0x0fff) as u16;
    let profile = arm_profile(part);
    let architecture = profile.architecture;
    let fault_regs_present = profile.fault_regs_present;
    let mainline = profile.mainline;
    let trustzone = profile.trustzone;
    let regs = match ctx.client.arm_core_registers_batch(
        SessionId(sid),
        clock_hz,
        ap,
        vec![
            ArmCoreRegOp::Read(15),
            ArmCoreRegOp::Read(13),
            ArmCoreRegOp::Read(14),
        ],
    ) {
        Ok(registers) => registers,
        Err(error) => {
            return Ok(unavailable_fault(
                ctx,
                sid,
                key,
                &format!("core registers are unavailable: {error}"),
                rtt_tail_bytes,
            ))
        }
    };
    let ArmCoreRegBatchResult { items, .. } = regs;
    let pc = items.first().map(|item| item.value).unwrap_or(0);
    let sp = items.get(1).map(|item| item.value).unwrap_or(0);
    let lr = items.get(2).map(|item| item.value).unwrap_or(0);
    let mut fault_registers = Map::new();
    let mut fault_register_read_errors = Map::new();
    if fault_regs_present {
        read_fault_register(
            ctx,
            sid,
            clock_hz,
            ap,
            &mut fault_registers,
            &mut fault_register_read_errors,
            "cfsr",
            0xE000_ED28,
        );
        read_fault_register(
            ctx,
            sid,
            clock_hz,
            ap,
            &mut fault_registers,
            &mut fault_register_read_errors,
            "hfsr",
            0xE000_ED2C,
        );
        read_fault_register(
            ctx,
            sid,
            clock_hz,
            ap,
            &mut fault_registers,
            &mut fault_register_read_errors,
            "mmfar",
            0xE000_ED34,
        );
        read_fault_register(
            ctx,
            sid,
            clock_hz,
            ap,
            &mut fault_registers,
            &mut fault_register_read_errors,
            "bfar",
            0xE000_ED38,
        );
    }
    let dhcsr = read_word(ctx, ARM_DHCSR).ok();
    let dscsr = if trustzone {
        read_word(ctx, ARM_DSCSR).ok()
    } else {
        None
    };
    let security_state = arm_security_state(profile, dscsr, lr);
    let secure_access = secure_fault_regs_accessible(profile, dhcsr, security_state);
    let (msplim, psplim, stack_limit_error) =
        read_arm_stack_limits(ctx, sid, clock_hz, ap, profile, security_state);
    if let Some(value) = msplim {
        fault_registers.insert("msplim".into(), json!(value));
    }
    if let Some(value) = psplim {
        fault_registers.insert("psplim".into(), json!(value));
    }
    if let Some(error) = stack_limit_error {
        fault_register_read_errors.insert("stack_limits".into(), json!(error));
    }
    if secure_access {
        read_fault_register(
            ctx,
            sid,
            clock_hz,
            ap,
            &mut fault_registers,
            &mut fault_register_read_errors,
            "sfsr",
            0xE000_EDE4,
        );
        read_fault_register(
            ctx,
            sid,
            clock_hz,
            ap,
            &mut fault_registers,
            &mut fault_register_read_errors,
            "sfar",
            0xE000_EDE8,
        );
    }
    let fpccr = if mainline {
        read_word(ctx, ARM_FPCCR).ok()
    } else {
        None
    };
    let lazy_stacking_active = fpccr.is_some_and(|value| value & 1 != 0);
    let aligned_stack = stack_aligned(sp, 4);
    let stack_probe_failed = if aligned_stack {
        ctx.client
            .arm_mem_read(SessionId(sid), clock_hz, ap, sp, 1)
            .is_err()
    } else {
        true
    };
    let (frame_layout, exception_stack_failed) =
        arm_exception_frame(lr, sp, lazy_stacking_active, ctx, sid, clock_hz, ap);
    let mut frames = vec![json!({
        "frame": 0,
        "pc": format!("0x{pc:08x}"),
        "sp": format!("0x{sp:08x}"),
        "lr": format!("0x{lr:08x}"),
        "source": source_for(ctx, sid, key, pc),
    })];
    if let Some(exception) = frame_layout {
        frames.push(exception);
    }
    let (confidence, stop_reason, unwind_stack_failed) = unwind_arm(
        ctx,
        sid,
        key,
        TargetArch::ArmSwd,
        clock_hz,
        ap,
        pc,
        sp,
        lr,
        max_frames,
        &mut frames,
    );
    let rtt_tail = rtt_tail(ctx, sid, key, rtt_tail_bytes);
    Ok(json!({
        "session_id": sid,
        "core": key,
        "architecture": architecture,
        "cpuid": format!("0x{cpuid:08x}"),
        "security_state": security_state,
        "secure_debug_enabled": secure_debug_enabled(dhcsr),
        "dscsr": dscsr.map(|value| format!("0x{value:08x}")),
        "secure_fault_regs_accessible": secure_access,
        "fault_registers": fault_registers,
        "fault_register_read_errors": fault_register_read_errors,
        "fpccr": fpccr.map(|value| format!("0x{value:08x}")),
        "lazy_stacking_active": lazy_stacking_active,
        "frames": frames,
        "unwind_confidence": confidence,
        "unwind_stop_reason": stop_reason,
        "stack_unreadable": !aligned_stack || stack_probe_failed || exception_stack_failed || unwind_stack_failed,
        "rtt_tail": rtt_tail,
    }))
}

fn diagnose_riscv(
    ctx: &mut McpContext,
    sid: u64,
    key: CoreKey,
    _max_frames: usize,
    rtt_tail_bytes: u64,
) -> Result<Value, ToolError> {
    use probex_core::CsrOperation;
    let result = match ctx.client.csr_batch(
        SessionId(sid),
        vec![
            CsrOperation::Read(0x341),
            CsrOperation::Read(0x342),
            CsrOperation::Read(0x343),
            CsrOperation::Read(0x7b0),
        ],
    ) {
        Ok(result) => result,
        Err(error) => {
            return Ok(unavailable_fault(
                ctx,
                sid,
                key,
                &format!("fault CSRs are unavailable: {error}"),
                rtt_tail_bytes,
            ))
        }
    };
    let value = |index: usize| -> Option<u64> {
        result
            .items
            .get(index)
            .and_then(|item| item.as_ref().ok().copied().flatten())
    };
    let mepc = value(0).unwrap_or(0);
    let mut fault_registers = Map::new();
    fault_registers.insert("mcause".into(), json!(value(1)));
    fault_registers.insert("mepc".into(), json!(value(0)));
    fault_registers.insert("mtval".into(), json!(value(2)));
    fault_registers.insert("dcsr".into(), json!(value(3)));
    let rtt_tail = rtt_tail(ctx, sid, key, rtt_tail_bytes);
    Ok(json!({
        "session_id": sid,
        "core": key,
        "architecture": "riscv",
        "security_state": "unknown",
        "secure_fault_regs_accessible": false,
        "fault_registers": fault_registers,
        "frames": [{
            "frame": 0,
            "pc": format!("0x{mepc:08x}"),
            "source": source_for(ctx, sid, key, mepc as u32),
        }],
        "unwind_confidence": "pc_lr_only",
        "unwind_stop_reason": "RISC-V return-address discovery is unavailable without CFI",
        "stack_unreadable": false,
        "rtt_tail": rtt_tail,
    }))
}

fn arm_exception_frame(
    lr: u32,
    sp: u32,
    lazy_stacking_active: bool,
    ctx: &mut McpContext,
    sid: u64,
    clock_hz: u32,
    ap: u8,
) -> (Option<Value>, bool) {
    if (lr >> 24) != 0xFF {
        return (None, false);
    }
    if sp % 4 != 0 || sp < 0x1000 {
        return (None, true);
    }
    let extended = lr & (1 << 4) == 0;
    let words = if extended { 26 } else { 8 };
    let expected = usize::try_from(words * 4).unwrap_or(usize::MAX);
    let bytes = match ctx
        .client
        .arm_mem_read(SessionId(sid), clock_hz, ap, sp, words)
    {
        Ok(bytes) if bytes.len() >= expected => bytes,
        _ => return (None, true),
    };
    let (Ok(stacked_lr), Ok(stacked_pc)) = (little_u32(&bytes[20..24]), little_u32(&bytes[24..28]))
    else {
        return (None, true);
    };
    (
        Some(json!({
            "frame": "exception",
            "exc_return": format!("0x{lr:08x}"),
            "frame_bytes": expected,
            "stacked_pc": format!("0x{stacked_pc:08x}"),
            "stacked_lr": format!("0x{stacked_lr:08x}"),
            "extended_fpu_mve": extended,
            "lazy_stacking_active": lazy_stacking_active,
        })),
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn unwind_arm(
    ctx: &mut McpContext,
    sid: u64,
    key: CoreKey,
    arch: TargetArch,
    clock_hz: u32,
    ap: u8,
    pc: u32,
    sp: u32,
    lr: u32,
    max_frames: usize,
    frames: &mut Vec<Value>,
) -> (&'static str, Option<String>, bool) {
    if !stack_aligned(sp, 4) {
        return (
            "pc_lr_only",
            Some("stack pointer is unaligned or unreadable".into()),
            true,
        );
    }
    let Some(binding) = ctx.symbol_bindings.get(&(sid, key)).cloned() else {
        return ("pc_lr_only", Some("no DWARF ELF is bound".into()), false);
    };
    let mut stack_read_failed = false;
    let outcome = binding.elf.unwind_frames(
        pc.into(),
        sp.into(),
        lr.into(),
        max_frames,
        |address, len| {
            read_target(ctx, sid, arch, clock_hz, ap, address, len).map_err(|error| {
                stack_read_failed = true;
                probex_symbols::SymbolError::TypeMismatch(error.message)
            })
        },
    );
    match outcome {
        Ok(probex_symbols::UnwindOutcome {
            frames: dwarfs,
            confidence,
            stop_reason,
        }) => {
            for frame in dwarfs.into_iter().skip(1) {
                let source = binding.elf.symbolize_addr(frame.pc);
                frames.push(json!({
                    "frame": frames.len(),
                    "pc": format!("0x{:08x}", frame.pc),
                    "sp": format!("0x{:08x}", frame.sp),
                    "source": source,
                }));
            }
            (confidence.as_str(), stop_reason, stack_read_failed)
        }
        Err(error) => ("pc_lr_only", Some(error.to_string()), stack_read_failed),
    }
}

fn source_for(
    ctx: &mut McpContext,
    sid: u64,
    key: CoreKey,
    pc: u32,
) -> Option<probex_symbols::SourceLocation> {
    ctx.symbol_bindings
        .get(&(sid, key))
        .and_then(|binding| binding.elf.symbolize_addr(pc.into()))
}

fn rtt_tail(ctx: &mut McpContext, sid: u64, key: CoreKey, max_bytes: u64) -> String {
    let Some(binding) = ctx.symbol_bindings.get(&(sid, key)) else {
        return String::new();
    };
    let Some(rtt) = binding.rtt.as_ref() else {
        return String::new();
    };
    let Ok(address) = u32::try_from(rtt.address) else {
        return String::new();
    };
    let meta = match ctx.sessions.get(&sid) {
        Some(meta) => meta,
        None => return String::new(),
    };
    let arm_ap = match key {
        CoreKey::ArmAp(ap) => ap,
        CoreKey::RiscvHart(_) => meta.arm_ap,
    };
    let bytes = match meta.arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => ctx
            .client
            .arm_rtt_read(
                SessionId(sid),
                meta.clock_hz,
                arm_ap,
                address,
                0,
                max_bytes.min(u16::MAX as u64) as u16,
            )
            .map(|reply| reply.data)
            .unwrap_or_default(),
        TargetArch::Riscv => ctx
            .client
            .read_rtt_with_options(
                SessionId(sid),
                None,
                0,
                Some(address),
                Some(max_bytes.min(u32::MAX as u64) as u32),
            )
            .unwrap_or_default(),
        TargetArch::RawTap => Vec::new(),
    };
    String::from_utf8_lossy(&bytes).into_owned()
}
