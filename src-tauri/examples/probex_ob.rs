// SPDX-License-Identifier: BSD-3-Clause
//! Request/response-only stdio adapter for the board HIL test. No TCP listener.
#[path = "../src/usb_bulk.rs"]
mod usb_bulk;

use std::io::{self, BufRead, Write};
use tokio::sync::mpsc;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), String> {
    let serial = std::env::args()
        .nth(1)
        .filter(|s| s.starts_with("PXOB-") || s.starts_with("PXLITE-"))
        .ok_or("Pass the exact ProbeX OB or Lite serial number")?;
    let bulk = usb_bulk::UsbBulk::open(0x34b7, 0x8003, Some(serial.clone()))?;
    let product = if serial.starts_with("PXOB-") {
        "ProbeX OB"
    } else {
        "ProbeX Lite"
    };
    if !bulk.label.contains(product) || !bulk.label.contains(&serial) {
        return Err(format!("Expected {product}, found {}", bulk.label));
    }
    println!("{}", serde_json::json!({ "label": bulk.label }));
    io::stdout().flush().map_err(|e| e.to_string())?;

    let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let frame: Vec<u8> = match serde_json::from_str(&line) {
                Ok(frame) => frame,
                Err(error) => {
                    eprintln!("bad frame: {error}");
                    break;
                }
            };
            if tx.send(frame).is_err() {
                break;
            }
        }
    });

    let mut queue = bulk.open_in_queue(8);
    loop {
        tokio::select! {
            frame = rx.recv() => {
                let Some(frame) = frame else { break };
                bulk.send(frame).await?;
            }
            data = queue.next() => {
                let data = data?;
                if data.is_empty() {
                    continue;
                }
                println!("{}", serde_json::json!(data));
                io::stdout().flush().map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}
