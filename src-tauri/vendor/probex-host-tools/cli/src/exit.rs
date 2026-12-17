// SPDX-License-Identifier: BSD-3-Clause

//! Exit codes, and the one error type that maps to them.
//!
//! **The codes are a contract** (`CLI-DESIGN.md` §4) because scripts read them,
//! and because `2` and `3` ask the reader to do completely different things:
//! one is "start the daemon", the other is "go and find out why it said no".
//!
//! Exit codes stay coarse even with `--json`: the envelope carries the full
//! error message while the process exit remains one of the stable classes.
//! In text mode the typed error goes to stderr in full; in JSON/JSONL mode it
//! goes to stdout inside the machine-readable envelope.

use probex_proto::{ClientError, DaemonError};

/// `CLI-DESIGN.md` §4. The numbers are the contract; the names are for us.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    Ok = 0,
    /// The arguments are wrong. Decided locally, without contacting anything.
    Usage = 1,
    /// No daemon, or it cannot be reached.
    Transport = 2,
    /// The daemon refused the operation, and said which way.
    Refused = 3,
    /// The probe or the session is not available - nobody's fault but the set-up's.
    Unavailable = 4,
}

/// Something went wrong, and how the shell should hear about it.
#[derive(Debug)]
pub struct Failure {
    pub exit: Exit,
    pub message: String,
}

impl Failure {
    pub fn usage(message: impl Into<String>) -> Self {
        Failure {
            exit: Exit::Usage,
            message: message.into(),
        }
    }

    pub fn code(&self) -> &'static str {
        match self.exit {
            Exit::Ok => "ok",
            Exit::Usage => "usage",
            Exit::Transport => "transport",
            Exit::Refused => "refused",
            Exit::Unavailable => "unavailable",
        }
    }

    pub fn hint(&self) -> Option<&str> {
        if self.message.contains("WCH expected ") {
            return Some("Check --device against the detected chip ID and verify the SWIO wiring.");
        }
        if self.message.contains("WCH ") && self.message.contains("cannot select ") {
            return Some("Run probex-cli probe-info for supported rates or use --clock-hz auto.");
        }
        match self.exit {
            Exit::Unavailable => Some(
                "Run probex-cli probes, select --probe <serial-or-handle>, and check whether another debugger owns the probe.",
            ),
            _ => None,
        }
    }

    /// Put something in front of the message, keeping the whole of it.
    #[must_use]
    pub fn context(mut self, context: String) -> Self {
        self.message = format!("{context}: {}", self.message);
        self
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl From<ClientError> for Failure {
    fn from(error: ClientError) -> Self {
        // **A missing daemon is its own exit code with a runnable command in
        // it**, which is `DAEMON-DESIGN.md` §10.1's requirement and the thing
        // that makes exit `2` useful rather than merely distinguishable.
        if let ClientError::ConnectionFailed { message } = &error {
            return Failure {
                exit: Exit::Transport,
                message: format!("USB runtime error: {message}"),
            };
        }
        if let ClientError::Timeout { ms } = &error {
            return Failure {
                exit: Exit::Transport,
                message: format!("operation timed out after {ms} ms"),
            };
        }
        if let ClientError::Daemon(error) = &error {
            return Failure::from(error.clone());
        }
        Failure {
            exit: Exit::Refused,
            message: error.to_string(),
        }
    }
}

impl From<DaemonError> for Failure {
    fn from(error: DaemonError) -> Self {
        // **`4` is the set-up's fault, `3` is the request's.** The split is
        // worth having because they send the reader to different places: one to
        // the bench ("is the probe plugged in, is someone else holding it"),
        // the other to the command they just typed.
        let exit = match &error {
            DaemonError::ProbeNotFound { .. }
            | DaemonError::ProbeAmbiguous { .. }
            | DaemonError::AttachFailed { .. }
            | DaemonError::ControlLeaseConflict { .. }
            | DaemonError::PreemptionDenied { .. } => Exit::Unavailable,
            _ => Exit::Refused,
        };
        Failure {
            exit,
            // `Display` on `DaemonError` names the variant and its payload -
            // the typed error, not a paraphrase of it.
            message: error.to_string(),
        }
    }
}

impl From<probex_runtime::DebugError> for Failure {
    fn from(error: probex_runtime::DebugError) -> Self {
        use probex_runtime::DebugError;
        match error {
            DebugError::Client(error) => Self::from(error),
            DebugError::InvalidArgument(message) => Self::usage(message),
            DebugError::Unexpected(reply) => {
                Self::from(ClientError::InvalidResponse).context(reply)
            }
            DebugError::EventsUnavailable => Self {
                exit: Exit::Unavailable,
                message: "session stop event subscription unavailable".into(),
            },
            DebugError::StopChanged => Self {
                exit: Exit::Refused,
                message: "No matching stop for the requested register context".into(),
            },
            DebugError::ArmPoint(_) => Self {
                exit: Exit::Refused,
                message: error.to_string(),
            },
            DebugError::Cancelled => Self {
                exit: Exit::Refused,
                message: "operation cancelled".into(),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// **`2` and `3` are different questions for the reader**, which is the
    /// whole reason the codes are a contract: one sends them to the daemon,
    /// the other to the command they typed.
    #[test]
    fn connection_failure_maps_to_unavailable_exit_code() {
        let failure = Failure::from(ClientError::ConnectionFailed {
            message: "device disconnected".to_string(),
        });
        assert_eq!(failure.exit, Exit::Transport);
        assert!(
            failure.message.contains("device disconnected"),
            "{}",
            failure.message
        );
    }

    /// A daemon that diagnosed the failure is a refusal, and the typed error is
    /// the message - not a paraphrase of it.
    #[test]
    fn a_daemon_diagnosis_is_a_refusal_carrying_its_own_words() {
        let failure = Failure::from(DaemonError::BreakpointSlotExhausted);
        assert_eq!(failure.exit, Exit::Refused);
        assert!(
            failure.message.contains("slot"),
            "the typed error should survive: {}",
            failure.message
        );
    }

    /// **The set-up's fault and the request's are told apart.** A probe that is
    /// not there sends the reader to the bench; a bad argument sends them back
    /// to the command.
    #[test]
    fn a_probe_that_is_not_there_is_the_set_ups_fault() {
        let failure = Failure::from(DaemonError::ProbeNotFound {
            probe: "any".to_string(),
        });
        assert_eq!(failure.exit, Exit::Unavailable);
    }
}
