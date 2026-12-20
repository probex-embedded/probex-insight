// SPDX-License-Identifier: BSD-3-Clause

//! MCP tool registry, JSON schemas, annotations, and error mapping.

use probex_proto::{ClientError, DaemonError, FirmwareStatus};
use serde::Serialize;
use serde_json::{json, Value};

use crate::parse;
use crate::state::{McpContext, Toolset};

pub(crate) mod arm_dap;
pub mod core_mem;
pub(crate) mod cpu_monitor;
mod cpu_monitor_core;
pub(crate) mod cpu_trace;
pub mod flash_monitor;
pub(crate) mod gpio;
pub(crate) mod low_level;
pub(crate) mod output_schemas;
pub(crate) mod paths;
pub mod probe_session;
pub(crate) mod rtt_monitor;
mod semantic;
mod spi;
mod stop_context;
mod stop_pointers;
pub(crate) mod view;
mod view_capture;
mod view_elf;
mod view_recording;
#[cfg(feature = "legacy-tk-viewer")]
mod view_window;
#[cfg(not(feature = "legacy-tk-viewer"))]
#[path = "view_window_disabled.rs"]
mod view_window;

#[derive(Debug, Clone, Serialize)]
pub struct ToolAnnotations {
    #[serde(rename = "readOnlyHint")]
    pub read_only: bool,
    #[serde(rename = "destructiveHint")]
    pub destructive: bool,
    #[serde(rename = "idempotentHint")]
    pub idempotent: bool,
    #[serde(rename = "openWorldHint")]
    pub open_world: bool,
}

impl ToolAnnotations {
    pub const fn read_only() -> Self {
        Self {
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        }
    }

    pub const fn control(destructive: bool, idempotent: bool) -> Self {
        Self {
            read_only: false,
            destructive,
            idempotent,
            open_world: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    #[serde(rename = "inputSchema")]
    pub input_schema: Value,
    pub annotations: ToolAnnotations,
}

#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct ToolError {
    pub code: &'static str,
    pub message: String,
    pub hint: Option<String>,
    pub invalid_params: bool,
    receipt: Option<Value>,
}

impl ToolError {
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_params",
            message: message.into(),
            hint: None,
            invalid_params: true,
            receipt: None,
        }
    }

    pub fn runtime(code: &'static str, message: impl Into<String>, hint: Option<&str>) -> Self {
        Self {
            code,
            message: message.into(),
            hint: hint.map(str::to_string),
            invalid_params: false,
            receipt: None,
        }
    }

    pub fn from_client(error: ClientError) -> Self {
        match error {
            ClientError::Daemon(daemon) => Self::from_daemon(daemon),
            ClientError::InvalidArgument { message } => Self::invalid_params(message),
            ClientError::ResourceConflict { message } => Self::runtime("busy", message, None),
            other => Self::runtime("client_error", other.to_string(), None),
        }
    }

    pub fn from_daemon(error: DaemonError) -> Self {
        match error {
            DaemonError::InvalidArgument { message } if message.starts_with("WCH ") => Self::runtime(
                "invalid_params", message, Some("Use clock_hz=0 for Auto or select an exact rate from probex_probe_discover action=capabilities."),
            ),
            DaemonError::InvalidState { state, operation } => Self::runtime(
                "invalid_state",
                format!("Operation '{operation}' not allowed in target state {state:?}"),
                Some("Check target state via probex_core_control action='status' (call halt first if halted state is required)"),
            ),
            DaemonError::Firmware {
                status,
                opcode,
                message,
                ..
            } => {
                let hint = firmware_hint(status);
                Self::runtime(
                    "firmware_error",
                    format!("Firmware status {status:?} on opcode 0x{opcode:02x}: {message}"),
                    hint,
                )
            }
            DaemonError::AttachFailed { reason } => Self::runtime(
                "attach_failed",
                reason,
                Some("Check probex_probe_discover to verify supported transports, clock frequencies, and Vref voltage"),
            ),
            DaemonError::MemoryAccessFault { addr } => Self::runtime(
                "memory_access_fault",
                format!("Memory access fault at 0x{addr:08x}"),
                None,
            ),
            DaemonError::ProbeNotFound { probe } => Self::runtime(
                "probe_not_found",
                format!("Probe not found: {probe}"),
                Some("Check USB connection with probex_probe_discover action='list'"),
            ),
            DaemonError::ProbeAmbiguous { candidates } => Self::runtime(
                "probe_ambiguous",
                format!("Multiple probes connected ({candidates}); pass explicit 'probe' selector"),
                Some("Call probex_probe_discover action='list' and pick a handle or bus:addr"),
            ),
            DaemonError::SessionNotFound { session } => Self::runtime(
                "session_not_found",
                format!("Runtime session {session} not found"),
                Some("Re-open session via probex_session_open"),
            ),
            DaemonError::PermissionDenied { reason } => Self::runtime(
                "policy_denied",
                reason,
                Some("A foreground Human approval or a more permissive explicit policy is required"),
            ),
            DaemonError::PolicyDenied { code, reason } => Self::runtime(
                "policy_denied",
                format!("{code}: {reason}"),
                Some("The probexd policy is authoritative and cannot be relaxed by probex-mcp"),
            ),
            DaemonError::TargetFlashDirty { recovery_hint, .. } => {
                Self::runtime("target_flash_dirty", recovery_hint, None)
            }
            DaemonError::OperationNotCancellable { stage } => {
                Self::runtime("not_cancellable", format!("operation cannot be cancelled at {stage}"), None)
            }
            DaemonError::UnsupportedInDaemonMode { operation } => Self::runtime(
                "unsupported_in_daemon",
                format!("{operation} is not supported in daemon mode"),
                None,
            ),
            other => Self::runtime("runtime_error", other.to_string(), None),
        }
    }

    pub fn with_receipt(mut self, receipt: Value) -> Self {
        self.receipt = Some(receipt);
        self
    }

    pub fn to_mcp_value(&self) -> Value {
        let mut payload = self.receipt.clone().unwrap_or_else(|| json!({}));
        payload["error"] = json!({"code": self.code, "message": self.message, "hint": self.hint});
        payload
    }
}

fn firmware_hint(status: FirmwareStatus) -> Option<&'static str> {
    match status {
        FirmwareStatus::NotConfigured => {
            Some("Transport not configured or session was reset; call probex_session_open again")
        }
        FirmwareStatus::InvalidState => Some(
            "Core or descriptor state mismatch (e.g., core running when halted required, or RTT buffer rotated)",
        ),
        FirmwareStatus::SafetyInterlock => Some(
            "Target VTref mismatch or safety interlock active; inspect probex_probe_discover action='electrical'",
        ),
        FirmwareStatus::ResourceConflict => {
            Some("Debug pins are owned by another configured transport; close or release first")
        }
        FirmwareStatus::Unavailable | FirmwareStatus::UnsupportedOpcode => {
            Some("Check probex_session_manage action='capabilities' for probe/target support")
        }
        _ => None,
    }
}

pub fn session_id_arg(ctx: &McpContext, args: &Value) -> Result<u64, ToolError> {
    let explicit = parse::opt_u64(args, "session_id")?;
    ctx.resolve_session_id(explicit)
}

pub fn all_tools() -> Vec<ToolSpec> {
    let mut tools = Vec::new();
    tools.extend(probe_session::specs());
    tools.extend(core_mem::specs());
    tools.extend(flash_monitor::specs());
    tools.extend(low_level::specs());
    tools.extend(semantic::specs());
    tools.push(view::spec());
    tools.push(rtt_monitor::spec());
    tools.push(cpu_trace::spec());
    tools.push(cpu_monitor::spec());
    tools.push(spi::spec());
    tools.push(gpio::spec());
    tools
}

// Only the schemas and annotations are process-wide. Re-evaluate tool
// visibility and the effective Agent policy for every request.
fn enabled_tools(toolset: Toolset) -> impl Iterator<Item = &'static ToolSpec> {
    static TOOLS: std::sync::LazyLock<Vec<ToolSpec>> = std::sync::LazyLock::new(all_tools);
    TOOLS.iter().filter(move |tool| match toolset {
        Toolset::Full => true,
        Toolset::Core => !matches!(
            tool.name,
            "probex_jtag_raw" | "probex_cjtag_oscan1" | "probex_riscv_dmi"
        ),
        Toolset::Debug => !matches!(
            tool.name,
            "probex_jtag_raw"
                | "probex_cjtag_oscan1"
                | "probex_riscv_dmi"
                | "probex_spi"
                | "probex_gpio"
                | "probex_view"
                | "probex_monitor"
                | "probex_cpu_trace"
                | "probex_cpu_monitor"
                | "probex_ram_speed_test"
        ),
    })
}

pub fn tools_for(ctx: &McpContext) -> Vec<ToolSpec> {
    enabled_tools(ctx.toolset).cloned().collect()
}

pub fn tool_json(tool: &ToolSpec) -> Value {
    let mut value = serde_json::to_value(tool).unwrap_or_else(|_| json!({}));
    if let Some(schema) = output_schemas::output_schema(tool.name) {
        value["outputSchema"] = schema;
    }
    value
}

pub fn is_tool_enabled(ctx: &McpContext, name: &str) -> bool {
    enabled_tools(ctx.toolset).any(|tool| tool.name == name)
}

pub fn dispatch_tool(ctx: &mut McpContext, name: &str, args: &Value) -> Result<Value, ToolError> {
    let spec = enabled_tools(ctx.toolset)
        .find(|tool| tool.name == name)
        .ok_or_else(|| ToolError::invalid_params(format!("unknown or disabled tool '{name}'")))?;
    let observing = ctx.client.is_daemon()
        && match name {
            "probex_session_open" => args.get("lease").is_some_and(|v| v == "observe"),
            "probex_session_manage" => matches!(
                args.get("action").and_then(Value::as_str),
                Some("status" | "list_open" | "close")
            ),
            _ => false,
        };
    let toolset_change = name == "probex_session_manage"
        && args.get("action").and_then(Value::as_str) == Some("set_toolset");
    if ctx.policy.read_only && !spec.annotations.read_only && !observing && !toolset_change {
        return Err(ToolError::runtime(
            "policy_denied",
            format!("tool '{name}' is blocked by the Agent read-only policy"),
            Some("Disable the read-only lock before invoking a mutating ProbeX tool"),
        ));
    }
    if name == "probex_view" {
        return view::handle(ctx, args);
    }
    if name == "probex_monitor" {
        return rtt_monitor::handle(ctx, args);
    }
    if name == "probex_cpu_trace" {
        return cpu_trace::handle(ctx, args);
    }
    if name == "probex_cpu_monitor" {
        return cpu_monitor::handle(ctx, args);
    }
    if name == "probex_gpio" {
        return gpio::handle(ctx, args);
    }
    if name == "probex_spi" {
        return spi::handle(ctx, args);
    }
    if let Some(res) = probe_session::handle(ctx, name, args)? {
        return Ok(res);
    }
    if let Some(res) = core_mem::handle(ctx, name, args)? {
        return Ok(res);
    }
    if let Some(res) = semantic::handle(ctx, name, args)? {
        return Ok(res);
    }
    if let Some(res) = flash_monitor::handle(ctx, name, args)? {
        return Ok(res);
    }
    if let Some(res) = low_level::handle(ctx, name, args)? {
        return Ok(res);
    }
    Err(ToolError::invalid_params(format!("unknown tool '{name}'")))
}
