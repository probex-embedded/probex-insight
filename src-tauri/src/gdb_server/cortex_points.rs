// SPDX-License-Identifier: BSD-3-Clause
use super::{arm_read_u32, arm_write_u32, Point, Target};
use crate::cortex_flash::{identity_for, probe_step, sector, Journal, Pages, CONFIG, PAGE, READY};
pub(crate) use probex_cortex::cortex_points::Profile;
use probex_cortex::cortex_points::{
    backup_bytes, begin_pending, finish_pending, normalize_probe_state, original_halfword,
    overlay_bkpt, remove_backup_file, sector_spans, verify_backup_file, write_backup_file,
    NVMC_ERASE_PAGE_ADDR, NVMC_READY_POLLS,
};
use std::{collections::BTreeSet, path::PathBuf};

pub(super) struct Options {
    pub profile: Profile,
    pub path: PathBuf,
    pub software: bool,
}
#[derive(Default)]
pub(super) struct Session {
    pub points: BTreeSet<Point>,
    pub uncertain: bool,
    run: Option<(Journal, Pages)>,
}

async fn checks(usb: &impl Target) -> Result<[u32; 11], String> {
    let mut values = Vec::with_capacity(crate::cortex_flash::MAX_PROBE_WORDS);
    let profile = &usb.cortex_options().ok_or("Missing Flash profile")?.profile;
    loop {
        let step = probe_step(
            profile.part,
            profile.pages,
            profile.device.as_deref(),
            &values,
        )
        .ok_or("Wrong or busy Cortex Flash target")?;
        if step.identity.is_some() {
            return Ok(values[..11].try_into().unwrap());
        }
        for address in step.reads {
            values.push(arm_read_u32(usb, address).await?);
        }
    }
}
async fn ready(usb: &impl Target) -> Result<(), String> {
    for _ in 0..NVMC_READY_POLLS {
        if arm_read_u32(usb, READY).await? == 1 {
            return Ok(());
        }
    }
    Err("NVMC timeout".into())
}
async fn write(usb: &impl Target, ops: &[(u32, u32)]) -> Result<(), String> {
    for &(addr, value) in ops {
        arm_write_u32(usb, addr, value).await?;
        ready(usb).await?;
        if addr == NVMC_ERASE_PAGE_ADDR
            && usb
                .read_memory(value, PAGE as usize)
                .await?
                .iter()
                .any(|&b| b != 255)
        {
            return Err("NVMC page erase was not confirmed".into());
        }
        if addr == CONFIG && arm_read_u32(usb, CONFIG).await? != value {
            return Err("NVMC mode rejected".into());
        }
    }
    Ok(())
}
impl Session {
    pub fn active(&self) -> bool {
        self.run.is_some()
    }
    pub fn original(&self, pc: u32) -> Option<u16> {
        original_halfword(&self.run.as_ref()?.0, pc)
    }
    pub fn overlay(&self, addr: u32, bytes: &mut [u8]) {
        if let Some((j, _)) = &self.run {
            overlay_bkpt(j, addr, bytes);
        }
    }
    pub async fn verify(&self, usb: &impl Target) -> Result<(), String> {
        if let Some((j, patched)) = &self.run {
            let path = &usb.cortex_options().ok_or("Missing Flash profile")?.path;
            if identity_for(j.identity[0], checks(usb).await?)? != j.identity {
                return Err("Flash backup or device changed".into());
            }
            verify_backup_file(path, &backup_bytes(j), "Flash backup or device changed")?;
            for (&base, page) in patched {
                if usb.read_memory(base, page.len()).await? != *page {
                    return Err("Patched page changed".into());
                }
            }
        }
        Ok(())
    }
    pub async fn update(&mut self, usb: &impl Target, restore: bool) -> Result<(), String> {
        if self.uncertain {
            return Err("Unconfirmed debug FLM context".into());
        }
        if restore != self.active() || self.points.is_empty() {
            return Ok(());
        }
        let options = usb.cortex_options().ok_or("Missing Cortex policy")?;
        if !options.profile.valid() || (!options.software && options.profile.part >> 30 == 1) {
            return Err("Invalid profile".into());
        }
        let unit = sector(options.profile.part);
        let mut state = checks(usb).await?;
        normalize_probe_state(&mut state);
        let mut live = Pages::new();
        let addresses: Vec<_> = self.points.iter().map(|p| p.1).collect();
        for (base, size) in sector_spans(&options.profile, &addresses)? {
            live.insert(base, usb.read_memory(base, size as usize).await?);
        }
        let journal = match &self.run {
            Some((j, _)) => j.clone(),
            None => Journal {
                identity: identity_for(options.profile.part, state)?,
                addresses,
                original: live.clone(),
            },
        };
        let plan = journal.plan(state, &live, restore)?;
        if let Some(device) = &options.profile.device {
            if !plan.flm.is_empty() {
                debug_patch(
                    usb,
                    crate::cortex_patch::Request {
                        device: device.clone(),
                        journal: journal.clone(),
                        restore,
                        preflight: true,
                    },
                )
                .await?;
            }
        }
        let data = backup_bytes(&journal);
        let path = &options.path;
        if !restore {
            write_backup_file(path, &data)?;
            self.run = Some((journal.clone(), plan.patched.clone()));
        }
        verify_backup_file(path, &data, "Backup changed")?;
        if let Some(device) = &options.profile.device {
            if !plan.flm.is_empty() {
                begin_pending(path)?;
                self.uncertain = true;
                debug_patch(
                    usb,
                    crate::cortex_patch::Request {
                        device: device.clone(),
                        journal: journal.clone(),
                        preflight: false,
                        restore,
                    },
                )
                .await?;
            }
        } else {
            self.uncertain = true;
            for (&base, ops) in &plan.actions {
                if checks(usb).await? != state
                    || usb.read_memory(base, unit as usize).await? != live[&base]
                {
                    return Err("Flash target changed".into());
                }
                verify_backup_file(path, &data, "Flash target changed")?;
                if let Err(e) = write(usb, ops).await {
                    if ready(usb).await.is_ok() {
                        write(usb, &[(CONFIG, 0)]).await?
                    }
                    return Err(e);
                }
                let expected = if restore {
                    &journal.original
                } else {
                    &plan.patched
                };
                if usb.read_memory(base, unit as usize).await? != expected[&base] {
                    return Err("NVMC verification failed".into());
                }
            }
        }
        if checks(usb).await? != state {
            return Err("Target changed during Flash verification".into());
        }
        for (&base, page) in if restore {
            &journal.original
        } else {
            &plan.patched
        } {
            if usb.read_memory(base, page.len()).await? != *page {
                return Err("Flash page changed during transaction".into());
            }
        }
        if options.profile.device.is_some() && self.uncertain {
            finish_pending(path, &data)?;
        }
        self.uncertain = false;
        if restore {
            remove_backup_file(path, &data)?;
            self.run = None;
        }
        Ok(())
    }
}

// Keep the synchronous FLM runner off the RSP task. Each frame is
// acknowledged by the same live target before the next one is issued.
async fn debug_patch(
    usb: &impl Target,
    request: crate::cortex_patch::Request,
) -> Result<(), String> {
    use crate::cortex_bridge::{ArmExchange, CortexWireBridge, ExchangeReply, FrameRequest};
    use probex_cortex::programmer::{Arm, ArmLink};
    struct Bridge(tokio::sync::mpsc::UnboundedSender<FrameRequest>);
    impl ArmExchange for Bridge {
        fn exchange(
            &mut self,
            tunnel: u8,
            opcode: u8,
            body: &[u8],
            timeout_ms: u64,
        ) -> Result<ExchangeReply, String> {
            let (reply, rx) = std::sync::mpsc::sync_channel(1);
            self.0
                .send(FrameRequest {
                    tunnel,
                    opcode,
                    body: body.to_vec(),
                    timeout_ms,
                    reply,
                })
                .map_err(|_| "Lost RSP owner")?;
            rx.recv().map_err(|_| "Lost RSP frame")?
        }
    }
    let cfg = usb
        .arm_config()
        .filter(|a| usb.cortex_options().is_some_and(|o| o.profile.ap() == a.ap))
        .ok_or("Mismatched Cortex Flash AP")?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::task::spawn_blocking(move || {
        let link = if cfg.jtag {
            ArmLink::Jtag { bypass_ir_bits: 0 }
        } else {
            ArmLink::Swd
        };
        let mut arm = Arm::from_wire(
            Box::new(CortexWireBridge::new(Bridge(tx))),
            cfg.clock_hz,
            link,
            cfg.ap,
            None,
        );
        crate::cortex_patch::execute(&mut arm, request)
    });
    while let Some(frame) = rx.recv().await {
        if !usb.current().await || usb.arm_config() != Some(cfg) {
            return Err("Lost GDB debug session".into());
        }
        let result = usb.patch_exchange(&frame).await;
        frame
            .reply
            .send(result)
            .map_err(|_| "Closed debug loader")?;
    }
    task.await.map_err(|e| e.to_string())?
}
