// SPDX-License-Identifier: BSD-3-Clause
fn page_asset(name: &str) -> Option<&'static [u8]> {
    Some(match name {
        "at415-2" => include_bytes!("../../../desktop/assets/page-debug/ProbeX-AT32F415-2K.FLM"),
        "at415-1" => include_bytes!("../../../desktop/assets/page-debug/ProbeX-AT32F415-1K.FLM"),
        "at421-1" => include_bytes!("../../../desktop/assets/page-debug/ProbeX-AT32F421-1K.FLM"),
        "at425-1" => include_bytes!("../../../desktop/assets/page-debug/ProbeX-AT32F425-1K.FLM"),
        "kl25" => include_bytes!("../../../desktop/assets/page-debug/ProbeX-KL25-128.FLM"),
        "kl46" => include_bytes!("../../../desktop/assets/page-debug/ProbeX-KL46-256.FLM"),
        _ => return None,
    })
}
