// SPDX-License-Identifier: BSD-3-Clause

use std::collections::BTreeMap;

const PAGE_BYTES: usize = 256;
const PRG_ERASE_BYTES: usize = 64 * 1024;

// The Supra Flash PRG encodes SPI bytes as JTAG scan bits. Match its
// programming and full readback data before writing to the real NOR.
pub(super) fn flash_image(part: &str, source: &[u8], capacity: usize) -> Result<Vec<u8>, String> {
    let id = match part {
        "AG10KL144" => "01000001",
        "AG10KL144H" => "01000011",
        _ => return Err(format!("Unsupported MegaPill FPGA {part}")),
    };
    let source = std::str::from_utf8(source).map_err(|_| "Supra Flash PRG must be text")?;
    let source = source.replace("\\\r\n", " ").replace("\\\n", " ");
    let mut instruction = 0;
    let mut identified = false;
    let mut closed = false;
    let mut programs = BTreeMap::new();
    let mut checks = BTreeMap::new();
    let mut erases = Vec::new();
    let mut fields = Vec::with_capacity(9);
    for (index, line) in source.lines().enumerate() {
        fields.clear();
        fields.extend(line.split_ascii_whitespace());
        let invalid = || {
            format!(
                "Unsupported Supra Flash PRG statement on line {}",
                index + 1
            )
        };
        if fields.is_empty() {
            continue;
        }
        if closed {
            return Err(invalid());
        }
        match fields.as_slice() {
            ["set", "sh_continue_on_error", "false"]
            | ["usb_connect"]
            | ["if", "{", "!", "[jtag_device_id]", "}", "{"]
            | ["exit"]
            | ["}"] => {}
            ["usb_close"] => closed = true,
            ["runtest", "-tck", count] if count.parse::<u32>().is_ok() => {}
            ["sir", "10", "-tdi", value] => {
                instruction = u16::from_str_radix(value, 16).map_err(|_| invalid())?;
                if !matches!(
                    instruction,
                    0x006 | 0x3e3 | 0x3f7 | 0x3f8..=0x3fa | 0x3fc | 0x3fd
                ) {
                    return Err(invalid());
                }
            }
            ["sdr", "32", "-tdi", "00000000", "-tdo", actual, "-mask", mask]
                if instruction == 0x006 =>
            {
                if identified || *actual != id || !mask.eq_ignore_ascii_case("ffffffff") {
                    return Err(format!("Supra PRG FPGA ID does not match {part}"));
                }
                identified = true;
            }
            ["sdr", "8", "-tdi", "00" | "f0"] if instruction == 0x3fc => {}
            ["sdr", "40", "-tdi", "00000000a0", "-tdo", "0000000000", "-mask", "8000000000", "-wait"]
                if identified && instruction == 0x3fd => {}
            ["sdr", bits, "-tdi", tdi, rest @ ..]
                if identified && matches!(instruction, 0x3fa | 0x3fd) =>
            {
                let bits = bits.parse::<usize>().map_err(|_| invalid())?;
                let size = bits / 8;
                if !bits.is_multiple_of(8) || !(4..=4 + PAGE_BYTES).contains(&size) {
                    return Err(invalid());
                }
                let tx = spi_bytes(tdi, size).ok_or_else(invalid)?;
                let address = u32::from_be_bytes([0, tx[1], tx[2], tx[3]]) as usize;
                let count = size - 4;
                if address >= capacity || count > capacity - address {
                    return Err("Supra Flash PRG exceeds the selected NOR capacity".into());
                }
                match (instruction, tx[0], rest) {
                    (0x3fa, 0xd8, []) if count == 0 && address.is_multiple_of(PRG_ERASE_BYTES) => {
                        erases.push(address);
                    }
                    (0x3fa, 0x02, ["-tdo", "0", "-mask", "0"])
                        if count > 0 && address.is_multiple_of(PAGE_BYTES) =>
                    {
                        if programs.insert(address, tx[4..].to_vec()).is_some() {
                            return Err("Supra Flash PRG programs a page twice".into());
                        }
                    }
                    (0x3fd, 0x03, ["-tdo", tdo, "-mask", mask])
                        if count > 0
                            && address.is_multiple_of(PAGE_BYTES)
                            && tx[4..].iter().all(|&byte| byte == 0) =>
                    {
                        let mask = spi_bytes(mask, size).ok_or_else(invalid)?;
                        if mask[..4] != [0; 4] || mask[4..].iter().any(|&byte| byte != 0xff) {
                            return Err("Supra Flash PRG must verify every programmed byte".into());
                        }
                        let data = spi_bytes(tdo, size).ok_or_else(invalid)?;
                        if checks.insert(address, data[4..].to_vec()).is_some() {
                            return Err("Supra Flash PRG verifies a page twice".into());
                        }
                    }
                    _ => return Err(invalid()),
                }
            }
            _ => return Err(invalid()),
        }
    }
    if !closed || instruction != 0x3f7 || programs.is_empty() || programs != checks {
        return Err(
            "Supra Flash PRG has incomplete or mismatched programming and verification data".into(),
        );
    }

    let mut image = Vec::new();
    for (address, page) in programs {
        if address != image.len() {
            return Err("Supra Flash PRG must describe a contiguous image at address zero".into());
        }
        image.extend(page);
    }
    erases.sort_unstable();
    if erases
        .into_iter()
        .ne((0..image.len()).step_by(PRG_ERASE_BYTES))
    {
        return Err("Supra Flash PRG erase blocks do not match its image range".into());
    }
    Ok(image)
}

fn spi_bytes(hex: &str, size: usize) -> Option<Vec<u8>> {
    if hex.is_empty() || hex.len() > size * 2 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = vec![0; size];
    for (out, pair) in bytes.iter_mut().zip(hex.as_bytes().rchunks(2)) {
        let value = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
        *out = value.reverse_bits();
    }
    Some(bytes)
}
