// SPDX-License-Identifier: BSD-3-Clause
//! Lightweight catalog data types shared by the flash executor and catalog parser.

use serde::{Deserialize, Serialize};

pub use probex_core::util::read_bounded_file as read_file;

/// A 32-bit target address range.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct Range {
    pub start: u32,
    pub size: u32,
}

impl Range {
    pub fn new(start: u32, size: u32) -> Result<Self, String> {
        let range = Self { start, size };
        if size == 0 || range.end() > u64::from(u32::MAX) + 1 {
            return Err(format!("Invalid address range {start:#010x} + {size:#x}"));
        }
        Ok(range)
    }

    pub fn end(self) -> u64 {
        u64::from(self.start) + u64::from(self.size)
    }

    pub fn contains(self, other: Self) -> bool {
        self.start <= other.start && other.end() <= self.end()
    }

    pub fn overlaps(self, other: Self) -> bool {
        u64::from(self.start) < other.end() && u64::from(other.start) < self.end()
    }
}

/// Parse a decimal or `0x`-prefixed 32-bit number.
pub fn number(text: &str) -> Result<u32, String> {
    let text = text.trim();
    text.strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .map_or_else(|| text.parse(), |hex| u32::from_str_radix(hex, 16))
        .map_err(|_| format!("Invalid number: {text}"))
}

/// Whether a CMSIS core name identifies a Cortex-M processor.
pub fn is_cortex_m(core: &str) -> bool {
    core.to_ascii_lowercase().contains("cortex-m")
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub(crate) enum Source {
    Nordic,
    Stm32F3,
    Stm32Expanded,
    Gd32e23x,
    Nxp,
    Inventory,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub(crate) enum Origin {
    External(usize),
    Bundled(Source),
    Stm32F1(u16),
    Stm32H7(usize),
    Stm32H7RsBoot,
    Stm32H7RsXspi(usize),
    Stm32Radio(usize),
    Stm32N6(usize),
    NsingFlash(usize),
    Gd32MainFlash(usize),
    RenesasLowPower(usize),
    RenesasFaci(usize),
    RenesasRa8Mram,
    Pyocd(usize),
    WchF1(usize),
    Psoc6,
    NsingH76,
    XhscEfm(usize),
    Stm32U3a6,
    Rt11xx(usize),
    Rt685AudSecure,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bank {
    pub name: String,
    pub start: u32,
    pub size: Option<u32>,
    pub default: bool,
    pub ram: Option<Range>,
    pub setup: Option<String>,
    pub board_profile: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) internal_board_flash: bool,
    pub(crate) loader: String,
    pub(crate) origin: Origin,
}

impl Bank {
    pub(crate) fn stm32h7_dtcm_size(&self) -> Option<u32> {
        match self.origin {
            Origin::Stm32H7(_) => Some(128 << 10),
            Origin::Stm32H7RsBoot | Origin::Stm32H7RsXspi(_) => Some(64 << 10),
            _ => None,
        }
    }

    pub(crate) fn stm32f1_device_id(&self) -> Option<u16> {
        match self.origin {
            Origin::Stm32F1(id) => Some(id),
            _ => None,
        }
    }

    pub fn renesas_faci_dual(&self) -> Option<bool> {
        match self.origin {
            Origin::RenesasFaci(index) => Some(matches!(index, 2 | 3 | 5 | 6 | 8 | 9)),
            _ => None,
        }
    }

    pub fn supports_jtag_flash(&self, bypass_ir_bits: u8) -> bool {
        !self.is_psoc6() || bypass_ir_bits == 18
    }

    pub fn is_psoc6(&self) -> bool {
        matches!(self.origin, Origin::Psoc6)
    }

    pub fn is_external_flash(&self) -> bool {
        self.board_profile.is_some() && !self.internal_board_flash
    }

    pub(crate) fn stm32h7rs_xspi_board(&self) -> Option<&'static str> {
        match self.origin {
            Origin::Stm32H7RsXspi(0) => Some("NUCLEO-H7S3L8"),
            Origin::Stm32H7RsXspi(1) => Some("STM32H7S78-DK"),
            _ => None,
        }
    }

    #[cfg(feature = "bundled-catalog")]
    pub(crate) fn is_pyocd(&self) -> bool {
        matches!(self.origin, Origin::Pyocd(_))
    }

    pub fn algorithm_path(&self) -> Option<&str> {
        self.loader
            .rsplit(['/', '\\'])
            .next()
            .filter(|name| {
                name.rsplit_once('.')
                    .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("flm"))
            })
            .map(|_| self.loader.as_str())
    }

    #[cfg(not(feature = "catalog"))]
    pub fn source(&self) -> &str {
        match self.origin {
            Origin::External(_) => "CMSIS Device Family Pack",
            Origin::Bundled(Source::Nordic) => "Nordic DFP 8.32.1",
            Origin::Bundled(Source::Stm32F3) => "STM32F3xx DFP",
            Origin::Bundled(Source::Stm32Expanded) => "STM32 DFP",
            Origin::Bundled(Source::Gd32e23x) => "ProbeX GD32E23x",
            Origin::Bundled(Source::Nxp) | Origin::Rt685AudSecure => "NXP MCUXpresso SDK",
            Origin::Bundled(Source::Inventory) => "CMSIS Device Family Pack",
            Origin::Stm32F1(_) => "ProbeX STM32F1",
            Origin::Stm32H7(_) => "ProbeX STM32H7 Main Flash",
            Origin::Stm32H7RsBoot => "ProbeX STM32H7RS Boot Flash",
            Origin::Stm32H7RsXspi(_) => "ProbeX STM32H7RS XSPI2",
            Origin::Stm32Radio(3) => "ProbeX STM32WL3",
            Origin::Stm32Radio(4 | 5) => "ProbeX STM32WL43",
            Origin::Stm32Radio(_) => "ProbeX STM32WB0",
            Origin::Stm32N6(_) => "ProbeX STM32N6 XSPI",
            Origin::Stm32U3a6 => "ProbeX STM32U396/U3A6",
            Origin::Rt11xx(_) => "ProbeX i.MX RT11xx FlexSPI1",
            Origin::NsingFlash(_) => "ProbeX NSING code flash",
            Origin::NsingH76 => "ProbeX N32H76x Code Flash",
            Origin::XhscEfm(_) => "ProbeX XHSC EFM",
            Origin::Gd32MainFlash(_) => "ProbeX GD32 main flash",
            Origin::RenesasLowPower(_) => "ProbeX Renesas MF4",
            Origin::RenesasFaci(_) => "ProbeX Renesas MF4 FACI",
            Origin::RenesasRa8Mram => "ProbeX Renesas RA8 Code MRAM",
            Origin::WchF1(_) => "ch32-rs / probe-rs",
            Origin::Pyocd(_) | Origin::Psoc6 => "pyOCD 0.46.1",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct DfpFlashBlock {
    pub start: u32,
    pub size: u32,
    pub count: u32,
    pub arg: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct DfpFlashRegion {
    pub name: String,
    pub region: Range,
    pub page_size: u32,
    pub blank_value: u64,
    pub filler: u64,
    pub program_timeout_ms: u32,
    pub erase_timeout_ms: u32,
    pub blocks: Vec<DfpFlashBlock>,
}
