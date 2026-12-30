//! Mirroring: one scrcpy window at a time, started, watched and stopped by Droidwire. scrcpy is a separate program, so
//! its video is never part of our window; Back, Home and Recents are sent from here.

use crate::adb::Adb;
use crate::parse::unique_name;
use crate::queue::move_exclusive;
use crate::tools;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Notify};

/// The release native/scrcpy.sh fetches. The server must match exactly: scrcpy refuses any other, and it runs on the phone.
const VERSION: &str = "5.0.1";
const SERVER_SHA256: &str = "764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536";
/// The name macOS shows in the Dock and the menu bar while the mirror is in front.
const CLIENT: &str = "Droidwire Mirror";

const START_LIMIT: Duration = Duration::from_secs(20);
/// Wait after asking the window to close, then after SIGTERM. SIGKILL follows.
const PATIENCE: [Duration; 2] = [Duration::from_secs(3), Duration::from_secs(1)];
/// Quitting Droidwire waits at most this long for the mirror.
const QUIT_LIMIT: Duration = Duration::from_secs(5);

const ANDROID_11: u32 = 30;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    label: String,
    /// Opaque: a one-way hash of the hardware serial, so the screens can compare phones without knowing it.
    device_key: Option<String>,
    trust: &'static str,
}

/// `PhoneError` in ../src/shared/types.ts.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Problem {
    code: &'static str,
    message: String,
}

fn problem(code: &'static str, message: impl Into<String>) -> Problem {
    Problem { code, message: message.into() }
}

/// `MirrorSessionStatus` in ../src/shared/types.ts.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    generation: u64,
    session_id: Option<String>,
    state: &'static str,
    device: Option<Identity>,
    error: Option<Problem>,
    reason: Option<String>,
    started_at: Option<u64>,
    stop_outcome: Option<&'static str>,
}

impl Status {
    /// The session whose window is up.
    pub fn running(&self) -> Option<&str> {
        self.session_id.as_deref().filter(|_| self.state == "running")
    }

    /// What became of a recording, on the one status that ends its mirror.
    pub fn recording_result(&self) -> Option<String> {
        self.reason.clone()
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    quality: String,
    audio: bool,
    clipboard: bool,
    screen_off: bool,
    always_on_top: bool,
    record: bool,
}

/// `PhoneResult` in ../src/shared/types.ts.
pub fn answer<T: Serialize>(result: Result<T, Problem>) -> Value {
    match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

/// Gets every new status and, while scrcpy runs, its process.
type Publish = Box<dyn Fn(&Status, Option<i32>) + Send + Sync>;

struct Session {
    id: String,
    serial: String,
    stop: Arc<Notify>,
    pid: Option<i32>,
}

struct Inner {
    status: Status,
    /// Set from the moment a start is accepted until scrcpy is known to be gone.
    session: Option<Session>,
    closing: bool,
}

/// A recording grows under a hidden name and gets its real one only when it is complete.
struct Recording {
    part: PathBuf,
    dir: PathBuf,
    name: String,
}

struct Prepared {
    child: Child,
    lines: mpsc::UnboundedReceiver<String>,
    recording: Option<Recording>,
}

pub struct Mirror {
    adb: Arc<Adb>,
    dir: PathBuf,
    /// The digest of the bundled server file; tests bring their own.
    server_sha256: String,
    helper: OnceLock<Result<(), Problem>>,
    inner: Mutex<Inner>,
    publish: Publish,
    start_limit: Duration,
    patience: [Duration; 2],
}

pub fn find_helper(resources: Option<PathBuf>) -> PathBuf {
    std::env::var_os("DROIDWIRE_MIRROR_DIR").map(PathBuf::from).or(resources.map(|r| r.join("mirror"))).unwrap_or_default()
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default()
}

/// Goes into a window title: printable ASCII only, and short.
fn safe_label(model: &str) -> String {
    let printable: String = model.chars().filter(|c| (' '..='~').contains(c)).collect();
    let label: String = printable.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(40).collect();
    if label.is_empty() { "Phone".into() } else { label }
}

/// Serials that many phones share, or that say nothing. They cannot tell one phone from another.
fn is_placeholder(serial: &str) -> bool {
    let id = serial.to_lowercase();
    let known = ["unknown", "undefined", "0123456789abcdef", "1234567890abcdef", "abcdef0123456789", "android", "emulator", "default", "serialno"];
    !(6..=64).contains(&id.len())
        || known.contains(&id.as_str())
        || id.bytes().all(|b| b == id.as_bytes()[0])
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn identity(model: &str, hardware: &str) -> Identity {
    let device_key = (!is_placeholder(hardware)).then(|| {
        let digest = Sha256::digest(format!("droidwire-device-key:{hardware}"));
        digest.iter().take(16).map(|b| format!("{b:02x}")).collect::<String>()
    });
    Identity { label: safe_label(model), trust: if device_key.is_some() { "verified" } else { "unverified" }, device_key }
}

fn arguments(serial: &str, label: &str, o: &Options, record_to: Option<&Path>) -> Result<Vec<String>, Problem> {
    let (size, rate, fps) = match o.quality.as_str() {
        "low" => (1024, "2M", 30),
        "balanced" => (1600, "6M", 60),
        "high" => (1920, "12M", 60),
        _ => return Err(problem("INVALID_REQUEST", "That quality is not known.")),
    };
    let mut args = vec![
        format!("--serial={serial}"),
        format!("--window-title=Droidwire - {label}"),
        format!("--max-size={size}"),
        format!("--video-bit-rate={rate}"),
        format!("--max-fps={fps}"),
        "--no-terminal-title".into(),
    ];
    let mut flag = |on: bool, name: &str| if on { args.push(name.into()) };
    flag(!o.audio, "--no-audio");
    flag(!o.clipboard, "--no-clipboard-autosync");
    flag(o.screen_off, "--turn-screen-off");
    flag(o.always_on_top, "--always-on-top");
    if let Some(path) = record_to {
        args.extend([format!("--record={}", path.display()), "--record-format=mp4".into()]);
    }
    Ok(args)
}

/// scrcpy prints this when the first picture from the phone is on screen. Starting, or finding the phone, proves less.
fn shows_picture(line: &str) -> bool {
    line.starts_with("INFO: Texture")
}

/// What scrcpy said went wrong, unless it names a path or the phone's serial.
fn last_error(line: &str, serial: &str) -> Option<String> {
    let said = line.strip_prefix("[server] ").unwrap_or(line).strip_prefix("ERROR: ")?;
    (!said.contains('/') && !said.contains(serial)).then(|| said.chars().take(200).collect())
}

/// Starts scrcpy on a terminal of its own. Without one it holds its messages back, and when Droidwire dies, however that
/// happens, the terminal closes and macOS ends scrcpy with it.
fn spawn(mut cmd: std::process::Command) -> std::io::Result<(Child, mpsc::UnboundedReceiver<String>)> {
    let (mut ours, mut theirs) = (0, 0);
    let none = std::ptr::null_mut();
    // SAFETY: openpty only writes the two descriptors; the other arguments may be null.
    if unsafe { libc::openpty(&mut ours, &mut theirs, none, none.cast(), none.cast()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: openpty just gave us these two, and nobody else owns them.
    let (ours, theirs) = unsafe { (OwnedFd::from_raw_fd(ours), OwnedFd::from_raw_fd(theirs)) };
    for fd in [&ours, &theirs] {
        // SAFETY: fcntl on a descriptor we own. Another program must not inherit it and keep the terminal open.
        unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    cmd.stdin(Stdio::from(theirs.try_clone()?)).stdout(Stdio::from(theirs.try_clone()?)).stderr(Stdio::from(theirs));
    // SAFETY: setsid and ioctl are async-signal-safe, and nothing here allocates.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() != -1 && libc::ioctl(0, libc::TIOCSCTTY as _, 0) != -1 {
            true => Ok(()),
            false => Err(std::io::Error::last_os_error()),
        });
    }
    let child = Command::from(cmd).kill_on_drop(true).spawn()?;
    let (tx, rx) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let (mut pipe, mut line) = (BufReader::new(std::fs::File::from(ours)), Vec::new());
        // Reads on after nobody listens any more: a full terminal would block scrcpy
        while matches!(pipe.read_until(b'\n', &mut line), Ok(1..)) {
            let _ = tx.send(String::from_utf8_lossy(&line).trim().to_string());
            line.clear();
        }
    });
    Ok((child, rx))
}

/// Asks the window to close, as Cmd+Q would. scrcpy ignores signals while the phone's picture stands still.
fn ask_to_quit(pid: i32) {
    let asked = objc2::rc::autoreleasepool(|_| {
        objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid).is_some_and(|app| app.terminate())
    });
    if !asked {
        signal(pid, libc::SIGINT); // no window yet
    }
}

/// macOS lets the app in front hand over to another; from the background this does nothing, which is right.
fn bring_forward(pid: i32) {
    objc2::rc::autoreleasepool(|_| {
        if let Some(app) = objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
            app.activateWithOptions(objc2_app_kit::NSApplicationActivationOptions::empty());
        }
    });
}

fn signal(pid: i32, which: i32) {
    // SAFETY: plain kill(2) on a child this process spawned and has not reaped yet.
    unsafe { libc::kill(pid, which) };
}

impl Recording {
    fn new(dir: PathBuf, id: &str) -> Self {
        // The name the queue gives its own partial downloads, so a leftover is swept up like theirs
        let part = dir.join(format!(".droidwire-dl-{id}.part"));
        Recording { part, dir, name: format!("Phone recording {}.mp4", chrono::Local::now().format("%Y-%m-%d at %H.%M.%S")) }
    }

    /// Returns what to tell the user.
    fn finish(self, complete: bool) -> String {
        let place = |name: &str| move_exclusive(&self.part, &self.dir.join(name)).unwrap_or(false).then(|| name.to_string());
        if complete {
            let saved = place(&self.name).or_else(|| place(&unique_name(&self.name, |c| self.dir.join(c).exists())));
            if let Some(name) = saved {
                return format!("Recording saved to your Droidwire downloads folder as \"{name}\".");
            }
        }
        let _ = std::fs::remove_file(&self.part);
        "The recording could not be finished, so it was not saved.".into()
    }
}

impl Mirror {
    pub fn new(adb: Arc<Adb>, dir: PathBuf, publish: Publish) -> Arc<Self> {
        Arc::new(Self::with(adb, dir, SERVER_SHA256.into(), publish))
    }

    fn with(adb: Arc<Adb>, dir: PathBuf, server_sha256: String, publish: Publish) -> Self {
        let status = Status { generation: 0, session_id: None, state: "idle", device: None, error: None, reason: None, started_at: None, stop_outcome: None };
        let inner = Mutex::new(Inner { status, session: None, closing: false });
        Mirror { adb, dir, server_sha256, helper: OnceLock::new(), inner, publish, start_limit: START_LIMIT, patience: PATIENCE }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Announced under the lock, so the screens get every state in order.
    fn set(&self, inner: &mut Inner, change: impl FnOnce(&mut Status)) {
        inner.status.stop_outcome = None;
        change(&mut inner.status);
        inner.status.generation += 1;
        (self.publish)(&inner.status, inner.session.as_ref().and_then(|s| s.pid));
    }

    fn check_helper(&self) -> Result<(), Problem> {
        let check = || {
            let missing = || problem("HELPER_MISSING", "The mirroring program is missing from this copy of Droidwire. Install Droidwire again.");
            if !self.dir.join(CLIENT).is_file() {
                return Err(missing());
            }
            let server = std::fs::read(self.dir.join("scrcpy-server")).map_err(|_| missing())?;
            let digest: String = Sha256::digest(server).iter().map(|b| format!("{b:02x}")).collect();
            match digest == self.server_sha256 {
                true => Ok(()),
                false => Err(problem("HELPER_VERSION", "The mirroring program was changed after Droidwire was built. Install Droidwire again.")),
            }
        };
        self.helper.get_or_init(check).clone()
    }

    async fn identify(&self, serial: &str) -> Result<Identity, Problem> {
        let gone = || problem("DEVICE_DISCONNECTED", "The selected phone is not connected.");
        let (ready, _) = self.adb.devices().await.map_err(|_| gone())?;
        if !ready.iter().any(|d| d.serial == serial) {
            return Err(gone());
        }
        let hardware = self.adb.hardware_serial(serial).await.map_err(|_| gone())?;
        Ok(identity(&self.adb.model(serial).await, &hardware))
    }

    pub fn status(&self) -> Status {
        self.lock().status.clone()
    }

    #[cfg(feature = "harness")]
    pub fn pid(&self) -> Option<i32> {
        self.lock().session.as_ref()?.pid
    }

    pub fn runs(&self, id: &str) -> bool {
        let inner = self.lock();
        inner.status.state == "running" && inner.session.as_ref().is_some_and(|s| s.id == id)
    }

    pub async fn capabilities(&self, serial: &str) -> Result<Value, Problem> {
        let device = self.identify(serial).await?;
        let sdk = self.adb.shell(serial, "getprop ro.build.version.sdk").await.ok().and_then(|v| v.trim().parse::<u32>().ok());
        let helper = self.check_helper();
        let row = |id: &str, why_not: Option<&str>| match why_not {
            Some(reason) => json!({ "id": id, "state": "unavailable", "reason": reason, "evidence": "probed" }),
            None => json!({ "id": id, "state": "available", "reason": "", "evidence": "probed" }),
        };
        let blocked = helper.as_ref().err().map(|p| p.message.as_str());
        let no_audio = sdk.is_none_or(|v| v < ANDROID_11).then_some("Needs Android 11 or later on the phone.");
        let mut rows: Vec<Value> = ["mirror", "mirror.clipboard", "mirror.screenOff", "mirror.alwaysOnTop", "mirror.record", "controls.navigation"]
            .map(|id| row(id, blocked))
            .into();
        rows.push(row("mirror.audio", blocked.or(no_audio)));
        Ok(json!({
            "generatedAt": now_ms(),
            "helperVersion": helper.is_ok().then_some(VERSION),
            "helperServerVerified": match &helper { Ok(()) => Some(true), Err(p) if p.code == "HELPER_VERSION" => Some(false), Err(_) => None },
            "device": device,
            "capabilities": rows,
        }))
    }

    /// Resolves once scrcpy runs; "running" follows when its first picture is up. `downloads` is asked only for a recording.
    pub async fn start(self: &Arc<Self>, options: Options, serial: String, expected: Option<String>, downloads: impl FnOnce() -> Result<PathBuf, String>) -> Result<Status, Problem> {
        let expected = expected.ok_or_else(|| problem("IDENTITY_UNVERIFIED", "This phone does not report a usable serial number, so it cannot be mirrored."))?;
        self.check_helper()?;
        let stop = Arc::new(Notify::new());
        static COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = format!("mirror-{}-{}", now_ms(), COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        {
            let mut inner = self.lock();
            if inner.closing {
                return Err(problem("BUSY", "Droidwire is closing."));
            }
            if inner.session.is_some() {
                return Err(problem("BUSY", "A phone is already being mirrored."));
            }
            inner.session = Some(Session { id: id.clone(), serial: serial.clone(), stop: stop.clone(), pid: None });
            self.set(&mut inner, |s| *s = Status { session_id: Some(id.clone()), state: "starting", device: None, error: None, reason: None, started_at: None, ..s.clone() });
        }
        let prepared = tokio::select! {
            p = self.prepare(&id, &options, &serial, &expected, downloads) => p,
            _ = stop.notified() => Err(problem("CANCELLED", "The mirror start was cancelled.")),
        };
        match prepared {
            Ok(prepared) => {
                let (me, status) = (self.clone(), self.status());
                tokio::spawn(async move { me.watch(prepared, serial, stop).await });
                Ok(status)
            }
            Err(p) => {
                let mut inner = self.lock();
                inner.session = None;
                self.set(&mut inner, |s| (s.state, s.session_id, s.device) = ("idle", None, None));
                Err(p)
            }
        }
    }

    async fn prepare(&self, id: &str, options: &Options, serial: &str, expected: &str, downloads: impl FnOnce() -> Result<PathBuf, String>) -> Result<Prepared, Problem> {
        let device = self.identify(serial).await?;
        if device.device_key.as_deref() != Some(expected) {
            return Err(problem("DEVICE_IDENTITY_CHANGED", "The phone on this connection is not the one you selected. Select it again."));
        }
        let recording = match options.record {
            true => Some(Recording::new(downloads().map_err(|e| problem("INVALID_REQUEST", e))?, id)),
            false => None,
        };
        let mut cmd = std::process::Command::new(self.dir.join(CLIENT));
        cmd.args(arguments(serial, &device.label, options, recording.as_ref().map(|r| r.part.as_path()))?);
        // Only what adb and scrcpy need; an SDL or ANDROID variable from the user's shell could change what they do
        let kept = ["HOME", "TMPDIR", "USER", "LANG", "ANDROID_ADB_SERVER_PORT", "ANDROID_ADB_SERVER_ADDRESS", "ADB_SERVER_SOCKET", "ANDROID_USER_HOME", "ADB_VENDOR_KEYS"];
        cmd.env_clear().envs(kept.iter().filter_map(|k| Some((k, std::env::var_os(k)?))));
        cmd.env("PATH", "/usr/bin:/bin").env("ADB", &self.adb.bin).env("SCRCPY_SERVER_PATH", self.dir.join("scrcpy-server")).env("SCRCPY_ICON_DIR", &self.dir);
        let (child, lines) = spawn(cmd).map_err(|_| problem("HELPER_EXITED", "The mirroring program could not be started."))?;
        let mut inner = self.lock();
        inner.session.iter_mut().for_each(|s| s.pid = child.id().map(|p| p as i32));
        self.set(&mut inner, |s| s.device = Some(device));
        Ok(Prepared { child, lines, recording })
    }

    /// Follows scrcpy from its start to its end, and is the only place that ends it.
    async fn watch(&self, p: Prepared, serial: String, stop: Arc<Notify>) {
        let Prepared { mut child, mut lines, recording } = p;
        let pid = child.id().map(|p| p as i32);
        let send = |which| pid.into_iter().for_each(|p| signal(p, which));
        let (mut picture, mut stopping, mut recorded, mut said) = (false, false, false, None);
        let mut failed: Option<Problem> = None;
        let mut heard = |line: String| {
            recorded |= line.contains("Recording complete");
            said = last_error(&line, &serial).or(said.take());
            shows_picture(&line)
        };
        let mut escalate = [libc::SIGTERM, libc::SIGKILL].into_iter().zip(self.patience.into_iter().skip(1).map(Some).chain([None]));
        let deadline = tokio::time::sleep(self.start_limit);
        tokio::pin!(deadline);
        let exit = loop {
            tokio::select! {
                exit = child.wait() => break exit,
                Some(line) = lines.recv() => {
                    if heard(line) && !picture && !stopping {
                        picture = true;
                        self.set(&mut self.lock(), |s| (s.state, s.started_at) = ("running", Some(now_ms())));
                        pid.into_iter().for_each(bring_forward);
                    }
                }
                _ = stop.notified(), if !stopping => {
                    stopping = true;
                    self.set(&mut self.lock(), |s| s.state = "stopping");
                    pid.into_iter().for_each(ask_to_quit);
                    deadline.as_mut().reset(tokio::time::Instant::now() + self.patience[0]);
                }
                _ = &mut deadline, if stopping || !picture => {
                    if !stopping {
                        stopping = true;
                        failed = Some(problem("START_TIMEOUT", "The phone sent no picture in time. Unlock it and try again."));
                        self.set(&mut self.lock(), |s| (s.state, s.error) = ("failed", failed.clone()));
                        pid.into_iter().for_each(ask_to_quit);
                        deadline.as_mut().reset(tokio::time::Instant::now() + self.patience[0]);
                    } else if let Some((which, wait)) = escalate.next() {
                        send(which);
                        deadline.as_mut().reset(tokio::time::Instant::now() + wait.unwrap_or(Duration::from_secs(3600)));
                    }
                }
            }
        };
        // Its last words may still be on the way
        while let Ok(Some(line)) = tokio::time::timeout(Duration::from_millis(300), lines.recv()).await {
            heard(line);
        }
        let saved = recording.map(|r| r.finish(recorded));
        let mut inner = self.lock();
        inner.session = None;
        self.set(&mut inner, |s| {
            let outcome = judge(exit.ok(), picture, stopping, said);
            s.started_at = None;
            s.reason = saved;
            match failed.map_or(outcome, Err) {
                Ok(how) => (s.state, s.device, s.error, s.stop_outcome) = ("idle", None, None, how),
                Err(p) => (s.state, s.error) = ("failed", Some(p)),
            }
        });
    }

    /// Resolves when the mirror is gone. Any id but the current session's changes nothing.
    pub async fn stop(&self, id: &str) -> Status {
        let ours = |inner: &Inner| inner.session.as_ref().filter(|s| s.id == id).map(|s| s.stop.clone());
        let found = ours(&self.lock());
        if let Some(stop) = found {
            stop.notify_one();
            let end = Instant::now() + Duration::from_secs(10);
            while Instant::now() < end && ours(&self.lock()).is_some() {
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        }
        self.status()
    }

    /// Ejecting a phone ends its mirror.
    pub fn stop_for(&self, serial: &str) {
        if let Some(s) = self.lock().session.as_ref().filter(|s| s.serial == serial) {
            s.stop.notify_one();
        }
    }

    pub async fn nav(&self, id: &str, action: &str) -> Result<Value, Problem> {
        let key = match action {
            "back" | "home" => action,
            "recents" => "overview",
            _ => return Err(problem("INVALID_REQUEST", "That control is not known.")),
        };
        let bound = {
            let inner = self.lock();
            let running = inner.status.state == "running";
            inner.session.as_ref().filter(|s| running && s.id == id).map(|s| (s.serial.clone(), inner.status.device.clone()))
        };
        let (serial, device) = bound.ok_or_else(|| problem("NOT_FOUND", "The mirror is not running."))?;
        // Over Wi-Fi the same address can lead to another phone later
        if Some(self.identify(&serial).await?) != device {
            return Err(problem("DEVICE_IDENTITY_CHANGED", "The phone behind this mirror changed."));
        }
        tools::press(&self.adb, &serial, key).await.map_err(|m| problem("REFUSED_BY_ANDROID", m))?;
        Ok(json!({ "action": action }))
    }

    /// Quit path: blocks until the mirror is gone, so a recording is finished before Droidwire is.
    pub fn shutdown(&self) {
        let mut inner = self.lock();
        inner.closing = true;
        if let Some(s) = &inner.session {
            s.stop.notify_one();
        }
        drop(inner);
        let end = Instant::now() + QUIT_LIMIT;
        while Instant::now() < end && self.lock().session.is_some() {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Ok: the mirror ended as it should, with how a requested stop went. Err: it ended by itself.
fn judge(exit: Option<ExitStatus>, picture: bool, stopping: bool, said: Option<String>) -> Result<Option<&'static str>, Problem> {
    let (code, signal) = (exit.and_then(|e| e.code()), exit.and_then(|e| e.signal()));
    if stopping {
        return Ok(Some(match (code, signal) {
            (_, Some(libc::SIGKILL)) => "force-killed",
            (_, Some(libc::SIGTERM)) => "terminated",
            (Some(0), _) | (_, Some(libc::SIGINT)) => "clean",
            _ => "error",
        }));
    }
    match (code, picture) {
        // The user closed the window
        (Some(0), _) => Ok(None),
        // scrcpy's exit code for a phone that went away
        (Some(2), true) => Err(problem("DEVICE_DISCONNECTED", "The phone was disconnected, so the mirror closed.")),
        (_, true) => Err(problem("HELPER_EXITED", "The mirror stopped unexpectedly.")),
        (_, false) => {
            let why = said.map(|s| format!(" It said: {s}")).unwrap_or_default();
            Err(problem("HELPER_EXITED", format!("The mirror could not start.{why}")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// A stand-in phone, and a stand-in scrcpy that runs `script`.
    fn rig(script: &str) -> (Arc<Mirror>, PathBuf, Arc<Mutex<Vec<String>>>) {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("dw-mirror-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        let program = |name: &str, text: String| {
            std::fs::write(dir.join(name), text).unwrap();
            std::fs::set_permissions(dir.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let here = dir.display();
        std::fs::write(dir.join("serial"), "HW-12345").unwrap();
        program("adb", format!("#!/bin/sh\n[ \"$1\" = devices ] && printf 'List of devices attached\\nP\\tdevice\\n' && exit\ncase \"$4\" in *ro.serialno) cat '{here}/serial';; *model) echo 'edge  20 ü';; *sdk) echo 33;; input*) echo \"$4\" >>'{here}/keys';; esac\n"));
        program(CLIENT, format!("#!/bin/sh\nprintf '%s\\n' \"$@\" >'{here}/args'\n{script}\n"));
        std::fs::write(dir.join("scrcpy-server"), "server").unwrap();
        let digest: String = Sha256::digest("server").iter().map(|b| format!("{b:02x}")).collect();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let publish = Box::new(move |s: &Status, _: Option<i32>| log.lock().unwrap().push(s.state.to_string()));
        let mut m = Mirror::with(Arc::new(Adb::new(dir.join("adb"))), dir.clone(), digest, publish);
        (m.start_limit, m.patience) = (Duration::from_secs(4), [Duration::from_millis(400), Duration::from_millis(400)]);
        (Arc::new(m), dir, seen)
    }

    fn key() -> Option<String> {
        identity("", "HW-12345").device_key
    }

    async fn begin(m: &Arc<Mirror>, dir: &Path, record: bool) -> Result<Status, Problem> {
        let dir = dir.to_path_buf();
        m.start(Options { quality: "balanced".into(), record, ..Default::default() }, "P".into(), key(), move || Ok(dir)).await
    }

    async fn reach(m: &Mirror, state: &str) -> Status {
        for _ in 0..400 {
            if m.status().state == state {
                return m.status();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never {state}: {:?}", m.status());
    }

    const PICTURE: &str = "echo 'INFO: Texture (VideoToolbox): 460x1024'";

    #[test]
    fn arguments_carry_only_what_was_chosen() {
        let all = Options { quality: "low".into(), audio: true, clipboard: true, screen_off: true, always_on_top: true, record: true };
        let args = arguments("-x", "Phone", &all, Some(Path::new("/d/a.part"))).unwrap();
        assert_eq!(args[0], "--serial=-x");
        assert!(["--turn-screen-off", "--always-on-top", "--record=/d/a.part", "--record-format=mp4"].iter().all(|a| args.contains(&a.to_string())));
        assert!(!args.iter().any(|a| a == "--no-audio" || a == "--no-clipboard-autosync"));
        let plain = arguments("P", "Phone", &Options { quality: "high".into(), ..Default::default() }, None).unwrap();
        assert!(["--no-audio", "--no-clipboard-autosync", "--max-size=1920"].iter().all(|a| plain.contains(&a.to_string())));
        assert!(!plain.iter().any(|a| a.starts_with("--record") || a == "--turn-screen-off"));
        assert_eq!(arguments("P", "x", &Options::default(), None).unwrap_err().code, "INVALID_REQUEST");
    }

    #[test]
    fn a_shared_serial_identifies_nobody() {
        for bad in ["", "abc", "unknown", "0123456789ABCDEF", "0000000000", "has space1"] {
            assert_eq!(identity("Pixel", bad).device_key, None, "{bad}");
        }
        let id = identity("  Pixel\n 4a \u{1b}[31mü", "HW-12345");
        assert_eq!((id.label.as_str(), id.trust), ("Pixel 4a [31m", "verified"));
        assert!(!id.device_key.clone().unwrap().contains("12345"));
        assert_ne!(id.device_key, identity("Pixel", "HW-12346").device_key);
        assert_eq!(identity("\u{7}", "HW-12345").label, "Phone");
    }

    #[test]
    fn errors_that_name_a_path_or_the_phone_are_not_repeated() {
        assert_eq!(last_error("[server] ERROR: Could not create encoder", "P1").as_deref(), Some("Could not create encoder"));
        for line in ["INFO: fine", "ERROR: no /Users/me/file", "ERROR: device P1 is offline"] {
            assert_eq!(last_error(line, "P1"), None);
        }
    }

    #[tokio::test]
    async fn it_runs_once_the_picture_is_up_and_stops_cleanly() {
        let (m, dir, seen) = rig(&format!("[ -t 1 ] || exit 9\ntrap 'exit 0' INT\n{PICTURE}\nwhile :; do sleep 0.05; done"));
        let started = begin(&m, &dir, false).await.unwrap();
        let running = reach(&m, "running").await;
        assert_eq!((running.device.as_ref().unwrap().label.as_str(), running.started_at.is_some()), ("edge 20", true));
        assert_eq!(begin(&m, &dir, false).await.unwrap_err().code, "BUSY");
        assert_eq!(m.stop("mirror-0-0").await.state, "running");
        let done = m.stop(started.session_id.as_deref().unwrap()).await;
        assert_eq!((done.state, done.stop_outcome, done.device), ("idle", Some("clean"), None));
        assert_eq!(*seen.lock().unwrap(), ["starting", "starting", "running", "stopping", "idle"]);
        begin(&m, &dir, false).await.unwrap();
        reach(&m, "running").await;
        m.shutdown_from_test().await;
        assert_eq!(begin(&m, &dir, false).await.unwrap_err().code, "BUSY");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn one_that_will_not_stop_is_killed_and_said_so() {
        let (m, dir, _) = rig(&format!("trap '' INT TERM\n{PICTURE}\nwhile :; do sleep 0.05; done"));
        let id = begin(&m, &dir, true).await.unwrap().session_id.unwrap();
        reach(&m, "running").await;
        std::fs::write(dir.join(format!(".droidwire-dl-{id}.part")), "half").unwrap();
        let done = m.stop(&id).await;
        assert_eq!((done.state, done.stop_outcome), ("idle", Some("force-killed")));
        assert!(done.reason.unwrap().contains("not saved"));
        assert!(!dir.join(format!(".droidwire-dl-{id}.part")).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn how_it_ends_by_itself() {
        for (script, state, code, text) in [
            (format!("{PICTURE}; sleep 0.2; exit 0"), "idle", None, ""),
            (format!("{PICTURE}; sleep 0.2; exit 2"), "failed", Some("DEVICE_DISCONNECTED"), "disconnected"),
            (format!("{PICTURE}; sleep 0.2; exit 1"), "failed", Some("HELPER_EXITED"), "unexpectedly"),
            ("echo 'ERROR: Encoder refused'; exit 1".into(), "failed", Some("HELPER_EXITED"), "Encoder refused"),
            ("exec sleep 30".into(), "failed", Some("START_TIMEOUT"), "Unlock"),
        ] {
            let (m, dir, _) = rig(&script);
            begin(&m, &dir, false).await.unwrap();
            let end = reach(&m, state).await;
            assert_eq!((end.error.as_ref().map(|e| e.code), end.stop_outcome), (code, None), "{script}");
            assert!(end.error.map(|e| e.message).unwrap_or_default().contains(text), "{script}");
            while m.lock().session.is_some() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            begin(&m, &dir, false).await.expect("can start again");
            m.shutdown_from_test().await;
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn a_recording_gets_its_name_only_when_complete() {
        let record = "f=$(sed -n 's/^--record=//p' \"$(dirname \"$0\")/args\"); echo film >\"$f\"";
        let (m, dir, _) = rig(&format!("{record}\n{PICTURE}\nsleep 0.2\necho 'INFO: Recording complete to mp4 file: x'"));
        begin(&m, &dir, true).await.unwrap();
        reach(&m, "running").await;
        let reason = reach(&m, "idle").await.reason.unwrap();
        let name = reason.split('"').nth(1).unwrap();
        assert!(name.starts_with("Phone recording ") && name.ends_with(".mp4"));
        assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), "film\n");
        let r = Recording { part: dir.join("p"), dir: dir.clone(), name: name.into() };
        std::fs::write(&r.part, "second").unwrap();
        assert!(r.finish(true).contains("(1).mp4"));
        assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), "film\n");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn the_wrong_phone_is_refused() {
        let (m, dir, _) = rig(PICTURE);
        assert_eq!(m.start(Options::default(), "P".into(), None, || unreachable!()).await.unwrap_err().code, "IDENTITY_UNVERIFIED");
        let missing = m.start(Options { quality: "low".into(), ..Default::default() }, "Q".into(), key(), || unreachable!()).await;
        assert_eq!(missing.unwrap_err().code, "DEVICE_DISCONNECTED");
        std::fs::write(dir.join("serial"), "HW-99999").unwrap();
        assert_eq!(begin(&m, &dir, false).await.unwrap_err().code, "DEVICE_IDENTITY_CHANGED");
        assert_eq!((m.status().state, dir.join("args").exists()), ("idle", false));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn navigation_reaches_only_the_mirrored_phone() {
        let (m, dir, _) = rig(&format!("{PICTURE}\nexec sleep 30"));
        assert_eq!(m.nav("x", "back").await.unwrap_err().code, "NOT_FOUND");
        let id = begin(&m, &dir, false).await.unwrap().session_id.unwrap();
        reach(&m, "running").await;
        for action in ["back", "home", "recents"] {
            m.nav(&id, action).await.unwrap();
        }
        assert_eq!(m.nav(&id, "power").await.unwrap_err().code, "INVALID_REQUEST");
        std::fs::write(dir.join("serial"), "HW-99999").unwrap();
        assert_eq!(m.nav(&id, "home").await.unwrap_err().code, "DEVICE_IDENTITY_CHANGED");
        assert_eq!(std::fs::read_to_string(dir.join("keys")).unwrap(), "input keyevent 4\ninput keyevent 3\ninput keyevent 187\n");
        m.stop_for("Q");
        assert_eq!(m.status().state, "running");
        m.stop_for("P");
        reach(&m, "idle").await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_changed_helper_is_not_run() {
        let (m, dir, _) = rig(PICTURE);
        std::fs::write(dir.join("scrcpy-server"), "other").unwrap();
        assert_eq!(begin(&m, &dir, false).await.unwrap_err().code, "HELPER_VERSION");
        let c = m.capabilities("P").await.unwrap();
        assert_eq!((&c["helperServerVerified"], &c["capabilities"][0]["state"]), (&json!(false), &json!("unavailable")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    impl Mirror {
        async fn shutdown_from_test(self: &Arc<Self>) {
            let me = self.clone();
            tokio::task::spawn_blocking(move || me.shutdown()).await.unwrap();
            assert!(self.lock().session.is_none());
        }
    }
}
