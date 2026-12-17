// SPDX-License-Identifier: BSD-3-Clause

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EraseType {
    pub size: u32,
    pub opcode: u8,
}

#[derive(Clone, Debug)]
pub struct Sfdp {
    pub capacity: u32,
    pub page: Option<u32>,
    pub erase_types: Vec<EraseType>,
    pub address_bytes: u8,
    pub program_erase: Option<EraseType>,
}

pub fn read(
    mut read: impl FnMut(u32, usize) -> Result<Vec<u8>, String>,
) -> Result<Option<Sfdp>, String> {
    const BASIC: u16 = 0xff00;
    const SECTOR_MAP: u16 = 0xff81;
    const FOUR_BYTE: u16 = 0xff84;
    let header = read(0, 8)?;
    if !header.starts_with(b"SFDP") {
        return Ok(None);
    }
    let invalid = || "Invalid or unsupported SPI NOR SFDP table".to_owned();
    let count = usize::from(*header.get(6).ok_or_else(invalid)?) + 1;
    if header[5] != 1 || count > 32 {
        return Err(invalid());
    }
    let table = read(8, count * 8)?;
    let id = |h: &[u8]| u16::from_le_bytes([h[0], h[7]]);
    let parameter = |kind| {
        table
            .chunks_exact(8)
            .filter(|h| id(h) == kind && h[2] == 1)
            .max_by_key(|h| (h[1], h[3]))
    };
    let mut words = |h: &[u8], min: u8, max: u8| {
        let address = u32::from_le_bytes([h[4], h[5], h[6], 0]);
        let size = h[3].min(max);
        if size < min || address % 4 != 0 || address + u32::from(size) * 4 > 0x0100_0000 {
            return Err(invalid());
        }
        let bytes = read(address, usize::from(size) * 4)?;
        if bytes.len() != usize::from(size) * 4 {
            return Err(invalid());
        }
        Ok(bytes
            .chunks_exact(4)
            .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
            .collect::<Vec<_>>())
    };
    let bfpt = words(parameter(BASIC).ok_or_else(invalid)?, 9, 11)?;
    let density = bfpt[1];
    let bits = if density & (1 << 31) == 0 {
        u64::from(density) + 1
    } else {
        1_u64
            .checked_shl(density & !(1 << 31))
            .ok_or_else(invalid)?
    };
    let capacity = u32::try_from(bits / 8)
        .ok()
        .filter(|&n| n > 0 && bits % 8 == 0)
        .ok_or_else(invalid)?;
    let page = bfpt.get(10).map(|word| 1_u32 << ((word >> 4) & 0xf));
    let mut erases: Vec<_> = [bfpt[7], bfpt[8]]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect::<Vec<_>>()
        .chunks_exact(2)
        .enumerate()
        .filter_map(|(index, pair)| {
            let size = 1_u32.checked_shl(u32::from(pair[0]))?;
            (pair[0] != 0 && !matches!(pair[1], 0 | 0xff) && capacity % size == 0).then_some((
                index,
                EraseType {
                    size,
                    opcode: pair[1],
                },
            ))
        })
        .collect();
    erases.sort_by_key(|(_, erase)| erase.size);
    let mode = (bfpt[0] >> 17) & 3;
    if mode == 3 {
        return Err(invalid());
    }
    let mut address_bytes = if mode == 0 || (mode == 1 && capacity <= 0x0100_0000) {
        3
    } else {
        4
    };
    let uniform = !table.chunks_exact(8).any(|h| id(h) == SECTOR_MAP);
    // JESD216 before revision A uses the standard 256-byte page.
    let usable = |erase: &EraseType| {
        (256..=262_144).contains(&erase.size) && erase.size % page.unwrap_or(256) == 0
    };
    let mut program_erase = None;
    if uniform {
        if let Some(header) = parameter(FOUR_BYTE) {
            let bait = words(header, 2, 2)?;
            // Bits 0 and 6 advertise 13h READ and 12h PAGE PROGRAM. Erase
            // bits 9–12 and DWORD 2 correspond to the original BFPT slots.
            if bait[0] & 0x41 == 0x41 {
                program_erase = erases.iter().filter(|(_, e)| usable(e)).find_map(|(i, e)| {
                    let opcode = bait[1].to_le_bytes()[*i];
                    (bait[0] & (1 << (9 + i)) != 0 && !matches!(opcode, 0 | 0xff)).then_some(
                        EraseType {
                            size: e.size,
                            opcode,
                        },
                    )
                });
                if program_erase.is_some() {
                    address_bytes = 4;
                }
            }
        }
        // A dual-width part can already be in 4-byte mode. Opcode-only
        // programming uses the dedicated commands above in that case.
        if program_erase.is_none() && mode == 0 && capacity <= 0x0100_0000 {
            program_erase = erases.iter().map(|(_, e)| *e).find(usable);
        }
    }
    Ok(Some(Sfdp {
        capacity,
        page,
        address_bytes,
        program_erase,
        erase_types: erases.into_iter().map(|(_, erase)| erase).collect(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_uniform_geometry_and_rejects_unhandled_sector_maps() {
        let mut bytes = vec![0u8; 80];
        bytes[..16].copy_from_slice(b"SFDP\x06\x01\x00\xff\x00\x06\x01\x0b\x20\x00\x00\xff");
        bytes[36..40].copy_from_slice(&0x7f_ffffu32.to_le_bytes());
        bytes[60..64].copy_from_slice(&[12, 0x20, 16, 0xd8]);
        bytes[72] = 0x80;
        let read_fixture = |data: &[u8]| {
            read(|start, count| {
                data.get(start as usize..start as usize + count)
                    .map(<[u8]>::to_vec)
                    .ok_or_else(|| "out of fixture".to_owned())
            })
            .unwrap()
            .unwrap()
        };
        let basic = read_fixture(&bytes);
        assert_eq!(basic.capacity, 1_048_576);
        assert_eq!(basic.page, Some(256));
        assert_eq!(
            basic.program_erase,
            Some(EraseType {
                size: 4096,
                opcode: 0x20
            })
        );
        assert_eq!(basic.address_bytes, 3);
        bytes[6] = 1;
        bytes[16..24].copy_from_slice(&[0x81, 0, 1, 1, 0x4c, 0, 0, 0xff]);
        assert_eq!(read_fixture(&bytes).program_erase, None);
    }

    #[test]
    fn four_byte_programming_uses_advertised_erase_type_slot() {
        let mut bytes = [0u8; 88];
        bytes[..24].copy_from_slice(
            b"SFDP\x06\x01\x01\xff\x00\x06\x01\x0b\x20\x00\x00\xff\x84\x00\x01\x02\x50\x00\x00\xff",
        );
        bytes[32..36].copy_from_slice(&(1u32 << 17).to_le_bytes());
        bytes[36..40].copy_from_slice(&0x0fff_ffffu32.to_le_bytes());
        bytes[60..64].copy_from_slice(&[16, 0xd8, 12, 0x20]);
        bytes[72] = 0x80;
        bytes[80..84].copy_from_slice(&(0x41u32 | (1 << 10)).to_le_bytes());
        bytes[84..88].copy_from_slice(&[0xff, 0x21, 0xff, 0xff]);
        let result = read(|start, len| Ok(bytes[start as usize..start as usize + len].to_vec()))
            .unwrap()
            .unwrap();
        assert_eq!(result.capacity, 32 * 1024 * 1024);
        assert_eq!(result.address_bytes, 4);
        assert_eq!(
            result.program_erase,
            Some(EraseType {
                size: 4096,
                opcode: 0x21
            })
        );
    }
}
