// SPDX-License-Identifier: BSD-3-Clause

//! Session-scoped RV32 data watchpoints.

use clap::{Subcommand, ValueEnum};
use probex_proto::{BreakpointKind, IpcRequest, IpcResponse, WatchpointOptions};

use crate::dispatch::hex_word;
use crate::exit::Failure;
use crate::output::{self, Hex};
use crate::session::Session;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
#[allow(clippy::enum_variant_names)]
pub enum Access {
    Read,
    Write,
    /// Match either a read or a write.
    Access,
}

impl From<Access> for BreakpointKind {
    fn from(access: Access) -> Self {
        match access {
            Access::Read => Self::WatchRead,
            Access::Write => Self::WatchWrite,
            Access::Access => Self::WatchAccess,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Subcommand)]
pub enum Watch {
    /// Install a CPU data watchpoint beginning at the hex address.
    Set {
        #[arg(value_parser = hex_word)]
        addr: u32,
        #[arg(long, value_enum, default_value = "write")]
        access: Access,
        /// Number of address bytes in the watched interval.
        #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u32).range(1..))]
        length: u32,
        /// CPU access width in bytes (0 = any; 1, 2, 4, 8 subject to hardware).
        #[arg(long, default_value_t = 0)]
        access_size: u8,
        /// Optional hex data value to compare on a matching access.
        #[arg(long, value_parser = hex_word)]
        value: Option<u32>,
        /// Ignored data bits, in hex. With a value and no mask, every bit must match.
        #[arg(long, requires = "value", value_parser = hex_word)]
        value_mask: Option<u32>,
    },
    /// List this session's watchpoints and their slots on the selected hart.
    List,
    /// Report comparator capabilities. Halt the target before the first probe.
    Caps,
    /// Clear the session's watchpoint at this hex address.
    Clear {
        #[arg(value_parser = hex_word)]
        addr: u32,
    },
}

impl Watch {
    pub fn validate(&self) -> Result<(), Failure> {
        if let Self::Set {
            addr,
            length,
            access_size,
            ..
        } = self
        {
            if !matches!(access_size, 0 | 1 | 2 | 4 | 8) {
                return Err(Failure::usage(
                    "watch --access-size accepts 0, 1, 2, 4 or 8 bytes",
                ));
            }
            if addr.checked_add(length - 1).is_none() {
                return Err(Failure::usage(
                    "watch interval exceeds the RV32 address space",
                ));
            }
        }
        Ok(())
    }

    pub fn run(self, session: &mut Session, one_shot: bool) -> Result<(), Failure> {
        let id = session.id();
        match self {
            Self::Set {
                addr,
                access,
                length,
                access_size,
                value,
                value_mask,
            } => {
                let options = WatchpointOptions {
                    access_size,
                    length,
                    value,
                    value_mask: value_mask.unwrap_or(0),
                };
                match session.ask(&IpcRequest::SetWatchpoint {
                    session: id,
                    kind: access.into(),
                    addr,
                    options,
                })? {
                    IpcResponse::BreakpointId { id } => {
                        crate::outln!(
                            "watchpoint {id} at {} ({access:?}, {length} address bytes)",
                            Hex(addr)
                        );
                        if one_shot {
                            crate::outln!(
                                "Use shell or run to retain the watchpoint across commands."
                            );
                        }
                    }
                    other => return Err(output::unexpected("set_watchpoint", &other)),
                }
            }
            Self::List => {
                let points = list(session)?;
                if points.is_empty() {
                    crate::outln!("no watchpoints");
                    return Ok(());
                }
                let entries = match session.ask(&IpcRequest::ListBreakpoints { session: id })? {
                    IpcResponse::Breakpoints { breakpoints } => breakpoints,
                    other => return Err(output::unexpected("list_breakpoints", &other)),
                };
                for (addr, options, slots) in points {
                    let (_, kind, enabled) = entries
                        .iter()
                        .find(|(a, _, _)| *a == addr)
                        .ok_or_else(|| Failure::from(probex_proto::ClientError::InvalidResponse))?;
                    let access = match kind {
                        BreakpointKind::WatchRead => "read",
                        BreakpointKind::WatchWrite => "write",
                        BreakpointKind::WatchAccess => "access",
                        _ => return Err(Failure::from(probex_proto::ClientError::InvalidResponse)),
                    };
                    let value = options
                        .value
                        .map(|v| {
                            format!(" value={} ignore-mask={}", Hex(v), Hex(options.value_mask))
                        })
                        .unwrap_or_default();
                    crate::outln!(
                        "{} {access} length={} access-size={} slots={slots} {}{value}",
                        Hex(addr),
                        options.length,
                        options.access_size,
                        if *enabled { "enabled" } else { "disabled" }
                    );
                }
            }
            Self::Caps => {
                let capabilities =
                    match session.ask(&IpcRequest::ProbeWatchpointCapabilities { session: id })? {
                        IpcResponse::WatchpointCapabilities { capabilities } => capabilities,
                        other => {
                            return Err(output::unexpected("probe_watchpoint_capabilities", &other))
                        }
                    };
                crate::outln!(
                    "{} total slots, {} with known capabilities",
                    capabilities.slot_count,
                    capabilities.slots.len()
                );
                for slot in capabilities.slots {
                    crate::outln!("slot {} access-sizes={:?} address-match-codes={:?} data-match={} timing-after={} chain={} max-napot-bytes={}",
                        slot.index, slot.access_sizes, slot.address_matches, slot.data_match, slot.timing_after, slot.chain, slot.max_napot_bytes);
                }
            }
            Self::Clear { addr } => {
                // The runtime shares ClearBreakpoint with execution breakpoints.
                if !list(session)?.iter().any(|(a, _, _)| *a == addr) {
                    return Err(Failure::usage(format!(
                        "no session watchpoint at {}",
                        Hex(addr)
                    )));
                }
                session.ok(&IpcRequest::ClearBreakpoint { session: id, addr })?;
                crate::outln!("cleared watchpoint at {}", Hex(addr));
            }
        }
        Ok(())
    }
}

fn list(session: &mut Session) -> Result<Vec<(u32, WatchpointOptions, usize)>, Failure> {
    match session.ask(&IpcRequest::ListWatchpoints {
        session: session.id(),
    })? {
        IpcResponse::Watchpoints { points } => Ok(points),
        other => Err(output::unexpected("list_watchpoints", &other)),
    }
}
