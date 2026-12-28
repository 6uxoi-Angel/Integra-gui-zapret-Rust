//! Service-menu actions of the upstream `service.bat` (items 4–10)
//! reimplemented in Rust for the profile settings UI: Game Filter, IPSet
//! Filter, Auto-Update check, Replace active fakes, Update IPSet List /
//! Hosts File and Check for Updates.
//!
//! Everything is implemented as direct file/HTTP operations (no interactive
//! batch menu): the .bat versions read/write the same flag files, so the two
//! are interchangeable.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use sha2::Digest;

use crate::ZapretError;

pub const ACTIVE_DISCORD: &str = "ACTIVE_DISCORD_UDP.bin";
pub const ACTIVE_GAME: &str = "ACTIVE_GAME_UDP.bin";

/// Sentinel line that means "ipset filter: none" (any IP is filtered).
const IPSET_NONE_LINE: &str = "203.0.113.113/32";

const VERSION_URL: &str = concat!(
    "https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/",
    "main/.service/version.txt"
);
const IPSET_URL: &str = concat!(
    "https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/",
    "refs/heads/main/.service/ipset-service.txt"
);
const HOSTS_URL: &str = concat!(
    "https://raw.githubusercontent.com/Flowseal/zapret-discord-youtube/",
    "refs/heads/main/.service/hosts"
);
const RELEASE_PAGE: &str = "https://github.com/Flowseal/zapret-discord-youtube/releases/tag/";
const LATEST_RELEASE: &str = "https://github.com/Flowseal/zapret-discord-youtube/releases/latest";

const DEFAULT_PORT_RANGE: &str = "1024-65535";

/// Portal 4. Game Filter status.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct GameFilterStatus {
    pub enabled: bool,
    /// one of `disabled`, `tcp`, `udp`, `all`
    pub mode: String,
    pub tcp: String,
    pub udp: String,
}

/// A fake `*.bin` file inside `bin/` (not an ACTIVE_* copy).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct FakeInfo {
    pub name: String,
    /// `discord` / `game` if this file currently backs the active fake.
    pub active_for: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct UpdatesInfo {
    pub local_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct HostsInfo {
    pub up_to_date: bool,
    pub temp_file: PathBuf,
    pub first_line: String,
    pub last_line: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct ServiceStatus {
    pub game_filter: GameFilterStatus,
    /// `any` | `none` | `loaded`
    pub ipset: String,
    pub auto_update: bool,
    pub fakes: Vec<FakeInfo>,
    pub local_version: String,
}

// ── HTTP helper ────────────────────────────────────────────────────────

fn http_get(url: &str) -> Result<Vec<u8>, ZapretError> {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .build();
    let resp = agent
        .get(url)
        .call()
        .map_err(|e| ZapretError::Maintenance(format!("download failed: {e}")))?;
    let mut bytes = Vec::new();
    use std::io::Read;
    resp.into_reader()
        .take(4 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| ZapretError::Maintenance(format!("read failed: {e}")))?;
    Ok(bytes)
}

fn write_atomic(path: &Path, content: &[u8]) -> Result<(), ZapretError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    fs::write(&tmp, content)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

// ── Game Filter (item 4) ───────────────────────────────────────────────

pub fn game_filter_path(zapret: &Path) -> PathBuf {
    zapret.join("utils").join("game_filter.enabled")
}

fn default_game_filter() -> GameFilterStatus {
    GameFilterStatus {
        enabled: false,
        mode: "disabled".into(),
        tcp: DEFAULT_PORT_RANGE.into(),
        udp: DEFAULT_PORT_RANGE.into(),
    }
}

pub fn game_filter_status(zapret: &Path) -> GameFilterStatus {
    let path = game_filter_path(zapret);
    let Ok(text) = fs::read_to_string(&path) else {
        return default_game_filter();
    };
    let mut status = default_game_filter();
    let mut saw_mode = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("::") {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim();
        match key.as_str() {
            "mode" => {
                status.mode = value.to_ascii_lowercase();
                saw_mode = true;
            }
            "tcp" => status.tcp = value.to_string(),
            "udp" => status.udp = value.to_string(),
            // The batch menu also accepts a bare `all=` / `tcp=` / `udp=`
            // line without a mode= (upstream compatibility).
            "all" => {
                status.mode = "all".into();
                saw_mode = true;
            }
            _ => {}
        }
    }
    if !saw_mode {
        status.mode = "disabled".into();
    }
    status.enabled = status.mode != "disabled";
    status
}

/// Validate a port range string like `1024-65535,80,443-8443`.
fn valid_port_ranges(s: &str) -> bool {
    if s.trim().is_empty() {
        return false;
    }
    s.split(',').all(|item| {
        let item = item.trim();
        if item.is_empty() || item.len() > 11 {
            return false;
        }
        let ok = item
            .split('-')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()));
        if !ok {
            return false;
        }
        let nums: Vec<u64> = item
            .split('-')
            .filter_map(|part| part.parse::<u64>().ok())
            .collect();
        !nums.is_empty() && nums.iter().all(|&n| (1..=65535).contains(&n))
    })
}

pub fn set_game_filter(zapret: &Path, mode: &str, tcp: &str, udp: &str) -> Result<(), ZapretError> {
    let mode = mode.trim().to_ascii_lowercase();
    if !matches!(mode.as_str(), "disabled" | "tcp" | "udp" | "all") {
        return Err(ZapretError::Maintenance(format!(
            "invalid game filter mode: {mode}"
        )));
    }
    if !valid_port_ranges(tcp) || !valid_port_ranges(udp) {
        return Err(ZapretError::Maintenance("invalid port range".into()));
    }
    let content = format!("mode={mode}\ntcp={tcp}\nudp={udp}\n");
    write_atomic(&game_filter_path(zapret), content.as_bytes())
}

// ── IPSet Filter (item 5) ──────────────────────────────────────────────

pub fn ipset_list_path(zapret: &Path) -> PathBuf {
    zapret.join("lists").join("ipset-all.txt")
}

pub fn ipset_status(zapret: &Path) -> String {
    let path = ipset_list_path(zapret);
    let Ok(text) = fs::read_to_string(&path) else {
        return "any".into();
    };
    let non_empty = text.lines().filter(|l| !l.trim().is_empty()).count();
    if non_empty == 0 {
        "any".into()
    } else if text.lines().any(|l| l.trim() == IPSET_NONE_LINE) {
        "none".into()
    } else {
        "loaded".into()
    }
}

/// Cycle the IPSet mode exactly like `service.bat`:
/// loaded → none (backup the list), none → any (empty list),
/// any → loaded (restore the backup).
pub fn ipset_switch(zapret: &Path) -> Result<String, ZapretError> {
    let path = ipset_list_path(zapret);
    let backup = path.with_extension("txt.backup");
    match ipset_status(zapret).as_str() {
        "loaded" => {
            if !backup.exists() {
                fs::rename(&path, &backup)?;
            } else {
                fs::remove_file(&backup)?;
                fs::rename(&path, &backup)?;
            }
            write_atomic(&path, format!("{IPSET_NONE_LINE}\n").as_bytes())?;
            Ok("none".into())
        }
        "none" => {
            write_atomic(&path, b"")?;
            Ok("any".into())
        }
        _ => {
            if backup.exists() {
                fs::remove_file(&path)?;
                fs::rename(&backup, &path)?;
                Ok("loaded".into())
            } else {
                Err(ZapretError::Maintenance("svc.err_no_backup".into()))
            }
        }
    }
}

// ── Auto-Update check (item 6) ─────────────────────────────────────────

pub fn auto_update_flag(zapret: &Path) -> PathBuf {
    zapret.join("utils").join("check_updates.enabled")
}

pub fn auto_update_status(zapret: &Path) -> bool {
    auto_update_flag(zapret).is_file()
}

pub fn auto_update_switch(zapret: &Path) -> Result<bool, ZapretError> {
    let flag = auto_update_flag(zapret);
    if flag.exists() {
        fs::remove_file(&flag)?;
        Ok(false)
    } else {
        write_atomic(&flag, b"ENABLED\n")?;
        Ok(true)
    }
}

// ── Replace active fakes (item 7) ──────────────────────────────────────

fn sha256_hex(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let digest = sha2::Sha256::digest(&bytes);
    Some(
        digest
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
    )
}

pub fn list_fakes(zapret: &Path) -> Vec<FakeInfo> {
    let bin = zapret.join("bin");
    let Ok(entries) = fs::read_dir(&bin) else {
        return Vec::new();
    };
    let mut fakes: Vec<FakeInfo> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.extension().is_some_and(|x| x == "bin")
                && p.file_name()
                    .is_some_and(|name| !name.to_string_lossy().starts_with("ACTIVE_"))
        })
        .filter_map(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .map(|name| FakeInfo {
                    name,
                    active_for: None,
                })
        })
        .collect();
    fakes.sort_by(|a, b| a.name.cmp(&b.name));
    let discord = bin.join(ACTIVE_DISCORD);
    let game = bin.join(ACTIVE_GAME);
    let discord_hash = sha256_hex(&discord);
    let game_hash = sha256_hex(&game);
    for fake in &mut fakes {
        let hash = sha256_hex(&bin.join(&fake.name));
        if hash.is_some() && hash == discord_hash {
            fake.active_for = Some("discord".into());
        } else if hash.is_some() && hash == game_hash {
            fake.active_for = Some("game".into());
        }
    }
    fakes
}

pub fn replace_fake(zapret: &Path, kind: &str, source: &str) -> Result<(), ZapretError> {
    let target = match kind {
        "discord" => ACTIVE_DISCORD,
        "game" => ACTIVE_GAME,
        _ => {
            return Err(ZapretError::Maintenance(format!(
                "invalid fake kind: {kind}"
            )))
        }
    };
    if source.starts_with("ACTIVE_") {
        return Err(ZapretError::Maintenance("svc.err_active_source".into()));
    }
    let bin = zapret.join("bin");
    let src = bin.join(source);
    if !src.is_file() {
        return Err(ZapretError::Maintenance(format!(
            "fake file not found: {source}"
        )));
    }
    let dst = bin.join(target);
    fs::copy(&src, &dst)?;
    Ok(())
}

// ── Updates (items 8–10) ───────────────────────────────────────────────

pub fn local_version(zapret: &Path) -> String {
    let bat = zapret.join("service.bat");
    let Ok(text) = fs::read_to_string(&bat) else {
        return String::new();
    };
    for line in text.lines() {
        // `set "LOCAL_VERSION=1.10.4"` or `set LOCAL_VERSION=1.10.4`
        let line = line.trim();
        let Some(rest) = line.strip_prefix("set") else {
            continue;
        };
        let rest = rest.trim_start();
        let rest = rest.strip_prefix('"').unwrap_or(rest);
        if let Some(v) = rest.strip_prefix("LOCAL_VERSION=") {
            return v.trim_matches('"').trim().to_string();
        }
    }
    String::new()
}

pub fn update_ipset(zapret: &Path) -> Result<usize, ZapretError> {
    let bytes = http_get(IPSET_URL)?;
    let text = String::from_utf8_lossy(&bytes);
    let lines = text.lines().filter(|l| !l.trim().is_empty()).count();
    write_atomic(&ipset_list_path(zapret), &bytes)?;
    Ok(lines)
}

pub fn check_updates(zapret: &Path) -> Result<UpdatesInfo, ZapretError> {
    let local = local_version(zapret);
    let latest = String::from_utf8_lossy(&http_get(VERSION_URL)?)
        .trim()
        .to_string();
    let update_available = !latest.is_empty() && latest != local;
    let release_url = if update_available {
        format!("{RELEASE_PAGE}{latest}")
    } else {
        LATEST_RELEASE.into()
    };
    Ok(UpdatesInfo {
        local_version: local,
        latest_version: latest,
        update_available,
        release_url,
    })
}

pub fn check_hosts(_zapret: &Path) -> Result<HostsInfo, ZapretError> {
    let bytes = http_get(HOSTS_URL)?;
    let text = String::from_utf8_lossy(&bytes);
    let non_empty: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let (first, last) = match (non_empty.first(), non_empty.last()) {
        (Some(&f), Some(&l)) => (f.trim().to_string(), l.trim().to_string()),
        _ => {
            return Err(ZapretError::Maintenance(
                "downloaded hosts file is empty".into(),
            ))
        }
    };
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let hosts_path = Path::new(&system_root)
        .join("System32")
        .join("drivers")
        .join("etc")
        .join("hosts");
    let hosts_text = fs::read_to_string(&hosts_path).unwrap_or_default();
    let up_to_date = hosts_text.contains(&first) && hosts_text.contains(&last);
    let temp_file = std::env::temp_dir().join("zapret_hosts.txt");
    fs::write(&temp_file, bytes)?;
    Ok(HostsInfo {
        up_to_date,
        temp_file,
        first_line: first,
        last_line: last,
    })
}

// ── aggregate status ──────────────────────────────────────────────────

pub fn status(zapret: &Path) -> ServiceStatus {
    ServiceStatus {
        game_filter: game_filter_status(zapret),
        ipset: ipset_status(zapret),
        auto_update: auto_update_status(zapret),
        fakes: list_fakes(zapret),
        local_version: local_version(zapret),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use integra_core::lists::tempfile_lite::TempDir;

    fn setup() -> TempDir {
        let dir = TempDir::new("integra-svc");
        std::fs::create_dir_all(dir.path().join("utils")).unwrap();
        std::fs::create_dir_all(dir.path().join("lists")).unwrap();
        std::fs::create_dir_all(dir.path().join("bin")).unwrap();
        dir
    }

    #[test]
    fn game_filter_default_disabled() {
        let dir = setup();
        let s = game_filter_status(dir.path());
        assert!(!s.enabled);
        assert_eq!(s.mode, "disabled");
        assert_eq!(s.tcp, DEFAULT_PORT_RANGE);
    }

    #[test]
    fn game_filter_roundtrip() {
        let dir = setup();
        set_game_filter(dir.path(), "all", "1024-65535", "443,50000-50100").unwrap();
        let s = game_filter_status(dir.path());
        assert!(s.enabled);
        assert_eq!(s.mode, "all");
        assert_eq!(s.tcp, "1024-65535");
        assert_eq!(s.udp, "443,50000-50100");
        set_game_filter(dir.path(), "disabled", "1024-65535", "1024-65535").unwrap();
        assert!(!game_filter_status(dir.path()).enabled);
    }

    #[test]
    fn port_ranges_validation() {
        assert!(valid_port_ranges("1024-65535"));
        assert!(valid_port_ranges("80,443,8443"));
        assert!(valid_port_ranges("19294-19344,50000-50100"));
        assert!(!valid_port_ranges(""));
        assert!(!valid_port_ranges("0-80"));
        assert!(!valid_port_ranges("1-70000"));
        assert!(!valid_port_ranges("abc"));
    }

    #[test]
    fn ipset_cycle() {
        let dir = setup();
        let list = dir.path().join("lists").join("ipset-all.txt");
        std::fs::write(&list, "1.2.3.0/24\n").unwrap();
        assert_eq!(ipset_status(dir.path()), "loaded");
        assert_eq!(ipset_switch(dir.path()).unwrap(), "none");
        assert!(std::fs::read_to_string(&list)
            .unwrap()
            .contains(IPSET_NONE_LINE));
        assert_eq!(ipset_switch(dir.path()).unwrap(), "any");
        assert_eq!(
            std::fs::read_to_string(&list)
                .unwrap()
                .lines()
                .filter(|l| !l.trim().is_empty())
                .count(),
            0
        );
        assert_eq!(ipset_switch(dir.path()).unwrap(), "loaded");
        assert!(std::fs::read_to_string(&list)
            .unwrap()
            .contains("1.2.3.0/24"));
    }

    #[test]
    fn auto_update_toggle() {
        let dir = setup();
        assert!(!auto_update_status(dir.path()));
        assert!(auto_update_switch(dir.path()).unwrap());
        assert!(auto_update_status(dir.path()));
        assert!(!auto_update_switch(dir.path()).unwrap());
        assert!(!auto_update_status(dir.path()));
    }

    #[test]
    fn local_version_parsed() {
        let dir = setup();
        std::fs::write(
            dir.path().join("service.bat"),
            "@echo off\nset \"LOCAL_VERSION=1.10.4\"\n",
        )
        .unwrap();
        assert_eq!(local_version(dir.path()), "1.10.4");
    }

    #[test]
    fn fakes_list_and_replace() {
        let dir = setup();
        let bin = dir.path().join("bin");
        std::fs::write(bin.join("fake_discord.bin"), b"discord-payload").unwrap();
        std::fs::write(bin.join("fake_game.bin"), b"game-payload").unwrap();
        std::fs::write(bin.join(ACTIVE_DISCORD), b"discord-payload").unwrap();
        let fakes = list_fakes(dir.path());
        assert_eq!(fakes.len(), 2);
        let discord = fakes.iter().find(|f| f.name == "fake_discord.bin").unwrap();
        assert_eq!(discord.active_for.as_deref(), Some("discord"));
        replace_fake(dir.path(), "game", "fake_game.bin").unwrap();
        assert_eq!(
            std::fs::read(bin.join(ACTIVE_GAME)).unwrap(),
            b"game-payload"
        );
        assert!(replace_fake(dir.path(), "discord", ACTIVE_DISCORD).is_err());
    }
}
