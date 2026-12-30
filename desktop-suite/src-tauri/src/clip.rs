//! The clipboard between the phone and this Mac, text only, without a mirror. Android keeps apps away from the clipboard
//! unless they are in front, but the adb shell user may use it at any time. Texts are personal: they are never logged,
//! never stored, and never put on a command line.

use crate::adb::Adb;
use crate::helper;
use base64::{engine::general_purpose::STANDARD, Engine};
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
use objc2_foundation::NSString;
use serde::Serialize;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

const LIMIT: Duration = Duration::from_secs(15);
const LOOK: Duration = Duration::from_millis(700);
const AGAIN: Duration = Duration::from_secs(3);
/// Also the limit in PhoneClip.java, there in characters.
const MOST: usize = 200_000;

/// The Mac's side, replaceable in tests.
pub trait Pasteboard: Send + Sync {
    /// Changes with every copy. Reading it, unlike the text, never makes macOS ask the user.
    fn count(&self) -> isize;
    /// The text, and whether a password manager marked it as secret.
    fn read(&self) -> Option<(String, bool)>;
    fn write(&self, text: &str);
}

pub struct Mac;

impl Pasteboard for Mac {
    fn count(&self) -> isize {
        objc2::rc::autoreleasepool(|_| NSPasteboard::generalPasteboard().changeCount())
    }
    fn read(&self) -> Option<(String, bool)> {
        objc2::rc::autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            let marks = ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType"];
            let secret = board.types().is_some_and(|t| marks.iter().any(|m| t.containsObject(&NSString::from_str(m))));
            // SAFETY: a constant that AppKit defines.
            Some((board.stringForType(unsafe { NSPasteboardTypeString })?.to_string(), secret))
        })
    }
    fn write(&self, text: &str) {
        objc2::rc::autoreleasepool(|_| {
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            // SAFETY: a constant that AppKit defines.
            board.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString });
        })
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind", content = "text")]
pub enum PhoneText {
    Text(String),
    Secret(String),
    Empty,
    Locked,
}

fn parse(line: &str) -> Option<PhoneText> {
    let (kind, text) = line.trim_end().strip_prefix("DW|")?.split_once('|')?;
    let text = || String::from_utf8(STANDARD.decode(text).ok()?).ok();
    Some(match kind {
        "text" => PhoneText::Text(text()?),
        "secret" => PhoneText::Secret(text()?),
        "none" => PhoneText::Empty,
        "locked" => PhoneText::Locked,
        _ => return None,
    })
}

pub struct Clip {
    adb: Arc<Adb>,
    mac: Arc<dyn Pasteboard>,
    sync: Mutex<Option<(String, tokio::task::AbortHandle)>>,
}

impl Clip {
    pub fn new(adb: Arc<Adb>, mac: Arc<dyn Pasteboard>) -> Self {
        Clip { adb, mac, sync: Mutex::default() }
    }

    async fn talk(adb: &Adb, serial: &str) -> Result<Child, String> {
        let command = helper::ready(adb, serial, "PhoneClip", "").await?;
        let mut cmd = Command::new(&adb.bin);
        cmd.args(["-s", serial, "shell", &command]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        cmd.spawn().map_err(|e| format!("Could not run adb: {e}"))
    }

    /// One exchange: optionally puts a text on the phone, then returns everything the phone said.
    async fn once(&self, serial: &str, text: Option<&str>) -> Result<String, String> {
        let mut child = Self::talk(&self.adb, serial).await?;
        let mut input = child.stdin.take().ok_or("Could not run adb")?;
        let work = async {
            if let Some(t) = text {
                input.write_all(format!("{}\n", STANDARD.encode(t)).as_bytes()).await.map_err(|e| e.to_string())?;
            }
            drop(input);
            let out = child.wait_with_output().await.map_err(|e| e.to_string())?;
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        };
        tokio::time::timeout(LIMIT, work).await.map_err(|_| "The phone did not answer in time")?
    }

    pub async fn phone(&self, serial: &str) -> Result<PhoneText, String> {
        self.once(serial, None).await?.lines().find_map(parse).ok_or_else(|| "This phone does not share its clipboard".into())
    }

    pub async fn to_mac(&self, serial: &str) -> Result<(), String> {
        match self.phone(serial).await? {
            PhoneText::Text(t) | PhoneText::Secret(t) => {
                self.mac.write(&t);
                Ok(())
            }
            PhoneText::Empty => Err("There is no text on the phone's clipboard".into()),
            PhoneText::Locked => Err("Unlock the phone to read its clipboard".into()),
        }
    }

    pub async fn to_phone(&self, serial: &str) -> Result<(), String> {
        let (text, _) = self.mac.read().filter(|(t, _)| !t.is_empty()).ok_or("There is no text on the Mac's clipboard")?;
        if text.chars().count() > MOST {
            return Err("That text is too long for the phone's clipboard".into());
        }
        let said = self.once(serial, Some(&text)).await?;
        said.lines().any(|l| l.starts_with("DW|set|")).then_some(()).ok_or_else(|| "The phone did not take the text. Unlock it and try again.".into())
    }

    /// Keeps both sides the same until `stop`. What is on them at the start stays: nobody can know which one is wanted.
    pub fn start(&self, serial: &str) {
        let mut sync = self.sync.lock().unwrap();
        if sync.as_ref().is_some_and(|(s, task)| s == serial && !task.is_finished()) {
            return;
        }
        let (adb, mac, to) = (self.adb.clone(), self.mac.clone(), serial.to_string());
        let task = tokio::spawn(async move {
            loop {
                let _ = follow(&adb, &*mac, &to).await;
                tokio::time::sleep(AGAIN).await;
            }
        });
        if let Some((_, old)) = sync.replace((serial.into(), task.abort_handle())) {
            old.abort();
        }
    }

    /// Only the sync with this phone; another window may have started one with a different phone.
    pub fn stop(&self, serial: &str) {
        let mut sync = self.sync.lock().unwrap();
        if let Some((_, task)) = sync.take_if(|(s, _)| s == serial) {
            task.abort();
        }
    }
}

async fn follow(adb: &Adb, mac: &dyn Pasteboard, serial: &str) -> Option<()> {
    let mut child = Clip::talk(adb, serial).await.ok()?;
    let (mut input, output) = (child.stdin.take()?, child.stdout.take()?);
    let mut lines = BufReader::new(output).lines();
    let (mut seen, mut last, mut first) = (mac.count(), String::new(), true);
    let mut look = tokio::time::interval(LOOK);
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let said = parse(&line.ok()??);
                if let Some(PhoneText::Text(t)) = said {
                    if !first && t != last {
                        mac.write(&t);
                        seen = mac.count();
                    }
                    last = t;
                }
                first = false;
            }
            _ = look.tick() => {
                let now = mac.count();
                if now != seen {
                    seen = now;
                    if let Some((t, false)) = mac.read() {
                        if !t.is_empty() && t != last && t.chars().count() <= MOST {
                            input.write_all(format!("{}\n", STANDARD.encode(&t)).as_bytes()).await.ok()?;
                            last = t;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};

    #[derive(Default)]
    struct Board(Mutex<Option<(String, bool)>>, AtomicIsize);
    impl Board {
        fn copy(&self, text: &str, secret: bool) {
            *self.0.lock().unwrap() = Some((text.into(), secret));
            self.1.fetch_add(1, Ordering::SeqCst);
        }
        fn text(&self) -> String {
            self.0.lock().unwrap().clone().map(|t| t.0).unwrap_or_default()
        }
    }
    impl Pasteboard for Board {
        fn count(&self) -> isize {
            self.1.load(Ordering::SeqCst)
        }
        fn read(&self) -> Option<(String, bool)> {
            self.0.lock().unwrap().clone()
        }
        fn write(&self, text: &str) {
            self.copy(text, false);
        }
    }

    /// A phone whose clipboard is the file `phone`; what is put on it is appended to `got`.
    fn rig() -> (Clip, Arc<Board>, std::path::PathBuf) {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("dw-clip-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        let here = dir.display();
        let script = format!(
            "#!/bin/sh\n[ \"$3\" = push ] && exit\ncat '{here}/phone'\n(while kill -0 $$ 2>/dev/null; do [ -f '{here}/next' ] && cat '{here}/next' && rm '{here}/next'; sleep 0.05; done) &\nwhile read -r l; do echo \"$l\" >>'{here}/got'; echo 'DW|set|'; done\nkill $!\n"
        );
        std::fs::write(dir.join("adb"), script).unwrap();
        std::fs::set_permissions(dir.join("adb"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let board = Arc::new(Board::default());
        (Clip::new(Arc::new(Adb::new(dir.join("adb"))), board.clone()), board, dir)
    }

    fn said(kind: &str, text: &str) -> String {
        format!("DW|{kind}|{}\n", STANDARD.encode(text))
    }

    async fn soon(what: &str, test: impl Fn() -> bool) {
        for _ in 0..200 {
            if test() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        panic!("never: {what}");
    }

    #[tokio::test]
    async fn one_text_each_way() {
        let (c, board, dir) = rig();
        std::fs::write(dir.join("phone"), format!("noise\n{}", said("text", "a \"b\"\n$(c) ü"))).unwrap();
        c.to_mac("P").await.unwrap();
        assert_eq!(board.text(), "a \"b\"\n$(c) ü");
        c.to_phone("P").await.unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("got")).unwrap().trim(), STANDARD.encode("a \"b\"\n$(c) ü"));
        for (phone, why) in [("none", "no text"), ("locked", "Unlock")] {
            std::fs::write(dir.join("phone"), said(phone, "")).unwrap();
            assert!(c.to_mac("P").await.unwrap_err().contains(why));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn sync_carries_changes_but_no_secrets_and_no_echo() {
        let (c, board, dir) = rig();
        let got = || std::fs::read_to_string(dir.join("got")).unwrap_or_default();
        let phone = |kind, text| std::fs::write(dir.join("next"), said(kind, text)).unwrap();
        board.copy("mac before", false);
        std::fs::write(dir.join("phone"), said("text", "phone before")).unwrap();
        c.start("P");
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert_eq!((board.text().as_str(), got().as_str()), ("mac before", ""), "nothing moves at the start");
        phone("text", "from phone");
        soon("phone to Mac", || board.text() == "from phone").await;
        board.copy("pass", true);
        tokio::time::sleep(Duration::from_millis(1000)).await;
        phone("secret", "code");
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!((board.text().as_str(), got().as_str()), ("pass", ""), "no secret either way, and no echo of the phone's text");
        board.copy("from mac", false);
        soon("Mac to phone", || got().trim() == STANDARD.encode("from mac")).await;
        c.stop("other");
        assert!(c.sync.lock().unwrap().is_some());
        c.stop("P");
        assert!(c.sync.lock().unwrap().is_none());
        tokio::time::sleep(Duration::from_millis(200)).await;
        board.copy("after", false);
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert_eq!(got().trim(), STANDARD.encode("from mac"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
