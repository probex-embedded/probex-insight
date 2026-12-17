// SPDX-License-Identifier: BSD-3-Clause

//! Why a stop happened, and which breakpoint it belongs to.
//!
//! Split out of the engine's `mod.rs` once that file passed the length limit,
//! and it is a real seam: both answers are *readings of evidence* - `dcsr` for
//! the reason, the patch table and target trigger hit fields for attribution.
//! Reading this evidence never halts a running hart or executes instructions.
//!
//! A child module of `engine`, so it can reach the engine's session and
//! `stop_event` can call it.

use super::*;

pub(super) fn stop_reason(dcsr: Option<u32>) -> StopReason {
    /// Where `cause` sits in `dcsr`.
    ///
    /// **`dcsr[8:6]`, and reading the wrong bits was a defect with no symptom
    /// for as long as it existed.** This function used `value & 0x7`, which is
    /// `dcsr[2:0]` - `step` and `prv`, the privilege mode. Measured on this
    /// fixture, three different events gave three different `dcsr` values that
    /// all masked to **3**:
    ///
    /// | event | `dcsr` | `& 0x7` | `(dcsr >> 6) & 7` |
    /// |---|---|---|---|
    /// | attach halt | `0x40009703` | 3 | 4 |
    /// | `ebreak` hit | `0x40009643` | 3 | 1 |
    /// | single step | `0x40009703` | 3 | 4 |
    ///
    /// So every cause fell to the `_` arm and **every stop this daemon ever
    /// published was `HaltRequest`** - a claim that the debugger had asked for
    /// it. The reason it had no visible symptom is §6.2: `HaltRequest` is one of
    /// the reasons that may carry no annotation, so the wrong reason and the
    /// right one for a software breakpoint look the same from GDB's side until
    /// G5 asks for the annotation by name.
    const CAUSE_SHIFT: u32 = 6;
    const CAUSE_MASK: u32 = 0x7;

    match dcsr.map(|value| (value >> CAUSE_SHIFT) & CAUSE_MASK) {
        Some(1) => StopReason::EBreak,
        Some(2) => StopReason::TriggerHit,
        // 3 is a halt request, which is what the daemon issues.
        Some(3) => StopReason::HaltRequest,
        Some(4) => StopReason::SingleStep,
        // **Not `HaltRequest`.** `CONTRACTS.md` §3.1 lists four causes and a
        // self-reset; 0 ("none"), the reserved values, and a `dcsr` that could
        // not be read are none of them, and folding them into a listed cause
        // asserts something the daemon did not observe. `NotRecorded` says what
        // is true, and it is a cause a caller can act on: stop inferring, go
        // and look.
        _ => StopReason::NotRecorded,
    }
}

impl SessionEngine {
    /// Which breakpoint the stop belongs to, when the answer is knowable.
    ///
    /// **This was `Attribution::Unavailable`, unconditionally, with a comment
    /// saying the trigger table "is not scanned yet".** The consequence is not that
    /// attribution was missing - it is that `stopmap` returns early on
    /// `Unavailable` (§6.2: "not known" must not become a guess), so **no stop was
    /// ever annotated**, while `qSupported` advertised `swbreak+` and `hwbreak+` -
    /// which is exactly what makes GDB pay attention to an annotation that never
    /// came.
    ///
    /// The two rules this follows are §3.1's and §3.2's, and both are about *not*
    /// guessing:
    ///
    /// * **`EBreak` needs secondary evidence** (cause 1 only says "an `ebreak`
    ///   instruction"; a `panic!` handler is made of them). The evidence is the
    ///   patch table: the daemon wrote these bytes, so a stopped PC that matches one
    ///   of them and only one is attributed. A software patch is in no trigger slot,
    ///   which is why `slot` is `None` - see `Attribution::Attributed`.
    /// * **`TriggerHit` needs the table scanned** (cause 2 only says "some trigger
    ///   fired"). An owned slot's hit bit identifies its data or execution point.
    ///   Without hit evidence, execution points can be inferred from PC. A data
    ///   point additionally needs a decoded before-execution access and a complete
    ///   scan excluding competing triggers. Multiple candidates are ambiguous;
    ///   changed slot configuration is stolen.
    ///
    /// Anything else - a step, a halt the daemon asked for, a self-reset, a cause it
    /// could not read - is `Unavailable`, because those stops are not attributable
    /// to a breakpoint even when one sits at the same address.
    pub(super) fn attribution_for(&mut self, reason: StopReason, pc: Option<u64>) -> Attribution {
        if reason == StopReason::TriggerHit {
            return match self.core_session.trigger_stop_evidence(self.hart, pc) {
                Ok(report) => {
                    tracing::info!(
                        hart = self.hart, pc = ?pc,
                        attribution = ?report.attribution, triggers = ?report.triggers,
                        "trigger stop evidence"
                    );
                    report.attribution
                }
                Err(error) => {
                    tracing::warn!(hart = self.hart, pc = ?pc, %error,
                        "trigger stop evidence unavailable: scan failed");
                    Attribution::Unavailable
                }
            };
        }
        // The breakpoint table is keyed by the target's addresses, which are
        // 32-bit here; a stopped pc that does not fit is not one of them.
        let Some(pc) = pc.and_then(|value| u32::try_from(value).ok()) else {
            return Attribution::Unavailable;
        };
        if !matches!(reason, StopReason::EBreak | StopReason::TriggerHit) {
            return Attribution::Unavailable;
        }

        let points = self.core_session.list_breakpoints_with_slots();

        if reason == StopReason::EBreak {
            let mut patches: Vec<u32> = points
                .iter()
                .filter(|(addr, kind, _)| {
                    *addr == pc && *kind == probex_proto::BreakpointKind::Software
                })
                .map(|(addr, _, _)| *addr)
                .collect();
            patches.dedup();
            return match patches.len() {
                0 => Attribution::Unavailable,
                1 => Attribution::Attributed {
                    point: pc,
                    slot: None,
                },
                _ => Attribution::Ambiguous {
                    candidates: patches,
                },
            };
        }

        Attribution::Unavailable
    }
}
