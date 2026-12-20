// SPDX-License-Identifier: BSD-3-Clause

//! Core execution control, register dumps/batches, memory R/W, and breakpoints/watchpoints.

use std::sync::mpsc::RecvTimeoutError;
use std::time::Duration;

use probex_core::ArmNresetOp;
use probex_proto::{IpcRequest, IpcResponse, ResetDelay, ResetKind, ResetRequest, SessionId};
use probex_runtime::{CoreControl, DebugError, DebugTarget, RiscvContextKind, StopGuard};
use serde_json::{json, Value};

use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{session_id_arg, ToolError};

#[path = "arm_native.rs"]
mod arm_native;
mod breakpoints;
mod memory;
mod registers;
mod schemas;

pub use schemas::specs;

pub fn handle(ctx: &mut McpContext, name: &str, args: &Value) -> Result<Option<Value>, ToolError> {
    match name {
        "probex_core_control" => handle_core_control(ctx, args).map(Some),
        "probex_register_dump" => registers::handle_register_dump(ctx, args).map(Some),
        "probex_register_batch" => registers::handle_register_batch(ctx, args).map(Some),
        "probex_memory_read" => memory::handle_memory_read(ctx, args).map(Some),
        "probex_memory_write" => memory::handle_memory_write(ctx, args).map(Some),
        "probex_breakpoints" => breakpoints::handle_breakpoints(ctx, args).map(Some),
        _ => Ok(None),
    }
}

fn handle_core_control(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("status");
    let (arch, clock_hz, default_ap, hart) = {
        let m = ctx.session_mut(sid)?;
        (m.arch, m.clock_hz, m.arm_ap, m.default_hart)
    };
    let ap = parse::opt_u8(args, "ap")?.unwrap_or(default_ap);
    let if_stop_id = parse::opt_u64(args, "if_stop_id")?;
    let arm = matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag);
    let view = args.get("context").and_then(Value::as_str);
    let capture_core = arm && matches!(view, Some("core" | "brief" | "fault"));
    let context = match args.get("context") {
        Some(_) if capture_core => {
            if !matches!(
                action,
                "halt" | "step" | "resume" | "wait_stop" | "stop_snapshot"
            ) {
                return Err(ToolError::invalid_params(
                    "context requires a Cortex-M stop operation",
                ));
            }
            None
        }
        None => None,
        Some(_)
            if arch != TargetArch::Riscv
                || !matches!(action, "halt" | "step" | "wait_stop" | "stop_snapshot") =>
        {
            return Err(ToolError::invalid_params(
                "context requires RISC-V halt, step, wait_stop or stop_snapshot",
            ));
        }
        Some(value) => Some(match value.as_str() {
            Some("debug") => RiscvContextKind::Debug,
            Some("brief") => RiscvContextKind::Brief,
            Some("fault") => RiscvContextKind::Fault,
            Some("breakpoint") => RiscvContextKind::Breakpoint,
            _ => {
                return Err(ToolError::invalid_params(
                    "context must be debug, brief, fault or breakpoint",
                ))
            }
        }),
    };
    let plan = if matches!(context, Some(RiscvContextKind::Breakpoint)) {
        Some(super::stop_context::Plan::prepare(
            ctx.symbol_bindings
                .get(&(sid, probex_proto::CoreKey::RiscvHart(hart))),
            args,
        )?)
    } else if [
        "variables",
        "max_frames",
        "parameters",
        "locals",
        "callers",
        "pointer_ranges",
        "pointer_bytes",
    ]
    .iter()
    .any(|key| args.get(key).is_some())
    {
        return Err(ToolError::invalid_params(
            "variable, caller, pointer and max_frames options require breakpoint context",
        ));
    } else {
        None
    };
    if if_stop_id == Some(0)
        || if_stop_id.is_some()
            && !(matches!(action, "resume" | "step")
                || !arm && matches!(action, "trigger_candidates" | "step_past_owned"))
    {
        return Err(ToolError::invalid_params("if_stop_id requires a nonzero stop for resume, step, trigger_candidates, or step_past_owned"));
    }
    if args.get("reset_request").is_some() && (action != "reset" || arch != TargetArch::Riscv) {
        return Err(ToolError::invalid_params(
            "reset_request requires a RISC-V reset",
        ));
    }

    let target = if arm {
        DebugTarget::CortexM { clock_hz, ap }
    } else {
        DebugTarget::Riscv { hart }
    };
    if arch != TargetArch::RawTap && matches!(action, "native_caps" | "operation_result") {
        let res = arm_native::control(ctx, session_id, target, action, args)?;
        return Ok(json!({"session_id":sid,"arch":arch,"result":res}));
    }
    if action == "capabilities" && arch != TargetArch::RawTap {
        let caps = ctx
            .client
            .debug_core_capabilities(session_id, target)
            .map_err(debug_error)?;
        let guard = |guard| match guard {
            Some(StopGuard::Runtime) => Some("runtime"),
            Some(StopGuard::Firmware) => Some("firmware"),
            None => None,
        };
        return Ok(json!({ "session_id": sid, "arch": arch, "result": {
            "stop_snapshot": caps.stop_snapshot,
            "wait_stop": caps.wait_stop,
            "resume_guard": guard(caps.resume_guard),
            "step_guard": guard(caps.step_guard),
        } }));
    }

    let command = match action {
        "status" => Some(CoreControl::Status),
        "stop_snapshot" => Some(CoreControl::StopSnapshot),
        "halt" => Some(CoreControl::Halt),
        "resume" => Some(CoreControl::Resume { if_stop_id }),
        "step" => Some(CoreControl::Step {
            count: parse::opt_u32(args, "steps")?.unwrap_or(1),
            if_stop_id,
        }),
        "wait_stop" => Some(CoreControl::WaitStop {
            after_stop_id: parse::opt_u64(args, "after_stop_id")?,
            timeout: Duration::from_millis(u64::from(
                parse::opt_u32(args, "timeout_ms")?.unwrap_or(1000),
            )),
        }),
        _ => None,
    };
    if let Some(command) = command.filter(|_| arch != TargetArch::RawTap) {
        let managed = ctx
            .sessions
            .get_mut(&sid)
            .expect("session was validated above");
        let cancel_requests = ctx.cancel_requests.clone();
        let request_id = ctx.active_request_id.clone();
        let cancelled = || cancel_requests.lock().unwrap().contains(&request_id);
        let (result, core_registers) = if capture_core {
            ctx.client
                .debug_arm_context(
                    session_id,
                    clock_hz,
                    ap,
                    command,
                    view == Some("fault"),
                    cancelled,
                )
                .map_err(debug_error)?
        } else {
            let result = ctx
                .client
                .debug_core_control_cancellable(
                    session_id,
                    target,
                    command,
                    plan.as_ref().map(|p| p.stack_plan()),
                    |wait| {
                        let event = managed
                            .events
                            .as_ref()
                            .ok_or(RecvTimeoutError::Disconnected)?
                            .recv_timeout(wait)?;
                        managed.record_event(&event);
                        Ok(event)
                    },
                    cancelled,
                )
                .map_err(debug_error)?;
            (result, None)
        };
        // The control operation has already succeeded. Keep its receipt
        // even if the optional register read fails or the stop changes.
        let mut fused_walk = false;
        let captured = context.map(|kind| {
            let Some(capture) = ctx
                .client
                .riscv_stop_context(
                    session_id,
                    hart,
                    &result,
                    kind,
                    plan.as_ref()
                        .map_or((&[][..], 0, None), |plan| plan.stack_plan()),
                )
                .map_err(debug_error)?
            else {
                return Ok(None);
            };
            let registers: serde_json::Map<_, _> = capture
                .registers
                .iter()
                .map(|&(name, value)| (name.to_owned(), json!(format!("0x{value:08x}"))))
                .collect();
            let mut data =
                json!({"hart":capture.hart, "stop_id":capture.stop_id, "registers":registers});
            fused_walk = capture.dm_stop.as_ref().is_some_and(|dm| dm.walk.is_some());
            if let Some(plan) = plan {
                plan.collect(&mut ctx.client, session_id, &capture, &mut data)?;
            }
            Ok::<_, ToolError>(Some(data))
        });
        let observation = result.observation;
        let mut value = result
            .arm
            .map(|r| arm_native::receipt_json(ap, r))
            .or_else(|| result.legacy_arm.map(arm_status_json))
            .unwrap_or_else(|| json!({}));
        if let Some(receipt) = result.arm {
            if result.stopped.is_some() {
                value = json!({"snapshot":value,"stop_snapshot":value});
            } else if matches!(action, "stop_snapshot" | "halt") {
                value["stop_snapshot"] = value.clone();
            }
            match core_registers {
                Some(Ok(batch)) => {
                    let registers: serde_json::Map<_, _> = batch
                        .registers
                        .items
                        .into_iter()
                        .filter(|item| {
                            view != Some("brief") || matches!(item.selector,0..=3|13..=16)
                        })
                        .map(|item| {
                            (
                                probex_core::arm_core_reg_name(item.selector),
                                json!(format!("0x{:08x}", item.value)),
                            )
                        })
                        .collect();
                    value["context"] =
                        json!({"ap":ap, "stop_id":receipt.stop_id, "registers":registers});
                    if let Some(fault) = batch.fault {
                        value["context"]["fault"] = arm_native::fault_registers(fault);
                    }
                }
                Some(Err(error)) => {
                    value["context_error"] =
                        ToolError::runtime("register_capture", error, None).to_mcp_value();
                }
                None => {}
            }
        }
        if let Some(snapshot) = result.snapshot {
            value["stop_snapshot"] = json!(snapshot);
        }
        if let Some(error) = result.snapshot_error {
            value["stop_snapshot"] = Value::Null;
            value["snapshot_error"] = debug_error(error).to_mcp_value();
        }
        if action == "status" {
            if let Some(obs) = observation {
                value["state"] = json!(obs.state);
            }
            if !arm {
                value["recent_events"] = json!(managed.drain_events());
            }
        }
        if action == "halt" && !arm {
            value["halted"] = json!(true);
        }
        if action == "resume" {
            value["resumed"] = json!(result
                .arm
                .map_or(result.guard_accepted != Some(false), |r| r.command_accepted));
        }
        if let Some(ok) = result.guard_accepted {
            value["guard_accepted"] = json!(ok);
            if !arm {
                value["stop_id"] = json!(if_stop_id);
            }
            if !ok
                && (!arm
                    || result.arm.is_some_and(|r| {
                        r.status == probex_core::FirmwareStatus::ResourceConflict
                            && r.stop_id.map(u64::from) != if_stop_id
                    }))
            {
                value["reason"] = json!("stop_id_not_current");
            }
        }
        if let Some(count) = result.stepped_count {
            value["stepped"] = json!(count);
        }
        if let Some(at) = result.at {
            value["at"] = json!(at);
        }
        if let Some(stopped) = result.stopped {
            value["stopped"] = json!(stopped);
            if !stopped
                && result.arm.is_none_or(|r| {
                    matches!(
                        r.status,
                        probex_core::FirmwareStatus::Ok | probex_core::FirmwareStatus::Timeout
                    )
                })
            {
                value["timed_out"] = json!(true);
            }
        }
        if let Some(dm) = result.dm {
            value["dm_wait_polls"] = json!(dm.polls);
        }
        let mut result = value;
        if fused_walk {
            result["dm_walk_fused"] = json!(true);
        }
        match captured {
            Some(Ok(Some(data))) => result["context"] = data,
            Some(Err(error)) => result["context_error"] = error.to_mcp_value(),
            _ => {}
        }
        if let Some(observation) = observation {
            result["observation"] = json!({
                "state": observation.state,
                "stop_id": observation.stop_id,
                "pc": observation.pc,
                "reason": observation.reason,
            });
        }
        let mut reply = json!({ "session_id": sid, "arch": arch });
        reply["result"] = result;
        return Ok(reply);
    }

    if arm {
        if if_stop_id.is_some() {
            return Err(ToolError::invalid_params(
                "if_stop_id requires a RISC-V session",
            ));
        }
        let res = match action {
            "reset" => {
                let rk = parse::opt_str(args, "reset_kind").unwrap_or("nreset_pulse");
                if rk != "nreset_query" {
                    ctx.rtt_streams.stop_session(sid);
                    if let Some(monitor) = ctx.cpu_monitor.as_mut() {
                        monitor.stop_session(sid);
                    }
                    ctx.session_mut(sid)?.arm_rtt_control_by_ap.clear();
                }
                match rk {
                    "nreset_query" => {
                        let a = ctx
                            .client
                            .arm_nreset(session_id, ArmNresetOp::Query)
                            .map_err(ToolError::from_client)?;
                        json!({ "nreset_asserted": a })
                    }
                    "nreset_assert" => {
                        let a = ctx
                            .client
                            .arm_nreset(session_id, ArmNresetOp::Assert)
                            .map_err(ToolError::from_client)?;
                        json!({ "nreset_asserted": a })
                    }
                    "nreset_release" => {
                        let a = ctx
                            .client
                            .arm_nreset(session_id, ArmNresetOp::Release)
                            .map_err(ToolError::from_client)?;
                        json!({ "nreset_asserted": a })
                    }
                    _ => {
                        let _ = ctx
                            .client
                            .arm_nreset(session_id, ArmNresetOp::Assert)
                            .map_err(ToolError::from_client)?;
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        let released = ctx
                            .client
                            .arm_nreset(session_id, ArmNresetOp::Release)
                            .map_err(ToolError::from_client)?;
                        json!({ "nreset_pulsed": true, "nreset_asserted": released })
                    }
                }
            }
            other => {
                return Err(ToolError::invalid_params(format!(
                    "action '{other}' is only applicable on RISC-V sessions"
                )))
            }
        };
        return Ok(json!({ "session_id": sid, "arch": arch, "result": res }));
    }

    if arch == TargetArch::RawTap {
        return Err(ToolError::runtime(
            "wrong_mode",
            "Session was opened in 'raw' TAP mode (no CPU debug module attached)",
            Some("Use probex_jtag_raw / probex_cjtag_oscan1, or open a 'riscv'/'arm_swd'/'arm_jtag' session"),
        ));
    }

    let out = match action {
        "trigger_candidates" => {
            let stop_id = if_stop_id.ok_or_else(|| {
                ToolError::invalid_params("trigger_candidates requires if_stop_id")
            })?;
            let mask = parse::opt_u32(args, "slot_mask")?;
            let evidence = ctx
                .client
                .stop_trigger_candidates(session_id, stop_id, mask)
                .map_err(ToolError::from_client)?;
            json!({ "stop_id": stop_id, "scope": "candidate_slots", "evidence": evidence })
        }
        "step_past_owned" => {
            let stop_id = if_stop_id
                .ok_or_else(|| ToolError::invalid_params("step_past_owned requires if_stop_id"))?;
            match ctx
                .client
                .request(&IpcRequest::StepPastOwned {
                    session: session_id,
                    stop_id,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::NativeStepPast { outcome } => json!(outcome),
                IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "control_all" => {
            let resume = parse::opt_bool(args, "resume", false);
            expect_unit(
                ctx.client
                    .request(&IpcRequest::ControlAll {
                        session: session_id,
                        resume,
                    })
                    .map_err(ToolError::from_client)?,
            )?;
            json!({ "control_all": if resume { "resumed" } else { "halted" } })
        }
        "fence_i" => {
            expect_unit(
                ctx.client
                    .request(&IpcRequest::SynchronizeInstructions {
                        session: session_id,
                    })
                    .map_err(ToolError::from_client)?,
            )?;
            json!({ "fence_i": "ok" })
        }
        "configure_semihosting" => {
            let enabled = parse::opt_bool(args, "enabled", true);
            let hook = parse::opt_u32(args, "hook_addr")?;
            expect_unit(
                ctx.client
                    .request(&IpcRequest::ConfigureSemihosting {
                        session: session_id,
                        enabled,
                        hook,
                    })
                    .map_err(ToolError::from_client)?,
            )?;
            json!({ "semihosting_enabled": enabled, "hook_addr": hook })
        }
        "reset" => {
            let request = parse_reset_request(args)?;
            match ctx
                .client
                .request(&IpcRequest::Reset {
                    session: session_id,
                    request,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::ResetOutcome { outcome } => json!({ "outcome": outcome }),
                IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        other => {
            return Err(ToolError::invalid_params(format!(
                "unknown action '{other}'"
            )))
        }
    };

    Ok(json!({ "session_id": sid, "arch": arch, "result": out }))
}

fn parse_reset_request(args: &Value) -> Result<ResetRequest, ToolError> {
    if let Some(request) = args.get("reset_request") {
        return serde_json::from_value(request.clone())
            .map_err(|error| ToolError::invalid_params(format!("invalid reset_request: {error}")));
    }
    let kind = match parse::opt_str(args, "reset_kind").unwrap_or("ndm") {
        "ndm" => ResetKind::Ndm,
        "hart" => ResetKind::Hart,
        "tap" | "core_only" => ResetKind::Tap,
        "soft" | "system" | "soc_write" => return Err(ToolError::invalid_params(
            "soft and soc_write require a full reset_request with GPCR geometry or register writes",
        )),
        other => {
            return Err(ToolError::invalid_params(format!(
                "unknown reset_kind '{other}'"
            )))
        }
    };
    Ok(ResetRequest {
        kind,
        halt: parse::opt_bool(args, "halt_on_reset", false),
        delay: ResetDelay {
            min_ms: 0,
            default_ms: 10,
            max_ms: 200,
        },
        writes: Vec::new(),
        gpcr: None,
    })
}

pub(super) fn debug_error(error: DebugError) -> ToolError {
    match error {
        DebugError::Client(error) => ToolError::from_client(error),
        DebugError::InvalidArgument(message) => ToolError::invalid_params(message),
        DebugError::Unexpected(message) => ToolError::runtime("unexpected", message, None),
        DebugError::EventsUnavailable => ToolError::runtime(
            "events_unavailable",
            "session stop event subscription unavailable",
            None,
        ),
        DebugError::StopChanged => ToolError::runtime(
            "stop_changed",
            "No matching RISC-V stop for this register context",
            Some("Check stop_snapshot. Do not repeat a completed step or halt."),
        ),
        DebugError::ArmPoint(r) => ToolError::runtime("arm_point", format!("{r:?}"), None),
        DebugError::Cancelled => ToolError::runtime("cancelled", "MCP request cancelled", None),
    }
}

fn arm_status_json(s: probex_core::ArmCoreStatus) -> Value {
    json!({
        "halted": s.halted,
        "sleeping": s.sleeping,
        "lockup": s.lockup,
        "debug_enabled": s.debug_enabled,
        "reset_sticky": s.reset_sticky,
        "retire_sticky": s.retire_sticky,
        "dhcsr": format!("0x{:08x}", s.dhcsr),
        "dfsr": format!("0x{:08x}", s.dfsr),
    })
}

pub(super) fn expect_unit(resp: IpcResponse) -> Result<(), ToolError> {
    match resp {
        IpcResponse::Ok => Ok(()),
        IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
        other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
    }
}
