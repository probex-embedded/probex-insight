// SPDX-License-Identifier: BSD-3-Clause

use std::collections::VecDeque;
use std::io::Cursor;
use std::sync::{Arc, Mutex};

use probex_core::{ProberError, Session, TransportError, TunnelTransport};
use probex_proto::{IpcRequest, IpcResponse, ProbeHandle, ProbeInfo, TransportType, UsbLocation};
use probex_runtime::{RuntimeClient, SessionMode};
use serde_json::{json, Value};

use probex_mcp::state::{ManagedSession, TargetArch};
use probex_mcp::{McpContext, McpServer};

#[derive(Default)]
struct WireSimState {
    halted: bool,
    regs: std::collections::BTreeMap<u8, u32>,
    mem: std::collections::BTreeMap<u32, u32>,
    escape_count: u8,
    oscan1_set: bool,
    zbs_count: u16,
    rtt_read_once: bool,
    exchanges: Vec<(u8, u8)>,
    dap_batch: bool,
    dap_batch_failure: Option<u16>,
    arm_native: bool,
}

#[test]
fn shared_core_control_preserves_the_cortex_m_stop_guard_and_observed_state() {
    let state = Arc::new(Mutex::new(WireSimState {
        arm_native: true,
        ..Default::default()
    }));
    let core = build_session_with_wire(state, 0).unwrap();
    let client = RuntimeClient::open();
    let sid = client
        .open_custom_session_for_test(
            SessionMode::ArmSwd,
            TransportType::Jtag4Wire,
            4_000_000,
            core,
        )
        .unwrap();
    let mut ctx = McpContext::new(client, "mock:1");
    ctx.register_session(ManagedSession {
        wch: None,
        id: sid,
        probe: "mock:1".into(),
        arch: TargetArch::ArmSwd,
        transport: TransportType::Jtag4Wire,
        clock_hz: 4_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 1,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events: None,
        recent_events: VecDeque::new(),
    });
    let mut server = McpServer::new(ctx);
    let mut control = |arguments: Value| {
        let reply = server
            .handle_line(
                &json!({
                    "jsonrpc":"2.0", "id":1, "method":"tools/call",
                    "params":{"name":"probex_core_control", "arguments":arguments},
                })
                .to_string(),
            )
            .unwrap();
        let result = &reply["result"];
        assert_eq!(result["isError"], false, "{result}");
        result["structuredContent"]["result"].clone()
    };
    assert_eq!(
        control(json!({"action":"capabilities"}))["resume_guard"],
        "firmware"
    );
    let stopped = control(json!({"action":"halt"}));
    assert_eq!(stopped["observation"]["stop_id"], 7);
    let resumed = control(json!({"action":"resume", "if_stop_id":7}));
    assert_eq!(resumed["command_accepted"], true);
    assert_eq!(resumed["observation"]["state"], "halted");
    assert_eq!(resumed["observation"]["stop_id"], 8);
    assert_eq!(resumed["observation"]["reason"], "trigger_hit");
}

#[test]
fn arm_dap_firmware_batch_uses_one_exchange_and_reports_the_completed_prefix() {
    let state = Arc::new(Mutex::new(WireSimState {
        dap_batch: true,
        ..Default::default()
    }));
    let core = build_session_with_wire(state.clone(), 0).unwrap();
    let client = RuntimeClient::open();
    let sid = client
        .open_custom_session_for_test(
            SessionMode::ArmSwd,
            TransportType::Jtag4Wire,
            4_000_000,
            core,
        )
        .unwrap();
    let mut ctx = McpContext::new(client, "mock:1");
    ctx.register_session(ManagedSession {
        wch: None,
        id: sid,
        probe: "mock:1".into(),
        arch: TargetArch::ArmSwd,
        transport: TransportType::Jtag4Wire,
        clock_hz: 4_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 1,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events: None,
        recent_events: VecDeque::new(),
    });
    let mut server = McpServer::new(ctx);
    let call = |server: &mut McpServer, ops: Vec<Value>| {
        server.handle_line(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params": {
            "name":"probex_register_batch","arguments":{
                "mode":"arm_dap", "execution":"firmware_required", "max_packets":1, "ops":ops
            }
        }}).to_string()).unwrap()["result"].clone()
    };
    let ops = vec![
        json!({"op":"read","reg_offset":0}),
        json!({"op":"read","reg_offset":4}),
    ];
    state.lock().unwrap().exchanges.clear();
    let result = call(&mut server, ops.clone());
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["structuredContent"]["execution_packets"], 1);
    assert_eq!(result["structuredContent"]["items"][1]["hex"], "0x6ba02478");
    assert_eq!(state.lock().unwrap().exchanges, [(3, 0x0a), (3, 0x0b)]);

    state.lock().unwrap().exchanges.clear();
    let rejected = call(&mut server, vec![ops[0].clone(); 17]);
    assert_eq!(
        rejected["structuredContent"]["error"]["code"],
        "batch_too_large"
    );
    assert!(state.lock().unwrap().exchanges.is_empty());

    state.lock().unwrap().dap_batch_failure = Some(1);
    let failed = call(&mut server, ops);
    assert_eq!(failed["isError"], true);
    let receipt = &failed["structuredContent"];
    assert_eq!(receipt["error"]["code"], "partial_failure");
    assert_eq!(receipt["completed"], 1);
    assert_eq!(receipt["failure"]["index"], 1);
    assert_eq!(receipt["failure"]["ack"], 4);
    assert_eq!(state.lock().unwrap().exchanges, [(3, 0x0b)]);
}

struct MockWireTransport {
    state: Arc<Mutex<WireSimState>>,
    queued_chunks: usize,
}

impl MockWireTransport {
    fn new(state: Arc<Mutex<WireSimState>>) -> Self {
        Self {
            state,
            queued_chunks: 0,
        }
    }
}

impl TunnelTransport for MockWireTransport {
    fn exchange(&mut self, tunnel: u8, payload: &[u8]) -> Result<Vec<u8>, TransportError> {
        let opcode = payload[0];
        let mut st = self.state.lock().unwrap();
        st.exchanges.push((tunnel, opcode));

        match (tunnel, opcode) {
            // CONTROL HELLO
            (0x00, 0x01) => {
                let mut reply = vec![0x01, 0x00, 2, 0, 0];
                reply.extend_from_slice(&8180u16.to_le_bytes());
                reply.extend_from_slice(&0x1234_5678u32.to_le_bytes());
                reply.extend_from_slice(&24_000_000u32.to_le_bytes());
                Ok(reply)
            }
            (0x00, 0x20) => {
                let mut reply = vec![0x20, 0, 1, 0, 0, 0, 2, 1, 0, 0];
                reply.extend_from_slice(&30_000_000u32.to_le_bytes());
                reply.extend_from_slice(&(1u128 << 30).to_le_bytes());
                Ok(reply)
            }
            (0x00, 0x2a) => Ok(vec![0x2a, 1]),
            (0x00, 0x0b) => Ok(vec![0x0b, 0, 1, 3, 3, 0, 0, b'1', b'.', b'0']),
            (0x00, 0x27) if payload[1] == 0 => Ok(vec![0x27, 0, 2, 4, 0, 0, 1, 0, 0, 0, 0, 0]),
            (0x00, 0x27) => Ok(vec![0x27, 0, 0, 7, 0xe4, 0x0c, 0xe4, 0x0c]),
            (0x00, 0x08) => Ok([vec![0x08, 0], vec![0; 24]].concat()),
            // CONTROL CONFIGURE_DEBUG_TRANSPORT (0x21)
            (0x00, 0x21) => {
                let kind = payload[1];
                let hz = u32::from_le_bytes(payload[5..9].try_into().unwrap());
                let mut r = vec![0x21, 0x00, kind, 0, 0, 0];
                r.extend_from_slice(&1u32.to_le_bytes());
                r.extend_from_slice(&hz.to_le_bytes());
                Ok(r)
            }
            // CONTROL GET_DEBUG_TRANSPORT_STATUS (0x22)
            (0x00, 0x22) => {
                let mut r = vec![0x22, 0x00, 1, 2, 0, 0];
                r.extend_from_slice(&1u32.to_le_bytes());
                r.extend_from_slice(&30_000_000u32.to_le_bytes());
                Ok(r)
            }
            // CONTROL RELEASE_DEBUG_TRANSPORT (0x23)
            (0x00, 0x23) => Ok(vec![0x23, 0x00]),
            // RISCV GET_INTERFACE_INFO (0x01)
            (0x01, 0x01) => {
                let mut r = vec![0x01, 0x00, 1, 31, 1];
                r.extend_from_slice(&1u32.to_le_bytes()); // generation
                r.extend_from_slice(&0x000F_8920u32.to_le_bytes()); // caps word0
                r.extend_from_slice(&0x1000_563Du32.to_le_bytes()); // idcode
                r.extend_from_slice(&0x0000_7170u32.to_le_bytes()); // dtmcs
                r.extend_from_slice(&[0; 4]);
                r.push(0); // adaptive_extra_idle
                r.push(7); // busy_retry_limit
                r.extend_from_slice(&((1u32 << 3) | (1u32 << 22)).to_le_bytes()); // ext0: periodic_region_dump + csr_batch
                r.extend_from_slice(&0u32.to_le_bytes()); // ext1
                r.extend_from_slice(&0u32.to_le_bytes()); // ext2
                r.extend_from_slice(&0u32.to_le_bytes()); // busy_response_count
                Ok(r)
            }
            // RISCV GET_DM_INFO (0x05)
            (0x01, 0x05) => {
                let mut r = vec![0x05, 0x00, 2, 1];
                r.extend_from_slice(&0u32.to_le_bytes()); // selected_hart
                r.extend_from_slice(&0x0000_0382u32.to_le_bytes()); // dmstatus
                r.extend_from_slice(&0x0000_0002u32.to_le_bytes()); // abstractcs
                r.extend_from_slice(&0x0004_0807u32.to_le_bytes()); // sbcs
                r.extend_from_slice(&0x0000_000Bu32.to_le_bytes()); // capabilities
                r.push(2); // datacount
                r.push(8); // progbufsize
                r.push(32); // sbasize
                r.push(7); // sbaccess_mask
                r.push(0); // last_cmderr
                r.push(0); // last_sberror
                Ok(r)
            }
            // ARM PROBE_SWD
            (0x03, 0x01) => {
                let mut r = vec![0x01, 0x00, 0x01, 0, 0, 0];
                r.extend_from_slice(&0x6BA0_2477u32.to_le_bytes());
                Ok(r)
            }
            (0x03, 0x0e) if st.arm_native && payload == [0x0e, 0] => {
                Ok(vec![0x0e, 0, 1, 8, 16, 20, 0xfe, 0x03, 0, 0])
            }
            (0x03, 0x0e) if payload == [0x0e, 0] => Ok(vec![0x0e, 0x01]),
            (0x03, 0x0e) if st.arm_native && matches!(payload[1], 2 | 3) => {
                let resume = payload[1] == 3;
                assert_eq!(payload[2], 1); // AP selection
                assert_eq!(
                    u32::from_le_bytes(payload[13..17].try_into().unwrap()),
                    if resume { 7 } else { 0 }
                );
                let mut reply = vec![0x0e, 0, payload[1], 0, 0, 0x0f];
                reply.extend_from_slice(&payload[9..13]); // mutation token
                for word in [
                    0x410f_c241u32,
                    if resume { 8 } else { 7 },
                    1 << 17,
                    if resume { 1 << 2 } else { 1 },
                    0x0800_0200,
                    0,
                ] {
                    reply.extend_from_slice(&word.to_le_bytes());
                }
                Ok(reply)
            }
            (0x03, 0x0a) if st.dap_batch => {
                Ok(vec![0x0a, 0, 1, 16, 0, 0, 0x58, 0, 0, 0, 0x20, 0x4e, 0, 0])
            }
            (0x03, 0x0a) => Ok(vec![0x0a, 0x01]),
            (0x03, 0x0b) if st.dap_batch => {
                let count = u16::from_le_bytes([payload[7], payload[8]]);
                let fail = st.dap_batch_failure;
                let completed = fail.unwrap_or(count);
                let mut reply = vec![0x0b, if fail.is_some() { 0x06 } else { 0 }];
                reply.extend_from_slice(&completed.to_le_bytes());
                reply.extend_from_slice(&fail.unwrap_or(u16::MAX).to_le_bytes());
                reply.extend_from_slice(&[if fail.is_some() { 4 } else { 0 }, 0, 0, 0]);
                for index in 0..completed {
                    reply.extend_from_slice(&[1, 0, 0, 0]);
                    reply.extend_from_slice(&(0x6ba0_2477u64 + u64::from(index)).to_le_bytes());
                }
                Ok(reply)
            }
            // ARM TRANSFER_SWD
            (0x03, 0x02) => {
                let flags = payload[5];
                let read = flags & 2 != 0;
                let mut r = vec![0x02, 0x00, 0x01, 0, 0, 0];
                if read {
                    r.extend_from_slice(&0xF000_0000u32.to_le_bytes());
                }
                Ok(r)
            }
            // ARM MEM_READ
            (0x03, 0x03) => {
                let addr = u32::from_le_bytes(payload[5..9].try_into().unwrap());
                let words = u16::from_le_bytes(payload[9..11].try_into().unwrap());
                let mut r = vec![0x03, 0x00];
                for w in 0..u32::from(words) {
                    let a = addr.wrapping_add(w * 4);
                    let val = if a == 0xE000_EDF0 {
                        (if st.halted { 1 << 17 } else { 0 }) | (1 << 16) | 1
                    } else if a == 0xE000_ED30 {
                        0x0000_0002
                    } else {
                        *st.mem
                            .get(&a)
                            .unwrap_or(&0xA5A5_0000u32.wrapping_add(a & 0xFFFF))
                    };
                    r.extend_from_slice(&val.to_le_bytes());
                }
                Ok(r)
            }
            // ARM MEM_WRITE
            (0x03, 0x04) => {
                let addr = u32::from_le_bytes(payload[5..9].try_into().unwrap());
                let words = u16::from_le_bytes(payload[9..11].try_into().unwrap());
                for w in 0..u32::from(words) {
                    let a = addr.wrapping_add(w * 4);
                    let off = 13 + (w as usize) * 4;
                    let val = u32::from_le_bytes(payload[off..off + 4].try_into().unwrap());
                    if a == 0xE000_EDF0 {
                        st.halted = val & (1 << 1) != 0 || val & (1 << 2) != 0;
                    } else {
                        st.mem.insert(a, val);
                    }
                }
                Ok(vec![0x04, 0x00])
            }
            // ARM PERIODIC_DUMP
            (0x03, 0x07) => {
                let samples = u16::from_le_bytes(payload[12..14].try_into().unwrap());
                let mut r = vec![0x07, 0x00];
                r.extend_from_slice(&24_000_000u32.to_le_bytes());
                r.extend_from_slice(&4u16.to_le_bytes());
                r.extend_from_slice(&samples.to_le_bytes());
                for i in 0..u64::from(samples) {
                    r.extend_from_slice(&(10_000 + i * 2400).to_le_bytes());
                    r.extend_from_slice(&(0x100u32 + i as u32).to_le_bytes());
                }
                Ok(r)
            }
            // ARM RTT
            (0x03, 0x08) => {
                let down = payload[12] & 0x80 != 0;
                let limit = u16::from_le_bytes(payload[9..11].try_into().unwrap());
                if down {
                    let mut r = vec![0x08, 0x00];
                    r.extend_from_slice(&limit.to_le_bytes());
                    r.extend_from_slice(&0u16.to_le_bytes());
                    r.extend_from_slice(&0u32.to_le_bytes());
                    r.extend_from_slice(&u32::from(limit).to_le_bytes());
                    Ok(r)
                } else {
                    assert!(usize::from(limit) <= self.max_payload().min(8180) - 12);
                    let msg = if !st.rtt_read_once {
                        st.rtt_read_once = true;
                        b"boot ok\n".as_slice()
                    } else {
                        b"".as_slice()
                    };
                    let mut r = vec![0x08, 0x00];
                    r.extend_from_slice(&(msg.len() as u16).to_le_bytes());
                    r.extend_from_slice(&0u16.to_le_bytes());
                    r.extend_from_slice(&(msg.len() as u32).to_le_bytes());
                    r.extend_from_slice(&(msg.len() as u32).to_le_bytes());
                    r.extend_from_slice(msg);
                    Ok(r)
                }
            }
            // ARM CORE_REGISTER_BATCH
            (0x03, 0x09) => {
                let count = usize::from(payload[6]);
                let mut r = vec![0x09, 0x00, count as u8];
                for i in 0..count {
                    let off = 7 + i * 6;
                    let write = payload[off] == 1;
                    let sel = payload[off + 1];
                    if write {
                        let v = u32::from_le_bytes(payload[off + 2..off + 6].try_into().unwrap());
                        st.regs.insert(sel, v);
                        r.push(0);
                        r.extend_from_slice(&0u32.to_le_bytes());
                    } else {
                        let v = if sel == 0x0F {
                            0x0800_1234
                        } else {
                            st.regs
                                .get(&sel)
                                .copied()
                                .unwrap_or(0xDEAD_0000 + u32::from(sel))
                        };
                        r.push(0);
                        r.extend_from_slice(&v.to_le_bytes());
                    }
                }
                Ok(r)
            }
            // JTAG GET_INTERFACE_INFO
            (0x02, 0x01) => {
                let mut r = vec![0x01, 0x00, 1, 4];
                r.extend_from_slice(&32708u16.to_le_bytes());
                r.extend_from_slice(&0x0Fu32.to_le_bytes());
                r.extend_from_slice(&[0u8; 32]);
                Ok(r)
            }
            // JTAG SEQUENCE -> return simulated IDCODE + terminator
            (0x02, 0x07) => {
                let count = payload[1];
                let mut off = 2usize;
                let mut r = vec![0x07, 0x00];
                let mut capture_idx = 0usize;
                for _ in 0..count {
                    let info = payload[off];
                    off += 1;
                    let bits = if info & 0x3f == 0 { 64 } else { info & 0x3f };
                    let bytes = usize::from(bits).div_ceil(8);
                    let cap = info & 0x80 != 0;
                    if cap {
                        if bits == 32 && capture_idx == 0 {
                            r.extend_from_slice(&0x1000_563D_u32.to_le_bytes());
                        } else if bits == 32 {
                            r.extend_from_slice(&0u32.to_le_bytes());
                        } else {
                            r.resize(r.len() + bytes, 0xAA);
                        }
                        capture_idx += 1;
                    }
                    off += bytes;
                }
                Ok(r)
            }
            // JTAG EXECUTE
            (0x02, 0x02) => {
                let bits = u16::from_le_bytes(payload[2..4].try_into().unwrap());
                let tdo_bytes = usize::from(bits).div_ceil(8);
                let mut r = vec![0x02, 0x00];
                r.extend_from_slice(&bits.to_le_bytes());
                r.resize(4 + tdo_bytes, 0x5A);
                Ok(r)
            }
            // CJTAG primitives
            (0x05, 0x04) => {
                st.escape_count = payload[1];
                Ok(vec![0x04, 0x00])
            }
            (0x05, 0x05) => {
                st.oscan1_set = true;
                Ok(vec![0x05, 0x00])
            }
            (0x05, 0x06) => {
                st.zbs_count = u16::from_le_bytes(payload[1..3].try_into().unwrap());
                Ok(vec![0x06, 0x00])
            }
            // RISCV CSR_BATCH 0x39
            (0x01, 0x39) => {
                let count = payload[1];
                let mut r = vec![0x39, 0x00, 4, count];
                for i in 0..usize::from(count) {
                    let off = 2 + i * 11;
                    let kind = payload[off];
                    let csr = u16::from_le_bytes(payload[off + 1..off + 3].try_into().unwrap());
                    r.push(0);
                    let val = if kind == 0 { u64::from(csr) << 16 } else { 0 };
                    r.extend_from_slice(&val.to_le_bytes());
                }
                Ok(r)
            }
            // WCH Direct
            (0x04, 0x01) => {
                let mut r = vec![0x01, 0x00];
                r.extend_from_slice(&0x1153_8403u32.to_le_bytes());
                Ok(r)
            }
            (0x04, 0x02) => Ok(vec![0x02, 0x00]),
            other => Err(TransportError::Protocol(format!(
                "unmocked exchange {other:?}"
            ))),
        }
    }

    fn exchange_queued(
        &mut self,
        tunnel: u8,
        requests: &mut dyn Iterator<Item = (Vec<u8>, usize)>,
        on_reply: &mut dyn FnMut(Vec<u8>),
    ) -> Result<(), TransportError> {
        self.queued_chunks += 1;
        for (req, _exp) in requests {
            on_reply(self.exchange(tunnel, &req)?);
        }
        Ok(())
    }

    fn exchange_stream(
        &mut self,
        tunnel: u8,
        payload: &[u8],
    ) -> Result<Vec<Vec<u8>>, TransportError> {
        if (tunnel, payload[0]) == (0x01, 0x2D) {
            // PERIODIC_REGION_DUMP 0x2D reply frame (header 20 bytes + 2 sets * (8 + 4 bytes))
            let mut r = vec![0x2D, 0x00];
            r.extend_from_slice(&1u16.to_le_bytes()); // sequence
            r.extend_from_slice(&2u32.to_le_bytes()); // next_sample
            r.extend_from_slice(&24_000_000u32.to_le_bytes()); // probe_cpu_hz
            r.extend_from_slice(&1u16.to_le_bytes()); // region_count
            r.extend_from_slice(&2u16.to_le_bytes()); // count
            r.extend_from_slice(&0u16.to_le_bytes()); // frame_flags
            r.extend_from_slice(&4u32.to_le_bytes()); // sample_bytes
            for i in 0..2u64 {
                r.extend_from_slice(&(1000 + i * 2400).to_le_bytes());
                r.extend_from_slice(&(42u32 + i as u32).to_le_bytes());
            }
            return Ok(vec![r]);
        }
        Ok(vec![self.exchange(tunnel, payload)?])
    }

    fn exchange_deferred_response_with_status(
        &mut self,
        _: u8,
        _: &[Vec<u8>],
    ) -> Result<(Vec<u8>, u8), TransportError> {
        Ok((Vec::new(), 0))
    }

    fn max_payload(&self) -> usize {
        8180
    }
    fn set_max_payload(&mut self, _: usize) {}
    fn set_session_nonce(&mut self, _: u32) {}
}

fn build_session_with_wire(
    state: Arc<Mutex<WireSimState>>,
    wire: u8,
) -> Result<Session, ProberError> {
    let mut core = Session::new(Box::new(MockWireTransport::new(state)));
    core.init()?;
    if wire != 0 {
        core.configure_transport_pins(wire, 30_000_000)?;
    }
    Ok(core)
}

#[test]
fn probe_status_reads_through_an_open_session_without_reconfiguring_it() {
    let state = Arc::new(Mutex::new(WireSimState::default()));
    let core = build_session_with_wire(state.clone(), 2).unwrap();
    let client = RuntimeClient::open();
    let session = client
        .open_custom_session_for_test(
            SessionMode::RawTap,
            TransportType::Cjtag2WireOscan1,
            30_000_000,
            core,
        )
        .unwrap();
    state.lock().unwrap().exchanges.clear();
    let mut server = McpServer::new(McpContext::new(client, "mock:1"));
    let reply = server
        .handle_line(
            &json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {
                    "name": "probex_probe_discover",
                    "arguments": {"action": "status", "session_id": session.0}
                }
            })
            .to_string(),
        )
        .unwrap();
    let result = &reply["result"];
    assert_eq!(result["isError"], false, "{reply}");
    let status = &result["structuredContent"];
    assert_eq!(status["transport"]["clock_hz"], 30_000_000);
    assert_eq!(
        status["capabilities"]["available_transports"],
        json!(["cjtag2_wire_oscan1"])
    );
    assert_eq!(
        status["capabilities"]["cjtag_frequencies_hz"],
        json!([30_000_000])
    );
    assert_eq!(status["electrical"]["vref_mv"], 3300);
    assert_eq!(status["firmware"]["version"], "1.0");
    assert_eq!(status["capabilities"]["firmware_version"], "2.0");
    assert_eq!(status["query_errors"], json!([]));
    assert_eq!(
        state.lock().unwrap().exchanges,
        [
            (0, 0x20),
            (0, 0x2a),
            (0, 0x0b),
            (0, 0x22),
            (0, 0x27),
            (0, 0x27),
            (0, 0x08),
        ]
    );
}

#[test]
fn stdio_handshake_catalog_and_prompts() {
    let client = RuntimeClient::with_responder(|req, _| match req {
        IpcRequest::ListProbes => IpcResponse::Probes {
            probes: vec![ProbeInfo {
                handle: ProbeHandle("1:12".into()),
                product: Some("ProbeX Lite".into()),
                usb: UsbLocation {
                    vid: 0x34B7,
                    pid: 0x8003,
                    bus: "1".into(),
                    address: 12,
                    port_path: vec![1, 2],
                },
                serial: None,
                firmware: None,
            }],
        },
        _ => IpcResponse::Ok,
    });
    let mut server = McpServer::new(McpContext::new(client, "any"));

    let input = concat!(
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{},\"clientInfo\":{\"name\":\"test\",\"version\":\"1.0\"}}}\n",
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\",\"params\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"resources/list\",\"params\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"resources/templates/list\",\"params\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"prompts/list\",\"params\":{}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"resources/read\",\"params\":{\"uri\":\"probex://probes\"}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"prompts/get\",\"params\":{\"name\":\"debug-hardfault\",\"arguments\":{\"arch\":\"arm\"}}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\",\"params\":{\"name\":\"probex_probe_discover\",\"arguments\":{\"action\":\"list\"}}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"tools/call\",\"params\":{\"name\":\"probex_nonexistent\",\"arguments\":{}}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"tools/call\",\"params\":{\"name\":\"probex_probe_discover\",\"arguments\":\"bad\"}}\n",
        "{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"tools/call\",\"params\":{\"name\":\"probex_probe_discover\",\"arguments\":null}}\n",
        "{bad json\n"
    );

    let mut out = Vec::new();
    server.run_stdio(Cursor::new(input), &mut out).unwrap();
    let lines: Vec<Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();

    assert_eq!(lines.len(), 12); // 11 requests + 1 parse error (notification omitted)
    assert_eq!(lines[0]["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(lines[0]["result"]["serverInfo"]["name"], "probex-mcp");
    assert_eq!(
        lines[0]["result"]["serverInfo"]["version"],
        option_env!("PROBEX_BUNDLE_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
    );

    let tools = lines[1]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 29);
    assert!(tools.iter().any(|t| t["name"] == "probex_view"));
    assert!(tools.iter().any(|t| t["name"] == "probex_monitor"));
    assert!(tools.iter().any(|t| t["name"] == "probex_cpu_trace"));
    assert!(tools.iter().any(|t| t["name"] == "probex_cpu_monitor"));
    assert!(tools.iter().any(|t| t["name"] == "probex_spi"));
    assert!(tools.iter().any(|t| t["name"] == "probex_gpio"));
    for name in [
        "probex_probe_power_set",
        "probex_probe_bootloader",
        "probex_symbols_load",
        "probex_symbol_inspect",
        "probex_diagnose_fault",
        "probex_peripheral_read",
        "probex_peripheral_write",
    ] {
        assert!(
            tools.iter().any(|tool| tool["name"] == name),
            "missing {name}"
        );
    }
    for t in tools {
        assert!(!t["description"].as_str().unwrap().is_empty());
        assert_eq!(t["inputSchema"]["type"], "object");
        assert_eq!(
            t["outputSchema"]["type"], "object",
            "missing outputSchema on {}",
            t["name"]
        );
        assert!(t["annotations"].is_object());
    }

    assert_eq!(lines[2]["result"]["resources"].as_array().unwrap().len(), 6);
    assert_eq!(
        lines[3]["result"]["resourceTemplates"][0]["uriTemplate"],
        "probex://view/{id}"
    );
    assert_eq!(lines[4]["result"]["prompts"].as_array().unwrap().len(), 3);
    assert!(lines[5]["result"]["contents"][0]["text"]
        .as_str()
        .unwrap()
        .contains("1:12"));
    assert!(lines[6]["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap()
        .contains("0xE000ED28"));
    assert_eq!(lines[7]["result"]["isError"], false);
    assert_eq!(
        lines[7]["result"]["structuredContent"]["probes"][0]["handle"],
        "1:12"
    );
    assert_eq!(
        lines[7]["result"]["structuredContent"]["probes"][0]["product"],
        "ProbeX Lite"
    );
    assert_eq!(lines[8]["error"]["code"], -32602);
    assert_eq!(lines[9]["error"]["code"], -32602);
    assert_eq!(lines[10]["result"]["isError"], false);
    assert_eq!(lines[11]["error"]["code"], -32700);
}

#[test]
fn end_to_end_arm_raw_jtag_cjtag_periodic_and_rtt_over_wire_mock() {
    let state = Arc::new(Mutex::new(WireSimState::default()));
    let client = RuntimeClient::open();

    // Inject ARM SWD session
    let mut arm_core = build_session_with_wire(state.clone(), 0).unwrap();
    let probe_res = arm_core.arm_swd_probe(4_000_000).unwrap();
    assert_eq!(probe_res.dpidr, 0x6BA0_2477);
    let arm_sid = client
        .open_custom_session_for_test(
            SessionMode::ArmSwd,
            TransportType::Jtag4Wire,
            4_000_000,
            arm_core,
        )
        .unwrap();

    // Inject Raw cJTAG session
    let raw_core = build_session_with_wire(state.clone(), 2).unwrap();
    let raw_sid = client
        .open_custom_session_for_test(
            SessionMode::RawTap,
            TransportType::Cjtag2WireOscan1,
            30_000_000,
            raw_core,
        )
        .unwrap();

    // Inject RISC-V session with DM discovered (configures transport + DM)
    let mut riscv_core = Session::new(Box::new(MockWireTransport::new(state.clone())));
    riscv_core.init().unwrap();
    riscv_core.configure_transport(1, 30_000_000).unwrap();
    let riscv_sid = client
        .open_custom_session_for_test(
            SessionMode::Riscv,
            TransportType::Jtag4Wire,
            30_000_000,
            riscv_core,
        )
        .unwrap();

    let mut ctx = McpContext::new(client, "mock:1");
    ctx.register_session(ManagedSession {
        wch: None,
        id: arm_sid,
        probe: "mock:1".into(),
        arch: TargetArch::ArmSwd,
        transport: TransportType::Jtag4Wire,
        clock_hz: 4_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: Some(0x6BA0_2477),
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: [(0, 0x2000_1000)].into(),
        events: None,
        recent_events: VecDeque::new(),
    });
    ctx.register_session(ManagedSession {
        wch: None,
        id: raw_sid,
        probe: "mock:1".into(),
        arch: TargetArch::RawTap,
        transport: TransportType::Cjtag2WireOscan1,
        clock_hz: 30_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events: None,
        recent_events: VecDeque::new(),
    });
    ctx.register_session(ManagedSession {
        wch: None,
        id: riscv_sid,
        probe: "mock:1".into(),
        arch: TargetArch::Riscv,
        transport: TransportType::Jtag4Wire,
        clock_hz: 30_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events: None,
        recent_events: VecDeque::new(),
    });

    let mut server = McpServer::new(ctx);
    let call = |srv: &mut McpServer, tool: &str, args: Value| -> Value {
        let req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": tool, "arguments": args }
        });
        srv.handle_line(&req.to_string()).unwrap()["result"].clone()
    };

    // 1. ARM core control, memory write/read, 33-reg FPU+core batch dump, periodic dump, RTT read/write
    let r = call(
        &mut server,
        "probex_core_control",
        json!({ "session_id": arm_sid.0, "action": "halt" }),
    );
    assert_eq!(r["isError"], false);
    assert_eq!(r["structuredContent"]["result"]["halted"], true);

    let r = call(
        &mut server,
        "probex_memory_write",
        json!({
            "session_id": arm_sid.0, "address": "0x20000100", "data_hex": "78563412"
        }),
    );
    assert_eq!(r["isError"], false);

    let r = call(
        &mut server,
        "probex_memory_read",
        json!({
            "session_id": arm_sid.0, "address": "0x20000100", "length": 4, "format": "hex_words"
        }),
    );
    assert_eq!(r["structuredContent"]["data"][0], "0x12345678");

    let r = call(
        &mut server,
        "probex_register_dump",
        json!({
            "session_id": arm_sid.0, "group": "all"
        }),
    );
    assert_eq!(r["isError"], false);
    assert_eq!(
        r["structuredContent"]["registers"]["pc"]["hex"],
        "0x08001234"
    );
    assert!(r["structuredContent"]["registers"].get("s31").is_some());

    let r = call(
        &mut server,
        "probex_periodic_dump",
        json!({
            "session_id": arm_sid.0,
            "regions": [{ "address": "0x20000000", "length": 4 }],
            "period_us": 100,
            "sample_count": 4
        }),
    );
    assert_eq!(r["structuredContent"]["captured_sets"], 4);
    assert_eq!(r["structuredContent"]["samples"][0]["values"][0][0], 256);

    let r = call(
        &mut server,
        "probex_rtt",
        json!({
            "session_id": arm_sid.0, "action": "read", "channel": 0
        }),
    );
    assert_eq!(r["structuredContent"]["text"], "boot ok\n");

    let r = call(
        &mut server,
        "probex_rtt",
        json!({
            "session_id": arm_sid.0, "action": "write", "channel": 0, "text": "ping\n"
        }),
    );
    assert_eq!(r["structuredContent"]["confirmed_bytes"], 5);

    // The worker consumes the wire once. MCP consumers can reread the same cursor.
    state.lock().unwrap().rtt_read_once = false;
    let r = call(
        &mut server,
        "probex_monitor",
        json!({
            "action": "start", "session_id": arm_sid.0, "source": {"kind": "rtt", "ap": 0}
        }),
    );
    assert_eq!(r["isError"], false, "{r}");
    let stream = r["structuredContent"]["stream_id"].clone();
    let overlap = call(
        &mut server,
        "probex_rtt",
        json!({
            "session_id": arm_sid.0, "action": "read", "ap": 1, "control_addr": "0x20001000"
        }),
    );
    assert_eq!(overlap["structuredContent"]["error"]["code"], "rtt_in_use");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        let status = call(
            &mut server,
            "probex_monitor",
            json!({"action":"status", "stream_id": stream}),
        );
        if status["structuredContent"]["received_bytes"]
            .as_u64()
            .is_some_and(|bytes| bytes >= 8)
        {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{status}");
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let stopped = call(
        &mut server,
        "probex_monitor",
        json!({"action":"stop", "stream_id": stream}),
    );
    assert_eq!(stopped["structuredContent"]["state"], "stopped");
    let read_args = json!({"action":"read", "stream_id": stream, "cursor": "0", "max_bytes": 8});
    let cached = call(&mut server, "probex_monitor", read_args.clone());
    assert_eq!(cached["structuredContent"]["data_base64"], "Ym9vdCBvawo=");
    assert_eq!(cached["structuredContent"]["next_cursor"], "8");
    assert_eq!(call(&mut server, "probex_monitor", read_args), cached);
    let closed = call(
        &mut server,
        "probex_monitor",
        json!({"action":"close", "stream_id": stream}),
    );
    assert_eq!(closed["structuredContent"]["state"], "closed");

    // 2. Raw cJTAG OScan1 activation + IDCODE scan + JTAG execute
    let r = call(
        &mut server,
        "probex_cjtag_oscan1",
        json!({
            "session_id": raw_sid.0, "action": "activate_oscan1", "edges": 6
        }),
    );
    assert_eq!(r["isError"], false);
    assert_eq!(r["structuredContent"]["idcodes"][0], "0x1000563d");

    let r = call(
        &mut server,
        "probex_jtag_raw",
        json!({
            "session_id": raw_sid.0, "action": "execute", "bit_count": 16, "tms_hex": "ffff", "tdi_hex": "0000"
        }),
    );
    assert_eq!(r["isError"], false);
    assert_eq!(r["structuredContent"]["tdo_hex"], "5a5a");

    // 3. RISC-V ordered CSR batch & WCH direct register access
    let r = call(
        &mut server,
        "probex_register_batch",
        json!({
            "session_id": riscv_sid.0,
            "mode": "riscv_csr",
            "ops": [{ "op": "read", "csr": "0x300" }, { "op": "read", "csr": "0x7b1" }]
        }),
    );
    assert_eq!(r["isError"], false);
    assert_eq!(r["structuredContent"]["items"][0]["hex"], "0x03000000");

    let r = call(
        &mut server,
        "probex_riscv_dmi",
        json!({
            "session_id": riscv_sid.0, "action": "wch_reg_read", "address": "0x7c"
        }),
    );
    assert_eq!(r["structuredContent"]["hex"], "0x11538403");

    // 4. RISC-V PERIODIC_REGION_DUMP 0x2D + CSV export
    let csv_file = tempfile::Builder::new()
        .prefix("probex-mcp-test-periodic-")
        .suffix(".csv")
        .tempfile_in(std::env::current_dir().unwrap())
        .unwrap();
    let csv_path = csv_file.path().to_path_buf();
    let r = call(
        &mut server,
        "probex_periodic_dump",
        json!({
            "session_id": riscv_sid.0,
            "regions": [{ "address": "0x20000010", "length": 4, "access_size": 4 }],
            "period_us": 100,
            "sample_count": 2,
            "output_file": csv_path.to_str().unwrap()
        }),
    );
    assert_eq!(r["isError"], false);
    assert_eq!(r["structuredContent"]["captured_sets"], 2);
    assert_eq!(r["structuredContent"]["samples"][0]["values"][0][0], 42);
    let csv_text = std::fs::read_to_string(&csv_path).unwrap();
    assert!(csv_text.contains("index,cycles,t_us,r0_0x20000010"));
}
