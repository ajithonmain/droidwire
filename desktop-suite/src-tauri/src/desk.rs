//! The taskbar and launcher of the phone's desktop. The desktop is a window of scrcpy, so both are panels of ours that stay on
//! its lower edge, over the strip that the phone keeps free for its navigation bar. What they do to the windows on the
//! phone goes through DeskShell.java, which runs there for as long as the desktop is open.

use crate::bar::{screens, title_height, windows, Area, Window};
use crate::mirror::bring_forward;
use crate::windows::Desktop;
use crate::{helper, tools, App};
use base64::{engine::general_purpose::STANDARD, Engine};
use objc2_app_kit::NSWindowOrderingMode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, WebviewUrl};
use tauri_nspanel::{tauri_panel, CollectionBehavior, ManagerExt, PanelBuilder, PanelHandle, StyleMask};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

const BAR: &str = "desk";
const MENU: &str = "desk-menu";
/// Below this the buttons cannot be hit.
const LEAST: f64 = 34.0;
const PACE: [Duration; 2] = [Duration::from_millis(120), Duration::from_millis(16)];
/// The phone may end the helper; more often than this it means the phone does not support it.
const TRIES: u32 = 3;

tauri_panel! {
    panel!(DeskBar {
        config: { can_become_key_window: false, can_become_main_window: false, is_floating_panel: false }
    })
    panel!(DeskMenu {
        config: { can_become_key_window: true, can_become_main_window: false, is_floating_panel: false }
    })
}

/// `DeskApp` in ../src/shared/types.ts, like the others here.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct DeskApp {
    /// "package/class".
    id: String,
    pkg: String,
    name: String,
    /// Never has a second window.
    single: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct DeskWindow {
    id: i64,
    pkg: String,
    title: String,
    visible: bool,
    focused: bool,
    /// Left, top, right and bottom, in pixels of the desktop.
    bounds: [i64; 4],
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Act {
    Start { app: String, another: bool },
    Front { id: i64 },
    Back { id: i64 },
    Close { id: i64 },
    Snap { id: i64, side: Side },
    Home,
    /// For the title bars of the windows.
    Theme { dark: bool },
    /// The phone's Back button.
    Return,
}

#[derive(Clone, Copy, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Left,
    Right,
    Full,
    Window,
}

impl Side {
    fn word(self) -> &'static str {
        match self {
            Side::Left => "left",
            Side::Right => "right",
            Side::Full => "full",
            Side::Window => "window",
        }
    }
}

/// `x` is where it should be centred on the taskbar, all in points.
#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
pub struct Menu {
    /// None is the launcher.
    pkg: Option<String>,
    x: f64,
    w: f64,
    h: f64,
}

struct Shell {
    desktop: Desktop,
    say: mpsc::UnboundedSender<String>,
    ready: bool,
    /// Windows can be free on this phone. Unknown counts as yes.
    free: bool,
    apps: Vec<DeskApp>,
    windows: Vec<DeskWindow>,
    /// Counted, so the same text twice is shown twice.
    notice: (u64, String),
}

#[derive(Default)]
pub struct Desk {
    shell: Mutex<Option<Shell>>,
    menu: Mutex<Option<Menu>>,
}

fn app_line(text: &str) -> Option<DeskApp> {
    let mut parts = text.split('|');
    let (id, single, name) = (parts.next()?, parts.next()?, parts.next()?);
    let (pkg, class) = id.split_once('/')?;
    let plain = !class.is_empty() && class.bytes().all(|b| b.is_ascii_alphanumeric() || b"._$".contains(&b));
    let name = String::from_utf8(STANDARD.decode(name).ok()?).ok()?;
    (tools::is_package(pkg) && plain).then(|| DeskApp { id: id.into(), pkg: pkg.into(), single: single == "1", name: if name.trim().is_empty() { pkg.into() } else { name } })
}

fn window_list(text: &str) -> Vec<DeskWindow> {
    let one = |w: &str| {
        let p: Vec<&str> = w.split(',').collect();
        let n = |i: usize| p.get(i)?.parse::<i64>().ok();
        let title = String::from_utf8(STANDARD.decode(p.get(8)?).ok()?).ok()?;
        Some(DeskWindow { id: n(0)?, pkg: p[1].into(), visible: p[2] == "1", focused: p[3] == "1", bounds: [n(4)?, n(5)?, n(6)?, n(7)?], title })
    };
    text.split(';').filter_map(one).collect()
}

/// The strip that the phone keeps free at the bottom, in its pixels.
fn strip(density: f64) -> f64 {
    (48.0 * density / 160.0).round()
}

/// The picture inside the window: scrcpy keeps its shape and centres it.
fn picture(window: Area, title: f64, whole: Option<Area>, size: (f64, f64)) -> Area {
    let full = whole.is_some_and(|s| window.w >= s.w && window.h >= s.h);
    let title = if full { 0.0 } else { title };
    let inside = Area { y: window.y + title, h: (window.h - title).max(1.0), ..window };
    let scale = (inside.w / size.0).min(inside.h / size.1);
    let (w, h) = (size.0 * scale, size.1 * scale);
    Area { x: inside.x + (inside.w - w) / 2.0, y: inside.y + (inside.h - h) / 2.0, w, h }
}

fn bar_area(picture: Area, size: (f64, f64), density: f64) -> Area {
    let h = (strip(density) * picture.h / size.1).max(LEAST).min(picture.h);
    Area { y: picture.bottom() - h, h, ..picture }
}

fn menu_area(bar: Area, picture: Area, menu: &Menu) -> Area {
    let fit = |v: f64, most: f64| if v.is_finite() { v.clamp(80.0, most.max(80.0)) } else { 80.0 };
    let (w, h) = (fit(menu.w, picture.w - 16.0), fit(menu.h, bar.y - picture.y - 12.0));
    let x = bar.x + if menu.x.is_finite() { menu.x } else { 0.0 } - w / 2.0;
    Area { x: x.min(picture.x + picture.w - w - 8.0).max(picture.x + 8.0), y: bar.y - h - 6.0, w, h }
}

impl Desk {
    fn lock(&self) -> MutexGuard<'_, Option<Shell>> {
        self.shell.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn state(&self) -> Value {
        match &*self.lock() {
            Some(s) => json!({ "serial": s.desktop.serial, "ready": s.ready, "free": s.free, "apps": s.apps, "windows": s.windows, "notice": { "id": s.notice.0, "text": s.notice.1 } }),
            None => Value::Null,
        }
    }

    fn edit(&self, app: &AppHandle, window: &str, f: impl FnOnce(&mut Shell)) {
        let mut shell = self.lock();
        let Some(s) = shell.as_mut().filter(|s| s.desktop.window == window) else { return };
        f(s);
        drop(shell);
        let _ = app.emit("desk", self.state());
    }

    pub fn act(&self, act: Act) -> Result<(), String> {
        let mut shell = self.lock();
        let s = shell.as_mut().ok_or("The desktop is not open.")?;
        let known = |id: i64| s.windows.iter().any(|w| w.id == id).then_some(id).ok_or("That window is closed.");
        let quiet = matches!(act, Act::Theme { .. });
        let line = match act {
            Act::Start { app, another } => {
                let app = s.apps.iter().find(|a| a.id == app).ok_or("That app is not on the phone.")?;
                format!("start {} {}", app.id, if another && !app.single { "new" } else { "one" })
            }
            Act::Front { id } => format!("front {}", known(id)?),
            Act::Back { id } => format!("back {}", known(id)?),
            Act::Close { id } => format!("close {}", known(id)?),
            Act::Snap { id, side } => format!("snap {} {}", known(id)?, side.word()),
            Act::Home => "home".into(),
            Act::Theme { dark } => format!("theme {}", if dark { "dark" } else { "light" }),
            Act::Return => "return".into(),
        };
        s.say.send(line).map_err(|_| "The desktop is closing.")?;
        if !quiet {
            bring_forward(s.desktop.pid);
        }
        Ok(())
    }

    /// False when there is no taskbar that knows this app.
    pub fn start_package(&self, serial: &str, pkg: &str) -> bool {
        let id = self.lock().as_ref().filter(|s| s.ready && s.desktop.serial == serial).and_then(|s| s.apps.iter().find(|a| a.pkg == pkg).map(|a| a.id.clone()));
        id.is_some_and(|app| self.act(Act::Start { app, another: false }).is_ok())
    }
}

/// Called once the desktop has its display. Everything ends by itself with the window.
pub fn start(app: AppHandle, desktop: Desktop) {
    let (say, orders) = mpsc::unbounded_channel();
    let shell = Shell { desktop: desktop.clone(), say, ready: false, free: true, apps: vec![], windows: vec![], notice: (0, String::new()) };
    *app.state::<App>().desk.lock() = Some(shell);
    let _ = app.emit("desk", app.state::<App>().desk.state());
    tauri::async_runtime::spawn(serve(app.clone(), desktop.clone(), orders));
    std::thread::spawn(move || follow(app, desktop));
}

/// Keeps DeskShell running on the phone.
async fn serve(app: AppHandle, desktop: Desktop, mut orders: mpsc::UnboundedReceiver<String>) {
    let state = app.state::<App>();
    let (adb, desk, id) = (state.adb.clone(), state.desk.clone(), desktop.window.clone());
    let checks = "pm list features | grep -c freeform_window_management; settings get global enable_freeform_support";
    if let Ok(said) = adb.shell(&desktop.serial, checks).await {
        let free = said.lines().any(|l| l.trim().parse::<u32>().is_ok_and(|n| n > 0));
        desk.edit(&app, &id, |s| s.free = free);
    }
    for turn in 0..TRIES {
        if turn > 0 {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        if !state.windows.is_open(&id) {
            return;
        }
        // Drawing the title bars may be what ended it, so the next one leaves them out
        let with = if turn > 0 { format!("{} plain", desktop.display) } else { desktop.display.to_string() };
        let Ok(command) = helper::ready(&adb, &desktop.serial, "DeskShell", &with).await else { continue };
        let mut cmd = Command::new(&adb.bin);
        cmd.args(["-s", &desktop.serial, "shell", &command]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        let Ok(mut child) = cmd.spawn() else { continue };
        let (Some(mut input), Some(output)) = (child.stdin.take(), child.stdout.take()) else { continue };
        let mut lines = BufReader::new(output).lines();
        loop {
            tokio::select! {
                line = lines.next_line() => {
                    let Ok(Some(line)) = line else { break };
                    let Some((kind, text)) = line.trim_end().strip_prefix("DW|").and_then(|l| l.split_once('|')) else { continue };
                    match kind {
                        // Told to the taskbar once all are there
                        "app" => {
                            if let (Some(s), Some(a)) = (desk.lock().as_mut().filter(|s| s.desktop.window == id), app_line(text)) {
                                s.apps.retain(|b| b.id != a.id);
                                s.apps.push(a);
                            }
                        }
                        "ready" => desk.edit(&app, &id, |s| {
                            s.apps.sort_by_key(|a| a.name.to_lowercase());
                            s.ready = true;
                        }),
                        "windows" => desk.edit(&app, &id, |s| s.windows = window_list(text)),
                        "left" => {
                            let pkg = STANDARD.decode(text).ok().and_then(|b| String::from_utf8(b).ok());
                            desk.edit(&app, &id, |s| {
                                let name = s.apps.iter().find(|a| Some(&a.pkg) == pkg.as_ref()).map_or("That app", |a| &a.name).to_owned();
                                s.notice = (s.notice.0 + 1, format!("{name} only runs on the phone's own screen"));
                            });
                        }
                        "failed" => desk.edit(&app, &id, |s| s.notice = (s.notice.0 + 1, "The phone did not do that".into())),
                        _ => {}
                    }
                }
                order = orders.recv() => match order.as_deref() {
                    // The window is gone. Closing stdin ends the helper
                    None => return,
                    Some("return") => {
                        let _ = adb.shell(&desktop.serial, &format!("input -d {} keyevent 4", desktop.display)).await;
                    }
                    Some(line) => {
                        if input.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        desk.edit(&app, &id, |s| s.ready = false);
    }
    desk.edit(&app, &id, |s| s.notice = (s.notice.0 + 1, "This phone does not let Droidwire manage its windows".into()));
}

fn panels(app: &AppHandle) -> tauri::Result<(PanelHandle<tauri::Wry>, PanelHandle<tauri::Wry>)> {
    if let (Ok(bar), Ok(menu)) = (app.get_webview_panel(BAR), app.get_webview_panel(MENU)) {
        return Ok((bar, menu));
    }
    let behavior = || CollectionBehavior::new().move_to_active_space().full_screen_auxiliary().ignores_cycle();
    let style = || StyleMask::empty().borderless().nonactivating_panel();
    let bar = PanelBuilder::<_, DeskBar>::new(app, BAR)
        .url(WebviewUrl::App("index.html#desk".into()))
        .size(LogicalSize::new(800.0, 40.0).into())
        .collection_behavior(behavior())
        .hides_on_deactivate(false)
        .has_shadow(false)
        // The desktop is the app in front, so without this the first click would do nothing
        .with_window(|w| w.title("Taskbar").decorations(false).resizable(false).skip_taskbar(true).visible(false).accept_first_mouse(true))
        .style_mask(style())
        .build()?;
    let menu = PanelBuilder::<_, DeskMenu>::new(app, MENU)
        .url(WebviewUrl::App("index.html#desk-menu".into()))
        .size(LogicalSize::new(560.0, 440.0).into())
        .collection_behavior(behavior())
        .hides_on_deactivate(false)
        .with_window(|w| w.title("Taskbar menu").decorations(false).resizable(false).skip_taskbar(true).visible(false).accept_first_mouse(true))
        .style_mask(style())
        .build()?;
    menu.set_transparent(true); // only the corners, the page fills the rest
    menu.set_corner_radius(12.0);
    bar.hide();
    menu.hide();
    Ok((bar, menu))
}

fn frame(a: Area, main_height: f64) -> NSRect {
    NSRect::new(NSPoint::new(a.x, main_height - a.bottom()), NSSize::new(a.w, a.h))
}

/// Main thread only. Asking for the menu that is open closes it.
pub fn menu(app: &AppHandle, wish: Option<Menu>) {
    let desk = app.state::<App>().desk.clone();
    let mut now = desk.menu.lock().unwrap_or_else(|e| e.into_inner());
    let same = matches!((&*now, &wish), (Some(a), Some(b)) if a.pkg == b.pkg);
    *now = wish.filter(|_| !same);
    let next = now.clone();
    drop(now);
    let _ = app.emit("desk-menu", &next);
    let (Some(mtm), Ok((bar, panel))) = (MainThreadMarker::new(), panels(app)) else { return };
    let Some(menu) = next else { return panel.hide() };
    let size = desk.lock().as_ref().map(|s| s.desktop.size);
    let (Some(size), true) = (size, bar.is_visible()) else { return };
    let (main_height, _) = screens(mtm);
    let f = bar.as_panel().frame();
    let bar_at = Area { x: f.origin.x, y: main_height - f.origin.y - f.size.height, w: f.size.width, h: f.size.height };
    let h = f.size.width * size.1 / size.0;
    let whole = Area { y: bar_at.bottom() - h, h, ..bar_at };
    panel.as_panel().setFrame_display(frame(menu_area(bar_at, whole, &menu), main_height), true);
    panel.as_panel().setLevel(bar.as_panel().level());
    panel.show_and_make_key();
}

/// Keeps the taskbar on the desktop's window until that closes. Like the bar at the mirror, it has to look again and again.
fn follow(app: AppHandle, desktop: Desktop) {
    let all = app.state::<App>().windows.clone();
    let (mut bound, mut shown, mut quiet) = (None, None, 0u32);
    while all.is_open(&desktop.window) {
        let list = windows();
        let real = |w: &&Window| w.pid == desktop.pid && w.area.w >= 80.0 && w.area.h >= 80.0;
        let found = list.iter().position(|w| bound.map_or_else(|| real(&w), |id| w.id == id));
        let next = found.map(|i| {
            bound = Some(list[i].id);
            // What is directly in front: the taskbar, unless something came between
            (list[i], i.checked_sub(1).map(|i| list[i].id))
        });
        if next != shown {
            (shown, quiet) = (next, 0);
            let (app, desktop) = (app.clone(), desktop.clone());
            let _ = app.clone().run_on_main_thread(move || draw(&app, &desktop, next.map(|n| n.0)));
        }
        quiet += 1;
        std::thread::sleep(PACE[usize::from(quiet < 20)]);
    }
    let mut shell = app.state::<App>().desk.lock().take_if(|s| s.desktop.window == desktop.window);
    if shell.take().is_some() {
        let _ = app.emit("desk", Value::Null);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            hide_all(&handle);
        });
    }
}

fn hide_all(app: &AppHandle) {
    if app.state::<App>().desk.menu.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
        menu(app, None);
    }
    if let Ok(bar) = app.get_webview_panel(BAR) {
        bar.hide();
    }
}

fn draw(app: &AppHandle, desktop: &Desktop, window: Option<Window>) {
    // Minimised or on another space
    let Some(w) = window else { return hide_all(app) };
    let (Some(mtm), Ok((bar, _))) = (MainThreadMarker::new(), panels(app)) else { return };
    let (main_height, screens) = screens(mtm);
    let on = screens.iter().map(|s| s.0).max_by(|a, b| w.area.overlap(*a).total_cmp(&w.area.overlap(*b)));
    let area = bar_area(picture(w.area, title_height(mtm), on, desktop.size), desktop.size, desktop.density);
    let panel = bar.as_panel();
    let to = frame(area, main_height);
    if panel.frame() != to {
        if app.state::<App>().desk.menu.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
            menu(app, None); // it would stay behind
        }
        panel.setFrame_display(to, true);
    }
    panel.setLevel(w.layer as isize);
    panel.orderWindow_relativeTo(NSWindowOrderingMode::Above, w.id as isize);
}

/// For the harness: where the taskbar, the menu and the desktop are, as macOS lists them.
#[cfg(feature = "harness")]
pub fn inspect(app: &AppHandle) -> Value {
    let all = windows();
    let show = |w: Option<usize>| w.map(|i| json!({ "at": i, "x": all[i].area.x, "y": all[i].area.y, "w": all[i].area.w, "h": all[i].area.h }));
    let of = |label: &str| {
        let id = app.get_webview_panel(label).ok()?.as_panel().windowNumber() as i64;
        show(all.iter().position(|w| w.id == id))
    };
    let pid = app.state::<App>().desk.lock().as_ref().map(|s| s.desktop.pid);
    let key = app.get_webview_panel(MENU).ok().map(|p| p.as_panel().isKeyWindow());
    json!({ "bar": of(BAR), "menu": of(MENU), "menuKey": key, "desktop": show(all.iter().position(|w| Some(w.pid) == pid && w.area.h >= 80.0)) })
}

#[cfg(test)]
mod tests {
    use super::*;

    const HD: (f64, f64) = (1920.0, 1080.0);
    const fn area(x: f64, y: f64, w: f64, h: f64) -> Area {
        Area { x, y, w, h }
    }

    #[test]
    fn reads_apps_and_refuses_what_could_be_a_command() {
        let name = STANDARD.encode("Fotos | mehr");
        assert_eq!(app_line(&format!("com.a.b/com.a.Main$X|1|{name}")), Some(DeskApp { id: "com.a.b/com.a.Main$X".into(), pkg: "com.a.b".into(), name: "Fotos | mehr".into(), single: true }));
        assert_eq!(app_line("com.a.b/.Main|0|").map(|a| (a.name, a.single)), Some(("com.a.b".into(), false)));
        for bad in ["com.a.b/x y|0|", "com.a.b/x\nhome|0|", "com.a.b/|0|", "com.a;b/x|0|", "com.a.b|0|", "com.a.b/x|0|%%", ""] {
            assert_eq!(app_line(bad), None, "{bad}");
        }
    }

    #[test]
    fn reads_the_windows_and_skips_damaged_ones() {
        let title = STANDARD.encode("Notes, 2; x");
        let all = window_list(&format!("7,com.a.b,1,0,10,-20,30,40,{title};x,com.a,1,0,1,1,1,1,;9,com.c,0,1,0,0,5,5,;"));
        assert_eq!(all.iter().map(|w| (w.id, w.visible, w.focused, w.title.as_str())).collect::<Vec<_>>(), [(7, true, false, "Notes, 2; x"), (9, false, true, "")]);
        assert_eq!(all[0].bounds, [10, -20, 30, 40]);
        assert!(window_list("").is_empty());
    }

    #[test]
    fn the_taskbar_covers_the_strip_of_the_phone() {
        let screen = Some(area(0.0, 0.0, 1440.0, 900.0));
        let p = picture(area(100.0, 50.0, 960.0, 568.0), 28.0, screen, HD);
        assert_eq!(p, area(100.0, 78.0, 960.0, 540.0));
        assert_eq!(bar_area(p, HD, 280.0), area(100.0, 576.0, 960.0, 42.0));
        assert_eq!(bar_area(p, HD, 200.0).h, LEAST, "never too small to hit");
        assert_eq!(picture(area(0.0, 0.0, 1440.0, 900.0), 28.0, screen, HD), area(0.0, 45.0, 1440.0, 810.0), "full screen: no title, black above and below");
    }

    #[test]
    fn a_menu_stays_inside_the_desktop() {
        let whole = area(100.0, 78.0, 960.0, 540.0);
        let bar = area(100.0, 578.0, 960.0, 40.0);
        let at = |x, w, h| menu_area(bar, whole, &Menu { pkg: None, x, w, h });
        assert_eq!(at(20.0, 560.0, 440.0), area(108.0, 132.0, 560.0, 440.0));
        assert_eq!(at(950.0, 240.0, 100.0), area(812.0, 472.0, 240.0, 100.0));
        assert!(at(f64::NAN, f64::INFINITY, 9e9).h <= 488.0);
    }
}
