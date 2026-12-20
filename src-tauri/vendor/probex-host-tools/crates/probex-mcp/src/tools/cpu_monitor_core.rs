// SPDX-License-Identifier: BSD-3-Clause

use std::collections::{BTreeMap, HashMap};

use serde_json::{json, Value};

use crate::cpu_trace::{CpuTraceEvent, CpuTraceEventKind, CPU_TRACE_TASK_NONE};

const MAX_SPANS: usize = 256;

#[derive(Clone, Debug)]
pub(super) struct CpuTask {
    pub(super) id: u16,
    pub(super) label: String,
    pub(super) color: String,
}

#[derive(Clone)]
pub(super) struct CpuSpec {
    pub(super) trace_hz: u32,
    pub(super) idle_task_id: u16,
    pub(super) include_stats: bool,
    pub(super) tasks: Vec<CpuTask>,
    pub(super) signals: Value,
    pub(super) layout: Value,
}

#[derive(Default)]
pub(super) struct Aggregator {
    base_cycles: Option<u64>,
    window_start: Option<u64>,
    last_cycles: u64,
    current_task: Option<u16>,
    task_start: Option<u64>,
    isr_start: Option<u64>,
    task_cycles: HashMap<u16, u64>,
    isr_cycles: u64,
    context_switches: u64,
    spans: Vec<Span>,
    sequence: u64,
}

#[derive(Clone)]
struct Span {
    start_cycles: u64,
    end_cycles: u64,
    lane: String,
    label: String,
}

impl Aggregator {
    pub(super) fn feed(&mut self, event: CpuTraceEvent, spec: &CpuSpec) {
        let ts = event.timestamp_cycles;
        if self.base_cycles.is_none() {
            self.base_cycles = Some(ts);
            self.window_start = Some(ts);
        }
        if ts < self.last_cycles {
            return;
        }
        self.last_cycles = ts;
        match event.kind {
            CpuTraceEventKind::TaskSwitch => {
                self.close_task(ts, spec);
                self.current_task = Some(if event.task_id == CPU_TRACE_TASK_NONE {
                    spec.idle_task_id
                } else {
                    event.task_id
                });
                self.task_start = Some(ts);
                self.context_switches += 1;
            }
            CpuTraceEventKind::TaskReady => {}
            CpuTraceEventKind::TaskBlocked | CpuTraceEventKind::TaskSuspended => {
                self.close_task(ts, spec);
                self.current_task = None;
                self.task_start = None;
            }
            CpuTraceEventKind::IsrEnter => {
                self.close_task(ts, spec);
                self.isr_start = Some(ts);
            }
            CpuTraceEventKind::IsrExit => {
                if let Some(start) = self.isr_start.take() {
                    self.isr_cycles = self.isr_cycles.saturating_add(ts.saturating_sub(start));
                    self.spans.push(Span {
                        start_cycles: start,
                        end_cycles: ts,
                        lane: format!("ISR{}", event.arg),
                        label: format!("ISR {}", event.arg),
                    });
                    self.spans.truncate(MAX_SPANS);
                }
                self.task_start = Some(ts);
            }
            CpuTraceEventKind::Marker | CpuTraceEventKind::Unknown(_) => {}
        }
    }

    fn close_task(&mut self, ts: u64, spec: &CpuSpec) {
        if let (Some(task), Some(start)) = (self.current_task, self.task_start) {
            let duration = ts.saturating_sub(start);
            *self.task_cycles.entry(task).or_insert(0) += duration;
            self.spans.push(Span {
                start_cycles: start,
                end_cycles: ts,
                lane: task_lane(task, spec),
                label: task_lane(task, spec),
            });
            self.spans.truncate(MAX_SPANS);
        }
        self.task_start = None;
    }

    pub(super) fn emit(
        &mut self,
        spec: &CpuSpec,
        force: bool,
        stats: Option<&StatsReading>,
    ) -> Option<(Value, Value)> {
        let start = self.window_start?;
        let end = self.last_cycles;
        if !force && end.saturating_sub(start) == 0 {
            return None;
        }
        let empty_window = end.saturating_sub(start) == 0;
        self.close_task(end, spec);
        let in_isr = self.isr_start.is_some();
        if let Some(isr_start) = self.isr_start {
            self.isr_cycles = self
                .isr_cycles
                .saturating_add(end.saturating_sub(isr_start));
            self.isr_start = Some(end);
        }
        if !in_isr && self.current_task.is_some() {
            self.task_start = Some(end);
        }
        let window_cycles = end.saturating_sub(start).max(1);
        let mut task_percent = BTreeMap::new();
        for task in &spec.tasks {
            let cycles = self.task_cycles.get(&task.id).copied().unwrap_or(0);
            task_percent.insert(task.id, cycles as f64 * 100.0 / window_cycles as f64);
        }
        let idle = task_percent
            .get(&spec.idle_task_id)
            .copied()
            .unwrap_or(0.0)
            .clamp(0.0, 100.0);
        let isr = self.isr_cycles as f64 * 100.0 / window_cycles as f64;
        let busy_cycles = self
            .task_cycles
            .iter()
            .filter(|(task, _)| **task != spec.idle_task_id)
            .map(|(_, cycles)| *cycles)
            .sum::<u64>()
            .saturating_add(self.isr_cycles);
        let cpu = (busy_cycles as f64 * 100.0 / window_cycles as f64).clamp(0.0, 100.0);
        let switches_per_s =
            self.context_switches as f64 * f64::from(spec.trace_hz) / window_cycles as f64;
        let t_ms = end.saturating_sub(self.base_cycles.unwrap_or(start)) as f64 * 1000.0
            / f64::from(spec.trace_hz);
        let mut values = if empty_window {
            vec![Value::Null; 4 + spec.tasks.len()]
        } else {
            let mut values = vec![json!(cpu), json!(isr), json!(switches_per_s), json!(idle)];
            for task in &spec.tasks {
                values.push(json!(task_percent.get(&task.id).copied().unwrap_or(0.0)));
            }
            values
        };
        if spec.include_stats {
            values.push(stats.map_or(Value::Null, |stats| json!(stats.stack_free)));
            values.push(stats.map_or(Value::Null, |stats| json!(stats.heap_used)));
            values.push(stats.map_or(Value::Null, |stats| json!(stats.isr_latency_us)));
        }
        let sample = json!({
            "seq": self.sequence + 1,
            "window": self.sequence + 1,
            "t_ms": t_ms,
            "values": values,
        });
        self.sequence += 1;
        let spans: Vec<Value> = self
            .spans
            .iter()
            .filter(|span| span.end_cycles >= start)
            .map(|span| {
                json!({
                    "start_ms": span.start_cycles.saturating_sub(self.base_cycles.unwrap_or(start)) as f64 * 1000.0 / f64::from(spec.trace_hz),
                    "end_ms": span.end_cycles.saturating_sub(self.base_cycles.unwrap_or(start)) as f64 * 1000.0 / f64::from(spec.trace_hz),
                    "lane": span.lane,
                    "label": span.label,
                })
            })
            .collect();
        let payload = json!({
            "samples": [sample],
            "trace": {"clock_id": "cpu-trace", "spans": spans},
            "snapshot": Value::Null,
        });
        self.window_start = Some(end);
        self.task_cycles.clear();
        self.isr_cycles = 0;
        self.context_switches = 0;
        self.spans.clear();
        Some((spec.layout.clone(), payload))
    }
}

fn task_lane(id: u16, spec: &CpuSpec) -> String {
    if id == CPU_TRACE_TASK_NONE {
        return "Idle".into();
    }
    spec.tasks
        .iter()
        .find(|task| task.id == id)
        .map_or_else(|| format!("Task{id}"), |task| task.label.clone())
}

pub(super) fn task_signal_id(id: u16) -> String {
    format!("task_{id}")
}

#[derive(Clone, Copy, Debug)]
pub(super) struct StatsReading {
    pub(super) stack_free: f64,
    pub(super) heap_used: f64,
    pub(super) isr_latency_us: f64,
}

pub(super) fn parse_stats(bytes: &[u8], trace_hz: u32) -> Option<StatsReading> {
    if bytes.len() < 192
        || u32::from_le_bytes(bytes[0..4].try_into().ok()?) != 0x5343_5850
        || u16::from_le_bytes(bytes[4..6].try_into().ok()?) != 1
    {
        return None;
    }
    let stack_free = u32::from_le_bytes(bytes[60..64].try_into().ok()?) as f64;
    let heap_used_bytes = u32::from_le_bytes(bytes[64..68].try_into().ok()?) as f64;
    let heap_free_bytes = u32::from_le_bytes(bytes[68..72].try_into().ok()?) as f64;
    let heap_total = heap_used_bytes + heap_free_bytes;
    let heap_used = if heap_total > 0. {
        heap_used_bytes * 100. / heap_total
    } else {
        0.
    };
    let stats_clock_hz = u32::from_le_bytes(bytes[16..20].try_into().ok()?);
    let clock_hz = if stats_clock_hz == 0 {
        trace_hz
    } else {
        stats_clock_hz
    };
    let latency_cycles = u64::from_le_bytes(bytes[48..56].try_into().ok()?);
    let isr_latency_us = latency_cycles as f64 * 1_000_000. / f64::from(clock_hz.max(1));
    Some(StatsReading {
        stack_free,
        heap_used,
        isr_latency_us,
    })
}
