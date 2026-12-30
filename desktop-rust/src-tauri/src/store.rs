//! Saved transfer jobs. The rules are described in ../../docs/F7-DESIGN.md. Checksum policies are stored but not acted on here.

use rusqlite::{Connection, ErrorCode, OptionalExtension, Row, TransactionBehavior};
use serde::Serialize;
use std::os::fd::AsRawFd;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const COMPLETED_RETENTION_MS: i64 = 30 * DAY_MS;
const COMPLETED_MAX: usize = 500;
const UNFINISHED_RETENTION_MS: i64 = 90 * DAY_MS;

/// Entry i upgrades `user_version` i to i+1. Never edit an entry, only append.
const MIGRATIONS: [&str; 3] = [
    "CREATE TABLE jobs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, origin TEXT NOT NULL DEFAULT 'ui', batch_id TEXT, state TEXT NOT NULL,
        device_transport TEXT NOT NULL, device_conn TEXT NOT NULL, device_id TEXT, device_label TEXT NOT NULL DEFAULT '',
        source_path TEXT NOT NULL, source_size INTEGER, source_mtime INTEGER,
        dest_path TEXT NOT NULL, dest_existed INTEGER NOT NULL DEFAULT 0, dest_size INTEGER, dest_mtime INTEGER,
        conflict TEXT NOT NULL DEFAULT 'none', temp_path TEXT,
        bytes_total INTEGER NOT NULL DEFAULT 0, bytes_done INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        failure_code TEXT, failure_message TEXT, verify TEXT NOT NULL DEFAULT 'none',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER, meta TEXT
      );
      CREATE INDEX jobs_state ON jobs(state);
      CREATE TABLE job_attempts (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, n INTEGER NOT NULL,
        started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, failure_code TEXT,
        device_conn TEXT NOT NULL, temp_path TEXT, PRIMARY KEY (job_id, n)
      );",
    "ALTER TABLE jobs ADD COLUMN publish_proof TEXT; ALTER TABLE jobs ADD COLUMN backup_path TEXT;",
    "ALTER TABLE jobs ADD COLUMN verify_policy TEXT NOT NULL DEFAULT 'off' CHECK (verify_policy IN ('off','best-effort','required'));
      CREATE TABLE job_verifications (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL CHECK (attempt >= 1),
        phase TEXT NOT NULL CHECK (phase IN ('staging','published')),
        algorithm TEXT NOT NULL CHECK (algorithm = 'sha256'),
        outcome TEXT NOT NULL CHECK (outcome IN ('verified','mismatch','changed','unavailable','failed','skipped')),
        reason TEXT CHECK (reason IS NULL OR length(reason) <= 200),
        digest TEXT CHECK (digest IS NULL OR (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*')),
        src_size INTEGER CHECK (src_size IS NULL OR src_size >= 0), src_mtime_ms INTEGER,
        dst_size INTEGER CHECK (dst_size IS NULL OR dst_size >= 0), dst_mtime_ms INTEGER,
        device_id TEXT CHECK (device_id IS NULL OR length(device_id) > 0),
        device_conn TEXT NOT NULL CHECK (length(device_conn) > 0),
        checked_at INTEGER NOT NULL CHECK (checked_at >= 0),
        PRIMARY KEY (job_id, attempt, phase),
        CHECK ((outcome = 'verified') = (digest IS NOT NULL)),
        CHECK ((src_size IS NULL) = (src_mtime_ms IS NULL)),
        CHECK ((dst_size IS NULL) = (dst_mtime_ms IS NULL)),
        CHECK (outcome <> 'verified' OR (src_size IS NOT NULL AND dst_size IS NOT NULL))
      );",
];

macro_rules! text_enum {
    ($name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum $name { $($variant),+ }
        impl $name {
            pub fn as_str(self) -> &'static str { match self { $(Self::$variant => $text),+ } }
            fn parse(s: &str) -> Option<Self> { match s { $($text => Some(Self::$variant),)+ _ => None } }
        }
        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> { s.serialize_str(self.as_str()) }
        }
    };
}

text_enum!(State {
    Queued = "queued", Running = "running", Finalizing = "finalizing", Completed = "completed",
    Failed = "failed", Cancelled = "cancelled", Interrupted = "interrupted",
});
text_enum!(Kind { Pull = "pull", Push = "push", ZipPull = "zip-pull" });
text_enum!(Code {
    Cancelled = "cancelled", AppQuit = "app-quit", Crash = "crash", Disconnected = "device-disconnected",
    DeviceMismatch = "device-mismatch", Unidentified = "device-unidentified", NoSpace = "no-space",
    SourceChanged = "source-changed", SourceMissing = "source-missing", DestAppeared = "dest-appeared",
    DestChanged = "dest-changed", VerifyFailed = "verify-failed", Unenforceable = "conflict-unenforceable",
    NotStarted = "not-started", Io = "io-error", Unknown = "unknown",
    ChecksumMismatch = "checksum-mismatch", ChecksumUnavailable = "checksum-unavailable",
});

text_enum!(Phase { Staging = "staging", Published = "published" });
text_enum!(Outcome {
    Verified = "verified", Mismatch = "mismatch", Changed = "changed", Unavailable = "unavailable", Failed = "failed", Skipped = "skipped",
});

/// Size, and modification time in milliseconds, of a file at the moment it was checked.
pub type Stamp = (u64, i64);

/// One checksum check of the current attempt: of the copy before it gets its name, or of the published file.
#[derive(Debug, Clone, PartialEq)]
pub struct Check {
    pub phase: Phase,
    pub outcome: Outcome,
    pub reason: Option<String>,
    /// Lowercase SHA-256. Present exactly when the outcome is `Verified`.
    pub digest: Option<String>,
    pub source: Option<Stamp>,
    pub dest: Option<Stamp>,
}

impl Check {
    pub fn new(phase: Phase, outcome: Outcome, reason: Option<&str>) -> Self {
        Check { phase, outcome, reason: reason.map(|r| r.chars().take(200).collect()), digest: None, source: None, dest: None }
    }
}

impl State {
    pub fn is_live(self) -> bool {
        matches!(self, State::Running | State::Finalizing)
    }

    pub fn is_restartable(self) -> bool {
        matches!(self, State::Failed | State::Cancelled | State::Interrupted)
    }

    fn may_become(self, to: State) -> bool {
        use State::*;
        match self {
            Queued => matches!(to, Running | Cancelled | Failed | Interrupted),
            Running => matches!(to, Finalizing | Failed | Cancelled | Interrupted),
            Finalizing => matches!(to, Completed | Failed | Interrupted),
            // Completed and Failed: only a re-check of the kept file, which copies nothing (queue.rs)
            Interrupted => matches!(to, Queued | Cancelled | Completed | Failed),
            Failed | Cancelled => to == Queued,
            Completed => false,
        }
    }
}

impl Code {
    /// Interrupted means the work stopped without the user or the data deciding it.
    pub fn state(self) -> State {
        match self {
            Code::Cancelled => State::Cancelled,
            Code::Disconnected | Code::AppQuit | Code::Crash | Code::NotStarted => State::Interrupted,
            _ => State::Failed,
        }
    }

    pub fn text(self, detail: &str) -> String {
        let with = |s: &str| if detail.is_empty() { s.to_string() } else { format!("{s}. {detail}") };
        match self {
            Code::Cancelled => "Cancelled".into(),
            Code::AppQuit => with("Droidwire was closed during the transfer"),
            Code::Crash => with("Droidwire stopped during the transfer"),
            Code::Disconnected => with("The phone disconnected during the transfer"),
            Code::DeviceMismatch => "A different phone is connected than the one this transfer belongs to".into(),
            Code::Unidentified => "This phone cannot be identified reliably, so the transfer will not be restarted automatically".into(),
            Code::NoSpace => with("Not enough free space"),
            Code::SourceChanged => "The source file changed after the transfer was queued".into(),
            Code::SourceMissing => "The source file no longer exists".into(),
            Code::DestAppeared => with("A file appeared at the destination while transferring; nothing was overwritten"),
            Code::DestChanged => with("The file at the destination changed; nothing was overwritten"),
            Code::Unenforceable => "This connection cannot guarantee that an existing file will not be overwritten, so the transfer was stopped. Nothing was changed.".into(),
            Code::NotStarted => "Queued, but Droidwire closed before it started".into(),
            Code::VerifyFailed => with("The copied file did not match the expected size"),
            Code::Io => with("File error"),
            Code::ChecksumMismatch => with("The copied file did not match the original"),
            Code::ChecksumUnavailable => with("A checksum was required but could not be completed"),
            Code::Unknown => if detail.is_empty() { "Transfer failed".into() } else { detail.into() },
        }
    }

    /// Which confirmation a restart needs. An unenforceable conflict deliberately has none.
    pub fn needs_confirm(self) -> Option<&'static str> {
        match self {
            Code::SourceChanged => Some("source"),
            Code::DestChanged | Code::DestAppeared => Some("dest"),
            _ => None,
        }
    }
}

/// Size and modification time in seconds: what both apps can compare on either side of a transfer.
pub type Print = (u64, i64);

#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub id: String,
    pub kind: Kind,
    pub state: State,
    pub transport: String,
    /// Connection of the current attempt. Informational: never used to find the phone again.
    pub conn: String,
    pub device_id: Option<String>,
    pub device_label: String,
    pub source_path: String,
    pub source: Option<Print>,
    pub dest_path: String,
    /// What was at the destination when the user agreed to replace it; None when nothing was.
    pub dest: Option<Print>,
    pub temp_path: Option<String>,
    /// dev:ino:size:mtimeNs of the finished local temp file, written before publishing.
    pub publish_proof: Option<String>,
    /// Where the approved original waits during a replace. While set, the row must not be deleted.
    pub backup_path: Option<String>,
    pub bytes_total: u64,
    pub bytes_done: u64,
    pub attempts: u32,
    pub code: Option<Code>,
    pub message: Option<String>,
    pub verify: String,
    pub policy: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
    /// ino:size:mtimeNs of a Mac file, kept in `meta`: catches an edit within one second that keeps the size.
    pub source_proof: Option<String>,
    pub dest_proof: Option<String>,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

impl Record {
    pub fn new(id: &str, kind: Kind, conn: &str, source_path: String, dest_path: String) -> Self {
        let now = now_ms();
        Record {
            id: id.into(),
            kind,
            state: State::Queued,
            transport: "adb".into(),
            conn: conn.into(),
            device_id: None,
            device_label: String::new(),
            source_path,
            source: None,
            dest_path,
            dest: None,
            temp_path: None,
            publish_proof: None,
            backup_path: None,
            bytes_total: 0,
            bytes_done: 0,
            attempts: 0,
            code: None,
            message: None,
            verify: "none".into(),
            policy: "off".into(),
            created_at: now,
            updated_at: now,
            finished_at: None,
            source_proof: None,
            dest_proof: None,
        }
    }

    pub fn is_upload(&self) -> bool {
        self.kind == Kind::Push
    }

    /// Asked for a checksum, whether or not one could be made.
    pub fn is_checked(&self) -> bool {
        self.policy != "off"
    }

    /// The only way to change state; refuses a step the state machine does not have.
    pub fn go(&mut self, to: State) -> Result<(), String> {
        if !self.state.may_become(to) {
            return Err(format!("Invalid job transition: {} -> {}", self.state.as_str(), to.as_str()));
        }
        self.state = to;
        Ok(())
    }

    pub fn requeue(&mut self) -> Result<(), String> {
        self.go(State::Queued)?;
        (self.code, self.message, self.finished_at, self.bytes_done) = (None, None, None, 0);
        Ok(())
    }

    fn read(r: &Row) -> rusqlite::Result<Self> {
        let bad = |what: &str| rusqlite::Error::InvalidColumnName(what.into());
        let text = |c: &str| r.get::<_, String>(c);
        let print = |size: &str, time: &str| -> rusqlite::Result<Option<Print>> {
            Ok(r.get::<_, Option<i64>>(size)?.map(|s| (s as u64, r.get::<_, Option<i64>>(time).ok().flatten().unwrap_or(0))))
        };
        let meta: serde_json::Value =
            r.get::<_, Option<String>>("meta")?.and_then(|m| serde_json::from_str(&m).ok()).unwrap_or_default();
        let proof = |k: &str| meta.get(k).and_then(|v| v.as_str()).map(String::from);
        Ok(Record {
            id: text("id")?,
            kind: Kind::parse(&text("kind")?).ok_or_else(|| bad("kind"))?,
            state: State::parse(&text("state")?).ok_or_else(|| bad("state"))?,
            transport: text("device_transport")?,
            conn: text("device_conn")?,
            device_id: r.get("device_id")?,
            device_label: text("device_label")?,
            source_path: text("source_path")?,
            source: print("source_size", "source_mtime")?,
            dest_path: text("dest_path")?,
            dest: if text("conflict")? == "replace" { print("dest_size", "dest_mtime")? } else { None },
            temp_path: r.get("temp_path")?,
            publish_proof: r.get("publish_proof")?,
            backup_path: r.get("backup_path")?,
            bytes_total: r.get::<_, i64>("bytes_total")? as u64,
            bytes_done: r.get::<_, i64>("bytes_done")? as u64,
            attempts: r.get("attempts")?,
            code: r.get::<_, Option<String>>("failure_code")?.map(|c| Code::parse(&c).unwrap_or(Code::Unknown)),
            message: r.get("failure_message")?,
            verify: text("verify")?,
            policy: text("verify_policy")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
            finished_at: r.get("finished_at")?,
            source_proof: proof("sourceProof"),
            dest_proof: proof("destProof"),
        })
    }

    /// Insert or overwrite. Columns this app does not use (origin, batch) keep their value.
    fn write(&self, db: &Connection) -> rusqlite::Result<()> {
        let old: Option<String> = db.query_row("SELECT meta FROM jobs WHERE id = ?1", [&self.id], |r| r.get(0)).optional()?.flatten();
        let mut meta: serde_json::Map<_, _> = old.and_then(|m| serde_json::from_str(&m).ok()).unwrap_or_default();
        for (key, value) in [("sourceProof", &self.source_proof), ("destProof", &self.dest_proof)] {
            match value {
                Some(v) => drop(meta.insert(key.into(), v.clone().into())),
                None => drop(meta.remove(key)),
            }
        }
        let meta = (!meta.is_empty()).then(|| serde_json::Value::Object(meta).to_string());
        db.prepare(
            "INSERT INTO jobs (id, kind, state, device_transport, device_conn, device_id, device_label, source_path, source_size,
               source_mtime, dest_path, dest_existed, dest_size, dest_mtime, conflict, temp_path, publish_proof, backup_path,
               bytes_total, bytes_done, attempts, failure_code, failure_message, verify, verify_policy, created_at, updated_at,
               finished_at, meta)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29)
             ON CONFLICT(id) DO UPDATE SET state=excluded.state, device_conn=excluded.device_conn, source_size=excluded.source_size,
               source_mtime=excluded.source_mtime, dest_existed=excluded.dest_existed, dest_size=excluded.dest_size,
               dest_mtime=excluded.dest_mtime, conflict=excluded.conflict, temp_path=excluded.temp_path,
               publish_proof=excluded.publish_proof, backup_path=excluded.backup_path, bytes_total=excluded.bytes_total,
               bytes_done=excluded.bytes_done, attempts=excluded.attempts, failure_code=excluded.failure_code,
               failure_message=excluded.failure_message, verify=excluded.verify, updated_at=excluded.updated_at,
               finished_at=excluded.finished_at, meta=excluded.meta",
        )?
        .execute(rusqlite::params![
            self.id, self.kind.as_str(), self.state.as_str(), self.transport, self.conn, self.device_id, self.device_label,
            self.source_path, self.source.map(|s| s.0 as i64), self.source.map(|s| s.1), self.dest_path, self.dest.is_some(),
            self.dest.map(|s| s.0 as i64), self.dest.map(|s| s.1), if self.dest.is_some() { "replace" } else { "none" },
            self.temp_path, self.publish_proof, self.backup_path, self.bytes_total as i64, self.bytes_done as i64, self.attempts,
            self.code.map(Code::as_str), self.message, self.verify, self.policy, self.created_at, self.updated_at,
            self.finished_at, meta,
        ])?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub engine: &'static str,
    pub sqlite_version: Option<String>,
    pub schema_version: usize,
    pub warning: Option<String>,
    pub recovered_on_launch: usize,
}

pub struct Store {
    db: Mutex<Connection>,
    pub warning: Option<String>,
    in_memory: bool,
    /// Held for the life of the app, so a second copy cannot "recover" transfers that are running here.
    _lock: Option<std::fs::File>,
}

enum OpenError {
    Newer,
    Corrupt(String),
    Other(String),
}

impl From<rusqlite::Error> for OpenError {
    fn from(e: rusqlite::Error) -> Self {
        match e.sqlite_error_code() {
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => OpenError::Corrupt(e.to_string()),
            _ => OpenError::Other(e.to_string()),
        }
    }
}

fn migrate(db: &mut Connection) -> rusqlite::Result<()> {
    let from: u32 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(from as usize) {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", i as u32 + 1)?;
        tx.commit()?;
    }
    Ok(())
}

fn open_file(file: &Path) -> Result<Connection, OpenError> {
    let mut db = Connection::open(file)?;
    db.busy_timeout(Duration::from_secs(3))?;
    // Version first: switching the journal mode rewrites the header, which must not happen to a newer app's data
    if db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))? as usize > MIGRATIONS.len() {
        return Err(OpenError::Newer);
    }
    let check: String = db.pragma_query_value(None, "quick_check", |r| r.get(0))?;
    if check != "ok" {
        return Err(OpenError::Corrupt(check));
    }
    migrate(&mut db)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "FULL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(db)
}

/// Waits up to a second: an app that is just quitting, or a child it is just starting, still holds the lock briefly.
fn lock(dir: &Path) -> Option<std::fs::File> {
    let file = std::fs::File::create(dir.join("jobs.lock")).ok()?;
    for _ in 0..20 {
        // SAFETY: flock on a descriptor this function owns.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Some(file);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

impl Store {
    /// Never fails: trouble with the history must not prevent a transfer. It is reported in `warning` instead.
    pub fn open(dir: &Path) -> Self {
        let memory = |warning: &str| {
            let mut db = Connection::open_in_memory().expect("SQLite in memory");
            db.pragma_update(None, "foreign_keys", true).expect("SQLite settings");
            migrate(&mut db).expect("the built-in schema");
            Store { db: Mutex::new(db), warning: Some(warning.into()), in_memory: true, _lock: None }
        };
        if std::fs::create_dir_all(dir).is_err() {
            return memory("Transfer history cannot be saved: the data folder is not writable.");
        }
        let Some(held) = lock(dir) else {
            return memory("Another copy of Droidwire is running, so transfer history is not loaded here.");
        };
        let file = dir.join("jobs.sqlite");
        let store = |db, warning: Option<&str>| Store { db: Mutex::new(db), warning: warning.map(String::from), in_memory: false, _lock: Some(held) };
        match open_file(&file) {
            Ok(db) => store(db, None),
            Err(OpenError::Newer) => memory("Transfer history was created by a newer version of Droidwire and is not loaded in this version."),
            Err(OpenError::Other(e)) => {
                eprintln!("[jobs] history left untouched: {e}");
                memory("Transfer history could not be opened and is not loaded in this session. The file was left untouched.")
            }
            Err(OpenError::Corrupt(e)) => {
                eprintln!("[jobs] history unreadable, moving it aside: {e}");
                let now = now_ms();
                for suffix in ["", "-wal", "-shm"] {
                    let _ = std::fs::rename(dir.join(format!("jobs.sqlite{suffix}")), dir.join(format!("jobs.corrupt-{now}.sqlite{suffix}")));
                }
                match open_file(&file) {
                    Ok(db) => store(db, Some("Transfer history could not be read and was reset. The old file was kept next to it.")),
                    Err(_) => memory("Transfer history cannot be saved in this session."),
                }
            }
        }
    }

    pub fn status(&self, recovered: usize) -> Status {
        Status {
            engine: if self.in_memory { "memory" } else { "sqlite" },
            sqlite_version: Some(rusqlite::version().into()),
            schema_version: MIGRATIONS.len(),
            warning: self.warning.clone(),
            recovered_on_launch: recovered,
        }
    }

    pub fn insert(&self, rec: &Record) -> Result<(), String> {
        let db = self.db.lock().unwrap();
        let taken: bool = db.query_row("SELECT EXISTS (SELECT 1 FROM jobs WHERE id = ?1)", [&rec.id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if taken {
            return Err(format!("Transfer {} already exists", rec.id));
        }
        rec.write(&db).map_err(|e| e.to_string())
    }

    pub fn get(&self, id: &str) -> Option<Record> {
        self.db.lock().unwrap().query_row("SELECT * FROM jobs WHERE id = ?1", [id], Record::read).optional().ok().flatten()
    }

    /// Newest first. A row this version cannot understand is skipped, not deleted.
    pub fn list(&self) -> Vec<Record> {
        let db = self.db.lock().unwrap();
        let Ok(mut q) = db.prepare("SELECT * FROM jobs ORDER BY created_at DESC, id") else { return vec![] };
        q.query_map([], Record::read).map(|rows| rows.flatten().collect()).unwrap_or_default()
    }

    /// Read, change and write one row in a single transaction. An error from `f` writes nothing.
    /// A row that leaves the live states closes its attempt in the same step.
    pub fn change(&self, id: &str, f: impl FnOnce(&mut Record) -> Result<(), String>) -> Result<Record, String> {
        self.change_checked(id, None, f)
    }

    /// The same, recording a check of the current attempt in the same transaction. Whatever the caller believes, a job
    /// that requires a checksum completes only when both of its checks are recorded with one digest.
    pub fn change_checked(&self, id: &str, check: Option<&Check>, f: impl FnOnce(&mut Record) -> Result<(), String>) -> Result<Record, String> {
        let text = |e: rusqlite::Error| e.to_string();
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(text)?;
        let before = tx.query_row("SELECT * FROM jobs WHERE id = ?1", [id], Record::read).optional().map_err(text)?;
        let before = before.ok_or_else(|| format!("Unknown job {id}"))?;
        let mut rec = before.clone();
        f(&mut rec)?;
        rec.updated_at = now_ms();
        rec.write(&tx).map_err(text)?;
        if rec.attempts > before.attempts {
            tx.execute(
                "INSERT INTO job_attempts (job_id, n, started_at, device_conn) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, rec.attempts, rec.updated_at, rec.conn],
            )
            .map_err(text)?;
        } else if before.state.is_live() && !rec.state.is_live() {
            tx.execute(
                "UPDATE job_attempts SET ended_at = ?3, outcome = ?4, failure_code = ?5 WHERE job_id = ?1 AND n = ?2",
                rusqlite::params![id, rec.attempts, rec.updated_at, rec.state.as_str(), rec.code.map(Code::as_str)],
            )
            .map_err(text)?;
        }
        if rec.temp_path != before.temp_path {
            tx.execute("UPDATE job_attempts SET temp_path = ?3 WHERE job_id = ?1 AND n = ?2", rusqlite::params![id, rec.attempts, rec.temp_path])
                .map_err(text)?;
        }
        if let Some(c) = check {
            tx.execute(
                "INSERT INTO job_verifications (job_id, attempt, phase, algorithm, outcome, reason, digest, src_size, src_mtime_ms, dst_size,
                   dst_mtime_ms, device_id, device_conn, checked_at) VALUES (?1,?2,?3,'sha256',?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                rusqlite::params![
                    id, rec.attempts, c.phase.as_str(), c.outcome.as_str(), c.reason, c.digest, c.source.map(|s| s.0 as i64), c.source.map(|s| s.1),
                    c.dest.map(|s| s.0 as i64), c.dest.map(|s| s.1), rec.device_id, rec.conn, rec.updated_at,
                ],
            )
            .map_err(text)?;
        }
        if rec.policy == "required" && rec.state == State::Completed && before.state != State::Completed {
            let proven: bool = tx
                .query_row(
                    "SELECT COUNT(*) = 2 AND COUNT(DISTINCT digest) = 1 FROM job_verifications WHERE job_id = ?1 AND attempt = ?2 AND outcome = 'verified'",
                    rusqlite::params![id, rec.attempts],
                    |r| r.get(0),
                )
                .map_err(text)?;
            if !proven {
                return Err("The transfer cannot be completed without its checksum".into());
            }
        }
        tx.commit().map_err(text)?;
        Ok(rec)
    }

    /// The checks of one attempt. None when they cannot be read, which must never pass for "there are none".
    pub fn checks(&self, id: &str, attempt: u32) -> Option<Vec<Check>> {
        let db = self.db.lock().unwrap();
        let mut q = db
            .prepare("SELECT phase, outcome, reason, digest, src_size, src_mtime_ms, dst_size, dst_mtime_ms FROM job_verifications WHERE job_id = ?1 AND attempt = ?2")
            .ok()?;
        let rows: rusqlite::Result<Vec<Check>> = q.query_map(rusqlite::params![id, attempt], |r| {
            let stamp = |i: usize| -> rusqlite::Result<Option<Stamp>> {
                Ok(r.get::<_, Option<i64>>(i)?.zip(r.get::<_, Option<i64>>(i + 1)?).map(|(size, ms)| (size as u64, ms)))
            };
            Ok(Check {
                phase: Phase::parse(&r.get::<_, String>(0)?).ok_or(rusqlite::Error::InvalidQuery)?,
                outcome: Outcome::parse(&r.get::<_, String>(1)?).ok_or(rusqlite::Error::InvalidQuery)?,
                reason: r.get(2)?,
                digest: r.get(3)?,
                source: stamp(4)?,
                dest: stamp(6)?,
            })
        }).and_then(Iterator::collect);
        rows.ok()
    }

    /// Does nothing to a row that names a kept original: that row is the only record of where it is.
    pub fn delete(&self, id: &str) -> Result<(), String> {
        let db = self.db.lock().unwrap();
        db.execute("DELETE FROM jobs WHERE id = ?1 AND backup_path IS NULL", [id]).map(|_| ()).map_err(|e| e.to_string())
    }

    pub fn prune(&self, now: i64) {
        let db = self.db.lock().unwrap();
        let _ = db.execute(
            "DELETE FROM jobs WHERE state = 'completed' AND backup_path IS NULL AND (COALESCE(finished_at, updated_at) < ?1 OR id NOT IN
               (SELECT id FROM jobs WHERE state = 'completed' ORDER BY COALESCE(finished_at, updated_at) DESC LIMIT ?2))",
            rusqlite::params![now - COMPLETED_RETENTION_MS, COMPLETED_MAX as i64],
        );
        let _ = db.execute(
            "DELETE FROM jobs WHERE state IN ('failed','cancelled','interrupted') AND backup_path IS NULL AND updated_at < ?1",
            [now - UNFINISHED_RETENTION_MS],
        );
    }

    #[cfg(test)]
    pub fn sql(&self, sql: &str) {
        self.db.lock().unwrap().execute_batch(sql).unwrap();
    }

    #[cfg(test)]
    pub fn attempts(&self, id: &str) -> Vec<(u32, Option<String>, bool)> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare("SELECT n, outcome, ended_at IS NOT NULL FROM job_attempts WHERE job_id = ?1 ORDER BY n").unwrap();
        let rows = q.query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        rows.flatten().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("dw-rust-store-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn rec(id: &str) -> Record {
        let mut r = Record::new(id, Kind::Pull, "P", "/sdcard/a".into(), "/tmp/a".into());
        r.device_id = Some("adb:hw:PHONE1".into());
        r.dest = Some((5, 6));
        r.dest_proof = Some("1:5:6".into());
        r
    }

    #[test]
    fn rows_survive_reopening_and_attempts_are_closed() {
        let d = dir("reopen");
        {
            let s = Store::open(&d);
            s.insert(&rec("a")).unwrap();
            assert!(s.insert(&rec("a")).is_err());
            s.change("a", |r| { r.attempts = 1; r.go(State::Running) }).unwrap();
            assert!(s.change("a", |r| r.go(State::Completed)).is_err(), "running cannot become completed");
            s.change("a", |r| { r.code = Some(Code::NoSpace); r.go(State::Failed) }).unwrap();
        }
        let s = Store::open(&d);
        assert_eq!(s.status(0).engine, "sqlite");
        let r = s.get("a").unwrap();
        assert_eq!((r.state, r.code, r.dest, r.dest_proof.as_deref()), (State::Failed, Some(Code::NoSpace), Some((5, 6)), Some("1:5:6")));
        assert_eq!(s.attempts("a"), [(1, Some("failed".into()), true)]);
    }

    #[test]
    fn a_second_copy_of_the_app_leaves_the_history_alone() {
        let d = dir("lock");
        let first = Store::open(&d);
        first.insert(&rec("a")).unwrap();
        let second = Store::open(&d);
        assert!(second.list().is_empty() && second.warning.unwrap().contains("Another copy"));
        drop(first);
        assert_eq!(Store::open(&d).list().len(), 1);
    }

    #[test]
    fn older_newer_and_broken_files() {
        let d = dir("versions");
        std::fs::create_dir_all(&d).unwrap();
        let file = d.join("jobs.sqlite");
        let db = Connection::open(&file).unwrap();
        db.execute_batch(MIGRATIONS[0]).unwrap();
        db.execute_batch("INSERT INTO jobs (id, kind, state, device_transport, device_conn, source_path, dest_path, created_at, updated_at) VALUES ('old','push','failed','adb','P','/a','/b',1,1); PRAGMA user_version = 1;").unwrap();
        drop(db);
        let s = Store::open(&d);
        assert_eq!((s.get("old").unwrap().policy.as_str(), s.warning.as_ref()), ("off", None));
        s.sql("PRAGMA user_version = 99; PRAGMA wal_checkpoint(TRUNCATE);");
        drop(s);
        let bytes = std::fs::read(&file).unwrap();
        assert!(Store::open(&d).warning.unwrap().contains("newer"));
        assert_eq!(std::fs::read(&file).unwrap(), bytes, "a newer app's file is untouched");
        std::fs::write(&file, vec![b'x'; 8192]).unwrap();
        let s = Store::open(&d);
        assert!(s.warning.as_ref().unwrap().contains("reset") && s.status(0).engine == "sqlite");
        assert!(std::fs::read_dir(&d).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("jobs.corrupt-")));
    }

    #[test]
    fn pruning_keeps_rows_that_name_a_kept_original() {
        let s = Store::open(&dir("prune"));
        for (id, state, backup, age) in [("old", "completed", "NULL", 31), ("kept", "completed", "'/x'", 31), ("new", "completed", "NULL", 1), ("stuck", "failed", "NULL", 89), ("gone", "failed", "NULL", 91)] {
            s.insert(&rec(id)).unwrap();
            let at = now_ms() - age * DAY_MS;
            s.sql(&format!("UPDATE jobs SET state='{state}', backup_path={backup}, finished_at={at}, updated_at={at} WHERE id='{id}'"));
        }
        s.prune(now_ms());
        s.delete("kept").unwrap();
        let mut left: Vec<_> = s.list().into_iter().map(|r| r.id).collect();
        left.sort();
        assert_eq!(left, ["kept", "new", "stuck"]);
    }
}
