// SPDX-License-Identifier: BSD-3-Clause
use super::{arm_read_u32, arm_write_u32, Point, Target};
use crate::cortex_flash::{code_start, nvmc_profile, probe_step, sector, sector_at, sector_base};
use crate::cortex_flash::{identity_for, Journal, Pages, CONFIG, PAGE, READY};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, io::Write, path::PathBuf};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    pub part: u32,
    pub pages: u32,
    pub device: Option<String>,
}
impl Profile {
    pub fn ap(&self) -> u8 {
        crate::cortex_flash::generic(self.part).map_or(0, |g| g.ap)
    }
    pub fn valid(&self) -> bool {
        if self.part >> 30 == 1 {
            return crate::cortex_flash::generic(self.part).is_some_and(|g| {
                self.device.as_ref() == Some(&g.device) && self.pages == g.pages()
            });
        }
        match &self.device {
            Some(device) => crate::cortex_patch::binding(device) == Ok((self.part, self.pages)),
            None => nvmc_profile(self.part, self.pages),
        }
    }
    pub fn contains(&self, addr: u32) -> bool {
        let start = code_start(self.part);
        let end = crate::cortex_flash::flash_base(self.part) + sector(self.part) * self.pages;
        addr >= start && addr < end && addr & 1 == 0
    }
}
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

fn backup(journal: &Journal) -> Vec<u8> {
    #[derive(serde::Serialize)]
    struct Backup<'a> {
        journal: &'a Journal,
        checksum: [u8; 32],
    }
    let checksum = Sha256::digest(serde_json::to_vec(journal).unwrap()).into();
    serde_json::to_vec(&Backup { journal, checksum }).unwrap()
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
    for _ in 0..512 {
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
        if addr == 0x4001e508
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
fn io(error: std::io::Error) -> String {
    error.to_string()
}

impl Session {
    pub fn active(&self) -> bool {
        self.run.is_some()
    }
    pub fn original(&self, pc: u32) -> Option<u16> {
        let (j, _) = self.run.as_ref()?;
        j.addresses.binary_search(&pc).ok()?;
        let base = sector_base(j.identity[0], pc);
        let data = &j.original[&base];
        let i = (pc - base) as usize;
        Some(u16::from_le_bytes([data[i], data[i + 1]]))
    }
    pub fn overlay(&self, addr: u32, bytes: &mut [u8]) {
        if let Some((j, _)) = &self.run {
            for &a in &j.addresses {
                let base = sector_base(j.identity[0], a);
                for i in 0..2 {
                    if let Some(b) = bytes.get_mut((a + i).wrapping_sub(addr) as usize) {
                        if *b == [0, 0xbe][i as usize] {
                            *b = j.original[&base][(a + i - base) as usize]
                        }
                    }
                }
            }
        }
    }
    pub async fn verify(&self, usb: &impl Target) -> Result<(), String> {
        if let Some((j, patched)) = &self.run {
            let path = &usb.cortex_options().ok_or("Missing Flash profile")?.path;
            if identity_for(j.identity[0], checks(usb).await?)? != j.identity
                || fs::read(path).map_err(io)? != backup(j)
            {
                return Err("Flash backup or device changed".into());
            }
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
        // S_RETIRE_ST may describe application execution before the first
        // halt sample. A new retirement after this point invalidates it.
        state[1] &= !(1 << 24);
        let mut live = Pages::new();
        let addresses: Vec<_> = self.points.iter().map(|p| p.1).collect();
        for base in addresses
            .iter()
            .map(|&a| sector_base(options.profile.part, a))
            .collect::<BTreeSet<_>>()
        {
            if !options.profile.contains(base) {
                return Err("Outside code Flash".into());
            }
            let unit = sector_at(options.profile.part, base);
            live.insert(base, usb.read_memory(base, unit as usize).await?);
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
        let data = backup(&journal);
        let path = &options.path;
        if !restore {
            fs::create_dir_all(path.parent().ok_or("Missing journal directory")?).map_err(io)?;
            let mut file = fs::File::create_new(path).map_err(io)?;
            file.write_all(&data).map_err(io)?;
            file.sync_all().map_err(io)?;
            self.run = Some((journal.clone(), plan.patched.clone()));
        }
        if fs::read(path).map_err(io)? != data {
            return Err("Backup changed".into());
        }
        if let Some(device) = &options.profile.device {
            if !plan.flm.is_empty() {
                let pending = path.with_extension("pending");
                if pending.try_exists().map_err(io)? {
                    return Err("Interrupted debug FLM".into());
                }
                fs::rename(path, &pending).map_err(io)?;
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
            for (&base, ops) in &plan.actions {
                if checks(usb).await? != state
                    || usb.read_memory(base, unit as usize).await? != live[&base]
                    || fs::read(path).map_err(io)? != data
                {
                    return Err("Flash target changed".into());
                }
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
        if self.uncertain {
            let pending = path.with_extension("pending");
            if fs::read(&pending).map_err(io)? != data || path.try_exists().map_err(io)? {
                return Err("FLM backup changed".into());
            }
            fs::rename(&pending, path).map_err(io)?;
            self.uncertain = false;
        }
        if restore {
            if fs::read(path).map_err(io)? != data {
                return Err("Backup changed".into());
            }
            fs::remove_file(path).map_err(io)?;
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
