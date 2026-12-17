// SPDX-License-Identifier: BSD-3-Clause

use probex_proto::GPIO_TUNNEL_VERSION;
use probex_runtime::{
    GpioBias, GpioChipSelect, GpioEdge, GpioLeaseConfig, GpioPinMode, GpioRunRequest,
    GpioSpiConfig, GpioStepRequest,
};
use serde_json::{json, Value};

use super::{ToolAnnotations, ToolError, ToolSpec};
use crate::{parse, state::McpContext};

pub(super) fn spec() -> ToolSpec {
    ToolSpec {
        name: "probex_gpio",
        description: "Discover and open a numbered GPIO instance, with one physical pin per instance. Use gpio_session to read the pin, run timed operations and retrieve timestamped results. Optional SPI settings let a sequence drive the pin and send SPI data.",
        input_schema: json!({
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {"enum": ["capabilities","open","config","read","renew","run","result","cancel","release","close"]},
                "probe": {"type": "string"},
                "instance": {"type":"integer","minimum":0,"maximum":31,"description":"GPIO instance required by open and optional for capabilities."},
                "gpio_session": {"type":"integer","minimum":1},
                "lease_ms": {"type":"integer","minimum":1,"default":5000},
                "spi_hz": {"type":"integer","minimum":1},
                "spi_instance": {"type":"integer","minimum":0,"maximum":7,"default":0},
                "spi_mode": {"type":"integer","minimum":0,"maximum":3,"default":0},
                "mode":{"enum":["input","push_pull","open_drain"]},
                "bias":{"enum":["none","pull_up","pull_down"]},
                "initial":{"type":"integer","minimum":0,"maximum":1},
                "rising":{"type":"boolean"},
                "falling":{"type":"boolean"},
                "debounce_us": {"type":"integer","minimum":0},
                "op_id": {"type":"integer","minimum":1,"description":"Required for run, result and cancel. Retain the same ID when retrying an identical operation."},
                "timeout_us":{"type":"integer","minimum":1},
                "expires_tick":{"type":["integer","string"]},
                "steps":{"type":"array","items":{"type":"object","required":["op"],"properties":{
                    "op":{"enum":["set","sample","delay","pulse","wait_level","wait_edge","delay_ticks","spi_tx"]},
                    "level":{"type":"integer","minimum":0,"maximum":1,"description":"Physical level for set, pulse or wait_level."},
                    "duration_us":{"type":"integer","minimum":1},
                    "stable_us":{"type":"integer","minimum":0},
                    "timeout_us":{"type":"integer","minimum":1},
                    "ticks":{"type":"integer","minimum":1},
                    "edge":{"enum":["rising","falling","either"]},
                    "since":{"type":["integer","string"],"description":"0 for arming, positive prior step number (one-based), or 'now'."},
                    "cs":{"enum":["single","begin","continue","end"]},
                    "tx_hex":{"type":"string"}
                }}},
                "require_hw":{"type":"boolean","default":false},
                "kind":{"enum":["steps","edges","execution"],"default":"steps"},
                "cursor":{"type":"integer","minimum":0},
                "max_records":{"type":"integer","minimum":0,"default":32}
            }
        }),
        annotations: ToolAnnotations::control(true, false),
    }
}

fn text<'a>(arg: &'a Value, key: &str, default: &'a str) -> Result<&'a str, ToolError> {
    arg.get(key)
        .map_or(Ok(default), |_| parse::req_str(arg, key))
}

fn flag(args: &Value, key: &str) -> Result<bool, ToolError> {
    match args.get(key) {
        None => Ok(false),
        Some(value) => value
            .as_bool()
            .ok_or_else(|| ToolError::invalid_params(format!("{key} must be boolean"))),
    }
}

fn mode(args: &Value) -> Result<GpioPinMode, ToolError> {
    match parse::req_str(args, "mode")? {
        "input" => Ok(GpioPinMode::Input),
        "push_pull" => Ok(GpioPinMode::PushPull),
        "open_drain" => Ok(GpioPinMode::OpenDrain),
        _ => Err(ToolError::invalid_params("invalid pin mode")),
    }
}

fn bias(args: &Value) -> Result<GpioBias, ToolError> {
    match text(args, "bias", "none")? {
        "none" => Ok(GpioBias::None),
        "pull_up" => Ok(GpioBias::PullUp),
        "pull_down" => Ok(GpioBias::PullDown),
        _ => Err(ToolError::invalid_params("invalid pin bias")),
    }
}

fn open(ctx: &mut McpContext, args: &Value, capabilities_only: bool) -> Result<Value, ToolError> {
    let instance = parse::opt_u8(args, "instance")?;
    if !capabilities_only && instance.is_none() {
        return Err(ToolError::invalid_params("open requires a GPIO instance"));
    }
    let probe = ctx
        .probe_or_default(Some(text(args, "probe", "")?))
        .to_owned();

    if capabilities_only {
        let caps = ctx
            .client
            .gpio_capabilities(&probe)
            .map_err(ToolError::from_client)?;
        let instances: Vec<_> = caps
            .iter()
            .filter(|caps| instance.is_none_or(|id| id == caps.instance))
            .collect();
        let (major, minor) = GPIO_TUNNEL_VERSION;
        return Ok(json!({
            "supported":!instances.is_empty(),
            "version":(!caps.is_empty()).then(|| format!("{major}.{minor}")),
            "instances":instances,
        }));
    }

    let mode = mode(args)?;
    let initial =
        parse::opt_u8(args, "initial")?.unwrap_or(u8::from(mode == GpioPinMode::OpenDrain));
    if initial > 1 {
        return Err(ToolError::invalid_params("initial must be 0 or 1"));
    }
    let spi_hz = parse::opt_u32(args, "spi_hz")?;
    let spi_mode = parse::opt_u8(args, "spi_mode")?.unwrap_or(0);
    let spi_instance = parse::opt_u8(args, "spi_instance")?.unwrap_or(0);
    let receipt = ctx
        .client
        .gpio_lease(
            &probe,
            instance.unwrap(),
            GpioLeaseConfig {
                lease_ms: parse::opt_u32(args, "lease_ms")?.unwrap_or(5000),
                mode,
                bias: bias(args)?,
                initial: initial == 1,
                spi: spi_hz.map(|hz| GpioSpiConfig {
                    instance: spi_instance,
                    hz,
                    mode: spi_mode,
                }),
            },
        )
        .map_err(ToolError::from_client)?;
    Ok(json!(receipt))
}

fn submit(ctx: &mut McpContext, gpio_session: u32, args: &Value) -> Result<Value, ToolError> {
    let op_id = parse::req_u32(args, "op_id")?;
    let mut rising = flag(args, "rising")?;
    let mut falling = flag(args, "falling")?;
    let items = args
        .get("steps")
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
        .ok_or_else(|| ToolError::invalid_params("GPIO steps are missing"))?;
    let require_hw = args
        .get("require_hw")
        .map(|value| {
            value
                .as_bool()
                .ok_or_else(|| ToolError::invalid_params("require_hw must be boolean"))
        })
        .transpose()?
        .unwrap_or(false);
    let mut steps = Vec::with_capacity(items.len());
    for item in items {
        let timeout_us = parse::opt_u32(item, "timeout_us")?.unwrap_or(0);
        let op = parse::req_str(item, "op")?;
        let level = |item: &Value| -> Result<bool, ToolError> {
            match parse::opt_u8(item, "level")? {
                Some(0) => Ok(false),
                Some(1) => Ok(true),
                _ => Err(ToolError::invalid_params(
                    "step requires a physical level of 0 or 1",
                )),
            }
        };
        let step = match op {
            "set" => GpioStepRequest::Set {
                level: level(item)?,
                timeout_us,
            },
            "sample" => GpioStepRequest::Sample { timeout_us },
            "delay" => GpioStepRequest::Delay {
                duration_us: parse::req_u32(item, "duration_us")?,
                timeout_us,
            },
            "pulse" => GpioStepRequest::Pulse {
                level: level(item)?,
                duration_us: parse::req_u32(item, "duration_us")?,
                timeout_us,
            },
            "wait_level" => GpioStepRequest::WaitLevel {
                level: level(item)?,
                stable_us: parse::opt_u32(item, "stable_us")?.unwrap_or(0),
                timeout_us,
            },
            "wait_edge" => {
                let edge = match text(item, "edge", "either")? {
                    "rising" => GpioEdge::Rising,
                    "falling" => GpioEdge::Falling,
                    "either" => GpioEdge::Either,
                    _ => return Err(ToolError::invalid_params("invalid edge direction")),
                };
                rising |= matches!(edge, GpioEdge::Rising | GpioEdge::Either);
                falling |= matches!(edge, GpioEdge::Falling | GpioEdge::Either);
                GpioStepRequest::WaitEdge {
                    edge,
                    since: if item.get("since").and_then(Value::as_str) == Some("now") {
                        u32::MAX
                    } else {
                        parse::opt_u32(item, "since")?.unwrap_or(0)
                    },
                    timeout_us,
                }
            }
            "delay_ticks" => GpioStepRequest::DelayTicks {
                ticks: parse::req_u32(item, "ticks")?,
                timeout_us,
            },
            "spi_tx" => {
                let cs = match text(item, "cs", "single")? {
                    "single" => GpioChipSelect::Single,
                    "begin" => GpioChipSelect::Begin,
                    "continue" => GpioChipSelect::Continue,
                    "end" => GpioChipSelect::End,
                    _ => return Err(ToolError::invalid_params("invalid SPI chip select action")),
                };
                GpioStepRequest::SpiTx {
                    cs,
                    tx: parse::decode_hex(text(item, "tx_hex", "")?, "tx_hex")?,
                    timeout_us,
                }
            }
            _ => return Err(ToolError::invalid_params("unsupported GPIO step")),
        };
        steps.push(step);
    }
    ctx.client
        .gpio_write(
            gpio_session,
            GpioRunRequest {
                op_id,
                timeout_us: parse::req_u32(args, "timeout_us")?,
                rising,
                falling,
                debounce_us: parse::opt_u32(args, "debounce_us")?.unwrap_or(0),
                steps,
                require_hw,
            },
        )
        .map_err(ToolError::from_client)?;
    Ok(json!({"op_id":op_id,"accepted":true}))
}

pub(super) fn handle(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let action = parse::req_str(args, "action")?;
    if matches!(action, "capabilities" | "open") {
        return open(ctx, args, action == "capabilities");
    }

    let id = parse::req_u32(args, "gpio_session")?;
    match action {
        "config" => {
            let mode = mode(args)?;
            let initial =
                parse::opt_u8(args, "initial")?.unwrap_or(u8::from(mode == GpioPinMode::OpenDrain));
            if initial > 1 {
                return Err(ToolError::invalid_params("initial must be 0 or 1"));
            }
            let lease = ctx
                .client
                .gpio_config(
                    id,
                    parse::opt_u32(args, "lease_ms")?.unwrap_or(5000),
                    mode,
                    bias(args)?,
                    initial == 1,
                )
                .map_err(ToolError::from_client)?;
            Ok(json!(lease))
        }
        "read" => Ok(json!(ctx
            .client
            .gpio_read(id)
            .map_err(ToolError::from_client)?)),
        "renew" => {
            let tick = parse::req_u64(args, "expires_tick")?;
            let (now_tick, expires_tick) = ctx
                .client
                .gpio_renew(id, tick)
                .map_err(ToolError::from_client)?;
            Ok(json!({"now_tick":now_tick,"expires_tick":expires_tick}))
        }
        "run" => submit(ctx, id, args),
        "result" => {
            let kind = match text(args, "kind", "steps")? {
                "steps" => 0,
                "edges" => 1,
                "execution" => 2,
                _ => return Err(ToolError::invalid_params("invalid GPIO result kind")),
            };
            let result = ctx
                .client
                .gpio_result(
                    id,
                    parse::req_u32(args, "op_id")?,
                    kind,
                    parse::opt_u16(args, "cursor")?.unwrap_or(0),
                    parse::opt_u16(args, "max_records")?.unwrap_or(32),
                )
                .map_err(ToolError::from_client)?;
            Ok(json!(result))
        }
        "cancel" => {
            let op = parse::req_u32(args, "op_id")?;
            ctx.client
                .gpio_cancel(id, op)
                .map_err(ToolError::from_client)?;
            Ok(json!({"op_id":op,"cancel_requested":true}))
        }
        "release" | "close" => {
            let receipt = ctx
                .client
                .gpio_release(id, action == "close")
                .map_err(ToolError::from_client)?;
            Ok(json!(receipt))
        }
        _ => Err(ToolError::invalid_params("unknown GPIO action")),
    }
}
