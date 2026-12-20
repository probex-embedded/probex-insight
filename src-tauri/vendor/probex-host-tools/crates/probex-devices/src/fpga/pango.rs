// SPDX-License-Identifier: BSD-3-Clause

use serde::Deserialize;

const HEADER_BYTES: usize = 0x664;
const SYNC_OFFSET: usize = 0x1c0;
const SYNC: u32 = 0x0133_2d94;
const NOP: u32 = 0xa000_0000;
const CONTROL: u32 = 0xa8c0_0001;
const IDR: u32 = 0xa840_0001;

#[derive(Deserialize)]
pub(super) struct Profile {
    header: String,
    #[serde(default)]
    boot_offsets: Vec<usize>,
}

impl Profile {
    pub(super) fn logos2(&self) -> bool {
        self.header.starts_with("Logos2-")
    }

    pub(super) fn sbit<'a>(
        &self,
        image: &'a [u8],
        id: u32,
        slave_spi: bool,
    ) -> Result<&'a [u8], String> {
        self.single(image, id, slave_spi, None)?;
        Ok(&image[HEADER_BYTES..])
    }

    pub(super) fn sfc(&self, image: &[u8], id: u32) -> Result<(), String> {
        let first_end = self.declared_end(image)?;
        if image.len() <= first_end || self.boot_offsets.is_empty() {
            return self.single(image, id, false, Some(0));
        }

        // The PDS multiboot layout places a 4 KiB boot record before each
        // application stream. Confirm the offsets, each stream and erased gaps.
        let mut end = 0;
        for offset in std::iter::once(0).chain(self.boot_offsets.iter().copied()) {
            if offset != 0 {
                let boot = offset
                    .checked_sub(0x1000)
                    .ok_or("Invalid PDS boot offset")?;
                let padding = image.get(end..boot).ok_or("Overlapping PDS boot streams")?;
                let record = image
                    .get(boot..offset)
                    .ok_or("Missing PDS application boot record")?;
                let marker = [SYNC, 0xac40_0001, 0x3fff_ffff, 0xa880_0001, 0x0b];
                if !erased(padding)
                    || !erased(&record[..0x3c])
                    || !erased(&record[0x50..])
                    || words(&record[0x3c..0x50]).ne(marker)
                {
                    return Err("Unexpected PDS application boot record or inter-slot data".into());
                }
            }
            let stream = image.get(offset..).ok_or("Missing PDS boot stream")?;
            let len = self.declared_end(stream)?;
            let fallback = if offset == 0 {
                (self.boot_offsets[0] - 0x1000) as u32
            } else {
                0
            };
            self.single(
                stream.get(..len).ok_or("Truncated PDS boot stream")?,
                id,
                false,
                Some(fallback),
            )?;
            end = offset + len;
        }
        if image.len() != end.next_multiple_of(0x1000) || !erased(&image[end..]) {
            return Err("Unexpected data after the last PDS boot stream".into());
        }
        Ok(())
    }

    fn declared_end(&self, image: &[u8]) -> Result<usize, String> {
        let header = image
            .get(..HEADER_BYTES)
            .ok_or("Truncated PDS image header")?;
        let mut part = self.header.as_bytes().to_vec();
        part.push(0);
        if !header[11..].starts_with(b"PANGO MICROSYSTEMS, INC.\0")
            || !header[..256].windows(part.len()).any(|bytes| bytes == part)
        {
            return Err(format!("Expected a PDS image for {}", self.header));
        }
        let size = u32::from_be_bytes(header[HEADER_BYTES - 4..].try_into().unwrap()) as usize;
        if size % 4 != 0 || !(1024..((1 << 24) - HEADER_BYTES)).contains(&size) {
            return Err("Invalid PDS payload length".into());
        }
        Ok(HEADER_BYTES + size)
    }

    fn single(
        &self,
        image: &[u8],
        id: u32,
        slave_spi: bool,
        fallback: Option<u32>,
    ) -> Result<(), String> {
        let expected_end = self.declared_end(image)?;
        let raw = &image[HEADER_BYTES..];
        if raw.len() < 1024
            || !erased(&raw[..32])
            || raw.len() % 4 != 0
            || image.len() > expected_end
            || (!self.logos2() && image.len() != expected_end)
        {
            return Err("Invalid PDS payload length or preamble".into());
        }
        if words(&raw[SYNC_OFFSET..]).next() != Some(SYNC) {
            return Err("PDS configuration sync word is missing".into());
        }
        let mut have_id = false;
        let mut have_control = false;
        let mut have_boot_read = false;
        let mut crc_reset = false;
        let mut remaining = &raw[SYNC_OFFSET + 4..];
        while remaining.len() >= 8 && remaining.len() > raw.len() - 1024 {
            let packet = words(remaining).next().unwrap();
            remaining = &remaining[4..];
            if packet == NOP {
                continue;
            }
            if packet >> 27 != 0x15 || packet & 0x3f_ffff != 1 {
                break;
            }
            let value = words(remaining).next().unwrap();
            remaining = &remaining[4..];
            if let Some(fallback) = fallback {
                match packet {
                    0xa880_0001 if value == 1 => crc_reset = true,
                    0xab00_0001
                        if !have_boot_read
                            && !crc_reset
                            && (value == 0x0b
                                || (self.logos2() && matches!(value, 0x4000_013b | 0x26b))) =>
                    {
                        have_boot_read = true
                    }
                    0xab00_0001 => return Err("Unsupported PDS boot read configuration".into()),
                    0xabc0_0001 if value != 0 => {
                        return Err("PDS warm-boot image layout is unsupported".into());
                    }
                    0xac00_0001 if value != fallback => {
                        return Err("PDS fallback points outside this board's boot layout".into());
                    }
                    _ => {}
                }
            }
            if packet == IDR {
                if value & 0x0fff_ffff != id & 0x0fff_ffff {
                    return Err(format!(
                        "PDS image IDCODE {value:#010x} differs from {id:#010x}"
                    ));
                }
                have_id = true;
                if !slave_spi {
                    break;
                }
            } else if have_id && packet == CONTROL {
                if value & 0x10 != 0 {
                    return Err("Export the .sbit with Persist Slave SPI Pin disabled".into());
                }
                have_control = true;
                break;
            }
        }
        if !have_id || (slave_spi && !have_control) {
            return Err("PDS image is missing its device ID or configuration control".into());
        }
        if fallback.is_some() && (!have_boot_read || !crc_reset) {
            return Err("PDS boot image is missing its read mode or CRC reset".into());
        }
        if image.len() != expected_end && !compressed_tail(remaining) {
            return Err("Incomplete compressed PDS configuration packet stream".into());
        }
        Ok(())
    }
}

fn erased(bytes: &[u8]) -> bool {
    bytes.iter().all(|&byte| byte == 0xff)
}

fn words(bytes: &[u8]) -> impl Iterator<Item = u32> + '_ {
    bytes
        .chunks_exact(4)
        .map(|word| u32::from_be_bytes(word.try_into().unwrap()))
}

fn compressed_tail(mut data: &[u8]) -> bool {
    let mut previous = 0;
    let mut wrote_cram = false;
    while let Some((header, rest)) = data.split_at_checked(4) {
        let header = u32::from_be_bytes(header.try_into().unwrap());
        let count = match header {
            NOP => 0,
            word if word >> 27 == 0x15 => word & 0x3f_ffff,
            word if word >> 27 == 9 && previous == 0xa940_0000 => {
                let count = word & 0x07ff_ffff;
                wrote_cram |= count > 0;
                count
            }
            _ => return false,
        };
        let Some((body, rest)) = rest.split_at_checked(count as usize * 4) else {
            return false;
        };
        if header == 0xa880_0001 && body == [0, 0, 0, 0x0b] {
            return wrote_cram && rest.len() == 400 && words(rest).all(|word| word == NOP);
        }
        previous = header;
        data = rest;
    }
    false
}
