// SPDX-License-Identifier: BSD-3-Clause

//! `vFlash*`, so that `load` works in an IDE.
//!
//! **Nothing here programs anything.** The design's word for this module is
//! *forwarding*, and the constraint it gives is the reason: the daemon owns the
//! flashloader, the erase policy and the verify, and a second implementation
//! here would be a second answer to "did the write land".
//!
//! ## Staging a GDB load
//!
//! Collect `vFlashErase` and `vFlashWrite` until `vFlashDone`. One load may
//! require multiple daemon calls for sparse images, different controllers
//! or IPC payload limits. A rejected packet invalidates the whole load.
//! Once programming starts, earlier calls cannot be rolled back.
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
    rejected: bool,
    /// Erase ranges asked for, in arrival order.
    erased: Vec<(u32, usize)>,
    /// Written chunks, in arrival order.
    writes: Vec<(u32, Vec<u8>)>,
}

/// Why a commit could not be assembled.
#[derive(Debug, PartialEq, Eq)]
pub enum StagingError {
    Invalid(&'static str),
    Empty,
    TooLarge { bytes: usize, maximum: usize },
    Discontiguous { first: u32, second: u32 },
}

impl std::fmt::Display for StagingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StagingError::Invalid(reason) => f.write_str(reason),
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

    pub(crate) fn reject(&mut self) -> String {
        self.rejected = true;
        self.erased.clear();
        self.writes.clear();
        "E01".into()
    }

    /// A vFlashErase explicitly covers every byte of the named sectors.
    /// Rebuild only those intervals, leaving holes between them untouched.
    pub(crate) fn runs(
        mut self,
        xpi_regions: Option<&[(u32, u32, u32)]>,
    ) -> Result<Vec<(u32, Vec<u8>)>, StagingError> {
        if self.rejected {
            return Err(StagingError::Invalid(
                "An earlier Flash packet was rejected",
            ));
        }
        // MAX_BULK is per IPC request. The dual-XPI planner splits larger
        // transfers, so an image can span both windows in one GDB load.
        let maximum = if xpi_regions.is_some() {
            64 << 20
        } else {
            probex_proto::MAX_BULK
        };
        let writes = std::mem::take(&mut self.writes);
        let Some(regions) = xpi_regions.filter(|_| !self.erased.is_empty()) else {
            return Self::ordered_writes(writes, maximum);
        };
        let invalid = StagingError::Invalid("Invalid or unaligned XPI Flash erase range");
        self.erased.sort_unstable();
        let mut intervals: Vec<(u32, u32)> = Vec::new();
        for (address, size) in self.erased {
            let Some(end) = u32::try_from(size)
                .ok()
                .and_then(|size| address.checked_add(size))
            else {
                return Err(invalid);
            };
            if size == 0
                || !regions.iter().any(|&(base, len, block)| {
                    block != 0
                        && address >= base
                        && end - base <= len
                        && (address - base) % block == 0
                        && (end - base) % block == 0
                })
            {
                return Err(invalid);
            }
            if let Some((_, last)) = intervals.last_mut().filter(|(_, last)| address <= *last) {
                *last = (*last).max(end);
            } else {
                intervals.push((address, end));
            }
        }
        let total = intervals
            .iter()
            .map(|(start, end)| (end - start) as usize)
            .sum();
        if total > maximum {
            return Err(StagingError::TooLarge {
                bytes: total,
                maximum,
            });
        }
        let mut result: Vec<_> = intervals
            .into_iter()
            .map(|(start, end)| (start, vec![0xff; (end - start) as usize]))
            .collect();
        if !writes.is_empty() {
            for (address, data) in Self::ordered_writes(writes, maximum)? {
                let index = result.partition_point(|(start, _)| *start <= address);
                let dest = index
                    .checked_sub(1)
                    .and_then(|i| {
                        let (start, bytes) = &mut result[i];
                        let offset = (address - *start) as usize;
                        bytes.get_mut(offset..)?.get_mut(..data.len())
                    })
                    .ok_or(StagingError::Invalid(
                        "XPI write outside the declared erase ranges",
                    ))?;
                dest.copy_from_slice(&data);
            }
        }
        Ok(result)
    }

    fn ordered_writes(
        mut chunks: Vec<(u32, Vec<u8>)>,
        maximum: usize,
    ) -> Result<Vec<(u32, Vec<u8>)>, StagingError> {
        if chunks.is_empty() {
            return Err(StagingError::Empty);
        }
        let total: usize = chunks.iter().map(|(_, d)| d.len()).sum();
        if total > maximum {
            return Err(StagingError::TooLarge {
                bytes: total,
                maximum,
            });
        }
        chunks.sort_by_key(|(addr, _)| *addr);
        let mut runs: Vec<(u32, Vec<u8>)> = vec![];
        for (addr, data) in chunks {
            if addr as u64 + data.len() as u64 > 0x1_0000_0000 {
                return Err(StagingError::TooLarge {
                    bytes: total,
                    maximum,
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
    if session.flash.rejected {
        return "E01".into();
    }
    let Some((addr, length)) = rest.split_once(',') else {
        return session.flash.reject();
    };
    let (Ok(addr), Ok(length)) = (
        u32::from_str_radix(addr.trim(), 16),
        usize::from_str_radix(length.trim(), 16),
    ) else {
        return session.flash.reject();
    };
    session.flash.erase(addr, length);
    "OK".to_string()
}

/// `vFlashWrite:addr:<escaped binary>`.
pub(crate) fn flash_write(session: &mut Session, payload: &[u8]) -> String {
    if session.flash.rejected {
        return "E01".into();
    }
    let Some((addr, bytes)) = vflash_write_payload(payload) else {
        return session.flash.reject();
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
    let erase_count = session.flash.erased().len();
    let staged_writes = !session.flash.writes.is_empty();
    let has_work = !session.flash.is_empty();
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
                "flash: {summary} ({erase_count} erase range(s) asked for{})",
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
    fn xpi_erase_ranges_rebuild_only_declared_sectors() {
        let regions = [(0x80000000, 0x1000000, 4096), (0x90000000, 0x2000000, 4096)];
        let mut stage = Staging::new();
        stage.erase(0x90000000, 4096);
        stage.erase(0x80000000, 4096);
        stage.erase(0x80000000, 8192);
        stage.write(0x80000fff, b"AB");
        let runs = stage.take().runs(Some(&regions)).unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].0, 0x80000000);
        assert_eq!(runs[0].1.len(), 8192);
        assert_eq!(&runs[0].1[4094..4098], b"\xffAB\xff");
        assert_eq!(runs[1], (0x90000000, vec![0xff; 4096]));
        stage.erase(0x90000000, 4096);
        assert_eq!(stage.runs(Some(&regions)).unwrap(), [runs[1].clone()]);
    }

    #[test]
    fn xpi_large_erase_preserves_addresses_across_ipc_chunks() {
        use probex_proto::MAX_BULK;
        use probex_targets::xpi;
        let banks = xpi::banks("hpm6300evk").unwrap();
        let base = 0x90000000;
        let boundary = base + MAX_BULK as u32;
        let mut stage = Staging::new();
        stage.erase(base, MAX_BULK + 4096);
        stage.write(boundary - 1, b"AB");
        let images = stage.runs(Some(&[(base, 0x2000000, 4096)])).unwrap();
        let runs = xpi::plan(&banks, &images).unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!((runs[0].address, runs[0].bytes.len()), (base, MAX_BULK));
        assert_eq!((runs[1].address, runs[1].bytes.len()), (boundary, 4096));
        assert_eq!(runs[0].bytes[MAX_BULK - 1], b'A');
        assert_eq!(&runs[1].bytes[..2], b"B\xff");
    }

    #[test]
    fn the_erase_ranges_are_kept_for_the_log() {
        let mut staging = Staging::new();
        staging.erase(0x8000_0000, 4096);
        assert_eq!(staging.erased(), &[(0x8000_0000, 4096)]);
    }
}
