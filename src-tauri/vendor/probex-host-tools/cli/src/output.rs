// SPDX-License-Identifier: BSD-3-Clause

//! Turning answers into something a person reads.
//!
//! **The first column is the stable part** (`CLI-DESIGN.md` §4). A human reads
//! the sentence and a script greps the first column; both work only if exactly
//! one of the two is fixed in place, and the first column is the one that can be
//! fixed without forbidding the sentence.

use std::cell::RefCell;
use std::fmt;
use std::io::Write as IoWrite;

use probex_core::{HardwareTriggerCounts, RiscvJtagDtm};
use probex_proto::{
    Attribution, ClientError, DmDescription, IpcResponse, MemoryReadMethod, NativeDebugOperation,
    StopReason, StopSnapshot, TransportType,
};

use crate::exit::Failure;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Text,
    Json,
    Jsonl,
}

thread_local! {
    static CAPTURE: RefCell<Option<String>> = const { RefCell::new(None) };
}

pub fn capturing() -> bool {
    CAPTURE.with(|capture| capture.borrow().is_some())
}

/// Begin capturing command output for a structured transport mode.
pub fn begin_capture() {
    CAPTURE.with(|capture| *capture.borrow_mut() = Some(String::new()));
}

/// Finish capture and return everything written through `out!`/`outln!`.
pub fn finish_capture() -> String {
    CAPTURE.with(|capture| capture.borrow_mut().take().unwrap_or_default())
}

pub fn emit(args: fmt::Arguments<'_>, newline: bool) {
    let captured = CAPTURE.with(|capture| {
        let mut capture = capture.borrow_mut();
        if let Some(output) = capture.as_mut() {
            output.push_str(&format!("{args}"));
            if newline {
                output.push('\n');
            }
            true
        } else {
            false
        }
    });
    if captured {
        return;
    }
    let stdout = std::io::stdout();
    let mut stdout = stdout.lock();
    let _ = if newline {
        writeln!(stdout, "{args}")
    } else {
        write!(stdout, "{args}")
    };
    let _ = stdout.flush();
}

/// Write one line to stdout, or to the active JSON capture buffer.
#[macro_export]
macro_rules! outln {
    () => {
        $crate::output::emit(format_args!(""), true)
    };
    ($($arg:tt)*) => {
        $crate::output::emit(format_args!($($arg)*), true)
    };
}

/// Write to stdout, or to the active JSON capture buffer.
#[macro_export]
macro_rules! out {
    () => {
        $crate::output::emit(format_args!(""), false)
    };
    ($($arg:tt)*) => {
        $crate::output::emit(format_args!($($arg)*), false)
    };
}

/// An address, printed the same way everywhere.
pub struct Hex(pub u32);

impl std::fmt::Display for Hex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#010x}", self.0)
    }
}

/// A classic hex dump: 16 bytes a line, offset, hex, then the printable ones.
///
/// **The ASCII column is not decoration.** Half of what a person reads out of
/// target memory is text, and a dump without it makes finding the string the
/// slowest part of the job.
pub fn hex_dump(base: u32, data: &[u8]) {
    for (row, chunk) in data.chunks(16).enumerate() {
        let offset = base.wrapping_add((row * 16) as u32);
        let mut hex = String::with_capacity(48);
        let mut text = String::with_capacity(16);
        for (i, byte) in chunk.iter().enumerate() {
            if i == 8 {
                hex.push(' ');
            }
            hex.push_str(&format!("{byte:02x} "));
            text.push(if byte.is_ascii_graphic() || *byte == b' ' {
                *byte as char
            } else {
                '.'
            });
        }
        crate::outln!("{}  {hex:<49} |{text}|", Hex(offset));
    }
}

/// An answer that should not have arrived.
///
/// **A wrong reply is a protocol defect, and saying so is more useful than
/// printing its payload.** With one outstanding request at a time, a reply of
/// the wrong shape means the two ends disagree about what was asked - which is
/// a thing to fix, not a thing to format.
pub fn unexpected(operation: &str, response: &IpcResponse) -> Failure {
    Failure::from(ClientError::InvalidResponse).context(format!(
        "{operation} was answered with something else ({})",
        match response {
            IpcResponse::Error { .. } => "an error",
            _ => "a different reply",
        }
    ))
}

/// Print bytes read from an RTT channel (UTF-8 text as-is, binary as hex).
pub fn print_rtt_bytes(data: &[u8]) {
    if data.is_empty() {
        crate::outln!("nothing waiting on that channel");
        return;
    }
    match std::str::from_utf8(data) {
        Ok(text) => crate::out!("{text}"),
        Err(_) => crate::outln!(
            "{}",
            data.iter().map(|b| format!("{b:02x}")).collect::<String>()
        ),
    }
    if !data.ends_with(b"\n") {
        crate::outln!();
    }
}

#[derive(serde::Serialize)]
pub struct CoreInfo<'a> {
    pub device: Option<&'a str>,
    pub hart: u32,
    pub transport: TransportType,
    pub clock_hz: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wch: Option<probex_proto::WchLink>,
    pub xlen: u8,
    pub flen: Option<u16>,
    pub misa: Option<u64>,
    pub isa_extensions: Option<String>,
    pub debug_transport_module: Option<RiscvJtagDtm>,
    pub debug_module: Option<DmDescription>,
    pub hardware_triggers: Option<HardwareTriggerCounts>,
    pub sba_access_widths_bits: Option<Vec<u16>>,
    pub probe_memory_methods: Option<Vec<MemoryReadMethod>>,
    pub probe_native_operations: Option<&'a [NativeDebugOperation]>,
}

impl CoreInfo<'_> {
    pub fn print(&self, human: bool) -> Result<(), Failure> {
        if !human {
            let json = serde_json::to_string_pretty(self).map_err(|error| {
                Failure::usage(format!("formatting core capabilities: {error}"))
            })?;
            crate::outln!("{json}");
            return Ok(());
        }

        let device = self.device.unwrap_or("Generic RISC-V target");
        let transport = match self.transport {
            TransportType::Jtag4Wire => "JTAG",
            TransportType::Cjtag2WireOscan1 => "cJTAG",
            TransportType::WchSdi => "WCH SDI",
            TransportType::WchRvswd => "WCH RVSWD",
        };
        let clock = format!("{:.6}", f64::from(self.clock_hz) / 1_000_000.0);
        let clock = clock.trim_end_matches('0').trim_end_matches('.');
        crate::outln!("{device} · hart {}", self.hart);
        if let Some(link) = self.wch {
            field("WCH link", link);
        }
        field("Architecture", format_args!("RV{}", self.xlen));
        if let Some(core) = self.hardware_triggers.as_ref().and_then(|t| t.wch_core) {
            field("WCH chip ID", format_args!("{:#010x}", core.chip_id));
            field("marchid", format_args!("{:#010x}", core.marchid));
            field("mimpid", format_args!("{:#010x}", core.mimpid));
            if core.execution_only() {
                field("Trigger profile", "Execution only (hardware tested)");
            } else if core.execution_and_data() {
                field("Trigger profile", "Execution and data (hardware tested)");
            }
        }
        if let Some(flags) = &self.isa_extensions {
            field("ISA flags", flags);
        }
        if let Some(flen) = self.flen {
            field("Floating point", format_args!("{flen} bits"));
        }
        field("Debug link", format_args!("{transport} · {clock} MHz"));
        if let Some(dtm) = &self.debug_transport_module {
            crate::outln!("\nDebug Transport Module");
            if let Some(idcode) = dtm.tap_idcode {
                field("TAP IDCODE", format_args!("{idcode:#010x}"));
            }
            field("DTM version", dtm.version);
            field("DMI address", format_args!("{} bits", dtm.dmi_address_bits));
            field("Idle clocks", dtm.idle_cycles);
        }

        crate::outln!("\nDebug Module");
        if let Some(dm) = self.debug_module {
            match dm.version {
                2 => field("Specification", "RISC-V Debug 0.13"),
                3 => field("Specification", "RISC-V Debug 1.0"),
                version => field("Version code", version),
            }
            if dm.sbasize > 0 {
                field("SBA address", format_args!("{} bits", dm.sbasize));
                if let Some(widths) = self
                    .sba_access_widths_bits
                    .as_deref()
                    .filter(|widths| !widths.is_empty())
                {
                    let widths: Vec<_> = widths.iter().map(u16::to_string).collect();
                    field("SBA access", format_args!("{} bits", widths.join(" / ")));
                }
            } else {
                field("SBA", "Unavailable");
            }
            field("Hart selector", format_args!("{} bits", dm.hartsel_bits));
            field("Program buffer", format_args!("{} words", dm.progbufsize));
            field("Abstract data", format_args!("{} words", dm.datacount));
            field(
                "Memory patching",
                if dm.can_patch_memory {
                    "Supported"
                } else {
                    "Unavailable"
                },
            );
        } else {
            crate::outln!("  Unavailable");
        }

        crate::outln!("\nHardware triggers");
        if let (Some(dm), Some(triggers)) = (self.debug_module, &self.hardware_triggers) {
            field(
                "Shared slots",
                format_args!(
                    "{} total · {} available",
                    dm.trigger_slots, triggers.available_slots
                ),
            );
            let total_label = if triggers.unprobed_slots == 0 {
                "total"
            } else {
                "verified"
            };
            let total = &triggers.capacity;
            let available = &triggers.available;
            for (label, capacity, free) in [
                (
                    "Breakpoints",
                    total.breakpoint_slots,
                    available.breakpoint_slots,
                ),
                (
                    "Watchpoint read",
                    total.read_watchpoint_slots,
                    available.read_watchpoint_slots,
                ),
                (
                    "Watchpoint write",
                    total.write_watchpoint_slots,
                    available.write_watchpoint_slots,
                ),
                (
                    "Watchpoint R/W",
                    total.access_watchpoint_slots,
                    available.access_watchpoint_slots,
                ),
            ] {
                field(
                    label,
                    format_args!("{capacity} {total_label} · {free} available"),
                );
            }
            if triggers.unprobed_slots != 0 {
                field("Unprobed slots", triggers.unprobed_slots);
            }
        } else {
            crate::outln!("  Unavailable");
        }

        crate::outln!("\nProbe firmware operations");
        if let Some(methods) = self
            .probe_memory_methods
            .as_deref()
            .filter(|methods| !methods.is_empty())
        {
            let labels: Vec<_> = methods
                .iter()
                .map(|method| match method {
                    MemoryReadMethod::Sba => "SBA",
                    MemoryReadMethod::ProgramBuffer => "Program buffer",
                    MemoryReadMethod::Abstract => "Abstract memory",
                })
                .collect();
            field("Memory methods", labels.join(" · "));
        }
        match self.probe_native_operations {
            Some([]) => crate::outln!("  None advertised on this debug link"),
            Some(operations) => print_operation_groups(operations),
            None => crate::outln!("  Capability report unavailable"),
        }
        Ok(())
    }
}

fn field(label: &str, value: impl std::fmt::Display) {
    crate::outln!("  {label:<17} {value}");
}

fn print_operation_groups(operations: &[NativeDebugOperation]) {
    use NativeDebugOperation::*;
    let groups: &[(&str, &[(NativeDebugOperation, &str)])] = &[
        (
            "Run control",
            &[
                (Halt, "Halt"),
                (Resume, "Resume"),
                (Step, "Step"),
                (WaitForStop, "Wait for stop"),
            ],
        ),
        (
            "Core state",
            &[(CoreStatus, "Status"), (StopSnapshot, "Stop snapshot")],
        ),
        ("Triggers", &[(TriggerCandidates, "Candidates")]),
        (
            "Breakpoints",
            &[
                (GuardedInstructionPatch, "Guarded patch"),
                (StepPastOwnedBreakpoint, "Step past breakpoint"),
                (HardwarePointInventory, "Hardware point inventory"),
                (InstallHardwarePoint, "Install"),
                (RemoveHardwarePoint, "Remove"),
            ],
        ),
        (
            "DM",
            &[
                (WaitStopSnapshot, "Wait + snapshot"),
                (DmReadv, "Read vector"),
                (DmWalk, "Walk"),
            ],
        ),
        ("Receipts", &[(OperationResult, "Operation result")]),
    ];
    for (group, entries) in groups {
        let labels: Vec<_> = entries
            .iter()
            .filter_map(|(op, label)| operations.contains(op).then_some(*label))
            .collect();
        if !labels.is_empty() {
            field(group, labels.join(" · "));
        }
    }
}

pub fn print_stop_snapshot(snapshot: StopSnapshot, human: bool) {
    if !human {
        print_plain_stop_snapshot(snapshot);
        return;
    }

    crate::outln!("Hart {} · {:?}", snapshot.hart, snapshot.state);
    let Some(stop) = snapshot.stop else {
        crate::outln!("  No recorded stop");
        return;
    };
    let event = stop.event;
    if let Some(pc) = event.pc {
        field("PC", format_args!("{pc:#010x}"));
    }
    field(
        "Reason",
        match event.reason {
            StopReason::TriggerHit => "Trigger hit",
            StopReason::EBreak => "EBREAK",
            StopReason::HaltRequest => "Halt request",
            StopReason::SingleStep => "Single step",
            StopReason::TargetReset => "Target reset",
            StopReason::NotRecorded => "Not recorded",
        },
    );
    field("Stop ID", stop.id);
    match event.attribution {
        Attribution::Attributed {
            point,
            slot: Some(slot),
        } => {
            field(
                "Attribution",
                format_args!("Point {point} · trigger slot {slot}"),
            );
        }
        Attribution::Attributed { point, slot: None } => {
            field("Attribution", format_args!("Point {point}"));
        }
        Attribution::Inferred { point, access } => {
            field("Attribution", format_args!("Point {point} (inferred)"));
            if let Some(access) = access {
                let kind = match (access.read, access.write) {
                    (true, false) => "Read",
                    (false, true) => "Write",
                    (true, true) => "Read / write",
                    (false, false) => "Access",
                };
                field(
                    "Access",
                    format_args!("{kind} · {} bytes at {:#x}", access.size, access.address),
                );
            }
        }
        Attribution::Ambiguous { candidates } => {
            field(
                "Attribution",
                format_args!("Multiple candidates {candidates:?}"),
            );
        }
        Attribution::Stolen => field("Attribution", "Trigger slot changed"),
        Attribution::Unavailable if event.reason == StopReason::TriggerHit => {
            field("Attribution", "Unavailable");
        }
        Attribution::Unavailable => {}
    }
    if let Some(cycle) = event.cycle {
        field("Target cycle", cycle);
    }
    if let Some(revision) = snapshot.context_revision {
        field("Context revision", revision);
    }
    field("Session time", format_args!("{} ns", event.at));
}

fn print_plain_stop_snapshot(snapshot: StopSnapshot) {
    crate::outln!("hart {} state {:?}", snapshot.hart, snapshot.state);
    if let Some(revision) = snapshot.context_revision {
        crate::outln!("context-revision {revision}");
    }
    if let Some(stop) = snapshot.stop {
        let event = stop.event;
        crate::outln!(
            "stop-id {} reason {:?} time-ns {}",
            stop.id,
            event.reason,
            event.at
        );
        if let Some(pc) = event.pc {
            crate::outln!("pc {pc:#010x}");
        }
        if let Some(cycle) = event.cycle {
            crate::outln!("cycle {cycle}");
        }
        crate::outln!("attribution {:?}", event.attribution);
    } else {
        crate::outln!("no recorded stop");
    }
}
