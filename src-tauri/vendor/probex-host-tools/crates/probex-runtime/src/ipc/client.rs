// SPDX-License-Identifier: BSD-3-Clause

//! PXD1 client transport for `probexd`.

use probex_proto::DaemonPolicy;
use std::collections::HashMap;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream as Stream;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use probex_proto::{
    BrokerEvent, ClientError, DaemonClientAuth, DaemonHello, DaemonHelloAck, IpcRequest,
    IpcResponse, MemoryReadMethod,
};

use crate::ipc::auth::{default_endpoint, default_runtime_dir, peer_credentials, AgentToken};
use crate::ipc::framing::{read_frame, write_frame, Frame, MessageKind, FLAG_NON_RETRYABLE_EXACT};

use crate::ipc::auth::PXD1_PROTOCOL_VERSION;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

type Pending = Arc<Mutex<HashMap<u32, mpsc::SyncSender<IpcResponse>>>>;

enum Subscriber {
    Broker(Sender<BrokerEvent>),
    Session(probex_proto::SessionId, Sender<probex_proto::EventKind>),
}

impl Subscriber {
    fn deliver(&self, event: &BrokerEvent) -> bool {
        match (self, event) {
            (Self::Broker(tx), _) => tx.send(event.clone()).is_ok(),
            (Self::Session(id, tx), BrokerEvent::SessionEvent { session, payload })
                if id == session =>
            {
                tx.send(payload.clone()).is_ok()
            }
            (
                Self::Session(id, tx),
                BrokerEvent::TargetStopped {
                    session, snapshot, ..
                },
            ) if id == session => snapshot.stop.as_ref().is_none_or(|stop| {
                tx.send(probex_proto::EventKind::Stopped(stop.event.clone()))
                    .is_ok()
            }),
            _ => true,
        }
    }
}

pub struct DaemonClient {
    keepalive: thread::Thread,
    writer: Arc<Mutex<Stream>>,
    pending: Pending,
    next_request: AtomicU64,
    broker_subscribers: Arc<Mutex<Vec<Subscriber>>>,
    broker_subscribed: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
    ack: DaemonHelloAck,
    kernel_server_pid: Option<u32>,
}

impl DaemonClient {
    pub fn connect(path: &Path, client_name: &str) -> Result<Self, ClientError> {
        Self::connect_agent(
            Stream::connect(path).map_err(|error| ClientError::ConnectionFailed {
                message: format!(
                    "Cannot connect to probexd at {}: {error}. Start probexd or use --daemon off.",
                    path.display()
                ),
            })?,
            client_name,
        )
    }

    fn connect_agent(stream: Stream, client_name: &str) -> Result<Self, ClientError> {
        // Authenticate the server before disclosing the per-user token.
        peer_credentials(stream.as_raw_fd()).map_err(|error| ClientError::ConnectionFailed {
            message: format!("Cannot verify probexd peer: {error}"),
        })?;
        let token =
            AgentToken::load(&default_runtime_dir().join("agent.token")).map_err(|error| {
                ClientError::ConnectionFailed {
                    message: format!("Cannot load probexd agent.token: {error}"),
                }
            })?;
        Self::finish_connect(
            stream,
            client_name,
            DaemonClientAuth::AgentToken { token: token.hex() },
            None,
        )
    }

    pub fn connect_with_auth(
        path: &Path,
        client_name: &str,
        auth: DaemonClientAuth,
    ) -> Result<Self, ClientError> {
        let stream = Stream::connect(path).map_err(|error| ClientError::ConnectionFailed {
            message: format!("connect {}: {error}", path.display()),
        })?;
        Self::finish_connect(stream, client_name, auth, None)
    }

    /// Complete the PXD1 handshake on an already-connected stream.
    ///
    /// Desktop uses this with an anonymous `socketpair` handed to a managed
    /// `probexd`; the stream itself is the Human bootstrap capability. Linux
    /// reports the socketpair creator through SO_PEERCRED, not the forked
    /// server, so the caller supplies the PID returned by `spawn`.
    pub fn connect_stream(
        stream: Stream,
        client_name: &str,
        auth: DaemonClientAuth,
        expected_server_pid: u32,
    ) -> Result<Self, ClientError> {
        Self::finish_connect(stream, client_name, auth, Some(expected_server_pid))
    }

    fn finish_connect(
        mut stream: Stream,
        client_name: &str,
        auth: DaemonClientAuth,
        expected_server_pid: Option<u32>,
    ) -> Result<Self, ClientError> {
        {
            if let Err(error) = stream.set_read_timeout(Some(Duration::from_secs(5))) {
                if error.kind() != std::io::ErrorKind::PermissionDenied {
                    return Err(ClientError::ConnectionFailed {
                        message: error.to_string(),
                    });
                }
            }
            if let Err(error) = stream.set_write_timeout(Some(Duration::from_secs(5))) {
                if error.kind() != std::io::ErrorKind::PermissionDenied {
                    return Err(ClientError::ConnectionFailed {
                        message: error.to_string(),
                    });
                }
            }
        }
        let hello = DaemonHello {
            protocol_version: PXD1_PROTOCOL_VERSION,
            client_name: client_name.into(),
            peer_pid: Some(std::process::id()),
            auth,
        };
        let json = serde_json::to_vec(&hello).map_err(|error| ClientError::SerializationError {
            message: error.to_string(),
        })?;
        write_frame(
            &mut stream,
            &Frame::new(MessageKind::Hello, 0, json, Vec::new()).map_err(|error| {
                ClientError::SerializationError {
                    message: error.to_string(),
                }
            })?,
        )
        .map_err(|error| ClientError::ConnectionFailed {
            message: error.to_string(),
        })?;
        let ack_frame = read_frame(&mut stream).map_err(|error| ClientError::ConnectionFailed {
            message: error.to_string(),
        })?;
        if ack_frame.header.kind != MessageKind::HelloAck {
            return Err(ClientError::InvalidResponse);
        }
        let ack: DaemonHelloAck = serde_json::from_slice(&ack_frame.json).map_err(|error| {
            ClientError::SerializationError {
                message: error.to_string(),
            }
        })?;
        if ack.protocol_version != PXD1_PROTOCOL_VERSION {
            return Err(ClientError::VersionMismatch {
                client: PXD1_PROTOCOL_VERSION.to_string(),
                daemon: ack.protocol_version.to_string(),
            });
        }
        let kernel_server_pid = if let Some(expected_pid) = expected_server_pid {
            if ack.daemon_pid != expected_pid {
                return Err(ClientError::ConnectionFailed {
                    message: format!(
                        "managed probexd pid {} disagrees with spawned child pid {expected_pid}",
                        ack.daemon_pid
                    ),
                });
            }
            Some(expected_pid)
        } else {
            let peer = peer_credentials(stream.as_raw_fd());
            match peer {
                Ok(peer) => {
                    if let Some(pid) = peer.pid {
                        if pid != ack.daemon_pid {
                            return Err(ClientError::ConnectionFailed {
                                message: format!(
                                    "kernel server pid {pid} disagrees with HelloAck daemon_pid {}",
                                    ack.daemon_pid
                                ),
                            });
                        }
                    }
                    peer.pid
                }
                Err(error)
                    if cfg!(test) && error.kind() == std::io::ErrorKind::PermissionDenied =>
                {
                    None
                }
                Err(error) => {
                    return Err(ClientError::ConnectionFailed {
                        message: format!("cannot verify probexd peer pid: {error}"),
                    })
                }
            }
        };
        let reader = {
            if let Err(error) = stream.set_read_timeout(None) {
                if error.kind() != std::io::ErrorKind::PermissionDenied {
                    return Err(ClientError::ConnectionFailed {
                        message: error.to_string(),
                    });
                }
            }
            stream
                .try_clone()
                .map_err(|error| ClientError::ConnectionFailed {
                    message: error.to_string(),
                })?
        };
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let broker_subscribers = Arc::new(Mutex::new(Vec::new()));
        let broker_subscribed = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));
        let last_seen = Arc::new(Mutex::new(Instant::now()));
        spawn_reader(
            reader,
            pending.clone(),
            broker_subscribers.clone(),
            alive.clone(),
            last_seen.clone(),
        );
        let writer = Arc::new(Mutex::new(stream));
        let keepalive = spawn_keepalive(
            writer.clone(),
            alive.clone(),
            last_seen,
            Duration::from_secs(10),
        );
        Ok(Self {
            keepalive: keepalive.thread().clone(),
            writer,
            pending,
            next_request: AtomicU64::new(1),
            broker_subscribers,
            broker_subscribed,
            alive,
            ack,
            kernel_server_pid,
        })
    }

    pub fn hello_ack(&self) -> &DaemonHelloAck {
        &self.ack
    }

    pub fn kernel_server_pid(&self) -> Option<u32> {
        self.kernel_server_pid
    }

    pub fn request_with_bulk(
        &self,
        request: &IpcRequest,
        bulk: &[u8],
    ) -> Result<IpcResponse, ClientError> {
        if !self.alive.load(Ordering::Acquire) {
            return Err(ClientError::ConnectionFailed {
                message: "probexd connection is closed".into(),
            });
        }
        let request_id = self.next_request.fetch_add(1, Ordering::Relaxed) as u32;
        let json =
            serde_json::to_vec(request).map_err(|error| ClientError::SerializationError {
                message: error.to_string(),
            })?;
        let mut frame =
            Frame::new(MessageKind::Request, request_id, json, bulk.to_vec()).map_err(|error| {
                ClientError::SerializationError {
                    message: error.to_string(),
                }
            })?;
        let exact = non_retryable_exact(request);
        if exact {
            frame = frame.flags(FLAG_NON_RETRYABLE_EXACT).map_err(|error| {
                ClientError::SerializationError {
                    message: error.to_string(),
                }
            })?;
        }
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap();
            // Register under the same lock that drains waiters on EOF.
            if !self.alive.load(Ordering::Acquire) {
                return Err(ClientError::ConnectionFailed {
                    message: "probexd connection is closed".into(),
                });
            }
            pending.insert(request_id, tx);
        }
        let write = {
            let mut writer = self.writer.lock().unwrap();
            write_frame(&mut *writer, &frame)
        };
        if let Err(error) = write {
            self.pending.lock().unwrap().remove(&request_id);
            return Err(ClientError::ConnectionFailed {
                message: error.to_string(),
            });
        }
        rx.recv_timeout(REQUEST_TIMEOUT).map_err(|error| {
            self.pending.lock().unwrap().remove(&request_id);
            if exact {
                let (address, width, length) = match request {
                    IpcRequest::ReadMemoryExact {
                        addr, width, len, ..
                    }
                    | IpcRequest::WriteMemoryExact {
                        addr, width, len, ..
                    } => (*addr, *width, *len),
                    _ => (0, 0, bulk.len() as u32),
                };
                return ClientError::ExactMemoryUnknown {
                    address,
                    width,
                    length,
                    message: "probexd connection was lost after an exact request; do not replay"
                        .into(),
                };
            }
            match error {
                mpsc::RecvTimeoutError::Timeout => ClientError::Timeout {
                    ms: REQUEST_TIMEOUT.as_millis() as u64,
                },
                mpsc::RecvTimeoutError::Disconnected => ClientError::ConnectionFailed {
                    message: "probexd connection closed before the response arrived".into(),
                },
            }
        })
    }

    pub fn cancel(&self, request_id: u32) -> Result<(), ClientError> {
        let frame = Frame::new(MessageKind::Cancel, request_id, Vec::new(), Vec::new()).map_err(
            |error| ClientError::SerializationError {
                message: error.to_string(),
            },
        )?;
        self.write_frame(frame)
    }

    /// Cancel every request currently awaiting a response on this connection.
    /// MCP executes one foreground tool at a time, so this maps a JSON-RPC
    /// cancellation to the active PXD1 request without trusting client IDs.
    pub fn cancel_active_requests(&self) -> Result<(), ClientError> {
        let request_ids: Vec<_> = self.pending.lock().unwrap().keys().copied().collect();
        for request_id in request_ids {
            self.cancel(request_id)?;
        }
        Ok(())
    }

    pub fn ping(&self) -> Result<(), ClientError> {
        let request_id = self.next_request.fetch_add(1, Ordering::Relaxed) as u32;
        let frame =
            Frame::new(MessageKind::Ping, request_id, Vec::new(), Vec::new()).map_err(|error| {
                ClientError::SerializationError {
                    message: error.to_string(),
                }
            })?;
        self.write_frame(frame)?;
        Ok(())
    }

    pub fn subscribe_broker_events(&self) -> Result<Receiver<BrokerEvent>, ClientError> {
        let (tx, rx) = mpsc::channel();
        self.subscribe(Subscriber::Broker(tx))?;
        Ok(rx)
    }

    pub(crate) fn subscribe_session(
        &self,
        session: probex_proto::SessionId,
    ) -> Result<crate::EventStream, ClientError> {
        let (tx, rx) = crate::EventStream::from_sender();
        self.subscribe(Subscriber::Session(session, tx))?;
        Ok(rx)
    }

    fn subscribe(&self, subscriber: Subscriber) -> Result<(), ClientError> {
        {
            let mut subscribers = self.broker_subscribers.lock().unwrap();
            if !self.alive.load(Ordering::Acquire) {
                return Err(ClientError::ConnectionFailed {
                    message: "probexd connection is closed".into(),
                });
            }
            subscribers.push(subscriber);
        }
        if self.broker_subscribed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        match self.request_with_bulk(&IpcRequest::SubscribeBrokerEvents, &[])? {
            IpcResponse::BrokerEventsSubscribed | IpcResponse::Ok => Ok(()),
            IpcResponse::Error { error } => {
                self.broker_subscribed.store(false, Ordering::Release);
                Err(ClientError::Daemon(error))
            }
            _ => {
                self.broker_subscribed.store(false, Ordering::Release);
                Err(ClientError::InvalidResponse)
            }
        }
    }

    fn write_frame(&self, frame: Frame) -> Result<(), ClientError> {
        let mut writer = self.writer.lock().unwrap();
        write_frame(&mut *writer, &frame).map_err(|error| ClientError::ConnectionFailed {
            message: error.to_string(),
        })
    }
}

fn spawn_reader(
    mut reader: Stream,
    pending: Pending,
    broker_subscribers: Arc<Mutex<Vec<Subscriber>>>,
    alive: Arc<AtomicBool>,
    last_seen: Arc<Mutex<Instant>>,
) {
    thread::spawn(move || {
        while let Ok(frame) = read_frame(&mut reader) {
            *last_seen.lock().unwrap() = Instant::now();
            match frame.header.kind {
                MessageKind::Response => {
                    let response = match serde_json::from_slice::<IpcResponse>(&frame.json) {
                        Ok(response) => response,
                        Err(_) => break,
                    };
                    if let Some(tx) = pending.lock().unwrap().remove(&frame.header.req_id) {
                        let _ = tx.send(response);
                    }
                }
                MessageKind::Event | MessageKind::TelemetryBatch => {
                    if let Ok(event) = serde_json::from_slice::<BrokerEvent>(&frame.json) {
                        broker_subscribers
                            .lock()
                            .unwrap()
                            .retain(|subscriber| subscriber.deliver(&event));
                    }
                }
                MessageKind::Pong => {}
                _ => {}
            }
        }
        alive.store(false, Ordering::Release);
        // Dropping all senders wakes callers immediately, including exact requests
        // whose results must now be reported as unknown rather than retried.
        pending.lock().unwrap().clear();
        broker_subscribers.lock().unwrap().clear();
        let _ = reader.shutdown(std::net::Shutdown::Both);
    });
}

fn spawn_keepalive(
    writer: Arc<Mutex<Stream>>,
    alive: Arc<AtomicBool>,
    last_seen: Arc<Mutex<Instant>>,
    interval: Duration,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut request_id = 1u32;
        while alive.load(Ordering::Acquire) {
            thread::park_timeout(interval);
            if !alive.load(Ordering::Acquire) {
                break;
            }
            if last_seen.lock().unwrap().elapsed() > Duration::from_secs(30) {
                alive.store(false, Ordering::Release);
                if let Ok(writer) = writer.lock() {
                    let _ = writer.shutdown(std::net::Shutdown::Both);
                }
                break;
            }
            let frame = match Frame::new(MessageKind::Ping, request_id, Vec::new(), Vec::new()) {
                Ok(frame) => frame,
                Err(_) => break,
            };
            let result = writer
                .lock()
                .map_err(|_| ())
                .and_then(|mut writer| write_frame(&mut *writer, &frame).map_err(|_| ()));
            if result.is_err() {
                alive.store(false, Ordering::Release);
                if let Ok(writer) = writer.lock() {
                    let _ = writer.shutdown(std::net::Shutdown::Both);
                }
                break;
            }
            request_id = request_id.wrapping_add(1);
        }
    })
}

impl Drop for DaemonClient {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        // Release the heartbeat thread without waiting another ten seconds.
        self.keepalive.unpark();
        if let Ok(writer) = self.writer.lock() {
            let _ = writer.shutdown(std::net::Shutdown::Both);
        }
    }
}

fn non_retryable_exact(request: &IpcRequest) -> bool {
    matches!(
        request,
        IpcRequest::ReadMemoryExact { .. }
            | IpcRequest::WriteMemoryExact { .. }
            | IpcRequest::ReadDmWalk { .. }
            | IpcRequest::WaitDmStop { .. }
            | IpcRequest::ReadDmStop { .. }
            | IpcRequest::ReadDmVector { .. }
            | IpcRequest::ReadMemoryVia {
                method: MemoryReadMethod::Abstract | MemoryReadMethod::ProgramBuffer,
                ..
            }
    )
}

pub fn connect_for_policy(
    policy: DaemonPolicy,
    client_name: &str,
) -> Result<Option<DaemonClient>, ClientError> {
    match policy {
        DaemonPolicy::Disabled => Ok(None),
        DaemonPolicy::Required => DaemonClient::connect(&default_endpoint(), client_name).map(Some),
        DaemonPolicy::Endpoint(path) => DaemonClient::connect(&path, client_name).map(Some),
        DaemonPolicy::Auto => {
            let endpoint = default_endpoint();
            match Stream::connect(&endpoint) {
                Ok(stream) => DaemonClient::connect_agent(stream, client_name).map(Some),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    Ok(None)
                }
                Err(e) => Err(ClientError::ConnectionFailed {
                    message: format!("connect {}: {e}", endpoint.display()),
                }),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::RuntimeService;
    use crate::ipc::auth::PeerCredentials;
    use crate::RuntimeClient;
    use probex_proto::{
        AgentSafetyPolicy, BootstrapMode, LeaseKind, LeaseType, PrincipalRole, SessionConfig,
        SessionOpened,
    };
    use std::os::unix::net::UnixStream;

    #[test]
    fn managed_socketpair_uses_the_spawned_pid_instead_of_peercred_creator_pid() {
        use crate::ipc::framing::{read_frame, write_frame, Frame, MessageKind};

        let (client_stream, mut server_stream) = UnixStream::pair().unwrap();
        let spawned_pid = std::process::id() + 1;
        let server = thread::spawn(move || {
            let _hello = read_frame(&mut server_stream).unwrap();
            let ack = probex_proto::DaemonHelloAck {
                protocol_version: crate::ipc::auth::PXD1_PROTOCOL_VERSION,
                daemon_pid: spawned_pid,
                bootstrap_peer_pid: Some(std::process::id()),
                bootstrap_mode: BootstrapMode::ManagedPipe,
                role: PrincipalRole::Human,
                policy: AgentSafetyPolicy::default(),
            };
            write_frame(
                &mut server_stream,
                &Frame::new(
                    MessageKind::HelloAck,
                    0,
                    serde_json::to_vec(&ack).unwrap(),
                    Vec::new(),
                )
                .unwrap(),
            )
            .unwrap();
            // Keep the peer open until the client finishes configuring the socket.
            server_stream
        });
        let client = DaemonClient::finish_connect(
            client_stream,
            "managed-socketpair-test",
            DaemonClientAuth::HumanChallenge {
                challenge: String::new(),
            },
            Some(spawned_pid),
        )
        .unwrap();
        assert_eq!(client.kernel_server_pid(), Some(spawned_pid));
        server.join().unwrap();
    }

    #[test]
    fn daemon_spi_port_negotiates_and_releases_its_lease() {
        use crate::ipc::framing::{read_frame, write_frame, Frame, MessageKind};

        let (client_stream, mut server_stream) = UnixStream::pair().unwrap();
        let token = AgentToken::generate().unwrap();
        let server_token = token.clone();
        let detached = Arc::new(AtomicBool::new(false));
        let detached_server = detached.clone();
        let server = thread::spawn(move || {
            let hello_frame = read_frame(&mut server_stream).unwrap();
            let hello: probex_proto::DaemonHello =
                serde_json::from_slice(&hello_frame.json).unwrap();
            let presented = match hello.auth {
                probex_proto::DaemonClientAuth::AgentToken { token } => token,
                _ => panic!("expected agent token"),
            };
            assert!(server_token.verify(&presented));
            let ack = probex_proto::DaemonHelloAck {
                protocol_version: crate::ipc::auth::PXD1_PROTOCOL_VERSION,
                daemon_pid: std::process::id(),
                bootstrap_peer_pid: None,
                bootstrap_mode: BootstrapMode::Service,
                role: PrincipalRole::Agent,
                policy: AgentSafetyPolicy::default(),
            };
            write_frame(
                &mut server_stream,
                &Frame::new(
                    MessageKind::HelloAck,
                    0,
                    serde_json::to_vec(&ack).unwrap(),
                    Vec::new(),
                )
                .unwrap(),
            )
            .unwrap();
            let mut tunneled = false;
            let mut done = false;
            while let Ok(frame) = read_frame(&mut server_stream) {
                let request: IpcRequest = serde_json::from_slice(&frame.json).unwrap();
                let response = match request {
                    IpcRequest::AttachRaw { .. } => IpcResponse::Json {
                        value: serde_json::json!({
                            "session": 7,
                            "transport": probex_proto::TransportType::Jtag4Wire,
                            "clock_hz": 1_000_000,
                            "jtag_info": {
                                "major": 1,
                                "minor": 4,
                                "max_cycles": 32768,
                                "capabilities": 0,
                                "jtag_freq_bitmap": [0, 0, 0, 0],
                                "cjtag_freq_bitmap": [0, 0, 0, 0],
                            },
                        }),
                    },
                    IpcRequest::TunnelExchange {
                        session: probex_proto::SessionId(7),
                        tunnel,
                        instance,
                        payload_len,
                    } => {
                        assert_eq!(payload_len as usize, frame.binary.len());
                        let data = match (tunnel, instance, frame.binary.as_slice()) {
                            (0, 0, [1, ..]) => vec![1, 0, 2, 0, 0, 0xf4, 0x1f, 1, 0, 0, 0],
                            (0, 0, [2]) => vec![2, 0, 1, 0x11, 1, 0],
                            (0x11, 1, [0x9f, 0, 0]) => {
                                tunneled = true;
                                vec![0x9f, 0, 0]
                            }
                            other => panic!("unexpected SPI exchange: {other:?}"),
                        };
                        IpcResponse::Data { data }
                    }
                    IpcRequest::Detach {
                        session: probex_proto::SessionId(7),
                        force: false,
                    } if tunneled => {
                        detached_server.store(true, Ordering::Release);
                        done = true;
                        IpcResponse::Ok
                    }
                    other => panic!("unexpected request: {other:?}"),
                };
                write_frame(
                    &mut server_stream,
                    &Frame::new(
                        MessageKind::Response,
                        frame.header.req_id,
                        serde_json::to_vec(&response).unwrap(),
                        Vec::new(),
                    )
                    .unwrap(),
                )
                .unwrap();
                if done {
                    break;
                }
            }
        });
        let client = DaemonClient::finish_connect(
            client_stream,
            "raw-session-test",
            DaemonClientAuth::AgentToken { token: token.hex() },
            None,
        )
        .unwrap();
        let runtime = RuntimeClient {
            backend: crate::runtime::ClientBackend::Daemon(Arc::new(client)),
        };
        let mut port = runtime.open_spi_port("any", 1).unwrap();
        assert_eq!(port.command(&[0x9f, 0, 0]).unwrap(), vec![0x9f, 0, 0]);
        drop(port);
        server.join().unwrap();
        assert!(detached.load(Ordering::Acquire));
    }

    #[test]
    fn reader_eof_wakes_pending_requests_and_event_subscribers() {
        let (reader, peer) = UnixStream::pair().unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        let (event_tx, event_rx) = mpsc::channel();
        let pending = Arc::new(Mutex::new(HashMap::from([(1, tx)])));
        let alive = Arc::new(AtomicBool::new(true));
        let subscribers = Arc::new(Mutex::new(vec![Subscriber::Broker(event_tx)]));
        spawn_reader(
            reader,
            pending.clone(),
            subscribers.clone(),
            alive.clone(),
            Arc::new(Mutex::new(Instant::now())),
        );
        drop(peer);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).unwrap_err(),
            mpsc::RecvTimeoutError::Disconnected
        );
        assert_eq!(
            event_rx.recv_timeout(Duration::from_secs(2)).unwrap_err(),
            mpsc::RecvTimeoutError::Disconnected
        );
        assert!(!alive.load(Ordering::Acquire));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn keepalive_and_large_requests_share_one_writer_lock() {
        use crate::ipc::framing::{read_frame, write_frame, Frame, MessageKind};
        use std::sync::atomic::AtomicUsize;

        let (client_stream, mut server_stream) = UnixStream::pair().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let pings = Arc::new(AtomicUsize::new(0));
        let requests_server = requests.clone();
        let pings_server = pings.clone();
        let server = thread::spawn(move || loop {
            let frame = read_frame(&mut server_stream).unwrap();
            match frame.header.kind {
                MessageKind::Request => {
                    assert_eq!(frame.binary.len(), 256 * 1024);
                    requests_server.fetch_add(1, Ordering::AcqRel);
                }
                MessageKind::Ping => {
                    pings_server.fetch_add(1, Ordering::AcqRel);
                }
                other => panic!("unexpected frame {other:?}"),
            }
            if requests_server.load(Ordering::Acquire) >= 10
                && pings_server.load(Ordering::Acquire) > 0
            {
                break;
            }
        });

        let writer = Arc::new(Mutex::new(client_stream));
        let alive = Arc::new(AtomicBool::new(true));
        let last_seen = Arc::new(Mutex::new(Instant::now()));
        let keepalive = spawn_keepalive(
            writer.clone(),
            alive.clone(),
            last_seen,
            Duration::from_millis(1),
        );
        for request_id in 0..10 {
            let frame = Frame::new(
                MessageKind::Request,
                request_id,
                serde_json::to_vec(&IpcRequest::ListProbes).unwrap(),
                vec![0x5a; 256 * 1024],
            )
            .unwrap();
            write_frame(&mut *writer.lock().unwrap(), &frame).unwrap();
            thread::sleep(Duration::from_millis(3));
        }
        alive.store(false, Ordering::Release);
        keepalive.join().unwrap();
        drop(writer);
        server.join().unwrap();
        assert_eq!(requests.load(Ordering::Acquire), 10);
        assert!(pings.load(Ordering::Acquire) > 0);
    }

    #[test]
    fn daemon_client_routes_responses_and_broker_events() {
        let (client_stream, mut server_stream) = UnixStream::pair().unwrap();
        let token = AgentToken::generate().unwrap();
        let server_token = token.clone();
        let service_handle;
        let context = {
            let client = RuntimeClient::with_responder(|request, _| match request {
                IpcRequest::Attach { .. } => IpcResponse::Opened {
                    opened: SessionOpened {
                        wch: None,
                        session: probex_proto::SessionId(1),
                        transport: probex_proto::TransportType::Jtag4Wire,
                        clock_hz: 1_000_000,
                    },
                },
                IpcRequest::ReportAgentActivity { .. } => IpcResponse::Ok,
                IpcRequest::DaemonRpc { operation, .. } if operation == "dm_info" => {
                    IpcResponse::Json {
                        value: serde_json::to_value(probex_core::DmInfo {
                            version: 2,
                            hartsel_bits: 1,
                            dmstatus: 3,
                            abstractcs: 4,
                            sbcs: 5,
                            capabilities: 6,
                            datacount: 1,
                            progbufsize: 2,
                            sbasize: 32,
                            sbaccess_mask: 1,
                        })
                        .unwrap(),
                    }
                }
                _ => IpcResponse::Ok,
            });
            let service = RuntimeService::with_resolver(
                client,
                AgentSafetyPolicy::default(),
                Arc::new(|_| Ok(probex_proto::ProbeKey::Serial("PXOB-TEST".into()))),
            );
            service_handle = service.clone();
            crate::ipc::transport_unix::ConnectionContext {
                service,
                agent_token: Some(server_token),
                human_bootstrap: false,
                bootstrap_peer_pid: None,
                bootstrap_mode: BootstrapMode::Service,
                human_challenge: None,
            }
        };
        thread::spawn(move || {
            let _ = crate::ipc::transport_unix::serve_authenticated_connection(
                &mut server_stream,
                PeerCredentials {
                    uid: unsafe { libc::geteuid() },
                    pid: Some(std::process::id()),
                },
                context,
            );
        });

        let client = DaemonClient::finish_connect(
            client_stream,
            "test-client",
            DaemonClientAuth::AgentToken { token: token.hex() },
            None,
        )
        .unwrap();
        assert_eq!(client.hello_ack().role, PrincipalRole::Agent);
        let events = client.subscribe_broker_events().unwrap();
        let events_second = client.subscribe_broker_events().unwrap();
        let opened = client
            .request_with_bulk(
                &IpcRequest::Attach {
                    probe_selector: "any".into(),
                    target: 0,
                    kind: LeaseKind::Agent,
                    lease_type: LeaseType::Control,
                    config: SessionConfig::default(),
                },
                &[],
            )
            .unwrap();
        assert!(matches!(opened, IpcResponse::Opened { .. }));
        client
            .request_with_bulk(
                &IpcRequest::ReportAgentActivity {
                    op_id: 7,
                    agent_name: "agent".into(),
                    tool: "flash".into(),
                    summary: "programming".into(),
                    phase: "started".into(),
                },
                &[],
            )
            .unwrap();
        let event = events.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(matches!(event, BrokerEvent::AgentActivity { op_id: 7, .. }));
        assert!(matches!(
            events.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Empty)
        ));
        let event_second = events_second.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(matches!(
            event_second,
            BrokerEvent::AgentActivity { op_id: 7, .. }
        ));
        assert!(matches!(
            events_second.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Empty)
        ));
        assert!(matches!(
            service_handle.dispatch(
                PrincipalRole::Agent,
                probex_proto::ClientId(77),
                &IpcRequest::PublishView {
                    view_id: 3,
                    layout: serde_json::json!({}),
                    signals: serde_json::json!([]),
                    samples: serde_json::json!([42]),
                },
                &[],
            ),
            IpcResponse::Ok
        ));
        let telemetry = loop {
            let event = events.recv_timeout(Duration::from_secs(1)).unwrap();
            if matches!(event, BrokerEvent::ViewBatch { view_id: 3, .. }) {
                break event;
            }
        };
        assert!(matches!(
            telemetry,
            BrokerEvent::ViewBatch { view_id: 3, samples, .. }
                if samples == serde_json::json!([42])
        ));

        let runtime = RuntimeClient {
            backend: crate::runtime::ClientBackend::Daemon(Arc::new(client)),
        };
        let info = runtime.dm_info(probex_proto::SessionId(1)).unwrap();
        assert_eq!(info.sbaccess_mask, 1);
        assert_eq!(info.sbasize, 32);
    }
    #[test]
    fn explicit_daemon_endpoint_never_falls_back_to_in_process() {
        let directory = tempfile::tempdir().unwrap();
        let endpoint = directory.path().join("absent.sock");
        let result = connect_for_policy(DaemonPolicy::Endpoint(endpoint), "test-client");
        assert!(matches!(result, Err(ClientError::ConnectionFailed { .. })));
    }
}
