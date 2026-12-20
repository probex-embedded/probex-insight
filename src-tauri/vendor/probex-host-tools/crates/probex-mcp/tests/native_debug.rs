// SPDX-License-Identifier: BSD-3-Clause

use std::sync::Mutex;

use probex_mcp::state::{ManagedSession, TargetArch};
use probex_mcp::{McpContext, McpServer};
use probex_proto::{
    Attribution, BreakpointKind, EventKind, IpcRequest, IpcResponse, MemoryReadMethod,
    ObservedStop, ResetKind, SessionId, StopEvent, StopReason, StopSnapshot, TargetState,
    TransportType, WatchpointOptions,
};
use probex_runtime::{EventStream, RuntimeClient};
use serde_json::{json, Value};

fn server(client: RuntimeClient, arch: TargetArch, events: Option<EventStream>) -> McpServer {
    let mut context = McpContext::new(client, "test");
    context.register_session(ManagedSession {
        wch: None,
        id: SessionId(1),
        probe: "test".into(),
        arch,
        transport: TransportType::Jtag4Wire,
        clock_hz: 25_000_000,
        board: None,
        default_hart: 1,
        harts: vec![0, 1],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: Default::default(),
        events,
        recent_events: Default::default(),
    });
    McpServer::new(context)
}

fn call(server: &mut McpServer, name: &str, arguments: Value) -> Value {
    let request = json!({
        "jsonrpc": "2.0", "id": 42, "method": "tools/call",
        "params": { "name": name, "arguments": arguments },
    });
    server.handle_line(&request.to_string()).unwrap()["result"].clone()
}

fn success(server: &mut McpServer, name: &str, arguments: Value) -> Value {
    let result = call(server, name, arguments);
    assert_eq!(result["isError"], false, "{result}");
    result["structuredContent"].clone()
}

#[test]
fn ordinary_and_advanced_watchpoints_use_the_runtime_options() {
    let point = Mutex::new(None);
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::SetWatchpoint {
            session: SessionId(1),
            kind: BreakpointKind::WatchWrite,
            addr,
            options,
        } => {
            *point.lock().unwrap() = Some((*addr, options.clone()));
            IpcResponse::BreakpointId { id: *addr }
        }
        IpcRequest::ListWatchpoints { .. } => IpcResponse::Watchpoints {
            points: point
                .lock()
                .unwrap()
                .clone()
                .into_iter()
                .map(|(addr, options)| (addr, options, 1))
                .collect(),
        },
        IpcRequest::ListBreakpoints { .. } => IpcResponse::Breakpoints {
            breakpoints: std::iter::once((0x2008, BreakpointKind::Hardware, true))
                .chain(
                    point
                        .lock()
                        .unwrap()
                        .iter()
                        .map(|(addr, _)| (*addr, BreakpointKind::WatchWrite, true)),
                )
                .collect(),
        },
        IpcRequest::ClearBreakpoint { addr: 0x2000, .. } => {
            *point.lock().unwrap() = None;
            IpcResponse::Ok
        }
        _ => panic!("unexpected {request:?}"),
    });
    let mut server = server(client, TargetArch::Riscv, None);
    let tool = "probex_breakpoints";
    let set = success(
        &mut server,
        tool,
        json!({ "action": "set_wp", "address": "0x2000" }),
    );
    assert_eq!(
        set["options"],
        serde_json::to_value(WatchpointOptions::default()).unwrap()
    );

    let set = success(
        &mut server,
        tool,
        json!({ "action": "set_wp", "address": "0x2000", "wp_length": 16, "wp_access_size": 4,
                "wp_value": "0xdeadbeef", "wp_value_mask": "0xff00" }),
    );
    assert_eq!(set["options"]["length"], 16);
    assert_eq!(set["options"]["access_size"], 4);
    assert_eq!(set["options"]["value"], 0xdead_beefu32);
    assert_eq!(set["options"]["value_mask"], 0xff00);
    assert_eq!(set["point_id"], 0x2000);
    let list = success(&mut server, tool, json!({ "action": "list_wp" }));
    assert_eq!(list["watchpoints"][0]["options"], set["options"]);
    assert_eq!(list["watchpoints"][0]["enabled"], true);
    let wrong_point = call(
        &mut server,
        tool,
        json!({ "action": "clear_wp", "address": "0x2008" }),
    );
    assert_eq!(wrong_point["isError"], true);
    success(
        &mut server,
        tool,
        json!({ "action": "clear_wp", "point_id": set["point_id"] }),
    );
    assert_eq!(
        success(&mut server, tool, json!({ "action": "list_wp" }))["watchpoints"],
        json!([])
    );
}

#[test]
fn waits_for_a_new_stop_and_resumes_only_the_matching_id() {
    let (tx, events) = EventStream::from_sender();
    let observed = Mutex::new(7);
    let stop = StopEvent {
        hart: 1,
        reason: StopReason::TriggerHit,
        pc: Some(0x8000_3010),
        attribution: Attribution::Unavailable,
        at: 15,
        cycle: None,
    };
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::GetStopSnapshot {
            session: SessionId(1),
        } => {
            let mut observed = observed.lock().unwrap();
            let id = *observed;
            if id == 7 {
                tx.send(EventKind::Stopped(stop.clone())).unwrap();
                *observed = 8;
            }
            IpcResponse::StopSnapshot {
                snapshot: StopSnapshot {
                    context_revision: Some(id),
                    hart: 1,
                    state: TargetState::Halted,
                    stop: Some(ObservedStop {
                        id,
                        event: stop.clone(),
                    }),
                },
            }
        }
        IpcRequest::StepIfStop {
            session: SessionId(1),
            hart: 1,
            stop_id,
            n: 2,
        } => IpcResponse::ConditionalStep {
            at: (*stop_id == 8).then_some(21),
        },
        IpcRequest::ResumeIfStop {
            session: SessionId(1),
            hart: 1,
            stop_id,
        } => IpcResponse::ConditionalResume {
            at: (*stop_id == 8).then_some(20),
        },
        _ => panic!("unexpected {request:?}"),
    });
    let mut server = server(client, TargetArch::Riscv, Some(events));
    let tool = "probex_core_control";
    let capabilities = success(&mut server, tool, json!({ "action": "capabilities" }));
    assert_eq!(capabilities["result"]["resume_guard"], "runtime");
    assert_eq!(capabilities["result"]["step_guard"], "runtime");
    for id in [7, 8] {
        let step = success(
            &mut server,
            tool,
            json!({"action":"step","if_stop_id":id,"steps":2}),
        );
        assert_eq!(step["result"]["guard_accepted"], id == 8);
        assert_eq!(step["result"]["stepped"], if id == 8 { 2 } else { 0 });
    }
    let wait = success(
        &mut server,
        tool,
        json!({ "action": "wait_stop", "after_stop_id": 7, "timeout_ms": 100 }),
    );
    assert_eq!(wait["result"]["stop_snapshot"]["stop"]["id"], 8);
    assert_eq!(wait["result"]["observation"]["stop_id"], 8);
    let status = success(&mut server, tool, json!({ "action": "status" }));
    assert_eq!(
        status["result"]["recent_events"].as_array().unwrap().len(),
        1
    );
    let timed_out = success(
        &mut server,
        tool,
        json!({ "action": "wait_stop", "after_stop_id": 8, "timeout_ms": 0 }),
    );
    assert_eq!(timed_out["result"]["timed_out"], true);
    assert_eq!(
        success(
            &mut server,
            tool,
            json!({ "action": "resume", "if_stop_id": 7 })
        )["result"]["resumed"],
        false
    );
    assert_eq!(
        success(
            &mut server,
            tool,
            json!({ "action": "resume", "if_stop_id": 8 })
        )["result"]["resumed"],
        true
    );
}

#[test]
fn mixed_gpr_batch_preserves_order_and_duplicate_results() {
    let a0 = Mutex::new(0x10u64);
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::ReadRegistersWide { names, .. } => {
            assert!(names.iter().all(|name| name == "a0"));
            IpcResponse::WideValues {
                values: vec![*a0.lock().unwrap(); names.len()],
            }
        }
        IpcRequest::WriteRegistersWide { writes, .. } => {
            assert_eq!(writes, &[("a0".into(), 0x20)]);
            *a0.lock().unwrap() = 0x20;
            IpcResponse::Ok
        }
        _ => panic!("unexpected {request:?}"),
    });
    let mut server = server(client, TargetArch::Riscv, None);
    let res = success(
        &mut server,
        "probex_register_batch",
        json!({ "mode": "riscv_gpr", "ops": [
            { "op": "read", "name": "a0" }, { "op": "write", "name": "a0", "value": "0x20" },
            { "op": "read", "name": "a0" }, { "op": "read", "name": "a0" }
        ]}),
    );
    assert_eq!(res["items"][0]["value"], 0x10);
    assert_eq!(res["items"][1]["op"], "write");
    assert_eq!(res["items"][2]["value"], 0x20);
    assert_eq!(res["items"][3]["value"], 0x20);
}

#[test]
fn routes_abstract_memory_and_profile_reset_without_substituting_paths() {
    let client = RuntimeClient::with_responder(|request, bulk| match request {
        IpcRequest::ReadMemoryVia {
            addr: 0x2000,
            len: 4,
            method: MemoryReadMethod::Abstract,
            ..
        } => IpcResponse::Data {
            data: vec![1, 2, 3, 4],
        },
        IpcRequest::WriteMemoryVia {
            addr: 0x2000,
            len: 4,
            method: MemoryReadMethod::Abstract,
            ..
        } => {
            assert_eq!(bulk, &[1, 2, 3, 4]);
            IpcResponse::Ok
        }
        IpcRequest::Reset { request, .. } => {
            assert_eq!(request.kind, ResetKind::SocWrite);
            assert_eq!(request.writes[0].mask, 255);
            assert_eq!(request.delay.default_ms, 25);
            IpcResponse::ResetOutcome {
                outcome: probex_proto::ResetOutcome {
                    mechanism_used: ResetKind::SocWrite,
                    halted: false,
                    hart_index: 1,
                },
            }
        }
        _ => panic!("unexpected {request:?}"),
    });
    let mut server = server(client, TargetArch::Riscv, None);
    let read = success(
        &mut server,
        "probex_memory_read",
        json!({ "address": "0x2000", "length": 4, "path": "abstract", "format": "hex_bytes" }),
    );
    assert_eq!(read["data"], "01020304");
    success(
        &mut server,
        "probex_memory_write",
        json!({ "address": "0x2000", "data_hex": "01020304", "path": "abstract" }),
    );
    success(
        &mut server,
        "probex_core_control",
        json!({ "action": "reset", "reset_request": {
            "kind": "soc_write", "delay": { "min_ms": 0, "default_ms": 25, "max_ms": 100 },
            "writes": [{ "addr": 4096, "value": 1, "mask": 255 }]
        }}),
    );
}

#[test]
fn exact_arm_access_is_refused_before_dispatch() {
    let client = RuntimeClient::with_responder(|request, _| panic!("unexpected {request:?}"));
    let mut server = server(client, TargetArch::ArmSwd, None);
    let result = call(
        &mut server,
        "probex_memory_read",
        json!({ "address": "0x20000001", "length": 1, "path": "exact", "width": 1 }),
    );
    assert_eq!(result["isError"], true);
}

#[test]
fn capabilities_report_the_negotiated_native_bit_and_dma_directions() {
    use probex_mcp::tools::probe_session::decode_interface_info;
    let mut info = probex_core::InterfaceInfo {
        major: 1,
        minor: 32,
        transport: 1,
        generation: 3,
        capabilities: 0,
        capabilities_ext: [0; 3],
        busy_response_count: None,
        idcode: 0x1000563d,
        dtmcs: 0,
        adaptive_extra_idle: 0,
        busy_retry_limit: 0,
    };
    assert_eq!(
        decode_interface_info(&info)["capabilities"]["rv32_native_debug"],
        false
    );
    info.capabilities_ext[0] =
        ((probex_core::CAP_RV32_NATIVE_DEBUG | probex_core::CAP_SBA_DMA_READ) >> 32) as u32;
    let parsed = decode_interface_info(&info);
    assert_eq!(parsed["capabilities"]["rv32_native_debug"], true);
    assert_eq!(parsed["capabilities"]["sba_dma_read"], true);
    assert_eq!(parsed["capabilities"]["sba_dma_write"], false);
}

fn step_snapshot(id: u64, at: u64) -> IpcResponse {
    IpcResponse::StopSnapshot {
        snapshot: StopSnapshot {
            context_revision: Some(id),
            hart: 1,
            state: TargetState::Halted,
            stop: Some(ObservedStop {
                id,
                event: StopEvent {
                    hart: 1,
                    reason: StopReason::SingleStep,
                    pc: Some(0x200),
                    attribution: Attribution::Unavailable,
                    at,
                    cycle: None,
                },
            }),
        },
    }
}

#[test]
fn stop_context_uses_one_live_wide_batch_and_preserves_step_receipt() {
    let calls = std::sync::Arc::new(Mutex::new(0));
    let count = calls.clone();
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::Step { n: 1, .. } => IpcResponse::Resumed { at: 25 },
        IpcRequest::GetStopSnapshot { .. } => step_snapshot(17, 25),
        IpcRequest::ReadRegistersWide { names, .. } => {
            *count.lock().unwrap() += 1;
            assert_eq!(names, &["pc", "sp", "ra", "a0", "a1"]);
            IpcResponse::WideValues {
                values: vec![0x1_0000_0200, 2, 3, 4, 5],
            }
        }
        _ => panic!("unexpected {request:?}"),
    });
    let mut s = server(client, TargetArch::Riscv, None);
    let out = success(
        &mut s,
        "probex_core_control",
        json!({"action":"step","context":"brief"}),
    );
    assert_eq!(out["result"]["stepped"], 1);
    let context = &out["result"]["context"];
    assert_eq!(context["stop_id"], 17);
    assert_eq!(context["registers"]["pc"], "0x100000200");
    assert_eq!(context["registers"]["a1"], "0x00000005");
    assert_eq!(*calls.lock().unwrap(), 1);
}

#[test]
fn never_attach_values_from_a_different_stop_or_retry_step() {
    for case in ["stale_step", "new_stop", "short_read"] {
        let calls = Mutex::new(0);
        let client = RuntimeClient::with_responder(move |request, _| match request {
            IpcRequest::Step { n: 1, .. } => {
                let mut n = calls.lock().unwrap();
                assert_eq!(*n, 0);
                *n += 1;
                IpcResponse::Resumed { at: 25 }
            }
            IpcRequest::GetStopSnapshot { .. } => {
                let mut n = calls.lock().unwrap();
                *n += 1;
                if *n == 2 && case != "stale_step" {
                    step_snapshot(1, 25)
                } else {
                    step_snapshot(2, 26)
                }
            }
            IpcRequest::ReadRegistersWide { names, .. } => {
                assert_ne!(case, "stale_step");
                assert_eq!(
                    names,
                    &["pc", "sp", "ra", "dcsr", "mstatus", "mepc", "mcause", "mtval"]
                );
                IpcResponse::WideValues {
                    values: vec![42; if case == "short_read" { 7 } else { 8 }],
                }
            }
            _ => panic!("unexpected {request:?}"),
        });
        let mut s = server(client, TargetArch::Riscv, None);
        let out = success(
            &mut s,
            "probex_core_control",
            json!({"action":"step","context":"fault"}),
        );
        assert_eq!(out["result"]["stepped"], 1);
        assert!(out["result"]["context"].is_null());
        assert_eq!(
            out["result"]["context_error"]["error"]["code"],
            if case == "short_read" {
                "unexpected"
            } else {
                "stop_changed"
            }
        );
    }
}

#[test]
fn context_is_opt_in_and_checked_before_control() {
    let client = RuntimeClient::with_responder(|request, _| match request {
        IpcRequest::GetStopSnapshot { .. } => step_snapshot(1, 25),
        _ => panic!("unexpected {request:?}"),
    });
    let mut s = server(client, TargetArch::Riscv, None);
    for args in [
        json!({"action":"step","context":"unknown"}),
        json!({"action":"resume","context":"brief"}),
    ] {
        assert_eq!(call(&mut s, "probex_core_control", args)["isError"], true);
    }
    let plain = success(
        &mut s,
        "probex_core_control",
        json!({"action":"stop_snapshot"}),
    );
    assert!(plain["result"].get("context").is_none());
    let timed = success(
        &mut s,
        "probex_core_control",
        json!({"action":"wait_stop","timeout_ms":0,"after_stop_id":1,"context":"brief"}),
    );
    assert_eq!(timed["result"]["timed_out"], true);
    assert!(timed["result"].get("context").is_none());
}

#[test]
fn fault_summary_includes_stop_and_live_trap_registers() {
    let client = RuntimeClient::with_responder(|request, _| match request {
        IpcRequest::GetStopSnapshot { .. } => step_snapshot(17, 25),
        IpcRequest::ReadRegistersWide { .. } => IpcResponse::WideValues {
            values: vec![0x200, 1, 2, 3, 4, 0x308, 5, 0x404],
        },
        _ => panic!("unexpected {request:?}"),
    });
    let mut s = server(client, TargetArch::Riscv, None);
    let reply = call(
        &mut s,
        "probex_core_control",
        json!({"action":"stop_snapshot","context":"fault"}),
    );
    let text = reply["content"][0]["text"].as_str().unwrap();
    for field in [
        "stop_id=17",
        "pc=0x00000200",
        "mepc=0x00000308",
        "mcause=0x00000005",
        "mtval=0x00000404",
    ] {
        assert!(text.contains(field), "{text}");
    }
}

#[test]
fn malformed_breakpoint_context_is_rejected_before_run_control() {
    let client = RuntimeClient::with_responder(|request, _| panic!("unexpected {request:?}"));
    let mut s = server(client, TargetArch::Riscv, None);
    for args in [
        json!({"action":"step","context":"breakpoint","max_frames":33}),
        json!({"action":"step","context":"brief","parameters":["x"]}),
        json!({"action":"step","locals":[]}),
        json!({"action":"step","pointer_ranges":[]}),
        json!({"action":"step","context":"brief","pointer_bytes":4}),
        json!({"action":"step","context":"breakpoint","pointer_bytes":1025}),
        json!({"action":"step","context":"breakpoint","locals":["p->q->r->s->t"]}),
        json!({"action":"step","callers":[{"frame":1}]}),
        json!({"action":"step","context":"breakpoint","callers":[{"frame":0}]}),
        json!({"action":"step","context":"breakpoint","locals":[42]}),
        json!({"action":"step","context":"breakpoint","parameters":vec!["x";17]}),
        json!({"action":"step","context":"brief","variables":["count"]}),
        json!({"action":"halt","context":"breakpoint","variables":["count"]}),
    ] {
        assert_eq!(call(&mut s, "probex_core_control", args)["isError"], true);
    }
}

#[test]
fn output_failure_still_closes_context() {
    let (sent, received) = std::sync::mpsc::channel();
    let client = RuntimeClient::with_responder(move |req, _| {
        if let IpcRequest::Detach { session, force } = req {
            sent.send((*session, *force)).unwrap();
        }
        IpcResponse::Ok
    });
    let mut server = server(client, TargetArch::Riscv, None);
    let input = b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\r\n";
    let mut out = [0_u8; 1];
    let err = server
        .run_stdio(input.as_slice(), out.as_mut_slice())
        .unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::WriteZero);
    assert_eq!(server.context_mut().active_session, None);
    assert_eq!(
        received.try_iter().collect::<Vec<_>>(),
        [(SessionId(1), true)]
    );
    assert!(server.context_mut().sessions.is_empty());
}

#[test]
fn arm_capture_preserves_the_receipt_when_registers_fail() {
    let client = RuntimeClient::with_responder(|request, _| {
        let IpcRequest::DaemonRpc { operation, payload } = request else {
            panic!("unexpected {request:?}");
        };
        let value = match operation.as_str() {
            "arm_native_capabilities" => json!({
                "tracked_cores":2, "tracked_points":4, "max_wait_ms":10, "actions":1022
            }),
            "arm_native_capture" => {
                assert_eq!(payload["ap"], 2);
                assert_eq!(payload["op"]["Resume"]["stop_id"], 41);
                json!([{
                    "action":3,"token":9,"status":probex_core::FirmwareStatus::Ok,
                    "cleanup":probex_core::FirmwareStatus::Ok,"command_attempted":true,
                    "command_accepted":true,"cpuid":null,"stop_id":42,"pc":4096,"detail":0,
                    "core":{"dhcsr":196611,"dfsr":2,"halted":true,"sleeping":false,"lockup":false,
                            "debug_enabled":true,"reset_sticky":false,"retire_sticky":false}
                }, {"Err":"lost register reply"}])
            }
            _ => panic!("unexpected {request:?}"),
        };
        IpcResponse::Json { value }
    });
    let mut server = server(client, TargetArch::ArmJtag, None);
    let reply = success(
        &mut server,
        "probex_core_control",
        json!({"action":"resume","ap":2,"if_stop_id":41,"context":"core"}),
    );
    let result = &reply["result"];
    assert_eq!(result["stop_id"], 42);
    assert_eq!(result["token"], 9);
    assert_eq!(result["context_error"]["error"]["code"], "register_capture");
    assert!(result.get("context").is_none());
}

#[test]
fn invalid_arm_capture_is_rejected_before_dispatch() {
    let client = RuntimeClient::with_responder(|request, _| panic!("unexpected {request:?}"));
    let mut server = server(client, TargetArch::ArmSwd, None);
    for args in [
        json!({"action":"reset","context":"core"}),
        json!({"action":"step","steps":2,"context":"core"}),
        json!({"action":"wait_stop","timeout_ms":5001,"context":"core"}),
        json!({"action":"resume","variables":["x"],"context":"core"}),
    ] {
        assert_eq!(
            call(&mut server, "probex_core_control", args)["isError"],
            true
        );
    }
}

#[test]
fn native_catalog_and_mutation_receipts_are_available_on_both_architectures() {
    use probex_proto::NativeDebugOperation;
    for (arch, link) in [
        (TargetArch::ArmSwd, "arm_swd"),
        (TargetArch::ArmJtag, "arm_jtag"),
        (TargetArch::Riscv, "riscv_jtag"),
    ] {
        let client = RuntimeClient::with_responder(move |request, _| {
            let IpcRequest::DaemonRpc { operation, payload } = request else {
                panic!("{request:?}")
            };
            let ok = probex_core::FirmwareStatus::Ok;
            let value = match operation.as_str() {
                "native_catalog" if arch == TargetArch::Riscv => json!({
                    "rv32": {"transports":[link], "operations":NativeDebugOperation::rv32(0xffff)}
                }),
                "native_catalog" => json!({
                    "cortex_m": {"transports":[link], "operations":NativeDebugOperation::cortex_m(1022)}
                }),
                "arm_native_capabilities" => {
                    json!({"tracked_cores":1,"tracked_points":4,"max_wait_ms":10,"actions":1022})
                }
                "rv32_native_result" => {
                    assert_eq!(payload["hart"], 1);
                    assert_eq!(payload["token"], 44);
                    json!({"hart":1,"token":44,"action":2,"status":ok,"cleanup":ok,"hart_flags":1,"dmstatus":0,"detail":[]})
                }
                "arm_native_result" => {
                    assert_eq!(payload["token"], 44);
                    json!({"action":8,"token":44,"status":ok,"cleanup":ok,"command_attempted":true,"command_accepted":true,"detail":0})
                }
                _ => panic!("{request:?}"),
            };
            IpcResponse::Json { value }
        });
        let mut s = server(client, arch, None);
        let caps = success(
            &mut s,
            "probex_core_control",
            json!({"action":"native_caps"}),
        );
        assert_eq!(caps["result"]["supported"], true, "{caps}");
        assert_eq!(caps["result"]["transports"], json!([link]));
        let common = caps["result"]["common_operations"].as_array().unwrap();
        for name in [
            "core_status",
            "stop_snapshot",
            "step",
            "hardware_point_inventory",
            "operation_result",
        ] {
            assert!(common.contains(&json!(name)));
        }
        let receipt = success(
            &mut s,
            "probex_core_control",
            json!({"action":"operation_result","token":44}),
        );
        assert_eq!(receipt["result"]["token"], 44);
    }
}

#[test]
fn arm_session_does_not_fall_back_when_catalog_excludes_cortex_m() {
    let client = RuntimeClient::with_responder(|request, _| {
        let IpcRequest::DaemonRpc { operation, .. } = request else {
            panic!("{request:?}")
        };
        assert_eq!(operation, "native_catalog");
        IpcResponse::Json {
            value: json!({"rv32":{"transports":["riscv_jtag"],"operations":["halt"]}}),
        }
    });
    let mut s = server(client, TargetArch::ArmSwd, None);
    let caps = success(
        &mut s,
        "probex_core_control",
        json!({"action":"native_caps"}),
    );
    assert_eq!(caps["result"]["supported"], false);
    assert_eq!(caps["result"]["transports"], json!([]));
    assert!(caps["result"]["common_operations"].is_null());
}

#[test]
fn cortex_lists_are_filtered_by_kind_and_ap() {
    let client = RuntimeClient::with_responder(|request, _| {
        let IpcRequest::DaemonRpc { operation, payload } = request else {
            panic!("{request:?}")
        };
        assert_eq!(operation, "arm_points");
        assert_eq!(payload["ap"], 2);
        IpcResponse::Json {
            value: json!([{"id":7,"address":64,"kind":BreakpointKind::Hardware},{"id":8,"address":128,"kind":BreakpointKind::WatchWrite}]),
        }
    });
    let mut s = server(client, TargetArch::ArmSwd, None);
    for (action, key, id) in [("list_bp", "breakpoints", 7), ("list_wp", "watchpoints", 8)] {
        let v = success(
            &mut s,
            "probex_breakpoints",
            json!({"action":action,"ap":2}),
        );
        assert_eq!(v[key].as_array().unwrap().len(), 1);
        assert_eq!(v[key][0]["point_id"], id);
    }
}

#[test]
fn cortex_context_skips_baseline_fault_registers_and_checks_the_same_stop() {
    for (view, cpuid, changed) in [
        ("brief", 0x410fc241u32, false),
        ("fault", 0x410cc601, false),
        ("fault", 0x410fc241, false),
        ("fault", 0x410fc241, true),
    ] {
        let client = RuntimeClient::with_responder(move |request, _| {
            let IpcRequest::DaemonRpc { operation, payload } = request else {
                panic!("{request:?}")
            };
            let ok = probex_core::FirmwareStatus::Ok;
            let receipt = json!({"action":1,"token":0,"status":ok,"cleanup":ok,"command_attempted":false,"command_accepted":false,"cpuid":cpuid,"stop_id":7,"pc":4096,"detail":0,"core":{"dhcsr":196611,"dfsr":2,"halted":true,"sleeping":false,"lockup":false,"debug_enabled":true,"reset_sticky":false,"retire_sticky":false}});
            let value = match operation.as_str() {
                "arm_native_capabilities" => {
                    json!({"tracked_cores":1,"tracked_points":4,"max_wait_ms":10,"actions":1022})
                }
                "arm_native_capture" => {
                    assert_eq!(payload["fault"], view == "fault");
                    let mut batch = json!({"cleanup_status":null,"items":[{"selector":15,"write":false,"status":null,"value":4096}]});
                    if view == "fault" && cpuid == 0x410fc241 {
                        batch["fault"] = json!([1, 2, 3, 4, 5, 6]);
                    }
                    if changed {
                        json!([receipt,{"Err":"stop changed"}])
                    } else {
                        json!([receipt,{"Ok":batch}])
                    }
                }
                _ => panic!("{request:?}"),
            };
            IpcResponse::Json { value }
        });
        let mut s = server(client, TargetArch::ArmSwd, None);
        let v = success(
            &mut s,
            "probex_core_control",
            json!({"action":"stop_snapshot","context":view}),
        );
        let r = &v["result"];
        if changed {
            assert!(r.get("context").is_none());
        } else {
            assert_eq!(r["context"]["registers"]["pc"], "0x00001000");
        }
        if r["context"]["fault"].is_object() {
            assert_eq!(r["context"]["fault"]["bfar"], "0x00000005");
        }
        assert_eq!(
            r["context"]["fault"].is_object(),
            view == "fault" && cpuid == 0x410fc241 && !changed
        );
        assert_eq!(r["context_error"].is_object(), changed);
    }
}

#[test]
fn cortex_clear_validates_identity_and_preserves_failed_receipts() {
    use probex_core::FirmwareStatus::*;
    let client = RuntimeClient::with_responder(|request, _| {
        let IpcRequest::DaemonRpc { operation, payload } = request else {
            panic!("{request:?}")
        };
        let value = match operation.as_str() {
            "arm_points" => {
                json!([{"id":7,"address":64,"kind":BreakpointKind::Hardware,"cleanup_required":true},{"id":8,"address":128,"kind":BreakpointKind::WatchWrite},{"id":9,"address":128,"kind":BreakpointKind::WatchRead}])
            }
            "arm_native_command" => {
                let install = payload["op"].get("Install").is_some();
                if !install {
                    assert_eq!(payload["op"]["Remove"]["point_id"], 7);
                }
                json!({"action":if install {7}else{8},"token":12,"status":IoFault,"cleanup":IoFault,"command_attempted":true,"command_accepted":false,"detail":1})
            }
            _ => panic!("{request:?}"),
        };
        IpcResponse::Json { value }
    });
    let mut s = server(client, TargetArch::ArmSwd, None);
    let name = "probex_breakpoints";
    let listed = success(&mut s, name, json!({"action":"list_bp"}));
    assert_eq!(listed["breakpoints"][0]["cleanup_required"], true);
    assert_eq!(listed["breakpoints"][0]["enabled"], false);
    for args in [
        json!({"action":"clear_bp","point_id":8}),
        json!({"action":"clear_bp","point_id":7,"address":128}),
        json!({"action":"clear_wp","address":128}),
    ] {
        assert_eq!(
            call(&mut s, name, args)["structuredContent"]["error"]["code"],
            "invalid_params"
        );
    }
    for (action, key, id) in [("clear_bp", "cleared", 7), ("set_bp", "set", 12)] {
        let result = call(&mut s, name, json!({"action":action,"address":64}));
        assert_eq!(result["isError"], true);
        let v = &result["structuredContent"];
        assert_eq!(v[key], false);
        assert_eq!(v["point_id"], id);
        assert_eq!(v["token"], 12);
    }
}
