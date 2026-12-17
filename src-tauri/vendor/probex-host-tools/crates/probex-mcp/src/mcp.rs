// SPDX-License-Identifier: BSD-3-Clause

//! MCP Stdio JSON-RPC 2.0 server loop and protocol dispatcher.

use std::io::{BufRead, Write};
use std::sync::mpsc;

use probex_proto::IpcRequest;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::resources;
use crate::state::{McpContext, McpRequestId, ResponseTextMode};
use crate::tools::{dispatch_tool, tool_json, tools_for};

const SUPPORTED_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_VERSION: &str = "2025-03-26";

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

pub struct McpServer {
    ctx: McpContext,
    negotiated_version: String,
}

fn without_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

impl McpServer {
    pub fn new(ctx: McpContext) -> Self {
        Self {
            ctx,
            negotiated_version: DEFAULT_VERSION.to_string(),
        }
    }

    pub fn context_mut(&mut self) -> &mut McpContext {
        &mut self.ctx
    }

    pub fn negotiated_version(&self) -> &str {
        &self.negotiated_version
    }

    /// Serve newline-delimited JSON-RPC until EOF or a transport error.
    pub fn run_stdio<R: BufRead, W: Write>(&mut self, reader: R, writer: W) -> std::io::Result<()> {
        self.serve_lines(reader.split(b'\n'), writer)
    }

    /// A reader thread receives cancellation during synchronous tool calls.
    pub fn run_stdio_interactive<W: Write>(&mut self, writer: W) -> std::io::Result<()> {
        let cancel_requests = self.ctx.cancel_requests.clone();
        let cancel_client = self.ctx.cancel_client.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().split(b'\n') {
                if let Ok(bytes) = &line {
                    if let Ok(value) = serde_json::from_slice::<Value>(without_bom(bytes)) {
                        if value.get("method").and_then(Value::as_str)
                            == Some("notifications/cancelled")
                            && value.get("id").is_none()
                        {
                            if let Some(id) = value["params"]
                                .get("requestId")
                                .and_then(McpRequestId::from_json)
                            {
                                cancel_requests.lock().unwrap().insert(id);
                                let _ = cancel_client.lock().unwrap().cancel_active_requests();
                            }
                            continue;
                        }
                    }
                }
                let failed = line.is_err();
                if tx.send(line).is_err() || failed {
                    break;
                }
            }
        });
        self.serve_lines(rx, writer)
    }

    fn serve_lines(
        &mut self,
        lines: impl IntoIterator<Item = std::io::Result<Vec<u8>>>,
        mut writer: impl Write,
    ) -> std::io::Result<()> {
        // IDE restarts can close the output pipe before stdin. Always release
        // sessions, including when a buffered write or flush fails.
        let result = lines.into_iter().try_for_each(|bytes| {
            let bytes = bytes?;
            let replies = match std::str::from_utf8(without_bom(&bytes)) {
                Ok(line) if line.trim().is_empty() => return Ok(()),
                Ok(line) => self.handle_line_frames(line.trim()),
                Err(_) => vec![json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": {"code": -32700, "message": "Expected UTF-8 JSON-RPC input"}
                })],
            };
            for reply in replies {
                let mut frame = serde_json::to_vec(&reply)?;
                frame.push(b'\n');
                writer.write_all(&frame)?;
                writer.flush()?;
            }
            Ok(())
        });
        self.ctx.close_all();
        result
    }

    /// Process one frame, adding a standards-compliant final progress notification
    /// when a tools/call request supplied `_meta.progressToken`, and a
    /// `notifications/tools/list_changed` notification when a call alters toolset visibility.
    pub fn handle_line_frames(&mut self, line: &str) -> Vec<Value> {
        let progress_token = serde_json::from_str::<Value>(line)
            .ok()
            .and_then(|request| extract_progress_token(&request));
        let before_toolset = self.ctx.toolset;
        let response = self.handle_line(line);
        let mut frames = Vec::new();
        if let Some(token) = progress_token {
            frames.push(json!({
                "jsonrpc": "2.0",
                "method": "notifications/progress",
                "params": { "progressToken": token, "progress": 1, "total": 1 }
            }));
        }
        if self.ctx.toolset != before_toolset {
            frames.push(json!({
                "jsonrpc": "2.0",
                "method": "notifications/tools/list_changed"
            }));
        }
        if let Some(response) = response {
            frames.push(response);
        }
        frames
    }

    /// Process one raw JSON-RPC 2.0 frame and optionally return a response.
    pub fn handle_line(&mut self, line: &str) -> Option<Value> {
        let req: JsonRpcRequest = match serde_json::from_str(line) {
            Ok(req) => req,
            Err(err) => {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("parse error: {err}") }
                }));
            }
        };

        // Notifications have no `id` and expect no reply.
        if req.id.is_none() {
            if req.method == "notifications/cancelled" {
                if let Some(request_id) = req
                    .params
                    .get("requestId")
                    .and_then(McpRequestId::from_json)
                {
                    self.ctx.cancel_requests.lock().unwrap().insert(request_id);
                    self.ctx.cancel_active_daemon_requests();
                }
            }
            return None;
        }
        let id = req.id?;
        let request_id = McpRequestId::from_json(&id).ok_or_else(|| {
            json!({
                "jsonrpc": "2.0",
                "id": id.clone(),
                "error": { "code": -32600, "message": "request id must be a string or unsigned integer" }
            })
        });
        let request_id = match request_id {
            Ok(request_id) => request_id,
            Err(error) => return Some(error),
        };
        self.ctx.active_request_id = request_id.clone();

        let result = match req.method.as_str() {
            "initialize" => Ok(self.handle_initialize(&req.params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({
                "tools": tools_for(&self.ctx).iter().map(tool_json).collect::<Vec<_>>()
            })),
            "tools/call" => self.handle_tools_call(&req.params),
            "resources/list" => {
                Ok(json!({ "resources": resources::list_resources_for(&self.ctx) }))
            }
            "resources/templates/list" => Ok(json!({
                "resourceTemplates": resources::list_resource_templates()
            })),
            "resources/read" => self.handle_resources_read(&req.params),
            "prompts/list" => Ok(json!({ "prompts": resources::list_prompts() })),
            "prompts/get" => self.handle_prompts_get(&req.params),
            other => Err((-32601, format!("method not found: {other}"))),
        };

        self.ctx.cancel_requests.lock().unwrap().remove(&request_id);
        Some(match result {
            Ok(res) => {
                let mut reply = json!({"jsonrpc": "2.0", "id": id});
                reply["result"] = res;
                reply
            }
            Err((code, message)) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": code, "message": message },
            }),
        })
    }

    fn handle_initialize(&mut self, params: &Value) -> Value {
        let requested = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or(DEFAULT_VERSION);
        self.negotiated_version = if SUPPORTED_VERSIONS.contains(&requested) {
            requested.to_string()
        } else {
            DEFAULT_VERSION.to_string()
        };

        json!({
            "protocolVersion": self.negotiated_version,
            "capabilities": {
                "tools": { "listChanged": !self.ctx.toolset_locked },
                "resources": { "subscribe": false, "listChanged": false },
                "prompts": { "listChanged": false },
            },
            "serverInfo": {
                "name": "probex-mcp",
                "version": probex_proto::host_version(env!("CARGO_PKG_VERSION")),
            },
            "instructions": "Direct-USB ProbeX MCP server supporting RISC-V (JTAG, cJTAG OScan1, WCH SDI/RVSWD), ARM CoreSight (SWD/JTAG), HPMicro XPI Flashloader, SEGGER RTT, firmware-timed periodic region dump (0x2D/0x07), ordered CSR/core register batches (0x39/0x09), and raw JTAG/cJTAG OScan1 scan primitives. Start with probex_probe_discover or probex_session_open; session_id is optional when one session is active. For CH32X315 use board=CH32X315, clock_hz=0 and wch_sdi or wch_rvswd. Use context=debug on halt/step or group=debug on register_dump. Do not replay control or writes after a capture error."
        })
    }

    fn handle_tools_call(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'name' in tools/call".to_string()))?;
        let args = match params.get("arguments") {
            None | Some(Value::Null) => json!({}),
            Some(Value::Object(_)) => params["arguments"].clone(),
            Some(_) => {
                return Err((
                    -32602,
                    "tools/call 'arguments' must be an object".to_string(),
                ));
            }
        };
        if !crate::tools::is_tool_enabled(&self.ctx, name) {
            return Err((-32602, format!("unknown or disabled tool '{name}'")));
        }
        self.ctx.rebind_daemon_if_idle();
        self.ctx.refresh_policy();
        let op_id = self.ctx.next_activity();
        self.report_activity(op_id, name, "started", "tool call started");

        match dispatch_tool(&mut self.ctx, name, &args) {
            Ok(val) => {
                self.report_activity(op_id, name, "completed", "tool call completed");
                let supports_structured = self.negotiated_version.as_str() >= "2025-03-26";
                let text = if !supports_structured {
                    compact_json(&val)
                } else {
                    match self.ctx.response_text {
                        ResponseTextMode::Summary => summarize_result(name, &val),
                        ResponseTextMode::FullJson => compact_json(&val),
                    }
                };
                let mut res = json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": false,
                });
                if supports_structured {
                    res["structuredContent"] = val;
                }
                Ok(res)
            }
            Err(err) => {
                self.report_activity(op_id, name, "failed", &err.message);
                let payload = err.to_mcp_value();
                let text = if supports_summary_text(self.negotiated_version.as_str()) {
                    summarize_error(&payload)
                } else {
                    compact_json(&payload)
                };
                let mut result = json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": true,
                });
                if self.negotiated_version.as_str() >= "2025-03-26" {
                    result["structuredContent"] = payload;
                }
                Ok(result)
            }
        }
    }

    fn report_activity(&self, op_id: u64, tool: &str, phase: &str, summary: &str) {
        if !self.ctx.client.is_daemon() {
            return;
        }
        let mut client = self.ctx.client.clone();
        let _ = client.request(&IpcRequest::ReportAgentActivity {
            op_id,
            agent_name: "probex-mcp".into(),
            tool: tool.into(),
            summary: summary.into(),
            phase: phase.into(),
        });
    }

    fn handle_resources_read(&mut self, params: &Value) -> Result<Value, (i32, String)> {
        let uri = params
            .get("uri")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'uri' in resources/read".to_string()))?;
        let data = resources::read_resource(&mut self.ctx, uri).map_err(|e| (-32602, e.message))?;
        let text = serde_json::to_string_pretty(&data).unwrap_or_else(|_| data.to_string());
        Ok(json!({
            "contents": [{
                "uri": uri,
                "mimeType": "application/json",
                "text": text,
            }]
        }))
    }

    fn handle_prompts_get(&self, params: &Value) -> Result<Value, (i32, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| (-32602, "missing 'name' in prompts/get".to_string()))?;
        let args = match params.get("arguments") {
            None | Some(Value::Null) => json!({}),
            Some(Value::Object(_)) => params["arguments"].clone(),
            Some(_) => {
                return Err((
                    -32602,
                    "tools/call 'arguments' must be an object".to_string(),
                ));
            }
        };
        resources::get_prompt(name, &args).map_err(|e| (-32602, e.message))
    }
}

/// Extract a valid MCP progress token (string or integer) from a tools/call
/// request. Other JSON values are ignored rather than echoed back.
pub fn extract_progress_token(request: &Value) -> Option<Value> {
    if request.get("method").and_then(Value::as_str) != Some("tools/call") {
        return None;
    }
    let token = request
        .get("params")
        .and_then(|params| params.get("_meta"))
        .and_then(|meta| meta.get("progressToken"))?;
    match token {
        Value::String(_) => Some(token.clone()),
        Value::Number(number) if number.as_i64().is_some() || number.as_u64().is_some() => {
            Some(token.clone())
        }
        _ => None,
    }
}

fn compact_json(value: &Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| value.to_string())
}

fn supports_summary_text(version: &str) -> bool {
    version >= "2025-03-26"
}

fn summarize_error(payload: &Value) -> String {
    let error = payload.get("error").unwrap_or(payload);
    let code = error.get("code").and_then(Value::as_str).unwrap_or("error");
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("operation failed");
    let mut summary = format!("error: code={code}, message={message}");
    if let Some(hint) = error.get("hint").and_then(Value::as_str) {
        summary.push_str(", hint=");
        summary.push_str(hint);
    }
    summary
}

fn summarize_result(tool: &str, value: &Value) -> String {
    let Some(object) = value.as_object() else {
        return format!("{tool}: {}", compact_json(value));
    };
    if matches!(tool, "probex_probe_discover" | "probex_session_manage") {
        let caps = &value["capabilities"];
        let mut rates = Vec::new();
        for (wire, field) in [
            ("wch_sdi", "reference_clocks_hz"),
            ("wch_rvswd", "clocks_hz"),
        ] {
            if let Some(list) = caps[wire][field].as_array() {
                rates.push(format!(
                    "{wire}={} rates, Auto={} Hz",
                    list.len(),
                    caps[wire]["recommended_hz"]
                ));
            }
        }
        if !rates.is_empty() {
            return format!(
                "{tool}: {}. Exact Hz lists in structuredContent.capabilities.",
                rates.join(", ")
            );
        }
    }
    if tool == "probex_session_open" && value["opened"]["wch"].is_object() {
        let opened = &value["opened"];
        return format!(
            "{tool}: session_id={} {} {} Hz {}. Use context=debug for a batched halt or step.",
            opened["session_id"],
            opened["transport"],
            opened["clock_hz"],
            compact_json(&opened["wch"])
        );
    }
    if tool == "probex_register_dump" {
        if let Some(regs) = value["registers"].as_object() {
            let items = [
                "pc", "sp", "ra", "s0", "a0", "a1", "mepc", "mcause", "mtval", "dcsr", "mstatus",
            ]
            .iter()
            .filter_map(|&name| Some(format!("{name}={}", regs.get(name)?.get("hex")?.as_str()?)))
            .collect::<Vec<_>>();
            return format!(
                "{tool}: session_id={} registers={} {}",
                value["session_id"],
                regs.len(),
                items.join(" ")
            );
        }
    }
    if tool == "probex_core_control" {
        let result = &value["result"];
        if let Some(context) = result.get("context") {
            let mut text = format!(
                "{tool}: session_id={} hart={} stop_id={}",
                value["session_id"], context["hart"], context["stop_id"]
            );
            if let Some(count) = result.get("stepped") {
                text.push_str(&format!(" stepped={count}"));
            }
            for name in [
                "pc", "sp", "ra", "s0", "a0", "a1", "mcause", "mepc", "mtval", "mstatus", "dcsr",
            ] {
                if let Some(hex) = context["registers"][name].as_str() {
                    text.push_str(&format!(" {name}={hex}"));
                }
            }
            if let Some(frames) = context["frames"].as_array() {
                let labels: Vec<_> = frames
                    .iter()
                    .map(|frame| {
                        let src = &frame["source"];
                        let name = src["function"].as_str().unwrap_or("?");
                        match (src["file"].as_str(), src["line"].as_u64()) {
                            (Some(file), Some(line)) => format!("{name}@{file}:{line}"),
                            _ => format!("{name}@{}", frame["pc"]),
                        }
                    })
                    .collect();
                text.push_str(&format!(
                    " reason={} stack={} ({})",
                    context["reason"],
                    labels.join(" <- "),
                    context["unwind_confidence"]
                ));
                for (index, scope) in std::iter::once(context)
                    .chain(frames.iter().skip(1))
                    .enumerate()
                {
                    let label = if index == 0 {
                        String::new()
                    } else {
                        format!("#{index}.")
                    };
                    for (key, prefix) in [
                        ("parameters", "arg."),
                        ("locals", "local."),
                        ("variables", ""),
                    ] {
                        let Some(values) = scope[key].as_object() else {
                            continue;
                        };
                        for (name, item) in values {
                            text.push_str(&format!(
                                " {label}{prefix}{name}={}",
                                item.get("value")
                                    .or_else(|| item.get("kind"))
                                    .unwrap_or(&item["error"]["code"])
                            ));
                        }
                    }
                }
            }
            return text;
        }
        if let Some(error) = result.get("context_error") {
            return format!(
                "{tool}: session_id={} context_error={} (do not repeat completed control)",
                value["session_id"], error["error"]["code"]
            );
        }
    }
    let mut parts = Vec::new();
    for key in [
        "status",
        "opened",
        "session_id",
        "state",
        "pc",
        "fault",
        "matched",
        "unwind_confidence",
        "probes",
        "values",
        "frames",
        "bytes",
        "programmed_bytes",
        "bytes_written",
        "captured_sets",
        "samples",
        "count",
        "next_cursor",
        "truncated",
        "error",
    ] {
        let Some(value) = object.get(key) else {
            continue;
        };
        let rendered = match value {
            Value::String(text) => text.clone(),
            Value::Array(items) => format!("{} items", items.len()),
            Value::Object(_) => compact_json(value),
            _ => value.to_string(),
        };
        parts.push(format!("{key}={rendered}"));
        if parts.len() == 3 {
            break;
        }
    }
    if parts.is_empty() {
        format!("{tool}: ok")
    } else {
        format!("{tool}: {}", parts.join(", "))
    }
}
