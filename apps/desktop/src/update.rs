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

const HELPER: &[u8] = include_bytes!("../updater.mjs");
const VERIFIER: &[u8] = include_bytes!("../update.pub");

fn matches(path: &Path, bytes: &[u8]) -> bool {
    fs::symlink_metadata(path).is_ok_and(|info| info.is_file() && info.len() == bytes.len() as u64)
        && fs::read(path).is_ok_and(|file| file == bytes)
}

fn target() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    #[cfg(windows)]
    let target = exe.parent()?;
    #[cfg(not(windows))]
    let target = exe.ancestors().nth(3)?;
    Some(target.to_owned())
}

fn trusted_stage(dir: &Path, root: &Path) -> bool {
    let Some(name) = dir
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix(".zhaoxi-update-"))
    else {
        return false;
    };
    let Some(parent) = dir.parent().and_then(|p| p.canonicalize().ok()) else {
        return false;
    };
    name.len() == 6
        && name.bytes().all(|b| b.is_ascii_alphanumeric())
        && root.canonicalize().is_ok_and(|p| p == parent)
        && fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
        && matches(&dir.join("apply.mjs"), HELPER)
        && matches(&dir.join("update.pub"), VERIFIER)
        && ["package.zip", "update.json"].iter().all(|name| {
            fs::symlink_metadata(dir.join(name)).is_ok_and(|m| m.is_file() && m.len() > 0)
        })
}

fn ready(dir: &Path) -> bool {
    let Some(target) = target() else { return false };
    #[cfg(windows)]
    let root = Some(target.as_path());
    #[cfg(not(windows))]
    let root = target.parent();
    root.is_some_and(|p| trusted_stage(dir, p))
}

#[cfg(any(windows, test))]
fn same_runtime(source: &Path, copy: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    if !fs::symlink_metadata(copy)?.is_file() {
        return Ok(false);
    }
    let (mut a, mut b) = (fs::File::open(source)?, fs::File::open(copy)?);
    let mut remaining = a.metadata()?.len();
    if remaining == 0 || remaining != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut left, mut right) = ([0u8; 32768], [0u8; 32768]);
    while remaining > 0 {
        let count = remaining.min(left.len() as u64) as usize;
        a.read_exact(&mut left[..count])?;
        b.read_exact(&mut right[..count])?;
        if left[..count] != right[..count] {
            return Ok(false);
        }
        remaining -= count as u64;
    }
    Ok(true)
}

// A tray restart must not relaunch the old binary while the installer is
// waiting for it to release its files. Only the helper should restart it.
pub fn restart_prepared(app: &AppHandle) -> bool {
    let state = app.state::<Updates>();
    let Some((_, dir)) = state.ready.lock().unwrap().clone() else {
        return false;
    };
    if !ready(&dir) {
        state.ready.lock().unwrap().take();
        return false;
    }
    #[cfg(windows)]
    let runtime_ok = state
        .node
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|path| same_runtime(path, &dir.join("node.exe")).unwrap_or(false));
    #[cfg(not(windows))]
    let runtime_ok = true;
    if !runtime_ok {
        state.ready.lock().unwrap().take();
        return false;
    }
    state.restart.store(true, Ordering::Release);
    app.exit(0);
    true
}

#[tauri::command]
pub async fn desktop_update(app: AppHandle, action: String) -> Result<String, String> {
    let state = app.state::<Updates>();
    if action == "version" {
        return Ok(env!("CARGO_PKG_VERSION").into());
    }
    let prepared = state.ready.lock().unwrap().clone();
    if let Some((version, dir)) = prepared {
        if !ready(&dir) {
            state.ready.lock().unwrap().take();
            return Err("暂存的更新已变化，请重新检查。".into());
        }
        if action == "restart" && !restart_prepared(&app) {
            return Err("安装程序已变化，请重新下载更新。".into());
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
    if !matches(&root.join("updater.mjs"), HELPER) || !matches(&root.join("update.pub"), VERIFIER) {
        return Err("更新程序与当前应用不匹配，请检查已安装文件。".into());
    }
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
            if !ready(&dir) {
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
    let Some((status, dir)) = state.ready.lock().unwrap().take() else {
        return;
    };
    let Some(version) = status.strip_prefix("ready:") else {
        return;
    };
    let Some(target) = target() else { return };
    let Some(installed) = state.node.lock().unwrap().clone() else {
        return;
    };
    if !ready(&dir) {
        eprintln!("zhaoxi: discarded incomplete update");
        return;
    }
    #[cfg(windows)]
    let node = {
        let helper = dir.join("node.exe");
        if !same_runtime(&installed, &helper).unwrap_or(false) {
            eprintln!("zhaoxi: updater runtime mismatch");
            return;
        }
        helper
    };
    #[cfg(not(windows))]
    let node = installed;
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
        .arg(env!("CARGO_PKG_VERSION"))
        .arg(version)
        .current_dir(&dir)
        .stdout(Stdio::null());
    if let Ok(log) = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(dir.join("install.log"))
    {
        cmd.stderr(log);
    }
    if let Err(e) = cmd.spawn() {
        eprintln!("无法启动更新程序: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_staging_outside_the_installation_or_with_modified_helpers() {
        let root = env::temp_dir().join(format!("zhaoxi-stage-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let stage = root.join(".zhaoxi-update-abCD12");
        fs::create_dir(&stage).unwrap();
        for (file, content) in [
            ("apply.mjs", HELPER),
            ("update.pub", VERIFIER),
            ("package.zip", b"fake"),
            ("update.json", b"{}"),
        ] {
            fs::write(stage.join(file), content).unwrap();
        }
        assert!(trusted_stage(&stage, &root));
        assert!(!trusted_stage(&stage, &stage));
        #[cfg(unix)]
        {
            let alias = root.join(".zhaoxi-update-other1");
            std::os::unix::fs::symlink(&stage, &alias).unwrap();
            assert!(!trusted_stage(&alias, &root));
        }
        fs::write(stage.join("apply.mjs"), b"different").unwrap();
        assert!(!trusted_stage(&stage, &root));
        fs::write(stage.join("apply.mjs"), HELPER).unwrap();
        fs::write(stage.join("update.pub"), b"another").unwrap();
        assert!(!trusted_stage(&stage, &root));
        let (source, copy) = (stage.join("initial"), stage.join("runtime"));
        let mut bytes = vec![1; 65538];
        fs::write(&source, &bytes).unwrap();
        fs::write(&copy, &bytes).unwrap();
        assert!(same_runtime(&source, &copy).unwrap());
        bytes[65537] = 2;
        fs::write(&copy, &bytes).unwrap();
        assert!(!same_runtime(&source, &copy).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
