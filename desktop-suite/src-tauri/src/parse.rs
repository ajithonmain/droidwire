//! Pure helpers. No I/O, so the rules can be tested directly.

use chrono::{Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub size: u64,
    #[serde(rename = "type")]
    pub kind: String,
    pub mime_type: Option<String>,
    pub modified: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DeviceRow {
    pub serial: String,
    pub state: String,
}

/// POSIX single-quote escaping: the result is always exactly one shell word on the phone.
pub fn sh_quote(value: &str) -> Result<String, String> {
    if value.contains('\0') {
        return Err("Argument contains a NUL byte".into());
    }
    Ok(format!("'{}'", value.replace('\'', r"'\''")))
}

/// Takes the next whitespace-delimited field, returning it and the untouched rest.
fn field(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    if s.is_empty() {
        return None;
    }
    let end = s.find(char::is_whitespace).unwrap_or(s.len());
    Some((&s[..end], &s[end..]))
}

fn local_ms(date: &str, time: &str) -> Option<i64> {
    if date.len() != 10 || time.len() != 5 {
        return None;
    }
    let naive = NaiveDateTime::parse_from_str(&format!("{date} {time}"), "%Y-%m-%d %H:%M").ok()?;
    Local.from_local_datetime(&naive).earliest().map(|t| t.timestamp_millis())
}

fn parse_ls_line(line: &str, dir: &str) -> Option<FileNode> {
    let (perms, rest) = field(line)?;
    if line.starts_with(char::is_whitespace) || perms.len() != 10 || !perms.chars().all(|c| "dlrwxst-".contains(c)) {
        return None;
    }
    let (links, rest) = field(rest)?;
    links.parse::<u64>().ok()?;
    let (_owner, rest) = field(rest)?;
    let (_group, rest) = field(rest)?;
    let (size, rest) = field(rest)?;
    let size = size.parse::<u64>().ok()?;
    let (date, rest) = field(rest)?;
    let (time, rest) = field(rest)?;
    let modified = local_ms(date, time)?;
    let mut name = rest.trim();
    if perms.starts_with('l') {
        name = name.split(" -> ").next().unwrap_or(name).trim();
    }
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let is_dir = perms.starts_with('d');
    Some(FileNode {
        name: name.to_string(),
        path: format!("{}/{}", dir.strip_suffix('/').unwrap_or(dir), name),
        size: if is_dir { 0 } else { size },
        kind: if is_dir { "dir" } else { "file" }.into(),
        mime_type: (!is_dir).then(|| guess_mime(name).to_string()),
        modified,
    })
}

/// `ls -la` output differs between toybox, busybox and OEM builds; unrecognised lines are skipped.
pub fn parse_ls_la(output: &str, dir: &str) -> Vec<FileNode> {
    let mut nodes: Vec<FileNode> = output.split('\n').filter_map(|l| parse_ls_line(l.trim_end_matches('\r'), dir)).collect();
    nodes.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("dir", "file") => Ordering::Less,
        ("file", "dir") => Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    nodes
}

pub fn parse_devices(output: &str) -> Vec<DeviceRow> {
    output
        .lines()
        .skip(1)
        .map(str::trim)
        .filter(|l| !l.starts_with('*'))
        .filter_map(|l| l.split_once('\t'))
        .map(|(serial, state)| DeviceRow { serial: serial.trim().into(), state: state.trim().into() })
        .collect()
}

/// Lower is faster: USB, then ip:port, then mDNS.
pub fn transport_rank(serial: &str) -> u8 {
    let mdns = serial.starts_with("adb-") || serial.contains("_adb-tls-connect");
    match (serial.contains(':'), mdns) {
        (false, false) => 0,
        (true, _) if !serial.contains("_adb-tls-connect") => 1,
        _ => 2,
    }
}

/// One entry per physical phone: keep the one in use, otherwise the fastest connection.
pub fn dedupe_by_hardware(online: Vec<DeviceRow>, active: Option<&str>, hw_of: impl Fn(&str) -> String) -> Vec<DeviceRow> {
    let mut best: Vec<(String, String)> = Vec::new();
    for d in &online {
        let hw = hw_of(&d.serial);
        match best.iter_mut().find(|(h, _)| *h == hw) {
            None => best.push((hw, d.serial.clone())),
            Some((_, kept)) => {
                let faster = transport_rank(&d.serial) < transport_rank(kept);
                if Some(d.serial.as_str()) == active || (Some(kept.as_str()) != active && faster) {
                    *kept = d.serial.clone();
                }
            }
        }
    }
    online.into_iter().filter(|d| best.iter().any(|(_, s)| *s == d.serial)).collect()
}

/// Reduces an untrusted name to one safe path component.
pub fn safe_file_name(name: &str) -> Result<String, String> {
    if name.contains('\0') {
        return Err("Invalid file name".into());
    }
    let last = name.split(['/', '\\']).rfind(|s| !s.is_empty()).unwrap_or("");
    if last.is_empty() || last == "." || last == ".." {
        return Err(format!("Invalid file name: {name:?}"));
    }
    if last.len() > 255 {
        return Err("File name is too long".into());
    }
    Ok(last.to_string())
}

pub fn join_inside(dir: &Path, name: &str) -> Result<PathBuf, String> {
    Ok(dir.join(safe_file_name(name)?))
}

pub fn remote_path(value: &str) -> Result<&str, String> {
    if value.is_empty() || value.len() > 4096 || value.contains('\0') {
        return Err("Invalid remote path".into());
    }
    if !value.starts_with('/') {
        return Err("Remote path must be absolute".into());
    }
    Ok(value)
}

pub fn operation_id(value: &str) -> Result<&str, String> {
    let ok = (1..=64).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok { Ok(value) } else { Err("Invalid operation id".into()) }
}

/// Parent folder and last component of an absolute POSIX path.
pub fn split_remote(path: &str) -> (&str, &str) {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) => ("/", &trimmed[1..]),
        Some(i) => (&trimmed[..i], &trimmed[i + 1..]),
        None => ("/", trimmed),
    }
}

/// Storage roots, and anything with `..`, that delete and move must refuse outright.
pub fn is_protected(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    parts.contains(&"..")
        || matches!(parts[..], [] | ["sdcard" | "storage" | "data" | "system" | "mnt"] | ["mnt", "sdcard"] | ["storage", _] | ["storage", "emulated", _])
}

/// Escapes fnmatch metacharacters so a search matches literally.
pub fn escape_glob(value: &str) -> String {
    value.chars().flat_map(|c| "\\*?[]".contains(c).then_some('\\').into_iter().chain([c])).collect()
}

/// Characters Android's shared storage refuses, although macOS allows them.
fn forbidden_chars(name: &str) -> Vec<char> {
    let mut found = Vec::new();
    for c in name.chars().filter(|c| "\"*:<>?\\|".contains(*c)) {
        if !found.contains(&c) {
            found.push(c);
        }
    }
    found
}

pub fn name_problem(name: &str) -> Option<String> {
    let bad = forbidden_chars(name);
    if bad.is_empty() {
        return None;
    }
    let list = bad.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(" ");
    let them = if bad.len() > 1 { "those characters" } else { "that character" };
    Some(format!("Android does not allow {list} in file names. Rename \"{name}\" without {them} and try again."))
}

/// Android answers a bad name with a bare "Operation not permitted"; say what is wrong when the name explains it.
pub fn explain_name_error(error: String, name: &str) -> String {
    let e = error.to_lowercase();
    let refused = ["operation not permitted", "permission denied", "couldn't create file", "invalid argument"].iter().any(|m| e.contains(m));
    if refused { name_problem(name).unwrap_or(error) } else { error }
}

/// The phone answered and the path does not exist (not: the phone is gone).
pub fn is_missing(error: &str) -> bool {
    error.contains("No such file") || error.contains("does not exist")
}

/// Rows of `stat -c '%n|%F|%s|%Y'`. The path itself may contain `|`, so fields are taken from the right.
pub fn parse_find(output: &str) -> Vec<FileNode> {
    output
        .lines()
        .filter_map(|line| {
            let mut f = line.rsplitn(4, '|');
            let (modified, size, kind, path) = (f.next()?, f.next()?, f.next()?, f.next()?);
            let is_dir = kind.trim() == "directory";
            let name = split_remote(path).1.to_string();
            Some(FileNode {
                mime_type: (!is_dir).then(|| guess_mime(&name).to_string()),
                name,
                path: path.into(),
                size: if is_dir { 0 } else { size.parse().ok()? },
                kind: if is_dir { "dir" } else { "file" }.into(),
                modified: modified.trim().parse::<i64>().ok()? * 1000,
            })
        })
        .collect()
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuEntry {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    pub is_dir: bool,
}

/// `du -d 1 -k` lists folders only; what remains of the total is loose files.
pub fn parse_du(output: &str, dir: &str) -> (Vec<DuEntry>, u64) {
    let (mut entries, mut total) = (Vec::new(), 0);
    for line in output.lines() {
        let Some((kb, path)) = line.split_once(char::is_whitespace) else { continue };
        let Ok(kb) = kb.parse::<u64>() else { continue };
        let path = path.trim().trim_end_matches('/');
        if path == dir.trim_end_matches('/') {
            total = kb * 1024;
        } else {
            entries.push(DuEntry { name: split_remote(path).1.into(), path: path.into(), bytes: kb * 1024, is_dir: true });
        }
    }
    let folders: u64 = entries.iter().map(|e| e.bytes).sum();
    if total > folders {
        entries.push(DuEntry { name: "Files in this folder".into(), path: dir.into(), bytes: total - folders, is_dir: false });
    }
    entries.sort_by_key(|e| std::cmp::Reverse(e.bytes));
    (entries, total)
}

/// What adb printed apart from its `[ 12%]` progress lines.
pub fn meaningful_output(stderr: &str) -> String {
    let progress = |l: &str| l.starts_with('[') && l.split(']').next().is_some_and(|p| p.ends_with('%'));
    stderr.split(['\r', '\n']).map(str::trim).filter(|l| !l.is_empty() && !progress(l)).collect::<Vec<_>>().join("\n")
}

/// `name (1).ext`, `name (2).ext`, ... - the first one `taken` does not report.
pub fn unique_name(name: &str, taken: impl Fn(&str) -> bool) -> String {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    (1..).map(|n| format!("{stem} ({n}){ext}")).find(|c| !taken(c)).unwrap_or_else(|| name.to_string())
}

pub fn guess_mime(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "tiff" | "tif" => "image/tiff",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "webm" => "video/webm",
        "3gp" => "video/3gpp",
        "mp3" => "audio/mpeg",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "rar" => "application/x-rar-compressed",
        "7z" => "application/x-7z-compressed",
        "tar" => "application/x-tar",
        "gz" => "application/gzip",
        "apk" => "application/vnd.android.package-archive",
        "txt" | "ts" | "yaml" | "yml" | "py" | "rb" | "c" | "cpp" | "h" | "kt" | "log" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" => "text/javascript",
        "json" => "application/json",
        "xml" => "text/xml",
        "sh" => "application/x-sh",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "total 24\n\
        drwxrwx--x 2 u0_a1 media_rw 4096 2025-01-02 10:11 My Photos\n\
        -rw-rw---- 1 u0_a1 media_rw 1234 2025-01-02 10:12 it's a \"file\".jpg\r\n\
        lrwxrwxrwx 1 root root 10 2025-01-02 10:13 link -> /sdcard/x\n\
        drwxrwx--x 2 u0_a1 media_rw 4096 2025-01-02 10:11 .\n\
        garbage line";

    #[test]
    fn ls_handles_spaces_quotes_links_and_sorts_dirs_first() {
        let nodes = parse_ls_la(SAMPLE, "/sdcard/");
        let names: Vec<_> = nodes.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["My Photos", "it's a \"file\".jpg", "link"]);
        assert_eq!((nodes[0].kind.as_str(), nodes[0].path.as_str(), nodes[0].size), ("dir", "/sdcard/My Photos", 0));
        assert_eq!((nodes[1].size, nodes[1].mime_type.as_deref()), (1234, Some("image/jpeg")));
    }

    #[test]
    fn ls_keeps_inner_double_spaces_and_skips_malformed_rows() {
        let nodes = parse_ls_la("-rw-rw---- 1 a b 5 2025-01-02 10:12 a  b.txt\n-rw-rw---- 1 a b big 2025-01-02 10:12 x\n?????????? ? ? ? ? ? y", "/");
        assert_eq!(nodes.len(), 1);
        assert_eq!((nodes[0].name.as_str(), nodes[0].path.as_str()), ("a  b.txt", "/a  b.txt"));
    }

    #[test]
    fn quoting_survives_a_real_shell() {
        for v in ["plain", "with space", "it's", "a'b\"c", "x; touch /tmp/pwned", "$(id)", "`id`", "new\nline", "*?[g]", "\\b", "-dash", ""] {
            let out = std::process::Command::new("/bin/sh").args(["-c", &format!("printf %s {}", sh_quote(v).unwrap())]).output().unwrap();
            assert_eq!(String::from_utf8(out.stdout).unwrap(), v);
        }
        assert!(sh_quote("a\0b").is_err());
    }

    #[test]
    fn devices_and_dedupe() {
        let rows = parse_devices("List of devices attached\nUSB1\tdevice\n10.0.0.2:5555\tdevice\nX\tunauthorized\n\n");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2].state, "unauthorized");
        let same = |_: &str| "HW".to_string();
        let two = rows[..2].to_vec();
        assert_eq!(dedupe_by_hardware(two.clone(), None, same)[0].serial, "USB1");
        assert_eq!(dedupe_by_hardware(two.clone(), Some("10.0.0.2:5555"), same)[0].serial, "10.0.0.2:5555");
        assert_eq!(dedupe_by_hardware(two, None, |s| s.to_string()).len(), 2);
    }

    #[test]
    fn names_cannot_escape_the_download_folder() {
        assert_eq!(join_inside(Path::new("/d"), "../../etc/passwd").unwrap(), Path::new("/d/passwd"));
        assert!(safe_file_name("..").is_err() && safe_file_name("").is_err() && safe_file_name("a\0").is_err());
        assert!(remote_path("sdcard").is_err() && remote_path("/sdcard").is_ok());
        assert!(operation_id("../x").is_err() && operation_id("dl-1-ab").is_ok());
    }

    #[test]
    fn progress_lines_are_not_errors() {
        assert_eq!(meaningful_output("[  3%] /sdcard/a\r[ 40%] /sdcard/a\n"), "");
        assert_eq!(meaningful_output("[  3%] x\nadb: error: no space\n"), "adb: error: no space");
    }

    #[test]
    fn unique_names_skip_taken_ones() {
        assert_eq!(unique_name("a.tar.gz", |c| c == "a.tar (1).gz"), "a.tar (2).gz");
        assert_eq!(unique_name(".env", |_| false), ".env (1)");
    }

    #[test]
    fn storage_roots_are_protected() {
        for p in ["/", "/sdcard", "/sdcard/", "//storage//emulated/0/", "/storage/emulated/10", "/storage/1A2B-3C4D", "/sdcard/x/../..", "/sdcard/."] {
            assert!(is_protected(p), "{p}");
        }
        for p in ["/sdcard/x", "/storage/emulated/0/DCIM", "/storage/1A2B-3C4D/a"] {
            assert!(!is_protected(p), "{p}");
        }
    }

    #[test]
    fn names_android_refuses_are_explained() {
        assert!(name_problem("a:b?.txt").unwrap().contains("\":\" \"?\""));
        assert_eq!(name_problem("fine.txt"), None);
        assert_eq!(explain_name_error("No space left".into(), "a:b"), "No space left");
        assert!(explain_name_error("mv: Operation not permitted".into(), "a:b").contains("Android does not allow"));
        assert_eq!(escape_glob("a*b?c[d]\\e"), "a\\*b\\?c\\[d\\]\\\\e");
    }

    #[test]
    fn find_and_du_rows() {
        let r = parse_find("/s/a|b.jpg|regular file|5|10\n/s/d|directory|4096|11\njunk\n");
        assert_eq!((r.len(), r[0].path.as_str(), r[0].size, r[0].modified, r[1].kind.as_str()), (2, "/s/a|b.jpg", 5, 10_000, "dir"));
        let (e, total) = parse_du("4\t/s/a\n10\t/s/b c\n20\t/s\n", "/s");
        assert_eq!((total, e[0].name.as_str(), e[1].bytes, e[1].is_dir), (20480, "b c", 6144, false));
        assert_eq!(split_remote("/a"), ("/", "a"));
        assert_eq!(split_remote("/a/b/"), ("/a", "b"));
    }
}
