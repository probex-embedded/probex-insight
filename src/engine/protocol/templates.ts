// SPDX-License-Identifier: BSD-3-Clause
// ============================================================================
// Ready-to-Run Host & Bridge Templates for ProbeX USB V2.0
// ============================================================================

export const PROBEX_USB_WS_DAEMON_TEMPLATE = `// probex-usb-daemon.mjs — ProbeX USB V2.0 Transparent WinUSB <-> Binary WebSocket Bridge
// Usage:
//   npm install usb ws
//   node probex-usb-daemon.mjs
//
// Connects ProbeX Insight WebUI (ws://127.0.0.1:3333) directly to physical ProbeX hardware
// (VID 0x34B7, PID 0x8003, Interface 0, Bulk OUT 0x02, Bulk IN 0x81) with zero frame re-encoding.

import { WebSocketServer } from 'ws';
import { findByIds } from 'usb';

const VID = 0x34b7;
const PID = 0x8003;
const IFACE_NUM = 0;
const EP_OUT_ADDR = 0x02;
const EP_IN_ADDR = 0x81;
const PORT = Number(process.env.PROBEX_WS_PORT || 3333);

const wss = new WebSocketServer({ host: '127.0.0.1', port: PORT });
console.log(\`[ProbeX V2.0 Daemon] Listening on ws://127.0.0.1:\${PORT}\`);

wss.on('connection', (ws) => {
  ws.binaryType = 'nodebuffer';
  const dev = findByIds(VID, PID);
  if (!dev) {
    console.error('[ProbeX V2.0] No ProbeX USB device (34B7:8003) found');
    ws.close(1011, 'ProbeX USB device 34B7:8003 not found');
    return;
  }

  dev.open();
  const iface = dev.interface(IFACE_NUM);
  if (process.platform === 'linux' && iface.isKernelDriverActive()) {
    iface.detachKernelDriver();
  }
  iface.claim();

  const epOut = iface.endpoint(EP_OUT_ADDR);
  const epIn = iface.endpoint(EP_IN_ADDR);
  const maxPktOut = epOut.descriptor.wMaxPacketSize || 512;

  epIn.on('data', (chunk) => {
    if (ws.readyState === 1) ws.send(chunk, { binary: true });
  });
  epIn.on('error', (err) => console.error('[EP IN err]', err.message));
  epIn.startPoll(4, 8192);

  ws.on('message', (data, isBinary) => {
    if (!isBinary) return;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    epOut.transfer(buf, (err) => {
      if (err) return console.error('[EP OUT err]', err.message);
      // §2.1 ZLP rule: send 0-byte packet if frame length is exact multiple of wMaxPacketSize
      if (buf.length > 0 && buf.length % maxPktOut === 0) {
        epOut.transfer(Buffer.alloc(0), () => {});
      }
    });
  });

  ws.on('close', () => {
    try {
      epIn.stopPoll(() => {
        iface.release(true, () => dev.close());
      });
    } catch {
      try { dev.close(); } catch {}
    }
  });
});
`;

export const PROBEX_TAURI_USB_RUST_TEMPLATE = `// src-tauri/src/probex_v2_usb.rs — Minimal standalone reference (NOT the production IPC)
// Cargo.toml: nusb = "0.1", tauri = "2", futures-lite = "2"
//
// This sample shows the nusb Bulk IN/OUT shape only. The production application
// already ships its own full engine (src-tauri/src/probex_usb.rs). Current
// production command signatures differ and include sessions, receipts and
// streaming queues:
//   - probex_v2_open(vid, pid, serialNumber, onFrame, onStep, packedSteps, onExternal) -> [product, sessionId]
//   - probex_v2_send(sessionId, serial, frame, startup) -> Option<Vec<u8>>
//   - probex_v2_close(sessionId)
// Do not copy the sample below into src-tauri/src alongside the built-in engine.

use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use tauri::{ipc::Channel, State};
use tokio::sync::Mutex;

const EP_OUT: u8 = 0x02;
const EP_IN: u8 = 0x81;

pub struct ProbeXUsbState {
    iface: Mutex<Option<nusb::Interface>>,
    running: Arc<AtomicBool>,
}

#[tauri::command]
pub async fn probex_v2_open(
    vid: u16,
    pid: u16,
    on_frame: Channel<Vec<u8>>,
    state: State<'_, ProbeXUsbState>,
) -> Result<String, String> {
    let info = nusb::list_devices()
        .map_err(|e| e.to_string())?
        .find(|d| d.vendor_id() == vid && d.product_id() == pid)
        .ok_or_else(|| format!("ProbeX {:04X}:{:04X} not found", vid, pid))?;

    let dev = info.open().map_err(|e| e.to_string())?;
    let iface = dev.claim_interface(0).map_err(|e| e.to_string())?;
    let product = info.product_string().unwrap_or("ProbeX USB V2.0").to_string();

    state.running.store(true, Ordering::SeqCst);
    *state.iface.lock().await = Some(iface.clone());

    let running = state.running.clone();
    tauri::async_runtime::spawn(async move {
        let mut queue = iface.bulk_in_queue(EP_IN);
        for _ in 0..4 {
            queue.submit(nusb::transfer::RequestBuffer::new(8192));
        }
        while running.load(Ordering::SeqCst) {
            let completion = queue.next_complete().await;
            if completion.status.is_ok() && !completion.data.is_empty() {
                let _ = on_frame.send(completion.data);
            }
            queue.submit(nusb::transfer::RequestBuffer::new(8192));
        }
    });

    Ok(product)
}

#[tauri::command]
pub async fn probex_v2_send(
    frame: Vec<u8>,
    state: State<'_, ProbeXUsbState>,
) -> Result<(), String> {
    let guard = state.iface.lock().await;
    let iface = guard.as_ref().ok_or("ProbeX USB not open")?;
    let need_zlp = !frame.is_empty() && frame.len() % 512 == 0;
    iface.bulk_out(EP_OUT, frame).await.into_result().map_err(|e| e.to_string())?;
    if need_zlp {
        iface.bulk_out(EP_OUT, Vec::new()).await.into_result().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn probex_v2_close(state: State<'_, ProbeXUsbState>) -> Result<(), String> {
    state.running.store(false, Ordering::SeqCst);
    *state.iface.lock().await = None;
    Ok(())
}
`;

export const PROBEX_V2_WIRE_HEADER_TEMPLATE = `/* probex_v2_wire.h — ProbeX USB V2.0 Frozen Wire Header (Little-Endian) */
#pragma once
#include <stdint.h>

#define PROBEX_USB_VID             0x34B7u
#define PROBEX_USB_PID             0x8003u
#define PROBEX_USB_INTERFACE       0u
#define PROBEX_EP_OUT              0x02u
#define PROBEX_EP_IN               0x81u
#define PROBEX_PROTOCOL_MAJOR      2u
#define PROBEX_PROTOCOL_MINOR      0u
#define PROBEX_MAX_FRAME_BYTES     8188u
#define PROBEX_MAX_PAYLOAD_BYTES   8180u

typedef enum {
  PROBEX_TUNNEL_CONTROL     = 0x00,
  PROBEX_TUNNEL_RISCV       = 0x01,
  PROBEX_TUNNEL_RAW_JTAG    = 0x02,
  PROBEX_TUNNEL_ARM         = 0x03,
  PROBEX_TUNNEL_WCH_DIRECT  = 0x04,
  PROBEX_TUNNEL_RAW_CJTAG   = 0x05,
  PROBEX_TUNNEL_SPI         = 0x11,
  PROBEX_TUNNEL_GPIO        = 0x12,
} probex_tunnel_t;

typedef struct __attribute__((packed)) {
  uint8_t  tunnel_id;      /* probex_tunnel_t */
  uint8_t  flags;          /* bits[1:0] type, bit2 ERROR, bit3 MORE, bits[7:4]=0 */
  uint16_t tag;            /* 1..65535; 0 reserved for SESSION_FAULT */
  uint16_t payload_length; /* 0..8180 */
  uint8_t  opcode;
  uint8_t  aux;            /* REQ: 0/instance; RESP/STREAM: probex_status_t */
} probex_frame_hdr_t;      /* Exactly 8 bytes */
`;
