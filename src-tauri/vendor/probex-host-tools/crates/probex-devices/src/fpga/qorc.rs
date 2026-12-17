// SPDX-License-Identifier: BSD-3-Clause

pub const APP_OFFSET: u32 = 0x4_0000;
pub const APP_CAPACITY: usize = 0x20000;
pub const METADATA_OFFSET: u32 = 0x11000;
pub const METADATA_BYTES: usize = 12;

pub fn validate(image: &[u8]) -> Result<(), String> {
    let (header, contents) = image
        .split_at_checked(32)
        .ok_or("Truncated QORC FPGA header")?;
    let bitstream = word(header, 4) as usize;
    let memory = word(header, 12) as usize;
    let iomux = word(header, 20) as usize;
    if word(header, 0) != 1
        || image.len() > APP_CAPACITY
        || bitstream == 0
        || !bitstream.is_multiple_of(4)
        || !memory.is_multiple_of(4)
        || !iomux.is_multiple_of(8)
        || bitstream as u64 + memory as u64 + iomux as u64 != contents.len() as u64
    {
        return Err("Invalid QORC app FPGA v1 header or section lengths".into());
    }

    let (mut ram, pads) = contents[bitstream..].split_at(memory);
    while !ram.is_empty() {
        let (block, data) = ram
            .split_at_checked(8)
            .ok_or("Truncated QORC RAM block header")?;
        let address = word(block, 0);
        let words = word(block, 4);
        if !(0x4001_8000..0x4001_c000).contains(&address)
            || !address.is_multiple_of(4096)
            || !(1..=1024).contains(&words)
        {
            return Err("QORC RAM initializer is outside the FPGA RAM banks".into());
        }
        ram = data
            .get((words * 4) as usize..)
            .ok_or("Truncated QORC RAM initializer")?;
    }
    for pair in pads.chunks_exact(8) {
        let address = word(pair, 0);
        if !(0x4000_4c00..0x4000_5000).contains(&address) || !address.is_multiple_of(4) {
            return Err("QORC pad initializer is outside the EOS S3 I/O mux".into());
        }
    }
    Ok(())
}

pub fn metadata(image: &[u8]) -> Result<[u8; METADATA_BYTES], String> {
    // QORC v2.1 bootloader uses CRC-32/MPEG-2 over the complete container.
    let mut crc = u32::MAX;
    for &byte in image {
        crc ^= u32::from(byte) << 24;
        for _ in 0..8 {
            let polynomial = if crc & 0x8000_0000 != 0 {
                0x04c1_1db7
            } else {
                0
            };
            crc = (crc << 1) ^ polynomial;
        }
    }
    if crc == u32::MAX {
        return Err("QORC uses this CRC value to mark an erased image".into());
    }
    let mut record = [0; METADATA_BYTES];
    record[..4].copy_from_slice(&crc.to_le_bytes());
    record[4..8].copy_from_slice(&(image.len() as u32).to_le_bytes());
    record[8..].copy_from_slice(&[0x03, 0x03, 0x02, 0xff]); // Active, FPGA, application.
    Ok(record)
}

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}
