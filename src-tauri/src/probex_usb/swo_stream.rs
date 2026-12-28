// SPDX-License-Identifier: BSD-3-Clause
//! Keep the receiver and AP0 transfers on the existing desktop USB lease.
use super::{probe_link, ProbeXUsbState};
use probex_core::{ProberError, Session, SwoCommand, SwoSource, TransportError, TunnelTransport};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::Manager;
use tokio::sync::{mpsc, oneshot};

type Reply = Result<Vec<u8>, String>;
type Request = (Vec<u8>, oneshot::Sender<Reply>);
struct Link {
    hello: Option<Vec<u8>>,
    tx: mpsc::Sender<Request>,
    max: usize,
}
impl TunnelTransport for Link {
    fn exchange_stream(&mut self, _: u8, _: &[u8]) -> Result<Vec<Vec<u8>>, TransportError> {
        Err(TransportError::Protocol(
            "Streaming unavailable during SWO".into(),
        ))
    }
    fn exchange_deferred_response_with_status(
        &mut self,
        _: u8,
        _: &[Vec<u8>],
    ) -> Result<(Vec<u8>, u8), TransportError> {
        Err(TransportError::Protocol(
            "Deferred requests unavailable during SWO".into(),
        ))
    }
    fn exchange(&mut self, tunnel: u8, payload: &[u8]) -> Result<Vec<u8>, TransportError> {
        // Replaying the negotiated reply locally avoids resetting a live SWD session.
        if tunnel == 0 && payload.first() == Some(&1) {
            return self
                .hello
                .take()
                .ok_or_else(|| TransportError::Protocol("Missing USB HELLO".into()));
        }
        if tunnel != 3 || !matches!(payload.first(), Some(3 | 4 | 0x0a | 0x0b | 0x11)) {
            return Err(TransportError::Protocol("Unexpected trace command".into()));
        }
        let (tx, rx) = oneshot::channel();
        let lost = || TransportError::Protocol("SWO worker stopped".into());
        self.tx
            .blocking_send((payload.to_vec(), tx))
            .map_err(|_| lost())?;
        rx.blocking_recv()
            .map_err(|_| lost())?
            .map_err(TransportError::Protocol)
    }
    fn max_payload(&self) -> usize {
        self.max
    }
    fn set_max_payload(&mut self, n: usize) {
        self.max = n.min(8180)
    }
    fn set_session_nonce(&mut self, _: u32) {}
}

#[derive(serde::Deserialize)]
struct Memory {
    vendor: String,
    device: String,
    ap: u8,
    address: u32,
    words: u32,
}
impl Memory {
    fn validate(&self) -> Result<(), String> {
        use probex_cortex::{catalog::Catalog, Range};
        let bytes = self.words.checked_mul(4).ok_or("RAM length overflow")?;
        let window = Range::new(self.address, bytes)?;
        let catalog = Catalog::bundled_shared();
        if !self.address.is_multiple_of(4)
            || !catalog.devices.iter().any(|d| {
                d.vendor == self.vendor
                    && d.name == self.device
                    && d.ap == self.ap
                    && d.core.starts_with("Cortex-M")
                    && d.ram_regions.iter().any(|r| r.contains(window))
                    && !d.flash_regions.iter().any(|r| r.overlaps(window))
            })
        {
            return Err(format!(
                "Invalid RAM window for {} AP{}",
                self.device, self.ap
            ));
        }
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum Source {
    Core(SwoSource),
    Catalog { dfp: probex_cortex::swo::Selection },
}

#[tauri::command]
pub async fn swo_dfp_preview(
    selection: probex_cortex::swo::Selection,
    baud: u32,
    hz: u32,
) -> Result<serde_json::Value, String> {
    let plan = selection.prepare(baud, hz)?;
    Ok(
        serde_json::json!({"fields":plan.fields(),"clockInput":plan.clock_input(),"checks":plan.checks(),"apv2":plan.apv2_base().is_some()}),
    )
}

#[derive(serde::Deserialize)]
pub struct Config {
    baud: u32,
    source: Source,
    hz: u32,
    ms: u32,
    memory: Option<Memory>,
}
impl Config {
    fn validate(&self) -> Result<(), String> {
        if self.hz == 0 || self.baud == 0 {
            return Err("Missing SWD clock or SWO rate".into());
        }
        if let Some(memory) = &self.memory {
            memory.validate()?;
            if let Source::Catalog { dfp } = &self.source {
                if memory.ap != dfp.ap || memory.vendor != dfp.vendor || memory.device != dfp.device
                {
                    return Err("SWO and memory targets differ".into());
                }
            }
        }
        Ok(())
    }
}
struct Output {
    pending: Vec<u8>,
    last: Instant,
    stop: bool,
    done: Option<Result<(), String>>,
    bytes: u64,
    sample: Vec<u8>,
    micros: u64,
}
impl Default for Output {
    fn default() -> Self {
        Self {
            pending: vec![],
            last: Instant::now(),
            stop: false,
            done: None,
            bytes: 0,
            sample: vec![],
            micros: 0,
        }
    }
}
type Shared = Arc<Mutex<Output>>;
#[derive(Default)]
pub(super) struct Recorder(Mutex<Option<(u32, u32, Shared)>>);

fn capture(s: &mut Session, c: &Config, out: &Shared) -> Result<(), ProberError> {
    enum Prepared {
        Core(SwoSource),
        Catalog(Box<probex_cortex::swo::DfpSwo>),
    }
    let prepared = match &c.source {
        Source::Core(v) => Prepared::Core(*v),
        Source::Catalog { dfp } => Prepared::Catalog(Box::new(
            dfp.prepare(c.baud, c.hz).map_err(ProberError::Protocol)?,
        )),
    };
    let base = match (&prepared, &c.memory) {
        (Prepared::Catalog(driver), _) => driver.apv2_base(),
        (Prepared::Core(_), Some(m)) => {
            let catalog = probex_cortex::catalog::Catalog::bundled_shared();
            let mut bases = catalog
                .devices
                .iter()
                .filter(|d| d.vendor == m.vendor && d.name == m.device && d.ap == m.ap)
                .map(|d| d.debug_route(m.ap).map(|r| r.map(|v| v.base)));
            let first = bases
                .next()
                .ok_or_else(|| ProberError::Protocol("Unknown RAM route".into()))?
                .map_err(ProberError::Protocol)?;
            if bases.any(|b| b != Ok(first)) {
                return Err(ProberError::Protocol("Ambiguous RAM route".into()));
            }
            first
        }
        _ => None,
    };
    let id = s.arm_swo(SwoCommand::Start { baud: c.baud })?.id;
    let mut offset = 0_u32;
    let mut push = |r: probex_core::SwoReply, mem: &[u8], elapsed: Duration| {
        if r.flags != 0 || r.offset != offset || r.baud != c.baud {
            return Err(ProberError::Protocol(
                "SWO discontinuity or receiver error".into(),
            ));
        }
        let mut o = out.lock().unwrap();
        if o.pending.len() + r.data.len() > 2 * 1024 * 1024
            || o.last.elapsed() > Duration::from_secs(4)
        {
            return Err(ProberError::Protocol("SWO consumer stalled".into()));
        }
        offset = offset.wrapping_add(r.data.len() as u32);
        o.pending.extend_from_slice(&r.data);
        if !mem.is_empty() {
            o.bytes += mem.len() as u64;
            o.sample.clear();
            o.sample.extend_from_slice(mem);
        }
        if !elapsed.is_zero() {
            o.micros = elapsed.as_micros() as u64;
        }
        Ok((offset, o.stop))
    };
    let collect = |s: &mut Session| {
        let start = Instant::now();
        let mut next = 0;
        while c.ms == 0 || start.elapsed() < Duration::from_millis(c.ms.into()) {
            let (r, m) = match &c.memory {
                Some(m) => match base {
                    Some(b) => s.arm_swo_apv2_read_step(c.hz, b, m.address, m.words, next)?,
                    None => s.arm_swo_read_step(c.hz, m.ap, m.address, m.words, next)?,
                },
                None => (s.arm_swo(SwoCommand::Read { id })?, vec![]),
            };
            if r.state != 1 {
                return Err(ProberError::Protocol("Unexpected SWO stop".into()));
            }
            let (n, stop) = push(r, &m, start.elapsed())?;
            if stop {
                break;
            }
            next = n;
        }
        Ok(())
    };
    let run = match prepared {
        Prepared::Core(v) => s.with_swo_source(v, c.baud, collect),
        Prepared::Catalog(driver) => s.with_swo_driver(*driver, c.baud, collect),
    }
    .and_then(|(_, stop)| {
        if stop.flags != 0 {
            return Err(ProberError::Protocol("SWO STOP reported loss".into()));
        }
        loop {
            let r = s.arm_swo(SwoCommand::Read { id })?;
            if r.state != 2 || (r.data.is_empty() && r.remaining != 0) {
                return Err(ProberError::Protocol("Invalid frozen SWO tail".into()));
            }
            let last = r.remaining == 0;
            push(r, &[], Duration::ZERO)?;
            if last {
                break;
            }
        }
        Ok(())
    });
    let release = s.arm_swo(SwoCommand::Release { id });
    match (run, release) {
        (Err(e), Err(r)) => Err(ProberError::Protocol(format!("{e}. Release failed: {r}"))),
        (r, Ok(_)) => r,
        (_, Err(e)) => Err(e),
    }
}

async fn run(state: &ProbeXUsbState, session: u32, c: Config, out: Shared) -> Result<(), String> {
    let _op = state
        .cortex_operation
        .try_lock()
        .map_err(|_| "Cortex busy")?;
    let guard = state.active.lock().await;
    state.order()?.verify(session)?;
    let h = guard.as_ref().ok_or("USB closed")?;
    if !matches!(h.bulk, probe_link::Sender::Usb(_))
        || !h.engine.owns_debug(None)
        || h.engine.temporary
        || h.engine.programming
        || h.gdb_flashing
        || h.trace.is_some()
        || h.gdb_arm_recovery.is_some()
    {
        return Err("SWO requires idle desktop USB".into());
    }
    let hello = h.swo_hello.lock().unwrap().clone().ok_or("No USB HELLO")?;
    let (tx, mut rx) = mpsc::channel::<Request>(1);
    let task = tokio::task::spawn_blocking(move || {
        let mut s = Session::new(Box::new(Link {
            hello: Some(hello),
            tx,
            max: 8180,
        }));
        s.init()?;
        capture(&mut s, &c, &out)
    });
    while let Some((p, tx)) = rx.recv().await {
        let result = state
            .transfer(h, 3, p[0], 0, &p[1..], 2000)
            .await
            .and_then(|mut frame| {
                if !matches!(frame[1], 1 | 5) || (frame[1] == 1) != (frame[7] == 0) {
                    return Err("Invalid SWO frame flags".into());
                }
                frame.drain(..6);
                Ok(frame)
            });
        let _ = tx.send(result);
    }
    task.await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn swo_stream_start(
    app: tauri::AppHandle,
    session_id: u32,
    ticket: u32,
    config: Config,
) -> Result<(), String> {
    config.validate()?;
    let out = Arc::new(Mutex::new(Output::default()));
    {
        let state = app.state::<ProbeXUsbState>();
        state.order()?.verify(session_id)?;
        let mut slot = state.swo.0.lock().unwrap();
        if slot
            .as_ref()
            .is_some_and(|(_, _, o)| o.lock().unwrap().done.is_none())
        {
            return Err("SWO busy".into());
        }
        *slot = Some((session_id, ticket, out.clone()));
    }
    tauri::async_runtime::spawn(async move {
        let result = run(
            &app.state::<ProbeXUsbState>(),
            session_id,
            config,
            out.clone(),
        )
        .await;
        out.lock().unwrap().done = Some(result);
    });
    Ok(())
}

// Binary batches avoid sending one IPC event per trace packet.
#[tauri::command]
pub async fn swo_stream_poll(
    state: tauri::State<'_, ProbeXUsbState>,
    session_id: u32,
    ticket: u32,
    stop: bool,
) -> Result<tauri::ipc::Response, String> {
    let mut slot = state.swo.0.lock().unwrap();
    let (_, _, out) = slot
        .as_ref()
        .filter(|(s, t, _)| (*s, *t) == (session_id, ticket))
        .ok_or("Expired SWO capture")?
        .clone();
    let mut o = out.lock().unwrap();
    o.last = Instant::now();
    o.stop |= stop;
    let done = o.done.is_some();
    if let Some(result) = o.done.take() {
        *slot = None;
        result?;
    }
    // Only the final batch carries the most recent completed SRAM read.
    let n = if done { o.sample.len() } else { 0 };
    let mut bytes = Vec::with_capacity(21 + n + o.pending.len());
    bytes.push(done as u8);
    bytes.extend(o.bytes.to_le_bytes());
    bytes.extend((n as u32).to_le_bytes());
    bytes.extend(o.micros.to_le_bytes());
    bytes.extend_from_slice(&o.sample[..n]);
    bytes.append(&mut o.pending);
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dfp_request_resolves_bundled_processor_before_start() {
        let catalog = probex_cortex::catalog::Catalog::bundled_shared();
        let d = catalog
            .devices
            .iter()
            .find(|d| d.name == "CY8C6016BZI-F04" && d.ap == 2 && probex_cortex::swo::candidate(d))
            .unwrap();
        let c: Config = serde_json::from_value(serde_json::json!({
            "baud":9600000, "hz":20000000, "ms":1000,
            "source":{"dfp":{"vendor":d.vendor,"device":d.name,"processor":d.processor,"ap":2,"clock":48000000}}
        })).unwrap();
        c.validate().unwrap();
        let Source::Catalog { mut dfp } = c.source else {
            panic!()
        };
        assert!(!dfp.prepare(c.baud, c.hz).unwrap().fields().is_empty());
        assert!(dfp.prepare(7000000, c.hz).is_err());
        dfp.ap = 1;
        assert!(dfp.prepare(c.baud, c.hz).is_err());
        dfp.ap = 2;
        // Two vendors distribute packs for this part. The other pack has a different script.
        let other = catalog
            .devices
            .iter()
            .find(|x| x.name == d.name && x.ap == d.ap && x.vendor != d.vendor)
            .unwrap();
        dfp.vendor = other.vendor.clone();
        assert!(dfp.prepare(c.baud, c.hz).is_err());
        dfp.vendor = d.vendor.clone();
        dfp.device.push_str("-UNKNOWN");
        assert!(dfp.prepare(c.baud, c.hz).is_err());
    }
    #[test]
    fn catalog_ranges_and_passive_nonzero_ap() {
        let mut m = Memory {
            vendor: "STMicroelectronics".into(),
            device: "STM32F103ZE".into(),
            ap: 0,
            address: 0x20000000,
            words: 1,
        };
        m.validate().unwrap();
        m.address = 0x2000fffc;
        m.words = 2;
        assert!(m.validate().is_err());
        let (tx, mut rx) = mpsc::channel::<Request>(1);
        let sink = Arc::new(Mutex::new(Output {
            stop: true,
            ..Default::default()
        }));
        let out = sink.clone();
        let task = std::thread::spawn(move || {
            let mut s = Session::new(Box::new(Link {
                hello: Some(vec![1, 0, 2, 0, 0, 0, 4, 1, 0, 0, 0]),
                tx,
                max: 8180,
            }));
            s.init().unwrap();
            let catalog = probex_cortex::catalog::Catalog::bundled_shared();
            let (d, ram) = catalog
                .devices
                .iter()
                .filter(|d| d.ap != 0 && d.apv2.is_none() && d.core.starts_with("Cortex-M"))
                .find_map(|d| {
                    d.ram_regions
                        .iter()
                        .find(|r| {
                            r.size >= 16384
                                && r.start.is_multiple_of(4)
                                && !d.flash_regions.iter().any(|f| f.overlaps(**r))
                        })
                        .map(|r| (d, r))
                })
                .unwrap();
            m.ap = d.ap;
            m.vendor = d.vendor.clone();
            m.device = d.name.clone();
            m.address = ram.start;
            m.words = 4096;
            m.validate().unwrap();
            capture(
                &mut s,
                &Config {
                    source: Source::Core(SwoSource::Passive),
                    baud: 2_000_000,
                    hz: 40_000_000,
                    ms: 0,
                    memory: Some(m),
                },
                &sink,
            )
            .unwrap();
        });
        let mut frozen = false;
        while let Some((p, reply)) = rx.blocking_recv() {
            let mut r = vec![p[0], 0];
            match p[0] {
                0x11 => {
                    let op = p[1];
                    if op == 4 {
                        frozen = true
                    }
                    r.extend([
                        1,
                        op,
                        0,
                        if matches!(op, 0 | 5) {
                            0
                        } else if frozen {
                            2
                        } else {
                            1
                        },
                    ]);
                    for v in [1u32, 2_000_000, 0, 0, 16384] {
                        r.extend(v.to_le_bytes())
                    }
                }
                3 => {
                    assert_ne!(p[11], 0);
                    assert_eq!(u16::from_le_bytes([p[9], p[10]]), 253);
                    r.resize(1014, 42);
                }
                _ => panic!("passive source must not write registers"),
            }
            reply.send(Ok(r)).unwrap();
        }
        task.join().unwrap();
        assert_eq!(out.lock().unwrap().bytes, 1012);
    }
    #[test]
    fn routed_swo_registers_keep_ap_and_width_through_restore() {
        use probex_core::SwoDriver;
        let catalog = probex_cortex::catalog::Catalog::bundled_shared();
        for name in ["STM32H503CBTx", "MSP432P4011"] {
            let d = catalog
                .devices
                .iter()
                .find(|d| d.name == name && probex_cortex::swo::candidate(d))
                .unwrap();
            let sel = probex_cortex::swo::Selection {
                vendor: d.vendor.clone(),
                device: d.name.clone(),
                processor: d.processor.clone(),
                ap: d.ap,
                clock: 48_000_000,
            };
            let narrow = name == "MSP432P4011";
            let (tx, mut rx) = mpsc::channel::<Request>(1);
            let task = std::thread::spawn(move || {
                let mut s = Session::new(Box::new(Link {
                    hello: Some(vec![1, 0, 2, 0, 0, 244, 31, 1, 0, 0, 0]),
                    tx,
                    max: 8180,
                }));
                s.init().unwrap();
                let mut driver = sel.prepare(2_000_000, 20_000_000).unwrap();
                driver.configure(&mut s, 2_000_000).unwrap();
                driver.restore(&mut s).unwrap();
            });
            let mut regs = std::collections::BTreeMap::<u32, u32>::from([
                (0xe000ed00, if narrow { 0x410fc241 } else { 0x410fd214 }),
                (0xe000efb8, 0xf0),
                (0xe0040fc8, 0x800),
                (0x40004d2a, 0x81),
                (0x40004d2c, 0xa1),
                (0xe0044004, 0x80000000),
            ]);
            let before = regs.clone();
            let mut writes = vec![];
            while let Some((p, reply)) = rx.blocking_recv() {
                let mut r = vec![p[0], 0];
                match p[0] {
                    0x0a => {
                        assert!(narrow);
                        r.extend([1, 16, 0, 0, 16, 0, 0, 0, 0x20, 0x4e, 0, 0]);
                    }
                    0x0b => {
                        assert!(narrow);
                        assert_eq!(&p[9..13], &[5, 12, 0, 8]);
                        let a = u32::from_le_bytes(p[15..19].try_into().unwrap());
                        assert!(matches!(a, 0x40004d2a | 0x40004d2c));
                        let v = if p[13] == 1 {
                            regs[&a]
                        } else {
                            let v = u32::from_le_bytes(p[19..23].try_into().unwrap());
                            assert!(v <= 255);
                            writes.push((a, v));
                            regs.insert(a, v);
                            0
                        };
                        r.extend([1, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
                        r.extend(u64::from(v).to_le_bytes());
                    }
                    3 | 4 => {
                        let a = u32::from_le_bytes(p[5..9].try_into().unwrap());
                        assert!(!matches!(a, 0x40004d28..=0x40004d2f));
                        assert_eq!(p[11], if a == 0xe0044004 { 0 } else { d.ap });
                        if p[0] == 3 {
                            r.extend(regs.get(&a).copied().unwrap_or(0).to_le_bytes())
                        } else {
                            let v = u32::from_le_bytes(p[13..].try_into().unwrap());
                            if a == 0xe0044004 {
                                writes.push((a, v))
                            }
                            regs.insert(a, v);
                        }
                    }
                    _ => panic!("Unexpected trace command"),
                }
                reply.send(Ok(r)).unwrap();
            }
            task.join().unwrap();
            if narrow {
                assert_eq!(
                    writes,
                    [
                        (0x40004d2a, 0xa1),
                        (0x40004d2c, 0x81),
                        (0x40004d2c, 0xa1),
                        (0x40004d2a, 0x81)
                    ]
                )
            } else {
                assert_eq!(writes, [(0xe0044004, 0x80000030), (0xe0044004, 0x80000000)])
            }
            for (a, v) in regs {
                assert_eq!(v, before.get(&a).copied().unwrap_or(0))
            }
        }
    }
    #[test]
    fn trace_and_memory_share_one_link() {
        for v2 in [false, true] {
            for baud in [8_000_000, 9_600_000] {
                for gap in [false, true] {
                    model_link(v2, baud, gap);
                }
            }
        }
    }
    fn model_link(v2: bool, baud: u32, gap: bool) {
        let (vendor, device, processor, ram) = if v2 {
            ("RaspberryPi", "Pico2-RP2350", None, 0x20000000)
        } else {
            (
                "NXP",
                "MCXN947VDF",
                Some("cm33_core0".to_owned()),
                0x04012000,
            )
        };
        let (tx, mut rx) = mpsc::channel::<Request>(1);
        let out = Arc::new(Mutex::new(Output {
            stop: true,
            ..Default::default()
        }));
        let sink = out.clone();
        let worker = std::thread::spawn(move || {
            let hello = vec![1, 0, 2, 0, 0, 244, 31, 1, 0, 0, 0];
            let mut s = Session::new(Box::new(Link {
                hello: Some(hello),
                tx,
                max: 8180,
            }));
            s.init().unwrap();
            let config = Config {
                baud,
                source: Source::Catalog {
                    dfp: probex_cortex::swo::Selection {
                        vendor: vendor.into(),
                        device: device.into(),
                        processor,
                        ap: 0,
                        clock: 48_000_000,
                    },
                },
                hz: 20_000_000,
                ms: 0,
                memory: Some(Memory {
                    vendor: vendor.into(),
                    device: device.into(),
                    ap: 0,
                    address: ram,
                    words: 2042,
                }),
            };
            config.validate().unwrap();
            capture(&mut s, &config, &sink)
        });
        let mut regs = std::collections::HashMap::<u32, u32>::from([
            (0xe000ed00, 0x410fd214),
            (0xe000efb8, 0xf0),
            (0x50000ffc, 0x5209a0),
            (0x50000268, 7),
            (0x50000308, 0x40000000),
            (0x50116088, 0x100),
            (0xe0040fc8, 0x800),
        ]);
        if v2 {
            regs.insert(0x40000000, 0x4927);
        }
        let before = regs.clone();
        let mut stopped = false;
        let mut released = false;
        while let Some((p, reply)) = rx.blocking_recv() {
            let mut r = vec![p[0], 0];
            if p[0] == 0x11 {
                let op = p[1];
                if op == 4 {
                    stopped = true
                }
                if op == 5 {
                    released = true
                }
                let state = if matches!(op, 0 | 5) {
                    0
                } else if stopped {
                    2
                } else {
                    1
                };
                r.extend([1, op, u8::from(op == 2 && gap), state]);
                for v in [1, baud, if stopped { 5 } else { 0 }, 0, 32768] {
                    r.extend(v.to_le_bytes())
                }
                if op == 2 {
                    if stopped {
                        r.extend([1, 65])
                    } else {
                        r.extend([3, 1, 2, 3, 4])
                    }
                }
            } else if p[0] == 0x0a {
                assert!(v2);
                r.extend([1, 16, 0, 0, 255, 255, 0, 0, 0x20, 0x4e, 0, 0]);
            } else if p[0] == 0x0b {
                assert!(v2);
                let value = if p[9] == 9 {
                    assert_eq!(&p[9..13], &[9, 28, 6, 32]);
                    assert_eq!(&p[15..23], &0x2000u64.to_le_bytes());
                    let address = u64::from_le_bytes(p[23..31].try_into().unwrap()) as u32;
                    if p[13] == 1 {
                        *regs.get(&address).unwrap_or(&0)
                    } else {
                        regs.insert(address, u32::from_le_bytes(p[31..35].try_into().unwrap()));
                        0
                    }
                } else {
                    0x4c013477
                };
                r.extend([1, 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
                r.extend(u64::from(value).to_le_bytes());
            } else {
                let a = u32::from_le_bytes(p[5..9].try_into().unwrap());
                if p[0] == 3 {
                    let n = u16::from_le_bytes(p[9..11].try_into().unwrap());
                    if a == ram {
                        assert_eq!(regs[&0xe0040010], 48_000_000 / baud - 1);
                        if v2 {
                            assert_eq!(&p[11..13], &[0, 1]);
                            assert_eq!(&p[13..], &0x2000u64.to_le_bytes());
                        } else {
                            assert_eq!(regs[&0xe0044000], 1);
                        }
                        r.resize(2 + usize::from(n) * 4, 42);
                    } else {
                        r.extend(regs.get(&a).copied().unwrap_or(0).to_le_bytes())
                    }
                } else {
                    let v = u32::from_le_bytes(p[13..].try_into().unwrap());
                    match a {
                        0x50000220 => *regs.entry(0x50000200).or_default() |= v,
                        0x50000240 => *regs.entry(0x50000200).or_default() &= !v,
                        _ => {
                            regs.insert(a, v);
                        }
                    }
                }
            }
            reply.send(Ok(r)).unwrap();
        }
        let result = worker.join().unwrap();
        assert_eq!(result.is_err(), gap, "{result:?}");
        assert!(stopped && released);
        for (a, v) in regs {
            assert_eq!(v, before.get(&a).copied().unwrap_or(0), "{a:x}")
        }
        let o = out.lock().unwrap();
        if !gap {
            assert_eq!(o.pending, [3, 1, 2, 3, 4, 1, 65]);
            assert_eq!(o.sample, vec![42; o.bytes as usize]);
            assert_eq!(o.bytes, if baud == 8_000_000 { 8168 } else { 7108 });
        }
    }
}
