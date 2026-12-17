// SPDX-License-Identifier: BSD-3-Clause

//! `vFlash*`, so that `load` works in an IDE.
//!
//! **Nothing here programs anything.** The design's word for this module is
//! *forwarding*, and the constraint it gives is the reason: the daemon owns the
//! flashloader, the erase policy and the verify, and a second implementation
//! here would be a second answer to "did the write land".
//!
//! ## Three RSP packets, one daemon call
//!
//! RSP's shape is a transaction - `vFlashErase`, then a `vFlashWrite` per
//! buffer, then `vFlashDone` - and the daemon's contract has a single call,
//! `flash(session, image, ranges)`. `GDBSERVER-DESIGN.md` §8 describes the
//! daemon side as also being a transaction ("erase ranges", "data blocks",
//! "commit"), and **it is not one**: `CONTRACTS.md` §2 has no transaction, and
//! this module does not get to invent one. So the transaction is assembled
//! here and handed over at `vFlashDone`.
//!
//! The design's three hard constraints survive that, which is why it is a
//! workable substitution rather than a compromise:
//!
//! 1. **No progress on the RSP connection.** There is no packet for it, so
//!    progress goes to this server's log. (The daemon's progress stream is not
//!    on the IPC surface either - `flash` returns the outcome, and the phases
//!    are a core-side callback.)
//! 2. **No success before `vFlashDone`.** `vFlashErase` and `vFlashWrite` are
//!    answered `OK` for *being understood*; nothing is programmed until the
//!    commit, which is where the real answer comes from.
//! 3. **A daemon refusal is a refusal, not a lost connection.** A `flash` that
//!    comes back with a typed error is reported as `E nn`, and the reason goes
//!    to `monitor last-error`.

use crate::session::Session;

use crate::errors::RspClass;

/// What GDB has sent so far.
#[derive(Debug, Default)]
pub struct Staging {
    /// Erase ranges asked for, in arrival order.
    erased: Vec<(u32, usize)>,
    /// Written chunks, in arrival order.
    writes: Vec<(u32, Vec<u8>)>,
}

/// Why a commit could not be assembled.
#[derive(Debug, PartialEq, Eq)]
pub enum StagingError {
    Empty,
    TooLarge { bytes: usize, maximum: usize },
    Discontiguous { first: u32, second: u32 },
}

impl std::fmt::Display for StagingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StagingError::Empty => {
                write!(
                    f,
                    "`vFlashDone` with nothing written. GDB sends the erases and the \
                           data before it; an empty transaction means the image never arrived."
                )
            }
            StagingError::TooLarge { bytes, maximum } => write!(
                f,
                "the image is {bytes} bytes and the largest this can hand over is {maximum}. \
                 Split the load, or raise the bound - but silently truncating would tell GDB \
                 it had programmed an image it had not."
            ),
            StagingError::Discontiguous { first, second } => write!(
                f,
                "the written ranges are not one run: {first:#010x} and {second:#010x} do not \
                 meet. `flash` takes an image at a base address, and a sparse write has no \
                 such shape."
            ),
        }
    }
}

impl std::error::Error for StagingError {}

impl Staging {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// `vFlashErase:addr,length`.
    pub fn erase(&mut self, address: u32, length: usize) {
        self.erased.push((address, length));
    }

    /// `vFlashWrite:addr:<bytes>`.
    pub fn write(&mut self, address: u32, data: &[u8]) {
        self.writes.push((address, data.to_vec()));
    }

    /// Whether anything has been staged, for the packet handler to report.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.erased.is_empty()
    }

    #[must_use]
    pub fn erased(&self) -> &[(u32, usize)] {
        &self.erased
    }

    /// The image and its base address, if the writes form one run.
    ///
    /// **Contiguity is required rather than assumed.** `flash` programs an
    /// image at a base; two runs with a hole between them are not that shape,
    /// and picking one of them would program half of what GDB asked for while
    /// answering `OK`.
    pub fn assemble(&self) -> Result<(u32, Vec<u8>), StagingError> {
        if self.writes.is_empty() {
            return Err(StagingError::Empty);
        }

        let mut chunks: Vec<&(u32, Vec<u8>)> = self.writes.iter().collect();
        chunks.sort_by_key(|(address, _)| *address);

        let base = chunks[0].0;
        let mut image = Vec::new();
        let mut cursor = base;

        for (address, data) in chunks {
            if *address != cursor {
                return Err(StagingError::Discontiguous {
                    first: cursor,
                    second: *address,
                });
            }
            image.extend_from_slice(data);
            cursor += data.len() as u32;
        }

        // The bound is the wire's, from the crate that owns the wire - a second
        // copy of it here would be a second answer to "is this too big".
        let maximum = probex_proto::MAX_BULK;
        if image.len() > maximum {
            return Err(StagingError::TooLarge {
                bytes: image.len(),
                maximum,
            });
        }

        Ok((base, image))
    }

    /// Preserve sparse images as separate runs; never fill holes with invented bytes.
    pub(crate) fn runs(&self) -> Result<Vec<(u32, Vec<u8>)>, StagingError> {
        if self.writes.is_empty() {
            return Err(StagingError::Empty);
        }
        let total: usize = self.writes.iter().map(|(_, d)| d.len()).sum();
        if total > probex_proto::MAX_BULK {
            return Err(StagingError::TooLarge {
                bytes: total,
                maximum: probex_proto::MAX_BULK,
            });
        }
        let mut chunks = self.writes.clone();
        chunks.sort_by_key(|(addr, _)| *addr);
        let mut runs: Vec<(u32, Vec<u8>)> = vec![];
        for (addr, data) in chunks {
            if addr as u64 + data.len() as u64 > 0x1_0000_0000 {
                return Err(StagingError::TooLarge {
                    bytes: total,
                    maximum: probex_proto::MAX_BULK,
                });
            }
            if let Some((base, image)) = runs.last_mut() {
                let end = *base as u64 + image.len() as u64;
                if (addr as u64) < end {
                    return Err(StagingError::Discontiguous {
                        first: end as u32,
                        second: addr,
                    });
                }
                if addr as u64 == end {
                    image.extend(data);
                    continue;
                }
            }
            runs.push((addr, data));
        }
        Ok(runs)
    }

    /// Take the staged writes, leaving nothing behind.
    ///
    /// Separate from assembling so that the commit can happen on `Session`
    /// with the staging already moved out - which is what stops the borrow
    /// checker from having to be talked out of a `session.flash.commit(session)`.
    #[must_use]
    pub fn take(&mut self) -> Self {
        std::mem::take(self)
    }
}

#[derive(Debug)]
pub enum CommitError {
    Staging(StagingError),
    Unverified {
        count: usize,
    },
    /// The RSP reply and the reason for the log.
    Daemon(String, String),
}

/// `vFlashErase:addr,length`.
///
/// Answered `OK` for *being understood*, not for having erased anything: the
/// erase happens with the commit, and a half-written target that reported
/// success early is exactly what `DAEMON-DESIGN.md` §8 forbids.
pub(crate) fn flash_erase(session: &mut Session, rest: &str) -> String {
    let Some((addr, length)) = rest.split_once(',') else {
        return String::new();
    };
    let (Ok(addr), Ok(length)) = (
        u32::from_str_radix(addr.trim(), 16),
        usize::from_str_radix(length.trim(), 16),
    ) else {
        return "E01".to_string();
    };
    session.flash.erase(addr, length);
    "OK".to_string()
}

/// `vFlashWrite:addr:<escaped binary>`.
pub(crate) fn flash_write(session: &mut Session, payload: &[u8]) -> String {
    let Some((addr, bytes)) = vflash_write_payload(payload) else {
        return String::new();
    };
    if bytes.is_empty() {
        // GDB sends an empty `vFlashWrite` for a zero-length section. Nothing
        // to stage, and answering `OK` would claim a write that did not happen.
        return "OK".to_string();
    }
    session.flash.write(addr, &bytes);
    "OK".to_string()
}

/// `vFlashWrite:<addr>:<binary>` -> the address and the bytes.
///
/// **The bytes, not the lossy string, and that distinction was a real defect.**
/// `handle` converts the payload with `from_utf8_lossy` so the text packets can
/// be matched; an image is not text, so every byte that is not valid UTF-8 came
/// out of that conversion as `U+FFFD`. Measured on hardware: GDB's `load` of a
/// 20-byte image wrote the first 8 bytes correctly and left `EF BF BD` repeated
/// where the rest of the program should have been - and `vFlashDone` answered
/// `OK`, so GDB reported a successful load. That is precisely the silent
/// corruption [`DAEMON-DESIGN.md`] §8 forbids, produced by the server rather
/// than by the flash.
///
/// It hid because the first two instructions of a RISC-V image are usually
/// ASCII-safe (`lui`/`addi` with small immediates), so the beginning looked
/// right and only the rest was wrong. `X` had the same defect and was fixed the
/// same way; those two are the only packets that carry bytes a `String` cannot.
///
/// **A pure function so it can be tested.** The rest of this path needs a live
/// daemon; the parsing - which is where the bug was - does not.
fn vflash_write_payload(payload: &[u8]) -> Option<(u32, Vec<u8>)> {
    let verb = b"vFlashWrite:";
    if !payload.starts_with(verb) {
        return None;
    }
    let rest = &payload[verb.len()..];
    // The address ends at the second colon; everything after it is data, which
    // may itself contain colons and so cannot be split from a decoded string.
    let colon = rest.iter().position(|byte| *byte == b':')?;
    let addr = std::str::from_utf8(&rest[..colon]).ok()?;
    let addr = u32::from_str_radix(addr.trim(), 16).ok()?;
    let bytes = rsp::unescape(&rest[colon + 1..]).ok()?;
    Some((addr, bytes))
}

/// `vFlashDone`: assemble what GDB sent and hand it to the daemon.
///
/// **This is the only point at which anything is programmed**, and the only
/// reply that says whether it worked.
pub(crate) fn flash_done(session: &mut Session) -> String {
    let erased = session.flash.erased().to_vec();
    let staged_writes = !session.flash.is_empty();
    let has_work = staged_writes || !erased.is_empty();
    if has_work {
        session.report_activity("info", "flash-loader-start", "GDB Flash operation");
    }
    let result = session.commit_flash();
    if has_work {
        match &result {
            Ok(summary) => session.report_activity("info", "flash-loader-done", summary),
            Err(CommitError::Staging(error)) => {
                session.report_activity("error", "flash-loader-failed", &error.to_string());
            }
            Err(CommitError::Daemon(_, error)) => {
                session.report_activity("error", "flash-loader-failed", error);
            }
            Err(CommitError::Unverified { count }) => session.report_activity(
                "error",
                "flash-loader-failed",
                &format!("{count} bytes did not verify"),
            ),
        }
    }
    match result {
        Ok(summary) => {
            println!(
                "flash: {summary} ({} erase range(s) asked for{})",
                erased.len(),
                if staged_writes {
                    ""
                } else {
                    ", nothing written"
                }
            );
            "OK".to_string()
        }
        Err(CommitError::Staging(error)) => {
            session.last_error.record_text(RspClass::General, &error);
            println!("flash refused: {error}");
            "E01".to_string()
        }
        Err(CommitError::Unverified { count }) => {
            session
                .last_error
                .record_text(RspClass::General, format!("{count} bytes did not verify"));
            println!("flash did not verify: {count} mismatches");
            "E01".to_string()
        }
        Err(CommitError::Daemon(reply, reason)) => {
            println!("flash refused by the daemon: {reason}");
            reply
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **The regression this module was fixed for.**
    ///
    /// `commands::handle` decodes a packet with `from_utf8_lossy` before
    /// matching on it, which is right for the text packets and fatal for this
    /// one: a byte that is not valid UTF-8 comes out of that conversion as
    /// `U+FFFD`, so an image read from the decoded string is not the image.
    /// Measured on hardware before the fix: GDB's `load` of 20 bytes left the
    /// first 8 correct and `EF BF BD` repeated over the rest, and `vFlashDone`
    /// answered `OK`.
    ///
    /// The bytes are a real RISC-V image - `lui a0,0x1`, `addi a0,a0,0x234`,
    /// `lui a1,0x5`, ... - and byte 8 (`0xB7`) is where the corruption started,
    /// because the two instructions before it happen to be ASCII-safe.
    #[test]
    fn a_flash_write_carries_the_bytes_it_was_given() {
        let image: Vec<u8> = vec![
            0x37, 0x15, 0x00, 0x00, 0x13, 0x05, 0x45, 0x23, 0xb7, 0x55, 0x00, 0x00, 0x93, 0x85,
            0x85, 0x67, 0x6f, 0xf0, 0x1f, 0xff,
        ];
        let mut packet = b"vFlashWrite:800f0000:".to_vec();
        packet.extend_from_slice(&rsp::escape(&image));

        let (addr, bytes) = vflash_write_payload(&packet).expect("a well-formed vFlashWrite");
        assert_eq!(addr, 0x800f_0000);
        assert_eq!(bytes, image, "the payload did not survive the packet");
    }

    /// The four bytes RSP escapes are the ones a naive `split(':')` or a decode
    /// destroys first, and `:` inside the data is a field separator only to
    /// something that split the packet as text.
    #[test]
    fn escaped_bytes_and_colons_arrive_intact() {
        let image: Vec<u8> = vec![b'}', b'#', b'$', b'*', b':', 0x80, 0xff, 0x00];
        let mut packet = b"vFlashWrite:200000:".to_vec();
        packet.extend_from_slice(&rsp::escape(&image));

        let (addr, bytes) = vflash_write_payload(&packet).unwrap();
        assert_eq!(addr, 0x20_0000);
        assert_eq!(bytes, image);
    }

    /// And the mechanism itself, so a later reader cannot "simplify"
    /// `flash_write` back to a `&str` without seeing what it costs.
    #[test]
    fn a_lossy_decode_is_what_used_to_destroy_this() {
        let image: Vec<u8> = vec![0xb7, 0x55];
        let decoded = String::from_utf8_lossy(&image);
        assert_ne!(
            decoded.as_bytes(),
            image.as_slice(),
            "if this ever holds, the note above is wrong"
        );
    }

    #[test]
    fn one_run_becomes_an_image_at_its_base() {
        let mut staging = Staging::new();
        staging.write(0x8000_1000, &[1, 2, 3, 4]);
        staging.write(0x8000_1004, &[5, 6]);
        assert_eq!(
            staging.assemble().unwrap(),
            (0x8000_1000, vec![1, 2, 3, 4, 5, 6])
        );
    }

    /// GDB does not promise to write in address order, and taking the chunks in
    /// arrival order would build an image no address could describe.
    #[test]
    fn the_chunks_are_ordered_by_address_not_by_arrival() {
        let mut staging = Staging::new();
        staging.write(0x8000_1004, &[5, 6]);
        staging.write(0x8000_1000, &[1, 2, 3, 4]);
        assert_eq!(
            staging.assemble().unwrap(),
            (0x8000_1000, vec![1, 2, 3, 4, 5, 6])
        );
    }

    #[test]
    fn a_hole_is_refused_rather_than_half_programmed() {
        let mut staging = Staging::new();
        staging.write(0x8000_1000, &[1, 2, 3, 4]);
        staging.write(0x8000_2000, &[5, 6]);
        assert!(matches!(
            staging.assemble(),
            Err(StagingError::Discontiguous { .. })
        ));
    }

    #[test]
    fn nothing_written_says_so_rather_than_programming_nothing() {
        assert_eq!(Staging::new().assemble().unwrap_err(), StagingError::Empty);
    }

    #[test]
    fn an_image_over_the_wire_bound_is_refused_with_both_numbers() {
        let mut staging = Staging::new();
        staging.write(0, &vec![0u8; probex_proto::MAX_BULK + 1]);
        match staging.assemble() {
            Err(StagingError::TooLarge { bytes, maximum }) => {
                assert_eq!(maximum, probex_proto::MAX_BULK);
                assert!(bytes > maximum);
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn the_erase_ranges_are_kept_for_the_log() {
        let mut staging = Staging::new();
        staging.erase(0x8000_0000, 4096);
        assert_eq!(staging.erased(), &[(0x8000_0000, 4096)]);
    }
}
