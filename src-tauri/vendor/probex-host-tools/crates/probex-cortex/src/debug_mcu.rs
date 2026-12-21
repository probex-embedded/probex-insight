// SPDX-License-Identifier: BSD-3-Clause
//! Reviewed single-domain Flash profiles. Upper nibble is a journal discriminator, NOT a
//! hardware ID. The low twelve bits alone alias ST and GigaDevice parts.
pub const GD_E23: u16 = 0x3410;
pub const GD_MD: u16 = 0x1410;
pub const GD_HD: u16 = 0x1414;
pub const GD_XD: u16 = 0x1430;
pub const GD_CL: u16 = 0x1418;
pub const GD_VALUE: u16 = 0x2410;

#[derive(Clone, Copy, PartialEq, Eq)]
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
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ControllerKind {
    StF0,
    StF1,
    GdF1,
    GdValue,
    GdDual,
    GdE23,
}
// This table is also compiled into the small, catalog-free WASM planner.
// Region offsets are relative to the physical bank, never a boot alias.
pub struct Policy {
    pub core: Core,
    pub controller: ControllerKind,
    pub regions: &'static [(u32, u32)],
    pub min_kib: u32,
    pub max_kib: u32,
}
impl Policy {
    pub fn accepts(&self, kib: u32) -> bool {
        (self.min_kib..=self.max_kib).contains(&kib)
            && matches!(
                kib,
                16 | 32 | 64 | 128 | 256 | 384 | 512 | 768 | 1024 | 2048 | 3072
            )
    }
}
pub fn policy(part: u16) -> Option<Policy> {
    const SMALL: &[(u32, u32)] = &[(0, 1024)];
    const LARGE: &[(u32, u32)] = &[(0, 2048)];
    const DUAL: &[(u32, u32)] = &[(0, 2048), (0x80000, 4096)];
    use ControllerKind::*;
    let (core, controller, regions, min_kib, max_kib) = match part {
        GD_E23 => (Core::M23, GdE23, SMALL, 16, 64),
        0x440 | 0x444 | 0x445 => (Core::M0, StF0, SMALL, 16, 64),
        0x442 | 0x448 => (Core::M0, StF0, LARGE, 64, 256),
        GD_MD => (Core::M3, GdF1, SMALL, 16, 128),
        GD_VALUE => (Core::M3, GdValue, SMALL, 32, 64),
        GD_HD => (Core::M3, GdF1, LARGE, 256, 512),
        GD_CL => (Core::M3, GdDual, DUAL, 64, 1024),
        GD_XD => (Core::M3, GdDual, DUAL, 768, 3072),
        0x410 | 0x412 | 0x420 => (Core::M3, StF1, SMALL, 32, 128),
        0x414 | 0x418 | 0x428 => (Core::M3, StF1, LARGE, 32, 512),
        _ => return None,
    };
    Some(Policy {
        core,
        controller,
        regions,
        min_kib,
        max_kib,
    })
}
pub fn matches_cpu(part: u16, cpuid: u32) -> bool {
    policy(part).is_some_and(|p| p.core.matches(cpuid))
}
pub fn f0(part: u16) -> bool {
    policy(part).is_some_and(|p| p.controller == ControllerKind::StF0)
}
pub fn loader_part(part: u16) -> u16 {
    match part {
        GD_XD | GD_CL => GD_HD,
        _ => part,
    }
}
pub fn designer_checks(part: u16) -> &'static [(u32, u32, u32)] {
    // A shared device ID needs independent JEP106 evidence from the ROM table.
    match part {
        GD_CL => &[
            (0xe00fffd0, 15, 7),
            (0xe00fffe4, 0xf0, 0x10),
            (0xe00fffe8, 15, 0xd),
        ],
        _ => &[],
    }
}
pub fn signature(part: u16) -> [u32; 2] {
    if part == GD_E23 {
        [0x40015800, 0x1ffff7e0]
    } else if f0(part) {
        [0x40015800, 0x1ffff7cc]
    } else {
        [0xe0042000, 0x1ffff7e0]
    }
}

// Flash/SRAM pairs from GD32F10x DFP 2.0.3 and GD32F1x0 DFP 3.2.1.
// The shared 16/4 and 32/6 signatures cannot determine the UID address.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub fn gd_ram(name: &str, kib: u32) -> Option<u32> {
    match (name.get(..8)?, kib) {
        ("GD32E230" | "GD32E231", 16) => Some(4),
        ("GD32E230" | "GD32E231", 32) => Some(6),
        ("GD32E230" | "GD32E231", 64) => Some(8),
        ("GD32F101", 64) => Some(10),
        ("GD32F101", 128) => Some(16),
        ("GD32F101", 256) => Some(32),
        ("GD32F101", 384 | 512) => Some(48),
        ("GD32F101", 768 | 1024 | 2048 | 3072) => Some(80),
        ("GD32F103", 16) => Some(6),
        ("GD32F103", 32) => Some(10),
        ("GD32F103", 64 | 128) => Some(20),
        ("GD32F103", 256) => Some(48),
        ("GD32F103", 384 | 512) => Some(64),
        ("GD32F103", 768 | 1024 | 2048 | 3072) => Some(96),
        ("GD32F105", 64 | 128) => Some(64),
        ("GD32F107", 128) => Some(96),
        ("GD32F105" | "GD32F107", 256 | 384 | 512 | 768 | 1024) => Some(96),
        ("GD32F130" | "GD32F170", 32) => Some(4),
        ("GD32F130" | "GD32F150" | "GD32F170" | "GD32F190", 64) => Some(8),
        _ => None,
    }
}
pub fn identify(code: u32, density: u32) -> Option<u16> {
    // M23 baseline has no usable ID_PFR1 Security field. Only accept
    // the GD32E23x revision with a complete factory density pair.
    if code >> 16 == 0x1909 {
        return (code & 0xfff == 0x410 && matches!(density, 0x40010 | 0x60020 | 0x80040))
            .then_some(GD_E23);
    }
    let id = (code & 0xfff) as u16;
    if f0(id) {
        return matches!(
            (id, density & 0xffff),
            (0x444 | 0x445, 16 | 32)
                | (0x440, 16 | 32 | 64)
                | (0x448, 64 | 128)
                | (0x442, 128 | 256)
        )
        .then_some(id);
    }
    match (code, density & 0xffff, density >> 16) {
        (0x13030410, 16, 6) | (0x13030410, 32, 10) => Some(GD_MD),
        (0x13030410, 32, 4) => Some(GD_VALUE),
        (0x13090430, 768 | 1024 | 2048 | 3072, 80 | 96) => Some(GD_XD),
        // Connectivity line also requires the GigaDevice ROM-table designer
        // in the exclusive executor. A low device ID is not vendor evidence.
        (c, 64 | 128, 64) | (c, 128 | 256 | 384 | 512 | 768 | 1024, 96)
            if c & 0xffff == 0x418 && !matches!(c >> 16, 0 | 0xffff) =>
        {
            Some(GD_CL)
        }
        (0x13030410, 64, 8) => Some(GD_VALUE),
        (0x13030410, 64, 10 | 20) | (0x13030410, 128, 16 | 20) => Some(GD_MD),
        (0x13090414, 256, 32 | 48) | (0x13090414, 384 | 512, 48 | 64) => Some(GD_HD),
        // Exclude GigaDevice revisions even if the SRAM field reads zero.
        (c, _, 0 | 0xffff) if !matches!(c >> 16, 0x1303 | 0x1309 | 0x1704 | 0x1906) => {
            Some((c & 0xfff) as u16)
        }
        _ => None,
    }
}
pub fn uid_base(part: u16) -> u32 {
    if f0(part) || matches!(part, GD_VALUE | GD_E23) {
        0x1ffff7ac
    } else {
        0x1ffff7e8
    }
}
