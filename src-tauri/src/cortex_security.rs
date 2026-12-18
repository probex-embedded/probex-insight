// SPDX-License-Identifier: BSD-3-Clause
//! Secure/Non-secure register views through an explicitly selected AP.
//!
//! Switching views changes the MEM-AP CSW security attribute. This is a
//! stateful mutation of the debug port, so the original value is restored even
//! when one of the view reads fails and a restore failure is always reported.

use probex_core::{
    ArmCoreRegOp, ArmDapBatchOp, ArmDapBatchTransport, ArmDfpCapabilities, CortexWire, ProberError,
};
use serde::Serialize;

const AP_CSW: u8 = 0x00;
const CSW_SPIDEN: u32 = 1 << 23;
const CORE_MSP: u8 = 0x11;
const CORE_PSP: u8 = 0x12;
const CORE_VTOR: u32 = 0xe000_ed08;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApViewControl {
    /// ADIv5 MEM-AP: CSW bit 23 selects the secure transaction view.
    SpidenBit23,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityViewRegisters {
    pub msp: u32,
    pub psp: u32,
    pub vtor: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityViewSnapshot {
    pub csw_before: u32,
    pub secure: SecurityViewRegisters,
    pub non_secure: SecurityViewRegisters,
}

fn protocol(message: impl Into<String>) -> ProberError {
    ProberError::Protocol(message.into())
}

fn batch_register(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    ap: u8,
    write: Option<u32>,
) -> Result<u32, ProberError> {
    let op = ArmDapBatchOp::Register {
        ap: Some(ap),
        read: write.is_none(),
        offset: AP_CSW,
        value: write.unwrap_or(0),
        ignore_fault: false,
    };
    if !capabilities.supports(transport, op) {
        return Err(protocol(
            "debugger cannot access the AP CSW through a DFP batch",
        ));
    }
    let result = wire.arm_execute_dap_batch(capabilities, transport, clock, &[op])?;
    if let Some(failure) = result.failure {
        return Err(protocol(format!(
            "AP CSW access failed at operation {} ({:?})",
            failure.index, failure.status
        )));
    }
    Ok(result
        .completed
        .first()
        .map(|item| item.value as u32)
        .unwrap_or(0))
}

fn read_view(
    wire: &mut dyn CortexWire,
    clock: u32,
    ap: u8,
) -> Result<SecurityViewRegisters, ProberError> {
    let registers = wire.arm_core_registers_batch(
        clock,
        ap,
        &[ArmCoreRegOp::Read(CORE_MSP), ArmCoreRegOp::Read(CORE_PSP)],
    )?;
    if registers.items.len() != 2 || registers.items.iter().any(|item| item.status.is_some()) {
        return Err(protocol(
            "failed to read banked MSP/PSP for the selected AP view",
        ));
    }
    let vtor = wire.arm_mem_read(clock, ap, CORE_VTOR, 1)?;
    if vtor.len() != 4 {
        return Err(protocol("short VTOR read for the selected AP view"));
    }
    Ok(SecurityViewRegisters {
        msp: registers.items[0].value,
        psp: registers.items[1].value,
        vtor: u32::from_le_bytes(vtor[..4].try_into().expect("four bytes")),
    })
}

pub fn read_security_views(
    wire: &mut dyn CortexWire,
    control: ApViewControl,
    transport: ArmDapBatchTransport,
    clock: u32,
    ap: u8,
) -> Result<SecurityViewSnapshot, String> {
    ApViewControl::SpidenBit23 = control;
    let capabilities = wire
        .arm_dfp_capabilities()
        .map_err(|error| error.to_string())?
        .ok_or("debugger firmware lacks native DFP batch support")?;
    let csw = batch_register(wire, capabilities, transport, clock, ap, None)
        .map_err(|error| format!("Cannot read AP CSW: {error}"))?;
    let result = (|| -> Result<SecurityViewSnapshot, String> {
        batch_register(
            wire,
            capabilities,
            transport,
            clock,
            ap,
            Some(csw | CSW_SPIDEN),
        )
        .map_err(|error| format!("Cannot switch AP to the secure view: {error}"))?;
        let secure = read_view(wire, clock, ap)
            .map_err(|error| format!("Cannot read secure view registers: {error}"))?;
        batch_register(
            wire,
            capabilities,
            transport,
            clock,
            ap,
            Some(csw & !CSW_SPIDEN),
        )
        .map_err(|error| format!("Cannot switch AP to the non-secure view: {error}"))?;
        let non_secure = read_view(wire, clock, ap)
            .map_err(|error| format!("Cannot read non-secure view registers: {error}"))?;
        Ok(SecurityViewSnapshot {
            csw_before: csw,
            secure,
            non_secure,
        })
    })();
    let restore = batch_register(wire, capabilities, transport, clock, ap, Some(csw))
        .map(|_| ())
        .map_err(|error| format!("Cannot restore AP CSW after security snapshot: {error}"));
    match (result, restore) {
        (Ok(snapshot), Ok(())) => Ok(snapshot),
        (Err(error), Ok(())) => Err(error),
        (Ok(_), Err(restore)) => Err(restore),
        (Err(error), Err(restore)) => Err(format!("{error}; {restore}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_core::{
        ArmCoreRegBatchResult, ArmCoreRegItemResult, ArmCoreStatus, ArmDapBatchResult,
        ArmDapTransferResult, ArmNresetOp, ArmPowerUpResult, ArmSwdProbeResult,
        ArmSwjPinCapabilities, FirmwareStatus,
    };

    struct FakeAp {
        caps: ArmDfpCapabilities,
        csw: u32,
        fail_secure: bool,
    }

    impl CortexWire for FakeAp {
        fn arm_dfp_capabilities(&mut self) -> Result<Option<ArmDfpCapabilities>, ProberError> {
            Ok(Some(self.caps))
        }
        fn arm_swj_pin_capabilities(&mut self) -> Result<ArmSwjPinCapabilities, ProberError> {
            unimplemented!()
        }
        fn arm_swj_pins(
            &mut self,
            _: ArmDapBatchTransport,
            _: u8,
            _: u8,
            _: u32,
        ) -> Result<u8, ProberError> {
            unimplemented!()
        }
        fn arm_swd_probe(&mut self, _: u32) -> Result<ArmSwdProbeResult, ProberError> {
            unimplemented!()
        }
        fn arm_jtag_attach(&mut self, _: u32, _: u8) -> Result<u32, ProberError> {
            unimplemented!()
        }
        fn arm_jtag_attach_from_idle(&mut self, _: u32, _: u8) -> Result<u32, ProberError> {
            unimplemented!()
        }
        fn arm_jtag_attach_chain(
            &mut self,
            _: u32,
            _: u8,
            _: &[u8],
            _: bool,
        ) -> Result<u32, ProberError> {
            unimplemented!()
        }
        fn arm_dap_transfer(
            &mut self,
            _: u32,
            _: bool,
            _: bool,
            _: u8,
            _: bool,
            _: bool,
            _: u32,
        ) -> Result<ArmDapTransferResult, ProberError> {
            unimplemented!()
        }
        fn arm_dap_power_up(&mut self, _: u32) -> Result<ArmPowerUpResult, ProberError> {
            unimplemented!()
        }
        fn arm_validate_dap_batch(
            &self,
            _: ArmDfpCapabilities,
            _: ArmDapBatchTransport,
            _: u32,
            _: &[ArmDapBatchOp],
        ) -> Result<(), ProberError> {
            Ok(())
        }
        fn arm_execute_dap_batch(
            &mut self,
            _: ArmDfpCapabilities,
            _: ArmDapBatchTransport,
            _: u32,
            ops: &[ArmDapBatchOp],
        ) -> Result<ArmDapBatchResult, ProberError> {
            let ArmDapBatchOp::Register { read, value, .. } = ops[0] else {
                unimplemented!()
            };
            let observed = if read {
                self.csw
            } else {
                self.csw = value;
                0
            };
            Ok(ArmDapBatchResult {
                completed: vec![probe_item(observed)],
                failure: None,
            })
        }
        fn arm_nreset(&mut self, _: ArmNresetOp) -> Result<bool, ProberError> {
            unimplemented!()
        }
        fn arm_mem_read(
            &mut self,
            _: u32,
            _: u8,
            address: u32,
            _: u32,
        ) -> Result<Vec<u8>, ProberError> {
            let vtor: u32 = if self.csw & CSW_SPIDEN != 0 {
                0x0020_0000
            } else {
                0x0021_0000
            };
            if self.fail_secure && self.csw & CSW_SPIDEN != 0 {
                return Err(protocol("secure read denied"));
            }
            Ok(if address == CORE_VTOR {
                vtor.to_le_bytes().to_vec()
            } else {
                vec![0; 4]
            })
        }
        fn arm_mem_write(&mut self, _: u32, _: u8, _: u32, _: &[u8]) -> Result<(), ProberError> {
            unimplemented!()
        }
        fn arm_core_status(&mut self, _: u32, _: u8) -> Result<ArmCoreStatus, ProberError> {
            unimplemented!()
        }
        fn arm_core_halt(&mut self, _: u32, _: u8) -> Result<ArmCoreStatus, ProberError> {
            unimplemented!()
        }
        fn arm_core_resume(&mut self, _: u32, _: u8) -> Result<ArmCoreStatus, ProberError> {
            unimplemented!()
        }
        fn arm_core_step(&mut self, _: u32, _: u8, _: u32) -> Result<ArmCoreStatus, ProberError> {
            unimplemented!()
        }
        fn arm_core_registers_batch(
            &mut self,
            _: u32,
            _: u8,
            ops: &[ArmCoreRegOp],
        ) -> Result<ArmCoreRegBatchResult, ProberError> {
            let secure = self.csw & CSW_SPIDEN != 0;
            if self.fail_secure && secure {
                return Err(protocol("secure register read denied"));
            }
            let items = ops
                .iter()
                .map(|op| {
                    let selector = match op {
                        ArmCoreRegOp::Read(selector) | ArmCoreRegOp::Write(selector, _) => {
                            *selector
                        }
                    };
                    let value = match (selector, secure) {
                        (CORE_MSP, true) => 0x2000_1000,
                        (CORE_MSP, false) => 0x2000_2000,
                        (CORE_PSP, true) => 0x2000_3000,
                        _ => 0x2000_4000,
                    };
                    ArmCoreRegItemResult {
                        selector,
                        write: false,
                        status: None,
                        value,
                    }
                })
                .collect();
            Ok(ArmCoreRegBatchResult {
                cleanup_status: None,
                items,
            })
        }
        fn release_transport(&mut self) -> Result<(), ProberError> {
            Ok(())
        }
    }

    fn probe_item(value: u32) -> probex_core::ArmDapBatchItem {
        probex_core::ArmDapBatchItem {
            ack: 0,
            value: u64::from(value),
            status: FirmwareStatus::Ok,
        }
    }

    #[test]
    fn reads_both_views_and_restores_the_original_csw() {
        let caps = ArmDfpCapabilities::from_wire(16, 20_000, 0x3bdb, 0x3ef5);
        let mut ap = FakeAp {
            caps,
            csw: 0x2300_0052,
            fail_secure: false,
        };
        let snapshot = read_security_views(
            &mut ap,
            ApViewControl::SpidenBit23,
            ArmDapBatchTransport::Swd,
            1_000_000,
            0,
        )
        .unwrap();
        assert_eq!(snapshot.secure.msp, 0x2000_1000);
        assert_eq!(snapshot.non_secure.msp, 0x2000_2000);
        assert_eq!(snapshot.secure.vtor, 0x0020_0000);
        assert_eq!(snapshot.non_secure.vtor, 0x0021_0000);
        assert_eq!(ap.csw, 0x2300_0052);
    }

    #[test]
    fn restores_csw_when_a_view_read_fails() {
        let caps = ArmDfpCapabilities::from_wire(16, 20_000, 0x3bdb, 0x3ef5);
        let mut ap = FakeAp {
            caps,
            csw: 0x2300_0052,
            fail_secure: true,
        };
        let error = read_security_views(
            &mut ap,
            ApViewControl::SpidenBit23,
            ArmDapBatchTransport::Swd,
            1_000_000,
            0,
        )
        .unwrap_err();
        assert!(error.contains("secure view"), "{error}");
        assert_eq!(ap.csw, 0x2300_0052);
    }
}
