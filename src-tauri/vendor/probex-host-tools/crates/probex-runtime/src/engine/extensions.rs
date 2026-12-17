// SPDX-License-Identifier: BSD-3-Clause

//! Extended engine command handlers for raw JTAG, cJTAG OScan1, WCH Direct,
//! ARM CoreSight, ordered RISC-V CSR batches, and capability inspection.

use super::super::errors::SessionError;
use super::{EngineCommand, SessionEngine, SessionMode};
use probex_core::{
    ArmCoreRegBatchResult, ArmCoreRegOp, ArmCoreStatus, ArmDapTransferResult, ArmNresetOp,
    ArmPeriodicDumpResult, ArmPeriodicRegion, ArmPowerUpResult, ArmRttReply, ArmRttTransfer,
    CsrBatchResult, CsrOperation, DmInfo, InterfaceInfo, JtagSequenceSegment, JtagTunnelInfo,
    RttControlBlock, TransportStatus,
};

impl SessionEngine {
    fn capture_arm_fault(
        &mut self,
        clock_hz: u32,
        ap: u8,
        stop: Option<u32>,
    ) -> Result<[u32; 6], String> {
        let check = |engine: &mut Self| {
            let r = engine
                .core_session
                .arm_native_command(clock_hz, ap, probex_core::ArmNativeOp::Snapshot)
                .map_err(|e| e.to_string())?;
            engine.check_arm_reset(ap, r.core.as_ref());
            engine.observe_arm(ap, &r);
            if r.status != probex_core::FirmwareStatus::Ok
                || r.cleanup != probex_core::FirmwareStatus::Ok
                || !r.core.is_some_and(|c| c.halted && !c.reset_sticky)
                || r.stop_id != stop
                || stop.is_none()
            {
                return Err("Cortex-M stop changed during fault capture".to_string());
            }
            Ok(())
        };
        check(self)?;
        let bytes = self
            .core_session
            .arm_mem_read(clock_hz, ap, 0xe000_ed28, 6)
            .map_err(|e| e.to_string())?;
        check(self)?;
        if bytes.len() != 24 {
            return Err("incomplete SCB fault registers".into());
        }
        Ok(std::array::from_fn(|i| {
            u32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap())
        }))
    }

    fn check_arm_reset(&mut self, ap: u8, status: Option<&ArmCoreStatus>) {
        if status.is_some_and(|core| core.reset_sticky) {
            self.arm_points.retain(|&(key, _), _| key != ap);
            self.arm_stops.remove(&ap);
        }
    }

    fn track_arm_point(
        &mut self,
        ap: u8,
        op: probex_core::ArmNativeOp,
        receipt: &probex_core::ArmNativeReceipt,
    ) {
        use probex_core::{ArmNativeOp, ArmPointKind, FirmwareStatus};
        use probex_proto::BreakpointKind;
        self.check_arm_reset(ap, receipt.core.as_ref());
        // A failed install with nonzero detail still owns a comparator.
        match op {
            ArmNativeOp::Install { kind, address, .. }
                if receipt.detail != 0 && receipt.token != 0 =>
            {
                let kind = match kind {
                    ArmPointKind::Execute => BreakpointKind::Hardware,
                    ArmPointKind::Read => BreakpointKind::WatchRead,
                    ArmPointKind::Write => BreakpointKind::WatchWrite,
                    ArmPointKind::Access => BreakpointKind::WatchAccess,
                };
                self.arm_points.insert(
                    (ap, receipt.token),
                    crate::PointHandle {
                        id: receipt.token,
                        cleanup_required: receipt.status != FirmwareStatus::Ok
                            || receipt.cleanup != FirmwareStatus::Ok,
                        address,
                        kind,
                    },
                );
            }
            ArmNativeOp::Remove { point_id }
                if receipt.status == FirmwareStatus::Ok
                    || receipt.status == FirmwareStatus::Unavailable
                        && receipt.detail == 0
                        && receipt.cleanup == FirmwareStatus::Ok =>
            {
                self.arm_points.remove(&(ap, point_id));
            }
            _ => {}
        }
    }

    fn observe_arm(&mut self, ap: u8, receipt: &probex_core::ArmNativeReceipt) {
        use probex_core::FirmwareStatus;
        if receipt.status != FirmwareStatus::Ok || receipt.cleanup != FirmwareStatus::Ok {
            return;
        }
        let Some(core) = receipt.core else { return };
        if core.halted && receipt.stop_id.is_none() {
            return;
        }
        if self.arm_stops.insert(ap, receipt.stop_id) != Some(receipt.stop_id) {
            self.events.publish(probex_proto::EventKind::ArmCoreState {
                ap,
                halted: core.halted,
                stop_id: receipt.stop_id,
                pc: receipt.pc,
                dfsr: core.dfsr,
                at: self.started.elapsed().as_nanos() as u64,
            });
        }
    }

    /// Dispatch extended engine commands; returns `Some(cmd)` if not an extension command.
    pub(super) fn handle_extension(&mut self, command: EngineCommand) -> Option<EngineCommand> {
        match command {
            EngineCommand::RawTunnelExchange {
                tunnel,
                instance,
                payload,
                respond_to,
            } => {
                let result = self
                    .core_session
                    .raw_tunnel_exchange(tunnel, instance, &payload)
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::RawTunnelExchangeStream {
                tunnel,
                payload,
                respond_to,
            } => {
                let result = self
                    .core_session
                    .raw_tunnel_exchange_stream(tunnel, &payload)
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::RawTunnelExchangeDeferred {
                tunnel,
                payloads,
                respond_to,
            } => {
                let result = self
                    .core_session
                    .raw_tunnel_exchange_with_status(tunnel, &payloads)
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::ReleaseTransport { respond_to } => {
                self.arm_points.clear();
                self.arm_stops.clear();
                let res = self
                    .core_session
                    .release_transport()
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::TransportStatus { respond_to } => {
                let res = self
                    .core_session
                    .transport_status()
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ProbeStatus { probe, respond_to } => {
                let result = crate::runtime_ext::ProbeStatus::read(&mut self.core_session, probe);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::DmInfo { respond_to } => {
                let res = self.core_session.dm_info().map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::HardwareTriggerCounts { respond_to } => {
                let result = self
                    .core_session
                    .probe_hardware_trigger_counts()
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::InterfaceCapabilities { respond_to } => {
                let _ = respond_to.send(Ok(self.core_session.interface_info().cloned()));
                None
            }
            EngineCommand::CsrBatch { ops, respond_to } => {
                let res = self
                    .core_session
                    .csr_batch(&ops)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::JtagInterfaceInfo { respond_to } => {
                let res = self
                    .core_session
                    .jtag_interface_info()
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::JtagExecuteBits {
                tms,
                tdi,
                bit_count,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .jtag_execute_bits(&tms, &tdi, bit_count)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::JtagSequence {
                segments,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .jtag_sequence(&segments)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::JtagScanIdcodes {
                max_devices,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .jtag_scan_idcodes(max_devices)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::CjtagEscape { edges, respond_to } => {
                let res = self
                    .core_session
                    .cjtag_escape(edges)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::CjtagSetFormatOscan1 { respond_to } => {
                let res = self
                    .core_session
                    .cjtag_set_format_oscan1()
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::CjtagZeroBitScans { count, respond_to } => {
                let res = self
                    .core_session
                    .cjtag_zero_bit_scans(count)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::WchRegRead { reg, respond_to } => {
                let res = self
                    .core_session
                    .wch_reg_read(reg)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::WchRegWrite {
                reg,
                value,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .wch_reg_write(reg, value)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmDapTransfer {
                clock_hz,
                ap_not_dp,
                read,
                reg_addr_bits,
                check_overrun,
                line_reset,
                write_data,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_dap_transfer(
                        clock_hz,
                        ap_not_dp,
                        read,
                        reg_addr_bits,
                        check_overrun,
                        line_reset,
                        write_data,
                    )
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmDapPowerUp {
                clock_hz,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_dap_power_up(clock_hz)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmDfpCapabilities { respond_to } => {
                let result = self
                    .core_session
                    .arm_dfp_capabilities()
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::ArmDapBatch {
                clock_hz,
                ops,
                max_packets,
                respond_to,
            } => {
                use probex_core::ArmDapBatchTransport;
                let result = match self.mode {
                    SessionMode::ArmSwd => Some(ArmDapBatchTransport::Swd),
                    SessionMode::ArmJtag => Some(ArmDapBatchTransport::Jtag),
                    _ => None,
                }
                .ok_or_else(|| probex_core::ProberError::InvalidArgument {
                    reason: "DAP batch requires an ARM session".into(),
                })
                .and_then(|transport| {
                    self.core_session
                        .arm_run_dap_batches(transport, clock_hz, &ops, max_packets)
                });
                let _ = respond_to.send(result.map_err(SessionError::from));
                None
            }
            EngineCommand::ArmMemRead {
                clock_hz,
                ap,
                address,
                words,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_mem_read(clock_hz, ap, address, words)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmMemWrite {
                clock_hz,
                ap,
                address,
                data,
                respond_to,
            } => {
                // AIRCR.SYSRESETREQ can invalidate comparators on every AP.
                if 0xe000_ed0c_u32
                    .checked_sub(address)
                    .and_then(|offset| data.get(offset as usize..))
                    .is_some_and(|bytes| {
                        bytes.len() >= 4 && bytes[0] & 4 != 0 && bytes[2..4] == [0xfa, 0x05]
                    })
                {
                    self.arm_points.clear();
                    self.arm_stops.clear();
                }
                let res = self
                    .core_session
                    .arm_mem_write(clock_hz, ap, address, &data)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmNreset { op, respond_to } => {
                let res = self.core_session.arm_nreset(op).map_err(SessionError::from);
                if op == ArmNresetOp::Assert || matches!(res, Ok(true)) {
                    self.arm_points.clear();
                    self.arm_stops.clear();
                }
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::Rv32NativeResult {
                hart,
                token,
                respond_to,
            } => {
                let _ = respond_to.send(
                    self.core_session
                        .rv32_native_result(hart, token)
                        .map_err(SessionError::from),
                );
                None
            }
            EngineCommand::NativeCatalog { respond_to } => {
                let _ = respond_to.send(
                    self.core_session
                        .session_native_debug_capabilities()
                        .map_err(SessionError::from),
                );
                None
            }
            EngineCommand::ArmPoints { ap, respond_to } => {
                let _ = respond_to.send(Ok(self
                    .arm_points
                    .range((ap, 0)..=(ap, u32::MAX))
                    .map(|(_, point)| *point)
                    .collect()));
                None
            }
            EngineCommand::ArmNativeCapabilities { respond_to } => {
                let res = self
                    .core_session
                    .arm_native_capabilities()
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmNativeCommand {
                clock_hz,
                ap,
                op,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_native_command(clock_hz, ap, op)
                    .map_err(SessionError::from);
                if let Ok(receipt) = &res {
                    self.track_arm_point(ap, op, receipt);
                    self.observe_arm(ap, receipt);
                }
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmNativeCapture {
                clock_hz,
                ap,
                op,
                after,
                fault,
                respond_to,
            } => {
                // Keep the stop and its reads on this engine turn. No queued
                // resume or register write may intervene between them.
                let result = self
                    .core_session
                    .arm_native_command(clock_hz, ap, op)
                    .map(|receipt| {
                        self.track_arm_point(ap, op, &receipt);
                        self.observe_arm(ap, &receipt);
                        let registers = crate::debug::capture_arm_stop(&receipt, after, |ops| {
                            self.core_session
                                .arm_core_registers_batch(clock_hz, ap, ops)
                        });
                        let context = registers.map(|result| {
                            result.and_then(|registers| {
                                let fault = if fault
                                    && receipt.cpuid.is_some_and(|id| {
                                        matches!(
                                            (id >> 4) & 0xfff,
                                            0xc23 | 0xc24 | 0xc27 | 0xd21 | 0xd22 | 0xd23
                                        )
                                    }) {
                                    Some(self.capture_arm_fault(clock_hz, ap, receipt.stop_id)?)
                                } else {
                                    None
                                };
                                Ok(crate::ArmStopContext { registers, fault })
                            })
                        });
                        (receipt, context)
                    })
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::ArmNativeResult {
                ap,
                token,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_native_result(ap, token)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmCoreStatus {
                clock_hz,
                ap,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_core_status(clock_hz, ap)
                    .map_err(SessionError::from);
                self.check_arm_reset(ap, res.as_ref().ok());
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmCoreHalt {
                clock_hz,
                ap,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_core_halt(clock_hz, ap)
                    .map_err(SessionError::from);
                self.check_arm_reset(ap, res.as_ref().ok());
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmCoreResume {
                clock_hz,
                ap,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_core_resume(clock_hz, ap)
                    .map_err(SessionError::from);
                self.check_arm_reset(ap, res.as_ref().ok());
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmCoreStep {
                clock_hz,
                ap,
                steps,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_core_step(clock_hz, ap, steps)
                    .map_err(SessionError::from);
                self.check_arm_reset(ap, res.as_ref().ok());
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmCoreRegistersBatch {
                clock_hz,
                ap,
                ops,
                if_stop_id,
                respond_to,
            } => {
                let res = (|| {
                    if let Some(expected) = if_stop_id {
                        let snapshot = self.core_session.arm_native_command(clock_hz, ap, probex_core::ArmNativeOp::Snapshot)?;
                        self.check_arm_reset(ap,snapshot.core.as_ref());
                        self.observe_arm(ap, &snapshot);
                        if snapshot.status != probex_core::FirmwareStatus::Ok
                            || snapshot.cleanup != probex_core::FirmwareStatus::Ok
                            || snapshot.stop_id != Some(expected)
                        {
                            return Err(probex_core::ProberError::InvalidState {
                                reason: format!("stop_id mismatch for ARM AP {ap}, expected {expected}, observed {:?}", snapshot.stop_id),
                            });
                        }
                    }
                    self.core_session.arm_core_registers_batch(clock_hz, ap, &ops)
                })().map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmPeriodicDump {
                clock_hz,
                ap,
                regions,
                samples,
                period_us,
                strict_frame,
                respond_to,
            } => {
                let res = match strict_frame {
                    Some(frame) => self.core_session.arm_periodic_dump_strict(
                        clock_hz, ap, &regions, samples, period_us, frame,
                    ),
                    None => self
                        .core_session
                        .arm_periodic_dump(clock_hz, ap, &regions, samples, period_us),
                }
                .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmContinuousCapture {
                clock_hz,
                ap,
                region,
                period_us,
                rtt,
                stop,
                mut on_event,
                respond_to,
            } => {
                let result = self
                    .core_session
                    .arm_continuous_capture(
                        clock_hz,
                        ap,
                        region,
                        period_us,
                        rtt,
                        &stop,
                        &mut on_event,
                    )
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::ArmPeriodicDumpWithRtt {
                clock_hz,
                ap,
                address,
                samples,
                period_us,
                rtt,
                respond_to,
            } => {
                let result = self
                    .core_session
                    .arm_periodic_dump_with_rtt(clock_hz, ap, address, samples, period_us, rtt)
                    .map_err(SessionError::from);
                let _ = respond_to.send(result);
                None
            }
            EngineCommand::ArmRttScan {
                clock_hz,
                ap,
                start,
                length,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_rtt_scan(clock_hz, ap, start, length)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmRttChannels {
                clock_hz,
                ap,
                control_addr,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_rtt_channels(clock_hz, ap, control_addr)
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmRttRead {
                clock_hz,
                ap,
                control_addr,
                channel,
                limit,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_rtt_transfer(
                        clock_hz,
                        ap,
                        control_addr,
                        channel,
                        ArmRttTransfer::ReadUp { limit },
                    )
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            EngineCommand::ArmRttWrite {
                clock_hz,
                ap,
                control_addr,
                channel,
                data,
                respond_to,
            } => {
                let res = self
                    .core_session
                    .arm_rtt_transfer(
                        clock_hz,
                        ap,
                        control_addr,
                        channel,
                        ArmRttTransfer::WriteDown { data: &data },
                    )
                    .map_err(SessionError::from);
                let _ = respond_to.send(res);
                None
            }
            other => Some(other),
        }
    }
}

pub type Resp<T> = std::sync::mpsc::SyncSender<Result<T, SessionError>>;
#[allow(dead_code)]
type _TypeCheck = (
    ArmCoreRegBatchResult,
    ArmCoreRegOp,
    ArmCoreStatus,
    ArmDapTransferResult,
    ArmNresetOp,
    ArmPeriodicDumpResult,
    ArmPeriodicRegion,
    ArmPowerUpResult,
    ArmRttReply,
    CsrBatchResult,
    CsrOperation,
    DmInfo,
    InterfaceInfo,
    JtagSequenceSegment,
    JtagTunnelInfo,
    RttControlBlock,
    TransportStatus,
);
