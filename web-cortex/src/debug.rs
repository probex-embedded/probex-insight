// SPDX-License-Identifier: BSD-3-Clause
//! WebUSB debug requests use the Arm that ran the descriptor's attach hooks.
use crate::{cortex_lifecycle::arm_pc, emit, DEBUG, INPUT};
use probex_core::ArmCoreRegOp as Reg;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
struct Request {
    ap: u8,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
enum Operation {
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
        || bytes.len() > 16 * 1024 * 1024
        || address.checked_add(bytes.len() as u32 - 1).is_none()
    {
        return Err("Invalid APv2 transfer".into());
    }
    arm.debug_memory(address, bytes, read)?;
    Ok(if read { json!(bytes) } else { json!({}) })
}

fn execute(request: Request) -> Result<Value, String> {
    DEBUG.with_borrow_mut(|state| {
        let session = state.as_mut().ok_or("Cortex script detached")?;
        let route = session.route.ok_or("Missing APv2 route")?;
        if route.ap != request.ap {
            return Err("Debug selector changed".into());
        }
        let arm = &mut session.arm;
        use Operation::*;
        Ok(match request.operation {
            Halt => {
                arm.halt()?;
                json!({"pc":arm_pc(arm)?})
            }
            Resume => {
                arm.resume()?;
                json!({"halted":arm.halted()?})
            }
            Step => {
                let dfsr = arm.step_with_dfsr()?;
                json!({"pc":arm_pc(arm)?,"dfsr":dfsr})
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
                if length > 16 * 1024 * 1024 {
                    return Err("APv2 read too large".into());
                }
                transfer(arm, address, &mut vec![0; length as usize], true)?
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
