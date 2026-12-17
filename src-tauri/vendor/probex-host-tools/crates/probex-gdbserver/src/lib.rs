// SPDX-License-Identifier: BSD-3-Clause

//! A GDB Remote Serial Protocol server that translates into daemon calls.
//!
//! **Thin, and the thinness is a requirement rather than a compliment.** Every
//! question this program has to answer about the target is one the daemon has
//! already answered: whether the hart is stopped, why it stopped, what
//! registers exist, whether a write landed. What is left for this layer is
//! translation - RSP's vocabulary on one side, the daemon's typed contract on
//! the other - and the moment it starts *deciding* something, there are two
//! places that decide it.
//!
//! ## What it does not do
//!
//! * **No stop polling of its own.** `DAEMON-DESIGN.md` §1.1 gives the daemon
//!   the question "is the target stopped". A 15 ms read timeout with a poll
//!   inside it is what the component this replaces did, and it produces two
//!   judges on two different clocks - so the moment GDB sees a stop and the
//!   moment the daemon believes one drift apart. §6.5's latency bound only
//!   holds while there is one judge.
//! * **No register table.** `TargetDescription` is the only definition
//!   (`CONTRACTS.md` §4), and this renders it into `target.xml`. A local table
//!   would be a second definition, and the way it shows up is a name in GDB
//!   that does not match - which looks like a GDB bug.
//! * **No breakpoint bookkeeping.** Trigger slots and `ebreak` patches are
//!   single resources and belong to the daemon (`DAEMON-DESIGN.md` §7.3). This
//!   forwards `Z`/`z` and remembers only *what kind GDB asked for*, because
//!   that is what the stop reply has to annotate and nothing else knows it.
//! * **No USB.** It reaches the probe through the daemon or not at all, which
//!   is enforced by the dependency graph rather than by convention
//!   (`gate_frontend_dependencies`).
//! * **No flash implementation.** `vFlash*` is forwarded to the daemon's
//!   transaction so that `load` works in an IDE; the programming is the
//!   daemon's.
//! * **No spawning.** A missing daemon is a typed error with a command in it
//!   (`DAEMON-DESIGN.md` §10.1); starting one here would make "is it running" a
//!   question that changes its own answer.

pub use probex_targets as boards;
pub mod commands;
pub mod errors;
pub mod flash;
pub mod monitor;
pub mod points;
pub mod registers;
pub mod script;
pub mod server;
pub mod session;
pub mod stopmap;
pub mod wire;

pub mod script_host;

/// Backwards-compatible path for downstream callers that used the old module name.
pub mod script_lang {
    pub use probex_script::lang::*;
}
pub use rsp;

#[cfg(feature = "cortex-m")]
pub use probex_cortex as cortex;
#[cfg(feature = "cortex-m")]
pub mod cortex_gdb;
