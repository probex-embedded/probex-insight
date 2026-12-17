// SPDX-License-Identifier: BSD-3-Clause

//! Daemon-authoritative enforcement of Agent safety limits.

use probex_proto::{
    AddressRange, AgentSafetyPolicy, DaemonError, IpcRequest, LeaseType, PrincipalRole,
};

pub fn authorize(
    principal: PrincipalRole,
    policy: &AgentSafetyPolicy,
    request: &IpcRequest,
    profile_flash_ranges: &[AddressRange],
) -> Result<(), DaemonError> {
    if request_requires_human(request) && principal != PrincipalRole::Human {
        return Err(DaemonError::PermissionDenied {
            reason: format!("{} requires an authenticated Human", request.name()),
        });
    }
    if principal == PrincipalRole::ObserverOnly && request_mutates(request) {
        return Err(DaemonError::PermissionDenied {
            reason: "ObserverOnly connections are restricted to read and observe operations".into(),
        });
    }
    if principal != PrincipalRole::Agent {
        return Ok(());
    }
    if policy.read_only && request_mutates(request) {
        return Err(DaemonError::PolicyDenied {
            code: "agent_read_only".into(),
            reason: format!("{} is blocked by the Agent read-only lock", request.name()),
        });
    }
    match request {
        IpcRequest::Attach { lease_type, .. }
            if policy.read_only && *lease_type == LeaseType::Control =>
        {
            Err(DaemonError::PolicyDenied {
                code: "agent_read_only".into(),
                reason: "read-only Agents may request only Observe leases".into(),
            })
        }
        IpcRequest::FlashEraseChip { .. } if !policy.allow_erase_chip => {
            Err(DaemonError::PolicyDenied {
                code: "erase_chip_not_allowed".into(),
                reason: "chip erase requires explicit Human approval or allow_erase_chip".into(),
            })
        }
        IpcRequest::SetElectrical { millivolts, .. }
            if !policy.allow_power_control || *millivolts > policy.max_voltage_mv =>
        {
            Err(DaemonError::PermissionDenied {
                reason: format!(
                    "Agent power control is limited to <= {} mV and requires allow_power_control",
                    policy.max_voltage_mv
                ),
            })
        }
        IpcRequest::EnterBootloader { .. } if !policy.allow_bootloader => {
            Err(DaemonError::PermissionDenied {
                reason: "enter_bootloader requires explicit Human approval or allow_bootloader"
                    .into(),
            })
        }
        IpcRequest::BeginFlashUpload { plan, .. } => {
            let ranges = plan.ranges().ok_or_else(|| DaemonError::InvalidArgument {
                message: "flash plan ranges overflow".into(),
            })?;
            if !policy.custom_flash_ranges_allow_all(&ranges, profile_flash_ranges) {
                return Err(DaemonError::PolicyDenied {
                    code: "flash_range_not_allowed".into(),
                    reason: "flash plan exceeds the Agent's allowed target/profile ranges".into(),
                });
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn request_requires_human(request: &IpcRequest) -> bool {
    matches!(
        request,
        IpcRequest::ClearFlashDirty { .. }
            | IpcRequest::SubmitApprovalDecision { .. }
            | IpcRequest::OverrideAgentPolicy { .. }
            | IpcRequest::PreemptControl { .. }
            | IpcRequest::ShutdownDaemon { .. }
            | IpcRequest::Shutdown { .. }
            | IpcRequest::TunnelExchange { .. }
            | IpcRequest::TunnelExchangeStream { .. }
            | IpcRequest::TunnelExchangeDeferred { .. }
    )
}

fn request_mutates(request: &IpcRequest) -> bool {
    let observe_only = matches!(
        request,
        IpcRequest::ObserveSession { .. }
            | IpcRequest::RequestLease {
                lease_type: LeaseType::Observe,
                ..
            }
            | IpcRequest::Attach {
                lease_type: LeaseType::Observe,
                ..
            }
            | IpcRequest::AttachRaw {
                lease_type: LeaseType::Observe,
                ..
            }
            | IpcRequest::AttachArmSwd {
                lease_type: LeaseType::Observe,
                ..
            }
            | IpcRequest::AttachArmJtag {
                lease_type: LeaseType::Observe,
                ..
            }
    );
    if observe_only {
        return false;
    }
    !matches!(
        request,
        IpcRequest::GetStopSnapshot { .. }
            | IpcRequest::GetState { .. }
            | IpcRequest::Status { .. }
            | IpcRequest::ListProbes
            | IpcRequest::ListSessions
            | IpcRequest::ProbeCapabilities { .. }
            | IpcRequest::ProbeStatusQuery { .. }
            | IpcRequest::ReadMemory { .. }
            | IpcRequest::ReadRamWordsSba { .. }
            | IpcRequest::ReadCodeMemory { .. }
            | IpcRequest::ReadRegistersBatch { .. }
            | IpcRequest::ReadRegistersWide { .. }
            | IpcRequest::ListBreakpoints { .. }
            | IpcRequest::ListWatchpoints { .. }
            | IpcRequest::RttScan { .. }
            | IpcRequest::RttChannels { .. }
            | IpcRequest::RttStatus { .. }
            | IpcRequest::Logs { .. }
            | IpcRequest::GetSessionContext { .. }
            | IpcRequest::SubscribeBrokerEvents
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{FlashPlan, FlashSegment, SessionId};

    fn plan(address: u64, length: u64) -> FlashPlan {
        FlashPlan::RiscvXpi {
            manifest: "test".into(),
            segments: vec![FlashSegment {
                address,
                length,
                erase: true,
            }],
        }
    }

    #[test]
    fn read_only_agent_cannot_write_but_observer_can_read() {
        let policy = AgentSafetyPolicy {
            read_only: true,
            ..AgentSafetyPolicy::default()
        };
        let write = IpcRequest::WriteMemory {
            session: SessionId(1),
            addr: 0x2000_0000,
            len: 4,
        };
        assert!(matches!(
            authorize(PrincipalRole::Agent, &policy, &write, &[]),
            Err(DaemonError::PolicyDenied { code, .. }) if code == "agent_read_only"
        ));
        let read = IpcRequest::ReadMemory {
            session: SessionId(1),
            addr: 0x2000_0000,
            len: 4,
        };
        assert!(authorize(PrincipalRole::ObserverOnly, &policy, &read, &[]).is_ok());
    }

    #[test]
    fn read_only_agent_can_observe_but_not_attach_control() {
        let policy = AgentSafetyPolicy {
            read_only: true,
            ..AgentSafetyPolicy::default()
        };
        let control = IpcRequest::Attach {
            probe_selector: "any".into(),
            target: 0,
            kind: probex_proto::LeaseKind::Agent,
            lease_type: LeaseType::Control,
            config: probex_proto::SessionConfig::default(),
        };
        assert!(matches!(
            authorize(PrincipalRole::Agent, &policy, &control, &[]),
            Err(DaemonError::PolicyDenied { code, .. }) if code == "agent_read_only"
        ));
        let observe = IpcRequest::Attach {
            probe_selector: "any".into(),
            target: 0,
            kind: probex_proto::LeaseKind::Agent,
            lease_type: LeaseType::Observe,
            config: probex_proto::SessionConfig::default(),
        };
        assert!(authorize(PrincipalRole::Agent, &policy, &observe, &[]).is_ok());
    }

    #[test]
    fn raw_tunnel_exchange_is_human_only() {
        let policy = AgentSafetyPolicy::default();
        for request in [
            IpcRequest::TunnelExchange {
                session: SessionId(1),
                tunnel: 0,
                instance: 0,
                payload_len: 0,
            },
            IpcRequest::TunnelExchangeStream {
                session: SessionId(1),
                tunnel: 0,
                payload_len: 0,
            },
            IpcRequest::TunnelExchangeDeferred {
                session: SessionId(1),
                tunnel: 0,
                payloads: Vec::new(),
            },
        ] {
            assert!(matches!(
                authorize(PrincipalRole::Agent, &policy, &request, &[]),
                Err(DaemonError::PermissionDenied { .. })
            ));
            assert!(authorize(PrincipalRole::Human, &policy, &request, &[]).is_ok());
        }
    }

    #[test]
    fn flash_allowlist_is_required_and_cannot_be_replaced_by_the_profile() {
        let profile = [AddressRange::new(0x0800_0000, 0x20_000).unwrap()];
        let policy = AgentSafetyPolicy {
            allowed_flash_ranges: Some(vec![AddressRange::new(0x0800_0000, 0x1000).unwrap()]),
            ..AgentSafetyPolicy::default()
        };
        let inside = IpcRequest::BeginFlashUpload {
            session: SessionId(1),
            plan: plan(0x0800_0000, 0x100),
            total_bytes: 0x100,
            sha256: "00".repeat(32),
        };
        assert!(authorize(PrincipalRole::Agent, &policy, &inside, &profile).is_ok());
        let outside = IpcRequest::BeginFlashUpload {
            session: SessionId(1),
            plan: plan(0x0800_1000, 0x100),
            total_bytes: 0x100,
            sha256: "00".repeat(32),
        };
        assert!(matches!(
            authorize(PrincipalRole::Agent, &policy, &outside, &profile),
            Err(DaemonError::PolicyDenied { code, .. }) if code == "flash_range_not_allowed"
        ));
    }

    #[test]
    fn default_policy_still_requires_the_bound_profile_ranges() {
        let profile = [AddressRange::new(0x0800_0000, 0x20_000).unwrap()];
        let policy = AgentSafetyPolicy::default();
        let inside = IpcRequest::BeginFlashUpload {
            session: SessionId(1),
            plan: plan(0x0800_0000, 0x100),
            total_bytes: 0x100,
            sha256: "00".repeat(32),
        };
        assert!(authorize(PrincipalRole::Agent, &policy, &inside, &profile).is_ok());
        let outside = IpcRequest::BeginFlashUpload {
            session: SessionId(1),
            plan: plan(0x0900_0000, 0x100),
            total_bytes: 0x100,
            sha256: "00".repeat(32),
        };
        assert!(matches!(
            authorize(PrincipalRole::Agent, &policy, &outside, &profile),
            Err(DaemonError::PolicyDenied { code, .. }) if code == "flash_range_not_allowed"
        ));
    }

    #[test]
    fn agent_cannot_clear_dirty_flash_or_change_policy() {
        let policy = AgentSafetyPolicy::default();
        for request in [
            IpcRequest::ClearFlashDirty {
                session: SessionId(1),
                acknowledge_inconsistent_flash: true,
            },
            IpcRequest::OverrideAgentPolicy {
                policy: AgentSafetyPolicy::default(),
            },
        ] {
            assert!(matches!(
                authorize(PrincipalRole::Agent, &policy, &request, &[]),
                Err(DaemonError::PermissionDenied { .. })
            ));
        }
    }
}
