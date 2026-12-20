// SPDX-License-Identifier: BSD-3-Clause
//! Export script-free devices through the same pack parser used by Desktop.
use probex_cortex::Catalog;
use std::{env, io, path::PathBuf};

fn main() -> Result<(), String> {
    let mut args = env::args().skip(1);
    let path = args.next().ok_or("expected a DFP path")?;
    // Some packs include unrelated EEPROM or board algorithms. Only validate
    // loaders requested by the review manifest when a selection is supplied.
    let selected: std::collections::HashSet<_> = args.collect();
    let catalog = Catalog::open(&PathBuf::from(path))?;
    for device in &catalog.devices {
        if device.script.is_some() || device.dfp_flash_error.is_some() {
            return Err(format!("{} requires manual review", device.name));
        }
        for bank in &device.banks {
            if selected.is_empty() || selected.contains(bank.name.as_str()) {
                catalog.loader(bank)?;
            }
        }
    }
    serde_json::to_writer(io::stdout(), &catalog.devices).map_err(|e| e.to_string())
}
