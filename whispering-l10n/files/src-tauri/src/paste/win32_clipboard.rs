//! Dedicated Win32 `HWND_MESSAGE` clipboard-owner thread supporting Delayed Rendering
//! (`WM_RENDERFORMAT` / `WM_RENDERALLFORMATS` / `WM_DESTROYCLIPBOARD`), lossless
//! multi-format `HGLOBAL` snapshot & restoration, atomic ownership verification inside
//! `OpenClipboard`, and Windows Clipboard History / Cloud Clipboard exclusion formats.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Arc;

pub const MAX_FORMAT_BYTES: usize = 16 * 1024 * 1024; // 16 MiB per format
pub const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024; // 32 MiB total

pub const PHASE_IDLE: u8 = 0;
pub const PHASE_ARMED_BEFORE_PASTE: u8 = 1;
pub const PHASE_PASTE_POSTED: u8 = 2;
pub const PHASE_FINALIZED: u8 = 3;

// Standard Win32 clipboard format IDs (kept as u32 constants for cross-platform tests).
pub const CF_TEXT_U32: u32 = 1;
pub const CF_BITMAP_U32: u32 = 2;
pub const CF_METAFILEPICT_U32: u32 = 3;
pub const CF_OEMTEXT_U32: u32 = 7;
pub const CF_DIB_U32: u32 = 8;
pub const CF_PALETTE_U32: u32 = 9;
pub const CF_UNICODETEXT_U32: u32 = 13;
pub const CF_ENHMETAFILE_U32: u32 = 14;
pub const CF_HDROP_U32: u32 = 15;
pub const CF_LOCALE_U32: u32 = 16;
pub const CF_DIBV5_U32: u32 = 17;
pub const CF_OWNERDISPLAY_U32: u32 = 0x0080;
pub const CF_DSPTEXT_U32: u32 = 0x0081;
pub const CF_DSPENHMETAFILE_U32: u32 = 0x008E;
pub const CF_PRIVATEFIRST_U32: u32 = 0x0200;
pub const CF_PRIVATELAST_U32: u32 = 0x02FF;
pub const CF_GDIOBJFIRST_U32: u32 = 0x0300;
pub const CF_GDIOBJLAST_U32: u32 = 0x03FF;

const DENIED_REGISTERED_FORMAT_NAMES: &[&str] = &[
    "DataObject",
    "Ole Private Data",
    "Object Descriptor",
    "Link Source",
    "Link Source Descriptor",
    "Embed Source",
    "Embedded Object",
    "FileContents",
    "FileGroupDescriptor",
    "FileGroupDescriptorW",
    "OwnerLink",
    "Native",
    "ExcludeClipboardContentFromMonitorProcessing",
    "CanIncludeInClipboardHistory",
    "CanUploadToCloudClipboard",
    "Clipboard Viewer Ignore",
    "com.whispering.PasteSession",
];

#[derive(Debug, Clone, Default)]
pub struct ClipboardSnapshot {
    pub was_empty: bool,
    pub formats: Vec<(u32, Vec<u8>)>,
    pub dropped_count: usize,
}

impl ClipboardSnapshot {
    pub fn total_bytes(&self) -> usize {
        self.formats.iter().map(|(_, b)| b.len()).sum()
    }
}

/// Lock-free signal block shared between the `"paste-owner"` `WndProc` thread and the
/// async Tokio `PasteCoordinator`.
pub struct ActiveSessionSignals {
    pub session_id: u64,
    pub phase: AtomicU8,
    pub read_before_command: AtomicBool,
    pub read_after_command: AtomicBool,
    pub destroyed_clipboard: AtomicBool,
    pub render_failed: AtomicBool,
    /// Sequence number captured right after initial `CloseClipboard()` (diagnostic & pre-render check).
    pub armed_seq: AtomicU32,
    /// Diagnostic reader PID from `GetOpenClipboardWindow()` inside `WM_RENDERFORMAT` (0 if anonymous).
    pub reader_pid: AtomicU32,
    pub wake: tokio::sync::Notify,
}

impl ActiveSessionSignals {
    pub fn new(session_id: u64) -> Arc<Self> {
        Arc::new(Self {
            session_id,
            phase: AtomicU8::new(PHASE_IDLE),
            read_before_command: AtomicBool::new(false),
            read_after_command: AtomicBool::new(false),
            destroyed_clipboard: AtomicBool::new(false),
            render_failed: AtomicBool::new(false),
            armed_seq: AtomicU32::new(0),
            reader_pid: AtomicU32::new(0),
            wake: tokio::sync::Notify::new(),
        })
    }
}

/// Encodes UTF-8 text verbatim into NUL-terminated UTF-16LE units (no newline rewriting,
/// preserving 1:1 length parity with Track 4's UIA `pastedRange` substring matcher).
pub fn encode_utf16_nul(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0u16)).collect()
}

/// Pure format allow/deny filter for multi-format clipboard snapshots.
pub fn should_snapshot_format(fmt: u32, registered_name: Option<&str>, has_unicode: bool) -> bool {
    if fmt == CF_UNICODETEXT_U32
        || fmt == CF_LOCALE_U32
        || fmt == CF_DIB_U32
        || fmt == CF_DIBV5_U32
        || fmt == CF_HDROP_U32
    {
        return true;
    }

    if fmt == CF_TEXT_U32 || fmt == CF_OEMTEXT_U32 {
        // Windows synthesizes CF_TEXT/CF_OEMTEXT cleanly from CF_UNICODETEXT.
        return !has_unicode;
    }

    // Never snapshot non-HGLOBAL GDI / display / private handles.
    if fmt == CF_BITMAP_U32
        || fmt == CF_METAFILEPICT_U32
        || fmt == CF_PALETTE_U32
        || fmt == CF_ENHMETAFILE_U32
        || fmt == CF_OWNERDISPLAY_U32
        || (CF_DSPTEXT_U32..=CF_DSPENHMETAFILE_U32).contains(&fmt)
        || (CF_PRIVATEFIRST_U32..=CF_PRIVATELAST_U32).contains(&fmt)
        || (CF_GDIOBJFIRST_U32..=CF_GDIOBJLAST_U32).contains(&fmt)
    {
        return false;
    }

    // Registered formats (>= 0xC000): deny known OLE IStream/IStorage/marker formats.
    if fmt >= 0xC000 {
        let Some(name) = registered_name else {
            return false;
        };
        if name.is_empty() {
            return false;
        }
        return !DENIED_REGISTERED_FORMAT_NAMES
            .iter()
            .any(|denied| denied.eq_ignore_ascii_case(name));
    }

    false
}

/// Pure cap-enforcing accumulator used by snapshot capture and unit tests.
pub fn try_push_snapshot_format(
    snapshot: &mut ClipboardSnapshot,
    total_bytes: &mut usize,
    fmt: u32,
    bytes: Vec<u8>,
) -> bool {
    let size = bytes.len();
    if size == 0 || size > MAX_FORMAT_BYTES || total_bytes.saturating_add(size) > MAX_SNAPSHOT_BYTES
    {
        snapshot.dropped_count += 1;
        return false;
    }
    *total_bytes += size;
    snapshot.formats.push((fmt, bytes));
    true
}

/// Pure ownership gate used inside `OpenClipboard(owner_hwnd)` to verify that our paste
/// session still owns the clipboard (immune to `CloseClipboard()` / ANSI synthesis
/// sequence increments).
pub fn is_session_still_owner(
    destroyed_clipboard: bool,
    owner_matches: bool,
    open_session_id: Option<u64>,
    expected_session_id: u64,
) -> bool {
    !destroyed_clipboard && owner_matches && open_session_id == Some(expected_session_id)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::ptr::{null, null_mut};
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::sync::{Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use tokio::sync::oneshot;
    use windows_sys::Win32::Foundation::{
        GetLastError, GlobalFree, SetLastError, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, WPARAM,
    };
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
        GetClipboardFormatNameW, GetClipboardOwner, GetClipboardSequenceNumber,
        GetOpenClipboardWindow, IsClipboardFormatAvailable, OpenClipboard,
        RegisterClipboardFormatW, SetClipboardData,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
    };
    use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        GetWindowThreadProcessId, PostMessageW, PostQuitMessage, RegisterClassExW,
        TranslateMessage, HWND_MESSAGE, MSG, WM_APP, WM_DESTROYCLIPBOARD, WM_RENDERALLFORMATS,
        WM_RENDERFORMAT, WNDCLASSEXW,
    };

    const WM_APP_CMD: u32 = WM_APP + 11;
    const OPEN_CLIPBOARD_MAX_ATTEMPTS: usize = 10;
    const OPEN_CLIPBOARD_RETRY_MS: u64 = 15;

    #[derive(Clone, Copy)]
    struct ClipboardFormats {
        exclude_monitor: u32,
        can_include_history: u32,
        can_upload_cloud: u32,
        paste_session: u32,
    }

    static FORMATS: OnceLock<ClipboardFormats> = OnceLock::new();

    fn register_format(name: &str) -> u32 {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
    }

    fn clipboard_formats() -> ClipboardFormats {
        *FORMATS.get_or_init(|| ClipboardFormats {
            exclude_monitor: register_format("ExcludeClipboardContentFromMonitorProcessing"),
            can_include_history: register_format("CanIncludeInClipboardHistory"),
            can_upload_cloud: register_format("CanUploadToCloudClipboard"),
            paste_session: register_format("com.whispering.PasteSession"),
        })
    }

    struct ActivePaste {
        utf16: Vec<u16>,
        signals: Arc<ActiveSessionSignals>,
    }

    struct PendingRestore {
        session_id: u64,
        snapshot: ClipboardSnapshot,
    }

    // Separate thread-locals prevent RefCell double-borrow panics when synchronous Win32
    // messages (WM_DESTROYCLIPBOARD / WM_RENDERFORMAT) fire inside EmptyClipboard() or commands.
    thread_local! {
        static IN_SELF_EMPTY: Cell<bool> = const { Cell::new(false) };
        static ACTIVE_PASTE: RefCell<Option<ActivePaste>> = const { RefCell::new(None) };
        static PENDING_RESTORE: RefCell<Option<PendingRestore>> = const { RefCell::new(None) };
        static CMD_RX: RefCell<Option<Receiver<OwnerCmd>>> = const { RefCell::new(None) };
    }

    pub struct ArmedSession {
        pub signals: Arc<ActiveSessionSignals>,
        pub snapshot: ClipboardSnapshot,
    }

    enum OwnerCmd {
        SnapshotAndArm {
            session_id: u64,
            utf16: Vec<u16>,
            restore_clipboard: bool,
            verify_delivery: bool,
            reply: oneshot::Sender<Result<ArmedSession, String>>,
        },
        StagePendingRestore {
            session_id: u64,
            snapshot: ClipboardSnapshot,
        },
        RestoreSnapshot {
            session_id: u64,
            snapshot: ClipboardSnapshot,
            reply: oneshot::Sender<Result<bool, String>>,
        },
        MaterializeNormal {
            session_id: u64,
            utf16: Vec<u16>,
            require_ownership: bool,
            reply: oneshot::Sender<Result<bool, String>>,
        },
        Shutdown {
            reply: mpsc::Sender<()>,
        },
    }

    struct GlobalUnlockGuard(HGLOBAL);
    impl Drop for GlobalUnlockGuard {
        fn drop(&mut self) {
            unsafe {
                GlobalUnlock(self.0);
            }
        }
    }

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }

    unsafe fn open_clipboard_retry(hwnd: HWND) -> Result<ClipboardGuard, String> {
        for attempt in 0..OPEN_CLIPBOARD_MAX_ATTEMPTS {
            if OpenClipboard(hwnd) != 0 {
                return Ok(ClipboardGuard);
            }
            if attempt + 1 < OPEN_CLIPBOARD_MAX_ATTEMPTS {
                thread::sleep(Duration::from_millis(OPEN_CLIPBOARD_RETRY_MS));
            }
        }
        Err(format!(
            "OpenClipboard failed after {OPEN_CLIPBOARD_MAX_ATTEMPTS} attempts (win32 error {})",
            GetLastError()
        ))
    }

    /// Calls `EmptyClipboard()` bracketed by `IN_SELF_EMPTY = true` so the synchronous
    /// `WM_DESTROYCLIPBOARD` notification sent to our own `owner_hwnd` never sets
    /// `destroyed_clipboard`.
    unsafe fn empty_clipboard_self() -> Result<(), String> {
        struct ResetSelfEmpty;
        impl Drop for ResetSelfEmpty {
            fn drop(&mut self) {
                IN_SELF_EMPTY.set(false);
            }
        }
        IN_SELF_EMPTY.set(true);
        let _reset = ResetSelfEmpty;
        if EmptyClipboard() == 0 {
            return Err(format!(
                "EmptyClipboard failed (win32 error {})",
                GetLastError()
            ));
        }
        Ok(())
    }

    unsafe fn alloc_hglobal_bytes(bytes: &[u8]) -> Result<HGLOBAL, String> {
        let alloc_len = bytes.len().max(1);
        let hmem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, alloc_len);
        if hmem.is_null() {
            return Err(format!(
                "GlobalAlloc({alloc_len}) failed (win32 error {})",
                GetLastError()
            ));
        }
        let ptr = GlobalLock(hmem);
        if ptr.is_null() {
            let err = GetLastError();
            GlobalFree(hmem);
            return Err(format!("GlobalLock failed (win32 error {err})"));
        }
        if !bytes.is_empty() {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
        }
        GlobalUnlock(hmem);
        Ok(hmem)
    }

    unsafe fn alloc_hglobal_utf16(utf16: &[u16]) -> Result<HGLOBAL, String> {
        let byte_len = utf16.len() * std::mem::size_of::<u16>();
        let bytes = std::slice::from_raw_parts(utf16.as_ptr().cast::<u8>(), byte_len);
        alloc_hglobal_bytes(bytes)
    }

    unsafe fn set_clipboard_bytes(fmt: u32, bytes: &[u8]) -> Result<(), String> {
        if fmt == 0 {
            return Ok(());
        }
        let hmem = alloc_hglobal_bytes(bytes)?;
        if SetClipboardData(fmt, hmem as HANDLE).is_null() {
            let err = GetLastError();
            // Caller retains ownership when SetClipboardData fails.
            GlobalFree(hmem);
            return Err(format!(
                "SetClipboardData(fmt={fmt}) failed (win32 error {err})"
            ));
        }
        Ok(())
    }

    unsafe fn set_exclusion_formats(fmts: ClipboardFormats) {
        let dword_one = 1u32.to_le_bytes();
        let dword_zero = 0u32.to_le_bytes();
        let _ = set_clipboard_bytes(fmts.exclude_monitor, &dword_one);
        let _ = set_clipboard_bytes(fmts.can_include_history, &dword_zero);
        let _ = set_clipboard_bytes(fmts.can_upload_cloud, &dword_zero);
    }

    unsafe fn read_paste_session_id_while_open() -> Option<u64> {
        let fmt = clipboard_formats().paste_session;
        if fmt == 0 || IsClipboardFormatAvailable(fmt) == 0 {
            return None;
        }
        let hmem = GetClipboardData(fmt) as HGLOBAL;
        if hmem.is_null() {
            return None;
        }
        let size = GlobalSize(hmem);
        if size < std::mem::size_of::<u64>() {
            return None;
        }
        let ptr = GlobalLock(hmem);
        if ptr.is_null() {
            return None;
        }
        let _unlock = GlobalUnlockGuard(hmem);
        let mut raw = [0u8; 8];
        std::ptr::copy_nonoverlapping(ptr.cast::<u8>(), raw.as_mut_ptr(), 8);
        Some(u64::from_le_bytes(raw))
    }

    unsafe fn query_format_name(fmt: u32) -> Option<String> {
        if fmt < 0xC000 {
            return None;
        }
        let mut buf = [0u16; 256];
        let len = GetClipboardFormatNameW(fmt, buf.as_mut_ptr(), buf.len() as i32);
        if len <= 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }

    unsafe fn copy_hglobal_format(fmt: u32) -> Option<Vec<u8>> {
        let hmem = GetClipboardData(fmt) as HGLOBAL;
        if hmem.is_null() {
            return None;
        }
        let size = GlobalSize(hmem);
        if size == 0 || size > MAX_FORMAT_BYTES {
            return None;
        }
        let ptr = GlobalLock(hmem);
        if ptr.is_null() {
            return None;
        }
        let _unlock = GlobalUnlockGuard(hmem);
        let slice = std::slice::from_raw_parts(ptr.cast::<u8>(), size);
        Some(slice.to_vec())
    }

    unsafe fn capture_snapshot_while_open() -> ClipboardSnapshot {
        let mut enumerated = Vec::new();
        let mut fmt = EnumClipboardFormats(0);
        while fmt != 0 {
            enumerated.push(fmt);
            fmt = EnumClipboardFormats(fmt);
        }

        if enumerated.is_empty() {
            return ClipboardSnapshot {
                was_empty: true,
                formats: Vec::new(),
                dropped_count: 0,
            };
        }

        let has_unicode = enumerated.contains(&CF_UNICODETEXT_U32);
        let has_bitmap = enumerated.contains(&CF_BITMAP_U32);
        let has_dib = enumerated.contains(&CF_DIB_U32) || enumerated.contains(&CF_DIBV5_U32);

        let mut snapshot = ClipboardSnapshot {
            was_empty: false,
            formats: Vec::new(),
            dropped_count: 0,
        };
        let mut total_bytes: usize = 0;

        for fmt in enumerated {
            let name = query_format_name(fmt);
            if !should_snapshot_format(fmt, name.as_deref(), has_unicode) {
                continue;
            }
            if let Some(bytes) = copy_hglobal_format(fmt) {
                try_push_snapshot_format(&mut snapshot, &mut total_bytes, fmt, bytes);
            } else {
                snapshot.dropped_count += 1;
            }
        }

        // Preserve screenshots from tools that only publish HBITMAP via Windows' CF_DIB synthesis.
        if has_bitmap && !has_dib && IsClipboardFormatAvailable(CF_DIB_U32) != 0 {
            if let Some(bytes) = copy_hglobal_format(CF_DIB_U32) {
                try_push_snapshot_format(&mut snapshot, &mut total_bytes, CF_DIB_U32, bytes);
            }
        }

        snapshot
    }

    unsafe fn query_open_clipboard_pid() -> u32 {
        let open_hwnd = GetOpenClipboardWindow();
        if open_hwnd.is_null() {
            return 0;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(open_hwnd, &mut pid);
        pid
    }

    unsafe fn handle_snapshot_and_arm(
        hwnd: HWND,
        session_id: u64,
        utf16: Vec<u16>,
        restore_clipboard: bool,
        verify_delivery: bool,
    ) -> Result<ArmedSession, String> {
        // Clear previous active state BEFORE calling EmptyClipboard() so self-emptying
        // never poisons any session's destroyed_clipboard flag.
        ACTIVE_PASTE.with_borrow_mut(|slot| *slot = None);
        PENDING_RESTORE.with_borrow_mut(|slot| *slot = None);

        let fmts = clipboard_formats();
        let signals = ActiveSessionSignals::new(session_id);

        let snapshot = {
            let _clip = open_clipboard_retry(hwnd)?;
            let snapshot = if restore_clipboard {
                capture_snapshot_while_open()
            } else {
                ClipboardSnapshot::default()
            };

            empty_clipboard_self()?;

            if verify_delivery {
                // CRITICAL WIN32 RULE: SetClipboardData(fmt, NULL) returns NULL on BOTH
                // success and failure. Reset GetLastError(0) first and verify both error and
                // format availability while clipboard is open.
                SetLastError(0);
                let _ = SetClipboardData(CF_UNICODETEXT as u32, null_mut());
                let err = GetLastError();
                if err != 0 || IsClipboardFormatAvailable(CF_UNICODETEXT as u32) == 0 {
                    return Err(format!(
                        "Delayed SetClipboardData(CF_UNICODETEXT, NULL) failed (win32 error {err})"
                    ));
                }
            } else {
                let hmem = alloc_hglobal_utf16(&utf16)?;
                if SetClipboardData(CF_UNICODETEXT as u32, hmem as HANDLE).is_null() {
                    let err = GetLastError();
                    GlobalFree(hmem);
                    return Err(format!(
                        "Eager SetClipboardData(CF_UNICODETEXT) failed (win32 error {err})"
                    ));
                }
            }

            // Always tag our session ID eagerly so atomic OpenClipboard ownership checks
            // never read CF_UNICODETEXT or satisfy our own delayed-render promise.
            set_clipboard_bytes(fmts.paste_session, &session_id.to_le_bytes())?;

            // Only attach Win+V/cloud/monitor exclusion formats when restoring clipboard.
            // When restore_clipboard == false, omit them on initial arming (#19 trim) so
            // dictated text naturally enters Win+V without re-opening the clipboard later.
            if restore_clipboard {
                set_exclusion_formats(fmts);
            }

            // Publish active paste & phase BEFORE `_clip` drops (`CloseClipboard()`) so any
            // immediate/synchronous WM_RENDERFORMAT or WM_DESTROYCLIPBOARD observes valid state (#44 MF-6).
            signals
                .phase
                .store(PHASE_ARMED_BEFORE_PASTE, Ordering::Release);
            ACTIVE_PASTE.with_borrow_mut(|slot| {
                *slot = Some(ActivePaste {
                    utf16,
                    signals: Arc::clone(&signals),
                });
            });

            snapshot
        };

        signals
            .armed_seq
            .store(GetClipboardSequenceNumber(), Ordering::Release);

        Ok(ArmedSession { signals, snapshot })
    }

    unsafe fn handle_restore_snapshot(
        hwnd: HWND,
        session_id: u64,
        snapshot: ClipboardSnapshot,
    ) -> Result<bool, String> {
        PENDING_RESTORE.with_borrow_mut(|slot| {
            if slot.as_ref().is_some_and(|p| p.session_id == session_id) {
                *slot = None;
            }
        });

        let destroyed = ACTIVE_PASTE.with_borrow(|slot| {
            slot.as_ref()
                .filter(|a| a.signals.session_id == session_id)
                .map(|a| a.signals.destroyed_clipboard.load(Ordering::Acquire))
                .unwrap_or(false)
        });
        if destroyed {
            return Ok(false);
        }

        let _clip = open_clipboard_retry(hwnd)?;
        let destroyed_now = ACTIVE_PASTE.with_borrow(|slot| {
            slot.as_ref()
                .filter(|a| a.signals.session_id == session_id)
                .map(|a| a.signals.destroyed_clipboard.load(Ordering::Acquire))
                .unwrap_or(false)
        });
        let owner_matches = GetClipboardOwner() == hwnd;
        let open_session = read_paste_session_id_while_open();

        if !is_session_still_owner(destroyed_now, owner_matches, open_session, session_id) {
            return Ok(false);
        }

        ACTIVE_PASTE.with_borrow_mut(|slot| {
            if slot.as_ref().is_some_and(|a| a.signals.session_id == session_id) {
                *slot = None;
            }
        });

        empty_clipboard_self()?;

        if !snapshot.was_empty && !snapshot.formats.is_empty() {
            for (fmt, bytes) in &snapshot.formats {
                if let Err(e) = set_clipboard_bytes(*fmt, bytes) {
                    log::warn!("[paste] failed restoring clipboard format {fmt}: {e}");
                }
            }
            // Attach exclusion formats during restore so Win+V never records a duplicate
            // copy of the user's pre-dictation clipboard item.
            set_exclusion_formats(clipboard_formats());
        }

        Ok(true)
    }

    unsafe fn handle_materialize_normal(
        hwnd: HWND,
        session_id: u64,
        utf16: Vec<u16>,
        require_ownership: bool,
    ) -> Result<bool, String> {
        let _clip = open_clipboard_retry(hwnd)?;

        if require_ownership {
            let destroyed_now = ACTIVE_PASTE.with_borrow(|slot| {
                slot.as_ref()
                    .filter(|a| a.signals.session_id == session_id)
                    .map(|a| a.signals.destroyed_clipboard.load(Ordering::Acquire))
                    .unwrap_or(false)
            });
            let owner_matches = GetClipboardOwner() == hwnd;
            let open_session = read_paste_session_id_while_open();
            if !is_session_still_owner(destroyed_now, owner_matches, open_session, session_id) {
                return Ok(false);
            }
        }

        ACTIVE_PASTE.with_borrow_mut(|slot| {
            if !require_ownership || slot.as_ref().is_some_and(|a| a.signals.session_id == session_id)
            {
                *slot = None;
            }
        });
        PENDING_RESTORE.with_borrow_mut(|slot| {
            if !require_ownership || slot.as_ref().is_some_and(|p| p.session_id == session_id) {
                *slot = None;
            }
        });

        empty_clipboard_self()?;

        // Materialize as a normal user-visible clipboard entry (NO Win+V exclusion flags).
        let hmem = alloc_hglobal_utf16(&utf16)?;
        if SetClipboardData(CF_UNICODETEXT as u32, hmem as HANDLE).is_null() {
            let err = GetLastError();
            GlobalFree(hmem);
            return Err(format!(
                "Materialize SetClipboardData(CF_UNICODETEXT) failed (win32 error {err})"
            ));
        }

        Ok(true)
    }

    unsafe fn flush_before_shutdown(hwnd: HWND) {
        if let Some(pending) = PENDING_RESTORE.with_borrow_mut(|slot| slot.take()) {
            let _ = handle_restore_snapshot(hwnd, pending.session_id, pending.snapshot);
            return;
        }
        let unrendered = ACTIVE_PASTE.with_borrow(|slot| {
            slot.as_ref().and_then(|a| {
                let rendered = a.signals.read_after_command.load(Ordering::Acquire)
                    || a.signals.read_before_command.load(Ordering::Acquire);
                if !rendered && !a.signals.destroyed_clipboard.load(Ordering::Acquire) {
                    Some((a.signals.session_id, a.utf16.clone()))
                } else {
                    None
                }
            })
        });
        if let Some((sid, utf16)) = unrendered {
            let _ = handle_materialize_normal(hwnd, sid, utf16, true);
        }
    }

    unsafe fn drain_commands(hwnd: HWND) {
        loop {
            let cmd = CMD_RX.with_borrow(|slot| slot.as_ref().and_then(|rx| rx.try_recv().ok()));
            let Some(cmd) = cmd else {
                break;
            };
            match cmd {
                OwnerCmd::SnapshotAndArm {
                    session_id,
                    utf16,
                    restore_clipboard,
                    verify_delivery,
                    reply,
                } => {
                    let res = handle_snapshot_and_arm(
                        hwnd,
                        session_id,
                        utf16,
                        restore_clipboard,
                        verify_delivery,
                    );
                    let _ = reply.send(res);
                }
                OwnerCmd::StagePendingRestore {
                    session_id,
                    snapshot,
                } => {
                    PENDING_RESTORE.with_borrow_mut(|slot| {
                        *slot = Some(PendingRestore {
                            session_id,
                            snapshot,
                        });
                    });
                }
                OwnerCmd::RestoreSnapshot {
                    session_id,
                    snapshot,
                    reply,
                } => {
                    let res = handle_restore_snapshot(hwnd, session_id, snapshot);
                    let _ = reply.send(res);
                }
                OwnerCmd::MaterializeNormal {
                    session_id,
                    utf16,
                    require_ownership,
                    reply,
                } => {
                    let res =
                        handle_materialize_normal(hwnd, session_id, utf16, require_ownership);
                    let _ = reply.send(res);
                }
                OwnerCmd::Shutdown { reply } => {
                    flush_before_shutdown(hwnd);
                    ACTIVE_PASTE.with_borrow_mut(|slot| *slot = None);
                    PENDING_RESTORE.with_borrow_mut(|slot| *slot = None);
                    DestroyWindow(hwnd);
                    PostQuitMessage(0);
                    let _ = reply.send(());
                    break;
                }
            }
        }
    }

    unsafe extern "system" fn owner_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_RENDERFORMAT => {
                let fmt = wparam as u32;
                if fmt == CF_UNICODETEXT as u32 {
                    // Clone payload & Arc before Win32 calls so no RefCell borrow is held across FFI.
                    let active_info = ACTIVE_PASTE.with_borrow(|slot| {
                        slot.as_ref()
                            .map(|a| (a.utf16.clone(), Arc::clone(&a.signals)))
                    });
                    if let Some((utf16, signals)) = active_info {
                        let reader_pid = query_open_clipboard_pid();
                        if reader_pid != 0 {
                            signals.reader_pid.store(reader_pid, Ordering::Relaxed);
                        }
                        match alloc_hglobal_utf16(&utf16) {
                            Ok(hmem) => {
                                // CRITICAL WIN32 RULE: Caller already holds clipboard open.
                                // NEVER call OpenClipboard() or EmptyClipboard() inside WM_RENDERFORMAT.
                                if SetClipboardData(CF_UNICODETEXT as u32, hmem as HANDLE).is_null()
                                {
                                    GlobalFree(hmem);
                                    signals.render_failed.store(true, Ordering::Release);
                                } else {
                                    match signals.phase.load(Ordering::Acquire) {
                                        PHASE_ARMED_BEFORE_PASTE => {
                                            signals
                                                .read_before_command
                                                .store(true, Ordering::Release);
                                        }
                                        PHASE_PASTE_POSTED => {
                                            signals
                                                .read_after_command
                                                .store(true, Ordering::Release);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            Err(_) => {
                                signals.render_failed.store(true, Ordering::Release);
                            }
                        }
                        signals.wake.notify_waiters();
                    }
                }
                return 0;
            }
            WM_RENDERALLFORMATS => {
                // CRITICAL WIN32 RULE: MUST call OpenClipboard/CloseClipboard, NEVER EmptyClipboard.
                let active_info = ACTIVE_PASTE.with_borrow(|slot| {
                    slot.as_ref()
                        .map(|a| (a.utf16.clone(), Arc::clone(&a.signals)))
                });
                if let Some((utf16, signals)) = active_info {
                    if !signals.destroyed_clipboard.load(Ordering::Acquire)
                        && GetClipboardOwner() == hwnd
                        && OpenClipboard(hwnd) != 0
                    {
                        let _clip = ClipboardGuard;
                        if read_paste_session_id_while_open() == Some(signals.session_id) {
                            if let Ok(hmem) = alloc_hglobal_utf16(&utf16) {
                                if SetClipboardData(CF_UNICODETEXT as u32, hmem as HANDLE).is_null()
                                {
                                    GlobalFree(hmem);
                                }
                            }
                        }
                    }
                }
                return 0;
            }
            WM_DESTROYCLIPBOARD => {
                if IN_SELF_EMPTY.get() {
                    return 0;
                }
                let signals = ACTIVE_PASTE
                    .with_borrow(|slot| slot.as_ref().map(|a| Arc::clone(&a.signals)));
                if let Some(signals) = signals {
                    signals.destroyed_clipboard.store(true, Ordering::Release);
                    signals.wake.notify_waiters();
                }
                return 0;
            }
            WM_APP_CMD => {
                drain_commands(hwnd);
                return 0;
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub struct ClipboardOwnerClient {
        hwnd: isize,
        tx: Sender<OwnerCmd>,
        thread: Mutex<Option<JoinHandle<()>>>,
    }

    impl ClipboardOwnerClient {
        pub fn start() -> Result<Self, String> {
            let (tx, rx) = mpsc::channel::<OwnerCmd>();
            let (ready_tx, ready_rx) = mpsc::channel::<Result<isize, String>>();

            let handle = thread::Builder::new()
                .name("paste-owner".to_string())
                .spawn(move || unsafe {
                    let hinstance = GetModuleHandleW(null());
                    let class_name: Vec<u16> = "WhisperingPasteClipboardOwner\0"
                        .encode_utf16()
                        .collect();

                    let wc = WNDCLASSEXW {
                        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                        style: 0,
                        lpfnWndProc: Some(owner_wnd_proc),
                        cbClsExtra: 0,
                        cbWndExtra: 0,
                        hInstance: hinstance,
                        hIcon: null_mut(),
                        hCursor: null_mut(),
                        hbrBackground: null_mut(),
                        lpszMenuName: null(),
                        lpszClassName: class_name.as_ptr(),
                        hIconSm: null_mut(),
                    };

                    // Ignore ERROR_CLASS_ALREADY_EXISTS across restarts/tests in same process.
                    let _ = RegisterClassExW(&wc);

                    let hwnd = CreateWindowExW(
                        0,
                        class_name.as_ptr(),
                        null(),
                        0,
                        0,
                        0,
                        0,
                        0,
                        HWND_MESSAGE,
                        null_mut(),
                        hinstance,
                        null(),
                    );
                    if hwnd.is_null() {
                        let _ = ready_tx.send(Err(format!(
                            "CreateWindowExW(HWND_MESSAGE) failed (win32 error {})",
                            GetLastError()
                        )));
                        return;
                    }

                    // Ensure clipboard formats are registered once on startup.
                    let _ = clipboard_formats();

                    CMD_RX.with_borrow_mut(|slot| *slot = Some(rx));
                    let _ = ready_tx.send(Ok(hwnd as isize));

                    let mut msg: MSG = std::mem::zeroed();
                    while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }

                    CMD_RX.with_borrow_mut(|slot| *slot = None);
                    ACTIVE_PASTE.with_borrow_mut(|slot| *slot = None);
                    PENDING_RESTORE.with_borrow_mut(|slot| *slot = None);
                })
                .map_err(|e| format!("Failed to spawn paste-owner thread: {e}"))?;

            let hwnd = ready_rx
                .recv()
                .map_err(|e| format!("paste-owner startup channel closed: {e}"))??;

            Ok(Self {
                hwnd,
                tx,
                thread: Mutex::new(Some(handle)),
            })
        }

        fn post_cmd(&self, cmd: OwnerCmd) -> Result<(), String> {
            self.tx
                .send(cmd)
                .map_err(|e| format!("paste-owner channel send failed: {e}"))?;
            if unsafe { PostMessageW(self.hwnd as HWND, WM_APP_CMD, 0, 0) } == 0 {
                return Err(format!(
                    "PostMessageW(WM_APP_CMD) failed (win32 error {})",
                    unsafe { GetLastError() }
                ));
            }
            Ok(())
        }

        pub async fn snapshot_and_arm(
            &self,
            session_id: u64,
            utf16: Vec<u16>,
            restore_clipboard: bool,
            verify_delivery: bool,
        ) -> Result<ArmedSession, String> {
            let (reply_tx, reply_rx) = oneshot::channel();
            self.post_cmd(OwnerCmd::SnapshotAndArm {
                session_id,
                utf16,
                restore_clipboard,
                verify_delivery,
                reply: reply_tx,
            })?;
            reply_rx
                .await
                .map_err(|e| format!("paste-owner SnapshotAndArm reply dropped: {e}"))?
        }

        pub fn stage_pending_restore(&self, session_id: u64, snapshot: ClipboardSnapshot) {
            let _ = self.post_cmd(OwnerCmd::StagePendingRestore {
                session_id,
                snapshot,
            });
        }

        pub async fn restore_snapshot(
            &self,
            session_id: u64,
            snapshot: ClipboardSnapshot,
        ) -> Result<bool, String> {
            let (reply_tx, reply_rx) = oneshot::channel();
            self.post_cmd(OwnerCmd::RestoreSnapshot {
                session_id,
                snapshot,
                reply: reply_tx,
            })?;
            reply_rx
                .await
                .map_err(|e| format!("paste-owner RestoreSnapshot reply dropped: {e}"))?
        }

        pub async fn materialize_normal(
            &self,
            session_id: u64,
            utf16: Vec<u16>,
            require_ownership: bool,
        ) -> Result<bool, String> {
            let (reply_tx, reply_rx) = oneshot::channel();
            self.post_cmd(OwnerCmd::MaterializeNormal {
                session_id,
                utf16,
                require_ownership,
                reply: reply_tx,
            })?;
            reply_rx
                .await
                .map_err(|e| format!("paste-owner MaterializeNormal reply dropped: {e}"))?
        }

        pub fn shutdown(&self) {
            let (reply_tx, reply_rx) = mpsc::channel();
            if self.post_cmd(OwnerCmd::Shutdown { reply: reply_tx }).is_ok() {
                let _ = reply_rx.recv_timeout(Duration::from_millis(500));
            }
            if let Ok(mut guard) = self.thread.lock() {
                if let Some(handle) = guard.take() {
                    let _ = handle.join();
                }
            }
        }
    }
}

#[cfg(windows)]
pub use imp::{ArmedSession, ClipboardOwnerClient};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_filter_skips_gdi_and_ole_formats() {
        // Allowed standard HGLOBAL formats
        assert!(should_snapshot_format(CF_UNICODETEXT_U32, None, true));
        assert!(should_snapshot_format(CF_DIB_U32, None, true));
        assert!(should_snapshot_format(CF_DIBV5_U32, None, true));
        assert!(should_snapshot_format(CF_HDROP_U32, None, true));
        assert!(should_snapshot_format(CF_LOCALE_U32, None, true));

        // CF_TEXT / CF_OEMTEXT skipped when CF_UNICODETEXT is present, kept otherwise
        assert!(!should_snapshot_format(CF_TEXT_U32, None, true));
        assert!(!should_snapshot_format(CF_OEMTEXT_U32, None, true));
        assert!(should_snapshot_format(CF_TEXT_U32, None, false));
        assert!(should_snapshot_format(CF_OEMTEXT_U32, None, false));

        // Non-HGLOBAL / GDI / Private formats ALWAYS skipped
        for fmt in [
            CF_BITMAP_U32,
            CF_METAFILEPICT_U32,
            CF_PALETTE_U32,
            CF_ENHMETAFILE_U32,
            CF_OWNERDISPLAY_U32,
            CF_DSPTEXT_U32,
            CF_PRIVATEFIRST_U32,
            CF_GDIOBJFIRST_U32,
        ] {
            assert!(!should_snapshot_format(fmt, None, false));
        }

        // Registered formats: allow rich content, deny OLE IStream & exclusion markers
        assert!(should_snapshot_format(0xC001, Some("HTML Format"), true));
        assert!(should_snapshot_format(0xC002, Some("PNG"), true));
        assert!(should_snapshot_format(
            0xC003,
            Some("Preferred DropEffect"),
            true
        ));
        assert!(!should_snapshot_format(0xC004, Some("DataObject"), true));
        assert!(!should_snapshot_format(0xC005, Some("FileContents"), true));
        assert!(!should_snapshot_format(
            0xC006,
            Some("CanIncludeInClipboardHistory"),
            true
        ));
        assert!(!should_snapshot_format(
            0xC007,
            Some("com.whispering.PasteSession"),
            true
        ));
        assert!(!should_snapshot_format(0xC008, None, true));
    }

    #[test]
    fn snapshot_enforces_per_format_and_total_byte_caps() {
        let mut snap = ClipboardSnapshot::default();
        let mut total = 0usize;

        // Oversized single format (>16 MiB) rejected without preventing smaller companion formats
        assert!(!try_push_snapshot_format(
            &mut snap,
            &mut total,
            0xC010,
            vec![1u8; MAX_FORMAT_BYTES + 1]
        ));
        assert_eq!(snap.dropped_count, 1);

        // Two 16 MiB formats fit within 32 MiB cap
        assert!(try_push_snapshot_format(
            &mut snap,
            &mut total,
            CF_DIB_U32,
            vec![2u8; MAX_FORMAT_BYTES]
        ));
        assert!(try_push_snapshot_format(
            &mut snap,
            &mut total,
            0xC011,
            vec![3u8; MAX_FORMAT_BYTES]
        ));
        assert_eq!(snap.total_bytes(), MAX_SNAPSHOT_BYTES);

        // Any further byte exceeds 32 MiB total cap
        assert!(!try_push_snapshot_format(
            &mut snap,
            &mut total,
            CF_UNICODETEXT_U32,
            vec![4u8; 4]
        ));
        assert_eq!(snap.dropped_count, 2);
    }

    #[test]
    fn atomic_ownership_guard_handles_post_render_and_external_overwrite() {
        // Still owned even if clipboard sequence incremented after WM_RENDERFORMAT/CloseClipboard
        assert!(is_session_still_owner(false, true, Some(42), 42));
        // Aborts on WM_DESTROYCLIPBOARD
        assert!(!is_session_still_owner(true, true, Some(42), 42));
        // Aborts on owner HWND mismatch
        assert!(!is_session_still_owner(false, false, Some(42), 42));
        // Aborts on missing or mismatched session ID
        assert!(!is_session_still_owner(false, true, None, 42));
        assert!(!is_session_still_owner(false, true, Some(99), 42));
    }

    #[test]
    fn utf16_encoding_preserves_verbatim_text() {
        let sample = "你好\n🚀\r\nOpus 5.5";
        let encoded = encode_utf16_nul(sample);
        assert_eq!(encoded.last(), Some(&0u16));
        let decoded = String::from_utf16(&encoded[..encoded.len() - 1]).unwrap();
        assert_eq!(decoded, sample);
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "mutates interactive desktop session clipboard"]
    async fn win32_delayed_render_roundtrip() {
        use windows_sys::Win32::Foundation::GlobalFree;
        use windows_sys::Win32::System::DataExchange::{
            CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard,
            RegisterClipboardFormatW, SetClipboardData,
        };
        use windows_sys::Win32::System::Memory::{
            GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
        };

        let owner = ClipboardOwnerClient::start().expect("start paste-owner");
        let custom_name: Vec<u16> = "WhisperingTestFormat\0".encode_utf16().collect();
        let custom_fmt = unsafe { RegisterClipboardFormatW(custom_name.as_ptr()) };
        assert_ne!(custom_fmt, 0);

        let orig_text = "original-clipboard-测试";
        let orig_utf16 = encode_utf16_nul(orig_text);
        let orig_custom = b"binary-payload-12345".to_vec();

        // Seed clipboard with multi-format content
        unsafe {
            assert_ne!(OpenClipboard(std::ptr::null_mut()), 0);
            assert_ne!(EmptyClipboard(), 0);
            let h_text = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, orig_utf16.len() * 2);
            let p_text = GlobalLock(h_text);
            std::ptr::copy_nonoverlapping(
                orig_utf16.as_ptr().cast::<u8>(),
                p_text.cast::<u8>(),
                orig_utf16.len() * 2,
            );
            GlobalUnlock(h_text);
            if SetClipboardData(CF_UNICODETEXT_U32, h_text).is_null() {
                GlobalFree(h_text);
                panic!("failed seeding CF_UNICODETEXT");
            }
            let h_custom = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, orig_custom.len());
            let p_custom = GlobalLock(h_custom);
            std::ptr::copy_nonoverlapping(
                orig_custom.as_ptr(),
                p_custom.cast::<u8>(),
                orig_custom.len(),
            );
            GlobalUnlock(h_custom);
            if SetClipboardData(custom_fmt, h_custom).is_null() {
                GlobalFree(h_custom);
                panic!("failed seeding custom format");
            }
            CloseClipboard();
        }

        // Arm delayed-render session
        let dictated = "语音听写测试文本";
        let armed = owner
            .snapshot_and_arm(101, encode_utf16_nul(dictated), true, true)
            .await
            .expect("arm delayed paste");
        armed
            .signals
            .phase
            .store(PHASE_PASTE_POSTED, Ordering::Release);

        // Simulate target app reading CF_UNICODETEXT + closing clipboard
        let read_text = tokio::task::spawn_blocking(move || unsafe {
            assert_ne!(OpenClipboard(std::ptr::null_mut()), 0);
            let h = GetClipboardData(CF_UNICODETEXT_U32);
            assert!(!h.is_null());
            let sz = GlobalSize(h);
            let ptr = GlobalLock(h);
            let u16s = std::slice::from_raw_parts(ptr.cast::<u16>(), sz / 2);
            let nul = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
            let s = String::from_utf16(&u16s[..nul]).unwrap();
            GlobalUnlock(h);
            CloseClipboard();
            s
        })
        .await
        .unwrap();

        assert_eq!(read_text, dictated);
        assert!(armed.signals.read_after_command.load(Ordering::Acquire));
        assert!(!armed.signals.destroyed_clipboard.load(Ordering::Acquire));

        // Restore must succeed even after target CloseClipboard() bumped sequence counter
        let restored = owner
            .restore_snapshot(101, armed.snapshot)
            .await
            .expect("restore snapshot");
        assert!(restored);

        // Verify both original formats restored bit-for-bit
        let (restored_text, restored_custom) = tokio::task::spawn_blocking(move || unsafe {
            assert_ne!(OpenClipboard(std::ptr::null_mut()), 0);
            let h_t = GetClipboardData(CF_UNICODETEXT_U32);
            let sz_t = GlobalSize(h_t);
            let p_t = GlobalLock(h_t);
            let u16s = std::slice::from_raw_parts(p_t.cast::<u16>(), sz_t / 2);
            let nul = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
            let s = String::from_utf16(&u16s[..nul]).unwrap();
            GlobalUnlock(h_t);

            let h_c = GetClipboardData(custom_fmt);
            let sz_c = GlobalSize(h_c);
            let p_c = GlobalLock(h_c);
            let bytes = std::slice::from_raw_parts(p_c.cast::<u8>(), sz_c).to_vec();
            GlobalUnlock(h_c);
            CloseClipboard();
            (s, bytes)
        })
        .await
        .unwrap();

        assert_eq!(restored_text, orig_text);
        assert_eq!(&restored_custom[..orig_custom.len()], orig_custom.as_slice());

        owner.shutdown();
    }
}
