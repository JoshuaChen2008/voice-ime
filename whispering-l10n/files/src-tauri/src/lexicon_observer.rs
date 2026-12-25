//! Progressive 60-second Windows post-paste edit observer.
//!
//! Consumes Track 1's verified paste target (`targetHwnd`, `targetPid`, `pastedText`),
//! delegates all COM UIA calls to Track 2's single MTA `context::uia` worker
//! (`anchor_observed_element` / `read_observed_element` / `release_observed_element`),
//! and emits finalized `lexicon:post-paste-revision` events to `"main"` for
//! minimal diff extraction and phonetic validation inside TypeScript.

use crate::context::uia::{
    anchor_observed_element, read_observed_element, release_observed_element, UiaElementToken,
};
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

const VERIFICATION_DELAY_MS: u64 = 120;
const OBSERVATION_DEADLINE_MS: u64 = 60_000;
const FAST_POLL_MS: u64 = 250;
const SLOW_POLL_MS: u64 = 500;
const FAST_POLL_WINDOW_MS: u64 = 5_000;
const FAST_POLL_AFTER_CHANGE_MS: u64 = 3_000;
const FOCUS_LEAVE_GRACE_MS: u64 = 250;
const SETTLED_MIN_MS: u64 = 250;
const DEADLINE_SETTLED_MIN_MS: u64 = 400;
const FRESH_POLL_SKIP_COM_MS: u64 = 150;
const MAX_PASTED_UTF16: usize = 12_000;
const MAX_FIELD_UTF16: usize = 16_384;

const ANCHOR_RPC_TIMEOUT_MS: u32 = 100;
const ANCHOR_WALL_TIMEOUT_MS: u64 = 150;
const POLL_RPC_TIMEOUT_MS: u32 = 200;
const POLL_WALL_TIMEOUT_MS: u64 = 250;
const FINALIZE_RPC_TIMEOUT_MS: u32 = 120;
const FINALIZE_WALL_TIMEOUT_MS: u64 = 180;

const SENSITIVE_PROCESS_DENYLIST: &[&str] = &[
    "credentialuibroker.exe",
    "logonui.exe",
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "lastpass.exe",
    "dashlane.exe",
    "enpass.exe",
    "consent.exe",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedAutoRulePayload {
    pub entry_id: String,
    pub wrong: String,
    pub right: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartObservationRequest {
    pub paste_id: String,
    pub pasted_text: String,
    pub target_hwnd: isize,
    pub target_pid: u32,
    #[serde(default)]
    pub effective_pid: Option<u32>,
    #[serde(default)]
    pub target_process_name: Option<String>,
    #[serde(default)]
    pub recording_id: Option<String>,
    #[serde(default)]
    pub applied_auto_rules: Vec<AppliedAutoRulePayload>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostPasteRevisionEvent {
    pub paste_id: String,
    pub original: String,
    pub edited: String,
    pub target_process_name: Option<String>,
    pub recording_id: Option<String>,
    pub applied_auto_rules: Vec<AppliedAutoRulePayload>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Utf16Range {
    pub location: usize,
    pub length: usize,
}

impl Utf16Range {
    pub fn end(self) -> usize {
        self.location.saturating_add(self.length)
    }
}

enum ControlSignal {
    FinalizeNow,
    Cancel,
}

struct ActiveHandle {
    generation: u64,
    tx: mpsc::UnboundedSender<ControlSignal>,
}

static ENABLED: AtomicBool = AtomicBool::new(true);
/// Per-session replacement generation (used for `clear_active` and pre-anchor delay abort).
static GENERATION: AtomicU64 = AtomicU64::new(0);
/// Explicit cancellation generation bumped ONLY by `cancel_active()` (#44 MF-5).
static CANCEL_GENERATION: AtomicU64 = AtomicU64::new(0);

lazy_static::lazy_static! {
    static ref ACTIVE: Mutex<Option<ActiveHandle>> = Mutex::new(None);
}

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
    if !enabled {
        cancel_active();
    }
}

pub fn is_sensitive_process_name(name: &str) -> bool {
    let base = name
        .trim()
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    SENSITIVE_PROCESS_DENYLIST.contains(&base.as_str())
}

/// Comparison-only normalization matching TS `normalizeComparableText` and Murmur's normalizer.
pub fn accessibility_comparable(text: &str) -> String {
    let replaced = text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace(['\u{2028}', '\u{2029}'], "\n")
        .replace('\u{00A0}', " ")
        .replace(['\u{200B}', '\u{2060}', '\u{FEFF}', '\u{FFFC}'], "");

    let normalized_lines: Vec<&str> = replaced
        .split('\n')
        .map(|line| if line.trim().is_empty() { "" } else { line })
        .collect();
    normalized_lines.join("\n").trim().to_string()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn utf16_units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

pub fn slice_utf16(text: &str, range: Utf16Range) -> Option<String> {
    let units = utf16_units(text);
    if range.location > units.len() || range.length > units.len() - range.location {
        return None;
    }
    String::from_utf16(&units[range.location..range.end()]).ok()
}

fn exact_utf16_matches(pasted_units: &[u16], field_units: &[u16]) -> Vec<Utf16Range> {
    if pasted_units.is_empty() || pasted_units.len() > field_units.len() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    let max_start = field_units.len() - pasted_units.len();
    for start in 0..=max_start {
        if &field_units[start..start + pasted_units.len()] == pasted_units {
            matches.push(Utf16Range {
                location: start,
                length: pasted_units.len(),
            });
        }
    }
    matches
}

fn symmetric_offsets(maximum: usize) -> Vec<isize> {
    let mut offsets = Vec::with_capacity(maximum * 2 + 1);
    offsets.push(0);
    for off in 1..=(maximum as isize) {
        offsets.push(off);
        offsets.push(-off);
    }
    offsets
}

/// 4-stage `pastedRange` resolver in UTF-16 code units (aligned with Murmur `AutoLearnAXRuntime`).
pub fn resolved_pasted_range(
    pasted_text: &str,
    caret_utf16_offset: Option<usize>,
    field_text: &str,
) -> Option<Utf16Range> {
    let pasted_units = utf16_units(pasted_text);
    let field_units = utf16_units(field_text);
    if pasted_units.is_empty() || field_units.is_empty() {
        return None;
    }
    let normalized_pasted = accessibility_comparable(pasted_text);

    // Stage 1: Caret-relative check `[caret - pasted_len .. caret]`
    if let Some(caret) = caret_utf16_offset {
        if caret <= field_units.len() && caret >= pasted_units.len() {
            let inferred = Utf16Range {
                location: caret - pasted_units.len(),
                length: pasted_units.len(),
            };
            if let Ok(observed) = String::from_utf16(&field_units[inferred.location..inferred.end()])
            {
                if observed == pasted_text
                    || (!normalized_pasted.is_empty()
                        && accessibility_comparable(&observed) == normalized_pasted)
                {
                    return Some(inferred);
                }
            }
        }
    }

    // Stage 2: Exact occurrences (unique, or nearest to caret within max(pasted_len, 128))
    let exact = exact_utf16_matches(&pasted_units, &field_units);
    if exact.len() == 1 {
        return Some(exact[0]);
    }
    if let Some(caret) = caret_utf16_offset {
        let max_dist = pasted_units.len().max(128);
        if let Some(nearest) = exact
            .iter()
            .copied()
            .min_by_key(|r| r.end().abs_diff(caret))
            .filter(|r| r.end().abs_diff(caret) <= max_dist)
        {
            return Some(nearest);
        }
    }

    // Stage 3: Unique boundary-whitespace-trimmed exact match
    let trimmed = pasted_text.trim();
    if !trimmed.is_empty() && trimmed != pasted_text {
        let trimmed_units = utf16_units(trimmed);
        let trimmed_matches = exact_utf16_matches(&trimmed_units, &field_units);
        if trimmed_matches.len() == 1 {
            return Some(trimmed_matches[0]);
        }
    }

    // Stage 4: Local window search around caret under normalized comparison
    let caret = caret_utf16_offset?;
    if normalized_pasted.is_empty() {
        return None;
    }
    let caret_clamped = caret.min(field_units.len()) as isize;
    let expected_len = pasted_units.len() as isize;
    let max_len_adj = (pasted_units.len() / 4).clamp(8, 128);

    for end_off in symmetric_offsets(8) {
        let cand_end = caret_clamped + end_off;
        if cand_end < 0 || cand_end as usize > field_units.len() {
            continue;
        }
        for len_off in symmetric_offsets(max_len_adj) {
            let cand_len = expected_len + len_off;
            if cand_len <= 0 || cand_len > cand_end {
                continue;
            }
            let loc = (cand_end - cand_len) as usize;
            let len = cand_len as usize;
            if let Ok(cand_text) = String::from_utf16(&field_units[loc..loc + len]) {
                if accessibility_comparable(&cand_text) == normalized_pasted {
                    return Some(Utf16Range {
                        location: loc,
                        length: len,
                    });
                }
            }
        }
    }

    None
}

fn unique_byte_range(needle: &str, haystack: &str) -> Option<(usize, usize)> {
    if needle.is_empty() {
        return None;
    }
    let first = haystack.find(needle)?;
    let next_start = first + needle.chars().next()?.len_utf8();
    if next_start < haystack.len() && haystack[next_start..].contains(needle) {
        return None;
    }
    Some((first, first + needle.len()))
}

fn suffix_chars(text: &str, count: usize) -> &str {
    let total = text.chars().count();
    if count >= total {
        return text;
    }
    let skip = total - count;
    let byte_idx = text
        .char_indices()
        .nth(skip)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    &text[byte_idx..]
}

fn prefix_chars(text: &str, count: usize) -> &str {
    match text.char_indices().nth(count) {
        Some((idx, _)) => &text[..idx],
        None => text,
    }
}

/// Progressive anchor widening (16 -> 32 -> 64 -> 128 -> full) to locate the dictated region
/// cleanly even on repetitive code/markdown prefixes.
pub fn extract_dictated_region(
    current_field_text: &str,
    baseline_field_text: &str,
    pasted_range: Utf16Range,
) -> Option<String> {
    let base_units = utf16_units(baseline_field_text);
    if pasted_range.location > base_units.len()
        || pasted_range.length > base_units.len() - pasted_range.location
    {
        return None;
    }
    let before_text = String::from_utf16(&base_units[..pasted_range.location]).ok()?;
    let after_text = String::from_utf16(&base_units[pasted_range.end()..]).ok()?;

    let left_boundary = if before_text.is_empty() {
        0
    } else {
        let mut found = None;
        for width in [16usize, 32, 64, 128, usize::MAX] {
            let anchor = if width == usize::MAX {
                before_text.as_str()
            } else {
                suffix_chars(&before_text, width)
            };
            if let Some((_, end)) = unique_byte_range(anchor, current_field_text) {
                found = Some(end);
                break;
            }
            if width >= before_text.chars().count() {
                break;
            }
        }
        found?
    };

    let right_boundary = if after_text.is_empty() {
        current_field_text.len()
    } else {
        let mut found = None;
        for width in [16usize, 32, 64, 128, usize::MAX] {
            let anchor = if width == usize::MAX {
                after_text.as_str()
            } else {
                prefix_chars(&after_text, width)
            };
            if let Some((start, _)) = unique_byte_range(anchor, current_field_text) {
                if start >= left_boundary {
                    found = Some(start);
                    break;
                }
            }
            if width >= after_text.chars().count() {
                break;
            }
        }
        found?
    };

    if right_boundary < left_boundary {
        return None;
    }
    let sliced = &current_field_text[left_boundary..right_boundary];
    if accessibility_comparable(sliced).is_empty() {
        return None;
    }
    Some(sliced.to_string())
}

fn spaced_ascii_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    for ch in accessibility_comparable(text).chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | '+' | '\'') {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            words.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    words
}

/// True while `corrected` keeps at least half of original spaced ASCII words (via LCS).
pub fn keeps_most_words(original: &str, corrected: &str) -> bool {
    let a = spaced_ascii_words(original);
    if a.is_empty() {
        return true;
    }
    let b = spaced_ascii_words(corrected);
    if a.len().saturating_mul(b.len()) > 200_000 {
        return false;
    }
    let mut prev = vec![0usize; b.len() + 1];
    let mut curr = vec![0usize; b.len() + 1];
    for ai in &a {
        curr[0] = 0;
        for (j, bj) in b.iter().enumerate() {
            curr[j + 1] = if ai == bj {
                prev[j] + 1
            } else {
                prev[j + 1].max(curr[j])
            };
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    let lcs = prev[b.len()];
    let removed = a.len().saturating_sub(lcs);
    removed * 2 <= a.len()
}

pub fn is_settled_edit(elapsed_since_last_change: Duration, on_deadline: bool) -> bool {
    let min_ms = if on_deadline {
        DEADLINE_SETTLED_MIN_MS
    } else {
        SETTLED_MIN_MS
    };
    elapsed_since_last_change >= Duration::from_millis(min_ms)
}

fn region_is_intact(
    field_text: &str,
    baseline_field_text: &str,
    pasted_range: Utf16Range,
    previous_field_text: &str,
    original_pasted_text: &str,
) -> bool {
    let Some(current_region) =
        extract_dictated_region(field_text, baseline_field_text, pasted_range)
    else {
        return false;
    };
    let prev_region =
        extract_dictated_region(previous_field_text, baseline_field_text, pasted_range)
            .unwrap_or_else(|| original_pasted_text.to_string());
    keeps_most_words(&prev_region, &current_region)
}

#[cfg(windows)]
fn is_hwnd_foreground(target_hwnd: isize) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    if target_hwnd == 0 {
        return false;
    }
    let fg = unsafe { GetForegroundWindow() };
    (fg as isize) == target_hwnd
}

#[cfg(not(windows))]
fn is_hwnd_foreground(_target_hwnd: isize) -> bool {
    false
}

struct SessionState {
    token: UiaElementToken,
    baseline_field_text: String,
    pasted_range: Utf16Range,
    original_pasted_text: String,
    latest_intact_field_text: Option<String>,
    latest_change_at: Option<Instant>,
    last_poll_at: Instant,
    end_at: Option<Instant>,
}

fn build_revision_event(
    req: &StartObservationRequest,
    session: &SessionState,
    on_deadline: bool,
    explicit_finalize: bool,
) -> Option<PostPasteRevisionEvent> {
    let final_field_text = session.latest_intact_field_text.as_deref()?;
    let changed_at = session.latest_change_at?;
    let end = session.end_at.unwrap_or_else(Instant::now);
    let settled_dur = end.saturating_duration_since(changed_at);
    if !explicit_finalize && !is_settled_edit(settled_dur, on_deadline) {
        return None;
    }
    if final_field_text == session.baseline_field_text {
        return None;
    }
    let corrected_region = extract_dictated_region(
        final_field_text,
        &session.baseline_field_text,
        session.pasted_range,
    )?;
    let norm_orig = accessibility_comparable(&session.original_pasted_text);
    let norm_corr = accessibility_comparable(&corrected_region);
    if norm_orig.is_empty() || norm_corr.is_empty() || norm_orig == norm_corr {
        return None;
    }

    Some(PostPasteRevisionEvent {
        paste_id: req.paste_id.clone(),
        original: norm_orig,
        edited: norm_corr,
        target_process_name: req.target_process_name.clone(),
        recording_id: req.recording_id.clone(),
        applied_auto_rules: req.applied_auto_rules.clone(),
    })
}

fn emit_if_revised(
    app: &AppHandle,
    req: &StartObservationRequest,
    session: &SessionState,
    on_deadline: bool,
    explicit_finalize: bool,
) {
    if let Some(payload) = build_revision_event(req, session, on_deadline, explicit_finalize) {
        let _ = app.emit_to("main", "lexicon:post-paste-revision", payload);
    }
}

fn apply_poll_reading(session: &mut SessionState, text: String, now: Instant) -> bool {
    session.last_poll_at = now;
    if utf16_len(&text) > MAX_FIELD_UTF16 {
        session.end_at = Some(now);
        return true;
    }
    let prev = session
        .latest_intact_field_text
        .as_deref()
        .unwrap_or(&session.baseline_field_text);
    if region_is_intact(
        &text,
        &session.baseline_field_text,
        session.pasted_range,
        prev,
        &session.original_pasted_text,
    ) {
        if prev != text {
            session.latest_intact_field_text = Some(text);
            session.latest_change_at = Some(now);
        }
        false
    } else {
        session.end_at = Some(now);
        true
    }
}

async fn run_observation(
    app: AppHandle,
    req: StartObservationRequest,
    generation: u64,
    cancel_gen: u64,
    mut rx: mpsc::UnboundedReceiver<ControlSignal>,
) {
    let clear_active = || {
        let mut slot = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|h| h.generation == generation) {
            *slot = None;
        }
    };

    // Wait 120ms after paste so target app finishes processing WM_PASTE and updates its UIA tree.
    tokio::select! {
        biased;
        sig = rx.recv() => {
            let _ = sig;
            clear_active();
            return;
        }
        _ = tokio::time::sleep(Duration::from_millis(VERIFICATION_DELAY_MS)) => {}
    }

    if !ENABLED.load(Ordering::Relaxed)
        || GENERATION.load(Ordering::Relaxed) != generation
        || CANCEL_GENERATION.load(Ordering::Relaxed) != cancel_gen
        || !is_hwnd_foreground(req.target_hwnd)
    {
        clear_active();
        return;
    }

    let pasted_utf16_len = utf16_len(&req.pasted_text);
    let effective_pid = req.effective_pid.unwrap_or(req.target_pid);
    let anchored = match anchor_observed_element(
        req.target_hwnd,
        req.target_pid,
        effective_pid,
        pasted_utf16_len,
        MAX_FIELD_UTF16,
        ANCHOR_RPC_TIMEOUT_MS,
        ANCHOR_WALL_TIMEOUT_MS,
    )
    .await
    {
        Ok(Some(a)) => a,
        Ok(None) | Err(_) => {
            clear_active();
            return;
        }
    };

    let token = anchored.token;
    let baseline_field_text = anchored.snapshot.text;
    let Some(pasted_range) = resolved_pasted_range(
        &req.pasted_text,
        anchored.snapshot.caret_utf16_offset,
        &baseline_field_text,
    ) else {
        release_observed_element(token);
        clear_active();
        return;
    };
    let Some(observed_pasted) = slice_utf16(&baseline_field_text, pasted_range) else {
        release_observed_element(token);
        clear_active();
        return;
    };

    let started_at = Instant::now();
    let deadline = started_at + Duration::from_millis(OBSERVATION_DEADLINE_MS);
    let mut session = SessionState {
        token,
        baseline_field_text,
        pasted_range,
        original_pasted_text: observed_pasted,
        latest_intact_field_text: None,
        latest_change_at: None,
        last_poll_at: started_at,
        end_at: None,
    };

    let mut cancelled = false;
    let mut ended_on_deadline = false;
    let mut explicit_finalize = false;

    loop {
        let now = Instant::now();
        if now >= deadline {
            ended_on_deadline = true;
            if let Ok(Some(snap)) = read_observed_element(
                session.token,
                pasted_utf16_len,
                MAX_FIELD_UTF16,
                POLL_RPC_TIMEOUT_MS,
                POLL_WALL_TIMEOUT_MS,
            )
            .await
            {
                let _ = apply_poll_reading(&mut session, snap.text, Instant::now());
            }
            break;
        }

        let fast_phase = now.duration_since(started_at)
            < Duration::from_millis(FAST_POLL_WINDOW_MS)
            || session
                .latest_change_at
                .is_some_and(|t| now.duration_since(t) < Duration::from_millis(FAST_POLL_AFTER_CHANGE_MS));
        let step = Duration::from_millis(if fast_phase { FAST_POLL_MS } else { SLOW_POLL_MS })
            .min(deadline.saturating_duration_since(now));

        tokio::select! {
            biased;
            sig = rx.recv() => {
                match sig {
                    Some(ControlSignal::FinalizeNow) => {
                        explicit_finalize = true;
                        // FIFO MTA ordering (#19): queued after Track 2 context_begin_capture.
                        // Skip extra COM read if we polled within 150ms; otherwise do one bounded cached read.
                        if Instant::now().duration_since(session.last_poll_at)
                            > Duration::from_millis(FRESH_POLL_SKIP_COM_MS)
                        {
                            if let Ok(Some(snap)) = read_observed_element(
                                session.token,
                                pasted_utf16_len,
                                MAX_FIELD_UTF16,
                                FINALIZE_RPC_TIMEOUT_MS,
                                FINALIZE_WALL_TIMEOUT_MS,
                            )
                            .await
                            {
                                let _ = apply_poll_reading(&mut session, snap.text, Instant::now());
                            }
                        }
                        session.end_at.get_or_insert_with(Instant::now);
                        break;
                    }
                    Some(ControlSignal::Cancel) | None => {
                        cancelled = true;
                        break;
                    }
                }
            }
            _ = tokio::time::sleep(step) => {
                if !ENABLED.load(Ordering::Relaxed)
                    || CANCEL_GENERATION.load(Ordering::Relaxed) != cancel_gen
                {
                    cancelled = true;
                    break;
                }

                // Focus leave check with 250ms grace window (reads cached token directly).
                if !is_hwnd_foreground(req.target_hwnd) {
                    let focus_lost_at = Instant::now();
                    let mut finalized_during_grace = false;
                    tokio::select! {
                        biased;
                        sig = rx.recv() => {
                            match sig {
                                Some(ControlSignal::FinalizeNow) => {
                                    explicit_finalize = true;
                                    finalized_during_grace = true;
                                }
                                Some(ControlSignal::Cancel) | None => {
                                    cancelled = true;
                                    break;
                                }
                            }
                        }
                        _ = tokio::time::sleep(Duration::from_millis(FOCUS_LEAVE_GRACE_MS)) => {}
                    }
                    if finalized_during_grace || !is_hwnd_foreground(req.target_hwnd) {
                        if let Ok(Some(snap)) = read_observed_element(
                            session.token,
                            pasted_utf16_len,
                            MAX_FIELD_UTF16,
                            POLL_RPC_TIMEOUT_MS,
                            POLL_WALL_TIMEOUT_MS,
                        )
                        .await
                        {
                            // Stamp with `focus_lost_at` captured before the 250ms grace sleep so
                            // edits discovered on the final focus-leave read have settled_dur >= 250ms (#44 MF-5).
                            let _ = apply_poll_reading(&mut session, snap.text, focus_lost_at);
                        }
                        session.end_at.get_or_insert_with(Instant::now);
                        break;
                    }
                }

                // Adaptive bounded UIA poll on the cached MTA element.
                match read_observed_element(
                    session.token,
                    pasted_utf16_len,
                    MAX_FIELD_UTF16,
                    POLL_RPC_TIMEOUT_MS,
                    POLL_WALL_TIMEOUT_MS,
                )
                .await
                {
                    Ok(Some(snap)) => {
                        let left_field = apply_poll_reading(&mut session, snap.text, Instant::now());
                        if left_field {
                            break;
                        }
                    }
                    Ok(None) => {
                        // Control disappeared / element unavailable -> finalize from last intact text.
                        session.end_at.get_or_insert_with(Instant::now);
                        break;
                    }
                    Err(_) => {
                        // Transient busy/timeout -> skip this tick and keep watching.
                    }
                }
            }
        }
    }

    release_observed_element(session.token);
    clear_active();

    if !cancelled && ENABLED.load(Ordering::Relaxed) {
        emit_if_revised(&app, &req, &session, ended_on_deadline, explicit_finalize);
    }
}

fn send_signal_to_active(signal: ControlSignal) {
    let handle = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(h) = handle {
        let _ = h.tx.send(signal);
    }
}

pub fn cancel_active() {
    CANCEL_GENERATION.fetch_add(1, Ordering::Relaxed);
    GENERATION.fetch_add(1, Ordering::Relaxed);
    send_signal_to_active(ControlSignal::Cancel);
}

#[tauri::command]
pub fn lexicon_observer_start(app: AppHandle, mut request: StartObservationRequest) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    if request.target_pid == 0
        || request.target_pid == std::process::id()
        || request.target_hwnd == 0
        || request.pasted_text.trim().is_empty()
        || utf16_len(&request.pasted_text) > MAX_PASTED_UTF16
    {
        return;
    }
    if request
        .target_process_name
        .as_deref()
        .is_some_and(is_sensitive_process_name)
    {
        return;
    }

    // Resolve UWP child PID when target is ApplicationFrameHost.exe (#44 SF-4).
    if request.effective_pid.is_none()
        && crate::context::foreground::is_uwp_frame_host(request.target_process_name.as_deref())
    {
        request.effective_pid =
            crate::context::foreground::find_uwp_child_pid(request.target_hwnd, request.target_pid);
    }

    // Finalize any previous session off the paste hot path before starting the new 120ms wait.
    // Note: intentionally does NOT bump CANCEL_GENERATION so the replaced session finalizes cleanly.
    send_signal_to_active(ControlSignal::FinalizeNow);

    let generation = GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    let cancel_gen = CANCEL_GENERATION.load(Ordering::Relaxed);
    let (tx, rx) = mpsc::unbounded_channel();
    {
        let mut slot = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(ActiveHandle { generation, tx });
    }

    tauri::async_runtime::spawn(run_observation(app, request, generation, cancel_gen, rx));
}

#[tauri::command]
pub fn lexicon_observer_finalize_now() {
    send_signal_to_active(ControlSignal::FinalizeNow);
}

#[tauri::command]
pub fn lexicon_observer_cancel() {
    cancel_active();
}

pub fn shutdown() {
    cancel_active();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_pasted_range_across_all_four_strategies() {
        // 1. Exact caret match
        let field = "Hello 威斯普林 world";
        let caret = utf16_len("Hello 威斯普林");
        let r = resolved_pasted_range("威斯普林", Some(caret), field).unwrap();
        assert_eq!(slice_utf16(field, r).unwrap(), "威斯普林");

        // 2. Duplicate phrase disambiguated by caret proximity
        let dup = "威斯普林 and then 威斯普林!";
        let caret_second = utf16_len("威斯普林 and then 威斯普林");
        let r2 = resolved_pasted_range("威斯普林", Some(caret_second), dup).unwrap();
        assert_eq!(r2.location, utf16_len("威斯普林 and then "));

        // 3. CRLF vs LF normalization via caret check
        let crlf_field = "prefix\r\nline1\r\nline2";
        let r3 = resolved_pasted_range("line1\nline2", Some(utf16_len(crlf_field)), crlf_field)
            .unwrap();
        assert_eq!(slice_utf16(crlf_field, r3).unwrap(), "line1\r\nline2");

        // 4. Boundary whitespace trimmed by web editor (field has no outer spaces)
        let trimmed_field = "Whispering";
        let r4 = resolved_pasted_range(" Whispering\n", None, trimmed_field).unwrap();
        assert_eq!(slice_utf16(trimmed_field, r4).unwrap(), "Whispering");

        // 5. Missing text returns None
        assert!(resolved_pasted_range("absent", Some(5), "hello world").is_none());
    }

    #[test]
    fn progressive_anchor_widening_handles_repetitive_prefixes() {
        // Repetitive 16-char markdown indent prefix would fail a fixed 16-char anchor!
        let repeated = "    - item bullet ";
        let baseline = format!("Section A\n{repeated}first\nSection B\n{repeated}请打开威斯普林\nEnd");
        let loc = utf16_len(&format!("Section A\n{repeated}first\nSection B\n{repeated}"));
        let len = utf16_len("请打开威斯普林");
        let range = Utf16Range {
            location: loc,
            length: len,
        };
        let edited = format!("Section A\n{repeated}first\nSection B\n{repeated}请打开Whispering\nEnd");
        let region = extract_dictated_region(&edited, &baseline, range).unwrap();
        assert_eq!(region, "请打开Whispering");

        // Cleared field returns None
        assert!(extract_dictated_region("", &baseline, range).is_none());
    }

    #[test]
    fn keeps_most_words_and_settled_guard_and_denylist() {
        assert!(keeps_most_words(
            "please open whispring client now",
            "please open Whispering client now"
        ));
        assert!(!keeps_most_words(
            "please open whispring client now",
            "completely different sentence typed here"
        ));

        assert!(!is_settled_edit(Duration::from_millis(249), false));
        assert!(is_settled_edit(Duration::from_millis(250), false));
        assert!(!is_settled_edit(Duration::from_millis(399), true));
        assert!(is_settled_edit(Duration::from_millis(400), true));

        for proc in [
            "1Password.exe",
            "C:\\Program Files\\Bitwarden\\bitwarden.exe",
            "CredentialUIBroker.exe",
            "KeePassXC.exe",
        ] {
            assert!(is_sensitive_process_name(proc), "{proc}");
        }
        assert!(!is_sensitive_process_name("Code.exe"));
        assert!(!is_sensitive_process_name("Notepad.exe"));
    }

    #[test]
    fn focus_leave_and_finalize_now_preserve_newly_observed_edits() {
        let baseline = "请打开威斯普林客户端".to_string();
        let pasted_range = Utf16Range {
            location: 0,
            length: utf16_len(&baseline),
        };
        let req = StartObservationRequest {
            paste_id: "paste-1".into(),
            pasted_text: baseline.clone(),
            target_hwnd: 100,
            target_pid: 200,
            effective_pid: None,
            target_process_name: Some("Code.exe".into()),
            recording_id: Some("rec-1".into()),
            applied_auto_rules: vec![],
        };

        // 1. Focus-leave catch-up: edit observed after 250ms grace sleep, stamped at `focus_lost_at`
        let focus_lost_at = Instant::now();
        let mut s_focus = SessionState {
            token: UiaElementToken(1),
            baseline_field_text: baseline.clone(),
            pasted_range,
            original_pasted_text: baseline.clone(),
            latest_intact_field_text: None,
            latest_change_at: None,
            last_poll_at: focus_lost_at,
            end_at: None,
        };
        assert!(!apply_poll_reading(
            &mut s_focus,
            "请打开Whispering客户端".into(),
            focus_lost_at,
        ));
        s_focus.end_at = Some(focus_lost_at + Duration::from_millis(FOCUS_LEAVE_GRACE_MS));
        let ev_focus = build_revision_event(&req, &s_focus, false, false).unwrap();
        assert_eq!(ev_focus.original, "请打开威斯普林客户端");
        assert_eq!(ev_focus.edited, "请打开Whispering客户端");

        // 2. FinalizeNow catch-up (next dictation hotkey): 0ms dwell accepted when explicit_finalize = true
        let now = Instant::now();
        let mut s_fin = SessionState {
            token: UiaElementToken(2),
            baseline_field_text: baseline.clone(),
            pasted_range,
            original_pasted_text: baseline,
            latest_intact_field_text: None,
            latest_change_at: None,
            last_poll_at: now,
            end_at: None,
        };
        assert!(!apply_poll_reading(
            &mut s_fin,
            "请打开Whispering客户端".into(),
            now,
        ));
        s_fin.end_at = Some(now);
        // Non-explicit 0ms dwell is rejected; explicit FinalizeNow accepts it!
        assert!(build_revision_event(&req, &s_fin, false, false).is_none());
        let ev_fin = build_revision_event(&req, &s_fin, false, true).unwrap();
        assert_eq!(ev_fin.edited, "请打开Whispering客户端");
    }
}
