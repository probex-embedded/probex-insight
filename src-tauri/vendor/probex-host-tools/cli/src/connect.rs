// SPDX-License-Identifier: BSD-3-Clause

//! Device, interface, and clock selection for CLI connections.

use std::io::{self, BufRead, IsTerminal, Write};

use clap::ValueEnum;
use probex_device_picker::{self as device_picker, GENERIC};
use probex_proto::{ProbeCapabilities, ProbeInfo, TransportType};
use probex_runtime::select_probe_index;
use probex_targets::Boards;

use crate::commands::{self, Target};
use crate::exit::{Exit, Failure};
use crate::{Cli, Mode, Wire};

impl std::fmt::Display for Wire {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.to_possible_value().expect("named wire").get_name())
    }
}

fn resolve_device(boards: &Boards, device: &str) -> Result<String, Failure> {
    boards
        .resolve_device(device)
        .map(str::to_owned)
        .map_err(|error| Failure::usage(error.to_string()))
}

fn wires(boards: &Boards, device: Option<&str>, raw: bool) -> Vec<Wire> {
    Wire::value_variants()
        .iter()
        .copied()
        .filter(|wire| {
            (!raw || matches!(wire, Wire::Jtag | Wire::Cjtag))
                && device.is_none_or(|name| {
                    boards
                        .connection_transports(name)
                        .contains(&wire.transport())
                })
        })
        .collect()
}

fn wire_names(options: &[Wire]) -> String {
    options
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn devices() -> Result<(), Failure> {
    let mut output = Vec::new();
    print_devices(&Boards::bundled(), &mut output).map_err(input_error)?;
    crate::output::emit(format_args!("{}", String::from_utf8_lossy(&output)), false);
    Ok(())
}

fn print_devices(boards: &Boards, output: &mut impl Write) -> io::Result<()> {
    for (index, name) in boards.known().into_iter().enumerate() {
        let part = boards.identity(name).expect("known board").part_number;
        let cores = boards.core_count(name).expect("known board");
        writeln!(
            output,
            "{:>2}. {name:<22} {part:<18} {cores} hart(s)  {}",
            index + 1,
            wire_names(&wires(boards, Some(name), false))
        )?;
    }
    Ok(())
}

pub fn target(cli: &Cli) -> Result<Target, Failure> {
    let boards = Boards::bundled();
    let device = cli
        .device
        .as_deref()
        .map(|device| resolve_device(&boards, device))
        .transpose()?;
    let raw = cli.mode == Mode::Raw;
    let transport = select_wire(&boards, device.as_deref(), raw, cli.transport)?;
    validate_hart(&boards, device.as_deref(), cli.hart)?;
    let mut target = Target::new(
        cli.probe.clone(),
        cli.hart,
        cli.clock_hz.unwrap_or(0),
        transport.transport(),
        raw,
    );
    target.device = device;
    if cli.observe && raw {
        return Err(Failure::usage("--observe does not support raw scans"));
    }
    target.observe = cli.observe;
    target.daemon_policy = cli.daemon_policy()?;
    target.human_output = cli.output_format() == crate::output::Format::Text
        && cli.interactive()
        && io::stdout().is_terminal()
        && !matches!(cli.command, Some(crate::Command::Run { .. }));
    Ok(target)
}

fn select_wire(
    boards: &Boards,
    device: Option<&str>,
    raw: bool,
    requested: Option<Wire>,
) -> Result<Wire, Failure> {
    let options = wires(boards, device, raw);
    match requested.or_else(|| options.first().copied()) {
        Some(wire) if options.contains(&wire) => Ok(wire),
        _ => Err(Failure::usage(format!(
            "unsupported interface for {}{}; available interfaces: {}",
            device.unwrap_or("a generic target"),
            if raw { " in raw mode" } else { "" },
            wire_names(&options)
        ))),
    }
}

fn validate_hart(boards: &Boards, device: Option<&str>, hart: u32) -> Result<(), Failure> {
    if let Some(name) = device {
        let cores = boards.core_count(name).expect("known board");
        if hart >= u32::from(cores) {
            return Err(Failure::usage(format!(
                "hart {hart} is outside the {cores} hart(s) declared for {name}"
            )));
        }
    }
    Ok(())
}

fn clocks(caps: &ProbeCapabilities, wire: Wire) -> &[u32] {
    match wire.transport() {
        TransportType::Jtag4Wire => &caps.frequencies_hz,
        TransportType::Cjtag2WireOscan1 => &caps.cjtag_frequencies_hz,
        TransportType::WchSdi => caps
            .wch_sdi
            .as_ref()
            .map_or(&[], |caps| &caps.reference_clocks_hz),
        TransportType::WchRvswd => caps.wch_rvswd.as_ref().map_or(&[], |caps| &caps.clocks_hz),
    }
}

fn input_error(error: io::Error) -> Failure {
    Failure::usage(format!("connection setup: {error}"))
}

fn prompt(
    input: &mut impl BufRead,
    output: &mut impl Write,
    message: &str,
) -> Result<Option<String>, Failure> {
    write!(output, "{message}").map_err(input_error)?;
    output.flush().map_err(input_error)?;
    let mut line = String::new();
    let count = input.read_line(&mut line).map_err(input_error)?;
    let value = line.trim();
    Ok((count != 0 && !matches!(value, "q" | "quit" | "exit")).then(|| value.to_owned()))
}

fn menu_index(value: &str) -> Option<usize> {
    value.parse::<usize>().ok()?.checked_sub(1)
}

fn select_probe(
    target: &Target,
    requested: &str,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> Result<Option<ProbeInfo>, Failure> {
    let probes = commands::list_probes(target)?;
    if requested != "any" {
        let index =
            select_probe_index(&probes, requested).map_err(probex_proto::DaemonError::from)?;
        writeln!(output, "Using {}", commands::probe_summary(&probes[index]))
            .map_err(input_error)?;
        return Ok(Some(probes[index].clone()));
    }

    if probes.is_empty() {
        return Err(Failure {
            exit: Exit::Unavailable,
            message: "No ProbeX USB adapters found. Plug in a ProbeX and run 'connect' to retry."
                .into(),
        });
    }

    if let [probe] = probes.as_slice() {
        writeln!(output, "Using {}", commands::probe_summary(probe)).map_err(input_error)?;
        return Ok(Some(probe.clone()));
    }

    writeln!(output, "Select the ProbeX USB adapter wired to the target.").map_err(input_error)?;
    for (index, probe) in probes.iter().enumerate() {
        writeln!(
            output,
            "{:>2}. {}",
            index + 1,
            commands::probe_summary(probe)
        )
        .map_err(input_error)?;
    }
    let previous = probes.iter().find(|probe| probe.handle.0 == target.probe);
    let default = previous.map_or_else(String::new, |probe| format!(" [{}]", probe.handle.0));
    let message = format!("ProbeX USB adapter (number or handle){default}: ");
    loop {
        let Some(value) = prompt(input, output, &message)? else {
            return Ok(None);
        };
        let selected = if value.is_empty() {
            previous
        } else {
            menu_index(&value)
                .and_then(|index| probes.get(index))
                .or_else(|| probes.iter().find(|probe| probe.handle.0 == value))
        };
        if let Some(probe) = selected {
            return Ok(Some(probe.clone()));
        }
        writeln!(
            output,
            "Enter a ProbeX adapter number or handle from the list."
        )
        .map_err(input_error)?;
    }
}

fn prompt_device(
    boards: &Boards,
    cli: &Cli,
    target: &Target,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> Result<Option<String>, Failure> {
    let default = target
        .device
        .as_ref()
        .map_or_else(String::new, |name| format!(" [{name}]"));
    let message = format!("Target device (board name, chip model, or generic){default}: ");
    loop {
        let Some(value) = prompt(input, output, &message)? else {
            return Ok(None);
        };
        if value == "0" || value.eq_ignore_ascii_case(GENERIC) {
            return Ok(Some(GENERIC.into()));
        }
        let value = if value.is_empty() {
            target.device.as_deref().unwrap_or_default()
        } else {
            &value
        };
        match resolve_device(boards, value)
            .and_then(|name| validate_hart(boards, Some(&name), target.hart).map(|()| name))
            .and_then(|name| {
                select_wire(boards, Some(&name), target.raw, cli.transport).map(|_| name)
            }) {
            Ok(name) => return Ok(Some(name)),
            Err(error) => writeln!(output, "{error}").map_err(input_error)?,
        }
    }
}

pub fn configure(
    cli: &Cli,
    target: &mut Target,
    input: &mut impl BufRead,
    output: &mut impl Write,
    graphical: bool,
) -> Result<bool, Failure> {
    writeln!(output, "Connection setup (q returns to the shell).").map_err(input_error)?;
    let Some(probe) = select_probe(target, &cli.probe, input, output)? else {
        return Ok(false);
    };
    target.probe = if cli.probe == "any" {
        probe.handle.0
    } else {
        cli.probe.clone()
    };

    let boards = Boards::bundled();
    if cli.device.is_none() && !target.raw {
        let selection = if graphical && device_picker::display_available() {
            match device_picker::open(&device_picker::Options {
                previous: target.device.clone(),
                hart: target.hart,
                transport: cli.transport.map(Wire::transport),
                include_generic: true,
            }) {
                Ok(selection) => selection,
                Err(error) => {
                    writeln!(output, "{error}").map_err(input_error)?;
                    prompt_device(&boards, cli, target, input, output)?
                }
            }
        } else {
            prompt_device(&boards, cli, target, input, output)?
        };
        let Some(device) = selection else {
            return Ok(false);
        };
        target.device = if device == GENERIC {
            None
        } else {
            Some(resolve_device(&boards, &device)?)
        };
        writeln!(
            output,
            "Target device: {}",
            target.device.as_deref().unwrap_or("Generic RISC-V")
        )
        .map_err(input_error)?;
    }

    if let (Some(wire), Some(clock_hz)) = (cli.transport, cli.clock_hz) {
        target.transport = wire.transport();
        target.clock_hz = clock_hz;
        return Ok(true);
    }

    let caps = commands::probe_capabilities(target).map_err(|error| {
        error.context(format!("Reading capabilities for ProbeX {}", target.probe))
    })?;
    let mut options = wires(&boards, target.device.as_deref(), target.raw);
    options.retain(|wire| caps.available_transports.contains(&wire.transport()));
    let Some(default) = options.first().copied() else {
        return Err(Failure {
            exit: Exit::Unavailable,
            message: "selected probe and target have no compatible debug interface".into(),
        });
    };
    let wire = if let Some(wire) = cli.transport {
        if !options.contains(&wire) {
            return Err(Failure::usage(format!(
                "probe does not offer {wire}; available interfaces: {}",
                wire_names(&options)
            )));
        }
        wire
    } else {
        let message = format!("Debug interface ({}) [{default}]: ", wire_names(&options));
        loop {
            let Some(value) = prompt(input, output, &message)? else {
                return Ok(false);
            };
            if value.is_empty() {
                break default;
            }
            if let Ok(wire) = Wire::from_str(&value, true) {
                if options.contains(&wire) {
                    break wire;
                }
            }
            writeln!(output, "Choose an interface from the list.").map_err(input_error)?;
        }
    };
    target.transport = wire.transport();
    target.clock_hz = cli.clock_hz.unwrap_or(0);

    if cli.clock_hz.is_none() {
        let mut rates = clocks(&caps, wire).to_vec();
        let label = if probe.product.as_deref() == Some("ProbeX PLUS")
            && target.device.as_deref() == Some("ch32x315")
            && target.transport == TransportType::WchSdi
        {
            // PLUS-WCH HIL, 32 native attaches per reference. Probe
            // capabilities also include clocks for other SDI targets.
            rates.retain(|hz| probex_core::X315_SDI_HZ.contains(hz));
            "Verified CH32X315 SDI references"
        } else {
            "Advertised clocks"
        };
        if let Some(hz) =
            probex_core::wch_recommended_hz(probex_runtime::kind_byte_of(target.transport), &rates)
        {
            writeln!(output, "Auto starts at {hz} Hz").map_err(input_error)?;
        }
        let choices = rates
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        if !choices.is_empty() {
            writeln!(output, "{label} (Hz): {choices}").map_err(input_error)?;
        }
        loop {
            let Some(value) = prompt(input, output, "Debug clock in Hz [auto]: ")? else {
                return Ok(false);
            };
            if value.is_empty() || value.eq_ignore_ascii_case("auto") {
                break;
            }
            if let Ok(hz) = value.parse::<u32>() {
                if hz == 0 || rates.contains(&hz) {
                    target.clock_hz = hz;
                    break;
                }
            }
            writeln!(output, "Choose a listed clock or auto.").map_err(input_error)?;
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use probex_proto::{
        DaemonError, IpcRequest, IpcResponse, ProbeHandle, ProbeInfo, SessionId, SessionOpened,
        UsbLocation,
    };
    use probex_runtime::RuntimeClient;

    fn probe(address: u8) -> ProbeInfo {
        ProbeInfo {
            handle: ProbeHandle(format!("1:{address}")),
            product: Some(format!("ProbeX Test {address}")),
            usb: UsbLocation {
                bus: "1".into(),
                address,
                vid: 0x34b7,
                pid: 0x1000,
                port_path: vec![1, 2],
            },
            serial: Some(format!("PROBE-{address}")),
            firmware: None,
        }
    }

    #[test]
    fn interactive_selection_flows_into_the_same_debug_session() {
        let cli = Cli::try_parse_from(["probex-cli"]).unwrap();
        let mut selected = target(&cli)
            .unwrap()
            .with_client(RuntimeClient::with_responder(|request, _| match request {
                IpcRequest::ListProbes => IpcResponse::Probes {
                    probes: vec![probe(17), probe(18)],
                },
                IpcRequest::ProbeCapabilities { probe_selector } => {
                    assert_eq!(probe_selector, "1:18");
                    IpcResponse::Capabilities {
                        capabilities: serde_json::from_value(serde_json::json!({
                            "maximum_hz": 0,
                            "frequencies_hz": [],
                            "cjtag_frequencies_hz": [1_000_000, 4_000_000],
                            "supports_sub_1mhz": false,
                            "available_transports": ["cjtag2_wire_oscan1"],
                        }))
                        .unwrap(),
                    }
                }
                IpcRequest::Attach {
                    probe_selector,
                    target,
                    config,
                    ..
                } => {
                    assert_eq!(probe_selector, "1:18");
                    assert_eq!(*target, 0);
                    assert_eq!(config.transport.0, TransportType::Cjtag2WireOscan1);
                    assert_eq!(config.clock_hz, 4_000_000);
                    IpcResponse::Opened {
                        opened: SessionOpened {
                            wch: None,
                            session: SessionId(1),
                            transport: config.transport.0,
                            clock_hz: config.clock_hz,
                        },
                    }
                }
                IpcRequest::Detach { .. } => IpcResponse::Ok,
                other => panic!("unexpected request {other:?}"),
            }));
        let mut input = &b"2\nHPM5151\njtag\ncjtag\n2000000\n4000000\n"[..];
        let mut output = Vec::new();
        assert!(configure(&cli, &mut selected, &mut input, &mut output, false).unwrap());
        assert_eq!(selected.device.as_deref(), Some("hpm5100evk"));
        let transcript = String::from_utf8(output).unwrap();
        let adapter_prompt = transcript
            .find("ProbeX USB adapter (number or handle)")
            .unwrap();
        let device_prompt = transcript
            .find("Target device (board name, chip model, or generic)")
            .unwrap();
        assert!(adapter_prompt < device_prompt);
        assert!(!transcript.contains("hpm6e00evk"));
        assert!(transcript.contains("2. 1:18  ProbeX Test 18  serial PROBE-18  USB path 1-1.2"));
        #[cfg(target_os = "linux")]
        assert!(transcript.contains("/dev/bus/usb/001/018"));
        assert!(transcript.contains("Debug interface (cjtag)"));
        assert!(transcript.contains("1000000, 4000000"));
        let mut session = None;
        commands::connect(&selected, &mut session).unwrap();
        assert_eq!(session.unwrap().clock_hz(), 4_000_000);
    }

    #[test]
    fn a_single_probe_is_selected_before_the_target_prompt() {
        let cli = Cli::try_parse_from(["probex-cli"]).unwrap();
        let mut target = target(&cli)
            .unwrap()
            .with_client(RuntimeClient::with_responder(|request, _| match request {
                IpcRequest::ListProbes => IpcResponse::Probes {
                    probes: vec![probe(17)],
                },
                IpcRequest::ProbeCapabilities { probe_selector } => {
                    assert_eq!(probe_selector, "1:17");
                    IpcResponse::Error {
                        error: DaemonError::AttachFailed {
                            reason: "USB interface unavailable".into(),
                        },
                    }
                }
                other => panic!("unexpected request {other:?}"),
            }));
        let mut input = &b"hpm6e00evk\n"[..];
        let mut output = Vec::new();
        let failure = configure(&cli, &mut target, &mut input, &mut output, false).unwrap_err();
        assert_eq!(failure.exit, Exit::Unavailable);
        assert_eq!(target.device.as_deref(), Some("hpm6e00evk"));
        let transcript = String::from_utf8(output).unwrap();
        assert!(transcript.contains("Using 1:17  ProbeX Test 17  serial PROBE-17"));
        assert!(!transcript.contains("ProbeX USB adapter (number or handle)"));

        let mut input = &b"q\n"[..];
        let mut output = Vec::new();
        assert!(!configure(&cli, &mut target, &mut input, &mut output, false).unwrap());
        assert!(String::from_utf8(output).unwrap().contains("[hpm6e00evk]"));
    }

    #[test]
    fn x315_menu_intersects_plus_sdi_rates_with_verified_references() {
        for (product, expected) in [
            ("ProbeX PLUS", "5000000, 8000000, 10000000"),
            (
                "ProbeX Lite",
                "1000000, 4000000, 5000000, 8000000, 10000000",
            ),
        ] {
            let cli = Cli::try_parse_from([
                "probex-cli",
                "--device",
                "CH32X315",
                "--transport",
                "wch-sdi",
            ])
            .unwrap();
            let mut selected = target(&cli)
                .unwrap()
                .with_client(RuntimeClient::with_responder(move |request, _| match request {
                    IpcRequest::ListProbes => IpcResponse::Probes {
                        probes: vec![ProbeInfo { product: Some(product.into()), ..probe(17) }],
                    },
                    IpcRequest::ProbeCapabilities { .. } => IpcResponse::Capabilities {
                        capabilities: serde_json::from_value(serde_json::json!({
                            "maximum_hz": 0, "frequencies_hz": [], "supports_sub_1mhz": true,
                            "available_transports": ["wch_sdi"],
                            "wch_sdi": {
                                "reference_clocks_hz": [1000000, 4000000, 5000000, 8000000, 10000000],
                                "interface_register_access": true
                            }
                        })).unwrap(),
                    },
                    other => panic!("unexpected request {other:?}"),
                }));
            let mut input = &b"8000000\n"[..];
            let mut output = Vec::new();
            assert!(configure(&cli, &mut selected, &mut input, &mut output, false).unwrap());
            assert_eq!(selected.clock_hz, 8_000_000);
            let transcript = String::from_utf8(output).unwrap();
            assert!(
                transcript.contains(&format!("(Hz): {expected}\n")),
                "{transcript}"
            );
        }
    }

    #[test]
    fn explicit_options_go_straight_to_attach() {
        let cli = Cli::try_parse_from([
            "probex-cli",
            "--non-interactive",
            "--probe",
            "PROBE-18",
            "--device",
            "HPM6E80",
            "--transport",
            "jtag",
            "--clock-hz",
            "1000000",
            "--hart",
            "1",
            "connect",
        ])
        .unwrap();
        assert!(!cli.interactive());
        let selected = target(&cli)
            .unwrap()
            .with_client(RuntimeClient::with_responder(|request, _| match request {
                IpcRequest::Attach {
                    probe_selector,
                    target,
                    config,
                    ..
                } => {
                    assert_eq!(probe_selector, "PROBE-18");
                    assert_eq!(*target, 1);
                    assert_eq!(config.transport.0, TransportType::Jtag4Wire);
                    assert_eq!(config.clock_hz, 1_000_000);
                    IpcResponse::Opened {
                        opened: SessionOpened {
                            wch: None,
                            session: SessionId(1),
                            transport: config.transport.0,
                            clock_hz: config.clock_hz,
                        },
                    }
                }
                IpcRequest::Detach { .. } => IpcResponse::Ok,
                other => panic!("unexpected request {other:?}"),
            }));
        assert_eq!(selected.device.as_deref(), Some("hpm6e00evk"));
        commands::connect(&selected, &mut None).unwrap();
    }
}
