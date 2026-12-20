// SPDX-License-Identifier: BSD-3-Clause

//! RSP's reason channel is one byte; the daemon's is a taxonomy.
//!
//! **This is a structural limit, not a shortcut.** RSP reports a failure as
//! `E nn` where `nn` is a hex byte, and a byte cannot say *why* - while the
//! daemon's errors are typed, with twenty-five variants whose distinction is
//! the whole point. Compressing one into the other would throw away the
//! vocabulary the daemon went to the trouble of building.
//!
//! So there are two channels, and they answer different questions:
//!
//! | channel | what it carries |
//! |---|---|
//! | `E nn` | one coarse class, enough for GDB to say "that failed" |
//! | `monitor last-error` | the daemon's own error, verbatim |
//!
//! **`E01` is a fallback, not a bin.** Every specific reason that lands in it
//! is also in the last-error buffer and in the log, because a reason that is
//! dropped in transit is exactly what this repository exists to stop losing.

use probex_proto::{DaemonError, FirmwareStatus};

/// The coarse classes RSP can carry.
///
/// Deliberately small and **not allowed to grow into a second taxonomy** - the
/// moment `E0a` means "the lease expired" is the moment this layer has started
/// re-inventing the daemon's error enum one byte at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RspClass {
    /// Everything else.
    General = 0x01,
    /// Somebody else holds the resource.
    ResourceConflict = 0x02,
    /// The daemon does not implement it.
    Unsupported = 0x03,
    /// The target refused for a safety reason.
    SafetyInterlock = 0x04,
    /// The link, the session, or the daemon itself.
    Link = 0x05,
}

impl RspClass {
    /// The two hex digits RSP carries.
    #[must_use]
    pub fn code(self) -> u8 {
        self as u8
    }
}

/// Which class a typed daemon error belongs to.
#[must_use]
pub fn classify(error: &DaemonError) -> RspClass {
    match error {
        // The link, the session, or the daemon being gone. A caller can act on
        // these by reconnecting or re-attaching, which is a different thing
        // from retrying the operation.
        DaemonError::ChannelClosed
        | DaemonError::SessionNotFound { .. }
        | DaemonError::AttachFailed { .. }
        | DaemonError::ProbeNotFound { .. }
        | DaemonError::ProbeAmbiguous { .. } => RspClass::Link,

        // Something finite is already taken - a lease, a trigger slot, an RTT
        // channel, the sampling budget.
        DaemonError::ControlLeaseConflict { .. }
        | DaemonError::PreemptionDenied { .. }
        | DaemonError::ControlLeaseNotHeld { .. }
        | DaemonError::BreakpointSlotExhausted
        // The address is the finite thing here, and it is taken by a breakpoint
        // this connection already set. GDB's answer is the same as for a full
        // trigger bank: the resource is spoken for, so stop asking or clear it.
        | DaemonError::BreakpointAlreadySet { .. }
        | DaemonError::RttChannelAlreadyClaimed { .. }
        | DaemonError::SamplingAlreadySubscribed { .. }
        | DaemonError::SamplingBudgetExceeded { .. } => RspClass::ResourceConflict,

        // Not implemented, or not applicable to this target. GDB's answer is to
        // stop asking, or to fall back to another packet - so it has to be told
        // this rather than "it failed".
        DaemonError::NotImplemented { .. }
        | DaemonError::SoftwareBreakpointMultiHart
        | DaemonError::InvalidRttChannel { .. } => RspClass::Unsupported,

        // A fault on one address says nothing about the link either.
        DaemonError::MemoryAccessFault { .. } => RspClass::General,

        DaemonError::Firmware { status, .. } => match status {
            FirmwareStatus::UnsupportedOpcode | FirmwareStatus::NotConfigured => RspClass::Unsupported,
            FirmwareStatus::ResourceConflict | FirmwareStatus::Busy => RspClass::ResourceConflict,
            FirmwareStatus::SafetyInterlock => RspClass::SafetyInterlock,
            // **A bus fault is not a link failure.** This first said it was,
            // and GDB's `E05` for "the memory you asked about faulted" reads as
            // "the connection is broken" - which sends the user to check
            // cables while the address is the problem. `IoFault` and
            // `Cancelled` are the target refusing this operation.
            FirmwareStatus::Cancelled => RspClass::General,
            FirmwareStatus::Unavailable => RspClass::Unsupported,
            _ => RspClass::General,
        },

        _ => RspClass::General,
    }
}

/// The rendered `E nn` reply for a daemon error.
#[must_use]
pub fn reply(error: &DaemonError) -> String {
    format!("E{:02x}", classify(error).code())
}

/// What GDB is told when it asks for the last error.
///
/// **One error, not a log.** `last-error` answers "why did my last command
/// fail", and a buffer of history would make the answer depend on when it was
/// asked - which turns a diagnosis into an archaeology exercise.
#[derive(Debug, Default)]
pub struct LastError {
    most_recent: Option<String>,
}

impl LastError {
    /// Record a failure. Called for every `E nn` this server sends.
    pub fn record(&mut self, error: &DaemonError) {
        self.most_recent = Some(format!("E{:02x}: {error}", classify(error).code()));
    }

    /// Record a failure this layer diagnosed itself.
    pub fn record_text(&mut self, class: RspClass, text: impl std::fmt::Display) {
        self.most_recent = Some(format!("E{:02x}: {text}", class.code()));
    }

    /// What `monitor last-error` prints.
    #[must_use]
    pub fn text(&self) -> String {
        match &self.most_recent {
            Some(text) => text.clone(),
            None => "no error since this connection started".to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The classes are what RSP carries, and the mapping is total: every typed
    /// error has an answer, so nothing can fall off the end of the channel.
    #[test]
    fn every_typed_error_has_a_class() {
        let all = [
            DaemonError::ChannelClosed,
            DaemonError::SessionNotFound { session: 1 },
            DaemonError::ControlLeaseConflict {
                holder: "someone".to_string(),
                kind: probex_proto::LeaseKind::Human,
            },
            DaemonError::BreakpointSlotExhausted,
            DaemonError::NotImplemented {
                operation: "x".to_string(),
            },
            DaemonError::Firmware {
                status: FirmwareStatus::SafetyInterlock,
                tunnel: 1,
                opcode: 0x2C,
                message: "interlock".to_string(),
            },
            DaemonError::Other {
                message: "?".to_string(),
            },
        ];
        for error in all {
            let class = classify(&error);
            assert!(
                (1..=5).contains(&class.code()),
                "{error} classified as {class:?}"
            );
        }
    }

    /// The interesting distinctions, spelled out. If these collapse, the
    /// vocabulary was thrown away and GDB can no longer tell "stop asking" from
    /// "try again".
    #[test]
    fn the_classes_tell_apart_what_gdb_acts_on_differently() {
        assert_eq!(
            classify(&DaemonError::NotImplemented {
                operation: "flash".to_string()
            }),
            RspClass::Unsupported
        );
        assert_eq!(
            classify(&DaemonError::BreakpointSlotExhausted),
            RspClass::ResourceConflict
        );
        assert_eq!(
            classify(&DaemonError::BreakpointAlreadySet { addr: 0x1000 }),
            RspClass::ResourceConflict,
            "the address is the finite resource, and it is taken"
        );
        assert_eq!(classify(&DaemonError::ChannelClosed), RspClass::Link);
        assert_eq!(
            classify(&DaemonError::Firmware {
                status: FirmwareStatus::SafetyInterlock,
                tunnel: 1,
                opcode: 0x2C,
                message: "interlock".to_string(),
            }),
            RspClass::SafetyInterlock
        );
    }

    #[test]
    fn the_reply_is_the_rsp_shape() {
        assert_eq!(reply(&DaemonError::ChannelClosed), "E05");
        assert_eq!(
            reply(&DaemonError::NotImplemented {
                operation: "x".to_string()
            }),
            "E03"
        );
    }

    #[test]
    fn last_error_says_so_when_there_has_been_none() {
        let channel = LastError::default();
        assert!(channel.text().contains("no error"));
    }
}
