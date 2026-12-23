// SPDX-License-Identifier: BSD-3-Clause
//! GUI-owned, stateless Streamable HTTP endpoint. No second USB connection.
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    Request, Response, StatusCode,
};
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr};
use std::time::Instant;
use std::{
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tauri::ipc::Channel;
use tokio::{net::TcpListener, sync::oneshot};
use uuid::Uuid;

const VERSIONS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const DEFAULT_PORT: u16 = 17419;
const MAX_CLIENTS: usize = 32;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(120);
type Reply = Full<Bytes>;
struct Pending {
    id: String,
    answer: oneshot::Sender<Value>,
    claimed: bool,
    deadline: Instant,
}
struct PendingGuard<'a> {
    endpoint: &'a Endpoint,
    id: String,
}
impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        // Free an unclaimed slot immediately on drop; claimed slots stay owned
        // by mcp_finish until completion or until their hard deadline elapses.
        self.endpoint.abandon_operation(&self.id);
    }
}
struct Endpoint {
    port: u16,
    bearer: Option<String>,
    catalog: std::sync::RwLock<Vec<Value>>,
    events: Channel<Value>,
    pending: Arc<Mutex<Option<Pending>>>,
    gate: Arc<tokio::sync::Mutex<()>>,
    stats: Mutex<Stats>,
    lan: bool,
}
#[derive(serde::Serialize, Default)]
struct Stats {
    requests: u64,
    denied: u64,
    peer: Option<IpAddr>,
}

fn is_loopback_host(host: &str, expected_port: u16) -> bool {
    let trimmed = host.trim();
    let (name, port) = if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return false;
        };
        if !addr.eq_ignore_ascii_case("::1") {
            return false;
        }
        let port = after.strip_prefix(':').and_then(|p| p.parse::<u16>().ok());
        ("[::1]", port)
    } else if let Some((addr, port_str)) = trimmed.rsplit_once(':') {
        (addr, port_str.parse::<u16>().ok())
    } else {
        (trimmed, None)
    };
    let port_ok = port.is_none_or(|p| p == expected_port);
    port_ok && (name == "127.0.0.1" || name.eq_ignore_ascii_case("localhost") || name == "[::1]")
}

fn is_loopback_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .or_else(|| {
            trimmed
                .get(..7)
                .filter(|p| p.eq_ignore_ascii_case("http://"))
                .map(|_| &trimmed[7..])
        })
        .or_else(|| {
            trimmed
                .get(..8)
                .filter(|p| p.eq_ignore_ascii_case("https://"))
                .map(|_| &trimmed[8..])
        });
    let Some(authority) = rest else {
        return false;
    };
    if authority.contains(['/', '?', '#', '@']) {
        return false;
    }
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split_once(']').map(|(addr, _)| addr)
    } else {
        Some(authority.split(':').next().unwrap_or(authority))
    };
    host.is_some_and(|h| h == "127.0.0.1" || h.eq_ignore_ascii_case("localhost") || h == "::1")
}

fn serialize_response(id: &Value, response: Value, limit: usize) -> String {
    let body = response.to_string();
    if body.len() <= limit {
        return body;
    }
    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":"Response exceeds size limit"}})
        .to_string()
}
struct Running {
    endpoint: Arc<Endpoint>,
    task: tauri::async_runtime::JoinHandle<()>,
}
impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}
#[derive(Default)]
pub struct Bridge(Mutex<Vec<Running>>);

impl Bridge {
    pub fn stop(&self) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }
}

fn tools(control: bool) -> Vec<Value> {
    let mut result = vec![];
    let mut add = |name: &str,
                   description: &str,
                   field: &str,
                   choices: &[&str],
                   required_field: bool| {
        let mut props = json!({"purpose":{"type":"string","maxLength":240,
            "description":"Optional short user-facing goal shown in the workbench activity bar."}});
        let mut required: Vec<&str> = vec![];
        if !field.is_empty() {
            props[field] = if choices.is_empty() {
                json!({"type":"string","minLength":1,"maxLength":240})
            } else {
                json!({"type":"string","enum":choices})
            };
            if required_field {
                required.push(field);
            }
        }
        if name == "insight_step" {
            props["stopId"] = json!({"type":"string","minLength":1,"maxLength":120,"description":"Optional optimistic-lock stopId from insight_session; defaults to the current halted stop."});
        }
        result.push(json!({"name":name,"description":description,
            "inputSchema":{"type":"object","additionalProperties":false,"properties":props,"required":required}}));
    };
    add(
        "insight_capabilities",
        "Inspect actual transport, target, available actions and RAM image fingerprints.",
        "",
        &[],
        false,
    );
    add(
        "insight_session",
        "Check the visible workspace, target, attachment, ELF and current stop state.",
        "",
        &[],
        false,
    );
    add(
        "insight_show",
        "Reveal a workbench panel without executing the target.",
        "panel",
        &[
            "code-disasm",
            "inspector",
            "watch-locals",
            "rtos-tasks",
            "probe-bridge",
            "elf-inspector",
        ],
        true,
    );
    add(
        "insight_snapshot",
        "Inspect the current halted Desktop snapshot and reveal its panel.",
        "view",
        &["registers", "stack", "locals"],
        true,
    );
    add(
        "insight_symbol",
        "Navigate to a defined function in the current ELF without running code.",
        "symbol",
        &[],
        true,
    );
    add(
        "insight_report",
        "Record a client conclusion (max 2048 characters) with supporting observations in the Desktop timeline. Does not execute code.",
        "finding",
        &[],
        true,
    );
    for (name, description) in [
        ("insight_rtos", "Read the stopped kernel, validated tasks, stack bounds and synchronization objects."),
        ("insight_fault", "Read trap/fault status registers, faulting instruction, source and stopped call stack."),
        ("insight_diagnose", "Inspect the current stop for stack range violations, thread list integrity and active exceptions."),
    ] {
        add(name, description, "stopId", &[], false);
    }
    if control {
        add(
            "insight_control",
            "Basic target execution control: halt, resume, or reset the attached target.",
            "action",
            &["halt", "resume", "reset"],
            true,
        );
        add(
            "insight_step",
            "Execute one step on the attached halted target. Returns caller, key registers and up to eight raw locals.",
            "mode",
            &["inst","sourceInto","over","out"],
            true,
        );
        let step = result.last().unwrap()["inputSchema"]["properties"].clone();
        result.push(json!({
            "name":"insight_until",
            "description":"Bounded execution to a line (file.c:line), function entry, or changed top-frame local. Defaults to maxSteps=16.",
            "inputSchema":{"type":"object","additionalProperties":false,
                "required":["kind","target"],
                "properties":{"purpose":step["purpose"],"stopId":step["stopId"],
                    "kind":{"type":"string","enum":["line","function","changed"]},
                    "target":{"type":"string","minLength":1,"maxLength":160},
                    "maxSteps":{"type":"integer","minimum":1,"maximum":64}}}
        }));
        result.push(json!({
            "name":"insight_plan",
            "description":"Execute 1-6 sequential steps. Optionally supply expectedPc per step to pause early on divergence.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["steps"],
            "properties":{"purpose":step["purpose"],"stopId":step["stopId"],
            "steps":{"type":"array","minItems":1,"maxItems":6,"items":{
                "type":"object","additionalProperties":false,"required":["mode"],
                "properties":{"purpose":step["purpose"],"mode":step["mode"],
                "expectedPc":{"type":"string","pattern":"^0x[0-9a-fA-F]{7}[02468aAcCeE]$"}}}}}}
        }));
    }
    result
}

fn authorized_tools(control: bool, hardware: bool) -> Vec<Value> {
    let mut catalog = tools(control);
    let report = &mut catalog
        .iter_mut()
        .find(|t| t["name"] == "insight_report")
        .unwrap()["inputSchema"]["properties"];
    report["finding"]["maxLength"] = json!(2048);
    report["category"] = json!({"type":"string","enum":["observation","hypothesis","verification","limitation","conclusion"]});
    let common = &catalog
        .iter()
        .find(|t| t["name"] == "insight_rtos")
        .unwrap()["inputSchema"]["properties"];
    let purpose = common["purpose"].clone();
    let stop = common["stopId"].clone();
    catalog.push(json!({
        "name":"insight_compare", "description":"Compare current stop with a retained stopId (fromStopId=current saves a baseline), or compare historical evidence IDs (fromEvidence & toEvidence).",
        "inputSchema":{"type":"object","additionalProperties":false,"required":[],
        "properties":{"purpose":purpose,"stopId":stop,"fromStopId":stop,"fromEvidence":{"type":"string","maxLength":64},"toEvidence":{"type":"string","maxLength":64}}}
    }));
    catalog
        .iter_mut()
        .find(|t| t["name"] == "insight_snapshot")
        .unwrap()["inputSchema"]["properties"]["stopId"] = stop.clone();
    for (name,description) in [
        ("insight_stack_usage","Per-task saved/live SP and stack bounds, sampled usage and fill estimates when available."),
        ("insight_batch","Read kernel, exception, diagnostics and call chain together at one stop.")
    ] {
        catalog.push(json!({"name":name,"description":description,"inputSchema":{"type":"object","additionalProperties":false,"required":[],"properties":{"purpose":purpose,"stopId":stop}}}));
    }
    let limit = json!({"type":"integer","minimum":1,"maximum":512});
    let offset = json!({"type":"integer","minimum":0,"maximum":1000000});
    catalog.push(json!({
        "name":"insight_source",
        "description":"Browse mounted source and ELF. target: files, symbols:substring, pc, function name, 0xPC or file:line. Page with offset and limit (1-512 lines, default 40). mixed includes disassembly.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["target"],
        "properties":{"purpose":purpose,"stopId":stop,"target":stop,"offset":offset,"limit":limit,"format":{"type":"string","enum":["source","mixed"]}}}
    }));
    catalog.push(json!({
        "name":"insight_evaluate",
        "description":"Evaluate 1-8 expressions at the current stop. Globals, struct.field, array[i], top frame expressions and registers. Pass thread ID and zero-based frame for saved locals, or a struct name for layout.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["expressions"],
        "properties":{"purpose":purpose,"stopId":stop,"thread":stop,"frame":{"type":"integer","minimum":0,"maximum":63},
        "expressions":{"type":"array","minItems":1,"maxItems":8,"items":stop}}}
    }));
    catalog.push(json!({
        "name":"insight_inspect",
        "description":"Resolve 0xADDRESS, pc, ELF symbol or global field. format memory: halted RAM, hex, ASCII and typed LE data (1-4096 bytes). code: ELF disassembly around address. resolve: owners, layout and source.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["target","format"],
        "properties":{"purpose":purpose,"stopId":stop,"target":stop,"format":{"type":"string","enum":["memory","code","resolve"]},
        "length":{"type":"integer","minimum":1,"maximum":4096},"scalar":{"type":"string","enum":["u8","i8","u16","i16","u32","i32","f32","f64"]}}}
    }));
    if hardware && control {
        catalog.push(json!({"name":"insight_health_monitor","description":"Monitor an exception entry function for one 1-90 second window (default 10000 ms). Compares halted samples and tick/task state.","inputSchema":{"type":"object","additionalProperties":false,"required":["target","counter"],"properties":{"purpose":purpose,"stopId":stop,"target":stop,"counter":stop,"timeoutMs":{"type":"integer","minimum":1000,"maximum":90000}}}}));
        let unsigned = json!({"type":"integer","minimum":0,"maximum":4294967295u64});
        let point = json!({"type":"object","additionalProperties":false,"required":["kind","target"],"properties":{"kind":{"type":"string","enum":["write","function","line","exception"]},"target":stop}});
        catalog.push(json!({
            "name":"insight_monitor","description":"Single native run with optional concurrent hardware points (also, up to 3). For kind=write pass a RAM scalar path or 0xADDRESS:SIZE directly with optional condition/maxEvents/value/mask/task/spBelow filters. Timeout 1-30000 ms (default 5000).",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["kind","target"],
            "properties":{"purpose":purpose,"stopId":stop,"target":stop,"also":{"type":"array","minItems":1,"maxItems":3,"items":point},"value":unsigned,"mask":unsigned,"task":unsigned,"spBelow":unsigned,"kind":{"type":"string","enum":["line","function","exception","write"]},"timeoutMs":{"type":"integer","minimum":1,"maximum":30000},"maxEvents":{"type":"integer","minimum":1,"maximum":1000},"condition":{"type":"string","enum":["any","count","after < before","after > before","after != before","after == before"]}}}
        }));
        catalog.push(json!({
            "name":"insight_watchpoint","description":"Prepare a write watchpoint token for a RAM scalar or 0xADDRESS:SIZE (optional; insight_run_until kind=write and insight_monitor also accept targets directly).",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["target"],
            "properties":{"purpose":purpose,"stopId":stop,"target":stop}}
        }));
        catalog.push(json!({
            "name":"insight_run_until","description":"Temporary hardware run (timeoutMs 1-30000, default 5000) to a line (file.c:line), function, exception handler, write target (RAM scalar or 0xADDR:SIZE), or prepared watchpoint token.",
            "inputSchema":{"type":"object","additionalProperties":false,"required":["kind","target"],
            "properties":{"purpose":purpose,"stopId":stop,"target":stop,"kind":{"type":"string","enum":["line","function","exception","write","watchpoint"]},"timeoutMs":{"type":"integer","minimum":1,"maximum":30000}}}
        }));
        if let Some(tool) = catalog.iter_mut().find(|t| t["name"] == "insight_until") {
            tool["description"] = json!("Reach a line (file.c:line), function entry or changed top-frame local. Defaults to strategy=auto (picks stepping, breakpoint or write watchpoint automatically) and maxSteps=16.");
            tool["inputSchema"]["properties"]["strategy"] = json!({"type":"string","enum":["step","hardware","auto"],
                "description":"Default auto when hardware run is available, otherwise step. maxSteps bounds source steps."});
        }
    }
    catalog
}

fn endpoint_tools(control: bool, hardware: bool, ram: bool) -> Vec<Value> {
    let mut catalog = authorized_tools(control, hardware);
    if control && ram {
        for (name,description) in [
            ("insight_restart","Reload the current RAM ELF image, verify and stop at main (Cortex-M images stay halted without starting)."),
            ("insight_download","Load a RAM image (by current or pinned SHA-256 fingerprint from insight_capabilities) and verify. Imported Cortex-M images stay halted without starting.")
        ] {
            let mut required: Vec<&str> = vec![];
            let mut props = json!({"purpose":{"type":"string","maxLength":240},"stopId":{"type":"string","maxLength":120}});
            if name == "insight_download" {
                required.push("image");
                props["image"] = json!({"type":"string","maxLength":64});
            }
            catalog.push(json!({"name":name,"description":description,"inputSchema":{"type":"object","additionalProperties":false,"properties":props,"required":required}}));
        }
    }
    catalog
}

fn validate_command(params: &Value, catalog: &[Value]) -> Result<Value, String> {
    let name = params["name"].as_str().ok_or("Missing tool name")?;
    let schema = &catalog
        .iter()
        .find(|t| t["name"] == name)
        .ok_or("Unknown or disabled Desktop tool (enable Full Debug mode in MCP settings if this is a control tool)")?["inputSchema"];
    let default_args = json!({});
    let args = match params.get("arguments") {
        None | Some(Value::Null) => &default_args,
        Some(other) => other,
    };
    check_fields(args, schema)?;
    if name == "insight_compare"
        && !matches!(
            (
                args.get("fromStopId"),
                args.get("fromEvidence"),
                args.get("toEvidence")
            ),
            (Some(_), None, None) | (None, Some(_), Some(_))
        )
    {
        return Err("Choose fromStopId or both fromEvidence and toEvidence".into());
    }
    if name == "insight_monitor"
        && args["kind"] != "write"
        && (["maxEvents", "condition", "value", "mask", "task", "spBelow"]
            .iter()
            .any(|k| args.get(k).is_some())
            || args["also"]
                .as_array()
                .is_some_and(|points| points.iter().any(|p| p["kind"] == "write")))
    {
        return Err("Event filters require kind=write".into());
    }
    Ok(json!({"name":name,"args":args}))
}

#[cfg(test)]
fn validated(params: &Value, catalog: &[Value]) -> Option<Value> {
    validate_command(params, catalog).ok()
}

// Validate the entire plan before dispatching even the first operation.
fn check_fields(args: &Value, schema: &Value) -> Result<(), String> {
    let args = args.as_object().ok_or("Expected an argument object")?;
    let fields = schema["properties"].as_object().ok_or("Missing schema")?;
    if args.keys().any(|key| !fields.contains_key(key)) {
        return Err(format!(
            "Unexpected argument; allowed: {}",
            fields.keys().cloned().collect::<Vec<_>>().join(", ")
        ));
    }
    for key in schema["required"]
        .as_array()
        .ok_or("Missing required fields")?
    {
        if !args.contains_key(key.as_str().unwrap_or_default()) {
            return Err(format!("Missing {key}"));
        }
    }
    for (key, value) in args {
        check_value(key, value, &fields[key])?;
    }
    Ok(())
}
fn check_value(key: &str, value: &Value, rule: &Value) -> Result<(), String> {
    if let Some(items) = rule.get("items") {
        let list = value
            .as_array()
            .ok_or_else(|| format!("{key} must be an array"))?;
        let min = rule["minItems"].as_u64().unwrap_or(1);
        let max = rule["maxItems"].as_u64().unwrap_or(0);
        if !(min..=max).contains(&(list.len() as u64)) {
            return Err(format!("{key} requires {min}–{max} items"));
        }
        for item in list {
            if items["type"] == "object" {
                check_fields(item, items)?;
            } else {
                check_value(key, item, items)?;
            }
        }
        return Ok(());
    }
    if rule["type"] == "integer" {
        let min = rule["minimum"].as_u64().unwrap_or(0);
        let max = rule["maximum"].as_u64().unwrap_or(0);
        if !value.as_u64().is_some_and(|n| (min..=max).contains(&n)) {
            return Err(format!("{key} must be an integer in {min}–{max}"));
        }
        return Ok(());
    }
    let value = value
        .as_str()
        .ok_or_else(|| format!("{key} must be a string"))?;
    if key == "expectedPc"
        && !(value.len() == 10
            && value.strip_prefix("0x").is_some_and(|v| {
                v.bytes().all(|c| c.is_ascii_hexdigit())
                    && u32::from_str_radix(v, 16).is_ok_and(|pc| pc & 1 == 0)
            }))
    {
        return Err("expectedPc requires an aligned 0xXXXXXXXX address".into());
    }
    if let Some(choices) = rule["enum"].as_array() {
        if !choices.iter().any(|v| v == value) {
            return Err(format!("Invalid {key}; choose from {}", rule["enum"]));
        }
    }
    let max = rule["maxLength"].as_u64().unwrap_or(240) as usize;
    let allow_newlines = matches!(key, "finding" | "purpose");
    let invalid_control =
        |c: char| c.is_control() && !(allow_newlines && matches!(c, '\n' | '\r' | '\t'));
    if key != "purpose" && value.trim().is_empty() {
        return Err(format!("{key} requires 1–{max} printable characters"));
    }
    if value.chars().count() > max || value.chars().any(invalid_control) {
        return Err(format!("{key} requires at most {max} printable characters"));
    }
    Ok(())
}

async fn dispatch(request: Value, endpoint: &Endpoint, peer: IpAddr) -> Option<Value> {
    let id = request["id"].clone();
    let error = |code: i32, message: &str| {
        Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
    };
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || !(id.is_null() || id.is_string() || id.is_number())
    {
        return error(-32600, "Invalid Request");
    }
    // Notifications can never trigger a hardware operation.
    if id.is_null() {
        return None;
    }
    let params = &request["params"];
    let result = match request["method"].as_str()? {
        "initialize" => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|v| VERSIONS.contains(v))
                .unwrap_or("2025-06-18");
            json!({"protocolVersion":version,"capabilities":{"tools":{}},
                "serverInfo":{"name":"probex-insight","version":env!("CARGO_PKG_VERSION")},
                "instructions":"Local ProbeX Insight debugger MCP. Start with insight_session to inspect the attached target and ELF. stopId and purpose are optional; omit stopId to target the current halted stop."})
        }
        "ping" => json!({}),

        "tools/list" => {
            let catalog = endpoint
                .catalog
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            json!({"tools": catalog})
        }
        "tools/call" => {
            let mut command = {
                let catalog = endpoint
                    .catalog
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match validate_command(params, &catalog) {
                    Ok(command) => command,
                    Err(message) => {
                        return Some(
                            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":message,"data":{"tool":params["name"],"executed":false,"schema":catalog.iter().find(|v|v["name"]==params["name"]).map(|v|&v["inputSchema"])}}}),
                        )
                    }
                }
            };
            command["peer"] = json!(peer);
            command["lan"] = json!(endpoint.lan);
            let reply = endpoint.call(command).await;
            json!({"isError":reply.get("error").is_some(),"content":[{"type":"text","text":reply.to_string()}]})
        }
        _ => return error(-32601, "Method not found"),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

fn stop_pause(reply: &Value, previous: &Value, expected: Option<&str>) -> Option<&'static str> {
    if reply["status"] != "halted"
        || reply["stopId"].as_str().is_none_or(str::is_empty)
        || (!previous.is_null() && reply["stopId"] == *previous)
    {
        Some("unconfirmed_stop")
    } else if expected.is_some_and(|pc| reply["pc"] != pc) {
        Some("unexpected_pc")
    } else if reply["stepCompleted"] != true {
        Some("interrupted")
    } else {
        None
    }
}

fn goal_stop(reply: &Value, previous: &Value, first: bool, last: bool) -> Option<&'static str> {
    if first
        && reply["already"] == true
        && (previous.is_null() || reply["stopId"] == *previous)
        && reply["status"] == "halted"
    {
        return Some("already_at_target");
    }
    if let Some(reason) = stop_pause(reply, previous, None) {
        return Some(reason);
    }
    if reply["goalState"] == "reached" {
        Some("reached")
    } else if reply["goalState"] == "write_stop" {
        Some("write_stop")
    } else if reply["goalState"] != "pending" {
        Some("scope_lost")
    } else if reply["strategy"] == "hardware" {
        Some("interrupted")
    } else if last {
        Some("step_limit")
    } else {
        None
    }
}

impl Endpoint {
    fn reserve_operation(
        &self,
        id: &str,
        answer: oneshot::Sender<Value>,
        timeout_secs: u64,
    ) -> bool {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(existing) = pending.as_ref() {
            // Reclaim a stuck orphaned operation whose caller already timed out
            // and whose hard grace period has expired so the endpoint never wedges.
            if existing.answer.is_closed() && Instant::now() >= existing.deadline {
                pending.take();
            } else {
                return false;
            }
        }
        *pending = Some(Pending {
            id: id.to_owned(),
            answer,
            claimed: false,
            deadline: Instant::now() + Duration::from_secs(timeout_secs.saturating_add(5)),
        });
        true
    }

    fn claim_operation(&self, id: &str) -> bool {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(job) = pending.as_mut() else {
            return false;
        };
        if job.claimed || job.id != id || job.answer.is_closed() {
            return false;
        }
        job.claimed = true;
        true
    }

    fn finish_operation(&self, id: &str, reply: Value) {
        let job = {
            let mut pending = self
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if pending.as_ref().is_some_and(|job| job.id == id) {
                pending.take()
            } else {
                None
            }
        };
        if let Some(job) = job {
            let _ = job.answer.send(reply);
        }
    }

    fn abandon_operation(&self, id: &str) {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if pending
            .as_ref()
            .is_some_and(|job| job.id == id && !job.claimed)
        {
            pending.take();
        }
    }

    fn update_catalog(&self, control: bool, hardware: bool, ram: bool) {
        let mut catalog = self
            .catalog
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *catalog = endpoint_tools(control, hardware, ram);
    }

    async fn call(&self, command: Value) -> Value {
        let Ok(_lease) = self.gate.try_lock() else {
            return json!({"error":"Desktop busy with another MCP request; retry shortly."});
        };
        match command["name"].as_str() {
            Some("insight_until") => return self.until_goal(command).await,
            Some("insight_plan") => {}
            _ => return self.operation(command).await,
        }
        let args = command["args"].clone();
        let Some(steps) = args["steps"].as_array() else {
            return json!({"error":"Invalid plan"});
        };
        let mut stop = args.get("stopId").cloned().unwrap_or(Value::Null);
        let mut stops = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        for (index, step) in steps.iter().enumerate() {
            let Some(mode) = step["mode"].as_str() else {
                return json!({"error":"Invalid plan step","stops":stops});
            };
            let expected = step
                .get("expectedPc")
                .and_then(Value::as_str)
                .map(str::to_ascii_lowercase);
            let mut step_args = json!({"mode": mode});
            if let Some(p) = step.get("purpose").and_then(Value::as_str) {
                step_args["purpose"] = json!(p);
            }
            if !stop.is_null() {
                step_args["stopId"] = stop.clone();
            }
            let request = json!({"name":"insight_step","peer":command["peer"],"lan":self.lan,
                "plan":{"purpose":args.get("purpose").and_then(Value::as_str).unwrap_or(""),"index":index+1,"total":steps.len(),"expectedPc":expected},
                "args":step_args});
            if tokio::time::Instant::now() >= deadline {
                return json!({"error":"Plan deadline exceeded; call insight_session to inspect current state.","stops":stops});
            }
            let Ok(reply) = tokio::time::timeout_at(deadline, self.operation(request)).await else {
                return json!({"error":"Plan timed out; call insight_session to inspect current state.","stops":stops});
            };
            if let Some(error) = reply.get("error") {
                return json!({"error":error,"stops":stops});
            }
            let reason = stop_pause(&reply, &stop, expected.as_deref());
            stop = reply["stopId"].clone();
            stops.push(reply);
            if let Some(reason) = reason {
                let mut out =
                    json!({"completed":false,"reason":reason,"stopId":stop,"stops":stops});
                if let Some(pc) = expected {
                    out["expectedPc"] = json!(pc);
                }
                return out;
            }
        }
        json!({"completed":true,"stopId":stop,"stops":stops})
    }

    async fn until_goal(&self, mut command: Value) -> Value {
        let limit = match command["args"].get("maxSteps") {
            None | Some(Value::Null) => 16,
            Some(v) => match v.as_u64() {
                Some(n) if (1..=64).contains(&n) => n,
                _ => return json!({"error":"Invalid goal limit (expected 1-64)"}),
            },
        };
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        let mut stops = Vec::new();
        for index in 1..=limit {
            if tokio::time::Instant::now() >= deadline {
                return json!({"error":"Goal deadline exceeded; call insight_session to inspect current state.","stops":stops});
            }
            command["index"] = json!(index);
            let Ok(reply) =
                tokio::time::timeout_at(deadline, self.operation(command.clone())).await
            else {
                return json!({"error":"Goal timed out; call insight_session to inspect current state.","stops":stops});
            };
            if let Some(error) = reply.get("error") {
                return json!({"error":error,"stops":stops});
            }
            let prev = command["args"]
                .get("stopId")
                .cloned()
                .unwrap_or(Value::Null);
            let reason = goal_stop(&reply, &prev, index == 1, index == limit);
            command["args"]["stopId"] = reply["stopId"].clone();
            let already = reply["already"] == true;
            if !already {
                stops.push(reply.clone());
            }
            if let Some(reason) = reason {
                return json!({"completed":matches!(reason,"reached"|"already_at_target"),"reason":reason,
                    "stopId":reply["stopId"],"current":reply,"stops":stops});
            }
        }
        json!({"error":"Goal did not complete","stops":stops})
    }

    async fn operation(&self, mut command: Value) -> Value {
        let timeout = match command["name"].as_str() {
            Some("insight_health_monitor") => 110,
            Some(
                "insight_monitor" | "insight_run_until" | "insight_download" | "insight_restart",
            ) => 50,
            _ => 30,
        };
        let (answer, rx) = oneshot::channel();
        let id = Uuid::new_v4().to_string();
        if !self.reserve_operation(&id, answer, timeout) {
            return json!({"error":"Desktop busy with another operation; retry shortly."});
        }
        let _guard = PendingGuard {
            endpoint: self,
            id: id.clone(),
        };
        command["id"] = json!(id);
        if self.events.send(command).is_err() {
            json!({"error":"Workbench unavailable"})
        } else {
            match tokio::time::timeout(Duration::from_secs(timeout), rx).await {
                Ok(Ok(value)) => value,
                _ => {
                    json!({"error":"Operation timed out; call insight_session to check current target state."})
                }
            }
        }
    }
    fn authorize(&self, req: &Request<impl Sized>) -> Result<(), StatusCode> {
        let h = req.headers();
        if h.get_all("host").iter().count() != 1
            || h.get("host")
                .and_then(|s| s.to_str().ok())
                .is_none_or(|s| !is_loopback_host(s, self.port))
            || h.get_all("origin")
                .iter()
                .any(|o| !o.to_str().is_ok_and(is_loopback_origin))
        {
            return Err(StatusCode::FORBIDDEN);
        }
        if let Some(expected) = &self.bearer {
            if h.get_all("authorization").iter().count() != 1
                || h.get("authorization")
                    .is_none_or(|s| !bool::from(s.as_bytes().ct_eq(expected.as_bytes())))
            {
                return Err(StatusCode::UNAUTHORIZED);
            }
        }
        if req.uri().path() != "/mcp" {
            return Err(StatusCode::NOT_FOUND);
        }
        if req.method() != hyper::Method::POST {
            return Err(StatusCode::METHOD_NOT_ALLOWED);
        }
        if !h
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|t| {
                t.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
        {
            return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
        }
        if h.get("mcp-protocol-version")
            .is_some_and(|v| !v.to_str().is_ok_and(|v| VERSIONS.contains(&v)))
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        Ok(())
    }
    fn admit(
        &self,
        req: &Request<impl Sized>,
        peer: IpAddr,
        _now: Instant,
    ) -> Result<(), StatusCode> {
        let mut stats = self
            .stats
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Err(code) = self.authorize(req) {
            stats.denied += 1;
            return Err(code);
        }
        stats.requests += 1;
        stats.peer = Some(peer);
        Ok(())
    }

    async fn handle(
        &self,
        req: Request<Incoming>,
        peer: IpAddr,
    ) -> Result<Response<Reply>, StatusCode> {
        self.admit(&req, peer, Instant::now())?;
        let body = Limited::new(req.into_body(), 65536)
            .collect()
            .await
            .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?
            .to_bytes();
        let request: Value = serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
        let id = request["id"].clone();
        let Some(response) = dispatch(request, self, peer).await else {
            return Err(StatusCode::ACCEPTED);
        };
        let payload = serialize_response(&id, response, MAX_RESPONSE_BYTES);
        Ok(Response::builder()
            .header("content-type", "application/json")
            .header("cache-control", "no-store")
            .body(Full::new(Bytes::from(payload)))
            .unwrap())
    }
}

async fn http(
    stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    endpoint: Arc<Endpoint>,
    peer: IpAddr,
) {
    let service = hyper::service::service_fn(|req| async {
        let response = endpoint.handle(req, peer).await.unwrap_or_else(|code| {
            Response::builder()
                .status(code)
                .body(Full::default())
                .unwrap()
        });
        Ok::<_, Infallible>(response)
    });
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .keep_alive(false)
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT);
    let _ = builder
        .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
        .await;
}

async fn serve(listener: TcpListener, endpoint: Arc<Endpoint>) {
    let mut clients = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            Some(_) = clients.join_next(), if !clients.is_empty()=>{},
            result=listener.accept(), if clients.len()<MAX_CLIENTS => match result {
                Ok((stream, peer)) => {
                    let endpoint=endpoint.clone();
                    clients.spawn(tokio::time::timeout(CONNECTION_TIMEOUT, async move {
                        http(stream,endpoint,peer.ip()).await;
                    }));
                }
                Err(error) => {
                    // Keep the listener alive instead of silently leaving an
                    // endpoint advertised while no client can connect.
                    eprintln!("MCP listener accept failed: {error}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    }
}

// Keep the IPC flags for older callers, but reject LAN before interface discovery or binding.
fn listener_ip(lan: bool, lan_control: bool) -> Result<Ipv4Addr, String> {
    if lan || lan_control {
        return Err("LAN MCP is disabled. Use loopback only.".into());
    }
    Ok(Ipv4Addr::LOCALHOST)
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Named Tauri permission flags and injected window state"
)]
pub async fn mcp_start(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Bridge>,
    control: bool,
    lan: Option<bool>,
    lan_control: Option<bool>,
    hardware: Option<bool>,
    ram: Option<bool>,
    port: Option<u16>,
    token: Option<String>,
    events: Channel<Value>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("Main window only".into());
    }
    let ip = listener_ip(lan.unwrap_or(false), lan_control.unwrap_or(false))?;
    let desired_port = port.unwrap_or(DEFAULT_PORT);
    let listener = TcpListener::bind((ip, desired_port))
        .await
        .map_err(|e| format!("Failed to bind 127.0.0.1:{desired_port}: {e}"))?;
    let local = listener.local_addr().map_err(|e| e.to_string())?;
    let authority = local.to_string();
    let bearer = token
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .map(|t| {
            if t.starts_with("Bearer ") {
                t
            } else {
                format!("Bearer {t}")
            }
        });
    let config = match &bearer {
        Some(header) => {
            json!({"url": format!("http://{authority}/mcp"), "headers": {"Authorization": header}})
        }
        None => json!({"url": format!("http://{authority}/mcp")}),
    };
    let hw = hardware.unwrap_or(control);
    let allow_ram = ram.unwrap_or(control);
    let endpoint = Arc::new(Endpoint {
        port: local.port(),
        bearer,
        catalog: std::sync::RwLock::new(endpoint_tools(control, hw, allow_ram)),
        events,
        pending: Arc::default(),
        gate: Arc::default(),
        stats: Mutex::default(),
        lan: false,
    });
    let mut running = state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    running.clear();
    let task = tauri::async_runtime::spawn(serve(listener, endpoint.clone()));
    running.push(Running { endpoint, task });
    Ok(json!({"configs":[config],"certificate":null,"port":local.port()}))
}

#[tauri::command]
pub fn mcp_update_policy(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Bridge>,
    control: bool,
    hardware: Option<bool>,
    ram: Option<bool>,
) -> bool {
    if window.label() != "main" {
        return false;
    }
    let running = state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Some(server) = running.first() else {
        return false;
    };
    server
        .endpoint
        .update_catalog(control, hardware.unwrap_or(control), ram.unwrap_or(control));
    true
}

#[tauri::command]
pub fn mcp_stats(window: tauri::WebviewWindow, state: tauri::State<'_, Bridge>) -> Vec<Value> {
    if window.label() != "main" {
        return vec![];
    }
    state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .iter()
        .map(|s| {
            json!(*s
                .endpoint
                .stats
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner))
        })
        .collect()
}

#[tauri::command]
pub fn mcp_stop(window: tauri::WebviewWindow, state: tauri::State<'_, Bridge>) {
    if window.label() == "main" {
        state.stop();
    }
}

#[tauri::command]
pub fn mcp_finish(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Bridge>,
    id: String,
    reply: Value,
) {
    if window.label() != "main" {
        return;
    }
    if let Some(running) = state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .first()
    {
        running.endpoint.finish_operation(&id, reply);
    }
}

#[tauri::command]
pub fn mcp_claim(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Bridge>,
    id: String,
) -> bool {
    if window.label() != "main" {
        return false;
    }
    let running = state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Some(server) = running.first() else {
        return false;
    };
    server.endpoint.claim_operation(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_can_start() {
        assert_eq!(listener_ip(false, false).unwrap(), Ipv4Addr::LOCALHOST);
        for (lan, control) in [(true, false), (true, true), (false, true)] {
            assert!(listener_ip(lan, control).is_err());
        }
    }

    fn test_endpoint() -> Endpoint {
        Endpoint {
            port: 8123,
            bearer: Some("Bearer example".into()),
            catalog: std::sync::RwLock::new(tools(false)),
            events: Channel::new(|_| panic!("Unexpected workbench command")),
            pending: Arc::default(),
            gate: Arc::default(),
            stats: Mutex::default(),
            lan: false,
        }
    }

    #[test]
    fn study_tools_validate_entire_group_and_reject_mixed_baselines() {
        let read = endpoint_tools(false, false, false);
        let run = endpoint_tools(true, true, false);
        let check = |name: &str, args: Value, catalog: &[Value]| {
            validated(&json!({"name":name,"arguments":args}), catalog).is_some()
        };
        let base = json!({});
        for name in ["insight_batch", "insight_stack_usage"] {
            assert!(check(name, base.clone(), &read));
        }
        let mut args = base.clone();
        args["view"] = json!("stack");
        assert!(check("insight_snapshot", args, &read));
        let mut compare = base.clone();
        compare["fromEvidence"] = json!("a");
        assert!(!check("insight_compare", compare.clone(), &read));
        compare["toEvidence"] = json!("b");
        assert!(check("insight_compare", compare.clone(), &read));
        compare["fromStopId"] = json!("s");
        assert!(!check("insight_compare", compare, &read));
        let mut health = json!({"target":"handler","timeoutMs":62000,"counter":"counter"});
        assert!(!check("insight_health_monitor", health.clone(), &read));
        assert!(check("insight_health_monitor", health.clone(), &run));
        health["timeoutMs"] = json!(90001);
        assert!(!check("insight_health_monitor", health, &run));
        let point = json!({"kind":"exception","target":"handler"});
        let mut group = json!({"target":"field","kind":"write","timeoutMs":1200,"also":[point],"value":0,"mask":4294967295u32});
        assert!(check("insight_monitor", group.clone(), &run));
        assert!(!check("insight_monitor", group.clone(), &read));
        for bad in [
            json!([]),
            json!([point, point, point, point]),
            json!([{"kind":"write"}]),
            json!([{"kind":"line","target":"a","extra":1}]),
        ] {
            group["also"] = bad;
            assert!(!check("insight_monitor", group.clone(), &run));
        }
    }

    #[test]
    fn scoped_ram_and_monitor() {
        let dl = json!({"name":"insight_download","arguments":{"image":"abc"}});
        let mut run = json!({"name":"insight_monitor","arguments":{"kind":"write","target":"state","timeoutMs":30000,"maxEvents":1000,"condition":"after < before"}});
        for c in [true, false] {
            for h in [true, false] {
                for r in [true, false] {
                    let catalog = endpoint_tools(c, h, r);
                    assert_eq!(validated(&dl, &catalog).is_some(), c && r);
                    assert_eq!(validated(&run, &catalog).is_some(), c && h);
                }
            }
        }
        run["arguments"]["kind"] = json!("line");
        assert!(validated(&run, &endpoint_tools(true, true, true)).is_none());
    }
    #[test]
    fn diagnostics_are_read_only_and_stop_is_optional() {
        for name in ["insight_rtos", "insight_fault", "insight_diagnose"] {
            let mut request = json!({"name":name,"arguments":{}});
            assert!(validated(&request, &tools(false)).is_some());
            request["arguments"]["stopId"] = json!("1/0/3/1/2");
            assert!(validated(&request, &tools(false)).is_some());
            request["arguments"]["address"] = json!(128);
            assert!(validated(&request, &tools(true)).is_none());
        }
    }

    #[test]
    fn permissions_and_parameters_are_checked_before_delivery() {
        let mut report = json!({"name":"insight_report","arguments":{"finding":"300 ms\nline 2"}});
        assert!(validated(&report, &tools(false)).is_some());
        report["arguments"]["finding"] = json!(" ");
        assert!(validated(&report, &tools(true)).is_none());
        let mut step = json!({"name":"insight_step","arguments":{"mode":"inst"}});
        assert!(validated(&step, &tools(false)).is_none());
        assert!(validated(&step, &tools(true)).is_some());
        let control = json!({"name":"insight_control","arguments":{"action":"halt"}});
        assert!(validated(&control, &tools(false)).is_none());
        assert!(validated(&control, &tools(true)).is_some());
        step["arguments"]["mode"] = json!("reset");
        assert!(validated(&step, &tools(true)).is_none());
        step["arguments"]["mode"] = json!("inst");
        step["arguments"]["repeat"] = json!("100");
        assert!(validated(&step, &tools(true)).is_none());
    }

    #[test]
    fn plans_require_control_and_expected_pc_is_optional() {
        let step = json!({"mode":"over"});
        let guarded = json!({"mode":"over","purpose":"call site","expectedPc":"0x00002C48"});
        let mut request = json!({"name":"insight_plan","arguments":{"steps":[step, guarded]}});
        assert!(validated(&request, &tools(false)).is_none());
        let catalog = tools(true);
        assert!(validated(&request, &catalog).is_some());
        for bad in [
            json!([]),
            json!(vec![step.clone(); 7]),
            json!([step, {}]),
            json!("step"),
        ] {
            request["arguments"]["steps"] = bad;
            assert!(validated(&request, &catalog).is_none());
        }
        request["arguments"]["steps"] = json!([step, guarded]);
        for (key, value) in [
            ("mode", "reset"),
            ("expectedPc", "0x00002c49"),
            ("expectedPc", "0x00000+42"),
            ("extra", "1"),
        ] {
            let mut bad = request.clone();
            bad["arguments"]["steps"][1][key] = json!(value);
            assert!(validated(&bad, &catalog).is_none());
        }
    }

    #[test]
    fn queries_are_read_only_bounded_and_stop_optional() {
        let catalog = authorized_tools(false, false);
        for (name, extra) in [
            (
                "insight_source",
                json!({"target":"pc","offset":0,"limit":96}),
            ),
            (
                "insight_evaluate",
                json!({"expressions":["a.b","x[1]"],"frame":0}),
            ),
            (
                "insight_inspect",
                json!({"target":"var","format":"memory","length":4096}),
            ),
        ] {
            let r = json!({"name":name,"arguments":extra});
            assert!(validated(&r, &catalog).is_some());
            for (key, bad) in [
                ("length", json!(4097)),
                ("offset", json!(-1)),
                ("expressions", json!(["bad\n"])),
                ("expressions", json!(vec!["x"; 9])),
                ("frame", json!(64)),
            ] {
                let mut invalid = r.clone();
                invalid["arguments"][key] = bad;
                assert!(validated(&invalid, &catalog).is_none());
            }
        }
    }

    #[test]
    fn trace_permissions_and_bounds() {
        let mut run = json!({"name":"insight_run_until","arguments":{"kind":"write","target":"counter","timeoutMs":5000}});
        let watch = json!({"name":"insight_watchpoint","arguments":{"target":"a.b"}});
        let compare = json!({"name":"insight_compare","arguments":{"fromStopId":"current"}});
        for (control, hardware) in [(false, false), (true, false), (false, true), (true, true)] {
            let catalog = authorized_tools(control, hardware);
            for tool in [&run, &watch] {
                assert_eq!(validated(tool, &catalog).is_some(), control && hardware);
            }
            assert!(validated(&compare, &catalog).is_some());
        }
        for bad in [json!(0), json!(30001), json!(1.5), json!("1")] {
            run["arguments"]["timeoutMs"] = bad;
            assert!(validated(&run, &authorized_tools(true, true)).is_none());
        }
    }

    #[test]
    fn hardware_goals_require_both_permissions_and_relax_max_steps() {
        let mut request = json!({"name":"insight_until","arguments":{"kind":"changed","target":"hz","strategy":"hardware"}});
        for (control, hardware) in [(false, false), (true, false), (false, true), (true, true)] {
            assert_eq!(
                validated(&request, &authorized_tools(control, hardware)).is_some(),
                control && hardware
            );
        }
        request["arguments"]["maxSteps"] = json!(10);
        assert!(validated(&request, &authorized_tools(true, true)).is_some());
        request["arguments"]["strategy"] = json!("auto");
        assert!(validated(&request, &authorized_tools(true, true)).is_some());
        assert!(validated(&request, &authorized_tools(true, false)).is_none());
        assert!(validated(&request, &authorized_tools(false, true)).is_none());
        let pending = json!({"status":"halted","stopId":"b","pc":"0x00000004","goalState":"pending","stepCompleted":true,"strategy":"hardware"});
        assert_eq!(
            goal_stop(&pending, &json!("a"), true, false),
            Some("interrupted")
        );
        request["arguments"]
            .as_object_mut()
            .unwrap()
            .remove("strategy");
        assert!(validated(&request, &authorized_tools(true, true)).is_some());
        let stop = json!({"status":"halted","stopId":"b","pc":"0x00000004","goalState":"write_stop","stepCompleted":true});
        assert_eq!(
            goal_stop(&stop, &json!("a"), true, true),
            Some("write_stop")
        );
    }

    #[test]
    fn goals_are_bounded_and_require_control() {
        let mut request = json!({"name":"insight_until","arguments":{"kind":"line","target":"main.c:20","maxSteps":64}});
        assert!(validated(&request, &tools(false)).is_none());
        let catalog = tools(true);
        assert!(validated(&request, &catalog).is_some());
        for bad in [json!(0), json!(65), json!(-1), json!(1.5), json!("3")] {
            request["arguments"]["maxSteps"] = bad;
            assert!(validated(&request, &catalog).is_none());
        }
        request["arguments"]["maxSteps"] = json!(1);
        request["arguments"]["kind"] = json!("resume");
        assert!(validated(&request, &catalog).is_none());
    }

    #[test]
    fn interruption_takes_precedence_over_goal_and_limit() {
        let old = json!("a");
        let mut reply = json!({"status":"halted","stopId":"b","pc":"0x00000004","stepCompleted":true,"goalState":"pending"});
        assert_eq!(goal_stop(&reply, &old, true, false), None);
        assert_eq!(goal_stop(&reply, &old, true, true), Some("step_limit"));
        reply["goalState"] = json!("scope_lost");
        assert_eq!(goal_stop(&reply, &old, false, true), Some("scope_lost"));
        reply["goalState"] = json!("reached");
        assert_eq!(goal_stop(&reply, &old, false, true), Some("reached"));
        reply["stepCompleted"] = json!(false);
        assert_eq!(goal_stop(&reply, &old, false, true), Some("interrupted"));
        let already = json!({"status":"halted","stopId":"a","already":true});
        assert_eq!(
            goal_stop(&already, &old, true, false),
            Some("already_at_target")
        );
        assert_eq!(
            goal_stop(&already, &Value::Null, true, false),
            Some("already_at_target")
        );
        assert_eq!(
            goal_stop(&already, &old, false, false),
            Some("unconfirmed_stop")
        );
    }

    #[test]
    fn matching_pc_alone_does_not_authorize_another_step() {
        let previous = json!("a");
        let pc = "0x00002c48";
        let mut reply = json!({"status":"halted","stopId":"b","pc":pc,"stepCompleted":true});
        assert_eq!(stop_pause(&reply, &previous, Some(pc)), None);
        assert_eq!(stop_pause(&reply, &Value::Null, None), None);
        assert_eq!(
            stop_pause(&reply, &previous, Some("0x00002c4c")),
            Some("unexpected_pc")
        );
        reply["stepCompleted"] = json!(false);
        assert_eq!(stop_pause(&reply, &previous, Some(pc)), Some("interrupted"));
        reply["stopId"] = previous.clone();
        assert_eq!(
            stop_pause(&reply, &previous, Some(pc)),
            Some("unconfirmed_stop")
        );
    }

    #[tokio::test]
    async fn a_plan_reserves_all_mcp_listeners_between_steps() {
        let local = test_endpoint();
        let mut remote = test_endpoint();
        remote.gate = local.gate.clone();
        let _lease = local.gate.lock().await;
        let reply = remote.call(json!({"name":"insight_session"})).await;
        assert!(reply["error"].as_str().is_some_and(|e| e.contains("busy")));
    }

    #[test]
    fn loopback_hosts_and_optional_auth_work_cleanly() {
        let ep = test_endpoint();
        let mut request = Request::post("/mcp")
            .header("host", "127.0.0.1:8123")
            .header("content-type", "application/json")
            .body(())
            .unwrap();
        assert_eq!(ep.authorize(&request), Err(StatusCode::UNAUTHORIZED));
        request
            .headers_mut()
            .insert("authorization", "Bearer example".parse().unwrap());
        assert!(ep.authorize(&request).is_ok());
        // localhost and loopback origins are allowed; external origins are blocked.
        request
            .headers_mut()
            .insert("host", "localhost:8123".parse().unwrap());
        assert!(ep.authorize(&request).is_ok());
        request
            .headers_mut()
            .insert("origin", "http://localhost:3000".parse().unwrap());
        assert!(ep.authorize(&request).is_ok());
        request
            .headers_mut()
            .insert("origin", "https://evil.example".parse().unwrap());
        assert_eq!(ep.authorize(&request), Err(StatusCode::FORBIDDEN));
        request.headers_mut().remove("origin");
        request
            .headers_mut()
            .insert("host", "evil.example:8123".parse().unwrap());
        assert_eq!(ep.authorize(&request), Err(StatusCode::FORBIDDEN));

        // When bearer is None (default loopback mode), Authorization is optional.
        let mut open_ep = test_endpoint();
        open_ep.bearer = None;
        let open_req = Request::post("/mcp")
            .header("host", "localhost:8123")
            .header("content-type", "application/json")
            .body(())
            .unwrap();
        assert!(open_ep.authorize(&open_req).is_ok());
    }

    #[test]
    fn hot_policy_update_switches_catalog_without_restart() {
        let ep = test_endpoint();
        assert!(!ep
            .catalog
            .read()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "insight_step"));
        ep.update_catalog(true, true, true);
        assert!(ep
            .catalog
            .read()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "insight_step"));
        assert!(ep
            .catalog
            .read()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "insight_control"));
        ep.update_catalog(false, false, false);
        assert!(!ep
            .catalog
            .read()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "insight_step"));
    }

    #[tokio::test]
    async fn claimed_work_keeps_slot_until_finish_or_expired_orphan() {
        let ep = test_endpoint();
        let (answer, rx) = oneshot::channel();
        assert!(ep.reserve_operation("first", answer, 30));
        let (second, _second_rx) = oneshot::channel();
        assert!(!ep.reserve_operation("second", second, 30));
        assert!(ep.claim_operation("first"));
        assert!(!ep.claim_operation("first"));
        ep.abandon_operation("first");
        assert!(ep.pending.lock().unwrap().is_some());
        let (while_running, _while_rx) = oneshot::channel();
        assert!(!ep.reserve_operation("while-running", while_running, 30));
        ep.finish_operation("first", json!({"ok":true}));
        assert_eq!(rx.await.unwrap()["ok"], true);
        assert!(ep.pending.lock().unwrap().is_none());

        // An expired orphaned claimed slot (caller dropped + past deadline) is reclaimed.
        let (orphan, orphan_rx) = oneshot::channel::<Value>();
        assert!(ep.reserve_operation("orphan", orphan, 30));
        assert!(ep.claim_operation("orphan"));
        drop(orphan_rx);
        ep.pending.lock().unwrap().as_mut().unwrap().deadline =
            Instant::now() - Duration::from_secs(1);
        let (reclaimed, _reclaimed_rx) = oneshot::channel();
        assert!(ep.reserve_operation("reclaimed", reclaimed, 30));
        ep.abandon_operation("reclaimed");
        assert!(ep.pending.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn malformed_nested_arguments_return_errors_without_panicking() {
        let ep = test_endpoint();
        for bad in [
            json!({"name":"insight_plan","peer":"127.0.0.1","args":{"steps":"bad"}}),
            json!({"name":"insight_plan","peer":"127.0.0.1","args":{"steps":[{}]}}),
            json!({"name":"insight_until","peer":"127.0.0.1","args":{"maxSteps":"bad"}}),
            json!({"name":"insight_until","peer":"127.0.0.1","args":{"maxSteps":0}}),
            json!({"name":"insight_until","peer":"127.0.0.1","args":{"maxSteps":65}}),
        ] {
            let reply = ep.call(bad).await;
            assert!(reply.get("error").is_some(), "{reply}");
        }
        assert!(ep.pending.lock().unwrap().is_none());
    }

    #[test]
    fn oversized_responses_become_jsonrpc_errors() {
        let id = json!(7);
        let small = serialize_response(&id, json!({"jsonrpc":"2.0","id":7,"result":{}}), 1024);
        assert!(small.contains("\"result\""));
        let large = serialize_response(
            &id,
            json!({"jsonrpc":"2.0","id":7,"result":{"text":"x".repeat(200)}}),
            64,
        );
        let parsed: Value = serde_json::from_str(&large).unwrap();
        assert_eq!(parsed["id"], 7);
        assert_eq!(parsed["error"]["code"], -32000);
    }

    #[tokio::test]
    async fn catalogue_changes_are_visible_on_relist_not_push() {
        let ep = test_endpoint();
        let call = |method: &str| json!({"jsonrpc":"2.0","id":1,"method":method,"params":{}});
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let init = dispatch(call("initialize"), &ep, peer).await.unwrap();
        assert_eq!(init["result"]["capabilities"]["tools"], json!({}));
        let before = dispatch(call("tools/list"), &ep, peer).await.unwrap();
        ep.update_catalog(true, true, true);
        let after = dispatch(call("tools/list"), &ep, peer).await.unwrap();
        assert!(
            after["result"]["tools"].as_array().unwrap().len()
                > before["result"]["tools"].as_array().unwrap().len()
        );
    }

    #[tokio::test]
    async fn notifications_never_execute_tools() {
        let ep = test_endpoint();
        let peer = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let mut request = json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"insight_session","arguments":{"purpose":"check"}}});
        assert!(dispatch(request.clone(), &ep, peer).await.is_none());
        request["id"] = json!(12);
        request["params"]["name"] = json!("flash");
        let reply = dispatch(request, &ep, peer).await.unwrap();
        assert_eq!(reply["id"], 12);
        assert_eq!(reply["error"]["code"], -32602);
    }
}
