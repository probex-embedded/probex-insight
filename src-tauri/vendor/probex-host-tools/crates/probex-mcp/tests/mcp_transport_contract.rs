// SPDX-License-Identifier: BSD-3-Clause

use probex_mcp::{McpContext, McpServer, ResponseTextMode, Toolset};
use probex_proto::{
    AgentSafetyPolicy, IpcRequest, IpcResponse, ProbeHandle, ProbeInfo, UsbLocation,
};
use probex_runtime::RuntimeClient;
use serde_json::json;

fn server() -> McpServer {
    let client = RuntimeClient::with_responder(|request, _| match request {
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
        _ => IpcResponse::Ok,
    });
    McpServer::new(McpContext::new(client, "PX-TEST").with_policy(
        AgentSafetyPolicy::default(),
        Toolset::Full,
        ResponseTextMode::Summary,
    ))
}

#[test]
fn progress_token_emits_one_final_progress_notification() {
    let mut server = server();
    let frames = server.handle_line_frames(
        &json!({
            "jsonrpc":"2.0",
            "id":7,
            "method":"tools/call",
            "params":{
                "name":"probex_probe_discover",
                "arguments":{"action":"list"},
                "_meta":{"progressToken":"token-7"}
            }
        })
        .to_string(),
    );
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["method"], "notifications/progress");
    assert_eq!(frames[0]["params"]["progressToken"], "token-7");
    assert_eq!(frames[0]["params"]["progress"], 1);
    assert_eq!(frames[1]["id"], 7);
}

#[test]
fn no_progress_token_emits_no_notification() {
    let mut server = server();
    let frames = server.handle_line_frames(
        &json!({
            "jsonrpc":"2.0",
            "id":8,
            "method":"tools/call",
            "params":{"name":"probex_probe_discover","arguments":{"action":"list"}}
        })
        .to_string(),
    );
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["id"], 8);
}

#[test]
fn string_cancellation_ids_are_tracked() {
    let mut server = server();
    let frames = server.handle_line_frames(
        r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"request-7"}}"#,
    );
    assert!(frames.is_empty());
    assert!(server
        .context_mut()
        .cancel_requests
        .lock()
        .unwrap()
        .contains(&probex_mcp::state::McpRequestId::String("request-7".into())));
}

#[test]
fn cancellation_notifications_are_consumed_without_responses() {
    let mut server = server();
    let frames = server.handle_line_frames(
        r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}"#,
    );
    assert!(frames.is_empty());
}

#[test]
fn stdio_recovers_after_non_utf8_and_accepts_windows_framing() {
    let mut server = server();
    let mut out = Vec::new();
    let input = b"\xef\xbb\xbf{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\r\n\xff\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\r\n";
    server.run_stdio(input.as_slice(), &mut out).unwrap();
    let frames: Vec<serde_json::Value> = std::str::from_utf8(&out)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(frames.len(), 3);
    assert_eq!(frames[0]["id"], 1);
    assert_eq!(frames[1]["error"]["code"], -32700);
    assert_eq!(frames[2]["id"], 2);
}
