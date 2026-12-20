// SPDX-License-Identifier: BSD-3-Clause

//! PXD1 authentication, request dispatch and deterministic lease release.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use probex_proto::{
    ApprovalRequest, ApprovalResolution, ApprovalRisk, BootstrapMode, ClientId, DaemonClientAuth,
    DaemonError, DaemonHello, DaemonHelloAck, IpcRequest, IpcResponse, PrincipalRole,
};

use crate::daemon::RuntimeService;
use crate::ipc::auth::{AgentToken, PeerCredentials};
use crate::ipc::framing::{write_frame, Frame, MessageKind, FLAG_TELEMETRY};

static NEXT_CLIENT_ID: AtomicU64 = AtomicU64::new(1);
#[cfg(not(test))]
const EVENT_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const EVENT_IDLE_TIMEOUT: Duration = Duration::from_millis(50);

pub struct ConnectionContext {
    pub service: RuntimeService,
    pub agent_token: Option<AgentToken>,
    pub human_bootstrap: bool,
    pub bootstrap_peer_pid: Option<u32>,
    pub bootstrap_mode: BootstrapMode,
    pub human_challenge: Option<String>,
}

pub(super) trait DaemonIo: Read + Write + Clone + Send + 'static {
    fn wait_readable(&self, timeout: Duration) -> io::Result<bool>;
}

pub(super) fn serve_authenticated_stream<S>(
    mut stream: S,
    credentials: PeerCredentials,
    context: ConnectionContext,
) -> io::Result<()>
where
    S: DaemonIo,
{
    let hello = read_json_frame::<DaemonHello>(&mut stream, MessageKind::Hello)?;
    if hello.protocol_version != crate::ipc::auth::PXD1_PROTOCOL_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unsupported protocol version {}", hello.protocol_version),
        ));
    }
    let role = Arc::new(Mutex::new(if context.human_bootstrap {
        PrincipalRole::Human
    } else {
        match &hello.auth {
            DaemonClientAuth::AgentToken { token }
                if context
                    .agent_token
                    .as_ref()
                    .is_some_and(|expected| expected.verify(token)) =>
            {
                PrincipalRole::Agent
            }
            DaemonClientAuth::AgentToken { .. } => {
                write_error_frame(
                    &mut stream,
                    0,
                    DaemonError::PermissionDenied {
                        reason: "invalid agent.token".into(),
                    },
                )?;
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "invalid agent.token",
                ));
            }
            DaemonClientAuth::HumanChallenge { challenge }
                if context
                    .human_challenge
                    .as_ref()
                    .is_some_and(|expected| expected == challenge) =>
            {
                PrincipalRole::Human
            }
            DaemonClientAuth::HumanChallenge { .. } => {
                write_error_frame(
                    &mut stream,
                    0,
                    DaemonError::PermissionDenied {
                        reason: "invalid Human TTY challenge".into(),
                    },
                )?;
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "invalid Human TTY challenge",
                ));
            }
            DaemonClientAuth::Observer => PrincipalRole::ObserverOnly,
        }
    }));
    let ack = DaemonHelloAck {
        protocol_version: crate::ipc::auth::PXD1_PROTOCOL_VERSION,
        daemon_pid: std::process::id(),
        bootstrap_peer_pid: context.bootstrap_peer_pid.or(credentials.pid),
        bootstrap_mode: context.bootstrap_mode,
        role: *role.lock().unwrap(),
        policy: context.service.policy(),
    };
    write_json_frame(&mut stream, MessageKind::HelloAck, 0, &ack)?;

    let client_id = ClientId(NEXT_CLIENT_ID.fetch_add(1, Ordering::Relaxed));
    let writer = Arc::new(Mutex::new(stream.clone()));
    let mut reader = stream.clone();
    let alive = Arc::new(AtomicBool::new(true));
    let inflight = Arc::new(Mutex::new(HashMap::<u32, Arc<AtomicBool>>::new()));
    let (request_tx, request_rx) =
        mpsc::sync_channel::<(IpcRequest, u32, Vec<u8>, PrincipalRole)>(64);
    let request_writer = writer.clone();
    let request_service = context.service.clone();
    let request_inflight = inflight.clone();
    let worker_alive = alive.clone();
    let request_worker = thread::spawn(move || {
        while let Ok((request, request_id, bulk, role)) = request_rx.recv() {
            if !worker_alive.load(Ordering::Acquire) {
                break;
            }
            let cancel = request_inflight.lock().unwrap().get(&request_id).cloned();
            let response =
                request_service.dispatch_cancellable(role, client_id, &request, &bulk, cancel);
            if write_json_frame_locked(
                &request_writer,
                MessageKind::Response,
                request_id,
                &response,
            )
            .is_err()
            {
                break;
            }
            request_inflight.lock().unwrap().remove(&request_id);
        }
        worker_alive.store(false, Ordering::Release);
    });
    let mut subscriptions = Vec::new();
    // Every reader exit, including invalid frames and failed writes, must join
    // the worker before its leases are reclaimed.
    let result = (|| -> io::Result<()> {
        let mut last_seen = Instant::now();
        loop {
            if !alive.load(Ordering::Acquire) {
                break;
            }
            if !reader.wait_readable(Duration::from_secs(1))? {
                if last_seen.elapsed() >= Duration::from_secs(30) {
                    break;
                }
                continue;
            }
            let frame = match crate::ipc::framing::read_frame(&mut reader) {
                Ok(frame) => frame,
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::UnexpectedEof
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::BrokenPipe
                    ) =>
                {
                    break;
                }
                Err(error) => return Err(error),
            };
            last_seen = Instant::now();
            match frame.header.kind {
                MessageKind::Ping => {
                    write_frame_locked(
                        &writer,
                        &Frame::new(
                            MessageKind::Pong,
                            frame.header.req_id,
                            Vec::new(),
                            Vec::new(),
                        )?,
                    )?;
                }
                MessageKind::Cancel => {
                    if let Some(cancel) = inflight.lock().unwrap().get(&frame.header.req_id) {
                        cancel.store(true, Ordering::Release);
                    }
                }
                MessageKind::Request => {
                    let request: IpcRequest =
                        serde_json::from_slice(&frame.json).map_err(|error| {
                            io::Error::new(
                                io::ErrorKind::InvalidData,
                                format!("invalid PXD1 request JSON: {error}"),
                            )
                        })?;
                    if let IpcRequest::RequestHumanElevation {
                        client_name,
                        peer_pid: _,
                    } = &request
                    {
                        let request_id = frame.header.req_id;
                        if *role.lock().unwrap() == PrincipalRole::Human {
                            write_json_frame_locked(
                                &writer,
                                MessageKind::Response,
                                request_id,
                                &IpcResponse::HumanElevationRequested { req_id: 0 },
                            )?;
                            continue;
                        }
                        let service = context.service.clone();
                        let approval_writer = writer.clone();
                        let role = role.clone();
                        let client_name = client_name.clone();
                        let kernel_peer_pid = credentials.pid;
                        thread::spawn(move || {
                            let approval = ApprovalRequest {
                                req_id: 0,
                                tool: "request_human_elevation".into(),
                                risk: ApprovalRisk::Control,
                                summary: format!(
                                    "{client_name} (kernel pid {}) requests Human control",
                                    kernel_peer_pid
                                        .map(|pid| pid.to_string())
                                        .unwrap_or_else(|| "unavailable".into())
                                ),
                                params: serde_json::json!({
                                    "client_name": client_name,
                                    "kernel_peer_pid": kernel_peer_pid,
                                }),
                                timeout_ms: 30_000,
                            };
                            match service.request_approval(approval, Duration::from_secs(30)) {
                                Ok((req_id, ApprovalResolution::Allowed)) => {
                                    *role.lock().unwrap() = PrincipalRole::Human;
                                    let _ = write_json_frame_locked(
                                        &approval_writer,
                                        MessageKind::Response,
                                        request_id,
                                        &IpcResponse::HumanElevationRequested { req_id },
                                    );
                                }
                                Ok((req_id, _)) => {
                                    let _ = write_json_frame_locked(
                                        &approval_writer,
                                        MessageKind::Response,
                                        request_id,
                                        &IpcResponse::ApprovalResolved {
                                            req_id,
                                            resolution: ApprovalResolution::Denied {
                                                reason: "Human elevation was not approved".into(),
                                            },
                                        },
                                    );
                                }
                                Err(error) => {
                                    let _ = write_json_frame_locked(
                                        &approval_writer,
                                        MessageKind::Response,
                                        request_id,
                                        &IpcResponse::Error { error },
                                    );
                                }
                            }
                        });
                        continue;
                    }
                    if matches!(request, IpcRequest::SubscribeBrokerEvents) {
                        let receiver = context
                            .service
                            .subscribe_broker_events_as(client_id, *role.lock().unwrap());
                        subscriptions.push(receiver.id());
                        let event_writer_handle = writer.clone();
                        let event_alive = alive.clone();
                        thread::spawn(move || {
                            event_writer(event_writer_handle, receiver, event_alive)
                        });
                        let telemetry = context.service.telemetry_bus().subscribe();
                        let telemetry_writer_handle = writer.clone();
                        let telemetry_alive = alive.clone();
                        thread::spawn(move || {
                            telemetry_writer(telemetry_writer_handle, telemetry, telemetry_alive)
                        });
                    }
                    if let IpcRequest::CommitFlashTransaction { .. } = &request {
                        // Keep cancellation local to the connection and request. It may
                        // arrive before the worker has validated ownership of the upload.
                        let mut active = inflight.lock().unwrap();
                        if active.contains_key(&frame.header.req_id) {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "duplicate flash request ID",
                            ));
                        }
                        active.insert(frame.header.req_id, Arc::new(AtomicBool::new(false)));
                    }
                    let role = *role.lock().unwrap();
                    match request_tx.try_send((request, frame.header.req_id, frame.binary, role)) {
                        Ok(()) => {}
                        Err(mpsc::TrySendError::Full((_, request_id, _, _))) => {
                            inflight.lock().unwrap().remove(&request_id);
                            write_json_frame_locked(
                                &writer,
                                MessageKind::Response,
                                request_id,
                                &IpcResponse::Error {
                                    error: DaemonError::Busy {
                                        operation: "connection request queue".into(),
                                    },
                                },
                            )?;
                        }
                        Err(mpsc::TrySendError::Disconnected(_)) => break,
                    }
                }
                MessageKind::Response | MessageKind::Event | MessageKind::TelemetryBatch => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "clients may not send response/event frames",
                    ));
                }
                MessageKind::Hello | MessageKind::HelloAck | MessageKind::Pong => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "unexpected client message kind",
                    ));
                }
            }
        }

        Ok(())
    })();
    alive.store(false, Ordering::Release);
    for cancel in inflight.lock().unwrap().values() {
        cancel.store(true, Ordering::Release);
    }
    for id in subscriptions {
        context.service.control_bus().unsubscribe(id);
    }
    drop(request_tx);
    let _ = request_worker.join();
    context.service.disconnect_client(client_id);
    result
}

fn event_writer<S>(
    writer: Arc<Mutex<S>>,
    receiver: crate::daemon::EventReceiver,
    alive: Arc<AtomicBool>,
) where
    S: Write + Send + 'static,
{
    loop {
        if !alive.load(Ordering::Acquire) {
            break;
        }
        let event = match receiver.recv_timeout(EVENT_IDLE_TIMEOUT) {
            Ok(event) => event,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let kind = match event.as_ref() {
            probex_proto::BrokerEvent::ViewBatch { .. } => MessageKind::TelemetryBatch,
            _ => MessageKind::Event,
        };
        let frame = match Frame::new(
            kind,
            0,
            serde_json::to_vec(event.as_ref()).unwrap_or_default(),
            Vec::new(),
        ) {
            Ok(frame) => frame,
            Err(_) => {
                alive.store(false, Ordering::Release);
                break;
            }
        };
        let frame = if kind == MessageKind::TelemetryBatch {
            match frame.flags(FLAG_TELEMETRY) {
                Ok(frame) => frame,
                Err(_) => {
                    alive.store(false, Ordering::Release);
                    break;
                }
            }
        } else {
            frame
        };
        if write_frame_locked(&writer, &frame).is_err() {
            alive.store(false, Ordering::Release);
            break;
        }
    }
}

fn telemetry_writer<S>(
    writer: Arc<Mutex<S>>,
    receiver: std::sync::mpsc::Receiver<probex_proto::TelemetryBatch>,
    alive: Arc<AtomicBool>,
) where
    S: Write + Send + 'static,
{
    loop {
        if !alive.load(Ordering::Acquire) {
            break;
        }
        let batch = match receiver.recv_timeout(Duration::from_secs(1)) {
            Ok(batch) => batch,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let event = probex_proto::BrokerEvent::ViewBatch {
            view_id: batch.view_id,
            samples: batch.samples,
        };
        let frame = match Frame::new(
            MessageKind::TelemetryBatch,
            0,
            serde_json::to_vec(&event).unwrap_or_default(),
            Vec::new(),
        )
        .and_then(|frame| frame.flags(FLAG_TELEMETRY))
        {
            Ok(frame) => frame,
            Err(_) => {
                alive.store(false, Ordering::Release);
                break;
            }
        };
        if write_frame_locked(&writer, &frame).is_err() {
            alive.store(false, Ordering::Release);
            break;
        }
    }
}

fn read_json_frame<T: serde::de::DeserializeOwned>(
    reader: &mut impl Read,
    expected: MessageKind,
) -> io::Result<T> {
    let frame = crate::ipc::framing::read_frame(reader)?;
    if frame.header.kind != expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("expected {:?}, got {:?}", expected, frame.header.kind),
        ));
    }
    serde_json::from_slice(&frame.json)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))
}

fn write_json_frame(
    writer: &mut impl Write,
    kind: MessageKind,
    req_id: u32,
    value: &impl serde::Serialize,
) -> io::Result<()> {
    let json = serde_json::to_vec(value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))?;
    write_frame(writer, &Frame::new(kind, req_id, json, Vec::new())?)
}

fn write_json_frame_locked<W>(
    writer: &Arc<Mutex<W>>,
    kind: MessageKind,
    req_id: u32,
    value: &impl serde::Serialize,
) -> io::Result<()>
where
    W: Write,
{
    let mut writer = writer.lock().unwrap();
    write_json_frame(&mut *writer, kind, req_id, value)
}

fn write_frame_locked<W>(writer: &Arc<Mutex<W>>, frame: &Frame) -> io::Result<()>
where
    W: Write,
{
    let mut writer = writer.lock().unwrap();
    write_frame(&mut *writer, frame)
}

fn write_error_frame(writer: &mut impl Write, req_id: u32, error: DaemonError) -> io::Result<()> {
    write_json_frame(
        writer,
        MessageKind::Response,
        req_id,
        &IpcResponse::Error { error },
    )
}

#[cfg(all(unix, test))]
mod tests {
    use super::*;
    use crate::ipc::framing::read_frame;
    use crate::ipc::transport_unix::serve_authenticated_connection;
    use crate::RuntimeClient;
    use probex_proto::{
        AgentSafetyPolicy, BrokerEvent, LeaseKind, LeaseType, SessionConfig, SessionOpened,
    };
    use std::os::unix::net::UnixStream;

    fn context() -> ConnectionContext {
        let client = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::Attach { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: probex_proto::SessionId(1),
                    transport: probex_proto::TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            _ => IpcResponse::Ok,
        });
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(|_| Ok(probex_proto::ProbeKey::Serial("PXOB-TEST".into()))),
        );
        ConnectionContext {
            service,
            agent_token: None,
            human_bootstrap: true,
            bootstrap_peer_pid: Some(std::process::id()),
            bootstrap_mode: BootstrapMode::ManagedPipe,
            human_challenge: None,
        }
    }

    #[test]
    fn human_bootstrap_handshake_attach_and_ping_work_over_pxd1() {
        exercise_disconnect(false);
    }

    #[test]
    fn invalid_frame_also_releases_an_attached_session() {
        exercise_disconnect(true);
    }

    fn exercise_disconnect(malformed: bool) {
        let (mut client, mut server) = UnixStream::pair().unwrap();
        let context = context();
        let service = context.service.clone();
        let server_thread = thread::spawn(move || {
            serve_authenticated_connection(
                &mut server,
                PeerCredentials {
                    uid: unsafe { libc::geteuid() },
                    pid: Some(std::process::id()),
                },
                context,
            )
        });
        write_json_frame(
            &mut client,
            MessageKind::Hello,
            0,
            &DaemonHello {
                protocol_version: 1,
                client_name: "desktop".into(),
                peer_pid: Some(std::process::id()),
                auth: DaemonClientAuth::Observer,
            },
        )
        .unwrap();
        let ack: DaemonHelloAck = read_json_frame(&mut client, MessageKind::HelloAck).unwrap();
        assert_eq!(ack.role, PrincipalRole::Human);

        write_json_frame(
            &mut client,
            MessageKind::Request,
            1,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
        )
        .unwrap();
        let response: IpcResponse = read_json_frame(&mut client, MessageKind::Response).unwrap();
        assert!(matches!(response, IpcResponse::Opened { .. }));

        write_frame(
            &mut client,
            &Frame::new(MessageKind::Ping, 7, Vec::new(), Vec::new()).unwrap(),
        )
        .unwrap();
        let pong = crate::ipc::framing::read_frame(&mut client).unwrap();
        assert_eq!(pong.header.kind, MessageKind::Pong);
        assert_eq!(pong.header.req_id, 7);
        let session_count = || match service.dispatch(
            PrincipalRole::Human,
            ClientId(999),
            &IpcRequest::ListSessions,
            &[],
        ) {
            IpcResponse::Sessions { sessions } => sessions.len(),
            other => panic!("{other:?}"),
        };
        assert_eq!(session_count(), 1);
        if malformed {
            write_frame(
                &mut client,
                &Frame::new(MessageKind::Request, 8, b"{".to_vec(), Vec::new()).unwrap(),
            )
            .unwrap();
        }
        drop(client);
        let result = server_thread.join().unwrap();
        if malformed {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        } else {
            result.unwrap();
        }
        assert_eq!(session_count(), 0);
    }

    #[test]
    fn idle_event_subscriber_is_not_disconnected() {
        let (mut client, mut server) = UnixStream::pair().unwrap();
        let _ = client.set_read_timeout(Some(Duration::from_secs(1)));
        thread::spawn(move || {
            let _ = serve_authenticated_connection(
                &mut server,
                PeerCredentials {
                    uid: unsafe { libc::geteuid() },
                    pid: Some(std::process::id()),
                },
                context(),
            );
        });
        write_json_frame(
            &mut client,
            MessageKind::Hello,
            0,
            &DaemonHello {
                protocol_version: 1,
                client_name: "idle-subscriber".into(),
                peer_pid: Some(std::process::id()),
                auth: DaemonClientAuth::Observer,
            },
        )
        .unwrap();
        let _: DaemonHelloAck = read_json_frame(&mut client, MessageKind::HelloAck).unwrap();
        write_json_frame(
            &mut client,
            MessageKind::Request,
            1,
            &IpcRequest::SubscribeBrokerEvents,
        )
        .unwrap();
        let _: IpcResponse = read_json_frame(&mut client, MessageKind::Response).unwrap();
        thread::sleep(Duration::from_millis(200));
        write_frame(
            &mut client,
            &Frame::new(MessageKind::Ping, 2, Vec::new(), Vec::new()).unwrap(),
        )
        .unwrap();
        let pong = read_frame(&mut client).unwrap();
        assert_eq!(pong.header.kind, MessageKind::Pong);
        assert_eq!(pong.header.req_id, 2);
    }

    #[test]
    fn observer_elevation_is_approved_asynchronously_by_human_connection() {
        let shared = context();
        let service = shared.service.clone();
        let (mut observer_client, mut observer_server) = UnixStream::pair().unwrap();
        let (mut human_client, mut human_server) = UnixStream::pair().unwrap();
        let _ = observer_client.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = human_client.set_read_timeout(Some(Duration::from_secs(2)));
        let observer_context = ConnectionContext {
            service: service.clone(),
            agent_token: None,
            human_bootstrap: false,
            bootstrap_peer_pid: None,
            bootstrap_mode: BootstrapMode::Service,
            human_challenge: None,
        };
        let human_context = ConnectionContext {
            service: service.clone(),
            agent_token: None,
            human_bootstrap: true,
            bootstrap_peer_pid: Some(std::process::id()),
            bootstrap_mode: BootstrapMode::ManagedPipe,
            human_challenge: None,
        };
        thread::spawn(move || {
            let _ = serve_authenticated_connection(
                &mut observer_server,
                PeerCredentials {
                    uid: unsafe { libc::geteuid() },
                    pid: Some(std::process::id()),
                },
                observer_context,
            );
        });
        thread::spawn(move || {
            let _ = serve_authenticated_connection(
                &mut human_server,
                PeerCredentials {
                    uid: unsafe { libc::geteuid() },
                    pid: Some(std::process::id()),
                },
                human_context,
            );
        });
        write_json_frame(
            &mut observer_client,
            MessageKind::Hello,
            0,
            &DaemonHello {
                protocol_version: 1,
                client_name: "observer".into(),
                peer_pid: Some(std::process::id()),
                auth: DaemonClientAuth::Observer,
            },
        )
        .unwrap();
        let observer_ack: DaemonHelloAck =
            read_json_frame(&mut observer_client, MessageKind::HelloAck).unwrap();
        assert_eq!(observer_ack.role, PrincipalRole::ObserverOnly);
        write_json_frame(
            &mut human_client,
            MessageKind::Hello,
            0,
            &DaemonHello {
                protocol_version: 1,
                client_name: "desktop".into(),
                peer_pid: Some(std::process::id()),
                auth: DaemonClientAuth::Observer,
            },
        )
        .unwrap();
        let human_ack: DaemonHelloAck =
            read_json_frame(&mut human_client, MessageKind::HelloAck).unwrap();
        assert_eq!(human_ack.role, PrincipalRole::Human);

        let events = service.subscribe_broker_events(ClientId(999));
        write_json_frame(
            &mut observer_client,
            MessageKind::Request,
            11,
            &IpcRequest::RequestHumanElevation {
                client_name: "observer".into(),
                peer_pid: Some(1234),
            },
        )
        .unwrap();
        let request = loop {
            if let BrokerEvent::ApprovalRequested { request } = events
                .recv_timeout(Duration::from_secs(2))
                .unwrap()
                .as_ref()
            {
                break request.clone();
            }
        };
        assert!(request.params.get("peer_pid").is_none());
        write_json_frame(
            &mut human_client,
            MessageKind::Request,
            12,
            &IpcRequest::SubmitApprovalDecision {
                req_id: request.req_id,
                decision: probex_proto::ApprovalDecision::Allow,
            },
        )
        .unwrap();
        let human_response: IpcResponse =
            read_json_frame(&mut human_client, MessageKind::Response).unwrap();
        assert!(matches!(
            human_response,
            IpcResponse::ApprovalResolved { .. }
        ));
        let elevation: IpcResponse =
            read_json_frame(&mut observer_client, MessageKind::Response).unwrap();
        assert!(matches!(
            elevation,
            IpcResponse::HumanElevationRequested { .. }
        ));
        write_json_frame(
            &mut observer_client,
            MessageKind::Request,
            13,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
        )
        .unwrap();
        let attached: IpcResponse =
            read_json_frame(&mut observer_client, MessageKind::Response).unwrap();
        assert!(matches!(attached, IpcResponse::Opened { .. }));
    }
}
