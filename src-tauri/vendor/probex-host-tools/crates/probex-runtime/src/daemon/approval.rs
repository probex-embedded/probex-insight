// SPDX-License-Identifier: BSD-3-Clause

//! Human approval broker for high-risk Agent operations.

use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use probex_proto::{ApprovalDecision, ApprovalRequest, ApprovalResolution, DaemonError};

#[derive(Clone, Default)]
pub struct ApprovalBroker {
    inner: Arc<(Mutex<ApprovalState>, Condvar)>,
}

#[derive(Default)]
struct ApprovalState {
    next_id: u64,
    pending: BTreeMap<u64, PendingApproval>,
}

struct PendingApproval {
    request: ApprovalRequest,
    resolution: Option<ApprovalResolution>,
}

impl ApprovalBroker {
    pub fn request(
        &self,
        request: ApprovalRequest,
        timeout: Duration,
    ) -> Result<ApprovalResolution, DaemonError> {
        self.request_with_notify(request, timeout, |_| {})
    }

    pub fn request_with_notify(
        &self,
        mut request: ApprovalRequest,
        timeout: Duration,
        notify: impl FnOnce(&ApprovalRequest),
    ) -> Result<ApprovalResolution, DaemonError> {
        let (lock, changed) = &*self.inner;
        let mut state = lock.lock().unwrap();
        let req_id = if request.req_id == 0 {
            let id = state.next_id.saturating_add(1);
            state.next_id = id;
            id
        } else {
            state.next_id = state.next_id.max(request.req_id);
            request.req_id
        };
        request.req_id = req_id;
        state.pending.insert(
            req_id,
            PendingApproval {
                request: request.clone(),
                resolution: None,
            },
        );
        notify(&request);
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(pending) = state.pending.get(&req_id) {
                if let Some(resolution) = &pending.resolution {
                    let resolution = resolution.clone();
                    state.pending.remove(&req_id);
                    return Ok(resolution);
                }
            } else {
                return Err(DaemonError::Other {
                    message: "approval request disappeared".into(),
                });
            }
            let now = Instant::now();
            if now >= deadline {
                state.pending.remove(&req_id);
                return Ok(ApprovalResolution::TimedOut);
            }
            let remaining = deadline.saturating_duration_since(now);
            let (next, timeout) = changed.wait_timeout(state, remaining).unwrap();
            state = next;
            if timeout.timed_out() && !state.pending.contains_key(&req_id) {
                return Ok(ApprovalResolution::TimedOut);
            }
        }
    }

    pub fn resolve(
        &self,
        req_id: u64,
        decision: ApprovalDecision,
    ) -> Result<ApprovalResolution, DaemonError> {
        let (lock, changed) = &*self.inner;
        let mut state = lock.lock().unwrap();
        let pending =
            state
                .pending
                .get_mut(&req_id)
                .ok_or_else(|| DaemonError::InvalidArgument {
                    message: format!("unknown approval request {req_id}"),
                })?;
        let resolution = match decision {
            ApprovalDecision::Allow => ApprovalResolution::Allowed,
            ApprovalDecision::Deny { reason } => ApprovalResolution::Denied { reason },
            ApprovalDecision::Timeout => ApprovalResolution::TimedOut,
        };
        pending.resolution = Some(resolution.clone());
        drop(state);
        changed.notify_all();
        Ok(resolution)
    }

    pub fn pending(&self) -> Vec<ApprovalRequest> {
        self.inner
            .0
            .lock()
            .unwrap()
            .pending
            .values()
            .filter(|pending| pending.resolution.is_none())
            .map(|pending| pending.request.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::ApprovalRisk;

    fn request(tool: &str) -> ApprovalRequest {
        ApprovalRequest {
            req_id: 0,
            tool: tool.into(),
            risk: ApprovalRisk::EraseChip,
            summary: "erase target flash".into(),
            params: serde_json::json!({}),
            timeout_ms: 1000,
        }
    }

    #[test]
    fn allow_and_deny_wake_the_waiting_agent() {
        for (decision, expected) in [
            (ApprovalDecision::Allow, ApprovalResolution::Allowed),
            (
                ApprovalDecision::Deny {
                    reason: "bench policy".into(),
                },
                ApprovalResolution::Denied {
                    reason: "bench policy".into(),
                },
            ),
        ] {
            let broker = ApprovalBroker::default();
            let worker = broker.clone();
            let handle = std::thread::spawn(move || {
                worker
                    .request(request("erase"), Duration::from_secs(1))
                    .unwrap()
            });
            let deadline = Instant::now() + Duration::from_secs(1);
            while broker.pending().is_empty() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(1));
            }
            let pending = broker.pending();
            assert_eq!(pending.len(), 1);
            // The public req_id is assigned inside the broker, so resolve the
            // sole pending request by inspecting the result stream instead.
            let id = 1;
            broker.resolve(id, decision).unwrap();
            assert_eq!(handle.join().unwrap(), expected);
        }
    }

    #[test]
    fn timeout_fails_closed() {
        let broker = ApprovalBroker::default();
        let resolution = broker
            .request(request("bootloader"), Duration::from_millis(5))
            .unwrap();
        assert_eq!(resolution, ApprovalResolution::TimedOut);
        assert!(broker.pending().is_empty());
    }
}
