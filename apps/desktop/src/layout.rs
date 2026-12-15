// Window preferences belong to a particular desktop, never the shared library.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Preferences {
    pub dark: bool,
    maximized: bool,
    bounds: Option<Bounds>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Bounds {
    monitor: Option<String>,
    origin: (i32, i32),
    // Logical client size and fractions of the remaining work area. Absolute
    // pixel coordinates cannot be reused after a DPI or taskbar change.
    width: f64,
    height: f64,
    x: f64,
    y: f64,
}

#[derive(Debug, Clone)]
struct Screen {
    name: Option<String>,
    origin: (i32, i32),
    work: (u32, u32),
    scale: f64,
}

impl From<&Monitor> for Screen {
    fn from(monitor: &Monitor) -> Self {
        let area = monitor.work_area();
        Self {
            name: monitor.name().cloned(),
            origin: (area.position.x, area.position.y),
            work: (area.size.width, area.size.height),
            scale: monitor.scale_factor().clamp(0.5, 10.),
        }
    }
}

#[derive(Debug)]
struct Placement {
    position: PhysicalPosition<i32>,
    inner: PhysicalSize<u32>,
    minimum: PhysicalSize<u32>,
}

fn screen_for<'a>(
    saved: Option<&Bounds>,
    screens: &'a [Screen],
    primary: &'a Screen,
) -> &'a Screen {
    let Some(bounds) = saved else { return primary };
    // Several monitors may have the same model name.
    let named = |screen: &&Screen| bounds.monitor.is_some() && screen.name == bounds.monitor;
    screens
        .iter()
        .filter(named)
        .find(|s| s.origin == bounds.origin)
        .or_else(|| screens.iter().find(named))
        .or_else(|| screens.iter().find(|s| s.origin == bounds.origin))
        .unwrap_or(primary)
}

fn placement(screen: &Screen, saved: Option<&Bounds>, frame: (u32, u32)) -> Placement {
    let logical = |value: f64| (value * screen.scale).round() as u32;
    let available = (
        screen.work.0.saturating_sub(frame.0).max(1),
        screen.work.1.saturating_sub(frame.1).max(1),
    );
    let minimum = PhysicalSize::new(
        logical(680.).min(available.0),
        logical(430.).min(available.1),
    );
    let width = saved.map(|b| logical(b.width)).unwrap_or_else(|| {
        screen
            .work
            .0
            .saturating_sub(logical(36.))
            .min(logical(1370.))
    });
    let height = saved.map(|b| logical(b.height)).unwrap_or_else(|| {
        screen
            .work
            .1
            .saturating_sub(logical(84.))
            .min(logical(896.))
    });
    let inner = PhysicalSize::new(
        width.clamp(minimum.width, available.0),
        height.clamp(minimum.height, available.1),
    );
    let offset =
        |range: u32, fraction: f64| (f64::from(range) * fraction.clamp(0., 1.)).round() as i32;
    let position = PhysicalPosition::new(
        screen.origin.0.saturating_add(offset(
            available.0 - inner.width,
            saved.map(|b| b.x).unwrap_or(0.5),
        )),
        screen.origin.1.saturating_add(offset(
            available.1 - inner.height,
            saved.map(|b| b.y).unwrap_or(0.5),
        )),
    );
    Placement {
        position,
        inner,
        minimum,
    }
}

fn reachable(screen: &Screen, pos: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> bool {
    let left = i64::from(pos.x) - i64::from(screen.origin.0);
    let top = i64::from(pos.y) - i64::from(screen.origin.1);
    size.width <= screen.work.0.saturating_add(2)
        && size.height <= screen.work.1.saturating_add(2)
        && left + i64::from(size.width) >= 96
        && left <= i64::from(screen.work.0) - 96
        && top >= -12
        && top <= i64::from(screen.work.1) - 40
}

pub struct Store(Mutex<Preferences>);

fn filename(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|p| p.join("window-v1.json"))
}

pub fn install(app: &AppHandle) -> Preferences {
    let prefs = filename(app)
        .and_then(|path| fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Preferences>(&bytes).ok())
        .unwrap_or_default();
    app.manage(Store(Mutex::new(prefs.clone())));
    prefs
}

pub fn save(app: &AppHandle) {
    let (Some(file), Some(store)) = (filename(app), app.try_state::<Store>()) else {
        return;
    };
    let Ok(prefs) = store.0.lock() else { return };
    let Ok(bytes) = serde_json::to_vec(&*prefs) else {
        return;
    };
    let Some(dir) = file.parent() else { return };
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let temp = file.with_extension(format!("tmp-{}", std::process::id()));
    let Ok(mut out) = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
    else {
        return;
    };
    let written = out.write_all(&bytes);
    drop(out);
    if written.is_err() || fs::rename(&temp, &file).is_err() {
        let _ = fs::remove_file(temp);
    }
}

#[cfg(windows)]
pub fn set_dark(app: &AppHandle, dark: bool) {
    let store = app.state::<Store>();
    let Ok(mut prefs) = store.0.lock() else {
        return;
    };
    if prefs.dark != dark {
        prefs.dark = dark;
        drop(prefs);
        save(app);
    }
}

pub fn remember(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(true) || window.is_fullscreen().unwrap_or(true) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let bounds = if maximized {
        None
    } else {
        let (Ok(Some(monitor)), Ok(pos), Ok(inner), Ok(outer)) = (
            window.current_monitor(),
            window.outer_position(),
            window.inner_size(),
            window.outer_size(),
        ) else {
            return;
        };
        if inner.width == 0 || inner.height == 0 {
            return;
        }
        let screen = Screen::from(&monitor);
        let ratio = |offset: i32, range: u32| {
            if range == 0 {
                0.5
            } else {
                (f64::from(offset) / f64::from(range)).clamp(0., 1.)
            }
        };
        Some(Bounds {
            monitor: screen.name,
            origin: screen.origin,
            width: f64::from(inner.width) / screen.scale,
            height: f64::from(inner.height) / screen.scale,
            x: ratio(
                pos.x.saturating_sub(screen.origin.0),
                screen.work.0.saturating_sub(outer.width),
            ),
            y: ratio(
                pos.y.saturating_sub(screen.origin.1),
                screen.work.1.saturating_sub(outer.height),
            ),
        })
    };
    let store = window.state::<Store>();
    let Ok(mut prefs) = store.0.lock() else {
        return;
    };
    prefs.maximized = maximized;
    if bounds.is_some() {
        prefs.bounds = bounds;
    }
}

fn fit(window: &WebviewWindow, prefs: &Preferences) -> tauri::Result<()> {
    let Some(primary) = window.primary_monitor()? else {
        return Ok(());
    };
    let primary = Screen::from(&primary);
    let screens: Vec<Screen> = window
        .available_monitors()?
        .iter()
        .map(Screen::from)
        .collect();
    let screen = screen_for(prefs.bounds.as_ref(), &screens, &primary);
    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    let chrome = |outer: u32, inner: u32| {
        (f64::from(outer.saturating_sub(inner)) * screen.scale
            / window.scale_factor().unwrap_or(1.).max(0.5))
        .round() as u32
    };
    let frame = (
        chrome(outer.width, inner.width),
        chrome(outer.height, inner.height),
    );
    let work = placement(screen, prefs.bounds.as_ref(), frame);
    window.set_position(work.position)?;
    window.set_min_size(Some(work.minimum))?;
    window.set_size(work.inner)?;
    if prefs.maximized {
        window.maximize()?;
    }
    Ok(())
}

pub fn restore(window: &WebviewWindow, prefs: &Preferences) {
    if fit(window, prefs).is_err() {
        let _ = window.center();
    }
}

// A display can disappear while the window is hidden in the tray. Restore to
// a live work area without moving an already visible, intentionally offset window.
pub fn recover(window: &WebviewWindow) {
    if window.is_fullscreen().unwrap_or(true) || window.is_maximized().unwrap_or(false) {
        return;
    }
    let (Ok(pos), Ok(size), Ok(monitors)) = (
        window.outer_position(),
        window.outer_size(),
        window.available_monitors(),
    ) else {
        return;
    };
    if monitors
        .iter()
        .any(|m| reachable(&Screen::from(m), pos, size))
    {
        // An already visible window can still be constrained by the pixel
        // minimum of an earlier screen with a much higher scale factor.
        if let (Ok(Some(monitor)), Ok(inner)) = (window.current_monitor(), window.inner_size()) {
            let frame = (
                size.width.saturating_sub(inner.width),
                size.height.saturating_sub(inner.height),
            );
            let minimum = placement(&Screen::from(&monitor), None, frame).minimum;
            let _ = window.set_min_size(Some(minimum));
        }
        return;
    }
    let prefs = window
        .state::<Store>()
        .0
        .lock()
        .ok()
        .map(|p| p.clone())
        .unwrap_or_default();
    restore(window, &prefs);
}

#[cfg(test)]
mod tests {
    use super::*;
    fn primary() -> Screen {
        Screen {
            name: Some("primary".into()),
            origin: (0, 40),
            work: (1920, 1040),
            scale: 1.,
        }
    }
    fn saved() -> Bounds {
        Bounds {
            monitor: Some("secondary".into()),
            origin: (-2560, 0),
            width: 880.,
            height: 600.,
            x: 0.5,
            y: 1.,
        }
    }
    #[test]
    fn retains_logical_size_and_bottom_alignment_on_negative_dpi_monitor() {
        let secondary = Screen {
            name: Some("secondary".into()),
            origin: (-2560, 0),
            work: (2560, 1440),
            scale: 1.5,
        };
        let screens = [primary(), secondary];
        let screen = screen_for(Some(&saved()), &screens, &screens[0]);
        let layout = placement(screen, Some(&saved()), (24, 60));
        assert_eq!(layout.inner, PhysicalSize::new(1320, 900));
        assert_eq!(layout.position, PhysicalPosition::new(-1952, 480));
    }
    #[test]
    fn missing_monitor_clamps_stale_coordinates_to_primary_work_area() {
        let bounds = Bounds {
            width: 10_000.,
            height: 10_000.,
            x: -1.,
            y: 4.,
            ..saved()
        };
        let screen = primary();
        let layout = placement(
            screen_for(Some(&bounds), &[], &screen),
            Some(&bounds),
            (16, 44),
        );
        assert_eq!(layout.position, PhysicalPosition::new(0, 40));
        assert_eq!(layout.inner, PhysicalSize::new(1904, 996));
    }
    #[test]
    fn minimum_never_pushes_titlebar_off_small_work_area() {
        let screen = Screen {
            work: (1280, 710),
            scale: 2.,
            ..primary()
        };
        let layout = placement(&screen, None, (28, 78));
        assert_eq!(layout.minimum, layout.inner);
        assert_eq!(layout.inner, PhysicalSize::new(1252, 632));
    }
    #[test]
    fn a_partially_offset_window_is_left_alone_only_if_its_titlebar_is_reachable() {
        let screen = primary();
        let size = PhysicalSize::new(900, 700);
        assert!(reachable(&screen, PhysicalPosition::new(-200, 40), size));
        assert!(!reachable(&screen, PhysicalPosition::new(-850, 40), size));
        assert!(!reachable(&screen, PhysicalPosition::new(40, -60), size));
        assert!(!reachable(&screen, PhysicalPosition::new(40, 1080), size));
        assert!(!reachable(&screen, PhysicalPosition::new(-1920, 0), size));
    }
    #[test]
    fn persists_appearance_and_restore_bounds_together() {
        let before = Preferences {
            dark: true,
            maximized: true,
            bounds: Some(saved()),
        };
        let after: Preferences =
            serde_json::from_slice(&serde_json::to_vec(&before).unwrap()).unwrap();
        assert!(after.dark && after.maximized);
        assert_eq!(after.bounds.unwrap().monitor, Some("secondary".into()));
    }
}
