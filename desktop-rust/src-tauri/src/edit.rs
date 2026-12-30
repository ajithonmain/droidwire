//! Open a phone file in its Mac app and send every save back.
//! Saves go back as ordinary saved uploads, so they never overwrite a file that changed on the phone meanwhile, and one
//! made while the phone is unplugged waits in the unfinished list.

use crate::adb::Adb;
use crate::parse::join_inside;
use crate::preview::Scratch;
use crate::queue::{file_print, source_id, EditTarget, FileId, Queue};
use crate::store::{now_ms, Code, State};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

/// Two equal looks in a row mean the editor has finished writing.
const LOOK_EVERY: Duration = Duration::from_millis(if cfg!(test) { 60 } else { 700 });

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditEvent {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub file_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

type Sink = Arc<dyn Fn(EditEvent) + Send + Sync>;

struct Session {
    serial: String,
    remote: String,
    local: PathBuf,
    /// The Mac file as last known to be on the phone.
    synced: Mutex<Option<FileId>>,
    target: Mutex<EditTarget>,
    closed: AtomicBool,
}

pub struct Edits {
    adb: Arc<Adb>,
    queue: Arc<Queue>,
    sessions: Mutex<Vec<Arc<Session>>>,
    sink: Sink,
}

/// Phone files are untrusted, and macOS runs these when they are opened.
fn is_openable(name: &str) -> bool {
    const RUNS: [&str; 33] = [
        "app", "command", "tool", "sh", "zsh", "bash", "csh", "ksh", "pkg", "mpkg", "dmg", "terminal", "workflow", "action", "scpt",
        "scptd", "applescript", "jar", "webloc", "inetloc", "fileloc", "prefpane", "saver", "dylib", "kext", "exe", "bat", "cmd", "msi",
        "vbs", "ps1", "apk", "mobileconfig",
    ];
    !RUNS.contains(&name.rsplit('.').next().unwrap_or_default().to_lowercase().as_str())
}

fn open_in_app(path: &Path) -> Result<(), String> {
    let out = std::process::Command::new("/usr/bin/open").arg(path).output().map_err(|e| e.to_string())?;
    if out.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&out.stderr).trim().to_string()) }
}

impl Edits {
    pub fn new(adb: Arc<Adb>, queue: Arc<Queue>, sink: Sink) -> Self {
        Edits { adb, queue, sessions: Mutex::default(), sink }
    }

    pub async fn open(&self, serial: &str, remote: &str, name: &str) -> Result<(), String> {
        let session = self.session(serial, remote, name).await?;
        if let Err(e) = open_in_app(&session.local) {
            self.close(&session);
            return Err(e);
        }
        (self.sink)(EditEvent { kind: "opened", file_name: name.into(), error: None });
        Ok(())
    }

    fn close(&self, session: &Arc<Session>) {
        session.closed.store(true, Ordering::SeqCst);
        self.sessions.lock().unwrap().retain(|s| !Arc::ptr_eq(s, session));
    }

    /// The running session for this file, or a new one with a fresh copy.
    async fn session(&self, serial: &str, remote: &str, name: &str) -> Result<Arc<Session>, String> {
        if !is_openable(name) {
            return Err("Droidwire will not open executable file types automatically".into());
        }
        let now = self.adb.stat_file(serial, remote).await?.ok_or("The file no longer exists on the phone")?;
        let running = self.sessions.lock().unwrap().iter().find(|s| s.serial == serial && s.remote == remote).cloned();
        if let Some(s) = running {
            let unsent = source_id(&s.local) != *s.synced.lock().unwrap();
            if unsent || s.target.lock().unwrap().expected == Some(now) {
                return Ok(s);
            }
            self.close(&s); // changed on the phone and not here: start again from the phone's file
        }

        let target = self.queue.edit_target(serial, now).await?;
        let dir = Scratch::new("edit")?;
        let local = join_inside(&dir.0, name)?;
        let (_keep, mut never) = oneshot::channel();
        self.adb.pull(serial, remote, &local, &mut never, |_| {}).await?;
        let copy = source_id(&local).ok_or("The file could not be read")?;
        if file_print(copy).0 != now.0 || self.adb.stat_file(serial, remote).await? != Some(now) {
            return Err("The file changed on the phone while it was being opened. Try again.".into());
        }
        // Not removed when Droidwire quits: the file may still be open in its app. macOS clears this place by itself.
        dir.keep();
        let session = Arc::new(Session {
            serial: serial.into(),
            remote: remote.into(),
            local,
            synced: Mutex::new(Some(copy)),
            target: Mutex::new(target),
            closed: AtomicBool::new(false),
        });
        self.sessions.lock().unwrap().push(session.clone());
        tauri::async_runtime::spawn(watch(self.adb.clone(), self.queue.clone(), self.sink.clone(), session.clone(), name.into()));
        Ok(session)
    }
}

/// Looks at the file itself: editors save by replacing it, which breaks notifications tied to the old one.
async fn watch(adb: Arc<Adb>, queue: Arc<Queue>, sink: Sink, s: Arc<Session>, name: String) {
    static N: AtomicU32 = AtomicU32::new(0);
    let (mut last, mut refused) = (None, None);
    let mut failed: Option<String> = None;
    while !s.closed.load(Ordering::SeqCst) {
        tokio::time::sleep(LOOK_EVERY).await;
        let now = source_id(&s.local);
        if now.is_none() || now != last {
            last = now;
            continue;
        }
        if now == *s.synced.lock().unwrap() || now == refused {
            continue;
        }
        if let Some(id) = failed.take() {
            // The user may have finished the failed one from the transfers panel: its file is then what we expect there
            if queue.store.get(&id).is_some_and(|r| r.state == State::Completed) {
                if let Ok(there) = adb.stat_file(&s.serial, &s.remote).await {
                    s.target.lock().unwrap().expected = there;
                }
            }
            let _ = queue.dismiss(&id).await; // this newer save replaces it
        }
        let id = format!("ul-edit-{}-{}", now_ms(), N.fetch_add(1, Ordering::Relaxed));
        let target = s.target.lock().unwrap().clone();
        let result = match queue.upload_edit(&id, &s.local, &s.remote, &s.serial, target) {
            Ok(()) => queue.outcome(&id).await,
            Err(e) => Err((Code::Unknown, e)),
        };
        match result {
            Ok(sent) => {
                s.target.lock().unwrap().expected = adb.stat_file(&s.serial, &s.remote).await.unwrap_or(Some(sent));
                *s.synced.lock().unwrap() = now;
                sink(EditEvent { kind: "synced", file_name: name.clone(), error: None });
            }
            // Saved again while it was being sent: the next look sends the newer one
            Err(_) if source_id(&s.local) != now => drop(queue.dismiss(&id).await),
            Err((_, message)) => {
                (refused, failed) = (now, Some(id));
                sink(EditEvent { kind: "failed", file_name: name.clone(), error: Some(message) });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue::tests::{on_phone, phone};

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    struct Rig {
        edits: Edits,
        queue: Arc<Queue>,
        dir: PathBuf,
        events: Arc<Mutex<Vec<EditEvent>>>,
        remote: String,
    }

    fn rig(tag: &str) -> Rig {
        let (queue, dir) = phone(tag, "true");
        std::fs::write(dir.join("sd/note.txt"), "one").unwrap();
        let events: Arc<Mutex<Vec<EditEvent>>> = Arc::default();
        let seen = events.clone();
        let edits = Edits::new(queue.adb.clone(), queue.clone(), Arc::new(move |e| seen.lock().unwrap().push(e)));
        Rig { edits, queue, remote: format!("{}/sd/note.txt", dir.display()), dir, events }
    }

    impl Rig {
        fn start(&self) -> Arc<Session> {
            block(self.edits.session("P", &self.remote, "note.txt")).unwrap()
        }

        fn event(&self, n: usize) -> EditEvent {
            for _ in 0..300 {
                if let Some(e) = self.events.lock().unwrap().get(n) {
                    return e.clone();
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            panic!("no event {n}: {:?}", self.queue.snapshot());
        }

        fn phone_has(&self) -> String {
            let all = on_phone(&self.dir);
            assert_eq!(all.len(), 1, "{all:?}");
            all[0].1.clone()
        }
    }

    #[test]
    fn every_save_goes_back_also_one_that_replaces_the_file() {
        let r = rig("edit");
        let s = r.start();
        std::fs::write(&s.local, "two").unwrap();
        assert_eq!((r.event(0).kind, r.phone_has()), ("synced", "two".into()));
        std::fs::write(s.local.with_extension("tmp"), "three").unwrap();
        std::fs::rename(s.local.with_extension("tmp"), &s.local).unwrap();
        assert_eq!((r.event(1).kind, r.phone_has()), ("synced", "three".into()));
        assert!(Arc::ptr_eq(&r.start(), &s), "opening it again continues the same session");
        // Changed on the phone only: the next open starts from that
        std::fs::write(&r.remote, "from the phone").unwrap();
        let again = r.start();
        assert_eq!(std::fs::read_to_string(&again.local).unwrap(), "from the phone");
        assert!(s.closed.load(Ordering::SeqCst));
        r.edits.close(&again);
        for x in [s, again] {
            std::fs::remove_dir_all(x.local.parent().unwrap()).unwrap();
        }
    }

    #[test]
    fn a_file_that_changed_on_the_phone_is_not_overwritten() {
        let r = rig("edit-clash");
        let s = r.start();
        std::fs::write(&r.remote, "someone else's").unwrap();
        std::fs::write(&s.local, "mine").unwrap();
        let e = r.event(0);
        assert!(e.kind == "failed" && e.error.unwrap().contains("changed"));
        assert_eq!((r.phone_has(), std::fs::read_to_string(&s.local).unwrap()), ("someone else's".into(), "mine".into()));
        // Agreed to in the transfers panel, after which saving works again
        let id = r.queue.snapshot()[0].id.clone();
        assert!(block(r.queue.retry(&id)).is_err());
        let agree = crate::queue::RestartOptions { accept_dest_change: true, ..Default::default() };
        block(r.queue.restart(&id, agree)).unwrap();
        block(r.queue.outcome(&id)).unwrap();
        assert_eq!(r.phone_has(), "mine");
        std::fs::write(&s.local, "mine, newer").unwrap();
        assert_eq!((r.event(1).kind, r.phone_has()), ("synced", "mine, newer".into()));
        r.edits.close(&s);
        std::fs::remove_dir_all(s.local.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_save_made_while_the_phone_is_away_is_kept_for_later() {
        let r = rig("edit-away");
        let s = r.start();
        std::fs::rename(r.dir.join("adb"), r.dir.join("adb-away")).unwrap();
        std::fs::copy(r.dir.join("adb-away"), r.dir.join("adb")).unwrap(); // keeps it executable
        std::fs::write(r.dir.join("adb"), "#!/bin/sh\necho \"error: device 'P' not found\" >&2; exit 1\n").unwrap();
        std::fs::write(&s.local, "written offline").unwrap();
        let e = r.event(0);
        assert!(e.kind == "failed" && e.error.unwrap().contains("disconnected"));
        std::fs::rename(r.dir.join("adb-away"), r.dir.join("adb")).unwrap();
        assert_eq!(r.phone_has(), "one");
        let id = r.queue.snapshot()[0].id.clone();
        block(r.queue.retry(&id)).unwrap();
        block(r.queue.outcome(&id)).unwrap();
        assert_eq!(r.phone_has(), "written offline");
        r.edits.close(&s);
        std::fs::remove_dir_all(s.local.parent().unwrap()).unwrap();
    }

    #[test]
    fn programs_are_not_opened() {
        for bad in ["a.command", "a.SH", "x.apk", "y.webloc"] {
            assert!(!is_openable(bad));
        }
        assert!(is_openable("notes.txt") && is_openable("README"));
    }
}
