// SPDX-License-Identifier: BSD-3-Clause
//! One execution thread per connection. Waiting for a predecessor, a timer or
//! a USB completion yields to other jobs. Only the active guard owns hardware.
use super::*;
use tauri::{
    ipc::{InvokeResponseBody, IpcResponse},
    Manager,
};
use tokio::sync::{mpsc, oneshot};

pub enum CaptureReply {
    Snapshot(Option<Box<NativeSnapshot>>),
    Packed(Vec<u8>),
}

impl CaptureReply {
    pub(super) fn snapshot(value: Option<NativeSnapshot>) -> Self {
        Self::Snapshot(value.map(Box::new))
    }
}

impl IpcResponse for CaptureReply {
    fn body(self) -> tauri::Result<InvokeResponseBody> {
        match self {
            Self::Snapshot(snapshot) => snapshot.body(),
            // Tauri 2 inlines short raw replies. Larger byte arrays can still
            // use the larger inline JSON budget without a second IPC fetch.
            Self::Packed(bytes) if bytes.len() < 1024 => Ok(InvokeResponseBody::Raw(bytes)),
            Self::Packed(bytes) => bytes.body(),
        }
    }
}

type Receipt = Result<CaptureReply, String>;
pub(super) struct Job {
    pub app: tauri::AppHandle,
    pub session: u32,
    pub serial: u64,
    pub action: CaptureAction,
    pub point: Option<TemporaryPoint>,
    pub plan: Option<StepPlan>,
    pub notify: Option<Box<dyn FnOnce(u64) + Send>>,
    pub submitted: std::time::Instant,
    pub base: Option<u64>,
    pub done: oneshot::Sender<Receipt>,
}

type Publication = (Option<u64>, NativeSnapshot, oneshot::Sender<Receipt>);
type Output = std::sync::mpsc::SyncSender<Publication>;

async fn run(job: Job, output: Option<Output>) {
    let state = job.app.state::<ProbeXUsbState>();
    let result = executor::execute(
        &state,
        job.action,
        (job.session, job.serial),
        job.point,
        job.plan,
        job.notify,
        job.submitted,
    )
    .await;
    state.progress.notify_waiters();
    match (job.action, result, output) {
        (CaptureAction::Step, Ok(Some(snapshot)), Some(tx)) => {
            // Backpressure never blocks execution. Fall back to the same
            // committed snapshot if the encoder cannot take it.
            if let Err(err) = tx.try_send((job.base, snapshot, job.done)) {
                use std::sync::mpsc::TrySendError::{Disconnected, Full};
                let (Full((_, snapshot, done)) | Disconnected((_, snapshot, done))) = err;
                let _ = done.send(Ok(CaptureReply::snapshot(Some(snapshot))));
            }
        }
        (_, result, _) => {
            let _ = job.done.send(result.map(CaptureReply::snapshot));
        }
    }
}

async fn dispatch(mut rx: mpsc::Receiver<Job>, output: Option<Output>) {
    let mut jobs = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = jobs.join_next(), if !jobs.is_empty() => {},
            msg = rx.recv(), if jobs.len() < 20 => {
                let Some(job) = msg else {break};
                jobs.spawn(run(job, output.clone()));
            }
        }
    }
    // Finish admitted work (including comparator cleanup) on close.
    while jobs.join_next().await.is_some() {}
}

pub(super) fn open(packed: bool) -> Result<mpsc::Sender<Job>, String> {
    let output = if packed {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Publication>(16);
        std::thread::Builder::new()
            .name("snapshot-publisher".into())
            .spawn(move || {
                let mut encoder = executor::Encoder::default();
                for (base, snapshot, done) in rx {
                    let bytes = encoder.encode(snapshot, base);
                    // The invoke response is the receipt. No second WebView callback.
                    let _ = done.send(Ok(CaptureReply::Packed(bytes)));
                }
            })
            .map_err(|e| e.to_string())?;
        Some(tx)
    } else {
        None
    };
    let (tx, rx) = mpsc::channel::<Job>(20);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    std::thread::Builder::new()
        .name("debug-worker".into())
        .spawn(move || runtime.block_on(dispatch(rx, output)))
        .map_err(|e| e.to_string())?;
    Ok(tx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_replies_preserve_px01_bytes_across_inline_threshold() {
        for size in [1023, 1024, 1276] {
            let bytes: Vec<u8> = (0..size).map(|i| i as u8).collect();
            let reply = CaptureReply::Packed(bytes.clone()).body().unwrap();
            match reply {
                InvokeResponseBody::Raw(raw) if size < 1024 => assert_eq!(raw, bytes),
                InvokeResponseBody::Json(text) if size >= 1024 => {
                    assert_eq!(serde_json::from_str::<Vec<u8>>(&text).unwrap(), bytes);
                }
                _ => panic!("Unexpected PX01 transport for {size} bytes"),
            }
        }
        let empty = CaptureReply::Snapshot(None).body().unwrap();
        assert!(matches!(empty, InvokeResponseBody::Json(v) if v == "null"));
    }
}
