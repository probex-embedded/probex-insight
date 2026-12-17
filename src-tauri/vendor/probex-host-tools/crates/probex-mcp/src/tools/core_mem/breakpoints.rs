// SPDX-License-Identifier: BSD-3-Clause

//! Hardware/software breakpoint, flash breakpoint, and watchpoint management.

use probex_proto::{BreakpointKind, IpcRequest, IpcResponse, SessionId, WatchpointOptions};
use probex_runtime::{DebugError, DebugPoint, DebugPointResult, DebugTarget};
use serde_json::{json, Value};

use super::{arm_native, debug_error, expect_unit};
use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{session_id_arg, ToolError};

pub(super) fn handle_breakpoints(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("list_bp");
    let meta = ctx.session_mut(sid)?;
    let (arch, clock_hz, default_ap) = (meta.arch, meta.clock_hz, meta.arm_ap);
    let target = match arch {
        TargetArch::Riscv => DebugTarget::Riscv {
            hart: meta.default_hart,
        },
        TargetArch::ArmSwd | TargetArch::ArmJtag => DebugTarget::CortexM {
            clock_hz,
            ap: parse::opt_u8(args, "ap")?.unwrap_or(default_ap),
        },
        TargetArch::RawTap => {
            return Err(ToolError::runtime(
                "unsupported_arch",
                "Hardware points require a debug session",
                None,
            ))
        }
    };
    let arm = matches!(target, DebugTarget::CortexM { .. });
    let bp_kind = parse::opt_str(args, "kind").unwrap_or("hardware");
    let point = match action {
        "wp_caps" => Some(DebugPoint::Inventory),
        "set_bp" if bp_kind == "hardware" || (!arm && bp_kind == "auto") => {
            Some(DebugPoint::HardwareBreakpoint {
                address: crate::tools::semantic::breakpoint_address(ctx, args, sid)?,
            })
        }
        "set_wp" => {
            let kind = match parse::opt_str(args, "wp_mode").unwrap_or("write") {
                "read" => BreakpointKind::WatchRead,
                "write" => BreakpointKind::WatchWrite,
                "read_write" => BreakpointKind::WatchAccess,
                "access" => BreakpointKind::WatchAccess,
                other => {
                    return Err(ToolError::invalid_params(format!(
                        "unknown watchpoint mode '{other}'"
                    )))
                }
            };
            let address = crate::tools::semantic::breakpoint_address(ctx, args, sid)?;
            let options = if arm {
                if parse::opt_u32(args, "wp_access_size")?.unwrap_or(0) != 0
                    || parse::opt_u32(args, "wp_size")?.unwrap_or(0) != 0
                    || args.get("wp_value").is_some()
                    || args.get("wp_value_mask").is_some()
                {
                    return Err(ToolError::invalid_params(
                        "Cortex-M DWT requires any access width and address-only matching; use wp_length",
                    ));
                }
                WatchpointOptions {
                    length: parse::opt_u32(args, "wp_length")?.unwrap_or(1),
                    ..WatchpointOptions::default()
                }
            } else {
                parse_watchpoint_options(args, address)?
            };
            Some(DebugPoint::Watchpoint {
                address,
                kind,
                options,
            })
        }
        "clear_bp" | "clear_wp" => {
            let id = if arm {
                let id = parse::opt_u32(args, "point_id")?;
                let address = parse::opt_u32(args, "address")?;
                if id.is_none() && address.is_none() {
                    return Err(ToolError::invalid_params("provide point_id or address"));
                }
                let points = ctx
                    .client
                    .debug_points(session_id, target, action == "clear_wp")
                    .map_err(debug_error)?;
                let mut matches = points.iter().map(|p| p.handle).filter(|p| {
                    id.is_none_or(|i| p.id == i) && address.is_none_or(|a| p.address == a)
                });
                let point = matches.next().ok_or_else(|| {
                    ToolError::invalid_params("no matching point on this AP for this point type")
                })?;
                if matches.next().is_some() {
                    return Err(ToolError::invalid_params(
                        "multiple points at this address, specify point_id",
                    ));
                }
                point.id
            } else {
                match parse::opt_u32(args, "point_id")? {
                    Some(id) => {
                        if parse::opt_u32(args, "address")?.is_some_and(|address| address != id) {
                            return Err(ToolError::invalid_params(
                                "point_id and address must match",
                            ));
                        }
                        id
                    }
                    None => parse::req_u32(args, "address")?,
                }
            };
            Some(DebugPoint::Remove {
                id,
                watchpoint: action == "clear_wp",
            })
        }
        _ => None,
    };
    if let Some(point) = point {
        let ap = match target {
            DebugTarget::CortexM { ap, .. } => ap,
            _ => 0,
        };
        let result = match ctx.client.debug_point(session_id, target, point.clone()) {
            Err(DebugError::ArmPoint(receipt)) => {
                let mut v = arm_native::receipt_json(ap, receipt);
                if receipt.action == 7 && receipt.detail != 0 {
                    v["point_id"] = json!(receipt.token);
                    v["slot"] = json!(receipt.detail >> 8);
                }
                match point {
                    DebugPoint::Remove { id, .. } => {
                        v["point_id"] = json!(id);
                        v["cleared"] = json!(false);
                    }
                    DebugPoint::Inventory => {}
                    _ => v["set"] = json!(false),
                }
                return Err(debug_error(DebugError::ArmPoint(receipt)).with_receipt(v));
            }
            other => other.map_err(debug_error)?,
        };
        let mut value = result
            .arm_receipt()
            .map(|r| arm_native::receipt_json(ap, r))
            .unwrap_or_else(|| json!({}));
        match result {
            DebugPointResult::Inventory { capabilities, arm } => {
                if let Some(caps) = capabilities {
                    value["watchpoint_capabilities"] = json!(caps);
                }
                if let Some(r) = arm {
                    value["fpb_slots"] = json!(r.detail & 255);
                    value["fpb_revision"] = json!((r.detail >> 8) & 255);
                    let gated = r.detail & (1 << 24) != 0;
                    value["dwt_gated"] = json!(gated);
                    value["dwt_slots"] = json!((!gated).then_some((r.detail >> 16) & 255));
                }
            }
            DebugPointResult::Installed { handle, arm } => {
                value["set"] = json!(true);
                value["id"] = json!(handle.id);
                value["point_id"] = json!(handle.id);
                value["address"] = json!(format!("0x{:08x}", handle.address));
                if let Some(r) = arm {
                    value["slot"] = json!(r.detail >> 8);
                }
                if let DebugPoint::Watchpoint { kind, options, .. } = point {
                    value["kind"] = json!(kind);
                    value["options"] = json!(options);
                }
            }
            DebugPointResult::Removed { id, .. } => {
                value["cleared"] = json!(true);
                value["point_id"] = json!(id);
                if !arm {
                    value["address"] = json!(format!("0x{id:08x}"));
                }
            }
        }
        return Ok(value);
    }
    if matches!(action, "list_bp" | "list_wp") {
        let watch = action == "list_wp";
        let points = ctx
            .client
            .debug_points(session_id, target, watch)
            .map_err(debug_error)?;
        let list: Vec<_> = points
            .into_iter()
            .map(|entry| {
                let point = entry.handle;
                let mut item = json!({
                    "point_id":point.id,"address":format!("0x{:08x}",point.address),
                    "kind":point.kind,"enabled":entry.enabled
                });
                if point.cleanup_required {
                    item["cleanup_required"] = json!(true);
                }
                if let Some(options) = entry.options {
                    item["options"] = json!(options);
                    item["slot_count"] = json!(entry.slot_count);
                }
                item
            })
            .collect();
        return Ok(if watch {
            json!({"watchpoints":list})
        } else {
            json!({"breakpoints":list})
        });
    }
    if arm {
        return Err(ToolError::invalid_params(
            "Cortex-M supports list_bp, list_wp, wp_caps, hardware set_bp, set_wp, clear_bp and clear_wp",
        ));
    }
    match action {
        "set_bp" => {
            if bp_kind != "software" {
                return Err(ToolError::invalid_params(format!(
                    "unknown breakpoint kind '{bp_kind}' (expected 'hardware' or 'software')"
                )));
            }
            let addr = parse::req_u32(args, "address")?;
            match ctx
                .client
                .request(&IpcRequest::SetBreakpoint {
                    session: session_id,
                    kind: BreakpointKind::Software,
                    addr,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::BreakpointId { id } => Ok(
                    json!({ "set": true, "address": format!("0x{addr:08x}"), "id": id, "point_id": id }),
                ),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "enable_bp" | "disable_bp" => {
            let addr = parse::req_u32(args, "address")?;
            let enabled = action == "enable_bp";
            expect_unit(
                ctx.client
                    .request(&IpcRequest::SetBreakpointEnabled {
                        session: session_id,
                        addr,
                        enabled,
                    })
                    .map_err(ToolError::from_client)?,
            )?;
            Ok(json!({ "address": format!("0x{addr:08x}"), "enabled": enabled }))
        }
        "edit_flash_bp" => {
            let parse_list = |key: &str| -> Result<Vec<u32>, ToolError> {
                match args.get(key) {
                    Some(Value::Array(arr)) => arr
                        .iter()
                        .map(|v| parse::parse_u32(v, key))
                        .collect::<Result<Vec<_>, _>>(),
                    _ => Ok(Vec::new()),
                }
            };
            let add = parse_list("add_addrs")?;
            let remove = parse_list("remove_addrs")?;
            expect_unit(
                ctx.client
                    .request(&IpcRequest::EditFlashBreakpoints {
                        session: session_id,
                        add: add.clone(),
                        remove: remove.clone(),
                        enable: Vec::new(),
                    })
                    .map_err(ToolError::from_client)?,
            )?;
            Ok(json!({ "added": add.len(), "removed": remove.len() }))
        }
        "flash_recovery" => match ctx
            .client
            .request(&IpcRequest::GetFlashRecovery {
                session: session_id,
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::FlashRecovery { status } => Ok(json!({ "flash_recovery": status })),
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        "execution_isolation" => match ctx
            .client
            .request(&IpcRequest::GetExecutionIsolation {
                session: session_id,
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::ExecutionIsolation { status } => {
                Ok(json!({ "execution_isolation": status }))
            }
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        other => Err(ToolError::invalid_params(format!(
            "unknown breakpoint action '{other}'"
        ))),
    }
}

fn parse_watchpoint_options(args: &Value, address: u32) -> Result<WatchpointOptions, ToolError> {
    let mut options = WatchpointOptions::default();
    if let Some(size) = parse::opt_u8(args, "wp_size")? {
        if args.get("wp_access_size").is_some() || args.get("wp_length").is_some() {
            return Err(ToolError::invalid_params(
                "use wp_size or wp_access_size/wp_length",
            ));
        }
        options.access_size = size;
        options.length = u32::from(size.max(1));
    } else {
        options.access_size = parse::opt_u8(args, "wp_access_size")?.unwrap_or(options.access_size);
        options.length = parse::opt_u32(args, "wp_length")?.unwrap_or(options.length);
    }
    options.value = parse::opt_u32(args, "wp_value")?;
    options.value_mask = parse::opt_u32(args, "wp_value_mask")?.unwrap_or(0);
    if !matches!(options.access_size, 0 | 1 | 2 | 4 | 8) {
        return Err(ToolError::invalid_params(
            "watchpoint access width must be 0, 1, 2, 4, or 8 bytes",
        ));
    }
    if options.length == 0 || u64::from(address) + u64::from(options.length) > 1u64 << 32 {
        return Err(ToolError::invalid_params(
            "watchpoint length must describe a nonempty range within RV32",
        ));
    }
    if options.value.is_none() && options.value_mask != 0 {
        return Err(ToolError::invalid_params("wp_value_mask requires wp_value"));
    }
    Ok(options)
}
