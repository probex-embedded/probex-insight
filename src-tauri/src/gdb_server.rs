// SPDX-License-Identifier: BSD-3-Clause
//! Local RSP adapter. The USB session owns execution, hart selection and receipts.
mod cortex_points;
#[path = "gdb_server/cortex_vflash.rs"]
mod cortex_vflash;
#[path = "gdb_server/hpm_vflash.rs"]
mod hpm_vflash;
use hpm_vflash::points;
pub use points::PointPolicy;
#[path = "rsp.rs"]
mod rsp;
#[path = "gdb_server/vflash.rs"]
mod vflash;
use crate::cortex_lifecycle::Command as ScriptCommand;
use crate::probex_usb::ProbeXUsbState;
use crate::rv32;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TUNNEL_RISCV_DEBUG: u8 = 0x01;
#[path = "gdb_threads.rs"]
pub mod threads;
use threads::{Thread, Threads};
#[derive(Clone, Serialize)]
pub struct GdbServerStatus {
    pub running: bool,
    pub bind_addr: String,
    pub port: u16,
    pub arch: String,
    pub client_connected: bool,
    pub packets_handled: u64,
    pub thread_count: usize,
}

pub struct GdbServerState {
    task: tokio::sync::Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    running: Arc<AtomicBool>,
    client_connected: Arc<AtomicBool>,
    packets_handled: Mutex<u64>,
    port: Arc<Mutex<u16>>,
    arch: Mutex<String>,
}

impl Default for GdbServerState {
    fn default() -> Self {
        Self {
            task: Default::default(),
            running: Arc::new(AtomicBool::new(false)),
            client_connected: Arc::new(AtomicBool::new(false)),
            packets_handled: Mutex::new(0),
            port: Arc::new(Mutex::new(3333)),
            arch: Mutex::new("RISCV_RV32".into()),
        }
    }
}

async fn send(stream: &mut (impl tokio::io::AsyncWrite + Unpin), frame: &str) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(2), stream.write_all(frame.as_bytes())).await,
        Ok(Ok(()))
    )
}

fn build_arm_target_xml() -> String {
    let mut xml = String::with_capacity(2048);
    xml.push_str("<?xml version=\"1.0\"?>");
    xml.push_str("<target version=\"1.0\">");
    xml.push_str("<architecture>arm</architecture>");
    xml.push_str("<feature name=\"org.gnu.gdb.arm.m-profile\">");
    for i in 0..13u32 {
        xml.push_str(&format!(
            "<reg name=\"r{i}\" bitsize=\"32\" regnum=\"{i}\" type=\"int\"/>"
        ));
    }
    xml.push_str("<reg name=\"sp\" bitsize=\"32\" regnum=\"13\" type=\"data_ptr\"/>");
    xml.push_str("<reg name=\"lr\" bitsize=\"32\" regnum=\"14\" type=\"int\"/>");
    xml.push_str("<reg name=\"pc\" bitsize=\"32\" regnum=\"15\" type=\"code_ptr\"/>");
    xml.push_str("<reg name=\"xpsr\" bitsize=\"32\" regnum=\"16\" type=\"int\"/>");
    xml.push_str("</feature></target>");
    xml
}

fn build_target_xml() -> String {
    let mut xml = String::with_capacity(2048);
    xml.push_str("<?xml version=\"1.0\"?>");
    xml.push_str("<target version=\"1.0\">");
    xml.push_str("<architecture>riscv:rv32</architecture>");
    xml.push_str("<feature name=\"org.gnu.gdb.riscv.cpu\">");
    for i in 0..32u32 {
        let name = match i {
            0 => "zero".to_string(),
            1 => "ra".to_string(),
            2 => "sp".to_string(),
            3 => "gp".to_string(),
            4 => "tp".to_string(),
            _ => format!("x{}", i),
        };
        xml.push_str(&format!(
            "<reg name=\"{}\" bitsize=\"32\" regnum=\"{}\"/>",
            name, i
        ));
    }
    xml.push_str("<reg name=\"pc\" bitsize=\"32\" regnum=\"32\" type=\"code_ptr\"/>");
    xml.push_str("</feature>");
    xml.push_str("</target>");
    xml
}

fn slice_qxfer(content: &str, offset_hex: &str, len_hex: &str) -> String {
    let offset = usize::from_str_radix(offset_hex, 16).unwrap_or(0);
    let len = usize::from_str_radix(len_hex, 16).unwrap_or(1024).min(1536);
    let bytes = content.as_bytes();
    if offset >= bytes.len() {
        return "l".to_string();
    }
    let end = (offset + len).min(bytes.len());
    let prefix = if end >= bytes.len() { 'l' } else { 'm' };
    format!("{}{}", prefix, String::from_utf8_lossy(&bytes[offset..end]))
}

fn bytes_to_hex(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len() * 2);
    for b in data {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct ArmGdb {
    jtag_flags: Option<u16>,
    swd_flags: u16,
    pub(crate) psoc6: bool,
    dwt_v2: bool,
    pub(crate) epoch: u64,
    pub(crate) ap: u8,
    pub(crate) clock_hz: u32,
}

impl ArmGdb {
    pub(crate) fn link(self) -> probex_cortex::programmer::ArmLink {
        use probex_cortex::programmer::ArmLink;
        if self.jtag_flags.is_some() {
            ArmLink::Jtag {
                bypass_ir_bits: if self.psoc6 { 18 } else { 0 },
            }
        } else {
            ArmLink::Swd
        }
    }
}

// A TCP connection cannot follow a reopened probe.
struct GdbUsb<'a> {
    usb: &'a ProbeXUsbState,
    owner: Option<(&'a AppHandle, &'a Arc<()>)>,
    memory: Option<&'a str>,
    arm_ram: &'a [(u32, u64)],
    arm_flash: &'a [crate::arm_context::Window],
    session: u32,
    arm: Option<ArmGdb>,
    recovering: bool,
    flash: Option<hpm_vflash::Config>,
    cortex_flash: Option<Arc<cortex_vflash::Config>>,
    point_options: Option<&'a points::Options>,
    cortex_options: Option<&'a cortex_points::Options>,
}

enum FlashFailure {
    Rejected(String),
    EnteredLoader(String),
}

type Point = (u8, u32, u32);

// Each implementation is bound to one session. Protocol parsing, receipts,
// retransmission and disconnect cleanup are shared by TCP and replay.
trait Target {
    async fn swd_check(&self, _check: probex_core::SwdCheck) -> Result<String, String> {
        Err("SWD check requires a live session".into())
    }
    async fn patch_exchange(
        &self,
        frame: &crate::cortex_bridge::FrameRequest,
    ) -> Result<crate::cortex_bridge::ExchangeReply, String> {
        let body = self
            .transact_v2_frame(frame.tunnel, frame.opcode, 0, &frame.body, frame.timeout_ms)
            .await?;
        Ok(crate::cortex_bridge::ExchangeReply { status: 0, body })
    }
    fn cortex_options(&self) -> Option<&cortex_points::Options> {
        None
    }
    fn cortex_flash(&self) -> Option<&cortex_vflash::Config> {
        None
    }
    fn arm_ram(&self) -> &[(u32, u64)] {
        &[]
    }
    async fn program_cortex_flash(
        &self,
        _image: Vec<probex_cortex::image::Segment>,
        _erase: Vec<probex_cortex::Range>,
    ) -> Result<(), FlashFailure> {
        Err(FlashFailure::Rejected("No Cortex-M vFlash backend".into()))
    }
    fn point_options(&self) -> Option<&points::Options> {
        None
    }
    fn flash_regions(&self) -> Vec<vflash::Region> {
        Vec::new()
    }
    fn flash_memory_map(&self) -> Option<String> {
        let regions = self.flash_regions();
        (!regions.is_empty()).then(|| vflash::memory_map(regions, std::iter::empty()))
    }
    async fn program_flash(
        &self,
        _sectors: &vflash::Sectors,
        _expected: Option<&vflash::Sectors>,
    ) -> Result<(), FlashFailure> {
        Err(FlashFailure::Rejected("No vFlash backend".into()))
    }

    fn resume_on_detach(&self) -> bool {
        false
    }
    async fn current(&self) -> bool;
    async fn threads(&self) -> Option<Arc<Threads>>;
    async fn writable(&self, addr: u32, len: usize) -> bool;
    async fn trigger(&self, install: bool, args: &[u8]) -> Result<Vec<u8>, String>;
    async fn publish(&self, points: Vec<Point>);
    async fn retain_arm_recovery(&self, _recovery: ArmRecovery) {}
    async fn transact_v2_frame(
        &self,
        tunnel: u8,
        op: u8,
        aux: u8,
        body: &[u8],
        timeout: u64,
    ) -> Result<Vec<u8>, String>;

    fn arm_windows(&self) -> &[crate::arm_context::Window] {
        &[]
    }
    fn arm_config(&self) -> Option<ArmGdb> {
        None
    }

    async fn registers(&self) -> Option<Vec<u8>> {
        if self.arm_config().is_some() {
            return arm_registers(self).await.ok();
        }
        let data = self
            .transact_v2_frame(1, rv32::REG_BATCH, 0, &rv32::batch(rv32::CORE), 1500)
            .await
            .ok()?;
        Some(
            rv32::registers(&data, rv32::CORE)
                .ok()?
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect(),
        )
    }

    async fn write_register(&self, reg: usize, value: u32) -> Result<(), String> {
        if self.arm_config().is_some() {
            if reg > 16 {
                return Err("Invalid ARM GDB register".into());
            }
            return arm_register_write(self, reg as u8, value).await;
        }
        let Some(body) = rv32::write_register(reg, &value.to_le_bytes()) else {
            return Err("Invalid register".into());
        };
        match self
            .transact_v2_frame(1, rv32::WRITE_REGS, 0, &body, 1000)
            .await
        {
            Ok(reply) if reply == [1, 0, 0] => Ok(()),
            _ => Err("Register write failed".into()),
        }
    }

    async fn read_memory(&self, addr: u32, len: usize) -> Result<Vec<u8>, String> {
        if self.arm_config().is_some() {
            return arm_read_memory(self, addr, len).await;
        }
        // A full RSP hex reply can span multiple READ_CPU transactions.
        let mut data = Vec::with_capacity(len);
        while data.len() < len {
            let count = (len - data.len()).min(rv32::MEMORY_LIMIT);
            let cursor = addr
                .checked_add(data.len() as u32)
                .ok_or("RV32 address overflow")?;
            let body = rv32::memory(cursor, count, None).ok_or("Invalid RV32 memory read")?;
            let chunk = self
                .transact_v2_frame(1, rv32::READ_CPU, 0, &body, 1500)
                .await?;
            if chunk.len() != count {
                return Err("Short RV32 memory read".into());
            }
            data.extend_from_slice(&chunk);
        }
        Ok(data)
    }

    async fn write_memory(&self, addr: u32, data: &[u8]) -> Result<(), String> {
        if self.arm_config().is_some() {
            return arm_write_memory(self, addr, data).await;
        }
        // GDB sends up to PacketSize bytes. The complete RAM range was
        // checked by the dispatcher before the first probe transaction.
        for (index, chunk) in data.chunks(rv32::MEMORY_LIMIT).enumerate() {
            let cursor = addr
                .checked_add((index * rv32::MEMORY_LIMIT) as u32)
                .ok_or("RV32 address overflow")?;
            let body = rv32::memory(cursor, chunk.len(), Some(chunk))
                .ok_or("Invalid RV32 memory write")?;
            let reply = self
                .transact_v2_frame(1, rv32::WRITE_CPU, 0, &body, 1500)
                .await?;
            if !reply.is_empty() {
                return Err("Memory write failed".into());
            }
        }
        Ok(())
    }

    async fn native_control(
        &self,
        _step: bool,
    ) -> Result<Option<probex_core::ArmCoreStatus>, String> {
        Ok(None)
    }

    async fn arm_event(&self, event: ScriptCommand) -> Result<(), String> {
        if matches!(event, ScriptCommand::ResetHalt) {
            return Err("Reset unavailable".into());
        }
        Ok(())
    }

    async fn control(&self, action: u8) -> Result<bool, String> {
        if self.arm_config().is_some() {
            let halted = arm_control(self, action).await?;
            if halted {
                self.arm_event(ScriptCommand::AfterHalt).await?;
            }
            return Ok(halted);
        }
        // 0x3a is a trigger transaction, not a hart control command.
        let (op, body): (u8, &[u8]) = match action {
            1 => (8, &[]),
            2 => (9, &[]),
            3 => (10, &[1]),
            6 => (7, &[]),
            _ => return Err("Invalid control".into()),
        };
        let reply = self
            .transact_v2_frame(TUNNEL_RISCV_DEBUG, op, 0, body, 1000)
            .await?;
        Ok(reply.get(8).ok_or("Short hart control reply")? & 1 != 0)
    }
}

async fn arm_registers(usb: &(impl Target + ?Sized)) -> Result<Vec<u8>, String> {
    Ok(thumb_snapshot(usb)
        .await?
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect())
}

async fn arm_core_reads(
    usb: &(impl Target + ?Sized),
    ops: &[(bool, u8, u32)],
) -> Result<Vec<u32>, String> {
    let config = usb.arm_config().ok_or("Not an ARM target")?;
    let limit = config.link().batch_transport().core_read_limit(
        config.clock_hz,
        config.jtag_flags.unwrap_or(config.swd_flags),
    );
    let mut values = Vec::with_capacity(ops.len());
    for batch in ops.chunks(limit) {
        values.extend(arm_core_batch(usb, batch).await?);
    }
    Ok(values)
}

async fn arm_core_batch(
    usb: &(impl Target + ?Sized),
    ops: &[(bool, u8, u32)],
) -> Result<Vec<u32>, String> {
    let config = usb.arm_config().ok_or("Not an ARM target")?;
    let mut body = Vec::with_capacity(6 + ops.len() * 6);
    body.extend_from_slice(&config.clock_hz.to_le_bytes());
    body.push(config.ap);
    body.push(ops.len() as u8);
    for &(write, selector, value) in ops {
        if write {
            body.push(1);
            body.push(selector);
            body.extend_from_slice(&value.to_le_bytes());
        } else {
            body.extend_from_slice(&[0, selector, 0, 0, 0, 0]);
        }
    }
    let reply = usb.transact_v2_frame(0x03, 0x09, 0, &body, 1500).await?;
    if reply.is_empty() || usize::from(reply[0]) != ops.len() || reply.len() != 1 + ops.len() * 5 {
        return Err("Invalid ARM core register batch reply".into());
    }
    let mut values = Vec::with_capacity(ops.len());
    for (index, op) in ops.iter().enumerate() {
        let at = 1 + index * 5;
        if reply[at] != 0 {
            return Err(format!("ARM core register {} failed", op.1));
        }
        values.push(u32::from_le_bytes(
            reply[at + 1..at + 5].try_into().expect("four bytes"),
        ));
    }
    Ok(values)
}

async fn arm_register_write(
    usb: &(impl Target + ?Sized),
    selector: u8,
    value: u32,
) -> Result<(), String> {
    arm_core_batch(usb, &[(true, selector, value)])
        .await
        .map(|_| ())
}

fn arm_ram_writable(regions: &[(u32, u64)], addr: u32, len: usize) -> bool {
    if len == 0 {
        return false;
    }
    arm_memory_span(addr, len).is_ok_and(|(start, _, words)| {
        let end = u64::from(start) + (words as u64) * 4;
        regions
            .iter()
            .any(|&(lo, hi)| start >= lo && end <= hi && hi <= 1u64 << 32)
    })
}

fn arm_memory_span(addr: u32, len: usize) -> Result<(u32, usize, usize), String> {
    if len as u64 > (1u64 << 32) - u64::from(addr) {
        return Err("Memory address overflow".into());
    }
    let offset = (addr & 3) as usize;
    Ok((addr & !3, offset, (offset + len).div_ceil(4)))
}

async fn arm_read_memory(
    usb: &(impl Target + ?Sized),
    addr: u32,
    len: usize,
) -> Result<Vec<u8>, String> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let config = usb.arm_config().ok_or("Not an ARM target")?;
    let (start, extra, words) = arm_memory_span(addr, len)?;
    let mut out = Vec::with_capacity(words * 4);
    let mut remaining = words;
    while remaining > 0 {
        let cursor = start + out.len() as u32;
        let chunk = remaining.min(2040);
        let mut body = Vec::with_capacity(12);
        body.extend_from_slice(&config.clock_hz.to_le_bytes());
        body.extend_from_slice(&cursor.to_le_bytes());
        body.extend_from_slice(&(chunk as u16).to_le_bytes());
        body.push(config.ap);
        body.push(0);
        let reply = usb.transact_v2_frame(0x03, 0x03, 0, &body, 1500).await?;
        if reply.len() != chunk * 4 {
            return Err("Short ARM memory read".into());
        }
        out.extend_from_slice(&reply);
        remaining -= chunk;
    }
    Ok(out[extra..extra + len].to_vec())
}

async fn arm_write_memory(
    usb: &(impl Target + ?Sized),
    addr: u32,
    data: &[u8],
) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }
    let config = usb.arm_config().ok_or("Not an ARM target")?;
    let (start, offset, words) = arm_memory_span(addr, data.len())?;
    let mut bytes = if offset != 0 || !data.len().is_multiple_of(4) {
        arm_read_memory(usb, start, words * 4).await?
    } else {
        vec![0; words * 4]
    };
    bytes[offset..offset + data.len()].copy_from_slice(data);
    for (index, chunk) in bytes.chunks(4080).enumerate() {
        let cursor = start + (index * 4080) as u32;
        let chunk_words = chunk.len() / 4;
        let mut body = Vec::with_capacity(12 + chunk.len());
        body.extend_from_slice(&config.clock_hz.to_le_bytes());
        body.extend_from_slice(&cursor.to_le_bytes());
        body.extend_from_slice(&(chunk_words as u16).to_le_bytes());
        body.push(config.ap);
        body.push(0);
        body.extend_from_slice(chunk);
        usb.transact_v2_frame(0x03, 0x04, 0, &body, 1500).await?;
    }
    Ok(())
}

async fn arm_read_u32(usb: &(impl Target + ?Sized), addr: u32) -> Result<u32, String> {
    let data = arm_read_memory(usb, addr, 4).await?;
    Ok(u32::from_le_bytes(data.try_into().expect("four bytes")))
}

async fn arm_write_u32(usb: &(impl Target + ?Sized), addr: u32, value: u32) -> Result<(), String> {
    arm_write_memory(usb, addr, &value.to_le_bytes()).await
}

async fn require_arm_caches_off(usb: &impl Target) -> Result<(), String> {
    // MEM-AP readback is not an instruction-fetch receipt.
    if arm_read_u32(usb, 0xe000_ed14).await? & (3 << 16) != 0 {
        return Err("Cortex-M software breakpoint requires caches disabled".into());
    }
    Ok(())
}

async fn arm_resume_after_hook(usb: &(impl Target + ?Sized)) -> Result<bool, String> {
    if let Some(core) = usb.native_control(false).await? {
        if core.halted && core.dfsr & 0x1f == 0 {
            return Err("Cortex-M failed to resume".into());
        }
        return Ok(core.halted);
    }
    const DHCSR: u32 = 0xe000_edf0;
    const DFSR: u32 = 0xe000_ed30;
    arm_write_u32(usb, DFSR, 0x1f).await?;
    arm_write_u32(usb, DHCSR, 0xa05f_0001).await?;
    let halted = arm_read_u32(usb, DHCSR).await? & (1 << 17) != 0;
    if halted && arm_read_u32(usb, DFSR).await? & 0x1f == 0 {
        return Err("Cortex-M failed to resume".into());
    }
    Ok(halted)
}

async fn arm_control(usb: &(impl Target + ?Sized), action: u8) -> Result<bool, String> {
    const DHCSR: u32 = 0xe000_edf0;
    const DFSR: u32 = 0xe000_ed30;
    match action {
        1 => {
            arm_write_u32(usb, DHCSR, 0xa05f_0003).await?;
            let deadline = std::time::Instant::now() + Duration::from_millis(250);
            loop {
                if arm_read_u32(usb, DHCSR).await? & (1 << 17) != 0 {
                    return Ok(true);
                }
                if std::time::Instant::now() >= deadline {
                    return Err("Timed out waiting for Cortex-M halt".into());
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }
        2 => {
            usb.arm_event(ScriptCommand::BeforeGo).await?;
            arm_resume_after_hook(usb).await
        }
        3 => {
            if arm_read_u32(usb, DHCSR).await? & (1 << 17) == 0 {
                return Err("Halt Cortex-M before stepping".into());
            }
            usb.arm_event(ScriptCommand::BeforeGo).await?;
            if let Some(stop) = usb.native_control(true).await? {
                return Ok(stop.halted);
            }
            arm_write_u32(usb, DFSR, 0x1f).await?;
            arm_write_u32(usb, DHCSR, 0xa05f_0005).await?;
            let deadline = std::time::Instant::now() + Duration::from_millis(250);
            loop {
                let value = arm_read_u32(usb, DHCSR).await?;
                if value & (3 << 16) == (3 << 16) && arm_read_u32(usb, DFSR).await? & 0x1f != 0 {
                    if let Some(control) = probex_cortex::programmer::completed_step_control(value)
                    {
                        arm_write_u32(usb, DHCSR, control).await?;
                        if arm_read_u32(usb, DHCSR).await? & 0x0203_000f
                            != 0x0003_0000 | (control & 15)
                        {
                            return Err("Cortex-M step halt readback failed".into());
                        }
                    }
                    return Ok(true);
                }
                if std::time::Instant::now() >= deadline {
                    return Err("Timed out waiting for Cortex-M step".into());
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        }
        6 => Ok(arm_read_u32(usb, DHCSR).await? & (1 << 17) != 0),
        _ => Err("Invalid control".into()),
    }
}

impl Target for GdbUsb<'_> {
    async fn swd_check(&self, check: probex_core::SwdCheck) -> Result<String, String> {
        let (_, lease) = self.owner.ok_or("Missing GDB owner")?;
        let arm = self.arm.ok_or("No ARM configuration")?;
        if self.recovering || arm.jtag_flags.is_some() {
            return Err("SWD unavailable".into());
        }
        self.usb
            .swd_check(self.session, Some((lease, arm)), arm.clock_hz, check)
            .await
    }

    async fn native_control(
        &self,
        step: bool,
    ) -> Result<Option<probex_core::ArmCoreStatus>, String> {
        let Some((_, lease)) = self.owner else {
            return Ok(None);
        };
        if self.recovering {
            return Ok(None);
        }
        self.usb
            .gdb_arm_control(
                self.session,
                lease,
                self.arm.ok_or("Missing ARM config")?,
                step,
            )
            .await
    }

    fn point_options(&self) -> Option<&points::Options> {
        self.point_options
    }
    // A loader resume is internal. The regular RSP transport publishes
    // running state and rejects DFSR reads until a new application halt.
    // Use the script transport with this TCP client's exact weak lease.
    async fn patch_exchange(
        &self,
        frame: &crate::cortex_bridge::FrameRequest,
    ) -> Result<crate::cortex_bridge::ExchangeReply, String> {
        let (_, lease) = self.owner.ok_or("Missing GDB loader owner")?;
        let owner = Arc::downgrade(lease);
        let (status, body) = self
            .usb
            .cortex_owned_exchange(
                self.session,
                Some(&owner),
                frame.tunnel,
                frame.opcode,
                &frame.body,
                frame.timeout_ms,
            )
            .await?;
        Ok(crate::cortex_bridge::ExchangeReply { status, body })
    }
    fn cortex_options(&self) -> Option<&cortex_points::Options> {
        self.cortex_options
    }
    fn cortex_flash(&self) -> Option<&cortex_vflash::Config> {
        self.cortex_flash.as_deref()
    }
    async fn program_cortex_flash(
        &self,
        image: Vec<probex_cortex::image::Segment>,
        erase: Vec<probex_cortex::Range>,
    ) -> Result<(), FlashFailure> {
        let config = self.cortex_flash.clone().ok_or_else(|| {
            FlashFailure::Rejected("Cortex-M Flash downloads are disabled".into())
        })?;
        cortex_vflash::program(self, config, image, erase).await
    }
    fn flash_regions(&self) -> Vec<vflash::Region> {
        self.flash.map(|c| c.regions()).unwrap_or_default()
    }
    fn flash_memory_map(&self) -> Option<String> {
        Some(vflash::memory_map(
            self.flash?.regions(),
            crate::probex_usb::session::gdb_ram_ranges(self.memory?),
        ))
    }
    async fn program_flash(
        &self,
        sectors: &vflash::Sectors,
        expected: Option<&vflash::Sectors>,
    ) -> Result<(), FlashFailure> {
        let options = self
            .flash
            .ok_or_else(|| FlashFailure::Rejected("Flash downloads are disabled".into()))?;
        self.usb
            .begin_gdb_flash(self.session)
            .await
            .map_err(FlashFailure::Rejected)?;
        let result = hpm_vflash::program_checked(self, options, sectors, expected).await;
        self.usb.end_gdb_flash(self.session, result.is_ok()).await;
        result.map_err(FlashFailure::EnteredLoader)
    }

    fn resume_on_detach(&self) -> bool {
        self.arm.is_none() && self.memory.is_some_and(hpm_vflash::single_core)
    }
    async fn current(&self) -> bool {
        self.usb.gdb_session_current(self.session).await
    }
    async fn threads(&self) -> Option<Arc<Threads>> {
        self.usb.gdb_threads(Some(self.session)).await
    }
    fn arm_ram(&self) -> &[(u32, u64)] {
        self.arm_ram
    }
    async fn writable(&self, addr: u32, len: usize) -> bool {
        if self.arm.is_some() {
            return arm_ram_writable(self.arm_ram, addr, len);
        }
        let Some(map) = self.memory else { return false };
        self.usb.gdb_ram(self.session, map, addr, len).await
    }
    async fn trigger(&self, install: bool, args: &[u8]) -> Result<Vec<u8>, String> {
        self.usb.gdb_trigger(self.session, install, args).await
    }
    fn arm_windows(&self) -> &[crate::arm_context::Window] {
        self.arm_flash
    }
    fn arm_config(&self) -> Option<ArmGdb> {
        self.arm
    }
    async fn arm_event(&self, event: ScriptCommand) -> Result<(), String> {
        // Recovery already holds cortex_operation and only restores points.
        let Some((app, lease)) = self.owner else {
            return Ok(());
        };
        self.usb
            .gdb_script(
                app,
                self.session,
                lease,
                self.arm.ok_or("Missing ARM config")?,
                event,
            )
            .await
    }
    async fn publish(&self, points: Vec<Point>) {
        self.usb.publish_points(self.session, points).await;
    }
    async fn retain_arm_recovery(&self, recovery: ArmRecovery) {
        self.usb
            .store_gdb_arm_recovery(self.session, recovery)
            .await;
    }
    async fn transact_v2_frame(
        &self,
        tunnel: u8,
        op: u8,
        aux: u8,
        body: &[u8],
        timeout: u64,
    ) -> Result<Vec<u8>, String> {
        if self.recovering {
            return self
                .usb
                .gdb_arm_recovery_frame(
                    self.session,
                    self.arm.ok_or("No ARM recovery")?,
                    (tunnel, op, aux),
                    body,
                    timeout,
                )
                .await;
        }
        self.usb
            .transact_v2_frame(self.session, tunnel, op, aux, body, timeout)
            .await
    }
}

// Only restore the slot we acquired, and only if it still holds our configuration.
#[derive(Clone, Copy)]
enum ArmPoint {
    Software(u16),
    Fpb {
        reg: u32,
        before: u32,
        installed: u32,
    },
    Dwt {
        v2: bool,
        base: u32,
        before: [u32; 3],
        installed: [u32; 3],
    },
}

async fn arm_prepare_point(
    usb: &impl Target,
    (kind, addr, size): Point,
    trace_owned: &mut bool,
    fpb_owned: &mut bool,
) -> Result<Option<ArmPoint>, String> {
    if kind <= 1 {
        if !matches!(size, 2 | 4) {
            return Err("Invalid breakpoint size".into());
        }
        let ctrl = arm_read_u32(usb, 0xe000_2000).await?;
        let count = ((ctrl >> 8) & 0x70) | ((ctrl >> 4) & 15);
        if let Some(installed) = probex_cortex::programmer::fpb_encoding(ctrl, addr) {
            for slot in 0..count {
                let reg = 0xe000_2008 + slot * 4;
                let before = arm_read_u32(usb, reg).await?;
                if before & 1 == 0 {
                    if ctrl & 1 == 0 {
                        *fpb_owned = true;
                        arm_write_u32(usb, 0xe000_2000, 3).await?;
                    }
                    return Ok(Some(ArmPoint::Fpb {
                        reg,
                        before,
                        installed,
                    }));
                }
            }
        }
        if kind == 0 && (0x2000_0000..0x4000_0000).contains(&addr) && usb.writable(addr, 2).await {
            if !thumb_core(usb).await?.supported()
                || arm_read_u32(usb, 0xe000_edf0).await? & (1 << 20) != 0
            {
                return Err("SRAM BKPT requires a known single-domain core".into());
            }
            require_arm_caches_off(usb).await?;
            let original = usb.read_memory(addr, 2).await?;
            let value = u16::from_le_bytes(original.try_into().map_err(|_| "Short instruction")?);
            if value & 0xff00 != 0xbe00 {
                return Ok(Some(ArmPoint::Software(value)));
            }
        }
        return Ok(None);
    }
    if !matches!(size, 1 | 2 | 4) || addr & (size - 1) != 0 {
        return Err("Invalid DWT watchpoint".into());
    }
    let demcr = arm_read_u32(usb, 0xe000_edfc).await?;
    if demcr & (1 << 24) == 0 {
        *trace_owned = true;
        arm_write_u32(usb, 0xe000_edfc, demcr | (1 << 24)).await?;
    }
    let v2 = usb.arm_config().is_some_and(|cfg| cfg.dwt_v2);
    let slots = arm_read_u32(usb, 0xe000_1000).await? >> 28;
    for slot in 0..slots {
        let base = 0xe000_1020 + slot * 16;
        let function = arm_read_u32(usb, base + 8).await?;
        if function & 15 != 0 {
            continue;
        }
        let before = [
            arm_read_u32(usb, base).await?,
            if v2 {
                0
            } else {
                arm_read_u32(usb, base + 4).await?
            },
            function,
        ];
        let width = size.trailing_zeros();
        let installed = if v2 {
            [
                addr,
                0,
                0x10 | (width << 10)
                    | match kind {
                        2 => 5,
                        3 => 6,
                        _ => 4,
                    },
            ]
        } else {
            [
                addr,
                width,
                match kind {
                    2 => 6,
                    3 => 5,
                    _ => 7,
                },
            ]
        };
        return Ok(Some(ArmPoint::Dwt {
            v2,
            base,
            before,
            installed,
        }));
    }
    Err("No free DWT comparator".into())
}

impl ArmPoint {
    async fn apply(self, usb: &impl Target, addr: u32, enable: bool) -> Result<(), String> {
        match self {
            Self::Software(original) => {
                let current = usb.read_memory(addr, 2).await?;
                let patch = 0xbe00u16.to_le_bytes();
                if current != patch && current != original.to_le_bytes() {
                    return Err("Instruction changed".into());
                }
                let bytes = if enable {
                    patch
                } else {
                    original.to_le_bytes()
                };
                if current != bytes {
                    usb.write_memory(addr, &bytes).await?;
                    if usb.read_memory(addr, 2).await? != bytes {
                        return Err("BKPT readback failed".into());
                    }
                }
            }
            Self::Fpb {
                reg,
                before,
                installed,
            } => {
                let current = arm_read_u32(usb, reg).await?;
                if current != before && current != installed {
                    return Err("FPB slot changed".into());
                }
                let value = if enable { installed } else { before };
                arm_write_u32(usb, reg, value).await?;
                if arm_read_u32(usb, reg).await? != value {
                    return Err("FPB readback failed".into());
                }
            }
            Self::Dwt {
                v2,
                base,
                before,
                installed,
            } => {
                let mask = if v2 { 0xc3f } else { 15 };
                let current = arm_read_u32(usb, base + 8).await? & mask;
                let address = arm_read_u32(usb, base).await?;
                let width = if v2 {
                    0
                } else {
                    arm_read_u32(usb, base + 4).await?
                };
                let disabled = current & 15 == 0;
                if (!disabled && current != installed[2])
                    || (address != installed[0] && !(disabled && address == before[0]))
                    || (width != installed[1] && !(disabled && width == before[1]))
                {
                    return Err("DWT slot changed".into());
                }
                let values = if enable { installed } else { before };
                if !enable && !disabled {
                    arm_write_u32(usb, base + 8, 0).await?;
                    if arm_read_u32(usb, base + 8).await? & 15 != 0 {
                        return Err("DWT disable failed".into());
                    }
                }
                for (offset, value) in [0, 4, 8].into_iter().zip(values) {
                    if offset == 4 && v2 {
                        continue;
                    }
                    arm_write_u32(usb, base + offset, value).await?;
                    if offset != 8 && arm_read_u32(usb, base + offset).await? != value {
                        return Err("DWT address or mask rejected".into());
                    }
                }
                if arm_read_u32(usb, base + 8).await? & mask != values[2] & mask {
                    return Err("DWT readback failed".into());
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct ArmPointRecord {
    point: ArmPoint,
    confirmed: bool,
}

#[derive(Clone)]
pub(crate) struct ArmRecovery {
    trace_owned: bool,
    fpb_owned: bool,
    pub(crate) arm: ArmGdb,
    points: HashMap<Point, ArmPointRecord>,
}

impl ArmRecovery {
    pub(crate) fn count(&self) -> usize {
        self.points.len()
            + usize::from((self.trace_owned || self.fpb_owned) && self.points.is_empty())
    }

    pub(crate) fn ap(&self) -> u8 {
        self.arm.ap
    }

    pub(crate) async fn retry(&mut self, usb: &ProbeXUsbState, session: u32) {
        let target = GdbUsb {
            usb,
            session,
            arm: Some(self.arm),
            flash: None,
            cortex_flash: None,
            point_options: None,
            cortex_options: None,
            memory: None,
            arm_ram: &[],
            arm_flash: &[],
            recovering: true,
            owner: None,
        };
        let mut ctx = GdbSessionContext {
            trace_owned: self.trace_owned,
            fpb_owned: self.fpb_owned,
            arm_points: std::mem::take(&mut self.points),
            ..Default::default()
        };
        ctx.clean_points(&target).await;
        self.trace_owned = ctx.trace_owned;
        self.fpb_owned = ctx.fpb_owned;
        self.points = ctx.arm_points;
    }
}

#[derive(Default)]
struct GdbSessionContext {
    trace_owned: bool,
    fpb_owned: bool,
    rv_points: HashMap<(u8, u32, u32), Vec<u8>>,
    arm_points: HashMap<Point, ArmPointRecord>,
    awaiting_stop: bool,
    thread_aware: bool,
    selected_thread: u32,
    resume_thread: u32,
    cursor: usize,
    flash: vflash::Stage,
    cortex_flash: cortex_vflash::Stage,
    flash_failed: bool,
    thumb_uncertain: bool,
    xpi: points::Session,
    cortex: cortex_points::Session,
}

impl GdbSessionContext {
    fn fpb_cleanup_pending(&self) -> bool {
        self.fpb_owned
            && !self
                .arm_points
                .values()
                .any(|r| matches!(r.point, ArmPoint::Fpb { .. }))
    }

    fn trace_cleanup_pending(&self) -> bool {
        self.trace_owned
            && !self
                .arm_points
                .values()
                .any(|r| matches!(r.point, ArmPoint::Dwt { .. }))
    }

    async fn release_debug_units(&mut self, usb: &impl Target) -> Result<(), String> {
        if self.fpb_cleanup_pending() {
            arm_write_u32(usb, 0xe000_2000, 2).await?;
            if arm_read_u32(usb, 0xe000_2000).await? & 1 != 0 {
                return Err("FP_CTRL restore failed".into());
            }
            self.fpb_owned = false;
        }
        if self.trace_cleanup_pending() {
            let demcr = arm_read_u32(usb, 0xe000_edfc).await?;
            arm_write_u32(usb, 0xe000_edfc, demcr & !(1 << 24)).await?;
            if arm_read_u32(usb, 0xe000_edfc).await? & (1 << 24) != 0 {
                return Err("DEMCR restore failed".into());
            }
            self.trace_owned = false;
        }
        Ok(())
    }

    fn arm_recovery_required(&self) -> bool {
        if self.fpb_cleanup_pending() || self.trace_cleanup_pending() {
            return true;
        }
        self.arm_points.values().any(|point| !point.confirmed)
    }

    async fn clean_points(&mut self, usb: &impl Target) -> bool {
        if self.flash_failed {
            return false;
        }
        if self.cortex.active()
            && (!usb.current().await
                || !(matches!(usb.control(6).await, Ok(true))
                    || matches!(usb.control(1).await, Ok(true)))
                || self.cortex.update(usb, true).await.is_err())
        {
            return false;
        }
        self.cortex.points.clear();
        if self.xpi.active()
            && (!usb.current().await
                || !(matches!(usb.control(6).await, Ok(true))
                    || matches!(usb.control(1).await, Ok(true)))
                || self.finish_xpi(usb, false).await.is_err())
        {
            return false;
        }
        // A failed cleanup leaves the exact original state available for retry.
        // Never resume a target on behalf of a disconnected client.
        for record in self.arm_points.values_mut() {
            record.confirmed = false;
        }
        self.rv_points.retain(|_, remove| !remove.is_empty());
        if (self.fpb_owned
            || self.trace_owned
            || !self.rv_points.is_empty()
            || !self.arm_points.is_empty())
            && (!usb.current().await
                || (!matches!(usb.control(6).await, Ok(true))
                    && !matches!(usb.control(1).await, Ok(true))))
        {
            return false;
        }
        for (key, record) in self.arm_points.clone() {
            if record.point.apply(usb, key.1, false).await.is_ok() {
                self.arm_points.remove(&key);
            }
        }
        for (key, remove) in self.rv_points.clone() {
            if usb.trigger(false, &remove).await.is_ok() {
                self.rv_points.remove(&key);
            }
        }
        self.release_debug_units(usb).await.is_ok()
            && self.arm_points.is_empty()
            && self.rv_points.is_empty()
    }

    async fn stop_reply(&mut self, usb: &impl Target, signal: u8) -> String {
        if self.stop_xpi(usb, signal).await.is_err() {
            return "E0E".into();
        }
        // Simple clients expect Sxx. GDB needs the active thread even on
        // the initial stop, before it has enumerated tasks.
        if !self.thread_aware {
            return format!("S{signal:02x}");
        }
        match usb.threads().await {
            Some(threads) => format!("T{signal:02x}thread:{:x};", threads.active()),
            None => "E01".into(),
        }
    }
}

fn rv_point_args(kind: u8, addr: u32, size: u32) -> Option<[u8; 14]> {
    let access = match kind {
        0 | 1 if addr & 1 == 0 => 4,
        2 => 2,
        3 => 1,
        4 => 3,
        _ => return None,
    };
    let mut args = [0; 14];
    args[..4].copy_from_slice(&[access, 1, 0, 1]);
    let mut address = addr;
    if access != 4 {
        if !matches!(size, 1 | 2 | 4) || addr & (size - 1) != 0 {
            return None;
        }
        if size > 1 {
            args[8] = 1;
            address |= size / 2 - 1;
        }
    }
    args[10..].copy_from_slice(&address.to_le_bytes());
    Some(args)
}

// A single hart can only execute one action. GNU GDB may append a
// default continue for other threads when stepping a specific thread.
fn run_action(cmd: &str) -> Option<&str> {
    let Some(actions) = cmd.strip_prefix("vCont;") else {
        return Some(cmd);
    };
    if matches!(actions, "c" | "s" | "t") {
        return Some(actions);
    }
    let (action, thread) = actions.split_once(':')?;
    let thread = if action == "s" {
        thread.strip_suffix(";c").unwrap_or(thread)
    } else {
        thread
    };
    (matches!(action, "c" | "s" | "t")
        && (thread == "-1"
            || (!thread.is_empty()
                && thread.bytes().all(|b| b.is_ascii_hexdigit())
                && u32::from_str_radix(thread, 16).is_ok())))
    .then_some(action)
}

#[test]
fn reject_ambiguous_run_requests() {
    assert_eq!(run_action("vCont;s:1;c"), Some("s"));
    assert_eq!(run_action("vCont;c:-1"), Some("c"));
    for cmd in ["vCont;s:", "vCont;c:xyz", "vCont;t:1;c", "vCont;s:1;s:2"] {
        assert_eq!(run_action(cmd), None);
    }
}

async fn arm_ap_snapshot(usb: &impl Target) -> Option<[u32; 2]> {
    let config = usb.arm_config()?;
    let mut body = config.clock_hz.to_le_bytes().to_vec();
    body.extend_from_slice(&[if config.jtag_flags.is_some() { 4 } else { 3 }, 0, 2, 0]);
    for offset in [0xfc, 0] {
        probex_core::ArmDapBatchOp::Register {
            ap: Some(config.ap),
            read: true,
            offset,
            value: 0,
            ignore_fault: false,
        }
        .encode_wire(&mut body)
        .ok()?;
    }
    let data = usb.transact_v2_frame(3, 0x0b, 0, &body, 1500).await.ok()?;
    if data.len() != 32 || data[..4] != [2, 0, 255, 255] {
        return None;
    }
    let mut pair = [0; 2];
    for (word, item) in pair.iter_mut().zip(data[8..].as_chunks::<12>().0) {
        if item[..2] != [1, 0] {
            return None;
        }
        *word = u64::from_le_bytes(item[4..].try_into().ok()?)
            .try_into()
            .ok()?;
    }
    Some(pair)
}

async fn arm_context_report(usb: &impl Target) -> Result<String, String> {
    let mut input = crate::arm_context::Input {
        samples: Vec::new(),
        flash: usb.arm_windows().to_vec(),
    };
    loop {
        let report = input.plan();
        if report.reads.is_empty() {
            return serde_json::to_string(&report)
                .map(|s| bytes_to_hex(format!("{s}\n").as_bytes()))
                .map_err(|e| e.to_string());
        }
        if report.reads == crate::arm_context::AP_PAIR {
            input.samples.extend(
                arm_ap_snapshot(usb)
                    .await
                    .map(|pair| pair.map(Some))
                    .unwrap_or([None; 2]),
            );
            continue;
        }
        let n = report.reads.iter().take_while(|&&v| v < 64).count();
        if n > 0 {
            let ops: Vec<_> = report.reads[..n]
                .iter()
                .map(|&v| (false, v as u8, 0))
                .collect();
            match arm_core_reads(usb, &ops).await {
                Ok(words) => input.samples.extend(words.into_iter().map(Some)),
                Err(_) => input.samples.extend(vec![None; n]),
            }
        }
        for &addr in &report.reads[n..] {
            input.samples.push(arm_read_u32(usb, addr).await.ok());
        }
    }
}

async fn thumb_core(usb: &impl Target) -> Result<crate::thumb_step::Core, String> {
    let mut core = crate::thumb_step::Core {
        cpuid: arm_read_u32(usb, 0xe000_ed00).await?,
        pfr1: None,
    };
    if core.access() == crate::thumb_step::Access::ReadPfr1 {
        core.pfr1 = Some(arm_read_u32(usb, 0xe000_ed44).await?);
    }
    Ok(core)
}

async fn thumb_snapshot(usb: &(impl Target + ?Sized)) -> Result<[u32; 17], String> {
    let reads: Vec<_> = (0..17).map(|i| (false, i, 0)).collect();
    arm_core_reads(usb, &reads)
        .await?
        .try_into()
        .map_err(|_| "Incomplete Thumb snapshot".into())
}

fn thumb_mem_read_addrs(pc: u32, instruction: u16, sp: u32) -> Option<Vec<u32>> {
    let h = u32::from(instruction);
    let mut addrs = Vec::new();
    match h {
        // LDR Rt, [PC, #imm8<<2]
        0x4800..=0x4fff => {
            let addr = ((pc + 4) & !3).checked_add((h & 0xff) << 2)?;
            addrs.push(addr);
        }
        // LDR Rt, [SP, #imm8<<2]
        0x9800..=0x9fff => {
            let addr = sp.checked_add((h & 0xff) << 2)?;
            addrs.push(addr);
        }
        // POP {reglist, pc}
        0xbc00..=0xbdff => {
            let mask = (h & 0xff) | if h & 0x100 != 0 { 1 << 15 } else { 0 };
            let count = mask.count_ones();
            if count == 0 {
                return None;
            }
            for i in 0..count {
                addrs.push(sp.checked_add(i * 4)?);
            }
        }
        // Zero-read plan_with_memory families: ADD/SUB SP, ADD Rd,SP, STR [SP], PUSH.
        0xb000..=0xb0ff | 0xa800..=0xafff | 0x9000..=0x97ff | 0xb400..=0xb5ff => {}
        _ => return None,
    }
    if addrs.iter().any(|&a| a & 3 != 0 || a >= 0x4000_0000) {
        return None;
    }
    Some(addrs)
}

async fn try_thumb_step(usb: &impl Target, ctx: &mut GdbSessionContext) -> Result<bool, String> {
    if ctx.thumb_uncertain {
        return Err("Unconfirmed Thumb step".into());
    }
    let dfsr = arm_read_u32(usb, 0xe000_ed30).await?;
    if !ctx.cortex.active()
        && !ctx
            .arm_points
            .values()
            .any(|p| !matches!(p.point, ArmPoint::Dwt { .. }))
        || dfsr & 31 != 2
    {
        return Ok(false);
    }
    let pc = arm_core_batch(usb, &[(false, 15, 0)]).await?[0];
    if pc & 1 != 0 || pc >= 0x4000_0000 {
        return Ok(false);
    }
    let Some(point) = ctx
        .arm_points
        .iter()
        .find_map(|((kind, a, _), record)| (*kind <= 1 && *a == pc).then_some(record.point))
        .or_else(|| ctx.cortex.original(pc).map(ArmPoint::Software))
    else {
        return Ok(false);
    };
    if let ArmPoint::Fpb { reg, installed, .. } = point {
        let ctrl = arm_read_u32(usb, 0xe000_2000).await?;
        if ctrl & 1 == 0
            || probex_cortex::programmer::fpb_encoding(ctrl, pc) != Some(installed)
            || arm_read_u32(usb, reg).await? != installed
        {
            return Err("FPB slot changed".into());
        }
    }
    let core = thumb_core(usb).await?;
    if !core.supported() {
        return Ok(false);
    }
    let dhcsr = arm_read_u32(usb, 0xe000_edf0).await?;
    let ccr = arm_read_u32(usb, 0xe000_ed14).await?;
    if core.fetch_barrier(dhcsr, ccr).is_some() {
        return Ok(false);
    }
    let regs = thumb_snapshot(usb).await?;
    let live = (arm_read_u32(usb, pc & !3).await? >> ((pc & 2) * 8)) as u16;
    let instruction = match point {
        ArmPoint::Fpb { .. } => live,
        ArmPoint::Software(original) if live == 0xbe00 => original,
        ArmPoint::Software(_) => return Err("BKPT changed".into()),
        ArmPoint::Dwt { .. } => return Ok(false),
    };
    let wide = if crate::thumb_step::needs_suffix(instruction) && pc < 0x3fff_fffe {
        Some((arm_read_u32(usb, (pc + 2) & !3).await? >> (((pc + 2) & 2) * 8)) as u16)
    } else {
        None
    };
    let stop = crate::thumb_step::Stop {
        core,
        wide,
        pc,
        instruction,
        ccr,
        regs,
        dhcsr,
        dfsr,
        icsr: arm_read_u32(usb, 0xe000_ed04).await?,
    };
    let (reg_writes, mem_writes) = if let Some(plan) = stop.plan() {
        (plan.writes, Vec::new())
    } else {
        let Some(addrs) = thumb_mem_read_addrs(pc, instruction, regs[13]) else {
            return Ok(false);
        };
        let mut words = Vec::with_capacity(addrs.len());
        for addr in addrs {
            let mut bytes = arm_read_u32(usb, addr).await?.to_le_bytes();
            ctx.cortex.overlay(addr, &mut bytes);
            words.push((addr, u32::from_le_bytes(bytes)));
        }
        let Some(plan) =
            stop.plan_with_memory(|addr| words.iter().find_map(|&(a, v)| (a == addr).then_some(v)))
        else {
            return Ok(false);
        };
        if plan.mem_writes.iter().any(|w| {
            w.address & 3 != 0
                || w.address >= 0x4000_0000
                || ctx.cortex.original(w.address).is_some()
                || ctx.cortex.original(w.address + 2).is_some()
        }) {
            return Ok(false);
        }
        (plan.reg_writes, plan.mem_writes)
    };
    usb.arm_event(ScriptCommand::BeforeGo).await?;
    let writes: Vec<_> = reg_writes.iter().map(|&(i, v)| (true, i, v)).collect();
    ctx.thumb_uncertain = true;
    for w in mem_writes {
        arm_write_u32(usb, w.address, w.value).await?;
    }
    arm_core_batch(usb, &writes).await?;
    arm_write_u32(usb, 0xe000_ed30, 2).await?;
    ctx.thumb_uncertain = false;
    Ok(true)
}

fn packet_limit(usb: &impl Target) -> usize {
    if usb.arm_config().is_some() {
        rsp::ARM_LIMIT
    } else {
        rsp::LIMIT
    }
}

async fn handle_gdb_command(
    cmd: &str,
    raw_cmd_bytes: &[u8],
    usb: &impl Target,
    ctx: &mut GdbSessionContext,
) -> String {
    if !usb.current().await
        || ctx.flash_failed
        || ctx.cortex.uncertain
        || (ctx.xpi.active()
            && !ctx.xpi.parked()
            && !matches!(cmd, "D" | "?" | "k")
            && !cmd.starts_with("vCont;t"))
    {
        return "E01".into();
    }

    // With a flash memory map GNU GDB refuses software breakpoints before
    // transmitting Z0. The point-only mode must never accept vFlash loads.
    if usb.point_options().is_some()
        && (cmd.starts_with("vFlash") || cmd.starts_with("qXfer:memory-map:"))
    {
        return String::new();
    }
    if cmd.starts_with("qSupported") {
        if let Some(features) = cmd.strip_prefix("qSupported:") {
            ctx.thread_aware |= features
                .split(';')
                .any(|feature| feature == "QThreadEvents+");
        }
        let mut features = format!(
            "PacketSize={:x};vContSupported+;QStartNoAckMode+;qXfer:features:read+",
            packet_limit(usb)
        );
        if usb.point_options().is_none()
            && (!usb.flash_regions().is_empty() || usb.cortex_flash().is_some())
        {
            features.push_str(";qXfer:memory-map:read+");
        }
        return features;
    }
    if let Some(rest) = cmd.strip_prefix("qXfer:features:read:target.xml:") {
        let mut parts = rest.split(',');
        let off = parts.next().unwrap_or("0");
        let len = parts.next().unwrap_or("400");
        let xml = if usb.arm_config().is_some() {
            build_arm_target_xml()
        } else {
            build_target_xml()
        };
        return slice_qxfer(&xml, off, len);
    }
    if let Some(rest) = cmd.strip_prefix("qXfer:memory-map:read::") {
        let Some(xml) = usb
            .cortex_flash()
            .map(|config| config.memory_map(usb.arm_ram()))
            .or_else(|| usb.flash_memory_map())
        else {
            return String::new();
        };
        let Some((offset, len)) = rest.split_once(',').filter(|(off, len)| {
            rsp::number(off).is_some() && rsp::number(len).is_some_and(|n| n > 0)
        }) else {
            return "E01".into();
        };
        return slice_qxfer(&xml, offset, len);
    }
    if cmd == "?" {
        return match usb.control(6).await {
            Ok(true) => ctx.stop_reply(usb, 5).await,
            _ => "E01".into(),
        };
    }
    if cmd == "qAttached" {
        return "1".to_string();
    }
    if cmd == "D" {
        ctx.awaiting_stop = false;
        if !ctx.clean_points(usb).await {
            return "E0E".into();
        }
        // Only an explicit detach requests execution. A dropped socket only cleans up.
        if usb.resume_on_detach() && !ctx.flash.pending() {
            match usb.control(6).await {
                Ok(false) => {}
                Ok(true) if matches!(usb.control(2).await, Ok(false)) => {}
                _ => return "E01".into(),
            }
        }
        return "OK".into();
    }
    let Some(threads) = usb.threads().await else {
        return "E01".into();
    };
    if let Some(encoded) = cmd.strip_prefix("qRcmd,") {
        if usb.arm_config().is_none() {
            return String::new();
        }
        let Some(command) = rsp::hex(encoded.as_bytes()) else {
            return "E01".into();
        };
        if let Some(check) = std::str::from_utf8(&command)
            .ok()
            .and_then(probex_core::SwdCheck::monitor)
        {
            if ctx.awaiting_stop || ctx.flash.pending() || !threads.can_run(ctx.selected_thread) {
                return "E0E".into();
            }
            let Ok(check) = check else {
                return "E01".into();
            };
            return usb
                .swd_check(check)
                .await
                .map(|s| bytes_to_hex(format!("{s}\n").as_bytes()))
                .unwrap_or_else(|_| "E01".into());
        }
        if command == b"arm-context" {
            if ctx.awaiting_stop || !threads.can_run(ctx.selected_thread) {
                return "E0E".into();
            }
            return arm_context_report(usb)
                .await
                .unwrap_or_else(|_| "E01".into());
        }
        if !matches!(command.as_slice(), b"reset halt" | b"reset") {
            return String::new();
        }
        // A reset can discard comparator state or overwrite a RAM BKPT.
        // Never apply a pre-reset recovery record to the new image.
        if ctx.awaiting_stop
            || ctx.fpb_owned
            || ctx.trace_owned
            || !ctx.arm_points.is_empty()
            || !ctx.cortex.points.is_empty()
            || !threads.can_run(ctx.selected_thread)
        {
            return "E0E".into();
        }
        if usb.arm_event(ScriptCommand::ResetHalt).await.is_err() {
            return "E01".into();
        }
        ctx.selected_thread = 0;
        ctx.resume_thread = 0;
        return "OK".into();
    }
    if cmd == "qfThreadInfo" {
        ctx.thread_aware = true;
    }
    if let Some(response) = threads.query(
        cmd,
        &mut ctx.selected_thread,
        &mut ctx.resume_thread,
        &mut ctx.cursor,
    ) {
        return response;
    }
    if (cmd.starts_with('P') || cmd.starts_with('M') || cmd == "X")
        && !threads.can_run(ctx.selected_thread)
    {
        return "E01".into();
    }
    if cmd == "vFlashDone" || cmd.starts_with("vFlashErase:") || cmd == "vFlashWrite" {
        if let Some(config) = usb.cortex_flash() {
            if !threads.can_run(ctx.selected_thread)
                || ctx.cortex.active()
                || !matches!(usb.control(6).await, Ok(true))
            {
                ctx.cortex_flash.reject();
                return "E01".into();
            }
            if cmd != "vFlashDone" {
                return match ctx.cortex_flash.stage(config, cmd, raw_cmd_bytes) {
                    Ok(()) => "OK",
                    Err(error) => {
                        eprintln!("GDB Cortex-M vFlash refused: {error}");
                        "E01"
                    }
                }
                .into();
            }
            let (image, erase) = match ctx.cortex_flash.finish() {
                Ok(tx) => tx,
                Err(error) => {
                    eprintln!("GDB Cortex-M vFlash refused: {error}");
                    return "E01".into();
                }
            };
            if !ctx.clean_points(usb).await {
                return "E0E".into();
            }
            usb.publish(Vec::new()).await;
            return match usb.program_cortex_flash(image, erase).await {
                Ok(()) => "OK",
                Err(FlashFailure::Rejected(error)) => {
                    eprintln!("GDB Cortex-M vFlash refused: {error}");
                    "E01"
                }
                Err(FlashFailure::EnteredLoader(error)) => {
                    ctx.flash_failed = true;
                    eprintln!("GDB Cortex-M vFlash failed: {error}");
                    "E0E"
                }
            }
            .into();
        }
        let regions = usb.flash_regions();
        if regions.is_empty() {
            return String::new();
        };
        if !threads.can_run(ctx.selected_thread) || !matches!(usb.control(6).await, Ok(true)) {
            ctx.flash.reject();
            return "E01".into();
        }
        if cmd != "vFlashDone" {
            return if ctx.flash.stage_regions(&regions, cmd, raw_cmd_bytes) {
                "OK"
            } else {
                "E01"
            }
            .into();
        }
        let Some(sectors) = ctx.flash.finish() else {
            return "E01".into();
        };
        ctx.xpi = Default::default();
        for (key, remove) in ctx.rv_points.clone() {
            if !remove.is_empty() && usb.trigger(false, &remove).await.is_err() {
                return "E0E".into();
            }
            ctx.rv_points.remove(&key);
        }
        usb.publish(Vec::new()).await;
        return match usb.program_flash(&sectors, None).await {
            Ok(()) => "OK",
            Err(FlashFailure::Rejected(error)) => {
                eprintln!("GDB vFlash refused: {error}");
                "E01"
            }
            Err(FlashFailure::EnteredLoader(error)) => {
                ctx.flash_failed = true;
                eprintln!("GDB vFlash failed: {error}");
                "E0E"
            }
        }
        .into();
    }
    if (!usb.flash_regions().is_empty() || usb.cortex_flash().is_some())
        && ["vFlashErase", "vFlashWrite", "vFlashDone"]
            .iter()
            .any(|verb| cmd.starts_with(verb))
    {
        ctx.flash.reject();
        ctx.cortex_flash.reject();
        return "E01".into();
    }
    if ctx.flash.pending()
        && (matches!(cmd, "c" | "s" | "k")
            || cmd.starts_with(['c', 'C', 's', 'S', 'Z', 'z'])
            || cmd.starts_with("vCont;"))
    {
        if cmd == "k" {
            ctx.flash = Default::default();
            return "OK".into();
        }
        return "E01".into();
    }
    if cmd == "g" || cmd.starts_with('p') {
        let idx = if cmd == "g" {
            None
        } else {
            let Some(n) = rsp::number(&cmd[1..]) else {
                return "E01".into();
            };
            let limit = if usb.arm_config().is_some() { 16 } else { 32 };
            match n {
                0..=32 if n <= limit => Some(n as usize),
                _ => return "E01".into(),
            }
        };
        let saved = if usb.arm_config().is_some() {
            threads.saved_arm(ctx.selected_thread, idx)
        } else {
            threads.saved(ctx.selected_thread, idx)
        };
        if let Some(saved) = saved {
            return saved;
        }
        let Some(regs) = usb.registers().await else {
            return "E01".into();
        };
        return match idx {
            Some(i) => bytes_to_hex(&regs[i * 4..i * 4 + 4]),
            None => bytes_to_hex(&regs),
        };
    }
    if let Some(rest) = cmd.strip_prefix('P') {
        let Some((reg, hex)) = rest.split_once('=') else {
            return "E01".into();
        };
        let (Some(reg), Some(data)) = (rsp::number(reg), rsp::hex(hex.as_bytes())) else {
            return "E01".into();
        };
        if data.len() != 4 {
            return "E01".into();
        }
        let value = u32::from_le_bytes(data.try_into().expect("four bytes"));
        return match usb.write_register(reg as usize, value).await {
            Ok(()) => "OK",
            Err(_) => "E01",
        }
        .into();
    }
    if let Some(rest) = cmd.strip_prefix('m') {
        let Some((addr, len)) = rsp::read_span(rest, packet_limit(usb)) else {
            return "E01".into();
        };
        return match usb.read_memory(addr, len).await {
            Ok(mut data) if data.len() == len => {
                ctx.xpi.overlay(addr, &mut data);
                ctx.cortex.overlay(addr, &mut data);
                bytes_to_hex(&data)
            }
            _ => "E0E".into(),
        };
    }
    if cmd.starts_with(['M', 'X']) {
        let Some((addr, data)) = rsp::write(raw_cmd_bytes, packet_limit(usb)) else {
            return "E01".into();
        };
        let ok = {
            if !usb.writable(addr, data.len()).await {
                return "E0E".into();
            }
            usb.write_memory(addr, &data).await.is_ok()
        };
        return if ok { "OK" } else { "E0E" }.into();
    }
    if matches!(cmd.as_bytes(), [b'Z' | b'z', b'0'..=b'4', b',', ..]) {
        let install = cmd.starts_with('Z');
        let kind = cmd.as_bytes()[1] - b'0';
        let Some((address, width)) = cmd[3..].split_once(',') else {
            return "E01".into();
        };
        let (Ok(addr), Ok(size)) = (
            u32::from_str_radix(address, 16),
            u32::from_str_radix(width, 16),
        ) else {
            return "E01".into();
        };
        let key = (kind, addr, size);
        if usb.arm_config().is_some() {
            let addr = if kind <= 1 { addr & !1 } else { addr };
            let key = (kind, addr, size);
            if kind <= 1 && ctx.cortex.points.contains(&key) {
                if !install {
                    if ctx.cortex.update(usb, true).await.is_err() {
                        return "E0E".into();
                    }
                    ctx.cortex.points.remove(&key);
                }
                return "OK".into();
            }
            if let Some(record) = ctx.arm_points.get_mut(&key) {
                if install {
                    return if record.confirmed { "OK" } else { "E0E" }.into();
                }
                record.confirmed = false;
                if record.point.apply(usb, addr, false).await.is_err() {
                    return "E0E".into();
                }
                ctx.arm_points.remove(&key);
            }
            if !install {
                return if ctx.release_debug_units(usb).await.is_ok() {
                    "OK"
                } else {
                    "E0E"
                }
                .into();
            }
            if ctx.arm_recovery_required() {
                return "E0E".into();
            }
            if kind <= 1
                && ctx
                    .arm_points
                    .keys()
                    .chain(ctx.cortex.points.iter())
                    .any(|(k, a, _)| *k <= 1 && *a == addr)
            {
                return "E0E".into();
            }
            let policy = usb.cortex_options().filter(|_| kind == 0);
            let flash = policy.is_some_and(|o| matches!(size, 2 | 4) && o.profile.contains(addr));
            let forced = policy.is_some_and(|o| o.software);
            if forced && !flash {
                return "E0E".into();
            }
            let prepared = if forced {
                Ok(None)
            } else {
                arm_prepare_point(usb, key, &mut ctx.trace_owned, &mut ctx.fpb_owned).await
            };
            let point = match prepared {
                Ok(Some(point)) => point,
                Ok(None) if flash => {
                    if ctx.cortex.update(usb, true).await.is_err() {
                        return "E0E".into();
                    }
                    ctx.cortex.points.insert(key);
                    return "OK".into();
                }
                Ok(None) | Err(_) => {
                    let _ = ctx.release_debug_units(usb).await;
                    return "E0E".into();
                }
            };
            ctx.arm_points.insert(
                key,
                ArmPointRecord {
                    point,
                    confirmed: false,
                },
            );
            if point.apply(usb, addr, true).await.is_err() {
                if point.apply(usb, addr, false).await.is_ok() {
                    ctx.arm_points.remove(&key);
                    let _ = ctx.release_debug_units(usb).await;
                }
                return "E0E".into();
            }
            ctx.arm_points.get_mut(&key).unwrap().confirmed = true;
            return "OK".into();
        }
        if !install && ctx.xpi.remove(key) {
            return "OK".into();
        }
        if install {
            if ctx.xpi.contains(key) {
                return "OK".into();
            }
            if ctx.rv_points.contains_key(&key) {
                return "OK".into();
            }
            let Some(args) = rv_point_args(kind, addr, size) else {
                return "E01".into();
            };
            if kind <= 1 && ctx.xpi.conflicts(key, &ctx.rv_points) {
                return "E0E".into();
            }
            let policy = usb.point_options().filter(|_| kind == 0);
            let mode = policy.filter(|o| o.covers(addr));
            if mode.is_none() && policy.is_some_and(|o| o.software()) {
                return "E0E".into();
            }
            if mode.is_some_and(|o| o.software()) {
                return ctx.xpi.insert(key);
            }
            match usb.trigger(true, &args).await {
                Ok(remove) => {
                    ctx.rv_points.insert(key, remove);
                }
                Err(error) if mode.is_some() && error == crate::probex_usb::TRIGGER_BANK_FULL => {
                    return ctx.xpi.insert(key)
                }
                Err(_) => return "E0E".into(),
            }
        } else if let Some(remove) = ctx.rv_points.get(&key) {
            if !remove.is_empty() && usb.trigger(false, remove).await.is_err() {
                return "E01".into();
            }
            ctx.rv_points.remove(&key);
        }
        return "OK".into();
    }
    let Some(action) = run_action(cmd) else {
        return "E01".into();
    };
    if action == "t" && cmd.starts_with("vCont;") {
        ctx.awaiting_stop = false;
        return match usb.control(1).await {
            Ok(true) => ctx.stop_reply(usb, 2).await,
            _ => "E01".into(),
        };
    }
    if matches!(action, "s" | "c") {
        if ctx.arm_recovery_required() {
            return "E0E".into();
        }
        let id = match cmd
            .split_once(':')
            .map(|(_, v)| v.split(';').next().unwrap())
        {
            Some("-1") => 0,
            Some(v) => rsp::number(v).unwrap_or(u32::MAX),
            None if cmd.starts_with("vCont;") => 0,
            None => ctx.resume_thread,
        };
        if !threads.can_run(id) {
            return "E01".into();
        }
        ctx.selected_thread = 0;
        ctx.resume_thread = 0;
    }
    if matches!(action, "s" | "c")
        && usb.arm_config().is_some()
        && (ctx.thumb_uncertain || ctx.cortex.active() || !ctx.arm_points.is_empty())
    {
        if ctx
            .arm_points
            .values()
            .any(|p| matches!(p.point, ArmPoint::Software(_)))
            && require_arm_caches_off(usb).await.is_err()
        {
            return "E0E".into();
        }
        if ctx.cortex.verify(usb).await.is_err() {
            return "E0E".into();
        }
        match try_thumb_step(usb, ctx).await {
            Ok(true) => {
                // BeforeGo already ran before committing the simulated instruction.
                if action == "c" {
                    if ctx.cortex.update(usb, false).await.is_err() {
                        return "E0E".into();
                    }
                    match arm_resume_after_hook(usb).await {
                        Ok(false) => {
                            ctx.awaiting_stop = true;
                            return String::new();
                        }
                        Ok(true) => {}
                        Err(_) => return "E01".into(),
                    }
                }
                if usb.arm_event(ScriptCommand::AfterHalt).await.is_err() {
                    return "E01".into();
                }
                return ctx.stop_reply(usb, 5).await;
            }
            Err(_) => return "E0E".into(),
            Ok(false) => {}
        }
        let Ok(dfsr) = arm_read_u32(usb, 0xe000_ed30).await else {
            return "E01".into();
        };
        let fpb_hit = dfsr & 31 == 2;
        let Ok(regs) = arm_core_batch(usb, &[(false, 15, 0)]).await else {
            return "E01".into();
        };
        let pc = regs[0] & !1;
        // A previous simulated step can land on another patch with DFSR
        // already cleared. An explicit step must execute the saved instruction.
        if ctx.cortex.original(pc).is_some() && (fpb_hit || action == "s") {
            if ctx.cortex.update(usb, true).await.is_err() {
                return "E0E".into();
            }
            ctx.thumb_uncertain = true;
            if !matches!(usb.control(3).await, Ok(true)) {
                return "E01".into();
            }
            ctx.thumb_uncertain = false;
            if action == "s" || !matches!(arm_read_u32(usb, 0xe000ed30).await, Ok(1)) {
                return ctx.stop_reply(usb, 5).await;
            }
        } else if let Some(record) = ctx
            .arm_points
            .iter_mut()
            .find_map(|((_, addr, _), record)| {
                (*addr == pc
                    && (matches!(record.point, ArmPoint::Software(_))
                        || ((fpb_hit || action == "s")
                            && matches!(record.point, ArmPoint::Fpb { .. }))))
                .then_some(record)
            })
        {
            record.confirmed = false;
            if record.point.apply(usb, pc, false).await.is_err() {
                return "E0E".into();
            }
            ctx.thumb_uncertain = true;
            let step = usb.control(3).await;
            if !matches!(step, Ok(true)) && !matches!(usb.control(1).await, Ok(true)) {
                return "E01".into();
            }
            if record.point.apply(usb, pc, true).await.is_err() {
                return "E01".into();
            }
            record.confirmed = true;
            if !matches!(step, Ok(true)) {
                return "E01".into();
            }
            ctx.thumb_uncertain = false;
            if action == "s" || !matches!(arm_read_u32(usb, 0xe000_ed30).await, Ok(1)) {
                return ctx.stop_reply(usb, 5).await;
            }
        }
    }
    if action == "s" {
        match ctx.displace_xpi(usb, true).await {
            Ok(true) => return ctx.stop_reply(usb, 5).await,
            Ok(false) => {}
            Err(_) => return "E0E".into(),
        }
        ctx.xpi.forget_hit();
        ctx.flash_failed = usb.point_options().is_some();
        return match usb.control(3).await {
            Ok(true) => {
                ctx.flash_failed = false;
                ctx.stop_reply(usb, 5).await
            }
            _ => "E01".into(),
        };
    }
    if action == "c" {
        if ctx.cortex.update(usb, false).await.is_err() {
            return "E0E".into();
        }
        match ctx.prepare_xpi(usb).await {
            Ok(true) => return ctx.stop_reply(usb, 5).await,
            Ok(false) => {}
            Err(error) => {
                eprintln!("GDB Flash points: {error}");
                return "E0E".into();
            }
        }
        return match usb.control(2).await {
            Ok(true) => ctx.stop_reply(usb, 5).await,
            Ok(false) => {
                ctx.awaiting_stop = true;
                String::new()
            }
            Err(_) => {
                ctx.abort_xpi(usb).await;
                "E01".into()
            }
        };
    }
    if cmd == "QStartNoAckMode" || cmd == "k" || cmd == "vCont?" {
        if cmd == "vCont?" {
            return "vCont;c;s;t".to_string();
        }
        return "OK".to_string();
    }
    String::new()
}

struct ArmRegions<'a> {
    ram: &'a [(u32, u64)],
    flash: &'a [crate::arm_context::Window],
}

struct GdbFlashSettings<'a> {
    flash: Option<hpm_vflash::Config>,
    cortex_flash: Option<Arc<cortex_vflash::Config>>,
    point_options: Option<&'a points::Options>,
    cortex_options: Option<&'a cortex_points::Options>,
}

async fn serve_gdb_client(
    stream: TcpStream,
    memory: Option<String>,
    regions: ArmRegions<'_>,
    settings: GdbFlashSettings<'_>,
    expected_session: u32,
    app: AppHandle,
    arm: Option<ArmGdb>,
) {
    let server = app.state::<GdbServerState>();
    let state = app.state::<ProbeXUsbState>();
    // A new TCP client must not inherit a previous client's interrupted patch.
    if settings.cortex_options.is_some_and(|o| {
        o.path.try_exists().unwrap_or(true)
            || o.path
                .with_extension("pending")
                .try_exists()
                .unwrap_or(true)
    }) {
        return;
    }
    let Ok((session, lease)) = state
        .claim_gdb(
            expected_session,
            arm.map(|config| (config.ap, config.epoch)),
        )
        .await
    else {
        return;
    };
    let usb = GdbUsb {
        usb: &state,
        session,
        flash: settings.flash,
        cortex_flash: settings.cortex_flash,
        point_options: settings.point_options,
        cortex_options: settings.cortex_options,
        memory: memory.as_deref(),
        arm_ram: regions.ram,
        arm_flash: regions.flash,
        arm,
        recovering: false,
        owner: Some((&app, &lease)),
    };
    let _ = stream.set_nodelay(true);
    let clean = serve_session(stream, &usb, &server).await;
    state.release_gdb(session, lease, clean).await;
}

async fn serve_session(
    mut stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    usb: &impl Target,
    server: &GdbServerState,
) -> bool {
    let running = &server.running;
    let packets_handled = &server.packets_handled;
    let mut buf = [0u8; 4096];
    let mut decoder = rsp::Decoder::new(packet_limit(usb));
    let mut replies = rsp::Replies::default();
    let mut last_request = None;
    let mut ctx = GdbSessionContext::default();
    'socket: while running.load(Ordering::Relaxed) {
        if !usb.current().await {
            break;
        }
        let delay = if ctx.awaiting_stop { 12 } else { 200 };
        match tokio::time::timeout(Duration::from_millis(delay), stream.read(&mut buf)).await {
            Ok(Ok(0)) | Ok(Err(_)) => break,
            Ok(Ok(n)) => {
                for &byte in &buf[..n] {
                    use rsp::Event::*;
                    let Some(event) = decoder.push(byte) else {
                        continue;
                    };
                    let mut close = false;
                    let response = match event {
                        Ack => {
                            replies.pending = None;
                            last_request = None;
                            continue;
                        }
                        Nack => {
                            if let Some(frame) = &replies.pending {
                                if !send(&mut stream, frame).await {
                                    break 'socket;
                                }
                            }
                            continue;
                        }
                        Invalid => {
                            if replies.no_ack || !send(&mut stream, "-").await {
                                break 'socket;
                            }
                            continue;
                        }
                        Interrupt => {
                            ctx.awaiting_stop = false;
                            ctx.flash = Default::default();
                            last_request = None;
                            if ctx.flash_failed {
                                break 'socket;
                            }
                            match usb.control(1).await {
                                Ok(true) => ctx.stop_reply(usb, 2).await,
                                _ => "E01".into(),
                            }
                        }
                        Packet(raw) => {
                            if !replies.no_ack {
                                if !send(&mut stream, "+").await {
                                    break 'socket;
                                }
                                if last_request.as_ref() == Some(&raw) {
                                    if let Some(frame) = &replies.pending {
                                        if !send(&mut stream, frame).await {
                                            break 'socket;
                                        }
                                    }
                                    continue;
                                }
                            }
                            let cmd = if raw.starts_with(b"X") {
                                "X"
                            } else if raw.starts_with(b"vFlashWrite:") {
                                "vFlashWrite"
                            } else if raw.is_ascii() {
                                std::str::from_utf8(&raw).unwrap_or("")
                            } else {
                                "invalid-encoding"
                            };
                            if let Ok(mut count) = packets_handled.lock() {
                                *count += 1;
                            }
                            let result = if cmd == "invalid-encoding"
                                || (ctx.awaiting_stop && cmd != "D" && !cmd.starts_with("vCont;t"))
                            {
                                // Binary vFlashWrite payloads were recognized above. A rejected
                                // Flash packet must also invalidate any earlier staged erase.
                                if raw.starts_with(b"vFlash")
                                    && (!usb.flash_regions().is_empty()
                                        || usb.cortex_flash().is_some())
                                {
                                    ctx.flash.reject();
                                    ctx.cortex_flash.reject();
                                }
                                "E01".into()
                            } else {
                                let reply = handle_gdb_command(cmd, &raw, usb, &mut ctx).await;
                                if (reply == "OK" && cmd.starts_with(['Z', 'z']))
                                    || ctx.arm_recovery_required()
                                {
                                    let points = ctx
                                        .rv_points
                                        .keys()
                                        .copied()
                                        .chain(ctx.xpi.keys())
                                        .chain(ctx.cortex.points.iter().copied())
                                        .chain(ctx.arm_points.iter().filter_map(|(key, record)| {
                                            record.confirmed.then_some(*key)
                                        }))
                                        .collect();
                                    usb.publish(points).await;
                                }
                                reply
                            };
                            if cmd == "QStartNoAckMode" && result == "OK" {
                                replies.no_ack = true;
                            }
                            close = cmd == "k" || (cmd == "D" && result == "OK");
                            if !replies.no_ack {
                                last_request = Some(raw);
                            }
                            if ctx.awaiting_stop && result.is_empty() {
                                continue;
                            }
                            result
                        }
                    };
                    if !send(&mut stream, &replies.frame(&response)).await || close {
                        break 'socket;
                    }
                }
            }
            Err(_) if ctx.awaiting_stop => {
                let result = match usb.control(6).await {
                    Ok(false) => continue,
                    Ok(true) => ctx.stop_reply(usb, 5).await,
                    Err(_) => "E01".into(),
                };
                ctx.awaiting_stop = false;
                if result == "E01" {
                    ctx.abort_xpi(usb).await;
                }
                if !send(&mut stream, &replies.frame(&result)).await {
                    break;
                }
            }
            Err(_) => continue,
        }
    }
    let clean = ctx.clean_points(usb).await;
    if ctx.fpb_owned || ctx.trace_owned || !ctx.arm_points.is_empty() {
        if let Some(arm) = usb.arm_config() {
            usb.retain_arm_recovery(ArmRecovery {
                trace_owned: ctx.trace_owned,
                fpb_owned: ctx.fpb_owned,
                arm,
                points: ctx.arm_points,
            })
            .await;
        }
    }
    clean && !ctx.flash_failed
}

#[allow(clippy::too_many_arguments)] // Named Tauri IPC fields for both architectures.
#[tauri::command]
pub async fn probex_gdb_server_start(
    flash: Option<hpm_vflash::Request>,
    point_policy: Option<PointPolicy>,
    port: u16,
    arch: Option<String>,
    memory: Option<String>,
    ap: Option<u8>,
    dwt_v2: Option<bool>,
    arm_ram: Option<Vec<(u32, u64)>>,
    arm_flash: Option<Vec<crate::arm_context::Window>>,
    arm_flash_profile: Option<cortex_vflash::Request>,
    arm_jtag: Option<bool>,
    arm_jtag_flags: Option<u16>,
    arm_swd_flags: Option<u16>,
    psoc6: Option<bool>,
    clock_hz: Option<u32>,
    app: AppHandle,
) -> Result<GdbServerStatus, String> {
    let state = app.state::<GdbServerState>();
    let mut task = state.task.lock().await;
    if state.running.load(Ordering::SeqCst) {
        return probex_gdb_server_status(state.clone(), app.state()).await;
    }
    let expected_session = app
        .state::<ProbeXUsbState>()
        .current_session()
        .await
        .ok_or("Attach a target before starting GDB")?;
    let bind_port = if port == 0 { 3333 } else { port };
    let is_arm = arch.as_deref() == Some("ARM_CORTEX_M");
    if arch.as_deref() != Some("RISCV_RV32") && !is_arm {
        return Err("GDB supports RISCV_RV32 and ARM_CORTEX_M targets".into());
    }
    if !is_arm
        && !memory
            .as_deref()
            .is_some_and(crate::probex_usb::session::known_map)
    {
        return Err("GDB requires a supported target memory map".into());
    }
    let arm = if is_arm {
        let clock_hz = clock_hz.unwrap_or(1_000_000);
        if clock_hz == 0 {
            return Err("GDB requires a nonzero SWD clock".into());
        }
        Some(ArmGdb {
            swd_flags: arm_swd_flags.unwrap_or_default(),
            jtag_flags: arm_jtag
                .unwrap_or(false)
                .then_some(arm_jtag_flags.unwrap_or_default()),
            psoc6: psoc6 == Some(true) && matches!(ap, Some(1 | 2)),
            epoch: app
                .state::<ProbeXUsbState>()
                .script_epoch(expected_session)
                .await?,
            dwt_v2: dwt_v2.unwrap_or(false),
            ap: ap.unwrap_or(0),
            clock_hz,
        })
    } else {
        None
    };
    let arm_flash = arm_flash.unwrap_or_default();
    let arm_ram = arm_ram.unwrap_or_default();
    if is_arm && flash.is_some() {
        return Err("GDB Flash requires a RISC-V target".into());
    }
    if !is_arm && arm_flash_profile.is_some() {
        return Err("Cortex-M Flash profile requires ARM_CORTEX_M".into());
    }
    if is_arm && arm_flash_profile.is_some() && point_policy.is_some() {
        return Err("Cortex-M vFlash cannot be combined with point-only mode".into());
    }
    let cortex_flash = if let (Some(req), Some(arm)) = (arm_flash_profile, arm) {
        let app = app.clone();
        let windows = arm_flash.clone();
        let config = tokio::task::spawn_blocking(move || {
            let catalog = crate::cortex_engine::target_catalog(&app, req.pack_id.as_deref())?;
            cortex_vflash::Config::resolve(req, arm, &windows, catalog)
        })
        .await
        .map_err(|err| err.to_string())??;
        Some(Arc::new(config))
    } else {
        None
    };
    let flash = flash
        .map(|request| {
            hpm_vflash::resolve(memory.as_deref().ok_or("Missing memory profile")?, request)
        })
        .transpose()?;
    let (point_options, cortex_options) = match point_policy {
        Some(mut policy) if is_arm => {
            let profile = policy.cortex.take().ok_or("Missing Cortex Flash profile")?;
            let path = points::journal_path(&app, &policy.key)?;
            if arm.is_none_or(|a| a.ap != profile.ap())
                || (profile.part >> 30 == 1 && !policy.software())
                || path
                    .with_extension("pending")
                    .try_exists()
                    .map_err(|e| e.to_string())?
                || path.try_exists().map_err(|e| e.to_string())?
                || !profile.valid()
            {
                return Err("Invalid Cortex Flash profile or pending recovery".into());
            }
            (
                None,
                Some(cortex_points::Options {
                    profile,
                    path,
                    software: policy.software(),
                }),
            )
        }
        Some(policy) if policy.cortex.is_none() => (Some(policy.resolve(&app, flash)?), None),
        Some(_) => return Err("Cortex policy on RISC-V".into()),
        None => (None, None),
    };
    let bind_addr = format!("127.0.0.1:{}", bind_port);
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|e| format!("无法监听 GDB RSP 端口 {}: {}", bind_addr, e))?;

    if let Ok(mut p) = state.port.lock() {
        *p = bind_port;
    }
    if let Ok(mut cnt) = state.packets_handled.lock() {
        *cnt = 0;
    }
    state.running.store(true, Ordering::SeqCst);
    if let Ok(mut current_arch) = state.arch.lock() {
        *current_arch = if is_arm { "ARM_CORTEX_M" } else { "RISCV_RV32" }.into();
    }

    let usb = app.state::<ProbeXUsbState>();
    let count = usb
        .gdb_threads(Some(expected_session))
        .await
        .map_or(0, |t| t.tasks.len());
    let running = Arc::clone(&state.running);
    let client_connected = Arc::clone(&state.client_connected);

    let app = app.clone();
    *task = Some(tauri::async_runtime::spawn(async move {
        while running.load(Ordering::SeqCst) {
            if app.state::<ProbeXUsbState>().current_session().await != Some(expected_session) {
                break;
            }
            match tokio::time::timeout(Duration::from_millis(200), listener.accept()).await {
                Ok(Ok((stream, _peer))) => {
                    client_connected.store(true, Ordering::SeqCst);
                    serve_gdb_client(
                        stream,
                        memory.clone(),
                        ArmRegions {
                            ram: &arm_ram,
                            flash: &arm_flash,
                        },
                        GdbFlashSettings {
                            flash,
                            cortex_flash: cortex_flash.clone(),
                            point_options: point_options.as_ref(),
                            cortex_options: cortex_options.as_ref(),
                        },
                        expected_session,
                        app.clone(),
                        arm,
                    )
                    .await;
                    client_connected.store(false, Ordering::SeqCst);
                }
                Ok(Err(_)) => break,
                Err(_) => continue,
            }
        }
        client_connected.store(false, Ordering::SeqCst);
        running.store(false, Ordering::SeqCst);
    }));
    drop(task);

    Ok(server_status(&state, count))
}

#[tauri::command]
pub async fn probex_gdb_server_stop(app: AppHandle) -> Result<GdbServerStatus, String> {
    let state = app.state::<GdbServerState>();
    let mut task = state.task.lock().await;
    state.running.store(false, Ordering::SeqCst);
    if let Some(handle) = task.take() {
        let _ = handle.await;
    }
    state.client_connected.store(false, Ordering::SeqCst);
    app.state::<ProbeXUsbState>()
        .retry_gdb_arm_recovery()
        .await?;
    drop(task);
    Ok(server_status(&state, 0))
}

#[tauri::command]
pub async fn probex_gdb_update_threads(
    session_id: u32,
    revision: u64,
    hart: u32,
    threads: Vec<Thread>,
    usb: State<'_, ProbeXUsbState>,
) -> Result<usize, String> {
    usb.update_threads(
        session_id,
        Threads {
            revision,
            hart,
            tasks: threads,
        },
    )
    .await
}

#[tauri::command]
pub async fn probex_gdb_server_status(
    state: State<'_, GdbServerState>,
    usb: State<'_, ProbeXUsbState>,
) -> Result<GdbServerStatus, String> {
    let thread_count = usb.gdb_threads(None).await.map_or(0, |t| t.tasks.len());
    Ok(server_status(&state, thread_count))
}
fn server_status(state: &GdbServerState, thread_count: usize) -> GdbServerStatus {
    let port = state.port.lock().map(|p| *p).unwrap_or(3333);
    let packets_handled = state.packets_handled.lock().map(|c| *c).unwrap_or(0);
    let arch = state
        .arch
        .lock()
        .map(|value| value.clone())
        .unwrap_or_else(|_| "RISCV_RV32".into());
    GdbServerStatus {
        running: state.running.load(Ordering::SeqCst),
        bind_addr: format!("127.0.0.1:{}", port),
        port,
        arch,
        client_connected: state.client_connected.load(Ordering::SeqCst),
        packets_handled,
        thread_count,
    }
}

#[test]
fn gdb_uses_rv32_trigger_layouts_and_napot_ranges() {
    let instruction = rv_point_args(1, 0x2c46, 2).unwrap();
    assert_eq!(
        instruction,
        [4, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0x46, 0x2c, 0, 0]
    );
    let write = rv_point_args(2, 0x21fc00, 4).unwrap();
    assert_eq!(write, [2, 1, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0xfc, 0x21, 0]);
    assert!(rv_point_args(2, 0x21fc01, 4).is_none());
    assert!(rv_point_args(1, 0x2c47, 2).is_none());
    assert!(rv_point_args(4, 0x21fc00, 0).is_none());
}

#[test]
fn target_description_matches_the_rv32_register_packet() {
    let xml = build_target_xml();
    assert!(xml.contains("<architecture>riscv:rv32</architecture>"));
    assert_eq!(xml.matches("<reg ").count(), 33);
    assert!(xml.contains("regnum=\"32\""));
}

#[test]
fn arm_target_description_matches_the_cortex_m_register_packet() {
    let xml = build_arm_target_xml();
    assert!(xml.contains("<architecture>arm</architecture>"));
    assert_eq!(xml.matches("<reg ").count(), 17);
    assert!(xml.contains("name=\"pc\" bitsize=\"32\" regnum=\"15\""));
    assert!(xml.contains("name=\"xpsr\" bitsize=\"32\" regnum=\"16\""));
}

#[cfg(test)]
mod replay;

#[tauri::command]
pub async fn probex_gdb_flash_journal(
    app: AppHandle,
    key: String,
    completed: Option<String>,
) -> Result<Option<String>, String> {
    let server = app.state::<GdbServerState>();
    let _guard = server.task.lock().await;
    if server.running.load(Ordering::SeqCst) {
        return Err("Stop GDB before recovery".into());
    }
    let path = points::journal_path(&app, &key)?;
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            if let Some(expected) = completed {
                if expected != text {
                    return Err("GDB recovery record changed".into());
                }
                std::fs::remove_file(path).map_err(|e| e.to_string())?;
                Ok(None)
            } else {
                Ok(Some(text))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
