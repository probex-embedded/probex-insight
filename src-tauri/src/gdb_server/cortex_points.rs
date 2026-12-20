// SPDX-License-Identifier: BSD-3-Clause
use super::{arm_read_u32, arm_write_u32, Point, Target};
use crate::cortex_flash::{identity, Journal, Pages, CHECKS, CONFIG, PAGE, READY};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, io::Write, path::PathBuf};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    pub part: u32,
    pub pages: u32,
}
pub(super) struct Options {
    pub profile: Profile,
    pub path: PathBuf,
    pub software: bool,
}
#[derive(Default)]
pub(super) struct Session {
    pub points: BTreeSet<Point>,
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
    let mut values = [0; 11];
    // Do not touch vendor MMIO until the live CPU matches the backend.
    values[0] = arm_read_u32(usb, CHECKS[0]).await?;
    crate::cortex_flash::require_m4(values[0])?;
    for (addr, value) in CHECKS.into_iter().zip(&mut values).skip(1) {
        *value = arm_read_u32(usb, addr).await?;
    }
    let id = identity(values)?;
    let profile = &usb.cortex_options().ok_or("Missing Flash profile")?.profile;
    if id[0] != profile.part || id[2] != profile.pages {
        return Err("Wrong nRF52 target".into());
    }
    Ok(values)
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
        let data = &j.original[&(pc / PAGE * PAGE)];
        let i = (pc % PAGE) as usize;
        Some(u16::from_le_bytes([data[i], data[i + 1]]))
    }
    pub fn overlay(&self, addr: u32, bytes: &mut [u8]) {
        if let Some((j, _)) = &self.run {
            for &a in &j.addresses {
                for i in 0..2 {
                    if let Some(b) = bytes.get_mut((a + i).wrapping_sub(addr) as usize) {
                        if *b == [0, 0xbe][i as usize] {
                            *b = j.original[&(a / PAGE * PAGE)][((a + i) % PAGE) as usize]
                        }
                    }
                }
            }
        }
    }
    pub async fn verify(&self, usb: &impl Target) -> Result<(), String> {
        if let Some((j, patched)) = &self.run {
            let path = &usb.cortex_options().ok_or("Missing Flash profile")?.path;
            if identity(checks(usb).await?)? != j.identity
                || fs::read(path).map_err(io)? != backup(j)
            {
                return Err("Flash backup or device changed".into());
            }
            for (&base, page) in patched {
                if usb.read_memory(base, PAGE as usize).await? != *page {
                    return Err("Patched page changed".into());
                }
            }
        }
        Ok(())
    }
    pub async fn update(&mut self, usb: &impl Target, restore: bool) -> Result<(), String> {
        if restore != self.active() || self.points.is_empty() {
            return Ok(());
        }
        let options = usb.cortex_options().ok_or("Missing Cortex policy")?;
        let state = checks(usb).await?;
        let mut live = Pages::new();
        let addresses: Vec<_> = self.points.iter().map(|p| p.1).collect();
        for base in addresses
            .iter()
            .map(|a| a / PAGE * PAGE)
            .collect::<BTreeSet<_>>()
        {
            if base >= PAGE * state[8] {
                return Err("Outside code Flash".into());
            }
            live.insert(base, usb.read_memory(base, PAGE as usize).await?);
        }
        let journal = match &self.run {
            Some((j, _)) => j.clone(),
            None => Journal {
                identity: identity(state)?,
                addresses,
                original: live.clone(),
            },
        };
        let plan = journal.plan(state, &live, restore)?;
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
        for (&base, ops) in &plan.actions {
            if checks(usb).await? != state
                || usb.read_memory(base, PAGE as usize).await? != live[&base]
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
            if usb.read_memory(base, PAGE as usize).await? != expected[&base] {
                return Err("NVMC verification failed".into());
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
            if usb.read_memory(base, PAGE as usize).await? != *page {
                return Err("Flash page changed during transaction".into());
            }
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
