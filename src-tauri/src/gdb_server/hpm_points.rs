// SPDX-License-Identifier: BSD-3-Clause
//! RSP Z0 is a logical request. Patch an entire run in one pass and
//! retain verified patches only while the stopped hart can be displaced safely.
use super::{fence, read, registers, set, vflash::Sectors, Config, Enabled, Target};
use crate::gdb_server::{rv_point_args, FlashFailure, GdbSessionContext, Point};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::Write,
    path::PathBuf,
};
use tauri::{AppHandle, Manager};

const EBREAK: u32 = 0xb000;
const DCSR: u16 = 0x7b0;
#[derive(serde::Deserialize)]
enum Mode {
    Auto,
    SW,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PointPolicy {
    pub(in crate::gdb_server) key: String,
    pub(in crate::gdb_server) cortex: Option<crate::gdb_server::cortex_points::Profile>,
    mode: Mode,
}

pub(crate) struct Options {
    config: Config,
    mode: Mode,
    path: PathBuf,
}
pub(crate) fn journal_path(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    if !key.starts_with("probex.flashBP.v1.") || key.len() > 1024 {
        return Err("Invalid breakpoint key".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("flash-points");
    let path = dir.join(format!("{:x}.json", Sha256::digest(key.as_bytes())));
    if path
        .with_extension("pending")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err(format!(
            "Interrupted GDB Flash operation. Verify target and Flash before recovery. Backup: {}",
            path.with_extension("pending").display()
        ));
    }
    Ok(path)
}
impl PointPolicy {
    pub(in crate::gdb_server) fn software(&self) -> bool {
        matches!(self.mode, Mode::SW)
    }
    pub(in crate::gdb_server) fn resolve(
        self,
        app: &AppHandle,
        flash: Option<Config>,
    ) -> Result<Options, String> {
        let path = journal_path(app, &self.key)?;
        if path.try_exists().map_err(|e| e.to_string())? {
            return Err("Reconnect to recover GDB Flash breakpoints".into());
        }
        Ok(Options {
            config: flash.ok_or("Enable GDB Flash first")?,
            mode: self.mode,
            path,
        })
    }
}
impl Options {
    #[cfg(test)]
    pub(super) fn mock(config: Config, path: PathBuf, auto: bool) -> Self {
        Self {
            config,
            path,
            mode: if auto { Mode::Auto } else { Mode::SW },
        }
    }
    pub(crate) fn covers(&self, addr: u32) -> bool {
        self.config
            .enabled_banks()
            .iter()
            .any(|b| b.region.contains(addr))
    }
    pub(crate) fn software(&self) -> bool {
        matches!(self.mode, Mode::SW)
    }
    fn save(&self, run: &Run) -> Result<[u8; 32], String> {
        let mut options = serde_json::json!({"xpi0":self.config.primary.options});
        if self.config.enabled != Enabled::Auto {
            options["enabled"] = serde_json::json!(self.config.enabled);
        }
        if let Some(b) = self
            .config
            .secondary
            .filter(|b| b.controller != self.config.primary.controller)
        {
            options["xpi1"] = serde_json::json!(b.options);
        }
        // Same schema as FlashRun. Desktop recovery reconstructs all allowed
        // patches and checks the live sector before writing anything.
        let sectors = run
            .original
            .iter()
            .map(|(base, original)| {
                serde_json::json!({
                    "base":base,"original":original,"expected":run.patched[base]
                })
            })
            .collect::<Vec<_>>();
        let addresses = run.armed.iter().map(|p| p.1).collect::<Vec<_>>();
        let bytes = serde_json::to_vec(&serde_json::json!({
            "ready": true, "sectors": sectors, "addresses": addresses,
            "options": options, "dcsr": run.dcsr
        }))
        .map_err(|e| e.to_string())?;
        fs::create_dir_all(self.path.parent().ok_or("No journal directory")?)
            .map_err(|e| e.to_string())?;
        if self.path.try_exists().map_err(|e| e.to_string())? {
            return Err("GDB XPI recovery pending".into());
        }
        let pending = self.path.with_extension("pending");
        let mut file = fs::File::create_new(&pending)
            .map_err(|e| format!("Cannot create recovery record: {e}"))?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        if fs::read(&pending).map_err(|e| e.to_string())? != bytes {
            return Err("Invalid recovery record".into());
        }
        Ok(Sha256::digest(bytes).into())
    }
    // Only a fully verified patch may be recovered automatically. A lost
    // loader receipt requires manual inspection even if bytes appear correct.
    fn verified(&self) -> Result<(), String> {
        fs::rename(self.path.with_extension("pending"), &self.path).map_err(|e| e.to_string())
    }
    fn begin_restore(&self) -> Result<(), String> {
        fs::rename(&self.path, self.path.with_extension("pending")).map_err(|e| e.to_string())
    }
    fn clear(&self) -> Result<(), String> {
        fs::remove_file(self.path.with_extension("pending")).map_err(|e| e.to_string())
    }
}

struct Run {
    armed: BTreeSet<Point>,
    original: Sectors,
    patched: Sectors,
    dcsr: u32,
    journal_digest: [u8; 32],
}
#[derive(Default)]
pub(crate) struct Session {
    points: BTreeSet<Point>,
    run: Option<Run>,
    hit: Option<u32>,
    parked: bool,
}
impl Run {
    fn effect(&self, regs: &[u32], andes: bool) -> Option<Vec<(u16, u32)>> {
        let pc = regs[32];
        let &(_, _, size) = self.armed.iter().find(|p| p.1 == pc)?;
        let mut original = Vec::new();
        for addr in pc..pc + size {
            let (&base, bytes) = self.original.range(..=addr).next_back()?;
            original.push(*bytes.get((addr - base) as usize)?);
        }
        let writes = crate::hpm_step::plan(pc, &original, regs, andes)?;
        let next = writes.last()?.1;
        if self
            .armed
            .iter()
            .any(|&(_, start, width)| width == 4 && next == start + 2)
        {
            return None;
        }
        Some(writes)
    }
    async fn verify(&self, usb: &impl Target) -> Result<(), String> {
        let opts = usb.point_options().ok_or("Missing XPI profile")?;
        let journal = fs::read(&opts.path).map_err(|e| e.to_string())?;
        if Sha256::digest(journal)[..] != self.journal_digest {
            return Err("Flash breakpoint recovery record changed".into());
        }
        for (&base, bytes) in &self.patched {
            if read(usb, 0x27, base, bytes.len()).await? != *bytes {
                return Err("XPI changed during debugging".into());
            }
        }
        Ok(())
    }
}

impl Session {
    fn inside_patch(&self, pc: u32) -> bool {
        self.points
            .iter()
            .any(|&(_, start, width)| width == 4 && start + 2 == pc)
    }
    pub(crate) fn parked(&self) -> bool {
        self.parked
    }
    // Reads of an installed EBREAK show the underlying application bytes.
    // Do not hide a target modification.
    pub(crate) fn overlay(&self, addr: u32, data: &mut [u8]) {
        let Some(run) = self.run.as_ref().filter(|_| self.parked) else {
            return;
        };
        for (offset, byte) in data.iter_mut().enumerate() {
            let Some(a) = addr.checked_add(offset as u32) else {
                break;
            };
            let Some((&base, bytes)) = run.patched.range(..=a).next_back() else {
                continue;
            };
            let i = (a - base) as usize;
            if bytes.get(i) == Some(&*byte) {
                *byte = run.original[&base][i];
            }
        }
    }

    pub(crate) fn forget_hit(&mut self) {
        self.hit = None;
    }
    pub(crate) fn keys(&self) -> impl Iterator<Item = Point> + '_ {
        self.points.iter().copied()
    }
    pub(crate) fn contains(&self, p: Point) -> bool {
        self.points.contains(&p)
    }
    pub(crate) fn active(&self) -> bool {
        self.run.is_some()
    }
    pub(crate) fn remove(&mut self, p: Point) -> bool {
        self.points.remove(&p)
    }
    pub(crate) fn conflicts(&self, p: Point, hw: &HashMap<Point, Vec<u8>>) -> bool {
        self.points
            .iter()
            .chain(hw.keys())
            .any(|q| q.0 <= 1 && q.1 == p.1)
    }
    pub(crate) fn insert(&mut self, p: Point) -> String {
        if !matches!(p.2, 2 | 4) || p.1.checked_add(p.2).is_none() {
            return "E01".into();
        }
        self.points.insert(p);
        "OK".into()
    }
    async fn plan(&self, usb: &impl Target, opts: &Options, dcsr: u32) -> Result<Run, String> {
        let banks = opts.config.enabled_banks();
        // Hybrid aliases of one controller must never be mixed in one run.
        let mut controllers = HashMap::new();
        for &(_, addr, width) in &self.points {
            let bank = banks
                .iter()
                .find(|b| b.region.contains(addr))
                .ok_or("Disabled XPI bank")?;
            if !bank.region.contains(addr + width - 1)
                || controllers
                    .insert(bank.controller, bank.region.base)
                    .is_some_and(|base| base != bank.region.base)
            {
                return Err("Cross-bank instruction or mixed XPI aliases".into());
            }
        }
        let mut original = Sectors::new();
        let mut patched = Sectors::new();
        let mut end = 0;
        for &(_, addr, width) in &self.points {
            let bank = banks
                .iter()
                .find(|b| b.region.contains(addr))
                .ok_or("Disabled XPI bank")?;
            if addr < end || !bank.region.contains(addr + width - 1) {
                return Err("Overlapping or out-of-bank XPI instruction".into());
            }
            end = addr + width;
            let block = bank.region.block;
            for a in [addr, end - 1] {
                let base = a & !(block - 1);
                if let std::collections::btree_map::Entry::Vacant(e) = original.entry(base) {
                    let bytes = read(usb, 0x27, base, block as usize).await?;
                    patched.insert(base, bytes.clone());
                    e.insert(bytes);
                }
            }
            let index = |a: u32| (a & !(block - 1), (a & (block - 1)) as usize);
            let bytes: Vec<_> = (addr..end)
                .map(|a| {
                    let (b, i) = index(a);
                    original[&b][i]
                })
                .collect();
            let patch: &[u8] = match bytes[0] & 3 {
                3 if width == 4 && bytes[0] & 31 != 31 => &[0x73, 0, 0x10, 0],
                0..=2 if width == 2 => &[2, 0x90],
                _ => return Err("Invalid XPI instruction width".into()),
            };
            if bytes == patch {
                return Err("Existing EBREAK".into());
            }
            for (a, value) in (addr..end).zip(patch) {
                let (b, i) = index(a);
                patched.get_mut(&b).unwrap()[i] = *value;
            }
        }
        Ok(Run {
            armed: self.points.clone(),
            original,
            patched,
            dcsr,
            journal_digest: [0; 32],
        })
    }
}

async fn set_break_bits(usb: &impl Target, dcsr: u32) -> Result<(), String> {
    set(usb, &[(DCSR, dcsr)]).await?;
    if (registers(usb).await?[41] ^ dcsr) & EBREAK != 0 {
        return Err("DCSR breakpoint bits not confirmed".into());
    }
    fence(usb).await
}
impl GdbSessionContext {
    async fn suspend_triggers(&mut self, usb: &impl Target) -> Result<Vec<Point>, String> {
        if self.rv_points.values().any(Vec::is_empty) {
            return Err("Workbench owns a trigger".into());
        }
        let keys: Vec<_> = self.rv_points.keys().copied().collect();
        for key in &keys {
            if let Err(e) = usb.trigger(false, &self.rv_points[key]).await {
                self.flash_failed = true;
                return Err(e);
            }
            self.rv_points.remove(key);
        }
        usb.publish(Vec::new()).await;
        Ok(keys)
    }
    async fn reinstall(&mut self, usb: &impl Target, keys: Vec<Point>) -> Result<(), String> {
        for key in keys {
            let (k, a, w) = key;
            let args = rv_point_args(k, a, w).ok_or("Invalid saved trigger")?;
            let ticket = usb
                .trigger(true, &args)
                .await
                .inspect_err(|_| self.flash_failed = true)?;
            self.rv_points.insert(key, ticket);
        }
        usb.publish(
            self.rv_points
                .keys()
                .copied()
                .chain(self.xpi.keys())
                .collect(),
        )
        .await;
        Ok(())
    }
    // Preserve the installed points across a verified software stop. GNU
    // GDB may remove and reinsert Z0 while stopped. Compare the complete set
    // at the next continue instead of rewriting sectors for each packet.
    pub(crate) async fn stop_xpi(&mut self, usb: &impl Target, signal: u8) -> Result<(), String> {
        if self.xpi.parked && signal == 5 {
            return Ok(());
        }
        if let (5, Some(run), Some(opts)) = (signal, &self.xpi.run, usb.point_options()) {
            if let Ok(regs) = registers(usb).await {
                if run.effect(&regs, opts.config.andes_perf).is_some() {
                    run.verify(usb)
                        .await
                        .inspect_err(|_| self.flash_failed = true)?;
                    self.xpi.hit = Some(regs[32]);
                    self.xpi.parked = true;
                    return Ok(());
                }
            }
        }
        self.finish_xpi(usb, true).await
    }

    // Return false only before any register write. Never retry a partial
    // commit as a hardware step: the instruction might execute twice.
    pub(crate) async fn displace_xpi(
        &mut self,
        usb: &impl Target,
        single: bool,
    ) -> Result<bool, String> {
        if !self.xpi.parked {
            return Ok(false);
        }
        let run = self.xpi.run.as_ref().ok_or("Missing Flash run")?;
        let same = run.armed == self.xpi.points;

        if !usb.control(6).await? {
            return Err("Lost halted hart".into());
        }
        run.verify(usb)
            .await
            .inspect_err(|_| self.flash_failed = true)?;
        let before = registers(usb).await?;
        if !single && self.xpi.hit.is_none() {
            if !same || self.xpi.inside_patch(before[32]) || before[41] & 0x8000 == 0 {
                self.finish_xpi(usb, true).await?;
                return Ok(false);
            }
            self.xpi.parked = false;
            return Ok(true);
        }
        let andes = usb.point_options().is_some_and(|o| o.config.andes_perf);
        let Some(writes) = run
            .effect(&before, andes)
            .filter(|_| self.xpi.hit == Some(before[32]))
        else {
            self.finish_xpi(usb, true).await?;
            return Ok(false);
        };
        let mut expected = before[..33].to_vec();
        for &(r, v) in &writes {
            expected[if r == DCSR + 1 {
                32
            } else {
                (r - 0x1000) as usize
            }] = v;
        }
        // GNU GDB implements stepi by moving Z0 to the computed successor
        // and continuing. Stop there before executing any unpatched code.
        let temporary = !single && !same && self.xpi.points.iter().any(|p| p.1 == expected[32]);
        if !single && !same && !temporary {
            self.finish_xpi(usb, true).await?;
            return Ok(false);
        }
        self.flash_failed = true;
        set(usb, &writes).await?;
        let after = registers(usb).await?;
        if after[..33] != expected || !usb.control(6).await? {
            return Err("Unconfirmed XPI instruction step".into());
        }
        self.flash_failed = false;
        self.xpi.hit = None;
        self.xpi.parked = single || temporary;
        Ok(true)
    }
    pub(crate) async fn prepare_xpi(&mut self, usb: &impl Target) -> Result<bool, String> {
        if self.displace_xpi(usb, false).await? {
            return Ok(self.xpi.parked);
        }
        if self.xpi.points.is_empty() {
            self.xpi.hit = None;
            return Ok(false);
        }
        let opts = usb.point_options().ok_or("No XPI configuration")?;
        if !usb.control(6).await? {
            return Err("Halt before arming Flash points".into());
        }
        let regs = registers(usb).await?;
        let pc = regs[32];
        if self.xpi.hit == Some(pc) && self.xpi.points.iter().any(|p| p.1 == pc) {
            // The original instruction is back in NOR. Execute exactly once.
            // A lost step acknowledgement (including a branch back to PC)
            // must never authorize a second execution.
            self.flash_failed = true;
            if !usb.control(3).await? {
                return Err("Unconfirmed step".into());
            }
            let after = registers(usb).await?;
            self.flash_failed = false;
            if (after[41] >> 6) & 7 != 4 || self.xpi.points.iter().any(|p| p.1 == after[32]) {
                self.xpi.hit = Some(after[32]);
                return Ok(true);
            }
        }
        self.xpi.hit = None;
        let live = registers(usb).await?;
        if self.xpi.inside_patch(live[32]) {
            return Err("PC is inside a 32-bit XPI breakpoint".into());
        }
        let mut run = self.xpi.plan(usb, opts, live[41]).await?;
        let keys = self.suspend_triggers(usb).await?;
        run.journal_digest = match opts.save(&run) {
            Ok(hash) => hash,
            Err(error) => {
                self.reinstall(usb, keys).await?;
                return Err(error);
            }
        };
        match usb.program_flash(&run.patched, Some(&run.original)).await {
            Ok(()) => {}
            Err(FlashFailure::Rejected(e)) => {
                self.reinstall(usb, keys).await?;
                opts.clear()?;
                return Err(e);
            }
            Err(FlashFailure::EnteredLoader(e)) => {
                self.flash_failed = true;
                return Err(e);
            }
        }
        opts.verified().inspect_err(|_| self.flash_failed = true)?;
        let bits = run.dcsr | EBREAK;
        self.xpi.run = Some(run);
        // Some harts implement only EBREAKM.
        let enable = async {
            set(usb, &[(DCSR, bits)]).await?;
            if registers(usb).await?[41] & 0x8000 == 0 {
                return Err("EBREAKM unavailable".to_owned());
            }
            fence(usb).await
        }
        .await;
        if let Err(error) = enable {
            self.finish_xpi(usb, false).await?;
            self.reinstall(usb, keys).await?;
            return Err(error);
        }
        self.reinstall(usb, keys).await?;
        Ok(false)
    }
    pub(crate) async fn finish_xpi(
        &mut self,
        usb: &impl Target,
        rearm: bool,
    ) -> Result<(), String> {
        if !self.xpi.active() {
            return Ok(());
        }
        if self.flash_failed {
            return Err("XPI recovery required".into());
        }
        let result = self.restore_xpi(usb, rearm).await;
        if let Err(e) = &result {
            self.flash_failed = true;
            eprintln!("GDB Flash breakpoint recovery required: {e}");
        }
        result
    }
    async fn restore_xpi(&mut self, usb: &impl Target, rearm: bool) -> Result<(), String> {
        let opts = usb.point_options().ok_or("Missing XPI profile")?;
        let regs = registers(usb).await?;
        if !self.xpi.parked {
            self.xpi.hit = ((regs[41] >> 6) & 7 == 1
                && self.xpi.points.iter().any(|p| p.1 == regs[32]))
            .then_some(regs[32]);
        }
        let keys = self.suspend_triggers(usb).await?;
        let run = self.xpi.run.as_ref().ok_or("No XPI run")?;
        run.verify(usb).await?;
        opts.begin_restore()?;
        usb.program_flash(&run.original, Some(&run.patched))
            .await
            .map_err(|e| match e {
                FlashFailure::Rejected(s) | FlashFailure::EnteredLoader(s) => s,
            })?;
        set_break_bits(usb, (regs[41] & !EBREAK) | (run.dcsr & EBREAK)).await?;
        opts.clear()?;
        self.xpi.run = None;
        self.xpi.parked = false;
        if rearm {
            self.reinstall(usb, keys).await?;
        }
        Ok(())
    }
    pub(crate) async fn abort_xpi(&mut self, usb: &impl Target) {
        if self.xpi.active() {
            if matches!(usb.control(1).await, Ok(true)) {
                let _ = self.finish_xpi(usb, true).await;
            } else {
                self.flash_failed = true;
            }
        }
    }
}
