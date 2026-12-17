// SPDX-License-Identifier: BSD-3-Clause

//! Bounded control and lossy telemetry event distribution.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use probex_proto::{BrokerEvent, ClientId, PrincipalRole, TelemetryBatch};

pub const CONTROL_QUEUE_MESSAGES: usize = 256;
pub const CONTROL_QUEUE_BYTES: usize = 4 * 1024 * 1024;
pub const CONTROL_STALL_TIMEOUT: Duration = Duration::from_secs(2);

pub struct EventReceiver {
    id: u64,
    rx: Receiver<Arc<BrokerEvent>>,
    queued_bytes: Arc<AtomicUsize>,
}

impl EventReceiver {
    pub fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<Arc<BrokerEvent>, mpsc::RecvTimeoutError> {
        let event = self.rx.recv_timeout(timeout)?;
        self.account_received(&event);
        Ok(event)
    }

    pub fn try_recv(&self) -> Result<Arc<BrokerEvent>, TryRecvError> {
        let event = self.rx.try_recv()?;
        self.account_received(&event);
        Ok(event)
    }

    pub fn id(&self) -> u64 {
        self.id
    }

    fn account_received(&self, event: &BrokerEvent) {
        let size = serde_json::to_vec(event)
            .map(|bytes| bytes.len())
            .unwrap_or(0);
        self.queued_bytes.fetch_sub(size, Ordering::AcqRel);
    }
}

struct ControlSubscriber {
    client: ClientId,
    role: PrincipalRole,
    tx: mpsc::SyncSender<Arc<BrokerEvent>>,
    queued_bytes: Arc<AtomicUsize>,
    full_since: Option<Instant>,
}

#[derive(Clone)]
pub struct ControlBus {
    inner: Arc<Mutex<ControlBusState>>,
}

struct ControlBusState {
    next_id: u64,
    subscribers: BTreeMap<u64, ControlSubscriber>,
    max_messages: usize,
    max_bytes: usize,
    stall_timeout: Duration,
}

impl Default for ControlBus {
    fn default() -> Self {
        Self::new(
            CONTROL_QUEUE_MESSAGES,
            CONTROL_QUEUE_BYTES,
            CONTROL_STALL_TIMEOUT,
        )
    }
}

impl ControlBus {
    pub fn new(max_messages: usize, max_bytes: usize, stall_timeout: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(ControlBusState {
                next_id: 1,
                subscribers: BTreeMap::new(),
                max_messages,
                max_bytes,
                stall_timeout,
            })),
        }
    }

    pub fn subscribe(&self, client: ClientId) -> EventReceiver {
        self.subscribe_as(client, PrincipalRole::ObserverOnly)
    }

    pub fn subscribe_as(&self, client: ClientId, role: PrincipalRole) -> EventReceiver {
        let mut state = self.inner.lock().unwrap();
        let id = state.next_id;
        state.next_id = state.next_id.saturating_add(1);
        let (tx, rx) = mpsc::sync_channel(state.max_messages);
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        state.subscribers.insert(
            id,
            ControlSubscriber {
                client,
                role,
                tx,
                queued_bytes: queued_bytes.clone(),
                full_since: None,
            },
        );
        EventReceiver {
            id,
            rx,
            queued_bytes,
        }
    }

    pub fn unsubscribe(&self, id: u64) {
        self.inner.lock().unwrap().subscribers.remove(&id);
    }

    pub fn unsubscribe_client(&self, client: ClientId) {
        self.inner
            .lock()
            .unwrap()
            .subscribers
            .retain(|_, subscriber| subscriber.client != client);
    }

    /// Never blocks the probe thread. Returns clients that must be disconnected
    /// because their control queue stayed full beyond the configured timeout.
    pub fn publish(&self, event: BrokerEvent) -> Vec<ClientId> {
        let event = Arc::new(event);
        let size = serde_json::to_vec(event.as_ref())
            .map(|bytes| bytes.len())
            .unwrap_or(0);
        let mut state = self.inner.lock().unwrap();
        let now = Instant::now();
        let mut dead = Vec::new();
        let max_bytes = state.max_bytes;
        let stall_timeout = state.stall_timeout;
        state.subscribers.retain(|_, subscriber| {
            match subscriber.tx.try_send(event.clone()) {
                Ok(()) => {
                    subscriber.queued_bytes.fetch_add(size, Ordering::AcqRel);
                    subscriber.full_since = None;
                }
                Err(TrySendError::Full(_)) => {
                    if subscriber
                        .queued_bytes
                        .load(Ordering::Acquire)
                        .saturating_add(size)
                        > max_bytes
                    {
                        dead.push(subscriber.client);
                        return false;
                    }
                    let since = subscriber.full_since.get_or_insert(now);
                    if now.duration_since(*since) >= stall_timeout {
                        dead.push(subscriber.client);
                        return false;
                    }
                }
                Err(TrySendError::Disconnected(_)) => {
                    dead.push(subscriber.client);
                    return false;
                }
            }
            true
        });
        dead.sort_unstable();
        dead.dedup();
        dead
    }

    /// Deliver one event only to the subscribers owned by `client`.
    ///
    /// Capture frames are high-rate internal traffic and must not enter the
    /// broadcast control queue. Returning false means the target subscriber was
    /// missing or its bounded queue could not accept the event.
    pub fn publish_to(&self, client: ClientId, event: BrokerEvent) -> bool {
        let event = Arc::new(event);
        let size = serde_json::to_vec(event.as_ref())
            .map(|bytes| bytes.len())
            .unwrap_or(0);
        let mut state = self.inner.lock().unwrap();
        let now = Instant::now();
        let mut delivered = false;
        for subscriber in state.subscribers.values_mut() {
            if subscriber.client != client {
                continue;
            }
            match subscriber.tx.try_send(event.clone()) {
                Ok(()) => {
                    subscriber.queued_bytes.fetch_add(size, Ordering::AcqRel);
                    subscriber.full_since = None;
                    delivered = true;
                }
                Err(TrySendError::Full(_)) => {
                    subscriber.full_since.get_or_insert(now);
                }
                Err(TrySendError::Disconnected(_)) => {}
            }
        }
        delivered
    }

    pub fn subscriber_count(&self) -> usize {
        self.inner.lock().unwrap().subscribers.len()
    }

    pub fn human_subscriber_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap()
            .subscribers
            .values()
            .filter(|subscriber| subscriber.role == PrincipalRole::Human)
            .count()
    }
}

#[derive(Clone)]
pub struct TelemetryBus {
    state: Arc<TelemetryState>,
    started: Arc<Once>,
}

struct TelemetryState {
    latest: Mutex<Option<(u64, TelemetryBatch)>>,
    generation: AtomicU64,
    subscribers: Mutex<Vec<mpsc::SyncSender<TelemetryBatch>>>,
}

impl Default for TelemetryBus {
    fn default() -> Self {
        Self {
            state: Arc::new(TelemetryState {
                latest: Mutex::new(None),
                generation: AtomicU64::new(0),
                subscribers: Mutex::new(Vec::new()),
            }),
            started: Arc::new(Once::new()),
        }
    }
}

impl TelemetryBus {
    pub fn publish(&self, batch: TelemetryBatch) {
        let generation = self.state.generation.fetch_add(1, Ordering::AcqRel) + 1;
        *self.state.latest.lock().unwrap() = Some((generation, batch));
    }

    pub fn latest(&self) -> Option<(u64, TelemetryBatch)> {
        self.state.latest.lock().unwrap().clone()
    }

    pub fn subscribe(&self) -> Receiver<TelemetryBatch> {
        let (tx, rx) = mpsc::sync_channel(1);
        self.state.subscribers.lock().unwrap().push(tx);
        self.started.call_once(|| {
            let state = self.state.clone();
            std::thread::spawn(move || {
                let mut last_generation = 0;
                loop {
                    std::thread::sleep(Duration::from_millis(16));
                    let latest = state.latest.lock().unwrap().clone();
                    let Some((generation, batch)) = latest else {
                        continue;
                    };
                    if generation == last_generation {
                        continue;
                    }
                    last_generation = generation;
                    state.subscribers.lock().unwrap().retain(|subscriber| {
                        !matches!(
                            subscriber.try_send(batch.clone()),
                            Err(TrySendError::Disconnected(_))
                        )
                    });
                }
            });
        });
        rx
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn activity(n: u64) -> BrokerEvent {
        BrokerEvent::AgentActivity {
            op_id: n,
            agent_name: "agent".into(),
            tool: "probe".into(),
            summary: "working".into(),
            phase: "started".into(),
        }
    }

    #[test]
    fn control_publication_is_nonblocking_and_disconnects_a_stalled_client() {
        let bus = ControlBus::new(1, 1024, Duration::ZERO);
        let receiver = bus.subscribe(ClientId(7));
        assert!(bus.publish(activity(1)).is_empty());
        assert_eq!(bus.publish(activity(2)), vec![ClientId(7)]);
        assert_eq!(bus.subscriber_count(), 0);
        assert!(receiver.try_recv().is_ok());
    }

    #[test]
    fn targeted_capture_publication_does_not_reach_other_clients() {
        let bus = ControlBus::default();
        let owner = bus.subscribe(ClientId(7));
        let observer = bus.subscribe(ClientId(8));
        assert!(bus.publish_to(ClientId(7), activity(1)));
        assert!(
            matches!(owner.try_recv(), Ok(event) if matches!(event.as_ref(), BrokerEvent::AgentActivity { .. }))
        );
        assert!(matches!(observer.try_recv(), Err(TryRecvError::Empty)));
    }

    #[test]
    fn telemetry_keeps_only_the_latest_batch() {
        let bus = TelemetryBus::default();
        bus.publish(TelemetryBatch {
            view_id: 1,
            samples: serde_json::json!([1]),
        });
        bus.publish(TelemetryBatch {
            view_id: 1,
            samples: serde_json::json!([2]),
        });
        assert_eq!(bus.latest().unwrap().1.samples, serde_json::json!([2]));
    }

    #[test]
    fn telemetry_subscribers_receive_a_coalesced_latest_snapshot() {
        let bus = TelemetryBus::default();
        for value in 0..100 {
            bus.publish(TelemetryBatch {
                view_id: 1,
                samples: serde_json::json!(value),
            });
        }
        // Start the worker after the burst so a scheduler pause cannot split it
        // across ticks. The timeout guards against hangs, not delivery latency.
        let receiver = bus.subscribe();
        let batch = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(batch.samples, serde_json::json!(99));
        assert!(matches!(
            receiver.recv_timeout(Duration::from_millis(30)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        bus.publish(TelemetryBatch {
            view_id: 1,
            samples: serde_json::json!(100),
        });
        let update = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(update.samples, serde_json::json!(100));
    }
    #[test]
    fn only_human_subscribers_count_as_foreground_approvers() {
        let bus = ControlBus::default();
        let _agent = bus.subscribe_as(ClientId(1), PrincipalRole::Agent);
        assert_eq!(bus.subscriber_count(), 1);
        assert_eq!(bus.human_subscriber_count(), 0);
        let _human = bus.subscribe_as(ClientId(2), PrincipalRole::Human);
        assert_eq!(bus.subscriber_count(), 2);
        assert_eq!(bus.human_subscriber_count(), 1);
    }
}
