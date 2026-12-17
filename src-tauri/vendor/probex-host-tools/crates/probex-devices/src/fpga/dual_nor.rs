// SPDX-License-Identifier: BSD-3-Clause

use std::ops::Range;
use std::path::Path;

use super::{read_file, Mode};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DualNor {
    Vcu118,
    Innova2,
}

use serde::Deserialize;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Lane {
    #[default]
    Primary,
    Secondary,
}

pub(crate) struct ImagePair {
    pub images: [Vec<u8>; 2],
    pub address_span: Range<u32>,
    pub range_count: usize,
}

impl Lane {
    pub fn name(self) -> &'static str {
        match self {
            Self::Primary => "Primary",
            Self::Secondary => "Secondary",
        }
    }
}

impl DualNor {
    pub fn mode(self) -> Mode {
        match self {
            Self::Vcu118 => Mode::JtagFlash,
            Self::Innova2 => Mode::SpiFlash,
        }
    }

    pub fn offset(self) -> u32 {
        match self {
            Self::Vcu118 => 0,
            Self::Innova2 => 0x0100_0000,
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Vcu118 => "mcs",
            Self::Innova2 => "bin",
        }
    }

    pub(crate) fn read_pair(self, primary: &Path, secondary: &Path) -> Result<ImagePair, String> {
        let extension = self.extension();
        let load = |path: &Path| {
            if !path
                .extension()
                .and_then(|suffix| suffix.to_str())
                .is_some_and(|suffix| suffix.eq_ignore_ascii_case(extension))
            {
                return Err(format!(
                    "Select a primary and a secondary .{extension} from the same SPI x8 export"
                ));
            }
            let limit = match self {
                Self::Vcu118 => (128 << 20) * 3 + (1 << 20),
                // The user image ends before the Flex image at 0x03000000.
                Self::Innova2 => 0x0300_0000 - self.offset() as usize,
            };
            read_file(path, limit)
        };
        let images = [load(primary)?, load(secondary)?];
        let (same_layout, primary_sync, secondary_sync, address_span, range_count) = match self {
            Self::Vcu118 => {
                let (first, primary_sync) = mcs_layout(&images[0])?;
                let (second, secondary_sync) = mcs_layout(&images[1])?;
                let end = first.last().expect("validated nonempty MCS layout").end;
                (
                    first == second,
                    primary_sync,
                    secondary_sync,
                    0..end,
                    first.len(),
                )
            }
            Self::Innova2 => (
                images[0].len() == images[1].len(),
                has_sync(&images[0]),
                has_sync(&images[1]),
                self.offset()..self.offset() + images[0].len() as u32,
                1,
            ),
        };
        if !same_layout || !primary_sync || secondary_sync || images[1].is_empty() {
            return Err("The SPI x8 pair has mismatched ranges or the primary and secondary images are reversed".into());
        }
        Ok(ImagePair {
            images,
            address_span,
            range_count,
        })
    }
}

fn has_sync(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(512)]
        .windows(4)
        .any(|word| word == [0xaa, 0x99, 0x55, 0x66])
}

fn mcs_layout(bytes: &[u8]) -> Result<(Vec<Range<u32>>, bool), String> {
    use ihex::Record;

    let text = std::str::from_utf8(bytes).map_err(|_| "The MCS is not a text file")?;
    let mut ranges: Vec<Range<u32>> = Vec::new();
    let mut prefix = [0xff; 512];
    let mut base = 0;
    let mut eof = false;
    for record in ihex::Reader::new(text) {
        if eof {
            return Err("Unexpected MCS record after EOF".into());
        }
        match record.map_err(|error| format!("Invalid MCS: {error}"))? {
            Record::Data { offset, value } => {
                let start = base + u32::from(offset);
                let end = start
                    .checked_add(value.len() as u32)
                    .ok_or("MCS address overflow")?;
                if end > 128 << 20 || value.is_empty() {
                    return Err("MCS data is empty or exceeds the 128 MiB NOR address range".into());
                }
                let start_index = start as usize;
                if start_index < prefix.len() {
                    let length = value.len().min(prefix.len() - start_index);
                    prefix[start_index..start_index + length].copy_from_slice(&value[..length]);
                }
                if let Some(last) = ranges.last_mut() {
                    if start < last.end {
                        return Err("MCS ranges must be sorted and must not overlap".into());
                    }
                    if start == last.end {
                        last.end = end;
                        continue;
                    }
                }
                ranges.push(start..end);
            }
            Record::ExtendedLinearAddress(high) => base = u32::from(high) << 16,
            Record::EndOfFile => eof = true,
            _ => return Err("Unsupported MCS record type".into()),
        }
    }
    if !eof || ranges.first().map(|range| range.start) != Some(0) {
        return Err("The MCS must begin at address zero and include EOF".into());
    }
    Ok((ranges, has_sync(&prefix)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ihex::{create_object_file_representation, Record};

    #[test]
    fn vcu118_pair_reports_sparse_nor_ranges_from_mcs_addresses() {
        let dir = tempfile::tempdir().unwrap();
        let write_lane = |name: &str, preamble: [u8; 4]| {
            let path = dir.path().join(name);
            let records = [
                Record::Data {
                    offset: 0,
                    value: preamble.to_vec(),
                },
                Record::ExtendedLinearAddress(1),
                Record::Data {
                    offset: 16,
                    value: vec![0x5a; 8],
                },
                Record::EndOfFile,
            ];
            std::fs::write(&path, create_object_file_representation(&records).unwrap()).unwrap();
            path
        };
        let primary = write_lane("primary.mcs", [0xaa, 0x99, 0x55, 0x66]);
        let secondary = write_lane("secondary.mcs", [0xff; 4]);
        let pair = DualNor::Vcu118.read_pair(&primary, &secondary).unwrap();
        assert_eq!(pair.address_span, 0..0x10018);
        assert_eq!(pair.range_count, 2);
    }
}
