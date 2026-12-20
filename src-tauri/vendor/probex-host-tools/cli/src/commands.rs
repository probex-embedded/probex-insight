// SPDX-License-Identifier: BSD-3-Clause

//! The commands themselves.
//!
//! **One function per command in `CLI-DESIGN.md` §3, and no others.** The set
//! is closed because a command that is not in it is a command nobody decided
//! to add; see that section for why the cost of one more is not one more
//! command.
//!
//! Every function takes `held: &mut Option<Session>` rather than a session.
//! In one-shot mode it is `None` and the function opens one; in `shell` it is
//! `Some` and the same session serves every command. **That is the only
//! difference between the two modes**, which is what keeps `shell` from being a
//! second implementation of the commands.

use std::path::Path;

use clap::ValueEnum;
use probex_proto::{
    DaemonPolicy, IpcRequest, IpcResponse, MemoryReadMethod, NativeDebugTransport,
    ProbeCapabilities, ProbeInfo, ResetDelay, ResetKind, ResetRequest, SessionConfig,
    TargetDescription, TransportType, TransportTypeOrDefault,
};
use probex_runtime::RuntimeClient;

use crate::exit::{Exit, Failure};
use crate::output::{self, Hex};
use crate::session::{Connection, Session};

/// What probe, hart, and transport configuration to talk to.
#[derive(Clone)]
pub struct Target {
    pub probe: String,
    pub device: Option<String>,
    pub hart: u32,
    pub clock_hz: u32,
    pub transport: TransportType,
    pub raw: bool,
    pub observe: bool,
    pub human_output: bool,
    pub daemon_policy: DaemonPolicy,
    mock_client: Option<RuntimeClient>,
}

impl std::fmt::Debug for Target {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Target")
            .field("probe", &self.probe)
            .field("device", &self.device)
            .field("hart", &self.hart)
            .field("clock_hz", &self.clock_hz)
            .field("transport", &self.transport)
            .field("raw", &self.raw)
            .finish()
    }
}

impl Target {
    pub fn new(
        probe: String,
        hart: u32,
        clock_hz: u32,
        transport: TransportType,
        raw: bool,
    ) -> Self {
        Self {
            probe,
            device: None,
            hart,
            clock_hz,
            transport,
            raw,
            observe: false,
            human_output: false,
            daemon_policy: DaemonPolicy::Disabled,
            mock_client: None,
        }
    }

    #[cfg(test)]
    pub fn with_client(mut self, client: RuntimeClient) -> Self {
        self.mock_client = Some(client);
        self
    }

    pub(crate) fn make_client(&self) -> Result<RuntimeClient, Failure> {
        if let Some(client) = self.mock_client.clone() {
            return Ok(client);
        }
        RuntimeClient::open_with_policy(self.daemon_policy.clone()).map_err(Failure::from)
    }

    fn connection(&self) -> Result<Connection, Failure> {
        Ok(Connection::with_client(self.make_client()?))
    }
}

/// The session `held` names, opening one if there is not one already.
pub(crate) fn session<'a>(
    held: &'a mut Option<Session>,
    target: &Target,
    control: bool,
) -> Result<&'a mut Session, Failure> {
    if target.observe && control {
        return Err(Failure::usage(
            "This command requires a control lease. Remove --observe to request control.",
        ));
    }
    if held.is_none() {
        let mut opened = Session::open_with_client(
            target.make_client()?,
            target.observe,
            &target.probe,
            target.hart,
            SessionConfig {
                clock_hz: target.clock_hz,
                exact_wch_clock: true,
                wch_target: target
                    .device
                    .as_deref()
                    .and_then(probex_proto::WchTarget::from_board),
                transport: TransportTypeOrDefault(target.transport),
                defer_discovery: target.raw,
                ..Default::default()
            },
        )?;
        // Raw attach skips DTM discovery, which normally activates OScan1.
        // Synchronize once, never between vectors on the same TAP.
        if target.raw && target.transport == probex_proto::TransportType::Cjtag2WireOscan1 {
            let (client, id) = opened.runtime();
            client.cjtag_set_format_oscan1(id)?;
        }
        *held = Some(opened);
    }
    Ok(held.as_mut().expect("just opened"))
}

pub fn scan(
    target: &Target,
    held: &mut Option<Session>,
    bits: u8,
    tms: u64,
    tdi: u64,
) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    match session.ask(&IpcRequest::JtagTransfer {
        session: session.id(),
        tms,
        tdi,
        bits,
    })? {
        IpcResponse::Data { data } => {
            let mut word = [0u8; 8];
            let length = usize::from(bits).div_ceil(8);
            if data.len() != length {
                return Err(Failure::from(probex_proto::ClientError::InvalidResponse));
            }
            word[..length].copy_from_slice(&data);
            crate::outln!(
                "{:0width$x}",
                u64::from_le_bytes(word),
                width = usize::from(bits).div_ceil(4)
            );
            Ok(())
        }
        other => Err(output::unexpected("jtag_transfer", &other)),
    }
}

pub fn gpio(target: &Target, action: crate::gpio::Gpio) -> Result<(), Failure> {
    crate::gpio::run(&target.make_client()?, &target.probe, action)
}

pub fn list_probes(target: &Target) -> Result<Vec<ProbeInfo>, Failure> {
    match target.connection()?.ask(&IpcRequest::ListProbes)? {
        IpcResponse::Probes { probes } => Ok(probes),
        other => Err(output::unexpected("list_probes", &other)),
    }
}

pub fn probes(target: &Target) -> Result<(), Failure> {
    let probes = list_probes(target)?;
    crate::outln!("{}", probe_listing(&probes));
    Ok(())
}

pub fn probe_listing(probes: &[ProbeInfo]) -> String {
    if probes.is_empty() {
        return "No ProbeX probes found. Check the USB cable, device mode and USB driver.".into();
    }
    probes
        .iter()
        .map(probe_summary)
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn probe_summary(probe: &ProbeInfo) -> String {
    let usb = &probe.usb;
    let path = if usb.port_path.is_empty() {
        format!("{}:{}", usb.bus, usb.address)
    } else {
        let ports = usb.port_path.iter().map(u8::to_string).collect::<Vec<_>>();
        format!("{}-{}", usb.bus, ports.join("."))
    };
    let summary = format!(
        "{}  {}  serial {}  USB path {path}",
        probe.handle.0,
        probe.product.as_deref().unwrap_or("ProbeX").escape_debug(),
        probe
            .serial
            .as_deref()
            .unwrap_or("unavailable")
            .escape_debug()
    );
    #[cfg(target_os = "linux")]
    if let Ok(bus) = usb.bus.parse::<u16>() {
        return format!("{summary}  /dev/bus/usb/{bus:03}/{:03}", usb.address);
    }
    summary
}

pub fn probe_capabilities(target: &Target) -> Result<ProbeCapabilities, Failure> {
    let request = IpcRequest::ProbeCapabilities {
        probe_selector: target.probe.clone(),
    };
    match target.connection()?.ask(&request)? {
        IpcResponse::Capabilities { capabilities } => Ok(capabilities),
        other => Err(output::unexpected("probe_capabilities", &other)),
    }
}

pub fn probe_info(target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
    let status = match held {
        Some(session) => {
            let (client, id) = session.runtime();
            client.session_probe_status(id)?
        }
        None => target.make_client()?.probe_status(&target.probe)?,
    };
    let json = serde_json::to_string_pretty(&status)
        .map_err(|error| Failure::usage(format!("formatting probe status: {error}")))?;
    crate::outln!("{json}");
    Ok(())
}

pub fn connect(target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
    let session = session(held, target, false)?;
    if output::capturing() && session.wch.is_some() {
        crate::outln!(
            "{}",
            serde_json::json!({
                "probe": target.probe, "device":target.device, "hart":target.hart,
                "transport": target.transport, "clock_hz": session.clock_hz(), "wch":session.wch
            })
        );
        return Ok(());
    }
    let wire = crate::Wire::value_variants()
        .iter()
        .find(|wire| wire.transport() == target.transport)
        .expect("CLI transport");
    crate::outln!(
        "Connected via {} to {} (hart {}, {}, {} Hz)",
        target.probe,
        target.device.as_deref().unwrap_or("generic target"),
        target.hart,
        wire,
        session.clock_hz()
    );
    if let Some(link) = session.wch {
        crate::outln!("WCH           {link}");
    }
    Ok(())
}

pub fn status(target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
    let session = session(held, target, false)?;
    let state = match session.ask(&IpcRequest::Status {
        session: session.id(),
    })? {
        IpcResponse::SessionState { state } => state,
        other => return Err(output::unexpected("status", &other)),
    };

    if output::capturing() && session.wch.is_some() {
        crate::outln!(
            "{}",
            serde_json::json!({
                "transport": state.transport, "clock_hz": session.clock_hz(), "wch":session.wch, "status":state
            })
        );
        return Ok(());
    }
    crate::outln!("target        {:?}", state.target_state);
    crate::outln!("transport     {:?}", state.transport);
    if let Some(link) = session.wch {
        crate::outln!("clock         {} Hz", session.clock_hz());
        crate::outln!("WCH           {link}");
    }
    match &state.control_lease {
        Some(holder) => crate::outln!(
            "control lease {:?} `{}` since {}",
            holder.kind,
            holder.client,
            holder.since
        ),
        None => crate::outln!("control lease nobody holds it"),
    }
    crate::outln!(
        "breakpoints   {} hardware, {} software ({} slots)",
        state.breakpoints.hardware,
        state.breakpoints.software,
        state.breakpoints.slots_total
    );
    crate::outln!(
        "sampling      {}",
        if state.sampling.running {
            format!("running, {} Hz", state.sampling.frequency_hz)
        } else {
            "stopped".to_string()
        }
    );
    Ok(())
}

fn target_description(session: &mut Session) -> Result<TargetDescription, Failure> {
    match session.ask(&IpcRequest::TargetDescription {
        session: session.id(),
    })? {
        IpcResponse::TargetDescription { description } => Ok(description),
        other => Err(output::unexpected("target_description", &other)),
    }
}

pub fn core_info(target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
    let session = session(held, target, false)?;
    let description = target_description(session)?;
    let flen = description
        .registers
        .iter()
        .find(|register| register.name == "f0")
        .map(|register| register.bitsize);
    let misa = match session.ask(&IpcRequest::ReadRegistersWide {
        session: session.id(),
        names: vec!["misa".into()],
    }) {
        Ok(IpcResponse::WideValues { values }) => values.first().copied(),
        _ => None,
    };
    let wch = session.wch;
    let clock_hz = session.clock_hz();
    let (runtime, id) = session.runtime();
    let capabilities = runtime.session_probe_status(id)?.capabilities.native_debug;
    let wire = match target.transport {
        TransportType::Jtag4Wire => NativeDebugTransport::RiscvJtag,
        TransportType::Cjtag2WireOscan1 => NativeDebugTransport::RiscvCjtagOscan1,
        TransportType::WchSdi => NativeDebugTransport::WchSdi,
        TransportType::WchRvswd => NativeDebugTransport::WchRvswd,
    };
    let firmware_operations = capabilities
        .as_ref()
        .map(|caps| caps.operations_on(wire as u8));
    let interface = runtime.interface_info(id)?;
    let debug_transport_module = if matches!(
        target.transport,
        TransportType::Jtag4Wire | TransportType::Cjtag2WireOscan1
    ) {
        interface
            .as_ref()
            .and_then(probex_core::InterfaceInfo::riscv_jtag_dtm)
    } else {
        None
    };
    let memory_methods = interface.as_ref().map(|info| {
        [
            MemoryReadMethod::Sba,
            MemoryReadMethod::ProgramBuffer,
            MemoryReadMethod::Abstract,
        ]
        .into_iter()
        .filter(|&method| info.supports_explicit_memory_method(method))
        .collect()
    });
    let sba_access_widths_bits = if description.dm.is_some() {
        Some(runtime.dm_info(id)?.sba_access_widths_bits())
    } else {
        None
    };
    let hardware_triggers = match description.dm {
        Some(dm) if dm.can_trigger_address => Some(runtime.hardware_trigger_counts(id)?),
        Some(dm) if dm.trigger_slots > 0 => Some(probex_core::HardwareTriggerCounts::default()),
        _ => None,
    };
    output::CoreInfo {
        wch,
        device: target.device.as_deref(),
        hart: target.hart,
        transport: target.transport,
        clock_hz,
        xlen: description.xlen,
        flen,
        misa,
        isa_extensions: misa.and_then(probex_core::riscv_misa_extensions),
        debug_transport_module,
        debug_module: description.dm,
        hardware_triggers,
        sba_access_widths_bits,
        probe_memory_methods: memory_methods,
        probe_native_operations: firmware_operations,
    }
    .print(target.human_output)
}

pub fn read(
    target: &Target,
    held: &mut Option<Session>,
    addr: u32,
    len: u32,
) -> Result<(), Failure> {
    if len != 0 && addr.checked_add(len - 1).is_none() {
        return Err(Failure::usage(
            "read range exceeds the 32-bit address space",
        ));
    }
    let session = session(held, target, false)?;
    let mut offset = 0;
    loop {
        let limit = if session.wch.is_some() && target.transport == TransportType::WchRvswd {
            probex_proto::RVSWD_READ_BYTES
        } else {
            4096
        };
        let count = (len - offset).min(limit);
        let address = addr + offset;
        let data = match session.ask(&IpcRequest::ReadMemory {
            session: session.id(),
            addr: address,
            len: count,
        })? {
            IpcResponse::Data { data } => data,
            other => return Err(output::unexpected("read_memory", &other)),
        };
        if data.len() != count as usize {
            return Err(Failure::from(probex_proto::ClientError::InvalidResponse));
        }
        output::hex_dump(address, &data);
        offset += count;
        if offset == len {
            break;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum RamMethod {
    /// Use the same automatic routing as ordinary memory reads and writes.
    Auto,
    Sba,
    Progbuf,
    Abstract,
}

pub fn ram_speed(
    target: &Target,
    held: &mut Option<Session>,
    addr: u32,
    len: u32,
    method: RamMethod,
    runs: u32,
) -> Result<(), Failure> {
    let (method, name) = match method {
        RamMethod::Auto => (None, "auto"),
        RamMethod::Sba => (Some(MemoryReadMethod::Sba), "sba"),
        RamMethod::Progbuf => (Some(MemoryReadMethod::ProgramBuffer), "progbuf"),
        RamMethod::Abstract => (Some(MemoryReadMethod::Abstract), "abstract"),
    };
    let session = session(held, target, true)?;
    let speed = match session.ask(&IpcRequest::RamSpeedTest {
        session: session.id(),
        addr: u64::from(addr),
        len,
        runs,
        method,
    })? {
        IpcResponse::RamSpeed { speed } => speed,
        other => return Err(output::unexpected("ram_speed_test", &other)),
    };
    crate::outln!(
        "RAM {:#010x}, {} bytes, {}, {} pass(es) per direction",
        speed.addr,
        speed.len,
        name,
        speed.runs
    );
    if speed.verified {
        crate::outln!("Write  {:.0} B/s", speed.write_bytes_per_second);
        crate::outln!("Read   {:.0} B/s", speed.read_bytes_per_second);
    }
    crate::outln!("Verified: {}  Restored: {}", speed.verified, speed.restored);

    if !speed.restored || !speed.verified {
        return Err(Failure {
            exit: Exit::Refused,
            message: if !speed.restored {
                "original RAM contents failed readback verification".into()
            } else {
                "RAM test pattern failed readback verification".into()
            },
        });
    }
    Ok(())
}

pub fn write(
    target: &Target,
    held: &mut Option<Session>,
    addr: u32,
    bytes: &[u8],
) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    session.ok_with_bulk(
        &IpcRequest::WriteMemory {
            session: session.id(),
            addr,
            len: bytes.len() as u32,
        },
        bytes,
    )?;
    crate::outln!("wrote {} bytes at {}", bytes.len(), Hex(addr));
    Ok(())
}

pub fn regs(target: &Target, held: &mut Option<Session>, names: &[String]) -> Result<(), Failure> {
    let session = session(held, target, false)?;

    // Optional floating-point registers and CSRs may fault even when the
    // target reports their descriptions. Keep the default snapshot to the
    // integer registers and machine status.
    let labels: Vec<(String, Option<u32>)> = if names.is_empty() {
        let description = target_description(session)?;
        description
            .registers
            .into_iter()
            .filter(|register| register.group == "general" || register.name == "mstatus")
            .map(|register| {
                let gpr = (register.group == "general" && register.regnum < 32)
                    .then_some(register.regnum);
                (register.name, gpr)
            })
            .collect()
    } else {
        names.iter().map(|name| (name.clone(), None)).collect()
    };

    let request = IpcRequest::ReadRegistersWide {
        session: session.id(),
        names: labels.iter().map(|(name, _)| name.clone()).collect(),
    };
    let values = match session
        .ask(&request)
        .map_err(|error| error.context("reading target registers".into()))?
    {
        IpcResponse::WideValues { values } => values,
        other => return Err(output::unexpected("read_registers_wide", &other)),
    };

    if values.len() != labels.len() {
        return Err(Failure::from(probex_proto::ClientError::InvalidResponse));
    }
    for ((name, gpr), value) in labels.into_iter().zip(values) {
        let label = match gpr {
            Some(index) => format!("x{index} ({name})"),
            None => name,
        };
        crate::outln!("{label:<12} 0x{value:08x} {value}");
    }
    Ok(())
}

pub fn write_registers(
    target: &Target,
    held: &mut Option<Session>,
    writes: Vec<(String, u32)>,
) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    let count = writes.len();
    session.ok(&IpcRequest::WriteRegistersBatch {
        session: session.id(),
        writes,
    })?;
    crate::outln!("wrote {count} register(s)");
    Ok(())
}

pub fn watch(
    target: &Target,
    held: &mut Option<Session>,
    action: crate::watch::Watch,
    one_shot: bool,
) -> Result<(), Failure> {
    let needs_control = !matches!(action, crate::watch::Watch::List);
    action.run(session(held, target, needs_control)?, one_shot)
}

pub fn halt(target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    let (runtime, id) = session.runtime();
    runtime.debug_halt(id)?;
    crate::outln!("halted");
    Ok(())
}

pub fn resume(
    target: &Target,
    held: &mut Option<Session>,
    if_stop: Option<u64>,
) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    let (runtime, id) = session.runtime();
    let (_, at) = runtime.debug_resume(id, target.hart, if_stop)?;
    if let Some(stop_id) = if_stop {
        let Some(at) = at else {
            return Err(Failure {
                exit: crate::exit::Exit::Refused,
                message: format!(
                    "hart {} has no matching current stop {stop_id}",
                    target.hart
                ),
            });
        };
        crate::outln!("resumed stop {stop_id} at {at}");
    } else {
        crate::outln!("resumed");
    }
    Ok(())
}

pub fn step(target: &Target, held: &mut Option<Session>, n: u32) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    let (runtime, id) = session.runtime();
    let at = runtime.debug_step(id, n)?;
    // A step receipt identifies exactly one stop. A later stop must never
    // supply the PC printed for this step.
    let observed = if let Some(at) = at {
        let snapshot = runtime.debug_stop_snapshot(id)?;
        let stop = snapshot
            .stop
            .filter(|s| {
                snapshot.hart == target.hart
                    && snapshot.state == probex_proto::TargetState::Halted
                    && s.event.hart == target.hart
                    && s.event.at == at
                    && s.event.reason == probex_proto::StopReason::SingleStep
            })
            .ok_or_else(|| Failure {
                exit: Exit::Refused,
                message: "step completed but its stop changed before PC readout".into(),
            })?;
        stop.event.pc
    } else {
        None
    };
    let pc = match observed {
        Some(pc) => pc,
        None => match session.ask(&IpcRequest::ReadRegister {
            session: session.id(),
            name: "pc".to_string(),
        })? {
            IpcResponse::Value { value } => u64::from(value),
            other => return Err(output::unexpected("read_register", &other)),
        },
    };
    crate::outln!("stepped {n}; pc 0x{pc:08x}");
    Ok(())
}

/// How the caller asked for the reset to happen.
///
/// **Two forms, and the difference is who holds the target knowledge.**
/// `--kind` names one of `CONTRACTS.md` §3.5's five mechanisms, and the daemon
/// executes it. `--profile` names a board profile, and that expansion is the
/// *frontend's* job (`GDBSERVER-DESIGN.md` §4.2) - which is why this crate
/// refuses `--profile` rather than guessing: the profile directory lives with
/// the gdbserver, and a second copy here would be a second table to keep.
pub enum Reset {
    Kind { kind: ResetKind, halt: bool },
}

impl Reset {
    fn into_request(self) -> ResetRequest {
        match self {
            Reset::Kind { kind, halt } => ResetRequest {
                kind,
                halt,
                // §3.5 requires `min <= default <= max` and the daemon refuses
                // a triple that is not ordered. These are the halves of the
                // bound the caller owns; the mechanism's own required delay is
                // the daemon's.
                delay: ResetDelay {
                    min_ms: 0,
                    default_ms: 50,
                    max_ms: 5_000,
                },
                writes: Vec::new(),
                // **None, and not a flag.** The private-TAP geometry is target
                // knowledge, and this crate's own note above says why it does
                // not carry a second copy of the profile directory: `--profile`
                // expands it on the gdbserver side. `--kind soft` here is
                // therefore the mechanism without its parameters, which the
                // daemon refuses - reach the GPCR reset through a profile.
                gpcr: None,
            },
        }
    }
}

pub fn reset(target: &Target, held: &mut Option<Session>, reset: Reset) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    let outcome = match session.ask(&IpcRequest::Reset {
        session: session.id(),
        request: reset.into_request(),
    })? {
        IpcResponse::ResetOutcome { outcome } => outcome,
        other => return Err(output::unexpected("reset", &other)),
    };

    // **`mechanism_used`, reported as itself.** A reset that degraded says so:
    // a caller who asked for a hart reset and got a system reset has been told
    // the target came back up when it did not.
    crate::outln!(
        "reset used {:?}; {}",
        outcome.mechanism_used,
        if outcome.halted { "halted" } else { "running" }
    );
    Ok(())
}

pub fn set_breakpoint(
    target: &Target,
    held: &mut Option<Session>,
    addr: u32,
    hardware: bool,
    one_shot: bool,
) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    let kind = if hardware {
        probex_proto::BreakpointKind::Hardware
    } else {
        probex_proto::BreakpointKind::Software
    };
    // **The daemon answers with the id it allocated**, not a bare `Ok`: a
    // hardware trigger owns one of a small, shared set of slots, and the id is
    // what a later clear or list can name. Accepting only `Ok` here made every
    // `break` report "Invalid response format" while the breakpoint was in
    // fact set.
    let id = match session.ask(&IpcRequest::SetBreakpoint {
        session: session.id(),
        kind,
        addr,
    })? {
        IpcResponse::BreakpointId { id } => Some(id),
        IpcResponse::Ok => None,
        other => return Err(output::unexpected("set_breakpoint", &other)),
    };
    // **In one-shot mode this breakpoint is gone when this process exits** -
    // the daemon releases what a session took when the session ends. Said out
    // loud because the alternative is a person discovering it later.
    crate::outln!(
        "breakpoint at {} ({}{})",
        Hex(addr),
        if hardware { "hardware" } else { "software" },
        id.map(|id| format!(", id {id}")).unwrap_or_default()
    );
    // Said out loud rather than discovered later: in one-shot mode this
    // session ends as soon as the command returns, and the daemon releases what
    // a session took when it ends.
    if one_shot {
        crate::outln!(
            "note: this session ends when the command returns, and the daemon releases its \
             breakpoints then. Use `shell` for a breakpoint that outlives one command."
        );
    }
    Ok(())
}

pub fn clear_breakpoint(
    target: &Target,
    held: &mut Option<Session>,
    addr: u32,
) -> Result<(), Failure> {
    let session = session(held, target, true)?;
    session.ok(&IpcRequest::ClearBreakpoint {
        session: session.id(),
        addr,
    })?;
    crate::outln!("cleared {}", Hex(addr));
    Ok(())
}

pub fn breakpoints(target: &Target, held: &mut Option<Session>) -> Result<(), Failure> {
    let session = session(held, target, false)?;
    let breakpoints = match session.ask(&IpcRequest::ListBreakpoints {
        session: session.id(),
    })? {
        IpcResponse::Breakpoints { breakpoints } => breakpoints,
        other => return Err(output::unexpected("list_breakpoints", &other)),
    };

    if breakpoints.is_empty() {
        crate::outln!("no breakpoints");
    }
    for (addr, kind, enabled) in breakpoints {
        // **The state is part of the row.** The daemon still holds a disabled
        // breakpoint, so leaving it out would be a list that disagrees with the
        // daemon; printing it as if it were armed would be worse.
        crate::outln!(
            "{} {kind:?}{}",
            Hex(addr),
            if enabled { "" } else { " (disabled)" }
        );
    }
    Ok(())
}

pub fn flash(
    target: &Target,
    held: &mut Option<Session>,
    image: &Path,
    base: u64,
    verify: bool,
    board: &str,
) -> Result<(), Failure> {
    let board = match (target.device.as_deref(), board) {
        (Some(device), "") => device,
        (Some(device), board) if board.eq_ignore_ascii_case(device) => device,
        (Some(device), board) => {
            return Err(Failure::usage(format!(
                "flash board '{board}' does not match the selected device '{device}'"
            )));
        }
        (None, "") => {
            return Err(Failure::usage(
                "flash requires a target profile from --device or --board",
            ))
        }
        (None, board) => board,
    };
    use probex_targets::xpi;
    let extension = image
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let images = if matches!(extension.as_str(), "elf" | "axf" | "hex" | "ihex") {
        use probex_cortex::image::{load_for, EM_RISCV};
        load_for(image, 0, EM_RISCV)
            .map_err(|e| Failure::usage(format!("invalid .{extension} image: {e}")))?
            .into_iter()
            .map(|s| (s.region.start, s.bytes))
            .collect::<Vec<_>>()
    } else {
        let bytes = std::fs::read(image)
            .map_err(|e| Failure::usage(format!("{}: {e}", image.display())))?;
        // A raw backup may start with an embedded, incomplete ELF header.
        if bytes.starts_with(b"\x7fELF") && object::File::parse(bytes.as_slice()).is_ok() {
            return Err(Failure::usage("Use the .elf extension for an ELF image"));
        }
        if let Some((profile, address)) = probex_targets::Boards::bundled()
            .wch_program(board, target.transport, base, bytes.len())
            .map_err(Failure::usage)?
        {
            return flash_chunk(
                session(held, target, true)?,
                address,
                &bytes,
                verify,
                profile.manifest_reference().to_owned(),
                "WCH",
            );
        }
        vec![(
            u32::try_from(base).map_err(|_| Failure::usage("Flash base exceeds RV32"))?,
            bytes,
        )]
    };
    let banks = xpi::banks(board).map_err(Failure::usage)?;
    let runs = xpi::plan(&banks, &images).map_err(Failure::usage)?;
    if !verify && runs.len() > 1 {
        return Err(Failure::usage(
            "Multi-segment XPI images require verification",
        ));
    }
    let session = session(held, target, true)?;
    let prepared = xpi::preflight(
        &runs,
        session.id(),
        |bank| bank.config.manifest(board),
        |request| session.ask(request).map_err(|e| e.message),
    )
    .map_err(|message| Failure {
        exit: Exit::Refused,
        message,
    })?;
    for group in prepared {
        for run in group.runs {
            flash_chunk(
                session,
                run.address.into(),
                run.bytes,
                verify,
                group.manifest.clone(),
                "XPI",
            )?;
        }
    }
    Ok(())
}

fn flash_chunk(
    session: &mut Session,
    base: u64,
    bytes: &[u8],
    verify: bool,
    manifest: String,
    kind: &str,
) -> Result<(), Failure> {
    match session.ask(&IpcRequest::ConfigureFlash {
        session: session.id(),
        manifest,
    })? {
        IpcResponse::Ok => {}
        other => return Err(output::unexpected("configure_flash", &other)),
    }

    let report = match session.ask_with_bulk(
        &IpcRequest::Flash {
            session: session.id(),
            image_len: bytes.len() as u32,
            base_addr: base,
            verify,
            erase: true,
            progress: false,
        },
        bytes,
    )? {
        IpcResponse::FlashResult { verify_report, .. } => verify_report,
        other => return Err(output::unexpected("flash", &other)),
    };

    if verify && report.as_ref().is_none_or(|r| r.total_bytes != bytes.len()) {
        return Err(Failure {
            exit: crate::exit::Exit::Refused,
            message: format!("missing or incomplete {kind} flash verification"),
        });
    }
    match report {
        Some(report) if report.mismatches.is_empty() => {
            crate::outln!(
                "programmed {} bytes at {} and verified",
                bytes.len(),
                Hex(base as u32)
            );
        }
        Some(report) => {
            // **A mismatch is a failure, and the address is the useful part.**
            // Reporting "verify failed" and stopping would leave the reader to
            // find out where.
            for mismatch in report.mismatches.iter().take(8) {
                eprintln!(
                    "mismatch at {:#010x}: expected {:02x}, read {:02x}",
                    mismatch.addr, mismatch.expected, mismatch.actual
                );
            }
            return Err(Failure {
                exit: crate::exit::Exit::Refused,
                message: format!(
                    "{} of {} bytes did not verify",
                    report.mismatches.len(),
                    report.total_bytes
                ),
            });
        }
        None => crate::outln!(
            "programmed {} bytes at {} (not verified: --no-verify)",
            bytes.len(),
            Hex(base as u32)
        ),
    }
    Ok(())
}

/// RTT, as four verbs rather than one command with a mode flag.
///
/// Derives are for `Invocation`, which is compared in tests: two spellings of
/// the same command must produce the same value, and that is only checkable if
/// the value can be compared.
///
/// **`claim` hands back a socket path, not data.** The daemon hosts a bare byte
/// stream per claim (ARCHITECTURE.md §2), so what a CLI can do with a claim in
/// one command is limited by its own lifetime - which is why `read` here reads
/// *what is waiting now* and exits, rather than pretending to be a viewer.
#[derive(Debug, Clone, PartialEq, Eq, clap::Subcommand)]
pub enum Rtt {
    /// Show the session's status for an RTT up-channel.
    Status {
        #[arg(value_parser = clap::value_parser!(u8).range(0..=15))]
        channel: u8,
    },
    /// Consume buffered data from an RTT up-channel.
    Read {
        #[arg(value_parser = clap::value_parser!(u8).range(0..=15))]
        channel: u8,
        /// Maximum bytes to consume in this call.
        #[arg(long, default_value_t = 4096)]
        bytes: u32,
    },
    #[cfg(feature = "cortex-m")]
    /// Capture one 32-bit word periodically while reading an RTT up-channel.
    Capture {
        #[arg(long, value_parser = crate::dispatch::hex_word)]
        address: u32,
        #[arg(long)]
        period_us: u32,
        #[arg(long, default_value_t = 4096, value_parser = clap::value_parser!(u16).range(1..))]
        samples: u16,
        #[arg(long, default_value_t = 0, value_parser = clap::value_parser!(u8).range(0..=15))]
        channel: u8,
    },
    #[cfg(feature = "cortex-m")]
    /// Find the Cortex-M RTT control block in the given RAM range.
    Scan {
        #[arg(value_parser = crate::dispatch::hex_word)]
        start: u32,
        #[arg(value_parser = clap::value_parser!(u32).range(1..))]
        length: u32,
    },
    #[cfg(feature = "cortex-m")]
    /// List Cortex-M RTT up and down channels.
    Channels,
    #[cfg(feature = "cortex-m")]
    /// Send text or hex bytes to a Cortex-M RTT down-channel.
    Write {
        #[arg(value_parser = clap::value_parser!(u8).range(0..=15))]
        channel: u8,
        data: String,
        #[arg(long)]
        hex: bool,
    },
}

pub fn rtt(target: &Target, held: &mut Option<Session>, action: Rtt) -> Result<(), Failure> {
    match action {
        Rtt::Status { channel } => {
            let session = session(held, target, false)?;
            match session.ask(&IpcRequest::RttStatus {
                channel,
                hart: Some(target.hart),
            })? {
                IpcResponse::RttStatus { status } => crate::outln!("{status:?}"),
                other => return Err(output::unexpected("rtt_status", &other)),
            }
            Ok(())
        }
        Rtt::Read { channel, bytes } => {
            let session = session(held, target, false)?;
            let data = session.read_rtt(Some(target.hart), channel, bytes)?;
            output::print_rtt_bytes(&data);
            Ok(())
        }
        #[cfg(feature = "cortex-m")]
        Rtt::Capture { .. } | Rtt::Scan { .. } | Rtt::Channels | Rtt::Write { .. } => Err(
            Failure::usage("this RTT command requires --transport swd or arm-jtag"),
        ),
    }
}

#[cfg(test)]
mod scripted {
    use std::sync::atomic::{AtomicU32, Ordering};

    use probex_proto::{
        BreakpointKind, BreakpointStatus, ChannelStatus, DaemonError, IpcRequest, IpcResponse,
        LeaseHolder, LeaseKind, ProbeHandle, ProbeInfo, RegisterDescription, ResetKind,
        ResetOutcome, SamplingStatus, SessionId, SessionOpened, SessionState, TargetDescription,
        TargetState, TransportType, UsbLocation, VerifyMismatch, VerifyReport,
    };
    use probex_runtime::RuntimeClient;

    use super::{Reset, Rtt, Target};

    fn description() -> TargetDescription {
        TargetDescription {
            xlen: 32,
            dm: None,
            registers: [
                ("zero", 0, 32, "general"),
                ("pc", 32, 32, "general"),
                ("f0", 33, 64, "float"),
                ("mstatus", 833, 32, "csr"),
            ]
            .into_iter()
            .map(|(name, regnum, bitsize, group)| RegisterDescription {
                name: name.into(),
                regnum,
                bitsize,
                feature: group.into(),
                group: group.into(),
                writable: true,
                type_hint: None,
            })
            .collect(),
        }
    }

    fn session_state() -> SessionState {
        SessionState {
            target_state: TargetState::Halted,
            transport: TransportType::Jtag4Wire,
            control_lease: Some(LeaseHolder {
                kind: LeaseKind::Human,
                client: "probex-cli".to_string(),
                since: 1,
            }),
            breakpoints: BreakpointStatus {
                hardware: 1,
                software: 0,
                slots_total: 2,
            },
            sampling: SamplingStatus {
                running: true,
                frequency_hz: 1000,
                error: None,
            },
            claims: Vec::new(),
            observations: 0,
            event_subscriptions: 0,
            frames: None,
            usb: None,
        }
    }

    fn reply(request: &IpcRequest, _bulk: &[u8]) -> IpcResponse {
        static ATTACHES: AtomicU32 = AtomicU32::new(0);
        static FLASHES: AtomicU32 = AtomicU32::new(0);
        match request {
            IpcRequest::Attach { config, .. } => {
                if ATTACHES.fetch_add(1, Ordering::Relaxed) == 0 {
                    return IpcResponse::Error {
                        error: DaemonError::AttachFailed {
                            reason: "interface is busy (errno 16)".to_string(),
                        },
                    };
                }
                let clock_hz = if config.clock_hz == 0 {
                    10_000_000
                } else {
                    config.clock_hz
                };
                IpcResponse::Opened {
                    opened: SessionOpened {
                        wch: None,
                        session: SessionId(5),
                        transport: TransportType::Jtag4Wire,
                        clock_hz,
                    },
                }
            }
            IpcRequest::ListProbes => IpcResponse::Probes {
                probes: vec![ProbeInfo {
                    handle: ProbeHandle("1:17".to_string()),
                    product: Some("ProbeX".into()),
                    usb: UsbLocation {
                        vid: 0x34b7,
                        pid: 0x1000,
                        bus: "1".to_string(),
                        address: 17,
                        port_path: Vec::new(),
                    },
                    serial: Some("ABC".to_string()),
                    firmware: None,
                }],
            },
            IpcRequest::Status { .. } => IpcResponse::SessionState {
                state: Box::new(session_state()),
            },
            IpcRequest::ReadMemory { .. } => IpcResponse::Data {
                data: vec![0x13, 0x00, 0x00, 0x00],
            },
            IpcRequest::TargetDescription { .. } => IpcResponse::TargetDescription {
                description: description(),
            },
            IpcRequest::ReadRegistersWide { names, .. } => {
                let values = match names.as_slice() {
                    [zero, pc, status] if zero == "zero" && pc == "pc" && status == "mstatus" => {
                        vec![0, 0x8000_0100, 0x1800]
                    }
                    [name] if name == "f0" => vec![0x3ff0_0000_0000_0000],
                    _ => panic!("unexpected register batch {names:?}"),
                };
                IpcResponse::WideValues { values }
            }
            IpcRequest::GetStopSnapshot { .. } => IpcResponse::StopSnapshot {
                snapshot: probex_proto::StopSnapshot {
                    context_revision: Some(3),
                    hart: 0,
                    state: TargetState::Halted,
                    stop: Some(probex_proto::ObservedStop {
                        id: 42,
                        event: probex_proto::StopEvent {
                            hart: 0,
                            reason: probex_proto::StopReason::SingleStep,
                            pc: Some(0x8000_0100),
                            attribution: probex_proto::Attribution::Unavailable,
                            at: 4,
                            cycle: None,
                        },
                    }),
                },
            },
            IpcRequest::Halt { .. }
            | IpcRequest::WriteMemory { .. }
            | IpcRequest::ClearBreakpoint { .. } => IpcResponse::Ok,
            IpcRequest::Resume { .. } | IpcRequest::Step { .. } => IpcResponse::Resumed { at: 4 },
            IpcRequest::Reset { .. } => IpcResponse::ResetOutcome {
                outcome: ResetOutcome {
                    mechanism_used: ResetKind::Ndm,
                    halted: true,
                    hart_index: 0,
                },
            },
            IpcRequest::SetBreakpoint { .. } => IpcResponse::BreakpointId { id: 7 },
            IpcRequest::ListBreakpoints { .. } => IpcResponse::Breakpoints {
                breakpoints: vec![(0x8000_0100, BreakpointKind::Hardware, false)],
            },
            IpcRequest::Flash { .. } => {
                let which = FLASHES.fetch_add(1, Ordering::Relaxed);
                let verify_report = match which {
                    0 => None,
                    1 => Some(VerifyReport {
                        total_bytes: 4,
                        mismatches: Vec::new(),
                    }),
                    _ => Some(VerifyReport {
                        total_bytes: 4,
                        mismatches: vec![VerifyMismatch {
                            addr: 0x8000_0000,
                            expected: 0x11,
                            actual: 0xff,
                        }],
                    }),
                };
                IpcResponse::FlashResult {
                    timings: None,
                    verify_report,
                }
            }
            IpcRequest::ConfigureFlash { manifest, .. } => {
                let value: serde_json::Value = serde_json::from_str(manifest).unwrap();
                let expected = match value["target"].as_str().unwrap() {
                    "hpm6e00evk" => "0xf3000000",
                    "hpm6750evk2" => "0xf3040000",
                    "hpm5100evk" => "0xf00e0000",
                    board => panic!("unexpected board {board}"),
                };
                assert_eq!(value["xpi_nor"]["controller_base"], expected);
                IpcResponse::Ok
            }
            IpcRequest::RamSpeedTest {
                addr,
                len,
                runs,
                method,
                ..
            } => {
                assert_eq!((*addr, *len), (0x20_0000, 4096));
                match runs {
                    3 => assert_eq!(*method, Some(probex_proto::MemoryReadMethod::ProgramBuffer)),
                    4 => assert_eq!(*method, None),
                    _ => panic!("unexpected RAM benchmark"),
                }
                IpcResponse::RamSpeed {
                    speed: probex_proto::RamSpeed {
                        addr: *addr,
                        len: *len,
                        runs: *runs,
                        write_bytes_per_second: 4096.0,
                        read_bytes_per_second: 8192.0,
                        verified: true,
                        restored: true,
                    },
                }
            }
            IpcRequest::RttStatus { .. } => IpcResponse::RttStatus {
                status: ChannelStatus {
                    channel: 0,
                    claimed: true,
                    consumer: Some("cli".to_string()),
                },
            },
            _ => IpcResponse::Ok,
        }
    }

    #[test]
    fn every_command_keeps_the_reply_it_was_written_for() {
        let client = RuntimeClient::with_responder(reply);
        let target = Target::new(
            "1:17".to_string(),
            0,
            10_000_000,
            TransportType::Jtag4Wire,
            false,
        )
        .with_client(client);
        let mut held = None;

        super::probes(&target).expect("probes");
        super::status(&target, &mut held).expect("status");
        super::read(&target, &mut held, 0x2000_0000, 4).expect("read");
        let benchmark = crate::dispatch::Invocation::RamSpeed {
            addr: 0x20_0000,
            len: 4096,
            method: super::RamMethod::Progbuf,
            runs: 3,
        };
        crate::dispatch::run(&target, &mut held, false, benchmark).expect("ram-speed");
        let auto = crate::shell::parse("ram-speed 200000 4096 --method auto --runs 4").unwrap();
        crate::dispatch::run(&target, &mut held, false, auto).expect("auto ram-speed");
        super::regs(&target, &mut held, &[]).expect("regs");
        super::regs(&target, &mut held, &["f0".into()]).expect("wide named register");
        super::halt(&target, &mut held).expect("halt");
        super::write(&target, &mut held, 0x2000_0000, &[0x11, 0x22]).expect("write");
        super::resume(&target, &mut held, None).expect("resume");
        super::step(&target, &mut held, 1).expect("step");
        super::reset(
            &target,
            &mut held,
            Reset::Kind {
                kind: ResetKind::Ndm,
                halt: true,
            },
        )
        .expect("reset");
        super::set_breakpoint(&target, &mut held, 0x8000_0100, true, true).expect("break");
        super::clear_breakpoint(&target, &mut held, 0x8000_0100).expect("clear");
        super::breakpoints(&target, &mut held).expect("list");

        let image = std::env::temp_dir().join(format!("probex-cli-image-{}", std::process::id()));
        std::fs::write(&image, [0x11, 0x22, 0x33, 0x44]).expect("image");
        let refused = super::flash(&target, &mut held, &image, 0x8000_0000, true, "unknown")
            .expect_err("unknown board");
        assert!(refused.message.contains("unknown"), "{}", refused.message);
        super::flash(&target, &mut held, &image, 0x8000_0000, false, "hpm6e00evk")
            .expect("unverified");
        super::flash(&target, &mut held, &image, 0x8000_0000, true, "hpm6750evk2")
            .expect("verified");
        let mismatched = super::flash(&target, &mut held, &image, 0x8000_0000, true, "hpm5100evk")
            .expect_err("mismatch");
        assert!(
            mismatched.message.contains("did not verify"),
            "{}",
            mismatched.message
        );

        super::rtt(&target, &mut held, Rtt::Status { channel: 0 }).expect("rtt status");
        super::rtt(
            &target,
            &mut held,
            Rtt::Read {
                channel: 0,
                bytes: 8,
            },
        )
        .expect("rtt read");
    }

    #[test]
    fn xpi_hex_probes_both_before_erase_and_selects_each_controller() {
        use std::sync::{Arc, Mutex};
        let image = std::env::temp_dir().join(format!("probex-dual-{}.hex", std::process::id()));
        // Deliberately place XPI1 first. There is no payload in the gap.
        std::fs::write(
            &image,
            ":0200000490006A\n:01100000BB34\n:0200000480007A\n:01100000AA45\n:00000001FF\n",
        )
        .unwrap();
        for available in [false, true] {
            let trace = Arc::new(Mutex::new(Vec::<(&str, u64)>::new()));
            let events = trace.clone();
            let client = RuntimeClient::with_responder(move |request, bulk| {
                let mut events = events.lock().unwrap();
                match request {
                    IpcRequest::Attach { config, .. } => IpcResponse::Opened {
                        opened: SessionOpened {
                            wch: None,
                            session: SessionId(5),
                            transport: TransportType::Jtag4Wire,
                            clock_hz: config.clock_hz,
                        },
                    },
                    IpcRequest::Detach { .. } => IpcResponse::Ok,
                    IpcRequest::ConfigureFlash { manifest, .. } => {
                        let v: serde_json::Value = serde_json::from_str(manifest).unwrap();
                        let addr = if v["xpi_nor"]["controller_base"] == "0xf3040000" {
                            0x80000000u64
                        } else {
                            assert_eq!(v["xpi_nor"]["controller_base"], "0xf3044000");
                            0x90000000
                        };
                        if events.iter().filter(|event| event.0 == "probe").count() == 2 {
                            assert_eq!(
                                v["xpi_nor"]["expected_geometry"],
                                serde_json::json!([0x1000000, 256, 4096])
                            );
                            assert!(v["xpi_nor"]["window_size"].as_u64().unwrap() > 0);
                        }
                        events.push(("select", addr));
                        IpcResponse::Ok
                    }
                    IpcRequest::FlashGeometry { .. } => {
                        let addr = events.last().unwrap().1;
                        events.push(("probe", addr));
                        IpcResponse::Geometry {
                            geometry: probex_proto::FlashGeometry {
                                total_size: if !available && addr == 0x90000000 {
                                    4096
                                } else {
                                    0x1000000
                                },
                                page_size: 256,
                                sector_size: 4096,
                                block_size: 65536,
                                jedec_id: None,
                                jedec_continuations: None,
                                sfdp: None,
                                legacy_id: None,
                                uid_read_valid: None,
                            },
                        }
                    }
                    IpcRequest::Flash {
                        base_addr,
                        verify,
                        erase,
                        ..
                    } => {
                        assert!(*verify && *erase);
                        assert_eq!(
                            bulk,
                            if *base_addr == 0x80001000 {
                                &[0xaa]
                            } else {
                                &[0xbb]
                            }
                        );
                        events.push(("write", *base_addr));
                        IpcResponse::FlashResult {
                            timings: None,
                            verify_report: Some(VerifyReport {
                                total_bytes: bulk.len(),
                                mismatches: vec![],
                            }),
                        }
                    }
                    other => panic!("unexpected request {other:?}"),
                }
            });
            let target = Target::new(
                "test-probe".into(),
                0,
                8_000_000,
                TransportType::Jtag4Wire,
                false,
            )
            .with_client(client);
            let result = super::flash(&target, &mut None, &image, 0, true, "hpm6300evk");
            let mut expected = vec![
                ("select", 0x80000000),
                ("probe", 0x80000000),
                ("select", 0x90000000),
                ("probe", 0x90000000),
            ];
            if available {
                result.unwrap();
                expected.extend([
                    ("select", 0x80000000),
                    ("write", 0x80001000),
                    ("select", 0x90000000),
                    ("write", 0x90001000),
                ]);
            } else {
                assert!(result.unwrap_err().message.contains("xpi1"));
            }
            assert_eq!(*trace.lock().unwrap(), expected);
        }
        std::fs::remove_file(image).unwrap();
    }

    #[test]
    fn flash_passes_a_raw_backup_with_an_elf_prefix_unchanged() {
        let captured_backup = std::env::var_os("PROBEX_CLI_FLASH_BACKUP");
        let image = captured_backup.as_ref().map_or_else(
            || {
                std::env::temp_dir().join(format!(
                    "probex-cli-flash-backup-{}.bin",
                    std::process::id()
                ))
            },
            std::path::PathBuf::from,
        );
        if captured_backup.is_none() {
            // The captured header points to a section table outside the 72 KiB dump.
            let header = b"\x7fELF\x01\x01\x01\0\0\0\0\0\0\0\0\0\x02\0\xf3\0\x01\0\0\0\0\x30\0\x80\x34\0\0\0\xe4\x76\x14\0\x01\0\0\0\x34\0\x20\0\x08\0\x28\0\x23\0\x22\0";
            let mut bytes = vec![0xff; 0x1_2000];
            bytes[..header.len()].copy_from_slice(header);
            std::fs::write(&image, bytes).expect("write test backup");
        }
        let expected = std::fs::read(&image).expect("read test backup");
        assert!(expected.starts_with(b"\x7fELF"));
        let client = RuntimeClient::with_responder(move |request, bulk| match request {
            IpcRequest::Attach { config, .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(5),
                    transport: TransportType::Jtag4Wire,
                    clock_hz: config.clock_hz,
                },
            },
            IpcRequest::ConfigureFlash { .. } | IpcRequest::Detach { .. } => IpcResponse::Ok,
            IpcRequest::Flash {
                base_addr,
                image_len,
                verify,
                erase,
                ..
            } => {
                assert_eq!(
                    (*base_addr, *image_len),
                    (0x8000_0000, expected.len() as u32)
                );
                assert!(*verify && *erase);
                assert!(bulk == expected, "Flash payload differs from the backup");
                IpcResponse::FlashResult {
                    timings: None,
                    verify_report: Some(VerifyReport {
                        total_bytes: bulk.len(),
                        mismatches: Vec::new(),
                    }),
                }
            }
            other => panic!("unexpected request {other:?}"),
        });
        let target = Target::new(
            "test-probe".into(),
            0,
            8_000_000,
            TransportType::Jtag4Wire,
            false,
        )
        .with_client(client);
        let result = super::flash(&target, &mut None, &image, 0x8000_0000, true, "hpm5100evk");
        if captured_backup.is_none() {
            std::fs::remove_file(&image).expect("remove test backup");
        }
        result.expect("program raw backup");
    }

    #[test]
    fn watchpoint_lifecycle_stays_in_one_shell_session() {
        use probex_proto::{WatchpointCapabilities, WatchpointOptions};
        use std::sync::Mutex;

        let options = WatchpointOptions {
            access_size: 4,
            length: 16,
            value: Some(0x1234),
            value_mask: 0xff,
        };
        let active = Mutex::new(false);
        let opened = AtomicU32::new(0);
        let client = RuntimeClient::with_responder(move |request, _| {
            let mut active = active.lock().unwrap();
            match request {
                IpcRequest::Attach { .. } => {
                    assert_eq!(opened.fetch_add(1, Ordering::Relaxed), 0);
                    IpcResponse::Opened {
                        opened: SessionOpened {
                            wch: None,
                            session: SessionId(7),
                            transport: TransportType::Jtag4Wire,
                            clock_hz: 25_000_000,
                        },
                    }
                }
                IpcRequest::GetStopSnapshot {
                    session: SessionId(7),
                } => IpcResponse::StopSnapshot {
                    snapshot: probex_proto::StopSnapshot {
                        context_revision: Some(3),
                        hart: 0,
                        state: TargetState::Halted,
                        stop: Some(probex_proto::ObservedStop {
                            id: 42,
                            event: probex_proto::StopEvent {
                                hart: 0,
                                reason: probex_proto::StopReason::HaltRequest,
                                pc: Some(0x2000),
                                attribution: probex_proto::Attribution::Unavailable,
                                at: 11,
                                cycle: None,
                            },
                        }),
                    },
                },
                IpcRequest::ResumeIfStop {
                    session: SessionId(7),
                    hart: 0,
                    stop_id,
                } => IpcResponse::ConditionalResume {
                    at: (*stop_id == 42).then_some(12),
                },
                IpcRequest::ProbeWatchpointCapabilities {
                    session: SessionId(7),
                } => IpcResponse::WatchpointCapabilities {
                    capabilities: WatchpointCapabilities {
                        slot_count: 2,
                        slots: vec![],
                    },
                },
                IpcRequest::SetWatchpoint {
                    session: SessionId(7),
                    kind: BreakpointKind::WatchAccess,
                    addr: 0x2000,
                    options: actual,
                } => {
                    assert_eq!(actual, &options);
                    assert!(!*active);
                    *active = true;
                    IpcResponse::BreakpointId { id: 0x2000 }
                }
                IpcRequest::ListWatchpoints {
                    session: SessionId(7),
                } => IpcResponse::Watchpoints {
                    points: if *active {
                        vec![(0x2000, options.clone(), 2)]
                    } else {
                        vec![]
                    },
                },
                IpcRequest::ListBreakpoints {
                    session: SessionId(7),
                } => IpcResponse::Breakpoints {
                    breakpoints: vec![(0x2000, BreakpointKind::WatchAccess, true)],
                },
                IpcRequest::ClearBreakpoint {
                    session: SessionId(7),
                    addr: 0x2000,
                } => {
                    assert!(*active);
                    *active = false;
                    IpcResponse::Ok
                }
                IpcRequest::WriteRegistersBatch {
                    session: SessionId(7),
                    writes,
                } => {
                    assert_eq!(writes, &[("a0".into(), 0x100), ("a0".into(), 0x200)]);
                    IpcResponse::Ok
                }
                IpcRequest::Detach {
                    session: SessionId(7),
                    ..
                } => {
                    assert!(!*active);
                    IpcResponse::Ok
                }
                other => panic!("unexpected {other:?}"),
            }
        });
        let target = Target::new("any".into(), 0, 25_000_000, TransportType::Jtag4Wire, false)
            .with_client(client);
        let mut held = None;
        for line in [
            "stop-snapshot",
            "resume --if-stop 42",
            "watch caps",
            "watch set 2000 --access access --length 16 --access-size 4 --value 1234 --value-mask ff",
            "watch list", "watch clear 2000", "watch list", "regs-write a0=0x100 a0=200",
        ] {
            let invocation = crate::shell::parse(line).unwrap();
            crate::dispatch::run(&target, &mut held, false, invocation).expect(line);
        }
        let stale = crate::shell::parse("resume --if-stop 41").unwrap();
        let error = crate::dispatch::run(&target, &mut held, false, stale.clone()).unwrap_err();
        assert_eq!(error.exit, crate::exit::Exit::Refused);
        let error = crate::dispatch::run(&target, &mut None, true, stale).unwrap_err();
        assert_eq!(error.exit, crate::exit::Exit::Usage);
        let clear_again = crate::shell::parse("watch clear 2000").unwrap();
        let error = crate::dispatch::run(&target, &mut held, false, clear_again).unwrap_err();
        assert!(error.message.contains("no session watchpoint"));
    }

    #[test]
    fn mismatched_configured_clock_is_rejected() {
        let client = RuntimeClient::with_responder(|request, _| match request {
            IpcRequest::Attach { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(1),
                    transport: TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            _ => IpcResponse::Ok,
        });
        let target = Target::new(
            "any".to_string(),
            0,
            20_000_000,
            TransportType::Jtag4Wire,
            false,
        )
        .with_client(client);
        let mut held = None;
        let error = super::read(&target, &mut held, 0x2000_0000, 4).unwrap_err();
        assert!(error.message.contains("20000000 Hz"), "{}", error.message);
    }
}
