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
struct DebugCore {
    core_profile: CortexCoreProfile,
    core: String,
    processor: Option<String>,
    ap: u8,
    has_script: bool,
    can_skip_script_on_passive_attach: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogDevice {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    debug_cores: Vec<DebugCore>,
    vendor: String,
    family: String,
    name: String,
    core: String,
    processor: Option<String>,
    jtag_debug: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    jtag_bypass_ir_bits: Option<u8>,
    banks: Vec<CortexCatalogBank>,
    has_script: bool,
    can_skip_script_on_passive_attach: bool,
    has_swo_sequence: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    swo_clock_input: Option<&'static str>,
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
struct BoardBinding {
    name: &'static str,
    part: &'static str,
    aliases: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCatalogBank {
    #[serde(skip_serializing_if = "Option::is_none")]
    debug_patch: Option<crate::cortex_patch::DebugBinding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    flashloader: Option<Result<crate::cortex_flash::Generic, String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    boards: Vec<BoardBinding>,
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

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn bundled_model(catalog: &Catalog, name: &str) -> Vec<CortexCatalogDevice> {
    let mut rows = catalog_devices_response(catalog, name, usize::MAX, None, true);
    rows.retain(|row| row.name == name);
    rows
}

// Batch 09 qualifies exactly one internal main bank per device. Resolve the
// work area just as the programmer does before advertising the entire family.
fn usable_main_flash(catalog: &Catalog, device: &probex_cortex::catalog::Device) -> bool {
    use probex_cortex::programmer::{default_stack, flash_ownership_matches, Layout};
    let [bank] = device.banks.as_slice() else {
        return false;
    };
    let Some(ram) = bank.ram else { return false };
    bank.default
        && bank.start == 0x0800_0000
        && bank.setup.is_none()
        && device.ram_regions.contains(&ram)
        && flash_ownership_matches(
            bank.ownership,
            Some(CortexSecurityState::Disabled),
            Some(&device.core),
        )
        && catalog.loader(bank).is_ok_and(|loader| {
            loader.flash.start == bank.start
                && Some(loader.flash.size) == bank.size
                && device.flash_regions.contains(&loader.flash)
                && Layout::new(&loader, ram, default_stack(&loader, Some(ram))).is_ok()
        })
}

const LIFECYCLE_HOOKS: [&str; 18] = [
    "DfpConfigureLink",
    "InitEMU",
    "ConfigTargetSettings",
    "DfpDebugPortSetup",
    "DebugPortSetup",
    "DebugDeviceUnlock",
    "DFP_DebugDeviceUnlock",
    "DebugCoreStart",
    "InitTarget",
    "DfpDebugPortStart",
    "DebugPortStart",
    "SetupTarget",
    "OnDisconnectTarget",
    "BeforeGo",
    "AfterHalt",
    "BeforeResetTarget",
    "AfterResetTarget",
    "ResetTarget",
];

fn flash_only_builtin_script(device: &probex_cortex::catalog::Device) -> bool {
    let Some(Ok(source)) = device.script.as_ref() else {
        return false;
    };
    let Ok(script) = probex_cortex::Script::parse(source) else {
        return false;
    };
    !LIFECYCLE_HOOKS.iter().any(|hook| script.has(hook))
}

// These bundled sequences check the vendor and/or configure debug, trace,
// low-power and freeze registers. An already accessible MEM-AP needs none of
// that for observation. Never run setup or disconnect hooks on this path.
// tests/test_dfp_bundle.py pins the reviewed script contents.
fn reviewed_stm32_script(device: &probex_cortex::catalog::Device) -> bool {
    if device.vendor != "STMicroelectronics" || !matches!(device.script, Some(Ok(_))) {
        return false;
    }
    let Some(path) = device
        .script_file
        .as_deref()
        .and_then(|p| p.strip_prefix("scripts/STMicroelectronics/"))
        .and_then(|p| p.strip_suffix(".hpscript"))
    else {
        return false;
    };
    let profile = (device.core.as_str(), device.processor.as_deref(), device.ap);
    if path == "common/coresight-vendor-check" {
        return matches!(
            (device.family.get(..7), profile),
            (Some("STM32U3"), ("Cortex-M33", None, 0))
                | (Some("STM32WB"), ("Cortex-M4", None, 0))
                | (Some("STM32WL"), ("Cortex-M4", None | Some("CM4"), 0))
                | (Some("STM32WL"), ("Cortex-M0+", Some("CM0P"), 0))
        );
    }
    let Some((model, entry)) = path.split_once('/') else {
        return false;
    };
    if model.get(..7) != device.family.get(..7) || entry != profile.1.unwrap_or(profile.0) {
        return false;
    }
    matches!(
        (model, profile),
        ("STM32F030C6" | "STM32F031C4", ("Cortex-M0", None, 0))
            | (
                "STM32C011D6YxTR"
                    | "STM32G030C6Tx"
                    | "STM32G031C4Tx"
                    | "STM32L010C6Tx"
                    | "STM32L011D3Px"
                    | "STM32U031C6Tx",
                ("Cortex-M0+", None, 0)
            )
            | (
                "STM32F205RB" | "STM32L100C6" | "STM32L151C6",
                ("Cortex-M3", None, 0)
            )
            | (
                "STM32F301C6"
                    | "STM32F302C6"
                    | "STM32F302VB"
                    | "STM32F303C6"
                    | "STM32F303VB"
                    | "STM32F334C4"
                    | "STM32F373C8"
                    | "STM32F373V8"
                    | "STM32F401CB"
                    | "STM32F405OE"
                    | "STM32F410C8"
                    | "STM32F412CE"
                    | "STM32G411C6Tx"
                    | "STM32G414CBTx"
                    | "STM32L412C8Tx"
                    | "STM32L471QEIx"
                    | "STM32L475RCTx"
                    | "STM32L4P5AEIx",
                ("Cortex-M4", None, 0)
            )
            | (
                "STM32F722IC"
                    | "STM32F745IE"
                    | "STM32F765BG"
                    | "STM32H723VEHx"
                    | "STM32H742AGIx"
                    | "STM32H7A3AGIxQ",
                ("Cortex-M7", None, 0)
            )
            | (
                "STM32H745BGTx",
                ("Cortex-M7", Some("CM7"), 0) | ("Cortex-M4", Some("CM4"), 3)
            )
            | ("STM32H7R3A8Ix", ("Cortex-M7", None, 1))
            | (
                "STM32H503CBTx" | "STM32H523CCTx" | "STM32H543CETx",
                ("Cortex-M33", None, 1)
            )
            | ("STM32L552CCTx" | "STM32U535CBTx", ("Cortex-M33", None, 0))
            | ("STM32N645A0HxQ", ("Cortex-M55", None, 1))
    )
}

fn permits_passive_attach(device: &probex_cortex::catalog::Device) -> bool {
    reviewed_stm32_script(device) || flash_only_builtin_script(device)
}

pub(crate) fn catalog_devices_response(
    catalog: &Catalog,
    query: &str,
    limit: usize,
    pack_id: Option<String>,
    programmable_only: bool,
) -> Vec<CortexCatalogDevice> {
    let needle = query.trim().to_ascii_lowercase();
    // Use the reviewed board bindings for every vendor. Device, programming
    // core and loader checks below still apply to each individual bank.
    let mut boards = std::collections::BTreeMap::<_, Vec<_>>::new();
    if programmable_only && pack_id.is_none() {
        for board in probex_cortex::development_boards::supported() {
            boards.entry(board.vendor).or_default().push(board);
        }
    }
    // Index independently of the Flash and search filters. Only advertise
    // additional APs when their processor identity is unambiguous.
    let mut cores =
        std::collections::BTreeMap::<_, std::collections::BTreeMap<_, Option<_>>>::new();
    // A partial AT32 family can leave closely named boards selectable with
    // the wrong density. Check the whole family before search and pagination.
    let mut hidden = std::collections::BTreeSet::new();
    for d in &catalog.devices {
        if programmable_only
            && pack_id.is_none()
            && d.vendor == "ArteryTek"
            && !usable_main_flash(catalog, d)
        {
            hidden.insert((&d.vendor, &d.family));
        }
        if d.core.starts_with("Cortex-M")
            && (!d.banks.is_empty() || matches!(d.script, Some(Ok(_))))
        {
            let group = cores.entry((&d.vendor, &d.name)).or_default();
            let mut add = |ap| {
                group
                    .entry(ap)
                    .and_modify(|slot| *slot = None)
                    .or_insert(Some(d));
            };
            add(d.ap);
            if matches!(d.apv2, Some(probex_cortex::apv2::Mapping::Board)) {
                for ap in 0..=u8::MAX {
                    if ap != d.ap && matches!(d.debug_route(ap), Ok(Some(_))) {
                        add(ap);
                    }
                }
            }
        }
    }
    let mut swo = probex_cortex::swo::Availability::default();
    catalog
        .devices
        .iter()
        .filter(|device| !programmable_only || !device.banks.is_empty())
        .filter(|d| !hidden.contains(&(&d.vendor, &d.family)))
        .filter(|device| {
            needle.is_empty()
                || device.name.to_ascii_lowercase().contains(&needle)
                || device.family.to_ascii_lowercase().contains(&needle)
                || device.vendor.to_ascii_lowercase().contains(&needle)
        })
        .map(|device| CortexCatalogDevice {
            debug_cores: cores
                .get(&(&device.vendor, &device.name))
                .into_iter()
                .flat_map(|group| group.iter().filter_map(|(&ap, d)| d.map(|d| (ap, d))))
                .filter(|(ap, _)| *ap != device.ap)
                .map(|(ap, d)| DebugCore {
                    core_profile: core_profile(&d.core),
                    core: d.core.clone(),
                    processor: d.processor.clone(),
                    ap,
                    has_script: d.script.is_some(),
                    can_skip_script_on_passive_attach: pack_id.is_none()
                        && permits_passive_attach(d),
                })
                .collect(),
            vendor: device.vendor.clone(),
            family: device.family.clone(),
            name: device.name.clone(),
            core: device.core.clone(),
            processor: device.processor.clone(),
            jtag_debug: device.jtag_capability(),
            jtag_bypass_ir_bits: device.jtag_bypass_ir_bits(),
            banks: device
                .banks
                .iter()
                .filter(|bank| {
                    !programmable_only
                        || (bank.size.is_some_and(|size| size > 0) && catalog.loader(bank).is_ok())
                })
                .map(|bank| CortexCatalogBank {
                    flashloader: pack_id
                        .is_none()
                        .then(|| crate::cortex_patch::download_binding(catalog, device, bank)),
                    debug_patch: if pack_id.is_none() {
                        crate::cortex_patch::descriptor(catalog, device, bank)
                    } else {
                        None
                    },
                    boards: boards
                        .get(device.vendor.as_str())
                        .into_iter()
                        .flatten()
                        .filter(|board| {
                            // The built-in PSoC 6 loader uses CM0+ even when the session targets CM4.
                            board.matches(device)
                                && (board.programs_on(device) || bank.is_psoc6())
                                && board.allows(bank)
                        })
                        .map(|board| BoardBinding {
                            name: board.name,
                            part: board.part,
                            aliases: board.aliases,
                        })
                        .collect(),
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
                .filter(|bank| !programmable_only || !bank.security_states.is_empty())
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
            has_swo_sequence: pack_id.is_none() && swo.supports(device),
            swo_clock_input: if pack_id.is_none() && swo.supports(device) {
                probex_cortex::swo::clock_label(device)
            } else {
                None
            },
            can_skip_script_on_passive_attach: pack_id.is_none() && permits_passive_attach(device),
            // flashinfo describes geometry. Only an executable erase/program
            // sequence also qualifies as a DFP programming method.
            has_dfp_flash: !device.dfp_flash.is_empty()
                && device.default_script().is_ok_and(|script| {
                    script.as_ref().is_some_and(|s| {
                        s.has("DfpFlashEraseSetup") || s.has("DfpFlashProgramSetup")
                    }) && probex_cortex::programmer::dfp_flash::check_script(script.as_ref())
                        .is_ok()
                }),
            ap: device.ap,
            core_profile: core_profile(&device.core),
            support_level: if pack_id.is_some() {
                "catalog"
            } else {
                "model"
            },
            pack_id: pack_id.clone(),
        })
        .filter(|device| !programmable_only || !device.banks.is_empty())
        .take(limit)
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

pub(crate) fn configure_script_inputs(
    settings: &mut probex_cortex::programmer::Settings,
    swd_targetsel: Option<u32>,
    image_path: Option<PathBuf>,
    support_path: Option<PathBuf>,
) -> Result<(), String> {
    if let Some(targetsel) = swd_targetsel {
        if !matches!(settings.link, ArmLink::Swd) || targetsel & 1 == 0 || targetsel == u32::MAX {
            return Err("SWD TARGETSEL must have bit 0 set and cannot be 0xffffffff".into());
        }
        settings.dfp_inputs.swd_targets.insert(0, targetsel);
    }
    if let Some(path) = image_path {
        if !path.is_file() {
            return Err(format!("Firmware image is unavailable: {}", path.display()));
        }
        settings.dfp_inputs.image = Some(path);
    }
    if let Some(path) = support_path {
        if !path.is_dir() {
            return Err(format!(
                "DFP support directory is unavailable: {}",
                path.display()
            ));
        }
        settings.dfp_inputs.support = Some(path);
    }

    Ok(())
}

// Keep installed packs separate. A selection includes its pack id and must
// never resolve to a same-named part from the built-in catalog.
pub(crate) fn pack_catalog(path: &Path) -> Result<std::sync::Arc<Catalog>, String> {
    let mut store = probex_cortex::pack_store::PackStore::empty();
    store.load_path(path)?;
    Ok(store.catalog)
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
        Some(path) => Profile::from_selection(
            pack_catalog(path)?,
            &request.device_name,
            request.vendor.as_deref(),
            request.core.as_deref(),
            request.processor.as_deref(),
            request.ap,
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
    configure_script_inputs(
        &mut settings,
        request.swd_targetsel,
        request.image_path.map(PathBuf::from),
        request.support_path.map(PathBuf::from),
    )?;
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
    fn bundled_model_matches_full_catalog() {
        let catalog = Catalog::bundled_shared();
        let all = bundled_targets(&catalog);
        for name in ["Pico2-RP2350", "STM32F103ZE", "AT32F437ZMT7"] {
            let expected: Vec<_> = all.iter().filter(|row| row.name == name).collect();
            assert!(!expected.is_empty(), "{name}");
            assert_eq!(
                serde_json::to_value(bundled_model(&catalog, name)).unwrap(),
                serde_json::to_value(expected).unwrap()
            );
        }
        assert!(bundled_model(&catalog, "Pico2-RP").is_empty());
    }

    #[test]
    fn incomplete_at32_family_is_hidden_before_search() {
        let mut catalog = Catalog::bundled();
        catalog.devices.retain(|d| d.vendor == "ArteryTek");
        let family = catalog
            .devices
            .iter()
            .find(|d| d.name == "AT32F437ZMT7")
            .unwrap()
            .family
            .clone();
        let index = catalog
            .devices
            .iter()
            .position(|d| d.family == family && d.name != "AT32F437ZMT7")
            .unwrap();
        let original = catalog.devices[index].banks[0].clone();
        assert_eq!(
            catalog_devices_response(&catalog, "AT32F437ZMT7", 1, None, true).len(),
            1
        );
        for fault in 0..5 {
            let mut bank = original.clone();
            match fault {
                0 => bank.ram = None,
                1 => bank.size = Some(1),
                2 => bank.ownership = probex_cortex::FlashOwnership::Secure,
                3 => bank.default = false,
                _ => {
                    let ram = Range::new(0x2000_0000, 16).unwrap();
                    catalog.devices[index].ram_regions = vec![ram];
                    bank.ram = Some(ram);
                }
            }
            catalog.devices[index].banks = vec![bank];
            assert!(
                catalog_devices_response(&catalog, "AT32F437ZMT7", 1, None, true).is_empty(),
                "fault {fault}"
            );
        }
        catalog.devices[index].banks.clear();
        let visible = bundled_targets(&catalog);
        assert!(visible.iter().all(|d| d.family != family));
        assert!(visible.iter().any(|d| d.name == "AT32F421C8T7"));
    }

    #[test]
    fn boards_require_a_loadable_matching_bank() {
        let mut catalog = Catalog::bundled();
        catalog.devices.retain(|d| d.name == "MIMXRT1062DVL6B");
        assert_eq!(catalog.devices.len(), 1);
        let targets = bundled_targets(&catalog);
        let banks = &targets[0].banks;
        assert_eq!(banks.len(), 2);
        for (board, size) in [("MIMXRT1060-EVKB", 8), ("MIMXRT1060-EVKC", 16)] {
            let bank = banks.iter().find(|b| b.size == Some(size << 20)).unwrap();
            assert_eq!(bank.boards.len(), 1);
            assert_eq!(bank.boards[0].name, board);
        }
        catalog.devices[0].banks[0].size = None;
        assert_eq!(bundled_targets(&catalog)[0].banks.len(), 1);
        catalog.devices[0].banks.clear();
        assert!(bundled_targets(&catalog).is_empty());

        // A well-formed range alone must not make a broken loader visible.
        let mut catalog = Catalog::bundled();
        catalog.devices.retain(|d| d.name == "STM32F103ZE");
        let bank = &mut catalog.devices[0].banks[0];
        bank.size = Some(u32::MAX);
        assert!(catalog.loader(&catalog.devices[0].banks[0]).is_err());
        assert!(bundled_targets(&catalog).is_empty());
    }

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
    fn cortex_catalog_ram_coverage() {
        let catalog = Catalog::bundled_shared();
        let targets = bundled_targets(&catalog);
        for target in &targets {
            assert!(
                !target.ram_regions.is_empty(),
                "No SRAM for {}",
                target.name
            );
        }
        let mut missing = vec![];
        for d in catalog
            .devices
            .iter()
            .filter(|d| d.core.starts_with("Cortex-M"))
        {
            if d.ram_regions.is_empty() {
                missing.push((d.vendor.as_str(), d.name.as_str()));
            }
            for r in &d.ram_regions {
                assert!(
                    Range::new(r.start, r.size).is_ok() && r.end() <= 0xe0000000,
                    "{}",
                    d.name
                );
                assert!(
                    !d.flash_regions.iter().any(|f| f.overlaps(*r)),
                    "RAM aliases Flash on {}",
                    d.name
                );
            }
        }
        // This BLE coprocessor placeholder has no declared RAM or programming path.
        assert!(
            missing.iter().all(|k| *k == ("Holtek", "ARMCM0P")),
            "{missing:?}"
        );
        let find = |name: &str, ap| {
            catalog
                .devices
                .iter()
                .find(|d| d.name == name && d.ap == ap)
                .unwrap()
        };
        let f1 = find("STM32F103ZE", 0);
        assert_eq!(f1.ram_regions, [Range::new(0x20000000, 65536).unwrap()]);
        assert_eq!(f1.banks[0].ram.unwrap().size, 4096);
        assert!(find("MCXL143", 2).ram_regions.iter().any(|r| r.start == 0));
        assert!(find("MCXL143", 0)
            .ram_regions
            .iter()
            .any(|r| r.start == 0x28000000));
        println!("{} selectable, missing {missing:?}", targets.len());
    }

    #[test]
    fn flash_breakpoint_coverage() {
        let targets = bundled_targets(&Catalog::bundled_shared());
        let mut report = String::from("vendor\tdevice\tcore\tpath\tbank or reason\n");
        let mut counts = [0; 3];
        for t in targets {
            let mut route = 2;
            let mut detail = String::new();
            for b in t.banks {
                match b.flashloader.unwrap() {
                    Err(_)
                        if b.debug_patch.is_some()
                            || crate::debug_mcu::nvmc_device(&t.vendor, &t.name) =>
                    {
                        route = 0;
                        detail = b.name;
                        break;
                    }
                    Ok(g) => {
                        assert_eq!(g.device, t.name);
                        assert!(g.size <= b.size.unwrap());
                        crate::cortex_patch::check_download(&g)
                            .unwrap_or_else(|e| panic!("{} {e}", t.name));
                        route = 1;
                        detail = b.name;
                    }
                    Err(reason) if route == 2 => detail = reason,
                    _ => {}
                }
            }
            assert!(!detail.is_empty());
            counts[route] += 1;
            report += &format!(
                "{}\t{}\t{}\t{}\t{}\n",
                t.vendor,
                t.name,
                t.core,
                ["dedicated", "download", "blocked"][route],
                detail
            );
        }
        if let Some(path) = std::env::var_os("PROBEX_GENERIC_AUDIT") {
            std::fs::write(path, report).unwrap();
        }
        println!("{counts:?}");
        assert_eq!(counts, [1110, 6050, 33]);
    }

    #[test]
    fn every_bundled_target_resolves_and_plans_a_flash_write() {
        let targets = bundled_targets(&Catalog::bundled_shared());
        assert_eq!(targets.len(), 7193);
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
            for (core, processor, ap, scripted) in std::iter::once((
                &target.core,
                &target.processor,
                target.ap,
                target.has_script,
            ))
            .chain(
                target
                    .debug_cores
                    .iter()
                    .map(|d| (&d.core, &d.processor, d.ap, d.has_script)),
            ) {
                let debug = crate::cortex_lifecycle::bundled_debug(
                    &target.name,
                    &target.vendor,
                    core,
                    processor.as_deref(),
                    ap,
                )
                .unwrap_or_else(|e| panic!("{} AP{ap}: {e}", target.name));
                assert_eq!(debug.device().default_script().unwrap().is_some(), scripted);
            }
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
                    if target.jtag_debug != Some(false) {
                        links.push((
                            "JTAG",
                            ArmLink::Jtag {
                                bypass_ir_bits: bank
                                    .jtag_bypass_ir_bits
                                    .or(target.jtag_bypass_ir_bits)
                                    .unwrap_or_default(),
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
