// SPDX-License-Identifier: BSD-3-Clause

//! Target memory read/write handlers with unified artifact path sandboxing.

use probex_proto::{IpcRequest, IpcResponse, MemoryReadMethod, SessionId};
use serde_json::{json, Value};

use super::expect_unit;
use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{arm_dap, paths, session_id_arg, ToolError};

const MAX_MEMORY_PAYLOAD_BYTES: u64 = 64 * 1024 * 1024;

pub(super) fn handle_memory_read(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let (arch, clock_hz, default_ap) = {
        let m = ctx.session_mut(sid)?;
        (m.arch, m.clock_hz, m.arm_ap)
    };
    let ap = parse::opt_u8(args, "ap")?.unwrap_or(default_ap);
    let path = parse::opt_str(args, "path").unwrap_or("auto");

    if args.get("reads").is_some() {
        return arm_dap::memory_reads(ctx, session_id, arch, clock_hz, ap, args);
    }

    if let Some(addrs_val) = args.get("addresses") {
        if arch != TargetArch::Riscv || !matches!(path, "auto" | "sba") {
            return Err(ToolError::invalid_params(
                "addresses requires RISC-V SBA with path='auto' or 'sba'",
            ));
        }
        let arr = addrs_val
            .as_array()
            .ok_or_else(|| ToolError::invalid_params("'addresses' must be an array"))?;
        let addresses: Vec<u32> = arr
            .iter()
            .map(|v| parse::parse_u32(v, "addresses"))
            .collect::<Result<Vec<_>, _>>()?;
        if addresses.is_empty() {
            return Err(ToolError::invalid_params("'addresses' cannot be empty"));
        }
        let words = match ctx
            .client
            .request(&IpcRequest::ReadRamWordsSba {
                session: session_id,
                addresses: addresses.clone(),
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::Values { values } => values,
            IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
            other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        };
        let entries: Vec<Value> = addresses
            .into_iter()
            .zip(words)
            .map(|(a, w)| json!({ "addr": format!("0x{a:08x}"), "hex": format!("0x{w:08x}"), "dec": w }))
            .collect();
        return Ok(json!({ "session_id": sid, "words": entries }));
    }

    let address = parse::req_u64(args, "address")?;
    let length = parse::opt_u32(args, "length")?.unwrap_or(4096);
    if length == 0 {
        return Err(ToolError::invalid_params("length must be > 0"));
    }
    let out_path = parse::opt_str(args, "output_file")
        .map(|out| paths::validate_output_path(ctx, out))
        .transpose()?;

    let mut receipt_json = None;

    let bytes = match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            if path != "auto" {
                return Err(ToolError::invalid_params(
                    "ARM memory access uses MEM-AP with path='auto'",
                ));
            }
            let addr32 = u32::try_from(address)
                .map_err(|_| ToolError::invalid_params("ARM MEM-AP address must fit in 32 bits"))?;
            let aligned = addr32 & !3;
            let skip = (addr32 - aligned) as usize;
            let words = (skip + length as usize).div_ceil(4) as u32;
            let raw = ctx
                .client
                .arm_mem_read(session_id, clock_hz, ap, aligned, words)
                .map_err(ToolError::from_client)?;
            raw[skip..skip + length as usize].to_vec()
        }
        TargetArch::Riscv => {
            if path == "exact" {
                let width = parse::opt_u8(args, "width")?.unwrap_or(4);
                match ctx
                    .client
                    .request(&IpcRequest::ReadMemoryExact {
                        session: session_id,
                        addr: address,
                        width,
                        len: length,
                    })
                    .map_err(ToolError::from_client)?
                {
                    IpcResponse::ExactMemory { receipt } => {
                        let data = receipt.data.clone();
                        receipt_json = Some(serde_json::to_value(receipt).unwrap_or(Value::Null));
                        data
                    }
                    IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                    other => {
                        return Err(ToolError::runtime("unexpected", format!("{other:?}"), None))
                    }
                }
            } else {
                let addr32 = u32::try_from(address).map_err(|_| {
                    ToolError::invalid_params("address overflows 32-bit address space")
                })?;
                let req = match path {
                    "auto" => IpcRequest::ReadMemory {
                        session: session_id,
                        addr: addr32,
                        len: length,
                    },
                    "sba" => IpcRequest::ReadMemoryVia {
                        session: session_id,
                        addr: addr32,
                        len: length,
                        method: MemoryReadMethod::Sba,
                    },
                    "progbuf" => IpcRequest::ReadMemoryVia {
                        session: session_id,
                        addr: addr32,
                        len: length,
                        method: MemoryReadMethod::ProgramBuffer,
                    },
                    "abstract" => IpcRequest::ReadMemoryVia {
                        session: session_id,
                        addr: addr32,
                        len: length,
                        method: MemoryReadMethod::Abstract,
                    },
                    "code" => IpcRequest::ReadCodeMemory {
                        session: session_id,
                        addr: addr32,
                        len: length,
                    },
                    "flash" => IpcRequest::FlashRead {
                        session: session_id,
                        addr: addr32,
                        len: length,
                    },
                    other => {
                        return Err(ToolError::invalid_params(format!(
                            "unknown memory read path '{other}'"
                        )))
                    }
                };
                match ctx.client.request(&req).map_err(ToolError::from_client)? {
                    IpcResponse::Data { data } => data,
                    IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                    other => {
                        return Err(ToolError::runtime("unexpected", format!("{other:?}"), None))
                    }
                }
            }
        }
        TargetArch::RawTap => {
            return Err(ToolError::runtime(
                "wrong_mode",
                "Memory read requires a RISC-V or ARM debug session",
                None,
            ))
        }
    };

    if let Some(out_path) = out_path {
        std::fs::write(&out_path, &bytes).map_err(|e| {
            ToolError::runtime(
                "io_error",
                format!("failed to write '{}': {e}", out_path.display()),
                None,
            )
        })?;
        if let Some(Value::Object(receipt)) = receipt_json.as_mut() {
            receipt.remove("data");
        }
        return Ok(json!({
            "session_id": sid,
            "address": format!("0x{address:08x}"),
            "bytes_written": bytes.len(),
            "output_file": out_path,
            "exact_receipt": receipt_json,
        }));
    }

    let format = parse::opt_str(args, "format").unwrap_or("hexdump");
    let formatted = match format {
        "hexdump" => json!(parse::format_hexdump(address, &bytes, 64)),
        "hex_words" => json!(parse::format_words_le(&bytes, 256)),
        "hex_bytes" => json!(parse::encode_hex(&bytes)),
        "base64" => json!(parse::encode_base64(&bytes)),
        "ascii" => json!(String::from_utf8_lossy(&bytes).into_owned()),
        other => {
            return Err(ToolError::invalid_params(format!(
                "unknown format '{other}'"
            )))
        }
    };

    Ok(json!({
        "session_id": sid,
        "address": format!("0x{address:08x}"),
        "length": bytes.len(),
        "format": format,
        "data": formatted,
        "exact_receipt": receipt_json,
    }))
}

pub(super) fn handle_memory_write(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let address = parse::req_u64(args, "address")?;
    let bytes = paths::load_payload_bytes(ctx, args, MAX_MEMORY_PAYLOAD_BYTES, "memory payload")?;
    if bytes.is_empty() {
        return Err(ToolError::invalid_params("write payload cannot be empty"));
    }
    let path = parse::opt_str(args, "path").unwrap_or("auto");
    let (arch, clock_hz, default_ap) = {
        let m = ctx.session_mut(sid)?;
        (m.arch, m.clock_hz, m.arm_ap)
    };
    let ap = parse::opt_u8(args, "ap")?.unwrap_or(default_ap);

    match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            if path != "auto" {
                return Err(ToolError::invalid_params(
                    "ARM memory access uses MEM-AP with path='auto'",
                ));
            }
            let addr32 = u32::try_from(address).map_err(|_| {
                ToolError::invalid_params("ARM MEM-AP write address must fit in 32 bits")
            })?;
            ctx.client
                .arm_mem_write(session_id, clock_hz, ap, addr32, bytes.clone())
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "address": format!("0x{addr32:08x}"),
                "written_bytes": bytes.len(),
            }))
        }
        TargetArch::Riscv => {
            if path == "exact" {
                let width = parse::opt_u8(args, "width")?.unwrap_or(4);
                match ctx
                    .client
                    .request_with_bulk(
                        &IpcRequest::WriteMemoryExact {
                            session: session_id,
                            addr: address,
                            width,
                            len: bytes.len() as u32,
                        },
                        &bytes,
                    )
                    .map_err(ToolError::from_client)?
                {
                    IpcResponse::ExactMemory { receipt } => Ok(json!({
                        "session_id": sid,
                        "address": format!("0x{address:08x}"),
                        "written_bytes": bytes.len(),
                        "exact_receipt": receipt,
                    })),
                    IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                    other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                }
            } else {
                let addr32 = u32::try_from(address).map_err(|_| {
                    ToolError::invalid_params("address overflows 32-bit address space")
                })?;
                let req = match path {
                    "auto" => IpcRequest::WriteMemory {
                        session: session_id,
                        addr: addr32,
                        len: bytes.len() as u32,
                    },
                    "sba" => IpcRequest::WriteMemoryVia {
                        session: session_id,
                        addr: addr32,
                        method: MemoryReadMethod::Sba,
                        len: bytes.len() as u32,
                    },
                    "progbuf" => IpcRequest::WriteMemoryVia {
                        session: session_id,
                        addr: addr32,
                        method: MemoryReadMethod::ProgramBuffer,
                        len: bytes.len() as u32,
                    },
                    "abstract" => IpcRequest::WriteMemoryVia {
                        session: session_id,
                        addr: addr32,
                        len: bytes.len() as u32,
                        method: MemoryReadMethod::Abstract,
                    },
                    other => {
                        return Err(ToolError::invalid_params(format!(
                            "unknown memory write path '{other}'"
                        )))
                    }
                };
                expect_unit(
                    ctx.client
                        .request_with_bulk(&req, &bytes)
                        .map_err(ToolError::from_client)?,
                )?;
                Ok(json!({
                    "session_id": sid,
                    "address": format!("0x{addr32:08x}"),
                    "written_bytes": bytes.len(),
                    "path": path,
                }))
            }
        }
        TargetArch::RawTap => Err(ToolError::runtime(
            "wrong_mode",
            "Memory write requires a RISC-V or ARM debug session",
            None,
        )),
    }
}
