// SPDX-License-Identifier: BSD-3-Clause
//! GDB-specific extension of a Cortex-M catalog profile.

use probex_cortex::{
    profile::Profile,
    programmer::{FlashMethod, Settings},
    Range,
};

use super::gdb;

pub trait ProfileGdbExt {
    fn gdb_target(
        &self,
        settings: Settings,
        enable_flash: bool,
        bank: Option<u32>,
    ) -> Result<gdb::Target, String>;
}

impl ProfileGdbExt for Profile {
    fn gdb_target(
        &self,
        mut settings: Settings,
        enable_flash: bool,
        bank: Option<u32>,
    ) -> Result<gdb::Target, String> {
        let device = self.device();
        let mut protected = device.flash_regions.clone();
        protected.extend(
            device
                .banks
                .iter()
                .filter_map(|bank| Range::new(bank.start, bank.size?).ok()),
        );
        protected.extend(device.dfp_flash.iter().map(|flash| flash.region));
        let bindings = enable_flash
            .then(|| self.bindings(&mut settings, bank, None, None))
            .transpose()?;
        let memory_ap = match bindings
            .as_ref()
            .and_then(|list| list.first())
            .map(|b| &b.method)
        {
            Some(FlashMethod::Flm(loader, _)) => loader.fixed.map(|fixed| fixed.memory_ap),
            _ => None,
        };
        gdb::Target::from_bindings(settings, memory_ap, bindings, protected)
    }
}
