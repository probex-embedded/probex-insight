// SPDX-License-Identifier: BSD-3-Clause

use std::sync::{Arc, Mutex};

use probex_proto::{IpcRequest, SessionId};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::view_capture::{Capture, Sampler, SAMPLE_CAPACITY};
use super::view_recording::{self, Recording, Replay};
use super::view_window::Window;
use super::{session_id_arg, ToolError};
use crate::{
    parse,
    state::{McpContext, TargetArch},
};

mod cache;
mod schema;

pub(super) use cache::Cache;
use cache::View;
pub(crate) use cache::Views;
pub use schema::spec;
use schema::{validate_signals, Kind, ACTIONS, EVENT_CAPACITY, TYPES};
pub(super) use schema::{Layout, Signal, Snapshot, Theme, TraceBatch};

fn get<T: DeserializeOwned>(args: &Value, name: &str) -> Result<T, ToolError> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
        .map_err(|err| ToolError::invalid_params(format!("{name}: {err}")))
}

fn ensure_view_slot(ctx: &McpContext) -> Result<(), ToolError> {
    if ctx.views.items.len() >= 16 {
        return Err(ToolError::runtime(
            "view_limit",
            "Close an existing view before packaging another",
            None,
        ));
    }
    Ok(())
}

fn package(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    ensure_view_slot(ctx)?;
    let layout: Layout = get(args, "view")?;
    let signals: Vec<Signal> = get::<Option<Vec<Signal>>>(args, "signals")?.unwrap_or_default();
    validate_signals(&signals)?;
    layout.validate(&signals)?;
    let elf: Option<String> = get(args, "elf")?;
    let rtt: Option<probex_core::ArmCaptureRtt> = get(args, "rtt")?;
    if rtt.is_some() && signals.is_empty() {
        return Err(ToolError::invalid_params(
            "RTT capture requires a four-byte waveform signal",
        ));
    }
    let capture = if signals.is_empty() {
        None
    } else {
        let id = session_id_arg(ctx, args)?;
        let (arch, clock_hz, arm_ap) = {
            let session = ctx.session_mut(id)?;
            (session.arch, session.clock_hz, session.arm_ap)
        };
        let strict = get::<Option<bool>>(args, "strict")?.unwrap_or(false);
        if !matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) {
            return Err(ToolError::invalid_params(
                "ELF variable capture requires ARM.",
            ));
        }
        let elf = elf
            .as_ref()
            .ok_or_else(|| ToolError::invalid_params("ELF signal bindings require an elf path"))?;
        let elf_path = super::paths::validate_artifact(ctx, elf, 256 * 1024 * 1024, "ELF")?;
        let ap = parse::opt_u8(args, "ap")?.unwrap_or(arm_ap);
        let period = parse::opt_u32(args, "period_us")?.unwrap_or(1000);
        if period > 250_000 || (strict && period == 0) {
            return Err(ToolError::invalid_params(
                "period_us must be within 0–250000; strict capture requires a positive interval",
            ));
        }
        let mut capture =
            Capture::new(SessionId(id), clock_hz, ap, period, strict).bind(&elf_path, &signals)?;
        if strict && arch == TargetArch::ArmJtag {
            let [region] = capture.regions.as_slice() else {
                return Err(ToolError::invalid_params(
                    "Strict JTAG requires one contiguous region",
                ));
            };
            let words = u32::from(region.bytes) / 4;
            if rtt.is_some()
                || !matches!(clock_hz, 20_000_000 | 30_000_000)
                || (region.address & 15) + u32::from(region.bytes) > 16
                || words == 0
                || period % words != 0
                || period / words < if clock_hz == 30_000_000 { 5 } else { 6 }
            {
                return Err(ToolError::invalid_params(
                    "Lite JTAG requires 4–16 B in one aligned 16 B window, no RTT and whole µs per word (≥5 at 30 MHz or ≥6 at 20 MHz)",
                ));
            }
            capture.continuous_jtag = true;
        }
        if let Some(rtt) = rtt {
            if !strict || capture.regions.len() != 1 || capture.regions[0].bytes != 4 {
                return Err(ToolError::invalid_params(
                    "RTT requires strict capture of a single four-byte word",
                ));
            }
            rtt.validate(clock_hz, period)
                .map_err(|error| match error {
                    probex_core::ProberError::FirmwareError {
                        status: probex_core::FirmwareStatus::Busy,
                        ..
                    } => ToolError::runtime("busy", error.to_string(), None),
                    _ => ToolError::invalid_params(error.to_string()),
                })?;
            capture.rtt = Some(rtt);
        }
        Some(capture)
    };
    let binding_info: Vec<_> = capture.iter().flat_map(|c| c.bindings.iter()).zip(&signals).map(|(loc, signal)| {
        json!({"id": signal.id, "symbol": signal.symbol, "address": format!("0x{:08x}", loc.address), "type": loc.scalar, "unit": signal.unit})
    }).collect();
    let sampling = capture.as_ref().map(|c| json!({
        "session_id": c.session.0, "ap": c.ap, "period_us": c.period_us, "clock": "probe_timer",
        "timing": if c.continuous_jtag { "continuous" } else if c.strict { "strict_window" } else if c.period_us == 0 { "free_running_window" } else { "windowed" }, "regions": c.regions.len()
    }));
    ctx.views.next_id += 1;
    let view_id = ctx.views.next_id;
    ctx.views.items.insert(
        view_id,
        View {
            signals,
            elf,
            capture,
            replay: false,
            sampler: None,
            publisher: None,
            window: None,
            recording: None,
            cache: Arc::new(Mutex::new(Cache::new(layout.clone(), false))),
        },
    );
    Ok(
        json!({"view_id": view_id, "version": 1, "bindings": binding_info, "sampling": sampling, "view": layout}),
    )
}

fn publish(view: &View, args: &Value) -> Result<Value, ToolError> {
    if view.replay {
        return Err(ToolError::invalid_params("publish requires a live view"));
    }
    let trace: Option<TraceBatch> = get(args, "trace")?;
    let snapshot: Option<Snapshot> = get(args, "snapshot")?;
    if trace.is_none() && snapshot.is_none() {
        return Err(ToolError::invalid_params(
            "publish requires trace or snapshot",
        ));
    }
    if trace.as_ref().is_some_and(|batch| !batch.valid())
        || snapshot.as_ref().is_some_and(|s| !s.validate())
    {
        return Err(ToolError::invalid_params(
            "invalid trace batch or debugger snapshot",
        ));
    }
    let mut cache = view.cache.lock().unwrap();
    if let Some(trace) = trace {
        cache.push_trace(trace);
    }
    if let Some(snapshot) = snapshot {
        cache.set_snapshot(snapshot);
    }
    Ok(
        json!({"trace_spans": cache.spans.len(), "snapshot_core": cache.snapshot.as_ref().map(|s| &s.core_id)}),
    )
}

fn publish_to_daemon(
    client: &mut probex_runtime::RuntimeClient,
    view_id: u64,
    view: &View,
) -> Result<(), ToolError> {
    if !client.is_daemon() {
        return Ok(());
    }
    let cache = view.cache.lock().unwrap();
    let start = cache.samples.len().saturating_sub(4096);
    let samples: Vec<_> = cache.samples.iter().skip(start).cloned().collect();
    let layout = serde_json::to_value(&cache.layout).unwrap_or_default();
    let signals = serde_json::to_value(&view.signals).unwrap_or_default();
    let samples = serde_json::to_value(samples).unwrap_or_default();
    let trace = cache.clock_id.as_ref().map(|clock_id| {
        json!({
            "clock_id": clock_id,
            "spans": cache.spans,
        })
    });
    let snapshot = serde_json::to_value(&cache.snapshot).unwrap_or_default();
    let samples = json!({
        "samples": samples,
        "trace": trace,
        "snapshot": snapshot,
    });
    drop(cache);
    match client
        .request(&IpcRequest::PublishView {
            view_id,
            layout,
            signals,
            samples,
        })
        .map_err(ToolError::from_client)?
    {
        probex_proto::IpcResponse::Ok => Ok(()),
        probex_proto::IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
        other => Err(ToolError::runtime(
            "unexpected",
            format!("publish_view returned {other:?}"),
            None,
        )),
    }
}

fn load(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let path: String = get(args, "file_path")?;
    let preset_path = super::paths::validate_artifact(ctx, &path, 256 * 1024, "view preset")?;
    let show = get::<Option<bool>>(args, "show")?.unwrap_or(false);
    let mut recipe = view_recording::load_preset(&preset_path)?;
    if let Some(elf) = args.get("elf") {
        recipe["elf"] = elf.clone();
    }
    recipe["session_id"] = args.get("session_id").cloned().unwrap_or(Value::Null);
    let mut result = package(ctx, &recipe)?;
    if show {
        result["window"] = handle(
            ctx,
            &json!({"action": "open", "view_id": result["view_id"]}),
        )
        .map_err(|err| err.with_receipt(result.clone()))?;
    }
    Ok(result)
}

fn replay(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    ensure_view_slot(ctx)?;
    let raw_path: String = get(args, "file_path")?;
    let recording_path =
        super::paths::validate_artifact(ctx, &raw_path, 512 * 1024 * 1024, "view recording")?;
    let replay = Replay {
        path: recording_path,
        speed: get::<Option<f64>>(args, "speed")?.unwrap_or(1.0),
    };
    if !(0.1..=20.0).contains(&replay.speed) {
        return Err(ToolError::invalid_params("speed must be within 0.1–20"));
    }
    let (header, reader) = replay.reader()?;
    validate_signals(&header.signals)?;
    header.view.validate(&header.signals)?;
    let cache = Arc::new(Mutex::new(Cache::new(header.view.clone(), true)));
    let window = if get::<Option<bool>>(args, "show")?.unwrap_or(false) {
        Some(Window::open(&header.signals, cache.clone())?)
    } else {
        None
    };
    let window_id = window.as_ref().map(|window| window.id);
    let signals = header.signals.clone();
    let sampler = Sampler::spawn("probex-view-replay", cache.clone(), move |cache, stop| {
        Replay::play(replay.speed, &signals, reader, cache, stop)
    })?;
    ctx.views.next_id += 1;
    let view_id = ctx.views.next_id;
    ctx.views.items.insert(
        view_id,
        View {
            signals: header.signals,
            elf: None,
            capture: None,
            replay: true,
            sampler: Some(sampler),
            publisher: None,
            cache,
            window,
            recording: None,
        },
    );
    Ok(json!({"view_id": view_id, "version": 1, "source": "recording", "window_id": window_id}))
}

pub(super) fn handle(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let action: String = get(args, "action")?;
    if !ACTIONS.contains(&action.as_str()) || parse::opt_u32(args, "version")?.unwrap_or(1) != 1 {
        return Err(ToolError::invalid_params(
            "unsupported probex_view action or version",
        ));
    }
    match action.as_str() {
        "capabilities" => {
            return Ok(json!({
                "version": 1, "actions": ACTIONS, "widgets": Kind::ALL, "scalar_types": TYPES,
                "themes": Theme::ALL, "default_theme": Theme::default(),
                "sources": ["arm_elf", "published_trace_spans", "published_debug_snapshot", "recording"],
                "sample_cache_capacity": SAMPLE_CAPACITY, "trace_cache_capacity": EVENT_CAPACITY
            }))
        }
        "package" => return package(ctx, args),
        "load" => return load(ctx, args),
        "replay" => return replay(ctx, args),
        _ => {}
    }
    let view_id = parse::req_u64(args, "view_id")?;
    let missing = || {
        ToolError::runtime(
            "view_not_found",
            format!("no view {view_id}"),
            Some("Call action='package' first"),
        )
    };
    if action == "close" {
        let mut view = ctx.views.items.remove(&view_id).ok_or_else(missing)?;
        view.sampler = None;
        let mut result = json!({"view_id": view_id, "state": "closed"});
        if view.recording.is_some() {
            result["recording"] = view
                .finish_recording()
                .map_err(|err| err.with_receipt(result.clone()))?;
        }
        return Ok(result);
    }
    let session = ctx
        .views
        .items
        .get(&view_id)
        .ok_or_else(missing)?
        .capture
        .as_ref()
        .map(|c| c.session);
    if let Some(session) =
        session.filter(|_| matches!(action.as_str(), "start" | "open" | "record_start"))
    {
        if !ctx.sessions.contains_key(&session.0) {
            return Err(ToolError::runtime(
                "session_not_found",
                "the view's target session is closed",
                None,
            ));
        }
        if ctx.views.items.iter().any(|(&id, other)| {
            id != view_id
                && other.sampler.as_ref().is_some_and(Sampler::running)
                && other.capture.as_ref().is_some_and(|c| c.session == session)
        }) {
            return Err(ToolError::runtime(
                "capture_busy",
                "another ELF view owns this session's periodic capture",
                Some("Reuse its view_id and change its layout, or stop it first"),
            ));
        }
    }
    let output_target = match action.as_str() {
        "save" => {
            if ctx.views.items.get(&view_id).is_some_and(|v| v.replay) {
                return Err(ToolError::invalid_params(
                    "save requires a live view preset",
                ));
            }
            let path: String = get(args, "file_path")?;
            Some(super::paths::validate_output_path(ctx, &path)?)
        }
        "record_start" => {
            let path: String = get(args, "file_path")?;
            Some(super::paths::validate_output_path(ctx, &path)?)
        }
        _ => None,
    };
    let view = ctx.views.items.get_mut(&view_id).unwrap();
    match action.as_str() {
        "layout" => {
            let mut layout: Layout = get(args, "view")?;
            layout.validate(&view.signals)?;
            let mut cache = view.cache.lock().unwrap();
            if args["view"].get("theme").is_none() {
                layout.theme = cache.layout.theme;
            }
            cache.set_layout(layout);
            Ok(json!({"view_id": view_id, "revision": cache.revision, "view": cache.layout}))
        }
        "theme" => {
            let theme: Theme = get(args, "theme")?;
            let mut cache = view.cache.lock().unwrap();
            cache.set_theme(theme);
            Ok(json!({"view_id": view_id, "revision": cache.revision, "theme": cache.layout.theme}))
        }
        "start" | "open" => {
            if action == "start" {
                view.start(&ctx.client)?;
                publish_to_daemon(&mut ctx.client, view_id, view)?;
                view.start_daemon_publisher(view_id, &ctx.client)?;
                return Ok(
                    json!({"view_id": view_id, "state": view.state(&view.cache.lock().unwrap())}),
                );
            }
            let existing = view.window.as_mut().filter(|window| window.running());
            let reused = existing.is_some();
            let window_id = if let Some(window) = existing {
                window.raise();
                window.id
            } else {
                let window = Window::open(&view.signals, view.cache.clone())?;
                let id = window.id;
                view.window = Some(window);
                id
            };
            if let Err(error) = view.start(&ctx.client) {
                if !reused {
                    view.window = None;
                }
                return Err(error);
            }
            publish_to_daemon(&mut ctx.client, view_id, view)?;
            view.start_daemon_publisher(view_id, &ctx.client)?;
            Ok(
                json!({"view_id": view_id, "window_id": window_id, "state": "open", "reused": reused}),
            )
        }
        "stop" => {
            view.sampler = None;
            view.publisher = None;
            view.cache.lock().unwrap().error = None;
            Ok(json!({"view_id": view_id, "state": "idle"}))
        }
        "publish" => {
            let result = publish(view, args)?;
            publish_to_daemon(&mut ctx.client, view_id, view)?;
            Ok(result)
        }
        "save" => {
            let target = output_target.expect("validated for save");
            view_recording::save_preset(&target, &view.recipe())?;
            Ok(json!({"view_id": view_id, "file_path": target, "version": 1}))
        }
        "record_start" => {
            let target = output_target.expect("validated for record_start");
            view.record(target.clone())?;
            if let Err(error) = view.start(&ctx.client) {
                let _ = view.finish_recording();
                return Err(error);
            }
            publish_to_daemon(&mut ctx.client, view_id, view)?;
            view.start_daemon_publisher(view_id, &ctx.client)?;
            Ok(json!({"view_id": view_id, "file_path": target, "state": "recording"}))
        }
        "record_stop" => view.finish_recording(),
        "read" => {
            let after = parse::opt_u64(args, "after_seq")?;
            let limit = parse::opt_u16(args, "limit")?.unwrap_or(32) as usize;
            if !(1..=512).contains(&limit) {
                return Err(ToolError::invalid_params("limit must be within 1–512"));
            }
            let cache = view.cache.lock().unwrap();
            let start = after.map_or(cache.samples.len().saturating_sub(limit), |seq| {
                cache.samples.partition_point(|s| s.seq <= seq)
            });
            let batch: Vec<_> = cache.samples.iter().skip(start).take(limit).collect();
            let lost = after.zip(cache.samples.front()).map_or(0, |(seq, first)| {
                first.seq.saturating_sub(seq.saturating_add(1))
            });
            Ok(json!({
                "view_id": view_id, "state": view.state(&cache), "capture_error": cache.error,
                "theme": cache.layout.theme,
                "rtt": view.capture.as_ref().and_then(|capture| capture.rtt).map(|rtt| json!({
                    "channel": rtt.channel, "data": cache.rtt,
                    "text": String::from_utf8_lossy(&cache.rtt),
                    "bytes_during_capture": cache.rtt_bytes_during_capture,
                })),
                "columns": view.signals.iter().map(|s| &s.id).collect::<Vec<_>>(), "samples": batch,
                "next_seq": batch.last().map(|s| s.seq).or(after), "dropped_before": lost,
                "clock": if !view.signals.is_empty() { Some("probe_timer") } else { None },
                "source": if view.replay { "recording" } else { "live" },
                "recording": view.recording.as_ref().map(Recording::status),
                "trace_clock": cache.clock_id, "trace_preview": cache.spans.iter().skip(cache.spans.len().saturating_sub(limit)).collect::<Vec<_>>(),
                "snapshot": cache.snapshot,
            }))
        }
        _ => unreachable!(),
    }
}
