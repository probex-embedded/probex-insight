// SPDX-License-Identifier: BSD-3-Clause
//! Halted Armv8-M context. All transports execute the same read-only plan.
//! Samples are positional so a second observation never reuses the first.
use crate::thumb_step::{Core, V8Profile};
use serde::{Deserialize, Serialize};
#[derive(Clone, Copy, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArmUnwindContext {
    pub armv8m: bool,
    pub trust_zone: bool,
}

pub fn arm_exception_kind(lr: u32, context: ArmUnwindContext) -> Option<(bool, u32)> {
    if context.armv8m {
        if lr & 0xffff_ff82 != 0xffff_ff80
            || lr & 0xc == 4
            || lr & 0x21 == 0
            || (lr & 0x20 == 0 && (!context.trust_zone || lr & 0x40 == 0))
        {
            return None;
        }
        let additional = if context.trust_zone && lr & 0x40 != 0 && lr & 0x21 != 0x21 {
            0x28
        } else {
            0
        };
        Some((lr & (1 << 4) == 0, additional))
    } else {
        match lr {
            0xffff_fff1 | 0xffff_fff9 | 0xffff_fffd => Some((false, 0)),
            0xffff_ffe1 | 0xffff_ffe9 | 0xffff_ffed => Some((true, 0)),
            _ => None,
        }
    }
}

pub type Window = [u32; 3]; // logical start, byte length, physical start

#[derive(Deserialize, Default)]
pub struct Input {
    pub samples: Vec<Option<u32>>,
    pub flash: Vec<Window>,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub reads: Vec<u32>,
    status: &'static str,
    domain: Option<&'static str>,
    bank: Option<&'static str>,
    special_s: Option<u32>,
    special_ns: Option<u32>,
    stack: Option<&'static str>,
    pub sp: Option<u32>,
    limit: Option<u32>,
    pc: Option<u32>,
    lr: Option<u32>,
    xpsr: Option<u32>,
    live_sp: Option<u32>,
    physical_pc: Option<u32>,
    mve: Option<u32>,
    loop_enabled: Option<bool>,
    register_context: bool,
    auth: Option<u32>,
    dscsr: Option<u32>,
    aircr: Option<u32>,
    secure_block: Option<[Option<u32>; 7]>,
    mem_ap: Option<&'static str>,
    sau_pc: Option<&'static str>,
    attribution: Option<&'static str>,
    stack_view_matches: bool,
    vpr: Option<u32>,
    ltp_size: Option<u32>,
    vector_state: Option<&'static str>,
    loop_state: Option<&'static str>,
    bti_pending: Option<bool>,
    it_ici_eci: Option<u8>,
    pac_bti_control: Option<u8>,
    hardware_reason: Option<&'static str>,
}

fn physical(windows: &[Window], pc: u32) -> Result<Option<u32>, ()> {
    let mut mapping = None;
    for &[start, len, base] in windows {
        if len == 0 || start.max(base).checked_add(len - 1).is_none() {
            return Err(());
        }
        if let Some(offset) = pc.checked_sub(start).filter(|&o| o < len) {
            let address = base + offset;
            if mapping.replace(address).is_some_and(|old| old != address) {
                return Err(());
            }
        }
    }
    Ok(mapping)
}

// A dedicated read batch, never memory addresses. Use AP IDR to decode
// CSW, not DSCSR.CDS (execution) or CSW.SPIDEN (authorization).
pub const AP_PAIR: [u32; 2] = [0x100, 0x104];
const MVFR1: u32 = 0xe000_ef44;
const FPCCR: u32 = 0xe000_ef34;
const VPR: u32 = 0x24;
const FPSCR: u32 = 0x21;
const CCR: u32 = 0xe000_ed14;

fn ap_view([idr, csw]: [Option<u32>; 2]) -> Option<&'static str> {
    let (idr, csw) = (idr?, csw?);
    if (idr >> 13) & 15 != 8 || csw & 0xc0 != 0x40 {
        return None;
    }
    let ns = match idr & 15 {
        1 | 5 | 8 => 1 << 30,
        4 | 6 | 7 => 1 << 29,
        _ => return None,
    };
    if csw & ns != 0 {
        Some("non-secure")
    } else if csw & (1 << 23) != 0 {
        Some("secure")
    } else {
        None
    }
}

// A DAP read is not a processor TT instruction. Never change SAU_RNR:
// only a disabled SAU or a complete, single-region table is conclusive
// about the SAU contribution. The implementation-defined IDAU can still
// tighten it. Use the logical address, never a normalized Flash offset.
fn sau_pc([ctrl, ty, rnr, base, limit]: [Option<u32>; 5], pc: u32) -> Option<&'static str> {
    let ctrl = ctrl?;
    if ctrl & !3 != 0 {
        return None;
    }
    if ctrl & 1 == 0 {
        return Some(if ctrl & 2 == 0 {
            "secure"
        } else {
            "non-secure"
        });
    }
    if ty? != 1 || rnr? != 0 {
        return None;
    }
    let (base, limit) = (base?, limit?);
    if base & 31 != 0 || limit & 0x1c != 0 {
        return None;
    }
    if limit & 1 == 0 || pc < base || pc > (limit | 31) {
        return Some("secure");
    }
    Some(if limit & 2 != 0 { "nsc" } else { "non-secure" })
}

const DHCSR: u32 = 0xe000_edf0;
const DSCSR: u32 = 0xe000_ee08;
const AUTH: u32 = 0xe000_efb8;

impl Input {
    pub fn plan(&self) -> Report {
        let mut report = Report::default();
        report.status = self.collect(&mut report);
        if report.status == "ok" {
            return report;
        }
        // Unstable evidence must not escape via the GDB diagnostic either.
        Report {
            status: report.status,
            reads: report.reads,
            ..Report::default()
        }
    }

    fn collect(&self, r: &mut Report) -> &'static str {
        let mut samples = self.samples.iter();
        // DCRSR selectors are below 64. AP_PAIR is dispatched separately.
        // The remaining reads are PPB words.
        macro_rules! read {
            ($($reg:expr),+) => {{
                let batch = [$($reg),+];
                if samples.len() < batch.len() {
                    if samples.len() != 0 {
                        return "incomplete-batch";
                    }
                    r.reads.extend(batch);
                    return "reading";
                }
                batch.map(|_| samples.next().copied().flatten())
            }};
        }
        let [Some(dhcsr), Some(cpuid)] = read!(DHCSR, 0xe000_ed00) else {
            return "unavailable";
        };
        if dhcsr & 0x020e_0001 != 0x20001 {
            return "unstable-halt";
        }
        let Some(profile) = (Core { cpuid, pfr1: None }).v8_profile() else {
            return "unknown-core";
        };
        let baseline = profile == V8Profile::Baseline;
        let v81 = profile == V8Profile::V81;
        let pfr1 = if baseline {
            None
        } else {
            read!(0xe000_ed44)[0]
        };
        let security = match pfr1 {
            Some(0x200) if dhcsr & (1 << 20) == 0 => false,
            Some(0x200) => return "security-conflict",
            Some(0x210 | 0x230) => true,
            None if baseline && dhcsr & (1 << 20) != 0 => true,
            _ => return "unknown-security",
        };
        let (secure, auth, dscsr) = if security {
            let [Some(auth), Some(ds)] = read!(AUTH, DSCSR) else {
                return "unknown-domain";
            };
            r.auth = Some(auth);
            r.dscsr = Some(ds);
            let secure = ds & (1 << 16) != 0;
            let bank = if ds & 1 == 0 { secure } else { ds & 2 != 0 };
            r.bank = Some(if bank { "secure" } else { "non-secure" });
            if bank != secure {
                return "bank-conflict";
            }
            (secure, auth, ds)
        } else {
            (false, 0, 0)
        };
        r.domain = Some(if !security {
            "single"
        } else if secure {
            "secure"
        } else {
            "non-secure"
        });
        let allowed = |s: bool| {
            !security
                || if s {
                    auth & 0x30 == 0x30 && dhcsr & (1 << 20) != 0
                } else {
                    auth & 3 == 3
                }
        };
        if !allowed(secure) {
            return "debug-denied";
        }
        let ap = if security {
            let pair = read!(AP_PAIR[0], AP_PAIR[1]);
            r.mem_ap = ap_view(pair);
            Some(pair)
        } else {
            None
        };
        let [Some(live), Some(lr), Some(pc), Some(psr), Some(control), ccr] =
            read!(13, 14, 15, 16, 20, CCR)
        else {
            return "missing-registers";
        };
        r.live_sp = Some(live);
        r.pc = Some(pc);
        r.lr = Some(lr);
        r.xpsr = Some(psr);
        if v81 {
            // ECI and ICI overlap. Preserve the split xPSR field without
            // interpreting an interrupted instruction via a debug fetch.
            r.it_ici_eci = Some((((psr >> 8) & 0xfc) | ((psr >> 25) & 3)) as u8);
            r.bti_pending = Some(psr & (1 << 21) != 0);
            if dhcsr & (3 << 21) == 0 {
                r.pac_bti_control = Some((control >> 28) as u8);
            }
        }
        let Ok(mapped) = physical(&self.flash, pc) else {
            return "ambiguous-flash";
        };
        r.physical_pc = mapped;
        r.loop_enabled = ccr.map(|v| v & (1 << 19) != 0);
        r.attribution = Some(if security { "idau-unknown" } else { "single" });
        // Banked and Secure-only SCS registers must come from a compatible view.
        let secure_view = security && allowed(true) && r.mem_ap == Some("secure");
        let view_matches = !security || r.mem_ap == r.domain;
        if security && view_matches {
            r.aircr = read!(0xe000_ed0c)[0];
        }
        // These optional packed registers are absent on legacy probes.
        // Only inspect authorized banks and retain the final domain checks.
        if security && view_matches {
            if secure_view {
                r.special_s = read!(0x22)[0];
            }
            if allowed(false) {
                r.special_ns = read!(0x23)[0];
            }
        }
        let sau = if secure_view {
            let words = read!(
                0xe000_edd0,
                0xe000_edd4,
                0xe000_edd8,
                0xe000_eddc,
                0xe000_ede0
            );
            let [sfsr, sfar] = read!(0xe000_ede4, 0xe000_ede8);
            r.secure_block = Some([words[0], words[1], words[2], words[3], words[4], sfsr, sfar]);
            r.sau_pc = sau_pc(words, pc);
            Some(words)
        } else {
            None
        };
        if !view_matches {
            r.loop_enabled = None;
        }
        r.loop_state = Some(match r.loop_enabled {
            Some(false) => "disabled",
            Some(true) => "hidden-branch-state",
            None => "unknown",
        });
        // DHCSR.S_FPD means the FP file reads as zero. Never infer an
        // inactive predicate from that zero, an unowned or a lazy context.
        let mut vector = None;
        let mut fp = None;
        let mvfr = if v81 && view_matches {
            let raw = read!(MVFR1)[0];
            r.mve = raw.map(|v| (v >> 8) & 15).filter(|&v| v <= 2);
            r.vector_state = Some(match r.mve {
                Some(0) => "absent",
                None => "unknown",
                _ if dhcsr & (7 << 21) != 0 => "debug-restricted",
                _ if control & (4 << 24) == 0 => "inactive-context",
                _ if security && !secure_view => "unverified-owner",
                _ => {
                    fp = read!(FPCCR)[0];
                    match fp {
                        None => "unknown",
                        Some(v) if v & 1 != 0 => "lazy-context",
                        Some(v) if security && (v & 4 != 0) != secure => "unverified-owner",
                        Some(_) => {
                            let pair = read!(VPR, FPSCR);
                            vector = Some(pair);
                            match pair {
                                [Some(vpr), Some(fpscr)]
                                    if vpr >> 24 == 0 && (fpscr >> 16) & 7 <= 4 =>
                                {
                                    r.vpr = Some(vpr);
                                    r.ltp_size = Some((fpscr >> 16) & 7);
                                    if vpr >> 16 != 0 {
                                        "vpt"
                                    } else {
                                        "no-vpt"
                                    }
                                }
                                _ => "unknown",
                            }
                        }
                    }
                }
            });
            Some(raw)
        } else {
            None
        };
        let core = Core { cpuid, pfr1 };
        r.hardware_reason = match ccr {
            Some(value) => core.fetch_barrier(dhcsr, value),
            None => Some("missing-ccr"),
        };
        if psr & (1 << 24) == 0 {
            return "invalid-state";
        }
        if matches!(lr, 0xfeff_fffe | 0xfeff_ffff | 0xfefe_fefd | 0xfefe_fffd) {
            return "fnc-return";
        }
        let handler = psr & 511 != 0;
        let exception = lr >> 24 == 0xff;
        let mut cfsr = None;
        let (stack_secure, process) = if exception {
            let ctx = ArmUnwindContext {
                armv8m: true,
                trust_zone: security,
            };
            if !handler
                || arm_exception_kind(lr, ctx).is_none()
                || (security && (lr & 1 != 0) != secure)
                || (baseline && lr & 16 == 0)
            {
                return "invalid-exc-return";
            }
            // Reject a failed stacking operation even outside the fault panel.
            if view_matches && !baseline {
                cfsr = read!(0xe000_ed28)[0];
                if !matches!(cfsr,Some(v) if v & 0x103838==0) {
                    return "stacking-fault";
                }
            }
            if secure_view && !matches!(r.secure_block.and_then(|b| b[5]), Some(v) if v & 0xa0 == 0)
            {
                return "stacking-fault";
            }
            (security && lr & 64 != 0, lr & 4 != 0)
        } else {
            (secure, !handler && control & (2 << 24) != 0)
        };
        if !allowed(stack_secure) {
            return "stack-denied";
        }
        r.stack = Some(match (security, stack_secure, process) {
            (false, _, false) => "MSP",
            (false, _, true) => "PSP",
            (true, true, false) => "MSP_S",
            (true, true, true) => "PSP_S",
            (true, false, false) => "MSP_NS",
            (true, false, true) => "PSP_NS",
        });
        let sel = if !security {
            17
        } else if stack_secure {
            26
        } else {
            24
        };
        let index = u32::from(process);
        let limit_sel = (if stack_secure { 28 } else { 30 }) + index;
        let sp = if baseline && !stack_secure {
            read!(sel + index)[0]
        } else {
            let [sp, Some(limit)] = read!(sel + index, limit_sel) else {
                return "unknown-limit";
            };
            r.limit = Some(limit);
            if limit & 7 != 0 || sp.is_some_and(|v| v < limit) {
                return "stack-limit";
            }
            sp
        };
        let Some(sp) = sp else { return "unknown-stack" };
        if sp == 0 || sp & 3 != 0 || (!exception && sp != live) {
            return "invalid-stack";
        }
        if read!(0xe000_ed00)[0] != Some(cpuid) || (!baseline && read!(0xe000_ed44)[0] != pfr1) {
            return "core-changed";
        }
        if read!(CCR)[0] != ccr || (mvfr.is_some() && Some(read!(MVFR1)[0]) != mvfr) {
            return "features-changed";
        }
        if fp.is_some() && read!(FPCCR)[0] != fp {
            return "fp-context-changed";
        }
        if vector.is_some() && Some(read!(VPR, FPSCR)) != vector {
            return "predicate-changed";
        }
        if sau.is_some()
            && Some(read!(
                0xe000_edd0,
                0xe000_edd4,
                0xe000_edd8,
                0xe000_eddc,
                0xe000_ede0
            )) != sau
        {
            return "sau-changed";
        }
        if let Some(block) = r.secure_block {
            if read!(0xe000_ede4, 0xe000_ede8) != [block[5], block[6]] {
                return "fault-changed";
            }
        }
        if cfsr.is_some() && read!(0xe000_ed28)[0] != cfsr {
            return "fault-changed";
        }
        if security && view_matches && read!(0xe000_ed0c)[0] != r.aircr {
            return "aircr-changed";
        }
        if security && read!(AUTH, DSCSR) != [Some(auth), Some(dscsr)] {
            return "domain-changed";
        }
        // The interrupted PSP can change independently of a handler's live MSP.
        let stable = if r.limit.is_some() {
            read!(sel + index, limit_sel) == [Some(sp), r.limit]
        } else {
            read!(sel + index) == [Some(sp)]
        };
        if !stable {
            return "stack-changed";
        }
        // S_RETIRE_ST is cleared by the initial read. A new set bit is evidence
        // of execution even if all visible registers returned to their old values.
        if read!(13, 14, 15, 16, 20, DHCSR)
            != [
                Some(live),
                Some(lr),
                Some(pc),
                Some(psr),
                Some(control),
                Some(dhcsr & !(1 << 24)),
            ]
        {
            return "halt-changed";
        }
        // Observe the AP after the final PPB/core access, since even a
        // successful memory transfer can reconfigure CSW.
        if ap.is_some() && Some(read!(AP_PAIR[0], AP_PAIR[1])) != ap {
            return "ap-changed";
        }
        if samples.len() != 0 {
            return "unexpected-samples";
        }
        if r.bti_pending == Some(true) {
            r.hardware_reason = Some("bti-landing-pad");
        } else if r.it_ici_eci.is_some_and(|bits| bits != 0) {
            r.hardware_reason = Some("it-ici-eci");
        }
        r.register_context = ccr.is_some_and(|v| core.register_context(psr, dhcsr, v));
        if !r.register_context && r.hardware_reason.is_none() {
            r.hardware_reason = Some("execution-state");
        }
        r.stack_view_matches = view_matches
            && (!security || r.mem_ap == Some(if stack_secure { "secure" } else { "non-secure" }));
        r.sp = Some(sp);
        "ok"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(changes: &[(u32, Option<u32>)]) -> (Report, Vec<u32>) {
        let mut input = Input {
            samples: vec![],
            flash: vec![[0xc000000, 0x1000, 0x8000000]],
        };
        let mut reads = Vec::new();
        loop {
            let report = input.plan();
            if report.reads.is_empty() {
                return (report, reads);
            }
            for reg in report.reads {
                reads.push(reg);
                assert!(reads.len() <= 64);
                let value = changes
                    .iter()
                    .find(|(key, _)| *key == reg)
                    .map(|(_, v)| *v)
                    .unwrap_or_else(|| {
                        Some(match reg {
                            0x100 => 0x24770011,
                            0x104 => 0x00800042,
                            0xe000_edd0..=0xe000_ede0 | 0xe000_ed0c | 0xe000_ede8 => 0,
                            DHCSR => 0x130001,
                            0xe000_ed00 => 0x410f_d211,
                            0xe000_ed44 => 0x210,
                            DSCSR => 1 << 16,
                            AUTH => 0x33,
                            13 | 17 | 18 | 24..=27 => 0x20001000,
                            14 => 0xffffffbd,
                            15 => 0xc000100,
                            16 => 0x1000003,
                            28..=31 => 0x20000000,
                            20 | 0x22 | 0x23 | 0xe000_ed14 | 0xe000_ef44 | 0xe000_ed28
                            | 0xe000_ede4 => 0,
                            _ => panic!("unexpected read {reg:x}"),
                        })
                    });
                input.samples.push(value);
            }
        }
    }

    #[test]
    fn authorized_masks_are_optional() {
        let (report, _) = sample(&[(0x22, Some(0x01000001)), (0x23, None)]);
        assert_eq!(report.special_s, Some(0x01000001));
        assert_eq!(report.special_ns, None);
        let (_, reads) = sample(&[(AUTH, Some(0x30))]);
        assert!(!reads.contains(&0x23));
    }

    #[test]
    fn exception_selects_interrupted_stack_not_handler_domain() {
        let (r, reads) = sample(&[]);
        assert_eq!(r.status, "ok");
        assert_eq!(r.domain, Some("secure"));
        assert_eq!(r.stack, Some("PSP_NS"));
        assert_eq!(r.physical_pc, Some(0x8000100));
        assert!(reads.windows(2).any(|w| w == [25, 31]));
        assert!(!r.register_context);
        let (r, reads) = sample(&[(DSCSR, Some(0)), (14, Some(0xfffffffc))]);
        assert_eq!(r.stack, Some("PSP_S"));
        assert!(reads.windows(2).any(|w| w == [27, 29]));
        let (r, reads) = sample(&[(0xe000_ed00, Some(0x410cd200))]);
        assert_eq!(r.status, "ok");
        assert!(!reads.contains(&31) && !reads.contains(&0xe000_ed44));
        assert_eq!(r.limit, None);
    }

    #[test]
    fn invalid_evidence_never_yields_a_stack() {
        for (reg, value, status) in [
            (AUTH, Some(3), "debug-denied"),
            (AUTH, Some(0x30), "stack-denied"),
            (DSCSR, None, "unknown-domain"),
            (DSCSR, Some(0x10001), "bank-conflict"),
            (0xe000_ed44, Some(0), "unknown-security"),
            (DHCSR, Some(0x30001), "debug-denied"),
            (14, Some(0xfffffffc), "invalid-exc-return"),
            (14, Some(0xffffffdc), "invalid-exc-return"),
            (14, Some(0xfeffffff), "fnc-return"),
            (14, Some(0xfefffffe), "fnc-return"),
            (0xe000_ed44, Some(0x200), "security-conflict"),
            (0xe000_ed28, Some(1 << 20), "stacking-fault"),
            (0xe000_ede4, Some(1 << 7), "stacking-fault"),
            (31, None, "unknown-limit"),
            (31, Some(0x20001008), "stack-limit"),
            (25, Some(0), "stack-limit"),
            (DHCSR, Some(0x2130001), "unstable-halt"),
        ] {
            let (r, reads) = sample(&[(reg, value)]);
            assert_eq!((r.sp, r.status), (None, status), "{reg:x}");
            if status.ends_with("denied") {
                assert!(!reads.iter().any(|v| (24..32).contains(v)));
            }
        }
    }

    #[test]
    fn v81_loop_and_vector_capabilities_do_not_prove_execution_state() {
        for cpuid in [
            0x410fd220, 0x410fd230, 0x630fd240, 0x630fd250, 0x410fd210, 0x410fd310,
        ] {
            let v81 = !matches!(cpuid, 0x410fd210 | 0x410fd310);
            for lob in [0, 1 << 19] {
                let (r, reads) = sample(&[
                    (0xe000_ed00, Some(cpuid)),
                    (0xe000_ed44, Some(0x200)),
                    (DHCSR, Some(0x30001)),
                    (14, Some(0x801)),
                    (16, Some(1 << 24)),
                    (20, Some(2 << 24)),
                    (0xe000_ef44, Some(0x200)),
                    (0xe000_ed14, Some(lob)),
                ]);
                assert_eq!(r.status, "ok");
                assert_eq!(r.stack, Some("PSP"));
                assert!(reads.windows(2).any(|w| w == [18, 31]));
                assert_eq!(r.mve, v81.then_some(2));
                assert_eq!(r.loop_enabled, Some(lob != 0));
                assert_eq!(r.register_context, !v81 && lob == 0);
            }
        }
    }

    #[test]
    fn ap_type_and_transaction_attribute_are_independent_of_debug_authorization() {
        for typ in [1, 5, 8, 4, 6, 7] {
            let idr = Some(0x24770010 | typ);
            let ns = if matches!(typ, 1 | 5 | 8) {
                1 << 30
            } else {
                1 << 29
            };
            assert_eq!(ap_view([idr, Some(0x00800042 | ns)]), Some("non-secure"));
            assert_eq!(
                ap_view([idr, Some(0x00800042 | (ns ^ 0x60000000))]),
                Some("secure")
            );
            assert_eq!(ap_view([idr, Some(0x42)]), None);
            assert_eq!(ap_view([idr, Some(0x008000c2)]), None);
        }
        for idr in [None, Some(0), Some(0x24770012)] {
            let (r, reads) = sample(&[(AP_PAIR[0], idr)]);
            assert_eq!(r.mem_ap, None);
            assert!(!r.stack_view_matches && !r.register_context);
            assert!(!reads.contains(&0xe000_edd0));
        }
    }

    #[test]
    fn sau_attribution_never_authorizes_a_fetch_or_translates_pc() {
        for (ctrl, ty, limit, expected) in [
            (0, 8, 0, Some("secure")),
            (2, 8, 0, Some("non-secure")),
            (1, 1, 0xc000103, Some("nsc")),
            (1, 1, 0xc000101, Some("non-secure")),
            (1, 1, 0xc0000e1, Some("secure")),
            (1, 8, 0xc000101, None),
        ] {
            let (r, _) = sample(&[
                (0xe000_edd0, Some(ctrl)),
                (0xe000_edd4, Some(ty)),
                (0xe000_eddc, Some(0xc000000)),
                (0xe000_ede0, Some(limit)),
            ]);
            assert_eq!(r.sau_pc, expected);
            assert_eq!(r.attribution, Some("idau-unknown"));
            assert_eq!(r.physical_pc, Some(0x8000100));
            assert!(!r.register_context && !r.stack_view_matches);
        }
    }

    #[test]
    fn vector_predicate_requires_authorized_live_fp_context() {
        for (flags, fp, vector, expected) in [
            (0, 4, Some(0x00a5_1234), "vpt"),
            (0, 4, Some(0xffff), "no-vpt"),
            (0, 4, None, "unknown"),
            (0, 4, Some(0xff00_0000), "unknown"),
            (0, 5, None, "lazy-context"),
            (0, 0, None, "unverified-owner"),
            (1 << 23, 4, None, "debug-restricted"),
        ] {
            let (r, reads) = sample(&[
                (0xe000_ed00, Some(0x410fd220)),
                (DHCSR, Some(0x130001 | flags)),
                (20, Some(4 << 24)),
                (MVFR1, Some(0x200)),
                (CCR, Some(1 << 19)),
                (FPCCR, Some(fp)),
                (VPR, vector),
                (FPSCR, Some(2 << 16)),
            ]);
            assert_eq!(r.status, "ok");
            assert_eq!(r.vector_state, Some(expected));
            assert_eq!(r.loop_state, Some("hidden-branch-state"));
            assert!(!r.register_context);
            if matches!(expected, "vpt" | "no-vpt") {
                assert_eq!(r.vpr, vector);
                assert_eq!(r.ltp_size, Some(2));
            } else {
                assert_eq!(r.vpr, None);
                if expected != "unknown" {
                    assert!(!reads.contains(&VPR));
                }
            }
        }
    }

    #[test]
    fn alias_needs_unambiguous_non_wrapping_mapping() {
        let windows = [[0x8000, 256, 0], [0xc000, 256, 0]];
        assert_eq!(physical(&windows, 0x80fe), physical(&windows, 0xc0fe));
        assert_eq!(physical(&windows, 0xc100), Ok(None));
        assert!(physical(&[[0, 16, 0], [0, 16, 1]], 2).is_err());
        assert!(physical(&[[0, 16, u32::MAX]], 2).is_err());
    }
}
