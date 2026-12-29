use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const OVERLAY_LABEL: &str = "overlay";
const OVERLAY_WIDTH_LOGICAL: f64 = 276.0;
const OVERLAY_HEIGHT_LOGICAL: f64 = 52.0;
const OVERLAY_EXPANDED_WIDTH_LOGICAL: f64 = 360.0;
const OVERLAY_EXPANDED_HEIGHT_LOGICAL: f64 = 96.0;
const BOTTOM_MARGIN_LOGICAL: f64 = 16.0;

static LAST_EXTERNAL_HWND: AtomicIsize = AtomicIsize::new(0);
static OVERLAY_VISIBLE: AtomicBool = AtomicBool::new(false);
static OVERLAY_LIVE_PREVIEW_ENABLED: AtomicBool = AtomicBool::new(false);
static OVERLAY_EXPANDED: AtomicBool = AtomicBool::new(false);
static OVERLAY_SESSION_ID: Mutex<Option<String>> = Mutex::new(None);

pub fn last_external_hwnd() -> isize {
    LAST_EXTERNAL_HWND.load(Ordering::Relaxed)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatePayload {
    pub phase: String,
    pub label: Option<String>,
    pub started_at: Option<u64>,
    pub interactive: bool,
    pub live_preview: bool,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OverlayLevelPayload {
    pub rms: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayLiveTextPayload {
    pub session_id: Option<String>,
    pub text: String,
}

pub fn ensure_overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        return Ok(existing);
    }

    let builder = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("overlay".into()))
        .title("Whispering Overlay")
        .inner_size(OVERLAY_WIDTH_LOGICAL, OVERLAY_HEIGHT_LOGICAL)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false);

    let window = builder
        .build()
        .map_err(|e| format!("Failed to build overlay window: {}", e))?;

    #[cfg(not(target_os = "windows"))]
    let _ = window.set_ignore_cursor_events(true);

    #[cfg(target_os = "windows")]
    apply_win32_style(&window, false);

    Ok(window)
}

pub fn emit_level(app: &AppHandle, rms: f32) {
    let payload = OverlayLevelPayload { rms };
    if OVERLAY_VISIBLE.load(Ordering::Relaxed) {
        let _ = app.emit_to(OVERLAY_LABEL, "overlay:level", payload.clone());
    }
    if let Some(main) = app.get_webview_window("main") {
        if main.is_visible().unwrap_or(false) {
            let _ = app.emit_to("main", "overlay:level", payload);
        }
    }
}

pub fn emit_live_text(app: &AppHandle, session_id: &str, text: String) {
    if !OVERLAY_VISIBLE.load(Ordering::Relaxed)
        || !OVERLAY_LIVE_PREVIEW_ENABLED.load(Ordering::Relaxed)
        || text.trim().is_empty()
    {
        return;
    }
    if let Ok(active) = OVERLAY_SESSION_ID.lock() {
        if let Some(expected) = active.as_deref() {
            if expected != session_id {
                return;
            }
        }
    }
    if !OVERLAY_EXPANDED.swap(true, Ordering::AcqRel) {
        if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
            #[cfg(target_os = "windows")]
            {
                let app_clone = app.clone();
                let win_clone = window.clone();
                let _ = app.run_on_main_thread(move || {
                    resize_overlay_win32(&app_clone, &win_clone, true);
                });
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = window.set_size(tauri::LogicalSize::new(
                    OVERLAY_EXPANDED_WIDTH_LOGICAL,
                    OVERLAY_EXPANDED_HEIGHT_LOGICAL,
                ));
            }
        }
    }
    let _ = app.emit_to(
        OVERLAY_LABEL,
        "overlay:live-text",
        OverlayLiveTextPayload {
            session_id: Some(session_id.to_string()),
            text,
        },
    );
}

pub fn clear_live_text(app: &AppHandle, session_id: Option<String>) {
    OVERLAY_EXPANDED.store(false, Ordering::Release);
    let _ = app.emit_to(
        OVERLAY_LABEL,
        "overlay:live-text",
        OverlayLiveTextPayload {
            session_id,
            text: String::new(),
        },
    );
}

pub fn close_overlay_if_exists(app: &AppHandle) {
    OVERLAY_VISIBLE.store(false, Ordering::Relaxed);
    OVERLAY_EXPANDED.store(false, Ordering::Release);
    if let Some(win) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = win.destroy();
    }
}

#[tauri::command]
pub fn overlay_set_state(
    app: AppHandle,
    phase: String,
    label: Option<String>,
    started_at: Option<u64>,
    interactive: bool,
    live_preview: Option<bool>,
    session_id: Option<String>,
) -> Result<(), String> {
    let window = ensure_overlay_window(&app)?;

    if let Some(enabled) = live_preview {
        OVERLAY_LIVE_PREVIEW_ENABLED.store(enabled, Ordering::Release);
    }
    let effective_preview = OVERLAY_LIVE_PREVIEW_ENABLED.load(Ordering::Relaxed);

    if let Some(sid) = session_id.as_ref() {
        if let Ok(mut guard) = OVERLAY_SESSION_ID.lock() {
            if guard.as_deref() != Some(sid.as_str()) {
                *guard = Some(sid.clone());
                if phase == "recording" || phase == "preparing" {
                    clear_live_text(&app, Some(sid.clone()));
                }
            }
        }
    }

    if phase == "idle" {
        if let Ok(mut guard) = OVERLAY_SESSION_ID.lock() {
            *guard = None;
        }
        clear_live_text(&app, None);
        let _ = app.emit_to(
            OVERLAY_LABEL,
            "overlay:state",
            OverlayStatePayload {
                phase,
                label,
                started_at,
                interactive: false,
                live_preview: false,
                session_id: None,
            },
        );
        OVERLAY_VISIBLE.store(false, Ordering::Relaxed);
        #[cfg(target_os = "windows")]
        {
            let win_clone = window.clone();
            let _ = app.run_on_main_thread(move || {
                apply_win32_style(&win_clone, false);
                hide_win32(&win_clone);
            });
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = window.set_ignore_cursor_events(true);
            let _ = window.hide();
        }
        return Ok(());
    }

    let keep_preview = matches!(phase.as_str(), "recording" | "transcribing" | "transforming")
        && effective_preview;
    if !keep_preview {
        clear_live_text(&app, session_id.clone());
    }
    let expanded = keep_preview && OVERLAY_EXPANDED.load(Ordering::Acquire);

    OVERLAY_VISIBLE.store(true, Ordering::Relaxed);

    #[cfg(target_os = "windows")]
    {
        capture_external_foreground(&window);
        let app_clone = app.clone();
        let win_clone = window.clone();
        let _ = app.run_on_main_thread(move || {
            // Manage WS_EX_* directly instead of calling Tauri's set_ignore_cursor_events,
            // because tao's WindowState::apply_diff overwrites GWL_STYLE/GWL_EXSTYLE from its
            // cached WindowFlags and hides windows that were shown via SW_SHOWNOACTIVATE.
            apply_win32_style(&win_clone, interactive);
            position_and_show_win32(&app_clone, &win_clone, expanded);
            if !interactive {
                restore_external_focus_if_owned(&app_clone);
            }
        });
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = window.set_ignore_cursor_events(!interactive);
        let _ = window.show();
    }

    let active_sid = session_id.or_else(|| OVERLAY_SESSION_ID.lock().ok().and_then(|g| g.clone()));
    let _ = app.emit_to(
        OVERLAY_LABEL,
        "overlay:state",
        OverlayStatePayload {
            phase,
            label,
            started_at,
            interactive,
            live_preview: effective_preview,
            session_id: active_sid,
        },
    );

    Ok(())
}

#[tauri::command]
pub fn overlay_hide(app: AppHandle) -> Result<(), String> {
    overlay_set_state(app, "idle".to_string(), None, None, false, None, None)
}

#[cfg(target_os = "windows")]
pub fn restore_external_focus_if_owned(app: &AppHandle) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, IsWindow, SetForegroundWindow,
    };

    let Some(overlay) = app.get_webview_window(OVERLAY_LABEL) else {
        return false;
    };
    let Ok(overlay_hwnd) = overlay.hwnd() else {
        return false;
    };
    let overlay_raw = overlay_hwnd.0 as HWND;

    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return false;
        }
        // Only restore if our overlay (or a WebView2 child window of it / same PID while overlay was clicked) holds focus.
        let mut fg_pid: u32 = 0;
        GetWindowThreadProcessId(fg, &mut fg_pid);
        let my_pid = std::process::id();
        let is_overlay_or_child = fg == overlay_raw || (fg_pid == my_pid && is_overlay_ancestor(fg, overlay_raw));
        if !is_overlay_or_child {
            return false;
        }
        let saved = LAST_EXTERNAL_HWND.load(Ordering::Relaxed) as HWND;
        if !saved.is_null() && IsWindow(saved) != 0 {
            let mut saved_pid: u32 = 0;
            GetWindowThreadProcessId(saved, &mut saved_pid);
            if saved_pid != my_pid {
                SetForegroundWindow(saved);
                return true;
            }
        }
    }
    false
}

#[cfg(not(target_os = "windows"))]
pub fn restore_external_focus_if_owned(_app: &AppHandle) -> bool {
    false
}

#[cfg(target_os = "windows")]
unsafe fn is_overlay_ancestor(
    hwnd: windows_sys::Win32::Foundation::HWND,
    overlay_raw: windows_sys::Win32::Foundation::HWND,
) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, GA_ROOT};
    GetAncestor(hwnd, GA_ROOT) == overlay_raw
}

#[cfg(target_os = "windows")]
fn capture_external_foreground(overlay: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    let Ok(overlay_hwnd) = overlay.hwnd() else {
        return;
    };
    let overlay_raw = overlay_hwnd.0 as windows_sys::Win32::Foundation::HWND;
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() || fg == overlay_raw {
            return;
        }
        let mut fg_pid: u32 = 0;
        GetWindowThreadProcessId(fg, &mut fg_pid);
        if fg_pid != std::process::id() {
            LAST_EXTERNAL_HWND.store(fg as isize, Ordering::Relaxed);
        }
    }
}

#[cfg(target_os = "windows")]
fn compute_win32_ex_style(current: isize, interactive: bool) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        WS_EX_TRANSPARENT,
    };

    let always_on = (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST) as isize;
    let always_off = WS_EX_APPWINDOW as isize;
    let click_through = (WS_EX_TRANSPARENT | WS_EX_LAYERED) as isize;
    let mut desired = (current | always_on) & !always_off;
    if interactive {
        desired &= !click_through;
    } else {
        desired |= click_through;
    }
    desired
}

#[cfg(target_os = "windows")]
unsafe fn apply_dwm_transparency(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmEnableBlurBehindWindow, DWM_BB_BLURREGION, DWM_BB_ENABLE, DWM_BLURBEHIND,
    };
    use windows_sys::Win32::Graphics::Gdi::{CreateRectRgn, DeleteObject};

    // Re-enable DWM per-pixel alpha compositing with an empty blur region
    // (no blur, full client alpha transparency). `tao` only applies this once
    // at window creation, so DWM restarts (`dwm.exe` reset, display/GPU mode
    // switches, fullscreen transitions) or WS_EX_LAYERED toggles can drop it
    // and cause DWM to render the GDI redirection bitmap as solid `#000000`.
    let rgn = CreateRectRgn(0, 0, -1, -1);
    if !rgn.is_null() {
        let bb = DWM_BLURBEHIND {
            dwFlags: DWM_BB_ENABLE | DWM_BB_BLURREGION,
            fEnable: 1,
            hRgnBlur: rgn,
            fTransitionOnMaximized: 0,
        };
        let _ = DwmEnableBlurBehindWindow(hwnd, &bb);
        let _ = DeleteObject(rgn as _);
    }
}

#[cfg(target_os = "windows")]
fn apply_win32_style(window: &WebviewWindow, interactive: bool) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos,
        GWL_EXSTYLE, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER,
    };

    let Ok(win_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = win_hwnd.0 as HWND;
    unsafe {
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let desired = compute_win32_ex_style(ex_style, interactive);
        let style_changed = desired != ex_style;
        if style_changed {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
        }
        if !interactive {
            // Ensure layered opacity is initialized to 255 whenever WS_EX_LAYERED
            // is enabled (including while hidden) so WebView2's DirectComposition
            // surface always composites at full opacity alongside DWM alpha.
            let _ = SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA);
        }
        if style_changed {
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
        apply_dwm_transparency(hwnd);
    }
}

#[cfg(target_os = "windows")]
unsafe fn compute_overlay_rect_win32(
    app: &AppHandle,
    window: &WebviewWindow,
    hwnd: windows_sys::Win32::Foundation::HWND,
    expanded: bool,
) -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::{HWND, POINT};
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, MONITORINFO,
        MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetForegroundWindow};

    let saved = LAST_EXTERNAL_HWND.load(Ordering::Relaxed) as HWND;
    let fg = GetForegroundWindow();
    // Position on the monitor of the currently active window (or saved external window if overlay itself is focused).
    let target_hwnd = if !fg.is_null() && fg != hwnd { fg } else { saved };
    let hmon = if !target_hwnd.is_null() && target_hwnd != hwnd {
        MonitorFromWindow(target_hwnd, MONITOR_DEFAULTTONEAREST)
    } else {
        let mut pt = POINT { x: 0, y: 0 };
        let _ = GetCursorPos(&mut pt);
        MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)
    };

    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..std::mem::zeroed()
    };
    if GetMonitorInfoW(hmon, &mut mi) == 0 {
        return None;
    }
    let mon_x = mi.rcMonitor.left;
    let mon_y = mi.rcMonitor.top;
    let scale = app
        .available_monitors()
        .ok()
        .and_then(|list| {
            list.into_iter().find(|m| {
                let p = m.position();
                p.x == mon_x && p.y == mon_y
            })
        })
        .map(|m| m.scale_factor())
        .unwrap_or_else(|| window.scale_factor().unwrap_or(1.0));

    let (logical_w, logical_h) = if expanded {
        (OVERLAY_EXPANDED_WIDTH_LOGICAL, OVERLAY_EXPANDED_HEIGHT_LOGICAL)
    } else {
        (OVERLAY_WIDTH_LOGICAL, OVERLAY_HEIGHT_LOGICAL)
    };
    let work = mi.rcWork;
    let max_w = (work.right - work.left - 16).max(200);
    let w = ((logical_w * scale).round() as i32).min(max_w);
    let h = (logical_h * scale).round() as i32;
    let margin = (BOTTOM_MARGIN_LOGICAL * scale).round() as i32;
    let x = work.left + (work.right - work.left - w) / 2;
    let y = work.bottom - h - margin;
    Some((x, y, w, h))
}

#[cfg(target_os = "windows")]
fn resize_overlay_win32(app: &AppHandle, window: &WebviewWindow, expanded: bool) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
    };

    let Ok(win_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = win_hwnd.0 as HWND;
    unsafe {
        if let Some((x, y, w, h)) = compute_overlay_rect_win32(app, window, hwnd, expanded) {
            // Resize in place without calling ShowWindow, capture_external_foreground, or mutating GWL_EXSTYLE.
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                x,
                y,
                w,
                h,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            );
            apply_dwm_transparency(hwnd);
        }
    }
}

#[cfg(target_os = "windows")]
fn position_and_show_win32(app: &AppHandle, window: &WebviewWindow, expanded: bool) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
    };

    let Ok(win_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = win_hwnd.0 as HWND;

    unsafe {
        apply_dwm_transparency(hwnd);
        if let Some((x, y, w, h)) = compute_overlay_rect_win32(app, window, hwnd, expanded) {
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                x,
                y,
                w,
                h,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
}

#[cfg(target_os = "windows")]
fn hide_win32(window: &WebviewWindow) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};

    if let Ok(win_hwnd) = window.hwnd() {
        unsafe {
            ShowWindow(win_hwnd.0 as HWND, SW_HIDE);
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::compute_win32_ex_style;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        WS_EX_TRANSPARENT, WS_EX_WINDOWEDGE,
    };

    #[test]
    fn non_interactive_enables_click_through_and_drops_appwindow() {
        let initial = (WS_EX_APPWINDOW | WS_EX_WINDOWEDGE) as isize;
        let result = compute_win32_ex_style(initial, false);
        assert_ne!(result & WS_EX_NOACTIVATE as isize, 0);
        assert_ne!(result & WS_EX_TOOLWINDOW as isize, 0);
        assert_ne!(result & WS_EX_TOPMOST as isize, 0);
        assert_ne!(result & WS_EX_LAYERED as isize, 0);
        assert_ne!(result & WS_EX_TRANSPARENT as isize, 0);
        assert_ne!(result & WS_EX_WINDOWEDGE as isize, 0);
        assert_eq!(result & WS_EX_APPWINDOW as isize, 0);
    }

    #[test]
    fn interactive_clears_click_through_while_keeping_noactivate_topmost() {
        let initial = (WS_EX_NOACTIVATE
            | WS_EX_TOOLWINDOW
            | WS_EX_TOPMOST
            | WS_EX_LAYERED
            | WS_EX_TRANSPARENT
            | WS_EX_WINDOWEDGE) as isize;
        let result = compute_win32_ex_style(initial, true);
        assert_ne!(result & WS_EX_NOACTIVATE as isize, 0);
        assert_ne!(result & WS_EX_TOOLWINDOW as isize, 0);
        assert_ne!(result & WS_EX_TOPMOST as isize, 0);
        assert_eq!(result & WS_EX_LAYERED as isize, 0);
        assert_eq!(result & WS_EX_TRANSPARENT as isize, 0);
        assert_eq!(result & WS_EX_APPWINDOW as isize, 0);
    }
}
