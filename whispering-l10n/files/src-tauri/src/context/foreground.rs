//! Tier 1: Zero-permission synchronous foreground window & process capture (<1 ms).
//!
//! Captures the active external Win32 `HWND`, PID, UWP `ApplicationFrameHost.exe`
//! child PID unwrapping, executable basename, window title, class name, best-effort
//! elevation flag, and sensitive/privacy-app redaction before any overlay or focus shift.

use serde::Serialize;

const MAX_TITLE_CHARS: usize = 300;

/// Built-in privacy denylist (lowercase executable basenames).
/// Matched windows still allow normal dictation, but redact `windowTitle` and
/// unconditionally skip Tier 3 OCR & Tier 4 UIA.
const SENSITIVE_PROCESSES: &[&str] = &[
    "1password.exe",
    "keepass.exe",
    "keepassxc.exe",
    "bitwarden.exe",
    "lastpass.exe",
    "dashlane.exe",
    "enpass.exe",
    "credentialuibroker.exe",
    "lockapp.exe",
    "consent.exe",
    "logonui.exe",
];

const SENSITIVE_TITLE_TOKENS: &[&str] = &["inprivate", "incognito", "无痕", "隐私窗口"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundSnapshot {
    pub target_hwnd: isize,
    pub target_pid: u32,
    pub effective_pid: u32,
    pub is_self_window: bool,
    pub is_sensitive_app: bool,
    pub is_elevated_target: Option<bool>,
    pub process_name: Option<String>,
    pub window_class: Option<String>,
    pub window_title: Option<String>,
    pub tier1_ms: f64,
}

impl ForegroundSnapshot {
    pub fn empty(is_self_window: bool, tier1_ms: f64) -> Self {
        Self {
            target_hwnd: 0,
            target_pid: 0,
            effective_pid: 0,
            is_self_window,
            is_sensitive_app: false,
            is_elevated_target: None,
            process_name: None,
            window_class: None,
            window_title: None,
            tier1_ms,
        }
    }
}

pub fn extract_basename(full_path: &str) -> Option<String> {
    let trimmed = full_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let name = trimmed
        .rsplit(|c| c == '\\' || c == '/')
        .next()
        .unwrap_or(trimmed)
        .trim();
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

pub fn truncate_title(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated: String = trimmed.chars().take(MAX_TITLE_CHARS).collect();
    let final_str = truncated.trim();
    if final_str.is_empty() {
        None
    } else {
        Some(final_str.to_string())
    }
}

pub fn is_uwp_frame_host(process_name: Option<&str>) -> bool {
    process_name
        .map(|name| name.eq_ignore_ascii_case("ApplicationFrameHost.exe"))
        .unwrap_or(false)
}

pub fn is_sensitive_target(
    process_name: Option<&str>,
    window_title: Option<&str>,
    extra_excluded: &[String],
) -> bool {
    if let Some(name) = process_name {
        let lower = name.trim().to_ascii_lowercase();
        let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
        if SENSITIVE_PROCESSES.iter().any(|&p| p == lower) {
            return true;
        }
        if extra_excluded.iter().any(|raw| {
            let ex = raw.trim().to_ascii_lowercase();
            if ex.is_empty() {
                return false;
            }
            let ex_stem = ex.strip_suffix(".exe").unwrap_or(&ex);
            ex == lower || ex_stem == stem
        }) {
            return true;
        }
    }
    if let Some(title) = window_title {
        let lower = title.to_lowercase();
        if SENSITIVE_TITLE_TOKENS.iter().any(|tok| lower.contains(tok)) {
            return true;
        }
    }
    false
}

#[cfg(windows)]
pub(crate) fn find_uwp_child_pid(host_hwnd: isize, host_pid: u32) -> Option<u32> {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, GetClassNameW, GetWindowThreadProcessId,
    };

    if host_hwnd == 0 || host_pid == 0 {
        return None;
    }

    struct Search {
        host_pid: u32,
        core_window_pid: Option<u32>,
        fallback_pid: Option<u32>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam as *mut Search);
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != 0 && pid != state.host_pid {
            let mut cls = [0u16; 128];
            let len = GetClassNameW(hwnd, cls.as_mut_ptr(), cls.len() as i32);
            if len > 0 {
                let name = String::from_utf16_lossy(&cls[..len as usize]);
                if name == "Windows.UI.Core.CoreWindow" {
                    state.core_window_pid = Some(pid);
                    return 0; // stop enumeration
                }
            }
            if state.fallback_pid.is_none() {
                state.fallback_pid = Some(pid);
            }
        }
        1
    }

    let mut search = Search {
        host_pid,
        core_window_pid: None,
        fallback_pid: None,
    };
    unsafe {
        EnumChildWindows(
            host_hwnd as HWND,
            Some(enum_proc),
            (&mut search as *mut Search) as LPARAM,
        );
    }
    search.core_window_pid.or(search.fallback_pid)
}

#[cfg(not(windows))]
pub(crate) fn find_uwp_child_pid(_host_hwnd: isize, _host_pid: u32) -> Option<u32> {
    None
}

#[cfg(windows)]
pub fn capture_foreground(
    app: &tauri::AppHandle,
    extra_excluded: &[String],
) -> ForegroundSnapshot {
    use std::time::Instant;
    use tauri::Manager;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE, HWND};
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId,
        IsWindow, GA_ROOT,
    };

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn query_process_image_and_elevation(pid: u32) -> (Option<String>, Option<bool>) {
        if pid == 0 {
            return (None, None);
        }
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                let err = GetLastError();
                let elevated = if err == ERROR_ACCESS_DENIED {
                    Some(true)
                } else {
                    None
                };
                return (None, elevated);
            }
            let _guard = HandleGuard(handle);

            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let name = if QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0
                && len > 0
            {
                let full = String::from_utf16_lossy(&buf[..len as usize]);
                extract_basename(&full)
            } else {
                None
            };

            let mut token: HANDLE = std::ptr::null_mut();
            let elevated = if OpenProcessToken(handle, TOKEN_QUERY, &mut token) != 0 {
                let _token_guard = HandleGuard(token);
                let mut elev = TOKEN_ELEVATION { TokenIsElevated: 0 };
                let mut ret_len = 0u32;
                if GetTokenInformation(
                    token,
                    TokenElevation,
                    (&mut elev as *mut TOKEN_ELEVATION).cast(),
                    std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                    &mut ret_len,
                ) != 0
                {
                    Some(elev.TokenIsElevated != 0)
                } else {
                    None
                }
            } else {
                let err = GetLastError();
                if err == ERROR_ACCESS_DENIED {
                    Some(true)
                } else {
                    None
                }
            };

            (name, elevated)
        }
    }

    fn read_window_text(hwnd: HWND) -> Option<String> {
        let mut buf = [0u16; 512];
        let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return None;
        }
        let raw = String::from_utf16_lossy(&buf[..len as usize]);
        truncate_title(&raw)
    }

    fn read_window_class(hwnd: HWND) -> Option<String> {
        let mut buf = [0u16; 256];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            return None;
        }
        let raw = String::from_utf16_lossy(&buf[..len as usize]);
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    let started = Instant::now();
    let my_pid = std::process::id();

    let overlay_hwnd: HWND = app
        .get_webview_window(crate::overlay::OVERLAY_LABEL)
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as HWND)
        .unwrap_or(std::ptr::null_mut());

    let mut target_hwnd = unsafe { GetForegroundWindow() };
    if target_hwnd.is_null() {
        return ForegroundSnapshot::empty(false, started.elapsed().as_secs_f64() * 1000.0);
    }

    let mut target_pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(target_hwnd, &mut target_pid);
    }

    if target_pid == my_pid {
        // Distinguish overlay click (fall back to last external window) vs main Whispering UI click.
        let is_overlay = !overlay_hwnd.is_null()
            && (target_hwnd == overlay_hwnd
                || unsafe { GetAncestor(target_hwnd, GA_ROOT) } == overlay_hwnd);
        if is_overlay {
            let saved = crate::overlay::last_external_hwnd() as HWND;
            if !saved.is_null() && unsafe { IsWindow(saved) } != 0 {
                let mut saved_pid = 0u32;
                unsafe {
                    GetWindowThreadProcessId(saved, &mut saved_pid);
                }
                if saved_pid != 0 && saved_pid != my_pid {
                    target_hwnd = saved;
                    target_pid = saved_pid;
                } else {
                    return ForegroundSnapshot::empty(
                        true,
                        started.elapsed().as_secs_f64() * 1000.0,
                    );
                }
            } else {
                return ForegroundSnapshot::empty(true, started.elapsed().as_secs_f64() * 1000.0);
            }
        } else {
            return ForegroundSnapshot::empty(true, started.elapsed().as_secs_f64() * 1000.0);
        }
    }

    let (mut process_name, mut is_elevated_target) = query_process_image_and_elevation(target_pid);
    let mut effective_pid = target_pid;

    if is_uwp_frame_host(process_name.as_deref()) {
        if let Some(child_pid) = find_uwp_child_pid(target_hwnd as isize, target_pid) {
            let (child_name, child_elev) = query_process_image_and_elevation(child_pid);
            effective_pid = child_pid;
            if child_name.is_some() {
                process_name = child_name;
            }
            if child_elev.is_some() {
                is_elevated_target = child_elev;
            }
        }
    }

    let raw_title = read_window_text(target_hwnd);
    let window_class = read_window_class(target_hwnd);
    let is_sensitive_app =
        is_sensitive_target(process_name.as_deref(), raw_title.as_deref(), extra_excluded);
    let window_title = if is_sensitive_app { None } else { raw_title };
    let tier1_ms = (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;

    ForegroundSnapshot {
        target_hwnd: target_hwnd as isize,
        target_pid,
        effective_pid,
        is_self_window: false,
        is_sensitive_app,
        is_elevated_target,
        process_name,
        window_class,
        window_title,
        tier1_ms,
    }
}

#[cfg(not(windows))]
pub fn capture_foreground(
    _app: &tauri::AppHandle,
    _extra_excluded: &[String],
) -> ForegroundSnapshot {
    ForegroundSnapshot::empty(false, 0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_basename_handles_win_and_unix_paths() {
        assert_eq!(
            extract_basename(r"C:\Users\demo\AppData\Local\Programs\Microsoft VS Code\Code.exe"),
            Some("Code.exe".to_string())
        );
        assert_eq!(extract_basename("Weixin.exe"), Some("Weixin.exe".to_string()));
        assert_eq!(extract_basename("   "), None);
    }

    #[test]
    fn truncate_title_preserves_multibyte_utf8() {
        let long_cjk = "测试".repeat(200);
        let res = truncate_title(&long_cjk).unwrap();
        assert_eq!(res.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(truncate_title("   \t\n  "), None);
    }

    #[test]
    fn sensitive_denylist_matches_builtin_custom_and_incognito_titles() {
        assert!(is_sensitive_target(Some("1Password.exe"), None, &[]));
        assert!(is_sensitive_target(Some("KeePassXC.exe"), None, &[]));
        assert!(is_sensitive_target(Some("CredentialUIBroker.exe"), None, &[]));
        assert!(is_sensitive_target(
            Some("msedge.exe"),
            Some("Bank Login - InPrivate - Microsoft Edge"),
            &[]
        ));
        assert!(is_sensitive_target(
            Some("chrome.exe"),
            Some("无痕浏览 - Google Chrome"),
            &[]
        ));
        assert!(is_sensitive_target(
            Some("MyBankApp.exe"),
            Some("Home"),
            &["mybankapp".to_string()]
        ));
        assert!(!is_sensitive_target(
            Some("Code.exe"),
            Some("actions.ts - whispering"),
            &["mybankapp.exe".to_string()]
        ));
    }

    #[test]
    fn uwp_frame_host_detection_is_case_insensitive() {
        assert!(is_uwp_frame_host(Some("ApplicationFrameHost.exe")));
        assert!(is_uwp_frame_host(Some("applicationframehost.exe")));
        assert!(!is_uwp_frame_host(Some("Code.exe")));
        assert!(!is_uwp_frame_host(None));
    }
}
