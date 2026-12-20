// SPDX-License-Identifier: BSD-3-Clause

//! A typed stop reason, rendered as RSP's `T` packet.
//!
//! ## The rule this file exists to keep
//!
//! **The daemon is honest about attribution and this must not undo it.**
//! `Attribution::Unavailable` is the *normal* case, not an edge: whether a
//! trigger's hit bit can be read depends on the target's trigger type. When the
//! daemon cannot say which breakpoint fired, the reply is a bare `T05` - never
//! a plausible `hwbreak:`, because a wrong annotation does not raise an error.
//! It sends the user to look in the wrong place, and that is the class of
//! unattributable failure this whole repository is built to remove.
//!
//! ## The pc's register number is looked up, never written down
//!
//! `CONTRACTS.md` §4 says `pc` is regnum 32 and §2.2 says a frontend must not
//! hard-code it: doing so puts a second register definition inside `stopmap`,
//! which is exactly the drift the description exists to prevent. It arrives
//! here as an argument, from the description.

use probex_proto::{Attribution, StopEvent, StopReason};

use crate::points::{PointKind, Points};

/// The signal RSP reports for a stop this daemon observed.
///
/// SIGTRAP. Every stop the debug module produces is a trap of one kind or
/// another, and the annotations are what say *which* - using a different signal
/// per reason would be inventing a taxonomy RSP does not have.
const SIGTRAP: u8 = 5;

/// The signal for a stop the *user* asked for. See [`interrupt_reply`].
const SIGINT: u8 = 2;

/// Render a stop event as the reply to a suspended `c` / `vCont;c` / `s`.
///
/// `pc_regnum` comes from the target description; `xlen_bytes` decides how many
/// bytes the pc is written as.
#[must_use]
pub fn stop_reply(stop: &StopEvent, pc_regnum: u32, xlen_bytes: u8, points: &Points) -> String {
    // The thread is which hart stopped, not a guess about why. GDB reads the
    // next registers from that thread without sending `Hg` again. Hart 0 is
    // thread 1, the same id `qC` reports.
    let mut reply = format!(
        "T{SIGTRAP:02x}thread:{};",
        crate::commands::thread_token(stop.hart)
    );

    // The stopped pc is what GDB needs most and what it uses to decide where it
    // is. `None` means the daemon could not read it - which is reported by
    // omitting it, because a fabricated zero would place every stop at the same
    // address and look like a working reply.
    if let Some(pc) = stop.pc {
        reply.push_str(&format!(
            "{:x}:{};",
            pc_regnum,
            little_endian_hex(pc, xlen_bytes)
        ));
    }

    if let Some(annotation) = attribution_annotation(stop, points) {
        reply.push_str(&annotation);
    }

    reply
}

/// The annotation this stop earns, or `None` when the honest answer is none.
fn attribution_annotation(stop: &StopEvent, points: &Points) -> Option<String> {
    // Only two reasons can name a point. A single step and an explicit halt
    // cannot be attributed to a breakpoint even when one is set at the same
    // address - the hart stopped because it was asked to.
    let point = match stop.reason {
        StopReason::TriggerHit | StopReason::EBreak => match &stop.attribution {
            Attribution::Attributed { point, .. } | Attribution::Inferred { point, .. } => *point,
            // Ambiguous, stolen, or unavailable. All three mean "this layer
            // does not know", and none of them is a reason to guess.
            Attribution::Ambiguous { .. } | Attribution::Stolen | Attribution::Unavailable => {
                return None
            }
        },
        // **Every reason that names no breakpoint, listed rather than caught by
        // a `_`.** `NotRecorded` is the newest and the one that makes the list
        // worth having: a stop whose cause the daemon could not establish must
        // not be annotated either, and an exhaustive match is what made that a
        // decision instead of a silent fallthrough when the member was added.
        StopReason::HaltRequest
        | StopReason::SingleStep
        | StopReason::TargetReset
        | StopReason::NotRecorded => return None,
    };

    let kind = points.kind_at(point)?;
    if let Attribution::Inferred { access, .. } = &stop.attribution {
        if stop.reason != StopReason::TriggerHit {
            return None;
        }
        let valid = match access {
            Some(access) => {
                access.matches_stop(point, stop.hart, stop.pc)
                    && access.matches_kind(kind.daemon_kind())
            }
            None => kind == PointKind::Hardware && stop.pc == Some(u64::from(point)),
        };
        if !valid {
            return None;
        }
    }
    if stop.reason == StopReason::EBreak {
        // An `ebreak` instruction is not evidence of *our* patch: a `panic!`
        // handler is made of them, and `dcsr` cannot tell the two apart. The
        // daemon compares the stopped pc against its known patches and reports
        // the result as attribution - so arriving here attributed means it
        // matched one. What it does not say is which *kind* GDB asked for,
        // which is the only thing this layer knows.
        return points
            .kind_at(point)
            .filter(|kind| *kind == PointKind::Software)
            .map(|kind| render(kind, point));
    }

    Some(render(kind, point))
}

fn render(kind: PointKind, address: u32) -> String {
    let (name, names_address) = kind.annotation();
    if names_address {
        format!("{name}:{address:x};")
    } else {
        format!("{name}:;")
    }
}

/// The reply to a suspended request that the user interrupted.
///
/// **`T02` because it is not the target's stop, it is the user's.** GDB
/// distinguishes "my program hit something" from "I pressed Ctrl-C" by the
/// signal, and reporting the interrupt as `T05` would make the second look like
/// the first.
#[must_use]
pub fn interrupt_reply(stop: &StopEvent, pc_regnum: u32, xlen_bytes: u8) -> String {
    let thread = crate::commands::thread_token(stop.hart);
    match stop.pc {
        Some(pc) => format!(
            "T{SIGINT:02x}thread:{thread};{:x}:{};",
            pc_regnum,
            little_endian_hex(pc, xlen_bytes)
        ),
        None => format!("T{SIGINT:02x}thread:{thread};"),
    }
}

/// A register's value as RSP writes it: little-endian, lowercase, no padding.
fn little_endian_hex(value: u64, xlen_bytes: u8) -> String {
    let bytes = value.to_le_bytes();
    let count = usize::from(xlen_bytes).clamp(1, 8);
    bytes[..count]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stop(reason: StopReason, attribution: Attribution) -> StopEvent {
        StopEvent {
            hart: 0,
            reason,
            pc: Some(0x8000_1234),
            attribution,
            at: 1,
            cycle: None,
        }
    }

    #[test]
    fn decoded_watch_annotations_require_consistent_access_and_requested_kind() {
        use probex_proto::DataAccessEvidence;
        for (kind, read, write, annotation) in [
            (PointKind::WatchWrite, false, true, "watch:20000000;"),
            (PointKind::WatchRead, true, false, "rwatch:20000000;"),
            (PointKind::WatchAccess, true, true, "awatch:20000000;"),
        ] {
            let mut points = Points::new();
            points.insert(0x2000_0000, kind);
            let mut event = stop(
                StopReason::TriggerHit,
                Attribution::Inferred {
                    point: 0x2000_0000,
                    access: Some(DataAccessEvidence {
                        hart: 0,
                        pc: 0x8000_1234,
                        address: 0x2000_0000,
                        size: 4,
                        read,
                        write,
                    }),
                },
            );
            assert!(stop_reply(&event, 32, 4, &points).ends_with(annotation));
            for field in 0..6 {
                let mut invalid = event.clone();
                let Attribution::Inferred {
                    access: Some(access),
                    ..
                } = &mut invalid.attribution
                else {
                    unreachable!()
                };
                match field {
                    0 => access.hart = 1,
                    1 => access.pc += 2,
                    2 => access.address += 4,
                    3 => access.size = 3,
                    4 => {
                        access.read = false;
                        access.write = false;
                    }
                    _ => invalid.reason = StopReason::EBreak,
                }
                assert_eq!(attribution_annotation(&invalid, &points), None);
            }
            event.attribution = Attribution::Inferred {
                point: 0x2000_0000,
                access: None,
            };
            assert_eq!(attribution_annotation(&event, &points), None);
        }
    }

    #[test]
    fn a_trigger_stop_with_a_read_hit_bit_is_annotated_with_the_kind_gdb_asked_for() {
        let mut points = Points::new();
        points.insert(0x8000_1234, PointKind::Hardware);
        let event = stop(
            StopReason::TriggerHit,
            Attribution::Attributed {
                point: 0x8000_1234,
                slot: None,
            },
        );
        let reply = stop_reply(&event, 32, 4, &points);
        assert!(reply.starts_with("T05"), "{reply}");
        assert!(
            reply.contains("20:34120080;"),
            "the pc is regnum 0x20: {reply}"
        );
        assert!(reply.ends_with("hwbreak:;"), "{reply}");
    }

    #[test]
    fn a_watchpoint_annotation_names_the_address() {
        let mut points = Points::new();
        points.insert(0x2000_0000, PointKind::WatchWrite);
        let event = stop(
            StopReason::TriggerHit,
            Attribution::Attributed {
                point: 0x2000_0000,
                slot: Some(1),
            },
        );
        let reply = stop_reply(&event, 32, 4, &points);
        assert!(reply.ends_with("watch:20000000;"), "{reply}");
    }

    /// **The rule the file exists for.** The daemon could not say which
    /// breakpoint fired, so neither does this - and a `hwbreak:` here would
    /// look exactly like a correct reply.
    #[test]
    fn unavailable_attribution_gets_no_annotation_at_all() {
        let mut points = Points::new();
        points.insert(0x8000_1234, PointKind::Hardware);
        let event = stop(StopReason::TriggerHit, Attribution::Unavailable);
        let reply = stop_reply(&event, 32, 4, &points);
        assert_eq!(reply, "T05thread:1;20:34120080;");
        assert!(!reply.contains("hwbreak"), "{reply}");
    }

    #[test]
    fn a_single_step_is_never_annotated_even_with_a_breakpoint_there() {
        let mut points = Points::new();
        points.insert(0x8000_1234, PointKind::Hardware);
        let event = stop(StopReason::SingleStep, Attribution::Unavailable);
        let reply = stop_reply(&event, 32, 4, &points);
        assert_eq!(reply, "T05thread:1;20:34120080;");
    }

    #[test]
    fn an_ebreak_is_only_a_software_breakpoint_if_gdb_asked_for_one() {
        let mut points = Points::new();
        points.insert(0x8000_1234, PointKind::Hardware);
        let event = stop(
            StopReason::EBreak,
            Attribution::Attributed {
                point: 0x8000_1234,
                slot: None,
            },
        );
        // GDB asked for a *hardware* breakpoint at an address that stopped on
        // an ebreak. That is not this layer's to explain, and claiming
        // `swbreak:` would be inventing it.
        let reply = stop_reply(&event, 32, 4, &points);
        assert_eq!(reply, "T05thread:1;20:34120080;");
    }

    #[test]
    fn an_unreadable_pc_is_omitted_rather_than_fabricated() {
        let mut event = stop(StopReason::HaltRequest, Attribution::Unavailable);
        event.pc = None;
        assert_eq!(stop_reply(&event, 32, 4, &Points::new()), "T05thread:1;");
    }

    #[test]
    fn a_stop_on_hart_one_names_thread_two() {
        let mut event = stop(StopReason::HaltRequest, Attribution::Unavailable);
        event.hart = 1;
        let reply = stop_reply(&event, 32, 4, &Points::new());
        assert!(reply.starts_with("T05thread:2;"), "{reply}");
        assert!(!reply.contains("thread:1"), "{reply}");
    }

    #[test]
    fn a_stop_on_hart_nine_names_thread_a() {
        let mut event = stop(StopReason::HaltRequest, Attribution::Unavailable);
        event.hart = 9;
        let reply = stop_reply(&event, 32, 4, &Points::new());
        assert!(reply.starts_with("T05thread:a;"), "{reply}");
        assert!(!reply.contains("thread:10"), "{reply}");
    }

    #[test]
    fn the_interrupt_is_a_different_signal() {
        let event = stop(StopReason::HaltRequest, Attribution::Unavailable);
        assert!(interrupt_reply(&event, 32, 4).starts_with("T02"));
    }
}
