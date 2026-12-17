// SPDX-License-Identifier: BSD-3-Clause

mod core_info;
mod session_features;

use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::time::Duration;

use probex_core::{ArmCoreRegOp, ArmCoreStatus, FirmwareStatus};
use probex_cortex::{
    profile::{self, Profile},
    programmer::{ArmLink, Progress},
};
use probex_proto::{
    CortexFlashLink, CortexFlashSettings, FlashOutcome, FlashPlan, FlashSegment, SessionId,
};
use probex_runtime::{CoreControl, CoreControlResult, DebugTarget, RuntimeClient};

use session_features::SessionFeatures;

use crate::{dispatch, output, shell, Cli, Command, Failure, Mode};

pub(super) fn run(cli: &Cli, link: ArmLink) -> Result<(), Failure> {
    if matches!(cli.command, Some(Command::Devices)) {
        let mut output = Vec::new();
        profile::list_devices(cli.dfp.as_deref(), &mut output).map_err(refused)?;
        crate::output::emit(format_args!("{}", String::from_utf8_lossy(&output)), false);
        return Ok(());
    }
    if cli.hart != 0 || cli.mode != Mode::Direct {
        return Err(Failure::usage("Cortex-M uses --ap in direct mode"));
    }
    if let Some(Command::Flash {
        image,
        base,
        no_verify,
        board,
        flash_bank,
        dry_run,
    }) = cli.command.as_ref()
    {
        if *no_verify {
            return Err(Failure::usage(
                "Cortex-M programming always verifies the written bytes",
            ));
        }
        if !board.is_empty() {
            return Err(Failure::usage("select the Cortex-M part with --device"));
        }
        let part = cli
            .device
            .as_deref()
            .ok_or_else(|| Failure::usage("Cortex-M flashing requires --device"))?;
        let profile = load_profile(cli, part)?;
        let settings = profile
            .settings(
                cli.probe.clone(),
                cli.clock_hz.unwrap_or(1_000_000),
                link,
                cli.ap,
                None,
            )
            .map_err(Failure::usage)?;
        let address = base.as_deref().map(dispatch::address).transpose()?;
        let bank = flash_bank.as_deref().map(dispatch::address).transpose()?;
        if *dry_run {
            profile
                .flash(
                    settings,
                    None,
                    image.clone(),
                    address,
                    bank,
                    true,
                    report_flash,
                )
                .map_err(refused)?;
        } else {
            let mut runtime = probex_runtime::RuntimeClient::open_with_policy(cli.daemon_policy()?)
                .map_err(Failure::from)?;
            if runtime.is_daemon() {
                let (debugger, clock_hz, link) =
                    (settings.debugger.clone(), settings.clock_hz, settings.link);
                let (plan, payloads) =
                    daemon_cortex_plan(&profile, settings, image.clone(), address, bank)?;
                let session = match link {
                    ArmLink::Swd => {
                        runtime
                            .attach_arm_swd(&debugger, clock_hz, false)
                            .map_err(Failure::from)?
                            .session
                    }
                    ArmLink::Jtag { bypass_ir_bits } => {
                        runtime
                            .attach_arm_jtag(&debugger, clock_hz, bypass_ir_bits, false)
                            .map_err(Failure::from)?
                            .session
                    }
                };
                let outcome = runtime.flash_transaction(session, plan, &payloads);
                let _ = runtime.detach_on_exit(session);
                match outcome.map_err(Failure::from)? {
                    FlashOutcome::Completed { verified, .. } if verified => {}
                    FlashOutcome::Completed { .. } => {
                        return Err(refused("Cortex-M Flash verification did not complete"))
                    }
                    other => {
                        return Err(refused(format!(
                            "Cortex-M Flash transaction did not complete: {other:?}"
                        )))
                    }
                }
            } else {
                let wire = runtime
                    .open_cortex_wire(&settings.debugger)
                    .map_err(Failure::from)?;
                profile
                    .flash(
                        settings,
                        Some(wire),
                        image.clone(),
                        address,
                        bank,
                        false,
                        report_flash,
                    )
                    .map_err(refused)?;
            }
        }
        if *dry_run {
            crate::outln!("Image and Flash geometry verified");
        } else {
            crate::outln!("Flash programmed and verified");
        }
        return Ok(());
    }
    let profile = cli
        .device
        .as_deref()
        .map(|part| load_profile(cli, part))
        .transpose()?;
    let ap = cli
        .ap
        .or_else(|| profile.as_ref().map(|p| p.device().ap))
        .unwrap_or(0);
    let core_hint = profile
        .as_ref()
        .map(|p| p.device().core.as_str())
        .or(cli.processor.as_deref());
    let open = || {
        ArmSession::open(
            &cli.probe,
            cli.clock_hz.unwrap_or(1_000_000),
            link,
            ap,
            cli.rtt_control_addr,
            cli.daemon_policy()?,
        )
    };
    let script = match cli.command.as_ref() {
        Some(Command::Run { file }) => Some(file.as_path()),
        Some(Command::Shell) => None,
        None if cli.interactive() => None,
        Some(command) => {
            if matches!(
                command,
                Command::Break { .. }
                    | Command::Unbreak { .. }
                    | Command::Watch {
                        action: crate::watch::Watch::Set { .. } | crate::watch::Watch::Clear { .. }
                    }
            ) {
                return Err(Failure::usage(
                    "use shell or run for session-owned Cortex-M points",
                ));
            }
            check_command(command)?;
            return execute(cli, link, core_hint, &mut open()?, command);
        }
        None => {
            return Err(Failure::usage(
                "select a Cortex-M command such as core-info",
            ))
        }
    };
    run_commands(cli, script, open, |session, command| {
        execute(cli, link, core_hint, session, command)
    })
}

fn daemon_cortex_plan(
    profile: &Profile,
    mut settings: probex_cortex::programmer::Settings,
    image_path: std::path::PathBuf,
    address: Option<u32>,
    bank: Option<u32>,
) -> Result<(FlashPlan, Vec<Vec<u8>>), Failure> {
    let method = profile
        .flash_method(&mut settings, bank)
        .map_err(Failure::usage)?;
    let default_base = match &method {
        probex_cortex::programmer::FlashMethod::Flm(_, bank) => bank.start,
        probex_cortex::programmer::FlashMethod::Sequence(region) => region.region.start,
    };
    let image = probex_cortex::image::load(&image_path, address.unwrap_or(default_base), 0)
        .map_err(Failure::usage)?;
    if image.is_empty() {
        return Err(Failure::usage("Cortex-M image cannot be empty"));
    }
    let segments = image
        .iter()
        .map(|segment| FlashSegment {
            address: u64::from(segment.region.start),
            length: segment.region.size as u64,
            erase: true,
        })
        .collect();
    let payloads = image.into_iter().map(|segment| segment.bytes).collect();
    let proto_settings = CortexFlashSettings {
        clock_hz: settings.clock_hz,
        cpu_hz: settings.cpu_hz,
        ap: settings.ap,
        ram: settings.ram.map(|range| probex_proto::AddressRange {
            start: u64::from(range.start),
            end: range.end(),
        }),
        stack_bytes: settings.stack_bytes,
        link: match settings.link {
            ArmLink::Swd => CortexFlashLink::Swd,
            ArmLink::Jtag { .. } => CortexFlashLink::Jtag,
        },
        bypass_ir_bits: match settings.link {
            ArmLink::Jtag { bypass_ir_bits } => bypass_ir_bits,
            ArmLink::Swd => 0,
        },
    };
    let plan = match method {
        probex_cortex::programmer::FlashMethod::Flm(loader, bank) => FlashPlan::CortexLoader {
            loader: serde_json::to_value(loader).unwrap_or_default(),
            bank: serde_json::to_value(bank).unwrap_or_default(),
            settings: proto_settings,
            segments,
        },
        probex_cortex::programmer::FlashMethod::Sequence(region) => {
            let script = settings
                .script
                .as_ref()
                .ok_or_else(|| Failure::usage("DFP sequence flashing requires a script"))?;
            let algorithms = settings
                .dfp_inputs
                .algorithms
                .iter()
                .map(|(name, loader)| {
                    (
                        name.clone(),
                        serde_json::to_value(loader).unwrap_or_default(),
                    )
                })
                .collect();
            FlashPlan::CortexSequence {
                script_source: script.source.clone(),
                dfp_flash: serde_json::to_value(region).unwrap_or_default(),
                algorithms,
                settings: proto_settings,
                segments,
            }
        }
    };
    Ok((plan, payloads))
}

fn check_command(command: &Command) -> Result<(), Failure> {
    match command {
        Command::Halt(opts) | Command::Step { opts, .. } | Command::WaitStop { opts, .. }
            if opts.enabled() =>
        {
            Err(Failure::usage("stop context requires RISC-V"))
        }
        Command::Connect
        | Command::CoreInfo
        | Command::Status
        | Command::Read { .. }
        | Command::Write { .. }
        | Command::Regs { .. }
        | Command::RegsWrite { .. }
        | Command::Halt(_)
        | Command::Resume { if_stop: None }
        | Command::Step { .. }
        | Command::Break { .. }
        | Command::Unbreak { .. }
        | Command::Breaks
        | Command::Watch { .. }
        | Command::WaitStop { .. }
        | Command::Rtt { .. } => Ok(()),
        _ => Err(Failure::usage(
            "command unavailable on Cortex-M with the selected transport",
        )),
    }
}

fn run_commands(
    cli: &Cli,
    script: Option<&Path>,
    open: impl Fn() -> Result<ArmSession, Failure>,
    execute: impl Fn(&mut ArmSession, &Command) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let interactive = script.is_none() && cli.interactive();
    let mut reader: Box<dyn BufRead> = match script {
        Some(path) => Box::new(BufReader::new(
            std::fs::File::open(path)
                .map_err(|error| Failure::usage(format!("{}: {error}", path.display())))?,
        )),
        None => Box::new(io::stdin().lock()),
    };
    let mut session: Option<ArmSession> = None;
    let mut number = 0;
    let result = (|| loop {
        if interactive {
            eprint!("probex[Arm @ {}]> ", cli.probe);
            io::stderr().flush().map_err(refused)?;
        }
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(refused)? == 0 {
            return Ok(());
        }
        number += 1;
        let command = shell::strip_comment(&line).trim();
        if matches!(command, "quit" | "exit") {
            return Ok(());
        }
        let result = (|| match command {
            "" => Ok(()),
            "disconnect" => close_session(&mut session),
            command => match shell::parse_command(command)? {
                Ok(command) => {
                    check_command(&command)?;
                    if session.is_none() {
                        session = Some(open()?);
                    }
                    execute(session.as_mut().expect("attached session"), &command)
                }
                Err(help) => {
                    crate::out!("{help}");
                    Ok(())
                }
            },
        })();
        if let Err(error) = result {
            let error = error.context(format!("line {number}"));
            if !interactive {
                return Err(error);
            }
            eprintln!("{error}");
        }
    })();
    let cleanup = close_session(&mut session);
    match (result, cleanup) {
        (Err(error), Err(cleanup)) => {
            Err(error.context(format!("session cleanup failed ({cleanup})")))
        }
        (result, cleanup) => result.and(cleanup),
    }
}

fn close_session(session: &mut Option<ArmSession>) -> Result<(), Failure> {
    if let Some(active) = session.as_mut() {
        active.remove_points()?;
    }
    *session = None;
    Ok(())
}

fn execute(
    cli: &Cli,
    link: ArmLink,
    core_hint: Option<&str>,
    session: &mut ArmSession,
    command: &Command,
) -> Result<(), Failure> {
    let (client, id, hz, ap) = (&session.client, session.id, session.hz, session.ap);
    match command {
        Command::Connect | Command::CoreInfo => {
            let cpuid = session.word(core_info::CPUID)?;
            if cpuid == 0 || cpuid == u32::MAX {
                return Err(refused(format!(
                    "invalid Cortex-M CPUID {cpuid:#010x} on AP {ap}"
                )));
            }
            let detailed = matches!(command, Command::CoreInfo);
            let mut info = core_info::read_info(cpuid, core_hint, detailed, |address| {
                session.word(address).ok()
            });
            info["device"] = serde_json::json!(cli.device);
            info["transport"] = serde_json::json!(if matches!(link, ArmLink::Swd) {
                "swd"
            } else {
                "arm-jtag"
            });
            info["ap"] = serde_json::json!(ap);
            info["clock_hz"] = serde_json::json!(hz);
            info["debug_port_id"] = serde_json::json!(format!("{:#010x}", session.debug_port_id));
            crate::outln!("{}", serde_json::to_string_pretty(&info).map_err(refused)?);
        }
        Command::Status => show_status(session.status()?),
        Command::Halt(_) => show_status(client.arm_core_halt(id, hz, ap)?),
        Command::Resume { .. } => show_status(client.arm_core_resume(id, hz, ap)?),
        Command::Step { n, .. } => show_status(client.arm_core_step(id, hz, ap, *n)?),
        Command::Read { addr, len } => {
            let addr = dispatch::address(addr)?;
            aligned(addr, *len)?;
            for offset in (0..*len).step_by(4096) {
                let count = (*len - offset).min(4096);
                let data = client.arm_mem_read(id, hz, ap, addr + offset, count / 4)?;
                if data.len() != count as usize {
                    return Err(refused("short Cortex-M memory read"));
                }
                output::hex_dump(addr + offset, &data);
            }
        }
        Command::Write { addr, bytes } => {
            let addr = dispatch::address(addr)?;
            let data = dispatch::bytes(bytes)?;
            let size = u32::try_from(data.len()).map_err(refused)?;
            aligned(addr, size)?;
            for (index, piece) in data.chunks(4096).enumerate() {
                client.arm_mem_write(id, hz, ap, addr + (index * 4096) as u32, piece.to_vec())?;
            }
            crate::outln!("wrote {size} bytes at {addr:#010x}");
        }
        Command::Regs { names } => {
            let names = if names.is_empty() {
                (0..13)
                    .map(|n| format!("r{n}"))
                    .chain(["sp", "lr", "pc", "xpsr"].into_iter().map(str::to_owned))
                    .collect()
            } else {
                names.clone()
            };
            let ops = names
                .iter()
                .map(|name| register(name).map(ArmCoreRegOp::Read))
                .collect::<Result<Vec<_>, _>>()?;
            for (name, value) in names.iter().zip(session.registers(ops)?) {
                crate::outln!("{name:<8} {value:#010x}");
            }
        }
        Command::RegsWrite { writes } => {
            let ops = writes
                .iter()
                .map(|(name, value)| register(name).map(|reg| ArmCoreRegOp::Write(reg, *value)))
                .collect::<Result<Vec<_>, _>>()?;
            session.registers(ops)?;
        }
        Command::Break { addr, .. } => session.install_breakpoint(dispatch::address(addr)?)?,
        Command::Unbreak { addr } => session.remove_point(false, dispatch::address(addr)?)?,
        Command::Breaks => session.list_points(false),
        Command::Watch { action } => session.watch(action)?,
        Command::Rtt { action } => {
            if matches!(action, crate::commands::Rtt::Capture { .. })
                && !matches!(link, ArmLink::Swd)
            {
                return Err(Failure::usage("rtt capture requires --transport swd"));
            }
            session.rtt(action)?;
        }
        Command::WaitStop { timeout_ms, .. } => session.wait_stop(*timeout_ms)?,
        _ => unreachable!("unsupported Cortex-M commands are rejected before attach"),
    }
    Ok(())
}

struct ArmSession {
    client: RuntimeClient,
    id: SessionId,
    hz: u32,
    ap: u8,
    debug_port_id: u32,
    features: SessionFeatures,
}

fn load_profile(cli: &Cli, part: &str) -> Result<Profile, Failure> {
    Profile::load(
        part,
        cli.vendor.as_deref(),
        cli.processor.as_deref(),
        cli.dfp.as_deref(),
    )
    .map_err(Failure::usage)
}

impl ArmSession {
    fn open(
        probe: &str,
        clock_hz: u32,
        link: ArmLink,
        ap: u8,
        rtt_control_addr: Option<u32>,
        daemon_policy: probex_proto::DaemonPolicy,
    ) -> Result<Self, Failure> {
        let client = RuntimeClient::open_with_policy(daemon_policy).map_err(Failure::from)?;
        let (id, hz, debug_port_id) = match link {
            ArmLink::Swd => {
                let opened = client.attach_arm_swd(probe, clock_hz, true)?;
                (opened.session, opened.clock_hz, opened.dpidr)
            }
            ArmLink::Jtag { bypass_ir_bits } => {
                let opened = client.attach_arm_jtag(probe, clock_hz, bypass_ir_bits, true)?;
                (opened.session, opened.clock_hz, opened.idcode)
            }
        };
        Ok(Self {
            client,
            id,
            hz,
            ap,
            debug_port_id,
            features: SessionFeatures::new(rtt_control_addr),
        })
    }

    fn wait_stop(&mut self, timeout_ms: u32) -> Result<(), Failure> {
        let result = self.client.debug_core_control(
            self.id,
            DebugTarget::CortexM {
                clock_hz: self.hz,
                ap: self.ap,
            },
            CoreControl::WaitStop {
                after_stop_id: None,
                timeout: Duration::from_millis(u64::from(timeout_ms)),
            },
            |_| Err(std::sync::mpsc::RecvTimeoutError::Disconnected),
        )?;
        let CoreControlResult {
            arm: Some(receipt),
            stopped,
            ..
        } = result
        else {
            return Err(refused("unexpected Cortex-M stop response"));
        };
        if stopped != Some(true)
            && receipt.cleanup == FirmwareStatus::Ok
            && matches!(receipt.status, FirmwareStatus::Timeout | FirmwareStatus::Ok)
        {
            return Err(refused(format!(
                "target did not halt within {timeout_ms} ms"
            )));
        }
        session_features::check_receipt("wait for stop", &receipt)?;
        if let Some(core) = receipt.core {
            show_status(core);
        }
        if let Some(pc) = receipt.pc {
            crate::outln!("PC            {pc:#010x}");
        }
        Ok(())
    }

    fn status(&self) -> Result<ArmCoreStatus, Failure> {
        Ok(self.client.arm_core_status(self.id, self.hz, self.ap)?)
    }

    fn word(&self, addr: u32) -> Result<u32, Failure> {
        let word = self
            .client
            .arm_mem_read(self.id, self.hz, self.ap, addr, 1)?;
        Ok(u32::from_le_bytes(
            word.as_slice().try_into().map_err(refused)?,
        ))
    }

    fn registers(&self, ops: Vec<ArmCoreRegOp>) -> Result<Vec<u32>, Failure> {
        let expected = ops.len();
        let result = self
            .client
            .arm_core_registers_batch(self.id, self.hz, self.ap, ops)?;
        if let Some(status) = result.cleanup_status {
            return Err(refused(format!(
                "register transaction cleanup failed: {status:?}"
            )));
        }
        if result.items.len() != expected {
            return Err(refused("short Cortex-M register response"));
        }
        result
            .items
            .into_iter()
            .map(|item| {
                item.status.map_or(Ok(item.value), |status| {
                    Err(refused(format!("register {}: {status:?}", item.selector)))
                })
            })
            .collect()
    }
}

impl Drop for ArmSession {
    fn drop(&mut self) {
        if let Err(error) = self.remove_points() {
            eprintln!("Cortex-M session cleanup failed: {error}");
        }
        let _ = self.client.detach_on_exit(self.id);
    }
}

fn aligned(addr: u32, bytes: u32) -> Result<(), Failure> {
    if bytes == 0 || addr % 4 != 0 || bytes % 4 != 0 || addr.checked_add(bytes - 1).is_none() {
        return Err(Failure::usage(
            "use a nonempty, word-aligned Cortex-M memory range",
        ));
    }
    Ok(())
}

fn register(name: &str) -> Result<u8, Failure> {
    match name.to_ascii_lowercase().as_str() {
        "sp" => Some(13),
        "lr" => Some(14),
        "pc" => Some(15),
        "xpsr" => Some(16),
        "msp" => Some(17),
        "psp" => Some(18),
        number => number
            .strip_prefix('r')
            .and_then(|n| n.parse::<u8>().ok())
            .filter(|n| *n <= 15),
    }
    .ok_or_else(|| Failure::usage(format!("unknown Cortex-M register {name}")))
}

fn show_status(status: ArmCoreStatus) {
    let state = if status.lockup {
        "Lockup"
    } else if status.halted {
        "Halted"
    } else if status.sleeping {
        "Sleeping"
    } else {
        "Running"
    };
    crate::outln!("target        {state}");
    crate::outln!("DHCSR         {:#010x}", status.dhcsr);
    crate::outln!("DFSR          {:#010x}", status.dfsr);
}

fn report_flash(progress: Progress) {
    match progress {
        Progress::Stage(stage, done, total) => eprintln!("{stage} {done}/{total}"),
        Progress::Message(message) => eprintln!("{message}"),
        Progress::TransferredBytes(_) => {}
        Progress::Query(query) => {
            eprintln!("DFP requested interactive input: {}", query.message);
        }
    }
}

fn refused(error: impl std::fmt::Display) -> Failure {
    Failure {
        exit: crate::Exit::Refused,
        message: error.to_string(),
    }
}
