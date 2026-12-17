// SPDX-License-Identifier: BSD-3-Clause

//! Probe discovery, electrical inspection, bootloader entry, and session lifecycle tools.

use probex_proto::{ApprovalTarget, IpcRequest, IpcResponse, SessionId};
use serde_json::{json, Value};

use crate::parse;
use crate::state::McpContext;
use crate::tools::{ToolAnnotations, ToolError, ToolSpec};

mod session;

pub use session::decode_interface_info;
use session::{handle_session_manage, handle_session_open};

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "probex_probe_discover",
            description: "Discover attached ProbeX probes, transports, clocks, firmware info, USB diagnostics, VTref/IO status, and native Cortex-M/RV32 caps.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list", "status", "capabilities", "firmware_info", "usb_diagnostics", "electrical"],
                        "default": "list"
                    },
                    "probe": { "type": "string", "description": "USB serial, BUS:ADDR, or 'any'" },
                    "session_id": { "type": "integer", "description": "Inspect probe via open session without claiming USB" },
                }
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_probe_power_set",
            description: "Set target voltage (high-risk: requires explicit policy opt-in or approval and confirm=true).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "probe": { "type": "string" },
                    "preset": { "type": ["string", "integer"] },
                    "target_mv": { "type": "integer" },
                    "confirm": { "type": "boolean" }
                }
            }),
            annotations: ToolAnnotations::control(true, false),
        },
        ToolSpec {
            name: "probex_probe_bootloader",
            description: "Reboot probe into ISP/UF2 bootloader (high-risk: requires policy opt-in or approval and confirm=true).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "probe": { "type": "string" },
                    "destination": { "type": "string", "enum": ["isp", "uf2"], "default": "isp" },
                    "confirm": { "type": "boolean" }
                }
            }),
            annotations: ToolAnnotations::control(true, false),
        },
        ToolSpec {
            name: "probex_session_open",
            description: "Open a ProbeX debug session in riscv, arm_swd, arm_jtag, or raw TAP mode.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "mode": {
                        "type": "string",
                        "enum": ["riscv", "arm_swd", "arm_jtag", "raw"],
                        "default": "riscv"
                    },
                    "probe": { "type": "string" },
                    "transport": {
                        "type": "string",
                        "enum": ["jtag", "cjtag", "wch_sdi", "wch_rvswd", "jtag4_wire", "cjtag2_wire_oscan1"],
                        "description": "Defaults to wch_sdi for CH32X315/CH32V407, jtag otherwise. wch_rvswd uses verified SDI handoff and restores SDI on close."
                    },
                    "clock_hz": { "type": ["integer", "string"], "default": 0, "description": "Hz or auto (0). WCH fixed clocks must be advertised. Auto prefers 8 MHz SDI and up to 30 MHz RVSWD." },
                    "hart": { "type": "integer", "default": 0 },
                    "harts": { "type": "array", "items": { "type": "integer" } },
                    "lease": {"type":"string","enum":["control","observe"],"default":"control"},
                    "ap": { "type": "integer", "default": 0 },
                    "bypass_ir_bits": { "type": "integer", "default": 0 },
                    "power_up": { "type": "boolean", "default": true },
                    "board": { "type": "string", "description": "Board profile from probex://boards" },
                    "defer_discovery": { "type": "boolean", "default": false }
                }
            }),
            annotations: ToolAnnotations::control(false, false),
        },
        ToolSpec {
            name: "probex_session_manage",
            description: "Manage open sessions & dynamic toolset: list_open, status, capabilities, reset_session, select_hart, complete_attach, target_description, probe_frames, set_active, set_toolset, close, release.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["list_open", "status", "capabilities", "reset_session", "select_hart", "complete_attach", "target_description", "probe_frames", "set_active", "set_toolset", "close", "release"],
                        "default": "status"
                    },
                    "session_id": { "type": "integer" },
                    "toolset": { "type": "string", "enum": ["debug", "core", "full"], "description": "Active toolset for set_toolset" },
                    "ap": { "type": "integer" },
                    "aps": { "type": "array", "minItems": 1, "maxItems": 16, "items": { "type": "integer" } },
                    "hart": { "type": "integer" },
                    "force": { "type": "boolean", "default": false }
                }
            }),
            annotations: ToolAnnotations::control(false, true),
        },
    ]
}

pub fn handle(ctx: &mut McpContext, name: &str, args: &Value) -> Result<Option<Value>, ToolError> {
    match name {
        "probex_probe_power_set" => handle_power_set(ctx, args).map(Some),
        "probex_probe_bootloader" => handle_bootloader(ctx, args).map(Some),
        "probex_probe_discover" => handle_probe_discover(ctx, args).map(Some),
        "probex_session_open" => handle_session_open(ctx, args).map(Some),
        "probex_session_manage" => handle_session_manage(ctx, args).map(Some),
        _ => Ok(None),
    }
}

fn handle_probe_discover(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let action = parse::opt_str(args, "action").unwrap_or("list");
    let probe = ctx
        .probe_or_default(parse::opt_str(args, "probe"))
        .to_string();
    match action {
        "list" => match ctx.client.request(&IpcRequest::ListProbes) {
            Ok(IpcResponse::Probes { probes }) => Ok(json!({ "probes": probes })),
            Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
            Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            Err(e) => Err(ToolError::from_client(e)),
        },
        "status" => {
            let status = match parse::opt_u64(args, "session_id")? {
                Some(id) => {
                    if args.get("probe").is_some() {
                        return Err(ToolError::invalid_params(
                            "status accepts either probe or session_id",
                        ));
                    }
                    ctx.client.session_probe_status(SessionId(id))
                }
                None => ctx.client.probe_status(&probe),
            }
            .map_err(ToolError::from_client)?;
            Ok(json!(status))
        }
        "capabilities" if args.get("session_id").is_some() => {
            if args.get("probe").is_some() {
                return Err(ToolError::invalid_params(
                    "choose either session_id or probe",
                ));
            }
            let sid = super::session_id_arg(ctx, args)?;
            let session = ctx.session_mut(sid)?.summary();
            let status = ctx
                .client
                .session_probe_status(SessionId(sid))
                .map_err(ToolError::from_client)?;
            Ok(json!({"session":session, "capabilities": status.capabilities}))
        }
        "capabilities" => match ctx.client.request(&IpcRequest::ProbeCapabilities {
            probe_selector: probe.clone(),
        }) {
            Ok(IpcResponse::Capabilities { capabilities }) => {
                Ok(json!({ "probe": probe, "capabilities": capabilities }))
            }
            Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
            Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            Err(e) => Err(ToolError::from_client(e)),
        },
        "firmware_info" => {
            let info = ctx
                .client
                .firmware_info(&probe)
                .map_err(ToolError::from_client)?;
            Ok(json!({ "probe": probe, "firmware": info }))
        }
        "usb_diagnostics" => {
            let diag = ctx
                .client
                .usb_diagnostics(&probe)
                .map_err(ToolError::from_client)?;
            Ok(json!({ "probe": probe, "usb_diagnostics": diag }))
        }
        "electrical" => {
            let caps = ctx
                .client
                .electrical_capabilities(&probe)
                .map_err(ToolError::from_client)?;
            let status = if caps.supports_status_read {
                ctx.client.electrical_status(&probe).ok()
            } else {
                None
            };
            Ok(json!({
                "probe": probe,
                "capabilities": caps,
                "status": status,
            }))
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown action '{other}'"
        ))),
    }
}

fn handle_power_set(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    if !parse::opt_bool(args, "confirm", false) {
        return Err(ToolError::invalid_params(
            "probex_probe_power_set requires confirm=true",
        ));
    }
    let preset = parse_voltage_preset(args)?;
    let millivolts = voltage_mv(preset);
    if millivolts > ctx.policy.max_voltage_mv {
        return Err(ToolError::runtime(
            "policy_denied",
            format!(
                "requested voltage {millivolts} mV exceeds max_voltage_mv={}",
                ctx.policy.max_voltage_mv
            ),
            Some("Raise --max-voltage-mv only after confirming the target I/O limit"),
        ));
    }
    let probe = ctx
        .probe_or_default(parse::opt_str(args, "probe"))
        .to_string();
    if !ctx.policy.allow_power_control {
        let target = ApprovalTarget::SetElectrical {
            probe: probe.clone(),
            millivolts,
        };
        if ctx.client.is_daemon() {
            ctx.request_daemon_approval(target)?;
        } else if !ctx.request_foreground_approval(&target, 30_000) {
            return Err(no_foreground_approver("probex_probe_power_set"));
        }
    }
    let result = ctx
        .client
        .set_electrical_preset(&probe, preset)
        .map_err(ToolError::from_client)?;
    Ok(json!({"probe":probe,"requested_mv":millivolts,"result":result}))
}

fn handle_bootloader(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    if !parse::opt_bool(args, "confirm", false) {
        return Err(ToolError::invalid_params(
            "probex_probe_bootloader requires confirm=true",
        ));
    }
    let destination = match parse::opt_str(args, "destination").unwrap_or("isp") {
        "isp" => 1,
        "uf2" => 2,
        other => {
            return Err(ToolError::invalid_params(format!(
                "invalid bootloader destination '{other}' (expected 'isp' or 'uf2')"
            )))
        }
    };
    let probe = ctx
        .probe_or_default(parse::opt_str(args, "probe"))
        .to_string();
    if !ctx.policy.allow_bootloader {
        let target = ApprovalTarget::EnterBootloader {
            probe: probe.clone(),
            destination,
        };
        if ctx.client.is_daemon() {
            ctx.request_daemon_approval(target)?;
        } else if !ctx.request_foreground_approval(&target, 30_000) {
            return Err(no_foreground_approver("probex_probe_bootloader"));
        }
    }
    ctx.client
        .enter_bootloader(&probe, destination)
        .map_err(ToolError::from_client)?;
    Ok(json!({
        "probe": probe,
        "rebooting_to": if destination == 1 { "rom_isp" } else { "uf2" }
    }))
}

fn no_foreground_approver(tool: &str) -> ToolError {
    ToolError::runtime(
        "policy_denied",
        format!("{tool} has no foreground approver"),
        Some("Start probex-desktop/probexd for Human approval, or pass the explicit CLI policy opt-in"),
    )
}

fn voltage_mv(preset: probex_core::VoltagePreset) -> u16 {
    use probex_core::VoltagePreset;
    match preset {
        VoltagePreset::V3_3 => 3300,
        VoltagePreset::V1_8 => 1800,
        VoltagePreset::V5_0 => 5000,
        VoltagePreset::V1_2 => 1200,
        VoltagePreset::V2_5 => 2500,
        VoltagePreset::Auto => 0,
    }
}

fn parse_voltage_preset(args: &Value) -> Result<probex_core::VoltagePreset, ToolError> {
    if let Some(target_mv) = parse::opt_u16(args, "target_mv")? {
        return probex_core::VoltagePreset::from_mv(target_mv).ok_or_else(|| {
            ToolError::invalid_params(format!(
                "unsupported target_mv {target_mv} (supported presets: 3300, 1800, 5000, 1200, 2500, or 0 for auto)"
            ))
        });
    }
    let raw = args.get("preset").ok_or_else(|| {
        ToolError::invalid_params("set_electrical requires 'preset' or 'target_mv'")
    })?;
    if let Some(code) = raw.as_u64() {
        let code_u8 = u8::try_from(code)
            .map_err(|_| ToolError::invalid_params("preset numeric code must be 0..=5"))?;
        return probex_core::VoltagePreset::from_u8(code_u8).ok_or_else(|| {
            ToolError::invalid_params(format!(
                "invalid voltage preset code {code_u8} (expected 0..=5)"
            ))
        });
    }
    if let Some(s) = raw.as_str() {
        let norm = s.trim().to_ascii_lowercase().replace(['.', '-', '_'], "");
        return match norm.as_str() {
            "auto" | "followvref" | "5" => Ok(probex_core::VoltagePreset::Auto),
            "3v3" | "33v" | "3300" | "0" => Ok(probex_core::VoltagePreset::V3_3),
            "1v8" | "18v" | "1800" | "1" => Ok(probex_core::VoltagePreset::V1_8),
            "5v0" | "5v" | "50v" | "5000" | "2" => Ok(probex_core::VoltagePreset::V5_0),
            "1v2" | "12v" | "1200" | "3" => Ok(probex_core::VoltagePreset::V1_2),
            "2v5" | "25v" | "2500" | "4" => Ok(probex_core::VoltagePreset::V2_5),
            other => Err(ToolError::invalid_params(format!(
                "unknown voltage preset '{other}' (expected 'auto', '3v3', '1v8', '5v0', '1v2', or '2v5')"
            ))),
        };
    }
    Err(ToolError::invalid_params(
        "field 'preset' must be string or integer 0..=5",
    ))
}
