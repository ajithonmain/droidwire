//! macOS dialogs shown as sheets on a Droidwire window. Main thread only.

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSModalResponse, NSModalResponseOK, NSOpenPanel, NSWindow};
use objc2_foundation::NSString;
use std::path::PathBuf;

pub fn pick_folder(window: &NSWindow, mtm: MainThreadMarker, done: impl Fn(Option<PathBuf>) + 'static) {
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseDirectories(true);
    panel.setCanChooseFiles(false);
    panel.setCanCreateDirectories(true);
    panel.setMessage(Some(&NSString::from_str("Choose download folder")));
    panel.setPrompt(Some(&NSString::from_str("Choose")));
    let chosen = panel.clone();
    let finished = RcBlock::new(move |response: NSModalResponse| {
        let path = chosen.URL().filter(|_| response == NSModalResponseOK).and_then(|url| url.path());
        done(path.map(|p| PathBuf::from(p.to_string())));
    });
    panel.beginSheetModalForWindow_completionHandler(window, &finished);
}

/// Empty when the user cancelled.
pub fn pick_files(window: &NSWindow, mtm: MainThreadMarker, message: &str, done: impl Fn(Vec<PathBuf>) + 'static) {
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setAllowsMultipleSelection(true);
    panel.setMessage(Some(&NSString::from_str(message)));
    let chosen = panel.clone();
    let finished = RcBlock::new(move |response: NSModalResponse| {
        let urls = if response == NSModalResponseOK { chosen.URLs().to_vec() } else { vec![] };
        done(urls.iter().filter_map(|u| u.path()).map(|p| PathBuf::from(p.to_string())).collect());
    });
    panel.beginSheetModalForWindow_completionHandler(window, &finished);
}

/// `done` hears whether the first button was clicked.
pub fn alert(window: &NSWindow, mtm: MainThreadMarker, title: &str, detail: &str, buttons: &[&str], done: impl Fn(bool) + 'static) {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(detail));
    for b in buttons {
        alert.addButtonWithTitle(&NSString::from_str(b));
    }
    let finished = RcBlock::new(move |response: NSModalResponse| done(response == NSAlertFirstButtonReturn));
    alert.beginSheetModalForWindow_completionHandler(window, Some(&finished));
}
