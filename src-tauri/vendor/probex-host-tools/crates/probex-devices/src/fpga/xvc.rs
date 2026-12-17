// SPDX-License-Identifier: BSD-3-Clause

use std::{
    io::{ErrorKind, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

use probex_core::ProbeInfo;
use probex_runtime::{JtagPort, RuntimeClient};

const VECTOR_BITS: u32 = 256 * 1024;

pub(super) struct Jtag {
    pub(super) cancel: Option<Arc<AtomicBool>>,
    pub(super) shifted_bytes: Option<Arc<AtomicUsize>>,
    session: JtagPort,
    rates: Vec<u32>,
    max_cycles: u16,
    hz: u32,
    shifted: bool,
}

impl Jtag {
    pub(super) fn open(
        runtime: &RuntimeClient,
        debugger: &ProbeInfo,
        ceiling: u32,
    ) -> Result<Self, String> {
        let mut session = runtime
            .open_jtag_port(&probe_selector(debugger))
            .map_err(|e| e.to_string())?;
        let (raw, mut rates) = session.capabilities().map_err(|e| e.to_string())?;
        rates.retain(|&rate| rate > 0 && rate <= ceiling);
        rates.sort_unstable();
        if raw.capabilities & 1 == 0 || raw.max_cycles < 8 || rates.is_empty() {
            return Err("Raw JTAG has no scan capacity or clock within the requested limit".into());
        }
        Ok(Self {
            cancel: None,
            shifted_bytes: None,
            session,
            rates,
            max_cycles: raw.max_cycles,
            hz: 0,
            shifted: false,
        })
    }

    pub(super) fn set_period(&mut self, period: u32) -> Result<u32, String> {
        if !self.shifted {
            let target = self
                .rates
                .iter()
                .rev()
                .copied()
                .find(|&hz| u64::from(hz) * u64::from(period) <= 1_000_000_000)
                .unwrap_or(self.rates[0]);
            if target != self.hz {
                let actual = self.session.set_clock(target).map_err(|e| e.to_string())?;
                if actual != target {
                    let _ = self.session.release_transport();
                    return Err(format!(
                        "ProbeX selected {actual} Hz instead of {target} Hz"
                    ));
                }
                self.hz = actual;
            }
        }
        Ok(1_000_000_000u32.div_ceil(self.hz))
    }

    pub(super) fn hz(&self) -> u32 {
        self.hz
    }

    pub(super) fn check_voltage_limits(
        &mut self,
        board: &str,
        limits: (u16, u16),
    ) -> Result<(), String> {
        crate::spi::check_voltage_limits(&mut self.session, board, limits)
    }

    pub(super) fn shift(&mut self, count: u32, tms: &[u8], tdi: &[u8]) -> Result<Vec<u8>, String> {
        self.shift_with_stop(count, tms, tdi, None)
    }

    fn shift_with_stop(
        &mut self,
        count: u32,
        tms: &[u8],
        tdi: &[u8],
        stop: Option<&AtomicBool>,
    ) -> Result<Vec<u8>, String> {
        let cancel = self.cancel.clone();
        let cancelled = || {
            stop.is_some_and(|flag| flag.load(Ordering::Acquire))
                || cancel
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::Acquire))
        };
        if cancelled() {
            return Err("Operation cancelled".into());
        }
        if count == 0 {
            return Ok(Vec::new());
        }
        if self.hz == 0 {
            self.set_period(0)?;
        }
        self.shifted = true;
        let tdo = self
            .session
            .shift_queued(tms, tdi, count, self.max_cycles, cancelled)
            .map_err(|e| e.to_string())?;
        if let Some(bytes) = &self.shifted_bytes {
            bytes.fetch_add((count as usize).div_ceil(8), Ordering::Relaxed);
        }
        Ok(tdo)
    }

    pub(super) fn release(&mut self) -> Result<(), String> {
        if self.hz == 0 {
            return Ok(());
        }
        self.hz = 0;
        self.session.release_transport().map_err(|e| e.to_string())
    }
}

pub(super) fn probe_selector(debugger: &ProbeInfo) -> String {
    format!("{}:{}", debugger.bus_id, debugger.address)
}

#[cfg(test)]
fn same_debugger(selected: &ProbeInfo, current: &ProbeInfo) -> bool {
    if (selected.vendor_id, selected.product_id) != (current.vendor_id, current.product_id) {
        return false;
    }
    match selected
        .serial_number
        .as_deref()
        .filter(|serial| !serial.is_empty())
    {
        Some(serial) => current.serial_number.as_deref() == Some(serial),
        None => selected.id == current.id && selected.port_path == current.port_path,
    }
}

impl Drop for Jtag {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

trait Scan {
    fn period(&mut self, ns: u32) -> Result<u32, String>;
    fn scan(
        &mut self,
        bits: u32,
        tms: &[u8],
        tdi: &[u8],
        stop: &AtomicBool,
    ) -> Result<Vec<u8>, String>;
}

impl Scan for Jtag {
    fn period(&mut self, ns: u32) -> Result<u32, String> {
        self.set_period(ns)
    }

    fn scan(
        &mut self,
        bits: u32,
        tms: &[u8],
        tdi: &[u8],
        stop: &AtomicBool,
    ) -> Result<Vec<u8>, String> {
        self.shift_with_stop(bits, tms, tdi, Some(stop))
    }
}

pub(super) fn accept(
    listener: &TcpListener,
    stop: &AtomicBool,
) -> Result<Option<TcpStream>, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => return Ok(Some(stream)),
            Err(e) if e.kind() == ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(15)),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(None)
}

pub(super) fn serve(
    mut stream: TcpStream,
    jtag: &mut Jtag,
    stop: &AtomicBool,
) -> Result<(), String> {
    let timeout = Some(Duration::from_millis(200));
    stream
        .set_read_timeout(timeout)
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    stream.set_nodelay(true).map_err(|e| e.to_string())?;
    protocol(&mut stream, jtag, stop)
}

fn protocol(
    stream: &mut (impl Read + Write),
    jtag: &mut impl Scan,
    stop: &AtomicBool,
) -> Result<(), String> {
    let mut vector = Vec::new();
    let mut prefix = [0; 6];
    while receive(stream, &mut prefix, stop)? {
        let mut field = [0; 4];
        match &prefix {
            b"getinf" => {
                receive_field(stream, &mut field[..2], stop)?;
                if &field[..2] != b"o:" {
                    return Err("Invalid XVC getinfo command".into());
                }
                writeln!(stream, "xvcServer_v1.0:{VECTOR_BITS}").map_err(|e| e.to_string())?;
            }
            b"settck" => {
                receive_field(stream, &mut field[..1], stop)?;
                if field[0] != b':' {
                    return Err("Invalid XVC settck command".into());
                }
                receive_field(stream, &mut field, stop)?;
                let period = jtag.period(u32::from_le_bytes(field))?;
                stream
                    .write_all(&period.to_le_bytes())
                    .map_err(|e| e.to_string())?;
            }
            b"shift:" => {
                receive_field(stream, &mut field, stop)?;
                let bits = u32::from_le_bytes(field);
                if bits > VECTOR_BITS {
                    return Err("XVC shift exceeds the advertised vector limit".into());
                }
                let bytes = (bits as usize).div_ceil(8);
                vector.resize(bytes * 2, 0);
                receive_field(stream, &mut vector, stop)?;
                let (tms, tdi) = vector.split_at(bytes);
                let tdo = jtag.scan(bits, tms, tdi, stop)?;
                stream.write_all(&tdo).map_err(|e| e.to_string())?;
            }
            _ => return Err("Unknown XVC command".into()),
        }
    }
    Ok(())
}

fn receive(stream: &mut impl Read, mut dest: &mut [u8], stop: &AtomicBool) -> Result<bool, String> {
    let size = dest.len();
    while !dest.is_empty() {
        if stop.load(Ordering::Relaxed) {
            return Ok(false);
        }
        match stream.read(dest) {
            Ok(0) if size == dest.len() => return Ok(false),
            Ok(0) => return Err("Incomplete XVC request".into()),
            Ok(read) => dest = &mut dest[read..],
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted
                ) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(true)
}

fn receive_field(stream: &mut impl Read, dest: &mut [u8], stop: &AtomicBool) -> Result<(), String> {
    receive(stream, dest, stop)?
        .then_some(())
        .ok_or_else(|| "Incomplete XVC request".into())
}

pub(super) fn listen(
    runtime: &RuntimeClient,
    debugger: &ProbeInfo,
    port: u16,
    ceiling: u32,
    stop: &AtomicBool,
    status: impl Fn(String),
) -> Result<(), String> {
    // Validate the USB interface before publishing the listener.
    drop(Jtag::open(runtime, debugger, ceiling)?);
    let listener = TcpListener::bind(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    status(format!("{addr} · Waiting for client"));
    while let Some(stream) = accept(&listener, stop)? {
        status(format!("{addr} · Client connected"));
        let session = (|| {
            let mut jtag = Jtag::open(runtime, debugger, ceiling)?;
            let result = serve(stream, &mut jtag, stop);
            result.and(jtag.release())
        })();
        if !stop.load(Ordering::Relaxed) {
            match session {
                Err(e) => status(format!("{addr} · {e}")),
                Ok(()) => status(format!("{addr} · Waiting for client")),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Cursor};

    struct Stream {
        input: Cursor<Vec<u8>>,
        output: Vec<u8>,
    }

    impl Read for Stream {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            let size = bytes.len().min(2);
            self.input.read(&mut bytes[..size])
        }
    }

    impl Write for Stream {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.output.write(bytes)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct Echo;

    impl Scan for Echo {
        fn period(&mut self, ns: u32) -> Result<u32, String> {
            assert_eq!(ns, 500);
            Ok(1000)
        }

        fn scan(
            &mut self,
            bits: u32,
            tms: &[u8],
            tdi: &[u8],
            stop: &AtomicBool,
        ) -> Result<Vec<u8>, String> {
            assert!(!stop.load(Ordering::Acquire));
            assert_eq!((bits, tms, tdi), (9, &[0x81, 0][..], &[0x42, 1][..]));
            Ok(tdi.to_vec())
        }
    }

    #[test]
    fn fragmented_xvc_requests_preserve_clock_reply_and_bit_order() {
        let input = [
            b"getinfo:settck:".as_slice(),
            &500u32.to_le_bytes(),
            b"shift:",
            &9u32.to_le_bytes(),
            &[0x81, 0, 0x42, 1],
        ]
        .concat();
        let mut stream = Stream {
            input: Cursor::new(input),
            output: vec![],
        };
        protocol(&mut stream, &mut Echo, &AtomicBool::new(false)).unwrap();
        let info = format!("xvcServer_v1.0:{VECTOR_BITS}\n");
        assert_eq!(
            stream.output,
            [info.as_bytes(), &1000u32.to_le_bytes(), &[0x42, 1]].concat()
        );
    }

    #[test]
    fn debugger_identity_survives_usb_reenumeration() {
        let selected = ProbeInfo {
            id: "1:7".into(),
            label: "ProbeX Lite".into(),
            vendor_id: probex_core::VID,
            product_id: probex_core::PID,
            bus_id: "1".into(),
            address: 7,
            port_path: vec![2],
            speed: None,
            manufacturer: None,
            product: None,
            serial_number: Some("PXL-A".into()),
        };
        let other = ProbeInfo {
            serial_number: Some("PXL-B".into()),
            ..selected.clone()
        };
        let current = ProbeInfo {
            id: "1:8".into(),
            address: 8,
            ..selected.clone()
        };
        let connected = [other, current];
        let matches: Vec<_> = connected
            .iter()
            .filter(|probe| same_debugger(&selected, probe))
            .map(|probe| probe.id.as_str())
            .collect();
        assert_eq!(matches, ["1:8"]);
    }

    #[test]
    fn oversized_and_truncated_vectors_do_not_scan() {
        for length in [9, VECTOR_BITS + 1] {
            let input = [b"shift:".as_slice(), &length.to_le_bytes(), b"\0"].concat();
            let mut stream = Stream {
                input: Cursor::new(input),
                output: vec![],
            };
            assert!(protocol(&mut stream, &mut Echo, &AtomicBool::new(false)).is_err());
            assert!(stream.output.is_empty());
        }
    }
}
