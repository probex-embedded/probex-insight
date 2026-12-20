// Session engine regression tests.
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use probex_core::{Session, TransportError, TunnelTransport};
use probex_proto::{Attribution, EventKind, SessionId, StopReason, TargetState};

use super::SessionEngine;
use crate::events::{EventHub, EventStream};

struct Scripted {
    replies: VecDeque<Vec<u8>>,
    sent: Option<std::sync::mpsc::Sender<Vec<u8>>>,
    stream_replies: VecDeque<Vec<Vec<u8>>>,
}

impl Scripted {
    fn new(replies: Vec<Vec<u8>>) -> Self {
        Self {
            replies: replies.into(),
            sent: None,
            stream_replies: VecDeque::new(),
        }
    }

    fn recording(replies: Vec<Vec<u8>>) -> (Self, std::sync::mpsc::Receiver<Vec<u8>>) {
        let (sent, received) = std::sync::mpsc::channel();
        (
            Self {
                replies: replies.into(),
                sent: Some(sent),
                stream_replies: VecDeque::new(),
            },
            received,
        )
    }
}

impl TunnelTransport for Scripted {
    fn exchange(&mut self, _tunnel: u8, payload: &[u8]) -> Result<Vec<u8>, TransportError> {
        if let Some(sent) = &self.sent {
            let _ = sent.send(payload.to_vec());
        }
        let mut reply = self.replies.pop_front().ok_or_else(|| {
            TransportError::Protocol("the scripted probe has no reply left".into())
        })?;
        // SELECT_HART returns the selected ID, including on a switch away from 0.
        if payload.len() == 5 && payload[0] == 6 && reply.len() == 11 && reply[0] == 6 {
            reply[2..6].copy_from_slice(&payload[1..5]);
        }
        Ok(reply)
    }

    fn exchange_stream(
        &mut self,
        tunnel: u8,
        payload: &[u8],
    ) -> Result<Vec<Vec<u8>>, TransportError> {
        self.exchange(tunnel, payload).map(|frame| vec![frame])
    }

    fn exchange_stream_into(
        &mut self,
        tunnel: u8,
        payload: &[u8],
        on_frame: &mut dyn FnMut(Vec<u8>),
    ) -> Result<(), TransportError> {
        if let Some(replies) = self.stream_replies.pop_front() {
            if let Some(sent) = &self.sent {
                let _ = sent.send(payload.to_vec());
            }
            for reply in replies {
                on_frame(reply);
            }
        } else {
            for reply in self.exchange_stream(tunnel, payload)? {
                on_frame(reply);
            }
        }
        Ok(())
    }

    fn exchange_deferred_response_with_status(
        &mut self,
        _tunnel: u8,
        _payloads: &[Vec<u8>],
    ) -> Result<(Vec<u8>, u8), TransportError> {
        Err(TransportError::Protocol(
            "the scripted probe does not stream".into(),
        ))
    }

    fn max_payload(&self) -> usize {
        8192
    }

    fn set_max_payload(&mut self, _maximum: usize) {}

    fn set_session_nonce(&mut self, _nonce: u32) {}
}

fn hello() -> Vec<u8> {
    let mut response = vec![0x01, 0x00, 1, 25, 0];
    response.extend_from_slice(&8192u16.to_le_bytes());
    response.extend_from_slice(&0xDEAD_BEEFu32.to_le_bytes());
    response
}

fn configure() -> Vec<u8> {
    let mut response = vec![0x21, 0x00, 1, 0, 0, 0];
    response.extend_from_slice(&0u32.to_le_bytes());
    response.extend_from_slice(&10_000_000u32.to_le_bytes());
    response
}

fn interface_info() -> Vec<u8> {
    let mut response = vec![0x01, 0x00, 1, 25, 0];
    response.extend_from_slice(&[0u8; 4]); // generation
    response.extend_from_slice(&[0u8; 4]); // capabilities
    response.extend_from_slice(&[0u8; 4]); // idcode
    response.extend_from_slice(&[0u8; 4]); // dtmcs
    response.extend_from_slice(&[0u8; 4]);
    response.extend_from_slice(&[0, 0]);
    response.extend_from_slice(&[0u8; 12]); // three extension words
    assert_eq!(response.len(), 39);
    response
}

fn dm_info() -> Vec<u8> {
    let mut response = vec![0x05, 0x00, 2, 10];
    response.extend_from_slice(&0u32.to_le_bytes());
    response.extend_from_slice(&0x0000_0102u32.to_le_bytes());
    response.extend_from_slice(&0x0800_0003u32.to_le_bytes());
    response.extend_from_slice(&0x2000_000fu32.to_le_bytes());
    response.extend_from_slice(&0x0000_0017u32.to_le_bytes());
    response.extend_from_slice(&[3, 8, 32, 0x0F, 0, 0]);
    assert_eq!(response.len(), 30);
    response
}

/// A `READ_REGISTERS_BATCH` of the three registers a stop records.
///
/// Halt and step publish a stop, and that read happens after the command's
/// own reply. A reply that is not this shape is discarded, which is how a
/// later command would be answered with the wrong frame.
/// One `READ_REGISTERS_BATCH` answer: status, width 4, one `u32`.
fn one_register(value: u32) -> Vec<u8> {
    let mut response = vec![0x1C, 0x00, 1, 0, 0, 4];
    response.extend_from_slice(&value.to_le_bytes());
    response
}

fn registers() -> Vec<u8> {
    let mut response = vec![0x1C, 0x00, 3, 0];
    for _ in 0..3 {
        response.push(0);
        response.push(4);
        response.extend_from_slice(&0u32.to_le_bytes());
    }
    response
}

/// `[opcode, status, hart, dmstatus, flags]`. Bit 0 of flags is halted.
fn hart(opcode: u8, halted: bool) -> Vec<u8> {
    let mut response = vec![opcode, 0x00];
    response.extend_from_slice(&0u32.to_le_bytes());
    response.extend_from_slice(&0x0000_0100u32.to_le_bytes());
    response.push(if halted { 0x01 } else { 0x02 });
    response
}

fn opened(later: Vec<Vec<u8>>) -> Session {
    let mut replies = vec![hello(), configure(), interface_info(), dm_info()];
    replies.extend(later);
    let mut session = Session::new(Box::new(Scripted::new(replies)));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    session
}

fn engine(session: Session) -> (SessionEngine, EventStream) {
    let events = EventHub::default();
    let events_rx = events.subscribe();
    let (_commands, command_rx) = std::sync::mpsc::sync_channel(1);
    let engine = SessionEngine {
        session_id: SessionId(1),
        client_id: "scripted".to_string(),
        mode: super::SessionMode::Riscv,
        core_session: session,
        command_rx,
        rtt: Default::default(),
        hart: 0,
        harts: vec![0],
        independent_harts: false,
        events,
        started: Instant::now(),
        last_poll: Instant::now(),
        last_halted: HashMap::new(),
        stop_history: Default::default(),
        arm_points: Default::default(),
        arm_stops: HashMap::new(),
        in_flight_since: Arc::new(std::sync::atomic::AtomicU64::new(0)),
    };
    (engine, events_rx)
}

#[test]
fn deferred_discovery_releases_pins_without_polling_the_target() {
    let (probe, sent) = Scripted::recording(vec![hello(), configure(), vec![0x23, 0]]);
    let mut session = Session::new(Box::new(probe));
    session.init().unwrap();
    session.configure_transport_pins(1, 10_000_000).unwrap();
    let (mut engine, _) = engine(session);
    engine.handle_detach().unwrap();
    assert_eq!(
        sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(),
        [1, 0x21, 0x23]
    );
}

fn sampling_request() -> probex_core::RegionDumpRequest {
    probex_core::RegionDumpRequest {
        regions: vec![probex_core::SampleRegion {
            address: 0x2000,
            length: 1,
            access_size: 1,
        }],
        period_us: 100,
        sample_count: 3,
        samples_per_frame: 1,
    }
}

fn sampling_frame(value: u8) -> Vec<u8> {
    let mut frame = vec![0; probex_core::REGION_RESPONSE_HEADER];
    frame[0] = 0x2d;
    frame[8..12].copy_from_slice(&24_000_000u32.to_le_bytes());
    frame[12..14].copy_from_slice(&1u16.to_le_bytes());
    frame[14..16].copy_from_slice(&1u16.to_le_bytes());
    frame[18..22].copy_from_slice(&1u32.to_le_bytes());
    frame.extend_from_slice(&1000u64.to_le_bytes());
    frame.push(value);
    frame
}

#[test]
fn a_full_sampling_consumer_drains_the_capture_before_the_next_request() {
    let mut transport = Scripted::new(vec![hello(), configure(), interface_info(), dm_info()]);
    transport.stream_replies.extend([
        vec![sampling_frame(1), sampling_frame(2), sampling_frame(3)],
        vec![sampling_frame(9)],
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, _) = engine(session);
    let (frames, consumer) = std::sync::mpsc::sync_channel(1);
    assert!(matches!(
        engine.handle_stream_sample_regions(&sampling_request(), frames),
        Err(crate::SessionError::ChannelClosed)
    ));
    assert_eq!(consumer.try_recv().unwrap().sets[0].bytes, vec![1]);
    assert!(matches!(
        consumer.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Disconnected)
    ));
    let (frames, consumer) = std::sync::mpsc::sync_channel(1);
    engine
        .handle_stream_sample_regions(&sampling_request(), frames)
        .unwrap();
    assert_eq!(consumer.try_recv().unwrap().sets[0].bytes, vec![9]);
}

fn grant(_engine: &SessionEngine) {}
#[test]
fn reset_commands_obey_cached_recovery_gate_before_probe_io() {
    let (transport, frames) =
        Scripted::recording(vec![hello(), configure(), interface_info(), dm_info()]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let not_a_directory = dir.path().join("not-a-directory");
    std::fs::write(&not_a_directory, b"x").unwrap();
    session
        .set_flash_recovery_store(&not_a_directory, "port")
        .unwrap();
    assert!(
        session
            .execution_isolation_status()
            .durable_flash_recovery_required
    );
    let _ = frames.try_iter().collect::<Vec<_>>();
    let (mut engine, _) = engine(session);
    grant(&engine);
    for halt in [false, true] {
        let request = probex_proto::ResetRequest {
            kind: probex_proto::ResetKind::Ndm,
            halt,
            delay: probex_proto::ResetDelay {
                min_ms: 0,
                default_ms: 50,
                max_ms: 5000,
            },
            writes: vec![],
            gpcr: None,
        };
        assert!(engine
            .handle_reset(&request)
            .unwrap_err()
            .to_string()
            .contains("saved Flash breakpoint transaction requires recovery"));
    }
    assert!(engine
        .handle_reset_session()
        .unwrap_err()
        .to_string()
        .contains("saved Flash breakpoint transaction requires recovery"));
    assert!(
        frames.try_recv().is_err(),
        "recovery-gated resets must not touch the probe"
    );
}

#[test]
fn refused_flash_recovery_does_not_select_or_poll_a_hart() {
    let (transport, frames) =
        Scripted::recording(vec![hello(), configure(), interface_info(), dm_info()]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let _ = frames.try_iter().collect::<Vec<_>>();
    let (mut engine, _) = engine(session);
    grant(&engine);
    assert!(engine
        .handle_restore_flash_breakpoints("not-a-revision", false)
        .is_err());
    assert!(
        frames.try_recv().is_err(),
        "a refusal must not select or poll the target"
    );
}

#[test]
fn program_buffer_read_does_not_halt_a_running_target() {
    use probex_proto::MemoryReadMethod;
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x07, false),
        hart(0x07, false),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut running, _) = engine(session);
    grant(&running);
    assert!(running
        .handle_read_memory_via(0x1000, 4, MemoryReadMethod::ProgramBuffer)
        .unwrap_err()
        .to_string()
        .contains("halted hart"));
    assert!(running
        .handle_write_memory_via(0x1000, vec![0; 4], MemoryReadMethod::Sba)
        .unwrap_err()
        .to_string()
        .contains("halted hart"));
    assert!(!frames
        .try_iter()
        .any(|frame| matches!(frame[0], 0x08 | 0x09 | 0x1e | 0x1f | 0x12 | 0x27 | 0x28)));
}

#[test]
fn explicit_program_buffer_uses_words_only_for_aligned_ranges() {
    use probex_proto::MemoryReadMethod::ProgramBuffer;

    for (addr, length, advertised, width) in [
        (0x1000, 16, true, 4),
        (0x1001, 16, true, 1),
        (0x1000, 15, true, 1),
        (0x1000, 16, false, 1),
    ] {
        let data = vec![0x5a; length];
        let mut info = interface_info();
        let caps = (1u32 << 19) | probex_core::CAP_PROGBUF_MEMORY;
        info[9..13].copy_from_slice(&caps.to_le_bytes());
        if advertised {
            let word = (probex_core::CAP_PROGBUF_WORD_ACCESS >> 32) as u32;
            info[27..31].copy_from_slice(&word.to_le_bytes());
        }
        let read_reply = [vec![0x1e, 0], data.clone()].concat();
        let (transport, frames) = Scripted::recording(vec![
            hello(),
            configure(),
            info,
            dm_info(),
            hart(0x07, true),
            read_reply,
            hart(0x07, true),
            vec![0x1f, 0],
        ]);
        let mut core = Session::new(Box::new(transport));
        core.init().unwrap();
        core.configure_transport(1, 10_000_000).unwrap();
        let (mut engine, _) = engine(core);
        grant(&engine);
        assert_eq!(
            engine
                .handle_read_memory_via(addr, length as u32, ProgramBuffer)
                .unwrap(),
            data
        );
        engine
            .handle_write_memory_via(addr, data, ProgramBuffer)
            .unwrap();

        let accesses: Vec<_> = frames
            .try_iter()
            .filter(|frame| matches!(frame[0], 0x1e | 0x1f))
            .collect();
        let count = (length / usize::from(width)) as u8;
        assert_eq!(accesses.len(), 2);
        assert_eq!(&accesses[0][..4], &[0x1e, width, count, 0]);
        assert_eq!(&accesses[1][..4], &[0x1f, width, count, 0]);
    }
}

#[test]
fn exact_memory_never_polls_or_selects() {
    let mut caps = interface_info();
    caps[3] = 30;
    caps[28] = 8; // extension word 1, bit 11
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        caps,
        dm_info(),
        vec![0x27, 0, 0, 0, 1, 0, 0, 0, 1, 2, 3, 4],
        vec![0x28, 8, 8, 1, 0, 0, 3, 0],
    ]);
    let mut core = Session::new(Box::new(transport));
    core.init().unwrap();
    core.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, _) = engine(core);
    grant(&engine);
    let _ = frames.try_iter().collect::<Vec<_>>();
    assert_eq!(
        engine.handle_read_memory_exact(0x1000, 4, 4).unwrap().data,
        [1, 2, 3, 4]
    );
    assert!(matches!(
        engine.handle_write_memory_exact(0x1000, 4, &[1; 4]),
        Err(crate::SessionError::Core(
            probex_core::ProberError::ExactMemoryFailed { .. }
        ))
    ));
    let frames: Vec<_> = frames.try_iter().collect();
    assert_eq!(frames.len(), 2);
    assert_eq!(&frames[0][..2], &[0x27, 0x84]);
    assert_eq!(&frames[1][..2], &[0x28, 0x84]);
}

#[test]
fn exact_memory_missing_capability_has_no_target_io_at_daemon_boundary() {
    let (transport, frames) =
        Scripted::recording(vec![hello(), configure(), interface_info(), dm_info()]);
    let mut core = Session::new(Box::new(transport));
    core.init().unwrap();
    core.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, _) = engine(core);
    grant(&engine);
    let _ = frames.try_iter().collect::<Vec<_>>();
    assert!(engine.handle_read_memory_exact(0x1000, 4, 4).is_err());
    assert!(engine
        .handle_write_memory_exact(0x1000, 4, &[1; 4])
        .is_err());
    assert!(frames.try_recv().is_err());
}

fn seed_guarded_stop(engine: &mut SessionEngine) -> u64 {
    engine.last_halted.insert(0, true);
    engine.stop_history.record(probex_proto::StopEvent {
        hart: 0,
        reason: StopReason::TriggerHit,
        pc: Some(0x1000),
        attribution: Attribution::Unavailable,
        at: 7,
        cycle: None,
    });
    engine.stop_snapshot().unwrap().stop.unwrap().id
}

#[test]
fn dispatch_invalidation_distinguishes_explicit_writes_reads_and_guarded_resume() {
    let (respond_to, _) = std::sync::mpsc::sync_channel(1);
    assert!(!super::EngineCommand::ConfigureSemihosting {
        enabled: true,
        hook: None,
        respond_to
    }
    .invalidates_stop_context());
    let (respond_to, _) = std::sync::mpsc::sync_channel(1);
    assert!(!super::EngineCommand::GetExecutionIsolation { respond_to }.invalidates_stop_context());
    let (respond_to, _) = std::sync::mpsc::sync_channel(1);
    assert!(super::EngineCommand::WriteMemory {
        addr: 0x2000,
        data: vec![1],
        respond_to
    }
    .invalidates_stop_context());
    let (respond_to, _) = std::sync::mpsc::sync_channel(1);
    assert!(!super::EngineCommand::FlashRead {
        addr: 0x8000_0000,
        len: 4,
        respond_to
    }
    .invalidates_stop_context());
    let (respond_to, _) = std::sync::mpsc::sync_channel(1);
    assert!(!super::EngineCommand::ResumeIfStop {
        hart: 0,
        stop_id: 1,
        respond_to
    }
    .invalidates_stop_context());
}

#[test]
fn only_verified_observational_csr_batches_retain_stop_context() {
    use probex_core::CsrOperation;
    for (ops, invalidates) in [
        (
            vec![CsrOperation::Read(0x300), CsrOperation::Read(0x343)],
            false,
        ),
        (
            vec![CsrOperation::Read(0x341), CsrOperation::Write(0x300, 0)],
            true,
        ),
        (vec![CsrOperation::Read(0x7c0)], true),
    ] {
        let (respond_to, _) = std::sync::mpsc::sync_channel(1);
        assert_eq!(
            super::EngineCommand::CsrBatch { ops, respond_to }.invalidates_stop_context(),
            invalidates
        );
    }
}

#[test]
fn guarded_step_refreshes_then_consumes_the_stop_once() {
    let (mut engine, _events) = engine(opened(vec![
        hart(0x06, true),
        hart(0x0a, true),
        registers(),
    ]));
    let id = seed_guarded_stop(&mut engine);
    assert!(engine.handle_step_if_stop(0, id, 1).unwrap().is_some());
    assert_eq!(engine.handle_step_if_stop(0, id, 1).unwrap(), None);
    let (mut running, _) = self::engine(opened(vec![hart(0x06, false)]));
    let id = seed_guarded_stop(&mut running);
    assert_eq!(running.handle_step_if_stop(0, id, 1).unwrap(), None);
}

#[test]
fn guarded_resume_checks_lease_hart_id_and_rejects_duplicate_without_another_resume() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        hart(0x07, true),
        hart(0x09, false),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    let id = seed_guarded_stop(&mut engine);
    assert_eq!(engine.handle_step_if_stop(1, id, 1).unwrap(), None);
    assert_eq!(engine.handle_step_if_stop(0, id + 1, 1).unwrap(), None);
    assert_eq!(engine.handle_resume_if_stop(1, id).unwrap(), None);
    assert_eq!(engine.handle_resume_if_stop(0, id + 1).unwrap(), None);
    assert!(engine.handle_resume_if_stop(0, id).unwrap().is_some());
    assert_eq!(engine.handle_resume_if_stop(0, id).unwrap(), None);
    let sent: Vec<_> = frames.try_iter().collect();
    assert_eq!(
        sent.len(),
        7,
        "only handshake, two fresh observations and one Resume: {sent:?}"
    );
    assert_eq!(sent.iter().filter(|frame| frame[0] == 0x09).count(), 1);
    assert!(matches!(
        events.try_recv().unwrap(),
        EventKind::Resumed { .. }
    ));
    assert!(events.try_recv().is_err());
}

#[test]
fn guarded_resume_rejects_an_older_stop_even_at_identical_pc_and_time() {
    let (mut engine, _events) = engine(opened(vec![]));
    grant(&engine);
    let old = seed_guarded_stop(&mut engine);
    let new = seed_guarded_stop(&mut engine);
    assert!(new > old);
    assert_eq!(engine.handle_resume_if_stop(0, old).unwrap(), None);
    assert_eq!(engine.stop_snapshot().unwrap().stop.unwrap().id, new);
}

#[test]
fn guarded_resume_requires_a_successful_fresh_halted_observation() {
    let mut both = hart(0x06, true);
    *both.last_mut().unwrap() = 3;
    let mut neither = hart(0x06, true);
    *neither.last_mut().unwrap() = 0;
    for (replies, failed_read) in [
        (vec![], true),
        (vec![hart(0x06, false)], false),
        (vec![both], true),
        (vec![neither], true),
    ] {
        let (mut engine, _events) = engine(opened(replies));
        grant(&engine);
        let id = seed_guarded_stop(&mut engine);
        let answer = engine.handle_resume_if_stop(0, id);
        if failed_read {
            assert!(answer.is_err());
        } else {
            assert_eq!(answer.unwrap(), None);
            assert!(engine.stop_snapshot().unwrap().stop.is_none());
        }
    }
}

#[test]
fn stop_snapshot_reads_are_stable_nonintrusive_and_do_not_invent_a_baseline_stop() {
    let (transport, frames) =
        Scripted::recording(vec![hello(), configure(), interface_info(), dm_info()]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    engine.last_halted.insert(0, true);
    assert_eq!(engine.stop_snapshot().unwrap().stop, None);
    let event = probex_proto::StopEvent {
        hart: 0,
        reason: StopReason::TriggerHit,
        pc: Some(0x1000),
        attribution: Attribution::Unavailable,
        at: 8,
        cycle: None,
    };
    engine.stop_history.record(event.clone());
    let first = engine.stop_snapshot().unwrap();
    assert_eq!(first.stop.as_ref().unwrap().event, event);
    assert_eq!(engine.stop_snapshot().unwrap(), first);
    engine.note_resumed();
    let running = engine.stop_snapshot().unwrap();
    assert_eq!(running.state, TargetState::Running);
    assert_eq!(running.stop, None);
    assert_eq!(
        frames.try_iter().count(),
        4,
        "snapshot reads must not touch the target"
    );
    assert!(matches!(
        events.try_recv().unwrap(),
        EventKind::Resumed { .. }
    ));
    assert!(
        events.try_recv().is_err(),
        "snapshot reads must not publish events"
    );
}

#[test]
fn successful_breakpoint_edits_preserve_stop_identity_reason_and_attribution() {
    fn trigger(opcode: u8, kind: u8, address: u32) -> Vec<u8> {
        let mut reply = vec![opcode, 0, 0, 0, 4, 2, kind, 1, 0];
        let control = (2u32 << 28) | u32::from(kind) | if kind != 0 { 0x1040 } else { 0 };
        reply.extend_from_slice(&control.to_le_bytes());
        reply.extend_from_slice(&address.to_le_bytes());
        reply.extend_from_slice(&0u32.to_le_bytes());
        reply
    }
    let replies = vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        // Set, including one-time XLEN and trigger inventory reads.
        hart(0x07, true),
        hart(0x08, true),
        one_register(0x40001104),
        hart(0x07, true),
        hart(0x08, true),
        vec![0x18, 0, 1, 0, 4, 0],
        trigger(0x19, 0, 0),
        trigger(0x1a, 4, 0x2000),
        // Disable, enable, and finally clear the temporary trigger.
        hart(0x07, true),
        hart(0x08, true),
        vec![0x1b, 0],
        hart(0x07, true),
        hart(0x08, true),
        trigger(0x19, 0, 0),
        trigger(0x1a, 4, 0x2000),
        hart(0x07, true),
        hart(0x08, true),
        vec![0x1b, 0],
    ];
    let (transport, frames) = Scripted::recording(replies);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    grant(&engine);
    engine.last_halted.insert(0, true);
    engine.stop_history.record(probex_proto::StopEvent {
        hart: 0,
        reason: StopReason::TriggerHit,
        pc: Some(0x1000),
        attribution: Attribution::Inferred {
            point: 0x1000,
            access: None,
        },
        at: 77,
        cycle: Some(99),
    });
    let stopped = engine.stop_snapshot().unwrap();
    engine
        .handle_set_breakpoint(probex_proto::BreakpointKind::Hardware, 0x2000)
        .unwrap();
    assert_eq!(engine.stop_snapshot().unwrap(), stopped);
    engine.handle_set_breakpoint_enabled(0x2000, false).unwrap();
    assert_eq!(engine.stop_snapshot().unwrap(), stopped);
    engine.handle_set_breakpoint_enabled(0x2000, true).unwrap();
    assert_eq!(engine.stop_snapshot().unwrap(), stopped);
    engine.handle_clear_breakpoint(0x2000).unwrap();
    assert_eq!(engine.stop_snapshot().unwrap(), stopped);
    assert!(engine.handle_list_breakpoints().unwrap().is_empty());
    assert!(
        events.try_recv().is_err(),
        "point edits must not invent stop/resume events"
    );
    assert!(
        !frames
            .try_iter()
            .any(|frame| matches!(frame[0], 0x09 | 0x0a)),
        "stopped hart must not execute"
    );
}

#[test]
fn failed_mutations_discard_previous_stop_evidence() {
    for action in ["step", "reset", "set", "clear", "enable"] {
        let (mut engine, _events) = engine(opened(vec![]));
        grant(&engine);
        engine.stop_history.record(probex_proto::StopEvent {
            hart: 0,
            reason: StopReason::TriggerHit,
            pc: Some(0x1000),
            attribution: Attribution::Unavailable,
            at: 1,
            cycle: None,
        });
        let result = match action {
            "step" => engine.handle_step(1).map(|_| ()),
            "reset" => engine.handle_reset_session(),
            "set" => engine
                .handle_set_breakpoint(probex_proto::BreakpointKind::Hardware, 0x1000)
                .map(|_| ()),
            "clear" => engine.handle_clear_breakpoint(0x1000),
            "enable" => engine.handle_set_breakpoint_enabled(0x1000, true),
            _ => unreachable!(),
        };
        assert!(
            result.is_err(),
            "empty scripted transport must refuse {action}"
        );
        assert!(
            engine.stop_history.get(0).is_none(),
            "{action} retained old evidence"
        );
    }
}

/// **Without the lease a halt is refused, and with it the scripted hart
/// stops, steps, and is read.** No trigger was programmed. Detach must
/// release the pins without another halt to enumerate trigger slots.
#[test]
fn scripted_halt_step_and_memory_round_trip() {
    let session = opened(vec![
        hart(0x08, true),
        registers(),
        hart(0x0A, true),
        registers(),
        vec![0x12, 0x00, 0x78, 0x56, 0x34, 0x12],
        vec![0x13, 0x00],
        hart(0x07, true),
        vec![0x09, 0], // Legacy status-only resume must be followed by a state read.
        hart(0x07, false),
        {
            let mut stats = vec![0x06, 0x00];
            stats.extend_from_slice(&10u32.to_le_bytes());
            stats.extend_from_slice(&11u32.to_le_bytes());
            stats.extend_from_slice(&0u32.to_le_bytes());
            stats
        },
        vec![0x08, 0x01],
        vec![0x23, 0x00],
    ]);
    let (mut engine, _events) = engine(session);

    engine.handle_halt().expect("halted");
    let halt_id = engine.stop_snapshot().unwrap().stop.unwrap().id;
    engine.handle_step(1).expect("stepped");
    assert!(engine.stop_snapshot().unwrap().stop.unwrap().id > halt_id);
    assert_eq!(
        engine.handle_get_state().expect("state"),
        TargetState::Halted
    );

    let too_big = engine
        .handle_read_memory(0x2000_0000, 5_000)
        .expect_err("too big");
    assert!(
        matches!(too_big, crate::SessionError::Core(_)),
        "{too_big:?}"
    );
    assert_eq!(
        engine.handle_read_memory(0x2000_0000, 4).expect("read"),
        vec![0x78, 0x56, 0x34, 0x12]
    );
    engine
        .handle_write_memory(0x2000_0000, vec![1, 2, 3, 4])
        .expect("written");
    assert!(engine.handle_list_breakpoints().expect("none").is_empty());
    assert!(engine.handle_clear_breakpoint(0x1000).is_err());

    engine.handle_resume().expect("resumed");
    assert!(engine.stop_snapshot().unwrap().stop.is_none());
    assert_eq!(
        engine.handle_get_state().expect("state"),
        TargetState::Running
    );

    let (frames, usb) = engine.handle_probe_frames().expect("counters");
    assert_eq!(frames.rx, 10);
    assert_eq!(frames.tx, 11);
    assert!(usb.is_none(), "a refused USB diagnostic is not zero");

    engine.handle_detach().expect("detached");
}

/// **A channel past 15 and a scan that finds nothing never walk the default
/// windows.** Those windows are 32 KiB each; a caller that already named a
/// range must not pay for them, and a channel the protocol does not have
/// is refused before any read.
#[test]
fn a_missed_scan_and_a_bad_channel_never_walk_the_default_windows() {
    let mut zeros = vec![0x12, 0x00];
    zeros.extend(std::iter::repeat_n(0u8, 16));
    let session = opened(vec![zeros]);
    let (mut engine, _events) = engine(session);

    assert!(matches!(
        engine.handle_read_rtt(16, None, None).expect_err("channel"),
        crate::SessionError::InvalidRttChannel(16)
    ));
    assert!(matches!(
        engine.handle_write_rtt(20, b"x").expect_err("channel"),
        crate::SessionError::InvalidRttChannel(20)
    ));
    assert!(engine
        .handle_rtt_scan(0x2000_0000, 16)
        .expect("scan")
        .is_none());
    assert!(engine.handle_rtt_channels().expect("channels").is_none());
    assert!(engine.handle_read_rtt(0, None, None).is_err());
    assert!(engine.handle_write_rtt(0, b"hi").is_err());

    grant(&engine);
    assert!(engine
        .handle_set_breakpoint(probex_proto::BreakpointKind::Software, 0x8000_0000,)
        .is_err());
    assert!(engine
        .handle_read_registers_batch(vec!["not-a-register".into()])
        .is_err());
}

/// **A declared second hart can be selected, and a software breakpoint cannot.**
///
/// The set is what attach was told. Selecting a hart outside it is refused,
/// and a patch in shared memory is refused once the set has two harts.
#[test]
fn a_second_hart_is_selectable_and_a_software_breakpoint_is_refused() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    let (mut engine, _events) = engine(session);
    engine.harts = vec![0, 1];

    engine.handle_select_hart(1).expect("hart 1 is declared");
    assert_eq!(engine.hart, 1);
    let sent: Vec<Vec<u8>> = frames.try_iter().collect();
    let ops = &sent[4..];
    assert_eq!(ops.len(), 1, "{ops:?}");
    assert_eq!(ops[0][0], 0x06, "select moves the debug module");
    assert_eq!(&ops[0][1..5], &1u32.to_le_bytes());
    assert!(matches!(
        engine.handle_select_hart(2).expect_err("not declared"),
        crate::SessionError::Core(probex_core::ProberError::InvalidArgument { .. })
    ));
    assert!(matches!(
        engine
            .handle_set_breakpoint(probex_proto::BreakpointKind::Software, 0x2000_0100)
            .expect_err("shared memory"),
        crate::SessionError::Core(probex_core::ProberError::SoftwareBreakpointMultiHart)
    ));
}

#[test]
fn flash_geometry_restores_original_hart_state_on_success_and_failure() {
    for initially_halted in [false, true] {
        for probe_fails in [false, true] {
            let mut replies = vec![
                hello(),
                configure(),
                interface_info(),
                dm_info(),
                hart(0x07, initially_halted),
            ];
            if !initially_halted {
                replies.extend([hart(0x08, true), hart(0x09, false)]);
            }
            replies.push(hart(0x07, initially_halted));
            let (transport, frames) = Scripted::recording(replies);
            let mut session = Session::new(Box::new(transport));
            session.init().unwrap();
            session.configure_transport(1, 10_000_000).unwrap();
            let (mut engine, _) = engine(session);
            let result = engine.probe_flash_preserving_run_state(|_| {
                if probe_fails {
                    return Err(probex_core::ProberError::Protocol(
                        "geometry read failed".into(),
                    ));
                }
                Ok(probex_proto::FlashGeometry {
                    total_size: 0x1000000,
                    page_size: 256,
                    sector_size: 4096,
                    block_size: 65536,
                    jedec_id: None,
                    jedec_continuations: None,
                    sfdp: None,
                    legacy_id: None,
                    uid_read_valid: None,
                })
            });
            if probe_fails {
                assert!(result
                    .unwrap_err()
                    .to_string()
                    .contains("geometry read failed"));
            } else {
                assert_eq!(result.unwrap().sector_size, 4096);
            }
            let state = engine.core_session.hart_state(0).unwrap();
            assert_eq!(state.halted, initially_halted);
            assert_eq!(state.running, !initially_halted);
            let ops: Vec<_> = frames.try_iter().skip(4).map(|frame| frame[0]).collect();
            assert_eq!(
                ops,
                if initially_halted {
                    vec![0x07, 0x07]
                } else {
                    vec![0x07, 0x08, 0x09, 0x07]
                }
            );
        }
    }
}

#[test]
fn independent_xpi_geometry_only_uses_the_command_hart() {
    for controller in ["0xf3040000", "0xf3044000"] {
        let (transport, frames) = Scripted::recording(vec![
            hello(),
            configure(),
            interface_info(),
            dm_info(),
            hart(0x07, true),
        ]);
        let mut session = Session::new(Box::new(transport));
        session.init().unwrap();
        session.configure_transport(1, 25_000_000).unwrap();
        let mut manifest: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../flashloader/unified/manifests/hpm5151.json"
        ))
        .unwrap();
        manifest["loader_hart_only"] = true.into();
        manifest["xpi_nor"]["controller_base"] = controller.into();
        let manifest = manifest.to_string();
        session
            .set_flash_loader(probex_core::FlashLoader::with_bundled_image(&manifest).unwrap())
            .unwrap();
        let (mut engine, _) = engine(session);
        engine.harts = vec![0, 1];
        grant(&engine);
        engine.prepare_flash_harts().unwrap();
        assert!(engine.flash_running_harts().unwrap().is_empty());
        let ops = frames.try_iter().skip(4).map(|f| f[0]).collect::<Vec<_>>();
        assert_eq!(ops, [0x07]);
    }
}

#[test]
fn flash_refuses_an_unavailable_peer_before_halt_or_loader_upload() {
    // CPU1 can become unavailable when a single-core XIP image boots after
    // a multicore attach. A halt can consume the firmware's full timeout.
    let mut unavailable = hart(0x06, false);
    *unavailable.last_mut().unwrap() = 0x74;
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x07, true),
        unavailable,
        hart(0x06, true),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 25_000_000).unwrap();
    let (mut engine, _) = engine(session);
    engine.harts = vec![0, 1];
    engine.independent_harts = true;
    grant(&engine);
    let error = engine
        .handle_read_flash_geometry(false)
        .unwrap_err()
        .to_string();
    assert!(error.contains("hart 1 is unavailable"), "{error}");
    assert!(error.contains("reconnect"), "{error}");
    let sent: Vec<_> = frames.try_iter().collect();
    assert!(
        !sent
            .iter()
            .any(|frame| matches!(frame[0], 0x08 | 0x13 | 0x1f)),
        "must not Halt or upload on preflight failure: {sent:?}"
    );
    assert_eq!(engine.hart, 0);
}

#[test]
fn independent_halt_all_records_each_cpu_and_restores_the_command_cpu() {
    for selected in [0, 1] {
        let mut replies = Vec::new();
        if selected == 1 {
            replies.push(hart(0x06, false));
        }
        for hart_id in [1 - selected, selected] {
            replies.extend([hart(0x06, false), hart(0x08, true)]);
            let mut stopped = vec![0x1c, 0, 3, 0];
            for value in [3u32 << 6, 0x1000 + hart_id * 0x100, 77] {
                stopped.extend_from_slice(&[0, 4]);
                stopped.extend_from_slice(&value.to_le_bytes());
            }
            replies.push(stopped);
        }
        let (mut engine, events) = engine(opened(replies));
        engine.core_session.use_hart(selected).unwrap();
        engine.hart = selected;
        engine.harts = vec![0, 1];
        engine.independent_harts = true;
        engine.stop_history.track_harts(&[0, 1]);
        engine.last_halted.extend([(0, false), (1, false)]);
        grant(&engine);
        engine.handle_control_all(false).unwrap();
        assert_eq!(engine.hart, selected);
        assert!(engine.independent_harts);
        for hart_id in [1 - selected, selected] {
            let stop = engine
                .stop_history
                .get(hart_id)
                .expect("every halted CPU has an identity");
            assert_eq!(stop.event.reason, StopReason::HaltRequest);
            assert_eq!(stop.event.pc, Some(0x1000 + u64::from(hart_id) * 0x100));
            assert_eq!(stop.event.hart, hart_id);
            assert_eq!(engine.last_halted.get(&hart_id), Some(&true));
            assert!(matches!(events.try_recv().unwrap(),
                EventKind::Stopped(event) if event == stop.event));
        }
        assert_ne!(
            engine.stop_history.get(0).unwrap().id,
            engine.stop_history.get(1).unwrap().id
        );
        assert_eq!(engine.stop_snapshot().unwrap().hart, selected);
        assert!(events.try_recv().is_err());
    }
}

#[test]
fn selecting_each_running_core_records_its_stop_before_the_background_poll() {
    for order in [[0, 1], [1, 0]] {
        let mut replies = Vec::new();
        for hart_id in order {
            replies.push(hart(0x06, true));
            let mut stopped = vec![0x1c, 0, 3, 0];
            for value in [4u32 << 6, 0x1000 + hart_id * 0x100, 77] {
                stopped.extend_from_slice(&[0, 4]);
                stopped.extend_from_slice(&value.to_le_bytes());
            }
            replies.push(stopped);
        }
        let (mut engine, events) = engine(opened(replies));
        engine.harts = vec![0, 1];
        engine.independent_harts = true;
        engine.stop_history.track_harts(&[0, 1]);
        engine.last_halted.extend([(0, false), (1, false)]);
        grant(&engine);
        for hart_id in order {
            engine.handle_select_hart(hart_id).unwrap();
            let snapshot = engine.stop_snapshot().unwrap();
            let stop = snapshot
                .stop
                .expect("selection must not swallow an observed stop");
            assert_eq!(snapshot.hart, hart_id);
            assert_eq!(stop.event.hart, hart_id);
            assert_eq!(stop.event.pc, Some(0x1000 + u64::from(hart_id) * 0x100));
            assert_eq!(stop.event.reason, StopReason::SingleStep);
            assert!(matches!(events.try_recv().unwrap(),
                EventKind::Stopped(event) if event == stop.event));
        }
        let core0 = engine.stop_history.get(0).unwrap();
        let core1 = engine.stop_history.get(1).unwrap();
        assert_ne!(core0.id, core1.id);
        assert!(events.try_recv().is_err());
    }
}

/// **A poll asks every declared hart, then leaves the selected one current.**
///
/// Hart 1 is not the attach hart, so it is selected to be read. Hart 0 is
/// selected again afterwards: the next memory read must not land on hart 1
/// just because the poll looked at it.
#[test]
fn a_poll_asks_every_declared_hart_and_leaves_the_selected_one() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        hart(0x06, false),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    let (mut engine, _events) = engine(session);
    engine.harts = vec![0, 1];

    engine.poll_stop_state();

    let sent: Vec<Vec<u8>> = frames.try_iter().collect();
    let ops = &sent[4..];
    assert_eq!(ops.len(), 2, "{ops:?}");
    assert_eq!(ops[0][0], 0x06, "hart 1 is not selected yet");
    assert_eq!(&ops[0][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[1][0], 0x06, "the poll puts hart 0 back");
    assert_eq!(&ops[1][1..5], &0u32.to_le_bytes());
    assert_eq!(engine.last_halted.get(&1), Some(&true));
    assert_eq!(engine.last_halted.get(&0), Some(&false));
    assert_eq!(engine.hart, 0);
}

/// **A read names the command hart, not the hart the firmware booted on.**
///
/// The firmware starts on hart 0 and a register batch does not carry a hart
/// index. Attaching to hart 1 and reading before any poll must select hart
/// 1 first. The second read is already there, so it does not select again.
#[test]
fn a_read_selects_the_command_hart_before_touching_it() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        one_register(0x11),
        one_register(0x22),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    let (mut engine, _events) = engine(session);
    engine.hart = 1;
    engine.harts = vec![1];

    assert_eq!(engine.handle_read_register("pc".into()).expect("pc"), 0x11);
    let sent: Vec<Vec<u8>> = frames.try_iter().collect();
    let ops = &sent[4..];
    assert_eq!(ops.len(), 2, "{ops:?}");
    assert_eq!(ops[0][0], 0x06, "hart 1 is not the firmware's boot hart");
    assert_eq!(&ops[0][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[1][0], 0x1C);
    assert_eq!(
        engine.handle_read_register("pc".into()).expect("again"),
        0x22
    );
    let again: Vec<Vec<u8>> = frames.try_iter().collect();
    assert_eq!(again.len(), 1, "{again:?}");
    assert_eq!(
        again[0][0], 0x1C,
        "already selected, so the read does not ask again"
    );
}

/// **A memory read on hart 1 selects it first.** Abstract fallback uses the
/// selected hart, and a read that skipped the select would touch hart 0.
#[test]
fn a_memory_read_selects_the_command_hart() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        vec![0x12, 0x00, 0x78, 0x56, 0x34, 0x12],
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    let (mut engine, _events) = engine(session);
    engine.hart = 1;
    engine.harts = vec![1];
    assert_eq!(
        engine.handle_read_memory(0x2000_0000, 4).expect("memory"),
        vec![0x78, 0x56, 0x34, 0x12]
    );
    let sent: Vec<Vec<u8>> = frames.try_iter().collect();
    let ops = &sent[4..];
    assert_eq!(ops.len(), 2, "{ops:?}");
    assert_eq!(ops[0][0], 0x06);
    assert_eq!(&ops[0][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[1][0], 0x12);
}

/// **An RTT scan on hart 1 selects it before the first memory read.**
///
/// The control block sits in RAM the system bus often cannot see, so the
/// read falls back to the selected hart. Skipping the select searches hart
/// 0 and reports that this hart has no console.
#[test]
fn an_rtt_scan_selects_the_command_hart() {
    let mut zeros = vec![0x12, 0x00];
    zeros.extend(std::iter::repeat_n(0u8, 16));
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        zeros,
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    let (mut engine, _events) = engine(session);
    engine.hart = 1;
    engine.harts = vec![1];

    assert!(engine
        .handle_rtt_scan(0x2000_0000, 16)
        .expect("scan")
        .is_none());
    let sent: Vec<Vec<u8>> = frames.try_iter().collect();
    let ops = &sent[4..];
    assert_eq!(ops.len(), 2, "{ops:?}");
    assert_eq!(ops[0][0], 0x06);
    assert_eq!(&ops[0][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[1][0], 0x12);
}

#[test]
fn pinned_rtt_operations_keep_discovery_isolated_and_restore_command_hart() {
    let (transport, _) = Scripted::recording(Vec::new());
    let (mut engine, _) = engine(Session::new(Box::new(transport)));
    engine.harts = vec![0, 1];
    engine.rtt.entry(0).or_default().control_block = Some(0x1000);
    engine
        .with_rtt_hart(Some(1), |engine| {
            assert_eq!(engine.hart, 1);
            assert!(engine.rtt.entry(1).or_default().control_block.is_none());
            engine.rtt.entry(1).or_default().control_block = Some(0x2000);
            Ok(())
        })
        .unwrap();
    assert_eq!(engine.hart, 0);
    assert_eq!(engine.rtt[&0].control_block, Some(0x1000));
    assert_eq!(engine.rtt[&1].control_block, Some(0x2000));
    assert!(engine
        .with_rtt_hart(Some(1), |_| -> Result<(), crate::SessionError> {
            Err(crate::SessionError::NotFound(SessionId(99)))
        })
        .is_err());
    assert_eq!(engine.hart, 0);
    assert!(engine.with_rtt_hart(Some(2), |_| Ok(())).is_err());
    assert_eq!(engine.hart, 0);
}

/// **Continue starts every declared hart, and one of them stopping stops the rest.**
///
/// GDB's default is all-stop. A resume that starts only the selected hart
/// leaves the other one halted while GDB shows both as running. A stop
/// that does not halt the other one lets it keep executing after the `T`
/// packet. The command hart stays hart 0, because that is who the next
/// memory read is for; the stop itself names hart 1.
#[test]
fn a_resume_starts_every_hart_and_one_stop_halts_the_others() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),  // preflight hart 1
        hart(0x06, true),  // preflight hart 0
        hart(0x06, true),  // execution selects hart 1
        hart(0x09, false), // resume hart 1
        hart(0x06, true),  // execution selects hart 0
        hart(0x09, false), // resume hart 0
        hart(0x06, true),  // hart 1 has halted
        hart(0x06, false), // select hart 0 to halt it
        hart(0x08, true),  // halt hart 0
        hart(0x06, true),  // back to hart 1 for its registers
        registers(),
        hart(0x06, true), // the poll leaves the command hart current
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().expect("handshake");
    session
        .configure_transport(1, 10_000_000)
        .expect("transport");
    let (mut engine, events) = engine(session);
    engine.harts = vec![0, 1];
    grant(&engine);

    engine.handle_resume().expect("both harts resumed");
    assert_eq!(engine.hart, 0);
    assert_eq!(engine.last_halted.get(&0), Some(&false));
    assert_eq!(engine.last_halted.get(&1), Some(&false));

    engine.poll_stop_state();

    let sent: Vec<Vec<u8>> = frames.try_iter().collect();
    assert_eq!(sent[4][0], 0x06);
    assert_eq!(&sent[4][1..5], &1u32.to_le_bytes());
    assert_eq!(sent[5][0], 0x06);
    assert_eq!(&sent[5][1..5], &0u32.to_le_bytes());
    let ops = &sent[6..];
    assert_eq!(ops[0][0], 0x06, "resume selects hart 1 first: {ops:?}");
    assert_eq!(&ops[0][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[1], vec![0x09]);
    assert_eq!(ops[2][0], 0x06);
    assert_eq!(&ops[2][1..5], &0u32.to_le_bytes());
    assert_eq!(ops[3], vec![0x09], "the command hart resumes last");
    assert_eq!(ops[4][0], 0x06, "the poll sees hart 1 stop");
    assert_eq!(&ops[4][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[5][0], 0x06, "hart 0 is halted because hart 1 stopped");
    assert_eq!(&ops[5][1..5], &0u32.to_le_bytes());
    assert_eq!(ops[6], vec![0x08]);
    assert_eq!(ops[7][0], 0x06, "the stop's registers are hart 1's");
    assert_eq!(&ops[7][1..5], &1u32.to_le_bytes());
    assert_eq!(ops[8][0], 0x1C);
    assert_eq!(ops[9][0], 0x06, "the poll returns to the command hart");
    assert_eq!(&ops[9][1..5], &0u32.to_le_bytes());
    assert_eq!(ops.len(), 10, "{ops:?}");
    assert_eq!(engine.hart, 0);
    assert_eq!(engine.last_halted.get(&0), Some(&true));
    assert_eq!(engine.last_halted.get(&1), Some(&true));

    let mut stopped_hart = None;
    while let Ok(delivery) = events.try_recv() {
        if let probex_proto::EventKind::Stopped(stop) = delivery {
            stopped_hart = Some(stop.hart);
        }
    }
    assert_eq!(stopped_hart, Some(1));
}

#[test]
fn repeated_resume_observes_running_without_another_resume_or_halt() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        hart(0x09, false),
        hart(0x07, false),
        hart(0x07, false),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    grant(&engine);
    let first = engine.handle_resume().unwrap();
    // Deliberately stale cache: only the physical observation may decide.
    engine.last_halted.insert(0, true);
    let second = engine.handle_resume().unwrap();
    let third = engine.handle_resume().unwrap();
    assert!(first <= second && second <= third);
    assert_eq!(engine.last_halted.get(&0), Some(&false));
    assert_eq!(engine.stop_snapshot().unwrap().state, TargetState::Running);
    let sent: Vec<_> = frames.try_iter().skip(4).collect();
    assert_eq!(
        sent.iter().map(|p| p[0]).collect::<Vec<_>>(),
        [0x07, 0x09, 0x07, 0x07]
    );
    for _ in 0..3 {
        assert!(matches!(
            events.try_recv().unwrap(),
            EventKind::Resumed { .. }
        ));
    }
    assert!(events.try_recv().is_err());
}

#[test]
fn resume_preflight_refuses_ambiguous_unavailable_and_failed_state_reads() {
    for flags in [0, 3, 2 | 4, 1 | 8] {
        let mut response = hart(0x06, true);
        *response.last_mut().unwrap() = flags;
        let (transport, frames) = Scripted::recording(vec![
            hello(),
            configure(),
            interface_info(),
            dm_info(),
            response,
        ]);
        let mut session = Session::new(Box::new(transport));
        session.init().unwrap();
        session.configure_transport(1, 10_000_000).unwrap();
        let (mut engine, events) = engine(session);
        grant(&engine);
        seed_guarded_stop(&mut engine);
        assert!(engine.handle_resume().is_err(), "flags {flags}");
        assert!(engine.stop_history.get(0).is_none());
        assert!(events.try_recv().is_err());
        let sent: Vec<_> = frames.try_iter().skip(4).collect();
        assert_eq!(sent.iter().map(|p| p[0]).collect::<Vec<_>>(), [0x07]);
    }
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        vec![],
        hart(0x06, true),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    engine.harts = vec![0, 1];
    grant(&engine);
    assert!(engine.handle_resume().is_err());
    let sent: Vec<_> = frames.try_iter().skip(4).collect();
    assert_eq!(
        sent.iter().map(|p| p[0]).collect::<Vec<_>>(),
        [0x06, 0x06, 0x06]
    );
    assert_eq!(&sent[2][1..5], &0u32.to_le_bytes());
    engine.core_session.use_hart(0).unwrap();
    assert!(frames.try_iter().next().is_none());
    assert!(events.try_recv().is_err());
}

#[test]
fn guarded_resume_rejects_a_hart_that_starts_during_preflight() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        hart(0x07, false),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    grant(&engine);
    let id = seed_guarded_stop(&mut engine);
    assert_eq!(engine.handle_resume_if_stop(0, id).unwrap(), None);
    assert_eq!(engine.stop_snapshot().unwrap().state, TargetState::Running);
    assert!(engine.stop_snapshot().unwrap().stop.is_none());
    assert_eq!(
        frames.try_iter().skip(4).map(|p| p[0]).collect::<Vec<_>>(),
        [0x07, 0x07]
    );
    assert!(events.try_recv().is_err());
}

#[test]
fn mixed_resume_skips_running_harts_and_restores_the_command_hart() {
    for selected_running in [false, true] {
        let mut replies = vec![
            hello(),
            configure(),
            interface_info(),
            dm_info(),
            hart(0x06, selected_running),
            hart(0x06, !selected_running),
        ];
        if selected_running {
            replies.extend([hart(0x06, true), hart(0x09, false), hart(0x06, false)]);
        } else {
            replies.push(hart(0x09, false));
        }
        let (transport, frames) = Scripted::recording(replies);
        let mut session = Session::new(Box::new(transport));
        session.init().unwrap();
        session.configure_transport(1, 10_000_000).unwrap();
        let (mut engine, _events) = engine(session);
        engine.harts = vec![0, 1];
        grant(&engine);
        engine.handle_resume().unwrap();
        engine.core_session.use_hart(0).unwrap();
        assert_eq!(engine.last_halted.get(&0), Some(&false));
        assert_eq!(engine.last_halted.get(&1), Some(&false));
        let sent: Vec<_> = frames.try_iter().skip(4).collect();
        let ops = sent.iter().map(|p| p[0]).collect::<Vec<_>>();
        assert_eq!(
            ops,
            if selected_running {
                vec![0x06, 0x06, 0x06, 0x09, 0x06]
            } else {
                vec![0x06, 0x06, 0x09]
            }
        );
        if selected_running {
            assert_eq!(&sent.last().unwrap()[1..5], &0u32.to_le_bytes());
        }
    }
}

#[test]
fn resume_rollback_preserves_harts_that_were_running_before_the_request() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        hart(0x06, false),
        hart(0x06, true), // preflight 1,2,0
        hart(0x06, true),
        hart(0x09, false),
        vec![], // start 1, fail selecting 0
        hart(0x06, true),
        hart(0x06, false),
        hart(0x08, true),
        hart(0x06, true),
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    engine.harts = vec![0, 1, 2];
    grant(&engine);
    assert!(engine.handle_resume().is_err());
    assert_eq!(engine.last_halted.get(&2), Some(&false));
    assert_eq!(engine.last_halted.get(&1), Some(&true));
    assert!(events.try_recv().is_err());
    let sent: Vec<_> = frames.try_iter().skip(4).collect();
    assert_eq!(
        sent.iter().map(|p| p[0]).collect::<Vec<_>>(),
        [0x06, 0x06, 0x06, 0x06, 0x09, 0x06, 0x06, 0x06, 0x08, 0x06]
    );
    let selections: Vec<_> = sent
        .iter()
        .filter(|p| p[0] == 0x06)
        .map(|p| u32::from_le_bytes(p[1..5].try_into().unwrap()))
        .collect();
    assert_eq!(selections, [1, 2, 0, 1, 0, 0, 1, 0]);
}

#[test]
fn resume_preflight_preserves_one_shot_reset_recovery_and_ignores_sticky_flags() {
    for oneshot in [false, true] {
        let mut info = interface_info();
        if oneshot {
            info[27..31].copy_from_slice(&(1u32 << 7).to_le_bytes());
        }
        let mut state = hart(0x06, false);
        *state.last_mut().unwrap() |= 1 << 5;
        let mut replies = vec![hello(), configure(), info, dm_info(), state];
        if oneshot {
            replies.extend([hart(0x08, true), registers()]);
        }
        let (transport, frames) = Scripted::recording(replies);
        let mut session = Session::new(Box::new(transport));
        session.init().unwrap();
        session.configure_transport(1, 10_000_000).unwrap();
        let (mut engine, _events) = engine(session);
        grant(&engine);
        let result = engine.handle_resume();
        assert_eq!(result.is_err(), oneshot);
        let ops: Vec<_> = frames.try_iter().skip(4).map(|p| p[0]).collect();
        assert_eq!(
            ops,
            if oneshot {
                vec![0x07, 0x08, 0x1c]
            } else {
                vec![0x07]
            }
        );
        if oneshot {
            assert_eq!(
                engine.stop_snapshot().unwrap().stop.unwrap().event.reason,
                StopReason::TargetReset
            );
        }
    }
}

#[test]
fn resume_selection_restore_failure_rolls_back_only_newly_started_harts() {
    let (transport, frames) = Scripted::recording(vec![
        hello(),
        configure(),
        interface_info(),
        dm_info(),
        hart(0x06, true),
        hart(0x06, false), // preflight 1 halted, 0 running
        hart(0x06, true),
        hart(0x09, false), // start hart 1
        vec![],            // failed return to command hart 0
        hart(0x06, false),
        hart(0x08, true),  // reselect/halt only hart 1
        hart(0x06, false), // restore running hart 0
    ]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 10_000_000).unwrap();
    let (mut engine, events) = engine(session);
    engine.harts = vec![0, 1];
    grant(&engine);
    assert!(engine.handle_resume().is_err());
    assert_eq!(engine.last_halted.get(&0), Some(&false));
    assert_eq!(engine.last_halted.get(&1), Some(&true));
    assert!(events.try_recv().is_err());
    engine.core_session.use_hart(0).unwrap();
    let sent: Vec<_> = frames.try_iter().skip(4).collect();
    assert_eq!(
        sent.iter().map(|p| p[0]).collect::<Vec<_>>(),
        [0x06, 0x06, 0x06, 0x09, 0x06, 0x06, 0x08, 0x06]
    );
    let selections: Vec<_> = sent
        .iter()
        .filter(|p| p[0] == 0x06)
        .map(|p| u32::from_le_bytes(p[1..5].try_into().unwrap()))
        .collect();
    assert_eq!(selections, [1, 0, 1, 0, 1, 0]);
}

#[test]
fn selected_resume_failure_rolls_back_previously_started_harts() {
    for rollback_fails in [false, true] {
        let (transport, frames) = Scripted::recording(vec![
            hello(),
            configure(),
            interface_info(),
            dm_info(),
            hart(0x06, true),  // preflight hart 1
            hart(0x06, true),  // preflight hart 0
            hart(0x06, true),  // execution hart 1
            hart(0x09, false), // hart 1 starts
            vec![],            // selecting command hart 0 fails
            hart(0x06, true),  // failed hart is already halted: preserve its cause
            hart(0x06, false), // select hart 1 for rollback
            if rollback_fails {
                vec![]
            } else {
                hart(0x08, true)
            },
            hart(0x06, true), // leave command hart selected
        ]);
        let mut session = Session::new(Box::new(transport));
        session.init().unwrap();
        session.configure_transport(1, 10_000_000).unwrap();
        let (mut engine, events) = engine(session);
        engine.harts = vec![0, 1];
        grant(&engine);
        for hart in engine.harts.clone() {
            engine.stop_history.record(probex_proto::StopEvent {
                hart,
                reason: StopReason::TriggerHit,
                pc: Some(0x1000),
                attribution: Attribution::Unavailable,
                at: 1,
                cycle: None,
            });
        }
        let error = engine.handle_resume().unwrap_err().to_string();
        for hart in &engine.harts {
            assert!(
                engine.stop_history.get(*hart).is_none(),
                "failed Resume retained stop evidence"
            );
        }
        assert_eq!(
            error.contains("resume rollback failed"),
            rollback_fails,
            "{error}"
        );
        assert_eq!(engine.last_halted.get(&0), Some(&true));
        assert_eq!(engine.last_halted.get(&1), Some(&!rollback_fails));
        let sent: Vec<Vec<u8>> = frames.try_iter().skip(4).collect();
        assert_eq!(
            sent.iter().map(|frame| frame[0]).collect::<Vec<_>>(),
            [0x06, 0x06, 0x06, 0x09, 0x06, 0x06, 0x06, 0x08, 0x06]
        );
        assert_eq!(&sent[7], &[0x08]);
        assert!(
            events.try_recv().is_err(),
            "failed resume must not publish Resumed"
        );
    }
}

#[test]
fn published_watchpoint_stop_uses_hit_evidence_and_refuses_incomplete_scans() {
    fn trigger(opcode: u8, kind: u8, address: u32, hit: bool) -> Vec<u8> {
        let mut reply = vec![opcode, 0, 0, 0, 4, 2, kind, 1, 0];
        let control = (2u32 << 28)
            | u32::from(kind)
            | if hit { 1 << 20 } else { 0 }
            | if kind != 0 { 0x1040 } else { 0 };
        reply.extend_from_slice(&control.to_le_bytes());
        reply.extend_from_slice(&address.to_le_bytes());
        reply.extend_from_slice(&0u32.to_le_bytes());
        reply
    }
    for readable in [true, false] {
        let mut stopped_registers = vec![0x1c, 0, 3, 0];
        for value in [2u32 << 6, 0x1000, 77] {
            stopped_registers.extend_from_slice(&[0, 4]);
            stopped_registers.extend_from_slice(&value.to_le_bytes());
        }
        let session = opened(vec![
            hart(0x07, true),
            hart(0x08, true),
            one_register(0x4000_1104),
            hart(0x07, true),
            hart(0x08, true),
            vec![0x18, 0, 1, 0, 4, 0],
            trigger(0x19, 0, 0, false),
            trigger(0x1a, 2, 0x2000, false),
            hart(0x07, true),
            stopped_registers,
            hart(0x07, true),
            if readable {
                trigger(0x19, 2, 0x2000, true)
            } else {
                vec![]
            },
        ]);
        let (mut engine, events) = engine(session);
        grant(&engine);
        engine
            .handle_set_breakpoint(probex_proto::BreakpointKind::WatchWrite, 0x2000)
            .unwrap();
        engine.last_halted.insert(0, false);
        engine.poll_stop_state();
        let EventKind::Stopped(stop) = events.try_recv().unwrap() else {
            panic!("expected stop event")
        };
        let snapshot = engine.stop_snapshot().unwrap();
        assert_eq!(snapshot.state, TargetState::Halted);
        assert_eq!(snapshot.stop.as_ref().unwrap().event, stop);
        assert_eq!(engine.stop_snapshot().unwrap(), snapshot);
        assert_eq!(stop.reason, StopReason::TriggerHit);
        assert_eq!(stop.pc, Some(0x1000));
        assert_eq!(
            stop.attribution,
            if readable {
                Attribution::Attributed {
                    point: 0x2000,
                    slot: Some(0),
                }
            } else {
                Attribution::Unavailable
            }
        );
    }
}
#[test]
fn detach_releases_recoverable_uncertain_software_patch() {
    struct State {
        bytes: Vec<u8>,
        fail: bool,
        writes: usize,
        dmi: [u32; 64],
        dpc: u32,
        fences: usize,
        released: bool,
    }
    struct Model {
        hello: VecDeque<Vec<u8>>,
        state: Arc<Mutex<State>>,
    }
    impl TunnelTransport for Model {
        fn exchange(&mut self, tunnel: u8, p: &[u8]) -> Result<Vec<u8>, TransportError> {
            if let Some(reply) = self.hello.pop_front() {
                return Ok(reply);
            }
            let mut s = self.state.lock().unwrap();
            assert!(!s.released, "target accessed after releasing the pins");
            let mut r = vec![p[0], 0];
            match p[0] {
                // Legacy FENCE validates the same generation/owner before
                // and after borrowing DATA, program buffer, and DPC.
                0x01 => return Ok(interface_info()),
                0x06..=0x08 => return Ok(hart(p[0], true)),
                0x1c => {
                    let count = u16::from_le_bytes([p[1], p[2]]);
                    r.extend_from_slice(&count.to_le_bytes());
                    for _ in 0..count {
                        r.extend_from_slice(&[0, 4]);
                        r.extend_from_slice(&0x40001105u32.to_le_bytes());
                    }
                }
                0x10 => r.extend_from_slice(&0xb000u32.to_le_bytes()),
                0x03 => {
                    let address = u32::from_le_bytes(p[1..5].try_into().unwrap()) as usize;
                    r.extend_from_slice(&s.dmi[address].to_le_bytes());
                }
                0x04 => {
                    let address = u32::from_le_bytes(p[1..5].try_into().unwrap()) as usize;
                    let value = u32::from_le_bytes(p[5..9].try_into().unwrap());
                    match address {
                        0x16 => s.dmi[address] &= !(value & 0x700), // ABSTRACTCS cmderr is W1C
                        0x17 => {
                            assert_eq!(s.dmi[0x18], 0, "no abstract autoexec");
                            if value == 1 << 18 {
                                assert_eq!((s.dmi[0x20], s.dmi[0x21]), (0x0000100f, 0x00100073));
                                s.fences += 1;
                                s.dpc = 0xbad; // Debug 0.13 postexec may clobber DPC.
                                if std::mem::take(&mut s.fail) {
                                    return Err(TransportError::Protocol(
                                        "one-shot fence failure".into(),
                                    ));
                                }
                            } else {
                                assert_eq!((value >> 20) & 7, 2, "RV32 abstract transfer");
                                assert_ne!(value & (1 << 17), 0);
                                match (value & 0xffff, value & (1 << 16) != 0) {
                                    (0x301, false) => s.dmi[4] = 0x40001105, // fresh RV32 MISA
                                    (0x7b1, false) => s.dmi[4] = s.dpc,
                                    (0x7b1, true) => s.dpc = s.dmi[4],
                                    _ => panic!("unexpected abstract command {value:#x}"),
                                }
                            }
                        }
                        _ => s.dmi[address] = value,
                    }
                }
                0x12 | 0x13 => {
                    let addr = u64::from_le_bytes(p[4..12].try_into().unwrap());
                    let offset = (addr - 0x1000) as usize;
                    let n = usize::from(p[1]) * usize::from(u16::from_le_bytes([p[2], p[3]]));
                    if p[0] == 0x12 {
                        r.extend_from_slice(&s.bytes[offset..offset + n]);
                    } else {
                        s.bytes[offset..offset + n].copy_from_slice(&p[12..12 + n]);
                        s.writes += 1;
                    }
                }
                0x18 => r.extend_from_slice(&[8, 0, 4, 0]),
                0x1b => {} // hardware sweep cannot remove software patches
                0x23 if tunnel == 0 => {
                    assert_eq!(s.bytes, 0x00150513u32.to_le_bytes());
                    assert_eq!(s.fences, 2, "pins released before restoring the patch");
                    s.released = true;
                }
                other => panic!("unexpected opcode {other:x}"),
            }
            Ok(r)
        }
        fn exchange_stream(&mut self, _: u8, _: &[u8]) -> Result<Vec<Vec<u8>>, TransportError> {
            unreachable!()
        }
        fn exchange_deferred_response_with_status(
            &mut self,
            _: u8,
            _: &[Vec<u8>],
        ) -> Result<(Vec<u8>, u8), TransportError> {
            unreachable!()
        }
        fn max_payload(&self) -> usize {
            8192
        }
        fn set_max_payload(&mut self, _: usize) {}
        fn set_session_nonce(&mut self, _: u32) {}
    }
    let original = 0x00150513u32.to_le_bytes().to_vec();
    let mut dmi = [0; 64];
    dmi[0x10] = 1; // dmactive, selected hart 0, no resume/reset requests
    dmi[0x11] = 2 | (1 << 7) | (1 << 8); // Debug 0.13, authenticated, halted
    dmi[0x16] = 0x08000003; // matches GET_DM_INFO: 8 PB words, 3 DATA words
    dmi[4..7].copy_from_slice(&[0x11223344, 0x55667788, 0x99aabbcc]);
    dmi[0x20] = 0xaabbccdd;
    dmi[0x21] = 0x44332211;
    let target = Arc::new(Mutex::new(State {
        bytes: original.clone(),
        fail: true,
        writes: 0,
        dmi,
        dpc: 0xb000,
        fences: 0,
        released: false,
    }));
    let mut session = Session::new(Box::new(Model {
        hello: vec![hello(), configure(), interface_info(), dm_info()].into(),
        state: target.clone(),
    }));
    session.init().unwrap();
    session.configure_transport(1, 25_000_000).unwrap();
    let (mut engine, _) = engine(session);
    grant(&engine);
    let set = engine.handle_set_breakpoint(probex_proto::BreakpointKind::Software, 0x1000);
    assert!(set
        .as_ref()
        .unwrap_err()
        .to_string()
        .contains("one-shot fence failure"));
    {
        let state = target.lock().unwrap();
        assert_eq!(state.bytes, vec![0x73, 0, 0x10, 0]);
        assert_eq!(
            state.fences, 1,
            "the injected failure must occur at FENCE submission"
        );
        assert_eq!(state.dpc, 0xb000, "FENCE cleanup restored DPC");
        assert_eq!(
            state.dmi, dmi,
            "FENCE cleanup restored all borrowed scratch"
        );
    }
    assert_eq!(engine.core_session.list_breakpoint_entries().len(), 1);
    assert!(engine.core_session.list_breakpoints().is_empty());
    let writes_before = target.lock().unwrap().writes;
    engine.handle_detach().unwrap();
    assert!(target.lock().unwrap().released);
    assert_eq!(
        target.lock().unwrap().fences,
        2,
        "detach performed its cleanup fence"
    );
    let after = target.lock().unwrap().bytes.clone();
    let writes_after = target.lock().unwrap().writes;
    println!("set={set:?}; detach returned OK; after detach={after:02x?}; detach writes={}; checked detach cleanup restored original",writes_after-writes_before);
    assert_eq!(after,original,"Disconnect must attempt to release retained uncertain patches while the target is available");
}

#[test]
fn detach_failure_retains_patch_and_retries_cleanup() {
    struct State {
        bytes: Vec<u8>,
        fail: bool,
        restore_fail: bool,
        writes: usize,
        dmi: [u32; 64],
        dpc: u32,
        fences: usize,
        released: bool,
    }
    struct Model {
        hello: VecDeque<Vec<u8>>,
        state: Arc<Mutex<State>>,
    }
    impl TunnelTransport for Model {
        fn exchange(&mut self, tunnel: u8, p: &[u8]) -> Result<Vec<u8>, TransportError> {
            if let Some(reply) = self.hello.pop_front() {
                return Ok(reply);
            }
            let mut s = self.state.lock().unwrap();
            assert!(!s.released, "target accessed after releasing the pins");
            let mut r = vec![p[0], 0];
            match p[0] {
                // Legacy FENCE validates the same generation/owner before
                // and after borrowing DATA, program buffer, and DPC.
                0x01 => return Ok(interface_info()),
                0x06..=0x08 => return Ok(hart(p[0], true)),
                0x1c => {
                    let count = u16::from_le_bytes([p[1], p[2]]);
                    r.extend_from_slice(&count.to_le_bytes());
                    for _ in 0..count {
                        r.extend_from_slice(&[0, 4]);
                        r.extend_from_slice(&0x40001105u32.to_le_bytes());
                    }
                }
                0x10 => r.extend_from_slice(&0xb000u32.to_le_bytes()),
                0x03 => {
                    let address = u32::from_le_bytes(p[1..5].try_into().unwrap()) as usize;
                    r.extend_from_slice(&s.dmi[address].to_le_bytes());
                }
                0x04 => {
                    let address = u32::from_le_bytes(p[1..5].try_into().unwrap()) as usize;
                    let value = u32::from_le_bytes(p[5..9].try_into().unwrap());
                    match address {
                        0x16 => s.dmi[address] &= !(value & 0x700), // ABSTRACTCS cmderr is W1C
                        0x17 => {
                            assert_eq!(s.dmi[0x18], 0, "no abstract autoexec");
                            if value == 1 << 18 {
                                assert_eq!((s.dmi[0x20], s.dmi[0x21]), (0x0000100f, 0x00100073));
                                s.fences += 1;
                                s.dpc = 0xbad; // Debug 0.13 postexec may clobber DPC.
                                if std::mem::take(&mut s.fail) {
                                    return Err(TransportError::Protocol(
                                        "one-shot fence failure".into(),
                                    ));
                                }
                            } else {
                                assert_eq!((value >> 20) & 7, 2, "RV32 abstract transfer");
                                assert_ne!(value & (1 << 17), 0);
                                match (value & 0xffff, value & (1 << 16) != 0) {
                                    (0x301, false) => s.dmi[4] = 0x40001105, // fresh RV32 MISA
                                    (0x7b1, false) => s.dmi[4] = s.dpc,
                                    (0x7b1, true) => s.dpc = s.dmi[4],
                                    _ => panic!("unexpected abstract command {value:#x}"),
                                }
                            }
                        }
                        _ => s.dmi[address] = value,
                    }
                }
                0x12 | 0x13 => {
                    let addr = u64::from_le_bytes(p[4..12].try_into().unwrap());
                    let offset = (addr - 0x1000) as usize;
                    let n = usize::from(p[1]) * usize::from(u16::from_le_bytes([p[2], p[3]]));
                    if p[0] == 0x12 {
                        r.extend_from_slice(&s.bytes[offset..offset + n]);
                    } else {
                        if std::mem::take(&mut s.restore_fail) {
                            return Err(TransportError::Protocol(
                                "one-shot restore write failure".into(),
                            ));
                        }
                        s.bytes[offset..offset + n].copy_from_slice(&p[12..12 + n]);
                        s.writes += 1;
                    }
                }
                0x18 => r.extend_from_slice(&[8, 0, 4, 0]),
                0x1b => {} // hardware sweep cannot remove software patches
                0x23 if tunnel == 0 => {
                    assert_eq!(s.bytes, 0x00150513u32.to_le_bytes());
                    assert_eq!(s.fences, 2, "pins released before restoring the patch");
                    s.released = true;
                }
                other => panic!("unexpected opcode {other:x}"),
            }
            Ok(r)
        }
        fn exchange_stream(&mut self, _: u8, _: &[u8]) -> Result<Vec<Vec<u8>>, TransportError> {
            unreachable!()
        }
        fn exchange_deferred_response_with_status(
            &mut self,
            _: u8,
            _: &[Vec<u8>],
        ) -> Result<(Vec<u8>, u8), TransportError> {
            unreachable!()
        }
        fn max_payload(&self) -> usize {
            8192
        }
        fn set_max_payload(&mut self, _: usize) {}
        fn set_session_nonce(&mut self, _: u32) {}
    }
    let original = 0x00150513u32.to_le_bytes().to_vec();
    let mut dmi = [0; 64];
    dmi[0x10] = 1; // dmactive, selected hart 0, no resume/reset requests
    dmi[0x11] = 2 | (1 << 7) | (1 << 8); // Debug 0.13, authenticated, halted
    dmi[0x16] = 0x08000003; // matches GET_DM_INFO: 8 PB words, 3 DATA words
    dmi[4..7].copy_from_slice(&[0x11223344, 0x55667788, 0x99aabbcc]);
    dmi[0x20] = 0xaabbccdd;
    dmi[0x21] = 0x44332211;
    let target = Arc::new(Mutex::new(State {
        bytes: original.clone(),
        fail: true,
        restore_fail: false,
        writes: 0,
        dmi,
        dpc: 0xb000,
        fences: 0,
        released: false,
    }));
    let mut session = Session::new(Box::new(Model {
        hello: vec![hello(), configure(), interface_info(), dm_info()].into(),
        state: target.clone(),
    }));
    session.init().unwrap();
    session.configure_transport(1, 25_000_000).unwrap();
    let (mut engine, _) = engine(session);
    grant(&engine);
    let set = engine.handle_set_breakpoint(probex_proto::BreakpointKind::Software, 0x1000);
    assert!(set
        .as_ref()
        .unwrap_err()
        .to_string()
        .contains("one-shot fence failure"));
    {
        let state = target.lock().unwrap();
        assert_eq!(state.bytes, vec![0x73, 0, 0x10, 0]);
        assert_eq!(
            state.fences, 1,
            "the injected failure must occur at FENCE submission"
        );
        assert_eq!(state.dpc, 0xb000, "FENCE cleanup restored DPC");
        assert_eq!(
            state.dmi, dmi,
            "FENCE cleanup restored all borrowed scratch"
        );
    }
    assert_eq!(engine.core_session.list_breakpoint_entries().len(), 1);
    assert!(engine.core_session.list_breakpoints().is_empty());
    let writes_before = target.lock().unwrap().writes;
    target.lock().unwrap().restore_fail = true;
    let detached = engine.handle_detach();
    let after = target.lock().unwrap().bytes.clone();
    let writes_after = target.lock().unwrap().writes;
    // Control: the same connected target can be repaired through the owned record.
    assert!(detached.is_err());
    assert!(!target.lock().unwrap().released);
    engine.handle_detach().unwrap();
    assert!(target.lock().unwrap().released);
    assert_eq!(
        target.lock().unwrap().fences,
        2,
        "retry performed its cleanup fence"
    );
    assert_eq!(target.lock().unwrap().dpc, 0xb000);
    assert_eq!(target.lock().unwrap().dmi, dmi);
    assert_eq!(target.lock().unwrap().bytes, original);
    println!("set={set:?}; detach result={detached:?}; after detach={after:02x?}; detach writes={}; explicit clear afterwards restored original",writes_after-writes_before);
    assert!(
        after == original || detached.is_err(),
        "reachable cleanup failure must not be reported as clean detach while RAM still has EBREAK"
    );
}

#[test]
fn reset_flag_on_unavailable_hart_never_starts_reset_recovery() {
    let mut info = interface_info();
    info[27] |= 1 << 7; // one-shot have-reset capability
    let mut state = hart(0x07, false);
    *state.last_mut().unwrap() = 0x24; // unavailable + reset
    let (transport, frames) =
        Scripted::recording(vec![hello(), configure(), info, dm_info(), state]);
    let mut session = Session::new(Box::new(transport));
    session.init().unwrap();
    session.configure_transport(1, 25_000_000).unwrap();
    let (mut engine, events) = engine(session);
    grant(&engine);
    assert!(engine.try_observe_hart(0).is_err());
    assert!(events.try_recv().is_err());
    assert_eq!(
        frames.try_iter().skip(4).map(|p| p[0]).collect::<Vec<_>>(),
        [0x07]
    );
}

fn dm_reply(hart: u32, pc: u32) -> Vec<u8> {
    let mut reply = vec![0x3e, 0, 0, 0, 0, 0, 0x82, 1, 0, 0, 0x41, 1, 0, 1, 0];
    reply[2..6].copy_from_slice(&hart.to_le_bytes());
    for value in [pc, 0x2000, 0x3000, 0x4000, 42, 123, 1 << 6, 0x1800] {
        reply.extend_from_slice(&value.to_le_bytes());
    }
    reply
}

fn dm_session(transport: u8, later: Vec<Vec<u8>>) -> (Session, std::sync::mpsc::Receiver<Vec<u8>>) {
    let mut cfg = configure();
    cfg[2] = transport;
    let mut info = interface_info();
    info[4] = transport;
    info[30] = 0xb0; // DM_READV, STOP_SNAPSHOT, WAIT_STOP_SNAPSHOT
    let mut replies = vec![hello(), cfg, info, dm_info(), one_register(0x40001105)];
    replies.extend(later);
    let (wire, sent) = Scripted::recording(replies);
    let mut session = Session::new(Box::new(wire));
    session.init().unwrap();
    session.configure_transport(transport, 10_000_000).unwrap();
    assert_eq!(session.target_xlen().unwrap(), 32);
    assert!(session.supports_dm_wait(0));
    sent.try_iter().for_each(drop);
    (session, sent)
}

#[test]
fn gdb_hit_expedites_registers_without_a_second_transaction() {
    for transport in [1, 2] {
        let (session, sent) = dm_session(transport, vec![dm_reply(0, 0x1000)]);
        let (mut engine, events) = engine(session);
        engine.last_halted.insert(0, false);
        events.request_stop_registers();
        let peer = engine.events.subscribe();
        assert!(!engine.expedited_poll());
        drop(peer);
        assert!(engine.expedited_poll());
        engine.poll_stop_state();
        assert_eq!(sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(), [0x3e]);
        let (event, regs) = events.recv_with_registers().unwrap();
        assert!(
            matches!(event, EventKind::Stopped(s) if s.reason == StopReason::EBreak && s.pc == Some(0x1000))
        );
        assert_eq!(regs.unwrap()[4], 42);
        assert!(!engine.expedited_poll());
    }
}

#[test]
fn multi_hart_wait_uses_only_the_selected_harts_registers() {
    let (mut session, sent) = dm_session(
        1,
        vec![
            hart(6, true),
            one_register(0x40001105),
            hart(6, true),
            hart(6, true),
            dm_reply(1, 0x1100),
        ],
    );
    session.use_hart(1).unwrap();
    assert!(!session.supports_dm_wait(1));
    session.target_xlen().unwrap();
    session.use_hart(0).unwrap();
    assert!(session.supports_dm_wait(0));
    assert!(!session.supports_dm_wait(1));
    session.use_hart(1).unwrap();
    assert!(session.supports_dm_wait(1));
    let (mut engine, _) = engine(session);
    engine.harts = vec![0, 1];
    engine.hart = 1;
    engine.independent_harts = true;
    engine.last_halted.extend([(0, false), (1, false)]);
    let deadline = Instant::now() + std::time::Duration::from_secs(1);
    assert!(engine.wait_dm_stop(0, &[], 0, deadline, None).is_err());
    let (snapshot, obs) = engine.wait_dm_stop(1, &[], 0, deadline, None).unwrap();
    assert_eq!(snapshot.hart, 1);
    assert_eq!(snapshot.stop.unwrap().event.pc, Some(0x1100));
    assert_eq!(obs.unwrap().capture.unwrap().regs[0], 0x1100);
    assert!(!engine.last_halted[&0]);
    assert_eq!(
        sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(),
        [6, 0x1c, 6, 6, 0x3e]
    );
}

#[test]
fn mixed_width_harts_keep_independent_wait_eligibility() {
    let (mut session, sent) = dm_session(
        1,
        vec![
            hart(6, true),
            one_register(0x1105),
            hart(6, true),
            hart(6, true),
        ],
    );
    session.use_hart(1).unwrap();
    assert_eq!(session.target_xlen().unwrap(), 64);
    assert!(!session.supports_dm_wait(1));
    session.use_hart(0).unwrap();
    assert!(session.supports_dm_wait(0));
    session.use_hart(1).unwrap();
    assert_eq!(session.cached_hart_xlen_bytes(1), Some(8));
    assert!(!session.supports_dm_wait(1));
    assert_eq!(
        sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(),
        [6, 0x1c, 6, 6]
    );
}

#[test]
fn wrong_hart_is_rejected_without_publishing_a_stop() {
    let (session, sent) = dm_session(2, vec![dm_reply(1, 0x1100)]);
    let (mut engine, events) = engine(session);
    engine.last_halted.insert(0, false);
    events.request_stop_registers();
    assert!(engine.poll_debug_hart(0).is_err());
    assert!(!engine.core_session.supports_dm_wait(0));
    assert!(events.try_recv().is_err());
    assert_eq!(sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(), [0x3e]);
}

#[test]
fn expedited_peer_hit_halts_others_and_restores_command_selection() {
    let (mut session, sent) = dm_session(
        2,
        vec![
            hart(6, true),
            one_register(0x40001105),
            hart(6, true),
            hart(6, true),
            dm_reply(1, 0x1100),
            hart(6, false),
            hart(8, true),
            hart(6, true),
            hart(6, true),
        ],
    );
    session.use_hart(1).unwrap();
    session.target_xlen().unwrap();
    session.use_hart(0).unwrap();
    let (mut engine, events) = engine(session);
    engine.harts = vec![0, 1];
    engine.last_halted.extend([(0, false), (1, false)]);
    events.request_stop_registers();
    engine.poll_stop_state();
    assert_eq!(
        sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(),
        [6, 0x1c, 6, 6, 0x3e, 6, 8, 6, 6]
    );
    let (event, regs) = events.recv_with_registers().unwrap();
    assert!(matches!(event,EventKind::Stopped(stop) if stop.hart==1 && stop.pc==Some(0x1100)));
    assert_eq!(regs.unwrap()[0], 0x1100);
    assert!(events.try_recv().is_err());
    assert!(engine.last_halted[&0] && engine.last_halted[&1]);
    assert!(engine.core_session.supports_dm_wait(0));
    assert!(engine.stop_snapshot().unwrap().stop.is_none());
}

#[test]
fn capture_failure_keeps_the_halt_without_register_replay() {
    let mut failed = dm_reply(0, 0x1000);
    failed.truncate(13);
    failed[12] = 8;
    let (session, sent) = dm_session(1, vec![failed]);
    let (mut engine, events) = engine(session);
    engine.last_halted.insert(0, false);
    events.request_stop_registers();
    engine.poll_stop_state();
    assert_eq!(sent.try_iter().map(|p| p[0]).collect::<Vec<_>>(), [0x3e]);
    let (event, regs) = events.recv_with_registers().unwrap();
    assert!(matches!(event, EventKind::Stopped(s) if s.pc.is_none()));
    assert!(regs.is_none());
}

#[test]
fn arm_point_ledger_is_scoped_to_ap_and_follows_removal_and_reset() {
    use probex_core::{ArmNativeOp, ArmPointKind};
    let receipt = |action, token: u32, detail| {
        let mut data = vec![0; 34];
        data[0] = 14;
        data[2] = action;
        data[6..10].copy_from_slice(&token.to_le_bytes());
        data[30] = detail;
        if action == 1 {
            data[5] = 4;
            data[21] = 2;
        } // DHCSR.S_RESET_ST
        data
    };
    let (mut engine, _) = engine(opened(vec![
        vec![14, 0, 1, 2, 4, 10, 254, 3, 0, 0],
        receipt(7, 1, 1),
        {
            let mut dirty = receipt(7, 2, 3);
            dirty[3] = probex_core::FirmwareStatus::IoFault as u8;
            dirty[4] = dirty[3];
            dirty
        },
        {
            let mut failed = receipt(8, 3, 3);
            failed[3] = probex_core::FirmwareStatus::Unavailable as u8;
            failed[4] = failed[3];
            failed
        },
        {
            let mut gone = receipt(8, 4, 0);
            gone[3] = probex_core::FirmwareStatus::Unavailable as u8;
            gone
        },
        receipt(1, 0, 0),
    ]));
    engine.mode = super::SessionMode::ArmSwd;
    let issue = |engine: &mut SessionEngine, ap, op| {
        let (respond_to, rx) = std::sync::mpsc::sync_channel(1);
        assert!(engine
            .handle_extension(super::EngineCommand::ArmNativeCommand {
                clock_hz: 1000000,
                ap,
                op,
                respond_to
            })
            .is_none());
        rx.recv().unwrap().unwrap()
    };
    for (ap, kind) in [(0, ArmPointKind::Execute), (1, ArmPointKind::Write)] {
        issue(
            &mut engine,
            ap,
            ArmNativeOp::Install {
                kind,
                address: 0x2000,
                size: 2,
            },
        );
    }
    assert_eq!(engine.arm_points.len(), 2);
    assert!(engine.arm_points[&(1, 2)].cleanup_required);
    issue(&mut engine, 1, ArmNativeOp::Remove { point_id: 2 });
    assert_eq!(engine.arm_points.len(), 2);
    issue(&mut engine, 0, ArmNativeOp::Remove { point_id: 1 });
    assert_eq!(engine.arm_points.len(), 1);
    assert_eq!(
        engine.arm_points[&(1, 2)].kind,
        probex_proto::BreakpointKind::WatchWrite
    );
    issue(&mut engine, 1, ArmNativeOp::Snapshot);
    assert!(engine.arm_points.is_empty());
}

#[test]
fn arm_fault_capture_guards_both_sides_of_scb_read() {
    let snapshot = |id, part: u32| {
        let mut data = vec![0; 34];
        data[0] = 14;
        data[2] = 1;
        data[5] = 4;
        data[10..14].copy_from_slice(&(part << 4).to_le_bytes());
        data[14] = id;
        data[20] = 2;
        data
    };
    for (part, pre, post) in [(0xc24, 7, 7), (0xc24, 8, 7), (0xc24, 7, 8), (0xc60, 7, 7)] {
        let batch = |count: u8| {
            let mut data = vec![9, 0, count];
            data.resize(3 + 5 * usize::from(count), 0);
            data
        };
        let mut replies = vec![
            hello(),
            vec![14, 0, 1, 2, 4, 10, 254, 3, 0, 0],
            snapshot(7, part),
            batch(16),
            batch(4),
        ];
        if part == 0xc24 {
            replies.push(snapshot(pre, part));
            if pre == 7 {
                let mut words = vec![3, 0];
                words.extend((1u32..=6).flat_map(u32::to_le_bytes));
                replies.extend([words, snapshot(post, part)]);
            }
        }
        let (wire, sent) = Scripted::recording(replies);
        let mut session = Session::new(Box::new(wire));
        session.init().unwrap();
        let (mut engine, _) = engine(session);
        engine.mode = super::SessionMode::ArmSwd;
        let (respond_to, rx) = std::sync::mpsc::sync_channel(1);
        assert!(engine
            .handle_extension(super::EngineCommand::ArmNativeCapture {
                clock_hz: 1000000,
                ap: 1,
                op: probex_core::ArmNativeOp::Snapshot,
                after: 0,
                fault: true,
                respond_to
            })
            .is_none());
        let (receipt, context) = rx.recv().unwrap().unwrap();
        assert_eq!(receipt.stop_id, Some(7));
        let reads: Vec<_> = sent.try_iter().filter(|p| p[0] == 3).collect();
        assert_eq!(reads.len(), usize::from(part == 0xc24 && pre == 7));
        if let Some(read) = reads.first() {
            assert_eq!(read[5..9], 0xe000_ed28u32.to_le_bytes());
        }
        let context = context.unwrap();
        if pre != 7 || post != 7 {
            assert!(context.is_err());
        } else {
            assert_eq!(
                context.unwrap().fault,
                (part == 0xc24).then_some([1, 2, 3, 4, 5, 6])
            );
        }
    }
}
