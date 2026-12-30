//! Update check: the only network request Droidwire makes on its own. It reads GitHub's public release list, sends no
//! identifiers, and never downloads or installs anything. The background check can be turned off in the Droidwire menu.

use semver::Version;
use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;

pub const REPO_URL: &str = "https://github.com/ajithonmain/droidwire";
// The list, not /releases/latest: that one leaves out prereleases, and the betas are published as prereleases
const API_URL: &str = "https://api.github.com/repos/ajithonmain/droidwire/releases?per_page=30";
const MAX_BYTES: usize = 1024 * 1024;
pub const CURRENT: &str = env!("CARGO_PKG_VERSION");

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub current_version: &'static str,
    pub latest_tag: String,
    pub has_update: bool,
}

#[derive(Default)]
pub struct Updates {
    latest_tag: Mutex<Option<String>>,
}

impl Updates {
    /// None: the list could not be read.
    pub async fn check(&self) -> Option<Check> {
        let latest_tag = newest_tag(&serde_json::from_slice(&fetch().await?).ok()?)?;
        *self.latest_tag.lock().unwrap() = Some(latest_tag.clone());
        Some(Check { current_version: CURRENT, has_update: is_newer(&latest_tag, CURRENT), latest_tag })
    }

    /// The release the last check found. Built from the tag, so it is always on Droidwire's own repository.
    pub fn page(&self) -> String {
        match &*self.latest_tag.lock().unwrap() {
            Some(tag) => format!("{REPO_URL}/releases/tag/{}", tag.replace('+', "%2B")),
            None => format!("{REPO_URL}/releases"),
        }
    }
}

/// macOS ships curl, which saves bundling an HTTP and TLS library for one request.
async fn fetch() -> Option<Vec<u8>> {
    if std::env::var_os("DROIDWIRE_OFFLINE").is_some_and(|v| v == "1") {
        return None;
    }
    let max = MAX_BYTES.to_string();
    let out = tokio::process::Command::new("/usr/bin/curl")
        .args(["-q", "--silent", "--fail", "--proto", "=https", "--max-time", "8", "--max-filesize", &max])
        .args(["--user-agent", "Droidwire", "--header", "Accept: application/vnd.github+json", API_URL])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    (out.status.success() && out.stdout.len() <= MAX_BYTES).then_some(out.stdout)
}

fn parse(tag: &str) -> Option<Version> {
    Version::parse(tag.trim().trim_start_matches(['v', 'V'])).ok()
}

/// Only a strictly higher version is an update; a tag that is not a version never is.
fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((parse(candidate), parse(current)), (Some(a), Some(b)) if a.cmp_precedence(&b).is_gt())
}

fn newest_tag(releases: &Value) -> Option<String> {
    let tags = releases.as_array()?.iter().filter(|r| r["draft"] != true).filter_map(|r| r["tag_name"].as_str());
    tags.filter_map(|t| Some((parse(t)?, t))).max_by(|a, b| a.0.cmp_precedence(&b.0)).map(|(_, t)| t.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_higher_version_is_an_update() {
        for (a, b) in [("v1.2.2", "1.2.1"), ("v1.10.0", "1.9.9"), ("1.3.0", "1.3.0-beta.2"), ("1.3.0-beta.10", "1.3.0-beta.9"), ("1.3.0-rc.1", "1.3.0-beta.9")] {
            assert!(is_newer(a, b) && !is_newer(b, a), "{a} {b}");
        }
        for (a, b) in [("v1.2.1", "1.2.1"), ("nightly", "1.2.1"), ("1.2.3", "dev"), ("1.2", "1.1.0")] {
            assert!(!is_newer(a, b), "{a} {b}");
        }
    }

    #[test]
    fn picks_the_newest_release_and_its_page() {
        let list = json!([
            { "tag_name": "v1.4.0", "draft": false, "prerelease": true }, { "tag_name": "v9.0.0", "draft": true },
            { "tag_name": "v1.10.0-beta.1", "draft": false }, { "tag_name": "nightly" }, { "name": "no tag" }, null,
        ]);
        assert_eq!(newest_tag(&list).as_deref(), Some("v1.10.0-beta.1"));
        assert_eq!(newest_tag(&json!({ "message": "rate limited" })), None);
        assert_eq!(newest_tag(&json!([])), None);
        let updates = Updates::default();
        assert_eq!(updates.page(), "https://github.com/ajithonmain/droidwire/releases");
        *updates.latest_tag.lock().unwrap() = Some("v1.5.0".into());
        assert_eq!(updates.page(), "https://github.com/ajithonmain/droidwire/releases/tag/v1.5.0");
    }

    #[test]
    fn the_apps_own_version_is_comparable() {
        assert!(parse(CURRENT).is_some());
    }
}
