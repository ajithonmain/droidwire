//! New photos come to the Mac by themselves when the phone connects: only those taken after this was switched on, each only
//! once, into a folder per month. They go through the transfer queue like any other download, and stay on the phone.

use crate::parse::{split_remote, unique_name, FileNode};
use crate::queue::{DeviceContext, Queue};
use crate::settings::write_atomic;
use crate::suite;
use chrono::{Local, TimeZone};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const FOLDER: &str = "Phone Photos";
/// A video that is still being recorded has just been written to.
const SETTLED_MS: i64 = 10_000;

/// The camera's pictures and screenshots, not what others sent in chats.
fn is_new(f: &FileNode, since: i64, now: i64) -> bool {
    let own = ["/storage/emulated/0/DCIM/", "/storage/emulated/0/Pictures/"].iter().any(|d| f.path.starts_with(d));
    own && f.kind == "file" && f.size > 0 && f.modified >= since && f.modified <= now.saturating_sub(SETTLED_MS)
}

/// One photo of one phone, without writing its name to the disk.
fn mark(phone: &str, f: &FileNode) -> String {
    let digest = Sha256::digest(format!("{phone}\n{}\n{}\n{}", f.path, f.size, f.modified));
    digest.iter().take(12).map(|b| format!("{b:02x}")).collect()
}

fn month_dir(downloads: &Path, modified: i64) -> PathBuf {
    let month = Local.timestamp_millis_opt(modified).single().map_or("Undated".into(), |t| t.format("%Y-%m").to_string());
    downloads.join(FOLDER).join(month)
}

/// Queues what is new and returns how many files that is.
pub async fn run(queue: &Arc<Queue>, adb: &crate::adb::Adb, data_dir: &Path, downloads: &Path, since: i64, device: DeviceContext) -> Result<usize, String> {
    let phone = adb.hardware_serial(&device.serial).await?;
    let now = chrono::Utc::now().timestamp_millis();
    let found: Vec<FileNode> = suite::photos(adb, &device.serial).await?.into_iter().filter(|f| is_new(f, since, now)).collect();
    let file = data_dir.join("auto-import.json");
    let mut seen: BTreeSet<String> = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let saved = queue.saved_files();
    let mut count = 0;
    for f in found {
        let mark = mark(phone.trim(), &f);
        if seen.contains(&mark) {
            continue;
        }
        let wanted = suite::Wanted { path: f.path.clone(), name: f.name.clone(), size: f.size };
        if suite::mac_copy(&wanted, &saved, downloads).is_none() {
            let dir = month_dir(downloads, f.modified);
            let taken = |name: &str| dir.join(name).exists() || queue.claims(&dir.join(name));
            let name = split_remote(&f.path).1;
            let name = if taken(name) { unique_name(name, taken) } else { name.to_string() };
            static COUNT: AtomicU64 = AtomicU64::new(0);
            let id = format!("dl-auto-{now}-{}", COUNT.fetch_add(1, Ordering::Relaxed));
            queue.download(&id, &f.path, crate::parse::join_inside(&dir, &name)?, device.clone()).await?;
            count += 1;
        }
        // Remembered one by one: whatever stops this, no photo comes twice
        seen.insert(mark);
        write_atomic(&file, &serde_json::to_string(&seen).map_err(|e| e.to_string())?)?;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn photo(path: &str, modified: i64) -> FileNode {
        FileNode { name: split_remote(path).1.into(), path: path.into(), size: 9, kind: "file".into(), mime_type: None, modified }
    }

    #[test]
    fn only_new_finished_pictures_of_the_phone_itself() {
        let camera = "/storage/emulated/0/DCIM/Camera/a.jpg";
        assert!(is_new(&photo(camera, 5_000), 5_000, 60_000));
        assert!(!is_new(&photo(camera, 4_999), 5_000, 60_000), "from before it was switched on");
        assert!(!is_new(&photo(camera, 55_000), 5_000, 60_000), "still being written");
        assert!(is_new(&photo("/storage/emulated/0/Pictures/Screenshots/s.png", 6_000), 5_000, 60_000));
        assert!(!is_new(&photo("/storage/emulated/0/Android/media/com.whatsapp/WhatsApp/Media/x.jpg", 6_000), 5_000, 60_000));
    }

    #[test]
    fn a_changed_photo_and_another_phone_count_as_new() {
        let a = photo("/storage/emulated/0/DCIM/a.jpg", 5);
        assert_eq!(mark("P", &a), mark("P", &a));
        assert_ne!(mark("P", &a), mark("Q", &a));
        assert_ne!(mark("P", &a), mark("P", &photo("/storage/emulated/0/DCIM/a.jpg", 6)));
        assert!(month_dir(Path::new("/d"), 1_767_000_000_000).starts_with("/d/Phone Photos/2025-12"));
    }
}
