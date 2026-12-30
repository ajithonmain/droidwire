//! Mirroring: one scrcpy window at a time, started, watched and stopped by Droidwire. scrcpy is a separate program, so
//! its video is never part of our window; Back, Home and Recents are sent from here. A recording is a second scrcpy without
//! a window, so it can start and stop while the mirror runs, and the mirror does not notice.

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
    /// "off", "starting", "on" or "saving".
    recording: &'static str,
    /// What became of the last recording of this mirror.
    recorded: Option<String>,
}

impl Problem {
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl Status {
    /// The session whose window is up.
    pub fn running(&self) -> Option<&str> {
        self.session_id.as_deref().filter(|_| self.state == "running")
    }

}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    quality: String,
    audio: bool,
    screen_off: bool,
    always_on_top: bool,
}

/// `PhoneResult` in ../src/shared/types.ts.
pub fn answer<T: Serialize>(result: Result<T, Problem>) -> Value {
    match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

/// What the rest of Droidwire hears about.
pub enum Event<'a> {
    /// Every new status and, while scrcpy runs, its process.
    Changed(&'a Status, Option<i32>),
    Recorded(&'a str),
}
type Publish = Box<dyn Fn(Event) + Send + Sync>;

struct Session {
    id: String,
    serial: String,
    stop: Arc<Notify>,
    pid: Option<i32>,
    options: Options,
}

struct Inner {
    status: Status,
    /// Set from the moment a start is accepted until scrcpy is known to be gone.
    session: Option<Session>,
    /// Ends the recording. Set until its file is saved or gone, which may be a moment after the mirror ended.
    tape: Option<Arc<Notify>>,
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
pub fn safe_label(model: &str) -> String {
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

/// Both the mirror and a recording of it: the phone, the picture and whether there is sound.
fn common(serial: &str, o: &Options) -> Result<Vec<String>, Problem> {
    let (size, rate, fps) = match o.quality.as_str() {
        "low" => (1024, "2M", 30),
        "balanced" => (1600, "6M", 60),
        "high" => (1920, "12M", 60),
        _ => return Err(problem("INVALID_REQUEST", "That quality is not known.")),
    };
    let mut args = vec![
        format!("--serial={serial}"),
        format!("--max-size={size}"),
        format!("--video-bit-rate={rate}"),
        format!("--max-fps={fps}"),
        "--no-terminal-title".into(),
    ];
    if !o.audio {
        args.push("--no-audio".into());
    }
    Ok(args)
}

fn arguments(serial: &str, label: &str, o: &Options) -> Result<Vec<String>, Problem> {
    let mut args = common(serial, o)?;
    // The clipboard is Droidwire's own feature (clip.rs), with or without a mirror
    args.extend([format!("--window-title=Droidwire - {label}"), "--no-clipboard-autosync".into()]);
    let mut flag = |on: bool, name: &str| if on { args.push(name.into()) };
    flag(o.screen_off, "--turn-screen-off");
    flag(o.always_on_top, "--always-on-top");
    Ok(args)
}

/// Sound is recorded when the mirror plays it. Taking it otherwise would silence the phone without being asked to.
fn recorder(serial: &str, o: &Options, to: &Path) -> Result<Vec<String>, Problem> {
    let mut args = common(serial, o)?;
    args.extend(["--no-window", "--no-playback", "--no-control", "--record-format=mp4"].map(String::from));
    args.push(format!("--record={}", to.display()));
    Ok(args)
}

/// scrcpy prints this when the first picture from the phone is on screen. Starting, or finding the phone, proves less.
pub fn shows_picture(line: &str) -> bool {
    line.starts_with("INFO: Texture")
}

/// What scrcpy said went wrong, unless it names a path or the phone's serial.
pub fn last_error(line: &str, serial: &str) -> Option<String> {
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
pub fn ask_to_quit(pid: i32) {
    let asked = objc2::rc::autoreleasepool(|_| {
        objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid).is_some_and(|app| app.terminate())
    });
    if !asked {
        signal(pid, libc::SIGINT); // no window yet
    }
}

/// macOS lets the app in front hand over to another; from the background this does nothing, which is right.
pub fn bring_forward(pid: i32) {
    objc2::rc::autoreleasepool(|_| {
        if let Some(app) = objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
            app.activateWithOptions(objc2_app_kit::NSApplicationActivationOptions::empty());
        }
    });
}

pub fn signal(pid: i32, which: i32) {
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
        let status = Status { generation: 0, session_id: None, state: "idle", device: None, error: None, reason: None, started_at: None, stop_outcome: None, recording: "off", recorded: None };
        let inner = Mutex::new(Inner { status, session: None, tape: None, closing: false });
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
        (self.publish)(Event::Changed(&inner.status, inner.session.as_ref().and_then(|s| s.pid)));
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

    /// The mirroring program is whole and this phone is connected.
    pub async fn ready(&self, serial: &str) -> Result<(), Problem> {
        self.check_helper()?;
        self.identify(serial).await.map(drop)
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
        let mut rows: Vec<Value> = ["mirror", "mirror.screenOff", "mirror.alwaysOnTop", "mirror.record", "controls.navigation"]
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

    /// Resolves once scrcpy runs; "running" follows when its first picture is up.
    pub async fn start(self: &Arc<Self>, options: Options, serial: String, expected: Option<String>) -> Result<Status, Problem> {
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
            inner.session = Some(Session { id: id.clone(), serial: serial.clone(), stop: stop.clone(), pid: None, options: options.clone() });
            self.set(&mut inner, |s| *s = Status { session_id: Some(id.clone()), state: "starting", device: None, error: None, reason: None, started_at: None, recorded: None, ..s.clone() });
        }
        let prepared = tokio::select! {
            p = self.prepare(&options, &serial, &expected) => p,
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

    async fn prepare(&self, options: &Options, serial: &str, expected: &str) -> Result<Prepared, Problem> {
        let device = self.identify(serial).await?;
        if device.device_key.as_deref() != Some(expected) {
            return Err(problem("DEVICE_IDENTITY_CHANGED", "The phone on this connection is not the one you selected. Select it again."));
        }
        let (child, lines) = self.launch(arguments(serial, &device.label, options)?, None)?;
        let mut inner = self.lock();
        inner.session.iter_mut().for_each(|s| s.pid = child.id().map(|p| p as i32));
        self.set(&mut inner, |s| s.device = Some(device));
        Ok(Prepared { child, lines })
    }

    /// `face` is a folder made by `face`, for a Dock picture and name of its own.
    pub fn launch(&self, args: Vec<String>, face: Option<&Path>) -> Result<(Child, mpsc::UnboundedReceiver<String>), Problem> {
        let own = face.and_then(|f| Some(f.join("name")).filter(|n| n.is_dir())).and_then(|n| Some(std::fs::read_dir(n).ok()?.next()?.ok()?.path()));
        let mut cmd = std::process::Command::new(own.unwrap_or_else(|| self.dir.join(CLIENT)));
        cmd.args(args);
        // Only what adb and scrcpy need; an SDL or ANDROID variable from the user's shell could change what they do
        let kept = ["HOME", "TMPDIR", "USER", "LANG", "ANDROID_ADB_SERVER_PORT", "ANDROID_ADB_SERVER_ADDRESS", "ADB_SERVER_SOCKET", "ANDROID_USER_HOME", "ADB_VENDOR_KEYS"];
        cmd.env_clear().envs(kept.iter().filter_map(|k| Some((k, std::env::var_os(k)?))));
        cmd.env("PATH", "/usr/bin:/bin").env("ADB", &self.adb.bin).env("SCRCPY_SERVER_PATH", self.dir.join("scrcpy-server")).env("SCRCPY_ICON_DIR", face.unwrap_or(&self.dir));
        spawn(cmd).map_err(|_| problem("HELPER_EXITED", "The mirroring program could not be started."))
    }

    /// Fills the folder with what the Dock shows for one window. scrcpy takes the picture from a folder, macOS the name from the program file.
    pub fn face(&self, to: &Path, picture: Option<&[u8]>, name: &str) -> std::io::Result<()> {
        std::fs::create_dir_all(to.join("name"))?;
        match picture {
            Some(png) => std::fs::write(to.join("scrcpy.png"), png)?,
            None => std::fs::copy(self.dir.join("desktop.png"), to.join("scrcpy.png")).map(drop)?,
        }
        std::fs::copy(self.dir.join("disconnected.png"), to.join("disconnected.png"))?;
        // The same file under a second name takes no space. Across disks that is impossible, and the usual name will do
        let _ = std::fs::hard_link(self.dir.join(CLIENT), to.join("name").join(name.replace(['/', ':'], " ").trim_start_matches('.')));
        Ok(())
    }

    /// Starts or stops recording the running mirror. Asking for what is already so changes nothing.
    pub async fn record(self: &Arc<Self>, id: &str, on: bool, downloads: impl FnOnce() -> Result<PathBuf, String>) -> Result<Status, Problem> {
        if !on {
            if let Some(tape) = self.lock().tape.as_ref() {
                tape.notify_one();
            }
            return Ok(self.status());
        }
        let (serial, device, options) = self.bound(id)?;
        self.still(&serial, &device).await?;
        let stop = Arc::new(Notify::new());
        {
            let mut inner = self.lock();
            if inner.closing || !inner.session.as_ref().is_some_and(|s| s.id == id) {
                return Err(problem("NOT_FOUND", "The mirror is not running."));
            }
            if inner.tape.is_some() {
                return Ok(inner.status.clone());
            }
            inner.tape = Some(stop.clone());
            self.set(&mut inner, |s| (s.recording, s.recorded) = ("starting", None));
        }
        let started = downloads().map_err(|e| problem("INVALID_REQUEST", e)).and_then(|dir| {
            static COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let file = Recording::new(dir, &format!("{id}-{}", COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
            Ok((self.launch(recorder(&serial, &options, &file.part)?, None)?, file))
        });
        match started {
            Ok(((child, lines), file)) => {
                let me = self.clone();
                tokio::spawn(async move { me.tape(child, lines, file, stop).await });
                Ok(self.status())
            }
            Err(p) => {
                let mut inner = self.lock();
                inner.tape = None;
                self.set(&mut inner, |s| s.recording = "off");
                Err(p)
            }
        }
    }

    /// Follows the recording to its end: stopped by the user, together with its mirror, or because the phone went away.
    async fn tape(&self, mut child: Child, mut lines: mpsc::UnboundedReceiver<String>, file: Recording, stop: Arc<Notify>) {
        let pid = child.id().map(|p| p as i32);
        let send = |which| pid.into_iter().for_each(|p| signal(p, which));
        let (mut complete, mut ending) = (false, false);
        // It writes the end of the file after the first signal, so the harder ones wait a little longer than the mirror's
        let mut harder = [libc::SIGTERM, libc::SIGKILL].into_iter();
        let deadline = tokio::time::sleep(self.start_limit);
        tokio::pin!(deadline);
        let mut heard = |line: &str| {
            complete |= line.contains("Recording complete");
            line.contains("Recording started")
        };
        loop {
            tokio::select! {
                _ = child.wait() => break,
                Some(line) = lines.recv() => {
                    if heard(&line) && !ending {
                        self.set(&mut self.lock(), |s| s.recording = "on");
                        deadline.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(365 * 24 * 3600));
                    }
                }
                _ = stop.notified(), if !ending => {
                    ending = true;
                    self.set(&mut self.lock(), |s| s.recording = "saving");
                    send(libc::SIGINT);
                    deadline.as_mut().reset(tokio::time::Instant::now() + self.patience[0]);
                }
                _ = &mut deadline => {
                    ending = true;
                    harder.next().into_iter().for_each(&send);
                    deadline.as_mut().reset(tokio::time::Instant::now() + self.patience[1]);
                }
            }
        }
        while let Ok(Some(line)) = tokio::time::timeout(Duration::from_millis(300), lines.recv()).await {
            heard(&line);
        }
        let said = file.finish(complete);
        let mut inner = self.lock();
        inner.tape = None;
        self.set(&mut inner, |s| (s.recording, s.recorded) = ("off", Some(said.clone())));
        drop(inner);
        (self.publish)(Event::Recorded(&said));
    }

    /// The phone and options of the running session with this id.
    fn bound(&self, id: &str) -> Result<(String, Option<Identity>, Options), Problem> {
        let inner = self.lock();
        let running = inner.status.state == "running";
        let found = inner.session.as_ref().filter(|s| running && s.id == id).map(|s| (s.serial.clone(), inner.status.device.clone(), s.options.clone()));
        found.ok_or_else(|| problem("NOT_FOUND", "The mirror is not running."))
    }

    /// Over Wi-Fi the same address can lead to another phone later.
    async fn still(&self, serial: &str, device: &Option<Identity>) -> Result<(), Problem> {
        match Some(self.identify(serial).await?) == *device {
            true => Ok(()),
            false => Err(problem("DEVICE_IDENTITY_CHANGED", "The phone behind this mirror changed.")),
        }
    }

    pub fn recording(&self) -> bool {
        self.lock().tape.is_some()
    }

    /// Follows scrcpy from its start to its end, and is the only place that ends it.
    async fn watch(&self, p: Prepared, serial: String, stop: Arc<Notify>) {
        let Prepared { mut child, mut lines } = p;
        let pid = child.id().map(|p| p as i32);
        let send = |which| pid.into_iter().for_each(|p| signal(p, which));
        let (mut picture, mut stopping, mut said) = (false, false, None);
        let mut failed: Option<Problem> = None;
        let mut heard = |line: String| {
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
        let mut inner = self.lock();
        inner.session = None;
        if let Some(tape) = &inner.tape {
            tape.notify_one();
        }
        self.set(&mut inner, |s| {
            let outcome = judge(exit.ok(), picture, stopping, said);
            s.started_at = None;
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
        let (serial, device, _) = self.bound(id)?;
        self.still(&serial, &device).await?;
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
        if let Some(tape) = &inner.tape {
            tape.notify_one();
        }
        drop(inner);
        let end = Instant::now() + QUIT_LIMIT;
        while Instant::now() < end && { let i = self.lock(); i.session.is_some() || i.tape.is_some() } {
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
        let publish = Box::new(move |e: Event| {
            if let Event::Changed(s, _) = e {
                log.lock().unwrap().push(s.state.to_string())
            }
        });
        let mut m = Mirror::with(Arc::new(Adb::new(dir.join("adb"))), dir.clone(), digest, publish);
        (m.start_limit, m.patience) = (Duration::from_secs(4), [Duration::from_millis(400), Duration::from_millis(400)]);
        (Arc::new(m), dir, seen)
    }

    fn key() -> Option<String> {
        identity("", "HW-12345").device_key
    }

    async fn begin(m: &Arc<Mirror>) -> Result<Status, Problem> {
        m.start(Options { quality: "balanced".into(), ..Default::default() }, "P".into(), key()).await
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

    #[tokio::test]
    async fn a_window_can_have_a_dock_picture_and_name_of_its_own() {
        let (m, dir, _) = rig("echo \"$0 $SCRCPY_ICON_DIR\"");
        for picture in ["desktop.png", "disconnected.png"] {
            std::fs::write(dir.join(picture), picture).unwrap();
        }
        let face = dir.join("face");
        m.face(&face, None, "../a:b").unwrap();
        assert_eq!(std::fs::read(face.join("scrcpy.png")).unwrap(), b"desktop.png");
        let (_child, mut lines) = m.launch(vec![], Some(&face)).unwrap();
        let line = tokio::time::timeout(Duration::from_secs(4), lines.recv()).await.unwrap().unwrap();
        assert_eq!(line.trim(), format!("{0}/name/ a b {0}", face.display()));
        m.face(&face, Some(b"own"), "x").unwrap();
        assert_eq!(std::fs::read(face.join("scrcpy.png")).unwrap(), b"own");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn arguments_carry_only_what_was_chosen() {
        let has = |args: &[String], wanted: &[&str]| wanted.iter().all(|w| args.iter().any(|a| a == w));
        let all = Options { quality: "low".into(), audio: true, screen_off: true, always_on_top: true };
        let args = arguments("-x", "Phone", &all).unwrap();
        assert_eq!(args[0], "--serial=-x");
        assert!(has(&args, &["--turn-screen-off", "--always-on-top", "--no-clipboard-autosync"]) && !has(&args, &["--no-audio"]));
        let plain = Options { quality: "high".into(), ..Default::default() };
        let args = arguments("P", "Phone", &plain).unwrap();
        assert!(has(&args, &["--no-audio", "--max-size=1920"]) && !has(&args, &["--turn-screen-off"]));
        let tape = recorder("P", &all, Path::new("/d/a.part")).unwrap();
        assert!(has(&tape, &["--record=/d/a.part", "--record-format=mp4", "--no-window", "--no-playback", "--no-control"]));
        // It must not touch the phone's screen, nor its sound unless the mirror already has it
        assert!(!has(&tape, &["--turn-screen-off"]) && !has(&tape, &["--no-audio"]) && has(&recorder("P", &plain, Path::new("/d")).unwrap(), &["--no-audio"]));
        assert_eq!(arguments("P", "x", &Options::default()).unwrap_err().code, "INVALID_REQUEST");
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
        let started = begin(&m).await.unwrap();
        let running = reach(&m, "running").await;
        assert_eq!((running.device.as_ref().unwrap().label.as_str(), running.started_at.is_some()), ("edge 20", true));
        assert_eq!(begin(&m).await.unwrap_err().code, "BUSY");
        assert_eq!(m.stop("mirror-0-0").await.state, "running");
        let done = m.stop(started.session_id.as_deref().unwrap()).await;
        assert_eq!((done.state, done.stop_outcome, done.device), ("idle", Some("clean"), None));
        assert_eq!(*seen.lock().unwrap(), ["starting", "starting", "running", "stopping", "idle"]);
        begin(&m).await.unwrap();
        reach(&m, "running").await;
        m.shutdown_from_test().await;
        assert_eq!(begin(&m).await.unwrap_err().code, "BUSY");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn one_that_will_not_stop_is_killed_and_said_so() {
        let (m, dir, _) = rig(&format!("trap '' INT TERM\n{PICTURE}\nwhile :; do sleep 0.05; done"));
        let id = begin(&m).await.unwrap().session_id.unwrap();
        reach(&m, "running").await;
        let done = m.stop(&id).await;
        assert_eq!((done.state, done.stop_outcome), ("idle", Some("force-killed")));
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
            begin(&m).await.unwrap();
            let end = reach(&m, state).await;
            assert_eq!((end.error.as_ref().map(|e| e.code), end.stop_outcome), (code, None), "{script}");
            assert!(end.error.map(|e| e.message).unwrap_or_default().contains(text), "{script}");
            while m.lock().session.is_some() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            begin(&m).await.expect("can start again");
            m.shutdown_from_test().await;
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    /// Acts as the mirror, and as the recorder when started for a recording.
    fn with_tape(end: &str) -> String {
        format!(
            "f=$(printf '%s\\n' \"$@\" | sed -n 's/^--record=//p')\nif [ -n \"$f\" ]; then\necho film >\"$f\"\n{end}\necho 'INFO: Recording started to mp4 file: x'\nwhile :; do sleep 0.05; done\nfi\ntrap 'exit 0' INT\n{PICTURE}\nwhile :; do sleep 0.05; done"
        )
    }

    async fn tape(m: &Mirror, state: &str) -> Status {
        for _ in 0..400 {
            if m.status().recording == state {
                return m.status();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("never {state}: {:?}", m.status());
    }

    #[tokio::test]
    async fn recording_starts_and_stops_while_the_mirror_goes_on() {
        let (m, dir, _) = rig(&with_tape("trap \"echo 'INFO: Recording complete to mp4 file: x'; exit 0\" INT"));
        let to = || Ok(dir.clone());
        assert_eq!(m.record("x", true, to).await.unwrap_err().code, "NOT_FOUND");
        let id = begin(&m).await.unwrap().session_id.unwrap();
        reach(&m, "running").await;
        let films = || {
            let mut all: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter(|n| n.ends_with(".mp4")).collect();
            all.sort();
            all
        };
        m.record(&id, true, to).await.unwrap();
        tape(&m, "on").await;
        assert!(m.recording() && m.status().state == "running" && films().is_empty(), "no name before it is complete");
        m.record(&id, true, || panic!("a second recording")).await.unwrap();
        m.record(&id, false, to).await.unwrap();
        let done = tape(&m, "off").await;
        assert_eq!((done.state, films().len()), ("running", 1));
        assert!(done.recorded.unwrap().contains(&films()[0]) && films()[0].starts_with("Phone recording "));
        // The mirror ends first: its recording is saved all the same
        m.record(&id, true, to).await.unwrap();
        tape(&m, "on").await;
        m.stop(&id).await;
        let done = tape(&m, "off").await;
        assert!(done.recorded.unwrap().contains("saved to"));
        assert_eq!(films().len(), 2);
        // Quitting waits for the file
        let id = begin(&m).await.unwrap().session_id.unwrap();
        reach(&m, "running").await;
        assert_eq!(m.status().recorded, None);
        m.record(&id, true, to).await.unwrap();
        tape(&m, "on").await;
        m.shutdown_from_test().await;
        assert!(films().len() == 3 && !m.recording());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_recording_that_cannot_be_finished_leaves_nothing() {
        let (m, dir, _) = rig(&with_tape("trap '' INT TERM"));
        let id = begin(&m).await.unwrap().session_id.unwrap();
        reach(&m, "running").await;
        assert_eq!(m.record(&id, true, || Err("no folder".into())).await.unwrap_err().message, "no folder");
        assert_eq!((m.status().recording, m.recording()), ("off", false));
        m.record(&id, true, || Ok(dir.clone())).await.unwrap();
        tape(&m, "on").await;
        m.record(&id, false, || unreachable!()).await.unwrap();
        assert!(tape(&m, "off").await.recorded.unwrap().contains("not saved"));
        assert!(!std::fs::read_dir(&dir).unwrap().any(|f| f.unwrap().file_name().to_string_lossy().contains("droidwire-dl")));
        m.shutdown_from_test().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_recording_never_replaces_another() {
        let dir = std::env::temp_dir().join(format!("dw-tape-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (text, name) in [("first", "a.mp4"), ("second", "a (1).mp4")] {
            let r = Recording { part: dir.join("p"), dir: dir.clone(), name: "a.mp4".into() };
            std::fs::write(&r.part, text).unwrap();
            assert!(r.finish(true).contains(name));
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), text);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn the_wrong_phone_is_refused() {
        let (m, dir, _) = rig(PICTURE);
        assert_eq!(m.start(Options::default(), "P".into(), None).await.unwrap_err().code, "IDENTITY_UNVERIFIED");
        let missing = m.start(Options { quality: "low".into(), ..Default::default() }, "Q".into(), key()).await;
        assert_eq!(missing.unwrap_err().code, "DEVICE_DISCONNECTED");
        std::fs::write(dir.join("serial"), "HW-99999").unwrap();
        assert_eq!(begin(&m).await.unwrap_err().code, "DEVICE_IDENTITY_CHANGED");
        assert_eq!((m.status().state, dir.join("args").exists()), ("idle", false));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn navigation_reaches_only_the_mirrored_phone() {
        let (m, dir, _) = rig(&format!("{PICTURE}\nexec sleep 30"));
        assert_eq!(m.nav("x", "back").await.unwrap_err().code, "NOT_FOUND");
        let id = begin(&m).await.unwrap().session_id.unwrap();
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
        assert_eq!(begin(&m).await.unwrap_err().code, "HELPER_VERSION");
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
