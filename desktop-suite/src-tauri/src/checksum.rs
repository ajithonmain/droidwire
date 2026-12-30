//! Checksums: SHA-256 of a Mac file, and what a job's recorded checks add up to for the screens.
//! A matching size never counts as checked. Digests stay in the database; they are never sent to the screens.

use crate::queue::{file_id, FileId};
use crate::store::{Check, Outcome, Phase, Record, State};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Debug, PartialEq)]
pub enum Unhashed {
    /// The file changed, vanished or became something else while it was read.
    Changed,
    Unreadable,
}

/// Dropping the future that waits for the hash stops the reading too.
struct StopOnDrop(Arc<AtomicBool>);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// The digest, and the identity of exactly the file that was read. Never follows a link in the last part of the path.
pub async fn hash_file(path: &Path) -> Result<(String, FileId), Unhashed> {
    let stop = StopOnDrop(Arc::default());
    let (path, stopped) = (path.to_path_buf(), stop.0.clone());
    tauri::async_runtime::spawn_blocking(move || hash_now(&path, &stopped)).await.unwrap_or(Err(Unhashed::Unreadable))
}

fn hash_now(path: &Path, stopped: &AtomicBool) -> Result<(String, FileId), Unhashed> {
    let before = file_id(path).ok_or(Unhashed::Changed)?;
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| Unhashed::Unreadable)?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(Unhashed::Unreadable);
    }
    let mut hash = Sha256::new();
    let mut chunk = vec![0; 1024 * 1024];
    loop {
        if stopped.load(Ordering::Relaxed) {
            return Err(Unhashed::Unreadable);
        }
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => hash.update(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => return Err(Unhashed::Unreadable),
        }
    }
    if file_id(path) != Some(before) {
        return Err(Unhashed::Changed);
    }
    Ok((hash.finalize().iter().map(|b| format!("{b:02x}")).collect(), before))
}

/// What `sha256sum < file` prints: one line, the digest and a dash. Anything else is refused, never guessed at.
pub fn parse_digest(output: &str) -> Option<String> {
    let digest = output.trim_end().strip_suffix('-')?.trim_end();
    (digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit())).then(|| digest.to_lowercase())
}

/// `JobChecksumSummary` in ../src/shared/types.ts.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    policy: String,
    pub outcome: &'static str,
    pub phase: &'static str,
    pub needs_recheck: bool,
    retained_original: bool,
}

/// `checks`: those of the job's current attempt, or None when they could not be read. `kept`: a re-check can finish it.
pub fn summarise(job: &Record, checks: Option<&[Check]>, kept: bool) -> Option<Summary> {
    if !job.is_checked() || job.state == State::Queued {
        return None;
    }
    let (outcome, phase) = checks.map_or(("failed", Phase::Published), |c| judge(job, c));
    Some(Summary {
        policy: job.policy.clone(),
        outcome,
        phase: phase.as_str(),
        needs_recheck: kept,
        retained_original: job.backup_path.is_some(),
    })
}

fn judge(job: &Record, checks: &[Check]) -> (&'static str, Phase) {
    let of = |p: Phase| checks.iter().find(|c| c.phase == p);
    let (staged, published) = (of(Phase::Staging), of(Phase::Published));
    // The later phase first, so that it is the one named when both have the same problem
    let any = |o: Outcome| [published, staged].into_iter().flatten().find(|c| c.outcome == o);
    if let Some(c) = any(Outcome::Mismatch) {
        return ("mismatch", c.phase);
    }
    if let Some(c) = any(Outcome::Failed).or(any(Outcome::Changed)) {
        return ("failed", c.phase);
    }
    if let Some(c) = any(Outcome::Unavailable) {
        return ("unavailable", c.phase);
    }
    if let Some(c) = any(Outcome::Skipped) {
        return ("skipped", c.phase);
    }
    match (staged, published) {
        (Some(a), Some(b)) if a.digest != b.digest => ("mismatch", Phase::Published),
        (Some(_), Some(_)) if job.state == State::Completed => ("verified", Phase::Published),
        (Some(_), None) => ("staging-verified", Phase::Staging),
        (None, None) => ("not-run", Phase::Staging),
        _ => ("failed", Phase::Published),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Kind;

    #[test]
    fn hashes_files_and_refuses_links() {
        let dir = std::env::temp_dir().join(format!("dw-rust-hash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (file, link) = (dir.join("abc"), dir.join("link"));
        std::fs::write(&file, "abc").unwrap();
        let _ = std::os::unix::fs::symlink(&file, &link);
        let hash = |p: &Path| tauri::async_runtime::block_on(hash_file(p));
        let (digest, id) = hash(&file).unwrap();
        assert_eq!(digest, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(Some(id), file_id(&file));
        assert_eq!(hash(&link), Err(Unhashed::Unreadable));
        assert_eq!(hash(&dir), Err(Unhashed::Unreadable));
        assert_eq!(hash(&dir.join("none")), Err(Unhashed::Changed));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_only_an_exact_digest_line() {
        let d = "AB".repeat(32);
        assert_eq!(parse_digest(&format!("{d}  -\n")), Some("ab".repeat(32)));
        for bad in [String::new(), d.clone(), format!("{d}  file"), format!("{d}0  -"), format!("{}  -", "g".repeat(64)), format!("note\n{d}  -")] {
            assert_eq!(parse_digest(&bad), None, "{bad}");
        }
    }

    #[test]
    fn only_two_equal_checks_of_a_completed_job_are_verified() {
        use Outcome::*;
        let check = |phase, outcome, digest: &str| Check { digest: (outcome == Verified).then(|| digest.into()), ..Check::new(phase, outcome, None) };
        let mut job = Record::new("j", Kind::Pull, "P", "/a".into(), "/b".into());
        assert_eq!(summarise(&job, Some(&[]), false), None);
        (job.policy, job.state) = ("required".into(), State::Completed);
        let says = |job: &Record, rows: &[Check]| summarise(job, Some(rows), false).map(|s| (s.outcome, s.phase)).unwrap();
        let (a, b) = (check(Phase::Staging, Verified, "x"), check(Phase::Published, Verified, "x"));
        assert_eq!(says(&job, &[a.clone(), b.clone()]), ("verified", "published"));
        assert_eq!(says(&job, &[a.clone(), check(Phase::Published, Verified, "y")]), ("mismatch", "published"));
        assert_eq!(says(&job, &[a.clone(), check(Phase::Published, Changed, "")]), ("failed", "published"));
        assert_eq!(says(&job, &[check(Phase::Staging, Unavailable, ""), check(Phase::Published, Skipped, "")]), ("unavailable", "staging"));
        assert_eq!(says(&job, std::slice::from_ref(&a)), ("staging-verified", "staging"));
        assert_eq!(says(&job, &[]), ("not-run", "staging"));
        assert_eq!(summarise(&job, None, false).unwrap().outcome, "failed");
        job.state = State::Interrupted;
        assert_ne!(says(&job, &[a, b]).0, "verified");
        job.state = State::Queued;
        assert_eq!(summarise(&job, Some(&[]), false), None);
    }
}
