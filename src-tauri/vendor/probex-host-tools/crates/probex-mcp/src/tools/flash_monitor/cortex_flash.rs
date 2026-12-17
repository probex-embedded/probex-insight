// SPDX-License-Identifier: BSD-3-Clause

//! Cortex-M DFP/FLM flash planning, chunked upload, and post-flash RTT capture.

use probex_proto::{FlashOutcome, FlashPlan, FlashSegment, IpcRequest, IpcResponse, SessionId};
use serde_json::{json, Value};

use super::reset_and_run_after_flash;
use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{paths, semantic, ToolError};

#[allow(clippy::too_many_arguments, deprecated)]
pub(super) fn handle_cortex_flash(
    ctx: &mut McpContext,
    sid: u64,
    probe: &str,
    session_clock: u32,
    session_ap: u8,
    arch: TargetArch,
    transport: probex_proto::TransportType,
    args: &Value,
) -> Result<Value, ToolError> {
    let image_path = parse::req_str(args, "file_path")?;
    let image_path = paths::validate_artifact(ctx, image_path, 64 * 1024 * 1024, "Cortex-M image")?;
    let pack_path = parse::opt_str(args, "dfp")
        .map(|path| paths::validate_artifact(ctx, path, 512 * 1024 * 1024, "DFP pack"))
        .transpose()?;
    let part = parse::req_str(args, "device")?;
    let profile = probex_cortex::profile::Profile::load(
        part,
        parse::opt_str(args, "vendor"),
        parse::opt_str(args, "processor"),
        pack_path.as_deref(),
    )
    .map_err(|error| ToolError::invalid_params(format!("Cortex-M profile: {error}")))?;
    let link = match arch {
        TargetArch::ArmJtag => probex_cortex::programmer::ArmLink::Jtag {
            bypass_ir_bits: parse::opt_u8(args, "bypass_ir_bits")?.unwrap_or(0),
        },
        _ => probex_cortex::programmer::ArmLink::Swd,
    };
    let clock_hz = parse::opt_u32(args, "clock_hz")?.unwrap_or(session_clock);
    let mut settings = profile
        .settings(
            probe.into(),
            clock_hz,
            link,
            Some(parse::opt_u8(args, "ap")?.unwrap_or(session_ap)),
            None,
        )
        .map_err(ToolError::invalid_params)?;
    if !matches!(transport, probex_proto::TransportType::Jtag4Wire) {
        settings.link = probex_cortex::programmer::ArmLink::Swd;
    }
    let address = parse::opt_u32(args, "address")?;
    let bank = parse::opt_u32(args, "flash_base")?;
    let (plan, payloads) = build_cortex_plan(&profile, &image_path, settings, address, bank)?;
    if ctx.client.is_daemon() {
        return daemon_cortex_flash(ctx, sid, plan, payloads, &image_path, part, args);
    }
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let watcher = {
        let cancel = cancel.clone();
        let done = done.clone();
        let requests = ctx.cancel_requests.clone();
        let request_id = ctx.active_request_id.clone();
        std::thread::spawn(move || {
            while !done.load(std::sync::atomic::Ordering::Acquire) {
                if requests.lock().unwrap().contains(&request_id) {
                    cancel.store(true, std::sync::atomic::Ordering::Release);
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        })
    };
    let result = ctx
        .client
        .execute_cortex_plan(SessionId(sid), plan, payloads, cancel)
        .map_err(ToolError::from_client);
    done.store(true, std::sync::atomic::Ordering::Release);
    let _ = watcher.join();
    result?;
    let reset_and_run = parse::opt_bool(args, "reset_and_run", false);
    if reset_and_run {
        reset_and_run_after_flash(ctx, sid, TargetArch::ArmSwd)?;
    }
    let refreshed_rtt = semantic::refresh_symbols_after_flash(ctx, sid, &image_path)?;
    let captured_rtt = capture_rtt_after_flash(ctx, sid, refreshed_rtt, args)?;
    Ok(json!({
        "programmed": true,
        "device": part,
        "image": image_path,
        "rtt_control_addr": refreshed_rtt.map(|address| format!("0x{address:08x}")),
        "captured_rtt": captured_rtt.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()),
        "reset_and_run": reset_and_run,
    }))
}

fn capture_rtt_after_flash(
    ctx: &mut McpContext,
    sid: u64,
    control_addr: Option<u32>,
    args: &Value,
) -> Result<Option<Vec<u8>>, ToolError> {
    let Some(control_addr) = control_addr else {
        return Ok(None);
    };
    let Some(ms) = parse::opt_u64(args, "capture_rtt_ms")?.filter(|ms| *ms > 0) else {
        return Ok(None);
    };
    let (clock_hz, ap) = {
        let meta = ctx.session_mut(sid)?;
        (meta.clock_hz, meta.arm_ap)
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms.min(10_000));
    let mut captured = Vec::new();
    while std::time::Instant::now() < deadline {
        let reply = ctx
            .client
            .arm_rtt_read(SessionId(sid), clock_hz, ap, control_addr, 0, u16::MAX)
            .map_err(ToolError::from_client)?;
        if reply.data.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        } else {
            captured.extend_from_slice(&reply.data);
        }
    }
    Ok(Some(captured))
}

fn build_cortex_plan(
    profile: &probex_cortex::profile::Profile,
    image_path: &std::path::Path,
    mut settings: probex_cortex::programmer::Settings,
    address: Option<u32>,
    bank: Option<u32>,
) -> Result<(FlashPlan, Vec<Vec<u8>>), ToolError> {
    use probex_proto::{CortexFlashLink, CortexFlashSettings};

    let method = profile
        .flash_method(&mut settings, bank)
        .map_err(ToolError::invalid_params)?;
    let default_base = match &method {
        probex_cortex::programmer::FlashMethod::Flm(_, bank) => bank.start,
        probex_cortex::programmer::FlashMethod::Sequence(region) => region.region.start,
    };
    let image = probex_cortex::image::load(image_path, address.unwrap_or(default_base), 0)
        .map_err(|error| ToolError::invalid_params(format!("Cortex-M image: {error}")))?;
    if image.is_empty() {
        return Err(ToolError::invalid_params("Cortex-M image cannot be empty"));
    }
    let segments: Vec<_> = image
        .iter()
        .map(|segment| FlashSegment {
            address: u64::from(segment.region.start),
            length: segment.region.size as u64,
            erase: true,
        })
        .collect();
    let payloads: Vec<Vec<u8>> = image.into_iter().map(|segment| segment.bytes).collect();
    let link = match settings.link {
        probex_cortex::programmer::ArmLink::Swd => CortexFlashLink::Swd,
        probex_cortex::programmer::ArmLink::Jtag { .. } => CortexFlashLink::Jtag,
    };
    let proto_settings = CortexFlashSettings {
        clock_hz: settings.clock_hz,
        cpu_hz: settings.cpu_hz,
        ap: settings.ap,
        ram: settings.ram.map(|range| probex_proto::AddressRange {
            start: u64::from(range.start),
            end: range.end(),
        }),
        stack_bytes: settings.stack_bytes,
        link,
        bypass_ir_bits: match settings.link {
            probex_cortex::programmer::ArmLink::Jtag { bypass_ir_bits } => bypass_ir_bits,
            probex_cortex::programmer::ArmLink::Swd => 0,
        },
    };
    let plan = match method {
        probex_cortex::programmer::FlashMethod::Flm(loader, bank) => FlashPlan::CortexLoader {
            loader: serde_json::to_value(loader).unwrap_or_default(),
            bank: serde_json::to_value(bank).unwrap_or_default(),
            settings: proto_settings,
            segments,
        },
        probex_cortex::programmer::FlashMethod::Sequence(region) => {
            let script = settings.script.as_ref().ok_or_else(|| {
                ToolError::runtime(
                    "invalid_params",
                    "DFP sequence flashing requires an initialization script",
                    None,
                )
            })?;
            let algorithms = settings
                .dfp_inputs
                .algorithms
                .iter()
                .map(|(name, loader)| {
                    (
                        name.clone(),
                        serde_json::to_value(loader).unwrap_or_default(),
                    )
                })
                .collect();
            FlashPlan::CortexSequence {
                script_source: script.source.clone(),
                dfp_flash: serde_json::to_value(region).unwrap_or_default(),
                algorithms,
                settings: proto_settings,
                segments,
            }
        }
    };
    Ok((plan, payloads))
}

fn daemon_cortex_flash(
    ctx: &mut McpContext,
    sid: u64,
    plan: FlashPlan,
    payloads: Vec<Vec<u8>>,
    image_path: &std::path::Path,
    part: &str,
    args: &Value,
) -> Result<Value, ToolError> {
    use sha2::{Digest, Sha256};

    let total = payloads.iter().map(Vec::len).sum::<usize>() as u64;
    let sha = {
        let mut digest = Sha256::new();
        for payload in &payloads {
            digest.update(payload);
        }
        format!("{:x}", digest.finalize())
    };
    let (tx_id, max_chunk) = match ctx
        .client
        .request(&IpcRequest::BeginFlashUpload {
            session: SessionId(sid),
            plan,
            total_bytes: total,
            sha256: sha,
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
        other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
    };
    for (segment_idx, payload) in payloads.iter().enumerate() {
        for (chunk_index, chunk) in payload.chunks(max_chunk).enumerate() {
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
            let offset = (chunk_index * max_chunk) as u64;
            match ctx
                .client
                .request_with_bulk(
                    &IpcRequest::UploadFlashChunk {
                        tx_id,
                        segment_idx: segment_idx as u32,
                        offset,
                        len: chunk.len() as u32,
                    },
                    chunk,
                )
                .map_err(ToolError::from_client)?
            {
                IpcResponse::FlashUploadAccepted { .. } => {}
                IpcResponse::Error { error } => return Err(ToolError::from_daemon(error)),
                other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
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
        other => return Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
    };
    match outcome {
        FlashOutcome::Completed {
            bytes_written,
            verified,
            ..
        } => {
            let reset_and_run = parse::opt_bool(args, "reset_and_run", false);
            if reset_and_run {
                reset_and_run_after_flash(ctx, sid, TargetArch::ArmSwd)?;
            }
            let refreshed_rtt = semantic::refresh_symbols_after_flash(ctx, sid, image_path)?;
            let captured = capture_rtt_after_flash(ctx, sid, refreshed_rtt, args)?;
            Ok(json!({
                "programmed": true,
                "device": part,
                "image": image_path,
                "programmed_bytes": bytes_written,
                "verified": verified,
                "transaction": "committed",
                "rtt_control_addr": refreshed_rtt.map(|address| format!("0x{address:08x}")),
                "captured_rtt": captured.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()),
                "reset_and_run": reset_and_run,
            }))
        }
        FlashOutcome::AbortedDirty { reason, .. } => Err(ToolError::runtime(
            "flash_aborted_dirty",
            format!("Cortex-M flash aborted dirty: {reason}"),
            None,
        )),
        FlashOutcome::CancelledBeforeCommit { .. } => Err(ToolError::runtime(
            "cancelled",
            "flash cancelled before commit",
            None,
        )),
        FlashOutcome::Failed { reason, .. } => {
            Err(ToolError::runtime("flash_failed", reason, None))
        }
    }
}
