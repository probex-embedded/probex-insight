// SPDX-License-Identifier: BSD-3-Clause

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use probex_mcp::state::{ManagedSession, TargetArch};
use probex_mcp::{McpContext, McpServer, ResponseTextMode, Toolset};
use probex_proto::{AgentSafetyPolicy, IpcRequest, IpcResponse, SessionId, TransportType};
use probex_runtime::RuntimeClient;
use serde_json::{json, Value};

fn elf_fixture(path: &Path) {
    std::fs::write(path, include_bytes!("fixtures/riscv32.dat")).unwrap();
}

fn svd_fixture(path: &Path) {
    std::fs::write(
        path,
        r#"<device><name>Demo</name><peripherals>
          <peripheral><name>IRQ</name><baseAddress>0x40000000</baseAddress>
            <registers>
              <register><name>STATUS</name><addressOffset>0</addressOffset><size>32</size>
                <fields>
                  <field><name>ENABLE</name><lsb>0</lsb><msb>0</msb></field>
                  <field><name>PENDING</name><lsb>1</lsb><msb>1</msb>
                    <modifiedWriteValues>oneToClear</modifiedWriteValues></field>
                </fields>
              </register>
              <register><name>CLEAR_ON_READ</name><addressOffset>4</addressOffset><readAction>clear</readAction></register>
              <register><name>WRITE_ONLY</name><addressOffset>8</addressOffset><access>write-only</access></register>
              <register><name>FIELD_CLEAR</name><addressOffset>12</addressOffset><size>32</size>
                <fields><field><name>STATUS</name><lsb>0</lsb><msb>3</msb><readAction>clear</readAction></field></fields>
              </register>
              <register><name>BYTE_REG</name><addressOffset>16</addressOffset><size>8</size></register>
            </registers>
          </peripheral>
        </peripherals></device>"#,
    )
    .unwrap();
}

fn session(id: u64, hart: u32) -> ManagedSession {
    ManagedSession {
        wch: None,
        id: SessionId(id),
        probe: "PXLITE-TEST".into(),
        arch: TargetArch::Riscv,
        transport: TransportType::Jtag4Wire,
        clock_hz: 10_000_000,
        board: None,
        default_hart: hart,
        harts: vec![hart],
        arm_ap: 0,
        arm_dpidr: None,
        arm_jtag_idcode: None,
        rtt_control_addr: None,
        arm_rtt_control_by_ap: BTreeMap::new(),
        events: None,
        recent_events: Default::default(),
    }
}

fn context(
    allowed_root: PathBuf,
    writes: Arc<Mutex<Vec<(u32, Vec<u8>)>>>,
    reads: Arc<Mutex<Vec<u32>>>,
) -> McpContext {
    let client = RuntimeClient::with_responder(move |request, bulk| match request {
        IpcRequest::ReadMemoryVia { addr, len, .. } => {
            reads.lock().unwrap().push(*addr);
            IpcResponse::Data {
                data: (0..*len as usize)
                    .map(|index| if index == 0 { 0x03 } else { 0 })
                    .collect(),
            }
        }
        IpcRequest::WriteMemoryVia { addr, .. } => {
            writes.lock().unwrap().push((*addr, bulk.to_vec()));
            IpcResponse::Ok
        }
        IpcRequest::GetState { .. } => IpcResponse::State {
            state: probex_proto::TargetState::Running,
        },
        IpcRequest::SetBreakpoint { .. } => IpcResponse::BreakpointId { id: 0x1000 },
        IpcRequest::ReadRtt { .. } => IpcResponse::Data {
            data: b"boot ready\r\nTests done.\r\n".to_vec(),
        },
        IpcRequest::GetSessionContext { .. } => IpcResponse::SessionContext {
            context: probex_proto::SessionContext::default(),
        },
        IpcRequest::PatchSessionContext { .. } => IpcResponse::Ok,
        _ => IpcResponse::Ok,
    });
    let mut ctx = McpContext::new(client, "PXLITE-TEST").with_policy(
        AgentSafetyPolicy {
            allowed_artifact_roots: vec![allowed_root],
            ..AgentSafetyPolicy::default()
        },
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    ctx.register_session(session(1, 0));
    ctx.register_session(session(2, 1));
    let mut arm = session(3, 0);
    arm.arch = TargetArch::ArmSwd;
    arm.arm_ap = 1;
    ctx.register_session(arm);
    ctx
}

fn call(server: &mut McpServer, id: u64, name: &str, args: Value) -> Value {
    let response = server
        .handle_line(
            &json!({
                "jsonrpc":"2.0",
                "id":id,
                "method":"tools/call",
                "params":{"name":name,"arguments":args}
            })
            .to_string(),
        )
        .unwrap();
    assert!(response.get("error").is_none(), "{response}");
    response["result"].clone()
}

fn structured(result: &Value) -> &Value {
    assert_eq!(result["isError"], false, "{result}");
    &result["structuredContent"]
}

#[test]
fn semantic_tools_declare_output_schemas() {
    let ctx = context(
        std::env::current_dir().unwrap(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    );
    let mut server = McpServer::new(ctx);
    let listed = server
        .handle_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .unwrap();
    let tools = listed["result"]["tools"].as_array().unwrap();
    for name in [
        "probex_symbols_load",
        "probex_diagnose_fault",
        "probex_symbol_inspect",
        "probex_peripheral_read",
        "probex_peripheral_write",
    ] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert!(
            tool.get("outputSchema").is_some(),
            "{name} missing outputSchema"
        );
    }
}

#[test]
fn symbols_bind_per_core_and_peripheral_writes_protect_w1c() {
    let directory = tempfile::tempdir().unwrap();
    let elf = directory.path().join("fixture.elf");
    let svd = directory.path().join("fixture.svd");
    elf_fixture(&elf);
    svd_fixture(&svd);
    let writes = Arc::new(Mutex::new(Vec::new()));
    let reads = Arc::new(Mutex::new(Vec::new()));
    let mut server = McpServer::new(context(
        directory.path().to_path_buf(),
        writes.clone(),
        reads.clone(),
    ));
    for (id, session_id, hart) in [(2, 1, 0), (3, 2, 1)] {
        let load = call(
            &mut server,
            id,
            "probex_symbols_load",
            json!({
                "session_id": session_id,
                "core": {"hart": hart},
                "elf_path": elf,
                "svd_path": svd,
            }),
        );
        assert_eq!(structured(&load)["session_id"], session_id);
    }
    let values = server.context_mut().symbol_bindings.len();
    assert_eq!(values, 2, "AMP cores must have independent bindings");

    let read = call(
        &mut server,
        4,
        "probex_peripheral_read",
        json!({"session_id":1,"register":"IRQ.STATUS"}),
    );
    assert_eq!(structured(&read)["raw"], 3);

    let write = call(
        &mut server,
        5,
        "probex_peripheral_write",
        json!({
            "session_id":1,
            "register":"IRQ.STATUS",
            "fields":{"ENABLE":1},
            "mode":"rmw"
        }),
    );
    let write = structured(&write);
    assert_eq!(write["written_value"], "0x00000001");
    assert_eq!(writes.lock().unwrap().last().unwrap().1, vec![1, 0, 0, 0]);
}

#[test]
fn peripheral_read_action_and_write_only_rmw_are_rejected() {
    let directory = tempfile::tempdir().unwrap();
    let elf = directory.path().join("fixture.elf");
    let svd = directory.path().join("fixture.svd");
    elf_fixture(&elf);
    svd_fixture(&svd);
    let reads = Arc::new(Mutex::new(Vec::new()));
    let mut server = McpServer::new(context(
        directory.path().to_path_buf(),
        Arc::new(Mutex::new(Vec::new())),
        reads.clone(),
    ));
    call(
        &mut server,
        2,
        "probex_symbols_load",
        json!({"session_id":1,"elf_path":elf,"svd_path":svd}),
    );
    let read = call(
        &mut server,
        3,
        "probex_peripheral_read",
        json!({"session_id":1,"register":"IRQ.CLEAR_ON_READ"}),
    );
    assert_eq!(structured(&read)["skipped_side_effect"], true);
    let field_read = call(
        &mut server,
        30,
        "probex_peripheral_read",
        json!({"session_id":1,"register":"IRQ.FIELD_CLEAR"}),
    );
    assert_eq!(structured(&field_read)["skipped_side_effect"], true);
    assert!(structured(&field_read)["side_effect_fields"]
        .as_array()
        .unwrap()
        .iter()
        .any(|field| field == "STATUS"));
    assert!(reads.lock().unwrap().is_empty());

    let field_rmw = call(
        &mut server,
        31,
        "probex_peripheral_write",
        json!({
            "session_id":1,
            "register":"IRQ.FIELD_CLEAR",
            "fields":{"STATUS":1},
            "mode":"rmw"
        }),
    );
    assert_eq!(field_rmw["isError"], true);
    assert_eq!(
        field_rmw["structuredContent"]["error"]["code"],
        "skipped_side_effect"
    );

    let write = call(
        &mut server,
        4,
        "probex_peripheral_write",
        json!({
            "session_id":1,
            "register":"IRQ.WRITE_ONLY",
            "fields":{"ENABLE":1},
            "mode":"rmw"
        }),
    );
    assert_eq!(write["isError"], true);
    assert_eq!(
        write["structuredContent"]["error"]["code"],
        "write_only_register"
    );
}

#[test]
fn breakpoint_set_symbol_resolves_through_core_binding() {
    let directory = tempfile::tempdir().unwrap();
    let elf = directory.path().join("fixture.elf");
    elf_fixture(&elf);
    let mut server = McpServer::new(context(
        directory.path().to_path_buf(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ));
    call(
        &mut server,
        2,
        "probex_symbols_load",
        json!({"session_id":1,"elf_path":elf}),
    );
    let result = call(
        &mut server,
        3,
        "probex_breakpoints",
        json!({"session_id":1,"action":"set_bp","symbol":"fixture_entry"}),
    );
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(result["structuredContent"]["address"], "0x00000000");
}

#[test]
fn rtt_wait_for_pattern_delivers_the_accumulated_stream() {
    let mut server = McpServer::new(context(
        std::env::current_dir().unwrap(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ));
    let result = call(
        &mut server,
        20,
        "probex_rtt",
        json!({
            "session_id":1,
            "action":"wait_for_pattern",
            "pattern":"Tests done",
            "timeout_ms":1000
        }),
    );
    let result = structured(&result);
    assert_eq!(result["matched"], true);
    assert!(result["text"].as_str().unwrap().contains("Tests done"));
}

#[cfg(not(feature = "cortex-m"))]
#[test]
fn cortex_flash_is_a_structured_feature_disabled_error() {
    let mut server = McpServer::new(context(
        std::env::current_dir().unwrap(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ));
    let result = call(
        &mut server,
        21,
        "probex_flash",
        json!({"session_id":3,"action":"program","file_path":"missing.elf","device":"mock"}),
    );
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        "feature_disabled"
    );
}

#[test]
fn symlink_escape_is_rejected_by_artifact_root_policy() {
    #[cfg(unix)]
    {
        let directory = tempfile::tempdir().unwrap();
        let allowed = directory.path().join("allowed");
        let outside = directory.path().join("outside.svd");
        std::fs::create_dir_all(&allowed).unwrap();
        let elf = allowed.join("fixture.elf");
        elf_fixture(&elf);
        svd_fixture(&outside);
        let escaped = allowed.join("escaped.svd");
        std::os::unix::fs::symlink(&outside, &escaped).unwrap();
        let mut server = McpServer::new(context(
            allowed,
            Arc::new(Mutex::new(Vec::new())),
            Arc::new(Mutex::new(Vec::new())),
        ));
        let result = call(
            &mut server,
            2,
            "probex_symbols_load",
            json!({"session_id":1,"elf_path":elf,"svd_path":escaped}),
        );
        assert_eq!(result["isError"], true);
        assert_eq!(
            result["structuredContent"]["error"]["code"],
            "policy_denied"
        );
        assert!(result["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("path_outside_allowed_roots"));
    }
}

#[test]
fn artifact_size_limits_match_the_contract() {
    let directory = tempfile::tempdir().unwrap();
    let oversized = directory.path().join("oversized.svd");
    let file = std::fs::File::create(&oversized).unwrap();
    file.set_len(64 * 1024 * 1024 + 1).unwrap();
    let elf = directory.path().join("fixture.elf");
    elf_fixture(&elf);
    let mut server = McpServer::new(context(
        directory.path().to_path_buf(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ));
    let result = call(
        &mut server,
        2,
        "probex_symbols_load",
        json!({"session_id":1,"elf_path":elf,"svd_path":oversized}),
    );
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        "file_too_large"
    );
}

#[test]
fn unified_rtt_monitor_accepts_riscv_cores() {
    let mut server = McpServer::new(context(
        std::env::current_dir().unwrap(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ));
    let started = call(
        &mut server,
        30,
        "probex_monitor",
        json!({
            "session_id":1,
            "action":"start",
            "source":{"kind":"rtt","hart":0,"control_addr":"0x20000000","channel":0},
            "buffer_bytes":16384
        }),
    );
    let started = structured(&started);
    assert_eq!(started["arch"], "riscv");
    assert_eq!(started["core"], json!({"riscv_hart":0}));
}

fn arm_session(id: u64, ap: u8) -> ManagedSession {
    let mut entry = session(id, 0);
    entry.arch = TargetArch::ArmSwd;
    entry.arm_ap = ap;
    entry
}

fn arm_diagnose_context(
    cpuid: u32,
    sp: u32,
    lr: u32,
    dhcsr: u32,
    dscsr: u32,
    fault_stack: bool,
) -> (
    McpContext,
    Arc<Mutex<Vec<u32>>>,
    Arc<Mutex<Vec<Value>>>,
    Arc<Mutex<Vec<(String, u8)>>>,
) {
    let reads = Arc::new(Mutex::new(Vec::new()));
    let batches = Arc::new(Mutex::new(Vec::new()));
    let access_aps = Arc::new(Mutex::new(Vec::new()));
    let read_log = reads.clone();
    let batch_log = batches.clone();
    let ap_log = access_aps.clone();
    let batch_count = Arc::new(AtomicUsize::new(0));
    let responder_batches = batch_count.clone();
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::GetState { .. } => IpcResponse::State {
            state: probex_proto::TargetState::Halted,
        },
        IpcRequest::DaemonRpc { operation, payload } if operation == "arm_core_status" => {
            let ap = payload.get("ap").and_then(Value::as_u64).unwrap_or(0) as u8;
            ap_log.lock().unwrap().push((operation.clone(), ap));
            IpcResponse::Json {
                value: serde_json::to_value(probex_core::ArmCoreStatus {
                    dhcsr,
                    dfsr: 0,
                    halted: true,
                    sleeping: false,
                    lockup: false,
                    debug_enabled: true,
                    reset_sticky: false,
                    retire_sticky: false,
                })
                .unwrap(),
            }
        }
        IpcRequest::DaemonRpc { operation, payload } if operation == "arm_core_registers_batch" => {
            let ap = payload.get("ap").and_then(Value::as_u64).unwrap_or(0) as u8;
            ap_log.lock().unwrap().push((operation.clone(), ap));
            batch_log.lock().unwrap().push(payload.clone());
            let index = responder_batches.fetch_add(1, Ordering::SeqCst);
            let result = if index == 0 {
                probex_core::ArmCoreRegBatchResult {
                    cleanup_status: None,
                    items: vec![
                        probex_core::ArmCoreRegItemResult {
                            selector: 15,
                            write: false,
                            status: None,
                            value: 0x1001,
                        },
                        probex_core::ArmCoreRegItemResult {
                            selector: 13,
                            write: false,
                            status: None,
                            value: sp,
                        },
                        probex_core::ArmCoreRegItemResult {
                            selector: 14,
                            write: false,
                            status: None,
                            value: lr,
                        },
                    ],
                }
            } else {
                probex_core::ArmCoreRegBatchResult {
                    cleanup_status: None,
                    items: vec![
                        probex_core::ArmCoreRegItemResult {
                            selector: 0x1E,
                            write: false,
                            status: None,
                            value: 0x2000_0000,
                        },
                        probex_core::ArmCoreRegItemResult {
                            selector: 0x1F,
                            write: false,
                            status: None,
                            value: 0x2000_1000,
                        },
                    ],
                }
            };
            IpcResponse::Json {
                value: serde_json::to_value(result).unwrap(),
            }
        }
        IpcRequest::DaemonRpc { operation, payload } if operation == "arm_mem_read" => {
            let ap = payload.get("ap").and_then(Value::as_u64).unwrap_or(0) as u8;
            ap_log.lock().unwrap().push((operation.clone(), ap));
            let address = payload
                .get("address")
                .and_then(Value::as_u64)
                .unwrap_or_default() as u32;
            read_log.lock().unwrap().push(address);
            let words = payload.get("words").and_then(Value::as_u64).unwrap_or(1);
            let data = match address {
                0xE000_ED00 => cpuid.to_le_bytes().to_vec(),
                0xE000_EDF0 => dhcsr.to_le_bytes().to_vec(),
                0xE000_EE08 => dscsr.to_le_bytes().to_vec(),
                0xE000_EF34 => 0u32.to_le_bytes().to_vec(),
                0xE000_EDF4 | 0xE000_EDF8 => 0u32.to_le_bytes().to_vec(),
                0xE000_ED28..=0xE000_ED3C => 0u32.to_le_bytes().to_vec(),
                _ if fault_stack => {
                    return IpcResponse::Error {
                        error: probex_proto::DaemonError::MemoryAccessFault { addr: address },
                    }
                }
                _ => vec![0; words as usize * 4],
            };
            IpcResponse::Json {
                value: serde_json::to_value(data).unwrap(),
            }
        }
        _ => IpcResponse::Ok,
    });
    let mut ctx = McpContext::new(client, "ARM-TEST").with_policy(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    );
    ctx.register_session(arm_session(9, 1));
    (ctx, reads, batches, access_aps)
}

#[test]
fn diagnose_m0_and_m23_never_touch_fault_registers() {
    for (cpuid, name) in [
        (0x410C_C600u32, "armv6-m"),
        (0x410D_D200u32, "armv8-m-baseline"),
    ] {
        let (ctx, reads, batches, access_aps) =
            arm_diagnose_context(cpuid, 0x2000_1000, 0xFFFF_FFF9, 1 << 16, 0, false);
        let mut server = McpServer::new(ctx);
        let result = call(
            &mut server,
            40,
            "probex_diagnose_fault",
            json!({"session_id":9,"core":{"ap":2}}),
        );
        assert_eq!(result["isError"], false, "{result}");
        let result = structured(&result);
        assert_eq!(result["architecture"], name, "{result}");
        assert_eq!(result["secure_fault_regs_accessible"], false);
        assert_eq!(result["fpccr"], Value::Null);
        let reads = reads.lock().unwrap();
        assert!(!reads
            .iter()
            .any(|address| (0xE000_ED28..=0xE000_ED3C).contains(address)));
        let batches = batches.lock().unwrap();
        assert_eq!(batches.len(), 1, "baseline must not request MSPLIM/PSPLIM");
        assert!(access_aps.lock().unwrap().iter().all(|(_, ap)| *ap == 2));
    }
}

#[test]
fn diagnose_m55_nonsecure_uses_dscsr_and_never_reads_secure_fault_regs() {
    let (ctx, reads, batches, access_aps) =
        arm_diagnose_context(0x410F_D220, 0x2000_1000, 0xFFFF_FFF9, 1 << 16, 0, false);
    let mut server = McpServer::new(ctx);
    let result = call(
        &mut server,
        41,
        "probex_diagnose_fault",
        json!({"session_id":9,"core":{"ap":2}}),
    );
    assert_eq!(result["isError"], false, "{result}");
    let result = structured(&result);
    assert_eq!(result["security_state"], "non_secure", "{result}");
    assert_eq!(result["secure_debug_enabled"], false);
    assert_eq!(result["secure_fault_regs_accessible"], false);
    assert_eq!(result["fault_registers"]["msplim"], 0x2000_0000u32);
    assert_eq!(result["fault_registers"]["psplim"], 0x2000_1000u32);
    let reads = reads.lock().unwrap();
    assert!(!reads.contains(&0xE000_EDE4));
    assert!(!reads.contains(&0xE000_EDE8));
    let batches = batches.lock().unwrap();
    assert_eq!(batches.len(), 2);
    assert!(batches[1]["ops"].to_string().contains("30"));
    assert!(batches[1]["ops"].to_string().contains("31"));
    assert!(access_aps.lock().unwrap().iter().all(|(_, ap)| *ap == 2));
}

#[test]
fn diagnose_bad_or_unreadable_stack_returns_pc_lr_only() {
    for (sp, fault_stack) in [(0xDEAD_BEEFu32, false), (0x2000_1000, true)] {
        let (ctx, _, _, _) =
            arm_diagnose_context(0x410C_C240, sp, 0x0000_1001, 1 << 16, 0, fault_stack);
        let mut server = McpServer::new(ctx);
        let result = call(
            &mut server,
            42,
            "probex_diagnose_fault",
            json!({"session_id":9,"core":{"ap":2}}),
        );
        assert_eq!(result["isError"], false, "{result}");
        let result = structured(&result);
        assert_eq!(result["stack_unreadable"], true, "{result}");
        assert_eq!(result["unwind_confidence"], "pc_lr_only");
    }
}

#[test]
fn output_files_are_confined_to_allowed_artifact_roots() {
    let mut server = McpServer::new(context(
        std::env::current_dir().unwrap(),
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    ));
    let outside = std::env::temp_dir().join("probex-output-escape.bin");
    let result = call(
        &mut server,
        50,
        "probex_rtt",
        json!({
            "session_id":1,
            "action":"read",
            "output_file":outside.to_string_lossy()
        }),
    );
    assert_eq!(result["isError"], true);
    assert_eq!(
        result["structuredContent"]["error"]["code"],
        "policy_denied"
    );
    assert!(!outside.exists());
}
