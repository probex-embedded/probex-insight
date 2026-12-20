// SPDX-License-Identifier: BSD-3-Clause

#[cfg(feature = "bundled-assets")]
use std::sync::OnceLock;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    ops::Range,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::Duration,
};

use probex_core::util::{read_bounded_file as read_file, Progress};
use probex_core::ProbeInfo;
use probex_runtime::RuntimeClient;
use serde::Deserialize;

mod agm;
mod arria;
mod dual_nor;
mod flashpro;
mod jic;
mod machxo3lf;
mod max_cpld;
mod pango;
pub mod qorc;
pub mod versal;
mod xvc;

pub use arria::BootSlot as ArriaBootSlot;
pub use dual_nor::{DualNor, Lane as NorLane};

#[cfg(feature = "bundled-assets")]
pub const CATALOG_JSON: &str = include_str!("../../../../desktop/assets/fpga-catalog.json");

#[derive(Deserialize)]
pub struct Tap {
    pub name: String,
    idcode: u32,
    mask: u32,
    pub ir: u8,
}

#[derive(Deserialize)]
pub struct Board {
    pub board_id: String,
    pub name: String,
    pub part: String,
    #[serde(default)]
    image_parts: Vec<String>,
    #[serde(default)]
    require_image_id: bool,
    gowin_device_version: Option<String>,
    #[serde(default)]
    pub family: Family,
    pub target_tap: usize,
    pub tap_chain: Vec<Tap>,
    pub default_hz: u32,
    pub max_hz: u32,
    pub flash_bytes: Option<u32>,
    jtag_flash_write_start: Option<u32>,
    jtag_flash_write_end: Option<u32>,
    max_sram_bytes: Option<usize>,
    pub boot_nor: Option<BootNor>,
    pub bridge: Option<String>,
    #[serde(default)]
    efinity_flash_svf: bool,
    #[serde(default)]
    embedded_configuration_flash: bool,
    #[serde(default)]
    pub flash_only: bool,
    passive_spi_hz: Option<u32>,
    configuration_io_mv: Option<(u16, u16)>,
    jtag_io_mv: Option<(u16, u16)>,
    slave_serial_hz: Option<u32>,
    pub direct_flash: Option<DirectFlash>,
    pub versal_qspi: Option<versal::QspiProfile>,
    dual_nor: Option<DualNor>,
    pds: Option<pango::Profile>,
    verification: HashMap<Mode, Verification>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Verification {
    ReferenceImage,
    RecoveryImage,
    SyntheticModel,
}

#[derive(Deserialize)]
pub struct BootNor {
    pub model: String,
    jedec: u32,
    #[serde(default)]
    alternate_jedec: Vec<u32>,
}

#[derive(Deserialize)]
pub struct DirectFlash {
    pub model: String,
    jedec: Option<[u8; 3]>,
    bytes: u32,
    voltage_mv: (u16, u16),
    max_hz: u32,
    quartus_jic: Option<jic::Profile>,
}

impl DirectFlash {
    pub(crate) fn chip(&self, voltage: Option<(u16, u16)>) -> Option<crate::spi::FlashChip> {
        self.jedec
            .map(|id| crate::spi::FlashChip::board_nor(&self.model, id, self.bytes, voltage))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Family {
    #[default]
    Xilinx,
    Spartan3e,
    Spartan6,
    GowinEmbedded,
    GowinNor,
    Anlogic,
    AnlogicEf3,
    Ecp5,
    Nexus,
    MachXo,
    Max10,
    MaxCpld,
    Cyclone,
    Arria10,
    Agilex5,
    SpartanUltraScale,
    Efinix,
    Pango,
    Ice40,
    GateMate,
    ForgeFpga,
    PolarFireVideo,
    AgmMegaPill,
    QuickLogicQorc,
}

impl Family {
    pub fn legacy_spartan(self) -> bool {
        matches!(self, Self::Spartan3e | Self::Spartan6)
    }
}

impl Board {
    pub fn verification(&self, mode: Mode) -> Verification {
        self.verification[&mode]
    }

    pub fn modes(&self) -> impl Iterator<Item = Mode> + '_ {
        [
            Mode::JtagSram,
            Mode::JtagFlash,
            Mode::EfinityFlashSvf,
            Mode::SpiSram,
            Mode::SlaveSerial,
            Mode::SpiFlash,
        ]
        .into_iter()
        .filter(|mode| match mode {
            Mode::JtagSram => !self.flash_only && !self.tap_chain.is_empty(),
            Mode::JtagFlash => self.embedded_flash() || self.flash_bytes.is_some(),
            Mode::EfinityFlashSvf => self.efinity_flash_svf,
            Mode::SpiSram => self.passive_spi_hz.is_some(),
            Mode::SlaveSerial => self.slave_serial_hz.is_some(),
            Mode::SpiFlash => self.direct_flash.is_some(),
        })
    }

    pub fn embedded_flash(&self) -> bool {
        self.embedded_configuration_flash
            || matches!(
                self.family,
                Family::GowinEmbedded | Family::Max10 | Family::MaxCpld
            )
    }

    pub fn capacity(&self, mode: Mode) -> Option<u32> {
        match mode {
            Mode::JtagFlash => self
                .flash_bytes
                .map(|size| size.min(self.jtag_flash_write_end.unwrap_or(size))),
            Mode::SpiFlash => self.direct_flash.as_ref().map(|nor| nor.bytes),
            _ => None,
        }
    }

    pub fn fixed_flash_offset(&self, mode: Mode) -> Option<u32> {
        (mode == Mode::JtagFlash)
            .then_some(self.jtag_flash_write_start)
            .flatten()
    }

    pub fn formats(&self, mode: Mode) -> &'static [&'static str] {
        match self.dual_nor(mode) {
            Some(DualNor::Vcu118) => return &["mcs"],
            Some(DualNor::Innova2) => return &["bin"],
            None => (),
        }
        if mode == Mode::SpiFlash && self.versal_qspi.is_some() {
            return &["pdi", "bin"];
        }
        if mode == Mode::SpiFlash && self.direct_jic() {
            return if self.direct_rpd() {
                &["rpd", "jic"]
            } else {
                &["jic"]
            };
        }
        match (self.family, mode) {
            (Family::Arria10, Mode::SpiFlash) => return &["sfp", "itb", "jffs2"],
            (Family::SpartanUltraScale, Mode::SpiFlash) => return &["pdi"],
            (Family::Efinix, Mode::EfinityFlashSvf) => return &["svf"],
            (Family::Efinix, Mode::SpiSram | Mode::SpiFlash) => return &["hex"],
            (Family::PolarFireVideo, Mode::SpiFlash) => return &["job", "bin"],
            (Family::AgmMegaPill, Mode::SpiFlash) => return &["prg"],
            (Family::Pango, Mode::SpiSram | Mode::SlaveSerial) => return &["sbit"],
            (Family::GateMate, Mode::SpiFlash) => return &["bit"],
            (Family::GateMate, _) => return &["bit", "cfg"],
            _ => {}
        }
        match (self.family, mode.flash()) {
            (Family::Xilinx, true) => &["bit", "bin"],
            (Family::GowinEmbedded | Family::GowinNor, _) => &["fs"],
            (Family::Ecp5, true) if self.fixed_flash_offset(mode).is_some() => &["bit"],
            (Family::Ecp5, true) => &["bit", "img"],
            (Family::MachXo, true) if self.board_id == "machXO3SK" => &["jed", "hex"],
            (Family::MachXo, true) => &["jed"],
            (Family::Max10, true) => &["pof"],
            (Family::MaxCpld, true) => &["svf"],
            (Family::Max10 | Family::Pango, false) => &["svf"],
            (Family::Cyclone, false) => &["rbf"],
            (Family::Cyclone, true) => &["jic", "rpd"],
            (Family::Efinix, true) if self.board_id == "titanium_ti180_j484_jtag" => {
                &["hex", "bin"]
            }
            (Family::Efinix, true) => &["hex"],
            (Family::Pango, true) => &["sfc"],
            (
                Family::Ice40 | Family::ForgeFpga | Family::AnlogicEf3 | Family::QuickLogicQorc,
                _,
            ) => &["bin"],
            _ => &["bit"],
        }
    }

    pub fn direct_jic(&self) -> bool {
        self.direct_flash
            .as_ref()
            .is_some_and(|nor| nor.quartus_jic.is_some())
    }

    pub fn direct_rpd(&self) -> bool {
        matches!(
            self.direct_flash.as_ref().and_then(|nor| nor.quartus_jic),
            Some(jic::Profile::Cyclone10GxRevB)
        )
    }

    pub fn flash_offset(&self, mode: Mode) -> bool {
        self.dual_nor(mode).is_none()
            && mode == Mode::JtagFlash
            && self.fixed_flash_offset(mode).is_none()
            && (matches!(self.family, Family::Xilinx | Family::Ecp5)
                || self.board_id == "titanium_ti180_j484_jtag")
    }

    pub fn dual_nor(&self, mode: Mode) -> Option<DualNor> {
        self.dual_nor.filter(|nor| nor.mode() == mode)
    }

    pub fn reports_sram_status(&self) -> bool {
        !matches!(
            self.family,
            Family::Anlogic | Family::Cyclone | Family::Efinix | Family::GateMate
        )
    }

    pub fn minimum_hz(&self, mode: Mode) -> u32 {
        match mode {
            Mode::SpiSram | Mode::SlaveSerial | Mode::SpiFlash | Mode::EfinityFlashSvf => 1_000_000,
            Mode::JtagFlash if self.family == Family::GowinEmbedded => 1_300_000,
            Mode::JtagFlash if self.family == Family::MaxCpld => max_cpld::CLOCK_HZ,
            _ => 1,
        }
    }

    pub fn maximum_hz(&self, mode: Mode) -> u32 {
        match mode {
            Mode::SpiSram => return self.passive_spi_hz.unwrap_or(0),
            Mode::SlaveSerial => return self.slave_serial_hz.unwrap_or(0),
            Mode::SpiFlash => return self.direct_flash.as_ref().map_or(0, |nor| nor.max_hz),
            Mode::EfinityFlashSvf => return 1_000_000,
            _ => {}
        }
        match (self.family, mode.flash()) {
            (Family::Pango, false) => 1_000_000,
            (Family::Spartan3e | Family::Spartan6 | Family::GateMate, true) => 1_000_000,
            (Family::GowinNor, true) => self.max_hz.min(2_000_000),
            (Family::Anlogic, true) => self.max_hz.min(6_000_000),
            (Family::Cyclone, true) => self.max_hz.min(20_000_000),
            (Family::Efinix, true) => 1_000_000,
            _ => self.max_hz,
        }
    }

    pub fn suggested_hz(&self, mode: Mode) -> u32 {
        if self.minimum_hz(mode) == 1_300_000 {
            2_000_000
        } else {
            self.default_hz
        }
    }

    pub fn spi_voltage(&self, mode: Mode) -> Option<(u16, u16)> {
        if mode == Mode::SpiSram && self.configuration_io_mv.is_some() {
            self.configuration_io_mv
        } else if mode == Mode::SpiFlash || (mode.spi() && self.family != Family::Pango) {
            self.direct_flash.as_ref().map(|nor| nor.voltage_mv)
        } else {
            None
        }
    }

    pub fn jtag_voltage(&self) -> Option<(u16, u16)> {
        if self.jtag_io_mv.is_some() {
            self.jtag_io_mv
        } else if self.board_id == "topaz_tz170_j484_jtag" {
            Some((3135, 3465))
        } else {
            matches!(self.family, Family::Spartan3e | Family::GateMate).then_some((2375, 2625))
        }
    }

    pub fn spi_mode(&self, mode: Mode) -> Option<crate::spi::Mode> {
        use crate::spi::Mode as BusMode;
        match mode {
            Mode::SpiFlash => Some(BusMode::Nor),
            Mode::SpiSram if matches!(self.family, Family::GateMate | Family::ForgeFpga) => {
                Some(BusMode::Configuration0)
            }
            Mode::SpiSram | Mode::SlaveSerial if self.family == Family::Pango => {
                Some(BusMode::Configuration0)
            }
            Mode::SlaveSerial if self.family == Family::AnlogicEf3 => Some(BusMode::Configuration0),
            Mode::SpiSram => Some(BusMode::Configuration3),
            _ => None,
        }
    }

    pub fn pango_strap(&self, mode: Mode) -> Option<&'static str> {
        let profile = self.pds.as_ref()?;
        match mode {
            Mode::SlaveSerial => Some(if profile.logos2() { "111" } else { "011" }),
            Mode::SpiSram => Some("101"),
            _ => None,
        }
    }
}

#[cfg(feature = "bundled-assets")]
pub fn boards() -> &'static [Board] {
    static CATALOG: OnceLock<Vec<Board>> = OnceLock::new();
    CATALOG.get_or_init(|| serde_json::from_str(CATALOG_JSON).expect("FPGA catalog"))
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub enum Page {
    #[default]
    Boards,
    Xvc,
}

#[derive(Clone, Copy, Debug, Deserialize, Hash, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    JtagSram,
    JtagFlash,
    EfinityFlashSvf,
    SpiSram,
    SlaveSerial,
    SpiFlash,
}

impl Mode {
    pub fn flash(self) -> bool {
        matches!(
            self,
            Self::JtagFlash | Self::EfinityFlashSvf | Self::SpiFlash
        )
    }

    pub fn spi(self) -> bool {
        matches!(self, Self::SpiSram | Self::SlaveSerial | Self::SpiFlash)
    }
}

pub enum Action {
    Detect,
    Program(Mode, u32),
    ReplayEfinityFlash {
        bridge: PathBuf,
        target: EfinityFlashTarget,
    },
    ProgramDualNor {
        secondary: PathBuf,
        selected: NorLane,
    },
    ProgramVersalQspi(NorLane),
}

pub struct FlashPreview {
    pub medium: String,
    pub location: FlashLocation,
    pub verification: FlashVerification,
}

pub enum FlashLocation {
    Linear(Range<usize>),
    Qorc {
        image: Range<usize>,
        metadata: Range<u32>,
    },
    Paired {
        span: Range<u32>,
        ranges: usize,
    },
    Offset(u32),
    ImageLayout,
}

pub enum FlashVerification {
    Readback,
    ReadbackAndReload,
    ReloadStatus,
    Configuration,
    Svf(Option<u64>),
}

pub enum RunOutcome {
    Complete,
    Cancelled,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Scu35Slot {
    #[default]
    Update,
    Fallback,
}

impl Scu35Slot {
    pub fn start(self) -> u32 {
        match self {
            Self::Update => 0,
            Self::Fallback => 0x0018_0000,
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum EfinityFlashTarget {
    #[default]
    Lower,
    Upper,
    Both,
}

impl EfinityFlashTarget {
    pub fn export_name(self) -> &'static str {
        match self {
            Self::Lower => "lower",
            Self::Upper => "upper",
            Self::Both => "both",
        }
    }
}

pub struct Backend {
    executable: PathBuf,
    resources: PathBuf,
}

impl Backend {
    fn for_application(exe: &Path, macos: bool) -> Result<Self, String> {
        let directory = exe
            .parent()
            .ok_or("Unable to locate the FPGA backend directory")?;
        let filename = format!("openFPGALoader{}", std::env::consts::EXE_SUFFIX);
        if macos && directory.ends_with("MacOS") {
            if let Some(contents) = directory.parent().filter(|path| path.ends_with("Contents")) {
                return Ok(Self {
                    executable: contents.join("Helpers").join(filename),
                    resources: contents.join("Resources").join("fpga"),
                });
            }
        }
        let resources = directory.join("fpga");
        Ok(Self {
            executable: resources.join(filename),
            resources,
        })
    }
}

pub fn backend() -> Result<Backend, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let backend = Backend::for_application(&exe, cfg!(target_os = "macos"))?;
    if !backend.executable.is_file() {
        return Err(format!(
            "Missing FPGA backend: {}",
            backend.executable.display()
        ));
    }
    Ok(backend)
}

#[cfg(feature = "bundled-assets")]
pub fn check_backend() -> Result<(), String> {
    let backend = backend()?;
    let path = backend.resources.join("fpga-catalog.json");
    let catalog = std::fs::read(&path).map_err(|error| format!("{}: {error}", path.display()))?;
    if catalog != CATALOG_JSON.as_bytes() {
        return Err("Packaged FPGA catalog differs from the desktop catalog".into());
    }
    for bridge in boards().iter().filter_map(|board| board.bridge.as_deref()) {
        let path = backend.resources.join(bridge);
        if !path.is_file() {
            return Err(format!("Missing JTAG-SPI bridge: {}", path.display()));
        }
    }
    let status = Command::new(&backend.executable)
        .arg("--version")
        .status()
        .map_err(|error| error.to_string())?;
    if !status.success() {
        return Err(format!("FPGA backend version check failed: {status}"));
    }
    let sample = image_snapshot(
        "svf",
        b"SIR 5 TDI (08); SDR 16 TDI (0000) TDO (00C2) MASK (00FF);\n",
    )?;
    preflight_flash_svf(&backend, &sample).map(|_| ())
}

pub fn inspect_image(
    board: &Board,
    mode: Mode,
    offset: u32,
    path: &Path,
) -> Result<(&'static str, Vec<u8>, usize), String> {
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if mode == Mode::EfinityFlashSvf {
        if !board.efinity_flash_svf || extension != "svf" {
            return Err("Select an Efinity Flash SVF export for this board".into());
        }
        let bytes = read_file(path, 256 * 1024 * 1024)?;
        let size = bytes.len();
        if size == 0 {
            return Err("The Efinity Flash SVF is empty".into());
        }
        return Ok(("svf", bytes, size));
    }
    if let Some(start) = board
        .fixed_flash_offset(mode)
        .filter(|&start| offset != start)
    {
        return Err(format!(
            "The user bitstream starts at Flash offset {start:#x}"
        ));
    }
    let arria_slot = if mode == Mode::SpiFlash && board.family == Family::Arria10 {
        Some(ArriaBootSlot::at(offset).ok_or("Select an Arria 10 J23 boot partition")?)
    } else {
        None
    };
    let limit = if let Some(slot) = arria_slot {
        slot.capacity()
    } else if board.family == Family::QuickLogicQorc && mode == Mode::SpiFlash {
        if offset != qorc::APP_OFFSET {
            return Err("QORC app FPGA images start at Flash offset 0x40000".into());
        }
        qorc::APP_CAPACITY
    } else if mode == Mode::SpiFlash && board.family == Family::SpartanUltraScale {
        let fallback = Scu35Slot::Fallback.start();
        match offset {
            0 => fallback as usize,
            offset if offset == fallback => board
                .capacity(mode)
                .and_then(|size| size.checked_sub(fallback))
                .filter(|&size| size > 0)
                .ok_or("Missing SCU35 fallback region")?
                as usize,
            _ => return Err("Select the SCU35 update or fallback slot".into()),
        }
    } else {
        match (mode.flash(), offset) {
            (true, 0) if mode == Mode::JtagFlash && board.embedded_flash() => 16 * 1024 * 1024,
            (true, offset) => board
                .capacity(mode)
                .and_then(|size| size.checked_sub(offset))
                .filter(|&size| size > 0)
                .ok_or("Flash address is outside this board's supported NOR range")?
                as usize,
            _ => board.max_sram_bytes.unwrap_or(16 * 1024 * 1024),
        }
    };
    let formats = arria_slot.map_or_else(|| board.formats(mode), ArriaBootSlot::formats);
    let kind = formats
        .iter()
        .copied()
        .find(|&format| format == extension)
        .ok_or_else(|| format!("Select a {} image for {}", formats.join(" / "), board.name))?;
    let file_limit = match (board.family, kind) {
        (Family::Arria10 | Family::QuickLogicQorc, _)
        | (Family::SpartanUltraScale, "pdi")
        | (Family::Cyclone, "rpd")
            if mode == Mode::SpiFlash =>
        {
            limit
        }
        (Family::Efinix, "bit" | "hex") => limit * 4, // One byte per line, with CRLF.
        (Family::MachXo, "hex") => machxo3lf::MAX_HEX_BYTES,
        (Family::GateMate, "cfg") => limit * 4 + 64 * 1024,
        (Family::GowinEmbedded | Family::GowinNor, "fs") => limit * 10 + 64 * 1024,
        (Family::Pango, "svf") => limit * 3,
        (Family::MaxCpld, "svf") => 2 * 1024 * 1024,
        (Family::PolarFireVideo, "job") => limit * 2, // Includes the fabric programming archive.
        (Family::AgmMegaPill, "prg") => limit * 14 + 4 * 1024 * 1024,
        _ => limit + 64 * 1024,
    };
    let mut bytes = read_file(path, file_limit)?;
    if board.family == Family::MachXo && kind == "hex" {
        let (jedec, size) = machxo3lf::configuration_jedec(&bytes, &board.part)?;
        return Ok(("jed", jedec, size));
    }
    if board.family == Family::QuickLogicQorc && mode == Mode::SpiFlash {
        qorc::validate(&bytes)?;
        let size = bytes.len();
        return Ok((kind, bytes, size));
    }
    if let Some(slot) = arria_slot {
        let size = bytes.len();
        return Ok((kind, slot.prepare(bytes)?, size));
    }
    if board.family == Family::SpartanUltraScale && kind == "pdi" {
        check_spartan_us_pdi(&bytes)?;
        let size = bytes.len();
        return Ok((kind, bytes, size));
    }
    if let Some(profile) = board
        .direct_flash
        .as_ref()
        .and_then(|nor| nor.quartus_jic)
        .filter(|_| mode == Mode::SpiFlash && kind == "jic")
    {
        if offset != 0 {
            return Err("A Quartus JIC image requires Flash offset zero".into());
        }
        let payload = jic::into_image(profile, bytes, limit)?;
        return Ok((kind, payload, limit));
    }
    if mode == Mode::SpiFlash && board.direct_rpd() && kind == "rpd" {
        if bytes.is_empty() || bytes.len() > limit {
            return Err("The Quartus RPD will not fit in the selected address range".into());
        }
        for byte in &mut bytes {
            *byte = byte.reverse_bits();
        }
        let size = bytes.len();
        return Ok((kind, bytes, size));
    }
    if board.family == Family::AgmMegaPill && mode == Mode::SpiFlash {
        if offset != 0 {
            return Err("MegaPill AS images start at Flash offset zero".into());
        }
        let image = agm::flash_image(&board.part, &bytes, limit)?;
        let size = image.len();
        return Ok(("bin", image, size));
    }
    if board.family == Family::MaxCpld {
        let size = max_cpld::Profile::for_part(&board.part)?.validate(&bytes)?;
        return Ok((kind, bytes, size));
    }
    if board.family == Family::PolarFireVideo {
        if mode != Mode::SpiFlash || offset != 0 {
            return Err("PolarFire Video Kit external SPI images start at offset zero".into());
        }
        let image = if kind == "job" {
            flashpro::mpf300t_spi_image(&bytes, limit)?.to_vec()
        } else {
            bytes
        };
        let count = image.len();
        if count == 0 || count > limit {
            return Err("PolarFire SPI image is empty or exceeds U30 capacity".into());
        }
        return Ok(("bin", image, count));
    }
    let eg4_package = match board.part.as_str() {
        "EG4S20BG256" => Some("BG256"),
        "EG4D20EG176" => Some("EQFP176"),
        _ => None,
    };
    if let Some(package) = eg4_package {
        let size = eg4_td_size(&bytes, package, board.tap_chain[board.target_tap].idcode)?;
        if size > limit {
            return Err("The TD payload will not fit in the selected address range".into());
        }
        return Ok((kind, bytes, size));
    }
    if board.family == Family::ForgeFpga {
        let mut bytes = bytes;
        let sync = [0xaa, 0x22, 0xff, 0x11];
        if mode == Mode::SpiSram {
            if bytes.len() != 46_408
                || !bytes
                    .strip_prefix(&[0; 1280])
                    .is_some_and(|data| data.starts_with(&sync))
            {
                return Err("Select the SLG47910 FPGA_bitstream_MCU.bin export".into());
            }
        } else {
            const CONFIG_BYTES: usize = 48 * 1024;
            if offset != 0 || bytes.len() < CONFIG_BYTES || !bytes.starts_with(&sync) {
                return Err(
                    "Select the SLG47910 FPGA_bitstream_FLASH_MEM.bin export at offset zero".into(),
                );
            }
            let tail = &bytes[CONFIG_BYTES..];
            if !tail.is_empty()
                && (bytes.len() != limit
                    || !(tail.iter().all(|&b| b == 0) || tail.iter().all(|&b| b == 0xff)))
            {
                return Err("Expected 48 KiB of configuration or a padded full-chip export".into());
            }
            bytes.truncate(CONFIG_BYTES);
        }
        let size = bytes.len();
        return Ok((kind, bytes, size));
    }
    if board.family.legacy_spartan() && offset != 0 {
        return Err("A Spartan boot image must start at Flash offset zero".into());
    }
    if board.family == Family::GateMate {
        if offset != 0 {
            return Err("A GateMate boot image must start at Flash offset zero".into());
        }
        let payload = if kind == "cfg" {
            let text = std::str::from_utf8(&bytes).map_err(|_| "GateMate CFG must be text")?;
            text.lines()
                .map(|line| line.split_once("//").map_or(line, |(data, _)| data).trim())
                .filter(|line| !line.is_empty())
                .map(|line| u8::from_str_radix(line, 16).map_err(|_| "Invalid GateMate CFG byte"))
                .collect::<Result<Vec<_>, _>>()?
        } else {
            bytes
        };
        if payload.len() < 16 || !payload.starts_with(&[0xd9, 0x01, 0xed, 0x96]) {
            return Err("Select a raw GateMate configuration bitstream".into());
        }
        if payload.len() > limit {
            return Err("The image will not fit in the selected address range".into());
        }
        let size = payload.len();
        return Ok(("bit", payload, size));
    }
    if board.family == Family::Nexus
        || (board.family == Family::MachXo && kind == "bit" && board.require_image_id)
    {
        if offset != 0 {
            return Err("A Lattice bitstream starts at offset zero".into());
        }
        let size = lattice_bit_size(board, mode, &bytes)?;
        if size > limit {
            return Err("The image will not fit in the selected address range".into());
        }
        return Ok((kind, bytes, size));
    }
    if board.family == Family::Ecp5 && board.require_image_id {
        let configuration_bytes = lattice_bit_size(board, Mode::JtagSram, &bytes)?;
        let size = if kind == "img" {
            bytes.len()
        } else {
            configuration_bytes
        };
        if size > limit {
            return Err("The image will not fit in the selected address range".into());
        }
        return Ok((kind, bytes, size));
    }
    if matches!(kind, "sbit" | "sfc") {
        let pds = board.pds.as_ref().ok_or("Board has no PDS image profile")?;
        let id = board.tap_chain[board.target_tap].idcode;
        if kind == "sbit" {
            let payload = pds.sbit(&bytes, id, mode == Mode::SpiSram)?.to_vec();
            let count = payload.len();
            return Ok((kind, payload, count));
        }
        if offset != 0 {
            return Err("PDS boot images require Flash offset zero".into());
        }
        pds.sfc(&bytes, id)?;
    }
    if kind == "fs" {
        let payload_len = gowin_payload_len(board, &bytes)?;
        if payload_len > limit {
            return Err("The image will not fit in the selected address range".into());
        }
        return Ok((kind, bytes, payload_len));
    }
    if board.family == Family::Efinix {
        let (bytes, payload_len) = if kind == "bin" {
            if offset == 0 {
                return Err("A Ti180 raw application image needs its nonzero Flash offset".into());
            }
            let len = bytes.len();
            (bytes, len)
        } else {
            if kind == "hex" && offset != 0 {
                return Err("An Efinity SPI Active HEX image starts at Flash offset zero".into());
            }
            prepare_efinity(board, mode, bytes)?
        };
        if payload_len == 0 || payload_len > limit {
            return Err("The image will not fit in the selected address range".into());
        }
        return Ok((kind, bytes, payload_len));
    }
    if board.family == Family::Cyclone && kind == "jic" {
        if offset != 0 {
            return Err("A Quartus JIC image requires Flash offset zero".into());
        }
        let payload = jic::payload_range(jic::Profile::De0Nano, &bytes, limit)?;
        return Ok((kind, bytes, payload.len()));
    }
    let xilinx = board.family == Family::Xilinx || board.family.legacy_spartan();
    let payload = if kind == "bit" && xilinx {
        bit_payload(board, &bytes)?
    } else {
        &bytes
    };
    if payload.is_empty() || (kind != "svf" && payload.len() > limit) {
        return Err("The image will not fit in the selected address range".into());
    }
    if xilinx {
        validate_sync_and_id(
            board,
            payload,
            kind == "bin" || board.family.legacy_spartan() || board.require_image_id,
        )?;
    } else if kind == "jed" {
        let text = std::str::from_utf8(payload).map_err(|_| "Lattice JEDEC must be text")?;
        let part = text
            .split('*')
            .find_map(|field| field.trim().strip_prefix("NOTE DEVICE NAME:"))
            .ok_or("The Diamond JEDEC is missing its device name")?;
        check_package(board, part)?;
    }
    let payload_len = payload.len();
    Ok((kind, bytes, payload_len))
}

fn check_spartan_us_pdi(bytes: &[u8]) -> Result<(), String> {
    // AMD UG1283 Spartan UltraScale+ boot header. SelectMAP bytes at the
    // start are outside the checksum and can vary with export settings.
    let header = bytes
        .get(..0x340)
        .ok_or("Incomplete Spartan UltraScale+ PDI boot header")?;
    if &header[0x10..0x18] != b"\xaa\x99\x55\x66XNLX" {
        return Err("Invalid Spartan UltraScale+ PDI boot signature".into());
    }
    let checksum = header[0x10..].chunks_exact(4).fold(0u32, |sum, bytes| {
        sum.wrapping_add(u32::from_le_bytes(bytes.try_into().unwrap()))
    });
    if checksum != u32::MAX {
        return Err("Invalid Spartan UltraScale+ PDI boot header checksum".into());
    }
    let word = |offset| u32::from_le_bytes(header[offset..offset + 4].try_into().unwrap()) as u64;
    let (source, data, plm) = (word(0x1c), word(0x28), word(0x30));
    if source < 0x340 || data == 0 || plm == 0 || source + data + plm > bytes.len() as u64 {
        return Err("The PDI is missing its PLM or programmable logic data".into());
    }
    Ok(())
}

fn eg4_td_size(image: &[u8], package: &str, idcode: u32) -> Result<usize, String> {
    let mut position = 0;
    let mut architecture = None;
    let mut image_package = None;
    for line in image.split_inclusive(|&byte| byte == b'\n') {
        position += line.len();
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            break;
        }
        if !line.starts_with(b"#") {
            return Err("Invalid Anlogic TD bitstream header".into());
        }
        if let Some(value) = line.strip_prefix(b"# Architecture: ") {
            architecture = Some(value);
        }
        if let Some(value) = line.strip_prefix(b"# Package: ") {
            image_package = Some(value);
        }
    }
    if architecture != Some(b"eagle_s20") || image_package != Some(package.as_bytes()) {
        return Err(format!("Select an eagle_s20 TD bitstream for {package}"));
    }
    let mut blocks = &image[position..];
    let mut prologue = Vec::with_capacity(128);
    let mut size = 0usize;
    while !blocks.is_empty() {
        let (header, rest) = blocks
            .split_first_chunk::<2>()
            .ok_or("Truncated TD block")?;
        let bits = u16::from_be_bytes(*header);
        if bits % 8 != 0 {
            return Err("TD block length must be a multiple of eight bits".into());
        }
        let block_bytes = usize::from(bits / 8);
        let (data, next) = rest
            .split_at_checked(block_bytes)
            .ok_or("Truncated TD payload")?;
        let prefix_len = data.len().min(128 - prologue.len());
        prologue.extend_from_slice(&data[..prefix_len]);
        size += block_bytes;
        blocks = next;
    }
    let mut expected = [0xf0, 0, 0, 0x06, 0, 0, 0, 0];
    expected[4..].copy_from_slice(&idcode.to_be_bytes());
    if !prologue
        .windows(expected.len())
        .any(|word| word == expected)
    {
        return Err(format!(
            "The TD bitstream does not identify FPGA {idcode:#010x}"
        ));
    }
    Ok(size)
}

fn check_package(board: &Board, part: &str) -> Result<(), String> {
    let part = part.trim();
    if !part.eq_ignore_ascii_case(&board.part)
        && !board
            .image_parts
            .iter()
            .any(|allowed| part.eq_ignore_ascii_case(allowed))
    {
        return Err(format!("Image part {part} does not match {}", board.part));
    }
    Ok(())
}

fn lattice_bit_size(board: &Board, mode: Mode, bytes: &[u8]) -> Result<usize, String> {
    let has_signature = bytes.starts_with(b"LSCC");
    let image = bytes.strip_prefix(b"LSCC").unwrap_or(bytes);
    let header = image
        .strip_prefix(&[0xff, 0])
        .ok_or("Select a Lattice .bit file")?;
    let preamble = header
        .iter()
        .position(|&byte| byte == 0xff)
        .ok_or("Lattice configuration preamble is missing")?;
    if let Some(part) = header[..preamble]
        .split(|&byte| byte == 0)
        .find_map(|field| field.strip_prefix(b"Part:"))
    {
        check_package(
            board,
            std::str::from_utf8(part).map_err(|_| "Invalid Lattice part name")?,
        )?;
    } else if board.require_image_id {
        return Err("The Lattice bitstream needs a Part header to identify the package".into());
    }
    let config = &header[preamble..];
    let preamble_end = config.iter().take_while(|&&byte| byte == 0xff).count();
    if preamble_end < 3 || config.get(preamble_end..preamble_end + 2) != Some(&[0xbd, 0xb3]) {
        return Err("Select an unencrypted Lattice .bit file".into());
    }

    let mut commands = &config[preamble_end + 2..];
    let id = loop {
        match commands {
            [0xff, rest @ ..] | [0x3b, _, _, _, rest @ ..] | [0x46 | 0x79, _, _, _, rest @ ..] => {
                commands = rest
            }
            [0x02, _, _, _, _, _, _, _, _, _, _, _, rest @ ..] => commands = rest,
            [0x22, _, _, _, _, _, _, _, rest @ ..] => commands = rest,
            [0xe2, _, _, _, a, b, c, d, ..] => break u32::from_be_bytes([*a, *b, *c, *d]),
            _ => {
                return Err("Lattice configuration is missing a complete VERIFY_ID command".into())
            }
        }
    };
    let tap = &board.tap_chain[board.target_tap];
    if id & tap.mask != tap.idcode & tap.mask {
        return Err(format!(
            "Lattice image IDCODE {id:#010x} does not match {}",
            board.part
        ));
    }

    Ok(if mode.flash() {
        bytes.len() + if has_signature { 0 } else { 4 }
    } else {
        config.len() - (preamble_end - 3)
    })
}

fn gowin_payload_len(board: &Board, image: &[u8]) -> Result<usize, String> {
    let text = std::str::from_utf8(image).map_err(|_| "Gowin FS must be text")?;
    let tap = &board.tap_chain[board.target_tap];
    let mut header = true;
    let mut idcode = None;
    let mut has_part = false;
    let mut device_version = None;
    let mut bytes = 0;
    for line in text.lines() {
        if let Some(part) = line.strip_prefix("//Part Number:") {
            check_package(board, part)?;
            has_part = true;
        }
        if let Some(version) = line.strip_prefix("//Device Version:") {
            device_version = Some(version.trim());
        }
        if line.starts_with('/') {
            continue;
        }
        if line.is_empty() || line.len() % 8 != 0 || !line.bytes().all(|b| matches!(b, b'0' | b'1'))
        {
            return Err("Invalid data row in Gowin FS".into());
        }
        bytes += line.len() / 8;
        if header {
            match u8::from_str_radix(&line[..8], 2).unwrap() & 0x7f {
                0x06 if line.len() == 64 => idcode = u32::from_str_radix(&line[32..], 2).ok(),
                0x3b => header = false,
                _ => {}
            }
        }
    }
    let idcode = idcode.ok_or("Gowin FS is missing the FPGA IDCODE")?;
    if idcode & tap.mask != tap.idcode & tap.mask {
        return Err("Image IDCODE does not match the selected FPGA".into());
    }
    if board.require_image_id && !has_part {
        return Err("Gowin FS needs its Part Number header to identify the package".into());
    }
    if let Some(expected) = board.gowin_device_version.as_deref() {
        let actual = device_version.ok_or("Gowin FS is missing the Device Version header")?;
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "Image device version {actual} does not match version {expected}"
            ));
        }
    }
    Ok(bytes)
}

fn prepare_efinity(board: &Board, mode: Mode, bytes: Vec<u8>) -> Result<(Vec<u8>, usize), String> {
    let text =
        std::str::from_utf8(&bytes).map_err(|_| "Efinity images contain one hex byte per line")?;
    let mut header = String::new();
    let mut decoded = mode
        .spi()
        .then(|| Vec::with_capacity(bytes.len().div_ceil(3)));
    let mut length = 0;
    for line in text.lines() {
        let byte = (line.len() == 2)
            .then(|| u8::from_str_radix(line, 16).ok())
            .flatten()
            .ok_or("Efinity images contain one hex byte per line")?;
        if length < 4096 && byte.is_ascii() {
            header.push(char::from(byte));
        }
        if let Some(payload) = &mut decoded {
            payload.push(byte);
        }
        length += 1;
    }
    let header = header
        .split_once("PADDED_BITS")
        .map_or(header.as_str(), |(fields, _)| fields);
    let field = |name| {
        header
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .map(str::trim)
    };
    if let Some(device) = field("Device: ") {
        if !board
            .image_parts
            .iter()
            .any(|part| part.eq_ignore_ascii_case(device.trim()))
        {
            return Err(format!(
                "Efinity image device {device} does not match {}",
                board.part
            ));
        }
    } else if mode.spi() || board.require_image_id {
        return Err("The Efinity image must identify the FPGA package".into());
    }
    match mode {
        Mode::SpiSram if field("Mode: ") != Some("passive") || field("Width: ") != Some("1") => {
            return Err("Select an Efinity SPI Passive x1 HEX image".into());
        }
        Mode::SpiFlash
            if field("Mode: ") != Some("active")
                && !(field("Mode: ").is_none()
                    && board.part == "T8F81"
                    && decoded.as_deref().is_some_and(t8_four_slot_image)) =>
        {
            return Err("Select an Efinity SPI Active HEX image".into());
        }
        Mode::JtagFlash if field("Mode: ") == Some("passive") => {
            return Err("Select an Efinity SPI Active image for Flash".into());
        }
        _ => {}
    }
    Ok((decoded.unwrap_or(bytes), length))
}

fn t8_four_slot_image(image: &[u8]) -> bool {
    // The legacy Efinity CBSEL export omits Mode. Its four fixed-length
    // T8F81 slots and the erased gaps distinguish it from a Passive export.
    const SLOT_BYTES: usize = 173_380;
    const STARTS: [usize; 4] = [0, 0x2b000, 0x56000, 0x81000];
    image.len() == STARTS[3] + SLOT_BYTES
        && STARTS.iter().all(|&start| {
            let header = &image[start..start + 256];
            header.starts_with(b"Version: 2018.4.")
                && header
                    .windows(b"\nFamily: Trion\nDevice: T8F81\n".len())
                    .any(|window| window == b"\nFamily: Trion\nDevice: T8F81\n")
        })
        && STARTS.windows(2).all(|range| {
            image[range[0] + SLOT_BYTES..range[1]]
                .iter()
                .all(|&byte| byte == 0xff)
        })
}

fn bit_payload<'a>(board: &Board, image: &'a [u8]) -> Result<&'a [u8], String> {
    let mut data = image
        .strip_prefix(b"\0\x09\x0f\xf0\x0f\xf0\x0f\xf0\x0f\xf0\0\0\x01")
        .ok_or("Invalid Xilinx .bit header")?;
    for tag in b"abcd" {
        let (header, body) = data.split_at_checked(3).ok_or("Truncated .bit header")?;
        if header[0] != *tag {
            return Err("Invalid .bit header fields".into());
        }
        let len = usize::from(u16::from_be_bytes([header[1], header[2]]));
        let (value, next) = body.split_at_checked(len).ok_or("Truncated .bit field")?;
        if *tag == b'b' {
            let part = std::str::from_utf8(value)
                .map_err(|_| "Invalid .bit part name")?
                .trim_end_matches('\0')
                .to_ascii_lowercase();
            let part = part.strip_prefix("xc").unwrap_or(&part);
            if !board.image_parts.iter().any(|target| target == part) {
                return Err(format!("Image part {part} does not match {}", board.part));
            }
        }
        data = next;
    }
    let (header, payload) = data.split_at_checked(5).ok_or("Missing .bit payload")?;
    let len = u32::from_be_bytes(header[1..5].try_into().unwrap()) as usize;
    if header[0] != b'e' || len != payload.len() {
        return Err("Invalid .bit payload length".into());
    }
    Ok(payload)
}

fn validate_sync_and_id(board: &Board, bytes: &[u8], require_id: bool) -> Result<(), String> {
    let sync = bytes
        .windows(4)
        .take(4096)
        .position(|window| window == [0xaa, 0x99, 0x55, 0x66])
        .ok_or("Xilinx configuration sync word is missing")?
        + 4;
    let tap = &board.tap_chain[board.target_tap];
    // Spartan-6 uses 16-bit configuration words. The IDCODE remains 32 bits.
    let header: &[u8] = match board.family {
        Family::Spartan3e => &[0x30, 0x01, 0xc0, 0x01],
        Family::Spartan6 => &[0x31, 0xc2],
        _ => &[0x30, 0x01, 0x80, 0x01],
    };
    let configuration = &bytes[sync..];
    let id = configuration
        .chunks_exact(header.len())
        .take(512)
        .position(|word| word == header)
        .and_then(|index| {
            let start = (index + 1) * header.len();
            configuration.get(start..start + 4)
        })
        .map(|word| u32::from_be_bytes(word.try_into().unwrap()));
    if id.is_some_and(|code| code & tap.mask != tap.idcode & tap.mask) {
        return Err("Image IDCODE does not match the selected FPGA".into());
    }
    if require_id && id.is_none() {
        return Err("Image is missing the FPGA IDCODE configuration packet".into());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn run(
    board: &Board,
    action: Action,
    runtime: &RuntimeClient,
    debugger: &ProbeInfo,
    hz: u32,
    image: &Path,
    external_level_shifter: bool,
    confirm: impl FnOnce(FlashPreview) -> bool,
    progress: impl Fn(Progress),
) -> Result<RunOutcome, String> {
    run_with_cancel(
        board,
        action,
        runtime,
        debugger,
        hz,
        image,
        external_level_shifter,
        confirm,
        progress,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn run_with_cancel(
    board: &Board,
    action: Action,
    runtime: &RuntimeClient,
    debugger: &ProbeInfo,
    hz: u32,
    image: &Path,
    external_level_shifter: bool,
    confirm: impl FnOnce(FlashPreview) -> bool,
    progress: impl Fn(Progress),
    cancel: Option<std::sync::Arc<AtomicBool>>,
) -> Result<RunOutcome, String> {
    let check_cancel = || {
        if cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            Err("Operation cancelled".to_owned())
        } else {
            Ok(())
        }
    };
    check_cancel()?;
    let step = |name| progress(Progress::Stage(name, 0, 0));
    let log = |line| progress(Progress::Message(line));
    let mut paired = None;
    let mut versal_lane = None;
    let (mode, offset, detect, replay) = match action {
        Action::Program(mode, offset)
            if mode != Mode::EfinityFlashSvf
                && board.dual_nor(mode).is_none()
                && (mode != Mode::SpiFlash || board.versal_qspi.is_none())
                && board.modes().any(|available| available == mode) =>
        {
            (mode, offset, false, None)
        }
        Action::ProgramDualNor {
            secondary,
            selected,
        } => {
            let profile = board
                .dual_nor
                .ok_or("This board has no paired NOR operation")?;
            paired = Some((profile, selected, profile.read_pair(image, &secondary)?));
            (profile.mode(), profile.offset(), false, None)
        }
        Action::ProgramVersalQspi(lane) => {
            let profile = board
                .versal_qspi
                .as_ref()
                .ok_or("This board has no Versal QSPI operation")?;
            versal_lane = Some((profile, lane));
            (Mode::SpiFlash, 0, false, None)
        }
        Action::ReplayEfinityFlash { bridge, target } if board.efinity_flash_svf => {
            (Mode::EfinityFlashSvf, 0, false, Some((bridge, target)))
        }
        Action::Detect => (
            board
                .modes()
                .find(|mode| !mode.spi())
                .ok_or("This board has no JTAG operation")?,
            0,
            true,
            None,
        ),
        _ => return Err("The selected board does not provide this operation".into()),
    };
    if !(board.minimum_hz(mode)..=board.maximum_hz(mode)).contains(&hz) {
        return Err("Clock exceeds the board's tested range".into());
    }
    if let Some(wire) = board.spi_mode(mode) {
        let (lane, bytes) = if let Some((profile, lane)) = versal_lane {
            let capacity = board
                .capacity(mode)
                .ok_or("Missing Versal boot NOR capacity")?;
            let name = if lane == NorLane::Primary {
                "QSPI0"
            } else {
                "QSPI1"
            };
            (Some(name), profile.qspi_lane(image, lane, capacity)?)
        } else if let Some((_, lane, pair)) = paired {
            let [primary, secondary] = pair.images;
            let bytes = if lane == NorLane::Primary {
                primary
            } else {
                secondary
            };
            (Some(lane.name()), bytes)
        } else {
            (None, inspect_image(board, mode, offset, image)?.1)
        };
        let nor = if mode == Mode::SpiFlash {
            let nor = board
                .direct_flash
                .as_ref()
                .ok_or("Board SPI NOR definition is missing")?;
            let image = offset as usize..offset as usize + bytes.len();
            let location = if board.family == Family::QuickLogicQorc {
                FlashLocation::Qorc {
                    image,
                    metadata: qorc::METADATA_OFFSET
                        ..qorc::METADATA_OFFSET + qorc::METADATA_BYTES as u32,
                }
            } else {
                FlashLocation::Linear(image)
            };
            let medium = lane.map_or_else(
                || nor.model.clone(),
                |lane| format!("{lane} · {}", nor.model),
            );
            if !confirm(FlashPreview {
                medium,
                location,
                verification: FlashVerification::Readback,
            }) {
                return Ok(RunOutcome::Cancelled);
            }
            Some(nor)
        } else {
            None
        };
        check_cancel()?;
        step("Attach");
        let voltage = (!external_level_shifter)
            .then(|| board.spi_voltage(mode))
            .flatten();
        let mut bus = crate::spi::Bus::open_resolved(
            runtime,
            &xvc::probe_selector(debugger),
            hz,
            wire,
            voltage,
        )?;
        bus.set_cancel_flag(cancel.clone());
        log(format!("SPI clock: {} Hz", bus.clock_hz));
        let result = if let Some(nor) = nor {
            match (nor.chip(voltage), board.family) {
                (Some(chip), Family::QuickLogicQorc) => bus
                    .program_qorc_fpga(&chip, &bytes, &progress)
                    .and(bus.close()),
                (Some(chip), Family::Pango) => bus.program_pds_nor(&chip, offset, &bytes, progress),
                (Some(chip), Family::ForgeFpga) => {
                    bus.program_forgefpga_nor(&chip, &bytes, progress)
                }
                (Some(chip), _) => {
                    bus.program(&chip, offset, &bytes, &progress)
                        .and(bus.close())?;
                    if let Some(lane) = lane {
                        log(format!("{lane} NOR readback matched"));
                    }
                    Ok(())
                }
                (None, _) => bus.program_epcs64(&bytes, progress),
            }
        } else {
            match board.family {
                Family::Ice40 => bus.ice40(&bytes, progress),
                Family::Efinix => bus.efinix_passive(&bytes, progress),
                Family::GateMate => bus.gate_mate_passive(&bytes, progress),
                Family::ForgeFpga => bus.slg47910_target(&bytes, progress),
                Family::AnlogicEf3 => bus.ef3_slave_serial(&bytes, progress),
                Family::Pango if mode == Mode::SlaveSerial => {
                    bus.pango_slave_serial(&bytes, progress)
                }
                Family::Pango => {
                    let tap = &board.tap_chain[board.target_tap];
                    bus.pango_slave_spi(&bytes, tap.idcode, tap.mask, progress)
                }
                _ => Err("The board has no compatible SPI configuration protocol".into()),
            }
        };
        return result.map(|()| RunOutcome::Complete);
    }

    let mut preview = None;
    let artifacts = if detect {
        None
    } else {
        step("Prepare");
        let loader = backend()?;
        let (snapshot, secondary_snapshot, size, location) =
            if let Some((profile, _, pair)) = paired {
                let [primary, secondary] = pair.images;
                let extension = profile.extension();
                let location = FlashLocation::Paired {
                    span: pair.address_span,
                    ranges: pair.range_count,
                };
                (
                    image_snapshot(extension, &primary)?,
                    Some(image_snapshot(extension, &secondary)?),
                    primary.len(),
                    location,
                )
            } else {
                let (extension, bytes, size) = inspect_image(board, mode, offset, image)?;
                let location = if board.embedded_flash() || mode == Mode::EfinityFlashSvf {
                    FlashLocation::ImageLayout
                } else if matches!(
                    board.family,
                    Family::Nexus
                        | Family::Xilinx
                        | Family::Spartan3e
                        | Family::Spartan6
                        | Family::GowinNor
                        | Family::Efinix
                        | Family::GateMate
                        | Family::Cyclone
                ) || (board.family == Family::Ecp5 && extension == "img")
                    || (board.family == Family::Anlogic && board.part.starts_with("EG4"))
                {
                    FlashLocation::Linear(offset as usize..offset as usize + size)
                } else {
                    FlashLocation::Offset(offset)
                };
                (image_snapshot(extension, &bytes)?, None, size, location)
            };
        if let Some((_, target)) = &replay {
            let checks = preflight_flash_svf(&loader, &snapshot)?;
            log(format!("{size} image bytes · {checks} SVF DR comparisons"));
            preview = Some(FlashPreview {
                medium: format!("SPI NOR · {}", target.export_name()),
                location,
                verification: FlashVerification::Svf(Some(checks)),
            });
        } else if mode.flash() {
            if let Some(filename) = &board.bridge {
                let bridge = loader.resources.join(filename);
                if !bridge.is_file() {
                    return Err(format!("Missing JTAG-SPI bridge: {}", bridge.display()));
                }
            }
            if board.embedded_flash() {
                log(format!("{size} image bytes · Internal configuration Flash"));
            }
            let memory = if board.embedded_flash() {
                board.part.as_str()
            } else if board.board_id == "de0nano" {
                "EPCS16"
            } else {
                board
                    .boot_nor
                    .as_ref()
                    .map_or("SPI NOR", |nor| nor.model.as_str())
            };
            let verification = match board.family {
                Family::Nexus => FlashVerification::ReadbackAndReload,
                Family::GowinEmbedded => FlashVerification::ReloadStatus,
                Family::MaxCpld => FlashVerification::Svf(None),
                _ if board.embedded_flash() => FlashVerification::Configuration,
                _ => FlashVerification::Readback,
            };
            preview = Some(FlashPreview {
                medium: memory.into(),
                location,
                verification,
            });
        } else {
            log(format!("{size} image bytes · SRAM"));
        }
        Some((loader, snapshot, secondary_snapshot))
    };
    let bridge = replay
        .map(|(bridge, target)| {
            let (kind, bytes, _) = inspect_image(board, Mode::JtagSram, 0, &bridge)?;
            Ok::<_, String>((image_snapshot(kind, &bytes)?, target))
        })
        .transpose()?;
    if preview.is_some_and(|preview| !confirm(preview)) {
        return Ok(RunOutcome::Cancelled);
    }

    check_cancel()?;
    step("Attach");
    let mut jtag = xvc::Jtag::open(runtime, debugger, hz)?;
    jtag.cancel = cancel;
    if let Some(limits) = board.jtag_voltage().filter(|_| !external_level_shifter) {
        jtag.check_voltage_limits(&board.name, limits)?;
    }
    if let (Some((bridge, target)), Some((loader, svf, _))) = (&bridge, &artifacts) {
        return run_efinity_flash_svf(board, *target, loader, bridge, svf, &mut jtag, &progress)
            .map(|()| RunOutcome::Complete);
    }
    run_jtag(
        board,
        (mode, offset),
        artifacts
            .as_ref()
            .map(|(loader, snapshot, secondary)| (loader, snapshot.as_ref(), secondary.as_deref())),
        &mut jtag,
        &progress,
    )
    .map(|()| RunOutcome::Complete)
}

fn image_snapshot(extension: &str, bytes: &[u8]) -> Result<tempfile::TempPath, String> {
    let mut snapshot = tempfile::Builder::new()
        .suffix(&format!(".{extension}"))
        .tempfile()
        .map_err(|e| e.to_string())?;
    snapshot.write_all(bytes).map_err(|e| e.to_string())?;
    Ok(snapshot.into_temp_path())
}

fn run_efinity_flash_svf(
    board: &Board,
    target: EfinityFlashTarget,
    loader: &Backend,
    bridge: &Path,
    svf: &Path,
    jtag: &mut xvc::Jtag,
    progress: &impl Fn(Progress),
) -> Result<(), String> {
    let log = |line| progress(Progress::Message(line));
    jtag.set_period(0)?;
    if jtag.hz() != 1_000_000 {
        return Err("Efinity Flash SVF requires an exact 1 MHz TCK".into());
    }
    let detected = identify_chain(board, jtag, &log)?;
    let result = (|| {
        progress(Progress::Stage("Load JTAG bridge", 0, 0));
        use_loader(
            board,
            (Mode::JtagSram, 0),
            detected,
            loader,
            (bridge, None),
            jtag,
            progress,
        )?;

        // Check USERCODE (5-bit IR 0x0d) after configuring the bridge.
        jtag.shift(10, &[0xdf, 0], &[0, 0])?;
        if jtag.shift(5, &[0x10], &[0x0d])?[0] & 3 != 1 {
            return Err("Efinity IR capture did not report 01".into());
        }
        jtag.shift(5, &[0x05], &[0])?;
        let captured = jtag.shift(32, &[0, 0, 0, 128], &[0; 4])?;
        let code = u32::from_le_bytes(
            captured
                .try_into()
                .map_err(|_| "Incomplete Efinity USERCODE")?,
        );
        let target_name = target.export_name();
        if code != 0xc07fcfe2 && (target != EfinityFlashTarget::Lower || code != 0x96c09a03) {
            return Err(format!(
                "Efinity bridge USERCODE {code:#010x} is incompatible with {target_name}"
            ));
        }
        log(format!(
            "Efinity bridge USERCODE {code:#010x} · SVF export target {target_name}"
        ));
        progress(Progress::Stage("Replay Flash SVF", 0, 0));
        use_loader(
            board,
            (Mode::EfinityFlashSvf, 0),
            detected,
            loader,
            (svf, None),
            jtag,
            progress,
        )
    })();
    let cancel = jtag.cancel.take();
    let reset = jtag.shift(5, &[31], &[0]).map(|_| ());
    jtag.cancel = cancel;
    let release = jtag.release();
    result.and(reset).and(release)
}

fn svf_dr_comparisons(line: &str) -> Option<u64> {
    line.trim()
        .strip_prefix("SVF DR comparisons: ")?
        .parse()
        .ok()
}

fn preflight_flash_svf(backend: &Backend, snapshot: &Path) -> Result<u64, String> {
    let mut command = Command::new(&backend.executable);
    command
        .args(["--svf-preflight", "--freq", "1000000"])
        .arg(snapshot);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let result = command
        .output()
        .map_err(|error| format!("Cannot inspect the Efinity Flash SVF: {error}"))?;
    if !result.status.success() {
        let diagnostic = String::from_utf8_lossy(&result.stderr);
        return Err(format!(
            "Efinity Flash SVF preflight failed. {}",
            diagnostic.trim()
        ));
    }
    String::from_utf8_lossy(&result.stdout)
        .lines()
        .find_map(svf_dr_comparisons)
        .filter(|&checks| checks != 0)
        .ok_or_else(|| {
            "Export an Efinity Flash SVF with onchipx1 verification and nonzero DR compare masks"
                .into()
        })
}

fn run_jtag(
    board: &Board,
    (mode, offset): (Mode, u32),
    artifacts: Option<(&Backend, &Path, Option<&Path>)>,
    jtag: &mut xvc::Jtag,
    progress: &impl Fn(Progress),
) -> Result<(), String> {
    let step = |name| progress(Progress::Stage(name, 0, 0));
    let log = |line| progress(Progress::Message(line));
    jtag.set_period(0)?;
    log(format!("TCK: {} Hz", jtag.hz()));
    step("Detect");
    let detected = identify_chain(board, jtag, &log)?;
    if board.family == Family::Pango {
        pango_instruction(jtag, 0x3ff)?;
        jtag.shift(6, &[31], &[0])?;
    }
    let result = (|| {
        let Some((loader, snapshot, secondary)) = artifacts else {
            return Ok(());
        };
        if board.family == Family::MaxCpld {
            max_cpld::Profile::for_part(&board.part)?.check_device(jtag)?;
            log(format!("{} silicon signature matched", board.part));
        }
        step("Program");
        let replay = use_loader(
            board,
            (mode, offset),
            detected,
            loader,
            (snapshot, secondary),
            jtag,
            progress,
        );
        if board.family == Family::MaxCpld {
            return max_cpld::finish_replay(jtag, replay);
        }
        replay?;
        if board.family == Family::Pango {
            step("Verify");
            pango_instruction(jtag, 0x159)?;
            jtag.shift(5, &[0x05], &[0])?;
            let tdo = jtag.shift(32, &[0, 0, 0, 128], &[0; 4])?;
            let status =
                u32::from_le_bytes(tdo.try_into().map_err(|_| "Incomplete Pango STATUSR")?);
            jtag.shift(6, &[31], &[0])?;
            log(format!("{} STATUSR: {status:#010x}", board.part));
            let (mask, expected) = if board.pds.as_ref().is_some_and(pango::Profile::logos2) {
                (0x1000, 0x1000) // The Logos-2 PDS DONE comparison.
            } else {
                (0x143f, 0x1420)
            };
            if status & mask != expected {
                return Err("Pango CRAM status verification failed".into());
            }
        }
        Ok(())
    })();
    result.and(jtag.release())
}

fn pango_instruction(jtag: &mut xvc::Jtag, instruction: u16) -> Result<(), String> {
    // Reset, Idle, Select-DR, Select-IR, Capture-IR, Shift-IR.
    jtag.shift(10, &[0xdf, 0], &[0, 0])?;
    let captured = jtag.shift(10, &[0, 2], &instruction.to_le_bytes())?;
    if captured[0] & 3 != 1 {
        return Err("Pango JTAG IR capture did not report 01".into());
    }
    Ok(())
}

fn identify_chain(
    board: &Board,
    jtag: &mut xvc::Jtag,
    log: &impl Fn(String),
) -> Result<u32, String> {
    // TAP reset, idle, select DR, capture DR, shift DR.
    jtag.shift(9, &[0x5f, 0], &[0, 0])?;
    let bytes = (board.tap_chain.len() + 1) * 4;
    let captured = jtag.shift((bytes * 8) as u32, &vec![0; bytes], &vec![255; bytes])?;
    jtag.shift(5, &[31], &[0])?;
    let (idcodes, trailing) = captured.split_at(bytes - 4);
    // Raw shift-DR reads from TDO first. Board profiles and the loader
    // number the chain from TDI first.
    let mut codes = idcodes
        .chunks_exact(4)
        .rev()
        .map(|word| u32::from_le_bytes(word.try_into().unwrap()));
    let mut detected = 0;
    for (index, tap) in board.tap_chain.iter().enumerate() {
        let code = codes.next().ok_or("Incomplete JTAG chain reply")?;
        log(format!(
            "TAP {index} · {} · {code:#010x} · IR {} bits",
            tap.name, tap.ir
        ));
        if code & tap.mask != tap.idcode & tap.mask {
            return Err(format!(
                "TAP {index}: expected {:#010x}, found {code:#010x}",
                tap.idcode
            ));
        }
        if index == board.target_tap {
            detected = code;
        }
    }
    if trailing != [255; 4] {
        return Err("The JTAG chain contains more TAPs than the selected board profile".into());
    }
    Ok(detected)
}

fn use_loader(
    board: &Board,
    (mode, offset): (Mode, u32),
    detected: u32,
    loader: &Backend,
    (image, secondary): (&Path, Option<&Path>),
    jtag: &mut xvc::Jtag,
    progress: &impl Fn(Progress),
) -> Result<(), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let mut cmd = Command::new(&loader.executable);
    cmd.args(["--cable", "xvc-client", "--ip", "127.0.0.1", "--port"])
        .arg(port.to_string())
        .arg("--index-chain")
        .arg(board.target_tap.to_string())
        .arg("--freq")
        .arg(jtag.hz().to_string())
        .env("OPENFPGALOADER_SOJ_DIR", &loader.resources);
    if !board.board_id.is_empty() {
        cmd.arg("--board").arg(&board.board_id);
    }
    if matches!(board.family, Family::Pango | Family::MaxCpld) {
        cmd.arg("--misc-device")
            .arg(format!("{detected:08x},10,{}", board.part));
    }
    if mode.flash() && board.family == Family::GowinNor {
        cmd.arg("--external-flash");
    }
    if let Some(bridge) = board.bridge.as_ref().filter(|_| mode == Mode::JtagFlash) {
        cmd.arg("--bridge").arg(loader.resources.join(bridge));
    }
    match mode {
        Mode::JtagSram | Mode::EfinityFlashSvf => cmd.arg("--write-sram"),
        Mode::JtagFlash => cmd
            .args(["--write-flash", "--verify", "--offset"])
            .arg(format!("{offset:#x}")),
        Mode::SpiSram | Mode::SlaveSerial | Mode::SpiFlash => unreachable!(),
    };
    if let Some(size) = board.flash_bytes.filter(|_| mode == Mode::JtagFlash) {
        cmd.env("OPENFPGALOADER_REQUIRED_NOR_BYTES", size.to_string());
    }
    if let Some(end) = board
        .jtag_flash_write_end
        .filter(|_| mode == Mode::JtagFlash)
    {
        cmd.env("OPENFPGALOADER_NOR_WRITE_END", end.to_string());
    }
    if let Some(nor) = board.boot_nor.as_ref().filter(|_| mode == Mode::JtagFlash) {
        let ids = std::iter::once(nor.jedec)
            .chain(nor.alternate_jedec.iter().copied())
            .map(|id| format!("{id:06x}"))
            .collect::<Vec<_>>()
            .join(",");
        cmd.env("OPENFPGALOADER_REQUIRED_NOR_JEDEC", ids);
    }
    if let Some(secondary) = secondary {
        cmd.args([
            "--target-flash",
            "both",
            "--skip-reset",
            "--secondary-bitstream",
        ])
        .arg(secondary);
    }
    cmd.arg(image)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let stop = AtomicBool::new(false);
    let cancel = jtag.cancel.clone();
    let cancelled = || {
        cancel
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    };
    if cancelled() {
        return Err("Operation cancelled".into());
    }
    let shifted_bytes = Arc::new(AtomicUsize::new(0));
    jtag.shifted_bytes = Some(Arc::clone(&shifted_bytes));
    // The external loader uses the same JTAG stream for programming and comparisons.
    let report_bytes = || {
        let bytes = shifted_bytes.swap(0, Ordering::Relaxed);
        if bytes != 0 {
            progress(Progress::TransferredBytes(bytes));
        }
    };
    let result = thread::scope(|scope| {
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let bridge = scope.spawn(|| match xvc::accept(&listener, &stop)? {
            Some(stream) => xvc::serve(stream, jtag, &stop),
            None => Err("The FPGA backend did not connect to the local JTAG bridge".into()),
        });
        let (send, recv) = mpsc::channel();
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let read = |input: &mut dyn BufRead, send: mpsc::Sender<String>| {
            for line in input.lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    break;
                }
            }
        };
        let errors = send.clone();
        scope.spawn(move || read(&mut BufReader::new(stdout), send));
        scope.spawn(move || read(&mut BufReader::new(stderr), errors));

        let mut confirmed = if mode.flash() {
            matches!(board.family, Family::Max10 | Family::MachXo)
        } else {
            matches!(
                board.family,
                Family::GowinEmbedded
                    | Family::GowinNor
                    | Family::Anlogic
                    | Family::Ecp5
                    | Family::MachXo
                    | Family::Cyclone
                    | Family::Efinix
                    | Family::GateMate
            )
        };
        let mut last = String::new();
        let mut nexus_reloaded = false;
        let mut verified_lanes = [false; 2];
        loop {
            report_bytes();
            if cancelled() {
                stop.store(true, Ordering::Release);
                let _ = child.kill();
                break;
            }
            let line = match recv.recv_timeout(Duration::from_millis(25)) {
                Ok(line) => line,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            };
            match line.trim() {
                text if text.starts_with("Verifying") && mode.flash() => {
                    progress(Progress::Stage("Verify", 0, 0));
                }
                text if text.contains("SPI Flash readback matched") && mode == Mode::JtagFlash => {
                    confirmed = true
                }
                text if text.contains("Primary NOR readback matched") => verified_lanes[0] = true,
                text if text.contains("Secondary NOR readback matched") => verified_lanes[1] = true,
                text if text.contains("init 1 done 1") && !mode.flash() => confirmed = true,
                text if text.contains("Spartan-3 SRAM status verified")
                    && board.family == Family::Spartan3e
                    && !mode.flash() =>
                {
                    confirmed = true
                }
                text if text.contains("Nexus SRAM status verified")
                    && board.family == Family::Nexus =>
                {
                    confirmed = true;
                    progress(Progress::Stage("Verify", 0, 0));
                }
                text if text.contains("Nexus boot reload status verified")
                    && board.family == Family::Nexus =>
                {
                    nexus_reloaded = true;
                }
                text if text
                    .contains("Embedded Flash verified after reload by status and USERCODE")
                    && board.family == Family::GowinEmbedded =>
                {
                    confirmed = true
                }
                text if mode == Mode::EfinityFlashSvf
                    && svf_dr_comparisons(text).is_some_and(|checks| checks != 0) =>
                {
                    confirmed = true;
                    progress(Progress::Stage("Verify", 0, 0));
                }
                "end of SVF file"
                    if matches!(
                        board.family,
                        Family::Pango | Family::Max10 | Family::MaxCpld
                    ) =>
                {
                    confirmed = true
                }
                text if text.starts_with("Erasing") => progress(Progress::Stage("Erase", 0, 0)),
                text if text.starts_with("Writing") => progress(Progress::Stage("Program", 0, 0)),
                _ => {}
            }
            if !line.trim().is_empty() {
                last.clone_from(&line);
                progress(Progress::Message(line));
            }
        }
        let status = loop {
            if cancelled() {
                stop.store(true, Ordering::Release);
                let _ = child.kill();
                break child.wait();
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => thread::sleep(Duration::from_millis(25)),
                Err(error) => break Err(error),
            }
        };
        stop.store(true, Ordering::Relaxed);
        let bridge = bridge.join().map_err(|_| "The FPGA JTAG bridge failed")?;
        report_bytes();
        let status = status.map_err(|e| e.to_string())?;
        if cancelled() {
            return Err("Operation cancelled".into());
        }
        if !status.success() {
            if secondary.is_some() && verified_lanes == [true, false] {
                return Err(format!(
                    "Primary NOR verified. Secondary NOR did not complete. {last}"
                ));
            }
            return Err(format!("FPGA backend exited with {status}. {last}"));
        }
        bridge?;
        if secondary.is_some() && verified_lanes != [true, true] {
            return Err("The FPGA backend did not report readback for both NORs".into());
        }
        if board.family == Family::Nexus && mode.flash() && confirmed && !nexus_reloaded {
            return Err("The backend did not confirm the Nexus reload from Flash".into());
        }
        if !confirmed {
            return Err(if mode == Mode::EfinityFlashSvf {
                "The FPGA backend did not report any completed Flash SVF DR comparisons".into()
            } else if mode.flash() {
                "The backend did not report Flash readback".into()
            } else {
                "The FPGA backend did not confirm configuration".into()
            });
        }
        if mode == Mode::JtagFlash && !board.embedded_flash() {
            progress(Progress::Message(
                "Flash readback matched · Cold boot not tested".into(),
            ));
        }
        if board.family == Family::MaxCpld {
            progress(Progress::Message(
                "Quartus CFM/UFM comparisons passed · ISP exited".into(),
            ));
        }
        Ok(())
    });
    jtag.shifted_bytes = None;
    result
}

pub fn listen(
    runtime: &RuntimeClient,
    debugger: &ProbeInfo,
    port: u16,
    hz: u32,
    stop: &AtomicBool,
    status: impl Fn(String),
) -> Result<(), String> {
    xvc::listen(runtime, debugger, port, hz, stop, status)
}

#[cfg(all(test, feature = "bundled-assets"))]
mod tests {
    use super::*;

    #[test]
    fn qorc_flash_confirmation_precedes_debugger_connection() {
        let board = boards()
            .iter()
            .find(|b| b.board_id == "quickfeather_eos_s3")
            .unwrap();
        let mut image = tempfile::Builder::new().suffix(".bin").tempfile().unwrap();
        let valid_header = [1_u32, 4, 0, 0, 0, 0, 0, 0];
        for word in valid_header {
            image.write_all(&word.to_le_bytes()).unwrap();
        }
        image.write_all(&[0x12, 0x34, 0x56, 0x78]).unwrap();
        let debugger = ProbeInfo {
            id: "offline-review".into(),
            label: "ProbeX".into(),
            vendor_id: 0,
            product_id: 0,
            bus_id: String::new(),
            address: 0,
            port_path: Vec::new(),
            speed: None,
            manufacturer: None,
            product: None,
            serial_number: None,
        };
        let runtime = RuntimeClient::open();
        let result = run(
            board,
            Action::Program(Mode::SpiFlash, qorc::APP_OFFSET),
            &runtime,
            &debugger,
            board.suggested_hz(Mode::SpiFlash),
            image.path(),
            false,
            |preview| {
                assert_eq!(preview.medium, "U3 · GigaDevice GD25Q16C");
                assert!(matches!(preview.verification, FlashVerification::Readback));
                let FlashLocation::Qorc { image, metadata } = preview.location else {
                    panic!("QORC requires two separate address ranges");
                };
                assert_eq!(image, 0x40000..0x40024);
                assert_eq!(metadata, 0x11000..0x1100c);
                false
            },
            |_| panic!("the cancelled preview must exit before attaching"),
        )
        .unwrap();
        assert!(matches!(result, RunOutcome::Cancelled));
    }

    #[test]
    #[ignore = "requires an EP4CE22/EPCS16 JIC image in PROBEX_DE0_NANO_JIC"]
    fn de0_nano_jic_preflight_reports_the_decoded_epcs16_range() {
        let path = PathBuf::from(std::env::var_os("PROBEX_DE0_NANO_JIC").unwrap());
        let board = boards().iter().find(|b| b.board_id == "de0nano").unwrap();
        let (format, snapshot, size) = inspect_image(board, Mode::JtagFlash, 0, &path).unwrap();
        assert_eq!(format, "jic");
        assert_eq!(size, 2 << 20);
        assert_eq!(snapshot, std::fs::read(path).unwrap());
    }

    #[test]
    fn macos_bundle_locates_helper_and_fpga_resources() {
        let contents = Path::new("/Applications/ProbeX Desktop.app/Contents");
        let app = contents.join("MacOS").join("probex-desktop");
        let backend = Backend::for_application(&app, true).unwrap();
        assert_eq!(
            backend.executable,
            contents
                .join("Helpers")
                .join(format!("openFPGALoader{}", std::env::consts::EXE_SUFFIX))
        );
        assert_eq!(backend.resources, contents.join("Resources").join("fpga"));
        let development =
            Backend::for_application(Path::new("target/release/probex-desktop"), true).unwrap();
        assert_eq!(development.resources, Path::new("target/release/fpga"));
    }

    #[test]
    fn catalog_exposes_primary_and_additional_board_operations() {
        let boards = boards();
        assert_eq!(boards.len(), 92);
        assert_eq!(
            boards
                .iter()
                .map(|board| board.modes().count())
                .sum::<usize>(),
            174
        );
        for board in boards {
            assert!(board.modes().next().is_some());
            assert_eq!(
                board.verification.len(),
                board.modes().count(),
                "{}",
                board.name
            );
            for mode in board.modes() {
                assert!(
                    matches!(
                        board.verification.get(&mode),
                        Some(Verification::ReferenceImage | Verification::RecoveryImage)
                    ),
                    "{} {mode:?} lacks reference-image verification",
                    board.name
                );
                assert!(mode.spi() || board.tap_chain.get(board.target_tap).is_some());
                assert!(!board.formats(mode).is_empty());
                assert!(board.minimum_hz(mode) <= board.suggested_hz(mode));
                assert!(board.suggested_hz(mode) <= board.maximum_hz(mode));
            }
            if let Some(bridge) = &board.bridge {
                assert!(board.modes().any(|mode| mode == Mode::JtagFlash));
                assert!(Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../../desktop/assets/fpga")
                    .join(bridge)
                    .is_file());
            }
            if let Some(end) = board.jtag_flash_write_end {
                assert!(board.modes().any(|mode| mode == Mode::JtagFlash));
                assert!(board.flash_bytes.is_some_and(|size| end > 0 && end < size));
            }
            if let Some(start) = board.jtag_flash_write_start {
                assert!(board.modes().any(|mode| mode == Mode::JtagFlash));
                assert!(board
                    .capacity(Mode::JtagFlash)
                    .is_some_and(|end| start < end));
            }
        }
    }

    #[test]
    #[ignore = "requires the board-matched LED .bit and FirstDemo JEDEC in PROBEX_STEP_MXO2_REFERENCE_DIR"]
    fn step_mxo2_v2_reference_images_pass_preflight() {
        let root = PathBuf::from(std::env::var_os("PROBEX_STEP_MXO2_REFERENCE_DIR").unwrap());
        let board = boards()
            .iter()
            .find(|board| board.board_id == "step-mxo2_v2")
            .unwrap();
        let (kind, _, size) =
            inspect_image(board, Mode::JtagSram, 0, &root.join("led.bit")).unwrap();
        assert_eq!((kind, size), ("bit", 121_560));
        let (kind, _, size) =
            inspect_image(board, Mode::JtagFlash, 0, &root.join("FirstDemo_impl1.jed")).unwrap();
        assert_eq!((kind, size), ("jed", 845_032));
    }

    #[test]
    #[ignore = "requires OrangeCrab production and LED bitstreams in PROBEX_ORANGECRAB_REFERENCE"]
    fn orangecrab_reference_images_use_the_user_bitstream_slot() {
        let root = PathBuf::from(std::env::var_os("PROBEX_ORANGECRAB_REFERENCE").unwrap());
        for (density, sram_size, flash_name, flash_size) in [
            (25, 411_974, "orangecrab-test-25F.bit", 411_974),
            (85, 603_591, "orangecrab-blink-85F.bit", 280_369),
        ] {
            let name = format!("OrangeCrab r0.2.1 {density}F");
            let board = boards().iter().find(|board| board.name == name).unwrap();
            let mode = Mode::JtagFlash;
            assert_eq!(board.fixed_flash_offset(mode), Some(0x8_0000));
            assert_eq!(board.capacity(mode), Some(0x10_0000));
            assert!(!board.flash_offset(mode));
            assert_eq!(board.formats(mode), &["bit"]);
            assert_eq!(board.boot_nor.as_ref().unwrap().jedec, 0xef4018);
            let production = root.join(format!("orangecrab-test-{density}F.bit"));
            let (_, _, size) = inspect_image(board, Mode::JtagSram, 0, &production).unwrap();
            assert_eq!(size, sram_size);
            let (_, _, size) =
                inspect_image(board, mode, 0x8_0000, &root.join(flash_name)).unwrap();
            assert_eq!(size, flash_size);
        }
    }

    #[test]
    #[ignore = "requires versioned ULX3S .bit and .img files in PROBEX_ULX3S_REFERENCE"]
    fn ulx3s_reference_images_match_each_exact_device() {
        let root = PathBuf::from(std::env::var_os("PROBEX_ULX3S_REFERENCE").unwrap());
        for (density, idcode, payload_size) in [
            (12, 0x2111_1043, 208_137),
            (25, 0x4111_1043, 313_105),
            (85, 0x4111_3043, 521_105),
        ] {
            let part = format!("LFE5U-{density}F");
            let board = boards().iter().find(|board| board.part == part).unwrap();
            let tap = &board.tap_chain[board.target_tap];
            assert_eq!((tap.idcode, tap.mask, tap.ir), (idcode, u32::MAX, 8));
            let bit = root.join(format!("ulx3s-{density}.bit"));
            let (_, _, size) = inspect_image(board, Mode::JtagSram, 0, &bit).unwrap();
            assert_eq!(size, payload_size);
            let (_, _, size) = inspect_image(board, Mode::JtagFlash, 0x20_0000, &bit).unwrap();
            assert_eq!(size, payload_size);
            let image = root.join(format!("ulx3s-{density}.img"));
            let (kind, _, size) = inspect_image(board, Mode::JtagFlash, 0, &image).unwrap();
            assert_eq!((kind, size), ("img", 4 << 20));
        }
    }

    #[test]
    #[ignore = "requires Digilent OLED v2018.2-1 impl_1/top.bit in PROBEX_NEXYS_VIDEO_REFERENCE"]
    fn nexys_video_oled_release_passes_preflight() {
        let image = PathBuf::from(std::env::var_os("PROBEX_NEXYS_VIDEO_REFERENCE").unwrap());
        let board = boards()
            .iter()
            .find(|board| board.board_id == "nexysVideo")
            .unwrap();
        let (kind, bytes, size) = inspect_image(board, Mode::JtagSram, 0, &image).unwrap();
        assert_eq!((kind, size), ("bit", 9_730_652));
        let (kind, flash, size) = inspect_image(board, Mode::JtagFlash, 0, &image).unwrap();
        assert_eq!((kind, size), ("bit", 9_730_652));
        assert_eq!(flash, bytes);
    }

    #[test]
    #[ignore = "requires the two Digilent OLED releases under PROBEX_RELEASED_FPGA_ROOT/zedboard"]
    fn released_zedboard_images_pass_desktop_preflight() {
        let root = PathBuf::from(std::env::var_os("PROBEX_RELEASED_FPGA_ROOT").unwrap());
        let board = boards()
            .iter()
            .find(|board| board.board_id == "zedboard")
            .unwrap();
        assert_eq!(board.modes().collect::<Vec<_>>(), [Mode::JtagSram]);
        assert_eq!(board.target_tap, 1);
        let chain: Vec<_> = board
            .tap_chain
            .iter()
            .map(|tap| (tap.idcode, tap.ir))
            .collect();
        assert_eq!(chain, [(0x4ba00477, 4), (0x03727093, 6)]);
        for name in ["zedboard-oled-2018.bit", "zedboard-oled-2023.bit"] {
            let file = root.join("zedboard").join(name);
            let (kind, _, length) = inspect_image(board, Mode::JtagSram, 0, &file).unwrap();
            assert_eq!((kind, length), ("bit", 4_045_564));
        }
    }

    #[test]
    #[ignore = "requires the Digilent Pmod VGA releases under PROBEX_RELEASED_FPGA_ROOT/zybo"]
    fn released_zybo_images_pass_desktop_preflight() {
        let root = PathBuf::from(std::env::var_os("PROBEX_RELEASED_FPGA_ROOT").unwrap());
        for (board_id, file, idcode, length) in [
            ("zybo_z7_10", "10.bit", 0x03722093, 2_083_740),
            ("zybo_z7_20", "20.bit", 0x03727093, 4_045_564),
        ] {
            let board = boards()
                .iter()
                .find(|board| board.board_id == board_id)
                .unwrap();
            assert_eq!(board.modes().collect::<Vec<_>>(), [Mode::JtagSram]);
            assert_eq!(board.jtag_voltage(), Some((3135, 3465)));
            assert_eq!(board.target_tap, 1);
            let chain: Vec<_> = board
                .tap_chain
                .iter()
                .map(|tap| (tap.idcode, tap.ir))
                .collect();
            assert_eq!(chain, [(0x4ba00477, 4), (idcode, 6)]);
            let (kind, _, size) =
                inspect_image(board, Mode::JtagSram, 0, &root.join("zybo").join(file)).unwrap();
            assert_eq!((kind, size), ("bit", length));
        }
    }

    #[test]
    #[ignore = "requires the TinyML release images ti375-hello.bit and ti375-vision.bit"]
    fn released_ti375_images_pass_desktop_preflight() {
        let root = PathBuf::from(std::env::var_os("PROBEX_TI375_REFERENCE_DIR").unwrap());
        let board = boards()
            .iter()
            .find(|board| board.board_id == "titanium_ti375_c529_jtag")
            .unwrap();
        assert_eq!(board.modes().collect::<Vec<_>>(), [Mode::JtagSram]);
        assert_eq!(board.jtag_voltage(), Some((3135, 3465)));
        assert_eq!(board.max_hz, 6_000_000);
        assert_eq!(board.tap_chain[0].idcode, 0x006a0a79);
        for (name, expected_bytes) in [
            ("ti375-hello.bit", 5_236_847),
            ("ti375-vision.bit", 5_311_310),
        ] {
            let (kind, _, size) =
                inspect_image(board, Mode::JtagSram, 0, &root.join(name)).unwrap();
            assert_eq!((kind, size), ("bit", expected_bytes));
        }
    }

    #[test]
    #[ignore = "requires the public xo3starter.hex at PROBEX_XO3LF_REFERENCE"]
    fn machxo3lf_reference_hex_becomes_cfg_only_jedec() {
        let image = PathBuf::from(std::env::var_os("PROBEX_XO3LF_REFERENCE").unwrap());
        let board = boards()
            .iter()
            .find(|board| board.board_id == "machXO3SK")
            .unwrap();
        assert_eq!(board.tap_chain[0].mask, u32::MAX);
        assert_eq!(board.formats(Mode::JtagFlash), ["jed", "hex"]);
        let (kind, bytes, size) = inspect_image(board, Mode::JtagFlash, 0, &image).unwrap();
        assert_eq!((kind, size), ("jed", 147_376));
        let jed = std::str::from_utf8(&bytes).unwrap();
        let data = jed
            .split_once("L0000000\n")
            .unwrap()
            .1
            .split_once("*\n")
            .unwrap()
            .0;
        assert_eq!(data.lines().count(), 9211);
        assert!(data.starts_with("11111111111111111011110110110011"));
        assert!(jed.contains("\nNOTE DEVICE NAME: LCMXO3LF-6900C-5BG256C*\n"));
        assert!(!jed
            .lines()
            .any(|line| line.starts_with('E') || line == "NOTE TAG DATA*"));
    }

    #[test]
    #[ignore = "requires released Innova-2 and VCU118 images under PROBEX_RELEASED_FPGA_ROOT"]
    fn released_fpga_bitstreams_and_mcs_pair_pass_desktop_preflight() {
        let root = PathBuf::from(std::env::var_os("PROBEX_RELEASED_FPGA_ROOT").unwrap());
        let vcu = boards()
            .iter()
            .find(|board| board.board_id == "vcu118")
            .unwrap();
        let innova = boards()
            .iter()
            .find(|board| board.dual_nor == Some(DualNor::Innova2))
            .unwrap();
        for (board, file, expected) in [
            (vcu, "vcu/fmcdaq3.bit", 32_259_952),
            (innova, "innova/xdma_wrapper.bit", 16_666_872),
        ] {
            let (kind, _, size) =
                inspect_image(board, Mode::JtagSram, 0, &root.join(file)).unwrap();
            assert_eq!((kind, size), ("bit", expected));
            println!(
                "{} {file}: {size} bytes, part and IDCODE matched",
                board.part
            );
        }
        let pair = DualNor::Vcu118
            .read_pair(
                &root.join("vcu/firesim.mcs"),
                &root.join("vcu/firesim_secondary.mcs"),
            )
            .unwrap();
        let [primary, secondary] = pair.images;
        assert_eq!((primary.len(), secondary.len()), (39_971_736, 39_971_736));
    }

    #[test]
    fn nexus_uses_the_configuration_id_and_flash_signature() {
        for board in boards()
            .iter()
            .filter(|board| board.family == Family::Nexus)
        {
            let mut image = tempfile::Builder::new().suffix(".BIT").tempfile().unwrap();
            let mut bytes = b"\xff\0".to_vec();
            if board.require_image_id {
                bytes.extend_from_slice(b"Part: ");
                bytes.extend_from_slice(board.part.as_bytes());
            }
            bytes.push(0);
            let header_bytes = bytes.len();
            bytes.extend_from_slice(b"\xff\xff\xff\xbd\xb3\x3b\0\0\0\xe2\0\0\0");
            bytes.extend_from_slice(&board.tap_chain[0].idcode.to_be_bytes());
            bytes.extend_from_slice(&[0xb8, 0, 0, 0]);
            image.write_all(&bytes).unwrap();

            let (_, sram, sram_bytes) =
                inspect_image(board, Mode::JtagSram, 0, image.path()).unwrap();
            let (_, flash, flash_bytes) =
                inspect_image(board, Mode::JtagFlash, 0, image.path()).unwrap();
            assert_eq!(sram, flash);
            assert_eq!(sram_bytes, bytes.len() - header_bytes);
            assert_eq!(flash_bytes, bytes.len() + 4);
        }
    }

    #[test]
    #[ignore = "requires the original NVIDIA MIPI CPNX reference bitstream"]
    fn cpnx_reference_verifies_package_and_configuration_sizes() {
        let image = std::env::var_os("PROBEX_CPNX_REFERENCE").expect("reference bitstream path");
        let board = boards()
            .iter()
            .find(|board| board.part == "LFCPNX-100-9CBG256I")
            .unwrap();
        let (_, _, sram) = inspect_image(board, Mode::JtagSram, 0, Path::new(&image)).unwrap();
        let (_, _, flash) = inspect_image(board, Mode::JtagFlash, 0, Path::new(&image)).unwrap();
        assert_eq!((sram, flash), (1_954_213, 1_954_564));
    }

    #[test]
    fn legacy_spartan_uses_family_specific_configuration_words() {
        for (board_id, header) in [
            ("papilio_one", &[0x30, 0x01, 0xc0, 0x01][..]),
            ("pipistrello", &[0x31, 0xc2][..]),
        ] {
            let board = boards()
                .iter()
                .find(|board| board.board_id == board_id)
                .unwrap();
            let mut image = tempfile::Builder::new().suffix(".BIT").tempfile().unwrap();
            let mut payload = vec![0xff; 4];
            payload.extend([0xaa, 0x99, 0x55, 0x66]);
            payload.extend(header);
            payload.extend(board.tap_chain[0].idcode.to_be_bytes());
            image
                .write_all(b"\0\x09\x0f\xf0\x0f\xf0\x0f\xf0\x0f\xf0\0\0\x01")
                .unwrap();
            for (tag, field) in b"abcd".iter().zip([
                "test",
                board.image_parts[0].as_str(),
                "2026/12/02",
                "00:00:00",
            ]) {
                image.write_all(&[*tag]).unwrap();
                image
                    .write_all(&((field.len() + 1) as u16).to_be_bytes())
                    .unwrap();
                image.write_all(field.as_bytes()).unwrap();
                image.write_all(&[0]).unwrap();
            }
            image.write_all(b"e").unwrap();
            image
                .write_all(&(payload.len() as u32).to_be_bytes())
                .unwrap();
            image.write_all(&payload).unwrap();
            for mode in [Mode::JtagSram, Mode::JtagFlash] {
                let (kind, _, size) = inspect_image(board, mode, 0, image.path()).unwrap();
                assert_eq!((kind, size), ("bit", payload.len()));
            }
        }
    }

    #[test]
    fn gowin_fs_uses_decoded_length_for_flash_capacity() {
        let mut board = serde_json::from_str::<Vec<Board>>(include_str!(
            "../../../../desktop/assets/fpga-catalog.json"
        ))
        .unwrap()
        .into_iter()
        .find(|board| board.board_id == "tangmega138k")
        .unwrap();
        // Scale down the Flash to reproduce the ASCII overhead of vendor FS files.
        board.flash_bytes = Some(16 * 1024);
        let data = "10100101".repeat(1024);
        let mut input = tempfile::Builder::new().suffix(".FS").tempfile().unwrap();
        writeln!(input, "//Part Number: {}\r", board.part).unwrap();
        writeln!(
            input,
            "{:064b}\r\n{:032b}\r",
            0x0600_0000_0001_081b_u64, 0x3b00_0000_u32
        )
        .unwrap();
        for _ in 0..15 {
            writeln!(input, "{data}\r").unwrap();
        }
        assert!(input.as_file().metadata().unwrap().len() > 16 * 1024 + 64 * 1024);
        let (_, _, size) = inspect_image(&board, Mode::JtagFlash, 0, input.path()).unwrap();
        assert_eq!(size, 15 * 1024 + 12);
    }

    #[test]
    #[ignore = "requires the Sipeed B references and an identified C build in PROBEX_MEGA138KPRO_REFERENCE_DIR"]
    fn tang_mega_138k_pro_images_pass_preflight() {
        let root = PathBuf::from(std::env::var_os("PROBEX_MEGA138KPRO_REFERENCE_DIR").unwrap());
        for (version, image, length) in [
            ("B", "key_led.fs", 815_312),
            ("B", "usb_uart_loopback.fs", 4_434_324),
            ("B", "ddr_test_uart.fs", 4_873_216),
            ("C", "pro-c.fs", 4_330_782),
        ] {
            let board = boards()
                .iter()
                .find(|board| {
                    board.board_id == "tangmega138kpro"
                        && board.gowin_device_version.as_deref() == Some(version)
                })
                .unwrap();
            assert_eq!(board.jtag_voltage(), Some((3135, 3465)));
            for mode in [Mode::JtagSram, Mode::JtagFlash] {
                let (kind, _, size) = inspect_image(board, mode, 0, &root.join(image)).unwrap();
                assert_eq!((kind, size), ("fs", length));
            }
        }
    }

    #[test]
    #[ignore = "requires the LiteX 0.1.0 .fs file in PROBEX_SLOGIC16U3_REFERENCE"]
    fn slogic16u3_reference_image_fits_application_partition() {
        let image = PathBuf::from(std::env::var_os("PROBEX_SLOGIC16U3_REFERENCE").unwrap());
        let board = boards()
            .iter()
            .find(|board| board.board_id == "slogic16u3")
            .unwrap();
        assert_eq!(board.flash_bytes, Some(0x0100_0000));
        assert_eq!(board.capacity(Mode::JtagFlash), Some(0x0080_0000));
        assert_eq!(
            (board.tap_chain[0].idcode, board.tap_chain[0].ir),
            (0x0001_681b, 8)
        );
        for mode in [Mode::JtagSram, Mode::JtagFlash] {
            let (kind, _, size) = inspect_image(board, mode, 0, &image).unwrap();
            assert_eq!((kind, size), ("fs", 609_378));
        }
    }

    #[test]
    fn efinity_hex_fits_by_decoded_length() {
        let board = boards()
            .iter()
            .find(|board| board.name == "Efinix Trion T8 BGA81 Development Board")
            .unwrap();
        let header = b"Device: T8F81\nWidth: 1\nMode: active\nPADDED_BITS: 0\n";
        let mut input = Vec::new();
        for byte in header {
            writeln!(&mut input, "{byte:02X}").unwrap();
        }
        let payload = 360_000;
        input.extend(b"FF\n".repeat(payload));
        assert!(input.len() > board.flash_bytes.unwrap() as usize);
        let mut image = tempfile::Builder::new().suffix(".HEX").tempfile().unwrap();
        image.write_all(&input).unwrap();
        let (kind, snapshot, decoded) =
            inspect_image(board, Mode::JtagFlash, 0, image.path()).unwrap();
        assert_eq!(kind, "hex");
        assert_eq!(snapshot, input);
        assert_eq!(decoded, header.len() + payload);
        let (_, wire, _) = inspect_image(board, Mode::SpiFlash, 0, image.path()).unwrap();
        assert_eq!(wire.len(), decoded);
        assert_eq!(&wire[..header.len()], header);
        assert!(wire[header.len()..].iter().all(|&byte| byte == 0xff));
    }

    #[test]
    fn raw_flash_image_matches_selected_silicon_and_range() {
        let arty = &boards()[0];
        let pynq = &boards()[1];
        let bytes = [0xaa995566u32, 0x30018001, 0x1362d093]
            .into_iter()
            .flat_map(u32::to_be_bytes)
            .collect::<Vec<_>>();
        let mut image = tempfile::Builder::new().suffix(".BIN").tempfile().unwrap();
        image.write_all(&bytes).unwrap();
        assert!(inspect_image(arty, Mode::JtagFlash, 0, image.path()).is_ok());
        assert!(inspect_image(
            arty,
            Mode::JtagFlash,
            arty.flash_bytes.unwrap() - 1,
            image.path()
        )
        .is_err());
        assert!(inspect_image(pynq, Mode::JtagFlash, 0, image.path()).is_err());
        assert!(validate_sync_and_id(pynq, &bytes, true).is_err());
    }
}
