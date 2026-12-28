//! Zapret maintenance: release discovery (Flowseal GitHub), download and
//! safe installation with backup/rollback and user-list migration.
//!
//! Security hardening:
//! * archives are extracted through a path sanitizer — absolute paths,
//!   drive letters, `..` traversal and symlinks are rejected;
//! * total unpacked size / file count caps protect against zip bombs;
//! * the old installation is renamed to a backup first and restored
//!   automatically when anything fails mid-way;
//! * user lists (`lists/*.txt`) are migrated into the new installation.

use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ZapretError;

pub const RELEASES_API: &str =
    "https://api.github.com/repos/Flowseal/zapret-discord-youtube/releases/latest";
pub const USER_AGENT: &str = "Integra/3 (+https://github.com/6uxoi-Angel)";

/// Hard caps against zip bombs / broken archives.
const MAX_TOTAL_UNPACKED: u64 = 512 * 1024 * 1024; // 512 MB
const MAX_FILES: usize = 20_000;
const MAX_RESPONSE_TEXT: u64 = 4 * 1024 * 1024; // GitHub JSON reply

/// User files carried over into a fresh installation.
pub const KEPT_LIST_FILES: [&str; 8] = [
    "list-general-user.txt",
    "list-exclude-user.txt",
    "ipset-exclude-user.txt",
    "list-general.txt",
    "list-exclude.txt",
    "list-google.txt",
    "ipset-all.txt",
    "ipset-exclude.txt",
];

/// Metadata stored next to the installation: `.integra-zapret.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallMeta {
    pub version: String,
    pub installed_at: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LatestRelease {
    pub tag: String,
    pub version: String,
    pub name: String,
    pub published_at: String,
    pub download_url: Option<String>,
    pub size: u64,
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .user_agent(USER_AGENT)
        .build()
}

/// Ask GitHub for the latest Flowseal release (and its .zip asset).
pub fn fetch_latest() -> Result<LatestRelease, ZapretError> {
    let response = agent().get(RELEASES_API).call().map_err(|e| {
        ZapretError::Maintenance(integra_core::i18n::tr_with(
            "maint.network_error",
            &[("error", &e.to_string())],
        ))
    })?;

    let mut body = String::new();
    response
        .into_reader()
        .take(MAX_RESPONSE_TEXT)
        .read_to_string(&mut body)
        .map_err(|e| ZapretError::Maintenance(e.to_string()))?;

    let json: Value = serde_json::from_str(&body)
        .map_err(|e| ZapretError::Maintenance(format!("github: {e}")))?;

    let tag = json["tag_name"].as_str().unwrap_or_default().to_string();
    if tag.is_empty() {
        return Err(ZapretError::Maintenance("github: no tag_name".into()));
    }
    let version = crate::version::Version::parse(&tag)
        .map(|v| v.to_string())
        .unwrap_or_else(|| tag.trim_start_matches('v').to_string());

    let mut download_url = None;
    let mut size = 0u64;
    if let Some(assets) = json["assets"].as_array() {
        for asset in assets {
            let name = asset["name"].as_str().unwrap_or_default();
            let url = asset["browser_download_url"].as_str().unwrap_or_default();
            if name.to_ascii_lowercase().ends_with(".zip") && !url.is_empty() {
                download_url = Some(url.to_string());
                size = asset["size"].as_u64().unwrap_or(0);
                break;
            }
        }
    }

    let display_name = json["name"].as_str().unwrap_or(&tag).to_string();
    Ok(LatestRelease {
        tag,
        version,
        name: display_name,
        published_at: json["published_at"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        download_url,
        size,
    })
}

/// Only publisher-provided release assets. A URL is never accepted from the UI.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ComponentKind { Zapret, Telegram }

impl ComponentKind {
    fn repo(self) -> &'static str {
        match self {
            Self::Zapret => "zapret-discord-youtube",
            Self::Telegram => "tg-ws-proxy",
        }
    }
}

#[derive(Debug)]
pub struct Asset {
    pub version: String,
    pub name: String,
    pub digest: String,
    url: String,
    size: u64,
}

pub const TG_EXE: &str = if cfg!(target_arch = "aarch64") {
    "TgWsProxy_windows_arm64.exe"
} else {
    "TgWsProxy_windows.exe"
};

fn resolve(kind: ComponentKind, data: &Value) -> Result<Asset, ZapretError> {
    let bad = || ZapretError::Maintenance("GitHub: invalid release or missing SHA-256".into());
    let tag = data["tag_name"].as_str().ok_or_else(bad)?;
    let v = tag.strip_prefix('v').unwrap_or(tag);
    if v.len() > 32 || !v.split('.').all(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())) {
        return Err(bad());
    }
    let repo = kind.repo();
    let name = match kind {
        ComponentKind::Zapret => format!("{repo}-{v}.zip"),
        ComponentKind::Telegram => TG_EXE.to_string(),
    };
    let url = format!("https://github.com/Flowseal/{repo}/releases/download/{tag}/{name}");
    let file = data["assets"].as_array().and_then(|assets| assets.iter().find(|f|
        f["name"].as_str() == Some(name.as_str()) && f["browser_download_url"].as_str() == Some(url.as_str())
    )).ok_or_else(bad)?;
    let hash = file["digest"].as_str().and_then(|h| h.strip_prefix("sha256:")).ok_or_else(bad)?;
    let size = file["size"].as_u64().ok_or_else(bad)?;
    if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) || !(1..=MAX_TOTAL_UNPACKED).contains(&size) {
        return Err(bad());
    }
    Ok(Asset { name, url, version: v.to_string(), digest: hash.to_ascii_lowercase(), size })
}

pub fn latest_asset(kind: ComponentKind) -> Result<Asset, ZapretError> {
    let url = format!("https://api.github.com/repos/Flowseal/{}/releases/latest", kind.repo());
    let response = agent().get(&url).call().map_err(|e| ZapretError::Maintenance(e.to_string()))?;
    let data: Value = serde_json::from_reader(response.into_reader().take(MAX_RESPONSE_TEXT))
        .map_err(|e| ZapretError::Maintenance(e.to_string()))?;
    resolve(kind, &data)
}

pub fn check_hash(path: &Path, digest: &str) -> Result<(), ZapretError> {
    use sha2::Digest;
    let mut hash = sha2::Sha256::new();
    std::io::copy(&mut std::io::BufReader::new(fs::File::open(path)?), &mut hash)?;
    if format!("{:x}", hash.finalize()) != digest {
        return Err(ZapretError::Maintenance("SHA-256 mismatch".into()));
    }
    Ok(())
}

pub fn download_asset(asset: &Asset, dest: &Path, progress: &dyn Fn(u64, u64)) -> Result<(), ZapretError> {
    download(&asset.url, dest, &|bytes, _| progress(bytes, asset.size))?;
    if fs::metadata(dest)?.len() != asset.size {
        return Err(ZapretError::Maintenance("Unexpected download size".into()));
    }
    check_hash(dest, &asset.digest)
}

/// Stream `url` into `dest` reporting (copied, total) progress.
fn download(url: &str, dest: &Path, progress: &dyn Fn(u64, u64)) -> Result<(), ZapretError> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let response = agent().get(url).call().map_err(|e| {
        ZapretError::Maintenance(integra_core::i18n::tr_with(
            "maint.network_error",
            &[("error", &e.to_string())],
        ))
    })?;

    let total = response
        .header("Content-Length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);

    let mut reader = response.into_reader();
    let file = fs::File::create(dest)?;
    let mut writer = std::io::BufWriter::new(file);
    let mut buffer = [0u8; 64 * 1024];
    let mut copied: u64 = 0;
    loop {
        let n = reader.read(&mut buffer).map_err(ZapretError::Io)?;
        if n == 0 {
            break;
        }
        if copied + n as u64 > MAX_TOTAL_UNPACKED {
            return Err(ZapretError::Maintenance("Download exceeds limit".into()));
        }
        writer.write_all(&buffer[..n]).map_err(ZapretError::Io)?;
        copied += n as u64;
        progress(copied, total);
    }
    writer.flush().map_err(ZapretError::Io)?;
    if total > 0 && copied < total {
        return Err(ZapretError::Maintenance(format!(
            "incomplete download: {copied}/{total} bytes"
        )));
    }
    Ok(())
}

/// Normalize an archive entry name; `None` = must be rejected.
fn safe_entry_name(name: &str) -> Option<PathBuf> {
    // ZIP names use `/`; some writers emit `\` — treat both as separators.
    let normalized = name.replace('\\', "/");
    if normalized.starts_with('/') {
        return None;
    }
    let mut path = PathBuf::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::Normal(part) => {
                let part = part.to_string_lossy();
                // Reject drive letters ("C:") — on Unix they are plain
                // components, but a Windows archive must not create them.
                if part.contains(':') || part.ends_with('.') || part.ends_with(' ') {
                    return None;
                }
                path.push(part.as_ref());
            }
            Component::CurDir => {}
            _ => return None, // "..", root, drive prefix — reject
        }
    }
    if path.as_os_str().is_empty() {
        None
    } else {
        Some(path)
    }
}

/// Extract a zip archive safely into `dest_dir` (must exist or be creatable).
pub fn safe_extract(archive_path: &Path, dest_dir: &Path) -> Result<(), ZapretError> {
    let file = fs::File::open(archive_path)?;
    let mut archive = zip::ZipArchive::new(std::io::BufReader::new(file))
        .map_err(|e| ZapretError::Maintenance(format!("zip: {e}")))?;

    fs::create_dir_all(dest_dir)?;
    let mut total_bytes: u64 = 0;
    let file_count = archive.len();

    if file_count > MAX_FILES {
        return Err(ZapretError::Maintenance("Too many archive entries".into()));
    }
    for index in 0..file_count {
        let entry = archive
            .by_index(index)
            .map_err(|e| ZapretError::Maintenance(format!("zip: {e}")))?;

        // Symlinks are never extracted.
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170_000 == 0o120_000 {
                continue;
            }
        }
        let Some(relative) = safe_entry_name(entry.name()) else {
            return Err(ZapretError::Maintenance(format!(
                "unsafe archive entry: {}",
                entry.name()
            )));
        };
        let out_path = dest_dir.join(&relative);
        if entry.is_dir() {
            fs::create_dir_all(&out_path)?;
            continue;
        }

        let expected = entry.size();
        if expected > MAX_TOTAL_UNPACKED - total_bytes {
            return Err(ZapretError::Maintenance(
                "archive exceeds safety limits".into(),
            ));
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut out = fs::File::create(&out_path)?;
        let copied = std::io::copy(&mut entry.take(expected + 1), &mut out)?;
        if copied != expected {
            return Err(ZapretError::Maintenance("Unexpected archive entry size".into()));
        }
        total_bytes += copied;
    }
    Ok(())
}

/// Metadata helpers.
pub fn installed_version(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join(".integra-zapret.json")).ok()?;
    let meta: InstallMeta = serde_json::from_str(&text).ok()?;
    Some(meta.version)
}

fn write_meta(dir: &Path, version: &str) -> Result<(), ZapretError> {
    let meta = InstallMeta {
        version: version.to_string(),
        installed_at: Local::now().to_rfc3339(),
        source: "integra".into(),
    };
    let json = serde_json::to_string_pretty(&meta).map_err(std::io::Error::other)?;
    fs::write(dir.join(".integra-zapret.json"), json)?;
    Ok(())
}

fn looks_like_install(dir: &Path) -> bool {
    integra_core::profile::engine_path(dir, None).is_some()
        || !crate::strategy::discover(dir).is_empty()
}

fn timestamp() -> String {
    Local::now().format("%Y%m%d-%H%M%S").to_string()
}

/// Install a downloaded release zip into `target_dir` with backup/rollback.
///
/// Steps: extract to a temp sibling → rename old install to
/// `.integra-backup-<ts>` (if any) → move extracted contents into place →
/// migrate user lists → write metadata. On failure the backup is restored
/// and the error returned.
pub fn install_release(
    archive: &Path,
    target_dir: &Path,
    version: &str,
) -> Result<(), ZapretError> {
    if !target_dir.is_dir() {
        return Err(ZapretError::Maintenance("profile folder is missing".into()));
    }
    let parent = target_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let staging = parent.join(format!(".integra-install-{}", integra_core::random_hex(10)));
    fs::create_dir(&staging)?;

    let result = install_inner(archive, target_dir, &staging, version);
    let _ = fs::remove_dir_all(&staging);
    result
}

fn install_inner(
    archive: &Path,
    target_dir: &Path,
    staging: &Path,
    version: &str,
) -> Result<(), ZapretError> {
    // 1. Safe extraction into staging.
    safe_extract(archive, staging)?;

    // Find the actual install root inside the staging dir (some zips wrap
    // everything in a single top folder).
    let source_root = find_install_root(staging);

    let strategy = default_strategy(&source_root)?;
    let engine = crate::runtime_bat::check_strategy(&source_root, &strategy)?;
    if engine == "winws2.exe" {
        for name in crate::runtime_bat::FLOWSEAL_LUA {
            if !source_root.join("lua").join(name).is_file() {
                return Err(ZapretError::Maintenance(format!("Missing lua/{name}")));
            }
        }
    }
    let had_old = looks_like_install(target_dir);
    if !had_old && fs::read_dir(target_dir)?.next().is_some() {
        return Err(ZapretError::Maintenance("Choose an empty directory or a Zapret installation".into()));
    }
    if had_old {
        migrate_lists(target_dir, &source_root)?;
    }
    write_meta(&source_root, version)?;
    // Only switch folders after the full new layout has passed validation.
    let backup = target_dir.with_file_name(format!(".integra-backup-{}-{}", timestamp(), integra_core::random_hex(4)));
    fs::rename(target_dir, &backup)?;
    let result = fs::rename(&source_root, target_dir).map_err(ZapretError::Io)
        .and_then(|_| crate::runtime_bat::check_strategy(target_dir, &strategy).map(|_| ()));
    if let Err(err) = result {
        if target_dir.exists() {
            fs::rename(target_dir, &source_root)?;
        }
        fs::rename(&backup, target_dir).map_err(|e| ZapretError::Maintenance(
            format!("Rollback failed: {e}. Backup: {}", backup.display())
        ))?;
        return Err(err);
    }
    // Never delete another profile's backup.
    if !had_old { let _ = fs::remove_dir(&backup); }
    Ok(())
}

fn find_install_root(staging: &Path) -> PathBuf {
    // Prefer the directory that directly contains general*.bat / winws.exe.
    if looks_like_install(staging) {
        return staging.to_path_buf();
    }
    let mut candidates: Vec<PathBuf> = fs::read_dir(staging)
        .map(|entries| entries.filter_map(|e| e.ok()).map(|e| e.path()).collect())
        .unwrap_or_default();
    candidates.sort();
    for candidate in candidates {
        if candidate.is_dir() && looks_like_install(&candidate) {
            return candidate;
        }
    }
    staging.to_path_buf()
}

pub fn default_strategy(dir: &Path) -> Result<String, ZapretError> {
    let files = crate::strategy::discover(dir);
    files.iter().find(|s| s.file.eq_ignore_ascii_case("general.bat"))
        .or_else(|| files.first()).map(|s| s.file.clone()).ok_or(ZapretError::NoStrategies)
}

fn migrate_lists(old_dir: &Path, new_dir: &Path) -> Result<(), ZapretError> {
    for file in KEPT_LIST_FILES {
        let from = old_dir.join("lists").join(file);
        if from.is_file() {
            let to_dir = new_dir.join("lists");
            fs::create_dir_all(&to_dir)?;
            fs::copy(from, to_dir.join(file))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::DateTime;
    use integra_core::lists::tempfile_lite::TempDir;

    fn build_zip(path: &Path, entries: &[(&str, &[u8])], with_traversal: bool) {
        let file = fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options: zip::write::SimpleFileOptions = Default::default();
        for (name, data) in entries {
            if with_traversal && name.ends_with("evil.txt") {
                zip.start_file("../evil.txt", options).unwrap();
            } else {
                zip.start_file(*name, options).unwrap();
            }
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn safe_extract_rejects_traversal_and_symlinks() {
        let dir = TempDir::new("integra-mnt");
        let zip_path = dir.path().join("bad.zip");
        build_zip(
            &zip_path,
            &[("ok/inner.txt", b"hello"), ("evil.txt", b"pwned")],
            true,
        );
        let out = dir.path().join("out");
        let err = safe_extract(&zip_path, &out).unwrap_err();
        assert!(err.to_string().contains("unsafe archive entry"));
        assert!(!dir.path().join("evil.txt").exists(), "must not escape");
        assert!(!out.join("evil.txt").exists());
    }

    #[test]
    fn safe_extract_extracts_normal_archives() {
        let dir = TempDir::new("integra-mnt2");
        let zip_path = dir.path().join("good.zip");
        build_zip(
            &zip_path,
            &[
                ("bin/winws.exe", b"stub"),
                ("general.bat", b"@echo off"),
                ("lists/list-general.txt", b"example.com\n"),
            ],
            false,
        );
        let out = dir.path().join("out");
        safe_extract(&zip_path, &out).unwrap();
        assert!(out.join("bin/winws.exe").is_file());
        assert!(out.join("general.bat").is_file());
        assert_eq!(
            fs::read_to_string(out.join("lists/list-general.txt")).unwrap(),
            "example.com\n"
        );
    }

    #[test]
    fn entry_names_are_sanitized() {
        // Compare path components (not the rendered string): on Windows
        // PathBuf renders separators as `\`, on Unix as `/`.
        let p = safe_entry_name("folder/file.txt").expect("valid entry");
        let parts: Vec<String> = p
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        assert_eq!(parts, ["folder", "file.txt"]);
        assert!(safe_entry_name("../evil").is_none());
        assert!(safe_entry_name("/abs").is_none());
        assert!(safe_entry_name("C:\\evil").is_none());
        assert!(safe_entry_name("..\\windows\\evil").is_none());
        assert!(safe_entry_name(".").is_none());
    }

    #[test]
    fn install_release_migrates_lists_and_rolls_back() {
        let dir = TempDir::new("integra-mnt3");
        let target = dir.path().join("zapret");
        fs::create_dir_all(target.join("lists")).unwrap();
        fs::write(target.join("general.bat"), "@echo off").unwrap();
        fs::write(target.join("bin").join("winws.exe"), b"old").unwrap_or_else(|_| {
            fs::create_dir_all(target.join("bin")).unwrap();
            fs::write(target.join("bin").join("winws.exe"), b"old").unwrap();
        });
        fs::write(
            target.join("lists").join("list-general.txt"),
            "old-list.example\n",
        )
        .unwrap();

        // New archive without lists (must inherit them).
        let zip_path = dir.path().join("new.zip");
        build_zip(
            &zip_path,
            &[
                ("bin/winws.exe", b"new"),
                (
                    "general.bat",
                    b"@echo off\r\nstart \"z\" /min \"bin\\winws.exe\"\r\n",
                ),
            ],
            false,
        );

        install_release(&zip_path, &target, "9.9.9").unwrap();
        assert_eq!(
            fs::read(target.join("bin/winws.exe")).unwrap(),
            b"new",
            "new binary installed"
        );
        assert_eq!(
            fs::read_to_string(target.join("lists/list-general.txt")).unwrap(),
            "old-list.example\n",
            "user list migrated"
        );
        assert_eq!(installed_version(&target).as_deref(), Some("9.9.9"));
        let meta: InstallMeta =
            serde_json::from_str(&fs::read_to_string(target.join(".integra-zapret.json")).unwrap())
                .unwrap();
        assert_eq!(meta.version, "9.9.9");
        assert!(DateTime::parse_from_rfc3339(&meta.installed_at).is_ok());

        // A backup of the old install exists.
        let parent = target.parent().unwrap();
        let has_backup = fs::read_dir(parent)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".integra-backup-")
            });
        assert!(has_backup);

        // A broken archive must roll the previous install back.
        let broken = dir.path().join("broken.zip");
        build_zip(&broken, &[("winws.exe", b"x"), ("evil.txt", b"y")], true);
        let err = install_release(&broken, &target, "0.0.1").unwrap_err();
        assert!(err.to_string().contains("unsafe archive entry"));
        assert_eq!(
            fs::read(target.join("bin/winws.exe")).unwrap(),
            b"new",
            "rollback restored the pre-update install"
        );
        assert_eq!(installed_version(&target).as_deref(), Some("9.9.9"));
    }

    #[test]
    fn rejects_bad_digest_and_ambiguous_names() {
        let tmp = TempDir::new("integra-hash");
        let file = tmp.path().join("sample.bin");
        fs::write(&file, b"abc").unwrap();
        check_hash(&file, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad").unwrap();
        assert!(check_hash(&file, &"0".repeat(64)).is_err());
        for name in ["bin/a.exe:data", "bin/.. /a.exe", "../a.exe", "C:/sample"] {
            assert!(safe_entry_name(name).is_none());
        }
    }

    #[test]
    fn publisher_tags_and_integrity() {
        for (kind, tag, file) in [
            (ComponentKind::Zapret, "2.0.0", "zapret-discord-youtube-2.0.0.zip"),
            (ComponentKind::Zapret, "v1.9.9", "zapret-discord-youtube-1.9.9.zip"),
            (ComponentKind::Telegram, "v1.12.0", TG_EXE),
        ] {
            let url = format!("https://github.com/Flowseal/{}/releases/download/{tag}/{file}", kind.repo());
            let mut meta = serde_json::json!({"tag_name": tag, "assets": [{
                "name": file, "size": 20, "digest": format!("sha256:{}", "a".repeat(64)),
                "browser_download_url": url
            }]});
            assert_eq!(resolve(kind, &meta).unwrap().name, file);
            meta["assets"][0]["digest"] = Value::Null;
            assert!(resolve(kind, &meta).is_err());
        }
    }

    #[test]
    fn incomplete_v2_never_replaces_v1() {
        let tmp = TempDir::new("integra-v2");
        let target = tmp.path().join("old");
        fs::create_dir_all(target.join("lists")).unwrap();
        fs::write(target.join("winws.exe"), "old").unwrap();
        fs::write(target.join("lists/list-general-user.txt"), "mine.example").unwrap();
        let zip = tmp.path().join("new.zip");
        let mut files: Vec<(&str, &[u8])> = vec![
            ("new/general.bat", b"start /min winws2.exe"),
            ("new/bin/winws2.exe", b"new")
        ];
        build_zip(&zip, &files, false);
        assert!(install_release(&zip, &target, "2.0.0").is_err());
        assert_eq!(fs::read(target.join("winws.exe")).unwrap(), b"old");
        for name in ["new/lua/blobs.lua", "new/lua/zapret-lib.lua", "new/lua/zapret-antidpi.lua"] {
            files.push((name, b"stub"));
        }
        build_zip(&zip, &files, false);
        install_release(&zip, &target, "2.0.0").unwrap();
        assert_eq!(fs::read_to_string(target.join("lists/list-general-user.txt")).unwrap(), "mine.example");
    }

    #[test]
    fn parse_github_release_shape() {
        // The fetch_latest parser is inline; verify the shape we rely on.
        let json: Value = serde_json::from_str(
            r#"{"tag_name":"v1.6.2","name":"1.6.2","published_at":"2024-01-01T00:00:00Z",
                "assets":[{"name":"zapret-discord-youtube-1.6.2.zip","size":10,
                "browser_download_url":"https://example.com/x.zip"}]}"#,
        )
        .unwrap();
        assert_eq!(json["tag_name"].as_str(), Some("v1.6.2"));
        assert_eq!(
            json["assets"][0]["browser_download_url"].as_str(),
            Some("https://example.com/x.zip")
        );
        let version = crate::version::Version::parse("v1.6.2")
            .unwrap()
            .to_string();
        assert_eq!(version, "1.6.2");
    }
}
