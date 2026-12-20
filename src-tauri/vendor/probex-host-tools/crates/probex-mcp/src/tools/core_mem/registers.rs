// SPDX-License-Identifier: BSD-3-Clause

use probex_core::{resolve_arm_core_reg_selector, ArmCoreRegOp, CsrOperation};
use probex_proto::{IpcRequest, IpcResponse, SessionId};
use serde_json::{json, Value};

use super::arm_native;
use super::expect_unit;
use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{arm_dap, session_id_arg, ToolError};

const RISCV_GPRS: &[&str] = &[
    "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2", "s0", "s1", "a0", "a1", "a2", "a3", "a4",
    "a5", "a6", "a7", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "t3", "t4",
    "t5", "t6", "pc",
];

const RISCV_FPU: &[&str] = &[
    "ft0", "ft1", "ft2", "ft3", "ft4", "ft5", "ft6", "ft7", "fs0", "fs1", "fa0", "fa1", "fa2",
    "fa3", "fa4", "fa5", "fa6", "fa7", "fs2", "fs3", "fs4", "fs5", "fs6", "fs7", "fs8", "fs9",
    "fs10", "fs11", "ft8", "ft9", "ft10", "ft11",
];

const RISCV_DEBUG_CSRS: &[(&str, u16)] = &[
    ("mstatus", 0x300),
    ("misa", 0x301),
    ("mie", 0x304),
    ("mtvec", 0x305),
    ("mepc", 0x341),
    ("mcause", 0x342),
    ("mtval", 0x343),
    ("mip", 0x344),
    ("dcsr", 0x7b0),
    ("dpc", 0x7b1),
    ("dscratch0", 0x7b2),
    ("dscratch1", 0x7b3),
];

const ARM_CORE_REGS: &[&str] = &[
    "r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12", "sp", "lr",
    "pc", "xpsr", "msp", "psp", "special",
];

pub(super) fn handle_register_dump(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let group = parse::opt_str(args, "group").unwrap_or("gpr");
    let custom: Vec<String> = match args.get("names") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    let (arch, clock_hz, default_ap) = {
        let m = ctx.session_mut(sid)?;
        (m.arch, m.clock_hz, m.arm_ap)
    };
    let ap = parse::opt_u8(args, "ap")?.unwrap_or(default_ap);

    match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            let mut names: Vec<String> = match group {
                "gpr" | "core" => ARM_CORE_REGS.iter().map(|s| (*s).to_string()).collect(),
                "fpu" => {
                    let mut v = vec!["fpscr".to_string()];
                    for i in 0..32 {
                        v.push(format!("s{i}"));
                    }
                    v
                }
                "all" => {
                    let mut v: Vec<String> =
                        ARM_CORE_REGS.iter().map(|s| (*s).to_string()).collect();
                    v.push("fpscr".to_string());
                    for i in 0..32 {
                        v.push(format!("s{i}"));
                    }
                    v
                }
                "custom" => Vec::new(),
                other => {
                    return Err(ToolError::invalid_params(format!(
                        "unknown ARM register group '{other}'"
                    )))
                }
            };
            names.extend(custom);
            if names.is_empty() {
                return Err(ToolError::invalid_params("no registers selected"));
            }
            let ops: Vec<ArmCoreRegOp> = names
                .iter()
                .map(|n| resolve_arm_core_reg_selector(n).map(ArmCoreRegOp::Read))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| ToolError::invalid_params(e.to_string()))?;
            let batch = ctx
                .client
                .arm_core_registers_batch_guarded(
                    session_id,
                    clock_hz,
                    ap,
                    ops,
                    arm_native::stop_guard(args)?,
                )
                .map_err(ToolError::from_client)?;
            let mut map = serde_json::Map::new();
            for (name, item) in names.into_iter().zip(batch.items) {
                let entry = match item.status {
                    None => json!({ "hex": format!("0x{:08x}", item.value), "dec": item.value }),
                    Some(status) => json!({ "error": format!("{status:?}") }),
                };
                map.insert(name, entry);
            }
            Ok(json!({
                "session_id": sid,
                "arch": arch,
                "cleanup_status": batch.cleanup_status.map(|s| format!("{s:?}")),
                "registers": map,
            }))
        }
        TargetArch::Riscv => {
            let mut names: Vec<String> = match group {
                "gpr" | "core" => RISCV_GPRS.iter().map(|s| (*s).to_string()).collect(),
                "fpu" => RISCV_FPU.iter().map(|s| (*s).to_string()).collect(),
                "debug" => probex_runtime::RiscvContextKind::Debug
                    .registers()
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                "csr_debug" => Vec::new(),
                "all" => RISCV_GPRS.iter().map(|s| (*s).to_string()).collect(),
                "custom" => Vec::new(),
                other => {
                    return Err(ToolError::invalid_params(format!(
                        "unknown RISC-V register group '{other}'"
                    )))
                }
            };
            names.extend(custom);

            let mut out = serde_json::Map::new();
            if !names.is_empty() {
                match ctx
                    .client
                    .request(&IpcRequest::ReadRegistersWide {
                        session: session_id,
                        names: names.clone(),
                    })
                    .map_err(ToolError::from_client)?
                {
                    IpcResponse::WideValues { values } if values.len() == names.len() => {
                        for (n, v) in names.into_iter().zip(values) {
                            out.insert(n, json!({ "hex": format!("0x{v:08x}"), "dec": v }));
                        }
                    }
                    IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                    other => {
                        return Err(ToolError::runtime("unexpected", format!("{other:?}"), None))
                    }
                }
            }

            if matches!(group, "csr_debug" | "all") {
                let ops: Vec<CsrOperation> = RISCV_DEBUG_CSRS
                    .iter()
                    .map(|(_, csr)| CsrOperation::Read(*csr))
                    .collect();
                let batch = ctx
                    .client
                    .csr_batch(session_id, ops)
                    .map_err(ToolError::from_client)?;
                for ((cname, _), item) in RISCV_DEBUG_CSRS.iter().zip(batch.items) {
                    let entry = match item {
                        Ok(Some(val)) => json!({ "hex": format!("0x{val:08x}"), "dec": val }),
                        Ok(None) => json!(null),
                        Err(status) => json!({ "error": format!("{status:?}") }),
                    };
                    out.insert((*cname).to_string(), entry);
                }
            }

            Ok(json!({ "session_id": sid, "arch": arch, "registers": out }))
        }
        TargetArch::RawTap => Err(ToolError::runtime(
            "wrong_mode",
            "Register dump requires a RISC-V or ARM debug session",
            None,
        )),
    }
}

pub(super) fn handle_register_batch(
    ctx: &mut McpContext,
    args: &Value,
) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let mode_arg = parse::opt_str(args, "mode").unwrap_or("auto");
    let ops_arr = args
        .get("ops")
        .and_then(Value::as_array)
        .ok_or_else(|| ToolError::invalid_params("missing required array 'ops'"))?;
    let (arch, clock_hz, default_ap) = {
        let m = ctx.session_mut(sid)?;
        (m.arch, m.clock_hz, m.arm_ap)
    };
    let ap = parse::opt_u8(args, "ap")?.unwrap_or(default_ap);

    let effective_mode = match (mode_arg, arch) {
        ("auto", TargetArch::ArmSwd | TargetArch::ArmJtag) => "arm_core",
        ("auto", TargetArch::Riscv) => {
            if ops_arr.iter().any(|o| o.get("csr").is_some()) {
                "riscv_csr"
            } else {
                "riscv_gpr"
            }
        }
        ("auto", TargetArch::RawTap) => {
            return Err(ToolError::runtime(
                "wrong_mode",
                "Raw TAP session does not expose CPU registers",
                None,
            ))
        }
        (explicit, _) => explicit,
    };

    match effective_mode {
        "riscv_csr" => {
            let mut ops = Vec::with_capacity(ops_arr.len());
            for item in ops_arr {
                let kind = parse::opt_str(item, "op").unwrap_or("read");
                let csr = parse::req_u32(item, "csr")?;
                let csr_u16 = u16::try_from(csr)
                    .map_err(|_| ToolError::invalid_params("CSR index overflows u16"))?;
                let val = parse::opt_u64(item, "value")?.unwrap_or(0);
                let op = match kind {
                    "read" => CsrOperation::Read(csr_u16),
                    "write" => CsrOperation::Write(csr_u16, val),
                    other => {
                        return Err(ToolError::invalid_params(format!(
                            "unknown CSR op '{other}' (expected 'read' or 'write')"
                        )))
                    }
                };
                ops.push(op);
            }
            let res = ctx
                .client
                .csr_batch(session_id, ops)
                .map_err(ToolError::from_client)?;
            let items: Vec<Value> = res
                .items
                .into_iter()
                .map(|r| match r {
                    Ok(Some(v)) => {
                        json!({ "status": "ok", "hex": format!("0x{v:08x}"), "value": v })
                    }
                    Ok(None) => json!({ "status": "ok" }),
                    Err(e) => json!({ "status": format!("{e:?}") }),
                })
                .collect();
            Ok(json!({
                "session_id": sid,
                "mode": "riscv_csr",
                "xlen_bytes": res.xlen_bytes,
                "items": items,
            }))
        }
        "riscv_gpr" => handle_gpr_batch(ctx, session_id, ops_arr),
        "arm_core" => {
            let mut labels = Vec::with_capacity(ops_arr.len());
            let mut ops = Vec::with_capacity(ops_arr.len());
            for item in ops_arr {
                let kind = parse::opt_str(item, "op").unwrap_or("read");
                let name = parse::req_str(item, "name")?;
                let sel = resolve_arm_core_reg_selector(name)
                    .map_err(|e| ToolError::invalid_params(e.to_string()))?;
                labels.push(name.to_string());
                match kind {
                    "read" => ops.push(ArmCoreRegOp::Read(sel)),
                    "write" => {
                        let v = parse::req_u32(item, "value")?;
                        ops.push(ArmCoreRegOp::Write(sel, v));
                    }
                    other => {
                        return Err(ToolError::invalid_params(format!(
                            "arm_core supports 'read' and 'write', not '{other}'"
                        )))
                    }
                }
            }
            let res = ctx
                .client
                .arm_core_registers_batch_guarded(
                    session_id,
                    clock_hz,
                    ap,
                    ops,
                    arm_native::stop_guard(args)?,
                )
                .map_err(ToolError::from_client)?;
            let items: Vec<Value> = labels
                .into_iter()
                .zip(res.items)
                .map(|(n, item)| {
                    json!({
                        "name": n,
                        "write": item.write,
                        "status": item.status.map(|s| format!("{s:?}")).unwrap_or_else(|| "ok".into()),
                        "hex": format!("0x{:08x}", item.value),
                        "value": item.value,
                    })
                })
                .collect();
            Ok(json!({
                "session_id": sid,
                "mode": "arm_core",
                "cleanup_status": res.cleanup_status.map(|s| format!("{s:?}")),
                "items": items,
            }))
        }
        "arm_dap" => arm_dap::register_batch(ctx, session_id, arch, clock_hz, ap, args, ops_arr),
        other => Err(ToolError::invalid_params(format!(
            "unknown register batch mode '{other}'"
        ))),
    }
}

fn handle_gpr_batch(
    ctx: &mut McpContext,
    session: SessionId,
    items: &[Value],
) -> Result<Value, ToolError> {
    let mut operations = Vec::with_capacity(items.len());
    for item in items {
        let name = parse::req_str(item, "name")?;
        let value = match parse::opt_str(item, "op").unwrap_or("read") {
            "read" => None,
            "write" => Some(parse::req_u64(item, "value")?),
            other => {
                return Err(ToolError::invalid_params(format!(
                    "unknown RISC-V register operation '{other}'"
                )))
            }
        };
        operations.push((name, value));
    }

    let mut results = Vec::with_capacity(operations.len());
    let mut reads = serde_json::Map::new();
    let mut written = 0;
    for group in operations.chunk_by(|a, b| a.1.is_some() == b.1.is_some()) {
        let result = if group[0].1.is_some() {
            let writes = group
                .iter()
                .filter_map(|&(name, value)| value.map(|v| (name.to_string(), v)))
                .collect();
            ctx.client
                .request(&IpcRequest::WriteRegistersWide { session, writes })
                .map_err(ToolError::from_client)
                .and_then(expect_unit)
                .map(|_| {
                    written += group.len();
                    for &(name, _) in group {
                        results.push(json!({ "op": "write", "name": name, "status": "ok" }));
                    }
                })
        } else {
            let names = group.iter().map(|&(name, _)| name.to_string()).collect();
            ctx.client
                .request(&IpcRequest::ReadRegistersWide { session, names })
                .map_err(ToolError::from_client)
                .and_then(|response| match response {
                    IpcResponse::WideValues { values } if values.len() == group.len() => {
                        for (&(name, _), value) in group.iter().zip(values) {
                            let hex = format!("0x{value:08x}");
                            reads.insert(name.to_string(), json!({ "hex": hex, "value": value }));
                            results.push(
                                json!({ "op": "read", "name": name, "hex": hex, "value": value }),
                            );
                        }
                        Ok(())
                    }
                    IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                    other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
                })
        };
        if let Err(mut error) = result {
            error.message = format!(
                "{} ({} earlier operations completed)",
                error.message,
                results.len()
            );
            if written != 0 || group[0].1.is_some() {
                error.hint = Some("Inspect register values before retrying. The completed prefix and some writes in the failed group may have taken effect.".into());
            }
            return Err(error);
        }
    }
    Ok(
        json!({ "session_id": session.0, "mode": "riscv_gpr", "written": written, "reads": reads, "items": results }),
    )
}
