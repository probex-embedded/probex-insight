// SPDX-License-Identifier: BSD-3-Clause

use std::collections::BTreeMap;
use std::sync::Arc;

use probex_mcp::state::{ManagedSession, TargetArch};
use probex_mcp::{ApprovalHook, McpContext, McpServer, ResponseTextMode, Toolset};
use probex_proto::{
    AgentSafetyPolicy, ApprovalDecision, ApprovalRequest, IpcRequest, IpcResponse, ProbeHandle,
    ProbeInfo, SessionId, TransportType, UsbLocation,
};
use probex_runtime::RuntimeClient;
use serde_json::{json, Value};

fn mock_client() -> RuntimeClient {
    RuntimeClient::with_responder(|request, _| match request {
        IpcRequest::ListProbes => IpcResponse::Probes {
            probes: vec![ProbeInfo {
                handle: ProbeHandle("mock".into()),
                usb: UsbLocation {
                    vid: 0x34b7,
                    pid: 0x0001,
                    bus: "1".into(),
                    address: 1,
                    port_path: Vec::new(),
                },
                product: Some("ProbeX".into()),
                serial: Some("PXOB-TEST".into()),
                firmware: None,
            }],
        },
        _ => IpcResponse::Ok,
    })
}

fn server(policy: AgentSafetyPolicy, toolset: Toolset, text: ResponseTextMode) -> McpServer {
    let ctx = McpContext::new(mock_client(), "any").with_policy(policy, toolset, text);
    McpServer::new(ctx)
}

fn initialize(server: &mut McpServer, version: &str) {
    let response = server
        .handle_line(
            &json!({
                "jsonrpc":"2.0",
                "id":1,
                "method":"initialize",
                "params":{"protocolVersion":version}
            })
            .to_string(),
        )
        .unwrap();
    assert_eq!(response["result"]["protocolVersion"], version);
}

fn call(server: &mut McpServer, id: u64, name: &str, arguments: Value) -> Value {
    server
        .handle_line(
            &json!({
                "jsonrpc":"2.0",
                "id":id,
                "method":"tools/call",
                "params":{"name":name,"arguments":arguments}
            })
            .to_string(),
        )
        .unwrap()["result"]
        .clone()
}

#[test]
fn read_only_policy_blocks_mutating_tools_before_runtime_dispatch() {
    let mut server = server(
        AgentSafetyPolicy {
            read_only: true,
            ..AgentSafetyPolicy::default()
        },
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    initialize(&mut server, "2025-06-18");
    let result = call(
        &mut server,
        2,
        "probex_session_open",
        json!({"mode":"riscv"}),
    );
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        "policy_denied"
    );
}

#[test]
fn discovered_probe_tool_is_read_only_and_high_risk_tools_are_split_out() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    let listed = server
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .unwrap();
    let tools = listed["result"]["tools"].as_array().unwrap();
    let discover = tools
        .iter()
        .find(|tool| tool["name"] == "probex_probe_discover")
        .unwrap();
    assert_eq!(discover["annotations"]["readOnlyHint"], true);
    assert!(!discover["inputSchema"]["properties"]["action"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "set_electrical" || value == "enter_bootloader"));
    for name in ["probex_probe_power_set", "probex_probe_bootloader"] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert_eq!(tool["annotations"]["readOnlyHint"], false);
        assert_eq!(tool["annotations"]["destructiveHint"], true);
    }
}

#[test]
fn high_risk_tools_fail_closed_without_foreground_approver() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    initialize(&mut server, "2025-06-18");
    for (id, name, args) in [
        (
            2,
            "probex_probe_power_set",
            json!({"preset":"3v3","confirm":true}),
        ),
        (
            3,
            "probex_probe_bootloader",
            json!({"destination":"isp","confirm":true}),
        ),
    ] {
        let result = call(&mut server, id, name, args);
        assert_eq!(result["isError"], true);
        assert_eq!(
            result["structuredContent"]["error"]["code"],
            "policy_denied"
        );
    }
}

#[test]
fn max_voltage_is_a_hard_local_ceiling_even_with_confirmation() {
    let mut server = server(
        AgentSafetyPolicy {
            allow_power_control: true,
            max_voltage_mv: 3300,
            ..AgentSafetyPolicy::default()
        },
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    initialize(&mut server, "2025-06-18");
    let result = call(
        &mut server,
        2,
        "probex_probe_power_set",
        json!({"preset":"5v0","confirm":true}),
    );
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        "policy_denied"
    );
}

#[test]
fn core_toolset_hides_raw_low_level_controls() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Core,
        ResponseTextMode::Summary,
    );
    let listed = server
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .unwrap();
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert!(!names.contains(&"probex_jtag_raw"));
    assert!(!names.contains(&"probex_cjtag_oscan1"));
    assert!(!names.contains(&"probex_riscv_dmi"));
}

#[test]
fn legacy_protocol_gets_one_compact_json_text_and_no_structured_duplicate() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    initialize(&mut server, "2024-11-05");
    let result = call(
        &mut server,
        2,
        "probex_probe_discover",
        json!({"action":"list"}),
    );
    assert!(result.get("structuredContent").is_none());
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with('{'));
    assert!(!text.contains('\n'));
}

#[test]
fn structured_protocol_defaults_to_summary_text_without_json_duplication() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    initialize(&mut server, "2025-06-18");
    let result = call(
        &mut server,
        2,
        "probex_probe_discover",
        json!({"action":"list"}),
    );
    assert!(result["structuredContent"]["probes"].is_array());
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(!text.contains('{'));
    assert!(!text.contains('\n'));
}

#[test]
fn full_json_mode_is_available_as_a_compatibility_switch() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::FullJson,
    );
    initialize(&mut server, "2025-06-18");
    let result = call(
        &mut server,
        2,
        "probex_probe_discover",
        json!({"action":"list"}),
    );
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with('{'));
    assert_eq!(
        serde_json::from_str::<Value>(text).unwrap(),
        result["structuredContent"]
    );
}

struct AllowAllApprovals;

impl ApprovalHook for AllowAllApprovals {
    fn approve(&self, request: &ApprovalRequest) -> ApprovalDecision {
        assert_eq!(request.risk, probex_proto::ApprovalRisk::EraseChip);
        ApprovalDecision::Allow
    }
}

#[test]
fn library_approval_hook_can_authorize_in_process_high_risk_tool() {
    let client = mock_client();
    let mut ctx = McpContext::new(client, "PXLITE-TEST")
        .with_policy(
            AgentSafetyPolicy::default(),
            Toolset::Full,
            ResponseTextMode::Summary,
        )
        .with_approval_hook(Arc::new(AllowAllApprovals));
    ctx.register_session(ManagedSession {
        wch: None,
        id: SessionId(7),
        probe: "PXLITE-TEST".into(),
        arch: TargetArch::Riscv,
        transport: TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: BTreeMap::new(),
        events: None,
        recent_events: Default::default(),
    });
    let mut server = McpServer::new(ctx);
    initialize(&mut server, "2025-06-18");
    let result = call(
        &mut server,
        2,
        "probex_flash",
        json!({"session_id":7,"action":"erase_chip","confirm":true}),
    );
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["structuredContent"]["chip_erased"], true);
}

#[test]
fn debug_toolset_exposes_core_debug_subset_and_hides_raw_and_peripheral_tools() {
    let mut server = server(
        AgentSafetyPolicy::default(),
        Toolset::Debug,
        ResponseTextMode::Summary,
    );
    let listed = server
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .unwrap();
    let names: Vec<_> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names.len(), 19, "unexpected debug toolset: {names:?}");
    for expected in [
        "probex_core_control",
        "probex_memory_read",
        "probex_flash",
        "probex_rtt",
        "probex_symbols_load",
        "probex_diagnose_fault",
        "probex_peripheral_read",
        "probex_periodic_dump",
    ] {
        assert!(names.contains(&expected), "missing {expected}");
    }
    for omitted in [
        "probex_jtag_raw",
        "probex_cjtag_oscan1",
        "probex_riscv_dmi",
        "probex_spi",
        "probex_gpio",
        "probex_view",
        "probex_monitor",
        "probex_cpu_trace",
        "probex_cpu_monitor",
        "probex_ram_speed_test",
    ] {
        assert!(!names.contains(&omitted), "unexpected {omitted}");
    }
}

#[test]
fn sandbox_rejects_escape_paths_across_memory_rtt_spi_and_view() {
    let base = std::env::temp_dir().join(format!("probex-mcp-sandbox-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let allowed = base.join("allowed");
    let outside = base.join("outside");
    std::fs::create_dir_all(&allowed).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let outside_in = outside.join("payload.bin");
    std::fs::write(&outside_in, b"\x01\x02\x03\x04").unwrap();
    let outside_preset = outside.join("preset.json");
    std::fs::write(&outside_preset, "{}").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside_preset, allowed.join("escape_link.json")).unwrap();
    }

    let policy = AgentSafetyPolicy {
        allowed_artifact_roots: vec![allowed.clone()],
        ..AgentSafetyPolicy::default()
    };
    let mut ctx = McpContext::new(mock_client(), "PXLITE-TEST").with_policy(
        policy,
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    ctx.register_session(ManagedSession {
        wch: None,
        id: SessionId(7),
        probe: "PXLITE-TEST".into(),
        arch: TargetArch::Riscv,
        transport: TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: BTreeMap::new(),
        events: None,
        recent_events: Default::default(),
    });
    let mut srv = McpServer::new(ctx);
    initialize(&mut srv, "2025-06-18");

    let assert_denied = |srv: &mut McpServer, id: u64, tool: &str, args: Value| {
        let result = call(srv, id, tool, args);
        assert_eq!(
            result["isError"], true,
            "{tool} unexpectedly passed: {result}"
        );
        assert_eq!(
            result["structuredContent"]["error"]["code"], "policy_denied",
            "{tool} wrong error code: {result}"
        );
    };

    let outside_out = outside.join("dump.bin").display().to_string();
    let outside_in_str = outside_in.display().to_string();
    let outside_preset_str = outside_preset.display().to_string();

    assert_denied(
        &mut srv,
        2,
        "probex_memory_read",
        json!({"session_id":7,"address":0x20000000u64,"size":4,"output_file":outside_out}),
    );
    assert_denied(
        &mut srv,
        3,
        "probex_memory_write",
        json!({"session_id":7,"address":0x20000000u64,"file_path":outside_in_str}),
    );
    assert_denied(
        &mut srv,
        4,
        "probex_rtt",
        json!({"session_id":7,"action":"write","file_path":outside_in_str}),
    );
    assert_denied(
        &mut srv,
        5,
        "probex_rtt",
        json!({"session_id":7,"action":"read","output_file":outside.join("rtt.bin").display().to_string()}),
    );
    assert_denied(
        &mut srv,
        6,
        "probex_spi",
        json!({"action":"execute","clock_hz":1000000,"steps":[{"op":"transfer","tx_hex":"9f","rx_len":1}],"output_file":outside.join("spi1.bin").display().to_string()}),
    );
    assert_denied(
        &mut srv,
        7,
        "probex_spi",
        json!({"action":"execute","clock_hz":1000000,"repeat":2,"steps":[{"op":"transfer","tx_hex":"9f","rx_len":1}],"output_file":outside.join("spi2.bin").display().to_string()}),
    );
    assert_denied(
        &mut srv,
        8,
        "probex_view",
        json!({"action":"load","file_path":outside_preset_str}),
    );
    assert_denied(
        &mut srv,
        9,
        "probex_view",
        json!({"action":"replay","file_path":outside_in_str}),
    );
    #[cfg(unix)]
    assert_denied(
        &mut srv,
        10,
        "probex_view",
        json!({"action":"load","file_path":allowed.join("escape_link.json").display().to_string()}),
    );

    let packaged = call(
        &mut srv,
        11,
        "probex_view",
        json!({"action":"package","view":{"title":"T","rows":[[{"kind":"events"}]]}}),
    );
    assert_eq!(packaged["isError"], false, "{packaged}");
    let view_id = packaged["structuredContent"]["view_id"].as_u64().unwrap();
    assert_denied(
        &mut srv,
        12,
        "probex_view",
        json!({"action":"save","view_id":view_id,"file_path":outside.join("preset_save.json").display().to_string()}),
    );
    assert_denied(
        &mut srv,
        13,
        "probex_view",
        json!({"action":"record_start","view_id":view_id,"file_path":outside.join("rec.pxv").display().to_string()}),
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn dynamic_toolset_transitions_respect_policy_ceilings_and_lock() {
    let client = RuntimeClient::with_responder(|request, _| match request {
        IpcRequest::AttachRaw { .. } => IpcResponse::Json {
            value: json!({
                "session": 88,
                "transport": "jtag4_wire",
                "clock_hz": 1_000_000,
                "jtag_info": {
                    "major": 2,
                    "minor": 0,
                    "max_cycles": 4096,
                    "capabilities": 0,
                    "jtag_freq_bitmap": [0, 0, 0, 0],
                    "cjtag_freq_bitmap": [0, 0, 0, 0]
                }
            }),
        },
        _ => IpcResponse::Ok,
    });
    let ctx = McpContext::new(client.clone(), "PXLITE-TEST").with_policy(
        AgentSafetyPolicy::default(),
        Toolset::Debug,
        ResponseTextMode::Summary,
    );
    let mut srv = McpServer::new(ctx);
    let init = srv
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#)
        .unwrap();
    assert_eq!(init["result"]["capabilities"]["tools"]["listChanged"], true);

    // Calling a tool omitted by --toolset debug must fail with JSON-RPC -32602.
    let disabled_call = srv
        .handle_line(r#"{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"probex_spi","arguments":{"action":"capabilities"}}}"#)
        .unwrap();
    assert_eq!(disabled_call["error"]["code"], -32602);

    // Read-only mode still allows non-mutating toolset switching when unlocked.
    let mut ro_srv = server(
        AgentSafetyPolicy {
            read_only: true,
            ..AgentSafetyPolicy::default()
        },
        Toolset::Debug,
        ResponseTextMode::Summary,
    );
    initialize(&mut ro_srv, "2025-06-18");
    let ro_switch = call(
        &mut ro_srv,
        2,
        "probex_session_manage",
        json!({"action":"set_toolset","toolset":"core"}),
    );
    assert_eq!(ro_switch["isError"], false, "{ro_switch}");
    assert_eq!(ro_switch["structuredContent"]["toolset"], "core");

    let frames = srv.handle_line_frames(
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probex_session_manage","arguments":{"action":"set_toolset","toolset":"core"}}}"#,
    );
    assert_eq!(frames.len(), 2, "{frames:?}");
    assert_eq!(frames[0]["method"], "notifications/tools/list_changed");
    assert_eq!(frames[1]["result"]["isError"], false);
    assert_eq!(frames[1]["result"]["structuredContent"]["toolset"], "core");
    assert_eq!(frames[1]["result"]["structuredContent"]["tool_count"], 26);

    let listed = srv
        .handle_line(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}"#)
        .unwrap();
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 26);

    // Reset back to debug, then confirm attach_raw promotes toolset to full.
    let _ = call(
        &mut srv,
        4,
        "probex_session_manage",
        json!({"action":"set_toolset","toolset":"debug"}),
    );
    let raw_frames = srv.handle_line_frames(
        r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"probex_session_open","arguments":{"mode":"raw"}}}"#,
    );
    assert_eq!(raw_frames.len(), 2, "{raw_frames:?}");
    assert_eq!(raw_frames[0]["method"], "notifications/tools/list_changed");
    assert_eq!(
        raw_frames[1]["result"]["structuredContent"]["toolset_unlocked"],
        "full"
    );

    // Core preset must refuse escalation to full.
    let mut core_srv = server(
        AgentSafetyPolicy::default(),
        Toolset::Core,
        ResponseTextMode::Summary,
    );
    initialize(&mut core_srv, "2025-06-18");
    let denied = call(
        &mut core_srv,
        2,
        "probex_session_manage",
        json!({"action":"set_toolset","toolset":"full"}),
    );
    assert_eq!(denied["isError"], true);
    assert_eq!(
        denied["structuredContent"]["error"]["code"],
        "policy_denied"
    );

    // Locked toolset advertises listChanged=false and denies any switch.
    let locked_ctx = McpContext::new(client, "PXLITE-TEST")
        .with_policy(
            AgentSafetyPolicy::default(),
            Toolset::Debug,
            ResponseTextMode::Summary,
        )
        .with_locked_toolset(true);
    let mut locked_srv = McpServer::new(locked_ctx);
    let locked_init = locked_srv
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#)
        .unwrap();
    assert_eq!(
        locked_init["result"]["capabilities"]["tools"]["listChanged"],
        false
    );
    let locked_call = call(
        &mut locked_srv,
        2,
        "probex_session_manage",
        json!({"action":"set_toolset","toolset":"full"}),
    );
    assert_eq!(locked_call["isError"], true);
    assert_eq!(
        locked_call["structuredContent"]["error"]["code"],
        "policy_denied"
    );
}

#[test]
fn empty_artifact_roots_and_oversized_inline_payloads_fail_closed() {
    let base = std::env::temp_dir().join(format!("probex-mcp-empty-roots-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    let sample_elf = base.join("outside.elf");
    std::fs::write(&sample_elf, b"not-even-read").unwrap();

    // Disjoint intersection produces empty allowed_artifact_roots: must deny all paths.
    let mut empty_ctx = McpContext::new(mock_client(), "PXLITE-TEST").with_policy(
        AgentSafetyPolicy {
            allowed_artifact_roots: Vec::new(),
            ..AgentSafetyPolicy::default()
        },
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    empty_ctx.register_session(ManagedSession {
        wch: None,
        id: SessionId(7),
        probe: "PXLITE-TEST".into(),
        arch: TargetArch::Riscv,
        transport: TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: BTreeMap::new(),
        events: None,
        recent_events: Default::default(),
    });
    let mut empty_srv = McpServer::new(empty_ctx);
    initialize(&mut empty_srv, "2025-06-18");
    let denied = call(
        &mut empty_srv,
        3,
        "probex_memory_read",
        json!({"address":0x2000_0000u64,"length":4,"output_file":"out.bin"}),
    );
    assert_eq!(denied["isError"], true, "{denied}");
    assert_eq!(
        denied["structuredContent"]["error"]["code"],
        "policy_denied"
    );

    // Inline payload exceeding the 1 MiB RTT limit must fail before reaching transport.
    let mut ctx = McpContext::new(mock_client(), "PXLITE-TEST").with_policy(
        AgentSafetyPolicy {
            allowed_artifact_roots: vec![base.clone()],
            ..AgentSafetyPolicy::default()
        },
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    ctx.register_session(ManagedSession {
        wch: None,
        id: SessionId(8),
        probe: "PXLITE-TEST".into(),
        arch: TargetArch::Riscv,
        transport: TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: 0,
        harts: vec![0],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: BTreeMap::new(),
        events: None,
        recent_events: Default::default(),
    });
    let mut srv = McpServer::new(ctx);
    initialize(&mut srv, "2025-06-18");
    let huge_text = "A".repeat(1024 * 1024 + 1);
    let oversized = call(
        &mut srv,
        5,
        "probex_rtt",
        json!({"action":"write","text":huge_text}),
    );
    assert_eq!(oversized["isError"], true, "{oversized}");
    assert_eq!(
        oversized["structuredContent"]["error"]["code"],
        "file_too_large"
    );

    // Inline flash data_hex paired with an outside-root file_path must still fail sandbox validation.
    let outside = std::env::temp_dir().join(format!(
        "probex-mcp-flash-outside-{}.elf",
        std::process::id()
    ));
    std::fs::write(&outside, b"1234").unwrap();
    let flash_escape = call(
        &mut srv,
        6,
        "probex_flash",
        json!({"action":"program","address":0x8000_0000u64,"data_hex":"deadbeef","file_path":outside.display().to_string()}),
    );
    assert_eq!(flash_escape["isError"], true, "{flash_escape}");
    assert_eq!(
        flash_escape["structuredContent"]["error"]["code"],
        "policy_denied"
    );

    let _ = std::fs::remove_file(&outside);
    let _ = std::fs::remove_dir_all(&base);
}
