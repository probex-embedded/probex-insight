// SPDX-License-Identifier: BSD-3-Clause
//! Bind an identified internal bank to a reviewed executable and RAM layout.
//! Only this module can construct a DebugTarget. Ordinary downloads do not
//! need a debug capability and never consult this registry.
use super::*;
use crate::{
    catalog::{Catalog, Device},
    debug_mcu::{self as mcu, Policy, Substitute},
    types::{Origin, Source},
};
use sha2::{Digest, Sha256};

include!("debug_sector_assets.rs");

// Imported packs never participate in capability matching.
fn bank_source(bank: &Bank) -> Option<mcu::Source> {
    Some(match bank.origin {
        Origin::Bundled(Source::Stm32Expanded) => mcu::Source::Stm32Expanded,
        Origin::Bundled(Source::Inventory) => mcu::Source::Inventory,
        Origin::Pyocd(_) => mcu::Source::Pyocd,
        Origin::Stm32F1(_) => mcu::Source::Stm32F1,
        Origin::Gd32MainFlash(_) => mcu::Source::Gd32Main,
        Origin::Bundled(Source::Gd32e23x) => mcu::Source::Gd32E23,
        _ => return None,
    })
}

// Bind the actual RAM image and the ABI used by call_entry. Changing an
// entry symbol must invalidate an approval even if PrgCode is identical.
pub fn fingerprint(loader: &Loader) -> String {
    let mut hash = Sha256::new();
    hash.update(&loader.code);
    for field in [
        loader.init,
        loader.uninit.unwrap_or(u32::MAX),
        loader.erase_sector,
        loader.program_page,
        loader.check_range.unwrap_or(u32::MAX),
        loader.static_offset,
        loader.page,
    ] {
        hash.update(field.to_le_bytes());
    }
    format!("{:x}", hash.finalize())
}

fn approved(policy: &Policy<'_>, loader: &Loader) -> bool {
    !loader.external_flash
        && loader.fixed.is_none()
        && loader.pinned.is_none()
        && loader.erased == 255
        && loader.uninit.is_some()
        && loader.page != 0
        && loader.code_align == 4
        && (!policy.controller.requires_range_check() || loader.check_range.is_some())
        && fingerprint(loader) == policy.algorithm.fingerprint
}

// The same check applies to the catalog's download FLM and any debug substitute.
fn geometry(loader: &Loader, flash: Range, regions: &[(u32, u32)]) -> bool {
    loader.flash.start == flash.start
        && loader.flash.contains(flash)
        && regions.first().is_some_and(|r| r.0 == 0)
        && regions.iter().enumerate().all(|(i, &(offset, unit))| {
            let end = regions.get(i + 1).map_or(flash.size, |r| r.0);
            offset < end
                && end <= flash.size
                && unit >= 2
                && unit.is_power_of_two()
                && (u64::from(flash.start) + u64::from(offset)).is_multiple_of(unit.into())
                && (u64::from(flash.start) + u64::from(end)).is_multiple_of(unit.into())
        })
        && loader
            .regions
            .iter()
            .copied()
            .take_while(|&(offset, _)| offset < flash.size)
            .eq(regions.iter().copied())
}

pub struct DebugTarget {
    part: u16,
    bank: Bank,
    loader: Loader,
    ram: Range,
    stack_bytes: u32,
    signature_ram: Option<u32>,
}

impl DebugTarget {
    pub fn resolve(catalog: &Catalog, device: &Device, bank: &Bank) -> Option<Self> {
        let flash = Range::new(bank.start, bank.size?).ok()?;
        let (part, signature_ram) = mcu::registry()?.select(
            bank_source(bank)?,
            &device.vendor,
            &device.name,
            flash.size / 1024,
        )?;
        let policy = mcu::policy(part)?;
        let algorithm = policy.algorithm;
        if bank.stm32f1_device_id().is_some_and(|id| id != part)
            || algorithm.loader_prefix.as_ref().is_some_and(|prefix| {
                if bank.is_pyocd() {
                    // pyOCD names one source file, while packs can bind a directory.
                    bank.loader != *prefix
                } else {
                    !bank.loader.starts_with(prefix)
                }
            })
            || (algorithm.exact_ram && bank.ram?.size != signature_ram? * 1024)
        {
            return None;
        }
        if device.ap != 0
            || device.processor.is_some()
            || device.core != algorithm.core.name()
            || flash.start != policy.controller.flash_base()
            || device.physical_start(bank.start) != bank.start
            || !flash.size.is_multiple_of(1024)
            || !policy.accepts(flash.size / 1024)
            || !matches!(
                bank.ownership,
                FlashOwnership::Unknown | FlashOwnership::Disabled
            )
        {
            return None;
        }
        let regions = algorithm.regions_for(flash.size);
        let mut loader = catalog.loader(bank).ok()?;
        if !geometry(&loader, flash, regions) {
            return None;
        }
        let declared = bank.ram?;
        if declared.start != algorithm.ram_base {
            return None;
        }
        if let Some(substitute) = algorithm.substitute {
            let raw: &[u8] = match substitute {
                Substitute::At415Small => {
                    include_bytes!("../../../desktop/assets/page-debug/ProbeX-AT32F415-1K.FLM")
                }
                Substitute::At415Large => {
                    include_bytes!("../../../desktop/assets/page-debug/ProbeX-AT32F415-2K.FLM")
                }
                Substitute::Ftfa => {
                    include_bytes!("../../../desktop/assets/page-debug/ProbeX-KL25-128.FLM")
                }
                Substitute::Sector => sector_asset(&algorithm.name)?,
                Substitute::F0Small => {
                    include_bytes!("../../../desktop/assets/stm32f0-debug/ProbeX-STM32F0-1K.FLM")
                }
                Substitute::F0Large => {
                    include_bytes!("../../../desktop/assets/stm32f0-debug/ProbeX-STM32F0-2K.FLM")
                }
            };
            loader = Loader::parse(raw).ok()?;
            if !geometry(&loader, flash, regions) {
                return None;
            }
        }
        let (ram, stack_bytes) = match algorithm.workspace {
            Some([offset, len, stack]) => (
                Range::new(declared.start.checked_add(offset)?, len).ok()?,
                stack,
            ),
            None => (declared, default_stack(&loader, Some(declared))),
        };
        if !declared.contains(ram)
            || !approved(&policy, &loader)
            || regions
                .iter()
                .any(|&(_, unit)| !unit.is_multiple_of(loader.page))
        {
            return None;
        }
        loader.flash = flash;
        loader.regions.truncate(regions.len());
        let layout = Layout::new(&loader, ram, stack_bytes).ok()?;
        if matches!(algorithm.substitute, Some(Substitute::Sector))
            && (layout.buffer != algorithm.ram_base + 2048 || loader.page != 1024)
        {
            return None;
        }
        if layout.ram.size > 4096 || layout.ram.overlaps(flash) {
            return None;
        }

        Some(Self {
            part,
            bank: bank.clone(),
            loader,
            ram,
            stack_bytes,
            signature_ram,
        })
    }
    /// Revalidate a replacement before considering it for this binding.
    pub fn accepts_loader(&self, candidate: &Loader) -> bool {
        mcu::policy(self.part).is_some_and(|policy| approved(&policy, candidate))
            && geometry(candidate, self.loader.flash, &self.loader.regions)
    }
    pub fn part(&self) -> u16 {
        self.part
    }
    pub fn layout(&self) -> Result<Layout, String> {
        Layout::new(&self.loader, self.ram, self.stack_bytes)
    }
    pub fn loader(&self) -> &Loader {
        &self.loader
    }
    pub fn bank(&self) -> &Bank {
        &self.bank
    }
    pub fn accepts_density(&self, value: u32) -> bool {
        mcu::policy(self.part).is_some_and(|p| p.capacity(value) * 1024 == self.loader.flash.size)
            && self.signature_ram.is_none_or(|ram| ram == value >> 16)
    }
    pub fn configure(&self, settings: &mut Settings) {
        settings.ram = Some(self.ram);
        settings.stack_bytes = self.stack_bytes;
    }
    pub(super) fn work(
        &self,
        settings: &Settings,
        images: &[Segment],
    ) -> Result<FlashPlan, String> {
        let mut local = settings.clone();
        self.configure(&mut local);
        plan(&self.loader, &self.bank, images, &[], &local)
    }
}
