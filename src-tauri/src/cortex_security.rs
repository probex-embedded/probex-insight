// SPDX-License-Identifier: BSD-3-Clause
//! Secure/Non-secure register views through an explicitly selected AP.
//!
//! Selecting a view changes the MEM-AP CSW security attribute. The field that
//! selects the Non-secure view depends on the AP type reported by the AP IDR,
//! so the AP type is decoded before the CSW is modified. This is a stateful
//! mutation of the debug port, so the original value is restored even when one
//! of the view reads fails and a restore failure is always reported.

use probex_core::{
    ArmCoreRegOp, ArmDapBatchOp, ArmDapBatchTransport, ArmDfpCapabilities, CortexWire, ProberError,
};
use probex_cortex::{ApViewControl, SecurityView};
use serde::Serialize;
use std::time::{Duration, Instant};

const ADIV5_CSW: u8 = 0x00;
const ADIV5_IDR: u8 = 0xfc;
const ADIV6_CSW: u64 = 0xd00;
const ADIV6_IDR: u64 = 0xdfc;
const MSP_NS: u8 = 0x18;
const PSP_NS: u8 = 0x19;
const MSP_S: u8 = 0x1a;
const PSP_S: u8 = 0x1b;
const CORE_VTOR: u32 = 0xe000_ed08;
const CORE_SHCSR: u32 = 0xe000_ed24;
const CORE_CFSR: u32 = 0xe000_ed28;
const CORE_HFSR: u32 = 0xe000_ed2c;
const CORE_DFSR: u32 = 0xe000_ed30;
const CORE_MMFAR: u32 = 0xe000_ed34;
const CORE_BFAR: u32 = 0xe000_ed38;
const CORE_AFSR: u32 = 0xe000_ed3c;
const CORE_SFSR: u32 = 0xe000_ede4;
const CORE_SFAR: u32 = 0xe000_ede8;
const DSCSR: u32 = 0xe000_ee08;
const DSCSR_CDS: u32 = 1 << 16;
const DHCSR: u32 = 0xe000_edf0;
const DCRSR: u32 = 0xe000_edf4;
const DCRDR: u32 = 0xe000_edf8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApPort {
    /// ADIv5 AP selected by its 8-bit AP index.
    AdiV5(u8),
    /// ADIv6 AP selected by its 4 KiB-aligned register base address.
    AdiV6(u64),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExecutionSecurityState {
    Secure,
    NonSecure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityViewRegisters {
    pub msp: u32,
    pub psp: u32,
    pub vtor: u32,
    pub shcsr: u32,
    pub cfsr: u32,
    pub hfsr: u32,
    pub dfsr: u32,
    pub mmfar: u32,
    pub bfar: u32,
    pub afsr: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sfsr: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sfar: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityViewSnapshot {
    pub csw_before: u32,
    pub secure: SecurityViewRegisters,
    pub non_secure: SecurityViewRegisters,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_security: Option<ExecutionSecurityState>,
}

fn protocol(message: impl Into<String>) -> ProberError {
    ProberError::Protocol(message.into())
}

fn ap_register_op(
    port: ApPort,
    offset_v1: u8,
    offset_v2: u64,
    write: Option<u32>,
) -> Result<ArmDapBatchOp, ProberError> {
    let read = write.is_none();
    let value = write.unwrap_or(0);
    match port {
        ApPort::AdiV5(ap) => Ok(ArmDapBatchOp::Register {
            ap: Some(ap),
            read,
            offset: offset_v1,
            value,
            ignore_fault: false,
        }),
        ApPort::AdiV6(base) => {
            if base & 0xfff != 0 {
                return Err(protocol("APv2 base address must be 4 KiB aligned"));
            }
            let address = base
                .checked_add(offset_v2)
                .ok_or_else(|| protocol("APv2 register address overflow"))?;
            Ok(ArmDapBatchOp::AccessPortV2 {
                read,
                address,
                value,
            })
        }
    }
}

fn execute_batch(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    op: ArmDapBatchOp,
) -> Result<u64, ProberError> {
    if !capabilities.supports(transport, op) {
        return Err(protocol(format!(
            "debugger cannot execute AP batch operation {op:?}"
        )));
    }
    let report = wire.arm_execute_dap_batch_report(capabilities, transport, clock, &[op])?;
    let result = report.result;
    if let Some(failure) = result.failure {
        let mut message = format!(
            "AP register access failed at operation {} ({:?}, ACK {:#04x}, {clock} Hz)",
            failure.index, failure.status, failure.ack
        );
        if let Some(diag) = report.diagnostic {
            message.push_str(&format!(". {diag}"));
        }
        return Err(protocol(message));
    }
    result
        .completed
        .first()
        .map(|item| item.value)
        .ok_or_else(|| protocol("Missing AP batch result"))
}

#[allow(clippy::too_many_arguments)]
fn ap_register(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    offset_v1: u8,
    offset_v2: u64,
    write: Option<u32>,
) -> Result<u32, ProberError> {
    let op = ap_register_op(port, offset_v1, offset_v2, write)?;
    execute_batch(wire, capabilities, transport, clock, op).map(|value| value as u32)
}

fn extended_mem_read(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    address: u32,
) -> Result<u32, ProberError> {
    let ApPort::AdiV6(base) = port else {
        return Err(protocol("extended MEM-AP read requires an APv2 port"));
    };
    let value = execute_batch(
        wire,
        capabilities,
        transport,
        clock,
        ArmDapBatchOp::ExtendedMemAp {
            architecture: 6,
            ap: base,
            width: 32,
            read: true,
            address: u64::from(address),
            value: 0,
        },
    )?;
    Ok(value as u32)
}

fn extended_mem_write(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    address: u32,
    value: u32,
) -> Result<(), ProberError> {
    let ApPort::AdiV6(base) = port else {
        return Err(protocol("extended MEM-AP write requires an APv2 port"));
    };
    execute_batch(
        wire,
        capabilities,
        transport,
        clock,
        ArmDapBatchOp::ExtendedMemAp {
            architecture: 6,
            ap: base,
            width: 32,
            read: false,
            address: u64::from(address),
            value: u64::from(value),
        },
    )
    .map(|_| ())
}

fn read_core_register_v2(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    selector: u8,
) -> Result<u32, ProberError> {
    extended_mem_write(
        wire,
        capabilities,
        transport,
        clock,
        port,
        DCRSR,
        u32::from(selector),
    )?;
    let deadline = Instant::now() + Duration::from_millis(200);
    loop {
        let dhcsr = extended_mem_read(wire, capabilities, transport, clock, port, DHCSR)?;
        if dhcsr & (1 << 16) != 0 {
            return extended_mem_read(wire, capabilities, transport, clock, port, DCRDR);
        }
        if Instant::now() >= deadline {
            return Err(protocol(format!(
                "timed out reading core register {selector:#x} through the APv2 port"
            )));
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn read_word(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    address: u32,
) -> Result<u32, ProberError> {
    match port {
        ApPort::AdiV5(ap) => {
            let bytes = wire.arm_mem_read(clock, ap, address, 1)?;
            if bytes.len() != 4 {
                return Err(protocol(format!(
                    "short memory read at {address:#010x} for the selected AP view"
                )));
            }
            Ok(u32::from_le_bytes(
                bytes[..4].try_into().expect("four bytes"),
            ))
        }
        ApPort::AdiV6(_) => extended_mem_read(wire, capabilities, transport, clock, port, address),
    }
}

type FaultWords = [u32; 7];

fn read_fault_registers(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    secure_view: bool,
) -> Result<(FaultWords, Option<u32>, Option<u32>), ProberError> {
    let mut common = [0u32; 7];
    for (slot, address) in common.iter_mut().zip([
        CORE_SHCSR, CORE_CFSR, CORE_HFSR, CORE_DFSR, CORE_MMFAR, CORE_BFAR, CORE_AFSR,
    ]) {
        *slot = read_word(wire, capabilities, transport, clock, port, address)?;
    }
    let (sfsr, sfar) = if secure_view {
        (
            Some(read_word(
                wire,
                capabilities,
                transport,
                clock,
                port,
                CORE_SFSR,
            )?),
            Some(read_word(
                wire,
                capabilities,
                transport,
                clock,
                port,
                CORE_SFAR,
            )?),
        )
    } else {
        (None, None)
    };
    Ok((common, sfsr, sfar))
}

fn read_view(
    wire: &mut dyn CortexWire,
    capabilities: ArmDfpCapabilities,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
    view: SecurityView,
) -> Result<SecurityViewRegisters, ProberError> {
    let secure_view = matches!(view, SecurityView::Secure);
    // The CSW view does not change the current execution bank of DCRSR.
    let (msp_sel, psp_sel) = if secure_view {
        (MSP_S, PSP_S)
    } else {
        (MSP_NS, PSP_NS)
    };
    let (msp, psp) = match port {
        ApPort::AdiV5(ap) => {
            let ops = [ArmCoreRegOp::Read(msp_sel), ArmCoreRegOp::Read(psp_sel)];
            let limit = transport.core_register_limit(clock, &ops, wire)?;
            let mut values = [0; 2];
            for (chunk, dest) in ops.chunks(limit).zip(values.chunks_mut(limit)) {
                let registers = wire.arm_core_registers_batch(clock, ap, chunk)?;
                if registers.cleanup_status.is_some()
                    || registers.items.len() != chunk.len()
                    || registers.items.iter().any(|item| item.status.is_some())
                {
                    return Err(protocol(
                        "failed to read banked MSP/PSP for the selected AP view",
                    ));
                }
                for (out, item) in dest.iter_mut().zip(registers.items) {
                    *out = item.value;
                }
            }
            (values[0], values[1])
        }
        ApPort::AdiV6(_) => (
            read_core_register_v2(wire, capabilities, transport, clock, port, msp_sel)?,
            read_core_register_v2(wire, capabilities, transport, clock, port, psp_sel)?,
        ),
    };
    let vtor = read_word(wire, capabilities, transport, clock, port, CORE_VTOR)?;
    let ([shcsr, cfsr, hfsr, dfsr, mmfar, bfar, afsr], sfsr, sfar) =
        read_fault_registers(wire, capabilities, transport, clock, port, secure_view)?;
    Ok(SecurityViewRegisters {
        msp,
        psp,
        vtor,
        shcsr,
        cfsr,
        hfsr,
        dfsr,
        mmfar,
        bfar,
        afsr,
        sfsr,
        sfar,
    })
}

pub fn read_security_views(
    wire: &mut dyn CortexWire,
    transport: ArmDapBatchTransport,
    clock: u32,
    port: ApPort,
) -> Result<SecurityViewSnapshot, String> {
    let capabilities = wire
        .arm_dfp_capabilities()
        .map_err(|error| error.to_string())?
        .ok_or("debugger firmware lacks native DFP batch support")?;
    let idr = ap_register(
        wire,
        capabilities,
        transport,
        clock,
        port,
        ADIV5_IDR,
        ADIV6_IDR,
        None,
    )
    .map_err(|error| format!("Cannot read AP IDR for security view mapping: {error}"))?;
    let control = ApViewControl::from_idr(idr)
        .map_err(|error| format!("Cannot map AP security view: {error}"))?;
    let csw = ap_register(
        wire,
        capabilities,
        transport,
        clock,
        port,
        ADIV5_CSW,
        ADIV6_CSW,
        None,
    )
    .map_err(|error| format!("Cannot read AP CSW: {error}"))?;
    let result = (|| -> Result<SecurityViewSnapshot, String> {
        ap_register(
            wire,
            capabilities,
            transport,
            clock,
            port,
            ADIV5_CSW,
            ADIV6_CSW,
            Some(control.select(csw, SecurityView::Secure)),
        )
        .map_err(|error| format!("Cannot switch AP to the secure view: {error}"))?;
        let secure = read_view(
            wire,
            capabilities,
            transport,
            clock,
            port,
            SecurityView::Secure,
        )
        .map_err(|error| format!("Cannot read secure view registers: {error}"))?;
        ap_register(
            wire,
            capabilities,
            transport,
            clock,
            port,
            ADIV5_CSW,
            ADIV6_CSW,
            Some(control.select(csw, SecurityView::NonSecure)),
        )
        .map_err(|error| format!("Cannot switch AP to the non-secure view: {error}"))?;
        let non_secure = read_view(
            wire,
            capabilities,
            transport,
            clock,
            port,
            SecurityView::NonSecure,
        )
        .map_err(|error| format!("Cannot read non-secure view registers: {error}"))?;
        Ok(SecurityViewSnapshot {
            csw_before: csw,
            secure,
            non_secure,
            current_security: None,
        })
    })();
    let restore = ap_register(
        wire,
        capabilities,
        transport,
        clock,
        port,
        ADIV5_CSW,
        ADIV6_CSW,
        Some(csw),
    )
    .map(|_| ())
    .map_err(|error| format!("Cannot restore AP CSW after security snapshot: {error}"));
    match (result, restore) {
        (Ok(mut snapshot), Ok(())) => {
            snapshot.current_security =
                read_word(wire, capabilities, transport, clock, port, DSCSR)
                    .ok()
                    .map(|dscsr| {
                        if dscsr & DSCSR_CDS != 0 {
                            ExecutionSecurityState::Secure
                        } else {
                            ExecutionSecurityState::NonSecure
                        }
                    });
            Ok(snapshot)
        }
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

    const AHB5_IDR: u32 = 0x0477_0035;
    const AXI3_IDR: u32 = 0x0477_0034;
    const APB4_IDR: u32 = 0x0477_0036;

    struct FakeAp {
        caps: ArmDfpCapabilities,
        csw: u32,
        idr: u32,
        fail_secure: bool,
        extended: bool,
        dcr_selector: u8,
        batches: Vec<usize>,
    }

    impl FakeAp {
        fn secure(&self) -> bool {
            let control = ApViewControl::from_idr(self.idr).unwrap();
            !control.is_non_secure(self.csw)
        }

        fn register_word(&self, address: u32) -> u32 {
            let secure = self.secure();
            match address {
                CORE_VTOR => {
                    if secure {
                        0x0020_0000
                    } else {
                        0x0021_0000
                    }
                }
                CORE_SHCSR => 0x0007_0000,
                CORE_CFSR => {
                    if secure {
                        0x0002_0000
                    } else {
                        0x0000_0001
                    }
                }
                CORE_HFSR => 0x0000_0000,
                CORE_DFSR => 0x0000_0001,
                CORE_MMFAR => 0x2000_1234,
                CORE_BFAR => 0x4000_5678,
                CORE_AFSR => 0x0000_0000,
                CORE_SFSR => 0x0000_0048,
                CORE_SFAR => 0x2000_4000,
                DSCSR => DSCSR_CDS,
                _ => 0,
            }
        }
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
            let observed = match ops[0] {
                ArmDapBatchOp::Register {
                    read,
                    offset,
                    value,
                    ..
                } => match (offset, read) {
                    (ADIV5_IDR, _) => self.idr,
                    (ADIV5_CSW, true) => self.csw,
                    (ADIV5_CSW, false) => {
                        self.csw = value;
                        0
                    }
                    _ => unimplemented!(),
                },
                ArmDapBatchOp::AccessPortV2 {
                    read,
                    address,
                    value,
                } if self.extended => match (address & 0xfff, read) {
                    (0xdfc, _) => self.idr,
                    (0xd00, true) => self.csw,
                    (0xd00, false) => {
                        self.csw = value;
                        0
                    }
                    _ => unimplemented!(),
                },
                ArmDapBatchOp::ExtendedMemAp {
                    read,
                    address,
                    value,
                    ..
                } if self.extended => match (address as u32, read) {
                    (DCRSR, false) => {
                        self.dcr_selector = value as u8;
                        0
                    }
                    (DHCSR, true) => 1 << 16,
                    (DCRDR, true) => {
                        if self.fail_secure && self.secure() {
                            return Err(protocol("secure read denied"));
                        }
                        let secure = self.secure();
                        let selector = self.dcr_selector;
                        assert!(matches!(
                            (selector, secure),
                            (MSP_S | PSP_S, true) | (MSP_NS | PSP_NS, false)
                        ));
                        if matches!(selector, MSP_S | MSP_NS) {
                            if secure {
                                0x2000_1000
                            } else {
                                0x2000_2000
                            }
                        } else if secure {
                            0x2000_3000
                        } else {
                            0x2000_4000
                        }
                    }
                    (CORE_VTOR, true)
                    | (CORE_SHCSR, true)
                    | (CORE_CFSR, true)
                    | (CORE_HFSR, true)
                    | (CORE_DFSR, true)
                    | (CORE_MMFAR, true)
                    | (CORE_BFAR, true)
                    | (CORE_AFSR, true)
                    | (CORE_SFSR, true)
                    | (CORE_SFAR, true)
                    | (DSCSR, true) => {
                        if self.fail_secure && self.secure() {
                            return Err(protocol("secure read denied"));
                        }
                        self.register_word(address as u32)
                    }
                    _ => value as u32,
                },
                _ => unimplemented!(),
            };
            Ok(ArmDapBatchResult {
                completed: vec![probe_item(u64::from(observed))],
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
            if self.fail_secure && self.secure() {
                return Err(protocol("secure read denied"));
            }
            Ok(self.register_word(address).to_le_bytes().to_vec())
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
            self.batches.push(ops.len());
            let secure = self.secure();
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
                        (MSP_S, true) => 0x2000_1000,
                        (MSP_NS, false) => 0x2000_2000,
                        (PSP_S, true) => 0x2000_3000,
                        (PSP_NS, false) => 0x2000_4000,
                        _ => panic!("wrong stack bank"),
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

    fn probe_item(value: u64) -> probex_core::ArmDapBatchItem {
        probex_core::ArmDapBatchItem {
            ack: 0,
            value,
            status: FirmwareStatus::Ok,
        }
    }

    fn caps() -> ArmDfpCapabilities {
        ArmDfpCapabilities::from_wire(16, 20_000, 0x3bdb, 0x3ef5)
    }

    #[test]
    fn maps_ap_idr_types_to_their_nonsecure_csw_bit() {
        assert_eq!(
            ApViewControl::from_idr(AHB5_IDR).unwrap(),
            ApViewControl::HnonsecBit30
        );
        assert_eq!(
            ApViewControl::from_idr(0x0477_0031).unwrap(),
            ApViewControl::HnonsecBit30
        );
        assert_eq!(
            ApViewControl::from_idr(AXI3_IDR).unwrap(),
            ApViewControl::NonSecureBit29
        );
        assert_eq!(
            ApViewControl::from_idr(APB4_IDR).unwrap(),
            ApViewControl::NonSecureBit29
        );
        assert_eq!(
            ApViewControl::from_idr(0x0477_0037).unwrap(),
            ApViewControl::NonSecureBit29
        );
        assert!(ApViewControl::from_idr(0x0477_0032).is_err());
        assert!(ApViewControl::from_idr(0x0000_0005).is_err());
        let csw = 0x2300_0052;
        let secure = ApViewControl::HnonsecBit30.select(csw, SecurityView::Secure);
        assert_eq!(secure, csw & !(1 << 30));
        let non_secure = ApViewControl::HnonsecBit30.select(secure, SecurityView::NonSecure);
        assert_eq!(non_secure, csw | (1 << 30));
        assert!(ApViewControl::HnonsecBit30.is_non_secure(non_secure));
        assert!(!ApViewControl::HnonsecBit30.is_non_secure(secure));
    }

    #[test]
    fn reads_both_views_and_restores_the_original_csw() {
        use ArmDapBatchTransport::{Jtag, Swd};
        for (transport, flags, expected) in [
            (Swd, 0x7ef5, &[2, 2][..]),
            (Jtag, 0x7ef5, &[1, 1, 1, 1][..]),
            (Jtag, 0xfef5, &[2, 2][..]),
        ] {
            let mut ap = FakeAp {
                caps: ArmDfpCapabilities::from_wire(16, 20_000, 0x3bdb, flags),
                csw: 0x2300_0052,
                idr: AHB5_IDR,
                fail_secure: false,
                extended: false,
                dcr_selector: 0,
                batches: vec![],
            };
            let snapshot =
                read_security_views(&mut ap, transport, 10_000_000, ApPort::AdiV5(0)).unwrap();
            assert_eq!(snapshot.secure.msp, 0x2000_1000);
            assert_eq!(snapshot.non_secure.msp, 0x2000_2000);
            assert_eq!(snapshot.secure.vtor, 0x0020_0000);
            assert_eq!(snapshot.non_secure.vtor, 0x0021_0000);
            assert_eq!(snapshot.secure.cfsr, 0x0002_0000);
            assert_eq!(snapshot.non_secure.cfsr, 0x0000_0001);
            assert_eq!(snapshot.secure.mmfar, 0x2000_1234);
            assert_eq!(snapshot.non_secure.bfar, 0x4000_5678);
            assert_eq!(snapshot.secure.sfsr, Some(0x48));
            assert_eq!(snapshot.secure.sfar, Some(0x2000_4000));
            assert_eq!(snapshot.non_secure.sfsr, None);
            assert_eq!(
                snapshot.current_security,
                Some(ExecutionSecurityState::Secure)
            );
            assert_eq!(ap.csw, 0x2300_0052);
            assert_eq!(ap.batches, expected);
        }
    }

    #[test]
    fn reads_both_views_through_an_apv2_port_and_restores_csw() {
        let mut ap = FakeAp {
            caps: caps(),
            csw: 0x2300_0052,
            idr: AHB5_IDR,
            fail_secure: false,
            extended: true,
            dcr_selector: 0,
            batches: vec![],
        };
        let snapshot = read_security_views(
            &mut ap,
            ArmDapBatchTransport::Swd,
            1_000_000,
            ApPort::AdiV6(0x1000_0000),
        )
        .unwrap();
        assert_eq!(snapshot.secure.msp, 0x2000_1000);
        assert_eq!(snapshot.non_secure.psp, 0x2000_4000);
        assert_eq!(snapshot.secure.vtor, 0x0020_0000);
        assert_eq!(snapshot.non_secure.vtor, 0x0021_0000);
        assert_eq!(snapshot.secure.sfsr, Some(0x48));
        assert_eq!(snapshot.non_secure.sfsr, None);
        assert_eq!(ap.csw, 0x2300_0052);
    }

    #[test]
    fn restores_csw_when_a_view_read_fails() {
        let mut ap = FakeAp {
            caps: caps(),
            csw: 0x2300_0052,
            idr: AHB5_IDR,
            fail_secure: true,
            extended: false,
            dcr_selector: 0,
            batches: vec![],
        };
        let error = read_security_views(
            &mut ap,
            ArmDapBatchTransport::Swd,
            1_000_000,
            ApPort::AdiV5(0),
        )
        .unwrap_err();
        assert!(error.contains("secure view"), "{error}");
        assert_eq!(ap.csw, 0x2300_0052);
    }
}
