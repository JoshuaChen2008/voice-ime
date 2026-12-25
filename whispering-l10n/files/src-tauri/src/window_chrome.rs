use crate::{asr_manager, overlay, window_state};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

static ALLOW_QUIT: AtomicBool = AtomicBool::new(false);
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);

#[cfg(windows)]
pub fn apply(win: &WebviewWindow, dark: bool) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    };
    let Ok(hwnd) = win.hwnd() else { return };
    for (attribute, value) in [
        (DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND),
        (DWMWA_USE_IMMERSIVE_DARK_MODE, i32::from(dark)),
    ] {
        // Unsupported attributes on older Windows versions are harmless.
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0,
                attribute as u32,
                std::ptr::from_ref(&value).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn apply(_: &WebviewWindow, _: bool) {}

#[tauri::command]
pub fn set_window_dark_mode(app: AppHandle, dark: bool) {
    if let Some(win) = app.get_webview_window("main") {
        apply(&win, dark);
    }
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) -> tauri::Result<()> {
    let win = app
        .get_webview_window("main")
        .ok_or(tauri::Error::WindowNotFound)?;
    win.show()?;
    win.unminimize()?;
    if window_state::take_maximized(&app) {
        win.maximize()?;
    }
    win.set_focus()
}

#[tauri::command]
pub fn hide_main_window(app: AppHandle) -> tauri::Result<()> {
    let win = app
        .get_webview_window("main")
        .ok_or(tauri::Error::WindowNotFound)?;
    window_state::save(&app, true);
    win.hide()?;
    win.emit_to("main", "main-window-hidden-to-tray", ())
}

#[tauri::command]
pub fn set_close_behavior(close_to_tray: bool) {
    CLOSE_TO_TRAY.store(close_to_tray, Ordering::Relaxed);
}

fn should_hide(close_to_tray: bool, quitting: bool) -> bool {
    close_to_tray && !quitting
}

pub fn close_to_tray() -> bool {
    should_hide(
        CLOSE_TO_TRAY.load(Ordering::Relaxed),
        ALLOW_QUIT.load(Ordering::Relaxed),
    )
}

// Plugin arguments only affect newly registered entries. Upgrade the old, argument-free
// entry for this exact executable, leaving disabled entries and custom launchers alone.
#[cfg(windows)]
pub fn refresh_legacy_autostart(app: &AppHandle) {
    use tauri_plugin_autostart::ManagerExt;
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Ok(value) = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Run")
        .and_then(|key| key.get_string(&app.package_info().name))
    else {
        return;
    };
    if !value
        .trim()
        .trim_matches('"')
        .eq_ignore_ascii_case(&exe.to_string_lossy())
    {
        return;
    }
    let launcher = app.autolaunch();
    if launcher.is_enabled().unwrap_or(false) {
        if let Err(e) = launcher.enable() {
            log::warn!("Updating the login launch arguments failed: {e}");
        }
    }
}

#[tauri::command]
pub fn was_launched_by_autostart() -> bool {
    std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--autostart" || arg == "--minimized")
}

pub fn shutdown(app: &AppHandle) {
    ALLOW_QUIT.store(true, Ordering::Relaxed);
    crate::lexicon_http::shutdown();
    crate::lexicon_observer::shutdown();
    crate::context::shutdown();
    asr_manager::shutdown();
    #[cfg(windows)]
    crate::hotkey_hook::shutdown();
    crate::paste::shutdown();
    overlay::close_overlay_if_exists(app);
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
    window_state::save(&app, true);
    shutdown(&app);
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_exit_always_wins_over_close_behavior() {
        assert!(should_hide(true, false));
        assert!(!should_hide(true, true));
        assert!(!should_hide(false, false));
        assert!(!should_hide(false, true));
    }
}
