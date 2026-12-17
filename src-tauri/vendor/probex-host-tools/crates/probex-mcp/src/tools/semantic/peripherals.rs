// SPDX-License-Identifier: BSD-3-Clause

use probex_proto::SessionId;
use probex_symbols::{FieldAccess, ReadAction};
use serde_json::{json, Value};

use super::super::session_id_arg;
use super::{
    binding, core_key, little_u32, read_target, session_target_for_core, symbol_error, write_target,
};
use crate::{
    parse,
    state::{McpContext, TargetArch},
    tools::ToolError,
};

pub(super) fn handle_peripheral_read(
    ctx: &mut McpContext,
    args: &Value,
) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let key = core_key(ctx, sid, args)?;
    let binding = binding(ctx, sid, key)?;
    let svd = binding.svd.as_ref().ok_or_else(|| {
        ToolError::runtime(
            "svd_not_loaded",
            "no SVD is bound to this session/core",
            Some("Call probex_symbols_load with svd_path"),
        )
    })?;
    let path = parse::req_str(args, "register")?;
    let register = svd.resolve_register(path).map_err(symbol_error)?;
    let allow_side_effects = parse::opt_bool(args, "allow_read_side_effects", false);
    let side_effect_fields = read_side_effect_fields(&register);
    if (!side_effect_fields.is_empty() || register.read_action != ReadAction::None)
        && !allow_side_effects
    {
        return Ok(json!({
            "session_id": sid,
            "register": format!("{}.{}", register.peripheral, register.register),
            "address": format!("0x{:08x}", register.address),
            "width": register.size_bits,
            "raw": null,
            "fields": [],
            "skipped_side_effect": true,
            "side_effect_fields": side_effect_fields,
            "warnings": ["readAction is not None; pass allow_read_side_effects=true to read"]
        }));
    }
    let _width = register_width(register.size_bits)?;
    let (arch, clock_hz, ap) = session_target_for_core(ctx, sid, key)?;
    let bytes = read_target_width(
        ctx,
        sid,
        arch,
        clock_hz,
        ap,
        register.address,
        register.size_bits,
    )?;
    let raw = little_u32(&bytes)?;
    Ok(json!({
        "session_id": sid,
        "register": format!("{}.{}", register.peripheral, register.register),
        "address": format!("0x{:08x}", register.address),
        "width": register.size_bits,
        "raw": raw,
        "fields": svd.decode_value(&register, raw),
        "skipped_side_effect": false,
        "warnings": []
    }))
}

pub(super) fn handle_peripheral_write(
    ctx: &mut McpContext,
    args: &Value,
) -> Result<Value, ToolError> {
    if ctx.policy.read_only {
        return Err(ToolError::runtime(
            "policy_denied",
            "peripheral writes are blocked by the read-only policy",
            Some("Disable the read-only lock before writing peripherals"),
        ));
    }
    let sid = session_id_arg(ctx, args)?;
    let key = core_key(ctx, sid, args)?;
    let binding = binding(ctx, sid, key)?;
    let svd = binding.svd.as_ref().ok_or_else(|| {
        ToolError::runtime(
            "svd_not_loaded",
            "no SVD is bound to this session/core",
            Some("Call probex_symbols_load with svd_path"),
        )
    })?;
    let path = parse::req_str(args, "register")?;
    let register = svd.resolve_register(path).map_err(symbol_error)?;
    if !register.access.writable() {
        return Err(ToolError::runtime(
            "field_read_only",
            "register is read-only",
            None,
        ));
    }
    let mode = parse::opt_str(args, "mode").unwrap_or("rmw");
    if !matches!(mode, "rmw" | "raw") {
        return Err(ToolError::invalid_params("mode must be rmw or raw"));
    }
    let allow_side_effects = parse::opt_bool(args, "allow_read_side_effects", false);
    if mode == "rmw" && register.access == FieldAccess::WriteOnly {
        return Err(ToolError::runtime(
            "write_only_register",
            "write-only registers cannot be read-modify-written",
            Some("Use mode='raw'"),
        ));
    }
    let side_effect_fields = read_side_effect_fields(&register);
    if mode == "rmw"
        && (!side_effect_fields.is_empty() || register.read_action != ReadAction::None)
        && !allow_side_effects
    {
        return Err(ToolError::runtime(
            "skipped_side_effect",
            format!(
                "read-modify-write would read fields with declared side effects: {}",
                side_effect_fields.join(", ")
            ),
            Some("Use mode='raw' or pass allow_read_side_effects=true"),
        ));
    }
    let width = register_width(register.size_bits)?;
    let (arch, clock_hz, ap) = session_target_for_core(ctx, sid, key)?;
    let (current, warnings) = if mode == "rmw" {
        let bytes = read_target(ctx, sid, arch, clock_hz, ap, register.address, width)?;
        (little_u32(&bytes)?, Vec::new())
    } else {
        (
            0,
            vec![
                "mode=raw skipped the implicit read; unspecified sticky fields were not observed"
                    .to_string(),
            ],
        )
    };
    let mut writes = Vec::<(String, u32)>::new();
    if let Some(fields) = args.get("fields") {
        let fields = fields
            .as_object()
            .ok_or_else(|| ToolError::invalid_params("fields must be an object"))?;
        for (name, value) in fields {
            let value = parse_field_value(value, name)?;
            writes.push((name.clone(), value));
        }
    }
    let value = if let Some(explicit) = args.get("value") {
        if !writes.is_empty() {
            return Err(ToolError::invalid_params(
                "value and fields are mutually exclusive",
            ));
        }
        parse_field_value(explicit, "value")?
    } else {
        if writes.is_empty() {
            return Err(ToolError::invalid_params(
                "peripheral write requires fields or value",
            ));
        }
        svd.apply_field_writes(&register, current, &writes)
            .map_err(symbol_error)?
    };
    let mask = applied_mask(&register, &writes);
    let bytes = value.to_le_bytes()[..width].to_vec();
    write_target_width(
        ctx,
        sid,
        arch,
        clock_hz,
        ap,
        register.address,
        register.size_bits,
        &bytes,
    )?;
    Ok(json!({
        "session_id": sid,
        "register": format!("{}.{}", register.peripheral, register.register),
        "address": format!("0x{:08x}", register.address),
        "width": register.size_bits,
        "mode": mode,
        "applied_mask": if mask == 0 { Value::Null } else { json!(format!("0x{mask:08x}")) },
        "written_value": format!("0x{value:08x}"),
        "side_effect_warnings": warnings
    }))
}

fn register_width(bits: u8) -> Result<usize, ToolError> {
    match bits {
        8 => Ok(1),
        16 => Ok(2),
        32 => Ok(4),
        _ => Err(ToolError::runtime(
            "unsupported_width",
            format!("SVD register width {bits} is unsupported; expected 8, 16 or 32 bits"),
            None,
        )),
    }
}

fn parse_field_value(value: &Value, field: &str) -> Result<u32, ToolError> {
    if let Some(boolean) = value.as_bool() {
        return Ok(u32::from(boolean));
    }
    parse::parse_u32(value, field)
}

fn applied_mask(register: &probex_symbols::ResolvedRegister, writes: &[(String, u32)]) -> u32 {
    writes.iter().fold(0u32, |mask, (name, _)| {
        let field_mask = register
            .fields
            .iter()
            .find(|field| field.name.eq_ignore_ascii_case(name))
            .map(|field| {
                let width_mask = if field.width == 32 {
                    u32::MAX
                } else {
                    (1u32 << field.width) - 1
                };
                width_mask << field.lsb
            })
            .unwrap_or(0);
        mask | field_mask
    })
}

fn read_side_effect_fields(register: &probex_symbols::ResolvedRegister) -> Vec<String> {
    register
        .fields
        .iter()
        .filter(|field| field.read_action != ReadAction::None)
        .map(|field| field.name.clone())
        .collect()
}

pub(super) fn read_target_width(
    ctx: &mut McpContext,
    sid: u64,
    arch: TargetArch,
    clock_hz: u32,
    ap: u8,
    address: u64,
    width_bits: u8,
) -> Result<Vec<u8>, ToolError> {
    if !matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
        return read_target(
            ctx,
            sid,
            arch,
            clock_hz,
            ap,
            address,
            usize::from(width_bits / 8),
        );
    }
    let width = register_width(width_bits)?;
    let address = u32::try_from(address).map_err(|_| {
        ToolError::runtime(
            "address_out_of_range",
            "target memory address exceeds 32-bit space",
            None,
        )
    })?;
    let execution = ctx
        .client
        .arm_dap_batch(
            SessionId(sid),
            clock_hz,
            vec![probex_core::ArmDapBatchOp::MemAp {
                ap,
                width: width_bits,
                read: true,
                address,
                value: 0,
                ignore_fault: false,
            }],
            Some(1),
        )
        .map_err(ToolError::from_client)?
        .ok_or_else(|| {
            ToolError::runtime("unsupported", "ARM DAP batch returned no result", None)
        })?;
    if let Some(failure) = execution.failure {
        return Err(ToolError::runtime(
            "memory_access_fault",
            format!("ARM {width_bits}-bit read failed: {failure:?}"),
            None,
        ));
    }
    let item = execution.completed.first().ok_or_else(|| {
        ToolError::runtime("unexpected", "ARM DAP batch completed no items", None)
    })?;
    if item.status != probex_core::FirmwareStatus::Ok {
        return Err(ToolError::runtime(
            "firmware_error",
            format!("ARM {width_bits}-bit read status {:?}", item.status),
            None,
        ));
    }
    Ok(item.value.to_le_bytes()[..width].to_vec())
}

#[allow(clippy::too_many_arguments)]
pub(super) fn write_target_width(
    ctx: &mut McpContext,
    sid: u64,
    arch: TargetArch,
    clock_hz: u32,
    ap: u8,
    address: u64,
    width_bits: u8,
    data: &[u8],
) -> Result<(), ToolError> {
    if !matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
        return write_target(ctx, sid, arch, clock_hz, ap, address, data);
    }
    let width = register_width(width_bits)?;
    if data.len() != width {
        return Err(ToolError::invalid_params(format!(
            "{width_bits}-bit write requires {width} bytes"
        )));
    }
    let address = u32::try_from(address).map_err(|_| {
        ToolError::runtime(
            "address_out_of_range",
            "target memory address exceeds 32-bit space",
            None,
        )
    })?;
    let value = little_u32(data)?;
    let execution = ctx
        .client
        .arm_dap_batch(
            SessionId(sid),
            clock_hz,
            vec![probex_core::ArmDapBatchOp::MemAp {
                ap,
                width: width_bits,
                read: false,
                address,
                value,
                ignore_fault: false,
            }],
            Some(1),
        )
        .map_err(ToolError::from_client)?
        .ok_or_else(|| {
            ToolError::runtime("unsupported", "ARM DAP batch returned no result", None)
        })?;
    if let Some(failure) = execution.failure {
        return Err(ToolError::runtime(
            "memory_access_fault",
            format!("ARM {width_bits}-bit write failed: {failure:?}"),
            None,
        ));
    }
    let item = execution.completed.first().ok_or_else(|| {
        ToolError::runtime("unexpected", "ARM DAP batch completed no items", None)
    })?;
    if item.status != probex_core::FirmwareStatus::Ok {
        return Err(ToolError::runtime(
            "firmware_error",
            format!("ARM {width_bits}-bit write status {:?}", item.status),
            None,
        ));
    }
    Ok(())
}
