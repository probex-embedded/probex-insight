// SPDX-License-Identifier: BSD-3-Clause

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use probex_core::{ArmCaptureEvent, ArmCaptureRtt, ArmPeriodicRegion};
use probex_proto::SessionId;
use probex_runtime::RuntimeClient;
use serde::{Deserialize, Serialize};

use super::view::{Cache, Signal};
use super::view_elf::{self, Location};
use super::view_recording::Update;
use super::ToolError;

pub(super) const SAMPLE_CAPACITY: usize = 16_384;

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Sample {
    pub seq: u64,
    pub window: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream: Option<u64>,
    pub t_ms: f64,
    pub values: Vec<Option<f64>>,
}

#[derive(Clone, Copy)]
pub(super) struct ProbeTime {
    origin_cycles: u64,
    previous_cycles: Option<u64>,
    hz: u32,
}

#[derive(Clone)]
pub(super) struct Capture {
    pub session: SessionId,
    pub clock_hz: u32,
    pub ap: u8,
    pub period_us: u32,
    pub strict: bool,
    pub continuous_jtag: bool,
    pub rtt: Option<ArmCaptureRtt>,
    pub regions: Vec<ArmPeriodicRegion>,
    pub bindings: Vec<Location>,
    offsets: Vec<usize>,
    size: usize,
}

impl Capture {
    pub fn bind(mut self, elf: &Path, signals: &[Signal]) -> Result<Self, ToolError> {
        let requests: Vec<_> = signals
            .iter()
            .map(|s| (s.symbol.as_str(), s.scalar))
            .collect();
        self.bindings = view_elf::resolve(elf, &requests)?;
        let mut spans: Vec<_> = self
            .bindings
            .iter()
            .map(|location| location.words())
            .collect();
        spans.sort_unstable();
        let mut merged = Vec::<(u64, u64)>::new();
        for (start, end) in spans {
            if let Some(last) = merged.last_mut().filter(|last| start <= last.1) {
                last.1 = last.1.max(end);
            } else {
                merged.push((start, end));
            }
        }
        if merged.len() > 16 {
            return Err(ToolError::invalid_params(
                "ELF view exceeds 16 disjoint ARM capture regions",
            ));
        }
        self.regions = merged
            .iter()
            .map(|(start, end)| {
                Ok(ArmPeriodicRegion {
                    address: u32::try_from(*start).map_err(|_| {
                        ToolError::invalid_params("ELF binding address exceeds 32-bit ARM memory")
                    })?,
                    bytes: u16::try_from(end - start).map_err(|_| {
                        ToolError::invalid_params("ELF binding spans more than 65535 bytes")
                    })?,
                })
            })
            .collect::<Result<_, ToolError>>()?;
        self.offsets = self
            .bindings
            .iter()
            .map(|location| {
                let address = location.address;
                let mut offset = 0;
                for &(start, end) in &merged {
                    if (start..end).contains(&address) {
                        return offset + (address - start) as usize;
                    }
                    offset += (end - start) as usize;
                }
                unreachable!("aligned capture regions contain every binding")
            })
            .collect();
        self.size = self.regions.iter().map(|r| r.bytes as usize).sum();
        Ok(self)
    }

    pub fn new(session: SessionId, clock_hz: u32, ap: u8, period_us: u32, strict: bool) -> Self {
        Self {
            session,
            clock_hz,
            ap,
            period_us,
            strict,
            continuous_jtag: false,
            rtt: None,
            bindings: Vec::new(),
            regions: Vec::new(),
            offsets: Vec::new(),
            size: 0,
        }
    }

    fn window_samples(&self, max_wire_payload: usize) -> u16 {
        // The non-streaming reply has two status bytes, an eight-byte header,
        // and eight timestamp bytes per sample in addition to the values.
        let frame = if self.strict {
            4096
        } else {
            (max_wire_payload.saturating_sub(10) / (8 + self.size)) as u32
        };
        let window_us: u32 = if self.rtt.is_some() { 50_000 } else { 20_000 };
        let limit = window_us
            .checked_div(self.period_us)
            .map_or(frame, |span| (span + 1).min(frame));
        limit.max(1) as u16
    }

    pub fn start(
        self,
        client: RuntimeClient,
        signals: Vec<Signal>,
        cache: Arc<Mutex<Cache>>,
    ) -> Result<Sampler, ToolError> {
        Sampler::spawn("probex-view-sampler", cache, move |cache, stop| {
            if self.continuous_jtag || self.rtt.is_some() {
                self.collect_continuous(&client, signals, cache.clone(), stop.clone())
            } else {
                self.collect(&client, &signals, cache, stop)
            }
        })
    }

    fn values(&self, signals: &[Signal], data: &[u8]) -> Vec<Option<f64>> {
        signals
            .iter()
            .zip(&self.bindings)
            .zip(&self.offsets)
            .map(|((signal, location), offset)| {
                let size = location.scalar.size() as usize;
                let raw = location.decode(&data[*offset..*offset + size])?;
                let value = raw.mul_add(signal.scale, signal.offset);
                value.is_finite().then_some(value)
            })
            .collect()
    }

    fn collect_continuous(
        self,
        client: &RuntimeClient,
        signals: Vec<Signal>,
        cache: Arc<Mutex<Cache>>,
        stop: Arc<AtomicBool>,
    ) -> Result<(), String> {
        let count = u64::from(self.window_samples(0));
        let (first_seq, first_window, mut probe_time) = {
            let cache = cache.lock().unwrap();
            let (seq, window) = cache
                .samples
                .back()
                .map_or((1, 1), |last| (last.seq + 1, last.window + 1));
            (seq, window, cache.probe_time)
        };
        let mut seq = first_seq;
        let (session, hz, ap, region, period) = (
            self.session,
            self.clock_hz,
            self.ap,
            self.regions[0],
            self.period_us,
        );
        client
            .arm_continuous_capture(
                session,
                hz,
                ap,
                region,
                period,
                self.rtt,
                stop,
                move |event| {
                    match event {
                        ArmCaptureEvent::Samples { timer_hz, samples } => {
                            let time = probe_time.get_or_insert(ProbeTime {
                                origin_cycles: samples[0].cycles,
                                previous_cycles: None,
                                hz: timer_hz,
                            });
                            if time.hz != timer_hz
                                || time
                                    .previous_cycles
                                    .is_some_and(|cycles| samples[0].cycles <= cycles)
                            {
                                cache.lock().unwrap().error = Some(
                                    "ARM continuous capture changed its timer or timestamps".into(),
                                );
                                return false;
                            }
                            let rows = samples
                                .into_iter()
                                .map(|sample| {
                                    let row = Sample {
                                        seq,
                                        window: first_window + (seq - first_seq) / count,
                                        stream: Some(first_seq),
                                        t_ms: (sample.cycles - time.origin_cycles) as f64 * 1000.0
                                            / f64::from(timer_hz),
                                        values: self.values(&signals, &sample.data),
                                    };
                                    time.previous_cycles = Some(sample.cycles);
                                    seq += 1;
                                    row
                                })
                                .collect();
                            let mut cache = cache.lock().unwrap();
                            cache.probe_time = probe_time;
                            cache.push_samples(rows);
                        }
                        ArmCaptureEvent::Rtt {
                            data,
                            during_capture,
                        } => {
                            let mut cache = cache.lock().unwrap();
                            if during_capture {
                                cache.rtt_bytes_during_capture += data.len() as u64;
                            }
                            cache.rtt.extend_from_slice(&data);
                            let discard = cache.rtt.len().saturating_sub(8192);
                            cache.rtt.drain(..discard);
                        }
                    }
                    true
                },
            )
            .map_err(|err| err.to_string())
    }

    fn collect(
        &self,
        client: &RuntimeClient,
        signals: &[Signal],
        cache: &Mutex<Cache>,
        stop: &AtomicBool,
    ) -> Result<(), String> {
        let count = if self.strict {
            self.window_samples(0)
        } else {
            let probe = client
                .session_probe_status(self.session)
                .map_err(|err| err.to_string())?;
            self.window_samples(probe.max_wire_payload)
        };
        let (mut seq, mut window, mut probe_time) = {
            let cache = cache.lock().unwrap();
            let (seq, window) = cache
                .samples
                .back()
                .map_or((1, 1), |last| (last.seq + 1, last.window + 1));
            (seq, window, cache.probe_time)
        };
        while !stop.load(Ordering::Relaxed) {
            let began = Instant::now();
            let result = client
                .arm_periodic_dump_with_options(
                    self.session,
                    self.clock_hz,
                    self.ap,
                    self.regions.clone(),
                    count,
                    self.period_us,
                    self.strict.then_some(0),
                )
                .map_err(|err| err.to_string())?;
            if result.timer_hz == 0
                || result.sample_bytes as usize != self.size
                || result.samples.len() != count as usize
                || probe_time.is_some_and(|time| time.hz != result.timer_hz)
            {
                return Err(
                    "ARM capture returned an incomplete window or changed timer frequency".into(),
                );
            }
            let time = probe_time.get_or_insert(ProbeTime {
                origin_cycles: result.samples[0].cycles,
                previous_cycles: None,
                hz: result.timer_hz,
            });
            let mut samples = Vec::with_capacity(count as usize);
            for sample in result.samples {
                if sample.data.len() != self.size
                    || time
                        .previous_cycles
                        .is_some_and(|cycles| sample.cycles <= cycles)
                {
                    return Err(
                        "ARM capture returned invalid data or non-monotonic timestamps".into(),
                    );
                }
                time.previous_cycles = Some(sample.cycles);
                samples.push(Sample {
                    seq,
                    window,
                    stream: None,
                    values: self.values(signals, &sample.data),
                    t_ms: (sample.cycles - time.origin_cycles) as f64 * 1000.0 / f64::from(time.hz),
                });
                seq += 1;
            }
            window += 1;
            {
                let mut cache = cache.lock().unwrap();
                cache.probe_time = probe_time;
                cache.push_samples(samples);
            }
            if self.period_us != 0 {
                // Keep timed views from flooding the session with small batches.
                let cadence = Duration::from_micros(u64::from(self.period_us.max(25_000)));
                thread::park_timeout(cadence.saturating_sub(began.elapsed()));
            }
        }
        Ok(())
    }
}

pub(super) struct Sampler {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Sampler {
    pub fn spawn(
        name: &str,
        cache: Arc<Mutex<Cache>>,
        work: impl FnOnce(&Arc<Mutex<Cache>>, &Arc<AtomicBool>) -> Result<(), String> + Send + 'static,
    ) -> Result<Self, ToolError> {
        let stop = Arc::new(AtomicBool::new(false));
        let token = stop.clone();
        cache.lock().unwrap().error = None;
        let thread = thread::Builder::new()
            .name(name.into())
            .spawn(move || {
                if let Err(message) = work(&cache, &token) {
                    let mut cache = cache.lock().unwrap();
                    if let Some(sink) = &cache.recorder {
                        sink.send(Update::Error {
                            message: message.clone(),
                        });
                    }
                    cache.error = Some(message);
                }
            })
            .map_err(|err| ToolError::runtime("view_start_failed", err.to_string(), None))?;
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }

    pub fn running(&self) -> bool {
        self.thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
    }
}
