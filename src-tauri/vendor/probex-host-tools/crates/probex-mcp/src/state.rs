// SPDX-License-Identifier: BSD-3-Clause

//! Multi-session state registry shared across MCP tool calls and resources.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use probex_proto::{
    AgentSafetyPolicy, ApprovalDecision, ApprovalResolution, ApprovalTarget, DaemonPolicy,
    IpcRequest, IpcResponse,
};
use probex_proto::{CoreKey, EventKind, SessionId, TransportType};
use probex_runtime::{EventStream, RuntimeClient};
use probex_symbols::{ElfImage, RttSymbolLocation, SvdDevice};
use serde::Serialize;
use serde_json::{json, Value};

use crate::tools::ToolError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetArch {
    Riscv,
    ArmSwd,
    ArmJtag,
    RawTap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toolset {
    Debug,
    Core,
    Full,
}

impl Toolset {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Core => "core",
            Self::Full => "full",
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            Self::Debug => 0,
            Self::Core => 1,
            Self::Full => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ResponseTextMode {
    #[default]
    Summary,
    FullJson,
}

/// JSON-RPC request identity used only for cancellation. Both numeric and
/// string IDs are valid under JSON-RPC 2.0.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum McpRequestId {
    Number(u64),
    String(String),
}

impl McpRequestId {
    pub fn from_json(value: &Value) -> Option<Self> {
        match value {
            Value::Number(number) => number.as_u64().map(Self::Number),
            Value::String(text) => Some(Self::String(text.clone())),
            _ => None,
        }
    }
}

pub struct ManagedSession {
    pub wch: Option<probex_proto::WchLink>,
    pub id: SessionId,
    pub probe: String,
    pub arch: TargetArch,
    pub transport: TransportType,
    pub clock_hz: u32,
    pub board: Option<String>,
    pub default_hart: u32,
    pub harts: Vec<u32>,
    pub arm_ap: u8,
    pub arm_dpidr: Option<u32>,
    pub arm_jtag_idcode: Option<u32>,
    pub rtt_control_addr: Option<u32>,
    pub arm_rtt_control_by_ap: BTreeMap<u8, u32>,
    pub events: Option<EventStream>,
    pub recent_events: VecDeque<Value>,
}

impl ManagedSession {
    pub(crate) fn rtt_control_for_ap(&self, ap: u8) -> Option<u32> {
        match self.arch {
            TargetArch::ArmSwd | TargetArch::ArmJtag => {
                self.arm_rtt_control_by_ap.get(&ap).copied()
            }
            _ => self.rtt_control_addr,
        }
    }

    pub(crate) fn record_event(&mut self, event: &EventKind) {
        if self.recent_events.len() >= 32 {
            self.recent_events.pop_front();
        }
        self.recent_events.push_back(serialize_event(event));
    }

    pub fn drain_events(&mut self) -> Vec<Value> {
        while let Some(event) = self
            .events
            .as_ref()
            .and_then(|stream| stream.try_recv().ok())
        {
            self.record_event(&event);
        }
        self.recent_events.drain(..).collect()
    }

    pub fn summary(&self) -> Value {
        let mut summary = json!({
            "session_id": self.id.0,
            "probe": self.probe,
            "arch": self.arch,
            "transport": self.transport,
            "clock_hz": self.clock_hz,
            "board": self.board,
            "default_hart": self.default_hart,
            "harts": self.harts,
            "arm_ap": if matches!(self.arch, TargetArch::ArmSwd | TargetArch::ArmJtag) { Some(self.arm_ap) } else { None },
            "arm_dpidr": self.arm_dpidr.map(|v| format!("0x{v:08x}")),
            "arm_jtag_idcode": self.arm_jtag_idcode.map(|v| format!("0x{v:08x}")),
            "rtt_control_addr": self.rtt_control_for_ap(self.arm_ap).map(|v| format!("0x{v:08x}")),
        });
        if let Some(link) = self.wch {
            summary["wch"] = json!(link);
        }
        summary
    }
}

fn serialize_event(ev: &EventKind) -> Value {
    serde_json::to_value(ev).unwrap_or_else(|_| json!({ "event": format!("{ev:?}") }))
}

/// Bound to one session, hart and ELF. Only guards and DWARF locations
/// survive a stop. Pointer targets and scalar values are always read afresh.
pub(crate) type WalkPlans = Arc<Mutex<Vec<(Value, Arc<WalkPlan>)>>>;

pub(crate) struct WalkPlan {
    pub follow: probex_proto::DmFollow,
    pub globals: Arc<[probex_symbols::elf::FrameVariable]>,
    pub contexts: Vec<probex_symbols::elf::RiscvFrame>,
    pub pcs: Vec<u64>,
    pub sources: Arc<[Option<probex_symbols::SourceLocation>]>,
    pub scopes: Arc<[Result<Vec<probex_symbols::elf::FrameVariable>, probex_symbols::SymbolError>]>,
}

#[derive(Clone)]
pub struct SymbolBinding {
    pub(crate) walk_plans: WalkPlans,
    pub elf_path: PathBuf,
    pub svd_path: Option<PathBuf>,
    pub elf: ElfImage,
    pub svd: Option<SvdDevice>,
    pub rtt: Option<RttSymbolLocation>,
}

pub struct McpContext {
    pub default_probe: String,
    pub client: RuntimeClient,
    pub policy: AgentSafetyPolicy,
    local_policy: AgentSafetyPolicy,
    approval_hook: Option<Arc<dyn crate::ApprovalHook>>,
    pub toolset: Toolset,
    pub max_toolset: Toolset,
    pub toolset_locked: bool,
    pub response_text: ResponseTextMode,
    pub daemon_policy: DaemonPolicy,
    pub next_activity_id: u64,
    pub active_request_id: McpRequestId,
    pub cancel_requests: Arc<Mutex<HashSet<McpRequestId>>>,
    pub(crate) cancel_client: Arc<Mutex<RuntimeClient>>,
    pub sessions: BTreeMap<u64, ManagedSession>,
    pub active_session: Option<u64>,
    pub symbol_bindings: BTreeMap<(u64, CoreKey), SymbolBinding>,
    pub(crate) views: crate::tools::view::Views,
    pub(crate) rtt_streams: crate::tools::rtt_monitor::RttStreams,
    pub(crate) cpu_trace: crate::cpu_trace::CpuTraceDecoder,
    pub(crate) cpu_monitor: Option<crate::tools::cpu_monitor::CpuMonitor>,
}

impl McpContext {
    pub fn new(client: RuntimeClient, default_probe: impl Into<String>) -> Self {
        Self {
            default_probe: default_probe.into(),
            client: client.clone(),
            policy: AgentSafetyPolicy::default(),
            local_policy: AgentSafetyPolicy::default(),
            approval_hook: None,
            toolset: Toolset::Full,
            max_toolset: Toolset::Full,
            toolset_locked: false,
            response_text: ResponseTextMode::Summary,
            daemon_policy: DaemonPolicy::Disabled,
            next_activity_id: 1,
            active_request_id: McpRequestId::Number(0),
            cancel_requests: Arc::new(Mutex::new(HashSet::new())),
            cancel_client: Arc::new(Mutex::new(client)),
            sessions: BTreeMap::new(),
            active_session: None,
            symbol_bindings: BTreeMap::new(),
            views: Default::default(),
            rtt_streams: Default::default(),
            cpu_trace: Default::default(),
            cpu_monitor: None,
        }
    }

    pub fn with_policy(
        mut self,
        policy: AgentSafetyPolicy,
        toolset: Toolset,
        response_text: ResponseTextMode,
    ) -> Self {
        self.local_policy = policy;
        self.refresh_policy();
        self.toolset = toolset;
        self.max_toolset = match toolset {
            Toolset::Core => Toolset::Core,
            Toolset::Debug | Toolset::Full => Toolset::Full,
        };
        self.response_text = response_text;
        self
    }

    /// Prevent runtime `set_toolset` transitions or automatic raw promotion.
    pub fn with_locked_toolset(mut self, locked: bool) -> Self {
        self.toolset_locked = locked;
        self
    }

    /// Install a foreground approval implementation for in-process library use.
    pub fn with_approval_hook(mut self, hook: Arc<dyn crate::ApprovalHook>) -> Self {
        self.approval_hook = Some(hook);
        self
    }

    /// A connected daemon is authoritative. Local CLI policy may only tighten it.
    pub fn refresh_policy(&mut self) {
        #[cfg(unix)]
        let daemon_policy = self.client.daemon_policy();
        #[cfg(not(unix))]
        let daemon_policy: Option<AgentSafetyPolicy> = None;
        self.policy = match daemon_policy {
            Some(daemon) => self.local_policy.intersection(&daemon),
            None => self.local_policy.clone(),
        };
    }

    pub fn request_daemon_approval(&mut self, target: ApprovalTarget) -> Result<(), ToolError> {
        if !self.client.is_daemon() {
            return Err(ToolError::runtime(
                "policy_denied",
                "no_foreground_approver",
                Some("Open a daemon-backed session or pass the explicit CLI policy opt-in"),
            ));
        }
        let tool = target.tool();
        match self
            .client
            .request(&IpcRequest::RequestApproval {
                target,
                timeout_ms: 30_000,
            })
            .map_err(ToolError::from_client)?
        {
            IpcResponse::ApprovalResolved { resolution, .. } => match resolution {
                ApprovalResolution::Allowed => Ok(()),
                ApprovalResolution::Denied { reason } => Err(ToolError::runtime(
                    "policy_denied",
                    format!("foreground approval denied: {reason}"),
                    None,
                )),
                ApprovalResolution::TimedOut => Err(ToolError::runtime(
                    "approval_timeout",
                    format!("foreground approval for {tool} timed out"),
                    None,
                )),
            },
            IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
            other => Err(ToolError::runtime(
                "unexpected",
                format!("request_approval returned {other:?}"),
                None,
            )),
        }
    }

    pub fn request_foreground_approval(&self, target: &ApprovalTarget, timeout_ms: u64) -> bool {
        let Some(hook) = self.approval_hook.as_ref() else {
            return false;
        };
        matches!(
            hook.approve(&target.approval_request(timeout_ms)),
            ApprovalDecision::Allow
        )
    }

    pub fn with_daemon_policy(mut self, policy: DaemonPolicy) -> Self {
        self.daemon_policy = policy;
        self
    }

    pub fn daemon_rebind_eligible(&self) -> bool {
        self.sessions.is_empty()
            && !self.client.is_daemon()
            && self.daemon_policy == DaemonPolicy::Auto
    }

    /// Auto-mode may bind to a daemon only while no probe session is open.
    pub fn rebind_daemon_if_idle(&mut self) {
        if !self.daemon_rebind_eligible() {
            return;
        }
        #[cfg(unix)]
        if let Ok(client) = RuntimeClient::open_with_policy(DaemonPolicy::Auto) {
            if client.daemon_role() == Some(probex_proto::PrincipalRole::Agent) {
                self.client = client.clone();
                *self.cancel_client.lock().unwrap() = client;
                self.refresh_policy();
            }
        }
    }

    pub fn cancellation_token(&self) -> (Arc<Mutex<HashSet<McpRequestId>>>, McpRequestId) {
        (self.cancel_requests.clone(), self.active_request_id.clone())
    }

    pub fn cancel_active_daemon_requests(&self) {
        let _ = self.cancel_client.lock().unwrap().cancel_active_requests();
    }

    pub fn next_activity(&mut self) -> u64 {
        let id = self.next_activity_id;
        self.next_activity_id = self.next_activity_id.saturating_add(1);
        id
    }

    pub fn probe_or_default<'a>(&'a self, explicit: Option<&'a str>) -> &'a str {
        explicit
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.default_probe)
    }

    pub fn register_session(&mut self, entry: ManagedSession) -> u64 {
        let id = entry.id.0;
        self.sessions.insert(id, entry);
        self.active_session = Some(id);
        id
    }

    pub fn resolve_session_id(&self, explicit: Option<u64>) -> Result<u64, ToolError> {
        if let Some(id) = explicit {
            if self.sessions.contains_key(&id) {
                return Ok(id);
            }
            return Err(ToolError::runtime(
                "session_not_found",
                format!("no open session with session_id={id}"),
                Some("Call probex_session_open or probex_probe_discover first"),
            ));
        }
        if let Some(id) = self.active_session {
            if self.sessions.contains_key(&id) {
                return Ok(id);
            }
        }
        if self.sessions.len() == 1 {
            return Ok(*self.sessions.keys().next().unwrap());
        }
        if self.sessions.is_empty() {
            Err(ToolError::runtime(
                "no_active_session",
                "no ProbeX debug session is currently open",
                Some("Call probex_session_open (mode: riscv | arm_swd | arm_jtag | raw) first"),
            ))
        } else {
            let ids: Vec<String> = self.sessions.keys().map(|id| id.to_string()).collect();
            Err(ToolError::invalid_params(format!(
                "multiple sessions are open ({}); specify 'session_id'",
                ids.join(", ")
            )))
        }
    }

    pub fn session_mut(&mut self, id: u64) -> Result<&mut ManagedSession, ToolError> {
        self.sessions.get_mut(&id).ok_or_else(|| {
            ToolError::runtime(
                "session_not_found",
                format!("no open session with session_id={id}"),
                Some("Call probex_session_open first"),
            )
        })
    }

    pub fn clear_session_bindings(&mut self, session: u64) {
        self.symbol_bindings.retain(|(sid, _), _| *sid != session);
    }

    pub fn close_all(&mut self) {
        self.views.clear();
        self.rtt_streams.clear();
        self.cpu_monitor = None;
        self.symbol_bindings.clear();
        let ids: Vec<u64> = self.sessions.keys().copied().collect();
        for id in ids {
            let _ = self.client.detach_on_exit(SessionId(id));
            self.sessions.remove(&id);
        }
        self.active_session = None;
    }
}

#[cfg(test)]
mod rebind_tests {
    use super::*;

    fn session(id: u64) -> ManagedSession {
        ManagedSession {
            wch: None,
            id: SessionId(id),
            probe: "PX".into(),
            arch: TargetArch::Riscv,
            transport: TransportType::Jtag4Wire,
            clock_hz: 1_000_000,
            board: None,
            default_hart: 0,
            harts: vec![0],
            arm_ap: 0,
            arm_dpidr: None,
            arm_jtag_idcode: None,
            rtt_control_addr: None,
            arm_rtt_control_by_ap: BTreeMap::new(),
            events: None,
            recent_events: Default::default(),
        }
    }

    #[test]
    fn lazy_daemon_rebind_requires_auto_mode_and_no_sessions() {
        let client = RuntimeClient::with_responder(|_, _| IpcResponse::Ok);
        let mut ctx = McpContext::new(client, "PX").with_daemon_policy(DaemonPolicy::Auto);
        assert!(ctx.daemon_rebind_eligible());
        ctx.register_session(session(1));
        assert!(!ctx.daemon_rebind_eligible());

        let client = RuntimeClient::with_responder(|_, _| IpcResponse::Ok);
        let ctx = McpContext::new(client, "PX").with_daemon_policy(DaemonPolicy::Required);
        assert!(!ctx.daemon_rebind_eligible());
    }
}
