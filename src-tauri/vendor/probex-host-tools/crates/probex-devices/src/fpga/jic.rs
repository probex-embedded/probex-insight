// SPDX-License-Identifier: BSD-3-Clause

use std::ops::Range;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Profile {
    De0Nano,
    De10Nano,
    Cyclone10GxRevB,
    Axe5000,
    Agilex5Premium,
}

pub(super) fn into_image(
    profile: Profile,
    mut file: Vec<u8>,
    capacity: usize,
) -> Result<Vec<u8>, String> {
    let payload = payload_range(profile, &file, capacity)?;
    file.copy_within(payload, 0);
    file.truncate(capacity);
    for byte in &mut file {
        *byte = byte.reverse_bits();
    }
    Ok(file)
}

pub(super) fn payload_range(
    profile: Profile,
    file: &[u8],
    capacity: usize,
) -> Result<Range<usize>, String> {
    let (fpga, flash, size, page_tag, prefix): (&[u8], &[u8], _, _, &[u8]) = match profile {
        Profile::De0Nano => (
            b"EP4CE22\0",
            b"EPCS16\0",
            2 << 20,
            0x1c,
            &[0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0],
        ),
        Profile::De10Nano => (
            b"5CSEBA6\0",
            b"EPCS64\0",
            8 << 20,
            0x1c,
            &[0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 1, 0],
        ),
        Profile::Cyclone10GxRevB => (
            b"10CX220Y\0",
            b"MT25QU01G\0",
            128 << 20,
            0x1c,
            &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40, 1, 0],
        ),
        Profile::Axe5000 => (
            b"A5EC008BM16A\0",
            b"QSPI256\0",
            32 << 20,
            0x42,
            &[0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0x10, 0, 0],
        ),
        Profile::Agilex5Premium => (
            b"A5ED065BB32AR0\0",
            b"MT25QU02G\0",
            256 << 20,
            0x1c,
            &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0x80, 1, 0],
        ),
    };
    if capacity != size {
        return Err("Quartus JIC profile does not match the board NOR capacity".into());
    }
    let invalid = "Invalid Quartus JIC container";
    let mut data = file.strip_prefix(b"JIC\0\0\0\0\0").ok_or(invalid)?;
    let count = take_u32(&mut data).ok_or(invalid)?;
    // A record has a 16-bit tag, a 32-bit length and its payload.
    if count < 4 || count as usize > data.len() / 6 {
        return Err(invalid.into());
    }

    let mut device = None;
    let mut memory = None;
    let mut page = None;
    for index in 0..count {
        let tag = u16::from_le_bytes(take(&mut data, 2).ok_or(invalid)?.try_into().unwrap());
        let len = take_u32(&mut data).ok_or(invalid)? as usize;
        // The AXE5000's 0x42 record excludes its first four bytes from the length.
        let len = len
            .checked_add(if tag == 0x42 { 4 } else { 0 })
            .ok_or(invalid)?;
        let offset = file.len() - data.len();
        let record = take(&mut data, len).ok_or(invalid)?;
        match tag {
            0x02 if device.is_none() => device = Some(record),
            0x1b if memory.is_none() => memory = Some(record),
            tag if tag == page_tag && page.is_none() => {
                if len != capacity + prefix.len() || !record.starts_with(prefix) {
                    return Err("Quartus JIC must contain the full address-zero NOR image".into());
                }
                page = Some(offset + prefix.len()..offset + len);
            }
            0x01 | 0x03 | 0x1a | 0x1e => (),
            0x08 if index == count - 1 && len == 2 && data.is_empty() => {
                let checksum = u16::from_le_bytes(record.try_into().unwrap());
                if crc(&file[..file.len() - 2]) != checksum {
                    return Err("Invalid Quartus JIC checksum".into());
                }
            }
            _ => return Err(invalid.into()),
        }
        if index == count - 1 && tag != 0x08 {
            return Err(invalid.into());
        }
    }
    if device != Some(fpga) || memory != Some(flash) {
        return Err("Quartus JIC FPGA or configuration NOR differs from the selected board".into());
    }
    page.ok_or_else(|| "Quartus JIC has no complete Flash image record".into())
}

fn take<'a>(data: &mut &'a [u8], len: usize) -> Option<&'a [u8]> {
    let (prefix, rest) = data.split_at_checked(len)?;
    *data = rest;
    Some(prefix)
}

fn take_u32(data: &mut &[u8]) -> Option<u32> {
    Some(u32::from_le_bytes(take(data, 4)?.try_into().unwrap()))
}

fn crc(data: &[u8]) -> u16 {
    // Quartus uses the reflected CRC-16/IBM-SDLC polynomial.
    const TABLE: [u16; 256] = {
        let mut table = [0; 256];
        let mut byte = 0;
        while byte < table.len() {
            let mut value = byte as u16;
            let mut bit = 0;
            while bit < 8 {
                value = (value >> 1) ^ (0x8408 * (value & 1));
                bit += 1;
            }
            table[byte] = value;
            byte += 1;
        }
        table
    };
    !data.iter().fold(0xffff, |crc, &byte| {
        let index = usize::from(crc as u8 ^ byte);
        (crc >> 8) ^ TABLE[index]
    })
}
