//! Interactive, verified component installation. Downloading never launches a program.
use std::fs;
use std::path::{Path, PathBuf};

use integra_core::{fsutil::atomic_write, paths::state_dir, random_hex, ZapretProfile};
use integra_zapret::maintenance::{self as maint, ComponentKind};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::Emitter;

use crate::{AppState, CommandError, CmdResult};

static BUSY: Mutex<()> = Mutex::new(());

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

pub fn tg_dir() -> PathBuf { state_dir().join("components").join("tg-ws-proxy") }

pub fn tg_managed(dir: &Path) -> bool {
    dir == tg_dir() && dir.join(maint::TG_EXE).is_file()
}

pub fn tg_metadata(dir: &Path) -> CmdResult<Value> {
    let bytes = fs::read(dir.join(".integra-tg.json"))?;
    serde_json::from_slice(&bytes).map_err(|e| CommandError::raw(e.to_string()))
}

fn write_json(path: &Path, value: &Value) -> CmdResult<()> {
    let data = serde_json::to_vec_pretty(value).map_err(|e| CommandError::raw(e.to_string()))?;
    atomic_write(path, &data)?;
    Ok(())
}

pub fn tg_preferences(dir: &Path) -> CmdResult<Value> {
    let file = dir.join("TgWsProxy_data/config.json");
    if !file.try_exists()? { return Ok(json!({})); }
    let data: Value = serde_json::from_slice(&fs::read(file)?)
        .map_err(|e| CommandError::raw(format!("TG WS Proxy config.json: {e}")))?;
    if !data.is_object() { return Err(CommandError::raw("Invalid TG WS Proxy config.json")); }
    Ok(data)
}

pub fn tg_configure(dir: &Path, port: u16, secret: &str) -> CmdResult<()> {
    let mut prefs = tg_preferences(dir)?;
    prefs["host"] = json!("127.0.0.1");
    prefs["port"] = json!(port);
    prefs["secret"] = json!(secret);
    write_json(&dir.join("TgWsProxy_data/config.json"), &prefs)
}

fn install_telegram(state: &AppState, asset: &maint::Asset, file: &Path) -> CmdResult<PathBuf> {
    let dir = tg_dir();
    let mut guard = state.tgproxy.lock();
    if guard.is_running() || guard.setup_running {
        return Err(CommandError::key("maint.running_profile"));
    }
    fs::create_dir_all(&dir)?;
    let mut cfg = state.config.get().tgproxy;
    let prefs = tg_preferences(&dir)?;
    cfg.port = prefs["port"].as_u64().and_then(|n| u16::try_from(n).ok())
        .filter(|n| *n >= 1024).unwrap_or_else(|| if cfg.port >= 1024 { cfg.port } else { 1443 });
    cfg.secret = prefs["secret"].as_str().filter(|s| s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .map(str::to_owned).unwrap_or_else(|| random_hex(16));
    cfg.path = dir.to_string_lossy().into_owned();
    let exe = dir.join(maint::TG_EXE);
    let backup = dir.join(format!(".integra-tg-{}.backup", random_hex(8)));
    let previous = exe.try_exists()?;
    let meta = dir.join(".integra-tg.json");
    let previous_meta = fs::read(&meta).ok();
    let settings = dir.join("TgWsProxy_data/config.json");
    let previous_cfg = fs::read(&settings).ok();
    if previous { fs::rename(&exe, &backup)?; }
    let result = (|| -> CmdResult<()> {
        fs::rename(file, &exe)?;
        maint::check_hash(&exe, &asset.digest)?;
        tg_configure(&dir, cfg.port, &cfg.secret)?;
        write_json(&meta, &json!({"version": asset.version, "sha256": asset.digest}))?;
        state.config.update(|c| c.tgproxy = cfg)?;
        Ok(())
    })();
    if let Err(err) = result {
        if exe.exists() { let _ = fs::remove_file(&exe); }
        for (path, old) in [(meta, previous_meta), (settings, previous_cfg)] {
            if let Some(bytes) = old { let _ = atomic_write(&path, &bytes); }
            else { let _ = fs::remove_file(path); }
        }
        if previous { fs::rename(&backup, &exe)?; }
        return Err(err);
    }
    if previous { let _ = fs::remove_file(backup); }
    guard.push_log(format!("TG WS Proxy {} · SHA-256 OK", asset.version));
    Ok(dir)
}

fn install_zapret(state: &AppState, asset: &maint::Asset, zip: &Path, id: Option<&str>) -> CmdResult<PathBuf> {
    let mut profile = if let Some(id) = id {
        let p = state.profile(id)?;
        let manager = state.ensure_manager(id)?;
        if manager.status() != integra_zapret::Status::Stopped || manager.service_state(true).0
            || state.benchmark_claim.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(CommandError::key("maint.running_profile"));
        }
        p
    } else {
        // A fresh profile is independent even if a legacy 1.x folder is active.
        let dir = state_dir().join("components").join(format!("zapret-{}", asset.version));
        if state.config.get().profiles.iter().any(|p| p.path == dir) {
            return Err(CommandError::key("profile.duplicate_path"));
        }
        if dir.is_dir() && fs::read_dir(&dir)?.next().is_some() {
            return Err(CommandError::raw(format!("Folder already exists: {}", dir.display())));
        }
        fs::create_dir_all(&dir)?;
        ZapretProfile::new(format!("Zapret {}", asset.version), dir)
    };
    maint::install_release(zip, &profile.path, &asset.version)?;
    if integra_zapret::runtime_bat::check_strategy(&profile.path, &profile.selected_strategy).is_err() {
        profile.selected_strategy = maint::default_strategy(&profile.path)?;
    }
    let mut saved = false;
    state.config.update(|c| {
        if let Some(id) = id {
            if let Some(old) = c.profiles.iter_mut().find(|p| p.id == id && p.path == profile.path) {
                old.selected_strategy = profile.selected_strategy.clone();
                saved = true;
            }
        } else if !c.profiles.iter().any(|p| p.path == profile.path) {
            if c.active_profile.is_none() { c.active_profile = Some(profile.id.clone()); }
            c.profiles.push(profile.clone());
            saved = true;
        }
    })?;
    if !saved { return Err(CommandError::raw(format!("Profile changed: {}", profile.path.display()))); }
    Ok(profile.path)
}

pub fn run(app: tauri::AppHandle, state: AppState, component: &str, profile_id: Option<String>, version: Option<String>) -> CmdResult<Value> {
    let _lock = BUSY.try_lock().ok_or_else(|| CommandError::raw("Installation in progress"))?;
    let kind = match component {
        "zapret" => ComponentKind::Zapret,
        "telegram" if profile_id.is_none() => ComponentKind::Telegram,
        _ => return Err(CommandError::raw("Unknown component")),
    };
    if state.config.is_read_only() { return Err(CommandError::raw("Read-only configuration")); }
    let emit = |phase: &str, percent: u64| {
        let _ = app.emit("install-progress", json!({"component": component, "phase": phase, "percent": percent}));
    };
    emit("lookup", 0);
    let asset = maint::latest_asset(kind)?;
    if version.as_deref().is_some_and(|v| v != asset.version) {
        return Err(CommandError::raw("Release changed. Check for updates again."));
    }
    let base = state_dir().join("components");
    if kind == ComponentKind::Zapret && profile_id.is_none() {
        let target = base.join(format!("zapret-{}", asset.version));
        if state.config.get().profiles.iter().any(|p| p.path == target) {
            return Err(CommandError::key("profile.duplicate_path"));
        }
    }
    fs::create_dir_all(&base)?;
    let root = base.join(format!(".download-{}", random_hex(10)));
    fs::create_dir(&root)?;
    let temp = Temporary(root);
    let file = temp.0.join(&asset.name);
    let last = std::cell::Cell::new(0);
    maint::download_asset(&asset, &file, &|bytes, total| {
        let pct = (bytes * 100 / total.max(1)).min(100);
        if last.replace(pct) != pct {
            emit(if pct == 100 { "verify" } else { "download" }, pct);
        }
    })?;
    emit("configure", 100);
    let path = match kind {
        ComponentKind::Zapret => install_zapret(&state, &asset, &file, profile_id.as_deref())?,
        ComponentKind::Telegram => install_telegram(&state, &asset, &file)?,
    };
    state.log(integra_core::LogLevel::Success, "install", format!("{component} {} · SHA-256 OK", asset.version));
    Ok(json!({"version": asset.version, "path": path}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use integra_core::lists::tempfile_lite::TempDir;

    #[test]
    fn portable_preferences_preserve_other_fields_and_bind_locally() {
        let tmp = TempDir::new("integra-tg-prefs");
        let file = tmp.path().join("TgWsProxy_data/config.json");
        write_json(&file, &json!({"language":"ru", "port": 1234})).unwrap();
        tg_configure(tmp.path(), 1443, &"a".repeat(32)).unwrap();
        let data = tg_preferences(tmp.path()).unwrap();
        assert_eq!(data["host"], "127.0.0.1");
        assert_eq!(data["port"], 1443);
        assert_eq!(data["language"], "ru");
        assert_eq!(data["secret"].as_str().unwrap().len(), 32);
        fs::write(&file, b"{").unwrap();
        assert!(tg_configure(tmp.path(), 1443, &"b".repeat(32)).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"{");
    }
}
