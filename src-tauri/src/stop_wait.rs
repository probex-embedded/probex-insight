// SPDX-License-Identifier: BSD-3-Clause
//! One bounded firmware exchange per lease on the USB mutex.
use serde::Serialize;
use std::time::Duration;

const PERIOD: Duration = Duration::from_millis(2);
const CURSOR_BURST: Duration = Duration::from_millis(128);

#[derive(Clone, Default, Serialize)]
pub(super) struct Observation {
    rounds: u64,
    firmware_reads: u64,
    max_limit: u8,
    host_gap_us: u64,
    // Relative to the last RESUME acknowledgement. These bracket the
    // observation, not the time spent executing target instructions.
    running_lower_us: u64,
    halted_upper_us: Option<u64>,
}

pub(super) struct StopWait {
    temporary: bool,
    cursor: bool,
    limit: u8,
    pub stats: Observation,
}

impl StopWait {
    pub fn new(temporary: bool, cursor: bool) -> Self {
        Self {
            temporary,
            cursor,
            limit: 16,
            stats: Observation::default(),
        }
    }

    fn fast(&self, elapsed: Duration) -> bool {
        self.temporary || (self.cursor && elapsed < CURSOR_BURST)
    }

    pub fn limit(&self, elapsed: Duration) -> u8 {
        if self.fast(elapsed) {
            self.limit
        } else {
            1
        }
    }

    pub fn observed(&mut self, start: Duration, end: Duration, limit: u8, reads: u8, halted: bool) {
        self.stats.rounds += 1;
        self.stats.firmware_reads += u64::from(reads);
        self.stats.max_limit = self.stats.max_limit.max(limit);
        if halted {
            self.stats.halted_upper_us = Some(end.as_micros() as u64);
        } else {
            self.stats.running_lower_us = start.as_micros() as u64;
            // WAIT_HART_STOP takes a read count, not a duration. Increase only
            // on expiry, targeting roughly half the period inside firmware.
            let cost = end.saturating_sub(start);
            if cost < PERIOD / 2 && reads == limit {
                self.limit = (limit * 2).min(64);
            } else if cost > PERIOD {
                self.limit = (limit / 2).max(1);
            }
        }
    }

    pub fn gap(&mut self, delay: Duration) {
        self.stats.host_gap_us += delay.as_micros() as u64;
    }

    pub fn delay(&self, elapsed: Duration, cost: Duration) -> Duration {
        if self.fast(elapsed) {
            PERIOD.saturating_sub(cost)
        } else {
            Duration::from_millis(12)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn firmware_budget_is_bounded_and_charged_to_the_period() {
        let mut w = StopWait::new(true, false);
        let short = Duration::from_micros(400);
        for expected in [16, 32, 64, 64] {
            assert_eq!(w.limit(Duration::from_secs(1)), expected);
            w.observed(Duration::ZERO, short, expected, expected, false);
            assert_eq!(w.delay(short, short) + short, PERIOD);
        }
        for expected in [64, 32, 16, 8, 4, 2, 1, 1] {
            let long = PERIOD * 2;
            assert_eq!(w.limit(long), expected);
            w.observed(Duration::ZERO, long, expected, expected, false);
            assert_eq!(w.delay(long, long), Duration::ZERO);
        }
    }

    #[test]
    fn cursor_backs_off_and_idle_monitor_never_bursts() {
        for (cursor, first) in [(true, 16), (false, 1)] {
            let w = StopWait::new(false, cursor);
            assert_eq!(w.limit(Duration::ZERO), first);
            assert_eq!(w.limit(CURSOR_BURST), 1);
            assert_eq!(w.delay(CURSOR_BURST, PERIOD), Duration::from_millis(12));
        }
    }

    #[test]
    fn stop_bounds_include_the_last_running_exchange() {
        let mut w = StopWait::new(true, false);
        let us = Duration::from_micros;
        w.observed(us(10), us(420), 16, 16, false);
        assert_eq!(w.stats.halted_upper_us, None);
        w.gap(us(1600));
        w.observed(us(2020), us(2450), 32, 3, true);
        assert_eq!(w.stats.running_lower_us, 10);
        assert_eq!(w.stats.halted_upper_us, Some(2450));
        assert_eq!(w.stats.host_gap_us, 1600);
        assert_eq!(w.stats.firmware_reads, 19);
        assert_eq!(w.stats.rounds, 2);
    }
}
