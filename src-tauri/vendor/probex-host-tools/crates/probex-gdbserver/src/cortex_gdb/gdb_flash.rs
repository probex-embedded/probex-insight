// SPDX-License-Identifier: BSD-3-Clause

use std::fmt::Write as _;

use crate::rsp;

use probex_cortex::{
    image::Segment,
    programmer::{self, batch, dfp_flash, Arm, FlashHooks, FlashMethod, Settings, MAX_WORK_BYTES},
    Range,
};

pub(super) struct Profile {
    bindings: Vec<batch::Binding>,
    groups: Vec<(Range, u32)>,
}

impl Profile {
    #[cfg(test)]
    pub(super) fn new(method: FlashMethod, settings: &Settings) -> Result<Self, String> {
        Self::from_bindings(vec![batch::Binding::new(method, settings)], settings)
    }
    pub(super) fn from_bindings(
        bindings: Vec<batch::Binding>,
        settings: &Settings,
    ) -> Result<Self, String> {
        let mut groups = Vec::new();
        let mut local = settings.clone();
        for binding in &bindings {
            binding.configure(&mut local);
            match &binding.method {
                FlashMethod::Flm(loader, bank) => {
                    let bank = programmer::flm_geometry(loader, bank, &local)?;
                    for (i, &(offset, size)) in loader.regions.iter().enumerate() {
                        let base = u64::from(loader.flash.start) + u64::from(offset);
                        let end = loader
                            .regions
                            .get(i + 1)
                            .map_or(loader.flash.end(), |&(next, _)| {
                                u64::from(loader.flash.start) + u64::from(next)
                            });
                        let width = u64::from(size);
                        let first = base
                            + u64::from(bank.start).saturating_sub(base).div_ceil(width) * width;
                        let last = base + bank.end().min(end).saturating_sub(base) / width * width;
                        if first < last {
                            groups.push((Range::new(first as u32, (last - first) as u32)?, size));
                        }
                    }
                }
                FlashMethod::Sequence(flash) => {
                    dfp_flash::check_script(settings.script.as_ref())?;
                    if flash.page_size == 0 {
                        return Err("DFP Flash has no program page geometry".into());
                    }
                    for block in &flash.blocks {
                        let length = block
                            .size
                            .checked_mul(block.count)
                            .ok_or("DFP Flash block overflow")?;
                        let range = Range::new(block.start, length)?;
                        if !flash.region.contains(range) {
                            return Err("DFP erase block exceeds its Flash region".into());
                        }
                        groups.push((range, block.size));
                    }
                }
            }
        }
        groups.sort_unstable_by_key(|(range, _)| range.start);
        if groups.is_empty() || groups.windows(2).any(|p| p[0].0.overlaps(p[1].0)) {
            return Err(
                "The selected Flash profile needs complete, non-overlapping erase blocks".into(),
            );
        }
        Ok(Self { bindings, groups })
    }

    pub(super) fn name(&self) -> &str {
        if self.bindings.len() > 1 {
            return "Multiple Flash regions";
        }
        match &self.bindings[0].method {
            FlashMethod::Flm(loader, _) => &loader.name,
            FlashMethod::Sequence(flash) => &flash.name,
        }
    }

    pub(super) fn memory_map(&self, rom: &[Range]) -> String {
        memory_map(rom, &self.groups)
    }

    pub(super) fn overlaps(&self, range: Range) -> bool {
        self.groups.iter().any(|(group, _)| group.overlaps(range))
    }

    fn work_limit(&self) -> u64 {
        if self.bindings.len() > 1 {
            return MAX_WORK_BYTES;
        }
        match &self.bindings[0].method {
            FlashMethod::Flm(_, bank) => programmer::flash_transaction_limit(bank),
            FlashMethod::Sequence(_) => MAX_WORK_BYTES,
        }
    }

    fn check_span(&self, range: Range, aligned: bool) -> Result<(), String> {
        let mut position = u64::from(range.start);
        for &(group, size) in &self.groups {
            if position >= group.end() {
                continue;
            }
            let start = u64::from(group.start);
            if position < start {
                break;
            }
            let end = range.end().min(group.end());
            if aligned
                && [position, end]
                    .iter()
                    .any(|&address| (address - start) % u64::from(size) != 0)
            {
                return Err("GDB erase must start and end on Flash sector boundaries".into());
            }
            if end == range.end() {
                return Ok(());
            }
            position = end;
        }
        Err(format!(
            "GDB Flash range at {:#010x} is outside the selected geometry",
            range.start
        ))
    }

    pub(super) fn program(
        &self,
        transaction: Transaction,
        settings: &Settings,
        dpidr: u32,
        arm: &mut Arm<'static>,
        hooks: FlashHooks<'_>,
    ) -> Result<(), String> {
        let Transaction { image, erase, .. } = transaction;
        batch::prepare(&self.bindings, &image, &erase, settings)?.program_attached(
            arm,
            dpidr,
            hooks.globals,
            hooks.report,
        )
    }
}

pub(super) fn memory_map(rom: &[Range], flash: &[(Range, u32)]) -> String {
    let mut spans: Vec<_> = rom.iter().map(|r| (u64::from(r.start), r.end())).collect();
    spans.sort_unstable();
    let mut union: Vec<(u64, u64)> = Vec::new();
    for (start, end) in spans {
        if let Some(last) = union.last_mut().filter(|last| start <= last.1) {
            last.1 = last.1.max(end);
        } else {
            union.push((start, end));
        }
    }
    // GDB requires disjoint regions. Expose unused Flash as ROM, with holes
    // for the sectors backed by the selected programming algorithm.
    let mut regions = Vec::new();
    for (mut start, end) in union {
        for &(group, _) in flash {
            let group_start = u64::from(group.start);
            if group_start >= end {
                break;
            }
            if group.end() > start {
                if group_start > start {
                    regions.push((start, group_start - start, 0));
                }
                start = group.end();
            }
        }
        if start < end {
            regions.push((start, end - start, 0));
        }
    }
    regions.extend(
        flash
            .iter()
            .map(|&(r, size)| (u64::from(r.start), u64::from(r.size), size)),
    );
    regions.sort_unstable_by_key(|r| r.0);
    let mut xml = String::from("<?xml version=\"1.0\"?><memory-map>");
    for (start, length, size) in regions {
        if size == 0 {
            write!(
                xml,
                "<memory type=\"rom\" start=\"{start:#x}\" length=\"{length:#x}\"/>"
            )
            .unwrap();
        } else {
            write!(xml, "<memory type=\"flash\" start=\"{start:#x}\" length=\"{length:#x}\"><property name=\"blocksize\">{size:#x}</property></memory>").unwrap();
        }
    }
    xml.push_str("</memory-map>");
    xml
}

const MAX_FRAGMENTS: usize = 65_536;

#[derive(Default)]
pub(super) struct Transaction {
    pub(super) rejected: bool,
    erase: Vec<Range>,
    image: Vec<Segment>,
    erase_bytes: u64,
    image_bytes: u64,
}

impl Transaction {
    pub(super) fn erase(&mut self, profile: &Profile, region: Range) -> Result<(), String> {
        profile.check_span(region, true)?;
        if self.erase.last() == Some(&region) {
            return Ok(());
        }
        if self.erase.len() == MAX_FRAGMENTS
            || self.erase_bytes + u64::from(region.size) > profile.work_limit()
        {
            return Err("GDB erase transaction exceeds the Flash work limit".into());
        }
        self.erase.push(region);
        self.erase_bytes += u64::from(region.size);
        Ok(())
    }

    pub(super) fn write(&mut self, profile: &Profile, packet: &[u8]) -> Result<(), String> {
        let colon = packet
            .iter()
            .position(|&b| b == b':')
            .ok_or("Expected vFlashWrite address and data")?;
        let address = super::hex(std::str::from_utf8(&packet[..colon]).map_err(super::show)?)?;
        let bytes = rsp::unescape(&packet[colon + 1..]).map_err(super::show)?;
        if bytes.is_empty() {
            return Ok(());
        }
        let region = Range::new(address, bytes.len() as u32)?;
        profile.check_span(region, false)?;
        if self.image_bytes + u64::from(region.size) > profile.work_limit() {
            return Err("GDB write transaction exceeds the Flash work limit".into());
        }
        if let Some(last) = self.image.last_mut() {
            let start = u64::from(region.start);
            if last.region.end() > start {
                return Err("GDB Flash writes must be ordered and non-overlapping".into());
            }
            if last.region.end() == start {
                last.region.size += region.size;
                last.bytes.extend_from_slice(&bytes);
                self.image_bytes += u64::from(region.size);
                return Ok(());
            }
        }
        if self.image.len() == MAX_FRAGMENTS {
            return Err("GDB write transaction has too many disjoint regions".into());
        }
        self.image.push(Segment { region, bytes });
        self.image_bytes += u64::from(region.size);
        Ok(())
    }

    // Flash writes may span adjacent declarations, but never a hole between
    // them. Keep the existing write-only mode for clients that omit erase.
    pub(super) fn validate_coverage(&mut self) -> Result<(), String> {
        if self.erase.is_empty() {
            return Ok(());
        }
        self.erase.sort_unstable_by_key(|r| r.start);
        let mut ranges = self.erase.iter();
        let mut covered = 0;
        for segment in &self.image {
            let mut cursor = u64::from(segment.region.start).max(covered);
            while cursor < segment.region.end() {
                let Some(range) = ranges.next().filter(|r| u64::from(r.start) <= cursor) else {
                    return Err(format!(
                        "GDB write outside declared erase ranges at {cursor:#010x}"
                    ));
                };
                cursor = cursor.max(range.end());
            }
            covered = cursor;
        }
        Ok(())
    }

    pub(super) fn is_empty(&self) -> bool {
        self.erase.is_empty() && self.image.is_empty()
    }
}
