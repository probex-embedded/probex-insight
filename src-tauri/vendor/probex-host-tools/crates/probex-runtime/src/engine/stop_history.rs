// SPDX-License-Identifier: BSD-3-Clause
//! Stop identities belong to engine observations, never to polling clients.
use std::collections::HashMap;

use probex_proto::{ObservedStop, StopEvent};

pub(super) struct StopHistory {
    sequence: u64,
    revision: Option<u64>,
    stops: HashMap<u32, ObservedStop>,
    revisions: HashMap<u32, Option<u64>>,
}

impl Default for StopHistory {
    fn default() -> Self {
        Self {
            sequence: 0,
            revision: Some(0),
            stops: HashMap::new(),
            revisions: HashMap::new(),
        }
    }
}
impl StopHistory {
    pub fn revision(&self) -> Option<u64> {
        self.revision
    }
    pub fn track_harts(&mut self, harts: &[u32]) {
        for &hart in harts {
            self.revisions.entry(hart).or_insert(self.revision);
        }
    }
    pub fn revision_for(&self, hart: u32) -> Option<u64> {
        self.revision
            .and_then(|_| self.revisions.get(&hart).copied().unwrap_or(self.revision))
    }
    fn changed_hart(&mut self, hart: u32) {
        self.changed();
        self.revisions.insert(hart, self.revision);
    }
    fn changed(&mut self) {
        self.revision = self.revision.and_then(|n| n.checked_add(1));
    }

    pub fn record(&mut self, event: StopEvent) {
        self.changed_hart(event.hart);
        let Some(id) = self.sequence.checked_add(1) else {
            // Never wrap and reuse an identity. Observation remains available
            // on the event stream, but cannot claim a deduplicatable ID.
            self.clear();
            return;
        };
        self.sequence = id;
        self.stops.insert(event.hart, ObservedStop { id, event });
    }

    pub fn get(&self, hart: u32) -> Option<ObservedStop> {
        self.stops.get(&hart).cloned()
    }

    pub fn invalidate(&mut self, hart: u32) {
        self.changed_hart(hart);
        self.stops.remove(&hart);
    }

    pub fn clear(&mut self) {
        self.changed();
        for revision in self.revisions.values_mut() {
            *revision = self.revision;
        }
        // Resetting discovery must not reset the session's identity sequence.
        self.stops.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::{Attribution, StopReason};

    fn event(hart: u32) -> StopEvent {
        StopEvent {
            hart,
            reason: StopReason::TriggerHit,
            pc: Some(0x1000),
            attribution: Attribution::Unavailable,
            at: 7,
            cycle: None,
        }
    }

    #[test]
    fn polling_is_stable_and_equal_pc_and_timestamp_do_not_merge_new_stops() {
        let mut history = StopHistory::default();
        assert_eq!(history.get(0), None);
        history.record(event(0));
        let first = history.get(0).unwrap();
        assert_eq!(history.get(0), Some(first.clone()));
        history.invalidate(0);
        assert_eq!(history.get(0), None);
        history.record(event(0));
        let second = history.get(0).unwrap();
        assert_eq!(first.event, second.event);
        assert!(second.id > first.id);
    }

    #[test]
    fn harts_are_independent_and_reset_does_not_reuse_ids() {
        let mut history = StopHistory::default();
        history.record(event(0));
        history.record(event(1));
        let other = history.get(1).unwrap();
        history.invalidate(0);
        assert_eq!(history.get(1), Some(other.clone()));
        history.clear();
        assert_eq!(history.get(1), None);
        history.record(event(1));
        assert!(history.get(1).unwrap().id > other.id);
    }

    #[test]
    fn exhausted_ids_are_absent_instead_of_wrapping() {
        let mut history = StopHistory {
            sequence: u64::MAX - 1,
            ..Default::default()
        };
        history.record(event(0));
        assert_eq!(history.get(0).unwrap().id, u64::MAX);
        history.record(event(1));
        assert_eq!(history.get(0), None);
        assert_eq!(history.get(1), None);
        history.record(event(0));
        assert_eq!(history.get(0), None);
    }
    #[test]
    fn context_revision_survives_attribution_clear_and_never_wraps() {
        let mut history = StopHistory::default();
        let initial = history.revision();
        history.record(event(0));
        let stopped = history.revision();
        assert!(stopped > initial);
        history.clear();
        assert!(history.revision() > stopped);
        assert!(history.get(0).is_none());
        history.revision = Some(u64::MAX);
        history.invalidate(0);
        assert_eq!(history.revision(), None);
        history.record(event(0));
        assert_eq!(history.revision(), None);
    }

    #[test]
    fn independent_context_revisions_change_only_for_the_affected_cpu() {
        let mut history = StopHistory::default();
        history.track_harts(&[0, 1]);
        history.record(event(1));
        let other = history.revision_for(1);
        history.record(event(0));
        history.invalidate(0);
        assert_eq!(history.revision_for(1), other);
        history.clear();
        assert_ne!(history.revision_for(1), other);
    }
}
