//! The macOS menu bar while Droidwire is in front, and what its items do.

use crate::{dialogs, open, panel, reveal_main, settings, updates, App};
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSColor, NSFont, NSFontAttributeName, NSForegroundColorAttributeName, NSPasteboard, NSPasteboardTypeString, NSWindow};
use objc2_foundation::{NSAttributedString, NSDictionary, NSString};
use tauri::menu::{CheckMenuItem, CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// Every full window: "main" and the extra ones from New Window. Not the menu bar panel.
pub fn is_main(label: &str) -> bool {
    label == "main" || label.starts_with("main-")
}

/// The two settings that are also menu items, so the Settings sheet can keep the ticks right.
pub struct Ticks {
    auto: CheckMenuItem<tauri::Wry>,
    verify: CheckMenuItem<tauri::Wry>,
}

pub fn show_settings(app: &AppHandle, auto: bool, verify: bool) {
    if let Some(ticks) = app.try_state::<Ticks>() {
        let _ = ticks.auto.set_checked(auto);
        let _ = ticks.verify.set_checked(verify);
    }
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, text: &str| MenuItemBuilder::with_id(id, text).build(app);
    let auto = CheckMenuItemBuilder::with_id("auto-update", "Check for Updates Automatically")
        .checked(settings::Settings::read(&app.state::<App>().data_dir).checks_for_updates())
        .build(app)?;
    let verify = CheckMenuItemBuilder::with_id("verify", "Verify Transfers with Checksum")
        .checked(settings::Settings::read(&app.state::<App>().data_dir).verifies_transfers())
        .build(app)?;
    let droidwire = SubmenuBuilder::new(app, "Droidwire")
        .items(&[&item("about", "About Droidwire")?, &item("update", "Check for Updates…")?, &auto, &item("licenses", "Licenses…")?])
        .separator()
        .item(&verify)
        .item(&MenuItemBuilder::with_id("settings", "Settings…").accelerator("CmdOrCtrl+,").build(app)?)
        .separator()
        .hide_with_text("Hide Droidwire")
        .separator()
        .quit_with_text("Quit Droidwire")
        .build()?;
    // No Cmd+W here: the screens use it to close tabs
    let file = SubmenuBuilder::new(app, "File")
        .item(&MenuItemBuilder::with_id("new-window", "New Window").accelerator("CmdOrCtrl+N").build(app)?)
        .separator()
        .items(&[&item("send", "Send Files to Phone…")?, &item("import", "Import Photos…")?])
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit").undo().redo().separator().cut().copy().paste().select_all().build()?;
    let device = SubmenuBuilder::new(app, "Device")
        .items(&[&item("screenshot", "Take Screenshot")?, &item("mirror", "Mirror Phone")?])
        .separator()
        .item(&item("details", "Phone Details")?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View").item(&MenuItemBuilder::with_id("find", "Find or Run…").accelerator("CmdOrCtrl+K").build(app)?).separator().item(&item("panel", "Toggle Menu Bar Panel")?).fullscreen().build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .item(&PredefinedMenuItem::maximize(app, Some("Zoom"))?)
        .separator()
        .item(&PredefinedMenuItem::bring_all_to_front(app, None)?)
        .build()?;
    let help = SubmenuBuilder::new(app, "Help")
        .items(&[&item("github", "Droidwire on GitHub")?, &item("issues", "Report an Issue…")?])
        .separator()
        .item(&item("diagnostics", "Copy Diagnostics")?)
        .build()?;
    app.set_menu(MenuBuilder::new(app).items(&[&droidwire, &file, &edit, &view, &device, &window, &help]).build()?)?;

    app.manage(Ticks { auto: auto.clone(), verify: verify.clone() });
    app.on_menu_event(move |app, event| match event.id().as_ref() {
        "about" => about(),
        "update" => check_for_updates(app),
        "auto-update" => {
            let on = auto.is_checked().unwrap_or(true);
            let saved = settings::update(&app.state::<App>().data_dir, |s| s.check_for_updates_on_launch = Some(on));
            if saved.is_err() {
                let _ = auto.set_checked(!on);
            }
        }
        "verify" => {
            let (on, state) = (verify.is_checked().unwrap_or(false), app.state::<App>());
            if settings::update(&state.data_dir, |s| s.verify_transfers = Some(on)).is_ok() {
                state.queue.check_new.store(on, std::sync::atomic::Ordering::SeqCst);
            } else {
                let _ = verify.set_checked(!on);
            }
        }
        action @ ("licenses" | "settings" | "send" | "import" | "screenshot" | "mirror" | "details" | "find") => {
            if let Some(w) = front_window(app) {
                let _ = app.emit_to(w.label(), "menu-action", action);
            }
        }
        "new-window" => {
            if let Err(e) = new_window(app) {
                eprintln!("Could not open a window: {e}");
            }
        }
        "panel" => panel::toggle(app, app.tray_by_id("droidwire").and_then(|t| t.rect().ok().flatten())),
        "github" => drop(open(&[updates::REPO_URL.as_ref()])),
        "issues" => drop(open(&[format!("{}/issues", updates::REPO_URL).as_ref()])),
        "diagnostics" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let text = crate::diagnostics_text(&crate::collect_diagnostics(&app.state::<App>()).await);
                let _ = app.run_on_main_thread(move || {
                    let board = NSPasteboard::generalPasteboard();
                    board.clearContents();
                    // SAFETY: AppKit constant.
                    board.setString_forType(&NSString::from_str(&text), unsafe { NSPasteboardTypeString });
                });
            });
        }
        _ => {}
    });
    Ok(())
}

/// The window the user is in, or the main one, brought back if it was closed.
fn front_window(app: &AppHandle) -> Option<WebviewWindow> {
    let focused = app.webview_windows().into_values().find(|w| is_main(w.label()) && w.is_focused().unwrap_or(false));
    focused.or_else(|| {
        reveal_main(app);
        app.get_webview_window("main")
    })
}

pub fn new_window(app: &AppHandle) -> tauri::Result<()> {
    let mut config = app.config().app.windows[0].clone();
    let n = (1..).find(|n| app.get_webview_window(&format!("main-{n}")).is_none()).unwrap_or(1);
    config.label = format!("main-{n}");
    if let Some(at) = front_window(app).and_then(|w| Some(w.outer_position().ok()?.to_logical::<f64>(w.scale_factor().ok()?))) {
        (config.x, config.y) = (Some(at.x + 28.0), Some(at.y + 28.0));
    }
    tauri::WebviewWindowBuilder::from_config(app, &config)?.build().map(|_| ())
}

/// Main thread only.
pub fn about() {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    let credits = "Android files on your Mac, over USB or Wi-Fi.\nNo app required on your phone.";
    // SAFETY: AppKit constants, and values of the types these keys are documented to take.
    let credits = unsafe {
        let look = NSDictionary::<NSString, AnyObject>::from_slices(
            &[NSForegroundColorAttributeName, NSFontAttributeName],
            &[NSColor::labelColor().as_ref(), NSFont::systemFontOfSize(NSFont::smallSystemFontSize()).as_ref()],
        );
        NSAttributedString::new_with_attributes(&NSString::from_str(credits), &look)
    };
    let text = NSString::from_str;
    let (name, version, build, copyright) = (text("Droidwire Suite"), text(updates::CURRENT), text("Beta"), text("© 2026 Ajith M Jose. MIT License."));
    let options = NSDictionary::<NSString, AnyObject>::from_slices(
        &[&*text("ApplicationName"), &*text("ApplicationVersion"), &*text("Version"), &*text("Copyright"), &*text("Credits")],
        &[name.as_ref(), version.as_ref(), build.as_ref(), copyright.as_ref(), credits.as_ref()],
    );
    #[allow(deprecated)] // its replacement needs macOS 14, and asking politely does not work from the menu bar panel
    app.activateIgnoringOtherApps(true);
    // SAFETY: see above.
    unsafe { app.orderFrontStandardAboutPanelWithOptions(&options) };
}

fn check_for_updates(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = app.state::<App>().updates.check().await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let (title, detail, buttons): (String, String, &[&str]) = match &result {
                None => (
                    "Update check failed".into(),
                    "Could not get the release list from GitHub (no connection, or GitHub is limiting requests). Try again later.".into(),
                    &["OK"],
                ),
                Some(c) if !c.has_update => (format!("Droidwire is up to date ({}).", c.current_version), String::new(), &["OK"]),
                Some(c) => (
                    format!("Droidwire {} is available", c.latest_tag.trim_start_matches(['v', 'V'])),
                    format!(
                        "You're on {}. Builds are not signed yet, so updates are not automatic. Download the new version from GitHub.",
                        c.current_version
                    ),
                    &["Open Download Page", "Later"],
                ),
            };
            let offers = buttons.len() > 1;
            let Some((window, mtm)) = front_window(&handle).and_then(|w| Some((w.ns_window().ok()?, MainThreadMarker::new()?))) else { return };
            // SAFETY: Tauri returns this window's live NSWindow, and we are on the main thread.
            let window = unsafe { &*window.cast::<NSWindow>() };
            dialogs::alert(window, mtm, &title, &detail, buttons, move |first| {
                if first && offers {
                    let _ = open(&[handle.state::<App>().updates.page().as_ref()]);
                }
            });
        });
    });
}
