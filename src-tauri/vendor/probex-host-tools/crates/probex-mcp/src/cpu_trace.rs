// SPDX-License-Identifier: BSD-3-Clause

//! Fixed-size ProbeX CPU trace records and stream decoding.
//!
//! The target-side ABI is defined by `firmware/include/probex_cpu_trace.h`.
//! Records are intentionally small and self-identifying so an RTT consumer can
//! resynchronize after a partial read or a dropped byte.

use serde::{Deserialize, Serialize};

pub const CPU_TRACE_MAGIC: u32 = 0x5443_5850; // "PXCT", little-endian
pub const CPU_TRACE_VERSION: u16 = 1;
pub const CPU_TRACE_RECORD_BYTES: usize = 32;
pub const CPU_TRACE_TASK_NONE: u16 = u16::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CpuTraceEventKind {
    TaskSwitch,
    IsrEnter,
    IsrExit,
    Marker,
    TaskReady,
    TaskBlocked,
    TaskSuspended,
    Unknown(u16),
}

impl CpuTraceEventKind {
    fn from_raw(value: u16) -> Self {
        match value {
            1 => Self::TaskSwitch,
            2 => Self::IsrEnter,
            3 => Self::IsrExit,
            4 => Self::Marker,
            5 => Self::TaskReady,
            6 => Self::TaskBlocked,
            7 => Self::TaskSuspended,
            other => Self::Unknown(other),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CpuTraceEvent {
    pub kind: CpuTraceEventKind,
    pub sequence: u64,
    pub timestamp_cycles: u64,
    pub task_id: u16,
    pub core_id: u8,
    pub state: u8,
    pub arg: u32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CpuTraceStats {
    pub events: u64,
    pub lost_records: u64,
    pub duplicate_records: u64,
    pub malformed_records: u64,
    pub ignored_bytes: u64,
    pub buffered_bytes: usize,
}

#[derive(Debug, Default)]
pub struct CpuTraceDecoder {
    buffer: Vec<u8>,
    expected_sequence: Option<u64>,
    stats: CpuTraceStats,
}

impl CpuTraceDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stats(&self) -> CpuTraceStats {
        CpuTraceStats {
            buffered_bytes: self.buffer.len(),
            ..self.stats
        }
    }

    pub fn reset(&mut self) {
        self.buffer.clear();
        self.expected_sequence = None;
        self.stats = CpuTraceStats::default();
    }

    /// Feed arbitrary RTT bytes and return every complete, valid record.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<CpuTraceEvent> {
        self.buffer.extend_from_slice(bytes);
        let mut events = Vec::new();
        loop {
            while self.buffer.len() >= 4
                && u32::from_le_bytes(self.buffer[..4].try_into().expect("four bytes"))
                    != CPU_TRACE_MAGIC
            {
                self.buffer.remove(0);
                self.stats.ignored_bytes += 1;
            }
            if self.buffer.len() < CPU_TRACE_RECORD_BYTES {
                break;
            }
            let record = &self.buffer[..CPU_TRACE_RECORD_BYTES];
            let version = u16::from_le_bytes(record[4..6].try_into().expect("two bytes"));
            if version != CPU_TRACE_VERSION {
                self.buffer.drain(..CPU_TRACE_RECORD_BYTES);
                self.stats.malformed_records += 1;
                continue;
            }
            let sequence = u64::from_le_bytes(record[8..16].try_into().expect("eight bytes"));
            let event = CpuTraceEvent {
                kind: CpuTraceEventKind::from_raw(u16::from_le_bytes(
                    record[6..8].try_into().expect("two bytes"),
                )),
                sequence,
                timestamp_cycles: u64::from_le_bytes(
                    record[16..24].try_into().expect("eight bytes"),
                ),
                task_id: u16::from_le_bytes(record[24..26].try_into().expect("two bytes")),
                core_id: record[26],
                state: record[27],
                arg: u32::from_le_bytes(record[28..32].try_into().expect("four bytes")),
            };
            self.buffer.drain(..CPU_TRACE_RECORD_BYTES);
            self.stats.events += 1;
            if let Some(expected) = self.expected_sequence {
                if sequence > expected {
                    self.stats.lost_records += sequence - expected;
                } else if sequence < expected {
                    self.stats.duplicate_records += 1;
                    events.push(event);
                    continue;
                }
            }
            self.expected_sequence = Some(sequence.saturating_add(1));
            events.push(event);
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(sequence: u64, kind: u16, cycles: u64, task: u16, core: u8) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(CPU_TRACE_RECORD_BYTES);
        bytes.extend_from_slice(&CPU_TRACE_MAGIC.to_le_bytes());
        bytes.extend_from_slice(&CPU_TRACE_VERSION.to_le_bytes());
        bytes.extend_from_slice(&kind.to_le_bytes());
        bytes.extend_from_slice(&sequence.to_le_bytes());
        bytes.extend_from_slice(&cycles.to_le_bytes());
        bytes.extend_from_slice(&task.to_le_bytes());
        bytes.push(core);
        bytes.push(1);
        bytes.extend_from_slice(&7u32.to_le_bytes());
        bytes
    }

    #[test]
    fn partial_records_are_buffered_until_complete() {
        let mut decoder = CpuTraceDecoder::new();
        let bytes = record(1, 1, 100, 3, 0);
        assert!(decoder.feed(&bytes[..13]).is_empty());
        assert_eq!(decoder.stats().buffered_bytes, 13);
        let events = decoder.feed(&bytes[13..]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, CpuTraceEventKind::TaskSwitch);
        assert_eq!(events[0].task_id, 3);
        assert_eq!(decoder.stats().lost_records, 0);
    }

    #[test]
    fn gap_and_duplicate_sequences_are_reported() {
        let mut decoder = CpuTraceDecoder::new();
        let events = decoder.feed(
            &[
                record(1, 1, 100, 1, 0),
                record(4, 2, 200, 0, 0),
                record(4, 2, 201, 0, 0),
            ]
            .concat(),
        );
        assert_eq!(events.len(), 3);
        let stats = decoder.stats();
        assert_eq!(stats.lost_records, 2);
        assert_eq!(stats.duplicate_records, 1);
    }

    #[test]
    fn resynchronizes_after_noise_and_invalid_version() {
        let mut decoder = CpuTraceDecoder::new();
        let mut bad = record(1, 1, 100, 1, 0);
        bad[4] = 9;
        let events = decoder.feed(&[b"noise".as_slice(), &bad, &record(1, 1, 100, 1, 0)].concat());
        assert_eq!(events.len(), 1);
        assert_eq!(decoder.stats().malformed_records, 1);
        assert!(decoder.stats().ignored_bytes > 0);
    }
}

/// Minimal SystemView decoder used by the ProbeX CPU monitor.
///
/// It auto-detects the 16-byte bench format and the common variable-length
/// SystemView event records. It is an adapter, not a claim of complete
/// Percepio protocol coverage.
#[derive(Debug, Default)]
pub struct SystemViewDecoder {
    buffer: Vec<u8>,
    sequence: u64,
    timestamp: u64,
    stats: CpuTraceStats,
}

impl SystemViewDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stats(&self) -> CpuTraceStats {
        CpuTraceStats {
            buffered_bytes: self.buffer.len(),
            ..self.stats
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Vec<CpuTraceEvent> {
        self.buffer.extend_from_slice(bytes);
        let mut events = Vec::new();
        loop {
            if self.buffer.is_empty() {
                break;
            }
            if self.fixed_record_available() {
                let record = &self.buffer[..16];
                let id = u16::from_le_bytes(record[0..2].try_into().expect("two bytes"));
                let timestamp = u32::from_le_bytes(record[4..8].try_into().expect("four bytes"));
                let a0 = u32::from_le_bytes(record[8..12].try_into().expect("four bytes"));
                let a1 = u32::from_le_bytes(record[12..16].try_into().expect("four bytes"));
                let (kind, task_id, state, arg) = match id {
                    0x0004 => (
                        CpuTraceEventKind::TaskSwitch,
                        u16::try_from(a0).unwrap_or(CPU_TRACE_TASK_NONE),
                        1,
                        0,
                    ),
                    0x0005 => (
                        CpuTraceEventKind::TaskBlocked,
                        u16::try_from(a0).unwrap_or(CPU_TRACE_TASK_NONE),
                        3,
                        0,
                    ),
                    0x0002 => (CpuTraceEventKind::IsrEnter, CPU_TRACE_TASK_NONE, 1, a0),
                    0x0003 => (CpuTraceEventKind::IsrExit, CPU_TRACE_TASK_NONE, 2, a0),
                    0x0010 => (CpuTraceEventKind::TaskSwitch, CPU_TRACE_TASK_NONE, 1, 0),
                    0x0016 | 0x000a => (
                        CpuTraceEventKind::Marker,
                        CPU_TRACE_TASK_NONE,
                        0,
                        u32::from(id),
                    ),
                    _ => (CpuTraceEventKind::Unknown(id), CPU_TRACE_TASK_NONE, 0, a1),
                };
                self.buffer.drain(..16);
                self.timestamp = self.unwrap_timestamp(timestamp);
                self.sequence += 1;
                events.push(CpuTraceEvent {
                    kind,
                    sequence: self.sequence,
                    timestamp_cycles: self.timestamp,
                    task_id,
                    core_id: 0,
                    state,
                    arg,
                });
                self.stats.events += 1;
                continue;
            }

            let Some((kind, task_id, state, arg, delta, consumed)) = self.variable_record() else {
                let id = *self.buffer.first().expect("non-empty buffer");
                if Self::known_variable_event(id) {
                    break;
                }
                self.buffer.remove(0);
                self.stats.ignored_bytes += 1;
                self.stats.malformed_records += 1;
                continue;
            };
            self.buffer.drain(..consumed);
            self.timestamp = self.timestamp.saturating_add(delta);
            self.sequence += 1;
            events.push(CpuTraceEvent {
                kind,
                sequence: self.sequence,
                timestamp_cycles: self.timestamp,
                task_id,
                core_id: 0,
                state,
                arg,
            });
            self.stats.events += 1;
        }
        events
    }

    fn known_variable_event(id: u8) -> bool {
        matches!(id, 0 | 2 | 3 | 4 | 5 | 6 | 7 | 10 | 11 | 12 | 13 | 17)
    }

    fn fixed_record_available(&self) -> bool {
        self.buffer.len() >= 16
            && self.buffer[1] == 0
            && self.buffer[2] == 0
            && self.buffer[3] == 0
            && u16::from_le_bytes(self.buffer[0..2].try_into().expect("two bytes")) < 24
    }

    fn unwrap_timestamp(&self, raw: u32) -> u64 {
        let low = self.timestamp as u32;
        if self.timestamp == 0 {
            u64::from(raw)
        } else if raw < low {
            self.timestamp
                .saturating_add((1u64 << 32) - u64::from(low))
                .saturating_add(u64::from(raw))
        } else {
            self.timestamp
                .saturating_sub(u64::from(low))
                .saturating_add(u64::from(raw))
        }
    }

    fn variable_record(&self) -> Option<(CpuTraceEventKind, u16, u8, u32, u64, usize)> {
        let id = *self.buffer.first()?;
        let mut position = 1;
        let (kind, task_id, state, arg, payload_values) = match id {
            0 | 3 | 5 | 10 | 11 | 17 => {
                let kind = match id {
                    3 => CpuTraceEventKind::IsrExit,
                    5 => CpuTraceEventKind::TaskBlocked,
                    10 | 11 => CpuTraceEventKind::Marker,
                    17 => CpuTraceEventKind::TaskSwitch,
                    _ => CpuTraceEventKind::Marker,
                };
                (
                    kind,
                    CPU_TRACE_TASK_NONE,
                    if id == 3 || id == 5 { 2 } else { 1 },
                    0,
                    0,
                )
            }
            2 | 4 | 6 | 7 | 12 | 13 => {
                let (first, next) = self.varint(position)?;
                position = next;
                if id == 7 {
                    let (second, next) = self.varint(position)?;
                    position = next;
                    (
                        CpuTraceEventKind::TaskBlocked,
                        u16::try_from(first).unwrap_or(CPU_TRACE_TASK_NONE),
                        3,
                        second,
                        1,
                    )
                } else {
                    let kind = match id {
                        2 => CpuTraceEventKind::IsrEnter,
                        4 => CpuTraceEventKind::TaskSwitch,
                        6 => CpuTraceEventKind::TaskReady,
                        _ => CpuTraceEventKind::Marker,
                    };
                    (
                        kind,
                        u16::try_from(first).unwrap_or(CPU_TRACE_TASK_NONE),
                        1,
                        if id == 2 { first } else { 0 },
                        1,
                    )
                }
            }
            _ => return None,
        };
        let (delta, end) = self.varint(position)?;
        if payload_values == 0 && position != 1 {
            return None;
        }
        let _ = state;
        Some((kind, task_id, state, arg, u64::from(delta), end))
    }

    fn varint(&self, mut position: usize) -> Option<(u32, usize)> {
        let mut value = 0u32;
        for shift in (0..35).step_by(7) {
            let byte = *self.buffer.get(position)?;
            position += 1;
            value |= u32::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Some((value, position));
            }
        }
        None
    }
}

#[cfg(test)]
mod systemview_tests {
    use super::*;

    fn record(id: u16, timestamp: u32, a0: u32, a1: u32) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(16);
        bytes.extend_from_slice(&id.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&timestamp.to_le_bytes());
        bytes.extend_from_slice(&a0.to_le_bytes());
        bytes.extend_from_slice(&a1.to_le_bytes());
        bytes
    }

    #[test]
    fn decodes_systemview_task_and_isr_records() {
        let mut decoder = SystemViewDecoder::new();
        let events = decoder.feed(
            &[
                record(0x0016, 100, 0, 0),
                record(0x000a, 200, 0, 0),
                record(0x0004, 350, 0x11, 0),
                record(0x0002, 400, 0x11, 0),
                record(0x0003, 425, 0x11, 0),
                record(0x0005, 500, 0x11, 0),
                record(0x0010, 600, 0, 0),
            ]
            .concat(),
        );
        assert_eq!(events.len(), 7);
        assert_eq!(events[2].kind, CpuTraceEventKind::TaskSwitch);
        assert_eq!(events[2].task_id, 0x11);
        assert_eq!(events[3].kind, CpuTraceEventKind::IsrEnter);
        assert_eq!(events[4].kind, CpuTraceEventKind::IsrExit);
        assert_eq!(events[6].task_id, CPU_TRACE_TASK_NONE);
        assert_eq!(decoder.stats().events, 7);
    }

    #[test]
    fn resynchronizes_after_unknown_variable_event() {
        let mut decoder = SystemViewDecoder::new();
        let events = decoder.feed(&[0x7f, 4, 1, 10]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].task_id, 1);
        assert!(decoder.stats().ignored_bytes >= 1);
    }

    #[test]
    fn decodes_variable_length_systemview_packets() {
        let mut decoder = SystemViewDecoder::new();
        // TASK_START_EXEC(task=1, dt=10), ISR_ENTER(vector=15, dt=5),
        // ISR_EXIT(dt=8), TASK_STOP_EXEC(dt=3), IDLE(dt=20)
        let events = decoder.feed(&[4, 1, 10, 2, 15, 5, 3, 8, 5, 3, 17, 20]);
        assert_eq!(events.len(), 5);
        assert_eq!(events[0].kind, CpuTraceEventKind::TaskSwitch);
        assert_eq!(events[0].task_id, 1);
        assert_eq!(events[1].kind, CpuTraceEventKind::IsrEnter);
        assert_eq!(events[1].arg, 15);
        assert_eq!(events[2].kind, CpuTraceEventKind::IsrExit);
        assert_eq!(events[3].kind, CpuTraceEventKind::TaskBlocked);
        assert_eq!(events[4].task_id, CPU_TRACE_TASK_NONE);
        assert_eq!(events[4].timestamp_cycles, 46);
    }

    #[test]
    fn fixed_systemview_timestamp_rollover_continues_monotonically() {
        let mut decoder = SystemViewDecoder::new();
        let events = decoder.feed(
            &[
                record(0x0004, u32::MAX - 10, 1, 0),
                record(0x0004, 20, 2, 0),
            ]
            .concat(),
        );
        assert_eq!(events.len(), 2);
        assert!(events[1].timestamp_cycles > events[0].timestamp_cycles);
        assert_eq!(events[1].task_id, 2);
    }
}
