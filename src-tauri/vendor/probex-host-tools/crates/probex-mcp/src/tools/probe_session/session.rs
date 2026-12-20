// SPDX-License-Identifier: BSD-3-Clause

use probex_proto::{
    IpcRequest, IpcResponse, LeaseKind, SessionConfig, SessionId, TargetSetup, TransportType,
};
use serde_json::{json, Value};

use super::super::{session_id_arg, tools_for, ToolError};
use crate::parse;
use crate::state::{ManagedSession, McpContext, TargetArch, Toolset};

fn parse_wire(s: &str) -> Result<TransportType, ToolError> {
    match s.to_ascii_lowercase().as_str() {
        "jtag" | "jtag4_wire" | "jtag_4wire" | "4wire" => Ok(TransportType::Jtag4Wire),
        "cjtag" | "cjtag2_wire_oscan1" | "cjtag_2wire_oscan1" | "oscan1" => {
            Ok(TransportType::Cjtag2WireOscan1)
        }
        "wch_sdi" | "sdi" => Ok(TransportType::WchSdi),
        "wch_rvswd" | "rvswd" => Ok(TransportType::WchRvswd),
        other => Err(ToolError::invalid_params(format!(
            "unknown transport '{other}'"
        ))),
    }
}

pub(super) fn handle_session_open(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let mode = parse::opt_str(args, "mode").unwrap_or("riscv");
    let observe = match args.get("lease") {
        None => false,
        Some(v) if v == "control" => false,
        Some(v) if v == "observe" => true,
        _ => {
            return Err(ToolError::invalid_params(
                "lease must be control or observe",
            ))
        }
    };
    if observe
        && (mode != "riscv"
            || !ctx.client.is_daemon()
            || parse::opt_bool(args, "defer_discovery", false))
    {
        return Err(ToolError::invalid_params(
            "observe requires an existing RISC-V probexd session without deferred discovery",
        ));
    }
    let probe = ctx
        .probe_or_default(parse::opt_str(args, "probe"))
        .to_string();
    let clock_hz =
        if parse::opt_str(args, "clock_hz").is_some_and(|s| s.eq_ignore_ascii_case("auto")) {
            0
        } else {
            parse::opt_u32(args, "clock_hz")?.unwrap_or(0)
        };
    let board = parse::opt_str(args, "board").map(str::to_string);

    match mode {
        "riscv" => {
            let wch_target = board
                .as_deref()
                .and_then(probex_proto::WchTarget::from_board);
            let transport = parse_wire(parse::opt_str(args, "transport").unwrap_or(
                if wch_target.is_some() {
                    "wch_sdi"
                } else {
                    "jtag"
                },
            ))?;
            if wch_target.is_some()
                && !matches!(transport, TransportType::WchSdi | TransportType::WchRvswd)
            {
                return Err(ToolError::invalid_params(
                    "Select wch_sdi or wch_rvswd for this WCH board",
                ));
            }
            let hart = parse::opt_u32(args, "hart")?.unwrap_or(0);
            let harts = match args.get("harts") {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .map(|v| parse::parse_u32(v, "harts"))
                    .collect::<Result<Vec<_>, _>>()?,
                _ => Vec::new(),
            };
            let defer_discovery = parse::opt_bool(args, "defer_discovery", false);
            let harts_list = if harts.is_empty() {
                vec![hart]
            } else {
                harts.clone()
            };
            let config = SessionConfig {
                exact_wch_clock: true,
                wch_target,
                clock_hz,
                transport: probex_proto::TransportTypeOrDefault(transport),
                harts,
                independent_harts: harts_list.len() > 1,
                defer_discovery,
                profile: Default::default(),
            };
            let request = if observe {
                IpcRequest::ObserveSession {
                    probe_selector: probe.clone(),
                    target: hart,
                    config,
                }
            } else {
                IpcRequest::Attach {
                    probe_selector: probe.clone(),
                    target: hart,
                    kind: LeaseKind::Agent,
                    lease_type: probex_proto::LeaseType::Control,
                    config,
                }
            };
            let opened = match ctx.client.request(&request) {
                Ok(IpcResponse::Opened { opened }) => opened,
                Ok(IpcResponse::Error { error }) => return Err(ToolError::from_daemon(error)),
                Ok(other) => {
                    return Err(ToolError::runtime("unexpected", format!("{other:?}"), None))
                }
                Err(e) => return Err(ToolError::from_client(e)),
            };
            let events = ctx.client.subscribe_events(opened.session).ok();
            let iface = ctx.client.interface_info(opened.session).ok().flatten();
            let dm = if defer_discovery {
                None
            } else {
                ctx.client.dm_info(opened.session).ok()
            };
            let entry = ManagedSession {
                wch: opened.wch,
                id: opened.session,
                probe,
                arch: TargetArch::Riscv,
                transport: opened.transport,
                clock_hz: opened.clock_hz,
                board,
                default_hart: hart,
                harts: harts_list,
                arm_ap: 0,
                arm_dpidr: None,
                arm_jtag_idcode: None,
                rtt_control_addr: None,
                arm_rtt_control_by_ap: Default::default(),
                events,
                recent_events: Default::default(),
            };
            let mut summary = entry.summary();
            summary["lease"] = json!(if observe { "observe" } else { "control" });
            ctx.register_session(entry);
            Ok(json!({
                "opened": summary,
                "interface": iface.as_ref().map(decode_interface_info),
                "debug_module": dm.map(|d| json!({
                    "version": d.version,
                    "hartsel_bits": d.hartsel_bits,
                    "datacount": d.datacount,
                    "progbufsize": d.progbufsize,
                    "sbasize": d.sbasize,
                    "sbaccess_mask": format!("0x{:02x}", d.sbaccess_mask),
                    "dmstatus": format!("0x{:08x}", d.dmstatus),
                })),
            }))
        }
        "arm_swd" => {
            let ap = parse::opt_u8(args, "ap")?.unwrap_or(0);
            let power_up = parse::opt_bool(args, "power_up", true);
            let opened = ctx
                .client
                .attach_arm_swd(&probe, clock_hz, power_up)
                .map_err(ToolError::from_client)?;
            let entry = ManagedSession {
                wch: None,
                id: opened.session,
                probe,
                arch: TargetArch::ArmSwd,
                transport: TransportType::Jtag4Wire,
                clock_hz: opened.clock_hz,
                board,
                default_hart: 0,
                harts: vec![0],
                arm_ap: ap,
                arm_dpidr: Some(opened.dpidr),
                arm_jtag_idcode: None,
                rtt_control_addr: None,
                arm_rtt_control_by_ap: Default::default(),
                events: ctx.client.subscribe_events(opened.session).ok(),
                recent_events: Default::default(),
            };
            let summary = entry.summary();
            ctx.register_session(entry);
            Ok(json!({
                "opened": summary,
                "swd_ack": opened.ack,
                "dpidr": format!("0x{:08x}", opened.dpidr),
                "power_up": opened.power_up.map(|p| json!({
                    "ctrl_stat": format!("0x{:08x}", p.ctrl_stat),
                    "debug_powered": p.debug_powered,
                    "system_powered": p.system_powered,
                })),
            }))
        }
        "arm_jtag" => {
            let ap = parse::opt_u8(args, "ap")?.unwrap_or(0);
            let bypass_ir_bits = parse::opt_u8(args, "bypass_ir_bits")?.unwrap_or(0);
            let power_up = parse::opt_bool(args, "power_up", true);
            let opened = ctx
                .client
                .attach_arm_jtag(&probe, clock_hz, bypass_ir_bits, power_up)
                .map_err(ToolError::from_client)?;
            let entry = ManagedSession {
                wch: None,
                id: opened.session,
                probe,
                arch: TargetArch::ArmJtag,
                transport: TransportType::Jtag4Wire,
                clock_hz: opened.clock_hz,
                board,
                default_hart: 0,
                harts: vec![0],
                arm_ap: ap,
                arm_dpidr: None,
                arm_jtag_idcode: Some(opened.idcode),
                rtt_control_addr: None,
                arm_rtt_control_by_ap: Default::default(),
                events: ctx.client.subscribe_events(opened.session).ok(),
                recent_events: Default::default(),
            };
            let summary = entry.summary();
            ctx.register_session(entry);
            Ok(json!({
                "opened": summary,
                "idcode": format!("0x{:08x}", opened.idcode),
                "bypass_ir_bits": opened.bypass_ir_bits,
                "power_up": opened.power_up.map(|p| json!({
                    "ctrl_stat": format!("0x{:08x}", p.ctrl_stat),
                    "debug_powered": p.debug_powered,
                    "system_powered": p.system_powered,
                })),
            }))
        }
        "raw" => {
            let transport = parse_wire(parse::opt_str(args, "transport").unwrap_or("jtag"))?;
            let opened = ctx
                .client
                .attach_raw(&probe, transport, clock_hz)
                .map_err(ToolError::from_client)?;
            let entry = ManagedSession {
                wch: None,
                id: opened.session,
                probe,
                arch: TargetArch::RawTap,
                transport: opened.transport,
                clock_hz: opened.clock_hz,
                board,
                default_hart: 0,
                harts: vec![0],
                arm_ap: 0,
                arm_dpidr: None,
                arm_jtag_idcode: None,
                rtt_control_addr: None,
                arm_rtt_control_by_ap: Default::default(),
                events: None,
                recent_events: Default::default(),
            };
            let summary = entry.summary();
            ctx.register_session(entry);
            let unlocked = !ctx.toolset_locked
                && ctx.toolset == Toolset::Debug
                && ctx.max_toolset == Toolset::Full;
            if unlocked {
                ctx.toolset = Toolset::Full;
            }
            let mut result = json!({
                "opened": summary,
                "jtag_tunnel": {
                    "version": format!("{}.{}", opened.jtag_info.major, opened.jtag_info.minor),
                    "max_cycles": opened.jtag_info.max_cycles,
                    "capabilities": format!("0x{:08x}", opened.jtag_info.capabilities),
                }
            });
            if unlocked {
                result["toolset_unlocked"] = json!("full");
            }
            Ok(result)
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown session mode '{other}'"
        ))),
    }
}

pub(super) fn handle_session_manage(
    ctx: &mut McpContext,
    args: &Value,
) -> Result<Value, ToolError> {
    let action = parse::opt_str(args, "action").unwrap_or("status");
    if action == "list_open" {
        let list: Vec<Value> = ctx.sessions.values().map(|s| s.summary()).collect();
        return Ok(json!({
            "active_session_id": ctx.active_session,
            "sessions": list,
        }));
    }
    if action == "set_toolset" {
        let raw_toolset = parse::req_str(args, "toolset")?;
        let requested = match raw_toolset {
            "debug" => Toolset::Debug,
            "core" => Toolset::Core,
            "full" => Toolset::Full,
            other => {
                return Err(ToolError::invalid_params(format!(
                    "unknown toolset '{other}'; expected debug, core, or full"
                )))
            }
        };
        if ctx.toolset_locked {
            return Err(ToolError::runtime(
                "policy_denied",
                "toolset changes are locked by --lock-toolset",
                None,
            ));
        }
        if requested.rank() > ctx.max_toolset.rank() {
            return Err(ToolError::runtime(
                "policy_denied",
                format!(
                    "toolset '{}' exceeds maximum allowed toolset '{}'",
                    requested.as_str(),
                    ctx.max_toolset.as_str()
                ),
                None,
            ));
        }
        let changed = ctx.toolset != requested;
        ctx.toolset = requested;
        return Ok(json!({
            "toolset": ctx.toolset.as_str(),
            "changed": changed,
            "tool_count": tools_for(ctx).len(),
        }));
    }

    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    match action {
        "set_active" => {
            ctx.active_session = Some(sid);
            Ok(json!({ "active_session_id": sid }))
        }
        "status" => {
            let meta = ctx.session_mut(sid)?;
            let events = meta.drain_events();
            let arch = meta.arch;
            let clock_hz = meta.clock_hz;
            let ap = meta.arm_ap;
            let summary = meta.summary();
            match arch {
                TargetArch::Riscv => {
                    let state = match ctx.client.request(&IpcRequest::Status {
                        session: session_id,
                    }) {
                        Ok(IpcResponse::SessionState { state }) => state,
                        Ok(IpcResponse::Error { error }) => {
                            return Err(ToolError::from_daemon(error))
                        }
                        Ok(other) => {
                            return Err(ToolError::runtime(
                                "unexpected",
                                format!("{other:?}"),
                                None,
                            ))
                        }
                        Err(e) => return Err(ToolError::from_client(e)),
                    };
                    Ok(json!({
                        "session": summary,
                        "status": state,
                        "recent_events": events,
                    }))
                }
                TargetArch::ArmSwd | TargetArch::ArmJtag => {
                    let core = ctx
                        .client
                        .arm_core_status(session_id, clock_hz, ap)
                        .map_err(ToolError::from_client)?;
                    Ok(json!({
                        "session": summary,
                        "recent_events": events,
                        "arm_core": {
                            "halted": core.halted,
                            "sleeping": core.sleeping,
                            "lockup": core.lockup,
                            "debug_enabled": core.debug_enabled,
                            "dhcsr": format!("0x{:08x}", core.dhcsr),
                            "dfsr": format!("0x{:08x}", core.dfsr),
                        },
                    }))
                }
                TargetArch::RawTap => {
                    let status = ctx
                        .client
                        .transport_status(session_id)
                        .map_err(ToolError::from_client)?;
                    Ok(json!({
                        "session": summary,
                        "transport_status": status,
                    }))
                }
            }
        }
        "capabilities" => {
            let arch = ctx.session_mut(sid)?.arch;
            let iface = ctx
                .client
                .interface_info(session_id)
                .map_err(ToolError::from_client)?;
            let caps_mask = ctx.client.tunnel_caps(session_id).ok();
            let mut result = json!({
                "session_id": sid,
                "interface": iface.as_ref().map(decode_interface_info),
                "raw_capability_mask_hex": caps_mask.map(|m| format!("0x{m:032x}")),
            });
            result["session"] = ctx.session_mut(sid)?.summary();
            if ctx.session_mut(sid)?.wch.is_some() {
                let status = ctx
                    .client
                    .session_probe_status(session_id)
                    .map_err(ToolError::from_client)?;
                result["capabilities"] = json!(status.capabilities);
            }
            if matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
                result["arm_dap_batch"] =
                    super::super::arm_dap::capabilities(ctx, session_id, arch)?;
            }
            Ok(result)
        }
        "reset_session" => {
            ctx.rtt_streams.stop_session(sid);
            if let Some(monitor) = ctx.cpu_monitor.as_mut() {
                monitor.stop_session(sid);
            }
            ctx.views.stop_session_capture(sid);
            match ctx.client.request(&IpcRequest::ResetSession {
                session: session_id,
            }) {
                Ok(IpcResponse::Ok) => {
                    ctx.views.remove_session(sid);
                    let session = ctx.session_mut(sid)?;
                    session.arm_rtt_control_by_ap.clear();
                    if matches!(session.arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
                        session.drain_events();
                    }
                    Ok(json!({ "session_id": sid, "reset": true }))
                }
                Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
                Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                Err(e) => Err(ToolError::from_client(e)),
            }
        }
        "select_hart" => {
            let hart = parse::req_u32(args, "hart")?;
            match ctx.client.request(&IpcRequest::SelectHart {
                session: session_id,
                hart,
            }) {
                Ok(IpcResponse::Ok) => {
                    if let Ok(m) = ctx.session_mut(sid) {
                        m.default_hart = hart;
                    }
                    Ok(json!({ "session_id": sid, "selected_hart": hart }))
                }
                Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
                Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                Err(e) => Err(ToolError::from_client(e)),
            }
        }
        "complete_attach" => {
            let _ = ctx.client.request(&IpcRequest::TargetSetup {
                session: session_id,
                action: TargetSetup::DmiDiscover,
            });
            match ctx.client.request(&IpcRequest::CompleteAttach {
                session: session_id,
            }) {
                Ok(IpcResponse::Ok) => Ok(json!({ "session_id": sid, "attached": true })),
                Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
                Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                Err(e) => Err(ToolError::from_client(e)),
            }
        }
        "target_description"
            if matches!(
                ctx.session_mut(sid)?.arch,
                TargetArch::ArmSwd | TargetArch::ArmJtag
            ) =>
        {
            let description = super::super::arm_dap::target_description(ctx, session_id, args)?;
            Ok(json!({"session_id": sid,"target_description":description}))
        }
        "target_description" => match ctx.client.request(&IpcRequest::TargetDescription {
            session: session_id,
        }) {
            Ok(IpcResponse::TargetDescription { description }) => {
                Ok(json!({ "session_id": sid, "target_description": description }))
            }
            Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
            Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            Err(e) => Err(ToolError::from_client(e)),
        },
        "probe_frames" => {
            let (frames, usb) = ctx
                .client
                .probe_frames(session_id)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "frames": frames,
                "usb_diagnostics": usb,
            }))
        }
        "release" => {
            ctx.rtt_streams.stop_session(sid);
            if let Some(monitor) = ctx.cpu_monitor.as_mut() {
                monitor.stop_session(sid);
            }
            ctx.views.stop_session_capture(sid);
            ctx.client
                .release_transport(session_id)
                .map_err(ToolError::from_client)?;
            ctx.views.remove_session(sid);
            ctx.session_mut(sid)?.arm_rtt_control_by_ap.clear();
            Ok(json!({ "session_id": sid, "released": true }))
        }
        "close" => {
            let force = parse::opt_bool(args, "force", false);
            ctx.rtt_streams.stop_session(sid);
            if let Some(monitor) = ctx.cpu_monitor.as_mut() {
                monitor.stop_session(sid);
            }
            ctx.views.stop_session_capture(sid);
            match ctx.client.request(&IpcRequest::Detach {
                session: session_id,
                force,
            }) {
                Ok(IpcResponse::Ok) => {
                    ctx.views.remove_session(sid);
                    ctx.clear_session_bindings(sid);
                    ctx.sessions.remove(&sid);
                    if ctx.active_session == Some(sid) {
                        ctx.active_session = ctx.sessions.keys().next().copied();
                    }
                    Ok(json!({ "closed_session_id": sid }))
                }
                Ok(IpcResponse::Error { error }) => Err(ToolError::from_daemon(error)),
                Ok(other) => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                Err(e) => Err(ToolError::from_client(e)),
            }
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown action '{other}'"
        ))),
    }
}

pub fn decode_interface_info(info: &probex_core::InterfaceInfo) -> Value {
    let m = info.capability_mask();
    let capture = json!({
        "dm_readv": m & probex_core::CAP_DM_READV != 0,
        "stop_snapshot": m & probex_core::CAP_DM_STOP != 0,
        "dm_walk": m & probex_core::CAP_DM_WALK != 0,
        "wait_stop_snapshot": m & probex_core::CAP_DM_WAIT != 0,
    });
    json!({
        "tunnel_version": format!("{}.{}", info.major, info.minor),
        "transport_kind": info.transport,
        "generation": info.generation,
        "idcode": format!("0x{:08x}", info.idcode),
        "dtmcs": format!("0x{:08x}", info.dtmcs),
        "riscv_capability_mask_hex": format!("0x{m:032x}"),
        "rv32_capture": capture,
        "adaptive_extra_idle": info.adaptive_extra_idle,
        "busy_retry_limit": info.busy_retry_limit,
        "busy_response_count": info.busy_response_count,
        "capabilities": {
            "hart_reset": m & (probex_core::CAP_HART_RESET as u128) != 0,
            "sba_memory": m & (probex_core::CAP_SBA_MEMORY as u128) != 0,
            "progbuf_memory": m & (probex_core::CAP_PROGBUF_MEMORY as u128) != 0,
            "memory_read_stream": m & (probex_core::CAP_MEMORY_READ_STREAM as u128) != 0,
            "memory_write_stream": m & (probex_core::CAP_MEMORY_WRITE_STREAM as u128) != 0,
            "register_batch": m & (probex_core::CAP_REGISTER_BATCH as u128) != 0,
            "wait_hart_stop": m & (probex_core::CAP_WAIT_HART_STOP as u128) != 0,
            "memory_ring_sba": m & (probex_core::CAP_MEMORY_RING_SBA as u128) != 0,
            "bounded_reset": m & probex_core::CAP_BOUNDED_RESET != 0,
            "bounded_hart_reset": m & probex_core::CAP_BOUNDED_HART_RESET != 0,
            "reset_halt": m & probex_core::CAP_RESET_HALT_FLAG != 0,
            "reset_soc_writes": m & probex_core::CAP_RESET_SOC_WRITES != 0,
            "reset_gpcr_soft": m & probex_core::CAP_RESET_GPCR_SOFT != 0,
            "reset_flag_oneshot": m & probex_core::CAP_RESET_FLAG_IS_ONESHOT != 0,
            "periodic_region_dump": m & probex_core::CAP_PERIODIC_REGION_DUMP != 0,
            "memory_exact": m & probex_core::CAP_MEMORY_EXACT != 0,
            "memory_abstract": m & probex_core::CAP_MEMORY_ABSTRACT_ONLY != 0,
            "guarded_fence_i": m & probex_core::CAP_GUARDED_FENCE_I != 0,
            "progbuf_word_access": m & probex_core::CAP_PROGBUF_WORD_ACCESS != 0,
            "sba_dma": m & probex_core::CAP_SBA_DMA != 0,
            "sba_dma_read": m & probex_core::CAP_SBA_DMA_READ != 0,
            "sba_dma_write": m & probex_core::CAP_SBA_DMA_WRITE != 0,
            "rtt_up": m & (1u128 << 47) != 0,
            "rtt_down": m & (1u128 << 53) != 0,
            "csr_batch": m & probex_core::CAP_CSR_BATCH != 0,
            "rv32_native_debug": m & probex_core::CAP_RV32_NATIVE_DEBUG != 0,
            "rv32_trigger_candidates": m & probex_core::CAP_RV32_TRIGGER_EVIDENCE != 0,
            "rv32_native_step_past": m & probex_core::CAP_RV32_STEP_PAST != 0,
            "trigger_match": m & probex_core::CAP_ADVANCED_TRIGGER != 0,
            "trigger_napot": m & probex_core::CAP_NAPOT_TRIGGER != 0,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{DaemonError, WchTarget};
    use probex_runtime::RuntimeClient;

    #[test]
    fn wch_attach_infers_sdi_and_forwards_exact_nonzero_requests() {
        for (args, wire, hz) in [
            (
                json!({"board":"ch32x315","clock_hz":"auto"}),
                TransportType::WchSdi,
                0,
            ),
            (
                json!({"board":"CH32X315CCU6","transport":"wch_rvswd","clock_hz":29000000}),
                TransportType::WchRvswd,
                29_000_000,
            ),
        ] {
            let client = RuntimeClient::with_responder(move |req, _| {
                let IpcRequest::Attach { config, .. } = req else {
                    panic!("unexpected request")
                };
                assert_eq!(config.wch_target, Some(WchTarget::CH32X315));
                assert_eq!(config.transport.0, wire);
                assert!(config.exact_wch_clock);
                assert_eq!(config.clock_hz, hz);
                IpcResponse::Error {
                    error: DaemonError::InvalidArgument {
                        message: "WCH clock unavailable".into(),
                    },
                }
            });
            let mut ctx = McpContext::new(client, "mock:1");
            let error = handle_session_open(&mut ctx, &args).unwrap_err();
            assert_eq!(error.code, "invalid_params");
            assert!(error.hint.unwrap().contains("probex_probe_discover"));
        }
    }
}
