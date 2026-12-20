// SPDX-License-Identifier: BSD-3-Clause
//! Direct USB capture with independent, bounded disk I/O.
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, OnceLock,
};
use std::time::Instant;

use crate::commands::{session, Target};
use crate::exit::{Exit, Failure};
use crate::session::Session;
use probex_core::{CaptureOutput, RegionDumpRequest, SampleRegion, CAPTURE_IN_TRANSFERS};

#[derive(clap::Args, Clone, Debug, PartialEq, Eq)]
pub struct Options {
    /// Word-aligned target RAM address in hexadecimal.
    #[arg(value_parser = word_address)]
    addr: u32,
    /// New file for complete wire replies, including terminal receipts.
    #[arg(long, alias = "out")]
    output: PathBuf,
    /// Requested interval in microseconds. Zero selects free running.
    #[arg(long, default_value_t=2, value_parser=clap::value_parser!(u32).range(..=10_000_000))]
    period_us: u32,
    /// Finite sample count. Zero opens one continuous watch.
    #[arg(long, default_value_t = 0)]
    samples: u32,
    /// Cancel a continuous watch after at least this many samples. Includes in-flight packets.
    #[arg(long, value_parser=clap::value_parser!(u32).range(1..))]
    cancel_after: Option<u32>,
}

fn word_address(text: &str) -> Result<u32, String> {
    let addr = crate::dispatch::hex_word(text)?;
    if addr % 4 != 0 {
        return Err("word address must be aligned to 4 bytes".into());
    }
    Ok(addr)
}

fn failed(message: impl Into<String>) -> Failure {
    Failure {
        exit: Exit::Transport,
        message: message.into(),
    }
}

fn interrupt() -> Result<Arc<AtomicBool>, Failure> {
    static STOP: OnceLock<Result<Arc<AtomicBool>, String>> = OnceLock::new();
    let signal = STOP
        .get_or_init(|| {
            let flag = Arc::new(AtomicBool::new(false));
            let stop = flag.clone();
            ctrlc::set_handler(move || stop.store(true, Ordering::Relaxed))
                .map_err(|e| e.to_string())?;
            Ok(flag)
        })
        .clone()
        .map_err(failed)?;
    signal.store(false, Ordering::Relaxed);
    Ok(signal)
}

fn write_packets(file: impl Write, packets: mpsc::Receiver<Vec<u8>>) -> io::Result<u64> {
    let mut out = BufWriter::with_capacity(256 * 1024, file);
    let mut size = 0;
    for packet in packets {
        out.write_all(&packet)?;
        size += packet.len() as u64;
    }
    out.flush()?;
    Ok(size)
}

pub fn run(target: &Target, held: &mut Option<Session>, opts: Options) -> Result<(), Failure> {
    if opts.cancel_after.is_some() && opts.samples != 0 {
        return Err(Failure::usage("--cancel-after requires --samples 0"));
    }
    let request = RegionDumpRequest {
        regions: vec![SampleRegion {
            address: opts.addr.into(),
            length: 4,
            access_size: 4,
        }],
        period_us: opts.period_us,
        sample_count: opts.samples,
        samples_per_frame: 0,
    };
    let interrupt = interrupt()?;
    let session = session(held, target, false)?;
    let clock = session.clock_hz();
    let (client, id) = session.runtime();
    if client.is_daemon() {
        return Err(Failure::usage(
            "periodic-dump requires direct USB (--daemon off)",
        ));
    }
    let io_failure = |e: io::Error| failed(format!("{}: {e}", opts.output.display()));
    let file = File::create_new(&opts.output).map_err(io_failure)?;
    // Bound disk backlog to ~8 MiB. The receiver requests a clean cancel
    // on a full/disconnected channel instead of blocking the USB thread.
    let (packets, rx) = mpsc::sync_channel(1024);
    let writer = std::thread::Builder::new()
        .name("periodic-writer".into())
        .spawn(move || write_packets(file, rx))
        .map_err(io_failure)?;
    let started = Instant::now();
    let result = client.capture_words(
        id,
        request,
        CaptureOutput {
            packets,
            interrupt,
            cancel_after: opts.cancel_after,
        },
    );
    let bytes = writer
        .join()
        .map_err(|_| failed("periodic writer panicked"))?
        .map_err(io_failure)?;
    let report = result.map_err(|e| {
        Failure::from(e).context(format!("{} ({bytes} bytes)", opts.output.display()))
    })?;
    let mut data = serde_json::json!(report);
    data["bytes_written"] = bytes.into();
    data["output"] = opts.output.display().to_string().into();
    data["clock_hz"] = clock.into();
    data["in_transfers"] = CAPTURE_IN_TRANSFERS.into();
    data["samples_per_second"] =
        (f64::from(report.samples) * 1e9 / report.elapsed_ns.max(1) as f64).into();
    data["including_flush_ns"] = (started.elapsed().as_nanos() as u64).into();
    crate::outln!("{data}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writer_preserves_receipt_and_order() {
        let (tx, rx) = mpsc::sync_channel(2);
        tx.send(vec![7; 8188]).unwrap();
        tx.send(vec![1; 16]).unwrap();
        drop(tx);
        let mut data = Vec::new();
        assert_eq!(write_packets(&mut data, rx).unwrap(), 8204);
        assert_eq!(data, [vec![7; 8188], vec![1; 16]].concat());
    }

    #[test]
    fn writer_reports_flush_errors() {
        struct Broken;
        impl Write for Broken {
            fn write(&mut self, b: &[u8]) -> io::Result<usize> {
                Ok(b.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Err(io::Error::other("broken sink"))
            }
        }
        let (tx, rx) = mpsc::sync_channel(1);
        tx.send(vec![7; 8188]).unwrap();
        drop(tx);
        assert!(write_packets(Broken, rx).is_err());
    }

    #[test]
    fn aligned_word_required() {
        assert_eq!(word_address("011b0080").unwrap(), 0x011b0080);
        assert!(word_address("0x011b0082").is_err());
    }
}
