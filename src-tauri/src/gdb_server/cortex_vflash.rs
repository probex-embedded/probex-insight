// SPDX-License-Identifier: BSD-3-Clause
//! Cortex-M GDB `vFlash*` staging, memory map, and attached FLM/DFP execution.
use super::{rsp, ArmGdb, FlashFailure, Target};
use probex_cortex::{
    catalog::Catalog,
    gdb_flash as flash,
    image::Segment,
    profile::Profile,
    programmer::{batch, Arm, CortexSecurityState, Settings},
    Range,
};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub pack_id: Option<String>,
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
    flash: flash::Profile,
    settings: Settings,
    rom: Vec<Range>,
    dpidr: Option<u32>,
}

impl Config {
    pub(super) fn resolve(
        req: Request,
        arm: ArmGdb,
        arm_flash: &[crate::arm_context::Window],
        catalog: std::sync::Arc<Catalog>,
    ) -> Result<Self, String> {
        let profile = Profile::from_selection(
            catalog,
            &req.device,
            req.vendor.as_deref(),
            req.core.as_deref(),
            req.processor.as_deref(),
            req.ap,
        )?;
        let device = profile.device();
        if device.banks.is_empty() {
            return Err(format!("No Flash bank for {}", device.name));
        }
        if device.ap != arm.ap {
            return Err(format!(
                "Flash profile AP {} differs from GDB session AP {}",
                device.ap, arm.ap
            ));
        }
        if req.pack_id.is_some() {
            if device.script.is_some() || req.bank_start.is_none() || req.bank_name.is_none() {
                return Err("Select a DFP Flash algorithm without a target script for GDB".into());
            }
            crate::cortex_program::validate_security_state(
                &device.name,
                &device.core,
                req.ap,
                req.security_state.as_deref(),
            )?;
        }
        let link = arm.link();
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
        let flash = flash::Profile::from_bindings(bindings, &settings)?;
        let rom = arm_flash
            .iter()
            .filter_map(|&[start, len, _]| Range::new(start, len).ok())
            .collect();
        Ok(Self {
            flash,
            settings,
            rom,
            dpidr: req.dpidr,
        })
    }

    pub(super) fn memory_map(&self, ram: &[(u32, u64)]) -> String {
        let ram: Vec<_> = ram
            .iter()
            .filter_map(|&(start, end)| {
                let size = end.checked_sub(u64::from(start))?.try_into().ok()?;
                Range::new(start, size).ok()
            })
            .collect();
        self.flash.memory_map(&self.rom, &ram)
    }

    pub(super) fn prepare<'a>(
        &'a self,
        image: &'a [Segment],
        erase: &[Range],
    ) -> Result<batch::Prepared<'a>, String> {
        self.flash.prepare(image, erase, &self.settings)
    }
}

#[derive(Default)]
pub(super) struct Stage(flash::Transaction);

impl Stage {
    pub(super) fn reject(&mut self) {
        self.0.reject();
    }

    pub(super) fn stage(&mut self, config: &Config, cmd: &str, raw: &[u8]) -> Result<(), String> {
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
        self.0.finish()
    }

    fn erase(&mut self, config: &Config, range: &str) -> Result<(), String> {
        let (start, len) = range
            .split_once(',')
            .and_then(|(s, l)| rsp::number(s).zip(rsp::number(l)))
            .ok_or("Expected vFlashErase address and length")?;
        self.0.erase(&config.flash, Range::new(start, len)?)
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
        self.0.write(&config.flash, address, bytes)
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
        let link = cfg.link();
        let mut arm = Arm::from_wire(
            Box::new(CortexWireBridge::borrowed(Bridge(tx))),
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

    #[test]
    fn imported_flm_resolves_in_its_own_catalog_on_the_selected_ap() {
        let bytes = crate::cortex_engine::pack_fixture::mock_pack_bytes();
        let mut catalog = Catalog::open_bytes("mock.pack", &bytes).unwrap();
        let mut other = catalog.devices[0].clone();
        other.processor = Some("secondary".into());
        catalog.devices.push(other);
        let catalog = std::sync::Arc::new(catalog);
        let req: Request = serde_json::from_value(serde_json::json!({
            "packId": "f".repeat(64), "device": "MOCKM4", "vendor": "Example",
            "core": "Cortex-M4", "ap": 0, "bankStart": 0x0800_0000, "bankName": "mock.flm",
            "securityState": "disabled"
        }))
        .unwrap();
        let arm = ArmGdb {
            jtag_flags: None,
            swd_flags: 0,
            psoc6: false,
            epoch: 0,
            dwt_v2: false,
            ap: 0,
            clock_hz: 10_000_000,
        };
        let config = Config::resolve(req.clone(), arm, &[], catalog.clone()).unwrap();
        assert_eq!(
            config.flash.groups()[0],
            (Range::new(0x0800_0000, 0x80000).unwrap(), 2048)
        );
        assert!(
            Config::resolve(req.clone(), ArmGdb { ap: 1, ..arm }, &[], catalog.clone()).is_err()
        );
        let wrong = Request {
            bank_name: Some("other.flm".into()),
            ..req
        };
        assert!(Config::resolve(wrong, arm, &[], catalog).is_err());
    }

    fn stm32f1_config() -> Config {
        Config::resolve(
            Request {
                pack_id: None,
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
                jtag_flags: None,
                swd_flags: 0,
                psoc6: false,
                epoch: 0,
                dwt_v2: false,
                ap: 0,
                clock_hz: 1_000_000,
            },
            &[[0x0800_0000, 0x1_0000, 0x0800_0000]],
            Catalog::bundled_shared(),
        )
        .unwrap()
    }

    #[test]
    fn memory_map_and_staging_handle_binary_writes_and_reject_bad_packets() {
        let cfg = stm32f1_config();
        let xml = cfg.memory_map(&[
            (0x2200_0000, 0x221a_0000),
            (0x2201_0000, 0x2202_0000),
            (0x07ff_f000, 0x0800_1000),
        ]);
        assert_eq!(xml.matches(r#"type="ram""#).count(), 2);
        assert!(xml.contains(r#"type="ram" start="0x7fff000" length="0x1000""#));
        assert!(xml.contains(r#"type="ram" start="0x22000000" length="0x1a0000""#));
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
        let xml = flash::memory_map(&rom, &[], &flash);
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
                pack_id: None,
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
                jtag_flags: None,
                swd_flags: 0,
                psoc6: false,
                epoch: 0,
                dwt_v2: false,
                ap: 1,
                clock_hz: 1_000_000,
            },
            &[],
            Catalog::bundled_shared(),
        )
        .unwrap();
        assert_eq!(
            cfg.flash.groups()[0],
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
                jtag_flags: None,
                swd_flags: 0,
                psoc6: false,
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
