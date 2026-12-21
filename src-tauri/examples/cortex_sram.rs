// SPDX-License-Identifier: BSD-3-Clause
//! cargo run --locked --manifest-path src-tauri/Cargo.toml --example cortex_sram -- DIR
//! DIR contains Vendor.Pack.pdsc files. This tool never loads a pack executable.
use probex_cortex::catalog::{is_cortex_m, Catalog, Device};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::PathBuf,
};

fn key(d: &Device) -> (&str, &str, &str, &str, u8) {
    (
        &d.vendor,
        &d.name,
        &d.core,
        d.processor.as_deref().unwrap_or(""),
        d.ap,
    )
}

fn main() -> Result<(), String> {
    let dir = PathBuf::from(env::args_os().nth(1).ok_or("Missing PDSC directory")?);
    let catalog = Catalog::bundled();
    let targets: BTreeMap<_, _> = catalog
        .devices
        .iter()
        .filter(|d| is_cortex_m(&d.core))
        .map(|d| (key(d), d))
        .collect();
    let mut selected = BTreeMap::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_none_or(|s| s != "pdsc") {
            continue;
        }
        let id = path
            .file_stem()
            .unwrap()
            .to_str()
            .ok_or("Invalid PDSC name")?;
        for d in Catalog::pdsc_inventory(&path)? {
            let Some(&target) = targets.get(&key(&d)) else {
                continue;
            };
            if let Some(file) = target
                .pack_url
                .as_deref()
                .and_then(|u| u.rsplit('/').next())
            {
                if file.ends_with(".pack") && !file.starts_with(&format!("{id}.")) {
                    continue;
                }
            }
            let mut spans = BTreeSet::new();
            for r in &d.ram_regions {
                // Some packs advertise the entire address space as IRAM, or
                // include external bus apertures. Never authorize these as SRAM.
                if r.size >= 0x1000000
                    || r.end() > 0xe0000000
                    || target.flash_regions.iter().any(|f| f.overlaps(*r))
                {
                    continue;
                }
                spans.insert((r.start, r.size));
            }
            if spans.is_empty() {
                continue;
            }
            if let Some((previous, old)) =
                selected.insert(key(target), (id.to_owned(), spans.clone()))
            {
                if old != spans {
                    return Err(format!(
                        "Conflicting RAM for {} in {previous} and {id}",
                        d.name
                    ));
                }
                selected.insert(key(target), (previous.min(id.to_owned()), spans));
            }
        }
    }
    let mut groups = BTreeMap::new();
    for ((vendor, name, core, proc, ap), (source, spans)) in selected {
        groups
            .entry((vendor, core, proc, ap, source, spans))
            .or_insert_with(Vec::new)
            .push(name);
    }
    for ((vendor, core, processor, ap, source, ranges), names) in groups {
        println!(
            "{}",
            serde_json::json!({"vendor":vendor,"core":core,"processor":processor,"ap":ap,"source":source,"ranges":ranges,"names":names})
        );
    }
    Ok(())
}
