// SPDX-License-Identifier: BSD-3-Clause

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use probex_proto::SessionId;
use serde::{Deserialize, Serialize};

pub use probex_proto::CoreKey;

const MIN_CAPACITY: usize = 64 * 1024;
const MAX_CAPACITY: usize = 16 * 1024 * 1024;

/// The authoritative RTT buffer address for one session core and channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RttRingKey {
    pub session: SessionId,
    pub core: CoreKey,
    pub channel: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RttReadStatus {
    Data,
    Empty,
    GenerationChanged,
    PatternMatched,
    TimedOut,
    Cancelled,
    InvalidPattern,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RttReadResult {
    pub status: RttReadStatus,
    pub generation: u64,
    pub next_cursor: u64,
    pub dropped_bytes: u64,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RttRingStatus {
    pub generation: u64,
    pub head_offset: u64,
    pub tail_offset: u64,
    pub capacity: usize,
}

#[derive(Debug)]
struct RingState {
    generation: u64,
    capacity: usize,
    data: VecDeque<u8>,
    head_offset: u64,
    tail_offset: u64,
}

/// One authoritative, multi-cursor RTT ring buffer.
#[derive(Debug)]
pub struct RttRing {
    state: Mutex<RingState>,
    changed: Condvar,
}

impl RttRing {
    pub fn new(capacity: usize) -> Self {
        let capacity = capacity.clamp(MIN_CAPACITY, MAX_CAPACITY);
        Self {
            state: Mutex::new(RingState {
                generation: 0,
                capacity,
                data: VecDeque::with_capacity(capacity),
                head_offset: 0,
                tail_offset: 0,
            }),
            changed: Condvar::new(),
        }
    }

    pub fn capacity(&self) -> usize {
        self.lock().capacity
    }

    pub fn generation(&self) -> u64 {
        self.lock().generation
    }

    pub fn head_offset(&self) -> u64 {
        self.lock().head_offset
    }

    pub fn tail_offset(&self) -> u64 {
        self.lock().tail_offset
    }

    /// Append bytes, dropping the oldest bytes when the ring is full.
    pub fn write(&self, bytes: &[u8]) -> u64 {
        let mut state = self.lock();
        state.data.extend(bytes);
        while state.data.len() > state.capacity {
            state.data.pop_front();
        }
        state.head_offset = state
            .head_offset
            .saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
        state.tail_offset = state
            .head_offset
            .saturating_sub(u64::try_from(state.data.len()).unwrap_or(u64::MAX));
        let head = state.head_offset;
        drop(state);
        self.changed.notify_all();
        head
    }

    /// Invalidate all client cursors and start a new channel generation.
    pub fn reset(&self) -> u64 {
        let mut state = self.lock();
        state.generation = state.generation.saturating_add(1);
        state.data.clear();
        state.head_offset = 0;
        state.tail_offset = 0;
        let generation = state.generation;
        drop(state);
        self.changed.notify_all();
        generation
    }

    pub fn read(
        &self,
        client_generation: Option<u64>,
        cursor: Option<u64>,
        max_bytes: usize,
    ) -> RttReadResult {
        let state = self.lock();
        self.read_locked(&state, client_generation, cursor, max_bytes)
    }

    pub fn wait_for_pattern(
        &self,
        pattern: &str,
        is_regex: bool,
        from_cursor: Option<u64>,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> RttReadResult {
        let regex = is_regex.then(|| regex::bytes::Regex::new(pattern));
        if regex.as_ref().is_some_and(Result::is_err) {
            let state = self.lock();
            return result(
                RttReadStatus::InvalidPattern,
                state.generation,
                from_cursor.unwrap_or(state.tail_offset),
                0,
                Vec::new(),
            );
        }
        let deadline = Instant::now() + timeout;
        let (generation, mut cursor) = {
            let state = self.lock();
            (state.generation, from_cursor.unwrap_or(state.tail_offset))
        };
        let mut collected = Vec::new();
        let mut dropped_bytes = 0;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return result(
                    RttReadStatus::Cancelled,
                    generation,
                    cursor,
                    dropped_bytes,
                    collected,
                );
            }
            let read = self.read(Some(generation), Some(cursor), self.capacity());
            if read.status == RttReadStatus::GenerationChanged {
                return read;
            }
            dropped_bytes = dropped_bytes.saturating_add(read.dropped_bytes);
            if !read.bytes.is_empty() {
                collected.extend_from_slice(&read.bytes);
                cursor = read.next_cursor;
                if let Some(end) = pattern_end(
                    &collected,
                    pattern,
                    is_regex,
                    regex.as_ref().and_then(|regex| regex.as_ref().ok()),
                ) {
                    collected.truncate(end);
                    return result(
                        RttReadStatus::PatternMatched,
                        generation,
                        cursor,
                        dropped_bytes,
                        collected,
                    );
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return result(
                    RttReadStatus::TimedOut,
                    generation,
                    cursor,
                    dropped_bytes,
                    collected,
                );
            }
            let remaining = deadline.saturating_duration_since(now);
            let state = self.lock();
            let _ = self
                .changed
                .wait_timeout(state, remaining.min(Duration::from_millis(25)));
        }
    }

    fn read_locked(
        &self,
        state: &RingState,
        client_generation: Option<u64>,
        cursor: Option<u64>,
        max_bytes: usize,
    ) -> RttReadResult {
        if client_generation.is_some_and(|generation| generation != state.generation) {
            return result(
                RttReadStatus::GenerationChanged,
                state.generation,
                state.tail_offset,
                0,
                Vec::new(),
            );
        }
        let mut cursor = cursor.unwrap_or(state.tail_offset);
        let mut dropped_bytes = 0;
        if cursor < state.tail_offset {
            dropped_bytes = state.tail_offset - cursor;
            cursor = state.tail_offset;
        }
        if cursor >= state.head_offset || max_bytes == 0 {
            return result(
                RttReadStatus::Empty,
                state.generation,
                state.head_offset,
                dropped_bytes,
                Vec::new(),
            );
        }
        let available = usize::try_from(state.head_offset - cursor).unwrap_or(usize::MAX);
        let count = available.min(max_bytes);
        let start = usize::try_from(cursor - state.tail_offset).unwrap_or(usize::MAX);
        let bytes = state.data.iter().skip(start).take(count).copied().collect();
        result(
            RttReadStatus::Data,
            state.generation,
            cursor.saturating_add(count as u64),
            dropped_bytes,
            bytes,
        )
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RingState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn result(
    status: RttReadStatus,
    generation: u64,
    next_cursor: u64,
    dropped_bytes: u64,
    bytes: Vec<u8>,
) -> RttReadResult {
    RttReadResult {
        status,
        generation,
        next_cursor,
        dropped_bytes,
        bytes,
    }
}

fn pattern_end(
    bytes: &[u8],
    pattern: &str,
    is_regex: bool,
    regex: Option<&regex::bytes::Regex>,
) -> Option<usize> {
    if is_regex {
        regex?.find(bytes).map(|matched| matched.end())
    } else if pattern.is_empty() {
        Some(0)
    } else {
        bytes
            .windows(pattern.len())
            .position(|window| window == pattern.as_bytes())
            .map(|start| start + pattern.len())
    }
}

const BRIDGE_QUEUE_LIMIT: usize = 256 * 1024;

/// TCP/Telnet or Unix-PTY bridge attached to an authoritative RTT ring.
pub struct RttBridge {
    transport: BridgeTransport,
    output: VecDeque<u8>,
    decoder: Telnet,
}

enum BridgeTransport {
    Tcp {
        listener: TcpListener,
        telnet: bool,
        peer: Option<TcpStream>,
    },
    #[cfg(unix)]
    Pty {
        name: String,
        master: std::fs::File,
        _slave: std::fs::File,
    },
}

impl RttBridge {
    pub fn tcp(port: u16, telnet: bool) -> io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        listener.set_nonblocking(true)?;
        Ok(Self {
            transport: BridgeTransport::Tcp {
                listener,
                telnet,
                peer: None,
            },
            output: VecDeque::new(),
            decoder: Telnet::default(),
        })
    }

    #[cfg(unix)]
    pub fn pty() -> io::Result<Self> {
        use std::os::fd::FromRawFd;

        let (mut master, mut slave) = (-1, -1);
        if unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        let (master_file, slave_file) = unsafe {
            (
                std::fs::File::from_raw_fd(master),
                std::fs::File::from_raw_fd(slave),
            )
        };
        let mut name = [0; 256];
        let mut settings = std::mem::MaybeUninit::uninit();
        let rc = unsafe { libc::ttyname_r(slave, name.as_mut_ptr(), name.len()) };
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc));
        }
        if unsafe { libc::tcgetattr(slave, settings.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut settings = unsafe { settings.assume_init() };
        unsafe { libc::cfmakeraw(&mut settings) };
        if unsafe { libc::tcsetattr(slave, libc::TCSANOW, &settings) } != 0
            || unsafe { libc::fcntl(master, libc::F_SETFL, libc::O_NONBLOCK) } == -1
        {
            return Err(io::Error::last_os_error());
        }
        let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) }
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            transport: BridgeTransport::Pty {
                name,
                master: master_file,
                _slave: slave_file,
            },
            output: VecDeque::new(),
            decoder: Telnet::default(),
        })
    }

    #[cfg(not(unix))]
    pub fn pty() -> io::Result<Self> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "RTT PTY bridge is only available on Unix",
        ))
    }

    pub fn endpoint(&self) -> String {
        match &self.transport {
            BridgeTransport::Tcp { listener, .. } => listener
                .local_addr()
                .map(|address| address.to_string())
                .unwrap_or_default(),
            #[cfg(unix)]
            BridgeTransport::Pty { name, .. } => name.clone(),
        }
    }

    pub fn owns_input(&self) -> bool {
        match &self.transport {
            BridgeTransport::Tcp { peer, .. } => peer.is_some(),
            #[cfg(unix)]
            BridgeTransport::Pty { .. } => true,
        }
    }

    /// Service the endpoint and return bytes received from the external client.
    pub fn tick(&mut self, accept_input: bool) -> Result<Vec<u8>, String> {
        #[cfg(not(unix))]
        let _ = accept_input;
        let input = match &mut self.transport {
            BridgeTransport::Tcp {
                listener,
                telnet,
                peer,
            } => tick_tcp(listener, *telnet, peer, &mut self.output, &mut self.decoder)?,
            #[cfg(unix)]
            BridgeTransport::Pty { master, .. } => {
                let mut bytes = [0; 2048];
                match master.read(&mut bytes) {
                    Ok(count) if accept_input => bytes[..count].to_vec(),
                    Ok(_) => Vec::new(),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => Vec::new(),
                    Err(error) => return Err(error.to_string()),
                }
            }
        };
        flush_bridge(&mut self.transport, &mut self.output)?;
        Ok(input)
    }

    pub fn enqueue(&mut self, bytes: &[u8]) -> Result<(), String> {
        let telnet = matches!(self.transport, BridgeTransport::Tcp { telnet: true, .. });
        if telnet {
            let escaped: Vec<_> = bytes
                .iter()
                .flat_map(|&byte| {
                    [Some(byte), (byte == 255).then_some(byte)]
                        .into_iter()
                        .flatten()
                })
                .collect();
            push_bridge(&mut self.output, &escaped)
        } else {
            push_bridge(&mut self.output, bytes)
        }
    }
}

fn tick_tcp(
    listener: &TcpListener,
    telnet: bool,
    peer: &mut Option<TcpStream>,
    output: &mut VecDeque<u8>,
    decoder: &mut Telnet,
) -> Result<Vec<u8>, String> {
    match listener.accept() {
        Ok((stream, _)) if peer.is_none() => {
            stream
                .set_nonblocking(true)
                .map_err(|error| error.to_string())?;
            *peer = Some(stream);
            if telnet {
                output.extend([255, 251, 0, 255, 253, 0, 255, 251, 3, 255, 253, 3]);
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
        Err(error) => return Err(error.to_string()),
    }
    let Some(stream) = peer else {
        return Ok(Vec::new());
    };
    let mut buffer = [0; 4096];
    let input = match stream.read(&mut buffer) {
        Ok(0) => {
            *peer = None;
            output.clear();
            *decoder = Telnet::default();
            Vec::new()
        }
        Ok(count) if telnet => {
            let mut data = Vec::new();
            for &byte in &buffer[..count] {
                decoder.read(byte, &mut data, output);
            }
            data
        }
        Ok(count) => buffer[..count].to_vec(),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Vec::new(),
        Err(_) => {
            *peer = None;
            output.clear();
            *decoder = Telnet::default();
            Vec::new()
        }
    };
    Ok(input)
}

fn flush_bridge(transport: &mut BridgeTransport, output: &mut VecDeque<u8>) -> Result<(), String> {
    if output.is_empty() {
        return Ok(());
    }
    let writer: &mut dyn Write = match transport {
        BridgeTransport::Tcp { peer, .. } => match peer {
            Some(stream) => stream,
            None => {
                output.clear();
                return Ok(());
            }
        },
        #[cfg(unix)]
        BridgeTransport::Pty { master, .. } => master,
    };
    let written = match writer.write(output.as_slices().0) {
        Ok(count) => count,
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    output.drain(..written);
    Ok(())
}

fn push_bridge(queue: &mut VecDeque<u8>, bytes: &[u8]) -> Result<(), String> {
    if queue.len() + bytes.len() > BRIDGE_QUEUE_LIMIT {
        return Err("RTT bridge output backlog exceeded 256 KiB".into());
    }
    queue.extend(bytes);
    Ok(())
}

#[derive(Clone, Copy, Default)]
enum Telnet {
    #[default]
    Data,
    Command,
    Option(u8),
    Sub(bool),
}

impl Telnet {
    fn read(&mut self, byte: u8, output: &mut Vec<u8>, reply: &mut VecDeque<u8>) {
        *self = match (*self, byte) {
            (Self::Data, 255) => Self::Command,
            (Self::Data, byte) | (Self::Command, byte @ 255) => {
                output.push(byte);
                Self::Data
            }
            (Self::Command, 250) => Self::Sub(false),
            (Self::Command, option @ 251..=254) => Self::Option(option),
            (Self::Command, _) => Self::Data,
            (Self::Option(option @ (251 | 253)), selected) if !matches!(selected, 0 | 3) => {
                reply.extend([255, if option == 251 { 254 } else { 252 }, selected]);
                Self::Data
            }
            (Self::Option(_), _) | (Self::Sub(true), 240) => Self::Data,
            (Self::Sub(false), 255) => Self::Sub(true),
            (Self::Sub(_), _) => Self::Sub(false),
        };
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::thread;

    use super::*;

    #[test]
    fn generation_changes_do_not_reuse_old_cursors() {
        let ring = RttRing::new(MIN_CAPACITY);
        ring.write(b"old");
        assert_eq!(ring.reset(), 1);
        let read = ring.read(Some(0), Some(1), 16);
        assert_eq!(read.status, RttReadStatus::GenerationChanged);
        assert_eq!(read.next_cursor, 0);
        assert!(read.bytes.is_empty());
    }

    #[test]
    fn overrun_advances_to_tail_and_reports_exact_dropped_bytes() {
        let ring = RttRing::new(MIN_CAPACITY);
        ring.write(&vec![0x5a; MIN_CAPACITY + 10]);
        let read = ring.read(None, Some(5), 16);
        assert_eq!(read.status, RttReadStatus::Data);
        assert_eq!(read.dropped_bytes, 5);
        assert_eq!(read.next_cursor, 26);
        assert_eq!(read.bytes.len(), 16);
    }

    #[test]
    fn multiple_cursors_read_the_same_bytes_independently() {
        let ring = RttRing::new(MIN_CAPACITY);
        ring.write(b"one two");
        let first = ring.read(None, None, 3);
        let second = ring.read(None, None, 7);
        let first_next = ring.read(None, Some(first.next_cursor), 3);
        assert_eq!(first.bytes, b"one");
        assert_eq!(second.bytes, b"one two");
        assert_eq!(first_next.bytes, b" tw");
        let beyond = ring.read(None, Some(999), 3);
        assert_eq!(beyond.status, RttReadStatus::Empty);
        assert_eq!(beyond.next_cursor, ring.head_offset());
    }

    #[test]
    fn pattern_wait_handles_literal_and_regex_matches() {
        let literal = Arc::new(RttRing::new(MIN_CAPACITY));
        let writer = literal.clone();
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(10));
            writer.write(b"prefix Tests done suffix");
        });
        let cancel = AtomicBool::new(false);
        let read =
            literal.wait_for_pattern("Tests done", false, None, Duration::from_secs(1), &cancel);
        handle.join().unwrap();
        assert_eq!(read.status, RttReadStatus::PatternMatched);
        assert_eq!(read.bytes, b"prefix Tests done");

        let regex = Arc::new(RttRing::new(MIN_CAPACITY));
        regex.write(b"count=42");
        let read =
            regex.wait_for_pattern(r"count=\d+", true, None, Duration::from_secs(1), &cancel);
        assert_eq!(read.status, RttReadStatus::PatternMatched);
        assert_eq!(read.bytes, b"count=42");
    }

    #[test]
    fn telnet_codec_filters_options_and_preserves_doubled_iac() {
        let mut codec = Telnet::default();
        let mut output = Vec::new();
        let mut reply = VecDeque::new();
        for part in [[b'a', 255, 253].as_slice(), &[31, 255, 255, b'z'][..]] {
            for &byte in part {
                codec.read(byte, &mut output, &mut reply);
            }
        }
        assert_eq!(output, [b'a', 255, b'z']);
        assert_eq!(reply, [255, 252, 31]);
    }
}
