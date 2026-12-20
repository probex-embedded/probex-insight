// SPDX-License-Identifier: BSD-3-Clause

//! The server, as a library: bind, accept one debugger at a time, translate.
//!
//! **Extracted from `main.rs`, because there are two hosts now.** The binary is
//! one; the workbench's GDB Server page is the other, and it runs the same
//! server in its own process rather than spawning this one - a page that spawns
//! a binary has to find it, and a debug session that lives in a child process is
//! a debug session whose state the page can only guess at.
//!
//! What is shared is everything below the command line: the accept loop, the
//! one-client rule, the lease renewal, and the RSP translation. What is not
//! shared is where the events go - [`Event`] is reported to the host, and each
//! host decides whether that is a line on stdout or a row in a panel.

use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use probex_proto::{IpcRequest, IpcResponse, TransportType};
use probex_runtime::{EventStream, RuntimeClient};

use crate::session::{Session, SessionError};
use crate::wire::{self, Ended};

/// Parse numeric interface addresses, including scoped IPv6 from the OS list.
pub fn bind_address(bind: &str, port: u16) -> Result<std::net::SocketAddr, String> {
    let host = bind.trim().trim_start_matches('[').trim_end_matches(']');
    if host == "localhost" {
        return Ok(std::net::SocketAddr::from(([127, 0, 0, 1], port)));
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return Ok(std::net::SocketAddr::new(ip, port));
    }
    format!("[{host}]:{port}")
        .parse::<std::net::SocketAddr>()
        .map_err(|_| "Choose an OS interface address, an IP address, or localhost".into())
}

/// What a server was told to do.
#[derive(Debug, Clone)]
pub struct Config {
    /// Where to listen.
    ///
    /// **A default, not a permission gate.** RSP carries no authentication, so
    /// binding to a routable address lets anyone who can reach it stop the
    /// target - which is a consequence to know about rather than a thing to be
    /// prevented from doing.
    pub bind: String,
    /// The port GDB connects to. `0` asks the operating system to choose.
    pub port: u16,
    /// Which hart later commands start on. It has to be one of `harts`.
    pub hart: u32,
    /// The harts this server drives. One entry is the single-hart server,
    /// whose thread replies stay `m1` / `QC1`.
    pub harts: Vec<u32>,
    /// Which board this is: its reset profiles and its memory regions.
    ///
    /// **Declared, because it cannot be observed.** The probe's IDCODE is shared
    /// across parts and nothing on the wire names a board.
    pub board: String,
    /// Which probe, by the daemon's selector.
    pub probe: String,
    /// Physical debug transport used by the daemon.
    pub transport: TransportType,
    /// JTAG clock in Hz. Zero asks for the highest rate the probe offers.
    ///
    /// A request the probe cannot make fails. It is not rounded down: a session
    /// opened at 30 MHz and recorded as 50 would be a measurement nobody chose.
    pub clock_hz: u32,
    pub script: Option<crate::script::Script>,
}

/// Optional behavior selected by a frontend; defaults preserve CLI behavior.
#[derive(Debug, Clone)]
pub struct RuntimeOptions {
    pub run_on_disconnect: bool,
    pub flash_enabled: bool,
}
impl Default for RuntimeOptions {
    fn default() -> Self {
        Self {
            run_on_disconnect: false,
            flash_enabled: true,
        }
    }
}

impl Config {
    fn open_session(&self, client: RuntimeClient) -> Result<Session, SessionError> {
        Session::open_on(
            client,
            &self.probe,
            self.hart,
            &self.harts,
            &self.board,
            self.clock_hz,
            self.transport,
            self.script.clone(),
        )
    }
}

/// **Something worth telling the host about.** The server reports; it does not
/// print. A host that wants a log line writes one, and a host that wants a panel
/// row writes one of those.
#[derive(Debug, Clone)]
pub enum Event {
    /// Bound, and this is where. Announced before the first accept, so a host
    /// can tell a person how to reach it without racing the loop.
    Listening(String),
    Activity {
        level: String,
        category: String,
        message: String,
        hart: u32,
    },
    /// A debugger connected.
    Connected(String),
    /// A second one was closed. RSP has no packet for "no", so the refusal can
    /// only be a closed socket - and this event is where the reason goes.
    Refused { holder: Option<String> },
    /// The debugger is gone.
    Disconnected(String),
    /// The daemon refused, or is not there.
    Failed(String),
}

/// Who holds this server's session, in the daemon's own words.
///
/// **Kept so that a refusal can name them.** The second client is refused by the
/// accept loop, which knows nothing about the session that belongs to the thread
/// serving the first one. `None` means the first client is still attaching,
/// which is a different fact from "nobody holds it".
type Holder = Arc<Mutex<Option<String>>>;
type EventSink = Arc<dyn Fn(Event) + Send + Sync>;
type ClientHandler = Arc<dyn Fn(TcpStream, EventSink) -> Result<Ended, String> + Send + Sync>;

struct SharedState {
    session: Session,
    events: wire::SharedEvents,
}
struct SharedDebugger {
    runtime: Option<RuntimeClient>,
    config: Config,
    options: RuntimeOptions,
    state: Mutex<Option<SharedState>>,
}
impl SharedDebugger {
    fn ready<'a>(&self, state: &'a mut Option<SharedState>) -> Result<&'a mut SharedState, String> {
        if state.is_none() {
            let client = self.runtime.clone().unwrap_or_else(RuntimeClient::open);
            let mut session = self
                .config
                .open_session(client)
                .map_err(|e| e.to_string())?;
            session.run_on_disconnect = self.options.run_on_disconnect;
            session.flash_enabled &= self.options.flash_enabled;
            session.hook("SetupTarget", &[])?;
            session.hook("AfterHalt", &[])?;
            let events = subscribe(&mut session)?;
            *state = Some(SharedState {
                session,
                events: wire::SharedEvents::new(events),
            });
        }
        Ok(state.as_mut().unwrap())
    }
    fn serve(
        &self,
        stream: TcpStream,
        hart: u32,
        report: Arc<dyn Fn(Event) + Send + Sync>,
    ) -> Result<Ended, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "shared debugger unavailable")?;
        let shared = self.ready(&mut state)?;
        shared.session.route_hart(hart)?;
        let activity = Arc::clone(&report);
        shared.session.activity = Some(Arc::new(move |level, category, message, hart| {
            activity(Event::Activity {
                level: level.into(),
                category: category.into(),
                message: message.into(),
                hart,
            })
        }));
        report(Event::Connected(format!(
            "session {} at {} on {}",
            shared.session.id().0,
            shared.session.link_summary(),
            self.config.board
        )));
        let ended = wire::serve_shared(stream, &mut shared.session, shared.events.clone());
        let cleanup = shared.session.release_debugger();
        if matches!(ended, Ended::EventsGone(_)) || cleanup.is_err() {
            *state = None;
        }
        cleanup?;
        Ok(ended)
    }
}
fn subscribe(session: &mut Session) -> Result<EventStream, String> {
    session.subscribe_events().map_err(|e| e.to_string())
}

pub struct Server {
    runtime: Option<RuntimeClient>,
    listener: TcpListener,
    config: Config,
    options: RuntimeOptions,
    shared: Option<Arc<SharedDebugger>>,
    stop: Arc<AtomicBool>,
    /// Who holds the session in progress, in the daemon's own words. **Set by
    /// the serving thread and read by the accept loop**, because the refusal is
    /// the loop's decision and the session is the thread's - and a refusal that
    /// cannot name the holder is a refusal a person cannot act on.
    holder: Holder,
    /// The stream of the client being served, so that a stop can end a session
    /// that is parked inside a `continue` rather than waiting for the debugger
    /// to lose interest.
    active: Arc<Mutex<Option<TcpStream>>>,
}

impl Server {
    /// Bind, and refuse nothing yet. **Non-blocking**, because the accept loop
    /// has to be able to notice a stop request: a blocking accept parks the
    /// thread until somebody connects, and a server that cannot be stopped until
    /// a debugger happens to arrive is not stoppable.
    pub fn bind(config: Config) -> Result<Self, String> {
        Self::bind_with_options(config, RuntimeOptions::default())
    }
    pub fn bind_with_options(config: Config, options: RuntimeOptions) -> Result<Self, String> {
        Self::bind_inner(config, options, None)
    }

    pub fn bind_with_runtime(
        config: Config,
        options: RuntimeOptions,
        runtime: RuntimeClient,
    ) -> Result<Self, String> {
        Self::bind_inner(config, options, Some(runtime))
    }

    fn bind_inner(
        config: Config,
        options: RuntimeOptions,
        runtime: Option<RuntimeClient>,
    ) -> Result<Self, String> {
        let listener =
            TcpListener::bind(bind_address(&config.bind, config.port)?).map_err(|error| {
                let hint = match error.kind() {
                    std::io::ErrorKind::AddrInUse => " Port in use. Stop the other server or choose a different port (--port 0 for automatic selection).",
                    std::io::ErrorKind::AddrNotAvailable => " Choose a local interface or --bind 127.0.0.1.",
                    _ => "",
                };
                format!("could not listen on {}:{}: {error}{hint}", config.bind, config.port)
            })?;
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("could not make the listener non-blocking: {error}"))?;
        Ok(Self {
            runtime,
            listener,
            config,
            options,
            shared: None,
            stop: Arc::new(AtomicBool::new(false)),
            holder: Arc::new(Mutex::new(None)),
            active: Arc::new(Mutex::new(None)),
        })
    }

    /// Bind each logical hart endpoint atomically, sharing debugger and ownership.
    pub fn bind_group(
        config: Config,
        options: RuntimeOptions,
        endpoints: &[(u32, u16)],
    ) -> Result<Vec<Self>, String> {
        Self::bind_group_inner(config, options, endpoints, None)
    }

    pub fn bind_group_with_runtime(
        config: Config,
        options: RuntimeOptions,
        endpoints: &[(u32, u16)],
        runtime: RuntimeClient,
    ) -> Result<Vec<Self>, String> {
        Self::bind_group_inner(config, options, endpoints, Some(runtime))
    }

    fn bind_group_inner(
        config: Config,
        options: RuntimeOptions,
        endpoints: &[(u32, u16)],
        runtime: Option<RuntimeClient>,
    ) -> Result<Vec<Self>, String> {
        if endpoints.is_empty() {
            return Err("At least one endpoint is required".into());
        }
        let mut harts = std::collections::BTreeSet::new();
        let mut ports = std::collections::BTreeSet::new();
        for &(hart, port) in endpoints {
            if !config.harts.contains(&hart)
                || !harts.insert(hart)
                || (port != 0 && !ports.insert(port))
            {
                return Err("Endpoint harts and nonzero ports must be unique".into());
            }
        }
        let mut backend_config = config.clone();
        if !backend_config.harts.contains(&0) {
            backend_config.harts.insert(0, 0);
        }
        backend_config.hart = 0;
        let stop = Arc::new(AtomicBool::new(false));
        let active = Arc::new(Mutex::new(None));
        let holder = Arc::new(Mutex::new(None));
        let shared = Arc::new(SharedDebugger {
            runtime: runtime.clone(),
            config: backend_config,
            options: options.clone(),
            state: Mutex::new(None),
        });
        let mut servers = Vec::new();
        for &(hart, port) in endpoints {
            let mut route = config.clone();
            route.hart = hart;
            route.port = port;
            let mut server = Self::bind_inner(route, options.clone(), runtime.clone())?;
            server.stop = Arc::clone(&stop);
            server.active = Arc::clone(&active);
            server.holder = Arc::clone(&holder);
            server.shared = Some(Arc::clone(&shared));
            servers.push(server);
        }
        Ok(servers)
    }

    /// Where it actually bound. **The port it got, not the one it asked for**:
    /// with port 0 the operating system chooses, and a page saying "listening on
    /// 0" would be a server that cannot tell anyone how to reach it.
    pub fn endpoint(&self) -> String {
        self.listener
            .local_addr()
            .map(|address| address.to_string())
            .unwrap_or_else(|_| format!("{}:{}", self.config.bind, self.config.port))
    }

    pub fn port(&self) -> u16 {
        self.listener
            .local_addr()
            .map(|address| address.port())
            .unwrap_or(self.config.port)
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    /// Ask it to stop, and end the session in progress.
    ///
    /// **The active stream is shut down, not just flagged.** A debugger sitting
    /// at a prompt has no reason to send anything, so a stop that only set a flag
    /// would leave a person pressing Stop on a page that went on saying "a
    /// debugger is attached".
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Ok(active) = self.active.lock() {
            if let Some(stream) = active.as_ref() {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
    }

    pub fn reset_target(&self, profile: &str, run: bool) -> Result<String, String> {
        if !["default", "ndm-reset", "hart-reset", "init"].contains(&profile) {
            return Err("Unknown reset profile".into());
        }
        if profile == "init" && run {
            return Err("Reset init always halts".into());
        }
        let active = self
            .active
            .lock()
            .map_err(|_| "listener state unavailable")?;
        if active.is_some() {
            return Err(
                "A debugger owns the target; issue reset from GDB or disconnect it first".into(),
            );
        }
        let mut shared_guard = self
            .shared
            .as_ref()
            .map(|shared| shared.state.lock().unwrap());
        let mut owned;
        let session: &mut Session =
            if let (Some(shared), Some(guard)) = (&self.shared, shared_guard.as_mut()) {
                let state = shared.ready(guard)?;
                state.session.route_hart(self.config.hart)?;
                &mut state.session
            } else {
                let client = self.runtime.clone().unwrap_or_else(RuntimeClient::open);
                owned = self
                    .config
                    .open_session(client)
                    .map_err(|e| e.to_string())?;
                &mut owned
            };
        if self.shared.is_none() {
            session.hook("SetupTarget", &[])?;
        }
        let command = if profile == "default" {
            format!("reset {}", if run { "run" } else { "halt" })
        } else {
            format!("reset {profile}")
        };
        let payload = format!("qRcmd,{}", crate::monitor::encode_hex(&command));
        let reply = match profile {
            "ndm-reset" => {
                crate::commands::manual_reset(session, probex_proto::ResetKind::Ndm, !run)
            }
            "hart-reset" => {
                crate::commands::manual_reset(session, probex_proto::ResetKind::Hart, !run)
            }
            _ => crate::commands::handle(payload.as_bytes(), session, &mut None),
        };
        let (ok, message) = match reply {
            crate::commands::Handled::Reply(s) => (s == "OK", s),
            crate::commands::Handled::ReplyAll(parts) => {
                let message = parts
                    .iter()
                    .filter_map(|s| s.strip_prefix('O'))
                    .filter_map(|s| crate::monitor::decode_hex(s).ok())
                    .collect::<String>();
                (parts.last().is_some_and(|s| s == "OK"), message)
            }
            _ => (false, "Unexpected target reply".into()),
        };
        if self.shared.is_some() {
            session.release_debugger()?;
        }
        drop(shared_guard);
        drop(active);
        if ok {
            Ok(message.trim().into())
        } else {
            Err(format!("Target reset failed: {}", message.trim()))
        }
    }

    pub fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Serve until stopped. One RSP client at a time; the second is closed.
    ///
    /// **The client is served on a thread of its own so that this loop keeps
    /// accepting, and that is what makes the refusal exist.** Serving in place
    /// never returns here while a debugger is attached, so a second `target
    /// remote` is not refused at all: the kernel completes the handshake into
    /// the listen backlog and the second GDB sits there, which looks exactly
    /// like a server that is thinking about it.
    pub fn run(&self, report: Arc<dyn Fn(Event) + Send + Sync>) -> Result<(), String> {
        self.run_clients(report, None)
    }

    /// Serve a direct target backend with the same listener and client ownership rules.
    pub fn run_backend(
        &self,
        report: EventSink,
        handler: impl Fn(TcpStream, EventSink) -> Result<Ended, String> + Send + Sync + 'static,
    ) -> Result<(), String> {
        self.run_clients(report, Some(Arc::new(handler)))
    }

    fn run_clients(&self, report: EventSink, handler: Option<ClientHandler>) -> Result<(), String> {
        report(Event::Listening(self.endpoint()));
        let mut workers: Vec<std::thread::JoinHandle<()>> = Vec::new();

        while !self.stopped() {
            match self.listener.accept() {
                Ok((stream, peer)) => {
                    // Winsock inherits the listener's nonblocking mode. The RSP
                    // reader expects blocking reads between debugger packets.
                    if let Err(error) = stream.set_nonblocking(false) {
                        report(Event::Failed(format!(
                            "could not configure client socket: {error}"
                        )));
                        continue;
                    }
                    let Ok(mut active_guard) = self.active.lock() else {
                        drop(stream);
                        continue;
                    };
                    if active_guard.is_some() {
                        let holder = self.holder.lock().ok().and_then(|held| held.clone());
                        report(Event::Refused { holder });
                        drop(stream);
                        continue;
                    }
                    let Ok(clone) = stream.try_clone() else {
                        report(Event::Failed("could not clone client socket".into()));
                        continue;
                    };
                    *active_guard = Some(clone);
                    drop(active_guard);
                    report(Event::Connected(peer.to_string()));

                    let config = self.config.clone();
                    let options = self.options.clone();
                    let shared = self.shared.clone();
                    let active = Arc::clone(&self.active);
                    let holder = Arc::clone(&self.holder);
                    let stop = Arc::clone(&self.stop);
                    // An `Arc` rather than a borrow: the serving thread outlives
                    // this iteration of the loop, so it needs its own handle.
                    let report = Arc::clone(&report);
                    let handler = handler.clone();
                    let runtime = self.runtime.clone();
                    workers.push(std::thread::spawn(move || {
                        let outcome = if let Some(handler) = handler {
                            handler(stream, Arc::clone(&report))
                        } else if let Some(shared) = shared {
                            shared.serve(stream, config.hart, Arc::clone(&report))
                        } else {
                            serve_one(
                                stream,
                                &config,
                                &options,
                                &holder,
                                Arc::clone(&report),
                                runtime,
                            )
                        };
                        // A stop that ended this session is not a disconnect to
                        // report as a surprise.
                        if !stop.load(Ordering::SeqCst) {
                            match outcome {
                                Ok(Ended::PeerClosed) => {
                                    report(Event::Disconnected("the debugger disconnected".into()))
                                }
                                Ok(other) => report(Event::Disconnected(format!("{other:?}"))),
                                Err(message) => report(Event::Failed(message)),
                            }
                        }
                        if let Ok(mut active) = active.lock() {
                            *active = None;
                        }
                        if let Ok(mut held) = holder.lock() {
                            *held = None;
                        }
                    }));
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(error) => {
                    report(Event::Failed(format!("accept failed: {error}")));
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            // Reaped rather than kept: a long-lived server would otherwise hold
            // one handle per debugger that ever attached.
            workers.retain(|worker| !worker.is_finished());
        }

        for worker in workers {
            let _ = worker.join();
        }
        Ok(())
    }
}

/// Serve one client: open a session, subscribe, renew the lease, translate.
fn serve_one(
    stream: TcpStream,
    config: &Config,
    options: &RuntimeOptions,
    holder: &Holder,
    report: Arc<dyn Fn(Event) + Send + Sync>,
    runtime: Option<RuntimeClient>,
) -> Result<Ended, String> {
    let client = runtime.unwrap_or_else(RuntimeClient::open);

    let mut session = config
        .open_session(client)
        .map_err(|error| error.to_string())?;

    session.run_on_disconnect = options.run_on_disconnect;
    session.flash_enabled &= options.flash_enabled;
    let activity = Arc::clone(&report);
    session.activity = Some(Arc::new(move |level, category, message, hart| {
        activity(Event::Activity {
            level: level.into(),
            category: category.into(),
            message: message.into(),
            hart,
        })
    }));

    // Subscribe before anything can resume so no attach/run stop event is lost.
    let events = subscribe(&mut session)?;

    if session.script.is_some() {
        if let Err(error) = session
            .hook("SetupTarget", &[])
            .and_then(|_| session.hook("AfterHalt", &[]))
        {
            session.close();
            return Err(error);
        }
    }

    if let Ok(mut held) = holder.lock() {
        *held = match session.ask(&IpcRequest::Status {
            session: session.id(),
        }) {
            Ok(IpcResponse::SessionState { state }) => {
                state.control_lease.map(|lease| format!("{lease:?}"))
            }
            _ => None,
        };
    }

    report(Event::Connected(format!(
        "session {} at {} on {}",
        session.id().0,
        session.link_summary(),
        config.board
    )));
    let ended = wire::serve(stream, session, events);
    Ok(ended)
}

#[cfg(test)]
mod binding_tests {
    use super::*;
    #[test]
    fn numeric_bind_addresses_include_ipv6_scope_and_wildcards() {
        assert_eq!(
            bind_address("0.0.0.0", 3333).unwrap().to_string(),
            "0.0.0.0:3333"
        );
        assert_eq!(bind_address("::", 3333).unwrap().to_string(), "[::]:3333");
        assert_eq!(
            bind_address("fe80::1%4", 3333).unwrap().to_string(),
            "[fe80::1%4]:3333"
        );
        assert_eq!(
            bind_address("localhost", 3333).unwrap().ip(),
            std::net::Ipv4Addr::LOCALHOST
        );
        assert!(bind_address("not-an-interface", 3333).is_err());
    }
    #[test]
    fn a_failed_second_bind_does_not_leave_a_partial_listener_group() {
        let first = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let first_port = first.local_addr().unwrap().port();
        drop(first);
        let config = Config {
            bind: "127.0.0.1".into(),
            port: 0,
            hart: 0,
            harts: vec![0, 1],
            board: "hpm6p00evk".into(),
            probe: "any".into(),
            transport: TransportType::Jtag4Wire,
            clock_hz: 25000000,
            script: None,
        };
        assert!(Server::bind_group(
            config,
            RuntimeOptions::default(),
            &[(0, first_port), (1, occupied.local_addr().unwrap().port())]
        )
        .is_err());
        TcpListener::bind(("127.0.0.1", first_port))
            .expect("earlier route must have been released");
    }
}
