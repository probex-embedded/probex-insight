// SPDX-License-Identifier: BSD-3-Clause

//! Entry point: parse, dispatch, exit with a code a script can read.
//!
//! **It does not start a daemon.** A missing one is exit `2` with a command the
//! reader can run as-is (`DAEMON-DESIGN.md` §10.1); a frontend that spawned one
//! would make "is the daemon running" a question that changes its own answer,
//! and would put the knowledge of how to start it in a second place.

mod commands;
mod connect;
mod context;
#[cfg(feature = "cortex-m")]
mod cortex;
mod dispatch;
mod exit;
mod gpio;
mod output;
mod periodic;
mod scan_batch;
mod session;
mod shell;
mod watch;

use std::ffi::OsString;
use std::io::IsTerminal;
use std::path::PathBuf;

use clap::{CommandFactory, Parser, Subcommand, ValueEnum};
use probex_proto::{DaemonPolicy, TransportType};

use commands::{RamMethod, Rtt, Target};
use dispatch::Invocation;
use exit::{Exit, Failure};

#[derive(Parser)]
#[command(name = "probex-cli")]
#[command(about = "Inspect ProbeX and debug RISC-V targets over USB")]
#[command(
    after_help = "Run probex-cli in a terminal to choose a target. For automation, use --non-interactive with a command and connection options."
)]
#[command(version = probex_proto::host_version(env!("CARGO_PKG_VERSION")))]
struct Cli {
    /// Probe USB serial number, BUS:ADDR handle, or `any` for a single probe.
    #[arg(long, global = true, default_value = "any")]
    probe: String,

    /// Target board name or an unambiguous catalog part number.
    #[arg(long, global = true)]
    device: Option<String>,

    /// Which hart to debug.
    #[arg(long, global = true, default_value_t = 0)]
    hart: u32,

    /// Debug clock in Hz. Use auto or 0 for automatic selection. Fixed WCH rates must match exactly.
    #[arg(long, global = true, value_parser = probex_proto::parse_clock_hz)]
    clock_hz: Option<u32>,

    /// Physical debug interface.
    #[arg(long, global = true, value_enum, ignore_case = true)]
    transport: Option<Wire>,

    /// Output format. JSON/JSONL stdout is machine-readable and contains no prose.
    #[arg(long, global = true, value_enum, default_value_t = FormatArg::Text)]
    format: FormatArg,

    /// Compatibility alias for `--format json`.
    #[arg(long, global = true, conflicts_with = "format")]
    json: bool,

    /// Daemon selection: auto, required, off, or an explicit Unix socket path.
    #[arg(long, global = true, default_value = "auto")]
    daemon: String,

    /// Join an existing RISC-V daemon session without taking control.
    #[arg(long, global = true)]
    observe: bool,

    #[cfg(feature = "cortex-m")]
    /// Cortex-M AP index. Defaults to the part profile or 0.
    #[arg(long, global = true)]
    ap: Option<u8>,

    #[cfg(feature = "cortex-m")]
    /// Instruction-register bits of downstream TAPs put in BYPASS for Arm JTAG.
    #[arg(long, global = true)]
    bypass_ir_bits: Option<u8>,

    #[cfg(feature = "cortex-m")]
    /// Cortex-M SEGGER RTT control-block address in hex.
    #[arg(long, global = true, value_parser = dispatch::hex_word)]
    rtt_control_addr: Option<u32>,

    #[cfg(feature = "cortex-m")]
    /// Cortex-M processor name in a device profile, or a core-info hint without --device.
    #[arg(long, global = true)]
    processor: Option<String>,

    #[cfg(feature = "cortex-m")]
    /// Vendor when the bundled Cortex-M catalog has duplicate part names.
    #[arg(long, global = true)]
    vendor: Option<String>,

    #[cfg(feature = "cortex-m")]
    /// Local CMSIS device pack to use for a Cortex-M part.
    #[arg(long, global = true)]
    dfp: Option<PathBuf>,

    /// Use target commands or scan the TAP directly.
    #[arg(long, global = true, value_enum, default_value = "direct")]
    mode: Mode,

    /// Disable terminal prompts and run the supplied command or script.
    #[arg(long, global = true)]
    non_interactive: bool,

    #[command(subcommand)]
    command: Option<Command>,
}

impl Cli {
    fn interactive(&self) -> bool {
        !self.non_interactive
            && self.output_format() == output::Format::Text
            && std::io::stdin().is_terminal()
    }

    fn output_format(&self) -> crate::output::Format {
        if self.json {
            crate::output::Format::Json
        } else {
            self.format.output()
        }
    }

    fn command_name(&self) -> &'static str {
        match &self.command {
            Some(Command::Probes) => "probes",
            Some(Command::Sessions) => "sessions",
            Some(Command::ProbeInfo) => "probe-info",
            Some(Command::Devices) => "devices",
            Some(Command::Connect) => "connect",
            Some(Command::Status) => "status",
            Some(Command::CoreInfo) => "core-info",
            Some(Command::Read { .. }) => "read",
            Some(Command::PrimitiveRead { .. }) => "primitive-read",
            Some(Command::PeriodicDump(_)) => "periodic-dump",
            Some(Command::RamSpeed { .. }) => "ram-speed",
            Some(Command::Write { .. }) => "write",
            Some(Command::Scan { .. }) => "scan",
            Some(Command::ScanBatch { .. }) => "scan-batch",
            Some(Command::Regs { .. }) => "regs",
            Some(Command::RegsWrite { .. }) => "regs-write",
            Some(Command::Halt(_)) => "halt",
            Some(Command::StopSnapshot(_)) => "stop-snapshot",
            Some(Command::WaitStop { .. }) => "wait-stop",
            Some(Command::Resume { .. }) => "resume",
            Some(Command::Step { .. }) => "step",
            Some(Command::Reset { .. }) => "reset",
            Some(Command::Break { .. }) => "break",
            Some(Command::Unbreak { .. }) => "unbreak",
            Some(Command::Breaks) => "breaks",
            Some(Command::Watch { .. }) => "watch",
            Some(Command::Flash { .. }) => "flash",
            Some(Command::Rtt { .. }) => "rtt",
            Some(Command::Gpio { .. }) => "gpio",
            Some(Command::Dev { .. }) => "dev",
            Some(Command::Shell) => "shell",
            Some(Command::Run { .. }) => "run",
            None => "cli",
        }
    }

    fn daemon_policy(&self) -> Result<DaemonPolicy, Failure> {
        Ok(match self.daemon.as_str() {
            "auto" => DaemonPolicy::Auto,
            "required" => DaemonPolicy::Required,
            "off" => DaemonPolicy::Disabled,
            path if !path.trim().is_empty() => DaemonPolicy::Endpoint(PathBuf::from(path)),
            _ => return Err(Failure::usage("--daemon must not be empty")),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
enum Wire {
    #[cfg(feature = "cortex-m")]
    Swd,
    #[cfg(feature = "cortex-m")]
    ArmJtag,
    #[value(alias = "jtag4_wire")]
    Jtag,
    #[value(alias = "cjtag2_wire_oscan1")]
    Cjtag,
    #[value(alias = "wch_sdi")]
    WchSdi,
    #[value(alias = "wch_rvswd")]
    WchRvswd,
}

impl Wire {
    fn transport(self) -> TransportType {
        match self {
            #[cfg(feature = "cortex-m")]
            Self::Swd | Self::ArmJtag => TransportType::Jtag4Wire,
            Self::Jtag => TransportType::Jtag4Wire,
            Self::Cjtag => TransportType::Cjtag2WireOscan1,
            Self::WchSdi => TransportType::WchSdi,
            Self::WchRvswd => TransportType::WchRvswd,
        }
    }

    #[cfg(feature = "cortex-m")]
    fn cortex(self, bypass_ir_bits: u8) -> Option<probex_cortex::programmer::ArmLink> {
        use probex_cortex::programmer::ArmLink;
        match self {
            Self::Swd => Some(ArmLink::Swd),
            Self::ArmJtag => Some(ArmLink::Jtag { bypass_ir_bits }),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, ValueEnum, PartialEq, Eq)]
enum Mode {
    Direct,
    Raw,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
enum FormatArg {
    Text,
    Json,
    Jsonl,
}

impl FormatArg {
    fn output(self) -> crate::output::Format {
        match self {
            Self::Text => crate::output::Format::Text,
            Self::Json => crate::output::Format::Json,
            Self::Jsonl => crate::output::Format::Jsonl,
        }
    }
}

/// The closed set of `CLI-DESIGN.md` §3. Adding one goes through an ADR.
#[derive(Subcommand)]
enum Command {
    /// List attached ProbeX probes.
    Probes,
    /// List the daemon's active sessions, control holders and observer counts.
    Sessions,
    /// Show the selected probe's capabilities and live status as JSON.
    ProbeInfo,
    /// List target boards, part numbers, harts, and debug interfaces.
    Devices,
    /// Open a debug session. In interactive mode, keep it open in the shell.
    Connect,
    /// Show current session and target state.
    Status,
    /// Show the selected hart's debug capabilities and probe firmware operations.
    CoreInfo,
    /// Read target memory at a hexadecimal address.
    Read {
        /// Hex address, with or without `0x`.
        addr: String,
        /// Number of bytes to read, in decimal.
        len: u32,
    },
    /// Batch independent JTAG or cJTAG reads over direct USB. Register reads need a halted RV32 hart.
    PrimitiveRead {
        /// Ordered list of dmcontrol, dmstatus, hart, dpc, dcsr or gpr16 (x0..x15).
        #[arg(required = true)]
        ops: Vec<probex_core::PrimitiveRead>,
        /// Repeat the entire list. Up to 4096 reads in total.
        #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u16).range(1..=4096))]
        repeat: u16,
    },
    /// Stream a 32-bit RAM word to a binary file over direct USB. Ctrl+C cancels.
    PeriodicDump(periodic::Options),
    /// Measure read and write throughput over scratch RAM.
    #[command(
        after_help = "Use a dedicated RAM range. This command temporarily overwrites it while the selected hart is halted."
    )]
    RamSpeed {
        /// Word-aligned scratch RAM address in hex.
        addr: String,
        /// Number of bytes in decimal (256–65536, a multiple of 4).
        len: u32,
        /// Memory access backend for both reads and writes.
        #[arg(long, value_enum)]
        method: RamMethod,
        /// Number of passes per direction.
        #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u32).range(1..=20))]
        runs: u32,
    },
    /// Write target memory. Bytes are hex, separators optional.
    Write { addr: String, bytes: String },
    /// Join BITS:TMS:TDI vectors in --mode raw. Hex vectors, LSB first, no added clocks.
    ScanBatch {
        #[arg(required = true)]
        vectors: Vec<String>,
    },
    /// Clock 1–64 raw JTAG cycles in --mode raw. Vectors are hex, LSB first.
    Scan {
        #[arg(value_parser = clap::value_parser!(u8).range(1..=64))]
        bits: u8,
        tms: String,
        tdi: String,
    },
    /// Read x0–x31, pc, and mstatus by default, or read the named registers.
    Regs { names: Vec<String> },
    /// Write one batch of RV32 registers. Values are hex, e.g. a0=0x12 pc=0x2000.
    RegsWrite {
        #[arg(required = true, value_parser = dispatch::register_assignment)]
        writes: Vec<(String, u32)>,
    },
    /// Stop the target.
    Halt(context::Options),
    /// Show the latest cached stop on this hart, including its session-local ID and evidence.
    StopSnapshot(context::Options),
    /// Wait for the selected hart to halt and report its stop snapshot.
    WaitStop {
        #[command(flatten)]
        opts: context::Options,
        /// Maximum wait in milliseconds.
        #[arg(long, default_value_t = 1000, value_parser = clap::value_parser!(u32).range(1..=5000))]
        timeout_ms: u32,
    },
    /// Let the target run.
    Resume {
        /// Resume only this stop ID from the same shell or run session.
        #[arg(long)]
        if_stop: Option<u64>,
    },
    /// Step the target.
    Step {
        #[command(flatten)]
        opts: context::Options,
        #[arg(default_value_t = 1)]
        n: u32,
    },
    /// Reset the target, by mechanism.
    Reset {
        /// One of `ndm`, `hart`, `tap`, `soft` (`CONTRACTS.md` §3.5).
        #[arg(long, default_value = "ndm")]
        kind: String,
        /// Leave the target stopped afterwards.
        #[arg(long)]
        halt: bool,
    },
    /// Set a breakpoint. Use shell or run to keep it across commands.
    Break {
        addr: String,
        /// A debug-module trigger rather than an `ebreak` patch.
        #[arg(long)]
        hw: bool,
    },
    /// Remove a breakpoint.
    Unbreak { addr: String },
    /// List breakpoints.
    Breaks,
    /// Manage target CPU data watchpoints. Use shell or run to retain them.
    Watch {
        #[command(subcommand)]
        action: watch::Watch,
    },
    /// Erase the affected sectors, program an image, and verify it.
    ///
    /// Selects XPI or WCH code flash by device or board. Specify --base for WCH.
    Flash {
        /// Raw binary image. HPM XPI and Cortex-M also accept ELF and Intel HEX.
        image: PathBuf,
        /// Hexadecimal image start address. Defaults to 0x80000000.
        #[arg(long)]
        base: Option<String>,
        /// Program without reading back (single contiguous image only).
        #[arg(long)]
        no_verify: bool,
        /// Target board profile for SDK XPI settings when --device is omitted.
        #[arg(long, default_value = "")]
        board: String,
        #[cfg(feature = "cortex-m")]
        /// Cortex-M Flash bank start address when the part has several banks.
        #[arg(long)]
        flash_bank: Option<String>,
        #[cfg(feature = "cortex-m")]
        /// Validate a Cortex-M image and Flash geometry without opening USB.
        #[arg(long)]
        dry_run: bool,
    },
    /// Inspect RTT channels or transfer data.
    Rtt {
        #[command(subcommand)]
        action: Rtt,
    },
    /// Inspect and use the probe's numbered GPIO/PIN instances.
    Gpio {
        #[command(subcommand)]
        action: gpio::Gpio,
    },
    /// Internal desktop developer tools.
    #[command(hide = true)]
    Dev {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<OsString>,
    },
    /// One session, commands from stdin. Use `quit` to leave the shell.
    Shell,
    /// One session, commands from a file.
    Run { file: PathBuf },
}

fn main() {
    if let Some(result) = probex_device_picker::run_child() {
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    let requested_format = format_from_args();
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) => {
            let code = if error.use_stderr() {
                Exit::Usage
            } else {
                Exit::Ok
            };
            if code == Exit::Usage && requested_format != output::Format::Text {
                emit_error(requested_format, "cli", &Failure::usage(error.to_string()));
            } else if code == Exit::Ok && requested_format != output::Format::Text {
                emit_success(
                    requested_format,
                    display_output_command(),
                    &error.to_string(),
                );
            } else {
                let _ = error.print();
            }
            std::process::exit(code as i32);
        }
    };
    let format = cli.output_format();
    let command = cli.command_name();
    if format != output::Format::Text {
        output::begin_capture();
    }
    let result = run(&cli);
    let captured = if format != output::Format::Text {
        output::finish_capture()
    } else {
        String::new()
    };
    let code = match &result {
        Ok(()) => Exit::Ok,
        Err(failure) => {
            if format == output::Format::Text {
                eprintln!("{failure}");
                if let Some(hint) = failure.hint() {
                    eprintln!("{hint}");
                }
            }
            failure.exit
        }
    };
    match (format, result) {
        (output::Format::Text, _) => {}
        (format, Ok(())) => emit_success(format, command, &captured),
        (format, Err(failure)) => emit_error(format, command, &failure),
    }
    std::process::exit(code as i32);
}

fn format_from_args() -> output::Format {
    let mut args = std::env::args();
    while let Some(arg) = args.next() {
        if arg == "--json" {
            return output::Format::Json;
        }
        if arg == "--format" {
            return match args.next().as_deref() {
                Some("json") => output::Format::Json,
                Some("jsonl") => output::Format::Jsonl,
                _ => output::Format::Text,
            };
        }
        if let Some(value) = arg.strip_prefix("--format=") {
            return match value {
                "json" => output::Format::Json,
                "jsonl" => output::Format::Jsonl,
                _ => output::Format::Text,
            };
        }
    }
    output::Format::Text
}

fn display_output_command() -> &'static str {
    let version_requested = std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--version" || arg == "-V");
    if version_requested {
        "version"
    } else {
        "help"
    }
}

fn captured_data(captured: &str) -> serde_json::Value {
    let text = captured.trim();
    if text.is_empty() {
        return serde_json::json!({});
    }
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(serde_json::Value::Object(object)) => serde_json::Value::Object(object),
        Ok(value) => serde_json::json!({"value": value}),
        Err(_) => serde_json::json!({"output": text}),
    }
}

fn error_payload(failure: &Failure) -> serde_json::Value {
    serde_json::json!({
        "code": failure.code(),
        "exit_code": failure.exit as i32,
        "message": failure.message,
        "hint": failure.hint(),
    })
}

fn emit_success(format: output::Format, command: &str, captured: &str) {
    let data = captured_data(captured);
    match format {
        output::Format::Json => crate::outln!(
            "{}",
            serde_json::json!({
                "schema_version": 1,
                "ok": true,
                "command": command,
                "data": data,
            })
        ),
        output::Format::Jsonl => {
            if matches!(command, "rtt" | "flash" | "periodic-dump" | "wait-stop") {
                let event = match command {
                    "rtt" => "rtt",
                    "periodic-dump" => "sample",
                    _ => "progress",
                };
                for line in captured.lines().filter(|line| !line.trim().is_empty()) {
                    crate::outln!(
                        "{}",
                        serde_json::json!({
                            "schema_version": 1,
                            "event": event,
                            "ts_ms": now_ms(),
                            "payload": {"line": line},
                        })
                    );
                }
            }
            crate::outln!(
                "{}",
                serde_json::json!({
                    "schema_version": 1,
                    "event": "result",
                    "ts_ms": now_ms(),
                    "payload": data,
                })
            );
        }
        output::Format::Text => {}
    }
}

fn emit_error(format: output::Format, command: &str, failure: &Failure) {
    let error = error_payload(failure);
    match format {
        output::Format::Json => crate::outln!(
            "{}",
            serde_json::json!({
                "schema_version": 1,
                "ok": false,
                "command": command,
                "error": error,
            })
        ),
        output::Format::Jsonl => crate::outln!(
            "{}",
            serde_json::json!({
                "schema_version": 1,
                "event": "error",
                "ts_ms": now_ms(),
                "payload": error,
            })
        ),
        output::Format::Text => {}
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

fn sibling_executable(name: &str) -> Option<PathBuf> {
    let current = std::env::current_exe().ok()?;
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    Some(current.with_file_name(format!("{name}{suffix}")))
}

fn run_dev(args: &[OsString]) -> Result<(), Failure> {
    let fpga_cmd = args
        .first()
        .and_then(|arg| arg.to_str())
        .is_some_and(|flag| matches!(flag, "--fpga-catalog" | "--check-fpga-backend"));
    let executable = if fpga_cmd {
        std::env::var_os("PROBEX_FPGA_PROGRAMMER")
            .map(PathBuf::from)
            .or_else(|| sibling_executable("probex-fpga-programmer").filter(|path| path.is_file()))
            .or_else(|| std::env::var_os("PROBEX_DESKTOP").map(PathBuf::from))
            .or_else(|| sibling_executable("probex-fpga-programmer"))
            .ok_or_else(|| Failure::usage("cannot locate probex-fpga-programmer"))?
    } else {
        std::env::var_os("PROBEX_DESKTOP")
            .map(PathBuf::from)
            .or_else(|| sibling_executable("probex-desktop"))
            .ok_or_else(|| Failure::usage("cannot locate probex-desktop"))?
    };
    let output = std::process::Command::new(&executable)
        .env("PROBEX_DEV_TOOL_BRIDGE", "1")
        .args(args)
        .output()
        .map_err(|error| {
            Failure::usage(format!(
                "failed to run desktop developer tool '{}': {error}",
                executable.display()
            ))
        })?;
    if !output.stdout.is_empty() {
        crate::output::emit(
            format_args!("{}", String::from_utf8_lossy(&output.stdout)),
            false,
        );
    }
    if !output.stderr.is_empty() {
        eprint!("{}", String::from_utf8_lossy(&output.stderr));
    }
    if output.status.success() {
        Ok(())
    } else {
        Err(Failure {
            exit: Exit::Refused,
            message: format!(
                "desktop developer tool '{}' exited with {}",
                executable.display(),
                output.status.code().unwrap_or(1)
            ),
        })
    }
}

fn run(cli: &Cli) -> Result<(), Failure> {
    if let Some(Command::Dev { args }) = &cli.command {
        return run_dev(args);
    }
    if matches!(cli.command, Some(Command::Probes)) && cli.output_format() != output::Format::Text {
        let probes = commands::list_probes(&connect::target(cli)?)?;
        let output = commands::probe_listing(&probes);
        crate::outln!(
            "{}",
            serde_json::json!({"probes": probes, "output": output})
        );
        return Ok(());
    }
    #[cfg(feature = "cortex-m")]
    {
        if cli.bypass_ir_bits.is_some() && cli.transport != Some(Wire::ArmJtag) {
            return Err(Failure::usage(
                "--bypass-ir-bits requires --transport arm-jtag",
            ));
        }
        if let Some(link) = cli
            .transport
            .and_then(|wire| wire.cortex(cli.bypass_ir_bits.unwrap_or(0)))
        {
            if cli.observe {
                return Err(Failure::usage("--observe requires a RISC-V session"));
            }
            return cortex::run(cli, link);
        }
        if cli.rtt_control_addr.is_some() {
            return Err(Failure::usage(
                "--rtt-control-addr requires --transport swd or arm-jtag",
            ));
        }
    }
    match &cli.command {
        None if cli.interactive() => shell::run(cli, None, true),
        None => Err(Failure::usage(Cli::command().render_usage().to_string())),
        Some(Command::Shell) => shell::run(cli, None, false),
        Some(Command::Run { file }) => shell::run(cli, Some(file), false),
        Some(Command::Connect) if cli.interactive() => shell::run(cli, None, true),
        Some(command) => {
            let invocation = to_invocation(command)?;
            let target: Target = connect::target(cli)?;
            dispatch::run(&target, &mut None, true, invocation)
        }
    }
}

fn to_invocation(command: &Command) -> Result<Invocation, Failure> {
    Ok(match command {
        Command::Probes => Invocation::Probes,
        Command::Sessions => Invocation::Sessions,
        Command::ProbeInfo => Invocation::ProbeInfo,
        Command::Devices => Invocation::Devices,
        Command::Connect => Invocation::Connect,
        Command::Gpio { action } => Invocation::Gpio(action.clone()),
        Command::Status => Invocation::Status,
        Command::CoreInfo => Invocation::CoreInfo,
        Command::Read { addr, len } => Invocation::Read {
            addr: dispatch::address(addr)?,
            len: *len,
        },
        Command::PrimitiveRead { ops, repeat } => {
            if ops.len() > 4096 / usize::from(*repeat) {
                return Err(Failure::usage("at most 4096 primitive reads per command"));
            }
            Invocation::PrimitiveRead(ops.repeat(usize::from(*repeat)))
        }
        Command::PeriodicDump(options) => Invocation::PeriodicDump(options.clone()),
        Command::RamSpeed {
            addr,
            len,
            method,
            runs,
        } => {
            let addr = dispatch::address(addr)?;
            if addr % 4 != 0 || !(256..=65_536).contains(len) || len % 4 != 0 {
                return Err(Failure::usage(
                    "ram-speed requires a word-aligned address and 256–65536 bytes in multiples of 4",
                ));
            }
            if addr.checked_add(len - 1).is_none() {
                return Err(Failure::usage(
                    "ram-speed range exceeds the 32-bit address space",
                ));
            }
            Invocation::RamSpeed {
                addr,
                len: *len,
                method: *method,
                runs: *runs,
            }
        }
        Command::Write { addr, bytes } => Invocation::Write {
            addr: dispatch::address(addr)?,
            bytes: dispatch::bytes(bytes)?,
        },
        Command::ScanBatch { vectors } => Invocation::ScanBatch(scan_batch::Batch::parse(vectors)?),
        Command::Scan { bits, tms, tdi } => {
            let parse = |value: &str| {
                let hex = value
                    .strip_prefix("0x")
                    .or_else(|| value.strip_prefix("0X"));
                let value = u64::from_str_radix(hex.unwrap_or(value), 16)
                    .map_err(|_| Failure::usage(format!("`{value}` is not a 64-bit hex vector")))?;
                if *bits < 64 && value >> bits != 0 {
                    return Err(Failure::usage(
                        "scan vector exceeds the specified cycle count",
                    ));
                }
                Ok(value)
            };
            Invocation::Scan {
                bits: *bits,
                tms: parse(tms)?,
                tdi: parse(tdi)?,
            }
        }
        Command::Regs { names } => Invocation::Regs {
            names: names.clone(),
        },
        Command::Halt(opts) => Invocation::Halt(opts.clone()),
        Command::StopSnapshot(opts) => Invocation::StopSnapshot(opts.clone()),
        Command::WaitStop { timeout_ms, opts } => Invocation::WaitStop {
            opts: opts.clone(),
            timeout_ms: *timeout_ms,
        },
        Command::Resume { if_stop } => Invocation::Resume { if_stop: *if_stop },
        Command::Step { n, opts } => Invocation::Step {
            n: *n,
            opts: opts.clone(),
        },
        Command::Reset { kind, halt } => Invocation::Reset {
            kind: dispatch::reset_kind(kind)?,
            halt: *halt,
        },
        Command::Break { addr, hw } => Invocation::Break {
            addr: dispatch::address(addr)?,
            hardware: *hw,
        },
        Command::Unbreak { addr } => Invocation::Unbreak {
            addr: dispatch::address(addr)?,
        },
        Command::Breaks => Invocation::Breaks,
        Command::Watch { action } => {
            action.validate()?;
            Invocation::Watch(action.clone())
        }
        Command::RegsWrite { writes } => Invocation::RegsWrite {
            writes: writes.clone(),
        },
        Command::Flash {
            image,
            base,
            no_verify,
            board,
            #[cfg(feature = "cortex-m")]
            flash_bank,
            #[cfg(feature = "cortex-m")]
            dry_run,
        } => {
            #[cfg(feature = "cortex-m")]
            if flash_bank.is_some() || *dry_run {
                return Err(Failure::usage(
                    "--flash-bank and --dry-run require a Cortex-M transport",
                ));
            }
            Invocation::Flash {
                image: image.clone(),
                base: match base {
                    Some(text) => u64::from(dispatch::address(text)?),
                    // The flash base is a board fact, and the board file lives with
                    // probex-gdbserver. This default is the one every HPMicro part in
                    // this repository uses; a target that differs says so by
                    // failing to program, which is visible.
                    None => 0x8000_0000,
                },
                verify: !no_verify,
                board: board.clone(),
            }
        }
        Command::Rtt { action } => Invocation::Rtt(action.clone()),
        // Handled before this function is reached; listed so that adding a
        // session-holding command is a compile error here rather than a command
        // that silently does nothing.
        Command::Dev { .. } => {
            return Err(Failure::usage(
                "`dev` is handled before dispatch".to_string(),
            ))
        }
        Command::Shell | Command::Run { .. } => {
            return Err(Failure::usage(
                "`shell` and `run` hold a session and are handled before dispatch".to_string(),
            ))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_definition_has_no_argument_id_conflicts() {
        Cli::command().debug_assert();
    }

    #[test]
    fn json_alias_is_global_and_conflicts_with_explicit_format() {
        let before = Cli::try_parse_from(["probex-cli", "--json", "core-info"]).unwrap();
        assert_eq!(before.output_format(), output::Format::Json);
        assert!(matches!(before.command, Some(Command::CoreInfo)));
        let after = Cli::try_parse_from(["probex-cli", "core-info", "--json"]).unwrap();
        assert_eq!(after.output_format(), output::Format::Json);
        let after_format =
            Cli::try_parse_from(["probex-cli", "devices", "--format", "jsonl"]).unwrap();
        assert_eq!(after_format.output_format(), output::Format::Jsonl);
        assert!(
            Cli::try_parse_from(["probex-cli", "--json", "--format", "json", "core-info"]).is_err()
        );
    }

    #[test]
    fn envelope_data_reuses_structured_command_json() {
        assert_eq!(
            captured_data(r#"{"device":"hpm5100evk","hart":0}"#),
            serde_json::json!({"device":"hpm5100evk","hart":0})
        );
        assert_eq!(
            captured_data("target Halted\n"),
            serde_json::json!({"output":"target Halted"})
        );
    }

    #[test]
    fn error_payload_preserves_exit_contract() {
        let failure = Failure::usage("bad argument");
        let payload = error_payload(&failure);
        assert_eq!(payload["code"], "usage");
        assert_eq!(payload["exit_code"], 1);
        assert_eq!(payload["hint"], serde_json::Value::Null);
        let missing = Failure::from(probex_proto::DaemonError::ProbeNotFound {
            probe: "missing".into(),
        });
        let payload = error_payload(&missing);
        assert_eq!(payload["exit_code"], 4);
        assert!(payload["hint"]
            .as_str()
            .unwrap()
            .contains("probex-cli probes"));
    }
}
