//! What the pages beyond Files need: photos, room on the phone, trash, notifications, music, calls and screenshots.
//! Notifications, music titles and call states are personal: they go to the window only, never to a log or the disk.

use crate::adb::{Adb, Moved};
use crate::checksum::hash_file;
use crate::parse::{is_protected, parse_find, sh_quote, split_remote, FileNode};
use crate::store::now_ms;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

const ROOT: &str = "/storage/emulated/0";
const TRASH: &str = "/storage/emulated/0/.droidwire-trash";
/// WhatsApp, WhatsApp Business, and where both kept their files before Android 11. As shell words.
const CHAT: &str = "/storage/emulated/0/Android/media/com.whatsapp/WhatsApp/Media '/storage/emulated/0/Android/media/com.whatsapp.w4b/WhatsApp Business/Media' /storage/emulated/0/WhatsApp/Media '/storage/emulated/0/WhatsApp Business/Media'";
const LONG: Duration = Duration::from_secs(120);
const MAX_PHOTOS: usize = 5000;
const MAX_LARGE: usize = 100;
/// Holds the thumbnail that cameras put into the head of a JPEG.
const HEAD: usize = 128 * 1024;

// --- photos and large files -------------------------------------------------------------

pub async fn photos(adb: &Adb, serial: &str) -> Result<Vec<FileNode>, String> {
    let names = ["jpg", "jpeg", "png", "heic", "heif", "webp", "gif", "dng", "mp4", "mov", "3gp", "webm", "mkv"].map(|e| format!("-iname '*.{e}'")).join(" -o ");
    let command = format!(
        "for d in {ROOT}/DCIM {ROOT}/Pictures {ROOT}/Movies {CHAT}; do [ -d \"$d\" ] && find \"$d\" -type f ! -path '*/.*' \\( {names} \\) -exec stat -c '%n|%F|%s|%Y' {{}} + 2>/dev/null; done; true"
    );
    let mut found = parse_find(&adb.exec_for(LONG, Some(serial), &["shell", &command]).await?);
    found.sort_by_key(|f| std::cmp::Reverse(f.modified));
    found.truncate(MAX_PHOTOS);
    Ok(found)
}

/// Documents, voice messages and other sound from WhatsApp chats. Photos and videos are in `photos`.
pub async fn chat_files(adb: &Adb, serial: &str) -> Result<Vec<FileNode>, String> {
    let command = format!(
        "for d in {CHAT}; do [ -d \"$d\" ] && find \"$d\" -type f ! -path '*/.*' \\( -path '*Documents/*' -o -path '*Audio/*' -o -path '*Voice Notes/*' \\) -exec stat -c '%n|%F|%s|%Y' {{}} + 2>/dev/null; done; true"
    );
    let mut found = parse_find(&adb.exec_for(LONG, Some(serial), &["shell", &command]).await?);
    found.sort_by_key(|f| std::cmp::Reverse(f.modified));
    found.truncate(MAX_PHOTOS);
    Ok(found)
}

/// Files over 20 MB, largest first. Files that belong to installed apps are left out: removing those breaks the app.
pub async fn large_files(adb: &Adb, serial: &str) -> Result<Vec<FileNode>, String> {
    // -size counts blocks of 512 bytes
    let command = format!(
        "find {ROOT} \\( -path {ROOT}/Android/data -o -path {ROOT}/Android/obb -o -path {TRASH} \\) -prune -o -type f -size +40960 -exec stat -c '%n|%F|%s|%Y' {{}} + 2>/dev/null; true"
    );
    let mut found = parse_find(&adb.exec_for(LONG, Some(serial), &["shell", &command]).await?);
    found.retain(|f| f.kind == "file");
    found.sort_by_key(|f| std::cmp::Reverse(f.size));
    found.truncate(MAX_LARGE);
    Ok(found)
}

#[derive(Deserialize)]
pub struct Wanted {
    pub path: String,
    pub name: String,
    pub size: u64,
}

/// A file on this Mac that looks like the one on the phone: same size, and either saved from that path or same name.
/// Only a hint for the screens. Nothing is removed on the strength of it.
pub fn mac_copy(wanted: &Wanted, saved: &[(String, String)], downloads: &Path) -> Option<PathBuf> {
    let same_size = |p: &PathBuf| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file() && m.len() == wanted.size);
    let recorded = saved.iter().filter(|(from, _)| *from == wanted.path).map(|(_, to)| PathBuf::from(to));
    let named = crate::parse::join_inside(downloads, &wanted.name).ok();
    recorded.chain(named).find(same_size)
}

/// Removes a file from the phone for good, after reading both copies completely and finding them equal.
pub async fn remove_copied(adb: &Adb, serial: &str, path: &str, copy: &Path) -> Result<(), String> {
    if is_protected(path) {
        return Err("Refusing to delete a storage root".into());
    }
    let before = adb.stat_file(serial, path).await?.ok_or("The file is no longer on the phone")?;
    let (mac, _) = hash_file(copy).await.map_err(|_| "The copy on this Mac could not be read")?;
    let phone = adb.sha256(serial, path).await?;
    if phone != mac {
        return Err("The copy on this Mac is different, so the file was kept".into());
    }
    if adb.stat_file(serial, path).await? != Some(before) || !copy.is_file() {
        return Err("The file changed while it was being checked, so it was kept".into());
    }
    adb.exec_for(LONG, Some(serial), &["shell", &format!("rm {}", sh_quote(path)?)]).await.map(|_| ())
}

// --- thumbnails ---------------------------------------------------------------------------

/// The small picture and the turn (EXIF orientation) inside a JPEG's head.
pub fn embedded_thumb(head: &[u8]) -> Option<(&[u8], u16)> {
    let mut at = 2;
    if head.get(..2)? != [0xff, 0xd8] {
        return None;
    }
    let tiff = loop {
        let mark = head.get(at..at + 4)?;
        if mark[0] != 0xff || mark[1] == 0xda {
            return None;
        }
        let len = u16::from_be_bytes([mark[2], mark[3]]) as usize;
        let body = head.get(at + 4..(at + 2 + len).min(head.len()))?;
        if mark[1] == 0xe1 && body.starts_with(b"Exif\0\0") {
            break &body[6..];
        }
        at += 2 + len;
    };
    let little = tiff.get(..2)? == b"II";
    let u16_at = |i: usize| Some([*tiff.get(i)?, *tiff.get(i + 1)?]).map(|b| if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) });
    let u32_at = |i: usize| <[u8; 4]>::try_from(tiff.get(i..i.checked_add(4)?)?).ok().map(|b| if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) } as usize);
    let tag = |dir: usize, want: u16| (0..u16_at(dir)? as usize).map(|n| dir + 2 + n * 12).find(|e| u16_at(*e) == Some(want));
    let first = u32_at(4)?;
    let turn = tag(first, 0x0112).and_then(|e| u16_at(e + 8)).filter(|t| (1..=8).contains(t)).unwrap_or(1);
    let second = u32_at(first + 2 + u16_at(first)? as usize * 12).filter(|d| *d > 0)?;
    let (start, len) = (u32_at(tag(second, 0x0201)? + 8)?, u32_at(tag(second, 0x0202)? + 8)?);
    let picture = tiff.get(start..start.checked_add(len)?)?;
    picture.starts_with(&[0xff, 0xd8]).then_some((picture, turn))
}

pub async fn jpeg_head(adb: &Adb, serial: &str, path: &str) -> Result<Vec<u8>, String> {
    adb.exec_bytes(LONG, serial, &["exec-out", &format!("head -c {HEAD} {}", sh_quote(path)?)]).await
}

pub async fn screenshot(adb: &Adb, serial: &str) -> Result<Vec<u8>, String> {
    let png = adb.exec_bytes(LONG, serial, &["exec-out", "screencap -p"]).await?;
    // Some phones print a warning first
    let start = png.windows(8).take(4096).position(|w| w == b"\x89PNG\r\n\x1a\n").ok_or("The phone did not give a picture. Unlock it and try again.")?;
    Ok(png[start..].to_vec())
}

// --- trash ------------------------------------------------------------------------------------
// A folder on the phone: <id>/origin holds the old path, <id>/item/ the file or folder itself. Moving there is instant
// and does not free any room; emptying does.

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Trashed {
    id: String,
    name: String,
    origin: String,
    bytes: u64,
    is_dir: bool,
}

fn trash_id(id: &str) -> Result<&str, String> {
    let ok = id.len() < 40 && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit() || b == b'-');
    if ok { Ok(id) } else { Err("Invalid trash item".into()) }
}

/// Only the phone's own storage: moving there from a memory card would be a slow copy.
fn trashable(path: &str) -> Result<String, String> {
    let path = path.replacen("/sdcard/", &format!("{ROOT}/"), 1);
    if is_protected(&path) || path == TRASH || path.starts_with(&format!("{TRASH}/")) {
        return Err("This item cannot be moved to the Trash".into());
    }
    if !path.starts_with(&format!("{ROOT}/")) || path.contains('\n') {
        return Err("Only items in the phone's internal storage can be moved to the Trash".into());
    }
    Ok(path.trim_end_matches('/').into())
}

pub async fn trash_put(adb: &Adb, serial: &str, path: &str) -> Result<String, String> {
    static N: AtomicU32 = AtomicU32::new(0);
    let from = trashable(path)?;
    let id = format!("{}-{}", now_ms(), N.fetch_add(1, Ordering::Relaxed));
    let dir = format!("{TRASH}/{id}");
    adb.shell(serial, &format!("mkdir -p {dir}/item && touch {TRASH}/.nomedia && printf %s {} > {dir}/origin", sh_quote(&from)?)).await?;
    let moved = adb.move_no_clobber(serial, &from, &format!("{dir}/item/{}", split_remote(&from).1)).await;
    match moved {
        Ok(Moved::Yes) => Ok(id),
        other => {
            // rmdir, not rm: if the item did arrive after all, it stays
            let _ = adb.shell(serial, &format!("rmdir {dir}/item && rm -f {dir}/origin && rmdir {dir}")).await;
            Err(other.err().filter(|e| !e.is_empty()).unwrap_or_else(|| "The item could not be moved to the Trash".into()))
        }
    }
}

pub async fn trash_list(adb: &Adb, serial: &str) -> Result<Vec<Trashed>, String> {
    let command = format!(
        "cd {TRASH} 2>/dev/null || exit 0; for d in *-*; do [ -f \"$d/origin\" ] || continue; for f in \"$d\"/item/* \"$d\"/item/.[!.]*; do [ -e \"$f\" ] || continue; [ -d \"$f\" ] && k=d || k=f; echo \"$d|$k|$(du -sk \"$f\" | cut -f1)|$(cat \"$d/origin\")\"; done; done"
    );
    Ok(parse_trash(&adb.exec_for(LONG, Some(serial), &["shell", &command]).await?))
}

fn parse_trash(out: &str) -> Vec<Trashed> {
    let mut all: Vec<_> = out
        .lines()
        .filter_map(|l| {
            let mut f = l.splitn(4, '|');
            let (id, kind, kb, origin) = (f.next()?, f.next()?, f.next()?, f.next()?);
            Some(Trashed { id: trash_id(id).ok()?.into(), name: split_remote(origin).1.into(), origin: origin.into(), bytes: kb.trim().parse::<u64>().ok()? * 1024, is_dir: kind == "d" })
        })
        .collect();
    all.reverse();
    all
}

/// Back to where it was, never onto something that took its place.
pub async fn trash_restore(adb: &Adb, serial: &str, id: &str) -> Result<String, String> {
    let dir = format!("{TRASH}/{}", trash_id(id)?);
    let origin = trashable(&adb.shell(serial, &format!("cat {dir}/origin")).await?)?;
    let (parent, name) = split_remote(&origin);
    adb.shell(serial, &format!("mkdir -p {}", sh_quote(parent)?)).await?;
    match adb.move_no_clobber(serial, &format!("{dir}/item/{name}"), &origin).await? {
        Moved::TargetExists => Err(format!("\"{name}\" already exists there. Rename that one first.")),
        Moved::Yes => {
            let _ = adb.shell(serial, &format!("rmdir {dir}/item && rm -f {dir}/origin && rmdir {dir}")).await;
            Ok(origin)
        }
    }
}

/// Deletes exactly the items the user was shown.
pub async fn trash_delete(adb: &Adb, serial: &str, ids: &[String]) -> Result<(), String> {
    for id in ids {
        adb.exec_for(LONG, Some(serial), &["shell", &format!("rm -rf {TRASH}/{}", trash_id(id)?)]).await?;
    }
    Ok(())
}

// --- notifications, music and calls ------------------------------------------------------------

#[derive(Debug, Serialize, PartialEq)]
pub struct Notice {
    key: String,
    pkg: String,
    title: String,
    text: String,
    when: i64,
}

pub async fn notices(adb: &Adb, serial: &str) -> Result<Vec<Notice>, String> {
    Ok(parse_notices(&adb.shell(serial, "dumpsys notification --noredact").await?))
}

/// Android prints `Type (value)`; the value may contain brackets itself.
fn extra(line: &str, name: &str) -> Option<String> {
    let value = line.trim().strip_prefix(name)?.strip_prefix('=')?;
    let inner = value.split_once(" (")?.1;
    Some(inner.strip_suffix(')').unwrap_or(inner).trim().to_string()).filter(|v| !v.is_empty())
}

/// Leaves out what is always there (music players, "USB connected") and the invisible headings of groups.
fn parse_notices(out: &str) -> Vec<Notice> {
    let mut found: Vec<Notice> = Vec::new();
    let mut current: Option<(Notice, bool)> = None;
    let mut done = |n: Option<(Notice, bool)>| {
        if let Some((n, false)) = n {
            if !(n.title.is_empty() && n.text.is_empty()) && !found.iter().any(|f| f.key == n.key) {
                found.push(n);
            }
        }
    };
    for line in out.lines() {
        if let Some(rest) = line.trim_start().strip_prefix("NotificationRecord(") {
            done(current.take());
            let word = |k: &str| rest.split_once(k).map(|(_, r)| r.split(' ').next().unwrap_or_default().trim_end_matches(':').to_string());
            if let (Some(pkg), Some(key)) = (word("pkg="), word("key=")) {
                current = Some((Notice { key, pkg, title: String::new(), text: String::new(), when: 0 }, false));
            }
            continue;
        }
        // The next heading ends the list; records are indented deeper
        if line.starts_with("  ") && !line.starts_with("   ") && line.trim_end().ends_with(':') {
            done(current.take());
        }
        let Some((n, hidden)) = current.as_mut() else { continue };
        let t = line.trim();
        if let Some(hex) = t.strip_prefix("flags=0x") {
            // ongoing 0x2, foreground service 0x40, group heading 0x200
            *hidden |= u32::from_str_radix(hex, 16).is_ok_and(|f| f & 0x242 != 0);
        } else if let Some(names) = t.strip_prefix("flags=") {
            *hidden |= ["ONGOING", "FOREGROUND_SERVICE", "GROUP_SUMMARY"].iter().any(|f| names.contains(f));
        } else if let Some(ms) = t.strip_prefix("mCreationTimeMs=") {
            n.when = ms.parse().unwrap_or(0);
        } else if let Some(v) = extra(t, "android.title") {
            n.title = v;
        } else if let Some(v) = extra(t, "android.text") {
            n.text = v;
        }
    }
    done(current.take());
    found.sort_by_key(|n| std::cmp::Reverse(n.when));
    found
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Playing {
    title: String,
    detail: String,
    playing: bool,
}

pub async fn now_playing(adb: &Adb, serial: &str) -> Result<Option<Playing>, String> {
    Ok(parse_playing(&adb.shell(serial, "dumpsys media_session").await?))
}

fn parse_playing(out: &str) -> Option<Playing> {
    let sessions = &out[out.find("Sessions Stack")?..];
    let (mut active, mut playing) = (false, false);
    for t in sessions.lines().map(str::trim) {
        if t.starts_with("package=") {
            (active, playing) = (false, false);
        } else if let Some(v) = t.strip_prefix("active=") {
            active = v == "true";
        } else if let Some(v) = t.strip_prefix("state=PlaybackState {state=") {
            playing = v.starts_with("3,") || v.starts_with("PLAYING");
        } else if let (true, Some((_, about))) = (active && t.starts_with("metadata:"), t.split_once("description=")) {
            let (title, detail) = about.split_once(", ").unwrap_or((about, ""));
            if !title.is_empty() && title != "null" {
                let detail = detail.split(", ").filter(|p| *p != "null" && !p.is_empty()).collect::<Vec<_>>().join(", ");
                return Some(Playing { title: title.into(), detail, playing });
            }
        }
    }
    None
}

/// "idle", "ringing" or "active", over all SIM cards.
pub async fn call_state(adb: &Adb, serial: &str) -> Result<&'static str, String> {
    let out = adb.shell(serial, "dumpsys telephony.registry | grep mCallState=").await.unwrap_or_default();
    Ok(parse_call(&out))
}

fn parse_call(out: &str) -> &'static str {
    let is = |s: &str| out.lines().any(|l| l.trim() == format!("mCallState={s}"));
    if is("1") { "ringing" } else if is("2") { "active" } else { "idle" }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Contact {
    pub name: String,
    pub starred: bool,
    pub numbers: Vec<ContactNumber>,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ContactNumber {
    pub number: String,
    pub label: &'static str,
}

/// Everyone in the phone's contacts who has a number. Personal: for the window only.
pub async fn contacts(adb: &Adb, serial: &str) -> Result<Vec<Contact>, String> {
    let command = "content query --uri content://com.android.contacts/data/phones --projection contact_id:data1:data2:starred:display_name 2>&1";
    let out = adb.exec_for(LONG, Some(serial), &["shell", command]).await?;
    if out.contains("Error while accessing provider") || out.contains("SecurityException") {
        return Err("This phone does not let Droidwire read its contacts".into());
    }
    Ok(parse_contacts(&out))
}

/// The name comes last, because it may contain anything, even ", data1=".
fn parse_contacts(out: &str) -> Vec<Contact> {
    let mut found: Vec<(&str, Contact)> = Vec::new();
    let mut at = std::collections::HashMap::new();
    for line in out.lines().filter(|l| l.starts_with("Row: ")) {
        let row = (|| {
            let (_, rest) = line.split_once("contact_id=")?;
            let (id, rest) = rest.split_once(", data1=")?;
            let (number, rest) = rest.split_once(", data2=")?;
            let (kind, rest) = rest.split_once(", starred=")?;
            let (starred, name) = rest.split_once(", display_name=")?;
            Some((id, number.trim(), kind, starred == "1", name.trim()))
        })();
        let Some((id, number, kind, starred, name)) = row else { continue };
        let Ok(digits) = phone_number(number) else { continue };
        let label = match kind {
            "1" => "Home",
            "2" => "Mobile",
            "3" => "Work",
            "17" => "Work mobile",
            "4" | "5" | "13" => "Fax",
            "12" => "Main",
            _ => "Phone",
        };
        let name = if name.is_empty() || name == "NULL" { number } else { name };
        let i = *at.entry(id).or_insert_with(|| {
            found.push((id, Contact { name: name.into(), starred, numbers: vec![] }));
            found.len() - 1
        });
        let numbers = &mut found[i].1.numbers;
        // The same number often comes once per account
        if !numbers.iter().any(|n| phone_number(&n.number).as_ref() == Ok(&digits)) {
            numbers.push(ContactNumber { number: number.into(), label });
        }
    }
    found.into_iter().map(|(_, c)| c).collect()
}

fn phone_number(typed: &str) -> Result<String, String> {
    let digits: String = typed.chars().filter(|c| !" ()-.".contains(*c)).collect();
    let rest = digits.strip_prefix('+').unwrap_or(&digits);
    if (2..=20).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_digit()) { Ok(digits) } else { Err("Enter a phone number".into()) }
}

/// Starts the call on the phone, or answers or ends one. The sound stays on the phone.
pub async fn call(adb: &Adb, serial: &str, action: &str, number: Option<&str>) -> Result<(), String> {
    let command = match action {
        "dial" => format!("am start -a android.intent.action.CALL -d tel:{}", phone_number(number.unwrap_or_default())?),
        "answer" => "input keyevent 5".into(),
        "end" => "input keyevent 6".into(),
        _ => return Err("Unsupported call action".into()),
    };
    match crate::tools::start_failed(&adb.shell(serial, &command).await?) {
        true => Err("The phone did not accept that. Unlock it and try again.".into()),
        false => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notifications_without_the_permanent_ones() {
        let out = "Current Notification Manager state:\n  Notification List:\n    NotificationRecord(0x01: pkg=com.a user=UserHandle{0} id=1 tag=null importance=4 key=0|com.a|1|null|10: Notification(channel=x))\n      flags=0x10\n                android.title=String (Hi (there))\n                android.text=SpannableString (Bring milk)\n      mCreationTimeMs=5\n    NotificationRecord(0x02: pkg=com.b user=UserHandle{0} id=2 key=0|com.b|2|null|11: Notification())\n      flags=0x2\n                android.title=String (Music)\n    NotificationRecord(0x03: pkg=com.c id=3 key=0|com.c|3|null|12: Notification())\n      flags=AUTO_CANCEL\n                android.title=String (Later)\n      mCreationTimeMs=9\n  Ranking Config:\n                android.title=String (not one)\n";
        let n = parse_notices(out);
        assert_eq!(n.iter().map(|n| (n.pkg.as_str(), n.title.as_str(), n.text.as_str())).collect::<Vec<_>>(), [("com.c", "Later", ""), ("com.a", "Hi (there)", "Bring milk")]);
        assert_eq!(n[1].key, "0|com.a|1|null|10");
        assert!(parse_notices("").is_empty());
    }

    #[test]
    fn music_and_calls() {
        let out = "  Media button session is x\n  Sessions Stack - have 2 sessions:\n    package=com.old\n      active=false\n      metadata: size=3, description=Old, X, Y\n    package=com.m\n      active=true\n      state=PlaybackState {state=3, position=1}\n      metadata: size=3, description=Song, Band, null\n";
        assert_eq!(parse_playing(out), Some(Playing { title: "Song".into(), detail: "Band".into(), playing: true }));
        assert_eq!(parse_playing("Sessions Stack - have 0 sessions:"), None);
        assert_eq!((parse_call("  mCallState=0\n  mCallState=1\n"), parse_call("mCallState=2"), parse_call("mCallState=0"), parse_call("")), ("ringing", "active", "idle", "idle"));
        assert_eq!(phone_number("+91 (98) 765-43210").unwrap(), "+919876543210");
        for bad in ["", "1", "12;reboot", "*#06#", "tel:12", "1+2", &"1".repeat(21)] {
            assert!(phone_number(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn trash_accepts_only_what_can_be_put_back() {
        assert_eq!(trashable("/sdcard/Download/a b").unwrap(), "/storage/emulated/0/Download/a b");
        for bad in ["/storage/emulated/0", "/sdcard", "/storage/1234-5678/x", TRASH, "/storage/emulated/0/.droidwire-trash/1-1", "/storage/emulated/0/../x", "/data/x", "/sdcard/a\nb"] {
            assert!(trashable(bad).is_err(), "{bad}");
        }
        for bad in ["", "..", "1/2", "1 2", "*"] {
            assert!(trash_id(bad).is_err(), "{bad}");
        }
        let t = parse_trash("1-0|f|4|/storage/emulated/0/a|b.txt\n2-1|d|8|/storage/emulated/0/D\nnoise\n");
        assert_eq!(t.iter().map(|t| (t.id.as_str(), t.name.as_str(), t.bytes, t.is_dir)).collect::<Vec<_>>(), [("2-1", "D", 8192, true), ("1-0", "a|b.txt", 4096, false)]);
    }

    #[test]
    fn contacts_with_all_their_numbers() {
        let out = "Row: 0 contact_id=7, data1=+49 151 (23) 45-67, data2=2, starred=1, display_name=Ada, data1=Lovelace\r\nRow: 1 contact_id=9, data1=112, data2=NULL, starred=0, display_name=NULL\nRow: 2 contact_id=7, data1=+491512345 67, data2=1, starred=1, display_name=Ada\nRow: 3 contact_id=7, data1=030 99, data2=3, starred=1, display_name=Ada\nRow: 4 contact_id=8, data1=NULL, data2=2, starred=0, display_name=Nobody\nsecond line of a name\n";
        let of = |number: &str, label| ContactNumber { number: number.into(), label };
        assert_eq!(parse_contacts(out), [
            Contact { name: "Ada, data1=Lovelace".into(), starred: true, numbers: vec![of("+49 151 (23) 45-67", "Mobile"), of("030 99", "Work")] },
            Contact { name: "112".into(), starred: false, numbers: vec![of("112", "Phone")] },
        ]);
        assert_eq!(parse_contacts("No result found.\n"), []);
    }

    #[test]
    fn copies_on_the_mac_need_the_same_size() {
        let dir = std::env::temp_dir().join(format!("droidwire-copies-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.jpg"), "12345").unwrap();
        std::fs::write(dir.join("a (1).jpg"), "1234567").unwrap();
        let want = |size| Wanted { path: "/p/a.jpg".into(), name: "a.jpg".into(), size };
        let saved = [("/p/a.jpg".to_string(), dir.join("a (1).jpg").to_string_lossy().into_owned())];
        assert_eq!(mac_copy(&want(5), &[], &dir), Some(dir.join("a.jpg")));
        assert_eq!(mac_copy(&want(7), &saved, &dir), Some(dir.join("a (1).jpg")));
        assert_eq!((mac_copy(&want(7), &[], &dir), mac_copy(&want(6), &saved, &dir)), (None, None));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn thumbnails_from_the_head_of_a_jpeg() {
        let mut tiff = b"II\x2a\0\x08\0\0\0".to_vec();
        let entry = |t: u16, v: u32| [&t.to_le_bytes()[..], &[4, 0, 1, 0, 0, 0], &v.to_le_bytes()].concat();
        tiff.extend([1, 0]);
        tiff.extend(entry(0x0112, 6));
        tiff.extend(26u32.to_le_bytes());
        tiff.extend([2, 0]);
        tiff.extend(entry(0x0201, 56));
        tiff.extend(entry(0x0202, 4));
        tiff.extend([0; 4]);
        tiff.extend([0xff, 0xd8, 0xff, 0xd9]);
        let body = [b"Exif\0\0", &tiff[..]].concat();
        let jpeg = [&[0xff, 0xd8, 0xff, 0xe1][..], &(body.len() as u16 + 2).to_be_bytes(), &body].concat();
        assert_eq!(embedded_thumb(&jpeg), Some((&[0xff, 0xd8, 0xff, 0xd9][..], 6)));
        // Cut anywhere, or full of nonsense, it must only say no
        for n in 0..jpeg.len() {
            assert_eq!(embedded_thumb(&jpeg[..n]), None);
        }
        for i in 0..jpeg.len() {
            let mut bad = jpeg.clone();
            bad[i] = 0xff;
            let _ = embedded_thumb(&bad);
        }
    }
}
