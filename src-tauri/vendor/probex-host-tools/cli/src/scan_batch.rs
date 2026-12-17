// SPDX-License-Identifier: BSD-3-Clause
//! Concatenate user-supplied vectors without inserting TAP transitions.
use crate::commands::{session, Target};
use crate::exit::Failure;
use crate::session::Session;
use std::time::Instant;

// Fits a single EXECUTE on a probe negotiating the full V2 payload.
const MAX_BITS: usize = 32_704;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Batch {
    lengths: Vec<usize>,
    bits: usize,
    tms: Vec<u8>,
    tdi: Vec<u8>,
}

fn append(dst: &mut Vec<u8>, start: usize, n: usize, text: &str) -> Result<(), Failure> {
    let digits = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .unwrap_or(text);
    if digits.is_empty() || digits.len() > MAX_BITS.div_ceil(4) || !digits.is_ascii() {
        return Err(Failure::usage("expected a hex scan vector"));
    }
    dst.resize((start + n).div_ceil(8), 0);
    for (i, digit) in digits.chars().rev().enumerate() {
        let v = digit
            .to_digit(16)
            .ok_or_else(|| Failure::usage("invalid hex scan vector"))? as u8;
        for j in 0..4 {
            if (v >> j) & 1 != 0 {
                let offset = i * 4 + j;
                if offset >= n {
                    return Err(Failure::usage("scan vector exceeds its cycle count"));
                }
                let bit = start + offset;
                dst[bit / 8] |= 1 << (bit % 8);
            }
        }
    }
    Ok(())
}

impl Batch {
    pub(crate) fn parse(args: &[String]) -> Result<Self, Failure> {
        if args.is_empty() {
            return Err(Failure::usage("expected BITS:TMS:TDI"));
        }
        let mut batch = Self {
            lengths: vec![],
            bits: 0,
            tms: vec![],
            tdi: vec![],
        };
        for arg in args {
            let mut fields = arg.split(':');
            let n = fields
                .next()
                .and_then(|s| s.parse::<usize>().ok())
                .filter(|n| (1..=MAX_BITS - batch.bits).contains(n))
                .ok_or_else(|| {
                    Failure::usage("expected positive lengths totalling at most 32704 bits")
                })?;
            let (Some(tms), Some(tdi), None) = (fields.next(), fields.next(), fields.next()) else {
                return Err(Failure::usage("expected BITS:TMS:TDI"));
            };
            append(&mut batch.tms, batch.bits, n, tms)?;
            append(&mut batch.tdi, batch.bits, n, tdi)?;
            batch.lengths.push(n);
            batch.bits += n;
        }
        Ok(batch)
    }

    fn split(lengths: &[usize], tdo: &[u8]) -> Result<Vec<String>, Failure> {
        if tdo.len() != lengths.iter().sum::<usize>().div_ceil(8) {
            return Err(Failure::from(probex_proto::ClientError::InvalidResponse));
        }
        let mut start = 0;
        let mut values = Vec::with_capacity(lengths.len());
        for &n in lengths {
            let mut digits = vec![0u8; n.div_ceil(4)];
            for i in 0..n {
                let bit = start + i;
                digits[i / 4] |= ((tdo[bit / 8] >> (bit % 8)) & 1) << (i % 4);
            }
            values.push(
                digits
                    .into_iter()
                    .rev()
                    .map(|v| b"0123456789abcdef"[v as usize] as char)
                    .collect(),
            );
            start += n;
        }
        Ok(values)
    }

    pub(crate) fn run(self, target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
        let session = session(held, target, true)?;
        let (client, id) = session.runtime();
        let start = Instant::now();
        let tdo = client.jtag_execute_bits(id, self.tms, self.tdi, self.bits as u32)?;
        let elapsed_ns = start.elapsed().as_nanos() as u64;
        let values = Self::split(&self.lengths, &tdo)?;
        let report =
            serde_json::json!({"bits": self.bits, "tdo": values, "elapsed_ns": elapsed_ns});
        crate::outln!("{report}");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_inter_vector_padding() {
        let a = "10000000000000005";
        let b = format!("1{}3", "0".repeat(48));
        let batch = Batch::parse(&[format!("65:0x1:{a}"), format!("197:01:{b}")]).unwrap();
        assert_eq!(batch.bits, 262);
        assert_eq!(batch.tms[0], 1);
        assert_eq!(batch.tms[8], 2);
        assert_eq!(batch.tdi[8], 7);
        assert_eq!(batch.tdi[32], 32);
        assert_eq!(
            Batch::split(&batch.lengths, &batch.tdi).unwrap(),
            [a.to_string(), b]
        );
        assert!(Batch::split(&batch.lengths, &batch.tdi[..32]).is_err());
    }
    #[test]
    fn refuse_invalid_vectors_before_connecting() {
        for arg in ["0:0:0", "2:4:1", "5:0:xx", "1:0:0:1", "1::1", "32705:1:0"] {
            assert!(Batch::parse(&[arg.to_string()]).is_err());
        }
        assert!(Batch::parse(&["32704:0:0".into(), "1:0:0".into()]).is_err());
    }
}
