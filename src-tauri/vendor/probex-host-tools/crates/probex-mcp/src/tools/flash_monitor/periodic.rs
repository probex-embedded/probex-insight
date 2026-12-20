// SPDX-License-Identifier: BSD-3-Clause

//! Firmware-timed periodic region sampling and scratch RAM speed benchmarks.

use probex_core::{ArmPeriodicRegion, RegionDumpRequest, RegionFrame, SampleRegion};
use probex_proto::{IpcRequest, IpcResponse, MemoryReadMethod, SessionId};
use serde_json::{json, Value};

use crate::parse;
use crate::state::{McpContext, TargetArch};
use crate::tools::{paths, session_id_arg, ToolError};

pub(super) fn handle_periodic_dump(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let sid = session_id_arg(ctx, args)?;
    let session_id = SessionId(sid);
    let regions_arr = args
        .get("regions")
        .and_then(Value::as_array)
        .ok_or_else(|| ToolError::invalid_params("missing required array 'regions'"))?;
    if regions_arr.is_empty() || regions_arr.len() > probex_core::MAX_SAMPLE_REGIONS {
        return Err(ToolError::invalid_params(format!(
            "regions must have 1..={} entries",
            probex_core::MAX_SAMPLE_REGIONS
        )));
    }
    let period_us = parse::opt_u32(args, "period_us")?.unwrap_or(1000);
    let sample_count = parse::opt_u32(args, "sample_count")?.unwrap_or(64);
    let samples_per_frame = parse::opt_u16(args, "samples_per_frame")?.unwrap_or(0);
    let strict = parse::opt_bool(args, "strict", false);
    let preview_limit = parse::opt_u32(args, "preview_limit")?.unwrap_or(32) as usize;
    let decode = parse::opt_str(args, "decode").unwrap_or("u32_le");
    let output_file = parse::opt_str(args, "output_file")
        .map(|path| paths::validate_output_path(ctx, path))
        .transpose()?;
    let output_file_text = output_file
        .as_ref()
        .map(|path| {
            path.to_str()
                .map(str::to_string)
                .ok_or_else(|| ToolError::invalid_params("output_file must be valid UTF-8"))
        })
        .transpose()?;

    let (arch, clock_hz, default_ap) = {
        let m = ctx.session_mut(sid)?;
        (m.arch, m.clock_hz, m.arm_ap)
    };
    let ap = parse::opt_u8(args, "ap")?.unwrap_or(default_ap);
    if strict
        && (period_us == 0
            || !matches!(
                arch,
                TargetArch::ArmSwd | TargetArch::ArmJtag | TargetArch::Riscv
            ))
    {
        return Err(ToolError::invalid_params(
            "strict capture requires RISC-V or ARM and a positive period_us",
        ));
    }

    let mut sample_regions = Vec::with_capacity(regions_arr.len());
    for entry in regions_arr {
        let addr = parse::req_u64(entry, "address")?;
        let length = parse::req_u32(entry, "length")?;
        let access_size = parse::opt_u8(entry, "access_size")?.unwrap_or(4);
        if strict && matches!(arch, TargetArch::ArmSwd | TargetArch::ArmJtag) && access_size != 4 {
            return Err(ToolError::invalid_params(
                "strict ARM capture requires 32-bit memory accesses",
            ));
        }
        sample_regions.push(SampleRegion {
            address: addr,
            length,
            access_size,
        });
    }

    match arch {
        TargetArch::Riscv => {
            let frames = ctx
                .client
                .sample_regions(
                    session_id,
                    RegionDumpRequest {
                        regions: sample_regions.clone(),
                        period_us,
                        sample_count,
                        samples_per_frame,
                    },
                )
                .map_err(ToolError::from_client)?;
            let probe_cpu_hz = frames.first().map(|f| f.probe_cpu_hz).unwrap_or(0);
            let late_frames = frames.iter().filter(|f| f.late).count();
            let strict_timing = if strict {
                Some(verify_riscv_cadence(&frames, period_us, sample_count)?)
            } else {
                None
            };
            let mut all_sets = Vec::new();
            for f in &frames {
                for s in &f.sets {
                    all_sets.push((s.cycles, &s.bytes));
                }
            }
            let mut summary = build_periodic_summary(
                sid,
                arch,
                probe_cpu_hz,
                late_frames,
                &sample_regions,
                &all_sets,
                decode,
                preview_limit,
                output_file_text.as_deref(),
            )?;
            if let Some((origin, worst_us)) = strict_timing {
                summary["strict"] = json!(true);
                summary["deadline_origin_cycles"] = json!(origin);
                summary["max_phase_error_us"] = json!(worst_us);
                summary["frames"] = json!(frames.len());
            }
            Ok(summary)
        }
        TargetArch::ArmSwd | TargetArch::ArmJtag => {
            let arm_regions: Vec<ArmPeriodicRegion> = sample_regions
                .iter()
                .map(|r| {
                    Ok(ArmPeriodicRegion {
                        address: u32::try_from(r.address).map_err(|_| {
                            ToolError::invalid_params("ARM periodic address must fit in u32")
                        })?,
                        bytes: u16::try_from(r.length).map_err(|_| {
                            ToolError::invalid_params("ARM periodic region length must fit in u16")
                        })?,
                    })
                })
                .collect::<Result<Vec<_>, ToolError>>()?;
            let samples_u16 = u16::try_from(sample_count)
                .map_err(|_| ToolError::invalid_params("ARM sample_count must fit in u16"))?;
            let dump = ctx
                .client
                .arm_periodic_dump_with_options(
                    session_id,
                    clock_hz,
                    ap,
                    arm_regions,
                    samples_u16,
                    period_us,
                    strict.then_some(samples_per_frame),
                )
                .map_err(ToolError::from_client)?;
            let all_sets: Vec<(u64, &Vec<u8>)> =
                dump.samples.iter().map(|s| (s.cycles, &s.data)).collect();
            let mut summary = build_periodic_summary(
                sid,
                arch,
                dump.timer_hz,
                0,
                &sample_regions,
                &all_sets,
                decode,
                preview_limit,
                output_file_text.as_deref(),
            )?;
            if let Some(origin) = dump.deadline_origin_cycles {
                let period_cycles = u64::from(dump.timer_hz) * u64::from(period_us) / 1_000_000;
                let worst = dump
                    .samples
                    .iter()
                    .enumerate()
                    .map(|(i, sample)| sample.cycles - (origin + i as u64 * period_cycles))
                    .max()
                    .unwrap_or(0);
                summary["strict"] = json!(true);
                summary["deadline_origin_cycles"] = json!(origin);
                summary["max_deadline_lateness_us"] =
                    json!(worst as f64 * 1_000_000.0 / f64::from(dump.timer_hz));
                summary["frames"] = json!(dump.frame_count);
            }
            Ok(summary)
        }
        TargetArch::RawTap => Err(ToolError::runtime(
            "wrong_mode",
            "Periodic region dump requires a RISC-V or ARM session",
            None,
        )),
    }
}

fn verify_riscv_cadence(
    frames: &[RegionFrame],
    period_us: u32,
    sample_count: u32,
) -> Result<(u64, f64), ToolError> {
    let fail = |message: String| ToolError::runtime("capture_cadence_failed", message, None);
    let first = frames
        .first()
        .ok_or_else(|| fail("empty RISC-V capture".into()))?;
    let origin = first
        .sets
        .first()
        .ok_or_else(|| fail("empty RISC-V capture frame".into()))?
        .cycles;
    let period = u64::from(first.probe_cpu_hz) * u64::from(period_us) / 1_000_000;
    if period == 0 {
        return Err(fail("invalid RISC-V capture timebase".into()));
    }
    let mut index = 0u64;
    let mut worst = 0;
    for (sequence, frame) in frames.iter().enumerate() {
        if frame.sequence != sequence as u16
            || u64::from(frame.next_sample) != index
            || frame.probe_cpu_hz != first.probe_cpu_hz
            || frame.region_count != first.region_count
            || frame.sample_bytes != first.sample_bytes
            || frame.sets.is_empty()
            || frame.late
        {
            return Err(fail(format!(
                "invalid or late RISC-V capture frame at sample {index}"
            )));
        }
        for set in &frame.sets {
            let due = index
                .checked_mul(period)
                .and_then(|elapsed| origin.checked_add(elapsed))
                .ok_or_else(|| fail("RISC-V capture deadline overflow".into()))?;
            let error = set.cycles.abs_diff(due);
            if error > period / 20 {
                return Err(fail(format!(
                    "RISC-V sample {index} missed its deadline by {error} cycles"
                )));
            }
            worst = worst.max(error);
            index += 1;
        }
    }
    if index != u64::from(sample_count) {
        return Err(fail(format!(
            "RISC-V capture returned {index} of {sample_count} samples"
        )));
    }
    Ok((
        origin,
        worst as f64 * 1_000_000.0 / f64::from(first.probe_cpu_hz),
    ))
}

#[allow(clippy::too_many_arguments)]
fn build_periodic_summary(
    sid: u64,
    arch: TargetArch,
    timer_hz: u32,
    late_frames: usize,
    regions: &[SampleRegion],
    sets: &[(u64, &Vec<u8>)],
    decode: &str,
    preview_limit: usize,
    output_file: Option<&str>,
) -> Result<Value, ToolError> {
    let first_cycles = sets.first().map(|s| s.0).unwrap_or(0);
    let last_cycles = sets.last().map(|s| s.0).unwrap_or(first_cycles);
    let total_span_s = if timer_hz > 0 && last_cycles > first_cycles {
        (last_cycles - first_cycles) as f64 / f64::from(timer_hz)
    } else {
        0.0
    };
    let achieved_hz = if total_span_s > 0.0 && sets.len() > 1 {
        (sets.len() - 1) as f64 / total_span_s
    } else {
        0.0
    };

    let decode_sample = |bytes: &[u8]| -> Value {
        let mut reg_vals = Vec::with_capacity(regions.len());
        let mut off = 0usize;
        for reg in regions {
            let end = (off + reg.length as usize).min(bytes.len());
            let slice = &bytes[off..end];
            let decoded = match decode {
                "u32_le" if slice.len() % 4 == 0 => json!(slice
                    .chunks_exact(4)
                    .map(|c| u32::from_le_bytes(c.try_into().unwrap()))
                    .collect::<Vec<_>>()),
                "i32_le" if slice.len() % 4 == 0 => json!(slice
                    .chunks_exact(4)
                    .map(|c| i32::from_le_bytes(c.try_into().unwrap()))
                    .collect::<Vec<_>>()),
                "f32_le" if slice.len() % 4 == 0 => json!(slice
                    .chunks_exact(4)
                    .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
                    .collect::<Vec<_>>()),
                _ => json!(parse::encode_hex(slice)),
            };
            reg_vals.push(decoded);
            off = end;
        }
        Value::Array(reg_vals)
    };

    if let Some(path) = output_file {
        let mut buf = String::new();
        let is_csv = path.ends_with(".csv");
        if is_csv {
            buf.push_str("index,cycles,t_us");
            for (idx, reg) in regions.iter().enumerate() {
                buf.push_str(&format!(",r{idx}_0x{:x}", reg.address));
            }
            buf.push('\n');
        }
        for (i, (cycles, bytes)) in sets.iter().enumerate() {
            let t_us = if timer_hz > 0 {
                cycles.saturating_sub(first_cycles) as f64 * 1_000_000.0 / f64::from(timer_hz)
            } else {
                0.0
            };
            let decoded = decode_sample(bytes);
            if is_csv {
                buf.push_str(&format!("{i},{cycles},{t_us:.3}"));
                if let Some(arr) = decoded.as_array() {
                    for v in arr {
                        buf.push(',');
                        buf.push_str(&v.to_string().replace(',', ";"));
                    }
                }
                buf.push('\n');
            } else {
                buf.push_str(
                    &json!({
                        "index": i,
                        "cycles": cycles,
                        "t_us": t_us,
                        "values": decoded,
                    })
                    .to_string(),
                );
                buf.push('\n');
            }
        }
        std::fs::write(path, buf).map_err(|e| {
            ToolError::runtime("io_error", format!("failed to write '{path}': {e}"), None)
        })?;
    }

    let preview: Vec<Value> = sets
        .iter()
        .take(preview_limit)
        .enumerate()
        .map(|(i, (cycles, bytes))| {
            let t_us = if timer_hz > 0 {
                cycles.saturating_sub(first_cycles) as f64 * 1_000_000.0 / f64::from(timer_hz)
            } else {
                0.0
            };
            json!({
                "index": i,
                "cycles": cycles,
                "t_us": (t_us * 1000.0).round() / 1000.0,
                "values": decode_sample(bytes),
            })
        })
        .collect();

    Ok(json!({
        "session_id": sid,
        "arch": arch,
        "captured_sets": sets.len(),
        "probe_cpu_hz": timer_hz,
        "elapsed_ms": (total_span_s * 1_000_000.0).round() / 1000.0,
        "achieved_hz": achieved_hz.round(),
        "late_frames": late_frames,
        "decode": decode,
        "output_file": output_file,
        "preview_truncated": sets.len() > preview_limit,
        "samples": preview,
    }))
}

fn ram_speed_path(args: &Value) -> Result<(&str, Option<MemoryReadMethod>), ToolError> {
    let path = match args.get("path") {
        None => "auto",
        Some(_) => parse::req_str(args, "path")?,
    };
    let method = match path {
        "auto" => None,
        "sba" => Some(MemoryReadMethod::Sba),
        "progbuf" => Some(MemoryReadMethod::ProgramBuffer),
        "abstract" => Some(MemoryReadMethod::Abstract),
        _ => return Err(ToolError::invalid_params("invalid RAM speed path")),
    };
    Ok((path, method))
}

pub(super) fn handle_ram_speed(ctx: &mut McpContext, args: &Value) -> Result<Value, ToolError> {
    let (path, method) = ram_speed_path(args)?;
    let sid = session_id_arg(ctx, args)?;
    let addr = parse::req_u64(args, "address")?;
    let len = parse::opt_u32(args, "length")?.unwrap_or(4096);
    let runs = parse::opt_u32(args, "runs")?.unwrap_or(16);
    match ctx
        .client
        .request(&IpcRequest::RamSpeedTest {
            session: SessionId(sid),
            addr,
            len,
            runs,
            method,
        })
        .map_err(ToolError::from_client)?
    {
        IpcResponse::RamSpeed { speed } => Ok(json!({
            "session_id": sid,
            "address": format!("0x{addr:08x}"),
            "path": path,
            "speed": speed,
        })),
        IpcResponse::Error { error } => Err(ToolError::from_daemon(error)),
        other => Err(ToolError::runtime("unexpected", format!("{other:?}"), None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_core::{RegionFrame, RegionSet};

    #[test]
    fn strict_capture_rejects_skipped_sets_and_usb_frame_gaps() {
        let frame = |sequence, next_sample, cycles| RegionFrame {
            sequence,
            next_sample,
            probe_cpu_hz: 1_000_000,
            region_count: 1,
            late: false,
            sample_bytes: 4,
            sets: vec![RegionSet {
                cycles,
                bytes: vec![0; 4],
            }],
        };
        let first = frame(0, 0, 200);
        assert!(verify_riscv_cadence(&[first.clone(), frame(1, 1, 1200)], 1000, 2).is_ok());
        assert!(verify_riscv_cadence(&[first.clone(), frame(1, 2, 1200)], 1000, 2).is_err());
        assert!(verify_riscv_cadence(&[first, frame(1, 1, 2200)], 1000, 2).is_err());
    }

    #[test]
    fn ram_speed_paths_keep_auto_distinct_from_forced_methods() {
        assert_eq!(ram_speed_path(&json!({})).unwrap(), ("auto", None));
        for (name, expected) in [
            ("auto", None),
            ("progbuf", Some(MemoryReadMethod::ProgramBuffer)),
            ("abstract", Some(MemoryReadMethod::Abstract)),
            ("sba", Some(MemoryReadMethod::Sba)),
        ] {
            let args = json!({"path": name});
            assert_eq!(ram_speed_path(&args).unwrap(), (name, expected));
        }
        for invalid in [json!("unknown"), json!(false), Value::Null] {
            assert!(ram_speed_path(&json!({"path": invalid})).is_err());
        }
    }
}
