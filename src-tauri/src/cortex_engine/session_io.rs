// SPDX-License-Identifier: BSD-3-Clause
//! One synchronous executor per open desktop probe. DebugExchange uses the
//! existing Tokio runtime for USB completion. No WebView callback is needed
//! between transfers, or to schedule the next host sample.
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use probex_cortex::programmer::Arm;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

type Job = Box<dyn FnOnce(&mut Option<Poll>) + Send>;
type Sample = Box<dyn FnMut() -> Result<Option<Vec<u8>>, String> + Send>;

struct Queue {
    session: u32,
    sender: mpsc::SyncSender<Job>,
}

// Channel timeouts can round a short remainder to a full scheduler tick.
// Use the standard library's sleep for the last short interval. Only this
// dedicated thread sleeps, with a bounded wait before checking commands.
// Long waits (including idle RTT) stay interruptible and do not spin.
fn receive_until(
    rx: &mpsc::Receiver<Job>,
    deadline: Instant,
) -> Result<Job, mpsc::RecvTimeoutError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining > Duration::from_millis(2) {
        return rx.recv_timeout(remaining);
    }
    loop {
        match rx.try_recv() {
            Ok(job) => return Ok(job),
            Err(mpsc::TryRecvError::Disconnected) => {
                return Err(mpsc::RecvTimeoutError::Disconnected)
            }
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(mpsc::RecvTimeoutError::Timeout);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(1)));
    }
}

#[derive(Default)]
pub(crate) struct SessionIo(Mutex<Option<Queue>>);

impl SessionIo {
    pub fn open(&self, session: u32) -> Result<(), String> {
        let (tx, rx) = mpsc::sync_channel::<Job>(16);
        let queue = Queue {
            session,
            sender: tx,
        };
        let runtime = tokio::runtime::Handle::current();
        std::thread::Builder::new()
            .name(format!("probe-io-{session}"))
            .spawn(move || {
                // Enter without block_on: synchronous wire operations call
                // Handle::block_on themselves, once for each USB exchange.
                let _runtime = runtime.enter();
                let mut active: Option<Poll> = None;
                loop {
                    let job = match active.as_mut() {
                        None => match rx.recv() {
                            Ok(job) => job,
                            Err(_) => break,
                        },
                        Some(poll) => {
                            let now = Instant::now();
                            if now >= poll.expires {
                                active = None;
                                continue;
                            }
                            let deadline = poll.next.min(poll.expires);
                            match receive_until(&rx, deadline) {
                                Ok(job) => job,
                                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                                Err(mpsc::RecvTimeoutError::Timeout) => {
                                    if Instant::now() < poll.expires {
                                        poll.tick();
                                    }
                                    continue;
                                }
                            }
                        }
                    };
                    job(&mut active);
                }
            })
            .map_err(|e| format!("Cannot start probe I/O thread: {e}"))?;
        *self.0.lock().map_err(|_| "Probe I/O unavailable")? = Some(queue);
        Ok(())
    }

    pub fn close(&self) -> Result<(), String> {
        self.0.lock().map_err(|_| "Probe I/O unavailable")?.take();
        Ok(())
    }

    async fn dispatch<T: Send + 'static>(
        &self,
        session: u32,
        task: impl FnOnce(&mut Option<Poll>) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = oneshot::channel();
        {
            let guard = self.0.lock().map_err(|_| "Probe I/O unavailable")?;
            let queue = guard
                .as_ref()
                .filter(|queue| queue.session == session)
                .ok_or("Probe I/O session changed")?;
            queue
                .sender
                .try_send(Box::new(move |active| {
                    if !tx.is_closed() {
                        let _ = tx.send(task(active));
                    }
                }))
                .map_err(|_| "Probe I/O stopped or queue full")?;
        }
        rx.await.map_err(|_| "Probe I/O thread stopped")?
    }

    pub(super) async fn execute<T: Send + 'static>(
        &self,
        session: u32,
        task: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        self.dispatch(session, move |_| task()).await
    }

    pub(super) async fn start(
        &self,
        session: u32,
        token: u32,
        period_us: u32,
        sample: Sample,
    ) -> Result<Value, String> {
        if token == 0 || period_us == 0 {
            return Err("Invalid polling token or period".into());
        }
        self.dispatch(session, move |active| {
            if active.is_some() {
                return Err("Another host capture is active".into());
            }
            let start = Instant::now();
            *active = Some(Poll {
                token,
                start,
                next: start + Duration::from_micros(period_us.into()),
                expires: start + LEASE,
                period: Duration::from_micros(period_us.into()),
                sample,
                records: Vec::new(),
                bytes: 0,
                error: None,
                skipped: 0,
            });
            Ok(Value::Null)
        })
        .await
    }

    pub(super) async fn drain(
        &self,
        session: u32,
        token: u32,
        stop: bool,
    ) -> Result<Value, String> {
        self.dispatch(session, move |active| {
            let poll = active
                .as_mut()
                .filter(|p| p.token == token)
                .ok_or("Host capture expired or changed")?;
            let reply = json!({"records":poll.records,"error":poll.error,"skipped":poll.skipped});
            if stop || poll.error.is_some() {
                *active = None;
            } else {
                poll.records.clear();
                poll.bytes = 0;
                poll.skipped = 0;
                poll.expires = Instant::now() + LEASE;
            }
            Ok(reply)
        })
        .await
    }
}

// A crashed or navigated workbench must not keep reading an RTT ring.
// Stop before issuing a destructive read if its reply might not fit.
const LEASE: Duration = Duration::from_secs(3);
const MAX_BYTES: usize = 256 * 1024;
const MAX_TRANSFER: usize = 8192;
struct Poll {
    token: u32,
    start: Instant,
    next: Instant,
    expires: Instant,
    period: Duration,
    sample: Sample,
    records: Vec<(u64, Vec<u8>)>,
    bytes: usize,
    error: Option<String>,
    skipped: u32,
}

impl Poll {
    fn tick(&mut self) {
        let now = Instant::now();
        // Keep the sampling phase despite timer jitter, without replaying a
        // backlog after a long USB transfer or a foreground operation.
        self.next += self.period;
        if self.next < now {
            self.next = now;
        }
        if self.records.len() >= 2048 || self.bytes > MAX_BYTES - MAX_TRANSFER {
            self.error = Some("Host capture buffer full".into());
        } else {
            match (self.sample)() {
                Ok(Some(bytes)) => {
                    self.bytes += bytes.len();
                    self.records
                        .push((now.duration_since(self.start).as_micros() as u64, bytes));
                }
                Ok(None) => {
                    // The caller of a foreground job may already hold the
                    // operation lock while waiting for this very thread.
                    self.skipped += 1;
                    self.next = self.next.max(now + Duration::from_millis(1));
                }
                Err(error) => self.error = Some(error),
            }
        }
        if self.error.is_some() {
            self.next = self.expires;
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(crate) enum Transfer {
    Read { address: u32, length: u32 },
    Write { address: u32, data: Vec<u8> },
}

pub(super) fn validate(ops: &[Transfer], read_only: bool) -> Result<bool, String> {
    if ops.is_empty() || ops.len() > 64 {
        return Err("Expected 1 to 64 memory operations".into());
    }
    let mut total = 0;
    let mut writes = false;
    for op in ops {
        let (address, size) = match op {
            Transfer::Read { address, length } => (*address, *length as usize),
            Transfer::Write { address, data } if !read_only => {
                writes = true;
                (*address, data.len())
            }
            _ => return Err("Host sampling only accepts reads".into()),
        };
        if size == 0
            || size > MAX_TRANSFER - total
            || address.checked_add((size - 1) as u32).is_none()
        {
            return Err("Invalid memory sequence range or size".into());
        }
        total += size;
    }
    Ok(writes)
}

pub(super) fn transfer(arm: &mut Arm<'_>, ops: &mut [Transfer]) -> Result<Vec<u8>, String> {
    let mut result = Vec::new();
    for (index, op) in ops.iter_mut().enumerate() {
        let receipt = match op {
            Transfer::Read { address, length } => {
                let offset = result.len();
                result.resize(offset + *length as usize, 0);
                arm.debug_memory(*address, &mut result[offset..], true)
            }
            Transfer::Write { address, data } => arm.debug_memory(*address, data, false),
        };
        receipt.map_err(|error| {
            format!("Memory operation {index} failed, earlier writes may have completed: {error}")
        })?;
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Plan {
    #[serde(default)]
    pub(super) operations: Vec<Transfer>,
    period_us: Option<u32>,
    rtt: Option<Vec<u8>>,
}

impl Plan {
    pub(super) fn sampler(
        mut self,
        route: super::MemoryRoute,
        clock_hz: u32,
        link: super::ArmLink,
        ap: u8,
        selected: Option<super::DebugRoute>,
    ) -> Result<(u32, Sample), String> {
        use crate::cortex_bridge::ArmExchange;
        use tauri::Manager;
        let period = self.period_us.ok_or("Missing host capture period")?;
        let base = selected.map(|route| route.port.base);
        if let Some(payload) = &self.rtt {
            if !self.operations.is_empty() || !matches!(period, 50000 | 100000 | 200000 | 500000) {
                return Err("Invalid RTT polling plan".into());
            }
            check_rtt(
                payload,
                clock_hz,
                ap,
                base,
                matches!(link, super::ArmLink::Jtag { .. }),
            )?;
        } else {
            validate(&self.operations, true)?;
        }
        let sample = move || {
            let usb = route.exchange.app.state::<super::ProbeXUsbState>();
            // Never wait for this lock on the I/O thread: the foreground
            // owner can be waiting for a queued memory transfer to finish.
            let Ok(_owner) = usb.cortex_operation.try_lock() else {
                return Ok(None);
            };
            tokio::runtime::Handle::current().block_on(usb.check_poll_target(
                route.exchange.session,
                ap,
                base,
            ))?;
            if let Some(payload) = &self.rtt {
                let reply = route.exchange.clone().exchange(3, 8, payload, 3000)?;
                if reply.status != 0 {
                    return Err(format!("RTT read failed: {:#04x}", reply.status));
                }
                let body = reply.body;
                if body.len() < 12
                    || body.len() > 524
                    || usize::from(u16::from_le_bytes([body[0], body[1]])) != body.len() - 12
                {
                    return Err("Invalid RTT receipt".into());
                }
                return Ok(Some(body[12..].to_vec()));
            }
            let mut arm =
                Arm::from_wire(Box::new(route.clone().bridge()), clock_hz, link, ap, None);
            if let Some(selected) = selected {
                selected.bind(&mut arm)?;
            }
            transfer(&mut arm, &mut self.operations).map(Some)
        };
        Ok((period, Box::new(sample)))
    }
}

// Reuse the firmware's RTT command, including its descriptor validation
// and ring-offset update. Only a bounded UP read may ever be repeated.
fn check_rtt(
    payload: &[u8],
    clock: u32,
    ap: u8,
    base: Option<u64>,
    jtag: bool,
) -> Result<(), String> {
    let valid = match base {
        Some(base) => {
            payload.len() == 20
                && payload[10] == 0
                && payload[11] & 0xf0 == if jtag { 0x20 } else { 0x40 }
                && payload[12..] == base.to_le_bytes()
        }
        None => payload.len() == 12 && payload[10] == ap && payload[11] & 0xf0 == 0,
    };
    if !valid || payload[4..8] != clock.to_le_bytes() || payload[8..10] != 512u16.to_le_bytes() {
        return Err("Invalid RTT read or AP route".into());
    }
    let address = u32::from_le_bytes(payload[..4].try_into().unwrap());
    if address == 0 || address & 3 != 0 || address.checked_add(24 * 33 - 1).is_none() {
        return Err("Invalid RTT address".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_entire_sequence_before_any_io() {
        let write = || Transfer::Write {
            address: 4,
            data: vec![1; 4],
        };
        let read = |address, length| Transfer::Read { address, length };
        assert!(validate(&[write(), read(4, 4)], false).unwrap());
        assert!(!validate(&[read(0, 8192)], true).unwrap());
        assert!(validate(&[write()], true).is_err());
        assert!(validate(&[write(), read(u32::MAX, 2)], false).is_err());
        assert!(validate(&[write(), read(0, 8192)], false).is_err());
        assert!(validate(&[read(0, 0)], false).is_err());
        assert!(validate(&[], false).is_err());
        assert!(serde_json::from_value::<Transfer>(
            json!({"address": 4, "length": 4, "data": [1]})
        )
        .is_err());
    }

    #[test]
    fn rtt_rejects_down_writes_and_stale_routes() {
        let mut payload = [0; 20];
        payload[..4].copy_from_slice(&0x2000_0100u32.to_le_bytes());
        payload[4..8].copy_from_slice(&8_000_000u32.to_le_bytes());
        payload[8..10].copy_from_slice(&512u16.to_le_bytes());
        payload[10] = 3;
        payload[11] = 1;
        assert!(check_rtt(&payload[..12], 8_000_000, 3, None, false).is_ok());
        assert!(check_rtt(&payload[..12], 8_000_000, 0, None, false).is_err());
        payload[10] = 0;
        payload[11] |= 0x40;
        payload[12..].copy_from_slice(&0x2000u64.to_le_bytes());
        assert!(check_rtt(&payload, 8_000_000, 3, Some(0x2000), false).is_ok());
        assert!(check_rtt(&payload, 8_000_000, 3, Some(0x4000), false).is_err());
        assert!(check_rtt(&payload, 8_000_000, 3, Some(0x2000), true).is_err());
        payload[11] = 0x20;
        assert!(check_rtt(&payload, 8_000_000, 3, Some(0x2000), true).is_ok());
        assert!(check_rtt(&payload, 8_000_000, 3, Some(0x2000), false).is_err());
        payload[11] = 0x40;
        payload[11] |= 0x80;
        assert!(check_rtt(&payload, 8_000_000, 3, Some(0x2000), false).is_err());
        assert!(check_rtt(&[], 8_000_000, 3, None, false).is_err());
    }

    #[tokio::test]
    async fn single_owner_rejects_late_stop_and_previous_session() {
        let worker = SessionIo::default();
        worker.open(7).unwrap();
        let id = worker
            .execute(7, || Ok(std::thread::current().id()))
            .await
            .unwrap();
        assert_ne!(id, std::thread::current().id());
        let (sent, received) = oneshot::channel();
        let mut receipt = Some(sent);
        worker
            .start(
                7,
                1,
                1000,
                Box::new(move || {
                    assert_eq!(std::thread::current().id(), id);
                    if let Some(sent) = receipt.take() {
                        sent.send(()).unwrap();
                        return Ok(Some(vec![1, 2]));
                    }
                    Err("read failed".into())
                }),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), received)
            .await
            .unwrap()
            .unwrap();
        assert!(worker.drain(7, 2, true).await.is_err());
        let result = worker.drain(7, 1, true).await.unwrap();
        assert_eq!(result["records"][0][1], json!([1, 2]));
        assert!(worker.drain(7, 1, true).await.is_err());
        worker.close().unwrap();
        worker.open(8).unwrap();
        assert!(worker.execute(7, || Ok(())).await.is_err());
        worker.close().unwrap();
    }

    #[test]
    fn buffer_exhaustion_stops_before_consuming_another_ring_record() {
        let now = Instant::now();
        let mut poll = Poll {
            token: 1,
            start: now,
            next: now,
            expires: now + LEASE,
            period: Duration::from_millis(1),
            sample: Box::new(|| panic!("full buffer must not issue USB reads")),
            records: vec![],
            bytes: MAX_BYTES,
            error: None,
            skipped: 0,
        };
        poll.tick();
        assert!(poll.error.is_some());
        assert_eq!(poll.next, poll.expires);
    }
}
