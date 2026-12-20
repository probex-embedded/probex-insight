// SPDX-License-Identifier: BSD-3-Clause

//! The `monitor` commands, as a closed set of six.
//!
//! **RSP has no packet for "reset the target".** `qRcmd` is the only way to
//! express one, so it is not optional - and it is also the place a server grows
//! a second command line. The component this replaces had `reset
//! halt/run/init`, `info`, `info detail`, `flash info`, `watch stop`, `rtt`,
//! `status`, `version`, and the commands grew one request at a time.
//!
//! So the set is closed and small enough to hold in view: a reset in three
//! forms, three ways to look at the session. **Adding one goes through an ADR**
//! - not because six is a magic number, but because the cost of a monitor
//!   command is not "one more command": it is that the closed set stops looking
//!   closed, and the next person adds the seventh without noticing there was a
//!   rule.
//!
//! `reset init` is implemented by the target script (ADR 0008).

use std::fmt;

/// The closed set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MonitorCommand {
    /// Reset and stay stopped.
    ResetHalt,
    /// Reset and run.
    ResetRun,
    /// Reset by a named profile.
    ///
    /// The id, its class, its preconditions and the values a `SocWrite` writes
    /// are **target knowledge**, which `CONTRACTS.md` §3.5 keeps out of the
    /// daemon. So expanding the id into a `ResetRequest` happens on this side -
    /// it is the one thing this component decides rather than translates.
    ResetProfile(String),
    /// The target's full state, including why it stopped.
    Status,
    /// Probe identity, firmware version, session state, transport.
    Info,
    /// The last typed daemon error, verbatim.
    LastError,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MonitorError {
    Unknown(String),
    MissingArgument(&'static str),
}

impl fmt::Display for MonitorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MonitorError::Unknown(line) => write!(
                f,
                "`{line}` is not one of this server's monitor commands. The set is closed: \
                 `reset halt`, `reset run`, `reset init`, `reset <profile>`, `status`, `info`, `last-error`."
            ),
            MonitorError::MissingArgument(name) => {
                write!(f, "`{name}` needs an argument")
            }
        }
    }
}

impl std::error::Error for MonitorError {}

/// The command names, for the reply that lists them.
pub const COMMANDS: [&str; 7] = [
    "reset halt",
    "reset run",
    "reset init",
    "reset <profile>",
    "status",
    "info",
    "last-error",
];

/// Parse one `monitor` line.
///
/// Whitespace-separated and case-sensitive, because `reset HALT` working and
/// `RESET halt` not would be a rule nobody could remember.
pub fn parse(line: &str) -> Result<MonitorCommand, MonitorError> {
    let trimmed = line.trim();
    let mut words = trimmed.split_whitespace();
    let Some(head) = words.next() else {
        return Err(MonitorError::Unknown(trimmed.to_string()));
    };
    let argument = words.next();

    match (head, argument) {
        ("reset", Some("halt")) => Ok(MonitorCommand::ResetHalt),
        ("reset", Some("run")) => Ok(MonitorCommand::ResetRun),
        ("reset", Some(profile)) => Ok(MonitorCommand::ResetProfile(profile.to_string())),
        ("reset", None) => Err(MonitorError::MissingArgument("reset")),
        ("status", None) => Ok(MonitorCommand::Status),
        ("info", None) => Ok(MonitorCommand::Info),
        ("last-error", None) => Ok(MonitorCommand::LastError),
        _ => Err(MonitorError::Unknown(trimmed.to_string())),
    }
}

/// Decode the hex `qRcmd` carries.
///
/// The payload is hex-encoded *because* it is free text: the protocol's binary
/// escapes are for data, and monitor text would otherwise have to dodge `#`,
/// `$`, `}` and `*`.
pub fn decode_hex(payload: &str) -> Result<String, MonitorError> {
    let bytes = payload.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err(MonitorError::Unknown(payload.to_string()));
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let high = (pair[0] as char).to_digit(16);
        let low = (pair[1] as char).to_digit(16);
        match (high, low) {
            (Some(high), Some(low)) => out.push((high * 16 + low) as u8),
            _ => return Err(MonitorError::Unknown(payload.to_string())),
        }
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Encode text for an `O` output packet or a `qRcmd` reply.
#[must_use]
pub fn encode_hex(text: &str) -> String {
    text.bytes().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_three_reset_forms_are_distinguished() {
        assert_eq!(parse("reset halt"), Ok(MonitorCommand::ResetHalt));
        assert_eq!(parse("reset run"), Ok(MonitorCommand::ResetRun));
        assert_eq!(
            parse("reset hpm5100evk-soc"),
            Ok(MonitorCommand::ResetProfile("hpm5100evk-soc".to_string()))
        );
    }

    #[test]
    fn a_bare_reset_says_what_it_needs_rather_than_guessing() {
        assert_eq!(parse("reset"), Err(MonitorError::MissingArgument("reset")));
    }

    /// `reset init` is the command that used to exist with no meaning. It now
    /// parses as a *profile* named `init`, which is a thing a user can define -
    /// rather than a keyword the server pretends to understand.
    #[test]
    fn init_is_not_a_keyword() {
        assert_eq!(
            parse("reset init"),
            Ok(MonitorCommand::ResetProfile("init".to_string()))
        );
    }

    #[test]
    fn anything_outside_the_set_is_refused_with_the_set_named() {
        let error = parse("rtt start").unwrap_err();
        let text = error.to_string();
        assert!(text.contains("closed"), "{text}");
        assert!(
            text.contains("last-error"),
            "the reply should name the set: {text}"
        );
    }

    #[test]
    fn monitor_text_round_trips_through_hex() {
        let text = "reset halt";
        assert_eq!(decode_hex(&encode_hex(text)).unwrap(), text);
        assert!(decode_hex("abc").is_err(), "odd length is not hex text");
        assert!(decode_hex("zz").is_err());
    }
}
