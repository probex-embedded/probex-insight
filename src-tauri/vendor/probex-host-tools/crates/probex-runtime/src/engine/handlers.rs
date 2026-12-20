// SPDX-License-Identifier: BSD-3-Clause

//! What the engine does with each command.
//!
//! A child of `engine` rather than a separate type: these are the engine's
//! methods, and they reach its session, its lease check and its command
//! plumbing directly.

use super::super::errors::SessionError;
use super::SessionEngine;
use probex_core::{ProberError, CAP_PROGBUF_WORD_ACCESS};
use probex_proto::{BreakpointKind, MemoryReadMethod, StopReason, TargetState};

impl SessionEngine {
    /// Comparison and execution stay on the same engine thread. A duplicate
    /// command sees invalidated evidence or a later ID, even at the same PC.
    fn current_stop(&mut self, hart: u32, id: u64) -> Result<bool, SessionError> {
        let matches = |engine: &Self| {
            hart == engine.hart
                && id != 0
                && engine.stop_snapshot().is_ok_and(|snapshot| {
                    snapshot.state == TargetState::Halted
                        && snapshot.stop.is_some_and(|stop| stop.id == id)
                })
        };
        if !matches(self) {
            return Ok(false);
        }
        // Refresh normal observation, including reset handling, before deciding
        // that the cached halt is still present. This never resumes the target.
        self.try_observe_hart(hart)?;
        Ok(matches(self))
    }

    pub(super) fn handle_step_if_stop(
        &mut self,
        hart: u32,
        id: u64,
        n: u32,
    ) -> Result<Option<u64>, SessionError> {
        if n == 0 || !self.current_stop(hart, id)? {
            return Ok(None);
        }
        self.handle_step(n).map(Some)
    }

    pub(super) fn handle_resume_if_stop(
        &mut self,
        hart: u32,
        id: u64,
    ) -> Result<Option<u64>, SessionError> {
        if !self.current_stop(hart, id)? {
            return Ok(None);
        }
        let halted = self.prepare_resume()?;
        // The preflight observes every hart. If this one started after the
        // identified check, reject the old continuation rather than treating
        // an already-running target as a successful guarded Resume.
        if !halted.contains(&hart) {
            return Ok(None);
        }
        self.resume_harts(halted).map(Some)
    }

    /// Explicit all-core controls in independent Debugger windows must record
    /// each CPU's stop, while GDB's all-stop mode keeps its single-event contract.
    pub(super) fn handle_control_all(&mut self, resume: bool) -> Result<(), SessionError> {
        let independent = self.independent_harts;
        if independent && !resume {
            let selected = self.hart;
            let order: Vec<_> = self
                .harts
                .iter()
                .copied()
                .filter(|hart| *hart != selected)
                .chain(std::iter::once(selected))
                .collect();
            for hart in order {
                self.hart = hart;
                let result = self.handle_halt();
                self.hart = selected;
                if let Err(error) = result {
                    let _ = self.core_session.use_hart(selected);
                    return Err(error);
                }
            }
            Ok(())
        } else {
            self.independent_harts = false;
            let result = if resume {
                self.handle_resume().map(|_| ())
            } else {
                self.handle_halt()
            };
            self.independent_harts = independent;
            result
        }
    }

    /// Handle halt command
    pub(super) fn handle_halt(&mut self) -> Result<(), SessionError> {
        // 2. Execute via probex-core (NO locks held).
        // All-stop: GDB's continue and halt apply to every thread it was told
        // about. Halting only the selected hart leaves the others running
        // under a reply that says the target stopped.
        let selected = self.hart;
        for hart in if self.independent_harts {
            vec![selected]
        } else {
            self.harts.clone()
        } {
            if hart == selected {
                continue;
            }
            self.core_session.halt(hart).map_err(SessionError::from)?;
            self.last_halted.insert(hart, true);
        }
        self.core_session
            .halt(selected)
            .map(|_| ())
            .map_err(SessionError::from)?;
        // The hart is stopped because this command stopped it. Saying so here
        // rather than waiting for the poll means the event does not depend on
        // the poll having already established a baseline. One stop is enough:
        // the others were halted because this one was, not because they each
        // hit something.
        let _ = self.note_stopped(StopReason::HaltRequest);
        Ok(())
    }

    /// Explicit Resume accepts an already-running target without issuing a
    /// second firmware Resume or entering execution rollback.
    pub(super) fn handle_resume(&mut self) -> Result<u64, SessionError> {
        let halted = self.prepare_resume()?;
        self.resume_harts(halted)
    }

    /// Observe every declared hart before executing any of them. Cached state
    /// cannot distinguish a duplicate Resume from a newly halted target.
    fn prepare_resume(&mut self) -> Result<Vec<u32>, SessionError> {
        if self.independent_harts {
            self.stop_history.invalidate(self.hart)
        } else {
            self.stop_history.clear();
        }
        let selected = self.hart;
        let selected_set = if self.independent_harts {
            vec![selected]
        } else {
            self.harts.clone()
        };
        let order: Vec<_> = selected_set
            .iter()
            .copied()
            .filter(|hart| *hart != selected)
            .chain(std::iter::once(selected))
            .collect();
        let preflight = (|| {
            let mut halted = Vec::new();
            for hart in order {
                let state = self.core_session.hart_state(hart)?;
                if state.have_reset && self.core_session.reset_flag_is_oneshot() {
                    // Reading consumes this reset edge. Use the existing reset
                    // recovery now so the normal poll cannot miss it later.
                    self.hart = hart;
                    self.recover_from_target_reset();
                    self.hart = selected;
                    return Err(ProberError::Protocol(format!(
                        "target reset observed on hart {hart}; inspect target state before Resume"
                    )));
                }
                if state.halted == state.running || state.unavailable || state.nonexistent {
                    return Err(ProberError::Protocol(format!(
                        "Resume requires confirmed halted/running state for hart {hart}; flags={:#04x}",
                        state.flags
                    )));
                }
                if state.halted {
                    // Learn each hart's width once while it is safe to read
                    // MISA. Never assume a peer has the command hart's XLEN.
                    if self.core_session.dm_wait_capable()
                        && (hart == selected || self.events.wants_stop_registers())
                        && self.core_session.cached_hart_xlen_bytes(hart).is_none()
                    {
                        self.core_session.target_xlen()?;
                    }
                    halted.push(hart);
                } else {
                    self.last_halted.insert(hart, false);
                }
            }
            Ok(halted)
        })();
        match preflight {
            Ok(halted) => Ok(halted),
            Err(error) => {
                // No hart has been resumed, so rollback must not halt one.
                // Restore only the selection used by subsequent commands.
                if let Err(restore) = self.core_session.use_hart(selected) {
                    return Err(SessionError::from(ProberError::Protocol(format!(
                        "{error}; restore command hart {selected}: {restore}"
                    ))));
                }
                Err(SessionError::from(error))
            }
        }
    }

    fn resume_harts(&mut self, halted: Vec<u32>) -> Result<u64, SessionError> {
        self.start_harts(&halted)?;
        Ok(self.note_resumed())
    }

    fn start_harts(&mut self, halted: &[u32]) -> Result<(), SessionError> {
        let selected = self.hart;
        let mut started = Vec::new();
        for &hart in halted {
            if let Err(error) = self.core_session.resume(hart) {
                // The failed exchange may also have started this hart. Stop it
                // as well as every earlier one before reporting the failure.
                if self
                    .core_session
                    .hart_state(hart)
                    .is_ok_and(|state| state.halted && !state.running)
                {
                    // Preserve an actual trigger/ebreak cause if the failed
                    // resume was interrupted during its breakpoint step.
                    self.last_halted.insert(hart, true);
                } else {
                    started.push(hart);
                }
                return Err(self.resume_failure(started, error));
            }
            self.last_halted.insert(hart, false);
            started.push(hart);
        }
        // The selected hart may have been running and therefore skipped.
        // Leave subsequent register/memory commands on their command hart.
        if let Err(error) = self.core_session.use_hart(selected) {
            return Err(self.resume_failure(started, error));
        }
        Ok(())
    }

    fn resume_failure(&mut self, started: Vec<u32>, error: ProberError) -> SessionError {
        let mut failures = Vec::new();
        for owner in started.into_iter().rev() {
            match self.core_session.halt(owner) {
                Ok(state) if state.halted && !state.running => {
                    self.last_halted.insert(owner, true);
                }
                Ok(_) => failures.push(format!("hart {owner} halt unconfirmed")),
                Err(error) => failures.push(format!("hart {owner}: {error}")),
            }
        }
        let selected = self.hart;
        if let Err(error) = self.core_session.use_hart(selected) {
            failures.push(format!("restore command hart {selected}: {error}"));
        }
        if failures.is_empty() {
            SessionError::from(error)
        } else {
            SessionError::from(ProberError::Protocol(format!(
                "{error}; resume rollback failed: {}",
                failures.join("; ")
            )))
        }
    }

    /// Handle step command
    pub(super) fn handle_step(&mut self, n: u32) -> Result<u64, SessionError> {
        // A step is one hart. The others are halted first so all-stop still
        // holds: GDB will read registers as soon as the step's stop arrives.
        self.halt_other_harts(self.hart);

        // Step N times
        self.stop_history.invalidate(self.hart);
        for _ in 0..n {
            self.core_session
                .step(self.hart)
                .map_err(SessionError::from)?;
        }

        // **A step starts halted and ends halted, so no poll can see it.**
        // `poll_stop_state` publishes on a *change* in whether the hart is
        // stopped - that is what makes an asynchronous stop reportable without
        // inventing events - and a single step changes nothing it can see. So
        // without this line the step produced no `Stopped` at all, and the
        // client that asked for it waits for ever: RSP's `s` / `vCont;s` is a
        // long poll (§6.1), GDB suspends the reply until the target stops, and
        // `stepi` - the second thing anyone does with a debugger after
        // `continue` - simply hangs. Measured: GDB sent `$s#73` and the reply
        // never came.
        //
        // The reason is stated rather than read back from `dcsr`, because this
        // daemon is the one that caused the stop and knows why. A `dcsr` that
        // cannot be read would otherwise turn a step into "reason unknown".
        Ok(self.note_stopped(StopReason::SingleStep))
    }

    /// The probe firmware's own frame counters.
    ///
    /// **No lease.** Reading a counter on the probe does not change the target,
    /// and a diagnostic that could only be read by whoever holds control would
    /// be unreadable exactly when it is wanted.
    pub(super) fn handle_probe_frames(
        &mut self,
    ) -> Result<
        (
            probex_proto::ProbeFrames,
            Option<probex_proto::UsbDiagnostics>,
        ),
        SessionError,
    > {
        let frames = self
            .core_session
            .probe_frames()
            .map_err(SessionError::from)?;
        // **The USB counters are best-effort.** A firmware built before opcode
        // `0x08` answers "unavailable", and frames that can be read should not
        // be lost to that - the two are different questions and the answer to
        // one is not the answer to the other.
        let usb = self.core_session.usb_diagnostics().ok();
        Ok((frames, usb))
    }

    /// Throw the probe's session state away and make it re-discover the target.
    ///
    /// **The control lease is required, and for the same reason `reset` needs
    /// it.** This discards what the probe knows about the target - the debug
    /// module's base `dmcontrol`, the selected hart, the cached `dmstatus` - so
    /// every other observer's picture of the target becomes wrong at that
    /// instant. That is a control operation whatever the reason for wanting it.
    ///
    /// **It re-initialises afterwards.** `reset_session_state` zeroes the probe's
    /// session record, `hello_complete` included, so a host that did not
    /// handshake again would find every later request refused - and the failure
    /// would look like the probe having died rather than like this call having
    /// half-finished its job.
    pub(super) fn handle_reset_session(&mut self) -> Result<(), SessionError> {
        // **The handshake and the transport come back inside this call.** The
        // probe's session reset zeroes its record and releases the debug
        // transport, so `Session::reset_session` re-initialises and re-applies
        // what the caller had configured - the engine does not know the clock
        // the session was brought up at, and re-choosing one here would be this
        // layer deciding something it was not told.
        self.stop_history.clear();
        self.core_session
            .reset_session()
            .map_err(SessionError::from)?;

        // The engine's own picture came from the probe session that no longer
        // exists. The next poll establishes it again rather than this call
        // guessing what the target is doing now.
        self.last_halted.clear();
        self.arm_stops.clear();
        Ok(())
    }

    /// Handle get state command (no lease required)
    pub(super) fn handle_get_state(&self) -> Result<TargetState, SessionError> {
        // **From what the engine last observed, not from the session's cache.**
        //
        // `Session::current_state` is written by `halt` and `resume` and by
        // nothing else, so on its own it reports whatever the last command left
        // behind. A target that stopped by itself - a breakpoint, a trap, a
        // fault - has stopped, and the poll is the only thing that knows.
        // Answering "Running" there is not a stale value, it is a wrong one.
        Ok(match self.last_halted.get(&self.hart).copied() {
            Some(true) => TargetState::Halted,
            Some(false) => TargetState::Running,
            // Before the first poll there is nothing observed to report, and the
            // session's own view is the honest answer.
            None => self.core_session.current_state(),
        })
    }

    pub(super) fn stop_snapshot(&self) -> Result<probex_proto::StopSnapshot, SessionError> {
        let state = self.handle_get_state()?;
        let stop = if state == TargetState::Halted {
            self.stop_history.get(self.hart)
        } else {
            None
        };
        Ok(probex_proto::StopSnapshot {
            context_revision: if self.independent_harts {
                self.stop_history.revision_for(self.hart)
            } else {
                self.stop_history.revision()
            },
            hart: self.hart,
            state,
            stop,
        })
    }

    /// Move later commands onto a hart the caller declared at attach.
    pub(super) fn handle_select_hart(&mut self, hart: u32) -> Result<(), SessionError> {
        if !self.harts.contains(&hart) {
            return Err(SessionError::Core(
                probex_core::ProberError::InvalidArgument {
                    reason: format!("hart {hart} is not in this session's set {:?}", self.harts),
                },
            ));
        }
        // The command hart and the debug module have to be the same hart.
        // Register reads follow whichever hart the firmware has selected, so a
        // select that only remembered the number would keep reading the
        // previous hart.
        // Window polling can select a core before the periodic poll sees its
        // breakpoint. Record the transition through the same observer, rather
        // than consuming it by overwriting last_halted without a stop event.
        self.try_observe_hart(hart)?;
        self.core_session
            .use_hart(hart)
            .map_err(SessionError::from)?;
        self.hart = hart;
        Ok(())
    }

    fn release_on_detach(&mut self) -> Result<(), SessionError> {
        match self.core_session.release_transport() {
            // A lost USB session cannot acknowledge pin release. Retire its
            // engine only after all target changes have been accounted for.
            Err(ProberError::SessionLost(reason))
                if self.core_session.can_retire_lost_transport() =>
            {
                tracing::warn!(session = self.session_id.0, %reason, "probe lost during final release");
                Ok(())
            }
            result => result.map_err(SessionError::from),
        }
    }

    /// Handle detach command
    pub(super) fn handle_detach(&mut self) -> Result<(), SessionError> {
        if self.mode != super::SessionMode::Riscv {
            return self.release_on_detach();
        }
        self.core_session
            .restore_watchpoint_probe()
            .map_err(SessionError::from)?;
        // Merge physical Flash cleanup before iterating per-hart trigger/RAM
        // owners. A hundred points in three sectors need three rewrites.
        // An unresolved loan must keep the session alive even if installation
        // failed before any logical point was committed.
        self.core_session.clear_all_flash_breakpoints()?;
        if self.core_session.interface_info().is_none() {
            // Deferred discovery still drove the pins, but has no Debug Module to poll.
            return self.release_on_detach();
        }
        // **Give the target back what this session took from it.**
        //
        // Software breakpoints are `ebreak` patches written into target memory,
        // and hardware ones are Debug Module trigger slots; both outlive the
        // session. Failed cleanup keeps the session repairable. Only an
        // explicit forced release (or a lost client) retires unresolved state.
        let mut failures = Vec::new();
        let owners = if self.independent_harts {
            self.harts.clone()
        } else {
            vec![self.hart]
        };
        for owner in owners {
            if let Err(error) = self.core_session.use_hart(owner) {
                if matches!(error, ProberError::SessionLost(_))
                    && self.core_session.can_retire_lost_transport()
                {
                    return Ok(());
                }
                failures.push(format!("hart {owner}: {error}"));
                continue;
            }
            let releases: Vec<(u32, BreakpointKind)> = self
                .core_session
                .list_breakpoint_entries()
                .into_iter()
                .map(|(addr, kind, _)| (addr, kind))
                .collect();
            for (addr, kind) in releases {
                if let Err(error) = self.core_session.clear_breakpoint(addr) {
                    failures.push(format!("{addr:#010x}: {error}"));
                    tracing::warn!(
                        "session {} could not release a {kind:?} breakpoint at {addr:#010x}",
                        self.session_id.0
                    );
                }
            }
        }
        if let Err(error) = self.core_session.use_hart(self.hart) {
            failures.push(error.to_string());
        }
        if !failures.is_empty() {
            return Err(SessionError::Core(ProberError::Protocol(format!(
                "Disconnect cleanup failed; connection retained for retry: {}",
                failures.join("; ")
            ))));
        }
        // Native point transactions preserve preexisting target-owned slots.
        // Only the legacy path has a blanket sweep when closing a session.
        if self.core_session.trigger_write_attempted()
            && self.core_session.interface_info().is_some_and(|info| {
                info.capability_mask() & probex_core::CAP_RV32_NATIVE_DEBUG == 0
            })
        {
            let swept = self.core_session.release_hardware_points_on(&self.harts);
            if swept == 0 {
                tracing::debug!("no trigger slots needed releasing");
            }
        }
        // Keep the link available for point restoration and any cleanup retry.
        // After success, return the pins just as the ARM and raw modes do.
        self.release_on_detach()
    }

    /// Exact reads can mutate MMIO. Both routes require control, bypass hart
    /// selection/polling, and perform no implicit halt, recovery or resume.
    pub(super) fn handle_read_memory_exact(
        &mut self,
        addr: u64,
        width: u8,
        len: u32,
    ) -> Result<probex_proto::ExactMemoryReceipt, SessionError> {
        self.core_session
            .read_memory_exact(addr, width, len as usize)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_write_memory_exact(
        &mut self,
        addr: u64,
        width: u8,
        data: &[u8],
    ) -> Result<probex_proto::ExactMemoryReceipt, SessionError> {
        self.core_session
            .write_memory_exact(addr, width, data)
            .map_err(SessionError::from)
    }

    fn explicit_memory_width(&self, method: MemoryReadMethod, addr: u32, len: usize) -> u8 {
        let aligned_words = addr % 4 == 0 && len % 4 == 0;
        let word_access = self
            .core_session
            .interface_info()
            .is_some_and(|info| info.capability_mask() & CAP_PROGBUF_WORD_ACCESS != 0);
        if method == MemoryReadMethod::Sba
            || (aligned_words && (word_access || method == MemoryReadMethod::Abstract))
        {
            4
        } else {
            1
        }
    }

    pub(super) fn handle_read_dm_vector(
        &mut self,
        mask: u32,
        spans: &[(u32, u16)],
    ) -> Result<(bool, Vec<u64>, Vec<u8>), SessionError> {
        self.use_command_hart()?;
        // DM_READV checks the selected hart's DMSTATUS inside the same
        // transaction, before executing any target instructions.
        if let Some((regs, data)) = self.core_session.try_dm_readv(mask, spans)? {
            return Ok((true, regs, data));
        }
        if !self.core_session.hart_state(self.hart)?.halted {
            return Err(SessionError::Core(ProberError::Protocol(
                "DM vector requires a halted hart".into(),
            )));
        }
        let names: Vec<_> = (0..32)
            .filter(|n| mask & (1 << n) != 0)
            .map(|n| format!("x{n}"))
            .collect();
        let regs = if names.is_empty() {
            vec![]
        } else {
            self.core_session.read_registers_wide_named(&names)?
        };
        let mut data = Vec::new();
        for &(addr, len) in spans {
            data.extend(self.handle_read_memory_via(
                addr,
                len.into(),
                MemoryReadMethod::ProgramBuffer,
            )?);
        }
        Ok((false, regs, data))
    }

    /// Read through one explicit method. CPU-side paths require a halted hart.
    pub(super) fn handle_read_memory_via(
        &mut self,
        addr: u32,
        len: u32,
        method: probex_proto::MemoryReadMethod,
    ) -> Result<Vec<u8>, SessionError> {
        if len == 0 || len > 4096 || u64::from(addr) + u64::from(len) > 1u64 << 32 {
            return Err(SessionError::Core(ProberError::InvalidArgument {
                reason: "explicit memory read must be 1..4096 bytes within RV32".into(),
            }));
        }
        self.use_command_hart()?;
        if method == MemoryReadMethod::ProgramBuffer
            && !self.core_session.hart_state(self.hart)?.halted
        {
            return Err(SessionError::Core(ProberError::Protocol(
                "Program Buffer memory access requires a halted hart".into(),
            )));
        }
        if method == MemoryReadMethod::Abstract && !self.core_session.hart_state(self.hart)?.halted
        {
            return Err(SessionError::Core(ProberError::Protocol(
                "Abstract memory access requires a halted hart".into(),
            )));
        }
        let width = self.explicit_memory_width(method, addr, len as usize);
        self.core_session
            .read_memory_via(u64::from(addr), width, len as usize, method)
            .map_err(SessionError::from)
    }

    /// Handle read memory command (no lease required)
    pub(super) fn handle_read_memory(
        &mut self,
        addr: u32,
        len: u32,
    ) -> Result<Vec<u8>, SessionError> {
        // NO lease check (read operation)
        //
        // **A read has to fit in one frame, and saying so is this layer's job.**
        // The connection writes the whole reply as a single frame and refuses
        // anything over `MAX_FRAME_SIZE`; without this check a large read is
        // served, then discarded, and the client sees a framing error rather
        // than "you asked for too much". Splitting it here would be worse: the
        // caller cannot tell a short read from a truncated one unless the
        // daemon says which it is.
        // A reply is one frame, and the frame is JSON: a byte costs about four.
        // The frame limit is 64 KiB, so this is a choice rather than a ceiling
        // - see `wire::MAX_FRAME_SIZE`.
        //
        // **It was 1024, and that was smaller than what the gdbserver's own
        // acceptance gate requires.** `GDBSERVER-DESIGN.md` G28 fixes "an `m`
        // of 4096 bytes succeeds **in one daemon round trip**", and the
        // gdbserver's `MAX_READ` was written to match - so every `m` over 1024
        // came back `E01` with a reason that named the *state* (see the note on
        // `InvalidState` below) and sent the reader somewhere else entirely.
        //
        // 4096 rather than 1024 is what makes the two agree, and it fits: the
        // frame has been 64 KiB since the target description outgrew the old
        // 8152-byte one, and 4096 bytes of JSON is about 16 KiB.
        let max_read = if self
            .core_session
            .interface_info()
            .is_some_and(|i| i.transport == 6)
        {
            probex_proto::RVSWD_READ_BYTES
        } else {
            4096
        };
        if len > max_read || (len != 0 && addr.checked_add(len - 1).is_none()) {
            // **`InvalidArgument`, not `InvalidState`.** A request that is too
            // large is a fact about the request; routing it through a variant
            // whose sentence is *"`{operation}` not allowed in state
            // `{state}`"* produced "operation not allowed in the current state:
            // a read of 2048 bytes does not fit in one reply", which sends the
            // reader to look at the target.
            return Err(SessionError::Core(
                probex_core::ProberError::InvalidArgument {
                    reason: format!(
                        "a read of {len} bytes does not fit in one reply; ask for at most \
                     {max_read} within RV32 and read the rest at the next address"
                    ),
                },
            ));
        }
        // **`read_aligned`, not `read_memory` at a fixed width.** This passed
        // `1` "for maximum compatibility", which is correct for any length and
        // correct for any address - and costs three quarters of the link.
        // Measured on this fixture at 30 MHz, in `session/memory.rs`'s own
        // words: one 4096-byte read is 9735 us at width 1 and 2589 us at width
        // 4. Every frontend reads through here, so the byte-wise choice was
        // paid by the CLI, the MCP server, the sniffer and GDB's `m` alike.
        //
        // `read_aligned` picks the width from the address and the length and
        // goes byte-wise only for the ends that cannot be aligned - which is
        // the same thing this did, minus the part that was slow.
        self.use_command_hart()?;
        self.core_session
            .read_aligned(addr as u64, len as usize)
            .map_err(SessionError::from)
    }

    /// Register, memory and flashloader access use the firmware's selected hart.
    ///
    /// The command hart is the one this session named. Selecting it here sends
    /// nothing when a poll already left the debug module there.
    pub(super) fn use_command_hart(&mut self) -> Result<(), SessionError> {
        self.core_session
            .use_hart(self.hart)
            .map_err(SessionError::from)
    }

    /// Only coordinate harts on targets with shared loader state.
    pub(super) fn prepare_flash_harts(&mut self) -> Result<(), SessionError> {
        if self.core_session.uses_independent_xpi() {
            return self.use_command_hart();
        }
        self.flash_running_harts()?;
        self.handle_control_all(false)?;
        self.use_command_hart()
    }

    pub(super) fn flash_running_harts(&mut self) -> Result<Vec<u32>, SessionError> {
        // Startup/reset can park a secondary CPU after a valid multicore
        // attach. Do not send a blocking Halt to an unavailable hart, or
        // assume it is safe to reconfigure shared Flash while it is unknown.
        let preflight = (|| -> Result<Vec<u32>, ProberError> {
            let mut running = Vec::new();
            let harts = if self.core_session.uses_independent_xpi() {
                vec![self.hart]
            } else {
                self.harts.clone()
            };
            for hart in harts {
                let state = self.core_session.hart_state(hart)?;
                if state.unavailable || state.nonexistent || state.halted == state.running {
                    return Err(ProberError::Protocol(format!(
                        "Flash requires ready session harts; hart {hart} is unavailable (flags={:#04x}). Release it in target startup or reconnect with only the active harts",
                        state.flags
                    )));
                }
                if state.running {
                    running.push(hart);
                }
            }
            Ok(running)
        })();
        self.use_command_hart()?;
        preflight.map_err(SessionError::from)
    }

    /// **One capture through the firmware's own sampler.**
    ///
    /// **The DM is discovered first.** These reads go through system bus access,
    /// and the firmware gates that on a mask DM discovery latches - so a capture
    /// that skipped this step would meet `UNAVAILABLE` on every request and no
    /// sentence anywhere would say why. `dm_info` caches its answer, so this
    /// costs one exchange the first time and nothing after.
    pub(super) fn handle_sample_regions(
        &mut self,
        request: &probex_core::RegionDumpRequest,
    ) -> Result<Vec<probex_core::RegionFrame>, SessionError> {
        self.core_session.dm_info().map_err(SessionError::from)?;
        self.core_session
            .periodic_region_dump(request)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_stream_sample_regions(
        &mut self,
        request: &probex_core::RegionDumpRequest,
        frames: std::sync::mpsc::SyncSender<probex_core::RegionFrame>,
    ) -> Result<(), SessionError> {
        self.core_session.dm_info().map_err(SessionError::from)?;
        let mut delivery_failed = false;
        self.core_session
            .periodic_region_dump_into(request, &mut |frame| {
                if !delivery_failed && frames.try_send(frame).is_err() {
                    delivery_failed = true;
                }
            })
            .map_err(SessionError::from)?;
        // Finish reading the finite capture even after the receiver leaves.
        // Its remaining replies must not become another command's response.
        if delivery_failed {
            Err(SessionError::ChannelClosed)
        } else {
            Ok(())
        }
    }

    /// **What the probe said it can do at `HELLO`.**
    ///
    /// Read from the cached interface description rather than asked again: the
    /// capability mask is a fact about the image that is in the probe, and it
    /// does not change while the session lives.
    pub(super) fn handle_tunnel_caps(&mut self) -> Result<u128, SessionError> {
        self.core_session
            .interface_info()
            .map(probex_core::InterfaceInfo::capability_mask)
            .ok_or(SessionError::Core(probex_core::ProberError::NotInitialized))
    }

    /// **Read the target's flash geometry, and write nothing to flash.**
    ///
    /// Control is required even though nothing is programmed: the loader is
    /// uploaded and run out of the target's own memory, so this changes what the
    /// target is doing for as long as it takes. The lease is what says nobody
    /// else is mid-operation.
    pub(super) fn handle_read_flash_geometry(
        &mut self,
        preserve_running: bool,
    ) -> Result<probex_proto::FlashGeometry, SessionError> {
        if !preserve_running {
            self.prepare_flash_harts()?;
            return Ok(self.core_session.probe_flash_geometry()?);
        }
        self.probe_flash_preserving_run_state(probex_core::Session::probe_flash_geometry)
    }

    pub(super) fn probe_flash_preserving_run_state(
        &mut self,
        probe: impl FnOnce(
            &mut probex_core::Session,
        ) -> Result<probex_proto::FlashGeometry, ProberError>,
    ) -> Result<probex_proto::FlashGeometry, SessionError> {
        let running = self.flash_running_harts()?;
        let mut halted = Vec::new();
        let geometry = (|| {
            for hart in running {
                let state = self.core_session.halt(hart)?;
                if !state.halted || state.running || state.unavailable || state.nonexistent {
                    return Err(ProberError::Protocol(format!(
                        "Flash probe could not halt hart {hart}"
                    ))
                    .into());
                }
                halted.push(hart);
            }
            self.use_command_hart()?;
            Ok(probe(&mut self.core_session)?)
        })();
        if halted.is_empty() {
            return geometry;
        }
        // Resume still enforces the core's loader-recovery gate if cleanup failed.
        if let Err(restore) = self.start_harts(&halted) {
            return match geometry {
                Ok(_) => Err(restore),
                Err(probe) => Err(ProberError::Protocol(format!(
                    "{probe}; could not restore running harts after Flash geometry probe: {restore}"
                ))
                .into()),
            };
        }
        for hart in halted {
            self.note_hart_resumed(hart);
        }
        geometry
    }

    pub(super) fn handle_read_flash_sfdp(
        &mut self,
    ) -> Result<probex_proto::FlashSfdp, SessionError> {
        self.prepare_flash_harts()?;
        self.core_session
            .probe_flash_sfdp()
            .map_err(SessionError::from)
    }

    /// **Handle flash read** - read flash contents from the target.
    ///
    /// Only the observation lease is required: this is a pure read through the
    /// memory window, not a flashloader run.
    pub(super) fn handle_flash_read(
        &mut self,
        addr: u32,
        len: u32,
    ) -> Result<Vec<u8>, SessionError> {
        self.use_command_hart()?;
        self.core_session
            .flash_read(addr, len)
            .map_err(SessionError::from)
    }

    /// Handle write memory command (control lease required)
    pub(super) fn handle_synchronize_instructions(&mut self) -> Result<(), SessionError> {
        self.use_command_hart()?;
        if !self.core_session.hart_state(self.hart)?.halted {
            return Err(SessionError::Core(ProberError::Protocol(
                "instruction synchronization requires a halted hart".into(),
            )));
        }
        let width = self.core_session.target_xlen()? / 8;
        self.core_session.fence_i(width).map_err(SessionError::from)
    }

    pub(super) fn handle_write_memory_via(
        &mut self,
        addr: u32,
        data: Vec<u8>,
        method: probex_proto::MemoryReadMethod,
    ) -> Result<(), SessionError> {
        if data.is_empty() || data.len() > 4096 || u64::from(addr) + data.len() as u64 > 1u64 << 32
        {
            return Err(SessionError::Core(ProberError::InvalidArgument {
                reason: "explicit memory write must be 1..4096 bytes within RV32".into(),
            }));
        }
        self.use_command_hart()?;
        if !self.core_session.hart_state(self.hart)?.halted {
            return Err(SessionError::Core(ProberError::Protocol(
                "explicit memory editing requires a halted hart".into(),
            )));
        }
        let width = self.explicit_memory_width(method, addr, data.len());
        self.core_session
            .write_memory_via(u64::from(addr), width, &data, method)
            .map_err(SessionError::from)
    }

    /// Handle write memory command (control lease required)
    pub(super) fn handle_write_memory(
        &mut self,
        addr: u32,
        data: Vec<u8>,
    ) -> Result<(), SessionError> {
        // **The length is the user's, not ours.** This passed `4` for the access
        // size, which made every write whose length was not a multiple of four
        // fail with `invalid access size 4` - a complaint about a number the
        // caller chose, delivered to someone who chose only a length. Measured:
        // 92 bytes at 0x00020000 wrote, 94 did not, and G18's 186-byte fixture
        // could not be loaded at all.
        //
        // `write_bytes` picks the width from the address and the length instead,
        // and is the same routine the RTT path already used.
        self.use_command_hart()?;
        self.core_session
            .write_bytes(addr as u64, &data)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_configure_flash(&mut self, manifest: &str) -> Result<(), SessionError> {
        let loader = probex_core::FlashLoader::with_bundled_image(manifest)?;
        let id = self
            .core_session
            .interface_info()
            .ok_or(probex_core::ProberError::NotInitialized)?
            .idcode;
        if loader.wch_profile().is_none() && loader.manifest().expected_idcode != id {
            return Err(SessionError::Core(probex_core::ProberError::Protocol(
                "flash profile IDCODE mismatch".into(),
            )));
        }
        self.core_session.set_flash_loader(loader)?;
        Ok(())
    }
    pub(super) fn handle_complete_attach(&mut self) -> Result<(), SessionError> {
        self.core_session.discover_target()?;
        // Deferred board initialization may release secondary harts. Do not
        // publish a usable attach until every requested hart is actually ready.
        if self.harts.len() > 1 || self.hart != 0 {
            for hart in self.harts.clone() {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
                loop {
                    let state = self.core_session.hart_state(hart)?;
                    if !state.nonexistent && !state.unavailable && state.halted != state.running {
                        break;
                    }
                    if state.nonexistent || std::time::Instant::now() >= deadline {
                        return Err(SessionError::AttachFailed { reason: format!(
                            "hart {hart} is not ready after target initialization (status {:#04x})", state.flags
                        ) });
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            }
            self.core_session.use_hart(self.hart)?;
        }
        Ok(())
    }
    pub(super) fn handle_jtag_transfer(
        &mut self,
        tms: u64,
        tdi: u64,
        bits: u8,
    ) -> Result<Vec<u8>, SessionError> {
        self.core_session
            .jtag_transfer(tms, tdi, bits)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_target_setup(
        &mut self,
        action: probex_proto::TargetSetup,
    ) -> Result<u32, SessionError> {
        self.core_session
            .target_setup(action)
            .map_err(SessionError::from)
    }
    pub(super) fn handle_dmi(
        &mut self,
        address: u32,
        value: Option<u32>,
    ) -> Result<u32, SessionError> {
        // Do not use_command_hart here: raw sequences may deliberately access
        // dmcontrol while a secondary hart is being released from reset.
        match value {
            Some(value) => self.core_session.dmi_write(address, value).map(|_| 0),
            None => self.core_session.dmi_read(address),
        }
        .map_err(SessionError::from)
    }

    /// Handle read register command (no lease required)
    pub(super) fn handle_read_register(&mut self, name: String) -> Result<u32, SessionError> {
        // NO lease check (read operation)
        //
        // **Served by the batched firmware opcode.** CONTRACTS.md §2 makes that
        // a hard rule - "寄存器读写不许退化成 33 次单发" - and it is also the
        // cheaper of the two paths. One register is a batch of one.
        //
        // (The single-register opcode is not refused by the firmware, as was
        // recorded here for a while: it was being framed with the width and the
        // register number the wrong way round, so every request reached the
        // firmware as a different register. See `session/memory.rs`.)
        self.use_command_hart()?;
        let names = vec![name.clone()];
        let mut values = self
            .core_session
            .read_registers_batch_named(&names)
            .map_err(SessionError::from)?;
        values.pop().ok_or_else(|| {
            SessionError::Core(probex_core::ProberError::Protocol(format!(
                "a one-register batch came back without a value for {name}"
            )))
        })
    }

    /// Handle write register command (control lease required)
    pub(super) fn handle_write_register(
        &mut self,
        name: String,
        value: u32,
    ) -> Result<(), SessionError> {
        // Batched, for the same reason the read above is.
        self.use_command_hart()?;
        self.core_session
            .write_registers_batch_named(&[(name, value)])
            .map_err(SessionError::from)
    }

    /// Handle read registers batch command (no lease required)
    pub(super) fn handle_read_registers_batch(
        &mut self,
        names: Vec<String>,
    ) -> Result<Vec<u32>, SessionError> {
        // NO lease check (read operation)
        self.use_command_hart()?;
        self.core_session
            .read_registers_batch_named(&names)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_read_registers_wide(
        &mut self,
        names: Vec<String>,
    ) -> Result<Vec<u64>, SessionError> {
        self.use_command_hart()?;
        self.core_session
            .read_registers_wide_named(&names)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_write_registers_wide(
        &mut self,
        writes: Vec<(String, u64)>,
    ) -> Result<(), SessionError> {
        self.use_command_hart()?;
        self.core_session
            .write_registers_wide_named(&writes)
            .map_err(SessionError::from)
    }

    /// Handle write registers batch command (control lease required)
    pub(super) fn handle_write_registers_batch(
        &mut self,
        writes: Vec<(String, u32)>,
    ) -> Result<(), SessionError> {
        self.use_command_hart()?;
        self.core_session
            .write_registers_batch_named(&writes)
            .map_err(SessionError::from)
    }

    /// Handle set breakpoint command (control lease required)
    pub(super) fn handle_set_breakpoint(
        &mut self,
        kind: probex_proto::BreakpointKind,
        addr: u32,
    ) -> Result<u32, SessionError> {
        // RAM patches retain the existing single-hart restriction. Flash
        // ownership is global and its sector transaction halts all declared harts.
        let flash =
            kind == probex_proto::BreakpointKind::Software && self.core_session.flash_address(addr);
        if self.harts.len() > 1 && kind == probex_proto::BreakpointKind::Software && !flash {
            return Err(SessionError::Core(
                probex_core::ProberError::SoftwareBreakpointMultiHart,
            ));
        }

        // No translation needed: `BreakpointKind` is defined once, in
        // `probex-core-client`, and `probex-core` re-exports it.
        // Hardware and watch points are installed on every declared hart.
        // Each hart has its own trigger module; slot 0 on one does not cover
        // the others. Flash software patches always use the declared hart set,
        // including when the debugger's trigger ownership is independent.
        self.use_command_hart()?;
        let result = self
            .core_session
            .set_breakpoint_on_harts(
                kind,
                addr,
                &if self.independent_harts && !flash {
                    vec![self.hart]
                } else {
                    self.harts.clone()
                },
            )
            .map(|_| addr) // Return address as the breakpoint ID
            .map_err(SessionError::from);
        // Successful point edits preserve a stopped hart's execution context.
        // The observed stop (including attribution) is historical evidence,
        // even when the point that caused it has just been removed. A failed
        // mutation can leave partial target changes, so discard that evidence.
        if result.is_err() {
            self.stop_history.clear();
        }
        result
    }

    pub(super) fn handle_set_watchpoint(
        &mut self,
        kind: probex_proto::BreakpointKind,
        addr: u32,
        options: probex_proto::WatchpointOptions,
    ) -> Result<u32, SessionError> {
        let result = self
            .core_session
            .set_watchpoint_on_harts(
                kind,
                addr,
                &if self.independent_harts {
                    vec![self.hart]
                } else {
                    self.harts.clone()
                },
                options,
            )
            .map(|_| addr)
            .map_err(SessionError::from);
        if result.is_err() {
            self.stop_history.clear();
        }
        result
    }

    pub(super) fn handle_edit_flash_breakpoints(
        &mut self,
        add: Vec<u32>,
        remove: Vec<u32>,
        enable: Vec<(u32, bool)>,
    ) -> Result<(), SessionError> {
        if add
            .len()
            .saturating_add(remove.len())
            .saturating_add(enable.len())
            > 4096
        {
            return Err(SessionError::Core(
                probex_core::ProberError::InvalidArgument {
                    reason: "Flash edit batch exceeds 4096 addresses".into(),
                },
            ));
        }
        self.use_command_hart()?;
        for address in remove
            .iter()
            .copied()
            .chain(enable.iter().map(|(address, _)| *address))
        {
            self.check_semihosting_hook_edit(address)?;
        }
        let result = self
            .core_session
            .edit_flash_breakpoints(&add, &remove, &enable, &self.harts)
            .map_err(SessionError::from);
        if result.is_err() {
            self.stop_history.clear();
        }
        result
    }

    pub(super) fn handle_restore_flash_breakpoints(
        &mut self,
        revision: &str,
        overwrite_changed: bool,
    ) -> Result<(), SessionError> {
        // Recovery is currently refused before target I/O. In particular, do
        // not select a hart merely to report the refusal.
        self.core_session
            .restore_flash_breakpoints(revision, &self.harts, overwrite_changed)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_read_code_memory(
        &mut self,
        addr: u32,
        len: u32,
    ) -> Result<Vec<u8>, SessionError> {
        self.use_command_hart()?;
        self.core_session
            .read_code_memory(addr, len as usize)
            .map_err(SessionError::from)
    }

    /// Handle clear breakpoint command (control lease required)
    pub(super) fn handle_clear_breakpoint(&mut self, addr: u32) -> Result<(), SessionError> {
        self.check_semihosting_hook_edit(addr)?;
        let result = self
            .core_session
            .clear_breakpoint(addr)
            .map_err(SessionError::from);
        if result.is_err() {
            self.stop_history.clear();
        }
        result
    }

    fn check_semihosting_hook_edit(&self, address: u32) -> Result<(), SessionError> {
        if self.core_session.is_semihosting_hook(address) {
            return Err(SessionError::Core(ProberError::Protocol(
                "Disable semihosting before editing its DebugHalt hook".into(),
            )));
        }
        Ok(())
    }

    /// Handle list breakpoints command (no lease required)
    pub(super) fn handle_list_breakpoints(
        &self,
    ) -> Result<Vec<(u32, probex_proto::BreakpointKind, bool)>, SessionError> {
        // NO lease check (read operation)
        //
        // No translation: the core layer's `BreakpointKind` *is* the client
        // type. The five-arm `match` that used to sit here existed only to
        // copy each variant onto its own name.
        Ok(self
            .core_session
            .list_breakpoint_entries()
            .into_iter()
            .filter(|(addr, _, _)| !self.core_session.is_semihosting_hook(*addr))
            .collect())
    }

    /// Keep a breakpoint but take it off the target, or put it back.
    ///
    /// Control-lease gated, like every other control operation: switching a
    /// breakpoint off changes what the hart will do.
    pub(super) fn handle_set_breakpoint_enabled(
        &mut self,
        addr: u32,
        enabled: bool,
    ) -> Result<(), SessionError> {
        self.check_semihosting_hook_edit(addr)?;
        let result = self
            .core_session
            .set_breakpoint_enabled(addr, enabled)
            .map_err(SessionError::from);
        if result.is_err() {
            self.stop_history.clear();
        }
        result
    }

    /// Handle reset command
    pub(super) fn handle_reset(
        &mut self,
        request: &probex_proto::ResetRequest,
    ) -> Result<probex_proto::ResetOutcome, SessionError> {
        // 2. Stream invalidation happens **before** this call, in the connection
        //    (`handlers::invalidate_streams_for`), not here.
        //
        //    DAEMON-DESIGN.md §8.1 makes the ordering a hard rule, and the
        //    reason is that a subscriber which receives post-reset data before
        //    the invalidation cannot tell it apart from pre-reset data - both
        //    are just bytes on the same stream, and the distinction is gone for
        //    good rather than merely late.
        //
        //    It lives on the connection's side because that is where the
        //    `SamplingManager` and the event subscribers are reachable. The
        //    engine runs on a `std::thread` behind a command channel and has no
        //    handle on either, which is also why this used to be a comment with
        //    a `TODO` in it: there was no reset to order against.

        // 3. No translation: `ResetKind` is defined once, in
        //    `probex-core-client`, and `probex-core` re-exports it. The hart is
        //    the session's, not a constant - `attach` takes it, and a reset that
        //    ignored it would act on a hart the caller did not name.
        // **A reset meant to leave the target running still stops it when there
        // are breakpoints to put back.**
        //
        // The settle is the caller's window — a second, typically — and `main`
        // is reached microseconds after the reset is released, so breakpoints
        // restored *after* the reset are restored after the program has already
        // run past them. Measured on the bench: with the reset left running, a
        // hardware breakpoint on `main` never fired; with the same breakpoint
        // and a reset that halted, it fired at `main` exactly. The caller still
        // gets a running target — the resume is at the end of this function.
        let leave_running = !request.halt && !self.core_session.list_breakpoints().is_empty();
        let mut effective = request.clone();
        if leave_running {
            effective.halt = true;
        }

        let mut outcome = self
            .core_session
            .reset(self.hart, &effective)
            .map_err(SessionError::from)?;

        // **The same shape as the step above.** A reset asked to halt leaves
        // the hart stopped, and if it was already stopped then nothing changed
        // as far as the poll can tell - so the stop would go unreported. It is
        // reported here for the reason the reset itself is a control operation:
        // the caller asked for the target to end up stopped, and "the target
        // stopped" is the event that says so.
        //
        // Only when the reset was asked to halt. A reset that leaves the target
        // running is the poll's business, and it will see that transition.
        if request.halt {
            let _ = self.note_stopped(StopReason::TargetReset);
        }
        // **The reset takes the breakpoints with it.** Trigger slots are part of
        // the debug module the reset resets, and a software patch lives in
        // memory the reset wiped — so everything this session had armed is gone
        // from the target while the table still lists it. Put them back, the
        // same way the unexpected-reset path does, and drop the ones that will
        // not go back rather than leaving them looking armed.
        //
        // The caller has already waited out the settle, which is what gives the
        // debug module its few milliseconds to be ready; asking before that is
        // asking a module that is still coming up.
        let failed = self
            .core_session
            .rearm_breakpoints()
            .map_err(SessionError::from)?;
        if !failed.is_empty() {
            tracing::warn!(
                "session {}: breakpoints could not be rearmed; uncertain software patches remain owned \
                 and block execution until repaired or cleared: {:08x?}",
                self.session_id.0,
                failed
            );
        }

        if !failed.is_empty() {
            return Err(SessionError::Core(probex_core::ProberError::Protocol(format!(
                "reset completed but breakpoints could not be rearmed: {failed:x?}; repair or clear retained software points before resuming"
            ))));
        }

        // The halt above existed only so the table could go back on while the
        // program was not running; the caller asked for a running target.
        if leave_running && self.core_session.resume(self.hart).is_ok() {
            outcome.halted = false;
        }

        Ok(outcome)
    }

    /// Handle flash command
    /// **Erase the whole flash**, which is a control operation like programming
    /// and takes the same lease.
    pub(super) fn handle_flash_erase_chip(&mut self) -> Result<(), SessionError> {
        self.prepare_flash_harts()?;
        self.core_session
            .flash_erase_chip()
            .map_err(SessionError::from)
    }

    /// Erase the sectors covering a range - a control operation like the rest.
    pub(super) fn handle_flash_erase_range(
        &mut self,
        addr: u32,
        len: u32,
    ) -> Result<(), SessionError> {
        self.prepare_flash_harts()?;
        self.core_session
            .flash_erase_range(addr, len)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_flash_checksums(
        &mut self,
        addr: u32,
        len: u32,
    ) -> Result<Option<Vec<u32>>, SessionError> {
        // Never stop another core just to verify an ELF.
        for hart in self.harts.clone() {
            let state = self.core_session.hart_state(hart)?;
            if !state.halted || state.running || state.unavailable || state.nonexistent {
                return Ok(None);
            }
        }
        self.use_command_hart()?;
        self.core_session
            .flash_checksums(addr, len)
            .map_err(SessionError::from)
    }

    /// **Whether a range reads back erased.** A control operation like the
    /// erases beside it: the loader has to be uploaded and the controller
    /// configured, which is the same lease and the same in-flight window.
    pub(super) fn handle_flash_verify_blank(
        &mut self,
        addr: u32,
        len: u32,
    ) -> Result<bool, SessionError> {
        self.prepare_flash_harts()?;
        self.core_session
            .flash_verify_blank(addr, len)
            .map_err(SessionError::from)
    }

    /// **Time a run of reads and writes over one RAM range.** A control
    /// operation: it writes a pattern and halts the hart so the measurement is
    /// repeatable, and it puts the range back before it answers.
    pub(super) fn handle_ram_speed_test(
        &mut self,
        addr: u64,
        len: u32,
        runs: u32,
        method: Option<probex_proto::MemoryReadMethod>,
    ) -> Result<probex_proto::RamSpeed, SessionError> {
        self.use_command_hart()?;
        self.core_session
            .ram_speed_test_with_method(addr, len, runs, method)
            .map_err(SessionError::from)
    }

    pub(super) fn handle_flash(
        &mut self,
        image: Vec<u8>,
        base_addr: u64,
        verify: bool,
        erase: bool,
        progress: Option<std::sync::mpsc::Sender<probex_proto::FlashProgress>>,
    ) -> Result<
        (
            Option<probex_proto::VerifyReport>,
            Option<probex_proto::FlashTimings>,
        ),
        SessionError,
    > {
        // **The 1 KiB ceiling is gone, and it was never the contract's.**
        //
        // It used to live here, refusing any image over 1024 bytes, with the
        // reason "the IPC connection writes one frame per request". That was
        // true of the encoding - a `Vec<u8>` in JSON costs about four bytes on
        // the wire per byte of image, inside an 8152-byte frame - but it was a
        // fact about the transport dressed up as a fact about `flash`. The
        // contract says `flash(session, image, ranges)` and names no ceiling.
        //
        // The image now travels as a raw tail after the request frame
        // (`IpcRequest::bulk_len`, read in `ipc::connection`), so what bounds it
        // is `MAX_BULK` there - 16 MiB, a bound rather than a limit anyone
        // should hit. The core chunks it through the loader's workspace.

        // 2. Stream invalidation is not sent here, for the same reason as in
        //    `handle_reset`: DAEMON-DESIGN.md section 8.1 requires
        //    `StreamInvalidated(FlashStarted)` to reach subscribers *before*
        //    the first byte is programmed, and there is no way for a client to
        //    tell a pre-invalidation progress event from a post-invalidation
        //    one after the fact. Flash currently cannot succeed, so the window
        //    is not yet reachable - but **wiring flash without this in the
        //    same change would be a correctness regression**, not an
        //    unfinished feature.

        let started = std::time::Instant::now();
        let mut clock = super::flash_timing::FlashClock::default();
        let progress_callback = |phase: probex_proto::FlashPhase, bytes: usize, total: usize| {
            clock.observe(phase, started.elapsed());
            if let Some(sender) = &progress {
                let _ = sender.send(probex_proto::FlashProgress {
                    phase,
                    completed: bytes as u64,
                    total: total as u64,
                    percent: if total == 0 {
                        0.0
                    } else {
                        (bytes as f64 / total as f64 * 100.0) as f32
                    },
                    detail: String::new(),
                });
            }
            if bytes == 0 || bytes == total {
                tracing::info!(
                    ?phase,
                    completed = bytes,
                    total,
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "Flash phase"
                );
            }
        };

        // 4. Execute flash via probex-core (NO locks held). The loader runs on
        //    the command hart, not on whichever hart a poll last looked at.
        self.prepare_flash_harts()?;
        // Multiple sparse records can share an erase sector. Keep earlier
        // records and unrequested bytes intact on verified XPI downloads.
        let result = if erase && verify {
            self.core_session
                .flash_preserving_sectors(&image, base_addr, progress_callback)
        } else {
            self.core_session.flash_with_policy(
                &image,
                base_addr,
                probex_core::FlashPolicy { erase, verify },
                progress_callback,
            )
        }
        .map_err(SessionError::from)?;

        // 5. No conversion needed: `VerifyReport` and `VerifyMismatch` are
        //    defined once, in `probex-core-client`, and `probex-core`
        //    re-exports them.
        Ok((result, clock.timings()))
    }

    /// Write to an RTT down channel.
    ///
    /// **No control lease.** This is the mirror of `handle_read_rtt`, and the
    /// question is whether writing to the target's memory makes it a control
    /// operation. It does not: an RTT down channel is the target's own console
    /// input, the target allocated it for exactly this, and a client writing
    /// there cannot change where the hart runs or what the session's state is.
    /// Requiring control would mean only one client could ever type at a
    /// console, which is the opposite of what RTT is for.
    ///
    /// The control block is found the same way `ReadRtt` finds it, so a claim
    /// that has only ever read still has an address here.
    pub(super) fn handle_write_rtt(
        &mut self,
        channel: u8,
        data: &[u8],
    ) -> Result<usize, SessionError> {
        if channel > 15 {
            return Err(SessionError::InvalidRttChannel(channel));
        }
        // The control block lives in the hart's own RAM. A scan that skipped
        // the select would read whichever hart the firmware last had.
        self.use_command_hart()?;

        // Nothing to write to is reported as a refusal rather than as a silent
        // zero, so the client can tell "the target has no RTT" from "the target
        // is not reading".
        let Some(control_block_addr) = self.discover_rtt()? else {
            return Err(SessionError::from(ProberError::RttUnavailable {
                reason: format!(
                    "no SEGGER RTT control block was found, so there is no down channel \
                     {channel} to write to"
                ),
            }));
        };

        self.core_session
            .rtt_write_down(control_block_addr, channel, data)
            .map_err(SessionError::from)
    }

    /// **Where to look when nobody has said where to look.**
    ///
    /// A firmware's `_SEGGER_RTT` lives in the target's data memory, and the
    /// address of that memory is the *board's*, not the protocol's. This used
    /// to scan one window, `0x0008_0000` - which is the **probe board's** DLM,
    /// not the target's (the HPM5100EVK maps DLM at `0x0020_0000`). On this
    /// bench that made every RTT read return nothing while the claim itself
    /// succeeded, and the failure looked like "the firmware is not writing".
    ///
    /// **A default, and no longer the only answer.** These two windows are what
    /// this bench needs, and a caller that knows its own firmware can now say
    /// where its block is with `RttScan` instead. That matters because the two
    /// are not equivalent: a default that misses is indistinguishable from a
    /// target that is not printing, so a target whose block sits anywhere else
    /// used to have no RTT and no way to say so.
    ///
    /// Both windows are scanned, in order, and the first block wins. The cost
    /// is one extra 32 KiB walk on a session that has no RTT at all.
    /// **The target's DLM first.** A block there is the firmware's own
    /// `_SEGGER_RTT`; the second window is the address the older fixtures used,
    /// and a block found there only wins when the target's window has none -
    /// otherwise a leftover fixture in the other window shadows the firmware.
    const RTT_DEFAULT_SCAN_WINDOWS: &'static [(u32, u32)] = &[
        (0x0020_0000, 32 * 1024), // the target's DLM (HPM5100EVK and siblings)
        (0x0008_0000, 32 * 1024), // the address the older fixtures wrote to
    ];

    /// The control block's address, finding it in the default windows if this
    /// session has not looked yet.
    ///
    /// The extent is cached beside the address because gate 19 needs both: a
    /// write that lands on a *descriptor* has to invalidate the stream too, and
    /// the descriptors sit after the header. A block whose extent cannot be read
    /// still works for reads; it just gets the header's worth of coverage.
    fn discover_rtt(&mut self) -> Result<Option<u32>, SessionError> {
        if let Some(address) = self.rtt_state().control_block {
            return Ok(Some(address));
        }
        // **The guess is for callers who have not made a choice.** Once one has
        // named a range, a miss stays a miss: falling back to a window that
        // happens to hold a block would answer the next question from an address
        // the caller had just ruled out.
        if self.rtt_state().address_chosen {
            return Ok(None);
        }
        self.use_command_hart()?;
        for (start, length) in Self::RTT_DEFAULT_SCAN_WINDOWS {
            if let Some(address) = self.core_session.rtt_scan(*start, *length)? {
                self.remember_rtt(address);
                return Ok(Some(address));
            }
        }
        Ok(None)
    }

    fn rtt_state(&mut self) -> &mut super::RttState {
        self.rtt.entry(self.hart).or_default()
    }

    /// Background RTT stays on its claimed CPU when another window selects one.
    pub(super) fn with_rtt_hart<T>(
        &mut self,
        hart: Option<u32>,
        operation: impl FnOnce(&mut Self) -> Result<T, SessionError>,
    ) -> Result<T, SessionError> {
        let hart = hart.unwrap_or(self.hart);
        if !self.harts.contains(&hart) {
            return Err(SessionError::from(ProberError::InvalidArgument {
                reason: format!("RTT hart {hart} is not attached"),
            }));
        }
        let previous = self.hart;
        self.hart = hart;
        let result = operation(self);
        self.hart = previous;
        result
    }

    pub(super) fn handle_rtt_scan_mapped(
        &mut self,
        start: u32,
        length: u32,
        aliases: Option<Vec<probex_proto::RttMemoryAlias>>,
    ) -> Result<Option<u32>, SessionError> {
        if let Some(aliases) = aliases {
            self.use_command_hart()?;
            self.core_session.set_rtt_memory_aliases(aliases)?;
        }
        self.handle_rtt_scan(start, length)
    }

    /// Record where the control block is, and how far it reaches.
    fn remember_rtt(&mut self, address: u32) {
        self.rtt_state().control_block = Some(address);
        let length = self
            .core_session
            .rtt_control_block_extent(address)
            .unwrap_or(24);
        self.rtt_state().control_block_len = length;
    }

    /// **A scan over a range the caller chose.**
    ///
    /// **A miss is a fact about the range, not about the address a stream is
    /// reading.** Clearing the address here would tear down every open console
    /// because somebody asked a question about a different range - a diagnostic
    /// with a side effect. What a miss changes is where the *next* discovery
    /// looks, and what the channel table reports; a stream that is already
    /// reading keeps reading.
    pub(super) fn handle_rtt_scan(
        &mut self,
        start: u32,
        length: u32,
    ) -> Result<Option<u32>, SessionError> {
        // Set before the scan runs, not after: a scan that *failed* - an
        // unmapped range, say - is still a caller naming where to look, and it
        // must not leave the guess armed to answer the next question.
        self.rtt_state().address_chosen = true;
        self.use_command_hart()?;
        let found = self.core_session.rtt_scan(start, length)?;
        match found {
            Some(address) => {
                self.remember_rtt(address);
                self.rtt_state().scan_missed = false;
            }
            None => self.rtt_state().scan_missed = true,
        }
        Ok(found)
    }

    /// **What the target publishes, as the target declares it.**
    ///
    /// `None` is "no control block in the range scanned", which is a different
    /// answer from a block with no channels in it - a target that publishes an
    /// empty table has RTT and nothing to say on it.
    pub(super) fn handle_rtt_channels(
        &mut self,
    ) -> Result<Option<probex_proto::RttChannels>, SessionError> {
        // **The last scan is what the table answers.** A range that was asked
        // about and held no block is the honest answer for *that range*, and
        // reporting a block found somewhere else would make the address on
        // screen and the address in use two different things.
        if self.rtt_state().scan_missed {
            return Ok(None);
        }
        self.use_command_hart()?;
        let Some(address) = self.discover_rtt()? else {
            return Ok(None);
        };
        // **The address belongs in the sentence.** A reader's first question
        // about a failed read is "where did it look", and the parser's own
        // words - "the signature is invalid" - do not say. This is the state a
        // session reaches when the block it cached has been overwritten, which
        // is a thing firmware does to its own RAM.
        let control = self.core_session.rtt_channels(address).map_err(|error| {
            SessionError::from(ProberError::RttUnavailable {
                reason: format!("{error} (at {address:#010x}, where it was found)"),
            })
        })?;
        let convert = |c: &probex_core::RttChannel| probex_proto::RttChannelInfo {
            index: c.index,
            name: c.name.clone(),
            capacity: c.capacity,
            write_offset: c.write_offset,
            read_offset: c.read_offset,
            flags: c.flags,
        };
        Ok(Some(probex_proto::RttChannels {
            control_block: address,
            extent: self.rtt_state().control_block_len,
            up: control.up.iter().map(convert).collect(),
            down: control.down.iter().map(convert).collect(),
        }))
    }

    /// Handle read RTT command (no lease required - observation operation)
    pub(super) fn handle_read_rtt(
        &mut self,
        channel: u8,
        control_addr: Option<u32>,
        limit: Option<u32>,
    ) -> Result<Vec<u8>, SessionError> {
        // NO lease check (RTT is observation operation)

        // Validate channel
        if channel > 15 {
            return Err(SessionError::InvalidRttChannel(channel));
        }
        // Same reason as the scan: the block is in the command hart's RAM.
        self.use_command_hart()?;

        // **No control block is an error, not an empty read.** This used to
        // answer `Ok(vec![])`, which is byte-for-byte what a target that is
        // simply not printing answers - so a page could not tell "this target
        // has no RTT" from "this target is quiet", and sat on the first one
        // believing it had the second. The endpoint treats a failed read as the
        // end of the stream, so this closes the channel and says why.
        let control_block_addr = match control_addr {
            Some(address) => Some(address),
            None => self.discover_rtt()?,
        };
        let Some(control_block_addr) = control_block_addr else {
            let windows: Vec<String> = Self::RTT_DEFAULT_SCAN_WINDOWS
                .iter()
                .map(|(start, length)| format!("{start:#010x}+{length:#x}"))
                .collect();
            return Err(SessionError::from(ProberError::RttUnavailable {
                reason: format!(
                    "no SEGGER RTT control block in {}: the target does not publish one \
                     there, or it publishes one somewhere this session has not looked",
                    windows.join(" or ")
                ),
            }));
        };

        match limit {
            Some(max_bytes) => {
                self.core_session
                    .rtt_read_up_limited(control_block_addr, channel, max_bytes)
            }
            None => self.core_session.rtt_read_up(control_block_addr, channel),
        }
        .map_err(SessionError::from)
    }
}
