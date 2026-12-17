// SPDX-License-Identifier: BSD-3-Clause

#![cfg(unix)]

#[cfg(feature = "cortex-flash")]
use std::os::fd::IntoRawFd;
use std::os::fd::{AsRawFd, FromRawFd};
#[cfg(feature = "cortex-flash")]
use std::os::unix::net::UnixStream;
#[cfg(feature = "cortex-flash")]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use probex_proto::{
    AddressRange, AgentSafetyPolicy, ApprovalDecision, ApprovalRequest, ApprovalResolution,
    ApprovalRisk, BrokerEvent, ClientId, DaemonError, FlashOutcome, FlashPlan, FlashSegment,
    IpcRequest, IpcResponse, LeaseKind, LeaseType, PrincipalRole, ProbeKey, SessionConfig,
    SessionId, SessionInvalidationReason,
};
use probex_runtime::daemon::{ControlBus, RuntimeService, TelemetryBus};
use probex_runtime::ipc::auth::{acquire_instance_lock, validate_bootstrap_fd, AgentToken};
#[cfg(feature = "cortex-flash")]
use probex_runtime::ipc::framing::{read_frame, write_frame};
use probex_runtime::ipc::framing::{Frame, MessageKind};
use probex_runtime::{
    Operation, ProbeSession, ProbeState, RttReadStatus, RttRing, RuntimeClient, SessionMode,
};
use sha2::Digest;

fn service_with(
    resolver: impl Fn(&str) -> Result<ProbeKey, DaemonError> + Send + Sync + 'static,
    policy: AgentSafetyPolicy,
    flash_delay: Duration,
) -> RuntimeService {
    let next = Arc::new(AtomicU64::new(1));
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::Attach { .. } => IpcResponse::Opened {
            opened: probex_proto::SessionOpened {
                wch: None,
                session: SessionId(next.fetch_add(1, Ordering::Relaxed)),
                transport: probex_proto::TransportType::Jtag4Wire,
                clock_hz: 1_000_000,
            },
        },
        IpcRequest::Flash { .. } => {
            std::thread::sleep(flash_delay);
            IpcResponse::Ok
        }
        IpcRequest::GetStopSnapshot { .. } => IpcResponse::StopSnapshot {
            snapshot: probex_proto::StopSnapshot {
                context_revision: Some(0),
                hart: 0,
                state: probex_proto::TargetState::Halted,
                stop: None,
            },
        },
        IpcRequest::ReadMemory { len, .. } => IpcResponse::Data {
            data: vec![0; *len as usize],
        },
        IpcRequest::RttScan { .. } => IpcResponse::RttScanned {
            control_block: None,
        },
        _ => IpcResponse::Ok,
    });
    RuntimeService::with_resolver(client, policy, Arc::new(resolver))
}

fn single_service(flash_delay: Duration) -> RuntimeService {
    service_with(
        |_| Ok(ProbeKey::Serial("PXOB-TEST".into())),
        AgentSafetyPolicy::default(),
        flash_delay,
    )
}

fn attach(
    service: &RuntimeService,
    principal: PrincipalRole,
    client: ClientId,
    selector: &str,
    lease_type: LeaseType,
) -> SessionId {
    let kind = principal.lease_kind().unwrap_or(LeaseKind::Agent);
    match service.dispatch(
        principal,
        client,
        &IpcRequest::Attach {
            probe_selector: selector.into(),
            target: 0,
            kind,
            lease_type,
            config: SessionConfig::default(),
        },
        &[],
    ) {
        IpcResponse::Opened { opened } => opened.session,
        other => panic!("attach failed: {other:?}"),
    }
}

fn upload_plan(
    service: &RuntimeService,
    client: ClientId,
    session: SessionId,
    plan: FlashPlan,
    image: &[u8],
) -> u64 {
    let sha = format!("{:x}", sha2::Sha256::digest(image));
    let started = service.dispatch(
        PrincipalRole::Human,
        client,
        &IpcRequest::BeginFlashUpload {
            session,
            plan: plan.clone(),
            total_bytes: image.len() as u64,
            sha256: sha,
        },
        &[],
    );
    let tx_id = match started {
        IpcResponse::FlashUploadStarted { tx_id, .. } => tx_id,
        other => panic!("begin failed: {other:?}"),
    };
    let mut offset = 0usize;
    for (segment_idx, segment) in plan.segments().iter().enumerate() {
        let bytes = &image[offset..offset + segment.length as usize];
        let accepted = service.dispatch(
            PrincipalRole::Human,
            client,
            &IpcRequest::UploadFlashChunk {
                tx_id,
                segment_idx: segment_idx as u32,
                offset: 0,
                len: bytes.len() as u32,
            },
            bytes,
        );
        assert!(matches!(accepted, IpcResponse::FlashUploadAccepted { .. }));
        offset += bytes.len();
    }
    tx_id
}

fn two_segment_flash(image: &[u8]) -> FlashPlan {
    FlashPlan::RiscvXpi {
        manifest: "test".into(),
        segments: vec![
            FlashSegment {
                address: 0x8000_0000,
                length: (image.len() / 2) as u64,
                erase: true,
            },
            FlashSegment {
                address: 0x8000_1000,
                length: (image.len() / 2) as u64,
                erase: true,
            },
        ],
    }
}

#[test]
fn contract_01_control_holder_blocks_agent_mutations_but_allows_observation() {
    let service = single_service(Duration::ZERO);
    let human = ClientId(1);
    let agent = ClientId(2);
    let session = attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    attach(
        &service,
        PrincipalRole::Agent,
        agent,
        "any",
        LeaseType::Observe,
    );
    for request in [
        IpcRequest::Halt { session },
        IpcRequest::WriteMemory {
            session,
            addr: 0x2000_0000,
            len: 4,
        },
        IpcRequest::SetBreakpoint {
            session,
            kind: probex_proto::BreakpointKind::Hardware,
            addr: 0x8000_0000,
        },
    ] {
        assert!(matches!(
            service.dispatch(PrincipalRole::Agent, agent, &request, &[1, 2, 3, 4]),
            IpcResponse::Error {
                error: DaemonError::ControlLeaseRequired { .. }
            }
        ));
    }
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::GetStopSnapshot { session },
            &[]
        ),
        IpcResponse::StopSnapshot { .. }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::DaemonRpc {
                operation: "spi_execute".into(),
                payload: serde_json::json!({
                    "probe": "any",
                    "configs": [],
                    "steps": [],
                }),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::ResourceConflict { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::RttScan {
                session,
                start: 0,
                length: 0,
                aliases: None,
            },
            &[]
        ),
        IpcResponse::RttScanned { .. }
    ));
}

#[test]
fn contract_02_human_preempts_agent_and_agent_cannot_preempt_human() {
    let service = service_with(
        |_| Ok(ProbeKey::Serial("PXOB-POLICY".into())),
        AgentSafetyPolicy {
            allowed_flash_ranges: Some(vec![AddressRange::new(0x8000_0000, 0x1000).unwrap()]),
            ..AgentSafetyPolicy::default()
        },
        Duration::ZERO,
    );
    let agent = ClientId(1);
    let human = ClientId(2);
    let session = attach(
        &service,
        PrincipalRole::Agent,
        agent,
        "any",
        LeaseType::Control,
    );
    let events = service.subscribe_broker_events(ClientId(99));
    attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    let event = events.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(
        event.as_ref(),
        BrokerEvent::LeasePreempted { session: got, holder, by, .. }
            if *got == session && *holder == agent && *by == human
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::PreemptControl {
                session,
                target_client: Some(human),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PreemptionDenied { .. }
        }
    ));
}

#[test]
fn contract_03_identity_forgery_and_human_only_operations_are_denied() {
    let directory = tempfile::tempdir().unwrap();
    let token = directory.path().join("agent.token");
    let _token = AgentToken::write_new(&token).unwrap();
    assert!(!directory.path().join("human.token").exists());
    let service = single_service(Duration::ZERO);
    let agent = ClientId(1);
    let session = attach(
        &service,
        PrincipalRole::Agent,
        agent,
        "any",
        LeaseType::Control,
    );
    let unbound_plan = FlashPlan::RiscvXpi {
        manifest: "unbound".into(),
        segments: vec![FlashSegment {
            address: 0x9000_0000,
            length: 4,
            erase: true,
        }],
    };
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::BeginFlashUpload {
                session,
                plan: unbound_plan,
                total_bytes: 4,
                sha256: "00".repeat(32),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PolicyDenied { code, .. }
        } if code == "target_profile_unbound"
    ));
    let bound_context = probex_proto::SessionContext {
        flash_ranges: vec![AddressRange::new(0x8000_0000, 0x1000).unwrap()],
        ..probex_proto::SessionContext::default()
    };
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::PatchSessionContext {
                session,
                context: bound_context.clone(),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PolicyDenied { code, .. }
        } if code == "profile_flash_ranges_human_only"
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            agent,
            &IpcRequest::PatchSessionContext {
                session,
                context: bound_context,
            },
            &[]
        ),
        IpcResponse::Ok
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Human,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PermissionDenied { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::TunnelExchange {
                session,
                tunnel: 0,
                instance: 0,
                payload_len: 0,
            },
            &[],
        ),
        IpcResponse::Error {
            error: DaemonError::PermissionDenied { .. }
        }
    ));
    for request in [
        IpcRequest::SubmitApprovalDecision {
            req_id: 1,
            decision: ApprovalDecision::Allow,
        },
        IpcRequest::OverrideAgentPolicy {
            policy: AgentSafetyPolicy::default(),
        },
        IpcRequest::ShutdownDaemon { abandon: true },
        IpcRequest::ClearFlashDirty {
            session,
            acknowledge_inconsistent_flash: true,
        },
    ] {
        assert!(matches!(
            service.dispatch(PrincipalRole::Agent, agent, &request, &[]),
            IpcResponse::Error {
                error: DaemonError::PermissionDenied { .. }
            }
        ));
    }
}

#[test]
fn contract_04_fd_validation_instance_lock_and_human_approval() {
    let mut fds = [0; 2];
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    let pipe = unsafe { std::fs::File::from_raw_fd(fds[0]) };
    let _writer = unsafe { std::fs::File::from_raw_fd(fds[1]) };
    assert!(validate_bootstrap_fd(pipe.as_raw_fd()).is_ok());
    let regular = tempfile::tempfile().unwrap();
    assert!(validate_bootstrap_fd(regular.as_raw_fd()).is_err());

    let directory = tempfile::tempdir().unwrap();
    let lock_path = directory.path().join("probexd.lock");
    let first = acquire_instance_lock(&lock_path).unwrap();
    assert!(acquire_instance_lock(&lock_path).is_err());
    drop(first);

    let service = single_service(Duration::ZERO);
    let human = ClientId(10);
    attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    let events = service.subscribe_broker_events(ClientId(98));
    let requesting = service.clone();
    let handle = std::thread::spawn(move || {
        requesting.request_approval(
            ApprovalRequest {
                req_id: 0,
                tool: "request_human_elevation".into(),
                risk: ApprovalRisk::Control,
                summary: "approve elevation".into(),
                params: serde_json::json!({}),
                timeout_ms: 1000,
            },
            Duration::from_secs(1),
        )
    });
    let request = loop {
        if let BrokerEvent::ApprovalRequested { request } = events
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .as_ref()
        {
            break request.clone();
        }
    };
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::SubmitApprovalDecision {
                req_id: request.req_id,
                decision: ApprovalDecision::Allow,
            },
            &[]
        ),
        IpcResponse::ApprovalResolved { .. }
    ));
    assert_eq!(
        handle.join().unwrap().unwrap().1,
        ApprovalResolution::Allowed
    );
}

#[test]
fn contract_05_agent_policy_blocks_writes_power_bootloader_and_out_of_range_flash() {
    let policy = AgentSafetyPolicy {
        read_only: true,
        ..AgentSafetyPolicy::default()
    };
    let read_only = service_with(
        |_| Ok(ProbeKey::Serial("PXOB-READONLY".into())),
        policy,
        Duration::ZERO,
    );
    let agent = ClientId(1);
    assert!(matches!(
        read_only.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::Attach {
                probe_selector: "any".into(),
                target: 0,
                kind: LeaseKind::Agent,
                lease_type: LeaseType::Control,
                config: SessionConfig::default(),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PolicyDenied { code, .. }
        } if code == "agent_read_only"
    ));
    for request in [
        IpcRequest::AttachRaw {
            probe_selector: "any".into(),
            transport: probex_proto::TransportType::Jtag4Wire,
            clock_hz: 1_000_000,
            kind: LeaseKind::Agent,
            lease_type: LeaseType::Control,
        },
        IpcRequest::AttachArmSwd {
            probe_selector: "any".into(),
            clock_hz: 1_000_000,
            power_up: true,
            kind: LeaseKind::Agent,
            lease_type: LeaseType::Control,
        },
        IpcRequest::AttachArmJtag {
            probe_selector: "any".into(),
            clock_hz: 1_000_000,
            bypass_ir_bits: 0,
            power_up: true,
            kind: LeaseKind::Agent,
            lease_type: LeaseType::Control,
        },
    ] {
        assert!(matches!(
            read_only.dispatch(PrincipalRole::Agent, agent, &request, &[]),
            IpcResponse::Error {
                error: DaemonError::PolicyDenied { code, .. }
            } if code == "agent_read_only"
        ));
    }
    let session = attach(
        &read_only,
        PrincipalRole::Agent,
        agent,
        "any",
        LeaseType::Observe,
    );
    assert!(matches!(
        read_only.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::WriteMemory {
                session,
                addr: 0x2000_0000,
                len: 4,
            },
            &[0; 4]
        ),
        IpcResponse::Error {
            error: DaemonError::ControlLeaseRequired { .. }
        }
    ));

    let rpc_service = service_with(
        |_| Ok(ProbeKey::Serial("PXOB-READONLY-RPC".into())),
        AgentSafetyPolicy {
            read_only: true,
            ..AgentSafetyPolicy::default()
        },
        Duration::ZERO,
    );
    assert!(matches!(
        rpc_service.dispatch(
            PrincipalRole::Agent,
            ClientId(9),
            &IpcRequest::DaemonRpc {
                operation: "spi_execute".into(),
                payload: serde_json::json!({
                    "probe": "any",
                    "configs": [],
                    "steps": [],
                }),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PolicyDenied { code, .. }
        } if code == "agent_read_only"
    ));

    let service = service_with(
        |_| Ok(ProbeKey::Serial("PXOB-POLICY".into())),
        AgentSafetyPolicy {
            allowed_flash_ranges: Some(vec![AddressRange::new(0x8000_0000, 0x1000).unwrap()]),
            ..AgentSafetyPolicy::default()
        },
        Duration::ZERO,
    );
    let agent = ClientId(2);
    let session = attach(
        &service,
        PrincipalRole::Agent,
        agent,
        "any",
        LeaseType::Control,
    );
    let bound_context = probex_proto::SessionContext {
        flash_ranges: vec![AddressRange::new(0x8000_0000, 0x1000).unwrap()],
        ..probex_proto::SessionContext::default()
    };
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::PatchSessionContext {
                session,
                context: bound_context.clone(),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PolicyDenied { code, .. }
        } if code == "profile_flash_ranges_human_only"
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            agent,
            &IpcRequest::PatchSessionContext {
                session,
                context: bound_context,
            },
            &[]
        ),
        IpcResponse::Ok
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::SetElectrical {
                probe_selector: "any".into(),
                millivolts: 5000,
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PermissionDenied { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::EnterBootloader { session },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PermissionDenied { .. }
        }
    ));
    let plan = FlashPlan::RiscvXpi {
        manifest: "outside".into(),
        segments: vec![FlashSegment {
            address: 0x9000_0000,
            length: 4,
            erase: true,
        }],
    };
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Agent,
            agent,
            &IpcRequest::BeginFlashUpload {
                session,
                plan,
                total_bytes: 4,
                sha256: "00".repeat(32),
            },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::PolicyDenied { .. }
        }
    ));
}

#[test]
fn contract_06_probe_epoch_invalidates_old_session_ids() {
    let key = ProbeKey::Serial("PXOB-TEST".into());
    let service = single_service(Duration::ZERO);
    let human = ClientId(1);
    let first = attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    service.invalidate_probe(&key);
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume { session: first },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::SessionInvalidated {
                reason: SessionInvalidationReason::ProbeReconnected,
                ..
            }
        }
    ));
    let second = attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    assert_ne!(first, second);
}

#[test]
fn contract_07_flashing_and_strict_capture_block_external_probe_io() {
    let mut session = ProbeSession::new(
        SessionId(1),
        ProbeKey::Serial("PXOB-TEST".into()),
        probex_proto::ProbeEpoch(1),
        SessionMode::Riscv,
        probex_proto::TransportType::Jtag4Wire,
        1_000_000,
    );
    let client = ClientId(1);
    session
        .attach_client(client, PrincipalRole::Human, LeaseType::Control, 0)
        .unwrap();
    for state in [ProbeState::Flashing, ProbeState::PacedCaptureStrict] {
        session.state = state;
        for operation in [
            Operation::BackgroundRttNonIntrusive,
            Operation::NonIntrusiveMemoryRead,
        ] {
            assert!(matches!(
                session.check_permission(client, PrincipalRole::Human, operation),
                Err(DaemonError::Busy { .. })
            ));
        }
        assert!(session
            .check_permission(client, PrincipalRole::Human, Operation::CachedSnapshot)
            .is_ok());
    }
}

#[test]
fn contract_08_large_staging_and_cancel_dirty_gate() {
    let service = single_service(Duration::from_millis(5));
    let human = ClientId(1);
    let session = attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    let image = vec![0xA5; 17 * 1024 * 1024];
    let plan = FlashPlan::RiscvXpi {
        manifest: "large".into(),
        segments: vec![FlashSegment {
            address: 0x8000_0000,
            length: image.len() as u64,
            erase: true,
        }],
    };
    let sha = format!("{:x}", sha2::Sha256::digest(&image));
    let started = service.dispatch(
        PrincipalRole::Human,
        human,
        &IpcRequest::BeginFlashUpload {
            session,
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
    for (index, chunk) in image.chunks(4 * 1024 * 1024).enumerate() {
        let accepted = service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::UploadFlashChunk {
                tx_id,
                segment_idx: 0,
                offset: (index * 4 * 1024 * 1024) as u64,
                len: chunk.len() as u32,
            },
            chunk,
        );
        assert!(matches!(accepted, IpcResponse::FlashUploadAccepted { .. }));
    }
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::CommitFlashTransaction { tx_id },
            &[]
        ),
        IpcResponse::FlashOutcome {
            outcome: FlashOutcome::Completed { verified: true, .. }
        }
    ));

    let image = [9u8; 8];
    let tx_id = upload_plan(&service, human, session, two_segment_flash(&image), &image);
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
    let _ = events.recv_timeout(Duration::from_secs(1)).unwrap();
    service.cancel_flash_transaction(tx_id);
    assert!(matches!(
        handle.join().unwrap(),
        IpcResponse::FlashOutcome {
            outcome: FlashOutcome::AbortedDirty { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume { session },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::TargetFlashDirty { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::ClearFlashDirty {
                session,
                acknowledge_inconsistent_flash: true,
            },
            &[]
        ),
        IpcResponse::Ok
    ));
}

#[test]
fn contract_09_disconnect_during_commit_cleans_and_keeps_dirty_gate() {
    let service = single_service(Duration::from_millis(20));
    let human = ClientId(1);
    let session = attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    let image = [7u8; 8];
    let tx_id = upload_plan(&service, human, session, two_segment_flash(&image), &image);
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
    let _ = events.recv_timeout(Duration::from_secs(1)).unwrap();
    service.cancel_flash_transaction(tx_id);
    service.disconnect_client(human);
    assert!(matches!(
        handle.join().unwrap(),
        IpcResponse::FlashOutcome {
            outcome: FlashOutcome::AbortedDirty { .. }
        }
    ));
}

#[test]
fn contract_10_tier1_cancel_and_telemetry_are_fast_and_lossless_for_exports() {
    let ring = Arc::new(RttRing::new(64 * 1024));
    let cancel = Arc::new(AtomicBool::new(false));
    let worker_ring = ring.clone();
    let worker_cancel = cancel.clone();
    let handle = std::thread::spawn(move || {
        worker_ring.wait_for_pattern("never", false, None, Duration::from_secs(5), &worker_cancel)
    });
    let started = Instant::now();
    cancel.store(true, Ordering::Release);
    assert_eq!(handle.join().unwrap().status, RttReadStatus::Cancelled);
    assert!(started.elapsed() < Duration::from_millis(200));

    let telemetry = TelemetryBus::default();
    let started = Instant::now();
    for value in 0..10_000 {
        telemetry.publish(probex_proto::TelemetryBatch {
            view_id: 1,
            samples: serde_json::json!(value),
        });
    }
    assert!(started.elapsed() < Duration::from_millis(200));
    assert_eq!(
        telemetry.latest().unwrap().1.samples,
        serde_json::json!(9999)
    );
}

#[test]
fn contract_11_control_queue_is_bounded_and_ping_pong_preserves_request_id() {
    let bus = ControlBus::new(1, 32, Duration::ZERO);
    let _receiver = bus.subscribe(ClientId(1));
    let event = BrokerEvent::AgentActivity {
        op_id: 1,
        agent_name: "agent".into(),
        tool: "tool".into(),
        summary: "summary".into(),
        phase: "started".into(),
    };
    assert!(bus.publish(event.clone()).is_empty());
    assert_eq!(bus.publish(event), vec![ClientId(1)]);
    let ping = Frame::new(MessageKind::Ping, 7, Vec::new(), Vec::new()).unwrap();
    let pong = Frame::new(
        MessageKind::Pong,
        ping.header.req_id,
        Vec::new(),
        Vec::new(),
    )
    .unwrap();
    assert_eq!(pong.header.req_id, 7);
}

#[test]
fn contract_12_rtt_generation_and_overrun_are_exact() {
    let ring = RttRing::new(64 * 1024);
    ring.write(&[1, 2, 3]);
    let generation = ring.reset();
    assert_eq!(
        ring.read(Some(generation - 1), Some(0), 8).status,
        RttReadStatus::GenerationChanged
    );
    ring.write(b"abcdef");
    let cursor = ring.read(Some(generation), Some(0), 3).next_cursor;
    ring.write(&vec![0; 128 * 1024]);
    let dropped = ring.read(Some(generation), Some(cursor), 8);
    assert!(dropped.dropped_bytes > 0);
}

#[test]
fn contract_13_shutdown_refuses_flash_then_abandon_succeeds() {
    let service = single_service(Duration::from_millis(20));
    let human = ClientId(1);
    let session = attach(
        &service,
        PrincipalRole::Human,
        human,
        "any",
        LeaseType::Control,
    );
    let image = [3u8; 8];
    let tx_id = upload_plan(&service, human, session, two_segment_flash(&image), &image);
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
    let _ = events.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Shutdown { abandon: false },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::ShutdownRefused { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Shutdown { abandon: true },
            &[]
        ),
        IpcResponse::Ok
    ));
    service.cancel_flash_transaction(tx_id);
    let _ = handle.join().unwrap();
    assert!(service.shutdown_requested());
}

#[test]
fn contract_14_two_probes_remain_isolated_across_fault_and_reconnect() {
    let service = service_with(
        |selector| {
            Ok(ProbeKey::Serial(
                match selector {
                    "probe-a" => "PXOB-A",
                    "probe-b" => "PXOB-B",
                    _ => "PXOB-OTHER",
                }
                .into(),
            ))
        },
        AgentSafetyPolicy::default(),
        Duration::from_millis(20),
    );
    let human = ClientId(1);
    let a = attach(
        &service,
        PrincipalRole::Human,
        human,
        "probe-a",
        LeaseType::Control,
    );
    let b = attach(
        &service,
        PrincipalRole::Human,
        human,
        "probe-b",
        LeaseType::Control,
    );
    let image = [5u8; 8];
    let tx_id = upload_plan(&service, human, a, two_segment_flash(&image), &image);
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
    let _ = events.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume { session: b },
            &[]
        ),
        IpcResponse::Ok
    ));
    service.invalidate_probe(&ProbeKey::Serial("PXOB-A".into()));
    service.cancel_flash_transaction(tx_id);
    let _ = handle.join().unwrap();
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume { session: a },
            &[]
        ),
        IpcResponse::Error {
            error: DaemonError::SessionInvalidated { .. }
        }
    ));
    assert!(matches!(
        service.dispatch(
            PrincipalRole::Human,
            human,
            &IpcRequest::Resume { session: b },
            &[]
        ),
        IpcResponse::Ok
    ));
}

#[cfg(feature = "cortex-flash")]
#[test]
fn contract_15_real_subprocess_human_bootstrap_reaches_pxd1() {
    let daemon = env!("CARGO_BIN_EXE_probexd");
    let runtime = tempfile::tempdir().unwrap();
    let (mut parent, child) = UnixStream::pair().unwrap();
    let child_fd = child.into_raw_fd();
    make_inheritable(child_fd);
    let stderr_path = runtime.path().join("probexd.stderr");
    let stderr = std::fs::File::create(&stderr_path).unwrap();
    let mut command = Command::new(daemon);
    command
        .env("XDG_RUNTIME_DIR", runtime.path())
        .arg("--human-bootstrap-fd")
        .arg(child_fd.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr));
    let mut child_process = command.spawn().unwrap();
    unsafe {
        libc::close(child_fd);
    }
    let hello = probex_proto::DaemonHello {
        protocol_version: probex_runtime::ipc::auth::PXD1_PROTOCOL_VERSION,
        client_name: "bootstrap-test".into(),
        peer_pid: Some(std::process::id()),
        auth: probex_proto::DaemonClientAuth::Observer,
    };
    if let Err(error) = write_frame(
        &mut parent,
        &Frame::new(
            MessageKind::Hello,
            0,
            serde_json::to_vec(&hello).unwrap(),
            Vec::new(),
        )
        .unwrap(),
    ) {
        std::thread::sleep(Duration::from_millis(200));
        if child_process.try_wait().ok().flatten().is_none() {
            let _ = child_process.kill();
            let _ = child_process.wait();
        }
        let stderr = std::fs::read_to_string(&stderr_path).unwrap_or_default();
        panic!("bootstrap hello write failed: {error}; child stderr: {stderr}");
    }
    let ack = match read_frame_ready(&mut parent, Duration::from_secs(5)) {
        Ok(frame) => frame,
        Err(error) => {
            std::thread::sleep(Duration::from_millis(200));
            if child_process.try_wait().ok().flatten().is_none() {
                let _ = child_process.kill();
                let _ = child_process.wait();
            }
            let stderr = std::fs::read_to_string(&stderr_path).unwrap_or_default();
            panic!("bootstrap handshake failed: {error}; child stderr: {stderr}");
        }
    };
    assert_eq!(ack.header.kind, MessageKind::HelloAck);
    let ack: probex_proto::DaemonHelloAck = serde_json::from_slice(&ack.json).unwrap();
    assert_eq!(ack.role, PrincipalRole::Human);
    assert_eq!(ack.daemon_pid, child_process.id());
    assert_eq!(ack.bootstrap_mode, probex_proto::BootstrapMode::ManagedPipe);
    let _ = child_process.kill();
    let _ = child_process.wait();
}

#[cfg(feature = "cortex-flash")]
fn read_frame_ready(stream: &mut UnixStream, timeout: Duration) -> std::io::Result<Frame> {
    let mut pollfd = libc::pollfd {
        fd: stream.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as i32;
    let ready = unsafe { libc::poll(&mut pollfd, 1, timeout_ms) };
    if ready < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if ready == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "timed out waiting for probexd frame",
        ));
    }
    read_frame(stream)
}

#[cfg(feature = "cortex-flash")]
fn make_inheritable(fd: std::os::fd::RawFd) {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    assert!(flags >= 0);
    let result = unsafe { libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) };
    assert_eq!(result, 0);
}

#[cfg(feature = "cortex-flash")]
fn wait_for_exit(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(feature = "cortex-flash")]
#[test]
fn contract_16_bootstrap_policy_and_singleton_lock_reject_unsafe_startup() {
    let daemon = env!("CARGO_BIN_EXE_probexd");
    let runtime = tempfile::tempdir().unwrap();
    let config = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(config.path().join("ProbeX")).unwrap();
    std::fs::write(
        config.path().join("ProbeX/daemon-policy.toml"),
        "allow_adhoc_human_bootstrap = false\n",
    )
    .unwrap();
    let (_parent, child) = UnixStream::pair().unwrap();
    let child_fd = child.into_raw_fd();
    make_inheritable(child_fd);
    let stderr_path = runtime.path().join("rejected.stderr");
    let stderr = std::fs::File::create(&stderr_path).unwrap();
    let mut command = Command::new(daemon);
    command
        .env("XDG_RUNTIME_DIR", runtime.path())
        .env("XDG_CONFIG_HOME", config.path())
        .arg("--human-bootstrap-fd")
        .arg(child_fd.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr));
    let mut rejected = command.spawn().unwrap();
    unsafe {
        libc::close(child_fd);
    }
    let status = wait_for_exit(&mut rejected, Duration::from_secs(2));
    if status.is_none() {
        let _ = rejected.kill();
    }
    let _ = rejected.wait();
    let stderr = std::fs::read_to_string(&stderr_path).unwrap_or_default();
    assert!(status.is_some());
    assert!(!status.unwrap().success());
    assert!(stderr.contains("human bootstrap is disabled"));

    let second_runtime = tempfile::tempdir().unwrap();
    let (_parent, child) = UnixStream::pair().unwrap();
    let child_fd = child.into_raw_fd();
    make_inheritable(child_fd);
    let mut first_command = Command::new(daemon);
    first_command
        .env("XDG_RUNTIME_DIR", second_runtime.path())
        .arg("--human-bootstrap-fd")
        .arg(child_fd.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut first = first_command.spawn().unwrap();
    unsafe {
        libc::close(child_fd);
    }
    let socket = second_runtime.path().join("probex/probexd.sock");
    let deadline = Instant::now() + Duration::from_secs(2);
    while !socket.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let duplicate = Command::new(daemon)
        .env("XDG_RUNTIME_DIR", second_runtime.path())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
        .wait_with_output()
        .unwrap();
    assert!(!duplicate.status.success());
    assert!(String::from_utf8_lossy(&duplicate.stderr).contains("another probexd instance"));
    let _ = first.kill();
    let _ = first.wait();
}

#[test]
fn contract_17_dirty_flash_allows_halt_reset_but_not_execution_or_implicit_clear() {
    let mut session = ProbeSession::new(
        SessionId(1),
        ProbeKey::Serial("PXOB-TEST".into()),
        probex_proto::ProbeEpoch(1),
        SessionMode::Riscv,
        probex_proto::TransportType::Jtag4Wire,
        1_000_000,
    );
    let human = ClientId(1);
    session
        .attach_client(human, PrincipalRole::Human, LeaseType::Control, 0)
        .unwrap();
    session.mark_aborted_dirty(
        vec![AddressRange::new(0x8000_0000, 0x1000).unwrap()],
        vec![],
        "cancelled flash",
    );
    assert!(session
        .check_permission(human, PrincipalRole::Human, Operation::HaltOrFlash)
        .is_ok());
    assert!(session.flash_integrity.is_dirty());
    assert!(matches!(
        session.check_permission(
            human,
            PrincipalRole::Human,
            Operation::ResumeStepOrStrictCapture
        ),
        Err(DaemonError::TargetFlashDirty { .. })
    ));
    assert!(session
        .check_permission(human, PrincipalRole::Human, Operation::ClearFlashDirty)
        .is_ok());
    assert!(session.flash_integrity.is_dirty());
}
