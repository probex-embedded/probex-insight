// SPDX-License-Identifier: BSD-3-Clause

//! Session engine - per-session command execution thread
//!
//! ## Architecture
//!
//! Each session runs on a dedicated OS thread with:
//! - Owned probex-core::Session (exclusive access to probe)
//! - Bounded command queue (16 slots, backpressure)
//! - NO locks within session operations (except LeaseManager check)
//!
//! ## Thread Model
//!
//! From DAEMON-DESIGN.md §2:
//! - One OS thread per probe session
//! - Session state owned exclusively by thread
//! - Zero mutex/rwlock within session code
//! - Communication via bounded channels
//! - Thread spawned on attach, joined on detach
//!
//! ## Lease Enforcement
//!
//! Control operations (halt/resume/step) require control lease.
//! Lease check mutex held ONLY for check, released before probex-core call.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// Wall-clock nanoseconds since the Unix epoch, or zero if the clock is before
/// it - the same convention `lease::manager` uses, and for the same reason: a
/// wrong-but-plausible instant is worse than an obviously absent one.
fn unix_now_ns() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as u64)
        .unwrap_or(0)
}
use crate::errors::SessionError;
use crate::events::{EventHub, EventStream};
use probex_core::{
    CsrOperation, FirmwareStatus, HartState, ProberError, StopRegisters, WaitHartStopRequest,
};
use probex_proto::{Attribution, EventKind, SessionId, StopEvent, StopReason, TargetState};

mod attribution;
mod extensions;
mod flash_timing;
mod flash_tx;
mod handlers;
mod session;
mod stop_history;

pub use flash_tx::{
    CommittedFlashTransaction, FlashTransactionManager, FlashUploadReceipt,
    DEFAULT_MAX_FLASH_IMAGE_BYTES, MAX_FLASH_CHUNK_BYTES,
};
pub use session::{ControlHolder, LeaseGrant, Operation, ProbeSession, ProbeState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionMode {
    Riscv,
    ArmSwd,
    ArmJtag,
    RawTap,
}

use attribution::stop_reason;

/// Command sent to session engine thread
pub enum EngineCommand {
    /// Halt target
    Halt {
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// Resume target
    Resume {
        /// Answers with the stamp of the `Resumed` event this produced, so the
        /// caller can recognise the stop that belongs to it.
        respond_to: std::sync::mpsc::SyncSender<Result<u64, SessionError>>,
    },
    ConfigureSemihosting {
        enabled: bool,
        hook: Option<u32>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    ResumeIfStop {
        hart: u32,
        stop_id: u64,
        respond_to: std::sync::mpsc::SyncSender<Result<Option<u64>, SessionError>>,
    },

    StepIfStop {
        hart: u32,
        stop_id: u64,
        n: u32,
        respond_to: extensions::Resp<Option<u64>>,
    },
    /// Use one of the harts declared at attach for later halt, resume, and step.
    SelectHart {
        hart: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    ControlAll {
        resume: bool,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// The probe firmware's own frame counters, for G3's instrument.
    ProbeFrames {
        respond_to: std::sync::mpsc::SyncSender<
            Result<
                (
                    probex_proto::ProbeFrames,
                    Option<probex_proto::UsbDiagnostics>,
                ),
                SessionError,
            >,
        >,
    },

    /// Throw the probe's session state away and re-discover the target.
    ResetSession {
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    Step {
        n: u32,
        /// Answers with the stamp of the `Stopped` event this produced.
        respond_to: std::sync::mpsc::SyncSender<Result<u64, SessionError>>,
    },

    /// Get current target state
    GetState {
        respond_to: std::sync::mpsc::SyncSender<Result<TargetState, SessionError>>,
    },

    /// Read one coherent cached observation without touching the target.
    GetStopSnapshot {
        respond_to: std::sync::mpsc::SyncSender<Result<probex_proto::StopSnapshot, SessionError>>,
    },
    /// Perform one short foreground stop observation for an active waiter.
    ObserveStop {
        deadline: Instant,
        respond_to: mpsc::SyncSender<Result<probex_proto::StopSnapshot, SessionError>>,
    },
    StopTriggerCandidates {
        stop_id: u64,
        mask: Option<u32>,
        respond_to: mpsc::SyncSender<Result<probex_core::TriggerCandidateReport, SessionError>>,
    },
    StepPastOwned {
        stop_id: u64,
        respond_to: mpsc::SyncSender<Result<probex_proto::NativeStepOutcome, SessionError>>,
    },

    /// Detach session (exits thread)
    Detach {
        force: bool,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// **Ask the target what flash it has**, running the flashloader's read-only
    /// probe. It borrows target memory to execute in, which is why it needs the
    /// control lease: the rule is not "does it write flash" but "can it change
    /// what the target is doing".
    ReadFlashGeometry {
        preserve_running: bool,
        respond_to: std::sync::mpsc::SyncSender<Result<probex_proto::FlashGeometry, SessionError>>,
    },

    ReadFlashSfdp {
        respond_to: std::sync::mpsc::SyncSender<Result<probex_proto::FlashSfdp, SessionError>>,
    },

    /// **Read flash contents** from the target at a given address and length.
    ///
    /// This is a direct memory read through the XPI window, not a flashloader
    /// operation, so it only needs the observation lease.
    FlashRead {
        addr: u32,
        len: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u8>, SessionError>>,
    },

    /// Read memory block
    ReadMemory {
        addr: u32,
        len: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u8>, SessionError>>,
    },
    ReadDmWalk {
        plan: probex_proto::DmWalk,
        respond_to: std::sync::mpsc::SyncSender<Result<probex_proto::DmWalkResult, SessionError>>,
    },
    WaitDmStop {
        hart: u32,
        ranges: Vec<(u32, u32)>,
        depth: u8,
        follow: Option<Box<probex_proto::DmFollow>>,
        deadline: Instant,
        respond_to: std::sync::mpsc::SyncSender<
            Result<
                (
                    probex_proto::StopSnapshot,
                    Option<Box<probex_proto::DmObservation>>,
                ),
                SessionError,
            >,
        >,
    },
    ReadDmStop {
        ranges: Vec<(u32, u32)>,
        depth: u8,
        follow: Option<Box<probex_proto::DmFollow>>,
        respond_to: std::sync::mpsc::SyncSender<Result<Option<probex_proto::DmStop>, SessionError>>,
    },
    ReadDmVector {
        mask: u32,
        spans: Vec<(u32, u16)>,
        respond_to: std::sync::mpsc::SyncSender<Result<(bool, Vec<u64>, Vec<u8>), SessionError>>,
    },
    ReadRamWordsSba {
        addresses: Vec<u32>,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u32>, SessionError>>,
    },
    ReadMemoryVia {
        addr: u32,
        len: u32,
        method: probex_proto::MemoryReadMethod,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u8>, SessionError>>,
    },
    ReadMemoryExact {
        addr: u64,
        width: u8,
        len: u32,
        respond_to:
            std::sync::mpsc::SyncSender<Result<probex_proto::ExactMemoryReceipt, SessionError>>,
    },
    WriteMemoryExact {
        addr: u64,
        width: u8,
        data: Vec<u8>,
        respond_to:
            std::sync::mpsc::SyncSender<Result<probex_proto::ExactMemoryReceipt, SessionError>>,
    },
    ReadCodeMemory {
        addr: u32,
        len: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u8>, SessionError>>,
    },

    /// **Run one capture through the firmware's own sampler.**
    ///
    /// The sampling stream uses this when the rate it was asked for is beyond
    /// what a host-driven `READ_MEMORY` loop can hold. It answers with whole
    /// frames rather than bytes, because the firmware's timestamps and its
    /// late flag are part of the sample - a caller that had to rebuild them
    /// from arrival times would be inventing the time axis.
    SampleRegions {
        request: probex_core::RegionDumpRequest,
        respond_to:
            std::sync::mpsc::SyncSender<Result<Vec<probex_core::RegionFrame>, SessionError>>,
    },

    ReadPrimitives {
        ops: Vec<probex_core::PrimitiveRead>,
        respond_to: mpsc::SyncSender<Result<probex_core::PrimitiveBatch, SessionError>>,
    },

    /// In-process packet capture with a bounded sink and independent stop signal.
    CaptureWords {
        request: probex_core::RegionDumpRequest,
        output: probex_core::CaptureOutput,
        respond_to: mpsc::SyncSender<Result<probex_core::CaptureReport, SessionError>>,
    },

    /// Stream the frames of one finite capture while it is still in progress.
    StreamSampleRegions {
        request: probex_core::RegionDumpRequest,
        frames: std::sync::mpsc::SyncSender<probex_core::RegionFrame>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// **What the probe says it can do**, as the 128-bit mask it reported at
    /// `HELLO`.
    ///
    /// So that a caller can choose the sampler the firmware has rather than
    /// asking for one and reading a refusal - which for this family of opcodes
    /// would be the same status an undiscovered DM returns.
    TunnelCaps {
        respond_to: std::sync::mpsc::SyncSender<Result<u128, SessionError>>,
    },

    /// Write memory block
    WriteMemory {
        addr: u32,
        data: Vec<u8>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    WriteMemoryVia {
        addr: u32,
        data: Vec<u8>,
        method: probex_proto::MemoryReadMethod,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    ConfigureFlash {
        manifest: String,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    #[cfg(feature = "cortex-flash")]
    ExecuteCortexFlash {
        plan: probex_proto::FlashPlan,
        segments: Vec<Vec<u8>>,
        cancel: Arc<std::sync::atomic::AtomicBool>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    CompleteAttach {
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    JtagTransfer {
        tms: u64,
        tdi: u64,
        bits: u8,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u8>, SessionError>>,
    },
    TargetSetup {
        action: probex_proto::TargetSetup,
        respond_to: std::sync::mpsc::SyncSender<Result<u32, SessionError>>,
    },
    DmiRead {
        address: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<u32, SessionError>>,
    },
    DmiWrite {
        address: u32,
        value: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    /// Read single register
    ReadRegister {
        name: String,
        respond_to: std::sync::mpsc::SyncSender<Result<u32, SessionError>>,
    },

    /// Write single register
    WriteRegister {
        name: String,
        value: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// Read multiple registers (batched)
    ReadRegistersBatch {
        names: Vec<String>,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u32>, SessionError>>,
    },

    ReadRegistersWide {
        names: Vec<String>,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u64>, SessionError>>,
    },
    SynchronizeInstructions {
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    WriteRegistersWide {
        writes: Vec<(String, u64)>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// Write multiple registers (batched)
    WriteRegistersBatch {
        writes: Vec<(String, u32)>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// Set breakpoint
    SetBreakpoint {
        kind: probex_proto::BreakpointKind,
        addr: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<u32, SessionError>>,
    },
    EditFlashBreakpoints {
        add: Vec<u32>,
        remove: Vec<u32>,
        enable: Vec<(u32, bool)>,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },
    GetFlashRecovery {
        respond_to:
            std::sync::mpsc::SyncSender<Result<probex_proto::FlashRecoveryStatus, SessionError>>,
    },
    GetExecutionIsolation {
        respond_to: std::sync::mpsc::SyncSender<
            Result<probex_proto::ExecutionIsolationStatus, SessionError>,
        >,
    },
    RestoreFlashBreakpoints {
        expected_revision: String,
        overwrite_changed: bool,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    SetWatchpoint {
        kind: probex_proto::BreakpointKind,
        addr: u32,
        options: probex_proto::WatchpointOptions,
        respond_to: std::sync::mpsc::SyncSender<Result<u32, SessionError>>,
    },
    ProbeWatchpointCapabilities {
        respond_to:
            std::sync::mpsc::SyncSender<Result<probex_proto::WatchpointCapabilities, SessionError>>,
    },
    ListWatchpoints {
        respond_to: std::sync::mpsc::SyncSender<
            Result<Vec<(u32, probex_proto::WatchpointOptions, usize)>, SessionError>,
        >,
    },

    /// Clear breakpoint
    ClearBreakpoint {
        addr: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// Keep a breakpoint but take it off the target, or put it back
    SetBreakpointEnabled {
        addr: u32,
        enabled: bool,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// List breakpoints, with the state of each
    ListBreakpoints {
        respond_to: std::sync::mpsc::SyncSender<
            Result<Vec<(u32, probex_proto::BreakpointKind, bool)>, SessionError>,
        >,
    },

    /// Reset target
    ///
    /// Carries the contract's whole `ResetRequest` rather than its fields
    /// unpacked. The request is what the contract defines and what the firmware's
    /// admission rules are written against; splitting it into four parameters
    /// here means every future field has to be threaded through this enum, the
    /// IPC enum and two matches before it can reach the code that validates it.
    Reset {
        request: probex_proto::ResetRequest,
        respond_to: std::sync::mpsc::SyncSender<Result<probex_proto::ResetOutcome, SessionError>>,
    },

    /// Flash image to target
    Flash {
        image: Vec<u8>,
        base_addr: u64,
        verify: bool,
        erase: bool,
        progress: Option<std::sync::mpsc::Sender<probex_proto::FlashProgress>>,
        respond_to: std::sync::mpsc::SyncSender<
            Result<
                (
                    Option<probex_proto::VerifyReport>,
                    Option<probex_proto::FlashTimings>,
                ),
                SessionError,
            >,
        >,
    },

    /// Erase the whole flash - see `IpcRequest::FlashEraseChip`.
    FlashEraseChip {
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    /// Erase a range - see `IpcRequest::FlashEraseRange`.
    FlashEraseRange {
        addr: u32,
        len: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<(), SessionError>>,
    },

    FlashChecksums {
        addr: u32,
        len: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<Option<Vec<u32>>, SessionError>>,
    },

    /// Is a range blank - see `IpcRequest::FlashVerifyBlank`.
    FlashVerifyBlank {
        addr: u32,
        len: u32,
        respond_to: std::sync::mpsc::SyncSender<Result<bool, SessionError>>,
    },

    /// Time a run of reads and writes - see `IpcRequest::RamSpeedTest`.
    RamSpeedTest {
        addr: u64,
        len: u32,
        runs: u32,
        method: Option<probex_proto::MemoryReadMethod>,
        respond_to: std::sync::mpsc::SyncSender<Result<probex_proto::RamSpeed, SessionError>>,
    },

    /// Read RTT buffer
    ReadRtt {
        hart: Option<u32>,
        channel: u8,
        control_addr: Option<u32>,
        limit: Option<u32>,
        respond_to: std::sync::mpsc::SyncSender<Result<Vec<u8>, SessionError>>,
    },

    /// Write to an RTT **down** channel.
    ///
    /// CONTRACTS.md §2 / DAEMON-DESIGN.md §7.1 make the RTT socket
    /// bidirectional, and this is the direction that did not exist: the whole
    /// RTT surface was `rtt_scan` and `rtt_read_up`. The reply is how many
    /// bytes the target's ring accepted, which can be fewer than were offered.
    WriteRtt {
        hart: Option<u32>,
        channel: u8,
        data: Vec<u8>,
        respond_to: std::sync::mpsc::SyncSender<Result<usize, SessionError>>,
    },

    /// Where this session's RTT control block is, and how long it is, if it has
    /// been found.
    ///
    /// DAEMON-DESIGN.md gate 19 invalidates an RTT stream when a write lands on
    /// its control block, and both the address and the extent are only known
    /// here - `ReadRtt` scans for the block on first use and caches what it
    /// found. This reports the cache and does not scan: if nothing has read the
    /// channel yet then no RTT stream is running, so there is no stream for a
    /// write to invalidate. Scanning here would put a 32 KiB walk in front of
    /// every `write_memory`.
    RttControlBlock {
        respond_to: std::sync::mpsc::SyncSender<Option<(u32, u32)>>,
    },

    /// Look for a control block in a range the caller names, and remember where
    /// it turned out to be.
    ///
    /// **The range comes in because the daemon should not have an opinion.**
    /// The fallback window below is a default for callers that do not know, not
    /// a claim about where any target puts its block - which is firmware's
    /// business, and differs between firmware.
    RttScan {
        start: u32,
        length: u32,
        aliases: Option<Vec<probex_proto::RttMemoryAlias>>,
        respond_to: std::sync::mpsc::SyncSender<Result<Option<u32>, SessionError>>,
    },

    /// What the target publishes, read from its own descriptor table.
    ///
    /// `None` means no control block was found in the range scanned, which is
    /// not the same answer as a block with no channels in it.
    RttChannels {
        hart: Option<u32>,
        respond_to:
            std::sync::mpsc::SyncSender<Result<Option<probex_proto::RttChannels>, SessionError>>,
    },

    /// The target's register table (CONTRACTS.md §4)
    TargetDescription {
        respond_to:
            std::sync::mpsc::SyncSender<Result<probex_proto::TargetDescription, SessionError>>,
    },

    /// How many hardware breakpoint slots the target has (CONTRACTS.md §6)
    TriggerSlots {
        respond_to: std::sync::mpsc::SyncSender<Result<u8, SessionError>>,
    },

    /// Subscribe to asynchronous stop/resume/reset events after all prior events are flushed.
    SubscribeEvents {
        respond_to: std::sync::mpsc::SyncSender<EventStream>,
    },

    RawTunnelExchange {
        tunnel: u8,
        instance: u8,
        payload: Vec<u8>,
        respond_to: extensions::Resp<Vec<u8>>,
    },
    RawTunnelExchangeStream {
        tunnel: u8,
        payload: Vec<u8>,
        respond_to: extensions::Resp<Vec<Vec<u8>>>,
    },
    RawTunnelExchangeDeferred {
        tunnel: u8,
        payloads: Vec<Vec<u8>>,
        respond_to: extensions::Resp<(Vec<u8>, u8)>,
    },
    ReleaseTransport {
        respond_to: extensions::Resp<()>,
    },
    TransportStatus {
        respond_to: extensions::Resp<probex_core::TransportStatus>,
    },
    ProbeStatus {
        probe: Option<probex_proto::ProbeInfo>,
        respond_to: extensions::Resp<crate::runtime_ext::ProbeStatus>,
    },
    DmInfo {
        respond_to: extensions::Resp<probex_core::DmInfo>,
    },
    HardwareTriggerCounts {
        respond_to: extensions::Resp<probex_core::HardwareTriggerCounts>,
    },
    InterfaceCapabilities {
        respond_to: extensions::Resp<Option<probex_core::InterfaceInfo>>,
    },
    CsrBatch {
        ops: Vec<probex_core::CsrOperation>,
        respond_to: extensions::Resp<probex_core::CsrBatchResult>,
    },
    JtagInterfaceInfo {
        respond_to: extensions::Resp<probex_core::JtagTunnelInfo>,
    },
    JtagExecuteBits {
        tms: Vec<u8>,
        tdi: Vec<u8>,
        bit_count: u32,
        respond_to: extensions::Resp<Vec<u8>>,
    },
    JtagSequence {
        segments: Vec<probex_core::JtagSequenceSegment>,
        respond_to: extensions::Resp<Vec<Vec<u8>>>,
    },
    JtagScanIdcodes {
        max_devices: usize,
        respond_to: extensions::Resp<Vec<u32>>,
    },
    CjtagEscape {
        edges: u8,
        respond_to: extensions::Resp<()>,
    },
    CjtagSetFormatOscan1 {
        respond_to: extensions::Resp<()>,
    },
    CjtagZeroBitScans {
        count: u16,
        respond_to: extensions::Resp<()>,
    },
    WchRegRead {
        reg: u8,
        respond_to: extensions::Resp<u32>,
    },
    WchRegWrite {
        reg: u8,
        value: u16,
        respond_to: extensions::Resp<()>,
    },
    ArmDapTransfer {
        clock_hz: u32,
        ap_not_dp: bool,
        read: bool,
        reg_addr_bits: u8,
        check_overrun: bool,
        line_reset: bool,
        write_data: u32,
        respond_to: extensions::Resp<probex_core::ArmDapTransferResult>,
    },
    ArmDapPowerUp {
        clock_hz: u32,
        respond_to: extensions::Resp<probex_core::ArmPowerUpResult>,
    },
    ArmDfpCapabilities {
        respond_to: extensions::Resp<Option<probex_core::ArmDfpCapabilities>>,
    },
    ArmDapBatch {
        clock_hz: u32,
        ops: Vec<probex_core::ArmDapBatchOp>,
        max_packets: Option<usize>,
        respond_to: extensions::Resp<Option<probex_core::ArmDapBatchExecution>>,
    },
    ArmMemRead {
        clock_hz: u32,
        ap: u8,
        address: u32,
        words: u32,
        respond_to: extensions::Resp<Vec<u8>>,
    },
    ArmMemWrite {
        clock_hz: u32,
        ap: u8,
        address: u32,
        data: Vec<u8>,
        respond_to: extensions::Resp<()>,
    },
    ArmNreset {
        op: probex_core::ArmNresetOp,
        respond_to: extensions::Resp<bool>,
    },
    Rv32NativeResult {
        hart: u32,
        token: Option<u32>,
        respond_to: extensions::Resp<probex_core::Rv32NativeReceipt>,
    },
    NativeCatalog {
        respond_to: extensions::Resp<Option<probex_proto::NativeDebugCapabilities>>,
    },
    ArmPoints {
        ap: u8,
        respond_to: extensions::Resp<Vec<crate::PointHandle>>,
    },
    ArmNativeCapabilities {
        respond_to: extensions::Resp<Option<probex_core::ArmNativeCapabilities>>,
    },
    ArmNativeCommand {
        clock_hz: u32,
        ap: u8,
        op: probex_core::ArmNativeOp,
        respond_to: extensions::Resp<probex_core::ArmNativeReceipt>,
    },
    ArmNativeCapture {
        clock_hz: u32,
        ap: u8,
        op: probex_core::ArmNativeOp,
        after: u32,
        fault: bool,
        respond_to: extensions::Resp<crate::debug::ArmCapture>,
    },
    ArmNativeResult {
        ap: u8,
        token: u32,
        respond_to: extensions::Resp<probex_core::ArmNativeReceipt>,
    },
    ArmCoreStatus {
        clock_hz: u32,
        ap: u8,
        respond_to: extensions::Resp<probex_core::ArmCoreStatus>,
    },
    ArmCoreHalt {
        clock_hz: u32,
        ap: u8,
        respond_to: extensions::Resp<probex_core::ArmCoreStatus>,
    },
    ArmCoreResume {
        clock_hz: u32,
        ap: u8,
        respond_to: extensions::Resp<probex_core::ArmCoreStatus>,
    },
    ArmCoreStep {
        clock_hz: u32,
        ap: u8,
        steps: u32,
        respond_to: extensions::Resp<probex_core::ArmCoreStatus>,
    },
    ArmCoreRegistersBatch {
        clock_hz: u32,
        ap: u8,
        ops: Vec<probex_core::ArmCoreRegOp>,
        if_stop_id: Option<u32>,
        respond_to: extensions::Resp<probex_core::ArmCoreRegBatchResult>,
    },
    ArmPeriodicDump {
        clock_hz: u32,
        ap: u8,
        regions: Vec<probex_core::ArmPeriodicRegion>,
        samples: u16,
        period_us: u32,
        strict_frame: Option<u16>,
        respond_to: extensions::Resp<probex_core::ArmPeriodicDumpResult>,
    },
    ArmContinuousCapture {
        clock_hz: u32,
        ap: u8,
        region: probex_core::ArmPeriodicRegion,
        period_us: u32,
        rtt: Option<probex_core::ArmCaptureRtt>,
        stop: Arc<std::sync::atomic::AtomicBool>,
        on_event: Box<dyn FnMut(probex_core::ArmCaptureEvent) -> bool + Send>,
        respond_to: extensions::Resp<()>,
    },
    ArmPeriodicDumpWithRtt {
        clock_hz: u32,
        ap: u8,
        address: u32,
        samples: u16,
        period_us: u32,
        rtt: probex_core::ArmCaptureRtt,
        respond_to: extensions::Resp<probex_core::ArmCaptureWithRtt>,
    },
    ArmRttScan {
        clock_hz: u32,
        ap: u8,
        start: u32,
        length: u32,
        respond_to: extensions::Resp<Option<u32>>,
    },
    ArmRttChannels {
        clock_hz: u32,
        ap: u8,
        control_addr: u32,
        respond_to: extensions::Resp<probex_core::RttControlBlock>,
    },
    ArmRttRead {
        clock_hz: u32,
        ap: u8,
        control_addr: u32,
        channel: u8,
        limit: u16,
        respond_to: extensions::Resp<probex_core::ArmRttReply>,
    },
    ArmRttWrite {
        clock_hz: u32,
        ap: u8,
        control_addr: u32,
        channel: u8,
        data: Vec<u8>,
        respond_to: extensions::Resp<probex_core::ArmRttReply>,
    },
}

/// Session handle - connection to session engine thread
pub struct SessionHandle {
    pub command_tx: mpsc::SyncSender<EngineCommand>,
    pub thread_handle: Option<JoinHandle<()>>,
    pub(crate) probe: Option<probex_proto::ProbeInfo>,

    /// Which client owns this session.
    ///
    /// Kept here because lease operations need it and they are issued by the
    /// connection, which knows the session id but not the client behind it.
    /// `LeaseHolder.client` is what a preempted holder is told, and it is what
    /// `status` reports as "who has it" - a session id would not answer that
    /// question for a human reading the output.
    #[allow(dead_code)] // Part of the handle's status record; see the doc above.
    pub client_id: String,

    /// The hart this session attached to.
    ///
    /// CONTRACTS.md §2 makes it a parameter of `attach`, and `status` reports
    /// state for it. Kept on the handle rather than only on the engine thread so
    /// that a `status` request does not need a round trip just to learn which
    /// hart the answer is about.
    pub hart: u32,

    /// The transport this session runs on.
    ///
    /// CONTRACTS.md §3.6: "**它是会话状态,不是探针属性**". Recorded from the
    /// attach path that configured it, so `status` reports what was actually set
    /// up rather than a constant that would keep saying "JTAG" after a cJTAG
    /// path is added.
    pub transport: probex_proto::TransportType,

    /// The clock the probe confirmed it configured.
    ///
    /// Not the clock the caller asked for: the firmware rounds to a frequency it
    /// can generate, and a throughput figure has to name the one that ran. This
    /// is the value `attach` returns.
    #[allow(dead_code)] // Part of the handle's status record; see the doc above.
    pub clock_hz: u32,

    /// When this session's flash or reset started, or zero for none. See
    /// [`SessionEngine::in_flight_since`].
    pub in_flight_since: Arc<AtomicU64>,
    pub(crate) event_subscriptions: Arc<AtomicU32>,
    pub(crate) arm_capture_stop: Option<Arc<std::sync::atomic::AtomicBool>>,
}

impl SessionHandle {
    pub(crate) fn record_event_subscription(&self) {
        self.event_subscriptions.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn event_subscriptions(&self) -> u32 {
        self.event_subscriptions.load(Ordering::Relaxed)
    }

    /// Join thread (called on detach)
    pub fn join(mut self) -> Result<(), SessionError> {
        if let Some(handle) = self.thread_handle.take() {
            handle.join().map_err(|_| SessionError::AttachFailed {
                reason: "Thread panic".to_string(),
            })?;
        }
        Ok(())
    }
}

impl EngineCommand {
    /// Every command must classify whether it invalidates a cached decision
    /// before dispatch. Execution handlers and failed BP edits invalidate evidence;
    /// guarded Resume must retain it until the atomic comparison succeeds.
    fn invalidates_stop_context(&self) -> bool {
        if let Self::CsrBatch { ops, .. } = self {
            // Allow ordinary architectural fault evidence to be read while
            // retaining the stop guard. Keep custom/unknown CSRs conservative.
            return ops.iter().any(|op| {
                !matches!(
                    op,
                    CsrOperation::Read(
                        0x100
                        | 0x105
                        | 0x140..=0x144
                        | 0x300
                        | 0x301
                        | 0x304
                        | 0x305
                        | 0x340..=0x344
                        | 0x7b0..=0x7b3
                        | 0xc00..=0xc02
                        | 0xc80..=0xc82,
                    )
                )
            });
        }
        matches!(
            self,
            Self::WriteMemory { .. }
                | Self::WriteMemoryVia { .. }
                | Self::ReadMemoryExact { .. }
                | Self::WriteMemoryExact { .. }
                | Self::WriteRegister { .. }
                | Self::WriteRegistersWide { .. }
                | Self::SynchronizeInstructions { .. }
                | Self::WriteRegistersBatch { .. }
                | Self::DmiWrite { .. }
                | Self::DmiRead { .. }
                | Self::JtagTransfer { .. }
                | Self::JtagExecuteBits { .. }
                | Self::JtagSequence { .. }
                | Self::JtagScanIdcodes { .. }
                | Self::CjtagEscape { .. }
                | Self::CjtagSetFormatOscan1 { .. }
                | Self::CjtagZeroBitScans { .. }
                | Self::ReleaseTransport { .. }
                | Self::TargetSetup { .. }
                | Self::Reset { .. }
                | Self::ReadFlashGeometry { .. }
                | Self::ReadFlashSfdp { .. }
                | Self::Flash { .. }
                | Self::FlashEraseChip { .. }
                | Self::FlashEraseRange { .. }
                | Self::FlashVerifyBlank { .. }
                | Self::RamSpeedTest { .. }
                | Self::WriteRtt { .. }
                | Self::CompleteAttach { .. }
                | Self::RestoreFlashBreakpoints { .. }
        )
    }
}

/// Discovery and cached control blocks belong to the CPU that published them.
#[derive(Default)]
struct RttState {
    control_block: Option<u32>,
    control_block_len: u32,
    address_chosen: bool,
    scan_missed: bool,
}

/// Session engine - runs on dedicated OS thread
pub struct SessionEngine {
    session_id: SessionId,
    #[allow(dead_code)]
    client_id: String,
    mode: SessionMode,
    core_session: probex_core::Session,
    command_rx: mpsc::Receiver<EngineCommand>,
    rtt: std::collections::HashMap<u32, RttState>,

    /// The hart later halt, resume, step, and register reads act on.
    ///
    /// `attach(probe_selector, target)` takes a hart index (CONTRACTS.md §2).
    /// `select_hart` moves this within `harts`. It does not discover harts.
    hart: u32,

    /// Every hart this session was told to drive, including `hart`.
    ///
    /// One entry is the attach target. A longer list was declared by the
    /// caller. The poll asks each of them, and a software breakpoint is
    /// refused when there is more than one, because the patch is in memory
    /// every hart executes.
    harts: Vec<u32>,
    independent_harts: bool,

    /// Where observed events go. The daemon forwards this into the
    /// `EventManager`; an engine cannot reach that lock itself without
    /// blocking a runtime thread.
    events: EventHub,

    /// Shared with the daemon, so `at` is on the same monotonic timeline as
    /// `DaemonState::now_ns` rather than on a per-engine one.
    started: Instant,

    /// When the current flash or reset started, in Unix nanoseconds; **zero
    /// means none is running**.
    ///
    /// DAEMON-DESIGN.md §12 gate 11: `stop` must **refuse** rather than exit
    /// quietly while a transaction is in flight, and say why. A transaction is
    /// the pair of operations that leave the target in a state nobody wrote
    /// down - half-erased flash, a reset part-way through - so exiting during
    /// one turns a recoverable situation into an unexplained one.
    ///
    /// Gate 25 then asks for more than a flag: `--abandon` has to report *how
    /// long it waited*, so the moment the transaction started is the thing
    /// worth keeping. Shared with the handle because the daemon's signal
    /// handler is not on this thread.
    in_flight_since: Arc<AtomicU64>,

    /// When the hart was last looked at.
    ///
    /// Polling only when the command channel went idle is not enough: a client
    /// polling `get_state` every 50 ms keeps the channel busy, the idle branch
    /// never runs, and the stop it is asking about is never observed. The poll
    /// is therefore on a deadline, and the idle timeout is only what wakes the
    /// loop when nothing else does.
    last_poll: Instant,

    /// The last halted bit observed for each hart, once that hart has a baseline.
    ///
    /// A missing entry is the first look: it establishes the baseline and is
    /// **not** a transition. Reporting the state a session attached to as
    /// "the target just stopped" would be a fabricated event.
    last_halted: HashMap<u32, bool>,
    stop_history: stop_history::StopHistory,
    arm_points: std::collections::BTreeMap<(u8, u32), crate::PointHandle>,
    arm_stops: HashMap<u8, Option<u32>>,
}

/// How often the engine looks at the hart when it has nothing else to do.
///
/// A local debugger requests shorter polling only while a hart is running.
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const DEBUG_POLL_INTERVAL: Duration = Duration::from_millis(2);

enum StopEvidence {
    Full,
    Basic(Option<StopRegisters>),
    Expedited(Option<[u32; 8]>),
}

/// Map `dcsr.cause` to why the hart is in debug mode.
///
/// The four cases are the ones the RISC-V debug specification gives a cause
/// number for, and they are also the four `StopReason` has a value for. A
/// cause outside them (0, "none", is the one that occurs in practice, when a
/// hart enters debug mode from a reset rather than from an instruction) has no
/// honest mapping, so it is reported as a halt request only if the daemon made
/// one; otherwise the caller is told the reason is not known.
///
/// Returns `HaltRequest` when `dcsr` itself could not be read, because that is
/// the case this daemon can always account for: it is the only way it stops a
/// hart.
/// `dcsr` and `dpc` and `mcycle`, all read in one request.
const POLL_REGS: [u32; 3] = [
    0x7B0, // dcsr
    0x7B1, // dpc
    0xB00, // mcycle
];

impl SessionEngine {
    /// Spawn session engine thread
    #[allow(clippy::too_many_arguments)] // One call site assembles the whole set.
    pub fn spawn(
        session_id: SessionId,
        client_id: String,
        hart: u32,
        harts: Vec<u32>,
        independent_harts: bool,
        transport: probex_proto::TransportType,
        clock_hz: u32,
        core_session: probex_core::Session,
        events: EventHub,
        started: Instant,
    ) -> SessionHandle {
        Self::spawn_with_mode(
            session_id,
            client_id,
            SessionMode::Riscv,
            hart,
            harts,
            independent_harts,
            transport,
            clock_hz,
            core_session,
            events,
            started,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_with_mode(
        session_id: SessionId,
        client_id: String,
        mode: SessionMode,
        hart: u32,
        harts: Vec<u32>,
        independent_harts: bool,
        transport: probex_proto::TransportType,
        clock_hz: u32,
        core_session: probex_core::Session,
        events: EventHub,
        started: Instant,
    ) -> SessionHandle {
        // Create bounded command channel (capacity = 16 per spec)
        let (tx, rx) = mpsc::sync_channel(16);
        let in_flight_since = Arc::new(AtomicU64::new(0));

        let harts = if harts.is_empty() { vec![hart] } else { harts };
        let mut engine = SessionEngine {
            session_id,
            client_id: client_id.clone(),
            mode,
            core_session,
            command_rx: rx,
            rtt: Default::default(),
            hart,
            harts,
            independent_harts,
            events,
            started,
            last_poll: Instant::now(),
            last_halted: HashMap::new(),
            stop_history: Default::default(),
            arm_points: Default::default(),
            arm_stops: HashMap::new(),
            in_flight_since: in_flight_since.clone(),
        };

        engine.stop_history.track_harts(&engine.harts);
        let thread_handle = thread::spawn(move || {
            engine.run();
        });

        SessionHandle {
            command_tx: tx,
            thread_handle: Some(thread_handle),
            probe: None,
            client_id,
            hart,
            transport,
            clock_hz,
            in_flight_since,
            event_subscriptions: Arc::new(AtomicU32::new(0)),
            arm_capture_stop: None,
        }
    }

    /// Main command loop.
    ///
    /// The loop polls between commands rather than blocking on the channel.
    /// **A target can stop without anyone asking it to** - a breakpoint, a
    /// trap, a fault - and the only way this daemon learns of it is by asking
    /// the hart; the firmware has no event channel to push one. Blocking here
    /// meant an asynchronous stop produced no event at all.
    fn run(&mut self) {
        // **Take the baseline before accepting anything.** `poll_stop_state`'s
        // first observation only records where the hart is and announces
        // nothing, which is exactly what a session needs to know the moment it
        // opens - and without this it knows nothing for the first
        // `POLL_INTERVAL`, so `status` answered `Uncertain` for its whole first
        // 100 ms.
        //
        // **That window is not theoretical: it is every client's first
        // question.** A frontend opens a session and asks what the target is
        // doing; the answer `Uncertain` is honest and useless, and the contract
        // scopes that member's producer to crash recovery, not to every attach.
        self.poll_stop_state();

        loop {
            let interval = if self.expedited_poll() {
                DEBUG_POLL_INTERVAL
            } else {
                POLL_INTERVAL
            };
            let command = match self.command_rx.recv_timeout(interval) {
                Ok(command) => command,
                Err(RecvTimeoutError::Timeout) => {
                    self.poll_stop_state();
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    // The last client was dropped without an explicit detach.
                    if let Err(error) = self.handle_detach() {
                        tracing::warn!(
                            session = self.session_id.0,
                            "session cleanup failed: {error}"
                        );
                    }
                    break;
                }
            };

            // **On a deadline, not only when idle.** A client that polls keeps
            // this loop busy, and a stop that only the idle branch would notice
            // would go unreported for as long as the client kept asking about
            // it.
            // These diagnostics must not trigger even the usual deadline poll:
            // a poll can discover a reset and enter target recovery. Idle polling
            // remains independent of the query and unchanged.
            let diagnostic = matches!(
                command,
                EngineCommand::GetExecutionIsolation { .. }
                    | EngineCommand::ProbeStatus { .. }
                    | EngineCommand::ReadMemoryExact { .. }
                    | EngineCommand::WriteMemoryExact { .. }
            ) || (self.harts.len() == 1
                && matches!(
                    command,
                    EngineCommand::ObserveStop { .. } | EngineCommand::WaitDmStop { .. }
                ));
            if !diagnostic && self.last_poll.elapsed() >= interval {
                self.poll_stop_state();
            }
            // Explicit writes and raw/loader operations can change the context
            // of a cached decision. Guarded Resume must compare first instead.
            if command.invalidates_stop_context() {
                if self.independent_harts
                    && matches!(
                        command,
                        EngineCommand::WriteRegister { .. }
                            | EngineCommand::WriteRegistersBatch { .. }
                            | EngineCommand::WriteRegistersWide { .. }
                            | EngineCommand::SynchronizeInstructions { .. }
                    )
                {
                    self.stop_history.invalidate(self.hart);
                } else {
                    self.stop_history.clear();
                }
            }
            match command {
                EngineCommand::Halt { respond_to } => {
                    let result = self.handle_halt();
                    let _ = respond_to.send(result);
                }
                EngineCommand::Resume { respond_to } => {
                    let result = self.handle_resume();
                    let check_now = result.is_ok() && self.expedited_poll();
                    let _ = respond_to.send(result);
                    // A nearby breakpoint can already have fired. Check once
                    // after replying, before waiting for a host timer tick.
                    if check_now {
                        self.poll_stop_state();
                    }
                }
                EngineCommand::ConfigureSemihosting {
                    enabled,
                    hook,
                    respond_to,
                } => {
                    let result = {
                        let result = self
                            .core_session
                            .configure_semihosting_hook(
                                self.hart,
                                hook.filter(|_| enabled),
                                &self.harts,
                            )
                            .map_err(SessionError::from);
                        if result.is_ok() {
                            self.core_session.configure_semihosting(self.hart, enabled);
                        } else {
                            self.stop_history.clear();
                        }
                        result
                    };
                    let _ = respond_to.send(result);
                }
                EngineCommand::ResumeIfStop {
                    hart,
                    stop_id,
                    respond_to,
                } => {
                    let _ = respond_to.send(self.handle_resume_if_stop(hart, stop_id));
                }
                EngineCommand::StepIfStop {
                    hart,
                    stop_id,
                    n,
                    respond_to,
                } => {
                    let _ = respond_to.send(self.handle_step_if_stop(hart, stop_id, n));
                }
                EngineCommand::Step { n, respond_to } => {
                    let result = self.handle_step(n);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ControlAll { resume, respond_to } => {
                    let _ = respond_to.send(self.handle_control_all(resume));
                }
                EngineCommand::SelectHart { hart, respond_to } => {
                    let result = self.handle_select_hart(hart);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ProbeFrames { respond_to } => {
                    let result = self.handle_probe_frames();
                    let _ = respond_to.send(result);
                }
                EngineCommand::ResetSession { respond_to } => {
                    self.arm_points.clear();
                    self.arm_stops.clear();
                    let result = self.handle_reset_session();
                    let _ = respond_to.send(result);
                }
                EngineCommand::GetState { respond_to } => {
                    let result = self.handle_get_state();
                    let _ = respond_to.send(result);
                }
                EngineCommand::GetStopSnapshot { respond_to } => {
                    let _ = respond_to.send(self.stop_snapshot());
                }
                EngineCommand::ObserveStop {
                    deadline,
                    respond_to,
                } => {
                    let result = self.observe_stop_now(deadline);
                    let _ = respond_to.send(result);
                }
                EngineCommand::StopTriggerCandidates {
                    stop_id,
                    mask,
                    respond_to,
                } => {
                    let result = self.read_stop_trigger_candidates(stop_id, mask);
                    let _ = respond_to.send(result);
                }
                EngineCommand::StepPastOwned {
                    stop_id,
                    respond_to,
                } => {
                    let result = self.step_past_owned(stop_id);
                    let _ = respond_to.send(result);
                }
                EngineCommand::Detach { force, respond_to } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_detach();
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let close = force || result.is_ok();
                    let _ = respond_to.send(result);
                    if close {
                        break;
                    } // Failed cleanup retains the engine and original bytes.
                }
                EngineCommand::ReadFlashGeometry {
                    preserve_running,
                    respond_to,
                } => {
                    let result = self.handle_read_flash_geometry(preserve_running);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadFlashSfdp { respond_to } => {
                    let _ = respond_to.send(self.handle_read_flash_sfdp());
                }
                EngineCommand::FlashRead {
                    addr,
                    len,
                    respond_to,
                } => {
                    let result = self.handle_flash_read(addr, len);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadMemory {
                    addr,
                    len,
                    respond_to,
                } => {
                    let result = self.handle_read_memory(addr, len);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadMemoryExact {
                    addr,
                    width,
                    len,
                    respond_to,
                } => {
                    let _ = respond_to.send(self.handle_read_memory_exact(addr, width, len));
                }
                EngineCommand::WriteMemoryExact {
                    addr,
                    width,
                    data,
                    respond_to,
                } => {
                    let _ = respond_to.send(self.handle_write_memory_exact(addr, width, &data));
                }
                EngineCommand::ReadDmWalk { plan, respond_to } => {
                    let result = self.use_command_hart().and_then(|_| {
                        self.core_session
                            .read_dm_walk(&plan)
                            .map_err(SessionError::from)
                    });
                    let _ = respond_to.send(result);
                }
                EngineCommand::WaitDmStop {
                    hart,
                    ranges,
                    depth,
                    follow,
                    deadline,
                    respond_to,
                } => {
                    let result =
                        self.wait_dm_stop(hart, &ranges, depth, deadline, follow.as_deref());
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadDmStop {
                    ranges,
                    depth,
                    follow,
                    respond_to,
                } => {
                    let result = self.use_command_hart().and_then(|_| {
                        self.core_session
                            .read_dm_stop_with_plan(&ranges, depth, follow.as_deref())
                            .map_err(SessionError::from)
                    });
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadDmVector {
                    mask,
                    spans,
                    respond_to,
                } => {
                    let result = self.handle_read_dm_vector(mask, &spans);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadRamWordsSba {
                    addresses,
                    respond_to,
                } => {
                    let result = self.use_command_hart().and_then(|_| {
                        self.core_session
                            .read_ram_words_sba(&addresses)
                            .map_err(SessionError::from)
                    });
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadMemoryVia {
                    addr,
                    len,
                    method,
                    respond_to,
                } => {
                    let result = self.handle_read_memory_via(addr, len, method);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadCodeMemory {
                    addr,
                    len,
                    respond_to,
                } => {
                    let result = self.handle_read_code_memory(addr, len);
                    let _ = respond_to.send(result);
                }
                EngineCommand::SampleRegions {
                    request,
                    respond_to,
                } => {
                    let result = self.handle_sample_regions(&request);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadPrimitives { ops, respond_to } => {
                    let result = self.use_command_hart().and_then(|_| {
                        self.core_session
                            .read_primitives(&ops)
                            .map_err(SessionError::from)
                    });
                    let _ = respond_to.send(result);
                }
                EngineCommand::CaptureWords {
                    request,
                    output,
                    respond_to,
                } => {
                    let result = self
                        .core_session
                        .capture_words(&request, output)
                        .map_err(SessionError::from);
                    let _ = respond_to.send(result);
                }
                EngineCommand::StreamSampleRegions {
                    request,
                    frames,
                    respond_to,
                } => {
                    let result = self.handle_stream_sample_regions(&request, frames);
                    let _ = respond_to.send(result);
                }
                EngineCommand::TunnelCaps { respond_to } => {
                    let result = self.handle_tunnel_caps();
                    let _ = respond_to.send(result);
                }
                EngineCommand::WriteMemory {
                    addr,
                    data,
                    respond_to,
                } => {
                    let result = self.handle_write_memory(addr, data);
                    let _ = respond_to.send(result);
                }
                EngineCommand::WriteMemoryVia {
                    addr,
                    data,
                    method,
                    respond_to,
                } => {
                    let result = self.handle_write_memory_via(addr, data, method);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ConfigureFlash {
                    manifest,
                    respond_to,
                } => {
                    let result = self.handle_configure_flash(&manifest);
                    let _ = respond_to.send(result);
                }
                #[cfg(feature = "cortex-flash")]
                EngineCommand::ExecuteCortexFlash {
                    plan,
                    segments,
                    cancel,
                    respond_to,
                } => {
                    let result = flash_tx::execute_cortex_plan(
                        &mut self.core_session,
                        &plan,
                        &segments,
                        &cancel,
                        |_| {},
                    )
                    .map_err(|reason| SessionError::FlashFailed { reason });
                    let _ = respond_to.send(result);
                }
                EngineCommand::CompleteAttach { respond_to } => {
                    let result = self.handle_complete_attach();
                    let _ = respond_to.send(result);
                }
                EngineCommand::JtagTransfer {
                    tms,
                    tdi,
                    bits,
                    respond_to,
                } => {
                    let result = self.handle_jtag_transfer(tms, tdi, bits);
                    let _ = respond_to.send(result);
                }
                EngineCommand::TargetSetup { action, respond_to } => {
                    let result = self.handle_target_setup(action);
                    let _ = respond_to.send(result);
                }
                EngineCommand::DmiRead {
                    address,
                    respond_to,
                } => {
                    let result = self.handle_dmi(address, None);
                    let _ = respond_to.send(result);
                }
                EngineCommand::DmiWrite {
                    address,
                    value,
                    respond_to,
                } => {
                    let result = self.handle_dmi(address, Some(value)).map(|_| ());
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadRegister { name, respond_to } => {
                    let result = self.handle_read_register(name);
                    let _ = respond_to.send(result);
                }
                EngineCommand::WriteRegister {
                    name,
                    value,
                    respond_to,
                } => {
                    let result = self.handle_write_register(name, value);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadRegistersBatch { names, respond_to } => {
                    let result = self.handle_read_registers_batch(names);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadRegistersWide { names, respond_to } => {
                    let result = self.handle_read_registers_wide(names);
                    let _ = respond_to.send(result);
                }
                EngineCommand::SynchronizeInstructions { respond_to } => {
                    let result = self.handle_synchronize_instructions();
                    let _ = respond_to.send(result);
                }
                EngineCommand::WriteRegistersWide { writes, respond_to } => {
                    let result = self.handle_write_registers_wide(writes);
                    let _ = respond_to.send(result);
                }
                EngineCommand::WriteRegistersBatch { writes, respond_to } => {
                    let result = self.handle_write_registers_batch(writes);
                    let _ = respond_to.send(result);
                }
                EngineCommand::SetBreakpoint {
                    kind,
                    addr,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_set_breakpoint(kind, addr);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::SetWatchpoint {
                    kind,
                    addr,
                    options,
                    respond_to,
                } => {
                    let result = self.handle_set_watchpoint(kind, addr, options);
                    let _ = respond_to.send(result);
                }
                EngineCommand::EditFlashBreakpoints {
                    add,
                    remove,
                    enable,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_edit_flash_breakpoints(add, remove, enable);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::GetExecutionIsolation { respond_to } => {
                    let _ = respond_to.send(Ok(self.core_session.execution_isolation_status()));
                }
                EngineCommand::GetFlashRecovery { respond_to } => {
                    let _ = respond_to.send(Ok(self.core_session.flash_recovery_status()));
                }
                EngineCommand::RestoreFlashBreakpoints {
                    expected_revision,
                    overwrite_changed,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self
                        .handle_restore_flash_breakpoints(&expected_revision, overwrite_changed);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ProbeWatchpointCapabilities { respond_to } => {
                    let result = {
                        self.core_session
                            .probe_watchpoint_capabilities()
                            .map_err(SessionError::from)
                    };
                    let _ = respond_to.send(result);
                }
                EngineCommand::ListWatchpoints { respond_to } => {
                    let _ = respond_to.send(Ok(self.core_session.watchpoint_options()));
                }
                EngineCommand::ClearBreakpoint { addr, respond_to } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_clear_breakpoint(addr);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::SetBreakpointEnabled {
                    addr,
                    enabled,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_set_breakpoint_enabled(addr, enabled);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ListBreakpoints { respond_to } => {
                    let result = self.handle_list_breakpoints();
                    let _ = respond_to.send(result);
                }
                EngineCommand::Reset {
                    request,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_reset(&request);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::Flash {
                    image,
                    base_addr,
                    verify,
                    erase,
                    progress,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_flash(image, base_addr, verify, erase, progress);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::FlashEraseChip { respond_to } => {
                    // **A transaction like any other**, so the idle exit and a
                    // stop signal treat it the way they treat a program.
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_flash_erase_chip();
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::FlashEraseRange {
                    addr,
                    len,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_flash_erase_range(addr, len);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::FlashChecksums {
                    addr,
                    len,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_flash_checksums(addr, len);
                    if result.is_err() {
                        self.stop_history.clear();
                    }
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::FlashVerifyBlank {
                    addr,
                    len,
                    respond_to,
                } => {
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_flash_verify_blank(addr, len);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::RamSpeedTest {
                    addr,
                    len,
                    runs,
                    method,
                    respond_to,
                } => {
                    // **A transaction like the erases**, because it writes: it
                    // halts the hart, writes a pattern and puts the range back.
                    self.in_flight_since.store(unix_now_ns(), Ordering::SeqCst);
                    let result = self.handle_ram_speed_test(addr, len, runs, method);
                    self.in_flight_since.store(0, Ordering::SeqCst);
                    let _ = respond_to.send(result);
                }
                EngineCommand::ReadRtt {
                    hart,
                    channel,
                    control_addr,
                    limit,
                    respond_to,
                } => {
                    let result = self.with_rtt_hart(hart, |engine| {
                        engine.handle_read_rtt(channel, control_addr, limit)
                    });
                    let _ = respond_to.send(result);
                }
                EngineCommand::WriteRtt {
                    hart,
                    channel,
                    data,
                    respond_to,
                } => {
                    let result =
                        self.with_rtt_hart(hart, |engine| engine.handle_write_rtt(channel, &data));
                    let _ = respond_to.send(result);
                }
                EngineCommand::RttControlBlock { respond_to } => {
                    let _ = respond_to.send(self.rtt.get(&self.hart).and_then(|state| {
                        state
                            .control_block
                            .map(|addr| (addr, state.control_block_len))
                    }));
                }
                EngineCommand::RttScan {
                    start,
                    length,
                    aliases,
                    respond_to,
                } => {
                    let result = self.handle_rtt_scan_mapped(start, length, aliases);
                    let _ = respond_to.send(result);
                }
                EngineCommand::RttChannels { hart, respond_to } => {
                    let result = self.with_rtt_hart(hart, |engine| engine.handle_rtt_channels());
                    let _ = respond_to.send(result);
                }
                EngineCommand::TargetDescription { respond_to } => {
                    // Observation only: reading a register table changes nothing
                    // on the target, so it needs no lease.
                    let result = self
                        .core_session
                        .target_description()
                        .map_err(SessionError::from);
                    let _ = respond_to.send(result);
                }
                EngineCommand::TriggerSlots { respond_to } => {
                    let _ = respond_to.send(Ok(self.core_session.trigger_slot_count()));
                }
                EngineCommand::SubscribeEvents { respond_to } => {
                    let _ = respond_to.send(self.events.subscribe());
                }
                other => {
                    let _ = self.handle_extension(other);
                }
            }
        }
    }

    /// Record and publish a stop the engine itself caused.
    ///
    /// The poll cannot report a stop that happens before it has ever looked at
    /// the hart, because its first look is by definition its baseline. A halt
    /// the daemon issued is not a guess and does not need the baseline: the
    /// daemon knows the hart stopped because it asked it to.
    /// Record and publish a stop the engine itself caused, and return the
    /// stamp of the event it published.
    ///
    /// **The stamp is returned so the reply can carry it.** A caller that asked
    /// for the thing that stopped the target has to be able to recognise the
    /// stop as its own; see [`probex_proto::IpcResponse::Resumed`].
    pub(super) fn note_stopped(&mut self, reason: StopReason) -> u64 {
        self.last_halted.insert(self.hart, true);
        let at = self.started.elapsed().as_nanos() as u64;
        let (mut stop, registers) = if self.events.wants_stop_registers()
            && self.core_session.supports_dm_wait(self.hart)
        {
            // A completed halt/step must never be replayed on capture failure.
            let regs = match self.core_session.read_dm_stop(&[], 0) {
                Ok(stop) => stop.map(|s| s.regs),
                Err(error) => {
                    tracing::warn!(%error, "post-control register capture failed");
                    None
                }
            };
            (self.expedited_stop_event(at, regs), regs)
        } else {
            (self.stop_event(at), None)
        };
        stop.reason = reason;
        self.stop_history.record(stop.clone());
        self.events
            .publish_with_registers(EventKind::Stopped(stop), registers);
        at
    }

    /// Record and publish a resume the engine itself caused.
    /// The same, for a resume.
    pub(super) fn note_resumed(&mut self) -> u64 {
        self.note_hart_resumed(self.hart)
    }

    fn note_hart_resumed(&mut self, hart: u32) -> u64 {
        self.stop_history.invalidate(hart);
        self.last_halted.insert(hart, false);
        let at = self.started.elapsed().as_nanos() as u64;
        self.events.publish(EventKind::Resumed { hart, at });
        at
    }

    fn expedited_poll(&self) -> bool {
        self.mode == SessionMode::Riscv
            && (self.core_session.dm_wait_capable()
                || self
                    .core_session
                    .interface_info()
                    .is_some_and(|info| matches!(info.transport, 5 | 6)))
            && self.last_halted.values().any(|&halted| !halted)
            && self.events.wants_stop_registers()
    }

    fn poll_stop_state(&mut self) {
        self.last_poll = Instant::now();
        if self.mode != SessionMode::Riscv || self.core_session.interface_info().is_none() {
            return;
        }
        let selected = self.hart;
        let expedited = self.expedited_poll();
        // Visit peers first and leave the DM on the command hart. A SELECT_HART
        // reply already carries status, so never re-poll a running peer.
        let order: Vec<u32> = self
            .harts
            .iter()
            .copied()
            .filter(|hart| *hart != selected)
            .chain(std::iter::once(selected))
            .collect();
        for hart in order {
            let keep_going = if expedited && self.last_halted.get(&hart) == Some(&false) {
                self.poll_debug_hart(hart).unwrap_or_else(|error| {
                    tracing::debug!(%error, hart, "stop observation deferred");
                    true
                })
            } else {
                self.observe_hart(hart)
            };
            if !keep_going {
                return;
            }
        }
        self.last_poll = Instant::now();
    }

    fn poll_debug_hart(&mut self, hart: u32) -> Result<bool, SessionError> {
        if !self.core_session.supports_dm_wait(hart) {
            let state = self.core_session.hart_state(hart)?;
            if !state.halted || state.have_reset || !self.core_session.supports_dm_wait(hart) {
                return self.accept_hart_observation(hart, state, StopEvidence::Full);
            }
        }
        // No stack or memory reads in the GDB event path. Each poll is
        // bounded so a slow TCK cannot monopolize the control connection.
        let (state, observation) = self.core_session.wait_dm_stop(hart, &[], 0, 1)?;
        if state.have_reset {
            return self.try_observe_hart(hart);
        }
        self.accept_dm_observation(hart, state, &observation, true)
    }

    fn accept_dm_observation(
        &mut self,
        hart: u32,
        state: HartState,
        observation: &probex_proto::DmObservation,
        attributed: bool,
    ) -> Result<bool, SessionError> {
        if observation.capture_status != 0 {
            tracing::warn!(
                hart,
                status = observation.capture_status,
                "stop capture failed"
            );
        }
        let evidence = if attributed {
            StopEvidence::Expedited(observation.capture.as_ref().map(|dm| dm.regs))
        } else {
            StopEvidence::Basic(observation.capture.as_ref().map(|dm| StopRegisters {
                dpc: u64::from(dm.regs[0]),
                dcsr_cause: dm.cause,
            }))
        };
        self.accept_hart_observation(hart, state, evidence)
    }

    /// Look at one hart. `false` means a target reset was recovered and the
    /// rest of this poll should stop, which is what a single-hart poll did.
    fn observe_hart(&mut self, hart: u32) -> bool {
        // Ordinary polling retries failures without inventing a transition.
        self.try_observe_hart(hart).unwrap_or(true)
    }

    fn try_observe_hart(&mut self, hart: u32) -> Result<bool, SessionError> {
        let state = self
            .core_session
            .hart_state(hart)
            .map_err(SessionError::from)?;
        self.accept_hart_observation(hart, state, StopEvidence::Full)
    }

    fn wait_dm_stop(
        &mut self,
        hart: u32,
        ranges: &[(u32, u32)],
        depth: u8,
        deadline: Instant,
        follow: Option<&probex_proto::DmFollow>,
    ) -> Result<
        (
            probex_proto::StopSnapshot,
            Option<Box<probex_proto::DmObservation>>,
        ),
        SessionError,
    > {
        if hart != self.hart {
            return Err(
                ProberError::Protocol("selected hart changed during DM wait".into()).into(),
            );
        }
        if Instant::now() >= deadline || self.last_halted.get(&hart) == Some(&true) {
            return Ok((self.stop_snapshot()?, None));
        }
        if self.mode != SessionMode::Riscv || !self.core_session.supports_dm_wait(hart) {
            return Ok((self.observe_stop_now(deadline)?, None));
        }
        // One status check per scheduling quantum, even at the slowest wire clock.
        let (state, observation) = match self
            .core_session
            .wait_dm_stop_with_plan(hart, ranges, depth, 1, follow)
        {
            Ok(v) => v,
            Err(ProberError::FirmwareError {
                status: FirmwareStatus::Busy,
                ..
            }) => return Ok((self.stop_snapshot()?, None)),
            Err(e) => return Err(e.into()),
        };
        if state.have_reset {
            let state = self.core_session.hart_state(hart)?;
            self.accept_hart_observation(hart, state, StopEvidence::Basic(None))?;
            return Ok((self.stop_snapshot()?, None));
        }
        let shared = self.harts.len() > 1 || self.events.has_multiple_subscribers();
        self.accept_dm_observation(hart, state, &observation, shared)?;
        // Active waits must not postpone observation of the other harts.
        if self.harts.len() == 1 {
            self.last_poll = Instant::now();
        }
        Ok((self.stop_snapshot()?, Some(Box::new(observation))))
    }

    fn observe_stop_now(
        &mut self,
        deadline: Instant,
    ) -> Result<probex_proto::StopSnapshot, SessionError> {
        if Instant::now() >= deadline || self.mode != SessionMode::Riscv {
            return self.stop_snapshot();
        }
        let hart = self.hart;
        // A second subscriber may consume the original attributed stop event
        // directly (for example GDB). Preserve that event for shared sessions.
        let basic = self.harts.len() == 1 && !self.events.has_multiple_subscribers();
        let probe = (|| {
            if let Some(width) = self
                .core_session
                .cached_hart_xlen_bytes(hart)
                .filter(|_| basic)
            {
                let request = WaitHartStopRequest {
                    xlen_bytes: width,
                    poll_limit: 1,
                    trigger_count: 0,
                };
                if let Some(stop) = self.core_session.wait_hart_stop(hart, request)? {
                    if !(stop.hart.have_reset && self.core_session.reset_flag_is_oneshot()) {
                        return Ok((stop.hart, stop.registers));
                    }
                    // WAIT only peeks. Consume the reset edge in the usual path.
                }
            }
            Ok((self.core_session.hart_state(hart)?, None))
        })();
        match probe {
            Ok((state, registers)) => {
                if basic && state.halted && !state.have_reset {
                    let registers = registers.or_else(|| {
                        let width = self.core_session.target_xlen().ok()? / 8;
                        let values = self
                            .core_session
                            .read_registers_batch_sized(&[(0x7b1, width), (0x7b0, width)])
                            .ok()?;
                        Some(StopRegisters {
                            dpc: *values.first()?,
                            dcsr_cause: ((values.get(1)? >> 6) & 7) as u8,
                        })
                    });
                    self.accept_hart_observation(hart, state, StopEvidence::Basic(registers))?;
                } else {
                    self.accept_hart_observation(
                        hart,
                        state,
                        if basic {
                            StopEvidence::Basic(registers)
                        } else {
                            StopEvidence::Full
                        },
                    )?;
                }
            }
            // A running sampler can refuse this command before it touches DMI.
            Err(ProberError::FirmwareError {
                status: FirmwareStatus::Busy,
                ..
            }) => {}
            Err(error) => return Err(error.into()),
        }
        if self.harts.len() == 1 {
            self.last_poll = Instant::now();
        }
        self.stop_snapshot()
    }

    fn accept_hart_observation(
        &mut self,
        hart: u32,
        state: HartState,
        evidence: StopEvidence,
    ) -> Result<bool, SessionError> {
        if state.unavailable || state.nonexistent || state.halted == state.running {
            return Err(SessionError::from(probex_core::ProberError::Protocol(
                format!("hart {hart} is unavailable or did not confirm exactly one halted/running state"),
            )));
        }
        /*
         * **A reset the tool did not ask for, and it is checked before the
         * halted transition because it explains one.**
         *
         * `GDBSERVER-DESIGN.md` §15 G18. Measured on this fixture: after a
         * watchdog self-reset the debug module survives and the hart comes back
         * *running*, from the reset vector - so this poll sees running →
         * running, no transition, and until now published nothing at all. The
         * user's `continue` was never answered and the log said only that
         * nothing had happened for a while.
         *
         * **The capability check is not decoration.** `dmstatus.anyhavereset` is
         * sticky, and firmware that predates `CAP_RESET_FLAG_IS_ONESHOT` never
         * clears it: it reads 1 from the first poll after attach and stays 1.
         * Acting on that would halt a running target ten times a second and
         * report a reset each time, which is a worse tool than one that stays
         * quiet. So the edges and the smears have to be told apart, and the only
         * thing that can tell them apart is what the probe says it does.
         */
        if state.have_reset && self.core_session.reset_flag_is_oneshot() {
            let selected = self.hart;
            self.hart = hart;
            self.recover_from_target_reset();
            self.hart = selected;
            if selected != hart {
                // The recovery halted `hart`. Put the debug module back on the
                // hart this session's commands address.
                let _ = self.core_session.hart_state(selected);
            }
            return Ok(false);
        }

        let halted = state.halted;
        match self.last_halted.get(&hart).copied() {
            None => {
                self.last_halted.insert(hart, halted);
                return Ok(true);
            }
            Some(previous) if previous == halted => return Ok(true),
            Some(_) => {}
        }
        self.last_halted.insert(hart, halted);

        // All-stop. The hart that just halted is the one GDB will be told
        // about. Any other declared hart that is still running would keep
        // executing under that reply, so it is halted before the event is
        // published and is not given an event of its own.
        if halted {
            self.halt_other_harts(hart);
        }

        let selected = self.hart;
        self.hart = hart;
        let at = self.started.elapsed().as_nanos() as u64;
        let mut expedited = None;
        let event = if halted {
            let stop = match evidence {
                StopEvidence::Full => self.stop_event(at),
                StopEvidence::Basic(registers) => self.basic_stop_event(at, registers),
                StopEvidence::Expedited(regs) => {
                    expedited = regs;
                    self.expedited_stop_event(at, regs)
                }
            };
            self.stop_history.record(stop.clone());
            EventKind::Stopped(stop)
        } else {
            self.stop_history.invalidate(hart);
            EventKind::Resumed {
                hart: self.hart,
                at,
            }
        };
        self.hart = selected;
        // An event nobody subscribed to is not an error.
        self.events.publish_with_registers(event, expedited);
        Ok(true)
    }

    /// The target restarted itself: put the session back and report it.
    ///
    /// **§15 G18's first two clauses**: GDB gets a stop reply within §6.5's bound
    /// (`event_poll_interval + sample_period`, which this poll's own cadence
    /// meets), and the log carries a typed reason rather than "the connection
    /// closed". The third - breakpoints set before the reset are still valid - is
    /// §7.2's, and §7.2 says the daemon is where it happens.
    ///
    /// **Why halting is not an implicit pause.** §8 forbids the daemon stopping a
    /// target nobody asked it to stop, and this is not that: GDB asked for a
    /// `continue` and is owed the stop reply that ends it, and a debugger's model
    /// after a stop is a hart that is not running - it reads registers and sets
    /// breakpoints next. Reporting a stop while the hart runs would be a claim
    /// the very next command contradicts.
    fn recover_from_target_reset(&mut self) {
        self.stop_history.clear();
        let halted = self.core_session.halt(self.hart).is_ok();
        // The reset was seen on this hart. All-stop still owes the others a
        // halt before GDB is told the target stopped.
        self.halt_other_harts(self.hart);

        // §7.2: the table survives, and it goes back onto the target. A point
        // that cannot be put back is dropped rather than left looking armed.
        let failed = self.core_session.rearm_breakpoints().unwrap_or_default();

        let at = self.note_stopped(StopReason::TargetReset);
        if !halted {
            // The legacy reset notification still informs subscribers, but
            // failed halt confirmation cannot supply a deduplication token.
            self.stop_history.invalidate(self.hart);
        }

        tracing::warn!(
            "session {}: the target reset itself (TargetReset); halted={}, stamp={}, \
             breakpoints put back={}, not put back={}",
            self.session_id.0,
            halted,
            at,
            self.core_session.list_breakpoints().len(),
            failed.len()
        );
        if !failed.is_empty() {
            tracing::warn!(
                "session {}: breakpoints could not be rearmed; uncertain software patches remain owned \
                 and block execution until repaired or cleared: {:08x?}",
                self.session_id.0,
                failed
            );
        }
    }

    /// Halt every declared hart except `stopped`, and leave the debug module
    /// on `stopped` so the stop's register read describes that hart.
    ///
    /// A hart already recorded halted is left alone. One hart in the set makes
    /// this a no-op, which is what a single-hart halt and step already did.
    fn halt_other_harts(&mut self, stopped: u32) {
        if self.independent_harts || self.harts.len() < 2 {
            return;
        }
        let others: Vec<u32> = self
            .harts
            .iter()
            .copied()
            .filter(|hart| *hart != stopped)
            .collect();
        for hart in others {
            if self.last_halted.get(&hart) == Some(&true) {
                continue;
            }
            if self.core_session.halt(hart).is_ok() {
                self.last_halted.insert(hart, true);
            }
        }
        let _ = self.core_session.hart_state(stopped);
    }

    /// Build the `Stopped` record from what the target is willing to say.
    fn stop_event(&mut self, at: u64) -> StopEvent {
        // One request for all three: they describe the same moment, and the
        // engine is on the hot path between commands.
        let values = self
            .core_session
            .use_hart(self.hart)
            .and_then(|_| self.core_session.read_registers_batch(&POLL_REGS))
            .ok()
            .unwrap_or_default();

        let dcsr = values.first().copied();
        let dpc = values.get(1).copied();
        let cycle = values.get(2).copied().map(u64::from);

        // `dpc` is the pc while the hart is halted. Zero is not a pc: the
        // contract says so, and it is also what an unreadable register answers.
        let pc = dpc.filter(|value| *value != 0).map(u64::from);

        let reason = stop_reason(dcsr);
        let attribution = self.attribution_for(reason, pc);

        StopEvent {
            hart: self.hart,
            reason,
            pc,
            attribution,
            at,
            cycle,
        }
    }

    fn expedited_stop_event(&mut self, at: u64, regs: Option<[u32; 8]>) -> StopEvent {
        let mut event = self.basic_stop_event(
            at,
            regs.map(|values| StopRegisters {
                dpc: u64::from(values[0]),
                dcsr_cause: ((values[6] >> 6) & 7) as u8,
            }),
        );
        event.attribution = self.attribution_for(event.reason, event.pc);
        event
    }

    /// A prompt stop report avoids a trigger-table scan. Waiting never needs
    /// an attributed slot to publish a confirmed halted transition.
    fn basic_stop_event(&mut self, at: u64, registers: Option<StopRegisters>) -> StopEvent {
        StopEvent {
            hart: self.hart,
            reason: stop_reason(registers.map(|r| u32::from(r.dcsr_cause) << 6)),
            pc: registers.map(|r| r.dpc).filter(|&pc| pc != 0),
            attribution: Attribution::Unavailable,
            at,
            cycle: None,
        }
    }

    fn read_stop_trigger_candidates(
        &mut self,
        stop_id: u64,
        mask: Option<u32>,
    ) -> Result<probex_core::TriggerCandidateReport, SessionError> {
        let stale =
            || ProberError::Protocol("stop ID is no longer current for the selected hart".into());
        let expected = self
            .stop_snapshot()?
            .stop
            .filter(|stop| stop.id == stop_id)
            .ok_or_else(stale)?;
        if !self.core_session.interface_info().is_some_and(|info| {
            info.capability_mask() & probex_core::CAP_RV32_TRIGGER_EVIDENCE != 0
        }) {
            return Err(ProberError::NotImplemented {
                operation: "RV32 candidate trigger evidence".into(),
            }
            .into());
        }
        if expected.event.reason != StopReason::TriggerHit {
            return Err(ProberError::InvalidArgument {
                reason: "trigger evidence requires a trigger stop".into(),
            }
            .into());
        }
        let hart = self.hart;
        let mask = mask.unwrap_or_else(|| self.core_session.owned_trigger_candidate_mask(hart));
        if !(1..=4).contains(&mask.count_ones()) {
            return Err(ProberError::InvalidArgument {
                reason: "select a mask of 1 to 4 candidate trigger slots".into(),
            }
            .into());
        }
        let width = self.core_session.cached_hart_xlen_bytes(hart).unwrap_or(4);
        if width != 4 {
            return Err(ProberError::NotImplemented {
                operation: "candidate trigger evidence on RV64".into(),
            }
            .into());
        }
        let fresh = self.core_session.wait_hart_stop(
            hart,
            WaitHartStopRequest {
                xlen_bytes: width,
                poll_limit: 1,
                trigger_count: 0,
            },
        );
        let fresh = match fresh {
            Ok(Some(stop)) => stop,
            Err(
                error @ ProberError::FirmwareError {
                    status: FirmwareStatus::Busy,
                    ..
                },
            ) => return Err(error.into()),
            otherwise => {
                self.stop_history.invalidate(hart);
                return Err(otherwise.err().unwrap_or_else(stale).into());
            }
        };
        if !fresh
            .registers
            .is_some_and(|r| expected.event.pc == Some(r.dpc) && r.dcsr_cause == 2)
            || (fresh.hart.have_reset && self.core_session.reset_flag_is_oneshot())
        {
            self.stop_history.invalidate(hart);
            return Err(stale().into());
        }
        if self.core_session.target_xlen()? != 32 {
            return Err(ProberError::NotImplemented {
                operation: "candidate trigger evidence on RV64".into(),
            }
            .into());
        }
        let result = self.core_session.read_rv32_trigger_candidates(hart, mask);
        match result {
            Ok(Some(report)) => {
                if report.cleanup != FirmwareStatus::Ok || report.hart_flags & 0x2f != 1 {
                    self.stop_history.invalidate(hart);
                }
                Ok(report)
            }
            Ok(None) => Err(ProberError::NotImplemented {
                operation: "RV32 candidate trigger evidence".into(),
            }
            .into()),
            Err(
                error @ ProberError::FirmwareError {
                    status: FirmwareStatus::Busy,
                    ..
                },
            ) => Err(error.into()),
            Err(error) => {
                self.stop_history.invalidate(hart);
                Err(error.into())
            }
        }
    }

    fn step_past_owned(
        &mut self,
        stop_id: u64,
    ) -> Result<probex_proto::NativeStepOutcome, SessionError> {
        use probex_proto::NativeStepProgress;
        if self.harts.len() != 1 || self.events.has_multiple_subscribers() {
            return Err(ProberError::NotImplemented {
                operation: "native step-past in shared or multi-hart sessions".into(),
            }
            .into());
        }
        let hart = self.hart;
        let snapshot = self.stop_snapshot()?;
        let expected = snapshot
            .stop
            .filter(|stop| stop.id == stop_id && stop.event.reason == StopReason::TriggerHit)
            .and_then(|stop| stop.event.pc.and_then(|pc| u32::try_from(pc).ok()))
            .ok_or_else(|| {
                ProberError::Protocol(
                    "step-past requires the current trigger stop ID and RV32 PC".into(),
                )
            })?;
        let receipt = match self.core_session.step_past_rv32_owned_exec(hart, expected) {
            Ok(receipt) => receipt,
            Err(
                error @ (ProberError::NotImplemented { .. }
                | ProberError::InvalidArgument { .. }
                | ProberError::FirmwareError {
                    status: FirmwareStatus::Busy,
                    ..
                }),
            ) => return Err(error.into()),
            Err(error) => {
                self.stop_history.invalidate(hart);
                return Err(error.into());
            }
        };
        if receipt.progress != NativeStepProgress::NotIssued
            || receipt.primary != FirmwareStatus::Ok
            || receipt.cleanup != FirmwareStatus::Ok
        {
            self.stop_history.invalidate(hart);
        }
        if receipt.hart_flags & 0x2f == 1 {
            self.last_halted.insert(hart, true);
            if receipt.progress == NativeStepProgress::NewStopConfirmed
                && receipt.cleanup == FirmwareStatus::Ok
            {
                if let Some(regs) = receipt.registers {
                    let at = self.started.elapsed().as_nanos() as u64;
                    let stop = self.basic_stop_event(at, Some(regs));
                    self.stop_history.record(stop.clone());
                    self.events.publish(EventKind::Stopped(stop));
                }
            }
        } else {
            self.last_halted.remove(&hart);
        }
        Ok(probex_proto::NativeStepOutcome {
            primary: receipt.primary,
            cleanup: receipt.cleanup,
            progress: receipt.progress,
            snapshot: self.stop_snapshot()?,
        })
    }
}

#[cfg(test)]
mod tests;

/// **The engine's handlers, against a probe that only answers what it is given.**
///
/// `SessionEngine` normally owns a USB session. These tests hand it a transport
/// whose replies are queued, so halt, step, a memory round trip and detach run
/// the same functions a real session thread would, without a probe.
#[cfg(test)]
mod scripted;
