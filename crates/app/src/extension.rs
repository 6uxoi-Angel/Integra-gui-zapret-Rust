// Bundle exactly the files the browser loads, even in a single-file build.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

macro_rules! resources {
    ($($name:literal),+ $(,)?) => {
        &[$(($name, include_bytes!(concat!("../../../browser-extension/", $name)) as &[u8])),+]
    };
}
const FILES: &[(&str, &[u8])] = resources![
    "manifest.json", "api.js", "background.js", "popup.html", "popup.js", "popup.css",
    "strings.js", "_locales/ru/messages.json", "_locales/en/messages.json",
    "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png", "icons/icon-128.png",
];

pub fn version() -> String {
    let manifest: serde_json::Value = serde_json::from_slice(FILES[0].1).expect("extension manifest");
    manifest["version"].as_str().expect("extension version").to_owned()
}

fn prepare(root: &Path) -> io::Result<PathBuf> {
    let dest = root.join(format!("browser-extension-{}", version()));
    if dest.try_exists()? {
        // Never overwrite or silently endorse a locally edited copy.
        if fs::symlink_metadata(&dest)?.is_symlink() || !dest.is_dir() {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        for &(name, bytes) in FILES {
            if fs::read(dest.join(name))?.as_slice() != bytes {
                return Err(io::Error::new(io::ErrorKind::AlreadyExists,
                    format!("{} · {}", dest.display(), name)));
            }
        }
        return Ok(dest);
    }
    fs::create_dir_all(root)?;
    let temp = root.join(format!(".extension-{}", integra_core::random_hex(8)));
    fs::create_dir(&temp)?;
    let result = (|| -> io::Result<()> {
        for &(name, bytes) in FILES {
            let path = temp.join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(path, bytes)?;
        }
        fs::rename(&temp, &dest)
    })();
    if result.is_err() { let _ = fs::remove_dir_all(&temp); }
    result?;
    Ok(dest)
}

pub fn open() -> Result<(), super::CommandError> {
    let folder = prepare(&integra_core::paths::state_dir())?;
    super::win::open_in_explorer(&folder).map_err(super::CommandError::raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bundle_matches_manifest_and_keeps_user_changes() {
        let root = std::env::temp_dir().join(format!("integra-ext-{}", integra_core::random_hex(8)));
        let dest = prepare(&root).unwrap();
        assert_eq!(prepare(&root).unwrap(), dest);
        let path = dest.join("popup.js");
        fs::write(&path, "custom").unwrap();
        assert!(prepare(&root).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "custom");
        fs::remove_dir_all(root).unwrap();
    }
}
