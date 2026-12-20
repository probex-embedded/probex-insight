// SPDX-License-Identifier: BSD-3-Clause

//! ProbeX MCP server crate exposing direct-USB debug, flash, RTT, periodic
//! sampling, and raw JTAG/cJTAG backends over Model Context Protocol stdio JSON-RPC.

pub mod cpu_trace;
#[cfg(feature = "http")]
pub mod http;
pub mod mcp;
pub mod parse;
pub mod resources;
pub mod state;
pub mod tools;

pub use mcp::McpServer;
pub use state::{McpContext, ResponseTextMode, Toolset};

use probex_proto::{AgentSafetyPolicy, DaemonPolicy};

/// Policy bundle used by embedders and the standalone MCP server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpPolicy {
    pub agent: AgentSafetyPolicy,
    pub daemon: DaemonPolicy,
}

impl McpPolicy {
    /// Return the strict Agent policy after applying the daemon policy as the
    /// authority. Callers should use this when embedding the MCP server.
    pub fn effective_agent(&self, daemon_policy: &AgentSafetyPolicy) -> AgentSafetyPolicy {
        self.agent.intersection(daemon_policy)
    }
}

/// Host-provided approval hook for embedding scenarios.
pub trait ApprovalHook: Send + Sync {
    fn approve(&self, request: &probex_proto::ApprovalRequest) -> probex_proto::ApprovalDecision;
}

/// Structured audit event emitted by an embedding host.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AuditEvent {
    pub kind: String,
    pub tool: String,
    pub session_id: Option<u64>,
    pub ok: bool,
    pub detail: String,
}
