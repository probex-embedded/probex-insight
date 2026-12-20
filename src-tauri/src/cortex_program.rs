// SPDX-License-Identifier: BSD-3-Clause
//! Shared by the native Tauri command and the WebUSB Wasm worker.
use crate::cortex_bridge::{ArmExchange, CortexWireBridge};
use crate::cortex_core::{core_profile, CortexCoreProfile, FeatureSupport};
use probex_cortex::catalog::Catalog;
use probex_cortex::profile::Profile;
use probex_cortex::programmer::{batch, ArmLink, CortexSecurityState, Progress};
use probex_cortex::{Range, Segment};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BankSelection {
    name: String,
    start: u32,
}

#[derive(Deserialize)]
pub struct CortexSegmentInput {
    address: u32,
    data: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexProgramRequest {
    pub(crate) session_id: u32,
    device_name: String,
    vendor: Option<String>,
    core: Option<String>,
    processor: Option<String>,
    clock_hz: u32,
    cpu_hz: Option<u32>,
    ap: Option<u8>,
    link: Option<String>,
    bypass_ir_bits: Option<u8>,
    pub(crate) pack_id: Option<String>,
    flash_bank: Option<BankSelection>,
    pack_bank: Option<BankSelection>,
    #[serde(default)]
    auto_flash: bool,
    security_state: Option<String>,
    #[serde(rename = "swdTargetSel", alias = "swdTargetsel")]
    pub(crate) swd_targetsel: Option<u32>,
    pub(crate) query_timeout_ms: Option<u64>,
    image_path: Option<String>,
    support_path: Option<String>,
    ram_start: Option<u32>,
    ram_size: Option<u32>,
    stack_bytes: Option<u32>,
    segments: Vec<CortexSegmentInput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogDevice {
    vendor: String,
    family: String,
    name: String,
    core: String,
    processor: Option<String>,
    jtag_debug: Option<bool>,
    banks: Vec<CortexCatalogBank>,
    has_script: bool,
    has_dfp_flash: bool,
    flash_regions: Vec<CortexCatalogRange>,
    ram_regions: Vec<CortexCatalogRange>,
    ap: u8,
    core_profile: CortexCoreProfile,
    support_level: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pack_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogBank {
    name: String,
    start: u32,
    size: Option<u32>,
    default: bool,
    auto_select: bool,
    physical_start: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    board_profile: Option<String>,
    security_states: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    jtag_bypass_ir_bits: Option<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogRange {
    start: u32,
    size: u32,
}

pub(crate) fn bundled_targets(catalog: &Catalog) -> Vec<CortexCatalogDevice> {
    catalog_devices_response(catalog, "", usize::MAX, None, true)
}

pub(crate) fn catalog_devices_response(
    catalog: &Catalog,
    query: &str,
    limit: usize,
    pack_id: Option<String>,
    programmable_only: bool,
) -> Vec<CortexCatalogDevice> {
    let needle = query.trim().to_ascii_lowercase();
    catalog
        .devices
        .iter()
        .filter(|device| !programmable_only || !device.banks.is_empty())
        .filter(|device| {
            needle.is_empty()
                || device.name.to_ascii_lowercase().contains(&needle)
                || device.family.to_ascii_lowercase().contains(&needle)
                || device.vendor.to_ascii_lowercase().contains(&needle)
        })
        .take(limit)
        .map(|device| CortexCatalogDevice {
            vendor: device.vendor.clone(),
            family: device.family.clone(),
            name: device.name.clone(),
            core: device.core.clone(),
            processor: device.processor.clone(),
            jtag_debug: if programmable_only {
                Some(device.supports_jtag_debug())
            } else {
                device.jtag_debug
            },
            banks: device
                .banks
                .iter()
                .map(|bank| CortexCatalogBank {
                    name: bank.name.clone(),
                    start: bank.start,
                    size: bank.size,
                    default: bank.default,
                    // PSoC 6 has a second IOSS TAP in the JTAG chain.
                    jtag_bypass_ir_bits: bank.is_psoc6().then_some(18),
                    auto_select: device.auto_bank(bank),
                    physical_start: device.physical_start(bank.start),
                    board_profile: bank.board_profile.clone(),
                    security_states: [
                        ("disabled", CortexSecurityState::Disabled),
                        ("secure", CortexSecurityState::Secure),
                        ("non-secure", CortexSecurityState::NonSecure),
                    ]
                    .into_iter()
                    .filter_map(|(label, state)| {
                        (validate_security_state(
                            &device.name,
                            &device.core,
                            Some(device.ap),
                            Some(label),
                        )
                        .is_ok()
                            && probex_cortex::programmer::flash_ownership_matches(
                                bank.ownership,
                                Some(state),
                                Some(&device.core),
                            ))
                        .then_some(label)
                    })
                    .collect(),
                })
                .collect(),
            flash_regions: device
                .flash_regions
                .iter()
                .map(|r| CortexCatalogRange {
                    start: r.start,
                    size: r.size,
                })
                .collect(),
            ram_regions: device
                .ram_regions
                .iter()
                .map(|range| CortexCatalogRange {
                    start: range.start,
                    size: range.size,
                })
                .collect(),
            has_script: device.script.is_some(),
            has_dfp_flash: !device.dfp_flash.is_empty(),
            ap: device.ap,
            core_profile: core_profile(&device.core),
            support_level: if pack_id.is_some() {
                "catalog"
            } else {
                "model"
            },
            pack_id: pack_id.clone(),
        })
        .collect()
}

/// Search the vendored catalog without transferring all 23k records over IPC.
pub(crate) fn validate_security_state(
    device: &str,
    core: &str,
    ap: Option<u8>,
    security_state: Option<&str>,
) -> Result<(), String> {
    match core_profile(core).trust_zone {
        FeatureSupport::Optional => {
            if !matches!(security_state, Some("disabled" | "secure" | "non-secure")) {
                return Err(format!(
                    "{device} supports optional TrustZone; select disabled, secure or non-secure before programming"
                ));
            }
            if matches!(security_state, Some("secure" | "non-secure")) && ap.is_none() {
                return Err(
                    "Secure and non-secure programming require an explicit AP selection".into(),
                );
            }
        }
        FeatureSupport::No => {
            if !matches!(security_state, Some("disabled") | None) {
                return Err(format!("{device} has no TrustZone security state"));
            }
        }
        _ => {
            return Err(format!(
                "TrustZone support for {core} is unknown; refusing to select a security state"
            ))
        }
    }
    Ok(())
}

pub(crate) fn run_program(
    request: CortexProgramRequest,
    pack_path: Option<&Path>,
    exchange: impl ArmExchange,
    report: impl FnMut(Progress),
    cancelled: impl Fn() -> bool,
) -> Result<(), String> {
    if request.segments.is_empty() {
        return Err("The image contains no Flash segments".into());
    }
    if request.pack_id.is_some() != pack_path.is_some() {
        return Err("DFP pack is unavailable".into());
    }
    let profile = match pack_path {
        Some(path) => Profile::load_with_ap(
            &request.device_name,
            request.vendor.as_deref(),
            request.processor.as_deref(),
            request.ap,
            Some(path),
        )?,
        None => {
            if request.support_path.is_some() || request.image_path.is_some() {
                return Err("Built-in algorithms do not accept external script files".into());
            }
            Profile::bundled_flash(
                &request.device_name,
                request.vendor.as_deref().ok_or("Missing vendor")?,
                request.core.as_deref().ok_or("Missing core")?,
                request.processor.as_deref(),
                request.ap.ok_or("Missing AP")?,
            )?
        }
    };
    let device = profile.device();
    if let Some(core) = request.core.as_deref() {
        if !device.core.eq_ignore_ascii_case(core) {
            return Err(format!(
                "{} is a {}, not a {core}",
                device.name, device.core
            ));
        }
    }
    validate_security_state(
        &device.name,
        &device.core,
        request.ap,
        request.security_state.as_deref(),
    )?;

    let mut segments = Vec::with_capacity(request.segments.len());
    for input in request.segments {
        let length =
            u32::try_from(input.data.len()).map_err(|_| "Program segment exceeds 4 GiB")?;
        segments.push(Segment {
            region: Range::new(input.address, length)?,
            bytes: input.data,
        });
    }
    segments.sort_by_key(|segment| segment.region.start);

    if segments
        .windows(2)
        .any(|s| s[0].region.end() > u64::from(s[1].region.start))
    {
        return Err("Overlapping Cortex-M image segments".into());
    }

    let link = match request
        .link
        .as_deref()
        .unwrap_or("swd")
        .to_ascii_lowercase()
        .as_str()
    {
        "swd" => ArmLink::Swd,
        "jtag" => ArmLink::Jtag {
            bypass_ir_bits: request.bypass_ir_bits.unwrap_or(0),
        },
        other => return Err(format!("Unsupported Cortex link {other}; use swd or jtag")),
    };
    let mut settings = profile.settings(
        "ProbeX".to_owned(),
        request.clock_hz,
        link,
        request.ap,
        None,
    )?;
    settings.security_state = match request.security_state.as_deref() {
        Some("disabled") => Some(CortexSecurityState::Disabled),
        Some("secure") => Some(CortexSecurityState::Secure),
        Some("non-secure") => Some(CortexSecurityState::NonSecure),
        _ => None,
    };
    if let Some(targetsel) = request.swd_targetsel {
        if targetsel & 1 == 0 || targetsel == u32::MAX {
            return Err("SWD TARGETSEL must have bit 0 set and cannot be 0xffffffff".into());
        }
        settings.dfp_inputs.swd_targets.insert(0, targetsel);
    }
    if let Some(timeout_ms) = request.query_timeout_ms {
        if !(100..=600_000).contains(&timeout_ms) {
            return Err("DFP query timeout must be between 100 ms and 600000 ms".into());
        }
        settings.dfp_inputs.query_timeout = Some(std::time::Duration::from_millis(timeout_ms));
    }
    if let Some(cpu_hz) = request.cpu_hz {
        if cpu_hz == 0 {
            return Err("CPU frequency must be nonzero".into());
        }
        settings.cpu_hz = cpu_hz;
    }
    settings.dfp_inputs.device = device.name.clone();
    if let Some(image) = request.image_path {
        let path = PathBuf::from(image);
        if !path.is_file() {
            return Err(format!("Firmware image is unavailable: {}", path.display()));
        }
        settings.dfp_inputs.image = Some(path);
    }
    if let Some(support) = request.support_path {
        let path = PathBuf::from(support);
        if !path.is_dir() {
            return Err(format!(
                "DFP support directory is unavailable: {}",
                path.display()
            ));
        }
        settings.dfp_inputs.support = Some(path);
    }

    if request.auto_flash && (request.flash_bank.is_some() || request.pack_bank.is_some()) {
        return Err("Choose automatic routing or a single Flash algorithm".into());
    }
    let selected = if pack_path.is_some() {
        if request.flash_bank.is_some() {
            return Err("A built-in bank cannot override an imported pack".into());
        }
        request.pack_bank
    } else {
        if request.pack_bank.is_some() {
            return Err("An imported bank requires a DFP pack".into());
        }
        request.flash_bank
    };
    let bank = match selected {
        Some(selected) => Some(
            device
                .banks
                .iter()
                .find(|b| b.start == selected.start && b.name == selected.name)
                .ok_or(if pack_path.is_some() {
                    "Unknown imported Flash algorithm"
                } else {
                    "Unknown built-in Flash algorithm"
                })?,
        ),
        None if request.auto_flash || pack_path.is_some() => None,
        None if device.banks.len() == 1 && device.auto_bank(&device.banks[0]) => {
            Some(&device.banks[0])
        }
        None => return Err("Choose a built-in Flash algorithm for this board".into()),
    };
    let mut bindings = profile.bindings(
        &mut settings,
        bank.map(|b| b.start),
        bank.map(|b| b.name.as_str()),
        Some(&segments),
    )?;
    match (request.ram_start, request.ram_size) {
        (Some(start), Some(size)) => {
            for binding in &mut bindings {
                binding.ram = Some(Range::new(start, size)?);
            }
        }
        (None, None) => {}
        _ => return Err("Both RAM start and RAM size are required for a manual work area".into()),
    }
    if let Some(stack) = request.stack_bytes {
        if stack == 0 {
            return Err("Stack size must be nonzero".into());
        }
        for binding in &mut bindings {
            binding.stack_bytes = stack;
        }
    }
    let bridge = CortexWireBridge::new(exchange);
    let check_cancel = || {
        if cancelled() {
            Err("Programming cancelled by user".to_string())
        } else {
            Ok(())
        }
    };
    batch::prepare(&bindings, &segments, &[], &settings)?.program(
        Box::new(bridge),
        report,
        check_cancel,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_cortex::programmer::ArmLink;
    use std::collections::HashSet;

    #[test]
    fn available_automatic_bank_pairs_pass_the_real_planner() {
        let mut pairs = 0;
        let mut failed = Vec::new();
        for target in bundled_targets(&Catalog::bundled_shared()) {
            for (label, state) in [
                ("disabled", CortexSecurityState::Disabled),
                ("secure", CortexSecurityState::Secure),
                ("non-secure", CortexSecurityState::NonSecure),
            ] {
                let mut banks: Vec<_> = target
                    .banks
                    .iter()
                    .filter(|b| {
                        b.auto_select
                            && b.jtag_bypass_ir_bits.is_none()
                            && b.security_states.contains(&label)
                    })
                    .collect();
                banks.sort_by_key(|b| b.start);
                if banks.len() < 2
                    || banks.windows(2).any(|w| {
                        u64::from(w[0].start) + u64::from(w[0].size.unwrap())
                            > u64::from(w[1].start)
                    })
                {
                    continue;
                }
                let profile = Profile::bundled_flash(
                    &target.name,
                    &target.vendor,
                    &target.core,
                    target.processor.as_deref(),
                    target.ap,
                )
                .unwrap();
                let mut settings = profile
                    .settings("probe".into(), 1_000_000, ArmLink::Swd, None, None)
                    .unwrap();
                settings.security_state = Some(state);
                for (i, &a) in banks.iter().enumerate() {
                    for &b in &banks[i + 1..] {
                        let phys = |bank: &CortexCatalogBank| {
                            Range::new(bank.physical_start, bank.size.unwrap()).unwrap()
                        };
                        if phys(a).overlaps(phys(b)) {
                            continue;
                        }
                        pairs += 1;
                        let image = [a, b].map(|bank| Segment {
                            region: Range::new(bank.start, 4).unwrap(),
                            bytes: vec![1, 2, 3, 4],
                        });
                        let result = profile
                            .bindings(&mut settings, None, None, Some(&image))
                            .and_then(|bindings| {
                                batch::prepare(&bindings, &image, &[], &settings).map(|_| ())
                            });
                        if let Err(error) = result {
                            failed.push(format!(
                                "{} AP{} {label}: {} + {}: {error}",
                                target.name, target.ap, a.name, b.name
                            ));
                        }
                    }
                }
            }
        }
        eprintln!("Checked {pairs} automatic Flash bank pairs");
        assert!(pairs > 0);
        assert!(
            failed.is_empty(),
            "{} failed: {:?}",
            failed.len(),
            &failed[..failed.len().min(10)]
        );
    }

    #[test]
    fn stm32g5_routes_one_view_with_matching_work_ram() {
        for (part, ram_size) in [("STM32G534C8T3", 0xf000), ("STM32G553CB", 0x1c000)] {
            let profile =
                Profile::bundled_flash(part, "STMicroelectronics", "Cortex-M33", None, 1).unwrap();
            let mut settings = profile
                .settings("probe".into(), 1_000_000, ArmLink::Swd, None, None)
                .unwrap();
            for (state, flash, ram) in [
                (CortexSecurityState::Disabled, 0x0800_0000, 0x2000_0000),
                (CortexSecurityState::NonSecure, 0x0800_0000, 0x2000_0000),
                (CortexSecurityState::Secure, 0x0c00_0000, 0x3000_0000),
            ] {
                settings.security_state = Some(state);
                let mut bindings = profile.bindings(&mut settings, None, None, None).unwrap();
                assert_eq!(bindings.len(), 1);
                let binding = &bindings[0];
                assert_eq!(binding.physical_start, 0x0800_0000);
                assert_eq!(binding.region().unwrap().window.start, u64::from(flash));
                assert_eq!(binding.ram, Some(Range::new(ram, ram_size).unwrap()));
                let image = [Segment {
                    region: Range::new(flash, 4).unwrap(),
                    bytes: vec![1, 2, 3, 4],
                }];
                batch::prepare(&bindings, &image, &[], &settings).unwrap();
                settings.security_state = None;
                assert!(batch::prepare(&bindings, &image, &[], &settings).is_err());
                settings.security_state = Some(state);
                bindings[0].ram = Some(Range::new(ram ^ 0x1000_0000, ram_size).unwrap());
                assert!(batch::prepare(&bindings, &image, &[], &settings).is_err());
            }
        }
    }

    #[test]
    fn every_bundled_target_resolves_and_plans_a_flash_write() {
        let targets = bundled_targets(&Catalog::bundled_shared());
        assert_eq!(targets.len(), 6814);
        let mut seen = HashSet::new();
        let mut failed = Vec::new();
        for target in &targets {
            assert!(target.pack_id.is_none() && !target.banks.is_empty());
            assert!(seen.insert((
                &target.vendor,
                &target.name,
                &target.core,
                &target.processor,
                target.ap
            )));
            let profile = Profile::bundled_flash(
                &target.name,
                &target.vendor,
                &target.core,
                target.processor.as_deref(),
                target.ap,
            )
            .unwrap();
            let mut settings = profile
                .settings("probe".into(), 1_000_000, ArmLink::Swd, None, None)
                .unwrap();
            assert_eq!(settings.script.is_some(), target.has_script);
            let mut banks = HashSet::new();
            for bank in &target.banks {
                assert!(banks.insert((&bank.name, bank.start)));
                assert!(bank.size.unwrap_or_default() >= 4);
                assert!(
                    !bank.security_states.is_empty(),
                    "{} {}",
                    target.name,
                    bank.name
                );
                for &state in &bank.security_states {
                    validate_security_state(
                        &target.name,
                        &target.core,
                        Some(target.ap),
                        Some(state),
                    )
                    .unwrap();
                    settings.security_state = Some(match state {
                        "secure" => CortexSecurityState::Secure,
                        "non-secure" => CortexSecurityState::NonSecure,
                        "disabled" => CortexSecurityState::Disabled,
                        _ => unreachable!(),
                    });
                    let mut links = vec![("SWD", ArmLink::Swd)];
                    if target.jtag_debug == Some(true) {
                        links.push((
                            "JTAG",
                            ArmLink::Jtag {
                                bypass_ir_bits: bank.jtag_bypass_ir_bits.unwrap_or_default(),
                            },
                        ));
                    }
                    for (name, link) in links {
                        settings.link = link;
                        let sample = Segment {
                            region: Range::new(bank.start, 4).unwrap(),
                            bytes: vec![1, 2, 3, 4],
                        };
                        let result = profile
                            .bindings(
                                &mut settings,
                                Some(bank.start),
                                Some(&bank.name),
                                Some(std::slice::from_ref(&sample)),
                            )
                            .and_then(|bindings| {
                                batch::prepare(&bindings, &[sample], &[], &settings).map(|_| ())
                            });
                        if let Err(error) = result {
                            failed.push(format!(
                                "{} AP{} {} {state} {name}: {error}",
                                target.name, target.ap, bank.name
                            ));
                        }
                    }
                }
            }
        }
        assert!(
            failed.is_empty(),
            "{} failures: {:?}",
            failed.len(),
            &failed[..failed.len().min(10)]
        );
    }
}
