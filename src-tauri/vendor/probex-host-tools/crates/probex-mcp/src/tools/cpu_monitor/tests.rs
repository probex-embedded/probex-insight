// SPDX-License-Identifier: BSD-3-Clause

use super::*;
use crate::cpu_trace::{CpuTraceEvent, CpuTraceEventKind, CPU_TRACE_TASK_NONE};

fn spec() -> CpuSpec {
    build_spec(
        &json!({
            "tasks": [{"id":0,"label":"Idle"},{"id":1,"label":"Motor"}],
            "idle_task_id": 0,
            "trace_hz": 1000
        }),
        false,
    )
    .unwrap()
}

#[test]
fn aggregator_produces_cpu_and_task_percentages() {
    let spec = spec();
    let mut aggregator = Aggregator::default();
    for (kind, task, cycles) in [
        (CpuTraceEventKind::TaskSwitch, 1, 0),
        (CpuTraceEventKind::IsrEnter, 0, 300),
        (CpuTraceEventKind::IsrExit, 0, 400),
        (CpuTraceEventKind::TaskSwitch, 0, 600),
        (CpuTraceEventKind::TaskSwitch, 1, 800),
    ] {
        aggregator.feed(
            CpuTraceEvent {
                kind,
                sequence: 1,
                timestamp_cycles: cycles,
                task_id: task,
                core_id: 0,
                state: 1,
                arg: 0,
            },
            &spec,
        );
    }
    let (_, payload) = aggregator.emit(&spec, true, None).unwrap();
    let sample = &payload["samples"][0];
    assert!(sample["values"][0].as_f64().unwrap() > 0.0);
    assert_eq!(sample["values"][1].as_f64(), Some(12.5));
    assert!(!payload["trace"]["spans"].as_array().unwrap().is_empty());
}

#[test]
fn stats_values_follow_signal_order_and_idle_without_idle_event_is_not_100_percent() {
    let spec = build_spec(
        &json!({
            "tasks": [{"id":0,"label":"Idle"},{"id":1,"label":"Motor"}],
            "idle_task_id": 0,
            "trace_hz": 1000
        }),
        true,
    )
    .unwrap();
    let ids: Vec<_> = spec
        .signals
        .as_array()
        .unwrap()
        .iter()
        .map(|signal| signal["id"].as_str().unwrap())
        .collect();
    assert_eq!(&ids[4..7], &["task_0", "task_1", "stack_free"]);
    let mut aggregator = Aggregator::default();
    aggregator.feed(
        CpuTraceEvent {
            kind: CpuTraceEventKind::TaskSwitch,
            sequence: 1,
            timestamp_cycles: 0,
            task_id: 1,
            core_id: 0,
            state: 1,
            arg: 0,
        },
        &spec,
    );
    aggregator.feed(
        CpuTraceEvent {
            kind: CpuTraceEventKind::TaskBlocked,
            sequence: 2,
            timestamp_cycles: 500,
            task_id: 1,
            core_id: 0,
            state: 3,
            arg: 0,
        },
        &spec,
    );
    aggregator.feed(
        CpuTraceEvent {
            kind: CpuTraceEventKind::Marker,
            sequence: 3,
            timestamp_cycles: 1000,
            task_id: CPU_TRACE_TASK_NONE,
            core_id: 0,
            state: 0,
            arg: 0,
        },
        &spec,
    );
    let stats = StatsReading {
        stack_free: 420.0,
        heap_used: 28.0,
        isr_latency_us: 1200.0,
    };
    let (_, payload) = aggregator.emit(&spec, true, Some(&stats)).unwrap();
    let values = payload["samples"][0]["values"].as_array().unwrap();
    assert_eq!(values[4], 0.0);
    assert_eq!(values[5].as_f64(), Some(50.0));
    assert_eq!(values[6].as_f64(), Some(420.0));
    assert_eq!(values[7].as_f64(), Some(28.0));
    assert_eq!(values[8].as_f64(), Some(1200.0));
    assert!(values[0].as_f64().unwrap() < 100.0);
}

#[test]
fn spans_use_the_same_absolute_time_base_as_sample_time() {
    let spec = spec();
    let mut aggregator = Aggregator::default();
    for (sequence, cycles, task) in [(1, 5000, 1), (2, 5100, 0), (3, 5200, 1)] {
        aggregator.feed(
            CpuTraceEvent {
                kind: CpuTraceEventKind::TaskSwitch,
                sequence,
                timestamp_cycles: cycles,
                task_id: task,
                core_id: 0,
                state: 1,
                arg: 0,
            },
            &spec,
        );
    }
    let (_, first) = aggregator.emit(&spec, true, None).unwrap();
    let first_span = &first["trace"]["spans"][0];
    assert_eq!(first_span["start_ms"].as_f64(), Some(0.0));
    aggregator.feed(
        CpuTraceEvent {
            kind: CpuTraceEventKind::TaskSwitch,
            sequence: 4,
            timestamp_cycles: 5300,
            task_id: 2,
            core_id: 0,
            state: 1,
            arg: 0,
        },
        &spec,
    );
    let (_, second) = aggregator.emit(&spec, true, None).unwrap();
    let spans = second["trace"]["spans"].as_array().unwrap();
    assert_eq!(spans[0]["start_ms"].as_f64(), Some(200.0));
}

#[test]
fn stats_clock_field_wins_over_external_trace_rate() {
    let mut bytes = vec![0u8; 192];
    bytes[0..4].copy_from_slice(&0x5343_5850u32.to_le_bytes());
    bytes[4..6].copy_from_slice(&1u16.to_le_bytes());
    bytes[16..20].copy_from_slice(&2_000_000u32.to_le_bytes());
    bytes[48..56].copy_from_slice(&1000u64.to_le_bytes());
    let stats = parse_stats(&bytes, 1_000_000).unwrap();
    assert_eq!(stats.isr_latency_us, 500.0);
}

fn stats_bytes(sequence: u64, stack_free: u32) -> Vec<u8> {
    let mut bytes = vec![0u8; 192];
    bytes[0..4].copy_from_slice(&0x5343_5850u32.to_le_bytes());
    bytes[4..6].copy_from_slice(&1u16.to_le_bytes());
    bytes[8..16].copy_from_slice(&sequence.to_le_bytes());
    bytes[16..20].copy_from_slice(&1_000_000u32.to_le_bytes());
    bytes[60..64].copy_from_slice(&stack_free.to_le_bytes());
    bytes[64..68].copy_from_slice(&25u32.to_le_bytes());
    bytes[68..72].copy_from_slice(&75u32.to_le_bytes());
    bytes
}

#[test]
fn stats_retry_rolls_forward_to_the_new_stable_snapshot() {
    let mut reads = [
        stats_bytes(10, 420),
        stats_bytes(11, 512),
        stats_bytes(11, 512),
    ]
    .into_iter();
    let stats = read_stable_stats(|| Ok(reads.next().unwrap()), 1_000_000).unwrap();
    assert_eq!(stats.stack_free, 512.0);
    assert_eq!(stats.heap_used, 25.0);
}

#[test]
fn stats_retry_rejects_a_snapshot_that_never_settles() {
    let mut reads = [
        stats_bytes(10, 420),
        stats_bytes(11, 512),
        stats_bytes(12, 640),
        stats_bytes(13, 680),
    ]
    .into_iter();
    let error = read_stable_stats(|| Ok(reads.next().unwrap()), 1_000_000).unwrap_err();
    assert_eq!(error, "CPU stats changed during read");
}

#[test]
fn silent_stats_window_publishes_nulls_instead_of_zero_percent() {
    let spec = build_spec(
        &json!({
            "tasks": [{"id":0,"label":"Idle"},{"id":1,"label":"Motor"}],
            "idle_task_id": 0,
            "trace_hz": 1000
        }),
        true,
    )
    .unwrap();
    let mut aggregator = Aggregator::default();
    aggregator.feed(
        CpuTraceEvent {
            kind: CpuTraceEventKind::TaskSwitch,
            sequence: 1,
            timestamp_cycles: 0,
            task_id: 1,
            core_id: 0,
            state: 1,
            arg: 0,
        },
        &spec,
    );
    let stats = StatsReading {
        stack_free: 420.0,
        heap_used: 25.0,
        isr_latency_us: 1.2,
    };
    let (_, payload) = aggregator.emit(&spec, true, Some(&stats)).unwrap();
    let values = payload["samples"][0]["values"].as_array().unwrap();
    assert!(values[..6].iter().all(serde_json::Value::is_null));
    assert_eq!(values[6], 420.0);
    assert_eq!(values[7], 25.0);
    assert_eq!(values[8], 1.2);
}

#[test]
fn isr_interval_is_not_double_counted_into_task_time() {
    let spec = spec();
    let mut aggregator = Aggregator::default();
    for (kind, sequence, cycles, task) in [
        (CpuTraceEventKind::TaskSwitch, 1, 0, 1),
        (CpuTraceEventKind::IsrEnter, 2, 100, 0),
        (CpuTraceEventKind::Marker, 3, 300, 0),
    ] {
        aggregator.feed(
            CpuTraceEvent {
                kind,
                sequence,
                timestamp_cycles: cycles,
                task_id: task,
                core_id: 0,
                state: 1,
                arg: 0,
            },
            &spec,
        );
    }
    let (_, payload) = aggregator.emit(&spec, true, None).unwrap();
    let values = payload["samples"][0]["values"].as_array().unwrap();
    assert!((values[5].as_f64().unwrap() - 33.333).abs() < 0.01);
    assert!((values[1].as_f64().unwrap() - 66.666).abs() < 0.01);
}
