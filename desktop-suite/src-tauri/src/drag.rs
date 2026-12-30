//! Dragging files out of the window. Files that arrive from the phone at once are dragged as ordinary files, which every app
//! accepts. For the rest macOS gets a promise: the drag starts right away and the copy begins where the file is dropped.

use crate::adb::{Adb, CANCELLED};
use crate::parse::join_inside;
use crate::preview::Scratch;
use crate::queue::{DeviceContext, Queue};
use block2::DynBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSDragOperation, NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent, NSEventModifierFlags,
    NSEventType, NSFilePromiseProvider, NSFilePromiseProviderDelegate, NSImage, NSPasteboardWriting, NSWindow,
};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSError, NSOperationQueue, NSPoint, NSRect, NSString, NSURL};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

/// Long enough for a photo over USB, short enough that nobody notices the wait.
pub const AT_ONCE: Duration = Duration::from_millis(400);

pub struct Item {
    pub remote: String,
    pub name: String,
}

pub enum Load {
    Files(Vec<PathBuf>),
    Promises(Vec<Promise>),
}

/// Copies of all files if they arrive in time. The folder must outlive the drag: the receiving app may still be copying.
pub async fn fetch_quickly(adb: &Adb, serial: &str, items: &[Item], limit: Duration) -> Result<Option<(PathBuf, Vec<PathBuf>)>, String> {
    let dir = Scratch::new("drag")?;
    let into = dir.0.clone();
    let (stop, mut stopped) = oneshot::channel();
    let all = async {
        let mut paths = Vec::new();
        for item in items {
            let local = join_inside(&into, &item.name)?;
            adb.pull(serial, &item.remote, &local, &mut stopped, |_| {}).await?;
            paths.push(local);
        }
        Ok(paths)
    };
    tokio::pin!(all);
    let done = tokio::select! {
        done = &mut all => done,
        () = tokio::time::sleep(limit) => {
            let _ = stop.send(());
            all.await // ends adb properly
        }
    };
    match done {
        Ok(paths) => Ok(Some((dir.keep(), paths))),
        Err(e) if e == CANCELLED => Ok(None),
        Err(e) => Err(e),
    }
}

/// One file that is copied when it is dropped, as an ordinary saved download: visible, cancellable, restartable.
pub struct Promise {
    pub queue: Arc<Queue>,
    pub device: DeviceContext,
    pub item: Item,
}

impl Promise {
    fn keep(&self, dest: &Path) -> Result<(), String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let id = format!("dl-drag-{now}-{}", NEXT.fetch_add(1, Ordering::Relaxed));
        tauri::async_runtime::block_on(async {
            self.queue.download(&id, &self.item.remote, dest.to_path_buf(), self.device.clone()).await?;
            match self.queue.outcome(&id).await {
                Ok(_) => Ok(()),
                // The screens clear finished transfers on their own, possibly before we looked
                Err(_) if dest.exists() => Ok(()),
                Err((_, message)) => Err(message),
            }
        })
    }
}

struct PromiseState {
    promise: Promise,
    queue: Retained<NSOperationQueue>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and the class does not implement Drop.
    #[unsafe(super(NSObject))]
    #[name = "DroidwirePromise"]
    #[ivars = PromiseState]
    struct PromiseDelegate;

    unsafe impl NSObjectProtocol for PromiseDelegate {}

    unsafe impl NSFilePromiseProviderDelegate for PromiseDelegate {
        #[unsafe(method_id(filePromiseProvider:fileNameForType:))]
        fn name(&self, _provider: &NSFilePromiseProvider, _kind: &NSString) -> Retained<NSString> {
            NSString::from_str(&self.ivars().promise.item.name)
        }

        #[unsafe(method(filePromiseProvider:writePromiseToURL:completionHandler:))]
        fn write(&self, _provider: &NSFilePromiseProvider, url: &NSURL, done: &DynBlock<dyn Fn(*mut NSError)>) {
            let dest = url.path().map(|p| PathBuf::from(p.to_string())).ok_or("No destination".to_string());
            match dest.and_then(|d| self.ivars().promise.keep(&d)) {
                Ok(()) => done.call((std::ptr::null_mut(),)),
                Err(message) => done.call((Retained::as_ptr(&failure(&message)) as *mut NSError,)),
            }
        }

        // Never the main queue: writing waits for the whole copy
        #[unsafe(method_id(operationQueueForFilePromiseProvider:))]
        fn queue(&self, _provider: &NSFilePromiseProvider) -> Retained<NSOperationQueue> {
            self.ivars().queue.clone()
        }
    }
);

fn failure(message: &str) -> Retained<NSError> {
    let key = NSString::from_str("NSLocalizedDescription");
    let text = NSString::from_str(message);
    let info = NSDictionary::from_slices(&[&*key], &[text.as_ref()]);
    // SAFETY: the dictionary holds the documented key with a string value.
    unsafe { NSError::errorWithDomain_code_userInfo(&NSString::from_str("com.droidwire"), 1, Some(&info)) }
}

impl PromiseDelegate {
    fn new(state: PromiseState) -> Retained<Self> {
        let this = Self::alloc().set_ivars(state);
        // SAFETY: NSObject's init takes no arguments and returns the object.
        unsafe { msg_send![super(this), init] }
    }
}

type Ended = Box<dyn Fn(bool, NSPoint)>;

define_class!(
    // SAFETY: as above.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "DroidwireDragSource"]
    #[ivars = Ended]
    struct Source;

    unsafe impl NSObjectProtocol for Source {}

    unsafe impl NSDraggingSource for Source {
        #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
        fn allowed(&self, _session: &NSDraggingSession, _context: NSDraggingContext) -> NSDragOperation {
            NSDragOperation::Copy
        }

        #[unsafe(method(draggingSession:endedAtPoint:operation:))]
        fn ended(&self, _session: &NSDraggingSession, at: NSPoint, operation: NSDragOperation) {
            (self.ivars())(operation != NSDragOperation::None, at);
        }
    }
);

/// The type apps look at to decide whether they want the file.
fn file_type(name: &str) -> Retained<NSString> {
    let any = || NSString::from_str("public.data");
    let (Some(ext), Some(class)) = (Path::new(name).extension().and_then(|e| e.to_str()), AnyClass::get(c"UTType")) else { return any() };
    // SAFETY: documented UTType methods (macOS 11), both returning objects that may be nil.
    let id: Option<Retained<NSString>> = unsafe {
        let kind: Option<Retained<NSObject>> = msg_send![class, typeWithFilenameExtension: &*NSString::from_str(ext)];
        kind.and_then(|k| msg_send![&*k, identifier])
    };
    id.filter(|i| !i.to_string().starts_with("dyn.")).unwrap_or_else(any)
}

/// `ended` gets whether something took the files, and whether that happened over this window.
pub fn begin(window: &NSWindow, load: Load, mtm: MainThreadMarker, ended: impl Fn(bool, bool) + 'static) -> Result<(), String> {
    // Starting a drag after the button went up would strand the drag image on screen
    if NSEvent::pressedMouseButtons() & 1 == 0 {
        return Err("Mouse released before the file was ready".into());
    }
    let view = window.contentView().ok_or("The window has no content")?;
    let at = window.mouseLocationOutsideOfEventStream();
    let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(include_bytes!("../../icons/drag.png"))).ok_or("No drag image")?;
    let size = image.size();
    let frame = NSRect::new(NSPoint::new(at.x - size.width / 2.0, at.y - size.height / 2.0), size);

    let writers: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = match load {
        Load::Files(paths) => paths
            .iter()
            .map(|p| ProtocolObject::from_retained(NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&p.to_string_lossy()), false)))
            .collect(),
        Load::Promises(promises) => {
            let queue = NSOperationQueue::new();
            queue.setMaxConcurrentOperationCount(4);
            promises.into_iter().map(|p| ProtocolObject::from_retained(provider(p, &queue))).collect()
        }
    };
    let items: Vec<Retained<NSDraggingItem>> = writers
        .iter()
        .map(|w| {
            let item = NSDraggingItem::initWithPasteboardWriter(NSDraggingItem::alloc(), w);
            // SAFETY: an NSImage is a valid drag image.
            unsafe { item.setDraggingFrame_contents(frame, Some(&image)) };
            item
        })
        .collect();

    let time = NSApplication::sharedApplication(mtm).currentEvent().map_or(0.0, |e| e.timestamp());
    let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        NSEventType::LeftMouseDragged,
        at,
        NSEventModifierFlags::empty(),
        time,
        window.windowNumber(),
        None,
        0,
        1,
        1.0,
    )
    .ok_or("Could not start the drag")?;
    let home = window.frame();
    let over_us = move |p: NSPoint| {
        p.x >= home.origin.x && p.y >= home.origin.y && p.x < home.origin.x + home.size.width && p.y < home.origin.y + home.size.height
    };
    let source = Source::alloc(mtm).set_ivars(Box::new(move |taken, at| ended(taken, over_us(at))) as Ended);
    // SAFETY: NSObject's init takes no arguments and returns the object.
    let source: Retained<Source> = unsafe { msg_send![super(source), init] };
    view.beginDraggingSessionWithItems_event_source(&NSArray::from_retained_slice(&items), &event, ProtocolObject::from_ref(&*source));
    Ok(())
}

fn provider(promise: Promise, queue: &Retained<NSOperationQueue>) -> Retained<NSFilePromiseProvider> {
    let kind = file_type(&promise.item.name);
    let delegate = PromiseDelegate::new(PromiseState { promise, queue: queue.clone() });
    let provider = NSFilePromiseProvider::initWithFileType_delegate(NSFilePromiseProvider::alloc(), &kind, ProtocolObject::from_ref(&*delegate));
    // The provider does not keep its delegate alive, and the copy outlasts the drag.
    // SAFETY: userInfo accepts any object.
    unsafe { provider.setUserInfo(Some(&delegate)) };
    provider
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue::tests::phone;
    use tauri::async_runtime::block_on;

    fn item(dir: &Path, name: &str) -> Item {
        Item { remote: format!("{}/sd/{name}", dir.display()), name: name.into() }
    }

    fn scratch_folders() -> usize {
        let prefix = format!("droidwire-drag-{}-", std::process::id());
        std::fs::read_dir(std::env::temp_dir()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with(&prefix)).count()
    }

    #[test]
    fn small_files_are_ready_and_slow_ones_are_given_up_cleanly() {
        let (queue, dir) = phone("drag-quick", "true");
        std::fs::write(dir.join("sd/a.txt"), "one").unwrap();
        std::fs::write(dir.join("sd/b.txt"), "two").unwrap();
        let items = [item(&dir, "a.txt"), item(&dir, "b.txt")];
        let (kept, paths) = block_on(fetch_quickly(&queue.adb, "P", &items, Duration::from_secs(10))).unwrap().unwrap();
        assert_eq!(paths.iter().map(|p| std::fs::read_to_string(p).unwrap()).collect::<Vec<_>>(), ["one", "two"]);
        std::fs::remove_dir_all(kept).unwrap();
        // The same phone, but every command hangs
        std::fs::write(dir.join("adb"), "#!/bin/sh\nexec sleep 30\n").unwrap();
        let started = std::time::Instant::now();
        assert!(block_on(fetch_quickly(&queue.adb, "P", &items, Duration::from_millis(300))).unwrap().is_none());
        assert!(started.elapsed() < Duration::from_secs(5) && queue.adb.children_empty());
        assert_eq!(scratch_folders(), 0);
    }

    #[test]
    fn a_promise_is_kept_as_a_saved_download() {
        let (queue, dir) = phone("drag-promise", "true");
        std::fs::write(dir.join("sd/film.bin"), "frames").unwrap();
        let promise = |name| Promise { queue: queue.clone(), device: DeviceContext { transport: "adb".into(), serial: "P".into() }, item: item(&dir, name) };
        std::fs::create_dir(dir.join("desktop")).unwrap();
        promise("film.bin").keep(&dir.join("desktop/film 2.bin")).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("desktop/film 2.bin")).unwrap(), "frames");
        assert_eq!(queue.snapshot().len(), 1);
        assert!(!promise("missing.bin").keep(&dir.join("desktop/missing.bin")).unwrap_err().is_empty());
        assert_eq!(std::fs::read_dir(dir.join("desktop")).unwrap().count(), 1, "nothing half-copied is left");
    }

    #[test]
    fn apps_are_told_what_kind_of_file_it_is() {
        assert_eq!(file_type("a.JPG").to_string(), "public.jpeg");
        assert_eq!(file_type("film.mp4").to_string(), "public.mpeg-4");
        assert_eq!(file_type("README").to_string(), "public.data");
        assert_eq!(file_type("x.nosuchtype").to_string(), "public.data");
    }
}
