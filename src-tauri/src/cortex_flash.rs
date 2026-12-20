// SPDX-License-Identifier: BSD-3-Clause
//! Halted-core nRF52 NVMC. Generate the same page transactions for RSP and WASM.
//! No loader, reset, UICR, mass erase or user-supplied programming addresses.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const PAGE: u32 = 4096;
pub const CONFIG: u32 = 0x4001e504;
#[cfg(not(target_arch = "wasm32"))]
pub const READY: u32 = 0x4001e400;
#[cfg(not(target_arch = "wasm32"))]
pub const CHECKS: [u32; 11] = [
    0xe000ed00, 0xe000edf0, 0xe000ed14, 0x4001e540, READY, CONFIG, 0x10000100, 0x10000010,
    0x10000014, 0x10000060, 0x10000064,
];
pub type Pages = BTreeMap<u32, Vec<u8>>;
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Journal {
    pub identity: [u32; 5],
    pub addresses: Vec<u32>,
    pub original: Pages,
}
#[derive(Serialize)]
pub struct Plan {
    pub patched: Pages,
    pub actions: BTreeMap<u32, Vec<(u32, u32)>>,
}
pub fn require_m4(cpuid: u32) -> Result<(), String> {
    if cpuid & 0xff0f_fff0 != 0x410f_c240 {
        return Err("nRF52 Flash requires a Cortex-M4".into());
    }
    Ok(())
}
pub fn identity(checks: [u32; 11]) -> Result<[u32; 5], String> {
    let [cpuid, dhcsr, ccr, icache, ready, config, part, size, count, lo, hi] = checks;
    require_m4(cpuid)?;
    if dhcsr & 0x027f0005 != 0x30001
        || ccr & 0xb0000 != 0
        || icache & 1 != 0
        || ready != 1
        || config != 0
    {
        return Err("Require halted nRF52 with caches disabled and idle NVMC".into());
    }
    if size != PAGE
        || !matches!(
            (part, count),
            (0x52840, 256) | (0x52833, 128) | (0x52832, 64 | 128)
        )
        || [lo, hi] == [0; 2]
        || [lo, hi] == [u32::MAX; 2]
    {
        return Err("Unsupported nRF52 identity or page geometry".into());
    }
    Ok([part, size, count, lo, hi])
}
impl Journal {
    pub fn plan(&self, checks: [u32; 11], live: &Pages, restore: bool) -> Result<Plan, String> {
        if identity(checks)? != self.identity
            || self.addresses.is_empty()
            || live.len() != self.original.len()
        {
            return Err("Wrong device or incomplete Flash backup".into());
        }
        let mut patched = Pages::new();
        let mut end = 0;
        for &addr in &self.addresses {
            let base = addr / PAGE * PAGE;
            let off = (addr - base) as usize;
            let bytes = self.original.get(&base).ok_or("Missing original page")?;
            if addr >= PAGE * self.identity[2]
                || addr & 1 != 0
                || addr < end
                || bytes.len() != PAGE as usize
            {
                return Err("Invalid or overlapping Thumb breakpoint".into());
            }
            let h = u16::from_le_bytes([bytes[off], bytes[off + 1]]);
            end = addr + if h >= 0xe800 { 4 } else { 2 };
            if h & 0xff00 == 0xbe00 || h == 0xffff || end > base + PAGE {
                return Err("Existing BKPT, erased or page-straddling instruction".into());
            }
            patched.entry(base).or_insert_with(|| bytes.clone())[off..off + 2]
                .copy_from_slice(&0xbe00u16.to_le_bytes());
        }
        if patched.len() != self.original.len() {
            return Err("Unreferenced Flash page".into());
        }
        let mut actions = BTreeMap::new();
        for (&base, after) in &patched {
            let before = &self.original[&base];
            let current = live.get(&base).ok_or("Missing live page")?;
            if restore && current == before {
                continue;
            }
            if current != if restore { after } else { before } {
                return Err(format!(
                    "Flash changed at {base:#x}. Retain backup for manual inspection"
                ));
            }
            let image = if restore { before } else { after };
            let mut ops = vec![(CONFIG, 2), (0x4001e508, base), (CONFIG, 0), (CONFIG, 1)];
            for (i, word) in image.as_chunks::<4>().0.iter().enumerate() {
                let value = u32::from_le_bytes(*word);
                if value != u32::MAX {
                    ops.push((base + 4 * i as u32, value))
                }
            }
            ops.push((CONFIG, 0));
            actions.insert(base, ops);
        }
        Ok(Plan { patched, actions })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cortex_flash_groups_validates_and_recovers_only_known_pages() {
        let checks = [0x410fc241, 0x30001, 0, 0, 1, 0, 0x52840, PAGE, 256, 1, 2];
        let original = Pages::from([(0, vec![1; 4096]), (PAGE, vec![2; 4096])]);
        let mut j = Journal {
            identity: identity(checks).unwrap(),
            addresses: vec![2, 4, PAGE],
            original: original.clone(),
        };
        let p = j.plan(checks, &original, false).unwrap();
        assert_eq!(p.actions.len(), 2);
        assert_eq!(p.actions[&0][4], (0, 0xbe000101));
        assert_eq!(p.actions[&0][5], (4, 0x0101be00));
        let mut mixed = p.patched;
        mixed.insert(0, original[&0].clone());
        let r = j.plan(checks, &mixed, true).unwrap();
        assert_eq!(r.actions.len(), 1);
        assert_eq!(r.actions[&PAGE][4], (PAGE, 0x02020202));
        mixed.get_mut(&PAGE).unwrap()[200] ^= 1;
        assert!(j.plan(checks, &mixed, true).is_err());
        for (i, v) in [
            (0, 1),
            (1, 0x10000),
            (2, 1),
            (3, 0),
            (4, 1),
            (5, 0),
            (6, 1024),
            (7, 128),
            (8, 3),
        ] {
            let mut bad = checks;
            bad[i + 1] = v;
            assert!(j.plan(bad, &original, false).is_err());
        }
        for (index, value) in [
            (0, 0x410fd210),
            (0, 0x410fd220),
            (0, 0x630fd250),
            (1, 0x130001),
            (2, 1 << 19),
        ] {
            let mut bad = checks;
            bad[index] = value;
            assert!(j.plan(bad, &original, false).is_err());
            assert!(j.plan(bad, &original, true).is_err());
        }
        j.original.get_mut(&0).unwrap()[3] = 0xf2;
        assert!(j.plan(checks, &j.original, false).is_err());
        j.addresses = vec![4094, PAGE];
        j.original.get_mut(&0).unwrap()[4095] = 0xf2;
        assert!(j.plan(checks, &j.original, false).is_err());
    }
}
