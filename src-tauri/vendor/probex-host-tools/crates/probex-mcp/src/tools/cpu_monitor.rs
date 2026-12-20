// SPDX-License-Identifier: BSD-3-Clause

//! Background RTT -> CPU trace -> daemon ViewBatch pipeline.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use probex_proto::{IpcRequest, IpcResponse, SessionId};
use probex_runtime::RuntimeClient;
use serde_json::{json, Value};

use crate::{
    cpu_trace::{CpuTraceDecoder, SystemViewDecoder},
    parse,
    state::{McpContext, TargetArch},
    tools::{session_id_arg, ToolAnnotations, ToolError, ToolSpec},
};

use super::cpu_monitor_core::{
    parse_stats, task_signal_id, Aggregator, CpuSpec, CpuTask, StatsReading,
};

const DEFAULT_POLL_US: u32 = 500;
const DEFAULT_PUBLISH_MS: u32 = 100;
const DEFAULT_TRACE_HZ: u32 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TraceFormat {
    Probe,
    SystemView,
}

#[derive(Clone, Copy)]
struct Source {
    session: SessionId,
    arch: TargetArch,
    trace_format: TraceFormat,
    hart: Option<u32>,
    clock_hz: u32,
    ap: u8,
    control: u32,
    channel: u8,
    stats_addr: Option<u32>,
    idle: Duration,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct CpuMonitorStatus {
    pub polls: u64,
    pub bytes: u64,
    pub events: u64,
    pub samples: u64,
    pub lost_records: u64,
    pub duplicate_records: u64,
    pub malformed_records: u64,
    pub ignored_bytes: u64,
    pub buffered_bytes: usize,
    pub last_stats: Option<Value>,
    pub last_error: Option<String>,
}

pub(crate) struct CpuMonitor {
    source_session: u64,
    view_id: u64,
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<CpuMonitorStatus>>,
    worker: Option<JoinHandle<()>>,
}

impl CpuMonitor {
    pub(crate) fn running(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }

    pub(crate) fn status(&self) -> Value {
        let status = self.status.lock().unwrap();
        json!({
            "session_id": self.source_session,
            "view_id": self.view_id,
            "state": if self.running() { "running" } else { "stopped" },
            "polls": status.polls,
            "bytes": status.bytes,
            "events": status.events,
            "samples": status.samples,
            "lost_records": status.lost_records,
            "duplicate_records": status.duplicate_records,
            "malformed_records": status.malformed_records,
            "ignored_bytes": status.ignored_bytes,
            "buffered_bytes": status.buffered_bytes,
            "last_stats": status.last_stats,
            "last_error": status.last_error,
        })
    }

    pub(crate) fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }

    pub(crate) fn stop_session(&mut self, session: u64) {
        if self.source_session == session {
            self.stop();
        }
    }
}

impl Drop for CpuMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}

fn read_stats_once(
    client: &mut RuntimeClient,
    source: Source,
    address: u32,
) -> Result<Vec<u8>, String> {
    match source.arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => client
            .arm_mem_read(source.session, source.clock_hz, source.ap, address, 48)
            .map_err(|error| error.to_string()),
        TargetArch::Riscv => match client
            .request(&IpcRequest::ReadMemory {
                session: source.session,
                addr: address,
                len: 192,
            })
            .map_err(|error| error.to_string())?
        {
            IpcResponse::Data { data } => Ok(data),
            other => Err(format!("unexpected stats read response: {other:?}")),
        },
        TargetArch::RawTap => Err("CPU stats require ARM or RISC-V".into()),
    }
}

fn stats_sequence(bytes: &[u8]) -> Option<u64> {
    if bytes.len() < 16 {
        return None;
    }
    bytes[8..16].try_into().ok().map(u64::from_le_bytes)
}

fn read_stable_stats<F>(mut read_once: F, trace_hz: u32) -> Result<StatsReading, String>
where
    F: FnMut() -> Result<Vec<u8>, String>,
{
    let initial = read_once()?;
    let mut previous_sequence = stats_sequence(&initial);
    // The writer publishes the sequence only after updating the snapshot. Roll
    // the comparison forward after a mismatch so a sample taken while the
    // writer was active can still settle on the next complete snapshot.
    for _ in 0..3 {
        let current = read_once()?;
        let current_sequence = stats_sequence(&current);
        if previous_sequence.is_some() && current_sequence == previous_sequence {
            return parse_stats(&current, trace_hz)
                .ok_or_else(|| "CPU stats magic/version or length is invalid".into());
        }
        previous_sequence = current_sequence;
    }
    Err("CPU stats changed during read".into())
}

fn read_stats(
    client: &mut RuntimeClient,
    source: Source,
    address: u32,
    trace_hz: u32,
) -> Result<StatsReading, String> {
    read_stable_stats(|| read_stats_once(client, source, address), trace_hz)
}
fn build_spec(args: &Value, include_stats: bool) -> Result<CpuSpec, ToolError> {
    let trace_hz = parse::opt_u32(args, "trace_hz")?.unwrap_or(DEFAULT_TRACE_HZ);
    if trace_hz == 0 {
        return Err(ToolError::invalid_params(
            "trace_hz must be greater than zero",
        ));
    }
    let idle_task_id = parse::opt_u16(args, "idle_task_id")?.unwrap_or(0);
    let tasks: Vec<CpuTask> = args
        .get("tasks")
        .and_then(Value::as_array)
        .map(|tasks| {
            tasks
                .iter()
                .filter_map(|task| {
                    Some(CpuTask {
                        id: u16::try_from(task.get("id")?.as_u64()?).ok()?,
                        label: task.get("label")?.as_str()?.to_owned(),
                        color: task
                            .get("color")
                            .and_then(Value::as_str)
                            .unwrap_or("#4095ff")
                            .to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if tasks.is_empty() {
        return Err(ToolError::invalid_params(
            "tasks must contain at least one {id,label} entry",
        ));
    }
    let mut signals = vec![
        json!({"id":"cpu","symbol":"cpu","label":"CPU","unit":"%","range":[0.0,100.0],"color":"#4095ff","type":"f64","scale":1.0,"offset":0.0}),
        json!({"id":"isr","symbol":"isr","label":"ISR load","unit":"%","range":[0.0,100.0],"color":"#f7657e","type":"f64","scale":1.0,"offset":0.0}),
        json!({"id":"switches","symbol":"switches","label":"Context switches / s","unit":"/s","range":[0.0,10000.0],"color":"#ffcd4a","type":"f64","scale":1.0,"offset":0.0}),
        json!({"id":"idle","symbol":"idle","label":"Idle","unit":"%","range":[0.0,100.0],"color":"#97b1d1","type":"f64","scale":1.0,"offset":0.0}),
    ];
    for task in &tasks {
        signals.push(json!({
            "id": task_signal_id(task.id),
            "symbol": task_signal_id(task.id),
            "label": task.label,
            "unit": "%",
            "range": [0.0, 100.0],
            "color": task.color,
            "type": "f64",
            "scale": 1.0,
            "offset": 0.0
        }));
    }
    if include_stats {
        signals.extend([
            json!({"id":"stack_free","symbol":"stack_free","label":"Min stack free","unit":"B","range":[0.0,4096.0],"color":"#33c48f","type":"f64","scale":1.0,"offset":0.0}),
            json!({"id":"heap_used","symbol":"heap_used","label":"Heap used","unit":"%","range":[0.0,100.0],"color":"#ff864c","type":"f64","scale":1.0,"offset":0.0}),
            json!({"id":"isr_latency","symbol":"isr_latency","label":"Max ISR latency","unit":"µs","range":[0.0,1000.0],"color":"#ffcd4a","type":"f64","scale":1.0,"offset":0.0}),
        ]);
    }
    let task_ids: Vec<String> = tasks.iter().map(|task| task_signal_id(task.id)).collect();
    let mut rows = vec![
        json!([
            {"kind":"gauge","signals":["cpu"],"title":"CPU","span":1},
            {"kind":"gauge","signals":["isr"],"title":"ISR load","span":1},
            {"kind":"number","signals":["switches"],"title":"Context switches / s","span":1},
            {"kind":"progress","signals":["idle"],"title":"Idle","span":1}
        ]),
        json!([
            {"kind":"bars","signals":task_ids,"title":"Task CPU share","span":4}
        ]),
    ];
    if include_stats {
        rows.push(json!([
            {"kind":"number","signals":["stack_free"],"title":"Min stack free","span":1},
            {"kind":"progress","signals":["heap_used"],"title":"Heap used","span":1},
            {"kind":"number","signals":["isr_latency"],"title":"Max ISR latency","span":2}
        ]));
    }
    rows.push(json!([
        {"kind":"trend","signals":["cpu","isr"],"title":"CPU / ISR trend","window_ms":5000,"span":3},
        {"kind":"table","signals":task_ids,"title":"Task occupancy","span":1}
    ]));
    rows.push(json!([
        {"kind":"timeline","signals":[],"title":"Task / ISR timeline","window_ms":2500,"span":3},
        {"kind":"events","signals":[],"title":"CPU events","span":1}
    ]));
    let layout = json!({
        "title": "CPU Resource Monitor",
        "theme": "dark",
        "rows": rows
    });
    Ok(CpuSpec {
        trace_hz,
        idle_task_id,
        include_stats,
        tasks,
        signals: Value::Array(signals),
        layout,
    })
}

fn source_from_args(ctx: &mut McpContext, args: &Value) -> Result<Source, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let options = &args["source"];
    if options["kind"] != "rtt" {
        return Err(ToolError::invalid_params("source.kind must be 'rtt'"));
    }
    let trace_format = match parse::opt_str(args, "trace_format").unwrap_or("probe") {
        "probe" => TraceFormat::Probe,
        "systemview" => TraceFormat::SystemView,
        other => {
            return Err(ToolError::invalid_params(format!(
                "trace_format must be 'probe' or 'systemview', got '{other}'"
            )))
        }
    };
    let channel = parse::opt_u8(options, "channel")?.unwrap_or(0);
    let poll_us = parse::opt_u32(options, "poll_us")?.unwrap_or(DEFAULT_POLL_US);
    if channel > 15 || poll_us > 250_000 {
        return Err(ToolError::invalid_params(
            "source channel or poll_us is outside its allowed range",
        ));
    }
    let session = ctx.session_mut(sid)?;
    let arch = session.arch;
    if arch == TargetArch::RawTap {
        return Err(ToolError::runtime(
            "wrong_mode",
            "CPU trace monitor requires an ARM or RISC-V debug session",
            None,
        ));
    }
    let ap = parse::opt_u8(options, "ap")?.unwrap_or(session.arm_ap);
    let hart = parse::opt_u32(options, "hart")?.unwrap_or(session.default_hart);
    if arch == TargetArch::Riscv && !session.harts.contains(&hart) {
        return Err(ToolError::invalid_params(format!(
            "hart {hart} is not part of session {sid}"
        )));
    }
    let cached_control = match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => session.rtt_control_for_ap(ap),
        TargetArch::Riscv => session.rtt_control_addr,
        TargetArch::RawTap => None,
    };
    let stats_addr = parse::opt_u32(options, "stats_addr")?;
    let control = parse::opt_u32(options, "control_addr")?
        .or(cached_control)
        .ok_or_else(|| {
            ToolError::runtime(
                "rtt_not_scanned",
                "No RTT control block is cached for this core",
                Some("Pass source.control_addr or run probex_rtt action='scan'"),
            )
        })?;
    Ok(Source {
        session: SessionId(sid),
        arch,
        trace_format,
        hart: (arch == TargetArch::Riscv).then_some(hart),
        clock_hz: session.clock_hz,
        ap,
        control,
        channel,
        stats_addr,
        idle: Duration::from_micros(u64::from(poll_us)),
    })
}

pub fn spec() -> ToolSpec {
    ToolSpec {
        name: "probex_cpu_monitor",
        description: "Consume ProbeX CPU trace records from an RTT up-channel, aggregate CPU/ISR/task utilization, and publish a CPU Resource ViewBatch to probexd/Desktop.",
        input_schema: json!({
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {"type":"string","enum":["start","status","stop"]},
                "session_id": {"type":"integer"},
                "view_id": {"type":"integer","description":"Desktop view id, default 1000"},
                "trace_format": {"type":"string","enum":["probe","systemview"],"default":"probe"},
                "source": {"type":"object","required":["kind"],"properties":{
                    "kind":{"enum":["rtt"]},
                    "ap":{"type":"integer"},
                    "hart":{"type":"integer"},
                    "control_addr":{"type":["integer","string"]},
                    "stats_addr":{"type":["integer","string"],"description":"Optional probe_cpu_stats_t snapshot address"},
                    "channel":{"type":"integer","minimum":0,"maximum":15},
                    "poll_us":{"type":"integer","minimum":0,"maximum":250000,"default":DEFAULT_POLL_US}
                }},
                "trace_hz":{"type":"integer","minimum":1,"default":DEFAULT_TRACE_HZ},
                "idle_task_id":{"type":"integer","default":0},
                "publish_ms":{"type":"integer","minimum":16,"maximum":5000,"default":DEFAULT_PUBLISH_MS},
                "tasks":{"type":"array","minItems":1,"items":{"type":"object","required":["id","label"],"properties":{
                    "id":{"type":"integer"},
                    "label":{"type":"string"},
                    "color":{"type":"string"}
                }}}
            }
        }),
        annotations: ToolAnnotations::control(false, false),
    }
}

pub fn handle(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let action = parse::opt_str(args, "action").unwrap_or("status");
    match action {
        "status" => Ok(ctx
            .cpu_monitor
            .as_ref()
            .map_or_else(|| json!({"state":"stopped"}), CpuMonitor::status)),
        "stop" => {
            if let Some(mut monitor) = ctx.cpu_monitor.take() {
                monitor.stop();
            }
            Ok(json!({"state":"stopped"}))
        }
        "start" => start(ctx, args),
        _ => Err(ToolError::invalid_params(
            "action must be start, status, or stop",
        )),
    }
}

fn start(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    if ctx.cpu_monitor.as_ref().is_some_and(CpuMonitor::running) {
        return Err(ToolError::runtime(
            "cpu_monitor_busy",
            "a CPU trace monitor is already running",
            Some("Stop it before starting another source"),
        ));
    }
    let source = source_from_args(ctx, args)?;
    ctx.rtt_streams
        .ensure_not_draining(source.session.0, source.control, source.channel)?;
    let view_id = parse::opt_u64(args, "view_id")?.unwrap_or(1000);
    let include_stats = source.stats_addr.is_some();
    let publish_ms = parse::opt_u32(args, "publish_ms")?.unwrap_or(DEFAULT_PUBLISH_MS);
    if !(16..=5000).contains(&publish_ms) {
        return Err(ToolError::invalid_params(
            "publish_ms must be within 16–5000",
        ));
    }
    let spec = Arc::new(build_spec(args, include_stats)?);
    let stop = Arc::new(AtomicBool::new(false));
    let status = Arc::new(Mutex::new(CpuMonitorStatus::default()));
    let worker_stop = stop.clone();
    let worker_status = status.clone();
    let mut client = ctx.client.clone();
    let worker_spec = spec.clone();
    let source_session = source.session.0;
    let worker = thread::Builder::new()
        .name("probex-cpu-monitor".into())
        .spawn(move || {
            let mut decoder = CpuTraceDecoder::new();
            let mut systemview = SystemViewDecoder::new();
            let mut aggregator = Aggregator::default();
            let mut last_publish = Instant::now();
            while !worker_stop.load(Ordering::Relaxed) {
                let bytes = match read_source(&mut client, source) {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        worker_status.lock().unwrap().last_error = Some(error);
                        break;
                    }
                };
                {
                    let mut stats = worker_status.lock().unwrap();
                    stats.polls += 1;
                    stats.bytes += bytes.len() as u64;
                }
                let empty = bytes.is_empty();
                let (events, decoder_stats) = match source.trace_format {
                    TraceFormat::Probe => (decoder.feed(&bytes), decoder.stats()),
                    TraceFormat::SystemView => (systemview.feed(&bytes), systemview.stats()),
                };
                {
                    let mut stats = worker_status.lock().unwrap();
                    stats.events += events.len() as u64;
                    stats.lost_records = decoder_stats.lost_records;
                    stats.duplicate_records = decoder_stats.duplicate_records;
                    stats.malformed_records = decoder_stats.malformed_records;
                    stats.ignored_bytes = decoder_stats.ignored_bytes;
                    stats.buffered_bytes = decoder_stats.buffered_bytes;
                }
                for event in events {
                    aggregator.feed(event, &worker_spec);
                }
                if last_publish.elapsed() >= Duration::from_millis(u64::from(publish_ms)) {
                    let stats = source.stats_addr.and_then(|address| {
                        match read_stats(&mut client, source, address, worker_spec.trace_hz) {
                            Ok(stats) => {
                                let mut status = worker_status.lock().unwrap();
                                status.last_stats = Some(json!({
                                    "stack_free": stats.stack_free,
                                    "heap_used": stats.heap_used,
                                    "isr_latency_us": stats.isr_latency_us,
                                }));
                                status.last_error = None;
                                Some(stats)
                            }
                            Err(error) => {
                                worker_status.lock().unwrap().last_error = Some(error);
                                None
                            }
                        }
                    });
                    let force = empty && source.stats_addr.is_some();
                    if let Some((layout, payload)) =
                        aggregator.emit(&worker_spec, force, stats.as_ref())
                    {
                        match client.request(&IpcRequest::PublishView {
                            view_id,
                            layout,
                            signals: worker_spec.signals.clone(),
                            samples: payload,
                        }) {
                            Ok(IpcResponse::Ok) => {
                                worker_status.lock().unwrap().samples += 1;
                                last_publish = Instant::now();
                            }
                            Ok(IpcResponse::Error { error }) => {
                                worker_status.lock().unwrap().last_error =
                                    Some(format!("publish_view: {error}"));
                                break;
                            }
                            Ok(other) => {
                                worker_status.lock().unwrap().last_error =
                                    Some(format!("unexpected publish response: {other:?}"));
                                break;
                            }
                            Err(error) => {
                                worker_status.lock().unwrap().last_error = Some(error.to_string());
                                break;
                            }
                        }
                    }
                }
                if empty {
                    thread::sleep(source.idle);
                }
            }
        })
        .map_err(|error| ToolError::runtime("cpu_monitor_start_failed", error.to_string(), None))?;
    ctx.cpu_monitor = Some(CpuMonitor {
        source_session,
        view_id,
        stop,
        status,
        worker: Some(worker),
    });
    Ok(ctx.cpu_monitor.as_ref().unwrap().status())
}

fn read_source(client: &mut RuntimeClient, source: Source) -> Result<Vec<u8>, String> {
    match source.arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => client
            .arm_rtt_read(
                source.session,
                source.clock_hz,
                source.ap,
                source.control,
                source.channel,
                u16::MAX,
            )
            .map(|reply| reply.data)
            .map_err(|error| error.to_string()),
        TargetArch::Riscv => client
            .read_rtt_with_options(
                source.session,
                source.hart,
                source.channel,
                Some(source.control),
                Some(u32::from(u16::MAX)),
            )
            .map_err(|error| error.to_string()),
        TargetArch::RawTap => Err("CPU trace monitor requires ARM or RISC-V".into()),
    }
}

#[cfg(test)]
mod tests;
