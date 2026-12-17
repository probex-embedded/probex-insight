// SPDX-License-Identifier: BSD-3-Clause

use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;

use probex_proto::IpcRequest;
use serde_json::{json, Value};

use super::super::view_capture::{Capture, ProbeTime, Sample, Sampler, SAMPLE_CAPACITY};
use super::super::view_recording::{Recording, Sink, Update};
use super::super::view_window::Window;
use super::super::ToolError;
use super::schema::{Layout, Signal, Snapshot, Theme, TraceBatch, TraceSpan, EVENT_CAPACITY};

pub struct Cache {
    pub samples: VecDeque<Sample>,
    pub rtt: Vec<u8>,
    pub rtt_bytes_during_capture: u64,
    pub probe_time: Option<ProbeTime>,
    pub error: Option<String>,
    pub layout: Layout,
    pub revision: u64,
    pub spans: VecDeque<TraceSpan>,
    pub clock_id: Option<String>,
    pub snapshot: Option<Snapshot>,
    pub recorder: Option<Sink>,
    #[cfg_attr(not(feature = "legacy-tk-viewer"), allow(dead_code))]
    pub playback: bool,
}

impl Cache {
    pub(super) fn new(layout: Layout, playback: bool) -> Self {
        Self {
            layout,
            playback,
            revision: 0,
            samples: VecDeque::new(),
            rtt: Vec::new(),
            rtt_bytes_during_capture: 0,
            probe_time: None,
            error: None,
            spans: VecDeque::new(),
            clock_id: None,
            snapshot: None,
            recorder: None,
        }
    }

    pub fn push_samples(&mut self, samples: Vec<Sample>) {
        if let Some(sink) = &self.recorder {
            sink.send(Update::Samples {
                samples: samples.clone(),
            });
        }
        let discard = (self.samples.len() + samples.len()).saturating_sub(SAMPLE_CAPACITY);
        self.samples.drain(..discard);
        self.samples.extend(samples);
    }

    pub fn set_layout(&mut self, view: Layout) {
        if let Some(sink) = &self.recorder {
            sink.send(Update::Layout { view: view.clone() });
        }
        self.layout = view;
        self.revision += 1;
    }

    pub fn set_theme(&mut self, theme: Theme) {
        if self.layout.theme != theme {
            self.set_layout(Layout {
                theme,
                ..self.layout.clone()
            });
        }
    }

    pub fn push_trace(&mut self, trace: TraceBatch) {
        if let Some(sink) = &self.recorder {
            sink.send(Update::Trace {
                trace: trace.clone(),
            });
        }
        if self.clock_id.as_ref() != Some(&trace.clock_id) {
            self.spans.clear();
            self.clock_id = Some(trace.clock_id);
        }
        let discard = (self.spans.len() + trace.spans.len()).saturating_sub(EVENT_CAPACITY);
        self.spans.drain(..discard);
        self.spans.extend(trace.spans);
        self.revision += 1;
    }

    pub fn set_snapshot(&mut self, snapshot: Snapshot) {
        if let Some(sink) = &self.recorder {
            sink.send(Update::Snapshot {
                snapshot: snapshot.clone(),
            });
        }
        self.snapshot = Some(snapshot);
        self.revision += 1;
    }
}

pub(super) struct View {
    pub(super) signals: Vec<Signal>,
    pub(super) elf: Option<String>,
    pub(super) capture: Option<Capture>,
    pub(super) replay: bool,
    pub(super) cache: Arc<Mutex<Cache>>,
    pub(super) sampler: Option<Sampler>,
    pub(super) publisher: Option<Publisher>,
    pub(super) window: Option<Window>,
    pub(super) recording: Option<Recording>,
}

pub(super) struct Publisher {
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Publisher {
    fn spawn(
        view_id: u64,
        client: probex_runtime::RuntimeClient,
        signals: Vec<Signal>,
        cache: Arc<Mutex<Cache>>,
    ) -> Result<Self, ToolError> {
        let stop = Arc::new(AtomicBool::new(false));
        let signal_values = serde_json::to_value(&signals).unwrap_or_default();
        let (last_seq, last_revision) = {
            let cache = cache.lock().unwrap();
            (
                cache.samples.back().map_or(0, |sample| sample.seq),
                cache.revision,
            )
        };
        let token = stop.clone();
        let thread = thread::Builder::new()
            .name(format!("probex-view-publisher-{view_id}"))
            .spawn(move || {
                let mut client = client;
                let mut last_seq = last_seq;
                let mut last_revision = last_revision;
                while !token.load(Ordering::Relaxed) {
                    let (payload, next_seq, next_revision) = {
                        let cache = cache.lock().unwrap();
                        let start = cache
                            .samples
                            .partition_point(|sample| sample.seq <= last_seq);
                        let samples: Vec<_> = cache
                            .samples
                            .iter()
                            .skip(start)
                            .take(4096)
                            .cloned()
                            .collect();
                        let changed = cache.revision != last_revision;
                        if samples.is_empty() && !changed {
                            (None, last_seq, last_revision)
                        } else {
                            let next_seq = samples.last().map_or(last_seq, |sample| sample.seq);
                            let mut payload = json!({
                                "samples": serde_json::to_value(samples).unwrap_or_default(),
                            });
                            if changed {
                                payload["trace"] = cache.clock_id.as_ref().map_or(
                                    Value::Null,
                                    |clock_id| json!({"clock_id": clock_id, "spans": cache.spans}),
                                );
                                payload["snapshot"] =
                                    serde_json::to_value(&cache.snapshot).unwrap_or(Value::Null);
                            }
                            (Some(payload), next_seq, cache.revision)
                        }
                    };
                    if let Some(payload) = payload {
                        let layout = serde_json::to_value(cache.lock().unwrap().layout.clone())
                            .unwrap_or_default();
                        match client.request(&IpcRequest::PublishView {
                            view_id,
                            layout,
                            signals: signal_values.clone(),
                            samples: payload,
                        }) {
                            Ok(probex_proto::IpcResponse::Ok) => {
                                last_seq = next_seq;
                                last_revision = next_revision;
                            }
                            Ok(probex_proto::IpcResponse::Error { error }) => {
                                cache.lock().unwrap().error =
                                    Some(format!("daemon view publish failed: {error}"));
                                break;
                            }
                            Ok(other) => {
                                cache.lock().unwrap().error =
                                    Some(format!("daemon view publish returned {other:?}"));
                                break;
                            }
                            Err(error) => {
                                cache.lock().unwrap().error =
                                    Some(format!("daemon view publish failed: {error}"));
                                break;
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(16));
                }
            })
            .map_err(|error| ToolError::runtime("view_publish_failed", error.to_string(), None))?;
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }

    fn running(&self) -> bool {
        self.thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
    }
}

impl Drop for Publisher {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl View {
    pub(super) fn start(
        &mut self,
        client: &probex_runtime::RuntimeClient,
    ) -> Result<(), ToolError> {
        if let Some(capture) = self
            .capture
            .as_ref()
            .filter(|_| !self.sampler.as_ref().is_some_and(Sampler::running))
        {
            self.sampler = Some(capture.clone().start(
                client.clone(),
                self.signals.clone(),
                self.cache.clone(),
            )?);
        }
        Ok(())
    }

    pub(super) fn start_daemon_publisher(
        &mut self,
        view_id: u64,
        client: &probex_runtime::RuntimeClient,
    ) -> Result<(), ToolError> {
        if !client.is_daemon() || self.publisher.as_ref().is_some_and(Publisher::running) {
            return Ok(());
        }
        self.publisher = Some(Publisher::spawn(
            view_id,
            client.clone(),
            self.signals.clone(),
            self.cache.clone(),
        )?);
        Ok(())
    }

    pub(super) fn recipe(&self) -> Value {
        let cache = self.cache.lock().unwrap();
        let mut recipe = json!({"format": "probex-view-preset", "version": 1,
            "signals": self.signals, "view": cache.layout, "elf": self.elf});
        if let Some(capture) = &self.capture {
            recipe["ap"] = json!(capture.ap);
            recipe["period_us"] = json!(capture.period_us);
            recipe["strict"] = json!(capture.strict);
            if let Some(rtt) = capture.rtt {
                recipe["rtt"] = json!(rtt);
            }
        }
        recipe
    }

    pub(super) fn record(&mut self, path: PathBuf) -> Result<(), ToolError> {
        if self.replay || self.recording.is_some() {
            return Err(ToolError::invalid_params(
                "record_start requires a live view without an active recording",
            ));
        }
        let source = self.recipe();
        let mut cache = self.cache.lock().unwrap();
        let (recording, sink) =
            Recording::start(path, self.signals.clone(), cache.layout.clone(), source)?;
        if let Some(clock_id) = &cache.clock_id {
            sink.send(Update::Trace {
                trace: TraceBatch {
                    clock_id: clock_id.clone(),
                    spans: cache.spans.iter().cloned().collect(),
                },
            });
        }
        if let Some(snapshot) = &cache.snapshot {
            sink.send(Update::Snapshot {
                snapshot: snapshot.clone(),
            });
        }
        cache.recorder = Some(sink);
        self.recording = Some(recording);
        Ok(())
    }

    pub(super) fn finish_recording(&mut self) -> Result<Value, ToolError> {
        let recording = self.recording.take().ok_or_else(|| {
            ToolError::invalid_params("there is no active recording for this view")
        })?;
        self.cache.lock().unwrap().recorder = None;
        recording.finish()
    }

    pub(super) fn state(&self, cache: &Cache) -> &'static str {
        if cache.error.is_some() {
            "failed"
        } else if self.sampler.as_ref().is_some_and(Sampler::running) {
            "running"
        } else if self.replay && self.sampler.is_some() {
            "ended"
        } else {
            "idle"
        }
    }
}

impl Drop for View {
    fn drop(&mut self) {
        self.publisher = None;
        self.sampler = None;
        if self.recording.is_some() {
            let _ = self.finish_recording();
        }
    }
}

#[derive(Default)]
pub struct Views {
    pub(super) next_id: u64,
    pub(super) items: BTreeMap<u64, View>,
}

impl Views {
    pub fn stop_session_capture(&mut self, id: u64) {
        for view in self.items.values_mut() {
            if view
                .capture
                .as_ref()
                .is_some_and(|capture| capture.session.0 == id && capture.rtt.is_some())
            {
                view.sampler = None;
                view.publisher = None;
            }
        }
    }

    pub fn remove_session(&mut self, id: u64) {
        self.items
            .retain(|_, view| view.capture.as_ref().is_none_or(|c| c.session.0 != id));
    }

    pub fn resource_stats(&self, id: u64) -> Option<Value> {
        let view = self.items.get(&id)?;
        let cache = view.cache.lock().unwrap();
        Some(json!({
            "view_id": id,
            "state": view.state(&cache),
            "signals": view.signals.iter().map(|signal| json!({
                "id": signal.id,
                "symbol": signal.symbol,
                "label": signal.label,
                "unit": signal.unit,
            })).collect::<Vec<_>>(),
            "samples": cache.samples.len(),
            "latest_sequence": cache.samples.back().map(|sample| sample.seq),
            "revision": cache.revision,
            "layout": cache.layout,
            "error": cache.error,
        }))
    }

    pub fn ids(&self) -> Vec<u64> {
        self.items.keys().copied().collect()
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }
}
