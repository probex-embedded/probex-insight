// SPDX-License-Identifier: BSD-3-Clause

//! Bytes in, bytes out, and the state that only makes sense while both happen.
//!
//! ## Two things are being waited for, so this is a select
//!
//! An RSP request and the daemon's event stream both have to be noticed, and
//! the order they are written in matters: a loop that read the socket and *then*
//! the events would leave an `0x03` stuck behind a suspended `vCont;c` for as
//! long as the target kept running - which is precisely when the user presses
//! it. So two reader threads feed one channel and the loop takes whichever
//! arrives.
//!
//! **Neither reader interprets anything.** The socket reader decodes frames;
//! the event reader turns JSON into `EventKind`. Deciding what a packet *means*
//! happens in one place, on one thread, which is also the only place that
//! writes to the socket.
//!
//! ## Responses are suspended, not forwarded
//!
//! `c` and `vCont;c` do not have an answer until the target stops. The reply is
//! held until an event says it has, and an `0x03` that arrives in the meantime
//! answers *that* request rather than getting a reply of its own - a bare
//! `T02` with nothing outstanding would be a packet GDB never asked for, and it
//! would read it as the answer to its previous command and be one reply behind
//! for the rest of the session.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{mpsc, Arc, Mutex};

use probex_proto::{EventKind, IpcRequest, IpcResponse};
use probex_runtime::EventStream;

use crate::commands::{handle, Handled};
use crate::session::Session;
use crate::stopmap;

/// What the readers hand to the loop.
#[allow(clippy::large_enum_variant)]
enum From {
    /// A decoded packet payload.
    Packet(Vec<u8>),
    /// A bare `0x03`.
    Interrupt,
    /// The peer sent `-`: send the last reply again.
    Nak,
    /// The peer went away.
    Closed,
    /// One event from the daemon.
    Event(EventKind, Option<[u32; 8]>),
    /// The event stream ended.
    EventsEnded,
    /// The event stream could not be read.
    EventsFailed(String),
    /// A request the loop sent on a thread of its own has been answered.
    Answered {
        awaiting: Awaiting,
        result: Result<IpcResponse, probex_proto::ClientError>,
    },
}

/// Which long poll an answer belongs to.
///
/// Both are requests whose *reply* is not the thing being waited for: a resume
/// is answered by the `Stopped` event, and an `0x03`'s halt is too. They are
/// distinguished only because a refusal of the first has to be reported to the
/// client and a refusal of the second does not - the interrupt has no reply of
/// its own to fail (§6.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Awaiting {
    Resume,
    Halt,
}

/// Why a connection ended.
#[derive(Debug)]
pub enum Ended {
    /// The client went away.
    PeerClosed,
    /// The daemon's event stream ended, so there is no longer a way to learn
    /// that the target stopped - and a server that cannot answer `vCont;c` is
    /// worse than one that says it is leaving.
    EventsGone(String),
    /// The client sent something this layer cannot recover from.
    Protocol(String),
}

/// Serve one RSP client until it goes away.
/// Whether a `Stopped` event is the consequence of the last resume.
///
/// **RSP has no request ids.** Its discipline is one outstanding request at a
/// time and the reply is whatever comes next, so a server that answers `c` out
/// of an event queue has to decide *which* event answers it - and the protocol
/// offers nothing to decide with. The daemon's `at` stamp is the correlator:
/// every event carries monotonic nanoseconds-since-daemon-start, and the reply
/// to a resume carries the stamp of the event that resume produced.
///
/// **A stop older than that stamp cannot be the answer to it**, which is a
/// total order rather than a heuristic. Before the first resume there is
/// nothing to compare against and every stop is news.
///
/// This is not belt-and-braces for a race that cannot happen. It was measured:
/// the daemon produced its attach-time stop, this server subscribed a few
/// milliseconds later, the publisher reached the event in between, and the
/// server answered GDB's first `continue` with a stop from before the resume.
/// GDB reported `Program received signal SIGTRAP` at a pc the target had
/// already left. Deciding by arrival order is what allowed that; the stamp is
/// what makes it impossible.
fn stop_answers_resume(stamp: Option<u64>, stop_at: u64) -> bool {
    stamp.is_none_or(|stamp| stop_at >= stamp)
}

/// One event subscription belongs to the shared debugger, not to each port.
#[derive(Clone)]
pub struct SharedEvents(Arc<Mutex<EventRoute>>);
#[derive(Default)]
struct EventRoute {
    tx: Option<mpsc::Sender<From>>,
    ended: Option<String>,
}
struct EventRouteGuard(SharedEvents);
impl Drop for EventRouteGuard {
    fn drop(&mut self) {
        self.0 .0.lock().unwrap().tx = None;
    }
}
impl SharedEvents {
    pub fn new(stream: EventStream) -> Self {
        let route = Self(Arc::new(Mutex::new(EventRoute::default())));
        let reader = route.clone();
        std::thread::spawn(move || {
            read_events_to(stream, move |item| {
                let mut route = reader.0.lock().unwrap();
                match &item {
                    From::EventsEnded => route.ended = Some("event stream ended".into()),
                    From::EventsFailed(why) => route.ended = Some(why.clone()),
                    _ => {}
                }
                if let Some(tx) = &route.tx {
                    let _ = tx.send(item);
                }
                true
            })
        });
        route
    }
    fn attach(&self, tx: mpsc::Sender<From>) -> EventRouteGuard {
        let mut route = self.0.lock().unwrap();
        if let Some(why) = &route.ended {
            let _ = tx.send(From::EventsFailed(why.clone()));
        }
        route.tx = Some(tx);
        EventRouteGuard(self.clone())
    }
}
enum EventInput {
    Owned(EventStream),
    Shared(SharedEvents),
}
pub fn serve(stream: TcpStream, mut session: Session, events: EventStream) -> Ended {
    serve_inner(stream, &mut session, EventInput::Owned(events))
}
pub fn serve_shared(stream: TcpStream, session: &mut Session, events: SharedEvents) -> Ended {
    let close = stream.try_clone().ok();
    let ended = serve_inner(stream, session, EventInput::Shared(events));
    if let Some(stream) = close {
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }
    ended
}

// In ACK mode '+' and the reply are separate writes. Nagle can hold the
// reply until the client sends a delayed TCP ACK for the first write.
fn prepare_reader(stream: &TcpStream) -> std::io::Result<TcpStream> {
    stream.set_nodelay(true)?;
    stream.try_clone()
}

fn serve_inner(stream: TcpStream, session: &mut Session, events: EventInput) -> Ended {
    let (tx, rx) = mpsc::channel::<From>();

    let reader_socket = match prepare_reader(&stream) {
        Ok(clone) => clone,
        Err(error) => return Ended::Protocol(format!("could not prepare the socket: {error}")),
    };
    {
        let tx = tx.clone();
        std::thread::spawn(move || read_packets(reader_socket, tx));
    }
    let _route = match events {
        EventInput::Owned(events) => {
            let tx = tx.clone();
            std::thread::spawn(move || read_events(events, tx));
            None
        }
        EventInput::Shared(events) => Some(events.attach(tx.clone())),
    };

    let mut writer = stream;
    let mut last_reply = String::new();
    let mut no_ack = false;
    let mut last_stop: Option<probex_proto::StopEvent> = None;

    // Whether the next command that resumes should be answered when the target
    // stops rather than now.
    let mut suspended: Option<Vec<u8>> = None;

    // **Whether the reply that is owed is for an interrupt rather than for a
    // stop.** §6.3: an `0x03` does not get a reply of its own - it answers the
    // request that was already waiting - and the signal is what tells GDB the
    // user asked for this rather than the program arriving somewhere. Losing
    // that distinction turns every Ctrl-C into "your program hit something".
    let mut interrupted = false;

    /*
     * **How long a suspended reply may wait before somebody is told.**
     *
     * §6.3 says: wait longer than `3 x event_poll_interval + stop_timeout` with
     * no event and the daemon is gone - close the connection, with a typed
     * reason in the log. Its stated purpose is that a stuck daemon must not
     * leave the user looking at a debugger that does nothing, with an empty log.
     *
     * **Taken literally the rule cannot work, and building it is how that
     * showed up.** A `continue` on a target that keeps running produces one
     * `Resumed` event and then silence - not because anything is wrong, but
     * because the target has not stopped. On the §9.1 defaults the bound is
     * 1.3 seconds, so every `continue` longer than that would be closed as a
     * dead daemon - which is every `continue`.
     *
     * So the purpose is served without the damage: the wait is unbounded, and
     * silence past the bound is *reported*. The liveness signal that actually
     * exists is the event socket - when the daemon goes away it closes, and the
     * reader says so with a reason (see `From::EventsEnded`). A daemon that is
     * alive but wedged is indistinguishable from a running target on any RSP
     * server, and pretending a timer can tell them apart would make the common
     * case fail to catch the rare one.
     *
     * `event_poll_interval` is not in the session's `status`, so this uses the
     * §9.1 default. A session configured with a longer one would be warned
     * about sooner than it needs to be - which costs a log line rather than a
     * session.
     */
    const EVENT_POLL_INTERVAL_MS: u64 = 100;
    const DEFAULT_STOP_TIMEOUT_MS: u64 = 1_000;
    let quiet_bound =
        std::time::Duration::from_millis(3 * EVENT_POLL_INTERVAL_MS + DEFAULT_STOP_TIMEOUT_MS);
    let mut warned_quiet = false;
    // **The one slot section 6.3 asks for.** A packet that arrives while a reply is
    // outstanding waits here rather than jumping the queue.
    let mut held: Option<Vec<u8>> = None;

    loop {
        let item = if suspended.is_some() {
            match rx.recv_timeout(quiet_bound) {
                Ok(item) => {
                    warned_quiet = false;
                    item
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // **Reported, not acted on.** The suspended packet is still
                    // not answered - inventing a failure for it would tell GDB
                    // the target stopped when it did not - and the session is
                    // not closed, because the likeliest reason for the silence
                    // is that the target is running.
                    if !warned_quiet {
                        eprintln!(
                            "no event for {quiet_bound:?} while a reply is suspended. The target \
                             may simply be running; if GDB is also unresponsive, the daemon is \
                             the place to look."
                        );
                        session
                            .last_error
                            .record_text(crate::errors::RspClass::Link, "quiet while suspended");
                        warned_quiet = true;
                    }
                    continue;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ended::PeerClosed,
            }
        } else {
            // **A packet that waited now runs**, after the reply it was waiting
            // for and in the order the client sent it.
            match held.take() {
                Some(payload) => From::Packet(payload),
                None => match rx.recv() {
                    Ok(item) => item,
                    Err(_) => return Ended::PeerClosed,
                },
            }
        };

        match item {
            From::Closed => return Ended::PeerClosed,
            From::EventsEnded => {
                return Ended::EventsGone("the daemon's event stream ended".to_string())
            }
            From::EventsFailed(why) => return Ended::EventsGone(why),

            From::Event(event, registers) => {
                // A stop answers a suspended command. Anything else is what it
                // is: `Resumed` and the invalidation notices do not reply to
                // anything.
                let EventKind::Stopped(stop) = &event else {
                    continue;
                };
                // **Only a stop that belongs to the resume it would answer.**
                // RSP has no request ids, so "the reply to `c`" is decided here
                // - and deciding it by arrival order was wrong, because an
                // event can reach this loop after the command it predates. The
                // daemon stamps every event, `Resumed { at }` carried that
                // stamp back, and a stop older than it is not this resume's.
                if !session.gdb_harts().contains(&stop.hart) {
                    continue;
                }
                if !stop_answers_resume(session.resume_stamp(), stop.at) {
                    continue;
                }
                last_stop = Some(stop.clone());
                session.follow_stopped_hart(stop.hart);
                {
                    if suspended.take().is_some() {
                        if let Err(error) = session.hook("AfterHalt", &[]) {
                            session
                                .last_error
                                .record_text(crate::errors::RspClass::General, error);
                            interrupted = false;
                            if write_reply(&mut writer, "E03", no_ack, &mut last_reply).is_err() {
                                return Ended::PeerClosed;
                            }
                            continue;
                        }
                        let mut reply = if interrupted {
                            stopmap::interrupt_reply(
                                stop,
                                session.registers().pc_regnum(),
                                session.registers().xlen_bytes(),
                            )
                        } else {
                            stopmap::stop_reply(
                                stop,
                                session.registers().pc_regnum(),
                                session.registers().xlen_bytes(),
                                &session.points,
                            )
                        };
                        if let Some(regs) = registers {
                            session
                                .registers()
                                .append_stop_registers(&mut reply, stop.pc, regs);
                        }
                        interrupted = false;
                        if write_reply(&mut writer, &reply, no_ack, &mut last_reply).is_err() {
                            return Ended::PeerClosed;
                        }
                        continue;
                    }
                }
                continue;
            }

            /*
             * **An answer to something the loop sent and did not wait for.**
             *
             * These are the requests whose reply is not the thing being waited
             * for: a resume is answered by the `Stopped` event, and an `0x03`'s
             * halt is too. What arrives here is only the *acknowledgement* -
             * the resume's stamp, or a refusal - and it arrives whenever the
             * daemon gets round to it, which for a daemon that has stopped
             * being scheduled is never. That is the whole point: the loop is
             * here, free to notice the silence and to end the connection when
             * the event socket closes, rather than inside a read.
             */
            From::Answered { awaiting, result } => {
                match (awaiting, result) {
                    // **The stamp, not a bare `Ok`.** It is what tells the
                    // suspended reply which later `Stopped` is the one it is
                    // waiting for; see `Session::resume_stamp`.
                    (Awaiting::Resume, Ok(IpcResponse::Resumed { at })) => {
                        session.note_resume_stamp(at);
                    }
                    // **A refusal, and the suspension has nothing to wait
                    // for.** Nothing is going to stop, so the reply goes out
                    // now - which is what the old synchronous shape bought by
                    // refusing to suspend at all, and it is bought here without
                    // blocking the loop to learn it.
                    (Awaiting::Resume, Ok(IpcResponse::Error { error })) => {
                        session.last_error.record(&error);
                        if suspended.take().is_some()
                            && write_reply(
                                &mut writer,
                                &crate::errors::reply(&error),
                                no_ack,
                                &mut last_reply,
                            )
                            .is_err()
                        {
                            return Ended::PeerClosed;
                        }
                    }
                    (Awaiting::Resume, Ok(_)) => {
                        session.last_error.record_text(
                            crate::errors::RspClass::Unsupported,
                            "a resume answered with something other than a resume",
                        );
                        if suspended.take().is_some()
                            && write_reply(&mut writer, "E01", no_ack, &mut last_reply).is_err()
                        {
                            return Ended::PeerClosed;
                        }
                    }
                    // **A transport failure is not a fabricated failure.** The
                    // link to the daemon is what is wrong, and §6.3's rule is
                    // about not inventing a *target* event. The suspension is
                    // abandoned because nothing can answer it now.
                    (Awaiting::Resume, Err(error)) => {
                        interrupted = false;
                        suspended = None;
                        session
                            .last_error
                            .record_text(crate::errors::RspClass::Link, error);
                        if write_reply(&mut writer, "E05", no_ack, &mut last_reply).is_err() {
                            return Ended::PeerClosed;
                        }
                    }
                    // The halt has no reply of its own (§6.3): the stop is
                    // what answers, and it arrives as an event. So a halt that
                    // was accepted is nothing to do here.
                    (Awaiting::Halt, Ok(_)) => {}
                    (Awaiting::Halt, Err(error)) => {
                        interrupted = false;
                        suspended = None;
                        session
                            .last_error
                            .record_text(crate::errors::RspClass::Link, error);
                        if write_reply(&mut writer, "E05", no_ack, &mut last_reply).is_err() {
                            return Ended::PeerClosed;
                        }
                    }
                }
                continue;
            }

            From::Nak => {
                // RSP's meaning: send the last reply again. **Not** "cancel
                // whatever is happening" - the component this replaces read it
                // that way because it had a monitor command that waited a long
                // time, and the closed set here has none.
                if !last_reply.is_empty() && write_raw(&mut writer, &last_reply, no_ack).is_err() {
                    return Ended::PeerClosed;
                }
                continue;
            }

            From::Interrupt => {
                if suspended.is_none() {
                    // Nothing is waiting for a reply, so there is nothing this
                    // byte could be the answer to. Discarding it is the only
                    // safe handling; see the module doc.
                    continue;
                }
                // **The suspension stays.** The reply is still owed - to the
                // request that was already waiting - and it is the `Stopped`
                // event below that sends it. Taking the suspension here was the
                // bug this comment is paid for: the halt worked, the event
                // arrived, and nobody was waiting for it, so the interrupt
                // looked exactly like a server that had stopped answering.
                interrupted = true;
                // **Also a long poll, and also sent off the loop.** The halt is
                // answered by the same `Stopped` event the resume is, so
                // waiting for its reply here has the same defect: a loop that
                // cannot see the daemon go quiet. §6.3 asks the halt to be sent
                // and the *event* to be waited for; this is that, literally.
                let tx = tx.clone();
                session.ask_off_loop(
                    IpcRequest::Halt {
                        session: session.id(),
                    },
                    move |result| {
                        let _ = tx.send(From::Answered {
                            awaiting: Awaiting::Halt,
                            result,
                        });
                    },
                );
                continue;
            }

            From::Packet(payload) => {
                /*
                 * **Acknowledge it before answering it.**
                 *
                 * In ack mode the *receiver* acknowledges, and a server that
                 * only ever replies leaves GDB with nothing confirming its
                 * packet arrived - so it sends it again, and again, until it
                 * gives up. The symptom is a debugger that appears to repeat
                 * itself and then disconnect, with the server's log showing
                 * every packet answered correctly.
                 */
                if !no_ack
                    && writer
                        .write_all(b"+")
                        .and_then(|()| writer.flush())
                        .is_err()
                {
                    return Ended::PeerClosed;
                }

                /*
                 * **One slot, while a reply is outstanding.**
                 *
                 * §6.3: a packet that arrives while a reply is suspended waits
                 * in a single-slot buffer and runs *after* that reply has gone
                 * out. **Executing it here - which is what this did - writes a
                 * reply before the one that is owed**, and GDB reads the early
                 * one as the answer to its `continue`: every later reply is then
                 * one behind, and what the user sees is a debugger reporting the
                 * wrong stop. G8 names that failure as "a reply too few, or a
                 * reply too many", and the criterion is that the count of
                 * packets to replies stays one apiece.
                 *
                 * **The slot is one deep by design**, and a second packet while
                 * it is full is refused - with an empty reply, which is how RSP
                 * refuses anything it will not do. That keeps the count at one
                 * apiece rather than trading a double reply for a missing one.
                 *
                 * The acknowledgement is still sent on receipt, before the
                 * packet is held: in ack mode `+` means "I have it", and a
                 * client that did not get one would send it again.
                 */
                if suspended.is_some() {
                    if held.is_some() {
                        if write_reply(&mut writer, "", no_ack, &mut last_reply).is_err() {
                            return Ended::PeerClosed;
                        }
                    } else {
                        held = Some(payload);
                    }
                    continue;
                }

                let summary = activity_summary(&payload);
                let level = if payload.starts_with(b"qRcmd")
                    || payload == b"c"
                    || payload == b"s"
                    || payload.starts_with(b"vCont")
                {
                    "info"
                } else {
                    "debug"
                };
                session.report_activity(level, "request", &summary);
                let handled = handle(&payload, session, &mut last_stop);
                if let Handled::Reply(reply) = &handled {
                    if reply.starts_with('E') {
                        session.report_activity("error", "target", &format!("{summary}: {reply}"));
                    }
                }
                match handled {
                    Handled::Reply(text) => {
                        if write_reply(&mut writer, &text, no_ack, &mut last_reply).is_err() {
                            return Ended::PeerClosed;
                        }
                    }
                    Handled::ReplyAll(replies) => {
                        if replies.last().is_some_and(|reply| reply.starts_with('E')) {
                            let reason = replies
                                .iter()
                                .filter_map(|s| s.strip_prefix('O'))
                                .filter_map(|s| crate::monitor::decode_hex(s).ok())
                                .collect::<String>();
                            session.report_activity(
                                "error",
                                "target",
                                &format!("{summary}: {reason}"),
                            );
                        }
                        for text in replies {
                            if write_reply(&mut writer, &text, no_ack, &mut last_reply).is_err() {
                                return Ended::PeerClosed;
                            }
                        }
                    }
                    Handled::Suspend(request) => {
                        // The reply is not due yet. The request is remembered
                        // so that an `0x03` has something to answer.
                        suspended = Some(payload.clone());
                        // **Sent, not waited for.** The answer is the event
                        // that says the target stopped, and it may be minutes
                        // away - waiting for it here would be waiting inside
                        // the loop that is supposed to notice the waiting.
                        let tx = tx.clone();
                        session.ask_off_loop(request, move |result| {
                            let _ = tx.send(From::Answered {
                                awaiting: Awaiting::Resume,
                                result,
                            });
                        });
                    }
                    Handled::NoAck => {
                        no_ack = true;
                        if write_reply(&mut writer, "OK", no_ack, &mut last_reply).is_err() {
                            return Ended::PeerClosed;
                        }
                    }
                    Handled::Detach => {
                        if let Err(error) = if payload.starts_with(b"D") {
                            session.debugger_detach()
                        } else {
                            Ok(())
                        } {
                            session.report_activity("error", "target", &error);
                            let _ = write_reply(&mut writer, "E03", no_ack, &mut last_reply);
                            continue;
                        }
                        let _ = write_reply(&mut writer, "OK", no_ack, &mut last_reply);
                        return Ended::PeerClosed;
                    }
                }
            }
        }
    }
}

fn read_packets(mut socket: TcpStream, tx: mpsc::Sender<From>) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let read = match socket.read(&mut chunk) {
            Ok(0) | Err(_) => {
                let _ = tx.send(From::Closed);
                return;
            }
            Ok(read) => read,
        };
        buffer.extend_from_slice(&chunk[..read]);

        loop {
            match rsp::decode(&buffer) {
                Ok(Some((decoded, used))) => {
                    buffer.drain(..used);
                    let item = match decoded {
                        rsp::Decoded::Packet(payload) => From::Packet(payload),
                        rsp::Decoded::Interrupt => From::Interrupt,
                        rsp::Decoded::Ack => continue,
                        rsp::Decoded::Nak => From::Nak,
                    };
                    if tx.send(item).is_err() {
                        return;
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    // A bad checksum is answered by asking for it again, which
                    // is what `-` means. The bytes are dropped either way: the
                    // frame was complete, so there is nothing to resynchronise.
                    buffer.clear();
                    if tx.send(From::Nak).is_err() {
                        return;
                    }
                    break;
                }
            }
        }
    }
}

fn read_events(stream: EventStream, tx: mpsc::Sender<From>) {
    read_events_to(stream, move |event| tx.send(event).is_ok());
}
fn read_events_to(stream: EventStream, mut send: impl FnMut(From) -> bool) {
    loop {
        match stream.recv_with_registers() {
            Ok((event, registers)) => {
                if !send(From::Event(event, registers)) {
                    return;
                }
            }
            Err(_) => {
                send(From::EventsEnded);
                return;
            }
        }
    }
}

fn write_reply(
    writer: &mut TcpStream,
    text: &str,
    no_ack: bool,
    last: &mut String,
) -> std::io::Result<()> {
    *last = rsp::encode(text.as_bytes())
        .iter()
        .map(|byte| *byte as char)
        .collect();
    write_raw(writer, last, no_ack)
}

fn write_raw(writer: &mut TcpStream, framed: &str, no_ack: bool) -> std::io::Result<()> {
    // With acknowledgements off, `+` and `-` are neither sent nor expected in
    // either direction. Sending one anyway leaves the peer reading it as the
    // start of a packet that never arrives.
    if !no_ack {
        // Nothing to do here: the reply itself is the packet. This branch exists
        // so the rule is stated where the writing happens rather than left to be
        // remembered.
    }
    writer.write_all(framed.as_bytes())?;
    writer.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rsp_writer_does_not_delay_replies_after_ack() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let _peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (writer, _) = listener.accept().unwrap();
        writer.set_nodelay(false).unwrap();
        let _reader = prepare_reader(&writer).unwrap();
        assert!(writer.nodelay().unwrap());
    }

    /// The rule the serve loop decides with. The `>=` is not slack: a *step*
    /// answers with the stamp of the very stop it produced, so that stop
    /// compares equal to its own stamp.
    #[test]
    fn a_stop_answers_a_resume_only_if_it_is_not_older() {
        assert!(stop_answers_resume(Some(100), 100), "the step's own stop");
        assert!(
            stop_answers_resume(Some(100), 101),
            "a stop after the resume"
        );
        assert!(!stop_answers_resume(Some(100), 99), "a stop from before it");
        assert!(
            stop_answers_resume(None, 1),
            "before any resume there is nothing to compare against"
        );
    }
}

/// Packet summaries deliberately omit register/memory/program payload bytes.
pub fn activity_summary(payload: &[u8]) -> String {
    let text = String::from_utf8_lossy(payload);
    if payload.starts_with(b"X")
        || payload.starts_with(b"M")
        || payload.starts_with(b"vFlashWrite:")
        || payload.starts_with(b"P")
        || payload.starts_with(b"G")
    {
        let redacted = if payload.starts_with(b"G") {
            "G"
        } else {
            &text
        };
        let prefix = redacted
            .split(':')
            .next()
            .unwrap_or("")
            .split('=')
            .next()
            .unwrap_or("");
        return format!(
            "{} [payload omitted, {} bytes]",
            prefix.chars().take(100).collect::<String>(),
            payload.len()
        );
    }
    if let Some(command) = text
        .strip_prefix("qRcmd,")
        .and_then(|s| crate::monitor::decode_hex(s).ok())
    {
        return format!(
            "monitor {}",
            command
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .take(160)
                .collect::<String>()
        );
    }
    text.chars().take(180).collect()
}

#[cfg(test)]
mod activity_tests {
    #[test]
    fn summaries_keep_commands_but_remove_payloads_and_control_characters() {
        for payload in [
            "Gdeadbeef",
            "P1=deadbeef",
            "M2000,4:deadbeef",
            "X2000,4:deadbeef",
            "vFlashWrite:80000000:deadbeef",
        ] {
            let summary = super::activity_summary(payload.as_bytes());
            assert!(!summary.contains("deadbeef"), "{summary}");
            assert!(summary.contains("omitted"));
        }
        assert_eq!(
            super::activity_summary(b"qRcmd,72657365742068616c74"),
            "monitor reset halt"
        );
        assert!(!super::activity_summary(b"qRcmd,61620a6364").contains('\n'));
    }
}
