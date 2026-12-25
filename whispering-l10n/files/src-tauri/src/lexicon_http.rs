//! Opt-in loopback-only HTTP/1.1 write-back server (`POST /v1/lexicon/learn`).
//!
//! Runs inside Whispering Rust (zero new Cargo crates) so external AI agents can write
//! sound-alike corrections even when local Python ASR (`8178`) is stopped or unused.
//! All mutations bridge into the single-writer TypeScript `DictionaryServiceLive`
//! serial queue via Tauri events + `oneshot` replies, eliminating Windows file-lock
//! and read-modify-write races on `hotwords.json`.

use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, RwLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch, Semaphore},
};

pub const DEFAULT_LEXICON_PORT: u16 = 8179;
const MAX_HEADER_BYTES: usize = 8 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024;
const MAX_CONCURRENT_REQUESTS: usize = 32;
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LexiconHttpStatus {
    pub state: String, // "stopped" | "listening" | "error"
    pub port: u16,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LexiconConfigInput {
    pub agent_writeback_enabled: bool,
    pub agent_writeback_port: u16,
    #[serde(default)]
    pub agent_writeback_token: String,
    #[serde(default = "default_true")]
    pub auto_learn_from_edits: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
struct LearnHttpBody {
    #[serde(default)]
    wrong: String,
    #[serde(default)]
    right: String,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    context_note: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    force: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLearnBridgeRequest {
    pub request_id: u64,
    pub wrong: String,
    pub right: String,
    pub category: Option<String>,
    pub note: Option<String>,
    pub force: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLearnBridgeReply {
    pub request_id: u64,
    pub status_code: u16,
    pub body_json: String,
}

#[derive(Debug, Clone)]
pub struct BridgeResponse {
    pub status_code: u16,
    pub body_json: String,
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<BridgeResponse>>>>;

/// RAII cleanup guard ensuring timed-out, cancelled, or dropped requests
/// always release their slot in `PendingMap`.
struct PendingRequestGuard {
    request_id: u64,
    pending: PendingMap,
}

impl PendingRequestGuard {
    fn insert(pending: PendingMap, request_id: u64, tx: oneshot::Sender<BridgeResponse>) -> Self {
        if let Ok(mut map) = pending.lock() {
            map.insert(request_id, tx);
        }
        Self {
            request_id,
            pending,
        }
    }
}

impl Drop for PendingRequestGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&self.request_id);
        }
    }
}

struct ServerShared {
    port: u16,
    token: Arc<RwLock<String>>,
    frontend_ready: Arc<AtomicBool>,
    concurrency: Arc<Semaphore>,
}

type DispatchFn = Arc<
    dyn Fn(AgentLearnBridgeRequest) -> Pin<Box<dyn Future<Output = Result<BridgeResponse, u16>> + Send>>
        + Send
        + Sync,
>;

struct Controller {
    shutdown_tx: Option<watch::Sender<bool>>,
    status: LexiconHttpStatus,
    token: Arc<RwLock<String>>,
    frontend_ready: Arc<AtomicBool>,
    pending: PendingMap,
    next_request_id: Arc<AtomicU64>,
}

impl Controller {
    fn new() -> Self {
        Self {
            shutdown_tx: None,
            status: LexiconHttpStatus {
                state: "stopped".to_string(),
                port: DEFAULT_LEXICON_PORT,
                last_error: None,
            },
            token: Arc::new(RwLock::new(String::new())),
            frontend_ready: Arc::new(AtomicBool::new(false)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_request_id: Arc::new(AtomicU64::new(1)),
        }
    }

    fn stop_listener(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(true);
        }
        if let Ok(mut map) = self.pending.lock() {
            map.clear();
        }
        self.status.state = "stopped".to_string();
        self.status.last_error = None;
    }
}

lazy_static::lazy_static! {
    static ref CONTROLLER: Mutex<Controller> = Mutex::new(Controller::new());
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let ba = a.get(i).copied().unwrap_or(0);
        let bb = b.get(i).copied().unwrap_or(0);
        diff |= (ba ^ bb) as usize;
    }
    diff == 0
}

fn is_valid_loopback_host(host: &str, expected_port: u16) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let expected_ip = format!("127.0.0.1:{expected_port}");
    let expected_name = format!("localhost:{expected_port}");
    lower == expected_ip || lower == expected_name
}

fn status_reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

async fn write_json_response(
    stream: &mut TcpStream,
    status_code: u16,
    body_json: &str,
    extra_header: Option<&str>,
) {
    let extra = extra_header
        .map(|h| format!("{h}\r\n"))
        .unwrap_or_default();
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\n{}\r\n",
        status_code,
        status_reason(status_code),
        body_json.len(),
        extra
    );
    let _ = tokio::time::timeout(IO_TIMEOUT, async {
        stream.write_all(header.as_bytes()).await?;
        stream.write_all(body_json.as_bytes()).await?;
        stream.flush().await
    })
    .await;
}

fn error_json(msg: &str) -> String {
    serde_json::json!({ "ok": false, "error": msg }).to_string()
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

enum ParseError {
    BadRequest(&'static str),
    PayloadTooLarge,
}

async fn read_http_request(stream: &mut TcpStream) -> Result<ParsedHttpRequest, ParseError> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];

    let header_end = loop {
        if buf.len() > MAX_HEADER_BYTES {
            return Err(ParseError::BadRequest("HTTP headers too large"));
        }
        let n = tokio::time::timeout(IO_TIMEOUT, stream.read(&mut tmp))
            .await
            .map_err(|_| ParseError::BadRequest("Read timed out"))?
            .map_err(|_| ParseError::BadRequest("Socket read failed"))?;
        if n == 0 {
            return Err(ParseError::BadRequest("Incomplete HTTP request"));
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };

    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| ParseError::BadRequest("Invalid UTF-8 in HTTP headers"))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or(ParseError::BadRequest("Missing request line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or(ParseError::BadRequest("Missing HTTP method"))?
        .to_string();
    let raw_target = parts
        .next()
        .ok_or(ParseError::BadRequest("Missing request target"))?;
    let version = parts
        .next()
        .ok_or(ParseError::BadRequest("Missing HTTP version"))?;
    if !version.starts_with("HTTP/1.") || parts.next().is_some() {
        return Err(ParseError::BadRequest("Unsupported HTTP version"));
    }
    let path = raw_target.split('?').next().unwrap_or(raw_target).to_string();

    let mut headers = HashMap::<String, String>::new();
    let mut content_length: Option<usize> = None;

    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line
            .split_once(':')
            .ok_or(ParseError::BadRequest("Malformed header line"))?;
        let key = name.trim().to_ascii_lowercase();
        let val = value.trim().to_string();
        if key == "transfer-encoding" {
            return Err(ParseError::BadRequest(
                "Transfer-Encoding is not supported; send Content-Length",
            ));
        }
        if key == "content-length" {
            if content_length.is_some() {
                return Err(ParseError::BadRequest("Duplicate Content-Length header"));
            }
            let parsed = val
                .parse::<usize>()
                .map_err(|_| ParseError::BadRequest("Invalid Content-Length"))?;
            if parsed > MAX_BODY_BYTES {
                return Err(ParseError::PayloadTooLarge);
            }
            content_length = Some(parsed);
        }
        // Preserve first header value unless repeated non-CL headers (never allow sneaking Origin).
        headers
            .entry(key)
            .and_modify(|existing| {
                existing.push(',');
                existing.push_str(&val);
            })
            .or_insert(val);
    }

    let body_start = header_end + 4;
    let expected_len = content_length.unwrap_or(0);
    let mut body = buf[body_start..].to_vec();
    if body.len() > expected_len {
        body.truncate(expected_len);
    }
    while body.len() < expected_len {
        let remaining = expected_len - body.len();
        let to_read = remaining.min(tmp.len());
        let n = tokio::time::timeout(IO_TIMEOUT, stream.read(&mut tmp[..to_read]))
            .await
            .map_err(|_| ParseError::BadRequest("Body read timed out"))?
            .map_err(|_| ParseError::BadRequest("Socket body read failed"))?;
        if n == 0 {
            return Err(ParseError::BadRequest("Truncated request body"));
        }
        body.extend_from_slice(&tmp[..n]);
    }

    Ok(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn handle_connection(
    mut stream: TcpStream,
    shared: Arc<ServerShared>,
    dispatch: DispatchFn,
    next_id: Arc<AtomicU64>,
) {
    let req = match read_http_request(&mut stream).await {
        Ok(r) => r,
        Err(ParseError::PayloadTooLarge) => {
            write_json_response(
                &mut stream,
                413,
                &error_json("Payload exceeds 16 KiB limit"),
                None,
            )
            .await;
            return;
        }
        Err(ParseError::BadRequest(msg)) => {
            write_json_response(&mut stream, 400, &error_json(msg), None).await;
            return;
        }
    };

    // 1. Reject ANY browser Origin header (blocks cross-origin localhost CSRF).
    if req.headers.contains_key("origin") {
        write_json_response(
            &mut stream,
            403,
            &error_json("Origin header is forbidden on loopback lexicon API"),
            None,
        )
        .await;
        return;
    }

    // 2. Strict loopback Host allowlist (blocks DNS rebinding attacks).
    let host_ok = req
        .headers
        .get("host")
        .is_some_and(|h| is_valid_loopback_host(h, shared.port));
    if !host_ok {
        write_json_response(
            &mut stream,
            403,
            &error_json("Invalid Host header; loopback only"),
            None,
        )
        .await;
        return;
    }

    // 3. Optional Bearer authentication (constant-time comparison).
    let expected_token = shared
        .token
        .read()
        .map(|t| t.trim().to_string())
        .unwrap_or_default();
    if !expected_token.is_empty() {
        let provided = req
            .headers
            .get("authorization")
            .and_then(|v| {
                let (scheme, rest) = v.trim().split_once(' ')?;
                scheme.eq_ignore_ascii_case("bearer").then(|| rest.trim())
            })
            .unwrap_or("");
        if !constant_time_eq(provided.as_bytes(), expected_token.as_bytes()) {
            write_json_response(
                &mut stream,
                401,
                &error_json("Unauthorized: missing or invalid Bearer token"),
                None,
            )
            .await;
            return;
        }
    }

    // 4. Route handling (strictly minimal surface — no dictionary dump or delete endpoints).
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/lexicon/health") => {
            let body = serde_json::json!({
                "ok": true,
                "service": "voice-ime-lexicon",
                "version": 1,
                "enabled": true,
                "bridgeReady": shared.frontend_ready.load(Ordering::Acquire),
                "port": shared.port
            })
            .to_string();
            write_json_response(&mut stream, 200, &body, None).await;
        }
        (_, "/v1/lexicon/health") => {
            write_json_response(&mut stream, 405, &error_json("Use GET for /v1/lexicon/health"), None)
                .await;
        }
        ("POST", "/v1/lexicon/learn") => {
            let ct_ok = req
                .headers
                .get("content-type")
                .is_some_and(|ct| ct.trim().to_ascii_lowercase().starts_with("application/json"));
            if !ct_ok {
                write_json_response(
                    &mut stream,
                    415,
                    &error_json("Content-Type must be application/json"),
                    None,
                )
                .await;
                return;
            }
            if !req.headers.contains_key("content-length") {
                write_json_response(
                    &mut stream,
                    400,
                    &error_json("Content-Length header is required"),
                    None,
                )
                .await;
                return;
            }
            let payload: LearnHttpBody = match serde_json::from_slice(&req.body) {
                Ok(p) => p,
                Err(_) => {
                    write_json_response(&mut stream, 400, &error_json("Invalid JSON body"), None)
                        .await;
                    return;
                }
            };

            let _permit = match shared.concurrency.clone().try_acquire_owned() {
                Ok(p) => p,
                Err(_) => {
                    write_json_response(
                        &mut stream,
                        429,
                        &error_json("Too many concurrent lexicon requests"),
                        None,
                    )
                    .await;
                    return;
                }
            };

            if !shared.frontend_ready.load(Ordering::Acquire) {
                write_json_response(
                    &mut stream,
                    503,
                    &error_json("Whispering dictionary bridge is starting; retry shortly"),
                    Some("Retry-After: 1"),
                )
                .await;
                return;
            }

            let note = payload
                .context_note
                .or(payload.note)
                .or(payload.reason)
                .and_then(|s| {
                    let t = s.trim().to_string();
                    (!t.is_empty()).then_some(t)
                });
            let request_id = next_id.fetch_add(1, Ordering::Relaxed);
            let bridge_req = AgentLearnBridgeRequest {
                request_id,
                wrong: payload.wrong,
                right: payload.right,
                category: payload.category,
                note,
                force: payload.force,
            };

            match dispatch(bridge_req).await {
                Ok(reply) => {
                    write_json_response(&mut stream, reply.status_code, &reply.body_json, None)
                        .await;
                }
                Err(code) => {
                    let extra = (code == 503).then_some("Retry-After: 1");
                    write_json_response(
                        &mut stream,
                        code,
                        &error_json("Whispering dictionary bridge timed out or unavailable"),
                        extra,
                    )
                    .await;
                }
            }
        }
        (_, "/v1/lexicon/learn") => {
            write_json_response(&mut stream, 405, &error_json("Use POST for /v1/lexicon/learn"), None)
                .await;
        }
        _ => {
            write_json_response(&mut stream, 404, &error_json("Not found"), None).await;
        }
    }
}

async fn serve_listener(
    listener: TcpListener,
    mut shutdown_rx: watch::Receiver<bool>,
    shared: Arc<ServerShared>,
    dispatch: DispatchFn,
    next_id: Arc<AtomicU64>,
) {
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer)) => {
                        let shared_c = shared.clone();
                        let dispatch_c = dispatch.clone();
                        let next_id_c = next_id.clone();
                        tokio::spawn(async move {
                            handle_connection(stream, shared_c, dispatch_c, next_id_c).await;
                        });
                    }
                    Err(e) => {
                        log::warn!("lexicon_http accept error: {e}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

fn make_tauri_dispatcher(app: AppHandle, pending: PendingMap) -> DispatchFn {
    Arc::new(move |req: AgentLearnBridgeRequest| {
        let app = app.clone();
        let pending = pending.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel();
            let _guard = PendingRequestGuard::insert(pending, req.request_id, tx);
            if app.emit_to("main", "lexicon:agent-learn-request", &req).is_err() {
                return Err(503);
            }
            match tokio::time::timeout(BRIDGE_TIMEOUT, rx).await {
                Ok(Ok(reply)) => Ok(reply),
                _ => Err(503),
            }
        })
    })
}

#[tauri::command]
pub async fn lexicon_set_config(
    app: AppHandle,
    config: LexiconConfigInput,
) -> Result<LexiconHttpStatus, String> {
    crate::lexicon_observer::set_enabled(config.auto_learn_from_edits);

    let port = config.agent_writeback_port;
    if !(1024..=65535).contains(&port) {
        return Err("Port must be between 1024 and 65535".into());
    }

    let (already_listening_same_port, token_lock, frontend_ready, pending, next_id) = {
        let mut ctrl = CONTROLLER.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(mut tok) = ctrl.token.write() {
            *tok = config.agent_writeback_token.trim().to_string();
        }
        if !config.agent_writeback_enabled {
            ctrl.stop_listener();
            ctrl.status.port = port;
            return Ok(ctrl.status.clone());
        }
        let same = ctrl.status.state == "listening" && ctrl.status.port == port;
        if same {
            return Ok(ctrl.status.clone());
        }
        ctrl.stop_listener();
        (
            same,
            ctrl.token.clone(),
            ctrl.frontend_ready.clone(),
            ctrl.pending.clone(),
            ctrl.next_request_id.clone(),
        )
    };
    let _ = already_listening_same_port;

    let bind_addr = format!("127.0.0.1:{port}");
    let listener = match TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(err) => {
            let mut ctrl = CONTROLLER.lock().unwrap_or_else(|e| e.into_inner());
            ctrl.status = LexiconHttpStatus {
                state: "error".to_string(),
                port,
                last_error: Some(format!("Failed to bind {bind_addr}: {err}")),
            };
            log::warn!("lexicon_http bind failed on {bind_addr}: {err}");
            return Ok(ctrl.status.clone());
        }
    };

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let shared = Arc::new(ServerShared {
        port,
        token: token_lock,
        frontend_ready,
        concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS)),
    });
    let dispatch = make_tauri_dispatcher(app, pending);

    tauri::async_runtime::spawn(serve_listener(
        listener,
        shutdown_rx,
        shared,
        dispatch,
        next_id,
    ));

    let mut ctrl = CONTROLLER.lock().unwrap_or_else(|e| e.into_inner());
    ctrl.shutdown_tx = Some(shutdown_tx);
    ctrl.status = LexiconHttpStatus {
        state: "listening".to_string(),
        port,
        last_error: None,
    };
    log::info!("lexicon_http listening on http://{bind_addr}");
    Ok(ctrl.status.clone())
}

#[tauri::command]
pub fn lexicon_get_http_status() -> LexiconHttpStatus {
    CONTROLLER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .status
        .clone()
}

#[tauri::command]
pub fn lexicon_bridge_ready(ready: bool) {
    let ctrl = CONTROLLER.lock().unwrap_or_else(|e| e.into_inner());
    ctrl.frontend_ready.store(ready, Ordering::Release);
}

#[tauri::command]
pub fn lexicon_agent_learn_reply(reply: AgentLearnBridgeReply) {
    let pending = CONTROLLER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .pending
        .clone();
    let tx = pending.lock().ok().and_then(|mut m| m.remove(&reply.request_id));
    if let Some(tx) = tx {
        let _ = tx.send(BridgeResponse {
            status_code: reply.status_code,
            body_json: reply.body_json,
        });
    }
}

pub fn shutdown() {
    let mut ctrl = CONTROLLER.lock().unwrap_or_else(|e| e.into_inner());
    ctrl.frontend_ready.store(false, Ordering::Release);
    ctrl.stop_listener();
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn send_raw(port: u16, raw: &[u8]) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(raw).await.unwrap();
        stream.flush().await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        let text = String::from_utf8_lossy(&resp).to_string();
        let status = text
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse::<u16>().ok())
            .unwrap_or(0);
        let body = text
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default();
        (status, body)
    }

    async fn spawn_test_server(
        token: &str,
        ready: bool,
        dispatch: DispatchFn,
    ) -> (u16, watch::Sender<bool>, Arc<AtomicBool>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let ready_flag = Arc::new(AtomicBool::new(ready));
        let shared = Arc::new(ServerShared {
            port,
            token: Arc::new(RwLock::new(token.to_string())),
            frontend_ready: ready_flag.clone(),
            concurrency: Arc::new(Semaphore::new(MAX_CONCURRENT_REQUESTS)),
        });
        let next_id = Arc::new(AtomicU64::new(1));
        tokio::spawn(serve_listener(
            listener,
            shutdown_rx,
            shared,
            dispatch,
            next_id,
        ));
        (port, shutdown_tx, ready_flag)
    }

    #[tokio::test]
    async fn health_learn_and_security_guards() {
        let dispatch: DispatchFn = Arc::new(|req| {
            Box::pin(async move {
                Ok(BridgeResponse {
                    status_code: 200,
                    body_json: serde_json::json!({
                        "ok": true,
                        "wrong": req.wrong,
                        "right": req.right,
                        "note": req.note,
                    })
                    .to_string(),
                })
            })
        });
        let (port, shutdown_tx, _) = spawn_test_server("", true, dispatch).await;

        // 1. Health endpoint returns 200 with zero user terms
        let (code, body) = send_raw(
            port,
            format!("GET /v1/lexicon/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n")
                .as_bytes(),
        )
        .await;
        assert_eq!(code, 200);
        assert!(body.contains("voice-ime-lexicon"));

        // 2. Valid POST /v1/lexicon/learn with mixed-case headers
        let payload = r#"{"wrong":"威斯普林","right":"Whispering","context_note":"client"}"#;
        let (code, body) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nhOsT: localhost:{port}\r\nCoNtEnT-TyPe: application/json; charset=utf-8\r\nCoNtEnT-LeNgTh: {}\r\n\r\n{payload}",
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 200);
        assert!(body.contains("Whispering"));
        assert!(body.contains("client"));

        // 3. Rejects ANY Origin header (case-insensitive) -> 403
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nORIGIN: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 403);

        // 4. Rejects non-loopback Host (DNS rebinding) -> 403
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: evil.example:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 403);

        // 5. Rejects duplicate Content-Length -> 400
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\ncontent-length: {}\r\n\r\n{payload}",
                payload.len(),
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 400);

        // 6. Rejects >16 KiB body -> 413
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: 20000\r\n\r\n"
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 413);

        // 7. Rejects non-JSON Content-Type -> 415
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\n{{}}"
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 415);

        // 8. Shutdown drops TcpListener -> subsequent connect refused
        let _ = shutdown_tx.send(true);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn bearer_token_and_bridge_readiness_and_raii_cleanup() {
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_c = pending.clone();
        let dispatch: DispatchFn = Arc::new(move |req| {
            let pending = pending_c.clone();
            Box::pin(async move {
                let (tx, rx) = oneshot::channel();
                let _guard = PendingRequestGuard::insert(pending, req.request_id, tx);
                // Simulate a timed-out frontend bridge (50ms) and verify RAII drops map slot.
                match tokio::time::timeout(Duration::from_millis(50), rx).await {
                    Ok(Ok(r)) => Ok(r),
                    _ => Err(503),
                }
            })
        });
        let (port, shutdown_tx, ready_flag) =
            spawn_test_server("secret-tok-123", false, dispatch).await;
        let payload = r#"{"wrong":"foo","right":"bar"}"#;

        // Missing token -> 401
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 401);

        // Valid token while bridge not ready -> 503
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer secret-tok-123\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 503);

        // Ready but bridge times out -> 503 AND pending map cleaned up by RAII guard
        ready_flag.store(true, Ordering::Release);
        let (code, _) = send_raw(
            port,
            format!(
                "POST /v1/lexicon/learn HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer secret-tok-123\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{payload}",
                payload.len()
            )
            .as_bytes(),
        )
        .await;
        assert_eq!(code, 503);
        assert!(pending.lock().unwrap().is_empty());

        let _ = shutdown_tx.send(true);
    }
}
