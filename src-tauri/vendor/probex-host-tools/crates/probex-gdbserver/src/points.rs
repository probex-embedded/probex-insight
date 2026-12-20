// SPDX-License-Identifier: BSD-3-Clause

//! What GDB asked for, and nothing about how it is done.
//!
//! **Four RSP packets, and this layer does not implement any of them.** `Z0`
//! patches an `ebreak` into target memory; `Z1` and `Z2`-`Z4` program triggers.
//! Both of those are *single* resources - one memory, a handful of slots - and
//! `DAEMON-DESIGN.md` §7.3 gives the daemon both, because a slot table kept on
//! this side is a second allocator that will disagree with the first one right
//! when a breakpoint matters.
//!
//! What this keeps is the one thing the daemon is not told: **which of the four
//! packets GDB used.** That is not bookkeeping for its own sake - the stop reply
//! has to say `swbreak:`, `hwbreak:`, `watch:` and so on (design §6.2), and the
//! daemon's `Attribution` names a *point*, not a kind. An address can be both a
//! software and a hardware breakpoint at once, which is why the key is
//! `(address, kind)` and not `address`.

use std::collections::HashMap;

/// The RSP breakpoint kinds, as the wire spells them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PointKind {
    /// `Z0` / `z0` - a patch in target memory.
    Software,
    /// `Z1` / `z1` - an execution trigger.
    Hardware,
    /// `Z2` / `z2` - fires on a write.
    WatchWrite,
    /// `Z3` / `z3` - fires on a read.
    WatchRead,
    /// `Z4` / `z4` - fires on either.
    WatchAccess,
}

impl PointKind {
    pub fn daemon_kind(self) -> probex_proto::BreakpointKind {
        use probex_proto::BreakpointKind as Kind;
        match self {
            Self::Software => Kind::Software,
            Self::Hardware => Kind::Hardware,
            Self::WatchWrite => Kind::WatchWrite,
            Self::WatchRead => Kind::WatchRead,
            Self::WatchAccess => Kind::WatchAccess,
        }
    }

    /// Decode RSP's type digit.
    #[must_use]
    pub fn from_digit(digit: u8) -> Option<Self> {
        match digit {
            b'0' => Some(PointKind::Software),
            b'1' => Some(PointKind::Hardware),
            b'2' => Some(PointKind::WatchWrite),
            b'3' => Some(PointKind::WatchRead),
            b'4' => Some(PointKind::WatchAccess),
            _ => None,
        }
    }

    /// The annotation this kind puts on a stop reply, and whether it names an
    /// address.
    ///
    /// An execution breakpoint's annotation is a bare word; a watchpoint's
    /// carries the watched address, because that is what GDB prints. Getting
    /// this wrong is not a failure that announces itself - it is a user looking
    /// for the cause in the wrong place.
    #[must_use]
    pub fn annotation(self) -> (&'static str, bool) {
        match self {
            PointKind::Software => ("swbreak", false),
            PointKind::Hardware => ("hwbreak", false),
            PointKind::WatchWrite => ("watch", true),
            PointKind::WatchRead => ("rwatch", true),
            PointKind::WatchAccess => ("awatch", true),
        }
    }

    /// Whether this kind is a watchpoint - which is what decides if the address
    /// is part of the annotation.
    #[must_use]
    pub fn is_watch(self) -> bool {
        matches!(
            self,
            PointKind::WatchWrite | PointKind::WatchRead | PointKind::WatchAccess
        )
    }
}

/// What GDB has asked for, keyed by address and kind.
/// The breakpoints GDB has installed, **one per address**.
///
/// Keyed by address alone, because the daemon holds one breakpoint per address:
/// a second set there is refused whatever its kind, so a record that could hold
/// two kinds would describe a state the target cannot be in. The kind is kept
/// because the stop reply's annotation is the only thing that tells the user
/// which point fired.
#[derive(Debug, Default)]
pub struct Points {
    installed: HashMap<u32, PointKind>,
}

impl Points {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record that GDB set one, with the kind it used.
    pub fn insert(&mut self, address: u32, kind: PointKind) {
        self.installed.insert(address, kind);
    }

    /// Whether this exact point is already installed.
    ///
    /// **GDB re-sends a `Z` packet it has already sent**, and the daemon holds
    /// one breakpoint per address: forwarding the repeat would turn a re-send
    /// into a refusal. This is what lets the server answer from what it knows
    /// instead of asking again.
    #[must_use]
    pub fn contains(&self, address: u32, kind: PointKind) -> bool {
        self.installed.get(&address) == Some(&kind)
    }

    /// Record that GDB cleared one.
    ///
    /// A clear naming a kind other than the one installed is not this point's
    /// clear, so nothing is removed.
    pub fn remove(&mut self, address: u32, kind: PointKind) {
        if self.installed.get(&address) == Some(&kind) {
            self.installed.remove(&address);
        }
    }

    pub fn entries(&self) -> Vec<(u32, PointKind)> {
        self.installed
            .iter()
            .map(|(address, kind)| (*address, *kind))
            .collect()
    }

    /// The kind installed at `address`, if one is.
    ///
    /// One, not several: the address holds a single point, so there is nothing
    /// to be ambiguous about and no guess to make.
    #[must_use]
    pub fn kind_at(&self, address: u32) -> Option<PointKind> {
        self.installed.get(&address).copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wire_digits_are_the_packets_gdb_sends() {
        assert_eq!(PointKind::from_digit(b'0'), Some(PointKind::Software));
        assert_eq!(PointKind::from_digit(b'4'), Some(PointKind::WatchAccess));
        assert_eq!(PointKind::from_digit(b'9'), None);
    }

    #[test]
    fn an_execution_annotation_is_bare_and_a_watchpoint_is_not() {
        assert_eq!(PointKind::Software.annotation(), ("swbreak", false));
        assert_eq!(PointKind::WatchWrite.annotation(), ("watch", true));
    }

    /// **One point per address, and the kind is the one that is armed.**
    ///
    /// The daemon refuses a second set at an occupied address whatever its kind,
    /// so the record keeps one kind per address. Changing the kind means
    /// clearing first, and this is what the server reports afterwards.
    #[test]
    fn one_point_per_address_and_it_keeps_its_kind() {
        let mut points = Points::new();
        points.insert(0x1000, PointKind::Software);
        assert_eq!(points.kind_at(0x1000), Some(PointKind::Software));
        assert!(points.contains(0x1000, PointKind::Software));
        assert!(
            !points.contains(0x1000, PointKind::Hardware),
            "the other kind is not installed, so a Z for it must reach the daemon"
        );

        // What a clear-then-set of the other kind leaves behind.
        points.insert(0x1000, PointKind::Hardware);
        assert_eq!(points.kind_at(0x1000), Some(PointKind::Hardware));

        // A clear naming a kind that is not the installed one removes nothing.
        points.remove(0x1000, PointKind::WatchWrite);
        assert_eq!(points.kind_at(0x1000), Some(PointKind::Hardware));

        points.remove(0x1000, PointKind::Hardware);
        assert_eq!(points.kind_at(0x1000), None);
    }
}
