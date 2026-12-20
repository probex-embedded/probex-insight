// SPDX-License-Identifier: BSD-3-Clause

use std::io::{BufWriter, Write};
use std::path::Path;

use probex_core::{SpiChipSelect, SpiConfig, SpiPhasedReadCapabilities, SpiRequest, SpiStep};
use serde_json::{json, Value};

use crate::parse;
use crate::state::McpContext;
use crate::tools::{ToolAnnotations, ToolError, ToolSpec};

const MAX_STEPS: usize = 64;
const MAX_REPEAT: usize = 256;

pub(super) fn spec() -> ToolSpec {
    ToolSpec {
        name: "probex_spi",
        description: "Query SPI tunnel capabilities or execute an ordered SPI sequence (DMA, phased multi-lane flash, held CS#, full duplex, config pins, or repeat+output_file capture).",
        input_schema: json!({
            "type": "object",
            "properties": {
                "action": { "enum": ["capabilities", "execute"], "default": "capabilities" },
                "probe": { "type": "string" },
                "instance": { "type": "integer", "minimum": 0, "maximum": 7 },
                "clock_hz": { "type": ["integer", "string"] },
                "configurations": {
                    "type": "array", "minItems": 1, "maxItems": 8,
                    "items": {
                        "type": "object", "required": ["instance", "clock_hz"], "additionalProperties": false,
                        "properties": {
                            "instance": { "type": "integer", "minimum": 0, "maximum": 7 },
                            "clock_hz": { "type": ["integer", "string"] },
                            "mode": { "type": "integer", "minimum": 0, "maximum": 3 }
                        }
                    }
                },
                "mode": { "type": "integer", "minimum": 0, "maximum": 3, "default": 0 },
                "repeat": { "type": "integer", "minimum": 1, "maximum": MAX_REPEAT, "default": 1, "description": "Repeat count (>1 requires output_file and nonzero RX)." },
                "output_file": { "type": "string" },
                "steps": {
                    "type": "array", "minItems": 1, "maxItems": MAX_STEPS,
                    "items": { "oneOf": [
                        {
                            "type": "object", "required": ["op"], "additionalProperties": false,
                            "properties": {
                                "op": { "const": "transfer" },
                                "instance": { "type": "integer", "minimum": 0, "maximum": 7 },
                                "cs": { "enum": ["single", "begin", "continue", "end", "unselected"], "default": "single" },
                                "tx_hex": { "type": "string" },
                                "rx_len": { "type": "integer", "minimum": 0 },
                                "duplex": { "type": "boolean", "default": false }
                            }
                        },
                        {
                            "type": "object",
                            "required": ["op", "command", "data_lanes", "tx_hex"],
                            "additionalProperties": false,
                            "properties": {
                                "op": { "const": "write_phased" },
                                "instance": { "type": "integer", "minimum": 0, "maximum": 7 },
                                "command": { "type": ["integer", "string"] },
                                "address_hex": { "type": "string" },
                                "mode_hex": { "type": "string" },
                                "address_lanes": { "enum": [1, 2, 4], "default": 1 },
                                "data_lanes": { "enum": [1, 2, 4] },
                                "dummy_clocks": { "type": "integer", "minimum": 0, "default": 0 },
                                "tx_hex": { "type": "string", "minLength": 2 }
                            }
                        },
                        {
                            "type": "object",
                            "required": ["op", "command", "address_hex", "address_lanes", "data_lanes", "rx_len"],
                            "additionalProperties": false,
                            "properties": {
                                "op": { "const": "read_phased" },
                                "instance": { "type": "integer", "minimum": 0, "maximum": 7 },
                                "command": { "type": ["integer", "string"] },
                                "address_hex": { "type": "string" },
                                "mode_hex": { "type": "string" },
                                "address_lanes": { "enum": [1, 2, 4] },
                                "data_lanes": { "enum": [1, 2, 4] },
                                "dummy_clocks": { "type": "integer", "minimum": 0, "default": 0 },
                                "rx_len": { "type": "integer", "minimum": 1 }
                            }
                        },
                        {
                            "type": "object", "required": ["op"], "additionalProperties": false,
                            "properties": {
                                "op": { "const": "config_io" },
                                "instance": { "type": "integer", "minimum": 0, "maximum": 7 },
                                "reset": { "enum": ["low", "release"] }
                            }
                        }
                    ]}
                }
            }
        }),
        annotations: ToolAnnotations::control(true, false),
    }
}

pub(super) fn handle(ctx: &McpContext, args: &Value) -> Result<Value, ToolError> {
    let probe = ctx.probe_or_default(optional_string(args, "probe")?);
    match optional_string(args, "action")?.unwrap_or("capabilities") {
        "capabilities" => {
            let caps = ctx
                .client
                .spi_capabilities(probe)
                .map_err(ToolError::from_client)?;
            let wanted = parse::opt_u8(args, "instance")?;
            let version = caps.first().map(|caps| format!("1.{}", caps.minor_version));
            let instances: Vec<_> = caps
                .into_iter()
                .filter(|caps| wanted.is_none_or(|instance| instance == caps.instance))
                .map(|caps| json!({
                    "instance": caps.instance,
                    "modes": (0..=3).filter(|mode| caps.mode_mask & (1 << mode) != 0).collect::<Vec<_>>(),
                    "min_hz": caps.min_hz,
                    "max_hz": caps.max_hz,
                    "max_tx": caps.max_tx,
                    "max_rx": caps.max_rx,
                    "dma": caps.flags & 1 != 0,
                    "held_cs": caps.flags & 2 != 0,
                    "full_duplex": caps.flags & 4 != 0,
                    "config_gpio": caps.flags & 8 != 0,
                    "phased_read": caps.phased_read.map(phase_limits),
                    "phased_write": caps.phased_write.map(phase_limits),
                }))
                .collect();
            Ok(json!({
                "probe": probe,
                "supported": !instances.is_empty(),
                "tunnel": 0x11,
                "version": version,
                "instances": instances,
            }))
        }
        "execute" => execute(ctx, probe, args),
        _ => Err(ToolError::invalid_params(
            "SPI action must be capabilities or execute",
        )),
    }
}

fn execute(ctx: &McpContext, probe: &str, args: &Value) -> Result<Value, ToolError> {
    let clock_hz = parse::opt_u32(args, "clock_hz")?;
    let default_instance = parse::opt_u8(args, "instance")?.unwrap_or(0);
    let mode = parse::opt_u8(args, "mode")?.unwrap_or(0);
    let output_file = optional_string(args, "output_file")?
        .map(|path| super::paths::validate_output_path(ctx, path))
        .transpose()?;
    let repeat = usize::from(parse::opt_u16(args, "repeat")?.unwrap_or(1));
    if !(1..=MAX_REPEAT).contains(&repeat) {
        return Err(ToolError::invalid_params(format!(
            "repeat must be between 1 and {MAX_REPEAT}"
        )));
    }
    let steps = args
        .get("steps")
        .and_then(Value::as_array)
        .filter(|steps| (1..=MAX_STEPS).contains(&steps.len()))
        .ok_or_else(|| {
            ToolError::invalid_params(format!("steps must contain 1 to {MAX_STEPS} entries"))
        })?
        .iter()
        .map(|step| {
            Ok(SpiRequest {
                instance: parse::opt_u8(step, "instance")?.unwrap_or(default_instance),
                step: parse_step(step)?,
            })
        })
        .collect::<Result<Vec<_>, ToolError>>()?;
    let mut configs = Vec::new();
    if let Some(value) = args.get("configurations") {
        let entries = value
            .as_array()
            .filter(|v| (1..=8).contains(&v.len()))
            .ok_or_else(|| {
                ToolError::invalid_params("configurations must contain 1 to 8 entries")
            })?;
        for entry in entries {
            let instance = parse::opt_u8(entry, "instance")?
                .ok_or_else(|| ToolError::invalid_params("configuration needs an instance"))?;
            if configs
                .iter()
                .any(|config: &SpiConfig| config.instance == instance)
                || !steps.iter().any(|request| request.instance == instance)
            {
                return Err(ToolError::invalid_params(
                    "each configuration must name one distinct, used instance",
                ));
            }
            configs.push(SpiConfig {
                instance,
                max_hz: parse::req_u32(entry, "clock_hz")?,
                mode: parse::opt_u8(entry, "mode")?.unwrap_or(mode),
            });
        }
    }
    for request in &steps {
        if !configs
            .iter()
            .any(|config| config.instance == request.instance)
        {
            configs.push(SpiConfig {
                instance: request.instance,
                max_hz: clock_hz.ok_or_else(|| {
                    ToolError::invalid_params(format!(
                        "missing clock_hz for SPI instance {}",
                        request.instance
                    ))
                })?,
                mode,
            });
        }
    }
    if repeat > 1 {
        let path = output_file
            .ok_or_else(|| ToolError::invalid_params("repeat above one requires output_file"))?;
        return execute_repeated(ctx, probe, &configs, &steps, repeat, &path);
    }
    let result = ctx
        .client
        .spi_execute(probe, &configs, &steps)
        .map_err(ToolError::from_client)?;
    let completed = result.responses.len();
    let output_file =
        output_file.filter(|_| result.step_error.is_none() && result.close_error.is_none());
    let mut received = Vec::new();
    let responses = steps
        .iter()
        .zip(&result.responses)
        .map(|(step, bytes)| {
            let op = match &step.step {
                SpiStep::Transfer { .. } => "transfer",
                SpiStep::ReadPhased { .. } => "read_phased",
                SpiStep::WritePhased { tx, .. } => {
                    return json!({ "op": "write_phased", "instance": step.instance, "tx_len": tx.len() });
                }
                SpiStep::ConfigIo(_) => return json!({ "op": "config_io", "instance": step.instance, "cdone": bytes[0] != 0 }),
            };
            if output_file.is_some() {
                let offset = received.len();
                received.extend_from_slice(bytes);
                json!({ "op": op, "instance": step.instance, "rx_offset": offset, "rx_len": bytes.len() })
            } else {
                json!({ "op": op, "instance": step.instance, "rx_hex": parse::encode_hex(bytes) })
            }
        })
        .collect::<Vec<_>>();
    let mut receipt = json!({
        "probe": probe,
        "actual_hz": single_clock(&result.clocks),
        "clocks": clocks(&result.clocks),
        "completed": completed,
        "responses": responses,
        "close_error": result.close_error.as_ref().map(ToString::to_string),
    });
    if let Some(error) = result.step_error {
        receipt["unconfirmed_steps"] = json!(result.unconfirmed_steps);
        return Err(ToolError::runtime(
            "spi_step_failed",
            format!("step {completed}: {error}"),
            None,
        )
        .with_receipt(receipt));
    }
    if let Some(error) = result.close_error {
        return Err(
            ToolError::runtime("spi_close_failed", error.to_string(), None).with_receipt(receipt),
        );
    }
    if let Some(path) = output_file {
        std::fs::write(&path, &received).map_err(|error| {
            ToolError::runtime(
                "io_error",
                format!("failed to write '{}': {error}", path.display()),
                None,
            )
            .with_receipt(receipt.clone())
        })?;
        receipt["output_file"] = json!(path);
        receipt["bytes_written"] = json!(received.len());
    }
    Ok(receipt)
}

fn execute_repeated(
    ctx: &McpContext,
    probe: &str,
    configs: &[SpiConfig],
    steps: &[SpiRequest],
    repeat: usize,
    destination: &Path,
) -> Result<Value, ToolError> {
    let mut sequence_bytes = 0;
    for step in steps {
        match &step.step {
            SpiStep::Transfer { rx_len, .. } | SpiStep::ReadPhased { rx_len, .. } => {
                sequence_bytes += usize::from(*rx_len);
            }
            SpiStep::WritePhased { .. } => {}
            SpiStep::ConfigIo(_) => {
                return Err(ToolError::invalid_params("config_io cannot be repeated"));
            }
        }
    }
    if sequence_bytes == 0 {
        return Err(ToolError::invalid_params(
            "a repeated sequence must receive data",
        ));
    }
    let directory = destination
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if destination.file_name().is_none() {
        return Err(ToolError::invalid_params("output_file must name a file"));
    }
    let io_error = |error: std::io::Error| {
        ToolError::runtime(
            "io_error",
            format!("failed to write '{}': {error}", destination.display()),
            None,
        )
    };
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(io_error)?;
    let mut writer = BufWriter::with_capacity(256 * 1024, file.as_file_mut());
    let result = ctx
        .client
        .spi_execute_into(probe, configs, steps, repeat, |bytes| {
            writer.write_all(&bytes)
        })
        .map_err(ToolError::from_client)?;
    let mut receipt = json!({
        "probe": probe,
        "actual_hz": single_clock(&result.clocks),
        "clocks": clocks(&result.clocks),
        "repeat": repeat,
        "sequence_bytes": sequence_bytes,
        "completed": result.completed,
        "unconfirmed_steps": result.unconfirmed_steps,
        "close_error": result.close_error.as_ref().map(ToString::to_string),
    });
    if let Some(error) = result.output_error {
        receipt["step_error"] = json!(result.step_error.as_ref().map(ToString::to_string));
        return Err(io_error(error).with_receipt(receipt));
    }
    if let Some(error) = result.step_error {
        return Err(ToolError::runtime(
            "spi_step_failed",
            format!("step {}: {error}", result.completed),
            None,
        )
        .with_receipt(receipt));
    }
    if let Some(error) = result.close_error {
        return Err(
            ToolError::runtime("spi_close_failed", error.to_string(), None).with_receipt(receipt),
        );
    }
    writer
        .flush()
        .map_err(|error| io_error(error).with_receipt(receipt.clone()))?;
    drop(writer);
    file.persist(destination)
        .map_err(|error| io_error(error.error).with_receipt(receipt.clone()))?;
    receipt["output_file"] = json!(destination);
    receipt["bytes_written"] = json!(repeat * sequence_bytes);
    Ok(receipt)
}

fn parse_step(step: &Value) -> Result<SpiStep, ToolError> {
    match parse::req_str(step, "op")? {
        "transfer" => {
            let cs = match optional_string(step, "cs")?.unwrap_or("single") {
                "single" => SpiChipSelect::Single,
                "begin" => SpiChipSelect::Begin,
                "continue" => SpiChipSelect::Continue,
                "end" => SpiChipSelect::End,
                "unselected" => SpiChipSelect::Unselected,
                _ => return Err(ToolError::invalid_params("invalid SPI chip-select action")),
            };
            let duplex = match step.get("duplex") {
                None => false,
                Some(value) => value
                    .as_bool()
                    .ok_or_else(|| ToolError::invalid_params("duplex must be a boolean"))?,
            };
            Ok(SpiStep::Transfer {
                cs,
                tx: parse::decode_hex(optional_string(step, "tx_hex")?.unwrap_or(""), "tx_hex")?,
                rx_len: parse::opt_u16(step, "rx_len")?.unwrap_or(0),
                duplex,
            })
        }
        op @ ("read_phased" | "write_phased") => {
            let read = op == "read_phased";
            let address_hex = if read {
                parse::req_str(step, "address_hex")?
            } else {
                optional_string(step, "address_hex")?.unwrap_or("")
            };
            let mut address = parse::decode_hex(address_hex, "address_hex")?;
            if read && address.is_empty() {
                return Err(ToolError::invalid_params(
                    "address_hex must contain address bytes",
                ));
            }
            if let Some(mode) = optional_string(step, "mode_hex")? {
                address.extend(parse::decode_hex(mode, "mode_hex")?);
            }
            let byte = |key| {
                parse::opt_u8(step, key)?.ok_or_else(|| {
                    ToolError::invalid_params(format!("missing required field '{key}'"))
                })
            };
            let command = byte("command")?;
            let data_lanes = byte("data_lanes")?;
            let dummy_clocks = parse::opt_u8(step, "dummy_clocks")?.unwrap_or(0);
            if read {
                Ok(SpiStep::ReadPhased {
                    command,
                    address,
                    address_lanes: byte("address_lanes")?,
                    data_lanes,
                    dummy_clocks,
                    rx_len: parse::opt_u16(step, "rx_len")?.ok_or_else(|| {
                        ToolError::invalid_params("missing required field 'rx_len'")
                    })?,
                })
            } else {
                let tx = parse::decode_hex(parse::req_str(step, "tx_hex")?, "tx_hex")?;
                if tx.is_empty() {
                    return Err(ToolError::invalid_params("tx_hex must contain write data"));
                }
                Ok(SpiStep::WritePhased {
                    command,
                    address,
                    address_lanes: parse::opt_u8(step, "address_lanes")?.unwrap_or(1),
                    data_lanes,
                    dummy_clocks,
                    tx,
                })
            }
        }
        "config_io" => Ok(SpiStep::ConfigIo(match optional_string(step, "reset")? {
            None => None,
            Some("low") => Some(false),
            Some("release") => Some(true),
            _ => return Err(ToolError::invalid_params("reset must be low or release")),
        })),
        _ => Err(ToolError::invalid_params(
            "SPI step op must be transfer, read_phased, write_phased or config_io",
        )),
    }
}

fn single_clock(clocks: &[(u8, u32)]) -> Option<u32> {
    match clocks {
        [(_, hz)] => Some(*hz),
        _ => None,
    }
}

fn clocks(clocks: &[(u8, u32)]) -> Vec<Value> {
    clocks
        .iter()
        .map(|&(instance, hz)| {
            json!({
                "instance": instance,
                "actual_hz": hz,
            })
        })
        .collect()
}

fn phase_limits(phase: SpiPhasedReadCapabilities) -> Value {
    json!({
        "address_lanes": lanes(phase.address_lane_mask),
        "data_lanes": lanes(phase.data_lane_mask),
        "max_address_and_mode_bytes": phase.max_address_bytes,
        "max_dummy_units": phase.max_dummy_units,
    })
}

fn lanes(mask: u8) -> Vec<u8> {
    [1, 2, 4]
        .into_iter()
        .enumerate()
        .filter_map(|(bit, width)| (mask & (1 << bit) != 0).then_some(width))
        .collect()
}

fn optional_string<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, ToolError> {
    args.get(key).map(|_| parse::req_str(args, key)).transpose()
}
