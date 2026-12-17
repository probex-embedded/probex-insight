// SPDX-License-Identifier: BSD-3-Clause

//! Minimal synchronous Streamable HTTP transport for `/mcp`.

use std::collections::HashSet;
use std::io::{self, Read};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use probex_runtime::RuntimeClient;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

use crate::state::McpRequestId;
use crate::{parse, McpServer};

const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;

struct HttpSessionState {
    active_id: Option<String>,
    requires_session: bool,
    negotiated_version: String,
    in_flight_id: Option<McpRequestId>,
    next_seq: u64,
}

impl HttpSessionState {
    fn new(negotiated_version: &str) -> Self {
        Self {
            active_id: None,
            requires_session: false,
            negotiated_version: negotiated_version.to_string(),
            in_flight_id: None,
            next_seq: 0,
        }
    }

    fn begin_session(&mut self, version: &str) -> String {
        self.next_seq = self.next_seq.wrapping_add(1);
        let id = next_session_id(self.next_seq);
        self.active_id = Some(id.clone());
        self.requires_session = true;
        self.negotiated_version = version.to_string();
        id
    }
}

enum WorkerJob {
    JsonRpc {
        request: Request,
        body: String,
        request_id: Option<McpRequestId>,
        progress_requested: bool,
        is_initialize: bool,
        session_id: Option<String>,
    },
    CloseSession {
        request: Request,
        version: String,
    },
}

pub fn run_http(
    mcp: &mut McpServer,
    bind: &str,
    port: u16,
    auth_token: Option<&str>,
) -> io::Result<()> {
    let server = Server::http((bind, port)).map_err(io::Error::other)?;
    serve_http_server(mcp, server, auth_token, None)
}

pub fn run_http_listener(
    mcp: &mut McpServer,
    listener: TcpListener,
    auth_token: Option<&str>,
) -> io::Result<()> {
    let server = Server::from_listener(listener, None).map_err(io::Error::other)?;
    serve_http_server(mcp, server, auth_token, None)
}

/// Serve a caller-owned listener until `shutdown` is requested. Desktop uses
/// this to embed the same production MCP dispatcher without a detached,
/// unclosable thread.
pub fn run_http_listener_until(
    mcp: &mut McpServer,
    listener: TcpListener,
    auth_token: Option<&str>,
    shutdown: &AtomicBool,
) -> io::Result<()> {
    let server = Server::from_listener(listener, None).map_err(io::Error::other)?;
    serve_http_server(mcp, server, auth_token, Some(shutdown))
}

/// Serve exactly one request from a caller-owned listener. Embedders and tests
/// use this to keep lifecycle control while sharing the production dispatcher.
pub fn serve_http_listener_once(
    mcp: &mut McpServer,
    listener: &TcpListener,
    auth_token: Option<&str>,
) -> io::Result<()> {
    let server = Server::from_listener(listener.try_clone()?, None).map_err(io::Error::other)?;
    let session = Arc::new(Mutex::new(HttpSessionState::new(mcp.negotiated_version())));
    let cancel_requests = mcp.context_mut().cancel_requests.clone();
    let cancel_client = mcp.context_mut().cancel_client.clone();
    match server.incoming_requests().next() {
        Some(request) => match classify_request(
            request,
            auth_token,
            &session,
            &cancel_requests,
            &cancel_client,
        )? {
            Some(WorkerJob::JsonRpc {
                request,
                body,
                request_id,
                progress_requested,
                is_initialize,
                session_id,
            }) => handle_worker_jsonrpc(
                mcp,
                &session,
                request,
                &body,
                request_id,
                progress_requested,
                is_initialize,
                session_id,
            ),
            Some(WorkerJob::CloseSession { request, version }) => {
                mcp.context_mut().close_all();
                mcp.context_mut().cancel_requests.lock().unwrap().clear();
                respond_empty(request, 204, Some(&version), None)
            }
            None => Ok(()),
        },
        None => Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "HTTP listener closed before receiving a request",
        )),
    }
}

fn serve_http_server(
    mcp: &mut McpServer,
    server: Server,
    auth_token: Option<&str>,
    shutdown: Option<&AtomicBool>,
) -> io::Result<()> {
    let cancel_requests = mcp.context_mut().cancel_requests.clone();
    let cancel_client = mcp.context_mut().cancel_client.clone();
    let session = Arc::new(Mutex::new(HttpSessionState::new(mcp.negotiated_version())));
    let (tx, rx) = mpsc::channel::<WorkerJob>();

    let accept_result = std::thread::scope(|scope| {
        let worker_session = session.clone();
        let worker = scope.spawn(move || {
            for job in rx {
                match job {
                    WorkerJob::JsonRpc {
                        request,
                        body,
                        request_id,
                        progress_requested,
                        is_initialize,
                        session_id,
                    } => {
                        let _ = handle_worker_jsonrpc(
                            mcp,
                            &worker_session,
                            request,
                            &body,
                            request_id,
                            progress_requested,
                            is_initialize,
                            session_id,
                        );
                    }
                    WorkerJob::CloseSession { request, version } => {
                        mcp.context_mut().close_all();
                        mcp.context_mut().cancel_requests.lock().unwrap().clear();
                        let _ = respond_empty(request, 204, Some(&version), None);
                    }
                }
            }
        });

        let loop_res = loop {
            if shutdown.is_some_and(|flag| flag.load(Ordering::Acquire)) {
                break Ok(());
            }
            let next = if shutdown.is_some() {
                match server.recv_timeout(Duration::from_millis(200)) {
                    Ok(Some(req)) => Some(req),
                    Ok(None) => continue,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => break Err(error),
                }
            } else {
                match server.recv() {
                    Ok(req) => Some(req),
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => break Err(error),
                }
            };
            let Some(request) = next else {
                continue;
            };
            match classify_request(
                request,
                auth_token,
                &session,
                &cancel_requests,
                &cancel_client,
            ) {
                Ok(Some(job)) => {
                    if tx.send(job).is_err() {
                        break Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            "MCP HTTP worker stopped unexpectedly",
                        ));
                    }
                }
                Ok(None) => {}
                Err(error) => break Err(error),
            }
        };

        if let Some(id) = session.lock().unwrap().in_flight_id.clone() {
            cancel_requests.lock().unwrap().insert(id);
            let _ = cancel_client.lock().unwrap().cancel_active_requests();
        }
        drop(tx);
        let _ = worker.join();
        loop_res
    });

    accept_result
}

#[allow(clippy::too_many_arguments)]
fn handle_worker_jsonrpc(
    mcp: &mut McpServer,
    session: &Arc<Mutex<HttpSessionState>>,
    request: Request,
    body: &str,
    request_id: Option<McpRequestId>,
    progress_requested: bool,
    is_initialize: bool,
    session_id: Option<String>,
) -> io::Result<()> {
    {
        let mut guard = session.lock().unwrap();
        guard.in_flight_id = request_id;
    }
    let frames = mcp.handle_line_frames(body);
    let protocol_version = mcp.negotiated_version().to_string();
    let init_succeeded = is_initialize
        && frames
            .last()
            .is_some_and(|frame| frame.get("result").is_some());
    if init_succeeded {
        mcp.context_mut().close_all();
        mcp.context_mut().cancel_requests.lock().unwrap().clear();
    }
    let response_session_id = {
        let mut guard = session.lock().unwrap();
        guard.in_flight_id = None;
        if init_succeeded {
            Some(guard.begin_session(&protocol_version))
        } else {
            session_id
        }
    };
    let Some(response) = frames.last().cloned() else {
        return respond_with_session(
            request,
            202,
            "application/json",
            Vec::new(),
            Some(&protocol_version),
            response_session_id.as_deref(),
        );
    };
    let accepts_sse = request.headers().iter().any(|header| {
        header.field.equiv("Accept") && header.value.as_str().contains("text/event-stream")
    });
    if accepts_sse && (progress_requested || frames.len() > 1) {
        let mut payload = String::new();
        for frame in frames {
            payload.push_str("data: ");
            payload.push_str(&serde_json::to_string(&frame).unwrap_or_default());
            payload.push_str("\n\n");
        }
        respond_with_session(
            request,
            200,
            "text/event-stream",
            payload.into_bytes(),
            Some(&protocol_version),
            response_session_id.as_deref(),
        )
    } else {
        let payload = serde_json::to_vec(&response).unwrap_or_default();
        respond_with_session(
            request,
            200,
            "application/json",
            payload,
            Some(&protocol_version),
            response_session_id.as_deref(),
        )
    }
}

fn classify_request(
    mut request: Request,
    auth_token: Option<&str>,
    session: &Arc<Mutex<HttpSessionState>>,
    cancel_requests: &Arc<Mutex<HashSet<McpRequestId>>>,
    cancel_client: &Arc<Mutex<RuntimeClient>>,
) -> io::Result<Option<WorkerJob>> {
    if let Some(expected) = auth_token {
        let presented = request
            .headers()
            .iter()
            .find(|header| header.field.equiv("Authorization"))
            .and_then(|header| header.value.as_str().strip_prefix("Bearer "));
        if !presented
            .is_some_and(|presented| constant_time_eq(presented.as_bytes(), expected.as_bytes()))
        {
            respond(
                request,
                401,
                "application/json",
                br#"{"error":"unauthorized"}"#.to_vec(),
                None,
            )?;
            return Ok(None);
        }
    } else {
        let host_headers: Vec<_> = request
            .headers()
            .iter()
            .filter(|header| header.field.equiv("Host"))
            .collect();
        if host_headers.len() != 1 || !is_loopback_host(host_headers[0].value.as_str()) {
            respond(
                request,
                403,
                "application/json",
                br#"{"error":"forbidden_host"}"#.to_vec(),
                None,
            )?;
            return Ok(None);
        }
    }
    if !request
        .headers()
        .iter()
        .filter(|header| header.field.equiv("Origin"))
        .all(|header| is_loopback_origin(header.value.as_str()))
    {
        respond(
            request,
            403,
            "application/json",
            br#"{"error":"forbidden_origin"}"#.to_vec(),
            None,
        )?;
        return Ok(None);
    }
    if request.url() != "/mcp" {
        respond(
            request,
            404,
            "application/json",
            br#"{"error":"not_found"}"#.to_vec(),
            None,
        )?;
        return Ok(None);
    }

    if request.method() == &Method::Delete {
        let presented = match session_header(&request) {
            Ok(Some(id)) => id.to_string(),
            Ok(None) => {
                respond(
                    request,
                    400,
                    "application/json",
                    br#"{"error":"missing_session_id"}"#.to_vec(),
                    None,
                )?;
                return Ok(None);
            }
            Err(()) => {
                respond(
                    request,
                    400,
                    "application/json",
                    br#"{"error":"invalid_session_id"}"#.to_vec(),
                    None,
                )?;
                return Ok(None);
            }
        };
        let (matched, version, in_flight) = {
            let mut guard = session.lock().unwrap();
            let ok = guard.active_id.as_deref() == Some(presented.as_str());
            if ok {
                guard.active_id = None;
            }
            (
                ok,
                guard.negotiated_version.clone(),
                guard.in_flight_id.clone(),
            )
        };
        if !matched {
            respond(
                request,
                404,
                "application/json",
                br#"{"error":"session_not_found"}"#.to_vec(),
                None,
            )?;
            return Ok(None);
        }
        if let Some(id) = in_flight {
            cancel_requests.lock().unwrap().insert(id);
        }
        let _ = cancel_client.lock().unwrap().cancel_active_requests();
        return Ok(Some(WorkerJob::CloseSession { request, version }));
    }

    if request.method() != &Method::Post {
        let mut response =
            Response::from_data(b"Method Not Allowed".to_vec()).with_status_code(StatusCode(405));
        if let Ok(content_type) = Header::from_bytes("Content-Type", "text/plain") {
            response = response.with_header(content_type);
        }
        if let Ok(allow) = Header::from_bytes("Allow", "POST, DELETE") {
            response = response.with_header(allow);
        }
        request.respond(response)?;
        return Ok(None);
    }

    if request
        .body_length()
        .is_some_and(|length| length > MAX_BODY_BYTES)
    {
        respond(
            request,
            413,
            "application/json",
            br#"{"error":"request body too large"}"#.to_vec(),
            None,
        )?;
        return Ok(None);
    }
    let mut body = Vec::new();
    request
        .as_reader()
        .take((MAX_BODY_BYTES + 1) as u64)
        .read_to_end(&mut body)?;
    if body.len() > MAX_BODY_BYTES {
        respond(
            request,
            413,
            "application/json",
            br#"{"error":"request body too large"}"#.to_vec(),
            None,
        )?;
        return Ok(None);
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(error) => {
            let version = session.lock().unwrap().negotiated_version.clone();
            let payload = format!(
                r#"{{"jsonrpc":"2.0","id":null,"error":{{"code":-32700,"message":"parse error: {error}"}}}}"#
            );
            respond(
                request,
                400,
                "application/json",
                payload.into_bytes(),
                Some(&version),
            )?;
            return Ok(None);
        }
    };

    let is_initialize = parsed.get("method").and_then(Value::as_str) == Some("initialize")
        && parsed.get("id").is_some();
    let header_sid = match session_header(&request) {
        Ok(val) => val.map(str::to_string),
        Err(()) => {
            respond(
                request,
                400,
                "application/json",
                br#"{"error":"invalid_session_id"}"#.to_vec(),
                None,
            )?;
            return Ok(None);
        }
    };
    let active_sid = {
        let guard = session.lock().unwrap();
        if is_initialize {
            if header_sid.is_some() {
                respond(
                    request,
                    400,
                    "application/json",
                    br#"{"error":"unexpected_session_id"}"#.to_vec(),
                    None,
                )?;
                return Ok(None);
            }
            None
        } else {
            match (
                header_sid.as_deref(),
                guard.active_id.as_deref(),
                guard.requires_session,
            ) {
                (Some(presented), Some(active), _) if presented == active => {
                    Some(active.to_string())
                }
                (Some(_), _, _) => {
                    respond(
                        request,
                        404,
                        "application/json",
                        br#"{"error":"session_not_found"}"#.to_vec(),
                        None,
                    )?;
                    return Ok(None);
                }
                (None, Some(_), _) | (None, None, true) => {
                    respond(
                        request,
                        400,
                        "application/json",
                        br#"{"error":"missing_session_id"}"#.to_vec(),
                        None,
                    )?;
                    return Ok(None);
                }
                (None, None, false) => None,
            }
        }
    };

    if parsed.get("method").and_then(Value::as_str) == Some("notifications/cancelled")
        && parsed.get("id").is_none()
    {
        if let Some(request_id) = parsed
            .get("params")
            .and_then(|params| params.get("requestId"))
            .and_then(McpRequestId::from_json)
        {
            cancel_requests.lock().unwrap().insert(request_id);
            let _ = cancel_client.lock().unwrap().cancel_active_requests();
        }
        let version = session.lock().unwrap().negotiated_version.clone();
        respond_with_session(
            request,
            202,
            "application/json",
            Vec::new(),
            Some(&version),
            active_sid.as_deref(),
        )?;
        return Ok(None);
    }

    let request_id = parsed.get("id").and_then(McpRequestId::from_json);
    let progress_requested = crate::mcp::extract_progress_token(&parsed).is_some();
    Ok(Some(WorkerJob::JsonRpc {
        request,
        body: String::from_utf8_lossy(&body).into_owned(),
        request_id,
        progress_requested,
        is_initialize,
        session_id: active_sid,
    }))
}

fn session_header(request: &Request) -> Result<Option<&str>, ()> {
    let mut found = None;
    for header in request
        .headers()
        .iter()
        .filter(|header| header.field.equiv("Mcp-Session-Id"))
    {
        let value = header.value.as_str().trim();
        if value.is_empty() || found.is_some() {
            return Err(());
        }
        found = Some(value);
    }
    Ok(found)
}

fn next_session_id(seq: u64) -> String {
    let mut entropy = [0u8; 16];
    if std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut entropy))
        .is_ok()
    {
        return parse::encode_hex(&entropy);
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut hasher = Sha256::new();
    hasher.update(now.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(seq.to_le_bytes());
    let digest = hasher.finalize();
    parse::encode_hex(&digest[..16])
}

fn is_loopback_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .or_else(|| {
            let prefix = trimmed.get(..7)?;
            prefix
                .eq_ignore_ascii_case("http://")
                .then(|| &trimmed[7..])
        })
        .or_else(|| {
            let prefix = trimmed.get(..8)?;
            prefix
                .eq_ignore_ascii_case("https://")
                .then(|| &trimmed[8..])
        });
    let Some(authority) = rest else {
        return false;
    };
    if authority.contains(['/', '?', '#', '@']) {
        return false;
    }
    is_loopback_host(authority)
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim();
    let (name, port) = if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return false;
        };
        if !addr.eq_ignore_ascii_case("::1") {
            return false;
        }
        let port = if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return false;
        };
        ("[::1]", port)
    } else if let Some((addr, port)) = trimmed.split_once(':') {
        (addr, Some(port))
    } else {
        (trimmed, None)
    };
    if let Some(port) = port {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        if port.parse::<u16>().ok().filter(|&p| p > 0).is_none() {
            return false;
        }
    }
    name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1"
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    let mut difference = left.len() ^ right.len();
    let width = left.len().max(right.len());
    for index in 0..width {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        difference |= usize::from(a ^ b);
    }
    difference == 0
}

fn respond(
    request: Request,
    status: u16,
    content_type: &str,
    body: Vec<u8>,
    protocol_version: Option<&str>,
) -> io::Result<()> {
    respond_with_session(request, status, content_type, body, protocol_version, None)
}

fn respond_with_session(
    request: Request,
    status: u16,
    content_type: &str,
    body: Vec<u8>,
    protocol_version: Option<&str>,
    session_id: Option<&str>,
) -> io::Result<()> {
    let content_type = Header::from_bytes("Content-Type", content_type)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid content type header"))?;
    let mut response = Response::from_data(body)
        .with_status_code(StatusCode(status))
        .with_header(content_type);
    if let Some(version) = protocol_version {
        if let Ok(header) = Header::from_bytes("MCP-Protocol-Version", version) {
            response = response.with_header(header);
        }
    }
    if let Some(session_id) = session_id {
        if let Ok(header) = Header::from_bytes("Mcp-Session-Id", session_id) {
            response = response.with_header(header);
        }
    }
    request.respond(response)
}

fn respond_empty(
    request: Request,
    status: u16,
    protocol_version: Option<&str>,
    session_id: Option<&str>,
) -> io::Result<()> {
    let mut response = Response::from_data(Vec::new()).with_status_code(StatusCode(status));
    if let Some(version) = protocol_version {
        if let Ok(header) = Header::from_bytes("MCP-Protocol-Version", version) {
            response = response.with_header(header);
        }
    }
    if let Some(session_id) = session_id {
        if let Ok(header) = Header::from_bytes("Mcp-Session-Id", session_id) {
            response = response.with_header(header);
        }
    }
    request.respond(response)
}

#[cfg(test)]
mod tests {
    use super::constant_time_eq;

    #[test]
    fn bearer_token_comparison_handles_equal_and_different_lengths() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreu"));
        assert!(!constant_time_eq(b"secret", b"secret-longer"));
        assert!(!constant_time_eq(b"", b"non-empty"));
    }
}
