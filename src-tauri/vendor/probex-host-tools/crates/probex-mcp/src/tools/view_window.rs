// SPDX-License-Identifier: BSD-3-Clause

use std::io::{BufRead, BufReader, BufWriter, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use super::view::{Cache, Signal, Theme};
use super::ToolError;

const VIEWER: &str = include_str!("view_window.py");

pub(super) struct Window {
    pub id: u64,
    child: Child,
    writer: Option<JoinHandle<()>>,
    raise: Arc<AtomicBool>,
}

impl Window {
    pub fn open(signals: &[Signal], cache: Arc<Mutex<Cache>>) -> Result<Self, ToolError> {
        let python = std::env::var_os("PROBEX_VIEW_PYTHON").unwrap_or_else(|| {
            if cfg!(windows) {
                "python.exe"
            } else {
                "python3"
            }
            .into()
        });
        let mut child = Command::new(python)
            .args(["-u", "-c", VIEWER])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(display_error)?;
        let mut stdin = BufWriter::new(child.stdin.take().unwrap());
        let stdout = child.stdout.take().unwrap();
        let result = (|| {
            let settings = {
                let cache = cache.lock().unwrap();
                json!({"signals": signals, "view": cache.layout, "playback": cache.playback})
            };
            send(&mut stdin, &settings).map_err(display_error)?;
            let (tx, rx) = mpsc::sync_channel(1);
            let events_cache = cache.clone();
            thread::Builder::new()
                .name("probex-view-events".into())
                .spawn(move || {
                    let mut reader = BufReader::new(stdout);
                    let mut line = String::new();
                    let ready = reader.read_line(&mut line).map(|_| line);
                    if tx.send(ready).is_ok() {
                        receive_events(reader, &events_cache);
                    }
                })
                .map_err(display_error)?;
            let reply = rx
                .recv_timeout(Duration::from_secs(6))
                .map_err(display_error)?
                .map_err(display_error)?;
            let ready: Value = serde_json::from_str(&reply)
                .map_err(|_| display_error("viewer exited before acknowledging its window"))?;
            ready["window_id"].as_u64().ok_or_else(|| {
                display_error(
                    ready["error"]
                        .as_str()
                        .unwrap_or("viewer did not return a window ID"),
                )
            })
        })();
        let id = match result {
            Ok(id) => id,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let raise = Arc::new(AtomicBool::new(false));
        let request = raise.clone();
        let writer = thread::Builder::new()
            .name("probex-view-window".into())
            .spawn(move || feed(stdin, &cache, &request));
        match writer {
            Ok(writer) => Ok(Self {
                id,
                child,
                writer: Some(writer),
                raise,
            }),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(display_error(error))
            }
        }
    }

    pub fn running(&self) -> bool {
        self.writer
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
    }

    pub fn raise(&self) {
        self.raise.store(true, Ordering::Relaxed);
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
    }
}

#[derive(Deserialize)]
struct ThemeChange {
    theme: Theme,
}

fn receive_events(reader: impl BufRead, cache: &Mutex<Cache>) {
    for line in reader.lines().map_while(Result::ok) {
        if let Ok(change) = serde_json::from_str::<ThemeChange>(&line) {
            cache.lock().unwrap().set_theme(change.theme);
        }
    }
}

fn feed(mut writer: impl Write, cache: &Mutex<Cache>, raise: &AtomicBool) {
    let mut last_seq = 0;
    let mut revision = None;
    let mut last_rtt = Vec::new();
    loop {
        let (samples, refresh, error, rtt) = {
            let cache = cache.lock().unwrap();
            let start = cache.samples.partition_point(|s| s.seq <= last_seq);
            let start = start.max(cache.samples.len().saturating_sub(4096));
            let samples: Vec<_> = cache.samples.iter().skip(start).cloned().collect();
            let refresh = if revision == Some(cache.revision) {
                Value::Null
            } else {
                revision = Some(cache.revision);
                json!({"view": cache.layout, "spans": cache.spans, "clock_id": cache.clock_id, "snapshot": cache.snapshot})
            };
            let rtt = if last_rtt != cache.rtt {
                last_rtt.clone_from(&cache.rtt);
                Some(String::from_utf8_lossy(&cache.rtt).into_owned())
            } else {
                None
            };
            (samples, refresh, cache.error.clone(), rtt)
        };
        if let Some(sample) = samples.last() {
            last_seq = sample.seq;
        }
        let packet = json!({"samples": samples, "metadata": refresh, "error": error, "rtt": rtt,
                            "raise": raise.swap(false, Ordering::Relaxed)});
        if send(&mut writer, &packet).is_err() {
            return;
        }
        thread::sleep(Duration::from_millis(12));
    }
}

fn send(mut writer: impl Write, packet: &Value) -> std::io::Result<()> {
    serde_json::to_writer(&mut writer, packet)?;
    writeln!(writer)?;
    writer.flush()
}

fn display_error(error: impl std::fmt::Display) -> ToolError {
    ToolError::runtime("display_unavailable", error.to_string(), Some("Use a local graphical session with Python 3 and Tk, or call start/read without a window. PROBEX_VIEW_PYTHON can select the Python executable."))
}
