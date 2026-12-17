// SPDX-License-Identifier: BSD-3-Clause

use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::view::{Cache, Layout, Signal, Snapshot, TraceBatch};
use super::view_capture::Sample;
use super::ToolError;

const FORMAT: &str = "probex-view-recording";
const LINE_LIMIT: u64 = 16 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
pub(super) struct Header {
    format: String,
    version: u32,
    pub signals: Vec<Signal>,
    pub view: Layout,
    pub source: Value,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Update {
    Samples { samples: Vec<Sample> },
    Layout { view: Layout },
    Trace { trace: TraceBatch },
    Snapshot { snapshot: Snapshot },
    Error { message: String },
    End { complete: bool },
}

#[derive(Deserialize, Serialize)]
struct Record {
    at_ms: u64,
    #[serde(flatten)]
    update: Update,
}

pub(super) struct Sink {
    tx: mpsc::SyncSender<Record>,
    start: Instant,
    overflow: Arc<AtomicBool>,
}

impl Sink {
    pub fn send(&self, update: Update) {
        if !self.overflow.load(Ordering::Relaxed)
            && self
                .tx
                .try_send(Record {
                    at_ms: elapsed_ms(self.start),
                    update,
                })
                .is_err()
        {
            self.overflow.store(true, Ordering::Relaxed);
        }
    }
}

pub(super) struct Recording {
    path: PathBuf,
    worker: JoinHandle<io::Result<bool>>,
    overflow: Arc<AtomicBool>,
}

impl Recording {
    pub fn start(
        path: PathBuf,
        signals: Vec<Signal>,
        view: Layout,
        source: Value,
    ) -> Result<(Self, Sink), ToolError> {
        let header = Header {
            format: FORMAT.to_owned(),
            version: 1,
            signals,
            view,
            source,
        };
        let mut file = BufWriter::new(create(&path)?);
        write_line(&mut file, &header)
            .and_then(|_| file.flush())
            .map_err(file_error)?;
        // The recorder can fall behind independently of the hardware sampler.
        let (tx, rx) = mpsc::sync_channel(64);
        let start = Instant::now();
        let overflow = Arc::new(AtomicBool::new(false));
        let lost = overflow.clone();
        let worker = thread::Builder::new()
            .name("probex-view-recording".into())
            .spawn(move || {
                for record in rx {
                    write_line(&mut file, &record)?;
                }
                let complete = !lost.load(Ordering::Relaxed);
                write_line(
                    &mut file,
                    &Record {
                        at_ms: elapsed_ms(start),
                        update: Update::End { complete },
                    },
                )?;
                file.flush()?;
                file.get_ref().sync_all()?;
                Ok(complete)
            })
            .map_err(file_error)?;
        Ok((
            Self {
                path,
                worker,
                overflow: overflow.clone(),
            },
            Sink {
                tx,
                start,
                overflow,
            },
        ))
    }

    pub fn status(&self) -> &'static str {
        if self.overflow.load(Ordering::Relaxed) || self.worker.is_finished() {
            "failed"
        } else {
            "recording"
        }
    }

    pub fn finish(self) -> Result<Value, ToolError> {
        let complete = self
            .worker
            .join()
            .map_err(|_| file_error("recorder stopped unexpectedly"))?
            .map_err(file_error)?;
        Ok(serde_json::json!({"file_path": self.path, "complete": complete}))
    }
}

pub(super) struct Replay {
    pub path: PathBuf,
    pub speed: f64,
}

impl Replay {
    pub fn reader(&self) -> Result<(Header, BufReader<File>), ToolError> {
        let mut reader = BufReader::new(open(&self.path)?);
        let header: Header = serde_json::from_str(&next_line(&mut reader).map_err(file_error)?)
            .map_err(file_error)?;
        if header.format != FORMAT || header.version != 1 {
            return Err(file_error("unsupported ProbeX recording format"));
        }
        Ok((header, reader))
    }

    pub fn play(
        speed: f64,
        signals: &[Signal],
        mut reader: BufReader<File>,
        cache: &std::sync::Mutex<Cache>,
        stop: &AtomicBool,
    ) -> Result<(), String> {
        let began = Instant::now();
        let mut previous_ms = 0;
        while !stop.load(Ordering::Relaxed) {
            let line = next_line(&mut reader).map_err(|err| err.to_string())?;
            if line.is_empty() {
                return Err("recording ended without a completion receipt".into());
            }
            let record: Record = serde_json::from_str(&line).map_err(|err| err.to_string())?;
            if record.at_ms < previous_ms || record.at_ms >= 1_000_000_000_000 {
                return Err("invalid recording timestamp".into());
            }
            previous_ms = record.at_ms;
            let target = Duration::from_secs_f64(record.at_ms as f64 / (1000.0 * speed));
            while !stop.load(Ordering::Relaxed) && began.elapsed() < target {
                thread::park_timeout(target.saturating_sub(began.elapsed()));
            }
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let mut cache = cache.lock().unwrap();
            match record.update {
                Update::Samples { samples } => {
                    let mut previous = cache.samples.back().map_or((0, -1.0), |s| (s.seq, s.t_ms));
                    if samples.len() > 4096
                        || samples.iter().any(|sample| {
                            let invalid = sample.values.len() != signals.len()
                                || sample.seq <= previous.0
                                || !sample.t_ms.is_finite()
                                || sample.t_ms <= previous.1;
                            previous = (sample.seq, sample.t_ms);
                            invalid
                        })
                    {
                        return Err("invalid recording sample batch".into());
                    }
                    cache.push_samples(samples);
                }
                Update::Layout { view } => {
                    view.validate(signals).map_err(|err| err.to_string())?;
                    cache.set_layout(view);
                }
                Update::Trace { trace } if trace.valid() => cache.push_trace(trace),
                Update::Snapshot { snapshot } if snapshot.validate() => {
                    cache.set_snapshot(snapshot)
                }
                Update::Error { message } => cache.error = Some(message),
                Update::End { complete } => {
                    return if complete {
                        Ok(())
                    } else {
                        Err("incomplete recording: writer could not keep up".into())
                    };
                }
                _ => return Err("invalid recording event or snapshot".into()),
            }
        }
        Ok(())
    }
}

pub(super) fn save_preset(path: &Path, recipe: &Value) -> Result<(), ToolError> {
    let mut file = BufWriter::new(create(path)?);
    serde_json::to_writer_pretty(&mut file, recipe).map_err(file_error)?;
    writeln!(file)
        .and_then(|_| file.flush())
        .map_err(file_error)?;
    file.get_ref().sync_all().map_err(file_error)
}

pub(super) fn load_preset(path: &Path) -> Result<Value, ToolError> {
    let mut file = open(path)?;
    if file.metadata().map_err(file_error)?.len() > 256 * 1024 {
        return Err(file_error("preset exceeds 256 KiB"));
    }
    let mut data = Vec::new();
    file.read_to_end(&mut data).map_err(file_error)?;
    let value: Value = serde_json::from_slice(&data).map_err(file_error)?;
    if value["format"] != "probex-view-preset" || value["version"] != 1 {
        return Err(file_error("unsupported ProbeX preset format"));
    }
    Ok(value)
}

fn create(path: &Path) -> Result<File, ToolError> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(file_error)
}

fn open(path: &Path) -> Result<File, ToolError> {
    if !path.metadata().map_err(file_error)?.is_file() {
        return Err(file_error("expected a regular local file"));
    }
    File::open(path).map_err(file_error)
}

fn write_line(writer: &mut impl Write, value: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writeln!(writer)
}

fn next_line(reader: &mut impl BufRead) -> io::Result<String> {
    let mut line = String::new();
    if reader.take(LINE_LIMIT).read_line(&mut line)? as u64 == LINE_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "recording line exceeds 16 MiB",
        ));
    }
    Ok(line)
}

fn elapsed_ms(start: Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

fn file_error(error: impl std::fmt::Display) -> ToolError {
    ToolError::runtime("view_file", error.to_string(), None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_round_trip_preserves_exact_time_and_value() {
        let original = Sample {
            seq: 22,
            window: 2,
            stream: Some(1),
            t_ms: 25.063583333333334,
            values: vec![Some(0.9999999999999999), None, Some(-5.25)],
        };
        let encoded = serde_json::to_string(&original).unwrap();
        let restored: Sample = serde_json::from_str(&encoded).unwrap();
        assert_eq!(original.t_ms.to_bits(), restored.t_ms.to_bits());
        assert_eq!(original.values, restored.values);
    }
}
