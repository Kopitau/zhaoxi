#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod layout;
mod update;
use std::{
    env,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

struct Service(Mutex<Option<Child>>);

fn runtime_command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // A GUI application has no console to inherit. Hide only the child console.
        cmd.creation_flags(0x08000000);
    }
    cmd.stdin(Stdio::null());
    cmd
}

fn service_paths(root: &Path, home: &Path) -> Vec<PathBuf> {
    let mut paths = vec![
        home.join(".local/bin"),
        home.join(".local/share/vite-plus/bin"),
    ];
    #[cfg(windows)]
    {
        paths.insert(0, root.join("runtime"));
        if let Some(roaming) = env::var_os("APPDATA") {
            paths.push(PathBuf::from(roaming).join("npm"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            paths.push(PathBuf::from(&local).join("Microsoft/WinGet/Links"));
            paths.push(PathBuf::from(local).join("Programs/nodejs"));
        }
        if let Some(program) = env::var_os("ProgramFiles") {
            paths.push(PathBuf::from(program).join("nodejs"));
        }
        paths.push(home.join("scoop/shims"));
    }
    #[cfg(not(windows))]
    {
        let _ = root;
        paths.push(PathBuf::from("/opt/homebrew/bin"));
        paths.push(PathBuf::from("/usr/local/bin"));
    }
    paths.extend(
        env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| p.is_absolute()),
    );
    paths
}

impl Service {
    fn stop(&self) {
        if let Some(mut child) = self.0.lock().unwrap().take() {
            drop(child.stdin.take());
            for _ in 0..30 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn launch(&self, app: &AppHandle) -> Result<Url, Box<dyn std::error::Error>> {
        self.stop();
        let root = app.path().resource_dir()?.join("service");
        let home = app.path().home_dir()?;
        let paths = service_paths(&root, &home);
        let search_path = env::join_paths(&paths)?;
        // The portable edition uses its verified sibling runtime, never a Node
        // executable from the working directory of a research project.
        #[cfg(windows)]
        let candidates = vec![root.join("runtime/node.exe")];
        #[cfg(not(windows))]
        let candidates = [
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]
        .iter()
        .chain(paths.iter())
        .map(|p| p.join("node"))
        .collect::<Vec<_>>();
        let node = candidates
            .into_iter()
            .find(|candidate| {
                if !candidate.is_file() {
                    return false;
                }
                let check = "require('node:sqlite'); if(!process.getBuiltinModule)process.exit(1)";
                runtime_command(candidate)
                    .args(["-e", check])
                    .env("PATH", &search_path)
                    .stderr(Stdio::null())
                    .stdout(Stdio::null())
                    .status()
                    .is_ok_and(|s| s.success())
            })
            .ok_or("No supported Node.js runtime")?;
        *app.state::<update::Updates>().node.lock().unwrap() = Some(node.clone());
        let mut child = runtime_command(&node)
            .arg(root.join("server.mjs"))
            .current_dir(&home)
            .env("PATH", search_path)
            .env("WAGENT_HOST", "127.0.0.1")
            .env("WAGENT_WEB_DIST", root.join("web"))
            .env("WAGENT_DESKTOP", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().ok_or("Server did not create stdout")?;
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Some(ready) = line.strip_prefix("[wagent-server] listening on ") {
                    let _ = tx.send(Some(ready.to_string()));
                } else if line == "[wagent-server] restoring library" {
                    let _ = tx.send(None);
                }
            }
        });
        *self.0.lock().unwrap() = Some(child);
        let mut timeout = Duration::from_secs(30);
        let url = loop {
            match rx.recv_timeout(timeout)? {
                Some(ready) => break Url::parse(&ready)?,
                // A verified restore can involve copying large, local media files.
                // Keep the normal startup deadline for ordinary launches.
                None => timeout = Duration::from_secs(180),
            }
        };
        if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
            return Err("Invalid local service address".into());
        }
        Ok(url)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.stop();
    }
}

fn reveal(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        layout::recover(&window);
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn external(url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        let _ = open::that_detached(url.as_str());
    }
}

#[cfg(windows)]
fn check_webview() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONINFORMATION, MB_YESNO,
    };
    if tauri::webview_version().is_ok_and(|version| !version.trim().is_empty()) {
        return true;
    }
    // Run before creating the service. Machines without WebView2 cannot render
    // the HTML fallback and must not be left with an invisible background task.
    let title: Vec<u16> = "zhaoxi · 需要 WebView2\0".encode_utf16().collect();
    let message: Vec<u16> = concat!(
        "未检测到 Microsoft Edge WebView2 运行时。请安装 Evergreen x64 后，重新打开 zhaoxi。\n\n",
        "是否打开微软官方下载页？\0"
    )
    .encode_utf16()
    .collect();
    // SAFETY: Both strings are NUL-terminated UTF-16 and outlive the synchronous dialog.
    let answer = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_ICONINFORMATION | MB_DEFBUTTON2,
        )
    };
    if answer == IDYES {
        let _ = open::that_detached(
            "https://developer.microsoft.com/microsoft-edge/webview2/#download-section",
        );
    }
    false
}

#[cfg(windows)]
#[tauri::command]
fn sync_frame(
    window: tauri::WebviewWindow,
    dark: bool,
    preference: Option<bool>,
) -> Result<(), String> {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR,
        DWMWA_USE_IMMERSIVE_DARK_MODE,
    };
    let (theme, color) = if dark {
        (tauri::Theme::Dark, tauri::window::Color(29, 30, 33, 255))
    } else {
        (
            tauri::Theme::Light,
            tauri::window::Color(254, 253, 249, 255),
        )
    };
    if let Some(value) = preference {
        layout::set_dark(window.app_handle(), value);
    }
    window.set_theme(Some(theme)).map_err(|e| e.to_string())?;
    window
        .set_background_color(Some(color))
        .map_err(|e| e.to_string())?;
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let rgb = u32::from_le_bytes([color.0, color.1, color.2, 0]);
    // Older systems can theme the title bar even without the Windows 11
    // caption and border attributes. Keep the native theme as the fallback.
    let mut supported = false;
    for (attr, value) in [
        (DWMWA_USE_IMMERSIVE_DARK_MODE, u32::from(dark)),
        (DWMWA_CAPTION_COLOR, rgb),
        (DWMWA_BORDER_COLOR, rgb),
    ] {
        // SAFETY: the window owns the handle; DWM reads a 4-byte value synchronously.
        let hr =
            unsafe { DwmSetWindowAttribute(hwnd.0, attr as u32, (&value as *const u32).cast(), 4) };
        if hr >= 0 {
            supported = true;
        } else if hr != 0x80070057u32 as i32 {
            eprintln!("zhaoxi: DWM attribute {attr} returned {hr:#x}");
        }
    }
    if !supported {
        eprintln!("zhaoxi: using the system window frame theme");
    }
    Ok(())
}

fn main() {
    #[cfg(windows)]
    if !check_webview() {
        return;
    }
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder =
        builder.invoke_handler(tauri::generate_handler![sync_frame, update::desktop_update]);
    #[cfg(not(windows))]
    let builder = builder.invoke_handler(tauri::generate_handler![update::desktop_update]);
    let app = builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| reveal(app)))
        .manage(update::Updates::default())
        .manage(Service(Mutex::new(None)))
        .setup(|app| {
            let prefs = layout::install(app.handle());
            let show = MenuItem::with_id(app, "show", "打开 zhaoxi", true, None::<&str>)?;
            let restart =
                MenuItem::with_id(app, "restart", "重新启动本地服务", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 zhaoxi", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &restart, &quit])?;
            let tray = TrayIconBuilder::new().tooltip("zhaoxi");
            #[cfg(target_os = "macos")]
            let tray = tray.icon_templated(tauri::image::Image::from_bytes(include_bytes!(
                "../icons/tray.png"
            ))?);
            #[cfg(not(target_os = "macos"))]
            let tray = tray
                .icon(tauri::image::Image::from_bytes(include_bytes!(
                    "../icons/icon.png"
                ))?)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        reveal(tray.app_handle());
                    }
                });
            tray.menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => reveal(app),
                    "restart" => {
                        layout::save(app);
                        if !update::restart_prepared(app) {
                            app.state::<Service>().stop();
                            app.restart()
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            let service = app.state::<Service>();
            let ready = service
                .launch(app.handle())
                .map_err(|err| {
                    eprintln!("zhaoxi service failed: {err}");
                    service.stop();
                })
                .ok();
            let page = ready
                .clone()
                .map(WebviewUrl::External)
                .unwrap_or_else(|| WebviewUrl::App("index.html".into()));
            #[cfg(windows)]
            if let Some(url) = &ready {
                app.add_capability(
                    tauri::ipc::CapabilityBuilder::new("windows-frame")
                        .window("main")
                        .remote(format!("{}/*", url.origin().ascii_serialization()))
                        .permission("allow-desktop-update")
                        .permission("allow-sync-frame"),
                )?;
            }
            // Never grant shell or filesystem access to the webview.
            #[cfg(target_os = "macos")]
            if let Some(url) = &ready {
                app.add_capability(
                    tauri::ipc::CapabilityBuilder::new("mac-titlebar")
                        .window("main")
                        .remote(format!("{}/*", url.origin().ascii_serialization()))
                        .permission("allow-desktop-update")
                        .permission("core:window:allow-start-dragging")
                        .permission("core:window:allow-internal-toggle-maximize"),
                )?;
            }
            let builder = WebviewWindowBuilder::new(app, "main", page).title("zhaoxi");
            #[cfg(target_os = "macos")]
            let builder = builder
                .hidden_title(true)
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .traffic_light_position(tauri::LogicalPosition::new(16.0, 24.0))
                .initialization_script(
                    "Object.defineProperty(window, '__WAGENT_MAC__', {value:true})",
                );
            #[cfg(windows)]
            let builder = builder
                .initialization_script(
                    "Object.defineProperty(window,'__WAGENT_WINDOWS__',{value:true})",
                )
                .theme(Some(if prefs.dark {
                    tauri::Theme::Dark
                } else {
                    tauri::Theme::Light
                }))
                .decorations(true)
                .zoom_hotkeys_enabled(true);
            let background = if prefs.dark {
                tauri::window::Color(29, 30, 33, 255)
            } else {
                tauri::window::Color(254, 253, 249, 255)
            };
            let window = builder
                .visible(false)
                .background_color(background)
                .inner_size(1110., 690.)
                .min_inner_size(680.0, 430.0)
                .center()
                .disable_drag_drop_handler()
                .on_navigation(move |url| {
                    if ready
                        .as_ref()
                        .is_some_and(|base| base.origin() == url.origin())
                        || (ready.is_none()
                            && (url.scheme() == "tauri"
                                || (cfg!(windows)
                                    && matches!(url.scheme(), "http" | "https")
                                    && url.host_str() == Some("tauri.localhost")
                                    && url.port().is_none())))
                        || url.as_str() == "about:blank"
                    {
                        return true;
                    }
                    external(url);
                    false
                })
                .on_new_window(|url, _| {
                    external(&url);
                    NewWindowResponse::Deny
                })
                .build()?;
            layout::restore(&window, &prefs);
            #[cfg(windows)]
            if let Err(error) = sync_frame(window.clone(), prefs.dark, None) {
                eprintln!("zhaoxi: initial frame theme unavailable: {error}");
            }
            window.show()?;
            layout::remember(&window);
            let handle = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    layout::remember(&handle);
                    layout::save(handle.app_handle());
                    let _ = handle.hide();
                }
                WindowEvent::Resized(_) | WindowEvent::Moved(_) => layout::remember(&handle),
                WindowEvent::ScaleFactorChanged { .. } => layout::recover(&handle),
                _ => {}
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("zhaoxi could not start");
    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => reveal(app),
        RunEvent::ExitRequested { .. } => layout::save(app),
        RunEvent::Exit => {
            app.state::<Service>().stop();
            update::on_exit(app);
        }
        _ => {}
    });
}
