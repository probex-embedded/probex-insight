// SPDX-License-Identifier: BSD-3-Clause

//! Turning an enumerated probe into the identity the contract describes.

use std::collections::HashMap;

use probex_proto::{ProbeHandle, ProbeInfo, ProbeKey, UsbLocation};

use crate::errors::SessionError;

/// The standard firmware assigns these fixed serials by probe type.
const PLACEHOLDER_SERIALS: &[&str] = &[
    "PROBER0001",
    "PROBEXOB0001",
    "PROBEXPRO0001",
    "PROBEXMINI0001",
];

/// Report a USB serial only if it can actually distinguish two probes.
pub(crate) fn trustworthy_serial(serial: Option<String>) -> Option<String> {
    serial.filter(|value| {
        if value.trim().is_empty() {
            return false;
        }
        let suffix = value
            .rsplit_once('-')
            .map_or(value.as_str(), |(_, suffix)| suffix);
        !PLACEHOLDER_SERIALS
            .iter()
            .any(|placeholder| suffix.eq_ignore_ascii_case(placeholder))
    })
}

/// Derive stable keys, downgrading duplicate serials to topology or address identity.
pub fn probe_keys(probes: &[probex_core::ProbeInfo]) -> Vec<ProbeKey> {
    let mut serial_counts = HashMap::<String, usize>::new();
    for serial in probes
        .iter()
        .filter_map(|probe| trustworthy_serial(probe.serial_number.clone()))
    {
        *serial_counts.entry(serial).or_default() += 1;
    }
    probes
        .iter()
        .map(|probe| {
            let serial = trustworthy_serial(probe.serial_number.clone())
                .filter(|serial| serial_counts.get(serial) == Some(&1));
            if let Some(serial) = serial {
                ProbeKey::Serial(serial)
            } else if !probe.port_path.is_empty() {
                ProbeKey::Topology {
                    vid: probe.vendor_id,
                    bus: probe.bus_id.clone(),
                    port_path: probe.port_path.clone(),
                }
            } else {
                ProbeKey::Ephemeral {
                    vid: probe.vendor_id,
                    bus: probe.bus_id.clone(),
                    address: probe.address,
                }
            }
        })
        .collect()
}

/// Resolve a handle, an exact USB serial, or an unambiguous `any` in one inventory.
pub fn select_probe_index(probes: &[ProbeInfo], selector: &str) -> Result<usize, SessionError> {
    if selector != "any" {
        if let Some(index) = probes.iter().position(|probe| probe.handle.0 == selector) {
            return Ok(index);
        }
    }

    let matches: Vec<_> = probes
        .iter()
        .enumerate()
        .filter(|(_, probe)| selector == "any" || probe.serial.as_deref() == Some(selector))
        .collect();
    match matches.as_slice() {
        [(index, _)] => Ok(*index),
        [] => Err(SessionError::ProbeNotFound {
            probe: selector.to_owned(),
        }),
        _ => Err(SessionError::ProbeAmbiguous {
            candidates: matches
                .iter()
                .map(|(_, probe)| probe.handle.0.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        }),
    }
}

/// Convert an enumerated probe into the identity the contract describes.
pub fn describe_probe(probe: probex_core::ProbeInfo) -> ProbeInfo {
    ProbeInfo {
        handle: ProbeHandle(probe.id.clone()),
        usb: UsbLocation {
            vid: probe.vendor_id,
            pid: probe.product_id,
            bus: probe.bus_id,
            address: probe.address,
            port_path: probe.port_path,
        },
        product: probe.product,
        serial: trustworthy_serial(probe.serial_number),
        firmware: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn probe(address: u8, serial: &str) -> ProbeInfo {
        ProbeInfo {
            handle: ProbeHandle(format!("001:{address}")),
            usb: UsbLocation {
                vid: 0x34b7,
                pid: 0x8003,
                bus: "001".into(),
                address,
                port_path: vec![],
            },
            product: None,
            serial: trustworthy_serial(Some(serial.into())),
            firmware: None,
        }
    }

    #[test]
    fn serial_selects_the_current_address_and_refuses_duplicates() {
        let original = [probe(17, "LITE-A"), probe(18, "LITE-B")];
        let replugged = [probe(18, "LITE-B"), probe(26, "LITE-A")];
        assert_eq!(select_probe_index(&original, "LITE-A").unwrap(), 0);
        assert_eq!(select_probe_index(&replugged, "LITE-A").unwrap(), 1);
        assert_eq!(select_probe_index(&replugged, "001:18").unwrap(), 0);

        let duplicates = [probe(26, "LITE-A"), probe(29, "LITE-A")];
        assert!(matches!(
            select_probe_index(&duplicates, "LITE-A"),
            Err(SessionError::ProbeAmbiguous { candidates }) if candidates == "001:26, 001:29"
        ));
        assert!(matches!(
            select_probe_index(&[probe(30, "PROBER0001")], "PROBER0001"),
            Err(SessionError::ProbeNotFound { .. })
        ));
    }

    #[test]
    fn branded_placeholder_serials_are_not_unique() {
        for serial in [
            "PROBER0001",
            "PROBEXOB0001",
            "PROBEXPRO0001",
            "PROBEXMINI0001",
            "Probe X OB-PROBER0001",
            "Probe X Pro-PROBER0001",
            "Probe X Mini-PROBER0001",
        ] {
            assert_eq!(trustworthy_serial(Some(serial.into())), None);
        }
        for serial in ["PROBEXPLUS01", "PROBEXMINI01", "PROBEXOB0002"] {
            assert_eq!(
                trustworthy_serial(Some(serial.into())).as_deref(),
                Some(serial)
            );
        }
    }

    #[test]
    fn probe_keys_use_unique_serials_then_topology_then_address() {
        let mut first = probe(17, "PXOB-8B645F04");
        let mut second = probe(18, "PXLITE-FB71D740");
        let mut duplicate_a = probe(19, "DUP-0001");
        let mut duplicate_b = probe(20, "DUP-0001");
        for (probe, path) in [
            (&mut first, vec![4, 2]),
            (&mut second, vec![4, 3]),
            (&mut duplicate_a, vec![4, 4]),
            (&mut duplicate_b, vec![4, 5]),
        ] {
            probe.usb.port_path = path;
        }
        let mut ephemeral = probe(21, "PROBER0001");
        ephemeral.usb.port_path.clear();
        let keys = probe_keys(&[
            probe_core(first),
            probe_core(second),
            probe_core(duplicate_a),
            probe_core(duplicate_b),
            probe_core(ephemeral),
        ]);
        assert!(matches!(&keys[0], ProbeKey::Serial(serial) if serial == "PXOB-8B645F04"));
        assert!(matches!(&keys[2], ProbeKey::Topology { port_path, .. } if port_path == &[4, 4]));
        assert!(matches!(&keys[4], ProbeKey::Ephemeral { address: 21, .. }));
        assert!(keys[0].replug_stable());
        assert!(!keys[4].replug_stable());
    }

    fn probe_core(probe: ProbeInfo) -> probex_core::ProbeInfo {
        probex_core::ProbeInfo {
            id: probe.handle.0,
            label: String::new(),
            vendor_id: probe.usb.vid,
            product_id: probe.usb.pid,
            bus_id: probe.usb.bus,
            address: probe.usb.address,
            port_path: probe.usb.port_path,
            speed: None,
            manufacturer: None,
            product: probe.product,
            serial_number: probe.serial,
        }
    }
}
