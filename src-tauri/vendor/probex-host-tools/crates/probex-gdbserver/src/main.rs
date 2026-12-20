// SPDX-License-Identifier: BSD-3-Clause

//! Entry point: parse the command line and print what the server reports.
//!
//! **The server itself is `probex_gdbserver::server`.** It lives in the library so
//! that the workbench's GDB Server page can run the same one in its own process;
//! this file is the command line and the two streams the events go to.
//!
//! Standalone and IDE launches use the same board profiles as the other frontends.

use std::io::{self, BufRead, IsTerminal, Write};

use clap::{Parser, ValueEnum};

use probex_device_picker as device_picker;
use probex_gdbserver::{
    boards::Boards,
    script::Script,
    server::{Config, Event, RuntimeOptions, Server},
};
use probex_proto::TransportType;

#[derive(Clone, Copy, Debug, ValueEnum)]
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

    fn label(transport: TransportType) -> &'static str {
        match transport {
            TransportType::Jtag4Wire => "jtag",
            TransportType::Cjtag2WireOscan1 => "cjtag",
            TransportType::WchSdi => "wch-sdi",
            TransportType::WchRvswd => "wch-rvswd",
        }
    }
}

#[derive(Parser, Clone)]
#[command(name = "probex-gdbserver")]
#[command(about = "GDB Remote Serial Protocol server for RISC-V targets over ProbeX USB")]
#[command(
    after_help = "Try --list-devices, --device hpm6e00evk, or --script board.hpscript. A terminal can prompt for connection settings."
)]
#[command(version = probex_proto::host_version(env!("CARGO_PKG_VERSION")))]
struct Args {
    /// The port GDB connects to. 3333 is the convention OpenOCD uses, and most
    /// IDE defaults are built around it.
    #[arg(long, default_value_t = 3333)]
    port: u16,

    /// Where to listen.
    ///
    /// **A default, not a permission gate.** The project's decision is that
    /// binding is configuration: this can be changed and the change is not
    /// refused. RSP carries no authentication, so binding to a routable address
    /// lets anyone who can reach it stop the target - which is a consequence
    /// to know about rather than a thing to be prevented from doing.
    #[arg(long, default_value = "127.0.0.1")]
    bind: String,

    /// Which hart later commands start on. It has to be one of `--harts` when
    /// that list is given.
    #[arg(long, default_value_t = 0)]
    hart: u32,

    /// Comma-separated hart indexes this server will drive.
    ///
    /// Defaults to all harts declared by the board. Use --harts 0 for just hart 0.
    /// More than one hart withdraws software
    /// breakpoints: the patch is in memory every hart executes.
    #[arg(long)]
    harts: Option<String>,

    /// Target board or unambiguous chip model. Also accepts --board.
    #[arg(long, visible_alias = "board")]
    device: Option<String>,

    /// List supported targets and their default interfaces, then exit.
    #[arg(long)]
    list_devices: bool,

    /// List visible USB handles and serial numbers without opening a target.
    #[arg(long, conflicts_with = "list_devices")]
    list_probes: bool,

    /// Print probe capabilities and live status as JSON without attaching a target.
    #[arg(long, conflicts_with_all = ["list_probes", "list_devices"])]
    probe_info: bool,

    /// Fail on missing connection settings instead of opening the target picker.
    #[arg(long)]
    non_interactive: bool,

    /// Probe USB serial number, BUS:ADDR handle, or `any` for a single probe.
    #[arg(long, default_value = "any")]
    probe: String,

    /// Use auto, required, off, or a specific local probexd endpoint.
    #[arg(long, default_value = "auto")]
    daemon: String,

    /// Physical debug interface. Defaults to one supported by the board profile.
    #[arg(long, value_enum, ignore_case = true)]
    transport: Option<Wire>,

    /// Initial debug clock in Hz. Use auto or 0 for automatic selection. Fixed WCH rates must match exactly.
    #[arg(long, value_parser = probex_proto::parse_clock_hz)]
    clock_hz: Option<u32>,

    /// Target initialization script (.hpscript), optionally declaring the device.
    #[arg(long)]
    script: Option<std::path::PathBuf>,

    /// Disable the board's qualified built-in initialization script.
    #[arg(long, conflicts_with = "script")]
    no_script: bool,

    #[cfg(feature = "cortex-m")]
    /// Cortex-M AP index. Defaults to the catalog profile.
    #[arg(long)]
    ap: Option<u8>,

    #[cfg(feature = "cortex-m")]
    /// IR bits of the additional TAP in BYPASS for Arm JTAG (0 for a single TAP).
    #[arg(long, value_parser = clap::value_parser!(u8).range(0..=28))]
    bypass_ir_bits: Option<u8>,

    #[cfg(feature = "cortex-m")]
    /// Processor name for a multi-core Cortex-M part.
    #[arg(long)]
    processor: Option<String>,

    #[cfg(feature = "cortex-m")]
    /// Vendor when the bundled Cortex-M catalog has duplicate part names.
    #[arg(long)]
    vendor: Option<String>,

    #[cfg(feature = "cortex-m")]
    /// Local CMSIS device pack to use for a Cortex-M part.
    #[arg(long)]
    dfp: Option<std::path::PathBuf>,

    #[cfg(feature = "cortex-m")]
    /// Select a Cortex-M Flash bank by start address, in hex with 0x.
    #[arg(long, conflicts_with = "no_flash")]
    flash_base: Option<String>,

    /// Disable built-in GDB Flash programming for this session.
    #[arg(long)]
    no_flash: bool,
}

impl Args {
    #[cfg(feature = "cortex-m")]
    fn cortex_link(&self) -> Result<Option<probex_cortex::programmer::ArmLink>, String> {
        if self.bypass_ir_bits.is_some() && !matches!(self.transport, Some(Wire::ArmJtag)) {
            return Err("--bypass-ir-bits requires --transport arm-jtag".into());
        }
        Ok(self
            .transport
            .and_then(|wire| wire.cortex(self.bypass_ir_bits.unwrap_or(0))))
    }

    fn runtime(&self) -> Result<probex_runtime::RuntimeClient, String> {
        use probex_proto::DaemonPolicy;
        let policy = match self.daemon.as_str() {
            "auto" => DaemonPolicy::Auto,
            "required" => DaemonPolicy::Required,
            "off" => DaemonPolicy::Disabled,
            path if !path.trim().is_empty() => DaemonPolicy::Endpoint(path.into()),
            _ => return Err("--daemon must not be empty".into()),
        };
        probex_runtime::RuntimeClient::open_with_policy(policy).map_err(|e| e.to_string())
    }

    fn runtime_options(&self) -> RuntimeOptions {
        RuntimeOptions {
            flash_enabled: !self.no_flash,
            ..RuntimeOptions::default()
        }
    }

    fn config(
        &self,
        boards: &Boards,
        board: &str,
        script: Option<Script>,
    ) -> Result<Config, String> {
        let declared = script.as_ref().and_then(|script| script.target.as_ref());
        let transport = self
            .transport
            .map(Ok)
            .or_else(|| {
                declared
                    .and_then(|target| target.transport.as_deref())
                    .map(|wire| Wire::from_str(wire, true))
            })
            .transpose()?
            .map_or_else(|| boards.connection_transports(board)[0], Wire::transport);
        let transports = boards.debug_transports(board);
        if !transports.is_empty() && !transports.contains(&transport) {
            return Err(format!(
                "{board} supports {}; requested {}",
                interface_names(transports),
                Wire::label(transport)
            ));
        }
        Ok(Config {
            bind: self.bind.clone(),
            port: self.port,
            hart: self.hart,
            harts: self.declared_harts(boards, board)?,
            board: board.to_owned(),
            probe: self.probe.clone(),
            transport,
            clock_hz: self
                .clock_hz
                .or_else(|| declared.and_then(|target| target.clock_hz))
                .unwrap_or(0),
            script: match script {
                None if !self.no_script => Script::default_board_source(board)
                    .map(Script::parse)
                    .transpose()?,
                other => other,
            },
        })
    }

    fn declared_harts(&self, boards: &Boards, board: &str) -> Result<Vec<u32>, String> {
        let cores = u32::from(
            boards
                .core_count(board)
                .map_err(|error| error.to_string())?,
        );
        let check = |hart: u32| {
            if hart >= cores {
                Err(format!(
                    "hart {hart} is outside the {cores} cores on {board}"
                ))
            } else {
                Ok(())
            }
        };
        check(self.hart)?;
        let Some(text) = &self.harts else {
            return Ok((0..cores).collect());
        };
        let mut harts = Vec::new();
        for piece in text.split(',') {
            let piece = piece.trim();
            let hart: u32 = piece.parse().map_err(|_| {
                format!("--harts {text:?} is not a comma-separated list of hart indexes")
            })?;
            check(hart)?;
            if harts.contains(&hart) {
                return Err(format!("hart {hart} is listed twice in --harts {text:?}"));
            }
            harts.push(hart);
        }
        if harts.is_empty() || !harts.contains(&self.hart) {
            return Err(format!(
                "--hart {} has to be one of --harts {text}",
                self.hart
            ));
        }
        Ok(harts)
    }
}

fn interface_names(transports: &[TransportType]) -> String {
    transports
        .iter()
        .copied()
        .map(Wire::label)
        .collect::<Vec<_>>()
        .join(", ")
}

fn list_devices(boards: &Boards, out: &mut impl Write) -> io::Result<()> {
    for (index, name) in boards.known().into_iter().enumerate() {
        let identity = boards.identity(name).expect("known board");
        writeln!(
            out,
            "{:>2}. {name:<22} {:<18} {}",
            index + 1,
            identity.part_number,
            interface_names(boards.connection_transports(name))
        )?;
    }
    Ok(())
}

fn prompt(
    input: &mut impl BufRead,
    out: &mut impl Write,
    message: &str,
) -> io::Result<Option<String>> {
    write!(out, "{message}")?;
    out.flush()?;
    let mut line = String::new();
    let read = input.read_line(&mut line)?;
    let value = line.trim();
    Ok((read > 0 && !matches!(value, "quit" | "exit")).then(|| value.to_owned()))
}

fn choose_device(
    args: &mut Args,
    boards: &Boards,
    input: &mut impl BufRead,
    out: &mut impl Write,
    graphical: bool,
) -> io::Result<Option<String>> {
    let picked = if graphical && device_picker::display_available() {
        match device_picker::open(&device_picker::Options {
            hart: args.hart,
            transport: args.transport.map(Wire::transport),
            ..Default::default()
        }) {
            Ok(Some(board)) => Some(board),
            Ok(None) => return Ok(None),
            Err(error) => {
                writeln!(out, "{error}")?;
                None
            }
        }
    } else {
        None
    };
    let board = if let Some(name) = picked {
        name
    } else {
        loop {
            let Some(value) = prompt(input, out, "Device (board name or chip model): ")? else {
                return Ok(None);
            };
            match boards.resolve_device(&value) {
                Ok(board) => break board.to_owned(),
                Err(error) => writeln!(out, "{error}")?,
            }
        }
    };
    if args.transport.is_none() {
        let transports = boards.connection_transports(&board);
        let default = Wire::label(transports[0]);
        let message = format!(
            "Debug interface ({}) [{default}]: ",
            interface_names(transports)
        );
        loop {
            let Some(value) = prompt(input, out, &message)? else {
                return Ok(None);
            };
            let value = if value.is_empty() { default } else { &value };
            match Wire::from_str(value, true) {
                Ok(wire) if transports.contains(&wire.transport()) => {
                    args.transport = Some(wire);
                    break;
                }
                _ => writeln!(out, "Choose an interface from the list.")?,
            }
        }
    }
    if args.clock_hz.is_none() {
        loop {
            let Some(value) = prompt(input, out, "Debug clock in Hz [auto]: ")? else {
                return Ok(None);
            };
            if value.is_empty() || value.eq_ignore_ascii_case("auto") {
                break;
            }
            match value.parse() {
                Ok(hz) => {
                    args.clock_hz = Some(hz);
                    break;
                }
                Err(_) => writeln!(out, "Enter a clock in Hz or auto.")?,
            }
        }
    }
    Ok(Some(board))
}

fn configured_device<'a>(
    boards: &'a Boards,
    device: Option<&str>,
    script: Option<&Script>,
) -> Result<Option<&'a str>, String> {
    let resolve = |name| {
        boards
            .resolve_device(name)
            .map_err(|error| error.to_string())
    };
    let selected = device.map(resolve).transpose()?;
    let declared = script
        .and_then(|script| script.target.as_ref())
        .map(|target| resolve(&target.device))
        .transpose()?;
    if let (Some(selected), Some(declared)) = (selected, declared) {
        if selected != declared {
            return Err(format!(
                "script declares {declared}, but --device selects {selected}"
            ));
        }
    }
    Ok(selected.or(declared))
}

fn main() {
    if let Err(message) = device_picker::run_child().unwrap_or_else(|| run(Args::parse())) {
        eprintln!("{message}");
        std::process::exit(1);
    }
}

/// **The binary is a host, not the server.** The accept loop, the one-client
/// rule, the lease renewal and the RSP translation are all in the library, so
/// that the workbench's GDB Server page runs the same server in its own process
/// rather than spawning this one. What is left here is the command line and
/// where the events go: stdout and stderr.
fn run(mut args: Args) -> Result<(), String> {
    if args.probe_info {
        let status = args
            .runtime()?
            .probe_status(&args.probe)
            .map_err(|err| err.to_string())?;
        println!(
            "{}",
            serde_json::to_string_pretty(&status).map_err(|err| err.to_string())?
        );
        return Ok(());
    }
    if args.list_probes {
        let probes = args.runtime()?.list_probes().map_err(|e| e.to_string())?;
        if probes.is_empty() {
            println!("No ProbeX probes found. Check the USB cable, device mode and USB driver.");
        }
        for probe in probes {
            println!(
                "{}  {}  serial {}",
                probe.id,
                probe.label.escape_debug(),
                probe
                    .serial_number
                    .as_deref()
                    .unwrap_or("unavailable")
                    .escape_debug()
            );
        }
        return Ok(());
    }
    #[cfg(feature = "cortex-m")]
    if let Some(link) = args.cortex_link()? {
        return run_cortex(args, link);
    }
    let boards = Boards::bundled();
    if args.list_devices {
        return list_devices(&boards, &mut io::stdout().lock()).map_err(|error| error.to_string());
    }
    let script = args.script.as_deref().map(Script::load).transpose()?;
    let board = match configured_device(&boards, args.device.as_deref(), script.as_ref())? {
        Some(board) => board.to_owned(),
        None if !args.non_interactive && io::stdin().is_terminal() => {
            let Some(board) = choose_device(&mut args, &boards, &mut io::stdin().lock(), &mut io::stderr(), true)
                .map_err(|error| error.to_string())?
            else {
                return Ok(());
            };
            board
        }
        None => return Err("select a target with --device or a script that declares its target; use --list-devices to see the catalog".into()),
    };
    let config = args.config(&boards, &board, script)?;
    let init = match (&args.script, &config.script) {
        (Some(path), _) => path.display().to_string(),
        (None, Some(_)) => format!("built-in {board}"),
        (None, None) => "none".to_owned(),
    };
    let clock = if config.clock_hz == 0 {
        "auto".into()
    } else {
        format!("{} Hz", config.clock_hz)
    };
    let summary = format!(
        "Target {board}, harts {:?}, probe {}, {}, requested clock {clock}, script {init}",
        config.harts,
        config.probe,
        Wire::label(config.transport)
    );
    let runtime = args.runtime()?;
    let backend = if runtime.is_daemon() {
        "probexd"
    } else {
        "direct USB"
    };
    let server = Server::bind_with_runtime(config, args.runtime_options(), runtime)?;
    println!(
        "{summary}, built-in Flash {}, {backend}",
        if args.no_flash { "disabled" } else { "enabled" }
    );
    server.run(std::sync::Arc::new(report_event))
}

fn report_event(event: Event) {
    match event {
        // The phrase "listening on" is parsed by the test harness to learn the
        // port, so it is a contract rather than a sentence.
        Event::Activity {
            level,
            category,
            message,
            hart,
        } => eprintln!("{level} hart {hart} {category}: {message}"),
        Event::Listening(endpoint) => {
            println!("probex-gdbserver listening on {endpoint}");
            println!("In GDB, run: target remote {}", gdb_endpoint(&endpoint));
        }
        Event::Connected(who) => println!("debugger connected: {who}"),
        Event::Refused { holder } => eprintln!(
            "refused a second RSP client: E02 resource conflict. This server serves one RSP \
         client, and RSP has no packet that can say so before the protocol is established, \
         so the refusal can only be a closed socket. Held by {}.",
            holder
                .unwrap_or_else(|| "not recorded yet - the first client is still attaching".into())
        ),
        Event::Disconnected(why) => println!("{why}"),
        Event::Failed(message) => eprintln!("{message}"),
    }
}

#[cfg(feature = "cortex-m")]
fn run_cortex(args: Args, link: probex_cortex::programmer::ArmLink) -> Result<(), String> {
    use probex_cortex::{
        number,
        profile::{self, Profile},
        programmer::Progress,
    };
    use probex_gdbserver::cortex_gdb::ProfileGdbExt;
    if args.list_devices {
        return profile::list_devices(args.dfp.as_deref(), io::stdout().lock());
    }
    if args.hart != 0 || args.harts.is_some() {
        return Err("Cortex-M uses --ap or --processor to select one core".into());
    }
    let part = args
        .device
        .as_deref()
        .ok_or("Cortex-M debugging requires --device")?;
    let profile = Profile::load(
        part,
        args.vendor.as_deref(),
        args.processor.as_deref(),
        args.dfp.as_deref(),
    )?;
    let custom = args.script.as_deref().map(Script::load).transpose()?;
    let flash_base = args.flash_base.as_deref().map(number).transpose()?;
    let device = profile.device();
    let hz = args.clock_hz.unwrap_or(1_000_000);
    let mut settings = profile.settings(args.probe.clone(), hz, link, args.ap, custom)?;
    if args.no_script {
        settings.script = None;
    }
    let enable_flash = !args.no_flash
        && (!device.banks.is_empty() || !device.dfp_flash.is_empty() || flash_base.is_some());
    let ap = settings.ap;
    let target = profile.gdb_target(settings, enable_flash, flash_base)?;
    let runtime = args.runtime()?;
    let server = Server::bind(Config {
        bind: args.bind,
        port: args.port,
        hart: 0,
        harts: vec![0],
        board: device.name.clone(),
        probe: args.probe,
        transport: TransportType::Jtag4Wire,
        clock_hz: hz,
        script: None,
    })?;
    println!("Target {} · {} · AP {ap}", device.name, device.core);
    server.run_backend(std::sync::Arc::new(report_event), move |stream, _| {
        target.serve_with_runtime(
            stream,
            &runtime,
            || Ok(()),
            |event| match event {
                Progress::Stage(stage, done, total) => eprintln!("{stage} {done}/{total}"),
                Progress::Message(message) => eprintln!("{message}"),
                Progress::TransferredBytes(_) => {}
                Progress::Query(query) => {
                    eprintln!("DFP requested interactive input: {}", query.message)
                }
            },
            |_| {},
        )
    })
}

fn gdb_endpoint(endpoint: &str) -> String {
    endpoint
        .parse::<std::net::SocketAddr>()
        .ok()
        .filter(|address| address.ip().is_unspecified())
        .map_or_else(
            || endpoint.to_owned(),
            |address| {
                let host = if address.is_ipv4() {
                    "127.0.0.1"
                } else {
                    "[::1]"
                };
                format!("{host}:{}", address.port())
            },
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "cortex-m")]
    #[test]
    fn arm_jtag_bypass_is_explicit_and_bounded() {
        use probex_cortex::programmer::ArmLink;
        let parse = |wire, bits| {
            Args::try_parse_from(["server", "--transport", wire, "--bypass-ir-bits", bits])
        };
        assert!(matches!(
            parse("arm-jtag", "18").unwrap().cortex_link(),
            Ok(Some(ArmLink::Jtag { bypass_ir_bits: 18 }))
        ));
        assert!(parse("arm-jtag", "29").is_err());
        assert!(parse("swd", "18").unwrap().cortex_link().is_err());
        let single = Args::try_parse_from(["server", "--transport", "arm-jtag"]).unwrap();
        assert!(matches!(
            single.cortex_link(),
            Ok(Some(ArmLink::Jtag { bypass_ir_bits: 0 }))
        ));
    }

    #[test]
    fn automation_rejects_bad_harts_before_binding_and_honors_no_flash() {
        let boards = Boards::bundled();
        let mut args = Args::try_parse_from([
            "probex-gdbserver",
            "--non-interactive",
            "--no-flash",
            "--no-script",
        ])
        .unwrap();
        assert!(!args.runtime_options().flash_enabled);
        assert!(args
            .config(&boards, "hpm6e00evk", None)
            .unwrap()
            .script
            .is_none());
        for list in ["0,2", "0,0", "0,,1", "0,", "1", ""] {
            args.harts = Some(list.to_owned());
            assert!(args.declared_harts(&boards, "hpm6e00evk").is_err());
        }
        args.harts = None;
        args.hart = 1;
        assert!(args.declared_harts(&boards, "hpm5100evk").is_err());
    }

    #[test]
    fn an_omitted_hart_list_follows_the_board() {
        let args = Args::try_parse_from(["probex-gdbserver", "--board", "hpm6e00evk"]).unwrap();
        let boards = Boards::bundled();
        let target = configured_device(&boards, args.device.as_deref(), None)
            .unwrap()
            .unwrap();
        let config = args.config(&boards, target, None).unwrap();
        assert_eq!(config.harts, [0, 1]);
        assert_eq!(config.clock_hz, 0);
        assert!(config.script.unwrap().has("InitTarget"));
        assert_eq!(args.config(&boards, "hpm5100evk", None).unwrap().harts, [0]);
    }

    #[test]
    fn connection_choices_from_the_terminal_reach_the_server_config() {
        let mut args = Args::try_parse_from(["probex-gdbserver"]).unwrap();
        let boards = Boards::bundled();
        let mut input = &b"HPM5151\ncjtag\n1000000\n"[..];
        let mut output = Vec::new();
        let target = choose_device(&mut args, &boards, &mut input, &mut output, false)
            .unwrap()
            .unwrap();
        let config = args.config(&boards, &target, None).unwrap();
        assert_eq!(config.board, "hpm5100evk");
        assert_eq!(config.transport, TransportType::Cjtag2WireOscan1);
        assert_eq!(config.clock_hz, 1_000_000);
        let transcript = String::from_utf8(output).unwrap();
        assert!(transcript.contains("Device (board name or chip model): "));
        assert!(!transcript.contains("hpm6e00evk"));
    }

    #[test]
    fn a_script_can_select_the_board_and_connection_defaults() {
        let args = Args::try_parse_from(["probex-gdbserver", "--clock-hz", "1000000"]).unwrap();
        let boards = Boards::bundled();
        let script = Script::parse("// probex-target: HPM5151 cjtag 500000").unwrap();
        let target = configured_device(&boards, args.device.as_deref(), Some(&script))
            .unwrap()
            .unwrap();
        assert!(configured_device(&boards, Some("hpm6e00evk"), Some(&script)).is_err());
        let config = args.config(&boards, target, Some(script)).unwrap();
        assert_eq!(config.board, "hpm5100evk");
        assert_eq!(config.transport, TransportType::Cjtag2WireOscan1);
        assert_eq!(config.clock_hz, 1_000_000);

        let bundled = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../probex-script/board/scripts/targets/hpm6p00evk.hpscript");
        let script = Script::load(&bundled).unwrap();
        assert_eq!(
            configured_device(&boards, None, Some(&script)).unwrap(),
            Some("hpm6p00evk")
        );
        assert!(Script::parse("// probex-target: hpm5100evk jtag fast").is_err());
    }
}
