//! Windows shortcuts unavailable through RegisterHotKey. Only the message-loop
//! thread touches key state. The emitter thread never runs inside the hook.
use std::{
    cell::RefCell,
    ptr::null_mut,
    sync::{
        mpsc::{channel, Sender},
        Mutex,
    },
    thread::{self, JoinHandle},
};
use tauri::{AppHandle, Emitter};
use windows_sys::Win32::{
    Foundation::{LPARAM, LRESULT, WPARAM},
    System::Threading::GetCurrentThreadId,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HookBinding {
    command_id: String,
    accelerator: String,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Event {
    command_id: String,
    accelerator: String,
    state: &'static str,
    #[serde(skip)]
    mask_alt: bool,
}

type Key = u16;
fn parse_key(token: &str) -> Result<Key, String> {
    let key = match token {
        "LeftControl" => VK_LCONTROL,
        "RightControl" => VK_RCONTROL,
        "Control" => VK_CONTROL,
        "LeftAlt" => VK_LMENU,
        "RightAlt" => VK_RMENU,
        "Alt" | "Option" => VK_MENU,
        "LeftShift" => VK_LSHIFT,
        "RightShift" => VK_RSHIFT,
        "Shift" => VK_SHIFT,
        "LeftSuper" => VK_LWIN,
        "RightSuper" => VK_RWIN,
        "Super" => SUPER,
        "Space" => VK_SPACE,
        "Tab" => VK_TAB,
        "Enter" => VK_RETURN,
        "Escape" | "Esc" => VK_ESCAPE,
        "Backspace" => VK_BACK,
        "Delete" => VK_DELETE,
        "Insert" => VK_INSERT,
        "Up" => VK_UP,
        "Down" => VK_DOWN,
        "Left" => VK_LEFT,
        "Right" => VK_RIGHT,
        "Home" => VK_HOME,
        "End" => VK_END,
        "PageUp" => VK_PRIOR,
        "PageDown" => VK_NEXT,
        "Capslock" | "CapsLock" => VK_CAPITAL,
        "Numlock" | "NumLock" => VK_NUMLOCK,
        "Scrolllock" | "ScrollLock" => VK_SCROLL,
        "PrintScreen" => VK_SNAPSHOT,
        "Pause" => VK_PAUSE,
        ";" => VK_OEM_1,
        "'" => VK_OEM_7,
        "," => VK_OEM_COMMA,
        "." => VK_OEM_PERIOD,
        "/" => VK_OEM_2,
        "\\" => VK_OEM_5,
        "[" => VK_OEM_4,
        "]" => VK_OEM_6,
        "-" => VK_OEM_MINUS,
        "=" | "Plus" => VK_OEM_PLUS,
        "\x60" => VK_OEM_3,
        t if t.len() == 1
            && (t.as_bytes()[0].is_ascii_uppercase() || t.as_bytes()[0].is_ascii_digit()) =>
        {
            t.as_bytes()[0] as Key
        }
        t => {
            if let Some(n @ 1..=24) = t.strip_prefix('F').and_then(|v| v.parse::<Key>().ok()) {
                return Ok(VK_F1 + n - 1);
            }
            return Err(format!("Unsupported shortcut key '{token}'"));
        }
    };
    Ok(key)
}

// A virtual key outside the byte range represents either Windows key.
const SUPER: Key = 256;
fn generic(k: Key) -> Key {
    match k {
        VK_LCONTROL | VK_RCONTROL => VK_CONTROL,
        VK_LSHIFT | VK_RSHIFT => VK_SHIFT,
        VK_LMENU | VK_RMENU => VK_MENU,
        VK_LWIN | VK_RWIN => SUPER,
        _ => k,
    }
}
fn modifier(k: Key) -> bool {
    matches!(generic(k), VK_CONTROL | VK_MENU | VK_SHIFT | SUPER)
}

struct Binding {
    spec: HookBinding,
    keys: Vec<Key>,
    active: bool,
    alt_only: bool,
}
impl Binding {
    fn parse(spec: HookBinding) -> Result<Self, String> {
        let mut keys = Vec::new();
        for token in spec.accelerator.split('+') {
            let key = parse_key(token)?;
            if keys
                .iter()
                .any(|&k| !modifier(k) || k == key || generic(k) == key || generic(key) == k)
            {
                return Err(format!("Invalid shortcut '{}'", spec.accelerator));
            }
            keys.push(key);
        }
        let alt_only =
            keys.iter().all(|&k| modifier(k)) && keys.iter().any(|&k| generic(k) == VK_MENU);
        Ok(Self {
            spec,
            keys,
            active: false,
            alt_only,
        })
    }
    fn event(&self, mask_alt: bool) -> Event {
        Event {
            command_id: self.spec.command_id.clone(),
            accelerator: self.spec.accelerator.clone(),
            state: if self.active { "Pressed" } else { "Released" },
            mask_alt,
        }
    }
}

#[derive(Default)]
struct State {
    bindings: Vec<Binding>,
    down: Vec<Key>,
    paused: bool,
}

impl State {
    fn reset(&mut self, tx: &Sender<Event>) {
        self.down.clear();
        for b in &mut self.bindings {
            if b.active {
                b.active = false;
                let _ = tx.send(b.event(false));
            }
        }
    }

    // Low-level callbacks arrive before Windows updates the async state for
    // the current key. Only reconcile other keys, including across lock/sleep.
    fn reconcile(&mut self, keep: Key, is_down: impl Fn(Key) -> bool, tx: &Sender<Event>) {
        for i in (0..self.down.len()).rev() {
            let key = self.down[i];
            if key != keep && !is_down(key) {
                self.key(key, false, tx);
            }
        }
    }

    fn key(&mut self, key: Key, pressed: bool, tx: &Sender<Event>) {
        if self.paused || self.bindings.is_empty() || self.down.contains(&key) == pressed {
            return;
        }
        if pressed {
            self.down.push(key)
        } else {
            self.down.retain(|&k| k != key)
        }
        for b in &mut self.bindings {
            // Only a keydown can start a gesture. Releasing Shift from
            // Shift+RightAlt must not retroactively fire bare RightAlt.
            if !b.active
                && (!pressed
                    || !self
                        .down
                        .iter()
                        .all(|&k| b.keys.contains(&k) || b.keys.contains(&generic(k))))
            {
                continue;
            }
            let active = b.keys.iter().all(|&required| {
                self.down
                    .iter()
                    .any(|&k| k == required || generic(k) == required)
            });
            if b.active != active {
                b.active = active;
                // Queue the masking input while Alt is still held.
                let _ = tx.send(b.event(active && b.alt_only));
            }
        }
    }
}

struct Context {
    state: State,
    tx: Sender<Event>,
}
thread_local! {static CONTEXT:RefCell<Option<Context>>=const{RefCell::new(None)};}

unsafe extern "system" fn keyboard(code: i32, msg: WPARAM, data: LPARAM) -> LRESULT {
    let message = msg as u32;
    if code == HC_ACTION as i32
        && matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN | WM_KEYUP | WM_SYSKEYUP)
    {
        let kb = unsafe { &*(data as *const KBDLLHOOKSTRUCT) };
        let key = kb.vkCode as Key;
        // Windows marks the synthetic Ctrl prefix of AltGr with a 0x200 scan flag.
        if kb.flags & LLKHF_INJECTED == 0 && !(key == VK_LCONTROL && kb.scanCode & 0x200 != 0) {
            CONTEXT.with_borrow_mut(|ctx| {
                if let Some(ctx) = ctx {
                    if !ctx.state.down.is_empty() {
                        ctx.state.reconcile(
                            key,
                            |k| (unsafe { GetAsyncKeyState(k as i32) } as u16 & 0x8000) != 0,
                            &ctx.tx,
                        );
                    }
                    ctx.state
                        .key(key, matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN), &ctx.tx);
                }
            });
        }
    }
    unsafe { CallNextHookEx(null_mut(), code, msg, data) }
}

fn mask_menu() {
    let mut inputs: [INPUT; 2] = unsafe { std::mem::zeroed() };
    for (i, input) in inputs.iter_mut().enumerate() {
        input.r#type = INPUT_KEYBOARD;
        input.Anonymous.ki.wVk = VK_NONAME;
        input.Anonymous.ki.dwFlags = if i == 1 { KEYEVENTF_KEYUP } else { 0 };
    }
    unsafe {
        SendInput(2, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
    }
}

enum Update {
    Bindings(Vec<Binding>),
    Paused(bool),
}
const CONFIG: u32 = WM_APP + 1;
struct Hook {
    id: u32,
    thread: JoinHandle<()>,
    updates: Sender<(Update, Sender<()>)>,
}
static PAUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static HOOK: Mutex<Option<Hook>> = Mutex::new(None);

impl Hook {
    fn start(app: AppHandle) -> Result<Self, String> {
        let (tx, events) = channel::<Event>();
        let (ready, started) = channel();
        let (updates, rx) = channel::<(Update, Sender<()>)>();
        thread::Builder::new()
            .name("shortcut-events".into())
            .spawn(move || {
                for event in events {
                    if event.mask_alt {
                        mask_menu()
                    }
                    let _ = app.emit("custom-hotkey", event);
                }
            })
            .map_err(|e| e.to_string())?;
        let thread = thread::Builder::new()
            .name("shortcut-hook".into())
            .spawn(move || unsafe {
                let mut msg: MSG = std::mem::zeroed();
                PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
                let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), null_mut(), 0);
                if hook.is_null() {
                    let _ = ready.send(Err(std::io::Error::last_os_error().to_string()));
                    return;
                }
                CONTEXT.set(Some(Context {
                    state: State {
                        paused: PAUSED.load(std::sync::atomic::Ordering::Relaxed),
                        ..Default::default()
                    },
                    tx,
                }));
                let _ = ready.send(Ok(GetCurrentThreadId()));
                while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
                    if msg.message == CONFIG {
                        if let Ok((update, done)) = rx.try_recv() {
                            CONTEXT.with_borrow_mut(|slot| {
                                if let Some(ctx) = slot.as_mut() {
                                    ctx.state.reset(&ctx.tx);
                                    match update {
                                        Update::Bindings(bindings) => ctx.state.bindings = bindings,
                                        Update::Paused(paused) => ctx.state.paused = paused,
                                    }
                                    let _ = done.send(());
                                }
                            });
                        }
                    } else {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
                UnhookWindowsHookEx(hook);
                CONTEXT.take();
            })
            .map_err(|e| e.to_string())?;
        let id = started.recv().map_err(|e| e.to_string())??;
        Ok(Self {
            id,
            thread,
            updates,
        })
    }

    fn update(&self, update: Update) -> Result<(), String> {
        let (tx, rx) = channel();
        self.updates.send((update, tx)).map_err(|e| e.to_string())?;
        if unsafe { PostThreadMessageW(self.id, CONFIG, 0, 0) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        rx.recv().map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn hotkey_hook_set_bindings(app: AppHandle, bindings: Vec<HookBinding>) -> Result<(), String> {
    let parsed = bindings
        .into_iter()
        .map(Binding::parse)
        .collect::<Result<Vec<_>, _>>()?;
    let mut slot = HOOK.lock().map_err(|e| e.to_string())?;
    if slot.is_none() {
        if parsed.is_empty() {
            return Ok(());
        }
        *slot = Some(Hook::start(app)?);
    }
    slot.as_ref()
        .ok_or("Keyboard hook unavailable")?
        .update(Update::Bindings(parsed))
}

#[tauri::command]
pub fn hotkey_hook_set_paused(paused: bool) -> Result<(), String> {
    let slot = HOOK.lock().map_err(|e| e.to_string())?;
    PAUSED.store(paused, std::sync::atomic::Ordering::Relaxed);
    if let Some(hook) = slot.as_ref() {
        hook.update(Update::Paused(paused))?;
    }
    Ok(())
}

pub fn shutdown() {
    if let Some(hook) = HOOK.lock().ok().and_then(|mut slot| slot.take()) {
        if unsafe { PostThreadMessageW(hook.id, WM_QUIT, 0, 0) } != 0 {
            let _ = hook.thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(s: &str) -> Result<Binding, String> {
        Binding::parse(HookBinding {
            command_id: "pushToTalk".into(),
            accelerator: s.into(),
        })
    }
    fn run(s: &str, keys: &[(Key, bool)], paused: bool) -> Vec<(&'static str, bool)> {
        let mut state = State {
            bindings: vec![parse(s).unwrap()],
            paused,
            ..Default::default()
        };
        let (tx, rx) = channel();
        for &(k, p) in keys {
            state.key(k, p, &tx)
        }
        rx.try_iter().map(|e| (e.state, e.mask_alt)).collect()
    }
    #[test]
    fn tokens() {
        assert_eq!(parse_key("Plus"), Ok(VK_OEM_PLUS));
        for valid in [
            "RightAlt",
            "RightControl",
            "RightAlt+RightControl",
            "RightAlt+Space",
            "RightControl+D",
            "RightAlt+F9",
            "Shift+LeftSuper",
        ] {
            assert!(parse(valid).is_ok())
        }
        for invalid in [
            "",
            "Foo",
            "RightAlt+",
            "Space+RightAlt",
            "RightAlt+F25",
            "Alt+RightAlt",
        ] {
            assert!(parse(invalid).is_err())
        }
    }
    #[test]
    fn repeat_and_pause() {
        let keys = [(VK_RMENU, true), (VK_RMENU, true), (VK_RMENU, false)];
        assert_eq!(
            run("RightAlt", &keys, false),
            [("Pressed", true), ("Released", false)]
        );
        assert!(run("RightAlt", &keys, true).is_empty());
    }
    #[test]
    fn either_order_and_partial_release() {
        for (a, b) in [(VK_RMENU, VK_RCONTROL), (VK_RCONTROL, VK_RMENU)] {
            assert_eq!(
                run(
                    "RightAlt+RightControl",
                    &[(a, true), (b, true), (a, false), (b, false)],
                    false
                ),
                [("Pressed", true), ("Released", false)]
            );
        }
        assert_eq!(
            run(
                "RightAlt+Space",
                &[(VK_RMENU, true), (VK_SPACE, true), (VK_RMENU, false)],
                false
            ),
            [("Pressed", false), ("Released", false)]
        );
    }
    #[test]
    fn unrelated_key_after_activation_does_not_interrupt_hold() {
        assert_eq!(
            run(
                "RightAlt",
                &[
                    (VK_RMENU, true),
                    (VK_D, true),
                    (VK_D, false),
                    (VK_RMENU, false)
                ],
                false
            ),
            [("Pressed", true), ("Released", false)]
        );
    }

    #[test]
    fn bare_alt_requires_an_exact_press() {
        for extra in [VK_LSHIFT, VK_RCONTROL, VK_D] {
            for (first, second) in [(extra, VK_RMENU), (VK_RMENU, extra)] {
                let keys = [
                    (extra, true),
                    (VK_RMENU, true),
                    (first, false),
                    (second, false),
                ];
                assert!(run("RightAlt", &keys, false).is_empty());
            }
        }
        assert_eq!(
            run("RightAlt", &[(VK_RMENU, true), (VK_RMENU, false)], false),
            [("Pressed", true), ("Released", false)]
        );
    }

    #[test]
    fn stale_keys_release_and_do_not_block_new_gestures() {
        let mut state = State {
            bindings: vec![parse("RightAlt").unwrap(), parse("RightControl").unwrap()],
            ..Default::default()
        };
        let (tx, rx) = channel();
        state.key(VK_RMENU, true, &tx);
        state.key(VK_D, true, &tx);
        state.key(VK_LSHIFT, true, &tx);
        state.reconcile(VK_D, |k| k == VK_LSHIFT, &tx);
        assert_eq!(state.down, [VK_D, VK_LSHIFT]);
        state.reconcile(VK_RCONTROL, |_| false, &tx);
        state.key(VK_RCONTROL, true, &tx);
        assert_eq!(state.down, [VK_RCONTROL]);
        let events: Vec<_> = rx.try_iter().map(|e| (e.accelerator, e.state)).collect();
        assert_eq!(
            events,
            [
                ("RightAlt".to_string(), "Pressed"),
                ("RightAlt".to_string(), "Released"),
                ("RightControl".to_string(), "Pressed"),
            ]
        );
    }
}
