// SPDX-License-Identifier: BSD-3-Clause

//! Short-lived target operations share the same engine, leases and IPC checks as debug sessions.

use probex_proto::{
    ClientError, DaemonError, IpcRequest, IpcResponse, LeaseKind, LeaseType, ResetRequest,
    SessionConfig, SessionId, TransportType, TransportTypeOrDefault,
};

use crate::RuntimeClient;

#[derive(Clone, Copy, Debug)]
pub enum TargetLink {
    ArmSwd { ap: u8 },
    ArmJtag { ap: u8, bypass_ir_bits: u8 },
    Riscv { transport: TransportType, hart: u32 },
}

/// Owns a control lease. Call finish to observe cleanup errors on the success path.
pub struct TargetSession {
    client: RuntimeClient,
    id: SessionId,
    clock_hz: u32,
    wch: Option<probex_proto::WchLink>,
    arm_ap: Option<u8>,
    closed: bool,
}

fn invalid(message: &str) -> ClientError {
    ClientError::Daemon(DaemonError::InvalidArgument {
        message: message.into(),
    })
}

impl RuntimeClient {
    pub fn control_lease_kind(&self) -> Result<LeaseKind, ClientError> {
        #[cfg(unix)]
        if let Some(role) = self.daemon_role() {
            return role.lease_kind().ok_or_else(|| {
                ClientError::Daemon(DaemonError::PermissionDenied {
                    reason: "Observer cannot acquire a control lease".into(),
                })
            });
        }
        Ok(LeaseKind::Human)
    }

    fn target_request(&self, request: IpcRequest, data: &[u8]) -> Result<IpcResponse, ClientError> {
        match self.clone().request_with_bulk(&request, data)? {
            IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
            response => Ok(response),
        }
    }

    /// Acquire a scoped control lease, including for multi-hart or deferred GDB attach.
    /// The daemon verifies the requested lease kind against the authenticated role.
    pub fn open_riscv_target(
        &self,
        probe: &str,
        hart: u32,
        kind: LeaseKind,
        config: SessionConfig,
    ) -> Result<TargetSession, ClientError> {
        let IpcResponse::Opened { opened } = self.target_request(
            IpcRequest::Attach {
                probe_selector: probe.into(),
                target: hart,
                kind,
                lease_type: LeaseType::Control,
                config,
            },
            &[],
        )?
        else {
            return Err(ClientError::InvalidResponse);
        };
        Ok(TargetSession {
            client: self.clone(),
            id: opened.session,
            clock_hz: opened.clock_hz,
            wch: opened.wch,
            arm_ap: None,
            closed: false,
        })
    }

    pub fn open_target(
        &self,
        probe: &str,
        link: TargetLink,
        clock_hz: u32,
    ) -> Result<TargetSession, ClientError> {
        self.open_target_with_clock(probe, link, clock_hz, false, None)
    }

    /// Use exact nonzero WCH clocks and optionally check board identity during discovery.
    pub fn open_target_checked(
        &self,
        probe: &str,
        link: TargetLink,
        clock_hz: u32,
        wch_target: Option<probex_proto::WchTarget>,
    ) -> Result<TargetSession, ClientError> {
        self.open_target_with_clock(probe, link, clock_hz, true, wch_target)
    }

    fn open_target_with_clock(
        &self,
        probe: &str,
        link: TargetLink,
        clock_hz: u32,
        exact_wch_clock: bool,
        wch_target: Option<probex_proto::WchTarget>,
    ) -> Result<TargetSession, ClientError> {
        let (id, actual, arm_ap) = match link {
            TargetLink::ArmSwd { ap } => {
                let opened = self.attach_arm_swd(probe, clock_hz, true)?;
                if opened.ack != 1 {
                    let _ = self.clone().detach(opened.session, false);
                    return Err(ClientError::Daemon(DaemonError::AttachFailed {
                        reason: "SWD did not acknowledge".into(),
                    }));
                }
                (opened.session, opened.clock_hz, Some(ap))
            }
            TargetLink::ArmJtag { ap, bypass_ir_bits } => {
                let opened = self.attach_arm_jtag(probe, clock_hz, bypass_ir_bits, true)?;
                (opened.session, opened.clock_hz, Some(ap))
            }
            TargetLink::Riscv { transport, hart } => {
                return self.open_riscv_target(
                    probe,
                    hart,
                    self.control_lease_kind()?,
                    SessionConfig {
                        clock_hz,
                        exact_wch_clock,
                        wch_target,
                        transport: TransportTypeOrDefault(transport),
                        ..Default::default()
                    },
                );
            }
        };
        Ok(TargetSession {
            client: self.clone(),
            id,
            clock_hz: actual,
            wch: None,
            arm_ap,
            closed: false,
        })
    }
}

impl TargetSession {
    pub fn id(&self) -> SessionId {
        self.id
    }
    pub fn wch_link(&self) -> Option<probex_proto::WchLink> {
        self.wch
    }
    pub fn clock_hz(&self) -> u32 {
        self.clock_hz
    }

    /// Read a single engine frame, up to 4096 bytes. Use read_register for MMIO.
    pub fn read_memory(&self, address: u32, len: u32) -> Result<Vec<u8>, ClientError> {
        if !(1..=4096).contains(&len) || address.checked_add(len - 1).is_none() {
            return Err(invalid("Invalid memory range"));
        }
        if let Some(ap) = self.arm_ap {
            let start = address & 3;
            let words = (len + start).div_ceil(4);
            let data = self
                .client
                .arm_mem_read(self.id, self.clock_hz, ap, address & !3, words)?;
            if data.len() != words as usize * 4 {
                return Err(ClientError::InvalidResponse);
            }
            if data.len() == len as usize {
                return Ok(data);
            }
            return Ok(data[start as usize..start as usize + len as usize].to_vec());
        }
        // The engine selects word transfers for aligned reads and handles the edges.
        match self.client.target_request(
            IpcRequest::ReadMemory {
                session: self.id,
                addr: address,
                len,
            },
            &[],
        )? {
            IpcResponse::Data { data } if data.len() == len as usize => Ok(data),
            _ => Err(ClientError::InvalidResponse),
        }
    }

    /// A register access must never be widened, split, or replayed.
    pub fn read_register(&self, address: u32, width: u8) -> Result<Vec<u8>, ClientError> {
        self.register_access(address, width, None)
    }

    pub fn write_register(&self, address: u32, bytes: &[u8]) -> Result<(), ClientError> {
        let width = u8::try_from(bytes.len()).map_err(|_| invalid("Invalid register width"))?;
        self.register_access(address, width, Some(bytes))
            .map(|_| ())
    }

    fn register_access(
        &self,
        address: u32,
        width: u8,
        write: Option<&[u8]>,
    ) -> Result<Vec<u8>, ClientError> {
        let addr = u64::from(address);
        probex_proto::validate_exact_memory_request(addr, width, usize::from(width))
            .map_err(invalid)?;
        if let Some(ap) = self.arm_ap {
            if width != 4 {
                return Err(invalid(
                    "This Arm interface supports only 32-bit register access",
                ));
            }
            if let Some(data) = write {
                self.client
                    .arm_mem_write(self.id, self.clock_hz, ap, address, data.to_vec())?;
                return Ok(Vec::new());
            }
            return self.read_memory(address, 4);
        }
        let session = self.id;
        let len = u32::from(width);
        let request = if write.is_some() {
            IpcRequest::WriteMemoryExact {
                session,
                addr,
                width,
                len,
            }
        } else {
            IpcRequest::ReadMemoryExact {
                session,
                addr,
                width,
                len,
            }
        };
        let unknown = || ClientError::ExactMemoryUnknown {
            address: addr,
            width,
            length: len,
            message: "Missing or mismatched register receipt".into(),
        };
        let IpcResponse::ExactMemory { receipt } = self
            .client
            .target_request(request, write.unwrap_or_default())?
        else {
            return Err(unknown());
        };
        if receipt.validate(write.is_none()).is_err()
            || receipt.address != addr
            || receipt.width != width
            || receipt.requested_items != 1
        {
            return Err(unknown());
        }
        if !receipt.is_success() {
            return Err(ClientError::Daemon(DaemonError::ExactMemoryFailed {
                receipt,
            }));
        }
        Ok(receipt.data)
    }

    pub fn riscv_xlen(&self) -> Result<u8, ClientError> {
        if self.arm_ap.is_some() {
            return Err(invalid("Expected a RISC-V session"));
        }
        match self
            .client
            .target_request(IpcRequest::TargetDescription { session: self.id }, &[])?
        {
            IpcResponse::TargetDescription { description } => Ok(description.xlen),
            _ => Err(ClientError::InvalidResponse),
        }
    }

    pub fn read_riscv_registers(&self, names: &[&str]) -> Result<Vec<(String, u64)>, ClientError> {
        if self.arm_ap.is_some() {
            return Err(invalid("Expected a RISC-V session"));
        }
        let requested: Vec<String> = names.iter().map(|&name| name.to_owned()).collect();
        match self.client.target_request(
            IpcRequest::ReadRegistersWide {
                session: self.id,
                names: requested.clone(),
            },
            &[],
        )? {
            IpcResponse::WideValues { values } if values.len() == requested.len() => {
                Ok(requested.into_iter().zip(values).collect())
            }
            _ => Err(ClientError::InvalidResponse),
        }
    }

    pub fn reset_and_run(&self, request: ResetRequest) -> Result<(), ClientError> {
        let session = self.id;
        if self.arm_ap.is_some() || request.halt {
            return Err(invalid("Expected a non-halting RISC-V reset"));
        }
        let IpcResponse::ResetOutcome { outcome } = self
            .client
            .target_request(IpcRequest::Reset { session, request }, &[])?
        else {
            return Err(ClientError::InvalidResponse);
        };
        if outcome.halted
            && !matches!(
                self.client
                    .target_request(IpcRequest::Resume { session }, &[])?,
                IpcResponse::Resumed { .. }
            )
        {
            return Err(ClientError::InvalidResponse);
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<(), ClientError> {
        self.closed = true;
        self.client.detach(self.id, false)
    }
}

impl Drop for TargetSession {
    fn drop(&mut self) {
        if !self.closed {
            if let Err(error) = self.client.detach(self.id, false) {
                tracing::warn!(session = self.id.0, "target cleanup failed: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{ExactMemoryReceipt, ExactMemoryStage, FirmwareStatus, SessionOpened};
    use serde_json::json;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    const ID: SessionId = SessionId(9);
    const LINK: TargetLink = TargetLink::Riscv {
        transport: TransportType::Cjtag2WireOscan1,
        hart: 3,
    };

    fn opened() -> IpcResponse {
        IpcResponse::Opened {
            opened: SessionOpened {
                wch: None,
                session: ID,
                transport: TransportType::Cjtag2WireOscan1,
                clock_hz: 1_000_000,
            },
        }
    }

    fn receipt(address: u64, data: Vec<u8>) -> IpcResponse {
        IpcResponse::ExactMemory {
            receipt: ExactMemoryReceipt {
                address,
                width: 2,
                requested_items: 1,
                completed_items: 1,
                data,
                primary_status: FirmwareStatus::Ok,
                stage: ExactMemoryStage::None,
                cleanup_status: FirmwareStatus::Ok,
                current_item_may_have_taken_effect: false,
                cleanup_uncertain: false,
            },
        }
    }

    #[test]
    fn exact_register_access_preserves_hart_width_and_never_replays_a_write() {
        let calls = Arc::new(AtomicUsize::default());
        let count = calls.clone();
        let runtime = RuntimeClient::with_responder(move |request, bulk| {
            match (count.fetch_add(1, Ordering::SeqCst), request) {
                (
                    0,
                    IpcRequest::Attach {
                        probe_selector,
                        target: 3,
                        config,
                        lease_type: LeaseType::Control,
                        ..
                    },
                ) => {
                    assert_eq!(probe_selector, "probe");
                    assert_eq!(config.transport.0, TransportType::Cjtag2WireOscan1);
                    assert_eq!(config.clock_hz, 2_000_000);
                    opened()
                }
                (
                    1,
                    IpcRequest::ReadMemoryExact {
                        session: ID,
                        addr: 0x102,
                        width: 2,
                        len: 2,
                    },
                ) => {
                    assert!(bulk.is_empty());
                    receipt(0x102, vec![1, 2])
                }
                (
                    2,
                    IpcRequest::WriteMemoryExact {
                        session: ID,
                        addr: 0x102,
                        width: 2,
                        len: 2,
                    },
                ) => {
                    assert_eq!(bulk, [3, 4]);
                    receipt(0x104, vec![])
                }
                (
                    3,
                    IpcRequest::Detach {
                        session: ID,
                        force: false,
                    },
                ) => IpcResponse::Ok,
                unexpected => panic!("{unexpected:?}"),
            }
        });
        let target = runtime.open_target("probe", LINK, 2_000_000).unwrap();
        assert!(target.read_register(0x101, 2).is_err());
        assert_eq!(target.read_register(0x102, 2).unwrap(), [1, 2]);
        assert!(matches!(
            target.write_register(0x102, &[3, 4]),
            Err(ClientError::ExactMemoryUnknown {
                address: 0x102,
                width: 2,
                length: 2,
                ..
            })
        ));
        drop(target);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn memory_uses_the_engine_and_rejects_short_replies() {
        let runtime = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::Attach { .. } => opened(),
            IpcRequest::ReadMemory {
                session: ID,
                addr: 0x8000_0000,
                len: 4096,
            } => IpcResponse::Data {
                data: vec![1; 4096],
            },
            IpcRequest::ReadMemory {
                session: ID,
                addr: 0x8000_0001,
                len: 3,
            } => IpcResponse::Data { data: vec![2; 2] },
            IpcRequest::Detach {
                session: ID,
                force: false,
            } => IpcResponse::Ok,
            other => panic!("{other:?}"),
        });
        let target = runtime.open_target("probe", LINK, 2_000_000).unwrap();
        assert_eq!(
            target.read_memory(0x8000_0000, 4096).unwrap(),
            vec![1; 4096]
        );
        assert!(target.read_memory(u32::MAX, 2).is_err());
        assert!(target.read_memory(0, 4097).is_err());
        assert!(matches!(
            target.read_memory(0x8000_0001, 3),
            Err(ClientError::InvalidResponse)
        ));
        target.finish().unwrap();
    }

    #[test]
    fn arm_jtag_uses_negotiated_clock_and_ap_without_widening_registers() {
        let runtime = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::AttachArmJtag {
                bypass_ir_bits: 5,
                power_up: true,
                ..
            } => IpcResponse::Json {
                value: json!({"session":9, "clock_hz":500000, "bypass_ir_bits":5, "idcode":123}),
            },
            IpcRequest::DaemonRpc { operation, payload } if operation == "arm_mem_read" => {
                assert_eq!(
                    *payload,
                    json!({"session":9,"clock_hz":500000,"ap":2,"address":0x100,"words":2})
                );
                IpcResponse::Json {
                    value: json!([0, 1, 2, 3, 4, 5, 6, 7]),
                }
            }
            IpcRequest::Detach {
                session: ID,
                force: false,
            } => IpcResponse::Ok,
            other => panic!("{other:?}"),
        });
        let link = TargetLink::ArmJtag {
            ap: 2,
            bypass_ir_bits: 5,
        };
        let target = runtime.open_target("probe", link, 1_000_000).unwrap();
        assert!(target.read_register(0x100, 2).is_err());
        assert!(target.write_register(0x101, &[0; 4]).is_err());
        assert_eq!(target.read_memory(0x103, 2).unwrap(), [3, 4]);
        target.finish().unwrap();
    }

    #[test]
    fn reset_resumes_only_when_the_requested_running_hart_stayed_halted() {
        use probex_proto::{ResetDelay, ResetKind, ResetOutcome};
        for halted in [false, true] {
            let resumes = Arc::new(AtomicUsize::default());
            let count = resumes.clone();
            let runtime = RuntimeClient::with_responder(move |request, _| match request {
                IpcRequest::Attach { target: 3, .. } => opened(),
                IpcRequest::Reset {
                    session: ID,
                    request,
                } => {
                    assert!(!request.halt);
                    IpcResponse::ResetOutcome {
                        outcome: ResetOutcome {
                            mechanism_used: ResetKind::Ndm,
                            halted,
                            hart_index: 3,
                        },
                    }
                }
                IpcRequest::Resume { session: ID } => {
                    count.fetch_add(1, Ordering::SeqCst);
                    IpcResponse::Resumed { at: 42 }
                }
                IpcRequest::Detach {
                    session: ID,
                    force: false,
                } => IpcResponse::Ok,
                other => panic!("{other:?}"),
            });
            let target = runtime.open_target("probe", LINK, 1_000_000).unwrap();
            target
                .reset_and_run(ResetRequest {
                    kind: ResetKind::Ndm,
                    halt: false,
                    delay: ResetDelay {
                        min_ms: 0,
                        default_ms: 10,
                        max_ms: 500,
                    },
                    gpcr: None,
                    writes: vec![],
                })
                .unwrap();
            target.finish().unwrap();
            assert_eq!(resumes.load(Ordering::SeqCst), usize::from(halted));
        }
    }

    #[test]
    fn failed_swd_ack_detaches_once_without_accessing_memory() {
        let calls = Arc::new(AtomicUsize::default());
        let count = calls.clone();
        let runtime = RuntimeClient::with_responder(move |request, _| match request {
            IpcRequest::AttachArmSwd { .. } => IpcResponse::Json {
                value: json!({"session":9, "clock_hz":500000, "ack":4, "dpidr":0}),
            },
            IpcRequest::Detach {
                session: ID,
                force: false,
            } => {
                count.fetch_add(1, Ordering::SeqCst);
                IpcResponse::Ok
            }
            other => panic!("{other:?}"),
        });
        assert!(runtime
            .open_target("probe", TargetLink::ArmSwd { ap: 0 }, 500_000)
            .is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn read_riscv_registers_pairs_names_and_wide_values() {
        let runtime = RuntimeClient::with_responder(move |request, _| match request {
            IpcRequest::Attach { .. } => opened(),
            IpcRequest::ReadRegistersWide { session: ID, names } => {
                assert_eq!(names.as_slice(), ["mcause", "mepc", "mtval"]);
                IpcResponse::WideValues {
                    values: vec![5, 0x8000_1234, 0x4000_0000],
                }
            }
            IpcRequest::Detach {
                session: ID,
                force: false,
            } => IpcResponse::Ok,
            other => panic!("{other:?}"),
        });
        let target = runtime.open_target("probe", LINK, 1_000_000).unwrap();
        let regs = target
            .read_riscv_registers(&["mcause", "mepc", "mtval"])
            .unwrap();
        assert_eq!(
            regs,
            vec![
                ("mcause".into(), 5),
                ("mepc".into(), 0x8000_1234),
                ("mtval".into(), 0x4000_0000),
            ]
        );
        target.finish().unwrap();
    }
}
