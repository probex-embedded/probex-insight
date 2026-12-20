// Session engine regression tests.
use super::*;

/// **The cause is `dcsr[8:6]`, and the test that said otherwise was
/// written to match the bug.**
///
/// The version of this test that it replaces asserted "`dcsr.cause` is the
/// low three bits" and passed `0x4000_0001` for an `ebreak`. On a real hart
/// the low bits are `step` and `prv`, so that value never occurs: `prv` is 3
/// for machine mode, and every measured `dcsr` - a halt, an `ebreak` hit and
/// a single step - masked to **3**, hence `HaltRequest` for all of them.
/// A test whose inputs are invented cannot disagree with the code that reads
/// them, which is why this defect had no symptom for as long as it did.
#[test]
fn the_cause_is_bits_8_to_6_and_the_privilege_bits_do_not_decide_it() {
    // `(cause << 6) | prv`, which is what the hardware produces.
    for prv in 0..4u32 {
        assert_eq!(stop_reason(Some((1 << 6) | prv)), StopReason::EBreak);
        assert_eq!(stop_reason(Some((2 << 6) | prv)), StopReason::TriggerHit);
        assert_eq!(stop_reason(Some((3 << 6) | prv)), StopReason::HaltRequest);
        assert_eq!(stop_reason(Some((4 << 6) | prv)), StopReason::SingleStep);
    }

    // And the values actually measured on the fixture, so the test cannot
    // drift away from the hardware again.
    assert_eq!(
        stop_reason(Some(0x4000_9643)),
        StopReason::EBreak,
        "0x40009643 was read after a software breakpoint was hit"
    );
    assert_eq!(
        stop_reason(Some(0x4000_9703)),
        StopReason::SingleStep,
        "0x40009703 was read after a single step"
    );
    // Same privilege bits, different cause - which is the whole point.
    assert_eq!(stop_reason(Some(0x4000_9683)), StopReason::TriggerHit);
}

/// **A cause the contract does not name is not one of the causes it does.**
///
/// This test used to be called
/// `a_cause_with_no_contract_value_is_reported_as_a_halt_request` and
/// justified itself as "not inventing a cause". It invented one: a hart that
/// stopped for a reason nobody recorded is not a hart the debugger asked to
/// stop, and a debugger told otherwise blames its own last request and
/// stops looking at the target. `NotRecorded` is the honest member, and
/// `stopmap` treats it as "no annotation" by rule - which the exhaustive
/// match forced it to say when the member was added.
#[test]
fn a_cause_the_contract_does_not_name_is_reported_as_not_recorded() {
    assert_eq!(stop_reason(Some(0)), StopReason::NotRecorded);
    for reserved in [5u32, 6, 7] {
        assert_eq!(
            stop_reason(Some(reserved << 6)),
            StopReason::NotRecorded,
            "cause {reserved} is reserved and names nothing"
        );
    }
    // An unreadable `dcsr` is the same fact: the cause was not established.
    assert_eq!(stop_reason(None), StopReason::NotRecorded);
}
