//! Loopback WebSocket live ASR client and non-blocking audio tap.
//!
//! Streams already-resampled `16 kHz mono 32-bit IEEE Float (<f4)` chunks from the
//! audio worker thread directly over raw `tokio::net::TcpStream` (`127.0.0.1` / `localhost`,
//! inherently bypassing WinINET / `HTTP_PROXY` and emitting zero `Origin` header).
//!
//! Failure-isolated by design: if the server is unreachable, lacks `websockets`, drops mid-stream,
//! or backpressures past the bounded queue, the audio worker never blocks and `finish_stop()`
//! simply returns `None` so Whispering falls back cleanly to standard full-WAV HTTP transcription.

use futures_util::{SinkExt, StreamExt};
use log::{debug, warn};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::mpsc as std_mpsc;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::mpsc as tokio_mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

/// 100 ms of 16 kHz mono 32-bit IEEE Float (`1600 * 4 = 6,400` bytes).
pub const LIVE_CHUNK_BYTES: usize = 6_400;
/// Bounded queue cushion (~12.8s of audio) before fail-fast latch drops live stream.
const LIVE_CHANNEL_CAPACITY: usize = 128;
const CONNECT_TIMEOUT: Duration = Duration::from_millis(800);
const STOP_ACK_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStreamConfig {
    pub session_id: String,
    pub base_url: String,
    pub model: String,
    pub language: Option<String>,
    pub prompt: Option<String>,
    pub vocabulary: Option<Vec<String>>,
}

#[derive(Debug)]
pub enum LiveCmd {
    Audio(Vec<u8>),
    Hints {
        vocabulary: Option<Vec<String>>,
        prompt: Option<String>,
    },
    Stop(std_mpsc::SyncSender<Option<String>>),
    Cancel,
}

/// Server-pushed events over `/v1/live` WebSocket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveServerEvent {
    Text {
        session_id: String,
        text: String,
        pieces: u32,
    },
    Quiet {
        session_id: String,
        text: String,
        pieces: u32,
    },
    Resume {
        session_id: String,
    },
}

/// Callback invoked whenever the local ASR server emits pause-based live events.
pub type LiveEventCallback = Arc<dyn Fn(LiveServerEvent) + Send + Sync>;

/// Parse a local Speaches HTTP URL into direct loopback socket addresses + `ws://.../v1/live` URI.
/// Returns `None` for any non-loopback, HTTPS, credentialed, or invalid URL.
pub fn parse_loopback_ws_target(base_url: &str) -> Option<(Vec<SocketAddr>, String)> {
    let raw = base_url.trim();
    if raw.is_empty() {
        return None;
    }
    let url = tauri::Url::parse(raw).ok()?;
    if url.scheme() != "http"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port() == Some(0)
    {
        return None;
    }
    let host = url.host_str()?;
    if !matches!(host, "127.0.0.1" | "localhost") {
        return None;
    }
    let port = url.port_or_known_default().unwrap_or(8178);
    let mut addrs = vec![SocketAddr::from(([127, 0, 0, 1], port))];
    if host == "localhost" {
        addrs.push(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)));
    }
    let ws_uri = format!("ws://127.0.0.1:{port}/v1/live");
    Some((addrs, ws_uri))
}

/// Non-blocking audio tap owned exclusively by the audio worker thread (`recorder.rs`).
pub struct LiveAudioTap {
    cmd_tx: Option<tokio_mpsc::Sender<LiveCmd>>,
    pending: Vec<u8>,
    broken: bool,
}

impl LiveAudioTap {
    fn new(cmd_tx: tokio_mpsc::Sender<LiveCmd>) -> Self {
        Self {
            cmd_tx: Some(cmd_tx),
            pending: Vec::with_capacity(LIVE_CHUNK_BYTES * 2),
            broken: false,
        }
    }

    /// Feed exact sanitized 16 kHz mono `<f4` bytes written to the WAV `data` chunk.
    /// Never blocks; trips the fail-fast `broken` latch on backpressure or disconnect so
    /// middle chunks are never silently dropped.
    pub fn push_bytes(&mut self, bytes: &[u8]) {
        if self.broken || bytes.is_empty() {
            return;
        }
        let Some(tx) = &self.cmd_tx else {
            self.broken = true;
            return;
        };
        self.pending.extend_from_slice(bytes);
        while self.pending.len() >= LIVE_CHUNK_BYTES {
            let remainder = self.pending.split_off(LIVE_CHUNK_BYTES);
            let chunk = std::mem::replace(&mut self.pending, remainder);
            if tx.try_send(LiveCmd::Audio(chunk)).is_err() {
                self.trip_broken();
                return;
            }
        }
    }

    /// Flush trailing bytes, send `{"type":"stop"}`, and await bounded `{"type":"stopped"}` ACK.
    /// Returns `Some(session_id)` iff the live stream completed cleanly end-to-end.
    pub fn finish_stop(&mut self) -> Option<String> {
        if self.broken {
            self.cmd_tx = None;
            self.pending.clear();
            return None;
        }
        let tx = self.cmd_tx.take()?;
        if !self.pending.is_empty() {
            let tail = std::mem::take(&mut self.pending);
            if tx.try_send(LiveCmd::Audio(tail)).is_err() {
                self.broken = true;
                return None;
            }
        }
        let (reply_tx, reply_rx) = std_mpsc::sync_channel::<Option<String>>(1);
        if tx.try_send(LiveCmd::Stop(reply_tx)).is_err() {
            self.broken = true;
            return None;
        }
        match reply_rx.recv_timeout(STOP_ACK_TIMEOUT) {
            Ok(session_id) => session_id,
            Err(_) => {
                debug!("Live ASR stop ACK timed out; falling back to full WAV");
                None
            }
        }
    }

    /// Immediately cancel the live stream without flushing audio or waiting for ACK.
    pub fn cancel(&mut self) {
        self.broken = true;
        self.pending.clear();
        if let Some(tx) = self.cmd_tx.take() {
            let _ = tx.try_send(LiveCmd::Cancel);
        }
    }

    fn trip_broken(&mut self) {
        self.broken = true;
        self.pending.clear();
        if let Some(tx) = self.cmd_tx.take() {
            let _ = tx.try_send(LiveCmd::Cancel);
        }
    }
}

impl Drop for LiveAudioTap {
    fn drop(&mut self) {
        if self.cmd_tx.is_some() {
            self.cancel();
        }
    }
}

/// Spawn a non-blocking loopback WebSocket live ASR task and return `(LiveAudioTap, hints_tx)`.
/// Returns `None` if `config` is not a valid local loopback URL or has an empty session ID.
pub fn start_live_stream(
    config: LiveStreamConfig,
    on_event: LiveEventCallback,
) -> Option<(LiveAudioTap, tokio_mpsc::Sender<LiveCmd>)> {
    if config.session_id.trim().is_empty() {
        return None;
    }
    let (addrs, ws_uri) = parse_loopback_ws_target(&config.base_url)?;
    let (cmd_tx, cmd_rx) = tokio_mpsc::channel::<LiveCmd>(LIVE_CHANNEL_CAPACITY);
    let hints_tx = cmd_tx.clone();
    tokio::spawn(run_live_ws_task(addrs, ws_uri, config, cmd_rx, on_event));
    Some((LiveAudioTap::new(cmd_tx), hints_tx))
}

/// Non-blocking mid-recording hints update (used by Track 2 async OCR & cold dictionary cache).
pub fn send_live_hints(
    tx: &tokio_mpsc::Sender<LiveCmd>,
    vocabulary: Option<Vec<String>>,
    prompt: Option<String>,
) {
    let _ = tx.try_send(LiveCmd::Hints { vocabulary, prompt });
}

async fn connect_loopback(addrs: &[SocketAddr]) -> std::io::Result<TcpStream> {
    let mut last_err = None;
    for addr in addrs {
        match TcpStream::connect(addr).await {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                return Ok(stream);
            }
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::NotConnected, "No loopback address")
    }))
}

#[derive(Debug, Deserialize)]
struct ServerReply {
    #[serde(rename = "type")]
    kind: Option<String>,
    text: Option<String>,
    pieces: Option<u32>,
    code: Option<String>,
    message: Option<String>,
}

async fn drain_failed_cmds(mut cmd_rx: tokio_mpsc::Receiver<LiveCmd>) {
    while let Some(cmd) = cmd_rx.recv().await {
        match cmd {
            LiveCmd::Stop(reply_tx) => {
                let _ = reply_tx.send(None);
                break;
            }
            LiveCmd::Cancel => break,
            _ => {}
        }
    }
}

async fn run_live_ws_task(
    addrs: Vec<SocketAddr>,
    ws_uri: String,
    config: LiveStreamConfig,
    mut cmd_rx: tokio_mpsc::Receiver<LiveCmd>,
    on_event: LiveEventCallback,
) {
    let tcp = match tokio::time::timeout(CONNECT_TIMEOUT, connect_loopback(&addrs)).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(e)) => {
            debug!("Live ASR loopback connect unavailable ({}): {}", ws_uri, e);
            drain_failed_cmds(cmd_rx).await;
            return;
        }
        Err(_) => {
            debug!("Live ASR loopback connect timed out ({})", ws_uri);
            drain_failed_cmds(cmd_rx).await;
            return;
        }
    };

    let mut request = match ws_uri.as_str().into_client_request() {
        Ok(req) => req,
        Err(e) => {
            warn!("Failed building live ASR WS request: {}", e);
            drain_failed_cmds(cmd_rx).await;
            return;
        }
    };
    // Explicitly strip any Origin header so server CSWSH guard always accepts native client.
    request.headers_mut().remove("origin");

    let ws_stream = match tokio::time::timeout(
        CONNECT_TIMEOUT,
        tokio_tungstenite::client_async(request, tcp),
    )
    .await
    {
        Ok(Ok((stream, _resp))) => stream,
        Ok(Err(e)) => {
            debug!("Live ASR WS handshake failed ({}): {}", ws_uri, e);
            drain_failed_cmds(cmd_rx).await;
            return;
        }
        Err(_) => {
            debug!("Live ASR WS handshake timed out ({})", ws_uri);
            drain_failed_cmds(cmd_rx).await;
            return;
        }
    };

    let (mut sink, mut stream) = ws_stream.split();

    let start_payload = serde_json::json!({
        "type": "start",
        "session": config.session_id,
        "format": "f32le",
        "sample_rate": 16000,
        "channels": 1,
        "model": config.model,
        "language": config.language,
        "prompt": config.prompt,
        "vocabulary": config.vocabulary,
    });

    if let Err(e) = sink.send(Message::Text(start_payload.to_string().into())).await {
        debug!("Failed sending live ASR start frame: {}", e);
        drain_failed_cmds(cmd_rx).await;
        return;
    }

    let mut stop_reply: Option<std_mpsc::SyncSender<Option<String>>> = None;
    let mut stop_deadline: Option<tokio::time::Instant> = None;

    loop {
        let stop_timer = async {
            match stop_deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };

        tokio::select! {
            cmd = cmd_rx.recv(), if stop_reply.is_none() => {
                match cmd {
                    Some(LiveCmd::Audio(bytes)) => {
                        if let Err(e) = sink.send(Message::Binary(bytes.into())).await {
                            debug!("Live ASR audio send failed: {}", e);
                            break;
                        }
                    }
                    Some(LiveCmd::Hints { vocabulary, prompt }) => {
                        let hints_payload = serde_json::json!({
                            "type": "hints",
                            "vocabulary": vocabulary,
                            "prompt": prompt,
                        });
                        if let Err(e) = sink.send(Message::Text(hints_payload.to_string().into())).await {
                            debug!("Live ASR hints send failed: {}", e);
                            break;
                        }
                    }
                    Some(LiveCmd::Stop(reply_tx)) => {
                        if let Err(e) = sink.send(Message::Text(r#"{"type":"stop"}"#.into())).await {
                            debug!("Live ASR stop send failed: {}", e);
                            let _ = reply_tx.send(None);
                            break;
                        }
                        stop_reply = Some(reply_tx);
                        stop_deadline = Some(tokio::time::Instant::now() + STOP_ACK_TIMEOUT);
                    }
                    Some(LiveCmd::Cancel) | None => {
                        let _ = sink.send(Message::Text(r#"{"type":"cancel"}"#.into())).await;
                        let _ = sink.close().await;
                        break;
                    }
                }
            }

            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(reply) = serde_json::from_str::<ServerReply>(txt.as_str()) {
                            match reply.kind.as_deref() {
                                Some("text") => {
                                    if let Some(text) = reply.text {
                                        if !text.trim().is_empty() {
                                            on_event(LiveServerEvent::Text {
                                                session_id: config.session_id.clone(),
                                                text,
                                                pieces: reply.pieces.unwrap_or(0),
                                            });
                                        }
                                    }
                                }
                                Some("quiet") => {
                                    if stop_reply.is_none() {
                                        if let Some(text) = reply.text {
                                            if !text.trim().is_empty() {
                                                on_event(LiveServerEvent::Quiet {
                                                    session_id: config.session_id.clone(),
                                                    text,
                                                    pieces: reply.pieces.unwrap_or(0),
                                                });
                                            }
                                        }
                                    }
                                }
                                Some("resume") => {
                                    if stop_reply.is_none() {
                                        on_event(LiveServerEvent::Resume {
                                            session_id: config.session_id.clone(),
                                        });
                                    }
                                }
                                Some("stopped") => {
                                    if let Some(reply_tx) = stop_reply.take() {
                                        let _ = reply_tx.send(Some(config.session_id.clone()));
                                    }
                                    let _ = sink.close().await;
                                    break;
                                }
                                Some("error") => {
                                    warn!(
                                        "Live ASR server error ({:?}): {:?}",
                                        reply.code, reply.message
                                    );
                                    if let Some(reply_tx) = stop_reply.take() {
                                        let _ = reply_tx.send(None);
                                    }
                                    let _ = sink.close().await;
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        break;
                    }
                    _ => {}
                }
            }

            _ = stop_timer => {
                debug!("Live ASR timed out waiting for stopped ACK");
                break;
            }
        }
    }

    if let Some(reply_tx) = stop_reply.take() {
        let _ = reply_tx.send(None);
    }
    drain_failed_cmds(cmd_rx).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_hdr_async;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    #[test]
    fn loopback_url_parser_accepts_only_local_http() {
        let (addrs, uri) = parse_loopback_ws_target("http://127.0.0.1:8178/").unwrap();
        assert_eq!(addrs.len(), 1);
        assert_eq!(uri, "ws://127.0.0.1:8178/v1/live");

        let (addrs_lh, uri_lh) = parse_loopback_ws_target("http://localhost:9000").unwrap();
        assert_eq!(addrs_lh.len(), 2);
        assert_eq!(uri_lh, "ws://127.0.0.1:9000/v1/live");

        for bad in [
            "",
            "https://127.0.0.1:8178",
            "http://example.com:8178",
            "http://user@127.0.0.1:8178",
            "http://127.0.0.1:0",
            "ws://127.0.0.1:8178",
        ] {
            assert!(parse_loopback_ws_target(bad).is_none(), "should reject {bad}");
        }
    }

    #[tokio::test]
    async fn streams_chunks_hints_text_and_stop_ack_without_origin_or_proxy() {
        // Poison HTTP_PROXY to prove direct TcpStream loopback ignores system proxies
        std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let saw_origin = Arc::new(Mutex::new(false));
        let received_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let received_hints = Arc::new(Mutex::new(Vec::<String>::new()));

        let saw_origin_srv = saw_origin.clone();
        let recv_bytes_srv = received_bytes.clone();
        let recv_hints_srv = received_hints.clone();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = accept_hdr_async(tcp, |req: &Request, resp: Response| {
                if req.headers().get("origin").is_some() {
                    *saw_origin_srv.lock().unwrap() = true;
                }
                Ok(resp)
            })
            .await
            .unwrap();
            let (mut sink, mut stream) = ws.split();

            // 1. Start message
            let start_msg = stream.next().await.unwrap().unwrap();
            let start_json: serde_json::Value =
                serde_json::from_str(start_msg.to_text().unwrap()).unwrap();
            assert_eq!(start_json["type"], "start");
            assert_eq!(start_json["format"], "f32le");
            assert_eq!(start_json["sample_rate"], 16000);
            assert_eq!(start_json["channels"], 1);
            assert_eq!(start_json["session"], "sess-rust-1");

            let mut total_bytes = 0usize;
            while let Some(Ok(msg)) = stream.next().await {
                match msg {
                    Message::Binary(b) => {
                        total_bytes += b.len();
                        recv_bytes_srv.lock().unwrap().extend_from_slice(&b);
                        if total_bytes >= LIVE_CHUNK_BYTES {
                            let _ = sink
                                .send(Message::Text(
                                    r#"{"type":"text","text":"实时预览文本","pieces":1}"#.into(),
                                ))
                                .await;
                            let _ = sink
                                .send(Message::Text(
                                    r#"{"type":"quiet","text":"实时预览文本","pieces":1}"#.into(),
                                ))
                                .await;
                            let _ = sink
                                .send(Message::Text(r#"{"type":"resume"}"#.into()))
                                .await;
                        }
                    }
                    Message::Text(t) => {
                        let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
                        match v["type"].as_str() {
                            Some("hints") => {
                                if let Some(arr) = v["vocabulary"].as_array() {
                                    let mut guard = recv_hints_srv.lock().unwrap();
                                    for item in arr {
                                        if let Some(s) = item.as_str() {
                                            guard.push(s.to_string());
                                        }
                                    }
                                }
                            }
                            Some("stop") => {
                                let ack = format!(r#"{{"type":"stopped","bytes":{total_bytes}}}"#);
                                let _ = sink.send(Message::Text(ack.into())).await;
                                break;
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
        });

        let events = Arc::new(Mutex::new(Vec::<LiveServerEvent>::new()));
        let events_cb = events.clone();
        let saw_resume = Arc::new(tokio::sync::Notify::new());
        let saw_resume_cb = saw_resume.clone();
        let cfg = LiveStreamConfig {
            session_id: "sess-rust-1".to_string(),
            base_url: format!("http://127.0.0.1:{port}"),
            model: "qwen3-asr-1.7b".to_string(),
            language: Some("zh".to_string()),
            prompt: None,
            vocabulary: Some(vec!["Whispering".to_string()]),
        };

        let (mut tap, hints_tx) = start_live_stream(
            cfg,
            Arc::new(move |ev| {
                let is_resume = matches!(ev, LiveServerEvent::Resume { .. });
                events_cb.lock().unwrap().push(ev);
                if is_resume {
                    saw_resume_cb.notify_one();
                }
            }),
        )
        .unwrap();

        // Push 1.5 chunks (9,600 bytes) in irregular pieces + mid-recording hints
        let payload: Vec<u8> = (0..(LIVE_CHUNK_BYTES + 3200))
            .map(|i| (i % 251) as u8)
            .collect();
        tap.push_bytes(&payload[..1000]);
        tap.push_bytes(&payload[1000..7000]);
        send_live_hints(
            &hints_tx,
            Some(vec!["Whispering".to_string(), "DeepSeek".to_string()]),
            None,
        );
        // Wait for live text + quiet + resume events while still streaming before stop
        tokio::time::timeout(Duration::from_secs(2), saw_resume.notified())
            .await
            .expect("expected live text/quiet/resume events before stop");
        tap.push_bytes(&payload[7000..]);

        // Run blocking finish_stop on a blocking thread (as audio worker does in production)
        let stop_res = tokio::task::spawn_blocking(move || tap.finish_stop())
            .await
            .unwrap();
        server.await.unwrap();

        assert_eq!(stop_res.as_deref(), Some("sess-rust-1"));
        assert!(!*saw_origin.lock().unwrap(), "Must never send Origin header");
        assert_eq!(*received_bytes.lock().unwrap(), payload);
        assert_eq!(
            *received_hints.lock().unwrap(),
            vec!["Whispering".to_string(), "DeepSeek".to_string()]
        );
        let recorded_events = events.lock().unwrap();
        assert!(recorded_events.iter().any(|ev| matches!(
            ev,
            LiveServerEvent::Text { session_id, text, pieces }
                if session_id == "sess-rust-1" && text == "实时预览文本" && *pieces == 1
        )));
        assert!(recorded_events.iter().any(|ev| matches!(
            ev,
            LiveServerEvent::Quiet { session_id, text, pieces }
                if session_id == "sess-rust-1" && text == "实时预览文本" && *pieces == 1
        )));
        assert!(recorded_events.iter().any(|ev| matches!(
            ev,
            LiveServerEvent::Resume { session_id } if session_id == "sess-rust-1"
        )));
    }

    #[tokio::test]
    async fn degrades_silently_when_port_unavailable_or_cancelled() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);

        let cfg = LiveStreamConfig {
            session_id: "sess-closed".to_string(),
            base_url: format!("http://127.0.0.1:{closed_port}"),
            model: "qwen3-asr-1.7b".to_string(),
            language: None,
            prompt: None,
            vocabulary: None,
        };
        let (mut tap, _hints_tx) = start_live_stream(cfg, Arc::new(|_| {})).unwrap();
        tap.push_bytes(&vec![0u8; LIVE_CHUNK_BYTES]);
        let res = tokio::task::spawn_blocking(move || tap.finish_stop())
            .await
            .unwrap();
        assert_eq!(res, None);

        // Verify cancel path sends cancel and does not hang
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = ws_listener.local_addr().unwrap().port();
        let saw_cancel = Arc::new(Mutex::new(false));
        let saw_cancel_srv = saw_cancel.clone();
        let srv = tokio::spawn(async move {
            let (tcp, _) = ws_listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            while let Some(Ok(msg)) = ws.next().await {
                if let Message::Text(t) = msg {
                    if t.as_str().contains(r#""cancel""#) {
                        *saw_cancel_srv.lock().unwrap() = true;
                        break;
                    }
                }
            }
        });

        let cfg2 = LiveStreamConfig {
            session_id: "sess-cancel".to_string(),
            base_url: format!("http://127.0.0.1:{ws_port}"),
            model: "qwen3-asr-1.7b".to_string(),
            language: None,
            prompt: None,
            vocabulary: None,
        };
        let (mut tap2, _h2) = start_live_stream(cfg2, Arc::new(|_| {})).unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        tap2.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(2), srv).await;
        assert!(*saw_cancel.lock().unwrap());
    }

    #[test]
    fn channel_overflow_trips_broken_latch_without_blocking() {
        let (tx, _rx) = tokio_mpsc::channel::<LiveCmd>(2);
        let mut tap = LiveAudioTap::new(tx);
        let chunk = vec![1u8; LIVE_CHUNK_BYTES];
        tap.push_bytes(&chunk);
        tap.push_bytes(&chunk);
        assert!(!tap.broken);
        // 3rd chunk overflows capacity 2 -> must trip broken immediately without blocking
        tap.push_bytes(&chunk);
        assert!(tap.broken);
        assert_eq!(tap.finish_stop(), None);
    }
}
