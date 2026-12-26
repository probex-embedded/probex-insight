// SPDX-License-Identifier: BSD-3-Clause
//! Discovery checks only the current nonce. A user-selected endpoint must
//! complete the ProbeX handshake before it can be opened by the debugger.

use ipnet::Ipv4Net;
use serde::Serialize;
use socket2::{Domain, Socket, Type};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

const PREFIX: &str = "tcp://";
const DEFAULT_PORT: u16 = 7799;
const WORKERS: usize = 32;
const MAX_CHECKS: usize = 1024;
const SCAN_TIME: Duration = Duration::from_secs(12);
const TIMEOUT: Duration = Duration::from_millis(350);

const GET_NONCE: &[u8] = &[0, 0, 1, 0, 0, 0, 7, 0];
const HELLO: &[u8] = &[0, 0, 2, 0, 5, 0, 1, 0, 2, 2, 0, 0, 4];
const GET_FIRMWARE_INFO: &[u8] = &[0, 0, 3, 0, 0, 0, 0x0b, 0];

#[derive(Clone, Debug, PartialEq, Eq, Ord, PartialOrd)]
struct RawInterface {
    name: String,
    local: Ipv4Net,
    #[cfg(windows)]
    index: u32,
}

impl RawInterface {
    fn id(&self) -> String {
        format!("{}@{}", self.name, self.local)
    }

    fn scan_net(&self) -> Ipv4Net {
        Ipv4Net::new(self.local.addr(), self.local.prefix_len().max(24))
            .unwrap()
            .trunc()
    }

    fn label(&self) -> String {
        format!(
            "{} · {} · {}",
            self.name,
            self.local.addr(),
            self.local.trunc()
        )
    }

    fn to_dto(&self) -> LanInterface {
        let scan = self.scan_net();
        LanInterface {
            id: self.id(),
            name: self.name.clone(),
            ip: self.local.addr().to_string(),
            cidr: self.local.trunc().to_string(),
            scan_cidr: scan.to_string(),
            label: self.label(),
            is_large_net: scan != self.local.trunc(),
        }
    }

    fn socket(&self) -> io::Result<Socket> {
        let sock = Socket::new(Domain::IPV4, Type::STREAM, None)?;
        #[cfg(target_os = "linux")]
        sock.bind_device(Some(self.name.as_bytes()))?;
        #[cfg(target_os = "macos")]
        sock.bind_device_by_index_v4(std::num::NonZeroU32::new(nix::net::if_::if_nametoindex(
            self.name.as_str(),
        )?))?;
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawSocket;
            use windows_sys::Win32::Networking::WinSock::{
                setsockopt, WSAGetLastError, IPPROTO_IP, IP_UNICAST_IF, SOCKET_ERROR,
            };
            // IP_UNICAST_IF expects the IPv4 interface index in network byte order.
            let index = self.index.to_be_bytes();
            // SAFETY: sock owns this live socket and index remains valid for the call.
            unsafe {
                if setsockopt(
                    sock.as_raw_socket() as usize,
                    IPPROTO_IP,
                    IP_UNICAST_IF,
                    index.as_ptr(),
                    index.len() as i32,
                ) == SOCKET_ERROR
                {
                    return Err(io::Error::from_raw_os_error(WSAGetLastError()));
                }
            }
        }
        sock.bind(&SocketAddrV4::new(self.local.addr(), 0).into())?;
        Ok(sock)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanInterface {
    pub id: String,
    pub name: String,
    pub ip: String,
    pub cidr: String,
    pub scan_cidr: String,
    pub label: String,
    pub is_large_net: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanProbe {
    pub endpoint: String,
    pub address: String,
    pub product: String,
    pub interface_name: Option<String>,
    pub subnet: Option<String>,
    pub busy: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanScanStatus {
    pub scanning: bool,
    pub done: usize,
    pub total: usize,
    pub limited: bool,
    pub stopped: bool,
    pub error: Option<String>,
    pub found: Vec<LanProbe>,
}

fn product_for_profile(profile: Option<u8>) -> &'static str {
    match profile {
        Some(16) => "ProbeX WiFi",
        Some(7) => "ProbeX Ethernet",
        _ => "ProbeX TCP",
    }
}

fn parse_tcp_address(input: &str) -> Result<String, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("Enter an IP address or hostname".into());
    }
    let addr = input.strip_prefix(PREFIX).unwrap_or(input);
    let (host, port_str) = addr.rsplit_once(':').unwrap_or((addr, "7799"));
    if !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid TCP port: {port_str}"));
    }
    let port = port_str
        .parse::<u16>()
        .map_err(|_| format!("Invalid TCP port: {port_str}"))?;
    if port == 0 || !addr.is_ascii() || host.is_empty() || host.len() > 253 {
        return Err(format!("Invalid TCP address: {input}"));
    }
    if host.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        host.parse::<Ipv4Addr>()
            .map_err(|_| format!("Invalid IPv4 address: {host}"))?;
    } else if !host.split('.').all(|s| {
        (1..=63).contains(&s.len())
            && !s.starts_with('-')
            && !s.ends_with('-')
            && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return Err(format!("Invalid hostname: {host}"));
    }
    Ok(format!("{}:{port}", host.to_ascii_lowercase()))
}

#[cfg(unix)]
fn enumerate_raw() -> io::Result<Vec<RawInterface>> {
    use nix::{ifaddrs::getifaddrs, net::if_::InterfaceFlags as Flags};
    Ok(getifaddrs()?
        .filter_map(|item| {
            if !item.flags.contains(Flags::IFF_UP | Flags::IFF_RUNNING)
                || item
                    .flags
                    .intersects(Flags::IFF_LOOPBACK | Flags::IFF_POINTOPOINT)
            {
                return None;
            }
            let ip = item.address?.as_sockaddr_in()?.ip();
            let mask = item.netmask?.as_sockaddr_in()?.ip();
            Some(RawInterface {
                name: item.interface_name,
                local: Ipv4Net::with_netmask(ip.into(), mask.into()).ok()?,
            })
        })
        .collect())
}

#[cfg(windows)]
fn enumerate_raw() -> io::Result<Vec<RawInterface>> {
    use std::os::windows::process::CommandExt;
    let output = std::process::Command::new("powershell.exe")
        .creation_flags(0x08000000)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            r#"
            $ErrorActionPreference='Stop'
            [Console]::OutputEncoding=[Text.UTF8Encoding]::new()
            Get-NetIPInterface -AddressFamily IPv4 -ConnectionState Connected | ForEach-Object {
                Get-NetIPAddress -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4 -AddressState Preferred -ErrorAction SilentlyContinue
            } | ForEach-Object { '{0} {1}/{2} {3}' -f $_.InterfaceIndex,$_.IPAddress,$_.PrefixLength,$_.InterfaceAlias }
            "#,
        ])
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other(
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let (index, rest) = line.split_once(' ')?;
            let (net, name) = rest.split_once(' ')?;
            Some(RawInterface {
                index: index.parse().ok()?,
                name: name.into(),
                local: net.parse().ok()?,
            })
        })
        .collect())
}

fn live_interfaces() -> Result<Vec<RawInterface>, String> {
    let mut list = enumerate_raw().map_err(|e| e.to_string())?;
    list.retain(|i| {
        !i.local.addr().is_loopback()
            && !i.local.addr().is_unspecified()
            && (1..32).contains(&i.local.prefix_len())
    });
    list.sort();
    list.dedup();
    Ok(list)
}

fn targets<'a>(
    adapters: &'a [RawInterface],
    live: &[RawInterface],
) -> (Vec<(&'a RawInterface, Ipv4Addr)>, bool) {
    let local: BTreeSet<_> = live.iter().map(|i| i.local.addr()).collect();
    let mut ranges: Vec<_> = adapters.iter().map(|i| (i, i.scan_net().hosts())).collect();
    let mut seen = BTreeSet::new();
    let mut jobs = Vec::new();
    loop {
        let before = jobs.len();
        for (interface, hosts) in &mut ranges {
            if let Some(ip) =
                hosts.find(|ip| !local.contains(ip) && seen.insert((interface.name.as_str(), *ip)))
            {
                if jobs.len() == MAX_CHECKS {
                    return (jobs, true);
                }
                jobs.push((*interface, ip));
            }
        }
        if jobs.len() == before {
            return (jobs, false);
        }
    }
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(left)
}

fn read_until(stream: &mut TcpStream, mut buf: &mut [u8], deadline: Instant) -> io::Result<()> {
    while !buf.is_empty() {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        match stream.read(buf) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => buf = &mut buf[n..],
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn control<'a>(
    stream: &mut TcpStream,
    request: &[u8],
    buf: &'a mut [u8],
    deadline: Instant,
) -> io::Result<&'a [u8]> {
    stream.set_write_timeout(Some(remaining(deadline)?))?;
    stream.write_all(request)?;
    let mut header = [0; 8];
    read_until(stream, &mut header, deadline)?;
    let len = usize::from(u16::from_le_bytes([header[4], header[5]]));
    if header[..4] != [0, 1, request[2], request[3]]
        || header[6..] != [request[6], 0]
        || len > buf.len()
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    read_until(stream, &mut buf[..len], deadline)?;
    Ok(&buf[..len])
}

fn verify_profile(stream: &mut TcpStream) -> io::Result<u8> {
    let mut buf = [0; 1024];
    let hello = control(stream, HELLO, &mut buf, Instant::now() + TIMEOUT)?;
    // Match the session client's V2 timebase requirement and probex-core's
    // minimum negotiated payload for a usable transport.
    if hello.len() < 13 || hello[0] != 2 || u16::from_le_bytes([hello[3], hello[4]]) < 16 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid ProbeX HELLO",
        ));
    }
    let info = control(
        stream,
        GET_FIRMWARE_INFO,
        &mut buf,
        Instant::now() + TIMEOUT,
    )?;
    if let &[1, profile, version, sha, utc, ref strings @ ..] = info {
        let n = usize::from(version) + usize::from(sha) + usize::from(utc);
        if strings.len() == n || strings.len() == n + 3 {
            return Ok(profile);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid ProbeX firmware information",
    ))
}

// Never issue HELLO while scanning or checking a previously selected endpoint.
// HELLO can release another debugger's active transport.
fn probe_busy(stream: &mut TcpStream, deadline: Instant) -> io::Result<bool> {
    match control(stream, GET_NONCE, &mut [0; 4], deadline)? {
        [0, 0, 0, 0] => Ok(false),
        [_, _, _, _] => Ok(true),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

#[derive(Clone, Debug)]
struct TcpTarget {
    address: SocketAddr,
    via: Option<RawInterface>,
}

impl TcpTarget {
    fn manual(input: &str) -> Result<Self, String> {
        // Resolve exactly once. Neither the UI nor a subsequent DNS lookup may
        // redirect a registered serial to a different host.
        let address = parse_tcp_address(input)?
            .to_socket_addrs()
            .map_err(|e| e.to_string())?
            .find(|a| a.is_ipv4() && !a.ip().is_unspecified() && !a.ip().is_multicast())
            .ok_or("No usable IPv4 address for this host")?;
        Ok(Self { address, via: None })
    }

    fn scanned(ip: Ipv4Addr, interface: &RawInterface) -> Self {
        Self {
            address: SocketAddr::V4(SocketAddrV4::new(ip, DEFAULT_PORT)),
            via: Some(interface.clone()),
        }
    }

    fn endpoint(&self) -> String {
        // A manually verified address must never alias a trusted PROBEX_TCP
        // serial. The same destination on two interfaces is two distinct probes.
        let binding = self
            .via
            .as_ref()
            .map_or_else(|| "manual".into(), RawInterface::id);
        format!("{PREFIX}{}#{binding}", self.address)
    }

    fn describe(&self, busy: bool, profile: Option<u8>) -> LanProbe {
        LanProbe {
            endpoint: self.endpoint(),
            address: self.address.to_string(),
            product: product_for_profile(profile).into(),
            interface_name: self.via.as_ref().map(|i| i.name.clone()),
            subnet: self.via.as_ref().map(|i| i.scan_net().to_string()),
            busy,
        }
    }

    fn connect(&self, timeout: Duration) -> io::Result<TcpStream> {
        if let Some(interface) = &self.via {
            let socket = interface.socket()?;
            socket.connect_timeout(&self.address.into(), timeout)?;
            Ok(socket.into())
        } else {
            TcpStream::connect_timeout(&self.address, timeout)
        }
    }

    fn check(&self, register: bool) -> Result<LanProbe, String> {
        let mut stream = self.connect(TIMEOUT).map_err(|e| e.to_string())?;
        let busy = probe_busy(&mut stream, Instant::now() + TIMEOUT)
            .map_err(|e| format!("ProbeX GET_NONCE: {e}"))?;
        let profile = if register && !busy {
            Some(verify_profile(&mut stream).map_err(|e| format!("ProbeX handshake: {e}"))?)
        } else {
            None
        };
        Ok(self.describe(busy, profile))
    }

    fn connect_idle(&self, deadline: Instant) -> io::Result<TcpStream> {
        let mut stream = self.connect(remaining(deadline)?)?;
        if probe_busy(&mut stream, deadline.min(Instant::now() + TIMEOUT))? {
            return Err(io::Error::new(
                io::ErrorKind::ResourceBusy,
                "ProbeX TCP probe is busy",
            ));
        }
        Ok(stream)
    }

    fn open_idle(&self) -> io::Result<TcpStream> {
        use io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, UnexpectedEof};
        // Ethernet firmware can reset new sockets until the previous short
        // registration/check connection has been flushed. Retry only the
        // read-only admission check, never HELLO or a debug operation.
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut delays = [20, 60].into_iter().map(Duration::from_millis);
        let stream = loop {
            match self.connect_idle(deadline) {
                Ok(stream) => break stream,
                Err(error)
                    if matches!(
                        error.kind(),
                        ConnectionReset | ConnectionAborted | BrokenPipe | UnexpectedEof
                    ) =>
                {
                    let Some(delay) = delays.next() else {
                        return Err(error);
                    };
                    if remaining(deadline)? <= delay {
                        return Err(error);
                    }
                    std::thread::sleep(delay);
                }
                Err(error) => return Err(error),
            }
        };
        // Use the socket that answered GET_NONCE for the actual session.
        stream.set_write_timeout(None)?;
        stream.set_read_timeout(None)?;
        stream.set_nonblocking(true)?;
        Ok(stream)
    }
}

struct ActiveScan {
    running: AtomicBool,
    stop: AtomicBool,
    done: AtomicUsize,
    total: AtomicUsize,
    limited: AtomicBool,
    error: Mutex<Option<String>>,
    found: Mutex<BTreeMap<String, (TcpTarget, LanProbe)>>,
}

impl ActiveScan {
    fn new() -> Self {
        Self {
            running: AtomicBool::new(true),
            stop: AtomicBool::new(false),
            done: AtomicUsize::new(0),
            total: AtomicUsize::new(0),
            limited: AtomicBool::new(false),
            error: Mutex::new(None),
            found: Mutex::new(BTreeMap::new()),
        }
    }

    fn snapshot(&self) -> LanScanStatus {
        LanScanStatus {
            scanning: self.running.load(Ordering::Acquire),
            done: self.done.load(Ordering::Relaxed),
            total: self.total.load(Ordering::Relaxed),
            limited: self.limited.load(Ordering::Relaxed),
            stopped: self.stop.load(Ordering::Relaxed),
            error: self.error.lock().ok().and_then(|g| g.clone()),
            found: self
                .found
                .lock()
                .map(|g| g.values().map(|(_, probe)| probe.clone()).collect())
                .unwrap_or_default(),
        }
    }

    fn record(&self, target: TcpTarget, probe: LanProbe) {
        if let Ok(mut found) = self.found.lock() {
            found.insert(probe.endpoint.clone(), (target, probe));
        }
    }

    fn run(self: Arc<Self>, interface_id: Option<String>) {
        let live = match live_interfaces() {
            Ok(list) => list,
            Err(e) => {
                if let Ok(mut err) = self.error.lock() {
                    *err = Some(e);
                }
                self.running.store(false, Ordering::Release);
                return;
            }
        };
        let mut errors = BTreeSet::new();
        let mut adapters = Vec::new();
        for interface in &live {
            if let Some(id) = &interface_id {
                if !id.is_empty() && id != "all" && interface.id() != *id {
                    continue;
                }
            }
            match interface.socket() {
                Ok(_) => adapters.push(interface.clone()),
                Err(e) => {
                    errors.insert(format!("{} · {e}", interface.name));
                }
            }
        }
        if adapters.is_empty() && errors.is_empty() {
            errors.insert("No matching network interface available".into());
        }
        let deadline = Instant::now() + SCAN_TIME;
        let (jobs, limited) = targets(&adapters, &live);
        self.limited.store(
            limited || adapters.iter().any(|i| i.local.prefix_len() < 24),
            Ordering::Relaxed,
        );
        self.total.store(jobs.len(), Ordering::Relaxed);

        let next = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..WORKERS.min(jobs.len()) {
                scope.spawn(|| {
                    while !self.stop.load(Ordering::Relaxed) {
                        let Some(&(interface, ip)) = jobs.get(next.fetch_add(1, Ordering::Relaxed))
                        else {
                            break;
                        };
                        if Instant::now() >= deadline {
                            self.limited.store(true, Ordering::Relaxed);
                            break;
                        }
                        let target = TcpTarget::scanned(ip, interface);
                        if let Ok(probe) = target.check(false) {
                            if !self.stop.load(Ordering::Relaxed) {
                                self.record(target, probe);
                            }
                        }
                        self.done.fetch_add(1, Ordering::Relaxed);
                    }
                });
            }
        });
        if !errors.is_empty() {
            if let Ok(mut err) = self.error.lock() {
                *err = Some(errors.into_iter().collect::<Vec<_>>().join(", "));
            }
        }
        self.running.store(false, Ordering::Release);
    }
}

#[derive(Default)]
pub struct LanDiscoveryState {
    scan: Mutex<Option<Arc<ActiveScan>>>,
    registered: Mutex<BTreeMap<String, TcpTarget>>,
}

impl LanDiscoveryState {
    fn scan_target(&self, key: &str) -> Result<TcpTarget, String> {
        let scan = self.scan.lock().map_err(|_| "LAN scan state poisoned")?;
        let current = scan.as_ref().ok_or("No LAN scan available")?;
        let hits = current
            .found
            .lock()
            .map_err(|_| "LAN scan results unavailable")?;
        hits.get(key)
            .map(|(target, _)| target.clone())
            .ok_or_else(|| "LAN scan result expired".into())
    }

    fn registered_target(&self, key: &str) -> Result<TcpTarget, String> {
        self.registered
            .lock()
            .map_err(|_| "TCP registry unavailable")?
            .get(key)
            .cloned()
            .ok_or_else(|| "ProbeX TCP endpoint is not configured".into())
    }

    fn reconnect_target(&self, key: &str, configured: Option<&str>) -> Result<TcpTarget, String> {
        if configured != Some(key) {
            return self.registered_target(key);
        }
        // PROBEX_TCP also accepts numeric IPv6 addresses.
        let address = key
            .strip_prefix(PREFIX)
            .and_then(|s| s.parse().ok())
            .ok_or("Invalid PROBEX_TCP")?;
        Ok(TcpTarget { address, via: None })
    }

    async fn register(&self, input: String) -> Result<LanProbe, String> {
        // A scan result is an opaque key. Never fall back to an unbound socket
        // if the selected interface disappeared or the scan was replaced.
        let scanned = if input.contains('#') {
            Some(self.scan_target(&input)?)
        } else {
            None
        };
        let (target, probe) = tokio::task::spawn_blocking(move || {
            let target = match scanned {
                Some(target) => target,
                None => TcpTarget::manual(&input)?,
            };
            let probe = target.check(true)?;
            Ok::<_, String>((target, probe))
        })
        .await
        .map_err(|e| e.to_string())??;
        if !probe.busy {
            self.registered
                .lock()
                .map_err(|_| "TCP registry unavailable")?
                .insert(probe.endpoint.clone(), target);
        }
        Ok(probe)
    }

    pub async fn open_registered(&self, key: &str) -> Result<tokio::net::TcpStream, String> {
        let target = self.registered_target(key)?;
        let stream = tokio::task::spawn_blocking(move || target.open_idle())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("ProbeX TCP {key}: {e}"))?;
        tokio::net::TcpStream::from_std(stream).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn probex_lan_interfaces() -> Result<Vec<LanInterface>, String> {
    tokio::task::spawn_blocking(|| {
        live_interfaces().map(|list| list.into_iter().map(|i| i.to_dto()).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn probex_lan_scan_start(
    interface_id: Option<String>,
    state: tauri::State<'_, LanDiscoveryState>,
) -> Result<LanScanStatus, String> {
    let scan = Arc::new(ActiveScan::new());
    {
        let mut guard = state.scan.lock().map_err(|_| "LAN scan state poisoned")?;
        if let Some(prev) = guard.replace(Arc::clone(&scan)) {
            prev.stop.store(true, Ordering::Relaxed);
        }
    }
    let worker = Arc::clone(&scan);
    std::thread::spawn(move || worker.run(interface_id));
    Ok(scan.snapshot())
}

#[tauri::command]
pub async fn probex_lan_scan_status(
    state: tauri::State<'_, LanDiscoveryState>,
) -> Result<LanScanStatus, String> {
    let guard = state.scan.lock().map_err(|_| "LAN scan state poisoned")?;
    Ok(match guard.as_ref() {
        Some(scan) => scan.snapshot(),
        None => LanScanStatus {
            scanning: false,
            done: 0,
            total: 0,
            limited: false,
            stopped: false,
            error: None,
            found: Vec::new(),
        },
    })
}

#[tauri::command]
pub async fn probex_lan_scan_stop(
    state: tauri::State<'_, LanDiscoveryState>,
) -> Result<(), String> {
    let guard = state.scan.lock().map_err(|_| "LAN scan state poisoned")?;
    if let Some(scan) = guard.as_ref() {
        scan.stop.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn probex_tcp_register_endpoint(
    input: String,
    state: tauri::State<'_, LanDiscoveryState>,
) -> Result<LanProbe, String> {
    state.register(input).await
}

#[tauri::command]
pub async fn probex_tcp_check_endpoint(
    endpoint: String,
    state: tauri::State<'_, LanDiscoveryState>,
) -> Result<LanProbe, String> {
    let target = state.reconnect_target(&endpoint, crate::probe_link::endpoint().as_deref())?;
    let mut probe = tokio::task::spawn_blocking(move || target.check(false))
        .await
        .map_err(|e| e.to_string())??;
    probe.endpoint = endpoint;
    Ok(probe)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    const VALID_HELLO: &[u8] = &[2, 0, 0, 0, 4, 1, 0, 0, 0, 1, 0, 0, 0];
    const VALID_FIRMWARE: &[u8] = &[1, 16, 1, 0, 0, b'1'];
    const RESET_SOCKET: &[u8] = &[];

    #[test]
    fn tcp_endpoint_validation_accepts_ipv4_hostname_and_default_port() {
        assert_eq!(
            parse_tcp_address("192.168.10.42").unwrap(),
            "192.168.10.42:7799"
        );
        assert_eq!(
            parse_tcp_address("tcp://192.168.10.42:8800").unwrap(),
            "192.168.10.42:8800"
        );
        assert_eq!(
            parse_tcp_address("ProbeX.Local:7799").unwrap(),
            "probex.local:7799"
        );
        for invalid in [
            "",
            "192.168.10.42:0",
            "192.168.10.999",
            "bad host:7799",
            "tcp://192.168.10.42:7799#other",
        ] {
            assert!(parse_tcp_address(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn only_the_exact_configured_endpoint_can_be_rechecked_without_registration() {
        let state = LanDiscoveryState::default();
        for address in ["192.0.2.10:7799", "[2001:db8::1]:7799"] {
            let key = format!("tcp://{address}");
            assert_eq!(
                state
                    .reconnect_target(&key, Some(&key))
                    .unwrap()
                    .address
                    .to_string(),
                address
            );
            assert!(state.reconnect_target(&key, None).is_err());
            assert!(state
                .reconnect_target(&format!("{key}#manual"), Some(&key))
                .is_err());
        }
    }

    #[test]
    fn overlapping_networks_keep_separate_routes_and_scanning_grants_no_access() {
        let state = LanDiscoveryState::default();
        let scan = Arc::new(ActiveScan::new());
        *state.scan.lock().unwrap() = Some(scan.clone());
        let routes = ["nic-a", "nic-b"].map(|name| RawInterface {
            name: name.into(),
            local: "192.0.2.1/30".parse().unwrap(),
            #[cfg(windows)]
            index: 1,
        });
        let (jobs, limited) = targets(&routes, &routes);
        assert!(!limited);
        assert_eq!(jobs.len(), 2);
        for (route, ip) in jobs {
            let target = TcpTarget::scanned(ip, route);
            let probe = target.describe(false, None);
            scan.record(target, probe.clone());
            assert_eq!(
                state.scan_target(&probe.endpoint).unwrap().via.as_ref(),
                Some(route)
            );
            assert!(state.registered_target(&probe.endpoint).is_err());
        }
        let found = scan.snapshot().found;
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].address, found[1].address);
        assert_ne!(found[0].endpoint, found[1].endpoint);
        *state.scan.lock().unwrap() = None;
        assert!(state.scan_target(&found[0].endpoint).is_err());
    }

    // Local protocol fixture. Each inner list represents one TCP connection.
    // Unexpected HELLOs, including on a busy probe, fail the EOF assertion.
    fn fixture(
        sessions: Vec<Vec<(&'static [u8], &'static [u8])>>,
    ) -> (SocketAddr, std::thread::JoinHandle<()>) {
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = socket.local_addr().unwrap();
        let peer = std::thread::spawn(move || {
            'connection: for session in sessions {
                let (mut peer, _) = socket.accept().unwrap();
                peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                for (request, response) in session {
                    let mut frame = vec![0; request.len()];
                    peer.read_exact(&mut frame).unwrap();
                    assert_eq!(frame, request);
                    if response == RESET_SOCKET {
                        socket2::SockRef::from(&peer)
                            .set_linger(Some(Duration::ZERO))
                            .unwrap();
                        continue 'connection;
                    }
                    frame.truncate(8);
                    frame[1] = 1;
                    frame[4..6].copy_from_slice(&(response.len() as u16).to_le_bytes());
                    peer.write_all(&frame).unwrap();
                    peer.write_all(response).unwrap();
                }
                assert_eq!(peer.read(&mut [0]).unwrap(), 0);
            }
        });
        (address, peer)
    }

    #[tokio::test]
    async fn busy_or_invalid_probe_never_receives_authorization() {
        let state = LanDiscoveryState::default();
        let (address, peer) = fixture(vec![
            vec![(GET_NONCE, &[1, 0, 0, 0])],
            vec![(GET_NONCE, &[0, 0, 0])],
            vec![(GET_NONCE, &[0; 4]), (HELLO, &[2; 9])],
            vec![
                (GET_NONCE, &[0; 4]),
                (HELLO, &[2, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
            ],
            vec![
                (GET_NONCE, &[0; 4]),
                (HELLO, VALID_HELLO),
                (GET_FIRMWARE_INFO, &[1, 16, 5, 0, 0]),
            ],
        ]);
        let input = address.to_string();
        let probe = state.register(input.clone()).await.unwrap();
        assert!(probe.busy);
        assert!(state.open_registered(&probe.endpoint).await.is_err());
        for _ in 0..4 {
            assert!(state.register(input.clone()).await.is_err());
            assert!(state.registered_target(&probe.endpoint).is_err());
        }
        peer.join().unwrap();
        assert!(state.register(input).await.is_err());
        assert!(state.registered_target(&probe.endpoint).is_err());
    }

    #[tokio::test]
    async fn registration_verifies_handshake_and_open_rechecks_the_same_socket() {
        use tokio::io::AsyncWriteExt;
        let state = LanDiscoveryState::default();
        let (address, peer) = fixture(vec![
            vec![
                (GET_NONCE, &[0; 4]),
                (HELLO, VALID_HELLO),
                (GET_FIRMWARE_INFO, VALID_FIRMWARE),
            ],
            vec![(GET_NONCE, &[0; 4])],
            vec![(GET_NONCE, &[0, 0, 1, 0])],
            vec![(GET_NONCE, &[0; 3])],
            vec![(GET_NONCE, &[0; 4]), (HELLO, VALID_HELLO)],
        ]);
        let probe = state.register(address.to_string()).await.unwrap();
        assert!(!probe.busy);
        assert_eq!(probe.product, "ProbeX WiFi");
        assert_ne!(probe.endpoint, format!("tcp://{address}"));
        let target = state.registered_target(&probe.endpoint).unwrap();
        assert_eq!(target.address, address);
        assert!(!target.check(false).unwrap().busy);
        assert!(state
            .open_registered(&probe.endpoint)
            .await
            .unwrap_err()
            .contains("busy"));
        // Retrying either a busy or malformed nonce would consume the next
        // connection, which must remain available for a separate explicit open.
        assert!(state.open_registered(&probe.endpoint).await.is_err());
        let mut stream = state.open_registered(&probe.endpoint).await.unwrap();
        stream.write_all(HELLO).await.unwrap();
        let mut reply = [0; 21];
        tokio::io::AsyncReadExt::read_exact(&mut stream, &mut reply)
            .await
            .unwrap();
        assert_eq!(&reply[8..], VALID_HELLO);
        drop(stream);
        peer.join().unwrap();
    }

    #[tokio::test]
    async fn immediate_open_after_registration_retries_only_the_interrupted_nonce() {
        let state = LanDiscoveryState::default();
        let (address, peer) = fixture(vec![
            vec![
                (GET_NONCE, &[0; 4]),
                (HELLO, VALID_HELLO),
                (GET_FIRMWARE_INFO, VALID_FIRMWARE),
            ],
            vec![(GET_NONCE, RESET_SOCKET)],
            vec![(GET_NONCE, &[0; 4])],
        ]);
        let probe = state.register(address.to_string()).await.unwrap();
        drop(state.open_registered(&probe.endpoint).await.unwrap());
        peer.join().unwrap();
    }

    #[test]
    fn repeated_resets_exhaust_retries_without_consuming_another_open() {
        let (address, peer) = fixture(vec![
            vec![(GET_NONCE, RESET_SOCKET)],
            vec![(GET_NONCE, RESET_SOCKET)],
            vec![(GET_NONCE, RESET_SOCKET)],
            vec![(GET_NONCE, &[0; 4])],
        ]);
        let target = TcpTarget { address, via: None };
        assert!(target.open_idle().is_err());
        drop(target.open_idle().unwrap());
        peer.join().unwrap();
    }
}
