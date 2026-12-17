// SPDX-License-Identifier: BSD-3-Clause

#![cfg(feature = "http")]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use probex_mcp::{McpContext, McpServer, ResponseTextMode, Toolset};
use probex_proto::{
    AgentSafetyPolicy, IpcRequest, IpcResponse, ProbeHandle, ProbeInfo, SessionId, SessionOpened,
    TransportType, UsbLocation,
};
use probex_runtime::RuntimeClient;

fn server_with_wait_signal(in_wait_poll: Option<Arc<AtomicBool>>) -> McpServer {
    let client = RuntimeClient::with_responder(move |request, _| match request {
        IpcRequest::ListProbes => IpcResponse::Probes {
            probes: vec![ProbeInfo {
                handle: ProbeHandle("mock".into()),
                usb: UsbLocation {
                    vid: 0x34b7,
                    pid: 1,
                    bus: "1".into(),
                    address: 1,
                    port_path: Vec::new(),
                },
                product: Some("ProbeX".into()),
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
        IpcRequest::DaemonRpc { operation, .. }
            if matches!(
                operation.as_str(),
                "dm_info" | "interface_capabilities" | "interface_info"
            ) =>
        {
            IpcResponse::Json {
                value: serde_json::Value::Null,
            }
        }
        IpcRequest::ReadRtt { .. } => {
            if let Some(flag) = &in_wait_poll {
                flag.store(true, Ordering::Release);
            }
            IpcResponse::Data { data: Vec::new() }
        }
        _ => IpcResponse::Ok,
    });
    McpServer::new(McpContext::new(client, "PX-TEST").with_policy(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    ))
}

fn server() -> McpServer {
    server_with_wait_signal(None)
}

#[allow(clippy::too_many_arguments)]
fn send_with_headers(
    addr: std::net::SocketAddr,
    method: &str,
    host: &str,
    origin: Option<&str>,
    token: Option<&str>,
    session_id: Option<&str>,
    accept: &str,
    body: &str,
) -> String {
    let mut stream = TcpStream::connect(addr).unwrap();
    let auth = token
        .map(|token| format!("Authorization: Bearer {token}\r\n"))
        .unwrap_or_default();
    let origin = origin
        .map(|origin| format!("Origin: {origin}\r\n"))
        .unwrap_or_default();
    let session = session_id
        .map(|sid| format!("Mcp-Session-Id: {sid}\r\n"))
        .unwrap_or_default();
    let content_headers = if body.is_empty() {
        String::new()
    } else {
        format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        )
    };
    write!(
        stream,
        "{method} /mcp HTTP/1.1\r\nHost: {host}\r\n{origin}{session}Accept: {accept}\r\n{auth}{content_headers}Connection: close\r\n\r\n{body}"
    )
    .unwrap();
    stream.flush().unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

fn post_with_headers(
    addr: std::net::SocketAddr,
    host: &str,
    origin: Option<&str>,
    token: Option<&str>,
    accept: &str,
    body: &str,
) -> String {
    send_with_headers(addr, "POST", host, origin, token, None, accept, body)
}

fn post(
    addr: std::net::SocketAddr,
    token: Option<&str>,
    session_id: Option<&str>,
    accept: &str,
    body: &str,
) -> String {
    send_with_headers(
        addr,
        "POST",
        "localhost",
        None,
        token,
        session_id,
        accept,
        body,
    )
}

fn header_value(response: &str, name: &str) -> Option<String> {
    let head = response.split("\r\n\r\n").next().unwrap_or(response);
    for line in head.lines().skip(1) {
        if let Some((key, value)) = line.split_once(':') {
            if key.trim().eq_ignore_ascii_case(name) {
                return Some(value.trim().to_string());
            }
        }
    }
    None
}

#[test]
fn json_and_sse_http_transport_share_the_jsonrpc_dispatcher() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_shutdown = shutdown.clone();
    let worker = thread::spawn(move || {
        let mut server = server();
        probex_mcp::http::run_http_listener_until(&mut server, listener, None, &worker_shutdown)
            .unwrap();
    });
    let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#;
    let response = post_with_headers(
        addr,
        "localhost",
        Some("http://127.0.0.1:5173"),
        None,
        "application/json",
        init,
    );
    assert!(response.starts_with("HTTP/1.1 200 OK"));
    assert!(response.contains("MCP-Protocol-Version: 2025-06-18"));
    assert!(response.contains("\"protocolVersion\":\"2025-06-18\""));
    let session_id = header_value(&response, "Mcp-Session-Id").expect("missing Mcp-Session-Id");
    assert!(!session_id.is_empty());

    let call = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probex_probe_discover","arguments":{"action":"list"},"_meta":{"progressToken":"p1"}}}"#;
    let response = post(addr, None, Some(&session_id), "text/event-stream", call);
    assert!(response.starts_with("HTTP/1.1 200 OK"));
    assert!(response.contains("text/event-stream"));
    assert!(response.contains("notifications/progress"));
    assert!(response.contains("\"result\""));
    assert_eq!(
        header_value(&response, "Mcp-Session-Id").as_deref(),
        Some(session_id.as_str())
    );
    shutdown.store(true, Ordering::Release);
    worker.join().unwrap();
}

#[test]
fn non_loopback_origin_and_rebinding_host_are_rejected() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_shutdown = shutdown.clone();
    let worker = thread::spawn(move || {
        let mut server = server();
        probex_mcp::http::run_http_listener_until(&mut server, listener, None, &worker_shutdown)
            .unwrap();
    });
    let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
    let evil_origin = post_with_headers(
        addr,
        "127.0.0.1",
        Some("https://evil.example"),
        None,
        "application/json",
        init,
    );
    assert!(evil_origin.starts_with("HTTP/1.1 403 Forbidden"));
    let evil_host = post_with_headers(
        addr,
        "evil.example:8765",
        None,
        None,
        "application/json",
        init,
    );
    assert!(evil_host.starts_with("HTTP/1.1 403 Forbidden"));
    let preauth_get = send_with_headers(
        addr,
        "GET",
        "evil.example:8765",
        None,
        None,
        None,
        "text/event-stream",
        "",
    );
    assert!(preauth_get.starts_with("HTTP/1.1 403 Forbidden"));
    let loopback_get = send_with_headers(
        addr,
        "GET",
        "127.0.0.1",
        None,
        None,
        None,
        "text/event-stream",
        "",
    );
    assert!(loopback_get.starts_with("HTTP/1.1 405 Method Not Allowed"));
    assert!(loopback_get.contains("Allow: POST"));
    shutdown.store(true, Ordering::Release);
    worker.join().unwrap();
}

#[test]
fn bearer_token_is_enforced() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let worker = thread::spawn(move || {
        let mut server = server();
        probex_mcp::http::serve_http_listener_once(&mut server, &listener, Some("secret")).unwrap();
    });
    let init = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
    let response = post(addr, Some("wrong"), None, "application/json", init);
    assert!(response.starts_with("HTTP/1.1 401 Unauthorized"));
    worker.join().unwrap();
}

#[test]
fn http_session_lifecycle_and_delete_are_enforced() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_shutdown = shutdown.clone();
    let worker = thread::spawn(move || {
        let mut server = server();
        probex_mcp::http::run_http_listener_until(&mut server, listener, None, &worker_shutdown)
            .unwrap();
    });

    let init = post(
        addr,
        None,
        None,
        "application/json",
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
    );
    assert!(init.starts_with("HTTP/1.1 200 OK"));
    let session_id = header_value(&init, "Mcp-Session-Id").expect("session id on initialize");

    let missing_hdr = post(
        addr,
        None,
        None,
        "application/json",
        r#"{"jsonrpc":"2.0","id":2,"method":"ping","params":{}}"#,
    );
    assert!(missing_hdr.starts_with("HTTP/1.1 400 Bad Request"));

    let wrong_hdr = post(
        addr,
        None,
        Some("wrong-session"),
        "application/json",
        r#"{"jsonrpc":"2.0","id":3,"method":"ping","params":{}}"#,
    );
    assert!(wrong_hdr.starts_with("HTTP/1.1 404 Not Found"));

    let ok_ping = post(
        addr,
        None,
        Some(&session_id),
        "application/json",
        r#"{"jsonrpc":"2.0","id":4,"method":"ping","params":{}}"#,
    );
    assert!(ok_ping.starts_with("HTTP/1.1 200 OK"));

    let delete_missing = send_with_headers(
        addr,
        "DELETE",
        "localhost",
        None,
        None,
        None,
        "application/json",
        "",
    );
    assert!(delete_missing.starts_with("HTTP/1.1 400 Bad Request"));

    let deleted = send_with_headers(
        addr,
        "DELETE",
        "localhost",
        None,
        None,
        Some(&session_id),
        "application/json",
        "",
    );
    assert!(deleted.starts_with("HTTP/1.1 204 No Content"));

    let after_delete = post(
        addr,
        None,
        Some(&session_id),
        "application/json",
        r#"{"jsonrpc":"2.0","id":5,"method":"ping","params":{}}"#,
    );
    assert!(after_delete.starts_with("HTTP/1.1 404 Not Found"));

    let missing_after_delete = post(
        addr,
        None,
        None,
        "application/json",
        r#"{"jsonrpc":"2.0","id":6,"method":"ping","params":{}}"#,
    );
    assert!(missing_after_delete.starts_with("HTTP/1.1 400 Bad Request"));

    // Failed initialize (invalid array id -> -32600) must NOT mint a Mcp-Session-Id.
    let bad_init = post(
        addr,
        None,
        None,
        "application/json",
        r#"{"jsonrpc":"2.0","id":[1],"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
    );
    assert!(bad_init.starts_with("HTTP/1.1 200 OK"), "{bad_init}");
    assert!(bad_init.contains("-32600"), "{bad_init}");
    assert!(
        header_value(&bad_init, "Mcp-Session-Id").is_none(),
        "{bad_init}"
    );

    // Missing Host header in unauthenticated mode must be rejected with 403.
    let mut hostless = TcpStream::connect(addr).unwrap();
    let ping_body = r#"{"jsonrpc":"2.0","id":7,"method":"initialize","params":{}}"#;
    write!(
        hostless,
        "POST /mcp HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping_body}",
        ping_body.len()
    )
    .unwrap();
    hostless.flush().unwrap();
    let mut hostless_resp = String::new();
    hostless.read_to_string(&mut hostless_resp).unwrap();
    assert!(
        hostless_resp.starts_with("HTTP/1.1 403 Forbidden"),
        "{hostless_resp}"
    );

    shutdown.store(true, Ordering::Release);
    worker.join().unwrap();
}

#[test]
fn http_notifications_cancelled_preempts_blocking_tool_call() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let shutdown = Arc::new(AtomicBool::new(false));
    let in_wait_poll = Arc::new(AtomicBool::new(false));
    let worker_shutdown = shutdown.clone();
    let worker_poll = in_wait_poll.clone();
    let worker = thread::spawn(move || {
        let mut server = server_with_wait_signal(Some(worker_poll));
        probex_mcp::http::run_http_listener_until(&mut server, listener, None, &worker_shutdown)
            .unwrap();
    });

    let init = post(
        addr,
        None,
        None,
        "application/json",
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
    );
    let session_id = header_value(&init, "Mcp-Session-Id").expect("session id on initialize");
    let open = post(
        addr,
        None,
        Some(&session_id),
        "application/json",
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probex_session_open","arguments":{"mode":"riscv","probe":"PX-TEST"}}}"#,
    );
    assert!(open.starts_with("HTTP/1.1 200 OK"));

    let wait_sid = session_id.clone();
    let started = Instant::now();
    let blocking_call = thread::spawn(move || {
        post(
            addr,
            None,
            Some(&wait_sid),
            "application/json",
            r#"{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"probex_rtt","arguments":{"session_id":1,"action":"wait_for_pattern","control_addr":536871168,"pattern":"NEVER_MATCHES","timeout_ms":5000}}}"#,
        )
    });

    let wait_deadline = Instant::now() + Duration::from_secs(2);
    while !in_wait_poll.load(Ordering::Acquire) {
        assert!(
            Instant::now() < wait_deadline,
            "timed out waiting for wait_for_pattern to enter polling"
        );
        thread::sleep(Duration::from_millis(5));
    }

    let cancel_started = Instant::now();
    let cancel_reply = post(
        addr,
        None,
        Some(&session_id),
        "application/json",
        r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":77,"reason":"user abort"}}"#,
    );
    assert!(cancel_reply.starts_with("HTTP/1.1 202 Accepted"));
    assert!(
        cancel_started.elapsed() < Duration::from_millis(500),
        "HTTP notifications/cancelled was blocked behind active tool call: {:?}",
        cancel_started.elapsed()
    );

    let call_reply = blocking_call.join().unwrap();
    assert!(call_reply.starts_with("HTTP/1.1 200 OK"));
    assert!(
        call_reply.contains("\"cancelled\""),
        "expected cancelled error from wait_for_pattern, got: {call_reply}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "blocking wait_for_pattern did not unwind promptly after cancel: {:?}",
        started.elapsed()
    );

    shutdown.store(true, Ordering::Release);
    worker.join().unwrap();
}
