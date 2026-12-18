// SPDX-License-Identifier: BSD-3-Clause
//! Architectural capabilities that must not be inferred from a DFP or a UI
//! checkbox. A device can enable optional features (notably TrustZone), so
//! `optional` means the device description must say which variant is present.

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CortexArchitecture {
    ArmV6M,
    ArmV7M,
    ArmV8MBaseline,
    ArmV8MMainline,
    ArmV81M,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum FeatureSupport {
    No,
    Optional,
    Yes,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum WatchpointSupport {
    None,
    Limited,
    Full,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CortexCoreProfile {
    pub name: String,
    pub architecture: CortexArchitecture,
    pub trust_zone: FeatureSupport,
    pub fpu: FeatureSupport,
    pub dsp: FeatureSupport,
    pub helium: FeatureSupport,
    pub cache: FeatureSupport,
    pub data_watchpoints: WatchpointSupport,
    /// ARM CPUID part number verified by the engine, when it is documented.
    pub cpuid_part: Option<u16>,
}

fn profile(
    name: &str,
    architecture: CortexArchitecture,
    trust_zone: FeatureSupport,
    fpu: FeatureSupport,
    dsp: FeatureSupport,
    helium: FeatureSupport,
    cache: FeatureSupport,
    data_watchpoints: WatchpointSupport,
) -> CortexCoreProfile {
    CortexCoreProfile {
        name: name.to_owned(),
        architecture,
        trust_zone,
        fpu,
        dsp,
        helium,
        cache,
        data_watchpoints,
        cpuid_part: None,
    }
}

pub fn cpuid_part(core: &str) -> Option<u16> {
    match core.trim().to_ascii_uppercase().as_str() {
        "CORTEX-M0" => Some(0xc20),
        "CORTEX-M0+" | "CORTEX-M0PLUS" => Some(0xc60),
        "CORTEX-M3" => Some(0xc23),
        "CORTEX-M4" => Some(0xc24),
        "CORTEX-M7" => Some(0xc27),
        "CORTEX-M23" => Some(0xd20),
        "CORTEX-M33" => Some(0xd21),
        "CORTEX-M35P" => Some(0xd31),
        "CORTEX-M55" => Some(0xd22),
        "CORTEX-M85" => Some(0xd23),
        "CORTEX-M52" => Some(0xd24),
        _ => None,
    }
}

/// Resolve only documented Arm core names. Vendor cores with similar names are
/// deliberately unknown until their own architecture statement is supplied.
pub fn core_profile(core: &str) -> CortexCoreProfile {
    let mut result = match core.trim().to_ascii_uppercase().as_str() {
        "CORTEX-M0" => profile(
            "Cortex-M0",
            CortexArchitecture::ArmV6M,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::None,
        ),
        "CORTEX-M0+" | "CORTEX-M0PLUS" => profile(
            "Cortex-M0+",
            CortexArchitecture::ArmV6M,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::None,
        ),
        "CORTEX-M3" => profile(
            "Cortex-M3",
            CortexArchitecture::ArmV7M,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::Full,
        ),
        "CORTEX-M4" => profile(
            "Cortex-M4",
            CortexArchitecture::ArmV7M,
            FeatureSupport::No,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::Full,
        ),
        "CORTEX-M7" => profile(
            "Cortex-M7",
            CortexArchitecture::ArmV7M,
            FeatureSupport::No,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::No,
            FeatureSupport::Optional,
            WatchpointSupport::Full,
        ),
        "CORTEX-M23" => profile(
            "Cortex-M23",
            CortexArchitecture::ArmV8MBaseline,
            FeatureSupport::Optional,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::Limited,
        ),
        "CORTEX-M33" => profile(
            "Cortex-M33",
            CortexArchitecture::ArmV8MMainline,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::Limited,
        ),
        "CORTEX-M35P" => profile(
            "Cortex-M35P",
            CortexArchitecture::ArmV8MMainline,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::No,
            FeatureSupport::No,
            WatchpointSupport::Limited,
        ),
        "CORTEX-M55" => profile(
            "Cortex-M55",
            CortexArchitecture::ArmV81M,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            WatchpointSupport::Limited,
        ),
        "CORTEX-M52" => profile(
            "Cortex-M52",
            CortexArchitecture::ArmV81M,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            WatchpointSupport::Limited,
        ),
        "CORTEX-M85" => profile(
            "Cortex-M85",
            CortexArchitecture::ArmV81M,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            FeatureSupport::Optional,
            WatchpointSupport::Limited,
        ),
        other => profile(
            other,
            CortexArchitecture::Unknown,
            FeatureSupport::Unknown,
            FeatureSupport::Unknown,
            FeatureSupport::Unknown,
            FeatureSupport::Unknown,
            FeatureSupport::Unknown,
            WatchpointSupport::Unknown,
        ),
    };
    result.cpuid_part = cpuid_part(core);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn armv6m_cores_report_no_data_watchpoint_support() {
        assert_eq!(
            core_profile("Cortex-M0").data_watchpoints,
            WatchpointSupport::None
        );
        assert_eq!(
            core_profile("Cortex-M0+").data_watchpoints,
            WatchpointSupport::None
        );
        assert_eq!(
            core_profile("Cortex-M4").data_watchpoints,
            WatchpointSupport::Full
        );
    }

    #[test]
    fn trust_zone_is_optional_and_never_inferred_from_the_core_alone() {
        for core in [
            "Cortex-M23",
            "Cortex-M33",
            "Cortex-M35P",
            "Cortex-M55",
            "Cortex-M52",
            "Cortex-M85",
        ] {
            assert_eq!(
                core_profile(core).trust_zone,
                FeatureSupport::Optional,
                "{core}"
            );
        }
        assert_eq!(core_profile("Cortex-M3").trust_zone, FeatureSupport::No);
        assert_eq!(core_profile("Cortex-M0+").trust_zone, FeatureSupport::No);
    }

    #[test]
    fn known_cores_have_documented_cpuid_parts_and_vendor_cores_do_not() {
        assert_eq!(core_profile("Cortex-M52").cpuid_part, Some(0xd24));
        assert_eq!(core_profile("Cortex-M85").cpuid_part, Some(0xd23));
        assert_eq!(core_profile("Cortex-M42").cpuid_part, None);
        assert_eq!(core_profile("STAR-MC1").cpuid_part, None);
    }

    #[test]
    fn unknown_vendor_cores_are_not_misclassified_as_cortex_m() {
        for core in ["STAR-MC1", "Cortex-M42", "MysteryCore"] {
            assert_eq!(core_profile(core).architecture, CortexArchitecture::Unknown);
            assert_eq!(core_profile(core).trust_zone, FeatureSupport::Unknown);
        }
    }
}
