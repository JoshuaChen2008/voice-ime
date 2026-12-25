//! Tier 3: Opt-in active-window-only screenshot + local Win11 `Windows.Media.Ocr`.
//!
//! Runs exclusively on a dedicated MTA OS thread (`"context-ocr-worker"`):
//! - Captures ONLY the target `HWND` via `PrintWindow(PW_RENDERFULLCONTENT)` sized from
//!   `GetWindowRect(hwnd)` (avoiding Win11 DWM shadow border clipping), optionally cropping
//!   to `DWMWA_EXTENDED_FRAME_BOUNDS` and downscaling to `<= 1920px` longest edge.
//! - Skips hung windows (`IsHungAppWindow`), cloaked windows (`DWMWA_CLOAKED`), minimized
//!   windows, and blank/DRM frames (`WDA_EXCLUDEFROMCAPTURE`).
//! - Drops the BGRA bitmap immediately in RAM (never written to disk, never logged).

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const MAX_OCR_DIM: i32 = 1920;
pub const MAX_OCR_CHARS: usize = 6000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrCapabilities {
    pub available: bool,
    pub preferred_language: Option<String>,
    pub available_languages: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct OcrOutcome {
    pub text: Option<String>,
    pub status: &'static str,
    pub language: Option<String>,
    pub elapsed_ms: f64,
}

/// Computes `(crop_x, crop_y, crop_w, crop_h)` relative to `win_rect` when `visible_rect`
/// (`DWMWA_EXTENDED_FRAME_BOUNDS`) sits cleanly inside `win_rect`.
pub fn compute_crop_rect(
    win_left: i32,
    win_top: i32,
    win_right: i32,
    win_bottom: i32,
    vis_rect: Option<(i32, i32, i32, i32)>,
) -> Option<(i32, i32, i32, i32)> {
    let win_w = win_right - win_left;
    let win_h = win_bottom - win_top;
    if win_w < 64 || win_h < 48 {
        return None;
    }
    if let Some((vl, vt, vr, vb)) = vis_rect {
        let cl = (vl - win_left).clamp(0, win_w);
        let ct = (vt - win_top).clamp(0, win_h);
        let cr = (vr - win_left).clamp(0, win_w);
        let cb = (vb - win_top).clamp(0, win_h);
        let cw = cr - cl;
        let ch = cb - ct;
        if cw >= 64 && ch >= 48 {
            return Some((cl, ct, cw, ch));
        }
    }
    Some((0, 0, win_w, win_h))
}

/// Computes downscaled `(dst_w, dst_h)` capping the longest edge at `max_dim` while
/// preserving aspect ratio (returns input dimensions unchanged if already within cap).
pub fn compute_downscale_dims(src_w: i32, src_h: i32, max_dim: i32) -> (i32, i32) {
    let longest = src_w.max(src_h);
    if longest <= max_dim || max_dim <= 0 || src_w <= 0 || src_h <= 0 {
        return (src_w, src_h);
    }
    let scale = max_dim as f64 / longest as f64;
    let dst_w = ((src_w as f64 * scale).round() as i32).max(1);
    let dst_h = ((src_h as f64 * scale).round() as i32).max(1);
    (dst_w, dst_h)
}

/// Fast-path DRM/blank frame detector: samples up to ~64 evenly distributed pixels across
/// a BGRA8 buffer and returns true if all sampled RGB triplets are identical.
pub fn is_uniform_bgra(bgra: &[u8]) -> bool {
    let pixel_count = bgra.len() / 4;
    if pixel_count == 0 {
        return true;
    }
    let first = [bgra[0], bgra[1], bgra[2]];
    let step = (pixel_count / 64).max(1);
    let mut i = step;
    while i < pixel_count {
        let off = i * 4;
        if bgra[off] != first[0] || bgra[off + 1] != first[1] || bgra[off + 2] != first[2] {
            return false;
        }
        i += step;
    }
    true
}

pub fn truncate_ocr_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let clipped: String = trimmed.chars().take(MAX_OCR_CHARS).collect();
    let clean = clipped.trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.to_string())
    }
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::sync::{mpsc, Mutex, OnceLock};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use tokio::sync::oneshot;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Security::Cryptography::CryptographicBuffer;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::core::HSTRING;
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
        SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible, PW_RENDERFULLCONTENT,
    };

    enum OcrCmd {
        Capture {
            hwnd: isize,
            cancel: Arc<AtomicBool>,
            reply: oneshot::Sender<OcrOutcome>,
        },
        Capabilities {
            reply: oneshot::Sender<OcrCapabilities>,
        },
        Shutdown,
    }

    struct OcrWorkerHandle {
        tx: mpsc::SyncSender<OcrCmd>,
        thread: Option<JoinHandle<()>>,
    }

    static OCR_WORKER: OnceLock<Mutex<Option<OcrWorkerHandle>>> = OnceLock::new();
    static OCR_BUSY: AtomicBool = AtomicBool::new(false);

    struct ScreenDcGuard(HDC);
    impl Drop for ScreenDcGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ReleaseDC(std::ptr::null_mut(), self.0);
                }
            }
        }
    }

    struct MemDcGuard(HDC);
    impl Drop for MemDcGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    DeleteDC(self.0);
                }
            }
        }
    }

    struct SelectedBitmapGuard {
        dc: HDC,
        old: HGDIOBJ,
        bmp: HBITMAP,
    }
    impl Drop for SelectedBitmapGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.dc.is_null() && !self.old.is_null() {
                    SelectObject(self.dc, self.old);
                }
                if !self.bmp.is_null() {
                    DeleteObject(self.bmp as HGDIOBJ);
                }
            }
        }
    }

    struct BusyResetGuard;
    impl Drop for BusyResetGuard {
        fn drop(&mut self) {
            OCR_BUSY.store(false, Ordering::Release);
        }
    }

    fn worker_slot() -> &'static Mutex<Option<OcrWorkerHandle>> {
        OCR_WORKER.get_or_init(|| Mutex::new(None))
    }

    fn ensure_worker() -> Option<mpsc::SyncSender<OcrCmd>> {
        let mut guard = worker_slot().lock().ok()?;
        if let Some(handle) = guard.as_ref() {
            return Some(handle.tx.clone());
        }
        let (tx, rx) = mpsc::sync_channel::<OcrCmd>(4);
        let thread = std::thread::Builder::new()
            .name("context-ocr-worker".into())
            .spawn(move || {
                // Dedicated MTA apartment for WinRT Windows.Media.Ocr.
                let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
                let mut cached_engine: Option<Option<(OcrEngine, String)>> = None;

                for cmd in rx {
                    match cmd {
                        OcrCmd::Shutdown => break,
                        OcrCmd::Capabilities { reply } => {
                            let caps = query_capabilities();
                            let _ = reply.send(caps);
                        }
                        OcrCmd::Capture {
                            hwnd,
                            cancel,
                            reply,
                        } => {
                            let _busy = BusyResetGuard;
                            let engine_slot = cached_engine.get_or_insert_with(init_ocr_engine);
                            let outcome =
                                run_capture_and_ocr(hwnd, &cancel, engine_slot.as_ref());
                            let _ = reply.send(outcome);
                        }
                    }
                }

                drop(cached_engine);
                if com_ok {
                    unsafe {
                        CoUninitialize();
                    }
                }
            })
            .ok()?;

        let sender = tx.clone();
        *guard = Some(OcrWorkerHandle {
            tx,
            thread: Some(thread),
        });
        Some(sender)
    }

    fn query_capabilities() -> OcrCapabilities {
        let mut langs = Vec::new();
        if let Ok(list) = OcrEngine::AvailableRecognizerLanguages() {
            if let Ok(size) = list.Size() {
                for i in 0..size {
                    if let Ok(lang) = list.GetAt(i) {
                        if let Ok(tag) = lang.LanguageTag() {
                            langs.push(tag.to_string_lossy());
                        }
                    }
                }
            }
        }
        let preferred = pick_preferred_language(&langs);
        OcrCapabilities {
            available: !langs.is_empty(),
            preferred_language: preferred,
            available_languages: langs,
        }
    }

    fn pick_preferred_language(langs: &[String]) -> Option<String> {
        if let Some(exact) = langs.iter().find(|t| t.eq_ignore_ascii_case("zh-Hans-CN")) {
            return Some(exact.clone());
        }
        if let Some(zh_hans) = langs
            .iter()
            .find(|t| t.to_ascii_lowercase().starts_with("zh-hans"))
        {
            return Some(zh_hans.clone());
        }
        if let Some(zh_any) = langs
            .iter()
            .find(|t| t.to_ascii_lowercase().starts_with("zh"))
        {
            return Some(zh_any.clone());
        }
        if let Some(en) = langs.iter().find(|t| t.eq_ignore_ascii_case("en-US")) {
            return Some(en.clone());
        }
        langs.first().cloned()
    }

    fn init_ocr_engine() -> Option<(OcrEngine, String)> {
        let caps = query_capabilities();
        if let Some(tag) = caps.preferred_language {
            if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(&tag)) {
                if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                    return Some((engine, tag));
                }
            }
        }
        if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
            let tag = engine
                .RecognizerLanguage()
                .ok()
                .and_then(|l| l.LanguageTag().ok())
                .map(|s| s.to_string_lossy())
                .unwrap_or_else(|| "user-profile".to_string());
            return Some((engine, tag));
        }
        None
    }

    fn capture_window_bgra(
        hwnd: HWND,
        max_dim: i32,
    ) -> Result<(Vec<u8>, i32, i32), &'static str> {
        unsafe {
            if hwnd.is_null()
                || IsWindow(hwnd) == 0
                || IsWindowVisible(hwnd) == 0
                || IsIconic(hwnd) != 0
            {
                return Err("error");
            }
            if IsHungAppWindow(hwnd) != 0 {
                return Err("hung");
            }
            let mut cloaked: u32 = 0;
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED as u32,
                (&mut cloaked as *mut u32).cast(),
                std::mem::size_of::<u32>() as u32,
            ) == 0
                && cloaked != 0
            {
                return Err("cloaked");
            }

            // Size PrintWindow DIB from GetWindowRect (full window rect including DWM shadow frame)
            // so right/bottom edges are never clipped.
            let mut win_rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut win_rect) == 0 {
                return Err("error");
            }
            let src_w = win_rect.right - win_rect.left;
            let src_h = win_rect.bottom - win_rect.top;
            if src_w < 64 || src_h < 48 {
                return Err("error");
            }

            let mut vis_rect: RECT = std::mem::zeroed();
            let vis_opt = if DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                (&mut vis_rect as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            ) == 0
            {
                Some((vis_rect.left, vis_rect.top, vis_rect.right, vis_rect.bottom))
            } else {
                None
            };

            let _dpi = GetDpiForWindow(hwnd);
            let Some((crop_x, crop_y, crop_w, crop_h)) = compute_crop_rect(
                win_rect.left,
                win_rect.top,
                win_rect.right,
                win_rect.bottom,
                vis_opt,
            ) else {
                return Err("error");
            };
            let (dst_w, dst_h) = compute_downscale_dims(crop_w, crop_h, max_dim);

            let hdc_screen = GetDC(std::ptr::null_mut());
            if hdc_screen.is_null() {
                return Err("error");
            }
            let _screen_guard = ScreenDcGuard(hdc_screen);

            let hdc_src = CreateCompatibleDC(hdc_screen);
            if hdc_src.is_null() {
                return Err("error");
            }
            let _src_dc_guard = MemDcGuard(hdc_src);

            let mut src_bmi: BITMAPINFO = std::mem::zeroed();
            src_bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: src_w,
                biHeight: -src_h, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..std::mem::zeroed()
            };
            let mut src_bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let src_bmp = CreateDIBSection(
                hdc_src,
                &src_bmi,
                DIB_RGB_COLORS,
                &mut src_bits,
                std::ptr::null_mut(),
                0,
            );
            if src_bmp.is_null() || src_bits.is_null() {
                return Err("error");
            }
            let old_src = SelectObject(hdc_src, src_bmp as HGDIOBJ);
            let _src_bmp_guard = SelectedBitmapGuard {
                dc: hdc_src,
                old: old_src,
                bmp: src_bmp,
            };

            if PrintWindow(hwnd, hdc_src, PW_RENDERFULLCONTENT) == 0 {
                return Err("error");
            }

            let needs_blit = crop_x != 0 || crop_y != 0 || dst_w != src_w || dst_h != src_h;
            if !needs_blit {
                let byte_len = (src_w as usize) * (src_h as usize) * 4;
                let slice = std::slice::from_raw_parts(src_bits as *const u8, byte_len);
                if is_uniform_bgra(slice) {
                    return Err("blank");
                }
                return Ok((slice.to_vec(), src_w, src_h));
            }

            let hdc_dst = CreateCompatibleDC(hdc_screen);
            if hdc_dst.is_null() {
                return Err("error");
            }
            let _dst_dc_guard = MemDcGuard(hdc_dst);

            let mut dst_bmi: BITMAPINFO = std::mem::zeroed();
            dst_bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: dst_w,
                biHeight: -dst_h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..std::mem::zeroed()
            };
            let mut dst_bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let dst_bmp = CreateDIBSection(
                hdc_dst,
                &dst_bmi,
                DIB_RGB_COLORS,
                &mut dst_bits,
                std::ptr::null_mut(),
                0,
            );
            if dst_bmp.is_null() || dst_bits.is_null() {
                return Err("error");
            }
            let old_dst = SelectObject(hdc_dst, dst_bmp as HGDIOBJ);
            let _dst_bmp_guard = SelectedBitmapGuard {
                dc: hdc_dst,
                old: old_dst,
                bmp: dst_bmp,
            };

            SetStretchBltMode(hdc_dst, HALFTONE as i32);
            SetBrushOrgEx(hdc_dst, 0, 0, std::ptr::null_mut());
            if StretchBlt(
                hdc_dst, 0, 0, dst_w, dst_h, hdc_src, crop_x, crop_y, crop_w, crop_h, SRCCOPY,
            ) == 0
            {
                return Err("error");
            }

            let byte_len = (dst_w as usize) * (dst_h as usize) * 4;
            let slice = std::slice::from_raw_parts(dst_bits as *const u8, byte_len);
            if is_uniform_bgra(slice) {
                return Err("blank");
            }
            Ok((slice.to_vec(), dst_w, dst_h))
        }
    }

    pub(super) fn recognize_bgra_with_engine(
        engine: &OcrEngine,
        bgra: &[u8],
        width: i32,
        height: i32,
    ) -> Result<Option<String>, &'static str> {
        let ibuf = CryptographicBuffer::CreateFromByteArray(bgra).map_err(|_| "error")?;
        let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
            &ibuf,
            BitmapPixelFormat::Bgra8,
            width,
            height,
            BitmapAlphaMode::Ignore,
        )
        .map_err(|_| "error")?;
        let op = engine.RecognizeAsync(&bitmap).map_err(|_| "error")?;
        let result = op.get().map_err(|_| "error")?;
        let lines = result.Lines().map_err(|_| "error")?;
        let count = lines.Size().unwrap_or(0);
        let mut out = String::new();
        for i in 0..count {
            if let Ok(line) = lines.GetAt(i) {
                if let Ok(text) = line.Text() {
                    if !out.is_empty() {
                        out.push('\n');
                    }
                    out.push_str(&text.to_string_lossy());
                    if out.chars().count() >= MAX_OCR_CHARS {
                        break;
                    }
                }
            }
        }
        Ok(truncate_ocr_text(&out))
    }

    fn run_capture_and_ocr(
        hwnd: isize,
        cancel: &AtomicBool,
        engine_opt: Option<&(OcrEngine, String)>,
    ) -> OcrOutcome {
        let started = Instant::now();
        let ms = || (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

        if cancel.load(Ordering::Acquire) {
            return OcrOutcome {
                text: None,
                status: "cancelled",
                language: None,
                elapsed_ms: ms(),
            };
        }
        let Some((engine, lang_tag)) = engine_opt else {
            return OcrOutcome {
                text: None,
                status: "unavailable",
                language: None,
                elapsed_ms: ms(),
            };
        };

        let engine_max = OcrEngine::MaxImageDimension()
            .map(|d| d as i32)
            .unwrap_or(MAX_OCR_DIM);
        let cap_dim = MAX_OCR_DIM.min(engine_max);

        let (bgra, w, h) = match capture_window_bgra(hwnd as HWND, cap_dim) {
            Ok(v) => v,
            Err(status) => {
                return OcrOutcome {
                    text: None,
                    status,
                    language: Some(lang_tag.clone()),
                    elapsed_ms: ms(),
                };
            }
        };

        if cancel.load(Ordering::Acquire) {
            return OcrOutcome {
                text: None,
                status: "cancelled",
                language: Some(lang_tag.clone()),
                elapsed_ms: ms(),
            };
        }

        let res = recognize_bgra_with_engine(engine, &bgra, w, h);
        drop(bgra);

        if cancel.load(Ordering::Acquire) {
            return OcrOutcome {
                text: None,
                status: "cancelled",
                language: Some(lang_tag.clone()),
                elapsed_ms: ms(),
            };
        }

        match res {
            Ok(text) => OcrOutcome {
                text,
                status: "ok",
                language: Some(lang_tag.clone()),
                elapsed_ms: ms(),
            },
            Err(status) => OcrOutcome {
                text: None,
                status,
                language: Some(lang_tag.clone()),
                elapsed_ms: ms(),
            },
        }
    }

    pub async fn capture_and_recognize(
        hwnd: isize,
        cancel: Arc<AtomicBool>,
        wall_timeout_ms: u64,
    ) -> OcrOutcome {
        if OCR_BUSY
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return OcrOutcome {
                text: None,
                status: "timeout",
                language: None,
                elapsed_ms: 0.0,
            };
        }

        let Some(tx) = ensure_worker() else {
            OCR_BUSY.store(false, Ordering::Release);
            return OcrOutcome {
                text: None,
                status: "error",
                language: None,
                elapsed_ms: 0.0,
            };
        };

        let (reply_tx, reply_rx) = oneshot::channel();
        if tx
            .try_send(OcrCmd::Capture {
                hwnd,
                cancel: cancel.clone(),
                reply: reply_tx,
            })
            .is_err()
        {
            OCR_BUSY.store(false, Ordering::Release);
            return OcrOutcome {
                text: None,
                status: "timeout",
                language: None,
                elapsed_ms: 0.0,
            };
        }

        match tokio::time::timeout(Duration::from_millis(wall_timeout_ms), reply_rx).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(_)) => OcrOutcome {
                text: None,
                status: "error",
                language: None,
                elapsed_ms: 0.0,
            },
            Err(_) => {
                cancel.store(true, Ordering::Release);
                OcrOutcome {
                    text: None,
                    status: "timeout",
                    language: None,
                    elapsed_ms: wall_timeout_ms as f64,
                }
            }
        }
    }

    pub async fn get_capabilities() -> OcrCapabilities {
        let Some(tx) = ensure_worker() else {
            return OcrCapabilities {
                available: false,
                preferred_language: None,
                available_languages: Vec::new(),
            };
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        if tx
            .try_send(OcrCmd::Capabilities { reply: reply_tx })
            .is_err()
        {
            return OcrCapabilities {
                available: false,
                preferred_language: None,
                available_languages: Vec::new(),
            };
        }
        tokio::time::timeout(Duration::from_millis(500), reply_rx)
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or(OcrCapabilities {
                available: false,
                preferred_language: None,
                available_languages: Vec::new(),
            })
    }

    pub fn shutdown() {
        let handle = worker_slot().lock().ok().and_then(|mut slot| slot.take());
        if let Some(mut handle) = handle {
            let _ = handle.tx.try_send(OcrCmd::Shutdown);
            if let Some(thread) = handle.thread.take() {
                let _ = thread.join();
            }
        }
    }

    #[cfg(test)]
    pub(super) fn run_synthetic_ocr_smoke(bgra: &[u8], w: i32, h: i32) -> Option<String> {
        let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
        let res = init_ocr_engine()
            .and_then(|(engine, _)| recognize_bgra_with_engine(&engine, bgra, w, h).ok().flatten());
        if com_ok {
            unsafe {
                CoUninitialize();
            }
        }
        res
    }
}

#[cfg(not(windows))]
mod win_impl {
    use super::*;

    pub async fn capture_and_recognize(
        _hwnd: isize,
        _cancel: Arc<AtomicBool>,
        _wall_timeout_ms: u64,
    ) -> OcrOutcome {
        OcrOutcome {
            text: None,
            status: "unavailable",
            language: None,
            elapsed_ms: 0.0,
        }
    }

    pub async fn get_capabilities() -> OcrCapabilities {
        OcrCapabilities {
            available: false,
            preferred_language: None,
            available_languages: Vec::new(),
        }
    }

    pub fn shutdown() {}
}

pub use win_impl::{capture_and_recognize, get_capabilities, shutdown};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_rect_handles_dwm_shadow_margin_and_fallback() {
        // Window with 8px shadow on left/right/bottom
        assert_eq!(
            compute_crop_rect(100, 50, 1116, 858, Some((108, 50, 1108, 850))),
            Some((8, 0, 1000, 800))
        );
        // No DWM bounds -> full window rect
        assert_eq!(
            compute_crop_rect(0, 0, 800, 600, None),
            Some((0, 0, 800, 600))
        );
        // Degenerate tiny window -> None
        assert_eq!(compute_crop_rect(0, 0, 40, 30, None), None);
    }

    #[test]
    fn downscale_dims_preserves_aspect_ratio() {
        assert_eq!(compute_downscale_dims(3840, 2160, 1920), (1920, 1080));
        assert_eq!(compute_downscale_dims(1200, 800, 1920), (1200, 800));
        assert_eq!(compute_downscale_dims(1080, 2400, 1920), (864, 1920));
    }

    #[test]
    fn uniform_bgra_detects_blank_drm_frame() {
        let blank = vec![0u8; 64 * 64 * 4];
        assert!(is_uniform_bgra(&blank));

        let mut real = vec![255u8; 64 * 64 * 4];
        // Paint a dark stripe across the middle
        for px in (64 * 30)..(64 * 34) {
            real[px * 4] = 12;
            real[px * 4 + 1] = 12;
            real[px * 4 + 2] = 12;
        }
        assert!(!is_uniform_bgra(&real));
    }

    #[test]
    fn truncate_ocr_text_caps_multibyte_chars() {
        let huge = "声".repeat(MAX_OCR_CHARS + 500);
        let out = truncate_ocr_text(&huge).unwrap();
        assert_eq!(out.chars().count(), MAX_OCR_CHARS);
        assert_eq!(truncate_ocr_text("   "), None);
    }

    #[cfg(windows)]
    #[test]
    fn win11_synthetic_gdi_bitmap_ocr_smoke() {
        use windows_sys::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, GetDC,
            ReleaseDC, SelectObject, SetBkColor, SetTextColor, TextOutW, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, FW_BOLD, HGDIOBJ,
        };

        let w = 640i32;
        let h = 160i32;
        let bgra = unsafe {
            let hdc_screen = GetDC(std::ptr::null_mut());
            assert!(!hdc_screen.is_null());
            let hdc = CreateCompatibleDC(hdc_screen);
            assert!(!hdc.is_null());

            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader = BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..std::mem::zeroed()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(
                hdc,
                &bmi,
                DIB_RGB_COLORS,
                &mut bits,
                std::ptr::null_mut(),
                0,
            );
            assert!(!bmp.is_null() && !bits.is_null());
            let old_bmp = SelectObject(hdc, bmp as HGDIOBJ);

            // Fill crisp white background
            let slice = std::slice::from_raw_parts_mut(bits as *mut u8, (w * h * 4) as usize);
            slice.fill(255);

            let face: Vec<u16> = "Segoe UI\0".encode_utf16().collect();
            let font = CreateFontW(
                -48,
                0,
                0,
                0,
                FW_BOLD as i32,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                face.as_ptr(),
            );
            let old_font = SelectObject(hdc, font as HGDIOBJ);
            SetBkColor(hdc, 0x00FF_FFFF);
            SetTextColor(hdc, 0x0000_0000);
            let text: Vec<u16> = "Whispering Qwen3".encode_utf16().collect();
            TextOutW(hdc, 40, 50, text.as_ptr(), text.len() as i32);

            let out = slice.to_vec();
            SelectObject(hdc, old_font);
            DeleteObject(font as HGDIOBJ);
            SelectObject(hdc, old_bmp);
            DeleteObject(bmp as HGDIOBJ);
            DeleteDC(hdc);
            ReleaseDC(std::ptr::null_mut(), hdc_screen);
            out
        };

        assert!(!is_uniform_bgra(&bgra));
        let recognized = win_impl::run_synthetic_ocr_smoke(&bgra, w, h)
            .expect("Windows.Media.Ocr should recognize synthetic bitmap text");
        assert!(
            recognized.to_ascii_lowercase().contains("whispering"),
            "Expected OCR to recognize 'Whispering', got: {recognized:?}"
        );
    }
}
