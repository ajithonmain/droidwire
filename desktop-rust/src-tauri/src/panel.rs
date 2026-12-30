//! Menu bar icon and its drop-down panel: takes keyboard input without activating the app.

use tauri::tray::{MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Rect, WebviewUrl};
use tauri_nspanel::{tauri_panel, CollectionBehavior, ManagerExt, PanelBuilder, PanelLevel, StyleMask};

pub const LABEL: &str = "menubar";
const WIDTH: f64 = 320.0;

tauri_panel! {
    panel!(MenubarPanel {
        config: {
            can_become_key_window: true,
            can_become_main_window: false,
            is_floating_panel: true
        }
    })
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    PanelBuilder::<_, MenubarPanel>::new(app, LABEL)
        .url(WebviewUrl::App("index.html#menubar".into()))
        .size(LogicalSize::new(WIDTH, 380.0).into())
        .level(PanelLevel::PopUpMenu)
        .collection_behavior(CollectionBehavior::new().can_join_all_spaces().full_screen_auxiliary().ignores_cycle())
        .hides_on_deactivate(false)
        .with_window(|w| w.decorations(false).resizable(false).skip_taskbar(true).visible(false))
        .style_mask(StyleMask::empty().borderless().nonactivating_panel())
        .build()?
        .hide();
    TrayIconBuilder::with_id("droidwire")
        // Only its shape counts: macOS colours it like the other menu bar icons
        .icon_templated(tauri::include_image!("../icons/menubar.png"))
        .tooltip("Droidwire")
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button_state: MouseButtonState::Up, rect, .. } = event {
                toggle(tray.app_handle(), Some(rect));
            }
        })
        .build(app)?;
    Ok(())
}

/// Main thread only.
pub fn toggle(app: &AppHandle, anchor: Option<Rect>) {
    let Ok(panel) = app.get_webview_panel(LABEL) else { return };
    if panel.is_visible() {
        panel.hide();
        return;
    }
    if let (Some(rect), Some(win)) = (anchor, app.get_webview_window(LABEL)) {
        place(app, &win, rect);
    }
    panel.show_and_make_key();
}

/// Centred under the icon, kept on that display. The icon's rect and the monitors are both in that display's pixels;
/// Tauri's monitor_from_point expects points instead, so the display is looked up here.
fn place(app: &AppHandle, win: &tauri::WebviewWindow, rect: Rect) {
    let pos = rect.position.to_physical::<f64>(1.0);
    let Some(m) = app.available_monitors().unwrap_or_default().into_iter().find(|m| {
        let (x, y) = (m.position().x as f64, m.position().y as f64);
        pos.x >= x && pos.x < x + m.size().width as f64 && pos.y >= y && pos.y < y + m.size().height as f64
    }) else {
        return;
    };
    let scale = m.scale_factor();
    let size = rect.size.to_physical::<f64>(scale);
    let left = m.position().x as f64 / scale;
    let right = left + m.size().width as f64 / scale;
    let x = panel_x((pos.x + size.width / 2.0) / scale, left, right);
    let _ = win.set_position(LogicalPosition::new(x, (pos.y + size.height) / scale + 6.0));
}

fn panel_x(icon_centre: f64, left: f64, right: f64) -> f64 {
    (icon_centre - WIDTH / 2.0).min(right - WIDTH - 8.0).max(left + 8.0)
}

pub fn hide(app: &AppHandle) {
    if let Ok(panel) = app.get_webview_panel(LABEL) {
        panel.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::panel_x;

    #[test]
    fn panel_is_centred_under_the_icon_and_stays_on_its_display() {
        assert_eq!(panel_x(985.0, 0.0, 1440.0), 825.0);
        assert_eq!(panel_x(1430.0, 0.0, 1440.0), 1112.0);
        assert_eq!(panel_x(-1430.0, -1440.0, 0.0), -1432.0);
    }
}
