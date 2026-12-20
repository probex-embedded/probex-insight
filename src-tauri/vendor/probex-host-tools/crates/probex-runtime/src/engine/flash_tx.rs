// SPDX-License-Identifier: BSD-3-Clause

//! Server-side staged flash transaction. Uploading never touches hardware;
//! only a verified commit produces a transaction the probe thread may execute.

use std::collections::HashMap;

use probex_proto::{ClientId, DaemonError, FlashPlan, ProbeKey, SessionId};
use sha2::{Digest, Sha256};

pub const MAX_FLASH_CHUNK_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_MAX_FLASH_IMAGE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlashUploadReceipt {
    pub tx_id: u64,
    pub max_chunk_bytes: u32,
    pub max_image_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct CommittedFlashTransaction {
    pub tx_id: u64,
    pub session: SessionId,
    pub probe: ProbeKey,
    pub plan: FlashPlan,
    pub segments: Vec<Vec<u8>>,
}

struct Staging {
    owner: ClientId,
    session: SessionId,
    probe: ProbeKey,
    plan: FlashPlan,
    total_bytes: u64,
    sha256: String,
    segments: Vec<Vec<u8>>,
    received: Vec<u64>,
}

pub struct FlashTransactionManager {
    next_tx_id: u64,
    max_image_bytes: u64,
    uploads: HashMap<u64, Staging>,
}

impl Default for FlashTransactionManager {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_FLASH_IMAGE_BYTES)
    }
}

impl FlashTransactionManager {
    pub fn new(max_image_bytes: u64) -> Self {
        Self {
            next_tx_id: 1,
            max_image_bytes,
            uploads: HashMap::new(),
        }
    }

    pub fn begin(
        &mut self,
        owner: ClientId,
        session: SessionId,
        probe: ProbeKey,
        plan: FlashPlan,
        total_bytes: u64,
        sha256: String,
    ) -> Result<FlashUploadReceipt, DaemonError> {
        if total_bytes == 0 {
            return Err(invalid("flash upload is empty"));
        }
        if total_bytes > self.max_image_bytes {
            return Err(invalid(format!(
                "flash image is {total_bytes} bytes, limit is {} bytes",
                self.max_image_bytes
            )));
        }
        let plan_bytes = plan
            .total_bytes()
            .ok_or_else(|| invalid("flash plan segment lengths overflow"))?;
        if plan_bytes != total_bytes {
            return Err(invalid(format!(
                "flash plan declares {plan_bytes} bytes but upload declares {total_bytes}"
            )));
        }
        if !is_sha256(&sha256) {
            return Err(invalid(
                "flash upload sha256 must be 64 hexadecimal characters",
            ));
        }
        let segments = plan.segments();
        if segments.is_empty() {
            return Err(invalid("flash plan has no segments"));
        }
        for segment in segments {
            if segment.length == 0 || segment.range().is_none() {
                return Err(invalid(
                    "flash plan contains an empty or overflowing segment",
                ));
            }
        }

        let tx_id = self.next_tx_id;
        self.next_tx_id = self
            .next_tx_id
            .checked_add(1)
            .ok_or_else(|| invalid("no more flash transaction IDs"))?;
        self.uploads.insert(
            tx_id,
            Staging {
                owner,
                session,
                probe,
                segments: segments
                    .iter()
                    .map(|segment| vec![0u8; segment.length as usize])
                    .collect(),
                received: vec![0; segments.len()],
                plan,
                total_bytes,
                sha256: sha256.to_ascii_lowercase(),
            },
        );
        Ok(FlashUploadReceipt {
            tx_id,
            max_chunk_bytes: MAX_FLASH_CHUNK_BYTES as u32,
            max_image_bytes: self.max_image_bytes,
        })
    }

    pub fn upload(
        &mut self,
        owner: ClientId,
        tx_id: u64,
        segment_idx: u32,
        offset: u64,
        bytes: &[u8],
    ) -> Result<u64, DaemonError> {
        if bytes.is_empty() {
            return Err(invalid("flash chunk is empty"));
        }
        if bytes.len() > MAX_FLASH_CHUNK_BYTES {
            return Err(invalid(format!(
                "flash chunk is {} bytes, limit is {MAX_FLASH_CHUNK_BYTES}",
                bytes.len()
            )));
        }
        let staging = self
            .uploads
            .get_mut(&tx_id)
            .ok_or_else(|| invalid("unknown flash transaction"))?;
        if staging.owner != owner {
            return Err(DaemonError::PermissionDenied {
                reason: "flash transaction belongs to another client".into(),
            });
        }
        let index = usize::try_from(segment_idx)
            .map_err(|_| invalid("flash segment index is too large"))?;
        let expected_offset = *staging
            .received
            .get(index)
            .ok_or_else(|| invalid("flash segment index is out of range"))?;
        if offset != expected_offset {
            return Err(invalid(format!(
                "flash segment {index} expected offset {expected_offset}, got {offset}"
            )));
        }
        let segment_len = staging.segments[index].len() as u64;
        let end = offset
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| invalid("flash chunk range overflows"))?;
        if end > segment_len {
            return Err(invalid("flash chunk exceeds its segment"));
        }
        let start = usize::try_from(offset).map_err(|_| invalid("flash offset is too large"))?;
        staging.segments[index][start..start + bytes.len()].copy_from_slice(bytes);
        staging.received[index] = end;
        Ok(staging.received.iter().sum())
    }

    pub fn commit(
        &mut self,
        owner: ClientId,
        tx_id: u64,
    ) -> Result<CommittedFlashTransaction, DaemonError> {
        let staging = self
            .uploads
            .get(&tx_id)
            .ok_or_else(|| invalid("unknown flash transaction"))?;
        if staging.owner != owner {
            return Err(DaemonError::PermissionDenied {
                reason: "flash transaction belongs to another client".into(),
            });
        }
        for (index, segment) in staging.segments.iter().enumerate() {
            if staging.received[index] != segment.len() as u64 {
                return Err(invalid(format!(
                    "flash segment {index} is incomplete ({} of {} bytes)",
                    staging.received[index],
                    segment.len()
                )));
            }
        }
        let mut digest = Sha256::new();
        for segment in &staging.segments {
            digest.update(segment);
        }
        let actual = hex(&digest.finalize());
        if !actual.eq_ignore_ascii_case(&staging.sha256) {
            return Err(invalid(format!(
                "flash upload sha256 mismatch: expected {}, got {actual}",
                staging.sha256
            )));
        }
        let staging = self.uploads.remove(&tx_id).expect("staging checked above");
        if staging.received.iter().sum::<u64>() != staging.total_bytes {
            return Err(invalid(
                "flash transaction byte count changed during commit",
            ));
        }
        Ok(CommittedFlashTransaction {
            tx_id,
            session: staging.session,
            probe: staging.probe,
            plan: staging.plan,
            segments: staging.segments,
        })
    }

    pub fn cancel(&mut self, owner: ClientId, tx_id: u64) -> Result<u64, DaemonError> {
        let staging = self
            .uploads
            .get(&tx_id)
            .ok_or_else(|| invalid("unknown flash transaction"))?;
        if staging.owner != owner {
            return Err(DaemonError::PermissionDenied {
                reason: "flash transaction belongs to another client".into(),
            });
        }
        let uploaded = staging.received.iter().sum();
        self.uploads.remove(&tx_id);
        Ok(uploaded)
    }

    pub fn discard_client(&mut self, owner: ClientId) {
        self.uploads.retain(|_, staging| staging.owner != owner);
    }

    pub fn uploaded_bytes(&self, tx_id: u64) -> Option<u64> {
        self.uploads
            .get(&tx_id)
            .map(|staging| staging.received.iter().sum())
    }
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        text.push(DIGITS[(byte >> 4) as usize] as char);
        text.push(DIGITS[(byte & 0xf) as usize] as char);
    }
    text
}

fn invalid(reason: impl Into<String>) -> DaemonError {
    DaemonError::InvalidArgument {
        message: reason.into(),
    }
}

#[cfg(feature = "cortex-flash")]
pub fn execute_cortex_plan(
    session: &mut probex_core::Session,
    plan: &FlashPlan,
    segments: &[Vec<u8>],
    cancel: &std::sync::atomic::AtomicBool,
    mut report: impl FnMut(probex_cortex::Progress),
) -> Result<(), String> {
    use probex_cortex::image::Segment;
    use probex_cortex::programmer::{self, ArmLink, DfpInputs, Progress, Settings};
    use probex_cortex::types::{Bank, DfpFlashRegion, Range};
    use probex_proto::CortexFlashLink;

    if cancel.load(std::sync::atomic::Ordering::Acquire) {
        return Err("flash cancelled before Cortex-M execution".into());
    }
    let settings = match plan {
        FlashPlan::CortexRegions { settings, .. }
        | FlashPlan::CortexFlm { settings, .. }
        | FlashPlan::CortexLoader { settings, .. }
        | FlashPlan::CortexDfpSequence { settings, .. }
        | FlashPlan::CortexSequence { settings, .. } => settings,
        _ => return Err("not a Cortex-M FlashPlan".into()),
    };
    if plan.segments().len() != segments.len()
        || plan
            .segments()
            .iter()
            .zip(segments)
            .any(|(meta, bytes)| meta.length != bytes.len() as u64)
    {
        return Err("Cortex-M payload lengths do not match the Flash plan".into());
    }
    let check_cancel = || {
        if cancel.load(std::sync::atomic::Ordering::Acquire) {
            Err("Cortex-M programming cancelled".to_owned())
        } else {
            Ok(())
        }
    };
    let image: Vec<Segment> = plan
        .segments()
        .iter()
        .zip(segments)
        .map(|(segment, bytes)| {
            let start = u32::try_from(segment.address)
                .map_err(|_| "Cortex-M segment address exceeds u32".to_string())?;
            let size = u32::try_from(bytes.len())
                .map_err(|_| "Cortex-M segment size exceeds u32".to_string())?;
            Ok(Segment {
                region: Range::new(start, size)?,
                bytes: bytes.clone(),
            })
        })
        .collect::<Result<_, String>>()?;
    let link = match settings.link {
        CortexFlashLink::Swd => ArmLink::Swd,
        CortexFlashLink::Jtag => ArmLink::Jtag {
            bypass_ir_bits: settings.bypass_ir_bits,
        },
    };
    let runtime_settings = Settings {
        security_state: None,
        debugger: String::new(),
        core: String::new(),
        clock_hz: settings.clock_hz,
        link,
        cpu_hz: settings.cpu_hz,
        ap: settings.ap,
        ram: settings.ram.and_then(|range| {
            Some(Range {
                start: u32::try_from(range.start).ok()?,
                size: u32::try_from(range.len()).ok()?,
            })
        }),
        stack_bytes: settings.stack_bytes,
        script: None,
        dfp_inputs: DfpInputs::default(),
    };
    report(Progress::Stage("Validate", 0, 1));
    match plan {
        FlashPlan::CortexRegions {
            bindings,
            core,
            device,
            security_state,
            script_source,
            algorithms,
            ..
        } => {
            use programmer::{batch, CortexSecurityState};
            let bindings: Vec<batch::Binding> = serde_json::from_value(bindings.clone())
                .map_err(|e| format!("Invalid Flash regions: {e}"))?;
            let mut config = runtime_settings;
            config.core = core.clone();
            config.security_state = security_state
                .as_deref()
                .map(|label| {
                    [
                        CortexSecurityState::Disabled,
                        CortexSecurityState::Secure,
                        CortexSecurityState::NonSecure,
                    ]
                    .into_iter()
                    .find(|s| s.label() == label)
                    .ok_or("Unknown Cortex-M security state")
                })
                .transpose()?;
            config.script = script_source
                .as_deref()
                .map(probex_cortex::Script::parse)
                .transpose()?;
            config.dfp_inputs.device = device.clone();
            config.dfp_inputs.algorithms = serde_json::from_value(algorithms.clone())
                .map_err(|e| format!("Invalid DFP algorithms: {e}"))?;
            batch::prepare(&bindings, &image, &[], &config)?.program(
                Box::new(session),
                report,
                check_cancel,
            )
        }
        FlashPlan::CortexFlm {
            flm_bytes, bank, ..
        } => {
            let loader = probex_cortex::flm::Loader::parse(flm_bytes)?;
            let bank: Bank = serde_json::from_value(bank.clone())
                .map_err(|error| format!("invalid Cortex-M bank metadata: {error}"))?;
            programmer::program_with_cancel(
                Box::new(session),
                &loader,
                &bank,
                &image,
                runtime_settings,
                report,
                check_cancel,
            )
        }
        FlashPlan::CortexLoader { loader, bank, .. } => {
            let loader: probex_cortex::flm::Loader = serde_json::from_value(loader.clone())
                .map_err(|error| format!("invalid Cortex-M loader metadata: {error}"))?;
            let bank: Bank = serde_json::from_value(bank.clone())
                .map_err(|error| format!("invalid Cortex-M bank metadata: {error}"))?;
            programmer::program_with_cancel(
                Box::new(session),
                &loader,
                &bank,
                &image,
                runtime_settings,
                report,
                check_cancel,
            )
        }
        FlashPlan::CortexDfpSequence {
            script_source,
            dfp_flash,
            algorithms,
            ..
        } => {
            let flash: DfpFlashRegion = serde_json::from_value(dfp_flash.clone())
                .map_err(|error| format!("invalid DFP flash metadata: {error}"))?;
            let script = probex_cortex::Script::parse(script_source)?;
            let mut runtime_settings = runtime_settings;
            runtime_settings.script = Some(script);
            runtime_settings.dfp_inputs.algorithms = algorithms
                .iter()
                .map(|(name, bytes)| {
                    probex_cortex::flm::Loader::parse(bytes).map(|loader| (name.clone(), loader))
                })
                .collect::<Result<_, _>>()?;
            programmer::program_sequence_with_cancel(
                Box::new(session),
                &flash,
                &image,
                runtime_settings,
                report,
                check_cancel,
            )
        }
        FlashPlan::CortexSequence {
            script_source,
            dfp_flash,
            algorithms,
            ..
        } => {
            let flash: DfpFlashRegion = serde_json::from_value(dfp_flash.clone())
                .map_err(|error| format!("invalid DFP flash metadata: {error}"))?;
            let script = probex_cortex::Script::parse(script_source)?;
            let mut runtime_settings = runtime_settings;
            runtime_settings.script = Some(script);
            runtime_settings.dfp_inputs.algorithms = algorithms
                .iter()
                .map(|(name, loader)| {
                    serde_json::from_value::<probex_cortex::flm::Loader>(loader.clone())
                        .map(|loader| (name.clone(), loader))
                        .map_err(|error| format!("invalid DFP loader metadata: {error}"))
                })
                .collect::<Result<_, _>>()?;
            programmer::program_sequence_with_cancel(
                Box::new(session),
                &flash,
                &image,
                runtime_settings,
                report,
                check_cancel,
            )
        }
        _ => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{FlashSegment, LeaseKind};

    fn plan(total: u64) -> FlashPlan {
        FlashPlan::RiscvXpi {
            manifest: "test".into(),
            segments: vec![FlashSegment {
                address: 0x8000_0000,
                length: total,
                erase: true,
            }],
        }
    }

    fn sha(bytes: &[u8]) -> String {
        hex(&Sha256::digest(bytes))
    }

    #[test]
    fn uploads_over_sixteen_mib_in_four_mib_chunks_and_commits() {
        let owner = ClientId(1);
        let total = 17 * 1024 * 1024usize;
        let image = vec![0x5a; total];
        let mut manager = FlashTransactionManager::default();
        let receipt = manager
            .begin(
                owner,
                SessionId(7),
                ProbeKey::Serial("PXOB-TEST".into()),
                plan(total as u64),
                total as u64,
                sha(&image),
            )
            .unwrap();
        for (index, chunk) in image.chunks(MAX_FLASH_CHUNK_BYTES).enumerate() {
            manager
                .upload(
                    owner,
                    receipt.tx_id,
                    0,
                    (index * MAX_FLASH_CHUNK_BYTES) as u64,
                    chunk,
                )
                .unwrap();
        }
        let committed = manager.commit(owner, receipt.tx_id).unwrap();
        assert_eq!(committed.segments[0], image);
    }

    #[test]
    fn upload_cancel_never_creates_a_committed_transaction() {
        let owner = ClientId(1);
        let image = vec![1, 2, 3, 4];
        let mut manager = FlashTransactionManager::default();
        let receipt = manager
            .begin(
                owner,
                SessionId(7),
                ProbeKey::Serial("PXOB-TEST".into()),
                plan(4),
                4,
                sha(&image),
            )
            .unwrap();
        manager.upload(owner, receipt.tx_id, 0, 0, &image).unwrap();
        assert_eq!(manager.cancel(owner, receipt.tx_id).unwrap(), 4);
        assert!(manager.commit(owner, receipt.tx_id).is_err());
    }

    #[test]
    fn oversize_and_hash_mismatch_are_rejected() {
        let owner = ClientId(1);
        let mut manager = FlashTransactionManager::new(8);
        assert!(manager
            .begin(
                owner,
                SessionId(7),
                ProbeKey::Topology {
                    vid: 1,
                    bus: "1".into(),
                    port_path: vec![1],
                },
                plan(9),
                9,
                "00".repeat(32),
            )
            .is_err());
        let image = b"test";
        let receipt = manager
            .begin(
                owner,
                SessionId(7),
                ProbeKey::Serial("PXOB-TEST".into()),
                plan(4),
                4,
                "00".repeat(32),
            )
            .unwrap();
        manager.upload(owner, receipt.tx_id, 0, 0, image).unwrap();
        assert!(manager.commit(owner, receipt.tx_id).is_err());
    }

    #[test]
    fn another_client_cannot_upload_or_commit() {
        let owner = ClientId(1);
        let mut manager = FlashTransactionManager::default();
        let receipt = manager
            .begin(
                owner,
                SessionId(7),
                ProbeKey::Serial("PXOB-TEST".into()),
                plan(1),
                1,
                "00".repeat(32),
            )
            .unwrap();
        assert!(matches!(
            manager.upload(ClientId(2), receipt.tx_id, 0, 0, &[0]),
            Err(DaemonError::PermissionDenied { .. })
        ));
        assert!(matches!(
            manager.commit(ClientId(2), receipt.tx_id),
            Err(DaemonError::PermissionDenied { .. })
        ));
        let _ = LeaseKind::Agent;
    }
}
