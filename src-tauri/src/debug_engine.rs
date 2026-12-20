// SPDX-License-Identifier: BSD-3-Clause
//! One engine per USB handle. The transport serializes begin -> receipt, including
//! GDB and compatibility frames. No WebView callback can commit a transition.
use serde::Serialize;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Target {
    #[default]
    Uncertain,
    Running,
    Halted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    Configure,
    Release,
    Select,
    Status,
    Halt,
    Resume,
    Step,
    Reset,
    Wait,
    ResetTransaction,
    StepPast,
}

impl Control {
    pub fn decode(tunnel: u8, op: u8, body: &[u8]) -> Option<Self> {
        use Control::*;
        Some(match (tunnel, op) {
            (0, 0x21) => Configure,
            (0, 0x23) => Release,
            (1, 6) => Select,
            (1, 7) => Status,
            (1, 8) => Halt,
            (1, 9) => Resume,
            (1, 10) => Step,
            (1, 11) => Reset,
            (1, 12) => Wait,
            (1, 0x2c) => ResetTransaction,
            (1, 0x3a) if body.first() == Some(&6) => StepPast,
            _ => return None,
        })
    }

    pub fn advances(self) -> bool {
        matches!(self, Self::Step | Self::Resume | Self::StepPast)
    }

    pub fn passive(self) -> bool {
        matches!(self, Self::Status | Self::Wait)
    }

    pub fn halt(self) -> bool {
        matches!(self, Self::Halt)
    }
}

#[derive(Default, Serialize)]
pub struct DebugEngine {
    pub target: Target,
    pub revision: u64,
    pub monitor_epoch: u64,
    pub temporary: bool,
    hart: u32,
    #[serde(skip)]
    gdb: std::sync::Weak<()>,
    pub programming: bool,
}

fn flags(value: u8) -> Result<Target, String> {
    match value & 0x0f {
        1 => Ok(Target::Halted),
        2 => Ok(Target::Running),
        _ => Err("No unambiguous hart state".into()),
    }
}

impl DebugEngine {
    pub fn selected_hart(&self) -> u32 {
        self.hart
    }

    pub fn set_hart(&mut self, hart: u32) {
        self.hart = hart;
    }

    pub fn halted(&self) -> bool {
        self.target == Target::Halted
    }

    pub fn hart_zero_halted(&self) -> bool {
        self.hart == 0 && self.target == Target::Halted
    }

    pub fn gdb_active(&self) -> bool {
        self.gdb.strong_count() != 0
    }

    // A queued script must never inherit a newer TCP client's lease.
    pub(crate) fn owns_debug(&self, owner: Option<&std::sync::Weak<()>>) -> bool {
        match owner {
            Some(lease) => self.gdb_active() && self.gdb.ptr_eq(lease),
            None => !self.gdb_active(),
        }
    }

    pub fn claim_gdb(&mut self) -> Result<std::sync::Arc<()>, String> {
        if self.programming || self.temporary || self.gdb_active() {
            return Err("Debug session busy".into());
        }
        self.interrupt();
        let lease = std::sync::Arc::new(());
        self.gdb = std::sync::Arc::downgrade(&lease);
        Ok(lease)
    }

    pub fn program(&mut self, active: bool) -> Result<(), String> {
        if self.gdb_active() || self.temporary || self.programming == active {
            return Err("Debug session busy or invalid programming transition".into());
        }
        self.interrupt();
        self.programming = active;
        Ok(())
    }

    pub fn invalidate(&mut self) {
        if self.target != Target::Uncertain {
            self.target = Target::Uncertain;
            self.revision += 1;
        }
    }

    pub fn interrupt(&mut self) {
        self.monitor_epoch = self.monitor_epoch.wrapping_add(1);
    }

    pub fn admit_external(&mut self, op: Control) -> Result<(), String> {
        if !op.passive() {
            if self.temporary && !op.halt() {
                return Err("Temporary step active".into());
            }
            self.interrupt();
        }
        Ok(())
    }

    pub fn begin(&mut self, op: Control) -> Result<(), String> {
        if op.advances() && self.target != Target::Halted {
            return Err("Execution requires a confirmed halted target".into());
        }
        // On timeout, cancellation or malformed evidence the old stop is invalid.
        if !op.passive() {
            self.target = Target::Uncertain;
            self.revision += 1;
        }
        Ok(())
    }

    pub fn commit(&mut self, op: Control, request: &[u8], data: &[u8]) -> Result<(), String> {
        let prior = self.target;
        let observed = self.observe(op, request, data);
        self.target = observed.as_ref().copied().unwrap_or(Target::Uncertain);
        if op.passive() && prior != self.target {
            self.revision += 1;
        }
        observed.map(|_| ())
    }

    fn observe(&mut self, op: Control, request: &[u8], data: &[u8]) -> Result<Target, String> {
        use Control::*;
        Ok(match op {
            Configure | Release => {
                self.hart = 0;
                Target::Uncertain
            }
            Select if request.len() == 4 && data.len() == 9 && data[..4] == *request => {
                let state = flags(data[8])?;
                self.hart = u32::from_le_bytes(request.try_into().unwrap());
                state
            }
            Halt | Resume | Step | Reset | Status
                if data.len() == 9 && data[..4] == self.hart.to_le_bytes() =>
            {
                let state = flags(data[8])?;
                if matches!(op, Halt | Step) && state != Target::Halted {
                    return Err("Expected halted hart".into());
                }
                state
            }
            Wait if data.len() == 30
                && data[4..8] == self.hart.to_le_bytes()
                && data[0] <= 2
                && data[2] > 0
                && data[3] == 0
                && request.get(1).is_some_and(|limit| data[2] <= *limit) =>
            {
                // ProbeX core WaitHartStopResponse, RV32 payload without the wire header.
                match data[0] {
                    0 if data[1] == 4 && data[12] & 0x0d == 0 && data[2] == request[1] => {
                        Target::Running
                    }
                    1 if data[1] & 5 == 1 && data[13] <= 7 && data[12] & 15 == 1 => Target::Halted,
                    2 => return Err("Hart unavailable".into()),
                    _ => return Err("Contradictory stop evidence".into()),
                }
            }
            ResetTransaction if data.len() == 18 && request.len() >= 5 && data[4] <= 6 => {
                if request[1..5] == [0; 4] {
                    return Ok(Target::Uncertain);
                }
                if data[..4] != request[1..5] || data[5..8] != [0; 3] {
                    return Err("Invalid reset receipt".into());
                }
                if data[4] == 6 {
                    flags(data[8])?
                } else {
                    Target::Uncertain
                }
            }
            StepPast
                if request
                    .get(9)
                    .is_some_and(|slot| clean_step_past(data, *slot)) =>
            {
                Target::Halted
            }
            _ => return Err(format!("Invalid {op:?} receipt")),
        })
    }
}

pub fn reset_halt(previous: &[u8]) -> Result<(Vec<u8>, u32), String> {
    if previous.len() != 18 || !matches!(previous[4], 0 | 6) {
        return Err("Reset active or recovery required".into());
    }
    let id = u32::from_le_bytes(previous[..4].try_into().unwrap())
        .checked_add(1)
        .ok_or("Reset token exhausted")?;
    let mut body = vec![0; 17];
    body[1..5].copy_from_slice(&id.to_le_bytes());
    body[6] = 1;
    for (offset, ms) in [(7, 1u16), (11, 50), (13, 5000), (15, 2000)] {
        body[offset..offset + 2].copy_from_slice(&ms.to_le_bytes());
    }
    Ok((body, id))
}

pub fn clean_step_past(receipt: &[u8], slot: u8) -> bool {
    receipt.len() == 20
        && receipt[..2] == [0, 0]
        && receipt[2] & 0x2f == 1
        && receipt[3..8] == [2, slot, 1, 0, 0]
        && (u32::from_le_bytes(receipt[16..20].try_into().unwrap()) >> 6) & 7 == 4
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn execution_requires_evidence_after_failure() {
        let mut e = DebugEngine::default();
        for op in [Control::Step, Control::Resume, Control::StepPast] {
            assert!(e.begin(op).is_err());
        }
        let mut hart = [0; 9];
        hart[8] = 1;
        e.commit(Control::Status, &[], &hart).unwrap();
        e.begin(Control::Resume).unwrap();
        assert!(e.begin(Control::Step).is_err());
        hart[8] = 3;
        assert!(e.commit(Control::Resume, &[], &hart).is_err());
        assert_eq!(e.target, Target::Uncertain);
        hart[8] = 1;
        e.commit(Control::Halt, &[], &hart).unwrap();
        e.begin(Control::Step).unwrap();
        assert_eq!(e.target, Target::Uncertain);
    }

    #[test]
    fn switch_requires_matching_hart_and_new_execution_evidence() {
        let mut engine = DebugEngine::default();
        let select = Control::Select;
        let mut receipt = [0; 9];
        receipt[8] = 1;
        engine.commit(select, &[0; 4], &receipt).unwrap();
        assert!(engine.hart_zero_halted());
        assert!(engine.halted());
        let one = 1u32.to_le_bytes();
        engine.begin(select).unwrap();
        assert!(engine.commit(select, &one, &receipt).is_err());
        assert!(engine.begin(Control::Step).is_err());
        receipt[0] = 1;
        receipt[8] = 4;
        assert!(engine.commit(select, &one, &receipt).is_err());
        assert_eq!(engine.hart, 0);
        receipt[8] = 2;
        engine.commit(select, &one, &receipt).unwrap();
        assert_eq!(engine.target, Target::Running);
        assert!(engine.begin(Control::Step).is_err());
        receipt[8] = 1;
        engine.commit(Control::Halt, &[], &receipt).unwrap();
        assert!(!engine.hart_zero_halted());
        assert!(engine.halted());
        engine.begin(Control::Step).unwrap();
        receipt[0] = 0;
        assert!(engine.commit(Control::Step, &[], &receipt).is_err());
        assert_eq!(engine.target, Target::Uncertain);
    }

    #[test]
    fn wait_requires_consistent_evidence_for_the_selected_hart() {
        let mut e = DebugEngine::default();
        let mut w = [0; 30];
        w[2] = 1;
        w[1] = 4;
        let q = [4, 1, 0, 0, 0];
        e.commit(Control::Wait, &q, &w).unwrap();
        assert_eq!(e.target, Target::Running);
        w[0] = 1;
        w[1] = 1;
        w[12] = 1;
        e.commit(Control::Wait, &q, &w).unwrap();
        assert_eq!(e.target, Target::Halted);
        for (i, b) in [(4, 2), (12, 3), (1, 5), (13, 8), (2, 2), (0, 2)] {
            let mut bad = w;
            bad[i] = b;
            assert!(e.commit(Control::Wait, &q, &bad).is_err());
            assert_eq!(e.target, Target::Uncertain);
        }
    }

    #[test]
    fn programming_and_gdb_are_exclusive_even_on_socket_drop() {
        let mut e = DebugEngine::default();
        let tcp = e.claim_gdb().unwrap();
        let old = std::sync::Arc::downgrade(&tcp);
        assert!(e.owns_debug(Some(&old)));
        assert!(!e.owns_debug(None));
        assert!(e.program(true).is_err());
        assert!(e.claim_gdb().is_err());
        drop(tcp);
        e.program(true).unwrap();
        assert!(e.claim_gdb().is_err());
        assert!(e.program(true).is_err());
        e.program(false).unwrap();
        assert!(e.owns_debug(None));
        let _next = e.claim_gdb().unwrap();
        assert!(!e.owns_debug(Some(&old)));
    }

    #[test]
    fn reset_requires_matching_token_and_final_evidence() {
        let mut e = DebugEngine::default();
        let mut reply = [0; 18];
        let (request, id) = reset_halt(&reply).unwrap();
        assert_eq!(id, 1);
        assert!(e
            .commit(Control::ResetTransaction, &request, &reply)
            .is_err());
        reply[0] = 1;
        reply[4] = 3;
        e.commit(Control::ResetTransaction, &request, &reply)
            .unwrap();
        assert!(e.begin(Control::Resume).is_err());
        reply[4] = 6;
        reply[8] = 1;
        e.commit(Control::ResetTransaction, &request, &reply)
            .unwrap();
        assert_eq!(e.target, Target::Halted);
        reply[6] = 1;
        assert!(e
            .commit(Control::ResetTransaction, &request, &reply)
            .is_err());
        assert_eq!(e.target, Target::Uncertain);
    }

    #[test]
    fn temporary_lease_allows_pause_and_reads_only() {
        let mut e = DebugEngine {
            temporary: true,
            ..Default::default()
        };
        assert!(e.admit_external(Control::Resume).is_err());
        e.admit_external(Control::Wait).unwrap();
        assert_eq!(e.monitor_epoch, 0);
        e.admit_external(Control::Halt).unwrap();
        assert_eq!(e.monitor_epoch, 1);
    }
}

#[test]
fn unsupported_tunnels_have_no_run_control() {
    for op in 0..=255 {
        assert!(Control::decode(3, op, &[1]).is_none());
    }
}
