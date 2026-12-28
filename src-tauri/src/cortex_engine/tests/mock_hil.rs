// SPDX-License-Identifier: BSD-3-Clause
//! Mock hardware-in-the-loop coverage for the Cortex engine bridge. The mock
//! answers the same ARM tunnel operations as ProbeX firmware and emulates the
//! uploaded FLM as a small state machine, so the test crosses the real bridge,
//! engine planner, pack loader and programming sequence without a probe.

use super::*;
use crate::cortex_bridge::{ArmExchange, ExchangeReply};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const TEST_TRANSPORT: PointTransport = PointTransport {
    clock_hz: 1_000_000,
    link: ArmLink::Swd,
    route: None,
};
const FLASH_START: u32 = 0x0800_0000;
const FLASH_SIZE: usize = 0x80000;
const CPUID_M4: u32 = 0x410f_c241;
const DHCSR: u32 = 0xe000_edf0;
const DFSR: u32 = 0xe000_ed30;
const CPUID: u32 = 0xe000_ed00;

fn le32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn put32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put64(out: &mut Vec<u8>, value: u64) {
    out.extend_from_slice(&value.to_le_bytes());
}

#[derive(Default)]
struct LoaderShape {
    init: u32,
    uninit: Option<u32>,
    erase: u32,
    program: u32,
    verify: Option<u32>,
    blank_check: Option<u32>,
    check_range: Option<u32>,
    erase_size: u32,
    debug_part: Option<u32>,
    erase_timeout: Option<(u32, u32)>,
    mapping_fault: Option<(u32, u32)>,
    drop_restore: bool,
}

struct MockState {
    extended_ports: Vec<u64>,
    flash: Vec<u8>,
    flash_base: u32,
    ram: HashMap<u32, u8>,
    regs: [u32; 128],
    primask: u32,
    halted: bool,
    debug_enabled: bool,
    dfsr: u32,
    code_base: Option<u32>,
    dauthstatus: u32,
    ap_idr: u32,
    select: u32,
    tar: u32,
    rdbuff: u32,
    cpuid: u32,
    csw: u32,
    csw_writes: Vec<u32>,
    reset_st: bool,
    hold_reset: bool,
    fail_dfsr: bool,
    reject_dfsr: bool,
    jtag_flags: u16,
    register_batches: Vec<usize>,
    change_flash_on_read: Option<u32>,
    reset_on_init: bool,
    protect_on_init: bool,
    exception_on_init: bool,
    lose_ram_write: Option<u32>,
    reset_after_fp_write: bool,
    sector_timeout: Option<u32>,
    fail_program: bool,
    fail_bank1: bool,
    ignore_reset: bool,
    loader: LoaderShape,
    erased: u8,
    fixed_service: bool,
    peer_running: bool,
    peer_vtor: Option<u32>,
    peer_reset_on_upload: Option<u32>,
    external: bool,
    xip_modes: Vec<u32>,
    corrupt_on_register_restore: bool,
    fail_remap: bool,
    init_calls: usize,
    erase_calls: usize,
    program_calls: usize,
}

impl Default for MockState {
    fn default() -> Self {
        Self {
            flash: vec![0xff; FLASH_SIZE],
            flash_base: FLASH_START,
            ram: HashMap::new(),
            regs: [0; 128],
            primask: 0,
            halted: false,
            debug_enabled: false,
            dfsr: 0,
            code_base: None,
            dauthstatus: 0,
            extended_ports: Vec::new(),
            ap_idr: 0x0477_0035,
            select: 0,
            tar: 0,
            rdbuff: 0,
            cpuid: CPUID_M4,
            csw: 0x6300_0052,
            csw_writes: Vec::new(),
            reset_st: false,
            hold_reset: false,
            fail_dfsr: false,
            reject_dfsr: false,
            jtag_flags: 0x3ef5,
            register_batches: Vec::new(),
            change_flash_on_read: None,
            reset_on_init: false,
            protect_on_init: false,
            exception_on_init: false,
            lose_ram_write: None,
            reset_after_fp_write: false,
            sector_timeout: None,
            fail_program: false,
            fail_bank1: false,
            ignore_reset: false,
            loader: LoaderShape::default(),
            erased: 255,
            fixed_service: false,
            peer_running: false,
            peer_vtor: None,
            peer_reset_on_upload: None,
            external: false,
            xip_modes: Vec::new(),
            corrupt_on_register_restore: false,
            fail_remap: false,
            init_calls: 0,
            erase_calls: 0,
            program_calls: 0,
        }
    }
}

impl MockState {
    fn new(loader: &probex_cortex::flm::Loader) -> Self {
        Self {
            flash: vec![0xff; FLASH_SIZE],
            flash_base: FLASH_START,
            ram: HashMap::new(),
            regs: [0; 128],
            primask: 0,
            halted: false,
            debug_enabled: false,
            dfsr: 0,
            code_base: None,
            dauthstatus: 0,
            extended_ports: Vec::new(),
            ap_idr: 0x0477_0035,
            select: 0,
            tar: 0,
            rdbuff: 0,
            cpuid: CPUID_M4,
            csw: 0x6300_0052,
            csw_writes: Vec::new(),
            reset_st: false,
            hold_reset: false,
            fail_dfsr: false,
            reject_dfsr: false,
            jtag_flags: 0x3ef5,
            register_batches: Vec::new(),
            change_flash_on_read: None,
            reset_on_init: false,
            protect_on_init: false,
            exception_on_init: false,
            lose_ram_write: None,
            reset_after_fp_write: false,
            sector_timeout: None,
            fail_program: false,
            fail_bank1: false,
            ignore_reset: false,
            loader: LoaderShape {
                init: loader.init,
                uninit: loader.uninit,
                erase: loader.erase_sector,
                program: loader.program_page,
                verify: loader.verify,
                blank_check: loader.blank_check,
                check_range: loader.check_range,
                erase_size: 2048,
                debug_part: None,
                erase_timeout: None,
                mapping_fault: None,
                drop_restore: false,
            },
            erased: 255,
            fixed_service: false,
            peer_running: false,
            peer_vtor: None,
            peer_reset_on_upload: None,
            external: false,
            xip_modes: Vec::new(),
            corrupt_on_register_restore: false,
            fail_remap: false,
            init_calls: 0,
            erase_calls: 0,
            program_calls: 0,
        }
    }

    fn read_ram(&self, address: u32, length: usize) -> Vec<u8> {
        (0..length)
            .map(|offset| {
                self.ram
                    .get(&address.wrapping_add(offset as u32))
                    .copied()
                    .unwrap_or(0)
            })
            .collect()
    }

    fn write_ram(&mut self, address: u32, data: &[u8]) {
        for (offset, byte) in data.iter().enumerate() {
            self.ram.insert(address.wrapping_add(offset as u32), *byte);
        }
    }

    fn read_memory(&mut self, address: u32, length: usize) -> Vec<u8> {
        if (DHCSR..DHCSR + 4).contains(&address) && length == 4 {
            let mut dhcsr = 0u32;
            if self.debug_enabled {
                dhcsr |= 1;
            }
            if self.halted {
                dhcsr |= (1 << 17) | (1 << 16) | 2;
            }
            if self.reset_st {
                dhcsr |= 1 << 25;
                self.reset_st = self.hold_reset;
            }
            return dhcsr.to_le_bytes().to_vec();
        }
        if address == DFSR && length == 4 {
            return self.dfsr.to_le_bytes().to_vec();
        }
        if address == CPUID && length == 4 {
            return self.cpuid.to_le_bytes().to_vec();
        }
        if address == 0xe000_efb8 && length == 4 {
            return self.dauthstatus.to_le_bytes().to_vec();
        }
        if let Some(offset) = address.checked_sub(self.flash_base) {
            if offset as usize + length <= self.flash.len() {
                if self.external {
                    assert!(
                        !matches!(self.xip_modes.last(), Some(1 | 2)),
                        "read while XIP disabled"
                    );
                    if self.fail_remap
                        && self.program_calls > 0
                        && self.xip_modes.last() == Some(&0)
                    {
                        return vec![0; length];
                    }
                }
                let bytes = self.flash[offset as usize..offset as usize + length].to_vec();
                if self.change_flash_on_read == Some(address) {
                    self.flash[offset as usize] ^= 1;
                    self.change_flash_on_read = None;
                }
                return bytes;
            }
        }
        self.read_ram(address, length)
    }

    fn write_memory(&mut self, address: u32, data: &[u8]) {
        if self.lose_ram_write == Some(address) {
            self.lose_ram_write = None;
            return;
        }
        if address == DFSR && data.len() == 4 {
            self.dfsr &= !le32(data, 0);
            return;
        }
        if address == DHCSR && data.len() == 4 {
            let value = le32(data, 0);
            if value & 1 != 0 {
                self.debug_enabled = true;
            }
            if value & 2 != 0 {
                self.halted = true;
            } else if value & 4 != 0 && self.halted {
                self.regs[15] += 2;
                self.dfsr = 1;
            } else if self.debug_enabled {
                self.run_loader();
            }
            return;
        }
        if address == 0xe000_ed0c && data.len() == 4 {
            if le32(data, 0) & 4 != 0 && !self.ignore_reset {
                self.reset_st = true;
            }
            return;
        }
        if address == 0xe000_2000 && data.len() == 4 {
            // FP_CTRL.ENABLE/KEY are writable; NUM_CODE/NUM_LIT are read-only.
            let mut next = self.read_ram(0xe000_2000, 4);
            next[0] = (next[0] & !3) | (le32(data, 0) as u8 & 3);
            self.write_ram(0xe000_2000, &next);
            return;
        }
        if address >= self.flash_base
            && address.wrapping_add(data.len() as u32) <= self.flash_base + self.flash.len() as u32
        {
            let offset = (address - self.flash_base) as usize;
            self.flash[offset..offset + data.len()].copy_from_slice(data);
            return;
        }
        self.write_ram(address, data);
    }

    fn run_loader(&mut self) {
        let pc = self.regs[15] & !1;
        let entries = [
            self.loader.init,
            self.loader.erase,
            self.loader.program,
            self.loader.uninit.unwrap_or(u32::MAX),
            self.loader.verify.unwrap_or(u32::MAX),
            self.loader.blank_check.unwrap_or(u32::MAX),
            self.loader.check_range.unwrap_or(u32::MAX),
        ];
        let found = entries.iter().find_map(|&entry| {
            let base = pc.checked_sub(entry)?;
            let preamble = self.read_ram(base.wrapping_sub(4), 2);
            (preamble.as_slice() == [0x00, 0xbe]).then_some((base, entry))
        });
        let Some((base, entry)) = found else {
            self.halted = true;
            return;
        };
        self.code_base = Some(base);
        let mut result = 0u32;
        if entry == self.loader.init {
            self.init_calls += 1;
            self.xip_modes.push(self.regs[2]);
            if self.exception_on_init {
                self.regs[16] |= 3;
                self.write_ram(0xe000ed04, &3u32.to_le_bytes());
            }
            if self.protect_on_init {
                self.write_ram(0x40022020, &0u32.to_le_bytes());
            }
            if self.reset_on_init {
                self.reset_st = true;
            }
            self.dfsr = 2;
        } else if entry == self.loader.erase {
            self.erase_calls += 1;
            let address = self.regs[0];
            let page = if let Some(part) = self.loader.debug_part {
                crate::cortex_flash::sector_at(part, address)
            } else if self.flash.len() > FLASH_SIZE && address >= self.flash_base + 0x80000 {
                4096
            } else {
                self.loader.erase_size.max(1)
            };
            let start = address & !(page - 1);
            if let Some((_, command)) = self.loader.erase_timeout.filter(|(addr, _)| *addr == start)
            {
                result = 2;
                self.write_ram(0x40023c10, &command.to_le_bytes());
                if let Some((addr, value)) = self.loader.mapping_fault {
                    self.write_ram(addr, &value.to_le_bytes());
                }
            } else if start >= self.flash_base
                && (start - self.flash_base) as usize + page as usize <= self.flash.len()
            {
                let offset = (start - self.flash_base) as usize;
                self.flash[offset..offset + page as usize].fill(self.erased);
            } else {
                result = 1;
            }
            self.dfsr = 2;
        } else if entry == self.loader.program {
            self.program_calls += 1;
            if let Some(status) = self.sector_timeout {
                result = 2;
                self.write_ram(0x40023c10, &1u32.to_le_bytes());
                self.write_ram(0x40023c0c, &status.to_le_bytes());
            } else if self.fail_program
                || (self.fail_bank1 && self.regs[0] >= self.flash_base + 0x80000)
            {
                result = 4;
                if self.cpuid == 0x410cd200 {
                    result = 2;
                    self.write_ram(0x40022000, &1u32.to_le_bytes());
                    self.write_ram(0x40022010, &1u32.to_le_bytes());
                }
            }
            let address = self.regs[0];
            let length = self.regs[1] as usize;
            let buffer = self.regs[2];
            let data = self.read_ram(buffer, length);
            if address >= self.flash_base
                && (address - self.flash_base) as usize + length <= self.flash.len()
            {
                let offset = (address - self.flash_base) as usize;
                self.flash[offset..offset + length].copy_from_slice(&data);
            } else {
                result = 1;
            }
            self.dfsr = 2;
        } else if Some(entry) == self.loader.uninit {
            self.xip_modes.push(0);
            self.dfsr = 2;
        } else if Some(entry) == self.loader.verify
            || Some(entry) == self.loader.blank_check
            || Some(entry) == self.loader.check_range
        {
            self.dfsr = 2;
        } else {
            result = 0xdead_0000 | entry;
            self.dfsr = 2;
        }
        self.regs[0] = result;
        self.regs[15] = base.wrapping_sub(4);
        self.halted = true;
    }

    fn core_registers(&mut self, ops: &[(bool, u8, u32)]) -> Vec<(u8, u32)> {
        ops.iter()
            .map(|(write, selector, value)| {
                if *write {
                    self.set_core_register(*selector, *value);
                    (0, 0)
                } else {
                    (0, self.get_core_register(*selector))
                }
            })
            .collect()
    }

    fn set_core_register(&mut self, selector: u8, value: u32) {
        if self.loader.drop_restore && selector == 7 && self.program_calls > 0 {
            self.regs[7] = value ^ 1;
            return;
        }
        if selector == 7 && self.corrupt_on_register_restore && self.program_calls > 0 {
            self.flash[4] ^= 1;
        }
        if selector == 0x21 && self.loader.erase_timeout.is_none() {
            if let Some((addr, value)) = self.loader.mapping_fault {
                self.write_ram(addr, &value.to_le_bytes());
            }
        }
        if self.reset_after_fp_write && selector == 0x21 {
            self.reset_st = true;
        }
        if selector == 20 {
            self.primask = value;
        } else if (selector as usize) < self.regs.len() {
            self.regs[selector as usize] = if selector == 15 { value & !1 } else { value };
        }
    }

    fn get_core_register(&self, selector: u8) -> u32 {
        if selector == 20 {
            self.primask
        } else {
            self.regs.get(selector as usize).copied().unwrap_or(0)
        }
    }
}

struct MockFirmware {
    state: Arc<Mutex<MockState>>,
}

impl ArmExchange for MockFirmware {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        _timeout_ms: u64,
    ) -> Result<ExchangeReply, String> {
        let mut state = self.state.lock().unwrap();
        if tunnel == 0x00 && opcode == 0x23 {
            return Ok(ExchangeReply {
                status: 0,
                body: vec![],
            });
        }
        if tunnel != 0x03 {
            return Ok(ExchangeReply {
                status: 1,
                body: vec![],
            });
        }
        let mut out = Vec::new();
        let mut status = 0u8;
        match opcode {
            0x01 => {
                state.halted = false;
                state.debug_enabled = false;
                out.extend_from_slice(&[1, 0, 0, 0]);
                put32(&mut out, 0x2ba0_1477);
            }
            0x02 => {
                let flags = body[4];
                let read = flags & 2 != 0;
                let offset = flags & 0x0c;
                let value = if body.len() >= 12 { le32(body, 8) } else { 0 };
                if read {
                    // DFP setup uses posted AP reads followed by DP RDBUFF.
                    let data = if flags & 1 != 0 {
                        let previous = state.rdbuff;
                        let tar = state.tar;
                        state.rdbuff = match (state.select & 0xf0) | u32::from(offset) {
                            0xf8 => 0xe00f_e003,
                            0xfc => state.ap_idr,
                            0 => state.csw,
                            12 => le32(&state.read_memory(tar, 4), 0),
                            _ => 0,
                        };
                        previous
                    } else {
                        match offset {
                            0 => 0x2ba0_1477,
                            4 => 0xf000_0000,
                            12 => state.rdbuff,
                            _ => 0,
                        }
                    };
                    out.extend_from_slice(&[1, 0, 0, 0]);
                    put32(&mut out, data);
                } else {
                    match (flags & 1, offset) {
                        (0, 8) => state.select = value,
                        (1, 0) => {
                            state.csw = value;
                            state.csw_writes.push(value);
                        }
                        (1, 4) => state.tar = value,
                        (1, 12) => {
                            let address = state.tar;
                            state.write_memory(address, &value.to_le_bytes());
                        }
                        _ => {}
                    }
                    out.push(1);
                }
            }
            0x03 => {
                let address = le32(body, 4);
                let words = u16::from_le_bytes(body[8..10].try_into().unwrap()) as usize;
                out = match (state.fixed_service, body[10], address) {
                    (true, 1, CPUID) => 0x410cc601u32.to_le_bytes().to_vec(),
                    (true, 2, CPUID) => CPUID_M4.to_le_bytes().to_vec(),
                    (true, 2, DHCSR)
                        if state
                            .peer_reset_on_upload
                            .is_some_and(|a| state.read_ram(a, 2) == [0, 0xbe]) =>
                    {
                        state.peer_reset_on_upload = None;
                        0x02030001u32.to_le_bytes().to_vec()
                    }
                    (true, 2, DHCSR) if state.peer_running => 0x10001u32.to_le_bytes().to_vec(),
                    (true, 2, 0xe000ed08) if state.peer_vtor.is_some() => {
                        state.peer_vtor.unwrap().to_le_bytes().to_vec()
                    }
                    _ => state.read_memory(address, words * 4),
                };
            }
            0x04 => {
                let address = le32(body, 4);
                let len = u16::from_le_bytes(body[8..10].try_into().unwrap()) as usize * 4;
                if address == DFSR && state.fail_dfsr {
                    return Err("DFSR unavailable".into());
                }
                if address == DFSR && state.reject_dfsr {
                    return Ok(ExchangeReply {
                        status: probex_core::FirmwareStatus::IoFault as u8,
                        body: vec![],
                    });
                }
                state.write_memory(address, &body[12..12 + len]);
            }
            0x05 => out.push(u8::from(body[0] == 1)),
            0x06 => put32(&mut out, 0x2ba0_1477),
            0x09 => {
                if state.fixed_service {
                    assert_eq!(body[4], 1, "ROM service must run on its owner");
                }
                let count = body[5] as usize;
                let mut ops = Vec::with_capacity(count);
                for index in 0..count {
                    let at = 6 + index * 6;
                    ops.push((body[at] != 0, body[at + 1], le32(body, at + 2)));
                }
                state.register_batches.push(count);
                let values = state.core_registers(&ops);
                out.push(values.len() as u8);
                for (item_status, value) in values {
                    out.push(item_status);
                    put32(&mut out, value);
                }
            }
            0x0a => {
                out.extend_from_slice(&[1, 16, 0, 0]);
                out.extend_from_slice(&0x3bdbu16.to_le_bytes());
                out.extend_from_slice(&state.jtag_flags.to_le_bytes());
                put32(&mut out, 20_000);
            }
            0x0b => {
                let count = u16::from_le_bytes(body[6..8].try_into().unwrap()) as usize;
                let mut at = 8;
                let mut items = Vec::with_capacity(count);
                for _ in 0..count {
                    let kind = body[at] & 0x7f;
                    let length = body[at + 1] as usize;
                    let record = &body[at + 2..at + 2 + length];
                    at += 2 + length;
                    match kind {
                        8 => {
                            let address = u64::from_le_bytes(record[4..12].try_into().unwrap());
                            let value = match (address & 0xfff, record[0]) {
                                (0xdfc, 1) => state.ap_idr,
                                (0xd00, 1) => state.csw,
                                (0xd00, 0) => {
                                    let value = le32(record, 12);
                                    state.csw = value;
                                    state.csw_writes.push(value);
                                    0
                                }
                                _ => panic!("unexpected APv2 register {record:?}"),
                            };
                            items.push((u64::from(value), 0));
                        }
                        9 => {
                            assert_eq!(&record[..2], &[6, 32]);
                            state
                                .extended_ports
                                .push(u64::from_le_bytes(record[4..12].try_into().unwrap()));
                            let addr = le32(record, 12);
                            let value = if record[2] == 1 {
                                le32(&state.read_memory(addr, 4), 0)
                            } else {
                                state.write_memory(addr, &record[20..24]);
                                0
                            };
                            items.push((u64::from(value), 0));
                        }
                        6 => {
                            let flags = record[0];
                            let ap = record[1];
                            let offset = record[2];
                            let read = flags & 2 != 0;
                            let value = u32::from_le_bytes(record[4..8].try_into().unwrap());
                            let observed = match (ap, offset, read) {
                                (0 | 1, 0xfc, _) => state.ap_idr,
                                (0, 0xf8, true) => 0xe00f_e003,
                                (0 | 1, 0, true) => {
                                    state.select = u32::from(ap) << 24;
                                    state.csw
                                }
                                (0 | 1, 0, false) => {
                                    state.csw = value;
                                    state.csw_writes.push(value);
                                    0
                                }
                                _ => {
                                    status = 1;
                                    0
                                }
                            };
                            items.push((observed as u64, 0u8));
                        }
                        _ => {
                            status = 1;
                            items.push((0, 1));
                        }
                    }
                }
                out.extend_from_slice(&(items.len() as u16).to_le_bytes());
                out.extend_from_slice(&0xffffu16.to_le_bytes());
                out.extend_from_slice(&[0, 0, 0, 0]);
                for (value, item_status) in items {
                    out.extend_from_slice(&[0, item_status, 0, 0]);
                    put64(&mut out, value);
                }
            }
            0x0d => {
                if body.is_empty() {
                    out.extend_from_slice(&[0x0f, 0x0f, 0x07, 0x0f]);
                    put32(&mut out, 20_000);
                } else {
                    out.push(0);
                }
            }
            _ => status = 1,
        }
        Ok(ExchangeReply { status, body: out })
    }
}

fn secure_mock(loader: &probex_cortex::flm::Loader) -> MockState {
    let mut state = MockState::new(loader);
    state.cpuid = 0x410f_d210;
    state.write_ram(0xe000_ed44, &0x210u32.to_le_bytes());
    state
}

#[test]
fn mock_hil_imports_a_pack_and_programs_its_flash_through_the_engine() {
    let dir = std::env::temp_dir().join(format!(
        "probex-mock-hil-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    let record = install_pack_into(
        &dir,
        "mock.pack".into(),
        pack_fixture::mock_pack_for("MOCKM33", "Cortex-M33"),
    )
    .unwrap();
    let pack_path = dir.join(format!("{}.pack", record.id));
    let profile = Profile::load("MOCKM33", Some("Example"), None, Some(&pack_path)).unwrap();
    assert_eq!(profile.device().core, "Cortex-M33");
    let mut settings = profile
        .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
        .unwrap();
    let method = profile
        .flash_method(&mut settings, Some(FLASH_START))
        .unwrap();
    let FlashMethod::Flm(loader, mut bank) = method else {
        panic!("mock pack should select the FLM method");
    };
    let image: Vec<u8> = (0..700u32).map(|index| (index * 7 + 3) as u8).collect();
    let segments = vec![Segment {
        region: Range::new(FLASH_START, image.len() as u32).unwrap(),
        bytes: image.clone(),
    }];
    bank.ownership = probex_cortex::FlashOwnership::Secure;
    settings.security_state = Some(CortexSecurityState::Secure);
    let state = Arc::new(Mutex::new(secure_mock(&loader)));
    {
        let mut mock = state.lock().unwrap();
        mock.dauthstatus = (1 << 4) | (1 << 5);
        mock.regs[0x1C] = 0x2000_0100;
        mock.regs[0x1D] = 0x2000_0200;
        mock.regs[0x1E] = 0x2000_0300;
        mock.regs[0x1F] = 0x2000_0400;
    }
    let bridge = CortexWireBridge::new(MockFirmware {
        state: state.clone(),
    });

    program(
        Box::new(bridge),
        &loader,
        &bank,
        &segments,
        settings,
        |_| {},
    )
    .unwrap();

    let state = state.lock().unwrap();
    assert!(state.init_calls >= 1);
    assert!(state.erase_calls >= 1);
    assert!(state.program_calls >= 1);
    assert_eq!(&state.flash[..image.len()], image.as_slice());
    assert!(state.flash[image.len()..2048]
        .iter()
        .all(|byte| *byte == 0xff));
    assert_eq!(state.csw, 0x6300_0052, "original AP CSW must be restored");
    assert_eq!(state.regs[0x1C], 0x2000_0100, "MSPLIM_S must be restored");
    assert_eq!(state.regs[0x1D], 0x2000_0200, "PSPLIM_S must be restored");
    assert_eq!(state.regs[0x1E], 0x2000_0300, "MSPLIM_NS must be restored");
    assert_eq!(state.regs[0x1F], 0x2000_0400, "PSPLIM_NS must be restored");
    assert!(
        state.csw_writes.contains(&0x2300_0052),
        "secure view must clear CSW.HNONSEC: {:?}",
        state.csw_writes
    );
    drop(state);

    for (security, status, reason) in [
        (CortexSecurityState::Secure, 0x03, "not implemented"),
        (CortexSecurityState::Secure, 0x13, "reserved encoding"),
        (
            CortexSecurityState::Secure,
            0x23,
            "Secure invasive debug is disabled",
        ),
        (CortexSecurityState::NonSecure, 0x30, "reserved encoding"),
        (CortexSecurityState::NonSecure, 0x31, "reserved encoding"),
        (
            CortexSecurityState::NonSecure,
            0x32,
            "Non-secure invasive debug is disabled",
        ),
    ] {
        let mut denied = profile
            .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        let _ = profile
            .flash_method(&mut denied, Some(FLASH_START))
            .unwrap();
        denied.security_state = Some(security);
        bank.ownership = match security {
            CortexSecurityState::Secure => probex_cortex::FlashOwnership::Secure,
            CortexSecurityState::NonSecure => probex_cortex::FlashOwnership::NonSecure,
            _ => unreachable!(),
        };
        let denied_state = Arc::new(Mutex::new(secure_mock(&loader)));
        denied_state.lock().unwrap().dauthstatus = status;
        let error = program(
            Box::new(CortexWireBridge::new(MockFirmware {
                state: denied_state.clone(),
            })),
            &loader,
            &bank,
            &segments,
            denied,
            |_| {},
        )
        .unwrap_err();
        assert!(error.contains(reason), "{error}");
        assert_eq!(denied_state.lock().unwrap().erase_calls, 0);
    }

    let mut nonsecure = profile
        .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
        .unwrap();
    let _ = profile
        .flash_method(&mut nonsecure, Some(FLASH_START))
        .unwrap();
    nonsecure.security_state = Some(CortexSecurityState::NonSecure);
    bank.ownership = probex_cortex::FlashOwnership::NonSecure;
    let nonsecure_state = Arc::new(Mutex::new(secure_mock(&loader)));
    nonsecure_state.lock().unwrap().dauthstatus = 3;
    nonsecure_state.lock().unwrap().csw = 0x2300_0052;
    program(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: nonsecure_state.clone(),
        })),
        &loader,
        &bank,
        &segments,
        nonsecure,
        |_| {},
    )
    .unwrap();
    let nonsecure_state = nonsecure_state.lock().unwrap();
    assert!(nonsecure_state.erase_calls > 0);
    assert_eq!(nonsecure_state.csw, 0x2300_0052);
    assert!(
        nonsecure_state.csw_writes.contains(&0x6300_0052),
        "non-secure view must set CSW.HNONSEC: {:?}",
        nonsecure_state.csw_writes
    );
    drop(nonsecure_state);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mock_hil_runs_dfp_dynamic_sequence_with_selected_algorithm() {
    let dir = std::env::temp_dir().join(format!(
        "probex-mock-dfp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    let record = install_pack_into(
        &dir,
        "sequence.pack".into(),
        pack_fixture::mock_dfp_sequence_pack_bytes(),
    )
    .unwrap();
    let pack_path = dir.join(format!("{}.pack", record.id));
    let profile = Profile::load("MOCKSEQUENCE", Some("Example"), None, Some(&pack_path)).unwrap();
    let catalog = Catalog::open(&pack_path).unwrap();
    let loader = catalog.loader(&profile.device().banks[0]).unwrap();
    let mut settings = profile
        .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
        .unwrap();
    settings.security_state = Some(CortexSecurityState::Secure);
    let method = profile
        .flash_method(&mut settings, Some(FLASH_START))
        .unwrap();
    let FlashMethod::Sequence(flash) = method else {
        panic!("expected a DFP sequence method");
    };
    assert_eq!(flash.name, "Secure Flash");
    assert_eq!(flash.ownership, probex_cortex::FlashOwnership::Secure);
    let image: Vec<u8> = (0..700u32).map(|index| (index * 5 + 1) as u8).collect();
    let segments = vec![Segment {
        region: Range::new(FLASH_START, image.len() as u32).unwrap(),
        bytes: image.clone(),
    }];
    let state = Arc::new(Mutex::new(MockState::new(&loader)));
    {
        let mut state = state.lock().unwrap();
        state.dauthstatus = (1 << 4) | (1 << 5);
        state.cpuid = 0x410f_d210;
        state.write_ram(0xe000_ed44, &0x210u32.to_le_bytes());
        state.regs[0x21] = 0x2000_0000;
        state.regs[0x40] = 0x3f80_0000;
    }
    program_sequence(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        &flash,
        &segments,
        settings,
        |_| {},
    )
    .unwrap();
    let state = state.lock().unwrap();
    assert_eq!(&state.flash[..image.len()], image.as_slice());
    assert_eq!(state.csw, 0x6300_0052, "AP CSW must be restored");
    assert!(state.csw_writes.contains(&0x2300_0052));
    assert_eq!(state.regs[0x21], 0x2000_0000, "FPSCR must be restored");
    assert_eq!(state.regs[0x40], 0x3f80_0000, "S0 must be restored");
    drop(state);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mock_hil_cancel_after_erase_aborts_programming_and_restores_state() {
    let dir = std::env::temp_dir().join(format!(
        "probex-mock-cancel-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    let record =
        install_pack_into(&dir, "mock.pack".into(), pack_fixture::mock_pack_bytes()).unwrap();
    let pack_path = dir.join(format!("{}.pack", record.id));
    let profile = Profile::load("MOCKM4", Some("Example"), None, Some(&pack_path)).unwrap();
    let mut settings = profile
        .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
        .unwrap();
    let method = profile
        .flash_method(&mut settings, Some(FLASH_START))
        .unwrap();
    let FlashMethod::Flm(loader, bank) = method else {
        panic!("mock pack should select the FLM method");
    };
    let image = vec![0x5a; 700];
    let segments = vec![Segment {
        region: Range::new(FLASH_START, image.len() as u32).unwrap(),
        bytes: image.clone(),
    }];
    let state = Arc::new(Mutex::new(MockState::new(&loader)));
    state.lock().unwrap().dauthstatus = 0;
    let check_state = state.clone();
    let error = program_with_cancel(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        &loader,
        &bank,
        &segments,
        settings,
        |_| {},
        move || {
            if check_state.lock().unwrap().erase_calls > 0 {
                Err("Programming cancelled by user".into())
            } else {
                Ok(())
            }
        },
    )
    .unwrap_err();
    assert!(error.contains("cancelled"), "{error}");
    let state = state.lock().unwrap();
    assert!(state.erase_calls >= 1);
    assert_eq!(
        state.program_calls, 0,
        "cancelled run must not program Flash"
    );
    assert!(state.flash.iter().all(|byte| *byte == 0xff));
    assert_eq!(
        state.csw, 0x6300_0052,
        "AP CSW must be restored after cancel"
    );
    drop(state);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mock_hil_accepts_m42_and_star_cpuid_identities() {
    let dir = std::env::temp_dir().join(format!(
        "probex-mock-star-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    let record =
        install_pack_into(&dir, "mock.pack".into(), pack_fixture::mock_pack_bytes()).unwrap();
    let pack_path = dir.join(format!("{}.pack", record.id));
    let profile = Profile::load("MOCKM4", Some("Example"), None, Some(&pack_path)).unwrap();
    for (core, cpuid) in [("CORTEX-M42", 0x630f_d250u32), ("STAR-MC2", 0x630f_d240u32)] {
        let mut settings = profile
            .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        settings.core = core.into();
        settings.security_state = Some(CortexSecurityState::Disabled);
        let method = profile
            .flash_method(&mut settings, Some(FLASH_START))
            .unwrap();
        let FlashMethod::Flm(loader, bank) = method else {
            panic!("mock pack should select the FLM method");
        };
        let image = vec![0x3c; 700];
        let segments = vec![Segment {
            region: Range::new(FLASH_START, image.len() as u32).unwrap(),
            bytes: image.clone(),
        }];
        let state = Arc::new(Mutex::new(MockState::new(&loader)));
        state.lock().unwrap().cpuid = cpuid;
        state
            .lock()
            .unwrap()
            .write_ram(0xe000_ed44, &0x200u32.to_le_bytes());
        program(
            Box::new(CortexWireBridge::new(MockFirmware {
                state: state.clone(),
            })),
            &loader,
            &bank,
            &segments,
            settings,
            |_| {},
        )
        .unwrap_or_else(|error| panic!("{core} programming failed: {error}"));
        assert_eq!(
            &state.lock().unwrap().flash[..image.len()],
            image.as_slice()
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mock_hil_reset_halt_requires_reset_evidence_and_restores_demcr() {
    let bind_state = || {
        let state = Arc::new(Mutex::new(MockState::default()));
        state.lock().unwrap().regs[15] = 0x0800_0101;
        state
    };
    let state = bind_state();
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        0,
        None,
    );
    let pc = arm_reset_halt(&mut arm, std::time::Duration::from_millis(50)).unwrap();
    assert_eq!(pc, 0x0800_0100);
    {
        let state = state.lock().unwrap();
        assert!(!state.reset_st);
        assert!(state.halted);
        assert_eq!(state.read_ram(0xe000_edfc, 4), vec![0, 0, 0, 0]);
    }
    drop(arm);

    let state = bind_state();
    state.lock().unwrap().reject_dfsr = true;
    state
        .lock()
        .unwrap()
        .write_ram(0xe000_edfc, &0x1000000u32.to_le_bytes());
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        0,
        None,
    );
    assert!(arm_reset_halt(&mut arm, std::time::Duration::from_millis(5)).is_err());
    assert_eq!(
        state.lock().unwrap().read_ram(0xe000_edfc, 4),
        0x1000000u32.to_le_bytes()
    );
    drop(arm);

    let state = bind_state();
    // A stale bit from a previous reset cannot acknowledge an ignored write.
    state.lock().unwrap().reset_st = true;
    state.lock().unwrap().ignore_reset = true;
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        0,
        None,
    );
    let error = arm_reset_halt(&mut arm, std::time::Duration::from_millis(20)).unwrap_err();
    assert!(error.contains("reset did not complete"), "{error}");
    let state = state.lock().unwrap();
    assert!(!state.reset_st);
    assert_eq!(
        state.read_ram(0xe000_edfc, 4),
        vec![0, 0, 0, 0],
        "DEMCR must be restored"
    );
}

#[test]
fn mock_hil_arm_breakpoints_fall_back_to_bkpt_and_restore_original_bytes() {
    let state = Arc::new(Mutex::new(MockState::default()));
    state.lock().unwrap().write_ram(0x2000_0100, &[0x34, 0x12]);
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        0,
        None,
    );
    // A Flash alias in the SRAM address block must never be patched.
    assert!(arm_breakpoint_install(&mut arm, 9, 0, 7, 0x2000_0100, TEST_TRANSPORT, false).is_err());
    assert_eq!(
        state.lock().unwrap().read_ram(0x2000_0100, 2),
        vec![0x34, 0x12]
    );
    // I-cache or D-cache enabled: readback is not an instruction-fetch receipt.
    for bit in [16, 17] {
        state
            .lock()
            .unwrap()
            .write_ram(0xe000_ed14, &(1u32 << bit).to_le_bytes());
        assert!(
            arm_breakpoint_install(&mut arm, 9, 0, 7, 0x2000_0100, TEST_TRANSPORT, true)
                .unwrap_err()
                .contains("disabled Cortex-M caches")
        );
        assert!(arm_points(9).is_empty());
        assert_eq!(
            state.lock().unwrap().read_ram(0x2000_0100, 2),
            vec![0x34, 0x12]
        );
    }
    state
        .lock()
        .unwrap()
        .write_ram(0xe000_ed14, &0u32.to_le_bytes());
    let installed =
        arm_breakpoint_install(&mut arm, 9, 0, 7, 0x2000_0100, TEST_TRANSPORT, true).unwrap();
    assert_eq!(installed["software"], true);
    assert_eq!(
        state.lock().unwrap().read_ram(0x2000_0100, 2),
        vec![0x00, 0xbe]
    );
    {
        let mut state = state.lock().unwrap();
        state.regs[15] = 0x2000_0100;
        state.halted = true;
    }
    assert_eq!(step_over_breakpoint(&mut arm, 9, 0, true).unwrap(), Some(1));
    assert_eq!(state.lock().unwrap().regs[15], 0x2000_0102);
    assert_eq!(
        state.lock().unwrap().read_ram(0x2000_0100, 2),
        vec![0, 0xbe]
    );
    state.lock().unwrap().write_ram(0x2000_0100, &[0x55, 0xaa]);
    arm_breakpoint_install(&mut arm, 9, 0, 12, 0x2000_0102, TEST_TRANSPORT, true).unwrap();
    assert!(arm_breakpoints_clear(&mut arm, 9, 0).is_err());
    assert_eq!(arm_points(9).len(), 1);
    assert_eq!(
        state.lock().unwrap().read_ram(0x2000_0100, 4),
        vec![0x55, 0xaa, 0, 0]
    );
    state.lock().unwrap().write_ram(0x2000_0100, &[0, 0xbe]);
    // The token lookup is session-scoped, so removal works after switching AP.
    arm_breakpoint_remove(&mut arm, 9, 1, 7).unwrap();
    assert_eq!(
        state.lock().unwrap().read_ram(0x2000_0100, 2),
        vec![0x34, 0x12]
    );

    // FPB path still takes precedence when a comparator is available.
    {
        let mut state = state.lock().unwrap();
        state.write_ram(0xe000_2000, &0x10u32.to_le_bytes());
        state.write_ram(0xe000_2008, &0u32.to_le_bytes());
    }
    let installed =
        arm_breakpoint_install(&mut arm, 9, 0, 8, 0x0800_0100, TEST_TRANSPORT, true).unwrap();
    assert_eq!(installed["software"], false);
    let encoded = u32::from_le_bytes(
        state
            .lock()
            .unwrap()
            .read_ram(0xe000_2008, 4)
            .try_into()
            .unwrap(),
    );
    assert_eq!(encoded & 1, 1);
    arm_breakpoint_remove(&mut arm, 9, 0, 8).unwrap();
    assert_eq!(
        state.lock().unwrap().read_ram(0xe000_2008, 4),
        vec![0, 0, 0, 0]
    );

    // Removing one of two FPB points must not disable the remaining comparator.
    {
        let mut state = state.lock().unwrap();
        state.write_ram(0xe000_2000, &0x20u32.to_le_bytes());
        state.write_ram(0xe000_2008, &0u32.to_le_bytes());
        state.write_ram(0xe000_200c, &0u32.to_le_bytes());
    }
    arm_breakpoint_install(&mut arm, 9, 0, 10, 0x0800_0100, TEST_TRANSPORT, true).unwrap();
    arm_breakpoint_install(&mut arm, 9, 0, 11, 0x0800_0200, TEST_TRANSPORT, true).unwrap();
    arm_breakpoint_remove(&mut arm, 9, 0, 10).unwrap();
    let state = state.lock().unwrap();
    assert_eq!(state.read_ram(0xe000_2008, 4), vec![0, 0, 0, 0]);
    assert_ne!(state.read_ram(0xe000_200c, 4), vec![0, 0, 0, 0]);
    let ctrl = u32::from_le_bytes(state.read_ram(0xe000_2000, 4).try_into().unwrap());
    assert_eq!(
        ctrl & 1,
        1,
        "FPB enable must stay set while another point is active"
    );
    drop(state);
    arm_breakpoints_clear(&mut arm, 9, 0).unwrap();
    assert!(arm_points(9).is_empty());
    assert_eq!(arm.word(0xe000_2000).unwrap() & 1, 0);
    arm.write_word(0xe000_2000, 3).unwrap();
    arm_breakpoint_install(&mut arm, 9, 0, 12, 0x0800_0100, TEST_TRANSPORT, true).unwrap();
    arm_breakpoints_clear(&mut arm, 9, 0).unwrap();
    assert_eq!(arm.word(0xe000_2000).unwrap() & 1, 1);
}

#[test]
fn bundled_flash_uses_exact_core_and_ap_and_programs_without_an_installed_pack() {
    for (vendor, part) in [
        ("GigaDevice", "GD32F303RC"),
        ("STMicroelectronics", "STM32F407VG"),
    ] {
        let profile = Profile::bundled_flash(part, vendor, "Cortex-M4", None, 0).unwrap();
        let mut settings = profile
            .settings("Mock".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        let FlashMethod::Flm(loader, _) = profile
            .flash_method(&mut settings, Some(FLASH_START))
            .unwrap()
        else {
            panic!("expected a built-in FLM");
        };
        let state = Arc::new(Mutex::new(MockState::new(&loader)));
        if part == "STM32F407VG" {
            // AP BASE and the ST ROM table PIDR2 are read by the actual setup script.
            state
                .lock()
                .unwrap()
                .write_ram(0xe00f_efe8, &2u32.to_le_bytes());
        }
        let image = vec![3, 1, 4, 1, 5, 9, 2, 6];
        let request = serde_json::json!({
            "sessionId": 1, "deviceName":part, "vendor":vendor,
            "core":"Cortex-M4", "ap":0, "clockHz":1_000_000, "securityState":"disabled",
            "segments":[{"address": FLASH_START,"data":image}]
        });
        for (key, value) in [
            ("ap", serde_json::json!(3)),
            ("vendor", serde_json::json!("Other")),
            ("core", serde_json::json!("Cortex-M3")),
            ("processor", serde_json::json!("other")),
            ("packId", serde_json::json!("missing")),
            ("imagePath", serde_json::json!("external.bin")),
        ] {
            let mut invalid = request.clone();
            invalid[key] = value;
            let result = run_program(
                serde_json::from_value(invalid).unwrap(),
                None,
                MockFirmware {
                    state: state.clone(),
                },
                |_| {},
                || false,
            );
            assert!(result.is_err(), "{key}");
            assert_eq!(state.lock().unwrap().erase_calls, 0);
        }
        let mut stages = Vec::new();
        let frames = Arc::new(Mutex::new(Vec::new()));
        let recording = RecordingProbe {
            inner: MockFirmware {
                state: state.clone(),
            },
            frames: frames.clone(),
        };
        run_program(
            serde_json::from_value(request.clone()).unwrap(),
            None,
            recording,
            |p| {
                if let Progress::Stage(stage, _, _) = p {
                    stages.push(stage);
                }
            },
            || false,
        )
        .unwrap();
        let state = state.lock().unwrap();
        assert!(state.program_calls > 0 && state.erase_calls > 0);
        assert_eq!(&state.flash[..image.len()], image);
        assert!(stages.contains(&"Verify"), "{stages:?}");
        if let Some(dir) = std::env::var_os("PROBEX_CORTEX_REPLAY_DIR") {
            let dir = std::path::PathBuf::from(dir);
            let replay = serde_json::json!({"request":request, "frames":*frames.lock().unwrap()});
            std::fs::write(
                dir.join(format!("{part}.json")),
                serde_json::to_vec(&replay).unwrap(),
            )
            .unwrap();
            let devices = crate::cortex_program::bundled_targets(&Catalog::bundled_shared());
            std::fs::write(
                dir.join("catalog.json"),
                serde_json::to_vec(&devices).unwrap(),
            )
            .unwrap();
        }
    }
}

// The browser regression replays the exact exchanges produced by the native
// engine, including loader upload, readback and cleanup. No hardware is used.
struct RecordingProbe {
    inner: MockFirmware,
    frames: Arc<Mutex<Vec<serde_json::Value>>>,
}

impl ArmExchange for RecordingProbe {
    fn exchange(
        &mut self,
        tunnel: u8,
        opcode: u8,
        body: &[u8],
        timeout: u64,
    ) -> Result<ExchangeReply, String> {
        let reply = self.inner.exchange(tunnel, opcode, body, timeout)?;
        self.frames.lock().unwrap().push(serde_json::json!([
            tunnel,
            opcode,
            body,
            timeout,
            reply.status,
            reply.body
        ]));
        Ok(reply)
    }
}

#[test]
fn mock_hil_cross_bank_preflights_every_loader_and_preserves_both_sectors() {
    use std::cell::Cell;
    const PDSC: &str = r#"<package><vendor>Example</vendor><name>Multi</name>
    <devices><family Dfamily="MOCK" Dvendor="Example:1"><device Dname="MULTI">
    <processor Dcore="Cortex-M4" Dclock="1000000"/>
    <memory name="PROGRAM_FLASH0" access="rx" start="0x08000000" size="0x40000"/>
    <memory name="PROGRAM_FLASH1" access="rx" start="0x08040000" size="0x40000"/>
    <memory name="RAM" access="rwx" start="0x20000000" size="0x8000"/>
    <algorithm name="Flash/mock.flm" start="0x08000000" size="0x40000" RAMstart="0x20000000" RAMsize="0x4000" default="1"/>
    <algorithm name="Flash/mock.flm" start="0x08040000" size="0x40000" RAMstart="0x20004000" RAMsize="0x4000" default="1"/>
    </device></family></devices></package>"#;
    let dir = std::env::temp_dir().join(format!("probex-mock-multi-{}", std::process::id()));
    for scenario in [
        "complete",
        "cancel",
        "invalid RAM",
        "aliased RAM",
        "gap",
        "alias",
        "locked",
    ] {
        let pdsc = match scenario {
            "aliased RAM" => PDSC.replace(
                "<memory name=\"RAM\"",
                r#"<memory name="writeView" alias="PROGRAM_FLASH0" access="rw" start="0x20004000" size="0x40000"/>
                <memory name="RAM""#,
            ),
            "invalid RAM" => PDSC.replace(
                "RAMstart=\"0x20004000\" RAMsize=\"0x4000\"",
                "RAMstart=\"0x20004000\" RAMsize=\"0x10\"",
            ),
            "gap" => PDSC.replace("start=\"0x08040000\"", "start=\"0x08040800\""),
            "alias" => PDSC.replace(
                "name=\"PROGRAM_FLASH1\"",
                "name=\"PROGRAM_FLASH1\" alias=\"PROGRAM_FLASH0\"",
            ),
            _ => PDSC.into(),
        };
        let record = install_pack_into(
            &dir,
            "multi.pack".into(),
            pack_fixture::pack_with_pdsc(&pdsc),
        )
        .unwrap();
        let path = dir.join(format!("{}.pack", record.id));
        let catalog = Catalog::open(&path).unwrap();
        let loader = catalog.loader(&catalog.devices[0].banks[0]).unwrap();
        let state = Arc::new(Mutex::new(MockState::new(&loader)));
        state.lock().unwrap().flash[0x3fffc..0x40004].fill(0xa5);
        let mut request = serde_json::json!({
            "sessionId":1,"deviceName":"MULTI","vendor":"Example","clockHz":1000000,
            "packId":record.id,"autoFlash":true,"securityState":"disabled",
            "segments":[{"address":FLASH_START+0x3fffe,"data":[1,2,3,4]}]
        });
        if scenario == "locked" {
            request["autoFlash"] = false.into();
            request["packBank"] = serde_json::json!({"name":"mock.flm","start":FLASH_START});
        }
        let stop = Cell::new(false);
        let mut attaches = 0;
        let result = run_program(
            serde_json::from_value(request).unwrap(),
            Some(&path),
            MockFirmware {
                state: state.clone(),
            },
            |p| match p {
                Progress::Stage("Attach", ..) => attaches += 1,
                Progress::Message(msg)
                    if scenario == "cancel" && msg.starts_with("Flash region 2/") =>
                {
                    stop.set(true)
                }
                _ => {}
            },
            || stop.get(),
        );
        let state = state.lock().unwrap();
        match scenario {
            "complete" => {
                result.unwrap();
                assert_eq!(attaches, 1);
                assert_eq!(state.erase_calls, 2);
                assert_eq!(
                    &state.flash[0x3fffc..0x40004],
                    &[0xa5, 0xa5, 1, 2, 3, 4, 0xa5, 0xa5]
                );
                assert!(state.code_base.unwrap() >= 0x20004000);
            }
            "cancel" => {
                assert!(result.unwrap_err().contains("cancelled"));
                assert_eq!(attaches, 1);
                assert_eq!(state.erase_calls, 1);
                assert_eq!(&state.flash[0x3fffe..0x40002], &[1, 2, 0xa5, 0xa5]);
            }
            _ => {
                let error = result.unwrap_err();
                let reason = match scenario {
                    "alias" => "aliases",
                    "invalid RAM" | "aliased RAM" => "RAM",
                    _ => "outside",
                };
                assert!(error.contains(reason), "{scenario}: {error}");
                assert_eq!(attaches, 0);
                assert_eq!(state.erase_calls, 0);
            }
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn scripted_lpc_lifecycle_reconnects_and_rejects_closed_cpu1() {
    use crate::cortex_lifecycle::Lifecycle;
    use serde_json::json;
    let state = Arc::new(Mutex::new(MockState::default()));
    state.lock().unwrap().cpuid = 0x410f_d211;
    state.lock().unwrap().regs[15] = 0x101;
    let frames = Arc::new(Mutex::new(Vec::new()));
    let mut session = None;
    let commands = std::cell::RefCell::new(Vec::new());
    let mut run = |request: serde_json::Value| {
        commands.borrow_mut().push(request.clone());
        Lifecycle::execute(
            &mut session,
            serde_json::from_value(request).unwrap(),
            None,
            || RecordingProbe {
                inner: MockFirmware {
                    state: state.clone(),
                },
                frames: frames.clone(),
            },
            |_| panic!("unexpected DFP question"),
        )
    };
    let attach = |ap: u8| {
        json!({"action":"attach","target":{
            "deviceName":"LPC55S69JBD100","vendor":"NXP","core":"Cortex-M33",
            "processor":format!("cm33_core{ap}"),"ap":ap,"clockHz":1000000,"link":"swd"
        }})
    };
    let disconnect = json!({"action":"disconnect"});
    let reset = json!({"action":"resetHalt"});
    assert_eq!(run(attach(0)).unwrap(), 0x2ba01477);
    assert_eq!(run(reset.clone()).unwrap(), 0x100);
    run(json!({"action":"beforeGo"})).unwrap();
    run(json!({"action":"afterHalt"})).unwrap();
    run(disconnect.clone()).unwrap();
    assert_eq!(run(attach(1)).unwrap(), 0x2ba01477);
    assert_eq!(state.lock().unwrap().select >> 24, 1);
    run(disconnect.clone()).unwrap();
    assert_eq!(run(attach(0)).unwrap(), 0x2ba01477);
    run(disconnect.clone()).unwrap();
    if let Some(dir) = std::env::var_os("PROBEX_CORTEX_REPLAY_DIR") {
        std::fs::write(
            PathBuf::from(dir).join("lifecycle.json"),
            serde_json::to_vec(
                &json!({"commands":commands.clone(),"frames":*frames.lock().unwrap()}),
            )
            .unwrap(),
        )
        .unwrap();
    }
    assert!(run(reset).unwrap_err().contains("detached"));
    let before = frames.lock().unwrap().len();
    let mut wrong = attach(1);
    wrong["target"]["ap"] = json!(0);
    assert!(run(wrong)
        .unwrap_err()
        .contains("absent from the selected catalog"));
    assert_eq!(frames.lock().unwrap().len(), before);
    state.lock().unwrap().csw = 0;
    let error = run(attach(1)).unwrap_err();
    assert!(error.contains("CPU1"), "{error}");
    assert_eq!(frames.lock().unwrap().last().unwrap()[1], 0x23);
    state.lock().unwrap().csw = 0x40;
    state.lock().unwrap().cpuid = CPUID_M4;
    assert!(run(attach(1)).unwrap_err().contains("core mismatch"));
    assert_eq!(frames.lock().unwrap().last().unwrap()[1], 0x23);
    state.lock().unwrap().cpuid = 0x410f_d211;
    run(attach(0)).unwrap();
    run(disconnect).unwrap();
    assert_eq!(state.lock().unwrap().program_calls, 0);
    assert!(
        Profile::bundled_flash("LPC55S69JBD100", "NXP", "Cortex-M33", Some("cm33_core1"), 1)
            .is_err()
    );
}

#[test]
fn debug_only_pack_preserves_script_globals_and_overrides_reset() {
    use crate::cortex_lifecycle::Lifecycle;
    use serde_json::json;
    let dir = std::env::temp_dir().join(format!("probex-script-only-{}", std::process::id()));
    let pdsc = r#"<package><vendor>Example</vendor><name>Debug</name>
    <devices><family Dfamily="MOCK" Dvendor="Example:1"><device Dname="DEBUG">
    <processor Dcore="Cortex-M4" Dclock="1000000"/>
    <sequences>
      <sequence name="DebugPortStart"><block>WriteAP(0, 100);</block></sequence>
      <sequence name="DebugCoreStart"><block>WriteAP(0, __connection);</block></sequence>
      <sequence name="ResetSystem"><block>WriteAP(0, ReadAP(0) + 1);</block></sequence>
      <sequence name="DebugCoreStop"><block>WriteAP(0, ReadAP(0) + 10);</block></sequence>
    </sequences>
    </device></family></devices></package>"#;
    let pack = install_pack_into(
        &dir,
        "debug.pack".into(),
        pack_fixture::pack_with_pdsc(pdsc),
    )
    .unwrap();
    let path = dir.join(format!("{}.pack", pack.id));
    let catalog = Catalog::open(&path).unwrap();
    let core = &catalog.devices[0];
    assert!(core.banks.is_empty() && core.script.is_some());
    let state = Arc::new(Mutex::new(MockState::default()));
    let mut session = None;
    let mut run = |request| {
        Lifecycle::execute(
            &mut session,
            serde_json::from_value(request).unwrap(),
            Some(&path),
            || MockFirmware {
                state: state.clone(),
            },
            |_| panic!("unexpected question"),
        )
    };
    for _ in 0..2 {
        state.lock().unwrap().csw_writes.clear();
        run(json!({"action":"attach","target":{"deviceName":core.name,"vendor":core.vendor,"core":core.core,
            "processor":core.processor,"ap":core.ap,"clockHz":1000000,"link":"swd","packId":pack.id}})).unwrap();
        let (csw, writes) = {
            let state = state.lock().unwrap();
            (state.csw, state.csw_writes.clone())
        };
        assert_eq!(csw, 1);
        assert_eq!(writes, [100, 1], "DebugPortStart precedes DebugCoreStart");
        for expected in [2, 3] {
            run(json!({"action":"resetHalt"})).unwrap();
            let state = state.lock().unwrap();
            assert_eq!(state.csw, expected);
            assert!(state.halted && !state.reset_st);
        }
        run(json!({"action":"disconnect"})).unwrap();
        // The converted stop sequence only runs if SetupTarget's
        // dfp_connected global survived both reset operations.
        let state = state.lock().unwrap();
        assert!(state
            .csw_writes
            .ends_with(&[13, (13 & !0x37) | (100 & 0x37)]));
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn bundled_stm32f407_debug_attaches_and_runs_lifecycle_hooks() {
    use crate::cortex_lifecycle::Lifecycle;
    use serde_json::json;

    let state = Arc::new(Mutex::new(MockState::default()));
    {
        let mut mock = state.lock().unwrap();
        mock.write_ram(0xe00f_efe8, &2u32.to_le_bytes());
        mock.regs[15] = 0x0800_0101;
    }
    let mut session = None;
    let mut run = |request| {
        Lifecycle::execute(
            &mut session,
            serde_json::from_value(request).unwrap(),
            None,
            || MockFirmware {
                state: state.clone(),
            },
            |_| panic!("unexpected DFP question"),
        )
    };
    let attach = json!({"action":"attach","target":{
        "deviceName":"STM32F407VG","vendor":"STMicroelectronics","core":"Cortex-M4",
        "processor":null,"ap":0,"clockHz":1000000,"link":"swd"
    }});

    run(attach).unwrap();
    assert_eq!(state.lock().unwrap().read_ram(0xe004_2004, 4), [7, 0, 0, 0]);
    run(json!({"action":"beforeGo"})).unwrap();
    run(json!({"action":"afterHalt"})).unwrap();
    run(json!({"action":"disconnect"})).unwrap();
    assert_eq!(state.lock().unwrap().program_calls, 0);
}

#[test]
fn scripted_debug_revalidates_security_view_after_reset() {
    use crate::cortex_lifecycle::Lifecycle;
    use serde_json::json;
    let state = Arc::new(Mutex::new(MockState::default()));
    state.lock().unwrap().cpuid = 0x410f_d211;
    let mut session = None;
    let mut run = |request| {
        Lifecycle::execute(
            &mut session,
            serde_json::from_value(request).unwrap(),
            None,
            || MockFirmware {
                state: state.clone(),
            },
            |_| panic!("unexpected DFP question"),
        )
    };
    let attach = json!({"action":"attach","target":{
        "deviceName":"LPC55S69JBD100","vendor":"NXP","core":"Cortex-M33",
        "processor":"cm33_core0","ap":0,"clockHz":1000000,"link":"swd","securityState":"non-secure"
    }});
    assert!(run(attach.clone()).is_err());
    state
        .lock()
        .unwrap()
        .write_ram(0xe000_ed44, &0x210u32.to_le_bytes());
    state.lock().unwrap().dauthstatus = 3;
    run(attach).unwrap();
    let original = state.lock().unwrap().csw;
    assert_ne!(original & (1 << 30), 0);
    state.lock().unwrap().csw = original & !(1 << 30);
    run(json!({"action":"resetHalt"})).unwrap();
    assert_eq!(state.lock().unwrap().csw, original);
    state.lock().unwrap().dauthstatus = 0;
    assert!(run(json!({"action":"beforeGo"})).is_err());
    run(json!({"action":"disconnect"})).unwrap();
    assert_eq!(state.lock().unwrap().csw, original);
}

#[test]
fn reset_must_have_a_clear_baseline_and_release_before_halt() {
    for already_active in [false, true] {
        let state = Arc::new(Mutex::new(MockState::default()));
        {
            let mut m = state.lock().unwrap();
            m.hold_reset = true;
            m.reset_st = already_active;
            m.halted = false;
        }
        let mut arm = probex_cortex::programmer::Arm::from_wire(
            Box::new(CortexWireBridge::new(MockFirmware {
                state: state.clone(),
            })),
            1_000_000,
            ArmLink::Swd,
            0,
            None,
        );
        let error = arm_reset_halt(&mut arm, std::time::Duration::from_millis(10)).unwrap_err();
        assert!(
            error.contains(if already_active {
                "already active"
            } else {
                "did not clear"
            }),
            "{error}"
        );
        let m = state.lock().unwrap();
        assert!(!m.halted);
        assert_eq!(m.read_ram(0xe000_edfc, 4), [0; 4]);
    }
}

#[test]
fn reset_single_frame_loss_never_replays_sysresetreq_or_reports_a_stale_halt() {
    #[derive(Default)]
    struct Trace {
        frames: usize,
        requests: usize,
        delivered: bool,
        injected: bool,
    }
    struct Fault {
        probe: MockFirmware,
        trace: Arc<Mutex<Trace>>,
        index: usize,
        after: bool,
    }
    impl ArmExchange for Fault {
        fn exchange(
            &mut self,
            tunnel: u8,
            op: u8,
            body: &[u8],
            timeout: u64,
        ) -> Result<ExchangeReply, String> {
            let mut t = self.trace.lock().unwrap();
            let fail = t.frames == self.index;
            t.frames += 1;
            t.injected |= fail;
            let request = op == 4 && le32(body, 4) == 0xe000_ed0c;
            t.requests += usize::from(request);
            if fail && !self.after {
                return Err("request dropped".into());
            }
            let reply = self.probe.exchange(tunnel, op, body, timeout)?;
            t.delivered |= request;
            if fail {
                return Err("response dropped".into());
            }
            Ok(reply)
        }
    }
    let run = |index: usize, after: bool| {
        let state = Arc::new(Mutex::new(MockState::default()));
        state.lock().unwrap().halted = true; // pre-existing halt must not count
        let trace = Arc::new(Mutex::new(Trace::default()));
        let fault = Fault {
            probe: MockFirmware {
                state: state.clone(),
            },
            trace: trace.clone(),
            index,
            after,
        };
        let mut arm = probex_cortex::programmer::Arm::from_wire(
            Box::new(CortexWireBridge::new(fault)),
            1_000_000,
            ArmLink::Swd,
            0,
            None,
        );
        let result = arm_reset_halt(&mut arm, std::time::Duration::from_millis(25));
        let t = trace.lock().unwrap();
        assert_eq!(t.injected, index != usize::MAX);
        assert!(t.requests <= 1);
        if result.is_ok() {
            let m = state.lock().unwrap();
            assert!(t.delivered && m.halted && !m.reset_st);
            assert_eq!(m.read_ram(0xe000_edfc, 4), [0; 4]);
        }
        (t.frames, result.is_ok())
    };
    let (count, success) = run(usize::MAX, false);
    assert!(success);
    for frame in 0..count {
        for after in [false, true] {
            run(frame, after);
        }
    }
}

#[test]
fn thumb_step_preserves_fpb_and_sram_and_never_replays_a_failed_commit() {
    for (session, pc, fpb, op) in [
        (810, FLASH_START + 2, true, 0x3001u16),
        (811, 0x20000102, false, 0x3001),
        (812, FLASH_START + 2, true, 0x6801),
        (813, 0x20000102, false, 0x3001),
        (814, FLASH_START + 2, true, 0xf64a),
        (815, FLASH_START + 2, true, 0x3001),
        (816, FLASH_START + 2, true, 0x3001),
        (817, FLASH_START + 2, true, 0x3001),
        (818, FLASH_START + 2, true, 0x3001),
        (819, FLASH_START + 2, true, 0x3001),
        (820, FLASH_START + 2, true, 0x3001),
        (821, FLASH_START + 2, true, 0x3001),
    ] {
        let state = Arc::new(Mutex::new(MockState::default()));
        let mut arm = probex_cortex::programmer::Arm::from_wire(
            Box::new(CortexWireBridge::new(MockFirmware {
                state: state.clone(),
            })),
            1_000_000,
            ArmLink::Swd,
            0,
            None,
        );
        {
            let mut m = state.lock().unwrap();
            m.debug_enabled = true;
            m.halted = true;
            m.regs[15] = pc;
            m.regs[16] = 0x01000000;
            m.regs[0] = 0xffffffff;
            if session >= 815 {
                m.cpuid = match session {
                    817 => 0x410fd220,
                    818 => 0x410fd230,
                    819 => 0x630fd240,
                    820 => 0x630fd250,
                    _ => 0x410fd211,
                };
                m.write_ram(
                    0xe000ed44,
                    &(if session == 815 { 0x210u32 } else { 0x200 }).to_le_bytes(),
                );
            }
            if fpb {
                m.write_ram(0xe0002000, &0x11u32.to_le_bytes());
                m.flash[2..4].copy_from_slice(&op.to_le_bytes());
                m.flash[4..6].copy_from_slice(&0x30cdu16.to_le_bytes());
            } else {
                m.write_ram(pc, &op.to_le_bytes());
            }
        }
        assert_eq!(
            arm_breakpoint_install(&mut arm, session, 0, 11, pc, TEST_TRANSPORT, true).unwrap()
                ["software"],
            !fpb
        );
        {
            let mut m = state.lock().unwrap();
            m.dfsr = if session == 821 { 0 } else { 2 };
            m.reject_dfsr = session == 813;
        }
        if session == 814 {
            state.lock().unwrap().change_flash_on_read = Some(FLASH_START + 4);
            assert!(step_over_breakpoint(&mut arm, session, 0, true)
                .unwrap_err()
                .contains("changed"));
            let mut m = state.lock().unwrap();
            assert_eq!(m.regs[15], pc);
            assert_eq!(m.regs[0], u32::MAX);
            m.flash[4] ^= 1;
        }
        let result = step_over_breakpoint(&mut arm, session, 0, true);
        if session == 813 {
            assert!(result.is_err());
            assert!(step_over_breakpoint(&mut arm, session, 0, true).is_err());
            forget_thumb_steps(session);
        } else {
            assert_eq!(result.unwrap(), Some(1));
        }
        {
            let m = state.lock().unwrap();
            assert_eq!(m.regs[15], pc + if session == 814 { 4 } else { 2 });
            if session == 815 || session >= 817 {
                assert_eq!(m.regs[0], u32::MAX);
                assert_eq!(m.dfsr, 1);
            } else if session == 814 {
                assert_eq!(m.regs[0], 0xabcd);
            } else if op == 0x3001 {
                assert_eq!(m.regs[0], 0);
                assert_eq!(m.regs[16], 0x61000000);
            } else {
                assert_eq!(m.dfsr, 1);
            }
            if fpb {
                assert_eq!(
                    m.read_ram(0xe0002008, 4),
                    (FLASH_START | 0x80000001).to_le_bytes()
                );
            } else {
                assert_eq!(m.read_ram(pc, 2), [0, 0xbe]);
            }
            assert_eq!(m.erase_calls + m.program_calls, 0);
        }
        arm_breakpoint_remove(&mut arm, session, 0, 11).unwrap();
    }
}

#[test]
fn completed_step_does_not_resume_or_change_interrupt_mask() {
    use probex_cortex::programmer::completed_step_control;
    assert_eq!(completed_step_control(0x30007), Some(0xa05f0003));
    assert_eq!(completed_step_control(0x3000f), Some(0xa05f000b));
    for status in [0x30003, 0x2030007, 0xb0007, 0x10005] {
        assert_eq!(completed_step_control(status), None);
    }
}

#[test]
fn debug_flm_preserves_context_and_refuses_stale_or_unsafe_targets() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{binding, execute, Request},
    };
    use probex_cortex::programmer::Arm;
    for (name, code, ram_kib) in [
        ("STM32F103C8", 0x410u32, 0u32),
        ("STM32F030F4", 0x444, 0),
        ("STM32F042K6", 0x445, 0),
        ("STM32F030C8", 0x440, 0),
        ("STM32F072CB", 0x448, 0),
        ("STM32F091CC", 0x442, 0),
        ("STM32F103RC", 0x414, 0),
        ("GD32F103C8", 0x13030410, 20),
        ("GD32F103C4", 0x13030410, 6),
        ("GD32E230F4", 0x19090410, 4),
        ("GD32E230C6", 0x19090410, 6),
        ("GD32E231C8", 0x19090410, 8),
        ("GD32F170C6", 0x13030410, 4),
        ("GD32F107VC", 0x10010418, 96),
        ("GD32F107RG", 0x10010418, 96),
        ("GD32F101RK", 0x13090430, 80),
        ("GD32F103VK", 0x13090430, 96),
        ("GD32F103VE", 0x13090414, 64),
        ("GD32F130C8", 0x13030410, 8),
    ] {
        let (id, pages) = binding(name).unwrap();
        let n = crate::cortex_flash::sector(id);
        let f0 = name.starts_with("STM32F0");
        let m23 = name.starts_with("GD32E23");
        let profile = Profile::bundled_flash(
            name,
            if name.starts_with("GD") {
                "GigaDevice"
            } else {
                "STMicroelectronics"
            },
            if m23 {
                "Cortex-M23"
            } else if f0 {
                "Cortex-M0"
            } else {
                "Cortex-M3"
            },
            None,
            0,
        )
        .unwrap();
        let mut settings = profile
            .settings("test".into(), 1_000_000, ArmLink::Swd, None, None)
            .unwrap();
        let (loader, _) = crate::cortex_patch::debug_loader(&profile, &mut settings, id).unwrap();
        let mut m = MockState::new(&loader);
        m.dfsr = match name {
            "STM32F103C8" => 4, // DWT
            "STM32F103RC" => 8, // reset vector catch
            _ => 0,
        };
        m.loader.erase_size = n;
        m.debug_enabled = true;
        m.halted = true;
        m.cpuid = if m23 {
            0x410cd200
        } else if f0 {
            0x410cc200
        } else {
            0x411fc231
        };
        m.regs[13] = 0x20002000;
        m.regs[17] = m.regs[13];
        m.regs[16] = 0x61000000;
        m.regs[15] = FLASH_START + 4;
        m.primask = 1;
        let regs = m.regs;
        let ram = vec![0xa5; 4096];
        m.write_ram(0x20000000, &ram);
        let uid = crate::debug_mcu::policy(id as u16).unwrap().uid_base();
        let [debug_id, density] = crate::debug_mcu::policy(id as u16).unwrap().signature();
        let kib = pages * n / 1024;
        if name.starts_with("GD32F107") {
            for (a, v) in [(0xe00fffd0, 7u32), (0xe00fffe4, 0x10), (0xe00fffe8, 0xd)] {
                m.write_ram(a, &v.to_le_bytes());
            }
        }
        for (a, b) in [
            (debug_id, code),
            (0x40021000, 3),
            (
                0x4002201c,
                if name.starts_with("STM32F1") {
                    4
                } else {
                    0x100
                },
            ),
            (density, kib | ram_kib << 16),
            (uid, 123),
            (0x40022010, 128),
            (0x40022020, u32::MAX),
        ] {
            m.write_ram(a, &b.to_le_bytes());
        }
        if kib > 512 {
            m.write_ram(0x40022050, &128u32.to_le_bytes());
        }
        let bytes = vec![1; n as usize];
        m.flash[..n as usize].copy_from_slice(&bytes);
        let original = m.flash.clone();
        let journal = Journal {
            identity: [id, kib, 123, 0, mock_series(name)],
            addresses: vec![FLASH_START + 4, FLASH_START + 6],
            original: [(FLASH_START, bytes)].into(),
        };
        let request = |restore| Request {
            preflight: false,
            device: name.into(),
            journal: journal.clone(),
            restore,
        };
        if m23 {
            for a in [0xe000ed28, 0xe000ed2c, 0xe0002004] {
                m.write_ram(a, &u32::MAX.to_le_bytes());
            }
            m.write_ram(0x40022000, &0x8001u32.to_le_bytes());
            m.write_ram(0x40022020, &0xffffu32.to_le_bytes());
        }
        if f0 {
            // Poison unimplemented M3 registers, including VTOR and FP_REMAP.
            for a in [
                0xe000ed08, 0xe000ed28, 0xe000ed2c, 0xe000ed90, 0xe000ed94, 0xe0002004,
            ] {
                m.write_ram(a, &u32::MAX.to_le_bytes());
            }
        }
        let state = Arc::new(Mutex::new(m));
        let mut arm = Arm::from_wire(
            Box::new(CortexWireBridge::new(MockFirmware {
                state: state.clone(),
            })),
            1_000_000,
            ArmLink::Swd,
            0,
            None,
        );
        if name.starts_with("GD32F107") {
            state
                .lock()
                .unwrap()
                .write_ram(0xe00fffe4, &0u32.to_le_bytes());
            assert!(execute(&mut arm, request(false))
                .unwrap_err()
                .contains("designer"));
            state
                .lock()
                .unwrap()
                .write_ram(0xe00fffe4, &0x10u32.to_le_bytes());
        }
        if kib > 512 {
            for (a, val, reset) in [
                (0x4002204c, 1u32, 0u32),
                (0x4002204c, 32, 0),
                (0x40022050, 0, 128),
            ] {
                state.lock().unwrap().write_ram(a, &val.to_le_bytes());
                assert!(execute(&mut arm, request(false))
                    .unwrap_err()
                    .contains("Bank1"));
                state.lock().unwrap().write_ram(a, &reset.to_le_bytes());
            }
        }
        if ram_kib != 0 {
            state.lock().unwrap().write_ram(
                0x1ffff7e0,
                &(kib | (if ram_kib == 8 { 20 } else { 8 }) << 16).to_le_bytes(),
            );
            assert!(execute(&mut arm, request(false))
                .unwrap_err()
                .contains("family"));
            state
                .lock()
                .unwrap()
                .write_ram(0x1ffff7e0, &(kib | ram_kib << 16).to_le_bytes());
        }
        if m23 {
            // Security and exception state cannot be recovered by rewriting PC.
            for (reg, value) in [
                (14, 0xfffffff9),
                (14, 0xfeffffff),
                (17, 0x20001000),
                (16, 0x61000003),
            ] {
                state.lock().unwrap().regs[reg] = value;
                assert!(execute(&mut arm, request(false)).is_err());
                state.lock().unwrap().regs = regs;
            }
            let mut m = state.lock().unwrap();
            m.write_ram(0xe0002000, &0x10000011u32.to_le_bytes());
            m.write_ram(0xe0002008, &0x20000101u32.to_le_bytes());
            drop(m);
            assert!(execute(&mut arm, request(false))
                .unwrap_err()
                .contains("SRAM breakpoint"));
            state
                .lock()
                .unwrap()
                .write_ram(0xe0002000, &0x10000000u32.to_le_bytes());
        }
        if f0 {
            for cpu in [0x410cc600, 0x410fc230] {
                state.lock().unwrap().cpuid = cpu;
                assert!(execute(&mut arm, request(false)).is_err());
            }
            let mut m = state.lock().unwrap();
            m.cpuid = 0x410cc200;
            m.write_ram(0xe0002000, &0x11u32.to_le_bytes());
            m.write_ram(0xe0002008, &0x20000101u32.to_le_bytes());
            drop(m);
            assert!(execute(&mut arm, request(false))
                .unwrap_err()
                .contains("SRAM breakpoint"));
            state
                .lock()
                .unwrap()
                .write_ram(0xe0002000, &0u32.to_le_bytes());
        }
        if name.starts_with("STM32") {
            state
                .lock()
                .unwrap()
                .write_ram(0x4002101c, &(1u32 << 11).to_le_bytes());
            assert!(execute(&mut arm, request(false))
                .unwrap_err()
                .contains("Window watchdog"));
            state
                .lock()
                .unwrap()
                .write_ram(0x4002101c, &0u32.to_le_bytes());
        }
        for (a, v) in [
            (uid, 124u32),
            (0x4002201c, 2),
            (0xe000ed04, 1),
            (0xe000edfc, 1 << 24),
            (0x40021014, 1),
            (
                if f0 || name.starts_with("STM32F1") {
                    0x40021000
                } else {
                    0xe000ed08
                },
                0x20000000,
            ),
        ] {
            if a == 0x40021014 && name.starts_with("STM32F1") {
                let write = |addr, n: u32| state.lock().unwrap().write_ram(addr, &n.to_le_bytes());
                write(a, 3);
                for addr in [0x40020008, 0x40020080, 0x40020408, 0x40020458] {
                    write(addr, 1);
                    assert!(execute(&mut arm, request(false))
                        .unwrap_err()
                        .contains("Active DMA"));
                    write(addr, 0);
                }
                let mut probe = request(false);
                probe.preflight = true;
                execute(&mut arm, probe).unwrap();
                write(a, 0);
                continue;
            }
            state.lock().unwrap().write_ram(a, &v.to_le_bytes());
            assert!(execute(&mut arm, request(false)).is_err());
            state.lock().unwrap().write_ram(
                a,
                &(match a {
                    0x4002201c if name.starts_with("STM32F1") => 4u32,
                    0x4002201c => 0x100u32,
                    0x40021000 => 3,
                    _ if a == uid => 123,
                    _ => 0,
                })
                .to_le_bytes(),
            );
        }
        state
            .lock()
            .unwrap()
            .write_ram(0x40022020, &0u32.to_le_bytes());
        assert!(execute(&mut arm, request(false))
            .unwrap_err()
            .contains("protected"));
        state
            .lock()
            .unwrap()
            .write_ram(0x40022020, &u32::MAX.to_le_bytes());
        execute(
            &mut arm,
            Request {
                preflight: true,
                ..request(false)
            },
        )
        .unwrap();
        assert_eq!(state.lock().unwrap().init_calls, 0);
        if ram_kib != 0 || f0 {
            state.lock().unwrap().protect_on_init = true;
            let err = execute(&mut arm, request(false)).unwrap_err();
            assert!(
                err.contains("before debug erase") || (f0 && err.contains("before FLM entry")),
                "{name}: {err}"
            );
            let mut m = state.lock().unwrap();
            assert_eq!(m.erase_calls, 0);
            assert_eq!(m.regs, regs);
            assert_eq!(m.read_ram(0x20000000, 4096), ram);
            m.protect_on_init = false;
            m.write_ram(0x40022020, &u32::MAX.to_le_bytes());
        }
        state.lock().unwrap().change_flash_on_read = Some(FLASH_START);
        assert!(execute(&mut arm, request(false)).is_err());
        {
            let mut m = state.lock().unwrap();
            assert_eq!(m.erase_calls, 0);
            m.flash[0] ^= 1;
        }
        execute(&mut arm, request(false)).unwrap();
        {
            let m = state.lock().unwrap();
            assert_eq!(m.erase_calls, 1);
            assert_eq!(&m.flash[4..8], &[0, 190, 0, 190]);
            assert_eq!(m.regs, regs);
            assert_eq!(m.primask, 1);
            assert_eq!(m.read_ram(0x20000000, 4096), ram);
        }
        execute(&mut arm, request(true)).unwrap();
        execute(&mut arm, request(true)).unwrap();
        {
            let mut m = state.lock().unwrap();
            assert_eq!(m.erase_calls, 2);
            assert_eq!(m.flash, original);
            assert_eq!(m.regs, regs);
            assert_eq!(m.read_ram(0x20000000, 4096), ram);
            m.exception_on_init = name == "STM32F042K6";
            m.reset_on_init = !m23 && n == 1024 && !m.exception_on_init;
            m.fail_program = m23 || n == 2048;
        }
        let err = execute(&mut arm, request(false)).unwrap_err();
        let m = state.lock().unwrap();
        if m.exception_on_init {
            assert!(err.contains("Unsafe exception state"), "{err}");
            assert_eq!(m.regs[16] & 0x1ff, 3);
            assert_eq!(m.erase_calls, 2);
        } else if m23 {
            assert!(err.contains("returned 0x2"), "{err}");
            assert_eq!(m.read_ram(0x40022000, 4), 0x8001u32.to_le_bytes());
            assert_eq!(m.read_ram(0x40022010, 4), 128u32.to_le_bytes());
            assert_eq!(m.regs, regs);
            assert_eq!(m.read_ram(0x20000000, 4096), ram);
        } else if n == 1024 {
            assert!(err.contains("Reset"), "{err}");
            assert_eq!(m.erase_calls, 2);
        } else {
            assert!(err.contains("returned 0x4"), "{err}");
            assert_eq!(m.erase_calls, 3);
            assert_eq!(m.regs, regs);
            assert_eq!(m.read_ram(0x20000000, 4096), ram);
        }
    }
}

// Use the same wire-level FLM model when driven through the RSP owner.
pub(crate) fn flash_patch_wire(fail: bool, name: &str) -> Box<dyn ArmExchange> {
    let mut m = if matches!(name, "STM32F303C8" | "LPC54005") {
        let catalog = probex_cortex::catalog::Catalog::bundled_shared();
        let d = catalog
            .devices
            .iter()
            .find(|d| d.name == name && !d.banks.is_empty())
            .unwrap();
        let loader = catalog.loader(&d.banks[0]).unwrap();
        let mut state = MockState::new(&loader);
        state.loader.erase_size = loader.regions[0].1;
        state.flash[..2048].fill(1);
        state.debug_enabled = true;
        state.halted = true;
        state.regs[13] = 0x20002000;
        state.regs[17] = state.regs[13];
        state.regs[16] = 0x01000000;
        state.regs[15] = FLASH_START + 4;
        if loader.external_flash {
            state.external = true;
            state.flash_base = loader.flash.start;
            state.flash[..8192].fill(1);
            state.regs[15] = state.flash_base + 4;
            state.fail_remap = fail;
        } else {
            state.fail_dfsr = fail;
        }
        state
    } else {
        flash_patch_state(fail, name)
    };
    if name == "STM32F429ZI" {
        m.flash[0xffffc..0x100002].fill(1);
        m.fail_dfsr = false;
        if fail {
            m.loader.erase_timeout = Some((FLASH_START + 0x100000, 2 | (16 << 3)));
        }
    }
    Box::new(MockFirmware {
        state: Arc::new(Mutex::new(m)),
    })
}

fn flash_patch_state(fail: bool, name: &str) -> MockState {
    let f0 = name.starts_with("STM32F0");
    let m23 = name.starts_with("GD32E23");
    let gd = name.starts_with("GD");
    let (id, pages) = crate::cortex_patch::binding(name).unwrap();
    let policy = crate::debug_mcu::policy(id as u16).unwrap();
    let [debug_id, size] = policy.signature();
    let uid = policy.uid_base();
    let dual = pages > 256;
    let xl = id == 0x430;
    let sector = matches!(policy.controller, crate::debug_mcu::Controller::Sector(_));
    let code = if sector || xl {
        0x10000000 | id
    } else if m23 {
        0x19090410
    } else if dual {
        0x13090430
    } else if gd {
        0x13030410
    } else {
        id
    };
    let density = if xl {
        pages * 2
    } else if sector {
        (pages * crate::cortex_flash::sector(id) / 1024) << 16
    } else if dual {
        0x600400
    } else if gd {
        0x80040
    } else {
        64
    };
    let p = Profile::bundled_flash(
        name,
        if matches!(id, 0x2515 | 0x2616 | 0x4616 | 0x4116..=0x4118) {
            "NXP"
        } else if name.starts_with("AT32") {
            "ArteryTek"
        } else if gd {
            "GigaDevice"
        } else {
            "STMicroelectronics"
        },
        policy.algorithm.core.name(),
        None,
        0,
    )
    .unwrap();
    let mut settings = p
        .settings("test".into(), 1_000_000, ArmLink::Swd, None, None)
        .unwrap();
    let (l, _) = crate::cortex_patch::debug_loader(&p, &mut settings, id).unwrap();
    let mut m = MockState::new(&l);
    m.loader.erase_size = crate::cortex_flash::sector(id);
    if dual {
        m.loader.debug_part = Some(id);
        m.flash = vec![1; (pages * m.loader.erase_size) as usize];
        m.write_ram(0x40022050, &128u32.to_le_bytes());
        m.fail_bank1 = fail;
    } else {
        m.flash[..2048].fill(1);
    }
    m.debug_enabled = true;
    m.halted = true;
    m.cpuid = if policy.algorithm.core.name() == "Cortex-M4" {
        CPUID_M4
    } else if policy.algorithm.core.name() == "Cortex-M7" {
        0x410fc271
    } else if m23 {
        0x410cd200
    } else if f0 {
        0x410cc200
    } else {
        0x411fc231
    };
    m.regs[13] = 0x20002000;
    m.regs[17] = m.regs[13];
    m.regs[16] = 0x01000000;
    m.regs[15] = FLASH_START + 4;
    for (a, b) in [
        (debug_id, code),
        (0x40021000, 3),
        (
            0x4002201c,
            if xl {
                0x24
            } else if name.starts_with("STM32F1") {
                4
            } else {
                0x100
            },
        ),
        (size, density),
        (uid, 123),
        (0x40022010, 128),
        (0x40022020, u32::MAX),
    ] {
        m.write_ram(a, &b.to_le_bytes());
    }
    if sector {
        sector_environment(&mut m);
        m.loader.debug_part = Some(id);
        m.flash.resize(l.flash.size as usize, 255);
        m.write_ram(0x40023844, &(1u32 << 14).to_le_bytes());
        m.write_ram(0x40023c18, &0x0fff0000u32.to_le_bytes());
        if id == 0x451 {
            m.write_ram(0x40023c14, &0x2fffaa31u32.to_le_bytes());
        }
        if policy.algorithm.core.name() == "Cortex-M3" {
            m.primask = 1;
        }
    }
    if name.starts_with("AT32") {
        m.write_ram(
            debug_id,
            &(match id {
                0x8e06 => 0x50020100u32,
                0x9e06 => 0x50092106,
                0xae07 => 0x7003210b,
                0x7e07 if name.ends_with("-7") => 0x700305ab,
                0x7e07 => 0x70030109,
                0x7e09 => 0x70030241,
                _ => panic!("unexpected AT32 profile"),
            })
            .to_le_bytes(),
        );
        m.write_ram(size, &(l.flash.size / 1024).to_le_bytes());
        m.write_ram(0x4002201c, &4u32.to_le_bytes());
        m.write_ram(uid + 8, &mock_series(name).to_le_bytes());
        if matches!(id, 0x8e06 | 0x9e06) {
            m.write_ram(0x40022010, &0x20080u32.to_le_bytes());
        }
    }
    if matches!(id, 0x2515 | 0x2616 | 0x4616 | 0x4116..=0x4118) {
        m.flash_base = 0;
        m.flash[2048..4096].fill(1);
        m.regs[15] = 2052;
        m.cpuid = 0x410cc601;
        for (address, value) in [
            (
                debug_id,
                if matches!(id, 0x4116..=0x4118) {
                    0x41160d88
                } else {
                    (id << 16) | 8
                },
            ),
            (
                size,
                match l.flash.size / 1024 {
                    64 => 0x05000000,
                    128 => 0x07000000,
                    _ => 0x09000000,
                },
            ),
            (0x4004803c, 1),
            (0x4007e000, 1 << 24),
            (0xf000300c, 0xa000),
            (0x40020000, 0x20080),
            (0x40020010, u32::MAX),
        ] {
            m.write_ram(address, &value.to_le_bytes());
        }
    }
    m.fail_dfsr = fail && !dual;
    m
}

#[test]
fn sector_guard_and_timeout_recovery_require_idle_hardware() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{binding, execute, Request},
    };
    for name in [
        "STM32F205RG",
        "STM32F401CC",
        "STM32F407VG",
        "STM32F746ZG",
        "STM32F722ZE",
        "STM32F429ZI",
        "STM32F765BG",
        "STM32F767ZI",
    ] {
        let (id, pages) = binding(name).unwrap();
        let size = crate::cortex_flash::sector(id);
        for (addr, value) in [
            (0x40023800, 0u32),
            (0x40023830, 1 << 21),
            (0x40023840, 1 << 11),
            (0x40023c00, 0x200),
            (0x40023c14, 0xffaa01),
            (0x40023c14, 0xfeaa31),
            (0, 0),
            (0, 1 << 16),
            (0, 16),
        ] {
            let mut m = flash_patch_state(false, name);
            if addr == 0 {
                m.sector_timeout = Some(value);
            } else {
                m.write_ram(addr, &value.to_le_bytes());
            }
            let req = Request {
                preflight: false,
                device: name.into(),
                restore: false,
                journal: Journal {
                    identity: [id, pages * size / 1024, 123, 0, 0],
                    addresses: vec![FLASH_START + 4],
                    original: [(FLASH_START, m.flash[..size as usize].to_vec())].into(),
                },
            };
            let state = Arc::new(Mutex::new(m));
            let err = execute(&mut debug_arm(&state), req).unwrap_err();
            let m = state.lock().unwrap();
            if addr != 0 {
                assert_eq!(m.erase_calls + m.program_calls, 0);
            } else {
                assert!(err.contains("returned 0x2"), "{err}");
                assert_eq!(m.program_calls, 1);
                assert_eq!(
                    m.read_ram(0x40023c10, 4),
                    if value == 0 { 1u32 << 31 } else { 1 }.to_le_bytes()
                );
                assert_eq!(m.regs[15], FLASH_START + 4);
            }
        }
    }
}

fn sector_environment(m: &mut MockState) {
    for (addr, value) in [
        (0x40023800, 3u32),
        (0x40023c10, 1 << 31),
        (0x40023c14, 0x0fffaa31),
        (0xe000ed88, 0xf00000),
        (0xe000ef34, 0xc0000000),
    ] {
        m.write_ram(addr, &value.to_le_bytes());
    }
    m.regs[0x21] = 0x20000000;
    m.regs[0x5f] = 0x12345678;
    m.primask = 0x04000001;
}

fn debug_arm(state: &Arc<Mutex<MockState>>) -> probex_cortex::programmer::Arm<'static> {
    probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        0,
        None,
    )
}

#[test]
fn m0_fixed_vectors_are_reserved_even_without_vtor() {
    let loader = probex_cortex::flm::Loader::parse(include_bytes!(
        "../../../vendor/probex-backend/assets/stm32-sector-debug/ProbeX-STM32F4.FLM"
    ))
    .unwrap();
    let mut m = MockState::new(&loader);
    m.cpuid = 0x410cc200;
    m.halted = true;
    m.debug_enabled = true;
    m.regs[16] = 0x01000000;
    let state = Arc::new(Mutex::new(m));
    let mut arm = debug_arm(&state);
    let mut check = |start| {
        arm.with_debug_context(
            probex_cortex::debug_mcu::Core::M0,
            probex_cortex::Range::new(start, 256).unwrap(),
            true,
            |_| Ok(()),
            |_| Ok(()),
            |_, _| panic!(),
        )
    };
    assert!(check(188).unwrap_err().contains("Vector table"));
    check(192).unwrap();
}

#[test]
fn extended_debug_context_rejects_unsafe_state_and_restores_failed_calls() {
    use probex_cortex::debug_mcu::Core;
    let loader = probex_cortex::flm::Loader::parse(include_bytes!(
        "../../../vendor/probex-backend/assets/stm32-sector-debug/ProbeX-STM32F4.FLM"
    ))
    .unwrap();
    for (core, cpu) in [
        (Core::M4, CPUID_M4),
        (Core::M7, 0x410fc271),
        (Core::M33, 0x410fd211),
    ] {
        let mut m = MockState::new(&loader);
        m.cpuid = cpu;
        m.halted = true;
        m.debug_enabled = true;
        m.regs[13] = 0x20002000;
        m.regs[17] = m.regs[13];
        m.regs[16] = 0x01000000;
        m.regs[15] = FLASH_START;
        m.write_ram(0xe000ed44, &0x200u32.to_le_bytes());
        sector_environment(&mut m);
        let ram = probex_cortex::Range::new(0x20000400, 1024).unwrap();
        let before = m.regs;
        let state = Arc::new(Mutex::new(m));
        let mut arm = debug_arm(&state);
        let check = |arm: &mut probex_cortex::programmer::Arm<'_>| {
            arm.with_debug_context(core, ram, true, |_| Ok(()), |_| Ok(()), |_, _| panic!())
        };
        check(&mut arm).unwrap();
        if core == Core::M4 {
            let write = |address, value: u32| {
                state
                    .lock()
                    .unwrap()
                    .write_ram(address, &value.to_le_bytes())
            };
            write(0xe0002004, 0x1000);
            write(0xe0002000, 0x260);
            check(&mut arm).unwrap();
            write(0xe0002008, 0x08000001);
            check(&mut arm).unwrap();
            write(0xe0002000, 0x261);
            assert!(check(&mut arm).unwrap_err().contains("FPB remap"));
            write(0xe0002008, 0x48000001);
            check(&mut arm).unwrap();
            write(0xe0002004, 0);
            for address in [0xe000201c, 0xe0002020, 0xe0002024] {
                write(address, 0x08000001);
                assert!(check(&mut arm).unwrap_err().contains("FPB remap"));
                write(address, 0);
            }
            write(0xe0002000, 0x260);
            write(0xe0002008, 0);
        }
        for (addr, bad, good) in [
            (0xe000ed14, 1u32 << 16, 0u32),
            (0xe000ed14, 1 << 17, 0),
            (0xe000ef34, 1, 0xc0000000),
            (0xe000ed88, 0, 0xf00000),
            (0xe000ed28, 1, 0),
            (0xe000ed08, ram.start - 32, 0),
        ] {
            state.lock().unwrap().write_ram(addr, &bad.to_le_bytes());
            assert!(check(&mut arm).is_err(), "{cpu:x} {addr:x}");
            state.lock().unwrap().write_ram(addr, &good.to_le_bytes());
        }
        if core == Core::M33 {
            for pfr in [0, 0x210u32, 0x230] {
                state
                    .lock()
                    .unwrap()
                    .write_ram(0xe000ed44, &pfr.to_le_bytes());
                assert!(check(&mut arm).is_err());
            }
            state
                .lock()
                .unwrap()
                .write_ram(0xe000ed44, &0x200u32.to_le_bytes());
            state.lock().unwrap().regs[30] = ram.start + 8;
            assert!(check(&mut arm).is_err());
            state.lock().unwrap().regs[30] = 0;
        }
        for fail in [false, true] {
            let result = arm.with_debug_context(
                core,
                ram,
                false,
                |_| Ok(()),
                |_| Ok(()),
                |_, _| {
                    let mut m = state.lock().unwrap();
                    m.regs[0] = 42;
                    m.regs[0x21] = 0;
                    m.regs[0x5f] = 0;
                    m.primask = 1;
                    m.write_ram(ram.start, &[42; 16]);
                    if fail {
                        Err("injected error".into())
                    } else {
                        Ok(())
                    }
                },
            );
            assert_eq!(result.err().as_deref(), fail.then_some("injected error"));
            let m = state.lock().unwrap();
            assert_eq!(m.regs, before);
            assert_eq!(m.primask, 0x04000001);
            assert_eq!(m.read_ram(ram.start, 16), [0; 16]);
        }
        let result = arm.with_debug_context(
            core,
            ram,
            false,
            |_| Ok(()),
            |_| Ok(()),
            |_, reset| {
                state.lock().unwrap().regs[0] = 99;
                reset.set(true);
                Ok(())
            },
        );
        assert!(result.is_err());
        assert_eq!(state.lock().unwrap().regs[0], 99);
    }
}

#[test]
fn recovery_never_installs_old_pc_after_unverified_ram_reset_or_vector_change() {
    use probex_cortex::debug_mcu::Core;
    let ram = probex_cortex::Range::new(0x20000400, 1024).unwrap();
    for fault in ["ram", "reset", "vtor", "boot"] {
        let state = Arc::new(Mutex::new(flash_patch_state(false, "STM32F401CC")));
        let mut arm = debug_arm(&state);
        let error = arm
            .with_debug_context(
                Core::M4,
                ram,
                false,
                |_| Ok(()),
                |_| Ok(()),
                |_, _| {
                    let mut m = state.lock().unwrap();
                    m.regs[15] = ram.start;
                    m.write_ram(ram.start, &[0x55; 4]);
                    match fault {
                        "ram" => m.lose_ram_write = Some(ram.start),
                        "reset" => m.reset_after_fp_write = true,
                        "vtor" => m.write_ram(0xe000ed08, &ram.start.to_le_bytes()),
                        "boot" => {
                            m.reset_st = true;
                            m.halted = false;
                        }
                        _ => unreachable!(),
                    }
                    Err("injected failure".into())
                },
            )
            .unwrap_err();
        assert!(error.contains("injected failure"), "{error}");
        let m = state.lock().unwrap();
        assert_eq!(m.regs[15], ram.start, "{fault}");
        assert_eq!(m.halted, fault != "boot");
        if fault == "reset" {
            assert_eq!(m.read_ram(ram.start, 4), [0; 4]);
        } else {
            assert_eq!(m.read_ram(ram.start, 4), [0x55; 4]);
        }
    }
}

#[test]
fn physical_sector_protection_does_not_restart_at_a_region_boundary() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{binding, execute, Request},
    };
    for name in [
        "STM32F205RG",
        "STM32F401CC",
        "STM32F407VG",
        "STM32F746ZG",
        "STM32F722ZE",
    ] {
        let (id, pages) = binding(name).unwrap();
        let small = crate::cortex_flash::sector(id);
        let last = pages * small - 8 * small;
        let last_index = 4 + last / (8 * small);
        for (offset, index) in [(4 * small, 4), (8 * small, 5), (last, last_index)] {
            let start = FLASH_START + offset;
            let unit = crate::cortex_flash::sector_at(id, start);
            let mut m = flash_patch_state(false, name);
            m.flash.resize((pages * small) as usize, 255);
            m.flash[offset as usize..offset as usize + 2].fill(1);
            let journal = Journal {
                identity: [id, pages * small / 1024, 123, 0, 0],
                addresses: vec![start],
                original: [(
                    start,
                    m.flash[offset as usize..(offset + unit) as usize].to_vec(),
                )]
                .into(),
            };
            let state = Arc::new(Mutex::new(m));
            for protected in [index, 0] {
                let options = 0x0fffaa31u32 & !(1 << (16 + protected));
                state
                    .lock()
                    .unwrap()
                    .write_ram(0x40023c14, &options.to_le_bytes());
                let result = execute(
                    &mut debug_arm(&state),
                    Request {
                        device: name.into(),
                        journal: journal.clone(),
                        restore: false,
                        preflight: true,
                    },
                );
                if protected == index {
                    assert!(result.unwrap_err().contains("protected"));
                } else {
                    result.unwrap();
                }
                assert_eq!(state.lock().unwrap().erase_calls, 0);
            }
        }
    }
}

#[test]
fn cross_bank_recovery_requires_the_original_mapping_and_intact_sectors() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{execute, Request},
    };
    let name = "STM32F429ZI";
    let mut m = flash_patch_state(false, name);
    let split = FLASH_START + 0x100000;
    let mut journal = Journal {
        identity: [0x419, 2048, 123, 0, 0],
        addresses: vec![split - 2, split],
        original: Default::default(),
    };
    for (base, size, offset) in [(split - 0x20000, 0x20000, 0x1fffe), (split, 0x4000, 0)] {
        let start = (base - FLASH_START) as usize;
        let bytes = &mut m.flash[start..start + size];
        bytes[offset..offset + 2].fill(1);
        journal.original.insert(base, bytes.to_vec());
    }
    let original = m.flash.clone();
    let state = Arc::new(Mutex::new(m));
    let run = |restore| {
        execute(
            &mut debug_arm(&state),
            Request {
                device: name.into(),
                journal: journal.clone(),
                restore,
                preflight: false,
            },
        )
    };
    let write = |addr, value: u32| state.lock().unwrap().write_ram(addr, &value.to_le_bytes());
    for (addr, bad, good) in [
        (0x40023c18, 0xffe0000, 0xfff0000),
        (0x40023c14, 0x07ffaa31, 0xfffaa31),
        (0x40023844, 0, 1 << 14),
        (0x40023824, 1 << 14, 0),
        (0x40023c14, 0xfffaa30, 0xfffaa31),
        (0x40013800, 1 << 8, 0),
        (0x40023c14, 0x4fffaa31, 0xfffaa31),
    ] {
        write(addr, bad);
        assert!(run(false).is_err());
        assert_eq!(state.lock().unwrap().erase_calls, 0);
        write(addr, good);
    }
    state.lock().unwrap().loader.erase_timeout = Some((split, 2 | (16 << 3)));
    assert!(run(false).unwrap_err().contains("returned 0x2"));
    {
        let mut m = state.lock().unwrap();
        assert_eq!(&m.flash[0xffffe..0x100002], &[0, 190, 1, 1]);
        assert_eq!(m.regs[15], FLASH_START + 4);
        assert_eq!(m.read_ram(0x40023c10, 4), (1u32 << 31).to_le_bytes());
        m.loader.erase_timeout = None;
    }
    write(0x40013800, 1 << 8);
    assert!(run(true).is_err());
    write(0x40013800, 0);
    state.lock().unwrap().flash[0x100001] = 3;
    assert!(run(true).is_err());
    state.lock().unwrap().flash[0x100001] = 1;
    assert_eq!(state.lock().unwrap().erase_calls, 2);
    run(true).unwrap();
    assert_eq!(state.lock().unwrap().erase_calls, 3);
    assert_eq!(state.lock().unwrap().flash, original);
    run(false).unwrap();
    assert_eq!(
        &state.lock().unwrap().flash[0xffffe..0x100002],
        &[0, 190, 0, 190]
    );
    run(true).unwrap();
    assert_eq!(state.lock().unwrap().flash, original);
    // The same local sector on bank zero is not our command.
    state.lock().unwrap().loader.erase_timeout = Some((split, 2));
    assert!(run(false)
        .unwrap_err()
        .contains("Unverified sector controller"));
    assert_eq!(
        state.lock().unwrap().read_ram(0x40023c10, 4),
        2u32.to_le_bytes()
    );
}

#[test]
fn bank_change_on_timeout_never_relocks_or_installs_the_old_pc() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{execute, Request},
    };
    for fault in [
        (0x40013800, 256),
        (0x40023824, 1 << 14),
        (0x40023844, 0),
        (0x40023c18, 0xffe0000),
        (0x40023c14, 0x4fffaa31),
    ] {
        let name = "STM32F429ZI";
        let mut m = flash_patch_state(false, name);
        let split = FLASH_START + 0x100000;
        let command = 2 | (16 << 3);
        m.loader.erase_timeout = Some((split, command));
        m.loader.mapping_fault = Some(fault);
        m.flash[0x100000..0x100002].fill(1);
        let journal = Journal {
            identity: [0x419, 2048, 123, 0, 0],
            addresses: vec![split],
            original: [(split, m.flash[0x100000..0x104000].to_vec())].into(),
        };
        let state = Arc::new(Mutex::new(m));
        let error = execute(
            &mut debug_arm(&state),
            Request {
                device: name.into(),
                journal,
                restore: false,
                preflight: false,
            },
        )
        .unwrap_err();
        assert!(error.contains("returned 0x2"), "{error}");
        let m = state.lock().unwrap();
        assert_eq!(m.erase_calls, 1);
        assert_eq!(m.program_calls, 0);
        assert_eq!(m.read_ram(0x40023c10, 4), command.to_le_bytes());
        assert_ne!(m.regs[15], FLASH_START + 4);
        assert!(m.halted);
    }
}

#[test]
fn bank_swap_during_register_restore_stops_before_pc_write() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{execute, Request},
    };
    let name = "STM32F429ZI";
    let mut m = flash_patch_state(false, name);
    m.loader.mapping_fault = Some((0x40013800, 256));
    let journal = Journal {
        identity: [0x419, 2048, 123, 0, 0],
        addresses: vec![FLASH_START + 4],
        original: [(FLASH_START, m.flash[..16384].to_vec())].into(),
    };
    let state = Arc::new(Mutex::new(m));
    let error = execute(
        &mut debug_arm(&state),
        Request {
            device: name.into(),
            journal,
            restore: false,
            preflight: false,
        },
    )
    .unwrap_err();
    assert!(error.contains("unstable Flash mapping"), "{error}");
    let m = state.lock().unwrap();
    assert_eq!(&m.flash[4..6], &[0, 190]);
    assert_ne!(m.regs[15], FLASH_START + 4);
    assert!(m.halted);
}

#[test]
fn stm32_xl_checks_both_banks_before_patching_and_restores_equal_pages() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{execute, Request},
    };
    let name = "STM32F103ZG";
    let split = FLASH_START + 0x80000;
    let state = Arc::new(Mutex::new(flash_patch_state(false, name)));
    let run = |restore| {
        execute(
            &mut debug_arm(&state),
            Request {
                device: name.into(),
                journal: Journal {
                    identity: [0x430, 1024, 123, 0, 0],
                    addresses: vec![split - 2, split],
                    original: [(split - 2048, vec![1; 2048]), (split, vec![1; 2048])].into(),
                },
                restore,
                preflight: false,
            },
        )
    };
    let write = |addr, value: u32| state.lock().unwrap().write_ram(addr, &value.to_le_bytes());
    for (addr, bad, good) in [
        (0x40022050, 0, 128),
        (0x4002204c, 1, 0),
        (0x4002201c, 4, 0x24),
        (0x40022020, 0x7fffffff, u32::MAX),
        (0xe0042000, 0x13090430, 0x10000430),
    ] {
        write(addr, bad);
        assert!(run(false).is_err(), "{addr:#x}");
        assert_eq!(state.lock().unwrap().erase_calls, 0);
        write(addr, good);
    }
    run(false).unwrap();
    assert_eq!(
        &state.lock().unwrap().flash[0x7fffe..0x80002],
        &[0, 190, 0, 190]
    );
    run(true).unwrap();
    assert!(state.lock().unwrap().flash.iter().all(|b| *b == 1));
}

fn mock_series(name: &str) -> u32 {
    (match name.get(..8) {
        Some("AT32F415") => 5,
        Some("AT32F421") => 9,
        Some("AT32F425") => 15,
        Some("AT32F423") => 18,
        _ => 0,
    }) << 24
}

#[test]
fn guarded_page_drivers_fail_before_erasing_or_changing_the_application() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{execute, Request},
    };
    for (name, kib, base, guards) in [
        (
            "MKL25Z128xxx4",
            128,
            0x800,
            vec![
                (0x40048024, 0x26150008u32),
                (0x4004804c, 0x05000000),
                (0x4004803c, 0),
                (0x40048040, 256),
                (0x40048034, 1 << 18),
                (0x40048100, 12),
                (0xf000300c, 0),
                (0x4007e000, 4 << 24),
                (0x40020000, 0x20000),
                (0x40020010, 0),
                (0xe000ed08, 0x20000000),
            ],
        ),
        (
            "AT32F415C8T7",
            64,
            FLASH_START,
            vec![
                (0xe0042000, 0x70032108),
                (0x40022074, 8),
                (0x40022074, 1),
                (0x40022000, 0x30),
                (0x4002201c, 0),
                (0x40022020, 0),
                (0x40021000, 0),
                (0x4002101c, 1 << 11),
            ],
        ),
        (
            "MKL46Z256xxx4",
            256,
            0x800,
            vec![(0x40048024, 0x25150008), (0x4004804c, 0x07000000)],
        ),
        (
            "AT32F421C8T7",
            64,
            FLASH_START,
            vec![(0x40022000, 0x40), (0xe0042000, 0x50010101)],
        ),
        (
            "AT32F425C8T7",
            64,
            FLASH_START,
            vec![(0x40022000, 0x80), (0x40022010, 0x20082)],
        ),
        (
            "K32L2B11VFM0A",
            64,
            0x800,
            vec![(0x40048024, 0x41160008), (0x4004804c, 0x07000000)],
        ),
        (
            "MKL26Z256xxx4",
            256,
            0x800,
            vec![(0x40048024, 0x25150008), (0x4004804c, 0x07000000)],
        ),
        (
            "AT32F423C8T7",
            64,
            FLASH_START,
            vec![(0x1ffff7f0, 5 << 24), (0x40022000, 0x40)],
        ),
        ("AT32F415CCT7", 256, FLASH_START, vec![(0x1ffff7e0, 128)]),
    ] {
        let (id, _) = crate::cortex_patch::binding(name).unwrap();
        let unit = crate::cortex_flash::sector(id);
        let state = Arc::new(Mutex::new(flash_patch_state(false, name)));
        let original = state.lock().unwrap().regs;
        let run = |restore| {
            execute(
                &mut debug_arm(&state),
                Request {
                    device: name.into(),
                    restore,
                    preflight: false,
                    journal: Journal {
                        identity: [id, kib, 123, 0, mock_series(name)],
                        addresses: vec![base + 4],
                        original: [(base, vec![1; unit as usize])].into(),
                    },
                },
            )
        };
        for (addr, value) in guards {
            let old = state.lock().unwrap().read_ram(addr, 4);
            state.lock().unwrap().write_ram(addr, &value.to_le_bytes());
            assert!(run(false).is_err(), "{name}: {addr:#x}");
            let mut m = state.lock().unwrap();
            assert_eq!(m.erase_calls, 0);
            assert_eq!(m.regs, original);
            m.write_ram(addr, &old);
        }
        run(false).unwrap();
        run(true).unwrap();
        let m = state.lock().unwrap();
        assert_eq!(m.regs, original);
        assert_eq!(m.erase_calls, 2);
        let offset = (base - m.flash_base) as usize;
        assert!(m.flash[offset..offset + unit as usize]
            .iter()
            .all(|&b| b == 1));
    }
}

#[test]
fn page_recovery_never_installs_pc_with_a_dirty_controller_or_lost_register() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{execute, Request},
    };
    for (name, base, kib, addr, value) in [
        ("AT32F415C8T7", FLASH_START, 64, 0x4002200c, 1),
        ("AT32F415C8T7", FLASH_START, 64, 0x40022010, 2),
        ("AT32F415C8T7", FLASH_START, 64, 0x40022074, 8),
        ("MKL25Z128xxx4", 2048, 128, 0x40020000, 0x20000),
        ("MKL25Z128xxx4", 2048, 128, 0x40020004, 0x09000800),
        ("MKL25Z128xxx4", 2048, 128, 0, 0),
    ] {
        let mut m = flash_patch_state(false, name);
        let pc = m.regs[15];
        if addr == 0 {
            m.loader.drop_restore = true;
        } else {
            m.loader.erase_timeout = Some((base, 0));
            m.loader.mapping_fault = Some((addr, value));
        }
        let state = Arc::new(Mutex::new(m));
        let (id, _) = crate::cortex_patch::binding(name).unwrap();
        let err = execute(
            &mut debug_arm(&state),
            Request {
                preflight: false,
                restore: false,
                device: name.into(),
                journal: Journal {
                    identity: [id, kib, 123, 0, mock_series(name)],
                    addresses: vec![base + 4],
                    original: [(base, vec![1; 1024])].into(),
                },
            },
        )
        .unwrap_err();
        let m = state.lock().unwrap();
        assert_eq!(m.erase_calls, 1, "{err}");
        if addr == 0 {
            assert!(err.contains("Register mismatch before PC"), "{err}");
        } else {
            assert_eq!(m.program_calls, 0);
            assert_eq!(m.read_ram(addr, 4), value.to_le_bytes());
        }
        assert!(m.halted);
        assert_ne!(m.regs[15], pc, "{name} {addr:#x} {err}");
    }
}

#[test]
fn nxp_board_and_setup_flash_transactions() {
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let mut records = 0;
    // Cover each record that has only board-bound or setup-dependent banks.
    for d in catalog.devices.iter().filter(|d| {
        d.vendor == "NXP"
            && !d.banks.is_empty()
            && d.banks
                .iter()
                .all(|b| b.board_profile.is_some() || b.setup.is_some())
    }) {
        check_flash_roundtrip(&catalog, d);
        records += 1;
    }
    assert_eq!(records, 183);
}

#[test]
fn mapped_flash_and_fixed_service_roundtrips() {
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let mut count = 0;
    for d in &catalog.devices {
        if !d.banks.is_empty()
            && matches!(
                d.name.as_str(),
                "MIMXRT1051"
                    | "MIMXRT1052"
                    | "N32H760xIx7"
                    | "N32H762xIx7"
                    | "N32H765xIx7"
                    | "CY8C624ABZI-S2D44"
            )
        {
            check_flash_roundtrip(&catalog, d);
            count += 1;
        }
    }
    assert_eq!(count, 7);
}
fn check_flash_roundtrip(
    catalog: &probex_cortex::catalog::Catalog,
    d: &probex_cortex::catalog::Device,
) {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{download_binding, execute, Request},
    };
    let (b, g) = d
        .banks
        .iter()
        .find_map(|b| download_binding(catalog, d, b).ok().map(|g| (b, g)))
        .unwrap_or_else(|| panic!("No code bank for {}", d.name));
    if d.name == "MIMXRT1051" {
        let mut overlapping = d.clone();
        overlapping.flash_aliases.push((b.ram.unwrap(), b.start));
        assert!(download_binding(catalog, &overlapping, b).is_err());
    }
    let loader = catalog.loader(b).unwrap();
    let base = g.start();
    let unit = loader.sector(base).unwrap().size;
    let mut m = MockState::new(&loader);
    m.erased = loader.erased;
    m.external = loader.external_flash || matches!(d.name.as_str(), "MIMXRT1051" | "MIMXRT1052");
    m.flash_base = g.base;
    m.loader.erase_size = unit;
    m.flash = vec![1; (base - g.base + unit) as usize];
    m.cpuid = match d.core.as_str() {
        "Cortex-M7" => 0x410fc271,
        "Cortex-M33" => 0x410fd211,
        "Cortex-M0+" => 0x410cc601,
        "Cortex-M4" => CPUID_M4,
        _ => panic!("{}", d.name),
    };
    m.halted = true;
    m.debug_enabled = true;
    m.regs[13] = 0x20010000;
    m.regs[17] = m.regs[13];
    m.regs[15] = base + 8;
    m.regs[16] = 0x01000000;
    m.write_ram(0xe000ed08, &g.base.to_le_bytes());
    m.write_ram(0xe000ed44, &0x200u32.to_le_bytes());
    if let Some(fixed) = loader.fixed {
        m.fixed_service = true;
        m.write_ram(fixed.identity.0, &fixed.identity.1.to_le_bytes());
        m.write_ram(0xe000ed08, &0u32.to_le_bytes());
        m.write_ram(8, &13u32.to_le_bytes());
    }
    if b.setup.is_some() {
        let id = (d.flash_regions[0].size >> 18) | (((d.flash_regions[1].size >> 16) - 1) << 8);
        m.write_ram(0x40290008, &id.to_le_bytes());
    }
    let area = b.ram.unwrap();
    let bytes = vec![0x5a; area.size as usize];
    m.write_ram(area.start, &bytes);
    let saved = m.regs;
    let cpuid = m.cpuid;
    let request = |restore, preflight| Request {
        device: d.name.clone(),
        preflight,
        restore,
        journal: Journal {
            identity: [g.part, g.size, cpuid, 0, 0],
            addresses: vec![base + 4],
            original: [(base, vec![1; unit as usize])].into(),
        },
    };
    let state = Arc::new(Mutex::new(m));
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        d.ap,
        None,
    );
    if loader.fixed.is_some() {
        state.lock().unwrap().peer_running = true;
        let error = execute(&mut arm, request(false, true)).unwrap_err();
        assert!(
            error.contains("Halt both") || error.contains("halt state"),
            "{error}"
        );
        assert_eq!(state.lock().unwrap().init_calls, 0);
        assert_eq!(arm.active_ap(), d.ap);
        state.lock().unwrap().peer_running = false;
        state.lock().unwrap().write_ram(8, &0u32.to_le_bytes());
        let error = execute(&mut arm, request(false, true)).unwrap_err();
        assert!(error.contains("NMI vector"), "{error}");
        assert_eq!(state.lock().unwrap().init_calls, 0);
        assert_eq!(arm.active_ap(), d.ap);
        state.lock().unwrap().write_ram(8, &13u32.to_le_bytes());
        state
            .lock()
            .unwrap()
            .write_ram(0xe000ed08, &g.base.to_le_bytes());
        let error = execute(&mut arm, request(false, true)).unwrap_err();
        assert!(error.contains("resides in target Flash"), "{error}");
        assert_eq!(arm.active_ap(), d.ap);
        state
            .lock()
            .unwrap()
            .write_ram(0xe000ed08, &0u32.to_le_bytes());
    }
    for (restore, preflight) in [(false, true), (false, false), (true, false)] {
        execute(&mut arm, request(restore, preflight))
            .unwrap_or_else(|e| panic!("{} {} {e}", d.name, b.name));
        let m = state.lock().unwrap();
        assert_eq!(arm.active_ap(), d.ap);
        assert_eq!(m.regs, saved, "{}", d.name);
        assert!(
            m.read_ram(area.start, bytes.len()) == bytes,
            "work RAM changed for {}",
            d.name
        );
        assert_eq!(
            m.erase_calls,
            if preflight {
                0
            } else if restore {
                2
            } else {
                1
            }
        );
        let i = (base - g.base + 4) as usize;
        assert_eq!(
            m.flash[i..i + 2],
            if preflight || restore {
                [1, 1]
            } else {
                [0, 190]
            }
        );
        if m.external && !preflight {
            assert!(m.xip_modes.ends_with(&[3, 0, 1, 0, 3, 0, 2, 0, 3, 0]));
        }
    }
    if let Some(fixed) = loader.fixed {
        state.lock().unwrap().peer_reset_on_upload = Some(fixed.trap);
        let err = execute(&mut arm, request(false, false)).unwrap_err();
        assert!(err.contains("Peer reset"), "{err}");
        assert_eq!(arm.active_ap(), d.ap);
        let m = state.lock().unwrap();
        assert!(m.halted);
        assert_eq!(m.erase_calls, 2);
        // Never write a pre-reset RAM backup into the new session.
        assert_eq!(m.read_ram(fixed.trap, 2), [0, 0xbe]);
    }
    if d.name == "LPC54005" || d.name == "MCXE315" {
        state.lock().unwrap().corrupt_on_register_restore = true;
        let err = execute(&mut arm, request(false, false)).unwrap_err();
        assert!(err.contains("before PC recovery"), "{err}");
        let m = state.lock().unwrap();
        assert!(m.halted);
        assert_ne!(m.regs[15], saved[15]);
    }
}

#[test]
fn fixed_service_relocates_work_ram_away_from_vtor_and_stack() {
    use crate::{
        cortex_flash::Journal,
        cortex_patch::{download_binding, execute, Request},
    };
    let catalog = probex_cortex::catalog::Catalog::bundled_shared();
    let d = catalog
        .devices
        .iter()
        .find(|d| d.name == "CY8C624ABZI-S2D44" && !d.banks.is_empty())
        .unwrap();
    let b = &d.banks[0];
    let g = download_binding(&catalog, d, b).unwrap();
    let loader = catalog.loader(b).unwrap();
    let fixed = loader.fixed.unwrap();
    let base = g.start();
    let unit = loader.sector(base).unwrap().size;

    let mut m = MockState::new(&loader);
    m.erased = loader.erased;
    m.flash_base = g.base;
    m.loader.erase_size = unit;
    m.flash = vec![1; (base - g.base + unit) as usize];
    m.cpuid = 0x410cc601;
    m.halted = true;
    m.debug_enabled = true;
    m.fixed_service = true;
    m.peer_vtor = Some(0x0800_2000);
    // Real PSoC 6 layout: CM0+ VTOR at 0x0800_0000, SP/MSP at 0x0800_1fd8, CM4 VTOR at 0x0800_2000.
    m.regs[13] = 0x0800_1fd8;
    m.regs[17] = 0x0800_1fd8;
    m.regs[15] = base + 8;
    m.regs[16] = 0x0100_0000;
    m.write_ram(fixed.identity.0, &fixed.identity.1.to_le_bytes());
    m.write_ram(0xe000ed08, &0x0800_0000u32.to_le_bytes());
    m.write_ram(0x0800_0008, &13u32.to_le_bytes());
    let protected = m.read_ram(0x0800_0000, 0x2400);
    let reloc_orig = vec![0x3c; 0x2040];
    m.write_ram(0x0800_2400, &reloc_orig);

    let saved = m.regs;
    let state = Arc::new(Mutex::new(m));
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(MockFirmware {
            state: state.clone(),
        })),
        1_000_000,
        ArmLink::Swd,
        d.ap,
        None,
    );
    let request = |restore| Request {
        device: d.name.clone(),
        preflight: false,
        restore,
        journal: Journal {
            identity: [g.part, g.size, 0x410cc601, 0, 0],
            addresses: vec![base + 4],
            original: [(base, vec![1; unit as usize])].into(),
        },
    };
    execute(&mut arm, request(false)).unwrap();
    {
        let m = state.lock().unwrap();
        assert_eq!(m.read_ram(0x0800_0000, 0x2400), protected);
        assert_eq!(m.read_ram(0x0800_2400, reloc_orig.len()), reloc_orig);
        assert_eq!(m.regs, saved);
        let i = (base - g.base + 4) as usize;
        assert_eq!(m.flash[i..i + 2], [0, 190]);
    }
    execute(&mut arm, request(true)).unwrap();
    {
        let m = state.lock().unwrap();
        assert_eq!(m.read_ram(0x0800_0000, 0x2400), protected);
        assert_eq!(m.read_ram(0x0800_2400, reloc_orig.len()), reloc_orig);
        assert_eq!(m.regs, saved);
        let i = (base - g.base + 4) as usize;
        assert_eq!(m.flash[i..i + 2], [1, 1]);
    }
}

#[test]
fn fast_jtag_register_batch_size_follows_wait_support_without_lowering_tck() {
    use probex_core::ArmCoreRegOp::Read;
    let jtag = ArmLink::Jtag { bypass_ir_bits: 5 };
    for (link, hz, flags, expected) in [
        (jtag, 10_000_000, 0x7ef5, vec![1; 20]),
        (jtag, 10_000_000, 0xfef5, vec![20]),
        (jtag, 20_000_000, 0x3ef5, vec![1; 20]),
        (jtag, 1_000_000, 0x3ef5, vec![16, 4]),
        (ArmLink::Swd, 20_000_000, 0x3ef5, vec![16, 4]),
    ] {
        let state = Arc::new(Mutex::new(MockState::default()));
        state.lock().unwrap().jtag_flags = flags;
        state.lock().unwrap().regs[1] = 42;
        let mut arm = probex_cortex::programmer::Arm::from_wire(
            Box::new(CortexWireBridge::new(MockFirmware {
                state: state.clone(),
            })),
            hz,
            link,
            0,
            None,
        );
        assert_eq!(arm.regs(&[Read(1); 20]).unwrap(), vec![42; 20]);
        assert_eq!(state.lock().unwrap().register_batches, expected);
    }
}

#[test]
fn psoc6_reset_reconnects_before_polling_ap2_without_replaying_reset() {
    struct ResetLink {
        probe: MockFirmware,
        disconnected: bool,
        reset_sent: bool,
    }
    impl ArmExchange for ResetLink {
        fn exchange(
            &mut self,
            tunnel: u8,
            op: u8,
            body: &[u8],
            timeout: u64,
        ) -> Result<ExchangeReply, String> {
            if op == 1 {
                self.disconnected = false;
                return Ok(ExchangeReply {
                    status: 0,
                    body: vec![1, 0, 0, 0, 0x77, 0x24, 0xa0, 0x6b],
                });
            }
            assert!(
                !self.disconnected,
                "reselect SWD before reading the reset latch"
            );
            if op == 3 && le32(body, 4) == 0x1600_0000 {
                return Ok(ExchangeReply {
                    status: 0,
                    body: 0xe4531200u32.to_le_bytes().to_vec(),
                });
            }
            if op == 4 && le32(body, 4) == 0xe000_ed0c {
                assert!(!self.reset_sent);
                assert!(self.probe.state.lock().unwrap().debug_enabled);
                self.reset_sent = true;
                self.disconnected = true;
                self.probe.exchange(tunnel, op, body, timeout)?;
                return Ok(ExchangeReply {
                    status: 8,
                    body: vec![],
                });
            }
            self.probe.exchange(tunnel, op, body, timeout)
        }
    }
    let state = Arc::new(Mutex::new(MockState::default()));
    state.lock().unwrap().regs[15] = 0x1000_0101;
    let link = ResetLink {
        probe: MockFirmware {
            state: state.clone(),
        },
        disconnected: false,
        reset_sent: false,
    };
    let mut arm = probex_cortex::programmer::Arm::from_wire(
        Box::new(CortexWireBridge::new(link)),
        1_000_000,
        ArmLink::Swd,
        2,
        None,
    );
    let pc = crate::cortex_lifecycle::reset_halt_with_reconnect(
        &mut arm,
        std::time::Duration::from_secs(1),
        true,
    )
    .unwrap();
    assert_eq!(pc, 0x1000_0100);
    assert_eq!(state.lock().unwrap().read_ram(0xe000_edfc, 4), vec![0; 4]);
}

#[test]
fn descriptor_routes_breakpoints_without_a_flash_bank_or_board_identity() {
    use crate::cortex_lifecycle::Lifecycle;
    use serde_json::json;

    let dir = std::env::temp_dir().join(format!("probex-fpb-route-{}", std::process::id()));
    let pdsc = r#"<package><vendor>Example</vendor><name>Ports</name>
    <devices><family Dfamily="Test" Dvendor="Example:1"><device Dname="Dual">
    <processor Dcore="Cortex-M4" Dclock="1000000"/>
    <accessportV2 __apid="2" address="0x9000"/>
    <accessportV2 __apid="99" address="0x100003000"/>
    <debug __apid="99" __ap="7"/>
    </device></family></devices></package>"#;
    let pack = install_pack_into(
        &dir,
        "ports.pack".into(),
        pack_fixture::pack_with_pdsc(pdsc),
    )
    .unwrap();
    let path = dir.join(format!("{}.pack", pack.id));
    let state = Arc::new(Mutex::new(MockState::default()));
    state
        .lock()
        .unwrap()
        .write_ram(0xe000_2000, &0x10u32.to_le_bytes());
    let mut session = None;
    Lifecycle::execute(
        &mut session,
        serde_json::from_value(json!({"action":"attach","target":{
            "deviceName":"Dual","vendor":"Example","core":"Cortex-M4","ap":7,
            "securityState":"disabled","clockHz":1000000,"link":"swd","packId":pack.id
        }}))
        .unwrap(),
        Some(&path),
        || MockFirmware {
            state: state.clone(),
        },
        |_| panic!("unexpected query"),
    )
    .unwrap();
    let route = session.as_ref().unwrap().route;
    let transport = PointTransport {
        route,
        ..TEST_TRANSPORT
    };
    let arm = &mut session.as_mut().unwrap().arm;
    assert_eq!(arm.active_ap(), 7);
    arm_breakpoint_install(arm, 7007, 7, 3, 0x0800_0102, transport, false).unwrap();
    assert_eq!(arm.word(0xe000_2008).unwrap(), 0x8800_0101);
    let point = arm_points(7007)[0].1;
    let exchange = || MockFirmware {
        state: state.clone(),
    };
    let calls = state.lock().unwrap().extended_ports.len();
    assert!(recover_point(exchange(), 7007, 3, point, None).is_err());
    assert_eq!(state.lock().unwrap().extended_ports.len(), calls);
    assert_eq!(arm_points(7007).len(), 1);
    recover_point(exchange(), 7007, 3, point, route).unwrap();
    assert!(arm_points(7007).is_empty());
    assert_eq!(arm.word(0xe000_2008).unwrap(), 0);
    let state = state.lock().unwrap();
    assert!(!state.extended_ports.is_empty());
    assert!(state
        .extended_ports
        .iter()
        .all(|&port| port == 0x1_0000_3000));
    fs::remove_dir_all(dir).unwrap();
}
