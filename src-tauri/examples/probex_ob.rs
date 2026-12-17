// SPDX-License-Identifier: BSD-3-Clause
//! Request/response-only stdio adapter for the board HIL test. No TCP listener.
#[path = "../src/usb_bulk.rs"]
mod usb_bulk;

use std::io::{self, BufRead, Write};
use std::time::Duration;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), String> {
    let serial = std::env::args()
        .nth(1)
        .filter(|s| s.starts_with("PXOB-"))
        .ok_or("Pass the exact ProbeX OB serial number")?;
    let bulk = usb_bulk::UsbBulk::open(0x34b7, 0x8003, Some(serial.clone()))?;
    if !bulk.label.contains("ProbeX OB") || !bulk.label.contains(&serial) {
        return Err(format!("Expected ProbeX OB, found {}", bulk.label));
    }
    println!("{}", serde_json::json!({ "label": bulk.label }));
    io::stdout().flush().map_err(|e| e.to_string())?;
    let mut queue = bulk.open_in_queue(8);
    for line in io::stdin().lock().lines() {
        let frame: Vec<u8> =
            serde_json::from_str(&line.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let reply = tokio::time::timeout(Duration::from_secs(5), async {
            bulk.send(frame).await?;
            loop {
                let data = queue.next().await?;
                if !data.is_empty() {
                    return Ok::<_, String>(data);
                }
            }
        })
        .await
        .map_err(|_| "ProbeX OB USB timeout")??;
        println!("{}", serde_json::json!(reply));
        io::stdout().flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}
