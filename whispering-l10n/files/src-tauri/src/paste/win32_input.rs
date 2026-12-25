//! Windows foreground window inspection, UIPI integrity checking, responsiveness
//! probing, modifier-key hygiene, and direct Win32 `SendInput` helpers.

#[cfg(windows)]
use std::sync::OnceLock;

/// Windows Mandatory Integrity Level RIDs (defined inline as `u32` so they match
/// `*GetSidSubAuthority(...)` directly without pulling `Win32_System_SystemServices`).
pub const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
pub const SECURITY_MANDATORY_HIGH_RID: u32 = 0x3000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UipiProbe {
    Allowed,
    SuspectedElevated,
    ConfirmedBlocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponsivenessProbe {
    Responsive,
    HungOrTimeout,
    AccessDeniedUipi,
}

#[derive(Debug, Clone)]
pub struct ForegroundTarget {
    pub hwnd: isize,
    pub pid: u32,
    pub process_name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyStep {
    Down(u16),
    Up(u16),
    SleepMs(u64),
}

/// Virtual key constants mirrored for cross-platform unit tests.
pub const VK_LCONTROL_U16: u16 = 0xA2;
pub const VK_RCONTROL_U16: u16 = 0xA3;
pub const VK_LSHIFT_U16: u16 = 0xA0;
pub const VK_RSHIFT_U16: u16 = 0xA1;
pub const VK_LMENU_U16: u16 = 0xA4;
pub const VK_RMENU_U16: u16 = 0xA5;
pub const VK_LWIN_U16: u16 = 0x5B;
pub const VK_RWIN_U16: u16 = 0x5C;
pub const VK_V_U16: u16 = 0x56;
pub const VK_RETURN_U16: u16 = 0x0D;
pub const VK_NONAME_U16: u16 = 0xFC;

/// Pure UIPI classification comparing our process integrity/UIAccess against a target.
pub fn classify_uipi(
    my_il_rid: u32,
    my_uiaccess: bool,
    target_il_rid: u32,
    target_uiaccess: bool,
) -> UipiProbe {
    if target_il_rid > my_il_rid {
        return UipiProbe::ConfirmedBlocked;
    }
    if target_il_rid == my_il_rid && target_uiaccess && !my_uiaccess {
        return UipiProbe::ConfirmedBlocked;
    }
    UipiProbe::Allowed
}

/// Pure helper deciding UIPI status when `OpenProcess` or `OpenProcessToken` returns
/// `ERROR_ACCESS_DENIED` (5).
pub fn classify_access_denied(my_il_rid: u32) -> UipiProbe {
    if my_il_rid < SECURITY_MANDATORY_HIGH_RID {
        UipiProbe::SuspectedElevated
    } else {
        UipiProbe::Allowed
    }
}

pub fn is_extended_vk(vk: u16) -> bool {
    matches!(
        vk,
        VK_RCONTROL_U16 | VK_RMENU_U16 | VK_LWIN_U16 | VK_RWIN_U16
    )
}

/// Builds the exact keystroke sequence for `Ctrl+V`, masking any still-held `Alt` or `Win`
/// modifiers with `VK_NONAME` + `VK_LCONTROL` down BEFORE releasing them so neither
/// `WM_SYSCOMMAND`/`SC_KEYMENU` (menu bar focus steal) nor the Start Menu can trigger.
pub fn build_ctrl_v_plan(held_non_ctrl_modifiers: &[u16]) -> Vec<KeyStep> {
    let mut plan = Vec::with_capacity(held_non_ctrl_modifiers.len() + 10);
    let has_alt_or_win = held_non_ctrl_modifiers.iter().any(|&vk| {
        matches!(
            vk,
            VK_LMENU_U16 | VK_RMENU_U16 | VK_LWIN_U16 | VK_RWIN_U16
        )
    });

    if has_alt_or_win {
        // Mask bare Alt/Win release before sending keyup (same technique as hotkey_hook.rs).
        plan.push(KeyStep::Down(VK_NONAME_U16));
        plan.push(KeyStep::Up(VK_NONAME_U16));
    }

    // Hold Left Control before releasing conflicting modifiers so Alt/Win keyups happen
    // inside a Ctrl chord and Ctrl is already active for V.
    plan.push(KeyStep::Down(VK_LCONTROL_U16));

    for &vk in held_non_ctrl_modifiers {
        if matches!(
            vk,
            VK_LSHIFT_U16
                | VK_RSHIFT_U16
                | VK_LMENU_U16
                | VK_RMENU_U16
                | VK_LWIN_U16
                | VK_RWIN_U16
        ) {
            plan.push(KeyStep::Up(vk));
        }
    }

    plan.push(KeyStep::SleepMs(5));
    plan.push(KeyStep::Down(VK_V_U16));
    plan.push(KeyStep::SleepMs(8));
    plan.push(KeyStep::Up(VK_V_U16));
    plan.push(KeyStep::SleepMs(5));
    plan.push(KeyStep::Up(VK_LCONTROL_U16));
    plan
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::Path;
    use std::ptr::null_mut;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE, HWND,
    };
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
        TokenUIAccess, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, MapVirtualKeyW, SendInput, INPUT, INPUT_KEYBOARD, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, IsHungAppWindow, SendMessageTimeoutW,
        SMTO_ABORTIFHUNG, SMTO_BLOCK, WM_NULL,
    };

    const MODIFIER_SETTLE_MAX: Duration = Duration::from_millis(250);
    const MODIFIER_POLL_INTERVAL: Duration = Duration::from_millis(15);

    static SELF_TOKEN_INFO: OnceLock<(u32, bool)> = OnceLock::new();

    unsafe fn read_token_integrity_and_uiaccess(token: HANDLE) -> Option<(u32, bool)> {
        let mut needed: u32 = 0;
        GetTokenInformation(token, TokenIntegrityLevel, null_mut(), 0, &mut needed);
        if needed == 0 {
            return None;
        }
        let mut buf = vec![0u8; needed as usize];
        if GetTokenInformation(
            token,
            TokenIntegrityLevel,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        ) == 0
        {
            return None;
        }
        let label = &*(buf.as_ptr().cast::<TOKEN_MANDATORY_LABEL>());
        let sid = label.Label.Sid;
        if sid.is_null() {
            return None;
        }
        let count_ptr = GetSidSubAuthorityCount(sid);
        if count_ptr.is_null() || *count_ptr == 0 {
            return None;
        }
        let sub_idx = (*count_ptr - 1) as u32;
        let rid_ptr = GetSidSubAuthority(sid, sub_idx);
        if rid_ptr.is_null() {
            return None;
        }
        let il_rid = *rid_ptr;

        let mut uiaccess: u32 = 0;
        let mut uiaccess_len: u32 = std::mem::size_of::<u32>() as u32;
        let has_uiaccess = GetTokenInformation(
            token,
            TokenUIAccess,
            (&mut uiaccess as *mut u32).cast(),
            uiaccess_len,
            &mut uiaccess_len,
        ) != 0
            && uiaccess != 0;

        Some((il_rid, has_uiaccess))
    }

    fn self_token_info() -> (u32, bool) {
        *SELF_TOKEN_INFO.get_or_init(|| unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return (SECURITY_MANDATORY_MEDIUM_RID, false);
            }
            let info = read_token_integrity_and_uiaccess(token)
                .unwrap_or((SECURITY_MANDATORY_MEDIUM_RID, false));
            CloseHandle(token);
            info
        })
    }

    fn query_process_basename(pid: u32) -> Option<String> {
        unsafe {
            let hproc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if hproc.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                hproc,
                PROCESS_NAME_WIN32,
                buf.as_mut_ptr(),
                &mut len,
            );
            CloseHandle(hproc);
            if ok == 0 || len == 0 {
                return None;
            }
            let os = OsString::from_wide(&buf[..len as usize]);
            Path::new(&os)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
        }
    }

    pub fn capture_foreground_target() -> Option<ForegroundTarget> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_null() {
                return None;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            let process_name = if pid != 0 {
                query_process_basename(pid)
            } else {
                None
            };
            Some(ForegroundTarget {
                hwnd: hwnd as isize,
                pid,
                process_name,
            })
        }
    }

    pub fn probe_target_uipi(target_pid: u32) -> UipiProbe {
        if target_pid == 0 || target_pid == std::process::id() {
            return UipiProbe::Allowed;
        }
        let (my_il, my_uiaccess) = self_token_info();
        unsafe {
            let hproc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, target_pid);
            if hproc.is_null() {
                return if GetLastError() == ERROR_ACCESS_DENIED {
                    classify_access_denied(my_il)
                } else {
                    UipiProbe::Allowed
                };
            }
            let mut token: HANDLE = null_mut();
            let opened = OpenProcessToken(hproc, TOKEN_QUERY, &mut token);
            let err = GetLastError();
            CloseHandle(hproc);
            if opened == 0 {
                return if err == ERROR_ACCESS_DENIED {
                    classify_access_denied(my_il)
                } else {
                    UipiProbe::Allowed
                };
            }
            let result = match read_token_integrity_and_uiaccess(token) {
                Some((target_il, target_uiaccess)) => {
                    classify_uipi(my_il, my_uiaccess, target_il, target_uiaccess)
                }
                None => UipiProbe::Allowed,
            };
            CloseHandle(token);
            result
        }
    }

    pub fn probe_window_responsive(hwnd_raw: isize, timeout_ms: u32) -> ResponsivenessProbe {
        let hwnd = hwnd_raw as HWND;
        if hwnd.is_null() {
            return ResponsivenessProbe::HungOrTimeout;
        }
        unsafe {
            if IsHungAppWindow(hwnd) != 0 {
                return ResponsivenessProbe::HungOrTimeout;
            }
            let mut result: usize = 0;
            let ok = SendMessageTimeoutW(
                hwnd,
                WM_NULL,
                0,
                0,
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                timeout_ms,
                &mut result,
            );
            if ok != 0 {
                ResponsivenessProbe::Responsive
            } else if GetLastError() == ERROR_ACCESS_DENIED {
                ResponsivenessProbe::AccessDeniedUipi
            } else {
                ResponsivenessProbe::HungOrTimeout
            }
        }
    }

    fn is_vk_down(vk: u16) -> bool {
        unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
    }

    fn held_all_modifiers() -> Vec<u16> {
        const ALL_MODS: [u16; 8] = [
            VK_LCONTROL_U16,
            VK_RCONTROL_U16,
            VK_LSHIFT_U16,
            VK_RSHIFT_U16,
            VK_LMENU_U16,
            VK_RMENU_U16,
            VK_LWIN_U16,
            VK_RWIN_U16,
        ];
        ALL_MODS.into_iter().filter(|&vk| is_vk_down(vk)).collect()
    }

    fn held_non_ctrl_modifiers() -> Vec<u16> {
        const NON_CTRL: [u16; 6] = [
            VK_LSHIFT_U16,
            VK_RSHIFT_U16,
            VK_LMENU_U16,
            VK_RMENU_U16,
            VK_LWIN_U16,
            VK_RWIN_U16,
        ];
        NON_CTRL.into_iter().filter(|&vk| is_vk_down(vk)).collect()
    }

    fn make_key_input(vk: u16, key_up: bool) -> INPUT {
        let mut input: INPUT = unsafe { std::mem::zeroed() };
        input.r#type = INPUT_KEYBOARD;
        input.Anonymous.ki.wVk = vk;
        input.Anonymous.ki.wScan = if vk == VK_NONAME_U16 {
            0
        } else {
            unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 }
        };
        let mut flags = 0u32;
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        if is_extended_vk(vk) {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        input.Anonymous.ki.dwFlags = flags;
        input
    }

    fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
        if inputs.is_empty() {
            return Ok(());
        }
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if sent as usize != inputs.len() {
            let err = unsafe { GetLastError() };
            return Err(format!(
                "SendInput sent {sent}/{} events (win32 error {err})",
                inputs.len()
            ));
        }
        Ok(())
    }

    /// Waits briefly for physically held modifiers (e.g. PTT RightAlt) to release,
    /// then sends `Ctrl+V` with hardware scan codes and Alt/Win menu-masking.
    pub fn send_ctrl_v_blocking() -> Result<(), String> {
        let deadline = Instant::now() + MODIFIER_SETTLE_MAX;
        while !held_all_modifiers().is_empty() && Instant::now() < deadline {
            std::thread::sleep(MODIFIER_POLL_INTERVAL);
        }

        let still_held_non_ctrl = held_non_ctrl_modifiers();
        let plan = build_ctrl_v_plan(&still_held_non_ctrl);

        let mut batch: Vec<INPUT> = Vec::with_capacity(plan.len());
        for step in plan {
            match step {
                KeyStep::Down(vk) => batch.push(make_key_input(vk, false)),
                KeyStep::Up(vk) => batch.push(make_key_input(vk, true)),
                KeyStep::SleepMs(ms) => {
                    send_inputs(&batch)?;
                    batch.clear();
                    std::thread::sleep(Duration::from_millis(ms));
                }
            }
        }
        send_inputs(&batch)
    }

    pub fn send_enter_blocking() -> Result<(), String> {
        let inputs = [
            make_key_input(VK_RETURN_U16, false),
            make_key_input(VK_RETURN_U16, true),
        ];
        send_inputs(&inputs)
    }
}

#[cfg(windows)]
pub use imp::{
    capture_foreground_target, probe_target_uipi, probe_window_responsive, send_ctrl_v_blocking,
    send_enter_blocking,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uipi_classification_matrix() {
        assert_eq!(
            classify_uipi(
                SECURITY_MANDATORY_MEDIUM_RID,
                false,
                SECURITY_MANDATORY_HIGH_RID,
                false
            ),
            UipiProbe::ConfirmedBlocked
        );
        assert_eq!(
            classify_uipi(
                SECURITY_MANDATORY_MEDIUM_RID,
                false,
                SECURITY_MANDATORY_MEDIUM_RID,
                true
            ),
            UipiProbe::ConfirmedBlocked
        );
        assert_eq!(
            classify_uipi(
                SECURITY_MANDATORY_MEDIUM_RID,
                false,
                SECURITY_MANDATORY_MEDIUM_RID,
                false
            ),
            UipiProbe::Allowed
        );
        assert_eq!(
            classify_uipi(
                SECURITY_MANDATORY_MEDIUM_RID,
                false,
                0x1000, // Low / AppContainer
                false
            ),
            UipiProbe::Allowed
        );
        assert_eq!(
            classify_uipi(
                SECURITY_MANDATORY_HIGH_RID,
                false,
                SECURITY_MANDATORY_HIGH_RID,
                false
            ),
            UipiProbe::Allowed
        );
        assert_eq!(
            classify_access_denied(SECURITY_MANDATORY_MEDIUM_RID),
            UipiProbe::SuspectedElevated
        );
        assert_eq!(
            classify_access_denied(SECURITY_MANDATORY_HIGH_RID),
            UipiProbe::Allowed
        );
    }

    #[test]
    fn modifier_masking_precedes_alt_win_keyup() {
        let plan = build_ctrl_v_plan(&[VK_RMENU_U16, VK_LWIN_U16]);
        let noname_down = plan
            .iter()
            .position(|s| *s == KeyStep::Down(VK_NONAME_U16))
            .expect("VK_NONAME down required");
        let ctrl_down = plan
            .iter()
            .position(|s| *s == KeyStep::Down(VK_LCONTROL_U16))
            .expect("VK_LCONTROL down required");
        let alt_up = plan
            .iter()
            .position(|s| *s == KeyStep::Up(VK_RMENU_U16))
            .expect("VK_RMENU up required");
        let win_up = plan
            .iter()
            .position(|s| *s == KeyStep::Up(VK_LWIN_U16))
            .expect("VK_LWIN up required");
        let v_down = plan
            .iter()
            .position(|s| *s == KeyStep::Down(VK_V_U16))
            .expect("VK_V down required");

        assert!(noname_down < ctrl_down);
        assert!(ctrl_down < alt_up);
        assert!(ctrl_down < win_up);
        assert!(alt_up < v_down);
        assert!(win_up < v_down);
    }

    #[test]
    fn clean_ctrl_v_plan_omits_noname_when_no_alt_or_win_held() {
        let plan = build_ctrl_v_plan(&[]);
        assert!(!plan.contains(&KeyStep::Down(VK_NONAME_U16)));
        assert_eq!(plan.first(), Some(&KeyStep::Down(VK_LCONTROL_U16)));
        assert_eq!(plan.last(), Some(&KeyStep::Up(VK_LCONTROL_U16)));
    }
}
