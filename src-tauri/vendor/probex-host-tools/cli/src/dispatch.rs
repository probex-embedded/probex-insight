// SPDX-License-Identifier: BSD-3-Clause

//! One dispatch table, two front doors.
//!
//! `main.rs` gets its arguments from `clap` and `shell.rs` splits a line of
//! text, and **both produce an [`Invocation`]** - so there is exactly one place
//! that decides what a command does. Two dispatch tables would be the "two
//! sets" problem this repository keeps removing, in the one component where it
//! is easiest to create by accident: the shell looks like a separate feature
//! and is really the same commands with a different parser.

use std::path::PathBuf;

use probex_proto::ResetKind;

use crate::commands::{self, RamMethod, Reset, Rtt, Target};
use crate::context::{self, Options};
use crate::exit::Failure;
use crate::session::Session;
use probex_runtime::CoreControl;

/// What a command line asked for.
///
/// **The set is `CLI-DESIGN.md` §3's table and nothing else.** `shell` cannot
/// reach a command the one-shot mode cannot, because both go through this enum
/// - which is what makes "the closed set" a property of the program rather than
///   a promise in a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Invocation {
    Help(String),
    Probes,
    Sessions,
    ProbeInfo,
    Devices,
    Connect,
    Gpio(crate::gpio::Gpio),
    Status,
    CoreInfo,
    Read {
        addr: u32,
        len: u32,
    },
    PrimitiveRead(Vec<probex_core::PrimitiveRead>),
    PeriodicDump(crate::periodic::Options),
    RamSpeed {
        addr: u32,
        len: u32,
        method: RamMethod,
        runs: u32,
    },
    Write {
        addr: u32,
        bytes: Vec<u8>,
    },
    ScanBatch(crate::scan_batch::Batch),
    Scan {
        bits: u8,
        tms: u64,
        tdi: u64,
    },
    Regs {
        names: Vec<String>,
    },
    RegsWrite {
        writes: Vec<(String, u32)>,
    },
    Watch(crate::watch::Watch),
    Halt(Options),
    StopSnapshot(Options),
    WaitStop {
        opts: Options,
        timeout_ms: u32,
    },
    Resume {
        if_stop: Option<u64>,
    },
    Step {
        opts: Options,
        n: u32,
    },
    Reset {
        kind: ResetKind,
        halt: bool,
    },
    Break {
        addr: u32,
        hardware: bool,
    },
    Unbreak {
        addr: u32,
    },
    Breaks,
    Flash {
        image: PathBuf,
        base: u64,
        verify: bool,
        board: String,
    },
    Rtt(Rtt),
}

impl Invocation {
    pub fn uses_target(&self) -> bool {
        !matches!(
            self,
            Self::Help(_)
                | Self::Probes
                | Self::Sessions
                | Self::ProbeInfo
                | Self::Devices
                | Self::Gpio(_)
        )
    }
}

/// Run one invocation.
///
/// `one_shot` is not a behaviour switch - the commands do the same thing either
/// way. It is passed to the one command whose *consequence* differs: a
/// breakpoint set by a process that is about to exit is gone a moment later,
/// and saying so is the difference between a surprise and a documented one.
pub fn run(
    target: &Target,
    held: &mut Option<Session>,
    one_shot: bool,
    invocation: Invocation,
) -> Result<(), Failure> {
    if target.observe
        && !matches!(
            &invocation,
            Invocation::Help(_)
                | Invocation::Sessions
                | Invocation::Probes
                | Invocation::Devices
                | Invocation::Connect
                | Invocation::Status
                | Invocation::Read { .. }
                | Invocation::CoreInfo
                | Invocation::Regs { .. }
        )
    {
        return Err(Failure::usage(
            "--observe only supports discovery, connect, status, core-info, read and regs",
        ));
    }
    match &invocation {
        Invocation::Help(_)
        | Invocation::Sessions
        | Invocation::Probes
        | Invocation::ProbeInfo
        | Invocation::Devices
        | Invocation::Gpio(_)
        | Invocation::Connect => {}
        Invocation::ScanBatch(_) if !target.raw => {
            return Err(Failure::usage("scan-batch requires --mode raw"))
        }
        Invocation::Scan { .. } if !target.raw => {
            return Err(Failure::usage("scan requires --mode raw"));
        }
        Invocation::Scan { .. } | Invocation::ScanBatch(_) => {}
        _ if target.raw => return Err(Failure::usage("target commands require --mode direct")),
        _ => {}
    }
    match invocation {
        Invocation::Help(help) => {
            crate::out!("{help}");
            Ok(())
        }
        Invocation::Probes => commands::probes(target),
        Invocation::Sessions => {
            let mut client = target.make_client()?;
            if !client.is_daemon() {
                return Err(Failure::usage(
                    "sessions requires probexd. Start probexd and use --daemon required",
                ));
            }
            let sessions = client.list_sessions()?;
            crate::outln!("{}", serde_json::json!({"sessions":sessions}));
            Ok(())
        }
        Invocation::ProbeInfo => commands::probe_info(target, held),
        Invocation::Devices => crate::connect::devices(),
        Invocation::Connect => commands::connect(target, held),
        Invocation::Gpio(_) if held.is_some() => Err(Failure::usage(
            "run GPIO from a control-only command while this shell holds a debug session",
        )),
        Invocation::Gpio(action) => commands::gpio(target, action),
        Invocation::Status => commands::status(target, held),
        Invocation::CoreInfo => commands::core_info(target, held),
        Invocation::Read { addr, len } => commands::read(target, held, addr, len),
        Invocation::PrimitiveRead(ops) => {
            if !matches!(
                target.transport,
                probex_proto::TransportType::Jtag4Wire
                    | probex_proto::TransportType::Cjtag2WireOscan1
            ) {
                return Err(Failure::usage("primitive-read requires JTAG or cJTAG"));
            }
            let session = commands::session(held, target, false)?;
            let clock_hz = session.clock_hz();
            let (client, id) = session.runtime();
            let report = client.read_primitives(id, ops)?;
            let mut data = serde_json::json!(report);
            data["clock_hz"] = clock_hz.into();
            data["requests_s"] =
                (report.results.len() as f64 * 1e9 / report.elapsed_ns.max(1) as f64).into();
            crate::outln!("{data}");
            Ok(())
        }
        Invocation::PeriodicDump(options) => crate::periodic::run(target, held, options),
        Invocation::RamSpeed {
            addr,
            len,
            method,
            runs,
        } => commands::ram_speed(target, held, addr, len, method, runs),
        Invocation::Write { addr, bytes } => commands::write(target, held, addr, &bytes),
        Invocation::ScanBatch(batch) => batch.run(target, held),
        Invocation::Scan { bits, tms, tdi } => commands::scan(target, held, bits, tms, tdi),
        Invocation::Regs { names } => commands::regs(target, held, &names),
        Invocation::RegsWrite { writes } => commands::write_registers(target, held, writes),
        Invocation::Watch(action) => commands::watch(target, held, action, one_shot),
        Invocation::Halt(opts) if !opts.enabled() => commands::halt(target, held),
        Invocation::Halt(opts) => context::run(target, held, opts, CoreControl::Halt),
        Invocation::StopSnapshot(opts) => {
            context::run(target, held, opts, CoreControl::StopSnapshot)
        }
        Invocation::WaitStop { timeout_ms, opts } => context::run(
            target,
            held,
            opts,
            CoreControl::WaitStop {
                after_stop_id: None,
                timeout: std::time::Duration::from_millis(u64::from(timeout_ms)),
            },
        ),
        Invocation::Resume { if_stop: Some(_) } if one_shot => Err(Failure::usage(
            "resume --if-stop requires the shell or run session that recorded the stop ID",
        )),
        Invocation::Resume { if_stop } => commands::resume(target, held, if_stop),
        Invocation::Step { n, opts } if !opts.enabled() => commands::step(target, held, n),
        Invocation::Step { n, opts } => context::run(
            target,
            held,
            opts,
            CoreControl::Step {
                count: n,
                if_stop_id: None,
            },
        ),
        Invocation::Reset { kind, halt } => {
            commands::reset(target, held, Reset::Kind { kind, halt })
        }
        Invocation::Break { addr, hardware } => {
            commands::set_breakpoint(target, held, addr, hardware, one_shot)
        }
        Invocation::Unbreak { addr } => commands::clear_breakpoint(target, held, addr),
        Invocation::Breaks => commands::breakpoints(target, held),
        Invocation::Flash {
            image,
            base,
            verify,
            board,
        } => commands::flash(target, held, &image, base, verify, &board),
        Invocation::Rtt(action) => commands::rtt(target, held, action),
    }
}

/// Parse an address, accepting the `0x` a person will type and the bare hex a
/// script will.
pub fn address(text: &str) -> Result<u32, Failure> {
    hex_word(text).map_err(|_| Failure::usage(format!("invalid 32-bit hex address '{text}'")))
}

/// Parse a register assignment for the RV32 batch-write command.
pub fn register_assignment(text: &str) -> Result<(String, u32), String> {
    let (name, value) = text.split_once('=').ok_or("expected NAME=HEX")?;
    if name.is_empty() {
        return Err("expected a register name before '='".into());
    }
    let value = hex_word(value)?;
    Ok((name.to_owned(), value))
}

/// Parse an RV32 hex word, with an optional conventional prefix.
pub fn hex_word(text: &str) -> Result<u32, String> {
    let digits = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .unwrap_or(text);
    u32::from_str_radix(digits, 16).map_err(|_| format!("invalid 32-bit hex value '{text}'"))
}

/// Parse hex bytes with optional whitespace, colons, commas, hyphens or underscores.
pub fn bytes(text: &str) -> Result<Vec<u8>, Failure> {
    if text.chars().any(|c| {
        !c.is_ascii_hexdigit() && !c.is_ascii_whitespace() && !matches!(c, ':' | ',' | '-' | '_')
    }) {
        return Err(Failure::usage(format!("invalid hex byte string '{text}'")));
    }
    let digits: String = text.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if digits.is_empty() || digits.len() % 2 != 0 {
        return Err(Failure::usage(format!(
            "`{text}` is not an even number of hex digits"
        )));
    }
    (0..digits.len() / 2)
        .map(|i| {
            u8::from_str_radix(&digits[i * 2..i * 2 + 2], 16)
                .map_err(|_| Failure::usage(format!("`{text}` is not hex")))
        })
        .collect()
}

/// Parse one of `CONTRACTS.md` §3.5's five mechanisms.
pub fn reset_kind(text: &str) -> Result<ResetKind, Failure> {
    match text {
        "ndm" => Ok(ResetKind::Ndm),
        "hart" => Ok(ResetKind::Hart),
        "tap" => Ok(ResetKind::Tap),
        "soft" => Ok(ResetKind::Soft),
        // `soc-write` needs the register values, which only a board profile
        // carries - and the profile directory is the gdbserver's, not this
        // crate's (`GDBSERVER-DESIGN.md` §4.2). Refused with the reason rather
        // than offered and then failing.
        "soc-write" => Err(Failure::usage(
            "`soc-write` needs the register values a board profile carries, and the profile \
             directory lives with probex-gdbserver. Use `probex-gdbserver`'s `monitor reset <profile>`.",
        )),
        other => Err(Failure::usage(format!(
            "`{other}` is not a reset mechanism. The set is closed: ndm, hart, tap, soft."
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A person types `0x`; a script does not. Both are the same number.
    #[test]
    fn an_address_is_the_same_with_or_without_the_prefix() {
        assert_eq!(address("0x200000").unwrap(), 0x20_0000);
        assert_eq!(address("200000").unwrap(), 0x20_0000);
        assert_eq!(address("0X200000").unwrap(), 0x20_0000);
        assert!(address("0xzz").is_err());
    }

    /// **Separators are accepted, not required.** A person pasting out of a
    /// hex dump gets spaces; refusing that teaches nothing.
    #[test]
    fn bytes_ignore_separators_and_refuse_half_a_byte() {
        assert_eq!(bytes("deadbeef").unwrap(), vec![0xde, 0xad, 0xbe, 0xef]);
        assert_eq!(bytes("de ad be ef").unwrap(), vec![0xde, 0xad, 0xbe, 0xef]);
        assert_eq!(bytes("de:ad:be:ef").unwrap(), vec![0xde, 0xad, 0xbe, 0xef]);
        assert!(
            bytes("deadbee").is_err(),
            "an odd digit count is half a byte"
        );
        assert!(bytes("").is_err());
        assert!(bytes("deadTYPO beef").is_err());
    }

    /// `CONTRACTS.md` §3.5's five mechanisms, minus the one this crate cannot
    /// express.
    #[test]
    fn the_reset_mechanisms_are_the_contracts() {
        assert_eq!(reset_kind("ndm").unwrap(), ResetKind::Ndm);
        assert_eq!(reset_kind("hart").unwrap(), ResetKind::Hart);
        assert_eq!(reset_kind("tap").unwrap(), ResetKind::Tap);
        assert_eq!(reset_kind("soft").unwrap(), ResetKind::Soft);
        assert!(reset_kind("soc-write").is_err());
        assert!(reset_kind("magic").is_err());
    }
}
