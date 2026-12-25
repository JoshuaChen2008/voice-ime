//! Verified clipboard paste coordinator, Tauri commands (`paste_text`, backwards-compatible
//! `write_text`, `simulate_enter_keystroke`), and clean shutdown hook.

pub mod win32_clipboard;
pub mod win32_input;

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;

#[cfg(windows)]
use tauri::Emitter;

#[cfg(not(windows))]
use enigo::{Direction, Enigo, Key, Keyboard, Settings};
#[cfg(not(windows))]
use tauri_plugin_clipboard_manager::ClipboardExt;

const MIN_RESTORE_DELAY_MS: u64 = 200;
const DEFAULT_RESTORE_DELAY_MS: u64 = 250;
const MAX_RESTORE_DELAY_MS: u64 = 3000;

#[cfg(windows)]
const FOCUS_RESTORE_SETTLE_MS: u64 = 35;
#[cfg(windows)]
const PRE_PASTE_SETTLE_MS: u64 = 20;
#[cfg(windows)]
const POST_RENDER_SETTLE_MS: u64 = 30;
#[cfg(windows)]
const EARLY_READ_SETTLE_MS: u64 = 80;
#[cfg(windows)]
const EARLY_READ_MIN_RESTORE_MS: u64 = 350;
#[cfg(windows)]
const VERIFY_DISABLED_SETTLE_MS: u64 = 100;
const VERDICT_MIN_WAIT_MS: u64 = 800;
const RESPONSIVE_SPAN_MS: u64 = 400;
const VERDICT_MAX_WAIT_MS: u64 = 3000;
const UIPI_FAST_FAIL_MS: u64 = 300;
#[cfg(windows)]
const PROBE_INTERVAL_MS: u64 = 100;
#[cfg(windows)]
const PROBE_TIMEOUT_MS: u32 = 100;
#[cfg(windows)]
const LATE_READ_WINDOW_MS: u64 = 3000;

fn default_true() -> bool {
    true
}

fn default_restore_delay_ms() -> u64 {
    DEFAULT_RESTORE_DELAY_MS
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteRequest {
    pub text: String,
    #[serde(default = "default_true")]
    pub restore_clipboard: bool,
    #[serde(default = "default_restore_delay_ms")]
    pub restore_delay_ms: u64,
    #[serde(default = "default_true")]
    pub verify_delivery: bool,
}

impl PasteRequest {
    pub fn clamped_restore_delay_ms(&self) -> u64 {
        self.restore_delay_ms
            .clamp(MIN_RESTORE_DELAY_MS, MAX_RESTORE_DELAY_MS)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PasteStatus {
    Pasted,
    PastedUnverified,
    KeptOnClipboard,
    NotPosted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PasteReason {
    RenderFormat,
    LateRead,
    EarlyReadByMonitor,
    VerificationDisabled,
    PlatformUnverified,
    NotRead,
    AppNotResponding,
    UipiBlocked,
    NoForegroundWindow,
    SendInputFailed,
    ClipboardPreempted,
    ClipboardError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteOutcome {
    pub session_id: String,
    pub status: PasteStatus,
    pub reason: PasteReason,
    pub target_hwnd: Option<u64>,
    pub target_pid: Option<u32>,
    pub target_process_name: Option<String>,
    pub verdict_ms: u64,
    pub late_read_watching: bool,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteLateReadPayload {
    pub session_id: String,
    pub target_hwnd: Option<u64>,
    pub target_pid: Option<u32>,
    pub target_process_name: Option<String>,
    pub elapsed_ms: u64,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerdictDecision {
    Pending,
    Resolved(PasteStatus, PasteReason),
}

/// Pure verdict evaluator shared by the async wait loop and unit tests.
pub fn evaluate_verdict_step(
    read_before_command: bool,
    read_after_command: bool,
    destroyed_clipboard: bool,
    render_failed: bool,
    uipi_probe: win32_input::UipiProbe,
    last_responsiveness: Option<win32_input::ResponsivenessProbe>,
    elapsed_ms: u64,
    responsive_for_ms: Option<u64>,
) -> VerdictDecision {
    if read_after_command {
        return VerdictDecision::Resolved(PasteStatus::Pasted, PasteReason::RenderFormat);
    }
    if read_before_command {
        return VerdictDecision::Resolved(
            PasteStatus::PastedUnverified,
            PasteReason::EarlyReadByMonitor,
        );
    }
    if destroyed_clipboard {
        return VerdictDecision::Resolved(
            PasteStatus::KeptOnClipboard,
            PasteReason::ClipboardPreempted,
        );
    }
    if render_failed {
        return VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::ClipboardError);
    }
    if matches!(
        last_responsiveness,
        Some(win32_input::ResponsivenessProbe::AccessDeniedUipi)
    ) {
        return VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::UipiBlocked);
    }
    if uipi_probe == win32_input::UipiProbe::SuspectedElevated && elapsed_ms >= UIPI_FAST_FAIL_MS {
        return VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::UipiBlocked);
    }
    if elapsed_ms >= VERDICT_MIN_WAIT_MS
        && responsive_for_ms.is_some_and(|span| span >= RESPONSIVE_SPAN_MS)
    {
        return VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::NotRead);
    }
    if elapsed_ms >= VERDICT_MAX_WAIT_MS {
        return VerdictDecision::Resolved(
            PasteStatus::KeptOnClipboard,
            PasteReason::AppNotResponding,
        );
    }
    VerdictDecision::Pending
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct PasteCoordinator {
    request_counter: Arc<AtomicU64>,
    wake_bg: Arc<tokio::sync::Notify>,
    queue_lock: tokio::sync::Mutex<()>,
    pending_bg_task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    #[cfg(windows)]
    owner: OnceLock<Arc<win32_clipboard::ClipboardOwnerClient>>,
}

static COORDINATOR: OnceLock<PasteCoordinator> = OnceLock::new();

fn coordinator() -> &'static PasteCoordinator {
    COORDINATOR.get_or_init(|| PasteCoordinator {
        request_counter: Arc::new(AtomicU64::new(0)),
        wake_bg: Arc::new(tokio::sync::Notify::new()),
        queue_lock: tokio::sync::Mutex::new(()),
        pending_bg_task: tokio::sync::Mutex::new(None),
        #[cfg(windows)]
        owner: OnceLock::new(),
    })
}

#[cfg(windows)]
fn get_or_start_owner() -> Result<Arc<win32_clipboard::ClipboardOwnerClient>, String> {
    let coord = coordinator();
    if let Some(existing) = coord.owner.get() {
        return Ok(Arc::clone(existing));
    }
    let started = Arc::new(win32_clipboard::ClipboardOwnerClient::start()?);
    let _ = coord.owner.set(Arc::clone(&started));
    Ok(Arc::clone(coord.owner.get().unwrap()))
}

pub fn shutdown() {
    let Some(coord) = COORDINATOR.get() else {
        return;
    };
    coord.request_counter.fetch_add(1, Ordering::SeqCst);
    coord.wake_bg.notify_waiters();
    #[cfg(windows)]
    if let Some(owner) = coord.owner.get() {
        owner.shutdown();
    }
}

#[cfg(windows)]
async fn wait_restore_delay(
    delay_ms: u64,
    session_seq: u64,
    request_counter: &AtomicU64,
    wake_bg: &tokio::sync::Notify,
) {
    let started = tokio::time::Instant::now();
    let target = Duration::from_millis(delay_ms.clamp(MIN_RESTORE_DELAY_MS, MAX_RESTORE_DELAY_MS));
    let min_target = Duration::from_millis(MIN_RESTORE_DELAY_MS);

    loop {
        let elapsed = started.elapsed();
        if elapsed >= target {
            return;
        }
        let newer_waiting = request_counter.load(Ordering::Acquire) != session_seq;
        if newer_waiting && elapsed >= min_target {
            return;
        }
        let wait_until = if newer_waiting {
            min_target.saturating_sub(elapsed)
        } else {
            target.saturating_sub(elapsed)
        };
        tokio::select! {
            _ = wake_bg.notified() => {}
            _ = tokio::time::sleep(wait_until) => {}
        }
    }
}

#[cfg(windows)]
async fn paste_text_windows(
    app: AppHandle,
    request: PasteRequest,
) -> Result<PasteOutcome, String> {
    use win32_clipboard::{encode_utf16_nul, PHASE_FINALIZED, PHASE_PASTE_POSTED};
    use win32_input::{
        capture_foreground_target, probe_target_uipi, probe_window_responsive,
        send_ctrl_v_blocking, ResponsivenessProbe, UipiProbe,
    };

    let coord = coordinator();
    let session_num = coord.request_counter.fetch_add(1, Ordering::SeqCst) + 1;
    let session_id = format!("paste-{session_num}");
    coord.wake_bg.notify_waiters();

    // Serialize active paste sessions FIFO and finish any prior restore/late-read first.
    let _queue_guard = coord.queue_lock.lock().await;
    if let Some(prev_task) = coord.pending_bg_task.lock().await.take() {
        let _ = prev_task.await;
    }

    if request.text.is_empty() {
        return Ok(PasteOutcome {
            session_id,
            status: PasteStatus::Pasted,
            reason: PasteReason::RenderFormat,
            target_hwnd: None,
            target_pid: None,
            target_process_name: None,
            verdict_ms: 0,
            late_read_watching: false,
            timestamp_ms: now_unix_ms(),
        });
    }

    let owner = get_or_start_owner()?;
    let utf16 = encode_utf16_nul(&request.text);
    let restore_delay_ms = request.clamped_restore_delay_ms();

    // Restore previous external window focus if the user clicked the floating pill's stop button.
    if crate::overlay::restore_external_focus_if_owned(&app) {
        tokio::time::sleep(Duration::from_millis(FOCUS_RESTORE_SETTLE_MS)).await;
    }

    // Query actual foreground window AFTER potential focus restoration.
    let target = tokio::task::spawn_blocking(capture_foreground_target)
        .await
        .map_err(|e| format!("capture_foreground_target join failed: {e}"))?;

    let Some(target) = target else {
        let _ = owner
            .materialize_normal(session_num, utf16, false)
            .await
            .map_err(|e| format!("Clipboard fallback failed: {e}"))?;
        return Ok(PasteOutcome {
            session_id,
            status: PasteStatus::KeptOnClipboard,
            reason: PasteReason::NoForegroundWindow,
            target_hwnd: None,
            target_pid: None,
            target_process_name: None,
            verdict_ms: 0,
            late_read_watching: false,
            timestamp_ms: now_unix_ms(),
        });
    };

    let target_hwnd_u64 = Some(target.hwnd as u64);
    let target_pid_opt = if target.pid != 0 {
        Some(target.pid)
    } else {
        None
    };

    let target_pid = target.pid;
    let uipi_probe = tokio::task::spawn_blocking(move || probe_target_uipi(target_pid))
        .await
        .map_err(|e| format!("probe_target_uipi join failed: {e}"))?;

    if uipi_probe == UipiProbe::ConfirmedBlocked {
        let _ = owner
            .materialize_normal(session_num, utf16, false)
            .await
            .map_err(|e| format!("Clipboard fallback failed: {e}"))?;
        return Ok(PasteOutcome {
            session_id,
            status: PasteStatus::KeptOnClipboard,
            reason: PasteReason::UipiBlocked,
            target_hwnd: target_hwnd_u64,
            target_pid: target_pid_opt,
            target_process_name: target.process_name,
            verdict_ms: 0,
            late_read_watching: false,
            timestamp_ms: now_unix_ms(),
        });
    }

    // Snapshot original clipboard (if restoring) and arm delayed (or eager) CF_UNICODETEXT.
    let armed = owner
        .snapshot_and_arm(
            session_num,
            utf16.clone(),
            request.restore_clipboard,
            request.verify_delivery,
        )
        .await?;

    tokio::time::sleep(Duration::from_millis(PRE_PASTE_SETTLE_MS)).await;

    // Transition to PastePosted right before SendInput(Ctrl+V).
    armed
        .signals
        .phase
        .store(PHASE_PASTE_POSTED, Ordering::Release);

    let send_res = tokio::task::spawn_blocking(send_ctrl_v_blocking)
        .await
        .map_err(|e| format!("send_ctrl_v join failed: {e}"))?;

    if let Err(err_msg) = send_res {
        log::warn!("[paste] SendInput Ctrl+V failed ({session_id}): {err_msg}");
        armed.signals.phase.store(PHASE_FINALIZED, Ordering::Release);
        let _ = owner.materialize_normal(session_num, utf16, true).await;
        return Ok(PasteOutcome {
            session_id,
            status: PasteStatus::NotPosted,
            reason: PasteReason::SendInputFailed,
            target_hwnd: target_hwnd_u64,
            target_pid: target_pid_opt,
            target_process_name: target.process_name,
            verdict_ms: 0,
            late_read_watching: false,
            timestamp_ms: now_unix_ms(),
        });
    }

    // Escape hatch: verification disabled -> eager clipboard + standard settle + restore.
    if !request.verify_delivery {
        tokio::time::sleep(Duration::from_millis(VERIFY_DISABLED_SETTLE_MS)).await;
        if request.restore_clipboard {
            owner.stage_pending_restore(session_num, armed.snapshot.clone());
            let owner_bg = Arc::clone(&owner);
            let snapshot_bg = armed.snapshot;
            let req_counter = Arc::clone(&coord.request_counter);
            let wake_bg = Arc::clone(&coord.wake_bg);
            let handle = tokio::spawn(async move {
                wait_restore_delay(restore_delay_ms, session_num, &req_counter, &wake_bg).await;
                let _ = owner_bg.restore_snapshot(session_num, snapshot_bg).await;
            });
            *coord.pending_bg_task.lock().await = Some(handle);
        }
        return Ok(PasteOutcome {
            session_id,
            status: PasteStatus::PastedUnverified,
            reason: PasteReason::VerificationDisabled,
            target_hwnd: target_hwnd_u64,
            target_pid: target_pid_opt,
            target_process_name: target.process_name,
            verdict_ms: VERIFY_DISABLED_SETTLE_MS,
            late_read_watching: false,
            timestamp_ms: now_unix_ms(),
        });
    }

    // Wait for Delayed Rendering verdict.
    let verdict_start = tokio::time::Instant::now();
    let mut responsive_since: Option<tokio::time::Instant> = None;
    let mut next_probe_at = verdict_start;
    let mut last_responsiveness: Option<ResponsivenessProbe> = None;

    let (status, reason) = loop {
        let now = tokio::time::Instant::now();
        let elapsed_ms = now.duration_since(verdict_start).as_millis() as u64;
        let responsive_for_ms = responsive_since.map(|s| now.duration_since(s).as_millis() as u64);

        if let VerdictDecision::Resolved(st, rsn) = evaluate_verdict_step(
            armed.signals.read_before_command.load(Ordering::Acquire),
            armed.signals.read_after_command.load(Ordering::Acquire),
            armed.signals.destroyed_clipboard.load(Ordering::Acquire),
            armed.signals.render_failed.load(Ordering::Acquire),
            uipi_probe,
            last_responsiveness,
            elapsed_ms,
            responsive_for_ms,
        ) {
            break (st, rsn);
        }

        if now >= next_probe_at {
            let probe_start = tokio::time::Instant::now();
            let fg_hwnd = target.hwnd;
            let probe = tokio::task::spawn_blocking(move || {
                probe_window_responsive(fg_hwnd, PROBE_TIMEOUT_MS)
            })
            .await
            .unwrap_or(ResponsivenessProbe::HungOrTimeout);

            last_responsiveness = Some(probe);
            match probe {
                ResponsivenessProbe::Responsive => {
                    responsive_since = responsive_since.or(Some(probe_start));
                }
                ResponsivenessProbe::HungOrTimeout => {
                    responsive_since = None;
                }
                ResponsivenessProbe::AccessDeniedUipi => {
                    // Immediate short-circuit on next loop iteration.
                    continue;
                }
            }
            next_probe_at = probe_start + Duration::from_millis(PROBE_INTERVAL_MS);
            continue;
        }

        let sleep_dur = next_probe_at
            .saturating_duration_since(now)
            .min(Duration::from_millis(20));
        tokio::select! {
            _ = armed.signals.wake.notified() => {}
            _ = tokio::time::sleep(sleep_dur) => {}
        }
    };

    let verdict_ms = verdict_start.elapsed().as_millis() as u64;
    let reader_pid = armed.signals.reader_pid.load(Ordering::Relaxed);
    log::info!(
        "[paste] id={session_id} app={:?} pid={:?} status={status:?} reason={reason:?} verdict_ms={verdict_ms} reader_pid={reader_pid}",
        target.process_name,
        target_pid_opt
    );

    let mut late_read_watching = false;

    match status {
        PasteStatus::Pasted => {
            // Brief settle so target app finishes inserting HGLOBAL bytes before optional Enter.
            tokio::time::sleep(Duration::from_millis(POST_RENDER_SETTLE_MS)).await;
            if request.restore_clipboard {
                owner.stage_pending_restore(session_num, armed.snapshot.clone());
                let owner_bg = Arc::clone(&owner);
                let snapshot_bg = armed.snapshot;
                let req_counter = Arc::clone(&coord.request_counter);
                let wake_bg = Arc::clone(&coord.wake_bg);
                let handle = tokio::spawn(async move {
                    wait_restore_delay(restore_delay_ms, session_num, &req_counter, &wake_bg).await;
                    let _ = owner_bg.restore_snapshot(session_num, snapshot_bg).await;
                });
                *coord.pending_bg_task.lock().await = Some(handle);
            }
        }
        PasteStatus::PastedUnverified => {
            tokio::time::sleep(Duration::from_millis(EARLY_READ_SETTLE_MS)).await;
            if request.restore_clipboard {
                let safe_delay = restore_delay_ms.max(EARLY_READ_MIN_RESTORE_MS);
                owner.stage_pending_restore(session_num, armed.snapshot.clone());
                let owner_bg = Arc::clone(&owner);
                let snapshot_bg = armed.snapshot;
                let req_counter = Arc::clone(&coord.request_counter);
                let wake_bg = Arc::clone(&coord.wake_bg);
                let handle = tokio::spawn(async move {
                    wait_restore_delay(safe_delay, session_num, &req_counter, &wake_bg).await;
                    let _ = owner_bg.restore_snapshot(session_num, snapshot_bg).await;
                });
                *coord.pending_bg_task.lock().await = Some(handle);
            }
        }
        PasteStatus::KeptOnClipboard => match reason {
            PasteReason::ClipboardPreempted => {
                // External app already took clipboard ownership: do NOT touch clipboard.
            }
            PasteReason::NotRead | PasteReason::AppNotResponding => {
                // Keep delayed-render clipboard live for 3s to recover slow apps.
                late_read_watching = true;
                let owner_bg = Arc::clone(&owner);
                let signals_bg = Arc::clone(&armed.signals);
                let snapshot_bg = armed.snapshot;
                let utf16_bg = utf16;
                let restore_bg = request.restore_clipboard;
                let req_counter = Arc::clone(&coord.request_counter);
                let wake_bg = Arc::clone(&coord.wake_bg);
                let app_bg = app.clone();
                let session_id_bg = session_id.clone();
                let target_proc_bg = target.process_name.clone();

                let handle = tokio::spawn(async move {
                    let watch_start = tokio::time::Instant::now();
                    let deadline = watch_start + Duration::from_millis(LATE_READ_WINDOW_MS);

                    loop {
                        if signals_bg.destroyed_clipboard.load(Ordering::Acquire) {
                            return;
                        }
                        if signals_bg.read_after_command.load(Ordering::Acquire) {
                            let elapsed_ms = verdict_ms + watch_start.elapsed().as_millis() as u64;
                            let _ = app_bg.emit_to(
                                "main",
                                "paste:late-read",
                                PasteLateReadPayload {
                                    session_id: session_id_bg,
                                    target_hwnd: target_hwnd_u64,
                                    target_pid: target_pid_opt,
                                    target_process_name: target_proc_bg,
                                    elapsed_ms,
                                    timestamp_ms: now_unix_ms(),
                                },
                            );
                            if restore_bg {
                                owner_bg.stage_pending_restore(session_num, snapshot_bg.clone());
                                wait_restore_delay(
                                    restore_delay_ms,
                                    session_num,
                                    &req_counter,
                                    &wake_bg,
                                )
                                .await;
                                let _ = owner_bg.restore_snapshot(session_num, snapshot_bg).await;
                            }
                            return;
                        }
                        let now = tokio::time::Instant::now();
                        if req_counter.load(Ordering::Acquire) != session_num || now >= deadline {
                            break;
                        }
                        let rem = deadline
                            .saturating_duration_since(now)
                            .min(Duration::from_millis(50));
                        tokio::select! {
                            _ = signals_bg.wake.notified() => {}
                            _ = wake_bg.notified() => {}
                            _ = tokio::time::sleep(rem) => {}
                        }
                    }

                    // Late-read window ended without read: materialize as normal clipboard copy
                    // (only if clipboard is still owned by this session).
                    signals_bg.phase.store(PHASE_FINALIZED, Ordering::Release);
                    let _ = owner_bg
                        .materialize_normal(session_num, utf16_bg, true)
                        .await;
                });
                *coord.pending_bg_task.lock().await = Some(handle);
            }
            _ => {
                // UIPI / ClipboardError / etc.: materialize immediately so user can Ctrl+V manually.
                armed.signals.phase.store(PHASE_FINALIZED, Ordering::Release);
                let _ = owner.materialize_normal(session_num, utf16, true).await;
            }
        },
        PasteStatus::NotPosted => {
            armed.signals.phase.store(PHASE_FINALIZED, Ordering::Release);
            let _ = owner.materialize_normal(session_num, utf16, true).await;
        }
    }

    Ok(PasteOutcome {
        session_id,
        status,
        reason,
        target_hwnd: target_hwnd_u64,
        target_pid: target_pid_opt,
        target_process_name: target.process_name,
        verdict_ms,
        late_read_watching,
        timestamp_ms: now_unix_ms(),
    })
}

#[cfg(not(windows))]
async fn paste_text_non_windows(
    app: AppHandle,
    request: PasteRequest,
) -> Result<PasteOutcome, String> {
    let coord = coordinator();
    let session_num = coord.request_counter.fetch_add(1, Ordering::SeqCst) + 1;
    let session_id = format!("paste-{session_num}");
    let _queue_guard = coord.queue_lock.lock().await;

    let original_clipboard = if request.restore_clipboard {
        app.clipboard().read_text().ok()
    } else {
        None
    };

    app.clipboard()
        .write_text(&request.text)
        .map_err(|e| format!("Failed to write to clipboard: {e}"))?;

    tokio::time::sleep(Duration::from_millis(50)).await;

    let mut enigo = Enigo::new(&Settings::default()).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let (modifier, v_key) = (Key::Meta, Key::Other(9));
    #[cfg(not(target_os = "macos"))]
    let (modifier, v_key) = (Key::Control, Key::Unicode('v'));

    enigo
        .key(modifier, Direction::Press)
        .map_err(|e| format!("Failed to press modifier key: {e}"))?;
    enigo
        .key(v_key, Direction::Press)
        .map_err(|e| format!("Failed to press V key: {e}"))?;
    enigo
        .key(v_key, Direction::Release)
        .map_err(|e| format!("Failed to release V key: {e}"))?;
    enigo
        .key(modifier, Direction::Release)
        .map_err(|e| format!("Failed to release modifier key: {e}"))?;

    let delay = request.clamped_restore_delay_ms();
    tokio::time::sleep(Duration::from_millis(delay)).await;

    if let Some(content) = original_clipboard {
        let _ = app.clipboard().write_text(&content);
    }

    Ok(PasteOutcome {
        session_id,
        status: PasteStatus::PastedUnverified,
        reason: PasteReason::PlatformUnverified,
        target_hwnd: None,
        target_pid: None,
        target_process_name: None,
        verdict_ms: 0,
        late_read_watching: false,
        timestamp_ms: now_unix_ms(),
    })
}

/// Verified clipboard paste command with lossless multi-format snapshot & restoration.
#[tauri::command]
pub async fn paste_text(app: AppHandle, request: PasteRequest) -> Result<PasteOutcome, String> {
    #[cfg(windows)]
    {
        paste_text_windows(app, request).await
    }
    #[cfg(not(windows))]
    {
        paste_text_non_windows(app, request).await
    }
}

/// Backwards-compatible wrapper around `paste_text` using default settings.
#[tauri::command]
pub async fn write_text(app: AppHandle, text: String) -> Result<(), String> {
    let outcome = paste_text(
        app,
        PasteRequest {
            text,
            restore_clipboard: true,
            restore_delay_ms: DEFAULT_RESTORE_DELAY_MS,
            verify_delivery: true,
        },
    )
    .await?;
    if outcome.reason == PasteReason::ClipboardError {
        return Err("Failed to render clipboard text".to_string());
    }
    Ok(())
}

/// Simulates pressing the Enter/Return key after a verified paste.
#[tauri::command]
pub async fn simulate_enter_keystroke() -> Result<(), String> {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(win32_input::send_enter_blocking)
            .await
            .map_err(|e| format!("simulate_enter_keystroke join failed: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let mut enigo = Enigo::new(&Settings::default()).map_err(|e| e.to_string())?;
        enigo
            .key(Key::Return, Direction::Click)
            .map_err(|e| format!("Failed to simulate Enter key: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use win32_input::{ResponsivenessProbe, UipiProbe};

    #[test]
    fn verdict_decision_logic_covers_all_states() {
        // Immediate read after Ctrl+V
        assert_eq!(
            evaluate_verdict_step(
                false,
                true,
                false,
                false,
                UipiProbe::Allowed,
                None,
                25,
                None
            ),
            VerdictDecision::Resolved(PasteStatus::Pasted, PasteReason::RenderFormat)
        );

        // Clipboard manager read before Ctrl+V -> PastedUnverified (no false failure)
        assert_eq!(
            evaluate_verdict_step(
                true,
                false,
                false,
                false,
                UipiProbe::Allowed,
                None,
                0,
                None
            ),
            VerdictDecision::Resolved(
                PasteStatus::PastedUnverified,
                PasteReason::EarlyReadByMonitor
            )
        );

        // External app preempted clipboard
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                true,
                false,
                UipiProbe::Allowed,
                None,
                50,
                None
            ),
            VerdictDecision::Resolved(
                PasteStatus::KeptOnClipboard,
                PasteReason::ClipboardPreempted
            )
        );

        // SendMessageTimeoutW returned ERROR_ACCESS_DENIED -> immediate UipiBlocked
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::Allowed,
                Some(ResponsivenessProbe::AccessDeniedUipi),
                10,
                None
            ),
            VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::UipiBlocked)
        );

        // SuspectedElevated fast-fails at 300ms
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::SuspectedElevated,
                None,
                299,
                None
            ),
            VerdictDecision::Pending
        );
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::SuspectedElevated,
                None,
                300,
                None
            ),
            VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::UipiBlocked)
        );

        // Responsive app that didn't consume Ctrl+V resolves NotRead at >=800ms & >=400ms responsive
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::Allowed,
                Some(ResponsivenessProbe::Responsive),
                799,
                Some(500)
            ),
            VerdictDecision::Pending
        );
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::Allowed,
                Some(ResponsivenessProbe::Responsive),
                800,
                Some(400)
            ),
            VerdictDecision::Resolved(PasteStatus::KeptOnClipboard, PasteReason::NotRead)
        );

        // Hung app waits up to 3000ms then resolves AppNotResponding
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::Allowed,
                Some(ResponsivenessProbe::HungOrTimeout),
                2999,
                None
            ),
            VerdictDecision::Pending
        );
        assert_eq!(
            evaluate_verdict_step(
                false,
                false,
                false,
                false,
                UipiProbe::Allowed,
                Some(ResponsivenessProbe::HungOrTimeout),
                3000,
                None
            ),
            VerdictDecision::Resolved(
                PasteStatus::KeptOnClipboard,
                PasteReason::AppNotResponding
            )
        );
    }

    #[test]
    fn restore_delay_is_clamped() {
        let low = PasteRequest {
            text: "a".into(),
            restore_clipboard: true,
            restore_delay_ms: 10,
            verify_delivery: true,
        };
        let high = PasteRequest {
            text: "a".into(),
            restore_clipboard: true,
            restore_delay_ms: 99_999,
            verify_delivery: true,
        };
        assert_eq!(low.clamped_restore_delay_ms(), MIN_RESTORE_DELAY_MS);
        assert_eq!(high.clamped_restore_delay_ms(), MAX_RESTORE_DELAY_MS);
    }
}
