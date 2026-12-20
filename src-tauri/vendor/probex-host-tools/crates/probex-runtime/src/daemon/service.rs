// SPDX-License-Identifier: BSD-3-Clause

//! Shared dispatcher used by in-process callers and `probexd`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use probex_proto::{
    AddressRange, AgentSafetyPolicy, ApprovalRequest, ApprovalResolution, BrokerEvent, ClientError,
    ClientId, DaemonError, FlashOutcome, FlashPlan, IpcRequest, IpcResponse, LeaseGrantResult,
    LeaseHolder, LeaseKind, LeaseType, PrincipalRole, ProbeEpoch, ProbeKey, SessionContext,
    SessionId, SessionInvalidationReason, TelemetryBatch,
};

use crate::daemon::events::{ControlBus, EventReceiver, TelemetryBus};
use crate::daemon::policy;
use crate::daemon::ApprovalBroker;
use crate::engine::{
    FlashTransactionManager, LeaseGrant, Operation, ProbeSession, ProbeState, SessionMode,
};
use crate::{probe_identity, RuntimeClient};

type ProbeResolver = Arc<dyn Fn(&str) -> Result<ProbeKey, DaemonError> + Send + Sync>;

#[derive(Clone)]
pub struct RuntimeService {
    client: RuntimeClient,
    state: Arc<Mutex<ServiceState>>,
    policy: Arc<RwLock<AgentSafetyPolicy>>,
    flash: Arc<Mutex<FlashTransactionManager>>,
    flash_cancel: Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>>,
    capture_jobs: Arc<Mutex<HashMap<u64, CaptureJob>>>,
    next_capture_id: Arc<AtomicU64>,
    control: ControlBus,
    telemetry: TelemetryBus,
    approvals: ApprovalBroker,
    approved_actions: Arc<Mutex<HashMap<ClientId, Vec<ApprovedAction>>>>,
    shutdown: Arc<AtomicBool>,
    resolve_probe: ProbeResolver,
}

struct ExclusiveProbeReservation {
    state: Arc<Mutex<ServiceState>>,
    probe: ProbeKey,
}

impl Drop for ExclusiveProbeReservation {
    fn drop(&mut self) {
        self.state
            .lock()
            .unwrap()
            .exclusive_rpcs
            .remove(&self.probe);
    }
}

struct ApprovedAction {
    action: String,
    scope: String,
    expires: Instant,
}

#[derive(Clone)]
struct CaptureJob {
    client: ClientId,
    session: SessionId,
    stop: Arc<AtomicBool>,
}

#[derive(serde::Deserialize)]
struct CaptureStartArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    address: u32,
    period_us: u32,
    bytes: Option<u16>,
    rtt: Option<probex_core::ArmCaptureRtt>,
}

#[derive(serde::Deserialize)]
struct CaptureStopArgs {
    session: SessionId,
    capture_id: u64,
}

struct ServiceState {
    sessions: BTreeMap<SessionId, ServiceSession>,
    probes: HashMap<ProbeKey, SessionId>,
    epochs: HashMap<ProbeKey, ProbeEpoch>,
    invalidated: HashMap<SessionId, SessionInvalidationReason>,
    client_sessions: HashMap<ClientId, BTreeMap<SessionId, LeaseType>>,
    exclusive_rpcs: HashSet<ProbeKey>,
}

#[derive(Clone)]
struct ServiceSession {
    probe: ProbeSession,
    target: u32,
    config: probex_proto::SessionConfig,
    opened: probex_proto::SessionOpened,
}

impl RuntimeService {
    pub fn new(client: RuntimeClient, policy: AgentSafetyPolicy) -> Self {
        Self::with_resolver(client, policy, Arc::new(resolve_probe_key))
    }

    pub fn with_resolver(
        client: RuntimeClient,
        policy: AgentSafetyPolicy,
        resolve_probe: ProbeResolver,
    ) -> Self {
        Self {
            client,
            state: Arc::new(Mutex::new(ServiceState {
                sessions: BTreeMap::new(),
                probes: HashMap::new(),
                epochs: HashMap::new(),
                invalidated: HashMap::new(),
                client_sessions: HashMap::new(),
                exclusive_rpcs: HashSet::new(),
            })),
            policy: Arc::new(RwLock::new(policy)),
            flash: Arc::new(Mutex::new(FlashTransactionManager::default())),
            flash_cancel: Arc::new(Mutex::new(HashMap::new())),
            capture_jobs: Arc::new(Mutex::new(HashMap::new())),
            next_capture_id: Arc::new(AtomicU64::new(1)),
            control: ControlBus::default(),
            telemetry: TelemetryBus::default(),
            approvals: ApprovalBroker::default(),
            approved_actions: Arc::new(Mutex::new(HashMap::new())),
            shutdown: Arc::new(AtomicBool::new(false)),
            resolve_probe,
        }
    }

    pub fn policy(&self) -> AgentSafetyPolicy {
        self.policy.read().unwrap().clone()
    }

    pub fn control_bus(&self) -> ControlBus {
        self.control.clone()
    }

    pub fn telemetry_bus(&self) -> TelemetryBus {
        self.telemetry.clone()
    }

    pub fn subscribe_broker_events(&self, client: ClientId) -> EventReceiver {
        self.control.subscribe(client)
    }

    pub fn subscribe_broker_events_as(
        &self,
        client: ClientId,
        role: PrincipalRole,
    ) -> EventReceiver {
        self.control.subscribe_as(client, role)
    }

    fn publish_control(&self, event: BrokerEvent) {
        for client in self.control.publish(event) {
            let service = self.clone();
            std::thread::spawn(move || service.disconnect_client(client));
        }
    }

    fn publish_to_client(&self, client: ClientId, event: BrokerEvent) -> bool {
        self.control.publish_to(client, event)
    }

    fn authorize_session_rpc(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        session_id: SessionId,
        operation: &str,
        operation_kind: Operation,
    ) -> Result<(), DaemonError> {
        let policy = self.policy.read().unwrap().clone();
        let state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get(&session_id)
            .ok_or_else(|| session_error(&state, session_id))?;
        session
            .probe
            .check_permission(client, principal, operation_kind)?;
        let synthetic = if rpc_mutates(operation) {
            IpcRequest::WriteMemory {
                session: session_id,
                addr: 0,
                len: 0,
            }
        } else {
            IpcRequest::ReadMemory {
                session: session_id,
                addr: 0,
                len: 0,
            }
        };
        policy::authorize(
            principal,
            &policy,
            &synthetic,
            &session.probe.context.flash_ranges,
        )
    }

    fn stop_capture_jobs_for_session(&self, session_id: SessionId) {
        let mut jobs = self.capture_jobs.lock().unwrap();
        for job in jobs.values_mut() {
            if job.session == session_id {
                job.stop.store(true, Ordering::Release);
            }
        }
    }

    pub fn request_approval(
        &self,
        request: ApprovalRequest,
        timeout: std::time::Duration,
    ) -> Result<(u64, ApprovalResolution), DaemonError> {
        let control = self.control.clone();
        let req_id = Arc::new(Mutex::new(None));
        let captured = req_id.clone();
        let resolution = self
            .approvals
            .request_with_notify(request, timeout, |request| {
                *captured.lock().unwrap() = Some(request.req_id);
                control.publish(BrokerEvent::ApprovalRequested {
                    request: request.clone(),
                });
            })?;
        let req_id = req_id.lock().unwrap().unwrap_or(0);
        Ok((req_id, resolution))
    }

    fn take_approved_action(&self, client: ClientId, action: &str, scope: &str) -> bool {
        let now = Instant::now();
        let mut grants = self.approved_actions.lock().unwrap();
        let Some(entries) = grants.get_mut(&client) else {
            return false;
        };
        entries.retain(|entry| entry.expires > now);
        if let Some(index) = entries
            .iter()
            .position(|entry| entry.action == action && entry.scope == scope)
        {
            entries.remove(index);
            if entries.is_empty() {
                grants.remove(&client);
            }
            true
        } else {
            false
        }
    }

    pub fn shutdown_requested(&self) -> bool {
        self.shutdown.load(Ordering::Acquire)
    }

    pub fn request_shutdown(
        &self,
        abandon: bool,
        principal: PrincipalRole,
    ) -> Result<(), DaemonError> {
        if principal != PrincipalRole::Human {
            return Err(DaemonError::PermissionDenied {
                reason: "daemon shutdown requires Human authentication".into(),
            });
        }
        let flashing = self
            .state
            .lock()
            .unwrap()
            .sessions
            .values()
            .any(|session| session.probe.state == ProbeState::Flashing);
        if flashing && !abandon {
            return Err(DaemonError::ShutdownRefused {
                reason: "a flash transaction is in flight".into(),
            });
        }
        self.shutdown.store(true, Ordering::Release);
        Ok(())
    }

    pub fn cancel_flash_transaction(&self, tx_id: u64) {
        if let Some(flag) = self.flash_cancel.lock().unwrap().get(&tx_id) {
            flag.store(true, Ordering::Release);
        }
    }

    pub fn disconnect_client(&self, client: ClientId) {
        self.flash.lock().unwrap().discard_client(client);
        self.approved_actions.lock().unwrap().remove(&client);
        {
            let mut jobs = self.capture_jobs.lock().unwrap();
            let ids: Vec<_> = jobs
                .iter()
                .filter_map(|(id, job)| (job.client == client).then_some(*id))
                .collect();
            for id in ids {
                if let Some(job) = jobs.remove(&id) {
                    job.stop.store(true, Ordering::Release);
                }
            }
        }
        self.control.unsubscribe_client(client);
        let mut state = self.state.lock().unwrap();
        let session_ids: Vec<_> = state
            .client_sessions
            .remove(&client)
            .map(|sessions| sessions.into_keys().collect())
            .unwrap_or_default();
        let mut abandoned = Vec::new();
        for session_id in session_ids {
            let released = if let Some(session) = state.sessions.get_mut(&session_id) {
                session.probe.detach_client(client);
                (session.probe.is_empty() && session.probe.state != ProbeState::Flashing)
                    .then(|| session.probe.probe.clone())
            } else {
                None
            };
            if let Some(probe) = released {
                state.probes.remove(&probe);
                state.sessions.remove(&session_id);
                state.exclusive_rpcs.insert(probe.clone());
                abandoned.push((session_id, probe));
            }
        }
        drop(state);
        for (session, probe) in abandoned {
            self.retire_abandoned(session, probe);
        }
    }

    // The last client disappeared or its USB transport was lost. Keep this probe
    // reserved until the engine exits, without holding the global service lock.
    fn retire_abandoned(&self, session: SessionId, probe: ProbeKey) {
        let _reservation = ExclusiveProbeReservation {
            state: self.state.clone(),
            probe,
        };
        self.stop_capture_jobs_for_session(session);
        if let Err(error) = self.client.clone().detach(session, true) {
            tracing::warn!(
                session = session.0,
                "abandoned session cleanup failed: {error}"
            );
        }
    }

    pub fn invalidate_probe(&self, probe: &ProbeKey) -> Vec<SessionId> {
        let mut state = self.state.lock().unwrap();
        let invalidated: Vec<_> = state
            .sessions
            .iter()
            .filter_map(|(session, entry)| (&entry.probe.probe == probe).then_some(*session))
            .collect();
        for session in &invalidated {
            state.sessions.remove(session);
            state
                .invalidated
                .insert(*session, SessionInvalidationReason::ProbeReconnected);
        }
        state.probes.remove(probe);
        state.client_sessions.retain(|_, sessions| {
            sessions.retain(|session, _| !invalidated.contains(session));
            !sessions.is_empty()
        });
        let epoch = next_epoch(&mut state.epochs, probe);
        if !invalidated.is_empty() {
            state.exclusive_rpcs.insert(probe.clone());
        }
        drop(state);
        for &session in &invalidated {
            self.retire_abandoned(session, probe.clone());
        }
        self.publish_control(BrokerEvent::ProbeDisconnected {
            probe: probe.clone(),
            epoch,
            at: unix_now_ns(),
        });
        invalidated
    }

    pub fn dispatch(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        request: &IpcRequest,
        bulk: &[u8],
    ) -> IpcResponse {
        self.dispatch_cancellable(principal, client, request, bulk, None)
    }

    pub(crate) fn dispatch_cancellable(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        request: &IpcRequest,
        bulk: &[u8],
        cancel: Option<Arc<AtomicBool>>,
    ) -> IpcResponse {
        match self.dispatch_result(principal, client, request, bulk, cancel) {
            Ok(response) => response,
            Err(error) => IpcResponse::error(error),
        }
    }

    fn dispatch_result(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        request: &IpcRequest,
        bulk: &[u8],
        cancel: Option<Arc<AtomicBool>>,
    ) -> Result<IpcResponse, DaemonError> {
        match request {
            IpcRequest::ListProbes => {
                let mut client = self.client.clone();
                match client
                    .request(&IpcRequest::ListProbes)
                    .map_err(client_error)?
                {
                    IpcResponse::Probes { probes } => Ok(IpcResponse::Probes { probes }),
                    IpcResponse::Error { error } => Err(error),
                    _ => Err(DaemonError::Other {
                        message: "in-process list_probes returned an unexpected response".into(),
                    }),
                }
            }
            IpcRequest::ListSessions => Ok(IpcResponse::Sessions {
                sessions: self.list_sessions(),
            }),
            IpcRequest::ObserveSession {
                probe_selector,
                target,
                config,
            } => {
                // Lookup and grant under the same lock. A lost owner must never
                // turn an observation into a fresh attach on another target.
                let key = (self.resolve_probe)(probe_selector)?;
                let mut state = self.state.lock().unwrap();
                let id = state.probes.get(&key).copied().ok_or_else(|| {
                    DaemonError::ResourceConflict {
                        message:
                            "No active session to observe. Open the probe with a controller first."
                                .into(),
                    }
                })?;
                self.join(
                    &mut state,
                    id,
                    client,
                    principal,
                    LeaseType::Observe,
                    (*target, config),
                )
            }
            IpcRequest::Attach {
                probe_selector,
                target,
                kind,
                lease_type,
                config,
            } => {
                if *kind == LeaseKind::Human && principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "Attach.kind cannot exceed the authenticated connection role"
                            .into(),
                    });
                }
                let policy = self.policy.read().unwrap().clone();
                policy::authorize(principal, &policy, request, &[])?;
                self.attach(
                    principal,
                    client,
                    probe_selector,
                    *target,
                    *lease_type,
                    config.clone(),
                )
            }
            IpcRequest::AttachRaw {
                probe_selector,
                transport,
                clock_hz,
                kind,
                lease_type,
            } => {
                if *kind == LeaseKind::Human && principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "Attach.kind cannot exceed the authenticated connection role"
                            .into(),
                    });
                }
                let policy = self.policy.read().unwrap().clone();
                policy::authorize(principal, &policy, request, &[])?;
                let opened = self
                    .client
                    .attach_raw(probe_selector, *transport, *clock_hz)
                    .map_err(client_error)?;
                let result = self.store_advanced(
                    principal,
                    client,
                    probe_selector,
                    opened.session,
                    SessionMode::RawTap,
                    opened.transport,
                    opened.clock_hz,
                    *lease_type,
                    serde_json::json!({
                        "session":opened.session.0,
                        "transport":opened.transport,
                        "clock_hz":opened.clock_hz,
                        "jtag_info":{
                            "major":opened.jtag_info.major,
                            "minor":opened.jtag_info.minor,
                            "max_cycles":opened.jtag_info.max_cycles,
                            "capabilities":opened.jtag_info.capabilities,
                            "jtag_freq_bitmap":opened.jtag_info.jtag_freq_bitmap,
                            "cjtag_freq_bitmap":opened.jtag_info.cjtag_freq_bitmap,
                        }
                    }),
                );
                self.rollback_advanced_on_error(opened.session, result)
            }
            IpcRequest::AttachArmSwd {
                probe_selector,
                clock_hz,
                power_up,
                kind,
                lease_type,
            } => {
                if *kind == LeaseKind::Human && principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "Attach.kind cannot exceed the authenticated connection role"
                            .into(),
                    });
                }
                let policy = self.policy.read().unwrap().clone();
                policy::authorize(principal, &policy, request, &[])?;
                let opened = self
                    .client
                    .attach_arm_swd(probe_selector, *clock_hz, *power_up)
                    .map_err(client_error)?;
                let result = self.store_advanced(
                    principal,
                    client,
                    probe_selector,
                    opened.session,
                    SessionMode::ArmSwd,
                    probex_proto::TransportType::Jtag4Wire,
                    opened.clock_hz,
                    *lease_type,
                    serde_json::json!({
                        "session":opened.session.0,
                        "clock_hz":opened.clock_hz,
                        "ack":opened.ack,
                        "dpidr":opened.dpidr,
                        "power_up":opened.power_up.map(|power| serde_json::json!({
                            "ctrl_stat":power.ctrl_stat,
                            "debug_powered":power.debug_powered,
                            "system_powered":power.system_powered,
                        })),
                    }),
                );
                self.rollback_advanced_on_error(opened.session, result)
            }
            IpcRequest::AttachArmJtag {
                probe_selector,
                clock_hz,
                bypass_ir_bits,
                power_up,
                kind,
                lease_type,
            } => {
                if *kind == LeaseKind::Human && principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "Attach.kind cannot exceed the authenticated connection role"
                            .into(),
                    });
                }
                let policy = self.policy.read().unwrap().clone();
                policy::authorize(principal, &policy, request, &[])?;
                let opened = self
                    .client
                    .attach_arm_jtag(probe_selector, *clock_hz, *bypass_ir_bits, *power_up)
                    .map_err(client_error)?;
                let result = self.store_advanced(
                    principal,
                    client,
                    probe_selector,
                    opened.session,
                    SessionMode::ArmJtag,
                    probex_proto::TransportType::Jtag4Wire,
                    opened.clock_hz,
                    *lease_type,
                    serde_json::json!({
                        "session":opened.session.0,
                        "clock_hz":opened.clock_hz,
                        "bypass_ir_bits":opened.bypass_ir_bits,
                        "idcode":opened.idcode,
                        "power_up":opened.power_up.map(|power| serde_json::json!({
                            "ctrl_stat":power.ctrl_stat,
                            "debug_powered":power.debug_powered,
                            "system_powered":power.system_powered,
                        })),
                    }),
                );
                self.rollback_advanced_on_error(opened.session, result)
            }
            IpcRequest::Detach { session, force } => self.detach(client, *session, *force),
            IpcRequest::RequestLease {
                session,
                lease_type,
                kind,
            } => {
                if *kind == LeaseKind::Human && principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "lease kind cannot exceed the authenticated connection role".into(),
                    });
                }
                policy::authorize(principal, &self.policy.read().unwrap(), request, &[])?;
                self.request_lease(client, principal, *session, *lease_type)
            }
            IpcRequest::ReleaseLease {
                session,
                lease_type,
            } => self.release_session(client, *session, false, Some(*lease_type)),
            IpcRequest::RenewLease { .. } => Ok(IpcResponse::Ok),
            IpcRequest::LeaseStatus { session } => self.lease_status(*session),
            IpcRequest::ProbeStatusQuery {
                probe_selector,
                session,
            } => {
                let status = if let Some(session_id) = session {
                    let state = self.state.lock().unwrap();
                    let entry = state
                        .sessions
                        .get(session_id)
                        .ok_or_else(|| session_error(&state, *session_id))?;
                    entry
                        .probe
                        .check_permission(client, principal, Operation::ProbeStatus)?;
                    drop(state);
                    self.client.session_probe_status(*session_id)
                } else {
                    self.client.probe_status(probe_selector)
                }
                .map_err(client_error)?;
                Ok(IpcResponse::Json {
                    value: serde_json::to_value(status).unwrap_or_default(),
                })
            }
            IpcRequest::GetSessionContext { session } => self.get_context(*session),
            IpcRequest::PatchSessionContext { session, context } => {
                self.patch_context(client, principal, *session, context.clone())?;
                Ok(IpcResponse::Ok)
            }
            IpcRequest::ClearFlashDirty {
                session,
                acknowledge_inconsistent_flash,
            } => {
                self.clear_flash_dirty(
                    client,
                    principal,
                    *session,
                    *acknowledge_inconsistent_flash,
                )?;
                Ok(IpcResponse::Ok)
            }
            IpcRequest::BeginFlashUpload {
                session,
                plan,
                total_bytes,
                sha256,
            } => self.begin_flash(
                client,
                principal,
                *session,
                plan.clone(),
                *total_bytes,
                sha256,
            ),
            IpcRequest::UploadFlashChunk {
                tx_id,
                segment_idx,
                offset,
                len,
            } => {
                let received = self.flash.lock().unwrap().upload(
                    client,
                    *tx_id,
                    *segment_idx,
                    *offset,
                    bulk,
                )?;
                if bulk.len() != *len as usize {
                    return Err(DaemonError::InvalidArgument {
                        message: "upload length disagrees with its binary payload".into(),
                    });
                }
                Ok(IpcResponse::FlashUploadAccepted {
                    tx_id: *tx_id,
                    received_bytes: received,
                })
            }
            IpcRequest::CommitFlashTransaction { tx_id } => {
                self.commit_flash(client, principal, *tx_id, cancel.unwrap_or_default())
            }
            IpcRequest::SubmitApprovalDecision { req_id, decision } => {
                if principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "approval decisions require Human authentication".into(),
                    });
                }
                let resolution = self.approvals.resolve(*req_id, decision.clone())?;
                Ok(IpcResponse::ApprovalResolved {
                    req_id: *req_id,
                    resolution,
                })
            }
            IpcRequest::RequestApproval { target, timeout_ms } => {
                if principal != PrincipalRole::Agent {
                    return Err(DaemonError::PermissionDenied {
                        reason: "foreground approval is only required for Agent connections".into(),
                    });
                }
                let policy = self.policy.read().unwrap().clone();
                match target {
                    probex_proto::ApprovalTarget::SetElectrical { probe, millivolts } => {
                        if policy.read_only {
                            return Err(DaemonError::PolicyDenied {
                                code: "agent_read_only".into(),
                                reason: "read-only Agents cannot request power control".into(),
                            });
                        }
                        if *millivolts > policy.max_voltage_mv {
                            return Err(DaemonError::PolicyDenied {
                                code: "voltage_limit".into(),
                                reason: format!(
                                    "requested voltage {millivolts} mV exceeds max_voltage_mv={}",
                                    policy.max_voltage_mv
                                ),
                            });
                        }
                        (self.resolve_probe)(probe)?;
                    }
                    probex_proto::ApprovalTarget::EnterBootloader { probe, destination } => {
                        if policy.read_only {
                            return Err(DaemonError::PolicyDenied {
                                code: "agent_read_only".into(),
                                reason: "read-only Agents cannot request bootloader entry".into(),
                            });
                        }
                        if !matches!(destination, 1 | 2) {
                            return Err(DaemonError::InvalidArgument {
                                message: "bootloader destination must be 1 (ISP) or 2 (UF2)".into(),
                            });
                        }
                        (self.resolve_probe)(probe)?;
                    }
                    probex_proto::ApprovalTarget::EraseChip { session } => {
                        if policy.read_only {
                            return Err(DaemonError::PolicyDenied {
                                code: "agent_read_only".into(),
                                reason: "read-only Agents cannot request chip erase".into(),
                            });
                        }
                        let state = self.state.lock().unwrap();
                        let entry = state
                            .sessions
                            .get(session)
                            .ok_or_else(|| session_error(&state, *session))?;
                        entry
                            .probe
                            .check_permission(client, principal, Operation::HaltOrFlash)?;
                    }
                }
                if self.control.human_subscriber_count() == 0 {
                    return Err(DaemonError::PolicyDenied {
                        code: "no_foreground_approver".into(),
                        reason: format!("{} has no foreground approver", target.tool()),
                    });
                }
                let timeout = Duration::from_millis((*timeout_ms).clamp(1, 30_000));
                let request = target.approval_request(timeout.as_millis() as u64);
                let (req_id, resolution) = self.request_approval(request, timeout)?;
                if resolution == ApprovalResolution::Allowed {
                    let (action, scope) = target.authorization();
                    self.approved_actions
                        .lock()
                        .unwrap()
                        .entry(client)
                        .or_default()
                        .push(ApprovedAction {
                            action: action.into(),
                            scope,
                            expires: Instant::now() + Duration::from_secs(60),
                        });
                }
                Ok(IpcResponse::ApprovalResolved { req_id, resolution })
            }
            IpcRequest::OverrideAgentPolicy { policy } => {
                if principal != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "Agent policy changes require Human authentication".into(),
                    });
                }
                *self.policy.write().unwrap() = policy.clone();
                Ok(IpcResponse::AgentPolicy {
                    policy: policy.clone(),
                })
            }
            IpcRequest::PreemptControl {
                session,
                target_client,
            } => self.preempt_control(client, principal, *session, *target_client),
            IpcRequest::ShutdownDaemon { abandon } | IpcRequest::Shutdown { abandon } => {
                self.request_shutdown(*abandon, principal)?;
                Ok(IpcResponse::Ok)
            }
            IpcRequest::ReportAgentActivity {
                op_id,
                agent_name,
                tool,
                summary,
                phase,
            } => {
                self.publish_control(BrokerEvent::AgentActivity {
                    op_id: *op_id,
                    agent_name: agent_name.clone(),
                    tool: tool.clone(),
                    summary: summary.clone(),
                    phase: phase.clone(),
                });
                Ok(IpcResponse::Ok)
            }
            IpcRequest::PublishView {
                view_id,
                layout,
                signals,
                samples,
            } => {
                self.publish_control(BrokerEvent::ViewCreated {
                    view_id: *view_id,
                    layout: layout.clone(),
                    signals: signals.clone(),
                });
                self.telemetry.publish(TelemetryBatch {
                    view_id: *view_id,
                    samples: samples.clone(),
                });
                Ok(IpcResponse::Ok)
            }
            IpcRequest::SubscribeBrokerEvents => Ok(IpcResponse::BrokerEventsSubscribed),
            IpcRequest::RequestHumanElevation { .. } => {
                Ok(IpcResponse::HumanElevationRequested { req_id: 1 })
            }
            IpcRequest::SetElectrical {
                probe_selector,
                millivolts,
            } => {
                let mut policy = self.policy.read().unwrap().clone();
                if principal == PrincipalRole::Agent
                    && !policy.read_only
                    && !policy.allow_power_control
                    && *millivolts <= policy.max_voltage_mv
                    && {
                        let (action, scope) = probex_proto::ApprovalTarget::SetElectrical {
                            probe: probe_selector.clone(),
                            millivolts: *millivolts,
                        }
                        .authorization();
                        self.take_approved_action(client, action, &scope)
                    }
                {
                    policy.allow_power_control = true;
                }
                policy::authorize(principal, &policy, request, &[])?;
                self.forward_request(principal, client, request, bulk)
            }
            IpcRequest::DaemonRpc { operation, payload } => {
                self.dispatch_daemon_rpc(client, principal, operation, payload.clone())
            }
            _ => self.forward_request(principal, client, request, bulk),
        }
    }

    fn join(
        &self,
        state: &mut ServiceState,
        session_id: SessionId,
        client: ClientId,
        principal: PrincipalRole,
        lease_type: LeaseType,
        requested: (u32, &probex_proto::SessionConfig),
    ) -> Result<IpcResponse, DaemonError> {
        let (target, config) = requested;
        let (grant, opened) = {
            let session = state
                .sessions
                .get_mut(&session_id)
                .expect("probe index points at a session");
            if session.probe.mode != SessionMode::Riscv
                || !compatible(&session.config, config, session.target, target)
            {
                return Err(DaemonError::ResourceConflict {
                    message: "probe already has an incompatible active session".into(),
                });
            }
            if lease_type == LeaseType::Observe
                && session
                    .probe
                    .control_holder
                    .as_ref()
                    .is_some_and(|h| h.client == client)
            {
                return Err(DaemonError::ResourceConflict {
                    message: "This connection already controls the session".into(),
                });
            }
            let grant =
                session
                    .probe
                    .attach_client(client, principal, lease_type, unix_now_ns())?;
            (grant, session.opened)
        };
        if let LeaseGrant::PreemptedAgent { previous } = grant {
            self.publish_control(BrokerEvent::LeasePreempted {
                session: session_id,
                holder: previous,
                by: client,
                at: unix_now_ns(),
            });
        }
        state
            .client_sessions
            .entry(client)
            .or_default()
            .insert(session_id, lease_type);
        Ok(IpcResponse::Opened { opened })
    }

    fn attach(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        selector: &str,
        target: u32,
        lease_type: LeaseType,
        config: probex_proto::SessionConfig,
    ) -> Result<IpcResponse, DaemonError> {
        let probe_key = (self.resolve_probe)(selector)?;
        let mut state = self.state.lock().unwrap();
        if state.exclusive_rpcs.contains(&probe_key) {
            return Err(DaemonError::ResourceConflict {
                message: "probe is reserved by an exclusive probe-level operation".into(),
            });
        }
        if let Some(session_id) = state.probes.get(&probe_key).copied() {
            return self.join(
                &mut state,
                session_id,
                client,
                principal,
                lease_type,
                (target, &config),
            );
        }
        let epoch = next_epoch(&mut state.epochs, &probe_key);
        let mut runtime = self.client.clone();
        let response = runtime
            .request(&IpcRequest::Attach {
                probe_selector: selector.to_string(),
                target,
                kind: principal.lease_kind().unwrap_or(LeaseKind::Agent),
                lease_type,
                config: config.clone(),
            })
            .map_err(client_error)?;
        let opened = match response {
            IpcResponse::Opened { opened } => opened,
            IpcResponse::Error { error } => return Err(error),
            other => {
                return Err(DaemonError::Other {
                    message: format!("attach returned unexpected {other:?}"),
                })
            }
        };
        let mut probe = ProbeSession::new(
            opened.session,
            probe_key.clone(),
            epoch,
            SessionMode::Riscv,
            opened.transport,
            opened.clock_hz,
        );
        probe.attach_client(client, principal, lease_type, unix_now_ns())?;
        state.probes.insert(probe_key, opened.session);
        state.sessions.insert(
            opened.session,
            ServiceSession {
                probe,
                target,
                config: probex_proto::SessionConfig {
                    clock_hz: opened.clock_hz,
                    wch_target: opened.wch.and_then(|w| w.target).or(config.wch_target),
                    ..config
                },
                opened,
            },
        );
        state
            .client_sessions
            .entry(client)
            .or_default()
            .insert(opened.session, lease_type);
        drop(state);
        // Subscribe once per physical engine. A join must not start another
        // target poller or route a stop to clients of another probe.
        let session = opened.session;
        if let Ok(events) = runtime.subscribe_events(session) {
            let members = Arc::downgrade(&self.state);
            let bus = self.control.clone();
            std::thread::spawn(move || {
                while let Ok(payload) = events.recv() {
                    let Some(state) = members.upgrade() else {
                        break;
                    };
                    let state = state.lock().unwrap();
                    if !state.sessions.contains_key(&session) {
                        break;
                    }
                    for (&client, leases) in &state.client_sessions {
                        if leases.contains_key(&session) {
                            bus.publish_to(
                                client,
                                BrokerEvent::SessionEvent {
                                    session,
                                    payload: payload.clone(),
                                },
                            );
                        }
                    }
                }
            });
        }
        Ok(IpcResponse::Opened { opened })
    }

    fn detach(
        &self,
        client: ClientId,
        session_id: SessionId,
        force: bool,
    ) -> Result<IpcResponse, DaemonError> {
        self.release_session(client, session_id, force, None)
    }

    fn release_session(
        &self,
        client: ClientId,
        session_id: SessionId,
        force: bool,
        lease: Option<LeaseType>,
    ) -> Result<IpcResponse, DaemonError> {
        let mut state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get_mut(&session_id)
            .ok_or(DaemonError::SessionNotFound {
                session: session_id.0,
            })?;
        if !session.probe.is_member(client) {
            return Err(DaemonError::PermissionDenied {
                reason: "client does not own a lease on this session".into(),
            });
        }
        let mut remaining = session.probe.clone();
        match lease {
            None => remaining.detach_client(client),
            Some(LeaseType::Control) => remaining.release_control(client),
            Some(LeaseType::Observe) => {
                remaining.observers.remove(&client);
            }
        }
        if force && !remaining.is_empty() && !session.probe.is_control_holder(client) {
            return Err(DaemonError::PermissionDenied {
                reason: "only the control holder may force other clients off a session".into(),
            });
        }
        if !force && !remaining.is_empty() {
            // Dropping one lease must not stop a peer's capture or its engine.
            session.probe = remaining;
            let controls = session.probe.is_control_holder(client);
            let member = session.probe.is_member(client);
            if !controls {
                for job in self.capture_jobs.lock().unwrap().values() {
                    if job.session == session_id && job.client == client {
                        job.stop.store(true, Ordering::Release);
                    }
                }
            }
            if let Some(leases) = state.client_sessions.get_mut(&client) {
                if member {
                    leases.insert(
                        session_id,
                        if controls {
                            LeaseType::Control
                        } else {
                            LeaseType::Observe
                        },
                    );
                } else {
                    leases.remove(&session_id);
                }
                if leases.is_empty() {
                    state.client_sessions.remove(&client);
                }
            }
            return Ok(IpcResponse::Ok);
        }
        if session.probe.state == ProbeState::Flashing {
            return Err(DaemonError::Busy {
                operation: "flash transaction".into(),
            });
        }
        // Reserve just this probe while the engine restores target state. Ordinary
        // last-lease detach is retryable. It is not an instruction to abandon state.
        let probe = session.probe.probe.clone();
        let entry = state.sessions.remove(&session_id).unwrap();
        state.probes.remove(&probe);
        state.exclusive_rpcs.insert(probe.clone());
        drop(state);
        self.stop_capture_jobs_for_session(session_id);
        let result = self.client.clone().detach(session_id, force);
        let mut state = self.state.lock().unwrap();
        state.exclusive_rpcs.remove(&probe);
        // A dead engine has already been retired by the direct backend. Do not
        // publish a stale session that would block the next attach.
        let retired = matches!(
            &result,
            Ok(())
                | Err(ClientError::Daemon(
                    DaemonError::ChannelClosed | DaemonError::SessionNotFound { .. }
                ))
        );
        if !force && !retired {
            state.probes.insert(probe, session_id);
            state.sessions.insert(session_id, entry);
        } else {
            state.client_sessions.retain(|_, leases| {
                leases.remove(&session_id);
                !leases.is_empty()
            });
        }
        result.map(|()| IpcResponse::Ok).map_err(client_error)
    }

    fn rollback_advanced_on_error(
        &self,
        session: SessionId,
        result: Result<IpcResponse, DaemonError>,
    ) -> Result<IpcResponse, DaemonError> {
        if result.is_err() {
            let mut runtime = self.client.clone();
            if let Err(error) = runtime.request(&IpcRequest::Detach {
                session,
                force: true,
            }) {
                tracing::warn!(
                    session = session.0,
                    "failed to release provisional advanced session: {error}"
                );
            }
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn store_advanced(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        selector: &str,
        session_id: SessionId,
        mode: SessionMode,
        transport: probex_proto::TransportType,
        clock_hz: u32,
        lease_type: LeaseType,
        value: serde_json::Value,
    ) -> Result<IpcResponse, DaemonError> {
        let probe_key = (self.resolve_probe)(selector)?;
        let mut state = self.state.lock().unwrap();
        if state.exclusive_rpcs.contains(&probe_key) {
            return Err(DaemonError::ResourceConflict {
                message: "probe is reserved by an exclusive probe-level operation".into(),
            });
        }
        if state.probes.contains_key(&probe_key) {
            return Err(DaemonError::ResourceConflict {
                message: "probe already has an active session".into(),
            });
        }
        let epoch = next_epoch(&mut state.epochs, &probe_key);
        let mut probe = ProbeSession::new(
            session_id,
            probe_key.clone(),
            epoch,
            mode,
            transport,
            clock_hz,
        );
        probe.attach_client(client, principal, lease_type, unix_now_ns())?;
        let opened = probex_proto::SessionOpened {
            wch: None,
            session: session_id,
            transport,
            clock_hz,
        };
        state.probes.insert(probe_key, session_id);
        state.sessions.insert(
            session_id,
            ServiceSession {
                probe,
                target: 0,
                config: probex_proto::SessionConfig::default(),
                opened,
            },
        );
        state
            .client_sessions
            .entry(client)
            .or_default()
            .insert(session_id, lease_type);
        Ok(IpcResponse::Json { value })
    }

    fn request_lease(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        session_id: SessionId,
        lease_type: LeaseType,
    ) -> Result<IpcResponse, DaemonError> {
        let mut state = self.state.lock().unwrap();
        if !state.sessions.contains_key(&session_id) {
            return Err(session_error(&state, session_id));
        }
        let session = state
            .sessions
            .get_mut(&session_id)
            .expect("session checked above");
        let grant = session
            .probe
            .attach_client(client, principal, lease_type, unix_now_ns())?;
        state
            .client_sessions
            .entry(client)
            .or_default()
            .insert(session_id, lease_type);
        let result = match grant {
            LeaseGrant::PreemptedAgent { previous } => LeaseGrantResult::Preempted {
                previous_holder: format!("client:{}", previous.0),
            },
            _ => LeaseGrantResult::Granted,
        };
        Ok(IpcResponse::LeaseGranted { result })
    }

    fn list_sessions(&self) -> Vec<probex_proto::SessionSummary> {
        let state = self.state.lock().unwrap();
        state
            .sessions
            .iter()
            .map(|(session, entry)| probex_proto::SessionSummary {
                session: *session,
                probe: entry.probe.probe.clone(),
                target: entry.target,
                transport: entry.opened.transport,
                clock_hz: entry.opened.clock_hz,
                control_holder: entry.probe.control_holder.map(|holder| holder.client),
                observer_count: entry.probe.observers.len() as u32,
            })
            .collect()
    }

    fn lease_status(&self, session_id: SessionId) -> Result<IpcResponse, DaemonError> {
        let state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get(&session_id)
            .ok_or_else(|| session_error(&state, session_id))?;
        Ok(IpcResponse::LeaseStatus {
            holder: session.probe.control_holder.map(|holder| LeaseHolder {
                kind: holder.kind,
                client: format!("client:{}", holder.client.0),
                since: holder.since,
            }),
            observations: session.probe.observers.len() as u32,
        })
    }

    fn get_context(&self, session_id: SessionId) -> Result<IpcResponse, DaemonError> {
        let state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get(&session_id)
            .ok_or(DaemonError::SessionNotFound {
                session: session_id.0,
            })?;
        Ok(IpcResponse::SessionContext {
            context: session.probe.context.clone(),
        })
    }

    fn patch_context(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        session_id: SessionId,
        context: SessionContext,
    ) -> Result<(), DaemonError> {
        let mut state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get_mut(&session_id)
            .ok_or(DaemonError::SessionNotFound {
                session: session_id.0,
            })?;
        if principal != PrincipalRole::Human {
            session
                .probe
                .check_permission(client, principal, Operation::ControlWrite)?;
        }
        let merged = merge_session_context(&session.probe.context, &context);
        if principal == PrincipalRole::Agent {
            let policy = self.policy.read().unwrap().clone();
            validate_agent_context_paths(&policy, &merged)?;
        }
        if principal != PrincipalRole::Human
            && merged.flash_ranges != session.probe.context.flash_ranges
        {
            return Err(DaemonError::PolicyDenied {
                code: "profile_flash_ranges_human_only".into(),
                reason: "only an authenticated Human may bind or change target flash ranges".into(),
            });
        }
        session.probe.context = merged;
        Ok(())
    }

    fn clear_flash_dirty(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        session_id: SessionId,
        acknowledge: bool,
    ) -> Result<(), DaemonError> {
        if !acknowledge {
            return Err(DaemonError::InvalidArgument {
                message: "ClearFlashDirty requires acknowledge_inconsistent_flash=true".into(),
            });
        }
        let mut state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get_mut(&session_id)
            .ok_or(DaemonError::SessionNotFound {
                session: session_id.0,
            })?;
        session
            .probe
            .check_permission(client, principal, Operation::ClearFlashDirty)?;
        session.probe.mark_clean();
        Ok(())
    }

    fn begin_flash(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        session_id: SessionId,
        plan: FlashPlan,
        total_bytes: u64,
        sha256: &str,
    ) -> Result<IpcResponse, DaemonError> {
        let state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get(&session_id)
            .ok_or(DaemonError::SessionNotFound {
                session: session_id.0,
            })?;
        session
            .probe
            .check_permission(client, principal, Operation::HaltOrFlash)?;
        let profile_ranges = session.probe.context.flash_ranges.clone();
        if principal == PrincipalRole::Agent && profile_ranges.is_empty() {
            return Err(DaemonError::PolicyDenied {
                code: "target_profile_unbound".into(),
                reason: "Agent flash requires the bound target profile flash ranges".into(),
            });
        }
        let policy = self.policy.read().unwrap().clone();
        let request = IpcRequest::BeginFlashUpload {
            session: session_id,
            plan: plan.clone(),
            total_bytes,
            sha256: sha256.into(),
        };
        policy::authorize(principal, &policy, &request, &profile_ranges)?;
        let probe = session.probe.probe.clone();
        drop(state);
        let receipt = self.flash.lock().unwrap().begin(
            client,
            session_id,
            probe,
            plan,
            total_bytes,
            sha256.to_string(),
        )?;
        Ok(IpcResponse::FlashUploadStarted {
            tx_id: receipt.tx_id,
            max_chunk_bytes: receipt.max_chunk_bytes,
            max_image_bytes: receipt.max_image_bytes,
        })
    }

    fn commit_flash(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        tx_id: u64,
        cancel: Arc<AtomicBool>,
    ) -> Result<IpcResponse, DaemonError> {
        if cancel.load(Ordering::Acquire) {
            let uploaded_bytes = self.flash.lock().unwrap().cancel(client, tx_id)?;
            return Ok(IpcResponse::FlashOutcome {
                outcome: FlashOutcome::CancelledBeforeCommit {
                    tx_id,
                    uploaded_bytes,
                },
            });
        }
        let committed = self.flash.lock().unwrap().commit(client, tx_id)?;
        self.flash_cancel
            .lock()
            .unwrap()
            .insert(tx_id, cancel.clone());
        let result = self.execute_flash(principal, client, committed, &cancel);
        self.flash_cancel.lock().unwrap().remove(&tx_id);
        result
    }

    fn execute_flash(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        committed: crate::engine::CommittedFlashTransaction,
        cancel: &Arc<AtomicBool>,
    ) -> Result<IpcResponse, DaemonError> {
        #[cfg(not(feature = "cortex-flash"))]
        if matches!(
            committed.plan,
            FlashPlan::CortexRegions { .. }
                | FlashPlan::CortexFlm { .. }
                | FlashPlan::CortexLoader { .. }
                | FlashPlan::CortexDfpSequence { .. }
                | FlashPlan::CortexSequence { .. }
        ) {
            return Ok(IpcResponse::FlashOutcome {
                outcome: FlashOutcome::Failed {
                    tx_id: committed.tx_id,
                    reason: "Cortex-M flashing requires the cortex-flash feature".into(),
                    target_dirty: false,
                },
            });
        }
        let segment_ranges: Vec<AddressRange> = committed.plan.ranges().unwrap_or_default();
        {
            let mut state = self.state.lock().unwrap();
            let session =
                state
                    .sessions
                    .get_mut(&committed.session)
                    .ok_or(DaemonError::SessionNotFound {
                        session: committed.session.0,
                    })?;
            session
                .probe
                .check_permission(client, principal, Operation::HaltOrFlash)?;
            session.probe.state = ProbeState::Flashing;
        }

        let total = committed.plan.total_bytes().unwrap_or(0);
        let mut done = 0u64;
        let mut programmed = Vec::new();
        let mut failure = None;
        match &committed.plan {
            FlashPlan::RiscvXpi { .. } | FlashPlan::RiscvCodeFlash { .. } => {
                for (segment, bytes) in committed.plan.segments().iter().zip(&committed.segments) {
                    if cancel.load(Ordering::Acquire) {
                        failure = Some(DaemonError::Other {
                            message: "flash cancelled at a segment boundary".into(),
                        });
                        break;
                    }
                    self.publish_control(BrokerEvent::FlashProgress {
                        session: committed.session,
                        stage: "program".into(),
                        done,
                        total,
                    });
                    let response = self
                        .client
                        .clone()
                        .request_with_bulk(
                            &IpcRequest::Flash {
                                session: committed.session,
                                image_len: bytes.len() as u32,
                                base_addr: segment.address,
                                verify: true,
                                erase: segment.erase,
                                progress: false,
                            },
                            bytes,
                        )
                        .unwrap_or_else(|error| IpcResponse::error(client_error(error)));
                    if let Err(error) = check_segment_result(
                        response,
                        bytes.len(),
                        matches!(&committed.plan, FlashPlan::RiscvXpi { .. }),
                    ) {
                        failure = Some(error);
                        break;
                    }
                    done = done.saturating_add(bytes.len() as u64);
                    if let Some(range) = segment.range() {
                        programmed.push(range);
                    }
                }
            }
            FlashPlan::CortexRegions { .. }
            | FlashPlan::CortexFlm { .. }
            | FlashPlan::CortexLoader { .. }
            | FlashPlan::CortexDfpSequence { .. }
            | FlashPlan::CortexSequence { .. } => {
                #[cfg(feature = "cortex-flash")]
                {
                    self.publish_control(BrokerEvent::FlashProgress {
                        session: committed.session,
                        stage: "cortex-program".into(),
                        done: 0,
                        total,
                    });
                    match self.client.execute_cortex_plan(
                        committed.session,
                        committed.plan.clone(),
                        committed.segments.clone(),
                        cancel.clone(),
                    ) {
                        Ok(()) => {
                            done = total;
                            programmed = segment_ranges.clone();
                        }
                        Err(error) => failure = Some(client_error(error)),
                    }
                }
            }
        }

        let mut state = self.state.lock().unwrap();
        let (outcome, release) =
            {
                let session = state.sessions.get_mut(&committed.session).ok_or(
                    DaemonError::SessionNotFound {
                        session: committed.session.0,
                    },
                )?;
                session.probe.state = ProbeState::DebugSession;
                let outcome = if let Some(error) = failure {
                    session.probe.mark_aborted_dirty(
                        segment_ranges.clone(),
                        programmed.clone(),
                        error.to_string(),
                    );
                    FlashOutcome::AbortedDirty {
                        tx_id: committed.tx_id,
                        erased_ranges: segment_ranges,
                        programmed_ranges: programmed,
                        reason: error.to_string(),
                    }
                } else {
                    session.probe.mark_clean();
                    FlashOutcome::Completed {
                        tx_id: committed.tx_id,
                        verified: true,
                        programmed_ranges: programmed,
                        bytes_written: done,
                    }
                };
                if session.probe.is_empty() {
                    (outcome, Some(session.probe.probe.clone()))
                } else {
                    (outcome, None)
                }
            };
        if let Some(probe) = &release {
            state.probes.remove(probe);
            state.sessions.remove(&committed.session);
            state.exclusive_rpcs.insert(probe.clone());
        }
        drop(state);
        if let Some(probe) = release {
            self.retire_abandoned(committed.session, probe);
        }
        if let FlashOutcome::Completed { verified, .. } = outcome {
            self.publish_control(BrokerEvent::FlashCompleted {
                session: committed.session,
                tx_id: committed.tx_id,
                verified,
            });
        }
        Ok(IpcResponse::FlashOutcome { outcome })
    }

    fn preempt_control(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        session_id: SessionId,
        target_client: Option<ClientId>,
    ) -> Result<IpcResponse, DaemonError> {
        if principal != PrincipalRole::Human {
            return Err(DaemonError::PreemptionDenied {
                reason: "only an authenticated Human may preempt control".into(),
            });
        }
        self.stop_capture_jobs_for_session(session_id);
        let mut state = self.state.lock().unwrap();
        let session = state
            .sessions
            .get_mut(&session_id)
            .ok_or(DaemonError::SessionNotFound {
                session: session_id.0,
            })?;
        let previous = session.probe.control_holder;
        if let Some(target) = target_client {
            if previous.is_some_and(|holder| holder.client != target) {
                return Err(DaemonError::PreemptionDenied {
                    reason: "control holder does not match target_client".into(),
                });
            }
        }
        session.probe.attach_client(
            client,
            PrincipalRole::Human,
            LeaseType::Control,
            unix_now_ns(),
        )?;
        drop(state);
        self.stop_capture_jobs_for_session(session_id);
        if let Some(previous) = previous {
            self.publish_control(BrokerEvent::LeasePreempted {
                session: session_id,
                holder: previous.client,
                by: client,
                at: unix_now_ns(),
            });
        }
        Ok(IpcResponse::LeaseGranted {
            result: LeaseGrantResult::Granted,
        })
    }

    fn reserve_exclusive_probe(
        &self,
        operation: &str,
        probe: &ProbeKey,
    ) -> Result<ExclusiveProbeReservation, DaemonError> {
        let mut state = self.state.lock().unwrap();
        if let Some(active_session) = state.probes.get(probe).copied() {
            let session = state
                .sessions
                .get(&active_session)
                .ok_or_else(|| session_error(&state, active_session))?;
            if matches!(
                session.probe.state,
                ProbeState::Flashing | ProbeState::PacedCaptureStrict
            ) {
                return Err(DaemonError::Busy {
                    operation: format!("{operation} while probe is {:?}", session.probe.state),
                });
            }
            if matches!(operation, "set_electrical_preset" | "enter_bootloader") {
                return Err(DaemonError::Busy {
                    operation: format!("{operation} while another client owns the probe"),
                });
            }
            return Err(DaemonError::ResourceConflict {
                message: format!(
                    "{operation} requires exclusive probe access; session {} is active",
                    active_session.0
                ),
            });
        }
        if !state.exclusive_rpcs.insert(probe.clone()) {
            return Err(DaemonError::ResourceConflict {
                message: format!("{operation} is already running on this probe"),
            });
        }
        drop(state);
        Ok(ExclusiveProbeReservation {
            state: self.state.clone(),
            probe: probe.clone(),
        })
    }

    fn dispatch_daemon_rpc(
        &self,
        client: ClientId,
        principal: PrincipalRole,
        operation: &str,
        payload: serde_json::Value,
    ) -> Result<IpcResponse, DaemonError> {
        let operation_kind =
            rpc_operation(operation).ok_or_else(|| DaemonError::InvalidArgument {
                message: format!("unsupported daemon RPC operation {operation}"),
            })?;
        let mut policy = self.policy.read().unwrap().clone();
        match operation {
            "set_electrical_preset" => {
                let preset: probex_core::VoltagePreset =
                    serde_json::from_value(payload.get("preset").cloned().ok_or_else(|| {
                        DaemonError::InvalidArgument {
                            message: "set_electrical_preset is missing preset".into(),
                        }
                    })?)
                    .map_err(|error| DaemonError::InvalidArgument {
                        message: format!("invalid electrical preset: {error}"),
                    })?;
                let millivolts = match preset {
                    probex_core::VoltagePreset::V3_3 => 3300,
                    probex_core::VoltagePreset::V1_8 => 1800,
                    probex_core::VoltagePreset::V5_0 => 5000,
                    probex_core::VoltagePreset::V1_2 => 1200,
                    probex_core::VoltagePreset::V2_5 => 2500,
                    probex_core::VoltagePreset::Auto => 0,
                };
                if principal == PrincipalRole::Agent
                    && !policy.read_only
                    && !policy.allow_power_control
                    && millivolts <= policy.max_voltage_mv
                {
                    let probe = payload
                        .get("probe")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default();
                    let (action, scope) = probex_proto::ApprovalTarget::SetElectrical {
                        probe: probe.into(),
                        millivolts,
                    }
                    .authorization();
                    if self.take_approved_action(client, action, &scope) {
                        policy.allow_power_control = true;
                    }
                }
                policy::authorize(
                    principal,
                    &policy,
                    &IpcRequest::SetElectrical {
                        probe_selector: payload
                            .get("probe")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or_default()
                            .into(),
                        millivolts,
                    },
                    &[],
                )?;
            }
            "enter_bootloader" => {
                if principal == PrincipalRole::Agent
                    && !policy.read_only
                    && !policy.allow_bootloader
                {
                    let probe = payload
                        .get("probe")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default();
                    let destination = payload
                        .get("destination")
                        .and_then(serde_json::Value::as_u64)
                        .unwrap_or(1);
                    let destination = u8::try_from(destination)
                        .ok()
                        .filter(|destination| matches!(destination, 1 | 2))
                        .ok_or_else(|| DaemonError::InvalidArgument {
                            message: "bootloader destination must be 1 (ISP) or 2 (UF2)".into(),
                        })?;
                    let (action, scope) = probex_proto::ApprovalTarget::EnterBootloader {
                        probe: probe.into(),
                        destination,
                    }
                    .authorization();
                    if self.take_approved_action(client, action, &scope) {
                        policy.allow_bootloader = true;
                    }
                }
                policy::authorize(
                    principal,
                    &policy,
                    &IpcRequest::EnterBootloader {
                        session: SessionId(0),
                    },
                    &[],
                )?;
            }
            "arm_capture_start" => {
                let args: CaptureStartArgs = serde_json::from_value(payload).map_err(|error| {
                    DaemonError::InvalidArgument {
                        message: format!("invalid arm_capture_start payload: {error}"),
                    }
                })?;
                self.authorize_session_rpc(
                    client,
                    principal,
                    args.session,
                    operation,
                    operation_kind,
                )?;
                let capture_id = self.next_capture_id.fetch_add(1, Ordering::Relaxed);
                let stop = Arc::new(AtomicBool::new(false));
                let worker_stop = stop.clone();
                {
                    let mut jobs = self.capture_jobs.lock().unwrap();
                    if jobs
                        .values()
                        .any(|job| job.session == args.session && !job.stop.load(Ordering::Acquire))
                    {
                        return Err(DaemonError::Busy {
                            operation: "ARM continuous capture is already active for this session"
                                .into(),
                        });
                    }
                    jobs.insert(
                        capture_id,
                        CaptureJob {
                            client,
                            session: args.session,
                            stop,
                        },
                    );
                }
                let service = self.clone();
                let runtime = self.client.clone();
                let event_error = Arc::new(Mutex::new(None));
                let worker_event_error = event_error.clone();
                let spawned = std::thread::Builder::new()
                    .name(format!("probexd-arm-capture-{capture_id}"))
                    .spawn(move || {
                        let emitter = service.clone();
                        let result = runtime.arm_continuous_capture(
                            args.session,
                            args.clock_hz,
                            args.ap,
                            probex_core::ArmPeriodicRegion {
                                address: args.address,
                                bytes: args.bytes.unwrap_or(4),
                            },
                            args.period_us,
                            args.rtt,
                            worker_stop,
                            move |event| {
                                let event = match serde_json::to_value(&event) {
                                    Ok(event) => event,
                                    Err(error) => {
                                        *worker_event_error.lock().unwrap() =
                                            Some(format!("serialize ARM capture event: {error}"));
                                        return false;
                                    }
                                };
                                emitter.publish_to_client(
                                    client,
                                    BrokerEvent::ArmCaptureChunk {
                                        capture_id,
                                        session: args.session,
                                        capture_event: event,
                                    },
                                )
                            },
                        );
                        service.capture_jobs.lock().unwrap().remove(&capture_id);
                        let error = result
                            .err()
                            .map(|error| error.to_string())
                            .or_else(|| event_error.lock().unwrap().take());
                        service.publish_to_client(
                            client,
                            BrokerEvent::ArmCaptureFinished {
                                capture_id,
                                session: args.session,
                                error,
                            },
                        );
                    });
                if let Err(error) = spawned {
                    self.capture_jobs.lock().unwrap().remove(&capture_id);
                    return Err(DaemonError::Other {
                        message: format!("failed to start ARM capture worker: {error}"),
                    });
                }
                return Ok(IpcResponse::Json {
                    value: serde_json::json!({ "capture_id": capture_id }),
                });
            }
            "arm_capture_stop" => {
                let args: CaptureStopArgs = serde_json::from_value(payload).map_err(|error| {
                    DaemonError::InvalidArgument {
                        message: format!("invalid arm_capture_stop payload: {error}"),
                    }
                })?;
                self.authorize_session_rpc(
                    client,
                    principal,
                    args.session,
                    operation,
                    operation_kind,
                )?;
                let mut jobs = self.capture_jobs.lock().unwrap();
                let Some(job) = jobs.get_mut(&args.capture_id) else {
                    return Err(DaemonError::InvalidArgument {
                        message: format!("ARM capture {} is not active", args.capture_id),
                    });
                };
                if job.client != client {
                    return Err(DaemonError::PermissionDenied {
                        reason: "ARM capture is owned by another client".into(),
                    });
                }
                if job.session != args.session {
                    return Err(DaemonError::InvalidArgument {
                        message: "ARM capture session does not match".into(),
                    });
                }
                job.stop.store(true, Ordering::Release);
                return Ok(IpcResponse::Json {
                    value: serde_json::json!({ "capture_id": args.capture_id, "stopping": true }),
                });
            }
            _ => {}
        }
        let session_id = payload
            .get("session")
            .cloned()
            .map(serde_json::from_value::<SessionId>)
            .transpose()
            .map_err(|error| DaemonError::InvalidArgument {
                message: format!("daemon RPC session is invalid: {error}"),
            })?;
        let mut probe_to_invalidate = None;
        let mut reserved_probe = None;
        if let Some(session_id) = session_id {
            let state = self.state.lock().unwrap();
            let session = state
                .sessions
                .get(&session_id)
                .ok_or_else(|| session_error(&state, session_id))?;
            session
                .probe
                .check_permission(client, principal, operation_kind)?;
            let synthetic = if rpc_mutates(operation) {
                IpcRequest::WriteMemory {
                    session: session_id,
                    addr: 0,
                    len: 0,
                }
            } else {
                IpcRequest::ReadMemory {
                    session: session_id,
                    addr: 0,
                    len: 0,
                }
            };
            policy::authorize(
                principal,
                &policy,
                &synthetic,
                &session.probe.context.flash_ranges,
            )?;
            probe_to_invalidate = Some(session.probe.probe.clone());
        } else {
            let exclusive_probe =
                if let Some(selector) = rpc_probe_selector(operation, &payload, &self.client)? {
                    Some((self.resolve_probe)(&selector)?)
                } else {
                    None
                };
            let synthetic = if rpc_mutates(operation) {
                IpcRequest::WriteMemory {
                    session: SessionId(0),
                    addr: 0,
                    len: 0,
                }
            } else {
                IpcRequest::ReadMemory {
                    session: SessionId(0),
                    addr: 0,
                    len: 0,
                }
            };
            policy::authorize(principal, &policy, &synthetic, &[])?;
            if let Some(probe) = exclusive_probe.as_ref() {
                reserved_probe = Some(self.reserve_exclusive_probe(operation, probe)?);
                probe_to_invalidate = Some(probe.clone());
            }
        }
        let request = IpcRequest::DaemonRpc {
            operation: operation.into(),
            payload,
        };
        let mut runtime = self.client.clone();
        let response = runtime
            .request_with_bulk(&request, &[])
            .map_err(client_error)?;
        drop(reserved_probe);
        if matches!(
            &response,
            IpcResponse::Error {
                error: DaemonError::TransportLost { .. }
            }
        ) {
            if let Some(probe) = probe_to_invalidate {
                self.invalidate_probe(&probe);
            }
        }
        Ok(response)
    }

    fn forward_request(
        &self,
        principal: PrincipalRole,
        client: ClientId,
        request: &IpcRequest,
        bulk: &[u8],
    ) -> Result<IpcResponse, DaemonError> {
        let mut probe_to_invalidate = None;
        if let Some(session_id) = request.session() {
            let state = self.state.lock().unwrap();
            let session = state
                .sessions
                .get(&session_id)
                .ok_or_else(|| session_error(&state, session_id))?;
            let operation = operation_for(request);
            session
                .probe
                .check_permission(client, principal, operation)?;
            let profile_ranges = session.probe.context.flash_ranges.clone();
            let mut policy = self.policy.read().unwrap().clone();
            if principal == PrincipalRole::Agent && !policy.read_only && !policy.allow_erase_chip {
                if let IpcRequest::FlashEraseChip { session } = request {
                    let (action, scope) =
                        probex_proto::ApprovalTarget::EraseChip { session: *session }
                            .authorization();
                    if self.take_approved_action(client, action, &scope) {
                        policy.allow_erase_chip = true;
                    }
                }
            }
            policy::authorize(principal, &policy, request, &profile_ranges)?;
            probe_to_invalidate = Some(session.probe.probe.clone());
        }
        let mut runtime = self.client.clone();
        let mut response = runtime
            .request_with_bulk(request, bulk)
            .map_err(client_error)?;
        // The embedded USB runtime has a synthetic owner. Expose the
        // actual daemon lease even when status is requested by an observer.
        if let (IpcRequest::Status { session }, IpcResponse::SessionState { state }) =
            (request, &mut response)
        {
            if let IpcResponse::LeaseStatus {
                holder,
                observations,
            } = self.lease_status(*session)?
            {
                state.control_lease = holder;
                state.observations = observations;
            }
        }
        if matches!(
            &response,
            IpcResponse::Error {
                error: DaemonError::TransportLost { .. }
            }
        ) {
            if let Some(probe) = probe_to_invalidate {
                self.invalidate_probe(&probe);
            }
        }
        Ok(response)
    }
}

fn rpc_probe_selector(
    operation: &str,
    payload: &serde_json::Value,
    client: &RuntimeClient,
) -> Result<Option<String>, DaemonError> {
    let direct = matches!(
        operation,
        "spi_capabilities"
            | "spi_execute"
            | "spi_execute_into"
            | "set_status_led_brightness"
            | "status_led_brightness"
            | "status_led_state"
            | "probe_tunnels"
            | "set_electrical_preset"
            | "enter_bootloader"
            | "gpio_capabilities"
            | "gpio_lease"
            | "gpio_measure"
    );
    if direct {
        return payload
            .get("probe")
            .and_then(serde_json::Value::as_str)
            .map(|probe| Some(probe.into()))
            .ok_or_else(|| DaemonError::InvalidArgument {
                message: format!("{operation} is missing probe"),
            });
    }
    let gpio_session = matches!(
        operation,
        "gpio_config"
            | "gpio_read"
            | "gpio_renew"
            | "gpio_write"
            | "gpio_result"
            | "gpio_cancel"
            | "gpio_release"
    );
    if gpio_session {
        let id: u32 = payload
            .get("gpio_session")
            .cloned()
            .ok_or_else(|| DaemonError::InvalidArgument {
                message: format!("{operation} is missing gpio_session"),
            })
            .and_then(|value| {
                serde_json::from_value(value).map_err(|error| DaemonError::InvalidArgument {
                    message: format!("{operation} gpio_session is invalid: {error}"),
                })
            })?;
        return client
            .gpio_probe_for_session(id)
            .map(Some)
            .map_err(client_error);
    }
    Ok(None)
}

fn check_segment_result(
    response: IpcResponse,
    len: usize,
    legacy_xpi: bool,
) -> Result<(), DaemonError> {
    match response {
        IpcResponse::Ok if legacy_xpi => Ok(()),
        IpcResponse::FlashResult {
            verify_report: Some(report),
            ..
        } if report.total_bytes == len && report.mismatches.is_empty() => Ok(()),
        IpcResponse::FlashResult { .. } | IpcResponse::Ok => Err(DaemonError::Other {
            message: "flash verification failed or incomplete".into(),
        }),
        IpcResponse::Error { error } => Err(error),
        other => Err(DaemonError::Other {
            message: format!("flash returned unexpected {other:?}"),
        }),
    }
}

fn rpc_operation(operation: &str) -> Option<Operation> {
    let operation = match operation {
        "probe_frames"
        | "transport_status"
        | "dm_info"
        | "hardware_trigger_counts"
        | "interface_info"
        | "tunnel_caps"
        | "jtag_info"
        | "arm_dfp_capabilities"
        | "arm_native_capabilities"
        | "arm_native_result"
        | "arm_points"
        | "native_catalog"
        | "rv32_native_result"
        | "arm_core_status"
        | "arm_rtt_scan"
        | "arm_rtt_channels"
        | "arm_rtt_read"
        | "spi_capabilities"
        | "gpio_capabilities"
        | "status_led_brightness"
        | "status_led_state"
        | "probe_tunnels" => Operation::ProbeStatus,
        "stop_trigger_candidates" | "observe_stop_now" => Operation::CachedSnapshot,
        "sample_regions" => Operation::ResumeStepOrStrictCapture,
        "arm_periodic_dump" | "arm_periodic_dump_with_options" | "arm_periodic_dump_with_rtt" => {
            Operation::ResumeStepOrStrictCapture
        }
        "arm_capture_start" => Operation::ResumeStepOrStrictCapture,
        "arm_capture_stop" => Operation::ResumeStepOrStrictCapture,
        "arm_dap_transfer"
        | "arm_dap_power_up"
        | "arm_dap_batch"
        | "arm_mem_read"
        | "arm_mem_write"
        | "arm_native_command"
        | "arm_native_capture"
        | "arm_core_registers_batch"
        | "arm_core_registers_batch_guarded"
        | "arm_rtt_write"
        | "release_transport"
        | "csr_batch"
        | "jtag_execute_bits"
        | "jtag_sequence"
        | "jtag_scan_idcodes"
        | "cjtag_escape"
        | "cjtag_set_format_oscan1"
        | "cjtag_zero_bit_scans"
        | "wch_reg_read"
        | "wch_reg_write"
        | "spi_execute"
        | "spi_execute_into"
        | "set_status_led_brightness"
        | "set_electrical_preset"
        | "enter_bootloader"
        | "gpio_lease"
        | "gpio_config"
        | "gpio_read"
        | "gpio_renew"
        | "gpio_write"
        | "gpio_result"
        | "gpio_cancel"
        | "gpio_release"
        | "gpio_measure" => Operation::ControlWrite,
        "arm_core_halt" | "arm_nreset" => Operation::HaltOrFlash,
        "arm_core_resume" | "arm_core_step" => Operation::ResumeStepOrStrictCapture,
        _ => return None,
    };
    Some(operation)
}

fn rpc_mutates(operation: &str) -> bool {
    !matches!(
        operation,
        "probe_frames"
            | "transport_status"
            | "dm_info"
            | "hardware_trigger_counts"
            | "interface_info"
            | "tunnel_caps"
            | "stop_trigger_candidates"
            | "observe_stop_now"
            | "jtag_info"
            | "jtag_scan_idcodes"
            | "arm_dfp_capabilities"
            | "arm_native_capabilities"
            | "arm_native_result"
            | "arm_points"
            | "native_catalog"
            | "rv32_native_result"
            | "arm_core_status"
            | "arm_rtt_scan"
            | "arm_rtt_channels"
            | "arm_rtt_read"
            | "spi_capabilities"
            | "gpio_capabilities"
            | "status_led_brightness"
            | "status_led_state"
            | "probe_tunnels"
    )
}

fn operation_for(request: &IpcRequest) -> Operation {
    match request {
        IpcRequest::GetStopSnapshot { .. } => Operation::CachedSnapshot,
        IpcRequest::Status { .. } | IpcRequest::ProbeCapabilities { .. } => Operation::ProbeStatus,
        IpcRequest::RttScan { .. } | IpcRequest::RttChannels { .. } => {
            Operation::BackgroundRttNonIntrusive
        }
        IpcRequest::ReadMemory { .. }
        | IpcRequest::ReadRamWordsSba { .. }
        | IpcRequest::ReadCodeMemory { .. }
        | IpcRequest::ReadRegistersBatch { .. }
        | IpcRequest::ReadRegistersWide { .. } => Operation::NonIntrusiveMemoryRead,
        IpcRequest::Halt { .. } | IpcRequest::Reset { .. } => Operation::HaltOrFlash,
        IpcRequest::EnterBootloader { .. } => Operation::ElectricalOrBootloader,
        IpcRequest::TunnelExchange { .. }
        | IpcRequest::TunnelExchangeStream { .. }
        | IpcRequest::TunnelExchangeDeferred { .. } => Operation::ControlWrite,
        IpcRequest::Resume { .. }
        | IpcRequest::ResumeIfStop { .. }
        | IpcRequest::StepIfStop { .. }
        | IpcRequest::Step { .. }
        | IpcRequest::StepPastOwned { .. }
        | IpcRequest::ControlAll { .. } => Operation::ResumeStepOrStrictCapture,
        _ if request.requires_control() => Operation::ControlWrite,
        _ => Operation::NonIntrusiveMemoryRead,
    }
}

fn compatible(
    existing: &probex_proto::SessionConfig,
    requested: &probex_proto::SessionConfig,
    existing_target: u32,
    requested_target: u32,
) -> bool {
    existing.transport == requested.transport
        && (requested.wch_target.is_none() || requested.wch_target == existing.wch_target)
        && (requested.clock_hz == 0 || existing.clock_hz == requested.clock_hz)
        && existing_target == requested_target
        && (requested.harts.is_empty()
            || requested.harts == existing.harts
            || (existing.harts.is_empty() && requested.harts == [requested_target]))
        && existing.defer_discovery == requested.defer_discovery
}

fn next_epoch(epochs: &mut HashMap<ProbeKey, ProbeEpoch>, key: &ProbeKey) -> ProbeEpoch {
    let epoch = epochs.entry(key.clone()).or_insert(ProbeEpoch(0));
    epoch.0 = epoch.0.saturating_add(1);
    *epoch
}

fn resolve_probe_key(selector: &str) -> Result<ProbeKey, DaemonError> {
    let found = probex_core::resolve_all().map_err(DaemonError::from)?;
    let keys = probe_identity::probe_keys(
        &found
            .iter()
            .map(probex_core::ResolvedProbe::description)
            .collect::<Vec<_>>(),
    );
    let inventory: Vec<_> = found
        .iter()
        .map(|probe| probe_identity::describe_probe(probe.description()))
        .collect();
    let index =
        probe_identity::select_probe_index(&inventory, selector).map_err(DaemonError::from)?;
    Ok(keys[index].clone())
}

fn unix_now_ns() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0)
}

fn client_error(error: ClientError) -> DaemonError {
    match error {
        ClientError::Daemon(error) => error,
        other => DaemonError::Other {
            message: other.to_string(),
        },
    }
}

fn validate_agent_context_paths(
    policy: &AgentSafetyPolicy,
    context: &SessionContext,
) -> Result<(), DaemonError> {
    for core in context.cores.values() {
        for (kind, path, max_bytes) in [
            ("ELF", core.elf_path.as_deref(), 256 * 1024 * 1024u64),
            ("SVD", core.svd_path.as_deref(), 64 * 1024 * 1024u64),
        ] {
            let Some(path) = path else {
                continue;
            };
            let canonical =
                std::fs::canonicalize(path).map_err(|error| DaemonError::InvalidArgument {
                    message: format!("cannot access {kind} path '{}': {error}", path.display()),
                })?;
            let metadata =
                std::fs::metadata(&canonical).map_err(|error| DaemonError::InvalidArgument {
                    message: format!("cannot stat {kind} path '{}': {error}", canonical.display()),
                })?;
            if !metadata.is_file() {
                return Err(DaemonError::InvalidArgument {
                    message: format!("{kind} path must name a regular file"),
                });
            }
            if metadata.len() > max_bytes {
                return Err(DaemonError::PolicyDenied {
                    code: "file_too_large".into(),
                    reason: format!("{kind} exceeds the {max_bytes}-byte limit"),
                });
            }
            let allowed = policy.allowed_artifact_roots.iter().any(|root| {
                std::fs::canonicalize(root)
                    .map(|root| canonical.starts_with(root))
                    .unwrap_or(false)
            });
            if !allowed {
                return Err(DaemonError::PolicyDenied {
                    code: "path_outside_allowed_roots".into(),
                    reason: format!(
                        "{kind} path '{}' is outside allowed roots",
                        canonical.display()
                    ),
                });
            }
        }
    }
    Ok(())
}

fn merge_session_context(existing: &SessionContext, patch: &SessionContext) -> SessionContext {
    let mut merged = existing.clone();
    if patch.chip.is_some() {
        merged.chip.clone_from(&patch.chip);
    }
    if patch.board.is_some() {
        merged.board.clone_from(&patch.board);
    }
    if !patch.flash_ranges.is_empty() {
        merged.flash_ranges.clone_from(&patch.flash_ranges);
    }
    for (key, patch_core) in &patch.cores {
        let core = merged.cores.entry(*key).or_default();
        if patch_core.elf_path.is_some() {
            core.elf_path.clone_from(&patch_core.elf_path);
        }
        if patch_core.svd_path.is_some() {
            core.svd_path.clone_from(&patch_core.svd_path);
        }
        if patch_core.chip.is_some() {
            core.chip.clone_from(&patch_core.chip);
        }
        if patch_core.board.is_some() {
            core.board.clone_from(&patch_core.board);
        }
        if patch_core.rtt_control_addr.is_some() {
            core.rtt_control_addr = patch_core.rtt_control_addr;
        }
        if patch_core.rtt_cursor != 0 {
            core.rtt_cursor = patch_core.rtt_cursor;
        }
    }
    merged
}

fn session_error(state: &ServiceState, session: SessionId) -> DaemonError {
    if let Some(reason) = state.invalidated.get(&session) {
        DaemonError::SessionInvalidated {
            session: session.0,
            reason: *reason,
        }
    } else {
        DaemonError::SessionNotFound { session: session.0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{FlashSegment, IpcResponse, SessionConfig, SessionOpened};
    use sha2::Digest;

    #[test]
    fn code_flash_requires_full_segment_verification() {
        let result = |verify_report| IpcResponse::FlashResult {
            verify_report,
            timings: None,
        };
        let mut report = probex_proto::VerifyReport {
            total_bytes: 4096,
            mismatches: vec![],
        };
        assert!(check_segment_result(result(Some(report.clone())), 4096, false).is_ok());
        assert!(check_segment_result(result(Some(report.clone())), 4097, false).is_err());
        report.mismatches.push(probex_proto::VerifyMismatch {
            addr: 0x0807f000,
            expected: 1,
            actual: 2,
        });
        assert!(check_segment_result(result(Some(report)), 4096, false).is_err());
        assert!(check_segment_result(result(None), 4096, false).is_err());
        assert!(check_segment_result(IpcResponse::Ok, 4096, false).is_err());
        assert!(check_segment_result(IpcResponse::Ok, 4096, true).is_ok());
    }

    fn mock_client() -> RuntimeClient {
        let next_session = Arc::new(std::sync::atomic::AtomicU64::new(1));
        RuntimeClient::with_responder(move |request, _| match request {
            IpcRequest::Attach { .. } | IpcRequest::AttachRaw { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(next_session.fetch_add(1, Ordering::Relaxed)),
                    transport: probex_proto::TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            IpcRequest::Detach { .. } => IpcResponse::Ok,
            IpcRequest::Halt { .. }
            | IpcRequest::Resume { .. }
            | IpcRequest::WriteMemory { .. }
            | IpcRequest::ReadMemory { .. } => IpcResponse::Ok,
            _ => IpcResponse::Ok,
        })
    }

    fn service() -> RuntimeService {
        RuntimeService::with_resolver(
            mock_client(),
            AgentSafetyPolicy::default(),
            Arc::new(|_| Ok(ProbeKey::Serial("PXOB-TEST".into()))),
        )
    }

    #[test]
    fn one_engine_stream_notifies_only_current_members() {
        let hub = crate::EventHub::default();
        let source = hub.clone();
        let client = RuntimeClient::with_responder_and_events(
            |req, bulk| mock_client().request_with_bulk(req, bulk).unwrap(),
            move |_| Ok(source.subscribe()),
        );
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(|_| Ok(ProbeKey::Serial("test".into()))),
        );
        let owner = ClientId(1);
        let viewer = ClientId(2);
        let controller = service.subscribe_broker_events(owner);
        let observer = service.subscribe_broker_events(viewer);
        let other = service.subscribe_broker_events(ClientId(3));
        let attach = IpcRequest::Attach {
            probe_selector: "any".into(),
            target: 0,
            kind: LeaseKind::Agent,
            lease_type: LeaseType::Control,
            config: SessionConfig::default(),
        };
        let IpcResponse::Opened { opened } =
            service.dispatch(PrincipalRole::Agent, owner, &attach, &[])
        else {
            panic!()
        };
        let join = IpcRequest::ObserveSession {
            probe_selector: "any".into(),
            target: 0,
            config: SessionConfig::default(),
        };
        assert!(matches!(
            service.dispatch(PrincipalRole::Agent, viewer, &join, &[]),
            IpcResponse::Opened { .. }
        ));
        let payload = probex_proto::EventKind::Resumed { hart: 0, at: 123 };
        hub.publish(payload.clone());
        for receiver in [controller, observer] {
            let notification = receiver
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap();
            assert_eq!(
                *notification,
                BrokerEvent::SessionEvent {
                    session: opened.session,
                    payload: payload.clone()
                }
            );
        }
        assert!(other.try_recv().is_err());
    }

    #[test]
    fn observe_existing_only_never_opens_or_takes_control() {
        let service = service();
        let observe = IpcRequest::ObserveSession {
            probe_selector: "any".into(),
            target: 0,
            config: SessionConfig::default(),
        };
        let owner = ClientId(10);
        let viewer = ClientId(11);
        let dispatch =
            |who, req: &IpcRequest| service.dispatch(PrincipalRole::Agent, who, req, &[]);
        let attach = IpcRequest::Attach {
            probe_selector: "any".into(),
            target: 0,
            kind: LeaseKind::Agent,
            lease_type: LeaseType::Control,
            config: SessionConfig::default(),
        };
        assert!(matches!(
            dispatch(viewer, &observe),
            IpcResponse::Error { .. }
        ));
        assert!(service.list_sessions().is_empty());
        let IpcResponse::Opened { opened } = dispatch(owner, &attach) else {
            panic!()
        };
        let session = opened.session;
        assert!(
            matches!(dispatch(viewer,&observe),IpcResponse::Opened{opened} if opened.session==session)
        );
        assert!(matches!(
            dispatch(viewer, &attach),
            IpcResponse::Error {
                error: DaemonError::ControlLeaseConflict { .. }
            }
        ));
        assert!(matches!(
            dispatch(owner, &observe),
            IpcResponse::Error { .. }
        ));
        assert!(matches!(
            dispatch(viewer, &IpcRequest::Halt { session }),
            IpcResponse::Error { .. }
        ));
        let row = &service.list_sessions()[0];
        assert_eq!((row.control_holder, row.observer_count), (Some(owner), 1));
        service.disconnect_client(owner);
        assert!(service.list_sessions()[0].control_holder.is_none());
        service.policy.write().unwrap().read_only = true;
        let take = IpcRequest::RequestLease {
            session,
            lease_type: LeaseType::Control,
            kind: LeaseKind::Agent,
        };
        assert!(matches!(
            dispatch(viewer, &take),
            IpcResponse::Error {
                error: DaemonError::PolicyDenied { .. }
            }
        ));
        service.disconnect_client(viewer);
        assert!(service.list_sessions().is_empty());
        assert!(matches!(
            dispatch(viewer, &observe),
            IpcResponse::Error { .. }
        ));
    }

    #[test]
    fn joining_cannot_widen_harts_or_reuse_raw_pins() {
        let current = SessionConfig {
            harts: vec![0],
            ..Default::default()
        };
        let mut next = SessionConfig {
            harts: vec![0, 1],
            ..Default::default()
        };
        assert!(!compatible(&current, &next, 0, 0));
        next.harts.clear();
        assert!(compatible(&current, &next, 0, 0));
        next.defer_discovery = true;
        assert!(!compatible(&current, &next, 0, 0));
    }

    #[test]
    fn compatible_clients_share_one_probe_session() {
        let service = service();
        let human = ClientId(1);
        let observer = ClientId(2);
        let first = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let second = service.dispatch(
            PrincipalRole::ObserverOnly,
            observer,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Agent,
                lease_type: LeaseType::Observe,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session = |response: IpcResponse| match response {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(session(first), session(second));
        assert_eq!(service.state.lock().unwrap().sessions.len(), 1);
        assert_eq!(service.state.lock().unwrap().probes.len(), 1);
    }

    #[test]
    fn release_of_the_last_lease_allows_a_fresh_attach() {
        let service = service();
        let owner = ClientId(1);
        for lease_type in [LeaseType::Control, LeaseType::Observe] {
            let IpcResponse::Opened { opened } = service
                .attach(
                    PrincipalRole::Human,
                    owner,
                    "any",
                    0,
                    lease_type,
                    SessionConfig::default(),
                )
                .unwrap()
            else {
                panic!()
            };
            let result = service.dispatch(
                PrincipalRole::Human,
                owner,
                &IpcRequest::ReleaseLease {
                    session: opened.session,
                    lease_type,
                },
                &[],
            );
            assert!(matches!(result, IpcResponse::Ok));
            assert!(service.list_sessions().is_empty());
        }
    }

    #[test]
    fn dead_engines_and_lost_clients_leave_the_probe_available_for_reattach() {
        let mut service = service();
        let state = service.state.clone();
        let backend = mock_client();
        let (tx, rx) = std::sync::mpsc::channel();
        service.client = RuntimeClient::with_responder(move |req, data| {
            if let IpcRequest::Detach { session, force } = req {
                // USB teardown must not stall unrelated probes.
                assert_eq!(state.try_lock().unwrap().exclusive_rpcs.len(), 1);
                tx.send((*session, *force)).unwrap();
                if !force {
                    return IpcResponse::Error {
                        error: DaemonError::ChannelClosed,
                    };
                }
            }
            backend.clone().request_with_bulk(req, data).unwrap()
        });
        let owner = ClientId(1);
        let open = || {
            let IpcResponse::Opened { opened } = service
                .attach(
                    PrincipalRole::Human,
                    owner,
                    "any",
                    0,
                    LeaseType::Control,
                    SessionConfig::default(),
                )
                .unwrap()
            else {
                panic!("expected session")
            };
            opened.session
        };
        let dead = open();
        assert!(matches!(
            service.detach(owner, dead, false),
            Err(DaemonError::ChannelClosed)
        ));
        let lost = open();
        service.invalidate_probe(&ProbeKey::Serial("PXOB-TEST".into()));
        let orphan = open();
        service.disconnect_client(owner);
        assert_eq!(
            rx.try_iter().collect::<Vec<_>>(),
            [(dead, false), (lost, true), (orphan, true)]
        );
        let state = service.state.lock().unwrap();
        assert!(state.sessions.is_empty() && state.probes.is_empty());
        assert!(state.exclusive_rpcs.is_empty() && state.client_sessions.is_empty());
    }

    #[test]
    fn shared_detach_is_local_and_last_lease_can_retry_cleanup() {
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = attempts.clone();
        let mut service = service();
        let backend = mock_client();
        service.client = RuntimeClient::with_responder(move |req, data| {
            if let IpcRequest::Detach { force, .. } = req {
                assert!(!force);
                if count.fetch_add(1, Ordering::SeqCst) == 0 {
                    return IpcResponse::Error {
                        error: DaemonError::Other {
                            message: "retry cleanup".into(),
                        },
                    };
                }
            }
            backend.clone().request_with_bulk(req, data).unwrap()
        });
        let owner = ClientId(1);
        let observer = ClientId(2);
        let open = |who, role, lease| {
            let IpcResponse::Opened { opened } = service
                .attach(role, who, "any", 0, lease, SessionConfig::default())
                .unwrap()
            else {
                panic!()
            };
            opened.session
        };
        let session = open(owner, PrincipalRole::Human, LeaseType::Control);
        assert_eq!(
            open(observer, PrincipalRole::ObserverOnly, LeaseType::Observe),
            session
        );
        let stop = Arc::new(AtomicBool::new(false));
        service.capture_jobs.lock().unwrap().insert(
            42,
            CaptureJob {
                client: owner,
                session,
                stop: stop.clone(),
            },
        );
        assert!(service.detach(observer, session, true).is_err());
        service.detach(observer, session, false).unwrap();
        assert!(!stop.load(Ordering::Acquire));
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
        assert!(service.detach(owner, session, false).is_err());
        assert!(stop.load(Ordering::Acquire));
        assert_eq!(service.list_sessions()[0].control_holder, Some(owner));
        service.detach(owner, session, false).unwrap();
        assert!(service.list_sessions().is_empty());
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        let state = service.state.lock().unwrap();
        assert!(state.exclusive_rpcs.is_empty() && state.client_sessions.is_empty());
    }

    #[test]
    fn capture_start_requires_a_control_lease() {
        let service = service();
        let human = ClientId(1);
        let observer = ClientId(2);
        let opened = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session = match opened {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        let _ = service.dispatch(
            PrincipalRole::ObserverOnly,
            observer,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Agent,
                lease_type: LeaseType::Observe,
                config: SessionConfig::default(),
            },
            &[],
        );
        let payload = serde_json::json!({
            "session": session.0,
            "clock_hz": 30_000_000,
            "ap": 2,
            "address": 0x080f0410,
            "period_us": 33,
            "rtt": { "control_addr": 0x080f0410, "channel": 0 },
        });
        let response = service.dispatch(
            PrincipalRole::ObserverOnly,
            observer,
            &IpcRequest::DaemonRpc {
                operation: "arm_capture_start".into(),
                payload: payload.clone(),
            },
            &[],
        );
        assert!(
            matches!(response, IpcResponse::Error { .. }),
            "unexpected response: {response:?}"
        );
        let unleased = service.dispatch(
            PrincipalRole::Agent,
            ClientId(4),
            &IpcRequest::DaemonRpc {
                operation: "arm_capture_start".into(),
                payload,
            },
            &[],
        );
        assert!(
            matches!(unleased, IpcResponse::Error { .. }),
            "unleased Agent response: {unleased:?}"
        );
        assert!(service.capture_jobs.lock().unwrap().is_empty());
    }

    #[test]
    fn detach_stops_capture_jobs_for_the_session() {
        let service = service();
        let human = ClientId(3);
        let opened = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session = match opened {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        let stop = Arc::new(AtomicBool::new(false));
        service.capture_jobs.lock().unwrap().insert(
            99,
            CaptureJob {
                client: human,
                session,
                stop: stop.clone(),
            },
        );
        let denied = service.dispatch(
            PrincipalRole::ObserverOnly,
            ClientId(4),
            &IpcRequest::Detach {
                session,
                force: true,
            },
            &[],
        );
        assert!(matches!(denied, IpcResponse::Error { .. }));
        assert!(!stop.load(Ordering::Acquire));
        let response = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Detach {
                session,
                force: true,
            },
            &[],
        );
        assert!(matches!(response, IpcResponse::Ok));
        assert!(stop.load(Ordering::Acquire));
    }

    #[test]
    fn session_inventory_reports_control_and_observers() {
        let service = service();
        let human = ClientId(10);
        let observer = ClientId(11);
        let opened = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session = match opened {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        service.dispatch(
            PrincipalRole::ObserverOnly,
            observer,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Agent,
                lease_type: LeaseType::Observe,
                config: SessionConfig::default(),
            },
            &[],
        );
        let inventory =
            service.dispatch(PrincipalRole::Human, human, &IpcRequest::ListSessions, &[]);
        let sessions = match inventory {
            IpcResponse::Sessions { sessions } => sessions,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session, session);
        assert_eq!(sessions[0].control_holder, Some(human));
        assert_eq!(sessions[0].observer_count, 1);
    }

    #[test]
    fn human_preempts_agent_control_with_verified_target() {
        let service = service();
        let agent = ClientId(20);
        let human = ClientId(21);
        let opened = service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Agent,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session = match opened {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        let stop = Arc::new(AtomicBool::new(false));
        service.capture_jobs.lock().unwrap().insert(
            100,
            CaptureJob {
                client: agent,
                session,
                stop: stop.clone(),
            },
        );
        let result = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::PreemptControl {
                session,
                target_client: Some(agent),
            },
            &[],
        );
        assert!(matches!(result, IpcResponse::LeaseGranted { .. }));
        assert!(stop.load(Ordering::Acquire));
        assert_eq!(
            service.state.lock().unwrap().sessions[&session]
                .probe
                .control_holder
                .map(|holder| holder.client),
            Some(human)
        );
    }

    #[test]
    fn context_patch_merges_instead_of_clearing_agent_metadata() {
        let service = service();
        let human = ClientId(30);
        let foreground_human = ClientId(31);
        let opened = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session = match opened {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        let range = probex_proto::AddressRange {
            start: 0x8000_0000,
            end: 0x8000_1000,
        };
        let mut full = SessionContext {
            chip: Some("HPM".into()),
            board: Some("hpm5100evk".into()),
            flash_ranges: vec![range],
            ..Default::default()
        };
        full.cores.insert(
            probex_proto::CoreKey::RiscvHart(0),
            probex_proto::CoreContext {
                elf_path: Some("/tmp/firmware.elf".into()),
                ..Default::default()
            },
        );
        assert!(matches!(
            service.dispatch(
                PrincipalRole::Human,
                foreground_human,
                &IpcRequest::PatchSessionContext {
                    session,
                    context: full,
                },
                &[],
            ),
            IpcResponse::Ok
        ));
        let mut sparse = SessionContext::default();
        sparse.cores.insert(
            probex_proto::CoreKey::RiscvHart(0),
            probex_proto::CoreContext {
                svd_path: Some("/tmp/device.svd".into()),
                ..Default::default()
            },
        );
        assert!(matches!(
            service.dispatch(
                PrincipalRole::Human,
                foreground_human,
                &IpcRequest::PatchSessionContext {
                    session,
                    context: sparse,
                },
                &[],
            ),
            IpcResponse::Ok
        ));
        let state = service.state.lock().unwrap();
        let context = &state.sessions[&session].probe.context;
        assert_eq!(context.chip.as_deref(), Some("HPM"));
        assert_eq!(context.board.as_deref(), Some("hpm5100evk"));
        assert_eq!(context.flash_ranges, vec![range]);
        let core = &context.cores[&probex_proto::CoreKey::RiscvHart(0)];
        assert_eq!(
            core.elf_path.as_deref(),
            Some(std::path::Path::new("/tmp/firmware.elf"))
        );
        assert_eq!(
            core.svd_path.as_deref(),
            Some(std::path::Path::new("/tmp/device.svd"))
        );
    }

    #[test]
    fn approval_target_controls_human_visible_request_and_granted_scope() {
        use probex_proto::{ApprovalDecision, ApprovalResolution, ApprovalTarget, BrokerEvent};

        let service = service();
        let human_client = ClientId(11);
        let events = service.subscribe_broker_events_as(human_client, PrincipalRole::Human);
        let worker = {
            let service = service.clone();
            std::thread::spawn(move || {
                service.dispatch(
                    PrincipalRole::Agent,
                    ClientId(12),
                    &IpcRequest::RequestApproval {
                        target: ApprovalTarget::SetElectrical {
                            probe: "PXOB-TEST".into(),
                            millivolts: 1800,
                        },
                        timeout_ms: 2_000,
                    },
                    &[],
                )
            })
        };
        let event = events
            .recv_timeout(Duration::from_secs(1))
            .expect("approval event");
        let BrokerEvent::ApprovalRequested { request } = event.as_ref() else {
            panic!("unexpected event: {event:?}");
        };
        assert_eq!(request.tool, "probex_probe_power_set");
        assert_eq!(request.risk, probex_proto::ApprovalRisk::Power);
        assert!(request.summary.contains("1800 mV"));
        assert_eq!(request.params["probe"], "PXOB-TEST");
        assert_eq!(request.params["millivolts"], 1800);
        let resolved = service.dispatch(
            PrincipalRole::Human,
            human_client,
            &IpcRequest::SubmitApprovalDecision {
                req_id: request.req_id,
                decision: ApprovalDecision::Allow,
            },
            &[],
        );
        assert!(matches!(
            resolved,
            IpcResponse::ApprovalResolved {
                resolution: ApprovalResolution::Allowed,
                ..
            }
        ));
        let response = worker.join().unwrap();
        assert!(matches!(
            response,
            IpcResponse::ApprovalResolved {
                resolution: ApprovalResolution::Allowed,
                ..
            }
        ));
        let grants = service.approved_actions.lock().unwrap();
        let action = grants
            .get(&ClientId(12))
            .and_then(|entries| entries.first())
            .expect("one-shot grant");
        assert_eq!(action.action, "set_electrical_preset");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&action.scope).unwrap(),
            serde_json::json!({"probe":"PXOB-TEST","millivolts":1800})
        );
    }

    #[test]
    fn approval_target_cannot_request_voltage_above_daemon_ceiling() {
        let service = service();
        let response = service.dispatch(
            PrincipalRole::Agent,
            ClientId(12),
            &IpcRequest::RequestApproval {
                target: probex_proto::ApprovalTarget::SetElectrical {
                    probe: "PXOB-TEST".into(),
                    millivolts: 5_000,
                },
                timeout_ms: 1_000,
            },
            &[],
        );
        assert!(matches!(
            response,
            IpcResponse::Error {
                error: DaemonError::PolicyDenied { code, .. }
            } if code == "voltage_limit"
        ));
    }

    #[test]
    fn arm_rpc_operations_use_dirty_flash_aware_gates() {
        assert_eq!(rpc_operation("arm_core_halt"), Some(Operation::HaltOrFlash));
        assert_eq!(rpc_operation("arm_nreset"), Some(Operation::HaltOrFlash));
        assert_eq!(
            rpc_operation("arm_core_resume"),
            Some(Operation::ResumeStepOrStrictCapture)
        );
        assert_eq!(
            rpc_operation("arm_core_step"),
            Some(Operation::ResumeStepOrStrictCapture)
        );
    }

    #[test]
    fn exclusive_probe_rpc_blocks_attach_and_releases_its_reservation() {
        let service = service();
        let key = ProbeKey::Serial("PXOB-TEST".into());
        service
            .state
            .lock()
            .unwrap()
            .exclusive_rpcs
            .insert(key.clone());
        let response = service.dispatch(
            PrincipalRole::Human,
            ClientId(1),
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        assert!(matches!(
            response,
            IpcResponse::Error {
                error: DaemonError::ResourceConflict { .. }
            }
        ));
        service.state.lock().unwrap().exclusive_rpcs.remove(&key);

        let response = service.dispatch(
            PrincipalRole::Agent,
            ClientId(2),
            &IpcRequest::DaemonRpc {
                operation: "spi_execute".into(),
                payload: serde_json::json!({
                    "probe": "any",
                    "configs": [],
                    "steps": [],
                }),
            },
            &[],
        );
        assert!(matches!(response, IpcResponse::Ok));
        assert!(service.state.lock().unwrap().exclusive_rpcs.is_empty());
    }

    #[test]
    fn concurrent_probe_level_rpcs_cannot_both_acquire_the_same_probe() {
        let client = RuntimeClient::with_responder(|_, _| {
            std::thread::sleep(std::time::Duration::from_millis(100));
            IpcResponse::Ok
        });
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(|_| Ok(ProbeKey::Serial("PXOB-TEST".into()))),
        );
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = (0..2)
            .map(|index| {
                let service = service.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    service.dispatch(
                        PrincipalRole::Agent,
                        ClientId(index + 1),
                        &IpcRequest::DaemonRpc {
                            operation: "spi_execute".into(),
                            payload: serde_json::json!({
                                "probe": "any",
                                "configs": [],
                                "steps": [],
                            }),
                        },
                        &[],
                    )
                })
            })
            .collect();
        let responses: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(
            responses
                .iter()
                .filter(|response| matches!(response, IpcResponse::Ok))
                .count(),
            1
        );
        assert_eq!(
            responses
                .iter()
                .filter(|response| matches!(
                    response,
                    IpcResponse::Error {
                        error: DaemonError::ResourceConflict { .. }
                    }
                ))
                .count(),
            1
        );
        assert!(service.state.lock().unwrap().exclusive_rpcs.is_empty());
    }

    #[test]
    fn failed_advanced_attach_releases_the_provisional_session() {
        let detached = Arc::new(AtomicBool::new(false));
        let detached_flag = detached.clone();
        let client = RuntimeClient::with_responder(move |request, _| {
            if matches!(
                request,
                IpcRequest::Detach {
                    session: SessionId(9),
                    force: true,
                }
            ) {
                detached_flag.store(true, Ordering::Release);
            }
            IpcResponse::Ok
        });
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(|_| Ok(ProbeKey::Serial("PXOB-TEST".into()))),
        );
        let result = service.rollback_advanced_on_error(
            SessionId(9),
            Err(DaemonError::ResourceConflict {
                message: "occupied".into(),
            }),
        );
        assert!(result.is_err());
        assert!(detached.load(Ordering::Acquire));
    }

    #[test]
    fn detach_removes_only_the_requested_session_tracking() {
        let next = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let client = RuntimeClient::with_responder(move |request, _| match request {
            IpcRequest::Attach { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(next.fetch_add(1, Ordering::Relaxed)),
                    transport: probex_proto::TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            _ => IpcResponse::Ok,
        });
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(|selector| {
                Ok(ProbeKey::Serial(if selector == "a" {
                    "PX-A".into()
                } else {
                    "PX-B".into()
                }))
            }),
        );
        let principal = ClientId(1);
        let first = service.dispatch(
            PrincipalRole::Human,
            principal,
            &IpcRequest::Attach {
                probe_selector: "a".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let second = service.dispatch(
            PrincipalRole::Human,
            principal,
            &IpcRequest::Attach {
                probe_selector: "b".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let session_id = |response| match response {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        let first_id = session_id(first);
        let second_id = session_id(second);
        assert_eq!(
            service
                .state
                .lock()
                .unwrap()
                .client_sessions
                .get(&principal)
                .map(BTreeMap::len),
            Some(2)
        );
        assert!(matches!(
            service.dispatch(
                PrincipalRole::Human,
                principal,
                &IpcRequest::Detach {
                    session: first_id,
                    force: true,
                },
                &[],
            ),
            IpcResponse::Ok
        ));
        let state = service.state.lock().unwrap();
        assert_eq!(
            state
                .client_sessions
                .get(&principal)
                .and_then(|sessions| sessions.get(&second_id))
                .copied(),
            Some(LeaseType::Control)
        );
    }

    #[test]
    fn read_only_agent_cannot_issue_a_mutating_request() {
        let service = service();
        let agent = ClientId(2);
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Agent,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        *service.policy.write().unwrap() = AgentSafetyPolicy {
            read_only: true,
            ..AgentSafetyPolicy::default()
        };
        let response = service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::WriteMemory {
                session: SessionId(1),
                addr: 0x2000_0000,
                len: 4,
            },
            &[1, 2, 3, 4],
        );
        assert!(matches!(
            response,
            IpcResponse::Error {
                error: DaemonError::PolicyDenied { code, .. }
            } if code == "agent_read_only"
        ));
    }

    fn stage_flash(service: &RuntimeService, human: ClientId) -> u64 {
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );
        let image = b"hello flash";
        let sha = format!("{:x}", sha2::Sha256::digest(image));
        let plan = FlashPlan::RiscvXpi {
            manifest: "test".into(),
            segments: vec![FlashSegment {
                address: 0x8000_0000,
                length: image.len() as u64,
                erase: true,
            }],
        };
        let started = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::BeginFlashUpload {
                session: SessionId(1),
                plan,
                total_bytes: image.len() as u64,
                sha256: sha,
            },
            &[],
        );
        let tx_id = match started {
            IpcResponse::FlashUploadStarted { tx_id, .. } => tx_id,
            other => panic!("unexpected {other:?}"),
        };
        let upload = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::UploadFlashChunk {
                tx_id,
                segment_idx: 0,
                offset: 0,
                len: image.len() as u32,
            },
            image,
        );
        assert!(matches!(upload, IpcResponse::FlashUploadAccepted { .. }));
        tx_id
    }

    #[test]
    fn queued_flash_cancellation_discards_only_the_owners_upload() {
        let service = service();
        let owner = ClientId(1);
        let tx_id = stage_flash(&service, owner);
        let commit = |client| {
            service.dispatch_cancellable(
                PrincipalRole::Human,
                client,
                &IpcRequest::CommitFlashTransaction { tx_id },
                &[],
                Some(Arc::new(AtomicBool::new(true))),
            )
        };
        assert!(matches!(
            commit(ClientId(2)),
            IpcResponse::Error {
                error: DaemonError::PermissionDenied { .. }
            }
        ));
        assert!(matches!(
            commit(owner),
            IpcResponse::FlashOutcome {
                outcome: FlashOutcome::CancelledBeforeCommit {
                    uploaded_bytes: 11,
                    ..
                }
            }
        ));
        assert!(service.flash.lock().unwrap().commit(owner, tx_id).is_err());
        assert!(!service.state.lock().unwrap().sessions[&SessionId(1)]
            .probe
            .flash_integrity
            .is_dirty());
    }

    #[test]
    fn flash_staging_verifies_sha_and_completes_per_segment() {
        let service = service();
        let human = ClientId(1);
        let tx_id = stage_flash(&service, human);
        let committed = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::CommitFlashTransaction { tx_id },
            &[],
        );
        assert!(matches!(
            committed,
            IpcResponse::FlashOutcome {
                outcome: FlashOutcome::Completed { verified: true, .. }
            }
        ));
        assert!(!service.state.lock().unwrap().sessions[&SessionId(1)]
            .probe
            .flash_integrity
            .is_dirty());
    }

    #[test]
    fn flash_cancel_at_a_segment_boundary_locks_the_dirty_gate() {
        let client = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::Attach { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(1),
                    transport: probex_proto::TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            IpcRequest::Flash { .. } => {
                std::thread::sleep(std::time::Duration::from_millis(10));
                IpcResponse::Ok
            }
            _ => IpcResponse::Ok,
        });
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(|_| Ok(ProbeKey::Serial("PXOB-TEST".into()))),
        );
        let human = ClientId(1);
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[],
        );

        let image = [1u8; 8];
        let sha = format!("{:x}", sha2::Sha256::digest(image));
        let plan = FlashPlan::RiscvXpi {
            manifest: "test".into(),
            segments: vec![
                FlashSegment {
                    address: 0x8000_0000,
                    length: 4,
                    erase: true,
                },
                FlashSegment {
                    address: 0x8000_1000,
                    length: 4,
                    erase: true,
                },
            ],
        };
        let started = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::BeginFlashUpload {
                session: SessionId(1),
                plan,
                total_bytes: image.len() as u64,
                sha256: sha,
            },
            &[],
        );
        let tx_id = match started {
            IpcResponse::FlashUploadStarted { tx_id, .. } => tx_id,
            other => panic!("unexpected {other:?}"),
        };
        for (segment, bytes) in [(0, &image[..4]), (1, &image[4..])] {
            let response = service.dispatch(
                PrincipalRole::Human,
                human,
                &IpcRequest::UploadFlashChunk {
                    tx_id,
                    segment_idx: segment,
                    offset: 0,
                    len: bytes.len() as u32,
                },
                bytes,
            );
            assert!(matches!(response, IpcResponse::FlashUploadAccepted { .. }));
        }

        let events = service.subscribe_broker_events(ClientId(99));
        let committing = service.clone();
        let handle = std::thread::spawn(move || {
            committing.dispatch(
                PrincipalRole::Human,
                human,
                &IpcRequest::CommitFlashTransaction { tx_id },
                &[],
            )
        });
        let first_progress = events
            .recv_timeout(std::time::Duration::from_secs(1))
            .unwrap();
        assert!(matches!(
            first_progress.as_ref(),
            BrokerEvent::FlashProgress { done: 0, .. }
        ));
        service.cancel_flash_transaction(tx_id);
        let committed = handle.join().unwrap();
        assert!(matches!(
            committed,
            IpcResponse::FlashOutcome {
                outcome: FlashOutcome::AbortedDirty { .. }
            }
        ));

        let resume = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume {
                session: SessionId(1),
            },
            &[],
        );
        assert!(matches!(
            resume,
            IpcResponse::Error {
                error: DaemonError::TargetFlashDirty { .. }
            }
        ));
        let agent_clear = service.dispatch(
            PrincipalRole::Agent,
            ClientId(2),
            &IpcRequest::ClearFlashDirty {
                session: SessionId(1),
                acknowledge_inconsistent_flash: true,
            },
            &[],
        );
        assert!(matches!(
            agent_clear,
            IpcResponse::Error {
                error: DaemonError::PermissionDenied { .. }
            }
        ));
        let human_clear = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::ClearFlashDirty {
                session: SessionId(1),
                acknowledge_inconsistent_flash: true,
            },
            &[],
        );
        assert!(matches!(human_clear, IpcResponse::Ok));
    }

    #[test]
    fn reconnect_invalidates_old_session_ids_and_advances_probe_epoch() {
        let next = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let responder_next = next.clone();
        let client = RuntimeClient::with_responder(move |request, _| match request {
            IpcRequest::Attach { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(
                        responder_next.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                    ),
                    transport: probex_proto::TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            _ => IpcResponse::Ok,
        });
        let key = ProbeKey::Serial("PXOB-TEST".into());
        let service = RuntimeService::with_resolver(
            client,
            AgentSafetyPolicy::default(),
            Arc::new(move |_| Ok(ProbeKey::Serial("PXOB-TEST".into()))),
        );
        let human = ClientId(1);
        let attach = || IpcRequest::Attach {
            probe_selector: "any".into(),
            target: 0,
            kind: LeaseKind::Human,
            lease_type: LeaseType::Control,
            config: SessionConfig::default(),
        };
        let first = service.dispatch(PrincipalRole::Human, human, &attach(), &[]);
        let first_id = match first {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(service.state.lock().unwrap().epochs[&key], ProbeEpoch(1));
        assert_eq!(service.invalidate_probe(&key), vec![first_id]);
        assert_eq!(service.state.lock().unwrap().epochs[&key], ProbeEpoch(2));
        let stale = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume { session: first_id },
            &[],
        );
        assert!(matches!(
            stale,
            IpcResponse::Error {
                error: DaemonError::SessionInvalidated {
                    reason: SessionInvalidationReason::ProbeReconnected,
                    ..
                }
            }
        ));
        let second = service.dispatch(PrincipalRole::Human, human, &attach(), &[]);
        let second_id = match second {
            IpcResponse::Opened { opened } => opened.session,
            other => panic!("unexpected {other:?}"),
        };
        assert_ne!(first_id, second_id);
        assert_eq!(service.state.lock().unwrap().epochs[&key], ProbeEpoch(3));
    }
}
