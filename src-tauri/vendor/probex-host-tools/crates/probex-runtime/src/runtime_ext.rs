// SPDX-License-Identifier: BSD-3-Clause

//! Extended in-process runtime helpers exposing ARM CoreSight, raw JTAG/cJTAG,
//! WCH Direct, periodic region dumps, ordered CSR batches, and probe diagnostics.

pub(crate) mod device;

use std::sync::atomic::Ordering;
use std::sync::mpsc;

#[cfg(unix)]
use probex_core::TunnelTransport;
use probex_core::{
    ArmCoreRegBatchResult, ArmCoreRegOp, ArmCoreStatus, ArmDapBatchExecution, ArmDapBatchOp,
    ArmDapTransferResult, ArmDfpCapabilities, ArmNativeCapabilities, ArmNativeOp, ArmNativeReceipt,
    ArmNresetOp, ArmPeriodicDumpResult, ArmPeriodicRegion, ArmPowerUpResult, ArmRttReply,
    CsrBatchResult, CsrOperation, DmInfo, ElectricalCapabilities, ElectricalPresetSetResult,
    ElectricalStatus, FirmwareBuildInfo, InterfaceInfo, JtagSequenceSegment, JtagTunnelInfo,
    RegionDumpRequest, RegionFrame, RttControlBlock, SpiCapabilities, SpiConfig, SpiExecution,
    SpiRequest, SpiStreamExecution, TransportStatus, VoltagePreset,
};
#[cfg(unix)]
use probex_proto::BrokerEvent;
use probex_proto::{
    ClientError, DaemonError, IpcRequest, IpcResponse, ProbeCapabilities, ProbeFrames, ProbeInfo,
    RttChannels, SessionId, TransportType, UsbDiagnostics,
};

use crate::engine::{EngineCommand, SessionEngine, SessionMode};
use crate::errors::SessionError;
use crate::events::EventHub;
use crate::probe_identity::describe_probe;
use crate::runtime::{call_engine, kind_byte_of, ClientBackend, LiveRuntime, PendingAttach};
use crate::RuntimeClient;

#[derive(Debug, Clone)]
pub struct ArmSwdOpened {
    pub session: SessionId,
    pub clock_hz: u32,
    pub ack: u8,
    pub dpidr: u32,
    pub power_up: Option<ArmPowerUpResult>,
}

#[derive(Debug, Clone)]
pub struct ArmJtagOpened {
    pub session: SessionId,
    pub clock_hz: u32,
    pub bypass_ir_bits: u8,
    pub idcode: u32,
    pub power_up: Option<ArmPowerUpResult>,
}

#[derive(Debug, Clone)]
pub struct RawSessionOpened {
    pub session: SessionId,
    pub transport: TransportType,
    pub clock_hz: u32,
    pub jtag_info: JtagTunnelInfo,
}

/// A read-only snapshot of the selected probe, independent of a target session.
#[derive(Debug, serde::Serialize)]
pub struct ProbeStatus {
    pub probe: Option<ProbeInfo>,
    pub capabilities: ProbeCapabilities,
    pub max_wire_payload: usize,
    pub firmware: Option<FirmwareBuildInfo>,
    pub transport: Option<TransportStatus>,
    pub electrical_capabilities: Option<ElectricalCapabilities>,
    pub electrical: Option<ElectricalStatus>,
    pub usb_diagnostics: Option<UsbDiagnostics>,
    pub query_errors: Vec<String>,
}

impl ProbeStatus {
    pub(crate) fn read(
        session: &mut probex_core::Session,
        probe: Option<ProbeInfo>,
    ) -> Result<Self, SessionError> {
        let capabilities = LiveRuntime::read_probe_capabilities(session)?;
        let mut query_errors = Vec::new();
        let firmware = probe_status_field(session.firmware_info(), "firmware", &mut query_errors);
        let transport =
            probe_status_field(session.transport_status(), "transport", &mut query_errors);
        let electrical_capabilities = probe_status_field(
            session.electrical_capabilities(),
            "electrical_capabilities",
            &mut query_errors,
        );
        let electrical = electrical_capabilities
            .as_ref()
            .filter(|caps| caps.supports_status_read)
            .and_then(|_| {
                probe_status_field(session.electrical_status(), "electrical", &mut query_errors)
            });
        let usb_diagnostics = probe_status_field(
            session.usb_diagnostics(),
            "usb_diagnostics",
            &mut query_errors,
        );
        Ok(Self {
            probe,
            capabilities,
            max_wire_payload: session.max_wire_payload(),
            firmware,
            transport,
            electrical_capabilities,
            electrical,
            usb_diagnostics,
            query_errors,
        })
    }
}

fn probe_status_field<T>(
    result: Result<T, probex_core::ProberError>,
    field: &str,
    errors: &mut Vec<String>,
) -> Option<T> {
    result
        .map_err(|error| errors.push(format!("{field}: {error}")))
        .ok()
}

fn map_err<T>(result: Result<T, SessionError>) -> Result<T, ClientError> {
    result.map_err(|error| ClientError::Daemon(DaemonError::from(error)))
}

fn response_json(response: IpcResponse) -> Result<serde_json::Value, ClientError> {
    match response {
        IpcResponse::Json { value } => Ok(value),
        IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
        _ => Err(ClientError::InvalidResponse),
    }
}

#[cfg(unix)]
fn daemon_probe_status(
    client: &crate::ipc::client::DaemonClient,
    probe_selector: &str,
    session: Option<SessionId>,
) -> Result<ProbeStatus, ClientError> {
    let response = client.request_with_bulk(
        &IpcRequest::ProbeStatusQuery {
            probe_selector: probe_selector.into(),
            session,
        },
        &[],
    )?;
    let value = response_json(response)?;
    Ok(ProbeStatus {
        probe: optional_field(&value, "probe")?,
        capabilities: required_json(&value, "capabilities")
            .and_then(|value| serde_json::from_value(value).map_err(serialization_error))?,
        max_wire_payload: required_json(&value, "max_wire_payload")
            .and_then(|value| serde_json::from_value(value).map_err(serialization_error))?,
        firmware: firmware_from_json(value.get("firmware"))?,
        transport: optional_field(&value, "transport")?,
        electrical_capabilities: optional_field(&value, "electrical_capabilities")?,
        electrical: electrical_status_from_json(value.get("electrical"))?,
        usb_diagnostics: optional_field(&value, "usb_diagnostics")?,
        query_errors: required_json(&value, "query_errors")
            .and_then(|value| serde_json::from_value(value).map_err(serialization_error))?,
    })
}

#[cfg(unix)]
fn optional_field<T: serde::de::DeserializeOwned>(
    value: &serde_json::Value,
    key: &str,
) -> Result<Option<T>, ClientError> {
    value
        .get(key)
        .filter(|value| !value.is_null())
        .cloned()
        .map(|value| serde_json::from_value(value).map_err(serialization_error))
        .transpose()
}

#[cfg(unix)]
fn electrical_status_from_json(
    value: Option<&serde_json::Value>,
) -> Result<Option<ElectricalStatus>, ClientError> {
    #[derive(serde::Deserialize)]
    struct ElectricalStatusWire {
        preset: u8,
        flags: u8,
        vref_valid: bool,
        voltage_matched: bool,
        port_enabled: bool,
        vref_mv: u16,
        io_mv: u16,
    }

    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let wire: ElectricalStatusWire =
        serde_json::from_value(value.clone()).map_err(serialization_error)?;
    Ok(Some(ElectricalStatus {
        preset: wire.preset,
        preset_label: VoltagePreset::from_u8(wire.preset)
            .map(VoltagePreset::label)
            .unwrap_or("unknown"),
        flags: wire.flags,
        vref_valid: wire.vref_valid,
        voltage_matched: wire.voltage_matched,
        port_enabled: wire.port_enabled,
        vref_mv: wire.vref_mv,
        io_mv: wire.io_mv,
    }))
}

#[cfg(unix)]
fn firmware_from_json(
    value: Option<&serde_json::Value>,
) -> Result<Option<FirmwareBuildInfo>, ClientError> {
    #[derive(serde::Deserialize)]
    struct Firmware {
        format: u8,
        profile_id: u8,
        version: String,
        git_sha: String,
        build_utc: String,
        hardware_version: Option<String>,
    }
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let firmware: Firmware = serde_json::from_value(value.clone()).map_err(serialization_error)?;
    let profile_name = FirmwareBuildInfo::profile_name_for(firmware.profile_id);
    Ok(Some(FirmwareBuildInfo {
        format: firmware.format,
        profile_id: firmware.profile_id,
        profile_name,
        version: firmware.version,
        git_sha: firmware.git_sha,
        build_utc: firmware.build_utc,
        hardware_version: firmware.hardware_version,
    }))
}

fn raw_opened_from_response(response: IpcResponse) -> Result<RawSessionOpened, ClientError> {
    let value = response_json(response)?;
    let jtag = required_json(&value, "jtag_info")?;
    let array4 = |key: &str| -> Result<[u32; 4], ClientError> {
        serde_json::from_value(required_json(&jtag, key)?).map_err(serialization_error)
    };
    Ok(RawSessionOpened {
        session: SessionId(
            serde_json::from_value(required_json(&value, "session")?)
                .map_err(serialization_error)?,
        ),
        transport: serde_json::from_value(required_json(&value, "transport")?)
            .map_err(serialization_error)?,
        clock_hz: serde_json::from_value(required_json(&value, "clock_hz")?)
            .map_err(serialization_error)?,
        jtag_info: JtagTunnelInfo {
            major: serde_json::from_value(required_json(&jtag, "major")?)
                .map_err(serialization_error)?,
            minor: serde_json::from_value(required_json(&jtag, "minor")?)
                .map_err(serialization_error)?,
            max_cycles: serde_json::from_value(required_json(&jtag, "max_cycles")?)
                .map_err(serialization_error)?,
            capabilities: serde_json::from_value(required_json(&jtag, "capabilities")?)
                .map_err(serialization_error)?,
            jtag_freq_bitmap: array4("jtag_freq_bitmap")?,
            cjtag_freq_bitmap: array4("cjtag_freq_bitmap")?,
        },
    })
}

fn arm_swd_opened_from_response(response: IpcResponse) -> Result<ArmSwdOpened, ClientError> {
    let value = response_json(response)?;
    Ok(ArmSwdOpened {
        session: SessionId(
            serde_json::from_value(required_json(&value, "session")?)
                .map_err(serialization_error)?,
        ),
        clock_hz: serde_json::from_value(required_json(&value, "clock_hz")?)
            .map_err(serialization_error)?,
        ack: serde_json::from_value(required_json(&value, "ack")?).map_err(serialization_error)?,
        dpidr: serde_json::from_value(required_json(&value, "dpidr")?)
            .map_err(serialization_error)?,
        power_up: power_up_from_json(value.get("power_up"))?,
    })
}

fn arm_jtag_opened_from_response(response: IpcResponse) -> Result<ArmJtagOpened, ClientError> {
    let value = response_json(response)?;
    Ok(ArmJtagOpened {
        session: SessionId(
            serde_json::from_value(required_json(&value, "session")?)
                .map_err(serialization_error)?,
        ),
        clock_hz: serde_json::from_value(required_json(&value, "clock_hz")?)
            .map_err(serialization_error)?,
        bypass_ir_bits: serde_json::from_value(required_json(&value, "bypass_ir_bits")?)
            .map_err(serialization_error)?,
        idcode: serde_json::from_value(required_json(&value, "idcode")?)
            .map_err(serialization_error)?,
        power_up: power_up_from_json(value.get("power_up"))?,
    })
}

fn required_json(value: &serde_json::Value, key: &str) -> Result<serde_json::Value, ClientError> {
    value
        .get(key)
        .cloned()
        .ok_or_else(|| ClientError::SerializationError {
            message: format!("missing {key}"),
        })
}

fn power_up_from_json(
    value: Option<&serde_json::Value>,
) -> Result<Option<ArmPowerUpResult>, ClientError> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    Ok(Some(ArmPowerUpResult {
        ctrl_stat: serde_json::from_value(required_json(value, "ctrl_stat")?)
            .map_err(serialization_error)?,
        debug_powered: serde_json::from_value(required_json(value, "debug_powered")?)
            .map_err(serialization_error)?,
        system_powered: serde_json::from_value(required_json(value, "system_powered")?)
            .map_err(serialization_error)?,
    }))
}

fn serialization_error(error: serde_json::Error) -> ClientError {
    ClientError::SerializationError {
        message: error.to_string(),
    }
}

#[cfg(unix)]
struct DaemonTunnelTransport {
    client: std::sync::Arc<crate::ipc::client::DaemonClient>,
    session: SessionId,
    max_payload: usize,
}

#[cfg(unix)]
impl TunnelTransport for DaemonTunnelTransport {
    fn exchange(
        &mut self,
        tunnel: u8,
        payload: &[u8],
    ) -> Result<Vec<u8>, probex_core::TransportError> {
        self.exchange_instance(tunnel, 0, payload)
    }

    fn exchange_instance(
        &mut self,
        tunnel: u8,
        instance: u8,
        payload: &[u8],
    ) -> Result<Vec<u8>, probex_core::TransportError> {
        let response = self
            .client
            .request_with_bulk(
                &IpcRequest::TunnelExchange {
                    session: self.session,
                    tunnel,
                    instance,
                    payload_len: payload.len() as u32,
                },
                payload,
            )
            .map_err(|error| probex_core::TransportError::Protocol(error.to_string()))?;
        match response {
            IpcResponse::Data { data } => Ok(data),
            IpcResponse::Error { error } => {
                Err(probex_core::TransportError::Protocol(error.to_string()))
            }
            _ => Err(probex_core::TransportError::Protocol(
                "unexpected daemon tunnel response".into(),
            )),
        }
    }

    fn exchange_instance_with_status(
        &mut self,
        tunnel: u8,
        _instance: u8,
        payload: &[u8],
    ) -> Result<(Vec<u8>, u8), probex_core::TransportError> {
        self.exchange_deferred_response_with_status(tunnel, &[payload.to_vec()])
    }

    fn exchange_stream(
        &mut self,
        tunnel: u8,
        payload: &[u8],
    ) -> Result<Vec<Vec<u8>>, probex_core::TransportError> {
        let response = self
            .client
            .request_with_bulk(
                &IpcRequest::TunnelExchangeStream {
                    session: self.session,
                    tunnel,
                    payload_len: payload.len() as u32,
                },
                payload,
            )
            .map_err(|error| probex_core::TransportError::Protocol(error.to_string()))?;
        match response {
            IpcResponse::Frames { frames } => Ok(frames),
            IpcResponse::Error { error } => {
                Err(probex_core::TransportError::Protocol(error.to_string()))
            }
            _ => Err(probex_core::TransportError::Protocol(
                "unexpected stream daemon tunnel response".into(),
            )),
        }
    }

    fn exchange_deferred_response_with_status(
        &mut self,
        tunnel: u8,
        payloads: &[Vec<u8>],
    ) -> Result<(Vec<u8>, u8), probex_core::TransportError> {
        let response = self
            .client
            .request_with_bulk(
                &IpcRequest::TunnelExchangeDeferred {
                    session: self.session,
                    tunnel,
                    payloads: payloads.to_vec(),
                },
                &[],
            )
            .map_err(|error| probex_core::TransportError::Protocol(error.to_string()))?;
        match response {
            IpcResponse::DataWithStatus { data, status } => Ok((data, status)),
            IpcResponse::Error { error } => {
                Err(probex_core::TransportError::Protocol(error.to_string()))
            }
            _ => Err(probex_core::TransportError::Protocol(
                "unexpected deferred daemon tunnel response".into(),
            )),
        }
    }

    fn max_payload(&self) -> usize {
        self.max_payload
    }

    fn set_max_payload(&mut self, maximum: usize) {
        self.max_payload = maximum;
    }

    fn set_session_nonce(&mut self, _nonce: u32) {}
}

#[cfg(unix)]
impl Drop for DaemonTunnelTransport {
    fn drop(&mut self) {
        let _ = self.client.request_with_bulk(
            &IpcRequest::Detach {
                session: self.session,
                force: false,
            },
            &[],
        );
    }
}

#[cfg(unix)]
pub(crate) fn daemon_rpc<T: serde::de::DeserializeOwned>(
    client: &crate::ipc::client::DaemonClient,
    operation: &str,
    payload: serde_json::Value,
) -> Result<T, ClientError> {
    let response = client.request_with_bulk(
        &IpcRequest::DaemonRpc {
            operation: operation.into(),
            payload,
        },
        &[],
    )?;
    match response {
        IpcResponse::Json { value } => serde_json::from_value(value).map_err(serialization_error),
        IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
        _ => Err(ClientError::InvalidResponse),
    }
}

fn engine_command_payload(
    session: SessionId,
    op: &str,
    command: &EngineCommand,
) -> Result<serde_json::Value, ClientError> {
    use serde_json::json;
    let payload = match command {
        EngineCommand::StopTriggerCandidates { stop_id, mask, .. } => json!({
            "session": session,
            "stop_id": stop_id,
            "mask": mask,
        }),
        EngineCommand::ProbeFrames { .. } => json!({"session": session}),
        EngineCommand::TransportStatus { .. } => json!({"session": session}),
        EngineCommand::ReleaseTransport { .. } => json!({"session": session}),
        EngineCommand::DmInfo { .. } => json!({"session": session}),
        EngineCommand::HardwareTriggerCounts { .. } => json!({"session": session}),
        EngineCommand::InterfaceCapabilities { .. } => json!({"session": session}),
        EngineCommand::TunnelCaps { .. } => json!({"session": session}),
        EngineCommand::CsrBatch { ops, .. } => {
            json!({"session": session, "ops": ops})
        }
        EngineCommand::SampleRegions { request, .. } => {
            json!({"session": session, "request": request})
        }
        EngineCommand::JtagInterfaceInfo { .. } => json!({"session": session}),
        EngineCommand::JtagExecuteBits {
            tms,
            tdi,
            bit_count,
            ..
        } => json!({
            "session": session,
            "tms": tms,
            "tdi": tdi,
            "bit_count": bit_count,
        }),
        EngineCommand::JtagSequence { segments, .. } => {
            json!({"session": session, "segments": segments})
        }
        EngineCommand::JtagScanIdcodes { max_devices, .. } => {
            json!({"session": session, "max_devices": max_devices})
        }
        EngineCommand::CjtagEscape { edges, .. } => {
            json!({"session": session, "edges": edges})
        }
        EngineCommand::CjtagSetFormatOscan1 { .. } => json!({"session": session}),
        EngineCommand::CjtagZeroBitScans { count, .. } => {
            json!({"session": session, "count": count})
        }
        EngineCommand::WchRegRead { reg, .. } => {
            json!({"session": session, "reg": reg})
        }
        EngineCommand::WchRegWrite { reg, value, .. } => {
            json!({"session": session, "reg": reg, "value": value})
        }
        EngineCommand::ArmDapTransfer {
            clock_hz,
            ap_not_dp,
            read,
            reg_addr_bits,
            check_overrun,
            line_reset,
            write_data,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap_not_dp": ap_not_dp,
            "read": read,
            "reg_addr_bits": reg_addr_bits,
            "check_overrun": check_overrun,
            "line_reset": line_reset,
            "write_data": write_data,
        }),
        EngineCommand::ArmDapPowerUp { clock_hz, .. } => {
            json!({"session": session, "clock_hz": clock_hz})
        }
        EngineCommand::ArmDfpCapabilities { .. } => json!({"session": session}),
        EngineCommand::ArmDapBatch {
            clock_hz,
            ops,
            max_packets,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ops": ops,
            "max_packets": max_packets,
        }),
        EngineCommand::ArmMemRead {
            clock_hz,
            ap,
            address,
            words,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "address": address,
            "words": words,
        }),
        EngineCommand::ArmMemWrite {
            clock_hz,
            ap,
            address,
            data,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "address": address,
            "data": data,
        }),
        EngineCommand::ArmNreset { op, .. } => {
            json!({"session": session, "op": op})
        }
        EngineCommand::Rv32NativeResult { hart, token, .. } => {
            json!({"session":session,"hart":hart,"token":token})
        }
        EngineCommand::NativeCatalog { .. } => json!({"session":session}),
        EngineCommand::ArmPoints { ap, .. } => json!({"session":session,"ap":ap}),
        EngineCommand::ArmNativeCapabilities { .. } => json!({"session": session}),
        EngineCommand::ArmNativeCommand {
            clock_hz, ap, op, ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "op": op,
        }),
        EngineCommand::ArmNativeCapture {
            clock_hz,
            ap,
            op,
            after,
            fault,
            ..
        } => json!({
            "session": session, "clock_hz": clock_hz, "ap": ap, "op": op, "after": after, "fault":fault,
        }),
        EngineCommand::ArmNativeResult { ap, token, .. } => json!({
            "session": session,
            "ap": ap,
            "token": token,
        }),
        EngineCommand::ArmCoreStatus { clock_hz, ap, .. } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
        }),
        EngineCommand::ArmCoreHalt { clock_hz, ap, .. } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
        }),
        EngineCommand::ArmCoreResume { clock_hz, ap, .. } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
        }),
        EngineCommand::ArmCoreStep {
            clock_hz,
            ap,
            steps,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "steps": steps,
        }),
        EngineCommand::ArmCoreRegistersBatch {
            clock_hz,
            ap,
            ops,
            if_stop_id,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "ops": ops,
            "if_stop_id": if_stop_id,
        }),
        EngineCommand::ArmPeriodicDump {
            clock_hz,
            ap,
            regions,
            samples,
            period_us,
            strict_frame,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "regions": regions,
            "samples": samples,
            "period_us": period_us,
            "strict_frame": strict_frame,
        }),
        EngineCommand::ArmPeriodicDumpWithRtt {
            clock_hz,
            ap,
            address,
            samples,
            period_us,
            rtt,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "address": address,
            "samples": samples,
            "period_us": period_us,
            "rtt": rtt,
        }),
        EngineCommand::ArmRttScan {
            clock_hz,
            ap,
            start,
            length,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "start": start,
            "length": length,
        }),
        EngineCommand::ArmRttChannels {
            clock_hz,
            ap,
            control_addr,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "control_addr": control_addr,
        }),
        EngineCommand::ArmRttRead {
            clock_hz,
            ap,
            control_addr,
            channel,
            limit,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "control_addr": control_addr,
            "channel": channel,
            "limit": limit,
        }),
        EngineCommand::ArmRttWrite {
            clock_hz,
            ap,
            control_addr,
            channel,
            data,
            ..
        } => json!({
            "session": session,
            "clock_hz": clock_hz,
            "ap": ap,
            "control_addr": control_addr,
            "channel": channel,
            "data": data,
        }),
        _other => {
            return Err(ClientError::Daemon(DaemonError::NotImplemented {
                operation: format!("daemon RPC command for {op}"),
            }))
        }
    };
    Ok(payload)
}

fn map_live<'a>(client: &'a RuntimeClient, op: &str) -> Result<&'a LiveRuntime, ClientError> {
    match &client.backend {
        ClientBackend::Live(rt) => Ok(rt),
        #[cfg(unix)]
        ClientBackend::Daemon(_) => Err(ClientError::Daemon(DaemonError::NotImplemented {
            operation: op.to_string(),
        })),
        ClientBackend::Mock { .. } => Err(ClientError::Daemon(DaemonError::NotImplemented {
            operation: op.to_string(),
        })),
    }
}

fn pick_arm_clock(frequencies_hz: &[u32], requested_hz: u32, default_fallback: u32) -> u32 {
    if requested_hz == 0 {
        frequencies_hz.last().copied().unwrap_or(default_fallback)
    } else if frequencies_hz.is_empty() {
        requested_hz
    } else {
        frequencies_hz
            .iter()
            .copied()
            .rfind(|&hz| hz <= requested_hz)
            .unwrap_or(requested_hz)
    }
}

impl LiveRuntime {
    fn open_one_shot_control(
        &self,
        probe_selector: &str,
    ) -> Result<probex_core::Session, SessionError> {
        let (_probe, transport) = self.probe_for(probe_selector)?;
        let mut session = probex_core::Session::new(Box::new(transport));
        session.init().map_err(SessionError::from)?;
        Ok(session)
    }

    fn spawn_session(
        &self,
        mode: SessionMode,
        transport: TransportType,
        clock_hz: u32,
        core_session: probex_core::Session,
        probe: Option<ProbeInfo>,
    ) -> SessionId {
        let session_id = SessionId(self.next_id.fetch_add(1, Ordering::SeqCst));
        let events = EventHub::default();
        let mut handle = SessionEngine::spawn_with_mode(
            session_id,
            "probex-direct".to_string(),
            mode,
            0,
            vec![0],
            false,
            transport,
            clock_hz,
            core_session,
            events,
            self.started,
        );
        handle.probe = probe;
        self.sessions.lock().unwrap().insert(session_id, handle);
        session_id
    }
}

impl RuntimeClient {
    #[cfg(feature = "cortex-flash")]
    pub fn execute_cortex_plan(
        &self,
        session: SessionId,
        plan: probex_proto::FlashPlan,
        segments: Vec<Vec<u8>>,
        cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<(), ClientError> {
        self.call_session(session, "execute_cortex_plan", |respond_to| {
            EngineCommand::ExecuteCortexFlash {
                plan,
                segments,
                cancel,
                respond_to,
            }
        })
    }

    pub fn select_hart(&self, session: SessionId, hart: u32) -> Result<(), ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return match client.request_with_bulk(&IpcRequest::SelectHart { session, hart }, &[])? {
                IpcResponse::Ok => Ok(()),
                IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                _ => Err(ClientError::InvalidResponse),
            };
        }
        self.call_session(session, "select_hart", |respond_to| {
            EngineCommand::SelectHart { hart, respond_to }
        })
    }

    pub fn rtt_channels(&self, session: SessionId) -> Result<Option<RttChannels>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return match client.request_with_bulk(&IpcRequest::RttChannels { session }, &[])? {
                IpcResponse::RttChannels { channels } => Ok(channels),
                IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                _ => Err(ClientError::InvalidResponse),
            };
        }
        self.call_session(session, "rtt_channels", |respond_to| {
            EngineCommand::RttChannels {
                hart: None,
                respond_to,
            }
        })
    }

    /// Read probe identity, capabilities, and status using one USB claim.
    pub fn probe_status(&self, selector: &str) -> Result<ProbeStatus, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_probe_status(client, selector, None);
        }
        let runtime = map_live(self, "probe_status")?;
        let (probe, usb) = map_err(runtime.probe_for(selector))?;
        let mut session = probex_core::Session::new(Box::new(usb));
        map_err(session.init().map_err(SessionError::from))?;
        map_err(ProbeStatus::read(
            &mut session,
            Some(describe_probe(probe.description())),
        ))
    }

    /// Query the probe through the owning debug session without another USB
    /// claim or HELLO, which would release the configured transport.
    pub fn session_probe_status(&self, session: SessionId) -> Result<ProbeStatus, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_probe_status(client, "", Some(session));
        }
        let runtime = map_live(self, "session_probe_status")?;
        let probe = map_err(
            runtime
                .sessions
                .lock()
                .unwrap()
                .get(&session)
                .map(|handle| handle.probe.clone())
                .ok_or(SessionError::NotFound(session)),
        )?;
        let tx = map_err(runtime.command_tx(session))?;
        map_err(call_engine(&tx, |respond_to| EngineCommand::ProbeStatus {
            probe,
            respond_to,
        }))
    }

    /// Query a bounded set of raw candidates tied to the caller's stop ID.
    pub fn stop_trigger_candidates(
        &self,
        session: SessionId,
        stop_id: u64,
        mask: Option<u32>,
    ) -> Result<probex_core::TriggerCandidateReport, ClientError> {
        self.call_session(session, "stop_trigger_candidates", |respond_to| {
            EngineCommand::StopTriggerCandidates {
                stop_id,
                mask,
                respond_to,
            }
        })
    }

    /// Schedule a single, short foreground observation on the owning engine.
    /// If the queue is full or this observation misses the deadline, the
    /// caller can finish the wait using its last snapshot and event stream.
    pub fn observe_stop_now(
        &self,
        session: SessionId,
        deadline: std::time::Instant,
    ) -> Result<Option<probex_proto::StopSnapshot>, ClientError> {
        if matches!(self.backend, ClientBackend::Mock { .. }) {
            return Ok(None);
        }
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let timeout_ms = deadline
                .saturating_duration_since(std::time::Instant::now())
                .as_millis()
                .min(u64::MAX as u128) as u64;
            return daemon_rpc(
                client,
                "observe_stop_now",
                serde_json::json!({"session": session, "timeout_ms": timeout_ms}),
            );
        }
        use std::sync::mpsc::{self, RecvTimeoutError, TrySendError};
        let runtime = map_live(self, "observe_stop_now")?;
        let tx = map_err(runtime.command_tx(session))?;
        let (respond_to, response) = mpsc::sync_channel(1);
        match tx.try_send(EngineCommand::ObserveStop {
            deadline,
            respond_to,
        }) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => return Ok(None),
            Err(TrySendError::Disconnected(_)) => return map_err(Err(SessionError::ChannelClosed)),
        }
        match response.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
            Ok(result) => map_err(result).map(Some),
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(RecvTimeoutError::Disconnected) => map_err(Err(SessionError::ChannelClosed)),
        }
    }

    fn call_session<T>(
        &self,
        session: SessionId,
        op: &str,
        build: impl FnOnce(std::sync::mpsc::SyncSender<Result<T, SessionError>>) -> EngineCommand,
    ) -> Result<T, ClientError>
    where
        T: serde::de::DeserializeOwned,
    {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let (respond_to, _) = mpsc::sync_channel(1);
            let command = build(respond_to);
            let payload = engine_command_payload(session, op, &command)?;
            return daemon_rpc(client, op, payload);
        }
        if let ClientBackend::Mock { responder, .. } = &self.backend {
            let (respond_to, _) = mpsc::sync_channel(1);
            let command = build(respond_to);
            let payload = engine_command_payload(session, op, &command)?;
            return match responder(
                &IpcRequest::DaemonRpc {
                    operation: op.into(),
                    payload,
                },
                &[],
            ) {
                IpcResponse::Json { value } => {
                    serde_json::from_value(value).map_err(|error| ClientError::SerializationError {
                        message: error.to_string(),
                    })
                }
                IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                _ => Err(ClientError::InvalidResponse),
            };
        }
        let rt = map_live(self, op)?;
        let tx = map_err(rt.command_tx(session))?;
        map_err(call_engine(&tx, build))
    }

    /// Open a custom in-process session backed by any `TunnelTransport` implementation
    /// (intended for end-to-end tests of higher layers such as `probex-mcp`).
    pub fn open_custom_session_for_test(
        &self,
        mode: SessionMode,
        transport: TransportType,
        clock_hz: u32,
        core_session: probex_core::Session,
    ) -> Result<SessionId, ClientError> {
        #[cfg(unix)]
        if matches!(self.backend, ClientBackend::Daemon(_)) {
            return Err(ClientError::Daemon(DaemonError::UnsupportedInDaemonMode {
                operation: "open_custom_session_for_test".into(),
            }));
        }
        let rt = map_live(self, "open_custom_session_for_test")?;
        Ok(rt.spawn_session(mode, transport, clock_hz, core_session, None))
    }

    // ------------------------------------------------------------------
    // Probe-level Control operations (before or alongside sessions)
    // ------------------------------------------------------------------

    pub fn firmware_info(&self, probe: &str) -> Result<FirmwareBuildInfo, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_probe_status(client, probe, None)?
                .firmware
                .ok_or_else(|| {
                    ClientError::Daemon(DaemonError::Other {
                        message: "probe firmware info is unavailable".into(),
                    })
                });
        }
        let rt = map_live(self, "firmware_info")?;
        let mut s = map_err(rt.open_one_shot_control(probe))?;
        map_err(s.firmware_info().map_err(SessionError::from))
    }

    #[deprecated(
        note = "raw GPIO sessions cannot cross probexd; use gpio_lease/gpio_read/gpio_write"
    )]
    pub fn open_gpio_control(&self, probe: &str) -> Result<probex_core::Session, ClientError> {
        #[cfg(unix)]
        if matches!(self.backend, ClientBackend::Daemon(_)) {
            return Err(ClientError::Daemon(DaemonError::UnsupportedInDaemonMode {
                operation: "open_gpio_control".into(),
            }));
        }
        let rt = map_live(self, "open_gpio_control")?;
        map_err(rt.open_one_shot_control(probe))
    }

    pub fn spi_capabilities(&self, probe: &str) -> Result<Vec<SpiCapabilities>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_rpc(
                client,
                "spi_capabilities",
                serde_json::json!({"probe": probe}),
            );
        }
        let rt = map_live(self, "spi_capabilities")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(session.spi_capabilities().map_err(SessionError::from))
    }

    pub fn spi_execute(
        &self,
        probe: &str,
        configs: &[SpiConfig],
        steps: &[SpiRequest],
    ) -> Result<SpiExecution, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_rpc(
                client,
                "spi_execute",
                serde_json::json!({"probe": probe, "configs": configs, "steps": steps}),
            );
        }
        let rt = map_live(self, "spi_execute")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(
            session
                .spi_execute(configs, steps)
                .map_err(SessionError::from),
        )
    }

    pub fn spi_execute_into(
        &self,
        probe: &str,
        configs: &[SpiConfig],
        steps: &[SpiRequest],
        repeat: usize,
        on_response: impl FnMut(Vec<u8>) -> std::io::Result<()>,
    ) -> Result<SpiStreamExecution, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let wire: SpiStreamRpc = daemon_rpc(
                client,
                "spi_execute_into",
                serde_json::json!({
                    "probe": probe,
                    "configs": configs,
                    "steps": steps,
                    "repeat": repeat,
                }),
            )?;
            let mut on_response = on_response;
            let mut output_error = wire.output_error;
            for response in wire.responses {
                if output_error.is_none() {
                    if let Err(error) = on_response(response) {
                        output_error = Some(error.to_string());
                    }
                }
            }
            return Ok(SpiStreamExecution {
                clocks: wire.clocks,
                completed: wire.completed,
                unconfirmed_steps: wire.unconfirmed_steps,
                step_error: wire.step_error,
                output_error: output_error.map(std::io::Error::other),
                close_error: wire.close_error,
            });
        }
        let rt = map_live(self, "spi_execute_into")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(
            session
                .spi_execute_into(configs, steps, repeat, on_response)
                .map_err(SessionError::from),
        )
    }

    pub fn usb_diagnostics(&self, probe: &str) -> Result<UsbDiagnostics, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_probe_status(client, probe, None)?
                .usb_diagnostics
                .ok_or_else(|| {
                    ClientError::Daemon(DaemonError::Other {
                        message: "probe USB diagnostics are unavailable".into(),
                    })
                });
        }
        let rt = map_live(self, "usb_diagnostics")?;
        let mut s = map_err(rt.open_one_shot_control(probe))?;
        map_err(s.usb_diagnostics().map_err(SessionError::from))
    }

    pub fn electrical_capabilities(
        &self,
        probe: &str,
    ) -> Result<ElectricalCapabilities, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_probe_status(client, probe, None)?
                .electrical_capabilities
                .ok_or_else(|| {
                    ClientError::Daemon(DaemonError::Other {
                        message: "probe electrical capabilities are unavailable".into(),
                    })
                });
        }
        let rt = map_live(self, "electrical_capabilities")?;
        let mut s = map_err(rt.open_one_shot_control(probe))?;
        map_err(s.electrical_capabilities().map_err(SessionError::from))
    }

    pub fn electrical_status(&self, probe: &str) -> Result<ElectricalStatus, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_probe_status(client, probe, None)?
                .electrical
                .ok_or_else(|| {
                    ClientError::Daemon(DaemonError::Other {
                        message: "probe electrical status is unavailable".into(),
                    })
                });
        }
        let rt = map_live(self, "electrical_status")?;
        let mut s = map_err(rt.open_one_shot_control(probe))?;
        map_err(s.electrical_status().map_err(SessionError::from))
    }

    pub fn status_led_state(
        &self,
        probe: &str,
    ) -> Result<Option<probex_core::StatusLedState>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_rpc(
                client,
                "status_led_state",
                serde_json::json!({"probe": probe}),
            );
        }
        let rt = map_live(self, "status_led_state")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(session.status_led_state().map_err(SessionError::from))
    }

    pub fn status_led_brightness(&self, probe: &str) -> Result<Option<u8>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_rpc(
                client,
                "status_led_brightness",
                serde_json::json!({"probe": probe}),
            );
        }
        let rt = map_live(self, "status_led_brightness")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(session.status_led_brightness().map_err(SessionError::from))
    }

    pub fn probe_tunnels(&self, probe: &str) -> Result<Vec<(u8, u8, u8)>, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_rpc(client, "probe_tunnels", serde_json::json!({"probe": probe}));
        }
        let rt = map_live(self, "probe_tunnels")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(session.tunnels().map_err(SessionError::from))
    }

    pub fn set_status_led_brightness(&self, probe: &str, percent: u8) -> Result<u8, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            return daemon_rpc(
                client,
                "set_status_led_brightness",
                serde_json::json!({"probe": probe, "percent": percent}),
            );
        }
        let rt = map_live(self, "set_status_led_brightness")?;
        let mut session = map_err(rt.open_one_shot_control(probe))?;
        map_err(
            session
                .set_status_led_brightness(percent)
                .map_err(SessionError::from),
        )
    }

    pub fn set_electrical_preset(
        &self,
        probe: &str,
        preset: VoltagePreset,
    ) -> Result<ElectricalPresetSetResult, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let result: RpcElectricalPresetResult = daemon_rpc(
                client,
                "set_electrical_preset",
                serde_json::json!({"probe": probe, "preset": preset}),
            )?;
            return Ok(ElectricalPresetSetResult {
                preset: result.preset,
                preset_label: VoltagePreset::from_u8(result.preset)
                    .map(VoltagePreset::label)
                    .unwrap_or("unknown"),
                flags: result.flags,
                reconnect_required: result.reconnect_required,
            });
        }
        let rt = map_live(self, "set_electrical_preset")?;
        let mut s = map_err(rt.open_one_shot_control(probe))?;
        map_err(s.set_electrical_preset(preset).map_err(SessionError::from))
    }

    pub fn enter_bootloader(&self, probe: &str, destination: u8) -> Result<(), ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let _: serde_json::Value = daemon_rpc(
                client,
                "enter_bootloader",
                serde_json::json!({"probe": probe, "destination": destination}),
            )?;
            return Ok(());
        }
        let rt = map_live(self, "enter_bootloader")?;
        let mut s = map_err(rt.open_one_shot_control(probe))?;
        map_err(
            s.reset_probe_bootloader(destination)
                .map_err(SessionError::from),
        )
    }

    // ------------------------------------------------------------------
    // Attach helpers for ARM and Raw JTAG / cJTAG modes
    // ------------------------------------------------------------------

    pub fn attach_raw(
        &self,
        probe: &str,
        transport: TransportType,
        clock_hz: u32,
    ) -> Result<RawSessionOpened, ClientError> {
        if !matches!(self.backend, ClientBackend::Live(_)) {
            let response = self.clone().request_with_bulk(
                &IpcRequest::AttachRaw {
                    probe_selector: probe.into(),
                    transport,
                    clock_hz,
                    kind: self.control_lease_kind()?,
                    lease_type: probex_proto::LeaseType::Control,
                },
                &[],
            )?;
            return raw_opened_from_response(response);
        }
        let rt = map_live(self, "attach_raw")?;
        let (resolved, usb) = map_err(rt.probe_for(probe))?;
        let mut core = probex_core::Session::new(Box::new(usb));
        map_err(core.init().map_err(SessionError::from))?;
        let support = map_err(core.enumerate_jtag().map_err(SessionError::from))?;
        let kind = kind_byte_of(transport);
        if !support.available_transports.contains(&kind) {
            return Err(ClientError::Daemon(DaemonError::from(
                SessionError::AttachFailed {
                    reason: format!("probe does not support {:?}", transport),
                },
            )));
        }
        let req_hz = if clock_hz == 0 {
            support.maximum_hz
        } else {
            clock_hz
        };
        let req_hz = support.select_clock(req_hz).map_err(|reason| {
            ClientError::Daemon(DaemonError::from(SessionError::AttachFailed { reason }))
        })?;
        let mut pending = PendingAttach::new(core);
        let core = pending.session();
        let actual_hz = map_err(
            core.configure_transport_pins(kind, req_hz)
                .map_err(SessionError::from),
        )?;
        // Re-populate `interface_info` gate to `Some` without touching target DM
        // by querying JTAG interface info (only verifies wire channel).
        // `configure_transport_pins` clears `interface_info`, so restore minimal handshake state
        // by preserving `init()`'s knowledge or checking `jtag_interface_info` after init.
        // Note: `core.init()` is NOT re-run because it releases pins! Instead query transport_status.
        let jtag_info = core.jtag_interface_info().unwrap_or(JtagTunnelInfo {
            major: 1,
            minor: 4,
            max_cycles: 32_708,
            capabilities: 0,
            jtag_freq_bitmap: [0; 4],
            cjtag_freq_bitmap: [0; 4],
        });
        let session = rt.spawn_session(
            SessionMode::RawTap,
            transport,
            actual_hz,
            pending.commit(),
            Some(describe_probe(resolved.description())),
        );
        Ok(RawSessionOpened {
            session,
            transport,
            clock_hz: actual_hz,
            jtag_info,
        })
    }

    pub fn attach_arm_swd(
        &self,
        probe: &str,
        clock_hz: u32,
        power_up: bool,
    ) -> Result<ArmSwdOpened, ClientError> {
        if !matches!(self.backend, ClientBackend::Live(_)) {
            let response = self.clone().request_with_bulk(
                &IpcRequest::AttachArmSwd {
                    probe_selector: probe.into(),
                    clock_hz,
                    power_up,
                    kind: self.control_lease_kind()?,
                    lease_type: probex_proto::LeaseType::Control,
                },
                &[],
            )?;
            return arm_swd_opened_from_response(response);
        }
        let rt = map_live(self, "attach_arm_swd")?;
        let (resolved, usb) = map_err(rt.probe_for(probe))?;
        let mut core = probex_core::Session::new(Box::new(usb));
        map_err(core.init().map_err(SessionError::from))?;
        let support = map_err(core.enumerate_jtag().map_err(SessionError::from))?;
        let swd_caps = support.arm_swd.ok_or_else(|| {
            ClientError::Daemon(DaemonError::from(SessionError::AttachFailed {
                reason: "probe does not advertise ARM SWD".into(),
            }))
        })?;
        let actual_hz = pick_arm_clock(&swd_caps.frequencies_hz, clock_hz, 4_000_000);
        let mut pending = PendingAttach::new(core);
        let core = pending.session();
        let probe_res = map_err(core.arm_swd_probe(actual_hz).map_err(SessionError::from))?;
        let power = if power_up && probe_res.ack == 1 {
            Some(map_err(
                core.arm_dap_power_up(actual_hz).map_err(SessionError::from),
            )?)
        } else {
            None
        };
        let session = rt.spawn_session(
            SessionMode::ArmSwd,
            TransportType::Jtag4Wire,
            actual_hz,
            pending.commit(),
            Some(describe_probe(resolved.description())),
        );
        Ok(ArmSwdOpened {
            session,
            clock_hz: actual_hz,
            ack: probe_res.ack,
            dpidr: probe_res.dpidr,
            power_up: power,
        })
    }

    pub fn attach_arm_jtag(
        &self,
        probe: &str,
        clock_hz: u32,
        bypass_ir_bits: u8,
        power_up: bool,
    ) -> Result<ArmJtagOpened, ClientError> {
        if !matches!(self.backend, ClientBackend::Live(_)) {
            let response = self.clone().request_with_bulk(
                &IpcRequest::AttachArmJtag {
                    probe_selector: probe.into(),
                    clock_hz,
                    bypass_ir_bits,
                    power_up,
                    kind: self.control_lease_kind()?,
                    lease_type: probex_proto::LeaseType::Control,
                },
                &[],
            )?;
            return arm_jtag_opened_from_response(response);
        }
        let rt = map_live(self, "attach_arm_jtag")?;
        let (resolved, usb) = map_err(rt.probe_for(probe))?;
        let mut core = probex_core::Session::new(Box::new(usb));
        map_err(core.init().map_err(SessionError::from))?;
        let support = map_err(core.enumerate_jtag().map_err(SessionError::from))?;
        let jtag_caps = support.arm_jtag.ok_or_else(|| {
            ClientError::Daemon(DaemonError::from(SessionError::AttachFailed {
                reason: "probe does not advertise ARM JTAG".into(),
            }))
        })?;
        let actual_hz = pick_arm_clock(&jtag_caps.frequencies_hz, clock_hz, 4_000_000);
        let mut pending = PendingAttach::new(core);
        let core = pending.session();
        let idcode = map_err(
            core.arm_jtag_attach(actual_hz, bypass_ir_bits)
                .map_err(SessionError::from),
        )?;
        let power = if power_up {
            Some(map_err(
                core.arm_dap_power_up(actual_hz).map_err(SessionError::from),
            )?)
        } else {
            None
        };
        let session = rt.spawn_session(
            SessionMode::ArmJtag,
            TransportType::Jtag4Wire,
            actual_hz,
            pending.commit(),
            Some(describe_probe(resolved.description())),
        );
        Ok(ArmJtagOpened {
            session,
            clock_hz: actual_hz,
            bypass_ir_bits,
            idcode,
            power_up: power,
        })
    }

    // ------------------------------------------------------------------
    // Session diagnostics, RISC-V fast paths, WCH, Raw JTAG, cJTAG, ARM
    // ------------------------------------------------------------------

    pub fn probe_frames(
        &self,
        session: SessionId,
    ) -> Result<(ProbeFrames, Option<UsbDiagnostics>), ClientError> {
        self.call_session(session, "probe_frames", |respond_to| {
            EngineCommand::ProbeFrames { respond_to }
        })
    }

    pub fn transport_status(&self, session: SessionId) -> Result<TransportStatus, ClientError> {
        self.call_session(session, "transport_status", |respond_to| {
            EngineCommand::TransportStatus { respond_to }
        })
    }

    pub fn release_transport(&self, session: SessionId) -> Result<(), ClientError> {
        self.call_session(session, "release_transport", |respond_to| {
            EngineCommand::ReleaseTransport { respond_to }
        })
    }

    pub fn dm_info(&self, session: SessionId) -> Result<DmInfo, ClientError> {
        self.call_session(session, "dm_info", |respond_to| EngineCommand::DmInfo {
            respond_to,
        })
    }

    pub fn hardware_trigger_counts(
        &self,
        session: SessionId,
    ) -> Result<probex_core::HardwareTriggerCounts, ClientError> {
        self.call_session(session, "hardware_trigger_counts", |respond_to| {
            EngineCommand::HardwareTriggerCounts { respond_to }
        })
    }

    pub fn interface_info(&self, session: SessionId) -> Result<Option<InterfaceInfo>, ClientError> {
        self.call_session(session, "interface_info", |respond_to| {
            EngineCommand::InterfaceCapabilities { respond_to }
        })
    }

    pub fn tunnel_caps(&self, session: SessionId) -> Result<u128, ClientError> {
        self.call_session(session, "tunnel_caps", |respond_to| {
            EngineCommand::TunnelCaps { respond_to }
        })
    }

    pub fn csr_batch(
        &self,
        session: SessionId,
        ops: Vec<CsrOperation>,
    ) -> Result<CsrBatchResult, ClientError> {
        self.call_session(session, "csr_batch", |respond_to| EngineCommand::CsrBatch {
            ops,
            respond_to,
        })
    }

    /// Read independent primitives in order on the session's selected hart.
    pub fn read_primitives(
        &self,
        session: SessionId,
        ops: Vec<probex_core::PrimitiveRead>,
    ) -> Result<probex_core::PrimitiveBatch, ClientError> {
        let rt = map_live(self, "primitive-read requires direct USB (--daemon off)")?;
        let tx = map_err(rt.command_tx(session))?;
        map_err(call_engine(&tx, |respond_to| {
            EngineCommand::ReadPrimitives { ops, respond_to }
        }))
    }

    /// Stream packets directly from the owning engine to the local file writer.
    pub fn capture_words(
        &self,
        session: SessionId,
        request: RegionDumpRequest,
        output: probex_core::CaptureOutput,
    ) -> Result<probex_core::CaptureReport, ClientError> {
        let rt = map_live(self, "periodic-dump requires direct USB (--daemon off)")?;
        let tx = map_err(rt.command_tx(session))?;
        map_err(call_engine(&tx, |respond_to| EngineCommand::CaptureWords {
            request,
            output,
            respond_to,
        }))
    }

    pub fn sample_regions(
        &self,
        session: SessionId,
        request: RegionDumpRequest,
    ) -> Result<Vec<RegionFrame>, ClientError> {
        self.call_session(session, "sample_regions", |respond_to| {
            EngineCommand::SampleRegions {
                request,
                respond_to,
            }
        })
    }

    pub fn write_rtt(
        &self,
        session: SessionId,
        hart: Option<u32>,
        channel: u8,
        data: Vec<u8>,
    ) -> Result<usize, ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let response = client.request_with_bulk(
                &IpcRequest::WriteRtt {
                    session,
                    hart,
                    channel,
                    data_len: data.len() as u32,
                },
                &data,
            )?;
            return match response {
                IpcResponse::Value { value } => Ok(value as usize),
                IpcResponse::Error { error } => Err(ClientError::Daemon(error)),
                _ => Err(ClientError::InvalidResponse),
            };
        }
        self.call_session(session, "write_rtt", |respond_to| EngineCommand::WriteRtt {
            hart,
            channel,
            data,
            respond_to,
        })
    }

    pub fn jtag_info(&self, session: SessionId) -> Result<JtagTunnelInfo, ClientError> {
        self.call_session(session, "jtag_info", |respond_to| {
            EngineCommand::JtagInterfaceInfo { respond_to }
        })
    }

    pub fn jtag_execute_bits(
        &self,
        session: SessionId,
        tms: Vec<u8>,
        tdi: Vec<u8>,
        bit_count: u32,
    ) -> Result<Vec<u8>, ClientError> {
        self.call_session(session, "jtag_execute_bits", |respond_to| {
            EngineCommand::JtagExecuteBits {
                tms,
                tdi,
                bit_count,
                respond_to,
            }
        })
    }

    pub fn jtag_sequence(
        &self,
        session: SessionId,
        segments: Vec<JtagSequenceSegment>,
    ) -> Result<Vec<Vec<u8>>, ClientError> {
        self.call_session(session, "jtag_sequence", |respond_to| {
            EngineCommand::JtagSequence {
                segments,
                respond_to,
            }
        })
    }

    pub fn jtag_scan_idcodes(
        &self,
        session: SessionId,
        max_devices: usize,
    ) -> Result<Vec<u32>, ClientError> {
        self.call_session(session, "jtag_scan_idcodes", |respond_to| {
            EngineCommand::JtagScanIdcodes {
                max_devices,
                respond_to,
            }
        })
    }

    pub fn cjtag_escape(&self, session: SessionId, edges: u8) -> Result<(), ClientError> {
        self.call_session(session, "cjtag_escape", |respond_to| {
            EngineCommand::CjtagEscape { edges, respond_to }
        })
    }

    pub fn cjtag_set_format_oscan1(&self, session: SessionId) -> Result<(), ClientError> {
        self.call_session(session, "cjtag_set_format_oscan1", |respond_to| {
            EngineCommand::CjtagSetFormatOscan1 { respond_to }
        })
    }

    pub fn cjtag_zero_bit_scans(&self, session: SessionId, count: u16) -> Result<(), ClientError> {
        self.call_session(session, "cjtag_zero_bit_scans", |respond_to| {
            EngineCommand::CjtagZeroBitScans { count, respond_to }
        })
    }

    pub fn wch_reg_read(&self, session: SessionId, reg: u8) -> Result<u32, ClientError> {
        self.call_session(session, "wch_reg_read", |respond_to| {
            EngineCommand::WchRegRead { reg, respond_to }
        })
    }

    pub fn wch_reg_write(
        &self,
        session: SessionId,
        reg: u8,
        value: u16,
    ) -> Result<(), ClientError> {
        self.call_session(session, "wch_reg_write", |respond_to| {
            EngineCommand::WchRegWrite {
                reg,
                value,
                respond_to,
            }
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arm_dap_transfer(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap_not_dp: bool,
        read: bool,
        reg_addr_bits: u8,
        check_overrun: bool,
        line_reset: bool,
        write_data: u32,
    ) -> Result<ArmDapTransferResult, ClientError> {
        self.call_session(session, "arm_dap_transfer", |respond_to| {
            EngineCommand::ArmDapTransfer {
                clock_hz,
                ap_not_dp,
                read,
                reg_addr_bits,
                check_overrun,
                line_reset,
                write_data,
                respond_to,
            }
        })
    }

    pub fn arm_dap_power_up(
        &self,
        session: SessionId,
        clock_hz: u32,
    ) -> Result<ArmPowerUpResult, ClientError> {
        self.call_session(session, "arm_dap_power_up", |respond_to| {
            EngineCommand::ArmDapPowerUp {
                clock_hz,
                respond_to,
            }
        })
    }

    pub fn arm_dfp_capabilities(
        &self,
        session: SessionId,
    ) -> Result<Option<ArmDfpCapabilities>, ClientError> {
        self.call_session(session, "arm_dfp_capabilities", |respond_to| {
            EngineCommand::ArmDfpCapabilities { respond_to }
        })
    }

    pub fn arm_dap_batch(
        &self,
        session: SessionId,
        clock_hz: u32,
        ops: Vec<ArmDapBatchOp>,
        max_packets: Option<usize>,
    ) -> Result<Option<ArmDapBatchExecution>, ClientError> {
        self.call_session(session, "arm_dap_batch", |respond_to| {
            EngineCommand::ArmDapBatch {
                clock_hz,
                ops,
                max_packets,
                respond_to,
            }
        })
    }

    pub fn arm_mem_read(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        address: u32,
        words: u32,
    ) -> Result<Vec<u8>, ClientError> {
        self.call_session(session, "arm_mem_read", |respond_to| {
            EngineCommand::ArmMemRead {
                clock_hz,
                ap,
                address,
                words,
                respond_to,
            }
        })
    }

    pub fn arm_mem_write(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        address: u32,
        data: Vec<u8>,
    ) -> Result<(), ClientError> {
        self.call_session(session, "arm_mem_write", |respond_to| {
            EngineCommand::ArmMemWrite {
                clock_hz,
                ap,
                address,
                data,
                respond_to,
            }
        })
    }

    pub fn arm_nreset(&self, session: SessionId, op: ArmNresetOp) -> Result<bool, ClientError> {
        self.call_session(session, "arm_nreset", |respond_to| {
            EngineCommand::ArmNreset { op, respond_to }
        })
    }

    pub fn rv32_native_result(
        &self,
        session: SessionId,
        hart: u32,
        token: Option<u32>,
    ) -> Result<probex_core::Rv32NativeReceipt, ClientError> {
        self.call_session(session, "rv32_native_result", |respond_to| {
            EngineCommand::Rv32NativeResult {
                hart,
                token,
                respond_to,
            }
        })
    }
    pub fn native_catalog(
        &self,
        session: SessionId,
    ) -> Result<Option<probex_proto::NativeDebugCapabilities>, ClientError> {
        self.call_session(session, "native_catalog", |respond_to| {
            EngineCommand::NativeCatalog { respond_to }
        })
    }
    pub fn arm_points(
        &self,
        session: SessionId,
        ap: u8,
    ) -> Result<Vec<crate::PointHandle>, ClientError> {
        self.call_session(session, "arm_points", |respond_to| {
            EngineCommand::ArmPoints { ap, respond_to }
        })
    }
    pub fn arm_native_capabilities(
        &self,
        session: SessionId,
    ) -> Result<Option<ArmNativeCapabilities>, ClientError> {
        self.call_session(session, "arm_native_capabilities", |respond_to| {
            EngineCommand::ArmNativeCapabilities { respond_to }
        })
    }

    pub fn arm_native_command(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        op: ArmNativeOp,
    ) -> Result<ArmNativeReceipt, ClientError> {
        self.call_session(session, "arm_native_command", |respond_to| {
            EngineCommand::ArmNativeCommand {
                clock_hz,
                ap,
                op,
                respond_to,
            }
        })
    }

    pub(crate) fn arm_native_capture(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        op: ArmNativeOp,
        after: u32,
        fault: bool,
    ) -> Result<crate::debug::ArmCapture, ClientError> {
        self.call_session(session, "arm_native_capture", |respond_to| {
            EngineCommand::ArmNativeCapture {
                clock_hz,
                ap,
                op,
                after,
                fault,
                respond_to,
            }
        })
    }

    pub fn arm_native_result(
        &self,
        session: SessionId,
        ap: u8,
        token: u32,
    ) -> Result<ArmNativeReceipt, ClientError> {
        self.call_session(session, "arm_native_result", |respond_to| {
            EngineCommand::ArmNativeResult {
                ap,
                token,
                respond_to,
            }
        })
    }

    pub fn arm_core_status(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
    ) -> Result<ArmCoreStatus, ClientError> {
        self.call_session(session, "arm_core_status", |respond_to| {
            EngineCommand::ArmCoreStatus {
                clock_hz,
                ap,
                respond_to,
            }
        })
    }

    pub fn arm_core_halt(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
    ) -> Result<ArmCoreStatus, ClientError> {
        self.call_session(session, "arm_core_halt", |respond_to| {
            EngineCommand::ArmCoreHalt {
                clock_hz,
                ap,
                respond_to,
            }
        })
    }

    pub fn arm_core_resume(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
    ) -> Result<ArmCoreStatus, ClientError> {
        self.call_session(session, "arm_core_resume", |respond_to| {
            EngineCommand::ArmCoreResume {
                clock_hz,
                ap,
                respond_to,
            }
        })
    }

    pub fn arm_core_step(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        steps: u32,
    ) -> Result<ArmCoreStatus, ClientError> {
        self.call_session(session, "arm_core_step", |respond_to| {
            EngineCommand::ArmCoreStep {
                clock_hz,
                ap,
                steps,
                respond_to,
            }
        })
    }

    pub fn arm_core_registers_batch(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        ops: Vec<ArmCoreRegOp>,
    ) -> Result<ArmCoreRegBatchResult, ClientError> {
        self.arm_core_registers_batch_guarded(session, clock_hz, ap, ops, None)
    }

    pub fn arm_core_registers_batch_guarded(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        ops: Vec<ArmCoreRegOp>,
        if_stop_id: Option<u32>,
    ) -> Result<ArmCoreRegBatchResult, ClientError> {
        self.call_session(session, "arm_core_registers_batch", |respond_to| {
            EngineCommand::ArmCoreRegistersBatch {
                clock_hz,
                ap,
                ops,
                if_stop_id,
                respond_to,
            }
        })
    }

    pub fn arm_periodic_dump(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        regions: Vec<ArmPeriodicRegion>,
        samples: u16,
        period_us: u32,
    ) -> Result<ArmPeriodicDumpResult, ClientError> {
        self.arm_periodic_dump_with_options(
            session, clock_hz, ap, regions, samples, period_us, None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arm_periodic_dump_with_options(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        regions: Vec<ArmPeriodicRegion>,
        samples: u16,
        period_us: u32,
        strict_frame: Option<u16>,
    ) -> Result<ArmPeriodicDumpResult, ClientError> {
        self.call_session(session, "arm_periodic_dump", |respond_to| {
            EngineCommand::ArmPeriodicDump {
                clock_hz,
                ap,
                regions,
                samples,
                period_us,
                strict_frame,
                respond_to,
            }
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arm_periodic_dump_with_rtt(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        address: u32,
        samples: u16,
        period_us: u32,
        rtt: probex_core::ArmCaptureRtt,
    ) -> Result<probex_core::ArmCaptureWithRtt, ClientError> {
        self.call_session(session, "arm_periodic_dump_with_rtt", |respond_to| {
            EngineCommand::ArmPeriodicDumpWithRtt {
                clock_hz,
                ap,
                address,
                samples,
                period_us,
                rtt,
                respond_to,
            }
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn arm_continuous_capture_with_rtt(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        address: u32,
        period_us: u32,
        rtt: probex_core::ArmCaptureRtt,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        on_event: impl FnMut(probex_core::ArmCaptureEvent) -> bool + Send + 'static,
    ) -> Result<(), ClientError> {
        self.arm_continuous_capture(
            session,
            clock_hz,
            ap,
            probex_core::ArmPeriodicRegion { address, bytes: 4 },
            period_us,
            Some(rtt),
            stop,
            on_event,
        )
    }

    /// Stream a contiguous region until stopped. Concurrent RTT is SWD-only.
    #[allow(clippy::too_many_arguments)]
    pub fn arm_continuous_capture(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        region: probex_core::ArmPeriodicRegion,
        period_us: u32,
        rtt: Option<probex_core::ArmCaptureRtt>,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        on_event: impl FnMut(probex_core::ArmCaptureEvent) -> bool + Send + 'static,
    ) -> Result<(), ClientError> {
        #[cfg(unix)]
        if let ClientBackend::Daemon(client) = &self.backend {
            let events = client.subscribe_broker_events()?;
            let started: serde_json::Value = daemon_rpc(
                client,
                "arm_capture_start",
                serde_json::json!({
                    "session": session,
                    "clock_hz": clock_hz,
                    "ap": ap,
                    "address": region.address,
                    "bytes": region.bytes,
                    "period_us": period_us,
                    "rtt": rtt,
                }),
            )?;
            let capture_id = started
                .get("capture_id")
                .and_then(serde_json::Value::as_u64)
                .ok_or(ClientError::InvalidResponse)?;
            let mut on_event = on_event;
            let mut stop_sent = false;
            loop {
                if !stop_sent && stop.load(Ordering::Acquire) {
                    let _: serde_json::Value = daemon_rpc(
                        client,
                        "arm_capture_stop",
                        serde_json::json!({ "session": session, "capture_id": capture_id }),
                    )?;
                    stop_sent = true;
                }
                match events.recv_timeout(std::time::Duration::from_millis(100)) {
                    Ok(BrokerEvent::ArmCaptureChunk {
                        capture_id: event_capture,
                        capture_event,
                        ..
                    }) if event_capture == capture_id => {
                        let event: probex_core::ArmCaptureEvent =
                            serde_json::from_value(capture_event).map_err(serialization_error)?;
                        if !on_event(event) && !stop_sent {
                            let _: serde_json::Value = daemon_rpc(
                                client,
                                "arm_capture_stop",
                                serde_json::json!({
                                    "session": session,
                                    "capture_id": capture_id
                                }),
                            )?;
                            stop_sent = true;
                        }
                    }
                    Ok(BrokerEvent::ArmCaptureFinished {
                        capture_id: event_capture,
                        error,
                        ..
                    }) if event_capture == capture_id => {
                        return error.map_or(Ok(()), |message| {
                            Err(ClientError::Daemon(DaemonError::Other { message }))
                        });
                    }
                    Ok(_) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        return Err(ClientError::ConnectionFailed {
                            message: "daemon event stream closed during ARM capture".into(),
                        });
                    }
                }
            }
        }
        let runtime = map_live(self, "arm_continuous_capture_with_rtt")?;
        let tx = {
            let mut sessions = runtime.sessions.lock().unwrap();
            let handle = map_err(
                sessions
                    .get_mut(&session)
                    .ok_or(SessionError::NotFound(session)),
            )?;
            if handle.arm_capture_stop.is_some() {
                return map_err(Err(crate::errors::continuous_capture_busy()));
            }
            handle.arm_capture_stop = Some(stop.clone());
            handle.command_tx.clone()
        };
        let result = call_engine(&tx, |respond_to| EngineCommand::ArmContinuousCapture {
            clock_hz,
            ap,
            region,
            period_us,
            rtt,
            stop,
            on_event: Box::new(on_event),
            respond_to,
        });
        if let Some(handle) = runtime.sessions.lock().unwrap().get_mut(&session) {
            handle.arm_capture_stop = None;
        }
        map_err(result)
    }

    pub fn arm_rtt_scan(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        start: u32,
        length: u32,
    ) -> Result<Option<u32>, ClientError> {
        self.call_session(session, "arm_rtt_scan", |respond_to| {
            EngineCommand::ArmRttScan {
                clock_hz,
                ap,
                start,
                length,
                respond_to,
            }
        })
    }

    pub fn arm_rtt_channels(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        control_addr: u32,
    ) -> Result<RttControlBlock, ClientError> {
        self.call_session(session, "arm_rtt_channels", |respond_to| {
            EngineCommand::ArmRttChannels {
                clock_hz,
                ap,
                control_addr,
                respond_to,
            }
        })
    }

    pub fn arm_rtt_read(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        control_addr: u32,
        channel: u8,
        limit: u16,
    ) -> Result<ArmRttReply, ClientError> {
        let reply = self.call_session(session, "arm_rtt_read", |respond_to| {
            EngineCommand::ArmRttRead {
                clock_hz,
                ap,
                control_addr,
                channel,
                limit,
                respond_to,
            }
        })?;
        #[cfg(unix)]
        if matches!(self.backend, ClientBackend::Daemon(_)) {
            return Ok(reply);
        }
        let runtime = map_live(self, "arm_rtt_read")?;
        runtime.ingest_rtt(
            session,
            crate::CoreKey::ArmAp(ap),
            channel,
            Some(control_addr),
            &reply.data,
        );
        Ok(reply)
    }

    pub fn arm_rtt_write(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        control_addr: u32,
        channel: u8,
        data: Vec<u8>,
    ) -> Result<ArmRttReply, ClientError> {
        self.call_session(session, "arm_rtt_write", |respond_to| {
            EngineCommand::ArmRttWrite {
                clock_hz,
                ap,
                control_addr,
                channel,
                data,
                respond_to,
            }
        })
    }
}

#[derive(serde::Deserialize)]
struct RpcGpioLeaseArgs {
    probe: String,
    instance: u8,
    config: crate::gpio_control::GpioLeaseConfig,
}

#[derive(serde::Deserialize)]
struct RpcGpioSessionArgs {
    gpio_session: u32,
}

#[derive(serde::Deserialize)]
struct RpcGpioConfigArgs {
    gpio_session: u32,
    lease_ms: u32,
    mode: crate::gpio_control::GpioPinMode,
    bias: crate::gpio_control::GpioBias,
    initial: bool,
}

#[derive(serde::Deserialize)]
struct RpcGpioRenewArgs {
    gpio_session: u32,
    expires_tick: u64,
}

#[derive(serde::Deserialize)]
struct RpcGpioWriteArgs {
    gpio_session: u32,
    request: crate::gpio_control::GpioRunRequest,
}

#[derive(serde::Deserialize)]
struct RpcGpioResultArgs {
    gpio_session: u32,
    op_id: u32,
    kind: u8,
    cursor: u16,
    max_records: u16,
}

#[derive(serde::Deserialize)]
struct RpcGpioCancelArgs {
    gpio_session: u32,
    op_id: u32,
}

#[derive(serde::Deserialize)]
struct RpcGpioReleaseArgs {
    gpio_session: u32,
    cancel_active: bool,
}

#[derive(serde::Deserialize)]
struct RpcGpioMeasureArgs {
    probe: String,
    instances: Vec<u8>,
    bias: crate::gpio_control::GpioBias,
    action: crate::gpio_control::GpioAction,
}

#[derive(serde::Deserialize)]
struct RpcProbeArgs {
    probe: String,
}

#[derive(serde::Deserialize)]
struct RpcSpiExecuteArgs {
    probe: String,
    configs: Vec<SpiConfig>,
    steps: Vec<SpiRequest>,
}

#[derive(serde::Deserialize)]
struct RpcSpiStreamArgs {
    probe: String,
    configs: Vec<SpiConfig>,
    steps: Vec<SpiRequest>,
    repeat: usize,
}

#[derive(serde::Deserialize)]
struct RpcStatusLedArgs {
    probe: String,
    percent: u8,
}

#[derive(serde::Deserialize)]
struct RpcElectricalPresetArgs {
    probe: String,
    preset: VoltagePreset,
}

#[cfg(unix)]
#[derive(serde::Deserialize)]
struct RpcElectricalPresetResult {
    preset: u8,
    #[allow(dead_code)]
    preset_label: String,
    flags: u8,
    reconnect_required: bool,
}

#[derive(serde::Deserialize)]
struct RpcBootloaderArgs {
    probe: String,
    destination: u8,
}

#[derive(serde::Deserialize)]
struct RpcObserveStopArgs {
    session: SessionId,
    timeout_ms: u64,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct SpiStreamRpc {
    clocks: Vec<(u8, u32)>,
    completed: usize,
    unconfirmed_steps: usize,
    step_error: Option<probex_core::ProberError>,
    output_error: Option<String>,
    close_error: Option<probex_core::ProberError>,
    responses: Vec<Vec<u8>>,
}

#[derive(serde::Deserialize)]
struct RpcStopTriggerArgs {
    session: SessionId,
    stop_id: u64,
    mask: Option<u32>,
}

#[derive(serde::Deserialize)]
struct RpcSessionArgs {
    session: SessionId,
}

#[derive(serde::Deserialize)]
struct RpcCsrArgs {
    session: SessionId,
    ops: Vec<CsrOperation>,
}

#[derive(serde::Deserialize)]
struct RpcSampleRegionsArgs {
    session: SessionId,
    request: RegionDumpRequest,
}

#[derive(serde::Deserialize)]
struct RpcJtagExecuteArgs {
    session: SessionId,
    tms: Vec<u8>,
    tdi: Vec<u8>,
    bit_count: u32,
}

#[derive(serde::Deserialize)]
struct RpcJtagSequenceArgs {
    session: SessionId,
    segments: Vec<JtagSequenceSegment>,
}

#[derive(serde::Deserialize)]
struct RpcJtagScanArgs {
    session: SessionId,
    max_devices: usize,
}

#[derive(serde::Deserialize)]
struct RpcCjtagEscapeArgs {
    session: SessionId,
    edges: u8,
}

#[derive(serde::Deserialize)]
struct RpcCjtagCountArgs {
    session: SessionId,
    count: u16,
}

#[derive(serde::Deserialize)]
struct RpcWchReadArgs {
    session: SessionId,
    reg: u8,
}

#[derive(serde::Deserialize)]
struct RpcWchWriteArgs {
    session: SessionId,
    reg: u8,
    value: u16,
}

#[derive(serde::Deserialize)]
struct RpcArmDapTransferArgs {
    session: SessionId,
    clock_hz: u32,
    ap_not_dp: bool,
    read: bool,
    reg_addr_bits: u8,
    check_overrun: bool,
    line_reset: bool,
    write_data: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmClockArgs {
    session: SessionId,
    clock_hz: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmDapBatchArgs {
    session: SessionId,
    clock_hz: u32,
    ops: Vec<ArmDapBatchOp>,
    max_packets: Option<usize>,
}

#[derive(serde::Deserialize)]
struct RpcArmMemReadArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    address: u32,
    words: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmMemWriteArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    address: u32,
    data: Vec<u8>,
}

#[derive(serde::Deserialize)]
struct RpcArmNresetArgs {
    session: SessionId,
    op: ArmNresetOp,
}

#[derive(serde::Deserialize)]
struct RpcArmNativeCommandArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    op: ArmNativeOp,
}

#[derive(serde::Deserialize)]
struct RpcArmCaptureArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    op: ArmNativeOp,
    after: u32,
    #[serde(default)]
    fault: bool,
}

#[derive(serde::Deserialize)]
struct RpcRv32NativeResultArgs {
    session: SessionId,
    hart: u32,
    token: Option<u32>,
}
#[derive(serde::Deserialize)]
struct RpcArmPointsArgs {
    session: SessionId,
    ap: u8,
}
#[derive(serde::Deserialize)]
struct RpcArmNativeResultArgs {
    session: SessionId,
    ap: u8,
    token: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmCoreArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
}

#[derive(serde::Deserialize)]
struct RpcArmCoreStepArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    steps: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmCoreRegBatchArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    ops: Vec<ArmCoreRegOp>,
    if_stop_id: Option<u32>,
}

#[derive(serde::Deserialize)]
struct RpcArmPeriodicArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    regions: Vec<ArmPeriodicRegion>,
    samples: u16,
    period_us: u32,
    strict_frame: Option<u16>,
}

#[derive(serde::Deserialize)]
struct RpcArmPeriodicRttArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    address: u32,
    samples: u16,
    period_us: u32,
    rtt: probex_core::ArmCaptureRtt,
}

#[derive(serde::Deserialize)]
struct RpcArmRttScanArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    start: u32,
    length: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmRttChannelsArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    control_addr: u32,
}

#[derive(serde::Deserialize)]
struct RpcArmRttReadArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    control_addr: u32,
    channel: u8,
    limit: u16,
}

#[derive(serde::Deserialize)]
struct RpcArmRttWriteArgs {
    session: SessionId,
    clock_hz: u32,
    ap: u8,
    control_addr: u32,
    channel: u8,
    data: Vec<u8>,
}

fn parse_rpc_args<T: serde::de::DeserializeOwned>(
    payload: serde_json::Value,
) -> Result<T, ClientError> {
    serde_json::from_value(payload).map_err(serialization_error)
}

impl LiveRuntime {
    pub(crate) fn dispatch_rpc(
        &self,
        operation: &str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, ClientError> {
        macro_rules! run_session {
            ($session:expr, $variant:ident { $($field:ident: $value:expr),* $(,)? }) => {{
                let tx = map_err(self.command_tx($session))?;
                let value = map_err(call_engine(&tx, |respond_to| EngineCommand::$variant {
                    $($field: $value,)*
                    respond_to,
                }))?;
                serde_json::to_value(value).map_err(serialization_error)
            }};
        }

        match operation {
            "gpio_capabilities" => {
                let args: RpcProbeArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = map_err(session.gpio_capabilities().map_err(SessionError::from))?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_lease" => {
                let args: RpcGpioLeaseArgs = parse_rpc_args(payload)?;
                let session = self.open_one_shot_control(&args.probe);
                let value = self.gpio_control.lock().unwrap().lease(
                    &args.probe,
                    args.instance,
                    args.config,
                    || session.map_err(|error| ClientError::Daemon(DaemonError::from(error))),
                )?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_config" => {
                let args: RpcGpioConfigArgs = parse_rpc_args(payload)?;
                let value = self.gpio_control.lock().unwrap().config(
                    args.gpio_session,
                    args.lease_ms,
                    args.mode,
                    args.bias,
                    args.initial,
                )?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_read" => {
                let args: RpcGpioSessionArgs = parse_rpc_args(payload)?;
                let value = self.gpio_control.lock().unwrap().read(args.gpio_session)?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_renew" => {
                let args: RpcGpioRenewArgs = parse_rpc_args(payload)?;
                let value = self
                    .gpio_control
                    .lock()
                    .unwrap()
                    .renew(args.gpio_session, args.expires_tick)?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_write" => {
                let args: RpcGpioWriteArgs = parse_rpc_args(payload)?;
                self.gpio_control
                    .lock()
                    .unwrap()
                    .write(args.gpio_session, args.request)?;
                Ok(serde_json::Value::Null)
            }
            "gpio_result" => {
                let args: RpcGpioResultArgs = parse_rpc_args(payload)?;
                let value = self.gpio_control.lock().unwrap().result(
                    args.gpio_session,
                    args.op_id,
                    args.kind,
                    args.cursor,
                    args.max_records,
                )?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_cancel" => {
                let args: RpcGpioCancelArgs = parse_rpc_args(payload)?;
                self.gpio_control
                    .lock()
                    .unwrap()
                    .cancel(args.gpio_session, args.op_id)?;
                Ok(serde_json::Value::Null)
            }
            "gpio_release" => {
                let args: RpcGpioReleaseArgs = parse_rpc_args(payload)?;
                let value = self
                    .gpio_control
                    .lock()
                    .unwrap()
                    .release(args.gpio_session, args.cancel_active)?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "gpio_measure" => {
                let args: RpcGpioMeasureArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = crate::gpio_control::measure(
                    &mut session,
                    &args.instances,
                    args.bias,
                    args.action,
                )
                .map_err(|error| ClientError::Daemon(DaemonError::from(error)))?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "spi_capabilities" => {
                let args: RpcProbeArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let capabilities = map_err(session.spi_capabilities().map_err(SessionError::from))?;
                serde_json::to_value(capabilities).map_err(serialization_error)
            }
            "spi_execute" => {
                let args: RpcSpiExecuteArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let execution = map_err(
                    session
                        .spi_execute(&args.configs, &args.steps)
                        .map_err(SessionError::from),
                )?;
                serde_json::to_value(execution).map_err(serialization_error)
            }
            "spi_execute_into" => {
                let args: RpcSpiStreamArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let mut responses = Vec::new();
                let execution = map_err(
                    session
                        .spi_execute_into(&args.configs, &args.steps, args.repeat, |bytes| {
                            responses.push(bytes);
                            Ok(())
                        })
                        .map_err(SessionError::from),
                )?;
                serde_json::to_value(SpiStreamRpc {
                    clocks: execution.clocks,
                    completed: execution.completed,
                    unconfirmed_steps: execution.unconfirmed_steps,
                    step_error: execution.step_error,
                    output_error: execution.output_error.map(|error| error.to_string()),
                    close_error: execution.close_error,
                    responses,
                })
                .map_err(serialization_error)
            }
            "status_led_state" => {
                let args: RpcProbeArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = map_err(session.status_led_state().map_err(SessionError::from))?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "status_led_brightness" => {
                let args: RpcProbeArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = map_err(session.status_led_brightness().map_err(SessionError::from))?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "probe_tunnels" => {
                let args: RpcProbeArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = map_err(session.tunnels().map_err(SessionError::from))?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "set_status_led_brightness" => {
                let args: RpcStatusLedArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = map_err(
                    session
                        .set_status_led_brightness(args.percent)
                        .map_err(SessionError::from),
                )?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "set_electrical_preset" => {
                let args: RpcElectricalPresetArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                let value = map_err(
                    session
                        .set_electrical_preset(args.preset)
                        .map_err(SessionError::from),
                )?;
                serde_json::to_value(value).map_err(serialization_error)
            }
            "enter_bootloader" => {
                let args: RpcBootloaderArgs = parse_rpc_args(payload)?;
                let mut session = map_err(self.open_one_shot_control(&args.probe))?;
                map_err(
                    session
                        .reset_probe_bootloader(args.destination)
                        .map_err(SessionError::from),
                )?;
                Ok(serde_json::Value::Null)
            }
            "observe_stop_now" => {
                let args: RpcObserveStopArgs = parse_rpc_args(payload)?;
                let tx = map_err(self.command_tx(args.session))?;
                let deadline =
                    std::time::Instant::now() + std::time::Duration::from_millis(args.timeout_ms);
                let (respond_to, response) = mpsc::sync_channel(1);
                tx.try_send(EngineCommand::ObserveStop {
                    deadline,
                    respond_to,
                })
                .map_err(|_| {
                    ClientError::Daemon(DaemonError::Busy {
                        operation: "observe_stop_now".into(),
                    })
                })?;
                let result = response
                    .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()));
                match result {
                    Ok(result) => {
                        serde_json::to_value(map_err(result)?).map_err(serialization_error)
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Ok(serde_json::Value::Null),
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err(
                        ClientError::Daemon(DaemonError::from(SessionError::ChannelClosed)),
                    ),
                }
            }
            "stop_trigger_candidates" => {
                let args: RpcStopTriggerArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    StopTriggerCandidates {
                        stop_id: args.stop_id,
                        mask: args.mask,
                    }
                )
            }
            "probe_frames" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, ProbeFrames {})
            }
            "transport_status" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, TransportStatus {})
            }
            "release_transport" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, ReleaseTransport {})
            }
            "dm_info" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, DmInfo {})
            }
            "hardware_trigger_counts" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, HardwareTriggerCounts {})
            }
            "interface_info" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, InterfaceCapabilities {})
            }
            "tunnel_caps" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, TunnelCaps {})
            }
            "csr_batch" => {
                let args: RpcCsrArgs = parse_rpc_args(payload)?;
                run_session!(args.session, CsrBatch { ops: args.ops })
            }
            "sample_regions" => {
                let args: RpcSampleRegionsArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    SampleRegions {
                        request: args.request
                    }
                )
            }
            "jtag_info" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, JtagInterfaceInfo {})
            }
            "jtag_execute_bits" => {
                let args: RpcJtagExecuteArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    JtagExecuteBits {
                        tms: args.tms,
                        tdi: args.tdi,
                        bit_count: args.bit_count,
                    }
                )
            }
            "jtag_sequence" => {
                let args: RpcJtagSequenceArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    JtagSequence {
                        segments: args.segments
                    }
                )
            }
            "jtag_scan_idcodes" => {
                let args: RpcJtagScanArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    JtagScanIdcodes {
                        max_devices: args.max_devices
                    }
                )
            }
            "cjtag_escape" => {
                let args: RpcCjtagEscapeArgs = parse_rpc_args(payload)?;
                run_session!(args.session, CjtagEscape { edges: args.edges })
            }
            "cjtag_set_format_oscan1" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, CjtagSetFormatOscan1 {})
            }
            "cjtag_zero_bit_scans" => {
                let args: RpcCjtagCountArgs = parse_rpc_args(payload)?;
                run_session!(args.session, CjtagZeroBitScans { count: args.count })
            }
            "wch_reg_read" => {
                let args: RpcWchReadArgs = parse_rpc_args(payload)?;
                run_session!(args.session, WchRegRead { reg: args.reg })
            }
            "wch_reg_write" => {
                let args: RpcWchWriteArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    WchRegWrite {
                        reg: args.reg,
                        value: args.value
                    }
                )
            }
            "arm_dap_transfer" => {
                let args: RpcArmDapTransferArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmDapTransfer {
                        clock_hz: args.clock_hz,
                        ap_not_dp: args.ap_not_dp,
                        read: args.read,
                        reg_addr_bits: args.reg_addr_bits,
                        check_overrun: args.check_overrun,
                        line_reset: args.line_reset,
                        write_data: args.write_data,
                    }
                )
            }
            "arm_dap_power_up" => {
                let args: RpcArmClockArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmDapPowerUp {
                        clock_hz: args.clock_hz
                    }
                )
            }
            "arm_dfp_capabilities" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, ArmDfpCapabilities {})
            }
            "arm_dap_batch" => {
                let args: RpcArmDapBatchArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmDapBatch {
                        clock_hz: args.clock_hz,
                        ops: args.ops,
                        max_packets: args.max_packets,
                    }
                )
            }
            "arm_mem_read" => {
                let args: RpcArmMemReadArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmMemRead {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        address: args.address,
                        words: args.words,
                    }
                )
            }
            "arm_mem_write" => {
                let args: RpcArmMemWriteArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmMemWrite {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        address: args.address,
                        data: args.data,
                    }
                )
            }
            "arm_nreset" => {
                let args: RpcArmNresetArgs = parse_rpc_args(payload)?;
                run_session!(args.session, ArmNreset { op: args.op })
            }
            "rv32_native_result" => {
                let args: RpcRv32NativeResultArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    Rv32NativeResult {
                        hart: args.hart,
                        token: args.token
                    }
                )
            }
            "native_catalog" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, NativeCatalog {})
            }
            "arm_points" => {
                let args: RpcArmPointsArgs = parse_rpc_args(payload)?;
                run_session!(args.session, ArmPoints { ap: args.ap })
            }
            "arm_native_capabilities" => {
                let args: RpcSessionArgs = parse_rpc_args(payload)?;
                run_session!(args.session, ArmNativeCapabilities {})
            }
            "arm_native_command" => {
                let args: RpcArmNativeCommandArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmNativeCommand {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        op: args.op,
                    }
                )
            }
            "arm_native_capture" => {
                let args: RpcArmCaptureArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmNativeCapture {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        op: args.op,
                        after: args.after,
                        fault: args.fault,
                    }
                )
            }
            "arm_native_result" => {
                let args: RpcArmNativeResultArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmNativeResult {
                        ap: args.ap,
                        token: args.token
                    }
                )
            }
            "arm_core_status" => {
                let args: RpcArmCoreArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmCoreStatus {
                        clock_hz: args.clock_hz,
                        ap: args.ap
                    }
                )
            }
            "arm_core_halt" => {
                let args: RpcArmCoreArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmCoreHalt {
                        clock_hz: args.clock_hz,
                        ap: args.ap
                    }
                )
            }
            "arm_core_resume" => {
                let args: RpcArmCoreArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmCoreResume {
                        clock_hz: args.clock_hz,
                        ap: args.ap
                    }
                )
            }
            "arm_core_step" => {
                let args: RpcArmCoreStepArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmCoreStep {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        steps: args.steps,
                    }
                )
            }
            "arm_core_registers_batch" | "arm_core_registers_batch_guarded" => {
                let args: RpcArmCoreRegBatchArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmCoreRegistersBatch {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        ops: args.ops,
                        if_stop_id: args.if_stop_id,
                    }
                )
            }
            "arm_periodic_dump" | "arm_periodic_dump_with_options" => {
                let args: RpcArmPeriodicArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmPeriodicDump {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        regions: args.regions,
                        samples: args.samples,
                        period_us: args.period_us,
                        strict_frame: args.strict_frame,
                    }
                )
            }
            "arm_periodic_dump_with_rtt" => {
                let args: RpcArmPeriodicRttArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmPeriodicDumpWithRtt {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        address: args.address,
                        samples: args.samples,
                        period_us: args.period_us,
                        rtt: args.rtt,
                    }
                )
            }
            "arm_rtt_scan" => {
                let args: RpcArmRttScanArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmRttScan {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        start: args.start,
                        length: args.length,
                    }
                )
            }
            "arm_rtt_channels" => {
                let args: RpcArmRttChannelsArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmRttChannels {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        control_addr: args.control_addr,
                    }
                )
            }
            "arm_rtt_read" => {
                let args: RpcArmRttReadArgs = parse_rpc_args(payload)?;
                let reply: ArmRttReply = map_err(call_engine(
                    &map_err(self.command_tx(args.session))?,
                    |respond_to| EngineCommand::ArmRttRead {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        control_addr: args.control_addr,
                        channel: args.channel,
                        limit: args.limit,
                        respond_to,
                    },
                ))?;
                self.ingest_rtt(
                    args.session,
                    crate::CoreKey::ArmAp(args.ap),
                    args.channel,
                    Some(args.control_addr),
                    &reply.data,
                );
                serde_json::to_value(reply).map_err(serialization_error)
            }
            "arm_rtt_write" => {
                let args: RpcArmRttWriteArgs = parse_rpc_args(payload)?;
                run_session!(
                    args.session,
                    ArmRttWrite {
                        clock_hz: args.clock_hz,
                        ap: args.ap,
                        control_addr: args.control_addr,
                        channel: args.channel,
                        data: args.data,
                    }
                )
            }
            other => Err(ClientError::Daemon(DaemonError::NotImplemented {
                operation: format!("daemon RPC {other}"),
            })),
        }
    }
}
