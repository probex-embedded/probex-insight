// SPDX-License-Identifier: BSD-3-Clause

//! What each packet means, and what it becomes on the daemon's side.
//!
//! **Split out of `wire` by the 800-line limit, and the seam is the one the
//! limit found.** `wire` is bytes and the state they arrive in: frames in,
//! frames out, and a reply that is owed but not yet due. This is the layer that
//! has to know what `m` is - and it is the only layer that knows anything about
//! RSP's vocabulary.
//!
//! The gdbserver design's module table folds this into `wire`, so this is a
//! ninth module where it listed eight. The responsibilities are unchanged; what
//! is different is that they are written down in two files instead of one, and
//! that is the smaller deviation of the two available.
//!
//! ## The three shapes of "no"
//!
//! RSP has no single way to refuse, and using the wrong one makes GDB proceed
//! on an assumption that is false:
//!
//! * **unknown packet name** -> an empty reply. This is the protocol's
//!   convention, and `E nn` here would claim a capability this server does not
//!   have: it means "I know this and it failed".
//! * **known and not supported** -> an empty reply, for the same reason.
//! * **supported and failed this time** -> `E nn`, with the typed reason kept
//!   for `monitor last-error`.

use crate::script_host::ScriptSessionExt;
use probex_proto::{IpcRequest, IpcResponse, ResetDelay, ResetKind, ResetRequest};

use crate::errors::reply as error_reply;
use crate::monitor::{self, MonitorCommand};
use crate::session::Session;
use crate::stopmap;

/// The largest single read this server will serve.
///
/// `PacketSize` advertises 8192, so a hex-encoded reply carries 4096 bytes of
/// data - which lands inside the daemon's frame limit, so one `m` is one daemon
/// round trip and nothing has to be split here. **A larger request is refused
/// rather than truncated**: a short answer GDB believes is complete is worse
/// than an error it can see.
pub(crate) const MAX_READ: u32 = 4096;

/// What `qSupported` advertises.
///
/// Every entry is a promise something implements. `swbreak+` and `hwbreak+` in
/// particular are not decoration: **GDB only honours the `swbreak:` and
/// `hwbreak:` annotations on a stop reply if the capability was advertised**,
/// so advertising them is what makes the stop mapping visible at all - and not
/// advertising them would leave the annotation silently ignored, which looks
/// exactly like a server that reports nothing.
///
/// **`hwbreak+` is conditional, because it is a promise about the target.**
/// `capabilities()` drops it when the Debug Module reports no trigger slot,
/// which is the honest answer for a part that cannot take a hardware
/// breakpoint - otherwise GDB asks for one, the server refuses, and the user
/// sees a failure that the target had already told us about.
const CAPABILITIES: &str = "PacketSize=2000;QStartNoAckMode+;qXfer:features:read+;\
qXfer:memory-map:read+;qXfer:threads:read+;vContSupported+;swbreak+;hwbreak+";

/// `CAPABILITIES`, minus whatever the target says it cannot do.
///
/// **`swbreak+` is a promise too, and a subtler one.** A software breakpoint is
/// a patched `ebreak` followed by a `fence.i`, and both are Debug Module facts:
/// the patch needs a memory-write path (system bus, or the program buffer
/// standing in for it) and the fence needs two words of program buffer. A target
/// with neither can list a software breakpoint and never fire it — the failure
/// this workspace already paid for once, where the patch read back correctly and
/// the hart ran straight past it.
///
/// **And so is the memory map.** Without it GDB assumes everything is writable
/// RAM and programs flash with plain writes; the map is what tells it which
/// regions need `vFlash*`.
fn capabilities(session: &mut Session) -> String {
    let dm = session
        .description()
        .ok()
        .and_then(|description| description.dm);
    let mut advertised = capabilities_of(dm, session.has_memory_map());
    // A software breakpoint is a patch in memory every hart executes. Once
    // this session drives more than one, that promise is withdrawn; GDB then
    // asks for a hardware breakpoint instead of writing `ebreak` itself.
    if session.harts().len() > 1 {
        advertised = advertised.replace(";swbreak+", "");
    }
    advertised
}

/// The advertised set, given what the target can do.
///
/// Split from the session so the decision can be tested without one: this is the
/// part that has to be right, and it is a function of two facts.
fn capabilities_of(dm: Option<probex_proto::DmDescription>, has_map: bool) -> String {
    let mut advertised = CAPABILITIES.to_string();

    // **Two questions, and the description answers them directly.** This used to
    // do the arithmetic itself - program-buffer words against a capability bit,
    // trigger slots against a type mask - which meant this component, whose
    // whole job is to translate RSP into daemon calls, knew which debug-module
    // register carried each answer. §15 G12 forbids exactly that, and the gate
    // enforcing it caught the first version of this function.
    let (has_triggers, can_patch) = dm.map_or((false, false), |dm| {
        (dm.can_trigger_address, dm.can_patch_memory)
    });
    if !has_triggers {
        advertised = advertised.replace(";hwbreak+", "");
    }
    if !can_patch {
        advertised = advertised.replace(";swbreak+", "");
    }

    if !has_map {
        advertised = advertised.replace(";qXfer:memory-map:read+", "");
    }

    advertised
}

/// The thread id of hart 0.
///
/// §6.6 fixes the single-hart replies rather than leaving them to be derived:
/// a gate compares them. A declared set uses the same rule, `thread = hart + 1`,
/// so a session that drives only hart 0 still answers `m1` and `QC1`.
pub(crate) const THREAD_ID: u32 = 1;

pub(crate) fn thread_id(hart: u32) -> u32 {
    if hart == 0 {
        THREAD_ID
    } else {
        hart.saturating_add(1)
    }
}

/// A thread id on the wire is hexadecimal.
///
/// Hart 0 and hart 1 stay `1` and `2`, which is why the single-hart gate still
/// matches `m1` and `QC1`. Hart 9 is thread 10, and that has to be `a`: a
/// decimal `10` is what GDB reads as thread 16.
pub(crate) fn thread_token(hart: u32) -> String {
    format!("{:x}", thread_id(hart))
}

fn parse_thread_id(id: &str) -> Option<u32> {
    if id.is_empty() {
        return None;
    }
    u32::from_str_radix(id, 16).ok()
}

fn thread_list(harts: &[u32]) -> String {
    let ids: Vec<String> = harts.iter().copied().map(thread_token).collect();
    format!("m{}", ids.join(","))
}

/// Everything the closed packet set does.
///
/// **An unrecognised packet gets an empty reply, not an error.** That is RSP's
/// convention, and it is load-bearing: `E nn` means "I know this packet and it
/// failed", so answering an unknown query with one claims a capability this
/// server does not have. The third case - a packet this server *does* implement
/// and could not complete - is the only one that gets `E nn`.
pub(crate) fn handle(
    payload: &[u8],
    session: &mut Session,
    last_stop: &mut Option<probex_proto::StopEvent>,
) -> Handled {
    let text = String::from_utf8_lossy(payload);
    let (verb, rest) = split_packet(&text);

    match verb {
        "?" => Handled::Reply(current_stop(session, last_stop)),
        "qSupported" => Handled::Reply(capabilities(session)),
        "QStartNoAckMode" => Handled::NoAck,

        "g" => Handled::Reply(if let Some(reply) = read_all_registers(session) {
            reply
        } else {
            "E01".to_string()
        }),

        "p" => Handled::Reply(if let Some(reply) = read_one_register(session, rest) {
            reply
        } else {
            "E01".to_string()
        }),

        "P" => Handled::Reply(write_one_register(session, rest)),

        "m" => Handled::Reply(read_memory(session, rest)),
        "M" => Handled::Reply(write_memory_hex(session, rest)),
        // **The raw bytes, not the lossy string.** `text` above went through
        // `from_utf8_lossy`, which replaces every non-UTF-8 byte with U+FFFD -
        // so a binary write arrived here already destroyed, and the only sign
        // was a length that did not match. `X` exists precisely to carry bytes
        // a Rust `String` cannot.
        "X" => Handled::Reply(write_memory_binary(session, payload)),

        // `vCont?` asks which actions exist. Answering it with a `vCont` the
        // server then does not honour is worse than not advertising
        // `vContSupported+` at all.
        "vCont?" => Handled::Reply("vCont;c;s".to_string()),
        "c" | "vCont" => resume(session, rest, false),
        "s" => resume(session, rest, true),

        "qfThreadInfo" => Handled::Reply(thread_list(session.gdb_harts())),
        "qsThreadInfo" => Handled::Reply("l".to_string()),
        // **Alive, not selected.** GDB asks `T<id>` before it will switch to a
        // thread. An empty reply is "I do not know this packet", and GDB then
        // reports the thread as terminated, so hart 1 can be listed and still
        // be unreachable. The query must not change which hart is current.
        "T" => Handled::Reply(thread_alive(session, rest)),
        "qC" => Handled::Reply(format!("QC{}", thread_token(session.selected_hart()))),
        "qProbeXContext" => Handled::Reply(read_thread_context(session, rest)),
        // `Hg0`, `Hc-1`, `Hg1`: selecting a thread.
        //
        // **Three values, not "any number".** §6.6 fixes the set and says why:
        // GDB's own connect sequence sends `Hg0` and `Hc-1` rather than the
        // `Hg1` this server reports, so a server that accepted only its own id
        // would fail during the handshake, where it is hardest to see. The
        // converse matters as much and was wrong here: answering `OK` to `Hg7`
        // tells GDB a hart it never asked about exists, and GDB will then
        // believe a thread selection that selected nothing.
        //
        // An empty reply is RSP's way of saying "no such thing", which is what
        // this is - the same shape §4.3 gives an unknown name.
        verb if verb.starts_with("Hg") || verb.starts_with("Hc") => {
            select_thread(session, &verb[2..])
        }

        "qAttached" => Handled::Reply("1".to_string()),
        // **The exact shape GDB parses, which took a measurement to find.**
        // GDB's `qOffsets` reply is `Text=<hex>;Data=<hex>;Bss=<hex>` - bare
        // hex, no `0x`, and **no trailing semicolon**. Measured against GDB
        // 16.3 with a RISC-V target: the trailing `;` this used to send made
        // GDB warn "Target reported unsupported offsets", and `Text=0x0;...`
        // made it fail outright with "Invalid hex digit 120" (`x`). The values
        // are all zero because the daemon reports absolute addresses - there is
        // no relocation to apply - but the *form* is what GDB accepts or does
        // not, so it is written out literally rather than derived.
        "qOffsets" => Handled::Reply("Text=0;Data=0;Bss=0".to_string()),
        "qSymbol" => Handled::Reply("OK".to_string()),
        "vMustReplyEmpty" => Handled::Reply(String::new()),

        "vFlashErase" | "vFlashWrite" | "vFlashDone" if !session.flash_enabled => {
            session.last_error.record_text(
                crate::errors::RspClass::General,
                "Built-in flash programming is disabled; use an IDE flash algorithm",
            );
            Handled::Reply("E03".into())
        }
        "vFlashErase" => Handled::Reply(crate::flash::flash_erase(session, rest)),
        "vFlashWrite" => Handled::Reply(crate::flash::flash_write(session, payload)),
        "vFlashDone" if payload == b"vFlashDone" => {
            Handled::Reply(crate::flash::flash_done(session))
        }
        _ if payload.starts_with(b"vFlash") => Handled::Reply(session.flash.reject()),

        "D" | "k" => Handled::Detach,

        _ => {
            if let Some(reply) = qxfer_threads(session, rest) {
                return Handled::Reply(reply);
            }
            if let Some(reply) = qxfer_memory_map(session, rest) {
                return Handled::Reply(reply);
            }
            if let Some(reply) = qxfer(session, rest) {
                return Handled::Reply(reply);
            }
            // **`verb` is the name and `rest` is the argument**, and shadowing
            // one with the other here made every monitor command parse as the
            // empty string - which the parser answered with "`` is not one of
            // this server's monitor commands", naming nothing.
            if verb == "qRcmd" {
                return run_monitor(session, rest);
            }
            if let Some(reply) = breakpoint(session, verb, rest) {
                return Handled::Reply(reply);
            }
            // Unknown, or known and not implemented. Both are RSP's empty
            // reply; see this function's doc comment.
            Handled::Reply(String::new())
        }
    }
}

/// Split a packet into its verb and its argument.
///
/// **There is no single separator in RSP**, which is the thing to get right
/// here. `qSupported:x` and `vCont;c` use one, but `m20000000,4`, `P0=1` and
/// `p20` put the argument straight after a one-letter verb with nothing between
/// them - so splitting on punctuation alone reads `m20000000,4` as a verb of
/// its own name and answers a memory read with an empty reply.
///
/// `qRcmd` is the third shape: it separates with a comma.
fn split_packet(text: &str) -> (&str, &str) {
    let bytes = text.as_bytes();
    let Some(first) = bytes.first() else {
        return ("", "");
    };

    match first {
        // One-letter verbs with the argument attached.
        b'm' | b'M' | b'X' | b'p' | b'P' | b'T' => (&text[..1], &text[1..]),
        // Breakpoints are a letter and a type digit, then a comma.
        //
        // **The comma is the separator, and this function's contract is that
        // the separator is consumed** - the `_` arm below does exactly that for
        // `:` and `;`. Leaving it on the front of the argument made
        // `Z0,20000c,4` split into the address `""`, which does not parse, so
        // *every* `Z` and `z` fell through to the empty reply. GDB reads an
        // empty reply as "software-breakpoint is NOT supported", and it has a
        // fallback: it writes the `ebreak` into target memory itself.
        //
        // **That fallback is why this was invisible.** Breakpoints still
        // stopped the target, so the feature looked like it worked - while the
        // daemon's slot accounting and attribution were bypassed entirely, the
        // gdbserver's own table never learned the breakpoint existed (so the
        // `swbreak:` annotation had nothing to be right about), and the target
        // was left holding a patched instruction that no `z` would ever
        // restore. A working symptom on top of a wrong mechanism.
        b'Z' | b'z' if bytes.len() >= 2 => match text[2..].strip_prefix(',') {
            Some(rest) => (&text[..2], rest),
            None => (&text[..2], &text[2..]),
        },
        b'q' if text.starts_with("qRcmd") => match text.find(',') {
            Some(at) => (&text[..at], &text[at + 1..]),
            None => (text, ""),
        },
        _ => match text.find([':', ';']) {
            Some(at) => (&text[..at], &text[at + 1..]),
            None => (text, ""),
        },
    }
}

/// Read a live RV32 context in one batch. Bind the request to the thread
/// selected with Hg so a delayed request cannot display another hart's data.
fn read_thread_context(session: &mut Session, requested: &str) -> String {
    let hart = session.selected_hart();
    if session.registers().xlen_bytes() != 4 {
        return String::new();
    }
    if parse_thread_id(requested) != Some(thread_id(hart)) || !session.gdb_harts().contains(&hart) {
        return "E01".into();
    }
    let names = ["pc", "ra", "sp", "s0", "a0", "a1"].map(String::from);
    match session.ask(&IpcRequest::ReadRegistersBatch {
        session: session.id(),
        names: names.into(),
    }) {
        Ok(IpcResponse::Values { values }) if values.len() == 6 => {
            let mut result = format!("thread:{};", thread_token(hart));
            for value in values {
                result.push_str(&little_endian_hex(u64::from(value), 4));
            }
            result
        }
        Ok(IpcResponse::Error { error }) => {
            session.last_error.record(&error);
            error_reply(&error)
        }
        _ => "E01".into(),
    }
}

fn current_stop(session: &mut Session, last_stop: &Option<probex_proto::StopEvent>) -> String {
    if let Some(stop) = last_stop {
        return stopmap::stop_reply(
            stop,
            session.registers().pc_regnum(),
            session.registers().xlen_bytes(),
            &session.points,
        );
    }
    // Nothing has been observed yet. The attach halt produces an event, so this
    // is the window before it lands - and answering `T05` with no pc is honest:
    // the target *is* stopped, and this server does not yet know where.
    "T05".to_string()
}

/// `g`: the whole consecutive run, in as few round trips as the target allows.
///
/// **Split by feature, because a batch fails as a whole.** The daemon describes
/// the FPU block for every target - its own doc comment says a target without
/// an FPU reports those registers as unavailable per-access, which is a fact
/// about the target rather than a reason for the table to vary by board - and
/// that is exactly what happens here: a batch containing any FPR comes back
/// `IoFault` with the offending register named, and the GPRs in the same batch
/// are lost with it.
///
/// So asking for all 65 at once means 65 round trips instead of one on a
/// machine with no FPU, which §5.3 forbids for good reason. Per feature it is
/// two, and a feature that cannot be read at all is reported the way RSP
/// reports a register whose value is unknown: **`xx`**, one pair per byte.
///
/// That marker is not a placeholder for "zero". GDB distinguishes them, and a
/// zero here would put every floating-point register at 0.0 in the user's view
/// - a value the target never held.
fn read_all_registers(session: &mut Session) -> Option<String> {
    // Grouped by feature, in the order the description lists them.
    let mut features: Vec<String> = Vec::new();
    for register in session.registers().general_run() {
        if !features.contains(&register.feature) {
            features.push(register.feature.clone());
        }
    }

    let mut out = String::new();
    for feature in features {
        let names: Vec<String> = session
            .registers()
            .general_run()
            .iter()
            .filter(|register| register.feature == feature)
            .map(|register| register.name.clone())
            .collect();
        let widths: Vec<_> = session
            .registers()
            .general_run()
            .iter()
            .filter(|r| r.feature == feature)
            .map(|r| (r.bitsize / 8) as u8)
            .collect();
        let count = names.len();
        let wide = widths.iter().any(|&width| width > 4);

        let reply = session
            .ask(&if wide {
                IpcRequest::ReadRegistersWide {
                    session: session.id(),
                    names,
                }
            } else {
                IpcRequest::ReadRegistersBatch {
                    session: session.id(),
                    names,
                }
            })
            .ok()?;
        match reply {
            IpcResponse::Values { values } if values.len() == count => {
                for (value, width) in values.into_iter().zip(&widths) {
                    out.push_str(&little_endian_hex(u64::from(value), *width));
                }
            }
            IpcResponse::WideValues { values } if values.len() == count => {
                for (value, width) in values.into_iter().zip(&widths) {
                    out.push_str(&little_endian_hex(value, *width));
                }
            }
            IpcResponse::Error { error } => {
                // Unavailable, not failed: `g` covers the registers that exist,
                // and this one does not. The reason is kept for `last-error`,
                // because "why is my float register all x's" deserves an answer.
                session.last_error.record(&error);
                for width in &widths {
                    out.push_str(&"xx".repeat(usize::from(*width)));
                }
            }
            _ => return None,
        }
    }

    Some(out)
}

fn read_one_register(session: &mut Session, rest: &str) -> Option<String> {
    let regnum = u32::from_str_radix(rest.trim(), 16).ok()?;
    let description = session.registers().description_of(regnum)?;
    let bytes = (description.bitsize / 8) as u8;
    let name = description.name.clone();
    let reply = session
        .ask(&if bytes > 4 {
            IpcRequest::ReadRegistersWide {
                session: session.id(),
                names: vec![name],
            }
        } else {
            IpcRequest::ReadRegister {
                session: session.id(),
                name,
            }
        })
        .ok()?;
    match reply {
        IpcResponse::Value { value } => Some(little_endian_hex(u64::from(value), bytes)),
        IpcResponse::WideValues { values } if values.len() == 1 => {
            Some(little_endian_hex(values[0], bytes))
        }
        IpcResponse::Error { error } => {
            session.last_error.record(&error);
            Some(error_reply(&error))
        }
        _ => None,
    }
}

fn write_one_register(session: &mut Session, rest: &str) -> String {
    let Some((regnum, value)) = rest.split_once('=') else {
        return String::new();
    };
    let (Ok(regnum), Some(value)) = (
        u32::from_str_radix(regnum.trim(), 16),
        parse_little_endian(value),
    ) else {
        return "E01".to_string();
    };
    if session
        .registers()
        .description_of(regnum)
        .is_none_or(|r| r.bitsize > 32 || !r.writable)
    {
        return "E01".into();
    }
    let Some(name) = session.registers().name_of(regnum).map(str::to_string) else {
        return "E01".to_string();
    };
    match session.ask(&IpcRequest::WriteRegister {
        session: session.id(),
        name,
        value: value as u32,
    }) {
        Ok(IpcResponse::Ok) => "OK".to_string(),
        Ok(IpcResponse::Error { error }) => {
            session.last_error.record(&error);
            error_reply(&error)
        }
        _ => "E01".to_string(),
    }
}

fn read_memory(session: &mut Session, rest: &str) -> String {
    let Some((addr, len)) = rest.split_once(',') else {
        return String::new();
    };
    let (Ok(addr), Ok(len)) = (
        u32::from_str_radix(addr, 16),
        usize::from_str_radix(len, 16),
    ) else {
        return "E01".to_string();
    };
    if len as u32 > MAX_READ {
        // Refused, never truncated. A short answer GDB believes is complete is
        // the failure mode that has no symptom.
        session.last_error.record_text(
            crate::errors::RspClass::General,
            format!("read of {len} bytes exceeds {MAX_READ}"),
        );
        return "E01".to_string();
    }
    if let Err(error) = session.hook("HandleBeforeMemAccessRead", &[addr.into(), len as i64, 0]) {
        session
            .last_error
            .record_text(crate::errors::RspClass::General, error);
        return "E03".into();
    }
    match session.ask(&IpcRequest::ReadMemory {
        session: session.id(),
        addr,
        len: len as u32,
    }) {
        Ok(IpcResponse::Data { data }) => {
            if let Err(error) =
                session.hook("HandleAfterMemAccessRead", &[addr.into(), len as i64, 0])
            {
                session
                    .last_error
                    .record_text(crate::errors::RspClass::General, error);
                return "E03".into();
            }
            data.iter().map(|byte| format!("{byte:02x}")).collect()
        }
        Ok(IpcResponse::Error { error }) => {
            session.last_error.record(&error);
            error_reply(&error)
        }
        _ => "E01".to_string(),
    }
}

fn write_memory_hex(session: &mut Session, rest: &str) -> String {
    let Some((head, data)) = rest.split_once(':') else {
        return String::new();
    };
    let Some((addr, len)) = head.split_once(',') else {
        return String::new();
    };
    let (Ok(addr), Ok(len)) = (
        u32::from_str_radix(addr, 16),
        usize::from_str_radix(len, 16),
    ) else {
        return "E01".to_string();
    };
    let Some(bytes) = decode_hex(data) else {
        return "E01".to_string();
    };
    if bytes.len() != len {
        return "E01".to_string();
    }
    write_memory(session, addr, bytes)
}

/// `X` carries escaped binary, and **the length in the packet is the length
/// after unescaping** - which is why this takes the whole packet rather than a
/// pre-split prefix, and why it takes it as bytes.
fn write_memory_binary(session: &mut Session, payload: &[u8]) -> String {
    let Some(colon) = payload.iter().position(|byte| *byte == b':') else {
        return String::new();
    };
    // Skip the verb; the header up to the colon is ASCII by construction.
    if payload.first() != Some(&b'X') {
        return String::new();
    }
    let head = String::from_utf8_lossy(&payload[1..colon]);
    let data = &payload[colon + 1..];

    let Some((addr, len)) = head.split_once(',') else {
        return String::new();
    };
    let (Ok(addr), Ok(len)) = (
        u32::from_str_radix(addr, 16),
        usize::from_str_radix(len, 16),
    ) else {
        return "E01".to_string();
    };
    let Ok(bytes) = rsp::unescape(data) else {
        return "E01".to_string();
    };
    if bytes.len() != len {
        // Refused rather than written short: GDB's `load` is the caller, and a
        // partial write that answered `OK` would make it report a successful
        // load of an image that is not on the target.
        session.last_error.record_text(
            crate::errors::RspClass::General,
            format!("X declared {len} bytes and carried {}", bytes.len()),
        );
        return "E01".to_string();
    }
    write_memory(session, addr, bytes)
}

fn write_memory(session: &mut Session, addr: u32, data: Vec<u8>) -> String {
    let len = data.len() as u32;
    if let Err(error) = session.hook("HandleBeforeMemAccessWrite", &[addr.into(), len.into(), 0]) {
        session
            .last_error
            .record_text(crate::errors::RspClass::General, error);
        return "E03".into();
    }
    let request = IpcRequest::WriteMemory {
        session: session.id(),
        addr,
        len,
    };
    match session.ask_with_bulk(&request, &data) {
        Ok(IpcResponse::Ok) => {
            if let Err(error) =
                session.hook("HandleAfterMemAccessWrite", &[addr.into(), len.into(), 0])
            {
                session
                    .last_error
                    .record_text(crate::errors::RspClass::General, error);
                return "E03".into();
            }
            "OK".into()
        }
        Ok(IpcResponse::Error { error }) => {
            session.last_error.record(&error);
            error_reply(&error)
        }
        _ => "E01".to_string(),
    }
}

/// Ask the daemon to resume, and tell the loop to wait for the event.
///
/// **The request is built here and sent by the loop, on a thread of its own.**
/// It is not sent from here, because sending it from here means reading its
/// answer from here, and its answer is the whole time the target runs. See
/// `Session::client`: a loop blocked on that read cannot reach the bound §6.3
/// puts on silence, which is how a wedged daemon came to leave an empty log.
///
/// **The suspension no longer waits to hear that the daemon accepted.** It used
/// to, and the reason was good: a refused resume has nothing to wait for, so
/// suspending on one hangs GDB until the bound closes the connection with "the
/// daemon is not answering" - the wrong diagnosis of a refusal that was
/// reported correctly. Learning the refusal by waiting for it is what made that
/// trade, and the loop no longer has to make it: the answer arrives as an item
/// like any other, and a refusal is answered the moment it is known.
fn resume(session: &mut Session, rest: &str, step: bool) -> Handled {
    // `vCont;c` / `vCont;s` / `vCont;c:1`. The action is the first character of
    // the argument. A thread after the colon selects that hart first; no
    // thread, or thread 0 ("any"), keeps the hart already selected.
    let step = if rest.is_empty() {
        step
    } else {
        matches!(rest.as_bytes().first(), Some(b's' | b'S'))
    };
    if let Some(hart) = thread_argument(rest) {
        if let Some(refused) = select_declared(session, hart) {
            return refused;
        }
    }

    if let Err(error) = session.hook("BeforeGo", &[]) {
        return output_then_fail(&error);
    }
    Handled::Suspend(if step {
        IpcRequest::Step {
            session: session.id(),
            n: 1,
        }
    } else {
        IpcRequest::Resume {
            session: session.id(),
        }
    })
}

/// `qXfer:threads:read`, which is advertised and therefore owed.
///
/// **Advertising a capability and then answering it with nothing is a protocol
/// error, not a missing feature.** GDB reads the empty reply as a contradiction
/// and stops the connection - "conflicting enabled responses" - so a server
/// that does not implement this must not list it, and one that lists it must
/// send the document.
fn qxfer_threads(session: &Session, rest: &str) -> Option<String> {
    let rest = rest.strip_prefix("threads:read::")?;
    let (offset, length) = rest.split_once(',')?;
    let offset = usize::from_str_radix(offset.trim_ascii(), 16).ok()?;
    let length = usize::from_str_radix(length.trim_ascii(), 16).ok()?;

    let mut body = String::from("<?xml version=\"1.0\"?>\n<threads>\n");
    for hart in session.gdb_harts() {
        body.push_str(&format!(
            "  <thread id=\"{}\" name=\"hart {hart}\"/>\n",
            thread_token(*hart)
        ));
    }
    body.push_str("</threads>\n");
    Some(crate::registers::read_chunk(&body, offset, length))
}

/// `T<id>`: is this thread alive?
///
/// `OK` is a declared hart. `E01` is a thread this session does not drive, which
/// is what GDB reads as "dead". An empty reply is reserved for a packet this
/// server does not implement, and GDB treats that as dead too.
fn thread_alive(session: &Session, id: &str) -> String {
    let Some(thread) = parse_thread_id(id) else {
        return "E01".to_string();
    };
    if thread > 0 && session.gdb_harts().contains(&(thread - 1)) {
        "OK".to_string()
    } else {
        "E01".to_string()
    }
}

/// `Hg` / `Hc`. `0` and `-1` are "any" and "all"; they do not change which
/// hart is selected. Any other id has to name a declared hart.
fn select_thread(session: &mut Session, id: &str) -> Handled {
    if id == "0" || id == "-1" {
        return Handled::Reply("OK".to_string());
    }
    let Some(thread) = parse_thread_id(id) else {
        return Handled::Reply(String::new());
    };
    if thread == 0 {
        return Handled::Reply(String::new());
    }
    match select_declared(session, thread - 1) {
        Some(refused) => refused,
        None => Handled::Reply("OK".to_string()),
    }
}

/// The hart named by `vCont;c:1` (`rest` is `c:1`). Thread 0 means "any".
fn thread_argument(rest: &str) -> Option<u32> {
    let (_, id) = rest.split_once(':')?;
    let thread = parse_thread_id(id)?;
    if thread == 0 {
        None
    } else {
        Some(thread - 1)
    }
}

/// Select `hart` when it is not already current. `None` means the session is
/// on that hart. `Some` is the reply for a hart this session does not drive,
/// or for a daemon that refused the switch.
fn select_declared(session: &mut Session, hart: u32) -> Option<Handled> {
    if !session.gdb_harts().contains(&hart) {
        return Some(Handled::Reply(String::new()));
    }
    if session.selected_hart() == hart {
        return None;
    }
    match session.ask(&IpcRequest::SelectHart {
        session: session.id(),
        hart,
    }) {
        Ok(IpcResponse::Ok) => {
            session.note_selected(hart);
            None
        }
        Ok(IpcResponse::Error { error }) => {
            session.last_error.record(&error);
            Some(Handled::Reply(error_reply(&error)))
        }
        _ => Some(Handled::Reply("E01".to_string())),
    }
}

/// `qXfer:memory-map:read::offset,length` - **which addresses are flash**.
///
/// §4.3 listed this as unsupported. It cannot be, and the reason is inside the
/// design rather than outside it: §8 says GDB's `load` works by forwarding
/// `vFlash*` to the daemon's transaction, and **GDB only sends `vFlash*` for
/// addresses inside a region the server has described as `type="flash"`.** With
/// no memory map every address looks like RAM, `load` writes flash with `M`/`X`
/// - no erase, no program sequence - and on NOR that is not a failed load, it
///   is silent corruption. So §4.3's "不做" quietly deleted §8's guard, and the
///   `vFlash*` implementation was unreachable from the one path that was supposed
///   to use it.
///
/// **It is not a board-invariant document.** The regions come from the board
/// file with the reset profiles, because which addresses are flash is a fact
/// about the board - the same kind of fact, from the same qualified source.
///
/// The annex is empty here (`memory-map:read::`), which is what the protocol
/// specifies for this document; the two colons are not a typo.
fn qxfer_memory_map(session: &Session, rest: &str) -> Option<String> {
    let rest = rest.strip_prefix("memory-map:read::")?;
    let (offset, length) = rest.split_once(',')?;
    let offset = usize::from_str_radix(offset.trim_ascii(), 16).ok()?;
    let length = usize::from_str_radix(length.trim_ascii(), 16).ok()?;

    Some(crate::registers::read_chunk(
        &session.memory_map(),
        offset,
        length,
    ))
}

fn qxfer(session: &mut Session, rest: &str) -> Option<String> {
    // `qXfer:features:read:target.xml:offset,length`
    let rest = rest.strip_prefix("features:read:")?;
    let (name, range) = rest.split_once(':')?;
    if name != "target.xml" {
        return None;
    }
    let (offset, length) = range.split_once(',')?;
    let offset = usize::from_str_radix(offset.trim_ascii(), 16).ok()?;
    let length = usize::from_str_radix(length.trim_ascii(), 16).ok()?;

    let description = session.description().ok()?;
    let registers = {
        let current = session.registers();
        // The index was built from this same description at attach; re-rendering
        // goes through it so the XML and the lookups cannot disagree.
        let _ = current;
        crate::registers::Registers::new(&description).ok()?
    };
    let xml = registers.target_xml(&description);
    Some(crate::registers::read_chunk(&xml, offset, length))
}

fn breakpoint(session: &mut Session, verb: &str, rest: &str) -> Option<String> {
    let mut chars = verb.chars();
    let action = chars.next()?;
    if action != 'Z' && action != 'z' {
        return None;
    }
    let kind = crate::points::PointKind::from_digit(chars.next()? as u8)?;

    let (addr, _length) = rest.split_once(',')?;
    let addr = u32::from_str_radix(addr, 16).ok()?;

    // **A re-send is not a second breakpoint.** GDB asks again for a point it
    // has already installed, and the daemon holds one breakpoint per address -
    // so forwarding the repeat would turn it into a refusal. The server already
    // knows what is installed and answers from that.
    if action == 'Z' && session.points.contains(addr, kind) {
        return Some("OK".to_string());
    }

    if action == 'Z' && kind == crate::points::PointKind::Software && session.harts().len() > 1 {
        // An empty reply is the one GDB reads as "software breakpoints are
        // unsupported, so I will patch the instruction myself". That patch is
        // the thing this refusal exists to prevent, so the answer is an error.
        return Some("E01".to_string());
    }

    let kind_for_daemon = kind.daemon_kind();

    let request = if action == 'Z' {
        IpcRequest::SetBreakpoint {
            session: session.id(),
            kind: kind_for_daemon,
            addr,
        }
    } else {
        IpcRequest::ClearBreakpoint {
            session: session.id(),
            addr,
        }
    };

    match session.ask(&request) {
        Ok(IpcResponse::Ok) | Ok(IpcResponse::BreakpointId { .. }) => {
            if action == 'Z' {
                session.points.insert(addr, kind);
            } else {
                session.points.remove(addr, kind);
            }
            Some("OK".to_string())
        }
        Ok(IpcResponse::Error { error }) => {
            // **Reported, never absorbed.** GDB asked for a software breakpoint
            // in flash; if this answered `OK`, GDB would believe the patch is
            // there, the program would run straight past it, and the user would
            // be looking for a mistake in their own code.
            session.last_error.record(&error);
            Some(error_reply(&error))
        }
        _ => Some("E01".to_string()),
    }
}

fn run_monitor(session: &mut Session, rest: &str) -> Handled {
    let Ok(text) = monitor::decode_hex(rest) else {
        return Handled::Reply("E01".to_string());
    };

    let command = match monitor::parse(&text) {
        Ok(command) => command,
        Err(error) => {
            session
                .last_error
                .record_text(crate::errors::RspClass::Unsupported, &text);
            return output_then_fail(&format!("{error}\n"));
        }
    };

    match command {
        MonitorCommand::LastError => output(&format!("{}\n", session.last_error.text())),
        MonitorCommand::Status | MonitorCommand::Info => {
            let reply = session.ask(&IpcRequest::Status {
                session: session.id(),
            });
            match reply {
                Ok(IpcResponse::SessionState { state }) => {
                    let caps = if matches!(command, MonitorCommand::Info) {
                        session
                            .wch_capabilities()
                            .unwrap_or_else(|err| format!("capabilities unavailable: {err}"))
                    } else {
                        String::new()
                    };
                    output(&format!("{} {caps}\n{state:?}\n", session.link_summary()))
                }
                Ok(IpcResponse::Error { error }) => {
                    session.last_error.record(&error);
                    Handled::Reply(error_reply(&error))
                }
                _ => Handled::Reply("E01".to_string()),
            }
        }
        // §4.2: `reset halt` and `reset run` are `{ kind: Ndm, halt }` - the
        // halt axis is a flag, not a second kind.
        //
        // **On this board NDM is undrivable**, and that is not this component's
        // to paper over: the daemon fails it with the firmware's reason, and
        // `hil_12` asserts exactly that. A monitor command that quietly used a
        // different mechanism would answer with one the caller did not ask for.
        MonitorCommand::ResetHalt => reset(session, ResetKind::Ndm, true),
        MonitorCommand::ResetRun => reset(session, ResetKind::Ndm, false),
        MonitorCommand::ResetProfile(id) if id == "init" => match session.script.clone() {
            Some(script) => match session
                .hook("BeforeResetTarget", &[])
                .and_then(|_| script.run("PROBEX_ResetInit", session))
                .and_then(|_| session.hook("AfterResetTarget", &[]))
                .and_then(|_| session.require_halted())
                .and_then(|_| session.hook("AfterHalt", &[]))
            {
                Ok(()) => output("script reset-init completed; halted\n"),
                Err(e) => output_then_fail(&e),
            },
            None => output_then_fail("reset init requires a target script with PROBEX_ResetInit\n"),
        },
        MonitorCommand::ResetProfile(id) => {
            // **The profile lookup is this component's**, per §4.2: the id, its
            // class and the values a `SocWrite` writes are target knowledge,
            // and §3.5 keeps them out of the daemon. A name this build cannot
            // express is refused with the reason rather than rounded to the
            // nearest mechanism.
            match session.boards().expand(session.board(), &id, false) {
                Ok(request) => reset_request(session, request),
                Err(error) => {
                    session
                        .last_error
                        .record_text(crate::errors::RspClass::Unsupported, &error);
                    output_then_fail(&format!("{error}\n"))
                }
            }
        }
    }
}

/// Output text, then `OK` - RSP's monitor reply.
fn output(text: &str) -> Handled {
    Handled::ReplyAll(vec![
        format!("O{}", monitor::encode_hex(text)),
        "OK".to_string(),
    ])
}

/// Say why, then fail.
///
/// The text still goes out, because a bare `E03` is what makes a closed set
/// look broken rather than closed: the user cannot tell "this server does not
/// do that" from "this server is broken".
fn output_then_fail(text: &str) -> Handled {
    Handled::ReplyAll(vec![
        format!("O{}", monitor::encode_hex(text)),
        "E03".to_string(),
    ])
}

/// `reset halt` and `reset run`.
///
/// §4.2: the two axes are separate, so `halt` is a flag on the request and not
/// a second kind. The mechanism is NDM, which is the one that can halt.
fn reset(session: &mut Session, kind: ResetKind, halt: bool) -> Handled {
    reset_request(
        session,
        ResetRequest {
            kind,
            halt,
            delay: ResetDelay {
                min_ms: 0,
                default_ms: 50,
                max_ms: 5_000,
            },
            writes: Vec::new(),
            // `reset halt` is the NDM mechanism, which needs no private-TAP
            // geometry; the GPCR soft reset is reached through the profile.
            gpcr: None,
        },
    )
}

/// Send it, and **report the mechanism that actually ran**.
///
/// §4.2 and §3.5 both insist on this: a mechanism the target does not implement
/// degrades to another one, and `ResetOutcome.mechanism_used` is where that
/// shows up. Replying "OK" to a `Hart` reset that the firmware turned into an
/// NDM one is the same class of error as a wrong `hwbreak:` annotation - it
/// does not fail, it just tells the user something untrue about their target.
pub(crate) fn manual_reset(session: &mut Session, kind: ResetKind, halt: bool) -> Handled {
    reset_request_inner(
        session,
        ResetRequest {
            kind,
            halt,
            delay: ResetDelay {
                min_ms: 0,
                default_ms: 50,
                max_ms: 5000,
            },
            writes: Vec::new(),
            gpcr: None,
        },
        false,
    )
}
fn reset_request(session: &mut Session, request: ResetRequest) -> Handled {
    reset_request_inner(session, request, true)
}
fn reset_request_inner(
    session: &mut Session,
    request: ResetRequest,
    allow_script_reset: bool,
) -> Handled {
    if let Err(error) = session.hook("BeforeResetTarget", &[]) {
        return output_then_fail(&error);
    }
    if let Some(script) = session
        .script
        .clone()
        .filter(|s| allow_script_reset && s.has("ResetTarget"))
    {
        let result = (|| {
            script.run("ResetTarget", session)?;
            session.hook("AfterResetTarget", &[])?;
            session.require_halted()?;
            session.hook("AfterHalt", &[])?;
            if !request.halt {
                session.hook("BeforeGo", &[])?;
                match session.ask(&IpcRequest::Resume {
                    session: session.id(),
                }) {
                    Ok(IpcResponse::Resumed { at }) => session.note_resume_stamp(at),
                    other => return Err(format!("reset run resume: {other:?}")),
                }
            }
            Ok(())
        })();
        return match result {
            Ok(()) => output(if request.halt {
                "script ResetTarget completed; halted\n"
            } else {
                "script ResetTarget completed; running\n"
            }),
            Err(error) => output_then_fail(&error),
        };
    }
    let asked = request.kind;
    let resume_after_hooks = !request.halt
        && session
            .script
            .as_ref()
            .is_some_and(|s| s.has("AfterResetTarget") || s.has("AfterHalt") || s.has("BeforeGo"));
    let mut request = request;
    if resume_after_hooks {
        request.halt = true;
    }
    match session.ask(&IpcRequest::Reset {
        session: session.id(),
        request,
    }) {
        Ok(IpcResponse::ResetOutcome { outcome }) => {
            if let Err(error) = session.hook("AfterResetTarget", &[]) {
                return output_then_fail(&error);
            }
            if outcome.halted {
                if let Err(error) = session.hook("AfterHalt", &[]) {
                    return output_then_fail(&error);
                }
            }
            if resume_after_hooks {
                if let Err(error) = session
                    .require_halted()
                    .and_then(|_| session.hook("BeforeGo", &[]))
                {
                    return output_then_fail(&error);
                }
                match session.ask(&IpcRequest::Resume {
                    session: session.id(),
                }) {
                    Ok(IpcResponse::Resumed { at }) => session.note_resume_stamp(at),
                    other => return output_then_fail(&format!("reset run resume: {other:?}")),
                }
            }
            let mut text = format!("reset used {:?}", outcome.mechanism_used);
            if outcome.mechanism_used != asked {
                text.push_str(&format!(
                    ", not the {asked:?} that was asked for - the target does not \
                     implement that one"
                ));
            }
            text.push_str(if outcome.halted && !resume_after_hooks {
                "; halted"
            } else {
                "; running"
            });
            text.push('\n');
            println!("{text}");
            output(&text)
        }
        Ok(IpcResponse::Error { error }) => {
            session.last_error.record(&error);
            Handled::Reply(error_reply(&error))
        }
        _ => Handled::Reply("E01".to_string()),
    }
}

fn decode_hex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let high = (pair[0] as char).to_digit(16)?;
        let low = (pair[1] as char).to_digit(16)?;
        out.push((high * 16 + low) as u8);
    }
    Some(out)
}

/// A register's value as RSP writes it: little-endian, lowercase, unpadded.
fn little_endian_hex(value: u64, xlen_bytes: u8) -> String {
    let bytes = value.to_le_bytes();
    let count = usize::from(xlen_bytes).clamp(1, 8);
    bytes[..count]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn parse_little_endian(hex: &str) -> Option<u64> {
    let bytes = decode_hex(hex)?;
    let mut value = 0u64;
    for (index, byte) in bytes.iter().take(8).enumerate() {
        value |= u64::from(*byte) << (8 * index);
    }
    Some(value)
}

/// What the loop should do with a packet.
pub(crate) enum Handled {
    /// Send this now.
    Reply(String),
    /// Send each of these, in order.
    ///
    /// **`qRcmd` answers with more than one packet**, and that is not an
    /// embellishment: RSP's monitor reply is a series of `O<hex>` output
    /// packets terminated by `OK`, and putting the text *after* `OK` in a
    /// single packet makes GDB print the hex. It does not fail - it prints
    /// nonsense - which is the shape of bug that gets blamed on the command.
    ReplyAll(Vec<String>),
    /// The reply waits for the target to stop. Send this request to the daemon
    /// first, **on a thread of its own**.
    ///
    /// The payload is the request rather than a bare marker because the loop is
    /// the only place that can send it without blocking: §6.3's `continue` is
    /// answered by an event, so its request is a long poll, and a long poll
    /// performed here is a loop that cannot notice the daemon has gone quiet.
    Suspend(IpcRequest),
    /// Send `OK` and stop acknowledging.
    NoAck,
    /// Say goodbye.
    Detach,
}

#[cfg(test)]
mod tests {
    use super::*;
    use probex_proto::DmDescription;

    /// A Debug Module with everything: triggers, enough program buffer for a
    /// `fence.i`, and a memory write path.
    ///
    /// **The `can_*` fields are what this component reads.** The arithmetic that
    /// turns a debug module's registers into them lives in `probex-core`, beside
    /// the read - §15 G12: this component translates, so it must not know which
    /// register carries the answer. Its own tests are in
    /// `probex_core::session::description`.
    fn a_full_dm() -> DmDescription {
        DmDescription {
            version: 2,
            hartsel_bits: 10,
            datacount: 3,
            progbufsize: 8,
            sbasize: 32,
            trigger_slots: 4,
            trigger_types: (1 << 2) | (1 << 6),
            can_patch_memory: true,
            can_trigger_address: true,
        }
    }

    #[test]
    fn a_capable_target_is_promised_everything() {
        let advertised = capabilities_of(Some(a_full_dm()), true);
        for promise in ["swbreak+", "hwbreak+", "qXfer:memory-map:read+"] {
            assert!(
                advertised.contains(promise),
                "{promise} missing: {advertised}"
            );
        }
    }

    /// **Each promise is the target's, not the server's.** A part with no
    /// address trigger cannot take a hardware breakpoint, and GDB asking for one
    /// afterwards is a failure the target had already described.
    #[test]
    fn a_target_without_address_triggers_is_not_promised_hardware_breakpoints() {
        let mut dm = a_full_dm();
        dm.can_trigger_address = false;
        let advertised = capabilities_of(Some(dm), true);
        assert!(!advertised.contains("hwbreak+"), "{advertised}");
        assert!(advertised.contains("swbreak+"), "{advertised}");
    }

    /// **A target that cannot patch memory gets no software breakpoints.**
    #[test]
    fn a_target_that_cannot_patch_memory_is_not_promised_software_breakpoints() {
        let mut dm = a_full_dm();
        dm.can_patch_memory = false;
        let advertised = capabilities_of(Some(dm), true);
        assert!(!advertised.contains("swbreak+"), "{advertised}");
        assert!(advertised.contains("hwbreak+"), "{advertised}");
    }

    /// **A target that did not describe itself promises nothing it cannot
    /// prove.** `None` is "not asked or not answered", which is a different
    /// answer from a debug module whose fields are all zero - and neither is a
    /// reason to promise a breakpoint GDB will then fail to set.
    #[test]
    fn a_target_that_did_not_describe_itself_is_promised_no_breakpoints() {
        let advertised = capabilities_of(None, true);
        assert!(!advertised.contains("hwbreak+"), "{advertised}");
        assert!(!advertised.contains("swbreak+"), "{advertised}");
        assert!(
            advertised.contains("qXfer:memory-map:read+"),
            "{advertised}"
        );
    }

    /// **An empty memory map reads as "everything is RAM"**, so a board with no
    /// map is better off not advertising one at all than advertising a map GDB
    /// then misreads into plain writes at flash.
    #[test]
    fn an_unknown_board_does_not_advertise_a_memory_map() {
        assert!(!capabilities_of(Some(a_full_dm()), false).contains("qXfer:memory-map:read+"));
    }

    /// A target that would not describe itself gets no breakpoint promises: the
    /// server has nothing to base them on.
    #[test]
    fn an_undescribed_target_is_promised_no_breakpoints() {
        let advertised = capabilities_of(None, true);
        assert!(!advertised.contains("swbreak+"), "{advertised}");
        assert!(!advertised.contains("hwbreak+"), "{advertised}");
    }

    /// **The packets GDB sends, against a daemon that only answers their shape.**
    ///
    /// `handle` is a translation. Without a session it cannot be called, and a
    /// session cannot be opened without a daemon, so the paths that turn `m`
    /// into a memory read and `vFlashDone` into a program were untested.
    mod scripted {
        use std::sync::{Mutex, OnceLock};

        use probex_proto::{
            BreakpointStatus, IpcRequest, IpcResponse, LeaseHolder, LeaseKind, RegisterDescription,
            ResetKind, ResetOutcome, SamplingStatus, SessionId, SessionOpened, SessionState,
            TargetDescription, TargetState, TransportType,
        };
        use probex_runtime::RuntimeClient;

        use super::super::{handle, Handled};
        use super::a_full_dm;
        use crate::session::Session;

        type Responder = Box<dyn Fn(&IpcRequest) -> IpcResponse + Send + Sync>;

        fn server() -> &'static Mutex<Responder> {
            static SLOT: OnceLock<Mutex<Responder>> = OnceLock::new();
            SLOT.get_or_init(|| Mutex::new(Box::new(|_| IpcResponse::Ok)))
        }

        fn mock_client() -> RuntimeClient {
            RuntimeClient::with_responder(|request, _| {
                let responder = server().lock().unwrap_or_else(|poison| poison.into_inner());
                responder(request)
            })
        }

        fn description() -> TargetDescription {
            TargetDescription {
                xlen: 32,
                dm: Some(a_full_dm()),
                registers: vec![
                    RegisterDescription {
                        name: "zero".to_string(),
                        regnum: 0,
                        bitsize: 32,
                        feature: "general".to_string(),
                        group: "general".to_string(),
                        writable: false,
                        type_hint: None,
                    },
                    RegisterDescription {
                        name: "pc".to_string(),
                        regnum: 1,
                        bitsize: 32,
                        feature: "general".to_string(),
                        group: "general".to_string(),
                        writable: true,
                        type_hint: None,
                    },
                ],
            }
        }

        fn session_state() -> SessionState {
            SessionState {
                target_state: TargetState::Halted,
                transport: TransportType::Jtag4Wire,
                control_lease: Some(LeaseHolder {
                    kind: LeaseKind::Human,
                    client: "gdb".to_string(),
                    since: 1,
                }),
                breakpoints: BreakpointStatus {
                    hardware: 0,
                    software: 0,
                    slots_total: 4,
                },
                sampling: SamplingStatus {
                    running: false,
                    frequency_hz: 0,
                    error: None,
                },
                claims: Vec::new(),
                observations: 0,
                event_subscriptions: 0,
                frames: None,
                usb: None,
            }
        }

        fn asked_clock() -> &'static Mutex<u32> {
            static ASKED: OnceLock<Mutex<u32>> = OnceLock::new();
            ASKED.get_or_init(|| Mutex::new(0))
        }

        fn seen() -> &'static Mutex<Vec<&'static str>> {
            static SEEN: OnceLock<Mutex<Vec<&'static str>>> = OnceLock::new();
            SEEN.get_or_init(|| Mutex::new(Vec::new()))
        }

        fn reply(request: &IpcRequest) -> IpcResponse {
            seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .push(request.name());
            match request {
                IpcRequest::FlashGeometry { .. } => IpcResponse::Geometry {
                    geometry: probex_proto::FlashGeometry {
                        total_size: 0x1000000,
                        page_size: 256,
                        sector_size: 4096,
                        block_size: 65536,
                        jedec_id: None,
                        jedec_continuations: None,
                        sfdp: None,
                        legacy_id: None,
                        uid_read_valid: None,
                    },
                },
                IpcRequest::Attach { config, .. } => {
                    *asked_clock()
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner()) = config.clock_hz;
                    IpcResponse::Opened {
                        opened: SessionOpened {
                            wch: None,
                            session: SessionId(4),
                            transport: TransportType::Jtag4Wire,
                            clock_hz: 10_000_000,
                        },
                    }
                }
                IpcRequest::TargetDescription { .. } => IpcResponse::TargetDescription {
                    description: description(),
                },
                IpcRequest::ReadRegistersBatch { names, .. } => IpcResponse::Values {
                    values: vec![0; names.len()],
                },
                IpcRequest::ReadRegister { .. } => IpcResponse::Value { value: 0x100 },
                IpcRequest::ReadMemory { .. } => IpcResponse::Data {
                    data: vec![0x13, 0x00, 0x00, 0x00],
                },
                IpcRequest::Status { .. } => IpcResponse::SessionState {
                    state: Box::new(session_state()),
                },
                IpcRequest::Reset { .. } => IpcResponse::ResetOutcome {
                    outcome: ResetOutcome {
                        mechanism_used: ResetKind::Ndm,
                        halted: true,
                        hart_index: 0,
                    },
                },
                IpcRequest::GetState { .. } => IpcResponse::State {
                    state: TargetState::Halted,
                },
                IpcRequest::Resume { .. } => IpcResponse::Resumed { at: 1 },
                IpcRequest::Flash { image_len, .. } => IpcResponse::FlashResult {
                    timings: None,
                    verify_report: Some(probex_proto::VerifyReport {
                        total_bytes: *image_len as usize,
                        mismatches: vec![],
                    }),
                },
                _ => IpcResponse::Ok,
            }
        }

        fn opened() -> Session {
            *server().lock().unwrap_or_else(|poison| poison.into_inner()) = Box::new(reply);
            let client = mock_client();
            Session::open(client, "1:17", 0, &[0], "hpm5100evk", 0).expect("session")
        }

        fn text_of(handled: Handled) -> String {
            match handled {
                Handled::Reply(text) => text,
                Handled::ReplyAll(parts) => parts.join("|"),
                Handled::NoAck => "no-ack".to_string(),
                Handled::Detach => "detach".to_string(),
                Handled::Suspend(_) => "suspend".to_string(),
            }
        }

        fn one_client() -> std::sync::MutexGuard<'static, ()> {
            static ORDER: Mutex<()> = Mutex::new(());
            ORDER.lock().unwrap_or_else(|poison| poison.into_inner())
        }

        #[test]
        fn script_lifecycle_order_xml_memory_hooks_and_failure_cleanup() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|p| p.into_inner()) = Box::new(reply);
            seen().lock().unwrap().clear();
            let script=crate::script::Script::parse(r#"
                int trace=0;
                int ConfigTargetSettings(void) { trace=1; PROBEX_ExposeCSR(1994); return 0; }
                int InitTarget(void) { PROBEX_DMI_Write(0x10,1); trace=trace*10+2; return 0; }
                int SetupTarget(void) { trace=trace*10+3; return 0; }
                int BeforeResetTarget(void) { trace=trace*10+4; return 0; }
                int ResetTarget(void) { PROBEX_ResetHalt(); trace=trace*10+5; return 0; }
                int AfterResetTarget(void) { trace=trace*10+6; return 0; }
                int AfterHalt(void) { trace=trace*10+7; return 0; }
                int BeforeGo(void) { trace=trace*10+8; return 0; }
                int HandleBeforeMemAccessRead(U32 addr,U32 len,U32 flags) { trace=addr+len; return 0; }
                int HandleAfterMemAccessRead(U32 addr,U32 len,U32 flags) { trace++; return 0; }
            "#).unwrap();
            let client = mock_client();
            let mut session = Session::open_with_script(
                client,
                "any",
                0,
                &[0],
                "hpm5100evk",
                25_000_000,
                Some(script),
            )
            .unwrap();
            let calls = seen().lock().unwrap().clone();
            assert!(
                calls.iter().position(|n| *n == "dmi_write")
                    < calls.iter().position(|n| *n == "complete_attach")
            );
            assert!(
                calls.iter().position(|n| *n == "complete_attach")
                    < calls.iter().position(|n| *n == "halt")
            );
            session.hook("SetupTarget", &[]).unwrap();
            let description = session.description().unwrap();
            let xml = session.registers().target_xml(&description);
            assert!(xml.contains("csr0x7ca"));
            let mut stop = None;
            let packet = format!("qRcmd,{}", crate::monitor::encode_hex("reset run"));
            assert!(text_of(handle(packet.as_bytes(), &mut session, &mut stop)).ends_with("OK"));
            assert_eq!(session.script_globals.as_ref().unwrap()["trace"], 12345678);
            assert_eq!(
                text_of(handle(b"m1000,4", &mut session, &mut stop)),
                "13000000"
            );
            assert_eq!(session.script_globals.as_ref().unwrap()["trace"], 0x1005);
            session.script = Some(
                crate::script::Script::parse(
                    r#"
                int trace=0;
                int AfterResetTarget(void) { trace=1; return 0; }
                int AfterHalt(void) { trace=trace*10+2; return 0; }
                int BeforeGo(void) { trace=trace*10+3; return 0; }
            "#,
                )
                .unwrap(),
            );
            seen().lock().unwrap().clear();
            assert!(text_of(handle(packet.as_bytes(), &mut session, &mut stop)).ends_with("OK"));
            assert_eq!(session.script_globals.as_ref().unwrap()["trace"], 123);
            let calls = seen().lock().unwrap().clone();
            assert!(
                calls.iter().position(|n| *n == "reset")
                    < calls.iter().position(|n| *n == "get_state")
            );
            assert_eq!(calls.last(), Some(&"resume"));
            session.script =
                Some(crate::script::Script::parse("int BeforeGo(void) { return -1; }").unwrap());
            assert!(text_of(handle(b"c", &mut session, &mut stop)).ends_with("E03"));
            session.close();

            seen().lock().unwrap().clear();
            let script =
                crate::script::Script::parse("int InitTarget(void) { return -5; }").unwrap();
            let client = mock_client();
            assert!(Session::open_with_script(
                client,
                "any",
                0,
                &[0],
                "hpm5100evk",
                25_000_000,
                Some(script)
            )
            .is_err());
            let calls = seen().lock().unwrap().clone();
            assert_eq!(calls.last(), Some(&"detach"));
            assert!(!calls.contains(&"halt"));
        }

        #[test]
        fn sparse_flash_selects_each_bank_and_cleans_up_on_failure() {
            let _one = one_client();
            let mut session = opened();
            session.script = Some(
                crate::script::Script::parse(
                    "int cleaned=0; int HandleAfterFlashProg(void) { cleaned++; return 0; }",
                )
                .unwrap(),
            );
            let primary = probex_targets::xpi::default_bank("hpm5100evk")
                .unwrap()
                .config;
            let secondary = probex_targets::xpi::XpiConfig {
                flash_base: 0x90000000,
                controller_base: 0xf00e4000,
                ..primary
            };
            for config in [primary, secondary] {
                session
                    .script_flash_profiles
                    .insert(config.flash_base, config.manifest("hpm5100evk").unwrap());
            }
            // This script explicitly declares two custom windows.
            session.script_globals = Some(std::collections::BTreeMap::from([
                ("__probex_bank_2147483648_size".into(), 0x100000),
                ("__probex_bank_2147483648_block".into(), 4096),
                ("__probex_bank_2415919104_size".into(), 0x100000),
                ("__probex_bank_2415919104_block".into(), 4096),
                ("cleaned".into(), 0),
            ]));
            session.flash.write(0x80001000, &[1, 2]);
            session.flash.write(0x90001000, &[3, 4]);
            seen().lock().unwrap().clear();
            assert!(session.commit_flash().is_ok());
            assert_eq!(session.script_globals.as_ref().unwrap()["cleaned"], 1);
            let calls = seen().lock().unwrap().clone();
            assert_eq!(calls.iter().filter(|n| **n == "configure_flash").count(), 4);
            assert_eq!(calls.iter().filter(|n| **n == "flash_geometry").count(), 2);
            assert_eq!(calls.iter().filter(|n| **n == "flash").count(), 2);
            *server().lock().unwrap() = Box::new(|request| {
                if matches!(request, IpcRequest::Flash { .. }) {
                    IpcResponse::Ok
                } else {
                    reply(request)
                }
            });
            session.flash.write(0x80001000, &[5]);
            assert!(session.commit_flash().is_err());
            assert_eq!(session.script_globals.as_ref().unwrap()["cleaned"], 2);
            // A distinct logical window does not imply a distinct chip.
            let alias = probex_targets::xpi::XpiConfig {
                flash_base: secondary.flash_base,
                ..primary
            };
            session
                .script_flash_profiles
                .insert(alias.flash_base, alias.manifest("hpm5100evk").unwrap());
            seen().lock().unwrap().clear();
            session.flash.write(primary.flash_base, &[1]);
            session.flash.write(alias.flash_base + 0x1000, &[2]);
            assert!(matches!(session.commit_flash(),
                Err(crate::flash::CommitError::Daemon(_, reason)) if reason.contains("aliases")));
            // The before/after script hooks may query session state.
            assert!(seen()
                .lock()
                .unwrap()
                .iter()
                .all(|&name| name == "get_state"));
            assert_eq!(session.script_globals.as_ref().unwrap()["cleaned"], 3);
            session.close();
        }

        #[test]
        fn rv32_dfpu_rsp_uses_each_registers_width_and_refuses_truncating_writes() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|p| p.into_inner()) =
                Box::new(|request| match request {
                    IpcRequest::TargetDescription { .. } => {
                        let mut d = description();
                        d.registers.push(RegisterDescription {
                            name: "f0".into(),
                            regnum: 2,
                            bitsize: 64,
                            feature: "float".into(),
                            group: "float".into(),
                            writable: false,
                            type_hint: Some("float".into()),
                        });
                        IpcResponse::TargetDescription { description: d }
                    }
                    IpcRequest::ReadRegistersWide { names, .. } => {
                        assert_eq!(names, &["f0"]);
                        IpcResponse::WideValues {
                            values: vec![0x404ba000091a2b3c],
                        }
                    }
                    _ => reply(request),
                });
            let client = mock_client();
            let mut session =
                Session::open(client, "1:17", 0, &[0], "hpm6800evk", 25_000_000).unwrap();
            let mut stop = None;
            let all = text_of(handle(b"g", &mut session, &mut stop));
            assert_eq!(all.len(), 32);
            assert!(all.ends_with("3c2b1a0900a04b40"), "{all}");
            assert_eq!(
                text_of(handle(b"p2", &mut session, &mut stop)),
                "3c2b1a0900a04b40"
            );
            assert_eq!(
                text_of(handle(b"P2=3c2b1a0900a04b40", &mut session, &mut stop)),
                "E01"
            );
            session.close();
        }

        /// **One session, the packets a connect and a load send.**
        #[test]
        fn the_packets_a_connect_sends_become_daemon_calls() {
            let _one = one_client();
            let mut session = opened();
            let mut stop = None;

            let supported = text_of(handle(b"qSupported", &mut session, &mut stop));
            assert!(supported.contains("PacketSize"), "{supported}");
            assert!(supported.contains("swbreak+"), "{supported}");

            assert_eq!(text_of(handle(b"?", &mut session, &mut stop)), "T05");
            assert_eq!(
                text_of(handle(b"QStartNoAckMode", &mut session, &mut stop)),
                "no-ack"
            );

            let all = text_of(handle(b"g", &mut session, &mut stop));
            assert_eq!(all.len(), 16, "{all}");
            assert_eq!(text_of(handle(b"p1", &mut session, &mut stop)), "00010000");
            assert_eq!(
                text_of(handle(b"P1=01000000", &mut session, &mut stop)),
                "OK"
            );

            assert_eq!(
                text_of(handle(b"m20000000,4", &mut session, &mut stop)),
                "13000000"
            );
            assert_eq!(
                text_of(handle(b"M20000000,2:1122", &mut session, &mut stop)),
                "OK"
            );
            assert_eq!(
                text_of(handle(b"X20000000,2:AB", &mut session, &mut stop)),
                "OK"
            );
            assert_eq!(
                text_of(handle(b"m20000000,2000", &mut session, &mut stop)),
                "E01"
            );

            assert_eq!(
                text_of(handle(b"vCont?", &mut session, &mut stop)),
                "vCont;c;s"
            );
            assert_eq!(text_of(handle(b"c", &mut session, &mut stop)), "suspend");
            assert_eq!(text_of(handle(b"s", &mut session, &mut stop)), "suspend");
            assert_eq!(
                text_of(handle(b"vCont;c", &mut session, &mut stop)),
                "suspend"
            );

            assert!(text_of(handle(b"qfThreadInfo", &mut session, &mut stop)).starts_with('m'));
            assert_eq!(
                text_of(handle(b"qsThreadInfo", &mut session, &mut stop)),
                "l"
            );
            assert!(text_of(handle(b"qC", &mut session, &mut stop)).starts_with("QC"));
            assert_eq!(text_of(handle(b"Hg0", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"Hc-1", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"Hg7", &mut session, &mut stop)), "");
            assert_eq!(text_of(handle(b"qAttached", &mut session, &mut stop)), "1");
            assert_eq!(
                text_of(handle(b"qOffsets", &mut session, &mut stop)),
                "Text=0;Data=0;Bss=0"
            );
            assert_eq!(text_of(handle(b"qSymbol", &mut session, &mut stop)), "OK");
            assert_eq!(
                text_of(handle(b"vMustReplyEmpty", &mut session, &mut stop)),
                ""
            );

            let features = text_of(handle(
                b"qXfer:features:read:target.xml:0,200",
                &mut session,
                &mut stop,
            ));
            assert!(features.contains("target"), "{features}");
            // Ozone adds a space after the qXfer range separator.
            for (compact, spaced) in [
                (
                    &b"qXfer:features:read:target.xml:0,200"[..],
                    &b"qXfer:features:read:target.xml:0, 200"[..],
                ),
                (
                    &b"qXfer:memory-map:read::0,200"[..],
                    &b"qXfer:memory-map:read::0, 200"[..],
                ),
                (
                    &b"qXfer:threads:read::0,80"[..],
                    &b"qXfer:threads:read::0, 80"[..],
                ),
            ] {
                assert_eq!(
                    text_of(handle(spaced, &mut session, &mut stop)),
                    text_of(handle(compact, &mut session, &mut stop)),
                );
            }
            let map = text_of(handle(
                b"qXfer:memory-map:read::0,200",
                &mut session,
                &mut stop,
            ));
            assert!(
                map.contains("memory-map") || map.starts_with('m') || map.starts_with('l'),
                "{map}"
            );
            let threads = text_of(handle(b"qXfer:threads:read::0,80", &mut session, &mut stop));
            assert!(
                threads.contains("thread") || threads.starts_with('m'),
                "{threads}"
            );

            assert_eq!(
                text_of(handle(b"Z0,80000100,4", &mut session, &mut stop)),
                "OK"
            );
            assert_eq!(
                text_of(handle(b"Z0,80000100,4", &mut session, &mut stop)),
                "OK"
            );
            assert_eq!(
                text_of(handle(b"z0,80000100,4", &mut session, &mut stop)),
                "OK"
            );
            assert_eq!(
                text_of(handle(b"Z1,80000200,4", &mut session, &mut stop)),
                "OK"
            );

            let status = text_of(handle(b"qRcmd,737461747573", &mut session, &mut stop));
            assert!(status.contains("OK"), "{status}");
            let last = text_of(handle(
                b"qRcmd,6c6173742d6572726f72",
                &mut session,
                &mut stop,
            ));
            assert!(last.contains("OK"), "{last}");
            let reset = text_of(handle(
                b"qRcmd,72657365742068616c74",
                &mut session,
                &mut stop,
            ));
            assert!(reset.contains("OK"), "{reset}");

            assert_eq!(
                text_of(handle(
                    b"vFlashErase:80000000,1000",
                    &mut session,
                    &mut stop
                )),
                "OK"
            );
            assert_eq!(
                text_of(handle(
                    b"vFlashWrite:80000000:abcd",
                    &mut session,
                    &mut stop
                )),
                "OK"
            );
            assert_eq!(
                text_of(handle(b"vFlashDone", &mut session, &mut stop)),
                "OK"
            );
            assert_eq!(text_of(handle(b"D", &mut session, &mut stop)), "detach");
            assert_eq!(text_of(handle(b"qNope", &mut session, &mut stop)), "");
            assert_eq!(super::thread_id(0), super::THREAD_ID);
        }

        #[test]
        fn context_snapshot_checks_the_selected_thread_and_reads_one_live_batch() {
            let _one = one_client();
            let mut session = opened_with(&[0, 1]);
            let mut stop = None;
            assert_eq!(text_of(handle(b"Hg2", &mut session, &mut stop)), "OK");
            seen().lock().unwrap_or_else(|p| p.into_inner()).clear();
            for wrong in [
                "qProbeXContext:1",
                "qProbeXContext:0",
                "qProbeXContext",
                "qProbeXContext:2z",
            ] {
                assert_eq!(
                    text_of(handle(wrong.as_bytes(), &mut session, &mut stop)),
                    "E01"
                );
            }
            assert_eq!(
                text_of(handle(b"qProbeXContext:2", &mut session, &mut stop)),
                format!("thread:2;{}", "00".repeat(24))
            );
            assert_eq!(
                seen().lock().unwrap_or_else(|p| p.into_inner()).as_slice(),
                ["read_registers_batch"]
            );
        }

        /// **Two declared harts are two threads, and a software breakpoint is an error.**
        ///
        /// Thread id is `hart + 1`. `Hg2` selects hart 1. `Hg7` names a hart this
        /// session was not given. `Z0` is `E01` and is not forwarded: an empty
        /// reply would make GDB patch the shared instruction itself.
        #[test]
        fn two_declared_harts_are_two_threads_and_software_breakpoints_are_refused() {
            let _one = one_client();
            let mut session = opened_with(&[0, 1]);
            let mut stop = None;
            seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clear();

            let supported = text_of(handle(b"qSupported", &mut session, &mut stop));
            assert!(!supported.contains("swbreak+"), "{supported}");
            assert_eq!(
                text_of(handle(b"qfThreadInfo", &mut session, &mut stop)),
                "m1,2"
            );
            assert_eq!(text_of(handle(b"qC", &mut session, &mut stop)), "QC1");
            assert_eq!(text_of(handle(b"Hg0", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"Hc-1", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"Hg2", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"qC", &mut session, &mut stop)), "QC2");
            assert_eq!(text_of(handle(b"Hg7", &mut session, &mut stop)), "");
            assert_eq!(
                text_of(handle(b"Z0,20000100,4", &mut session, &mut stop)),
                "E01"
            );
            assert_eq!(
                text_of(handle(b"vCont;c:1", &mut session, &mut stop)),
                "suspend"
            );

            let names = seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clone();
            assert!(names.contains(&"select_hart"), "{names:?}");
            assert!(
                !names.contains(&"set_breakpoint"),
                "Z0 must not be forwarded: {names:?}"
            );

            seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clear();
            session.follow_stopped_hart(1);
            assert_eq!(session.selected_hart(), 1);
            assert_eq!(text_of(handle(b"qC", &mut session, &mut stop)), "QC2");
            let names = seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clone();
            assert_eq!(names, vec!["select_hart"], "{names:?}");
            seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clear();
            session.follow_stopped_hart(1);
            let names = seen()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clone();
            assert!(
                names.is_empty(),
                "the hart that is already selected is not selected again: {names:?}"
            );
        }

        /// **Thread ids are hexadecimal once they no longer look like decimal.**
        ///
        /// Hart 9 is thread 10. GDB reads `10` as sixteen, so the reply is `a`,
        /// and `Hg10` does not select hart 9.
        #[test]
        fn a_thread_id_past_nine_is_hexadecimal() {
            let _one = one_client();
            let mut session = opened_with(&[0, 9]);
            let mut stop = None;
            assert_eq!(
                text_of(handle(b"qfThreadInfo", &mut session, &mut stop)),
                "m1,a"
            );
            assert_eq!(text_of(handle(b"Hg10", &mut session, &mut stop)), "");
            assert_eq!(text_of(handle(b"Hga", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"qC", &mut session, &mut stop)), "QCa");
            assert_eq!(text_of(handle(b"Ta", &mut session, &mut stop)), "OK");
            assert_eq!(text_of(handle(b"T10", &mut session, &mut stop)), "E01");
            assert_eq!(text_of(handle(b"qC", &mut session, &mut stop)), "QCa");
            let threads = text_of(handle(
                b"qXfer:threads:read::0,200",
                &mut session,
                &mut stop,
            ));
            assert!(threads.contains("id=\"a\""), "{threads}");
            assert!(!threads.contains("id=\"10\""), "{threads}");
        }

        #[test]
        fn malformed_xpi_packet_invalidates_staged_data() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|p| p.into_inner()) = Box::new(reply);
            let mut session =
                Session::open(mock_client(), "1:17", 0, &[0], "hpm6300evk", 0).unwrap();
            let mut stop = None;
            for bad in [
                &b"vFlashErase:90000000,xyz"[..],
                b"vFlashWrite:90001000",
                b"vFlashErase:90000000",
            ] {
                seen().lock().unwrap().clear();
                assert_eq!(
                    text_of(handle(
                        b"vFlashErase:80000000,1000",
                        &mut session,
                        &mut stop
                    )),
                    "OK"
                );
                assert_eq!(
                    text_of(handle(
                        b"vFlashWrite:80000000:code",
                        &mut session,
                        &mut stop
                    )),
                    "OK"
                );
                assert_ne!(text_of(handle(bad, &mut session, &mut stop)), "OK");
                assert_ne!(
                    text_of(handle(b"vFlashDone", &mut session, &mut stop)),
                    "OK"
                );
                assert!(seen().lock().unwrap().is_empty());
            }
            session.close();
        }

        #[test]
        fn single_xpi_respects_erase_only_and_rejects_writes_outside_erase() {
            let _one = one_client();
            let mut session = opened();
            seen().lock().unwrap().clear();
            session.flash.erase(0x80000000, 4);
            assert!(session.commit_flash().is_err());
            session.flash.erase(0x80000000, 4096);
            session.flash.write(0x80000fff, b"AB");
            assert!(session.commit_flash().is_err());
            assert!(seen().lock().unwrap().is_empty());
            session.flash.erase(0x80000000, 4096);
            assert_eq!(session.commit_flash().unwrap(), "4096 bytes programmed");
            session.close();
        }

        #[test]
        fn single_xpi_requires_complete_verification() {
            let _one = one_client();
            for length in [None, Some(1)] {
                let mut session = opened();
                *server().lock().unwrap_or_else(|p| p.into_inner()) = Box::new(move |request| {
                    if matches!(request, IpcRequest::Flash { .. }) {
                        return IpcResponse::FlashResult {
                            timings: None,
                            verify_report: length.map(|total_bytes| probex_proto::VerifyReport {
                                total_bytes,
                                mismatches: vec![],
                            }),
                        };
                    }
                    reply(request)
                });
                session.flash.write(0x80000000, b"code");
                assert!(matches!(session.commit_flash(),
                    Err(crate::flash::CommitError::Daemon(_, message)) if message.contains("verification")));
                session.close();
            }
        }

        #[test]
        fn hybrid_vflash_rejects_aliases_and_out_of_board_erases_before_loader_calls() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|p| p.into_inner()) = Box::new(reply);
            let mut session =
                Session::open(mock_client(), "1:17", 0, &[0], "hpm5e00evk", 0).unwrap();
            let map = session.memory_map();
            assert!(
                map.contains("0xb0000000") && map.contains("0x80000000"),
                "{map}"
            );
            seen().lock().unwrap().clear();
            session.flash.erase(0x80000000, 4096);
            session.flash.erase(0xb0001000, 4096);
            assert!(session.commit_flash().is_err());
            session.flash.erase(0x80100000, 4096);
            assert!(session.commit_flash().is_err());
            assert!(seen().lock().unwrap().is_empty());
            session.flash.write(0xb0001000, b"data");
            assert_eq!(session.commit_flash().unwrap(), "4 bytes programmed");
            session.close();
        }

        #[test]
        fn dual_xpi_vflash_routes_both_banks_and_rejects_holes_before_writes() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|p| p.into_inner()) = Box::new(|request| {
                let response = reply(request);
                if let IpcRequest::ConfigureFlash { manifest, .. } = request {
                    let value: serde_json::Value = serde_json::from_str(manifest).unwrap();
                    let count = seen()
                        .lock()
                        .unwrap()
                        .iter()
                        .filter(|&&n| n == "configure_flash")
                        .count();
                    assert_eq!(
                        value["xpi_nor"]["controller_base"],
                        if count % 2 == 1 {
                            "0xf3040000"
                        } else {
                            "0xf3044000"
                        }
                    );
                }
                response
            });
            let mut session =
                Session::open(mock_client(), "1:17", 0, &[0], "hpm6750evk", 0).unwrap();
            let map = session.memory_map();
            assert!(
                map.contains("0x90000000") && map.contains("0x80000000"),
                "{map}"
            );
            seen().lock().unwrap().clear();
            session.flash.write(0x80001000, b"data");
            session.flash.write(0x88000000, b"hole");
            assert!(session.commit_flash().is_err());
            assert!(seen().lock().unwrap().is_empty());
            session.flash.write(0x90001000, b"data");
            session.flash.write(0x80001000, b"code");
            assert_eq!(session.commit_flash().unwrap(), "8 bytes programmed");
            assert_eq!(
                *seen().lock().unwrap(),
                [
                    "configure_flash",
                    "flash_geometry",
                    "configure_flash",
                    "flash_geometry",
                    "configure_flash",
                    "flash",
                    "configure_flash",
                    "flash"
                ]
            );
            // A declared erase on XPI1 must run even if only XPI0 has data.
            seen().lock().unwrap().clear();
            session.flash.erase(0x90001000, 4096);
            session.flash.erase(0x80001000, 4096);
            session.flash.write(0x80001004, b"code");
            assert_eq!(session.commit_flash().unwrap(), "8192 bytes programmed");
            assert_eq!(
                seen()
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|&&op| op == "flash")
                    .count(),
                2
            );
            seen().lock().unwrap().clear();
            for (base, size) in [
                (0x88000000, 4096),
                (0x90000001, 4096),
                (0x90000000, 0),
                (0x90000000, usize::MAX),
            ] {
                session.flash.erase(0x80001000, 4096);
                session.flash.write(0x80001004, b"code");
                session.flash.erase(base, size);
                assert!(session.commit_flash().is_err());
                assert!(seen().lock().unwrap().is_empty());
            }
            session.flash.erase(0x80001000, 4096);
            session.flash.write(0x90001000, b"undeclared");
            assert!(session.commit_flash().is_err());
            assert!(seen().lock().unwrap().is_empty());
            assert!(session.flash.is_empty());
            // A script can also override a single bank. Never send the
            // primary controller's loader for a write addressed to XPI1.
            let primary = probex_targets::xpi::default_bank("hpm6750evk")
                .unwrap()
                .config
                .manifest("hpm6750evk")
                .unwrap();
            session.script_flash_profiles.insert(0x90000000, primary);
            session.flash.write(0x90001000, b"data");
            assert!(session.commit_flash().is_err());
            assert!(seen().lock().unwrap().is_empty());
            session.close();
        }

        #[test]
        fn vflash_selects_each_boards_sdk_profile_before_programming() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|poison| poison.into_inner()) = Box::new(|request| {
                if let IpcRequest::ConfigureFlash { manifest, .. } = request {
                    let value: serde_json::Value = serde_json::from_str(manifest).unwrap();
                    let board = value["target"].as_str().unwrap();
                    let bank = probex_targets::xpi::default_bank(board).unwrap();
                    let mut expected: serde_json::Value =
                        serde_json::from_str(&bank.config.manifest(board).unwrap()).unwrap();
                    expected["xpi_nor"]["window_size"] = bank.length.into();
                    assert_eq!(value["xpi_nor"], expected["xpi_nor"]);
                }
                reply(request)
            });
            let boards = crate::boards::Boards::bundled();
            for board in boards
                .known()
                .into_iter()
                .filter(|board| boards.riscv_code_flash(board).is_none())
            {
                let client = mock_client();
                let mut session =
                    Session::open(client, "1:17", 0, &[0], board, 0).expect("session");
                seen()
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .clear();
                let mut stop = None;
                assert_eq!(
                    text_of(handle(
                        b"vFlashErase:80000000,1000",
                        &mut session,
                        &mut stop
                    )),
                    "OK"
                );
                assert_eq!(
                    text_of(handle(
                        b"vFlashWrite:80000000:abcd",
                        &mut session,
                        &mut stop
                    )),
                    "OK"
                );
                assert_eq!(
                    text_of(handle(b"vFlashDone", &mut session, &mut stop)),
                    "OK"
                );
                let names = seen()
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .clone();
                assert_eq!(names, ["configure_flash", "flash"], "{board}");
                session.close();
            }
        }

        #[test]
        fn wch_load_checks_transport_and_resolves_the_boot_alias() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|poison| poison.into_inner()) = Box::new(|request| {
                match &request {
                    IpcRequest::ConfigureFlash { manifest, .. } => {
                        assert_eq!(
                            manifest,
                            probex_runtime::WchCodeFlash::Ch32x315.manifest_reference()
                        );
                    }
                    IpcRequest::Flash {
                        base_addr,
                        verify,
                        erase,
                        image_len,
                        ..
                    } => {
                        assert_eq!(
                            (*base_addr, *image_len, *verify, *erase),
                            (0x0800_0004, 4, true, true)
                        );
                        return IpcResponse::FlashResult {
                            verify_report: Some(probex_proto::VerifyReport {
                                total_bytes: 4,
                                mismatches: Vec::new(),
                            }),
                            timings: None,
                        };
                    }
                    _ => {}
                }
                reply(request)
            });
            let incompatible = Session::open(mock_client(), "1:17", 0, &[0], "ch32x315", 0);
            assert!(matches!(
                incompatible,
                Err(crate::session::SessionError::Refused(_))
            ));
            let mut session = Session::open_on(
                mock_client(),
                "1:17",
                0,
                &[0],
                "ch32x315",
                0,
                TransportType::WchSdi,
                None,
            )
            .expect("native WCH debug session");
            let map = session.memory_map();
            assert!(map.contains("type=\"flash\" start=\"0x8000000\""));
            assert!(map.contains("type=\"flash\" start=\"0x0\""));
            let mut stop = None;
            for packet in [
                &b"vFlashErase:0,1000"[..],
                &b"vFlashWrite:4:abcd"[..],
                &b"vFlashDone"[..],
            ] {
                assert_eq!(text_of(handle(packet, &mut session, &mut stop)), "OK");
            }
            seen().lock().unwrap().clear();
            session.flash.write(4, b"boot");
            session.flash.write(0x08001000, b"code");
            assert!(session.commit_flash().is_err());
            assert!(!seen().lock().unwrap().contains(&"flash"));
            for packet in [&b"vFlashWrite:4:abcd"[..], &b"vFlashWrite:100000:efgh"[..]] {
                assert_eq!(text_of(handle(packet, &mut session, &mut stop)), "OK");
            }
            assert_eq!(
                text_of(handle(b"vFlashDone", &mut session, &mut stop)),
                "E03"
            );
            assert!(!seen().lock().unwrap().contains(&"flash"));
            session.flash_enabled = false;
            assert!(session
                .memory_map()
                .contains("type=\"rom\" start=\"0x8000000\""));
            assert_eq!(
                text_of(handle(b"vFlashErase:8000000,1000", &mut session, &mut stop)),
                "E03"
            );
            session.close();
        }

        #[test]
        fn gd32vf103_gdb_load_uses_the_internal_flash_and_jtag() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|poison| poison.into_inner()) = Box::new(|request| {
                match &request {
                    IpcRequest::ConfigureFlash { manifest, .. } => {
                        assert_eq!(manifest, r#"{"gd32vf103_code_flash":"GD32VF103VBT6"}"#);
                    }
                    IpcRequest::Flash {
                        base_addr,
                        verify,
                        erase,
                        image_len,
                        ..
                    } => {
                        assert_eq!(
                            (*base_addr, *image_len, *verify, *erase),
                            (0x0800_0004, 4, true, true)
                        );
                        return IpcResponse::FlashResult {
                            verify_report: Some(probex_proto::VerifyReport {
                                total_bytes: 4,
                                mismatches: Vec::new(),
                            }),
                            timings: None,
                        };
                    }
                    _ => {}
                }
                reply(request)
            });
            let mut session = Session::open_on(
                mock_client(),
                "1:17",
                0,
                &[0],
                "GD32VF103V-EVAL",
                1_000_000,
                TransportType::Jtag4Wire,
                None,
            )
            .expect("native GD32VF103 debug session");
            let map = session.memory_map();
            assert!(map.contains("type=\"flash\" start=\"0x8000000\" length=\"0x20000\""));
            assert!(map.contains("name=\"blocksize\">0x400</property>"));
            let mut stop = None;
            for packet in [
                &b"vFlashErase:8000000,400"[..],
                &b"vFlashWrite:8000004:abcd"[..],
                &b"vFlashDone"[..],
            ] {
                assert_eq!(text_of(handle(packet, &mut session, &mut stop)), "OK");
            }
            session.close();
        }

        #[test]
        fn a_session_asks_for_the_clock_it_was_given() {
            let _one = one_client();
            *server().lock().unwrap_or_else(|poison| poison.into_inner()) = Box::new(reply);
            let client = mock_client();
            let _session =
                Session::open(client, "1:17", 0, &[0], "hpm5100evk", 12_000_000).expect("session");
            assert_eq!(
                *asked_clock()
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner()),
                12_000_000
            );
        }

        fn opened_with(harts: &[u32]) -> Session {
            *server().lock().unwrap_or_else(|poison| poison.into_inner()) = Box::new(reply);
            let client = mock_client();
            Session::open(client, "1:17", harts[0], harts, "hpm5100evk", 0).expect("session")
        }
    }
}
