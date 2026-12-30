//! Phone apps in their own Mac windows, and the phone's desktop. Each is a scrcpy of its own that shows a new display on the
//! phone, so the phone's screen stays free for something else. Closing the window ends the display and the apps on it.

use crate::adb::Adb;
use crate::mirror::{ask_to_quit, bring_forward, last_error, safe_label, shows_picture, signal, Mirror, Problem};
use crate::tools;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::process::Child;
use tokio::sync::{mpsc, Notify};

/// Every window needs a video encoder on the phone, and phones have only a few.
const MOST: usize = 6;
const START_LIMIT: Duration = Duration::from_secs(20);
/// After asking the window to close; SIGTERM and SIGKILL follow.
const PATIENCE: Duration = Duration::from_secs(2);
const QUIT_LIMIT: Duration = Duration::from_secs(5);
const ANDROID_10: u32 = 29;

/// The picture inside the window, in points from the top left corner of the main screen.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub struct Place {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Wish {
    /// None opens the desktop.
    pub pkg: Option<String>,
    pub name: String,
    /// "large", "normal" or "small" things on the desktop.
    #[serde(default)]
    pub scale: String,
    pub place: Option<Place>,
    /// How many pixels a point has at `place`.
    #[serde(skip)]
    pub pixels: f64,
}

/// `PhoneWindow` in ../src/shared/types.ts.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    pub serial: String,
    pub pkg: Option<String>,
    pub name: String,
    pub scale: String,
    /// "starting", "open" or "closing".
    pub state: &'static str,
}

struct Open {
    info: Info,
    display: Option<u32>,
    pid: Option<i32>,
    stop: Arc<Notify>,
}

/// The windows after every change, and why one could not open or stay open.
pub enum News {
    Changed(Vec<Info>),
    Failed(String),
    /// The desktop has its display and wants its helper and taskbar.
    Desktop(Desktop),
}

#[derive(Clone, Debug)]
pub struct Desktop {
    pub window: String,
    pub serial: String,
    pub display: u32,
    pub pid: i32,
    pub size: (f64, f64),
    pub density: f64,
}

pub struct Windows {
    adb: Arc<Adb>,
    mirror: Arc<Mirror>,
    open: Mutex<Vec<Open>>,
    /// Held until a window shows its picture: every scrcpy puts the same file on the phone and deletes it once it runs.
    turn: Arc<tokio::sync::Mutex<()>>,
    closing: std::sync::atomic::AtomicBool,
    tell: Box<dyn Fn(News) + Send + Sync>,
}

/// Width, height and density of the desktop. Less density: smaller things, more room. As many pixels as a large Mac window
/// has, because fewer would be stretched.
fn desk(scale: &str) -> Result<&'static str, String> {
    match scale {
        "large" => Ok("2560x1440/373"),
        "normal" | "" => Ok("2560x1440/267"),
        "small" => Ok("2560x1440/200"),
        _ => Err("That desktop size is not known.".into()),
    }
}

/// The same in numbers.
fn measure(scale: &str) -> Option<((f64, f64), f64)> {
    let (size, density) = desk(scale).ok()?.split_once('/')?;
    let (w, h) = size.split_once('x')?;
    Some(((w.parse().ok()?, h.parse().ok()?), density.parse().ok()?))
}

fn arguments(serial: &str, wish: &Wish) -> Result<Vec<String>, String> {
    let mut args = vec![
        format!("--serial={serial}"),
        format!("--window-title={}", safe_label(&wish.name)),
        "--no-terminal-title".into(),
        // Sound would leave the phone, whatever plays it
        "--no-audio".into(),
        "--no-clipboard-autosync".into(),
        format!("--video-bit-rate={}M", if wish.pkg.is_none() { 16 } else { 8 }),
        "--max-fps=60".into(),
        // The Mac has a keyboard; the phone's would cover half of the window
        "--display-ime-policy=hide".into(),
    ];
    match &wish.pkg {
        Some(pkg) if !tools::is_package(pkg) => return Err("Invalid Android package name".into()),
        // The app is laid out anew when the window changes its size
        Some(pkg) => {
            // This kind of window takes its size from the display
            let size = match wish.place {
                Some(p) => {
                    let even = |v: f64| if v.is_finite() { (v * wish.pixels / 2.0).round().clamp(160.0, 4000.0) as i64 * 2 } else { 800 };
                    format!("{}x{}/{}", even(p.w), even(p.h), (160.0 * wish.pixels).clamp(120.0, 640.0) as i64)
                }
                None => "800x1520/320".into(),
            };
            args.extend([format!("--new-display={size}"), "--flex-display".into(), format!("--start-app={pkg}")]);
        }
        // The phone's own desktop would bring its navigation gestures, which take every drag to the side for "back".
        // DeskShell.java puts up the wallpaper instead
        None => args.extend([format!("--new-display={}", desk(&wish.scale)?), "--no-vd-system-decorations".into()]),
    }
    if let Some(p) = wish.place {
        let whole = |v: f64, low: f64, high: f64| if v.is_finite() { v.clamp(low, high).round() as i64 } else { low as i64 };
        args.push(format!("--window-x={}", whole(p.x, -20000.0, 20000.0)));
        args.push(format!("--window-y={}", whole(p.y, -20000.0, 20000.0)));
        if wish.pkg.is_none() {
            args.push(format!("--window-width={}", whole(p.w, 160.0, 8000.0)));
            args.push(format!("--window-height={}", whole(p.h, 160.0, 8000.0)));
        }
    }
    Ok(args)
}

/// From "[server] INFO: New display: 1920x1080/200 (id=4)".
fn display_id(line: &str) -> Option<u32> {
    line.split_once("New display: ")?.1.split_once("(id=")?.1.split_once(')')?.0.parse().ok()
}

impl Windows {
    pub fn new(adb: Arc<Adb>, mirror: Arc<Mirror>, tell: Box<dyn Fn(News) + Send + Sync>) -> Arc<Self> {
        Arc::new(Windows { adb, mirror, open: Mutex::default(), turn: Default::default(), closing: Default::default(), tell })
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Open>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn change(&self, f: impl FnOnce(&mut Vec<Open>)) {
        let mut open = self.lock();
        f(&mut open);
        // Told under the lock, so the screens get the changes in order
        (self.tell)(News::Changed(open.iter().map(|o| o.info.clone()).collect()));
    }

    fn edit(&self, id: &str, f: impl FnOnce(&mut Open)) {
        self.change(|all| all.iter_mut().filter(|o| o.info.id == id).take(1).for_each(f_once(f)));
    }

    pub fn list(&self) -> Vec<Info> {
        self.lock().iter().map(|o| o.info.clone()).collect()
    }

    /// The process behind every window that is up.
    pub fn processes(&self) -> Vec<(Info, i32)> {
        self.lock().iter().filter(|o| o.info.state == "open").filter_map(|o| Some((o.info.clone(), o.pid?))).collect()
    }

    /// Opens the window, or brings it to the front when it is open already. `icon` is the app's picture, for the Dock.
    pub async fn open(self: &Arc<Self>, serial: String, wish: Wish, icon: Option<String>) -> Result<(), String> {
        let args = arguments(&serial, &wish)?;
        self.mirror.ready(&serial).await.map_err(|p: Problem| p.message().to_string())?;
        if let Some(pkg) = &wish.pkg {
            // scrcpy would show an empty window
            tools::component(&self.adb, &serial, pkg).await?;
        }
        let sdk = self.adb.shell(&serial, "getprop ro.build.version.sdk").await.ok().and_then(|v| v.trim().parse::<u32>().ok());
        if sdk.is_some_and(|v| v < ANDROID_10) {
            return Err("App windows and the desktop need Android 10 or later on the phone.".into());
        }
        static COUNT: AtomicU64 = AtomicU64::new(1);
        let id = format!("window-{}", COUNT.fetch_add(1, Ordering::Relaxed));
        let stop = Arc::new(Notify::new());
        let app = wish.pkg.is_some();
        let label = if app { safe_label(&wish.name) } else { "Droidwire Desktop".into() };
        let info = Info { id: id.clone(), serial: serial.clone(), pkg: wish.pkg, name: safe_label(&wish.name), scale: wish.scale, state: "starting" };
        {
            let mut open = self.lock();
            if self.closing.load(Ordering::SeqCst) {
                return Err("Droidwire is closing.".into());
            }
            if let Some(same) = open.iter().find(|o| o.info.serial == serial && o.info.pkg == info.pkg) {
                same.pid.into_iter().for_each(bring_forward);
                return Ok(());
            }
            if info.pkg.is_none() && open.iter().any(|o| o.info.pkg.is_none()) {
                return Err("The desktop of another phone is open. Close it first.".into());
            }
            if open.len() >= MOST {
                return Err(format!("At most {MOST} phone windows can be open. Close one first."));
            }
            open.push(Open { info, display: None, pid: None, stop: stop.clone() });
        }
        // An app without a known picture looks like the mirror, not like the desktop
        let face = if app && icon.is_none() { None } else { self.face(&id, &label, icon.as_deref()) };
        let turn = self.turn.clone().lock_owned().await;
        match self.mirror.launch(args, face.as_deref()) {
            Ok((child, lines)) => {
                let pid = child.id().map(|p| p as i32);
                self.edit(&id, |o| o.pid = pid);
                let me = self.clone();
                tokio::spawn(async move {
                    let failed = me.watch(&id, child, lines, stop, turn).await;
                    if let Some(dir) = face {
                        let _ = std::fs::remove_dir_all(dir);
                    }
                    me.change(|all| all.retain(|o| o.info.id != id));
                    if let Some(why) = failed {
                        (me.tell)(News::Failed(why));
                    }
                });
                Ok(())
            }
            Err(p) => {
                self.change(|all| all.retain(|o| o.info.id != id));
                Err(p.message().into())
            }
        }
    }

    /// A folder with the Dock picture and name of one window. None: it looks like the mirror.
    fn face(&self, id: &str, name: &str, icon: Option<&str>) -> Option<PathBuf> {
        let picture = match icon {
            Some(url) => {
                let png = STANDARD.decode(url.strip_prefix("data:image/png;base64,")?).ok()?;
                Some(png).filter(|p| p.starts_with(b"\x89PNG\r\n\x1a\n") && p.len() <= 1024 * 1024)
            }
            None => None,
        };
        if icon.is_some() && picture.is_none() {
            return None;
        }
        let dir = std::env::temp_dir().join(format!("droidwire-icon-{}-{id}", std::process::id()));
        let made = self.mirror.face(&dir, picture.as_deref(), name);
        if made.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        made.ok().map(|()| dir)
    }

    /// Follows one window to its end. Some: why it ended, when nobody asked for that.
    async fn watch(&self, id: &str, mut child: Child, mut lines: mpsc::UnboundedReceiver<String>, stop: Arc<Notify>, turn: tokio::sync::OwnedMutexGuard<()>) -> Option<String> {
        let mut turn = Some(turn);
        let pid = child.id().map(|p| p as i32);
        let serial = self.lock().iter().find(|o| o.info.id == id).map(|o| o.info.serial.clone()).unwrap_or_default();
        let (mut picture, mut stopping, mut late, mut said) = (false, false, false, None);
        let mut harder = [libc::SIGTERM, libc::SIGKILL].into_iter();
        let deadline = tokio::time::sleep(START_LIMIT);
        tokio::pin!(deadline);
        let exit = loop {
            tokio::select! {
                exit = child.wait() => break exit.ok(),
                Some(line) = lines.recv() => {
                    said = last_error(&line, &serial).or(said);
                    if let Some(display) = display_id(&line) {
                        self.edit(id, |o| o.display = Some(display));
                        // Before there is a picture: nothing is on that display until the helper puts up the wallpaper
                        if let Some(desktop) = self.desktop(id) {
                            (self.tell)(News::Desktop(desktop));
                        }
                    }
                    if shows_picture(&line) && !picture && !stopping {
                        picture = true;
                        drop(turn.take());
                        self.edit(id, |o| o.info.state = "open");
                        pid.into_iter().for_each(bring_forward);
                    }
                }
                _ = stop.notified(), if !stopping => {
                    stopping = true;
                    self.edit(id, |o| o.info.state = "closing");
                    pid.into_iter().for_each(ask_to_quit);
                    deadline.as_mut().reset(tokio::time::Instant::now() + PATIENCE);
                }
                _ = &mut deadline, if stopping || !picture => {
                    if stopping {
                        if let Some(which) = harder.next() {
                            pid.into_iter().for_each(|p| signal(p, which));
                        }
                    } else {
                        (stopping, late) = (true, true);
                        pid.into_iter().for_each(ask_to_quit);
                    }
                    deadline.as_mut().reset(tokio::time::Instant::now() + PATIENCE);
                }
            }
        };
        while let Ok(Some(line)) = tokio::time::timeout(Duration::from_millis(200), lines.recv()).await {
            said = last_error(&line, &serial).or(said);
        }
        if late {
            return Some("The phone sent no picture in time. Unlock it and try again.".into());
        }
        match exit.and_then(|e| e.code()) {
            _ if stopping => None,
            Some(0) => None, // closed by the user
            Some(2) if picture => Some("The phone was disconnected, so its windows closed.".into()),
            _ if picture => Some("A phone window stopped unexpectedly.".into()),
            _ => Some(format!("The window could not open.{}", said.map(|s| format!(" The phone said: {s}")).unwrap_or_default())),
        }
    }

    fn desktop(&self, id: &str) -> Option<Desktop> {
        let open = self.lock();
        let o = open.iter().find(|o| o.info.id == id && o.info.pkg.is_none())?;
        let (size, density) = measure(&o.info.scale)?;
        Some(Desktop { window: id.into(), serial: o.info.serial.clone(), display: o.display?, pid: o.pid?, size, density })
    }

    /// Also while it starts.
    pub fn is_open(&self, id: &str) -> bool {
        self.lock().iter().any(|o| o.info.id == id && o.info.state != "closing")
    }

    pub fn close(&self, id: &str) {
        self.lock().iter().filter(|o| o.info.id == id).for_each(|o| o.stop.notify_one());
    }

    pub fn focus(&self, id: &str) {
        self.lock().iter().filter(|o| o.info.id == id).filter_map(|o| o.pid).for_each(bring_forward);
    }

    /// Ejecting a phone closes its windows.
    pub fn close_for(&self, serial: &str) {
        self.lock().iter().filter(|o| o.info.serial == serial).for_each(|o| o.stop.notify_one());
    }

    /// Opens an app in a window on the phone's desktop.
    pub async fn on_desktop(&self, serial: &str, pkg: &str) -> Result<(), String> {
        let found = self.lock().iter().find(|o| o.info.serial == serial && o.info.pkg.is_none() && o.info.state == "open").and_then(|o| Some((o.display?, o.pid)));
        let (display, pid) = found.ok_or("The desktop is not open.")?;
        tools::launch_on(&self.adb, serial, pkg, display).await?;
        pid.into_iter().for_each(bring_forward);
        Ok(())
    }

    /// Quit path: blocks until the windows are gone.
    pub fn shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        self.lock().iter().for_each(|o| o.stop.notify_one());
        let end = Instant::now() + QUIT_LIMIT;
        while Instant::now() < end && !self.lock().is_empty() {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// `for_each` wants an FnMut; there is at most one window with an id.
fn f_once(f: impl FnOnce(&mut Open)) -> impl FnMut(&mut Open) {
    let mut f = Some(f);
    move |o| {
        if let Some(f) = f.take() {
            f(o)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wish(pkg: Option<&str>) -> Wish {
        Wish { pkg: pkg.map(Into::into), name: "Mäps\n --serial=x".into(), scale: "normal".into(), place: None, pixels: 0.0 }
    }

    #[test]
    fn an_app_gets_a_display_that_follows_the_window() {
        let args = arguments("P", &wish(Some("com.a.b"))).unwrap();
        for a in ["--serial=P", "--flex-display", "--start-app=com.a.b", "--no-audio", "--window-title=Mps --serial=x"] {
            assert!(args.iter().any(|x| x == a), "{a} in {args:?}");
        }
        for bad in ["com.a;id", "+com.a", "?maps", "maps", ""] {
            assert!(arguments("P", &wish(Some(bad))).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_desktop_has_a_size_and_no_app() {
        let args = arguments("P", &wish(None)).unwrap();
        assert!(args.contains(&"--new-display=2560x1440/267".to_string()) && args.contains(&"--no-vd-system-decorations".to_string()) && !args.iter().any(|a| a.starts_with("--start-app") || a == "--flex-display"));
        assert!(arguments("P", &Wish { scale: "9x9 --x".into(), ..wish(None) }).is_err());
    }

    #[test]
    fn a_place_is_whole_numbers_within_reason() {
        let place = Some(Place { x: -10.4, y: f64::NAN, w: 1.0, h: 1e9 });
        let args = arguments("P", &Wish { place, ..wish(None) }).unwrap();
        assert_eq!(args[args.len() - 4..], ["--window-x=-10", "--window-y=-20000", "--window-width=160", "--window-height=8000"].map(String::from));
    }

    #[test]
    fn an_app_window_gets_its_size_through_the_display() {
        let place = Some(Place { x: 534.0, y: 78.0, w: 372.0, h: 708.0 });
        let args = arguments("P", &Wish { place, pixels: 2.0, ..wish(Some("com.a.b")) }).unwrap();
        assert!(args.contains(&"--new-display=744x1416/320".to_string()) && args.contains(&"--window-x=534".to_string()), "{args:?}");
        assert!(!args.iter().any(|a| a.starts_with("--window-width")), "scrcpy refuses it together with --flex-display");
        let odd = Some(Place { x: 0.0, y: 0.0, w: f64::INFINITY, h: 1.0 });
        assert!(arguments("P", &Wish { place: odd, pixels: 1.0, ..wish(Some("com.a.b")) }).unwrap().contains(&"--new-display=800x320/160".to_string()));
    }

    #[test]
    fn every_desktop_size_can_be_measured() {
        assert_eq!(measure("small"), Some(((2560.0, 1440.0), 200.0)));
        assert!(measure("large").is_some() && measure("").is_some() && measure("x").is_none());
    }

    #[test]
    fn reads_the_number_of_the_new_display() {
        assert_eq!(display_id("[server] INFO: New display: 1920x1080/200 (id=14)"), Some(14));
        assert_eq!(display_id("[server] INFO: Device: x (id=14)"), None);
    }
}
