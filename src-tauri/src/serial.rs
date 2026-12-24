// SPDX-License-Identifier: BSD-3-Clause
//! Cross-platform native UART / CDC-ACM Serial Port transport for ProbeX Insight Desktop.
//! Replaces browser-only WebSerial on Linux WebKitGTK, macOS WKWebView, and Windows WebView2.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serialport::{SerialPort, SerialPortType};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::Mutex;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LineSettings {
    canonical: bool,
    echo: bool,
    icrnl: bool,
    onlcr: bool,
    isig: bool,
    xon_xoff: bool,
}

#[cfg(unix)]
fn apply_termios(port: &serialport::TTYPort, line: &LineSettings) -> Result<(), String> {
    use nix::sys::termios::{self, InputFlags, LocalFlags, OutputFlags, SetArg};
    use std::os::unix::io::AsRawFd;

    let fd = port.as_raw_fd();
    let mut attrs = termios::tcgetattr(fd).map_err(|e| e.to_string())?;
    attrs.local_flags.set(LocalFlags::ICANON, line.canonical);
    attrs.local_flags.set(LocalFlags::ECHO, line.echo);
    attrs.local_flags.set(LocalFlags::ISIG, line.isig);
    attrs.input_flags.set(InputFlags::ICRNL, line.icrnl);
    attrs
        .input_flags
        .set(InputFlags::IXON | InputFlags::IXOFF, line.xon_xoff);
    attrs
        .output_flags
        .set(OutputFlags::OPOST | OutputFlags::ONLCR, line.onlcr);
    termios::tcsetattr(fd, SetArg::TCSANOW, &attrs).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct NativeSerialPortInfo {
    pub port_name: String,
    pub supports_termios: bool,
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
                    supports_termios: cfg!(unix),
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
                    supports_termios: cfg!(unix),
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
    line: Option<LineSettings>,
    on_data: Channel<Vec<u8>>,
) -> Result<String, String> {
    // Close any previously open serial session cleanly first
    {
        let mut guard = state.active.lock().await;
        if let Some(prev) = guard.take() {
            prev.stop.store(true, Ordering::SeqCst);
        }
    }

    let builder = serialport::new(&port_name, baud_rate).timeout(Duration::from_millis(40));
    let open_error =
        |e: serialport::Error| format!("打开串口 {port_name} @ {baud_rate} bps 失败: {e}");
    #[cfg(unix)]
    let port: Box<dyn SerialPort> = {
        let port = builder.open_native().map_err(open_error)?;
        if let Some(line) = line {
            apply_termios(&port, &line)?;
        }
        Box::new(port)
    };
    #[cfg(not(unix))]
    let port = {
        if line.is_some() {
            return Err("POSIX termios is unavailable on this platform".into());
        }
        builder.open().map_err(open_error)?
    };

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
        .write_all(&data)
        .map_err(|e| format!("串口写入失败: {e}"))?;
    Ok(data.len())
}

#[tauri::command]
pub async fn probex_serial_close(state: State<'_, SerialState>) -> Result<(), String> {
    let mut guard = state.active.lock().await;
    if let Some(prev) = guard.take() {
        prev.stop.store(true, Ordering::SeqCst);
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serialport::TTYPort;

    #[test]
    fn terminal_preserves_raw_keys_and_applies_host_line_discipline() {
        let (mut master, mut slave) = TTYPort::pair().unwrap();
        for port in [&mut master, &mut slave] {
            port.set_timeout(Duration::from_millis(300)).unwrap();
        }
        apply_termios(&slave, &LineSettings::default()).unwrap();
        let keys = b"\x1b[A\r\x03\x04\x7f";
        slave.write_all(keys).unwrap();
        let mut raw = [0; 7];
        master.read_exact(&mut raw).unwrap();
        assert_eq!(&raw, keys);
        master.write_all(keys).unwrap();
        slave.read_exact(&mut raw).unwrap();
        assert_eq!(&raw, keys);

        let settings =
            serde_json::from_str(r#"{"canonical":true,"icrnl":true,"echo":true,"onlcr":true}"#)
                .unwrap();
        apply_termios(&slave, &settings).unwrap();
        master.write_all(b"ok\r").unwrap();
        let mut line = [0; 3];
        slave.read_exact(&mut line).unwrap();
        assert_eq!(&line, b"ok\n");
        let mut echo = [0; 4];
        master.read_exact(&mut echo).unwrap();
        assert_eq!(&echo, b"ok\r\n");
    }
}
