//! Every call into the adb binary.

use crate::checksum::parse_digest;
use crate::parse::{
    dedupe_by_hardware, escape_glob, explain_name_error, is_missing, is_protected, meaningful_output, parse_devices, parse_du, parse_find,
    parse_ls_la, sh_quote, split_remote, DeviceRow, DuEntry, FileNode,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{oneshot, Semaphore};

pub const CANCELLED: &str = "Transfer cancelled";
/// adb ended without giving a reason: real failures always print one, so the phone went away.
pub const CONNECTION_LOST: &str = "The connection to the phone ended before the transfer finished";
const QUICK: Duration = Duration::from_secs(15);
/// Work whose duration depends on how much is in a folder.
const SLOW: Duration = Duration::from_secs(120);
/// Reading a whole file on the phone; a large one on slow storage takes minutes.
const HASH: Duration = Duration::from_secs(1800);
const MAX_FOUND: usize = 300;

/// Size and modification time (seconds) of a file on the phone.
pub type RemoteStat = (u64, i64);

#[derive(Debug, PartialEq)]
pub enum Moved {
    Yes,
    TargetExists,
}

#[derive(Serialize)]
pub struct Storage {
    pub total: u64,
    pub used: u64,
    pub free: u64,
}

pub struct Adb {
    pub bin: PathBuf,
    /// Short commands share a pool; transfers bypass it so they cannot starve listings.
    slots: Semaphore,
    props: Mutex<HashMap<(String, &'static str), String>>,
    pub ejected: Mutex<HashSet<String>>,
    pub active: Mutex<Option<String>>,
    /// Running transfer children, so quitting never leaves one behind.
    children: Mutex<HashSet<u32>>,
}

pub fn find_adb(resources: Option<PathBuf>) -> PathBuf {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let sdk = |p: PathBuf| p.join("platform-tools/adb");
    [
        env("DROIDWIRE_ADB"),
        resources.map(|r| r.join("adb")),
        env("ANDROID_HOME").map(sdk),
        env("ANDROID_SDK_ROOT").map(sdk),
        env("HOME").map(|h| sdk(h.join("Library/Android/sdk"))),
        Some("/opt/homebrew/bin/adb".into()),
        Some("/usr/local/bin/adb".into()),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.exists())
    .unwrap_or_else(|| "adb".into())
}

fn tree_size(dir: &Path) -> u64 {
    let entries = std::fs::read_dir(dir).into_iter().flatten().flatten();
    entries.filter_map(|e| Some((e.path(), e.metadata().ok()?))).map(|(p, m)| if m.is_dir() { tree_size(&p) } else { m.len() }).sum()
}

impl Adb {
    pub fn new(bin: PathBuf) -> Self {
        Adb {
            bin,
            slots: Semaphore::new(6),
            props: Mutex::default(),
            ejected: Mutex::default(),
            active: Mutex::default(),
            children: Mutex::default(),
        }
    }

    pub async fn exec(&self, serial: Option<&str>, args: &[&str]) -> Result<String, String> {
        self.exec_for(QUICK, serial, args).await
    }

    pub async fn exec_for(&self, limit: Duration, serial: Option<&str>, args: &[&str]) -> Result<String, String> {
        Ok(String::from_utf8_lossy(&self.run(limit, serial, args).await?).into_owned())
    }

    async fn run(&self, limit: Duration, serial: Option<&str>, args: &[&str]) -> Result<Vec<u8>, String> {
        let _slot = self.slots.acquire().await.map_err(|e| e.to_string())?;
        let mut cmd = Command::new(&self.bin);
        if let Some(s) = serial {
            cmd.args(["-s", s]);
        }
        cmd.args(args).stdin(Stdio::null()).kill_on_drop(true);
        let out = tokio::time::timeout(limit, cmd.output())
            .await
            .map_err(|_| format!("The phone did not answer within {} seconds", limit.as_secs()))?
            .map_err(|e| format!("Could not run adb: {e}"))?;
        if out.status.success() {
            return Ok(out.stdout);
        }
        let said = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if said.is_empty() { format!("adb failed ({})", out.status) } else { said })
    }

    /// Output that is not text, such as a picture.
    pub async fn exec_bytes(&self, limit: Duration, serial: &str, args: &[&str]) -> Result<Vec<u8>, String> {
        self.run(limit, Some(serial), args).await
    }

    /// Commands for the adb server itself, such as pairing. They can take long, so they do not use up a slot, and adb
    /// reports trouble on either output.
    pub async fn host(&self, args: &[&str], limit: Duration) -> Result<String, String> {
        let mut cmd = Command::new(&self.bin);
        cmd.args(args).stdin(Stdio::null()).kill_on_drop(true);
        let out = tokio::time::timeout(limit, cmd.output())
            .await
            .map_err(|_| format!("No answer within {} seconds", limit.as_secs()))?
            .map_err(|e| format!("Could not run adb: {e}"))?;
        let [said, trouble] = [&out.stdout, &out.stderr].map(|b| String::from_utf8_lossy(b).trim().to_string());
        match (out.status.success(), trouble.is_empty()) {
            (true, true) => Ok(said),
            (true, false) => Ok(format!("{said}\n{trouble}").trim().into()),
            (false, false) => Err(trouble),
            (false, true) => Err(if said.is_empty() { format!("adb failed ({})", out.status) } else { said }),
        }
    }

    /// Runs a program that never ends by itself and returns the complete lines it printed, stopping at `limit` or as
    /// soon as they are `enough`. The program ends with this call, however it ends, and with the app.
    pub async fn read_until(&self, mut cmd: Command, limit: Duration, enough: impl Fn(&str) -> bool) -> String {
        struct Listed<'a>(&'a Adb, u32);
        impl Drop for Listed<'_> {
            fn drop(&mut self) {
                self.0.children.lock().unwrap().remove(&self.1);
            }
        }
        let Ok(mut child) = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn() else {
            return String::new();
        };
        let _listed = child.id().map(|pid| {
            self.children.lock().unwrap().insert(pid);
            Listed(self, pid)
        });
        let mut lines = String::new();
        if let Some(pipe) = child.stdout.take() {
            let mut pipe = tokio::io::BufReader::new(pipe);
            let read = async {
                let mut line = Vec::new();
                while !enough(&lines) && lines.len() < 256 * 1024 && matches!(pipe.read_until(b'\n', &mut line).await, Ok(1..)) {
                    lines.push_str(&String::from_utf8_lossy(&line));
                    line.clear();
                }
            };
            let _ = tokio::time::timeout(limit, read).await;
        }
        let _ = child.kill().await;
        lines
    }

    /// `command` must already be quoted.
    pub async fn shell(&self, serial: &str, command: &str) -> Result<String, String> {
        self.exec(Some(serial), &["shell", command]).await
    }

    async fn prop(&self, serial: &str, key: &'static str) -> Option<String> {
        let id = (serial.to_string(), key);
        if let Some(v) = self.props.lock().unwrap().get(&id) {
            return Some(v.clone());
        }
        let v = self.shell(serial, &format!("getprop {key}")).await.ok()?.trim().to_string();
        if v.is_empty() || v == "unknown" {
            return None;
        }
        self.props.lock().unwrap().insert(id, v.clone());
        Some(v)
    }

    /// What a listed connection said its hardware serial was; `devices` has asked by the time anyone needs it.
    pub fn known_hardware(&self, serial: &str) -> Option<String> {
        self.props.lock().unwrap().get(&(serial.to_string(), "ro.serialno")).cloned()
    }

    /// Drops what is remembered about a connection that may lead to another phone now.
    pub fn forget(&self, serial: &str) {
        self.props.lock().unwrap().retain(|(s, _), _| s != serial);
    }

    /// Asked fresh every time, never cached: another phone may be using this connection by now.
    pub async fn hardware_serial(&self, serial: &str) -> Result<String, String> {
        Ok(self.shell(serial, "getprop ro.serialno").await?.trim().to_string())
    }

    pub async fn model(&self, serial: &str) -> String {
        self.prop(serial, "ro.product.model").await.unwrap_or_else(|| serial.to_string())
    }

    /// Usable phones (one entry per physical phone) and rows adb sees but cannot use yet.
    pub async fn devices(&self) -> Result<(Vec<DeviceRow>, Vec<DeviceRow>), String> {
        let ejected = self.ejected.lock().unwrap().clone();
        let rows = parse_devices(&self.exec(None, &["devices"]).await?);
        let (online, issues): (Vec<_>, Vec<_>) =
            rows.into_iter().filter(|r| !ejected.contains(&r.serial)).partition(|r| r.state == "device");
        let mut hw = HashMap::new();
        for d in &online {
            if let Some(h) = self.prop(&d.serial, "ro.serialno").await {
                hw.insert(d.serial.clone(), h);
            }
        }
        let active = self.active.lock().unwrap().clone();
        let found = dedupe_by_hardware(online, active.as_deref(), |s| hw.get(s).cloned().unwrap_or_else(|| s.to_string()));
        Ok((found, issues))
    }

    pub async fn list(&self, serial: &str, dir: &str) -> Result<Vec<FileNode>, String> {
        let out = self.shell(serial, &format!("ls -la --color=never {}", sh_quote(dir)?)).await?;
        Ok(parse_ls_la(&out, dir))
    }

    pub async fn storage(&self, serial: &str) -> Result<Storage, String> {
        let out = self.shell(serial, "df -k /sdcard").await?;
        let line = out.lines().find(|l| !l.trim().is_empty() && !l.starts_with("Filesystem")).ok_or("Could not read storage")?;
        let kb: Vec<u64> = line.split_whitespace().skip(1).take(3).filter_map(|v| v.parse().ok()).collect();
        match kb[..] {
            [total, used, free] => Ok(Storage { total: total * 1024, used: used * 1024, free: free * 1024 }),
            _ => Err("Could not read storage".into()),
        }
    }

    pub async fn battery(&self, serial: &str) -> i64 {
        let out = self.shell(serial, "dumpsys battery").await.unwrap_or_default();
        out.lines().find_map(|l| l.trim().strip_prefix("level:")?.trim().parse().ok()).unwrap_or(-1)
    }

    pub async fn dir_size(&self, serial: &str, path: &str) -> Option<u64> {
        let out = self.shell(serial, &format!("du -sk {}", sh_quote(path).ok()?)).await.ok()?;
        out.split_whitespace().next()?.parse::<u64>().ok().map(|kb| kb * 1024)
    }

    /// None when nothing is there; an error when something other than a file is.
    pub async fn stat_file(&self, serial: &str, path: &str) -> Result<Option<RemoteStat>, String> {
        let out = match self.shell(serial, &format!("stat -c '%F|%s|%Y' {}", sh_quote(path)?)).await {
            Ok(out) => out,
            Err(e) if is_missing(&e) => return Ok(None),
            Err(e) => return Err(e),
        };
        let f: Vec<&str> = out.trim().split('|').collect();
        match f[..] {
            [kind, size, mtime] if kind.contains("regular") => {
                Ok(Some((size.parse().map_err(|_| "Could not read the file size")?, mtime.parse().unwrap_or(0))))
            }
            [_, _, _] => Err("There is a folder or special file at that path".into()),
            _ => Err("Could not read the file's details".into()),
        }
    }

    /// SHA-256 as the phone reads the file. Through stdin, because the tool escapes some names when it prints them.
    pub async fn sha256(&self, serial: &str, path: &str) -> Result<String, String> {
        let p = sh_quote(path)?;
        let command = format!("if command -v sha256sum >/dev/null; then sha256sum < {p}; else toybox sha256sum < {p}; fi");
        let out = self.exec_for(HASH, Some(serial), &["shell", &command]).await?;
        parse_digest(&out).ok_or_else(|| "The phone gave no usable checksum".into())
    }

    // --- changes on the phone -------------------------------------------------------

    pub async fn delete(&self, serial: &str, path: &str) -> Result<(), String> {
        if is_protected(path) {
            return Err("Refusing to delete a storage root".into());
        }
        self.slow(serial, &format!("rm -rf {}", sh_quote(path)?)).await
    }

    pub async fn mkdir(&self, serial: &str, path: &str) -> Result<(), String> {
        let name = split_remote(path).1;
        self.slow(serial, &format!("mkdir {}", sh_quote(path)?)).await.map_err(|e| match e.contains("File exists") {
            true => format!("\"{name}\" already exists"),
            false => explain_name_error(e, name),
        })
    }

    /// Within one folder, and never onto a name that is taken.
    pub async fn rename(&self, serial: &str, from: &str, to: &str) -> Result<(), String> {
        if is_protected(from) || is_protected(to) {
            return Err("Refusing to rename a storage root".into());
        }
        let ((from_dir, old), (to_dir, new)) = (split_remote(from), split_remote(to));
        if from_dir != to_dir {
            return Err("Rename cannot change folders; use move".into());
        }
        if new.is_empty() || new == "." {
            return Err("Invalid name".into());
        }
        if old == new {
            return Ok(());
        }
        // Shared storage ignores case, so `mv a A` reports success and changes nothing. Go through a free name.
        if old.to_lowercase() == new.to_lowercase() {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
            let between = format!("{}/.droidwire-rename-{nanos}", from_dir.trim_end_matches('/'));
            if self.move_no_clobber(serial, from, &between).await? != Moved::Yes {
                return Err(format!("\"{old}\" could not be renamed"));
            }
            let problem = match self.move_no_clobber(serial, &between, to).await {
                Ok(Moved::Yes) => return Ok(()),
                Ok(Moved::TargetExists) => format!("\"{new}\" already exists"),
                Err(e) => explain_name_error(e, new),
            };
            return match self.move_no_clobber(serial, &between, from).await {
                Ok(Moved::Yes) => Err(problem),
                _ => Err(format!("{problem}. The file is kept on the phone as {between}")),
            };
        }
        match self.move_no_clobber(serial, from, to).await.map_err(|e| explain_name_error(e, new))? {
            Moved::Yes => Ok(()),
            Moved::TargetExists => Err(format!("\"{new}\" already exists")),
        }
    }

    /// Move or copy to a full path. The screens have already asked about replacing a file, but an existing folder would
    /// silently receive the item inside it, so that is refused.
    pub async fn relocate(&self, serial: &str, verb: &str, from: &str, to: &str) -> Result<(), String> {
        if is_protected(to) || (verb == "mv" && is_protected(from)) {
            return Err("Refusing to change a storage root".into());
        }
        let name = split_remote(to).1;
        let inside = format!("{}/", from.trim_end_matches('/'));
        if to == from || to.starts_with(&inside) {
            return Err(format!("\"{name}\" cannot go into itself"));
        }
        let (f, t) = (sh_quote(from)?, sh_quote(to)?);
        self.slow(serial, &format!("if [ -d {t} ]; then echo DW_FOLDER_EXISTS >&2; exit 1; fi; {verb} {f} {t}")).await.map_err(|e| {
            match e.contains("DW_FOLDER_EXISTS") {
                true => format!("A folder named \"{name}\" already exists there. Rename one of them first."),
                false => explain_name_error(e, name),
            }
        })
    }

    async fn slow(&self, serial: &str, command: &str) -> Result<(), String> {
        self.exec_for(SLOW, Some(serial), &["shell", command]).await.map(|_| ())
    }

    pub async fn remove_file(&self, serial: &str, path: &str) {
        if let Ok(p) = sh_quote(path) {
            let _ = self.shell(serial, &format!("rm -f {p}")).await;
        }
    }

    /// `mv -n` skips silently when the target exists, so the outcome is read from whether the source is still there.
    pub async fn move_no_clobber(&self, serial: &str, from: &str, to: &str) -> Result<Moved, String> {
        let (f, t) = (sh_quote(from)?, sh_quote(to)?);
        // -T: an existing folder is a clash, not a place to put the file
        let out = self
            .exec_for(SLOW, Some(serial), &["shell", &format!("mv -nT {f} {t} 2>&1; echo \"rc=$?\"; if [ -e {f} ]; then echo SRC_STILL; else echo SRC_GONE; fi")])
            .await?;
        match (out.contains("rc=0"), out.contains("SRC_GONE")) {
            (true, true) => Ok(Moved::Yes),
            (true, false) => Ok(Moved::TargetExists),
            _ => Err(out.lines().filter(|l| !l.starts_with("rc=") && !l.starts_with("SRC_")).collect::<Vec<_>>().join("\n")),
        }
    }

    /// Whether this phone's `mv` can refuse to overwrite. Reads its help text; changes nothing.
    pub async fn can_move_safely(&self, serial: &str) -> bool {
        let help = self.shell(serial, "mv --help 2>&1; true").await.unwrap_or_default();
        let has = |flag: &str| help.lines().any(|l| l.trim_start().starts_with(flag));
        has("-n") && has("-T")
    }

    // --- looking around ---------------------------------------------------------------

    pub async fn find(&self, serial: &str, dir: &str, query: &str) -> Result<Vec<FileNode>, String> {
        let pattern = sh_quote(&format!("*{}*", escape_glob(query)))?;
        let command = format!(
            "find {} -maxdepth 8 -iname {pattern} -exec stat -c '%n|%F|%s|%Y' {{}} + 2>/dev/null | head -n {MAX_FOUND}",
            sh_quote(dir)?
        );
        Ok(parse_find(&self.exec_for(SLOW, Some(serial), &["shell", &command]).await?))
    }

    pub async fn permissions(&self, serial: &str, path: &str) -> Option<(String, String, String)> {
        let out = self.shell(serial, &format!("stat -c '%A|%a|%y' {}", sh_quote(path).ok()?)).await.ok()?;
        let f: Vec<&str> = out.trim().split('|').collect();
        match f[..] {
            [perms, octal, modified] => Some((perms.into(), octal.into(), modified.chars().take(19).collect())),
            _ => None,
        }
    }

    pub async fn du_children(&self, serial: &str, dir: &str) -> Result<(Vec<DuEntry>, u64), String> {
        let command = format!("du -d 1 -k {} 2>/dev/null; true", sh_quote(dir)?);
        Ok(parse_du(&self.exec_for(SLOW, Some(serial), &["shell", &command]).await?, dir))
    }

    // --- transfers ----------------------------------------------------------------------

    /// Pulls one file to `dest`, reporting bytes on disk. Firing `cancel` kills adb.
    pub async fn pull(
        &self,
        serial: &str,
        remote: &str,
        dest: &Path,
        cancel: &mut oneshot::Receiver<()>,
        mut progress: impl FnMut(u64),
    ) -> Result<(), String> {
        let args = ["pull".as_ref(), remote.as_ref(), dest.as_os_str()];
        self.transfer(serial, &args, cancel, || {
            if let Ok(m) = std::fs::metadata(dest) {
                progress(m.len())
            }
        })
        .await
    }

    /// Pushes one file, reporting the bytes the phone holds so far (adb prints no progress without a terminal).
    pub async fn push(
        &self,
        serial: &str,
        local: &Path,
        remote: &str,
        cancel: &mut oneshot::Receiver<()>,
        mut progress: impl FnMut(u64),
    ) -> Result<(), String> {
        let args = ["push".as_ref(), local.as_os_str(), remote.as_ref()];
        let watch = async {
            loop {
                tokio::time::sleep(Duration::from_millis(400)).await;
                if let Ok(Some((size, _))) = self.stat_file(serial, remote).await {
                    progress(size);
                }
            }
        };
        tokio::select! {
            done = self.transfer(serial, &args, cancel, || {}) => done,
            () = watch => unreachable!("the watcher never finishes"),
        }
    }

    async fn transfer(&self, serial: &str, args: &[&OsStr], cancel: &mut oneshot::Receiver<()>, tick: impl FnMut()) -> Result<(), String> {
        let mut cmd = Command::new(&self.bin);
        cmd.args(["-s", serial]).args(args);
        match self.run_child(cmd, cancel, tick).await? {
            None => Ok(()),
            Some(said) => {
                let said = meaningful_output(&said);
                Err(if said.is_empty() { CONNECTION_LOST.into() } else { said })
            }
        }
    }

    /// Runs a program that ends with the app. None on success, otherwise what it wrote to stderr.
    pub async fn run_child(&self, mut cmd: Command, cancel: &mut oneshot::Receiver<()>, mut tick_fn: impl FnMut()) -> Result<Option<String>, String> {
        let mut child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Could not run {}: {e}", cmd.as_std().get_program().to_string_lossy()))?;
        let pid = child.id();
        if let Some(p) = pid {
            self.children.lock().unwrap().insert(p);
        }
        let mut pipe = child.stderr.take();
        let stderr = tauri::async_runtime::spawn(async move {
            let mut buf = Vec::new();
            if let Some(p) = pipe.as_mut() {
                let _ = p.read_to_end(&mut buf).await;
            }
            String::from_utf8_lossy(&buf).into_owned()
        });
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        let status = loop {
            tokio::select! {
                s = child.wait() => break s.map_err(|e| e.to_string()),
                _ = &mut *cancel => {
                    let _ = child.kill().await;
                    break Err(CANCELLED.into());
                }
                _ = tick.tick() => tick_fn(),
            }
        };
        if let Some(p) = pid {
            self.children.lock().unwrap().remove(&p);
        }
        Ok(if status?.success() { None } else { Some(stderr.await.unwrap_or_default()) })
    }

    pub async fn is_dir(&self, serial: &str, path: &str) -> Result<bool, String> {
        Ok(self.shell(serial, &format!("[ -d {} ] && echo yes || echo no", sh_quote(path)?)).await?.trim() == "yes")
    }

    /// Pulls a folder into `parent`, which must exist, as `parent/<name of the folder>`.
    pub async fn pull_tree(
        &self,
        serial: &str,
        remote: &str,
        parent: &Path,
        cancel: &mut oneshot::Receiver<()>,
        mut progress: impl FnMut(u64),
    ) -> Result<(), String> {
        let mut looked = Instant::now();
        self.transfer(serial, &["pull".as_ref(), remote.as_ref(), parent.as_os_str()], cancel, || {
            if looked.elapsed() >= Duration::from_secs(1) {
                progress(tree_size(parent));
                looked = Instant::now();
            }
        })
        .await
    }

    /// Quit path: remove an upload's partial file without waiting long for a phone that may be gone.
    pub fn remove_file_blocking(&self, serial: &str, path: &str) {
        let Ok(p) = sh_quote(path) else { return };
        let Ok(mut child) = std::process::Command::new(&self.bin)
            .args(["-s", serial, "shell", &format!("rm -f {p}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return;
        };
        for _ in 0..30 {
            if !matches!(child.try_wait(), Ok(None)) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
    }

    pub fn kill_children(&self) {
        for pid in self.children.lock().unwrap().drain() {
            // SAFETY: plain kill(2) on a child this process spawned and has not reaped yet.
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        }
    }
}

#[cfg(test)]
impl Adb {
    pub fn children_empty(&self) -> bool {
        self.children.lock().unwrap().is_empty()
    }
}
