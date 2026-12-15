use super::*;
use std::{
    fs,
    sync::atomic::{AtomicBool, Ordering},
};

#[derive(Default)]
pub struct Updates {
    pub node: Mutex<Option<PathBuf>>,
    ready: Mutex<Option<(String, PathBuf)>>,
    busy: AtomicBool,
    restart: AtomicBool,
}

#[tauri::command]
pub async fn desktop_update(app: AppHandle, action: String) -> Result<String, String> {
    let state = app.state::<Updates>();
    if action == "version" {
        return Ok(env!("CARGO_PKG_VERSION").into());
    }
    let prepared = state.ready.lock().unwrap().clone();
    if let Some((version, _)) = prepared {
        if action == "restart" {
            state.restart.store(true, Ordering::Release);
            app.exit(0);
        }
        return Ok(version);
    }
    if action == "status" {
        return Ok(if state.busy.load(Ordering::Acquire) {
            "busy"
        } else {
            "idle"
        }
        .into());
    }
    if !matches!(action.as_str(), "check" | "download") {
        return Err("请先检查更新".into());
    }
    let root = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("service");
    let node = state.node.lock().unwrap().clone().ok_or("本地服务未启动")?;
    if state.busy.swap(true, Ordering::AcqRel) {
        return Ok("busy".into());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        runtime_command(&node)
            .arg(root.join("updater.mjs"))
            .arg(action)
            .arg(env!("CARGO_PKG_VERSION"))
            .output()
    })
    .await;
    let parsed = (|| {
        let output = result
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            let msg = String::from_utf8_lossy(&output.stderr);
            let detail = msg
                .lines()
                .find(|line| !line.trim().is_empty() && !line.starts_with("(node:"))
                .unwrap_or("更新程序未提供错误详情，请检查程序文件是否完整。");
            return Err(format!("更新失败。{detail}"));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mut lines = text.lines();
        let status = lines
            .next()
            .ok_or("更新程序未返回结果，请检查安装目录中的 service/updater.mjs 是否为最新版本。")?
            .to_owned();
        if status.starts_with("ready:") {
            let dir = PathBuf::from(lines.next().ok_or("安装包未就绪")?);
            if !dir.join("apply.mjs").is_file() {
                return Err("安装包未就绪".into());
            }
            *state.ready.lock().unwrap() = Some((status.clone(), dir));
        }
        Ok(status)
    })();
    state.busy.store(false, Ordering::Release);
    parsed
}

pub fn on_exit(app: &AppHandle) {
    let state = app.state::<Updates>();
    let Some((_, dir)) = state.ready.lock().unwrap().take() else {
        return;
    };
    let Ok(exe) = env::current_exe() else { return };
    #[cfg(windows)]
    let (node, target) = (dir.join("node.exe"), exe.parent());
    #[cfg(not(windows))]
    let (node, target) = (
        state.node.lock().unwrap().clone().unwrap(),
        exe.ancestors().nth(3),
    );
    if let Some(target) = target {
        let mut cmd = runtime_command(&node);
        cmd.arg(dir.join("apply.mjs"))
            .arg("apply")
            .arg(std::process::id().to_string())
            .arg(target)
            .arg(if state.restart.load(Ordering::Acquire) {
                "yes"
            } else {
                "no"
            })
            .current_dir(&dir)
            .stdout(Stdio::null());
        if let Ok(log) = fs::File::create(dir.join("install.log")) {
            cmd.stderr(log);
        }
        if let Err(e) = cmd.spawn() {
            eprintln!("无法启动更新程序: {e}");
        }
    }
}
