// SPDX-License-Identifier: BSD-3-Clause

use probex_core::{ArmNativeCapabilities, ArmNativeReceipt, Rv32NativeReceipt};
use probex_proto::{NativeDebugCapabilities, NativeDebugOperation, NativeDebugProfile, SessionId};
use serde_json::{json, Value};

use super::arm_status_json;
use crate::{parse, state::McpContext, tools::ToolError};

pub(super) fn stop_guard(args: &Value) -> Result<Option<u32>, ToolError> {
    let id = parse::opt_u32(args, "if_stop_id")?;
    if id == Some(0) {
        return Err(ToolError::invalid_params("if_stop_id must be nonzero"));
    }
    Ok(id)
}

pub(super) fn control(
    ctx: &McpContext,
    session: SessionId,
    target: probex_runtime::DebugTarget,
    action: &str,
    args: &Value,
) -> Result<Value, ToolError> {
    use probex_runtime::DebugTarget;
    if action == "operation_result" {
        return match target {
            DebugTarget::CortexM { ap, .. } => ctx
                .client
                .arm_native_result(session, ap, parse::req_u32(args, "token")?)
                .map(|r| receipt_json(ap, r))
                .map_err(ToolError::from_client),
            DebugTarget::Riscv { hart } => {
                let r = ctx
                    .client
                    .rv32_native_result(session, hart, parse::opt_u32(args, "token")?)
                    .map_err(ToolError::from_client)?;
                Ok(rv32_receipt_json(r))
            }
        };
    }
    let catalog = ctx
        .client
        .native_catalog(session)
        .map_err(ToolError::from_client)?;
    let (profile, caps) = match target {
        DebugTarget::Riscv { .. } => (catalog.and_then(|c| c.rv32), None),
        DebugTarget::CortexM { .. } => {
            let caps = if catalog.as_ref().is_some_and(|c| c.cortex_m.is_none()) {
                None
            } else {
                ctx.client
                    .arm_native_capabilities(session)
                    .map_err(ToolError::from_client)?
            };
            (arm_profile(catalog, caps), caps)
        }
    };
    Ok(capabilities_json(profile, caps))
}

fn arm_profile(
    catalog: Option<NativeDebugCapabilities>,
    caps: Option<ArmNativeCapabilities>,
) -> Option<NativeDebugProfile> {
    let actions = NativeDebugOperation::cortex_m(caps?.actions);
    match catalog {
        Some(catalog) => {
            let mut profile = catalog.cortex_m?;
            profile.operations.retain(|op| actions.contains(op));
            Some(profile)
        }
        // Legacy probes can implement Arm 0x0E without the Control 0x2A catalog.
        None => Some(NativeDebugProfile {
            transports: vec![],
            operations: actions,
        }),
    }
}

fn capabilities_json(
    profile: Option<NativeDebugProfile>,
    caps: Option<ArmNativeCapabilities>,
) -> Value {
    let mut value = json!({
        "transports": profile.as_ref().map_or(&[][..], |p| p.transports.as_slice()),
        "max_cores": caps.map(|c| c.tracked_cores),
        "max_points": caps.map(|c| c.tracked_points),
        "max_wait_ms": caps.map(|c| c.max_wait_ms),
        "actions": caps.map(|c| c.actions),
    });
    value["supported"] = json!(profile.is_some());
    value["operations"] = json!(profile.as_ref().map(|p| &p.operations));
    value["common_operations"] = json!(profile.as_ref().map(|p| p.common_operations()));
    value["extension_operations"] = json!(profile.as_ref().map(|p| p.extension_operations()));
    value
}

pub(super) fn fault_registers(words: [u32; 6]) -> Value {
    let mut registers = json!({});
    for (name, i) in [
        ("cfsr", 0),
        ("hfsr", 1),
        ("mmfar", 3),
        ("bfar", 4),
        ("afsr", 5),
    ] {
        registers[name] = json!(format!("0x{:08x}", words[i]));
    }
    registers
}

pub(super) fn receipt_json(ap: u8, result: ArmNativeReceipt) -> Value {
    let mut value = result
        .core
        .map(arm_status_json)
        .unwrap_or_else(|| json!({}));
    value["ap"] = json!(ap);
    value["status"] = json!(result.status.as_str());
    value["cleanup"] = json!(result.cleanup.as_str());
    value["token"] = json!((result.token != 0).then_some(result.token));
    value["command_attempted"] = json!(result.command_attempted);
    value["command_accepted"] = json!(result.command_accepted);
    value["stop_id"] = json!(result.stop_id);
    value["cpuid"] = json!(result.cpuid.map(|v| format!("0x{v:08x}")));
    value["pc"] = json!(result.pc.map(|v| format!("0x{v:08x}")));
    value
}

// The raw receipt remains part of the JSON contract. An explicitly queried
// token may have no known action, so do not guess it from a short reply.
fn rv32_receipt_json(r: Rv32NativeReceipt) -> Value {
    let mut v = json!(r);
    v["status"] = json!(r.status.as_str());
    v["cleanup"] = json!(r.cleanup.as_str());
    let hex = |word: &[u8]| format!("0x{:08x}", u32::from_le_bytes(word.try_into().unwrap()));
    match (r.action, r.detail.as_slice()) {
        (Some(1), [count, lo, hi, _, _, _, _, _, _, records @ ..])
            if (1..=4).contains(count) && records.len() == usize::from(*count) * 24 =>
        {
            let first = u16::from_le_bytes([*lo, *hi]);
            let trigger = |data: &[u8]| {
                json!({
                    "tdata1": hex(&data[..4]), "tdata2": hex(&data[4..8]), "tdata3": hex(&data[8..12])
                })
            };
            v["first_slot"] = json!(first);
            v["slots"] = Value::Array(records.chunks_exact(24).enumerate().map(|(i, member)| {
                json!({"slot": usize::from(first) + i, "before": trigger(&member[..12]), "after": trigger(&member[12..])})
            }).collect());
        }
        (Some(6), [progress, slot, valid, 0, 0, _, _, _, _, regs @ ..]) if regs.len() == 8 => {
            v["slot"] = json!(slot);
            v["progress"] = json!(match progress {
                0 => "not_issued",
                1 => "maybe_issued",
                2 => "new_stop_confirmed",
                _ => return v,
            });
            v["registers_valid"] = json!(*valid == 1);
            if *valid == 1 {
                v["dpc"] = json!(hex(&regs[..4]));
                v["dcsr"] = json!(hex(&regs[4..]));
                v["dcsr_cause"] = json!((u16::from_le_bytes([regs[4], regs[5]]) >> 6) & 7);
            }
        }
        _ => {}
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_core::FirmwareStatus;

    #[test]
    fn arm_caps_preserve_session_link_and_legacy_limits() {
        use probex_proto::NativeDebugTransport::{ArmJtag, ArmSwd};
        let caps = Some(ArmNativeCapabilities {
            tracked_cores: 2,
            tracked_points: 8,
            max_wait_ms: 10,
            actions: 4,
        });
        for (link, name) in [(ArmSwd, "arm_swd"), (ArmJtag, "arm_jtag")] {
            let catalog = NativeDebugCapabilities {
                cortex_m: Some(NativeDebugProfile {
                    transports: vec![link],
                    operations: NativeDebugOperation::cortex_m(12),
                }),
                rv32: None,
            };
            let v = capabilities_json(arm_profile(Some(catalog), caps), caps);
            assert_eq!(v["transports"], json!([name]));
            assert_eq!(v["operations"], json!(["halt"]));
            assert_eq!(v["max_points"], 8);
        }
        let filtered = NativeDebugCapabilities {
            cortex_m: None,
            rv32: None,
        };
        assert!(arm_profile(Some(filtered), caps).is_none());
        let legacy = capabilities_json(arm_profile(None, caps), caps);
        assert_eq!(legacy["supported"], true);
        assert_eq!(legacy["transports"], json!([]));
        assert_eq!(legacy["max_cores"], 2);
    }

    fn result(action: Option<u8>, detail: Vec<u8>) -> Value {
        let receipt = Rv32NativeReceipt {
            hart: 0,
            token: 42,
            action,
            status: FirmwareStatus::Ok,
            cleanup: FirmwareStatus::Ok,
            hart_flags: 1,
            dmstatus: 0,
            detail: detail.clone(),
        };
        let v = rv32_receipt_json(receipt);
        assert_eq!(v["detail"], json!(detail));
        v
    }

    #[test]
    fn rv32_chain_has_distinct_before_and_after_values() {
        let mut detail = vec![2, 3, 0, 0, 0, 0, 0, 0, 0];
        for n in 1..=12u32 {
            detail.extend(n.to_le_bytes());
        }
        let v = result(Some(1), detail);
        assert_eq!(v["slots"][0]["before"]["tdata3"], "0x00000003");
        assert_eq!(v["slots"][1]["slot"], 4);
        assert_eq!(v["slots"][1]["after"]["tdata2"], "0x0000000b");
    }

    #[test]
    fn rv32_step_only_publishes_valid_registers() {
        let mut detail = vec![2, 7, 1, 0, 0, 0, 0, 0, 0];
        detail.extend(0x80001234u32.to_le_bytes());
        detail.extend(0x100u32.to_le_bytes());
        let v = result(Some(6), detail.clone());
        assert_eq!(v["dpc"], "0x80001234");
        assert_eq!(v["dcsr"], "0x00000100");
        assert_eq!(v["dcsr_cause"], 4);
        assert_eq!(v["progress"], "new_stop_confirmed");
        assert!(result(None, detail).get("slot").is_none());
        assert!(result(Some(6), vec![0; 17]).get("dpc").is_none());
    }
}
