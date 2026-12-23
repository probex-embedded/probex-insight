// SPDX-License-Identifier: BSD-3-Clause
//! One script interpreter and DAP context per attached processor. Shared by
//! the Desktop USB session and the WebUSB worker, independent of Flash banks.
use crate::cortex_bridge::{ArmExchange, CortexWireBridge};
use probex_cortex::{
    profile::Profile,
    programmer::{Arm, ArmLink, CortexSecurityState, Progress, Settings},
};
use serde::Deserialize;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub(crate) fn arm_pc(arm: &mut probex_cortex::programmer::Arm<'_>) -> Result<u32, String> {
    arm.regs(&[probex_core::ArmCoreRegOp::Read(15)])?
        .first()
        .map(|pc| pc & !1)
        .ok_or_else(|| "Missing Cortex-M PC".into())
}

/// Reset the Cortex-M core via SYSRESETREQ, require S_RESET_ST evidence and
/// confirm reset release before halting. A halt alone cannot prove a reset.
/// Restore the original vector catch setting on every exit.
pub(crate) fn arm_reset_halt(
    arm: &mut probex_cortex::programmer::Arm<'_>,
    timeout: std::time::Duration,
) -> Result<u32, String> {
    reset_halt_with_reconnect(arm, timeout, false)
}

pub(crate) fn reset_halt_with_reconnect(
    arm: &mut Arm<'_>,
    timeout: std::time::Duration,
    psoc6: bool,
) -> Result<u32, String> {
    let demcr = arm.word(0xe000_edfc)?;
    let reset = (|| -> Result<(), String> {
        const RESET: u32 = 1 << 25;
        arm.write_word(0xe000_edfc, demcr | 1)?;
        if arm.word(0xe000_edfc)? & 1 == 0 {
            return Err("Cortex-M vector catch unavailable".into());
        }
        arm.write_word(0xe000_ed30, 0x1f)?;
        // S_RESET_ST is sticky. A second high sample could indicate the
        // target is still held in reset, so do not issue SYSRESETREQ.
        if arm.word(0xe000_edf0)? & RESET != 0 && arm.word(0xe000_edf0)? & RESET != 0 {
            return Err("Cortex-M reset already active".into());
        }
        // The write can lose its ACK during reset. Never retry the write.
        let mut last_error = arm.write_word(0xe000_ed0c, 0x05fa_0004).err();
        let deadline = probex_core::clock::Instant::now() + timeout;
        let mut saw_reset = false;
        let mut reconnect = false;
        loop {
            let status = if reconnect {
                probex_core::clock::sleep(std::time::Duration::from_millis(20));
                arm.reconnect_psoc6_debug()
                    .and_then(|_| arm.word(0xe000_edf0))
            } else {
                arm.word(0xe000_edf0)
            };
            reconnect = psoc6 && status.is_err();
            match status {
                Ok(dhcsr) if dhcsr & RESET != 0 => saw_reset = true,
                Ok(_) if saw_reset => break,
                Ok(_) => {}
                Err(error) => last_error = Some(error),
            }
            if probex_core::clock::Instant::now() >= deadline {
                let detail = last_error.as_deref().unwrap_or(if saw_reset {
                    "DHCSR.S_RESET_ST did not clear"
                } else {
                    "DHCSR.S_RESET_ST did not assert"
                });
                return Err(format!("Cortex reset did not complete: {detail}"));
            }
            probex_core::clock::sleep(std::time::Duration::from_millis(5));
        }
        arm.halt()
    })();
    let restore = arm.write_word(0xe000_edfc, demcr).and_then(|_| {
        if (arm.word(0xe000_edfc)? ^ demcr) & 1 != 0 {
            return Err("DEMCR vector catch restore failed".into());
        }
        Ok(())
    });
    match (reset, restore) {
        (Err(primary), Err(cleanup)) => {
            return Err(format!("{primary}; DEMCR restore failed: {cleanup}"))
        }
        (Err(error), _) | (_, Err(error)) => return Err(error),
        _ => {}
    }
    confirmed_halt_pc(arm)
}

fn confirmed_halt_pc(arm: &mut Arm<'_>) -> Result<u32, String> {
    let pc = arm_pc(arm)?;
    let status = arm.word(0xe000_edf0)?;
    if status & ((1 << 25) | (1 << 17)) != 1 << 17 {
        return Err("Cortex-M halt unconfirmed after reset".into());
    }
    Ok(pc)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DebugTarget {
    vendor: String,
    device_name: String,
    core: String,
    processor: Option<String>,
    pub(crate) ap: u8,
    clock_hz: u32,
    link: String,
    bypass_ir_bits: Option<u8>,
    swd_target_sel: Option<u32>,
    security_state: Option<String>,
    pub(crate) pack_id: Option<String>,
    support_path: Option<PathBuf>,
    image_path: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Command {
    Attach { target: Box<DebugTarget> },
    ResetHalt,
    BeforeGo,
    AfterHalt,
    Disconnect,
}

impl DebugTarget {
    fn settings(self, pack: Option<&Path>) -> Result<Settings, String> {
        if self.pack_id.is_some() != pack.is_some() {
            return Err("DFP pack unavailable".into());
        }
        let profile = match pack {
            None => {
                if self.image_path.is_some() || self.support_path.is_some() {
                    return Err("Built-in scripts cannot load external files".into());
                }
                Profile::bundled_debug(
                    &self.device_name,
                    &self.vendor,
                    &self.core,
                    self.processor.as_deref(),
                    self.ap,
                )?
            }
            Some(path) => Profile::load_with_ap(
                &self.device_name,
                Some(&self.vendor),
                self.processor.as_deref(),
                Some(self.ap),
                Some(path),
            )?,
        };
        let d = profile.device();
        if d.core != self.core
            || d.processor != self.processor
            || d.name != self.device_name
            || d.vendor != self.vendor
        {
            return Err("Cortex debug processor mismatch".into());
        }
        let link = match self.link.as_str() {
            "swd" => ArmLink::Swd,
            "jtag" => ArmLink::Jtag {
                bypass_ir_bits: self.bypass_ir_bits.unwrap_or(0),
            },
            _ => return Err("Invalid Cortex debug link".into()),
        };
        let mut settings =
            profile.settings("ProbeX".into(), self.clock_hz, link, Some(self.ap), None)?;
        if let Some(state) = self.security_state.as_deref() {
            crate::cortex_program::validate_security_state(
                &d.name,
                &d.core,
                Some(d.ap),
                Some(state),
            )?;
            settings.security_state = Some(match state {
                "secure" => CortexSecurityState::Secure,
                "non-secure" => CortexSecurityState::NonSecure,
                "disabled" => CortexSecurityState::Disabled,
                _ => return Err("Unknown debug security state".into()),
            });
        }
        crate::cortex_program::configure_script_inputs(
            &mut settings,
            self.swd_target_sel,
            self.image_path,
            self.support_path,
        )?;
        Ok(settings)
    }
}

pub(crate) struct Lifecycle {
    arm: Arm<'static>,
    settings: Settings,
    globals: Option<BTreeMap<String, i64>>,
    halt_reported: bool,
}

impl Lifecycle {
    fn hook(&mut self, name: &str, report: &mut dyn FnMut(Progress)) -> Result<(), String> {
        self.arm.hook(
            self.settings.script.as_ref(),
            name,
            &mut self.globals,
            report,
        )
    }

    fn run(
        state: &mut Option<Self>,
        command: Command,
        pack: Option<&Path>,
        exchange: impl FnOnce() -> Box<dyn probex_core::CortexWire>,
        report: &mut dyn FnMut(Progress),
    ) -> Result<u32, String> {
        if let Command::Attach { target } = command {
            if state.is_some() {
                return Err("Cortex script already attached".into());
            }
            let mut settings = target.settings(pack)?;
            let mut arm = Arm::from_wire(
                exchange(),
                settings.clock_hz,
                settings.link,
                settings.ap,
                None,
            );
            arm.debug_connection = true;
            arm.set_dfp_inputs(std::mem::take(&mut settings.dfp_inputs));
            let mut globals = None;
            let id = match arm.attach(settings.script.as_ref(), &mut globals, report) {
                Ok(id) => id,
                Err(error) => {
                    return arm
                        .disconnect(settings.script.as_ref(), &mut globals, report, Err(error))
                        .map(|_| 0)
                }
            };
            // A responsive debug port alone is insufficient. Verify the MEM-AP
            // after SetupTarget and before publishing a new core to either UI.
            if let Err(error) = arm
                .configure_debug_view(settings.security_state, &settings.core)
                .and_then(|_| arm.check_core(&settings.core))
            {
                return arm
                    .disconnect(settings.script.as_ref(), &mut globals, report, Err(error))
                    .map(|_| id);
            }
            *state = Some(Self {
                arm,
                settings,
                globals,
                halt_reported: false,
            });
            return Ok(id);
        }
        let s = state.as_mut().ok_or("Cortex script session is detached")?;
        match command {
            Command::Attach { .. } => unreachable!(),
            Command::Disconnect => {
                let mut s = state.take().unwrap();
                s.arm
                    .disconnect(s.settings.script.as_ref(), &mut s.globals, report, Ok(()))?;
            }
            Command::ResetHalt => {
                s.halt_reported = false;
                s.hook("BeforeResetTarget", report)?;
                if s.settings
                    .script
                    .as_ref()
                    .is_some_and(|script| script.has("ResetTarget"))
                {
                    s.hook("ResetTarget", report)?;
                    s.hook("AfterResetTarget", report)?;
                    s.arm.halt()?;
                } else {
                    arm_reset_halt(&mut s.arm, std::time::Duration::from_secs(3))?;
                    s.hook("AfterResetTarget", report)?;
                }
                s.arm
                    .configure_debug_view(s.settings.security_state, &s.settings.core)?;
                s.hook("AfterHalt", report)?;
                let pc = confirmed_halt_pc(&mut s.arm)?;
                s.halt_reported = true;
                return Ok(pc);
            }
            Command::BeforeGo => {
                s.arm
                    .configure_debug_view(s.settings.security_state, &s.settings.core)?;
                s.hook("BeforeGo", report)?;
                s.halt_reported = false;
            }
            Command::AfterHalt => {
                if !s.halt_reported {
                    s.hook("AfterHalt", report)?;
                    s.halt_reported = true;
                }
            }
        }
        Ok(0)
    }
    pub(crate) fn execute<E: ArmExchange + 'static>(
        state: &mut Option<Self>,
        command: Command,
        pack: Option<&Path>,
        exchange: impl FnOnce() -> E,
        mut query: impl FnMut(probex_cortex::programmer::DfpQuery),
    ) -> Result<u32, String> {
        let mut messages = Vec::new();
        let result = Self::run(
            state,
            command,
            pack,
            || Box::new(CortexWireBridge::new(exchange())),
            &mut |p| match p {
                Progress::Message(message) => {
                    if messages.len() == 16 {
                        messages.remove(0);
                    }
                    messages.push(message);
                }
                Progress::Query(q) => query(q),
                _ => {}
            },
        );
        result.map_err(|e| {
            if messages.is_empty() {
                e
            } else {
                format!("{}: {e}", messages.join(" / "))
            }
        })
    }
}
