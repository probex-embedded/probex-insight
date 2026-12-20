// SPDX-License-Identifier: BSD-3-Clause

use serde_json::{json, Value};

pub(super) const CPUID: u32 = 0xe000_ed00;
const ID_PFR1: u32 = 0xe000_ed44;
const MPU_TYPE: u32 = 0xe000_ed90;
const DEMCR: u32 = 0xe000_edfc;
const TRCENA: u32 = 1 << 24;
const MVFR0: u32 = 0xe000_ef40;
const MVFR1: u32 = 0xe000_ef44;
const DWT_CTRL: u32 = 0xe000_1000;
const DWT_FUNCTION0: u32 = 0xe000_1028;
const FP_CTRL: u32 = 0xe000_2000;
const FP_COMP0: u32 = 0xe000_2008;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Architecture {
    V6,
    V7,
    V7E,
    V8Baseline,
    V8Mainline,
    V81Mainline,
}

impl Architecture {
    fn name(self) -> &'static str {
        match self {
            Self::V6 => "Armv6-M",
            Self::V7 => "Armv7-M",
            Self::V7E => "Armv7E-M",
            Self::V8Baseline => "Armv8-M Baseline",
            Self::V8Mainline => "Armv8-M Mainline",
            Self::V81Mainline => "Armv8.1-M Mainline",
        }
    }

    fn is_v8(self) -> bool {
        matches!(
            self,
            Self::V8Baseline | Self::V8Mainline | Self::V81Mainline
        )
    }
}

use Architecture::{V81Mainline, V8Baseline, V8Mainline, V6, V7, V7E};

#[derive(Clone, Copy)]
struct Core {
    name: &'static str,
    architecture: Architecture,
    cpuid: Option<(u8, u16)>,
}

// CPUID identity includes the implementer, independently of the variant and revision.
const CORES: &[Core] = &[
    Core {
        name: "Cortex-M0",
        architecture: V6,
        cpuid: Some((0x41, 0xc20)),
    },
    Core {
        name: "Cortex-M0+",
        architecture: V6,
        cpuid: Some((0x41, 0xc60)),
    },
    Core {
        name: "Cortex-M1",
        architecture: V6,
        cpuid: Some((0x41, 0xc21)),
    },
    Core {
        name: "Cortex-M3",
        architecture: V7,
        cpuid: Some((0x41, 0xc23)),
    },
    Core {
        name: "Cortex-M4",
        architecture: V7E,
        cpuid: Some((0x41, 0xc24)),
    },
    Core {
        name: "Cortex-M7",
        architecture: V7E,
        cpuid: Some((0x41, 0xc27)),
    },
    Core {
        name: "Cortex-M23",
        architecture: V8Baseline,
        cpuid: Some((0x41, 0xd20)),
    },
    Core {
        name: "Cortex-M33",
        architecture: V8Mainline,
        cpuid: Some((0x41, 0xd21)),
    },
    Core {
        name: "Cortex-M35P",
        architecture: V8Mainline,
        cpuid: Some((0x41, 0xd31)),
    },
    Core {
        name: "Cortex-M42",
        architecture: V81Mainline,
        cpuid: None,
    },
    Core {
        name: "Cortex-M52",
        architecture: V81Mainline,
        cpuid: Some((0x63, 0xd24)),
    },
    Core {
        name: "Cortex-M55",
        architecture: V81Mainline,
        cpuid: Some((0x41, 0xd22)),
    },
    Core {
        name: "Cortex-M85",
        architecture: V81Mainline,
        cpuid: Some((0x41, 0xd23)),
    },
    Core {
        name: "STAR-MC1",
        architecture: V8Mainline,
        cpuid: Some((0x63, 0x132)),
    },
    Core {
        name: "STAR-MC2",
        architecture: V81Mainline,
        cpuid: None,
    },
    Core {
        name: "STAR-MC3",
        architecture: V81Mainline,
        cpuid: Some((0x63, 0xd25)),
    },
];

fn identify(
    implementer: u8,
    part: u16,
    hint: Option<&str>,
) -> (Option<Core>, Option<&'static str>) {
    let detected = CORES
        .iter()
        .copied()
        .find(|core| core.cpuid == Some((implementer, part)));
    if let Some(declared) = hint.and_then(|name| {
        let name = if name.eq_ignore_ascii_case("Cortex-M35") {
            "Cortex-M35P"
        } else {
            name
        };
        CORES
            .iter()
            .copied()
            .find(|core| core.name.eq_ignore_ascii_case(name))
    }) {
        // Keep a measured identity unless the declared product uses the same design.
        if detected.is_none_or(|core| {
            matches!(
                (core.name, declared.name),
                ("STAR-MC3", "Cortex-M42") | ("Cortex-M52", "STAR-MC2")
            )
        }) {
            return (Some(declared), Some("profile"));
        }
    }
    (detected, detected.map(|_| "cpuid"))
}

pub(super) fn read_info(
    cpuid: u32,
    profile_hint: Option<&str>,
    detailed: bool,
    mut read: impl FnMut(u32) -> Option<u32>,
) -> Value {
    let implementer = (cpuid >> 24) as u8;
    let part = ((cpuid >> 4) & 0xfff) as u16;
    let (core, source) = identify(implementer, part, profile_hint);
    let architecture = core.map(|core| core.architecture);
    let fp_ctrl = read(FP_CTRL).filter(|&value| value != u32::MAX);
    let dwt_ctrl = read(DWT_CTRL).filter(|&value| value != u32::MAX);
    let breakpoints = fp_ctrl.map(|ctrl| {
        let low = (ctrl >> 4) & 0xf;
        if architecture == Some(V6) {
            low
        } else {
            low | ((ctrl >> 8) & 0x70)
        }
    });
    let mut info = json!({
        "cpuid": format!("{cpuid:#010x}"),
        "core": core.map(|core| core.name),
        "hardware_breakpoint_slots": breakpoints,
        "hardware_watchpoint_slots": dwt_ctrl.map(|ctrl| ctrl >> 28),
    });
    if !detailed {
        return info;
    }

    let dwt_enabled = read(DEMCR).map(|ctrl| ctrl & TRCENA != 0);
    // A positive NUMCOMP is meaningful. A zero read while gated can also
    // mean the implementation does not expose DWT_CTRL with TRCENA clear.
    let watchpoints = dwt_ctrl
        .map(|ctrl| ctrl >> 28)
        .filter(|&slots| slots != 0 || dwt_enabled == Some(true));
    let mut breakpoints_available = None;
    let mut watchpoints_available = None;
    if let Some(architecture) = architecture {
        breakpoints_available = breakpoints.and_then(|count| {
            free_slots(count, |i| {
                read(FP_COMP0 + 4 * i)
                    .filter(|&value| value != u32::MAX)
                    .map(|value| value & 1 == 0)
            })
        });
        if dwt_enabled == Some(true) {
            watchpoints_available = watchpoints.and_then(|count| {
                free_slots(count, |i| {
                    let value = read(DWT_FUNCTION0 + 16 * i)?;
                    // Arm DDI 0553, DWT_FUNCTIONn.ID. Reserved values and
                    // read-as-zero debug views cannot establish slot availability.
                    let id = value >> 27;
                    if value == u32::MAX
                        || (architecture.is_v8() && !matches!(id, 8..=11 | 24 | 26 | 28 | 30))
                    {
                        return None;
                    }
                    // v6/v7 FUNCTION and v8 MATCH both use zero for disabled.
                    Some(value & 0xf == 0)
                })
            });
        }
    }

    info["implementer"] = json!(format!("{implementer:#04x}"));
    info["part_number"] = json!(format!("{part:#05x}"));
    info["core_source"] = json!(source);
    info["architecture"] = json!(architecture.map(Architecture::name));
    info["core_revision"] = json!(format!("r{}p{}", (cpuid >> 20) & 0xf, cpuid & 0xf));
    info["mpu_regions"] = json!(read(MPU_TYPE)
        .filter(|value| value & 0xffff_00ff == 0)
        .map(|value| (value >> 8) & 0xff));
    info["security_extension"] = json!(architecture.and_then(|arch| {
        if arch.is_v8() {
            read(ID_PFR1).and_then(|value| match (value >> 4) & 0xf {
                0 => Some(false),
                1 | 3 => Some(true),
                _ => None,
            })
        } else {
            Some(false)
        }
    }));
    info["floating_point"] = json!(match architecture {
        Some(V6 | V7 | V8Baseline) => Some("none"),
        Some(V7E | V8Mainline | V81Mainline) => read(MVFR0).and_then(floating_point),
        None => None,
    });
    info["mve"] = json!(match architecture {
        Some(V81Mainline) => read(MVFR1).and_then(|value| match (value >> 8) & 0xf {
            0 => Some("none"),
            1 => Some("integer"),
            2 => Some("integer_and_floating_point"),
            _ => None,
        }),
        Some(_) => Some("none"),
        None => None,
    });
    info["hardware_breakpoint_slots_available"] = json!(breakpoints_available);
    info["hardware_watchpoint_slots"] = json!(watchpoints);
    info["hardware_watchpoint_slots_available"] = json!(watchpoints_available);
    info["dwt_enabled"] = json!(dwt_enabled);
    info["fpb_enabled"] = json!(fp_ctrl.map(|ctrl| ctrl & 1 != 0));
    info
}

fn floating_point(mvfr0: u32) -> Option<&'static str> {
    match ((mvfr0 >> 4) & 0xf, (mvfr0 >> 8) & 0xf) {
        (0, 0) => Some("none"),
        (2, 0) => Some("single"),
        (2, 2) => Some("single_and_double"),
        _ => None,
    }
}

fn free_slots(count: u32, mut is_free: impl FnMut(u32) -> Option<bool>) -> Option<u32> {
    (0..count).try_fold(0, |free, index| Some(free + u32::from(is_free(index)?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(cpuid: u32, hint: Option<&str>, words: &[(u32, u32)]) -> Value {
        read_info(cpuid, hint, true, |address| {
            words
                .iter()
                .find_map(|&(reg, value)| (reg == address).then_some(value))
        })
    }

    #[test]
    fn identifies_supported_cores_by_both_cpuid_fields() {
        let cases = [
            (0x410c_c200, "Cortex-M0", "Armv6-M"),
            (0x410c_c601, "Cortex-M0+", "Armv6-M"),
            (0x410c_c210, "Cortex-M1", "Armv6-M"),
            (0x412f_c230, "Cortex-M3", "Armv7-M"),
            (0x410f_c241, "Cortex-M4", "Armv7E-M"),
            (0x411f_c272, "Cortex-M7", "Armv7E-M"),
            (0x410c_d202, "Cortex-M23", "Armv8-M Baseline"),
            (0x410f_d214, "Cortex-M33", "Armv8-M Mainline"),
            (0x410f_d310, "Cortex-M35P", "Armv8-M Mainline"),
            (0x630f_d242, "Cortex-M52", "Armv8.1-M Mainline"),
            (0x411f_d221, "Cortex-M55", "Armv8.1-M Mainline"),
            (0x410f_d232, "Cortex-M85", "Armv8.1-M Mainline"),
            (0x630f_1320, "STAR-MC1", "Armv8-M Mainline"),
            (0x631f_d250, "STAR-MC3", "Armv8.1-M Mainline"),
        ];
        for (cpuid, expected_core, expected_arch) in cases {
            let info = sample(cpuid, None, &[]);
            assert_eq!(info["core"], expected_core);
            assert_eq!(info["architecture"], expected_arch);
            assert_eq!(info["core_source"], "cpuid");
        }
        assert!(sample(0x630f_d210, None, &[])["core"].is_null());
        assert!(sample(0x410f_1320, None, &[])["core"].is_null());
    }

    #[test]
    fn distinguishes_a_declared_product_from_a_measured_identity() {
        let info = sample(0x631f_d250, Some("Cortex-M42"), &[]);
        assert_eq!(info["core"], "Cortex-M42");
        assert_eq!(info["core_source"], "profile");
        assert_eq!(info["part_number"], "0xd25");
        let info = sample(0x630f_d242, Some("Star-MC2"), &[]);
        assert_eq!(info["core"], "STAR-MC2");
        assert_eq!(info["core_source"], "profile");
        let info = sample(0x410f_c241, Some("Cortex-M42"), &[]);
        assert_eq!(info["core"], "Cortex-M4");
        assert_eq!(info["core_source"], "cpuid");
    }

    #[test]
    fn keeps_v6_breakpoint_and_watchpoint_capacity_separate_from_occupancy() {
        let info = sample(
            0x410c_c601,
            None,
            &[
                (FP_CTRL, 0x4040),
                (FP_COMP0, 1),
                (FP_COMP0 + 4, 0),
                (FP_COMP0 + 8, 0),
                (FP_COMP0 + 12, 0),
                (DEMCR, TRCENA),
                (DWT_CTRL, 0x2000_0000),
                (DWT_FUNCTION0, 5),
                (DWT_FUNCTION0 + 16, 1 << 24),
                (MPU_TYPE, 0x800),
            ],
        );
        assert_eq!(info["hardware_breakpoint_slots"], 4);
        assert_eq!(info["hardware_breakpoint_slots_available"], 3);
        assert_eq!(info["hardware_watchpoint_slots"], 2);
        assert_eq!(info["hardware_watchpoint_slots_available"], 1);
        assert_eq!(info["mpu_regions"], 8);
        assert_eq!(info["floating_point"], "none");
    }

    #[test]
    fn counts_v8_match_fields_and_reports_optional_features_from_registers() {
        let words = [
            (FP_CTRL, 0x1000_1021),
            (DEMCR, TRCENA),
            (DWT_CTRL, 0x2000_0000),
            (DWT_FUNCTION0, 0x5800_0015),
            (DWT_FUNCTION0 + 16, 0xd010_0000),
            (ID_PFR1, 0x230),
            (MVFR0, 0x1011_0221),
            (MVFR1, 0x1210_0211),
        ];
        let info = sample(0x411f_d221, None, &words);
        assert_eq!(info["hardware_breakpoint_slots"], 18);
        assert!(info["hardware_breakpoint_slots_available"].is_null());
        assert_eq!(info["hardware_watchpoint_slots"], 2);
        assert_eq!(info["hardware_watchpoint_slots_available"], 1);
        assert_eq!(info["floating_point"], "single_and_double");
        assert_eq!(info["mve"], "integer_and_floating_point");
        assert_eq!(info["security_extension"], true);

        let hidden = sample(
            0x410f_d214,
            None,
            &[(DEMCR, TRCENA), (DWT_CTRL, 0x1000_0000), (DWT_FUNCTION0, 0)],
        );
        assert_eq!(hidden["hardware_watchpoint_slots"], 1);
        assert!(hidden["hardware_watchpoint_slots_available"].is_null());

        let integer = sample(0x630f_d242, None, &[(MVFR0, 1), (MVFR1, 0x100)]);
        assert_eq!(integer["floating_point"], "none");
        assert_eq!(integer["mve"], "integer");
    }

    #[test]
    fn does_not_read_comparators_when_dwt_is_gated() {
        let info = read_info(0x410f_c241, None, true, |address| match address {
            DEMCR => Some(0),
            DWT_CTRL => Some(0x4000_0000),
            DWT_FUNCTION0 => panic!("must not read gated comparator"),
            _ => None,
        });
        assert_eq!(info["dwt_enabled"], false);
        assert_eq!(info["hardware_watchpoint_slots"], 4);
        assert!(info["hardware_watchpoint_slots_available"].is_null());
        let hidden = sample(0x410f_c241, None, &[(DEMCR, 0), (DWT_CTRL, 0)]);
        assert!(hidden["hardware_watchpoint_slots"].is_null());
    }
}
