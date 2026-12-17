// SPDX-License-Identifier: BSD-3-Clause
//! Cortex-M GDB adapter built on the shared `probex-cortex` engine.

pub mod gdb;
mod target;

pub use gdb::{FlashEvent, Target};
pub use target::ProfileGdbExt;
