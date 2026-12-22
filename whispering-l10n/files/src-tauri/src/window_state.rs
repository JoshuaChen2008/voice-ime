//! Keep normal window bounds in physical pixels, independently of the maximized flag.
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
struct Geometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

struct WorkArea {
    origin: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    scale: f64,
}

impl WorkArea {
    fn overlap(&self, g: Geometry) -> i64 {
        // Widen before adding untrusted coordinates from disk.
        let overlap = |a: i32, w: u32, b: i32, h: u32| {
            let (a, b) = (i64::from(a), i64::from(b));
            ((a + i64::from(w)).min(b + i64::from(h)) - a.max(b)).max(0)
        };
        overlap(g.x, g.width, self.origin.x, self.size.width).saturating_mul(overlap(
            g.y,
            g.height,
            self.origin.y,
            self.size.height,
        ))
    }
}

fn fit(mut g: Geometry, monitors: &[WorkArea]) -> Option<Geometry> {
    let area = monitors
        .iter()
        .filter(|m| m.size.width > 0 && m.size.height > 0)
        .max_by_key(|m| m.overlap(g))?;
    let disconnected = area.overlap(g) == 0;
    let axis = |pos: i32, size: u32, start: i32, span: u32, min: f64| {
        let min = (min * area.scale).ceil() as u32;
        let size = size.clamp(min, span.max(min));
        let slack = span.saturating_sub(size);
        let pos = if disconnected {
            start.saturating_add_unsigned(slack / 2)
        } else {
            pos.clamp(start, start.saturating_add_unsigned(slack))
        };
        (pos, size)
    };
    (g.x, g.width) = axis(g.x, g.width, area.origin.x, area.size.width, 520.0);
    (g.y, g.height) = axis(g.y, g.height, area.origin.y, area.size.height, 460.0);
    Some(g)
}

#[derive(Default)]
struct SavedState {
    path: Option<PathBuf>,
    geometry: Option<Geometry>,
    maximize_on_show: bool,
    pending: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl SavedState {
    fn write(&self) -> std::io::Result<()> {
        if let (Some(path), Some(g)) = (&self.path, self.geometry) {
            let Some(parent) = path.parent() else {
                return Ok(());
            };
            fs::create_dir_all(parent)?;
            let mut temp = tempfile::NamedTempFile::new_in(parent)?;
            serde_json::to_writer(&mut temp, &g)?;
            temp.persist(path)?;
        }
        Ok(())
    }
}

fn bounds(win: &WebviewWindow) -> Option<Geometry> {
    let pos = win.outer_position().ok()?;
    let size = win.inner_size().ok()?;
    Some(Geometry {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: false,
    })
}

pub fn restore(app: &AppHandle, win: &WebviewWindow) {
    let path = app
        .path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("window-state.json"));
    let saved = path
        .as_ref()
        .and_then(|file| fs::read(file).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let monitors = win
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| WorkArea {
            origin: m.work_area().position,
            size: m.work_area().size,
            scale: m.scale_factor(),
        })
        .collect::<Vec<_>>();
    let geometry = saved
        .or_else(|| bounds(win))
        .and_then(|g| fit(g, &monitors));
    if let Some(g) = geometry {
        let _ = win.set_position(PhysicalPosition::new(g.x, g.y));
        let _ = win.set_size(PhysicalSize::new(g.width, g.height));
    }
    // On Windows maximize() also shows a hidden window. Defer it until the first real show.
    app.manage(Mutex::new(SavedState {
        path,
        geometry,
        maximize_on_show: geometry.is_some_and(|g| g.maximized),
        pending: None,
    }));
}

pub fn take_maximized(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<Mutex<SavedState>>() else {
        return false;
    };
    let mut state = state.lock().unwrap_or_else(|e| e.into_inner());
    std::mem::take(&mut state.maximize_on_show)
}

pub fn save(app: &AppHandle, immediate: bool) {
    let Some(state) = app.try_state::<Mutex<SavedState>>() else {
        return;
    };
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    // Do not save minimized Windows sentinel coordinates (-32000, -32000).
    let visible = win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(true);
    let maximized = visible && win.is_maximized().unwrap_or(false);
    let normal = if visible && !maximized {
        bounds(&win)
    } else {
        None
    };
    let mut state = state.lock().unwrap_or_else(|e| e.into_inner());
    if maximized {
        if let Some(g) = state.geometry.as_mut() {
            g.maximized = true;
        }
    } else if let Some(g) = normal {
        state.geometry = Some(g);
    } else if !immediate {
        return;
    }
    if let Some(task) = state.pending.take() {
        task.abort();
    }
    if immediate {
        if let Err(e) = state.write() {
            log::warn!("Saving window state failed: {e}");
        }
    } else {
        let app = app.clone();
        state.pending = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(350)).await;
            let state = app.state::<Mutex<SavedState>>();
            let state = state.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(e) = state.write() {
                log::warn!("Saving window state failed: {e}");
            }
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn display(x: i32, scale: f64) -> WorkArea {
        WorkArea {
            origin: PhysicalPosition::new(x, 0),
            size: PhysicalSize::new(1920, 1040),
            scale,
        }
    }

    #[test]
    fn disconnected_display_and_legacy_size_are_corrected_for_dpi() {
        let g = Geometry {
            x: i32::MAX,
            y: -32000,
            width: 72,
            height: 84,
            maximized: true,
        };
        assert_eq!(
            fit(g, &[display(0, 1.5)]),
            Some(Geometry {
                x: 570,
                y: 175,
                width: 780,
                height: 690,
                maximized: true
            })
        );
        assert_eq!(fit(g, &[]), None);
    }

    #[test]
    fn preserves_negative_coordinates_and_keeps_titlebar_reachable() {
        let g = Geometry {
            x: -1800,
            y: -25,
            width: 1100,
            height: 700,
            maximized: false,
        };
        let monitors = [display(0, 1.0), display(-1920, 1.0)];
        assert_eq!(fit(g, &monitors), Some(Geometry { y: 0, ..g }));
        let oversized = Geometry {
            width: u32::MAX,
            height: u32::MAX,
            x: 100,
            ..g
        };
        assert_eq!(
            fit(oversized, &monitors),
            Some(Geometry {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
                maximized: false
            })
        );
    }
}
