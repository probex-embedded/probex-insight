// SPDX-License-Identifier: BSD-3-Clause

//! In-process ProbeX USB session wrapper for `probex-cli`.

use probex_proto::{
    ClientError, DaemonError, IpcRequest, IpcResponse, LeaseType, SessionConfig, SessionId,
};
use probex_runtime::RuntimeClient;

use crate::exit::Failure;

fn probe_is_still_releasing(error: &DaemonError) -> bool {
    matches!(
        error,
        DaemonError::AttachFailed { reason }
            if reason.contains("busy") || reason.contains("errno 16")
    )
}

/// Direct runtime handle with no attached target session.
pub struct Connection {
    client: RuntimeClient,
}

impl Connection {
    pub fn with_client(client: RuntimeClient) -> Self {
        Self { client }
    }

    pub fn ask(&mut self, request: &IpcRequest) -> Result<IpcResponse, Failure> {
        match self.client.request(request)? {
            IpcResponse::Error { error } => Err(Failure::from(error)),
            other => Ok(other),
        }
    }
}

/// An attached direct-USB session.
pub struct Session {
    client: RuntimeClient,
    id: SessionId,
    clock_hz: u32,
    pub wch: Option<probex_proto::WchLink>,
}

impl Session {
    pub fn open_with_client(
        mut client: RuntimeClient,
        observe: bool,
        probe: &str,
        hart: u32,
        config: SessionConfig,
    ) -> Result<Self, Failure> {
        if observe && !client.is_daemon() {
            return Err(Failure::usage(
                "--observe requires an active probexd session",
            ));
        }
        let kind = client.control_lease_kind()?;
        let clock_hz = config.clock_hz;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let request = if observe {
            IpcRequest::ObserveSession {
                probe_selector: probe.to_string(),
                target: hart,
                config,
            }
        } else {
            IpcRequest::Attach {
                probe_selector: probe.to_string(),
                target: hart,
                kind,
                lease_type: LeaseType::Control,
                config,
            }
        };
        let opened = loop {
            match client.request(&request)? {
                IpcResponse::Opened { opened } => break opened,
                IpcResponse::Error { error } => {
                    if probe_is_still_releasing(&error) && std::time::Instant::now() < deadline {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        continue;
                    }
                    return Err(Failure::from(error));
                }
                other => {
                    return Err(Failure::from(ClientError::InvalidResponse)
                        .context(format!("attach answered with {}", variant_name(&other))))
                }
            }
        };

        let session = Self {
            client,
            id: opened.session,
            wch: opened.wch,
            clock_hz: opened.clock_hz,
        };
        if clock_hz != 0 && session.clock_hz != clock_hz {
            return Err(Failure::from(ClientError::InvalidResponse).context(format!(
                "probe configured {} Hz instead of the requested {clock_hz} Hz",
                session.clock_hz
            )));
        }
        Ok(session)
    }

    #[must_use]
    pub fn id(&self) -> SessionId {
        self.id
    }

    pub fn clock_hz(&self) -> u32 {
        self.clock_hz
    }

    pub(crate) fn runtime(&mut self) -> (&mut RuntimeClient, SessionId) {
        (&mut self.client, self.id)
    }

    pub fn ask(&mut self, request: &IpcRequest) -> Result<IpcResponse, Failure> {
        match self.client.request(request)? {
            IpcResponse::Error { error } => Err(Failure::from(error)),
            other => Ok(other),
        }
    }

    pub fn ok(&mut self, request: &IpcRequest) -> Result<(), Failure> {
        match self.ask(request)? {
            IpcResponse::Ok => Ok(()),
            other => Err(Failure::from(ClientError::InvalidResponse)
                .context(format!("runtime answered with {}", variant_name(&other)))),
        }
    }

    pub fn ask_with_bulk(
        &mut self,
        request: &IpcRequest,
        bulk: &[u8],
    ) -> Result<IpcResponse, Failure> {
        match self.client.request_with_bulk(request, bulk)? {
            IpcResponse::Error { error } => Err(Failure::from(error)),
            other => Ok(other),
        }
    }

    pub fn ok_with_bulk(&mut self, request: &IpcRequest, bulk: &[u8]) -> Result<(), Failure> {
        match self.ask_with_bulk(request, bulk)? {
            IpcResponse::Ok => Ok(()),
            other => Err(Failure::from(ClientError::InvalidResponse)
                .context(format!("runtime answered with {}", variant_name(&other)))),
        }
    }

    pub fn read_rtt(
        &mut self,
        hart: Option<u32>,
        channel: u8,
        bytes: u32,
    ) -> Result<Vec<u8>, Failure> {
        self.client
            .read_rtt_with_options(self.id, hart, channel, None, Some(bytes))
            .map_err(Failure::from)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.client.detach_on_exit(self.id);
    }
}

fn variant_name(response: &IpcResponse) -> &'static str {
    match response {
        IpcResponse::Opened { .. } => "Opened",
        IpcResponse::Ok => "Ok",
        IpcResponse::SamplingStatus { .. } => "SamplingStatus",
        IpcResponse::Resumed { .. } => "Resumed",
        IpcResponse::ConditionalStep { .. } => "ConditionalStep",
        IpcResponse::ConditionalResume { .. } => "ConditionalResume",
        IpcResponse::State { .. } => "State",
        IpcResponse::StopSnapshot { .. } => "StopSnapshot",
        IpcResponse::NativeStepPast { .. } => "NativeStepPast",
        IpcResponse::Data { .. } => "Data",
        IpcResponse::DmWalk { .. } => "DmWalk",
        IpcResponse::DmWait { .. } => "DmWait",
        IpcResponse::DmStop { .. } => "DmStop",
        IpcResponse::DmVector { .. } => "DmVector",
        IpcResponse::DataWithStatus { .. } => "DataWithStatus",
        IpcResponse::Frames { .. } => "Frames",
        IpcResponse::ExactMemory { .. } => "ExactMemory",
        IpcResponse::ExecutionIsolation { .. } => "ExecutionIsolation",
        IpcResponse::Value { .. } => "Value",
        IpcResponse::Values { .. } => "Values",
        IpcResponse::WideValues { .. } => "WideValues",
        IpcResponse::BreakpointId { .. } => "BreakpointId",
        IpcResponse::Breakpoints { .. } => "Breakpoints",
        IpcResponse::Watchpoints { .. } => "Watchpoints",
        IpcResponse::WatchpointCapabilities { .. } => "WatchpointCapabilities",
        IpcResponse::ResetOutcome { .. } => "ResetOutcome",
        IpcResponse::FlashResult { .. } => "FlashResult",
        IpcResponse::FlashProgress { .. } => "FlashProgress",
        IpcResponse::FlashRecovery { .. } => "FlashRecovery",
        IpcResponse::FlashBlank { .. } => "FlashBlank",
        IpcResponse::FlashChecksums { .. } => "FlashChecksums",
        IpcResponse::RamSpeed { .. } => "RamSpeed",
        IpcResponse::FlashData { .. } => "FlashData",
        IpcResponse::RttSocketPath { .. } => "RttSocketPath",
        IpcResponse::RttStatus { .. } => "RttStatus",
        IpcResponse::RttScanned { .. } => "RttScanned",
        IpcResponse::RttChannels { .. } => "RttChannels",
        IpcResponse::EventSocketPath { .. } => "EventSocketPath",
        IpcResponse::SessionState { .. } => "SessionState",
        IpcResponse::TargetDescription { .. } => "TargetDescription",
        IpcResponse::Schedule { .. } => "Schedule",
        IpcResponse::Logs { .. } => "Logs",
        IpcResponse::Sample { .. } => "Sample",
        IpcResponse::Samples { .. } => "Samples",
        IpcResponse::LeaseGranted { .. } => "LeaseGranted",
        IpcResponse::LeaseStatus { .. } => "LeaseStatus",
        IpcResponse::Probes { .. } => "Probes",
        IpcResponse::Sessions { .. } => "Sessions",
        IpcResponse::Capabilities { .. } => "Capabilities",
        IpcResponse::Geometry { .. } => "Geometry",
        IpcResponse::FlashSfdp { .. } => "FlashSfdp",
        IpcResponse::FlashUploadStarted { .. } => "FlashUploadStarted",
        IpcResponse::FlashUploadAccepted { .. } => "FlashUploadAccepted",
        IpcResponse::FlashOutcome { .. } => "FlashOutcome",
        IpcResponse::SessionContext { .. } => "SessionContext",
        IpcResponse::ApprovalRequested { .. } => "ApprovalRequested",
        IpcResponse::ApprovalResolved { .. } => "ApprovalResolved",
        IpcResponse::AgentPolicy { .. } => "AgentPolicy",
        IpcResponse::BrokerEventsSubscribed => "BrokerEventsSubscribed",
        IpcResponse::HumanElevationRequested { .. } => "HumanElevationRequested",
        IpcResponse::Json { .. } => "Json",
        IpcResponse::Error { .. } => "Error",
    }
}

#[cfg(test)]
mod tests {
    use super::{probe_is_still_releasing, variant_name};
    use probex_proto::DaemonError;

    #[test]
    fn unexpected_safety_responses_are_identified() {
        use probex_proto::{
            ExactMemoryReceipt, ExactMemoryStage, ExecutionIsolationStatus, FirmwareStatus,
            FlashRecoveryStatus, IpcResponse,
        };
        let isolation = ExecutionIsolationStatus {
            execution_blocked: false,
            ram_context_loan: None,
            volatile_flash_journal_sectors: 0,
            durable_flash_record_present: false,
            durable_flash_recovery_required: false,
            execution_uncertain: false,
        };
        let receipt = ExactMemoryReceipt {
            address: 0,
            width: 4,
            requested_items: 1,
            completed_items: 1,
            primary_status: FirmwareStatus::Ok,
            stage: ExactMemoryStage::None,
            cleanup_status: FirmwareStatus::Ok,
            current_item_may_have_taken_effect: false,
            cleanup_uncertain: false,
            data: vec![],
        };
        let recovery = FlashRecoveryStatus {
            required: false,
            phase: None,
            revision: None,
            board: None,
            points: 0,
            sectors: 0,
            harts: vec![],
            profile_matches: false,
            observations: vec![],
            error: None,
            execution_isolation: None,
        };
        assert_eq!(
            variant_name(&IpcResponse::ExactMemory { receipt }),
            "ExactMemory"
        );
        assert_eq!(
            variant_name(&IpcResponse::FlashRecovery { status: recovery }),
            "FlashRecovery"
        );
        assert_eq!(
            variant_name(&IpcResponse::ExecutionIsolation { status: isolation }),
            "ExecutionIsolation"
        );
    }

    #[test]
    fn only_a_releasing_interface_is_retried() {
        assert!(probe_is_still_releasing(&DaemonError::AttachFailed {
            reason: "interface is busy (errno 16)".to_string(),
        }));
        assert!(!probe_is_still_releasing(&DaemonError::AttachFailed {
            reason: "no probe matched `any`".to_string(),
        }));
    }
}
