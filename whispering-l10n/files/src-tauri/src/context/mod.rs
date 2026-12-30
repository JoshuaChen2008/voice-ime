//! Windows context capture orchestration (Tiers 1, 3, 4).
//!
//! - `context_begin_capture`: runs Tier 1 synchronously (<1 ms), launches optional Tier 4 UIA
//!   (<=80 ms) and Tier 3 opt-in OCR (<=700 ms) concurrently on dedicated MTA workers, emits
//!   `context:ocr-ready` mid-speech when OCR finishes, and returns Tier 1 immediately.
//! - `context_finish_capture`: collects completed Tier 3/4 outputs (with `grace_ms = 0` when
//!   OCR is disabled, `<= 120 ms` when enabled) and immediately evicts the session from RAM.
//! - `context_cancel_capture`: flips cancellation flag and evicts session from RAM immediately.
//! - `context_get_capabilities`: reports local Windows 11 `Windows.Media.Ocr` availability.

pub mod foreground;
pub mod ocr;
pub mod uia;

use foreground::{capture_foreground, ForegroundSnapshot};
use ocr::{OcrCapabilities, OcrOutcome};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;
use uia::{InlineEditContext, UiaWorkerError};

const MAX_ACTIVE_CAPTURES: usize = 4;
const CAPTURE_TTL_SECS: u64 = 120;
const UIA_WALL_TIMEOUT_MS: u64 = 80;
const OCR_WALL_TIMEOUT_MS: u64 = 700;

static NEXT_CAPTURE_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginCaptureOptions {
    #[serde(default = "default_true")]
    pub capture_foreground: bool,
    #[serde(default)]
    pub ocr_enabled: bool,
    #[serde(default = "default_true")]
    pub uia_enabled: bool,
    #[serde(default)]
    pub exclude_process_names: Vec<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginCaptureResult {
    pub capture_id: String,
    pub captured_at_ms: u64,
    pub foreground: ForegroundSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextDiagnostics {
    pub tier1_ms: f64,
    pub uia_ms: Option<f64>,
    pub uia_status: &'static str,
    pub ocr_ms: Option<f64>,
    pub ocr_status: &'static str,
    pub ocr_language: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishCaptureResult {
    pub capture_id: String,
    pub captured_at_ms: u64,
    pub foreground: ForegroundSnapshot,
    pub inline_edit_context: Option<InlineEditContext>,
    pub screen_text: Option<String>,
    pub diagnostics: ContextDiagnostics,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrReadyPayload {
    pub capture_id: String,
    pub screen_text: String,
    pub language: Option<String>,
    pub elapsed_ms: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextCapabilities {
    pub ocr: OcrCapabilities,
}

#[derive(Debug, Clone)]
struct UiaCaptureState {
    context: Option<InlineEditContext>,
    status: &'static str,
    elapsed_ms: Option<f64>,
}

struct ActiveCapture {
    created_at: Instant,
    captured_at_ms: u64,
    foreground: ForegroundSnapshot,
    cancel: Arc<AtomicBool>,
    uia_rx: watch::Receiver<Option<UiaCaptureState>>,
    ocr_rx: watch::Receiver<Option<OcrOutcome>>,
}

fn registry() -> &'static Mutex<HashMap<String, ActiveCapture>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, ActiveCapture>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn prune_registry(map: &mut HashMap<String, ActiveCapture>) {
    let now = Instant::now();
    map.retain(|_, entry| {
        let keep = now.duration_since(entry.created_at) < Duration::from_secs(CAPTURE_TTL_SECS);
        if !keep {
            entry.cancel.store(true, Ordering::Release);
        }
        keep
    });
    while map.len() >= MAX_ACTIVE_CAPTURES {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, entry)| entry.created_at)
            .map(|(k, _)| k.clone())
        {
            if let Some(old) = map.remove(&oldest_key) {
                old.cancel.store(true, Ordering::Release);
            }
        } else {
            break;
        }
    }
}

fn map_uia_error(err: UiaWorkerError) -> &'static str {
    match err {
        UiaWorkerError::PasswordBlocked => "password",
        UiaWorkerError::Timeout => "timeout",
        UiaWorkerError::Busy => "busy",
        UiaWorkerError::Unsupported | UiaWorkerError::NotEditable | UiaWorkerError::Unavailable => {
            "unsupported"
        }
        UiaWorkerError::FieldTooLarge | UiaWorkerError::TokenNotFound | UiaWorkerError::ComError(_) => {
            "error"
        }
    }
}

#[tauri::command]
pub fn context_begin_capture(
    app: AppHandle,
    options: BeginCaptureOptions,
) -> Result<BeginCaptureResult, String> {
    let capture_id = format!("ctx-{}", NEXT_CAPTURE_ID.fetch_add(1, Ordering::Relaxed));
    let captured_at_ms = now_epoch_ms();

    let foreground = if options.capture_foreground {
        capture_foreground(&app, &options.exclude_process_names)
    } else {
        ForegroundSnapshot::empty(false, 0.0)
    };

    let cancel = Arc::new(AtomicBool::new(false));

    // Tier 4 UIA channel
    let (uia_tx, uia_rx) = watch::channel::<Option<UiaCaptureState>>(None);
    let skip_uia_status = if !options.uia_enabled {
        Some("disabled")
    } else if foreground.is_self_window {
        Some("self")
    } else if foreground.is_sensitive_app {
        Some("sensitive")
    } else if foreground.target_hwnd == 0 || foreground.target_pid == 0 {
        Some("unsupported")
    } else {
        None
    };

    if let Some(status) = skip_uia_status {
        let _ = uia_tx.send(Some(UiaCaptureState {
            context: None,
            status,
            elapsed_ms: None,
        }));
    } else {
        let hwnd = foreground.target_hwnd;
        let pid = foreground.target_pid;
        let eff_pid = foreground.effective_pid;
        let t0 = Instant::now();
        // Enqueue synchronously BEFORE returning to JS so Track 2's ReadInline sits strictly
        // ahead of Track 4's finalizePendingEditObservation on the FIFO MTA worker (#44 MF-4).
        match uia::enqueue_read_inline_edit_context(hwnd, pid, eff_pid) {
            Err(err) => {
                let elapsed = (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
                let _ = uia_tx.send(Some(UiaCaptureState {
                    context: None,
                    status: map_uia_error(err),
                    elapsed_ms: Some(elapsed),
                }));
            }
            Ok(reply_rx) => {
                let cancel_uia = cancel.clone();
                tauri::async_runtime::spawn(async move {
                    if cancel_uia.load(Ordering::Acquire) {
                        let _ = uia_tx.send(Some(UiaCaptureState {
                            context: None,
                            status: "disabled",
                            elapsed_ms: None,
                        }));
                        return;
                    }
                    let res = uia::await_inline_edit_context(reply_rx, UIA_WALL_TIMEOUT_MS).await;
                    let elapsed = (t0.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
                    let state = match res {
                        Ok(Some(ctx)) => UiaCaptureState {
                            context: Some(ctx),
                            status: "ok",
                            elapsed_ms: Some(elapsed),
                        },
                        Ok(None) => UiaCaptureState {
                            context: None,
                            status: "ok",
                            elapsed_ms: Some(elapsed),
                        },
                        Err(err) => UiaCaptureState {
                            context: None,
                            status: map_uia_error(err),
                            elapsed_ms: Some(elapsed),
                        },
                    };
                    let _ = uia_tx.send(Some(state));
                });
            }
        }
    }

    // Tier 3 OCR channel (strictly opt-in)
    let (ocr_tx, ocr_rx) = watch::channel::<Option<OcrOutcome>>(None);
    let skip_ocr_status = if !options.ocr_enabled {
        Some("disabled")
    } else if foreground.is_self_window {
        Some("self")
    } else if foreground.is_sensitive_app {
        Some("sensitive")
    } else if foreground.target_hwnd == 0 {
        Some("error")
    } else {
        None
    };

    if let Some(status) = skip_ocr_status {
        let _ = ocr_tx.send(Some(OcrOutcome {
            text: None,
            status,
            language: None,
            elapsed_ms: 0.0,
        }));
    } else {
        let hwnd = foreground.target_hwnd;
        let cancel_ocr = cancel.clone();
        let app_clone = app.clone();
        let cid_clone = capture_id.clone();
        tauri::async_runtime::spawn(async move {
            let outcome =
                ocr::capture_and_recognize(hwnd, cancel_ocr.clone(), OCR_WALL_TIMEOUT_MS).await;
            if !cancel_ocr.load(Ordering::Acquire) {
                if let Some(ref screen_text) = outcome.text {
                    if !screen_text.is_empty() {
                        let _ = app_clone.emit_to(
                            "main",
                            "context:ocr-ready",
                            OcrReadyPayload {
                                capture_id: cid_clone,
                                screen_text: screen_text.clone(),
                                language: outcome.language.clone(),
                                elapsed_ms: outcome.elapsed_ms,
                            },
                        );
                    }
                }
            }
            let _ = ocr_tx.send(Some(outcome));
        });
    }

    if let Ok(mut map) = registry().lock() {
        prune_registry(&mut map);
        map.insert(
            capture_id.clone(),
            ActiveCapture {
                created_at: Instant::now(),
                captured_at_ms,
                foreground: foreground.clone(),
                cancel,
                uia_rx,
                ocr_rx,
            },
        );
    }

    Ok(BeginCaptureResult {
        capture_id,
        captured_at_ms,
        foreground,
    })
}

async fn await_watch_with_deadline<T: Clone>(
    rx: &mut watch::Receiver<Option<T>>,
    deadline: Instant,
) -> Option<T> {
    if let Some(val) = rx.borrow().clone() {
        return Some(val);
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return rx.borrow().clone();
    }
    let _ = tokio::time::timeout(remaining, async {
        loop {
            if rx.borrow().is_some() {
                break;
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    })
    .await;
    rx.borrow().clone()
}

#[tauri::command]
pub fn context_peek_capture(capture_id: String) -> Result<Option<FinishCaptureResult>, String> {
    let snapshot = {
        let map = registry().lock().map_err(|e| e.to_string())?;
        let Some(entry) = map.get(&capture_id) else {
            return Ok(None);
        };
        let captured_at_ms = entry.captured_at_ms;
        let foreground = entry.foreground.clone();
        let uia_state = entry.uia_rx.borrow().clone();
        let ocr_state = entry.ocr_rx.borrow().clone();
        (captured_at_ms, foreground, uia_state, ocr_state)
    };
    let (captured_at_ms, foreground, uia_state, ocr_state) = snapshot;

    // Non-destructive peek maps still-in-flight `None` channels to `"timeout"` to stay within
    // the frozen frontend `ContextDiagnostics` union without blocking the recording thread.
    let (inline_edit_context, uia_status, uia_ms) = match uia_state {
        Some(s) => (s.context, s.status, s.elapsed_ms),
        None => (None, "timeout", None),
    };

    let (screen_text, ocr_status, ocr_ms, ocr_language) = match ocr_state {
        Some(o) => {
            let ms = if o.status == "disabled" || o.status == "self" || o.status == "sensitive" {
                None
            } else {
                Some(o.elapsed_ms)
            };
            (o.text, o.status, ms, o.language)
        }
        None => (None, "timeout", None, None),
    };

    Ok(Some(FinishCaptureResult {
        capture_id,
        captured_at_ms,
        diagnostics: ContextDiagnostics {
            tier1_ms: foreground.tier1_ms,
            uia_ms,
            uia_status,
            ocr_ms,
            ocr_status,
            ocr_language,
        },
        foreground,
        inline_edit_context,
        screen_text,
    }))
}

#[tauri::command]
pub async fn context_finish_capture(
    capture_id: String,
    grace_ms: u64,
) -> Result<Option<FinishCaptureResult>, String> {
    let entry = registry()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&capture_id));
    let Some(mut entry) = entry else {
        return Ok(None);
    };

    let deadline = Instant::now() + Duration::from_millis(grace_ms.min(500));
    let uia_state = await_watch_with_deadline(&mut entry.uia_rx, deadline).await;
    let ocr_state = await_watch_with_deadline(&mut entry.ocr_rx, deadline).await;

    // Abort any still-pending OCR/UIA work immediately once grace expires.
    entry.cancel.store(true, Ordering::Release);

    let (inline_edit_context, uia_status, uia_ms) = match uia_state {
        Some(s) => (s.context, s.status, s.elapsed_ms),
        None => (None, "timeout", None),
    };

    let (screen_text, ocr_status, ocr_ms, ocr_language) = match ocr_state {
        Some(o) => {
            let ms = if o.status == "disabled" || o.status == "self" || o.status == "sensitive" {
                None
            } else {
                Some(o.elapsed_ms)
            };
            (o.text, o.status, ms, o.language)
        }
        None => (None, "timeout", None, None),
    };

    Ok(Some(FinishCaptureResult {
        capture_id,
        captured_at_ms: entry.captured_at_ms,
        diagnostics: ContextDiagnostics {
            tier1_ms: entry.foreground.tier1_ms,
            uia_ms,
            uia_status,
            ocr_ms,
            ocr_status,
            ocr_language,
        },
        foreground: entry.foreground,
        inline_edit_context,
        screen_text,
    }))
}

#[tauri::command]
pub fn context_cancel_capture(capture_id: String) -> Result<(), String> {
    if let Ok(mut map) = registry().lock() {
        if let Some(entry) = map.remove(&capture_id) {
            entry.cancel.store(true, Ordering::Release);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn context_get_capabilities() -> Result<ContextCapabilities, String> {
    Ok(ContextCapabilities {
        ocr: ocr::get_capabilities().await,
    })
}

/// Cleanly shuts down background MTA OCR and UIA worker threads on app exit.
pub fn shutdown() {
    if let Ok(mut map) = registry().lock() {
        for (_, entry) in map.drain() {
            entry.cancel.store(true, Ordering::Release);
        }
    }
    ocr::shutdown();
    uia::shutdown();
}
