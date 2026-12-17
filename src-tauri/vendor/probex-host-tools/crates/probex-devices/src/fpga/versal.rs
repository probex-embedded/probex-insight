// SPDX-License-Identifier: BSD-3-Clause

use std::path::Path;

use serde::Deserialize;

use super::{read_file, NorLane};

const BOOT_HEADER_BYTES: usize = 0xf80;
const META_HEADER_BYTES: usize = 0x80;
const IMAGE_HEADER_BYTES: usize = 0x40;
const PARTITION_HEADER_BYTES: usize = 0x80;
const IDCODE_MASK: u32 = 0x0fff_ffff;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NorLocation {
    Xebm01,
    Onboard,
}

#[derive(Deserialize)]
pub struct QspiProfile {
    idcode: u32,
    pub location: NorLocation,
}

impl QspiProfile {
    pub fn qspi_lane(
        &self,
        path: &Path,
        lane: NorLane,
        chip_capacity: u32,
    ) -> Result<Vec<u8>, String> {
        if !path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdi") || ext.eq_ignore_ascii_case("bin"))
        {
            return Err("Select a complete .pdi or BOOT.BIN for the selected Versal board".into());
        }
        let bytes = read_file(path, chip_capacity as usize * 2)?;
        validate_pdi(&bytes, self.idcode)?;
        let offset = usize::from(lane == NorLane::Secondary);
        // Versal GQSPI parallel mode stores alternating bytes in QSPI0/QSPI1.
        // Bootgen's parallel BIN export uses the same byte ordering.
        Ok(bytes.into_iter().skip(offset).step_by(2).collect())
    }
}

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn byte_offset(header: &[u8], offset: usize) -> Result<usize, String> {
    (word(header, offset) as usize)
        .checked_mul(4)
        .ok_or_else(|| "Versal PDI offset overflow".into())
}

fn checked_slice(bytes: &[u8], start: usize, size: usize) -> Result<&[u8], String> {
    start
        .checked_add(size)
        .and_then(|end| bytes.get(start..end))
        .ok_or_else(|| "Versal PDI section exceeds the image".into())
}

fn checksum_valid(header: &[u8]) -> bool {
    header
        .chunks_exact(4)
        .fold(0u32, |sum, chunk| sum.wrapping_add(word(chunk, 0)))
        == u32::MAX
}

fn validate_pdi(bytes: &[u8], idcode: u32) -> Result<(), String> {
    let boot = bytes
        .get(..BOOT_HEADER_BYTES)
        .ok_or("Incomplete Versal PDI boot header")?;
    if bytes.len() % 4 != 0
        || word(boot, 0x10) != 0xaa99_5566
        || word(boot, 0x14) != 0x584c_4e58
        || !checksum_valid(&boot[0x10..0xf34])
    {
        return Err("Invalid Versal PDI boot header or checksum".into());
    }
    let plm = word(boot, 0x1c) as usize;
    let plm_total = word(boot, 0x30) as usize;
    let pmc_total = word(boot, 0x28) as usize;
    let meta_at = word(boot, 0xc4) as usize;
    let boot_end = plm
        .checked_add(plm_total)
        .and_then(|end| end.checked_add(pmc_total));
    if plm < BOOT_HEADER_BYTES
        || word(boot, 0x2c) == 0
        || word(boot, 0x2c) as usize > plm_total
        || word(boot, 0x24) as usize > pmc_total
        || boot_end.is_none_or(|end| end > meta_at)
    {
        return Err("Invalid Versal PDI PLM and PMC data ranges".into());
    }
    let meta = checked_slice(bytes, meta_at, META_HEADER_BYTES)?;
    if word(meta, 0) != 0x0004_0000 || !checksum_valid(meta) || word(meta, 0x28) != 0x4650_4449 {
        return Err("The image must be a valid full Versal PDI".into());
    }
    let image_idcode = word(meta, 0x18);
    if image_idcode & IDCODE_MASK != idcode & IDCODE_MASK {
        return Err(format!(
            "PDI IDCODE {image_idcode:#010x} does not match the selected FPGA ({idcode:#010x})"
        ));
    }
    if word(meta, 0x40) != 0 {
        return Err(
            "An encrypted Versal meta header cannot be checked for direct QSPI programming".into(),
        );
    }
    let images = word(meta, 4) as usize;
    let partitions = word(meta, 0x0c) as usize;
    let first_image = byte_offset(meta, 8)?;
    let first_partition = byte_offset(meta, 0x10)?;
    let image_table_size = images
        .checked_mul(IMAGE_HEADER_BYTES)
        .ok_or("Versal image table overflow")?;
    let partition_table_size = partitions
        .checked_mul(PARTITION_HEADER_BYTES)
        .ok_or("Versal partition table overflow")?;
    let header_end = first_partition
        .checked_add(partition_table_size)
        .ok_or("Versal partition table overflow")?;
    if images == 0
        || partitions < images
        || first_image < meta_at + META_HEADER_BYTES
        || first_image.checked_add(image_table_size) != Some(first_partition)
    {
        return Err("Invalid Versal image and partition tables".into());
    }
    let image_table = checked_slice(bytes, first_image, image_table_size)?;
    let partition_table = checked_slice(bytes, first_partition, partition_table_size)?;
    let mut claimed = 0;
    for header in image_table.chunks_exact(IMAGE_HEADER_BYTES) {
        let count = word(header, 4) as usize;
        if claimed >= partitions
            || count == 0
            || count > partitions - claimed
            || !checksum_valid(header)
            || byte_offset(header, 0)? != first_partition + claimed * PARTITION_HEADER_BYTES
        {
            return Err("Invalid Versal image header or partition count".into());
        }
        claimed += count;
    }
    if claimed != partitions {
        return Err("Incomplete Versal image table".into());
    }
    for (index, header) in partition_table
        .chunks_exact(PARTITION_HEADER_BYTES)
        .enumerate()
    {
        let start = byte_offset(header, 0x20)?;
        let len = byte_offset(header, 8)?;
        let next = if index + 1 == partitions {
            0
        } else {
            first_partition + (index + 1) * PARTITION_HEADER_BYTES
        };
        if !checksum_valid(header)
            || byte_offset(header, 0x0c)? != next
            || len == 0
            || (index == 0 && (start != plm || start.checked_add(len) != boot_end))
            || (index > 0 && start < header_end)
        {
            return Err("Invalid Versal partition header or data range".into());
        }
        checked_slice(bytes, start, len)?;
    }
    Ok(())
}
