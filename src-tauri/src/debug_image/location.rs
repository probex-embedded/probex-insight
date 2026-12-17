// SPDX-License-Identifier: BSD-3-Clause
//! DWARF scalar locations. Evaluation can only see this frame's stop evidence.
use super::{g, LittleEndian, R};
use serde_json::Value;

#[derive(Default)]
pub(super) enum Storage {
    #[default]
    Missing,
    Direct(Value),
    Entry(g::Register),
    Constant(u64),
    Block(u64, usize),
    Expression {
        bytes: Box<[u8]>,
        encoding: g::Encoding,
        cfa_base: bool,
    },
}

pub(super) struct Snapshot<'a> {
    pub entry: Option<super::entry::Evidence<'a>>,
    pub regs: &'a [Option<u32>; 32],
    pub cfa: Option<u32>,
    pub base: u32,
    pub stack: &'a [u8],
}

fn little(bytes: &[u8]) -> Option<u64> {
    let mut raw = [0; 8];
    raw.get_mut(..bytes.len())?.copy_from_slice(bytes);
    Some(u64::from_le_bytes(raw))
}

impl Storage {
    pub fn constant(attr: g::AttributeValue<R>) -> Self {
        if let g::AttributeValue::Block(b) = attr {
            let bytes = b.slice();
            return little(bytes).map_or(Self::Missing, |bits| Self::Block(bits, bytes.len()));
        }
        attr.udata_value()
            .or_else(|| attr.sdata_value().map(|v| v as u64))
            .map_or(Self::Missing, Self::Constant)
    }

    pub fn expression(expr: g::Expression<R>, encoding: g::Encoding, cfa_base: bool) -> Self {
        let bytes = expr.0.slice();
        if bytes.is_empty() || bytes.len() > 512 || encoding.address_size != 4 {
            return Self::Missing;
        }
        Self::Expression {
            bytes: bytes.into(),
            encoding,
            cfa_base,
        }
    }
}

impl Snapshot<'_> {
    fn memory(&self, address: u64, size: usize) -> Option<u64> {
        let start = u32::try_from(address).ok()?.checked_sub(self.base)? as usize;
        little(self.stack.get(start..)?.get(..size)?)
    }

    // Resolve storage without reading any object bytes on the stop path.
    pub fn object_address(&self, storage: &Value, size: usize) -> Option<u32> {
        let address = if let Some(addr) = storage["address"].as_u64() {
            u32::try_from(addr).ok()?
        } else {
            let (base, offset) = if let Some(r) = storage["baseRegIndex"].as_u64() {
                (
                    self.regs.get(usize::try_from(r).ok()?).copied().flatten()?,
                    storage["baseRegOffset"].as_i64()?,
                )
            } else {
                (self.cfa?, storage["frameOffset"].as_i64()?)
            };
            u32::try_from(i64::from(base).checked_add(offset)?).ok()?
        };
        address.checked_add(u32::try_from(size.checked_sub(1)?).ok()?)?;
        Some(address)
    }

    pub fn direct(
        &self,
        storage: &Value,
        size: usize,
        arm: bool,
    ) -> Option<(u64, String, Option<u32>)> {
        let register = |r: u64| self.regs.get(r as usize).copied().flatten();
        let label = |r| format!("{}{r}", if arm { "R" } else { "x" });
        if let Some(r) = storage["registerIndex"].as_u64() {
            if size > 4 {
                return None;
            }
            return Some((u64::from(register(r)?), label(r), None));
        }
        let (start, offset, location) = if let Some(r) = storage["baseRegIndex"].as_u64() {
            (register(r)?, storage["baseRegOffset"].as_i64()?, label(r))
        } else {
            (
                self.cfa?,
                storage["frameOffset"].as_i64()?,
                "CFA".to_owned(),
            )
        };
        let addr = u32::try_from(i64::from(start).checked_add(offset)?).ok()?;
        Some((
            self.memory(addr.into(), size)?,
            format!("{location}{offset:+} @ 0x{addr:08x}"),
            Some(addr),
        ))
    }

    pub fn computed(&self, location: &Storage, size: usize) -> Option<(u64, &'static str)> {
        use g::EvaluationResult as E;
        let width = match size {
            1 | 2 | 4 | 8 => size as u64 * 8,
            _ => return None,
        };
        let mask = |n: u64| u64::MAX >> (64 - n);
        let (bytes, encoding, cfa_base) = match location {
            Storage::Entry(reg) if size <= 4 => {
                return Some((u64::from(self.entry?.value(*reg)?) & mask(width), "entry"))
            }
            Storage::Block(n, count) if *count == size => return Some((*n, "constant")),
            Storage::Constant(n) => return Some((n & mask(width), "constant")),
            Storage::Expression {
                bytes,
                encoding,
                cfa_base,
            } => (bytes, *encoding, *cfa_base),
            _ => return None,
        };
        let reg = |r: g::Register| {
            self.regs
                .get(r.0 as usize)
                .copied()
                .flatten()
                .map(u64::from)
        };
        let mut used_entry = false;
        let mut eval = g::Expression(R::new(bytes, LittleEndian)).evaluation(encoding);
        eval.set_max_iterations(128);
        let mut state = eval.evaluate().ok()?;
        loop {
            state = match state {
                E::Complete => break,
                E::RequiresEntryValue(expr) => {
                    let reg = super::entry::register(expr, encoding)?;
                    used_entry = true;
                    eval.resume_with_entry_value(g::Value::Generic(self.entry?.value(reg)?.into()))
                }
                E::RequiresRegister {
                    register,
                    base_type: g::UnitOffset(0),
                } => eval.resume_with_register(g::Value::Generic(reg(register)?)),
                E::RequiresMemory {
                    address,
                    size,
                    space: None,
                    base_type: g::UnitOffset(0),
                } if (1..=4).contains(&size) => {
                    eval.resume_with_memory(g::Value::Generic(self.memory(address, size as usize)?))
                }
                E::RequiresCallFrameCfa => eval.resume_with_call_frame_cfa(self.cfa?.into()),
                E::RequiresFrameBase if cfa_base => eval.resume_with_frame_base(self.cfa?.into()),
                E::RequiresRelocatedAddress(address) => eval.resume_with_relocated_address(address),
                _ => return None,
            }
            .ok()?;
        }
        // Little-endian RV32: pieces are in object order. An absent piece is
        // not zero padding. Only publish a completely reconstructed scalar.
        let pieces = eval.result();
        let split = pieces.len() > 1 || pieces.first()?.size_in_bits.is_some();
        let mut bits = 0;
        let mut filled = 0;
        for piece in pieces {
            let n = piece.size_in_bits.unwrap_or(width);
            let offset = piece.bit_offset.unwrap_or(0);
            if n == 0 || n > width - filled {
                return None;
            }
            let end = offset.checked_add(n)?;
            let value = match piece.location {
                g::Location::Register { register } if end <= 32 => reg(register)?,
                g::Location::Value { value } if end <= 32 => value.to_u64(u32::MAX.into()).ok()?,
                g::Location::Address { address } if end <= 64 => {
                    self.memory(address, end.div_ceil(8) as usize)?
                }
                g::Location::Bytes { value }
                    if end <= 64 && end <= value.slice().len() as u64 * 8 =>
                {
                    little(value.slice())?
                }
                _ => return None,
            };
            bits |= ((value >> offset) & mask(n)) << filled;
            filled += n;
        }
        (filled == width).then_some((
            bits,
            if split {
                "pieces"
            } else if used_entry {
                "entry"
            } else {
                "computed"
            },
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn evaluate(code: &[u8], size: usize) -> Option<(u64, &'static str)> {
        let mut regs = [None; 32];
        regs[10] = Some(0x12345678);
        regs[11] = Some(0x8000);
        let snapshot = Snapshot {
            entry: None,
            regs: &regs,
            cfa: Some(0x8004),
            base: 0x8000,
            stack: &[0xab, 0xcd, 0xef, 0x01],
        };
        let encoding = g::Encoding {
            format: g::Format::Dwarf32,
            version: 4,
            address_size: 4,
        };
        snapshot.computed(
            &Storage::expression(g::Expression(R::new(code, LittleEndian)), encoding, true),
            size,
        )
    }

    #[test]
    fn objects_require_a_complete_address_range_but_no_sampled_bytes() {
        use serde_json::json;
        let mut regs = [None; 32];
        regs[8] = Some(0x8000);
        let stop = Snapshot {
            regs: &regs,
            cfa: Some(0x8020),
            base: 0,
            stack: &[],
            entry: None,
        };
        let address = |value, size| stop.object_address(&value, size);
        assert_eq!(address(json!({"frameOffset":-16}), 16), Some(0x8010));
        assert_eq!(
            address(json!({"baseRegIndex":8,"baseRegOffset":8}), 12),
            Some(0x8008)
        );
        assert_eq!(
            address(json!({"baseRegIndex":9,"baseRegOffset":8}), 12),
            None
        );
        assert_eq!(address(json!({"registerIndex":8}), 4), None);
        assert_eq!(
            address(json!({"address":0xfffffffcu32}), 4),
            Some(0xffff_fffc)
        );
        assert_eq!(address(json!({"address":0xfffffffcu32}), 5), None);
        assert_eq!(address(json!({"frameOffset":-65536}), 16), None);
        assert_eq!(address(json!({"frameOffset":0}), 0), None);
    }

    #[test]
    fn constants_preserve_width_and_block_bytes_must_match() {
        let snapshot = Snapshot {
            entry: None,
            regs: &[None; 32],
            cfa: None,
            base: 0,
            stack: &[],
        };
        let negative = Storage::constant(g::AttributeValue::Sdata(-13));
        assert_eq!(snapshot.computed(&negative, 1), Some((243, "constant")));
        let bytes = 1.25f64.to_le_bytes();
        let block = Storage::constant(g::AttributeValue::Block(R::new(&bytes, LittleEndian)));
        assert_eq!(
            snapshot.computed(&block, 8),
            Some((1.25f64.to_bits(), "constant"))
        );
        assert_eq!(snapshot.computed(&block, 4), None);
        let short = Storage::constant(g::AttributeValue::Block(R::new(&bytes[..1], LittleEndian)));
        assert_eq!(snapshot.computed(&short, 4), None);
    }

    #[test]
    fn register_and_stack_pieces_require_complete_coverage() {
        // reg10, piece 2, fbreg -4, piece 2
        let split = [0x5a, 0x93, 2, 0x91, 0x7c, 0x93, 2];
        assert_eq!(evaluate(&split, 4), Some((0xcdab5678, "pieces")));
        assert_eq!(
            evaluate(&[0x5a, 0x93, 4, 0x7b, 0, 0x93, 4], 8),
            Some((0x01efcdab12345678, "pieces"))
        );
        assert_eq!(
            evaluate(&[0x5a, 0x9d, 8, 8, 0x5a, 0x9d, 8, 0], 2),
            Some((0x7856, "pieces"))
        );
        for bad in [
            &split[..3],
            &[0x93, 4],
            &[0x5c, 0x93, 4],
            &[0x5a, 0x93, 5],
            &[0x7b, 1, 0x93, 4],
            &[0x5a, 0x9d, 32, 1],
            &[0x5a, 0x93, 0],
        ] {
            assert_eq!(evaluate(bad, 4), None);
        }
    }

    #[test]
    fn stack_values_are_not_addresses_and_dereferences_stay_in_snapshot() {
        assert_eq!(
            evaluate(&[0x7a, 9, 0x9f], 4),
            Some((0x12345681, "computed"))
        );
        assert_eq!(
            evaluate(&[0x7b, 0, 0x06, 0x9f], 4),
            Some((0x01efcdab, "computed"))
        );
        assert_eq!(
            evaluate(&[0x9e, 2, 0xab, 0xcd], 2),
            Some((0xcdab, "computed"))
        );
        assert_eq!(evaluate(&[0x7a, 9, 0x06, 0x9f], 4), None);
        assert_eq!(evaluate(&[0x2f, 0xfd, 0xff], 4), None); // backward skip
        assert_eq!(evaluate(&[0x5a, 0x93, 4], 8), None);
    }
}
