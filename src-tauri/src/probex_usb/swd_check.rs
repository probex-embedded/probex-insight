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
    let (state, session, h, id, hz) = hil_probe().await;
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

#[cfg(test)]
async fn hil_probe() -> (ProbeXUsbState, u32, ActiveUsbHandle, u32, u32) {
    let endpoint = probe_link::endpoint().expect("PROBEX_TCP=ip:port");
    let (_, bulk, mut stream) =
        probe_link::open(0x34b7, 0x8003, Some(endpoint), &Default::default())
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
    (state, session, h, id, hz)
}

#[tokio::test]
#[ignore = "requires PROBEX_TCP pointing to a powered Pico 2 on AP1, run alone"]
async fn rp2350_memory_hil() {
    let (state, _, mut h, id, hz) = hil_probe().await;
    assert_eq!(id, 0x4c013477);
    let request = |address: u32, words: u16| {
        let mut body = hz.to_le_bytes().to_vec();
        body.extend(address.to_le_bytes());
        body.extend(words.to_le_bytes());
        body.extend([1, 0]);
        body
    };
    let mut expected = None;
    for i in 0..12 {
        for pipelined in [i % 2 == 0, i % 2 != 0] {
            let start = std::time::Instant::now();
            let mut data = vec![];
            let words = if pipelined { 2040 } else { 1020 };
            for offset in (0..4080).step_by(words) {
                let body = request(0x10000000 + offset as u32 * 4, words as u16);
                data.extend(state.exchange(&mut h, 3, 3, 0, &body, 3000).await.unwrap());
            }
            let elapsed = start.elapsed().as_micros();
            assert_eq!(data.len(), 16320);
            assert_eq!(expected.get_or_insert_with(|| data.clone()), &data);
            println!("xip{} {elapsed}", u8::from(pipelined));
        }
    }
    state.exchange(&mut h, 0, 0x23, 0, &[], 3000).await.unwrap();
    h.reader.abort();
}

#[tokio::test]
#[ignore = "requires a halted Pico 2 on AP1 with reserved scratch RAM, run alone"]
async fn rp2350_write_hil() {
    let (state, _, mut h, id, hz) = hil_probe().await;
    assert_eq!(id, 0x4c013477);
    let address = u32::from_str_radix(&std::env::var("PROBEX_SCRATCH").unwrap(), 16).unwrap();
    assert!(address.is_multiple_of(4) && (0x20000000..=0x20080000 - 8160).contains(&address));
    let request = |address: u32, words: u16| {
        let mut body = hz.to_le_bytes().to_vec();
        body.extend(address.to_le_bytes());
        body.extend(words.to_le_bytes());
        body.extend([1, 0]);
        body
    };
    let word = |data: Vec<u8>| u32::from_le_bytes(data.try_into().unwrap());
    assert_eq!(
        word(
            state
                .swd_frame(&h, 3, &request(0xe000ed00, 1))
                .await
                .unwrap()
        ),
        0x411fd210
    );
    assert_ne!(
        word(
            state
                .swd_frame(&h, 3, &request(0xe000edf0, 1))
                .await
                .unwrap()
        ) & (1 << 17),
        0
    );
    let read = request(address, 2040);
    let backup = state.exchange(&mut h, 3, 3, 0, &read, 3000).await.unwrap();
    assert_eq!(backup.len(), 8160);
    let mut write = read.clone();
    write.extend(
        backup
            .iter()
            .enumerate()
            .map(|(i, b)| b ^ ((i % 255 + 1) as u8)),
    );
    let result = async {
        state.exchange(&mut h, 3, 4, 0, &write, 3000).await?;
        state.exchange(&mut h, 3, 3, 0, &read, 3000).await
    }
    .await;
    let mut restore = read.clone();
    restore.extend_from_slice(&backup);
    state
        .exchange(&mut h, 3, 4, 0, &restore, 3000)
        .await
        .unwrap();
    assert!(state.exchange(&mut h, 3, 3, 0, &read, 3000).await.unwrap() == backup);
    state.exchange(&mut h, 0, 0x23, 0, &[], 3000).await.unwrap();
    h.reader.abort();
    assert!(result.unwrap() == write[12..]);
}
