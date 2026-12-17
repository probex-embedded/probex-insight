// SPDX-License-Identifier: BSD-3-Clause

#![cfg(unix)]

use std::collections::{BTreeMap, BTreeSet};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::Arc;
use std::thread;

use probex_mcp::{McpContext, McpServer, ResponseTextMode, Toolset};
use probex_proto::{
    AgentSafetyPolicy, BootstrapMode, DaemonClientAuth, IpcRequest, IpcResponse, ProbeHandle,
    ProbeInfo, ProbeKey, RttChannels, UsbLocation,
};
use probex_runtime::{
    daemon::RuntimeService,
    ipc::{
        auth::AgentToken,
        client::DaemonClient,
        transport_unix::{serve_connection, ConnectionContext},
    },
    RuntimeClient,
};
use serde_json::{json, Value};

fn schema_type_matches(value: &Value, expected: &str) -> bool {
    match expected {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "number" => value.is_number(),
        other => panic!("unsupported JSON schema type '{other}'"),
    }
}

fn validate_schema(path: &str, value: &Value, schema: &Value) -> Result<(), String> {
    if let Some(variants) = schema
        .get("anyOf")
        .or_else(|| schema.get("oneOf"))
        .and_then(Value::as_array)
    {
        if variants
            .iter()
            .any(|sub| validate_schema(path, value, sub).is_ok())
        {
            return Ok(());
        }
        return Err(format!(
            "{path}: value {value} did not match anyOf/oneOf {schema}"
        ));
    }

    if let Some(expected_type) = schema.get("type") {
        let matched = match expected_type {
            Value::String(kind) => schema_type_matches(value, kind),
            Value::Array(kinds) => kinds
                .iter()
                .filter_map(Value::as_str)
                .any(|kind| schema_type_matches(value, kind)),
            other => return Err(format!("{path}: invalid schema type specifier {other}")),
        };
        if !matched {
            return Err(format!(
                "{path}: expected type {expected_type}, got {value}"
            ));
        }
    }

    if let Some(allowed) = schema.get("enum").and_then(Value::as_array) {
        if !allowed.iter().any(|candidate| candidate == value) {
            return Err(format!("{path}: value {value} not in enum {allowed:?}"));
        }
    }

    if let Some(obj) = value.as_object() {
        if let Some(required) = schema.get("required").and_then(Value::as_array) {
            for key in required.iter().filter_map(Value::as_str) {
                if !obj.contains_key(key) {
                    return Err(format!("{path}: missing required key '{key}' in {value}"));
                }
            }
        }
        let properties = schema.get("properties").and_then(Value::as_object);
        let forbid_extra = (!path.contains('.'))
            || (properties.is_some()
                && schema.get("additionalProperties").and_then(Value::as_bool) != Some(true));
        for (key, prop_val) in obj {
            let child_path = format!("{path}.{key}");
            if let Some(prop_schema) = properties.and_then(|props| props.get(key)) {
                validate_schema(&child_path, prop_val, prop_schema)?;
            } else if forbid_extra {
                return Err(format!("{child_path}: unexpected additional property"));
            }
        }
    }

    if let Some(arr) = value.as_array() {
        if let Some(item_schema) = schema.get("items") {
            for (idx, item) in arr.iter().enumerate() {
                validate_schema(&format!("{path}[{idx}]"), item, item_schema)?;
            }
        }
    }

    Ok(())
}

fn build_contract_client(
    artifact_root: &Path,
    policy: AgentSafetyPolicy,
) -> (RuntimeClient, thread::JoinHandle<()>) {
    let mock = RuntimeClient::with_responder(|request, _| match request {
        IpcRequest::ListProbes => IpcResponse::Probes {
            probes: vec![ProbeInfo {
                handle: ProbeHandle("1:1".into()),
                usb: UsbLocation {
                    vid: 0x34b7,
                    pid: 0x0001,
                    bus: "1".into(),
                    address: 1,
                    port_path: Vec::new(),
                },
                product: Some("ProbeX".into()),
                serial: Some("PX-SCHEMA-TEST".into()),
                firmware: None,
            }],
        },
        IpcRequest::ProbeCapabilities { .. } => IpcResponse::Capabilities {
            capabilities: serde_json::from_value(json!({
                "maximum_hz": 30_000_000u32,
                "frequencies_hz": [1_000_000u32, 10_000_000u32],
                "supports_sub_1mhz": true,
                "available_transports": ["jtag4_wire"]
            }))
            .unwrap(),
        },
        IpcRequest::ProbeStatusQuery { .. } => IpcResponse::Json {
            value: json!({
                "probe": null,
                "capabilities": {
                    "maximum_hz": 30_000_000u32,
                    "frequencies_hz": [1_000_000u32, 10_000_000u32],
                    "supports_sub_1mhz": true,
                    "available_transports": ["jtag4_wire"]
                },
                "max_wire_payload": 8180,
                "firmware": null,
                "transport": null,
                "electrical_capabilities": null,
                "electrical": null,
                "usb_diagnostics": null,
                "query_errors": []
            }),
        },
        IpcRequest::Attach { .. } => IpcResponse::Opened {
            opened: probex_proto::SessionOpened {
                wch: None,
                session: probex_proto::SessionId(1),
                transport: probex_proto::TransportType::Jtag4Wire,
                clock_hz: 10_000_000,
            },
        },
        IpcRequest::AttachArmSwd { .. } => IpcResponse::Json {
            value: json!({
                "session": 2,
                "clock_hz": 4_000_000,
                "ack": 1,
                "dpidr": 0x6ba0_2477u32,
                "power_up": {
                    "ctrl_stat": 0xf000_0000u32,
                    "debug_powered": true,
                    "system_powered": true
                }
            }),
        },
        IpcRequest::AttachRaw { .. } => IpcResponse::Json {
            value: json!({
                "session": 3,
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
        IpcRequest::Status { .. } => IpcResponse::SessionState {
            state: Box::new(probex_proto::SessionState {
                target_state: probex_proto::TargetState::Halted,
                transport: probex_proto::TransportType::Jtag4Wire,
                control_lease: None,
                breakpoints: probex_proto::BreakpointStatus {
                    hardware: 0,
                    software: 0,
                    slots_total: 4,
                },
                sampling: probex_proto::SamplingStatus {
                    running: false,
                    frequency_hz: 0,
                    error: None,
                },
                claims: Vec::new(),
                observations: 0,
                event_subscriptions: 0,
                frames: None,
                usb: None,
            }),
        },
        IpcRequest::GetState { .. } => IpcResponse::State {
            state: probex_proto::TargetState::Halted,
        },
        IpcRequest::ReadMemory { len, .. } | IpcRequest::ReadMemoryVia { len, .. } => {
            IpcResponse::Data {
                data: vec![0x11; *len as usize],
            }
        }
        IpcRequest::WriteMemory { .. } | IpcRequest::WriteMemoryVia { .. } => IpcResponse::Ok,
        IpcRequest::ReadRegistersWide { names, .. } => IpcResponse::WideValues {
            values: vec![0x2000_0000; names.len()],
        },
        IpcRequest::SetBreakpoint { .. } | IpcRequest::SetWatchpoint { .. } => {
            IpcResponse::BreakpointId { id: 1 }
        }
        IpcRequest::ListBreakpoints { .. } => IpcResponse::Breakpoints {
            breakpoints: vec![
                (0x0000_1000, probex_proto::BreakpointKind::Hardware, true),
                (0x2000_0000, probex_proto::BreakpointKind::WatchWrite, true),
            ],
        },
        IpcRequest::ListWatchpoints { .. } => IpcResponse::Watchpoints {
            points: vec![(0x2000_0000, probex_proto::WatchpointOptions::default(), 1)],
        },
        IpcRequest::ProbeWatchpointCapabilities { .. } => IpcResponse::WatchpointCapabilities {
            capabilities: probex_proto::WatchpointCapabilities {
                slot_count: 2,
                slots: Vec::new(),
            },
        },
        IpcRequest::FlashGeometry { .. } | IpcRequest::FlashGeometryPreserveRunState { .. } => {
            IpcResponse::Geometry {
                geometry: probex_proto::FlashGeometry {
                    total_size: 0x0010_0000,
                    page_size: 256,
                    sector_size: 4096,
                    block_size: 65536,
                    jedec_id: Some([0xef, 0x40, 0x15]),
                    jedec_continuations: None,
                    sfdp: None,
                    legacy_id: None,
                    uid_read_valid: None,
                },
            }
        }
        IpcRequest::FlashSfdp { .. } => IpcResponse::FlashSfdp {
            data: probex_proto::FlashSfdp {
                major: 1,
                minor: 6,
                parameters: Vec::new(),
                truncated: false,
            },
        },
        IpcRequest::FlashRead { len, .. } => IpcResponse::Data {
            data: vec![0xaa; *len as usize],
        },
        IpcRequest::FlashChecksums { .. } => IpcResponse::FlashChecksums {
            checksums: Some(vec![0x1234_5678]),
        },
        IpcRequest::FlashVerifyBlank { .. } => IpcResponse::FlashBlank { blank: true },
        IpcRequest::RttChannels { .. } => IpcResponse::RttChannels {
            channels: Some(RttChannels {
                control_block: 0x2000_0100,
                extent: 64,
                up: Vec::new(),
                down: Vec::new(),
            }),
        },
        IpcRequest::ReadRtt { .. } => IpcResponse::Data { data: Vec::new() },
        IpcRequest::RttRingRead { .. } => IpcResponse::Json {
            value: json!({
                "status": "empty",
                "generation": 1,
                "next_cursor": 0,
                "dropped_bytes": 0,
                "bytes": []
            }),
        },
        IpcRequest::RttRingStatus { .. } => IpcResponse::Json {
            value: json!({
                "generation": 1,
                "head_offset": 0,
                "tail_offset": 0,
                "capacity": 65536
            }),
        },
        IpcRequest::RamSpeedTest { addr, len, .. } => IpcResponse::RamSpeed {
            speed: probex_proto::RamSpeed {
                addr: *addr,
                len: *len,
                runs: 1,
                write_bytes_per_second: 100_000.0,
                read_bytes_per_second: 200_000.0,
                verified: true,
                restored: true,
            },
        },
        IpcRequest::DmiRead { .. } | IpcRequest::TargetSetup { .. } => {
            IpcResponse::Value { value: 0x0003_0c82 }
        }
        IpcRequest::DmiWrite { .. } | IpcRequest::SelectHart { .. } => IpcResponse::Ok,
        IpcRequest::ReadRegister { .. } => IpcResponse::Value { value: 0x0000_0001 },
        IpcRequest::DaemonRpc { operation, .. } => match operation.as_str() {
            "set_electrical_preset" => IpcResponse::Json {
                value: json!({
                    "preset": 1,
                    "preset_label": "3.3V",
                    "flags": 0,
                    "reconnect_required": false
                }),
            },
            "enter_bootloader" => IpcResponse::Json { value: json!({}) },
            "spi_capabilities" => IpcResponse::Json { value: json!([]) },
            "spi_execute" => IpcResponse::Json {
                value: json!({
                    "clocks": [[0, 1_000_000]],
                    "responses": [[0xef, 0x40, 0x18]],
                    "unconfirmed_steps": 0,
                    "step_error": null,
                    "close_error": null
                }),
            },
            "gpio_capabilities" => IpcResponse::Json { value: json!([]) },
            "dm_info" => IpcResponse::Json {
                value: json!({
                    "version": 2,
                    "hartsel_bits": 1,
                    "datacount": 2,
                    "progbufsize": 4,
                    "sbasize": 32,
                    "sbaccess_mask": 0x0f,
                    "dmstatus": 0x0003_0c82u32,
                    "abstractcs": 0,
                    "sbcs": 0,
                    "capabilities": 0
                }),
            },
            "interface_info" | "interface_capabilities" => IpcResponse::Json {
                value: json!({
                    "major": 2,
                    "minor": 0,
                    "transport": 1,
                    "generation": 1,
                    "idcode": 0x1000_563d_u32,
                    "dtmcs": 0x0000_0071u32,
                    "capabilities": 0,
                    "capabilities_ext": [0, 0, 0],
                    "adaptive_extra_idle": 0,
                    "busy_retry_limit": 0,
                    "busy_response_count": 0
                }),
            },
            "arm_core_status" => IpcResponse::Json {
                value: json!({
                    "halted": true,
                    "sleeping": false,
                    "lockup": false,
                    "debug_enabled": true,
                    "reset_sticky": false,
                    "retire_sticky": false,
                    "dhcsr": 0x0003_0003u32,
                    "dfsr": 0
                }),
            },
            "arm_native_capabilities" => IpcResponse::Json { value: Value::Null },
            "arm_mem_read" => IpcResponse::Json {
                value: json!([0x10, 0x24, 0x0f, 0x41]), // M4 CPUID in arm_mem_read word
            },
            "arm_core_registers_batch" | "arm_core_registers_batch_guarded" => IpcResponse::Json {
                value: json!({
                    "items": [
                        {"selector": 0, "write": false, "status": null, "value": 0x0800_0100u32},
                        {"selector": 13, "write": false, "status": null, "value": 0x2000_2000u32},
                        {"selector": 14, "write": false, "status": null, "value": 0xffff_fff9u32}
                    ],
                    "cleanup_status": null
                }),
            },
            "arm_dap_batch" => IpcResponse::Json {
                value: json!({
                    "execution_packets": 1,
                    "completed": [{"ack": 1, "value": 0x0000_0003u32, "status": "Ok"}],
                    "failure": null
                }),
            },
            "csr_batch" => IpcResponse::Json {
                value: json!({
                    "xlen_bytes": 4,
                    "items": [{"Ok": 0x100}, {"Ok": 0x200}]
                }),
            },
            "sample_regions" => IpcResponse::Json {
                value: json!([{
                    "sequence": 1,
                    "next_sample": 1,
                    "probe_cpu_hz": 120_000_000u32,
                    "region_count": 1,
                    "late": false,
                    "sample_bytes": 4,
                    "sets": [{
                        "cycles": 1000u64,
                        "bytes": [1, 2, 3, 4]
                    }]
                }]),
            },
            "jtag_interface_info" | "jtag_info" => IpcResponse::Json {
                value: json!({
                    "major": 2,
                    "minor": 0,
                    "max_cycles": 4096,
                    "capabilities": 0,
                    "jtag_freq_bitmap": [0, 0, 0, 0],
                    "cjtag_freq_bitmap": [0, 0, 0, 0]
                }),
            },
            "cjtag_escape" | "native_catalog" | "arm_dfp_capabilities" => {
                IpcResponse::Json { value: Value::Null }
            }
            other => IpcResponse::Error {
                error: probex_proto::DaemonError::Other {
                    message: format!("unhandled DaemonRpc operation '{other}' in contract test"),
                },
            },
        },
        _ => IpcResponse::Ok,
    });
    let token_dir = artifact_root.join(".token");
    std::fs::create_dir_all(&token_dir).unwrap();
    let token = AgentToken::write_new(&token_dir.join("agent.token")).unwrap();
    let service = RuntimeService::with_resolver(
        mock,
        policy,
        Arc::new(|selector| Ok(ProbeKey::Serial(selector.to_string()))),
    );
    let (client_stream, server_stream) = UnixStream::pair().unwrap();
    let worker = thread::spawn(move || {
        let context = ConnectionContext {
            service,
            agent_token: Some(token),
            human_bootstrap: false,
            bootstrap_peer_pid: None,
            bootstrap_mode: BootstrapMode::Service,
            human_challenge: Some("654321".into()),
        };
        let _ = serve_connection(server_stream, context);
    });
    let daemon = DaemonClient::connect_stream(
        client_stream,
        "schema-contract",
        DaemonClientAuth::AgentToken {
            token: AgentToken::load(&token_dir.join("agent.token"))
                .unwrap()
                .hex(),
        },
        std::process::id(),
    )
    .unwrap();
    (RuntimeClient::from_daemon_client(daemon), worker)
}

fn invoke(
    srv: &mut McpServer,
    schemas: &BTreeMap<String, Value>,
    tested: &mut BTreeSet<String>,
    id: u64,
    tool: &str,
    arguments: Value,
) -> Value {
    let reply = srv
        .handle_line(
            &serde_json::to_string(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": tool, "arguments": arguments }
            }))
            .unwrap(),
        )
        .unwrap();
    let result = &reply["result"];
    assert_eq!(result["isError"], false, "{tool} returned error: {reply}");
    let structured = result
        .get("structuredContent")
        .unwrap_or_else(|| panic!("{tool} missing structuredContent: {reply}"));
    let schema = schemas
        .get(tool)
        .unwrap_or_else(|| panic!("{tool} missing outputSchema in tools/list"));
    if let Err(err) = validate_schema(tool, structured, schema) {
        panic!("outputSchema mismatch for {tool}: {err}\nschema: {schema}\nactual: {structured}");
    }
    tested.insert(tool.to_string());
    structured.clone()
}

#[test]
fn every_registered_tool_output_matches_its_declared_output_schema() {
    let temp = tempfile::tempdir().unwrap();
    let elf_path = temp.path().join("fw.elf");
    let svd_path = temp.path().join("dev.svd");
    let mut elf_bytes = include_bytes!("fixtures/riscv32.dat").to_vec();
    elf_bytes[84] = 0x11; // Convert STT_FUNC (size 4) copy to STT_OBJECT for variable inspect
    std::fs::write(&elf_path, elf_bytes).unwrap();
    std::fs::write(
        &svd_path,
        r#"<device><name>Demo</name><peripherals>
          <peripheral><name>IRQ</name><baseAddress>0x40000000</baseAddress>
            <registers>
              <register><name>STATUS</name><addressOffset>0</addressOffset><size>32</size>
                <fields><field><name>ENABLE</name><lsb>0</lsb><msb>0</msb></field></fields>
              </register>
            </registers>
          </peripheral>
        </peripherals></device>"#,
    )
    .unwrap();

    let policy = AgentSafetyPolicy {
        allow_power_control: true,
        allow_bootloader: true,
        allow_erase_chip: true,
        allowed_artifact_roots: vec![temp.path().to_path_buf()],
        ..AgentSafetyPolicy::default()
    };
    let (client, worker) = build_contract_client(temp.path(), policy.clone());
    let ctx = McpContext::new(client, "PX-SCHEMA-TEST").with_policy(
        policy,
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    let mut srv = McpServer::new(ctx);
    let _ = srv
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#)
        .unwrap();

    let listed = srv
        .handle_line(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#)
        .unwrap();
    let schemas: BTreeMap<String, Value> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            (
                t["name"].as_str().unwrap().to_string(),
                t["outputSchema"].clone(),
            )
        })
        .collect();
    assert_eq!(schemas.len(), 29);

    let mut tested = BTreeSet::new();
    let mut next_id = 10u64;
    let mut next = || {
        next_id += 1;
        next_id
    };

    // 1-3: Probe tools (list, capabilities, electrical + status via open session)
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_probe_discover",
        json!({"action":"list"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_probe_power_set",
        json!({"target_mv":3300,"confirm":true}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_probe_bootloader",
        json!({"destination":"isp","confirm":true}),
    );

    // 4-5: Open RISC-V (id=1), ARM SWD (id=2), Raw (id=3) & manage sessions
    let rv = invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_open",
        json!({"mode":"riscv","probe":"PX-RV"}),
    );
    let rv_sid = rv["opened"]["session_id"].as_u64().unwrap();
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_probe_discover",
        json!({"action":"capabilities","probe":"PX-RV"}),
    );
    let arm = invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_open",
        json!({"mode":"arm_swd","probe":"PX-ARM"}),
    );
    let arm_sid = arm["opened"]["session_id"].as_u64().unwrap();
    let raw = invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_open",
        json!({"mode":"raw","probe":"PX-RAW"}),
    );
    let raw_sid = raw["opened"]["session_id"].as_u64().unwrap();
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"list_open"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"status","session_id":rv_sid}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"status","session_id":arm_sid}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"capabilities","session_id":rv_sid}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"capabilities","session_id":arm_sid}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"select_hart","session_id":rv_sid,"hart":0}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_session_manage",
        json!({"action":"set_toolset","toolset":"full"}),
    );

    // 6-13: Core, Registers, Memory, Breakpoints, Flash, RTT on RISC-V + ARM DAP
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_core_control",
        json!({"session_id":rv_sid,"action":"capabilities"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_core_control",
        json!({"session_id":rv_sid,"action":"native_caps"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_core_control",
        json!({"session_id":rv_sid,"action":"halt"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_core_control",
        json!({"session_id":arm_sid,"action":"status"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_core_control",
        json!({"session_id":arm_sid,"action":"native_caps"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_register_dump",
        json!({"session_id":rv_sid,"group":"gpr"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_register_batch",
        json!({"session_id":rv_sid,"mode":"riscv_gpr","ops":[{"op":"read","name":"a0"}]}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_register_batch",
        json!({"session_id":rv_sid,"mode":"riscv_csr","ops":[{"op":"read","csr":0x300}]}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_register_batch",
        json!({"session_id":arm_sid,"mode":"arm_dap","ops":[{"op":"read","target":"dp","reg_offset":0}]}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_register_batch",
        json!({"session_id":arm_sid,"mode":"arm_core","ops":[{"op":"read","name":"r0"}]}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_memory_read",
        json!({"session_id":rv_sid,"address":0x2000_0000u64,"size":4}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_memory_write",
        json!({"session_id":rv_sid,"address":0x2000_0000u64,"data_hex":"01020304"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"list_bp"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"set_bp","address":0x0000_1004}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"clear_bp","address":0x0000_1004}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"wp_caps"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"list_wp"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"set_wp","address":0x2000_0000}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_breakpoints",
        json!({"session_id":rv_sid,"action":"clear_wp","address":0x2000_0000}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({"session_id":rv_sid,"action":"erase_chip","confirm":true}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({"session_id":rv_sid,"action":"geometry"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({"session_id":rv_sid,"action":"sfdp"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({"session_id":rv_sid,"action":"read","address":0x8000_0000u64,"length":16}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({
            "session_id":rv_sid,
            "action":"read",
            "address":0x8000_0000u64,
            "length":16,
            "output_file":temp.path().join("flash_read.bin")
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({"session_id":rv_sid,"action":"checksums","address":0x8000_0000u64,"length":4096}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_flash",
        json!({"session_id":rv_sid,"action":"verify_blank","address":0x8000_0000u64,"length":4096}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_rtt",
        json!({"session_id":rv_sid,"action":"channels"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_rtt",
        json!({"session_id":rv_sid,"action":"read","control_addr":0x2000_0100}),
    );

    // 14-18: Semantic tools (bind ELF+SVD to arm_sid too for peripheral/fault)
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_symbols_load",
        json!({
            "session_id":rv_sid,"core":{"hart":0},"elf_path":elf_path,"svd_path":svd_path
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_symbols_load",
        json!({
            "session_id":arm_sid,"core":{"ap":0},"elf_path":elf_path,"svd_path":svd_path
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_symbol_inspect",
        json!({
            "session_id":rv_sid,"core":{"hart":0},"symbol":"fixture_entry","type":"u32"
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_peripheral_read",
        json!({
            "session_id":rv_sid,"core":{"hart":0},"register":"IRQ.STATUS"
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_peripheral_write",
        json!({
            "session_id":rv_sid,"core":{"hart":0},"register":"IRQ.STATUS","fields":{"ENABLE":1}
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_diagnose_fault",
        json!({
            "session_id":arm_sid,"core":{"ap":0}
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_diagnose_fault",
        json!({
            "session_id":rv_sid,"core":{"hart":0}
        }),
    );

    // 19-24: Monitor, CPU trace, CPU monitor, View, Periodic dump, RAM speed test
    let mon = invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_monitor",
        json!({
            "session_id":rv_sid,"action":"start","source":{"kind":"rtt","hart":0,"control_addr":"0x20000000","channel":0},"buffer_bytes":16384
        }),
    );
    let stream_id = mon["stream_id"].as_u64().unwrap();
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_monitor",
        json!({"action":"read","stream_id":stream_id}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_monitor",
        json!({"action":"close","stream_id":stream_id}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_cpu_trace",
        json!({"action":"stats"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_cpu_trace",
        json!({"action":"reset"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_cpu_monitor",
        json!({"action":"status"}),
    );
    let view = invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"package","view":{"title":"T","rows":[[{"kind":"events"}]]}
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({"action":"capabilities"}),
    );
    let dyn_res = srv
        .handle_line(
            &serde_json::to_string(
                &json!({"jsonrpc":"2.0","id":next(),"method":"resources/list","params":{}}),
            )
            .unwrap(),
        )
        .unwrap();
    let view_uri = format!("probex://view/{}", view["view_id"]);
    assert!(
        dyn_res["result"]["resources"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["uri"].as_str() == Some(view_uri.as_str())),
        "open view should appear dynamically in resources/list: {dyn_res}"
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"theme","view_id":view["view_id"],"theme":"light"
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"publish",
            "view_id":view["view_id"],
            "snapshot":{"core_id":"cortex-m"}
        }),
    );
    let preset_path = temp.path().join("view_preset.json");
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"save","view_id":view["view_id"],"file_path":preset_path.display().to_string()
        }),
    );
    let loaded_view = invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"load","file_path":preset_path.display().to_string()
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"close","view_id":loaded_view["view_id"]
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"read","view_id":view["view_id"]
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_view",
        json!({
            "action":"close","view_id":view["view_id"]
        }),
    );
    let after_close = srv
        .handle_line(
            &serde_json::to_string(
                &json!({"jsonrpc":"2.0","id":next(),"method":"resources/list","params":{}}),
            )
            .unwrap(),
        )
        .unwrap();
    assert!(
        !after_close["result"]["resources"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["uri"].as_str() == Some(view_uri.as_str())),
        "closed view should be removed from resources/list: {after_close}"
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_periodic_dump",
        json!({
            "session_id":rv_sid,"regions":[{"address":0x2000_0000u64,"length":4}],"count":1,"period_us":1000
        }),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_ram_speed_test",
        json!({
            "session_id":rv_sid,"address":0x2000_0000u64,"size":64
        }),
    );

    // 25-29: Raw JTAG, cJTAG, DMI, SPI, GPIO
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_jtag_raw",
        json!({"session_id":raw_sid,"action":"info"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_cjtag_oscan1",
        json!({"session_id":raw_sid,"action":"escape"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_riscv_dmi",
        json!({"session_id":rv_sid,"action":"dm_info"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_riscv_dmi",
        json!({"session_id":rv_sid,"action":"dmi_read","address":0x10}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_riscv_dmi",
        json!({"session_id":rv_sid,"action":"dmi_write","address":0x10,"value":1}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_riscv_dmi",
        json!({"session_id":rv_sid,"action":"target_setup","setup_action":"dmi_discover"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_spi",
        json!({"action":"capabilities"}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_spi",
        json!({"action":"execute","clock_hz":1000000,"steps":[{"op":"transfer","tx_hex":"9f","rx_len":3}]}),
    );
    invoke(
        &mut srv,
        &schemas,
        &mut tested,
        next(),
        "probex_gpio",
        json!({"action":"capabilities"}),
    );

    let missing: Vec<_> = schemas
        .keys()
        .filter(|name| !tested.contains(*name))
        .collect();
    assert!(
        missing.is_empty(),
        "tools missing schema contract coverage: {missing:?}"
    );
    drop(srv);
    let _ = worker.join();
}
