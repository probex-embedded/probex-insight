// SPDX-License-Identifier: BSD-3-Clause

//! Stateful decoding of ProbeX CPU trace records supplied by an RTT/trace consumer.

use serde_json::{json, Value};

use crate::{
    parse,
    state::McpContext,
    tools::{ToolAnnotations, ToolError, ToolSpec},
};

pub fn spec() -> ToolSpec {
    ToolSpec {
        name: "probex_cpu_trace",
        description: "Feed fixed-size ProbeX CPU trace records and return task/ISR events with sequence-gap statistics. Use this with probex_monitor RTT bytes or a target trace consumer.",
        input_schema: json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["feed", "stats", "reset"],
                    "default": "stats"
                },
                "data_hex": { "type": "string", "description": "Raw CPU trace bytes as hex" },
                "data_base64": { "type": "string", "description": "Raw CPU trace bytes as base64" }
            },
            "required": ["action"]
        }),
        annotations: ToolAnnotations::read_only(),
    }
}

pub fn handle(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let action = parse::opt_str(args, "action").unwrap_or("stats");
    match action {
        "reset" => {
            ctx.cpu_trace.reset();
            Ok(json!({"state": "reset", "stats": ctx.cpu_trace.stats()}))
        }
        "stats" => Ok(json!({"state": "ready", "stats": ctx.cpu_trace.stats()})),
        "feed" => {
            let bytes = match (args.get("data_hex"), args.get("data_base64")) {
                (Some(Value::String(hex)), None) => parse::decode_hex(hex, "data_hex")?,
                (None, Some(Value::String(base64))) => parse::decode_base64(base64, "data_base64")?,
                (Some(_), Some(_)) => {
                    return Err(ToolError::invalid_params(
                        "provide only one of data_hex or data_base64",
                    ))
                }
                _ => {
                    return Err(ToolError::invalid_params(
                        "feed requires data_hex or data_base64",
                    ))
                }
            };
            let events = ctx.cpu_trace.feed(&bytes);
            Ok(json!({
                "state": "decoded",
                "input_bytes": bytes.len(),
                "events": events,
                "stats": ctx.cpu_trace.stats(),
            }))
        }
        _ => Err(ToolError::invalid_params(
            "action must be feed, stats, or reset",
        )),
    }
}
