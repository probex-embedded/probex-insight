// SPDX-License-Identifier: BSD-3-Clause
//! RISC-V stop commands share the runtime's stop identity and DM plan with MCP.

use crate::commands::{session, Target};
use crate::exit::{Exit, Failure};
use crate::session::Session;
use probex_runtime::{CoreControl, DebugTarget, RiscvContextKind, RiscvStopContext};
use probex_symbols::{ElfImage, SymbolError};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
enum Kind {
    Brief,
    Fault,
    Breakpoint,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, clap::Args)]
pub(crate) struct Options {
    /// Read fresh registers belonging to this RISC-V stop.
    #[arg(long, value_enum)]
    context: Option<Kind>,
    /// Use this RV32 ELF's CFI and source lines. Implies --context breakpoint.
    #[arg(long)]
    elf: Option<PathBuf>,
    /// Maximum frames including the stopped PC (default 8).
    #[arg(long, requires = "elf", value_parser = clap::value_parser!(u8).range(1..=9))]
    max_frames: Option<u8>,
}

impl Options {
    pub(crate) fn enabled(&self) -> bool {
        self.context.is_some() || self.elf.is_some()
    }

    fn prepare(&self) -> Result<(Option<RiscvContextKind>, Option<ElfImage>), Failure> {
        let kind = match self.context {
            Some(Kind::Brief) => RiscvContextKind::Brief,
            Some(Kind::Fault) => RiscvContextKind::Fault,
            Some(Kind::Breakpoint) => RiscvContextKind::Breakpoint,
            None if self.elf.is_some() => RiscvContextKind::Breakpoint,
            None => return Ok((None, None)),
        };
        let elf = if let Some(path) = &self.elf {
            if !matches!(kind, RiscvContextKind::Breakpoint) {
                return Err(Failure::usage("--elf requires breakpoint context"));
            }
            let image = ElfImage::load(path)
                .map_err(|e| Failure::usage(format!("{}: {e}", path.display())))?;
            if image.is_arm() || image.is_64bit() {
                return Err(Failure::usage("--elf requires an RV32 target image"));
            }
            Some(image)
        } else {
            None
        };
        Ok((Some(kind), elf))
    }
}

pub(crate) fn run(
    target: &Target,
    held: &mut Option<Session>,
    opts: Options,
    action: CoreControl,
) -> Result<(), Failure> {
    // Validate symbols before issuing any halt or step.
    let (kind, elf) = opts.prepare()?;
    let depth = if elf.is_some() {
        opts.max_frames.unwrap_or(8) - 1
    } else {
        0
    };
    let ranges = elf
        .as_ref()
        .filter(|_| depth > 0)
        .map_or(&[][..], ElfImage::rv32_frame_ranges);
    let plan = (ranges, depth, None);
    let control = matches!(action, CoreControl::Halt | CoreControl::Step { .. });
    let (client, id) = session(held, target, control)?.runtime();
    let events = matches!(action, CoreControl::WaitStop { .. })
        .then(|| client.subscribe_events(id))
        .transpose()?;
    let result = client.debug_core_control_cancellable(
        id,
        DebugTarget::Riscv { hart: target.hart },
        action,
        matches!(kind, Some(RiscvContextKind::Breakpoint)).then_some(plan),
        |timeout| {
            events
                .as_ref()
                .ok_or(std::sync::mpsc::RecvTimeoutError::Disconnected)?
                .recv_timeout(timeout)
        },
        || false,
    )?;
    match (&result.snapshot, action) {
        (Some(snapshot), _) if result.stopped == Some(false) => {
            let CoreControl::WaitStop { timeout, .. } = action else {
                unreachable!()
            };
            return Err(Failure {
                exit: Exit::Transport,
                message: format!(
                    "hart {} did not halt within {} ms ({:?})",
                    snapshot.hart,
                    timeout.as_millis(),
                    snapshot.state
                ),
            });
        }
        (
            Some(snapshot),
            CoreControl::StopSnapshot | CoreControl::Status | CoreControl::WaitStop { .. },
        ) => {
            crate::output::print_stop_snapshot(snapshot.clone(), target.human_output);
        }
        (_, CoreControl::Halt) => {
            crate::outln!("halted");
            if let Some(e) = &result.snapshot_error {
                return Err(context_error(e));
            }
        }
        (_, CoreControl::Step { count, .. }) => crate::outln!("stepped {count}"),
        _ => return Err(context_error("unexpected control reply")),
    }
    let Some(kind) = kind else { return Ok(()) };
    let Some(capture) = client
        .riscv_stop_context(id, target.hart, &result, kind, plan)
        .map_err(context_error)?
    else {
        return Ok(());
    };
    crate::outln!("context hart {} stop {}", capture.hart, capture.stop_id);
    for (name, value) in &capture.registers {
        crate::outln!("reg {name} {value:#010x}");
    }
    if let Some(elf) = elf {
        print_stack(&elf, &capture, depth as usize + 1)?;
    }
    Ok(())
}

fn context_error(error: impl std::fmt::Display) -> Failure {
    Failure {
        exit: Exit::Refused,
        message: format!(
            "stop context unavailable ({error}). Do not repeat a completed control action"
        ),
    }
}

/// Unwind only the verified pairs already delivered by the probe. No
/// speculative target reads or second trip to fetch an untrusted frame.
fn print_stack(elf: &ElfImage, capture: &RiscvStopContext, limit: usize) -> Result<(), Failure> {
    let dm = capture
        .dm_stop
        .as_ref()
        .ok_or_else(|| context_error("RV32 DM snapshot required"))?;
    let [pc, sp, ra, fp, ..] = dm.regs.map(u64::from);
    let mut pairs = dm.stack.iter();
    let (stack, _) = elf
        .unwind_riscv_frames(pc, sp, ra, fp, limit, |address, length| {
            match pairs.next() {
                Some(&(base, bytes)) if address == u64::from(base) && length == bytes.len() => {
                    Ok(bytes.to_vec())
                }
                _ => Err(SymbolError::TypeMismatch("outside captured stack".into())),
            }
        })
        .map_err(context_error)?;
    let lookups: Vec<_> = stack
        .frames
        .iter()
        .enumerate()
        .map(|(i, frame)| frame.pc.saturating_sub(2 * u64::from(i != 0)))
        .collect();
    for (index, (frame, location)) in stack
        .frames
        .iter()
        .zip(elf.symbolize_addrs(&lookups))
        .enumerate()
    {
        crate::out!("frame {index} pc {:#010x} sp {:#010x}", frame.pc, frame.sp);
        if let Some(location) = location {
            if let Some(name) = location.function {
                crate::out!(" {name}");
            }
            if let Some(file) = location.file {
                crate::out!(" {file}");
                if let Some(line) = location.line {
                    crate::out!(":{line}");
                }
            }
        }
        crate::outln!();
    }
    if let Some(reason) = stack.stop_reason {
        crate::outln!("unwind stopped {reason}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{
        Attribution, DmObservation, DmStop, IpcRequest, IpcResponse, ObservedStop, SessionId,
        SessionOpened, StopEvent, StopReason, StopSnapshot, TargetState, TransportType,
    };
    use probex_runtime::{EventStream, RuntimeClient};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    #[test]
    fn wait_context_reuses_the_fused_hit_and_checks_its_identity() {
        let polls = Arc::new(AtomicUsize::new(0));
        let calls = polls.clone();
        let client = RuntimeClient::with_responder_and_events(
            move |request, _| {
                let snapshot = |halted| StopSnapshot {
                    context_revision: Some(3),
                    hart: 1,
                    state: if halted {
                        TargetState::Halted
                    } else {
                        TargetState::Running
                    },
                    stop: halted.then_some(ObservedStop {
                        id: 4,
                        event: StopEvent {
                            hart: 1,
                            reason: StopReason::TriggerHit,
                            pc: Some(0x1234),
                            attribution: Attribution::Unavailable,
                            at: 42,
                            cycle: None,
                        },
                    }),
                };
                match request {
                    IpcRequest::Attach { .. } => IpcResponse::Opened {
                        opened: SessionOpened {
                            wch: None,
                            session: SessionId(7),
                            transport: TransportType::Cjtag2WireOscan1,
                            clock_hz: 25_000_000,
                        },
                    },
                    IpcRequest::GetStopSnapshot { .. } => IpcResponse::StopSnapshot {
                        snapshot: snapshot(calls.load(Ordering::Relaxed) != 0),
                    },
                    IpcRequest::WaitDmStop {
                        hart: 1,
                        ranges,
                        depth: 0,
                        follow: None,
                        ..
                    } => {
                        assert!(ranges.is_empty());
                        assert_eq!(calls.fetch_add(1, Ordering::Relaxed), 0);
                        IpcResponse::DmWait {
                            snapshot: snapshot(true),
                            observation: Some(Box::new(DmObservation {
                                polls: 1,
                                capture_status: 0,
                                capture: Some(DmStop {
                                    walk: None,
                                    regs: [0x1234, 0x2000, 4, 8, 10, 11, 128, 0],
                                    cause: 2,
                                    stack: Vec::new(),
                                }),
                            })),
                        }
                    }
                    IpcRequest::Detach { .. } => IpcResponse::Ok,
                    _ => panic!("unexpected request {request:?}"),
                }
            },
            |_| Ok(EventStream::from_sender().1),
        );
        let target = Target::new(
            "any".into(),
            1,
            25_000_000,
            TransportType::Cjtag2WireOscan1,
            false,
        )
        .with_client(client);
        let invocation = crate::shell::parse("wait-stop --context breakpoint").unwrap();
        crate::dispatch::run(&target, &mut None, false, invocation).unwrap();
        assert_eq!(polls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn invalid_context_precedes_any_control_action() {
        assert!(crate::shell::parse("step --max-frames 10 --elf app.elf").is_err());
        assert!(crate::shell::parse("halt --max-frames 2").is_err());
        assert!(Options {
            context: Some(Kind::Fault),
            elf: Some("app.elf".into()),
            max_frames: None
        }
        .prepare()
        .is_err());
    }
}
