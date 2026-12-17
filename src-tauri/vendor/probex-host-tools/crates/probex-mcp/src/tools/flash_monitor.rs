// SPDX-License-Identifier: BSD-3-Clause

//! High-speed HPMicro flashloader, SEGGER RTT (RISC-V & ARM), firmware-timed
//! periodic region dumps (`0x2D` / ARM `0x07`), and SRAM bandwidth benchmarks.

use probex_proto::{FlashOutcome, FlashPlan, FlashSegment, IpcRequest, IpcResponse, SessionId};
use serde_json::{json, Value};

use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{session_id_arg, ToolAnnotations, ToolError, ToolSpec};

#[cfg(feature = "cortex-m")]
mod cortex_flash;
mod periodic;
mod rtt;

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "probex_flash",
            description: "Flash operations on HPMicro/WCH RISC-V or Cortex-M DFP targets (geometry, read, verify, erase, program).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["geometry", "sfdp", "read", "checksums", "verify_blank", "erase_range", "erase_chip", "program", "configure_manifest"],
                        "default": "geometry"
                    },
                    "session_id": { "type": "integer" },
                    "address": { "type": ["integer", "string"], "default": "0x80000000" },
                    "length": { "type": ["integer", "string"] },
                    "board": { "type": "string", "description": "Board/WCH profile (e.g. ch32v407vet6)" },
                    "manifest": { "type": "string" },
                    "verify": { "type": "boolean", "default": true },
                    "erase": { "type": "boolean", "default": true },
                    "preserve_running": { "type": "boolean", "default": false },
                    "confirm": { "type": "boolean", "description": "Required true for erase_chip" },
                    "data_hex": { "type": "string" },
                    "data_base64": { "type": "string" },
                    "file_path": { "type": "string" },
                    "output_file": { "type": "string" },
                    "device": { "type": "string", "description": "Cortex-M DFP device name" },
                    "vendor": { "type": "string" },
                    "processor": { "type": "string" },
                    "dfp": { "type": "string", "description": "CMSIS DFP pack path" },
                    "flash_base": { "type": ["integer", "string"] },
                    "bypass_ir_bits": { "type": "integer", "minimum": 0, "maximum": 255, "default": 0 },
                    "reset_and_run": { "type": "boolean", "default": false },
                    "capture_rtt_ms": { "type": "integer", "minimum": 0, "maximum": 10000, "default": 0 }
                }
            }),
            annotations: ToolAnnotations::control(true, false),
        },
        ToolSpec {
            name: "probex_rtt",
            description: "SEGGER RTT for RISC-V (SBA) and ARM (MEM-AP): scan control block, list channels, read/write, and wait_for_pattern.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["scan", "channels", "read", "write", "wait_for_pattern"],
                        "default": "read"
                    },
                    "session_id": { "type": "integer" },
                    "start": { "type": ["integer", "string"] },
                    "length": { "type": ["integer", "string"] },
                    "control_addr": { "type": ["integer", "string"] },
                    "channel": { "type": "integer", "default": 0 },
                    "hart": { "type": "integer" },
                    "ap": { "type": "integer" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 32768, "default": 8192 },
                    "pattern": { "type": "string" },
                    "regex": { "type": "boolean", "default": false },
                    "timeout_ms": { "type": "integer", "minimum": 1, "maximum": 60000, "default": 5000 },
                    "text": { "type": "string" },
                    "data_hex": { "type": "string" },
                    "data_base64": { "type": "string" },
                    "file_path": { "type": "string" },
                    "format": { "type": "string", "enum": ["utf8", "hex", "base64", "both"], "default": "both" },
                    "output_file": { "type": "string" }
                }
            }),
            annotations: ToolAnnotations::control(false, false),
        },
        ToolSpec {
            name: "probex_periodic_dump",
            description: "Firmware-timed multi-region sampling (RISC-V 0x2D, ARM 0x07/0x0F). Supports strict cadence and CSV/JSONL export.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "regions": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": probex_core::MAX_SAMPLE_REGIONS,
                        "items": {
                            "type": "object",
                            "properties": {
                                "address": { "type": ["integer", "string"] },
                                "length": { "type": "integer" },
                                "access_size": { "type": "integer", "enum": [1, 2, 4, 8], "default": 4 }
                            },
                            "required": ["address", "length"]
                        }
                    },
                    "period_us": { "type": "integer", "default": 1000, "description": "Interval us (0=free-running)" },
                    "sample_count": { "type": "integer", "default": 64 },
                    "samples_per_frame": { "type": "integer", "default": 0 },
                    "strict": { "type": "boolean", "default": false },
                    "ap": { "type": "integer" },
                    "decode": { "type": "string", "enum": ["u32_le", "i32_le", "f32_le", "hex"], "default": "u32_le" },
                    "preview_limit": { "type": "integer", "default": 32 },
                    "output_file": { "type": "string", "description": "Optional .csv or .jsonl path" }
                },
                "required": ["regions"]
            }),
            annotations: ToolAnnotations::read_only(),
        },
        ToolSpec {
            name: "probex_ram_speed_test",
            description: "Benchmark read/write speed on scratch RAM and restore original contents.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "session_id": { "type": "integer" },
                    "address": { "type": ["integer", "string"] },
                    "length": { "type": ["integer", "string"], "default": 4096 },
                    "path": { "type": "string", "enum": ["auto", "sba", "progbuf", "abstract"], "default": "auto" },
                    "runs": { "type": "integer", "default": 16 }
                },
                "required": ["address"]
            }),
            annotations: ToolAnnotations::control(false, true),
        },
    ]
}

pub fn handle(ctx: &mut McpContext, name: &str, args: &Value) -> Result<Option<Value>, ToolError> {
    match name {
        "probex_flash" => handle_flash(ctx, args).map(Some),
        "probex_rtt" => rtt::handle_rtt(ctx, args).map(Some),
        "probex_periodic_dump" => periodic::handle_periodic_dump(ctx, args).map(Some),
        "probex_ram_speed_test" => periodic::handle_ram_speed(ctx, args).map(Some),
        _ => Ok(None),
    }
}

pub(super) fn reset_and_run_after_flash(
    ctx: &mut McpContext,
    sid: u64,
    arch: TargetArch,
) -> Result<(), ToolError> {
    match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            ctx.client
                .arm_nreset(SessionId(sid), probex_core::ArmNresetOp::Assert)
                .map_err(ToolError::from_client)?;
            std::thread::sleep(std::time::Duration::from_millis(20));
            ctx.client
                .arm_nreset(SessionId(sid), probex_core::ArmNresetOp::Release)
                .map_err(ToolError::from_client)?;
        }
        TargetArch::Riscv => {
            let request = probex_proto::ResetRequest {
                kind: probex_proto::ResetKind::Ndm,
                halt: false,
                delay: probex_proto::ResetDelay {
                    min_ms: 0,
                    default_ms: 10,
                    max_ms: 100,
                },
                writes: Vec::new(),
                gpcr: None,
            };
            match ctx
                .client
                .request(&IpcRequest::Reset {
                    session: SessionId(sid),
                    request,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::ResetOutcome { .. } | IpcResponse::Ok => {}
                IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                other => {
                    return Err(ToolError::runtime(
                        "unexpected",
                        format!("reset returned {other:?}"),
                        None,
                    ))
                }
            }
        }
        TargetArch::RawTap => {
            return Err(ToolError::runtime(
                "wrong_mode",
                "reset-and-run requires a debug session",
                None,
            ))
        }
    }
    Ok(())
}

fn handle_flash(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("geometry");
    #[allow(unused_variables)]
    let (default_board, arch, session_probe, session_clock, session_ap, session_transport) = {
        let meta = ctx.session_mut(sid)?;
        (
            meta.board.clone(),
            meta.arch,
            meta.probe.clone(),
            meta.clock_hz,
            meta.arm_ap,
            meta.transport,
        )
    };
    let board = parse::opt_str(args, "board")
        .map(str::to_string)
        .or(default_board);
    if matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) && action == "program" {
        #[cfg(feature = "cortex-m")]
        {
            return cortex_flash::handle_cortex_flash(
                ctx,
                sid,
                &session_probe,
                session_clock,
                session_ap,
                arch,
                session_transport,
                args,
            );
        }
        #[cfg(not(feature = "cortex-m"))]
        {
            return Err(ToolError::runtime(
                "feature_disabled",
                "Cortex-M flashing requires the cortex-m feature",
                Some("Rebuild probex-mcp with --features cortex-m or cortex-m-bundled"),
            ));
        }
    }

    match action {
        "geometry" => {
            let preserve = parse::opt_bool(args, "preserve_running", false);
            let req = if preserve {
                IpcRequest::FlashGeometryPreserveRunState {
                    session: session_id,
                }
            } else {
                IpcRequest::FlashGeometry {
                    session: session_id,
                }
            };
            match ctx.client.request(&req).map_err(ToolError::from_client)? {
                IpcResponse::Geometry { geometry } => Ok(json!({ "geometry": geometry })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "sfdp" => match ctx
            .client
            .request(&IpcRequest::FlashSfdp {
                session: session_id,
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::FlashSfdp { data } => Ok(json!({ "sfdp": data })),
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        "read" => {
            let addr = parse::opt_u32(args, "address")?.unwrap_or(0x8000_0000);
            let len = parse::req_u32(args, "length")?;
            let data = match ctx
                .client
                .request(&IpcRequest::FlashRead {
                    session: session_id,
                    addr,
                    len,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Data { data } => data,
                IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            };
            if let Some(out) = parse::opt_str(args, "output_file") {
                let path = super::semantic::validate_output_path(ctx, out)?;
                std::fs::write(&path, &data).map_err(|e| {
                    ToolError::runtime(
                        "io_error",
                        format!("failed to write '{}': {e}", path.display()),
                        None,
                    )
                })?;
                return Ok(json!({
                    "address": format!("0x{addr:08x}"),
                    "bytes_written": data.len(),
                    "output_file": path,
                }));
            }
            Ok(json!({
                "address": format!("0x{addr:08x}"),
                "length": data.len(),
                "hexdump": parse::format_hexdump(u64::from(addr), &data, 64),
            }))
        }
        "checksums" => {
            let addr = parse::opt_u32(args, "address")?.unwrap_or(0x8000_0000);
            let len = parse::req_u32(args, "length")?;
            match ctx
                .client
                .request(&IpcRequest::FlashChecksums {
                    session: session_id,
                    addr,
                    len,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::FlashChecksums { checksums } => Ok(json!({
                    "address": format!("0x{addr:08x}"),
                    "length": len,
                    "crc32s": checksums.map(|v| v.into_iter().map(|c| format!("0x{c:08x}")).collect::<Vec<_>>()),
                })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "verify_blank" => {
            let addr = parse::opt_u32(args, "address")?.unwrap_or(0x8000_0000);
            let len = parse::req_u32(args, "length")?;
            match ctx
                .client
                .request(&IpcRequest::FlashVerifyBlank {
                    session: session_id,
                    addr,
                    len,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::FlashBlank { blank } => Ok(json!({
                    "address": format!("0x{addr:08x}"),
                    "length": len,
                    "blank": blank,
                })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "erase_range" => {
            let addr = parse::opt_u32(args, "address")?.unwrap_or(0x8000_0000);
            let len = parse::req_u32(args, "length")?;
            configure_flash_for_range(
                ctx,
                session_id,
                board.as_deref(),
                u64::from(addr),
                len as usize,
            )?;
            match ctx
                .client
                .request(&IpcRequest::FlashEraseRange {
                    session: session_id,
                    addr,
                    len,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Ok => {
                    Ok(json!({ "erased": true, "address": format!("0x{addr:08x}"), "length": len }))
                }
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "erase_chip" => {
            if !parse::opt_bool(args, "confirm", false) {
                return Err(ToolError::invalid_params(
                    "erase_chip erases the entire flash; pass confirm=true to proceed",
                ));
            }
            if !ctx.policy.allow_erase_chip {
                let target = probex_proto::ApprovalTarget::EraseChip {
                    session: session_id,
                };
                if ctx.client.is_daemon() {
                    ctx.request_daemon_approval(target)?;
                } else if !ctx.request_foreground_approval(&target, 30_000) {
                    return Err(ToolError::runtime(
                        "policy_denied",
                        "erase_chip has no foreground approver",
                        Some("Start probex-desktop/probexd for Human approval, or pass --allow-erase-chip"),
                    ));
                }
            }
            if let Some(ref b) = board {
                configure_flash_for_range(ctx, session_id, Some(b), 0x8000_0000, 4096)?;
            }
            match ctx
                .client
                .request(&IpcRequest::FlashEraseChip {
                    session: session_id,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Ok => Ok(json!({ "chip_erased": true })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "configure_manifest" => {
            let manifest = parse::req_str(args, "manifest")?.to_string();
            match ctx
                .client
                .request(&IpcRequest::ConfigureFlash {
                    session: session_id,
                    manifest,
                })
                .map_err(ToolError::from_client)?
            {
                IpcResponse::Ok => Ok(json!({ "configured": true })),
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        "program" => {
            let base = parse::opt_u64(args, "address")?.unwrap_or(0x8000_0000);
            let verify = parse::opt_bool(args, "verify", true);
            let erase = parse::opt_bool(args, "erase", true);
            let image = load_payload_checked(ctx, args)?;
            if image.is_empty() {
                return Err(ToolError::invalid_params("flash image cannot be empty"));
            }
            let canonical_file = parse::opt_str(args, "file_path")
                .map(|path| {
                    super::paths::validate_artifact(ctx, path, 64 * 1024 * 1024, "flash image")
                })
                .transpose()?;
            let wch = probex_targets::Boards::bundled()
                .wch_program(
                    board.as_deref().unwrap_or_default(),
                    session_transport,
                    base,
                    image.len(),
                )
                .map_err(ToolError::invalid_params)?;
            let base = if let Some((profile, address)) = wch {
                configure_manifest(ctx, session_id, profile.manifest_reference().to_owned())?;
                address
            } else {
                configure_flash_for_range(ctx, session_id, board.as_deref(), base, image.len())?;
                base
            };
            if ctx.client.is_daemon() {
                return flash_daemon_transaction(
                    ctx,
                    sid,
                    session_id,
                    board.as_deref(),
                    wch.map(|(profile, _)| profile.name()),
                    base,
                    erase,
                    &image,
                    args,
                    canonical_file.as_deref(),
                );
            }
            match ctx
                .client
                .request_with_bulk(
                    &IpcRequest::Flash {
                        session: session_id,
                        image_len: image.len() as u32,
                        base_addr: base,
                        verify,
                        erase,
                        progress: false,
                    },
                    &image,
                )
                .map_err(ToolError::from_client)?
            {
                IpcResponse::FlashResult {
                    verify_report,
                    timings,
                } => {
                    if wch.is_some()
                        && verify
                        && verify_report.as_ref().is_none_or(|r| {
                            r.total_bytes != image.len() || !r.mismatches.is_empty()
                        })
                    {
                        return Err(ToolError::runtime(
                            "verify_failed",
                            "WCH flash verification failed or incomplete",
                            None,
                        ));
                    }
                    let reset_and_run = parse::opt_bool(args, "reset_and_run", false);
                    if reset_and_run {
                        reset_and_run_after_flash(ctx, sid, TargetArch::Riscv)?;
                    }
                    let refreshed_rtt = canonical_file
                        .as_deref()
                        .map(|path| super::semantic::refresh_symbols_after_flash(ctx, sid, path))
                        .transpose()?
                        .flatten();
                    Ok(json!({
                        "programmed_bytes": image.len(),
                        "base_addr": format!("0x{base:08x}"),
                        "verify": verify,
                        "verify_report": verify_report,
                        "timings": timings,
                        "rtt_control_addr": refreshed_rtt.map(|address| format!("0x{address:08x}")),
                        "reset_and_run": reset_and_run,
                    }))
                }
                IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
                other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
            }
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown flash action '{other}'"
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
fn flash_daemon_transaction(
    ctx: &mut McpContext,
    sid: u64,
    session: SessionId,
    board: Option<&str>,
    wch_part: Option<&str>,
    base: u64,
    erase: bool,
    image: &[u8],
    args: &Value,
    canonical_file: Option<&std::path::Path>,
) -> Result<Value, ToolError> {
    use sha2::{Digest, Sha256};

    let segments = vec![FlashSegment {
        address: base,
        length: image.len() as u64,
        erase,
    }];
    let plan = if let Some(part) = wch_part {
        FlashPlan::RiscvCodeFlash {
            part: part.into(),
            segments,
        }
    } else {
        let manifest = board
            .and_then(|name| probex_targets::xpi::bank_for_range(name, base, image.len()).ok())
            .and_then(|bank| bank.config.manifest(board.unwrap_or_default()).ok())
            .unwrap_or_else(|| "{}".into());
        FlashPlan::RiscvXpi { manifest, segments }
    };
    let sha256 = format!("{:x}", Sha256::digest(image));
    let (tx_id, max_chunk) = match ctx
        .client
        .request(&IpcRequest::BeginFlashUpload {
            session,
            plan,
            total_bytes: image.len() as u64,
            sha256,
        })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::FlashUploadStarted {
            tx_id,
            max_chunk_bytes,
            ..
        } => (
            tx_id,
            usize::try_from(max_chunk_bytes)
                .unwrap_or(4 * 1024 * 1024)
                .max(1),
        ),
        IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
        other => {
            return Err(ToolError::runtime(
                "unexpected",
                format!("begin_flash_upload returned {other:?}"),
                None,
            ))
        }
    };
    for (offset, chunk) in image.chunks(max_chunk).enumerate() {
        if ctx
            .cancel_requests
            .lock()
            .unwrap()
            .contains(&ctx.active_request_id)
        {
            return Err(ToolError::runtime(
                "cancelled",
                "MCP request cancelled",
                None,
            ));
        }
        let offset = offset
            .checked_mul(max_chunk)
            .and_then(|value| u64::try_from(value).ok())
            .ok_or_else(|| ToolError::runtime("invalid_params", "flash offset overflow", None))?;
        match ctx
            .client
            .request_with_bulk(
                &IpcRequest::UploadFlashChunk {
                    tx_id,
                    segment_idx: 0,
                    offset,
                    len: chunk.len() as u32,
                },
                chunk,
            )
            .map_err(ToolError::from_client)?
        {
            IpcResponse::FlashUploadAccepted { .. } => {}
            IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
            other => {
                return Err(ToolError::runtime(
                    "unexpected",
                    format!("upload_flash_chunk returned {other:?}"),
                    None,
                ))
            }
        }
    }
    let outcome = match ctx
        .client
        .request(&IpcRequest::CommitFlashTransaction { tx_id })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::FlashOutcome { outcome } => outcome,
        IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
        other => {
            return Err(ToolError::runtime(
                "unexpected",
                format!("commit_flash_transaction returned {other:?}"),
                None,
            ))
        }
    };
    match outcome {
        FlashOutcome::Completed {
            bytes_written,
            verified,
            ..
        } => {
            let reset_and_run = parse::opt_bool(args, "reset_and_run", false);
            if reset_and_run {
                reset_and_run_after_flash(ctx, sid, TargetArch::Riscv)?;
            }
            let refreshed_rtt = canonical_file
                .map(|path| super::semantic::refresh_symbols_after_flash(ctx, sid, path))
                .transpose()?
                .flatten();
            Ok(json!({
                "programmed_bytes": bytes_written,
                "base_addr": format!("0x{base:08x}"),
                "verified": verified,
                "transaction": "committed",
                "rtt_control_addr": refreshed_rtt.map(|address| format!("0x{address:08x}")),
                "reset_and_run": reset_and_run,
            }))
        }
        FlashOutcome::AbortedDirty {
            tx_id,
            programmed_ranges,
            reason,
            ..
        } => Err(ToolError::runtime(
            "cancelled",
            format!("flash transaction {tx_id} aborted dirty: {reason}"),
            Some(&format!("programmed ranges: {programmed_ranges:?}")),
        )),
        FlashOutcome::CancelledBeforeCommit {
            tx_id,
            uploaded_bytes,
        } => Err(ToolError::runtime(
            "cancelled",
            format!(
                "flash transaction {tx_id} cancelled before commit after {uploaded_bytes} bytes"
            ),
            None,
        )),
        FlashOutcome::Failed {
            reason,
            target_dirty,
            ..
        } => Err(ToolError::runtime(
            "flash_failed",
            format!("flash transaction failed (dirty={target_dirty}): {reason}"),
            None,
        )),
    }
}

fn load_payload_checked(ctx: &McpContext, args: &Value) -> Result<Vec<u8>, ToolError> {
    super::paths::load_payload_bytes(ctx, args, 64 * 1024 * 1024, "flash image")
}

fn configure_flash_for_range(
    ctx: &mut McpContext,
    session_id: SessionId,
    board: Option<&str>,
    base: u64,
    len: usize,
) -> Result<(), ToolError> {
    let Some(board_name) = board else {
        return Ok(());
    };
    let bank = probex_targets::xpi::bank_for_range(board_name, base, len)
        .map_err(|e| ToolError::invalid_params(format!("flash bank lookup failed: {e}")))?;
    let manifest = bank
        .config
        .manifest(board_name)
        .map_err(|e| ToolError::invalid_params(format!("flash manifest lookup failed: {e}")))?;
    configure_manifest(ctx, session_id, manifest)
}

fn configure_manifest(
    ctx: &mut McpContext,
    session_id: SessionId,
    manifest: String,
) -> Result<(), ToolError> {
    match ctx
        .client
        .request(&IpcRequest::ConfigureFlash {
            session: session_id,
            manifest,
        })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::Ok => Ok(()),
        IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
        other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
    }
}
