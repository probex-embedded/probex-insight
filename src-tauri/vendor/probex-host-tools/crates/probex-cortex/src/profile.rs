// SPDX-License-Identifier: BSD-3-Clause

use std::path::{Path, PathBuf};

use crate::types::Bank;
use crate::{
    catalog::{Catalog, Device},
    image,
    programmer::{self, ArmLink, DfpInputs, FlashMethod, Progress, Settings},
};
use probex_script::Script;

fn selected_catalog(pack: Option<&Path>) -> Result<Catalog, String> {
    match pack {
        Some(path) => Catalog::open(path),
        #[cfg(feature = "bundled-catalog")]
        None => Ok(Catalog::bundled()),
        #[cfg(not(feature = "bundled-catalog"))]
        None => Err(
            "No built-in Cortex-M catalog in this build. Pass --dfp <pack> to select a device pack."
                .into(),
        ),
    }
}

pub fn list_devices(pack: Option<&Path>, mut out: impl std::io::Write) -> Result<(), String> {
    let catalog = selected_catalog(pack)?;
    for device in catalog.devices {
        writeln!(
            out,
            "{}\t{}\t{}\t{}",
            device.name,
            device.vendor,
            device.core,
            device.processor.as_deref().unwrap_or("")
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub struct Profile {
    catalog: Catalog,
    index: usize,
}

impl Profile {
    pub fn load(
        part: &str,
        vendor: Option<&str>,
        processor: Option<&str>,
        pack: Option<&Path>,
    ) -> Result<Self, String> {
        Self::load_with_ap(part, vendor, processor, None, pack)
    }

    /// Resolve one profile including the debug access port. This disambiguates
    /// devices that expose the same core through multiple APs.
    pub fn load_with_ap(
        part: &str,
        vendor: Option<&str>,
        processor: Option<&str>,
        ap: Option<u8>,
        pack: Option<&Path>,
    ) -> Result<Self, String> {
        let catalog = selected_catalog(pack)?;
        let mut matches = catalog.devices.iter().enumerate().filter(|(_, target)| {
            target.name.eq_ignore_ascii_case(part)
                && vendor.is_none_or(|name| target.vendor.eq_ignore_ascii_case(name))
                && processor.is_none_or(|name| {
                    target
                        .processor
                        .as_deref()
                        .is_some_and(|candidate| candidate.eq_ignore_ascii_case(name))
                })
                && ap.is_none_or(|ap| target.ap == ap)
        });
        let index = matches
            .next()
            .map(|(index, _)| index)
            .ok_or_else(|| format!("Cortex-M part {part} is absent from the selected catalog"))?;
        if matches.next().is_some() {
            return Err(format!(
                "Cortex-M part {part} has multiple profiles. Select --vendor, --processor or a specific --dfp."
            ));
        }
        Ok(Self { catalog, index })
    }

    pub fn device(&self) -> &Device {
        &self.catalog.devices[self.index]
    }

    pub fn default_bank(&self, address: Option<u32>, link: ArmLink) -> Result<&Bank, String> {
        self.select_bank(address, link, None)
    }

    fn select_bank(
        &self,
        address: Option<u32>,
        link: ArmLink,
        state: Option<programmer::CortexSecurityState>,
    ) -> Result<&Bank, String> {
        let suitable = |bank: &&Bank| {
            (match link {
                ArmLink::Swd => true,
                ArmLink::Jtag { bypass_ir_bits } => bank.supports_jtag_flash(bypass_ir_bits),
            }) && address.is_none_or(|base| base == bank.start)
        };
        let matching: Vec<&Bank> = self.device().banks.iter().filter(suitable).collect();
        let Some(first) = matching.first() else {
            return Err("No compatible Flash bank".into());
        };
        let core = self.device().core.as_str();
        let compatible: Vec<&Bank> = matching
            .iter()
            .copied()
            .filter(|bank| programmer::flash_ownership_matches(bank.ownership, state, Some(core)))
            .collect();
        if compatible.is_empty() {
            programmer::check_flash_ownership(first.ownership, state, &first.name, Some(core))?;
            return Err("No compatible Flash bank".into());
        }
        if compatible.len() == 1 {
            return Ok(compatible[0]);
        }
        let mut defaults = compatible.iter().copied().filter(|bank| bank.default);
        if let Some(bank) = defaults.next() {
            if defaults.next().is_none() {
                return Ok(bank);
            }
        }
        Err("Multiple Flash banks match. Select a bank with --flash-base.".into())
    }

    pub fn settings(
        &self,
        probe: String,
        clock_hz: u32,
        link: ArmLink,
        ap: Option<u8>,
        script: Option<Script>,
    ) -> Result<Settings, String> {
        let device = self.device();
        if clock_hz == 0 {
            return Err("Set a nonzero --clock-hz for Cortex-M GDB or Flash".into());
        }
        if matches!(link, ArmLink::Jtag { .. }) && !device.supports_jtag_debug() {
            return Err(format!("{} uses --transport swd", device.name));
        }
        Ok(Settings {
            security_state: None,
            debugger: probe,
            core: device.core.clone(),
            clock_hz,
            link,
            cpu_hz: device.clock_hz.unwrap_or_default(),
            ap: ap.unwrap_or(device.ap),
            ram: None,
            stack_bytes: 1024,
            script: match script {
                Some(script) => Some(script),
                None => device.default_script()?,
            },
            dfp_inputs: DfpInputs {
                device: device.name.clone(),
                ..DfpInputs::default()
            },
        })
    }

    pub fn flash_method(
        &self,
        settings: &mut Settings,
        bank_base: Option<u32>,
    ) -> Result<FlashMethod, String> {
        let device = self.device();
        let needs_sequence = settings.script.as_ref().is_some_and(|script| {
            script.has("DfpFlashEraseSetup") || script.has("DfpFlashProgramSetup")
        });
        if needs_sequence {
            let matching: Vec<_> = device
                .dfp_flash
                .iter()
                .filter(|flash| bank_base.is_none_or(|base| flash.region.start == base))
                .collect();
            let Some(first) = matching.first() else {
                return Err("No matching DFP Flash region".into());
            };
            let compatible: Vec<_> = matching
                .iter()
                .copied()
                .filter(|flash| {
                    programmer::flash_ownership_matches(
                        flash.ownership,
                        settings.security_state,
                        Some(&device.core),
                    )
                })
                .collect();
            let flash = match compatible.as_slice() {
                [flash] => *flash,
                [] => {
                    programmer::check_flash_ownership(
                        first.ownership,
                        settings.security_state,
                        &first.name,
                        Some(&device.core),
                    )?;
                    return Err("No matching DFP Flash region".into());
                }
                _ => return Err("Multiple DFP Flash regions match. Select --flash-base.".into()),
            };
            settings.ram = device
                .banks
                .iter()
                .find(|bank| bank.start == flash.region.start)
                .and_then(|bank| bank.ram);
            settings.dfp_inputs.algorithms = device
                .banks
                .iter()
                .filter_map(|bank| {
                    Some((
                        bank.algorithm_path()?.into(),
                        self.catalog.loader(bank).ok()?,
                    ))
                })
                .collect();
            return Ok(FlashMethod::Sequence(flash.clone()));
        }
        let bank = self.select_bank(bank_base, settings.link, settings.security_state)?;
        let loader = self.catalog.loader(bank)?;
        settings.ram = bank.ram;
        settings.stack_bytes = programmer::default_stack(&loader, bank.ram);
        Ok(FlashMethod::Flm(loader, bank.clone()))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn flash(
        &self,
        mut settings: Settings,
        wire: Option<Box<dyn probex_core::CortexWire>>,
        path: PathBuf,
        address: Option<u32>,
        bank: Option<u32>,
        dry_run: bool,
        report: impl FnMut(Progress),
    ) -> Result<(), String> {
        let method = self.flash_method(&mut settings, bank)?;
        let default_base = match &method {
            FlashMethod::Flm(_, bank) => bank.start,
            FlashMethod::Sequence(region) => region.region.start,
        };
        let segments = image::load(&path, address.unwrap_or(default_base), 0)?;
        settings.dfp_inputs.image = Some(path);
        match method {
            FlashMethod::Flm(loader, bank) if dry_run => {
                programmer::prepare(&loader, &bank, &segments, &settings)
            }
            FlashMethod::Sequence(flash) if dry_run => {
                programmer::prepare_sequence(&flash, &segments, &settings)
            }
            FlashMethod::Flm(loader, bank) => programmer::program(
                wire.ok_or("Cortex-M Flash requires an attached debug session")?,
                &loader,
                &bank,
                &segments,
                settings,
                report,
            ),
            FlashMethod::Sequence(flash) => programmer::program_sequence(
                wire.ok_or("Cortex-M Flash requires an attached debug session")?,
                &flash,
                &segments,
                settings,
                report,
            ),
        }
    }
}

#[cfg(all(test, feature = "bundled-catalog"))]
mod tests {
    use super::*;
    use crate::programmer::CortexSecurityState;

    const GD32_NS_BASE: u32 = 0x0800_0000;
    const GD32_SECURE_BASE: u32 = 0x0c00_0000;

    #[test]
    fn secure_flash_ownership_selects_and_checks_the_matching_view() {
        let profile = Profile::load("GD32W515PIQ6", Some("GigaDevice"), None, None).unwrap();
        let mut secure = profile
            .settings("test".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        secure.security_state = Some(CortexSecurityState::Secure);
        let FlashMethod::Flm(_, bank) = profile
            .flash_method(&mut secure, Some(GD32_SECURE_BASE))
            .unwrap()
        else {
            panic!("expected FLM");
        };
        assert_eq!(bank.start, GD32_SECURE_BASE);
        assert_eq!(bank.ownership, crate::types::FlashOwnership::Secure);

        let error = profile
            .flash_method(&mut secure, Some(GD32_NS_BASE))
            .err()
            .unwrap();
        assert!(
            error.contains("cannot program it in the Secure state"),
            "{error}"
        );

        let mut nonsecure = profile
            .settings("test".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        nonsecure.security_state = Some(CortexSecurityState::NonSecure);
        let FlashMethod::Flm(_, bank) = profile
            .flash_method(&mut nonsecure, Some(GD32_NS_BASE))
            .unwrap()
        else {
            panic!("expected FLM");
        };
        assert!(bank.name.contains("Non-secure"), "{}", bank.name);
        assert_eq!(
            bank.ownership,
            crate::types::FlashOwnership::NonSecure
        );

        let mut disabled = profile
            .settings("test".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        disabled.security_state = Some(CortexSecurityState::Disabled);
        let FlashMethod::Flm(_, bank) = profile
            .flash_method(&mut disabled, Some(GD32_NS_BASE))
            .unwrap()
        else {
            panic!("expected FLM");
        };
        assert!(bank.name.contains("TrustZone off"), "{}", bank.name);
        assert!(profile.flash_method(&mut disabled, Some(GD32_SECURE_BASE)).is_err());
    }

    #[test]
    fn programming_plan_refuses_flash_owned_by_the_other_security_view() {
        let profile = Profile::load("GD32W515PIQ6", Some("GigaDevice"), None, None).unwrap();
        let mut secure = profile
            .settings("test".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        secure.security_state = Some(CortexSecurityState::Secure);
        let FlashMethod::Flm(loader, bank) = profile
            .flash_method(&mut secure, Some(GD32_SECURE_BASE))
            .unwrap()
        else {
            panic!("expected FLM");
        };
        let segments = vec![crate::Segment {
            region: crate::Range::new(GD32_SECURE_BASE, 16).unwrap(),
            bytes: vec![0xff; 16],
        }];
        secure.security_state = Some(CortexSecurityState::NonSecure);
        let error = programmer::plan(&loader, &bank, &segments, &[], &secure)
            .err()
            .unwrap();
        assert!(
            error.contains("cannot program it in the Non-secure state"),
            "{error}"
        );
    }
}
