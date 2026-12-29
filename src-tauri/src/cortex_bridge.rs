// SPDX-License-Identifier: BSD-3-Clause
//! Synchronous `CortexWire` transport for the vendored probex-cortex engine.
//!
//! The engine runs on a blocking thread, while the USB session is owned by
//! Tauri's async worker. Every wire operation crosses that boundary as one
//! frame request; only one request can be in flight because the engine's
//! methods are synchronous.

use probex_core::clock::{sleep, Instant};
use probex_core::{
    ArmCoreRegBatchResult, ArmCoreRegItemResult, ArmCoreRegOp, ArmCoreStatus, ArmDapBatchOp,
    ArmDapBatchResult, ArmDapBatchTransport, ArmDapReport, ArmDapTransferResult,
    ArmDfpCapabilities, ArmNresetOp, ArmPowerUpResult, ArmSwdProbeResult, ArmSwjPinCapabilities,
    CortexWire, FirmwareStatus, ProberError,
};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::time::Duration;

const TUNNEL_CONTROL: u8 = 0x00;
const TUNNEL_ARM: u8 = 0x03;

const OP_PROBE_SWD: u8 = 0x01;
const OP_TRANSFER_SWD: u8 = 0x02;
const OP_MEM_READ: u8 = 0x03;
const OP_MEM_WRITE: u8 = 0x04;
const OP_NRESET: u8 = 0x05;
const OP_ATTACH_JTAG: u8 = 0x06;
const OP_ATTACH_JTAG_CHAIN: u8 = 0x0c;
const OP_CORE_REGISTER_BATCH: u8 = 0x09;
const OP_GET_DFP_CAPS: u8 = 0x0a;
const OP_EXECUTE_DAP_BATCH: u8 = 0x0b;
const OP_SWJ_PINS: u8 = 0x0d;
const OP_RELEASE: u8 = 0x23;

const DCB_DHCSR: u32 = 0xe000_edf0;
const DCB_DFSR: u32 = 0xe000_ed30;
const DHCSR_DBGKEY: u32 = 0xa05f << 16;
const DHCSR_C_DEBUGEN: u32 = 1 << 0;
const DHCSR_C_HALT: u32 = 1 << 1;
const DHCSR_C_STEP: u32 = 1 << 2;
const DHCSR_S_REGRDY: u32 = 1 << 16;
const DHCSR_S_HALT: u32 = 1 << 17;
const DHCSR_S_SLEEP: u32 = 1 << 18;
const DHCSR_S_LOCKUP: u32 = 1 << 19;
const DHCSR_S_RETIRE_ST: u32 = 1 << 24;
const DHCSR_S_RESET_ST: u32 = 1 << 25;

const MAX_WORDS: usize = 2040;
const FRAME_TIMEOUT_MS: u64 = 3000;

/// The optional execution-context snapshot travels outside CortexWire.
/// Decode its two fixed reads with the same backend as a managed batch.
#[derive(serde::Deserialize)]
pub struct ApSnapshotFault {
    caps: Vec<u8>,
    ap: u8,
    base: Option<u64>,
    receipt: Vec<u8>,
}

impl ApSnapshotFault {
    pub fn describe(self) -> Result<String, String> {
        let caps = ArmDfpCapabilities::decode_body(&self.caps)
            .map_err(|e| e.to_string())?
            .ok_or("Unsupported DFP capabilities")?;
        use probex_cortex::debug_view::MemAp;
        let port = self.base.map_or(MemAp::V1(self.ap), MemAp::V2);
        let ops = [port.idr()?, port.csw(None)?];
        if !caps.supports(ArmDapBatchTransport::Swd, ops[0]) {
            return Err("Unsupported snapshot route".into());
        }
        let report = caps
            .decode_batch_report(ArmDapBatchTransport::Swd, &self.receipt, &ops)
            .map_err(|e| e.to_string())?;
        let failure = report
            .result
            .failure
            .ok_or("Expected an AP snapshot failure")?;
        let diag = report.diagnostic.ok_or("Missing SWD diagnostic")?;
        let register = ["IDR", "CSW"][failure.index];
        Ok(format!("AP {} {register} read failed. {diag}", self.ap))
    }
}

fn protocol(message: impl Into<String>) -> ProberError {
    ProberError::Protocol(message.into())
}

#[derive(Clone, Debug)]
pub struct ExchangeReply {
    pub status: u8,
    pub body: Vec<u8>,
}

/// One frame with separate tunnel, opcode and body, matching the existing
/// backend transport. Implementations must not reuse a session concurrently.
pub trait ArmExchange: Send {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<ExchangeReply, String>;
}

// A Tauri operation borrows a fresh bridge. Keep negotiated firmware facts
// with the USB connection, never with a device name or the selected AP.
#[derive(Default)]
pub(crate) struct NativeSession {
    native: probex_core::ArmNativeState,
    dfp: Option<Option<ArmDfpCapabilities>>,
    flags: Option<u16>,
}
pub(crate) type SharedNative = std::sync::Arc<std::sync::Mutex<NativeSession>>;

pub(crate) fn validate_register_batch(ops: &[ArmCoreRegOp]) -> Result<(), String> {
    use probex_core::ArmCoreRegOp as Reg;
    if ops.is_empty()
        || ops.len() > 16
        || ops.iter().any(|op| {
            let (Reg::Read(sel) | Reg::Write(sel, _)) = *op;
            !matches!(sel,0..=0x12|0x14|0x18..=0x1f|0x21..=0x24|0x40..=0x5f)
        })
    {
        return Err("Invalid Cortex-M register batch".into());
    }
    Ok(())
}

pub(crate) fn native_profile(
    caps: Option<probex_core::ArmNativeCapabilities>,
    clock: u32,
    apv2: bool,
) -> serde_json::Value {
    let Some(c) = caps else {
        return serde_json::Value::Null;
    };
    let limit = (1..=16)
        .rev()
        .find(|&n| c.supports_group(clock, apv2, n))
        .unwrap_or(0);
    serde_json::json!({"actions":c.actions,"maxWaitMs":c.max_wait_ms,"trackedPoints":c.tracked_points,
    "maxGroup":limit,"apv2":c.supports_apv2_core(),"apv2Extensions":c.supports_apv2_extensions(),
    "fpbFull":c.supports_fpb_full(),"waitEvent":c.supports_wait_event()})
}

// The firmware resolves SELECT and MEM-AP identity before touching DRW.
// Later SELECTs in a multi-op batch cannot justify replaying its prefix.
// In particular, zero completed items alone says nothing about read-clear
// registers or posted writes. Raw transfers and opaque failures stay fatal.
fn swd_read_not_started(
    transport: ArmDapBatchTransport,
    ops: &[ArmDapBatchOp],
    report: &ArmDapReport<ArmDapBatchResult>,
) -> bool {
    use probex_core::ArmDapStage::{Cfg, Dp, Idr, Select};
    let (Some(failed), Some(diag)) = (&report.result.failure, report.diagnostic) else {
        return false;
    };
    let safe_setup = match ops.first() {
        Some(ArmDapBatchOp::ExtendedMemAp { read: true, .. }) => {
            matches!(diag.stage, Select | Idr | Cfg) || (diag.stage == Dp && diag.request & 15 == 2)
        }
        Some(ArmDapBatchOp::MemAp {
            read: true,
            ignore_fault: false,
            ..
        }) => diag.stage == Select,
        _ => false,
    };
    transport == ArmDapBatchTransport::Swd
        && safe_setup
        && ops.iter().all(|op| {
            matches!(
                op,
                ArmDapBatchOp::ExtendedMemAp { read: true, .. }
                    | ArmDapBatchOp::MemAp {
                        read: true,
                        ignore_fault: false,
                        ..
                    }
            )
        })
        && failed.index == 0
        && report.result.completed.is_empty()
        && failed.status == FirmwareStatus::IoFault
        && diag.primary_status == FirmwareStatus::IoFault
        && failed.ack == diag.ack
        && matches!(diag.ack, 3 | 5 | 6 | 7)
        && diag.abort.is_none()
        && diag.restore.is_none()
        && diag.cleanup_failure.is_none()
}

pub(crate) fn point_reply(
    op: probex_core::ArmNativeOp,
    r: probex_core::ArmNativeReceipt,
    caps: Option<probex_core::ArmNativeCapabilities>,
) -> serde_json::Value {
    use probex_core::{ArmNativeOp as Op, ArmPointKind};
    let installed = matches!(op, Op::InstallGroup { .. }).then_some(r.detail);
    let full = match op {
        Op::Install {
            kind: ArmPointKind::Execute,
            ..
        } => caps.is_some_and(|c| r.fpb_full(c)),
        Op::InstallGroup { count, .. } => {
            r.status == FirmwareStatus::Ok
                && r.cleanup == FirmwareStatus::Ok
                && r.detail < u32::from(count)
        }
        _ => false,
    };
    serde_json::json!({"primary":r.status as u8,"cleanup":r.cleanup as u8,"token":r.token,"detail":r.detail,"matches":r.observed_dwt_matches(),"slot":r.point_slot(),"installed":installed,"fpbFull":full})
}
pub struct CortexWireBridge<E: ArmExchange> {
    native: Option<SharedNative>,
    exchange: E,
    owns_transport: bool,
    pub(crate) swd_dpidr: Option<u32>,
    pub(crate) swd_targetsel: Option<u32>,
    block_flags: Option<u16>,
    dfp_capabilities: Option<Option<ArmDfpCapabilities>>,
}

impl<E: ArmExchange> CortexWireBridge<E> {
    pub fn new(exchange: E) -> Self {
        Self {
            exchange,
            owns_transport: true,
            swd_dpidr: None,
            swd_targetsel: None,
            native: None,
            block_flags: None,
            dfp_capabilities: None,
        }
    }

    // A temporary Arm may reconnect after SYSRESETREQ. Its caller still owns
    // the probe link when the temporary programmer is dropped.
    pub fn borrowed(exchange: E) -> Self {
        Self {
            owns_transport: false,
            ..Self::new(exchange)
        }
    }

    // Only the desktop debug owner may opt into the connection's token stream.
    pub(crate) fn with_native(mut self, state: SharedNative) -> Self {
        self.native = Some(state);
        self
    }

    // A temporary adapter borrows the capability cache of its connection.
    // Retain a local cache for adapters without a shared desktop session.
    fn with_block_flags<T>(
        &mut self,
        op: impl FnOnce(&mut Self, &mut Option<u16>) -> Result<T, ProberError>,
    ) -> Result<T, ProberError> {
        let shared = self.native.clone();
        let mut session = shared
            .as_ref()
            .map(|s| s.lock().map_err(|_| protocol("ARM session unavailable")))
            .transpose()?;
        let mut flags = session.as_ref().map_or(self.block_flags, |s| s.flags);
        let result = op(self, &mut flags);
        if let Some(s) = session.as_mut() {
            s.flags = flags
        } else {
            self.block_flags = flags
        }
        result
    }

    // ARM IHI 0031G B4.2.5 p.115 and IHI 0074D B4.2.5 p.123:
    // "then attempt a line reset." Never probe CTRL/STAT on an unsynchronized DP.
    // https://documentation-service.arm.com/static/622222b2e6f58973271ebc21?token=#page=115
    // https://documentation-service.arm.com/static/62221ef4e6f58973271ebc1d#page=123
    // The firmware has released the potential data phase. Reattach under
    // the same lease. A multidrop DP must be selected again before DPIDR.
    fn resync_swd(&mut self, hz: u32) -> bool {
        let Some(expected) = self.swd_dpidr else {
            return false;
        };
        if let Some(targetsel) = self.swd_targetsel {
            // A block transfer may hold the native session mutex. Read the
            // capabilities directly, without taking that mutex a second time.
            let Ok(body) = self.arm(OP_GET_DFP_CAPS, &[], FRAME_TIMEOUT_MS) else {
                return false;
            };
            let Ok(Some(caps)) = ArmDfpCapabilities::decode_body(&body) else {
                return false;
            };
            let select = ArmDapBatchOp::SwdTargetSelect {
                targetsel,
                wake_from_dormant: false,
            };
            let Ok(result) =
                self.arm_execute_dap_batch(caps, ArmDapBatchTransport::Swd, hz, &[select])
            else {
                return false;
            };
            let identity = (u64::from(targetsel) << 32) | u64::from(expected);
            if result.failure.is_some()
                || !matches!(result.completed.as_slice(), [item] if item.value == identity)
            {
                return false;
            }
        } else if !self
            .arm_swd_probe(hz)
            .is_ok_and(|p| p.ack == 1 && p.dpidr == expected)
        {
            return false;
        }
        const POWER_ACK: u32 = (1 << 31) | (1 << 29);
        const STICKY_ERRORS: u32 = (1 << 7) | (1 << 5) | (1 << 4) | (1 << 1);
        self.arm_dap_transfer(hz, false, true, 4, false, false, 0)
            .is_ok_and(|r| {
                r.data
                    .is_some_and(|v| v & (POWER_ACK | STICKY_ERRORS) == POWER_ACK)
            })
    }

    fn native_exchange(&mut self, frame: &[u8]) -> Result<Vec<u8>, ProberError> {
        let reply = self.raw_arm(frame[0], &frame[1..], 3000)?;
        let mut response = vec![frame[0], reply.status];
        response.extend(reply.body);
        Ok(response)
    }

    fn raw_arm(
        &mut self,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<ExchangeReply, ProberError> {
        let first = self
            .exchange
            .exchange(TUNNEL_ARM, opcode, body, timeout_ms)
            .map_err(protocol)?;
        let Some(error) = ProberError::arm_swd_protocol_error(opcode, first.status, &first.body)
        else {
            return Ok(first);
        };
        // Only a complete request header identifies a usable SWD clock.
        // Preserve the original error regardless of the resync result.
        let header_len = if opcode == OP_CORE_REGISTER_BATCH {
            6
        } else {
            12
        };
        if body.len() >= header_len {
            let hz = u32::from_le_bytes(body[..4].try_into().unwrap());
            let synchronized = self.resync_swd(hz);
            eprintln!("{error}, synchronized={synchronized}");
        }
        Err(error)
    }

    fn arm(&mut self, opcode: u8, body: &[u8], timeout_ms: u64) -> Result<Vec<u8>, ProberError> {
        let reply = self.raw_arm(opcode, body, timeout_ms)?;
        if reply.status != 0 {
            // A decoded target fault is distinct from a lost or malformed receipt.
            let status = FirmwareStatus::from_u8(reply.status).ok_or_else(|| {
                protocol(format!(
                    "Unknown ARM response status 0x{:02x}",
                    reply.status
                ))
            })?;
            return Err(ProberError::FirmwareError {
                tunnel: TUNNEL_ARM,
                opcode,
                status,
                message: format!(
                    "ARM operation 0x{opcode:02x} failed with firmware status {status:?}"
                ),
            });
        }
        Ok(reply.body)
    }

    fn mem_read_words(
        &mut self,
        clock: u32,
        ap: u8,
        address: u32,
        words: u32,
    ) -> Result<Vec<u8>, ProberError> {
        if address & 3 != 0 || words == 0 {
            return Err(protocol(
                "ARM MEM-AP read requires a word-aligned address and words > 0",
            ));
        }
        // Validate the whole range before allocating or submitting any chunk.
        let bytes = words
            .checked_mul(4)
            .filter(|bytes| address.checked_add(bytes - 1).is_some())
            .ok_or_else(|| protocol("ARM MEM-AP read range overflows"))?;
        let mut out = Vec::with_capacity(bytes as usize);
        let mut cursor = 0u32;
        while cursor < words {
            let chunk = (words - cursor).min(MAX_WORDS as u32) as u16;
            let mut body = Vec::with_capacity(12);
            body.extend_from_slice(&clock.to_le_bytes());
            body.extend_from_slice(&(address + cursor * 4).to_le_bytes());
            body.extend_from_slice(&chunk.to_le_bytes());
            body.extend_from_slice(&[ap, 0]);
            let reply = self.arm(OP_MEM_READ, &body, FRAME_TIMEOUT_MS)?;
            let expected = usize::from(chunk) * 4;
            if reply.len() != expected {
                return Err(protocol(format!(
                    "ARM MEM-AP read returned {} of {expected} bytes",
                    reply.len()
                )));
            }
            out.extend_from_slice(&reply);
            cursor += u32::from(chunk);
        }
        Ok(out)
    }

    fn mem_write_words(
        &mut self,
        clock: u32,
        ap: u8,
        address: u32,
        data: &[u8],
    ) -> Result<(), ProberError> {
        if address & 3 != 0 || data.is_empty() || !data.len().is_multiple_of(4) {
            return Err(protocol(
                "ARM MEM-AP write requires a word-aligned address and word-multiple data",
            ));
        }
        let bytes = u32::try_from(data.len())
            .ok()
            .filter(|bytes| address.checked_add(bytes - 1).is_some())
            .ok_or_else(|| protocol("ARM MEM-AP write range overflows"))?;
        let words = bytes / 4;
        let mut cursor = 0u32;
        while cursor < words {
            let chunk = (words - cursor).min(MAX_WORDS as u32) as u16;
            let byte_offset = cursor as usize * 4;
            let byte_len = usize::from(chunk) * 4;
            let mut body = Vec::with_capacity(12 + byte_len);
            body.extend_from_slice(&clock.to_le_bytes());
            body.extend_from_slice(&(address + byte_offset as u32).to_le_bytes());
            body.extend_from_slice(&chunk.to_le_bytes());
            body.extend_from_slice(&[ap, 0]);
            body.extend_from_slice(&data[byte_offset..byte_offset + byte_len]);
            if !self.arm(OP_MEM_WRITE, &body, FRAME_TIMEOUT_MS)?.is_empty() {
                return Err(protocol("invalid ARM MEM-AP write receipt"));
            }
            cursor += u32::from(chunk);
        }
        Ok(())
    }

    fn read_u32(&mut self, clock: u32, ap: u8, address: u32) -> Result<u32, ProberError> {
        let bytes = self.mem_read_words(clock, ap, address, 1)?;
        Ok(u32::from_le_bytes(
            bytes[..4].try_into().expect("four bytes"),
        ))
    }

    fn write_u32(
        &mut self,
        clock: u32,
        ap: u8,
        address: u32,
        value: u32,
    ) -> Result<(), ProberError> {
        self.mem_write_words(clock, ap, address, &value.to_le_bytes())
    }

    fn core_status(&mut self, clock: u32, ap: u8) -> Result<ArmCoreStatus, ProberError> {
        let dhcsr = self.read_u32(clock, ap, DCB_DHCSR)?;
        let dfsr = self.read_u32(clock, ap, DCB_DFSR)?;
        Ok(core_status(dhcsr, dfsr))
    }
}

fn core_status(dhcsr: u32, dfsr: u32) -> ArmCoreStatus {
    ArmCoreStatus {
        dhcsr,
        dfsr,
        halted: dhcsr & DHCSR_S_HALT != 0,
        sleeping: dhcsr & DHCSR_S_SLEEP != 0,
        lockup: dhcsr & DHCSR_S_LOCKUP != 0,
        debug_enabled: dhcsr & DHCSR_C_DEBUGEN != 0,
        reset_sticky: dhcsr & DHCSR_S_RESET_ST != 0,
        retire_sticky: dhcsr & DHCSR_S_RETIRE_ST != 0,
    }
}

impl<E: ArmExchange> CortexWire for CortexWireBridge<E> {
    fn arm_native_capabilities(
        &mut self,
    ) -> Result<Option<probex_core::ArmNativeCapabilities>, ProberError> {
        let Some(state) = self.native.clone() else {
            return Ok(None);
        };
        let mut state = state
            .lock()
            .map_err(|_| protocol("ARM session unavailable"))?;
        state
            .native
            .capabilities(|frame| self.native_exchange(frame))
    }
    fn arm_native_command(
        &mut self,
        clock: u32,
        ap: u8,
        op: probex_core::ArmNativeOp,
    ) -> Result<probex_core::ArmNativeReceipt, ProberError> {
        let state = self
            .native
            .clone()
            .ok_or_else(|| protocol("Missing ARM session"))?;
        let mut state = state
            .lock()
            .map_err(|_| protocol("ARM session unavailable"))?;
        state
            .native
            .command(clock, ap, op, |frame| self.native_exchange(frame))
    }
    fn arm_apv2_point(
        &mut self,
        clock: u32,
        base: u64,
        op: probex_core::ArmNativeOp,
    ) -> Result<probex_core::ArmNativeReceipt, ProberError> {
        let state = self
            .native
            .clone()
            .ok_or_else(|| protocol("Missing ARM session"))?;
        let mut state = state
            .lock()
            .map_err(|_| protocol("ARM session unavailable"))?;
        state
            .native
            .apv2_point(clock, base, op, |frame| self.native_exchange(frame))
    }

    fn arm_apv2_registers_batch(
        &mut self,
        clock: u32,
        base: u64,
        ops: &[ArmCoreRegOp],
    ) -> Result<Option<ArmCoreRegBatchResult>, ProberError> {
        let Some(state) = self.native.clone() else {
            return Ok(None);
        };
        let mut state = state
            .lock()
            .map_err(|_| protocol("ARM session unavailable"))?;
        state
            .native
            .try_apv2_registers(clock, base, ops, 4092, |frame| self.native_exchange(frame))
    }

    fn arm_step_registers(
        &mut self,
        clock: u32,
        ap: u8,
    ) -> Result<Option<(ArmCoreStatus, [u32; 17])>, ProberError> {
        let Some(state) = self.native.clone() else {
            return Ok(None);
        };
        let mut state = state
            .lock()
            .map_err(|_| protocol("ARM session unavailable"))?;
        let stop = state
            .native
            .step_snapshot(clock, ap, 0, 4092, |frame| self.native_exchange(frame))?;
        Ok(stop.map(|(receipt, regs)| (receipt.core.expect("validated step"), regs)))
    }

    fn arm_apv2_core(
        &mut self,
        clock: u32,
        base: u64,
        op: probex_core::Apv2Action,
    ) -> Result<Option<probex_core::Apv2Stop>, ProberError> {
        let Some(state) = self.native.clone() else {
            return Ok(None);
        };
        let mut state = state
            .lock()
            .map_err(|_| protocol("ARM session unavailable"))?;
        state
            .native
            .try_apv2_core(clock, base, op, 8180, |frame| self.native_exchange(frame))
    }

    fn arm_apv2_mem_read(
        &mut self,
        clock: u32,
        base: u64,
        address: u32,
        words: u32,
    ) -> Result<Option<Vec<u8>>, ProberError> {
        let Some(caps) = self.arm_dfp_capabilities()? else {
            return Ok(None);
        };
        caps.read_swd_block(8180, clock, base, address, words, |frame| {
            self.native_exchange(frame)
        })
    }

    fn arm_apv2_mem_write(
        &mut self,
        clock: u32,
        base: u64,
        address: u32,
        data: &[u8],
    ) -> Result<Option<()>, ProberError> {
        let Some(caps) = self.arm_dfp_capabilities()? else {
            return Ok(None);
        };
        self.with_block_flags(|wire, flags| {
            caps.write_apv2_block(
                ArmDapBatchTransport::Swd,
                flags,
                8180,
                clock,
                base,
                address,
                data,
                |frame| wire.native_exchange(frame),
            )
        })
    }

    fn arm_jtag_apv2_mem_read(
        &mut self,
        clock: u32,
        base: u64,
        address: u32,
        words: u32,
    ) -> Result<Option<Vec<u8>>, ProberError> {
        let Some(caps) = self.arm_dfp_capabilities()? else {
            return Ok(None);
        };
        self.with_block_flags(|wire, flags| {
            caps.read_apv2_block(
                ArmDapBatchTransport::Jtag,
                flags,
                8180,
                clock,
                base,
                address,
                words,
                |frame| wire.native_exchange(frame),
            )
        })
    }

    fn arm_jtag_apv2_mem_write(
        &mut self,
        clock: u32,
        base: u64,
        address: u32,
        data: &[u8],
    ) -> Result<Option<()>, ProberError> {
        let Some(caps) = self.arm_dfp_capabilities()? else {
            return Ok(None);
        };
        self.with_block_flags(|wire, flags| {
            caps.write_apv2_block(
                ArmDapBatchTransport::Jtag,
                flags,
                8180,
                clock,
                base,
                address,
                data,
                |frame| wire.native_exchange(frame),
            )
        })
    }

    fn arm_dfp_capabilities(&mut self) -> Result<Option<ArmDfpCapabilities>, ProberError> {
        if let Some(capabilities) = self.dfp_capabilities {
            return Ok(capabilities);
        }
        let shared = self.native.clone();
        let mut session = shared
            .as_ref()
            .map(|s| s.lock().map_err(|_| protocol("ARM session unavailable")))
            .transpose()?;
        if let Some(cached) = session.as_ref().and_then(|s| s.dfp) {
            self.dfp_capabilities = Some(cached);
            return Ok(cached);
        }
        let reply = self.raw_arm(OP_GET_DFP_CAPS, &[], FRAME_TIMEOUT_MS)?;
        if reply.status == FirmwareStatus::UnsupportedOpcode as u8 {
            if let Some(s) = session.as_mut() {
                s.dfp = Some(None)
            }
            self.dfp_capabilities = Some(None);
            return Ok(None);
        }
        if reply.status != 0 {
            return Err(protocol(format!(
                "ARM DFP capability query failed with firmware status 0x{:02x}",
                reply.status
            )));
        }
        let caps = ArmDfpCapabilities::decode_body(&reply.body)?;
        if let Some(s) = session.as_mut() {
            s.dfp = Some(caps)
        }
        self.dfp_capabilities = Some(caps);
        Ok(caps)
    }

    fn arm_swj_pin_capabilities(&mut self) -> Result<ArmSwjPinCapabilities, ProberError> {
        let body = self.arm(OP_SWJ_PINS, &[], FRAME_TIMEOUT_MS)?;
        if body.len() != 8 {
            return Err(protocol(format!(
                "invalid ARM SWJ pin capacity reply: {} bytes",
                body.len()
            )));
        }
        Ok(ArmSwjPinCapabilities {
            swd_drive: body[0],
            swd_read: body[1],
            jtag_drive: body[2],
            jtag_read: body[3],
            max_wait_us: u32::from_le_bytes(body[4..8].try_into().expect("four bytes")),
        })
    }

    fn arm_swj_pins(
        &mut self,
        transport: ArmDapBatchTransport,
        output: u8,
        select: u8,
        wait_us: u32,
    ) -> Result<u8, ProberError> {
        if wait_us > 20_000 {
            return Err(protocol("SWJ pin wait exceeds the firmware 20 ms limit"));
        }
        let mut body = Vec::with_capacity(8);
        body.extend_from_slice(&[transport as u8, output, select, 0]);
        body.extend_from_slice(&wait_us.to_le_bytes());
        let reply = self.arm(OP_SWJ_PINS, &body, FRAME_TIMEOUT_MS)?;
        if reply.len() != 1 {
            return Err(protocol(format!(
                "invalid ARM SWJ pin reply: {} bytes",
                reply.len()
            )));
        }
        Ok(reply[0])
    }

    fn arm_swd_probe(&mut self, clock_hz: u32) -> Result<ArmSwdProbeResult, ProberError> {
        let reply = self.arm(OP_PROBE_SWD, &clock_hz.to_le_bytes(), FRAME_TIMEOUT_MS)?;
        if reply.len() < 8 {
            return Err(protocol(format!(
                "short ARM SWD probe reply: {} bytes",
                reply.len()
            )));
        }
        let dpidr = u32::from_le_bytes(reply[4..8].try_into().expect("four bytes"));
        if reply[0] == 1 && (dpidr & 1 == 0 || dpidr == u32::MAX) {
            return Err(protocol("Invalid SWD DPIDR"));
        }
        Ok(ArmSwdProbeResult {
            ack: reply[0],
            dpidr,
        })
    }

    fn arm_jtag_attach(&mut self, clock_hz: u32, bypass_ir_bits: u8) -> Result<u32, ProberError> {
        self.arm_jtag_attach_flags(clock_hz, bypass_ir_bits, 0)
    }

    fn arm_jtag_attach_from_idle(
        &mut self,
        clock_hz: u32,
        bypass_ir_bits: u8,
    ) -> Result<u32, ProberError> {
        self.arm_jtag_attach_flags(clock_hz, bypass_ir_bits, 1)
    }

    fn arm_jtag_attach_chain(
        &mut self,
        clock_hz: u32,
        active_tap: u8,
        ir_lengths: &[u8],
        from_idle: bool,
    ) -> Result<u32, ProberError> {
        if ir_lengths.is_empty()
            || ir_lengths.len() > 16
            || ir_lengths.get(usize::from(active_tap)) != Some(&4)
            || ir_lengths.contains(&0)
            || ir_lengths.iter().map(|&v| u16::from(v)).sum::<u16>() > 64
        {
            return Err(protocol("invalid ARM JTAG chain geometry"));
        }
        let mut body = Vec::with_capacity(8 + ir_lengths.len());
        body.extend_from_slice(&clock_hz.to_le_bytes());
        body.extend_from_slice(&[active_tap, u8::from(from_idle), ir_lengths.len() as u8, 0]);
        body.extend_from_slice(ir_lengths);
        let reply = self.arm(OP_ATTACH_JTAG_CHAIN, &body, FRAME_TIMEOUT_MS)?;
        if reply.len() < 4 {
            return Err(protocol("short ARM JTAG chain reply"));
        }
        Ok(u32::from_le_bytes(
            reply[..4].try_into().expect("four bytes"),
        ))
    }

    fn arm_dap_transfer(
        &mut self,
        clock_hz: u32,
        ap_not_dp: bool,
        read: bool,
        reg_addr_bits: u8,
        check_overrun: bool,
        line_reset: bool,
        write_data: u32,
    ) -> Result<ArmDapTransferResult, ProberError> {
        if reg_addr_bits & !0x0c != 0 {
            return Err(protocol(format!(
                "invalid DAP register offset 0x{reg_addr_bits:02x}"
            )));
        }
        let flags = u8::from(ap_not_dp)
            | (u8::from(read) << 1)
            | (reg_addr_bits & 0x0c)
            | (u8::from(check_overrun) << 4)
            | (u8::from(line_reset) << 5);
        let mut body = Vec::with_capacity(12);
        body.extend_from_slice(&clock_hz.to_le_bytes());
        body.extend_from_slice(&[flags, 0, 0, 0]);
        if !read {
            body.extend_from_slice(&write_data.to_le_bytes());
        }
        let reply = self.arm(OP_TRANSFER_SWD, &body, FRAME_TIMEOUT_MS)?;
        if reply.first() != Some(&1) {
            return Err(protocol("ARM DAP transfer not acknowledged"));
        }
        if reply.len() < if read { 8 } else { 1 } {
            return Err(protocol(format!(
                "short ARM DAP transfer reply: {} bytes",
                reply.len()
            )));
        }
        Ok(ArmDapTransferResult {
            ack: reply[0],
            data: read.then(|| u32::from_le_bytes(reply[4..8].try_into().expect("four bytes"))),
        })
    }

    fn arm_dap_power_up(&mut self, clock_hz: u32) -> Result<ArmPowerUpResult, ProberError> {
        self.arm_dap_transfer(clock_hz, false, false, 0, false, false, 0x1e)?;
        self.arm_dap_transfer(clock_hz, false, false, 8, false, false, 0)?;
        self.arm_dap_transfer(clock_hz, false, false, 4, false, false, 0x5000_0000)?;
        let deadline = Instant::now() + Duration::from_millis(200);
        loop {
            let ctrl_stat = self
                .arm_dap_transfer(clock_hz, false, true, 4, false, false, 0)?
                .data
                .unwrap_or(0);
            let debug_powered = ctrl_stat & (1 << 29) != 0;
            let system_powered = ctrl_stat & (1 << 31) != 0;
            if debug_powered && system_powered {
                return Ok(ArmPowerUpResult {
                    ctrl_stat,
                    debug_powered,
                    system_powered,
                });
            }
            if Instant::now() >= deadline {
                return Err(protocol(format!(
                    "DAP power-up timed out (CTRL/STAT={ctrl_stat:#010x})"
                )));
            }
            sleep(Duration::from_millis(2));
        }
    }

    fn arm_validate_dap_batch(
        &self,
        capabilities: ArmDfpCapabilities,
        transport: ArmDapBatchTransport,
        clock_hz: u32,
        ops: &[ArmDapBatchOp],
    ) -> Result<(), ProberError> {
        capabilities
            .encode_batch_report(transport, clock_hz, ops, 8180)
            .map(|_| ())
    }

    fn arm_execute_dap_batch(
        &mut self,
        capabilities: ArmDfpCapabilities,
        transport: ArmDapBatchTransport,
        clock_hz: u32,
        ops: &[ArmDapBatchOp],
    ) -> Result<ArmDapBatchResult, ProberError> {
        Ok(self
            .arm_execute_dap_batch_report(capabilities, transport, clock_hz, ops)?
            .result)
    }

    fn arm_execute_dap_batch_report(
        &mut self,
        capabilities: ArmDfpCapabilities,
        transport: ArmDapBatchTransport,
        clock_hz: u32,
        ops: &[ArmDapBatchOp],
    ) -> Result<ArmDapReport<ArmDapBatchResult>, ProberError> {
        let packet = capabilities.encode_batch_report(transport, clock_hz, ops, 8180)?;
        let timeout = u64::from(capabilities.max_batch_us / 1000).saturating_add(1500);
        let reply = self.raw_arm(OP_EXECUTE_DAP_BATCH, &packet[1..], timeout)?;
        let mut response = vec![OP_EXECUTE_DAP_BATCH, reply.status];
        response.extend(reply.body);
        let first = capabilities.decode_batch_report(transport, &response, ops)?;
        if swd_read_not_started(transport, ops, &first) {
            // Preserve the first failure even if the DP is accessible again.
            // SELECT occurs several times while discovering an APv2 bank.
            let synchronized = self.resync_swd(clock_hz);
            eprintln!(
                "SWD at {clock_hz} Hz: {:?}, synchronized={synchronized}, no replay",
                first.diagnostic
            );
        }
        Ok(first)
    }

    fn arm_nreset(&mut self, op: ArmNresetOp) -> Result<bool, ProberError> {
        let reply = self.arm(OP_NRESET, &[op as u8], FRAME_TIMEOUT_MS)?;
        match (op, reply.as_slice()) {
            (ArmNresetOp::Assert | ArmNresetOp::Query, [1]) => Ok(true),
            (ArmNresetOp::Release | ArmNresetOp::Query, [0]) => Ok(false),
            _ => Err(protocol("Unexpected nRESET state")),
        }
    }

    fn arm_mem_read(
        &mut self,
        clock_hz: u32,
        ap: u8,
        address: u32,
        words: u32,
    ) -> Result<Vec<u8>, ProberError> {
        self.mem_read_words(clock_hz, ap, address, words)
    }

    fn arm_mem_write(
        &mut self,
        clock_hz: u32,
        ap: u8,
        address: u32,
        data: &[u8],
    ) -> Result<(), ProberError> {
        self.mem_write_words(clock_hz, ap, address, data)
    }

    fn arm_core_status(&mut self, clock_hz: u32, ap: u8) -> Result<ArmCoreStatus, ProberError> {
        self.core_status(clock_hz, ap)
    }

    fn arm_core_halt(&mut self, clock_hz: u32, ap: u8) -> Result<ArmCoreStatus, ProberError> {
        self.write_u32(
            clock_hz,
            ap,
            DCB_DHCSR,
            DHCSR_DBGKEY | DHCSR_C_DEBUGEN | DHCSR_C_HALT,
        )?;
        let deadline = Instant::now() + Duration::from_millis(200);
        loop {
            let status = self.core_status(clock_hz, ap)?;
            if status.halted || Instant::now() >= deadline {
                return if status.halted {
                    Ok(status)
                } else {
                    Err(protocol("timed out waiting for ARM core halt"))
                };
            }
            sleep(Duration::from_millis(1));
        }
    }

    fn arm_core_resume(&mut self, clock_hz: u32, ap: u8) -> Result<ArmCoreStatus, ProberError> {
        self.write_u32(clock_hz, ap, DCB_DFSR, 0x1f)?;
        self.write_u32(clock_hz, ap, DCB_DHCSR, DHCSR_DBGKEY | DHCSR_C_DEBUGEN)?;
        self.core_status(clock_hz, ap)
    }

    fn arm_core_step(
        &mut self,
        clock_hz: u32,
        ap: u8,
        steps: u32,
    ) -> Result<ArmCoreStatus, ProberError> {
        for _ in 0..steps.max(1) {
            let current = self.read_u32(clock_hz, ap, DCB_DHCSR)?;
            if current & DHCSR_S_HALT == 0 {
                return Err(protocol("ARM core is running; halt before stepping"));
            }
            self.write_u32(clock_hz, ap, DCB_DFSR, 0x1f)?;
            self.write_u32(
                clock_hz,
                ap,
                DCB_DHCSR,
                DHCSR_DBGKEY | DHCSR_C_DEBUGEN | DHCSR_C_STEP,
            )?;
            let deadline = Instant::now() + Duration::from_millis(200);
            loop {
                let dhcsr = self.read_u32(clock_hz, ap, DCB_DHCSR)?;
                if dhcsr & DHCSR_S_HALT != 0
                    && dhcsr & DHCSR_S_REGRDY != 0
                    && self.read_u32(clock_hz, ap, DCB_DFSR)? & 0x1f != 0
                {
                    break;
                }
                if Instant::now() >= deadline {
                    return Err(protocol("timed out waiting for ARM single-step completion"));
                }
                sleep(Duration::from_millis(1));
            }
        }
        self.core_status(clock_hz, ap)
    }

    fn arm_core_registers_batch(
        &mut self,
        clock_hz: u32,
        ap: u8,
        ops: &[ArmCoreRegOp],
    ) -> Result<ArmCoreRegBatchResult, ProberError> {
        if ops.is_empty() {
            return Ok(ArmCoreRegBatchResult {
                cleanup_status: None,
                items: Vec::new(),
            });
        }
        let mut items = Vec::with_capacity(ops.len());
        // Arm::regs already sized this request for the negotiated probe capabilities.
        let mut body = Vec::with_capacity(6 + ops.len() * 6);
        body.extend_from_slice(&clock_hz.to_le_bytes());
        body.extend_from_slice(&[ap, ops.len() as u8]);
        for op in ops {
            match *op {
                ArmCoreRegOp::Read(selector) => body.extend_from_slice(&[0, selector, 0, 0, 0, 0]),
                ArmCoreRegOp::Write(selector, value) => {
                    body.extend_from_slice(&[1, selector]);
                    body.extend_from_slice(&value.to_le_bytes());
                }
            }
        }
        let reply = self.arm(OP_CORE_REGISTER_BATCH, &body, FRAME_TIMEOUT_MS)?;
        if reply.is_empty()
            || usize::from(reply[0]) != ops.len()
            || reply.len() != 1 + ops.len() * 5
        {
            return Err(protocol("invalid Cortex-M core register batch reply"));
        }
        for (index, op) in ops.iter().enumerate() {
            let offset = 1 + index * 5;
            let code = reply[offset];
            let status = if code == 0 {
                None
            } else {
                Some(FirmwareStatus::from_u8(code).unwrap_or(FirmwareStatus::InternalFault))
            };
            let value = u32::from_le_bytes(
                reply[offset + 1..offset + 5]
                    .try_into()
                    .expect("four bytes"),
            );
            items.push(ArmCoreRegItemResult {
                selector: match *op {
                    ArmCoreRegOp::Read(s) | ArmCoreRegOp::Write(s, _) => s,
                },
                write: matches!(op, ArmCoreRegOp::Write(..)),
                status,
                value,
            });
        }
        Ok(ArmCoreRegBatchResult {
            cleanup_status: None,
            items,
        })
    }

    fn release_transport(&mut self) -> Result<(), ProberError> {
        if !self.owns_transport {
            return Ok(());
        }
        let reply = self
            .exchange
            .exchange(TUNNEL_CONTROL, OP_RELEASE, &[], FRAME_TIMEOUT_MS)
            .map_err(protocol)?;
        if reply.status != 0 {
            return Err(protocol(format!("Debug release failed ({})", reply.status)));
        }
        Ok(())
    }
}

impl<E: ArmExchange> CortexWireBridge<E> {
    fn arm_jtag_attach_flags(
        &mut self,
        clock_hz: u32,
        bypass_ir_bits: u8,
        flags: u8,
    ) -> Result<u32, ProberError> {
        let mut body = Vec::with_capacity(8);
        body.extend_from_slice(&clock_hz.to_le_bytes());
        body.extend_from_slice(&[bypass_ir_bits, flags, 0, 0]);
        let reply = self.arm(OP_ATTACH_JTAG, &body, FRAME_TIMEOUT_MS)?;
        if reply.len() < 4 {
            return Err(protocol("short ARM JTAG attach reply"));
        }
        Ok(u32::from_le_bytes(
            reply[..4].try_into().expect("four bytes"),
        ))
    }
}

/// A blocking endpoint used by the engine thread.
#[derive(Clone)]
pub struct ChannelExchange {
    tx: SyncSender<FrameRequest>,
}

pub struct FrameRequest {
    pub tunnel: u8,
    pub opcode: u8,
    pub body: Vec<u8>,
    pub timeout_ms: u64,
    pub reply: SyncSender<Result<ExchangeReply, String>>,
}

pub fn exchange_channel() -> (ChannelExchange, Receiver<FrameRequest>) {
    let (tx, rx) = sync_channel(1);
    (ChannelExchange { tx }, rx)
}

impl ArmExchange for ChannelExchange {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<ExchangeReply, String> {
        let (reply_tx, reply_rx) = sync_channel(1);
        self.tx
            .send(FrameRequest {
                tunnel,
                opcode,
                body: body.to_vec(),
                timeout_ms,
                reply: reply_tx,
            })
            .map_err(|_| "Cortex engine transport closed".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "Cortex engine transport closed before a reply".to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        seen: Vec<(u8, u8, Vec<u8>)>,
        replies: Vec<ExchangeReply>,
    }

    fn ok(body: Vec<u8>) -> ExchangeReply {
        ExchangeReply { status: 0, body }
    }

    impl ArmExchange for Fake {
        fn exchange(
            &mut self,
            tunnel: u8,
            opcode: u8,
            body: &[u8],
            _timeout_ms: u64,
        ) -> Result<ExchangeReply, String> {
            self.seen.push((tunnel, opcode, body.to_vec()));
            Ok(self.replies.remove(0))
        }
    }

    #[test]
    fn decoded_fault_and_invalid_receipt_have_distinct_recovery_rules() {
        let mut bridge = CortexWireBridge::borrowed(Fake {
            seen: vec![],
            replies: vec![
                ExchangeReply {
                    status: FirmwareStatus::IoFault as u8,
                    body: vec![],
                },
                ExchangeReply {
                    status: 0xff,
                    body: vec![],
                },
            ],
        });
        assert!(matches!(
            bridge.arm(4, &[], 100),
            Err(ProberError::FirmwareError {
                status: FirmwareStatus::IoFault,
                tunnel: TUNNEL_ARM,
                opcode: 4,
                ..
            })
        ));
        assert!(matches!(
            bridge.arm(4, &[], 100),
            Err(ProberError::Protocol(_))
        ));
    }

    #[test]
    fn native_step_falls_back_only_before_dispatch() {
        let mut bridge = CortexWireBridge::borrowed(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 2, 8, 10, 254, 15, 0, 0]), ok(vec![])],
        })
        .with_native(Default::default());
        assert!(bridge.arm_step_registers(100_000, 1).unwrap().is_none());
        assert!(bridge.exchange.seen.is_empty());
        assert!(matches!(
            bridge.arm_step_registers(20_000_000, 1),
            Err(ProberError::ArmNativeUnknown { .. })
        ));
        assert_eq!(bridge.exchange.seen.len(), 2);
        assert_eq!(bridge.exchange.seen[1].2[0], 10);
    }

    #[test]
    fn reconnect_keeps_a_borrowed_debug_link_open() {
        let mut bridge = CortexWireBridge::borrowed(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 0, 0, 0, 0x77, 0x24, 0xa0, 0x6b])],
        });
        bridge.arm_swd_probe(10_000_000).unwrap();
        bridge.release_transport().unwrap();
        assert_eq!(bridge.exchange.seen.len(), 1);
    }

    #[test]
    fn desktop_resume_wait_keeps_the_token_and_observes_a_later_stop() {
        let mut running = vec![0; 32];
        running[0] = 3;
        running[3] = 7;
        running[4] = 1;
        let mut halted = vec![0; 32];
        halted[0] = 5;
        halted[3] = 12;
        halted[12] = 9;
        halted[18] = 2;
        halted[20] = 2;
        halted[24] = 32;
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![
                ok(vec![1, 2, 8, 10, 254, 15, 0, 0]),
                ok(running),
                ok(halted),
            ],
        })
        .with_native(SharedNative::default());
        let run = probex_core::ArmRun::ResumeWait {
            ap: 7,
            stop_id: 0,
            wait_ms: 1,
        }
        .resume_on(&mut bridge, 1_000_000)
        .unwrap()
        .unwrap();
        assert_eq!(run.command.token, 1);
        assert_eq!(run.observation.unwrap().pc, Some(32));
        let seen = &bridge.exchange.seen;
        assert_eq!(seen.len(), 3);
        assert_eq!(&seen[1].2[..2], &[3, 7]);
        assert_eq!(&seen[2].2[..4], &[5, 7, 1, 0]);
    }

    #[test]
    fn unsupported_resume_falls_back_before_any_mutation() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ExchangeReply {
                status: FirmwareStatus::UnsupportedOpcode as u8,
                body: vec![],
            }],
        })
        .with_native(SharedNative::default());
        let op = probex_core::ArmRun::ResumeWait {
            ap: 7,
            stop_id: 0,
            wait_ms: 1,
        };
        assert!(op.resume_on(&mut bridge, 1_000_000).unwrap().is_none());
        assert_eq!(bridge.exchange.seen, [(3, 14, vec![0])]);
    }

    #[test]
    fn reject_invalid_probe_reset_and_release_receipts() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![
                ok(vec![1, 0, 0, 0, 0, 0, 0, 0]),
                ok(vec![1, 0, 0, 0, 255, 255, 255, 255]),
                ok(vec![]),
                ok(vec![1]),
                ok(vec![0]),
                ExchangeReply {
                    status: 1,
                    body: vec![],
                },
            ],
        });
        assert!(bridge.arm_swd_probe(1_000_000).is_err());
        assert!(bridge.arm_swd_probe(1_000_000).is_err());
        assert!(bridge.arm_nreset(ArmNresetOp::Query).is_err());
        assert!(bridge.arm_nreset(ArmNresetOp::Release).is_err());
        assert!(bridge.arm_nreset(ArmNresetOp::Assert).is_err());
        assert!(bridge.release_transport().is_err());
    }

    #[test]
    fn swd_probe_uses_the_engine_wire_layout() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 0, 0, 0, 0x77, 0x14, 0xa0, 0x2b])],
        });
        let probe = bridge.arm_swd_probe(4_000_000).unwrap();
        assert_eq!(probe.ack, 1);
        assert_eq!(probe.dpidr, 0x2ba01477);
    }

    #[test]
    fn dap_power_up_requires_ack_and_both_domains() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![2, 0, 0, 0])],
        });
        assert!(bridge.arm_dap_power_up(1_000_000).is_err());
        let mut replies = (0..3).map(|_| ok(vec![1])).collect::<Vec<_>>();
        replies.extend((0..128).map(|_| ok(vec![1, 0, 0, 0, 0, 0, 0, 0x70])));
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies,
        });
        assert!(bridge
            .arm_dap_power_up(1_000_000)
            .unwrap_err()
            .to_string()
            .contains("timed out"));
    }

    #[test]
    fn apv2_capabilities_follow_the_connection_not_the_bridge() {
        let base = 0x1_0000_4000;
        for modern in [true, false] {
            let owner = SharedNative::default();
            for first in [true, false] {
                let mut replies = vec![];
                if first {
                    replies.push(ok(vec![1, 16, 0, 0, 0xfb, 0xbb, 0xf5, 0x3e, 32, 78, 0, 0]));
                }
                replies.push(ok(vec![4; 8]));
                if first {
                    replies.push(if modern {
                        ok(vec![2, 16, 3, 0, 0xfb, 0xbb, 0xf5, 0x3e, 32, 78, 0, 0])
                    } else {
                        ExchangeReply {
                            status: 9,
                            body: vec![],
                        }
                    });
                }
                if modern {
                    replies.push(ok(vec![]));
                }
                let mut b = CortexWireBridge::borrowed(Fake {
                    seen: vec![],
                    replies,
                })
                .with_native(owner.clone());
                assert_eq!(
                    b.arm_apv2_mem_read(10000000, base, 0x20000000, 2).unwrap(),
                    Some(vec![4; 8])
                );
                assert_eq!(
                    b.arm_apv2_mem_write(10000000, base, 0x20000000, &[3; 8])
                        .unwrap(),
                    modern.then_some(())
                );
                let mut expected = if first { vec![10, 3, 10] } else { vec![3] };
                if modern {
                    expected.push(4)
                }
                assert_eq!(
                    b.exchange.seen.iter().map(|f| f.1).collect::<Vec<_>>(),
                    expected
                );
                for (_, op, body) in b.exchange.seen {
                    if matches!(op, 3 | 4) {
                        assert_eq!(&body[12..20], &base.to_le_bytes());
                    }
                }
            }
        }
    }

    #[test]
    fn arm_range_validation_precedes_the_first_usb_frame() {
        let mut wire = CortexWireBridge::borrowed(Fake {
            seen: vec![],
            replies: vec![ok(vec![0; 4]), ok(vec![])],
        });
        let clock = 10_000_000;
        let last_word = u32::MAX - 3;
        let base = u32::MAX - (MAX_WORDS * 4 - 1) as u32;
        assert!(wire
            .arm_mem_read(clock, 0, base, MAX_WORDS as u32 + 1)
            .is_err());
        assert!(wire.arm_mem_read(clock, 0, 0, u32::MAX).is_err());
        assert!(wire
            .arm_mem_write(clock, 0, base, &[0; 4 * (MAX_WORDS + 1)])
            .is_err());
        assert!(wire.exchange.seen.is_empty());
        wire.arm_mem_read(clock, 0, last_word, 1).unwrap();
        wire.arm_mem_write(clock, 0, last_word, &[0; 4]).unwrap();
        assert_eq!(wire.exchange.seen.len(), 2);
    }

    #[test]
    fn extra_reply_bytes_stop_a_batch_before_the_next_write() {
        let mut wire = CortexWireBridge::borrowed(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 0, 0, 0, 0, 0, 0]), ok(vec![0])],
        });
        assert!(wire
            .arm_core_registers_batch(1_000_000, 0, &[ArmCoreRegOp::Read(0)])
            .is_err());
        assert!(wire
            .arm_mem_write(1_000_000, 0, 0, &[0; 4 * (MAX_WORDS + 1)])
            .is_err());
        assert_eq!(wire.exchange.seen.len(), 2);
    }

    #[test]
    fn memory_reads_are_chunked_and_preserve_addresses() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![0; 4 * MAX_WORDS]), ok(vec![0; 4])],
        });
        let data = bridge
            .arm_mem_read(1_000_000, 0, 0x0800_0000, (MAX_WORDS + 1) as u32)
            .unwrap();
        assert_eq!(data.len(), 4 * (MAX_WORDS + 1));
    }

    #[test]
    fn core_status_decodes_dhcsr_fields() {
        let status = core_status(DHCSR_C_DEBUGEN | DHCSR_S_HALT | DHCSR_S_RESET_ST, 0);
        assert!(status.halted);
        assert!(status.debug_enabled);
        assert!(status.reset_sticky);
        assert!(!status.sleeping);
    }
    #[test]
    fn negotiates_native_dfp_batches_and_decodes_item_results() {
        let mut caps_body = Vec::new();
        caps_body.extend_from_slice(&[1, 16, 0, 0]);
        caps_body.extend_from_slice(&0x3bdbu16.to_le_bytes());
        caps_body.extend_from_slice(&0x3ef5u16.to_le_bytes());
        caps_body.extend_from_slice(&20_000u32.to_le_bytes());
        let mut batch_body = vec![1, 0, 0xff, 0xff, 0, 0, 0, 0];
        batch_body.extend_from_slice(&[1, 0, 0, 0]);
        batch_body.extend_from_slice(&0x1234_5678u64.to_le_bytes());
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(caps_body), ok(batch_body)],
        });
        let capabilities = bridge.arm_dfp_capabilities().unwrap().unwrap();
        assert_eq!(capabilities.max_operations, 16);
        assert!(capabilities.has_swj_pins(ArmDapBatchTransport::Swd));
        assert!(capabilities.has_jtag_chain());
        let ops = [ArmDapBatchOp::Transfer {
            ap: false,
            read: true,
            offset: 4,
            value: 0,
        }];
        let result = bridge
            .arm_execute_dap_batch(capabilities, ArmDapBatchTransport::Swd, 1_000_000, &ops)
            .unwrap();
        assert!(result.failure.is_none());
        assert_eq!(result.completed[0].value, 0x1234_5678);
    }

    #[test]
    fn security_snapshot_restores_only_after_confirmed_recovery() {
        use crate::cortex_security::{read_security_views, ApPort};
        fn item(value: u32) -> ExchangeReply {
            let mut body = vec![1, 0, 255, 255, 0, 0, 0, 0, 1, 0, 0, 0];
            body.extend(u64::from(value).to_le_bytes());
            ok(body)
        }
        for port in [ApPort::AdiV5(4), ApPort::AdiV6(0x1_0000_4000)] {
            for confirmed in [true, false] {
                let original = 0x6300_0052;
                let mut replies = vec![
                    ok(vec![1, 16, 0, 0, 0xfb, 0xff, 0, 0, 32, 78, 0, 0]),
                    item(0x0477_0035),
                    item(original),
                    item(original),
                    item(0),
                    ExchangeReply {
                        status: 4,
                        body: vec![
                            0,
                            0,
                            0,
                            0,
                            2,
                            1,
                            0,
                            0,
                            2,
                            0x7b,
                            14,
                            2,
                            7,
                            4,
                            if confirmed { 0 } else { 4 },
                            if confirmed { 1 } else { 2 },
                            255,
                            0,
                            0,
                            0,
                        ],
                    },
                ];
                if confirmed {
                    replies.extend([item(0x2300_0052), item(0), item(original)]);
                }
                let mut bridge = CortexWireBridge::borrowed(Fake {
                    seen: vec![],
                    replies,
                });
                let err =
                    read_security_views(&mut bridge, ArmDapBatchTransport::Swd, 1_000_000, port)
                        .unwrap_err();
                assert!(err.contains("RDBUFF after CSW"), "{err}");
                assert_eq!(err.contains("restoration skipped"), !confirmed);
                assert!(bridge.exchange.replies.is_empty());
                assert!(bridge.exchange.seen[1..]
                    .iter()
                    .all(|(_, op, b)| *op == 11 && b[5] == 0xc0));
            }
        }
    }

    #[test]
    fn security_snapshot_reports_posted_wait_without_replay() {
        use crate::cortex_security::{read_security_views, ApPort};
        for (port, kind) in [(ApPort::AdiV5(2), 6), (ApPort::AdiV6(0x4000), 8)] {
            let mut bridge = CortexWireBridge::borrowed(Fake {
                seen: vec![],
                replies: vec![
                    ok(vec![1, 16, 0, 0, 0xfb, 0xfb, 0xf5, 0xfe, 32, 78, 0, 0]),
                    ExchangeReply {
                        status: 4,
                        body: vec![
                            0, 0, 0, 0, 2, 1, 0, 0, 1, 0x5b, 14, 2, 7, 4, 4, 2, 255, 0, 0, 0,
                        ],
                    },
                ],
            });
            let error =
                read_security_views(&mut bridge, ArmDapBatchTransport::Swd, 1_000_000, port)
                    .unwrap_err();
            for field in ["RDBUFF after IDR", "WAIT retries 7", "DAPABORT Busy"] {
                assert!(error.contains(field), "{error}");
            }
            let seen = &bridge.exchange.seen;
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[1].1, OP_EXECUTE_DAP_BATCH);
            assert_eq!(&seen[1].2[5..9], &[0x80, 1, 0, kind]);
        }
    }

    #[test]
    fn register_batch_reports_original_failure_and_never_reissues_dcrsr() {
        let mut wire = CortexWireBridge::borrowed(Fake {
            seen: vec![],
            replies: vec![
                ExchangeReply {
                    status: 8,
                    body: vec![0x53, 1, 0x0d, 7],
                },
                ok(vec![1, 0, 0, 0, 0x77, 0x34, 0x01, 0x4c]),
                ok(vec![1, 0, 0, 0, 0, 0, 0, 0xf0]),
            ],
        });
        wire.swd_dpidr = Some(0x4c013477);
        let mut frame = vec![OP_CORE_REGISTER_BATCH];
        frame.extend(10_000_000u32.to_le_bytes());
        frame.extend([0, 0x81, 0, 15, 0, 0, 0, 0]);
        frame.extend(0x2000u64.to_le_bytes());
        let error = wire.native_exchange(&frame).unwrap_err();
        assert!(matches!(error, ProberError::FirmwareError {
            tunnel: TUNNEL_ARM, opcode: OP_CORE_REGISTER_BATCH,
            status: FirmwareStatus::IoFault, ref message,
        } if message.contains("SWD request 0x0d, ACK 0x07")));
        assert_eq!(wire.exchange.seen.len(), 3);
    }

    #[test]
    fn block_resync_preserves_first_failure_even_in_sram() {
        for (address, ack, count) in [
            (0x20000000, 7, 3),
            (0x40000000, 7, 3),
            (0x21fffffc, 7, 3),
            (0x20000000, 4, 1),
            (0x20000000, 0, 3),
            (0x20000000, 255, 1),
        ] {
            let mut wire = CortexWireBridge::borrowed(Fake {
                seen: vec![],
                replies: vec![
                    ExchangeReply {
                        status: 8,
                        body: if ack == 255 {
                            vec![]
                        } else {
                            vec![0x53, 1, 15, ack]
                        },
                    },
                    ok(vec![1, 0, 0, 0, 0x77, 0x14, 0xa0, 0x2b]),
                    ok(vec![1, 0, 0, 0, 0, 0, 0, 0xf0]),
                ],
            });
            wire.swd_dpidr = Some(0x2ba01477);
            let result = wire.mem_read_words(4_000_000, 0, address, 2);
            let message = result.unwrap_err().to_string();
            assert_eq!(
                message.contains(&format!("SWD request 0x0f, ACK {ack:#04x}")),
                count == 3
            );
            assert_eq!(wire.exchange.seen.len(), count);
        }
    }

    #[test]
    fn multidrop_reselects_the_same_target_and_never_replays_a_write() {
        let targetsel = 0x11002927u32;
        let dpidr = 0x2ba02477u32;
        for selected in [targetsel, targetsel ^ (1 << 28)] {
            let mut identity = vec![1, 0, 255, 255, 0, 0, 0, 0, 1, 0, 0, 0];
            identity.extend(dpidr.to_le_bytes());
            identity.extend(selected.to_le_bytes());
            let mut wire = CortexWireBridge::borrowed(Fake {
                seen: vec![],
                replies: vec![
                    ExchangeReply {
                        status: 8,
                        body: vec![0x53, 1, 13, 7],
                    },
                    ok(vec![1, 16, 0, 0, 0xdb, 0x3b, 0xf5, 0x3e, 0x20, 0x4e, 0, 0]),
                    ok(identity),
                    ok(vec![1, 0, 0, 0, 0, 0, 0, 0xf0]),
                ],
            });
            wire.swd_dpidr = Some(dpidr);
            wire.swd_targetsel = Some(targetsel);
            assert!(wire
                .arm_mem_write(10_000_000, 0, 0x20000000, &[0; 4])
                .is_err());
            let seen = &wire.exchange.seen;
            assert_eq!(seen.len(), if selected == targetsel { 4 } else { 3 });
            assert_eq!(seen[0].1, OP_MEM_WRITE);
            assert_eq!(seen[2].1, OP_EXECUTE_DAP_BATCH);
            assert_eq!(&seen[2].2[10..14], &targetsel.to_le_bytes());
        }
    }

    #[test]
    fn swd_recovery_requires_unissued_read_batch() {
        use probex_core::{
            ArmDapBatchTransport::{Jtag, Swd},
            ArmDapStage::*,
        };
        let read = ArmDapBatchOp::MemAp {
            ap: 3,
            width: 16,
            read: true,
            address: 0x2000_0100,
            value: 0,
            ignore_fault: false,
        };
        let ext = ArmDapBatchOp::ExtendedMemAp {
            architecture: 5,
            ap: 3,
            width: 32,
            read: true,
            address: 0x8000,
            value: 0,
        };
        let write = ArmDapBatchOp::MemAp {
            ap: 3,
            width: 32,
            read: false,
            address: 0x2000_0104,
            value: 1,
            ignore_fault: false,
        };
        let mut report = ArmDapReport {
            result: ArmDapBatchResult {
                completed: vec![],
                failure: Some(probex_core::ArmDapBatchFailure {
                    index: 0,
                    status: FirmwareStatus::IoFault,
                    ack: 7,
                }),
            },
            diagnostic: Some(probex_core::ArmDapDiagnostic {
                stage: Select,
                posted: None,
                request: 8,
                ack: 7,
                wait_retries: Some(3),
                primary_status: FirmwareStatus::IoFault,
                abort: None,
                second_abort_ok: None,
                restore: None,
                cleanup_failure: None,
            }),
        };
        assert!(swd_read_not_started(Swd, &[read, read], &report));
        assert!(!swd_read_not_started(Jtag, &[read], &report));
        assert!(!swd_read_not_started(Swd, &[read, write], &report));
        report.result.failure.as_mut().unwrap().index = 1;
        assert!(!swd_read_not_started(Swd, &[read, read], &report));
        report.result.failure.as_mut().unwrap().index = 0;
        for (stage, request, expected) in [
            (Dp, 2, true),
            (Idr, 15, true),
            (Cfg, 7, true),
            (Drw, 15, false),
            (Rdbuff, 14, false),
            (CtrlStat, 6, false),
            (Csw, 1, false),
            (Tar, 5, false),
        ] {
            let d = report.diagnostic.as_mut().unwrap();
            d.stage = stage;
            d.request = request;
            assert_eq!(
                swd_read_not_started(Swd, &[ext], &report),
                expected,
                "{stage:?}"
            );
        }
        report.diagnostic.as_mut().unwrap().stage = Select;
        for ack in [0, 1, 2, 3, 4, 5, 6, 7] {
            report.diagnostic.as_mut().unwrap().ack = ack;
            report.result.failure.as_mut().unwrap().ack = ack;
            assert_eq!(
                swd_read_not_started(Swd, &[read], &report),
                matches!(ack, 3 | 5 | 6 | 7)
            );
        }
        report.diagnostic = None;
        assert!(!swd_read_not_started(Swd, &[read], &report));
    }

    #[test]
    fn batch_resync_never_replays_the_failed_read() {
        let caps = ArmDfpCapabilities::from_wire(16, 20000, 0xfbfb, 0xfef5);
        for (read, id, count) in [
            (true, 0x4c013477u32, 3),
            (false, 0x4c013477, 1),
            (true, 0x2ba01477, 2),
        ] {
            let ops = [ArmDapBatchOp::ExtendedMemAp {
                architecture: 6,
                ap: 0x6000,
                width: 32,
                read,
                address: 0x1000_0040,
                value: 0,
            }];
            let fault = || ExchangeReply {
                status: 8,
                body: vec![
                    0, 0, 0, 0, 7, 1, 0, 0, 1, 2, 8, 7, 0, 8, 255, 0, 255, 0, 0, 0,
                ],
            };
            let mut bridge = CortexWireBridge::borrowed(Fake {
                seen: vec![],
                replies: vec![
                    fault(),
                    ok([1u32.to_le_bytes(), id.to_le_bytes()].concat()),
                    ok(vec![1, 0, 0, 0, 0, 0, 0, 0xf0]),
                ],
            });
            bridge.swd_dpidr = Some(0x4c013477);
            let report = bridge
                .arm_execute_dap_batch_report(caps, ArmDapBatchTransport::Swd, 10_000_000, &ops)
                .unwrap();
            assert_eq!(report.diagnostic.unwrap().ack, 7);
            assert!(report.result.completed.is_empty());
            assert_eq!(bridge.exchange.seen.len(), count);
        }
    }

    #[test]
    fn failed_extended_memory_receipt_is_bound_to_negotiated_swd() {
        use ArmDapBatchTransport::{Jtag, Swd};
        let ops = [ArmDapBatchOp::ExtendedMemAp {
            architecture: 6,
            ap: 0x4000,
            width: 32,
            read: true,
            address: 0xe000_edf0,
            value: 0,
        }];
        for (flags, link, truncated) in [
            (0xfbfb, Swd, false),
            (0xfbdb, Swd, false),
            (0xfbfb, Jtag, false),
            (0xfbfb, Swd, true),
        ] {
            let mut body = vec![
                0, 0, 0, 0, 7, 1, 0, 0, 1, 0xab, 14, 7, 0, 8, 255, 0, 255, 0, 0, 0,
            ];
            if truncated {
                body.pop();
            }
            let mut bridge = CortexWireBridge::borrowed(Fake {
                seen: vec![],
                replies: vec![ExchangeReply { status: 8, body }],
            });
            let caps = ArmDfpCapabilities::from_wire(16, 20000, flags, 0xfef5);
            let reply = bridge.arm_execute_dap_batch_report(caps, link, 1_000_000, &ops);
            let enabled = flags == 0xfbfb && link == Swd;
            assert_eq!(bridge.exchange.seen.len(), 1);
            assert_eq!(bridge.exchange.seen[0].2[5], if enabled { 128 } else { 0 });
            if enabled && !truncated {
                let d = reply.unwrap().diagnostic.unwrap();
                assert_eq!(d.ack, 7);
                assert_eq!(d.posted, Some(probex_core::ArmDapStage::Drw));
            } else {
                assert!(reply.is_err());
            }
        }
    }

    #[test]
    fn arm_batch_failure_reports_partial_completion_without_reissuing() {
        let mut caps_body = Vec::new();
        caps_body.extend_from_slice(&[1, 16, 0, 0]);
        caps_body.extend_from_slice(&0x3bdbu16.to_le_bytes());
        caps_body.extend_from_slice(&0x3ef5u16.to_le_bytes());
        caps_body.extend_from_slice(&20_000u32.to_le_bytes());
        let mut batch_body = vec![1, 0, 1, 0, 0, 0, 0, 0];
        batch_body.extend_from_slice(&[0, 0, 0, 0]);
        batch_body.extend_from_slice(&7u64.to_le_bytes());
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![
                ok(caps_body),
                ExchangeReply {
                    status: FirmwareStatus::IoFault as u8,
                    body: batch_body,
                },
            ],
        });
        let capabilities = bridge.arm_dfp_capabilities().unwrap().unwrap();
        let ops = [
            ArmDapBatchOp::Register {
                ap: Some(0),
                read: true,
                offset: 0xfc,
                value: 0,
                ignore_fault: false,
            },
            ArmDapBatchOp::Register {
                ap: Some(0),
                read: true,
                offset: 0xfc,
                value: 0,
                ignore_fault: false,
            },
        ];
        let result = bridge
            .arm_execute_dap_batch(capabilities, ArmDapBatchTransport::Swd, 1_000_000, &ops)
            .unwrap();
        let failure = result.failure.expect("partial batch failure");
        assert_eq!(
            (failure.index, failure.status),
            (1, FirmwareStatus::IoFault)
        );
        assert_eq!(result.completed.len(), 1);
        assert_eq!(result.completed[0].value, 7);
    }

    #[test]
    fn memory_read_request_encodes_clock_address_words_and_ap() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 2, 3, 4])],
        });
        let data = bridge.arm_mem_read(4_000_000, 2, 0x0800_0000, 1).unwrap();
        assert_eq!(data, [1, 2, 3, 4]);
    }

    fn decode_hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn arm_memory_and_register_payloads_match_shared_firmware_vectors() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/arm-protocol-vectors.json"
        ))
        .unwrap();
        let read = &fixture["memRead"];
        let clock = read["clockHz"].as_u64().unwrap() as u32;
        let address = read["address"].as_u64().unwrap() as u32;
        let ap = read["ap"].as_u64().unwrap() as u8;
        let words = read["words"].as_u64().unwrap() as u32;
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 2, 3, 4, 5, 6, 7, 8])],
        });
        bridge.arm_mem_read(clock, ap, address, words).unwrap();
        assert_eq!(
            bridge.exchange.seen[0].2,
            decode_hex(read["hex"].as_str().unwrap())
        );

        let write = &fixture["memWrite"];
        let data: Vec<u8> = write["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_u64().unwrap() as u8)
            .collect();
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![])],
        });
        bridge
            .arm_mem_write(
                write["clockHz"].as_u64().unwrap() as u32,
                write["ap"].as_u64().unwrap() as u8,
                write["address"].as_u64().unwrap() as u32,
                &data,
            )
            .unwrap();
        assert_eq!(
            bridge.exchange.seen[0].2,
            decode_hex(write["hex"].as_str().unwrap())
        );

        let core = &fixture["coreRegRead"];
        let selector = core["selector"].as_u64().unwrap() as u8;
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 0, 4, 0, 0, 0])],
        });
        bridge
            .arm_core_registers_batch(
                core["clockHz"].as_u64().unwrap() as u32,
                core["ap"].as_u64().unwrap() as u8,
                &[ArmCoreRegOp::Read(selector)],
            )
            .unwrap();
        assert_eq!(
            bridge.exchange.seen[0].2,
            decode_hex(core["hex"].as_str().unwrap())
        );
    }

    #[test]
    fn truncated_arm_replies_fail_closed_without_retrying() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 2])],
        });
        let error = bridge
            .arm_mem_read(1_000_000, 0, 0x0800_0000, 1)
            .unwrap_err()
            .to_string();
        assert!(error.contains("returned 2 of 4 bytes"), "{error}");

        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 0, 0])],
        });
        let error = bridge
            .arm_core_registers_batch(1_000_000, 0, &[ArmCoreRegOp::Read(0)])
            .unwrap_err()
            .to_string();
        assert!(error.contains("core register batch reply"), "{error}");

        let mut caps_body = Vec::new();
        caps_body.extend_from_slice(&[1, 16, 0, 0]);
        caps_body.extend_from_slice(&0x3bdbu16.to_le_bytes());
        caps_body.extend_from_slice(&0x3ef5u16.to_le_bytes());
        caps_body.extend_from_slice(&20_000u32.to_le_bytes());
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(caps_body), ok(vec![1, 0, 0xff, 0xff, 0, 0, 0, 0, 1, 0])],
        });
        let capabilities = bridge.arm_dfp_capabilities().unwrap().unwrap();
        let ops = [ArmDapBatchOp::Transfer {
            ap: false,
            read: true,
            offset: 4,
            value: 0,
        }];
        let error = bridge
            .arm_execute_dap_batch(capabilities, ArmDapBatchTransport::Swd, 1_000_000, &ops)
            .unwrap_err()
            .to_string();
        assert!(error.contains("invalid ARM DFP batch receipt"), "{error}");

        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![ok(vec![1, 16, 0])],
        });
        assert!(bridge.arm_dfp_capabilities().is_err());
    }

    #[test]
    fn swj_pins_use_the_firmware_drive_and_sample_layout() {
        let mut bridge = CortexWireBridge::new(Fake {
            seen: vec![],
            replies: vec![
                ok(vec![0x0f, 0x0f, 0x07, 0x0f, 0x40, 0x1f, 0, 0]),
                ok(vec![0x0b]),
            ],
        });
        let caps = bridge.arm_swj_pin_capabilities().unwrap();
        assert_eq!(caps.swd_drive, 0x0f);
        assert_eq!(caps.max_wait_us, 8000);
        let sample = bridge
            .arm_swj_pins(ArmDapBatchTransport::Swd, 0x04, 0x04, 100)
            .unwrap();
        assert_eq!(sample, 0x0b);
    }
}
