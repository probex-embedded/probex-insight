// SPDX-License-Identifier: BSD-3-Clause

//! In-process event stream for direct-USB target notifications.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};

use probex_proto::EventKind;

type Delivery = (EventKind, Option<[u32; 8]>);

enum Receiver {
    Plain(mpsc::Receiver<EventKind>),
    Local(mpsc::Receiver<Delivery>, Arc<AtomicBool>),
}

/// Receiver for asynchronous target stop/resume/reset events.
pub struct EventStream {
    rx: Receiver,
}

impl EventStream {
    pub fn new(rx: mpsc::Receiver<EventKind>) -> Self {
        Self {
            rx: Receiver::Plain(rx),
        }
    }

    pub fn from_sender() -> (mpsc::Sender<EventKind>, Self) {
        let (tx, rx) = mpsc::channel();
        (tx, Self::new(rx))
    }

    /// Opt in to expedited register delivery on an exclusive local RV32 session.
    /// Broker and externally supplied streams continue to deliver ordinary events.
    pub fn request_stop_registers(&self) {
        if let Receiver::Local(_, requested) = &self.rx {
            requested.store(true, Ordering::Release);
        }
    }

    /// Registers have the order of DmStop::regs and belong only to this event.
    pub fn recv_with_registers(&self) -> Result<Delivery, mpsc::RecvError> {
        match &self.rx {
            Receiver::Plain(rx) => rx.recv().map(|event| (event, None)),
            Receiver::Local(rx, _) => rx.recv(),
        }
    }

    pub fn recv(&self) -> Result<EventKind, mpsc::RecvError> {
        self.recv_with_registers().map(|(event, _)| event)
    }

    pub fn try_recv(&self) -> Result<EventKind, mpsc::TryRecvError> {
        match &self.rx {
            Receiver::Plain(rx) => rx.try_recv(),
            Receiver::Local(rx, _) => rx.try_recv().map(|(event, _)| event),
        }
    }

    /// Wait for an event within the caller's deadline.
    pub fn recv_timeout(
        &self,
        timeout: std::time::Duration,
    ) -> Result<EventKind, mpsc::RecvTimeoutError> {
        match &self.rx {
            Receiver::Plain(rx) => rx.recv_timeout(timeout),
            Receiver::Local(rx, _) => rx.recv_timeout(timeout).map(|(event, _)| event),
        }
    }
}

struct Subscriber {
    tx: mpsc::Sender<Delivery>,
    expedited: Weak<AtomicBool>,
}

/// Fan-out hub shared between a running `SessionEngine` and active subscribers.
#[derive(Clone, Default)]
pub struct EventHub {
    subscribers: Arc<Mutex<Vec<Subscriber>>>,
}

impl EventHub {
    pub(crate) fn has_multiple_subscribers(&self) -> bool {
        self.subscribers
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.expedited.strong_count() != 0)
            .nth(1)
            .is_some()
    }

    pub(crate) fn wants_stop_registers(&self) -> bool {
        let mut subscribers = self.subscribers.lock().unwrap();
        subscribers.retain(|s| s.expedited.strong_count() != 0);
        matches!(&subscribers[..], [s] if s.expedited.upgrade().is_some_and(|flag| flag.load(Ordering::Acquire)))
    }

    pub fn subscribe(&self) -> EventStream {
        let (tx, rx) = mpsc::channel();
        let requested = Arc::new(AtomicBool::new(false));
        let mut subscribers = self.subscribers.lock().unwrap();
        subscribers.retain(|s| s.expedited.strong_count() != 0);
        subscribers.push(Subscriber {
            tx,
            expedited: Arc::downgrade(&requested),
        });
        EventStream {
            rx: Receiver::Local(rx, requested),
        }
    }

    pub fn publish(&self, event: EventKind) {
        self.publish_with_registers(event, None);
    }

    pub(crate) fn publish_with_registers(&self, event: EventKind, regs: Option<[u32; 8]>) {
        let mut subscribers = self.subscribers.lock().unwrap();
        subscribers.retain(|s| s.tx.send((event.clone(), regs)).is_ok());
    }
}
