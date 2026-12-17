// SPDX-License-Identifier: BSD-3-Clause
//! Cross-platform native UART / CDC-ACM Serial Port transport for ProbeX Insight Desktop.
//! Replaces browser-only WebSerial on Linux WebKitGTK, macOS WKWebView, and Windows WebView2.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serialport::{SerialPort, SerialPortType};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::Mutex;

#[derive(Serialize)]
pub struct NativeSerialPortInfo {
    pub port_name: String,
    pub label: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub product: Option<String>,
    pub serial_number: Option<String>,
}

struct ActiveSerialHandle {
    writer: Box<dyn SerialPort>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct SerialState {
    active: Mutex<Option<ActiveSerialHandle>>,
}

#[tauri::command]
pub fn probex_serial_list() -> Result<Vec<NativeSerialPortInfo>, String> {
    let ports = serialport::available_ports().map_err(|e| format!("枚举串口失败: {e}"))?;
    let mut out = Vec::with_capacity(ports.len());
    for p in ports {
        match p.port_type {
            SerialPortType::UsbPort(info) => {
                let prod = info
                    .product
                    .clone()
                    .or_else(|| info.manufacturer.clone())
                    .unwrap_or_else(|| format!("USB {:04X}:{:04X}", info.vid, info.pid));
                out.push(NativeSerialPortInfo {
                    label: format!("{} · {}", p.port_name, prod),
                    port_name: p.port_name,
                    vid: Some(info.vid),
                    pid: Some(info.pid),
                    product: info.product,
                    serial_number: info.serial_number,
                });
            }
            _ => {
                out.push(NativeSerialPortInfo {
                    label: p.port_name.clone(),
                    port_name: p.port_name,
                    vid: None,
                    pid: None,
                    product: None,
                    serial_number: None,
                });
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn probex_serial_open(
    state: State<'_, SerialState>,
    port_name: String,
    baud_rate: u32,
    on_data: Channel<Vec<u8>>,
) -> Result<String, String> {
    // Close any previously open serial session cleanly first
    {
        let mut guard = state.active.lock().await;
        if let Some(prev) = guard.take() {
            prev.stop.store(true, Ordering::SeqCst);
        }
    }

    let port = serialport::new(&port_name, baud_rate)
        .timeout(Duration::from_millis(40))
        .open()
        .map_err(|e| format!("打开串口 {port_name} @ {baud_rate} bps 失败: {e}"))?;

    let mut reader = port
        .try_clone()
        .map_err(|e| format!("克隆串口读取句柄失败: {e}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = stop.clone();

    std::thread::spawn(move || {
        let mut buf = [0u8; 1024];
        while !stop_flag.load(Ordering::Relaxed) {
            match reader.read(&mut buf) {
                Ok(n) if n > 0 => {
                    if on_data.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Ok(_) => {}
                Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(_) => break,
            }
        }
    });

    let mut guard = state.active.lock().await;
    *guard = Some(ActiveSerialHandle { writer: port, stop });
    Ok(format!("{port_name} @ {baud_rate} bps"))
}

#[tauri::command]
pub async fn probex_serial_write(
    state: State<'_, SerialState>,
    data: Vec<u8>,
) -> Result<usize, String> {
    let mut guard = state.active.lock().await;
    let handle = guard
        .as_mut()
        .ok_or_else(|| "原生串口尚未打开".to_string())?;
    handle
        .writer
        .write(&data)
        .map_err(|e| format!("串口写入失败: {e}"))
}

#[tauri::command]
pub async fn probex_serial_close(state: State<'_, SerialState>) -> Result<(), String> {
    let mut guard = state.active.lock().await;
    if let Some(prev) = guard.take() {
        prev.stop.store(true, Ordering::SeqCst);
    }
    Ok(())
}
