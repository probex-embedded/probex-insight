// SPDX-License-Identifier: BSD-3-Clause

//! Raw JTAG (`0x02`), cJTAG OScan1 (`0x05`), RISC-V DMI, and WCH Direct (`0x04`) tools.

use probex_core::JtagSequenceSegment;
use probex_proto::{IpcRequest, IpcResponse, SessionId, TargetSetup};
use serde_json::{json, Value};

use crate::parse;
use crate::state::McpContext;
use crate::tools::{session_id_arg, ToolAnnotations, ToolError, ToolSpec};

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "probex_jtag_raw",
            description: "Direct low-level IEEE 1149.1 raw JTAG / 2-wire OScan1 scan engine: query tunnel max_cycles & frequency bitmaps, shift arbitrary TMS/TDI bitstreams, run batched multi-segment JTAG_OP_SEQUENCE scans, or probe IDCODE chains.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["info", "execute", "sequence", "tap_reset_idcode"],
                        "default": "tap_reset_idcode"
                    },
                    "session_id": { "type": "integer" },
                    "bit_count": { "type": "integer", "description": "Total TCK cycles for execute" },
                    "tms_hex": { "type": "string", "description": "LSB-first TMS bitstream bytes in hex" },
                    "tdi_hex": { "type": "string", "description": "LSB-first TDI bitstream bytes in hex" },
                    "segments": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "tms": { "type": "boolean", "default": false, "description": "Constant TMS pin level during this segment" },
                                "capture_tdo": { "type": "boolean", "default": false },
                                "bits": { "type": "integer", "minimum": 1, "maximum": 64 },
                                "tdi_hex": { "type": "string", "description": "Optional LSB-first hex TDI bytes (defaults to zeros)" }
                            },
                            "required": ["bits"]
                        }
                    },
                    "max_devices": { "type": "integer", "default": 4, "description": "Max chain depth for tap_reset_idcode" }
                }
            }),
            annotations: ToolAnnotations::control(false, false),
        },
        ToolSpec {
            name: "probex_cjtag_oscan1",
            description: "IEEE 1149.7 Class T4 cJTAG OScan1 physical link primitives: send TMSC escape edge sequence (1-255), enable OScan1 format & Run-Test/Idle, clock Zero-Bit Scans (1-65535), or perform full activate_oscan1 + IDCODE check.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["activate_oscan1", "escape", "set_format_oscan1", "zero_bit_scans"],
                        "default": "activate_oscan1"
                    },
                    "session_id": { "type": "integer" },
                    "edges": { "type": "integer", "minimum": 1, "maximum": 255, "default": 6, "description": "TMSC escape edges with TCKC high (6-7 = selection/deselection)" },
                    "count": { "type": "integer", "minimum": 1, "maximum": 65535, "default": 1, "description": "Zero-bit scan count" },
                    "max_devices": { "type": "integer", "default": 4 }
                }
            }),
            annotations: ToolAnnotations::control(false, false),
        },
        ToolSpec {
            name: "probex_riscv_dmi",
            description: "Low-level RISC-V Debug Module Interface (DMI 0x03/0x04), DM capability inspection, target reset-halt setup, and WCH Direct (TUNNEL_WCH 0x04 CPBR/CFGR/SHDWCFGR) registers.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["dm_info", "dmi_read", "dmi_write", "target_setup", "wch_reg_read", "wch_reg_write"],
                        "default": "dm_info"
                    },
                    "session_id": { "type": "integer" },
                    "address": { "type": ["integer", "string"], "description": "DMI register address (e.g. '0x10' dmcontrol) or WCH register (e.g. '0x7c' CPBR)" },
                    "value": { "type": ["integer", "string"] },
                    "setup_action": { "type": "string", "enum": ["dmi_discover", "dmi_clear", "jtag_speed"], "default": "dmi_discover" }
                }
            }),
            annotations: ToolAnnotations::control(false, false),
        },
    ]
}

pub fn handle(ctx: &mut McpContext, name: &str, args: &Value) -> Result<Option<Value>, ToolError> {
    match name {
        "probex_jtag_raw" => handle_jtag_raw(ctx, args).map(Some),
        "probex_cjtag_oscan1" => handle_cjtag(ctx, args).map(Some),
        "probex_riscv_dmi" => handle_dmi(ctx, args).map(Some),
        _ => Ok(None),
    }
}

fn handle_jtag_raw(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("tap_reset_idcode");

    match action {
        "info" => {
            let info = ctx
                .client
                .jtag_info(session_id)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "version": format!("{}.{}", info.major, info.minor),
                "max_cycles": info.max_cycles,
                "capabilities": format!("0x{:08x}", info.capabilities),
                "jtag_freq_bitmap": info.jtag_freq_bitmap.map(|w| format!("0x{w:08x}")),
                "cjtag_freq_bitmap": info.cjtag_freq_bitmap.map(|w| format!("0x{w:08x}")),
            }))
        }
        "execute" => {
            let bits = parse::req_u32(args, "bit_count")?;
            let need = (bits as usize).div_ceil(8);
            let tms = match parse::opt_str(args, "tms_hex") {
                Some(h) => parse::decode_hex(h, "tms_hex")?,
                None => vec![0u8; need],
            };
            let tdi = match parse::opt_str(args, "tdi_hex") {
                Some(h) => parse::decode_hex(h, "tdi_hex")?,
                None => vec![0u8; need],
            };
            let tdo = ctx
                .client
                .jtag_execute_bits(session_id, tms, tdi, bits)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "bit_count": bits,
                "tdo_hex": parse::encode_hex(&tdo),
            }))
        }
        "sequence" => {
            let arr = args
                .get("segments")
                .and_then(Value::as_array)
                .ok_or_else(|| ToolError::invalid_params("sequence requires array 'segments'"))?;
            let mut segs = Vec::with_capacity(arr.len());
            for item in arr {
                let bits = parse::req_u32(item, "bits")? as u8;
                let nbytes = usize::from(bits).div_ceil(8);
                let tms = parse::opt_bool(item, "tms", false);
                let capture_tdo = parse::opt_bool(item, "capture_tdo", false);
                let mut tdi = match parse::opt_str(item, "tdi_hex") {
                    Some(h) => parse::decode_hex(h, "tdi_hex")?,
                    None => vec![0u8; nbytes],
                };
                if tdi.len() < nbytes {
                    tdi.resize(nbytes, 0);
                }
                segs.push(JtagSequenceSegment {
                    tms,
                    capture_tdo,
                    bits,
                    tdi,
                });
            }
            let captured = ctx
                .client
                .jtag_sequence(session_id, segs)
                .map_err(ToolError::from_client)?;
            let tdo_hex: Vec<String> = captured.iter().map(|c| parse::encode_hex(c)).collect();
            Ok(json!({
                "session_id": sid,
                "captured_segments": tdo_hex,
            }))
        }
        "tap_reset_idcode" => {
            let max_devices = parse::opt_u32(args, "max_devices")?.unwrap_or(4) as usize;
            let ids = ctx
                .client
                .jtag_scan_idcodes(session_id, max_devices)
                .map_err(ToolError::from_client)?;
            let decoded: Vec<Value> = ids
                .into_iter()
                .map(|id| {
                    let manufacturer_id = (id >> 1) & 0x7FF;
                    let part_number = (id >> 12) & 0xFFFF;
                    let version = (id >> 28) & 0xF;
                    json!({
                        "idcode": format!("0x{id:08x}"),
                        "version": version,
                        "part_number": format!("0x{part_number:04x}"),
                        "jedec_id": format!("0x{manufacturer_id:03x}"),
                    })
                })
                .collect();
            Ok(json!({
                "session_id": sid,
                "devices_found": decoded.len(),
                "devices": decoded,
            }))
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown jtag_raw action '{other}'"
        ))),
    }
}

fn handle_cjtag(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("activate_oscan1");

    match action {
        "escape" => {
            let edges = parse::opt_u8(args, "edges")?.unwrap_or(6);
            ctx.client
                .cjtag_escape(session_id, edges)
                .map_err(ToolError::from_client)?;
            Ok(json!({ "session_id": sid, "escape_edges": edges }))
        }
        "set_format_oscan1" => {
            ctx.client
                .cjtag_set_format_oscan1(session_id)
                .map_err(ToolError::from_client)?;
            Ok(json!({ "session_id": sid, "format": "oscan1", "state": "run_test_idle" }))
        }
        "zero_bit_scans" => {
            let count = parse::opt_u16(args, "count")?.unwrap_or(1);
            ctx.client
                .cjtag_zero_bit_scans(session_id, count)
                .map_err(ToolError::from_client)?;
            Ok(json!({ "session_id": sid, "zero_bit_scans": count }))
        }
        "activate_oscan1" => {
            let edges = parse::opt_u8(args, "edges")?.unwrap_or(6);
            let max_devices = parse::opt_u32(args, "max_devices")?.unwrap_or(4) as usize;
            ctx.client
                .cjtag_escape(session_id, edges)
                .map_err(ToolError::from_client)?;
            let ids = ctx
                .client
                .jtag_scan_idcodes(session_id, max_devices)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "escape_edges": edges,
                "format": "oscan1",
                "idcodes": ids.into_iter().map(|id| format!("0x{id:08x}")).collect::<Vec<_>>(),
            }))
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown cjtag action '{other}'"
        ))),
    }
}

fn handle_dmi(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("dm_info");

    match action {
        "dm_info" => {
            let dm = ctx
                .client
                .dm_info(session_id)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "version": dm.version,
                "hartsel_bits": dm.hartsel_bits,
                "dmstatus": format!("0x{:08x}", dm.dmstatus),
                "abstractcs": format!("0x{:08x}", dm.abstractcs),
                "sbcs": format!("0x{:08x}", dm.sbcs),
                "capabilities": format!("0x{:08x}", dm.capabilities),
                "datacount": dm.datacount,
                "progbufsize": dm.progbufsize,
                "sbasize": dm.sbasize,
                "sbaccess_mask": format!("0x{:02x}", dm.sbaccess_mask),
            }))
        }
        "dmi_read" => {
            let addr = parse::req_u32(args, "address")?;
            match ctx
                .client
                .request(&IpcRequest::DmiRead {
                    session: session_id,
                    address: addr,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Value { value } => Ok(json!({
                    "address": format!("0x{addr:02x}"),
                    "hex": format!("0x{value:08x}"),
                    "dec": value,
                })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "dmi_write" => {
            let addr = parse::req_u32(args, "address")?;
            let value = parse::req_u32(args, "value")?;
            match ctx
                .client
                .request(&IpcRequest::DmiWrite {
                    session: session_id,
                    address: addr,
                    value,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Ok => Ok(json!({
                    "address": format!("0x{addr:02x}"),
                    "written": format!("0x{value:08x}"),
                })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "target_setup" => {
            let setup = match parse::opt_str(args, "setup_action").unwrap_or("dmi_discover") {
                "dmi_discover" | "reset_halt" => TargetSetup::DmiDiscover,
                "dmi_clear" | "ndm_halt" => TargetSetup::DmiClear {
                    abort_pending: true,
                },
                "jtag_speed" => TargetSetup::JtagSpeed {
                    hz: parse::opt_u32(args, "value")?.unwrap_or(10_000_000),
                },
                other => {
                    return Err(ToolError::invalid_params(format!(
                        "unknown setup_action '{other}'"
                    )))
                }
            };
            match ctx
                .client
                .request(&IpcRequest::TargetSetup {
                    session: session_id,
                    action: setup,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Value { value } => Ok(json!({
                    "session_id": sid,
                    "dmstatus": format!("0x{value:08x}"),
                })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "wch_reg_read" => {
            let reg = parse::req_u32(args, "address")? as u8;
            let value = ctx
                .client
                .wch_reg_read(session_id, reg)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "reg": format!("0x{reg:02x}"),
                "hex": format!("0x{value:08x}"),
                "dec": value,
            }))
        }
        "wch_reg_write" => {
            let reg = parse::req_u32(args, "address")? as u8;
            let val = parse::req_u32(args, "value")?;
            let val16 = u16::try_from(val)
                .map_err(|_| ToolError::invalid_params("WCH register write value overflows u16"))?;
            ctx.client
                .wch_reg_write(session_id, reg, val16)
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "reg": format!("0x{reg:02x}"),
                "written": format!("0x{val16:04x}"),
            }))
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown dmi action '{other}'"
        ))),
    }
}
