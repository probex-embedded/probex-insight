// SPDX-License-Identifier: BSD-3-Clause
//! WebUSB debug requests use the Arm that ran the descriptor's attach hooks.
use crate::breakpoints::*;
use crate::{cortex_lifecycle::arm_pc, emit, DEBUG, INPUT};
use probex_core::ArmCoreRegOp as Reg;
use serde::Deserialize;
use serde_json::{json, Value};

// Each worker has a private Wasm instance and exactly one attached lifecycle.
pub(super) const SESSION: u32 = 1;

#[derive(Deserialize)]
struct Request {
    ap: u8,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
enum Operation {
    NativeCaps,
    NativeProfile {
        #[serde(rename = "apv2Base")]
        base: Option<u64>,
    },
    Apv2 {
        #[serde(rename = "apv2Base")]
        base: u64,
        #[serde(rename = "apv2Action")]
        action: probex_core::Apv2Action,
    },
    RegisterBatch {
        #[serde(rename = "apv2Base")]
        base: Option<u64>,
        #[serde(rename = "registerOps")]
        ops: Vec<Reg>,
    },
    NativePoint {
        #[serde(rename = "pointOp")]
        op: probex_core::ArmNativeOp,
        #[serde(rename = "apv2Base")]
        base: Option<u64>,
    },
    InstallBreakpoint {
        token: u32,
        address: u32,
        #[serde(default, rename = "allowSram")]
        allow_sram: bool,
    },
    RemoveBreakpoint {
        token: u32,
    },
    ClearBreakpoints,
    Halt,
    Resume,
    Step,
    Status,
    Registers,
    ReadContextRegister {
        selector: u8,
    },
    WriteRegister {
        selector: u8,
        value: u32,
    },
    ThumbRegisterBatch {
        #[serde(rename = "registerOps")]
        ops: Vec<Reg>,
    },
    ReadMemory {
        address: u32,
        length: u32,
    },
    WriteMemory {
        address: u32,
        data: Vec<u8>,
    },
}

fn transfer(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    address: u32,
    bytes: &mut [u8],
    read: bool,
) -> Result<Value, String> {
    if bytes.is_empty()
        || u32::try_from(bytes.len()).is_err()
        || address.checked_add(bytes.len() as u32 - 1).is_none()
    {
        return Err("Invalid Cortex-M transfer".into());
    }
    arm.debug_memory(address, bytes, read)?;
    Ok(if read { json!(bytes) } else { json!({}) })
}

fn execute(request: Request) -> Result<Value, String> {
    DEBUG.with_borrow_mut(|state| {
        let session = state.as_mut().ok_or("Cortex script detached")?;
        let (ap, transport) = session.debug_port();
        if ap != request.ap || session.arm.active_ap() != ap {
            return Err("Debug selector changed".into());
        }
        let selected = session.route.map(|r| r.port.base);
        let check = |base: Option<u64>| {
            if base.is_some() && base != selected {
                Err("Debug component changed")
            } else {
                Ok(())
            }
        };
        let arm = &mut session.arm;
        use Operation::*;
        Ok(match request.operation {
            NativeProfile { base } => {
                check(base)?;
                crate::cortex_bridge::native_profile(
                    arm.native_capabilities()?,
                    transport.clock_hz,
                    selected.is_some(),
                )
            }
            Apv2 { base, action } => {
                use probex_core::Apv2Action as A;
                check(Some(base))?;
                if matches!(action, A::Step | A::StepRegisters | A::Resume)
                    && !arm_points(SESSION).is_empty()
                {
                    return Err("Use managed run control with installed breakpoints".into());
                }
                if action == A::Resume {
                    let run = arm.native_apv2_resume()?;
                    let core = run
                        .observation
                        .unwrap_or(run.command)
                        .core
                        .ok_or("Missing ARM observation")?;
                    json!({
                        "receipt": run.command, "observation": run.observation,
                        "core": core, "registers": null
                    })
                } else {
                    json!(arm
                        .apv2_core(action)?
                        .ok_or("Native APv2 command unavailable")?)
                }
            }
            RegisterBatch { base, ops } => {
                check(base)?;
                crate::cortex_bridge::validate_register_batch(&ops)?;
                json!(arm.native_apv2_batch(&ops)?)
            }
            NativeCaps => json!(arm.native_capabilities()?.map_or(0, |c| c.actions)),
            NativePoint { op, base } => {
                use probex_core::ArmNativeOp as Op;
                if !matches!(
                    op,
                    Op::Install { .. }
                        | Op::InstallGroup { .. }
                        | Op::Remove { .. }
                        | Op::Inventory
                ) || base.is_some_and(|b| Some(b) != session.route.map(|r| r.port.base))
                {
                    return Err("Invalid native point route or operation".into());
                }
                let caps = arm.native_capabilities()?;
                let receipt = arm.native_point(op)?;
                crate::cortex_bridge::point_reply(op, receipt, caps)
            }
            InstallBreakpoint {
                token,
                address,
                allow_sram,
            } => arm_breakpoint_install(arm, SESSION, ap, token, address, transport, allow_sram)?,
            RemoveBreakpoint { token } => {
                arm_breakpoint_remove(arm, SESSION, ap, token)?;
                json!({})
            }
            ClearBreakpoints => {
                arm_breakpoints_clear(arm, SESSION, ap)?;
                json!({})
            }
            Halt => {
                arm.halt()?;
                json!({"pc":arm_pc(arm)?})
            }
            Resume => {
                json!({"halted":resume_from_point(arm, SESSION, ap)?})
            }
            Step => {
                let (dfsr, pc) = step_from_point(arm, SESSION, ap)?;
                json!({"pc":pc,"dfsr":dfsr})
            }
            Status => {
                let s = arm.core_status()?;
                let pc = if s.halted { arm_pc(arm)? } else { 0 };
                json!({"halted":s.halted,"pc":pc,"dhcsr":s.dhcsr,"dfsr":s.dfsr})
            }
            Registers => {
                let ops: Vec<_> = (0..=18).chain([20]).map(Reg::Read).collect();
                json!(arm.regs(&ops)?)
            }
            ReadContextRegister { selector } => json!(arm
                .regs(&[Reg::Read(selector)])?
                .first()
                .ok_or("Missing register")?),
            WriteRegister { selector, value } => {
                arm.regs(&[Reg::Write(selector, value)])?;
                json!({})
            }
            ThumbRegisterBatch { ops } => {
                if ops.is_empty()
                    || ops.len() > 64
                    || ops
                        .iter()
                        .any(|op| matches!(op, Reg::Read(_)) != matches!(ops[0], Reg::Read(_)))
                {
                    return Err("Invalid register batch".into());
                }
                json!(arm.regs(&ops)?)
            }
            ReadMemory { address, length } => {
                if length == 0 || address.checked_add(length - 1).is_none() {
                    return Err("Invalid Cortex-M read range".into());
                }
                let mut bytes = Vec::new();
                bytes
                    .try_reserve_exact(length as usize)
                    .map_err(|e| e.to_string())?;
                bytes.resize(length as usize, 0);
                transfer(arm, address, &mut bytes, true)?
            }
            WriteMemory { address, mut data } => transfer(arm, address, &mut data, false)?,
        })
    })
}

#[no_mangle]
pub extern "C" fn debug() {
    let result = serde_json::from_slice(&INPUT.take())
        .map_err(|e| e.to_string())
        .and_then(execute);
    emit(&json!({"complete":true,"value":result.as_ref().ok(),"error":result.as_ref().err()}));
}
