// SPDX-License-Identifier: BSD-3-Clause

//! In-process direct-USB runtime and `RuntimeClient`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use probex_proto::{
    BreakpointStatus, ChannelClaim, ChannelStatus, ClientError, DaemonError, DaemonPolicy,
    IpcRequest, IpcResponse, LeaseGrantResult, LeaseHolder, LeaseKind, ProbeCapabilities,
    ProbeInfo, RttMemoryAlias, SamplingStatus, SessionConfig, SessionId, SessionOpened,
    SessionState, TargetState, TransportType,
};

use crate::engine::{EngineCommand, SessionEngine, SessionHandle};
use crate::errors::SessionError;
use crate::events::{EventHub, EventStream};
use crate::gpio_control::GpioControlStore;
#[cfg(unix)]
use crate::ipc::client::DaemonClient;
use crate::probe_identity::{describe_probe, probe_keys, select_probe_index};
use crate::rtt::{CoreKey, RttReadResult, RttReadStatus, RttRing, RttRingKey, RttRingStatus};

const USB_TIMEOUT: Duration = Duration::from_secs(5);

pub fn kind_byte_of(transport: TransportType) -> u8 {
    match transport {
        TransportType::Jtag4Wire => 1,
        TransportType::Cjtag2WireOscan1 => 2,
        TransportType::WchSdi => 5,
        TransportType::WchRvswd => 6,
    }
}

pub fn transport_from_kind(kind: u8) -> Option<TransportType> {
    match kind {
        1 => Some(TransportType::Jtag4Wire),
        2 => Some(TransportType::Cjtag2WireOscan1),
        5 => Some(TransportType::WchSdi),
        6 => Some(TransportType::WchRvswd),
        _ => None,
    }
}

fn declared_harts(target: u32, declared: &[u32]) -> Result<Vec<u32>, SessionError> {
    if declared.is_empty() {
        return Ok(vec![target]);
    }
    if !declared.contains(&target) {
        return Err(SessionError::AttachFailed {
            reason: format!("attach target hart {target} is not in the declared set {declared:?}"),
        });
    }
    let mut seen = Vec::with_capacity(declared.len());
    for &hart in declared {
        if seen.contains(&hart) {
            return Err(SessionError::AttachFailed {
                reason: format!("hart {hart} is listed twice"),
            });
        }
        seen.push(hart);
    }
    Ok(seen)
}

fn flash_recovery_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir).join("probex").join("flash-recovery");
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home)
            .join(".local")
            .join("state")
            .join("probex")
            .join("flash-recovery");
    }
    std::env::temp_dir()
        .join("probex-state")
        .join("flash-recovery")
}

pub(crate) struct LiveRuntime {
    pub(crate) started: Instant,
    pub(crate) next_id: AtomicU64,
    pub(crate) sessions: Mutex<HashMap<SessionId, SessionHandle>>,
    resolved: Mutex<HashMap<probex_proto::ProbeKey, probex_core::ResolvedProbe>>,
    rtt_rings: Mutex<HashMap<RttRingKey, RuntimeRttRing>>,
    pub(crate) gpio_control: Mutex<GpioControlStore>,
}

struct RuntimeRttRing {
    control_addr: Option<u32>,
    default_cursor: u64,
    ring: Arc<RttRing>,
}

/// A failed attach can already have driven pins before the engine takes ownership.
pub(crate) struct PendingAttach(Option<probex_core::Session>);

impl PendingAttach {
    pub(crate) fn new(session: probex_core::Session) -> Self {
        Self(Some(session))
    }

    pub(crate) fn session(&mut self) -> &mut probex_core::Session {
        self.0.as_mut().unwrap()
    }

    pub(crate) fn commit(mut self) -> probex_core::Session {
        self.0.take().unwrap()
    }
}

impl Drop for PendingAttach {
    fn drop(&mut self) {
        if let Some(session) = self.0.as_mut() {
            let _ = session.release_transport();
        }
    }
}

impl LiveRuntime {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            next_id: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
            resolved: Mutex::new(HashMap::new()),
            rtt_rings: Mutex::new(HashMap::new()),
            gpio_control: Mutex::new(GpioControlStore::default()),
        }
    }

    pub(crate) fn ingest_rtt(
        &self,
        session: SessionId,
        core: CoreKey,
        channel: u8,
        control_addr: Option<u32>,
        data: &[u8],
    ) -> RttRingKey {
        let key = RttRingKey {
            session,
            core,
            channel,
        };
        let mut rings = self.rtt_rings.lock().unwrap();
        let entry = rings.entry(key).or_insert_with(|| RuntimeRttRing {
            control_addr,
            default_cursor: 0,
            ring: Arc::new(RttRing::new(4 * 1024 * 1024)),
        });
        if entry.control_addr != control_addr {
            entry.control_addr = control_addr;
            entry.default_cursor = 0;
            entry.ring.reset();
        }
        entry.ring.write(data);
        key
    }

    fn rtt_ring(&self, key: RttRingKey) -> Arc<RttRing> {
        let mut rings = self.rtt_rings.lock().unwrap();
        rings
            .entry(key)
            .or_insert_with(|| RuntimeRttRing {
                control_addr: None,
                default_cursor: 0,
                ring: Arc::new(RttRing::new(4 * 1024 * 1024)),
            })
            .ring
            .clone()
    }

    fn ensure_rtt_ring(&self, key: RttRingKey, capacity: usize) -> Arc<RttRing> {
        let mut rings = self.rtt_rings.lock().unwrap();
        rings
            .entry(key)
            .or_insert_with(|| RuntimeRttRing {
                control_addr: None,
                default_cursor: 0,
                ring: Arc::new(RttRing::new(capacity)),
            })
            .ring
            .clone()
    }

    fn read_rtt_ring(
        &self,
        key: RttRingKey,
        client_generation: Option<u64>,
        cursor: Option<u64>,
        max_bytes: usize,
    ) -> RttReadResult {
        self.rtt_ring(key)
            .read(client_generation, cursor, max_bytes)
    }

    fn read_rtt_default(&self, key: RttRingKey, max_bytes: usize) -> RttReadResult {
        let ring = self.rtt_ring(key);
        let mut rings = self.rtt_rings.lock().unwrap();
        let entry = rings.get_mut(&key).expect("RTT ring inserted");
        let read = ring.read(
            Some(ring.generation()),
            Some(entry.default_cursor),
            max_bytes,
        );
        entry.default_cursor = read.next_cursor;
        read
    }

    fn rtt_ring_status(&self, key: RttRingKey) -> RttRingStatus {
        let ring = self.rtt_ring(key);
        RttRingStatus {
            generation: ring.generation(),
            head_offset: ring.head_offset(),
            tail_offset: ring.tail_offset(),
            capacity: ring.capacity(),
        }
    }

    fn list_probes(&self) -> Result<Vec<ProbeInfo>, DaemonError> {
        let probes = probex_core::resolve_all().map_err(DaemonError::from)?;
        Ok(probes
            .iter()
            .map(|probe| describe_probe(probe.description()))
            .collect())
    }

    pub(crate) fn probe_for(
        &self,
        selector: &str,
    ) -> Result<(probex_core::ResolvedProbe, probex_core::UsbTransport), SessionError> {
        let found = probex_core::resolve_all()?;
        let keys = probe_keys(
            &found
                .iter()
                .map(probex_core::ResolvedProbe::description)
                .collect::<Vec<_>>(),
        );
        let inventory: Vec<_> = found
            .iter()
            .map(|probe| describe_probe(probe.description()))
            .collect();
        let index = select_probe_index(&inventory, selector)?;
        let chosen = found
            .into_iter()
            .nth(index)
            .expect("index in probe inventory");
        let key = keys[index].clone();
        let cached = self.resolved.lock().unwrap().get(&key).cloned();
        let (probe, transport) = if let Some(probe) = cached {
            match probex_core::UsbTransport::open_resolved(&probe, USB_TIMEOUT) {
                Ok(transport) => (probe, transport),
                Err(_) => {
                    let transport = probex_core::UsbTransport::open_resolved(&chosen, USB_TIMEOUT)
                        .map_err(SessionError::from)?;
                    (chosen, transport)
                }
            }
        } else {
            let transport = probex_core::UsbTransport::open_resolved(&chosen, USB_TIMEOUT)
                .map_err(SessionError::from)?;
            (chosen, transport)
        };
        let live: HashSet<_> = keys.into_iter().collect();
        let mut resolved = self.resolved.lock().unwrap();
        resolved.retain(|key, _| live.contains(key));
        resolved.insert(key, probe.clone());
        Ok((probe, transport))
    }

    fn capabilities(&self, probe_selector: &str) -> Result<ProbeCapabilities, SessionError> {
        let (_probe, transport) = self.probe_for(probe_selector)?;
        let mut session = probex_core::Session::new(Box::new(transport));
        session.init().map_err(SessionError::from)?;
        Self::read_probe_capabilities(&mut session)
    }

    pub(crate) fn read_probe_capabilities(
        session: &mut probex_core::Session,
    ) -> Result<ProbeCapabilities, SessionError> {
        let firmware_version = session
            .hello_version()
            .map(|(major, minor)| format!("{major}.{minor}"))
            .unwrap_or_default();
        let support = session.enumerate_jtag().map_err(SessionError::from)?;
        let native_debug = session
            .native_debug_capabilities()
            .map_err(SessionError::from)?;
        let available_transports = support
            .available_transports
            .iter()
            .filter_map(|kind| transport_from_kind(*kind))
            .collect();

        Ok(ProbeCapabilities {
            maximum_hz: support.maximum_hz,
            frequencies_hz: support.frequencies_hz,
            cjtag_frequencies_hz: support.cjtag_frequencies_hz,
            supports_sub_1mhz: support.supports_sub_1mhz,
            available_transports,
            arm_swd: support.arm_swd,
            arm_jtag: support.arm_jtag,
            wch_sdi: support.wch_sdi,
            wch_rvswd: support.wch_rvswd,
            native_debug,
            firmware_version,
        })
    }

    fn attach(
        &self,
        probe_selector: &str,
        target: u32,
        config: SessionConfig,
    ) -> Result<SessionOpened, SessionError> {
        let session_id = SessionId(self.next_id.fetch_add(1, Ordering::SeqCst));
        let (probe, transport) = self.probe_for(probe_selector)?;
        let mut core_session = probex_core::Session::new(Box::new(transport));
        core_session.set_flash_recovery_store(&flash_recovery_dir(), &probe.recovery_identity())?;
        core_session.init().map_err(SessionError::from)?;

        let support = core_session.enumerate_jtag().map_err(SessionError::from)?;
        let transport_type = config.transport.0;
        let transport_kind = kind_byte_of(transport_type);
        if !support.available_transports.contains(&transport_kind) {
            return Err(SessionError::AttachFailed {
                reason: format!(
                    "probe does not support {:?} (available: {:?})",
                    transport_type, support.available_transports
                ),
            });
        }

        let mut pending = PendingAttach::new(core_session);
        let core_session = pending.session();
        let (clock_hz, wch) = if matches!(transport_kind, 5 | 6) {
            match core_session.configure_wch(&support, transport_kind, &config) {
                Ok((hz, link)) => (hz, Some(link)),
                Err(error) => {
                    let mut session = pending.commit();
                    if let Err(cleanup) = session.release_transport() {
                        return Err(SessionError::AttachFailed {
                            reason: format!("{error}. WCH recovery/release failed: {cleanup}"),
                        });
                    }
                    return Err(match error {
                        probex_core::ProberError::Protocol(reason) => {
                            SessionError::AttachFailed { reason }
                        }
                        other => other.into(),
                    });
                }
            }
        } else {
            let requested_hz = if transport_type == TransportType::Jtag4Wire {
                let requested = if config.clock_hz == 0 {
                    support.maximum_hz
                } else {
                    config.clock_hz
                };
                support.select_clock(requested)
            } else {
                let clocks = support.transport_clocks(transport_kind);
                clocks
                    .iter()
                    .copied()
                    .rev()
                    .find(|&hz| config.clock_hz == 0 || hz <= config.clock_hz)
                    .ok_or_else(|| format!("no usable clock advertised for {transport_type:?}"))
            }
            .map_err(|reason| SessionError::AttachFailed { reason })?;

            let clock_hz = if config.defer_discovery {
                core_session.configure_transport_pins(transport_kind, requested_hz)
            } else {
                core_session.configure_transport(transport_kind, requested_hz)
            }
            .map_err(SessionError::from)?;

            (clock_hz, None)
        };
        let harts = declared_harts(target, &config.harts)?;
        if !config.defer_discovery && (harts.len() > 1 || target != 0) {
            for &hart in &harts {
                let state =
                    core_session
                        .hart_state(hart)
                        .map_err(|error| SessionError::AttachFailed {
                            reason: format!(
                                "hart {hart} is not accessible through Debug Module: {error}"
                            ),
                        })?;
                if state.nonexistent || state.unavailable || state.halted == state.running {
                    return Err(SessionError::AttachFailed {
                        reason: format!("hart {hart} is not ready (status {:#04x})", state.flags),
                    });
                }
            }
            core_session.use_hart(target).map_err(SessionError::from)?;
        }

        core_session
            .independent_breakpoints(config.independent_harts)
            .map_err(SessionError::from)?;

        let events = EventHub::default();
        let mut handle = SessionEngine::spawn(
            session_id,
            "probex-direct".to_string(),
            target,
            harts,
            config.independent_harts,
            transport_type,
            clock_hz,
            pending.commit(),
            events,
            self.started,
        );
        handle.probe = Some(describe_probe(probe.description()));
        self.sessions.lock().unwrap().insert(session_id, handle);

        Ok(SessionOpened {
            wch,
            session: session_id,
            transport: transport_type,
            clock_hz,
        })
    }

    pub(crate) fn command_tx(
        &self,
        session: SessionId,
    ) -> Result<mpsc::SyncSender<EngineCommand>, SessionError> {
        let sessions = self.sessions.lock().unwrap();
        let handle = sessions
            .get(&session)
            .ok_or(SessionError::NotFound(session))?;
        if handle.arm_capture_stop.is_some() {
            return Err(crate::errors::continuous_capture_busy());
        }
        Ok(handle.command_tx.clone())
    }

    fn dispatch<T>(
        &self,
        session: SessionId,
        build: impl FnOnce(mpsc::SyncSender<Result<T, SessionError>>) -> EngineCommand,
        map_ok: impl FnOnce(T) -> IpcResponse,
    ) -> IpcResponse {
        let tx = match self.command_tx(session) {
            Ok(tx) => tx,
            Err(error) => return IpcResponse::error(error),
        };
        let (resp_tx, resp_rx) = mpsc::sync_channel(1);
        if tx.send(build(resp_tx)).is_err() {
            return IpcResponse::error(SessionError::ChannelClosed);
        }
        match resp_rx.recv() {
            Ok(Ok(value)) => map_ok(value),
            Ok(Err(error)) => IpcResponse::error(error),
            Err(_) => IpcResponse::error(SessionError::ChannelClosed),
        }
    }

    fn retire_session(&self, session: SessionId) {
        let handle = self.sessions.lock().unwrap().remove(&session);
        if let Some(handle) = handle {
            let _ = handle.join();
        }
        self.rtt_rings
            .lock()
            .unwrap()
            .retain(|key, _| key.session != session);
    }

    fn detach(&self, session: SessionId, force: bool) -> IpcResponse {
        // Ordinary RPCs cannot interrupt streaming. Detach signals the capture
        // first, then queues cleanup behind it on the same engine.
        let tx = {
            let sessions = self.sessions.lock().unwrap();
            let Some(handle) = sessions.get(&session) else {
                return IpcResponse::error(SessionError::NotFound(session));
            };
            if let Some(stop) = &handle.arm_capture_stop {
                stop.store(true, Ordering::Release);
            }
            handle.command_tx.clone()
        };
        let (resp_tx, resp_rx) = mpsc::sync_channel(1);
        if tx
            .send(EngineCommand::Detach {
                force,
                respond_to: resp_tx,
            })
            .is_err()
        {
            self.retire_session(session);
            return IpcResponse::error(SessionError::ChannelClosed);
        }
        let result = match resp_rx.recv() {
            Ok(result) => result,
            Err(_) => Err(SessionError::ChannelClosed),
        };
        if force || result.is_ok() || matches!(result, Err(SessionError::ChannelClosed)) {
            self.retire_session(session);
        }
        match result {
            Ok(()) => IpcResponse::Ok,
            Err(error) => IpcResponse::error(error),
        }
    }

    fn status(&self, session: SessionId) -> IpcResponse {
        let (tx, transport, event_subs) = {
            let sessions = self.sessions.lock().unwrap();
            let Some(handle) = sessions.get(&session) else {
                return IpcResponse::error(SessionError::NotFound(session));
            };
            (
                handle.command_tx.clone(),
                handle.transport,
                handle.event_subscriptions(),
            )
        };
        let target_state = call_engine(&tx, |respond_to| EngineCommand::GetState { respond_to })
            .unwrap_or(TargetState::Uncertain);
        let bps = call_engine(&tx, |respond_to| EngineCommand::ListBreakpoints {
            respond_to,
        })
        .unwrap_or_default();
        let slots =
            call_engine(&tx, |respond_to| EngineCommand::TriggerSlots { respond_to }).unwrap_or(0);
        let (frames, usb) =
            match call_engine(&tx, |respond_to| EngineCommand::ProbeFrames { respond_to }) {
                Ok((f, u)) => (Some(f), u),
                Err(_) => (None, None),
            };

        let hardware = bps
            .iter()
            .filter(|(_, k, _)| *k == probex_proto::BreakpointKind::Hardware)
            .count() as u8;
        let software = bps
            .iter()
            .filter(|(_, k, _)| *k == probex_proto::BreakpointKind::Software)
            .count() as u8;

        IpcResponse::SessionState {
            state: Box::new(SessionState {
                target_state,
                transport,
                control_lease: Some(LeaseHolder {
                    kind: LeaseKind::Human,
                    client: "probex-direct".to_string(),
                    since: 0,
                }),
                breakpoints: BreakpointStatus {
                    hardware,
                    software,
                    slots_total: slots,
                },
                sampling: SamplingStatus {
                    running: false,
                    frequency_hz: 0,
                    error: None,
                },
                claims: Vec::<ChannelClaim>::new(),
                observations: 1,
                event_subscriptions: event_subs,
                frames,
                usb,
            }),
        }
    }

    fn handle(&self, request: &IpcRequest, bulk: &[u8]) -> IpcResponse {
        match request {
            IpcRequest::TunnelExchange {
                session,
                tunnel,
                instance,
                payload_len,
            } => {
                if bulk.len() != *payload_len as usize {
                    return IpcResponse::error(DaemonError::InvalidArgument {
                        message: "tunnel exchange length disagrees with its binary payload".into(),
                    });
                }
                self.dispatch(
                    *session,
                    |respond_to| EngineCommand::RawTunnelExchange {
                        tunnel: *tunnel,
                        instance: *instance,
                        payload: bulk.to_vec(),
                        respond_to,
                    },
                    |data| IpcResponse::Data { data },
                )
            }
            IpcRequest::TunnelExchangeStream {
                session,
                tunnel,
                payload_len,
            } => {
                if bulk.len() != *payload_len as usize {
                    return IpcResponse::error(DaemonError::InvalidArgument {
                        message: "tunnel stream length disagrees with its binary payload".into(),
                    });
                }
                self.dispatch(
                    *session,
                    |respond_to| EngineCommand::RawTunnelExchangeStream {
                        tunnel: *tunnel,
                        payload: bulk.to_vec(),
                        respond_to,
                    },
                    |frames| IpcResponse::Frames { frames },
                )
            }
            IpcRequest::TunnelExchangeDeferred {
                session,
                tunnel,
                payloads,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::RawTunnelExchangeDeferred {
                    tunnel: *tunnel,
                    payloads: payloads.clone(),
                    respond_to,
                },
                |(data, status)| IpcResponse::DataWithStatus { data, status },
            ),
            IpcRequest::DaemonRpc { operation, payload } => {
                match self.dispatch_rpc(operation, payload.clone()) {
                    Ok(value) => IpcResponse::Json { value },
                    Err(ClientError::Daemon(error)) => IpcResponse::Error { error },
                    Err(error) => IpcResponse::Error {
                        error: DaemonError::Other {
                            message: error.to_string(),
                        },
                    },
                }
            }
            IpcRequest::ListProbes => match self.list_probes() {
                Ok(probes) => IpcResponse::Probes { probes },
                Err(error) => IpcResponse::error(error),
            },
            IpcRequest::ProbeCapabilities { probe_selector } => {
                match self.capabilities(probe_selector) {
                    Ok(capabilities) => IpcResponse::Capabilities { capabilities },
                    Err(error) => IpcResponse::error(error),
                }
            }
            IpcRequest::ProbeStatusQuery {
                probe_selector,
                session,
            } => {
                let status = if let Some(session) = session {
                    let (probe, tx) = {
                        let sessions = self.sessions.lock().unwrap();
                        let Some(handle) = sessions.get(session) else {
                            return IpcResponse::error(SessionError::NotFound(*session));
                        };
                        (handle.probe.clone(), handle.command_tx.clone())
                    };
                    call_engine(&tx, |respond_to| EngineCommand::ProbeStatus {
                        probe,
                        respond_to,
                    })
                } else {
                    self.probe_for(probe_selector)
                        .and_then(|(probe, transport)| {
                            let mut core_session = probex_core::Session::new(Box::new(transport));
                            core_session.init().map_err(SessionError::from)?;
                            crate::runtime_ext::ProbeStatus::read(
                                &mut core_session,
                                Some(describe_probe(probe.description())),
                            )
                        })
                };
                match status {
                    Ok(status) => IpcResponse::Json {
                        value: serde_json::to_value(status).unwrap_or_default(),
                    },
                    Err(error) => IpcResponse::error(error),
                }
            }
            IpcRequest::Attach {
                probe_selector,
                target,
                config,
                ..
            } => match self.attach(probe_selector, *target, config.clone()) {
                Ok(opened) => IpcResponse::Opened { opened },
                Err(error) => IpcResponse::error(error),
            },
            IpcRequest::Detach { force, session } => self.detach(*session, *force),
            IpcRequest::CompleteAttach { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::CompleteAttach { respond_to },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::RequestLease { .. } | IpcRequest::RenewLease { .. } => {
                IpcResponse::LeaseGranted {
                    result: LeaseGrantResult::Granted,
                }
            }
            IpcRequest::ReleaseLease { .. } => IpcResponse::Ok,
            IpcRequest::Status { session } => self.status(*session),
            IpcRequest::ResetSession { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ResetSession { respond_to },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::Halt { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::Halt { respond_to },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::Resume { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::Resume { respond_to },
                |at| IpcResponse::Resumed { at },
            ),
            IpcRequest::ResumeIfStop {
                session,
                hart,
                stop_id,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ResumeIfStop {
                    hart: *hart,
                    stop_id: *stop_id,
                    respond_to,
                },
                |at| IpcResponse::ConditionalResume { at },
            ),
            IpcRequest::StepIfStop {
                session,
                hart,
                stop_id,
                n,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::StepIfStop {
                    hart: *hart,
                    stop_id: *stop_id,
                    n: *n,
                    respond_to,
                },
                |at| IpcResponse::ConditionalStep { at },
            ),
            IpcRequest::Step { session, n } => self.dispatch(
                *session,
                |respond_to| EngineCommand::Step { n: *n, respond_to },
                |at| IpcResponse::Resumed { at },
            ),
            IpcRequest::StepPastOwned { session, stop_id } => self.dispatch(
                *session,
                |respond_to| EngineCommand::StepPastOwned {
                    stop_id: *stop_id,
                    respond_to,
                },
                |outcome| IpcResponse::NativeStepPast { outcome },
            ),
            IpcRequest::SelectHart { session, hart } => self.dispatch(
                *session,
                |respond_to| EngineCommand::SelectHart {
                    hart: *hart,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::ControlAll { session, resume } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ControlAll {
                    resume: *resume,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::ConfigureSemihosting {
                session,
                enabled,
                hook,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ConfigureSemihosting {
                    enabled: *enabled,
                    hook: *hook,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::GetState { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::GetState { respond_to },
                |state| IpcResponse::State { state },
            ),
            IpcRequest::GetStopSnapshot { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::GetStopSnapshot { respond_to },
                |snapshot| IpcResponse::StopSnapshot { snapshot },
            ),
            IpcRequest::TargetDescription { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::TargetDescription { respond_to },
                |description| IpcResponse::TargetDescription { description },
            ),
            IpcRequest::TargetSetup { session, action } => self.dispatch(
                *session,
                |respond_to| EngineCommand::TargetSetup {
                    action: action.clone(),
                    respond_to,
                },
                |value| IpcResponse::Value { value },
            ),
            IpcRequest::ReadMemory { session, addr, len } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadMemory {
                    addr: *addr,
                    len: *len,
                    respond_to,
                },
                |data| IpcResponse::Data { data },
            ),
            IpcRequest::ReadMemoryVia {
                session,
                addr,
                len,
                method,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadMemoryVia {
                    addr: *addr,
                    len: *len,
                    method: *method,
                    respond_to,
                },
                |data| IpcResponse::Data { data },
            ),
            IpcRequest::ReadMemoryExact {
                session,
                addr,
                width,
                len,
            } => {
                if let Err(message) =
                    probex_proto::validate_exact_memory_request(*addr, *width, *len as usize)
                {
                    return IpcResponse::error(DaemonError::InvalidArgument {
                        message: message.into(),
                    });
                }
                self.dispatch(
                    *session,
                    |respond_to| EngineCommand::ReadMemoryExact {
                        addr: *addr,
                        width: *width,
                        len: *len,
                        respond_to,
                    },
                    |receipt| IpcResponse::ExactMemory { receipt },
                )
            }
            IpcRequest::WriteMemoryExact {
                session,
                addr,
                width,
                len,
            } => {
                if let Err(message) =
                    probex_proto::validate_exact_memory_request(*addr, *width, *len as usize)
                {
                    return IpcResponse::error(DaemonError::InvalidArgument {
                        message: message.into(),
                    });
                }
                self.dispatch(
                    *session,
                    |respond_to| EngineCommand::WriteMemoryExact {
                        addr: *addr,
                        width: *width,
                        data: bulk.to_vec(),
                        respond_to,
                    },
                    |receipt| IpcResponse::ExactMemory { receipt },
                )
            }
            IpcRequest::ReadCodeMemory { session, addr, len } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadCodeMemory {
                    addr: *addr,
                    len: *len,
                    respond_to,
                },
                |data| IpcResponse::Data { data },
            ),
            IpcRequest::ReadDmWalk { session, plan } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadDmWalk {
                    plan: plan.clone(),
                    respond_to,
                },
                |result| IpcResponse::DmWalk { result },
            ),
            IpcRequest::WaitDmStop {
                session,
                hart,
                ranges,
                depth,
                follow,
                timeout_us,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::WaitDmStop {
                    hart: *hart,
                    ranges: ranges.clone(),
                    depth: *depth,
                    follow: follow.clone(),
                    deadline: std::time::Instant::now()
                        + std::time::Duration::from_micros(u64::from(*timeout_us)),
                    respond_to,
                },
                |(snapshot, observation)| IpcResponse::DmWait {
                    snapshot,
                    observation,
                },
            ),
            IpcRequest::ReadDmStop {
                session,
                ranges,
                depth,
                follow,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadDmStop {
                    ranges: ranges.clone(),
                    depth: *depth,
                    follow: follow.clone(),
                    respond_to,
                },
                |capture| IpcResponse::DmStop { capture },
            ),
            IpcRequest::ReadDmVector {
                session,
                mask,
                spans,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadDmVector {
                    mask: *mask,
                    spans: spans.clone(),
                    respond_to,
                },
                |(native, registers, data)| IpcResponse::DmVector {
                    native,
                    registers,
                    data,
                },
            ),
            IpcRequest::ReadRamWordsSba { session, addresses } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadRamWordsSba {
                    addresses: addresses.clone(),
                    respond_to,
                },
                |words| {
                    let mut data = Vec::with_capacity(words.len() * 4);
                    for word in words {
                        data.extend_from_slice(&word.to_le_bytes());
                    }
                    IpcResponse::Data { data }
                },
            ),
            IpcRequest::WriteMemory { session, addr, .. } => self.dispatch(
                *session,
                |respond_to| EngineCommand::WriteMemory {
                    addr: *addr,
                    data: bulk.to_vec(),
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::WriteMemoryVia {
                session,
                addr,
                method,
                ..
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::WriteMemoryVia {
                    addr: *addr,
                    data: bulk.to_vec(),
                    method: *method,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::ReadRegister { session, name } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadRegister {
                    name: name.clone(),
                    respond_to,
                },
                |value| IpcResponse::Value { value },
            ),
            IpcRequest::WriteRegister {
                session,
                name,
                value,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::WriteRegister {
                    name: name.clone(),
                    value: *value,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::ReadRegistersBatch { session, names } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadRegistersBatch {
                    names: names.clone(),
                    respond_to,
                },
                |values| IpcResponse::Values { values },
            ),
            IpcRequest::ReadRegistersWide { session, names } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadRegistersWide {
                    names: names.clone(),
                    respond_to,
                },
                |values| IpcResponse::WideValues { values },
            ),
            IpcRequest::WriteRegistersBatch { session, writes } => self.dispatch(
                *session,
                |respond_to| EngineCommand::WriteRegistersBatch {
                    writes: writes.clone(),
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::WriteRegistersWide { session, writes } => self.dispatch(
                *session,
                |respond_to| EngineCommand::WriteRegistersWide {
                    writes: writes.clone(),
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::SynchronizeInstructions { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::SynchronizeInstructions { respond_to },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::SetBreakpoint {
                session,
                kind,
                addr,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::SetBreakpoint {
                    kind: *kind,
                    addr: *addr,
                    respond_to,
                },
                |id| IpcResponse::BreakpointId { id },
            ),
            IpcRequest::ClearBreakpoint { session, addr } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ClearBreakpoint {
                    addr: *addr,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::SetBreakpointEnabled {
                session,
                addr,
                enabled,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::SetBreakpointEnabled {
                    addr: *addr,
                    enabled: *enabled,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::ListBreakpoints { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ListBreakpoints { respond_to },
                |breakpoints| IpcResponse::Breakpoints { breakpoints },
            ),
            IpcRequest::EditFlashBreakpoints {
                session,
                add,
                remove,
                enable,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::EditFlashBreakpoints {
                    add: add.clone(),
                    remove: remove.clone(),
                    enable: enable.clone(),
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::GetFlashRecovery { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::GetFlashRecovery { respond_to },
                |status| IpcResponse::FlashRecovery { status },
            ),
            IpcRequest::GetExecutionIsolation { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::GetExecutionIsolation { respond_to },
                |status| IpcResponse::ExecutionIsolation { status },
            ),
            IpcRequest::RestoreFlashBreakpoints {
                session,
                expected_revision,
                overwrite_changed,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::RestoreFlashBreakpoints {
                    expected_revision: expected_revision.clone(),
                    overwrite_changed: *overwrite_changed,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::SetWatchpoint {
                session,
                kind,
                addr,
                options,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::SetWatchpoint {
                    kind: *kind,
                    addr: *addr,
                    options: options.clone(),
                    respond_to,
                },
                |id| IpcResponse::BreakpointId { id },
            ),
            IpcRequest::ListWatchpoints { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ListWatchpoints { respond_to },
                |points| IpcResponse::Watchpoints { points },
            ),
            IpcRequest::ProbeWatchpointCapabilities { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ProbeWatchpointCapabilities { respond_to },
                |capabilities| IpcResponse::WatchpointCapabilities { capabilities },
            ),
            IpcRequest::Reset { session, request } => self.dispatch(
                *session,
                |respond_to| EngineCommand::Reset {
                    request: request.clone(),
                    respond_to,
                },
                |outcome| IpcResponse::ResetOutcome { outcome },
            ),
            IpcRequest::ConfigureFlash { session, manifest } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ConfigureFlash {
                    manifest: manifest.clone(),
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::Flash {
                session,
                base_addr,
                verify,
                erase,
                ..
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::Flash {
                    image: bulk.to_vec(),
                    base_addr: *base_addr,
                    verify: *verify,
                    erase: *erase,
                    progress: None,
                    respond_to,
                },
                |(verify_report, timings)| IpcResponse::FlashResult {
                    verify_report,
                    timings,
                },
            ),
            IpcRequest::FlashEraseChip { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::FlashEraseChip { respond_to },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::FlashEraseRange { session, addr, len } => self.dispatch(
                *session,
                |respond_to| EngineCommand::FlashEraseRange {
                    addr: *addr,
                    len: *len,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::FlashVerifyBlank { session, addr, len } => self.dispatch(
                *session,
                |respond_to| EngineCommand::FlashVerifyBlank {
                    addr: *addr,
                    len: *len,
                    respond_to,
                },
                |blank| IpcResponse::FlashBlank { blank },
            ),
            IpcRequest::FlashChecksums { session, addr, len } => self.dispatch(
                *session,
                |respond_to| EngineCommand::FlashChecksums {
                    addr: *addr,
                    len: *len,
                    respond_to,
                },
                |checksums| IpcResponse::FlashChecksums { checksums },
            ),
            IpcRequest::FlashGeometry { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadFlashGeometry {
                    preserve_running: false,
                    respond_to,
                },
                |geometry| IpcResponse::Geometry { geometry },
            ),
            IpcRequest::FlashGeometryPreserveRunState { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadFlashGeometry {
                    preserve_running: true,
                    respond_to,
                },
                |geometry| IpcResponse::Geometry { geometry },
            ),
            IpcRequest::FlashSfdp { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::ReadFlashSfdp { respond_to },
                |data| IpcResponse::FlashSfdp { data },
            ),
            IpcRequest::FlashRead { session, addr, len } => self.dispatch(
                *session,
                |respond_to| EngineCommand::FlashRead {
                    addr: *addr,
                    len: *len,
                    respond_to,
                },
                |data| IpcResponse::Data { data },
            ),
            IpcRequest::RamSpeedTest {
                session,
                addr,
                len,
                runs,
                method,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::RamSpeedTest {
                    addr: *addr,
                    len: *len,
                    runs: *runs,
                    method: *method,
                    respond_to,
                },
                |speed| IpcResponse::RamSpeed { speed },
            ),
            IpcRequest::JtagTransfer {
                session,
                tms,
                tdi,
                bits,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::JtagTransfer {
                    tms: *tms,
                    tdi: *tdi,
                    bits: *bits,
                    respond_to,
                },
                |data| IpcResponse::Data { data },
            ),
            IpcRequest::DmiRead { session, address } => self.dispatch(
                *session,
                |respond_to| EngineCommand::DmiRead {
                    address: *address,
                    respond_to,
                },
                |value| IpcResponse::Value { value },
            ),
            IpcRequest::DmiWrite {
                session,
                address,
                value,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::DmiWrite {
                    address: *address,
                    value: *value,
                    respond_to,
                },
                |()| IpcResponse::Ok,
            ),
            IpcRequest::RttScan {
                session,
                start,
                length,
                aliases,
            } => self.dispatch(
                *session,
                |respond_to| EngineCommand::RttScan {
                    start: *start,
                    length: *length,
                    aliases: aliases.clone(),
                    respond_to,
                },
                |control_block| IpcResponse::RttScanned { control_block },
            ),
            IpcRequest::RttChannels { session } => self.dispatch(
                *session,
                |respond_to| EngineCommand::RttChannels {
                    hart: None,
                    respond_to,
                },
                |channels| IpcResponse::RttChannels { channels },
            ),
            IpcRequest::ReadRtt {
                session,
                hart,
                channel,
                control_addr,
                limit,
            } => {
                let response = self.dispatch(
                    *session,
                    |respond_to| EngineCommand::ReadRtt {
                        hart: *hart,
                        channel: *channel,
                        control_addr: *control_addr,
                        limit: *limit,
                        respond_to,
                    },
                    |data| IpcResponse::Data { data },
                );
                if let IpcResponse::Data { data } = &response {
                    self.ingest_rtt(
                        *session,
                        CoreKey::RiscvHart(hart.unwrap_or(0)),
                        *channel,
                        *control_addr,
                        data,
                    );
                }
                response
            }
            IpcRequest::WriteRtt {
                session,
                hart,
                channel,
                data_len,
            } => {
                if *data_len as usize != bulk.len() {
                    return IpcResponse::error(DaemonError::InvalidArgument {
                        message: "RTT write length disagrees with its binary payload".into(),
                    });
                }
                self.dispatch(
                    *session,
                    |respond_to| EngineCommand::WriteRtt {
                        hart: *hart,
                        channel: *channel,
                        data: bulk.to_vec(),
                        respond_to,
                    },
                    |value| IpcResponse::Value {
                        value: value as u32,
                    },
                )
            }
            IpcRequest::RttRingRead {
                session,
                core,
                channel,
                client_generation,
                cursor,
                max_bytes,
            } => IpcResponse::Json {
                value: serde_json::to_value(self.read_rtt_ring(
                    RttRingKey {
                        session: *session,
                        core: *core,
                        channel: *channel,
                    },
                    *client_generation,
                    *cursor,
                    *max_bytes as usize,
                ))
                .unwrap_or_default(),
            },
            IpcRequest::RttRingStatus {
                session,
                core,
                channel,
            } => IpcResponse::Json {
                value: serde_json::to_value(self.rtt_ring_status(RttRingKey {
                    session: *session,
                    core: *core,
                    channel: *channel,
                }))
                .unwrap_or_default(),
            },
            IpcRequest::EnsureRttRing {
                session,
                core,
                channel,
                capacity,
            } => {
                self.ensure_rtt_ring(
                    RttRingKey {
                        session: *session,
                        core: *core,
                        channel: *channel,
                    },
                    *capacity as usize,
                );
                IpcResponse::Ok
            }
            IpcRequest::RttStatus { channel, .. } => IpcResponse::RttStatus {
                status: ChannelStatus {
                    channel: *channel,
                    claimed: false,
                    consumer: None,
                },
            },
            IpcRequest::RttClaim { .. } | IpcRequest::RttRelease { .. } => {
                IpcResponse::error(DaemonError::NotImplemented {
                    operation: "direct in-process RTT uses read_rtt/write_rtt".to_string(),
                })
            }
            IpcRequest::Logs { .. }
            | IpcRequest::ListSessions
            | IpcRequest::Shutdown { .. }
            | IpcRequest::LeaseStatus { .. }
            | IpcRequest::SetSchedule { .. }
            | IpcRequest::SubscribeEvents { .. }
            | IpcRequest::DumpSubscribe { .. }
            | IpcRequest::DumpStop { .. }
            | IpcRequest::DumpStatus { .. }
            | IpcRequest::BeginFlashUpload { .. }
            | IpcRequest::UploadFlashChunk { .. }
            | IpcRequest::CommitFlashTransaction { .. }
            | IpcRequest::ClearFlashDirty { .. }
            | IpcRequest::PatchSessionContext { .. }
            | IpcRequest::GetSessionContext { .. }
            | IpcRequest::ObserveSession { .. }
            | IpcRequest::RequestHumanElevation { .. }
            | IpcRequest::SubmitApprovalDecision { .. }
            | IpcRequest::RequestApproval { .. }
            | IpcRequest::OverrideAgentPolicy { .. }
            | IpcRequest::PreemptControl { .. }
            | IpcRequest::ShutdownDaemon { .. }
            | IpcRequest::ReportAgentActivity { .. }
            | IpcRequest::PublishView { .. }
            | IpcRequest::SubscribeBrokerEvents
            | IpcRequest::SetElectrical { .. }
            | IpcRequest::EnterBootloader { .. }
            | IpcRequest::AttachRaw { .. }
            | IpcRequest::AttachArmSwd { .. }
            | IpcRequest::AttachArmJtag { .. } => IpcResponse::error(DaemonError::NotImplemented {
                operation: format!("{request:?}"),
            }),
        }
    }

    fn subscribe_events(&self, session: SessionId) -> Result<EventStream, SessionError> {
        let tx = self.command_tx(session)?;
        if let Some(handle) = self.sessions.lock().unwrap().get(&session) {
            handle.record_event_subscription();
        }
        let (resp_tx, resp_rx) = mpsc::sync_channel(1);
        tx.send(EngineCommand::SubscribeEvents {
            respond_to: resp_tx,
        })
        .map_err(|_| SessionError::ChannelClosed)?;
        resp_rx.recv().map_err(|_| SessionError::ChannelClosed)
    }

    fn read_rtt(
        &self,
        session: SessionId,
        hart: Option<u32>,
        channel: u8,
        control_addr: Option<u32>,
        limit: Option<u32>,
    ) -> Result<Vec<u8>, SessionError> {
        let tx = self.command_tx(session)?;
        call_engine(&tx, |respond_to| EngineCommand::ReadRtt {
            hart,
            channel,
            control_addr,
            limit,
            respond_to,
        })
    }

    fn rtt_scan(
        &self,
        session: SessionId,
        start: u32,
        length: u32,
        aliases: Option<Vec<RttMemoryAlias>>,
    ) -> Result<Option<u32>, SessionError> {
        let tx = self.command_tx(session)?;
        call_engine(&tx, |respond_to| EngineCommand::RttScan {
            start,
            length,
            aliases,
            respond_to,
        })
    }
}

pub(crate) fn call_engine<T>(
    tx: &mpsc::SyncSender<EngineCommand>,
    build: impl FnOnce(mpsc::SyncSender<Result<T, SessionError>>) -> EngineCommand,
) -> Result<T, SessionError> {
    let (resp_tx, resp_rx) = mpsc::sync_channel(1);
    tx.send(build(resp_tx))
        .map_err(|_| SessionError::ChannelClosed)?;
    resp_rx.recv().map_err(|_| SessionError::ChannelClosed)?
}

type MockResponder = Arc<dyn Fn(&IpcRequest, &[u8]) -> IpcResponse + Send + Sync>;
type MockSubscriber = Arc<dyn Fn(SessionId) -> Result<EventStream, ClientError> + Send + Sync>;

#[derive(Clone)]
pub(crate) enum ClientBackend {
    Live(Arc<LiveRuntime>),
    #[cfg(unix)]
    Daemon(Arc<DaemonClient>),
    Mock {
        responder: MockResponder,
        subscriber: Option<MockSubscriber>,
    },
}

/// In-process direct-USB (or mock) client for ProbeX host tools.
#[derive(Clone)]
pub struct RuntimeClient {
    pub(crate) backend: ClientBackend,
}

impl RuntimeClient {
    /// Wrap an already-authenticated daemon connection.
    #[cfg(unix)]
    pub fn from_daemon_client(client: DaemonClient) -> Self {
        Self {
            backend: ClientBackend::Daemon(Arc::new(client)),
        }
    }

    /// List probes through the selected backend. Daemon-backed clients ask the
    /// daemon, so Desktop never opens a second USB handle behind its back.
    pub fn list_probes(&mut self) -> Result<Vec<probex_core::ProbeInfo>, ClientError> {
        match self.request(&IpcRequest::ListProbes)? {
            IpcResponse::Probes { probes } => Ok(probes
                .into_iter()
                .map(|probe| probex_core::ProbeInfo {
                    id: probe.handle.0.clone(),
                    label: probe
                        .product
                        .clone()
                        .unwrap_or_else(|| probe.handle.0.clone()),
                    vendor_id: probe.usb.vid,
                    product_id: probe.usb.pid,
                    bus_id: probe.usb.bus,
                    address: probe.usb.address,
                    port_path: probe.usb.port_path,
                    speed: None,
                    manufacturer: None,
                    product: probe.product,
                    serial_number: probe.serial,
                })
                .collect()),
            IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
            _ => Err(ClientError::InvalidResponse),
        }
    }

    /// List daemon sessions for foreground Human arbitration. In-process
    /// clients have no daemon-owned session registry and return an empty list.
    pub fn list_sessions(&mut self) -> Result<Vec<probex_proto::SessionSummary>, ClientError> {
        if self.is_daemon() {
            return match self.request(&IpcRequest::ListSessions)? {
                IpcResponse::Sessions { sessions } => Ok(sessions),
                IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                _ => Err(ClientError::InvalidResponse),
            };
        }
        if matches!(&self.backend, ClientBackend::Mock { .. }) {
            match self.request(&IpcRequest::ListSessions)? {
                IpcResponse::Sessions { sessions } => Ok(sessions),
                IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                _ => Err(ClientError::InvalidResponse),
            }
        } else {
            Ok(Vec::new())
        }
    }

    /// Execute one daemon-owned staged flash transaction with bounded chunks.
    pub fn flash_transaction(
        &mut self,
        session: SessionId,
        plan: probex_proto::FlashPlan,
        payloads: &[Vec<u8>],
    ) -> Result<probex_proto::FlashOutcome, ClientError> {
        use sha2::{Digest, Sha256};

        let total_bytes = payloads
            .iter()
            .try_fold(0u64, |total, payload| {
                total.checked_add(payload.len() as u64)
            })
            .ok_or_else(|| {
                ClientError::Daemon(DaemonError::Other {
                    message: "flash payload size overflow".into(),
                })
            })?;
        let mut digest = Sha256::new();
        for payload in payloads {
            digest.update(payload);
        }
        let sha256 = format!("{:x}", digest.finalize());
        let (tx_id, max_chunk) = match self.request(&IpcRequest::BeginFlashUpload {
            session,
            plan,
            total_bytes,
            sha256,
        })? {
            IpcResponse::FlashUploadStarted {
                tx_id,
                max_chunk_bytes,
                ..
            } => (
                tx_id,
                usize::try_from(max_chunk_bytes)
                    .unwrap_or(4 * 1024 * 1024)
                    .max(1),
            ),
            IpcResponse::Error { error } => return Err(ClientError::Daemon(error)),
            _ => return Err(ClientError::InvalidResponse),
        };
        for (segment_idx, payload) in payloads.iter().enumerate() {
            for (chunk_index, chunk) in payload.chunks(max_chunk).enumerate() {
                let offset = chunk_index
                    .checked_mul(max_chunk)
                    .and_then(|offset| u64::try_from(offset).ok())
                    .ok_or_else(|| {
                        ClientError::Daemon(DaemonError::Other {
                            message: "flash upload offset overflow".into(),
                        })
                    })?;
                match self.request_with_bulk(
                    &IpcRequest::UploadFlashChunk {
                        tx_id,
                        segment_idx: segment_idx as u32,
                        offset,
                        len: chunk.len() as u32,
                    },
                    chunk,
                )? {
                    IpcResponse::FlashUploadAccepted { .. } => {}
                    IpcResponse::Error { error } => return Err(ClientError::Daemon(error)),
                    _ => return Err(ClientError::InvalidResponse),
                }
            }
        }
        match self.request(&IpcRequest::CommitFlashTransaction { tx_id })? {
            IpcResponse::FlashOutcome { outcome } => Ok(outcome),
            IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
            _ => Err(ClientError::InvalidResponse),
        }
    }

    /// Open a client according to the daemon discovery policy. `Auto` falls
    /// back to in-process only when no local daemon is listening; `Required`
    /// and explicit endpoints never fall back.
    pub fn open_with_policy(policy: DaemonPolicy) -> Result<Self, ClientError> {
        #[cfg(not(unix))]
        if matches!(policy, DaemonPolicy::Required | DaemonPolicy::Endpoint(_)) {
            return Err(ClientError::ConnectionFailed {
                message: "Daemon IPC is unavailable on this platform. Use --daemon off for direct USB or run on a host with daemon support.".into(),
            });
        }
        #[cfg(unix)]
        {
            if let Some(client) = crate::ipc::client::connect_for_policy(policy, "probex-client")? {
                return Ok(Self {
                    backend: ClientBackend::Daemon(Arc::new(client)),
                });
            }
        }
        Ok(Self::open())
    }

    /// Open an in-process direct-USB runtime client.
    pub fn open() -> Self {
        Self {
            backend: ClientBackend::Live(Arc::new(LiveRuntime::new())),
        }
    }

    /// Build a mock client for unit tests without USB hardware or sockets.
    pub fn with_responder(
        responder: impl Fn(&IpcRequest, &[u8]) -> IpcResponse + Send + Sync + 'static,
    ) -> Self {
        Self {
            backend: ClientBackend::Mock {
                responder: Arc::new(responder),
                subscriber: None,
            },
        }
    }

    /// Build a mock client with an explicit asynchronous event stream source.
    pub fn with_responder_and_events(
        responder: impl Fn(&IpcRequest, &[u8]) -> IpcResponse + Send + Sync + 'static,
        subscriber: impl Fn(SessionId) -> Result<EventStream, ClientError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            backend: ClientBackend::Mock {
                responder: Arc::new(responder),
                subscriber: Some(Arc::new(subscriber)),
            },
        }
    }

    pub fn request(&mut self, request: &IpcRequest) -> Result<IpcResponse, ClientError> {
        self.request_with_bulk(request, &[])
    }

    #[cfg(unix)]
    pub fn daemon_role(&self) -> Option<probex_proto::PrincipalRole> {
        match &self.backend {
            ClientBackend::Daemon(client) => Some(client.hello_ack().role),
            _ => None,
        }
    }

    #[cfg(unix)]
    pub fn daemon_policy(&self) -> Option<probex_proto::AgentSafetyPolicy> {
        match &self.backend {
            ClientBackend::Daemon(client) => Some(client.hello_ack().policy.clone()),
            _ => None,
        }
    }

    #[cfg(unix)]
    pub fn kernel_server_pid(&self) -> Option<u32> {
        match &self.backend {
            ClientBackend::Daemon(client) => client.kernel_server_pid(),
            _ => None,
        }
    }

    #[cfg(unix)]
    pub fn cancel_request(&self, request_id: u32) -> Result<(), ClientError> {
        match &self.backend {
            ClientBackend::Daemon(client) => client.cancel(request_id),
            _ => Err(ClientError::Daemon(DaemonError::NotImplemented {
                operation: "cancellation outside probexd".into(),
            })),
        }
    }

    /// Best-effort cancellation for the foreground tool's PXD1 requests.
    #[cfg(unix)]
    pub fn cancel_active_requests(&self) -> Result<(), ClientError> {
        match &self.backend {
            ClientBackend::Daemon(client) => client.cancel_active_requests(),
            _ => Err(ClientError::Daemon(DaemonError::NotImplemented {
                operation: "cancellation outside probexd".into(),
            })),
        }
    }

    #[cfg(not(unix))]
    pub fn cancel_active_requests(&self) -> Result<(), ClientError> {
        Err(ClientError::Daemon(DaemonError::NotImplemented {
            operation: "cancellation outside probexd".into(),
        }))
    }

    pub fn is_daemon(&self) -> bool {
        #[cfg(unix)]
        {
            matches!(self.backend, ClientBackend::Daemon(_))
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    pub fn request_with_bulk(
        &mut self,
        request: &IpcRequest,
        bulk: &[u8],
    ) -> Result<IpcResponse, ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => Ok(runtime.handle(request, bulk)),
            #[cfg(unix)]
            ClientBackend::Daemon(client) => client.request_with_bulk(request, bulk),
            ClientBackend::Mock { responder, .. } => Ok(responder(request, bulk)),
        }
    }

    /// Release this frontend's lease on normal exit. Force-clean a private USB
    /// engine only. A daemon session may still have other clients attached.
    pub fn detach_on_exit(&mut self, session: SessionId) -> Result<(), ClientError> {
        self.detach(session, !self.is_daemon())
    }

    pub fn detach(&mut self, session: SessionId, force: bool) -> Result<(), ClientError> {
        match self.request(&IpcRequest::Detach { session, force })? {
            IpcResponse::Ok => Ok(()),
            IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
            _ => Err(ClientError::InvalidResponse),
        }
    }

    pub fn subscribe_events(&mut self, session: SessionId) -> Result<EventStream, ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => runtime
                .subscribe_events(session)
                .map_err(|error| ClientError::Daemon(DaemonError::from(error))),
            #[cfg(unix)]
            ClientBackend::Daemon(client) => client.subscribe_session(session),
            ClientBackend::Mock { subscriber, .. } => match subscriber {
                Some(sub) => sub(session),
                None => {
                    let (_tx, rx) = EventStream::from_sender();
                    Ok(rx)
                }
            },
        }
    }

    /// Subscribe to the daemon-wide broker stream, including approval and
    /// agent-activity events. In-process clients have no broker stream.
    pub fn subscribe_broker_events(
        &mut self,
    ) -> Result<std::sync::mpsc::Receiver<probex_proto::BrokerEvent>, ClientError> {
        match &self.backend {
            #[cfg(unix)]
            ClientBackend::Daemon(client) => client.subscribe_broker_events(),
            _ => Err(ClientError::Daemon(DaemonError::NotImplemented {
                operation: "broker event subscription outside probexd".into(),
            })),
        }
    }

    pub fn read_rtt(
        &mut self,
        session: SessionId,
        hart: Option<u32>,
        channel: u8,
    ) -> Result<Vec<u8>, ClientError> {
        self.read_rtt_with_options(session, hart, channel, None, None)
    }

    /// Read a bounded RISC-V RTT payload from an explicit or discovered control block.
    pub fn read_rtt_with_options(
        &mut self,
        session: SessionId,
        hart: Option<u32>,
        channel: u8,
        control_addr: Option<u32>,
        limit: Option<u32>,
    ) -> Result<Vec<u8>, ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => {
                let data = runtime
                    .read_rtt(session, hart, channel, control_addr, limit)
                    .map_err(|error| ClientError::Daemon(DaemonError::from(error)))?;
                let key = runtime.ingest_rtt(
                    session,
                    CoreKey::RiscvHart(hart.unwrap_or(0)),
                    channel,
                    control_addr,
                    &data,
                );
                Ok(runtime
                    .read_rtt_default(key, limit.unwrap_or(4096) as usize)
                    .bytes)
            }
            #[cfg(unix)]
            ClientBackend::Daemon(client) => {
                let response = client.request_with_bulk(
                    &IpcRequest::ReadRtt {
                        session,
                        hart,
                        channel,
                        control_addr,
                        limit,
                    },
                    &[],
                )?;
                match response {
                    IpcResponse::Data { data } => Ok(data),
                    IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                    _ => Err(ClientError::InvalidResponse),
                }
            }
            ClientBackend::Mock { responder, .. } => {
                let response = responder(
                    &IpcRequest::ReadRtt {
                        session,
                        hart,
                        channel,
                        control_addr,
                        limit,
                    },
                    &[],
                );
                match response {
                    IpcResponse::Data { data } => Ok(data),
                    IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                    IpcResponse::Ok => Ok(Vec::new()),
                    _ => Err(ClientError::InvalidResponse),
                }
            }
        }
    }

    pub fn rtt_ring_read(
        &self,
        session: SessionId,
        core: CoreKey,
        channel: u8,
        client_generation: Option<u64>,
        cursor: Option<u64>,
        max_bytes: usize,
    ) -> Result<RttReadResult, ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => Ok(runtime.read_rtt_ring(
                RttRingKey {
                    session,
                    core,
                    channel,
                },
                client_generation,
                cursor,
                max_bytes,
            )),
            #[cfg(unix)]
            ClientBackend::Daemon(client) => {
                let response = client.request_with_bulk(
                    &IpcRequest::RttRingRead {
                        session,
                        core,
                        channel,
                        client_generation,
                        cursor,
                        max_bytes: max_bytes as u32,
                    },
                    &[],
                )?;
                match response {
                    IpcResponse::Json { value } => serde_json::from_value(value).map_err(|error| {
                        ClientError::SerializationError {
                            message: error.to_string(),
                        }
                    }),
                    IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                    _ => Err(ClientError::InvalidResponse),
                }
            }
            ClientBackend::Mock { .. } => Ok(RttReadResult {
                status: RttReadStatus::Empty,
                generation: 0,
                next_cursor: 0,
                dropped_bytes: 0,
                bytes: Vec::new(),
            }),
        }
    }

    pub fn rtt_ring_status(
        &self,
        session: SessionId,
        core: CoreKey,
        channel: u8,
    ) -> Result<RttRingStatus, ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => Ok(runtime.rtt_ring_status(RttRingKey {
                session,
                core,
                channel,
            })),
            #[cfg(unix)]
            ClientBackend::Daemon(client) => {
                let response = client.request_with_bulk(
                    &IpcRequest::RttRingStatus {
                        session,
                        core,
                        channel,
                    },
                    &[],
                )?;
                match response {
                    IpcResponse::Json { value } => serde_json::from_value(value).map_err(|error| {
                        ClientError::SerializationError {
                            message: error.to_string(),
                        }
                    }),
                    IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                    _ => Err(ClientError::InvalidResponse),
                }
            }
            ClientBackend::Mock { .. } => Ok(RttRingStatus {
                generation: 0,
                head_offset: 0,
                tail_offset: 0,
                capacity: 4 * 1024 * 1024,
            }),
        }
    }

    pub fn ensure_rtt_ring(
        &self,
        session: SessionId,
        core: CoreKey,
        channel: u8,
        capacity: usize,
    ) -> Result<(), ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => {
                runtime.ensure_rtt_ring(
                    RttRingKey {
                        session,
                        core,
                        channel,
                    },
                    capacity,
                );
                Ok(())
            }
            #[cfg(unix)]
            ClientBackend::Daemon(client) => {
                let response = client.request_with_bulk(
                    &IpcRequest::EnsureRttRing {
                        session,
                        core,
                        channel,
                        capacity: capacity as u32,
                    },
                    &[],
                )?;
                match response {
                    IpcResponse::Ok => Ok(()),
                    IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                    _ => Err(ClientError::InvalidResponse),
                }
            }
            ClientBackend::Mock { .. } => Ok(()),
        }
    }

    pub fn rtt_scan(
        &mut self,
        session: SessionId,
        start: u32,
        length: u32,
        aliases: Option<Vec<RttMemoryAlias>>,
    ) -> Result<Option<u32>, ClientError> {
        match &self.backend {
            ClientBackend::Live(runtime) => runtime
                .rtt_scan(session, start, length, aliases)
                .map_err(|error| ClientError::Daemon(DaemonError::from(error))),
            #[cfg(unix)]
            ClientBackend::Daemon(client) => {
                let response = client.request_with_bulk(
                    &IpcRequest::RttScan {
                        session,
                        start,
                        length,
                        aliases,
                    },
                    &[],
                )?;
                match response {
                    IpcResponse::Value { value } => Ok((value != 0).then_some(value)),
                    IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                    _other => Err(ClientError::InvalidResponse),
                }
            }
            ClientBackend::Mock { .. } => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_rtt_rings_are_isolated_by_session_core_and_channel() {
        let runtime = LiveRuntime::new();
        let session = SessionId(7);
        let ap0 = runtime.ingest_rtt(session, CoreKey::ArmAp(0), 0, Some(0x1000), b"one");
        let ap1 = runtime.ingest_rtt(session, CoreKey::ArmAp(1), 0, Some(0x2000), b"two");
        assert_eq!(
            runtime.read_rtt_ring(ap0, Some(0), Some(0), 16).bytes,
            b"one"
        );
        assert_eq!(
            runtime.read_rtt_ring(ap1, Some(0), Some(0), 16).bytes,
            b"two"
        );
        let peer = runtime.ingest_rtt(SessionId(8), CoreKey::ArmAp(0), 0, None, b"peer");
        runtime.retire_session(session);
        let rings = runtime.rtt_rings.lock().unwrap();
        assert_eq!(rings.len(), 1);
        assert!(rings.contains_key(&peer));
    }

    #[test]
    fn changing_the_rtt_control_block_advances_its_generation() {
        let runtime = LiveRuntime::new();
        let session = SessionId(7);
        let key = runtime.ingest_rtt(session, CoreKey::ArmAp(0), 0, Some(0x1000), b"old");
        let before = runtime.rtt_ring_status(key);
        runtime.ingest_rtt(session, CoreKey::ArmAp(0), 0, Some(0x2000), b"new");
        let after = runtime.rtt_ring_status(key);
        assert_eq!(after.generation, before.generation + 1);
        assert_eq!(after.head_offset, 3);
        assert_eq!(after.tail_offset, 0);
        assert_eq!(
            runtime
                .read_rtt_ring(key, Some(before.generation), Some(0), 16)
                .status,
            RttReadStatus::GenerationChanged
        );
    }

    #[test]
    fn probe_listing_uses_the_selected_backend_contract() {
        let mut client = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::ListProbes => IpcResponse::Probes {
                probes: vec![ProbeInfo {
                    handle: probex_proto::ProbeHandle("PXLITE-1234".into()),
                    usb: probex_proto::UsbLocation {
                        vid: 0x34b7,
                        pid: 0x1000,
                        bus: "001".into(),
                        address: 7,
                        port_path: vec![1, 2],
                    },
                    product: Some("ProbeX Lite".into()),
                    serial: Some("PXLITE-1234".into()),
                    firmware: None,
                }],
            },
            _ => IpcResponse::Error {
                error: DaemonError::NotImplemented {
                    operation: "unexpected".into(),
                },
            },
        });
        let probes = client.list_probes().unwrap();
        assert_eq!(probes.len(), 1);
        assert_eq!(probes[0].id, "PXLITE-1234");
        assert_eq!(probes[0].label, "ProbeX Lite");
        assert_eq!(probes[0].port_path, vec![1, 2]);
    }
}
