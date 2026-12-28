// SPDX-License-Identifier: BSD-3-Clause
use crate::cortex_bridge::{ArmExchange, CortexWireBridge, SharedNative};
use probex_core::{Apv2Action, Apv2Stop, ArmRun, CortexWire};

/// Keep the original mutation receipt for recovery. A later stop carries
/// its own stop ID and PC, which must not be attributed to the resume.
#[derive(serde::Serialize)]
pub(super) struct DebugStop {
    pub receipt: probex_core::ArmNativeReceipt,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<probex_core::ArmNativeReceipt>,
    pub core: probex_core::ArmCoreStatus,
    pub registers: Option<[u32; 17]>,
}

pub(super) fn execute(
    state: SharedNative,
    wire: impl ArmExchange,
    clock: u32,
    base: u64,
    op: Apv2Action,
) -> Result<DebugStop, String> {
    let mut bridge = CortexWireBridge::borrowed(wire).with_native(state);
    if op == Apv2Action::Resume {
        let run = ArmRun::Apv2ResumeWait { base, wait_ms: 1 }
            .resume_on(&mut bridge, clock)
            .map_err(|e| e.to_string())?
            .ok_or("Native APv2 resume unavailable")?;
        let observed = run.observation.unwrap_or(run.command);
        // Preserve the resume token for receipt lookup, including after a wait.
        return Ok(DebugStop {
            observation: run.observation,
            receipt: run.command,
            core: observed.core.ok_or("Missing ARM observation")?,
            registers: None,
        });
    }
    let Apv2Stop {
        receipt,
        core,
        registers,
    } = bridge
        .arm_apv2_core(clock, base, op)
        .map_err(|e| e.to_string())?
        .ok_or("Native APv2 unavailable for this firmware or clock")?;
    Ok(DebugStop {
        receipt,
        core,
        registers,
        observation: None,
    })
}

pub(super) fn extension(
    wire: &mut impl CortexWire,
    clock: u32,
    ap: u8,
    base: Option<u64>,
    action: &str,
    registers: Option<Vec<probex_core::ArmCoreRegOp>>,
    point: Option<probex_core::ArmNativeOp>,
) -> Result<(serde_json::Value, Option<crate::debug_engine::Target>), String> {
    use crate::debug_engine::Target;
    use probex_core::ArmNativeOp as Op;
    match action {
        "native_profile" => Ok((
            crate::cortex_bridge::native_profile(
                wire.arm_native_capabilities().map_err(|e| e.to_string())?,
                clock,
                base.is_some(),
            ),
            None,
        )),
        "native_caps" => Ok((
            serde_json::json!(wire
                .arm_native_capabilities()
                .map_err(|e| e.to_string())?
                .map_or(0, |c| c.actions)),
            None,
        )),
        "register_batch" => {
            let ops = registers.ok_or("Missing register operations")?;
            crate::cortex_bridge::validate_register_batch(&ops)?;
            let result = match base {
                Some(base) => wire
                    .arm_apv2_registers_batch(clock, base, &ops)
                    .map_err(|e| e.to_string())?
                    .ok_or("APv2 register batch unavailable")?,
                None => wire
                    .arm_core_registers_batch(clock, ap, &ops)
                    .map_err(|e| e.to_string())?,
            };
            Ok((serde_json::json!(result), None))
        }
        "native_point" => {
            let op = point.ok_or("Missing point operation")?;
            if !matches!(
                op,
                Op::Install { .. } | Op::InstallGroup { .. } | Op::Inventory | Op::Remove { .. }
            ) {
                return Err("Invalid point operation".into());
            }
            let caps = wire.arm_native_capabilities().map_err(|e| e.to_string())?;
            let r = match base {
                Some(base) => wire.arm_apv2_point(clock, base, op),
                None => wire.arm_native_command(clock, ap, op),
            }
            .map_err(|e| e.to_string())?;
            let target = r.core.map(|c| {
                if c.reset_sticky || c.lockup {
                    Target::Uncertain
                } else if c.halted {
                    Target::Halted
                } else {
                    Target::Running
                }
            });
            Ok((crate::cortex_bridge::point_reply(op, r, caps), target))
        }
        _ => Err("Unknown Cortex-M debug extension".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cortex_bridge::ExchangeReply;
    #[test]
    fn extended_registers_and_points_share_the_same_full_address() {
        use probex_core::{ArmCoreRegOp as Reg, ArmNativeOp as Op, ArmPointKind};
        struct Extended;
        const BASE: u64 = 0x1_0000_9000;
        impl ArmExchange for Extended {
            fn exchange(
                &mut self,
                tunnel: u8,
                opcode: u8,
                body: &[u8],
                _: u64,
            ) -> Result<ExchangeReply, String> {
                assert_eq!(tunnel, 3);
                let data = match (opcode, body) {
                    (14, [0]) => vec![1, 8, 16, 20, 254, 223, 1, 0],
                    (14, [11, 16, ..]) => {
                        assert_eq!(&body[16..24], &BASE.to_le_bytes());
                        assert_eq!(&body[24..], &[0, 16, 0, 0, 2, 16, 0, 0]);
                        let mut r = vec![0; 32];
                        r[0] = 16;
                        r[3] = 4;
                        r[4] = 2;
                        r[18] = 2;
                        r[28] = 1;
                        r
                    }
                    (9, _) => {
                        assert_eq!(&body[4..8], &[0, 0x82, 0, 0x22]);
                        assert_eq!(&body[12..14], &[0, 0x24]);
                        assert_eq!(&body[18..], &BASE.to_le_bytes());
                        vec![2, 13, 0, 0, 0, 0, 0, 0xab, 0, 0, 0]
                    }
                    (14, _) => {
                        assert_eq!(&body[..2], &[11, 7]);
                        assert_eq!(&body[16..24], &BASE.to_le_bytes());
                        assert_eq!(&body[24..], &[4, 0, 32, 0]);
                        let mut r = vec![0; 32];
                        r[0] = 7;
                        r[4] = 1;
                        r[28..].copy_from_slice(&[4, 2, 8, 0]);
                        r
                    }
                    _ => panic!("unexpected command"),
                };
                Ok(ExchangeReply {
                    status: 0,
                    body: data,
                })
            }
        }
        let mut wire = CortexWireBridge::borrowed(Extended).with_native(SharedNative::default());
        let (profile, _) = extension(
            &mut wire,
            10_000_000,
            0,
            Some(BASE),
            "native_profile",
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            profile,
            serde_json::json!({
                "actions":0x1dffe,"trackedPoints":16,"maxWaitMs":20,"maxGroup":16,
                "apv2":true,"apv2Extensions":true,"fpbFull":true,"waitEvent":true
            })
        );
        let (slow, _) = extension(
            &mut wire,
            10_000,
            0,
            Some(BASE),
            "native_profile",
            None,
            None,
        )
        .unwrap();
        assert_eq!(slow["maxGroup"], 0);
        let (batch, _) = extension(
            &mut wire,
            1_000_000,
            0,
            Some(BASE),
            "register_batch",
            Some(vec![Reg::Read(34), Reg::Read(36)]),
            None,
        )
        .unwrap();
        assert_eq!(batch["items"][0]["status"], "Unavailable");
        assert_eq!(batch["items"][1]["value"], 171);
        let op = Op::Install {
            kind: ArmPointKind::Access,
            address: 0x20000000,
            size: 32,
        };
        let (point, _) = extension(
            &mut wire,
            1_000_000,
            0,
            Some(BASE),
            "native_point",
            None,
            Some(op),
        )
        .unwrap();
        assert_eq!(point["slot"], 2);
        assert_eq!(point["matches"], 8);
        let (short, _) = extension(
            &mut wire,
            10000000,
            0,
            Some(BASE),
            "native_point",
            None,
            Some(Op::group(&[0x1000, 0x1002]).unwrap()),
        )
        .unwrap();
        assert_eq!(short["installed"], 1);
        assert_eq!(short["token"], 2);
        assert_eq!(short["fpbFull"], true);
    }
    struct Probe(u32);
    impl ArmExchange for &mut Probe {
        fn exchange(
            &mut self,
            tunnel: u8,
            opcode: u8,
            body: &[u8],
            _: u64,
        ) -> Result<ExchangeReply, String> {
            assert_eq!((tunnel, opcode), (3, 14));
            self.0 += 1;
            if self.0 == 1 {
                assert_eq!(body, [0]);
                return Ok(ExchangeReply {
                    status: 0,
                    body: vec![1, 2, 8, 10, 254, 15, 0, 0],
                });
            }
            assert_eq!(&body[..2], &[11, 10]);
            assert_eq!(&body[16..], &0x1_0000_9000u64.to_le_bytes());
            let token = self.0 - 1;
            assert_eq!(&body[8..12], &token.to_le_bytes());
            if token == 2 {
                return Err("lost response".into());
            }
            let mut body = vec![10, 0, 0, 15];
            for word in [token, 0x410fd211, 5, 0x30003, 1, 15, 0]
                .into_iter()
                .chain(0..17)
            {
                body.extend(word.to_le_bytes());
            }
            Ok(ExchangeReply { status: 0, body })
        }
    }
    #[test]
    fn reuse_caps_and_never_replay_unknown_step() {
        let state = SharedNative::default();
        let mut probe = Probe(0);
        let mut step = || {
            execute(
                state.clone(),
                &mut probe,
                1_000_000,
                0x1_0000_9000,
                Apv2Action::StepRegisters,
            )
        };
        assert_eq!(step().unwrap().registers.unwrap()[16], 16);
        assert!(step().is_err());
        assert_eq!(probe.0, 3);
    }
}
