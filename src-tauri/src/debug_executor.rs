// SPDX-License-Identifier: BSD-3-Clause
//! Serialized target execution. Only the adapter knows how to notify a WebView.
use super::*;
use crate::debug_engine::clean_step_past;

#[path = "stop_wait.rs"]
mod stop_wait;

// Owned by one USB session, committed before delivery. A snapshot covers
// the register file, captured RAM ranges and all PCs in the current chain.
#[derive(Serialize, Clone, Default)]
pub struct NativeSnapshot {
    #[serde(skip)]
    hart: u32,
    session: Option<serde_json::Value>,
    values: Vec<serde_json::Value>,
    messages: Vec<String>,
    debug: Option<crate::debug_image::Stop>,
    run_to: bool,
    source_completed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_notice: Option<String>,
    write_completed: bool,
    // DPC and instruction bits read from the target before retiring a store.
    writer: Option<(u32, u32, u8)>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    events: Vec<WriteEvent>,
    timed_out: bool,
    running_us: u64,
    session_id: u32,
    serial: u64,
    epoch: u64,
    watches: Vec<(u32, u8)>,
    continuable: bool,
    revision: u64,
    intermediate: Vec<u32>,
    skipped: Vec<u32>,
    accepted: bool,
    queue_us: u64,
    acquire_us: u64,
    work_us: u64,
    entered_ms: u64,
    completed_ms: u64,
    polls: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop_wait: Option<stop_wait::Observation>,
    watch_data: Vec<u8>,
    registers: Vec<u32>,
    stack: Option<Vec<u8>>,
    // Opcode and elapsed microseconds for each completed native exchange.
    timings: Vec<(u8, u64)>,
}

impl NativeSnapshot {
    fn current(&self, engine: &DebugEngine) -> bool {
        self.hart == engine.selected_hart()
            && engine.target == crate::debug_engine::Target::Halted
            && !engine.gdb_active()
            && !engine.programming
            && !engine.temporary
            && engine.revision == self.revision
            && engine.monitor_epoch == self.epoch
    }

    // STEP reads DCSR on the selected halted hart and verifies halt again
    // after execution. For plain instructions we need no pre-step PC unless
    // checking a predecessor or resolving an armed comparator.
    fn permits_direct_step(&self, session: u32, plan: &StepPlan) -> bool {
        self.session_id == session
            && self.registers.len() == 42
            && (self.continuable || self.source_completed)
            && plan.repeat.is_some()
            && plan.after.is_none()
            && plan.source.is_none()
            && plan.past.is_none()
    }

    fn extend(&self, after: u64, count: usize) -> Result<Vec<u32>, String> {
        if self.serial != after
            || !self.continuable
            || self.registers.len() != 42
            || self.intermediate.len() + 1 + count > 16
        {
            return Err("Step chain stopped".into());
        }
        let mut path = self.intermediate.clone();
        path.push(self.registers[32]);
        Ok(path)
    }
}

impl ActiveUsbHandle {
    pub(super) fn current_snapshot(&self) -> Option<&NativeSnapshot> {
        self.snapshot.as_ref().filter(|s| s.current(&self.engine))
    }
}

// IPC may deliver successors before their predecessors. Register interest
// before checking progress, then release the lock while waiting. Only the
// predecessor's committed stop can authorize the next batch.
async fn acquire(
    state: &ProbeXUsbState,
    session: u32,
    serial: u64,
    after: Option<u64>,
) -> Result<tokio::sync::MutexGuard<'_, Option<ActiveUsbHandle>>, String> {
    let Some(after) = after else {
        return Ok(state.active.lock().await);
    };
    if after == 0 || after >= serial {
        return Err("Invalid predecessor".into());
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    loop {
        let progress = state.progress.notified();
        let guard = state.active.lock().await;
        {
            let order = state.order()?;
            order.verify(session)?;
            if guard.is_none() || order.cancelled(session, serial, CaptureAction::Step) {
                return Err("Step chain cancelled".into());
            }
            if order.last_started >= after {
                if order.last_started != after {
                    return Err("Step chain superseded".into());
                }
                return Ok(guard);
            }
        }
        drop(guard);
        tokio::time::timeout_at(deadline, progress)
            .await
            .map_err(|_| "Missing step predecessor")?;
    }
}

fn decode_step_registers(data: &[u8]) -> Result<Vec<u32>, String> {
    crate::rv32::registers(data, crate::rv32::STOP)
}

#[test]
fn step_registers_require_complete_successful_rv32_batch() {
    let mut bytes = vec![42, 0];
    for n in 0u32..42 {
        bytes.extend_from_slice(&[0, 4]);
        bytes.extend_from_slice(&n.to_le_bytes());
    }
    assert_eq!(
        decode_step_registers(&bytes).unwrap(),
        (0..42).collect::<Vec<u32>>()
    );
    assert!(decode_step_registers(&bytes[..253]).is_err());
    bytes[248] = 1;
    assert!(decode_step_registers(&bytes).is_err());
    bytes[248..250].copy_from_slice(&[0, 8]);
    assert!(decode_step_registers(&bytes).is_err());
}

#[derive(serde::Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum CaptureAction {
    Step,
    Halt,
    RunTo,
    Reset,
    Resume,
    Monitor,
}

#[cfg(test)]
fn stopped(data: &[u8], limit: u8) -> Result<bool, String> {
    stopped_on(data, limit, 0)
}

fn stopped_on(data: &[u8], limit: u8, hart: u32) -> Result<bool, String> {
    if data.len() != 30
        || data[0] > 2
        || data[2] == 0
        || data[2] > limit
        || data[3] != 0
        || data[4..8] != hart.to_le_bytes()
    {
        return Err("Invalid WAIT_HART_STOP receipt".into());
    }
    if data[0] != 1 {
        return Ok(false);
    }
    if data[1] & 1 == 0 || data[12] & 1 == 0 || data[13] > 7 {
        return Err("Invalid hart stop evidence".into());
    }
    Ok(true)
}

// WAIT_STOP_SNAPSHOT, hart 0, depth 0. Validate both the envelope
// and the nested STOP_SNAPSHOT before using the return address.
fn caller_context(bytes: &[u8]) -> Result<(u32, u32, u32), String> {
    if bytes.len() != 45 || bytes[..4] != [0; 4] || bytes[8] & 1 == 0 || bytes[9..11] != [1, 0] {
        return Err("Expected halted hart 0 snapshot".into());
    }
    let data = &bytes[11..];
    let word = |i: usize| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
    if data[1] != 0 || u32::from(data[0]) != ((word(26) >> 6) & 7) {
        return Err("Invalid RV32 step-out evidence".into());
    }
    Ok((word(2), word(6), word(10)))
}

#[test]
fn step_out_requires_complete_consistent_stop() {
    let mut data = [0; 45];
    data[8] = 1;
    data[9] = 1;
    data[11] = 4;
    data[38] = 1;
    data[13] = 2;
    data[17] = 16;
    data[21] = 8;
    assert_eq!(caller_context(&data).unwrap(), (2, 16, 8));
    for len in 0..45 {
        assert!(caller_context(&data[..len]).is_err());
    }
    for i in [0, 8, 9, 10, 11, 12, 38] {
        let mut bad = data;
        bad[i] ^= 1;
        assert!(caller_context(&bad).is_err());
    }
}

fn check_hart(data: &[u8], hart: u32, require_halt: bool) -> Result<(), String> {
    if data.len() != 9 || data[..4] != hart.to_le_bytes() || (require_halt && data[8] & 1 == 0) {
        return Err("Unexpected RV32 hart status".into());
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub struct TemporaryPoint {
    address: u32,
    id: u32,
}

#[derive(serde::Deserialize)]
struct Rule {
    address: u32,
    hits: u32,
    reg: Option<u8>,
    condition: Option<(String, u32, u32)>,
    gate: Option<(String, u32, u32)>,
    slot: u8,
    fingerprint: [u8; 12],
}

fn matches_gate(value: u32, test: &Option<(String, u32, u32)>) -> Result<bool, String> {
    let Some((op, n, remainder)) = test else {
        return Ok(true);
    };
    Ok(match op.as_str() {
        "==" => value == *n,
        "!=" => value != *n,
        ">" => value > *n,
        "<" => value < *n,
        ">=" => value >= *n,
        "<=" => value <= *n,
        "%" if *n != 0 => value % n == *remainder,
        _ => return Err("Invalid breakpoint comparison".into()),
    })
}

#[derive(serde::Deserialize)]
struct PastPlan {
    id: u32,
    points: Vec<(u32, u8, [u8; 12])>,
}

impl PastPlan {
    fn args(&self, wait: &[u8]) -> Option<Vec<u8>> {
        if wait[13] != 2 {
            return None;
        }
        let pc = u32::from_le_bytes(wait[22..26].try_into().unwrap());
        let (_, slot, fingerprint) = self.points.iter().find(|p| p.0 == pc)?;
        let mut args = vec![*slot];
        args.extend_from_slice(&pc.to_le_bytes());
        args.extend_from_slice(fingerprint);
        Some(args)
    }
}

#[derive(serde::Deserialize)]
struct InstructionTarget {
    hart: u32,
    // Absent for register-only captures (no READV or no validated RAM map).
    memory: Option<String>,
    stack: bool,
}

impl InstructionTarget {
    fn permits(&self, addr: u32, size: u32) -> bool {
        self.memory
            .as_deref()
            .is_some_and(|map| session::cpu_span(map, self.hart, addr, size))
    }
}

#[derive(serde::Deserialize)]
struct EventPlan {
    #[serde(default)]
    extra: Vec<(u32, Option<u8>)>,
    value: Option<u32>,
    mask: Option<u32>,
    task: Option<u32>,
    sp_below: Option<u32>,
    limit: u32,
    condition: WriteCondition,
    current_tcb: Option<u32>,
}

#[derive(serde::Deserialize, Clone, Copy)]
enum WriteCondition {
    #[serde(rename = "any")]
    Any,
    #[serde(rename = "count")]
    Count,
    #[serde(rename = "after < before")]
    Decreased,
    #[serde(rename = "after > before")]
    Increased,
    #[serde(rename = "after != before")]
    Changed,
    #[serde(rename = "after == before")]
    Same,
}
impl WriteCondition {
    fn accepts(self, before: u32, after: u32) -> bool {
        match self {
            Self::Any => true,
            Self::Count => false,
            Self::Decreased => after < before,
            Self::Increased => after > before,
            Self::Changed => after != before,
            Self::Same => after == before,
        }
    }
}
#[derive(Clone, Serialize)]
struct WriteEvent {
    at_us: u64,
    address: u32,
    frames: Vec<serde_json::Value>,
    ra: u32,
    pc: u32,
    sp: u32,
    tcb: Option<u32>,
    before: u32,
    after: u32,
    matched: bool,
}

async fn read_scalar(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
    addr: u32,
    size: u8,
    timings: &mut Vec<(u8, u64)>,
) -> Result<u32, String> {
    let mut body = vec![1, 0, 0, 0, 0];
    body.extend_from_slice(&(addr & !3).to_le_bytes());
    body.push(1);
    let start = tokio::time::Instant::now();
    let data = state.exchange(h, 1, 0x3b, 0, &body, 1500).await?;
    timings.push((0x3b, start.elapsed().as_micros() as u64));
    let raw = u32::from_le_bytes(data.try_into().map_err(|_| "Incomplete monitor read")?);
    Ok((raw >> (8 * (addr % 4))) & (u32::MAX >> (8 * (4 - size))))
}
#[test]
fn unsigned_write_filters() {
    use WriteCondition::*;
    assert!(Decreased.accepts(u32::MAX, 0));
    assert!(Increased.accepts(1, 2));
    assert!(Same.accepts(7, 7));
    assert!(!Changed.accepts(7, 7));
    assert!(!Count.accepts(0, 1));
    assert!(Any.accepts(0, 0));
}

#[derive(serde::Deserialize, Default)]
pub struct StepPlan {
    #[serde(default)]
    memory: String,
    // Explicit temporary runs can also originate from a secondary hart.
    run_hart: Option<u32>,
    goal_revision: Option<u64>,
    goal_timeout_ms: Option<u64>,
    monitor: Option<EventPlan>,
    write_size: Option<u8>,
    // Unmanaged instruction plans bind all observations to the selected hart.
    instruction: Option<InstructionTarget>,
    // Image, step-into flag and first reserved trigger operation ID.
    source: Option<(u64, bool, u32)>,
    step_out: Option<u64>,
    after: Option<u64>,
    past: Option<PastPlan>,
    #[serde(default)]
    repeat: Option<usize>,
    #[serde(default)]
    first_id: u32,
    #[serde(default)]
    rules: Vec<Rule>,
    #[serde(skip)]
    line: Vec<u32>,
    #[serde(default)]
    watches: Vec<(u32, u8)>,
}

impl StepPlan {
    fn validate(&self) -> Result<(), String> {
        if self.instruction.is_some()
            && (self.repeat.is_none()
                || self.source.is_some()
                || self.step_out.is_some()
                || !self.rules.is_empty())
        {
            return Err("Invalid RV32 instruction plan".into());
        }
        if self.after.is_some() && self.repeat.is_none() {
            return Err("Only instruction batches can be chained".into());
        }
        if let Some(past) = &self.past {
            if past.id == 0
                || past.points.len() > 32
                || past.points.iter().any(|p| p.0 & 1 != 0)
                || (!self.rules.is_empty() && self.first_id <= past.id)
            {
                return Err("Invalid step-past plan".into());
            }
        }
        if !(1..=8).contains(&self.repeat.unwrap_or(1))
            || (self.repeat.is_some() && !self.line.is_empty())
        {
            return Err("Invalid instruction queue".into());
        }
        if self.rules.len() > 32
            || (!self.rules.is_empty()
                && (self.first_id == 0
                    || self.first_id > u32::MAX - 64
                    || self
                        .rules
                        .iter()
                        .any(|r| r.reg.is_some_and(|reg| reg > 31) || r.hits > u32::MAX - 65)))
        {
            return Err("Invalid breakpoint rules".into());
        }
        if self.line.len() > 12 || self.line.iter().any(|pc| pc & 1 != 0) {
            return Err("Invalid source step plan".into());
        }
        if self.watches.len() > 10
            || self
                .watches
                .iter()
                .any(|&(addr, size)| match &self.instruction {
                    Some(target) => size > 64 || !target.permits(addr, size.into()),
                    None => session::live_bus(&self.memory, addr, size).is_none(),
                })
        {
            return Err("Watch outside aligned target RAM".into());
        }
        Ok(())
    }

    fn readv(&self, sp: u32) -> (Vec<u8>, usize, usize) {
        let mut bytes = vec![0; 5];
        let mut append = |address: u32, length: u8| {
            bytes[0] += 1;
            bytes.extend_from_slice(&address.to_le_bytes());
            bytes.push(length);
        };
        let readable = if let Some(target) = &self.instruction {
            target.stack && sp != 0 && target.permits(sp, 256)
        } else {
            sp != 0 && session::cpu_span(&self.memory, self.run_hart.unwrap_or(0), sp, 256)
        };
        let stack_size = if readable {
            append(sp, 64);
            256
        } else {
            0
        };
        let mut total = stack_size;
        for &(addr, size) in &self.watches {
            append(addr, size / 4);
            total += usize::from(size);
        }
        (bytes, stack_size, total)
    }
}

fn trigger_request(action: u8, id: u32, hart: u32, args: &[u8]) -> Vec<u8> {
    let mut body = vec![action];
    body.extend_from_slice(&id.to_le_bytes());
    body.extend_from_slice(&hart.to_le_bytes());
    body.extend_from_slice(args);
    body
}

pub(super) fn removal_args(receipt: &[u8]) -> Result<Vec<u8>, String> {
    if receipt.len() != 36 || receipt[..2] != [0, 0] || receipt[3] != 1 || receipt[5] != 0 {
        return Err("Invalid trigger install receipt".into());
    }
    let mut args = vec![receipt[4], 1];
    args.extend_from_slice(&receipt[12..]);
    Ok(args)
}

pub(super) async fn trigger(
    state: &ProbeXUsbState,
    handle: &mut ActiveUsbHandle,
    action: u8,
    id: u32,
    args: &[u8],
    timings: &mut Vec<(u8, u64)>,
) -> Result<Vec<u8>, String> {
    let start = tokio::time::Instant::now();
    let hart = handle.engine.selected_hart();
    let request = trigger_request(action, id, hart, args);
    let response = state.exchange(handle, 1, 0x3a, 0, &request, 1500).await;
    timings.push((0x3a, start.elapsed().as_micros() as u64));
    let result = match response {
        // Query the firmware receipt cache. Never repeat a mutation.
        Err(e) if e == RPC_TIMEOUT => {
            let query = trigger_request(3, id, hart, &[]);
            let cached = state.exchange(handle, 1, 0x3a, 0, &query, 1500).await?;
            if action == 6 {
                handle.engine.commit(Control::StepPast, &request, &cached)?;
            }
            cached
        }
        other => other?,
    };
    // Only a complete RESOURCE_CONFLICT receipt with successful cleanup
    // authorizes Auto to fall back to a software breakpoint.
    if action == 1 && result.len() >= 12 && result[..2] == [7, 0] {
        return Err(super::TRIGGER_BANK_FULL.into());
    }
    if result.len() < 12 || result[..2] != [0, 0] {
        return Err(format!(
            "RV32 trigger action {action} failed: {:?}",
            result.get(..2)
        ));
    }
    Ok(result)
}

// A before-store trigger stops with DPC on the faulting instruction. Only
// retire a known RV32 integer store to the exact watched bytes, never a
// following instruction selected solely from the DCSR stop cause.
fn matching_store(word: u32, regs: &[u32], addr: u32, size: u8, andes: bool) -> Option<u32> {
    let (base, offset, width, len) = match word & 3 {
        // NDS.SWGP uses implicit x3, with signed imm[18:2] scattered
        // over bits 31, 8, 16:15, 19:17, 7, 30:25 and 11:9.
        3 if andes && word & 0x707f == 0x402b => {
            let imm = ((word as i32 >> 31) as u32 & !0x3ffff)
                | ((word >> 8 & 1) << 17)
                | ((word >> 15 & 3) << 15)
                | ((word >> 17 & 7) << 12)
                | ((word >> 7 & 1) << 11)
                | ((word >> 25 & 63) << 5)
                | (word >> 7 & 28);
            (3, imm, 4, 4)
        }
        3 if word & 0x7f == 0x23 => {
            let imm = (((word as i32 >> 25) << 5) as u32) | ((word >> 7) & 31);
            ((word >> 15) & 31, imm, 1u32 << ((word >> 12) & 7), 4)
        }
        2 if (word >> 13) & 7 == 6 => (2, ((word >> 7) & 3) << 6 | ((word >> 9) & 15) << 2, 4, 2), // C.SWSP
        0 if (word >> 13) & 7 == 6 => (
            8 + ((word >> 7) & 7),
            ((word >> 5) & 1) << 6 | ((word >> 10) & 7) << 3 | ((word >> 6) & 1) << 2,
            4,
            2,
        ), // C.SW
        _ => return None,
    };
    (width == u32::from(size) && regs.get(base as usize)?.wrapping_add(offset) == addr)
        .then_some(len)
}

#[test]
fn retire_only_a_matching_rv32_store() {
    let mut regs = [0u32; 42];
    regs[2] = 0x202710;
    assert_eq!(
        matching_store(0x006f_ce06, &regs, 0x20272c, 4, false),
        Some(2)
    );
    regs[2] = 0x208770;
    assert_eq!(matching_store(0xc72a, &regs, 0x2087fc, 4, false), Some(2));
    assert_eq!(matching_store(0xc72a, &regs, 0x2087f8, 4, false), None);
    assert_eq!(matching_store(0xc72a, &regs, 0x2087fc, 2, false), None);
    assert_eq!(matching_store(0x0001, &regs, 0x208770, 4, false), None);
    assert_eq!(
        matching_store(0xfea12e23, &regs, 0x20876c, 4, false),
        Some(4)
    );
    regs[8] = 0x201000;
    assert_eq!(matching_store(0xc040, &regs, 0x201004, 4, false), Some(2));
}

#[test]
fn swgp_requires_matching_isa_width_and_live_gp_address() {
    // Independent vectors disassembled with Andes GNU objdump.
    let mut regs = [0; 32];
    regs[3] = 0x100000;
    for (word, offset) in [
        (0xfeefcfab, -4),
        (0x8000402b, -262144),
        (0x7e0fcfab, 262140),
        (0x0000412b, 131072),
        (0x00e0482b, 16),
        (0x48e2c4ab, 40072),
    ] {
        let address = u32::wrapping_add_signed(regs[3], offset);
        assert_eq!(matching_store(word, &regs, address, 4, true), Some(4));
        assert_eq!(matching_store(word, &regs, address, 4, false), None);
        assert_eq!(matching_store(word, &regs, address, 2, true), None);
        assert_eq!(matching_store(word, &regs, address + 4, 4, true), None);
        assert_eq!(matching_store(word, &regs[..3], address, 4, true), None);
    }
    assert_eq!(
        matching_store(0x010027ab, &regs, regs[3] + 16, 4, true),
        None
    ); // LWGP
}

type Sample = (Vec<u32>, Option<Vec<u8>>, Vec<u8>);
async fn read(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
    op: u8,
    args: &[u8],
    timings: &mut Vec<(u8, u64)>,
) -> Result<Vec<u8>, String> {
    let start = tokio::time::Instant::now();
    let data = state.exchange(h, 1, op, 0, args, 1500).await?;
    timings.push((op, start.elapsed().as_micros() as u64));
    Ok(data)
}
async fn sample_stop(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
    plan: &StepPlan,
    timings: &mut Vec<(u8, u64)>,
) -> Result<Sample, String> {
    let batch = crate::rv32::batch(crate::rv32::STOP);
    let registers =
        decode_step_registers(&read(state, h, crate::rv32::REG_BATCH, &batch, timings).await?)?;
    let (readv, stack_size, total) = plan.readv(registers[2]);
    let mut bytes = if total > 0 {
        read(state, h, 0x3b, &readv, timings).await?
    } else {
        Vec::new()
    };
    if bytes.len() != total {
        return Err("Invalid DM_READV size".into());
    }
    let watch_data = bytes.split_off(stack_size);
    let stack = (stack_size != 0).then_some(bytes);
    Ok((registers, stack, watch_data))
}

// Evaluate from a single stop, requesting at most eight aligned RAM blocks.
// No MMIO reads, invented zero bytes or cross-stop cache entries.
async fn evaluate<T>(
    state: &ProbeXUsbState,
    h: &mut ActiveUsbHandle,
    sample: &Sample,
    plan: &StepPlan,
    hits: u32,
    timings: &mut Vec<(u8, u64)>,
    run: impl Fn(&crate::debug_eval::Context) -> Result<T, String>,
) -> Result<T, String> {
    let hart = h.engine.selected_hart();
    let image = state.images.current();
    let (regs, stack, watch) = sample;
    let stop = image.as_ref().map(|img| {
        img.stop(
            regs[32],
            std::array::from_fn(|i| Some(regs[i])),
            stack.as_deref().unwrap_or_default(),
        )
    });
    let mut extra: Vec<(u32, Vec<u8>)> = vec![];
    loop {
        let (result, missing) = {
            let mut memory = vec![];
            if let Some(data) = stack {
                memory.push((regs[2], data.as_slice()))
            }
            let mut bytes = watch.as_slice();
            for &(address, size) in &plan.watches {
                if bytes.len() < size as usize {
                    return Err("Missing watch bytes".into());
                }
                let (part, tail) = bytes.split_at(size as usize);
                memory.push((address, part));
                bytes = tail;
            }
            memory.extend(extra.iter().map(|(a, b)| (*a, b.as_slice())));
            let ctx = crate::debug_eval::Context {
                image: image.as_deref(),
                stop: stop.as_ref(),
                regs,
                hits,
                memory,
                missing: Default::default(),
            };
            (run(&ctx), ctx.missing.get())
        };
        let Some(addr) = missing else { return result };
        if extra.len() >= 8 {
            return result;
        }
        let Some(base) = session::expression_base(&plan.memory, hart, addr) else {
            return result;
        };
        if extra.iter().any(|(a, _)| *a == base) {
            return result;
        }
        let mut bytes = vec![1, 0, 0, 0, 0];
        bytes.extend_from_slice(&base.to_le_bytes());
        bytes.push(2);
        let data = read(state, h, 0x3b, &bytes, timings).await?;
        if data.len() != 8 {
            return Err("Short expression read".into());
        }
        extra.push((base, data));
    }
}
#[tauri::command]
pub async fn probex_evaluate(
    state: State<'_, ProbeXUsbState>,
    session_id: u32,
    image_id: u64,
    pc: u32,
    expr: String,
    batch: Option<(u64, Vec<String>)>,
    memory: Option<String>,
) -> Result<serde_json::Value, String> {
    let mut guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    state.images.get(image_id)?;
    let h = guard.as_mut().ok_or("USB closed")?;
    if !h.engine.halted()
        || h.engine.temporary
        || h.engine.programming
        || h.engine.gdb_active()
        || h.trace.is_some()
    {
        return Err("Expected idle halted session".into());
    }
    let hart = h.engine.selected_hart();
    // An explicit, known memory map lets evaluation work outside a managed
    // hart-0 workbench session (e.g. selected secondary hart on dual-core SoCs).
    let memory_map = match memory.filter(|map| session::known_map(map)) {
        Some(map) => map,
        None if h.workbench.enabled => h.workbench.memory.clone(),
        None => return Err("Missing target memory map".into()),
    };
    let (sample, plan) = match h.current_snapshot() {
        Some(s) => (
            (s.registers.clone(), s.stack.clone(), s.watch_data.clone()),
            StepPlan {
                memory: memory_map.clone(),
                run_hart: Some(hart),
                watches: s.watches.clone(),
                ..StepPlan::default()
            },
        ),
        None => {
            let plan = StepPlan {
                memory: memory_map.clone(),
                run_hart: Some(hart),
                ..StepPlan::default()
            };
            (sample_stop(&state, h, &plan, &mut vec![]).await?, plan)
        }
    };
    if sample.0.get(32) != Some(&pc) {
        return Err("Stop changed".into());
    }
    if let Some((revision, expressions)) = &batch {
        if *revision != h.engine.revision
            || !(1..=8).contains(&expressions.len())
            || expressions.iter().any(|e| e.chars().count() > 120)
        {
            return Err("Stale or invalid expression batch".into());
        }
    }
    let snapshot_blocks = plan.watches.len() + usize::from(sample.1.is_some());
    let value = evaluate(&state, h, &sample, &plan, 0, &mut vec![], |ctx| {
        let Some((_, expressions)) = &batch else {
            return ctx.eval(&expr);
        };
        // Use one native stop and share demand-loaded RAM blocks between expressions.
        let mut missing = None;
        let mut items = Vec::new();
        for expression in expressions {
            let mut value = ctx
                .eval_with_reads(expression)
                .map(|(mut value, blocks)| {
                    value["method"] = serde_json::json!(if blocks > snapshot_blocks {
                        "DM_READV"
                    } else if blocks > 0 {
                        "snapshot RAM"
                    } else {
                        "snapshot / ELF"
                    });
                    value
                })
                .unwrap_or_else(|error| serde_json::json!({"ok":false,"error":error}));
            if let Some(addr) = ctx.missing.take() {
                if session::expression_base(&memory_map, hart, addr).is_some() {
                    missing = Some(addr);
                }
            }
            value["expression"] = serde_json::json!(expression);
            items.push(value);
        }
        ctx.missing.set(missing);
        Ok(serde_json::Value::Array(items))
    })
    .await?;
    state.images.get(image_id)?;
    Ok(value)
}

fn timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) async fn execute(
    state: &ProbeXUsbState,
    action: CaptureAction,
    (session_id, serial): (u32, u64),
    point: Option<TemporaryPoint>,
    plan: Option<StepPlan>,
    mut on_running: Option<impl FnOnce(u64) + Send>,
    submitted: std::time::Instant,
) -> Result<Option<NativeSnapshot>, String> {
    use CaptureAction::*;
    let queue_us = submitted.elapsed().as_micros() as u64;
    let entered_ms = timestamp_ms();
    // Only continuous runs process conditional breakpoints and live watches.
    // All wait loops, including a Step promoted to RunTo, must observe cancellation.
    let monitoring = matches!(action, Resume | Monitor);
    if on_running.is_some() && action != Resume {
        return Err("Invalid resume intent".into());
    }
    let accepts_plan = matches!(action, Step | Monitor | Resume | RunTo);
    if plan.is_some() && !accepts_plan {
        return Err("Unexpected step plan".into());
    }
    let mut plan = plan.unwrap_or_default();
    if plan.run_hart.is_some() && (action != RunTo || plan.step_out.is_some()) {
        return Err("Unexpected temporary run hart".into());
    }
    if (!monitoring && !plan.rules.is_empty())
        || (action == Monitor && plan.past.is_some())
        || (action != Step
            && (!plan.line.is_empty() || !plan.watches.is_empty() || plan.repeat.is_some()))
    {
        return Err("Mismatched native plan".into());
    }
    if let Some((_, _, token)) = plan.source {
        if action != Step
            || plan.repeat.is_some()
            || token == 0
            || token == u32::MAX
            || plan.past.as_ref().is_some_and(|p| p.id >= token)
        {
            return Err("Invalid source intent".into());
        }
    }
    plan.validate()?;
    if (action == RunTo) != point.is_some()
        || point.as_ref().is_some_and(|p| {
            (plan.write_size.is_none() && p.address & 1 != 0)
                || p.id == 0
                || p.id == u32::MAX
                || plan.past.as_ref().is_some_and(|past| past.id >= p.id)
        })
    {
        return Err("Invalid capture arguments".into());
    }
    if action == Halt {
        let mut order = state.order()?;
        order.verify(session_id)?;
        order.halt = order.halt.max(serial);
    }
    let mut guard = Some(acquire(state, session_id, serial, plan.after).await?);
    let acquire_us = submitted.elapsed().as_micros() as u64 - queue_us;
    let intent = if plan.source.is_some() { RunTo } else { action };
    if !state.order()?.start(session_id, serial, intent)? {
        return if monitoring {
            Ok(None)
        } else {
            Err("Cancelled by HALT".into())
        };
    }
    let cancelled =
        || -> Result<bool, String> { Ok(state.order()?.cancelled(session_id, serial, intent)) };
    let handle = guard
        .as_deref_mut()
        .and_then(Option::as_mut)
        .ok_or("ProbeX USB 尚未打开")?;
    if action == Monitor
        && (handle.trace.is_some() || handle.engine.programming || handle.engine.gdb_active())
    {
        return Ok(None);
    }
    if handle.trace.is_some() {
        return Err("Trace active".into());
    }
    if handle.engine.programming || (handle.engine.gdb_active() && action != Halt) {
        return Err("Debug session busy".into());
    }
    if handle.engine.temporary && action != Halt {
        return Err("Temporary step active".into());
    }
    if let Some(m) = &plan.monitor {
        if m.extra.len() > 3
            || m.extra.iter().any(|&(a, size)| {
                session::Point::temporary_spec(a, size).is_err()
                    || (size.is_some()
                        && (plan.write_size.is_none()
                            || !session::cpu_span(
                                &plan.memory,
                                handle.engine.selected_hart(),
                                a & !3,
                                4,
                            )))
            })
            || (m.task.is_some() && m.current_tcb.is_none())
            || !handle.workbench.enabled
            || plan.goal_timeout_ms.is_none()
            || !(1..=1000).contains(&m.limit)
            || (plan.write_size.is_none() && m.limit != 1)
            || m.current_tcb.is_some_and(|a| {
                a % 4 != 0 || !session::cpu_span(&plan.memory, handle.engine.selected_hart(), a, 4)
            })
        {
            return Err("Invalid event monitor plan".into());
        }
    }
    if let Some(ms) = plan.goal_timeout_ms {
        if plan.goal_revision.is_none()
            || !(1..=if plan.monitor.is_some() && plan.write_size.is_none() {
                90000
            } else if plan.monitor.is_some() {
                30000
            } else {
                1200
            })
                .contains(&ms)
        {
            return Err("Invalid hardware goal timeout".into());
        }
    }
    if plan.write_size.is_some() && plan.goal_revision.is_none() {
        return Err("A write goal requires a stopped session".into());
    }
    if let Some(revision) = plan.goal_revision {
        if action != RunTo
            || plan.step_out.is_some()
            || handle.engine.revision != revision
            || handle.engine.target != crate::debug_engine::Target::Halted
            || !handle.workbench.unarmed()
            || plan.past.is_some()
        {
            return Err(
                "Hardware goal requires an unchanged halted session with no armed points".into(),
            );
        }
        if let Some(size) = plan.write_size {
            let address = point.as_ref().ok_or("Missing watch address")?.address;
            if !session::cpu_span(&plan.memory, handle.engine.selected_hart(), address & !3, 4)
                || !matches!(size, 1 | 2 | 4)
                || !address.is_multiple_of(size as u32)
            {
                return Err("Invalid write goal address or size".into());
            }
        }
    }
    let mut point = point;
    let managed = handle.workbench.enabled;
    let hart = plan
        .instruction
        .as_ref()
        .map_or(plan.run_hart.unwrap_or(0), |target| target.hart);
    if hart != handle.engine.selected_hart()
        || (plan.instruction.is_some() && (managed || action != Step))
    {
        return Err("Native plan does not match selected hart or session".into());
    }
    let mut messages = vec![];
    if managed {
        // Halt and reset take no client plan. Use the active session map for their snapshots.
        if !accepts_plan {
            plan.memory = handle.workbench.memory.clone();
        } else if plan.memory != handle.workbench.memory {
            return Err("Native plan memory map differs from session".into());
        }
        // Never accept comparator slots, hit counters or fingerprints from JS.
        if !plan.rules.is_empty() || plan.past.is_some() {
            return Err("Session owns trigger plans".into());
        }
        let points = handle.workbench.past();
        if !points.is_empty() && matches!(action, Step | Resume | RunTo) {
            plan.past = Some(PastPlan {
                id: handle.workbench.reserve(1)?,
                points,
            });
        }
        if let Some((_, _, token)) = plan.source.as_mut() {
            *token = handle.workbench.reserve(2)?;
        }
        if let Some(p) = point.as_mut() {
            p.id = handle
                .workbench
                .reserve(2 + 2 * plan.monitor.as_ref().map_or(0, |m| m.extra.len() as u32))?;
        }
        if monitoring {
            plan.first_id = handle.workbench.reserve(64)?;
        }
        plan.watches = handle.workbench.spans(state.images.current().as_deref());
        plan.validate()?;
    }
    let live_spans =
        if managed && monitoring && handle.workbench.live && !handle.workbench.cursor_armed() {
            handle
                .workbench
                .plan_spans(state.images.current().as_deref(), true)
        } else {
            Vec::new()
        };
    if managed {
        handle.workbench.restart_live();
    }
    let mut timings = Vec::with_capacity(4);
    let mut return_sp = None;
    let cursor_pc = if managed && action == Resume {
        handle.workbench.cursor_address()
    } else {
        None
    };
    // The scheduler can run another task at the same machine address. Sample
    // the kernel pointer only on a halted hart and only in validated RAM.
    let task_root = if managed
        && hart == 0
        && (plan.source.is_some() || plan.step_out.is_some() || cursor_pc.is_some())
    {
        state.images.current().and_then(|img| {
            let addr = img.task_pointer()?;
            session::cpu_span(&plan.memory, hart, addr, 4).then_some(addr)
        })
    } else {
        None
    };
    let mut owner = None;
    if let Some(root) = task_root.filter(|_| cursor_pc.is_some() || plan.step_out.is_some()) {
        let task = read_scalar(state, handle, root, 4, &mut timings).await?;
        if task != 0 && session::cpu_span(&plan.memory, hart, task, 4) {
            owner = Some((root, task));
        }
    }
    if let Some(id) = plan.step_out {
        let target = point.as_mut().ok_or("Missing step-out token")?;
        let image = state.images.get(id)?;
        let start = tokio::time::Instant::now();
        let receipt = state.exchange(handle, 1, 0x3e, 0, &[1, 0, 0], 1500).await?;
        timings.push((0x3e, start.elapsed().as_micros() as u64));
        let (pc, sp, ra) = caller_context(&receipt)?;
        // Only a matching committed stop may override the live link register.
        // CFI may locate the actual caller in a saved stack slot after a nested call.
        let prior = handle
            .current_snapshot()
            .filter(|s| {
                s.registers.get(32) == Some(&pc)
                    && s.registers.get(1) == Some(&ra)
                    && s.registers.get(2) == Some(&sp)
            })
            .and_then(|s| s.debug.as_ref())
            .filter(|s| s.id == id);
        // An intervening register read can invalidate the cached stop.
        // A nested handler's RA may still point at its own current PC.
        let fresh;
        let prior = if prior.is_none() && managed {
            let (regs, bytes, _) = sample_stop(state, handle, &plan, &mut timings).await?;
            if (regs[32], regs[2], regs[1]) != (pc, sp, ra) {
                return Err("Step-out context changed".into());
            }
            fresh = image.hart_stop(&regs, bytes.as_deref().unwrap_or_default());
            fresh.as_ref()
        } else {
            prior
        };
        return_sp = prior.and_then(|stop| stop.caller_sp());
        target.address = match prior {
            Some(stop) => stop.plan.out,
            None => image.plan(pc, Some(ra)).out,
        }
        .filter(|&addr| addr != pc || return_sp.is_some_and(|caller| caller > sp))
        .ok_or("无法确认调用者返回地址，已停止步出")?;
    }
    let mut intermediate = if let Some(after) = plan.after {
        handle
            .current_snapshot()
            .ok_or("Step predecessor unavailable")?
            .extend(after, plan.repeat.unwrap())?
    } else {
        Vec::new()
    };
    // Decide under the USB lock, before interrupt advances the stop epoch.
    // A write, ownership change or stale revision forces fresh stop evidence.
    let direct_step = action == Step
        && (handle.workbench.unarmed() || plan.instruction.is_some())
        && handle
            .current_snapshot()
            .is_some_and(|s| s.permits_direct_step(session_id, &plan));
    let prior_steps = intermediate.len();
    handle.engine.interrupt();
    let epoch = handle.engine.monitor_epoch;
    let session = handle.rx_broadcast.clone();
    if let Some(past) = plan.past.as_ref().filter(|_| action != Step) {
        let start = tokio::time::Instant::now();
        let wait = state
            .exchange(handle, 1, 0x0c, 0, &[4, 1, 0, 0, 0], 1500)
            .await?;
        timings.push((0x0c, start.elapsed().as_micros() as u64));
        if !stopped_on(&wait, 1, hart)? {
            return Err("Expected halted hart before resume".into());
        }
        if let Some(args) = past.args(&wait) {
            if cancelled()? {
                return Err("Cancelled before STEP_PAST".into());
            }
            trigger(state, handle, 6, past.id, &args, &mut timings).await?;
        }
    }
    let mut executed = 0;
    let mut skipped = Vec::new();
    let mut accepted = false;
    let mut polls = 0u64;
    let mut poll_index: Option<usize> = None;
    let mut stop_wait = None;
    let cursor = monitoring && handle.workbench.cursor_armed();
    macro_rules! rpc {
        ($op:expr, $body:expr) => {{
            let handle = guard
                .as_deref_mut()
                .and_then(Option::as_mut)
                .ok_or("USB closed")?;
            if !session.same_channel(&handle.rx_broadcast) || handle.trace.is_some() {
                return Err("USB session changed".into());
            }
            let start = tokio::time::Instant::now();
            let response = state.exchange(handle, 1, $op, 0, $body, 1500).await?;
            let elapsed = start.elapsed().as_micros() as u64;
            // Keep memory and IPC payload bounded even after hours running.
            if $op == 0x0c {
                polls += 1;
            }
            if let Some(index) = poll_index.filter(|_| $op == 0x0c) {
                if index == timings.len() {
                    timings.push((0x0c, elapsed));
                } else {
                    timings[index].1 += elapsed;
                }
            } else {
                timings.push(($op, elapsed));
            }
            response
        }};
    }
    if action == Step {
        // Only follow known instructions from the selected source line.
        // A different PC, a non-step stop cause or the step budget ends the loop.
        let mut source_call = None;
        let mut tail = None;
        let budget = if plan.source.is_some() {
            12
        } else {
            plan.repeat.unwrap_or(1)
        };
        if direct_step {
            if cancelled()? {
                return Err("Cancelled before STEP".into());
            }
            // exchange_packet commits only a halted receipt for the selected hart.
            rpc!(0x0a, &[1]);
            executed = 1;
        }
        // Later instructions still require a fresh PC and cause for the
        // trace and to stop a burst on an unexpected trap or trigger.
        let first_index = executed;
        for index in first_index..budget {
            if index > 0 && plan.source.is_some() && index >= plan.line.len() {
                break;
            }
            let wait = rpc!(0x0c, &[4, 1, 0, 0, 0]);
            if !stopped_on(&wait, 1, hart)? {
                return Err("Expected selected RV32 hart halted".into());
            }
            if cancelled()? {
                if plan.source.is_some() {
                    return Err("Source step cancelled".into());
                }
                break;
            }
            if let Some((id, into, token)) = plan.source.filter(|_| index == 0) {
                let pc = u32::from_le_bytes(wait[22..26].try_into().unwrap());
                let source = state.images.get(id)?.plan(pc, None);
                if !into {
                    tail = source.tail.map(|addr| (addr, token));
                }
                plan.line = source.line;
                if let Some((addr, target)) = source.call {
                    plan.line.push(addr);
                    if !into {
                        source_call = Some((addr, target, token));
                    }
                }
                plan.validate()?;
            }
            if index == 0 && plan.after.is_some() {
                let pc = u32::from_le_bytes(wait[22..26].try_into().unwrap());
                if wait[13] != 4 || intermediate.last() != Some(&pc) {
                    return Err("Step predecessor PC or stop cause changed".into());
                }
            }
            if plan.repeat.is_some() && index > 0 {
                if wait[13] != 4 {
                    break;
                }
                intermediate.push(u32::from_le_bytes(wait[22..26].try_into().unwrap()));
            }
            if let Some(&expected) = plan.line.get(index) {
                let pc = u32::from_le_bytes(wait[22..26].try_into().unwrap());
                if index == 0 && pc != expected {
                    return Err("Source PC changed".into());
                }
                // Single-step halts before the next fetch. Respect a user
                // breakpoint there even when DCSR still reports a step.
                if index > 0
                    && plan.source.is_some()
                    && plan
                        .past
                        .as_ref()
                        .is_some_and(|past| past.points.iter().any(|p| p.0 == pc))
                {
                    break;
                }
                if pc != expected || (index != 0 && wait[13] != 4) {
                    break;
                }
                if index > 0 {
                    intermediate.push(pc);
                }
            }
            let mut call = source_call.filter(|(pc, _, _)| plan.line.get(index) == Some(pc));
            let jump = tail.filter(|(pc, _)| plan.line.get(index) == Some(pc));
            if call.is_some() || jump.is_some() {
                let (pc, sp, ra) = caller_context(&rpc!(0x3e, &[1, 0, 0]))?;
                if Some(&pc) != plan.line.get(index) {
                    return Err("Source call site changed".into());
                }
                return_sp = Some(sp);
                if let Some((at, token)) = jump {
                    let img = state.images.get(plan.source.unwrap().0)?;
                    let verified = if let Some((reg, offset)) = img.indirect_jump(at) {
                        let data = rpc!(0x1c, &[1, 0, 4, reg, 0x10]);
                        if data.len() != 8 || data[..4] != [1, 0, 0, 4] {
                            return Err("Invalid jump register".into());
                        }
                        let dest = u32::from_le_bytes(data[4..].try_into().unwrap())
                            .wrapping_add_signed(offset)
                            & !1;
                        img.tail_entry(at, dest)
                    } else {
                        true
                    };
                    if !verified {
                        return_sp = None;
                    } else if !img.valid_return(ra) {
                        return Err("No verified tail caller".into());
                    }
                    if verified {
                        call = Some((at, ra, token));
                    }
                }
                if let Some(root) = task_root {
                    let h = guard
                        .as_deref_mut()
                        .and_then(Option::as_mut)
                        .ok_or("USB closed")?;
                    let task = read_scalar(state, h, root, 4, &mut timings).await?;
                    if task != 0 && session::cpu_span(&plan.memory, hart, task, 4) {
                        owner = Some((root, task));
                    }
                }
            }
            if let Some(past) = plan.past.as_ref().filter(|_| index == 0) {
                if let Some(args) = past.args(&wait) {
                    let handle = guard
                        .as_deref_mut()
                        .and_then(Option::as_mut)
                        .ok_or("USB closed")?;
                    trigger(state, handle, 6, past.id, &args, &mut timings).await?;
                    executed += 1;
                    if call.is_none() {
                        continue;
                    }
                }
            }
            if let Some((_, address, id)) = call {
                point = Some(TemporaryPoint { address, id });
                break;
            }
            // exchange_packet commits only a halted receipt for the selected hart.
            rpc!(0x0a, &[1]);
            executed += 1;
        }
    }
    let destination = point.as_ref().map(|p| p.address);
    let run_to = destination.is_some();
    let mut events = Vec::new();
    let started_at = tokio::time::Instant::now();
    let mut running_us = 0u64;
    let extra = plan
        .monitor
        .as_ref()
        .map(|m| m.extra.clone())
        .unwrap_or_default();
    let monitor_deadline = plan.monitor.as_ref().map(|_| {
        tokio::time::Instant::now() + Duration::from_millis(plan.goal_timeout_ms.unwrap())
    });
    let mut context_limit = false;
    let mut ambiguous_trigger = false;
    let mut user_stop = false;
    let (outcome, writer, write_completed, timed_out) = loop {
        let mut cleanup = if let Some(point) = point.as_mut() {
            if cancelled()? {
                return Err("Temporary run cancelled".into());
            }
            let handle = guard
                .as_deref_mut()
                .and_then(Option::as_mut)
                .ok_or("USB closed")?;
            let mut installed = Vec::new();
            let mut failure = None;
            for (index, (address, size)) in std::iter::once((point.address, plan.write_size))
                .chain(extra.iter().copied())
                .enumerate()
            {
                let args = session::Point::temporary_spec(address, size)?;
                // A source return may coincide with a user's address, including
                // a secondary location. Borrow it without owning its removal.
                if managed
                    && (plan.source.is_some() || plan.step_out.is_some())
                    && handle.workbench.armed_spec(&args)
                {
                    handle.engine.temporary = true;
                    continue;
                }
                let id = if index == 0 {
                    point.id
                } else {
                    point.id + index as u32
                };
                match trigger(state, handle, 1, id, &args, &mut timings).await {
                    Ok(receipt) => {
                        handle.engine.temporary = true;
                        match removal_args(&receipt) {
                            Ok(remove) => installed.push(remove),
                            Err(e) => {
                                failure = Some(format!("TEMPORARY_CLEANUP_REQUIRED: {e}"));
                                break;
                            }
                        }
                    }
                    Err(e) => {
                        failure = Some(format!(
                            "无法设置临时断点（已安装 {} / {}），请检查剩余硬件比较器或停用部分断点：{e}",
                            installed.len(),
                            extra.len() + 1
                        ));
                        break;
                    }
                }
            }
            Some((point.id + 1 + extra.len() as u32, installed, failure))
        } else {
            None
        };
        let mut timed_out = false;
        let mut running_since = None;
        let outcome: Result<_, String> = async {
            if let Some((_, _, Some(err))) = &cleanup {
                return Err(err.clone());
            }
            let action = if run_to { RunTo } else { action };
            match action {
                Step => {}
                Reset => {
                    let previous = rpc!(0x2c, &[1, 0, 0, 0, 0]);
                    let (mut body, id) = crate::debug_engine::reset_halt(&previous)?;
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
                    loop {
                        let receipt = rpc!(0x2c, &body);
                        if receipt[..4] != id.to_le_bytes() {
                            return Err("Wrong reset token".into());
                        }
                        if receipt[4] == 6 {
                            if receipt[8] & 3 != 1 {
                                return Err("Reset did not halt hart".into());
                            }
                            break;
                        }
                        if tokio::time::Instant::now() >= deadline {
                            return Err("Reset timed out".into());
                        }
                        body.truncate(5);
                        body[0] = 1;
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
                Halt => check_hart(&rpc!(0x08, &[]), hart, true)?,
                RunTo | Resume | Monitor => {
                    let temporary = action == RunTo;
                    if matches!(action, RunTo | Resume) {
                        if cancelled()? {
                            return Err("Cancelled by HALT".into());
                        }
                        check_hart(&rpc!(0x09, &[]), hart, false)?;
                    }
                    running_since = Some(tokio::time::Instant::now());
                    if let Some(channel) = on_running.take() {
                        // Notification only. Never wait for a render or a JS acknowledgement.
                        channel(serial);
                    }
                    let budget = plan
                        .goal_timeout_ms
                        .unwrap_or(if cursor { 10000 } else { 1200 });
                    let deadline = monitor_deadline.unwrap_or_else(|| {
                        tokio::time::Instant::now() + Duration::from_millis(budget)
                    });
                    let mut started = tokio::time::Instant::now();
                    poll_index = Some(timings.len());
                    let mut next_sample = started;
                    let schedule = stop_wait.insert(stop_wait::StopWait::new(temporary, cursor));
                    loop {
                        if cancelled()? {
                            return Ok(None);
                        }
                        let before = started.elapsed();
                        let limit = schedule.limit(before);
                        let wait = rpc!(0x0c, &[4, limit, 0, 0, 0]);
                        let halted = stopped_on(&wait, limit, hart)?;
                        if cancelled()? {
                            return Ok(None);
                        }
                        schedule.observed(before, started.elapsed(), limit, wait[2], halted);
                        if halted {
                            if let Some(t) = running_since.take() {
                                running_us += t.elapsed().as_micros() as u64;
                            }
                            let pc = u32::from_le_bytes(wait[22..26].try_into().unwrap());
                            // Only a confirmed execution trigger can auto-resume. Keep
                            // the lease bounded and yield the USB lock between hits.
                            if wait[13] != 2 {
                                break;
                            }
                            if managed
                                && (temporary || cursor)
                                && plan.monitor.is_none()
                                && plan.write_size.is_none()
                            {
                                let h = guard
                                    .as_deref_mut()
                                    .and_then(Option::as_mut)
                                    .ok_or("USB closed")?;
                                // Data and execution triggers share DCSR cause 2. Never
                                // step past a possible data hit or report completion.
                                if !h.workbench.execute_only() {
                                    ambiguous_trigger = true;
                                    break;
                                }
                                if temporary && h.workbench.hit(pc).is_some() {
                                    user_stop = true;
                                    accepted = true;
                                    break;
                                }
                            }
                            let guarded = managed
                                && (return_sp.is_some() || owner.is_some())
                                && (destination == Some(pc) || cursor_pc == Some(pc));
                            let mut foreign = false;
                            if guarded {
                                if let Some(expected) = return_sp {
                                    let (actual, sp, _) = caller_context(&rpc!(0x3e, &[1, 0, 0]))?;
                                    if actual != pc {
                                        return Err("Return stop changed".into());
                                    }
                                    foreign = sp != expected;
                                }
                                if let Some((root, task)) = owner {
                                    let h = guard
                                        .as_deref_mut()
                                        .and_then(Option::as_mut)
                                        .ok_or("USB closed")?;
                                    let now = read_scalar(state, h, root, 4, &mut timings).await?;
                                    if !session::cpu_span(&plan.memory, hart, now, 4) {
                                        context_limit = true;
                                        break;
                                    }
                                    foreign |= now != task;
                                }
                            }
                            if skipped.len() >= 64
                                || (foreign && tokio::time::Instant::now() >= deadline)
                            {
                                context_limit = foreign;
                                break;
                            }
                            let (slot, fingerprint) = if temporary {
                                if !foreign
                                    || plan
                                        .past
                                        .as_ref()
                                        .is_some_and(|p| p.points.iter().any(|pt| pt.0 == pc))
                                {
                                    break;
                                }
                                let remove = cleanup
                                    .as_ref()
                                    .and_then(|(_, r, _)| r.first())
                                    .ok_or("Missing return trigger")?;
                                (
                                    remove[0],
                                    remove[14..]
                                        .try_into()
                                        .map_err(|_| "Invalid return trigger")?,
                                )
                            } else if foreign {
                                let Some((_, slot, fp)) = plan
                                    .past
                                    .as_ref()
                                    .and_then(|p| p.points.iter().find(|pt| pt.0 == pc))
                                else {
                                    break;
                                };
                                (*slot, *fp)
                            } else if managed {
                                let h = guard
                                    .as_deref_mut()
                                    .and_then(Option::as_mut)
                                    .ok_or("USB closed")?;
                                let Some((point, slot, fingerprint)) = h.workbench.hit(pc) else {
                                    break;
                                };
                                if !point.requires_eval() {
                                    accepted = true;
                                    break;
                                }
                                let sample = sample_stop(state, h, &plan, &mut timings).await?;
                                if sample.0[32] != pc || (sample.0[41] >> 6) & 7 != 2 {
                                    return Err("Breakpoint evidence changed".into());
                                }
                                match evaluate(
                                    state,
                                    h,
                                    &sample,
                                    &plan,
                                    point.hit_count,
                                    &mut timings,
                                    |ctx| point.decide(ctx),
                                )
                                .await
                                {
                                    Ok((false, log)) => {
                                        if let Some(line) = log {
                                            messages.push(line)
                                        }
                                    }
                                    decision => {
                                        if let Err(err) = decision {
                                            messages.push(format!("断点条件求值错误: {err}"))
                                        }
                                        accepted = true;
                                        return Ok(Some(sample));
                                    }
                                }
                                (slot, fingerprint)
                            } else {
                                let Some(rule) = plan.rules.iter_mut().find(|r| r.address == pc)
                                else {
                                    break;
                                };
                                rule.hits += 1;
                                let value = if let Some(reg) = rule.reg {
                                    let data = rpc!(0x1c, &[1, 0, 4, reg, 0x10]);
                                    if data.len() != 8 || data[..4] != [1, 0, 0, 4] {
                                        return Err("Bad condition register".into());
                                    }
                                    u32::from_le_bytes(data[4..].try_into().unwrap())
                                } else {
                                    rule.hits
                                };
                                if matches_gate(value, &rule.condition)?
                                    && matches_gate(rule.hits, &rule.gate)?
                                {
                                    accepted = true;
                                    break;
                                }
                                (rule.slot, rule.fingerprint)
                            };
                            if cancelled()? {
                                return Ok(None);
                            }
                            let mut args = vec![slot];
                            args.extend_from_slice(&pc.to_le_bytes());
                            args.extend_from_slice(&fingerprint);
                            let handle = guard
                                .as_deref_mut()
                                .and_then(Option::as_mut)
                                .ok_or("USB closed")?;
                            let token = if temporary {
                                // STEP_PAST must precede removal in the probe's
                                // operation sequence. Always keep cleanup reserved,
                                // even when the step fails or gets cancelled.
                                let (id, removals, _) =
                                    cleanup.as_mut().ok_or("Missing return trigger")?;
                                let next = handle.workbench.reserve(1 + removals.len() as u32)?;
                                *id = next + 1;
                                next
                            } else {
                                plan.first_id + skipped.len() as u32
                            };
                            let receipt =
                                trigger(state, handle, 6, token, &args, &mut timings).await?;
                            if !clean_step_past(&receipt, slot) {
                                return Err("STEP_PAST failed".into());
                            }
                            skipped.push(pc);
                            if cancelled()? {
                                return Ok(None);
                            }
                            check_hart(&rpc!(0x09, &[]), hart, false)?;
                            // A skipped conditional stop starts a new execution interval.
                            started = tokio::time::Instant::now();
                            *schedule = stop_wait::StopWait::new(temporary, cursor);
                            running_since = Some(started);
                        }
                        // WAIT confirmed a running hart. DM_READV uses the program
                        // buffer, so only use SBA here. Yield between every span.
                        if !live_spans.is_empty()
                            && !halted
                            && tokio::time::Instant::now() >= next_sample
                        {
                            next_sample = tokio::time::Instant::now() + Duration::from_millis(50);
                            let mut bytes = Vec::new();
                            for &(addr, len) in &live_spans {
                                drop(guard.take());
                                guard = Some(state.active.lock().await);
                                let h = guard
                                    .as_deref_mut()
                                    .and_then(Option::as_mut)
                                    .ok_or("USB closed")?;
                                if cancelled()?
                                    || !session.same_channel(&h.rx_broadcast)
                                    || h.engine.monitor_epoch != epoch
                                {
                                    return Ok(None);
                                }
                                let bus = session::live_bus(&h.workbench.memory, addr, len)
                                    .ok_or("Invalid live watch range")?;
                                let mut req = [4, len / 4, 0, 0, 0, 0, 0, 0, 0, 0, 0];
                                req[3..7].copy_from_slice(&bus.to_le_bytes());
                                match state.exchange(h, 1, 0x27, 0, &req, 50).await {
                                    Ok(data) if data.len() == len as usize => bytes.extend(data),
                                    _ => {
                                        h.workbench.record_live(None);
                                        bytes.clear();
                                        next_sample = tokio::time::Instant::now()
                                            + Duration::from_millis(250);
                                        break;
                                    }
                                }
                            }
                            if !bytes.is_empty() {
                                let h = guard
                                    .as_deref_mut()
                                    .and_then(Option::as_mut)
                                    .ok_or("USB closed")?;
                                let values = h.workbench.values(
                                    &live_spans,
                                    &bytes,
                                    state.images.current().as_deref(),
                                );
                                h.workbench.record_live(Some(values));
                            }
                        }
                        if (temporary || cursor) && tokio::time::Instant::now() >= deadline {
                            timed_out = true;
                            if let Some(t) = running_since.take() {
                                running_us += t.elapsed().as_micros() as u64;
                            }
                            check_hart(&rpc!(0x08, &[]), hart, true)?;
                            break;
                        }
                        // Allow an explicit HALT or disconnect between status reads.
                        drop(guard.take());
                        let released = tokio::time::Instant::now();
                        let elapsed = started.elapsed();
                        let mut delay = schedule.delay(elapsed, elapsed.saturating_sub(before));
                        if !live_spans.is_empty() {
                            delay = delay.min(next_sample.saturating_duration_since(released));
                        }
                        if temporary {
                            delay = delay.min(deadline.saturating_duration_since(released));
                        }
                        if delay.is_zero() {
                            tokio::task::yield_now().await;
                        } else {
                            tokio::time::sleep(delay).await;
                        }
                        guard = Some(state.active.lock().await);
                        schedule.gap(released.elapsed());
                        if guard
                            .as_deref()
                            .and_then(Option::as_ref)
                            .map(|h| h.engine.monitor_epoch)
                            != Some(epoch)
                        {
                            return Ok(None);
                        }
                    }
                }
            }
            let handle = guard
                .as_deref_mut()
                .and_then(Option::as_mut)
                .ok_or("USB closed")?;
            if run_to && cancelled()? {
                return Ok(None);
            }
            let sample = sample_stop(state, handle, &plan, &mut timings).await?;
            Ok(Some(sample))
        }
        .await;
        if let Some((id, removals, failure)) = cleanup {
            let handle = guard
                .as_deref_mut()
                .and_then(Option::as_mut)
                .filter(|h| session.same_channel(&h.rx_broadcast))
                .ok_or("USB session changed before temporary breakpoint cleanup")?;
            // A monitor cancellation has no separate HALT command. Do not
            // leave the target running after removing its only stop condition.
            let stop_here = {
                let order = state.order()?;
                order.session == session_id
                    && serial <= order.cancelled_monitor
                    && serial >= order.halt
            };
            let halt = if stop_here && handle.engine.target == crate::debug_engine::Target::Running
            {
                state
                    .exchange(handle, 1, 0x08, 0, &[], 1500)
                    .await
                    .and_then(|data| check_hart(&data, hart, true))
            } else {
                Ok(())
            };
            let mut cleanup_error = failure.filter(|e| e.starts_with("TEMPORARY_CLEANUP_REQUIRED"));
            for (index, remove) in removals.iter().rev().enumerate() {
                if let Err(e) =
                    trigger(state, handle, 2, id + index as u32, remove, &mut timings).await
                {
                    cleanup_error = Some(e);
                }
            }
            if let Some(e) = cleanup_error {
                return Err(format!("TEMPORARY_CLEANUP_REQUIRED: {e}"));
            }
            handle.engine.temporary = false;
            halt?;
        }
        let outcome = outcome?;
        // A cancelled source step must not use the delivery channel's missing
        // snapshot recovery. Cleanup always runs before cancellation is reported.
        if (run_to || plan.source.is_some()) && (outcome.is_none() || cancelled()?) {
            return Err("Temporary run cancelled".into());
        }
        let mut writer = None;
        let mut write_completed = false;
        let mut outcome = outcome;
        if let (Some(size), Some(addr), Some((regs, stack, _))) =
            (plan.write_size, destination, &outcome)
        {
            let pc = regs[32];
            let base = pc & !3;
            let words = if pc & 2 != 0 { 2 } else { 1 };
            if !timed_out
                && !extra.contains(&(pc, None))
                && (regs[41] >> 6) & 7 == 2
                && session::instruction_span(&plan.memory, hart, base, words * 4)
            {
                let mut readv = vec![1, 0, 0, 0, 0];
                readv.extend_from_slice(&base.to_le_bytes());
                readv.push(words as u8);
                let bytes = rpc!(0x3b, &readv);
                let offset = (pc - base) as usize;
                let word = u32::from_le_bytes(
                    bytes
                        .get(offset..offset + 4)
                        .ok_or("Short store read")?
                        .try_into()
                        .unwrap(),
                );
                let andes = word & 0x7f == 0x2b
                    && state
                        .images
                        .current()
                        .is_some_and(|image| image.matches_andes_word(pc, word));
                // A wider watched field may also be written one byte at a time.
                // Keep the existing changed-local contract exact.
                let mut writes = std::iter::once((addr, size))
                    .chain(extra.iter().filter_map(|&(a, s)| s.map(|v| (a, v))));
                if let Some((addr, size, width, len)) = writes.find_map(|(addr, size)| {
                    [1, 2, 4]
                        .into_iter()
                        .filter(|&w| w == size || (plan.goal_timeout_ms.is_some() && w < size))
                        .find_map(|w| {
                            matching_store(word, regs, addr, w, andes)
                                .map(|len| (addr, size, w, len))
                        })
                }) {
                    writer = Some((pc, if len == 2 { word & 0xffff } else { word }, width));
                    if cancelled()? {
                        return Err("Cancelled before watched store".into());
                    }
                    let before = if plan.monitor.is_some() {
                        let h = guard
                            .as_deref_mut()
                            .and_then(Option::as_mut)
                            .ok_or("USB closed")?;
                        Some(read_scalar(state, h, addr, size, &mut timings).await?)
                    } else {
                        None
                    };
                    if cancelled()? {
                        return Err("Cancelled before watched store".into());
                    }
                    rpc!(0x0a, &[1]);
                    let h = guard
                        .as_deref_mut()
                        .and_then(Option::as_mut)
                        .ok_or("USB closed")?;
                    let sample = sample_stop(state, h, &plan, &mut timings).await?;
                    write_completed = (sample.0[41] >> 6) & 7 == 4
                        && sample.0[32] == pc.wrapping_add(len)
                        && !cancelled()?;
                    if let (true, Some(m), Some(before)) = (write_completed, &plan.monitor, before)
                    {
                        let after = read_scalar(state, h, addr, size, &mut timings).await?;
                        let tcb = if let Some(ptr) = m.current_tcb {
                            Some(read_scalar(state, h, ptr, 4, &mut timings).await?)
                        } else {
                            None
                        };
                        let mask = m.mask.unwrap_or(u32::MAX);
                        let matched = m.condition.accepts(before & mask, after & mask)
                            && m.value.is_none_or(|v| v & mask == after & mask)
                            && m.task.is_none_or(|t| Some(t) == tcb)
                            && m.sp_below.is_none_or(|base| regs[2] < base);
                        let frames = state
                            .images
                            .current()
                            .map(|image| {
                                image
                                    .stop(
                                        pc,
                                        std::array::from_fn(|i| regs.get(i).copied()),
                                        stack.as_deref().unwrap_or_default(),
                                    )
                                    .trace_frames()
                            })
                            .unwrap_or_default();
                        events.push(WriteEvent {
                            frames,
                            address: addr,
                            ra: regs[1],
                            at_us: started_at.elapsed().as_micros() as u64,
                            pc,
                            sp: regs[2],
                            tcb,
                            before,
                            after,
                            matched,
                        });
                        if !matched && events.len() < m.limit as usize {
                            if tokio::time::Instant::now() >= monitor_deadline.unwrap() {
                                timed_out = true;
                            } else {
                                point.as_mut().unwrap().id =
                                    h.workbench.reserve(2 + 2 * extra.len() as u32)?;
                                continue;
                            }
                        }
                    }
                    outcome = Some(sample);
                }
            }
        }
        break (outcome, writer, write_completed, timed_out);
    };
    let (registers, stack, watch_data) = match outcome {
        Some(result) => result,
        None if skipped.is_empty() => return Ok(None),
        None => (vec![], None, vec![]),
    };
    if managed && !registers.is_empty() && (monitoring || matches!(action, Halt | Reset)) {
        let h = guard
            .as_deref_mut()
            .and_then(Option::as_mut)
            .filter(|h| session.same_channel(&h.rx_broadcast))
            .ok_or("USB session changed")?;
        if let Err(e) = session::retire_temporary(state, h).await {
            h.engine.temporary = true;
            return Err(format!("TEMPORARY_CLEANUP_REQUIRED: {e}"));
        }
    }
    // Preserve the fixed wire snapshot. Extend only the native unwinder's
    // window when an interrupt frame may straddle the first 256 bytes.
    let mut extended = Vec::new();
    if managed
        && stack.is_some()
        && registers.get(38).is_some_and(|cause| cause >> 31 == 1)
        && session::cpu_span(&plan.memory, hart, registers[2], 512)
    {
        let mut request = vec![1, 0, 0, 0, 0];
        request.extend_from_slice(&(registers[2] + 256).to_le_bytes());
        request.push(64);
        let extra = rpc!(0x3b, &request);
        if extra.len() == 256 {
            extended.extend_from_slice(stack.as_deref().unwrap_or_default());
            extended.extend(extra);
        }
    }
    let revision = guard
        .as_deref()
        .and_then(Option::as_ref)
        .filter(|h| session.same_channel(&h.rx_broadcast))
        .map(|h| h.engine.revision)
        .unwrap_or_default();
    let stop_notice = if ambiguous_trigger {
        Some("硬件触发，观察点与执行断点无法区分，已暂停")
    } else if context_limit {
        Some("已暂停，未确认原任务或递归层级")
    } else if timed_out && cursor {
        Some("运行到光标超时，目标已暂停")
    } else if timed_out {
        Some("临时运行超时，目标已暂停")
    } else {
        None
    }
    .map(str::to_owned);
    let source_completed = !context_limit
        && !ambiguous_trigger
        && !user_stop
        && !timed_out
        && (plan.source.is_some() || plan.step_out.is_some())
        && !cancelled()?
        && registers.get(41).is_some_and(|dcsr| {
            let cause = (dcsr >> 6) & 7;
            match destination {
                Some(addr) => cause == 2 && registers.get(32) == Some(&addr),
                None => cause == 4,
            }
        });
    let workbench = guard
        .as_deref()
        .and_then(Option::as_ref)
        .filter(|h| managed && session.same_channel(&h.rx_broadcast))
        .map(|h| &h.workbench);
    let snapshot = NativeSnapshot {
        hart,
        session: workbench.map(|w| w.snapshot()),
        values: workbench
            .map(|w| {
                w.values(
                    &plan.watches,
                    &watch_data,
                    state.images.current().as_deref(),
                )
            })
            .unwrap_or_default(),
        messages,
        source_completed,
        stop_notice,
        write_completed,
        writer,
        events,
        running_us,
        timed_out,
        run_to,
        debug: state.images.current().and_then(|img| {
            img.hart_stop(
                &registers,
                if extended.is_empty() {
                    stack.as_deref().unwrap_or_default()
                } else {
                    &extended
                },
            )
        }),
        session_id,
        serial,
        epoch,
        watches: plan.watches,
        continuable: action == Step
            && plan.repeat == Some(executed)
            && intermediate.len() + 1 == prior_steps + executed
            && registers.get(41).is_some_and(|dcsr| (dcsr >> 6) & 7 == 4)
            && !cancelled()?,
        revision,
        intermediate,
        skipped,
        accepted,
        registers,
        stack,
        timings,
        queue_us,
        acquire_us,
        work_us: submitted.elapsed().as_micros() as u64 - queue_us - acquire_us,
        entered_ms,
        completed_ms: timestamp_ms(),
        polls,
        stop_wait: stop_wait.map(|w| w.stats),
        watch_data,
    };
    if snapshot.registers.len() == 42 {
        let handle = guard
            .as_deref_mut()
            .and_then(Option::as_mut)
            .filter(|h| session.same_channel(&h.rx_broadcast))
            .ok_or("USB session changed before snapshot commit")?;
        // A HALT may interrupt a temporary breakpoint or GDB lease. It
        // returns a receipt but cannot establish a reusable workbench stop.
        if snapshot.current(&handle.engine) {
            handle.snapshot = Some(snapshot.clone());
        }
    }
    Ok(Some(snapshot))
}

#[test]
fn monitor_requires_valid_stop_and_hart_evidence() {
    let mut data = [0; 30];
    data[2] = 1;
    assert!(!stopped(&data, 1).unwrap());
    data[0] = 1;
    assert!(stopped(&data, 1).is_err());
    data[1] = 1;
    data[12] = 1;
    assert!(stopped(&data, 1).unwrap());
    data[4] = 1;
    assert!(stopped(&data, 1).is_err());
    assert!(stopped(&[], 1).is_err());
    assert!(check_hart(&[0; 9], 0, true).is_err());
}

#[test]
fn native_plan_limits_and_fingerprints() {
    let mut plan = StepPlan {
        memory: "hpm5151".into(),
        line: vec![0x80000000, 0x80000002],
        watches: vec![(0x21fffc, 4)],
        ..Default::default()
    };
    plan.validate().unwrap();
    let (body, stack, total) = plan.readv(0x210000);
    assert_eq!((stack, total), (256, 260));
    assert_eq!(
        body,
        [2, 0, 0, 0, 0, 0, 0, 0x21, 0, 64, 0xfc, 0xff, 0x21, 0, 1]
    );
    assert_eq!(plan.readv(0xf4001800).2, 4);
    for span in [(0xf4001800, 4), (0x21fffc, 8), (0x200001, 4), (0x200000, 0)] {
        plan.watches = vec![span];
        assert!(plan.validate().is_err());
    }
    plan.watches.clear();
    plan.line = vec![2; 13];
    assert!(plan.validate().is_err());
    let mut receipt = [0; 36];
    assert!(removal_args(&receipt).is_err());
    receipt[3] = 1;
    receipt[4] = 2;
    receipt[35] = 9;
    let remove = removal_args(&receipt).unwrap();
    assert_eq!(&remove[..2], &[2, 1]);
    assert_eq!(&remove[2..], &receipt[12..]);
    assert_eq!(trigger_request(2, 7, 0, &remove).len(), 35);
}

#[test]
fn gate_and_queue_limits() {
    let test = |op: &str, n, rem| Some((op.to_string(), n, rem));
    assert!(matches_gate(13, &test("%", 5, 3)).unwrap());
    assert!(!matches_gate(12, &test("%", 5, 3)).unwrap());
    assert!(matches_gate(12, &test("%", 0, 0)).is_err());
    assert!(matches_gate(0x8000_0000, &test(">", 10, 0)).unwrap());
    assert!(matches_gate(1, &test("==", 1, 0)).unwrap());
    assert!(matches_gate(1, &test("??", 0, 0)).is_err());
    for repeat in [0, 9] {
        assert!(StepPlan {
            repeat: Some(repeat),
            ..Default::default()
        }
        .validate()
        .is_err());
    }
    assert!(StepPlan {
        repeat: Some(8),
        ..Default::default()
    }
    .validate()
    .is_ok());
    let mut receipt = [0; 20];
    receipt[2..6].copy_from_slice(&[1, 2, 3, 1]);
    receipt[17] = 1;
    assert!(clean_step_past(&receipt, 3));
    assert!(!clean_step_past(&receipt, 2));
    receipt[1] = 1;
    assert!(!clean_step_past(&receipt, 3));
}

#[test]
fn native_snapshot_requires_same_halted_generation() {
    use crate::debug_engine::Target;
    let mut engine = DebugEngine::default();
    engine.target = Target::Halted;
    let snapshot = NativeSnapshot::default();
    assert!(snapshot.current(&engine));
    engine.temporary = true;
    assert!(!snapshot.current(&engine));
    engine.temporary = false;
    let lease = engine.claim_gdb().unwrap();
    assert!(!snapshot.current(&engine));
    drop(lease);
    assert!(!snapshot.current(&engine));
    let next = NativeSnapshot {
        epoch: engine.monitor_epoch,
        ..Default::default()
    };
    engine.begin(Control::Step).unwrap();
    assert!(!next.current(&engine));
    engine.target = Target::Halted;
    assert!(!next.current(&engine));
}

#[test]
fn only_the_exact_successful_predecessor_can_extend_a_bounded_path() {
    let mut snapshot = NativeSnapshot {
        serial: 12,
        continuable: true,
        registers: vec![0; 42],
        intermediate: (1..8).collect(),
        ..Default::default()
    };
    snapshot.registers[32] = 8;
    assert_eq!(snapshot.extend(12, 8).unwrap(), (1..=8).collect::<Vec<_>>());
    assert!(snapshot.extend(11, 1).is_err());
    assert!(snapshot.extend(12, 9).is_err());
    snapshot.continuable = false;
    assert!(snapshot.extend(12, 1).is_err());
    assert!(StepPlan {
        after: Some(12),
        line: vec![2],
        ..Default::default()
    }
    .validate()
    .is_err());
}

// PX01: 32-byte LE header, changed-word bitmap, packed u32 values, UTF-8 metadata.
// A delta is legal only against the exact receipt acknowledged by this request.
// Concurrent requests may therefore independently produce complete keyframes.
#[derive(Default)]
pub(super) struct Encoder {
    last: Option<(u32, u64, Vec<u32>)>,
    metadata: Vec<u8>,
}
impl Encoder {
    pub(super) fn encode(&mut self, mut s: NativeSnapshot, ack: Option<u64>) -> Vec<u8> {
        let start = std::time::Instant::now();
        let mut words = std::mem::take(&mut s.registers);
        let stack = s.stack.take().unwrap_or_default();
        let watches = std::mem::take(&mut s.watch_data);
        for bytes in [&stack, &watches] {
            words.extend(
                bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .copied()
                    .map(u32::from_le_bytes),
            );
        }
        let base = self.last.as_ref().filter(|(session, id, old)| {
            *session == s.session_id && Some(*id) == ack && old.len() == words.len()
        });
        let mut out = Vec::with_capacity(1024);
        out.extend_from_slice(b"PX01");
        out.extend_from_slice(&s.session_id.to_le_bytes());
        out.extend_from_slice(&s.serial.to_le_bytes());
        out.extend_from_slice(&base.map_or(0, |(_, id, _)| *id).to_le_bytes());
        out.extend_from_slice(&(stack.len() as u16).to_le_bytes());
        out.extend_from_slice(&(watches.len() as u16).to_le_bytes());
        out.resize(32 + words.len().div_ceil(8), 0);
        for (i, word) in words.iter().enumerate() {
            if base.is_none_or(|(_, _, old)| old[i] != *word) {
                out[32 + i / 8] |= 1 << (i % 8);
                out.extend_from_slice(&word.to_le_bytes());
            }
        }
        let metadata = serde_json::to_vec(&s).expect("serializable snapshot");
        let pos = out.len();
        if base.is_some() && metadata.len() < 32768 && self.metadata.len() < 32768 {
            encode_metadata(&self.metadata, &metadata, &mut out);
        }
        if pos == out.len() || out.len() - pos >= metadata.len() {
            out.truncate(pos);
            out.extend_from_slice(&metadata);
        }
        self.metadata = metadata;
        out[28..32].copy_from_slice(&(start.elapsed().as_micros() as u32).to_le_bytes());
        self.last = Some((s.session_id, s.serial, words));
        out
    }
}

// Repeated DWARF frames can exceed Tauri's 1 KiB direct channel limit.
// Index eight-byte slices of the acknowledged UTF-8 document. Each run is
// either literal bytes or a copy from that document, never from output.
fn encode_metadata(old: &[u8], new: &[u8], out: &mut Vec<u8>) {
    let mut index = std::collections::HashMap::with_capacity(old.len() / 4);
    for (pos, key) in old.windows(8).enumerate().step_by(4) {
        index.insert(key, pos);
    }
    out.push(0); // complete metadata starts with '{'
    out.extend_from_slice(&(new.len() as u16).to_le_bytes());
    let literal = |out: &mut Vec<u8>, bytes: &[u8]| {
        if !bytes.is_empty() {
            out.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(bytes);
        }
    };
    let (mut start, mut i) = (0, 0);
    while i + 8 <= new.len() {
        let Some(&offset) = index.get(&new[i..i + 8]) else {
            i += 1;
            continue;
        };
        let len = 8 + old[offset + 8..]
            .iter()
            .zip(&new[i + 8..])
            .take_while(|(a, b)| a == b)
            .count();
        literal(out, &new[start..i]);
        out.extend_from_slice(&(0x8000 | len as u16).to_le_bytes());
        out.extend_from_slice(&(offset as u16).to_le_bytes());
        i += len;
        start = i;
    }
    literal(out, &new[start..]);
}

#[test]
fn delta_requires_acknowledged_base_in_same_session() {
    let mut enc = Encoder::default();
    let mut s = NativeSnapshot {
        serial: 1,
        session_id: 7,
        registers: vec![0; 42],
        stack: Some(vec![0; 256]),
        watches: vec![(0x200000, 4)],
        watch_data: vec![0; 4],
        ..Default::default()
    };
    let first = enc.encode(s.clone(), None);
    assert_eq!(&first[..4], b"PX01");
    assert_eq!(&first[16..24], &[0; 8]);
    s.serial = 2;
    s.registers[32] = 0x1234;
    s.stack.as_mut().unwrap()[0] = 4;
    s.watch_data[3] = 8;
    let delta = enc.encode(s.clone(), Some(1));
    assert_eq!(&delta[16..24], &1u64.to_le_bytes());
    assert_eq!(delta[32 + 4], 1);
    assert_eq!(delta[32 + 5], 4);
    assert_eq!(delta[32 + 13], 4);
    assert_eq!(&delta[46..58], &[0x34, 0x12, 0, 0, 4, 0, 0, 0, 0, 0, 0, 8]);
    assert!(delta.len() + 400 < first.len());
    s.serial = 3;
    assert_eq!(&enc.encode(s.clone(), Some(1))[16..24], &[0; 8]);
    s.session_id = 9;
    s.serial = 4;
    assert_eq!(&enc.encode(s, Some(3))[16..24], &[0; 8]);
}

#[test]
fn direct_step_requires_an_independent_confirmed_instruction_stop() {
    let mut s = NativeSnapshot {
        session_id: 7,
        registers: vec![0; 42],
        continuable: true,
        ..Default::default()
    };
    let mut plan = StepPlan {
        repeat: Some(1),
        ..Default::default()
    };
    assert!(s.permits_direct_step(7, &plan));
    assert!(!s.permits_direct_step(8, &plan));
    plan.after = Some(4);
    assert!(!s.permits_direct_step(7, &plan));
    plan.after = None;
    plan.past = Some(PastPlan {
        id: 1,
        points: vec![(0x100, 0, [0; 12])],
    });
    assert!(!s.permits_direct_step(7, &plan));
    plan.past = None;
    s.continuable = false;
    assert!(!s.permits_direct_step(7, &plan));
    s.source_completed = true;
    assert!(s.permits_direct_step(7, &plan));
    plan.repeat = None;
    plan.source = Some((1, true, 1));
    assert!(!s.permits_direct_step(7, &plan));
}

#[test]
fn instruction_capture_binds_hart_and_only_vectors_known_cpu_ram() {
    let mut plan = StepPlan {
        instruction: Some(InstructionTarget {
            hart: 1,
            memory: Some("hpm6750".into()),
            stack: true,
        }),
        repeat: Some(1),
        watches: vec![(0x80200, 4), (0x01040000, 8)],
        ..Default::default()
    };
    plan.validate().unwrap();
    let (body, stack, total) = plan.readv(0xbfb10);
    assert_eq!((body[0], stack, total), (3, 256, 268));
    assert_eq!(body[10..14], 0x80200_u32.to_le_bytes());
    assert_eq!(body[15..19], 0x01040000_u32.to_le_bytes());
    for sp in [0, 0xbff04, 0x80001, 0xf4001800, 0xfffffffc] {
        assert_eq!(plan.readv(sp).1, 0);
    }
    plan.instruction.as_mut().unwrap().memory = None;
    assert!(plan.validate().is_err());
    plan.watches.clear();
    plan.validate().unwrap();
    assert_eq!(plan.readv(0xbfb10).2, 0);
    assert_eq!(trigger_request(6, 1, 3, &[])[5..9], 3u32.to_le_bytes());

    let mut engine = DebugEngine::default();
    engine
        .commit(
            Control::Select,
            &1u32.to_le_bytes(),
            &[1, 0, 0, 0, 0, 0, 0, 0, 1],
        )
        .unwrap();
    let mut snapshot = NativeSnapshot {
        revision: engine.revision,
        ..Default::default()
    };
    assert!(!snapshot.current(&engine));
    snapshot.hart = 1;
    assert!(snapshot.current(&engine));
    let mut wait = [0; 30];
    wait[0] = 1;
    wait[1] = 1;
    wait[2] = 1;
    wait[4] = 1;
    wait[12] = 1;
    assert!(stopped_on(&wait, 1, 1).unwrap());
    assert!(stopped_on(&wait, 1, 0).is_err());
}
