// SPDX-License-Identifier: BSD-3-Clause
//! Buffered GDB Flash operations. No target mutation before a valid Done.
use super::rsp;
use std::collections::BTreeMap;

pub(super) type Sectors = BTreeMap<u32, Vec<u8>>;

#[derive(Clone, Copy)]
pub(super) struct Region {
    pub(super) base: u32,
    pub(super) size: u32,
    pub(super) block: u32,
}

impl Region {
    pub(super) fn contains(self, addr: u32) -> bool {
        (self.base..self.base + self.size).contains(&addr)
    }

    pub(super) fn new(base: u32, size: u32, block: u32) -> Option<Self> {
        (block.is_power_of_two()
            && base.is_multiple_of(block)
            && size != 0
            && size.is_multiple_of(block)
            && base.checked_add(size).is_some())
        .then_some(Self { base, size, block })
    }
}

pub(super) fn memory_map(
    flash: impl IntoIterator<Item = Region>,
    ram: impl Iterator<Item = (u32, u32)>,
) -> String {
    let mut xml = String::from("<?xml version=\"1.0\"?><memory-map>");
    for (start, size) in ram {
        xml += &format!(r#"<memory type="ram" start="{start:#x}" length="{size:#x}"/>"#);
    }
    for Region { base, size, block } in flash {
        xml += &format!(
            r#"<memory type="flash" start="{base:#x}" length="{size:#x}"><property name="blocksize">{block:#x}</property></memory>"#
        );
    }
    xml.push_str("</memory-map>");
    xml
}

#[derive(Default)]
pub(super) struct Stage {
    sectors: Sectors,
    // Each controller has its own ordered stream of GDB writes.
    last_end: BTreeMap<u32, u32>,
    rejected: bool,
}

impl Stage {
    pub(super) fn pending(&self) -> bool {
        self.rejected || !self.sectors.is_empty()
    }

    pub(super) fn reject(&mut self) {
        self.sectors.clear();
        self.rejected = true;
    }

    pub(super) fn stage_regions(&mut self, regions: &[Region], cmd: &str, raw: &[u8]) -> bool {
        let address = if let Some(text) = cmd.strip_prefix("vFlashErase:") {
            text.split_once(',').and_then(|(a, _)| rsp::number(a))
        } else {
            raw.strip_prefix(b"vFlashWrite:")
                .and_then(|bytes| bytes.split(|b| *b == b':').next())
                .and_then(|a| std::str::from_utf8(a).ok())
                .and_then(rsp::number)
        };
        let Some(&region) = regions
            .iter()
            .find(|r| address.is_some_and(|a| r.contains(a)))
        else {
            self.reject();
            return false;
        };
        self.stage(region, cmd, raw)
    }

    pub(super) fn stage(&mut self, region: Region, cmd: &str, raw: &[u8]) -> bool {
        if self.rejected {
            return false;
        }
        let valid = if let Some(range) = cmd.strip_prefix("vFlashErase:") {
            self.erase(region, range)
        } else if cmd == "vFlashWrite" {
            self.write(region, raw)
        } else {
            false
        };
        if !valid {
            self.reject();
        }
        valid
    }

    pub(super) fn finish(&mut self) -> Option<Sectors> {
        let state = std::mem::take(self);
        (!state.rejected && !state.sectors.is_empty()).then_some(state.sectors)
    }

    fn erase(&mut self, region: Region, range: &str) -> bool {
        let Some((start, len)) = range.split_once(',') else {
            return false;
        };
        let Some((start, len)) = rsp::number(start).zip(rsp::number(len)) else {
            return false;
        };
        let Some(end) = start.checked_add(len) else {
            return false;
        };
        if len == 0
            || start < region.base
            || end > region.base + region.size
            || start % region.block != 0
            || len % region.block != 0
        {
            return false;
        }
        for addr in (start..end).step_by(region.block as usize) {
            // Repeated erase declarations must not destroy already staged bytes.
            self.sectors
                .entry(addr)
                .or_insert_with(|| vec![0xff; region.block as usize]);
        }
        true
    }

    fn write(&mut self, region: Region, raw: &[u8]) -> bool {
        let Some(data) = raw.strip_prefix(b"vFlashWrite:") else {
            return false;
        };
        let Some(split) = data.iter().position(|&b| b == b':') else {
            return false;
        };
        let (addr, encoded) = data.split_at(split);
        let Some(start) = std::str::from_utf8(addr).ok().and_then(rsp::number) else {
            return false;
        };
        let Some(bytes) = encoded.get(1..).and_then(rsp::unescape) else {
            return false;
        };
        let Some(end) = start.checked_add(bytes.len() as u32) else {
            return false;
        };
        // GDB may emit an empty section. It must not advance the write cursor.
        if bytes.is_empty() {
            return true;
        }
        if !(region.base..region.base + region.size).contains(&start)
            || end > region.base + region.size
            || self
                .last_end
                .get(&region.base)
                .is_some_and(|&last| start < last)
        {
            return false;
        }
        let mut addr = start;
        let mut data = bytes.as_slice();
        while !data.is_empty() {
            let base = addr & !(region.block - 1);
            let Some(sector) = self.sectors.get_mut(&base) else {
                return false;
            };
            let offset = (addr - base) as usize;
            let n = (sector.len() - offset).min(data.len());
            sector[offset..offset + n].copy_from_slice(&data[..n]);
            data = &data[n..];
            addr += n as u32;
        }
        if !bytes.is_empty() {
            self.last_end.insert(region.base, end);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: u32 = 0x8000_0000;
    const SECTOR: u32 = 4096;
    const REGION: Region = Region {
        base: BASE,
        size: 0x100000,
        block: SECTOR,
    };

    #[test]
    fn binary_write_across_two_sectors_and_duplicate_erase() {
        let mut stage = Stage::default();
        assert!(stage.stage(REGION, "vFlashErase:80000000,2000", b""));
        assert!(stage.stage(REGION, "vFlashWrite", b"vFlashWrite:80001fff:"));
        assert!(stage.stage(
            REGION,
            "vFlashWrite",
            b"vFlashWrite:80000ffe:\x00\xff}\x03}\x04}] }\n"
        ));
        assert!(stage.stage(REGION, "vFlashErase:80000000,1000", b""));
        let sectors = stage.finish().unwrap();
        assert_eq!(&sectors[&BASE][4094..], &[0, 0xff]);
        assert_eq!(&sectors[&(BASE + SECTOR)][..6], b"#$} *\xff");
        assert!(!stage.pending());
    }

    #[test]
    fn reject_out_of_range_unaligned_overlap_incomplete_escape_and_unerased_bytes() {
        for (cmd, raw) in [
            ("vFlashErase:80000001,1000", &b""[..]),
            ("vFlashErase:80100000,1000", b""),
            ("vFlashErase:80000000,0", b""),
            ("vFlashErase:fffff000,2000", b""),
            ("vFlashWrite", b"vFlashWrite:80000000:a"),
            ("vFlashWrite", b"vFlashWrite:80000010:}"),
            ("vFlashWrite", b"vFlashWrite:80000fff:ab"),
        ] {
            let mut stage = Stage::default();
            assert!(stage.stage(REGION, "vFlashErase:80000000,1000", b""));
            assert!(stage.stage(REGION, "vFlashWrite", b"vFlashWrite:80000004:abcd"));
            assert!(!stage.stage(REGION, cmd, raw));
            assert!(stage.pending());
            assert!(stage.finish().is_none());
            assert!(!stage.pending());
        }
    }

    #[test]
    fn erase_only_is_a_transaction_and_does_not_replay() {
        let mut stage = Stage::default();
        assert!(stage.stage(REGION, "vFlashErase:80000000,1000", b""));
        assert_eq!(stage.finish().unwrap()[&BASE], vec![0xff; SECTOR as usize]);
        assert!(stage.finish().is_none());
    }

    #[test]
    fn alternate_address_and_erase_geometry_are_not_board_specific() {
        assert!(Region::new(0x7000_0000, 128 << 20, 4096).is_some());
        assert!(Region::new(0xff00_0000, 128 << 20, 4096).is_none());
        let r = Region::new(0x0800_0000, 0x20000, 1024).unwrap();
        let mut stage = Stage::default();
        assert!(stage.stage(r, "vFlashErase:8000000,800", b""));
        assert!(stage.stage(r, "vFlashWrite", b"vFlashWrite:80003ff:abc"));
        let done = stage.finish().unwrap();
        assert_eq!(done[&0x0800_0000][1023], b'a');
        assert_eq!(&done[&0x0800_0400][..3], b"bc\xff");
        assert!(memory_map([r], [(0x2000_0000, 0x8000)].into_iter())
            .contains(r#"name="blocksize">0x400"#));
        assert!(Region::new(0x8000_0000, 0x10000, 0).is_none());
        assert!(Region::new(0xffff_f000, 0x2000, 0x1000).is_none());
    }
}
