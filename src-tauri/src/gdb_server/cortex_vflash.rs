// SPDX-License-Identifier: BSD-3-Clause
//! Cortex-M GDB `vFlash*` staging, memory map, and attached FLM/DFP execution.
//! Mirrors `probex-gdbserver/src/cortex_gdb/gdb_flash.rs` using `probex-cortex`.
use super::{rsp, ArmGdb, FlashFailure, Target};
use probex_cortex::{
    image::Segment,
    profile::Profile,
    programmer::{
        self, batch, dfp_flash, Arm, ArmLink, CortexSecurityState, FlashMethod, Settings,
        MAX_WORK_BYTES,
    },
    Range,
};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fmt::Write as _;

const MAX_FRAGMENTS: usize = 65_536;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub device: String,
    #[serde(default)]
    pub vendor: Option<String>,
    #[serde(default)]
    pub core: Option<String>,
    #[serde(default)]
    pub processor: Option<String>,
    #[serde(default)]
    pub ap: Option<u8>,
    #[serde(default)]
    pub bank_start: Option<u32>,
    #[serde(default)]
    pub bank_name: Option<String>,
    #[serde(default)]
    pub ram_start: Option<u32>,
    #[serde(default)]
    pub ram_size: Option<u32>,
    #[serde(default)]
    pub stack_bytes: Option<u32>,
    #[serde(default)]
    pub security_state: Option<String>,
    #[serde(default)]
    pub dpidr: Option<u32>,
}

pub(super) struct Config {
    bindings: Vec<batch::Binding>,
    settings: Settings,
    groups: Vec<(Range, u32)>,
    rom: Vec<Range>,
    dpidr: Option<u32>,
}

impl Config {
    pub(super) fn resolve(
        req: Request,
        arm: ArmGdb,
        arm_flash: &[crate::arm_context::Window],
    ) -> Result<Self, String> {
        let catalog = probex_cortex::catalog::Catalog::bundled_shared();
        let mut matches = catalog.devices.iter().filter(|d| {
            d.name == req.device
                && req.vendor.as_deref().is_none_or(|v| d.vendor == v)
                && req.core.as_deref().is_none_or(|c| d.core == c)
                && req
                    .processor
                    .as_deref()
                    .is_none_or(|p| d.processor.as_deref() == Some(p))
                && req.ap.is_none_or(|ap| d.ap == ap)
                && !d.banks.is_empty()
        });
        let device = matches
            .next()
            .ok_or_else(|| format!("Unknown Cortex-M Flash device '{}'", req.device))?;
        if matches.next().is_some() {
            return Err(format!(
                "Ambiguous Cortex-M Flash device '{}'; specify vendor/core/processor/ap",
                req.device
            ));
        }
        if device.ap != arm.ap {
            return Err(format!(
                "Flash profile AP {} differs from GDB session AP {}",
                device.ap, arm.ap
            ));
        }
        let profile = Profile::bundled_flash(
            &device.name,
            &device.vendor,
            &device.core,
            device.processor.as_deref(),
            device.ap,
        )?;
        let link = if arm.jtag {
            ArmLink::Jtag { bypass_ir_bits: 0 }
        } else {
            ArmLink::Swd
        };
        let mut settings = profile.settings("gdb".into(), arm.clock_hz, link, None, None)?;
        if let Some(sec) = req.security_state.as_deref() {
            settings.security_state = Some(match sec {
                "disabled" => CortexSecurityState::Disabled,
                "non-secure" => CortexSecurityState::NonSecure,
                "secure" => CortexSecurityState::Secure,
                other => return Err(format!("Unsupported securityState '{other}'")),
            });
        }
        let mut bindings = profile.bindings(
            &mut settings,
            req.bank_start,
            req.bank_name.as_deref(),
            None,
        )?;
        match (req.ram_start, req.ram_size) {
            (Some(start), Some(size)) => {
                let ram = Range::new(start, size)?;
                for binding in &mut bindings {
                    binding.ram = Some(ram);
                }
            }
            (None, None) => {}
            _ => {
                return Err("Both ramStart and ramSize are required for a manual work area".into());
            }
        }
        if let Some(stack) = req.stack_bytes {
            if stack == 0 {
                return Err("stackBytes must be nonzero".into());
            }
            for binding in &mut bindings {
                binding.stack_bytes = stack;
            }
        }
        let groups = collect_groups(&bindings, &settings)?;
        let rom = arm_flash
            .iter()
            .filter_map(|&[start, len, _]| Range::new(start, len).ok())
            .collect();
        Ok(Self {
            bindings,
            settings,
            groups,
            rom,
            dpidr: req.dpidr,
        })
    }

    pub(super) fn memory_map(&self) -> String {
        memory_map(&self.rom, &self.groups)
    }

    #[cfg(test)]
    pub(super) fn groups(&self) -> &[(Range, u32)] {
        &self.groups
    }

    fn work_limit(&self) -> u64 {
        if self.bindings.len() > 1 {
            return MAX_WORK_BYTES;
        }
        match &self.bindings[0].method {
            FlashMethod::Flm(_, bank) => programmer::flash_transaction_limit(bank),
            FlashMethod::Sequence(_) => MAX_WORK_BYTES,
        }
    }

    pub(super) fn check_span(&self, range: Range, aligned: bool) -> Result<(), String> {
        let mut position = u64::from(range.start);
        for &(group, size) in &self.groups {
            if position >= group.end() {
                continue;
            }
            let start = u64::from(group.start);
            if position < start {
                break;
            }
            let end = range.end().min(group.end());
            if aligned
                && [position, end]
                    .iter()
                    .any(|&address| (address - start) % u64::from(size) != 0)
            {
                return Err("GDB erase must start and end on Flash sector boundaries".into());
            }
            if end == range.end() {
                return Ok(());
            }
            position = end;
        }
        Err(format!(
            "GDB Flash range at {:#010x} is outside the selected geometry",
            range.start
        ))
    }

    pub(super) fn prepare<'a>(
        &'a self,
        image: &'a [Segment],
        erase: &[Range],
    ) -> Result<batch::Prepared<'a>, String> {
        batch::prepare(&self.bindings, image, erase, &self.settings)
    }
}

fn collect_groups(
    bindings: &[batch::Binding],
    settings: &Settings,
) -> Result<Vec<(Range, u32)>, String> {
    let mut groups = Vec::new();
    let mut local = settings.clone();
    for binding in bindings {
        binding.configure(&mut local);
        match &binding.method {
            FlashMethod::Flm(loader, bank) => {
                let bank = programmer::flm_geometry(loader, bank, &local)?;
                for (i, &(offset, size)) in loader.regions.iter().enumerate() {
                    let base = u64::from(loader.flash.start) + u64::from(offset);
                    let end = loader
                        .regions
                        .get(i + 1)
                        .map_or(loader.flash.end(), |&(next, _)| {
                            u64::from(loader.flash.start) + u64::from(next)
                        });
                    let width = u64::from(size);
                    let first =
                        base + u64::from(bank.start).saturating_sub(base).div_ceil(width) * width;
                    let last = base + bank.end().min(end).saturating_sub(base) / width * width;
                    if first < last {
                        groups.push((Range::new(first as u32, (last - first) as u32)?, size));
                    }
                }
            }
            FlashMethod::Sequence(flash) => {
                dfp_flash::check_script(settings.script.as_ref())?;
                if flash.page_size == 0 {
                    return Err("DFP Flash has no program page geometry".into());
                }
                for block in &flash.blocks {
                    let length = block
                        .size
                        .checked_mul(block.count)
                        .ok_or("DFP Flash block overflow")?;
                    let range = Range::new(block.start, length)?;
                    if !flash.region.contains(range) {
                        return Err("DFP erase block exceeds its Flash region".into());
                    }
                    groups.push((range, block.size));
                }
            }
        }
    }
    groups.sort_unstable_by_key(|(range, _)| range.start);
    if groups.is_empty() || groups.windows(2).any(|p| p[0].0.overlaps(p[1].0)) {
        return Err(
            "The selected Flash profile needs complete, non-overlapping erase blocks".into(),
        );
    }
    Ok(groups)
}

pub(super) fn memory_map(rom: &[Range], flash: &[(Range, u32)]) -> String {
    let mut spans: Vec<_> = rom.iter().map(|r| (u64::from(r.start), r.end())).collect();
    spans.sort_unstable();
    let mut union: Vec<(u64, u64)> = Vec::new();
    for (start, end) in spans {
        if let Some(last) = union.last_mut().filter(|last| start <= last.1) {
            last.1 = last.1.max(end);
        } else {
            union.push((start, end));
        }
    }
    // GDB requires disjoint regions. Expose unused Flash as ROM, with holes
    // for the sectors backed by the selected programming algorithm.
    let mut regions = Vec::new();
    for (mut start, end) in union {
        for &(group, _) in flash {
            let group_start = u64::from(group.start);
            if group_start >= end {
                break;
            }
            if group.end() > start {
                if group_start > start {
                    regions.push((start, group_start - start, 0));
                }
                start = group.end();
            }
        }
        if start < end {
            regions.push((start, end - start, 0));
        }
    }
    regions.extend(
        flash
            .iter()
            .map(|&(r, size)| (u64::from(r.start), u64::from(r.size), size)),
    );
    regions.sort_unstable_by_key(|r| r.0);
    let mut xml = String::from("<?xml version=\"1.0\"?><memory-map>");
    for (start, length, size) in regions {
        if size == 0 {
            write!(
                xml,
                "<memory type=\"rom\" start=\"{start:#x}\" length=\"{length:#x}\"/>"
            )
            .unwrap();
        } else {
            write!(
                xml,
                "<memory type=\"flash\" start=\"{start:#x}\" length=\"{length:#x}\"><property name=\"blocksize\">{size:#x}</property></memory>"
            )
            .unwrap();
        }
    }
    xml.push_str("</memory-map>");
    xml
}

#[derive(Default)]
pub(super) struct Stage {
    rejected: bool,
    erase: Vec<Range>,
    image: Vec<Segment>,
    erase_bytes: u64,
    image_bytes: u64,
}

impl Stage {
    pub(super) fn reject(&mut self) {
        self.erase.clear();
        self.image.clear();
        self.erase_bytes = 0;
        self.image_bytes = 0;
        self.rejected = true;
    }

    pub(super) fn stage(&mut self, config: &Config, cmd: &str, raw: &[u8]) -> Result<(), String> {
        if self.rejected {
            return Err("Earlier vFlash packet was rejected".into());
        }
        let result = if let Some(range) = cmd.strip_prefix("vFlashErase:") {
            self.erase(config, range)
        } else if cmd == "vFlashWrite" {
            self.write(config, raw)
        } else {
            Err("Malformed vFlash packet".into())
        };
        if result.is_err() {
            self.reject();
        }
        result
    }

    pub(super) fn finish(&mut self) -> Result<(Vec<Segment>, Vec<Range>), String> {
        let mut state = std::mem::take(self);
        if state.rejected {
            return Err("Earlier vFlash packet was rejected".into());
        }
        if state.erase.is_empty() && state.image.is_empty() {
            return Err("Empty vFlash transaction".into());
        }
        state.validate_coverage()?;
        Ok((state.image, state.erase))
    }

    fn erase(&mut self, config: &Config, range: &str) -> Result<(), String> {
        let (start, len) = range
            .split_once(',')
            .and_then(|(s, l)| rsp::number(s).zip(rsp::number(l)))
            .ok_or("Expected vFlashErase address and length")?;
        let region = Range::new(start, len)?;
        config.check_span(region, true)?;
        if self.erase.last() == Some(&region) {
            return Ok(());
        }
        if self.erase.len() == MAX_FRAGMENTS
            || self.erase_bytes + u64::from(region.size) > config.work_limit()
        {
            return Err("GDB erase transaction exceeds the Flash work limit".into());
        }
        self.erase.push(region);
        self.erase_bytes += u64::from(region.size);
        Ok(())
    }

    fn write(&mut self, config: &Config, raw: &[u8]) -> Result<(), String> {
        let data = raw
            .strip_prefix(b"vFlashWrite:")
            .ok_or("Expected vFlashWrite prefix")?;
        let split = data
            .iter()
            .position(|&b| b == b':')
            .ok_or("Expected vFlashWrite address and data")?;
        let address = std::str::from_utf8(&data[..split])
            .ok()
            .and_then(rsp::number)
            .ok_or("Invalid vFlashWrite address")?;
        let bytes = rsp::unescape(&data[split + 1..]).ok_or("Invalid vFlashWrite escape")?;
        if bytes.is_empty() {
            return Ok(());
        }
        let region = Range::new(address, bytes.len() as u32)?;
        config.check_span(region, false)?;
        if self.image_bytes + u64::from(region.size) > config.work_limit() {
            return Err("GDB write transaction exceeds the Flash work limit".into());
        }
        if let Some(last) = self.image.last_mut() {
            let start = u64::from(region.start);
            if last.region.end() > start {
                return Err("GDB Flash writes must be ordered and non-overlapping".into());
            }
            if last.region.end() == start {
                last.region.size += region.size;
                last.bytes.extend_from_slice(&bytes);
                self.image_bytes += u64::from(region.size);
                return Ok(());
            }
        }
        if self.image.len() == MAX_FRAGMENTS {
            return Err("GDB write transaction has too many disjoint regions".into());
        }
        self.image.push(Segment { region, bytes });
        self.image_bytes += u64::from(region.size);
        Ok(())
    }

    fn validate_coverage(&mut self) -> Result<(), String> {
        if self.erase.is_empty() {
            return Ok(());
        }
        self.erase.sort_unstable_by_key(|r| r.start);
        let mut ranges = self.erase.iter();
        let mut covered = 0;
        for segment in &self.image {
            let mut cursor = u64::from(segment.region.start).max(covered);
            while cursor < segment.region.end() {
                let Some(range) = ranges.next().filter(|r| u64::from(r.start) <= cursor) else {
                    return Err(format!(
                        "GDB write outside declared erase ranges at {cursor:#010x}"
                    ));
                };
                cursor = cursor.max(range.end());
            }
            covered = cursor;
        }
        Ok(())
    }
}

pub(super) async fn program(
    usb: &impl Target,
    config: std::sync::Arc<Config>,
    image: Vec<Segment>,
    erase: Vec<Range>,
) -> Result<(), FlashFailure> {
    use crate::cortex_bridge::{ArmExchange, CortexWireBridge, ExchangeReply, FrameRequest};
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
        .ok_or_else(|| FlashFailure::Rejected("Missing ARM GDB configuration".into()))?;

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::task::spawn_blocking(move || {
        let plan = config
            .prepare(&image, &erase)
            .map_err(FlashFailure::Rejected)?;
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
        let mut globals: Option<BTreeMap<String, i64>> = None;
        let dpidr = match config.dpidr {
            Some(id) => id,
            None => arm
                .attach(config.settings.script.as_ref(), &mut globals, &mut |_| {})
                .map_err(FlashFailure::Rejected)?,
        };
        plan.program_attached(&mut arm, dpidr, &mut globals, &mut |_| {})
            .map_err(FlashFailure::EnteredLoader)
    });
    while let Some(frame) = rx.recv().await {
        if !usb.current().await || usb.arm_config() != Some(cfg) {
            return Err(FlashFailure::EnteredLoader("Lost GDB debug session".into()));
        }
        let result = usb.patch_exchange(&frame).await;
        frame
            .reply
            .send(result)
            .map_err(|_| FlashFailure::EnteredLoader("Closed Cortex-M Flash loader".into()))?;
    }
    task.await
        .map_err(|e| FlashFailure::EnteredLoader(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stm32f1_config() -> Config {
        Config::resolve(
            Request {
                device: "STM32F103C8".into(),
                vendor: None,
                core: None,
                processor: None,
                ap: Some(0),
                bank_start: Some(0x0800_0000),
                bank_name: None,
                ram_start: None,
                ram_size: None,
                stack_bytes: None,
                security_state: None,
                dpidr: Some(0x1ba0_1477),
            },
            ArmGdb {
                jtag: false,
                epoch: 0,
                dwt_v2: false,
                ap: 0,
                clock_hz: 1_000_000,
            },
            &[[0x0800_0000, 0x1_0000, 0x0800_0000]],
        )
        .unwrap()
    }

    #[test]
    fn memory_map_and_staging_handle_binary_writes_and_reject_bad_packets() {
        let cfg = stm32f1_config();
        let xml = cfg.memory_map();
        assert!(xml.contains("type=\"flash\" start=\"0x8000000\" length=\"0x10000\""));
        assert!(xml.contains("<property name=\"blocksize\">0x400</property>"));

        let mut stage = Stage::default();
        stage.stage(&cfg, "vFlashErase:8000000,800", b"").unwrap();
        stage
            .stage(
                &cfg,
                "vFlashWrite",
                b"vFlashWrite:8000000:\x00\xff}\x03}\x04}]",
            )
            .unwrap();
        stage
            .stage(&cfg, "vFlashWrite", b"vFlashWrite:8000005:ab")
            .unwrap();
        let (image, erase) = stage.finish().unwrap();
        assert_eq!(erase.len(), 1);
        assert_eq!(image.len(), 1);
        assert_eq!(image[0].bytes, b"\x00\xff#$}ab");
        assert!(cfg.prepare(&image, &erase).is_ok());

        // Misaligned erase and out-of-coverage write fail closed.
        let mut bad = Stage::default();
        assert!(bad.stage(&cfg, "vFlashErase:8000001,400", b"").is_err());
        assert!(bad.finish().is_err());

        let mut uncovered = Stage::default();
        uncovered
            .stage(&cfg, "vFlashErase:8000000,400", b"")
            .unwrap();
        uncovered
            .stage(&cfg, "vFlashWrite", b"vFlashWrite:8000400:abcd")
            .unwrap();
        assert!(uncovered.finish().is_err());
    }

    #[test]
    fn memory_map_exposes_unused_rom_holes_disjointly() {
        let rom = [Range::new(0x0800_0000, 0x4000).unwrap()];
        let flash = [(Range::new(0x0800_1000, 0x1000).unwrap(), 0x400)];
        let xml = memory_map(&rom, &flash);
        assert_eq!(
            xml,
            "<?xml version=\"1.0\"?><memory-map>\
<memory type=\"rom\" start=\"0x8000000\" length=\"0x1000\"/>\
<memory type=\"flash\" start=\"0x8001000\" length=\"0x1000\"><property name=\"blocksize\">0x400</property></memory>\
<memory type=\"rom\" start=\"0x8002000\" length=\"0x2000\"/>\
</memory-map>"
        );
    }

    #[test]
    fn psoc6_config_resolves_with_512b_sectors() {
        let cfg = Config::resolve(
            Request {
                device: "CY8C624ABZI-S2D44".into(),
                vendor: None,
                core: Some("Cortex-M0+".into()),
                processor: Some("CM0+".into()),
                ap: Some(1),
                bank_start: Some(0x1000_0000),
                bank_name: None,
                ram_start: None,
                ram_size: None,
                stack_bytes: None,
                security_state: None,
                dpidr: Some(0x6ba0_2477),
            },
            ArmGdb {
                jtag: false,
                epoch: 0,
                dwt_v2: false,
                ap: 1,
                clock_hz: 1_000_000,
            },
            &[],
        )
        .unwrap();
        assert_eq!(
            cfg.groups()[0],
            (Range::new(0x1000_0000, 0x20_0000).unwrap(), 512)
        );
    }

    struct MockCortexFlashTarget {
        cfg: Config,
        fail_loader: bool,
        committed: std::sync::Mutex<Vec<(Vec<Segment>, Vec<Range>)>>,
    }

    impl Target for MockCortexFlashTarget {
        fn cortex_flash(&self) -> Option<&Config> {
            Some(&self.cfg)
        }
        async fn program_cortex_flash(
            &self,
            image: Vec<Segment>,
            erase: Vec<Range>,
        ) -> Result<(), FlashFailure> {
            if self.fail_loader {
                return Err(FlashFailure::EnteredLoader("mock loader fault".into()));
            }
            self.committed.lock().unwrap().push((image, erase));
            Ok(())
        }
        async fn current(&self) -> bool {
            true
        }
        async fn threads(&self) -> Option<std::sync::Arc<super::super::Threads>> {
            Some(std::sync::Arc::new(super::super::Threads::default()))
        }
        async fn writable(&self, _addr: u32, _len: usize) -> bool {
            false
        }
        async fn trigger(&self, _install: bool, _args: &[u8]) -> Result<Vec<u8>, String> {
            Err("unused".into())
        }
        async fn publish(&self, _points: Vec<super::super::Point>) {}
        async fn control(&self, action: u8) -> Result<bool, String> {
            Ok(action == 6)
        }
        async fn transact_v2_frame(
            &self,
            _tunnel: u8,
            _op: u8,
            _aux: u8,
            _body: &[u8],
            _timeout: u64,
        ) -> Result<Vec<u8>, String> {
            Err("unused".into())
        }
        fn arm_config(&self) -> Option<ArmGdb> {
            Some(ArmGdb {
                jtag: false,
                epoch: 0,
                dwt_v2: false,
                ap: 0,
                clock_hz: 1_000_000,
            })
        }
    }

    async fn rsp_call(
        stream: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin),
        payload: &[u8],
    ) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let sum = payload.iter().fold(0u8, |acc, &b| acc.wrapping_add(b));
        let mut frame = Vec::with_capacity(payload.len() + 4);
        frame.push(b'$');
        frame.extend_from_slice(payload);
        frame.extend_from_slice(format!("#{sum:02x}").as_bytes());
        stream.write_all(&frame).await.unwrap();
        let mut buf = [0u8; 4096];
        let mut out = Vec::new();
        loop {
            let n = stream.read(&mut buf).await.unwrap();
            assert!(n > 0);
            out.extend_from_slice(&buf[..n]);
            if let Some(end) = out.iter().position(|&b| b == b'#') {
                if out.len() >= end + 3 {
                    let start = out.iter().position(|&b| b == b'$').unwrap();
                    return String::from_utf8_lossy(&out[start + 1..end]).into_owned();
                }
            }
        }
    }

    #[tokio::test]
    async fn rsp_vflash_advertises_map_commits_binary_and_fails_closed() {
        let server = super::super::GdbServerState::default();
        server
            .running
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let target = MockCortexFlashTarget {
            cfg: stm32f1_config(),
            fail_loader: false,
            committed: Default::default(),
        };
        let (mut client, srv) = tokio::io::duplex(8192);
        let task = tokio::spawn(async move {
            let clean = super::super::serve_session(srv, &target, &server).await;
            (clean, target.committed.lock().unwrap().clone())
        });
        assert!(rsp_call(&mut client, b"qSupported")
            .await
            .contains("qXfer:memory-map:read+"));
        let map = rsp_call(&mut client, b"qXfer:memory-map:read::0,400").await;
        assert!(map.starts_with('l') && map.contains("type=\"flash\""));
        assert_eq!(
            rsp_call(&mut client, b"vFlashErase:8000000,400").await,
            "OK"
        );
        assert_eq!(
            rsp_call(&mut client, b"vFlashWrite:8000000:\x00\xff}\x03}\x04}]").await,
            "OK"
        );
        assert_eq!(rsp_call(&mut client, b"vFlashDone").await, "OK");
        // Malformed packet poisons the staged erase so Done refuses to commit.
        assert_eq!(
            rsp_call(&mut client, b"vFlashErase:8000400,400").await,
            "OK"
        );
        assert_eq!(rsp_call(&mut client, b"vFlashErase:bad").await, "E01");
        assert_eq!(rsp_call(&mut client, b"vFlashDone").await, "E01");
        drop(client);
        let (clean, committed) = task.await.unwrap();
        assert!(clean);
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].0[0].bytes, b"\x00\xff#$}");
        assert_eq!(
            committed[0].1,
            vec![Range::new(0x0800_0000, 0x400).unwrap()]
        );

        // EnteredLoader returns E0E and locks the session fail-closed.
        let server2 = super::super::GdbServerState::default();
        server2
            .running
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let fail_target = MockCortexFlashTarget {
            cfg: stm32f1_config(),
            fail_loader: true,
            committed: Default::default(),
        };
        let (mut client2, srv2) = tokio::io::duplex(8192);
        let task2 =
            tokio::spawn(
                async move { super::super::serve_session(srv2, &fail_target, &server2).await },
            );
        assert_eq!(
            rsp_call(&mut client2, b"vFlashErase:8000000,400").await,
            "OK"
        );
        assert_eq!(rsp_call(&mut client2, b"vFlashDone").await, "E0E");
        assert_eq!(rsp_call(&mut client2, b"?").await, "E01");
        drop(client2);
        assert!(!task2.await.unwrap());
    }
}
