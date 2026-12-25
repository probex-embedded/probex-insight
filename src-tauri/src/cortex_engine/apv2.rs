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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cortex_bridge::ExchangeReply;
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
