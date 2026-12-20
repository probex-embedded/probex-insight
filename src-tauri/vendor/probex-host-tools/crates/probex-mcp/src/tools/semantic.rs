// SPDX-License-Identifier: BSD-3-Clause

//! Symbol/SVD bindings, peripheral access, and semantic fault diagnostics.

use probex_proto::{CoreKey, IpcRequest, IpcResponse, SessionId};
use probex_symbols::{ElfImage, Scalar, SvdDevice};
use serde_json::{json, Value};

use super::{session_id_arg, ToolAnnotations, ToolError, ToolSpec};
use crate::parse;
use crate::state::{McpContext, SymbolBinding, TargetArch};

const MAX_ELF_BYTES: u64 = 256 * 1024 * 1024;
const MAX_SVD_BYTES: u64 = 64 * 1024 * 1024;
const ARM_DHCSR: u32 = 0xE000_EDF0;
const ARM_DSCSR: u32 = 0xE000_EE08;
const ARM_FPCCR: u32 = 0xE000_EF34;
const DHCSR_S_SDE: u32 = 1 << 20;
const DSCSR_CDS: u32 = 1 << 16;
const DCRSR_MSPLIM_S: u8 = 0x1C;
const DCRSR_PSPLIM_S: u8 = 0x1D;
const DCRSR_MSPLIM_NS: u8 = 0x1E;
const DCRSR_PSPLIM_NS: u8 = 0x1F;

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "probex_symbols_load",
            description: "Load and bind an ELF and optional CMSIS-SVD for one session/core, cache the RTT symbol, and synchronize the context with probexd.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "core": {
                        "type": "object",
                        "properties": {
                            "hart": { "type": "integer" },
                            "ap": { "type": "integer" }
                        },
                        "additionalProperties": false
                    },
                    "elf_path": { "type": "string" },
                    "svd_path": { "type": "string" }
                },
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_symbol_inspect",
            description: "Resolve and read ELF variables, struct members, array elements, and bitfields using non-intrusive target memory access by default.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "core": {
                        "type": "object",
                        "properties": {
                            "hart": { "type": "integer" },
                            "ap": { "type": "integer" }
                        },
                        "additionalProperties": false
                    },
                    "symbol": { "type": "string" },
                    "symbols": { "type": "array", "items": { "type": "string" } },
                    "type": { "type": "string", "enum": ["bool","u8","i8","u16","i16","u32","i32","u64","i64","f32","f64"] },
                    "non_intrusive_only": { "type": "boolean", "default": true }
                },
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_peripheral_read",
            description: "Read a CMSIS-SVD peripheral register with declared width, side-effect policy, and bitfield decoding.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "core": { "type": "object" },
                    "register": { "type": "string", "description": "PERIPHERAL.REGISTER" },
                    "allow_read_side_effects": { "type": "boolean", "default": false }
                },
                "required": ["register"],
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_peripheral_write",
            description: "Write CMSIS-SVD peripheral fields with read-modify-write or raw mode, readAction guards, and W1C/W0C sticky-bit protection.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "core": { "type": "object" },
                    "register": { "type": "string" },
                    "fields": { "type": "object", "additionalProperties": { "type": ["integer", "string", "boolean"] } },
                    "value": { "type": ["integer", "string"] },
                    "mode": { "type": "string", "enum": ["rmw", "raw"], "default": "rmw" },
                    "allow_read_side_effects": { "type": "boolean", "default": false }
                },
                "required": ["register"],
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::control(true, false),
        },
        ToolSpec {
            name: "probex_diagnose_fault",
            description: "Diagnose Cortex-M or RISC-V faults without unsafe register reads, with strict stack/unwind confidence and optional RTT tail context.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "core": { "type": "object" },
                    "max_frames": { "type": "integer", "minimum": 1, "maximum": 64, "default": 16 },
                    "rtt_tail_bytes": { "type": "integer", "minimum": 0, "maximum": 8192, "default": 1024 }
                },
                "additionalProperties": false
            }),
            annotations: ToolAnnotations::read_only(),
        },
    ]
}

pub fn output_schema(name: &str) -> Option<Value> {
    match name {
        "probex_symbols_load" => Some(json!({
            "type": "object",
            "required": ["session_id", "core", "symbols", "rtt_control_addr"],
            "properties": {
                "session_id": { "type": "integer" },
                "core": { "type": "object" },
                "elf_path": { "type": "string" },
                "svd_path": { "type": ["string", "null"] },
                "symbols": { "type": "integer" },
                "symbols_truncated": { "type": "boolean" },
                "next_cursor": { "type": ["integer", "null"] },
                "svd_summary": { "type": ["string", "null"] },
                "rtt_control_addr": { "type": ["string", "null"] },
                "rtt_symbol": { "type": ["string", "null"] }
            }
        })),
        "probex_symbol_inspect" => Some(json!({
            "type": "object",
            "required": ["session_id", "halted_target", "non_intrusive_only", "values"],
            "properties": {
                "session_id": { "type": "integer" },
                "core": { "type": "object" },
                "halted_target": { "type": "boolean" },
                "target_was_halted": { "type": "boolean" },
                "non_intrusive_only": { "type": "boolean" },
                "values": { "type": "array" }
            }
        })),
        "probex_peripheral_read" | "probex_peripheral_write" => Some(json!({
            "type": "object",
            "properties": {
                "session_id": { "type": "integer" },
                "register": { "type": "string" },
                "address": { "type": "string" },
                "width": { "type": "integer" },
                "mode": { "type": "string" },
                "raw": { "type": ["integer", "null"] },
                "fields": { "type": "array" },
                "skipped_side_effect": { "type": "boolean" },
                "side_effect_fields": { "type": "array", "items": { "type": "string" } },
                "applied_mask": { "type": ["integer", "string", "null"] },
                "written_value": { "type": ["integer", "string", "null"] },
                "warnings": { "type": "array" },
                "side_effect_warnings": { "type": "array" }
            }
        })),
        "probex_diagnose_fault" => Some(json!({
            "type": "object",
            "required": ["session_id", "architecture", "security_state", "unwind_confidence", "stack_unreadable", "frames"],
            "properties": {
                "session_id": { "type": "integer" },
                "core": { "type": "object" },
                "architecture": { "type": "string" },
                "cpuid": { "type": "string" },
                "security_state": { "type": "string", "enum": ["secure", "non_secure", "unknown"] },
                "secure_debug_enabled": { "type": "boolean" },
                "dscsr": { "type": ["string", "null"] },
                "secure_fault_regs_accessible": { "type": "boolean" },
                "fault_registers": { "type": "object" },
                "fault_register_read_errors": { "type": "object" },
                "fpccr": { "type": ["string", "null"] },
                "lazy_stacking_active": { "type": "boolean" },
                "frames": { "type": "array" },
                "unwind_confidence": { "type": "string", "enum": ["dwarf_cfi_verified", "dwarf_partial", "pc_lr_only", "unavailable"] },
                "unwind_stop_reason": { "type": ["string", "null"] },
                "stack_unreadable": { "type": "boolean" },
                "rtt_tail": { "type": "string" }
            }
        })),
        _ => None,
    }
}

pub fn handle(ctx: &mut McpContext, name: &str, args: &Value) -> Result<Option<Value>, ToolError> {
    match name {
        "probex_symbols_load" => handle_symbols_load(ctx, args).map(Some),
        "probex_symbol_inspect" => handle_symbol_inspect(ctx, args).map(Some),
        "probex_peripheral_read" => handle_peripheral_read(ctx, args).map(Some),
        "probex_peripheral_write" => handle_peripheral_write(ctx, args).map(Some),
        "probex_diagnose_fault" => handle_diagnose_fault(ctx, args).map(Some),
        _ => Ok(None),
    }
}

fn core_key(ctx: &McpContext, sid: u64, args: &Value) -> Result<CoreKey, ToolError> {
    let meta = ctx
        .sessions
        .get(&sid)
        .ok_or_else(|| ToolError::runtime("session_not_found", "session is not open", None))?;
    let core = args.get("core");
    match meta.arch {
        TargetArch::Riscv => Ok(CoreKey::RiscvHart(
            core.and_then(|c| c.get("hart"))
                .map(|value| parse::parse_u32(value, "core.hart"))
                .transpose()?
                .unwrap_or(meta.default_hart),
        )),
        TargetArch::ArmSwd | TargetArch::ArmJtag => Ok(CoreKey::ArmAp(
            core.and_then(|c| c.get("ap"))
                .map(|value| parse::parse_u8(value, "core.ap"))
                .transpose()?
                .unwrap_or(meta.arm_ap),
        )),
        TargetArch::RawTap => Err(ToolError::runtime(
            "unsupported_arch",
            "symbol and peripheral semantics require a debug session",
            None,
        )),
    }
}

fn scalar_arg(args: &Value) -> Result<Option<Scalar>, ToolError> {
    let Some(kind) = parse::opt_str(args, "type") else {
        return Ok(None);
    };
    serde_json::from_value(Value::String(kind.to_string()))
        .map(Some)
        .map_err(|_| ToolError::invalid_params(format!("unknown scalar type '{kind}'")))
}

pub(super) use super::paths::{validate_artifact, validate_output_path};

fn sync_context(
    ctx: &mut McpContext,
    sid: u64,
    key: CoreKey,
    binding: &SymbolBinding,
) -> Result<(), ToolError> {
    if !ctx.client.is_daemon() {
        return Ok(());
    }
    let mut context = match ctx
        .client
        .request(&IpcRequest::GetSessionContext {
            session: SessionId(sid),
        })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::SessionContext { context } => context,
        IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
        other => {
            return Err(ToolError::runtime(
                "unexpected",
                format!("get_session_context returned {other:?}"),
                None,
            ))
        }
    };
    let core = context.cores.entry(key).or_default();
    core.elf_path = Some(binding.elf_path.clone());
    core.svd_path = binding.svd_path.clone();
    core.rtt_control_addr = binding
        .rtt
        .as_ref()
        .and_then(|rtt| u32::try_from(rtt.address).ok());
    match ctx
        .client
        .request(&IpcRequest::PatchSessionContext {
            session: SessionId(sid),
            context,
        })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::Ok => Ok(()),
        IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
        other => Err(ToolError::runtime(
            "unexpected",
            format!("patch_session_context returned {other:?}"),
            None,
        )),
    }
}

fn handle_symbols_load(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let key = core_key(ctx, sid, args)?;
    let existing = ctx.symbol_bindings.get(&(sid, key)).cloned();
    let elf_path = parse::opt_str(args, "elf_path");
    let svd_path = parse::opt_str(args, "svd_path");
    if elf_path.is_none() && svd_path.is_none() {
        return Err(ToolError::invalid_params(
            "probex_symbols_load requires elf_path and/or svd_path",
        ));
    }
    let (resolved_elf, resolved_svd, elf, svd, rtt) = if let Some(path) = elf_path {
        let path = validate_artifact(ctx, path, MAX_ELF_BYTES, "ELF")?;
        let image = ElfImage::load(&path).map_err(symbol_error)?;
        let rtt = image.find_rtt_control_block().map_err(symbol_error)?;
        let svd = if let Some(path) = svd_path {
            let path = validate_artifact(ctx, path, MAX_SVD_BYTES, "SVD")?;
            let device = SvdDevice::load(&path).map_err(symbol_error)?;
            (Some(path), Some(device))
        } else {
            let path = existing
                .as_ref()
                .and_then(|binding| binding.svd_path.clone());
            let device = existing.as_ref().and_then(|binding| binding.svd.clone());
            (path, device)
        };
        (path, svd.0, image, svd.1, rtt)
    } else {
        let existing = existing.ok_or_else(|| {
            ToolError::runtime(
                "symbols_not_loaded",
                "no ELF is bound to this session/core",
                Some("Call probex_symbols_load with elf_path first"),
            )
        })?;
        let (svd_path, svd) = if let Some(path) = svd_path {
            let path = validate_artifact(ctx, path, MAX_SVD_BYTES, "SVD")?;
            let device = SvdDevice::load(&path).map_err(symbol_error)?;
            (Some(path), Some(device))
        } else {
            (existing.svd_path, existing.svd)
        };
        (existing.elf_path, svd_path, existing.elf, svd, existing.rtt)
    };
    let binding = SymbolBinding {
        walk_plans: Default::default(),
        elf_path: resolved_elf.clone(),
        svd_path: resolved_svd.clone(),
        elf,
        svd,
        rtt,
    };
    const SYMBOL_SCAN_LIMIT: usize = 4096;
    let symbol_count = binding
        .elf
        .list_symbols(None, SYMBOL_SCAN_LIMIT.saturating_add(1))
        .len();
    let symbols_truncated = symbol_count > SYMBOL_SCAN_LIMIT;
    let symbol_count = symbol_count.min(SYMBOL_SCAN_LIMIT);
    let svd_summary = binding.svd.as_ref().map(SvdDevice::summary_text);
    let rtt_addr = binding.rtt.as_ref().map(|rtt| rtt.address);
    let rtt_symbol = binding.rtt.as_ref().map(|rtt| rtt.symbol.clone());
    ctx.symbol_bindings.insert((sid, key), binding.clone());
    {
        let meta = ctx.session_mut(sid)?;
        if let Some(address) = rtt_addr.and_then(|address| u32::try_from(address).ok()) {
            if matches!(meta.arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
                if let CoreKey::ArmAp(ap) = key {
                    meta.arm_rtt_control_by_ap.insert(ap, address);
                }
            } else {
                meta.rtt_control_addr = Some(address);
            }
        }
    }
    sync_context(ctx, sid, key, &binding)?;
    Ok(json!({
        "session_id": sid,
        "core": key,
        "elf_path": resolved_elf,
        "svd_path": resolved_svd,
        "symbols": symbol_count,
        "symbols_truncated": symbols_truncated,
        "next_cursor": if symbols_truncated { Some(symbol_count) } else { None },
        "svd_summary": svd_summary,
        "rtt_control_addr": rtt_addr.map(|address| format!("0x{address:08x}")),
        "rtt_symbol": rtt_symbol,
    }))
}

fn handle_symbol_inspect(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let key = core_key(ctx, sid, args)?;
    let binding = ctx
        .symbol_bindings
        .get(&(sid, key))
        .cloned()
        .ok_or_else(|| {
            ToolError::runtime(
                "symbols_not_loaded",
                "no ELF is bound to this session/core",
                Some("Call probex_symbols_load first"),
            )
        })?;
    let scalar = scalar_arg(args)?;
    let mut requests = Vec::<String>::new();
    if let Some(symbol) = parse::opt_str(args, "symbol") {
        requests.push(symbol.to_string());
    }
    if let Some(symbols) = args.get("symbols").and_then(Value::as_array) {
        for symbol in symbols {
            let symbol = symbol
                .as_str()
                .ok_or_else(|| ToolError::invalid_params("symbols must contain strings"))?;
            requests.push(symbol.to_string());
        }
    }
    if requests.is_empty() {
        return Err(ToolError::invalid_params(
            "probex_symbol_inspect requires symbol or symbols",
        ));
    }
    let (arch, clock_hz, ap) = session_target_for_core(ctx, sid, key)?;
    let non_intrusive_only = parse::opt_bool(args, "non_intrusive_only", true);
    let target_was_halted = target_halted(ctx, sid, arch, clock_hz, ap).unwrap_or(false);
    let mut values = Vec::new();
    for expression in requests {
        let location = binding
            .elf
            .resolve_variable_with_scalar(&expression, scalar)
            .map_err(symbol_error)?;
        let len = location.scalar.size() as usize;
        let bytes = read_target(ctx, sid, arch, clock_hz, ap, location.address, len)?;
        values.push(json!({
            "symbol": expression,
            "address": format!("0x{:08x}", location.address),
            "scalar": location.scalar,
            "value": location.decode(&bytes),
            "raw_hex": hex(&bytes),
            "bit_offset": location.bit_offset,
            "bit_width": location.bit_width,
        }));
    }
    Ok(json!({
        "session_id": sid,
        "core": key,
        "halted_target": false,
        "target_was_halted": target_was_halted,
        "non_intrusive_only": non_intrusive_only,
        "values": values,
    }))
}

mod diagnose;
mod peripherals;

use diagnose::handle_diagnose_fault;
#[cfg(test)]
use diagnose::{arm_profile, arm_security_state, secure_fault_regs_accessible, stack_aligned};
use peripherals::{handle_peripheral_read, handle_peripheral_write};
#[cfg(test)]
use peripherals::{read_target_width, write_target_width};

pub(super) fn refresh_symbols_after_flash(
    ctx: &mut McpContext,
    sid: u64,
    image: &std::path::Path,
) -> Result<Option<u32>, ToolError> {
    if image.extension().and_then(|ext| ext.to_str()) != Some("elf") {
        return Ok(None);
    }
    let elf = ElfImage::load(image).map_err(symbol_error)?;
    let rtt = elf.find_rtt_control_block().map_err(symbol_error)?;
    let mut refreshed = None;
    let keys: Vec<_> = ctx
        .symbol_bindings
        .keys()
        .filter(|(session, _)| *session == sid)
        .cloned()
        .collect();
    for (session, key) in keys {
        if let Some(binding) = ctx.symbol_bindings.get_mut(&(session, key)) {
            binding.elf_path = image.to_path_buf();
            binding.elf = elf.clone();
            binding.rtt = rtt.clone();
            let address = rtt.as_ref().and_then(|rtt| u32::try_from(rtt.address).ok());
            if let Some(address) = address {
                if let Some(meta) = ctx.sessions.get_mut(&sid) {
                    match key {
                        CoreKey::ArmAp(ap) => {
                            meta.arm_rtt_control_by_ap.insert(ap, address);
                        }
                        CoreKey::RiscvHart(_) => meta.rtt_control_addr = Some(address),
                    }
                }
                refreshed = Some(address);
            }
        }
    }
    Ok(refreshed)
}

pub(super) fn breakpoint_address(
    ctx: &McpContext,
    args: &Value,
    sid: u64,
) -> Result<u32, ToolError> {
    if let Some(address) = parse::opt_u32(args, "address")? {
        return Ok(address);
    }
    let key = core_key(ctx, sid, args)?;
    let binding = binding(ctx, sid, key)?;
    if let Some(symbol) = parse::opt_str(args, "symbol") {
        return binding
            .elf
            .resolve_function(symbol)
            .map_err(symbol_error)
            .and_then(|address| {
                u32::try_from(address).map_err(|_| {
                    ToolError::runtime(
                        "address_out_of_range",
                        "symbol address exceeds 32-bit target space",
                        None,
                    )
                })
            });
    }
    if let Some(source) = parse::opt_str(args, "source") {
        let (file, line) = source
            .rsplit_once(':')
            .ok_or_else(|| ToolError::invalid_params("source must use 'file:line' syntax"))?;
        let line: u32 = line
            .parse()
            .map_err(|_| ToolError::invalid_params("source line must be a positive integer"))?;
        let addresses = binding.elf.resolve_line(file, line).map_err(symbol_error)?;
        let address = addresses.into_iter().min().ok_or_else(|| {
            ToolError::runtime("symbol_not_found", "source line has no code address", None)
        })?;
        return u32::try_from(address).map_err(|_| {
            ToolError::runtime(
                "address_out_of_range",
                "source address exceeds 32-bit target space",
                None,
            )
        });
    }
    Err(ToolError::invalid_params(
        "set_bp requires address, symbol, or source=file:line",
    ))
}

fn binding(ctx: &McpContext, sid: u64, key: CoreKey) -> Result<SymbolBinding, ToolError> {
    ctx.symbol_bindings
        .get(&(sid, key))
        .cloned()
        .ok_or_else(|| {
            ToolError::runtime(
                "symbols_not_loaded",
                "no ELF/SVD is bound to this session/core",
                Some("Call probex_symbols_load first"),
            )
        })
}

fn session_target_for_core(
    ctx: &McpContext,
    sid: u64,
    key: CoreKey,
) -> Result<(TargetArch, u32, u8), ToolError> {
    let meta = ctx
        .sessions
        .get(&sid)
        .ok_or_else(|| ToolError::runtime("session_not_found", "session is not open", None))?;
    let ap = match key {
        CoreKey::ArmAp(ap) => ap,
        CoreKey::RiscvHart(_) => meta.arm_ap,
    };
    Ok((meta.arch, meta.clock_hz, ap))
}

fn target_halted(
    ctx: &mut McpContext,
    sid: u64,
    arch: TargetArch,
    clock_hz: u32,
    ap: u8,
) -> Result<bool, ToolError> {
    match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => ctx
            .client
            .arm_core_status(SessionId(sid), clock_hz, ap)
            .map(|status| status.halted)
            .map_err(ToolError::from_client),
        TargetArch::Riscv => match ctx
            .client
            .request(&IpcRequest::GetState {
                session: SessionId(sid),
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::State { state } => Ok(matches!(state, probex_proto::TargetState::Halted)),
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            _ => Ok(false),
        },
        TargetArch::RawTap => Ok(false),
    }
}

fn read_target(
    ctx: &mut McpContext,
    sid: u64,
    arch: TargetArch,
    clock_hz: u32,
    ap: u8,
    address: u64,
    len: usize,
) -> Result<Vec<u8>, ToolError> {
    let address32 = u32::try_from(address).map_err(|_| {
        ToolError::runtime(
            "address_out_of_range",
            "target memory address exceeds 32-bit space",
            None,
        )
    })?;
    match arch {
        TargetArch::Riscv => match ctx
            .client
            .request(&IpcRequest::ReadMemoryVia {
                session: SessionId(sid),
                addr: address32,
                len: len as u32,
                method: probex_proto::MemoryReadMethod::Sba,
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::Data { data } => Ok(data),
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            let words = len.div_ceil(4) as u32;
            let mut data = ctx
                .client
                .arm_mem_read(SessionId(sid), clock_hz, ap, address32, words)
                .map_err(ToolError::from_client)?;
            data.truncate(len);
            Ok(data)
        }
        TargetArch::RawTap => Err(ToolError::runtime(
            "unsupported_arch",
            "memory reads require a debug session",
            None,
        )),
    }
}

fn write_target(
    ctx: &mut McpContext,
    sid: u64,
    arch: TargetArch,
    clock_hz: u32,
    ap: u8,
    address: u64,
    data: &[u8],
) -> Result<(), ToolError> {
    let address32 = u32::try_from(address).map_err(|_| {
        ToolError::runtime(
            "address_out_of_range",
            "target memory address exceeds 32-bit space",
            None,
        )
    })?;
    match arch {
        TargetArch::Riscv => match ctx
            .client
            .request_with_bulk(
                &IpcRequest::WriteMemoryVia {
                    session: SessionId(sid),
                    addr: address32,
                    len: data.len() as u32,
                    method: probex_proto::MemoryReadMethod::Sba,
                },
                data,
            )
            .map_err(ToolError::from_client)?
        {
            IpcResponse::Ok => Ok(()),
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        TargetArch::ArmSwd | TargetArch::ArmJtag => ctx
            .client
            .arm_mem_write(SessionId(sid), clock_hz, ap, address32, data.to_vec())
            .map_err(ToolError::from_client),
        TargetArch::RawTap => Err(ToolError::runtime(
            "unsupported_arch",
            "memory writes require a debug session",
            None,
        )),
    }
}

fn little_u32(bytes: &[u8]) -> Result<u32, ToolError> {
    let mut raw = [0u8; 4];
    if bytes.len() > raw.len() {
        return Err(ToolError::runtime(
            "unsupported_width",
            "register data exceeds 32 bits",
            None,
        ));
    }
    raw[..bytes.len()].copy_from_slice(bytes);
    Ok(u32::from_le_bytes(raw))
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 0xf) as usize] as char);
    }
    text
}

pub(super) fn symbol_error(error: probex_symbols::SymbolError) -> ToolError {
    ToolError::runtime(
        "symbol_error",
        error.to_string(),
        Some("Verify the ELF/SVD matches the selected target and core"),
    )
}

#[cfg(test)]
mod tests;
