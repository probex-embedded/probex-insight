// SPDX-License-Identifier: BSD-3-Clause
//! Shared HPM XPI configuration. Board differences are data, never loader builds.

use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::OnceLock};

const UNIFIED_MANIFEST: &str = include_str!("../../../flashloader/unified/manifests/hpm5151.json");

/// The common image/buffers/stack reservation, generated with the loader asset.
pub fn loader_ram_bytes() -> u32 {
    let manifest: serde_json::Value =
        serde_json::from_str(UNIFIED_MANIFEST).expect("bundled loader manifest");
    u32::from_str_radix(
        manifest["workspace"]["preserve_size"]
            .as_str()
            .expect("loader RAM size")
            .trim_start_matches("0x"),
        16,
    )
    .expect("loader RAM size")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct XpiConfig {
    pub flash_base: u32,
    pub controller_base: u32,
    pub configuration_header: u32,
    pub option0: u32,
    pub option1: u32,
}

impl XpiConfig {
    /// PROBEX_ConfigureFlash order. The core loader maps these named fields into
    /// flash_init's C ABI: flash base, header, option0, option1, controller base.
    pub fn script_arguments(self) -> [u32; 5] {
        [
            self.flash_base,
            self.controller_base,
            self.configuration_header,
            self.option0,
            self.option1,
        ]
    }

    pub fn manifest(self, target: &str) -> Result<String, String> {
        if !matches!(self.configuration_header, 0xfcf90001 | 0xfcf90002) {
            return Err("XPI configuration header must declare one or two option words".into());
        }
        // One image, entry table and RAM layout for every HPM board. Only the
        // five flash_init arguments vary; an IDCODE never selects the board.
        let mut manifest: serde_json::Value =
            serde_json::from_str(UNIFIED_MANIFEST).map_err(|e| e.to_string())?;
        manifest["target"] = target.into();
        manifest["board"] = target.into();
        if has_secondary(target) {
            manifest["loader_hart_only"] = true.into();
        }
        for (key, word) in [
            ("flash_base", self.flash_base),
            ("controller_base", self.controller_base),
            ("configuration_header", self.configuration_header),
            ("option0", self.option0),
            ("option1", self.option1),
        ] {
            manifest["xpi_nor"][key] = format!("0x{word:08x}").into();
        }
        if let Ok(regions) = crate::Boards::bundled().regions(target) {
            if let Some(ilm) = regions.iter().find(|region| {
                region.start == 0
                    && region.length >= loader_ram_bytes()
                    && region.cpu_cache.as_deref() == Some("fixed_noncacheable")
            }) {
                if target == "hpm5100evk" {
                    // SBA reaches core 0's ILM directly, even while the hart runs.
                    manifest["loader_sba_bases"] = serde_json::json!([ilm.start]);
                    manifest["program_aligned_images_direct"] = true.into();
                } else if !ilm.sba_start.is_empty() {
                    manifest["loader_sba_bases"] = serde_json::json!(ilm.sba_start);
                }
            }
        }
        Ok(manifest.to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FlashBank {
    pub name: String,
    pub length: u32,
    pub config: XpiConfig,
}

/// Decode an SDK/OpenOCD `hpm_xpi` declaration. An explicitly supplied second
/// option word counts even when it is zero. Omitted words use the driver's
/// defaults, rather than another board's boot-image configuration.
pub fn parse_bank_declaration(line: &str) -> Result<FlashBank, String> {
    let words: Vec<_> = line
        .split('#')
        .next()
        .unwrap_or("")
        .split_whitespace()
        .collect();
    if !(10..=12).contains(&words.len()) || words[..2] != ["flash", "bank"] || words[3] != "hpm_xpi"
    {
        return Err(format!("Unsupported XPI bank declaration: {line}"));
    }
    let number = |word: &str| -> Result<u32, String> {
        if let Some(hex) = word.strip_prefix("0x").or_else(|| word.strip_prefix("0X")) {
            u32::from_str_radix(hex, 16).map_err(|e| e.to_string())
        } else {
            word.parse::<u32>().map_err(|e| e.to_string())
        }
    };
    let bank = FlashBank {
        name: words[2].into(),
        length: number(words[5])?,
        config: XpiConfig {
            flash_base: number(words[4])?,
            controller_base: number(words[9])?,
            configuration_header: if words.len() == 12 {
                0xfcf90002
            } else {
                0xfcf90001
            },
            option0: words.get(10).map(|s| number(s)).transpose()?.unwrap_or(7),
            option1: words.get(11).map(|s| number(s)).transpose()?.unwrap_or(0),
        },
    };
    if u64::from(bank.config.flash_base) + u64::from(bank.length) > 1 << 32 {
        return Err("XPI bank exceeds the RV32 address space".into());
    }
    Ok(bank)
}

#[derive(Deserialize)]
struct CatalogEntry {
    #[serde(default)]
    flash_banks: Vec<Vec<String>>,
    #[serde(default)]
    flash_configurations: Vec<[u32; 5]>,
}

fn catalog() -> &'static BTreeMap<String, CatalogEntry> {
    static CATALOG: OnceLock<BTreeMap<String, CatalogEntry>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("../xpi_manifest.json")).expect("bundled XPI catalog")
    })
}

/// The SDK/OpenOCD-derived bank declarations used to generate target scripts.
/// Cross-check the stored arguments so a stale generated configuration cannot
/// silently send a different controller or option word to the loader.
pub fn banks(board: &str) -> Result<Vec<FlashBank>, String> {
    let entry = catalog()
        .get(board)
        .ok_or_else(|| format!("No XPI configuration for {board}"))?;
    let mut banks = entry
        .flash_banks
        .iter()
        .map(|words| parse_bank_declaration(&words.join(" ")))
        .collect::<Result<Vec<_>, _>>()?;
    if banks
        .iter()
        .map(|b| b.config.script_arguments())
        .collect::<Vec<_>>()
        != entry.flash_configurations
    {
        return Err(format!(
            "{board}: generated XPI settings disagree with SDK bank declarations"
        ));
    }
    if banks.iter().any(|b| b.length == 0) {
        return Err(format!("{board}: XPI bank has no declared address window"));
    }
    // The SDK describes the populated NOR. An optional second controller
    // is usable only when its NOR responds to the loader's geometry probe.
    if has_secondary(board) {
        let primary = banks.first_mut().ok_or("Missing primary XPI")?;
        let regions = crate::Boards::bundled()
            .regions(board)
            .map_err(|e| e.to_string())?;
        let flash = regions
            .iter()
            .find(|r| r.kind == crate::RegionKind::Flash && r.start == primary.config.flash_base)
            .ok_or("Missing onboard Flash size")?;
        primary.length = primary.length.min(flash.length);
        let bank = &secondary().bank;
        banks.push(FlashBank {
            name: bank.name.clone(),
            length: bank.length,
            config: XpiConfig {
                flash_base: bank.flash_base,
                controller_base: bank.controller_base,
                configuration_header: bank.header,
                option0: bank.opt0,
                option1: bank.opt1,
            },
        });
    }
    Ok(banks)
}

#[derive(Deserialize)]
struct Secondary {
    boards: Vec<String>,
    bank: SecondaryBank,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecondaryBank {
    name: String,
    length: u32,
    flash_base: u32,
    controller_base: u32,
    header: u32,
    opt0: u32,
    opt1: u32,
}
fn secondary() -> &'static Secondary {
    static EXTRA: OnceLock<Secondary> = OnceLock::new();
    EXTRA.get_or_init(|| {
        serde_json::from_str(include_str!("../xpi-secondary.json"))
            .expect("optional XPI controller profiles")
    })
}

pub fn has_secondary(board: &str) -> bool {
    secondary().boards.iter().any(|id| id == board)
}

pub struct Run<'a> {
    pub bank: &'a FlashBank,
    pub address: u32,
    pub bytes: &'a [u8],
}

/// Keep sparse ELF, HEX, and GDB writes sparse, including across controllers.
pub fn plan<'a>(
    banks: &'a [FlashBank],
    runs: &'a [(u32, Vec<u8>)],
) -> Result<Vec<Run<'a>>, String> {
    let windows = banks
        .iter()
        .map(|bank| {
            let physical = banks
                .iter()
                .find(|b| b.config.controller_base == bank.config.controller_base)
                .unwrap();
            [
                bank.config.flash_base,
                bank.length,
                physical.config.flash_base,
            ]
        })
        .collect::<Vec<_>>();
    let spans = runs
        .iter()
        .map(|(addr, data)| {
            Ok([
                *addr,
                u32::try_from(data.len()).map_err(|_| "Image too large")?,
            ])
        })
        .collect::<Result<Vec<_>, String>>()?;
    let pieces = probex_core::flash_map::plan(&windows, &spans)?;
    // A controller window can exceed the per-request IPC payload limit.
    let mut result = Vec::new();
    for piece in pieces {
        let (addr, bytes) = &runs[piece.input];
        let mut address = addr + piece.offset;
        let data = &bytes[piece.offset as usize..(piece.offset + piece.length) as usize];
        for bytes in data.chunks(probex_proto::MAX_BULK) {
            result.push(Run {
                bank: &banks[piece.bank],
                address,
                bytes,
            });
            address = address.wrapping_add(bytes.len() as u32);
        }
    }
    Ok(result)
}

/// Check the loader against the selected controller, even for one run.
/// For split images, probe every controller before the first erase.
pub fn preflight(
    runs: &[Run<'_>],
    session: probex_proto::SessionId,
    mut manifest: impl FnMut(&FlashBank) -> Result<String, String>,
    mut ask: impl FnMut(&probex_proto::IpcRequest) -> Result<probex_proto::IpcResponse, String>,
) -> Result<(), String> {
    use probex_proto::{IpcRequest, IpcResponse};
    for group in runs.chunk_by(|a, b| a.bank == b.bank) {
        let bank = group[0].bank;
        let manifest = manifest(bank)?;
        let loader =
            probex_core::FlashloaderManifest::from_json(&manifest).map_err(|e| e.to_string())?;
        if loader.flash_base != bank.config.flash_base
            || loader.xpi_base != bank.config.controller_base
        {
            return Err(format!(
                "{}: loader does not match the selected controller",
                bank.name
            ));
        }
        // A single run gets its geometry check in the loader itself.
        if runs.len() == 1 {
            return Ok(());
        }
        match ask(&IpcRequest::ConfigureFlash { session, manifest })? {
            IpcResponse::Ok => (),
            other => return Err(format!("{} configuration failed: {other:?}", bank.name)),
        }
        let geometry = match ask(&IpcRequest::FlashGeometry { session })? {
            IpcResponse::Geometry { geometry } => geometry,
            other => return Err(format!("{} geometry probe failed: {other:?}", bank.name)),
        };
        let sector = u64::from(geometry.sector_size);
        let end = group.last().unwrap();
        let size = u64::from(end.address - bank.config.flash_base) + end.bytes.len() as u64;
        if !geometry.page_size.is_power_of_two()
            || !sector.is_power_of_two()
            || geometry.page_size > geometry.sector_size
            || geometry.sector_size > loader.workspace_size
            || geometry.total_size % sector != 0
            || size.div_ceil(sector) * sector > geometry.total_size.min(bank.length.into())
        {
            return Err(format!(
                "{}: invalid geometry or image exceeds detected NOR",
                bank.name
            ));
        }
    }
    Ok(())
}

/// Includes SDK validation boards with explicitly empty bank declarations.
pub fn known_boards() -> Vec<String> {
    catalog().keys().cloned().collect()
}

/// Select an explicitly declared SDK bank for a complete operation. Never
/// infer the controller from the address or the target's shared JTAG IDCODE.
pub fn bank_for_range(board: &str, address: u64, length: usize) -> Result<FlashBank, String> {
    let end = address
        .checked_add(length as u64)
        .ok_or("Flash range overflows the address space")?;
    banks(board)?
        .into_iter()
        .find(|bank| {
            length != 0
                && address >= u64::from(bank.config.flash_base)
                && end <= u64::from(bank.config.flash_base) + u64::from(bank.length)
        })
        .ok_or_else(|| {
            format!("{board}: range {address:#x}..{end:#x} is not within a declared XPI bank")
        })
}

pub fn default_bank(board: &str) -> Result<FlashBank, String> {
    let identity = crate::Boards::bundled()
        .identity(board)
        .map_err(|e| e.to_string())?;
    let regions = crate::Boards::bundled()
        .regions(board)
        .map_err(|e| e.to_string())?;
    if !regions
        .iter()
        .any(|r| r.kind == crate::RegionKind::Ram && r.start == 0 && r.length >= loader_ram_bytes())
    {
        return Err(format!(
            "{board}: no declared ILM workspace for the unified loader"
        ));
    }
    banks(board)?
        .into_iter()
        .find(|b| b.name == identity.xpi_controller)
        .ok_or_else(|| format!("{board}: no configuration for {}", identity.xpi_controller))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dual_controllers_are_explicit_and_do_not_change_other_boards() {
        for board in ["hpm6300evk", "hpm6750evk", "hpm6750evk2", "hpm6750evkmini"] {
            let banks = banks(board).unwrap();
            assert_eq!(banks.len(), 2);
            assert_eq!(
                banks[1].config.script_arguments(),
                [0x9000_0000, 0xf304_4000, 0xfcf9_0001, 7, 0]
            );
            for bank in &banks {
                let json = bank.config.manifest(board).unwrap();
                let loader = probex_core::FlashloaderManifest::from_json(&json).unwrap();
                assert!(loader.loader_hart_only);
                assert_eq!(loader.flash_base, bank.config.flash_base);
            }
            let sparse = [(0x8000_0000, vec![1]), (0x9000_0000, vec![2])];
            let runs = plan(&banks, &sparse).unwrap();
            assert_eq!(runs[0].bytes, [1]);
            assert_eq!(runs[1].bytes, [2]);
            assert!(plan(&banks, &[(0x8000_0000, vec![1]), (0x8800_0000, vec![2])]).is_err());
        }
        // The same XPI0 controller address also occurs on the HPM6200.
        let primary = default_bank("hpm6200evk").unwrap();
        let json = primary.config.manifest("hpm6200evk").unwrap();
        assert!(
            !probex_core::FlashloaderManifest::from_json(&json)
                .unwrap()
                .loader_hart_only
        );
        assert!(bank_for_range("hpm6200evk", 0x9000_0000, 1).is_err());
        let hybrid = banks("hpm5e00evk").unwrap();
        assert!(plan(&hybrid, &[(0x8000_0000, vec![1]), (0xb000_0000, vec![2])]).is_err());
    }

    #[test]
    fn every_sdk_bank_has_matching_generated_arguments() {
        for board in known_boards() {
            for bank in banks(&board).unwrap() {
                let start = u64::from(bank.config.flash_base);
                assert_eq!(
                    bank_for_range(&board, start, bank.length as usize).unwrap(),
                    bank
                );
                assert!(bank_for_range(&board, start + u64::from(bank.length) - 1, 2).is_err());
                assert!(bank_for_range(&board, start, 0).is_err());
            }
        }
        for board in ["hpm-d25-ip-validation", "hpm6750-validation"] {
            assert!(banks(board).unwrap().is_empty());
            assert!(bank_for_range(board, 0x80000000, 1).is_err());
        }
        assert!(bank_for_range("unknown", 0x80000000, 1).is_err());
        assert!(bank_for_range("hpm5100evk", u64::MAX, 2).is_err());
    }

    #[test]
    fn optional_words_preserve_driver_defaults_and_explicit_word_count() {
        let prefix = "flash bank xpi0 hpm_xpi 0x80000000 0x2000000 1 1 target 0xF3040000";
        assert_eq!(
            parse_bank_declaration(prefix)
                .unwrap()
                .config
                .script_arguments(),
            [0x80000000, 0xf3040000, 0xfcf90001, 7, 0]
        );
        assert_eq!(
            parse_bank_declaration(&format!("{prefix} 5 0"))
                .unwrap()
                .config
                .script_arguments(),
            [0x80000000, 0xf3040000, 0xfcf90002, 5, 0]
        );
        assert_eq!(
            parse_bank_declaration(&format!("{prefix} 7 0x100 # channel B"))
                .unwrap()
                .config
                .option1,
            0x100
        );
        for invalid in [
            "",
            "flash bank",
            &format!("{prefix} 0x100000000"),
            &prefix.replace("hpm_xpi", "other_driver"),
            &format!("{prefix} 5 0 1"),
        ] {
            assert!(parse_bank_declaration(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn flash_pipeline_uses_board_specific_ilm_addresses() {
        let bank = default_bank("hpm5100evk").unwrap();
        let manifest: serde_json::Value =
            serde_json::from_str(&bank.config.manifest("hpm5100evk").unwrap()).unwrap();
        assert_eq!(manifest["loader_sba_bases"], serde_json::json!([0]));
        assert!(manifest.get("dlm_workspace").is_none());
        assert_eq!(manifest["program_aligned_images_direct"], true);
        assert_eq!(loader_ram_bytes(), 0x50a0);

        let bank = default_bank("hpm6750evk2").unwrap();
        let manifest: serde_json::Value =
            serde_json::from_str(&bank.config.manifest("hpm6750evk2").unwrap()).unwrap();
        assert_eq!(
            manifest["loader_sba_bases"],
            serde_json::json!([0x0100_0000, 0x0118_0000])
        );
        assert!(manifest.get("program_aligned_images_direct").is_none());
    }

    #[test]
    fn board_parameters_change_without_changing_loader() {
        let reference: serde_json::Value = serde_json::from_str(
            &default_bank("hpm5100evk")
                .unwrap()
                .config
                .manifest("reference")
                .unwrap(),
        )
        .unwrap();
        let boards = crate::Boards::bundled();
        for board in boards
            .known()
            .into_iter()
            .filter(|board| boards.riscv_code_flash(board).is_none())
        {
            let bank = default_bank(board).unwrap();
            for b in banks(board).unwrap() {
                let manifest: serde_json::Value =
                    serde_json::from_str(&b.config.manifest(board).unwrap()).unwrap();
                assert_eq!(
                    manifest["remote_firmware"], reference["remote_firmware"],
                    "{board}"
                );
                assert_eq!(manifest["board"], board);
            }
            assert_eq!(bank.name, boards.identity(board).unwrap().xpi_controller);
        }
        assert_eq!(
            default_bank("hpm6750evk2").unwrap().config.controller_base,
            0xf3040000
        );
        assert_eq!(
            default_bank("hpm6800evk").unwrap().config.controller_base,
            0xf3000000
        );
        let hybrid = banks("hpm5e00evk").unwrap();
        assert_eq!(
            hybrid[0].config.controller_base,
            hybrid[1].config.controller_base
        );
        assert_ne!(hybrid[0].config.flash_base, hybrid[1].config.flash_base);
        assert!(default_bank("unknown").is_err());
    }
}
