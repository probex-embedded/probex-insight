// SPDX-License-Identifier: BSD-3-Clause

//! SEGGER RTT scan/channels/read/write and pattern-wait handler for RISC-V & ARM.

use probex_proto::{IpcRequest, IpcResponse, SessionId};
use serde_json::{json, Value};

use crate::parse;
use crate::state::{McpContext, McpRequestId, TargetArch};
use crate::tools::{paths, session_id_arg, ToolError};

pub(super) fn handle_rtt(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let action = parse::opt_str(args, "action").unwrap_or("read");
    let channel = parse::opt_u8(args, "channel")?.unwrap_or(0);
    let hart = parse::opt_u32(args, "hart")?;
    let explicit_cb = parse::opt_u32(args, "control_addr")?;
    let limit = parse::opt_u32(args, "limit")?.unwrap_or(8192);
    if !(1..=32768).contains(&limit) {
        return Err(ToolError::invalid_params(
            "RTT limit must be in 1..=32768 bytes",
        ));
    }

    let (arch, clock_hz, ap, cached_cb) = {
        let m = ctx.session_mut(sid)?;
        let ap = parse::opt_u8(args, "ap")?.unwrap_or(m.arm_ap);
        (m.arch, m.clock_hz, ap, m.rtt_control_for_ap(ap))
    };

    if matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
        let control_addr = || {
            explicit_cb.or(cached_cb).ok_or_else(|| {
                ToolError::runtime(
                    "rtt_not_scanned",
                    format!("No ARM RTT control block cached for AP {ap}"),
                    Some("Pass control_addr or run probex_rtt action='scan' for the selected AP"),
                )
            })
        };
        return match action {
            "scan" => {
                let start = parse::opt_u32(args, "start")?.unwrap_or(0x2000_0000);
                let length = parse::opt_u32(args, "length")?.unwrap_or(64 * 1024);
                let found = ctx
                    .client
                    .arm_rtt_scan(session_id, clock_hz, ap, start, length)
                    .map_err(ToolError::from_client)?;
                let cache = &mut ctx.session_mut(sid)?.arm_rtt_control_by_ap;
                match found {
                    Some(cb) => {
                        cache.insert(ap, cb);
                    }
                    None => {
                        cache.remove(&ap);
                    }
                }
                Ok(json!({
                    "session_id": sid,
                    "arch": arch,
                    "control_addr": found.map(|v| format!("0x{v:08x}")),
                }))
            }
            "channels" => {
                let cb = control_addr()?;
                let block = ctx
                    .client
                    .arm_rtt_channels(session_id, clock_hz, ap, cb)
                    .map_err(ToolError::from_client)?;
                ctx.session_mut(sid)?.arm_rtt_control_by_ap.insert(ap, cb);
                Ok(json!({ "session_id": sid, "arch": arch, "control_block": block }))
            }
            "read" => {
                let cb = control_addr()?;
                ctx.rtt_streams.ensure_not_draining(sid, cb, channel)?;
                let reply = ctx
                    .client
                    .arm_rtt_read(session_id, clock_hz, ap, cb, channel, limit as u16)
                    .map_err(ToolError::from_client)?;
                ctx.session_mut(sid)?.arm_rtt_control_by_ap.insert(ap, cb);
                format_rtt_read_output(
                    ctx,
                    sid,
                    channel,
                    &reply.data,
                    args,
                    Some((reply.peer_offset, reply.next_host_offset)),
                )
            }
            "wait_for_pattern" => {
                let cb = control_addr()?;
                let pattern = parse::req_str(args, "pattern")?.to_string();
                let regex = parse::opt_bool(args, "regex", false);
                let timeout = std::time::Duration::from_millis(
                    parse::opt_u64(args, "timeout_ms")?
                        .unwrap_or(5000)
                        .min(60_000),
                );
                let (cancel_requests, request_id) = ctx.cancellation_token();
                let result = wait_for_pattern(
                    timeout,
                    &pattern,
                    regex,
                    cancel_requests,
                    request_id,
                    || {
                        ctx.client
                            .arm_rtt_read(session_id, clock_hz, ap, cb, channel, limit as u16)
                            .map(|reply| reply.data)
                            .map_err(ToolError::from_client)
                    },
                )?;
                ctx.session_mut(sid)?.arm_rtt_control_by_ap.insert(ap, cb);
                Ok(result)
            }
            "write" => {
                let cb = control_addr()?;
                let data = paths::load_payload_bytes(ctx, args, 1024 * 1024, "RTT payload")?;
                let reply = ctx
                    .client
                    .arm_rtt_write(session_id, clock_hz, ap, cb, channel, data)
                    .map_err(ToolError::from_client)?;
                ctx.session_mut(sid)?.arm_rtt_control_by_ap.insert(ap, cb);
                Ok(json!({
                    "session_id": sid,
                    "channel": channel,
                    "confirmed_bytes": reply.confirmed,
                    "peer_offset": reply.peer_offset,
                    "next_host_offset": reply.next_host_offset,
                }))
            }
            other => Err(ToolError::invalid_params(format!(
                "unknown RTT action '{other}'"
            ))),
        };
    }

    if arch != TargetArch::Riscv {
        return Err(ToolError::runtime(
            "wrong_mode",
            "SEGGER RTT requires a RISC-V or ARM session",
            None,
        ));
    }
    if explicit_cb.is_some() && !matches!(action, "read" | "wait_for_pattern") {
        return Err(ToolError::invalid_params(
            "RISC-V control_addr is supported for RTT read; use scan for channels and write",
        ));
    }

    match action {
        "scan" => {
            let start = parse::opt_u32(args, "start")?.unwrap_or(0);
            let length = parse::opt_u32(args, "length")?.unwrap_or(0);
            let found = ctx
                .client
                .rtt_scan(session_id, start, length, None)
                .map_err(ToolError::from_client)?;
            if let Some(cb) = found {
                ctx.session_mut(sid)?.rtt_control_addr = Some(cb);
            }
            Ok(json!({
                "session_id": sid,
                "control_addr": found.map(|v| format!("0x{v:08x}")),
            }))
        }
        "channels" => match ctx
            .client
            .request(&IpcRequest::RttChannels {
                session: session_id,
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::RttChannels { channels } => {
                Ok(json!({ "session_id": sid, "channels": channels }))
            }
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
        },
        "read" => {
            let data = ctx
                .client
                .read_rtt_with_options(session_id, hart, channel, explicit_cb, Some(limit))
                .map_err(ToolError::from_client)?;
            if let Some(cb) = explicit_cb {
                ctx.session_mut(sid)?.rtt_control_addr = Some(cb);
            }
            format_rtt_read_output(ctx, sid, channel, &data, args, None)
        }
        "wait_for_pattern" => {
            let pattern = parse::req_str(args, "pattern")?.to_string();
            let regex = parse::opt_bool(args, "regex", false);
            let timeout = std::time::Duration::from_millis(
                parse::opt_u64(args, "timeout_ms")?
                    .unwrap_or(5000)
                    .min(60_000),
            );
            let (cancel_requests, request_id) = ctx.cancellation_token();
            let result = wait_for_pattern(
                timeout,
                &pattern,
                regex,
                cancel_requests,
                request_id,
                || {
                    ctx.client
                        .read_rtt_with_options(session_id, hart, channel, explicit_cb, Some(limit))
                        .map_err(ToolError::from_client)
                },
            )?;
            if let Some(cb) = explicit_cb {
                ctx.session_mut(sid)?.rtt_control_addr = Some(cb);
            }
            Ok(result)
        }
        "write" => {
            let data = paths::load_payload_bytes(ctx, args, 1024 * 1024, "RTT payload")?;
            let accepted = ctx
                .client
                .write_rtt(session_id, hart, channel, data.clone())
                .map_err(ToolError::from_client)?;
            Ok(json!({
                "session_id": sid,
                "channel": channel,
                "offered_bytes": data.len(),
                "accepted_bytes": accepted,
            }))
        }
        other => Err(ToolError::invalid_params(format!(
            "unknown RTT action '{other}'"
        ))),
    }
}

fn wait_for_pattern(
    timeout: std::time::Duration,
    pattern: &str,
    regex: bool,
    cancel_requests: std::sync::Arc<std::sync::Mutex<std::collections::HashSet<McpRequestId>>>,
    request_id: McpRequestId,
    mut read: impl FnMut() -> Result<Vec<u8>, ToolError>,
) -> Result<Value, ToolError> {
    let matcher =
        if regex {
            Some(regex::Regex::new(pattern).map_err(|error| {
                ToolError::invalid_params(format!("invalid RTT regex: {error}"))
            })?)
        } else {
            None
        };
    let deadline = std::time::Instant::now() + timeout;
    let mut collected = Vec::new();
    loop {
        if cancel_requests.lock().unwrap().contains(&request_id) {
            return Err(ToolError::runtime(
                "cancelled",
                "MCP request cancelled",
                None,
            ));
        }
        let bytes = read()?;
        collected.extend_from_slice(&bytes);
        let text = String::from_utf8_lossy(&collected);
        let matched = matcher
            .as_ref()
            .map(|regex| regex.is_match(&text))
            .unwrap_or_else(|| text.contains(pattern));
        if matched {
            return Ok(json!({
                "matched": true,
                "pattern": pattern,
                "bytes": collected.len(),
                "text": text,
            }));
        }
        if std::time::Instant::now() >= deadline {
            return Err(ToolError::runtime(
                "pattern_not_found",
                format!("RTT pattern '{pattern}' was not observed before timeout"),
                Some(&format!(
                    "Captured {} bytes; tail={:?}",
                    collected.len(),
                    String::from_utf8_lossy(&collected)
                )),
            ));
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn format_rtt_read_output(
    ctx: &McpContext,
    sid: u64,
    channel: u8,
    data: &[u8],
    args: &Value,
    offsets: Option<(u32, u32)>,
) -> Result<Value, ToolError> {
    if let Some(out) = parse::opt_str(args, "output_file") {
        let path = paths::validate_output_path(ctx, out)?;
        std::fs::write(&path, data).map_err(|e| {
            ToolError::runtime(
                "io_error",
                format!("failed to write '{}': {e}", path.display()),
                None,
            )
        })?;
        return Ok(json!({
            "session_id": sid,
            "channel": channel,
            "bytes_written": data.len(),
            "output_file": path,
        }));
    }
    let fmt = parse::opt_str(args, "format").unwrap_or("both");
    let mut obj = json!({
        "session_id": sid,
        "channel": channel,
        "bytes": data.len(),
    });
    if let Some((peer, next)) = offsets {
        obj["peer_offset"] = json!(peer);
        obj["next_host_offset"] = json!(next);
    }
    if matches!(fmt, "utf8" | "both") {
        obj["text"] = json!(String::from_utf8_lossy(data).into_owned());
    }
    if matches!(fmt, "hex" | "both") && !data.is_empty() {
        obj["data_hex"] = json!(parse::encode_hex(data));
    }
    if fmt == "base64" {
        obj["data_base64"] = json!(parse::encode_base64(data));
    }
    Ok(obj)
}

#[cfg(test)]
mod cancellation_tests {
    use super::*;
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};

    #[test]
    fn wait_for_pattern_observes_string_or_numeric_cancellation_promptly() {
        for request_id in [
            McpRequestId::Number(7),
            McpRequestId::String("request-7".into()),
        ] {
            let cancelled = Arc::new(Mutex::new(HashSet::new()));
            let signal = cancelled.clone();
            let expected = request_id.clone();
            let worker = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(20));
                signal.lock().unwrap().insert(expected);
            });
            let started = std::time::Instant::now();
            let error = wait_for_pattern(
                std::time::Duration::from_secs(5),
                "never-present",
                false,
                cancelled,
                request_id,
                || Ok(b"still-running".to_vec()),
            )
            .expect_err("cancellation must stop the wait");
            worker.join().unwrap();
            assert_eq!(error.code, "cancelled");
            assert!(started.elapsed() < std::time::Duration::from_millis(200));
        }
    }
}
