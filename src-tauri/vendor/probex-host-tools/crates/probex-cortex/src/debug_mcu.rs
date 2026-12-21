// SPDX-License-Identifier: BSD-3-Clause
//! Immutable, repository-owned capabilities shared by both WASM modules and native.
//! Neither an imported DFP nor an RPC request supplies rules or register addresses.
use serde::{Deserialize, Deserializer};
use std::sync::LazyLock;

pub const FLASH_BASE: u32 = 0x08000000;
pub const MANIFEST: &str = include_str!("../debug-capabilities.json");
static CONFIG: LazyLock<Result<Registry, String>> = LazyLock::new(|| Registry::parse(MANIFEST));

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
pub enum Core {
    M0,
    M3,
    M23,
}
impl Core {
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub fn name(self) -> &'static str {
        match self {
            Self::M0 => "Cortex-M0",
            Self::M3 => "Cortex-M3",
            Self::M23 => "Cortex-M23",
        }
    }
    pub fn matches(self, cpuid: u32) -> bool {
        cpuid & 0xff0ffff0
            == match self {
                Self::M0 => 0x410cc200,
                Self::M3 => 0x410fc230,
                Self::M23 => 0x410cd200,
            }
    }
}

fn hex<'de, D: Deserializer<'de>, T: TryFrom<u32>>(d: D) -> Result<T, D::Error> {
    let text = String::deserialize(d)?;
    text.strip_prefix("0x")
        .and_then(|s| u32::from_str_radix(s, 16).ok())
        .and_then(|v| T::try_from(v).ok())
        .ok_or_else(|| serde::de::Error::custom("expected hexadecimal register value"))
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Protection {
    All,
    Implemented,
    RangeCheck,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Recovery {
    Stop,
    WordProgram,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Controller {
    name: String,
    pub clock_required: u32,
    pub options_required: u32,
    pub options_forbidden: u32,
    pub protection: Protection,
    pub second_bank: u32,
    pub recovery: Recovery,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Stm32Expanded,
    Stm32F1,
    Gd32Main,
    Gd32E23,
}
#[derive(Deserialize, Clone, Copy)]
pub enum Substitute {
    #[serde(rename = "f0-1024")]
    F0Small,
    #[serde(rename = "f0-2048")]
    F0Large,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Algorithm {
    name: String,
    controller: String,
    pub loader_prefix: Option<String>,
    pub core: Core,
    pub regions: Vec<(u32, u32)>,
    pub fingerprint: String,
    pub substitute: Option<Substitute>,
    pub workspace: Option<[u32; 3]>,
    #[serde(default)]
    pub exact_ram: bool,
}
impl Algorithm {
    // Family algorithms may extend past the selected physical bank.
    pub fn regions_for(&self, size: u32) -> &[(u32, u32)] {
        &self.regions[..self.regions.partition_point(|&(offset, _)| offset < size)]
    }
}
#[derive(Deserialize, Copy, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Density {
    Flash,
    BlankUpper,
    Pair,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Identity {
    name: String,
    vendor: String,
    #[serde(deserialize_with = "hex")]
    code_address: u32,
    #[serde(deserialize_with = "hex")]
    density_address: u32,
    #[serde(deserialize_with = "hex")]
    uid_address: u32,
    density: Density,
    exclude_revisions: Vec<u16>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Variant {
    prefixes: Vec<String>,
    kib: Vec<(u16, u16)>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Device {
    #[serde(deserialize_with = "hex")]
    part: u16,
    algorithm: String,
    identity: String,
    source: Source,
    #[serde(deserialize_with = "hex")]
    code: u32,
    #[serde(deserialize_with = "hex")]
    mask: u32,
    #[serde(default)]
    require_revision: bool,
    designer: Option<[u32; 3]>,
    variants: Vec<Variant>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nvmc {
    name: String,
    part: u32,
    pages: u32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registry {
    version: u32,
    controllers: Vec<Controller>,
    algorithms: Vec<Algorithm>,
    identities: Vec<Identity>,
    devices: Vec<Device>,
    #[serde(rename = "nvmcVendor")]
    nvmc_vendor: String,
    nvmc: Vec<Nvmc>,
}
pub struct Policy<'a> {
    device: &'a Device,
    identity: &'a Identity,
    pub algorithm: &'a Algorithm,
    pub controller: &'a Controller,
}
impl Policy<'_> {
    // Zero means that the device signature has no SRAM field.
    pub fn variant_ram(&self, name: &str, kib: u32) -> Option<u32> {
        unique(
            self.device
                .variants
                .iter()
                .filter(|v| v.prefixes.iter().any(|prefix| name.starts_with(prefix)))
                .flat_map(|v| &v.kib)
                .filter_map(|&(flash, ram)| (u32::from(flash) == kib).then_some(u32::from(ram))),
        )
    }

    pub fn part(&self) -> u16 {
        self.device.part
    }
    pub fn accepts(&self, kib: u32) -> bool {
        self.device
            .variants
            .iter()
            .any(|v| v.kib.iter().any(|&(flash, _)| u32::from(flash) == kib))
    }
    pub fn signature(&self) -> [u32; 2] {
        [self.identity.code_address, self.identity.density_address]
    }
    pub fn uid_base(&self) -> u32 {
        self.identity.uid_address
    }
    pub fn probe_addresses(&self) -> [u32; 11] {
        let [code, size] = self.signature();
        let uid = self.uid_base();
        [
            0xe000ed00,
            0xe000edf0,
            0xe000ed14,
            0x4002200c,
            0x40022010,
            0x40022000,
            code,
            size,
            uid,
            uid + 4,
            uid + 8,
        ]
    }
    pub fn designer_checks(&self) -> impl Iterator<Item = (u32, u32, u32)> {
        self.device
            .designer
            .into_iter()
            .flat_map(|[bank, low, high]| {
                [
                    (0xe00fffd0, 15, bank),
                    (0xe00fffe4, 0xf0, low << 4),
                    (0xe00fffe8, 15, high),
                ]
            })
    }
    fn matches(&self, code: u32, density: u32) -> bool {
        let revision = (code >> 16) as u16;
        let ram = (density >> 16) as u16;
        code & self.device.mask == self.device.code
            && !self.identity.exclude_revisions.contains(&revision)
            && !(self.device.require_revision && matches!(revision, 0 | 0xffff))
            && self.device.variants.iter().any(|v| {
                v.kib.iter().any(|&(f, r)| {
                    f == density as u16
                        && match self.identity.density {
                            Density::Flash => true,
                            Density::BlankUpper => matches!(ram, 0 | 0xffff),
                            Density::Pair => r == ram,
                        }
                })
            })
    }
}
fn unique<T>(mut choices: impl Iterator<Item = T>) -> Option<T> {
    let first = choices.next()?;
    choices.next().is_none().then_some(first)
}
impl Controller {
    // One protection bit per 4 KiB. Bit 31 also covers the remaining tail.
    pub fn protection_mask(&self, size: u32) -> u32 {
        let groups = size.div_ceil(4096).min(32);
        match self.protection {
            Protection::All => u32::MAX,
            Protection::Implemented => u32::MAX.checked_shr(32 - groups).unwrap_or(0),
            Protection::RangeCheck => 0,
        }
    }
    pub fn range_mask(offset: u32, len: u32) -> u32 {
        let first = (offset / 4096).min(31);
        let last = (offset.saturating_add(len.saturating_sub(1)) / 4096).min(31);
        (u32::MAX << first) & (u32::MAX >> (31 - last))
    }

    fn validate(&self) -> Result<(), String> {
        if self.options_forbidden & 3 != 3
            || self.options_required & self.options_forbidden != 0
            || self.clock_required & !3 != 0
            || self.options_required & !0x100 != 0
            || self.options_forbidden & !7 != 0
            || (self.recovery == Recovery::WordProgram
                && (self.protection != Protection::Implemented
                    || self.options_required != 0x100
                    || self.options_forbidden != 7))
        {
            return Err(format!("Invalid controller protection {}", self.name));
        }
        Ok(())
    }
}
impl Identity {
    fn validate(&self) -> Result<(), String> {
        // Only reviewed read-only signature locations are legal in this adapter.
        if self.vendor.is_empty()
            || !matches!(self.code_address, 0xe0042000 | 0x40015800)
            || !matches!(self.density_address, 0x1ffff7cc | 0x1ffff7e0)
            || !matches!(self.uid_address, 0x1ffff7ac | 0x1ffff7e8)
        {
            return Err(format!("Invalid signature map {}", self.name));
        }
        Ok(())
    }
}
impl Algorithm {
    // Bank and sector boundaries are independent. A bank may not split a sector.
    fn bank_aligned(&self, offset: u32) -> bool {
        self.regions_for(offset)
            .last()
            .is_none_or(|&(_, unit)| offset.is_multiple_of(unit))
    }
    fn validate(&self, controllers: &[Controller]) -> Result<(), String> {
        let c = controllers
            .iter()
            .find(|c| c.name == self.controller)
            .ok_or_else(|| format!("Unknown controller {}", self.controller))?;
        if self.loader_prefix.as_ref().is_some_and(String::is_empty)
            || (self.substitute.is_some()
                && (self.workspace.is_none() || self.loader_prefix.is_none()))
            || self.fingerprint.len() != 64
            || !self
                .fingerprint
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || self.regions.first().is_none_or(|r| r.0 != 0)
            || self
                .regions
                .iter()
                .any(|&(_, n)| n < 1024 || !n.is_power_of_two())
            || self
                .regions
                .windows(2)
                .any(|w| w[0].0 >= w[1].0 || w[1].0 % w[0].1 != 0 || w[1].0 % w[1].1 != 0)
            || !self.bank_aligned(c.second_bank)
            || self.workspace.is_some_and(|[offset, size, stack]| {
                offset % 8 != 0
                    || size == 0
                    || stack < 128
                    || stack >= size
                    || offset.checked_add(size).is_none()
            })
        {
            return Err(format!("Invalid algorithm description {}", self.name));
        }
        Ok(())
    }
}
impl Registry {
    fn resolve<'a>(&'a self, device: &'a Device) -> Option<Policy<'a>> {
        let algorithm = self
            .algorithms
            .iter()
            .find(|a| a.name == device.algorithm)?;
        Some(Policy {
            device,
            algorithm,
            identity: self.identities.iter().find(|i| i.name == device.identity)?,
            controller: self
                .controllers
                .iter()
                .find(|c| c.name == algorithm.controller)?,
        })
    }
    pub fn identify(&self, code: u32, density: u32) -> Option<u16> {
        unique(
            self.devices
                .iter()
                .filter_map(|d| self.resolve(d))
                .filter(|p| p.matches(code, density))
                .map(|p| p.part()),
        )
    }
    // The RAM value in the density signature can differ from the declared
    // loader workspace. Keep it bound to the selected catalog variant.
    pub fn select(
        &self,
        source: Source,
        vendor: &str,
        name: &str,
        kib: u32,
    ) -> Option<(u16, Option<u32>)> {
        unique(
            self.devices
                .iter()
                .filter(|d| d.source == source)
                .filter_map(|device| {
                    let policy = self.resolve(device)?;
                    if policy.identity.vendor != vendor {
                        return None;
                    }
                    let ram = policy.variant_ram(name, kib)?;
                    Some((device.part, (ram != 0).then_some(ram)))
                }),
        )
    }
    pub fn parse(text: &str) -> Result<Self, String> {
        let registry: Self = serde_json::from_str(text).map_err(|e| e.to_string())?;
        registry.validate()?;
        Ok(registry)
    }
    fn validate(&self) -> Result<(), String> {
        use std::collections::BTreeSet;
        if self.version != 1 || self.nvmc_vendor.is_empty() || self.devices.is_empty() {
            return Err("Unsupported or empty capability manifest".into());
        }
        fn names<'a>(it: impl Iterator<Item = &'a str>) -> Result<(), String> {
            let mut seen = BTreeSet::new();
            for name in it {
                if name.is_empty() || !seen.insert(name) {
                    return Err(format!("Empty or duplicate capability name {name}"));
                }
            }
            Ok(())
        }
        names(self.controllers.iter().map(|c| c.name.as_str()))?;
        names(self.identities.iter().map(|i| i.name.as_str()))?;
        names(self.algorithms.iter().map(|a| a.name.as_str()))?;
        names(self.nvmc.iter().map(|n| n.name.as_str()))?;
        for n in &self.nvmc {
            if n.part <= u16::MAX.into() || n.pages == 0 || n.pages.checked_mul(4096).is_none() {
                return Err(format!("Invalid NVMC geometry {}", n.name));
            }
        }
        for c in &self.controllers {
            c.validate()?;
        }
        for i in &self.identities {
            i.validate()?;
        }
        for a in &self.algorithms {
            a.validate(&self.controllers)?;
        }
        let mut tags = BTreeSet::new();
        let mut selectors: Vec<(Source, &str, &str, u16)> = vec![];
        for d in &self.devices {
            let p = self.resolve(d).ok_or_else(|| {
                format!(
                    "Unknown identity {} or algorithm {}",
                    d.identity, d.algorithm
                )
            })?;
            if d.part == 0
                || !tags.insert(d.part)
                || d.mask & 0xfff != 0xfff
                || d.code & !d.mask != 0
                || d.variants.is_empty()
                || (p.algorithm.exact_ram && p.identity.density != Density::Pair)
                || d.designer
                    .is_some_and(|fields| fields.iter().any(|&v| v > 15))
            {
                return Err(format!("Invalid or duplicate device tag {:#x}", d.part));
            }
            for v in &d.variants {
                if v.kib.is_empty() || v.prefixes.is_empty() {
                    return Err(format!("Empty variant {:#x}", d.part));
                }
                for &(flash, ram) in &v.kib {
                    let size = u32::from(flash) * 1024;
                    let unit = p.algorithm.regions_for(size).last().map(|r| r.1);
                    if !size.is_multiple_of(p.algorithm.regions[0].1)
                        || unit.is_none_or(|n| size % n != 0)
                        || (p.identity.density == Density::Pair) != (ram != 0)
                    {
                        return Err(format!("Invalid capacity pair for {:#x}", d.part));
                    }
                    for prefix in &v.prefixes {
                        if prefix.is_empty()
                            || selectors.iter().any(|&(s, vendor, other, kib)| {
                                s == p.device.source
                                    && vendor == p.identity.vendor
                                    && kib == flash
                                    && (prefix.starts_with(other) || other.starts_with(prefix))
                            })
                        {
                            return Err(format!(
                                "Empty or overlapping selector {prefix} {flash} KiB"
                            ));
                        }
                        selectors.push((p.device.source, &p.identity.vendor, prefix, flash));
                    }
                }
            }
        }
        Ok(())
    }
}
pub fn registry() -> Option<&'static Registry> {
    CONFIG.as_ref().ok()
}
pub fn policy(part: u16) -> Option<Policy<'static>> {
    let config = registry()?;
    config.resolve(config.devices.iter().find(|d| d.part == part)?)
}
pub fn identify(code: u32, density: u32) -> Option<u16> {
    registry()?.identify(code, density)
}
pub fn nvmc_profile(part: u32, pages: u32) -> bool {
    registry().is_some_and(|r| r.nvmc.iter().any(|n| n.part == part && n.pages == pages))
}
