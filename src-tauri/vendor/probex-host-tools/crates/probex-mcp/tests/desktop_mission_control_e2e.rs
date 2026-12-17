// SPDX-License-Identifier: BSD-3-Clause

#![cfg(unix)]

use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::Duration,
};

use probex_proto::{
    AgentSafetyPolicy, ApprovalDecision, BootstrapMode, ClientId, IpcRequest, IpcResponse,
    LeaseGrantResult, ProbeHandle, ProbeInfo, ProbeKey, SessionConfig, SessionId, SessionOpened,
    TargetState, TransportType, UsbLocation,
};
use probex_runtime::{
    daemon::RuntimeService,
    ipc::{
        auth::AgentToken,
        client::DaemonClient,
        transport_unix::{bind_listener, serve_connection, ConnectionContext},
    },
    RuntimeClient,
};
use serde_json::{json, Value};

struct TestDaemon {
    _directory: tempfile::TempDir,
    endpoint: std::path::PathBuf,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl TestDaemon {
    fn start() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let runtime_dir = directory.path().join("probex");
        std::fs::create_dir_all(&runtime_dir).unwrap();
        let endpoint = runtime_dir.join("probexd.sock");
        let token = AgentToken::write_new(&runtime_dir.join("agent.token")).unwrap();

        let client = RuntimeClient::with_responder(|request, _bulk| match request {
            IpcRequest::ListProbes => IpcResponse::Probes {
                probes: vec![ProbeInfo {
                    handle: ProbeHandle("PX-TEST".into()),
                    usb: UsbLocation {
                        vid: 0x34b7,
                        pid: 0x1000,
                        bus: "001".into(),
                        address: 9,
                        port_path: vec![1, 2],
                    },
                    product: Some("ProbeX Test".into()),
                    serial: Some("PX-TEST".into()),
                    firmware: None,
                }],
            },
            IpcRequest::Attach { .. } => IpcResponse::Opened {
                opened: SessionOpened {
                    wch: None,
                    session: SessionId(1),
                    transport: TransportType::Jtag4Wire,
                    clock_hz: 1_000_000,
                },
            },
            IpcRequest::GetState { .. } => IpcResponse::State {
                state: TargetState::Halted,
            },
            IpcRequest::ReadRtt { .. } => IpcResponse::Data {
                data: b"BOOT READY\n".to_vec(),
            },
            IpcRequest::ConfigureFlash { .. } | IpcRequest::Flash { .. } => IpcResponse::Ok,
            IpcRequest::DaemonRpc { operation, .. } if operation == "csr_batch" => {
                IpcResponse::Json {
                    value: json!({
                        "xlen_bytes": 4,
                        "items": [
                            {"Ok": 0x8000_1000u64},
                            {"Ok": 0u64},
                            {"Ok": 0u64},
                            {"Ok": 0u64}
                        ]
                    }),
                }
            }
            IpcRequest::DaemonRpc { operation, .. } if operation == "set_electrical_preset" => {
                IpcResponse::Json {
                    value: json!({
                        "preset": 1,
                        "preset_label": "3.3V",
                        "flags": 0,
                        "reconnect_required": false
                    }),
                }
            }
            IpcRequest::DaemonRpc { .. } => IpcResponse::Json { value: Value::Null },
            _ => IpcResponse::Ok,
        });
        let policy = AgentSafetyPolicy {
            read_only: false,
            allow_power_control: false,
            max_voltage_mv: 3300,
            allow_bootloader: false,
            allow_erase_chip: false,
            allowed_flash_ranges: None,
            allowed_artifact_roots: vec![directory.path().to_path_buf()],
        };
        let service = RuntimeService::with_resolver(
            client,
            policy,
            Arc::new(|_| Ok(ProbeKey::Serial("PX-TEST".into()))),
        );
        let listener = bind_listener(&endpoint).unwrap();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let worker = thread::spawn(move || {
            while !worker_stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let context = ConnectionContext {
                            service: service.clone(),
                            agent_token: Some(token.clone()),
                            human_bootstrap: false,
                            bootstrap_peer_pid: None,
                            bootstrap_mode: BootstrapMode::Service,
                            human_challenge: Some("654321".into()),
                        };
                        thread::spawn(move || {
                            let _ = serve_connection(stream, context);
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            _directory: directory,
            endpoint,
            stop,
            worker: Some(worker),
        }
    }
}

impl Drop for TestDaemon {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = UnixStream::connect(&self.endpoint);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

struct McpChild {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
}

impl McpChild {
    fn start(endpoint: &std::path::Path, runtime_root: &std::path::Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_probex-mcp"))
            .args([
                "--daemon",
                endpoint.to_str().unwrap(),
                "--allow-any-path",
                "--max-voltage-mv",
                "3300",
                "--response-text",
                "full-json",
            ])
            .env("XDG_RUNTIME_DIR", runtime_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let mut this = Self {
            child,
            input,
            output,
            next_id: 1,
        };
        let initialized = this.request(
            "initialize",
            json!({
                "protocolVersion":"2025-03-26",
                "capabilities":{},
                "clientInfo":{"name":"mission-control-e2e","version":"1"}
            }),
        );
        assert!(initialized.get("result").is_some(), "{initialized}");
        this.notify("notifications/initialized", json!({}));
        this
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        writeln!(
            self.input,
            "{}",
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        )
        .unwrap();
        self.input.flush().unwrap();
        loop {
            let mut line = String::new();
            assert!(self.output.read_line(&mut line).unwrap() > 0);
            let value: Value = serde_json::from_str(line.trim()).unwrap();
            if value.get("id") == Some(&json!(id)) {
                return value;
            }
        }
    }

    fn notify(&mut self, method: &str, params: Value) {
        writeln!(
            self.input,
            "{}",
            json!({"jsonrpc":"2.0","method":method,"params":params})
        )
        .unwrap();
        self.input.flush().unwrap();
    }

    fn tool(&mut self, name: &str, arguments: Value) -> Value {
        let response = self.request("tools/call", json!({"name":name,"arguments":arguments}));
        assert!(response.get("error").is_none(), "{response}");
        let result = response.get("result").cloned().unwrap_or(Value::Null);
        if result.get("isError").and_then(Value::as_bool) == Some(true) {
            panic!("tool {name} failed: {result}");
        }
        result
    }

    fn tool_json(&mut self, name: &str, arguments: Value) -> Value {
        let result = self.tool(name, arguments);
        result
            .get("content")
            .and_then(Value::as_array)
            .and_then(|content| content.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
            .and_then(|text| serde_json::from_str(text).ok())
            .unwrap_or(result)
    }
}

impl Drop for McpChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn human_client(endpoint: &std::path::Path) -> Arc<DaemonClient> {
    Arc::new(
        DaemonClient::connect_with_auth(
            endpoint,
            "desktop-e2e-human",
            probex_proto::DaemonClientAuth::HumanChallenge {
                challenge: "654321".into(),
            },
        )
        .unwrap(),
    )
}

#[test]
fn desktop_mission_control_and_stdio_mcp_complete_the_agent_chain() {
    let daemon = TestDaemon::start();
    let human = human_client(&daemon.endpoint);
    let approval_events = human.subscribe_broker_events().unwrap();
    let view_events = human.subscribe_broker_events().unwrap();
    let (ready_tx, ready_rx) = mpsc::channel();
    let approval_count = Arc::new(AtomicUsize::new(0));
    let approval_count_worker = approval_count.clone();
    let approval_human = human.clone();
    thread::spawn(move || {
        ready_tx.send(()).unwrap();
        while let Ok(event) = approval_events.recv() {
            if let probex_proto::BrokerEvent::ApprovalRequested { request } = event {
                let count = approval_count_worker.fetch_add(1, Ordering::SeqCst);
                let decision = if count == 0 {
                    ApprovalDecision::Allow
                } else {
                    ApprovalDecision::Deny {
                        reason: "e2e denial".into(),
                    }
                };
                let _ = approval_human.request_with_bulk(
                    &IpcRequest::SubmitApprovalDecision {
                        req_id: request.req_id,
                        decision,
                    },
                    &[],
                );
            }
        }
    });
    ready_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    let runtime_root = daemon._directory.path();
    let mut mcp = McpChild::start(&daemon.endpoint, runtime_root);
    mcp.tool(
        "probex_session_open",
        json!({"mode":"riscv","probe":"PX-TEST","clock_hz":1_000_000}),
    );
    assert!(matches!(
        human.request_with_bulk(
            &IpcRequest::Attach {
                probe_selector: "PX-TEST".into(),
                target: 0,
                kind: probex_proto::LeaseKind::Human,
                lease_type: probex_proto::LeaseType::Observe,
                config: SessionConfig::default(),
            },
            &[],
        ),
        Ok(IpcResponse::Opened { .. })
    ));

    let elf = runtime_root.join("mock.elf");
    std::fs::write(&elf, include_bytes!("fixtures/riscv32.dat")).unwrap();
    let svd = runtime_root.join("mock.svd");
    std::fs::write(
        &svd,
        r#"<device><name>MOCK</name><version>1</version><description>mock</description><addressUnitBits>8</addressUnitBits><width>32</width><peripherals><peripheral><name>GPIO</name><baseAddress>0x40000000</baseAddress><registers><register><name>CTRL</name><addressOffset>0</addressOffset><size>32</size><access>read-write</access><fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register></registers></peripheral></peripherals></device>"#,
    )
    .unwrap();
    mcp.tool(
        "probex_symbols_load",
        json!({"session_id":1,"elf_path":elf,"svd_path":svd}),
    );

    let context = probex_proto::SessionContext {
        chip: Some("MOCK".into()),
        flash_ranges: vec![probex_proto::AddressRange {
            start: 0x8000_0000,
            end: 0x8000_1000,
        }],
        ..Default::default()
    };
    let context_response = human.request_with_bulk(
        &IpcRequest::PatchSessionContext {
            session: SessionId(1),
            context,
        },
        &[],
    );
    assert!(
        matches!(context_response, Ok(IpcResponse::Ok)),
        "patch context failed: {context_response:?}"
    );

    let image = runtime_root.join("mock.bin");
    std::fs::write(&image, [0x11u8; 64]).unwrap();
    mcp.tool(
        "probex_flash",
        json!({
            "action":"program","session_id":1,"file_path":image,
            "address":"0x80000000","verify":true,"erase":true
        }),
    );

    let rtt = mcp.tool_json(
        "probex_rtt",
        json!({
            "action":"wait_for_pattern","session_id":1,"channel":0,
            "control_addr":"0x20000000","pattern":"BOOT READY","timeout_ms":500
        }),
    );
    assert_eq!(rtt["matched"], true);

    let packaged = mcp.tool_json(
        "probex_view",
        json!({
            "action":"package",
            "view":{"title":"E2E","rows":[[{"kind":"timeline"}]]}
        }),
    );
    let view_id = packaged["view_id"].as_u64().unwrap();
    mcp.tool(
        "probex_view",
        json!({
            "action":"publish","view_id":view_id,
            "snapshot":{"core_id":"hart0","stop_id":null}
        }),
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    let mut saw_view = false;
    while std::time::Instant::now() < deadline {
        if let Ok(probex_proto::BrokerEvent::ViewBatch { view_id: id, .. }) =
            view_events.recv_timeout(Duration::from_millis(100))
        {
            if id == view_id {
                saw_view = true;
                break;
            }
        }
    }
    assert!(saw_view, "Desktop did not receive the MCP ViewBatch");

    mcp.tool(
        "probex_diagnose_fault",
        json!({"session_id":1,"max_frames":4,"rtt_tail_bytes":128}),
    );
    let sessions = human
        .request_with_bulk(&IpcRequest::ListSessions, &[])
        .expect("list sessions");
    let holder = match sessions {
        IpcResponse::Sessions { sessions } => sessions
            .into_iter()
            .find(|session| session.session == SessionId(1))
            .and_then(|session| session.control_holder),
        other => panic!("unexpected sessions response: {other:?}"),
    }
    .unwrap_or(ClientId(1));
    assert!(matches!(
        human.request_with_bulk(
            &IpcRequest::PreemptControl {
                session: SessionId(1),
                target_client: Some(holder),
            },
            &[]
        ),
        Ok(IpcResponse::LeaseGranted {
            result: LeaseGrantResult::Granted
        })
    ));
    assert!(matches!(
        human.request_with_bulk(
            &IpcRequest::ReleaseLease {
                session: SessionId(1),
                lease_type: probex_proto::LeaseType::Control,
            },
            &[]
        ),
        Ok(IpcResponse::Ok)
    ));
    mcp.tool(
        "probex_session_manage",
        json!({"action":"close","session_id":1,"force":true}),
    );

    mcp.tool(
        "probex_probe_power_set",
        json!({"probe":"PX-TEST","preset":"3.3V","confirm":true}),
    );
    let denied = mcp.request(
        "tools/call",
        json!({
            "name":"probex_probe_power_set",
            "arguments":{"probe":"PX-TEST","preset":"3.3V","confirm":true}
        }),
    );
    assert!(
        denied["result"]["isError"].as_bool() == Some(true),
        "second approval should be denied: {denied}"
    );
}
