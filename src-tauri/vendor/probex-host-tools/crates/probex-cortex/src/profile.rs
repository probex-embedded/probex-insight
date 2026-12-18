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
        let suitable = |bank: &&Bank| {
            (match link {
                ArmLink::Swd => true,
                ArmLink::Jtag { bypass_ir_bits } => bank.supports_jtag_flash(bypass_ir_bits),
            }) && address.is_none_or(|base| base == bank.start)
        };
        let mut candidates = self.device().banks.iter().filter(suitable);
        let first = candidates.next().ok_or("No compatible Flash bank")?;
        if candidates.next().is_none() {
            return Ok(first);
        }
        let mut defaults = self
            .device()
            .banks
            .iter()
            .filter(suitable)
            .filter(|bank| bank.default);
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
            let mut regions = device
                .dfp_flash
                .iter()
                .filter(|flash| bank_base.is_none_or(|base| flash.region.start == base));
            let flash = regions.next().ok_or("No matching DFP Flash region")?;
            if regions.next().is_some() {
                return Err("Multiple DFP Flash regions match. Select --flash-base.".into());
            }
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
        let bank = self.default_bank(bank_base, settings.link)?;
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
