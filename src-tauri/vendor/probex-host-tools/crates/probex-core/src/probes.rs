// SPDX-License-Identifier: BSD-3-Clause

//! Finding a probe: the search, its cost, and how to pay it once.
//!
//! Split out of `usb.rs` when that file passed the length limit, and the seam is
//! a real one: this is *which device to talk to*, and `usb.rs` is *how to talk to
//! it*. They have different costs and different callers - a caller can resolve a
//! probe without ever opening a transport, and the daemon does exactly that so
//! that the search is paid once rather than once per attach.
//!
//! **The search is expensive**, and not because of anything here: see
//! [`UsbTransport::open_resolved`] for the measurement and the reason.

use nusb::MaybeFuture;

use crate::usb::{ProbeInfo, TransportError, LEGACY_PID, PID, VID};

fn is_probe_usb_id(vid: u16, pid: u16) -> bool {
    vid == VID && (pid == PID || pid == LEGACY_PID)
}

pub fn list_probes() -> Result<Vec<ProbeInfo>, TransportError> {
    let devices = nusb::list_devices()
        .wait()
        .map_err(|error| TransportError::Enumeration(error.to_string()))?;
    Ok(devices
        .filter(|device| is_probe_usb_id(device.vendor_id(), device.product_id()))
        .map(|device| ResolvedProbe(device).description())
        .collect())
}

/// The highest PID the probe's Boot ROM answers on.
///
/// **The Boot ROM's PID is below 100; running firmware uses `0x8003` or the
/// transitional `0xe001` PID.** Other `0x34b7` products are not probe firmware.
/// The extraction's tooling scans
/// `0x0001..0xFFFE`, and on a bench with another HPM board in that range it finds
/// the wrong device - measured: a CherryUSB CMSIS-DAP board at `0x8001` was
/// picked and firmware was written at it forty times. It failed forty times,
/// which was luck and not design.
pub const BOOT_ROM_PID_MAX: u16 = 99;

/// The Boot ROM PID, if the probe is in ISP mode.
///
/// `Ok(Some(pid))` when exactly one is present, `Ok(None)` when none is, and an
/// error when more than one is - because `rom_host` identifies a device by
/// `vid,pid` alone and cannot be told which of two identical ones to write to.
pub fn boot_rom_pid() -> Result<Option<u16>, TransportError> {
    let devices = nusb::list_devices()
        .wait()
        .map_err(|error| TransportError::Enumeration(error.to_string()))?;
    let mut found: Vec<u16> = devices
        .filter(|device| device.vendor_id() == VID && device.product_id() <= BOOT_ROM_PID_MAX)
        .map(|device| device.product_id())
        .collect();
    found.sort_unstable();
    found.dedup();
    match found.as_slice() {
        [] => Ok(None),
        [pid] => Ok(Some(*pid)),
        many => Err(TransportError::AutoScanAmbiguous {
            candidates: many
                .iter()
                .map(|pid| format!("{VID:04x}:{pid:04x}"))
                .collect::<Vec<_>>()
                .join(", "),
        }),
    }
}

/// Whether the probe is running its firmware again.
pub fn firmware_present() -> bool {
    list_probes()
        .map(|probes| !probes.is_empty())
        .unwrap_or(false)
}

/// A probe that has been found, so that opening it does not search again.
///
/// **Opaque on purpose.** What is inside is `nusb`'s snapshot of the device, and
/// nothing outside this module has any business reading it - what a caller does
/// with a `ResolvedProbe` is hand it back to [`UsbTransport::open_resolved`].
#[derive(Clone)]
pub struct ResolvedProbe(nusb::DeviceInfo);

impl ResolvedProbe {
    /// Inventory metadata from the same enumeration, without opening USB or
    /// searching again when the daemon also needs to remember this device.
    #[must_use]
    pub fn description(&self) -> ProbeInfo {
        let device = &self.0;
        let bus_id = device.bus_id().to_owned();
        let address = device.device_address();
        ProbeInfo {
            id: format!("{bus_id}:{address}"),
            label: device.product_string().unwrap_or("HPM Prober").to_owned(),
            vendor_id: VID,
            product_id: device.product_id(),
            bus_id,
            address,
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            port_path: device.port_chain().to_vec(),
            #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
            port_path: Vec::new(),
            speed: device.speed().map(|speed| format!("{speed:?}")),
            manufacturer: device.manufacturer_string().map(str::to_owned),
            product: device.product_string().map(str::to_owned),
            serial_number: device.serial_number().map(str::to_owned),
        }
    }

    /// The device `nusb` found, for the transport that opens it.
    pub(crate) fn info(&self) -> &nusb::DeviceInfo {
        &self.0
    }

    /// `bus:address`, the same identity `probe_id` takes.
    #[must_use]
    pub fn id(&self) -> String {
        format!("{}:{}", self.0.bus_id(), self.0.device_address())
    }

    /// Physical USB attachment, stable across address and RAM-firmware changes.
    /// This identifies the probe port, not the target board or its firmware.
    pub fn recovery_identity(&self) -> String {
        format!(
            "{:04x}:{}:{:?}",
            self.0.vendor_id(),
            self.0.bus_id(),
            self.0.port_chain()
        )
    }
}

/// Every probe this host can see, resolved in **one** search.
///
/// The caller that needs to choose between them - "any" means "the only one",
/// and a daemon that picks has answered a question nobody asked - needs the whole
/// list, and it needs it without a second enumeration behind it.
pub fn resolve_all() -> Result<Vec<ResolvedProbe>, TransportError> {
    let devices = nusb::list_devices()
        .wait()
        .map_err(|error| TransportError::Enumeration(error.to_string()))?;
    Ok(devices
        .filter(|device| is_probe_usb_id(device.vendor_id(), device.product_id()))
        .map(ResolvedProbe)
        .collect())
}

/// Find a probe and remember it, so the search is paid once.
///
/// **This is the expensive half of opening** - see
/// [`UsbTransport::open_resolved`] for what it costs and why. A caller that
/// opens the same probe more than once, or that wants the search off a
/// debugger's critical path, holds one of these between openings.
pub fn resolve_probe(probe_id: &str) -> Result<ResolvedProbe, TransportError> {
    let info = nusb::list_devices()
        .wait()
        .map_err(|error| TransportError::Enumeration(error.to_string()))?
        .find(|device| {
            is_probe_usb_id(device.vendor_id(), device.product_id())
                && (probe_id == "any"
                    || format!("{}:{}", device.bus_id(), device.device_address()) == probe_id)
        })
        .ok_or_else(|| TransportError::NotFound(probe_id.to_owned()))?;
    Ok(ResolvedProbe(info))
}

pub fn auto_select_probe() -> Result<ProbeInfo, TransportError> {
    let probes = list_probes()?;
    match probes.as_slice() {
        [] => Err(TransportError::AutoScanNotFound),
        [probe] => Ok(probe.clone()),
        _ => Err(TransportError::AutoScanAmbiguous {
            candidates: probes
                .iter()
                .map(|probe| probe.id.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::is_probe_usb_id;

    #[test]
    fn accepts_current_and_legacy_probe_ids_only() {
        assert!(is_probe_usb_id(0x34b7, 0x8003));
        assert!(is_probe_usb_id(0x34b7, 0xe001));
        assert!(!is_probe_usb_id(0x34b7, 0x8001));
        assert!(!is_probe_usb_id(0x34b7, 0x0009));
        assert!(!is_probe_usb_id(0x1234, 0x8003));
    }
}
