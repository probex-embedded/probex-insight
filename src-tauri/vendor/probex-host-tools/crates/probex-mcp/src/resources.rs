// SPDX-License-Identifier: BSD-3-Clause

//! MCP Resources (`resources/list`, `resources/read`) and AI workflow Prompts.

use probex_proto::{IpcRequest, IpcResponse, SessionId};
use serde::Serialize;
use serde_json::{json, Value};

use crate::state::{McpContext, TargetArch};
use crate::tools::probe_session::decode_interface_info;
use crate::tools::ToolError;

#[derive(Debug, Clone, Serialize)]
pub struct ResourceSpec {
    pub uri: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    #[serde(rename = "mimeType")]
    pub mime_type: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct ResourceTemplateSpec {
    #[serde(rename = "uriTemplate")]
    pub uri_template: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    #[serde(rename = "mimeType")]
    pub mime_type: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct PromptArg {
    pub name: &'static str,
    pub description: &'static str,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PromptSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub arguments: Vec<PromptArg>,
}

pub fn list_resources() -> Vec<ResourceSpec> {
    vec![
        ResourceSpec {
            uri: "probex://probes",
            name: "Attached ProbeX Hardware",
            description: "Live USB enumeration of connected ProbeX probes",
            mime_type: "application/json",
        },
        ResourceSpec {
            uri: "probex://session/state",
            name: "Active Session State",
            description: "Active debug session metadata, CPU state, and recent stop/reset events",
            mime_type: "application/json",
        },
        ResourceSpec {
            uri: "probex://session/capabilities",
            name: "Active Session Firmware Capabilities",
            description:
                "Decoded 128-bit firmware and transport capabilities for the active session",
            mime_type: "application/json",
        },
        ResourceSpec {
            uri: "probex://target/description",
            name: "Target Register Description",
            description: "Target register or ARM AP description for the active session",
            mime_type: "application/json",
        },
        ResourceSpec {
            uri: "probex://rtt/channels",
            name: "SEGGER RTT Channels",
            description: "Discovered SEGGER RTT up/down ring-buffer channels on the active session",
            mime_type: "application/json",
        },
        ResourceSpec {
            uri: "probex://boards",
            name: "Known RISC-V Targets",
            description: "Bundled RISC-V boards, chip models, hart counts, and debug interfaces",
            mime_type: "application/json",
        },
    ]
}

pub fn list_resource_templates() -> Vec<ResourceTemplateSpec> {
    vec![ResourceTemplateSpec {
        uri_template: "probex://view/{id}",
        name: "Native ProbeX View",
        description:
            "Read-only statistics for a probex_view session; Desktop renders the live stream natively",
        mime_type: "application/json",
    }]
}

pub fn list_resources_for(ctx: &McpContext) -> Vec<Value> {
    let mut items: Vec<Value> = list_resources()
        .into_iter()
        .map(|spec| json!(spec))
        .collect();
    for id in ctx.views.ids() {
        items.push(json!({
            "uri": format!("probex://view/{id}"),
            "name": format!("ProbeX View #{id}"),
            "description": "Read-only statistics for an active probex_view session",
            "mimeType": "application/json",
        }));
    }
    items
}

pub fn read_resource(ctx: &mut McpContext, uri: &str) -> Result<Value, ToolError> {
    if let Some(id) = uri
        .strip_prefix("probex://view/")
        .and_then(|id| id.parse::<u64>().ok())
    {
        return ctx.views.resource_stats(id).ok_or_else(|| {
            ToolError::runtime(
                "view_not_found",
                format!("no active view with id {id}"),
                Some("Create or open a view with probex_view first"),
            )
        });
    }
    match uri {
        "probex://probes" => match ctx
            .client
            .request(&IpcRequest::ListProbes)
            .map_err(ToolError::from_client)?
        {
            IpcResponse::Probes { probes } => Ok(json!({ "probes": probes })),
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        "probex://boards" => {
            let boards = probex_targets::Boards::bundled();
            let names = boards.known();
            let profiles: Vec<_> = names
                .iter()
                .map(|name| {
                    let identity = boards.identity(name).expect("known board");
                    json!({
                        "board": name,
                        "part_number": identity.part_number,
                        "family": identity.family,
                        "harts": boards.core_count(name).expect("known board"),
                        "transports": boards.connection_transports(name),
                    })
                })
                .collect();
            Ok(json!({ "boards": names, "profiles": profiles }))
        }
        "probex://session/state" => {
            if ctx.sessions.is_empty() {
                return Ok(json!({ "active_session": null, "sessions": [] }));
            }
            let sid = ctx.resolve_session_id(None)?;
            let meta = ctx.session_mut(sid)?;
            let events = meta.drain_events();
            let summary = meta.summary();
            let arch = meta.arch;
            let clock_hz = meta.clock_hz;
            let ap = meta.arm_ap;
            let state = match arch {
                TargetArch::Riscv => match ctx.client.request(&IpcRequest::Status {
                    session: SessionId(sid),
                }) {
                    Ok(IpcResponse::SessionState { state }) => serde_json::to_value(state).ok(),
                    _ => None,
                },
                TargetArch::ArmSwd | TargetArch::ArmJtag => ctx
                    .client
                    .arm_core_status(SessionId(sid), clock_hz, ap)
                    .ok()
                    .map(|c| {
                        json!({
                            "halted": c.halted,
                            "lockup": c.lockup,
                            "dhcsr": format!("0x{:08x}", c.dhcsr),
                            "dfsr": format!("0x{:08x}", c.dfsr),
                        })
                    }),
                TargetArch::RawTap => None,
            };
            Ok(json!({
                "session": summary,
                "state": state,
                "recent_events": events,
            }))
        }
        "probex://session/capabilities" => {
            let sid = ctx.resolve_session_id(None)?;
            let iface = ctx
                .client
                .interface_info(SessionId(sid))
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "interface": iface.as_ref().map(decode_interface_info),
            }))
        }
        "probex://target/description" => {
            let sid = ctx.resolve_session_id(None)?;
            if matches!(
                ctx.session_mut(sid)?.arch,
                TargetArch::ArmSwd | TargetArch::ArmJtag
            ) {
                let description =
                    crate::tools::arm_dap::target_description(ctx, SessionId(sid), &Value::Null)?;
                return Ok(json!({"session_id":sid,"description":description}));
            }
            match ctx
                .client
                .request(&IpcRequest::TargetDescription {
                    session: SessionId(sid),
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::TargetDescription { description } => {
                    Ok(json!({ "session_id": sid, "description": description }))
                }
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "probex://rtt/channels" => {
            let sid = ctx.resolve_session_id(None)?;
            let (arch, clock_hz, ap, cb) = {
                let m = ctx.session_mut(sid)?;
                (m.arch, m.clock_hz, m.arm_ap, m.rtt_control_for_ap(m.arm_ap))
            };
            match arch {
                TargetArch::Riscv => match ctx
                    .client
                    .request(&IpcRequest::RttChannels {
                        session: SessionId(sid),
                    })
                    .map_err(ToolError::from_client)?
                {
                    IpcResponse::RttChannels { channels } => {
                        Ok(json!({ "session_id": sid, "channels": channels }))
                    }
                    IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                    other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                },
                TargetArch::ArmSwd | TargetArch::ArmJtag => {
                    let addr = cb.ok_or_else(|| {
                        ToolError::runtime(
                            "rtt_not_scanned",
                            "ARM RTT control block address not yet scanned",
                            Some("Run probex_rtt action='scan' first"),
                        )
                    })?;
                    let block = ctx
                        .client
                        .arm_rtt_channels(SessionId(sid), clock_hz, ap, addr)
                        .map_err(ToolError::from_client)?;
                    Ok(json!({ "session_id": sid, "control_block": block }))
                }
                TargetArch::RawTap => Err(ToolError::runtime(
                    "wrong_mode",
                    "RTT channels unavailable in raw TAP mode",
                    None,
                )),
            }
        }
        _ => Err(ToolError::invalid_params(format!(
            "unknown resource URI '{uri}'"
        ))),
    }
}

pub fn list_prompts() -> Vec<PromptSpec> {
    vec![
        PromptSpec {
            name: "debug-hardfault",
            description: "Inspect a crashed/stalled RISC-V or ARM Cortex-M target: capture register snapshot, trap/fault CSRs, and memory around PC/SP.",
            arguments: vec![PromptArg {
                name: "arch",
                description: "Target architecture hint ('riscv' or 'arm')",
                required: false,
            }],
        },
        PromptSpec {
            name: "capture-periodic-trace",
            description: "Configure firmware-timed periodic region sampling at high frequency without host-polling jitter and analyze captured waveforms/counters.",
            arguments: vec![
                PromptArg {
                    name: "address",
                    description: "Hex target variable or peripheral register address",
                    required: true,
                },
                PromptArg {
                    name: "period_us",
                    description: "Sampling period in microseconds (0 for free-running)",
                    required: false,
                },
            ],
        },
        PromptSpec {
            name: "jtag-chain-probe",
            description: "Probe an unknown JTAG or 2-wire cJTAG OScan1 scan chain, activate OScan1 if 2-wire, and inspect JEDEC IDCODEs.",
            arguments: vec![PromptArg {
                name: "wire",
                description: "'jtag' or 'cjtag'",
                required: false,
            }],
        },
    ]
}

pub fn get_prompt(name: &str, args: &Value) -> Result<Value, ToolError> {
    let text = match name {
        "debug-hardfault" => {
            let arch = args
                .get("arch")
                .and_then(Value::as_str)
                .unwrap_or("auto-detect from session");
            format!(
                "Diagnose why the target stopped or faulted (arch: {arch}):\n\
                 1. Call `probex_core_control` with `action='status'` (or `halt` if still spinning in a fault loop).\n\
                 2. Call `probex_register_dump` with `group='all'` to inspect PC, RA/LR, SP, and trap/fault CSRs (`mcause`/`mtval`/`mepc` on RISC-V, or `xpsr` on ARM).\n\
                 3. On ARM, also read SCB fault registers at `0xE000ED28` (`length=24` covering CFSR, HFSR, DFSR, MMFAR, BFAR) via `probex_memory_read`.\n\
                 4. Read 64 bytes of stack at SP and code around PC via `probex_memory_read` (`format='hex_words'`), and check recent logs with `probex_rtt action='read'` if RTT is active."
            )
        }
        "capture-periodic-trace" => {
            let addr = args
                .get("address")
                .and_then(Value::as_str)
                .unwrap_or("0x20000000");
            let period = args
                .get("period_us")
                .and_then(Value::as_str)
                .unwrap_or("100");
            format!(
                "Capture hardware-timestamped periodic telemetry at {addr} (period_us={period}):\n\
                 1. Verify capability support via `probex_session_manage action='capabilities'`.\n\
                 2. Run `probex_periodic_dump` with regions `[{{ \"address\": \"{addr}\", \"length\": 4, \"access_size\": 4 }}]`, `period_us={period}`, `sample_count=512` (add `output_file` for large CSV captures).\n\
                 3. Inspect `achieved_hz`, `late_frames`, and sampled delta values."
            )
        }
        "jtag-chain-probe" => {
            let wire = args.get("wire").and_then(Value::as_str).unwrap_or("jtag");
            format!(
                "Probe physical {wire} scan chain:\n\
                 1. Open a pins-only raw session via `probex_session_open` (`mode='raw'`, `transport='{wire}'`).\n\
                 2. If `cjtag`, run `probex_cjtag_oscan1` (`action='activate_oscan1'`).\n\
                 3. Run `probex_jtag_raw` (`action='tap_reset_idcode'`) and report all JEDEC manufacturer/part IDCODEs."
            )
        }
        other => {
            return Err(ToolError::invalid_params(format!(
                "unknown prompt '{other}'"
            )))
        }
    };
    Ok(json!({
        "description": "ProbeX guided workflow",
        "messages": [{
            "role": "user",
            "content": { "type": "text", "text": text }
        }]
    }))
}
