//! Shared MTA UIA worker contract (`CUIAutomation8`).
//!
//! Track 2 (`context-polish`) owns this single dedicated MTA COM thread (`"context-uia-worker"`)
//! implementing all 4 canonical functions:
//! 1. `read_inline_edit_context` (Track 2 pre-recording caret/selection context)
//! 2. `anchor_observed_element` (Track 4 post-paste element anchor + bounded snapshot)
//! 3. `read_observed_element` (Track 4 poll & focus-leave grace read via cached token)
//! 4. `release_observed_element` (Track 4 cached COM element cleanup)
//!
//! Guarantees:
//! - Dedicated MTA apartment (`COINIT_MULTITHREADED`), never touching the Tauri STA UI thread.
//! - Per-call `IUIAutomation2::SetTransactionTimeout(rpc_timeout_ms)`.
//! - Unconditional `CurrentIsPassword()` blocking on every read.
//! - UWP + WebView2/Electron `ControlViewWalker` (`<= 8` hops) ancestor HWND verification.
//! - Bounded FIFO MTA channel + wall-clock timeout guarantees zero recording-start stalls.

use serde::{Deserialize, Serialize};
use thiserror::Error;

const INLINE_WINDOW_CHARS: i32 = 300;
const TRACK2_RPC_TIMEOUT_MS: u32 = 50;
const MAX_CACHED_TOKENS: usize = 4;
const MAX_WEBVIEW_WALK_HOPS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct UiaElementToken(pub u64);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineEditContext {
    pub before: String,
    pub selected: String,
    pub after: String,
    pub is_inline_edit: bool,
    /// `"uia_text_pattern2"` | `"uia_text_pattern"`
    pub source: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedTextSnapshot {
    pub process_id: u32,
    /// Bounded `<= max_chars` (up to `16_384` UTF-16 code units).
    pub text: String,
    pub caret_utf16_offset: Option<usize>,
    /// `"text_pattern"` | `"value_pattern"`
    pub source: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchoredElementSnapshot {
    pub token: UiaElementToken,
    pub snapshot: ObservedTextSnapshot,
}

/// Alias kept for convenience alongside Track 2's canonical `AnchoredElementSnapshot`.
pub type AnchoredElement = AnchoredElementSnapshot;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum UiaWorkerError {
    #[error("uia disabled or unavailable on this platform")]
    Unavailable,
    #[error("uia worker is busy")]
    Busy,
    #[error("uia operation timed out")]
    Timeout,
    #[error("target element is a password field")]
    PasswordBlocked,
    #[error("target element is disabled or read-only")]
    NotEditable,
    #[error("target element does not support required UIA pattern")]
    Unsupported,
    #[error("target field exceeds maximum observable size")]
    FieldTooLarge,
    #[error("uia token not found or already released")]
    TokenNotFound,
    #[error("uia COM error: {0}")]
    ComError(String),
}

/// Alias kept for convenience alongside Track 2's canonical `UiaWorkerError`.
pub type UiaError = UiaWorkerError;

/// Strips zero-width editor filler characters (`\u{200B}`, `\u{2060}`, `\u{FEFF}`, `\u{FFFC}`),
/// matching Track 1 `output-guard.ts::stripInvisibleChars`.
pub fn strip_invisible_chars(text: &str) -> String {
    text.chars()
        .filter(|&c| !matches!(c, '\u{200B}' | '\u{2060}' | '\u{FEFF}' | '\u{FFFC}'))
        .collect()
}

pub fn build_inline_edit_context(
    before: String,
    selected: String,
    after: String,
    source: &'static str,
) -> Option<InlineEditContext> {
    let vis_before = strip_invisible_chars(&before);
    let vis_selected = strip_invisible_chars(&selected);
    let vis_after = strip_invisible_chars(&after);
    if vis_before.trim().is_empty()
        && vis_selected.trim().is_empty()
        && vis_after.trim().is_empty()
    {
        return None;
    }
    let is_inline_edit = !vis_selected.trim().is_empty() || !vis_after.trim().is_empty();
    Some(InlineEditContext {
        before,
        selected,
        after,
        is_inline_edit,
        source,
    })
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{mpsc, Mutex, OnceLock};
    use std::thread::JoinHandle;
    use std::time::Duration;
    use tokio::sync::oneshot;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement,
        IUIAutomationTextPattern, IUIAutomationTextPattern2, IUIAutomationTextRange,
        IUIAutomationValuePattern, TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start,
        TextUnit_Character, UIA_TextPattern2Id, UIA_TextPatternId, UIA_ValuePatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GA_ROOT};
    use windows::core::{Interface, BOOL};

    enum UiaCmd {
        ReadInline {
            target_hwnd: isize,
            target_pid: u32,
            effective_pid: u32,
            reply: oneshot::Sender<Result<Option<InlineEditContext>, UiaWorkerError>>,
        },
        Anchor {
            target_hwnd: isize,
            target_pid: u32,
            effective_pid: u32,
            pasted_utf16_len: usize,
            max_chars: usize,
            rpc_timeout_ms: u32,
            reply: oneshot::Sender<Result<Option<AnchoredElementSnapshot>, UiaWorkerError>>,
        },
        ReadObserved {
            token: UiaElementToken,
            pasted_utf16_len: usize,
            max_chars: usize,
            rpc_timeout_ms: u32,
            reply: oneshot::Sender<Result<Option<ObservedTextSnapshot>, UiaWorkerError>>,
        },
        Release {
            token: UiaElementToken,
        },
        Shutdown,
    }

    struct UiaWorkerHandle {
        tx: mpsc::SyncSender<UiaCmd>,
        thread: Option<JoinHandle<()>>,
    }

    static UIA_WORKER: OnceLock<Mutex<Option<UiaWorkerHandle>>> = OnceLock::new();
    static NEXT_TOKEN_ID: AtomicU64 = AtomicU64::new(1);

    struct ElementCache {
        map: HashMap<u64, IUIAutomationElement>,
        order: VecDeque<u64>,
    }

    impl ElementCache {
        fn new() -> Self {
            Self {
                map: HashMap::new(),
                order: VecDeque::new(),
            }
        }

        fn insert(&mut self, elem: IUIAutomationElement) -> UiaElementToken {
            let id = NEXT_TOKEN_ID.fetch_add(1, Ordering::Relaxed);
            while self.order.len() >= MAX_CACHED_TOKENS {
                if let Some(old_id) = self.order.pop_front() {
                    self.map.remove(&old_id);
                }
            }
            self.map.insert(id, elem);
            self.order.push_back(id);
            UiaElementToken(id)
        }

        fn get(&self, token: UiaElementToken) -> Option<&IUIAutomationElement> {
            self.map.get(&token.0)
        }

        fn remove(&mut self, token: UiaElementToken) {
            if self.map.remove(&token.0).is_some() {
                self.order.retain(|&id| id != token.0);
            }
        }

        fn clear(&mut self) {
            self.map.clear();
            self.order.clear();
        }
    }

    fn worker_slot() -> &'static Mutex<Option<UiaWorkerHandle>> {
        UIA_WORKER.get_or_init(|| Mutex::new(None))
    }

    fn ensure_worker() -> Option<mpsc::SyncSender<UiaCmd>> {
        let mut guard = worker_slot().lock().ok()?;
        if let Some(handle) = guard.as_ref() {
            return Some(handle.tx.clone());
        }
        let (tx, rx) = mpsc::sync_channel::<UiaCmd>(16);
        let thread = std::thread::Builder::new()
            .name("context-uia-worker".into())
            .spawn(move || {
                let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
                let uia: Option<IUIAutomation> = unsafe {
                    CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                        .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
                        .ok()
                };
                let uia2: Option<IUIAutomation2> =
                    uia.as_ref().and_then(|u| u.cast::<IUIAutomation2>().ok());
                let mut cache = ElementCache::new();

                for cmd in rx {
                    match cmd {
                        UiaCmd::Shutdown => break,
                        UiaCmd::Release { token } => {
                            cache.remove(token);
                        }
                        UiaCmd::ReadInline {
                            target_hwnd,
                            target_pid,
                            effective_pid,
                            reply,
                        } => {
                            let res = match uia.as_ref() {
                                Some(u) => {
                                    set_rpc_timeout(uia2.as_ref(), TRACK2_RPC_TIMEOUT_MS);
                                    read_inline_sync(u, target_hwnd, target_pid, effective_pid)
                                }
                                None => Err(UiaWorkerError::Unavailable),
                            };
                            let _ = reply.send(res);
                        }
                        UiaCmd::Anchor {
                            target_hwnd,
                            target_pid,
                            effective_pid,
                            pasted_utf16_len,
                            max_chars,
                            rpc_timeout_ms,
                            reply,
                        } => {
                            let res = match uia.as_ref() {
                                Some(u) => {
                                    set_rpc_timeout(uia2.as_ref(), rpc_timeout_ms.max(20));
                                    anchor_sync(
                                        u,
                                        &mut cache,
                                        target_hwnd,
                                        target_pid,
                                        effective_pid,
                                        pasted_utf16_len,
                                        max_chars,
                                    )
                                }
                                None => Err(UiaWorkerError::Unavailable),
                            };
                            let _ = reply.send(res);
                        }
                        UiaCmd::ReadObserved {
                            token,
                            pasted_utf16_len,
                            max_chars,
                            rpc_timeout_ms,
                            reply,
                        } => {
                            let res = match (uia.as_ref(), cache.get(token)) {
                                (None, _) => Err(UiaWorkerError::Unavailable),
                                (Some(_), None) => Err(UiaWorkerError::TokenNotFound),
                                (Some(_), Some(elem)) => {
                                    set_rpc_timeout(uia2.as_ref(), rpc_timeout_ms.max(20));
                                    read_element_observed_sync(elem, pasted_utf16_len, max_chars)
                                }
                            };
                            let _ = reply.send(res);
                        }
                    }
                }

                cache.clear();
                drop(uia2);
                drop(uia);
                if com_ok {
                    unsafe {
                        CoUninitialize();
                    }
                }
            })
            .ok()?;

        let sender = tx.clone();
        *guard = Some(UiaWorkerHandle {
            tx,
            thread: Some(thread),
        });
        Some(sender)
    }

    fn set_rpc_timeout(uia2: Option<&IUIAutomation2>, timeout_ms: u32) {
        if let Some(u2) = uia2 {
            unsafe {
                let _ = u2.SetTransactionTimeout(timeout_ms);
            }
        }
    }

    /// Verifies that `elem` belongs to the captured external window, supporting:
    /// 1. Direct PID match (`target_pid` or unwrapped UWP `effective_pid`), and
    /// 2. Multi-process WebView2/Electron DOM nodes whose `CurrentNativeWindowHandle()` is 0,
    ///    by walking `ControlViewWalker().GetParentElement` up to `<= 8` hops to the first
    ///    non-zero HWND and checking `h == target_hwnd || GetAncestor(h, GA_ROOT) == target_hwnd`.
    fn verify_element_belongs_to_target(
        uia: &IUIAutomation,
        elem: &IUIAutomationElement,
        target_hwnd: isize,
        target_pid: u32,
        effective_pid: u32,
    ) -> Result<u32, UiaWorkerError> {
        let elem_pid = unsafe { elem.CurrentProcessId() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))? as u32;
        let my_pid = std::process::id();
        if elem_pid == 0 || elem_pid == my_pid {
            return Err(UiaWorkerError::NotEditable);
        }
        if elem_pid == target_pid || (effective_pid != 0 && elem_pid == effective_pid) {
            return Ok(elem_pid);
        }
        if target_hwnd == 0 {
            return Err(UiaWorkerError::NotEditable);
        }

        let target_raw = HWND(target_hwnd as *mut core::ffi::c_void);
        let walker = unsafe { uia.ControlViewWalker() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))?;

        let mut curr = elem.clone();
        for _ in 0..=MAX_WEBVIEW_WALK_HOPS {
            if let Ok(hwnd) = unsafe { curr.CurrentNativeWindowHandle() } {
                if !hwnd.0.is_null() {
                    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
                    if hwnd == target_raw || root == target_raw {
                        return Ok(elem_pid);
                    }
                    // Found a concrete window handle that belongs to a different top-level window.
                    return Err(UiaWorkerError::NotEditable);
                }
            }
            match unsafe { walker.GetParentElement(&curr) } {
                Ok(parent) => curr = parent,
                Err(_) => break,
            }
        }

        // Fail closed if no matching ancestor HWND was found within 8 hops.
        Err(UiaWorkerError::NotEditable)
    }

    fn check_not_password_and_enabled(elem: &IUIAutomationElement) -> Result<(), UiaWorkerError> {
        let is_pwd = unsafe { elem.CurrentIsPassword() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))?;
        if is_pwd.as_bool() {
            return Err(UiaWorkerError::PasswordBlocked);
        }
        let is_enabled = unsafe { elem.CurrentIsEnabled() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))?;
        if !is_enabled.as_bool() {
            return Err(UiaWorkerError::NotEditable);
        }
        Ok(())
    }

    fn get_selection_or_caret_range(
        elem: &IUIAutomationElement,
    ) -> Result<(IUIAutomationTextRange, &'static str), UiaWorkerError> {
        if let Ok(tp) =
            unsafe { elem.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) }
        {
            if let Ok(arr) = unsafe { tp.GetSelection() } {
                if unsafe { arr.Length() }.unwrap_or(0) >= 1 {
                    if let Ok(sel) = unsafe { arr.GetElement(0) } {
                        return Ok((sel, "uia_text_pattern"));
                    }
                }
            }
        }
        if let Ok(tp2) =
            unsafe { elem.GetCurrentPatternAs::<IUIAutomationTextPattern2>(UIA_TextPattern2Id) }
        {
            let mut is_active = BOOL(0);
            if let Ok(caret) = unsafe { tp2.GetCaretRange(&mut is_active) } {
                if is_active.as_bool() {
                    return Ok((caret, "uia_text_pattern2"));
                }
            }
        }
        Err(UiaWorkerError::Unsupported)
    }

    fn read_inline_sync(
        uia: &IUIAutomation,
        target_hwnd: isize,
        target_pid: u32,
        effective_pid: u32,
    ) -> Result<Option<InlineEditContext>, UiaWorkerError> {
        let elem = unsafe { uia.GetFocusedElement() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))?;
        let _pid =
            verify_element_belongs_to_target(uia, &elem, target_hwnd, target_pid, effective_pid)?;
        check_not_password_and_enabled(&elem)?;

        let (sel, source) = get_selection_or_caret_range(&elem)?;

        let selected = unsafe { sel.GetText(INLINE_WINDOW_CHARS) }
            .map(|b| b.to_string())
            .unwrap_or_default();

        let before = unsafe {
            sel.Clone()
                .and_then(|r| {
                    r.MoveEndpointByRange(
                        TextPatternRangeEndpoint_End,
                        &sel,
                        TextPatternRangeEndpoint_Start,
                    )?;
                    let _ = r.MoveEndpointByUnit(
                        TextPatternRangeEndpoint_Start,
                        TextUnit_Character,
                        -INLINE_WINDOW_CHARS,
                    );
                    r.GetText(INLINE_WINDOW_CHARS)
                })
                .map(|b| b.to_string())
                .unwrap_or_default()
        };

        let after = unsafe {
            sel.Clone()
                .and_then(|r| {
                    r.MoveEndpointByRange(
                        TextPatternRangeEndpoint_Start,
                        &sel,
                        TextPatternRangeEndpoint_End,
                    )?;
                    let _ = r.MoveEndpointByUnit(
                        TextPatternRangeEndpoint_End,
                        TextUnit_Character,
                        INLINE_WINDOW_CHARS,
                    );
                    r.GetText(INLINE_WINDOW_CHARS)
                })
                .map(|b| b.to_string())
                .unwrap_or_default()
        };

        Ok(build_inline_edit_context(before, selected, after, source))
    }

    fn read_element_observed_sync(
        elem: &IUIAutomationElement,
        pasted_utf16_len: usize,
        max_chars: usize,
    ) -> Result<Option<ObservedTextSnapshot>, UiaWorkerError> {
        check_not_password_and_enabled(elem)?;
        let process_id = unsafe { elem.CurrentProcessId() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))? as u32;
        let cap = max_chars.clamp(256, 16_384);

        // 1. Prefer TextPattern / TextPattern2 with bounded caret-window slicing.
        if let Ok((sel, _)) = get_selection_or_caret_range(elem) {
            let half_window = (pasted_utf16_len.saturating_add(512)).min(cap / 2) as i32;
            let before = unsafe {
                sel.Clone()
                    .and_then(|r| {
                        r.MoveEndpointByRange(
                            TextPatternRangeEndpoint_End,
                            &sel,
                            TextPatternRangeEndpoint_Start,
                        )?;
                        let _ = r.MoveEndpointByUnit(
                            TextPatternRangeEndpoint_Start,
                            TextUnit_Character,
                            -half_window,
                        );
                        r.GetText(half_window)
                    })
                    .map(|b| b.to_string())
                    .unwrap_or_default()
            };
            let selected = unsafe { sel.GetText(half_window) }
                .map(|b| b.to_string())
                .unwrap_or_default();
            let after = unsafe {
                sel.Clone()
                    .and_then(|r| {
                        r.MoveEndpointByRange(
                            TextPatternRangeEndpoint_Start,
                            &sel,
                            TextPatternRangeEndpoint_End,
                        )?;
                        let _ = r.MoveEndpointByUnit(
                            TextPatternRangeEndpoint_End,
                            TextUnit_Character,
                            half_window,
                        );
                        r.GetText(half_window)
                    })
                    .map(|b| b.to_string())
                    .unwrap_or_default()
            };

            let caret_utf16_offset =
                before.encode_utf16().count() + selected.encode_utf16().count();
            let mut combined =
                String::with_capacity(before.len() + selected.len() + after.len());
            combined.push_str(&before);
            combined.push_str(&selected);
            combined.push_str(&after);

            if combined.encode_utf16().count() > cap {
                return Err(UiaWorkerError::FieldTooLarge);
            }

            return Ok(Some(ObservedTextSnapshot {
                process_id,
                text: combined,
                caret_utf16_offset: Some(caret_utf16_offset),
                source: "text_pattern",
            }));
        }

        // 2. Fallback to non-readonly ValuePattern.
        if let Ok(vp) =
            unsafe { elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
        {
            let readonly = unsafe { vp.CurrentIsReadOnly() }
                .map_err(|e| UiaWorkerError::ComError(e.to_string()))?;
            if readonly.as_bool() {
                return Err(UiaWorkerError::NotEditable);
            }
            let text = unsafe { vp.CurrentValue() }
                .map_err(|e| UiaWorkerError::ComError(e.to_string()))?
                .to_string();
            if text.encode_utf16().count() > cap {
                return Err(UiaWorkerError::FieldTooLarge);
            }
            return Ok(Some(ObservedTextSnapshot {
                process_id,
                text,
                caret_utf16_offset: None,
                source: "value_pattern",
            }));
        }

        Err(UiaWorkerError::Unsupported)
    }

    fn anchor_sync(
        uia: &IUIAutomation,
        cache: &mut ElementCache,
        target_hwnd: isize,
        target_pid: u32,
        effective_pid: u32,
        pasted_utf16_len: usize,
        max_chars: usize,
    ) -> Result<Option<AnchoredElementSnapshot>, UiaWorkerError> {
        let elem = unsafe { uia.GetFocusedElement() }
            .map_err(|e| UiaWorkerError::ComError(e.to_string()))?;
        let _pid =
            verify_element_belongs_to_target(uia, &elem, target_hwnd, target_pid, effective_pid)?;
        let Some(snapshot) = read_element_observed_sync(&elem, pasted_utf16_len, max_chars)? else {
            return Ok(None);
        };
        let token = cache.insert(elem);
        Ok(Some(AnchoredElementSnapshot { token, snapshot }))
    }

    /// Synchronously enqueues Track 2's pre-recording inline context read onto the FIFO MTA
    /// worker before `context_begin_capture` returns to JS, guaranteeing Track 2 runs strictly
    /// ahead of Track 4's `finalizePendingEditObservation` (#44 MF-4).
    pub fn enqueue_read_inline_edit_context(
        target_hwnd: isize,
        target_pid: u32,
        effective_pid: u32,
    ) -> Result<oneshot::Receiver<Result<Option<InlineEditContext>, UiaWorkerError>>, UiaWorkerError>
    {
        let tx = ensure_worker().ok_or(UiaWorkerError::Unavailable)?;
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.try_send(UiaCmd::ReadInline {
            target_hwnd,
            target_pid,
            effective_pid,
            reply: reply_tx,
        })
        .map_err(|_| UiaWorkerError::Busy)?;
        Ok(reply_rx)
    }

    pub async fn await_inline_edit_context(
        reply_rx: oneshot::Receiver<Result<Option<InlineEditContext>, UiaWorkerError>>,
        wall_timeout_ms: u64,
    ) -> Result<Option<InlineEditContext>, UiaWorkerError> {
        match tokio::time::timeout(Duration::from_millis(wall_timeout_ms.max(10)), reply_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(UiaWorkerError::Unavailable),
            Err(_) => Err(UiaWorkerError::Timeout),
        }
    }

    pub async fn read_inline_edit_context(
        target_hwnd: isize,
        target_pid: u32,
        effective_pid: u32,
        wall_timeout_ms: u64,
    ) -> Result<Option<InlineEditContext>, UiaWorkerError> {
        let reply_rx = enqueue_read_inline_edit_context(target_hwnd, target_pid, effective_pid)?;
        await_inline_edit_context(reply_rx, wall_timeout_ms).await
    }

    pub async fn anchor_observed_element(
        target_hwnd: isize,
        target_pid: u32,
        effective_pid: u32,
        pasted_utf16_len: usize,
        max_chars: usize,
        rpc_timeout_ms: u32,
        wall_timeout_ms: u64,
    ) -> Result<Option<AnchoredElementSnapshot>, UiaWorkerError> {
        let tx = ensure_worker().ok_or(UiaWorkerError::Unavailable)?;
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.try_send(UiaCmd::Anchor {
            target_hwnd,
            target_pid,
            effective_pid,
            pasted_utf16_len,
            max_chars,
            rpc_timeout_ms,
            reply: reply_tx,
        })
        .map_err(|_| UiaWorkerError::Busy)?;

        match tokio::time::timeout(Duration::from_millis(wall_timeout_ms.max(20)), reply_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(UiaWorkerError::Unavailable),
            Err(_) => Err(UiaWorkerError::Timeout),
        }
    }

    pub async fn read_observed_element(
        token: UiaElementToken,
        pasted_utf16_len: usize,
        max_chars: usize,
        rpc_timeout_ms: u32,
        wall_timeout_ms: u64,
    ) -> Result<Option<ObservedTextSnapshot>, UiaWorkerError> {
        let tx = ensure_worker().ok_or(UiaWorkerError::Unavailable)?;
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.try_send(UiaCmd::ReadObserved {
            token,
            pasted_utf16_len,
            max_chars,
            rpc_timeout_ms,
            reply: reply_tx,
        })
        .map_err(|_| UiaWorkerError::Busy)?;

        match tokio::time::timeout(Duration::from_millis(wall_timeout_ms.max(20)), reply_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(UiaWorkerError::Unavailable),
            Err(_) => Err(UiaWorkerError::Timeout),
        }
    }

    pub fn release_observed_element(token: UiaElementToken) {
        if let Ok(guard) = worker_slot().lock() {
            if let Some(handle) = guard.as_ref() {
                let _ = handle.tx.try_send(UiaCmd::Release { token });
            }
        }
    }

    pub fn shutdown() {
        let handle = worker_slot().lock().ok().and_then(|mut slot| slot.take());
        if let Some(mut handle) = handle {
            let _ = handle.tx.try_send(UiaCmd::Shutdown);
            if let Some(thread) = handle.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;
    use tokio::sync::oneshot;

    pub fn enqueue_read_inline_edit_context(
        _target_hwnd: isize,
        _target_pid: u32,
        _effective_pid: u32,
    ) -> Result<oneshot::Receiver<Result<Option<InlineEditContext>, UiaWorkerError>>, UiaWorkerError>
    {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(Ok(None));
        Ok(rx)
    }

    pub async fn await_inline_edit_context(
        reply_rx: oneshot::Receiver<Result<Option<InlineEditContext>, UiaWorkerError>>,
        _wall_timeout_ms: u64,
    ) -> Result<Option<InlineEditContext>, UiaWorkerError> {
        reply_rx.await.unwrap_or(Ok(None))
    }

    pub async fn read_inline_edit_context(
        _target_hwnd: isize,
        _target_pid: u32,
        _effective_pid: u32,
        _wall_timeout_ms: u64,
    ) -> Result<Option<InlineEditContext>, UiaWorkerError> {
        Ok(None)
    }

    pub async fn anchor_observed_element(
        _target_hwnd: isize,
        _target_pid: u32,
        _effective_pid: u32,
        _pasted_utf16_len: usize,
        _max_chars: usize,
        _rpc_timeout_ms: u32,
        _wall_timeout_ms: u64,
    ) -> Result<Option<AnchoredElementSnapshot>, UiaWorkerError> {
        Ok(None)
    }

    pub async fn read_observed_element(
        _token: UiaElementToken,
        _pasted_utf16_len: usize,
        _max_chars: usize,
        _rpc_timeout_ms: u32,
        _wall_timeout_ms: u64,
    ) -> Result<Option<ObservedTextSnapshot>, UiaWorkerError> {
        Ok(None)
    }

    pub fn release_observed_element(_token: UiaElementToken) {}
    pub fn shutdown() {}
}

pub use win_impl::{
    anchor_observed_element, await_inline_edit_context, enqueue_read_inline_edit_context,
    read_inline_edit_context, read_observed_element, release_observed_element, shutdown,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_invisible_chars_drops_zero_width_filler_preserves_zwj() {
        let raw = "\u{200B}hello\u{2060}\u{FEFF}\u{FFFC} world";
        assert_eq!(strip_invisible_chars(raw), "hello world");
        // ZWJ (U+200D) preserved for compound emoji
        let emoji = "👨\u{200D}💻";
        assert_eq!(strip_invisible_chars(emoji), emoji);
    }

    #[test]
    fn build_inline_edit_context_ignores_feishu_zero_width_after_filler() {
        // Feishu puts invisible U+200B after caret on append dictation — must NOT trigger inline_replace!
        let ctx = build_inline_edit_context(
            "前面已经写了一段".into(),
            "".into(),
            "\u{200B}\u{FEFF}  ".into(),
            "uia_text_pattern",
        )
        .unwrap();
        assert!(!ctx.is_inline_edit);

        // Real selection triggers inline_replace
        let ctx2 = build_inline_edit_context(
            "换成了 ".into(),
            "Claude".into(),
            " 来写代码".into(),
            "uia_text_pattern2",
        )
        .unwrap();
        assert!(ctx2.is_inline_edit);

        // Purely empty / invisible field returns None
        assert!(build_inline_edit_context(
            "  \u{200B}".into(),
            "".into(),
            "\u{FEFF}".into(),
            "uia_text_pattern"
        )
        .is_none());
    }
}
