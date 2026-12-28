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
    if psoc6 {
        arm.reset_psoc6(true, timeout)?;
    } else {
        arm.reset_halt(timeout)?;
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

#[derive(Clone, Copy, Debug)]
pub(crate) struct DebugRoute {
    pub ap: u8,
    pub port: probex_cortex::apv2::Route,
}

impl DebugRoute {
    // The backend exposes the DFP link hook for configuring an Arm adapter.
    // Only emit the validated address. Never replay a pack's setup hooks.
    #[cfg(not(target_arch = "wasm32"))]
    fn link_script(self) -> Result<probex_cortex::Script, String> {
        probex_cortex::Script::parse(&format!(
            "int DfpConfigureLink(void) {{ PROBEX_DFP_DefaultApV2({}ULL); return 0; }}",
            self.port.base
        ))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn check(self, ap: u8, swd: bool, base: Option<u64>) -> Result<u64, String> {
        if self.ap != ap || !swd || base.is_some_and(|b| b != self.port.base) {
            return Err("Debug command does not match attached SWD core".into());
        }
        Ok(self.port.base)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn bind(self, arm: &mut Arm<'_>) -> Result<(), String> {
        arm.hook(
            Some(&self.link_script()?),
            "DfpConfigureLink",
            &mut None,
            &mut |_| {},
        )
    }
}

pub(crate) fn bundled_debug(
    name: &str,
    vendor: &str,
    core: &str,
    processor: Option<&str>,
    ap: u8,
) -> Result<Profile, String> {
    Profile::bundled_debug(name, vendor, core, processor, ap).or_else(|error| {
        // Additional logical selectors need not have their own Flash bank.
        let profile = Profile::load_target(name, Some(vendor), Some(core), processor, None, None)?;
        if profile.device().debug_route(ap)?.is_none() {
            return Err(error);
        }
        Ok::<_, String>(profile)
    })
}

impl DebugTarget {
    fn settings(self, pack: Option<&Path>) -> Result<(Settings, Option<DebugRoute>), String> {
        if self.pack_id.is_some() != pack.is_some() {
            return Err("DFP pack unavailable".into());
        }
        let profile = match pack {
            None => {
                if self.image_path.is_some() || self.support_path.is_some() {
                    return Err("Built-in scripts cannot load external files".into());
                }
                bundled_debug(
                    &self.device_name,
                    &self.vendor,
                    &self.core,
                    self.processor.as_deref(),
                    self.ap,
                )?
            }
            Some(path) => Profile::exact(
                crate::cortex_program::pack_catalog(path)?,
                &self.device_name,
                &self.vendor,
                &self.core,
                self.processor.as_deref(),
                self.ap,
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
        let route = d
            .debug_route(self.ap)?
            .map(|port| {
                // A debug route selects the MEM-AP. The live per-core check
                // below decides which transaction view it can use.
                if !matches!(link, ArmLink::Swd) {
                    return Err("APv2 debug requires SWD".into());
                }
                Ok::<_, String>(DebugRoute { ap: self.ap, port })
            })
            .transpose()?;
        let script = if d.ap != self.ap {
            let selected = route.ok_or("Missing debug selector")?;
            // Only a trusted multi-port description can share a processor profile.
            // Preserve the generated setup/reset hooks, changing just the default AP.
            if !matches!(d.apv2, Some(probex_cortex::apv2::Mapping::Board)) {
                return Err("Missing processor-specific debug profile".into());
            }
            let primary = d.debug_route(d.ap)?.ok_or("Missing default route")?;
            let source = d
                .script
                .as_ref()
                .and_then(|s| s.as_ref().ok())
                .ok_or("Missing DFP script")?;
            let select = |base| format!("PROBEX_DFP_DefaultApV2({base}ULL);");
            let original = select(primary.base);
            if source.matches(&original).count() != 1 {
                return Err("Ambiguous DFP route".into());
            }
            Some(probex_cortex::Script::parse(&source.replacen(
                &original,
                &select(selected.port.base),
                1,
            ))?)
        } else {
            None
        };
        let mut settings =
            profile.settings("ProbeX".into(), self.clock_hz, link, Some(self.ap), script)?;
        // A secondary core may have no flash-bank state of its own.
        // Resolve its transaction view from its own validated debug route.
        settings.security_state = route.and_then(|r| r.port.debug_state());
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
        Ok((settings, route))
    }
}

pub(crate) struct Lifecycle {
    pub(crate) route: Option<DebugRoute>,
    pub(crate) arm: Arm<'static>,
    settings: Settings,
    globals: Option<BTreeMap<String, i64>>,
    halt_reported: bool,
    view_request: probex_cortex::debug_view::Request,
}

impl Lifecycle {
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn debug_port(&self) -> (u8, crate::breakpoints::PointTransport) {
        (
            self.route.map_or(self.settings.ap, |r| r.ap),
            crate::breakpoints::PointTransport {
                clock_hz: self.settings.clock_hz,
                link: self.settings.link,
                route: self.route,
            },
        )
    }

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
            let implicit_view = target.security_state.is_none();
            let (mut settings, route) = target.settings(pack)?;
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
            use probex_cortex::debug_view::Request;
            let view_request = match settings.security_state {
                Some(_) if implicit_view => Request::PreferredSecure,
                Some(s) if s.security_view_for_core(&settings.core).is_some() => {
                    Request::Explicit(s)
                }
                _ => Request::Preserve,
            };
            let select = if let Some(route) = route {
                route
                    .port
                    .verify(Some(id), |addr| arm.word(addr), str::to_owned)
            } else {
                Ok(())
            };
            if let Err(error) = select
                .and_then(|()| arm.configure_debug_request(view_request))
                .and_then(|_| arm.check_core(&settings.core))
            {
                return arm
                    .disconnect(settings.script.as_ref(), &mut globals, report, Err(error))
                    .map(|_| id);
            }
            *state = Some(Self {
                route,
                arm,
                settings,
                globals,
                halt_reported: false,
                view_request,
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
                s.arm.configure_debug_request(s.view_request)?;
                s.hook("AfterHalt", report)?;
                let pc = confirmed_halt_pc(&mut s.arm)?;
                s.halt_reported = true;
                return Ok(pc);
            }
            Command::BeforeGo => {
                s.arm.configure_debug_request(s.view_request)?;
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
            || {
                let bridge = CortexWireBridge::new(exchange());
                #[cfg(target_arch = "wasm32")]
                let bridge = bridge.with_native(Default::default());
                Box::new(bridge)
            },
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

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn descriptor_routes_are_bound_to_the_selected_processor() {
    let target = |ap, link: &str, view: &str| {
        serde_json::from_value::<DebugTarget>(serde_json::json!({
            "vendor":"RaspberryPi","deviceName":"Pico2-RP2350","core":"Cortex-M33",
            "ap":ap,"clockHz":10000000,"link":link,"securityState":view
        }))
        .unwrap()
    };
    for (ap, base) in [(0, 0x2000), (1, 0x4000)] {
        let mut implicit = target(ap, "swd", "secure");
        implicit.security_state = None;
        assert_eq!(
            implicit.settings(None).unwrap().0.security_state,
            Some(CortexSecurityState::Secure)
        );
        let (settings, route) = target(ap, "swd", "secure").settings(None).unwrap();
        let route = route.unwrap();
        assert_eq!(settings.ap, ap);
        assert_eq!(route.check(ap, true, None).unwrap(), base);
        assert!(route.check(1 - ap, true, None).is_err());
        assert!(route.check(ap, true, Some(base + 4096)).is_err());
        assert!(route.check(ap, false, None).is_err());
    }
    assert!(target(2, "swd", "secure").settings(None).is_err());
    assert!(target(0, "jtag", "secure").settings(None).is_err());
    for (view, expected) in [
        ("non-secure", CortexSecurityState::NonSecure),
        ("disabled", CortexSecurityState::Disabled),
    ] {
        let (settings, route) = target(0, "swd", view).settings(None).unwrap();
        assert_eq!(settings.security_state, Some(expected));
        assert_eq!(route.unwrap().port.base, 0x2000);
        assert!(target(0, "jtag", view).settings(None).is_err());
    }
    assert!(target(0, "swd", "invalid").settings(None).is_err());
    let mut external = target(0, "swd", "secure");
    external.pack_id = Some("external".into());
    assert!(external.settings(None).is_err());
}
