// SPDX-License-Identifier: BSD-3-Clause

//! Background ARM RTT drain. The session engine remains the only USB executor.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use probex_proto::SessionId;
use probex_runtime::{CoreKey, RttReadStatus, RuntimeClient};
use serde_json::{json, Value};

use crate::parse;
use crate::state::{McpContext, TargetArch};

use super::{session_id_arg, ToolAnnotations, ToolError, ToolSpec};

const MAX_STREAMS: usize = 16;
const MIN_CACHE_BYTES: usize = 16 * 1024;
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_CACHE_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_POLL_US: u32 = 500;
const MAX_READ_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy)]
struct Source {
    session: SessionId,
    core: CoreKey,
    arch: TargetArch,
    hart: Option<u32>,
    clock_hz: u32,
    ap: u8,
    control: u32,
    channel: u8,
    idle: Duration,
}

#[derive(Default)]
struct Stats {
    polls: u64,
    empty_polls: u64,
    max_chunk: usize,
    max_poll_gap_us: u64,
    backlog: bool,
    error: Option<Value>,
}

struct Stream {
    client: RuntimeClient,
    source: Source,
    stats: Arc<Mutex<Stats>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Stream {
    fn new(client: RuntimeClient, source: Source, capacity: usize) -> Result<Self, ToolError> {
        client
            .ensure_rtt_ring(source.session, source.core, source.channel, capacity)
            .map_err(ToolError::from_client)?;
        let stats = Arc::new(Mutex::new(Stats::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let worker_client = client.clone();
        let worker_stats = stats.clone();
        let worker_stop = stop.clone();
        let worker_source = source;
        let worker = thread::Builder::new()
            .name("probex-rtt-drain".into())
            .spawn(move || drain(worker_client, worker_source, &worker_stats, &worker_stop))
            .map_err(|err| ToolError::runtime("rtt_monitor_start_failed", err.to_string(), None))?;
        Ok(Self {
            client,
            source,
            stats,
            stop,
            worker: Some(worker),
        })
    }

    fn running(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }

    fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            worker.thread().unpark();
            let _ = worker.join();
        }
    }

    fn state(&self, stats: &Stats) -> &'static str {
        if stats.error.is_some() {
            "failed"
        } else if self.running() {
            "running"
        } else {
            "stopped"
        }
    }

    fn status(&self, id: u64) -> Value {
        let stats = self.stats.lock().unwrap();
        let ring = self
            .client
            .rtt_ring_status(self.source.session, self.source.core, self.source.channel)
            .unwrap_or(probex_runtime::RttRingStatus {
                generation: 0,
                head_offset: 0,
                tail_offset: 0,
                capacity: 4 * 1024 * 1024,
            });
        json!({
            "stream_id": id, "state": self.state(&stats),
            "session_id": self.source.session.0, "core": self.source.core,
            "arch": self.source.arch, "ap": self.source.ap, "hart": self.source.hart,
            "control_addr": format!("0x{:08x}", self.source.control), "channel": self.source.channel,
            "empty_poll_us": self.source.idle.as_micros() as u64,
            "buffer_bytes": ring.capacity,
            "cached_bytes": ring.head_offset.saturating_sub(ring.tail_offset),
            "received_bytes": ring.head_offset, "host_overwritten_bytes": ring.tail_offset,
            "generation": ring.generation.to_string(),
            "initial_cursor": ring.tail_offset.to_string(), "end_cursor": ring.head_offset.to_string(),
            "polls": stats.polls, "empty_polls": stats.empty_polls,
            "max_chunk_bytes": stats.max_chunk, "max_poll_gap_us": stats.max_poll_gap_us,
            "backlog_at_last_poll": stats.backlog, "target_dropped_bytes": Value::Null,
            "read_error": stats.error,
        })
    }

    fn read(&self, id: u64, args: &Value) -> Result<Value, ToolError> {
        let requested = parse::opt_u64(args, "cursor")?;
        let limit = parse::opt_u32(args, "max_bytes")?.unwrap_or(4096) as usize;
        if !(1..=MAX_READ_BYTES).contains(&limit) {
            return Err(ToolError::invalid_params(
                "max_bytes must be within 1–65536",
            ));
        }
        let stats = self.stats.lock().unwrap();
        let ring = self
            .client
            .rtt_ring_status(self.source.session, self.source.core, self.source.channel)
            .map_err(ToolError::from_client)?;
        if requested.is_some_and(|cursor| cursor > ring.head_offset) {
            return Err(ToolError::invalid_params(
                "cursor is beyond the received stream",
            ));
        }
        let read = self
            .client
            .rtt_ring_read(
                self.source.session,
                self.source.core,
                self.source.channel,
                Some(ring.generation),
                requested,
                limit,
            )
            .map_err(ToolError::from_client)?;
        let first = read.next_cursor.saturating_sub(read.bytes.len() as u64);
        Ok(json!({
            "stream_id": id, "state": self.state(&stats), "bytes": read.bytes.len(),
            "data_base64": parse::encode_base64(&read.bytes),
            "status": read_status(read.status), "generation": read.generation.to_string(),
            "first_cursor": first.to_string(), "next_cursor": read.next_cursor.to_string(),
            "oldest_cursor": ring.tail_offset.to_string(), "dropped_before": read.dropped_bytes
        }))
    }
}

fn read_status(status: RttReadStatus) -> &'static str {
    match status {
        RttReadStatus::Data => "data",
        RttReadStatus::Empty => "empty",
        RttReadStatus::GenerationChanged => "generation_changed",
        RttReadStatus::PatternMatched => "pattern_matched",
        RttReadStatus::TimedOut => "timed_out",
        RttReadStatus::Cancelled => "cancelled",
        RttReadStatus::InvalidPattern => "invalid_pattern",
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.stop();
    }
}

fn drain(mut client: RuntimeClient, source: Source, stats: &Mutex<Stats>, stop: &AtomicBool) {
    let mut last_poll = None::<Instant>;
    while !stop.load(Ordering::Relaxed) {
        let now = Instant::now();
        let gap_us = last_poll.map_or(0, |last| now.duration_since(last).as_micros() as u64);
        last_poll = Some(now);
        let reply = match source.arch {
            TargetArch::ArmSwd | TargetArch::ArmJtag => client
                .arm_rtt_read(
                    source.session,
                    source.clock_hz,
                    source.ap,
                    source.control,
                    source.channel,
                    u16::MAX,
                )
                .map(|reply| (reply.data, reply.peer_offset != reply.next_host_offset)),
            TargetArch::Riscv => client
                .read_rtt_with_options(
                    source.session,
                    source.hart,
                    source.channel,
                    Some(source.control),
                    Some(u32::from(u16::MAX)),
                )
                .map(|data| (data, false)),
            TargetArch::RawTap => Err(probex_proto::ClientError::Daemon(
                probex_proto::DaemonError::Other {
                    message: "RTT monitor requires an ARM or RISC-V debug session".into(),
                },
            )),
        };
        let mut stats = stats.lock().unwrap();
        stats.polls += 1;
        stats.max_poll_gap_us = stats.max_poll_gap_us.max(gap_us);
        let (data, backlog) = match reply {
            Ok(reply) => reply,
            Err(error) => {
                stats.error = Some(ToolError::from_client(error).to_mcp_value());
                break;
            }
        };
        let empty = data.is_empty();
        stats.empty_polls += u64::from(empty);
        stats.max_chunk = stats.max_chunk.max(data.len());
        stats.backlog = backlog;
        drop(stats);

        // Each read queues one probe operation. Busy streams requeue immediately.
        if empty {
            thread::park_timeout(source.idle);
        }
    }
}

#[derive(Default)]
pub(crate) struct RttStreams {
    next_id: u64,
    streams: BTreeMap<u64, Stream>,
}

impl RttStreams {
    pub(crate) fn ensure_not_draining(
        &self,
        session: u64,
        control: u32,
        channel: u8,
    ) -> Result<(), ToolError> {
        if let Some((&id, _)) = self.streams.iter().find(|(_, stream)| {
            stream.source.session.0 == session
                && stream.source.control == control
                && stream.source.channel == channel
                && stream.running()
        }) {
            return Err(ToolError::runtime(
                "rtt_in_use",
                format!("RTT channel is drained by stream {id}"),
                Some("Read probex_monitor by stream_id instead"),
            )
            .with_receipt(json!({"stream_id": id})));
        }
        Ok(())
    }

    pub(crate) fn stop_session(&mut self, id: u64) {
        for stream in self
            .streams
            .values_mut()
            .filter(|s| s.source.session.0 == id)
        {
            stream.stop();
        }
    }

    pub(crate) fn clear(&mut self) {
        self.streams.clear();
    }
}

pub(super) fn spec() -> ToolSpec {
    ToolSpec {
        name: "probex_monitor",
        description: "Drain an ARM or RISC-V SEGGER RTT up-channel into the unified Host ring in the background. Read the cache by byte cursor; stop preserves buffered data and close releases it.",
        input_schema: json!({
            "type": "object", "required": ["action"], "properties": {
                "action": { "enum": ["start", "read", "status", "stop", "close"] },
                "session_id": { "type": "integer" },
                "source": { "type": "object", "required": ["kind"], "properties": {
                    "kind": { "enum": ["rtt"] },
                    "ap": {"type": "integer"},
                    "control_addr": {"type": ["integer", "string"], "description": "RTT control block, or use the address scanned for this core."},
                    "hart": {"type": "integer", "description": "RISC-V hart for a unified RTT stream"},
                    "channel": {"type": "integer", "minimum": 0, "maximum": 15},
                    "poll_us": {"type": "integer", "minimum": 0, "maximum": 250000, "default": DEFAULT_POLL_US,
                                "description": "Delay after an empty device read. Reads returning data have no idle delay."}
                }},
                "stream_id": {"type": "integer"},
                "buffer_bytes": {"type": "integer", "minimum": MIN_CACHE_BYTES, "maximum": MAX_CACHE_BYTES, "default": DEFAULT_CACHE_BYTES},
                "cursor": {"type": ["integer", "string"], "description": "Next requested byte offset. Omit to start at the oldest buffered byte."},
                "max_bytes": {"type": "integer", "minimum": 1, "maximum": MAX_READ_BYTES, "default": 4096}
            }
        }),
        annotations: ToolAnnotations::control(false, false),
    }
}

fn start(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    if ctx
        .cpu_monitor
        .as_ref()
        .is_some_and(|monitor| monitor.running())
    {
        return Err(ToolError::runtime(
            "rtt_in_use",
            "CPU trace monitor is already consuming an RTT channel",
            Some("Stop probex_cpu_monitor before starting a raw RTT monitor"),
        ));
    }
    let sid = session_id_arg(ctx, args)?;
    let options = &args["source"];
    if options["kind"] != "rtt" {
        return Err(ToolError::invalid_params("source.kind must be 'rtt'"));
    }
    let capacity =
        parse::opt_u32(args, "buffer_bytes")?.map_or(DEFAULT_CACHE_BYTES, |n| n as usize);
    let poll_us = parse::opt_u32(options, "poll_us")?.unwrap_or(DEFAULT_POLL_US);
    let channel = parse::opt_u8(options, "channel")?.unwrap_or(0);
    if !(MIN_CACHE_BYTES..=MAX_CACHE_BYTES).contains(&capacity) || poll_us > 250_000 || channel > 15
    {
        return Err(ToolError::invalid_params(
            "RTT monitor buffer_bytes, poll_us or channel is outside its allowed range",
        ));
    }
    let session = ctx.session_mut(sid)?;
    let arch = session.arch;
    if arch == TargetArch::RawTap {
        return Err(ToolError::runtime(
            "wrong_mode",
            "Background RTT drain requires an ARM or RISC-V debug session",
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
    let control = parse::opt_u32(options, "control_addr")?
        .or(cached_control)
        .ok_or_else(|| {
            ToolError::runtime(
                "rtt_not_scanned",
                "No RTT control block is cached for this core",
                Some("Pass control_addr or run probex_rtt action='scan' for the selected core"),
            )
        })?;
    let core = match arch {
        TargetArch::ArmSwd | TargetArch::ArmJtag => CoreKey::ArmAp(ap),
        TargetArch::Riscv => CoreKey::RiscvHart(hart),
        TargetArch::RawTap => unreachable!(),
    };
    let source = Source {
        session: SessionId(sid),
        core,
        arch,
        hart: (arch == TargetArch::Riscv).then_some(hart),
        clock_hz: session.clock_hz,
        ap,
        control,
        channel,
        idle: Duration::from_micros(u64::from(poll_us)),
    };
    ctx.rtt_streams.ensure_not_draining(sid, control, channel)?;
    if ctx.rtt_streams.streams.len() >= MAX_STREAMS {
        return Err(ToolError::runtime(
            "monitor_limit",
            "Close a buffered RTT stream before starting another",
            None,
        ));
    }
    let stream = Stream::new(ctx.client.clone(), source, capacity)?;
    ctx.rtt_streams.next_id += 1;
    let id = ctx.rtt_streams.next_id;
    let mut status = stream.status(id);
    status["initial_cursor"] = json!("0");
    ctx.rtt_streams.streams.insert(id, stream);
    Ok(status)
}

pub(super) fn handle(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let action = parse::opt_str(args, "action")
        .ok_or_else(|| ToolError::invalid_params("monitor action is required"))?;
    if action == "start" {
        return start(ctx, args);
    }
    let id = parse::req_u64(args, "stream_id")?;
    let streams = &mut ctx.rtt_streams.streams;
    let missing = || {
        ToolError::runtime(
            "stream_not_found",
            format!("No RTT stream with id {id}"),
            None,
        )
    };
    if action == "close" {
        drop(streams.remove(&id).ok_or_else(missing)?);
        return Ok(json!({"stream_id": id, "state": "closed"}));
    }
    let stream = streams.get_mut(&id).ok_or_else(missing)?;
    match action {
        "status" => Ok(stream.status(id)),
        "read" => stream.read(id, args),
        "stop" => {
            stream.stop();
            Ok(stream.status(id))
        }
        _ => Err(ToolError::invalid_params(format!(
            "unknown monitor action '{action}'"
        ))),
    }
}
