// SPDX-License-Identifier: BSD-3-Clause
use probex_cortex::{
    programmer::{self, CortexSecurityState, Settings},
    Catalog, Range,
};
use std::collections::HashSet;

#[test]
fn reviewed_flash_geometry() {
    let catalog = Catalog::bundled_shared();
    let mut expected: HashSet<_> = include_str!("../../scripts/dfp-review/targets.tsv")
        .lines()
        .skip(1)
        .map(|line| line.split('\t').collect::<Vec<_>>())
        .filter(|row| row[6] != "-")
        .map(|row| {
            (
                row[1],
                row[2],
                row[3],
                row[4],
                row[5].parse::<u8>().unwrap(),
                row[6],
            )
        })
        .collect();
    assert_eq!(expected.len(), 1514);
    for device in &catalog.devices {
        for bank in &device.banks {
            let key = (
                device.vendor.as_str(),
                device.name.as_str(),
                device.core.as_str(),
                device.processor.as_deref().unwrap_or(""),
                device.ap,
                bank.name.as_str(),
            );
            if !expected.remove(&key) {
                continue;
            }
            let loader = catalog.loader(bank).unwrap();
            let flash = Range::new(bank.start, bank.size.unwrap()).unwrap();
            let ram = bank.ram.unwrap();
            assert!(
                device.flash_regions.iter().any(|r| r.contains(flash)),
                "{key:?}"
            );
            assert!(
                device.ram_regions.iter().any(|r| r.contains(ram)),
                "{key:?}"
            );
            let mut settings = Settings {
                security_state: Some(CortexSecurityState::Disabled),
                debugger: String::new(),
                core: device.core.clone(),
                clock_hz: 1_000_000,
                link: Default::default(),
                cpu_hz: 0,
                ap: device.ap,
                ram: bank.ram,
                stack_bytes: programmer::default_stack(&loader, bank.ram),
                script: None,
                dfp_inputs: Default::default(),
            };
            assert_eq!(
                programmer::flm_geometry(&loader, bank, &settings),
                Ok(flash),
                "{key:?}"
            );
            // Walk every erase unit, including transitions in nonuniform devices.
            let mut cursor = u64::from(bank.start);
            while cursor < flash.end() {
                let sector = loader.sector(cursor as u32).unwrap();
                assert_eq!(u64::from(sector.start), cursor, "{key:?}");
                assert!(flash.contains(sector), "{key:?}");
                assert_eq!(
                    loader.sector((sector.end() - 1) as u32),
                    Ok(sector),
                    "{key:?}"
                );
                cursor = sector.end();
            }
            // A buffer starting inside RAM can still run off its end.
            settings.ram = Some(Range::new((ram.end() - 16) as u32, ram.size).unwrap());
            assert!(
                programmer::flm_geometry(&loader, bank, &settings)
                    .unwrap_err()
                    .contains("work RAM"),
                "{key:?}"
            );
        }
    }
    assert!(expected.is_empty(), "{expected:?}");
}
