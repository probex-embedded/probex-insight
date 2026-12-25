// SPDX-License-Identifier: BSD-3-Clause
use super::{probe_link, ActiveUsbHandle, ProbeXUsbState};
use probex_core::{ArmDfpCapabilities, SwdCheck};
use std::sync::Arc;

#[tauri::command]
pub async fn probex_swd_check(
    state: tauri::State<'_, ProbeXUsbState>,
    session_id: u32,
    clock_hz: u32,
    count: u16,
) -> Result<String, String> {
    state
        .swd_check(session_id, None, clock_hz, SwdCheck::new(count)?)
        .await
}

impl ProbeXUsbState {
    pub(crate) async fn swd_check(
        &self,
        session: u32,
        owner: Option<(&Arc<()>, crate::gdb_server::ArmGdb)>,
        clock: u32,
        check: SwdCheck,
    ) -> Result<String, String> {
        let guard = self.active.lock().await;
        self.order()?.verify(session)?;
        let h = guard.as_ref().ok_or("Probe disconnected")?;
        let lease = owner.map(|(lease, _)| Arc::downgrade(lease));
        if !h.engine.owns_debug(lease.as_ref())
            || h.engine.temporary
            || h.engine.programming
            || h.gdb_flashing
            || h.trace.is_some()
            || h.gdb_arm_recovery.is_some()
            || owner.is_some_and(|(_, arm)| {
                h.script_epoch != arm.epoch
                    || h.engine.selected_hart() != u32::from(arm.ap)
                    || !h.engine.halted()
            })
        {
            return Err("SWD session busy or stale".into());
        }
        let start = std::time::Instant::now();
        let caps = self.swd_frame(h, 10, &[]).await?;
        let caps = ArmDfpCapabilities::decode_body(&caps)
            .map_err(|e| e.to_string())?
            .ok_or("Unsupported DAP batch version")?;
        let packets = check
            .packets(caps, clock, 4092)
            .map_err(|e| e.to_string())?;
        let depth = if matches!(h.bulk, probe_link::Sender::Tcp(_)) && caps.max_operations > 16 {
            4
        } else {
            1
        };
        let mut items = Vec::new();
        // Keep one lease across all tags. Join even on failure to drain every admitted reply.
        for group in packets.chunks(depth) {
            let read = |index: usize| async move {
                let Some(packet) = group.get(index) else {
                    return Ok::<_, String>(Vec::new());
                };
                let body = self.swd_frame(h, 11, packet).await?;
                SwdCheck::decode(packet, &body)
            };
            let (a, b, c, d) = tokio::join!(biased;read(0),read(1),read(2),read(3));
            for result in [a, b, c, d] {
                items.extend(result?)
            }
        }
        let report = check.report(&items, packets.len())?;
        Ok(format!(
            "{report} elapsed_us={}",
            start.elapsed().as_micros()
        ))
    }

    async fn swd_frame(&self, h: &ActiveUsbHandle, op: u8, body: &[u8]) -> Result<Vec<u8>, String> {
        let packet = self.transfer(h, 3, op, 0, body, 3000).await?;
        if packet[7] != 0 || packet[1] & 4 != 0 {
            return Err(format!("SWD batch failed (status {})", packet[7]));
        }
        Ok(packet[8..].to_vec())
    }
}

#[tokio::test]
#[ignore = "requires PROBEX_TCP pointing to an idle 64-operation SWD probe"]
async fn swd_link_hil() {
    let endpoint = probe_link::endpoint().expect("PROBEX_TCP=ip:port");
    let (_, bulk, mut stream) = probe_link::open(0x34b7, 0x8003, Some(endpoint))
        .await
        .unwrap();
    let state = ProbeXUsbState::default();
    let session = state.order().unwrap().open().unwrap();
    let (rx_broadcast, _) = tokio::sync::broadcast::channel(128);
    let tx = rx_broadcast.clone();
    let reader = tauri::async_runtime::spawn(async move {
        while let Ok(pkt) = stream.next().await {
            let _ = tx.send(pkt);
        }
    });
    let mut h = ActiveUsbHandle::new(bulk, reader, rx_broadcast);
    state
        .exchange(&mut h, 0, 1, 0, &[2, 2, 0, 0xfc, 0x0f], 3000)
        .await
        .unwrap();
    let hz = 20_000_000u32;
    let probe = state.swd_frame(&h, 1, &hz.to_le_bytes()).await.unwrap();
    let id = u32::from_le_bytes(probe[4..8].try_into().unwrap());
    let caps = ArmDfpCapabilities::decode_body(&state.swd_frame(&h, 10, &[]).await.unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(caps.max_operations, 64);
    *state.active.lock().await = Some(h);
    let check = SwdCheck::new(513).unwrap();
    for round in 0..12 {
        for pos in 0..3 {
            let width = [16, 64, 0][(pos + round) % 3];
            let start = std::time::Instant::now();
            let report = if width == 0 {
                state.swd_check(session, None, hz, check).await.unwrap()
            } else {
                let guard = state.active.lock().await;
                let handle = guard.as_ref().unwrap();
                let mut caps = ArmDfpCapabilities::decode_body(
                    &state.swd_frame(handle, 10, &[]).await.unwrap(),
                )
                .unwrap()
                .unwrap();
                caps.max_operations = width;
                let packets = check.packets(caps, hz, 4092).unwrap();
                let mut items = Vec::new();
                for packet in &packets {
                    let reply = state.swd_frame(handle, 11, packet).await.unwrap();
                    items.extend(SwdCheck::decode(packet, &reply).unwrap());
                }
                check.report(&items, packets.len()).unwrap()
            };
            let elapsed = start.elapsed().as_micros();
            assert!(report.starts_with(&format!("DPIDR={id:#010x} samples=513 ")));
            println!("Insight {round} {width} {elapsed} {report}");
        }
    }
    let (_, lease) = state.claim_gdb(session, Some((0, 0))).await.unwrap();
    assert!(state.swd_check(session, None, hz, check).await.is_err());
    drop(lease);
    let mut handle = state.active.lock().await.take().unwrap();
    state
        .exchange(&mut handle, 0, 0x23, 0, &[], 3000)
        .await
        .unwrap();
    handle.reader.abort();
}
