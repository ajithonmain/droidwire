//! Back, Home and Recents at the mirror. The mirror window belongs to scrcpy, so the buttons are a small panel of ours that
//! stays at its edge. macOS tells no program about another's windows, so the place is read again and again.

use crate::mirror::Mirror;
use crate::App;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject};
use objc2::{define_class, msg_send, sel, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSBackingStoreType, NSBeep, NSBezierPath, NSButton, NSColor, NSImage, NSLineCapStyle, NSLineJoinStyle, NSPanel, NSScreen, NSView, NSWindowCollectionBehavior,
    NSWindowOrderingMode, NSWindowStyleMask,
};
use objc2_core_foundation::{CFArray, CFRetained};
use objc2_core_graphics::{CGWindowListCopyWindowInfo, CGWindowListOption};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSPoint, NSRect, NSSize, NSString};
use std::cell::RefCell;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const THICKNESS: f64 = 40.0;
const GAP: f64 = 4.0;
/// Between two looks: while the mirror stands still, and while it is being moved.
const PACE: [Duration; 2] = [Duration::from_millis(120), Duration::from_millis(16)];

/// Points from the top left corner of the main screen, as the window list counts them.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Area {
    fn right(self) -> f64 {
        self.x + self.w
    }
    fn bottom(self) -> f64 {
        self.y + self.h
    }
    fn overlap(self, o: Area) -> f64 {
        let side = |a: f64, b: f64, c: f64, d: f64| (b.min(d) - a.max(c)).max(0.0);
        side(self.x, self.right(), o.x, o.right()) * side(self.y, self.bottom(), o.y, o.bottom())
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Window {
    id: i64,
    pid: i32,
    layer: i64,
    area: Area,
}

/// `whole` and `free` (without the menu bar and Dock) for each screen. None: the mirror fills a screen, so there is no edge.
fn place(mirror: Area, screens: &[(Area, Area)]) -> Option<Area> {
    let (whole, free) = *screens.iter().max_by(|a, b| mirror.overlap(a.0).total_cmp(&mirror.overlap(b.0)))?;
    if mirror.w >= whole.w && mirror.h >= free.h {
        return None;
    }
    let room = THICKNESS + GAP;
    let column = |x| Area { x, y: mirror.y, w: THICKNESS, h: mirror.h.min(free.bottom() - mirror.y).max(120.0) };
    let row = |y| Area { x: mirror.x, y, w: mirror.w, h: THICKNESS };
    Some(if mirror.bottom() + room <= free.bottom() {
        row(mirror.bottom() + GAP)
    } else if mirror.right() + room <= free.right() {
        column(mirror.right() + GAP)
    } else if mirror.x - room >= free.x {
        column(mirror.x - room)
    } else {
        row(mirror.bottom().min(free.bottom()) - THICKNESS)
    })
}

/// Every window on screen, front to back. Needs no permission: titles and contents are not asked for.
fn windows() -> Vec<Window> {
    objc2::rc::autoreleasepool(|_| {
        let options = CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
        let Some(list): Option<CFRetained<CFArray>> = CGWindowListCopyWindowInfo(options, 0) else { return vec![] };
        // SAFETY: the array and its dictionaries are documented to be bridged Foundation objects with string keys.
        let list: &NSArray<NSDictionary<NSString, AnyObject>> = unsafe { &*(CFRetained::as_ptr(&list).as_ptr().cast_const().cast()) };
        let number = |d: &NSDictionary<NSString, AnyObject>, key: &str| d.objectForKey(&NSString::from_str(key))?.downcast::<NSNumber>().ok().map(|n| n.as_f64());
        list.iter()
            .filter_map(|w| {
                let bounds = w.objectForKey(&NSString::from_str("kCGWindowBounds"))?;
                // SAFETY: documented as the dictionary form of a CGRect: string keys, number values.
                let bounds: &NSDictionary<NSString, AnyObject> = unsafe { &*Retained::as_ptr(&bounds).cast() };
                Some(Window {
                    id: number(&w, "kCGWindowNumber")? as i64,
                    pid: number(&w, "kCGWindowOwnerPID")? as i32,
                    layer: number(&w, "kCGWindowLayer")? as i64,
                    area: Area { x: number(bounds, "X")?, y: number(bounds, "Y")?, w: number(bounds, "Width")?, h: number(bounds, "Height")? },
                })
            })
            .collect()
    })
}

struct Press(Box<dyn Fn(&'static str)>);

define_class!(
    // SAFETY: NSObject has no subclassing requirements.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DroidwireMirrorKeys"]
    #[ivars = Press]
    struct Keys;

    impl Keys {
        #[unsafe(method(back:))]
        fn back(&self, _sender: Option<&AnyObject>) {
            (self.ivars().0)("back")
        }
        #[unsafe(method(home:))]
        fn home(&self, _sender: Option<&AnyObject>) {
            (self.ivars().0)("home")
        }
        #[unsafe(method(recents:))]
        fn recents(&self, _sender: Option<&AnyObject>) {
            (self.ivars().0)("recents")
        }
    }
);

define_class!(
    // SAFETY: overrides one documented method of NSView and adds no state.
    #[unsafe(super(NSButton))]
    #[thread_kind = MainThreadOnly]
    #[name = "DroidwireMirrorButton"]
    struct Key;

    impl Key {
        /// The mirror is the app in front, so without this the first click would do nothing.
        #[unsafe(method(acceptsFirstMouse:))]
        fn accepts_first_mouse(&self, _event: Option<&AnyObject>) -> bool {
            true
        }
    }
);

struct Bar {
    panel: Retained<NSPanel>,
    buttons: [Retained<Key>; 3],
    _keys: Retained<Keys>, // a button does not keep its target alive
}

thread_local! {
    static BAR: RefCell<Option<Bar>> = const { RefCell::new(None) };
}

fn icon(name: &'static str, label: &str) -> Retained<NSImage> {
    let draw = RcBlock::new(move |_| {
        let at = |x, y| NSPoint::new(x, y);
        let square = |inset: f64| NSRect::new(at(inset, inset), NSSize::new(18.0 - 2.0 * inset, 18.0 - 2.0 * inset));
        let path = match name {
            "home" => NSBezierPath::bezierPathWithOvalInRect(square(3.0)),
            "recents" => NSBezierPath::bezierPathWithRoundedRect_xRadius_yRadius(square(3.5), 2.0, 2.0),
            _ => {
                let arrow = NSBezierPath::bezierPath();
                arrow.moveToPoint(at(11.5, 3.0));
                arrow.lineToPoint(at(5.5, 9.0));
                arrow.lineToPoint(at(11.5, 15.0));
                arrow
            }
        };
        path.setLineWidth(1.8);
        path.setLineCapStyle(NSLineCapStyle::Round);
        path.setLineJoinStyle(NSLineJoinStyle::Round);
        NSColor::blackColor().setStroke();
        path.stroke();
        Bool::YES
    });
    let image = NSImage::imageWithSize_flipped_drawingHandler(NSSize::new(18.0, 18.0), false, &draw);
    image.setTemplate(true);
    image.setAccessibilityDescription(Some(&NSString::from_str(label)));
    image
}

impl Bar {
    fn new(press: Box<dyn Fn(&'static str)>, mtm: MainThreadMarker) -> Self {
        let keys = Keys::alloc(mtm).set_ivars(Press(press));
        // SAFETY: plain init of our own class.
        let keys: Retained<Keys> = unsafe { msg_send![super(keys), init] };
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(300.0, THICKNESS));
        // A click must not take the keyboard from the mirror, nor bring Droidwire's other windows forward
        let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
        // SAFETY: the designated initialiser, on the main thread.
        let panel: Retained<NSPanel> =
            unsafe { msg_send![NSPanel::alloc(mtm), initWithContentRect: frame, styleMask: style, backing: NSBackingStoreType::Buffered, defer: false] };
        // SAFETY: we own the panel and never call close, so it must not free itself.
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setHidesOnDeactivate(false);
        panel.setCanHide(false);
        panel.setBecomesKeyOnlyIfNeeded(true);
        panel.setOpaque(false);
        panel.setBackgroundColor(Some(&NSColor::clearColor()));
        panel.setHasShadow(true);
        panel.setCollectionBehavior(NSWindowCollectionBehavior::IgnoresCycle | NSWindowCollectionBehavior::MoveToActiveSpace);
        let view: Retained<NSView> = panel.contentView().expect("a new panel has a view");
        view.setWantsLayer(true);
        if let Some(layer) = view.layer() {
            // Surface and border of the app's dark theme
            let shade = |v: f64| NSColor::colorWithSRGBRed_green_blue_alpha(v, v, v, 1.0).CGColor();
            layer.setBackgroundColor(Some(&shade(0.08)));
            layer.setBorderColor(Some(&shade(0.2)));
            layer.setBorderWidth(1.0);
            layer.setCornerRadius(10.0);
        }
        let buttons = [("back", "Back", sel!(back:)), ("home", "Home", sel!(home:)), ("recents", "Recents", sel!(recents:))].map(|(name, label, action)| {
            // SAFETY: the target implements each of these selectors with one argument, and lives as long as the button.
            let b: Retained<Key> = unsafe { msg_send![Key::class(), buttonWithImage: &*icon(name, label), target: &*keys, action: action] };
            b.setBordered(false);
            b.setContentTintColor(Some(&NSColor::colorWithSRGBRed_green_blue_alpha(0.96, 0.96, 0.96, 1.0)));
            b.setToolTip(Some(&NSString::from_str(label)));
            view.addSubview(&b);
            b
        });
        Bar { panel, buttons, _keys: keys }
    }

    /// Moves the bar and puts it directly in front of the mirror, behind whatever covers the mirror.
    fn show(&self, area: Area, mirror: Window, main_height: f64) {
        let frame = NSRect::new(NSPoint::new(area.x, main_height - area.bottom()), NSSize::new(area.w, area.h));
        if self.panel.frame() != frame {
            self.panel.setFrame_display(frame, true);
            let upright = area.h > area.w;
            for (i, b) in self.buttons.iter().enumerate() {
                let (i, third) = (i as f64, area.w.max(area.h) / 3.0);
                b.setFrame(match upright {
                    true => NSRect::new(NSPoint::new(0.0, (2.0 - i) * third), NSSize::new(area.w, third)),
                    false => NSRect::new(NSPoint::new(i * third, 0.0), NSSize::new(third, area.h)),
                });
            }
        }
        self.panel.setLevel(mirror.layer as isize); // "keep on top" puts the mirror on a level above
        self.panel.orderWindow_relativeTo(NSWindowOrderingMode::Above, mirror.id as isize);
    }
}

fn screens(mtm: MainThreadMarker) -> (f64, Vec<(Area, Area)>) {
    let all = NSScreen::screens(mtm);
    let height = all.firstObject().map_or(0.0, |s| s.frame().size.height);
    let area = |r: NSRect| Area { x: r.origin.x, y: height - r.origin.y - r.size.height, w: r.size.width, h: r.size.height };
    (height, all.iter().map(|s| (area(s.frame()), area(s.visibleFrame()))).collect())
}

/// Keeps the bar at the mirror until that session ends.
pub fn follow(app: AppHandle, session: String, pid: i32) {
    std::thread::spawn(move || {
        let mirror = app.state::<App>().mirror.clone();
        let (mut bound, mut shown, mut quiet) = (None, None, 0u32);
        while mirror.runs(&session) {
            let all = windows();
            // scrcpy can open more windows, such as a tooltip. The first real one is the mirror and stays it.
            let real = |w: &&Window| w.pid == pid && w.area.w >= 80.0 && w.area.h >= 80.0;
            let found = all.iter().position(|w| bound.map_or_else(|| real(&w), |id| w.id == id));
            let next = found.map(|i| {
                bound = Some(all[i].id);
                // What is directly in front: the bar, unless something came between
                (all[i], i.checked_sub(1).map(|i| all[i].id))
            });
            if next != shown {
                (shown, quiet) = (next, 0);
                let (session, mirror) = (session.clone(), mirror.clone());
                let _ = app.run_on_main_thread(move || draw(next.map(|n| n.0), session, mirror));
            }
            quiet += 1;
            std::thread::sleep(PACE[usize::from(quiet < 20)]);
        }
        let _ = app.run_on_main_thread(|| {
            if let Some(bar) = BAR.take() {
                bar.panel.orderOut(None);
            }
        });
    });
}

fn draw(window: Option<Window>, session: String, mirror: Arc<Mirror>) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let (main_height, screens) = screens(mtm);
    let to = window.and_then(|w| Some((w, place(w.area, &screens)?)));
    BAR.with_borrow_mut(|bar| match to {
        Some((w, area)) => {
            let bar = bar.get_or_insert_with(|| {
                let press = move |action| {
                    let (mirror, session) = (mirror.clone(), session.clone());
                    tauri::async_runtime::spawn(async move {
                        if mirror.nav(&session, action).await.is_err() {
                            NSBeep();
                        }
                    });
                };
                Bar::new(Box::new(press), mtm)
            });
            bar.show(area, w, main_height);
        }
        // Minimised, on another desktop, or filling the screen
        None => bar.iter().for_each(|b| b.panel.orderOut(None)),
    });
}

/// A mouse click in the middle of the button, by the way macOS delivers one.
#[cfg(feature = "harness")]
fn click(panel: &NSPanel, b: &NSButton) {
    use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags, NSEventType};
    let f = b.frame();
    let at = NSPoint::new(f.origin.x + f.size.width / 2.0, f.origin.y + f.size.height / 2.0);
    let event = |kind| {
        NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            kind, at, NSEventModifierFlags::empty(), 0.0, panel.windowNumber(), None, 0, 1, 1.0,
        )
    };
    let app = NSApplication::sharedApplication(b.mtm());
    // The button waits for the release while it handles the press, so that one has to be in line already
    if let (Some(down), Some(up)) = (event(NSEventType::LeftMouseDown), event(NSEventType::LeftMouseUp)) {
        app.postEvent_atStart(&up, false);
        app.sendEvent(&down);
    }
}

/// For the harness: the bar and the mirror as macOS lists them, and a press of one button.
#[cfg(feature = "harness")]
pub fn inspect(pid: Option<i32>, press: Option<usize>) -> serde_json::Value {
    let all = windows();
    BAR.with_borrow(|bar| {
        let Some(bar) = bar else { return serde_json::json!(null) };
        if let Some(b) = press.and_then(|i| bar.buttons.get(i)) {
            click(&bar.panel, b);
        }
        let find = |id: Option<i64>| all.iter().position(|w| id.map_or(Some(w.pid) == pid && w.area.h >= 80.0, |id| w.id == id));
        let show = |i: Option<usize>| i.map(|i| serde_json::json!({ "at": i, "id": all[i].id, "layer": all[i].layer, "x": all[i].area.x, "y": all[i].area.y, "w": all[i].area.w, "h": all[i].area.h }));
        serde_json::json!({ "visible": bar.panel.isVisible(), "bar": show(find(Some(bar.panel.windowNumber() as i64))), "mirror": show(find(None)) })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn area(x: f64, y: f64, w: f64, h: f64) -> Area {
        Area { x, y, w, h }
    }
    /// A main screen with menu bar and Dock, and a second one to its right.
    const SCREENS: [(Area, Area); 2] = [(area(0.0, 0.0, 1440.0, 900.0), area(0.0, 30.0, 1440.0, 800.0)), (area(1440.0, 0.0, 1000.0, 1000.0), area(1440.0, 0.0, 1000.0, 1000.0))];

    #[test]
    fn the_bar_stays_at_an_edge_and_on_the_screen() {
        let at = |x, y, w, h| place(area(x, y, w, h), &SCREENS);
        assert_eq!(at(500.0, 40.0, 326.0, 700.0), Some(area(500.0, 744.0, 326.0, 40.0)), "below");
        assert_eq!(at(500.0, 40.0, 326.0, 780.0), Some(area(830.0, 40.0, 40.0, 780.0)), "no room below: right");
        assert_eq!(at(1110.0, 40.0, 326.0, 780.0), Some(area(1066.0, 40.0, 40.0, 780.0)), "nor right: left");
        assert_eq!(at(10.0, 40.0, 1420.0, 780.0), Some(area(10.0, 780.0, 1420.0, 40.0)), "nowhere: over the bottom");
        assert_eq!(at(1500.0, 100.0, 300.0, 850.0), Some(area(1500.0, 954.0, 300.0, 40.0)), "the second screen has no Dock");
        assert_eq!(at(0.0, 0.0, 1440.0, 900.0), None, "full screen");
        assert_eq!(place(area(0.0, 0.0, 9.0, 9.0), &[]), None);
    }
}
