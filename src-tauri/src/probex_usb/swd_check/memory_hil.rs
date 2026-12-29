// SPDX-License-Identifier: BSD-3-Clause
//! Run the desktop Cortex memory path against a single, borrowed SWD connection.
use super::*;
use crate::cortex_bridge::{ArmExchange, CortexWireBridge, ExchangeReply};
use crate::cortex_lifecycle::DebugRoute;
use probex_core::CortexWire;
use probex_cortex::{
    programmer::{Arm, ArmLink},
    Range,
};

struct Wire(Arc<ProbeXUsbState>, u32);

impl ArmExchange for Wire {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<ExchangeReply, String> {
        let (status, body) = tokio::runtime::Handle::current().block_on(
            self.0
                .cortex_debug_exchange(self.1, tunnel, opcode, body, timeout_ms),
        )?;
        Ok(ExchangeReply { status, body })
    }
}

fn word(arm: &mut Arm<'_>, address: u32) -> Result<u32, String> {
    let mut bytes = [0; 4];
    arm.debug_memory(address, &mut bytes, true)?;
    Ok(u32::from_le_bytes(bytes))
}

async fn with_target(
    profile: &probex_cortex::profile::Profile,
    ap: u8,
    run: impl FnOnce(&mut Arm<'_>) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    let device = profile.device();
    let route = device
        .debug_route(ap)?
        .map(|r| r.validate(true, true))
        .transpose()?;
    if route.is_none() && ap != device.ap {
        return Err("Unexpected MEM-AP selector".into());
    }
    with_probe(async move |state, session, id, hz| {
        let wire = Wire(state, session);
        tokio::task::spawn_blocking(move || {
            let mut bridge = CortexWireBridge::borrowed(wire);
            bridge.arm_dap_power_up(hz).map_err(|e| e.to_string())?;
            let mut arm = Arm::from_wire(Box::new(bridge), hz, ArmLink::Swd, ap, None);
            if let Some(port) = route {
                DebugRoute {
                    swd: true,
                    ap,
                    port,
                }
                .bind(&mut arm)?;
            }
            arm.with_debug_port(|arm| {
                use probex_cortex::debug_view::Request;
                if let Some(port) = route {
                    port.verify(Some(id), |address| word(arm, address), str::to_owned)?;
                }
                let request = if route.and_then(|r| r.debug_state()).is_some() {
                    Request::PreferredSecure
                } else {
                    Request::Preserve
                };
                arm.configure_debug_request(request)?;
                run(arm)
            })
        })
        .await
        .map_err(|e| e.to_string())?
    })
    .await
}

// The fixture defines the memory layout. Route selection stays in the device profile.
fn pico2() -> Result<probex_cortex::profile::Profile, String> {
    probex_cortex::profile::Profile::load_target("Pico2-RP2350", None, None, None, None, None)
}

#[tokio::test]
#[ignore = "requires PROBEX_HIL_DEVICE and a connected Cortex-M, optional PROBEX_HIL_PACK and PROBEX_HIL_PROCESSOR"]
async fn cortex_identity_hil() -> Result<(), String> {
    let name = std::env::var("PROBEX_HIL_DEVICE").map_err(|e| e.to_string())?;
    let pack = std::env::var_os("PROBEX_HIL_PACK").map(std::path::PathBuf::from);
    let processor = std::env::var("PROBEX_HIL_PROCESSOR").ok();
    let profile = probex_cortex::profile::Profile::load_target(
        &name,
        None,
        None,
        processor.as_deref(),
        None,
        pack.as_deref(),
    )?;
    with_target(&profile, profile.device().ap, |arm| {
        let id = word(arm, 0xe000_ed00)?;
        if id >> 24 != 0x41 || word(arm, 0xe000_ed00)? != id {
            return Err(format!("Invalid or unstable CPUID {id:#010x}"));
        }
        println!("CPUID {id:#010x}");
        Ok(())
    })
    .await
}

#[tokio::test]
#[ignore = "requires a powered Pico 2, run alone"]
async fn rp2350_memory_hil() -> Result<(), String> {
    with_target(&pico2()?, 1, |arm| {
        let mut expected = None;
        for i in 0..12 {
            for chunk in if i % 2 == 0 {
                [4080, 8160]
            } else {
                [8160, 4080]
            } {
                let start = std::time::Instant::now();
                let mut bytes = vec![0; 16320];
                for (index, part) in bytes.chunks_mut(chunk).enumerate() {
                    arm.debug_memory(0x10000000 + (index * chunk) as u32, part, true)?;
                }
                let elapsed = start.elapsed().as_micros();
                if *expected.get_or_insert_with(|| bytes.clone()) != bytes {
                    return Err("XIP reads differ".into());
                }
                println!("XIP chunk={chunk} elapsed_us={elapsed}");
            }
        }
        Ok(())
    })
    .await
}

#[tokio::test]
#[ignore = "requires a halted Pico 2 on AP1 with reserved scratch RAM, run alone"]
async fn rp2350_write_hil() -> Result<(), String> {
    let address = u32::from_str_radix(
        &std::env::var("PROBEX_SCRATCH").map_err(|e| e.to_string())?,
        16,
    )
    .map_err(|e| e.to_string())?;
    let ram = Range::new(0x20000000, 0x80000)?;
    if !address.is_multiple_of(4) || !ram.contains(Range::new(address, SCRATCH_BYTES as u32)?) {
        return Err("Invalid test RAM".into());
    }
    with_target(&pico2()?, 1, move |arm| {
        if word(arm, 0xe000edf0)? & (1 << 17) == 0 {
            return Err("Selected core is running".into());
        }
        check_scratch(|bytes, read| arm.debug_memory(address, bytes, read))
    })
    .await
}

const SCRATCH_BYTES: usize = 8160;

// The write may fail after a prefix. Always put the original bytes back and
// verify them before returning the test result.
fn check_scratch(mut io: impl FnMut(&mut [u8], bool) -> Result<(), String>) -> Result<(), String> {
    let mut backup = vec![0; SCRATCH_BYTES];
    io(&mut backup, true)?;
    let mut pattern = backup.clone();
    for (i, b) in pattern.iter_mut().enumerate() {
        *b ^= (i % 255 + 1) as u8;
    }
    let mut actual = vec![0; SCRATCH_BYTES];
    let test = (|| {
        io(&mut pattern, false)?;
        io(&mut actual, true)?;
        if actual != pattern {
            return Err("RAM write mismatch".to_string());
        }
        Ok(())
    })();
    let restore = (|| {
        io(&mut backup, false)?;
        io(&mut actual, true)?;
        if actual != backup {
            return Err("RAM restore mismatch".to_string());
        }
        Ok(())
    })();
    restore.map_err(|e| format!("RAM restore failed: {e}. Test result: {test:?}"))?;
    test
}

#[test]
fn scratch_recovers_partial_writes_and_checks_restoration() {
    for fault in [0, 1, 2, 3, 4, 5] {
        let original = vec![0x5a; SCRATCH_BYTES];
        let mut ram = original.clone();
        let mut step = 0;
        let result = check_scratch(|bytes, read| {
            step += 1;
            if step == fault {
                match step {
                    2 => ram[..7].copy_from_slice(&bytes[..7]),
                    5 => {
                        bytes.fill(0);
                        return Ok(());
                    }
                    _ => {}
                }
                return Err("injected failure".into());
            }
            if read {
                bytes.copy_from_slice(&ram);
            } else {
                ram.copy_from_slice(bytes);
            }
            Ok(())
        });
        assert_eq!(result.is_ok(), fault == 0);
        if fault == 1 {
            assert_eq!(step, 1);
        }
        if fault != 4 {
            assert_eq!(ram, original);
        }
        if fault >= 4 {
            assert!(result.unwrap_err().contains("RAM restore failed"));
        }
    }
}
