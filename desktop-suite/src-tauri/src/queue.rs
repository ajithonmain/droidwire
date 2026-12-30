//! The transfer queue: at most three at once, pause, cancel, and publishing that never overwrites by accident.
//! Every transfer is a saved job (store.rs) from the moment it is queued. A state is saved before the step it describes,
//! so whatever a crash leaves behind can be judged at the next launch. Rules: ../../docs/F7-DESIGN.md.

use crate::adb::{Adb, Moved, CANCELLED, CONNECTION_LOST};
use crate::checksum::{self, hash_file, Unhashed};
use crate::parse::{is_missing, name_problem, split_remote};
use crate::store::{Check, Code, Kind, Outcome, Phase, Print, Record, Stamp, State, Store};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::oneshot;

const MAX_ACTIVE: usize = 3;
const SPACE_MARGIN: u64 = 1024 * 1024;
const ORPHAN_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceContext {
    pub transport: String,
    pub serial: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Active,
    Paused,
    Cancelling,
    Done,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub id: String,
    pub file_name: String,
    pub file_path: String,
    pub direction: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub speed_bps: f64,
    pub status: Status,
    pub device: DeviceContext,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<Code>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    /// Copied; the checksums are being made.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub checking: bool,
    /// Finished, and both the copy and the published file had the checksum of the original.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub checksum_verified: bool,
}

/// A saved job as the screens see it (`JobSummary` in ../src/shared/types.ts).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    kind: Kind,
    state: State,
    device_transport: String,
    device_label: String,
    device_identified: bool,
    device_connected: bool,
    source_path: String,
    dest_path: String,
    file_name: String,
    bytes_total: u64,
    bytes_done: u64,
    attempts: u32,
    failure_code: Option<Code>,
    failure_message: Option<String>,
    verify: String,
    created_at: i64,
    updated_at: i64,
    needs_confirm: Option<&'static str>,
    tracked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    retained_original: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checksum: Option<checksum::Summary>,
}

/// `JobRecheckResult` in ../src/shared/types.ts.
#[derive(Debug, Serialize)]
pub struct Recheck {
    pub status: &'static str,
    message: Option<&'static str>,
    summary: Option<Summary>,
}

#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestartOptions {
    pub accept_source_change: bool,
    pub accept_dest_change: bool,
}

struct Entry {
    view: View,
    /// False until the job is saved; nothing starts before that.
    ready: bool,
    cancel: Option<oneshot::Sender<()>>,
    pausing: bool,
    resume_after_pause: bool,
}

pub enum Event<'a> {
    Snapshot(&'a [View]),
    Progress(&'a View),
    /// A re-check started or ended: the saved jobs changed, the queue did not.
    Jobs,
}

type Sink = Box<dyn Fn(Event) + Send + Sync>;

pub struct Queue {
    pub adb: Arc<Adb>,
    pub store: Store,
    /// Newest first, the order the screens show.
    entries: Mutex<Vec<Entry>>,
    /// Mac files whose upload completed, as they were then. Only these may be deleted by "move to phone".
    uploaded: Mutex<HashMap<PathBuf, FileId>>,
    /// Saved jobs whose kept file is being checked again. Nothing else may touch them meanwhile.
    rechecking: Mutex<HashSet<String>>,
    closed: AtomicBool,
    /// The user's setting: single files queued from now on get a checksum. A saved job keeps what it was queued with.
    pub check_new: AtomicBool,
    sink: Sink,
}

/// Marks a job as being checked again, for as long as this lives.
struct Rechecking<'a>(&'a Queue, &'a str);

impl<'a> Rechecking<'a> {
    fn start(queue: &'a Queue, id: &'a str) -> Result<Self, String> {
        if !queue.rechecking.lock().unwrap().insert(id.into()) {
            return Err(RECHECKING.into());
        }
        (queue.sink)(Event::Jobs);
        Ok(Rechecking(queue, id))
    }
}

impl Drop for Rechecking<'_> {
    fn drop(&mut self) {
        self.0.rechecking.lock().unwrap().remove(self.1);
        (self.0.sink)(Event::Jobs);
    }
}

/// Exact identity of a Mac file: device, inode, size, modification time in seconds and nanoseconds.
pub type FileId = (u64, u64, u64, i64, i64);

pub fn file_id(p: &Path) -> Option<FileId> {
    std::fs::symlink_metadata(p).ok().map(|m| (m.dev(), m.ino(), m.size(), m.mtime(), m.mtime_nsec()))
}

/// Like `file_id`, but of the file itself when the user picked a symbolic link.
pub fn source_id(p: &Path) -> Option<FileId> {
    let real = std::fs::canonicalize(p).ok()?;
    real.is_file().then(|| file_id(&real)).flatten()
}

pub fn file_print(id: FileId) -> Print {
    (id.2, id.3)
}

/// Where the saves of an opened file go: the phone it came from, and what must still be there.
#[derive(Debug, Clone)]
pub struct EditTarget {
    device_id: Option<String>,
    device_label: String,
    pub expected: Option<Print>,
}

fn nanos(id: FileId) -> i128 {
    id.3 as i128 * 1_000_000_000 + id.4 as i128
}

/// Stored in the database, so the format must stay the same.
fn publish_proof(p: &Path) -> Option<String> {
    file_id(p).filter(|_| !p.is_symlink() && p.is_file()).map(proof_of)
}

fn proof_of(id: FileId) -> String {
    format!("{}:{}:{}:{}", id.0, id.1, id.2, nanos(id))
}

fn local_stamp(id: FileId) -> Stamp {
    (id.2, (nanos(id) / 1_000_000) as i64)
}

fn phone_stamp(p: Print) -> Stamp {
    (p.0, p.1 * 1000)
}

/// For decisions that must outlive a restart of the Mac: macOS may number a disk differently after one.
fn lasting_proof(id: FileId) -> String {
    format!("{}:{}:{}", id.1, id.2, nanos(id))
}

fn matches_saved(id: FileId, print: Option<Print>, proof: Option<&String>) -> bool {
    match proof {
        Some(p) => *p == lasting_proof(id),
        None => print == Some((id.2, id.3)),
    }
}

/// Why an attempt stopped.
#[derive(Debug)]
struct Fail {
    code: Code,
    detail: String,
}

fn fail<T>(code: Code) -> Result<T, Fail> {
    Err(Fail { code, detail: String::new() })
}

/// A lost phone is "interrupted" (nothing is wrong with the data); everything else is "failed".
fn classify(message: &str) -> Code {
    let m = message.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| m.contains(w));
    if message == CANCELLED {
        Code::Cancelled
    } else if message == CONNECTION_LOST {
        Code::Disconnected
    } else if has(&["no space left", "disk full", "not enough space", "insufficient storage", "quota exceeded"]) {
        Code::NoSpace
    } else if (m.contains("device") && m.contains("not found"))
        || has(&[
            "no devices/emulators", "device offline", "error: closed", "protocol fault", "no such device", "disconnected", "unauthorized",
            "failed to read copy response", "-byte write failed", "connection reset", "broken pipe", "cannot connect to daemon",
        ])
        || m.ends_with("eof")
    {
        Code::Disconnected
    } else if message.starts_with("Could not run ") {
        Code::Unknown
    } else if is_missing(message) {
        Code::SourceMissing
    } else {
        Code::Unknown
    }
}

impl From<String> for Fail {
    fn from(detail: String) -> Self {
        let code = classify(&detail);
        // For these the plain sentence says it all
        let detail = if matches!(code, Code::Disconnected | Code::NoSpace) { String::new() } else { detail };
        Fail { code, detail }
    }
}

/// One name per attempt: an adb orphaned by a crash may still write to, or delete, the name an earlier attempt used.
/// The real file name is left out, because a long one plus a suffix would not fit.
fn part_name(id: &str, attempt: u32) -> String {
    format!(".droidwire-{id}-a{attempt}.part")
}

fn aside_name(id: &str, attempt: u32) -> String {
    format!(".droidwire-replaced-{id}-{attempt}")
}

/// `name` in the folder of `path`, on either side.
fn beside(path: &str, name: &str) -> String {
    format!("{}/{name}", split_remote(path).0.trim_end_matches('/'))
}

/// Renames without ever replacing: false when something is already at `to`.
pub fn move_exclusive(from: &Path, to: &Path) -> std::io::Result<bool> {
    let c = |p: &Path| CString::new(p.as_os_str().as_bytes()).map_err(std::io::Error::other);
    let (a, b) = (c(from)?, c(to)?);
    // SAFETY: both pointers are valid NUL-terminated paths for the duration of the call.
    if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_EXCL) } == 0 {
        return Ok(true);
    }
    match std::io::Error::last_os_error() {
        e if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        e => Err(e),
    }
}

fn free_bytes(dir: &Path) -> Option<u64> {
    let path = CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: an all-zero statvfs is a valid value, and the call only writes to it.
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    (unsafe { libc::statvfs(path.as_ptr(), &mut s) } == 0).then(|| s.f_bavail as u64 * s.f_frsize)
}

/// Cheap phones share placeholder serials, which identify nobody.
fn identity(raw: &str) -> Option<String> {
    const PLACEHOLDERS: [&str; 15] = [
        "unknown", "null", "none", "undefined", "android", "default", "0123456789abcdef", "1234567890abcdef", "abcdef0123456789",
        "0123456789", "1234567890", "0000000000000000", "1234567890123456", "emulator", "to be filled by o.e.m.",
    ];
    let s = raw.trim();
    let first = s.chars().next()?;
    let usable = s.len() >= 6 && !PLACEHOLDERS.contains(&s.to_lowercase().as_str()) && !s.chars().all(|c| c == first);
    usable.then(|| format!("adb:hw:{s}"))
}

const KEPT_MAC: &str = "Your original is kept as ";
const KEPT_PHONE: &str = "Your original is kept on the phone as ";
const RECHECKING: &str = "The saved file of this transfer is being checked. Wait until that has finished.";
const KEPT_COPY: &str = "The file this transfer saved is still in place, but its last check did not finish. Use Check again instead: it needs no phone.";
const MAC_UNREADABLE: &str = "the Mac could not read the file back";
const PHONE_UNREADABLE: &str = "the phone could not make a checksum";

impl Queue {
    pub fn new(adb: Arc<Adb>, store: Store, sink: Sink) -> Arc<Self> {
        Arc::new(Queue { adb, store, entries: Mutex::default(), uploaded: Mutex::default(), rechecking: Mutex::default(), closed: AtomicBool::new(false), check_new: AtomicBool::new(false), sink })
    }

    pub fn snapshot(&self) -> Vec<View> {
        self.entries.lock().unwrap().iter().map(|e| e.view.clone()).collect()
    }

    fn emit(&self) {
        (self.sink)(Event::Snapshot(&self.snapshot()));
    }

    /// Runs `f` on one entry; unknown ids are ignored because the transfer may have just been dismissed.
    fn with(&self, id: &str, f: impl FnOnce(&mut Entry)) {
        if let Some(e) = self.entries.lock().unwrap().iter_mut().find(|e| e.view.id == id) {
            f(e)
        }
    }

    fn has(&self, id: &str) -> bool {
        self.entries.lock().unwrap().iter().any(|e| e.view.id == id)
    }

    // --- entering the queue ------------------------------------------------------------

    pub async fn download(self: &Arc<Self>, id: &str, remote: &str, dest: PathBuf, device: DeviceContext) -> Result<(), String> {
        let dest_text = dest.to_str().ok_or("The download folder has a name that cannot be saved")?;
        self.enqueue(Record::new(id, Kind::Pull, &device.serial, remote.into(), dest_text.into()), device).await
    }

    /// A folder, as one zip file on the Mac.
    pub async fn download_folder(self: &Arc<Self>, id: &str, remote: &str, dest: PathBuf, device: DeviceContext) -> Result<(), String> {
        let dest_text = dest.to_str().ok_or("The download folder has a name that cannot be saved")?;
        let remote = remote.trim_end_matches('/');
        if remote.is_empty() {
            return Err("Cannot zip the storage root".into());
        }
        self.enqueue(Record::new(id, Kind::ZipPull, &device.serial, remote.into(), dest_text.into()), device).await
    }

    pub async fn upload(self: &Arc<Self>, id: &str, local: PathBuf, remote: &str, device: DeviceContext) -> Result<(), String> {
        if let Some(problem) = name_problem(split_remote(remote).1) {
            return Err(problem);
        }
        if !std::fs::metadata(&local).map_err(|e| e.to_string())?.is_file() {
            return Err("Only files can be uploaded, not folders".into());
        }
        let source = source_id(&local).ok_or("The file could not be read")?;
        let local = local.to_str().ok_or("The file has a name that cannot be saved")?;
        let mut rec = Record::new(id, Kind::Push, &device.serial, local.into(), remote.into());
        (rec.source, rec.source_proof, rec.bytes_total) = (Some((source.2, source.3)), Some(lasting_proof(source)), source.2);
        self.enqueue(rec, device).await
    }

    /// A folder has no checksum of its own to compare its zip with, so only single files are checked.
    /// Best effort: a copy that differs always fails, but a phone without a checksum tool can still be used.
    fn policy(&self, kind: Kind) -> String {
        if kind != Kind::ZipPull && self.check_new.load(Ordering::SeqCst) { "best-effort" } else { "off" }.into()
    }

    pub async fn edit_target(&self, serial: &str, now: Print) -> Result<EditTarget, String> {
        let device_id = identity(&self.adb.hardware_serial(serial).await?);
        Ok(EditTarget { device_id, device_label: self.adb.model(serial).await, expected: Some(now) })
    }

    /// Queues a save of an opened file. Asks the phone nothing, so a save made while it is away is recorded as well.
    pub fn upload_edit(self: &Arc<Self>, id: &str, local: &Path, remote: &str, serial: &str, to: EditTarget) -> Result<(), String> {
        let source = source_id(local).ok_or("The file could not be read")?;
        let mut rec = Record::new(id, Kind::Push, serial, local.to_str().ok_or("The file has a name that cannot be saved")?.into(), remote.into());
        (rec.source, rec.source_proof, rec.bytes_total) = (Some(file_print(source)), Some(lasting_proof(source)), source.2);
        (rec.device_id, rec.device_label, rec.dest) = (to.device_id, to.device_label, to.expected);
        rec.policy = self.policy(rec.kind);
        self.store.insert(&rec)?;
        self.insert_entry(&rec, DeviceContext { transport: "adb".into(), serial: serial.into() }, true)?;
        self.pump();
        Ok(())
    }

    /// Waits until a job ends. Gives what was sent, or why it was not.
    pub async fn outcome(&self, id: &str) -> Result<Print, (Code, String)> {
        loop {
            match self.store.get(id) {
                None => return Err((Code::Cancelled, "The transfer was dismissed".into())),
                Some(r) if r.state == State::Completed => return Ok(r.source.unwrap_or((r.bytes_total, 0))),
                Some(r) if r.state == State::Queued || r.state.is_live() => tokio::time::sleep(Duration::from_millis(150)).await,
                Some(r) => return Err((r.code.unwrap_or(Code::Unknown), r.message.unwrap_or_default())),
            }
        }
    }

    fn insert_entry(&self, rec: &Record, device: DeviceContext, ready: bool) -> Result<(), String> {
        let mut entries = self.entries.lock().unwrap();
        if entries.iter().any(|e| e.view.id == rec.id) {
            return Err(format!("Transfer {} is already queued", rec.id));
        }
        let up = rec.is_upload();
        let view = View {
            id: rec.id.clone(),
            file_name: split_remote(&rec.dest_path).1.into(),
            file_path: if up { &rec.dest_path } else { &rec.source_path }.clone(),
            direction: if up { "upload" } else { "download" },
            kind: (!up).then_some(if rec.kind == Kind::ZipPull { "folder" } else { "file" }),
            total_bytes: rec.bytes_total,
            transferred_bytes: 0,
            speed_bps: 0.0,
            status: Status::Pending,
            device,
            error: None,
            failure_code: None,
            local_path: None,
            checking: false,
            checksum_verified: false,
        };
        entries.insert(0, Entry { view, ready, cancel: None, pausing: false, resume_after_pause: false });
        Ok(())
    }

    /// Shows the transfer at once, then saves it with the phone's identity and what is at its destination right now.
    async fn enqueue(self: &Arc<Self>, mut rec: Record, device: DeviceContext) -> Result<(), String> {
        rec.policy = self.policy(rec.kind);
        self.insert_entry(&rec, device.clone(), false)?;
        self.emit();
        let id = rec.id.clone();
        let saved = async {
            rec.device_id = identity(&self.adb.hardware_serial(&device.serial).await?);
            rec.device_label = self.adb.model(&device.serial).await;
            (rec.dest, rec.dest_proof) = self.look_at_dest(&rec, &device.serial).await?;
            self.store.insert(&rec)
        }
        .await;
        if let Err(e) = saved {
            self.with(&id, |entry| (entry.view.status, entry.view.error) = (Status::Error, Some(e.clone())));
            self.emit();
            return Err(e);
        }
        let mut wanted = false;
        self.with(&id, |e| {
            e.ready = true;
            wanted = matches!(e.view.status, Status::Pending | Status::Paused);
        });
        if !wanted {
            self.cancel_saved(&id); // cancelled or dismissed while it was being saved
        }
        self.pump();
        Ok(())
    }

    async fn look_at_dest(&self, rec: &Record, serial: &str) -> Result<(Option<Print>, Option<String>), String> {
        if rec.is_upload() {
            return Ok((self.adb.stat_file(serial, &rec.dest_path).await?, None));
        }
        let path = Path::new(&rec.dest_path);
        match file_id(path) {
            None => Ok((None, None)),
            Some(_) if !path.is_file() => Err("There is a folder or special file at that path".into()),
            Some(id) => Ok((Some((id.2, id.3)), Some(lasting_proof(id)))),
        }
    }

    // --- scheduling --------------------------------------------------------------------

    /// Starts the oldest waiting transfers while there is room.
    fn pump(self: &Arc<Self>) {
        let mut start = Vec::new();
        if !self.closed.load(Ordering::SeqCst) {
            let mut entries = self.entries.lock().unwrap();
            let mut room = MAX_ACTIVE.saturating_sub(entries.iter().filter(|e| e.cancel.is_some()).count());
            for e in entries.iter_mut().rev().filter(|e| e.ready && e.view.status == Status::Pending) {
                if room == 0 {
                    break;
                }
                room -= 1;
                let (tx, rx) = oneshot::channel();
                e.cancel = Some(tx);
                e.view.status = Status::Active;
                (e.view.error, e.view.failure_code, e.view.transferred_bytes) = (None, None, 0);
                start.push((e.view.id.clone(), e.view.device.serial.clone(), rx));
            }
        }
        self.emit();
        for (id, serial, rx) in start {
            let q = self.clone();
            tauri::async_runtime::spawn(async move {
                let result = q.run(&id, &serial, rx).await;
                q.finish(&id, result);
                q.pump();
            });
        }
    }

    /// One attempt. Transfer problems are recorded in the job; an error means the job itself could not be saved.
    async fn run(&self, id: &str, serial: &str, cancel: oneshot::Receiver<()>) -> Result<Record, String> {
        let old = self.store.get(id).ok_or("The saved transfer is missing")?;
        let n = old.attempts + 1;
        let temp = beside(&old.dest_path, &part_name(id, n));
        self.store.change(id, |r| {
            r.go(State::Running)?;
            (r.attempts, r.conn) = (n, serial.into());
            (r.publish_proof, r.code, r.message, r.bytes_done) = (None, None, None, 0);
            Ok(())
        })?;
        let Err(mut problem) = self.attempt(id, n, serial, &temp, cancel).await else {
            return self.store.get(id).ok_or_else(|| "The saved transfer is missing".into());
        };
        if old.is_upload() && problem.code == Code::SourceMissing && !problem.detail.is_empty() {
            // The phone said "no such file" while receiving: that is about the folder there, not the Mac file
            problem = Fail { code: Code::Io, detail: "The folder on the phone no longer exists".into() };
        }
        // An attempt stopped by the first checks wrote nothing, and may be talking to the wrong phone
        let started = self.store.get(id).is_some_and(|r| r.temp_path.as_ref() == Some(&temp));
        if started && old.is_upload() {
            self.adb.remove_file(serial, &temp).await;
        } else if started {
            remove_local(Path::new(&temp));
        }
        self.store.change(id, |r| {
            // Quitting has already recorded what happened
            if r.attempts != n || !r.state.is_live() {
                return Ok(());
            }
            let to = problem.code.state();
            // A cancel that lands during publishing is a failure of that attempt, never "cancelled"
            r.go(if r.state == State::Finalizing && to == State::Cancelled { State::Failed } else { to })?;
            let mut message = problem.code.text(&problem.detail);
            if let Some(kept) = r.backup_path.as_ref().filter(|b| !message.contains(b.as_str())) {
                message = format!("{message}. {}{kept}", if r.is_upload() { KEPT_PHONE } else { KEPT_MAC });
            }
            (r.code, r.message, r.finished_at) = (Some(problem.code), Some(message), Some(crate::store::now_ms()));
            Ok(())
        })
    }

    async fn attempt(&self, id: &str, n: u32, serial: &str, temp: &str, mut cancel: oneshot::Receiver<()>) -> Result<(), Fail> {
        let rec = self.store.get(id).ok_or("The saved transfer is missing".to_string())?;
        if rec.is_checked() && rec.kind == Kind::ZipPull {
            return Err(Fail { code: Code::Unknown, detail: "A folder download cannot be checked with a checksum".into() });
        }
        let (up, zip) = (rec.is_upload(), rec.kind == Kind::ZipPull);

        // The right phone? Asked every time: a Wi-Fi address can belong to another phone by now.
        let phone = identity(&self.adb.hardware_serial(serial).await?);
        match &rec.device_id {
            Some(_) if phone != rec.device_id => return fail(Code::DeviceMismatch),
            None if n > 1 => return fail(Code::Unidentified),
            _ => {}
        }

        // The source the user picked? A folder has no single fingerprint: its zip shows it as it is now.
        let local_source = PathBuf::from(&rec.source_path);
        let source = if up || zip { None } else { self.adb.stat_file(serial, &rec.source_path).await? };
        let sent = if up { source_id(&local_source) } else { None };
        let (print, unchanged) = match (source, sent) {
            (Some(p), _) => (Some(p), rec.source.is_none_or(|s| s == p)),
            (_, Some(f)) => (Some((f.2, f.3)), rec.source.is_none() || matches_saved(f, rec.source, rec.source_proof.as_ref())),
            _ if zip && self.adb.is_dir(serial, &rec.source_path).await? => (None, true),
            _ => return fail(Code::SourceMissing),
        };
        if !unchanged {
            return fail(Code::SourceChanged);
        }
        // For a folder this is only an estimate, for progress and free space
        let mut total = match print {
            Some(p) => p.0,
            None => self.adb.dir_size(serial, &rec.source_path).await.unwrap_or(0),
        };
        self.store.change(id, |r| {
            (r.source, r.source_proof, r.bytes_total) = (print, sent.map(lasting_proof), total);
            Ok(())
        })?;

        // A replace interrupted earlier may have left the original parked: put it back before anything else
        if let Some(parked) = &rec.backup_path {
            self.put_back(&rec, serial, parked).await?;
        }
        self.check_dest(&rec, serial).await?;
        // Find out before a long upload, not after
        if up && !self.adb.can_move_safely(serial).await {
            return fail(Code::Unenforceable);
        }
        if !up {
            let folder = Path::new(split_remote(&rec.dest_path).0);
            std::fs::create_dir_all(folder).map_err(io)?;
            // The folder and its zip exist side by side for a moment
            let needed = if zip { total * 2 } else { total } + SPACE_MARGIN;
            if free_bytes(folder).is_some_and(|free| free < needed) {
                let what = if zip { "this folder and its zip" } else { "this file" };
                return Err(Fail { code: Code::NoSpace, detail: format!("The Mac does not have enough free space for {what}") });
            }
        }
        // Only now is the previous attempt's partial file replaced in the record: until here it still had to be found
        match &rec.temp_path {
            Some(t) if up => self.adb.remove_file(serial, t).await,
            Some(t) => remove_local(Path::new(t)),
            None => {}
        }
        self.store.change(id, |r| {
            r.temp_path = Some(temp.into());
            if r.state == State::Running { Ok(()) } else { Err("The transfer was stopped".into()) }
        })?;

        // A folder is worked on inside the temp path, so that one saved path covers the tree and its archive
        let finished = if zip { Path::new(temp).join("archive.zip") } else { PathBuf::from(temp) };
        let copied = if up {
            self.adb.push(serial, &local_source, temp, &mut cancel, self.meter(id, total)).await?;
            self.adb.stat_file(serial, temp).await?.map(|s| s.0)
        } else if zip {
            self.fetch_and_zip(&rec, serial, Path::new(temp), &finished, &mut cancel, self.meter(id, total)).await?;
            let size = file_id(&finished).map(|f| f.2).filter(|size| *size > 0);
            total = size.unwrap_or(total);
            size
        } else {
            self.adb.pull(serial, &rec.source_path, Path::new(temp), &mut cancel, self.meter(id, total)).await?;
            file_id(Path::new(temp)).map(|f| f.2)
        };
        if copied != Some(total) {
            return Err(Fail { code: Code::VerifyFailed, detail: format!("Expected {total} bytes, got {}", copied.unwrap_or(0)) });
        }
        let same = zip || if up { source_id(&local_source) == sent } else { self.adb.stat_file(serial, &rec.source_path).await? == print };
        if !same {
            return fail(Code::SourceChanged);
        }

        let mut staged = if rec.is_checked() { Some(self.check_copy(&rec, serial, temp, print, sent, &mut cancel).await?) } else { None };

        // A photo keeps the day it was taken. Only now: until here the partial file's own age says whether it is a leftover
        if let (false, false, Some((_, taken @ 1..))) = (up, zip, print) {
            let dated = std::fs::File::options().write(true).open(&finished).and_then(|f| f.set_modified(UNIX_EPOCH + Duration::from_secs(taken as u64)));
            // A disk that cannot store the date is no reason to lose the file
            if let (Ok(()), Some(check)) = (dated, staged.as_mut()) {
                check.dest = file_id(&finished).map(local_stamp);
            }
        }

        // Saved before publishing, so a crash in the middle can be told apart from one during the copy. After a quit
        // has marked the job this refuses, and nothing is published.
        let proof = if up { None } else { publish_proof(&finished) };
        let rec = self.store.change_checked(id, staged.as_ref(), |r| {
            r.go(State::Finalizing)?;
            (r.publish_proof, r.bytes_done, r.bytes_total) = (proof, total, total);
            Ok(())
        })?;
        self.check_dest(&rec, serial).await?;
        if up {
            self.publish_remote(&rec, serial, temp).await?;
        } else {
            self.publish_local(&rec, &finished)?;
        }
        let published = if up { self.adb.stat_file(serial, &rec.dest_path).await?.map(|s| s.0) } else { file_id(Path::new(&rec.dest_path)).map(|f| f.2) };
        if published != Some(total) {
            return Err(Fail { code: Code::VerifyFailed, detail: format!("The published file is {} bytes, expected {total}", published.unwrap_or(0)) });
        }
        if zip {
            remove_local(Path::new(temp)); // the pulled folder
        }
        if let Some(staged) = staged {
            // From here a cancel comes too late: the file is in place, and only its check is left
            let last = self.check_published(&rec, serial, &staged).await?;
            let done = self.store.change_checked(id, Some(&last), complete)?;
            self.release(&done, serial).await;
        } else {
            self.store.change(id, complete)?;
        }
        if let Some(sent) = sent {
            self.uploaded.lock().unwrap().insert(local_source, sent);
        }
        Ok(())
    }

    // --- checksums ---------------------------------------------------------------------

    /// Notes a check that stops the job. The reason itself is on the job, so a failure to save this one changes nothing.
    fn refuse(&self, id: &str, check: Check, code: Code, detail: String) -> Fail {
        let _ = self.store.change_checked(id, Some(&check), |_| Ok(()));
        Fail { code, detail }
    }

    /// Compares the finished copy with the original before it gets its real name.
    async fn check_copy(
        &self,
        rec: &Record,
        serial: &str,
        temp: &str,
        print: Option<Print>,
        sent: Option<FileId>,
        cancel: &mut oneshot::Receiver<()>,
    ) -> Result<Check, Fail> {
        self.with(&rec.id, |e| (e.view.checking, e.view.speed_bps) = (true, 0.0));
        self.emit();
        let up = rec.is_upload();
        // The user may have picked a link; the hash itself never follows one
        let (here, there) =
            if up { (std::fs::canonicalize(&rec.source_path).map_err(io)?, temp) } else { (PathBuf::from(temp), rec.source_path.as_str()) };
        let phone_before = self.adb.stat_file(serial, there).await?;
        let both = async { tokio::join!(hash_file(&here), self.adb.sha256(serial, there)) };
        let (mac, phone) = tokio::select! {
            done = both => done,
            _ = &mut *cancel => return fail(Code::Cancelled),
        };
        let phone_after = self.adb.stat_file(serial, there).await?;

        // A digest counts only for a file that is still the one this job is about
        let phone_moved = phone_after.is_none() || phone_after != phone_before || (!up && phone_after != print);
        let mac_moved = match &mac {
            Ok((_, id)) => up && Some(*id) != sent,
            Err(e) => *e == Unhashed::Changed,
        };
        let (source_moved, copy_moved) = if up { (mac_moved, phone_moved) } else { (phone_moved, mac_moved) };
        if source_moved {
            let check = Check::new(Phase::Staging, Outcome::Changed, Some("the source changed during the check"));
            return Err(self.refuse(&rec.id, check, Code::SourceChanged, String::new()));
        }
        if copy_moved {
            let check = Check::new(Phase::Staging, Outcome::Changed, Some("the copy changed during the check"));
            return Err(self.refuse(&rec.id, check, Code::ChecksumMismatch, "The copy changed while it was being checked".into()));
        }
        let phone = match phone {
            Err(e) if matches!(classify(&e), Code::Disconnected | Code::SourceMissing) => return Err(e.into()),
            other => other,
        };
        let (mac, phone) = match (mac, phone) {
            (Ok(mac), Ok(phone)) => (mac, phone),
            (mac, _) => {
                let (outcome, reason) = if mac.is_err() { (Outcome::Failed, MAC_UNREADABLE) } else { (Outcome::Unavailable, PHONE_UNREADABLE) };
                let check = Check::new(Phase::Staging, outcome, Some(reason));
                if rec.policy == "required" {
                    return Err(self.refuse(&rec.id, check, Code::ChecksumUnavailable, format!("Reason: {reason}")));
                }
                return Ok(check);
            }
        };
        let (mac_stamp, phone_stamp) = (Some(local_stamp(mac.1)), phone_after.map(phone_stamp));
        let (source, dest) = if up { (mac_stamp, phone_stamp) } else { (phone_stamp, mac_stamp) };
        if mac.0 != phone {
            let check = Check { source, dest, ..Check::new(Phase::Staging, Outcome::Mismatch, Some("content-mismatch")) };
            return Err(self.refuse(&rec.id, check, Code::ChecksumMismatch, "The contents of the two copies differ".into()));
        }
        Ok(Check { digest: Some(phone), source, dest, ..Check::new(Phase::Staging, Outcome::Verified, None) })
    }

    /// Reads the file under its real name once more. It stays where it is, whatever this finds.
    async fn check_published(&self, rec: &Record, serial: &str, staged: &Check) -> Result<Check, Fail> {
        let Some(wanted) = &staged.digest else {
            return Ok(Check::new(Phase::Published, Outcome::Skipped, Some("no digest of the copy to compare with")));
        };
        let dest = rec.dest_path.as_str();
        let found = if rec.is_upload() {
            let before = self.adb.stat_file(serial, dest).await?;
            let digest = self.adb.sha256(serial, dest).await;
            let after = self.adb.stat_file(serial, dest).await?;
            match digest {
                _ if after.is_none() || after != before => Err((Outcome::Changed, "the file changed during the check")),
                Ok(d) => Ok((d, after.map(phone_stamp))),
                Err(e) if classify(&e) == Code::Disconnected => return Err(e.into()),
                Err(_) => Err((Outcome::Unavailable, PHONE_UNREADABLE)),
            }
        } else {
            match hash_file(Path::new(dest)).await {
                Ok((d, id)) => Ok((d, Some(local_stamp(id)))),
                Err(Unhashed::Changed) => Err((Outcome::Changed, "the file changed during the check")),
                Err(Unhashed::Unreadable) => Err((Outcome::Failed, MAC_UNREADABLE)),
            }
        };
        let kept = format!("The file stays at {dest}");
        match found {
            Ok((d, stamp)) if d == *wanted => {
                Ok(Check { digest: Some(d), source: staged.source, dest: stamp, ..Check::new(Phase::Published, Outcome::Verified, None) })
            }
            Ok((_, stamp)) => {
                let check = Check { source: staged.source, dest: stamp, ..Check::new(Phase::Published, Outcome::Mismatch, Some("content-mismatch")) };
                Err(self.refuse(&rec.id, check, Code::ChecksumMismatch, format!("The published file differs from the checked copy. {kept}")))
            }
            Err((Outcome::Changed, reason)) => {
                let check = Check::new(Phase::Published, Outcome::Changed, Some(reason));
                Err(self.refuse(&rec.id, check, Code::ChecksumMismatch, format!("The published file changed during the check. {kept}")))
            }
            Err((outcome, reason)) => {
                let check = Check::new(Phase::Published, outcome, Some(reason));
                if rec.policy == "required" {
                    return Err(self.refuse(&rec.id, check, Code::ChecksumUnavailable, format!("The published file could not be checked. {kept}")));
                }
                Ok(check)
            }
        }
    }

    /// Removes the replaced original after its job completed: only if it is provably that file. Until it is known to be
    /// gone the job keeps naming it.
    async fn release(&self, rec: &Record, serial: &str) {
        let Some(aside) = &rec.backup_path else { return };
        let gone = if rec.is_upload() {
            match self.adb.stat_file(serial, aside).await {
                Ok(Some(now)) if Some(now) == rec.dest => {
                    self.adb.remove_file(serial, aside).await;
                    matches!(self.adb.stat_file(serial, aside).await, Ok(None))
                }
                _ => false,
            }
        } else {
            let parked = Path::new(aside);
            match file_id(parked) {
                None => true,
                Some(now) => parked.is_file() && !parked.is_symlink() && matches_saved(now, rec.dest, rec.dest_proof.as_ref()) && std::fs::remove_file(parked).is_ok(),
            }
        };
        let _ = self.store.change(&rec.id, |r| {
            if gone {
                (r.backup_path, r.message) = (None, None);
            } else {
                r.message = Some(format!("Completed. {}{aside}", if r.is_upload() { KEPT_PHONE } else { KEPT_MAC }));
            }
            Ok(())
        });
    }

    /// The digest of the checked copy, when the file this interrupted download published is still in place and only its
    /// last check is missing. A new attempt would throw that away, so these jobs are checked again instead of restarted.
    fn kept(&self, rec: &Record) -> Option<String> {
        if !rec.is_checked() || rec.kind != Kind::Pull || rec.state != State::Interrupted || rec.publish_proof.is_none() {
            return None;
        }
        (publish_proof(Path::new(&rec.dest_path)) == rec.publish_proof).then(|| self.awaiting_last_check(rec)).flatten()
    }

    fn awaiting_last_check(&self, rec: &Record) -> Option<String> {
        match &self.store.checks(&rec.id, rec.attempts)?[..] {
            [Check { phase: Phase::Staging, digest: Some(d), .. }] => Some(d.clone()),
            _ => None,
        }
    }

    /// Checks the kept file of an interrupted download and, if it matches, completes the job. Copies nothing and asks no
    /// phone. An error means nothing was looked at; except for a match or a mismatch, nothing is recorded.
    pub async fn recheck(&self, id: &str) -> Result<Recheck, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("Droidwire is closing".into());
        }
        if self.has(id) {
            return Err("This transfer is in the transfers queue, so its saved file cannot be checked now.".into());
        }
        let rec = self.store.get(id).ok_or("Unknown transfer")?;
        let busy = Rechecking::start(self, id)?;
        let wanted = self.kept(&rec).ok_or("There is no saved file from this transfer that can be checked again.")?;
        let answer = self.recheck_file(&rec, &wanted).await;
        drop(busy);
        let (status, message) = answer;
        Ok(Recheck { status, message, summary: self.summaries().await.into_iter().find(|j| j.id == id) })
    }

    async fn recheck_file(&self, rec: &Record, wanted: &str) -> (&'static str, Option<&'static str>) {
        let (digest, found) = match hash_file(Path::new(&rec.dest_path)).await {
            Ok(read) => read,
            Err(Unhashed::Unreadable) => return ("failed", Some("The saved file could not be read, so it was not checked.")),
            Err(Unhashed::Changed) => return ("failed", Some("The saved file changed while it was being checked, so nothing was recorded.")),
        };
        if self.closed.load(Ordering::SeqCst) {
            return ("cancelled", Some("The check was stopped. The saved file was not changed."));
        }
        if Some(proof_of(found)) != rec.publish_proof {
            return ("failed", Some("The saved file is no longer the one this transfer wrote, so nothing was recorded."));
        }
        let same = digest == wanted;
        let source = self.store.checks(&rec.id, rec.attempts).and_then(|c| c.first()?.source);
        let outcome = if same { Outcome::Verified } else { Outcome::Mismatch };
        let check = Check {
            digest: same.then_some(digest),
            source,
            dest: Some(local_stamp(found)),
            ..Check::new(Phase::Published, outcome, (!same).then_some("content-mismatch"))
        };
        let saved = self.store.change_checked(&rec.id, Some(&check), |r| {
            if (r.state, r.attempts, &r.publish_proof) != (State::Interrupted, rec.attempts, &rec.publish_proof) {
                return Err("changed meanwhile".into());
            }
            if same {
                return complete(r);
            }
            r.go(State::Failed)?;
            let mut detail = format!("The saved file differs from the checked copy. The file stays at {}", r.dest_path);
            if let Some(b) = &r.backup_path {
                detail = format!("{detail}. {KEPT_MAC}{b}");
            }
            (r.code, r.message, r.finished_at) = (Some(Code::ChecksumMismatch), Some(Code::ChecksumMismatch.text(&detail)), Some(crate::store::now_ms()));
            Ok(())
        });
        match saved {
            Ok(done) if same => {
                self.release(&done, "").await;
                ("completed", None)
            }
            Ok(_) => ("mismatch", None),
            Err(_) => ("failed", Some("The result could not be recorded. Nothing was changed.")),
        }
    }

    async fn fetch_and_zip(
        &self,
        rec: &Record,
        serial: &str,
        dir: &Path,
        archive: &Path,
        cancel: &mut oneshot::Receiver<()>,
        progress: impl FnMut(u64),
    ) -> Result<(), Fail> {
        let tree = dir.join("tree");
        std::fs::create_dir_all(&tree).map_err(io)?;
        self.adb.pull_tree(serial, &rec.source_path, &tree, cancel, progress).await?;
        let mut zip = tokio::process::Command::new("/usr/bin/zip");
        // "./" keeps a folder called "-x" from being read as an option; zip leaves it out of the names it stores.
        // -b: its own temporary file goes into our folder too, where a crash cannot strand it unseen.
        let name = format!("./{}", split_remote(&rec.source_path).1);
        zip.current_dir(&tree).args(["-r", "-q", "-y", "-b"]).arg(dir).arg(archive).arg(name);
        match self.adb.run_child(zip, cancel, || {}).await? {
            None => Ok(()),
            Some(said) => Err(Fail { code: Code::Io, detail: format!("The folder could not be zipped. {}", said.trim()) }),
        }
    }

    /// Records progress and passes it on. Returns the closure the adb layer calls with the bytes moved so far.
    fn meter<'a>(&'a self, id: &'a str, total: u64) -> impl FnMut(u64) + 'a {
        let mut last = (Instant::now(), 0u64);
        let mut saved = Instant::now();
        move |bytes| {
            let secs = last.0.elapsed().as_secs_f64();
            let speed = if secs > 0.0 { bytes.saturating_sub(last.1) as f64 / secs } else { 0.0 };
            last = (Instant::now(), bytes);
            if saved.elapsed() >= Duration::from_secs(1) {
                saved = Instant::now();
                let _ = self.store.change(id, |r| {
                    r.bytes_done = bytes;
                    if r.state == State::Running { Ok(()) } else { Err("no longer running".into()) }
                });
            }
            let mut current = None;
            self.with(id, |e| {
                (e.view.total_bytes, e.view.transferred_bytes, e.view.speed_bps) = (total, bytes, speed);
                current = (e.view.status == Status::Active).then(|| e.view.clone());
            });
            if let Some(v) = current {
                (self.sink)(Event::Progress(&v));
            }
        }
    }

    // --- publishing --------------------------------------------------------------------

    /// Is the destination still what the user decided about? Something that vanished is fine: nothing is overwritten.
    async fn check_dest(&self, rec: &Record, serial: &str) -> Result<(), Fail> {
        let same = if rec.is_upload() {
            match self.adb.stat_file(serial, &rec.dest_path).await? {
                None => return Ok(()),
                now => now == rec.dest,
            }
        } else {
            match file_id(Path::new(&rec.dest_path)) {
                None => return Ok(()),
                Some(now) => matches_saved(now, rec.dest, rec.dest_proof.as_ref()),
            }
        };
        match rec.dest {
            None => fail(Code::DestAppeared),
            Some(_) if !same => fail(Code::DestChanged),
            Some(_) => Ok(()),
        }
    }

    fn set_backup(&self, id: &str, path: Option<String>) -> Result<(), String> {
        self.store.change(id, |r| { r.backup_path = path; Ok(()) }).map(|_| ())
    }

    /// Restores a parked original, or stops when both it and a newer file exist: neither may be lost.
    async fn put_back(&self, rec: &Record, serial: &str, parked: &str) -> Result<(), Fail> {
        let up = rec.is_upload();
        let exists = if up { self.adb.stat_file(serial, parked).await?.is_some() } else { file_id(Path::new(parked)).is_some() };
        if exists {
            let moved = if up {
                // A checked upload that lost the phone after publishing left its own finished file here, beside the original
                if self.is_our_copy(rec, serial).await {
                    self.adb.remove_file(serial, &rec.dest_path).await;
                }
                self.adb.move_no_clobber(serial, parked, &rec.dest_path).await? == Moved::Yes
            } else {
                move_exclusive(Path::new(parked), Path::new(&rec.dest_path)).map_err(io)?
            };
            if !moved {
                return Err(Fail { code: Code::DestChanged, detail: format!("{}{parked}", if up { KEPT_PHONE } else { KEPT_MAC }) });
            }
        }
        Ok(self.set_backup(&rec.id, None)?)
    }

    /// Is the phone's file, byte for byte, the copy the previous attempt had checked? Any doubt means no.
    async fn is_our_copy(&self, rec: &Record, serial: &str) -> bool {
        let Some(previous) = rec.attempts.checked_sub(1).filter(|_| rec.is_checked()) else { return false };
        let checks = self.store.checks(&rec.id, previous).unwrap_or_default();
        let ours = checks.into_iter().find(|c| c.phase == Phase::Staging).and_then(|c| c.digest);
        ours.is_some() && self.adb.sha256(serial, &rec.dest_path).await.ok() == ours
    }

    /// The approved original is parked (and its place saved first), checked, and only then replaced. A job with a checksum
    /// keeps it parked until the published file has been checked as well.
    fn publish_local(&self, rec: &Record, temp: &Path) -> Result<(), Fail> {
        let dest = Path::new(&rec.dest_path);
        let place = || if move_exclusive(temp, dest).map_err(io)? { Ok(()) } else { fail(Code::DestAppeared) };
        if rec.dest.is_none() || file_id(dest).is_none() {
            return place();
        }
        let aside = beside(&rec.dest_path, &aside_name(&rec.id, rec.attempts));
        let parked = Path::new(&aside);
        self.set_backup(&rec.id, Some(aside.clone()))?;
        if !move_exclusive(dest, parked).map_err(io)? {
            return Err(Fail { code: Code::DestChanged, detail: format!("{KEPT_MAC}{aside}") });
        }
        let approved = file_id(parked).is_some_and(|f| matches_saved(f, rec.dest, rec.dest_proof.as_ref()));
        let outcome = if approved { place() } else { fail(Code::DestChanged) };
        if outcome.is_ok() && rec.is_checked() {
            return outcome;
        }
        if outcome.is_ok() {
            std::fs::remove_file(parked).map_err(io)?;
            self.set_backup(&rec.id, None)?;
        } else if move_exclusive(parked, dest).unwrap_or(false) {
            self.set_backup(&rec.id, None)?;
        }
        outcome
    }

    async fn publish_remote(&self, rec: &Record, serial: &str, temp: &str) -> Result<(), Fail> {
        let dest = rec.dest_path.as_str();
        let place = || async {
            match self.adb.move_no_clobber(serial, temp, dest).await? {
                Moved::Yes => Ok(()),
                Moved::TargetExists => fail(Code::DestAppeared),
            }
        };
        if rec.dest.is_none() || self.adb.stat_file(serial, dest).await?.is_none() {
            return place().await;
        }
        let aside = beside(dest, &aside_name(&rec.id, rec.attempts));
        self.set_backup(&rec.id, Some(aside.clone()))?;
        if self.adb.move_no_clobber(serial, dest, &aside).await? != Moved::Yes {
            return Err(Fail { code: Code::DestChanged, detail: format!("{KEPT_PHONE}{aside}") });
        }
        let outcome = match self.adb.stat_file(serial, &aside).await {
            Ok(parked) if parked == rec.dest => place().await,
            Ok(_) => fail(Code::DestChanged),
            Err(e) => Err(e.into()),
        };
        if outcome.is_ok() && rec.is_checked() {
            return outcome;
        }
        if outcome.is_ok() {
            self.adb.remove_file(serial, &aside).await;
            // Only forget the parked file once it is really gone
            if self.adb.stat_file(serial, &aside).await?.is_none() {
                self.set_backup(&rec.id, None)?;
            }
        } else if matches!(self.adb.move_no_clobber(serial, &aside, dest).await, Ok(Moved::Yes)) {
            self.set_backup(&rec.id, None)?;
        }
        outcome
    }

    fn finish(&self, id: &str, result: Result<Record, String>) {
        let mut again = false;
        let verified = matches!(&result, Ok(r) if r.state == State::Completed && self.verdict(r).is_some_and(|c| c.outcome == "verified"));
        self.with(id, |e| {
            e.cancel = None;
            (e.view.checking, e.view.checksum_verified) = (false, verified);
            e.view.speed_bps = 0.0;
            let (pausing, resume) = (std::mem::take(&mut e.pausing), std::mem::take(&mut e.resume_after_pause));
            match result {
                // Finished anyway, even if a cancel or pause was asked for: the file exists, so say so
                Ok(r) if r.state == State::Completed => {
                    e.view.status = Status::Done;
                    (e.view.total_bytes, e.view.transferred_bytes) = (r.bytes_total, r.bytes_total);
                    e.view.local_path = (!r.is_upload()).then_some(r.dest_path);
                }
                Ok(r) if r.code == Some(Code::Cancelled) => {
                    e.view.status = if pausing { Status::Paused } else { Status::Cancelled };
                    e.view.transferred_bytes = 0;
                    again = pausing && resume;
                }
                Ok(r) => {
                    e.view.status = Status::Error;
                    (e.view.error, e.view.failure_code) = (Some(r.message.unwrap_or_else(|| "Transfer failed".into())), r.code);
                }
                Err(m) => (e.view.status, e.view.error) = (Status::Error, Some(m)),
            }
        });
        if again {
            self.requeue(id);
        }
    }

    // --- user actions ------------------------------------------------------------------

    fn cancel_saved(&self, id: &str) {
        let _ = self.store.change(id, |r| {
            if r.state != State::Queued {
                return Err("not waiting".into());
            }
            r.go(State::Cancelled)?;
            (r.code, r.message, r.finished_at) = (Some(Code::Cancelled), Some(Code::Cancelled.text("")), Some(crate::store::now_ms()));
            Ok(())
        });
    }

    pub fn cancel(&self, id: &str) {
        let mut waiting = false;
        self.with(id, |e| match (e.view.status, e.cancel.take()) {
            (Status::Active | Status::Paused, Some(tx)) => {
                e.view.status = Status::Cancelling;
                (e.pausing, e.resume_after_pause) = (false, false);
                let _ = tx.send(());
                // A finished `cancel` still means the attempt is running; keep its slot taken
                e.cancel = Some(oneshot::channel().0);
            }
            (Status::Pending | Status::Paused, None) => {
                e.view.status = Status::Cancelled;
                waiting = e.ready;
            }
            (_, tx) => e.cancel = tx,
        });
        if waiting {
            self.cancel_saved(id);
        }
        self.emit();
    }

    /// adb cannot resume a partial file, so a paused download starts again from the beginning.
    pub fn pause(&self, id: &str) {
        self.with(id, |e| match (e.view.status, e.cancel.take()) {
            (Status::Active, Some(tx)) if e.view.direction == "download" => {
                (e.pausing, e.resume_after_pause) = (true, false);
                (e.view.status, e.view.speed_bps) = (Status::Paused, 0.0);
                let _ = tx.send(());
                e.cancel = Some(oneshot::channel().0);
            }
            (Status::Pending, None) => e.view.status = Status::Paused,
            (_, tx) => e.cancel = tx,
        });
        self.emit();
    }

    fn requeue(&self, id: &str) {
        let saved = self.store.change(id, |r| if r.state == State::Queued { Ok(()) } else { r.requeue() });
        self.with(id, |e| match saved {
            Ok(_) => e.view.status = Status::Pending,
            Err(m) => (e.view.status, e.view.error) = (Status::Error, Some(m)),
        });
    }

    pub fn resume(self: &Arc<Self>, id: &str) {
        let mut now = false;
        self.with(id, |e| {
            // Still stopping: it goes back to the queue by itself once it has
            e.resume_after_pause = e.pausing;
            now = e.view.status == Status::Paused && !e.pausing;
        });
        if now {
            self.requeue(id);
        }
        self.pump();
    }

    /// Moves a waiting transfer earlier or later in run order.
    pub fn reorder(&self, id: &str, up: bool) {
        {
            let mut entries = self.entries.lock().unwrap();
            // Positions in run order: the list itself is newest first
            let waiting: Vec<usize> = (0..entries.len()).rev().filter(|i| entries[*i].view.status == Status::Pending).collect();
            if let Some(at) = waiting.iter().position(|i| entries[*i].view.id == id) {
                let other = if up { at.checked_sub(1) } else { Some(at + 1) };
                if let Some(other) = other.and_then(|o| waiting.get(o)) {
                    entries.swap(waiting[at], *other);
                }
            }
        }
        self.emit();
    }

    /// Acknowledges a transfer. A failed or cancelled one also loses its saved job, so it does not return at the next launch.
    pub async fn dismiss(&self, id: &str) -> Result<(), String> {
        let mut state = None;
        self.with(id, |e| state = Some((e.view.status, e.cancel.is_some())));
        match state {
            Some((_, true)) => return Ok(()), // still running or stopping
            Some((Status::Done, _)) => {}     // kept as history
            _ => {
                self.cancel_saved(id);
                self.discard(id).await?;
            }
        }
        self.entries.lock().unwrap().retain(|e| e.view.id != id);
        self.emit();
        Ok(())
    }

    async fn discard(&self, id: &str) -> Result<(), String> {
        if self.rechecking.lock().unwrap().contains(id) {
            return Err(RECHECKING.into());
        }
        let Some(rec) = self.store.get(id) else { return Ok(()) };
        if rec.state.is_live() {
            return Err("Cancel the transfer before dismissing it".into());
        }
        // The saved job is the only record of where a parked original is: it goes only once that file is known to be gone
        if let Some(backup) = &rec.backup_path {
            let gone = if rec.is_upload() {
                match self.find_phone(&rec).await {
                    Ok(serial) => matches!(self.adb.stat_file(&serial, backup).await, Ok(None)),
                    Err(_) => false,
                }
            } else {
                file_id(Path::new(backup)).is_none()
            };
            if !gone {
                let hint = if rec.is_upload() { ", with the phone connected" } else { "" };
                return Err(format!("This transfer still holds your original file ({backup}). Remove or restore it first{hint}."));
            }
            self.set_backup(id, None)?;
        }
        match &rec.temp_path {
            Some(t) if !rec.is_upload() => remove_local(Path::new(t)),
            // A crash or pulled cable left the partial file on the phone; remove it if that phone is here
            Some(t) if rec.state == State::Interrupted => {
                if let Ok(serial) = self.find_phone(&rec).await {
                    self.adb.remove_file(&serial, t).await;
                }
            }
            _ => {}
        }
        self.store.delete(id)
    }

    /// The connection of the phone a job belongs to, found by hardware identity. Never a guess.
    async fn find_phone(&self, rec: &Record) -> Result<String, String> {
        let wanted = rec.device_id.as_ref().ok_or_else(|| Code::Unidentified.text(""))?;
        let mut found = self.connected().await.map_err(|_| "Could not list connected phones")?;
        found.retain(|(_, id)| id.as_ref() == Some(wanted));
        match found.len() {
            0 => Err(format!("{} is not connected", if rec.device_label.is_empty() { "The original phone" } else { &rec.device_label })),
            1 => Ok(found.remove(0).0),
            _ => Err("More than one connected phone claims to be the original phone, so it cannot be told apart. Disconnect the others.".into()),
        }
    }

    async fn connected(&self) -> Result<Vec<(String, Option<String>)>, String> {
        let mut out = Vec::new();
        for d in self.adb.devices().await?.0 {
            let id = self.adb.hardware_serial(&d.serial).await.ok().and_then(|s| identity(&s));
            out.push((d.serial, id));
        }
        Ok(out)
    }

    /// A saved, unfinished job goes back into the queue, on the phone it belongs to. Always an explicit user action.
    pub async fn restart(self: &Arc<Self>, id: &str, options: RestartOptions) -> Result<(), String> {
        if self.has(id) {
            return Err("That transfer is already in the queue".into());
        }
        let rec = self.store.get(id).ok_or("Unknown transfer")?;
        if !rec.state.is_restartable() {
            return Err(format!("A {} transfer cannot be restarted", rec.state.as_str()));
        }
        if rec.transport != "adb" {
            return Err("This kind of transfer is not part of the Rust version yet".into());
        }
        if self.rechecking.lock().unwrap().contains(id) {
            return Err(RECHECKING.into());
        }
        if self.kept(&rec).is_some() {
            return Err(KEPT_COPY.into());
        }
        let serial = self.find_phone(&rec).await?;
        let confirm = rec.code.filter(|_| rec.state == State::Failed).and_then(Code::needs_confirm);
        if confirm == Some("source") && !options.accept_source_change {
            return Err("The source file changed. Confirm to use the current file.".into());
        }
        if confirm == Some("dest") && !options.accept_dest_change {
            return Err("The file at the destination changed. Confirm to replace it.".into());
        }
        let dest = if confirm == Some("dest") { Some(self.look_at_dest(&rec, &serial).await?) } else { None };
        let next = self.store.change(id, |r| {
            if (r.state, r.attempts) != (rec.state, rec.attempts) {
                return Err("The transfer changed in the meantime. Try again.".into());
            }
            if confirm == Some("source") {
                (r.source, r.source_proof) = (None, None); // recorded again from the current file
            }
            if let Some(d) = dest {
                (r.dest, r.dest_proof) = d;
            }
            r.requeue()
        })?;
        self.insert_entry(&next, DeviceContext { transport: "adb".into(), serial }, true)?;
        self.pump();
        Ok(())
    }

    /// Retry from the transfers panel. If a decision is needed first, the transfer moves to the unfinished list, which asks.
    pub async fn retry(self: &Arc<Self>, id: &str) -> Result<(), String> {
        if self.store.get(id).is_none() {
            return Err("This transfer could not be saved when it was queued. Start it again from the file list.".into());
        }
        {
            let mut entries = self.entries.lock().unwrap();
            let Some(i) = entries.iter().position(|e| e.view.id == id && matches!(e.view.status, Status::Error | Status::Cancelled)) else {
                return Ok(());
            };
            entries.remove(i);
        }
        let result = self.restart(id, RestartOptions::default()).await;
        if result.is_err() {
            self.emit();
        }
        result
    }

    fn verdict(&self, rec: &Record) -> Option<checksum::Summary> {
        if !rec.is_checked() {
            return None;
        }
        checksum::summarise(rec, self.store.checks(&rec.id, rec.attempts).as_deref(), self.kept(rec).is_some())
    }

    /// Phone path and Mac path of every file whose download finished.
    /// Whether any transfer, finished or not, is meant to end at this place on the Mac.
    pub fn claims(&self, dest: &Path) -> bool {
        self.store.list().iter().any(|r| !r.is_upload() && Path::new(&r.dest_path) == dest)
    }

    pub fn saved_files(&self) -> Vec<(String, String)> {
        let done = self.store.list().into_iter().filter(|r| !r.is_upload() && r.state == State::Completed);
        done.map(|r| (r.source_path, r.dest_path)).collect()
    }

    pub async fn summaries(&self) -> Vec<Summary> {
        // Asking the phones takes a moment, so only when some job could use the answer, and before the jobs are read:
        // a row must not mix what was true before with what is true after
        let needed = self.store.list().iter().any(|j| j.state.is_restartable());
        let phones = if needed { self.connected().await.unwrap_or_default() } else { vec![] };
        self.store
            .list()
            .into_iter()
            .map(|j| Summary {
                device_identified: j.device_id.is_some(),
                device_connected: j.device_id.is_some() && phones.iter().filter(|p| p.1 == j.device_id).count() == 1,
                file_name: split_remote(&j.dest_path).1.into(),
                needs_confirm: j.code.filter(|_| j.state == State::Failed).and_then(Code::needs_confirm),
                tracked: self.has(&j.id) || self.rechecking.lock().unwrap().contains(&j.id),
                checksum: self.verdict(&j),
                retained_original: j.backup_path.is_some().then_some(true),
                id: j.id,
                kind: j.kind,
                state: j.state,
                device_transport: j.transport,
                device_label: j.device_label,
                source_path: j.source_path,
                dest_path: j.dest_path,
                bytes_total: j.bytes_total,
                bytes_done: j.bytes_done,
                attempts: j.attempts,
                failure_code: j.code,
                failure_message: j.message,
                verify: j.verify,
                created_at: j.created_at,
                updated_at: j.updated_at,
            })
            .collect()
    }

    /// "Move to phone": deletes the Mac file, only if exactly that file was uploaded and it has not changed since.
    pub fn delete_uploaded(&self, local: &Path) -> Result<(), String> {
        let sent = self.uploaded.lock().unwrap().remove(local).ok_or("Refusing to delete a file that was not just uploaded")?;
        if source_id(local) != Some(sent) {
            return Err("The file changed after it was uploaded, so it was kept".into());
        }
        std::fs::remove_file(local).map_err(|e| e.to_string())
    }

    // --- start and end of the app ------------------------------------------------------

    /// At launch: jobs a dead process left open become honest again. Completed only on proof that the destination is the
    /// very file the job wrote; anything else is interrupted. Restarts nothing. Returns how many jobs were touched.
    pub fn recover(&self) -> usize {
        let mut touched = 0;
        for job in self.store.list() {
            let done = match job.state {
                State::Queued => self.interrupt(&job.id, Code::NotStarted, ""),
                State::Running | State::Finalizing => self.recover_live(&job),
                // Stopped between completing the job and removing the original it replaced
                State::Completed if job.is_checked() && !job.is_upload() && job.backup_path.is_some() => {
                    tauri::async_runtime::block_on(self.release(&job, ""));
                    continue;
                }
                _ => continue,
            };
            match done {
                Ok(_) => touched += 1,
                Err(e) => eprintln!("[jobs] could not recover a transfer: {e}"),
            }
        }
        self.store.prune(crate::store::now_ms());
        touched
    }

    fn recover_live(&self, job: &Record) -> Result<Record, String> {
        // The phone cannot be asked at launch: the restart puts a parked original back and removes the partial file.
        if job.is_upload() {
            let note = job.backup_path.as_ref().map(|b| format!("{KEPT_PHONE}{b}")).unwrap_or_default();
            return self.interrupt(&job.id, Code::Crash, &note);
        }
        let dest = Path::new(&job.dest_path);
        let ours = job.state == State::Finalizing && job.publish_proof.is_some() && publish_proof(dest) == job.publish_proof;
        if ours && job.is_checked() && (job.policy == "required" || self.awaiting_last_check(job).is_some()) {
            // This job wrote the file, but nothing says the file was read back. It stays, as does the original, until
            // the user has it checked again.
            let mut note = format!("The new file was kept at {}, but its checksum was not verified", job.dest_path);
            if let Some(b) = &job.backup_path {
                note = format!("{note}. {KEPT_MAC}{b}");
            }
            return self.interrupt(&job.id, Code::Crash, &note);
        }
        let mut note = String::new();
        if let Some(backup) = &job.backup_path {
            let parked = Path::new(backup);
            if ours {
                let _ = std::fs::remove_file(parked); // the replaced original; the new file is in place
            } else if file_id(parked).is_some() && !move_exclusive(parked, dest).unwrap_or(false) {
                note = format!("{KEPT_MAC}{backup}");
            }
            if file_id(parked).is_none() {
                self.set_backup(&job.id, None)?;
            }
        }
        if let Some(t) = &job.temp_path {
            remove_local(Path::new(t));
        }
        if ours { self.store.change(&job.id, complete) } else { self.interrupt(&job.id, Code::Crash, &note) }
    }

    fn interrupt(&self, id: &str, code: Code, note: &str) -> Result<Record, String> {
        self.store.change(id, |r| {
            r.go(State::Interrupted)?;
            (r.code, r.message, r.finished_at) = (Some(code), Some(code.text(note)), Some(crate::store::now_ms()));
            Ok(())
        })
    }

    /// Partial downloads whose job was lost. Only names exactly like ours, a week old, and not known to any job.
    pub fn sweep_orphans(&self, dir: &Path) {
        let known: Vec<String> = self.store.list().into_iter().filter_map(|j| j.temp_path).collect();
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let (name, path) = (entry.file_name(), entry.path());
            let ours = name.to_str().and_then(|n| n.strip_prefix(".droidwire-")?.strip_suffix(".part")).is_some_and(|id| {
                (id.starts_with("dl-") || id.starts_with("ul-")) && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c))
            });
            let old = entry.metadata().ok().and_then(|m| m.modified().ok()?.elapsed().ok()).is_some_and(|a| a > ORPHAN_AGE);
            if ours && old && !known.iter().any(|k| Path::new(k) == path) {
                remove_local(&path);
            }
        }
    }

    /// Quit: save what is true first, then stop adb and remove the partial files it leaves.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let mut stopped = Vec::new();
        for job in self.store.list() {
            let _ = match job.state {
                State::Queued => self.interrupt(&job.id, Code::NotStarted, ""),
                // A download that is being published this instant is left open: the next launch can prove how it ended
                State::Finalizing if !job.is_upload() => continue,
                State::Running | State::Finalizing => {
                    let note = job.backup_path.as_ref().map(|b| format!("{KEPT_PHONE}{b}")).unwrap_or_default();
                    let saved = self.interrupt(&job.id, Code::AppQuit, &note);
                    stopped.push(job);
                    saved
                }
                _ => continue,
            };
        }
        self.adb.kill_children();
        for job in stopped {
            match job.temp_path {
                Some(t) if job.kind == Kind::Push => self.adb.remove_file_blocking(&job.conn, &t),
                Some(t) => remove_local(Path::new(&t)),
                None => {}
            }
        }
    }
}

/// Removes one of our own partial downloads: a file, or for a zip a folder. Never follows a link.
fn remove_local(p: &Path) {
    let is_dir = std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir());
    let _ = if is_dir { std::fs::remove_dir_all(p) } else { std::fs::remove_file(p) };
}

fn io(e: std::io::Error) -> Fail {
    let code = if e.raw_os_error() == Some(libc::ENOSPC) { Code::NoSpace } else { Code::Io };
    Fail { code, detail: e.to_string() }
}

fn complete(r: &mut Record) -> Result<(), String> {
    r.go(State::Completed)?;
    // There is no size to compare a zip with, and the record says so
    (r.verify, r.bytes_done, r.finished_at) = (if r.kind == Kind::ZipPull { "none" } else { "size" }.into(), r.bytes_total, Some(crate::store::now_ms()));
    (r.publish_proof, r.code, r.message) = (None, None, None);
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    /// Opens the app's queue on `dir` as a launch does. Call it again after dropping the first for a relaunch.
    fn open(dir: &Path) -> Arc<Queue> {
        Queue::new(Arc::new(Adb::new(dir.join("adb"))), Store::open(&dir.join("jobs")), Box::new(|_| {}))
    }

    fn p() -> DeviceContext {
        DeviceContext { transport: "adb".into(), serial: "P".into() }
    }

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    /// A stand-in adb: 1000-byte files; names containing "slow" stall mid-copy, "short" ends early, "gone" is missing.
    fn rig(tag: &str) -> (Arc<Queue>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("dw-rust-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("adb");
        std::fs::write(
            &bin,
            "#!/bin/sh\nfor last; do :; done\ncase \"$*\" in\n\
             devices) printf 'List of devices attached\\nP\\tdevice\\n';;\n\
             *serialno*) echo PHONE-ONE;;\n\
             *sha256sum*differs*) printf '%064d  -\\n' 7;;\n\
             *sha256sum*toolless*) echo 'sh: toybox: inaccessible or not found' >&2; exit 127;;\n\
             *sha256sum*) printf '%s  -\\n' \"$(head -c 1000 /dev/zero | shasum -a 256 | cut -c1-64)\";;\n\
             *stat*gone*) echo 'stat: No such file or directory' >&2; exit 1;;\n\
             *stat*) echo 'regular file|1000|5';;\n\
             *pull*slow*) head -c 400 /dev/zero > \"$last\"; exec sleep 30;;\n\
             *pull*wait*) until [ -e \"$(dirname \"$0\")/go\" ]; do sleep 0.02; done; head -c 1000 /dev/zero > \"$last\";;\n\
             *pull*cable*) head -c 9 /dev/zero > \"$last\"; echo '[ 50%] /sdcard/cable.bin' >&2; exit 1;;\n\
             *pull*short*) head -c 10 /dev/zero > \"$last\";;\n\
             *pull*) head -c 1000 /dev/zero > \"$last\";;\nesac\n",
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        (open(&dir), dir)
    }

    fn add(q: &Arc<Queue>, dir: &Path, id: &str, name: &str) {
        block(q.download(id, &format!("/sdcard/{name}"), dir.join(name), p())).unwrap();
    }

    fn view(q: &Queue, id: &str) -> View {
        q.snapshot().into_iter().find(|v| v.id == id).unwrap()
    }

    fn wait(q: &Queue, id: &str, ok: impl Fn(&View) -> bool) -> View {
        for _ in 0..200 {
            let v = view(q, id);
            if ok(&v) {
                return v;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("timed out: {:?}", view(q, id));
    }

    fn hidden(dir: &Path) -> Vec<String> {
        let names = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned());
        names.filter(|n| n.starts_with('.')).collect()
    }

    fn parts(dir: &Path) -> usize {
        std::fs::read_dir(dir).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".part")).count()
    }

    #[test]
    fn downloads_verify_size_and_publish() {
        let (q, dir) = rig("ok");
        add(&q, &dir, "a", "fine.bin");
        let v = wait(&q, "a", |v| v.status == Status::Done);
        assert_eq!((v.transferred_bytes, std::fs::metadata(dir.join("fine.bin")).unwrap().len(), parts(&dir)), (1000, 1000, 0));
        // The phone says the file was changed five seconds after 1970 began
        assert_eq!(std::fs::metadata(dir.join("fine.bin")).unwrap().mtime(), 5);
    }

    #[test]
    fn short_and_missing_files_are_errors_and_leave_nothing() {
        let (q, dir) = rig("bad");
        add(&q, &dir, "s", "short.bin");
        add(&q, &dir, "g", "gone.bin");
        assert!(wait(&q, "s", |v| v.status == Status::Error).error.unwrap().contains("expected size"));
        assert!(wait(&q, "g", |v| v.status == Status::Error).error.unwrap().contains("no longer exists"));
        assert!(!dir.join("short.bin").exists() && parts(&dir) == 0);
    }

    #[test]
    fn progress_cancel_and_concurrency_limit() {
        let (q, dir) = rig("slow");
        for i in 0..4 {
            add(&q, &dir, &format!("s{i}"), &format!("slow{i}.bin"));
        }
        assert_eq!(wait(&q, "s0", |v| v.transferred_bytes == 400).total_bytes, 1000);
        assert_eq!(view(&q, "s3").status, Status::Pending);
        q.cancel("s0");
        wait(&q, "s0", |v| v.status == Status::Cancelled);
        wait(&q, "s3", |v| v.status == Status::Active);
        for i in 1..4 {
            q.cancel(&format!("s{i}"));
        }
        for i in 1..4 {
            wait(&q, &format!("s{i}"), |v| v.status == Status::Cancelled);
        }
        assert_eq!(parts(&dir), 0);
        assert!(q.adb_children_empty());
    }

    #[test]
    fn pause_then_cancel() {
        let (q, dir) = rig("pause");
        add(&q, &dir, "p", "slow.bin");
        wait(&q, "p", |v| v.transferred_bytes == 400);
        q.pause("p");
        wait(&q, "p", |v| v.status == Status::Paused);
        q.resume("p");
        wait(&q, "p", |v| v.status == Status::Active && v.transferred_bytes == 400);
        q.cancel("p");
        wait(&q, "p", |v| v.status == Status::Cancelled);
    }

    #[test]
    fn a_download_replaces_only_the_file_that_was_agreed_on() {
        let (q, dir) = rig("publish");
        let read = |n: &str| std::fs::read(dir.join(n)).unwrap().len();
        std::fs::write(dir.join("fine.bin"), "old").unwrap();
        add(&q, &dir, "a", "fine.bin");
        wait(&q, "a", |v| v.status == Status::Done);
        assert_eq!(read("fine.bin"), 1000);
        // Same size, same second, different content
        for (id, before) in [("b", None), ("c", Some("agreed"))] {
            let name = format!("wait-{id}.bin");
            let dest = dir.join(&name);
            if let Some(text) = before {
                std::fs::write(&dest, text).unwrap();
            }
            add(&q, &dir, id, &name);
            wait(&q, id, |v| v.status == Status::Active);
            std::fs::write(dir.join("other"), "edited").unwrap();
            std::fs::rename(dir.join("other"), &dest).unwrap();
            std::fs::write(dir.join("go"), "").unwrap();
            let v = wait(&q, id, |v| v.status == Status::Error);
            assert_eq!(v.failure_code, Some(if before.is_some() { Code::DestChanged } else { Code::DestAppeared }));
            assert_eq!(std::fs::read_to_string(&dest).unwrap(), "edited");
            std::fs::remove_file(dir.join("go")).unwrap();
        }
        assert!(hidden(&dir).is_empty());
    }

    /// A stand-in phone: `shell` commands really run, in a folder of this Mac, so quoting and moves are genuine.
    /// `delay` runs after a push, which is when something else may touch the destination.
    pub fn phone(tag: &str, delay: &str) -> (Arc<Queue>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("dw-rust-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sd")).unwrap();
        let bin = dir.join("adb");
        let script = r#"#!/bin/sh
[ "$1" = devices ] && { printf 'List of devices attached\nP\tdevice\n'; exit 0; }
shift 2
case "$1" in
pull) [ -e "$(dirname "$0")/slow" ] && { cp -R "$2" "$3"; exec sleep 30; }; cp -R "$2" "$3" ;;
push) cp -p "$2" "$3" || exit 1; cd "$(dirname "$0")/sd"; DELAY ;;
shell)
  case "$2" in "mv --help"*) printf -- '-n\tNo clobber\n-T\tfile\n'; exit 0;; esac
  stat() { [ -e "$3" ] || { echo "stat: No such file or directory" >&2; return 1; }; /usr/bin/stat -f '%HT|%z|%m' "$3" | tr RF rf; }
  mv() { [ "$1" = -nT ] && shift && { [ -e "$2" ] && return 0; }; /bin/mv "$@"; }
  getprop() { [ "$1" = ro.serialno ] && cat "$(dirname "$0")/serial" 2>/dev/null || echo PHONE-ONE; }
  eval "$2" ;;
esac
"#;
        std::fs::write(&bin, script.replace("DELAY", delay)).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        (open(&dir), dir)
    }

    fn send(q: &Arc<Queue>, dir: &Path, id: &str, name: &str) -> View {
        let local = dir.join("local.txt");
        std::fs::write(&local, "from the mac").unwrap();
        let remote = format!("{}/sd/{name}", dir.display());
        block(q.upload(id, local, &remote, p())).unwrap();
        wait(q, id, |v| matches!(v.status, Status::Done | Status::Error))
    }

    pub fn on_phone(dir: &Path) -> Vec<(String, String)> {
        let mut all: Vec<_> = std::fs::read_dir(dir.join("sd"))
            .unwrap()
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(e.path()).unwrap_or_default()))
            .collect();
        all.sort();
        all
    }

    fn files(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn upload_publishes_and_only_then_allows_deleting_the_original() {
        let (q, dir) = phone("up", "true");
        assert!(q.delete_uploaded(&dir.join("local.txt")).is_err());
        assert_eq!(send(&q, &dir, "u", "it's; $(x).txt").status, Status::Done);
        assert_eq!(on_phone(&dir), files(&[("it's; $(x).txt", "from the mac")]));
        std::fs::write(dir.join("local.txt"), "edited since then").unwrap();
        assert!(q.delete_uploaded(&dir.join("local.txt")).unwrap_err().contains("kept"));
        send(&q, &dir, "u2", "b.txt");
        q.delete_uploaded(&dir.join("local.txt")).unwrap();
        assert!(!dir.join("local.txt").exists());
    }

    #[test]
    fn an_upload_into_a_folder_that_is_gone_says_so() {
        let (q, dir) = phone("up-nofolder", "true");
        let v = send(&q, &dir, "n", "gone/a.txt");
        assert_eq!((v.failure_code, v.error.unwrap().contains("folder on the phone")), (Some(Code::Io), true));
    }

    #[test]
    fn upload_replaces_the_approved_file_and_leaves_nothing_behind() {
        let (q, dir) = phone("up-replace", "true");
        std::fs::write(dir.join("sd/a.txt"), "old").unwrap();
        assert_eq!(send(&q, &dir, "r", "a.txt").status, Status::Done);
        assert_eq!(on_phone(&dir), files(&[("a.txt", "from the mac")]));
    }

    #[test]
    fn upload_never_overwrites_a_file_that_appeared_or_changed() {
        let (q, dir) = phone("up-appear", "echo someone elses > a.txt");
        assert!(send(&q, &dir, "x", "a.txt").error.unwrap().contains("appeared"));
        assert_eq!(on_phone(&dir), files(&[("a.txt", "someone elses\n")]));
        std::fs::write(dir.join("sd/a.txt"), "approved").unwrap();
        assert!(send(&q, &dir, "y", "a.txt").error.unwrap().contains("changed"));
        assert_eq!(on_phone(&dir), files(&[("a.txt", "someone elses\n")]));
    }

    #[test]
    fn rename_move_copy_and_mkdir_refuse_clashes() {
        let (q, dir) = phone("manage", "true");
        let sd = dir.join("sd");
        let p = |n: &str| format!("{}/{n}", sd.display());
        std::fs::write(sd.join("a"), "a").unwrap();
        std::fs::write(sd.join("b"), "b").unwrap();
        tauri::async_runtime::block_on(async {
            let adb = &q.adb;
            assert!(adb.rename("P", &p("a"), &p("b")).await.unwrap_err().contains("already exists"));
            adb.mkdir("P", &p("d")).await.unwrap();
            assert!(adb.mkdir("P", &p("d")).await.unwrap_err().contains("already exists"));
            assert!(adb.relocate("P", "mv", &p("a"), &p("d")).await.unwrap_err().contains("folder named"));
            assert!(adb.relocate("P", "cp -r", &p("d"), &p("d/d")).await.unwrap_err().contains("into itself"));
            adb.relocate("P", "cp -r", &p("a"), &p("d/a")).await.unwrap();
            adb.rename("P", &p("a"), &p("a")).await.unwrap();
            adb.rename("P", &p("a"), &p("A")).await.unwrap();
            assert!(on_phone(&dir).iter().any(|f| f.0 == "A") && !on_phone(&dir).iter().any(|f| f.0.starts_with('.')));
            adb.rename("P", &p("A"), &p("c")).await.unwrap();
            adb.relocate("P", "mv", &p("c"), &p("d/c")).await.unwrap();
            assert!(adb.delete("P", "/sdcard").await.is_err());
            adb.delete("P", &p("b")).await.unwrap();
        });
        let left: Vec<_> = on_phone(&dir).into_iter().map(|f| f.0).collect();
        assert_eq!(left, ["d"]);
        assert!(sd.join("d/a").exists() && sd.join("d/c").exists());
    }

    fn job(q: &Queue, id: &str) -> Record {
        q.store.get(id).unwrap()
    }

    fn restart(q: &Arc<Queue>, id: &str, options: RestartOptions) -> Result<Status, String> {
        block(q.restart(id, options))?;
        Ok(wait(q, id, |v| matches!(v.status, Status::Done | Status::Error)).status)
    }

    /// Makes a job look as a killed app leaves it, then opens the queue as the next launch does.
    fn crashed(dir: &Path, rec: Record) -> Arc<Queue> {
        let store = Store::open(&dir.join("jobs"));
        store.insert(&rec).unwrap();
        store.sql(&format!("INSERT INTO job_attempts (job_id, n, started_at, device_conn) VALUES ('{}', 1, 1, 'P')", rec.id));
        drop(store);
        let q = open(dir);
        assert_eq!(q.recover(), 1);
        q
    }

    /// A download that stopped in `state` while replacing an approved "old" file.
    fn stopped(dir: &Path, name: &str, state: State) -> Record {
        let path = |n: &str| dir.join(n).to_str().unwrap().to_string();
        let mut r = Record::new("j", Kind::Pull, "P", format!("/sdcard/{name}"), path(name));
        (r.state, r.attempts, r.device_id) = (state, 1, Some("adb:hw:PHONE-ONE".into()));
        r.temp_path = Some(path(".droidwire-j-a1.part"));
        r
    }

    #[test]
    fn a_crash_while_copying_is_interrupted_and_restarts_on_request_only() {
        let (q, dir) = rig("crash-copy");
        drop(q);
        std::fs::write(dir.join(".droidwire-j-a1.part"), "half").unwrap();
        let q = crashed(&dir, stopped(&dir, "fine.bin", State::Running));
        assert_eq!((job(&q, "j").state, job(&q, "j").code), (State::Interrupted, Some(Code::Crash)));
        assert_eq!((hidden(&dir).len(), q.snapshot().len()), (0, 0));
        assert_eq!(q.store.attempts("j"), [(1, Some("interrupted".into()), true)]);
        assert_eq!(restart(&q, "j", RestartOptions::default()), Ok(Status::Done));
        assert_eq!((job(&q, "j").state, job(&q, "j").attempts), (State::Completed, 2));
        assert!(block(q.restart("j", RestartOptions::default())).is_err());
    }

    #[test]
    fn a_crash_after_publishing_is_completed_only_for_the_very_same_file() {
        for same in [true, false] {
            let (q, dir) = rig(if same { "crash-ours" } else { "crash-impostor" });
            drop(q);
            let dest = dir.join("fine.bin");
            std::fs::write(&dest, vec![0; 1000]).unwrap();
            let mut r = stopped(&dir, "fine.bin", State::Finalizing);
            (r.publish_proof, r.bytes_total) = (publish_proof(&dest), 1000);
            std::fs::write(dir.join(".parked"), "old").unwrap();
            r.backup_path = Some(dir.join(".parked").to_str().unwrap().into());
            if !same {
                std::fs::remove_file(&dest).unwrap();
                std::fs::write(&dest, vec![0; 1000]).unwrap(); // same name, size and content, but not our file
            }
            let q = crashed(&dir, r);
            assert_eq!(job(&q, "j").state, if same { State::Completed } else { State::Interrupted });
            assert_eq!(dir.join(".parked").exists(), !same, "the original goes only when the new file is proven to be ours");
            assert!(dest.exists());
            if !same {
                assert!(job(&q, "j").message.unwrap().contains(".parked"));
                assert!(block(q.dismiss("j")).unwrap_err().contains("still holds your original"));
                std::fs::remove_file(dir.join(".parked")).unwrap();
                block(q.dismiss("j")).unwrap();
                assert!(q.store.get("j").is_none());
            }
        }
    }

    #[test]
    fn a_crash_between_parking_and_publishing_gives_the_original_back() {
        let (q, dir) = rig("crash-parked");
        drop(q);
        std::fs::write(dir.join(".parked"), "old").unwrap();
        std::fs::write(dir.join(".droidwire-j-a1.part"), "new").unwrap();
        let mut r = stopped(&dir, "fine.bin", State::Finalizing);
        r.publish_proof = publish_proof(&dir.join(".droidwire-j-a1.part"));
        r.backup_path = Some(dir.join(".parked").to_str().unwrap().into());
        let q = crashed(&dir, r);
        assert_eq!(std::fs::read_to_string(dir.join("fine.bin")).unwrap(), "old");
        assert_eq!((hidden(&dir).len(), job(&q, "j").backup_path), (0, None));
    }

    #[test]
    fn an_upload_that_crashed_mid_replace_is_put_right_by_its_restart() {
        let (q, dir) = phone("crash-up", "true");
        drop(q);
        let local = dir.join("local.txt");
        std::fs::write(&local, "from the mac").unwrap();
        let sd = |n: &str| format!("{}/sd/{n}", dir.display());
        std::fs::write(sd("a.txt"), "old").unwrap();
        let f = file_id(Path::new(&sd("a.txt"))).unwrap();
        std::fs::rename(sd("a.txt"), sd(".parked")).unwrap();
        std::fs::write(sd(".droidwire-j-a1.part"), "half").unwrap();
        let mut r = Record::new("j", Kind::Push, "P", local.to_str().unwrap().into(), sd("a.txt"));
        (r.state, r.attempts, r.device_id) = (State::Finalizing, 1, Some("adb:hw:PHONE-ONE".into()));
        (r.dest, r.temp_path, r.backup_path) = (Some((f.2, f.3)), Some(sd(".droidwire-j-a1.part")), Some(sd(".parked")));
        let q = crashed(&dir, r);
        assert!(job(&q, "j").message.unwrap().contains(".parked"));
        assert_eq!(restart(&q, "j", RestartOptions::default()), Ok(Status::Done));
        assert_eq!(on_phone(&dir), files(&[("a.txt", "from the mac")]));
        assert_eq!(job(&q, "j").backup_path, None);
    }

    #[test]
    fn a_restart_goes_only_to_the_phone_it_belongs_to() {
        let (q, dir) = rig("identity");
        drop(q);
        let mut r = stopped(&dir, "fine.bin", State::Running);
        r.device_id = Some("adb:hw:ANOTHER-PHONE".into());
        r.device_label = "Pixel".into();
        let q = crashed(&dir, r);
        assert_eq!(block(q.restart("j", RestartOptions::default())).unwrap_err(), "Pixel is not connected");
        q.store.sql("UPDATE jobs SET device_id = NULL");
        assert!(block(q.restart("j", RestartOptions::default())).unwrap_err().contains("cannot be identified"));
        assert!(!dir.join("fine.bin").exists());
        for bad in ["unknown", "0123456789ABCDEF", "00000000", "abc", ""] {
            assert_eq!(identity(bad), None);
        }
    }

    #[test]
    fn dismissing_an_interrupted_upload_removes_its_partial_file_from_the_phone() {
        let (q, dir) = phone("dismiss-up", "true");
        drop(q);
        let part = dir.join("sd/.droidwire-j-a1.part");
        std::fs::write(&part, "half").unwrap();
        let mut r = Record::new("j", Kind::Push, "P", "/gone".into(), dir.join("sd/a").to_str().unwrap().into());
        (r.state, r.attempts, r.device_id) = (State::Running, 1, Some("adb:hw:PHONE-ONE".into()));
        r.temp_path = Some(part.to_str().unwrap().into());
        let q = crashed(&dir, r);
        // A restart that stops at the first checks must not forget where that file is
        assert_eq!(restart(&q, "j", RestartOptions::default()), Ok(Status::Error));
        assert_eq!((job(&q, "j").code, job(&q, "j").temp_path.is_some()), (Some(Code::SourceMissing), part.exists()));
        q.store.sql("UPDATE jobs SET state = 'interrupted'");
        block(q.dismiss("j")).unwrap();
        assert!(!part.exists() && q.store.list().is_empty());
    }

    #[test]
    fn a_phone_swapped_on_the_same_connection_is_refused() {
        let (q, dir) = phone("swap", "true");
        block(async {
            q.closed.store(true, Ordering::SeqCst); // hold it in the queue
            std::fs::write(dir.join("local.txt"), "x").unwrap();
            q.upload("s", dir.join("local.txt"), &format!("{}/sd/a.txt", dir.display()), p()).await.unwrap();
        });
        std::fs::write(dir.join("serial"), "PHONE-TWO").unwrap();
        q.closed.store(false, Ordering::SeqCst);
        q.pump();
        assert_eq!(wait(&q, "s", |v| v.status == Status::Error).failure_code, Some(Code::DeviceMismatch));
        assert!(on_phone(&dir).is_empty());
    }

    #[test]
    fn changed_files_need_a_confirmation_before_a_restart() {
        let (q, dir) = phone("confirm", "true");
        let local = dir.join("local.txt");
        q.closed.store(true, Ordering::SeqCst);
        std::fs::write(&local, "aaaa").unwrap();
        block(q.upload("s", local.clone(), &format!("{}/sd/a.txt", dir.display()), p())).unwrap();
        let time = std::fs::metadata(&local).unwrap().modified().unwrap();
        std::fs::write(&local, "bbbb").unwrap(); // same size, and nearly the same time
        std::fs::File::options().write(true).open(&local).unwrap().set_modified(time + Duration::from_nanos(1000)).unwrap();
        q.closed.store(false, Ordering::SeqCst);
        q.pump();
        assert_eq!(wait(&q, "s", |v| v.status == Status::Error).failure_code, Some(Code::SourceChanged));
        assert!(block(q.retry("s")).unwrap_err().contains("source file changed"));
        assert!(q.snapshot().is_empty(), "moved to the unfinished list, which asks");
        assert_eq!(block(q.summaries())[0].needs_confirm, Some("source"));
        assert_eq!(restart(&q, "s", RestartOptions { accept_source_change: true, ..Default::default() }), Ok(Status::Done));
        assert_eq!(on_phone(&dir), files(&[("a.txt", "bbbb")]));
    }

    #[test]
    fn quitting_saves_what_was_running_and_waiting() {
        let (q, dir) = rig("quit");
        for i in 0..4 {
            add(&q, &dir, &format!("s{i}"), &format!("slow{i}.bin"));
        }
        wait(&q, "s0", |v| v.transferred_bytes == 400);
        q.shutdown();
        for i in 0..200 {
            if q.snapshot().iter().filter(|v| v.status == Status::Error).count() == 3 { break; }
            assert!(i < 199);
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!((job(&q, "s0").code, job(&q, "s3").code), (Some(Code::AppQuit), Some(Code::NotStarted)));
        assert_eq!((hidden(&dir).len(), q.adb_children_empty()), (0, true));
        drop(q);
        let q = open(&dir);
        assert_eq!((q.recover(), q.snapshot().len()), (0, 0));
        assert_eq!(block(q.summaries()).iter().filter(|j| j.state == State::Interrupted && j.device_connected).count(), 4);
    }

    #[test]
    fn a_pulled_cable_is_interrupted_and_dismissing_forgets_it() {
        let (q, dir) = rig("cable");
        add(&q, &dir, "c", "cable.bin");
        assert_eq!(wait(&q, "c", |v| v.status == Status::Error).failure_code, Some(Code::Disconnected));
        assert_eq!((job(&q, "c").state, hidden(&dir).len()), (State::Interrupted, 0));
        block(q.dismiss("c")).unwrap();
        assert!(q.store.list().is_empty());
        for (said, code) in [("adb: error: device 'X' not found", Code::Disconnected), ("write: No space left on device", Code::NoSpace), ("odd", Code::Unknown)] {
            assert_eq!(classify(said), code);
        }
    }

    #[test]
    fn only_old_unknown_partial_files_are_swept() {
        let (q, dir) = rig("sweep");
        let names = [".droidwire-dl-1.part", ".droidwire-dl-2.part", ".droidwire-dl-3-a1.part", ".droidwire-other.part", "dl-4.part"];
        for (i, n) in names.iter().enumerate() {
            std::fs::write(dir.join(n), "x").unwrap();
            if i != 1 {
                let f = std::fs::File::options().write(true).open(dir.join(n)).unwrap();
                f.set_modified(std::time::SystemTime::now() - ORPHAN_AGE * 2).unwrap();
            }
        }
        let mut r = stopped(&dir, "x", State::Failed);
        r.temp_path = Some(dir.join(names[2]).to_str().unwrap().into());
        q.store.insert(&r).unwrap();
        q.sweep_orphans(&dir);
        assert_eq!(names.map(|n| dir.join(n).exists()), [false, true, true, true, true]);
    }

    #[test]
    fn a_folder_becomes_one_zip_and_leaves_nothing_else() {
        let (q, dir) = phone("zip", "true");
        let odd = "-rf it's [a]*";
        std::fs::create_dir_all(dir.join("sd").join(odd).join("empty")).unwrap();
        std::fs::write(dir.join("sd").join(odd).join("ünï.txt"), "hello").unwrap();
        std::fs::write(dir.join("out.zip"), "old").unwrap();
        block(q.download_folder("z", &format!("{}/sd/{odd}/", dir.display()), dir.join("out.zip"), p())).unwrap();
        assert_eq!(view(&q, "z").kind, Some("folder"));
        wait(&q, "z", |v| v.status == Status::Done);
        let ok = std::process::Command::new("/usr/bin/unzip").args(["-q", "out.zip", "-d", "back"]).current_dir(&dir).status().unwrap();
        assert!(ok.success() && dir.join("back").join(odd).join("empty").is_dir());
        assert_eq!(std::fs::read_to_string(dir.join("back").join(odd).join("ünï.txt")).unwrap(), "hello");
        assert_eq!((hidden(&dir).len(), job(&q, "z").verify), (0, "none".into()));
        block(q.download_folder("gone", &format!("{}/sd/nope", dir.display()), dir.join("no.zip"), p())).unwrap();
        assert_eq!(wait(&q, "gone", |v| v.status == Status::Error).failure_code, Some(Code::SourceMissing));
    }

    #[test]
    fn a_folder_download_that_is_cancelled_or_crashes_strands_nothing() {
        let (q, dir) = phone("zip-stop", "true");
        std::fs::create_dir(dir.join("sd/Pics")).unwrap();
        std::fs::write(dir.join("sd/Pics/a"), vec![0; 5000]).unwrap();
        std::fs::write(dir.join("slow"), "").unwrap();
        let source = format!("{}/sd/Pics", dir.display());
        block(q.download_folder("c", &source, dir.join("c.zip"), p())).unwrap();
        wait(&q, "c", |v| v.transferred_bytes == 5000);
        q.cancel("c");
        wait(&q, "c", |v| v.status == Status::Cancelled);
        assert!(hidden(&dir).is_empty() && q.adb_children_empty());
        drop(q);
        let mut r = stopped(&dir, "j.zip", State::Running);
        (r.kind, r.source_path) = (Kind::ZipPull, source);
        std::fs::create_dir_all(dir.join(".droidwire-j-a1.part/tree/Pics")).unwrap();
        std::fs::remove_file(dir.join("slow")).unwrap();
        let q = crashed(&dir, r);
        assert!(hidden(&dir).is_empty());
        assert_eq!(restart(&q, "j", RestartOptions::default()), Ok(Status::Done));
        assert!(dir.join("j.zip").exists() && hidden(&dir).is_empty());
    }

    impl Queue {
        fn adb_children_empty(&self) -> bool {
            self.adb.children_empty()
        }
    }

    // --- checksums ---

    fn outcome(q: &Queue, id: &str) -> (&'static str, bool) {
        let c = block(q.summaries()).into_iter().find(|j| j.id == id).unwrap().checksum.unwrap();
        (c.outcome, c.needs_recheck)
    }

    /// Lets the app die right after publishing: the file is in place, its last check and the end of the job are not saved.
    fn as_if_killed_after_publishing(q: Arc<Queue>, dir: &Path, name: &str, replaced: Option<&str>) -> Arc<Queue> {
        let proof = publish_proof(&dir.join(name)).unwrap();
        let backup = replaced.map_or("NULL".into(), |r| format!("'{r}'"));
        q.store.sql(&format!(
            "DELETE FROM job_verifications WHERE phase = 'published';
             UPDATE jobs SET state = 'finalizing', finished_at = NULL, publish_proof = '{proof}', backup_path = {backup}"
        ));
        drop(q);
        let q = open(dir);
        assert_eq!(q.recover(), 1);
        q
    }

    #[test]
    fn a_checked_download_is_read_back_and_replaces_only_when_proven() {
        let (q, dir) = rig("sum-ok");
        q.check_new.store(true, Ordering::SeqCst);
        std::fs::write(dir.join("a.bin"), "the original").unwrap();
        add(&q, &dir, "dl-1", "a.bin");
        let v = wait(&q, "dl-1", |v| matches!(v.status, Status::Done | Status::Error));
        assert!(v.status == Status::Done && v.checksum_verified && !v.checking, "{v:?}");
        assert_eq!(std::fs::read(dir.join("a.bin")).unwrap(), [0; 1000]);
        assert_eq!(hidden(&dir), [""; 0]);
        assert_eq!(outcome(&q, "dl-1"), ("verified", false));
        let checks = q.store.checks("dl-1", 1).unwrap();
        assert!(checks.len() == 2 && checks[0].digest == checks[1].digest && checks.iter().all(|c| c.source.is_some() && c.dest.is_some()));
        assert_eq!(q.store.get("dl-1").unwrap().backup_path, None);

        // Turning it off affects only what is queued afterwards
        q.check_new.store(false, Ordering::SeqCst);
        add(&q, &dir, "dl-2", "b.bin");
        assert!(!wait(&q, "dl-2", |v| v.status == Status::Done).checksum_verified);
        assert!(block(q.summaries()).iter().find(|j| j.id == "dl-2").unwrap().checksum.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_copy_that_differs_or_cannot_be_checked_is_not_published() {
        let (q, dir) = rig("sum-bad");
        q.check_new.store(true, Ordering::SeqCst);
        std::fs::write(dir.join("differs.bin"), "the original").unwrap();
        for (id, name, code, says) in
            [("dl-1", "differs.bin", Code::ChecksumMismatch, "mismatch"), ("dl-2", "toolless.bin", Code::ChecksumUnavailable, "unavailable")]
        {
            if says == "mismatch" {
                add(&q, &dir, id, name);
            } else {
                let mut rec = Record::new(id, Kind::Pull, "P", format!("/sdcard/{name}"), dir.join(name).to_str().unwrap().into());
                (rec.policy, rec.device_id) = ("required".into(), identity("PHONE-ONE"));
                q.store.insert(&rec).unwrap();
                q.insert_entry(&rec, p(), true).unwrap();
                q.pump();
            }
            let v = wait(&q, id, |v| v.status == Status::Error);
            assert_eq!(v.failure_code, Some(code), "{v:?}");
            assert_eq!(outcome(&q, id), (says, false));
        }
        assert_eq!(std::fs::read_to_string(dir.join("differs.bin")).unwrap(), "the original");
        assert!(!dir.join("toolless.bin").exists());
        assert_eq!(hidden(&dir), [""; 0]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn best_effort_goes_on_without_a_checksum_but_never_says_verified() {
        let (q, dir) = rig("sum-best");
        q.check_new.store(true, Ordering::SeqCst);
        add(&q, &dir, "dl-1", "toolless.bin");
        assert!(!wait(&q, "dl-1", |v| v.status == Status::Done).checksum_verified);
        assert_eq!(outcome(&q, "dl-1"), ("unavailable", false));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_download_killed_before_its_last_check_is_checked_again_not_copied_again() {
        let (q, dir) = rig("sum-kill");
        q.check_new.store(true, Ordering::SeqCst);
        std::fs::write(dir.join("a.bin"), "the original").unwrap();
        let original = file_id(&dir.join("a.bin")).unwrap();
        std::fs::hard_link(dir.join("a.bin"), dir.join(".droidwire-replaced-dl-1-1x")).unwrap();
        add(&q, &dir, "dl-1", "a.bin");
        wait(&q, "dl-1", |v| v.status == Status::Done);
        let aside = dir.join(".droidwire-replaced-dl-1-1x");
        assert_eq!(file_id(&aside), Some(original));
        let q = as_if_killed_after_publishing(q, &dir, "a.bin", aside.to_str());

        assert_eq!(outcome(&q, "dl-1"), ("staging-verified", true));
        assert_eq!(block(q.restart("dl-1", RestartOptions::default())).unwrap_err(), KEPT_COPY);
        assert!(aside.exists());
        assert!(block(q.dismiss("dl-1")).is_err(), "the original is still parked");
        let r = block(q.recheck("dl-1")).unwrap();
        assert_eq!((r.status, r.message), ("completed", None));
        assert!(!r.summary.unwrap().tracked);
        assert_eq!(outcome(&q, "dl-1"), ("verified", false));
        assert!(!aside.exists(), "released once proven");
        assert_eq!(q.store.get("dl-1").unwrap().backup_path, None);
        assert!(block(q.recheck("dl-1")).is_err(), "nothing left to check");
        assert!(block(q.recheck("dl-none")).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_kept_file_that_went_bad_fails_and_stays() {
        let (q, dir) = rig("sum-rot");
        q.check_new.store(true, Ordering::SeqCst);
        add(&q, &dir, "dl-1", "a.bin");
        wait(&q, "dl-1", |v| v.status == Status::Done);
        let file = dir.join("a.bin");
        // Other bytes, while size, time and inode stay: only the checksum can tell
        let time = std::fs::metadata(&file).unwrap().modified().unwrap();
        let mut f = std::fs::OpenOptions::new().write(true).open(&file).unwrap();
        std::io::Write::write_all(&mut f, b"rot").unwrap();
        f.set_modified(time).unwrap();
        drop(f);
        let q = as_if_killed_after_publishing(q, &dir, "a.bin", None);
        assert_eq!(block(q.recheck("dl-1")).unwrap().status, "mismatch");
        let rec = q.store.get("dl-1").unwrap();
        assert_eq!((rec.state, rec.code), (State::Failed, Some(Code::ChecksumMismatch)));
        assert_eq!(outcome(&q, "dl-1"), ("mismatch", false));
        assert!(file.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_required_checksum_cannot_be_skipped_by_any_caller() {
        let (q, dir) = rig("sum-gate");
        let mut rec = Record::new("dl-1", Kind::Pull, "P", "/sdcard/a".into(), dir.join("a").to_str().unwrap().into());
        rec.policy = "required".into();
        q.store.insert(&rec).unwrap();
        q.store.change("dl-1", |r| { r.attempts = 1; r.go(State::Running) }).unwrap();
        q.store.change("dl-1", |r| r.go(State::Finalizing)).unwrap();
        assert!(q.store.change("dl-1", complete).is_err());
        let one = Check { digest: Some("ab".repeat(32)), source: Some((1, 1)), dest: Some((1, 1)), ..Check::new(Phase::Published, Outcome::Verified, None) };
        assert!(q.store.change_checked("dl-1", Some(&one), complete).is_err());
        assert_eq!(q.store.checks("dl-1", 1), Some(vec![]), "a refused step records nothing");
        assert_eq!(q.store.get("dl-1").unwrap().state, State::Finalizing);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
