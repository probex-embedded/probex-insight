// SPDX-License-Identifier: BSD-3-Clause
//! HPM board adapter for the same pinned RV32 XPI loader packaged by Insight.
use super::{rv32, vflash, Target, TUNNEL_RISCV_DEBUG};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

const LOADER: &[u8] = include_bytes!("../../../public/loaders/hpm_xpi_flash.bin");
const LOADER_HASH: [u8; 32] = [
    0x22, 0x93, 0x50, 0x8c, 0x6, 0x93, 0x86, 0x7b, 0xcb, 0xa9, 0x17, 0xa, 0xc9, 0xd3, 0xfd, 0x10,
    0xbe, 0xe0, 0x33, 0x8, 0x2c, 0xf8, 0xe6, 0x35, 0xef, 0x52, 0x33, 0x4f, 0xb6, 0xd7, 0x1f, 0xdf,
];
const WORK: u32 = 0x1050;
const STACK: u32 = 0x5090;
const ILM: usize = 0x50a0;
const ERASE_BLOCK: u32 = 4096;

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct Options {
    header: u32,
    opt0: u32,
    opt1: u32,
}

impl Options {
    fn valid(self) -> bool {
        self.header == 0xfcf9_0002 || (self.header == 0xfcf9_0001 && self.opt1 == 0)
    }
}

#[derive(Clone, Copy, Default, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Enabled {
    #[default]
    Auto,
    Xpi0,
    #[serde(rename = "xpi0_hybrid")]
    Hybrid,
    Xpi1,
    Both,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    #[serde(default)]
    enabled: Enabled,
    board: String,
    options: Option<Options>,
    secondary_options: Option<Options>,
}

#[derive(Clone, Copy)]
pub(super) struct Config {
    andes_perf: bool,
    enabled: Enabled,
    primary: Controller,
    secondary: Option<Controller>,
}
impl Config {
    fn enabled_banks(self) -> Vec<Controller> {
        self.banks()
            .filter(|b| match self.enabled {
                Enabled::Auto => b.controller == self.primary.controller,
                Enabled::Xpi0 => b.onboard,
                Enabled::Xpi1 | Enabled::Hybrid => !b.onboard,
                Enabled::Both => true,
            })
            .collect()
    }
    fn banks(self) -> impl Iterator<Item = Controller> {
        std::iter::once(self.primary).chain(self.secondary)
    }
    pub(super) fn regions(self) -> Vec<vflash::Region> {
        self.banks().map(|b| b.region).collect()
    }
}

#[derive(Clone, Copy)]
struct Controller {
    onboard: bool,
    pub(super) region: vflash::Region,
    controller: u32,
    options: Options,
}

#[derive(serde::Deserialize)]
struct Part {
    #[serde(rename = "coreArch")]
    core_arch: String,
    cores: u32,
    boards: Vec<Board>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Board {
    id: String,
    flash_base: u32,
    #[serde(rename = "flashSizeKB")]
    flash_size_kb: u32,
    xpi_banks: Vec<Bank>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bank {
    name: String,
    flash_base: u32,
    length: u32,
    controller_base: u32,
    #[serde(flatten)]
    options: Options,
}

fn catalog() -> &'static std::collections::HashMap<String, Part> {
    use std::{collections::HashMap, sync::OnceLock};
    static CATALOG: OnceLock<HashMap<String, Part>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("../hpm-catalog.json"))
            .expect("bundled HPM board catalog")
    })
}

pub(super) fn single_core(memory: &str) -> bool {
    catalog().get(memory).is_some_and(|part| part.cores == 1)
}

pub(super) fn resolve(memory: &str, request: Request) -> Result<Config, String> {
    let parts = catalog();
    let board = parts
        .get(memory)
        .and_then(|part| {
            part.boards.iter().find(|board| {
                board.id == request.board && (part.cores == 1 || board.xpi_banks.len() == 2)
            })
        })
        .ok_or("GDB Flash requires a matching HPM board profile")?;
    let hybrid = matches!(board.xpi_banks.as_slice(), [a,b]
        if a.name == "xpi0" && b.name == "xpi0_hybrid" && a.controller_base == b.controller_base);
    if hybrid && (request.secondary_options.is_some() || request.enabled == Enabled::Xpi1)
        || !hybrid && request.enabled == Enabled::Hybrid
    {
        return Err("Invalid Hybrid XPI selection or separate controller options".into());
    }
    let (bank, secondary) = match board.xpi_banks.as_slice() {
        [primary] if request.secondary_options.is_none() => (primary, None),
        [primary, secondary]
            if (hybrid || primary.controller_base != secondary.controller_base)
                && secondary.controller_base != 0
                && secondary.options.valid()
                && u64::from(primary.flash_base) + u64::from(primary.length)
                    <= u64::from(secondary.flash_base) =>
        {
            (
                primary,
                Some(Controller {
                    onboard: false,
                    region: vflash::Region::new(
                        secondary.flash_base,
                        secondary.length,
                        ERASE_BLOCK,
                    )
                    .ok_or("Invalid secondary XPI window")?,
                    controller: secondary.controller_base,
                    options: if hybrid {
                        request.options.unwrap_or(primary.options)
                    } else {
                        request.secondary_options.unwrap_or(secondary.options)
                    },
                }),
            )
        }
        _ => return Err("Unsupported or ambiguous XPI windows".into()),
    };
    if bank.flash_base != board.flash_base
        || bank.controller_base == 0
        || !crate::probex_usb::session::gdb_ram_ranges(memory)
            .any(|(start, size)| start == 0 && size >= ILM as u32)
    {
        return Err("Invalid XPI bank or loader workspace in board profile".into());
    }
    let size = board
        .flash_size_kb
        .checked_mul(1024)
        .filter(|&size| size <= bank.length)
        .ok_or("Invalid board NOR size")?;
    let region =
        vflash::Region::new(bank.flash_base, size, ERASE_BLOCK).ok_or("Invalid GDB NOR range")?;
    let options = request.options.unwrap_or(bank.options);
    if !options.valid() || secondary.is_some_and(|bank| !bank.options.valid()) {
        return Err("Invalid XPI option header or option words".into());
    }
    if secondary.is_none() && !matches!(request.enabled, Enabled::Auto | Enabled::Xpi0) {
        return Err("XPI1 is not available on this target".into());
    }
    Ok(Config {
        andes_perf: parts[memory]
            .core_arch
            .split('_')
            .any(|s| s.eq_ignore_ascii_case("xandesperf")),
        enabled: request.enabled,
        primary: Controller {
            onboard: true,
            region,
            controller: bank.controller_base,
            options,
        },
        secondary,
    })
}

async fn read(usb: &impl Target, op: u8, addr: u32, len: usize) -> Result<Vec<u8>, String> {
    let mut buf = Vec::with_capacity(len);
    for i in (0..len).step_by(1024) {
        let n = (len - i).min(1024);
        let req = rv32::memory(addr + i as u32, n, None).ok_or("XPI read range")?;
        let data = usb
            .transact_v2_frame(TUNNEL_RISCV_DEBUG, op, 0, &req, 1500)
            .await?;
        if data.len() != n {
            return Err("Short XPI read".into());
        }
        buf.extend(data);
    }
    Ok(buf)
}

async fn write(usb: &impl Target, addr: u32, bytes: &[u8]) -> Result<(), String> {
    for (i, chunk) in bytes.chunks(1024).enumerate() {
        let req = rv32::memory(addr + (i * 1024) as u32, chunk.len(), Some(chunk))
            .ok_or("XPI write range")?;
        let reply = usb
            .transact_v2_frame(TUNNEL_RISCV_DEBUG, rv32::WRITE_CPU, 0, &req, 1500)
            .await?;
        if !reply.is_empty() {
            return Err("Unexpected XPI write response".into());
        }
    }
    Ok(())
}

async fn fence(usb: &impl Target) -> Result<(), String> {
    let ret = usb
        .transact_v2_frame(TUNNEL_RISCV_DEBUG, 0x30, 0, &[4], 1500)
        .await?;
    if ret.len() != 4 || ret[..2] != [0, 0] {
        return Err("XPI FENCE.I failed".into());
    }
    Ok(())
}

async fn registers(usb: &impl Target) -> Result<Vec<u32>, String> {
    let data = usb
        .transact_v2_frame(
            TUNNEL_RISCV_DEBUG,
            rv32::REG_BATCH,
            0,
            &rv32::batch(rv32::STOP),
            1500,
        )
        .await?;
    rv32::registers(&data, rv32::STOP)
}

async fn set(usb: &impl Target, regs: &[(u16, u32)]) -> Result<(), String> {
    let mut req = (regs.len() as u16).to_le_bytes().to_vec();
    for &(reg, val) in regs {
        req.push(4);
        req.extend(reg.to_le_bytes());
        req.extend(val.to_le_bytes());
    }
    let ret = usb
        .transact_v2_frame(TUNNEL_RISCV_DEBUG, rv32::WRITE_REGS, 0, &req, 1500)
        .await?;
    if ret.len() != regs.len() + 2 || ret[..2] != req[..2] || ret[2..].iter().any(|&byte| byte != 0)
    {
        return Err("XPI register write unconfirmed".into());
    }
    Ok(())
}

fn with_cleanup<T>(result: Result<T, String>, cleanup: Result<(), String>) -> Result<T, String> {
    match (result, cleanup) {
        (Err(error), Err(other)) => Err(format!("{error}; XPI cleanup failed: {other}")),
        (result, Ok(())) => result,
        (Ok(_), Err(other)) => Err(format!("XPI cleanup failed: {other}")),
    }
}

struct Invocation<'a, T> {
    usb: &'a T,
    uncertain: bool,
    expected_contents: Option<&'a vflash::Sectors>,
}
impl<T: Target> Invocation<'_, T> {
    async fn call(&mut self, entry: u32, args: &[u32]) -> Result<(), String> {
        let mut regs: Vec<_> = args
            .iter()
            .enumerate()
            .map(|(i, &v)| (0x100a + i as u16, v))
            .collect();
        regs.extend([(0x1001, entry + 4), (0x1002, STACK), (0x7b1, entry)]);
        set(self.usb, &regs).await?;
        // Keep this latched until the exact expected EBREAK is proven. A
        // USB timeout or an unexpected halt must not result in a later write
        // to working ILM or another ROM call.
        self.uncertain = true;
        self.usb.control(2).await?;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if self.usb.control(6).await? {
                let out = registers(self.usb).await?;
                if out[32] != entry + 4 || (out[41] >> 6) & 7 != 1 {
                    return Err(format!(
                        "XPI call {entry:#x}: unexpected halt at {:#x}",
                        out[32]
                    ));
                }
                self.uncertain = false;
                return if out[10] == 0 {
                    Ok(())
                } else {
                    Err(format!(
                        "XPI call {entry:#x}: loader returned {:#x}",
                        out[10]
                    ))
                };
            }
            if Instant::now() >= deadline {
                return Err(format!("XPI call {entry:#x} timed out"));
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    async fn visit(
        &mut self,
        config: Controller,
        sectors: &vflash::Sectors,
        probe_only: bool,
        expected: Option<(u32, u32)>,
    ) -> Result<(u32, u32), String> {
        let result = self.run_bank(config, sectors, probe_only, expected).await;
        // A loader on an uncertain PC may still be using the workspace.
        let result = if self.uncertain {
            result
        } else {
            with_cleanup(result, self.call(36, &[]).await)
        };
        result.map_err(|error| format!("XPI window {:#010x}: {error}", config.region.base))
    }

    async fn run_bank(
        &mut self,
        config: Controller,
        sectors: &vflash::Sectors,
        probe_only: bool,
        expected: Option<(u32, u32)>,
    ) -> Result<(u32, u32), String> {
        self.call(
            0,
            &[
                config.region.base,
                config.options.header,
                config.options.opt0,
                config.options.opt1,
                config.controller,
            ],
        )
        .await?;
        self.call(24, &[config.region.base, WORK]).await?;
        let geo = read(self.usb, rv32::READ_CPU, WORK, 16).await?;
        let word = |i: usize| u32::from_le_bytes(geo[i..i + 4].try_into().unwrap());
        let total = word(0);
        let page = word(4);
        let sector = word(8);
        // Fail before erase if the board disagrees with the RSP memory map.
        if total == 0
            || u64::from(config.region.base) + u64::from(total) > 1u64 << 32
            || expected.is_some_and(|old| old != (total, page))
            || (config.onboard && total < config.region.size)
            || sectors.keys().any(|&addr| {
                config.region.contains(addr)
                    && addr - config.region.base + config.region.block > total
            })
            || !total.is_multiple_of(config.region.block)
            || sector != config.region.block
            || !page.is_power_of_two()
            || page > sector
        {
            return Err(format!(
                "Unexpected NOR capacity or block size: capacity={total}, page={page}, erase block={sector}"
            ));
        }
        if probe_only {
            return Ok((total, page));
        }
        for (&addr, data) in
            sectors.range(config.region.base..config.region.base + config.region.size)
        {
            let offset = addr - config.region.base;
            self.call(18, &[config.region.base, WORK, offset, sector])
                .await?;
            let current = read(self.usb, rv32::READ_CPU, WORK, data.len()).await?;
            if self
                .expected_contents
                .is_some_and(|expected| expected.get(&addr) != Some(&current))
            {
                return Err(format!("XPI sector changed before erase at {addr:#x}"));
            }
            if current == *data {
                continue;
            }
            self.call(6, &[config.region.base, offset, sector]).await?;
            self.call(18, &[config.region.base, WORK, offset, sector])
                .await?;
            if read(self.usb, rv32::READ_CPU, WORK, sector as usize)
                .await?
                .iter()
                .any(|&b| b != 0xff)
            {
                return Err(format!("XPI erase readback mismatch at {addr:#x}"));
            }
            if data.iter().any(|&b| b != 0xff) {
                write(self.usb, WORK, data).await?;
                self.call(12, &[config.region.base, offset, WORK, sector])
                    .await?;
            }
        }
        Ok((total, page))
    }
}

#[cfg(test)]
async fn program(
    usb: &impl Target,
    config: Config,
    sectors: &vflash::Sectors,
) -> Result<(), String> {
    program_checked(usb, config, sectors, None).await
}

pub(super) async fn program_checked(
    usb: &impl Target,
    config: Config,
    sectors: &vflash::Sectors,
    expected_contents: Option<&vflash::Sectors>,
) -> Result<(), String> {
    // Advertise all NOR as Flash so GDB never treats a disabled window as RAM.
    // Plan against the enabled controllers only, before any target operations.
    let banks = config.enabled_banks();
    let windows: Vec<_> = banks
        .iter()
        .map(|b| {
            let physical = if b.controller == config.primary.controller {
                config.primary.region.base
            } else {
                b.region.base
            };
            [b.region.base, b.region.size, physical]
        })
        .collect();
    let spans: Vec<_> = sectors
        .iter()
        .map(|(&addr, data)| [addr, data.len() as u32])
        .collect();
    let pieces = probex_core::flash_map::plan(&windows, &spans)?;
    let mut jobs = std::collections::BTreeMap::new();
    for piece in pieces {
        let bank = banks[piece.bank];
        if piece.length != bank.region.block
            || !spans[piece.input][0].is_multiple_of(bank.region.block)
        {
            return Err("Invalid XPI sector alignment or length".into());
        }
        jobs.insert(piece.bank, None);
    }
    if LOADER.len() != WORK as usize || Sha256::digest(LOADER)[..] != LOADER_HASH {
        return Err("XPI loader integrity failure".into());
    }
    if !usb.control(6).await? {
        return Err("vFlash requires a halted hart".into());
    }
    let before = registers(usb).await?;
    let ilm = read(usb, rv32::READ_CPU, 0, ILM).await?;
    let mut invocation = Invocation {
        usb,
        uncertain: false,
        expected_contents,
    };
    let result = async {
        write(usb, 0, LOADER).await?;
        if read(usb, rv32::READ_CPU, 0, LOADER.len()).await? != LOADER {
            return Err("XPI loader RAM readback mismatch".into());
        }
        fence(usb).await?;
        // Same machine-mode, ebreak, interrupt and MPRV policy as the UI loader.
        set(
            usb,
            &[
                (0x7b0, (before[41] & !7) | 0xb003),
                (0x300, before[33] & !0x2000f),
            ],
        )
        .await?;
        let configured = registers(usb).await?;
        if configured[41] & 0x8007 != 0x8003 || configured[33] & 0x2000f != 0 {
            return Err("XPI debug setup failed".into());
        }
        if jobs.len() > 1 {
            for (&index, geometry) in &mut jobs {
                *geometry = Some(invocation.visit(banks[index], sectors, true, None).await?);
            }
        }
        for (index, geometry) in jobs {
            invocation
                .visit(banks[index], sectors, false, geometry)
                .await?;
        }
        Ok::<_, String>(())
    }
    .await;
    if invocation.uncertain {
        return Err(format!(
            "XPI completion unknown; leave target stopped and recover: {}",
            result.unwrap_err()
        ));
    }
    let restore_context = async {
        write(usb, 0, &ilm).await?;
        fence(usb).await?;
        let mut restore: Vec<_> = (1..=31).map(|i| (0x1000 + i as u16, before[i])).collect();
        restore.extend([
            (0x7b0, before[41]),
            (0x300, before[33]),
            (0x7b1, before[32]),
        ]);
        set(usb, &restore).await?;
        let after = registers(usb).await?;
        if before[..34] != after[..34]
            || (before[41] ^ after[41]) & !0x1c0 != 0
            || read(usb, rv32::READ_CPU, 0, ILM).await? != ilm
        {
            return Err("XPI target context restore mismatch".into());
        }
        Ok(())
    }
    .await;
    with_cleanup(result, restore_context)?;
    for (&addr, expected) in sectors {
        if read(usb, 0x27, addr, expected.len()).await? != *expected {
            return Err(format!(
                "XPI independent SBA readback mismatch at {addr:#x}"
            ));
        }
    }
    Ok(())
}

#[path = "hpm_points.rs"]
pub(super) mod points;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gdb_server::{threads::Threads, Point};
    use std::sync::{Arc, Mutex};

    const BASE: u32 = 0x8000_0000;
    const SIZE: u32 = 0x10_0000;
    const SECTOR: u32 = 4096;

    fn hpm5100() -> Config {
        resolve(
            "hpm5151xpex",
            Request {
                board: "hpm5100evk".into(),
                options: None,
                secondary_options: None,
                enabled: Enabled::Xpi0,
            },
        )
        .unwrap()
    }

    #[test]
    fn catalog_routes_distinct_controllers_and_rejects_wrong_or_aliased_targets() {
        let x = hpm5100();
        let get = |memory, board: &str| {
            resolve(
                memory,
                Request {
                    board: board.into(),
                    options: None,
                    secondary_options: None,
                    enabled: Enabled::Xpi0,
                },
            )
        };
        let y = get("hpm5361xcbx", "hpm5300evk").unwrap();
        assert_eq!(x.primary.controller, 0xf00e_0000);
        assert_eq!(y.primary.controller, 0xf300_0000);
        assert_eq!(
            get("hpm6360xpax", "hpm6300evk")
                .unwrap()
                .primary
                .region
                .size,
            16 * 1024 * 1024
        );
        for (memory, board) in [("hpm5151xpex", "hpm5300evk"), ("hpm5151xpex", "unknown")] {
            assert!(get(memory, board).is_err());
        }
    }

    const BEFORE: u8 = 0x5a;
    struct FakeNor {
        config: Config,
        regs: [u32; rv32::STOP],
        ilm: Vec<u8>,
        flash: Vec<u8>,
        calls: Vec<u32>,
        trigger: bool,
        corrupt: bool,
        lose: Option<u32>,
        lose_step: bool,
        bad_erase_block: bool,
        secondary_size: u32,
    }

    impl FakeNor {
        fn new(config: Config) -> Self {
            let mut regs = std::array::from_fn(|i| i as u32 * 0x010101);
            regs[32] = BASE + 0x4000;
            regs[41] = 0x4000_0003;
            Self {
                config,
                regs,
                ilm: vec![BEFORE; ILM],
                flash: vec![0x00; 2 * SIZE as usize],
                calls: Vec::new(),
                trigger: false,
                corrupt: false,
                lose: None,
                lose_step: false,
                bad_erase_block: false,
                secondary_size: SIZE,
            }
        }
    }

    struct Probe(Mutex<FakeNor>, Option<points::Options>);
    impl Target for Probe {
        fn point_options(&self) -> Option<&points::Options> {
            self.1.as_ref()
        }
        fn flash_regions(&self) -> Vec<vflash::Region> {
            self.0.lock().unwrap().config.regions()
        }
        async fn program_flash(
            &self,
            sectors: &vflash::Sectors,
            expected: Option<&vflash::Sectors>,
        ) -> Result<(), crate::gdb_server::FlashFailure> {
            let config = self.0.lock().unwrap().config;
            program_checked(self, config, sectors, expected)
                .await
                .map_err(crate::gdb_server::FlashFailure::EnteredLoader)
        }
        async fn current(&self) -> bool {
            true
        }
        async fn threads(&self) -> Option<Arc<Threads>> {
            Some(Arc::new(Threads::default()))
        }
        async fn writable(&self, _: u32, _: usize) -> bool {
            false
        }
        async fn trigger(&self, install: bool, args: &[u8]) -> Result<Vec<u8>, String> {
            assert!(self.1.is_some());
            let mut n = self.0.lock().unwrap();
            if install && args[10] == 0x44 {
                return Err("timeout".into());
            }
            if install && n.trigger {
                return Err(crate::probex_usb::TRIGGER_BANK_FULL.into());
            }
            assert_ne!(install, n.trigger);
            n.trigger = install;
            Ok(vec![1])
        }
        async fn publish(&self, _: Vec<Point>) {}
        async fn control(&self, action: u8) -> Result<bool, String> {
            if action == 6 {
                return Ok(true);
            }
            let mut n = self.0.lock().unwrap();
            let pc = n.regs[32];
            if pc >= BASE && self.1.is_some() {
                if action == 3 {
                    if n.lose_step {
                        return Err("step receipt lost".into());
                    }
                    let offset = (pc - BASE) as usize;
                    if n.flash[offset] == 1 {
                        n.regs[32] += 2;
                    } else {
                        assert_eq!(n.flash[offset..offset + 4], 0x0020a1afu32.to_le_bytes());
                        n.regs[32] += 4;
                    }
                    n.regs[41] = (n.regs[41] & !0x1c0) | 0x100;
                    return Ok(true);
                }
                assert_eq!(action, 2);
                if pc == BASE + 0x4000 && n.flash[16..18] == [2, 0x90] {
                    n.regs[32] = BASE + 16;
                    n.regs[41] = (n.regs[41] & !0x1c0) | 0x40;
                }
                return Ok(false);
            }
            assert_eq!(action, 2);
            assert!(!n.trigger);
            n.calls.push(pc);
            if n.lose == Some(pc) {
                return Err("lost loader receipt".into());
            }
            let a = [n.regs[10], n.regs[11], n.regs[12], n.regs[13], n.regs[14]];
            let bank = if pc == 36 {
                n.config.primary
            } else {
                n.config
                    .banks()
                    .find(|b| b.region.base == a[0])
                    .expect("known XPI bank")
            };
            let offset = if bank.onboard { 0 } else { SIZE as usize };
            match pc {
                0 => assert_eq!(
                    &a[1..],
                    &[
                        bank.options.header,
                        bank.options.opt0,
                        bank.options.opt1,
                        bank.controller,
                    ]
                ),
                6 => n.flash[offset + a[1] as usize..offset + (a[1] + a[2]) as usize].fill(0xff),
                12 => {
                    let x = n.ilm[a[2] as usize..(a[2] + a[3]) as usize].to_vec();
                    n.flash[offset + a[1] as usize..offset + (a[1] + a[3]) as usize]
                        .copy_from_slice(&x);
                    if n.corrupt {
                        n.flash[offset + a[1] as usize] ^= 1;
                    }
                }
                18 => {
                    let x =
                        n.flash[offset + a[2] as usize..offset + (a[2] + a[3]) as usize].to_vec();
                    n.ilm[a[1] as usize..(a[1] + a[3]) as usize].copy_from_slice(&x);
                }
                24 => {
                    let sector = if n.bad_erase_block { 8192u32 } else { SECTOR };
                    let total = if bank.onboard {
                        bank.region.size
                    } else {
                        n.secondary_size
                    };
                    let info = [total, 256, sector, 0].map(u32::to_le_bytes).concat();
                    n.ilm[WORK as usize..WORK as usize + 16].copy_from_slice(&info);
                }
                36 => {}
                _ => panic!("unexpected entry {pc}"),
            }
            n.regs[10] = 0;
            n.regs[32] = pc + 4;
            n.regs[41] = (n.regs[41] & !0x1c0) | 0x40;
            Ok(true)
        }
        async fn transact_v2_frame(
            &self,
            _: u8,
            op: u8,
            _: u8,
            req: &[u8],
            _: u64,
        ) -> Result<Vec<u8>, String> {
            let mut n = self.0.lock().unwrap();
            match op {
                rv32::READ_CPU | rv32::WRITE_CPU | 0x27 => {
                    let len = req[0] as usize
                        * u16::from_le_bytes(req[1..3].try_into().unwrap()) as usize;
                    let addr = u32::from_le_bytes(req[3..7].try_into().unwrap()) as usize;
                    assert!(len <= 1024);
                    match op {
                        rv32::WRITE_CPU => {
                            n.ilm[addr..addr + len].copy_from_slice(&req[12..]);
                            Ok(Vec::new())
                        }
                        rv32::READ_CPU if addr < BASE as usize => n
                            .ilm
                            .get(addr..addr + len)
                            .map(|s| s.to_vec())
                            .ok_or("Missing RAM".into()),
                        _ => {
                            let offset = if let Some(bank) = n
                                .config
                                .secondary
                                .filter(|b| b.region.contains(addr as u32))
                            {
                                addr - bank.region.base as usize + SIZE as usize
                            } else {
                                addr - BASE as usize
                            };
                            n.flash
                                .get(offset..offset + len)
                                .map(|s| s.to_vec())
                                .ok_or("Missing Flash".into())
                        }
                    }
                }
                rv32::REG_BATCH => {
                    let count = u16::from_le_bytes([req[0], req[1]]) as usize;
                    assert_eq!(req, rv32::batch(count));
                    let mut ret = req[..2].to_vec();
                    for reg in &n.regs[..count] {
                        ret.extend([0, 4]);
                        ret.extend(reg.to_le_bytes());
                    }
                    Ok(ret)
                }
                rv32::WRITE_REGS => {
                    const SPECIAL: [(u16, usize); 3] = [(0x7b1, 32), (0x300, 33), (0x7b0, 41)];
                    for item in req[2..].as_chunks::<7>().0 {
                        let reg = u16::from_le_bytes(item[1..3].try_into().unwrap());
                        let idx = SPECIAL
                            .iter()
                            .find(|item| item.0 == reg)
                            .map(|item| item.1)
                            .unwrap_or_else(|| (reg - 0x1000) as usize);
                        n.regs[idx] = u32::from_le_bytes(item[3..7].try_into().unwrap());
                        if n.lose_step && idx == 1 {
                            return Err("lost step receipt".into());
                        }
                    }
                    let mut ret = req[..2].to_vec();
                    ret.resize(2 + (req.len() - 2) / 7, 0);
                    Ok(ret)
                }
                0x30 => Ok(vec![0; 4]),
                _ => panic!("unexpected operation {op:#x}"),
            }
        }
    }

    fn fixture() -> (Probe, Config, vflash::Sectors) {
        let mut sectors = vflash::Sectors::new();
        let mut data = vec![0xff; SECTOR as usize];
        data[19..23].copy_from_slice(b"\x00#$\xff");
        sectors.insert(BASE + SECTOR, data);
        sectors.insert(BASE + 3 * SECTOR, vec![0xff; SECTOR as usize]);
        (
            Probe(Mutex::new(FakeNor::new(hpm5100())), None),
            hpm5100(),
            sectors,
        )
    }

    #[test]
    fn gdb_routes_secondary_options_only_to_a_real_xpi1() {
        let request = |board: &str, header: u32| {
            serde_json::from_value(serde_json::json!({
                "board": board,
                "secondaryOptions": {"header": header, "opt0": 4, "opt1": 270}
            }))
            .unwrap()
        };
        let config = resolve("hpm6750xvmx", request("hpm6750evk", 0xfcf90002)).unwrap();
        assert_eq!(config.primary.options.opt0, 7);
        let secondary = config.secondary.unwrap().options;
        assert_eq!((secondary.opt0, secondary.opt1), (4, 270));
        assert!(resolve("hpm6750xvmx", request("hpm6750evk", 0xfcf90001)).is_err());
        assert!(resolve("hpm5151xpex", request("hpm5100evk", 0xfcf90002)).is_err());
    }

    #[test]
    fn reject_mismatched_gdb_window_and_option_fields() {
        for (memory, board, enabled) in [
            ("hpm5151xpex", "hpm5100evk", "both"),
            ("hpm6750xvmx", "hpm6750evk", "xpi0_hybrid"),
            ("hpm5e31xgnx", "hpm5e00evk", "xpi1"),
        ] {
            let request = serde_json::json!({"board":board,"enabled":enabled});
            assert!(resolve(memory, serde_json::from_value(request).unwrap()).is_err());
        }
        // A misspelled selection or options key must not silently select defaults.
        for key in ["enable", "secondary_options"] {
            let mut request = serde_json::json!({"board":"hpm6750evk"});
            request[key] = "xpi1".into();
            assert!(serde_json::from_value::<Request>(request).is_err());
        }
    }

    #[tokio::test]
    async fn hybrid_windows_share_options_but_cannot_be_programmed_together() {
        let request = serde_json::json!({"board":"hpm5e00evk",
            "options":{"header":0xfcf90001u32, "opt0":4, "opt1":0}});
        let config = resolve("hpm5e31xgnx", serde_json::from_value(request).unwrap()).unwrap();
        assert_eq!(config.secondary.unwrap().options.opt0, 4);
        let probe = Probe(Mutex::new(FakeNor::new(config)), None);
        let mut sectors = vflash::Sectors::new();
        sectors.insert(0xb0001000, vec![1; 4096]);
        sectors.insert(0x80002000, vec![2; 4096]);
        assert!(program(&probe, config, &sectors).await.is_err());
        assert!(probe.0.lock().unwrap().calls.is_empty());
        sectors.remove(&0x80002000);
        assert!(program(
            &probe,
            Config {
                enabled: Enabled::Xpi0,
                ..config
            },
            &sectors
        )
        .await
        .is_err());
        program(&probe, config, &sectors).await.unwrap();
        let hybrid_only = Config {
            enabled: Enabled::Hybrid,
            ..config
        };
        program(&probe, hybrid_only, &sectors).await.unwrap();
        sectors.clear();
        sectors.insert(0x80002000, vec![2; 4096]);
        let previous_calls = probe.0.lock().unwrap().calls.len();
        assert!(program(&probe, hybrid_only, &sectors).await.is_err());
        assert_eq!(probe.0.lock().unwrap().calls.len(), previous_calls);
        program(&probe, config, &sectors).await.unwrap();
    }

    #[tokio::test]
    async fn disabled_bank_refuses_the_whole_gdb_load_before_erase() {
        for (selection, disabled, allowed) in [
            (None, 0x90001000, 0x80001000),
            (Some("xpi1"), 0x80001000, 0x90001000),
        ] {
            let mut request = serde_json::json!({"board": "hpm6750evk"});
            if let Some(name) = selection {
                request["enabled"] = name.into();
            }
            let config = resolve("hpm6750xvmx", serde_json::from_value(request).unwrap()).unwrap();
            let probe = Probe(Mutex::new(FakeNor::new(config)), None);
            let mut sectors = vflash::Sectors::new();
            sectors.insert(allowed, vec![1; 4096]);
            sectors.insert(disabled, vec![2; 4096]);
            assert!(program(&probe, config, &sectors).await.is_err());
            assert!(probe.0.lock().unwrap().calls.is_empty());
            sectors.remove(&disabled);
            program(&probe, config, &sectors).await.unwrap();
        }
    }

    #[tokio::test]
    async fn dual_xpi_uses_independent_offsets_and_preflights_before_erase() {
        let config = resolve(
            "hpm6750xvmx",
            Request {
                board: "hpm6750evk".into(),
                options: Some(Options {
                    header: 0xfcf90001,
                    opt0: 5,
                    opt1: 0,
                }),
                enabled: Enabled::Both,
                secondary_options: Some(Options {
                    header: 0xfcf90002,
                    opt0: 4,
                    opt1: 270,
                }),
            },
        )
        .unwrap();
        assert_eq!(config.secondary.unwrap().controller, 0xf304_4000);
        let probe = Probe(Mutex::new(FakeNor::new(config)), None);
        let map = probe.flash_memory_map().unwrap();
        assert!(map.contains("0x80000000") && map.contains("0x90000000"));
        let mut stage = vflash::Stage::default();
        let regions = config.regions();
        assert!(stage.stage_regions(&regions, "vFlashErase:80001000,1000", b""));
        assert!(!stage.stage_regions(&regions, "vFlashErase:88001000,1000", b""));
        assert!(stage.finish().is_none());
        for cmd in ["vFlashErase:80001000,1000", "vFlashErase:90001000,1000"] {
            assert!(stage.stage_regions(&regions, cmd, b""));
        }
        for raw in [b"vFlashWrite:90001000:data", b"vFlashWrite:80001000:code"] {
            assert!(stage.stage_regions(&regions, "vFlashWrite", raw));
        }
        let sectors = stage.finish().unwrap();
        probe.0.lock().unwrap().secondary_size = SECTOR;
        assert!(program(&probe, config, &sectors)
            .await
            .unwrap_err()
            .contains("capacity"));
        {
            let mut n = probe.0.lock().unwrap();
            assert_eq!(n.calls, [0, 24, 36, 0, 24, 36]);
            assert!(n.ilm.iter().all(|&v| v == BEFORE));
            n.secondary_size = SIZE;
        }
        program(&probe, config, &sectors).await.unwrap();
        let n = probe.0.lock().unwrap();
        assert_eq!(&n.flash[4096..4100], b"code");
        assert_eq!(
            &n.flash[SIZE as usize + 4096..SIZE as usize + 4100],
            b"data"
        );
        assert_eq!(n.calls.iter().filter(|&&pc| pc == 6).count(), 2);
    }

    #[tokio::test]
    async fn commits_requested_sectors_only_and_restores_context() {
        let (probe, options, sectors) = fixture();
        let before = probe.0.lock().unwrap().regs;
        program(&probe, options, &sectors).await.unwrap();
        let n = probe.0.lock().unwrap();
        assert_eq!(n.regs, before);
        assert!(n.ilm.iter().all(|&b| b == BEFORE));
        assert_eq!(n.calls, [0, 24, 18, 6, 18, 12, 18, 6, 18, 36]);
        assert!(n.flash[..4096].iter().all(|&b| b == 0));
        assert_eq!(&n.flash[4096..8192], &sectors[&(BASE + SECTOR)]);
        assert!(n.flash[8192..12288].iter().all(|&b| b == 0));
        assert!(n.flash[12288..16384].iter().all(|&b| b == 0xff));
    }

    #[tokio::test]
    async fn same_writer_programs_a_different_hpm_controller_profile() {
        let config = resolve(
            "hpm5361xcbx",
            Request {
                board: "hpm5300evk".into(),
                options: None,
                secondary_options: None,
                enabled: Enabled::Xpi0,
            },
        )
        .unwrap();
        let probe = Probe(Mutex::new(FakeNor::new(config)), None);
        let (_, _, sectors) = fixture();
        program(&probe, config, &sectors).await.unwrap();
        let nor = probe.0.lock().unwrap();
        assert_eq!(&nor.flash[4096..8192], &sectors[&(BASE + SECTOR)]);
        assert_eq!(nor.calls.first(), Some(&0));
        assert_eq!(nor.calls.last(), Some(&36));
    }

    #[tokio::test]
    async fn bad_erase_block_never_erases_and_corruption_never_reports_success() {
        let (probe, options, sectors) = fixture();
        probe.0.lock().unwrap().bad_erase_block = true;
        assert!(program(&probe, options, &sectors)
            .await
            .unwrap_err()
            .contains("capacity or block size"));
        assert_eq!(probe.0.lock().unwrap().calls, [0, 24, 36]);
        let (probe, options, sectors) = fixture();
        probe.0.lock().unwrap().corrupt = true;
        assert!(program(&probe, options, &sectors)
            .await
            .unwrap_err()
            .contains("readback mismatch"));
    }

    #[tokio::test]
    async fn deinit_failure_preserves_geometry_error_and_blocks_restore_if_uncertain() {
        let (probe, options, sectors) = fixture();
        {
            let mut n = probe.0.lock().unwrap();
            n.bad_erase_block = true;
            n.lose = Some(36);
        }
        let error = program(&probe, options, &sectors).await.unwrap_err();
        assert!(
            error.contains("capacity or block size")
                && error.contains("cleanup failed")
                && error.contains("completion unknown"),
            "{error}"
        );
        let n = probe.0.lock().unwrap();
        assert_eq!(n.calls, [0, 24, 36]);
        assert_eq!(&n.ilm[..LOADER.len()], LOADER);
    }

    #[tokio::test]
    async fn lost_erase_receipt_forbids_deinit_restore_and_further_writes() {
        let (probe, options, sectors) = fixture();
        probe.0.lock().unwrap().lose = Some(6);
        assert!(program(&probe, options, &sectors)
            .await
            .unwrap_err()
            .contains("completion unknown"));
        let n = probe.0.lock().unwrap();
        assert_eq!(n.calls, [0, 24, 18, 6]);
        assert_eq!(&n.ilm[..LOADER.len()], LOADER);
    }

    #[tokio::test]
    async fn framed_rsp_drives_flash_and_disconnect_discards_pending_bytes() {
        use crate::gdb_server::{serve_session, GdbServerState, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn packet(stream: &mut tokio::io::DuplexStream, cmd: &[u8]) -> String {
            let checksum = cmd.iter().fold(0u8, |x, &b| x.wrapping_add(b));
            stream.write_all(b"$").await.unwrap();
            stream.write_all(cmd).await.unwrap();
            stream
                .write_all(format!("#{checksum:02x}").as_bytes())
                .await
                .unwrap();
            assert_eq!(stream.read_u8().await.unwrap(), b'+');
            assert_eq!(stream.read_u8().await.unwrap(), b'$');
            let mut reply = Vec::new();
            loop {
                let b = stream.read_u8().await.unwrap();
                if b == b'#' {
                    break;
                }
                reply.push(b);
            }
            let mut received = [0; 2];
            stream.read_exact(&mut received).await.unwrap();
            stream.write_all(b"+").await.unwrap();
            String::from_utf8(reply).unwrap()
        }

        let (probe, _, _) = fixture();
        let server = GdbServerState::default();
        server.running.store(true, Ordering::Relaxed);
        let (mut client, wire) = tokio::io::duplex(8192);
        let drive = async {
            assert!(packet(&mut client, b"qSupported")
                .await
                .contains("qXfer:memory-map:read+"));
            let xml = packet(&mut client, b"qXfer:memory-map:read::0,400").await;
            assert!(xml.contains(r#"type="flash" start="0x80000000""#));
            assert!(xml.contains(r#"name="blocksize">0x1000"#));
            // A checksum-valid malformed command must poison the whole batch.
            // Done consumes the error so the next clean download can succeed.
            for invalid in [b"vFlashErase:80003000,\xff".as_slice(), b"vFlashDone\xff"] {
                assert_eq!(
                    packet(&mut client, b"vFlashErase:80002000,1000").await,
                    "OK"
                );
                assert_eq!(packet(&mut client, invalid).await, "E01");
                assert_eq!(packet(&mut client, b"vFlashDone").await, "E01");
                let nor = probe.0.lock().unwrap();
                assert!(nor.calls.is_empty());
                assert!(nor.flash[0x2000..0x3000].iter().all(|&byte| byte == 0));
            }
            assert_eq!(
                packet(&mut client, b"vFlashErase:80001000,1000").await,
                "OK"
            );
            assert_eq!(
                packet(&mut client, b"vFlashWrite:80001007:\x00\xff}\x03}\x04}]").await,
                "OK"
            );
            assert_eq!(packet(&mut client, b"c").await, "E01");
            assert!(probe.0.lock().unwrap().calls.is_empty());
            assert_eq!(packet(&mut client, b"vFlashDone").await, "OK");
            assert_eq!(packet(&mut client, b"vFlashDone").await, "E01");
            let offset = 0x1007;
            assert_eq!(
                &probe.0.lock().unwrap().flash[offset..offset + 5],
                b"\x00\xff#$}"
            );
            assert_eq!(
                packet(&mut client, b"vFlashErase:80002000,1000").await,
                "OK"
            );
            drop(client);
        };
        let (clean, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(serve_session(wire, &probe, &server), drive)
        })
        .await
        .unwrap();
        assert!(clean);
        assert_eq!(probe.0.lock().unwrap().calls, [0, 24, 18, 6, 18, 12, 36]);
        assert_eq!(probe.0.lock().unwrap().flash[0x2000], 0);
    }

    use crate::gdb_server::{handle_gdb_command, GdbSessionContext};
    async fn rsp(p: &Probe, c: &mut GdbSessionContext, cmd: &str) -> String {
        handle_gdb_command(cmd, cmd.as_bytes(), p, c).await
    }
    fn point_fixture(auto: bool) -> (Probe, GdbSessionContext, std::path::PathBuf) {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "probex-hpm-{}-{}-{}.json",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let (mut p, c, _) = fixture();
        p.1 = Some(points::Options::mock(c, path.clone(), auto));
        p.0.lock().unwrap().flash[0x10..0x18].copy_from_slice(&[1, 0, 1, 0, 0x13, 0, 0, 0]);
        (p, Default::default(), path)
    }
    #[tokio::test]
    async fn gdb_auto_exhaustion_suspends_and_reinstalls_hardware_around_xpi() {
        let (p, mut c, path) = point_fixture(true);
        assert_eq!(rsp(&p, &mut c, "Z0,80000008,2").await, "OK");
        assert_eq!(rsp(&p, &mut c, "Z1,80000010,2").await, "E0E");
        assert_eq!(rsp(&p, &mut c, "Z0,80000044,2").await, "E0E");
        for cmd in ["Z0,80000010,2", "Z0,80000010,2", "Z0,80000014,4"] {
            assert_eq!(rsp(&p, &mut c, cmd).await, "OK");
        }
        assert!(!path.exists());
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        let record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            record["addresses"],
            serde_json::json!([BASE + 16, BASE + 20])
        );
        assert_eq!(record["sectors"].as_array().unwrap().len(), 1);
        {
            let mut n = p.0.lock().unwrap();
            assert!(n.trigger);
            assert_eq!(&n.flash[16..24], &[2, 0x90, 1, 0, 0x73, 0, 0x10, 0]);
            assert_eq!(n.calls.iter().filter(|&&e| e == 6).count(), 1);
            n.regs[32] = BASE + 16;
            n.regs[41] = (n.regs[41] & !0x1c0) | 0x40;
        }
        assert_eq!(rsp(&p, &mut c, "?").await, "S05");
        assert!(!path.exists());
        {
            let n = p.0.lock().unwrap();
            assert!(n.trigger);
            assert_eq!(&n.flash[16..24], &[1, 0, 1, 0, 0x13, 0, 0, 0]);
            assert_eq!(n.regs[41] & 0xb000, 0);
        }
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        assert_eq!(p.0.lock().unwrap().regs[32], BASE + 18);
        assert!(c.clean_points(&p).await);
        assert!(!p.0.lock().unwrap().trigger);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn gdb_software_xpi_rejects_drift_and_preserves_journal() {
        let (p, mut c, path) = point_fixture(false);
        assert_eq!(rsp(&p, &mut c, "Z0,80000010,4").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "E0E");
        assert!(p.0.lock().unwrap().calls.is_empty());
        assert_eq!(rsp(&p, &mut c, "z0,80000010,4").await, "OK");
        assert_eq!(rsp(&p, &mut c, "Z0,80000010,2").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        assert!(!p.0.lock().unwrap().trigger);
        p.0.lock().unwrap().flash[27] = 42;
        assert_eq!(rsp(&p, &mut c, "?").await, "E0E");
        assert_eq!(rsp(&p, &mut c, "c").await, "E01");
        assert!(!c.clean_points(&p).await);
        assert_eq!(p.0.lock().unwrap().flash[27], 42);
        std::fs::remove_file(path).unwrap();
    }
    #[tokio::test]
    async fn gdb_xpi_rejects_stale_sector_before_erase() {
        let (p, c, sectors) = fixture();
        let mut expected = sectors.clone();
        expected.values_mut().for_each(|v| v.fill(0));
        expected.get_mut(&(BASE + SECTOR)).unwrap()[10] = 1;
        let err = program_checked(&p, c, &sectors, Some(&expected))
            .await
            .unwrap_err();
        assert!(err.contains("changed before erase"));
        assert!(!p.0.lock().unwrap().calls.contains(&6));
    }

    #[tokio::test]
    #[ignore = "requires GNU GDB with RV32 support and loopback access"]
    async fn live_gnu_xpi_breakpoints() {
        use crate::gdb_server::{serve_session, GdbServerState, Ordering};
        let (p, _, path) = point_fixture(false);
        enable_step(&p);
        let server = GdbServerState::default();
        server.running.store(true, Ordering::Relaxed);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gdb = tokio::task::spawn_blocking(move || {
            let mut cmd = std::process::Command::new(
                std::env::var("RISCV_GDB").unwrap_or_else(|_| "gdb-multiarch".into()),
            );
            cmd.env("LC_ALL", "C")
                .args(["-nx", "-batch", "-iex", "set auto-load off"]);
            if let Ok(file) = std::env::var("RSP_LOG") {
                cmd.args(["-ex", &format!("set remotelogfile {file}")]);
            }
            for line in [
                "set architecture riscv:rv32",
                "set remotetimeout 3",
                &format!("target remote {addr}"),
                "break *0x80000010",
                "break *0x80000014",
                "continue",
                r#"printf "STOP %x\n", $pc"#,
                "stepi",
                r#"printf "STEP %x\n", $pc"#,
                "detach",
            ] {
                cmd.args(["-ex", line]);
            }
            cmd.output().unwrap()
        });
        let serve = async {
            let (stream, _) = listener.accept().await.unwrap();
            stream.set_nodelay(true).unwrap();
            assert!(serve_session(stream, &p, &server).await);
        };
        let ((), out) =
            tokio::time::timeout(Duration::from_secs(15), async { tokio::join!(serve, gdb) })
                .await
                .unwrap();
        let out = out.unwrap();
        let log = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            out.status.success() && log.contains("STOP 80000010") && log.contains("STEP 80000012"),
            "{log}"
        );
        assert!(!path.exists());
        let n = p.0.lock().unwrap();
        assert_eq!(n.calls.iter().filter(|&&e| e == 6).count(), 2);
        assert_eq!(&n.flash[16..24], &[1, 0, 1, 0, 0x13, 0, 0, 0]);
    }

    #[tokio::test]
    async fn gdb_point_mode_only_patches_enabled_windows_and_restores_cross_sector_instructions() {
        let (p, mut c, path) = point_fixture(false);
        assert!(!rsp(&p, &mut c, "qSupported").await.contains("memory-map"));
        for cmd in [
            "qXfer:memory-map:read::0,400",
            "vFlashErase:80000000,1000",
            "vFlashDone",
        ] {
            assert_eq!(rsp(&p, &mut c, cmd).await, "");
        }
        assert_eq!(rsp(&p, &mut c, "M80000000,2:0290").await, "E0E");
        assert_eq!(rsp(&p, &mut c, "Z0,90000010,2").await, "E0E");
        let a = SECTOR as usize - 2;
        p.0.lock().unwrap().flash[a..a + 4].copy_from_slice(&[0x13, 0, 0, 0]);
        assert_eq!(rsp(&p, &mut c, "Z0,80000ffe,4").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        assert_eq!(&p.0.lock().unwrap().flash[a..a + 4], &[0x73, 0, 0x10, 0]);
        assert_eq!(rsp(&p, &mut c, "D").await, "OK");
        assert_eq!(&p.0.lock().unwrap().flash[a..a + 4], &[0x13, 0, 0, 0]);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn gdb_point_loader_loss_retains_unverified_backup_and_blocks_execution() {
        let (p, mut c, path) = point_fixture(false);
        p.0.lock().unwrap().lose = Some(6);
        assert_eq!(rsp(&p, &mut c, "Z0,80000010,2").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "E0E");
        let calls = p.0.lock().unwrap().calls.clone();
        assert_eq!(calls.last(), Some(&6));
        assert_eq!(rsp(&p, &mut c, "c").await, "E01");
        assert!(!c.clean_points(&p).await);
        assert_eq!(p.0.lock().unwrap().calls, calls);
        assert!(!path.exists());
        std::fs::remove_file(path.with_extension("pending")).unwrap();
    }

    #[tokio::test]
    async fn gdb_point_multi_xpi_routes_distinct_controllers_and_refuses_hybrid_aliases() {
        for (board, part, alias) in [
            ("hpm6750evk", "hpm6750xvmx", false),
            ("hpm5e00evk", "hpm5e31xgnx", true),
        ] {
            let (_, mut c, path) = point_fixture(false);
            let config = resolve(
                part,
                serde_json::from_value(serde_json::json!({"board":board,"enabled":"both"}))
                    .unwrap(),
            )
            .unwrap();
            let p = Probe(
                Mutex::new(FakeNor::new(config)),
                Some(points::Options::mock(config, path.clone(), false)),
            );
            let secondary = config.secondary.unwrap().region.base;
            assert_eq!(rsp(&p, &mut c, "Z0,80000020,2").await, "OK");
            assert_eq!(
                rsp(&p, &mut c, &format!("Z0,{:x},2", secondary + 32)).await,
                "OK"
            );
            if alias {
                assert_eq!(rsp(&p, &mut c, "c").await, "E0E");
                assert!(p.0.lock().unwrap().calls.is_empty());
                assert_eq!(rsp(&p, &mut c, "z0,80000020,2").await, "OK");
            }
            assert_eq!(rsp(&p, &mut c, "c").await, "");
            let offset = SIZE as usize + 32;
            assert_eq!(&p.0.lock().unwrap().flash[offset..offset + 2], &[2, 0x90]);
            assert_eq!(rsp(&p, &mut c, "D").await, "OK");
            assert!(p.0.lock().unwrap().flash.iter().all(|&b| b == 0));
            assert!(!path.exists());
        }
    }

    fn enable_step(p: &Probe) {
        let mut n = p.0.lock().unwrap();
        n.regs[0] = 0;
        n.regs[1] = 6;
        n.regs[33] = 0;
        n.regs[34] = 0x4000112d;
        n.regs[35] = 0;
        n.regs[40] = 0;
    }

    async fn parked_fixture() -> (Probe, GdbSessionContext, std::path::PathBuf) {
        let (p, mut c, path) = point_fixture(false);
        enable_step(&p);
        p.0.lock().unwrap().flash[16] = 0x85;
        assert_eq!(rsp(&p, &mut c, "Z0,80000010,2").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        assert_eq!(rsp(&p, &mut c, "?").await, "S05");
        assert!(c.xpi.parked());
        (p, c, path)
    }
    #[tokio::test]
    async fn xpi_repeated_hits_share_one_patch() {
        let (p, mut c, path) = parked_fixture().await;
        assert_eq!(rsp(&p, &mut c, "m80000010,2").await, "8500");
        assert_eq!(rsp(&p, &mut c, "z0,80000010,2").await, "OK");
        assert_eq!(rsp(&p, &mut c, "s").await, "S05");
        assert_eq!(rsp(&p, &mut c, "Z0,80000010,2").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        for i in 0..100 {
            {
                let mut n = p.0.lock().unwrap();
                assert_eq!((n.regs[1], n.regs[32]), (7 + i, BASE + 18));
                assert_eq!(&n.flash[16..18], &[2, 0x90]);
                n.regs[32] = BASE + 16;
            }
            assert_eq!(rsp(&p, &mut c, "?").await, "S05");
            assert_eq!(rsp(&p, &mut c, "c").await, "");
        }
        assert_eq!(
            p.0.lock()
                .unwrap()
                .calls
                .iter()
                .filter(|&&e| e == 6)
                .count(),
            1
        );
        assert_eq!(rsp(&p, &mut c, "D").await, "OK");
        assert!(!path.exists());
        let n = p.0.lock().unwrap();
        assert_eq!(n.calls.iter().filter(|&&e| e == 6).count(), 2);
        assert_eq!(n.flash[16], 0x85);
    }
    #[tokio::test]
    async fn xpi_changed_flash_or_lost_step_never_replays() {
        for drift in [false, true] {
            let (p, mut c, path) = parked_fixture().await;
            if drift {
                p.0.lock().unwrap().flash[42] = 42;
            } else {
                p.0.lock().unwrap().lose_step = true;
            }
            assert_eq!(rsp(&p, &mut c, "c").await, "E0E");
            assert!(c.flash_failed);
            assert_eq!(rsp(&p, &mut c, "s").await, "E01");
            let n = p.0.lock().unwrap();
            assert_eq!(n.regs[1], if drift { 6 } else { 7 });
            assert_eq!(n.regs[32], BASE + 16);
            std::fs::remove_file(path).unwrap();
        }
    }

    #[tokio::test]
    async fn xpi_atomic_restores_original_before_hardware_step() {
        let (p, mut c, path) = point_fixture(false);
        enable_step(&p);
        p.0.lock().unwrap().flash[20..24].copy_from_slice(&0x0020a1afu32.to_le_bytes());
        assert_eq!(rsp(&p, &mut c, "Z0,80000014,4").await, "OK");
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        {
            let mut n = p.0.lock().unwrap();
            n.regs[32] = BASE + 20;
            n.regs[41] = (n.regs[41] & !0x1c0) | 0x40;
        }
        assert_eq!(rsp(&p, &mut c, "?").await, "S05");
        assert!(!path.exists());
        assert!(!c.xpi.parked());
        assert_eq!(rsp(&p, &mut c, "s").await, "S05");
        let n = p.0.lock().unwrap();
        assert_eq!(n.regs[32], BASE + 24);
        assert_eq!((n.regs[41] >> 6) & 7, 4);
    }

    #[tokio::test]
    async fn xpi_lost_hardware_step_receipt_blocks_replay() {
        for cmd in ["c", "s"] {
            let (p, mut c, path) = point_fixture(false);
            assert_eq!(rsp(&p, &mut c, "Z0,80000010,2").await, "OK");
            assert_eq!(rsp(&p, &mut c, "c").await, "");
            assert_eq!(rsp(&p, &mut c, "?").await, "S05");
            assert!(!path.exists());
            p.0.lock().unwrap().lose_step = true;
            assert!(rsp(&p, &mut c, cmd).await.starts_with('E'));
            assert!(c.flash_failed);
            assert_eq!(rsp(&p, &mut c, "c").await, "E01");
        }
    }

    #[tokio::test]
    async fn xpi_changed_journal_blocks_displacement() {
        let (p, mut c, path) = parked_fixture().await;
        std::fs::write(&path, b"{}").unwrap();
        assert_eq!(rsp(&p, &mut c, "c").await, "E0E");
        assert!(c.flash_failed);
        assert_eq!(p.0.lock().unwrap().regs[1], 6);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn xpi_never_resumes_inside_a_wide_patch() {
        let (p, mut c, path) = point_fixture(false);
        enable_step(&p);
        for cmd in ["Z0,80000010,2", "Z0,80000014,4"] {
            assert_eq!(rsp(&p, &mut c, cmd).await, "OK");
        }
        assert_eq!(rsp(&p, &mut c, "c").await, "");
        assert_eq!(rsp(&p, &mut c, "?").await, "S05");
        assert_eq!(rsp(&p, &mut c, "s").await, "S05");
        p.0.lock().unwrap().regs[32] = BASE + 22;
        assert_eq!(rsp(&p, &mut c, "c").await, "E0E");
        assert!(!path.exists());
        assert_eq!(p.0.lock().unwrap().flash[20], 0x13);
    }
}
