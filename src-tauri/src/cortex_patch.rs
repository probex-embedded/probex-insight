// SPDX-License-Identifier: BSD-3-Clause
//! Re-resolve the bundled FLM and regenerate every byte from the journal
//! inside the exclusive debug transport. No user-supplied loader or script.
use crate::cortex_flash::{self as flash, probe_step, Journal, Pages, STM_BASE};
use probex_cortex::{
    profile::Profile,
    programmer::{self, Arm, ArmLink, FlashMethod},
    Range, Segment,
};
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub device: String,
    pub journal: Journal,
    pub restore: bool,
    pub preflight: bool,
}
pub fn eligible(name: &str, vendor: &str, bank: &probex_cortex::types::Bank) -> Option<u16> {
    use flash::mcu::{GD_HD, GD_MD, GD_VALUE};
    if vendor == "STMicroelectronics" && bank.is_bundled_stm32f0() {
        let size = bank.size? / 1024;
        let id = match (name.get(..9)?, size) {
            ("STM32F030", 16 | 32) | ("STM32F031" | "STM32F038", _) => 0x444,
            ("STM32F042" | "STM32F048", _) | ("STM32F070", 32) => 0x445,
            ("STM32F030", 64) | ("STM32F051" | "STM32F058", _) => 0x440,
            ("STM32F070", 128) | ("STM32F071" | "STM32F072" | "STM32F078", _) => 0x448,
            ("STM32F030", 256) | ("STM32F091" | "STM32F098", _) => 0x442,
            _ => return None,
        };
        return flash::mcu::identify(id, size);
    }
    if vendor == "STMicroelectronics" {
        return bank.stm32f1_device_id();
    }
    if vendor != "GigaDevice" {
        return None;
    }
    let size = bank.size?;
    flash::mcu::gd_ram(name, size / 1024)?;
    match (name.get(..8)?, bank.debug_flm_part()?) {
        ("GD32E230" | "GD32E231", flash::mcu::GD_E23)
            if bank.name == "ProbeX-GD32E23x.FLM"
                && bank.ram.is_some_and(|ram| {
                    ram.start == 0x20000000
                        && Some(ram.size / 1024) == flash::mcu::gd_ram(name, size / 1024)
                }) =>
        {
            Some(flash::mcu::GD_E23)
        }
        ("GD32F101" | "GD32F103", GD_MD) => Some(GD_MD),
        ("GD32F101" | "GD32F103", GD_HD) if size > 524288 => Some(flash::mcu::GD_XD),
        ("GD32F101" | "GD32F103", GD_HD) => Some(GD_HD),
        ("GD32F105" | "GD32F107", GD_HD) => Some(flash::mcu::GD_CL),
        ("GD32F130" | "GD32F150" | "GD32F170" | "GD32F190", GD_VALUE) => Some(GD_VALUE),
        _ => None,
    }
}
#[derive(serde::Serialize)]
pub struct DebugBinding {
    part: u16,
    regions: Vec<(u32, u32)>,
}

impl DebugBinding {
    // Sector calculation rounds physical addresses down to a multiple of
    // the erase unit. Both sides of every transition must be aligned.
    fn matches_loader(&self, loader: &probex_cortex::flm::Loader, size: u32) -> bool {
        loader.flash.start == STM_BASE
            && loader.flash.size >= size
            && self.regions.first().is_some_and(|r| r.0 == 0)
            && self.regions.iter().enumerate().all(|(i, &(offset, unit))| {
                let end = self.regions.get(i + 1).map_or(size, |r| r.0);
                offset < end
                    && unit >= 2
                    && unit.is_power_of_two()
                    && (STM_BASE + offset).is_multiple_of(unit)
                    && (STM_BASE + end).is_multiple_of(unit)
            })
            && loader
                .regions
                .iter()
                .copied()
                .take_while(|&(offset, _)| offset < size)
                .eq(self.regions.iter().copied())
    }
}

// Catalog, RSP and the exclusive executor admit the same physical bank.
pub fn descriptor(
    catalog: &probex_cortex::catalog::Catalog,
    device: &probex_cortex::catalog::Device,
    bank: &probex_cortex::types::Bank,
) -> Option<DebugBinding> {
    let part = eligible(&device.name, &device.vendor, bank)?;
    let policy = flash::mcu::policy(part)?;
    let size = bank.size?;
    if device.ap != 0
        || device.processor.is_some()
        || device.core != policy.core.name()
        || bank.start != STM_BASE
        || device.physical_start(bank.start) != bank.start
        || !size.is_multiple_of(1024)
        || !policy.accepts(size / 1024)
    {
        return None;
    }
    let regions = policy
        .regions
        .iter()
        .copied()
        .take_while(|&(offset, _)| offset < size)
        .collect();
    let binding = DebugBinding { part, regions };
    binding
        .matches_loader(&catalog.loader(bank).ok()?, size)
        .then_some(binding)
}
fn profile(name: &str) -> Result<Profile, String> {
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let mut found = catalog
        .devices
        .iter()
        .filter(|d| d.name == name && !d.banks.is_empty() && d.ap == 0 && d.processor.is_none());
    let d = found.next().ok_or("Unknown debug target")?;
    if found.next().is_some() {
        return Err("Ambiguous debug target".into());
    }
    Profile::bundled_flash(name, &d.vendor, &d.core, None, 0)
}
fn resolve(p: &Profile) -> Result<(DebugBinding, u32), String> {
    let bank = p.default_bank(Some(STM_BASE), ArmLink::Swd)?;
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let binding = descriptor(&catalog, p.device(), bank).ok_or("Unreviewed debug loader")?;
    Ok((binding, bank.size.ok_or("Missing debug capacity")?))
}
#[cfg(not(target_arch = "wasm32"))]
pub fn binding(name: &str) -> Result<(u32, u32), String> {
    let (binding, size) = resolve(&profile(name)?)?;
    Ok((binding.part.into(), size / binding.regions[0].1))
}
// Keep ordinary downloads on their original DFP algorithms. The debug
// loader is bound exclusively to a reviewed built-in part and bank.
pub(crate) fn debug_loader(
    p: &Profile,
    settings: &mut programmer::Settings,
    id: u32,
) -> Result<(probex_cortex::flm::Loader, probex_cortex::types::Bank), String> {
    if flash::mcu::f0(id as u16) {
        let bank = p.default_bank(Some(STM_BASE), ArmLink::Swd)?.clone();
        let raw: &[u8] = match flash::sector(id) {
            1024 => include_bytes!(
                "../vendor/probex-host-tools/desktop/assets/stm32f0-debug/ProbeX-STM32F0-1K.FLM"
            ),
            2048 => include_bytes!(
                "../vendor/probex-host-tools/desktop/assets/stm32f0-debug/ProbeX-STM32F0-2K.FLM"
            ),
            _ => return Err("Unsupported STM32F0 sector".into()),
        };
        let mut loader = probex_cortex::flm::Loader::parse(raw)?;
        let size = bank.size.ok_or("Missing STM32F0 capacity")?;
        // Keep the zero alias vector table untouched when SRAM is remapped.
        let ram = Range::new(0x20000100, 0x700)?;
        if !bank.is_bundled_stm32f0()
            || size > loader.flash.size
            || !bank.ram.is_some_and(|area| area.contains(ram))
        {
            return Err("Invalid STM32F0 debug binding".into());
        }
        loader.flash.size = size;
        settings.ram = Some(ram);
        settings.stack_bytes = 512;
        return Ok((loader, bank));
    }
    let bank_name = p.default_bank(Some(STM_BASE), ArmLink::Swd)?.name.as_str();
    let FlashMethod::Flm(mut loader, bank) =
        p.flm_method(settings, Some(STM_BASE), Some(bank_name))?
    else {
        return Err("Missing FLM".into());
    };
    // One FLM can describe a family maximum. Bind to the physical bank.
    let size = bank.size.ok_or("Missing physical bank size")?;
    if bank.start != loader.flash.start || size > loader.flash.size {
        return Err("Debug bank outside FLM".into());
    }
    loader.flash.size = size;
    loader.regions.retain(|&(offset, _)| offset < size);
    Ok((loader, bank))
}
pub fn execute(arm: &mut Arm<'_>, request: Request) -> Result<(), String> {
    let Request {
        device,
        journal,
        restore,
        preflight,
    } = request;
    let p = profile(&device)?;
    let (binding, size) = resolve(&p)?;
    let id = u32::from(binding.part);
    let unit = binding.regions[0].1;
    let count = size / unit;
    if journal.identity[0] != id || journal.identity[1] != count * unit / 1024 {
        return Err("Wrong debug bank".into());
    }
    let mut settings = p.settings("debug".into(), 1_000_000, ArmLink::Swd, None, None)?;
    let (loader, bank) = debug_loader(&p, &mut settings, id)?;
    if eligible(&device, &p.device().vendor, &bank) != Some(id as u16)
        || !binding.matches_loader(&loader, size)
        || loader.flash.size != size
    {
        return Err("Debug loader binding changed".into());
    }
    let sample = |arm: &mut Arm<'_>| -> Result<[u32; 11], String> {
        let mut values = [0; 11];
        let mut n = 0;
        while n < values.len() {
            if n == 8
                && p.device().vendor == "GigaDevice"
                && flash::mcu::gd_ram(&device, journal.identity[1]) != Some(values[7] >> 16)
            {
                return Err("Wrong debug MCU family or SRAM size".into());
            }
            for a in probe_step(id, count, &values[..n])
                .ok_or("Wrong debug MCU family or halt state")?
                .reads
            {
                values[n] = arm.word(a)?;
                n += 1;
            }
        }
        Ok(values)
    };
    let checks = sample(arm)?;
    if flash::identity(checks)? != journal.identity {
        return Err("Flash identity changed".into());
    }
    let mut live = Pages::new();
    for &base in journal.original.keys() {
        let limit = STM_BASE + unit * count;
        let unit = flash::sector_at(id, base);
        if !(STM_BASE..limit).contains(&base)
            || base % unit != 0
            || loader.sector(base)? != Range::new(base, unit)?
        {
            return Err("Unexpected FLM sector".into());
        }
        let mut data = vec![0; unit as usize];
        arm.debug_memory(base, &mut data, true)?;
        live.insert(base, data);
    }
    let plan = journal.plan(checks, &live, restore)?;
    let expected = if restore {
        &journal.original
    } else {
        &plan.patched
    };
    let images: Vec<_> = plan
        .flm
        .iter()
        .map(|&base| Segment {
            region: Range {
                start: base,
                size: flash::sector_at(id, base),
            },
            bytes: expected[&base].clone(),
        })
        .collect();
    if !images.is_empty() {
        let work = programmer::plan(&loader, &bank, &images, &[], &settings)?;
        arm.debug_patch_sectors(&loader, &work, &images, &live, &journal.identity, preflight)?;
        if preflight {
            return Ok(());
        }
    }
    if flash::identity(sample(arm)?)? != journal.identity {
        return Err("Target changed during debug FLM".into());
    }
    for (&base, bytes) in expected {
        let unit = flash::sector_at(id, base);
        let mut data = vec![0; unit as usize];
        arm.debug_memory(base, &mut data, true)?;
        if data != *bytes {
            return Err("Debug FLM verification failed".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    #[test]
    fn reject_geometry_drift_in_second_bank_and_partial_last_sectors() {
        let p = profile("GD32F103ZG").unwrap();
        let (mut binding, size) = resolve(&p).unwrap();
        let mut settings = p
            .settings("debug".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        let (mut loader, _) = debug_loader(&p, &mut settings, binding.part.into()).unwrap();
        assert!(binding.matches_loader(&loader, size));
        assert!(!binding.matches_loader(&loader, size - 2048));
        loader.regions[1].1 = 2048;
        assert!(!binding.matches_loader(&loader, size));
        binding.regions[1] = (0x80800, 4096);
        loader.regions.clone_from(&binding.regions);
        assert!(!binding.matches_loader(&loader, size));
    }
    #[test]
    fn audit_debug_loaders() {
        let catalog = probex_cortex::catalog::Catalog::bundled_shared();
        let mut rows = Vec::new();
        let mut devices = 0;
        let mut gd_groups = [0; 3];
        let mut at32 = 0;
        let mut unique = std::collections::BTreeSet::new();
        for d in &catalog.devices {
            if d.name.starts_with("AT32") {
                at32 += 1;
                assert!(
                    d.banks.iter().all(|b| catalog.loader(b).is_err()),
                    "Review {}",
                    d.name
                );
            }
            let mut counted = false;
            for b in &d.banks {
                let Ok(l) = catalog.loader(b) else { continue };
                if !counted {
                    devices += 1;
                    counted = true
                }
                let digest = format!("{:x}", Sha256::digest(&l.code));
                unique.insert(digest.clone());
                let status = if d.name.starts_with("STM32F0") {
                    assert!(matches!(
                        digest.as_str(),
                        "29c1f77ae4104010389cfb37d3f807518ba6169c63aac6f01c4073b2c924201a"
                            | "a6d3cf04993ab999e289779b1359896321aac1161bd37c174a19a0a315d32658"
                    ));
                    let (id, count) = binding(&d.name).unwrap_or_else(|e| panic!("{} {e}", d.name));
                    let profile = profile(&d.name).unwrap();
                    let mut settings = profile
                        .settings("debug".into(), 1_000_000, ArmLink::Swd, None, None)
                        .unwrap();
                    let (debug, bank) = debug_loader(&profile, &mut settings, id).unwrap();
                    let unit = flash::sector(id);
                    assert_eq!(debug.flash.size, count * unit);
                    assert_eq!(debug.page, 256);
                    assert!(debug.check_range.is_some() && debug.uninit.is_some());
                    assert_eq!(
                        format!("{:x}", Sha256::digest(&debug.code)),
                        if unit == 1024 {
                            "ecf984b960bdb94c479e8e378c0a594220aaa12c5340342d296da564bfe52e6d"
                        } else {
                            "5b064fc84ce6026e415af098ab2317c80571848680da4f642ec6b9336c1aa713"
                        }
                    );
                    for i in 0..count {
                        let start = b.start + unit * i;
                        assert_eq!(
                            debug.sector(start).unwrap(),
                            Range::new(start, unit).unwrap()
                        );
                        assert_eq!(l.sector(start).unwrap(), debug.sector(start).unwrap());
                    }
                    programmer::plan(&debug, &bank, &[], &[debug.flash], &settings).unwrap();
                    "debug-f0"
                } else if d.name.starts_with("GD32E23") {
                    assert_eq!(
                        digest,
                        "a1eeaf477b2aba428dae09b456144f6eb122d64d4dd9094a520d7c5cf4dfe0f5"
                    );
                    let (id, count) = binding(&d.name).unwrap();
                    assert_eq!(id, u32::from(flash::mcu::GD_E23));
                    let profile = profile(&d.name).unwrap();
                    let mut settings = profile
                        .settings("debug".into(), 1_000_000, ArmLink::Swd, None, None)
                        .unwrap();
                    let (loader, bank) = debug_loader(&profile, &mut settings, id).unwrap();
                    assert_eq!(loader.flash, Range::new(STM_BASE, count * 1024).unwrap());
                    assert_eq!(loader.page, 1024);
                    assert!(loader.uninit.is_some() && loader.check_range.is_none());
                    for i in 0..count {
                        let start = STM_BASE + i * 1024;
                        assert_eq!(
                            loader.sector(start).unwrap(),
                            Range::new(start, 1024).unwrap()
                        );
                    }
                    programmer::plan(&loader, &bank, &[], &[loader.flash], &settings).unwrap();
                    "debug-e23"
                } else if d.name.starts_with("GD32F1") {
                    if let Ok((part, count)) = binding(&d.name) {
                        let unit = flash::flm_sector(part).unwrap();
                        assert_eq!(b.size, Some(unit * count));
                        assert_eq!(l.page, 1024);
                        assert!(
                            l.check_range.is_none()
                                && l.uninit.is_some()
                                && !l.external_flash
                                && l.fixed.is_none()
                                && l.pinned.is_none()
                        );
                        let mut start = b.start;
                        while start < b.start + unit * count {
                            let n = flash::sector_at(part, start);
                            assert_eq!(l.sector(start).unwrap(), Range::new(start, n).unwrap());
                            start += n;
                        }
                        assert_eq!(start, b.start + unit * count);
                        let (group, expected) = match part as u16 {
                            flash::mcu::GD_MD => (
                                0,
                                "95cd0715649ec4834cd544700624d7fc8d07d83bffe04c1a0e3e670506c9b29c",
                            ),
                            flash::mcu::GD_HD | flash::mcu::GD_CL | flash::mcu::GD_XD => (
                                1,
                                "60378dd2cb5cb760c939f0d8d1aba23b672e96a77539923cb4eb101dff63aa09",
                            ),
                            flash::mcu::GD_VALUE => (
                                2,
                                "33750b4b7c6437a4731dd7ccc92ab0d34828fc089e3e6384db07cf9032ebe051",
                            ),
                            _ => panic!("unknown GD32 loader"),
                        };
                        assert_eq!(digest, expected, "Review changed FLM for {}", d.name);
                        gd_groups[group] += 1;
                        "debug-flm"
                    } else {
                        assert!(
                            matches!(
                                (d.name.get(..8).unwrap(), b.size.unwrap()),
                                ("GD32F101" | "GD32F150" | "GD32F190", 16384 | 32768)
                                    | ("GD32F130" | "GD32F170", 16384)
                            ),
                            "Unexpected GD32 exclusion {}",
                            d.name
                        );
                        "gd-identity"
                    }
                } else if b.stm32f1_device_id().is_some() {
                    if let Ok((id, count)) = binding(&d.name) {
                        let unit = flash::sector(id);
                        assert_eq!(b.size, Some(count * unit));
                        assert_eq!(
                            digest,
                            if unit == 1024 {
                                "794e6dc752fc8359aea8066f5d490224627de31c784963ff35021954adedbb6e"
                            } else {
                                "7c9f3e75c9b67912cbad9afb90f1eb010ce75c2161b2daaee90a5ea24e1cbb37"
                            },
                            "FLM changed, review side effects before enabling {}",
                            d.name
                        );
                        assert!(
                            l.check_range.is_some()
                                && l.uninit.is_some()
                                && !l.external_flash
                                && l.fixed.is_none()
                                && l.pinned.is_none()
                        );
                        for i in 0..count {
                            let start = b.start + unit * i;
                            assert_eq!(l.sector(start).unwrap(), Range::new(start, unit).unwrap());
                        }
                        "debug-flm"
                    } else {
                        "capacity-or-xl"
                    }
                } else if matches!(
                    d.name.as_str(),
                    "nRF52832_xxAA" | "nRF52832_xxAB" | "nRF52833_xxAA" | "nRF52840_xxAA"
                ) && d.vendor == "Nordic Semiconductor"
                    && b.start == 0
                    && d.script.is_none()
                {
                    "direct-nvmc"
                } else if d.ap != 0 || d.processor.is_some() {
                    "processor-selection"
                } else if l.external_flash || b.board_profile.is_some() {
                    "external-or-board"
                } else if l.fixed.is_some() || l.pinned.is_some() {
                    "fixed-work-area"
                } else if !matches!(d.core.as_str(), "Cortex-M0" | "Cortex-M0+" | "Cortex-M3") {
                    "extended-context"
                } else if d.script.is_some() || b.setup.is_some() {
                    "script-or-setup"
                } else if l.uninit.is_none() {
                    "missing-uninit"
                } else {
                    "unreviewed-side-effects"
                };
                rows.push(format!(
                    "{}\t{}\t{}\t{}\t{}\t{:#x}\t{}\t{}\t{}\t{}\t{}",
                    d.vendor,
                    d.name,
                    d.core,
                    d.ap,
                    b.name,
                    b.start,
                    b.size.unwrap_or_default(),
                    l.page,
                    l.regions.len(),
                    digest,
                    status
                ));
            }
        }
        assert_eq!(rows.iter().filter(|r| r.ends_with("debug-f0")).count(), 184);
        assert_eq!(rows.iter().filter(|r| r.ends_with("debug-e23")).count(), 15);
        assert_eq!(at32, 378);
        assert_eq!(gd_groups, [22, 78, 21]);
        assert_eq!(devices, 6814);
        assert_eq!(unique.len(), 358);
        assert_eq!(rows.len(), 7707);
        assert_eq!(
            rows.iter().filter(|r| r.ends_with("debug-flm")).count(),
            194
        );
        rows.sort();
        if let Some(path) = std::env::var_os("PROBEX_PATCH_AUDIT") {
            std::fs::write(path,format!("vendor\tdevice\tcore\tap\tbank\tstart\tbytes\tpage\tgeometry_regions\tcode_sha256\tpolicy\n{}\n",rows.join("\n"))).unwrap();
        }
    }
}
