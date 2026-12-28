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
#[ignore = "requires an idle SWD probe with DAP batching via PROBEX_TCP or PROBEX_HIL_PROBE"]
async fn swd_link_hil() -> Result<(), String> {
    with_probe(async |state, session, id, hz| {
        let caps = {
            let guard = state.active.lock().await;
            let handle = guard.as_ref().ok_or("Probe disconnected")?;
            ArmDfpCapabilities::decode_body(&state.swd_frame(handle, 10, &[]).await?)
                .map_err(|e| e.to_string())?
                .ok_or("DAP batching unavailable")?
        };
        let widths = hil_widths(caps.max_operations)?;
        let check = SwdCheck::new(513)?;
        for round in 0..12 {
            for pos in 0..3 {
                let width = widths[(pos + round) % 3];
                let start = std::time::Instant::now();
                let report = if width == 0 {
                    state.swd_check(session, None, hz, check).await?
                } else {
                    let guard = state.active.lock().await;
                    let handle = guard.as_ref().ok_or("Probe disconnected")?;
                    let mut caps = caps;
                    caps.max_operations = width;
                    let packets = check.packets(caps, hz, 4092).map_err(|e| e.to_string())?;
                    let mut items = Vec::new();
                    for packet in &packets {
                        let reply = state.swd_frame(handle, 11, packet).await?;
                        items.extend(SwdCheck::decode(packet, &reply)?);
                    }
                    check.report(&items, packets.len())?
                };
                let elapsed = start.elapsed().as_micros();
                if !report.starts_with(&format!("DPIDR={id:#010x} samples=513 ")) {
                    return Err(report);
                }
                println!("Insight {round} {width} {elapsed} {report}");
            }
        }
        let (_, lease) = state.claim_gdb(session, Some((0, 0))).await?;
        if state.swd_check(session, None, hz, check).await.is_ok() {
            return Err("SWD check ignored GDB ownership".into());
        }
        drop(lease);
        Ok(())
    })
    .await
}

#[cfg(test)]
async fn with_probe(
    run: impl AsyncFnOnce(Arc<ProbeXUsbState>, u32, u32, u32) -> Result<(), String>,
) -> Result<(), String> {
    let endpoint = probe_link::endpoint()
        .or_else(|| {
            std::env::var("PROBEX_HIL_PROBE")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .ok_or("Specify PROBEX_TCP or PROBEX_HIL_PROBE")?;
    let requested = match std::env::var("PROBEX_HIL_HZ") {
        Ok(value) => value.parse::<u32>().map_err(|e| e.to_string())?,
        Err(_) => 20_000_000,
    };
    let (_, bulk, mut stream) =
        probe_link::open(0x34b7, 0x8003, Some(endpoint), &Default::default()).await?;
    let state = Arc::new(ProbeXUsbState::default());
    let session = state.order()?.open()?;
    let (rx_broadcast, _) = tokio::sync::broadcast::channel(128);
    let tx = rx_broadcast.clone();
    let reader = tauri::async_runtime::spawn(async move {
        while let Ok(pkt) = stream.next().await {
            let _ = tx.send(pkt);
        }
    });
    let mut h = ActiveUsbHandle::new(bulk, reader, rx_broadcast);
    if let Err(error) = state
        .exchange(&mut h, 0, 1, 0, &[2, 2, 0, 0xfc, 0x0f], 3000)
        .await
    {
        h.reader.abort();
        return Err(error);
    }
    let probe = async {
        let packet = state.exchange_packet(&mut h, 0, 0x20, 0, &[], 3000).await?;
        let hz = hil_clock(requested, packet[7], packet[1] & 4 != 0, &packet[8..])?;
        println!("SWD requested_hz={requested} selected_hz={hz}");
        let reply = state.swd_frame(&h, 1, &hz.to_le_bytes()).await?;
        Ok((hil_dpidr(reply)?, hz))
    }
    .await;
    *state.active.lock().await = Some(h);
    let result = match probe {
        Ok((id, hz)) => run(state.clone(), session, id, hz).await,
        Err(error) => Err(error),
    };
    let mut handle = state
        .active
        .lock()
        .await
        .take()
        .ok_or("Probe disconnected")?;
    let release = state.exchange(&mut handle, 0, 0x23, 0, &[], 3000).await;
    handle.reader.abort();
    match (result, release) {
        (Err(test), Err(error)) => Err(format!("{test}. Release failed: {error}")),
        (_, Err(error)) => Err(error),
        (result, _) => result,
    }
}

#[cfg(test)]
fn hil_clock(requested: u32, status: u8, failed: bool, body: &[u8]) -> Result<u32, String> {
    // Only an explicit UnsupportedOpcode denotes legacy firmware.
    if status == 1 {
        return Ok(if requested == 0 { 1_000_000 } else { requested });
    }
    if status != 0 || failed {
        return Err(format!("Transport enumeration failed ({status})"));
    }
    let mut reply = vec![0x20, 0];
    reply.extend_from_slice(body);
    let caps = probex_core::Session::decode_transport_list(&reply).map_err(|e| e.to_string())?;
    let swd = caps.arm_swd.ok_or("SWD unavailable")?;
    swd.frequencies_hz
        .into_iter()
        .filter(|&v| requested == 0 || v <= requested)
        .max()
        .ok_or_else(|| format!("No supported SWD clock at or below {requested} Hz"))
}

#[test]
fn negotiate_hil_swd_clock() {
    let mut b = vec![0; 28];
    b[0] = 1;
    b[4] = 3;
    b[5] = 1;
    b[12..].copy_from_slice(&((1u128 << 101) | (1 << 107) | 2).to_le_bytes());
    for (req, want) in [
        (0, 1000000),
        (20000000, 1000000),
        (800000, 500000),
        (100000, 100000),
    ] {
        assert_eq!(hil_clock(req, 0, false, &b), Ok(want));
    }
    assert!(hil_clock(99999, 0, false, &b).is_err());
    assert!(hil_clock(1000000, 0, false, &b[..27]).is_err());
    assert!(hil_clock(1000000, 4, true, &[]).is_err());
    assert_eq!(hil_clock(500000, 1, true, &[]), Ok(500000));
    b[4] = 1;
    assert!(hil_clock(1000000, 0, false, &b).is_err());
}

#[cfg(test)]
fn hil_dpidr(reply: Vec<u8>) -> Result<u32, String> {
    match reply.as_slice() {
        [1, _, _, _, a, b, c, d, ..] => Ok(u32::from_le_bytes([*a, *b, *c, *d])),
        _ => Err(format!("Invalid SWD probe reply {reply:02x?}")),
    }
}

#[cfg(test)]
fn hil_widths(limit: u8) -> Result<[u8; 3], String> {
    if limit == 0 {
        return Err("Probe does not support DAP batches".into());
    }
    Ok([(limit / 2).clamp(1, 16), limit, 0])
}

#[test]
fn hil_batches_stay_within_the_advertised_limit() {
    assert!(hil_dpidr(vec![1; 7]).is_err());
    assert!(hil_dpidr(vec![0; 8]).is_err());
    assert!(hil_widths(0).is_err());
    assert_eq!(hil_widths(1).unwrap(), [1, 1, 0]);
    assert_eq!(hil_widths(16).unwrap(), [8, 16, 0]);
    assert_eq!(hil_widths(64).unwrap(), [16, 64, 0]);
}

#[cfg(test)]
mod memory_hil;
