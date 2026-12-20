// SPDX-License-Identifier: BSD-3-Clause

//! One RSP client's session with the daemon.
//!
//! ## It halts on attach, and that is forced by RSP rather than chosen
//!
//! The protocol has no way to say "I have connected to a running target".
//! `target remote` is followed immediately by `?`, and `?` **must** be answered
//! with a stop reply; from that reply onward GDB believes the target is
//! stopped, and everything it does next - its register view, the breakpoints it
//! sets, the `c` that follows - rests on that being true.
//!
//! This is not the daemon's *"never pause the target implicitly"* rule being
//! broken. That rule protects an **observer** reading memory from disturbing
//! the timing it is trying to observe. Here the party is the **controller**,
//! the pause is what the handshake requires, and the target's run state was
//! already the controller's to decide. What the rule still demands is that it
//! not happen quietly, so the halt is logged.
//!
//! ## The lease is `human`, and that is a decision with consequences
//!
//! §4's preemption rule lets a human take an agent's lease and never the
//! reverse. A person at an IDE is a human, so an agent cannot take the probe
//! out from under them - and neither can a second gdbserver, because equal
//! kinds do not preempt each other either.

use probex_proto::{
    IpcRequest, IpcResponse, SessionId, TargetDescription, TransportType, TransportTypeOrDefault,
};

use std::sync::{Arc, Mutex};

use crate::boards::Boards;
use crate::errors::LastError;
use crate::flash::Staging;
use crate::points::Points;
use crate::registers::Registers;
use crate::script_host::ScriptSessionExt;
use probex_runtime::RuntimeClient;

/// What went wrong opening or using a session.
#[derive(Debug)]
pub enum SessionError {
    /// The client could not reach the daemon at all.
    Client(probex_proto::ClientError),
    /// The daemon answered, and said no.
    Refused(String),
    /// The daemon answered with something this call did not expect.
    Unexpected(&'static str),
    /// The description came back and cannot be rendered.
    BadDescription(String),
}

impl std::fmt::Display for SessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SessionError::Client(error) => write!(f, "{error}"),
            SessionError::Refused(message) => write!(f, "the daemon refused: {message}"),
            SessionError::Unexpected(what) => write!(f, "the daemon answered {what}"),
            SessionError::BadDescription(why) => {
                write!(f, "the target description is unusable: {why}")
            }
        }
    }
}

impl std::error::Error for SessionError {}

impl From<probex_proto::ClientError> for SessionError {
    fn from(error: probex_proto::ClientError) -> Self {
        SessionError::Client(error)
    }
}

/// A live RSP session.
pub struct Session {
    /// **Shared, because a request that must not block the connection loop is
    /// sent on a thread of its own.**
    ///
    /// §6.3 makes a `continue` a long poll: the reply to it is not a reply, it
    /// is the *event* that the target stopped, and it may not arrive for
    /// minutes. Sending it synchronously - which is what this did - means the
    /// loop is inside a socket read for the whole of that time, so the bound
    /// §6.3 puts on silence can never be reached: the code that would report it
    /// is the code that is blocked. Measured, with the daemon held stopped:
    /// the target never stopped, no packet was invented, and **the log was
    /// empty** - the exact symptom §6.3 exists to prevent.
    ///
    /// So the requests whose answer is an event rather than a reply are sent
    /// through `ask_off_loop`, and the loop stays free to notice silence, to
    /// read the next packet, and to end the connection when the event socket
    /// closes.
    client: Arc<Mutex<RuntimeClient>>,
    id: SessionId,
    registers: Registers,
    pub points: Points,
    pub last_error: LastError,

    /// What GDB has sent of a `vFlash*` transaction. See `flash`.
    pub flash: Staging,
    pub flash_enabled: bool,
    pub run_on_disconnect: bool,
    pub activity: Option<Arc<dyn Fn(&str, &str, &str, u32) + Send + Sync>>,
    pub script: Option<crate::script::Script>,
    pub script_flash_profiles: std::collections::BTreeMap<u32, String>,
    target: Option<probex_runtime::TargetSession>,
    disconnect_hook_done: bool,
    pub script_globals: Option<std::collections::BTreeMap<String, i64>>,

    /// Which board's reset profiles this session uses.
    ///
    /// **Declared, not observed.** `CONTRACTS.md` §3.5 keeps board identities
    /// out of the daemon, and nothing on the wire reports one - the probe's
    /// IDCODE is shared across parts, which is a trap the predecessor's own
    /// notes record. So the caller says which board it is, and a monitor reset
    /// by profile name is looked up in that board's table.
    board: String,
    boards: Boards,

    /// Whether a reply is waiting on the target stopping.
    ///
    /// The connection loop owns this rather than the session, but it lives here
    /// because §6.3's `0x03` handling needs to know: an interrupt with nothing
    /// suspended is *discarded*, not answered - answering it would insert a
    /// packet GDB is not waiting for, and GDB would read it as the reply to
    /// whatever it asked last, putting every later reply one behind.
    pub suspended: bool,

    /// The harts this server was told to drive. Thread id is `hart + 1`, so
    /// hart 0 stays thread `1` and the single-hart replies stay `m1` / `QC1`.
    harts: Vec<u32>,

    /// The hart `Hg` / `Hc` last selected. Commands go to this one.
    selected: u32,
    endpoint_hart: Option<u32>,

    /// The stamp of the event the last `Resume` or `Step` produced.
    ///
    /// **This is what makes "the target stopped" mean "the target stopped
    /// because of what I asked for".** RSP's `c` is a long poll - the reply to
    /// it *is* the stop - so this server has to decide which `Stopped` event
    /// answers it, and RSP offers nothing to decide with: no request ids, no
    /// correlation, one outstanding request at a time. The daemon's `at`
    /// stamp is the correlator, and `Resumed { at }` is where it arrives.
    ///
    /// `None` before the first resume, when any stop is news.
    resume_stamp: Option<u64>,
}

impl Session {
    /// Attach, take control, and stop the target.
    ///
    /// `kind` is `Human` for the reason in the module doc.
    pub fn open(
        client: RuntimeClient,
        probe_selector: &str,
        hart: u32,
        harts: &[u32],
        board: &str,
        clock_hz: u32,
    ) -> Result<Self, SessionError> {
        Self::open_with_script(client, probe_selector, hart, harts, board, clock_hz, None)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn open_with_script(
        client: RuntimeClient,
        probe_selector: &str,
        hart: u32,
        harts: &[u32],
        board: &str,
        clock_hz: u32,
        script: Option<crate::script::Script>,
    ) -> Result<Self, SessionError> {
        Self::open_on(
            client,
            probe_selector,
            hart,
            harts,
            board,
            clock_hz,
            TransportType::Jtag4Wire,
            script,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open_on(
        client: RuntimeClient,
        probe_selector: &str,
        hart: u32,
        harts: &[u32],
        board: &str,
        clock_hz: u32,
        transport: TransportType,
        script: Option<crate::script::Script>,
    ) -> Result<Self, SessionError> {
        let mut client = client;

        // Before the probe, before the lease, before the halt. See `Boards::require`.
        let boards = Boards::bundled();
        boards
            .require(board)
            .map_err(|error| SessionError::Refused(error.to_string()))?;
        let transports = boards.debug_transports(board);
        if !transports.is_empty() && !transports.contains(&transport) {
            return Err(SessionError::Refused(format!(
                "{board} uses one of {transports:?}, received {transport:?}"
            )));
        }

        let harts = if harts.is_empty() {
            vec![hart]
        } else {
            harts.to_vec()
        };
        if !harts.contains(&hart) {
            return Err(SessionError::Refused(format!(
                "hart {hart} is not in the declared set {harts:?}"
            )));
        }

        let mut script_globals = None;
        if let Some(script) = &script {
            script
                .run_pre(
                    "InitEMU",
                    None,
                    None,
                    harts.len(),
                    hart,
                    &mut script_globals,
                )
                .map_err(SessionError::Refused)?;
            script
                .run_pre(
                    "ConfigTargetSettings",
                    None,
                    None,
                    harts.len(),
                    hart,
                    &mut script_globals,
                )
                .map_err(SessionError::Refused)?;
        }
        let deferred = script.as_ref().is_some_and(|s| s.has("InitTarget"));
        let target = client.open_riscv_target(
            probe_selector,
            hart,
            client.control_lease_kind()?,
            probex_proto::SessionConfig {
                harts: harts.clone(),
                clock_hz,
                exact_wch_clock: true,
                wch_target: probex_proto::WchTarget::from_board(board),
                transport: TransportTypeOrDefault(transport),
                defer_discovery: deferred,
                ..Default::default()
            },
        )?;
        let id = target.id();

        // **The halt the protocol requires.** See the module doc.
        if deferred {
            script
                .as_ref()
                .unwrap()
                .run_pre(
                    "InitTarget",
                    Some(&mut client),
                    Some(id),
                    harts.len(),
                    hart,
                    &mut script_globals,
                )
                .and_then(
                    |_| match client.request(&IpcRequest::CompleteAttach { session: id }) {
                        Ok(IpcResponse::Ok) => Ok(()),
                        other => Err(format!("complete attach: {other:?}")),
                    },
                )
                .map_err(SessionError::Refused)?;
        }
        match client.request(&IpcRequest::Halt { session: id })? {
            IpcResponse::Ok => {}
            IpcResponse::Error { error } => return Err(SessionError::Refused(error.to_string())),
            _ => return Err(SessionError::Unexpected("something other than an ok")),
        }

        let mut description = match client
            .request(&IpcRequest::TargetDescription { session: id })?
        {
            IpcResponse::TargetDescription { description } => description,
            IpcResponse::Error { error } => return Err(SessionError::Refused(error.to_string())),
            _ => {
                return Err(SessionError::Unexpected(
                    "something other than a description",
                ))
            }
        };

        augment_script_csrs(&mut description, &script_globals);
        let registers = Registers::new(&description).map_err(SessionError::BadDescription)?;

        if let Some(profile) = boards.riscv_code_flash(board) {
            let configured = client.request(&IpcRequest::ConfigureFlash {
                session: id,
                manifest: profile.manifest_reference(),
            });
            if !matches!(configured, Ok(IpcResponse::Ok)) {
                return Err(SessionError::Refused(format!(
                    "Configure {} Code Flash: {configured:?}",
                    profile.name()
                )));
            }
        }
        Ok(Session {
            client: Arc::new(Mutex::new(client)),
            id,
            registers,
            points: Points::new(),
            last_error: LastError::default(),
            flash: Staging::new(),
            flash_enabled: true,
            run_on_disconnect: false,
            activity: None,
            script,
            script_globals,
            script_flash_profiles: Default::default(),
            target: Some(target),
            disconnect_hook_done: false,
            suspended: false,
            board: board.to_string(),
            boards,
            harts,
            selected: hart,
            endpoint_hart: None,
            resume_stamp: None,
        })
    }

    pub fn require_halted(&mut self) -> Result<(), String> {
        match self.ask(&IpcRequest::GetState { session: self.id }) {
            Ok(IpcResponse::State {
                state: probex_proto::TargetState::Halted,
            }) => Ok(()),
            other => Err(format!("script must leave target halted: {other:?}")),
        }
    }

    pub fn hook(&mut self, name: &str, args: &[i64]) -> Result<(), String> {
        if let Some(script) = self.script.clone().filter(|s| s.has(name)) {
            if name.contains("MemAccess") || name.contains("FlashProg") {
                self.require_halted()?;
            }
            let result = script.run_args(name, args, self);
            self.restore_endpoint()?;
            result?;
            if name.contains("MemAccess")
                || name.contains("FlashProg")
                || name == "AfterResetTarget"
                || name == "ResetTarget"
            {
                self.require_halted()?;
            }
        }
        self.restore_endpoint()
    }

    pub(crate) fn gdb_harts(&self) -> &[u32] {
        if self.endpoint_hart.is_some() {
            self.endpoint_hart.as_slice()
        } else {
            &self.harts
        }
    }
    pub(crate) fn route_hart(&mut self, hart: u32) -> Result<(), String> {
        if !self.harts.contains(&hart) {
            return Err("Hart is outside the listener group".into());
        }
        self.endpoint_hart = Some(hart);
        self.disconnect_hook_done = false;
        self.suspended = false;
        self.restore_endpoint()?;
        match self.ask(&IpcRequest::Halt { session: self.id }) {
            Ok(IpcResponse::Ok) => Ok(()),
            other => Err(format!("halt endpoint hart: {other:?}")),
        }
    }
    fn restore_endpoint(&mut self) -> Result<(), String> {
        if let Some(hart) = self.endpoint_hart {
            if self.selected != hart {
                match self.ask(&IpcRequest::SelectHart {
                    session: self.id,
                    hart,
                }) {
                    Ok(IpcResponse::Ok) => self.selected = hart,
                    other => return Err(format!("select endpoint hart: {other:?}")),
                }
            }
        }
        Ok(())
    }
    pub(crate) fn release_debugger(&mut self) -> Result<(), String> {
        for (address, kind) in self.points.entries() {
            match self.ask(&IpcRequest::ClearBreakpoint {
                session: self.id,
                addr: address,
            }) {
                Ok(IpcResponse::Ok) => self.points.remove(address, kind),
                other => return Err(format!("clear debugger breakpoint: {other:?}")),
            }
        }
        self.flash = Staging::new();
        if !self.disconnect_hook_done {
            self.disconnect_hook_done = true;
            self.hook("OnDisconnectTarget", &[])?;
        }
        Ok(())
    }
    /// The harts declared for this session, in the order they were given.
    pub(crate) fn harts(&self) -> &[u32] {
        &self.harts
    }

    /// The hart thread selection last named.
    pub(crate) fn selected_hart(&self) -> u32 {
        self.selected
    }

    pub(crate) fn note_selected(&mut self, hart: u32) {
        self.selected = hart;
    }

    /// Point later register reads at the hart a stop reply just named.
    ///
    /// GDB takes the `thread` field as the current thread and reads registers
    /// without another `Hg`. Leaving the debug module on a different hart would
    /// show that hart's registers under the stopped thread's name. A hart this
    /// session was not told to drive is not selected.
    pub(crate) fn follow_stopped_hart(&mut self, hart: u32) {
        if self.selected == hart || !self.harts.contains(&hart) {
            return;
        }
        if matches!(
            self.ask(&IpcRequest::SelectHart {
                session: self.id,
                hart,
            }),
            Ok(IpcResponse::Ok)
        ) {
            self.selected = hart;
        }
    }

    #[must_use]
    pub fn link_summary(&self) -> String {
        let Some(target) = &self.target else {
            return String::new();
        };
        let wch = target
            .wch_link()
            .map(|w| format!(", {w}"))
            .unwrap_or_default();
        format!("{} Hz{wch}", target.clock_hz())
    }

    pub fn wch_capabilities(&self) -> Result<String, String> {
        if self
            .target
            .as_ref()
            .and_then(|target| target.wch_link())
            .is_none()
        {
            return Ok(String::new());
        }
        let client = self.client.lock().map_err(|e| e.to_string())?;
        let caps = client
            .session_probe_status(self.id)
            .map_err(|e| e.to_string())?
            .capabilities;
        Ok(format!(
            "SDI Hz {:?}, RVSWD Hz {:?}",
            caps.wch_sdi
                .map(|s| s.reference_clocks_hz)
                .unwrap_or_default(),
            caps.wch_rvswd.map(|r| r.clocks_hz).unwrap_or_default()
        ))
    }

    pub fn id(&self) -> SessionId {
        self.id
    }

    #[must_use]
    pub fn registers(&self) -> &Registers {
        &self.registers
    }

    /// Record the stamp of the event a resume or step produced.
    ///
    /// **Forward only.** The acknowledgement now arrives on the thread that
    /// sent the resume, so two resumes can in principle have theirs delivered
    /// out of order, and the comparison that decides which stop answers which
    /// resume reads this value. Taking an older stamp would let a stop that
    /// predates the resume be accepted as its answer - the failure the stamp
    /// exists to make impossible, measured once already with the attach-time
    /// stop.
    pub fn note_resume_stamp(&mut self, at: u64) {
        if stamp_supersedes(self.resume_stamp, at) {
            self.resume_stamp = Some(at);
        }
    }

    /// The stamp of the last resume, for the serve loop to compare against.
    ///
    /// The comparison itself lives in `wire`, because *which stop answers which
    /// resume* is the serve loop's question and not a fact about the session.
    #[must_use]
    pub fn resume_stamp(&self) -> Option<u64> {
        self.resume_stamp
    }

    /// The board this session was opened for, by name.
    #[must_use]
    pub fn board(&self) -> &str {
        &self.board
    }

    /// The board values - reset profiles and memory regions - this build
    /// carries. One accessor rather than two, because they come from one file.
    #[must_use]
    pub fn boards(&self) -> &Boards {
        &self.boards
    }

    /// The `memory-map` document for this session's board.
    ///
    /// Falls back to a document with **no regions** rather than to an error, so
    /// a render failure cannot turn into "GDB silently writes into flash with
    /// plain writes". An empty map means GDB does nothing with the region at
    /// all, which is visible; a missing map means the same thing, but the
    /// message in the log is the difference between "we did not describe it"
    /// and "we could not".
    #[must_use]
    pub fn memory_map(&self) -> String {
        let banks = self.script_banks();
        match self.boards.memory_map_with_banks(&self.board, &banks) {
            Ok(xml) => {
                if self.flash_enabled {
                    xml
                } else {
                    xml.replace("type=\"flash\"", "type=\"rom\"")
                }
            }
            Err(error) => {
                eprintln!(
                    "memory-map for {} could not be rendered: {error}",
                    self.board
                );
                "<?xml version=\"1.0\"?>\n<memory-map>\n</memory-map>\n".to_string()
            }
        }
    }

    fn script_banks(&self) -> Vec<(u32, u32, u32)> {
        let mut regions = Vec::new();
        if let Some(state) = &self.script_globals {
            for (name, size) in state {
                if let Some(base) = name
                    .strip_prefix("__probex_bank_")
                    .and_then(|n| n.strip_suffix("_size"))
                    .and_then(|n| n.parse::<u32>().ok())
                {
                    if let Some(block) = state.get(&format!("__probex_bank_{base}_block")) {
                        regions.push((base, *size as u32, *block as u32));
                    }
                }
            }
        }
        if probex_targets::xpi::has_secondary(&self.board) {
            for bank in probex_targets::xpi::banks(&self.board).unwrap_or_default() {
                if let Some((_, length, _)) = regions
                    .iter_mut()
                    .find(|(start, _, _)| *start == bank.config.flash_base)
                {
                    *length = (*length).min(bank.length);
                } else {
                    regions.push((bank.config.flash_base, bank.length, 4096));
                }
            }
        }
        regions
    }
    /// Whether this session's board actually has a memory map to serve.
    ///
    /// **An empty memory map is not "no map".** GDB reads a map with no regions
    /// as "everything is writable RAM", so advertising
    /// `qXfer:memory-map:read+` and then answering with an empty one is worse
    /// than not advertising it: the client writes to flash with plain writes and
    /// no erase, and NOR takes that as a bitwise AND.
    pub fn has_memory_map(&self) -> bool {
        self.boards.memory_map(&self.board).is_ok()
    }

    /// Send a request and hand back the daemon's answer.
    pub fn ask(&mut self, request: &IpcRequest) -> Result<IpcResponse, probex_proto::ClientError> {
        self.lock().request(request)
    }

    /// The control connection, held for the length of one exchange.
    ///
    /// **A poisoned lock is taken rather than propagated.** The only thread that
    /// can poison it is one sending a request, and the panic that would do it
    /// can only come from the client itself - which reports failures as
    /// `ClientError` instead of panicking. Refusing every later request because
    /// an unrelated thread panicked would turn one dead request into a dead
    /// session, and the caller already has a typed reason for the failure it
    /// actually saw.
    fn lock(&self) -> std::sync::MutexGuard<'_, RuntimeClient> {
        self.client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn subscribe_events(
        &mut self,
    ) -> Result<probex_runtime::EventStream, probex_proto::ClientError> {
        let id = self.id;
        let events = self.lock().subscribe_events(id)?;
        // An AfterHalt script may write registers before the stop is sent.
        if !self
            .script
            .as_ref()
            .is_some_and(|script| script.has("AfterHalt"))
            && self.registers().xlen_bytes() == 4
        {
            events.request_stop_registers();
        }
        Ok(events)
    }

    /// Send a request on a thread of its own, and hand the answer to `done`.
    ///
    /// For the requests that are long polls - §6.3's `continue`, and the halt
    /// an `0x03` sends. See `Session::client` for why they cannot be sent here.
    pub fn ask_off_loop(
        &self,
        request: IpcRequest,
        done: impl FnOnce(Result<IpcResponse, probex_proto::ClientError>) + Send + 'static,
    ) {
        let client = Arc::clone(&self.client);
        std::thread::spawn(move || {
            let answer = client
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .request(&request);
            done(answer);
        });
    }

    /// Send a request with binary data behind it.
    pub fn ask_with_bulk(
        &mut self,
        request: &IpcRequest,
        bulk: &[u8],
    ) -> Result<IpcResponse, probex_proto::ClientError> {
        self.lock().request_with_bulk(request, bulk)
    }

    /// The description this session is built from, for rendering `target.xml`.
    pub fn description(&mut self) -> Result<TargetDescription, SessionError> {
        match self.ask(&IpcRequest::TargetDescription { session: self.id })? {
            IpcResponse::TargetDescription { mut description } => {
                augment_script_csrs(&mut description, &self.script_globals);
                Ok(description)
            }
            IpcResponse::Error { error } => Err(SessionError::Refused(error.to_string())),
            _ => Err(SessionError::Unexpected(
                "something other than a description",
            )),
        }
    }

    /// Hand an assembled `vFlash*` transaction to the daemon.
    ///
    /// The staging is taken out first so this can borrow the session: the
    /// alternative is a call that passes the session to itself.
    pub fn commit_flash(&mut self) -> Result<String, crate::flash::CommitError> {
        if !self.flash_enabled {
            return Err(crate::flash::CommitError::Daemon(
                "E03".into(),
                "Built-in flash programming is disabled".into(),
            ));
        }
        let regions = probex_targets::xpi::has_secondary(&self.board).then(|| self.script_banks());
        let runs = self
            .flash
            .take()
            .runs(regions.as_deref())
            .map_err(crate::flash::CommitError::Staging)?;
        self.hook("HandleBeforeFlashProg", &[])
            .map_err(|e| crate::flash::CommitError::Daemon("E03".into(), e))?;
        let result = (|| {
            if let Some(profile) = self.boards.riscv_code_flash(&self.board) {
                let mut canonical = runs
                    .into_iter()
                    .map(|(base, image)| {
                        profile
                            .flash_address(u64::from(base), image.len())
                            .map(|addr| (addr, image))
                            .ok_or_else(|| {
                                crate::flash::CommitError::Daemon(
                                    "E03".into(),
                                    format!(
                                        "{base:#010x} is outside {} Code Flash",
                                        profile.name()
                                    ),
                                )
                            })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                canonical.sort_unstable_by_key(|(addr, _)| *addr);
                if canonical.windows(2).any(|pair| {
                    u64::from(pair[0].0) + pair[0].1.len() as u64 > u64::from(pair[1].0)
                }) {
                    return Err(crate::flash::CommitError::Daemon(
                        "E03".into(),
                        "Overlapping Code Flash writes".into(),
                    ));
                }
                let mut bytes = 0;
                for (base, image) in canonical {
                    self.request_flash(base, &image)?;
                    bytes += image.len();
                }
                return Ok(format!("{bytes} bytes programmed"));
            }
            if probex_targets::xpi::has_secondary(&self.board) {
                return self.program_xpi(&runs);
            }
            if self.script_flash_profiles.is_empty() {
                for bank in probex_targets::xpi::banks(&self.board)
                    .map_err(|e| crate::flash::CommitError::Daemon("E03".into(), e))?
                {
                    let manifest = bank
                        .config
                        .manifest(&self.board)
                        .map_err(|e| crate::flash::CommitError::Daemon("E03".into(), e))?;
                    self.script_flash_profiles
                        .insert(bank.config.flash_base, manifest);
                }
            }
            if self.script_flash_profiles.is_empty() {
                return Err(crate::flash::CommitError::Daemon(
                    "E03".into(),
                    "Board declares no XPI Flash bank".into(),
                ));
            }
            let mut bytes = 0;
            for (base, image) in runs {
                let mut offset = 0;
                while offset < image.len() {
                    let addr = base + offset as u32;
                    let next = self
                        .script_flash_profiles
                        .range((std::ops::Bound::Excluded(addr), std::ops::Bound::Unbounded))
                        .next()
                        .map(|(b, _)| *b);
                    let len = next
                        .map(|b| (b - addr) as usize)
                        .unwrap_or(image.len() - offset)
                        .min(image.len() - offset);
                    self.program_flash_run(addr, &image[offset..offset + len])?;
                    bytes += len;
                    offset += len;
                }
            }
            Ok(format!("{bytes} bytes programmed"))
        })();
        let cleanup = self.hook("HandleAfterFlashProg", &[]);
        match result {
            Ok(message) => {
                cleanup.map_err(|e| crate::flash::CommitError::Daemon("E03".into(), e))?;
                Ok(message)
            }
            Err(error) => {
                if let Err(cleanup) = cleanup {
                    eprintln!("flash failure cleanup: {cleanup}");
                }
                Err(error)
            }
        }
    }
    fn program_xpi(
        &mut self,
        images: &[(u32, Vec<u8>)],
    ) -> Result<String, crate::flash::CommitError> {
        use probex_targets::xpi;
        let fail = |message| crate::flash::CommitError::Daemon("E03".into(), message);
        let mut banks = xpi::banks(&self.board).map_err(fail)?;
        let regions = self.script_banks();
        let mut profiles = std::collections::BTreeMap::new();
        for bank in &mut banks {
            let base = bank.config.flash_base;
            if let Some((_, length, _)) = regions.iter().find(|(start, _, _)| *start == base) {
                bank.length = *length;
            }
            let manifest = match self.script_flash_profiles.get(&base) {
                Some(profile) => profile.clone(),
                None => bank.config.manifest(&self.board).map_err(fail)?,
            };
            profiles.insert(base, manifest);
        }
        let runs = xpi::plan(&banks, images).map_err(fail)?;
        xpi::preflight(
            &runs,
            self.id,
            |bank| Ok(profiles[&bank.config.flash_base].clone()),
            |request| self.ask(request).map_err(|e| e.to_string()),
        )
        .map_err(fail)?;
        let mut bytes = 0;
        for run in runs {
            let manifest = profiles[&run.bank.config.flash_base].clone();
            match self.ask(&IpcRequest::ConfigureFlash {
                session: self.id,
                manifest,
            }) {
                Ok(IpcResponse::Ok) => (),
                other => return Err(fail(format!("select flash bank: {other:?}"))),
            }
            self.request_flash(run.address, run.bytes)?;
            bytes += run.bytes.len();
        }
        Ok(format!("{bytes} bytes programmed"))
    }

    fn program_flash_run(
        &mut self,
        base: u32,
        image: &[u8],
    ) -> Result<String, crate::flash::CommitError> {
        let banks = self.script_banks();
        if banks.is_empty() {
            probex_targets::xpi::bank_for_range(&self.board, u64::from(base), image.len())
                .map_err(|e| crate::flash::CommitError::Daemon("E03".into(), e))?;
        }
        if !banks.is_empty()
            && !banks.iter().any(|(start, size, _)| {
                base >= *start && base as u64 + image.len() as u64 <= *start as u64 + *size as u64
            })
        {
            return Err(crate::flash::CommitError::Daemon(
                "E03".into(),
                "write exceeds declared flash bank".into(),
            ));
        }
        if !self.script_flash_profiles.is_empty()
            && self
                .script_flash_profiles
                .range(..=base)
                .next_back()
                .is_none()
        {
            return Err(crate::flash::CommitError::Daemon(
                "E03".into(),
                "no flash bank for this address".into(),
            ));
        }
        if let Some((&bank, manifest)) = self.script_flash_profiles.range(..=base).next_back() {
            let manifest = manifest.clone();
            if let Some((&next, _)) = self
                .script_flash_profiles
                .range((std::ops::Bound::Excluded(bank), std::ops::Bound::Unbounded))
                .next()
            {
                if base as u64 + image.len() as u64 > next as u64 {
                    return Err(crate::flash::CommitError::Daemon(
                        "E03".into(),
                        "flash transaction crosses bank boundary; split the load".into(),
                    ));
                }
            }
            match self.ask(&IpcRequest::ConfigureFlash {
                session: self.id,
                manifest,
            }) {
                Ok(IpcResponse::Ok) => {}
                other => {
                    return Err(crate::flash::CommitError::Daemon(
                        "E03".into(),
                        format!("select flash bank: {other:?}"),
                    ))
                }
            }
        }
        self.request_flash(base, image)
    }

    fn request_flash(
        &mut self,
        base: u32,
        image: &[u8],
    ) -> Result<String, crate::flash::CommitError> {
        let request = IpcRequest::Flash {
            session: self.id,
            image_len: image.len() as u32,
            base_addr: u64::from(base),
            verify: true,
            // GDB's `load` is a write of the program's image, so it erases.
            erase: true,
            progress: false,
        };

        match self.ask_with_bulk(&request, image) {
            Ok(IpcResponse::FlashResult { verify_report, .. }) => {
                if probex_targets::xpi::has_secondary(&self.board)
                    && verify_report
                        .as_ref()
                        .is_none_or(|report| report.total_bytes != image.len())
                {
                    return Err(crate::flash::CommitError::Daemon(
                        "E03".into(),
                        "XPI verification report missing or incomplete".into(),
                    ));
                }
                if self.boards.riscv_code_flash(&self.board).is_some() && verify_report.is_none() {
                    return Err(crate::flash::CommitError::Daemon(
                        "E03".into(),
                        "Code Flash verification report missing".into(),
                    ));
                }
                if let Some(report) = verify_report {
                    if !report.mismatches.is_empty() {
                        return Err(crate::flash::CommitError::Unverified {
                            count: report.mismatches.len(),
                        });
                    }
                }
                Ok(format!("{} bytes programmed at {base:#010x}", image.len()))
            }
            Ok(IpcResponse::Error { error }) => {
                self.last_error.record(&error);
                Err(crate::flash::CommitError::Daemon(
                    crate::errors::reply(&error),
                    error.to_string(),
                ))
            }
            Ok(_) => Err(crate::flash::CommitError::Daemon(
                "E01".to_string(),
                "the daemon answered a flash with something else".to_string(),
            )),
            Err(error) => {
                self.last_error
                    .record_text(crate::errors::RspClass::Link, &error);
                Err(crate::flash::CommitError::Daemon(
                    "E05".to_string(),
                    error.to_string(),
                ))
            }
        }
    }

    /// Release the session as cleanly as the daemon allows.
    ///
    /// Detach rather than drop: the daemon holds the probe and the lease, and
    /// letting the socket close would leave it to notice. The target's run
    /// state is deliberately left alone - `DAEMON-DESIGN.md` §4's rule is that
    /// a client going away does not change what the target is doing.
    pub fn report_activity(&self, level: &str, category: &str, message: &str) {
        if let Some(report) = &self.activity {
            report(level, category, message, self.selected_hart());
        }
    }
    /// Only an explicit RSP detach may opt into resume; socket loss never does.
    pub fn debugger_detach(&mut self) -> Result<(), String> {
        // A successful detach lets GDB connect to another hart immediately.
        // Complete callbacks and breakpoint cleanup before sending that reply.
        self.release_debugger()?;
        if !self.run_on_disconnect {
            return Ok(());
        }
        self.hook("BeforeGo", &[])?;
        match self.ask(&IpcRequest::Resume { session: self.id }) {
            Ok(IpcResponse::Resumed { at }) => {
                self.note_resume_stamp(at);
                self.report_activity("info", "target", "Resumed on debugger detach");
                Ok(())
            }
            other => Err(format!("resume on detach: {other:?}")),
        }
    }

    pub fn close(mut self) {
        self.disconnect();
    }
    fn disconnect(&mut self) {
        let Some(target) = self.target.take() else {
            return;
        };
        if !self.disconnect_hook_done {
            self.disconnect_hook_done = true;
            if let Err(error) = self.hook("OnDisconnectTarget", &[]) {
                eprintln!("{error}");
            }
        }
        // Serialize teardown with outstanding RSP requests.
        let _client = self.lock();
        if let Err(error) = target.finish() {
            eprintln!("GDB session {} cleanup failed: {error}", self.id.0);
        }
    }
}

/// Whether a resume's stamp should replace the one already held.
///
/// **Forward only, and the rule is named because it is half of a pair.**
/// `wire::stop_answers_resume` decides which stop answers which resume by
/// comparing the stop's stamp against this one; the two only work together if
/// this one never moves backwards. Taking an older stamp would make that
/// comparison accept a stop that predates the resume - which is not
/// hypothetical: the daemon's attach-time stop was measured being taken for the
/// answer to the first `continue`.
impl Drop for Session {
    fn drop(&mut self) {
        self.disconnect();
    }
}

fn augment_script_csrs(
    description: &mut TargetDescription,
    script_globals: &Option<std::collections::BTreeMap<String, i64>>,
) {
    if let Some(globals) = script_globals {
        for key in globals.keys() {
            if let Some(csr) = key
                .strip_prefix("__probex_csr_")
                .and_then(|s| s.parse::<u32>().ok())
                .filter(|n| *n < 4096)
            {
                if !description.registers.iter().any(|r| r.regnum == 65 + csr) {
                    description
                        .registers
                        .push(probex_proto::RegisterDescription {
                            name: format!("csr0x{csr:x}"),
                            regnum: 65 + csr,
                            bitsize: 32,
                            feature: "org.gnu.gdb.riscv.csr".into(),
                            group: "csr".into(),
                            writable: (csr >> 10) != 3,
                            type_hint: Some("int".into()),
                        });
                }
            }
        }
        description.registers.sort_by_key(|r| r.regnum);
    }
}

fn stamp_supersedes(current: Option<u64>, at: u64) -> bool {
    current.is_none_or(|current| at > current)
}

#[cfg(test)]
mod tests {
    use super::stamp_supersedes;

    #[test]
    fn failed_gdb_setup_releases_the_control_lease_once() {
        use super::{IpcRequest, IpcResponse, RuntimeClient, Session, SessionId, TransportType};
        for fail_halt in [true, false] {
            let (tx, rx) = std::sync::mpsc::channel();
            let client = RuntimeClient::with_responder(move |request, _| match request {
                IpcRequest::Attach { config, .. } => {
                    assert_eq!(config.harts, [0, 1]);
                    IpcResponse::Opened {
                        opened: probex_proto::SessionOpened {
                            wch: None,
                            session: SessionId(7),
                            transport: TransportType::Jtag4Wire,
                            clock_hz: 1_000_000,
                        },
                    }
                }
                IpcRequest::Halt { .. } if !fail_halt => IpcResponse::Ok,
                IpcRequest::Halt { .. } | IpcRequest::TargetDescription { .. } => {
                    IpcResponse::Error {
                        error: probex_proto::DaemonError::ChannelClosed,
                    }
                }
                IpcRequest::Detach { session, force } => {
                    tx.send((*session, *force)).unwrap();
                    IpcResponse::Ok
                }
                other => panic!("unexpected {other:?}"),
            });
            assert!(Session::open(client, "probe", 0, &[0, 1], "hpm5100evk", 0).is_err());
            assert_eq!(rx.try_iter().collect::<Vec<_>>(), [(SessionId(7), false)]);
        }
    }

    #[test]
    fn a_resume_stamp_never_moves_backwards() {
        assert!(stamp_supersedes(None, 1), "the first stamp is always taken");
        assert!(stamp_supersedes(Some(100), 101), "a later resume wins");
        assert!(
            !stamp_supersedes(Some(100), 100),
            "equal is not later - the acknowledgement arriving twice must not \
             re-arm anything"
        );
        assert!(
            !stamp_supersedes(Some(100), 99),
            "an older resume's acknowledgement, arriving late on its own thread, \
             must not pull the correlator back to before a stop that already \
             answered a newer resume"
        );
    }
}
