// SPDX-License-Identifier: BSD-3-Clause
//! ProbeX USB V2.0 Native Bulk Transport (VID 0x34B7, PID 0x8003, IF 0, OUT 0x02 / IN 0x81)
//!
//! Exposes `ProbeXUsbState::transact_v2_frame` via a broadcast fan-out so both the WebView
//! and the built-in Rust GDB RSP server can share the live USB Bulk session.

use crate::debug_engine::{Control, DebugEngine};
use crate::gdb_server::threads::Threads;
use crate::probe_link;
use crate::usb_bulk::device_key;
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody, IpcResponse};
use tauri::{Manager, State};
use tokio::sync::{broadcast, Mutex};

pub mod swd_check;
pub mod swo_stream;

const RPC_TIMEOUT: &str = "ProbeX V2.0 RPC 超时";

#[derive(Serialize)]
pub struct ProbeXDeviceDesc {
    pub vid: u16,
    pub pid: u16,
    pub serial_number: String,
    pub product_name: String,
    pub manufacturer_name: String,
}

#[path = "hpm6750.rs"]
mod secondary_core;

// Firmware has one last_mutation per session, shared across harts. The
// Desktop, native worker and GDB use distinct logical ID ranges. Assign a
// wire ID only under the USB lock, in actual transmission order.
#[derive(Default)]
struct TriggerOrder {
    sequence: u32,
    latest: Option<(u32, u32)>,
    high: [u32; 3],
}
impl TriggerOrder {
    fn packet(&mut self, body: &[u8]) -> Result<Vec<u8>, String> {
        if body.len() < 9 {
            return Err("Short RV32 native command".into());
        }
        let id = u32::from_le_bytes(body[1..5].try_into().unwrap());
        let hart = u32::from_le_bytes(body[5..9].try_into().unwrap());
        let owner = ((id >> 30) as usize).min(2);
        match body[0] {
            1 | 2 | 4 | 6 => {
                if id <= self.high[owner] {
                    return Err("Stale trigger mutation".into());
                }
                self.sequence = self
                    .sequence
                    .checked_add(1)
                    .ok_or("Trigger sequence exhausted")?;
                self.latest = Some((id, hart));
                self.high[owner] = id;
            }
            3 if self.latest == Some((id, hart)) => {}
            3 => return Err("Expired trigger receipt".into()),
            _ => return Err("Invalid trigger mutation".into()),
        }
        let mut packet = body.to_vec();
        packet[1..5].copy_from_slice(&self.sequence.to_le_bytes());
        Ok(packet)
    }
}
#[test]
fn trigger_order_survives_client_and_hart_handoffs() {
    let mut order = TriggerOrder::default();
    let mut send = |action: u8, id: u32, hart: u32| {
        let mut req = vec![action];
        req.extend_from_slice(&id.to_le_bytes());
        req.extend_from_slice(&hart.to_le_bytes());
        order
            .packet(&req)
            .map(|v| u32::from_le_bytes(v[1..5].try_into().unwrap()))
    };
    assert_eq!(send(1, 1, 1).unwrap(), 1);
    assert_eq!(send(1, 0x80000001, 1).unwrap(), 2);
    assert_eq!(send(3, 0x80000001, 1).unwrap(), 2);
    assert!(send(3, 0x80000001, 0).is_err());
    assert!(send(3, 1, 1).is_err());
    assert_eq!(send(2, 0x80000002, 1).unwrap(), 3);
    assert_eq!(send(2, 2, 1).unwrap(), 4);
    assert!(send(2, 2, 1).is_err());
    assert_eq!(send(6, 0x40000001, 0).unwrap(), 5);
    assert_eq!(send(3, 0x40000001, 0).unwrap(), 5);
}

struct ActiveUsbHandle {
    swo_hello: std::sync::Arc<std::sync::Mutex<Option<Vec<u8>>>>,
    arm_native: crate::cortex_bridge::SharedNative,
    script: Option<std::sync::mpsc::Sender<crate::cortex_engine::ScriptJob>>,
    script_route: Option<crate::cortex_lifecycle::DebugRoute>,
    script_epoch: u64,
    cpu1: Option<secondary_core::Parked>,
    workbench: session::Session,
    snapshot: Option<NativeSnapshot>,
    engine: DebugEngine,
    gdb_operation: u32,
    trigger_order: TriggerOrder,
    threads: std::sync::Arc<Threads>,
    gdb_flashing: bool,
    gdb_points: Vec<(u8, u32, u32)>,
    gdb_arm_recovery: Option<crate::gdb_server::ArmRecovery>,
    desktop_points: std::collections::HashMap<(u32, u8), ([u8; 14], Vec<u8>)>,
    external: Option<tokio::sync::watch::Sender<(u64, crate::debug_engine::Target, bool)>>,
    trace: Option<TraceReader>,
    bulk: probe_link::Sender,
    reader: tauri::async_runtime::JoinHandle<()>,
    rx_broadcast: broadcast::Sender<Vec<u8>>,
}

impl ActiveUsbHandle {
    fn new(
        bulk: probe_link::Sender,
        reader: tauri::async_runtime::JoinHandle<()>,
        rx_broadcast: broadcast::Sender<Vec<u8>>,
    ) -> Self {
        Self {
            swo_hello: Default::default(),
            arm_native: Default::default(),
            script: None,
            script_route: None,
            script_epoch: 0,
            cpu1: None,
            workbench: Default::default(),
            snapshot: None,
            external: None,
            engine: DebugEngine::default(),
            gdb_operation: 0x8000_0000,
            trigger_order: Default::default(),
            threads: Default::default(),
            gdb_flashing: false,
            gdb_points: Vec::new(),
            gdb_arm_recovery: None,
            desktop_points: Default::default(),
            trace: None,
            bulk,
            reader,
            rx_broadcast,
        }
    }
}

// The order lock is never held across await. The USB lock owns the device.
// Publishing a pause/cancel therefore does not wait behind a USB exchange.
#[derive(Default)]
struct CommandOrder {
    session: u32,
    last_started: u64,
    halt: u64,
    last_halt_started: u64,
    cancelled_monitor: u64,
}

impl CommandOrder {
    fn open(&mut self) -> Result<u32, String> {
        let session = self
            .session
            .checked_add(1)
            .ok_or("USB session counter exhausted")?;
        *self = Self {
            session,
            ..Default::default()
        };
        Ok(session)
    }

    fn verify(&self, session: u32) -> Result<(), String> {
        if session == 0 || self.session != session {
            return Err("Stale USB session".into());
        }
        Ok(())
    }

    fn cancelled(&self, session: u32, serial: u64, action: CaptureAction) -> bool {
        self.session != session
            || serial < self.halt
            || (matches!(
                action,
                CaptureAction::Monitor | CaptureAction::Resume | CaptureAction::RunTo
            ) && serial <= self.cancelled_monitor)
    }

    fn start(&mut self, session: u32, serial: u64, action: CaptureAction) -> Result<bool, String> {
        self.verify(session)?;
        if self.cancelled(session, serial, action) {
            return Ok(false);
        }
        // A passive monitor acquiring the USB mutex first must never veto F6.
        if action == CaptureAction::Halt && serial > self.last_halt_started {
            self.last_halt_started = serial;
            self.last_started = self.last_started.max(serial);
            return Ok(true);
        }
        if serial <= self.last_started {
            return Err("Stale or duplicate debug command".into());
        }
        self.last_started = serial;
        Ok(true)
    }
}

#[path = "debug_worker.rs"]
mod worker;
type DebugWorker = tokio::sync::mpsc::Sender<worker::Job>;

pub struct ProbeXUsbState {
    swo: swo_stream::Recorder,
    pub(crate) images: crate::debug_image::Images,
    progress: tokio::sync::Notify,
    step_slots: tokio::sync::Semaphore,
    worker: std::sync::Mutex<Option<(u32, DebugWorker)>>,
    pub(crate) io: crate::cortex_engine::session_io::SessionIo,
    pub(crate) cortex_operation: Mutex<()>,
    active: Mutex<Option<ActiveUsbHandle>>,
    order: std::sync::Mutex<CommandOrder>,
    tag_counter: AtomicU16,
}

impl Default for ProbeXUsbState {
    fn default() -> Self {
        Self {
            swo: Default::default(),
            progress: Default::default(),
            images: Default::default(),
            step_slots: tokio::sync::Semaphore::new(16),
            io: Default::default(),
            cortex_operation: Mutex::new(()),
            active: Mutex::new(None),
            worker: Default::default(),
            order: Default::default(),
            tag_counter: AtomicU16::new(0x9000),
        }
    }
}

impl ProbeXUsbState {
    fn order(&self) -> Result<std::sync::MutexGuard<'_, CommandOrder>, String> {
        self.order
            .lock()
            .map_err(|_| "Debug command order unavailable".into())
    }

    pub async fn restore_cpu1(&self) -> Result<(), String> {
        if let Some(handle) = self.active.lock().await.as_mut() {
            secondary_core::restore(self, handle).await?;
        }
        Ok(())
    }

    pub async fn current_session(&self) -> Option<u32> {
        let guard = self.active.lock().await;
        guard.as_ref()?;
        Some(self.order().ok()?.session)
    }

    pub(crate) async fn gdb_session_current(&self, session: u32) -> bool {
        let guard = self.active.lock().await;
        self.order()
            .is_ok_and(|order| order.verify(session).is_ok())
            && guard
                .as_ref()
                .is_some_and(|handle| !handle.reader.inner().is_finished())
    }

    pub async fn gdb_threads(&self, session: Option<u32>) -> Option<std::sync::Arc<Threads>> {
        let guard = self.active.lock().await;
        if let Some(session) = session {
            self.order().ok()?.verify(session).ok()?;
        }
        let h = guard.as_ref()?;
        let hart = h.engine.selected_hart();
        if h.engine.target == crate::debug_engine::Target::Halted
            && h.threads.revision == h.engine.revision
            && h.threads.hart == hart
        {
            Some(h.threads.clone())
        } else if h.engine.target == crate::debug_engine::Target::Halted
            && h.engine.gdb_active()
            && h.threads.hart == hart
            && !h.threads.tasks.is_empty()
        {
            // GDB owns execution while its lease is active, so the workbench
            // cannot republish task snapshots after GDB steps or continues.
            // Keep the last validated IDs so stop replies do not fall back to
            // the synthetic thread 1, which breaks GNU GDB's thread model.
            Some(h.threads.clone())
        } else {
            Some(std::sync::Arc::new(Threads {
                hart,
                ..Default::default()
            }))
        }
    }
    pub async fn update_threads(&self, session: u32, t: Threads) -> Result<usize, String> {
        t.validate()?;
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let h = guard.as_mut().ok_or("USB closed")?;
        if h.engine.target != crate::debug_engine::Target::Halted
            || h.engine.revision != t.revision
            || h.engine.selected_hart() != t.hart
        {
            return Err("Stale RTOS stop".into());
        }
        let n = t.tasks.len();
        h.threads = std::sync::Arc::new(t);
        Ok(n)
    }
    pub async fn publish_points(&self, session: u32, mut points: Vec<(u8, u32, u32)>) {
        let mut guard = self.active.lock().await;
        if self.order().and_then(|o| o.verify(session)).is_err() {
            return;
        }
        if let Some(h) = guard.as_mut() {
            points.sort_unstable();
            if h.gdb_points == points {
                return;
            }
            h.gdb_points = points;
            if let Some(tx) = &h.external {
                tx.send_replace((h.engine.revision, h.engine.target, true));
            }
        }
    }

    pub(crate) async fn script_epoch(&self, session: u32) -> Result<u64, String> {
        let _operation = self.cortex_operation.lock().await;
        let guard = self.active.lock().await;
        self.order()?.verify(session)?;
        Ok(guard.as_ref().ok_or("USB closed")?.script_epoch)
    }

    pub async fn claim_gdb(
        &self,
        expected: u32,
        arm: Option<(u8, u64)>,
    ) -> Result<(u32, std::sync::Arc<()>), String> {
        let _operation = self.cortex_operation.lock().await;
        let mut guard = self.active.lock().await;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if handle.trace.is_some() {
            return Err("Trace active".into());
        }
        if let Some(recovery) = &handle.gdb_arm_recovery {
            return Err(gdb_arm_recovery_message(recovery));
        }
        let session = self.order()?.session;
        if session != expected {
            return Err("GDB target changed".into());
        }
        if arm.is_some_and(|(ap, epoch)| {
            u32::from(ap) != handle.engine.selected_hart() || epoch != handle.script_epoch
        }) {
            return Err("CoreSight AP changed, restart GDB".into());
        }
        let lease = handle.engine.claim_gdb()?;
        if let Some(tx) = &handle.external {
            tx.send_replace((handle.engine.revision, handle.engine.target, true));
        }
        Ok((session, lease))
    }

    pub(crate) async fn begin_gdb_flash(&self, session: u32) -> Result<(), String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let h = guard.as_mut().ok_or("USB closed")?;
        if !h.engine.gdb_active()
            || !h.engine.hart_zero_halted()
            || h.gdb_flashing
            || h.engine.programming
            || h.engine.temporary
            || h.trace.is_some()
            || h.workbench.has_armed_points()
            || !h.desktop_points.is_empty()
            || !h.gdb_points.is_empty()
        {
            return Err(
                "vFlash requires the halted, unarmed hart 0 and exclusive probe ownership".into(),
            );
        }
        h.gdb_flashing = true;
        Ok(())
    }

    pub(crate) async fn end_gdb_flash(&self, session: u32, success: bool) {
        let mut guard = self.active.lock().await;
        if self.order().is_ok_and(|o| o.session == session) {
            if let Some(h) = guard.as_mut() {
                h.gdb_flashing = false;
                if !success {
                    h.engine.temporary = true;
                    h.engine.invalidate();
                }
                // Loader breaks are internal. Publish only the restored
                // application state (or an uncertain target on failure).
                if let Some(tx) = &h.external {
                    tx.send_replace((h.engine.revision, h.engine.target, true));
                }
            }
        }
    }

    pub async fn release_gdb(&self, session: u32, lease: std::sync::Arc<()>, clean: bool) {
        let mut guard = self.active.lock().await;
        if self.order().and_then(|o| o.verify(session)).is_err() {
            return;
        }
        drop(lease);
        if let Some(handle) = guard.as_mut() {
            handle.gdb_points.clear();
            if !clean {
                handle.engine.temporary = true;
                handle.engine.invalidate();
                eprintln!("GDB comparator cleanup unconfirmed, reconnect required");
            }
            if let Some(tx) = &handle.external {
                tx.send_replace((handle.engine.revision, handle.engine.target, false));
            }
        }
    }

    pub(crate) async fn store_gdb_arm_recovery(
        &self,
        session: u32,
        recovery: crate::gdb_server::ArmRecovery,
    ) {
        let mut guard = self.active.lock().await;
        if self
            .order()
            .is_ok_and(|order| order.verify(session).is_ok())
        {
            if let Some(handle) = guard.as_mut() {
                handle.gdb_arm_recovery = Some(recovery);
            }
        }
    }

    // Only called on an explicit stop after the client has exited. Hold the
    // operation lock across retry so open/close or AP selection cannot race it.
    pub(crate) async fn retry_gdb_arm_recovery(&self) -> Result<(), String> {
        let _operation = self.cortex_operation.lock().await;
        let (session, mut recovery) = {
            let guard = self.active.lock().await;
            let Some(handle) = guard.as_ref() else {
                return Ok(());
            };
            let Some(recovery) = handle.gdb_arm_recovery.clone() else {
                return Ok(());
            };
            if handle.reader.inner().is_finished() {
                return Err(gdb_arm_recovery_message(&recovery));
            }
            (self.order()?.session, recovery)
        };
        recovery.retry(self, session).await;
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if recovery.count() != 0 {
            let message = gdb_arm_recovery_message(&recovery);
            handle.gdb_arm_recovery = Some(recovery);
            return Err(message);
        }
        handle.gdb_arm_recovery = None;
        handle.engine.temporary = false;
        handle.engine.target = if handle.reader.inner().is_finished() {
            crate::debug_engine::Target::Uncertain
        } else {
            crate::debug_engine::Target::Halted
        };
        handle.engine.revision = handle.engine.revision.wrapping_add(1);
        handle.snapshot = None;
        if let Some(tx) = &handle.external {
            tx.send_replace((handle.engine.revision, handle.engine.target, false));
        }
        Ok(())
    }

    pub(crate) async fn gdb_arm_recovery_frame(
        &self,
        session: u32,
        arm: crate::gdb_server::ArmGdb,
        (tunnel, opcode, aux): (u8, u8, u8),
        payload: &[u8],
        timeout_ms: u64,
    ) -> Result<Vec<u8>, String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if handle.reader.inner().is_finished()
            || handle.engine.gdb_active()
            || handle.engine.programming
            || !handle.gdb_arm_recovery.as_ref().is_some_and(|recovery| {
                recovery.arm == arm && u32::from(recovery.ap()) == handle.engine.selected_hart()
            })
        {
            return Err("Original Cortex-M recovery session unavailable".into());
        }
        self.exchange(handle, tunnel, opcode, aux, payload, timeout_ms)
            .await
    }

    // Each client owns only the comparators for which it holds a receipt.
    // The workbench reserves the lower half of the operation ID space.
    pub async fn gdb_trigger(
        &self,
        session: u32,
        install: bool,
        args: &[u8],
    ) -> Result<Vec<u8>, String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if !handle.engine.gdb_active()
            || handle.engine.target != crate::debug_engine::Target::Halted
        {
            return Err("GDB trigger requires a halted hart".into());
        }
        // An empty removal ticket is a borrowed comparator. Only Desktop
        // owns its firmware fingerprint and can remove it after lease release.
        let hart = handle.engine.selected_hart();
        if install
            && ((hart == 0 && handle.workbench.armed_spec(args))
                || handle
                    .desktop_points
                    .iter()
                    .any(|((core, _), (spec, _))| *core == hart && spec == args))
        {
            return Ok(Vec::new());
        }
        let id = handle
            .gdb_operation
            .checked_add(1)
            .ok_or("GDB operation ID exhausted")?;
        handle.gdb_operation = id;
        let receipt = executor::trigger(
            self,
            handle,
            if install { 1 } else { 2 },
            id,
            args,
            &mut Vec::new(),
        )
        .await?;
        if install {
            executor::removal_args(&receipt).inspect_err(|_| {
                // A successful mutation without a usable handle cannot be undone safely.
                handle.engine.temporary = true;
                handle.engine.invalidate();
            })
        } else {
            Ok(Vec::new())
        }
    }

    pub async fn gdb_ram(&self, session: u32, map: &str, address: u32, length: usize) -> bool {
        let guard = self.active.lock().await;
        let Some(h) = guard.as_ref() else {
            return false;
        };
        let Some(len) = (address & 3)
            .checked_add(length as u32)
            .and_then(|x| x.checked_add(3))
        else {
            return false;
        };
        self.order().is_ok_and(|o| o.session == session)
            && h.engine.gdb_active()
            && session::cpu_span(map, h.engine.selected_hart(), address & !3, len & !3)
    }

    /// Retain the same USB lease across a step or resume and its optional observation.
    /// Only a preflight rejection may fall back to MEM-AP control.
    pub(crate) async fn gdb_arm_control(
        &self,
        session: u32,
        lease: &std::sync::Arc<()>,
        arm: crate::gdb_server::ArmGdb,
        step: bool,
    ) -> Result<Option<probex_core::ArmCoreStatus>, String> {
        use crate::cortex_async::AsyncBridge;
        use crate::cortex_bridge::{CortexWireBridge, ExchangeReply};
        use crate::debug_engine::Target;
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if !handle
            .engine
            .owns_debug(Some(&std::sync::Arc::downgrade(lease)))
            || handle.engine.target != Target::Halted
            || handle.script_epoch != arm.epoch
            || handle.engine.selected_hart() != u32::from(arm.ap)
            || handle.engine.temporary
            || handle.engine.programming
            || handle.trace.is_some()
        {
            return Err("Missing halted ARM debug lease".into());
        }
        if handle.gdb_flashing {
            return Ok(None);
        }
        let state = handle.arm_native.clone();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let task = tokio::task::spawn_blocking(move || {
            let mut bridge = CortexWireBridge::new(AsyncBridge(tx)).with_native(state);
            if step {
                use probex_core::CortexWire;
                return bridge
                    .arm_step_registers(arm.clock_hz, arm.ap)
                    .map(|s| s.map(|(core, _)| core))
                    .map_err(|e| e.to_string());
            }
            probex_core::ArmRun::ResumeWait {
                ap: arm.ap,
                stop_id: 0,
                wait_ms: 1,
            }
            .resume_on(&mut bridge, arm.clock_hz)
            .map(|run| run.and_then(|r| r.observation.unwrap_or(r.command).core))
            .map_err(|e| e.to_string())
        });
        let mut issued = false;
        while let Some(frame) = rx.recv().await {
            if frame
                .body
                .first()
                .is_some_and(|&action| if step { action != 0 } else { action == 3 })
            {
                issued = true;
                handle.snapshot = None;
                handle.engine.interrupt();
                handle.engine.invalidate();
            }
            let response = self
                .exchange_packet(
                    handle,
                    frame.tunnel,
                    frame.opcode,
                    0,
                    &frame.body,
                    frame.timeout_ms,
                )
                .await
                .map(|packet| ExchangeReply {
                    status: if packet[7] == 0 && packet[1] & 4 != 0 {
                        0x0f
                    } else {
                        packet[7]
                    },
                    body: packet[8..].to_vec(),
                });
            if frame.reply.send(response).is_err() {
                break;
            }
        }
        let result = task.await.map_err(|e| e.to_string()).and_then(|r| r);
        if issued {
            if let Ok(Some(core)) = &result {
                handle.engine.target = if core.halted {
                    Target::Halted
                } else {
                    Target::Running
                };
                handle.engine.revision += 1;
            }
            if let Some(tx) = &handle.external {
                tx.send_replace((handle.engine.revision, handle.engine.target, true));
            }
        }
        result
    }

    pub async fn transact_v2_frame(
        &self,
        session: u32,
        tunnel_id: u8,
        opcode: u8,
        aux: u8,
        payload: &[u8],
        timeout_ms: u64,
    ) -> Result<Vec<u8>, String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard
            .as_mut()
            .ok_or_else(|| "ProbeX USB 尚未打开".to_string())?;
        if !handle.engine.gdb_active() {
            return Err("GDB lease expired".into());
        }
        let op = Control::decode(tunnel_id, opcode, payload);
        // Cortex-M controls use single-word MEM-AP operations. Permit a DHCSR
        // poll or an explicit halt even after the core has left debug state.
        let dhcsr = tunnel_id == 3 && payload.get(4..10) == Some(&[0xf0, 0xed, 0, 0xe0, 1, 0]);
        let poll = dhcsr && opcode == 3 && payload.len() == 12;
        let control = dhcsr && opcode == 4 && payload.len() == 16 && payload[14..] == [0x5f, 0xa0];
        let halt = control && payload[12..14] == [3, 0];
        if op.is_none()
            && !poll
            && !halt
            && handle.engine.target != crate::debug_engine::Target::Halted
        {
            return Err("GDB access requires a halted target".into());
        }
        let arm_read = tunnel_id == 3
            && (opcode == 3
                || (opcode == 0x0b
                    && ap_snapshot_request(
                        payload,
                        handle.script_route.map(|route| route.port.base),
                    ))
                || (opcode == 9
                    && payload.len() >= 6
                    && payload[6..].chunks(6).all(|item| item[0] == 0)));
        let changed = !arm_read && !observer(tunnel_id, opcode) && op.is_none();
        if changed {
            handle.snapshot = None;
            handle.engine.revision += 1;
            handle.engine.interrupt();
        }
        let before = handle.engine.revision;
        if let Some(op) = op {
            handle.engine.admit_external(op)?;
        }
        let result = self
            .exchange(handle, tunnel_id, opcode, aux, payload, timeout_ms)
            .await;
        if poll || control {
            let target = if poll {
                result
                    .as_ref()
                    .ok()
                    .and_then(|bytes| arm_dhcsr_target(bytes))
            } else {
                None
            }
            .unwrap_or(crate::debug_engine::Target::Uncertain);
            if target != handle.engine.target {
                handle.engine.target = target;
                handle.engine.revision += 1;
                handle.snapshot = None;
            }
        }
        if !handle.gdb_flashing && (changed || handle.engine.revision != before) {
            if let Some(tx) = &handle.external {
                tx.send_replace((handle.engine.revision, handle.engine.target, true));
            }
        }
        result
    }

    /// One raw frame for the Rust-side Cortex engine. The caller must hold the
    /// programming lease; the server keeps the same USB handle and command
    /// ordering as the workbench, so no second transport can open the probe.
    pub async fn cortex_exchange(
        &self,
        session: u32,
        tunnel_id: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<(u8, Vec<u8>), String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if !handle.engine.programming {
            return Err("Cortex engine requires the programming lease".into());
        }
        let result = self
            .exchange_packet(handle, tunnel_id, opcode, 0, body, timeout_ms)
            .await;
        handle.snapshot = None;
        handle.engine.interrupt();
        let packet = result?;
        let status = if packet[7] != 0 {
            packet[7]
        } else if packet[1] & 4 != 0 {
            0x0f
        } else {
            0
        };
        Ok((status, packet[8..].to_vec()))
    }

    /// Publish the Cortex-M halt state so MCP/GDB gates see the actual target.
    pub async fn cortex_debug_update_state(
        &self,
        session: u32,
        programming: bool,
        target: Option<crate::debug_engine::Target>,
        hart: Option<u32>,
        mutated: bool,
    ) -> Result<(), String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if handle.engine.programming != programming
            || handle.engine.gdb_active()
            || handle.engine.temporary
            || handle.trace.is_some()
        {
            return Err("Debug session busy".into());
        }
        // Desktop commands already return to their caller. Only GDB changes
        // should interrupt local stepping via the external event channel.
        let mut changed = mutated;
        if let Some(hart) = hart {
            if handle.engine.selected_hart() != hart {
                handle.engine.set_hart(hart);
                changed = true;
            }
        }
        if let Some(target) = target {
            if handle.engine.target != target {
                handle.engine.target = target;
                changed = true;
            }
        }
        if changed {
            handle.engine.revision = handle.engine.revision.wrapping_add(1);
            handle.snapshot = None;
        }
        Ok(())
    }

    /// Exchange one raw frame for the Cortex-M debug service while the normal
    /// workbench owns the session (no programming or GDB lease).
    pub(crate) async fn send_script(
        &self,
        app: &tauri::AppHandle,
        session: u32,
        job: crate::cortex_engine::ScriptJob,
    ) -> Result<(), String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if handle.engine.programming
            || handle.engine.gdb_active()
            || handle.engine.temporary
            || handle.trace.is_some()
        {
            return Err("Debug session busy".into());
        }
        use crate::cortex_lifecycle::Command;
        if matches!(
            job.command,
            Command::Attach { .. } | Command::Disconnect | Command::ResetHalt
        ) && !crate::cortex_engine::arm_points(session).is_empty()
        {
            return Err("Clear breakpoints before changing the debug session".into());
        }
        if matches!(job.command, Command::Attach { .. }) {
            if handle.script.is_some() {
                return Err("Cortex script already attached".into());
            }
            handle.script = Some(crate::cortex_engine::script_worker(app.clone(), session)?);
            handle.script_epoch = handle.script_epoch.wrapping_add(1);
        }
        let disconnect = matches!(job.command, Command::Disconnect);
        let sent = handle
            .script
            .as_ref()
            .ok_or("Cortex script detached")?
            .send(job);
        if disconnect || sent.is_err() {
            if disconnect || crate::cortex_engine::arm_points(session).is_empty() {
                handle.script_route = None;
            }
            handle.script = None;
            handle.script_epoch = handle.script_epoch.wrapping_add(1);
        }
        sent.map_err(|_| "Cortex script worker stopped".into())
    }

    pub(crate) async fn discard_script(&self, session: u32) {
        let mut guard = self.active.lock().await;
        if self.order().is_ok_and(|o| o.verify(session).is_ok()) {
            if let Some(handle) = guard.as_mut() {
                handle.script_route = None;
                handle.script = None;
            }
        }
    }

    pub(crate) async fn gdb_script(
        &self,
        app: &tauri::AppHandle,
        session: u32,
        lease: &std::sync::Arc<()>,
        arm: crate::gdb_server::ArmGdb,
        command: crate::cortex_lifecycle::Command,
    ) -> Result<(), String> {
        use crate::cortex_lifecycle::Command;
        let _operation = self.cortex_operation.lock().await;
        let owner = std::sync::Arc::downgrade(lease);
        let script = {
            let guard = self.active.lock().await;
            self.order()?.verify(session)?;
            let h = guard.as_ref().ok_or("USB closed")?;
            if !h.engine.owns_debug(Some(&owner))
                || h.script_epoch != arm.epoch
                || h.engine.selected_hart() != u32::from(arm.ap)
            {
                return Err("GDB script session changed".into());
            }
            h.script.clone()
        };
        let reset = matches!(command, Command::ResetHalt);
        if reset && !crate::cortex_engine::arm_points(session).is_empty() {
            return Err("Remove workbench debug points before GDB reset".into());
        }
        let result = if let Some(tx) = script {
            let (reply, rx) = tokio::sync::oneshot::channel();
            tx.send(crate::cortex_engine::ScriptJob {
                command,
                pack: None,
                owner: Some(owner),
                reply,
            })
            .map_err(|_| "Cortex script worker stopped")?;
            rx.await
                .map_err(|_| "Cortex script worker terminated")?
                .map(|(id, _)| id)
        } else if reset {
            crate::cortex_engine::generic_gdb_reset(app.clone(), session, owner, arm).await
        } else {
            return Ok(());
        };
        if reset || result.is_err() {
            let mut guard = self.active.lock().await;
            self.order()?.verify(session)?;
            let h = guard.as_mut().ok_or("USB closed")?;
            h.snapshot = None;
            h.engine.invalidate();
            if result.is_ok() {
                h.engine.target = crate::debug_engine::Target::Halted;
            }
            if let Some(tx) = &h.external {
                tx.send_replace((h.engine.revision, h.engine.target, true));
            }
        }
        result.map(|_| ())
    }

    pub(crate) async fn bind_script_route(
        &self,
        session: u32,
        route: crate::cortex_lifecycle::DebugRoute,
    ) -> Result<(), String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if handle.script.is_none() {
            return Err("Cortex script detached".into());
        }
        handle.script_route = Some(route);
        Ok(())
    }

    pub(crate) async fn script_route(
        &self,
        session: u32,
    ) -> Result<Option<crate::cortex_lifecycle::DebugRoute>, String> {
        let guard = self.active.lock().await;
        self.order()?.verify(session)?;
        Ok(guard.as_ref().ok_or("USB closed")?.script_route)
    }

    pub(crate) async fn check_poll_target(
        &self,
        session: u32,
        ap: u8,
        base: Option<u64>,
    ) -> Result<(), String> {
        let guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_ref().ok_or("USB closed")?;
        if handle.engine.selected_hart() != u32::from(ap)
            || handle.script_route.map(|route| (route.ap, route.port.base)) != base.map(|b| (ap, b))
        {
            return Err("Host capture target changed".into());
        }
        Ok(())
    }

    pub(crate) async fn arm_native_state(
        &self,
        session: u32,
    ) -> Result<crate::cortex_bridge::SharedNative, String> {
        let guard = self.active.lock().await;
        self.order()?.verify(session)?;
        Ok(guard.as_ref().ok_or("USB closed")?.arm_native.clone())
    }

    pub async fn cortex_debug_exchange(
        &self,
        session: u32,
        tunnel_id: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<(u8, Vec<u8>), String> {
        self.cortex_owned_exchange(session, None, tunnel_id, opcode, body, timeout_ms)
            .await
    }

    pub(crate) async fn cortex_owned_exchange(
        &self,
        session: u32,
        owner: Option<&std::sync::Weak<()>>,
        tunnel_id: u8,
        opcode: u8,
        body: &[u8],
        timeout_ms: u64,
    ) -> Result<(u8, Vec<u8>), String> {
        let mut guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let handle = guard.as_mut().ok_or("USB closed")?;
        if handle.engine.programming
            || !handle.engine.owns_debug(owner)
            || handle.engine.temporary
            || handle.trace.is_some()
        {
            return Err("Debug session busy".into());
        }
        let result = self
            .exchange_packet(handle, tunnel_id, opcode, 0, body, timeout_ms)
            .await;
        handle.snapshot = None;
        let packet = result?;
        let status = if packet[7] != 0 {
            packet[7]
        } else if packet[1] & 4 != 0 {
            0x0f
        } else {
            0
        };
        Ok((status, packet[8..].to_vec()))
    }

    async fn exchange(
        &self,
        handle: &mut ActiveUsbHandle,
        tunnel_id: u8,
        opcode: u8,
        aux: u8,
        payload: &[u8],
        timeout_ms: u64,
    ) -> Result<Vec<u8>, String> {
        let packet = self
            .exchange_packet(handle, tunnel_id, opcode, aux, payload, timeout_ms)
            .await?;
        if packet[7] != 0 || packet[1] & 4 != 0 {
            return Err(format!("ProbeX 状态错误 0x{:02X}", packet[7]));
        }
        Ok(packet[8..].to_vec())
    }

    // A logical Cortex block can span two 4092-byte frames. Only code
    // and RAM reads can run ahead. Keep writes and MMIO strictly ordered.
    async fn split_arm_block(
        &self,
        handle: &ActiveUsbHandle,
        opcode: u8,
        payload: &[u8],
        timeout: u64,
    ) -> Result<Vec<u8>, String> {
        let words = usize::from(u16::from_le_bytes([payload[8], payload[9]]));
        let read = opcode == 3;
        if words > 2040 || payload.len() != 12 + if read { 0 } else { 4 * words } {
            return Err("Invalid ARM memory block length".into());
        }
        let addr = u32::from_le_bytes(payload[4..8].try_into().unwrap());
        let last = addr
            .checked_add((words * 4 - 1) as u32)
            .ok_or("ARM memory block overflow")?;
        let chunk = |offset: usize, n: usize| {
            let mut body = payload[..12].to_vec();
            body[4..8].copy_from_slice(&(addr + offset as u32 * 4).to_le_bytes());
            body[8..10].copy_from_slice(&(n as u16).to_le_bytes());
            if !read {
                body.extend_from_slice(&payload[12 + 4 * offset..12 + 4 * (offset + n)]);
            }
            body
        };
        let first = chunk(0, 1020);
        let second = chunk(1020, words - 1020);
        let send = |body| self.transfer(handle, 3, opcode, 0, body, timeout);
        let valid = |reply: &[u8], n: usize| -> Result<bool, String> {
            if reply[7] != 0 || reply[1] & 4 != 0 {
                return Ok(false);
            }
            if read && reply.len() != 8 + 4 * n {
                return Err("Short ARM memory response".into());
            }
            Ok(true)
        };
        let (a, b) =
            if read && last < 0x4000_0000 && matches!(handle.bulk, probe_link::Sender::Tcp(_)) {
                tokio::join!(biased;send(&first),send(&second))
            } else {
                let a = send(&first).await?;
                if !valid(&a, 1020)? {
                    return Ok(a);
                }
                (Ok(a), send(&second).await)
            };
        let mut a = a?;
        let b = b?;
        if !valid(&a, 1020)? {
            return Ok(a);
        }
        if !valid(&b, words - 1020)? || !read {
            return Ok(b);
        }
        a.extend_from_slice(&b[8..]);
        a[4..6].copy_from_slice(&((words * 4) as u16).to_le_bytes());
        Ok(a)
    }

    async fn exchange_packet(
        &self,
        handle: &mut ActiveUsbHandle,
        tunnel_id: u8,
        opcode: u8,
        aux: u8,
        payload: &[u8],
        timeout_ms: u64,
    ) -> Result<Vec<u8>, String> {
        if tunnel_id == 3
            && matches!(opcode, 3 | 4)
            && aux == 0
            && payload.len() >= 12
            && payload[11] == 0
            && u16::from_le_bytes([payload[8], payload[9]]) > 1020
        {
            return self
                .split_arm_block(handle, opcode, payload, timeout_ms)
                .await;
        }
        let native;
        let payload =
            if (tunnel_id, opcode) == (1, 0x3a) && matches!(payload.first(), Some(1..=4 | 6)) {
                native = handle.trigger_order.packet(payload)?;
                native.as_slice()
            } else {
                payload
            };
        let op = Control::decode(tunnel_id, opcode, payload);
        if let Some(op) = op {
            handle.engine.begin(op)?;
        }
        let received = self
            .transfer(handle, tunnel_id, opcode, aux, payload, timeout_ms)
            .await;
        if let Some(op) = op {
            match &received {
                Ok(pkt) if pkt[7] == 0 && pkt[1] & 4 == 0 => {
                    handle.engine.commit(op, payload, &pkt[8..])?;
                }
                _ => handle.engine.invalidate(),
            }
        }
        received
    }

    async fn transfer(
        &self,
        handle: &ActiveUsbHandle,
        tunnel_id: u8,
        opcode: u8,
        aux: u8,
        payload: &[u8],
        timeout_ms: u64,
    ) -> Result<Vec<u8>, String> {
        let bulk = &handle.bulk;
        let mut rx = handle.rx_broadcast.subscribe();
        // WebView allocates 1..=0x7fff. 0xffff belongs to the RTT reader.
        let tag = self
            .tag_counter
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                Some(if n == 0xfffe { 0x8000 } else { n + 1 })
            })
            .unwrap();
        let payload_len = payload.len() as u16;
        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.push(tunnel_id);
        frame.push(0x00);
        frame.extend_from_slice(&tag.to_le_bytes());
        frame.extend_from_slice(&payload_len.to_le_bytes());
        frame.push(opcode);
        frame.push(aux);
        frame.extend_from_slice(payload);

        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        bulk.send(frame, deadline).await?;
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return Err(RPC_TIMEOUT.to_string());
            }
            match tokio::time::timeout(deadline - now, rx.recv()).await {
                Ok(Ok(pkt)) => {
                    if pkt.len() >= 8 {
                        let resp_tunnel = pkt[0];
                        let resp_tag = u16::from_le_bytes([pkt[2], pkt[3]]);
                        if resp_tunnel == tunnel_id
                            && resp_tag == tag
                            && pkt[6] == opcode
                            && pkt[1] & 3 == 1
                        {
                            let resp_len = u16::from_le_bytes([pkt[4], pkt[5]]) as usize;
                            if pkt.len() != 8 + resp_len {
                                return Err("ProbeX response length mismatch".into());
                            }
                            return Ok(pkt);
                        }
                    }
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) => {
                    return Err("ProbeX USB 会话已关闭".to_string());
                }
                Err(_) => return Err(RPC_TIMEOUT.to_string()),
            }
        }
    }
}

#[path = "debug_executor.rs"]
pub(crate) mod executor;
#[path = "debug_session.rs"]
pub(crate) mod session;
use executor::{CaptureAction, NativeSnapshot, StepPlan, TemporaryPoint};

#[tauri::command]
pub async fn probex_cancel_monitor(
    state: State<'_, ProbeXUsbState>,
    session_id: u32,
    id: u64,
) -> Result<(), String> {
    let mut order = state.order()?;
    order.verify(session_id)?;
    order.cancelled_monitor = order.cancelled_monitor.max(id);
    Ok(())
}

// The temporary comparator belongs to this operation until the matching
// removal receipt. Neither a slow WebView nor a failed capture skips cleanup.
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri binds named IPC fields and injected state separately"
)]
pub async fn probex_ob_capture(
    state: State<'_, ProbeXUsbState>,
    action: CaptureAction,
    session_id: u32,
    serial: u64,
    point: Option<TemporaryPoint>,
    plan: Option<StepPlan>,
    on_running: Option<tauri::ipc::JavaScriptChannelId>,
    base: Option<u64>,
    webview: tauri::Webview,
) -> Result<worker::CaptureReply, String> {
    let submitted = std::time::Instant::now();
    let app = webview.app_handle().clone();
    let notify = on_running.map(|id| {
        Box::new(move |serial| {
            tauri::async_runtime::spawn(async move {
                let _ = id.channel_on(webview).send(serial);
            });
        }) as Box<dyn FnOnce(u64) + Send>
    });
    // F6 bypasses both the mailbox and all step credits. Publish cancellation
    // before contending for USB even if every queued step is awaiting a reply.
    if action == CaptureAction::Halt {
        let result = executor::execute(
            &state,
            action,
            (session_id, serial),
            point,
            plan,
            notify,
            submitted,
        )
        .await;
        state.progress.notify_waiters();
        return result.map(worker::CaptureReply::snapshot);
    }
    let _credit = if action == CaptureAction::Step {
        Some(
            state
                .step_slots
                .try_acquire()
                .map_err(|_| "Step queue full")?,
        )
    } else {
        None
    };
    let tx = state
        .worker
        .lock()
        .map_err(|_| "Debug worker unavailable")?
        .as_ref()
        .filter(|(id, _)| *id == session_id)
        .map(|(_, tx)| tx.clone())
        .ok_or("Debug session changed")?;
    let (done, receipt) = tokio::sync::oneshot::channel();
    tx.try_send(worker::Job {
        app,
        session: session_id,
        serial,
        action,
        point,
        plan,
        notify,
        submitted,
        base,
        done,
    })
    .map_err(|_| "Debug worker busy or closed")?;
    drop(tx);
    receipt
        .await
        .map_err(|_| "Debug worker stopped, verify target state")?
}

#[tauri::command]
pub async fn probex_v2_list_devices(vid: u16, pid: u16) -> Result<Vec<ProbeXDeviceDesc>, String> {
    let mut list: Vec<_> = nusb::list_devices()
        .map_err(|e| format!("Failed to enumerate USB devices: {e}"))?
        .filter(|d| d.vendor_id() == vid && d.product_id() == pid)
        .map(|d| ProbeXDeviceDesc {
            vid: d.vendor_id(),
            pid: d.product_id(),
            serial_number: device_key(&d),
            product_name: d
                .product_string()
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("ProbeX USB {:04X}:{:04X}", vid, pid)),
            manufacturer_name: d
                .manufacturer_string()
                .map(|s| s.to_string())
                .unwrap_or_else(|| "ProbeX".to_string()),
        })
        .collect();
    if let Some(serial_number) = probe_link::endpoint() {
        list.push(ProbeXDeviceDesc {
            vid,
            pid,
            serial_number,
            product_name: "ProbeX Ethernet".into(),
            manufacturer_name: "ProbeX".into(),
        });
    }
    Ok(list)
}

// A batch contains only complete, successful STRICT_DUMP data frames for one
// tag. Keep terminal frames and STOP receipts on the same ordered IPC channel.
fn sample_tag(frame: &[u8]) -> Option<[u8; 2]> {
    match frame {
        [3, 0x0b, lo, hi, n, m, 0x0f, 0, body @ ..]
            if frame.len() <= probex_core::transport_wire::MAX_FRAME
                && body.len() == u16::from_le_bytes([*n, *m]) as usize =>
        {
            Some([*lo, *hi])
        }
        _ => None,
    }
}

fn frame_body(frame: Vec<u8>, binary_streams: bool) -> tauri::Result<InvokeResponseBody> {
    if binary_streams && sample_tag(&frame).is_some() {
        return Ok(InvokeResponseBody::Raw(frame));
    }
    frame.body()
}

fn deliver_frames(
    pending: std::sync::mpsc::Receiver<Vec<u8>>,
    binary: bool,
    batch: bool,
    mut send: impl FnMut(InvokeResponseBody) -> tauri::Result<()>,
) -> tauri::Result<()> {
    let mut next = None;
    while let Some(frame) = next.take().or_else(|| pending.recv().ok()) {
        let Some(tag) = sample_tag(&frame).filter(|_| batch && binary) else {
            send(frame_body(frame, binary)?)?;
            continue;
        };
        // Bound time from the first frame, even with a continuous producer.
        let start = std::time::Instant::now();
        let mut bytes = frame;
        for _ in 1..12 {
            let wait = Duration::from_millis(8).saturating_sub(start.elapsed());
            let Ok(frame) = pending.recv_timeout(wait) else {
                break;
            };
            if sample_tag(&frame) != Some(tag) {
                next = Some(frame);
                break;
            }
            bytes.extend_from_slice(&frame);
        }
        send(InvokeResponseBody::Raw(bytes))?;
    }
    Ok(())
}

#[test]
fn binary_sampling_preserves_frames_and_legacy_replies() {
    let sample = vec![3, 0x0b, 1, 0, 2, 0, 0x0f, 0, 0, 255];
    assert!(matches!(
        frame_body(sample.clone(), true).unwrap(),
        InvokeResponseBody::Raw(bytes) if bytes == sample
    ));
    for (frame, enabled) in [
        (sample, false),
        (vec![3, 1, 2, 0, 0, 0, 0x0f, 0], true),    // STOP
        (vec![3, 7, 1, 0, 0, 0, 0x0f, 5], true),    // TIMEOUT
        (vec![3, 0x0b, 1, 0, 0, 0, 0x10, 0], true), // SAMPLE_STREAM
    ] {
        assert!(matches!(
            frame_body(frame.clone(), enabled).unwrap(),
            InvokeResponseBody::Json(json) if json == serde_json::to_string(&frame).unwrap()
        ));
    }
}

#[test]
fn sampling_dispatch_keeps_receipts_and_tags_separate() {
    let data = vec![3, 0x0b, 1, 0, 1, 0, 0x0f, 0, 42];
    let other = vec![3, 0x0b, 1, 1, 1, 0, 0x0f, 0, 43];
    let overflow = vec![3, 7, 1, 1, 0, 0, 0x0f, 12];
    let stop = vec![3, 1, 2, 0, 0, 0, 0x0f, 0];
    assert_eq!(sample_tag(&data[..8]), None);
    for (binary, batch) in [(false, true), (true, false), (true, true)] {
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        for frame in [&data, &data, &other, &overflow, &stop, &data] {
            tx.send(frame.clone()).unwrap();
        }
        drop(tx);
        let mut results = Vec::new();
        deliver_frames(rx, binary, batch, |body| {
            results.push(match body {
                InvokeResponseBody::Raw(bytes) => (true, bytes),
                InvokeResponseBody::Json(json) => (false, serde_json::from_str(&json).unwrap()),
            });
            Ok(())
        })
        .unwrap();
        let mut expected = if binary && batch {
            vec![(true, data.repeat(2))]
        } else {
            vec![(binary, data.clone()); 2]
        };
        expected.extend([
            (binary, other.clone()),
            (false, overflow.clone()),
            (false, stop.clone()),
            (binary, data.clone()),
        ]);
        assert_eq!(results, expected);
    }
}

#[test]
fn blocked_dispatcher_drains_a_sample_backlog_in_order() {
    // Model a blocked UI with a full backlog of 96 USB completions.
    let (tx, rx) = std::sync::mpsc::sync_channel(256);
    let mut expected = Vec::new();
    for index in 0..96 {
        let mut data = vec![3, 0x0b, 1, 0, 0x10, 0x10, 0x0f, 0];
        data.resize(4120, index);
        expected.extend_from_slice(&data);
        tx.try_send(data).unwrap();
    }
    drop(tx);
    let mut received = Vec::new();
    deliver_frames(rx, true, true, |body| {
        let InvokeResponseBody::Raw(bytes) = body else {
            panic!("expected binary samples")
        };
        assert!(bytes.len() <= 12 * 4120);
        received.extend(bytes);
        Ok(())
    })
    .unwrap();
    assert_eq!(received, expected);
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri binds named IPC fields and injected state separately"
)]
pub async fn probex_v2_open(
    vid: u16,
    pid: u16,
    serial_number: Option<String>,
    on_frame: Channel,
    binary_streams: Option<bool>,
    batch_streams: Option<bool>,
    on_external: Option<tauri::ipc::JavaScriptChannelId>,
    packed_steps: Option<bool>,
    webview: tauri::Webview,
    state: State<'_, ProbeXUsbState>,
) -> Result<(String, u32), String> {
    let _operation = state.cortex_operation.lock().await;
    let mut guard = state.active.lock().await;
    if let Some(prev) = guard.as_mut() {
        ensure_breakpoint_recovery_safe(prev)?;
        let previous = state.order()?.session;
        // Never retire the original handle if breakpoint recovery is unresolved.
        restore_arm_points(&state, prev, previous).await.map_err(|error| {
            format!("Cortex-M breakpoint cleanup on the original probe failed: {error}. If that target is disconnected, reset/reload it before restarting ProbeX.")
        })?;
        secondary_core::restore(&state, prev).await?;
    }
    let session_id = state.order()?.open()?;
    state.progress.notify_waiters();
    if let Some(prev) = guard.take() {
        prev.reader.abort();
        let _ = prev.reader.await;
    }
    state.io.close()?;
    state
        .worker
        .lock()
        .map_err(|_| "Debug worker unavailable")?
        .take();
    let lan = webview.state::<crate::lan_discovery::LanDiscoveryState>();
    let (product_label, bulk, mut rx_queue) =
        probe_link::open(vid, pid, serial_number, &lan).await?;
    let worker = worker::open(packed_steps.unwrap_or(false))?;
    // WebView2 dispatch can block for much longer than the probe ring.
    // Never run it on the executor that replenishes USB reads. A full queue
    // closes the channel instead of dropping arbitrary frames or receipts.
    let (frames, pending) = std::sync::mpsc::sync_channel(256);
    std::thread::Builder::new()
        .name("probex-frame-ipc".into())
        .spawn(move || {
            let _ = deliver_frames(
                pending,
                binary_streams.unwrap_or(false),
                batch_streams.unwrap_or(false),
                |body| on_frame.send(body),
            );
        })
        .map_err(|e| format!("Cannot start ProbeX frame dispatcher: {e}"))?;
    state.io.open(session_id)?;
    *state
        .worker
        .lock()
        .map_err(|_| "Debug worker unavailable")? = Some((session_id, worker));
    let (rx_broadcast, _) = broadcast::channel::<Vec<u8>>(128);
    let reader_tx = rx_broadcast.clone();
    let hello = std::sync::Arc::new(std::sync::Mutex::new(None));
    let cached = hello.clone();
    let reader = tauri::async_runtime::spawn(async move {
        let mut webview = Some(frames);
        while let Ok(data) = rx_queue.next().await {
            if data.is_empty() {
                continue;
            }
            if data.len() >= 8 && data[0] == 0 && data[6] == 1 {
                *cached.lock().unwrap() =
                    (data[1] == 1 && data[7] == 0).then(|| data[6..].to_vec());
            }
            if reader_tx.receiver_count() != 0 {
                let _ = reader_tx.send(data.clone());
            }
            // Replies consumed by Rust must not also enqueue WebView IPC events.
            if data.len() >= 8 && data[1] & 3 == 1 && data[3] & 0x80 != 0 {
                continue;
            }
            if webview
                .as_ref()
                .is_some_and(|tx| tx.try_send(data).is_err())
            {
                webview = None;
            }
        }
    });
    let external = on_external.map(|id| {
        let channel = id.channel_on(webview);
        let (tx, mut rx) =
            tokio::sync::watch::channel((0, crate::debug_engine::Target::Uncertain, false));
        tauri::async_runtime::spawn(async move {
            while rx.changed().await.is_ok() {
                let value = *rx.borrow_and_update();
                if channel.send(value).is_err() {
                    break;
                }
            }
        });
        tx
    });
    let mut handle = ActiveUsbHandle::new(bulk, reader, rx_broadcast);
    handle.swo_hello = hello;
    handle.external = external;
    *guard = Some(handle);
    Ok((product_label, session_id))
}

// Unknown or mixed operations cannot be treated as reads while a debugger
// owns execution. Use the same classification to invalidate cached stops.
// Both owners release the USB mutex while waiting. Unknown operations
// must still be refused when another caller acquires it between polls.
fn lease_allows(read_only: bool, control: Option<Control>) -> bool {
    read_only || control.is_some_and(|op| op.passive() || op.halt())
}

#[test]
fn temporary_and_gdb_leases_allow_only_observers_and_halt() {
    let allows = |tunnel, op, body: &[u8]| {
        lease_allows(observer(tunnel, op), Control::decode(tunnel, op, body))
    };
    for op in [7, 8, 12, 0x12, 0x1c, 0x27] {
        assert!(allows(1, op, &[]));
    }
    for op in [
        6, 9, 10, 11, 0x11, 0x13, 0x1d, 0x28, 0x2d, 0x30, 0x38, 0x39, 0x3a, 0xff,
    ] {
        assert!(!allows(1, op, &[6]));
    }
    assert!(!allows(0, 0x23, &[]));
    assert!(!allows(99, 1, &[]));
}

fn arm_dhcsr_target(bytes: &[u8]) -> Option<crate::debug_engine::Target> {
    let dhcsr = u32::from_le_bytes(bytes.try_into().ok()?);
    Some(if dhcsr & (1 << 17) != 0 {
        crate::debug_engine::Target::Halted
    } else {
        crate::debug_engine::Target::Running
    })
}

#[test]
fn arm_state_is_observed_from_s_halt_not_control_bits() {
    use crate::debug_engine::Target;
    assert_eq!(arm_dhcsr_target(&3u32.to_le_bytes()), Some(Target::Running));
    assert_eq!(
        arm_dhcsr_target(&0x20001u32.to_le_bytes()),
        Some(Target::Halted)
    );
    assert_eq!(arm_dhcsr_target(&[0; 3]), None);
}

// Only the two fixed IDR/CSW reads are passive. An arbitrary DAP batch
// can change target state. This does not relax the external USB lease.
fn ap_snapshot_request(payload: &[u8], base: Option<u64>) -> bool {
    let [_, _, _, _, link, flags, 2, 0, ops @ ..] = payload else {
        return false;
    };
    if !matches!((*link, *flags), (3, 0 | 0x80 | 0xc0) | (4, 0)) {
        return false;
    }
    match base {
        None => matches!(ops, [6,8,3,ap,0xfc,0,0,0,0,0,6,8,3,other,0,0,0,0,0,0] if ap==other),
        Some(base) => {
            *link == 3
                && base & 4095 == 0
                && base >> 52 == 0
                && ops.len() == 36
                && ops
                    .as_chunks::<18>()
                    .0
                    .iter()
                    .zip([0xdfc, 0xd00])
                    .all(|(item, offset)| {
                        item[..6] == [8, 16, 1, 0, 0, 0]
                            && item[6..14] == (base + offset).to_le_bytes()
                            && item[14..] == [0; 4]
                    })
        }
    }
}

#[test]
fn ap_snapshot_requires_both_reads_on_the_bound_component() {
    let base = 0x1_0000_4000u64;
    let mut body = vec![64, 66, 15, 0, 3, 0xc0, 2, 0];
    for offset in [0xdfc, 0xd00] {
        body.extend([8, 16, 1, 0, 0, 0]);
        body.extend((base + offset).to_le_bytes());
        body.extend([0; 4]);
    }
    assert!(ap_snapshot_request(&body, Some(base)));
    assert!(!ap_snapshot_request(&body, None));
    assert!(!ap_snapshot_request(&body, Some(0x4000)));
    for i in 6..body.len() {
        body[i] ^= 1;
        assert!(!ap_snapshot_request(&body, Some(base)));
        body[i] ^= 1;
    }
}

#[test]
fn ap_snapshot_is_not_a_generic_dap_write_permission() {
    let body = [
        64, 66, 15, 0, 3, 0, 2, 0, 6, 8, 3, 3, 0xfc, 0, 0, 0, 0, 0, 6, 8, 3, 3, 0, 0, 0, 0, 0, 0,
    ];
    assert!(ap_snapshot_request(&body, None));
    let mut diagnostic = body;
    diagnostic[5] = 0x80;
    assert!(ap_snapshot_request(&diagnostic, None));
    diagnostic[4] = 4;
    assert!(!ap_snapshot_request(&diagnostic, None));
    for index in [6, 10, 11, 12, 20, 21, 22, 24] {
        let mut changed = body;
        changed[index] ^= 2;
        assert!(!ap_snapshot_request(&changed, None));
    }
    assert!(!observer(3, 0x0b));
}

fn observer(tunnel: u8, op: u8) -> bool {
    matches!(
        (tunnel, op),
        (
            1,
            0x01 | 0x05 | 0x07 | 0x0c | 0x12 | 0x1c | 0x1e | 0x27 | 0x3b..=0x3e
        )
    )
}

#[test]
fn raw_writes_cannot_masquerade_as_observers() {
    for op in [0x11, 0x13, 0x1d, 0x1f, 0x28, 0x39, 0x3a, 0xff] {
        assert!(!observer(1, op));
    }
    assert!(observer(1, 0x1c));
    assert!(!observer(3, 9));
}

#[tauri::command]
pub async fn probex_v2_send(
    session_id: u32,
    serial: u64,
    frame: Vec<u8>,
    startup: Option<String>,
    state: State<'_, ProbeXUsbState>,
) -> Result<Option<Vec<u8>>, String> {
    if frame.len() < 8
        || frame.len() != 8 + u16::from_le_bytes([frame[4], frame[5]]) as usize
        || frame[3] & 0x80 != 0
        || frame[1] & 3 != 0
    {
        return Err("Invalid USB request".into());
    }
    // Refuse WCH and non-RISC-V CONFIGURE before USB I/O. Cortex-M uses the
    // ARM CoreSight tunnel (0x03), including raw attach and RTT operations.
    if frame[0] == 4 || (frame[0] == 0 && frame[6] == 0x21 && !matches!(frame.get(8), Some(1 | 2)))
    {
        return Err("Unsupported target transport".into());
    }
    let control = Control::decode(frame[0], frame[6], &frame[8..]);
    if control.is_some_and(Control::halt) {
        let mut order = state.order()?;
        order.verify(session_id)?;
        order.halt = order.halt.max(serial);
    }
    let _operation = if frame[0] == 3 {
        Some(state.cortex_operation.lock().await)
    } else {
        None
    };
    let mut guard = state.active.lock().await;
    {
        let mut order = state.order()?;
        order.verify(session_id)?;
        if let Some(op) = control.filter(|op| !op.passive()) {
            let kind = match op {
                op if op.halt() => CaptureAction::Halt,
                op if op.advances() => CaptureAction::Step,
                _ => CaptureAction::Reset,
            };
            if !order.start(session_id, serial, kind)? {
                return Err("Cancelled by HALT".into());
            }
        }
    }
    let handle = guard.as_mut().ok_or("ProbeX USB 尚未打开")?;
    let read_only = observer(frame[0], frame[6]);
    if handle.gdb_flashing {
        return Err("GDB Flash programming is active".into());
    }
    if !lease_allows(read_only, control) {
        if handle.engine.gdb_active() {
            return Err("GDB owns execution".into());
        }
        if handle.engine.temporary {
            return Err("Temporary step active".into());
        }
    }
    // Serialize Desktop trigger mutations through the same USB lock as
    // acquisition of a GDB lease. Record only confirmed installations.
    if (frame[0], frame[6]) == (1, 0x3a) && frame.len() >= 17 && matches!(frame[8], 1..=4) {
        let hart = u32::from_le_bytes(frame[13..17].try_into().unwrap());
        if hart != handle.engine.selected_hart() {
            return Err("Wrong trigger hart".into());
        }
        let args = &frame[17..];
        let mut pkt = state
            .exchange_packet(handle, 1, 0x3a, frame[7], &frame[8..], 3000)
            .await?;
        if pkt[7] == 0 && pkt[1] & 4 == 0 && pkt.get(8..10) == Some(&[0, 0]) {
            if frame[8] == 1 {
                if let (Ok(spec), Ok(remove)) = (args.try_into(), executor::removal_args(&pkt[8..]))
                {
                    handle
                        .desktop_points
                        .insert((hart, remove[0]), (spec, remove));
                }
            } else if let Some(&slot) = args.first().filter(|_| frame[8] == 2) {
                if handle
                    .desktop_points
                    .get(&(hart, slot))
                    .is_some_and(|(_, r)| r == args)
                {
                    handle.desktop_points.remove(&(hart, slot));
                }
            }
        }
        pkt[2..4].copy_from_slice(&frame[2..4]);
        return Ok(Some(pkt));
    }
    if let Some(op) = control {
        handle.engine.admit_external(op)?;
        if matches!(op, Control::Release | Control::Configure) {
            secondary_core::restore(&state, handle).await?;
        }
        let prepare = op == Control::Select
            && startup.as_deref() == Some("rom-park-v1")
            && frame[8..] == 1u32.to_le_bytes()
            && handle.cpu1.is_none();
        if op == Control::Select {
            if handle.engine.programming {
                return Err("Programming active".into());
            }
            handle.snapshot = None;
        }
        // Consume the internal tag in Rust. Restore the caller's tag only after
        // committing evidence, preserving wire errors and existing JS decoders.
        let result = async {
            if prepare {
                secondary_core::prepare(&state, handle).await?;
            }
            state
                .exchange_packet(handle, frame[0], frame[6], frame[7], &frame[8..], 3000)
                .await
        }
        .await;
        if prepare && !matches!(&result, Ok(p) if p[7] == 0 && p[1] & 4 == 0) {
            secondary_core::restore(&state, handle).await?;
        }
        let mut pkt = result?;
        pkt[2..4].copy_from_slice(&frame[2..4]);
        return Ok(Some(pkt));
    }
    if matches!((frame[0], frame[6]), (1, 0x2d)) && frame.len() > 8 {
        if handle.engine.gdb_active() || handle.engine.temporary || handle.engine.programming {
            return Err("Debug session busy".into());
        }
        handle.engine.interrupt();
    }
    let native = frame[0] == 3 && frame[6] == 0x0e && frame.len() >= 24;
    let select =
        frame[0] == 3 && frame[6] == 2 && frame.get(8..10) == Some(&[8, 1]) && frame.len() >= 14;
    if native || select {
        let result = state
            .exchange_packet(handle, 3, frame[6], frame[7], &frame[8..], 3000)
            .await;
        let mut packet = match result {
            Ok(packet) => packet,
            Err(error) => {
                handle.engine.invalidate();
                return Err(error);
            }
        };
        let valid = packet[7] == 0
            && packet[1] & 4 == 0
            && (!native
                || (packet.len() == 40 && packet[8] == frame[8] && packet[9..11] == [0, 0]));
        if valid {
            let ap = if native { frame[9] } else { frame[13] };
            let changed = handle.engine.selected_hart() != u32::from(ap);
            handle.engine.set_hart(u32::from(ap));
            let target = if native && matches!(frame[8], 1..=6) {
                arm_dhcsr_target(&packet[24..28]).unwrap()
            } else if changed {
                crate::debug_engine::Target::Uncertain
            } else {
                handle.engine.target
            };
            if changed || target != handle.engine.target || (native && frame[8] != 6) {
                handle.engine.target = target;
                handle.engine.revision += 1;
                handle.snapshot = None;
            }
        } else {
            handle.engine.invalidate();
        }
        packet[2..4].copy_from_slice(&frame[2..4]);
        return Ok(Some(packet));
    }
    // Writes can change registers or memory without changing the halt state.
    if !read_only {
        // Invalidate pending task walks on actual Desktop writes, without
        // treating unrelated stream/telemetry operations as a new CPU stop.
        if matches!((frame[0], frame[6]), (1, 0x11 | 0x13 | 0x1d | 0x1f | 0x28)) {
            handle.engine.revision += 1;
        }
        handle.snapshot = None;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(3500);
    handle.bulk.send(frame, deadline).await?;
    Ok(None)
}

#[tauri::command]
pub async fn probex_programming(
    session_id: u32,
    active: bool,
    state: State<'_, ProbeXUsbState>,
) -> Result<(), String> {
    let _operation = state.cortex_operation.lock().await;
    let mut guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    let handle = guard.as_mut().ok_or("USB closed")?;
    handle.engine.program(active)
}

#[tauri::command]
pub async fn probex_native_snapshot(
    session_id: u32,
    state: State<'_, ProbeXUsbState>,
) -> Result<Option<NativeSnapshot>, String> {
    let guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    let handle = guard.as_ref().ok_or("USB closed")?;
    Ok(handle.current_snapshot().cloned())
}

#[tauri::command]
pub async fn probex_debug_state(
    session_id: u32,
    state: State<'_, ProbeXUsbState>,
) -> Result<serde_json::Value, String> {
    let guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    let handle = guard.as_ref().ok_or("USB closed")?;
    let engine = &handle.engine;
    let mut snapshot = serde_json::json!(engine);
    snapshot["sessionId"] = session_id.into();
    snapshot["gdbPoints"] = serde_json::json!(guard.as_ref().unwrap().gdb_points);
    snapshot["triggerSequence"] = guard.as_ref().unwrap().trigger_order.sequence.into();
    snapshot["gdb"] = engine.gdb_active().into();
    snapshot["programming"] = (engine.programming || handle.gdb_flashing).into();
    snapshot["gdbRecovery"] = serde_json::json!(handle
        .gdb_arm_recovery
        .as_ref()
        .map(gdb_arm_recovery_message));
    snapshot["session"] = guard.as_ref().unwrap().workbench.view();
    Ok(snapshot)
}

fn gdb_arm_recovery_message(recovery: &crate::gdb_server::ArmRecovery) -> String {
    format!(
        "GDB could not restore {} Cortex-M debug point(s) on AP {}. Keep the original target attached and retry Stop GDB. If the original connection is lost, reset/reload that target before restarting ProbeX. No saved writes will be applied to a new connection.",
        recovery.count(), recovery.ap(),
    )
}

fn ensure_breakpoint_recovery_safe(handle: &ActiveUsbHandle) -> Result<(), String> {
    if let Some(recovery) = &handle.gdb_arm_recovery {
        return Err(gdb_arm_recovery_message(recovery));
    }
    if handle.engine.gdb_active() {
        return Err("Stop the GDB server before disconnecting the probe".into());
    }
    Ok(())
}

async fn restore_arm_points(
    state: &ProbeXUsbState,
    handle: &mut ActiveUsbHandle,
    session: u32,
) -> Result<(), String> {
    use crate::cortex_async::AsyncBridge;
    use crate::cortex_bridge::ExchangeReply;
    use crate::cortex_engine::{arm_points, forget_thumb_steps, recover_point};

    let points = arm_points(session);
    if points.is_empty() {
        forget_thumb_steps(session);
        return Ok(());
    }
    let route = handle.script_route;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::task::spawn_blocking(move || {
        let mut result = Ok(());
        for (token, point) in points {
            result = result.and(recover_point(
                AsyncBridge(tx.clone()),
                session,
                token,
                point,
                route,
            ));
        }
        result
    });
    // The close path already holds the USB lease. Pump requests directly
    // instead of trying to acquire the same handle through the debug worker.
    while let Some(frame) = rx.recv().await {
        let response = state
            .exchange_packet(
                handle,
                frame.tunnel,
                frame.opcode,
                0,
                &frame.body,
                frame.timeout_ms,
            )
            .await
            .and_then(|packet| {
                if packet.len() < 8 || packet[1] & 4 != 0 {
                    return Err("Invalid breakpoint cleanup reply".into());
                }
                Ok(ExchangeReply {
                    status: packet[7],
                    body: packet[8..].to_vec(),
                })
            });
        if frame.reply.send(response).is_err() {
            break;
        }
    }
    task.await.map_err(|e| e.to_string())??;
    forget_thumb_steps(session);
    Ok(())
}

#[tauri::command]
pub async fn probex_v2_close(
    session_id: u32,
    state: State<'_, ProbeXUsbState>,
) -> Result<(), String> {
    let _operation = state.cortex_operation.lock().await;
    let mut guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    if let Some(handle) = guard.as_mut() {
        ensure_breakpoint_recovery_safe(handle)?;
        crate::cortex_engine::abort_queries();
        restore_arm_points(&state, handle, session_id).await?;
    }
    state.io.close()?;
    state
        .worker
        .lock()
        .map_err(|_| "Debug worker unavailable")?
        .take();
    state.progress.notify_waiters();
    if let Some(mut handle) = guard.take() {
        let cleanup = session::clear(&state, &mut handle).await;
        let restored = secondary_core::restore(&state, &mut handle).await;
        // Cancel the pending IN transfer even when the probe is completely idle.
        handle.reader.abort();
        let _ = handle.reader.await;
        return restored.and(cleanup);
    }
    Ok(())
}

// A single native reader drains the named SysView RTT ring while the WebView
// is busy drawing. A reserved tag prevents duplicate delivery to JS.
struct TraceReader {
    data: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    worker: tauri::async_runtime::JoinHandle<Result<(), String>>,
}
impl Drop for TraceReader {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[tauri::command]
pub async fn trace_rtt(
    session_id: u32,
    state: State<'_, ProbeXUsbState>,
    op: String,
    route: Vec<u8>,
) -> Result<tauri::ipc::Response, String> {
    let mut guard = state.active.lock().await;
    state.order()?.verify(session_id)?;
    let handle = guard.as_mut().ok_or("ProbeX disconnected")?;
    if op == "start" {
        if handle.engine.temporary
            || handle.engine.programming
            || handle.engine.gdb_active()
            || handle.trace.is_some()
            || route.len() != 27
            || route[0] > 15
            || u16::from_le_bytes([route[1], route[2]]) > 8152
        {
            return Err("Invalid RTT stream".into());
        }
        // The sleeping monitor checks this epoch under the same lock before
        // its next exchange. Hand off cleanly instead of reporting USB loss.
        handle.engine.interrupt();
        let data = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let buffer = data.clone();
        let stopping = stop.clone();
        let bulk = handle.bulk.clone();
        let mut rx = handle.rx_broadcast.subscribe();
        let worker = tauri::async_runtime::spawn(async move {
            let mut req = vec![1, 0, 255, 255, 27, 0, 0x31, 0];
            req.extend(route);
            loop {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                bulk.send(req.clone(), deadline).await?;
                let pkt = tokio::time::timeout_at(deadline, async {
                    loop {
                        let pkt = rx.recv().await.map_err(|e| e.to_string())?;
                        if is_trace_reply(&pkt) {
                            return Ok::<_, String>(pkt);
                        }
                    }
                })
                .await
                .map_err(|_| "SystemView RTT timeout")??;
                if pkt.len() < 18 || pkt[7] != 0 || pkt[1] & 3 != 1 {
                    return Err(format!("SystemView RTT response {:?}", &pkt[..8]));
                }
                let count = u16::from_le_bytes([pkt[8], pkt[9]]) as usize;
                if pkt.len() != 18 + count {
                    return Err("Invalid RTT length".into());
                }
                {
                    let mut buf = buffer.lock().map_err(|e| e.to_string())?;
                    if buf.len() + count > 8 * 1024 * 1024 {
                        return Err("SystemView 接收积压超过 8 MiB，采集已停止".into());
                    }
                    buf.extend_from_slice(&pkt[18..]);
                }
                if stopping.load(Ordering::Acquire) && count == 0 {
                    return Ok(());
                }
                if count < 512 {
                    tokio::time::sleep(Duration::from_millis(3)).await;
                }
            }
        });
        handle.trace = Some(TraceReader { data, stop, worker });
        return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
    }
    let reader = handle.trace.as_mut().ok_or("No RTT reader")?;
    let data = reader.data.clone();
    if op == "stop" || reader.worker.inner().is_finished() {
        reader.stop.store(true, Ordering::Release);
        let result = tokio::time::timeout(Duration::from_secs(2), &mut reader.worker).await;
        handle.trace.take();
        result
            .map_err(|_| "SystemView stop timeout")?
            .map_err(|e| e.to_string())??;
    }
    let bytes = std::mem::take(&mut *data.lock().map_err(|e| e.to_string())?);
    Ok(tauri::ipc::Response::new(bytes))
}

fn is_trace_reply(data: &[u8]) -> bool {
    data.len() >= 8 && data[0] == 1 && data[2..4] == [255, 255] && data[6] == 0x31
}

#[test]
fn native_and_compatibility_commands_share_one_order() {
    let mut scheduler = CommandOrder::default();
    let id = scheduler.open().unwrap();
    assert!(scheduler.start(id, 7, CaptureAction::Step).unwrap());
    assert!(scheduler.start(id, 7, CaptureAction::Reset).is_err());
    scheduler.halt = 10;
    assert!(!scheduler.start(id, 9, CaptureAction::Step).unwrap());
    assert!(scheduler.start(id, 11, CaptureAction::Monitor).unwrap());
    assert!(scheduler.start(id, 10, CaptureAction::Halt).unwrap());
    assert!(scheduler.start(id, 10, CaptureAction::Halt).is_err());
    scheduler.cancelled_monitor = 12;
    assert!(!scheduler.start(id, 12, CaptureAction::Monitor).unwrap());
    assert!(scheduler.cancelled(id, 12, CaptureAction::RunTo));
    assert!(!scheduler.cancelled(id, 13, CaptureAction::RunTo));
    assert!(!scheduler.cancelled(id, 12, CaptureAction::Step));
    assert!(scheduler.cancelled(id, 9, CaptureAction::RunTo));
    let next = scheduler.open().unwrap();
    assert!(scheduler.start(id, 13, CaptureAction::Halt).is_err());
    assert!(scheduler.start(next, 1, CaptureAction::Step).unwrap());
}

pub(crate) const TRIGGER_BANK_FULL: &str = "RV32 trigger bank full (clean RESOURCE_CONFLICT)";
