// SPDX-License-Identifier: BSD-3-Clause
use probex_proto::{FlashPhase, FlashTimings};
use std::time::Duration;

/// Observe synchronous core boundaries before progress is coalesced for IPC.
/// Detailed execution phases never stop or reset the execution clock.
#[derive(Default)]
pub(super) struct FlashClock {
    execute: Option<Duration>,
    cleanup: Option<Duration>,
    done: Option<Duration>,
}

impl FlashClock {
    pub(super) fn observe(&mut self, phase: FlashPhase, elapsed: Duration) {
        match phase {
            FlashPhase::Execute if self.execute.is_none() && self.cleanup.is_none() => {
                self.execute = Some(elapsed);
            }
            FlashPhase::Cleanup if self.cleanup.is_none() => self.cleanup = Some(elapsed),
            FlashPhase::Done if self.done.is_none() => self.done = Some(elapsed),
            _ => {}
        }
    }

    pub(super) fn timings(&self) -> Option<FlashTimings> {
        let (execute, cleanup, done) = (self.execute?, self.cleanup?, self.done?);
        Some(FlashTimings {
            setup_ms: execute.as_secs_f64() * 1000.0,
            execute_ms: cleanup.checked_sub(execute)?.as_secs_f64() * 1000.0,
            cleanup_ms: done.checked_sub(cleanup)?.as_secs_f64() * 1000.0,
            total_ms: done.as_secs_f64() * 1000.0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn execution_continues_across_all_steps_until_cleanup() {
        let mut clock = FlashClock::default();
        for (phase, ms) in [
            (FlashPhase::LoaderSetup, 0),
            (FlashPhase::Execute, 92),
            (FlashPhase::Compare, 95),
            (FlashPhase::Erase, 100),
            (FlashPhase::Program, 180),
            (FlashPhase::Program, 250),
            (FlashPhase::Verify, 260),
            (FlashPhase::Cleanup, 280),
            (FlashPhase::Cleanup, 285),
            (FlashPhase::Done, 300),
        ] {
            clock.observe(phase, Duration::from_millis(ms));
        }
        let timings = clock.timings().unwrap();
        assert_eq!(timings.setup_ms, 92.0);
        assert_eq!(timings.execute_ms, 188.0);
        assert_eq!(timings.cleanup_ms, 20.0);
        assert_eq!(timings.total_ms, 300.0);
        assert_eq!(
            timings.total_ms,
            timings.setup_ms + timings.execute_ms + timings.cleanup_ms
        );
    }

    #[test]
    fn incomplete_or_out_of_order_runs_have_no_success_timings() {
        let mut clock = FlashClock::default();
        clock.observe(FlashPhase::Execute, Duration::from_millis(10));
        clock.observe(FlashPhase::Cleanup, Duration::from_millis(20));
        assert!(clock.timings().is_none(), "failed restoration has no Done");
        clock.observe(FlashPhase::Done, Duration::from_millis(19));
        assert!(clock.timings().is_none());
        let mut setup_failure = FlashClock::default();
        setup_failure.observe(FlashPhase::Cleanup, Duration::from_millis(10));
        setup_failure.observe(FlashPhase::Done, Duration::from_millis(20));
        assert!(setup_failure.timings().is_none());
    }
}
