//! Zapret installation profile: one entry per managed zapret folder.
//!
//! Integra 3 supports several independent installations at once — each with
//! its own strategies, lists, running process and status.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::random_hex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ZapretProfile {
    /// Stable identifier (8 hex chars).
    pub id: String,
    /// User-visible name, e.g. "Main" or "Discord mod".
    pub name: String,
    /// Filesystem path of the zapret installation.
    pub path: PathBuf,
    /// Last selected strategy file name (`general*.bat`).
    #[serde(default = "default_strategy")]
    pub selected_strategy: String,
    /// Start this profile's strategy automatically with the app.
    #[serde(default)]
    pub autostart: bool,
    /// Profile participates in status polling / UI.
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Remembered service state hint (the real check is done via `sc query`).
    #[serde(default)]
    pub service_expected: bool,
    /// Use the shared (cross-profile) lists folder instead of this profile's
    /// own `<zapret>/lists` directory.
    #[serde(default)]
    pub use_shared_lists: bool,
    /// Experimental system-wide pause. Never enable implicitly.
    #[serde(default)]
    pub mask_strategy_switch: bool,
}

fn default_strategy() -> String {
    "general.bat".to_string()
}
fn yes() -> bool {
    true
}

/// Both Flowseal generations use either bin/ or a flat portable layout.
/// When the BAT specifies a generation, never silently substitute the other.
pub const ENGINES: [&str; 2] = ["winws2.exe", "winws.exe"];

pub fn engine_path(root: &Path, required: Option<&str>) -> Option<PathBuf> {
    ENGINES.into_iter()
        .filter(|name| required.is_none_or(|req| req.eq_ignore_ascii_case(name)))
        .flat_map(|name| [root.join("bin").join(name), root.join(name)])
        .find(|path| path.is_file())
}

impl ZapretProfile {
    pub fn new(name: impl Into<String>, path: impl Into<PathBuf>) -> Self {
        Self {
            id: random_hex(4),
            name: name.into(),
            path: path.into(),
            selected_strategy: default_strategy(),
            autostart: false,
            enabled: true,
            service_expected: false,
            use_shared_lists: false,
            mask_strategy_switch: false,
        }
    }

    /// Cheap structural validation: does the folder look like a zapret install?
    pub fn inspect(&self) -> ProfileHealth {
        let path = Path::new(&self.path);
        if self.path.as_os_str().is_empty() {
            return ProfileHealth::MissingPath;
        }
        if !path.is_dir() {
            return ProfileHealth::MissingFolder;
        }
        let has_bat = crate::lists::has_strategies(path);
        let has_winws = engine_path(path, None).is_some();
        let has_lists = path.join("lists").is_dir();
        match (has_bat, has_winws) {
            (true, true) => ProfileHealth::Ready { lists: has_lists },
            (false, true) => ProfileHealth::NoStrategies,
            (true, false) => ProfileHealth::NoWinws,
            (false, false) => ProfileHealth::NotAZapretFolder,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", content = "detail")]
pub enum ProfileHealth {
    Ready { lists: bool },
    MissingPath,
    MissingFolder,
    NoStrategies,
    NoWinws,
    NotAZapretFolder,
}

impl ProfileHealth {
    pub fn ok(&self) -> bool {
        matches!(self, ProfileHealth::Ready { .. })
    }

    pub fn i18n_key(&self) -> &'static str {
        match self {
            ProfileHealth::Ready { .. } => "profile.health_ready",
            ProfileHealth::MissingPath => "profile.health_missing_path",
            ProfileHealth::MissingFolder => "profile.health_missing_folder",
            ProfileHealth::NoStrategies => "profile.health_no_strategies",
            ProfileHealth::NoWinws => "profile.health_no_winws",
            ProfileHealth::NotAZapretFolder => "profile.health_not_zapret",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn inspect_detects_layout() {
        let tmp = std::env::temp_dir().join(format!("integra-profile-{}", random_hex(4)));
        fs::create_dir_all(tmp.join("lists")).unwrap();
        fs::write(tmp.join("general.bat"), "@echo off\r\n").unwrap();

        let mut profile = ZapretProfile::new("test", tmp.clone());
        assert_eq!(profile.inspect(), ProfileHealth::NoWinws);

        fs::write(tmp.join("winws.exe"), b"stub").unwrap();
        assert_eq!(profile.inspect(), ProfileHealth::Ready { lists: true });

        profile.path = tmp.join("nonexistent");
        assert_eq!(profile.inspect(), ProfileHealth::MissingFolder);

        fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn shared_lists_flag_defaults_and_serializes() {
        let mut a = ZapretProfile::new("a", "/tmp/a");
        assert!(!a.use_shared_lists, "individual lists by default");
        a.use_shared_lists = true;
        let json = serde_json::to_string(&a).unwrap();
        assert!(json.contains("use_shared_lists\":true"));
        let back: ZapretProfile = serde_json::from_str(&json).unwrap();
        assert!(back.use_shared_lists);
        // Old configs without the field still parse.
        let old =
            serde_json::from_str::<ZapretProfile>(r#"{"id":"ab12cd34","name":"n","path":"/tmp"}"#)
                .unwrap();
        assert!(!old.use_shared_lists);
    }

    #[test]
    fn both_engines_and_mixed_installations() {
        let tmp = crate::lists::tempfile_lite::TempDir::new("integra-dual");
        let p = tmp.path();
        fs::create_dir_all(p.join("bin")).unwrap();
        fs::write(p.join("general.bat"), "start winws2.exe").unwrap();
        fs::write(p.join("bin/winws2.exe"), "stub").unwrap();
        assert!(ZapretProfile::new("new", p).inspect().ok());
        assert!(engine_path(p, Some("winws.exe")).is_none());
        fs::write(p.join("winws.exe"), "stub").unwrap();
        assert_eq!(engine_path(p, Some("winws.exe")), Some(p.join("winws.exe")));
        assert_eq!(engine_path(p, Some("WINWS2.EXE")), Some(p.join("bin/winws2.exe")));
    }

    #[test]
    fn ids_are_unique() {
        let a = ZapretProfile::new("a", "/tmp/a");
        let b = ZapretProfile::new("b", "/tmp/b");
        assert_ne!(a.id, b.id);
    }
}
