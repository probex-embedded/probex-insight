// SPDX-License-Identifier: BSD-3-Clause
//! Session-backed host adapter for device-independent ProbeX target scripts.

use crate::session::Session;
use probex_proto::{IpcRequest, IpcResponse, ResetDelay, ResetKind, ResetRequest};
use probex_runtime::RuntimeClient;
use probex_script::lang::Host;
use probex_script::{uptime_ms, vendor_status, Script};
use std::time::{Duration, Instant};

/// Session-specific target and preflight execution operations.
pub trait ScriptSessionExt {
    fn run_pre(
        &self,
        name: &str,
        client: Option<&mut RuntimeClient>,
        id: Option<probex_proto::SessionId>,
        hart_count: usize,
        hart: u32,
        globals: &mut Option<std::collections::BTreeMap<String, i64>>,
    ) -> Result<(), String>;

    fn run(&self, name: &str, session: &mut Session) -> Result<(), String>;

    fn run_args(&self, name: &str, args: &[i64], session: &mut Session) -> Result<(), String>;
}

impl ScriptSessionExt for Script {
    fn run_pre(
        &self,
        name: &str,
        client: Option<&mut RuntimeClient>,
        id: Option<probex_proto::SessionId>,
        hart_count: usize,
        hart: u32,
        globals: &mut Option<std::collections::BTreeMap<String, i64>>,
    ) -> Result<(), String> {
        let name = if self.has(name) { name } else { "" };
        let mut host = PreHost {
            client,
            id,
            hart_count,
            hart,
            csrs: vec![],
            flash_banks: vec![],
            started: Instant::now(),
            delay_ms: 0,
            operations: 0,
        };
        let result = self.program.run_with_state(name, &[], &mut host, globals);
        for (base, size, block) in host.flash_banks {
            let state = globals.get_or_insert_default();
            state.insert(format!("__probex_bank_{base}_size"), size as i64);
            state.insert(format!("__probex_bank_{base}_block"), block as i64);
        }
        for csr in host.csrs {
            globals
                .get_or_insert_default()
                .insert(format!("__probex_csr_{csr}"), 1);
        }
        match result {
            Ok(n) if n >= 0 => Ok(()),
            Ok(n) => Err(format!("{name} returned {n}")),
            Err(e) => Err(format!("{name}: {e}")),
        }
    }

    fn run(&self, name: &str, session: &mut Session) -> Result<(), String> {
        self.run_args(name, &[], session)
    }

    fn run_args(&self, name: &str, args: &[i64], session: &mut Session) -> Result<(), String> {
        if !self.has(name) {
            return Err(format!("script has no {name}"));
        }
        let mut globals = session.script_globals.take();
        let result = self.program.run_with_state(
            name,
            args,
            &mut TargetHost {
                session,
                started: Instant::now(),
                delay_ms: 0,
                operations: 0,
                preserved: Default::default(),
                memory_allowed: !name.contains("MemAccess"),
            },
            &mut globals,
        );
        session.script_globals = globals;
        match result {
            Ok(n) if n >= 0 => Ok(()),
            Ok(n) => Err(format!("{name} returned {n}")),
            Err(e) => Err(format!("{name}: {e}")),
        }
    }
}

struct TargetHost<'a> {
    preserved: std::collections::BTreeMap<i64, (u32, Vec<u8>)>,
    memory_allowed: bool,
    session: &'a mut Session,
    started: Instant,
    delay_ms: u64,
    operations: usize,
}
impl TargetHost<'_> {
    fn ask(&mut self, request: IpcRequest) -> Result<IpcResponse, String> {
        match self.session.ask(&request).map_err(|e| e.to_string())? {
            IpcResponse::Error { error } => Err(error.to_string()),
            reply => Ok(reply),
        }
    }
}
impl TargetHost<'_> {
    fn check_budget(&mut self) -> Result<(), String> {
        self.operations += 1;
        if self.operations > 10000 || self.started.elapsed() > Duration::from_secs(15) {
            return Err("hardware operation/time budget exhausted".into());
        }
        Ok(())
    }
    fn call_inner(&mut self, name: &str, args: &[i64]) -> Result<i64, String> {
        if name == "PROBEX_Abort" {
            return Err(format!("script aborted: {}", args[0]));
        }
        self.check_budget()?;
        let id = self.session.id();
        let word = |i: usize| -> Result<u32, String> {
            let v = *args.get(i).ok_or("missing argument")?;
            // Signed 32-bit bitmasks and unsigned addresses are both accepted.
            if !(i32::MIN as i64..=u32::MAX as i64).contains(&v) {
                return Err(format!("{name}: argument outside 32 bits"));
            }
            Ok(v as u32)
        };
        if let Some(action) = setup_action(name, args)? {
            return match self.ask(IpcRequest::TargetSetup {
                session: id,
                action,
            })? {
                IpcResponse::Value { .. } => Ok(0),
                other => Err(format!("setup: {other:?}")),
            };
        }
        if name == "PROBEX_TARGET_IsHalted" {
            return match self.ask(IpcRequest::GetState { session: id })? {
                IpcResponse::State { state } => {
                    Ok((state == probex_proto::TargetState::Halted) as i64)
                }
                other => Err(format!("state: {other:?}")),
            };
        }
        if name == "PROBEX_GetTime" {
            return Ok(uptime_ms());
        }
        if name == "PROBEX_SYS_Sleep" {
            let ms = word(0)?;
            self.delay_ms += u64::from(ms);
            if ms > 5000 || self.delay_ms > 10000 {
                return Err("sleep budget exceeds 10 seconds (5 seconds per call)".into());
            }
            std::thread::sleep(Duration::from_millis(ms.into()));
            return Ok(0);
        }
        if name == "PROBEX_Hart" {
            return Ok(self.session.selected_hart().into());
        }
        if name == "PROBEX_HartCount" {
            return Ok(self.session.harts().len() as i64);
        }
        if matches!(
            name,
            "PROBEX_MEM_Preserve" | "PROBEX_MEM_Restore" | "PROBEX_MEM_Fill"
        ) {
            if !self.memory_allowed {
                return Err("MEM APIs are forbidden inside memory callbacks".into());
            }
            if name == "PROBEX_MEM_Restore" {
                let (addr, data) = self
                    .preserved
                    .remove(&args[0])
                    .ok_or("invalid memory preserve handle")?;
                return match self
                    .session
                    .ask_with_bulk(
                        &IpcRequest::WriteMemory {
                            session: id,
                            addr,
                            len: data.len() as u32,
                        },
                        &data,
                    )
                    .map_err(|e| e.to_string())?
                {
                    IpcResponse::Ok => Ok(0),
                    other => Err(format!("restore: {other:?}")),
                };
            }
            let addr = word(0)?;
            let len = word(1)?;
            if len > 65536 || (addr as u64 + len as u64) > 0x1_0000_0000 {
                return Err("memory helper range exceeds bounds".into());
            }
            if name == "PROBEX_MEM_Fill" {
                let data = vec![word(2)? as u8; len as usize];
                return match self
                    .session
                    .ask_with_bulk(
                        &IpcRequest::WriteMemory {
                            session: id,
                            addr,
                            len,
                        },
                        &data,
                    )
                    .map_err(|e| e.to_string())?
                {
                    IpcResponse::Ok => Ok(0),
                    other => Err(format!("fill: {other:?}")),
                };
            }
            let total: usize = self.preserved.values().map(|(_, d)| d.len()).sum();
            if total + len as usize > 65536 {
                return Err("preserve budget exceeds 64 KiB".into());
            }
            match self.ask(IpcRequest::ReadMemory {
                session: id,
                addr,
                len,
            })? {
                IpcResponse::Data { data } if data.len() == len as usize => {
                    let handle = self.preserved.keys().next_back().copied().unwrap_or(0) + 1;
                    self.preserved.insert(handle, (addr, data));
                    return Ok(handle);
                }
                other => return Err(format!("preserve: {other:?}")),
            }
        }
        if name.starts_with("PROBEX_MEM_") {
            if !self.memory_allowed {
                return Err("MEM APIs are forbidden inside memory callbacks".into());
            }
            let size = if name.ends_with("U8") {
                1
            } else if name.ends_with("U16") {
                2
            } else {
                4
            };
            let addr = word(0)?;
            if name.contains("Write") {
                let value = word(1)?;
                let reply = self
                    .session
                    .ask_with_bulk(
                        &IpcRequest::WriteMemory {
                            session: id,
                            addr,
                            len: size,
                        },
                        &value.to_le_bytes()[..size as usize],
                    )
                    .map_err(|e| e.to_string())?;
                return match reply {
                    IpcResponse::Ok => Ok(0),
                    other => Err(format!("{name}: {other:?}")),
                };
            }
            return match self.ask(IpcRequest::ReadMemory {
                session: id,
                addr,
                len: size,
            })? {
                IpcResponse::Data { data } if data.len() == size as usize => {
                    let mut bytes = [0; 4];
                    bytes[..data.len()].copy_from_slice(&data);
                    Ok(u32::from_le_bytes(bytes).into())
                }
                other => Err(format!("{name}: unexpected {other:?}")),
            };
        }
        if matches!(
            name,
            "PROBEX_JTAG_Transfer"
                | "PROBEX_JTAG_Write"
                | "PROBEX_JTAG_Reset"
                | "PROBEX_JTAG_WriteClocks"
        ) {
            let request = jtag_request(name, args, id)?;
            return jtag_result(name, self.ask(request)?);
        }
        if name == "PROBEX_ConfigureFlash" {
            let explicit_header = args.len() == 5;
            let option0 = word(if explicit_header { 3 } else { 2 })?;
            let option1 = word(if explicit_header { 4 } else { 3 })?;
            let config = probex_targets::xpi::XpiConfig {
                flash_base: word(0)?,
                controller_base: word(1)?,
                configuration_header: if explicit_header {
                    word(2)?
                } else if option1 == 0 {
                    0xfcf90001
                } else {
                    0xfcf90002
                },
                option0,
                option1,
            };
            let regions = self
                .session
                .boards()
                .regions(self.session.board())
                .map_err(|e| e.to_string())?;
            if !regions.iter().any(|r| {
                r.kind == crate::boards::RegionKind::Ram
                    && r.start == 0
                    && r.length >= probex_targets::xpi::loader_ram_bytes()
            }) {
                return Err("board has no declared ILM range for the unified loader".into());
            }
            let manifest = config.manifest(self.session.board())?;
            match self.ask(IpcRequest::ConfigureFlash {
                session: id,
                manifest: manifest.clone(),
            })? {
                IpcResponse::Ok => {
                    self.session
                        .script_flash_profiles
                        .insert(config.flash_base, manifest);
                    return Ok(0);
                }
                other => return Err(format!("configure flash: {other:?}")),
            }
        }
        let request = match name {
            "PROBEX_ReadRegister" | "PROBEX_WriteRegister" => {
                let regnum = word(0)?;
                let regname = self
                    .session
                    .registers()
                    .name_of(regnum)
                    .ok_or_else(|| format!("unknown register {regnum}"))?
                    .to_string();
                if name == "PROBEX_ReadRegister" {
                    IpcRequest::ReadRegister {
                        session: id,
                        name: regname,
                    }
                } else {
                    IpcRequest::WriteRegister {
                        session: id,
                        name: regname,
                        value: word(1)?,
                    }
                }
            }
            "PROBEX_DMI_Read" => IpcRequest::DmiRead {
                session: id,
                address: word(0)?,
            },
            "PROBEX_DMI_Write" | "PROBEX_RISCV_DMI_WriteReg" => IpcRequest::DmiWrite {
                session: id,
                address: word(0)?,
                value: word(1)?,
            },
            "PROBEX_SelectHart" => {
                let hart = word(0)?;
                if !self.session.harts().contains(&hart) {
                    return Err(format!("hart {hart} not declared at attach"));
                }
                match self.ask(IpcRequest::SelectHart { session: id, hart })? {
                    IpcResponse::Ok => {
                        self.session.note_selected(hart);
                        return Ok(0);
                    }
                    other => return Err(format!("SelectHart: {other:?}")),
                }
            }
            "PROBEX_TARGET_Halt" => IpcRequest::Halt { session: id },
            "PROBEX_ResetHalt" => IpcRequest::Reset {
                session: id,
                request: ResetRequest {
                    kind: ResetKind::Ndm,
                    halt: true,
                    delay: ResetDelay {
                        min_ms: 0,
                        default_ms: 50,
                        max_ms: 5000,
                    },
                    writes: vec![],
                    gpcr: None,
                },
            },
            _ => return Err(format!("unsupported API {name}")),
        };
        match self.ask(request)? {
            IpcResponse::Ok => Ok(0),
            IpcResponse::Value { value } => Ok(value.into()),
            IpcResponse::ResetOutcome { outcome } if outcome.halted => Ok(0),
            other => Err(format!("{name}: unexpected {other:?}")),
        }
    }
}
fn jtag_request(
    name: &str,
    args: &[i64],
    id: probex_proto::SessionId,
) -> Result<IpcRequest, String> {
    let (tms, tdi, bits) = match (name, args) {
        ("PROBEX_JTAG_Reset", []) => (31, 0, 6), // five TMS=1, then Idle
        ("PROBEX_JTAG_WriteClocks", [n]) => (0, 0, *n),
        (_, [tms, tdi, n]) => (*tms as u64, *tdi as u64, *n),
        _ => return Err("JTAG arguments".into()),
    };
    if !(1..=64).contains(&bits) {
        return Err("JTAG transfer requires 1..64 cycles".into());
    }
    Ok(IpcRequest::JtagTransfer {
        session: id,
        tms,
        tdi,
        bits: bits as u8,
    })
}
fn jtag_result(name: &str, reply: IpcResponse) -> Result<i64, String> {
    match reply {
        IpcResponse::Data { data } if data.len() <= 8 => {
            let mut bytes = [0; 8];
            bytes[..data.len()].copy_from_slice(&data);
            Ok(if name == "PROBEX_JTAG_Transfer" {
                u64::from_le_bytes(bytes) as i64
            } else {
                0
            })
        }
        other => Err(format!("{name}: {other:?}")),
    }
}
struct PreHost<'a> {
    client: Option<&'a mut probex_runtime::RuntimeClient>,
    id: Option<probex_proto::SessionId>,
    hart_count: usize,
    hart: u32,
    csrs: Vec<u32>,
    flash_banks: Vec<(u32, u32, u32)>,
    started: Instant,
    delay_ms: u64,
    operations: usize,
}
impl PreHost<'_> {
    fn check_budget(&mut self) -> Result<(), String> {
        self.operations += 1;
        if self.operations > 10000 || self.started.elapsed() > Duration::from_secs(15) {
            return Err("initialization budget exhausted".into());
        }
        Ok(())
    }
    fn call_inner(&mut self, name: &str, args: &[i64]) -> Result<i64, String> {
        if name == "PROBEX_Abort" {
            return Err(format!("script aborted: {}", args[0]));
        }
        self.check_budget()?;
        if let ("PROBEX_DeclareFlashBank", [base, size, block]) = (name, args) {
            if self.id.is_some()
                || !(*base >= 0
                    && *base <= u32::MAX as i64
                    && *size > 0
                    && *size <= u32::MAX as i64
                    && *block > 0
                    && *block <= *size
                    && *base + *size <= 0x1_0000_0000
                    && *base % *block == 0
                    && *size % *block == 0)
            {
                return Err("invalid flash bank declaration".into());
            }
            for (other, len, _) in &self.flash_banks {
                if *base < *other as i64 + *len as i64 && (*other as i64) < *base + *size {
                    return Err("overlapping flash banks".into());
                }
            }
            self.flash_banks
                .push((*base as u32, *size as u32, *block as u32));
            return Ok(0);
        }

        if let ("PROBEX_ExposeCSR", [csr]) = (name, args) {
            if self.id.is_some() || !(0..4096).contains(csr) {
                return Err(
                    "PROBEX_ExposeCSR requires ConfigTargetSettings and a 12-bit CSR address"
                        .into(),
                );
            }
            self.csrs.push(*csr as u32);
            return Ok(0);
        }
        if name == "PROBEX_HartCount" {
            return Ok(self.hart_count as i64);
        }
        if name == "PROBEX_Hart" {
            return Ok(self.hart.into());
        }
        if name == "PROBEX_GetTime" {
            return Ok(uptime_ms());
        }
        let id = self.id.ok_or(
            "target communication is forbidden in InitEMU/ConfigTargetSettings/global initializers",
        )?;
        if let ("PROBEX_SYS_Sleep", [ms]) = (name, args) {
            if !(0..=5000).contains(ms) {
                return Err("sleep range".into());
            }
            self.delay_ms += *ms as u64;
            if self.delay_ms > 10000 {
                return Err("sleep budget".into());
            }
            std::thread::sleep(Duration::from_millis(*ms as u64));
            return Ok(0);
        }
        if let Some(action) = setup_action(name, args)? {
            return match self
                .client
                .as_mut()
                .ok_or("no probe")?
                .request(&IpcRequest::TargetSetup {
                    session: id,
                    action,
                })
                .map_err(|e| e.to_string())?
            {
                IpcResponse::Value { .. } => Ok(0),
                other => Err(format!("setup: {other:?}")),
            };
        }
        let request = match (name, args) {
            ("PROBEX_DMI_Read", [a]) if (0..=u32::MAX as i64).contains(a) => IpcRequest::DmiRead {
                session: id,
                address: *a as u32,
            },
            ("PROBEX_DMI_Write" | "PROBEX_RISCV_DMI_WriteReg", [a, v])
                if (0..=u32::MAX as i64).contains(a)
                    && (i32::MIN as i64..=u32::MAX as i64).contains(v) =>
            {
                IpcRequest::DmiWrite {
                    session: id,
                    address: *a as u32,
                    value: *v as u32,
                }
            }
            (
                "PROBEX_JTAG_Transfer"
                | "PROBEX_JTAG_Write"
                | "PROBEX_JTAG_Reset"
                | "PROBEX_JTAG_WriteClocks",
                _,
            ) => jtag_request(name, args, id)?,
            _ => return Err(format!("{name} is not available before CPU discovery")),
        };
        let reply = self
            .client
            .as_mut()
            .ok_or("no probe")?
            .request(&request)
            .map_err(|e| e.to_string())?;
        match reply {
            IpcResponse::Ok => Ok(0),
            IpcResponse::Value { value } => Ok(value.into()),
            IpcResponse::Data { .. } => jtag_result(name, reply),
            other => Err(format!("{name}: {other:?}")),
        }
    }
}
impl Host for TargetHost<'_> {
    fn report(&mut self, message: &str, value: Option<u32>) -> Result<(), String> {
        self.check_budget()?;
        probex_script::lang::emit_report(message, value);
        Ok(())
    }
    fn call(&mut self, name: &str, args: &[i64]) -> Result<i64, String> {
        if !self.memory_allowed && name.starts_with("PROBEX_MEM_") {
            return Err("MEM APIs are forbidden inside memory callbacks".into());
        }
        let result = self.call_inner(name, args);
        vendor_status(name, result)
    }
}
impl Host for PreHost<'_> {
    fn report(&mut self, message: &str, value: Option<u32>) -> Result<(), String> {
        self.check_budget()?;
        probex_script::lang::emit_report(message, value);
        Ok(())
    }
    fn call(&mut self, name: &str, args: &[i64]) -> Result<i64, String> {
        if name.starts_with("PROBEX_MEM_")
            || (self.id.is_none()
                && (name.starts_with("PROBEX_RISCV_DMI_") || name == "PROBEX_TIF_SetSpeed"))
        {
            return Err("target communication is forbidden in this initialization phase".into());
        }
        let result = self.call_inner(name, args);
        vendor_status(name, result)
    }
}
fn setup_action(name: &str, args: &[i64]) -> Result<Option<probex_proto::TargetSetup>, String> {
    use probex_proto::TargetSetup;
    Ok(Some(match (name, args) {
        ("PROBEX_TIF_SetSpeed", [khz]) if (1..=100_000).contains(khz) => TargetSetup::JtagSpeed {
            hz: *khz as u32 * 1000,
        },
        ("PROBEX_RISCV_DMI_AutodetectDMISettings", []) => TargetSetup::DmiDiscover,
        ("PROBEX_RISCV_DMI_ClearState", [abort]) if (0..=1).contains(abort) => {
            TargetSetup::DmiClear {
                abort_pending: *abort != 0,
            }
        }
        ("PROBEX_RISCV_DMI_SetDMISettings", [abits, idle, timeout])
            if (1..=30).contains(abits)
                && (0..=255).contains(idle)
                && (1..=5000).contains(timeout) =>
        {
            TargetSetup::DmiConfigure {
                address_bits: *abits as u8,
                idle_clocks: *idle as u8,
                timeout_ms: *timeout as u32,
            }
        }
        (
            "PROBEX_TIF_SetSpeed"
            | "PROBEX_RISCV_DMI_ClearState"
            | "PROBEX_RISCV_DMI_SetDMISettings",
            _,
        ) => return Err("invalid target setup arguments".into()),
        _ => return Ok(None),
    }))
}

#[cfg(test)]
mod host_limit_tests {
    use super::*;
    fn host(operations: usize) -> PreHost<'static> {
        PreHost {
            client: None,
            id: None,
            hart_count: 1,
            hart: 0,
            csrs: vec![],
            flash_banks: vec![],
            started: Instant::now(),
            delay_ms: 0,
            operations,
        }
    }
    #[test]
    fn reports_and_bank_declarations_obey_initialization_operation_limits() {
        let mut h = host(10000);
        assert!(h
            .report("must not emit", None)
            .unwrap_err()
            .contains("budget"));
        let mut h = host(10000);
        assert!(h
            .call("PROBEX_DeclareFlashBank", &[0x80000000, 4096, 4096])
            .unwrap_err()
            .contains("budget"));
        assert!(h.flash_banks.is_empty());
    }
    #[test]
    fn report_and_normal_calls_obey_elapsed_initialization_limits() {
        let mut h = host(0);
        h.started = Instant::now() - Duration::from_secs(16);
        assert!(h.report("must not emit", None).is_err());
        assert!(h.call("PROBEX_GetTime", &[]).is_err());
    }
}
