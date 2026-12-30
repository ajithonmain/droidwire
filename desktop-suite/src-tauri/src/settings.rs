//! settings.json: the download folder, the update check and the transfer check.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_dir: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_for_updates_on_launch: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verify_transfers: Option<bool>,
    /// Set while new photos are copied by themselves: when that was switched on, in milliseconds. Older ones are left alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_import_since: Option<i64>,
}

impl Settings {
    /// A damaged file, or a value of the wrong type, counts as not set.
    pub fn read(data_dir: &Path) -> Self {
        let raw: Value = std::fs::read(data_dir.join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Settings {
            download_dir: raw["downloadDir"].as_str().filter(|d| !d.is_empty()).map(PathBuf::from),
            check_for_updates_on_launch: raw["checkForUpdatesOnLaunch"].as_bool(),
            verify_transfers: raw["verifyTransfers"].as_bool(),
            auto_import_since: raw["autoImportSince"].as_i64(),
        }
    }

    pub fn checks_for_updates(&self) -> bool {
        self.check_for_updates_on_launch != Some(false)
    }

    pub fn verifies_transfers(&self) -> bool {
        self.verify_transfers != Some(false)
    }
}

pub fn update(data_dir: &Path, change: impl FnOnce(&mut Settings)) -> Result<(), String> {
    let mut settings = Settings::read(data_dir);
    change(&mut settings);
    write_atomic(&data_dir.join("settings.json"), &serde_json::to_string(&settings).map_err(|e| e.to_string())?)
}

/// Through a temporary file, so a crash cannot leave half a document.
pub fn write_atomic(file: &Path, text: &str) -> Result<(), String> {
    let tmp = file.with_extension("tmp");
    let dir = file.parent().ok_or("No folder")?;
    std::fs::create_dir_all(dir).and_then(|_| std::fs::write(&tmp, text)).and_then(|_| std::fs::rename(&tmp, file)).map_err(|e| e.to_string())
}

/// The chosen folder while it exists, otherwise ~/Downloads/Droidwire (created if needed).
pub fn downloads_dir(data_dir: &Path) -> Result<PathBuf, String> {
    if let Some(dir) = Settings::read(data_dir).download_dir.filter(|d| d.is_absolute() && d.is_dir()) {
        return Ok(dir);
    }
    let home = std::env::var_os("HOME").ok_or("No home folder")?;
    let dir = Path::new(&home).join("Downloads/Droidwire");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_other_settings_and_survives_damage() {
        let dir = std::env::temp_dir().join(format!("droidwire-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(Settings::read(&dir).checks_for_updates() && Settings::read(&dir).verifies_transfers());
        assert!(!Settings { verify_transfers: Some(false), ..Default::default() }.verifies_transfers());
        update(&dir, |s| s.download_dir = Some(dir.clone())).unwrap();
        update(&dir, |s| s.check_for_updates_on_launch = Some(false)).unwrap();
        let read = Settings::read(&dir);
        assert_eq!(read, Settings { download_dir: Some(dir.clone()), check_for_updates_on_launch: Some(false), verify_transfers: None, auto_import_since: None });
        assert!(!read.checks_for_updates());
        assert_eq!(downloads_dir(&dir).unwrap(), dir);

        std::fs::write(dir.join("settings.json"), r#"{"downloadDir":7,"checkForUpdatesOnLaunch":"no"}"#).unwrap();
        assert_eq!(Settings::read(&dir), Settings::default());
        std::fs::write(dir.join("settings.json"), "{half").unwrap();
        assert_eq!(Settings::read(&dir), Settings::default());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
