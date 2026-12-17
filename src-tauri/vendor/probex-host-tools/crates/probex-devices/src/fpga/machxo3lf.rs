// SPDX-License-Identifier: BSD-3-Clause

use std::fmt::Write as _;

const CFG_PAGES: usize = 9211;
const EXPORT_PAGES: usize = 11260;
const PAGE_BYTES: usize = 16;
pub(super) const MAX_HEX_BYTES: usize = (EXPORT_PAGES + 1) * (PAGE_BYTES * 2 + 2);

/// Diamond Deployment Tool's JEDEC-to-Hex output for the 6900C Starter Kit.
/// The exported raw image contains CFG followed by zero-filled unused rows.
pub(super) fn configuration_jedec(image: &[u8], part: &str) -> Result<(Vec<u8>, usize), String> {
    let text = std::str::from_utf8(image).map_err(|_| "Select a Diamond ASCII Raw Hex image")?;
    let mut pages = 0;
    let mut cfg = Vec::with_capacity(CFG_PAGES * PAGE_BYTES);
    // Deployment Tool separates the configuration and padding with a blank line.
    for line in text.lines().filter(|line| !line.is_empty()) {
        let row = line.as_bytes();
        if row.len() != PAGE_BYTES * 2 || !row.iter().all(u8::is_ascii_hexdigit) {
            return Err("Diamond ASCII Raw Hex needs 32 hex digits per page".into());
        }
        if pages < CFG_PAGES {
            for hex in line.as_bytes().chunks_exact(2) {
                let byte = u8::from_str_radix(std::str::from_utf8(hex).unwrap(), 16).unwrap();
                cfg.push(byte);
            }
        } else if row.iter().any(|&digit| digit != b'0') {
            return Err("Use a Diamond JEDEC to program data outside the CFG region".into());
        }
        pages += 1;
    }
    if !matches!(pages, CFG_PAGES | EXPORT_PAGES) {
        return Err(format!(
            "LCMXO3LF-6900C Raw Hex needs {CFG_PAGES} CFG pages or the full padded export"
        ));
    }
    let start = cfg.iter().take_while(|&&byte| byte == 0xff).count();
    if !(2..=16).contains(&start) || !cfg[start..].starts_with(&[0xbd, 0xb3]) {
        return Err("Diamond ASCII Raw Hex is missing the MachXO3LF configuration preamble".into());
    }

    // Raw Hex rows are sent MSB first by sysCONFIG SPI/I2C. Emit that same
    // fuse sequence in JEDEC. Its checksum packs the first fuse into bit zero.
    let mut jed = String::with_capacity(CFG_PAGES * (PAGE_BYTES * 8 + 1) + 192);
    write!(
        jed,
        "\x02*\nNOTE DEVICE NAME: {part}*\nQF{}*\nF0*\nNOTE CONFIG DATA*\nL0000000\n",
        cfg.len() * 8
    )
    .unwrap();
    let mut checksum = 0u16;
    for page in cfg.chunks_exact(PAGE_BYTES) {
        for &byte in page {
            write!(jed, "{byte:08b}").unwrap();
            checksum = checksum.wrapping_add(u16::from(byte.reverse_bits()));
        }
        jed.push('\n');
    }
    write!(jed, "*\nC{checksum:04X}*\n\x030000\n").unwrap();
    Ok((jed.into_bytes(), cfg.len()))
}
