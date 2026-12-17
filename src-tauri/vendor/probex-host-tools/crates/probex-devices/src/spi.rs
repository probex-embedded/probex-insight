// SPDX-License-Identifier: BSD-3-Clause

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::{
    thread,
    time::{Duration, Instant},
};

use probex_core::util::Progress;
use probex_runtime::RuntimeClient;
use probex_runtime::{PeripheralPort, SpiPort};

use crate::spi_sfdp as sfdp;

const SPI_INSTANCE: u8 = 0;
const BEGIN: u8 = 1;
const END: u8 = 2;
const NO_SELECT: u8 = 4;
const PAGE: usize = 256;
const MT25QL01G: [u8; 3] = [0x20, 0xba, 0x21];
const MT25QU128: [u8; 3] = [0x20, 0xbb, 0x18];
const MT25QU256: [u8; 3] = [0x20, 0xbb, 0x19];
const MT25QU512: [u8; 3] = [0x20, 0xbb, 0x20];
const MT25QU01G: [u8; 3] = [0x20, 0xbb, 0x21];
const MT25QU02G: [u8; 3] = [0x20, 0xbb, 0x22];

#[derive(Clone, Debug, serde::Deserialize)]
pub struct FlashChip {
    pub vendor: String,
    pub model: String,
    pub id: Option<[u8; 3]>,
    pub capacity: u32,
    pub sector: u32,
    erase: u8,
    four_byte: bool,
    pub voltage: Option<(u16, u16)>,
    pub nominal_voltage_mv: Option<u16>,
    pub nominal_io_mv: Option<u16>,
    pub source: Option<String>,
    pub catalog_source: Option<String>,
    pub jedec_source: Option<String>,
    #[serde(default)]
    pub requires_sfdp: bool,
    #[serde(skip)]
    page_size: Option<usize>,
    #[serde(skip)]
    dedicated_4b: bool,
}

impl FlashChip {
    pub fn board_nor(model: &str, id: [u8; 3], capacity: u32, voltage: Option<(u16, u16)>) -> Self {
        // Use dedicated instructions without changing the NOR's address mode.
        let (sector, erase) = match (id, capacity) {
            (MT25QU128, 0x0100_0000) => (65536, 0xd8),
            ([0xef, 0x40, 0x19], 0x0200_0000) | (MT25QL01G, 0x0800_0000) => (4096, 0x21),
            (MT25QU256, 0x0200_0000)
            | (MT25QU512, 0x0400_0000)
            | (MT25QU01G, 0x0800_0000)
            | (MT25QU02G, 0x1000_0000) => (65536, 0xdc),
            _ => (4096, 0x20),
        };
        Self {
            vendor: match id[0] {
                0x20 => "Micron",
                0xef => "Winbond",
                0xc8 => "GigaDevice",
                0xc2 => "Macronix",
                0x0b => "XTX",
                _ => "",
            }
            .into(),
            model: model.into(),
            id: Some(id),
            capacity,
            sector,
            erase,
            four_byte: false,
            voltage,
            nominal_voltage_mv: None,
            nominal_io_mv: None,
            source: None,
            catalog_source: None,
            jedec_source: None,
            requires_sfdp: false,
            page_size: None,
            dedicated_4b: matches!(erase, 0x21 | 0xdc),
        }
    }

    pub fn has_status_controls(&self) -> bool {
        self.vendor == "Winbond" && self.model == "W25Q128JV" && self.id == Some([0xef, 0x40, 0x18])
    }

    fn address(&self, op: u8, value: u32) -> Vec<u8> {
        let bytes = value.to_be_bytes();
        let mut command = vec![op];
        command.extend_from_slice(if self.four_byte || self.dedicated_4b {
            &bytes
        } else {
            &bytes[1..]
        });
        command
    }

    fn end(&self, first: u32, len: usize) -> Result<u32, String> {
        u32::try_from(len)
            .ok()
            .filter(|&len| len != 0)
            .and_then(|len| first.checked_add(len))
            .filter(|&end| end <= self.capacity)
            .ok_or_else(|| {
                format!(
                    "Range lies outside {} ({} bytes)",
                    self.model, self.capacity
                )
            })
    }
}

#[cfg(feature = "bundled-assets")]
pub fn chips() -> &'static [FlashChip] {
    static CHIPS: std::sync::OnceLock<Vec<FlashChip>> = std::sync::OnceLock::new();
    CHIPS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../desktop/assets/spi-nor-devices.json"))
            .expect("bundled SPI NOR catalog")
    })
}

#[cfg(feature = "bundled-assets")]
pub fn matching(id: [u8; 3]) -> impl Iterator<Item = &'static FlashChip> {
    chips().iter().filter(move |chip| chip.id == Some(id))
}

#[cfg(feature = "bundled-assets")]
pub fn search_models<'a>(
    vendor: Option<&'a str>,
    query: &str,
) -> impl Iterator<Item = (usize, &'static FlashChip)> + 'a {
    let query = query.trim().to_ascii_lowercase();
    let jedec: String = query
        .split(|c: char| c.is_ascii_whitespace() || matches!(c, ':' | '-'))
        .map(|part| part.strip_prefix("0x").unwrap_or(part))
        .collect();
    let jedec =
        (!jedec.is_empty() && jedec.bytes().all(|b| b.is_ascii_hexdigit())).then_some(jedec);
    chips().iter().enumerate().filter(move |(_, chip)| {
        vendor.is_none_or(|vendor| chip.vendor == vendor)
            && (query.is_empty()
                || chip.model.to_ascii_lowercase().contains(&query)
                || jedec.as_ref().is_some_and(|query| {
                    chip.id
                        .is_some_and(|[m, t, d]| format!("{m:02x}{t:02x}{d:02x}").contains(query))
                }))
    })
}

#[derive(Clone, Debug)]
pub struct Discovery {
    pub id: [u8; 3],
    pub sfdp: Result<Option<sfdp::Sfdp>, String>,
}

impl Discovery {
    #[cfg(feature = "bundled-assets")]
    pub fn programming_chip(&self, selected: Option<&FlashChip>) -> Result<FlashChip, String> {
        if let Some(chip) = selected {
            if chip.id.is_some_and(|id| id != self.id) {
                return Err(format!(
                    "{} does not match JEDEC {:02X?}",
                    chip.model, self.id
                ));
            }
        }
        let geometry = |chip: &FlashChip| (chip.capacity, chip.sector, chip.erase, chip.four_byte);
        let mut known_voltage: Option<(u16, u16)> = None;
        for candidate in matching(self.id).filter(|_| selected.is_none()) {
            if let Some(range) = candidate.voltage {
                let (min, max) =
                    known_voltage.map_or(range, |prev| (prev.0.max(range.0), prev.1.min(range.1)));
                if min > max {
                    return Err(
                        "JEDEC ID matches different supply ranges. Select the exact Flash model."
                            .into(),
                    );
                }
                known_voltage = Some((min, max));
            }
        }
        let live = self.sfdp.as_ref().ok().and_then(Option::as_ref);
        let mut catalog = matching(self.id).filter(|chip| !chip.requires_sfdp);
        let base = selected.or_else(|| {
            let first = catalog.next()?;
            catalog
                .all(|chip| geometry(chip) == geometry(first))
                .then_some(first)
        });
        if let (Some(chip), Some(live)) = (base, live) {
            if live.capacity != chip.capacity {
                return Err(format!(
                    "SFDP capacity differs from {} ({} bytes)",
                    chip.model, chip.capacity
                ));
            }
        }
        let direct_geometry = base.filter(|chip| !chip.requires_sfdp && chip.id.is_some());
        if let Some(chip) = direct_geometry
            .filter(|_| selected.is_some() || live.is_none_or(|sfdp| sfdp.program_erase.is_none()))
        {
            let mut resolved = chip.clone();
            resolved.voltage = known_voltage.or(resolved.voltage);
            return Ok(resolved);
        }

        let live = self
            .sfdp
            .as_ref()
            .map_err(Clone::clone)?
            .as_ref()
            .ok_or_else(|| format!("No programming geometry for JEDEC {:02X?}", self.id))?;
        let erase = live
            .program_erase
            .ok_or("SFDP reports an unsupported erase map or addressing mode")?;
        Ok(FlashChip {
            vendor: selected.map_or_else(String::new, |chip| chip.vendor.clone()),
            model: selected.map_or_else(|| "SFDP".to_owned(), |chip| chip.model.clone()),
            id: Some(self.id),
            capacity: live.capacity,
            sector: erase.size,
            erase: erase.opcode,
            four_byte: false,
            dedicated_4b: live.address_bytes == 4,
            voltage: selected.and_then(|chip| chip.voltage).or(known_voltage),
            nominal_voltage_mv: selected.and_then(|chip| chip.nominal_voltage_mv),
            nominal_io_mv: selected.and_then(|chip| chip.nominal_io_mv),
            source: None,
            catalog_source: None,
            jedec_source: None,
            requires_sfdp: false,
            page_size: live.page.map(|page| page as usize),
        })
    }
}

pub struct Bus {
    cancel: Option<Arc<AtomicBool>>,
    session: SpiPort,
    tx_max: usize,
    rx_max: usize,
    open: bool,
    pub clock_hz: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Nor,
    Configuration0,
    Configuration3,
}

impl Mode {
    pub fn number(self) -> u8 {
        if self == Self::Configuration3 {
            3
        } else {
            0
        }
    }
}

#[derive(Clone, Copy)]
pub struct Capabilities {
    modes: u8,
    flags: u8,
    min_hz: u32,
    max_hz: u32,
    tx_max: usize,
    rx_max: usize,
}

impl Capabilities {
    pub fn from_probe(capability: probex_core::SpiCapabilities) -> Option<Self> {
        let caps = Self {
            modes: capability.mode_mask,
            flags: capability.flags,
            min_hz: capability.min_hz,
            max_hz: capability.max_hz,
            tx_max: usize::from(capability.max_tx).min(8176),
            rx_max: usize::from(capability.max_rx).min(8180),
        };
        (capability.instance == SPI_INSTANCE
            && capability.instance_mask & (1 << SPI_INSTANCE) != 0
            && caps.modes & 0x0f != 0
            && caps.min_hz != 0
            && caps.min_hz <= caps.max_hz
            && caps.tx_max >= 8
            && caps.rx_max >= 8)
            .then_some(caps)
    }

    pub fn read(session: &mut SpiPort) -> Result<Self, String> {
        let bytes = command(session, &[1], 16)?;
        let caps = Self {
            modes: bytes[1],
            flags: bytes[2],
            min_hz: u32::from_le_bytes(bytes[4..8].try_into().unwrap()),
            max_hz: u32::from_le_bytes(bytes[8..12].try_into().unwrap()),
            tx_max: usize::from(u16::from_le_bytes([bytes[12], bytes[13]])).min(8176),
            rx_max: usize::from(u16::from_le_bytes([bytes[14], bytes[15]])).min(8180),
        };
        if bytes[0] & (1 << SPI_INSTANCE) == 0
            || caps.min_hz == 0
            || caps.min_hz > caps.max_hz
            || caps.tx_max < 8
            || caps.rx_max < 8
        {
            return Err("SPI tunnel reported invalid capabilities".into());
        }
        Ok(caps)
    }

    pub fn has_config_gpio(self) -> bool {
        self.flags & 0x08 != 0
    }

    pub fn clocks(self, mode: Mode) -> Option<(u32, u32)> {
        let flags = if mode == Mode::Nor { 0x07 } else { 0x0f };
        (self.modes & (1 << mode.number()) != 0 && self.flags & flags == flags)
            .then_some((self.min_hz, self.max_hz))
    }
}

impl Bus {
    pub fn open_flash(
        runtime: &RuntimeClient,
        probe_selector: &str,
        hz: u32,
        chip: Option<&FlashChip>,
    ) -> Result<Self, String> {
        let voltage = chip
            .filter(|chip| chip.nominal_io_mv.is_none())
            .and_then(|chip| chip.voltage);
        Self::open_resolved(runtime, probe_selector, hz, Mode::Nor, voltage)
    }

    pub fn open_resolved(
        runtime: &RuntimeClient,
        probe_selector: &str,
        hz: u32,
        mode: Mode,
        voltage: Option<(u16, u16)>,
    ) -> Result<Self, String> {
        let session = runtime
            .open_spi_port(probe_selector, SPI_INSTANCE)
            .map_err(|error| error.to_string())?;
        Self::open_port(
            session,
            hz,
            mode,
            voltage.map(|limits| ("FPGA configuration bus", limits)),
        )
    }

    pub fn open_port(
        mut session: SpiPort,
        hz: u32,
        mode: Mode,
        voltage: Option<(&str, (u16, u16))>,
    ) -> Result<Self, String> {
        let caps = Capabilities::read(&mut session)?;
        let (min, _) = caps
            .clocks(mode)
            .filter(|&(min, max)| (min..=max).contains(&hz))
            .ok_or("Requested SPI mode, GPIO or frequency is unavailable")?;
        if let Some((name, limits)) = voltage {
            check_voltage_limits(&mut session, name, limits)?;
        }
        let mut request = vec![2];
        request.extend(hz.to_le_bytes());
        request.push(mode.number());
        let response = command(&mut session, &request, 4)?;
        let actual = u32::from_le_bytes(response.try_into().unwrap());
        let bus = Self {
            cancel: None,
            session,
            tx_max: caps.tx_max,
            rx_max: caps.rx_max,
            open: true,
            clock_hz: actual,
        };
        if actual > hz || actual < min || (mode != Mode::Nor && actual < 1_000_000) {
            return Err("SPI firmware did not apply a compatible clock".into());
        }
        Ok(bus)
    }

    pub fn set_cancel_flag(&mut self, cancel: Option<Arc<AtomicBool>>) {
        self.cancel = cancel;
    }

    fn check_cancel(&self) -> Result<(), String> {
        if self
            .cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            Err("Operation cancelled".into())
        } else {
            Ok(())
        }
    }

    pub fn close(&mut self) -> Result<(), String> {
        if self.open {
            command(&mut self.session, &[3], 0)?;
            self.open = false;
        }
        Ok(())
    }

    fn raw(&mut self, flags: u8, tx: &[u8], rx: usize) -> Result<Vec<u8>, String> {
        self.check_cancel()?;
        if tx.len() > self.tx_max || rx > self.rx_max {
            return Err("SPI transfer exceeds the negotiated limits".into());
        }
        let count = (rx as u16).to_le_bytes();
        let mut request = vec![0x10, flags, 0, count[0], count[1]];
        request.extend(tx);
        command(&mut self.session, &request, rx)
    }

    fn shift(&mut self, tx: &[u8], rx: usize) -> Result<Vec<u8>, String> {
        if tx.len() <= self.tx_max {
            return self.raw(BEGIN | END, tx, rx);
        }
        let chunks = tx.len().div_ceil(self.tx_max);
        for (i, chunk) in tx.chunks(self.tx_max).enumerate() {
            if i + 1 == chunks {
                return self.raw(END, chunk, rx);
            }
            self.raw(if i == 0 { BEGIN } else { 0 }, chunk, 0)?;
        }
        unreachable!("a long SPI transaction has at least two chunks")
    }

    pub fn device_id(&mut self) -> Result<[u8; 3], String> {
        self.shift(&[0xab], 0)?;
        thread::sleep(Duration::from_millis(1));
        let id: [u8; 3] = self.shift(&[0x9f], 3)?.try_into().unwrap();
        if matches!(id, [0, 0, 0] | [0xff, 0xff, 0xff]) {
            return Err("No SPI Flash response to JEDEC Read ID".into());
        }
        Ok(id)
    }

    pub fn discover(&mut self) -> Result<Discovery, String> {
        let id = self.device_id()?;
        let sfdp = sfdp::read(|address, count| {
            let mut out = Vec::with_capacity(count);
            while out.len() < count {
                let position = address + out.len() as u32;
                let [_, high, mid, low] = position.to_be_bytes();
                let request = [0x5a, high, mid, low, 0];
                out.extend(self.shift(&request, (count - out.len()).min(self.rx_max))?);
            }
            Ok(out)
        });
        Ok(Discovery { id, sfdp })
    }

    fn require_chip(&mut self, chip: &FlashChip) -> Result<(), String> {
        let id = self.device_id()?;
        if Some(id) != chip.id {
            return Err(format!(
                "{} expects JEDEC {:02X?}, got {id:02X?}",
                chip.model, chip.id
            ));
        }
        check_voltage(&mut self.session, chip)
    }

    fn status(&mut self, opcode: u8) -> Result<u8, String> {
        Ok(self.shift(&[opcode], 1)?[0])
    }

    fn ready(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if self.status(0x05)? & 1 == 0 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("SPI NOR remained busy".into());
            }
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.ready()?;
        self.shift(&[0x06], 0)?;
        if self.status(0x05)? & 2 == 0 {
            return Err("SPI NOR did not set WEL".into());
        }
        self.shift(bytes, 0)?;
        self.ready()
    }

    pub fn qe(&mut self, chip: &FlashChip, enabled: bool) -> Result<bool, String> {
        if !chip.has_status_controls() {
            return Err("Select the exact W25Q128JV model to write its QE bit".into());
        }
        self.require_chip(chip)?;
        let previous = self.status(0x35)?;
        let desired = (previous & !2) | if enabled { 2 } else { 0 };
        if desired != previous {
            self.write(&[0x31, desired])?;
        }
        let active = self.status(0x35)? & 2 != 0;
        if active != enabled {
            return Err("SPI NOR QE read-back did not match".into());
        }
        Ok(active)
    }

    pub fn protect(
        &mut self,
        chip: &FlashChip,
        first: u32,
        length: u32,
        lock: bool,
    ) -> Result<(), String> {
        if !chip.has_status_controls() {
            return Err("Select the exact W25Q128JV model for region protection".into());
        }
        let end = chip.end(first, length as usize)?;
        self.require_chip(chip)?;
        if self.status(0x15)? & 4 == 0 {
            return Err(
                "WPS is clear. The selected device is using status-register protection".into(),
            );
        }
        let mut current = first;
        let mut blocks = Vec::new();
        while current < end {
            let boundary = if !(0x10000..chip.capacity - 0x10000).contains(&current) {
                0x1000
            } else {
                0x10000
            };
            if !current.is_multiple_of(boundary) || end - current < boundary {
                return Err("Range must cover complete device protection units (4 KiB at either end, 64 KiB elsewhere)".into());
            }
            blocks.push(current);
            current += boundary;
        }
        for block in blocks {
            self.write(&chip.address(if lock { 0x36 } else { 0x39 }, block))?;
            let locked = self.shift(&chip.address(0x3d, block), 1)?[0] & 1 != 0;
            if locked != lock {
                return Err(format!("Protection read-back failed at {block:#08x}"));
            }
        }
        Ok(())
    }

    fn read(&mut self, chip: &FlashChip, start: u32, len: usize) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity(len);
        while out.len() < len {
            let request = chip.address(
                if chip.dedicated_4b { 0x13 } else { 3 },
                start + out.len() as u32,
            );
            out.extend(self.shift(&request, (len - out.len()).min(self.rx_max))?);
        }
        Ok(out)
    }

    pub fn program(
        &mut self,
        chip: &FlashChip,
        start: u32,
        image: &[u8],
        report: impl FnMut(Progress),
    ) -> Result<(), String> {
        let end = chip.end(start, image.len())?;
        self.require_chip(chip)?;
        if matches!(
            chip.id,
            Some(MT25QL01G | MT25QU128 | MT25QU256 | MT25QU512 | MT25QU01G | MT25QU02G)
        ) {
            self.ready()?;
            // Micron SR BP[3:0] are bits 6, 4, 3 and 2.
            if self.status(0x05)? & 0x5c != 0 {
                return Err(format!("{} has block protection enabled", chip.model));
            }
        }
        let switch_address_width = chip.four_byte && self.status(0x15)? & 1 == 0;
        let result = (|| {
            if switch_address_width {
                self.ready()?;
                self.shift(&[0xb7], 0)?;
            }
            if chip.four_byte && self.status(0x15)? & 1 == 0 {
                return Err("SPI NOR did not enter 4-byte addressing".into());
            }
            self.program_sectors(chip, start, end, image, report)
        })();
        if switch_address_width {
            let cancel = self.cancel.take();
            let restore = self
                .ready()
                .and_then(|()| self.shift(&[0xe9], 0))
                .and_then(|_| {
                    if self.status(0x15)? & 1 != 0 {
                        return Err("SPI NOR did not restore 3-byte addressing".into());
                    }
                    Ok(())
                });
            self.cancel = cancel;
            return match (result, restore) {
                (Err(program), Err(restore)) => {
                    Err(format!("{program}. Address-mode restore: {restore}"))
                }
                (result, restore) => result.and(restore),
            };
        }
        result
    }

    pub fn program_epcs64(
        &mut self,
        image: &[u8],
        report: impl FnMut(Progress),
    ) -> Result<(), String> {
        const CAPACITY: u32 = 8 * 1024 * 1024;
        if image.len() != CAPACITY as usize {
            return Err("Select a full 8 MiB DE10-Nano EPCS64 image".into());
        }
        let id = self.shift(&[0x9f], 3)?;
        if !matches!(id.as_slice(), [0, 0, 0] | [0xff, 0xff, 0xff])
            || self.shift(&[0xab, 0, 0, 0], 2)? != [0x16, 0x16]
        {
            return Err("Expected an Altera EPCS64 (silicon ID 0x16)".into());
        }
        self.ready()?;
        if self.status(0x05)? & 0x3c != 0 {
            return Err("EPCS64 block protection is enabled".into());
        }
        let chip = FlashChip {
            model: "EPCS64".into(),
            vendor: "Altera".into(),
            id: None,
            sector: 64 * 1024,
            erase: 0xd8,
            ..FlashChip::board_nor("EPCS64", [0; 3], CAPACITY, None)
        };
        self.program_sectors(&chip, 0, CAPACITY, image, report)
    }

    pub fn program_pds_nor(
        &mut self,
        chip: &FlashChip,
        start: u32,
        image: &[u8],
        report: impl FnMut(Progress),
    ) -> Result<(), String> {
        let end = chip.end(start, image.len())?;
        self.require_chip(chip)?;
        self.ready()?;
        let sr1 = self.status(0x05)?;
        let protected = match chip.id {
            Some([0xef, 0x40, 0x18 | 0x19]) => {
                sr1 & 0x7c != 0 || self.status(0x35)? & 0x40 != 0 || self.status(0x15)? & 4 != 0
            }
            Some([0x0b, 0x40, 0x18]) => {
                // XT25F128B and F share an ID but place WPS in different registers.
                let sr3 = self.status(0x15)?;
                sr1 & 0x7c != 0 || self.status(0x35)? & 0x50 != 0 || (sr3 != 0xff && sr3 & 4 != 0)
            }
            Some([0xc8, 0x40, 0x18]) => sr1 & 0x7c != 0 || self.status(0x35)? & 0x40 != 0,
            Some([0xc2, 0x20, 0x18]) => sr1 & 0x3c != 0,
            _ => return Err("No protection profile for the selected PDS boot NOR".into()),
        };
        if protected {
            return Err(format!(
                "{} requires an unprotected array for PDS boot programming",
                chip.model
            ));
        }
        self.program_sectors(chip, start, end, image, report)
    }

    pub fn program_forgefpga_nor(
        &mut self,
        chip: &FlashChip,
        image: &[u8],
        report: impl FnMut(Progress),
    ) -> Result<(), String> {
        let end = chip.end(0, image.len())?;
        self.require_chip(chip)?;
        self.ready()?;
        let bp = self.status(0x05)? & 0x1c;
        let complement = self.status(0x35)? & 0x40 != 0;
        let protected = match chip.id {
            Some([0xef, 0x40, 0x14]) => bp != 0 || complement,
            Some([0x1f, 0x44, 0x08]) => bp != 0 || complement || self.status(0x15)? & 4 != 0,
            _ => return Err("Unknown ForgeFPGA NOR protection layout".into()),
        };
        if protected {
            return Err(format!("{} requires an unprotected array", chip.model));
        }
        self.program_sectors(chip, 0, end, image, report)?;
        self.close()
    }

    pub fn program_qorc_fpga(
        &mut self,
        chip: &FlashChip,
        image: &[u8],
        report: impl Fn(Progress),
    ) -> Result<(), String> {
        use crate::fpga::qorc::{metadata, APP_OFFSET, METADATA_OFFSET};

        let record = metadata(image)?;
        let end = chip.end(APP_OFFSET, image.len())?;
        let metadata_end = chip.end(METADATA_OFFSET, record.len())?;
        self.require_chip(chip)?;
        self.ready()?;
        if self.status(0x05)? & 0x1c != 0 || self.status(0x35)? & 0x40 != 0 {
            return Err(format!("{} has block protection enabled", chip.model));
        }

        self.program_sectors(chip, APP_OFFSET, end, image, &report)?;
        report(Progress::Message(format!(
            "QORC app FPGA image verified · Updating boot metadata [{METADATA_OFFSET:#010x}, {metadata_end:#010x})",
        )));
        self.program_sectors(chip, METADATA_OFFSET, metadata_end, &record, &report)?;
        report(Progress::Message(
            "QORC boot metadata verified · Cold boot not tested".into(),
        ));
        Ok(())
    }

    fn program_sectors(
        &mut self,
        chip: &FlashChip,
        start: u32,
        end: u32,
        image: &[u8],
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        let size = chip.sector;
        let page_size = chip.page_size.unwrap_or(PAGE);
        let first = start / size * size;
        let total = (end - first).div_ceil(size) as usize;
        for (i, sector) in (first..end).step_by(size as usize).enumerate() {
            let start_here = start.max(sector);
            let end_here = end.min(sector + size);
            let mut data = if start_here == sector && end_here == sector + size {
                vec![0xff; size as usize]
            } else {
                self.read(chip, sector, size as usize)?
            };
            data[(start_here - sector) as usize..(end_here - sector) as usize].copy_from_slice(
                &image[(start_here - start) as usize..(end_here - start) as usize],
            );
            report(Progress::Stage("Erase", i, total));
            self.write(&chip.address(chip.erase, sector))?;
            if self
                .read(chip, sector, data.len())?
                .into_iter()
                .any(|b| b != 0xff)
            {
                return Err(format!("SPI NOR sector {sector:#08x} did not erase"));
            }
            report(Progress::Stage("Program", i, total));
            for (page, bytes) in data.chunks_exact(page_size).enumerate() {
                if bytes.iter().all(|&b| b == 0xff) {
                    continue;
                }
                let opcode = if chip.dedicated_4b { 0x12 } else { 2 };
                let mut packet = chip.address(opcode, sector + (page * page_size) as u32);
                packet.extend_from_slice(bytes);
                self.write(&packet)?;
                report(Progress::TransferredBytes(bytes.len()));
            }
            report(Progress::Stage("Verify", i, total));
            if self.read(chip, sector, data.len())? != data {
                return Err(format!(
                    "SPI NOR read-back mismatch at sector {sector:#08x}"
                ));
            }
        }
        report(Progress::Stage("Verify", total, total));
        Ok(())
    }

    pub fn ice40(&mut self, image: &[u8], mut report: impl FnMut(Progress)) -> Result<(), String> {
        if image.is_empty() {
            return Err("Empty iCE40 bitstream".into());
        }
        // Lattice FPGA-TN-02001, Appendix A, SPI slave configuration.
        self.raw(BEGIN, &[], 0)?;
        command(&mut self.session, &[0x11, 0], 1)?;
        thread::sleep(Duration::from_micros(100));
        command(&mut self.session, &[0x11, 1], 1)?;
        thread::sleep(Duration::from_millis(2));
        self.raw(END, &[], 0)?;
        self.raw(NO_SELECT, &[0xff], 0)?;
        self.raw(BEGIN, &[], 0)?;
        for (index, chunk) in image.chunks(self.tx_max).enumerate() {
            report(Progress::Stage("Program", index * self.tx_max, image.len()));
            self.raw(0, chunk, 0)?;
            report(Progress::TransferredBytes(chunk.len()));
        }
        self.raw(0, &[0xff; 13], 0)?;
        if command(&mut self.session, &[0x11], 1)? != [1] {
            return Err("iCE40 CDONE stayed low after configuration".into());
        }
        self.raw(END, &[0xff; 7], 0)?;
        report(Progress::Stage("Verify", image.len(), image.len()));
        Ok(())
    }

    pub fn efinix_passive(
        &mut self,
        image: &[u8],
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        // Efinix AN006 and AN033 keep select asserted from reset through startup.
        self.raw(BEGIN, &[], 0)?;
        command(&mut self.session, &[0x11, 0], 1)?;
        thread::sleep(Duration::from_micros(100));
        if command(&mut self.session, &[0x11], 1)? != [0] {
            return Err("Efinix CDONE stayed high in reset".into());
        }
        command(&mut self.session, &[0x11, 1], 1)?;
        thread::sleep(Duration::from_micros(100));
        for (index, chunk) in image.chunks(self.tx_max).enumerate() {
            report(Progress::Stage("Program", index * self.tx_max, image.len()));
            self.raw(0, chunk, 0)?;
            report(Progress::TransferredBytes(chunk.len()));
        }
        self.raw(0, &[0xff; 13], 0)?;
        thread::sleep(Duration::from_micros(1));
        if command(&mut self.session, &[0x11], 1)? != [1] {
            return Err("Efinix CDONE stayed low after configuration".into());
        }
        self.raw(END, &[], 0)?;
        report(Progress::Stage("Verify", image.len(), image.len()));
        Ok(())
    }

    fn write_configuration(
        &mut self,
        image: &[u8],
        hold_selected: bool,
        report: &mut impl FnMut(Progress),
    ) -> Result<(), String> {
        self.check_cancel()?;
        let mut reported = 0;
        self.session
            .write_queued(
                image,
                self.tx_max,
                hold_selected,
                |bytes| {
                    report(Progress::Stage("Program", bytes, image.len()));
                    if bytes > reported {
                        report(Progress::TransferredBytes(bytes - reported));
                        reported = bytes;
                    }
                },
                || {
                    self.cancel
                        .as_ref()
                        .is_some_and(|flag| flag.load(Ordering::Acquire))
                },
            )
            .map_err(|error| error.to_string())
    }

    pub fn gate_mate_passive(
        &mut self,
        image: &[u8],
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        // Keep CS# inactive during reset, then stream one SPI Mode 0 transaction.
        command(&mut self.session, &[0x11, 0], 1)?;
        thread::sleep(Duration::from_micros(500));
        if command(&mut self.session, &[0x11], 1)? != [0] {
            return Err("GateMate configuration status stayed high in reset".into());
        }
        command(&mut self.session, &[0x11, 1], 1)?;
        thread::sleep(Duration::from_micros(500));
        self.write_configuration(image, false, &mut report)?;

        // The fixture combines CFG_DONE and CFG_FAILED_N on the status input.
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            if command(&mut self.session, &[0x11], 1)? == [1] {
                report(Progress::Stage("Verify", image.len(), image.len()));
                return Ok(());
            }
            thread::sleep(Duration::from_micros(500));
        }
        Err("GateMate configuration did not report success".into())
    }

    pub fn slg47910_target(
        &mut self,
        image: &[u8],
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        // Renesas R19US0005EU0251, Figure 26. EN/nSLEEP is held high externally.
        command(&mut self.session, &[0x11, 0], 1)?;
        self.raw(BEGIN, &[], 0)?;
        thread::sleep(Duration::from_micros(500));
        command(&mut self.session, &[0x11, 1], 1)?;
        thread::sleep(Duration::from_millis(3));
        if command(&mut self.session, &[0x11], 1)? != [0] {
            return Err("SLG47910 CONFIG stayed high before download".into());
        }
        self.raw(END, &[], 0)?;
        thread::sleep(Duration::from_micros(3));
        self.raw(BEGIN, &[], 0)?;
        self.write_configuration(image, true, &mut report)?;
        let deadline = Instant::now() + Duration::from_millis(100);
        while Instant::now() < deadline {
            if command(&mut self.session, &[0x11], 1)? == [1] {
                // Release CS# and the shared pins in one firmware command.
                self.close()?;
                report(Progress::Stage("Verify", image.len(), image.len()));
                return Ok(());
            }
            thread::sleep(Duration::from_micros(500));
        }
        Err("SLG47910 CONFIG stayed low after download".into())
    }

    pub fn ef3_slave_serial(
        &mut self,
        image: &[u8],
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        // DS600 §2.9.4. The fixture combines INITN and DONE on the status input.
        command(&mut self.session, &[0x11, 0], 1)?;
        thread::sleep(Duration::from_micros(100));
        if command(&mut self.session, &[0x11], 1)? != [0] {
            return Err("Anlogic INITN/DONE stayed high while PROGRAMN was asserted".into());
        }
        command(&mut self.session, &[0x11, 1], 1)?;
        thread::sleep(Duration::from_millis(36));
        if command(&mut self.session, &[0x11], 1)? != [0] {
            return Err("Anlogic INITN/DONE rose before configuration".into());
        }
        self.write_configuration(image, false, &mut report)?;

        let deadline = Instant::now() + Duration::from_millis(100);
        while Instant::now() < deadline {
            if command(&mut self.session, &[0x11], 1)? == [1] {
                let clocks = (6 * self.clock_hz).div_ceil(1_000_000) + 10;
                self.shift(&vec![0xff; clocks.div_ceil(8) as usize], 0)?;
                if command(&mut self.session, &[0x11], 1)? != [1] {
                    return Err("Anlogic INITN/DONE fell during startup clocks".into());
                }
                self.close()?;
                report(Progress::Stage("Verify", image.len(), image.len()));
                return Ok(());
            }
            thread::sleep(Duration::from_millis(1));
        }
        Err("Anlogic INITN/DONE timed out after configuration".into())
    }

    fn pango_reset(&mut self, pulse: Duration, settle: Duration) -> Result<(), String> {
        command(&mut self.session, &[0x11, 0], 1)?;
        thread::sleep(pulse);
        if command(&mut self.session, &[0x11], 1)? != [0] {
            return Err("Pango INIT/DONE stayed high while RST_N was asserted".into());
        }
        command(&mut self.session, &[0x11, 1], 1)?;
        thread::sleep(settle);
        Ok(())
    }

    pub fn pango_slave_spi(
        &mut self,
        image: &[u8],
        id: u32,
        id_mask: u32,
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        self.pango_reset(Duration::from_millis(1), Duration::from_millis(100))?;
        // RDID clocks out 24 dummy bits followed by the 32-bit device ID.
        let response = self.shift(&[0xa1], 7)?;
        let actual_id = u32::from_be_bytes(response[3..].try_into().unwrap());
        if actual_id & id_mask != id & id_mask {
            return Err(format!(
                "Pango Slave SPI IDCODE {actual_id:#010x} differs from {id:#010x}"
            ));
        }
        self.raw(NO_SELECT, &[0xff], 0)?;
        self.shift(&[0x51], 0)?;
        self.raw(NO_SELECT, &[0xff], 0)?;
        self.raw(BEGIN, &[], 0)?;
        self.raw(0, &[0x50, 0xff, 0xff, 0xff], 0)?;
        self.write_configuration(image, true, &mut report)?;
        self.raw(END, &[], 0)?;
        self.raw(NO_SELECT, &[0xff], 0)?;
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            if command(&mut self.session, &[0x11], 1)? == [1] {
                report(Progress::Stage("Verify", image.len(), image.len()));
                return Ok(());
            }
            thread::sleep(Duration::from_millis(1));
        }
        Err("Pango Slave SPI INIT/DONE timed out".into())
    }

    pub fn pango_slave_serial(
        &mut self,
        image: &[u8],
        mut report: impl FnMut(Progress),
    ) -> Result<(), String> {
        self.pango_reset(Duration::from_micros(100), Duration::from_millis(12))?;
        // Use an internal CS transaction for continuous clocks. CS# stays disconnected at the target.
        self.write_configuration(image, false, &mut report)?;
        let mut nops = [0; 128];
        for header in nops.iter_mut().step_by(4) {
            *header = 0xa0;
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            if command(&mut self.session, &[0x11], 1)? == [1] {
                self.shift(&nops[..16], 0)?;
                if command(&mut self.session, &[0x11], 1)? != [1] {
                    return Err("Pango Slave Serial INIT/DONE fell during wakeup".into());
                }
                report(Progress::Stage("Verify", image.len(), image.len()));
                return Ok(());
            }
            self.shift(&nops, 0)?;
        }
        Err("Pango Slave Serial INIT/DONE timed out".into())
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn check_voltage(session: &mut SpiPort, chip: &FlashChip) -> Result<(), String> {
    // VTref reflects signal levels. A separate VIO rail must be checked
    // against its own limits, which are not supplied by the selector data.
    if chip.nominal_io_mv.is_some() {
        return Ok(());
    }
    let Some(limits) = chip.voltage else {
        return Ok(());
    };
    check_voltage_limits(session, &chip.model, limits)
}

pub fn check_voltage_limits<B>(
    session: &mut PeripheralPort<B>,
    model: &str,
    (min, max): (u16, u16),
) -> Result<(), String> {
    let check = |level, name| {
        if !(min..=max).contains(&level) {
            return Err(format!(
                "{}: {name} is {level} mV, outside {min}–{max} mV",
                model
            ));
        }
        Ok(())
    };
    let Ok(caps) = session.electrical_capabilities() else {
        return Ok(());
    };
    if !caps.supports_preset_config && caps.supported_presets.len() == 1 {
        if let Some(fixed) = caps.supported_presets[0].nominal_mv() {
            check(fixed, "fixed debugger I/O")?;
        }
    }
    if caps.supports_status_read {
        if let Ok(status) = session.electrical_status() {
            if status.vref_valid {
                check(status.vref_mv, "target VTref")?;
            }
            if status.port_enabled && status.io_mv != 0 {
                check(status.io_mv, "debugger I/O")?;
            }
        }
    }
    Ok(())
}

fn command(session: &mut SpiPort, request: &[u8], count: usize) -> Result<Vec<u8>, String> {
    let reply = session.command(request).map_err(|e| e.to_string())?;
    if reply.len() != count + 2 || reply[0] != request[0] || reply[1] != 0 {
        return Err(format!(
            "ProbeX SPI opcode {:02x}: unexpected reply (status {:?}, {} bytes)",
            request[0],
            reply.get(1),
            reply.len()
        ));
    }
    Ok(reply[2..].to_vec())
}

#[cfg(all(test, feature = "bundled-assets"))]
mod tests {
    use super::*;
    use probex_core::{TransportError, TunnelTransport};
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    const GD25Q16C: [u8; 3] = [0xc8, 0x40, 0x15];

    #[test]
    #[ignore = "requires the AMD board BOOT.BIN and Bootgen parallel exports in PROBEX_VERSAL_QSPI_FIXTURES"]
    fn versal_boot_images_program_both_qspi_nor_lanes() {
        use crate::fpga::{boards, Mode as FpgaMode, NorLane};

        let root =
            std::path::PathBuf::from(std::env::var_os("PROBEX_VERSAL_QSPI_FIXTURES").unwrap());
        for (board_id, folder) in [
            ("vck190_xebm01", "vck190-versal"),
            ("vmk180_xebm01", "vmk180-versal"),
            ("vpk120", "vpk120-versal"),
            ("vpk180", "vpk180-versal"),
        ] {
            let files = root.join(folder);
            let board = boards()
                .iter()
                .find(|board| board.board_id == board_id)
                .unwrap();
            let profile = board.versal_qspi.as_ref().unwrap();
            assert!(board.modes().eq([FpgaMode::SpiFlash]));
            assert_eq!(board.formats(FpgaMode::SpiFlash), ["pdi", "bin"]);
            let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
            let boot = files.join("boot.bin");
            for (lane, export) in [
                (NorLane::Primary, "parallel_1.bin"),
                (NorLane::Secondary, "parallel_2.bin"),
            ] {
                let image = profile.qspi_lane(&boot, lane, chip.capacity).unwrap();
                assert_eq!(image, std::fs::read(files.join(export)).unwrap());
                let (mut bus, contents) = modeled_bus(&chip);
                assert_eq!(bus.clock_hz, board.suggested_hz(FpgaMode::SpiFlash));
                bus.program(&chip, 0, &image, |_| {})
                    .and(bus.close())
                    .unwrap();
                let mut reader = open_model(chip.id.unwrap(), Arc::clone(&contents));
                assert_eq!(reader.read(&chip, 0, image.len()).unwrap(), image);
                reader.close().unwrap();
                let flash = contents.lock().unwrap();
                assert!(flash[image.len()..].iter().all(|&byte| byte == 0x5a));
                println!(
                    "{board_id} {export}: {} bytes verified, remaining NOR contents preserved",
                    image.len()
                );
            }
        }
    }

    #[test]
    #[ignore = "requires QuickLogic reference images in PROBEX_QORC_FIXTURES"]
    fn qorc_fpga_updates_verify_image_before_activating_boot_metadata() {
        let root = std::path::PathBuf::from(std::env::var_os("PROBEX_QORC_FIXTURES").unwrap());
        for (board_id, fixture, size, crc) in [
            (
                "quickfeather_eos_s3",
                "quickfeather-reference.bin",
                75_992,
                0x12a8_6517u32,
            ),
            (
                "quickfeather_eos_s3",
                "quickfeather-sections.bin",
                76_028,
                0x4b00_fb08,
            ),
            ("qomu_eos_s3", "qomu_breath.bin", 76_032, 0x0f2e_147c),
        ] {
            assert_qorc_fpga_update(board_id, &root.join(fixture), size, crc);
        }
    }

    #[test]
    #[ignore = "requires the QuickFeather QORC SDK GPIO container in PROBEX_QUICKFEATHER_APP"]
    fn quickfeather_gpio_programs_and_activates_app_fpga() {
        let image = std::env::var_os("PROBEX_QUICKFEATHER_APP").unwrap();
        assert_qorc_fpga_update(
            "quickfeather_eos_s3",
            Path::new(&image),
            76_032,
            0xe9eb_6887,
        );
    }

    fn assert_qorc_fpga_update(board_id: &str, fixture: &Path, size: usize, crc: u32) {
        use crate::fpga::{boards, inspect_image, qorc, Mode as FpgaMode};
        use std::cell::Cell;

        let board = boards()
            .iter()
            .find(|board| board.board_id == board_id)
            .unwrap();
        assert!(board.modes().eq([FpgaMode::SpiFlash]));
        let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
        let (kind, image, len) =
            inspect_image(board, FpgaMode::SpiFlash, qorc::APP_OFFSET, fixture).unwrap();
        assert_eq!((kind, len), ("bin", size));
        let (mut bus, flash) = modeled_bus(&chip);
        assert_eq!(bus.clock_hz, board.suggested_hz(FpgaMode::SpiFlash));
        let app = qorc::APP_OFFSET as usize;
        let meta = qorc::METADATA_OFFSET as usize;
        let reached_metadata = Cell::new(false);
        bus.program_qorc_fpga(&chip, &image, |progress| {
            if matches!(progress, Progress::Message(message) if message.contains("Updating boot metadata")) {
                let contents = flash.lock().unwrap();
                assert_eq!(&contents[app..app + len], image.as_slice());
                assert_eq!(&contents[meta..meta + 12], &[0x5a; 12]);
                reached_metadata.set(true);
            }
        })
        .unwrap();
        assert!(reached_metadata.get());
        bus.close().unwrap();

        let mut expected = vec![0x5a; 2 << 20];
        expected[app..app + len].copy_from_slice(&image);
        expected[meta..meta + 4].copy_from_slice(&crc.to_le_bytes());
        expected[meta + 4..meta + 8].copy_from_slice(&(len as u32).to_le_bytes());
        expected[meta + 8..meta + 12].copy_from_slice(&[3, 3, 2, 0xff]);
        let mut reader = open_model(GD25Q16C, flash);
        assert_eq!(reader.read(&chip, 0, expected.len()).unwrap(), expected);
        reader.close().unwrap();
        println!(
            "{board_id} {}: {len} image bytes and 2 MiB NOR matched",
            fixture.display()
        );
    }

    #[test]
    #[ignore = "requires the original Microchip JOB files in PROBEX_MPF300T_JOB_2026_0 and _2026_1"]
    fn polarfire_video_kit_jobs_program_and_verify_u30() {
        let board = crate::fpga::boards()
            .iter()
            .find(|board| board.board_id == "mpf300t_video_kit")
            .unwrap();
        let nor = board.direct_flash.as_ref().unwrap();
        let chip = nor.chip(None).unwrap();
        for (fixture, expected_len, expected_crc) in [
            ("PROBEX_MPF300T_JOB_2026_0", 91_550, 0x6521b412),
            ("PROBEX_MPF300T_JOB_2026_1", 103_886, 0x0a1ecd1c),
        ] {
            let file = std::path::PathBuf::from(std::env::var_os(fixture).expect(fixture));
            let (format, image, size) =
                crate::fpga::inspect_image(board, crate::fpga::Mode::SpiFlash, 0, &file).unwrap();
            assert_eq!(
                (format, size, crc32fast::hash(&image)),
                ("bin", expected_len, expected_crc)
            );

            let (mut bus, contents) = modeled_bus(&chip);
            bus.program(&chip, 0, &image, |_| {}).unwrap();
            assert_eq!(bus.read(&chip, 0, size).unwrap(), image);
            // Also exercise the board NOR profile across the 24-bit address boundary.
            let start = 0x00ff_ff00;
            let sample = &image[..512];
            bus.program(&chip, start, sample, |_| {}).unwrap();
            assert_eq!(bus.read(&chip, start, sample.len()).unwrap(), sample);
            bus.close().unwrap();

            let flash = contents.lock().unwrap();
            let start = start as usize;
            assert_eq!(&flash[..size], image.as_slice());
            assert_eq!(&flash[start..start + sample.len()], sample);
            assert!(flash[size..start].iter().all(|&byte| byte == 0x5a));
            assert!(flash[start + sample.len()..]
                .iter()
                .all(|&byte| byte == 0x5a));
        }
    }

    #[test]
    #[ignore = "requires both extracted MegaPill Supra packages in PROBEX_MEGAPILL_REFERENCE_DIR"]
    fn megapill_supra_images_program_and_verify_u3() {
        let root =
            std::path::PathBuf::from(std::env::var_os("PROBEX_MEGAPILL_REFERENCE_DIR").unwrap());
        for (part, name, expected_len, expected_crc) in [
            ("AG10KL144", "master", 203_740, 0x359cc5ce),
            ("AG10KL144", "boot", 415_550, 0x0b6c5063),
            ("AG10KL144H", "master", 284_522, 0x2da9cc46),
            ("AG10KL144H", "boot", 415_550, 0x2385eaa9),
        ] {
            let board = crate::fpga::boards()
                .iter()
                .find(|board| board.part == part)
                .unwrap();
            let nor = board.direct_flash.as_ref().unwrap();
            let chip = nor.chip(None).unwrap();
            let path = root.join(part).join(format!("mc8051_{name}.prg"));
            let (kind, image, size) =
                crate::fpga::inspect_image(board, crate::fpga::Mode::SpiFlash, 0, &path).unwrap();
            assert_eq!(
                (kind, size, crc32fast::hash(&image)),
                ("bin", expected_len, expected_crc)
            );

            let (mut bus, contents) = modeled_bus(&chip);
            bus.program(&chip, 0, &image, |_| {})
                .and(bus.close())
                .unwrap();
            // Read via a new SPI session to check persistence after closing.
            let mut bus = open_model(chip.id.unwrap(), Arc::clone(&contents));
            let readback = bus.read(&chip, 0, chip.capacity as usize).unwrap();
            bus.close().unwrap();
            assert_eq!(&readback[..size], image.as_slice());
            assert!(readback[size..].iter().all(|&byte| byte == 0x5a));
            println!(
                "{part} {name}: {size} image bytes and {:#x} NOR bytes checked",
                chip.capacity
            );
        }
    }

    #[test]
    #[ignore = "requires the original Arrow and Altera JICs in PROBEX_AXE5000_JIC and PROBEX_AGILEX5_PREMIUM_JIC"]
    fn agilex5_vendor_jics_program_the_complete_boot_nor() {
        for (board_id, fixture, expected_capacity, expected_crc) in [
            ("axe5000", "PROBEX_AXE5000_JIC", 32 << 20, 0x8f1a743b),
            (
                "agilex5_065b_premium",
                "PROBEX_AGILEX5_PREMIUM_JIC",
                256 << 20,
                0x2f48af54,
            ),
        ] {
            let board = crate::fpga::boards()
                .iter()
                .find(|board| board.board_id == board_id)
                .unwrap();
            let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
            let path = std::path::PathBuf::from(std::env::var_os(fixture).expect(fixture));
            let (kind, image, size) =
                crate::fpga::inspect_image(board, crate::fpga::Mode::SpiFlash, 0, &path).unwrap();
            assert_eq!(chip.capacity as usize, expected_capacity);
            assert_eq!(
                (kind, size, crc32fast::hash(&image)),
                ("jic", expected_capacity, expected_crc)
            );

            let (mut bus, contents) = modeled_bus(&chip);
            bus.program(&chip, 0, &image, |_| {})
                .and(bus.close())
                .unwrap();
            let mut bus = open_model(chip.id.unwrap(), Arc::clone(&contents));
            for (index, bytes) in image.chunks(1 << 20).enumerate() {
                let address = (index << 20) as u32;
                assert_eq!(bus.read(&chip, address, bytes.len()).unwrap(), bytes);
            }
            bus.close().unwrap();
            println!("{board_id}: {size} bytes programmed and read back on a new SPI session");
        }
    }

    #[test]
    #[ignore = "requires as_net.rpd and c10gx_sss_asx4.jic in PROBEX_CYCLONE10GX_FIXTURES"]
    fn altera_boot_nor_cyclone10gx_revb_rpd_and_jic() {
        use crate::fpga::{boards, inspect_image, Mode};

        let board = boards()
            .iter()
            .find(|board| board.board_id == "cyclone10gx_revb")
            .unwrap();
        let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
        let root =
            std::path::PathBuf::from(std::env::var_os("PROBEX_CYCLONE10GX_FIXTURES").unwrap());
        let (mut bus, contents) = modeled_bus(&chip);

        let offset = 0x01ff_e021;
        let (kind, rpd, size) =
            inspect_image(board, Mode::SpiFlash, offset, &root.join("as_net.rpd")).unwrap();
        assert_eq!(
            (kind, size, crc32fast::hash(&rpd)),
            ("rpd", 12_925_700, 0x83c0be72)
        );
        bus.program(&chip, offset, &rpd, |_| {})
            .and(bus.close())
            .unwrap();
        let mut bus = open_model(chip.id.unwrap(), Arc::clone(&contents));
        assert_eq!(bus.read(&chip, offset, size).unwrap(), rpd);
        assert_eq!(bus.read(&chip, offset - 32, 32).unwrap(), [0x5a; 32]);
        assert_eq!(
            bus.read(&chip, offset + size as u32, 32).unwrap(),
            [0x5a; 32]
        );
        println!(
            "Cyclone 10 GX Rev. B RPD: {size} bytes at {offset:#010x} and both guards matched"
        );

        let (kind, jic, size) =
            inspect_image(board, Mode::SpiFlash, 0, &root.join("c10gx_sss_asx4.jic")).unwrap();
        assert_eq!(
            (kind, size, crc32fast::hash(&jic)),
            ("jic", 128 << 20, 0xa7d3b8d8)
        );
        bus.program(&chip, 0, &jic, |_| {})
            .and(bus.close())
            .unwrap();
        let mut bus = open_model(chip.id.unwrap(), Arc::clone(&contents));
        for (index, bytes) in jic.chunks(1 << 20).enumerate() {
            assert_eq!(
                bus.read(&chip, (index << 20) as u32, bytes.len()).unwrap(),
                bytes
            );
        }
        bus.close().unwrap();
        println!("Cyclone 10 GX Rev. B JIC: {size} bytes matched in a new SPI session");
    }

    #[test]
    #[ignore = "requires the Altera HPS QSPI boot files and generated JFFS2 in PROBEX_ARRIA10SX_FIXTURES"]
    fn altera_boot_nor_arria10sx_j23_preserves_other_partitions() {
        use crate::fpga::{boards, inspect_image, ArriaBootSlot, Mode};

        let board = boards()
            .iter()
            .find(|board| board.board_id == "arria10sx_hps")
            .unwrap();
        let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
        let root = std::path::PathBuf::from(std::env::var_os("PROBEX_ARRIA10SX_FIXTURES").unwrap());
        let (mut bus, contents) = modeled_bus(&chip);
        let mut expected = vec![0x5a; 128 << 20];
        for (slot, offset) in ArriaBootSlot::ALL
            .into_iter()
            .zip([0, 0x100000, 0x300000, 0x1200000, 0x2720000])
        {
            assert_eq!(slot.start(), offset);
            let path = root.join(slot.filename());
            let original = std::fs::read(&path).unwrap();
            let (_, image, size) = inspect_image(board, Mode::SpiFlash, offset, &path).unwrap();
            assert_eq!(size, original.len());
            let start = offset as usize;
            let end = start + size;
            expected[start..end].copy_from_slice(&original);
            if slot == ArriaBootSlot::Rootfs {
                expected[end..].fill(0xff);
            }
            bus.program(&chip, offset, &image, |_| {}).unwrap();
            println!(
                "Arria 10 SX J23: {} at {offset:#010x}, {size} input bytes",
                slot.filename()
            );
        }
        bus.close().unwrap();
        let mut bus = open_model(chip.id.unwrap(), contents);
        for (index, bytes) in expected.chunks(1 << 20).enumerate() {
            assert_eq!(
                bus.read(&chip, (index << 20) as u32, bytes.len()).unwrap(),
                bytes
            );
        }
        bus.close().unwrap();
        println!(
            "128 MiB independent readback matched, including the preserved U-Boot environment"
        );
    }

    #[test]
    #[ignore = "requires released AMD PDIs under PROBEX_RELEASED_FPGA_ROOT/scu35"]
    fn released_fpga_scu35_writes_two_slots_without_erasing_neighbors() {
        use crate::fpga::{boards, inspect_image, Mode, Scu35Slot};

        let root = std::path::PathBuf::from(std::env::var_os("PROBEX_RELEASED_FPGA_ROOT").unwrap())
            .join("scu35");
        let board = boards()
            .iter()
            .find(|board| board.board_id == "scu35")
            .unwrap();
        let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
        let (mut bus, contents) = modeled_bus(&chip);
        let mut expected = vec![0x5a; 16 << 20];
        for (slot, offset, name, expected_size) in [
            (Scu35Slot::Update, 0, "daq.pdi", 1_359_536),
            (Scu35Slot::Fallback, 0x0018_0000, "io.pdi", 1_359_840),
            (Scu35Slot::Update, 0, "zephyr.pdi", 1_359_584),
        ] {
            assert_eq!(slot.start(), offset);
            let file = root.join(name);
            let (kind, image, size) = inspect_image(board, Mode::SpiFlash, offset, &file).unwrap();
            assert_eq!((kind, size), ("pdi", expected_size));
            assert_eq!(image, std::fs::read(file).unwrap());
            let start = offset as usize;
            expected[start..start + size].copy_from_slice(&image);
            bus.program(&chip, offset, &image, |_| {})
                .and(bus.close())
                .unwrap();
            bus = open_model(chip.id.unwrap(), Arc::clone(&contents));
            assert_eq!(bus.read(&chip, 0, expected.len()).unwrap(), expected);
            println!("SCU35 {name} at {offset:#010x}: 16 MiB independent comparison matched");
        }
        bus.close().unwrap();
    }

    #[test]
    #[ignore = "requires released Innova-2 images under PROBEX_RELEASED_FPGA_ROOT/innova"]
    fn released_fpga_innova2_verifies_each_nor_and_preserves_factory_and_flex() {
        use crate::fpga::{boards, DualNor, Mode};

        let root = std::path::PathBuf::from(std::env::var_os("PROBEX_RELEASED_FPGA_ROOT").unwrap())
            .join("innova");
        let board = boards()
            .iter()
            .find(|board| board.dual_nor(Mode::SpiFlash) == Some(DualNor::Innova2))
            .unwrap();
        let chip = board.direct_flash.as_ref().unwrap().chip(None).unwrap();
        let fixture = |lane| root.join(format!("innova2_8gb_adlt_xdma_ddr4_demo_{lane}.bin"));
        let pair = DualNor::Innova2
            .read_pair(&fixture("primary"), &fixture("secondary"))
            .unwrap();
        let offset = DualNor::Innova2.offset();
        assert_eq!(offset, 0x0100_0000);
        assert_eq!(pair.address_span, offset..offset + 8_333_488);
        assert_eq!(pair.range_count, 1);
        for (lane, image) in ["primary", "secondary"].into_iter().zip(pair.images) {
            assert_eq!(image.len(), 8_333_488);
            assert_eq!(image, std::fs::read(fixture(lane)).unwrap());
            let (mut bus, contents) = modeled_bus(&chip);
            bus.program(&chip, offset, &image, |_| {})
                .and(bus.close())
                .unwrap();
            let mut bus = open_model(chip.id.unwrap(), contents);
            let mut expected = vec![0x5a; 64 << 20];
            let start = offset as usize;
            expected[start..start + image.len()].copy_from_slice(&image);
            for (index, bytes) in expected.chunks(1 << 20).enumerate() {
                assert_eq!(
                    bus.read(&chip, (index << 20) as u32, bytes.len()).unwrap(),
                    bytes
                );
            }
            bus.close().unwrap();
            println!("Innova-2 {lane} NOR: 64 MiB independent comparison matched");
        }
    }

    #[test]
    #[ignore = "requires the Terasic factory JIC in PROBEX_DE10_NANO_JIC"]
    fn de10_nano_factory_jic_preserves_the_epcs64_workflow() {
        let board = crate::fpga::boards()
            .iter()
            .find(|board| board.board_id == "de10nano")
            .unwrap();
        let path = std::path::PathBuf::from(std::env::var_os("PROBEX_DE10_NANO_JIC").unwrap());
        let (kind, image, size) =
            crate::fpga::inspect_image(board, crate::fpga::Mode::SpiFlash, 0, &path).unwrap();
        assert_eq!(
            (kind, size, crc32fast::hash(&image)),
            ("jic", 8 << 20, 0x7cdea764)
        );
        let contents = Arc::new(Mutex::new(vec![0x5a; size]));
        let mut bus = open_model([0; 3], Arc::clone(&contents));
        bus.program_epcs64(&image, |_| {}).and(bus.close()).unwrap();
        assert_eq!(*contents.lock().unwrap(), image);
    }

    fn modeled_bus(chip: &FlashChip) -> (Bus, Arc<Mutex<Vec<u8>>>) {
        let contents = Arc::new(Mutex::new(vec![0x5a; chip.capacity as usize]));
        (
            open_model(chip.id.unwrap(), Arc::clone(&contents)),
            contents,
        )
    }

    fn open_model(id: [u8; 3], contents: Arc<Mutex<Vec<u8>>>) -> Bus {
        let clock_hz = if id == GD25Q16C {
            1_000_000
        } else {
            10_000_000
        };
        let session = SpiPort::from_transport(
            Box::new(NorModel {
                contents,
                id,
                clock_hz,
                open: false,
                write_enabled: false,
            }),
            SPI_INSTANCE,
        )
        .unwrap();
        Bus::open_port(session, clock_hz, Mode::Nor, None).unwrap()
    }

    struct NorModel {
        contents: Arc<Mutex<Vec<u8>>>,
        id: [u8; 3],
        clock_hz: u32,
        open: bool,
        write_enabled: bool,
    }

    impl TunnelTransport for NorModel {
        fn exchange(&mut self, tunnel: u8, request: &[u8]) -> Result<Vec<u8>, TransportError> {
            match (tunnel, request) {
                (0, [1, ..]) => return Ok(vec![1, 0, 2, 0, 0, 0xf4, 0x1f, 1, 0, 0, 0]),
                (0, [2]) => return Ok(vec![2, 0, 1, 0x11, 1, 0]),
                (0x11, [1]) => {
                    let mut reply = vec![1, 0, 1, 1, 7, 0];
                    reply.extend(1_000_000u32.to_le_bytes());
                    reply.extend(10_000_000u32.to_le_bytes());
                    reply.extend([0, 4, 0, 4]);
                    return Ok(reply);
                }
                (0x11, [2, a, b, c, d, 0]) => {
                    assert_eq!(u32::from_le_bytes([*a, *b, *c, *d]), self.clock_hz);
                    assert!(!std::mem::replace(&mut self.open, true));
                    return Ok(vec![2, 0, *a, *b, *c, *d]);
                }
                (0x11, [3]) => {
                    assert!(std::mem::take(&mut self.open));
                    return Ok(vec![3, 0]);
                }
                (0x11, [0x10, 3, 0, ..]) if self.open => (),
                _ => panic!("unexpected tunnel {tunnel:#x}, request {request:02x?}"),
            }
            let rx = usize::from(u16::from_le_bytes(request[3..5].try_into().unwrap()));
            let mut reply = vec![0x10, 0];
            let (width, read, erase, program, sector) = match self.id {
                MT25QL01G => (4, 0x13, 0x21, 0x12, 4096),
                MT25QU128 => (3, 0x03, 0xd8, 0x02, 65536),
                MT25QU256 | MT25QU512 | MT25QU01G | MT25QU02G => (4, 0x13, 0xdc, 0x12, 65536),
                [0xef, 0x40, 0x15] | GD25Q16C => (3, 0x03, 0x20, 0x02, 4096),
                [0, 0, 0] => (3, 0x03, 0xd8, 0x02, 65536),
                _ => panic!("unknown modeled NOR"),
            };
            match &request[5..] {
                [0xab] => (),
                [0xab, 0, 0, 0] if self.id == [0; 3] => reply.extend([0x16, 0x16]),
                [0x9f] => reply.extend(self.id),
                [0x05] => reply.push(u8::from(self.write_enabled) << 1),
                [0x35] if self.id == GD25Q16C => reply.push(0),
                [0x06] => self.write_enabled = true,
                [opcode, address_and_data @ ..] if [read, erase, program].contains(opcode) => {
                    let (address, data) = address_and_data.split_at(width);
                    let mut bytes = [0; 4];
                    bytes[4 - width..].copy_from_slice(address);
                    let address = u32::from_be_bytes(bytes) as usize;
                    let mut flash = self.contents.lock().unwrap();
                    if *opcode == read {
                        assert!(data.is_empty());
                        reply.extend_from_slice(&flash[address..address + rx]);
                    } else {
                        assert!(std::mem::take(&mut self.write_enabled));
                        if *opcode == erase {
                            assert!(data.is_empty() && address.is_multiple_of(sector));
                            flash[address..address + sector].fill(0xff);
                        } else {
                            assert_eq!(data.len(), PAGE);
                            assert!(address.is_multiple_of(PAGE));
                            for (dst, &src) in flash[address..address + PAGE].iter_mut().zip(data) {
                                *dst &= src;
                            }
                        }
                    }
                }
                command => panic!("unexpected SPI NOR command {command:02x?}"),
            }
            assert_eq!(reply.len(), 2 + rx);
            Ok(reply)
        }

        fn exchange_stream(&mut self, _: u8, _: &[u8]) -> Result<Vec<Vec<u8>>, TransportError> {
            unreachable!()
        }
        fn exchange_deferred_response_with_status(
            &mut self,
            _: u8,
            _: &[Vec<u8>],
        ) -> Result<(Vec<u8>, u8), TransportError> {
            unreachable!()
        }
        fn max_payload(&self) -> usize {
            8180
        }
        fn set_max_payload(&mut self, _: usize) {}
        fn set_session_nonce(&mut self, _: u32) {}
    }

    #[test]
    fn model_search_preserves_jedec_variants_and_manufacturer_filter() {
        let ids: Vec<_> = search_models(None, " w25q128jv ")
            .filter(|(_, chip)| chip.model == "W25Q128JV")
            .map(|(_, chip)| chip.id)
            .collect();
        assert!(ids.contains(&Some([0xef, 0x40, 0x18])));
        assert!(ids.contains(&Some([0xef, 0x70, 0x18])));

        let matches: Vec<_> = search_models(Some("Winbond"), "0xEF:0x40:0x18").collect();
        assert!(matches.iter().any(|(_, chip)| chip.model == "W25Q128JV"));
        assert!(matches
            .iter()
            .all(|(_, chip)| chip.id == Some([0xef, 0x40, 0x18])));
        assert_eq!(search_models(None, "0xef-40-18").count(), matches.len());
        assert!(search_models(Some("GigaDevice"), "w25q128jv")
            .next()
            .is_none());
        assert!(search_models(None, ":--:").next().is_none());
    }

    #[test]
    fn legacy_write_profiles_have_consistent_geometry() {
        for chip in chips().iter().filter(|chip| !chip.requires_sfdp) {
            assert!(chip.sector.is_multiple_of(PAGE as u32));
            assert!(chip.capacity.is_multiple_of(chip.sector));
            assert!(chip.end(chip.capacity - 1, 1).is_ok());
            assert!(chip.end(chip.capacity - 1, 2).is_err());
            for alias in matching(chip.id.unwrap()).filter(|alias| !alias.requires_sfdp) {
                assert_eq!(
                    (chip.capacity, chip.sector, chip.erase, chip.four_byte),
                    (alias.capacity, alias.sector, alias.erase, alias.four_byte),
                );
            }
        }
        let chip = matching([0xef, 0x40, 0x19])
            .find(|chip| chip.model == "W25Q256FV")
            .unwrap();
        assert_eq!(chip.address(0x20, 0x0100_0000), [0x20, 1, 0, 0, 0]);
        assert!(matching([0xef, 0x40, 0x18]).any(FlashChip::has_status_controls));
    }

    #[test]
    fn manufacturer_inventory_preserves_verified_and_unverified_ids() {
        let mut keys = std::collections::BTreeSet::new();
        for chip in chips() {
            assert!(keys.insert((&chip.vendor, &chip.model, chip.id)));
            assert!(chip.capacity > 0 && chip.voltage.is_none_or(|(min, max)| min <= max));
            assert!(chip.id.is_some() || chip.requires_sfdp);
        }
        for vendor in [
            "ISSI",
            "GigaDevice",
            "Winbond",
            "XMC",
            "Puya",
            "Giantec",
            "Macronix",
            "XTX",
        ] {
            assert!(chips().iter().any(|chip| chip.vendor == vendor
                && (chip.voltage.is_some() || chip.nominal_voltage_mv.is_some())));
            assert!(chips()
                .iter()
                .any(|chip| chip.vendor == vendor && chip.id.is_some()));
        }
        let model = matching([0xef, 0x40, 0x18])
            .find(|chip| chip.has_status_controls())
            .unwrap();
        let discovery = Discovery {
            id: [0xef, 0x60, 0x18],
            sfdp: Ok(None),
        };
        assert!(discovery.programming_chip(Some(model)).is_err());
    }
}
