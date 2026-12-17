// SPDX-License-Identifier: BSD-3-Clause

//! Per-probe exclusive state and multi-client lease membership.

use std::collections::BTreeSet;

use probex_proto::{
    AddressRange, ClientId, CoreKey, DaemonError, FlashIntegrity, LeaseKind, LeaseType,
    PrincipalRole, ProbeEpoch, ProbeKey, SessionContext, SessionId, TransportType,
};

use super::SessionMode;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeState {
    Idle,
    DebugSession,
    RawTap,
    SpiActive,
    GpioActive,
    Flashing,
    PacedCaptureStrict,
    FaultedDisconnected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
    CachedSnapshot,
    ProbeStatus,
    BackgroundRttNonIntrusive,
    BackgroundRttIntrusive,
    NonIntrusiveMemoryRead,
    IntrusiveMemoryRead,
    ControlWrite,
    ResumeStepOrStrictCapture,
    HaltOrFlash,
    ClearFlashDirty,
    ElectricalOrBootloader,
    Shutdown { abandon: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ControlHolder {
    pub client: ClientId,
    pub kind: LeaseKind,
    pub since: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseGrant {
    Observer,
    Control,
    PreemptedAgent { previous: ClientId },
}

#[derive(Debug, Clone)]
pub struct ProbeSession {
    pub session_id: SessionId,
    pub probe: ProbeKey,
    pub epoch: ProbeEpoch,
    pub mode: SessionMode,
    pub transport: TransportType,
    pub clock_hz: u32,
    pub state: ProbeState,
    pub control_holder: Option<ControlHolder>,
    pub observers: BTreeSet<ClientId>,
    pub auxiliary_holder: Option<ClientId>,
    pub flash_integrity: FlashIntegrity,
    pub context: SessionContext,
    pub breakpoints_invalidated: bool,
    pub rtt_invalidated: bool,
}

impl ProbeSession {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        session_id: SessionId,
        probe: ProbeKey,
        epoch: ProbeEpoch,
        mode: SessionMode,
        transport: TransportType,
        clock_hz: u32,
    ) -> Self {
        Self {
            session_id,
            probe,
            epoch,
            mode,
            transport,
            clock_hz,
            state: ProbeState::DebugSession,
            control_holder: None,
            observers: BTreeSet::new(),
            auxiliary_holder: None,
            flash_integrity: FlashIntegrity::Clean,
            context: SessionContext::default(),
            breakpoints_invalidated: false,
            rtt_invalidated: false,
        }
    }

    pub fn attach_client(
        &mut self,
        client: ClientId,
        role: PrincipalRole,
        lease: LeaseType,
        at: u64,
    ) -> Result<LeaseGrant, DaemonError> {
        if self.state != ProbeState::DebugSession {
            return Err(DaemonError::InvalidState {
                state: probex_proto::TargetState::Uncertain,
                operation: format!("attach in {:?}", self.state),
            });
        }
        if !role.can_acquire(lease) {
            return Err(DaemonError::PermissionDenied {
                reason: "ObserverOnly may request only an observe lease".into(),
            });
        }
        if lease == LeaseType::Observe {
            self.observers.insert(client);
            return Ok(LeaseGrant::Observer);
        }

        let kind = role.lease_kind().expect("control-capable role");
        match self.control_holder {
            None => {
                self.observers.remove(&client);
                self.control_holder = Some(ControlHolder {
                    client,
                    kind,
                    since: at,
                });
                Ok(LeaseGrant::Control)
            }
            Some(holder) if holder.client == client => Ok(LeaseGrant::Control),
            Some(holder) if kind == LeaseKind::Human && holder.kind == LeaseKind::Agent => {
                self.observers.insert(holder.client);
                self.observers.remove(&client);
                self.control_holder = Some(ControlHolder {
                    client,
                    kind,
                    since: at,
                });
                Ok(LeaseGrant::PreemptedAgent {
                    previous: holder.client,
                })
            }
            Some(holder) => Err(DaemonError::ControlLeaseConflict {
                holder: format!("client:{}", holder.client.0),
                kind: holder.kind,
            }),
        }
    }

    pub fn detach_client(&mut self, client: ClientId) {
        self.observers.remove(&client);
        if self
            .control_holder
            .is_some_and(|holder| holder.client == client)
        {
            self.control_holder = None;
        }
        if self.auxiliary_holder == Some(client) {
            self.auxiliary_holder = None;
        }
        if self.is_empty() && self.state == ProbeState::DebugSession {
            self.state = ProbeState::Idle;
        }
    }

    pub fn release_control(&mut self, client: ClientId) {
        if self
            .control_holder
            .is_some_and(|holder| holder.client == client)
        {
            self.control_holder = None;
        }
        if self.is_empty() && self.state == ProbeState::DebugSession {
            self.state = ProbeState::Idle;
        }
    }

    pub fn is_empty(&self) -> bool {
        self.control_holder.is_none()
            && self.observers.is_empty()
            && self.auxiliary_holder.is_none()
    }

    pub fn is_control_holder(&self, client: ClientId) -> bool {
        self.control_holder
            .is_some_and(|holder| holder.client == client)
    }

    pub fn is_member(&self, client: ClientId) -> bool {
        self.is_control_holder(client)
            || self.observers.contains(&client)
            || self.auxiliary_holder == Some(client)
    }

    pub fn check_permission(
        &self,
        client: ClientId,
        role: PrincipalRole,
        operation: Operation,
    ) -> Result<(), DaemonError> {
        if !self.is_member(client) {
            return Err(DaemonError::PermissionDenied {
                reason: "client is not a member of this probe session".into(),
            });
        }
        let control = self.is_control_holder(client);
        let other_clients = self.observers.len()
            + usize::from(control)
            + usize::from(
                self.control_holder
                    .is_some_and(|holder| holder.client != client),
            );
        let dirty = self.flash_integrity.is_dirty();
        match operation {
            Operation::CachedSnapshot => match self.state {
                ProbeState::DebugSession
                | ProbeState::Flashing
                | ProbeState::PacedCaptureStrict => Ok(()),
                _ => invalid_state(self.state, "cached snapshot"),
            },
            Operation::ProbeStatus => match self.state {
                ProbeState::Idle | ProbeState::DebugSession => Ok(()),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("probe status"),
                ProbeState::RawTap | ProbeState::SpiActive | ProbeState::GpioActive => {
                    require_aux_holder(self, client, "probe status")
                }
                ProbeState::FaultedDisconnected => busy("probe status"),
            },
            Operation::BackgroundRttNonIntrusive => match self.state {
                ProbeState::DebugSession if dirty => target_dirty(&self.flash_integrity),
                ProbeState::DebugSession => Ok(()),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("background RTT"),
                ProbeState::RawTap | ProbeState::SpiActive | ProbeState::GpioActive => {
                    Err(DaemonError::Firmware {
                        status: probex_proto::FirmwareStatus::ResourceConflict,
                        tunnel: probex_proto::TUNNEL_GPIO,
                        opcode: 0,
                        message: "RTT requires a debug session".into(),
                    })
                }
                _ => invalid_state(self.state, "background RTT"),
            },
            Operation::BackgroundRttIntrusive => match self.state {
                ProbeState::DebugSession if dirty => target_dirty(&self.flash_integrity),
                ProbeState::DebugSession if control => Ok(()),
                ProbeState::DebugSession => self.control_required(),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("intrusive RTT"),
                _ => invalid_state(self.state, "intrusive RTT"),
            },
            Operation::NonIntrusiveMemoryRead => match self.state {
                ProbeState::DebugSession => Ok(()),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("memory read"),
                ProbeState::RawTap | ProbeState::SpiActive | ProbeState::GpioActive => {
                    Err(DaemonError::Firmware {
                        status: probex_proto::FirmwareStatus::ResourceConflict,
                        tunnel: probex_proto::TUNNEL_GPIO,
                        opcode: 0,
                        message: "memory access requires a debug session".into(),
                    })
                }
                _ => invalid_state(self.state, "memory read"),
            },
            Operation::IntrusiveMemoryRead | Operation::ControlWrite => match self.state {
                ProbeState::DebugSession if !control => self.control_required(),
                ProbeState::DebugSession => Ok(()),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("target access"),
                ProbeState::RawTap | ProbeState::SpiActive | ProbeState::GpioActive => {
                    Err(DaemonError::Firmware {
                        status: probex_proto::FirmwareStatus::ResourceConflict,
                        tunnel: probex_proto::TUNNEL_GPIO,
                        opcode: 0,
                        message: "target access requires a debug session".into(),
                    })
                }
                _ => invalid_state(self.state, "target access"),
            },
            Operation::ResumeStepOrStrictCapture => match self.state {
                ProbeState::DebugSession if dirty => target_dirty(&self.flash_integrity),
                ProbeState::DebugSession if !control => self.control_required(),
                ProbeState::DebugSession => Ok(()),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("execution control"),
                _ => invalid_state(self.state, "execution control"),
            },
            Operation::HaltOrFlash => match self.state {
                ProbeState::DebugSession if !control => self.control_required(),
                ProbeState::DebugSession => Ok(()),
                ProbeState::Flashing | ProbeState::PacedCaptureStrict => busy("halt/flash"),
                _ => invalid_state(self.state, "halt/flash"),
            },
            Operation::ClearFlashDirty => {
                if role != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "only an authenticated Human may clear dirty flash state".into(),
                    });
                }
                match self.state {
                    ProbeState::DebugSession if !control => self.control_required(),
                    ProbeState::DebugSession if dirty => Ok(()),
                    ProbeState::DebugSession => Err(DaemonError::InvalidState {
                        state: probex_proto::TargetState::Uncertain,
                        operation: "clear_flash_dirty on clean flash".into(),
                    }),
                    ProbeState::Flashing | ProbeState::PacedCaptureStrict => {
                        busy("clear flash dirty")
                    }
                    _ => invalid_state(self.state, "clear flash dirty"),
                }
            }
            Operation::ElectricalOrBootloader => {
                if role != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "electrical and bootloader control require Human authentication"
                            .into(),
                    });
                }
                match self.state {
                    ProbeState::Idle => Ok(()),
                    ProbeState::DebugSession if control && other_clients == 0 => Ok(()),
                    ProbeState::DebugSession => busy("electrical/bootloader control"),
                    ProbeState::Flashing | ProbeState::PacedCaptureStrict => {
                        busy("electrical/bootloader control")
                    }
                    ProbeState::RawTap | ProbeState::SpiActive | ProbeState::GpioActive => {
                        busy("electrical/bootloader control")
                    }
                    ProbeState::FaultedDisconnected => busy("electrical/bootloader control"),
                }
            }
            Operation::Shutdown { abandon } => {
                if role != PrincipalRole::Human {
                    return Err(DaemonError::PermissionDenied {
                        reason: "daemon shutdown requires Human authentication".into(),
                    });
                }
                match self.state {
                    ProbeState::Flashing if !abandon => Err(DaemonError::ShutdownRefused {
                        reason: "flash transaction is atomic".into(),
                    }),
                    ProbeState::PacedCaptureStrict => Ok(()),
                    ProbeState::FaultedDisconnected => Ok(()),
                    _ => Ok(()),
                }
            }
        }
    }

    pub fn mark_aborted_dirty(
        &mut self,
        erased_ranges: Vec<AddressRange>,
        programmed_ranges: Vec<AddressRange>,
        reason: impl Into<String>,
    ) {
        self.flash_integrity =
            FlashIntegrity::aborted_dirty(erased_ranges, programmed_ranges, reason);
        self.breakpoints_invalidated = true;
        self.rtt_invalidated = true;
    }

    pub fn mark_clean(&mut self) {
        self.flash_integrity = FlashIntegrity::Clean;
        self.breakpoints_invalidated = false;
        self.rtt_invalidated = false;
    }

    pub fn core_context(&self, core: CoreKey) -> Option<&probex_proto::CoreContext> {
        self.context.cores.get(&core)
    }

    fn control_required(&self) -> Result<(), DaemonError> {
        Err(DaemonError::ControlLeaseRequired {
            session: self.session_id.0,
        })
    }
}

fn require_aux_holder(
    session: &ProbeSession,
    client: ClientId,
    operation: &str,
) -> Result<(), DaemonError> {
    if session.auxiliary_holder == Some(client) {
        Ok(())
    } else {
        Err(DaemonError::InvalidState {
            state: probex_proto::TargetState::Uncertain,
            operation: format!("{operation} for non-holder in {:?}", session.state),
        })
    }
}

fn busy(operation: &str) -> Result<(), DaemonError> {
    Err(DaemonError::Busy {
        operation: operation.into(),
    })
}

fn target_dirty(integrity: &FlashIntegrity) -> Result<(), DaemonError> {
    let FlashIntegrity::AbortedDirty {
        erased_ranges,
        programmed_ranges,
        ..
    } = integrity
    else {
        return Ok(());
    };
    Err(DaemonError::TargetFlashDirty {
        erased_ranges: erased_ranges.clone(),
        programmed_ranges: programmed_ranges.clone(),
        recovery_hint:
            "reflash the dirty range or have an authenticated Human clear the dirty gate".into(),
    })
}

fn invalid_state(state: ProbeState, operation: &str) -> Result<(), DaemonError> {
    Err(DaemonError::InvalidState {
        state: probex_proto::TargetState::Uncertain,
        operation: format!("{operation} in {state:?}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> ProbeSession {
        ProbeSession::new(
            SessionId(1),
            ProbeKey::Serial("PXOB-TEST".into()),
            ProbeEpoch(1),
            SessionMode::Riscv,
            TransportType::Jtag4Wire,
            1_000_000,
        )
    }

    #[test]
    fn human_may_preempt_agent_but_agent_may_not_preempt_human() {
        let mut session = session();
        let agent = ClientId(2);
        let human = ClientId(3);
        session
            .attach_client(agent, PrincipalRole::Agent, LeaseType::Control, 1)
            .unwrap();
        assert_eq!(
            session
                .attach_client(human, PrincipalRole::Human, LeaseType::Control, 2)
                .unwrap(),
            LeaseGrant::PreemptedAgent { previous: agent }
        );
        assert!(session.observers.contains(&agent));
        assert!(matches!(
            session.attach_client(ClientId(4), PrincipalRole::Agent, LeaseType::Control, 3),
            Err(DaemonError::ControlLeaseConflict {
                kind: LeaseKind::Human,
                ..
            })
        ));
    }

    #[test]
    fn observer_is_read_only_and_cannot_claim_control() {
        let mut session = session();
        let observer = ClientId(7);
        assert_eq!(
            session
                .attach_client(observer, PrincipalRole::ObserverOnly, LeaseType::Observe, 1)
                .unwrap(),
            LeaseGrant::Observer
        );
        assert!(matches!(
            session.attach_client(observer, PrincipalRole::ObserverOnly, LeaseType::Control, 2),
            Err(DaemonError::PermissionDenied { .. })
        ));
        assert!(session
            .check_permission(
                observer,
                PrincipalRole::ObserverOnly,
                Operation::BackgroundRttNonIntrusive
            )
            .is_ok());
        assert!(session
            .check_permission(
                observer,
                PrincipalRole::ObserverOnly,
                Operation::ControlWrite
            )
            .is_err());
    }

    #[test]
    fn aborted_dirty_allows_diagnostics_but_blocks_execution_until_clean() {
        let mut session = session();
        let human = ClientId(3);
        session
            .attach_client(human, PrincipalRole::Human, LeaseType::Control, 1)
            .unwrap();
        session.mark_aborted_dirty(
            vec![AddressRange::new(0x0800_0000, 0x1000).unwrap()],
            vec![],
            "cancelled after erase",
        );
        assert!(matches!(
            session.check_permission(
                human,
                PrincipalRole::Human,
                Operation::ResumeStepOrStrictCapture
            ),
            Err(DaemonError::TargetFlashDirty { .. })
        ));
        assert!(session
            .check_permission(
                human,
                PrincipalRole::Human,
                Operation::NonIntrusiveMemoryRead
            )
            .is_ok());
        assert!(session
            .check_permission(human, PrincipalRole::Human, Operation::ClearFlashDirty)
            .is_ok());
        session.mark_clean();
        assert!(session
            .check_permission(
                human,
                PrincipalRole::Human,
                Operation::ResumeStepOrStrictCapture
            )
            .is_ok());
    }

    #[test]
    fn releasing_last_client_returns_debug_session_to_idle() {
        let mut session = session();
        let client = ClientId(9);
        session
            .attach_client(client, PrincipalRole::Agent, LeaseType::Observe, 1)
            .unwrap();
        session.detach_client(client);
        assert_eq!(session.state, ProbeState::Idle);
    }
}
