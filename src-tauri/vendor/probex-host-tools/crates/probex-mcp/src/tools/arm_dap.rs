// SPDX-License-Identifier: BSD-3-Clause

use probex_core::{
    ArmDapBatchExecution, ArmDapBatchExecutionFailure, ArmDapBatchOp, FirmwareStatus, ProberError,
};
use probex_proto::{ClientError, DaemonError, SessionId};
use serde_json::{json, Value};

use crate::{
    parse,
    state::{McpContext, TargetArch},
    tools::ToolError,
};

struct RegisterOp {
    ap_not_dp: bool,
    ap: Option<u8>,
    read: bool,
    offset: u8,
    value: u32,
    check_overrun: bool,
    line_reset: bool,
}

impl RegisterOp {
    fn batch_op(&self, completed: bool) -> ArmDapBatchOp {
        if completed {
            ArmDapBatchOp::Register {
                ap: self.ap,
                read: self.read,
                offset: self.offset,
                value: self.value,
                ignore_fault: false,
            }
        } else {
            ArmDapBatchOp::Transfer {
                ap: self.ap_not_dp,
                read: self.read,
                offset: self.offset,
                value: self.value,
            }
        }
    }

    fn item(&self, index: usize, ack: u8, value: u64) -> Value {
        let value = self.read.then_some(value);
        let mut item = json!({"index": index, "status": "ok", "ap": self.ap_not_dp,
            "offset": self.offset, "read": self.read, "ack": ack,
            "hex": value.map(|v| format!("0x{v:08x}")), "value": value});
        if let Some(ap) = self.ap {
            item["ap_index"] = json!(ap);
        }
        item
    }
}

fn arm_arch(arch: TargetArch) -> Result<(), ToolError> {
    if matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
        Ok(())
    } else {
        Err(ToolError::runtime(
            "wrong_mode",
            "Access requires an ARM session",
            None,
        ))
    }
}

fn packet_limit(args: &Value) -> Result<Option<usize>, ToolError> {
    let max = parse::opt_u32(args, "max_packets")?;
    if max == Some(0) {
        return Err(ToolError::invalid_params("max_packets must be positive"));
    }
    Ok(max.map(|max| max as usize))
}

fn run(
    ctx: &McpContext,
    sid: SessionId,
    clock: u32,
    ops: Vec<ArmDapBatchOp>,
    limit: Option<usize>,
    required: bool,
) -> Result<Option<ArmDapBatchExecution>, ToolError> {
    let result = ctx
        .client
        .arm_dap_batch(sid, clock, ops, limit)
        .map_err(|error| match error {
            ClientError::Daemon(DaemonError::InvalidArgument { message }) if limit.is_some() => {
                ToolError::runtime("batch_too_large", message, None)
            }
            other => ToolError::from_client(other),
        })?;
    if result.is_none() && required {
        return Err(ToolError::runtime(
            "unsupported",
            "Probe firmware cannot batch these ARM operations",
            None,
        ));
    }
    Ok(result)
}

fn finish(mut result: Value, execution: ArmDapBatchExecution) -> Result<Value, ToolError> {
    result["execution"] = json!("firmware");
    result["opcode"] = json!("0x0b");
    result["execution_packets"] = json!(execution.execution_packets);
    result["completed"] = json!(execution.completed.len());
    match execution.failure {
        Some(ArmDapBatchExecutionFailure::Operation(failure)) => {
            result["failure"] = json!({"index":failure.index,"status":format!("{:?}",failure.status),
                "ack":failure.ack,"effect":"unknown","not_attempted_from":failure.index+1});
            Err(ToolError::runtime(
                "partial_failure",
                format!("ARM batch stopped at item {}", failure.index),
                None,
            )
            .with_receipt(result))
        }
        Some(ArmDapBatchExecutionFailure::Exchange { index, error }) => {
            let rejected = matches!(error, ProberError::FirmwareError { .. });
            result["failure"] =
                json!({"index": index, "effect": if rejected { "none" } else { "unknown" }});
            if rejected {
                result["failure"]["not_attempted_from"] = json!(index);
            }
            let code = if rejected {
                "batch_rejected"
            } else {
                "outcome_unknown"
            };
            Err(ToolError::runtime(code, error.to_string(), None).with_receipt(result))
        }
        None => {
            result["failure"] = Value::Null;
            Ok(result)
        }
    }
}

pub(super) fn register_batch(
    ctx: &McpContext,
    sid: SessionId,
    arch: TargetArch,
    clock: u32,
    default_ap: u8,
    args: &Value,
    inputs: &[Value],
) -> Result<Value, ToolError> {
    arm_arch(arch)?;
    let completed = match parse::opt_str(args, "dap_access").unwrap_or("raw") {
        "raw" => false,
        "completed" => true,
        _ => {
            return Err(ToolError::invalid_params(
                "dap_access must be raw or completed",
            ))
        }
    };
    let execution = parse::opt_str(args, "execution").unwrap_or("auto");
    if !matches!(execution, "auto" | "legacy" | "firmware_required") {
        return Err(ToolError::invalid_params(
            "execution must be auto, legacy, or firmware_required",
        ));
    }
    let max = packet_limit(args)?;
    let required = completed || execution == "firmware_required" || max.is_some();
    if execution == "legacy" && required {
        return Err(ToolError::invalid_params(
            "legacy execution requires raw access and no packet limit",
        ));
    }
    let ops = inputs
        .iter()
        .map(|input| {
            let read = match parse::opt_str(input, "op").unwrap_or("read") {
                "read" => true,
                "write" => false,
                _ => return Err(ToolError::invalid_params("arm_dap supports read and write")),
            };
            let ap_not_dp = parse::opt_bool(input, "ap_not_dp", false);
            let offset = parse::opt_u8(input, "reg_offset")?
                .ok_or_else(|| ToolError::invalid_params("reg_offset is required"))?;
            let mask = if completed && ap_not_dp { 0xfc } else { 0x0c };
            if offset & !mask != 0 {
                return Err(ToolError::invalid_params("invalid DP/AP register offset"));
            }
            Ok(RegisterOp {
                ap_not_dp,
                read,
                offset,
                ap: if completed && ap_not_dp {
                    Some(parse::opt_u8(input, "ap")?.unwrap_or(default_ap))
                } else {
                    None
                },
                value: if read {
                    0
                } else {
                    parse::req_u32(input, "value")?
                },
                check_overrun: parse::opt_bool(input, "check_overrun", false),
                line_reset: parse::opt_bool(input, "line_reset", false),
            })
        })
        .collect::<Result<Vec<_>, ToolError>>()?;
    let incompatible = ops.iter().any(|op| op.check_overrun || op.line_reset);
    if required && incompatible {
        return Err(ToolError::invalid_params(
            "line_reset and check_overrun require legacy raw access",
        ));
    }
    if required && ops.is_empty() {
        return Err(ToolError::invalid_params(
            "ops must contain at least one operation",
        ));
    }
    let result =
        |items: Vec<Value>| json!({"session_id": sid.0, "mode": "arm_dap", "items": items});
    if !ops.is_empty() && !incompatible && execution != "legacy" {
        let batch_ops = ops.iter().map(|op| op.batch_op(completed)).collect();
        if let Some(execution) = run(ctx, sid, clock, batch_ops, max, required)? {
            let items = ops
                .iter()
                .zip(&execution.completed)
                .enumerate()
                .map(|(index, (op, item))| op.item(index, item.ack, item.value))
                .collect();
            return finish(result(items), execution);
        }
    }
    let mut items = Vec::with_capacity(ops.len());
    for (index, op) in ops.into_iter().enumerate() {
        let response = ctx
            .client
            .arm_dap_transfer(
                sid,
                clock,
                op.ap_not_dp,
                op.read,
                op.offset,
                op.check_overrun,
                op.line_reset,
                op.value,
            )
            .map_err(ToolError::from_client)?;
        items.push(op.item(index, response.ack, u64::from(response.data.unwrap_or(0))));
    }
    let count = items.len();
    let mut reply = result(items);
    reply["execution"] = json!("legacy");
    reply["execution_packets"] = json!(count);
    reply["opcode"] = json!("0x02");
    reply["completed"] = json!(count);
    Ok(reply)
}

pub(super) fn memory_reads(
    ctx: &McpContext,
    sid: SessionId,
    arch: TargetArch,
    clock: u32,
    default_ap: u8,
    args: &Value,
) -> Result<Value, ToolError> {
    arm_arch(arch)?;
    if parse::opt_str(args, "path") != Some("exact") {
        return Err(ToolError::invalid_params("ARM reads require path='exact'"));
    }
    if [
        "address",
        "length",
        "width",
        "addresses",
        "format",
        "output_file",
    ]
    .into_iter()
    .any(|key| args.get(key).is_some())
    {
        return Err(ToolError::invalid_params(
            "ARM reads specify addresses and widths per item and return ordered values",
        ));
    }
    if !matches!(
        parse::opt_str(args, "execution"),
        None | Some("auto" | "firmware_required")
    ) {
        return Err(ToolError::invalid_params(
            "ARM exact reads require firmware execution",
        ));
    }
    let limit = packet_limit(args)?;
    let reads = args["reads"]
        .as_array()
        .filter(|items| !items.is_empty())
        .ok_or_else(|| ToolError::invalid_params("reads must be a nonempty array"))?;
    let mut fields = Vec::with_capacity(reads.len());
    let mut ops = Vec::with_capacity(reads.len());
    for read in reads {
        let ap = parse::opt_u8(read, "ap")?.unwrap_or(default_ap);
        let address = parse::req_u32(read, "address")?;
        let width = parse::opt_u8(read, "width")?.unwrap_or(4);
        if !matches!(width, 1 | 2 | 4) || address % u32::from(width) != 0 {
            return Err(ToolError::invalid_params(
                "ARM exact reads require aligned widths of 1, 2, or 4 bytes",
            ));
        }
        ops.push(ArmDapBatchOp::MemAp {
            ap,
            width: width * 8,
            address,
            read: true,
            value: 0,
            ignore_fault: false,
        });
        fields.push((ap, address, width));
    }
    let execution = run(ctx, sid, clock, ops, limit, true)?.expect("required batch");
    let items: Vec<_> = fields.into_iter().zip(&execution.completed).enumerate().map(|(index, ((ap, address, width), item))| {
        json!({"index":index,"ap":ap,"address":format!("0x{address:08x}"),"width":width,"status":"ok",
            "value":item.value,"hex":format!("0x{:0digits$x}",item.value,digits=usize::from(width)*2)})
    }).collect();
    finish(
        json!({"session_id":sid.0,"path":"exact","items":items}),
        execution,
    )
}

pub(crate) fn target_description(
    ctx: &McpContext,
    sid: SessionId,
    args: &Value,
) -> Result<Value, ToolError> {
    let session = ctx
        .sessions
        .get(&sid.0)
        .ok_or_else(|| ToolError::runtime("session_not_found", "No ARM session", None))?;
    arm_arch(session.arch)?;
    let aps = match args.get("aps") {
        Some(aps) => aps
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 16)
            .ok_or_else(|| ToolError::invalid_params("aps must contain 1 to 16 indices"))?
            .iter()
            .map(|ap| parse::parse_u8(ap, "aps"))
            .collect::<Result<Vec<_>, _>>()?,
        None => vec![parse::opt_u8(args, "ap")?.unwrap_or(session.arm_ap)],
    };
    let register = |ap, offset| ArmDapBatchOp::Register {
        ap,
        read: true,
        offset,
        value: 0,
        ignore_fault: ap.is_some(),
    };
    let ops = std::iter::once(register(None, 0))
        .chain(aps.iter().map(|&ap| register(Some(ap), 0xfc)))
        .collect();
    let clock = session.clock_hz;
    let ids = run(ctx, sid, clock, ops, None, true)?.expect("required batch");
    let identity = |item: &probex_core::ArmDapBatchItem| {
        (item.status == FirmwareStatus::Ok && item.value != 0)
            .then(|| u32::try_from(item.value).ok())
            .flatten()
    };
    let dpidr = ids.completed.first().and_then(identity);
    let ports: Vec<_> = aps
        .into_iter()
        .zip(ids.completed.iter().skip(1))
        .map(|(ap, idr)| (ap, identity(idr)))
        .collect();
    finish(json!({"session_id": sid.0}), ids)?;

    let is_memap = |idr: Option<u32>| idr.is_some_and(|idr| (idr >> 13) & 0xf == 8);
    let core_reads: Vec<_> = ports
        .iter()
        .filter(|(_, idr)| is_memap(*idr))
        .flat_map(|&(ap, _)| {
            [0xe000_ed00, 0xe000_ef40]
                .into_iter()
                .map(move |address| ArmDapBatchOp::MemAp {
                    ap,
                    width: 32,
                    address,
                    read: true,
                    value: 0,
                    ignore_fault: true,
                })
        })
        .collect();
    let mut core_values = Vec::new();
    if !core_reads.is_empty() {
        let execution = run(ctx, sid, clock, core_reads, None, true)?.expect("required batch");
        core_values.extend(execution.completed.iter().map(identity));
        finish(json!({"session_id":sid.0}), execution)?;
    }
    let mut core_values = core_values.chunks_exact(2);
    let access_ports: Vec<_> = ports
        .into_iter()
        .map(|(ap, idr)| {
            let values = if is_memap(idr) {
                core_values.next().unwrap_or(&[])
            } else {
                &[]
            };
            let cpuid = values
                .first()
                .copied()
                .flatten()
                .filter(|id| id >> 24 == 0x41);
            let fpu = cpuid.is_some()
                && values
                    .get(1)
                    .copied()
                    .flatten()
                    .is_some_and(|m| m & 0xf0 != 0);
            let groups: &[&str] = if fpu {
                &["core", "fpu", "all"]
            } else if cpuid.is_some() {
                &["core"]
            } else {
                &[]
            };
            json!({"ap":ap,"idr":idr.map(|id| format!("0x{id:08x}")),
            "cpuid":cpuid.map(|id| format!("0x{id:08x}")),"fpu":fpu,
            "core_id":cpuid.map(|_| format!("ap{ap}")),"register_groups":groups})
        })
        .collect();
    Ok(
        json!({"arch":session.arch,"dpidr":dpidr.map(|id| format!("0x{id:08x}")),"access_ports":access_ports}),
    )
}

pub(super) fn capabilities(
    ctx: &McpContext,
    sid: SessionId,
    arch: TargetArch,
) -> Result<Value, ToolError> {
    use probex_core::ArmDapBatchTransport;
    let transport = match arch {
        TargetArch::ArmSwd => ArmDapBatchTransport::Swd,
        TargetArch::ArmJtag => ArmDapBatchTransport::Jtag,
        _ => return Ok(Value::Null),
    };
    let caps = ctx
        .client
        .arm_dfp_capabilities(sid)
        .map_err(ToolError::from_client)?;
    Ok(match caps {
        Some(caps) => json!({
            "max_operations":caps.max_operations,"max_batch_us":caps.max_batch_us,
            "raw":caps.supports(transport,ArmDapBatchOp::Transfer { ap:false,read:true,offset:0,value:0 }),
            "completed":caps.has_completed_register_access(transport),
            "exact_memory":caps.supports(transport,ArmDapBatchOp::MemAp {
                ap:0,width:32,address:0,read:true,value:0,ignore_fault:false,
            }),
        }),
        None => Value::Null,
    })
}
