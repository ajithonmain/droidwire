//! First launch only: brings over settings, bookmarks and the transfer list of the Electron versions (up to 1.4.1).
//! Copies and never changes the old folder, so going back to an old version keeps working.

use serde_json::Value;
use std::path::Path;

/// Where the Electron versions kept their files, next to this app's own folder.
const OLD: &str = "@droidwire/desktop";
const FILES: [&str; 4] = ["settings.json", "bookmarks.json", "transfer-history.json", "dismissedMessages.json"];

/// Returns whether anything was brought over. Trouble must not stop the app from starting: it then begins with defaults.
pub fn first_launch(data_dir: &Path) -> bool {
    let Some(support) = data_dir.parent() else { return false };
    let old = support.join(OLD);
    if data_dir.exists() || !old.is_dir() {
        return false;
    }
    // Prepared aside and renamed, so a crash half way starts over at the next launch
    let staging = data_dir.with_extension("importing");
    let _ = std::fs::remove_dir_all(&staging);
    let copy = || -> std::io::Result<usize> {
        std::fs::create_dir_all(&staging)?;
        let mut copied = 0;
        for name in FILES {
            // A missing or damaged file counts as not set
            let Ok(bytes) = std::fs::read(old.join(name)) else { continue };
            if serde_json::from_slice::<Value>(&bytes).is_ok() {
                std::fs::write(staging.join(name), bytes)?;
                copied += 1;
            }
        }
        std::fs::rename(&staging, data_dir)?;
        Ok(copied)
    };
    match copy() {
        Ok(copied) => copied > 0,
        Err(e) => {
            eprintln!("[import] the old settings could not be copied: {e}");
            let _ = std::fs::remove_dir_all(&staging);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn copies_once_skips_damage_and_leaves_the_old_folder_alone() {
        let root = std::env::temp_dir().join(format!("droidwire-import-{}", std::process::id()));
        let (old, new) = (root.join(OLD), root.join("com.droidwire.desktop"));
        fs::create_dir_all(&old).unwrap();
        assert!(!first_launch(&root.join("nobody/com.droidwire.desktop")), "no old app");

        fs::write(old.join("settings.json"), r#"{"downloadDir":"/tmp"}"#).unwrap();
        fs::write(old.join("bookmarks.json"), "[{half").unwrap();
        fs::write(old.join("transfer-history.json"), "[]").unwrap();
        fs::write(old.join("beta-signup.json"), r#"{"email":"x"}"#).unwrap();
        fs::create_dir_all(new.with_extension("importing")).unwrap();
        fs::write(new.with_extension("importing").join("dismissedMessages.json"), "half an earlier try").unwrap();

        assert!(first_launch(&new));
        let mut names: Vec<_> = fs::read_dir(&new).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["settings.json", "transfer-history.json"]);
        assert_eq!(crate::settings::Settings::read(&new).download_dir.unwrap(), Path::new("/tmp"));
        assert_eq!(fs::read_dir(&old).unwrap().count(), 4);
        assert!(!new.with_extension("importing").exists());

        fs::write(new.join("settings.json"), "{}").unwrap();
        assert!(!first_launch(&new), "only once");
        assert_eq!(fs::read_to_string(new.join("settings.json")).unwrap(), "{}");
        fs::remove_dir_all(root).unwrap();
    }
}
