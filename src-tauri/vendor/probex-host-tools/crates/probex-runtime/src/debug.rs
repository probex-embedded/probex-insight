// SPDX-License-Identifier: BSD-3-Clause

//! Common target debug operations for frontends.

use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use probex_core::{ArmCoreStatus, ArmNativeOp, ArmNativeReceipt, ArmPointKind, FirmwareStatus};
use probex_proto::{
    BreakpointKind, ClientError, EventKind, IpcRequest, IpcResponse, NativeDebugOperation,
    SessionId, StopReason, StopSnapshot, TargetState, WatchpointCapabilities, WatchpointOptions,
};

use crate::RuntimeClient;

type CapturedRegisters = Option<Result<probex_core::ArmCoreRegBatchResult, String>>;
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct ArmStopContext {
    #[serde(flatten)]
    pub registers: probex_core::ArmCoreRegBatchResult,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fault: Option<[u32; 6]>,
}
type CapturedContext = Option<Result<ArmStopContext, String>>;
pub(crate) type ArmCapture = (ArmNativeReceipt, CapturedContext);

pub(crate) fn capture_arm_stop(
    receipt: &ArmNativeReceipt,
    after: u32,
    read: impl FnOnce(
        &[probex_core::ArmCoreRegOp],
    ) -> Result<probex_core::ArmCoreRegBatchResult, probex_core::ProberError>,
) -> CapturedRegisters {
    if receipt.status != FirmwareStatus::Ok
        || receipt.cleanup != FirmwareStatus::Ok
        || !receipt.core.is_some_and(|s| s.halted)
        || receipt.stop_id.is_none_or(|id| id == after)
    {
        return None;
    }
    // R0..R15, xPSR, MSP, PSP, and the packed special registers.
    let ops: Vec<_> = (0..=18)
        .chain([20])
        .map(probex_core::ArmCoreRegOp::Read)
        .collect();
    Some(read(&ops).map_err(|e| e.to_string()).and_then(|batch| {
        if batch.cleanup_status.is_some()
            || batch.items.len() != ops.len()
            || batch.items.iter().any(|item| item.status.is_some())
            || receipt.pc.is_some_and(|pc| batch.items[15].value != pc)
        {
            return Err("incomplete or inconsistent Cortex-M register capture".into());
        }
        Ok(batch)
    }))
}

#[derive(Debug, Clone, Copy)]
pub enum DebugTarget {
    Riscv { hart: u32 },
    CortexM { clock_hz: u32, ap: u8 },
}

#[derive(Debug, Clone, Copy)]
pub enum CoreControl {
    Status,
    StopSnapshot,
    Halt,
    Resume {
        if_stop_id: Option<u64>,
    },
    Step {
        count: u32,
        if_stop_id: Option<u64>,
    },
    WaitStop {
        after_stop_id: Option<u64>,
        timeout: Duration,
    },
}

#[derive(Debug, Default)]
pub struct CoreControlResult {
    pub observation: Option<CoreObservation>,
    pub stopped: Option<bool>,
    pub guard_accepted: Option<bool>,
    pub stepped_count: Option<u32>,
    pub at: Option<u64>,
    pub snapshot: Option<StopSnapshot>,
    pub snapshot_error: Option<DebugError>,
    pub dm: Option<Box<probex_proto::DmObservation>>,
    pub arm: Option<ArmNativeReceipt>,
    pub legacy_arm: Option<ArmCoreStatus>,
}

#[derive(Debug, Clone, Copy)]
pub struct CoreObservation {
    pub state: TargetState,
    pub stop_id: Option<u64>,
    pub pc: Option<u64>,
    pub reason: Option<StopReason>,
}

impl CoreControlResult {
    fn from_arm(status: Option<ArmCoreStatus>, arm: Option<ArmNativeReceipt>) -> Self {
        let arm_status =
            |core: ArmCoreStatus, stop_id: Option<u32>, pc: Option<u32>| CoreObservation {
                state: if core.halted {
                    TargetState::Halted
                } else if core.lockup {
                    TargetState::Uncertain
                } else {
                    TargetState::Running
                },
                stop_id: stop_id.map(u64::from),
                pc: pc.map(u64::from),
                // A single DWT trap identifies a trigger. Multiple sticky
                // flags or other Cortex-M causes remain available in DFSR.
                reason: (core.halted && stop_id.is_some() && core.dfsr == 1 << 2)
                    .then_some(StopReason::TriggerHit),
            };
        let observation = status
            .map(|core| arm_status(core, arm.and_then(|r| r.stop_id), arm.and_then(|r| r.pc)));
        Self {
            observation,
            arm,
            legacy_arm: status.filter(|_| arm.is_none()),
            ..Self::default()
        }
    }
    fn from_snapshot(snapshot: StopSnapshot) -> Self {
        let observation = Some(CoreObservation {
            state: snapshot.state,
            stop_id: snapshot.stop.as_ref().map(|stop| stop.id),
            pc: snapshot.stop.as_ref().and_then(|stop| stop.event.pc),
            reason: snapshot.stop.as_ref().map(|stop| stop.event.reason),
        });
        Self {
            observation,
            snapshot: Some(snapshot),
            ..Self::default()
        }
    }
}

/// Small, read-only register sets for a single RISC-V halt.
#[derive(Debug, Clone, Copy)]
pub enum RiscvContextKind {
    Debug,
    Brief,
    Fault,
    Breakpoint,
}

impl RiscvContextKind {
    pub fn registers(self) -> &'static [&'static str] {
        match self {
            Self::Breakpoint => &["pc", "sp", "ra", "s0", "a0", "a1", "dcsr", "mstatus"],
            Self::Debug => &[
                "ra", "sp", "gp", "tp", "s0", "s1", "a0", "a1", "a2", "a3", "pc", "dcsr",
                "mstatus", "mepc", "mcause", "mtval",
            ],
            Self::Brief => &["pc", "sp", "ra", "a0", "a1"],
            Self::Fault => &[
                "pc", "sp", "ra", "dcsr", "mstatus", "mepc", "mcause", "mtval",
            ],
        }
    }
}

#[derive(Debug)]
pub struct RiscvStopContext {
    pub snapshot: StopSnapshot,
    pub hart: u32,
    pub stop_id: u64,
    pub registers: Vec<(&'static str, u64)>,
    pub dm_stop: Option<probex_proto::DmStop>,
}

#[derive(Debug, Clone, Copy)]
pub enum StopGuard {
    Runtime,
    Firmware,
}

#[derive(Debug, Clone, Copy)]
pub struct CoreControlCapabilities {
    pub stop_snapshot: bool,
    pub wait_stop: bool,
    pub resume_guard: Option<StopGuard>,
    pub step_guard: Option<StopGuard>,
}

#[derive(Debug, thiserror::Error)]
pub enum DebugError {
    #[error(transparent)]
    Client(#[from] ClientError),
    #[error("unexpected debug response: {0}")]
    Unexpected(String),
    #[error("{0}")]
    InvalidArgument(String),
    #[error("session stop event subscription unavailable")]
    EventsUnavailable,
    #[error("cannot associate the register batch with the requested stop")]
    StopChanged,
    #[error("Cortex-M point operation failed: {0:?}")]
    ArmPoint(ArmNativeReceipt),
    #[error("operation cancelled")]
    Cancelled,
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct PointHandle {
    #[serde(default)]
    pub cleanup_required: bool,
    pub id: u32,
    pub address: u32,
    pub kind: BreakpointKind,
}
#[derive(Debug, Clone)]
pub enum DebugPoint {
    Inventory,
    HardwareBreakpoint {
        address: u32,
    },
    Watchpoint {
        address: u32,
        kind: BreakpointKind,
        options: WatchpointOptions,
    },
    Remove {
        id: u32,
        watchpoint: bool,
    },
}

#[derive(Debug)]
pub struct PointEntry {
    pub handle: PointHandle,
    pub enabled: bool,
    pub options: Option<WatchpointOptions>,
    pub slot_count: Option<usize>,
}

#[derive(Debug)]
pub enum DebugPointResult {
    Inventory {
        capabilities: Option<WatchpointCapabilities>,
        arm: Option<ArmNativeReceipt>,
    },
    Installed {
        handle: PointHandle,
        arm: Option<ArmNativeReceipt>,
    },
    Removed {
        id: u32,
        arm: Option<ArmNativeReceipt>,
    },
}

impl DebugPointResult {
    pub fn arm_receipt(&self) -> Option<ArmNativeReceipt> {
        match self {
            Self::Inventory { arm, .. }
            | Self::Installed { arm, .. }
            | Self::Removed { arm, .. } => *arm,
        }
    }
}

impl RuntimeClient {
    pub fn debug_core_capabilities(
        &self,
        session: SessionId,
        target: DebugTarget,
    ) -> Result<CoreControlCapabilities, DebugError> {
        match target {
            DebugTarget::Riscv { .. } => Ok(CoreControlCapabilities {
                stop_snapshot: true,
                wait_stop: true,
                resume_guard: Some(StopGuard::Runtime),
                step_guard: Some(StopGuard::Runtime),
            }),
            DebugTarget::CortexM { .. } => {
                let operations = self
                    .arm_native_capabilities(session)?
                    .map(|caps| NativeDebugOperation::cortex_m(caps.actions))
                    .unwrap_or_default();
                Ok(CoreControlCapabilities {
                    stop_snapshot: operations.contains(&NativeDebugOperation::StopSnapshot),
                    wait_stop: operations.contains(&NativeDebugOperation::WaitForStop),
                    resume_guard: operations
                        .contains(&NativeDebugOperation::Resume)
                        .then_some(StopGuard::Firmware),
                    step_guard: operations
                        .contains(&NativeDebugOperation::Step)
                        .then_some(StopGuard::Firmware),
                })
            }
        }
    }

    /// RISC-V waits consume events through the supplied receiver. A frontend
    /// can record the events there while sharing its existing subscription.
    pub fn debug_core_control(
        &mut self,
        session: SessionId,
        target: DebugTarget,
        command: CoreControl,
        receive_event: impl FnMut(Duration) -> Result<EventKind, RecvTimeoutError>,
    ) -> Result<CoreControlResult, DebugError> {
        self.debug_core_control_cancellable(session, target, command, None, receive_event, || false)
    }

    /// Like [`Self::debug_core_control`], but checks `cancelled` between
    /// target polling steps so an MCP `notifications/cancelled` can unwind a
    /// wait without waiting for the full timeout.
    pub fn debug_core_control_cancellable(
        &mut self,
        session: SessionId,
        target: DebugTarget,
        command: CoreControl,
        stack_plan: Option<(&[(u32, u32)], u8, Option<&probex_proto::DmFollow>)>,
        mut receive_event: impl FnMut(Duration) -> Result<EventKind, RecvTimeoutError>,
        cancelled: impl Fn() -> bool,
    ) -> Result<CoreControlResult, DebugError> {
        if matches!(command, CoreControl::Step { count: 0, .. }) {
            return Err(invalid("steps must be nonzero"));
        }
        if let CoreControl::WaitStop { timeout, .. } = command {
            if timeout > Duration::from_secs(5) {
                return Err(invalid("timeout_ms must be in 0..=5000"));
            }
        }
        if cancelled() {
            return Err(DebugError::Cancelled);
        }
        match target {
            DebugTarget::CortexM { clock_hz, ap } => {
                self.control_cortex_m(session, clock_hz, ap, command, &cancelled, None)
            }
            DebugTarget::Riscv { hart } => match command {
                CoreControl::Status | CoreControl::StopSnapshot => self
                    .debug_stop_snapshot(session)
                    .map(CoreControlResult::from_snapshot),
                CoreControl::Halt => {
                    self.debug_halt(session)?;
                    Ok(match self.debug_stop_snapshot(session) {
                        Ok(s) => CoreControlResult::from_snapshot(s),
                        Err(error) => CoreControlResult {
                            snapshot_error: Some(error),
                            observation: Some(CoreObservation {
                                state: TargetState::Halted,
                                stop_id: None,
                                pc: None,
                                reason: None,
                            }),
                            ..Default::default()
                        },
                    })
                }
                CoreControl::Resume { if_stop_id } => {
                    let (accepted, at) = self.debug_resume(session, hart, if_stop_id)?;
                    Ok(CoreControlResult {
                        guard_accepted: if_stop_id.map(|_| accepted),
                        at,
                        ..Default::default()
                    })
                }
                CoreControl::Step { count, if_stop_id } => {
                    let at = if let Some(stop_id) = if_stop_id {
                        match self.debug_request(IpcRequest::StepIfStop {
                            session,
                            hart,
                            stop_id,
                            n: count,
                        })? {
                            IpcResponse::ConditionalStep { at } => at,
                            other => return Err(unexpected(other)),
                        }
                    } else {
                        self.debug_step(session, count)?
                    };
                    let guard_accepted = if_stop_id.map(|_| at.is_some());
                    Ok(CoreControlResult {
                        guard_accepted,
                        at,
                        stepped_count: Some(if guard_accepted == Some(false) {
                            0
                        } else {
                            count
                        }),
                        ..Default::default()
                    })
                }
                CoreControl::WaitStop {
                    after_stop_id,
                    timeout,
                } => self.wait_riscv_stop(
                    session,
                    after_stop_id,
                    timeout,
                    stack_plan.map(|(ranges, depth, follow)| (hart, ranges, depth, follow)),
                    |wait| {
                        if cancelled() {
                            return Err(RecvTimeoutError::Disconnected);
                        }
                        receive_event(wait.min(Duration::from_millis(20)))
                    },
                    &cancelled,
                ),
            },
        }
    }

    pub fn debug_stop_snapshot(&mut self, session: SessionId) -> Result<StopSnapshot, DebugError> {
        match self.debug_request(IpcRequest::GetStopSnapshot { session })? {
            IpcResponse::StopSnapshot { snapshot } => Ok(snapshot),
            other => Err(unexpected(other)),
        }
    }

    /// Collect registers and an optional bounded stack prefix for a single stop.
    /// Recheck the engine snapshot without replaying the control action.
    pub fn riscv_stop_context(
        &mut self,
        session: SessionId,
        hart: u32,
        control: &CoreControlResult,
        kind: RiscvContextKind,
        stack_plan: (&[(u32, u32)], u8, Option<&probex_proto::DmFollow>),
    ) -> Result<Option<RiscvStopContext>, DebugError> {
        let stepped;
        let before = if control.stopped == Some(false) || control.guard_accepted == Some(false) {
            return Ok(None);
        } else if control.stepped_count.is_some() {
            let at = control.at.ok_or(DebugError::StopChanged)?;
            stepped = self.debug_stop_snapshot(session)?;
            if !stepped
                .stop
                .as_ref()
                .is_some_and(|s| s.event.at == at && s.event.reason == StopReason::SingleStep)
            {
                return Err(DebugError::StopChanged);
            }
            &stepped
        } else if let Some(s) = control
            .snapshot
            .as_ref()
            .filter(|s| s.state == TargetState::Halted)
        {
            s
        } else {
            return Ok(None);
        };
        let stop = before.stop.as_ref().ok_or(DebugError::StopChanged)?;
        if before.state != TargetState::Halted || before.hart != hart || stop.event.hart != hart {
            return Err(DebugError::StopChanged);
        }
        // A cached event PC can be absent, 32-bit, or older than a debugger
        // write. Read it at XLEN together with the rest of this context.
        let names = kind.registers();
        let dm_stop = if matches!(kind, RiscvContextKind::Breakpoint) {
            if let Some(obs) = &control.dm {
                if obs.capture_status != 0 {
                    return Err(DebugError::Unexpected(format!("WAIT_STOP_SNAPSHOT capture failed (0x{:02x}). Check scratch restoration before continuing",obs.capture_status)));
                }
                let dm = obs.capture.as_ref().ok_or(DebugError::StopChanged)?;
                if stop.event.pc != Some(u64::from(dm.regs[0])).filter(|&pc| pc != 0) {
                    return Err(DebugError::StopChanged);
                }
                Some(dm.clone())
            } else {
                let (intervals, depth, follow) = stack_plan;
                let i = stop
                    .event
                    .pc
                    .and_then(|v| u32::try_from(v).ok())
                    .map_or(0, |pc| intervals.partition_point(|&(_, end)| end <= pc));
                let start = i.saturating_sub(32).min(intervals.len().saturating_sub(64));
                let ranges = intervals[start..intervals.len().min(start + 64)].to_vec();
                match self.debug_request(IpcRequest::ReadDmStop {
                    follow: follow.cloned().map(Box::new),
                    session,
                    ranges,
                    depth,
                })? {
                    IpcResponse::DmStop { capture } => capture,
                    other => return Err(unexpected(other)),
                }
            }
        } else {
            None
        };
        let values = if let Some(dm) = &dm_stop {
            let expected = match stop.event.reason {
                StopReason::EBreak => 1,
                StopReason::TriggerHit => 2,
                StopReason::HaltRequest => 3,
                StopReason::SingleStep => 4,
                _ => dm.cause,
            };
            if expected != dm.cause {
                return Err(DebugError::StopChanged);
            }
            dm.regs.iter().copied().map(u64::from).collect()
        } else {
            match self.debug_request(IpcRequest::ReadRegistersWide {
                session,
                names: names.iter().map(|s| (*s).to_owned()).collect(),
            })? {
                IpcResponse::WideValues { values } if values.len() == names.len() => values,
                _ => {
                    return Err(DebugError::Unexpected(
                        "missing or incomplete stop registers".into(),
                    ))
                }
            }
        };
        if self.debug_stop_snapshot(session)? != *before {
            return Err(DebugError::StopChanged);
        }
        Ok(Some(RiscvStopContext {
            snapshot: before.clone(),
            hart,
            stop_id: stop.id,
            dm_stop,
            registers: names.iter().copied().zip(values).collect(),
        }))
    }

    /// Halt the selected RISC-V hart without requesting additional stop evidence.
    pub fn debug_halt(&mut self, session: SessionId) -> Result<(), DebugError> {
        self.debug_unit(IpcRequest::Halt { session })
    }

    /// Resume the selected RISC-V hart. Conditional resume validates the stop in
    /// the runtime session engine before sending the resume command.
    pub fn debug_resume(
        &mut self,
        session: SessionId,
        hart: u32,
        if_stop_id: Option<u64>,
    ) -> Result<(bool, Option<u64>), DebugError> {
        let Some(stop_id) = if_stop_id else {
            return self
                .debug_run(IpcRequest::Resume { session })
                .map(|at| (true, at));
        };
        match self.debug_request(IpcRequest::ResumeIfStop {
            session,
            hart,
            stop_id,
        })? {
            IpcResponse::ConditionalResume { at } => Ok((at.is_some(), at)),
            other => Err(unexpected(other)),
        }
    }

    pub fn debug_step(
        &mut self,
        session: SessionId,
        count: u32,
    ) -> Result<Option<u64>, DebugError> {
        self.debug_run(IpcRequest::Step { session, n: count })
    }

    /// Read core registers only for a fresh, successful native stop.
    /// A failed read is returned separately so callers never replay a mutation.
    pub fn debug_arm_capture(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        command: CoreControl,
        cancelled: impl Fn() -> bool,
    ) -> Result<(CoreControlResult, CapturedRegisters), DebugError> {
        let (control, context) =
            self.debug_arm_context(session, clock_hz, ap, command, false, cancelled)?;
        Ok((control, context.map(|r| r.map(|c| c.registers))))
    }

    /// Capture core and optional SCB registers in the same engine turn.
    pub fn debug_arm_context(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        command: CoreControl,
        fault: bool,
        cancelled: impl Fn() -> bool,
    ) -> Result<(CoreControlResult, CapturedContext), DebugError> {
        if matches!(command, CoreControl::WaitStop { timeout, .. } if timeout > Duration::from_secs(5))
        {
            return Err(invalid("timeout_ms must be in 0..=5000"));
        }
        if matches!(command, CoreControl::Step { count, .. } if count != 1) {
            return Err(invalid("Cortex-M core context requires a single step"));
        }
        if cancelled() {
            return Err(DebugError::Cancelled);
        }
        let mut registers = None;
        let result = self.control_cortex_m(
            session,
            clock_hz,
            ap,
            command,
            &cancelled,
            Some((fault, &mut registers)),
        )?;
        Ok((result, registers))
    }

    fn control_cortex_m(
        &self,
        session: SessionId,
        clock_hz: u32,
        ap: u8,
        command: CoreControl,
        cancelled: &dyn Fn() -> bool,
        mut capture: Option<(bool, &mut CapturedContext)>,
    ) -> Result<CoreControlResult, DebugError> {
        let caps = self.arm_native_capabilities(session)?;
        let Some(caps) = caps else {
            if capture.is_some() {
                return Err(invalid("core context requires native Cortex-M firmware"));
            }
            let status = match command {
                CoreControl::Status => self.arm_core_status(session, clock_hz, ap),
                CoreControl::Halt => self.arm_core_halt(session, clock_hz, ap),
                CoreControl::Resume { if_stop_id: None } => {
                    self.arm_core_resume(session, clock_hz, ap)
                }
                CoreControl::Step {
                    count,
                    if_stop_id: None,
                } => self.arm_core_step(session, clock_hz, ap, count),
                _ => return Err(invalid("this action requires native Cortex-M firmware")),
            }?;
            let mut result = CoreControlResult::from_arm(Some(status), None);
            if let CoreControl::Step { count, .. } = command {
                result.stepped_count = Some(count);
            }
            return Ok(result);
        };
        let after = match command {
            CoreControl::WaitStop { after_stop_id, .. } => {
                arm_stop_id(after_stop_id, "after_stop_id", true)?
            }
            _ => 0,
        };
        let mut issue = |op| {
            if let Some((fault, out)) = capture.as_mut() {
                let (receipt, registers) =
                    self.arm_native_capture(session, clock_hz, ap, op, after, *fault)?;
                **out = registers;
                Ok(receipt)
            } else {
                self.arm_native_command(session, clock_hz, ap, op)
            }
        };
        let mut stopped = None;
        let mut stepped = 0;
        let mut guard = None;
        let receipt = match command {
            CoreControl::Status | CoreControl::StopSnapshot => issue(ArmNativeOp::Snapshot)?,
            CoreControl::Halt => issue(ArmNativeOp::Halt { wait_ms: 0 })?,
            CoreControl::Resume { if_stop_id } => issue(ArmNativeOp::Resume {
                stop_id: arm_stop_id(if_stop_id, "if_stop_id", false)?,
                wait_ms: 0,
            })?,
            CoreControl::Step { count, if_stop_id } => {
                let mut receipt = issue(ArmNativeOp::Step {
                    stop_id: arm_stop_id(if_stop_id, "if_stop_id", false)?,
                    wait_ms: 0,
                })?;
                guard = if_stop_id.map(|_| receipt.command_accepted);
                let successful = |r: &ArmNativeReceipt| {
                    r.status == FirmwareStatus::Ok && r.cleanup == FirmwareStatus::Ok
                };
                stepped = u32::from(successful(&receipt));
                for _ in 1..count {
                    if receipt.status != FirmwareStatus::Ok || receipt.cleanup != FirmwareStatus::Ok
                    {
                        break;
                    }
                    let Some(stop_id) = receipt.stop_id else {
                        break;
                    };
                    receipt = issue(ArmNativeOp::Step {
                        stop_id,
                        wait_ms: 0,
                    })?;
                    stepped += u32::from(successful(&receipt));
                }
                receipt
            }
            CoreControl::WaitStop { timeout, .. } => {
                let deadline = Instant::now() + timeout;
                let mut receipt = issue(ArmNativeOp::Snapshot)?;
                while receipt.cleanup == FirmwareStatus::Ok
                    && (receipt.status == FirmwareStatus::Timeout
                        || (receipt.status == FirmwareStatus::Ok
                            && receipt.stop_id.is_none_or(|id| id == after)))
                    && Instant::now() < deadline
                {
                    if cancelled() {
                        return Err(DebugError::Cancelled);
                    }
                    let wait_ms = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .clamp(1, u128::from(caps.max_wait_ms))
                        as u16;
                    receipt = issue(ArmNativeOp::Wait {
                        after_stop_id: after,
                        wait_ms,
                    })?;
                }
                stopped = Some(
                    receipt.status == FirmwareStatus::Ok
                        && receipt.stop_id.is_some_and(|id| id != after),
                );
                receipt
            }
        };
        if let CoreControl::Resume {
            if_stop_id: Some(_),
        } = command
        {
            guard = Some(receipt.command_accepted);
        }
        Ok(CoreControlResult {
            stopped,
            guard_accepted: guard,
            stepped_count: matches!(command, CoreControl::Step { .. }).then_some(stepped),
            ..CoreControlResult::from_arm(receipt.core, Some(receipt))
        })
    }

    fn wait_riscv_stop(
        &mut self,
        session: SessionId,
        after: Option<u64>,
        timeout: Duration,
        plan: Option<(u32, &[(u32, u32)], u8, Option<&probex_proto::DmFollow>)>,
        mut receive_event: impl FnMut(Duration) -> Result<EventKind, RecvTimeoutError>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<CoreControlResult, DebugError> {
        const ACTIVE_WAIT_INTERVAL: Duration = Duration::from_millis(2);
        let deadline = Instant::now() + timeout;
        let mut observation = None;
        let mut snapshot = self.debug_stop_snapshot(session)?;
        let mut active = true;
        let matches_stop = |snapshot: &StopSnapshot| {
            snapshot.state == TargetState::Halted
                && after.is_none_or(|id| snapshot.stop.as_ref().is_some_and(|stop| stop.id > id))
        };
        loop {
            if cancelled() {
                return Err(DebugError::Cancelled);
            }
            let stopped = matches_stop(&snapshot);
            if stopped || Instant::now() >= deadline {
                return Ok(CoreControlResult {
                    stopped: Some(stopped),
                    dm: observation,
                    ..CoreControlResult::from_snapshot(snapshot)
                });
            }
            if active && snapshot.state != TargetState::Halted {
                let fresh = if let Some((hart, ranges, depth, follow)) = plan {
                    // The hit PC is unknown. Omitted intervals are unwound by the host.
                    match self.debug_request(IpcRequest::WaitDmStop {
                        follow: follow.cloned().map(Box::new),
                        session,
                        hart,
                        depth,
                        ranges: ranges[..ranges.len().min(64)].to_vec(),
                        timeout_us: deadline
                            .saturating_duration_since(Instant::now())
                            .as_micros() as u32,
                    })? {
                        IpcResponse::DmWait {
                            snapshot,
                            observation: obs,
                        } => {
                            if matches_stop(&snapshot) {
                                observation = obs;
                            }
                            Some(snapshot)
                        }
                        other => return Err(unexpected(other)),
                    }
                } else {
                    self.observe_stop_now(session, deadline)?
                };
                match fresh {
                    Some(fresh) => {
                        snapshot = fresh;
                        if matches_stop(&snapshot) {
                            continue;
                        }
                    }
                    None => active = false,
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                continue;
            }
            let next_poll = active && snapshot.state != TargetState::Halted;
            let wait = if next_poll {
                remaining.min(ACTIVE_WAIT_INTERVAL)
            } else {
                remaining
            };
            match receive_event(wait) {
                Ok(event) => {
                    if matches!(&event, EventKind::Stopped(stop) if stop.hart == snapshot.hart)
                        || matches!(event, EventKind::Resumed { hart, .. } if hart == snapshot.hart)
                    {
                        snapshot = self.debug_stop_snapshot(session)?;
                    }
                }
                Err(RecvTimeoutError::Timeout) if !next_poll => {
                    snapshot = self.debug_stop_snapshot(session)?
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(DebugError::EventsUnavailable),
            }
        }
    }

    /// Install or remove a session point. Removal uses the ID returned by the
    /// backend (for the current RISC-V interface this is the address).
    pub fn debug_point(
        &mut self,
        session: SessionId,
        target: DebugTarget,
        point: DebugPoint,
    ) -> Result<DebugPointResult, DebugError> {
        let info = match point {
            DebugPoint::HardwareBreakpoint { address } => Some((address, BreakpointKind::Hardware)),
            DebugPoint::Watchpoint { address, kind, .. } => Some((address, kind)),
            _ => None,
        };
        let installed = |id, arm| {
            let (address, kind) =
                info.ok_or_else(|| DebugError::Unexpected("unexpected installation".into()))?;
            Ok(DebugPointResult::Installed {
                handle: PointHandle {
                    id,
                    address,
                    kind,
                    cleanup_required: false,
                },
                arm,
            })
        };
        if let DebugTarget::CortexM { clock_hz, ap } = target {
            let op = match point {
                DebugPoint::Inventory => ArmNativeOp::Inventory,
                DebugPoint::HardwareBreakpoint { address } => ArmNativeOp::Install {
                    kind: ArmPointKind::Execute,
                    address,
                    size: 2,
                },
                DebugPoint::Watchpoint {
                    address,
                    kind,
                    ref options,
                } => {
                    if options.access_size != 0
                        || options.value.is_some()
                        || options.value_mask != 0
                    {
                        return Err(invalid("Cortex-M DWT requires any access width and address-only matching; use wp_length"));
                    }
                    let kind = match kind {
                        BreakpointKind::WatchRead => ArmPointKind::Read,
                        BreakpointKind::WatchWrite => ArmPointKind::Write,
                        BreakpointKind::WatchAccess => ArmPointKind::Access,
                        _ => return Err(invalid("invalid Cortex-M watchpoint access")),
                    };
                    let size = u16::try_from(options.length)
                        .map_err(|_| invalid("Cortex-M watchpoint range exceeds u16"))?;
                    ArmNativeOp::Install {
                        kind,
                        address,
                        size,
                    }
                }
                DebugPoint::Remove { id, .. } => ArmNativeOp::Remove { point_id: id },
            };
            let receipt = self.arm_native_command(session, clock_hz, ap, op)?;
            let arm = Some(receipt);
            if receipt.status != FirmwareStatus::Ok || receipt.cleanup != FirmwareStatus::Ok {
                return Err(DebugError::ArmPoint(receipt));
            }
            return match point {
                DebugPoint::Inventory => Ok(DebugPointResult::Inventory {
                    capabilities: None,
                    arm,
                }),
                DebugPoint::Remove { id, .. } => Ok(DebugPointResult::Removed { id, arm }),
                _ if receipt.token != 0 && receipt.detail != 0 => installed(receipt.token, arm),
                _ => Err(DebugError::Unexpected(
                    "missing hardware point handle".into(),
                )),
            };
        }
        let request = match point {
            DebugPoint::Inventory => {
                return match self
                    .debug_request(IpcRequest::ProbeWatchpointCapabilities { session })?
                {
                    IpcResponse::WatchpointCapabilities { capabilities } => {
                        Ok(DebugPointResult::Inventory {
                            capabilities: Some(capabilities),
                            arm: None,
                        })
                    }
                    other => Err(unexpected(other)),
                };
            }
            DebugPoint::HardwareBreakpoint { address } => IpcRequest::SetBreakpoint {
                session,
                kind: BreakpointKind::Hardware,
                addr: address,
            },
            DebugPoint::Watchpoint {
                address,
                kind,
                options,
            } => IpcRequest::SetWatchpoint {
                session,
                kind,
                addr: address,
                options,
            },
            DebugPoint::Remove { id, watchpoint } => {
                if watchpoint
                    && !self
                        .debug_breakpoint_entries(session)?
                        .iter()
                        .any(|&(address, kind, _)| address == id && is_watchpoint(kind))
                {
                    return Err(invalid(format!("no session watchpoint at {id:#010x}")));
                }
                self.debug_unit(IpcRequest::ClearBreakpoint { session, addr: id })?;
                return Ok(DebugPointResult::Removed { id, arm: None });
            }
        };
        match self.debug_request(request)? {
            IpcResponse::BreakpointId { id } => installed(id, None),
            other => Err(unexpected(other)),
        }
    }

    /// List session-owned points without probing hardware or changing execution state.
    pub fn debug_points(
        &mut self,
        session: SessionId,
        target: DebugTarget,
        watch: bool,
    ) -> Result<Vec<PointEntry>, DebugError> {
        if let DebugTarget::CortexM { ap, .. } = target {
            return Ok(self
                .arm_points(session, ap)?
                .into_iter()
                .filter(|p| is_watchpoint(p.kind) == watch)
                .map(|handle| PointEntry {
                    handle,
                    enabled: !handle.cleanup_required,
                    options: None,
                    slot_count: None,
                })
                .collect());
        }
        let options = if watch {
            match self.debug_request(IpcRequest::ListWatchpoints { session })? {
                IpcResponse::Watchpoints { points } => points,
                other => return Err(unexpected(other)),
            }
        } else {
            Vec::new()
        };
        Ok(self
            .debug_breakpoint_entries(session)?
            .into_iter()
            .filter(|&(_, kind, _)| is_watchpoint(kind) == watch)
            .map(|(address, kind, enabled)| {
                let info = options.iter().find(|(addr, _, _)| *addr == address);
                PointEntry {
                    handle: PointHandle {
                        id: address,
                        cleanup_required: false,
                        address,
                        kind,
                    },
                    enabled,
                    options: info.map(|(_, opt, _)| opt.clone()),
                    slot_count: info.map(|(_, _, n)| *n),
                }
            })
            .collect())
    }

    pub fn debug_breakpoint_entries(
        &mut self,
        session: SessionId,
    ) -> Result<Vec<(u32, BreakpointKind, bool)>, DebugError> {
        match self.debug_request(IpcRequest::ListBreakpoints { session })? {
            IpcResponse::Breakpoints { breakpoints } => Ok(breakpoints),
            other => Err(unexpected(other)),
        }
    }

    fn debug_request(&mut self, request: IpcRequest) -> Result<IpcResponse, DebugError> {
        match self.request(&request)? {
            IpcResponse::Error { error } => Err(ClientError::Daemon(error).into()),
            reply => Ok(reply),
        }
    }

    fn debug_run(&mut self, request: IpcRequest) -> Result<Option<u64>, DebugError> {
        match self.debug_request(request)? {
            IpcResponse::Resumed { at } => Ok(Some(at)),
            IpcResponse::Ok => Ok(None),
            other => Err(unexpected(other)),
        }
    }

    fn debug_unit(&mut self, request: IpcRequest) -> Result<(), DebugError> {
        match self.debug_request(request)? {
            IpcResponse::Ok => Ok(()),
            other => Err(unexpected(other)),
        }
    }
}

pub fn is_watchpoint(kind: BreakpointKind) -> bool {
    matches!(
        kind,
        BreakpointKind::WatchRead | BreakpointKind::WatchWrite | BreakpointKind::WatchAccess
    )
}

fn arm_stop_id(id: Option<u64>, field: &str, allow_zero: bool) -> Result<u32, DebugError> {
    let Some(id) = id else { return Ok(0) };
    if id == 0 && !allow_zero {
        return Err(invalid(format!("{field} must be nonzero")));
    }
    u32::try_from(id).map_err(|_| invalid(format!("{field} must fit in u32")))
}

fn unexpected(reply: IpcResponse) -> DebugError {
    DebugError::Unexpected(format!("{reply:?}"))
}

fn invalid(message: impl Into<String>) -> DebugError {
    DebugError::InvalidArgument(message.into())
}

#[cfg(test)]
mod arm_capture_tests {
    use super::*;
    use probex_core::{ArmCoreRegBatchResult, ArmCoreRegItemResult, ArmCoreRegOp};

    fn stopped() -> ArmNativeReceipt {
        ArmNativeReceipt {
            action: 3,
            token: 42,
            status: FirmwareStatus::Ok,
            cleanup: FirmwareStatus::Ok,
            command_attempted: true,
            command_accepted: true,
            cpuid: None,
            detail: 0,
            core: Some(ArmCoreStatus {
                dhcsr: 0x30003,
                dfsr: 2,
                halted: true,
                sleeping: false,
                lockup: false,
                debug_enabled: true,
                reset_sticky: false,
                retire_sticky: false,
            }),
            stop_id: Some(7),
            pc: Some(0x101c0056),
        }
    }

    #[test]
    fn common_observation_and_point_handle_preserve_native_identity() {
        let receipt = stopped();
        let result = CoreControlResult::from_arm(receipt.core, Some(receipt));
        let obs = result.observation.unwrap();
        assert_eq!(obs.stop_id, Some(7));
        assert_eq!(obs.pc, Some(0x101c0056));
        let client = RuntimeClient::with_responder(move |request, _| {
            assert!(
                matches!(request,IpcRequest::DaemonRpc{operation,..} if operation=="arm_native_command")
            );
            IpcResponse::Json {
                value: serde_json::json!(ArmNativeReceipt {
                    action: 7,
                    detail: 1,
                    ..receipt
                }),
            }
        });
        let mut client = client;
        let DebugPointResult::Installed { handle, .. } = client
            .debug_point(
                SessionId(1),
                DebugTarget::CortexM {
                    clock_hz: 1000000,
                    ap: 0,
                },
                DebugPoint::HardwareBreakpoint { address: 0x1000 },
            )
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(handle.id, 42);
        assert_eq!(handle.address, 0x1000);
    }

    #[test]
    fn skip_running_old_and_failed_stops() {
        let mut receipt = stopped();
        let skip = |r: &ArmNativeReceipt, after| {
            assert!(capture_arm_stop(r, after, |_| panic!("unexpected read")).is_none())
        };
        skip(&receipt, 7);
        receipt.core.as_mut().unwrap().halted = false;
        skip(&receipt, 0);
        receipt = stopped();
        receipt.cleanup = FirmwareStatus::Timeout;
        skip(&receipt, 0);
        receipt = stopped();
        receipt.status = FirmwareStatus::Timeout;
        skip(&receipt, 0);
    }

    #[test]
    fn capture_reads_only_core_registers_and_checks_pc() {
        let receipt = stopped();
        let read = |ops: &[ArmCoreRegOp]| {
            let items = ops
                .iter()
                .map(|op| {
                    let ArmCoreRegOp::Read(selector) = *op else {
                        panic!("unexpected write")
                    };
                    ArmCoreRegItemResult {
                        selector,
                        write: false,
                        status: None,
                        value: if selector == 15 {
                            receipt.pc.unwrap()
                        } else {
                            0
                        },
                    }
                })
                .collect();
            Ok(ArmCoreRegBatchResult {
                cleanup_status: None,
                items,
            })
        };
        let batch = capture_arm_stop(&receipt, 6, read).unwrap().unwrap();
        assert_eq!(
            batch.items.iter().map(|i| i.selector).collect::<Vec<_>>(),
            (0..=18).chain([20]).collect::<Vec<_>>()
        );
        let changed = ArmNativeReceipt {
            pc: Some(0x101c0058),
            ..receipt
        };
        assert!(capture_arm_stop(&changed, 6, read).unwrap().is_err());
        assert!(
            capture_arm_stop(&receipt, 6, |_| Err(probex_core::ProberError::Protocol(
                "lost reply".into()
            )))
            .unwrap()
            .is_err()
        );
    }
}
